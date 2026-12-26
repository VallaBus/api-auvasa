// Explicit route+shape GPS observations. Separate from trip identity and ETA,
// with one shared physical-interest admission window; follow-ups are pure reads.
const rawId=/^[a-zA-Z0-9_-]{1,256}$/;
const vehicleId=/^[a-zA-Z0-9:_-]{1,256}$/;
const sha=/^[a-f0-9]{64}$/;
const retentionReasons=new Set(['pending','network','http','budget','queue']);
const EMPTY=()=>({state:'unavailable',positions:[],coverage:{sourceCoverage:'unknown',partial:true}});
function parseShapeId(value){
  return typeof value==='string'&&/^EXT:[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]{1,256}$/.test(value)?value:null;
}
function createShapePositionsManager({fetchFn=fetch,now=Date.now,cacheMs=5000,admissionMs=60000,maxKeys=256,maxAge=90}={}){
  const cache=new Map(),pending=new Map(),admissions=new Map(),epochs=new Map(),generations=new Map(),cohorts=new Map();
  let sequence=0;
  const epoch=feed=>epochs.get(feed)||0;
  const keyOf=c=>JSON.stringify([c.feed.agency_key,c.digest,c.route,c.positionShapeId]);
  const feedKey=c=>JSON.stringify([c.feed.agency_key,c.digest]);
  const admissionKey=c=>JSON.stringify([c.feed.agency_key,c.route,c.positionShapeId]);
  function invalidate(feed){
    epochs.set(feed,epoch(feed)+1);
    for(const [k,v] of cache)if(v.feed===feed)cache.delete(k);
    for(const [k,v] of pending)if(v.feed===feed)pending.delete(k);
    for(const [k,v] of generations)if(v.feed===feed)generations.delete(k);
    for(const [k,v] of cohorts)if(v.feed===feed)cohorts.delete(k);
    // Keep route+shape cooldown after invalidation/409 or static SHA change.
  }
  function scopeValid(c){return c.feed.demandShapePositions===true&&sha.test(c.digest)&&rawId.test(c.route)&&rawId.test(c.positionShapeId)&&c.valid();}
  function receipt(value,t){
    if(typeof value!=='string')return null;
    const r=Date.parse(value);
    return Number.isFinite(r)&&new Date(r).toISOString()===value&&r<=t&&t-r<maxAge*1000?r:null;
  }
  function isCurrent(c,value){
    if(!scopeValid(c)||!value.generationId)return false;
    return generations.get(feedKey(c))?.id===value.generationId&&value.generationEpoch===generations.get(feedKey(c))?.revision;
  }
  // The producer proves retention; this local bounded cohort only rejects
  // older, conflicting or post-empty receipts. It never supplies fallback data.
  function pruneCohorts(t){for(const [k,v] of cohorts)if(t<v.receipt||t-v.receipt>=maxAge*1000)cohorts.delete(k);}
  function blockCohort(c){
    const prior=cohorts.get(keyOf(c));if(prior)prior.conflict=true;
    return EMPTY();
  }
  function sameCohort(rows,priorById){
    return rows.length===priorById.size&&rows.every(row=>{
      const p=priorById.get(row.vehicleId);
      return p&&p.latitude===row.latitude&&p.longitude===row.longitude&&p.receivedAt===row.receivedAt;
    });
  }
  function acceptCohort(c,value,t){
    const key=keyOf(c),r=Date.parse(value.receivedAt);
    pruneCohorts(t);
    const current=cohorts.get(key),prior=current?.generationEpoch===value.generationEpoch&&current?.generationId===value.generationId?current:null;
    if(prior&&prior.receipt>r)return EMPTY();
    if(prior&&prior.receipt===r){
      const priorById=new Map(prior.positions.map(row=>[row.vehicleId,row]));
      if(prior.conflict||!sameCohort(value.positions,priorById))return blockCohort(c);
      // A repeated exact receipt may not lower effective source age.
      value.positions=value.positions.map(row=>{
        const old=priorById.get(row.vehicleId);
        return {...row,ageSeconds:Math.max(row.ageSeconds,old.ageSeconds+Math.max(0,Math.ceil((t-prior.checkedAt)/1000)))};
      });
    }
    if(!cohorts.has(key)&&cohorts.size>=maxKeys)return EMPTY();
    cohorts.set(key,{feed:c.feed.agency_key,digest:c.digest,generationId:value.generationId,generationEpoch:value.generationEpoch,receipt:r,
      checkedAt:t,positions:value.positions.map(x=>({...x})),conflict:false});
    return refresh(c,value);
  }
  function refresh(c,value){
    if(!isCurrent(c,value))return EMPTY();
    const t=now();
    if(value.receivedAt){const prior=cohorts.get(keyOf(c));if(!prior||prior.conflict||prior.receipt!==Date.parse(value.receivedAt)||prior.generationEpoch!==value.generationEpoch||prior.generationId!==value.generationId)return EMPTY();}
    const positions=value.positions.flatMap(row=>{
      const r=receipt(row.receivedAt,t);
      const age=Math.max(row.ageSeconds+Math.max(0,Math.ceil((t-value.checkedAt)/1000)),Math.ceil((t-r)/1000));
      return r!==null&&Number.isFinite(age)&&age<maxAge?[{...row,ageSeconds:age}]:[];
    });
    const confirmedEmpty=value.confirmedEmpty===true&&receipt(value.receivedAt,t)!==null;
    const retained=value.coverage?.retained===true&&positions.length>0;
    const state=value.state==='pending'?'pending':retained?'retained':positions.length||confirmedEmpty?'fresh':'unavailable';
    const coverage={...value.coverage},retainedReason=coverage.retainedReason;
    delete coverage.retained;delete coverage.retainedReason;
    return {...value,checkedAt:t,positions,state,confirmedEmpty,coverage:{...coverage,
      partial:Boolean(coverage.partial)||positions.length!==value.positions.length,
      ...(retained?{retained:true,retainedReason}:{})}};
  }
  async function boundedJson(response){
    if(Number(response.headers?.get('content-length'))>1024*1024||!response.body?.getReader)throw Error('invalid GPS body');
    const reader=response.body.getReader(),chunks=[];let n=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>1024*1024)throw Error('GPS body too large');chunks.push(Buffer.from(value));}}
    finally{await reader.cancel().catch(()=>{});}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  function normalize(c,body,status,cacheOnly,seq){
    const t=now(),shape=c.positionShapeId,gen=body?.generationId;
    const rejectCurrent=()=>{
      const known=generations.get(feedKey(c));
      return known&&known.id===gen&&seq>=known.sinceSeq&&body?.version===1&&body.kind==='vehicle-positions'&&
        body.routeId===c.route&&body.staticSha256===c.digest?blockCohort(c):EMPTY();
    };
    if(body?.version!==1||body.kind!=='vehicle-positions'||body.routeId!==c.route||body.staticSha256!==c.digest||
      typeof gen!=='string'||!gen||gen.length>256||!['fresh','pending','unavailable'].includes(body.status)||body.error||
      (cacheOnly?(status!==200||body.cacheOnly!==true):(status!==200&&status!==202||body.cacheOnly!==undefined))||
      !Array.isArray(body.positions)||body.positions.length>512)return rejectCurrent();
    if(!cacheOnly&&(status===202)!==(body.status==='pending'))return rejectCurrent();
    const cov=body.coverage,validScope=rows=>Array.isArray(rows)&&rows.length<=1&&rows.every(id=>id===shape);
    if(!cov||![cov.requestedShapeIds,cov.availableShapeIds,cov.pendingShapeIds,cov.unavailableShapeIds].every(validScope)||cov.requestedShapeIds.length!==1)return rejectCurrent();
    const retained=cov.retained===true;
    if(cov.retained!==undefined&&cov.retained!==true||cov.retainedReason!==undefined&&!retained)return rejectCurrent();
    if(retained&&(!['pending','unavailable'].includes(body.status)||cov.sourceCoverage!=='unknown'||cov.partial!==true||
       !retentionReasons.has(cov.retainedReason)||cov.retainedReason==='pending'&&body.status!=='pending'||
       cov.availableShapeIds.length!==1||cov.unavailableShapeIds.length||!body.positions.length))return rejectCurrent();
    if(body.status==='fresh'&&(cov.availableShapeIds.length!==1||cov.pendingShapeIds.length||cov.unavailableShapeIds.length))return rejectCurrent();
    if(body.status==='pending'&&(cov.pendingShapeIds.length!==1||cov.unavailableShapeIds.length))return rejectCurrent();
    if(body.status==='unavailable'&&(cov.pendingShapeIds.length||(!retained&&(cov.availableShapeIds.length||cov.unavailableShapeIds.length!==1||body.positions.length))))return rejectCurrent();
    const fkey=feedKey(c),known=generations.get(fkey);
    // Reject a late response from an earlier request whose producer generation
    // has already been superseded, including same static archive SHA.
    if(known&&(seq<known.sinceSeq||known.id!==gen&&seq<known.seq))return EMPTY();
    if(!known&&generations.size>=maxKeys)return EMPTY();
    const generationEpoch=known?.id===gen?known.revision:(known?.revision||0)+1;
    if(known?.id!==gen){
      for(const [k,v] of cache)if(v.feed===c.feed.agency_key&&v.digest===c.digest)cache.delete(k);
      for(const [k,v] of cohorts)if(v.feed===c.feed.agency_key&&v.digest===c.digest)cohorts.delete(k);
    }
    generations.set(fkey,{feed:c.feed.agency_key,id:gen,seq:Math.max(seq,known?.seq||0),sinceSeq:known?.id===gen?known.sinceSeq:seq,revision:generationEpoch});
    const result={...EMPTY(),state:retained&&body.status==='unavailable'?'retained':body.status,generationId:gen,generationEpoch,checkedAt:t,
      coverage:{sourceCoverage:'unknown',partial:body.coverage?.partial!==false,...(retained?{retained:true,retainedReason:cov.retainedReason}:{})}};
    if(body.status==='unavailable'&&!retained){blockCohort(c);return result;}
    const proof=receipt(body.receivedAt,t);
    // Only the producer's exact scoped receipt proves these rows (or a real
    // empty result). Normal legacy-compatible filtered rows without proof
    // stay pending/empty until the one allowed pure follow-up read.
    if(proof===null||cov.availableShapeIds.length!==1){
      if(retained||cacheOnly&&body.status==='fresh')return blockCohort(c);
      return refresh(c,{...result,state:'pending'});
    }
    const seen=new Map(),prefix=c.feed.prefix;
    for(const row of body.positions){
      const r=receipt(row?.receivedAt,t);
      if(!row||row.routeId!==c.route||row.shapeId!==shape||typeof row.vehicleId!=='string'||!vehicleId.test(row.vehicleId)||
        typeof row.latitude!=='number'||typeof row.longitude!=='number'||!Number.isFinite(row.latitude)||!Number.isFinite(row.longitude)||Math.abs(row.latitude)>90||Math.abs(row.longitude)>180||
        r===null||row.receivedAt!==body.receivedAt||row.tripId!=null||row.trip_id!=null||row.timestamp!=null||typeof row.ageSeconds!=='number'||!Number.isFinite(row.ageSeconds)||row.ageSeconds<0||row.ageSeconds>=maxAge)return blockCohort(c);
      const p={routeId:prefix+c.route,shapeId:prefix+shape,vehicleId:prefix+row.vehicleId,latitude:row.latitude,longitude:row.longitude,
        receivedAt:row.receivedAt,ageSeconds:Math.max(row.ageSeconds,Math.ceil((t-r)/1000))};
      const prior=seen.get(p.vehicleId);
      if(prior&&(prior.latitude!==p.latitude||prior.longitude!==p.longitude||prior.receivedAt!==p.receivedAt))return blockCohort(c);
      if(prior)p.ageSeconds=Math.max(prior.ageSeconds,p.ageSeconds);
      seen.set(p.vehicleId,p);
    }
    result.positions=[...seen.values()];
    result.receivedAt=body.receivedAt;
    result.confirmedEmpty=body.status==='fresh'&&result.positions.length===0;
    return acceptCohort(c,result,t);
  }
  async function get(c,demand=false){
    if(!scopeValid(c))return EMPTY();
    const at=now(),k=keyOf(c),ak=admissionKey(c);
    pruneCohorts(at);
    for(const [key,value] of admissions)if(at>=value&&at-value>=admissionMs)admissions.delete(key);
    const canAdmit=demand===true&&!admissions.has(ak)&&admissions.size<maxKeys;
    const inflight=pending.get(k);
    if(inflight){
      if(canAdmit&&!inflight.admitted){await inflight.promise;return scopeValid(c)?get(c,demand):EMPTY();}
      return inflight.promise;
    }
    const hit=cache.get(k);
    if(!canAdmit&&hit&&at>=hit.at&&at-hit.at<cacheMs)return refresh(c,hit.value);
    if(pending.size>=maxKeys)return EMPTY();
    const cacheOnly=!canAdmit;
    if(canAdmit)admissions.set(ak,at);
    const e=epoch(c.feed.agency_key),valid=()=>scopeValid(c)&&epoch(c.feed.agency_key)===e;
    const seq=++sequence;
    const promise=Promise.resolve().then(async()=>{
      let value=EMPTY();
      try{
        if(!valid())return value;
        const response=await fetchFn(c.feed.demandUrl,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},
          body:JSON.stringify({version:1,kind:'vehicle-positions',routeId:c.route,shapeIds:[c.positionShapeId],staticSha256:c.digest,...(cacheOnly?{cacheOnly:true}:{})}),signal:AbortSignal.timeout(2000)});
        if(response.status===409&&valid())invalidate(c.feed.agency_key);
        if(response.ok&&valid()){
          const body=await boundedJson(response);
          if(valid()){
            if(body?.version===1&&body.kind==='vehicle-positions'&&body.routeId===c.route&&body.staticSha256!==c.digest)invalidate(c.feed.agency_key);
            else value=normalize(c,body,response.status,cacheOnly,seq);
          }
        }
      }catch{}finally{
        if(valid()){
          while(cache.size>=maxKeys)cache.delete(cache.keys().next().value);
          cache.set(k,{feed:c.feed.agency_key,digest:c.digest,at:now(),value});
        }
        if(pending.get(k)?.promise===promise)pending.delete(k);
      }
      return valid()?refresh(c,value):EMPTY();
    });
    pending.set(k,{feed:c.feed.agency_key,admitted:canAdmit,promise});
    return promise;
  }
  return {get,refresh,invalidate,epoch,isCurrent};
}
module.exports={createShapePositionsManager,parseShapeId};
