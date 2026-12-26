const {validShapeId,safeDestination}=require('./prediction-destination');
const {createDirectObservationHistory}=require('./direct-observation-history');
const id=/^[a-zA-Z0-9_-]{1,256}$/;
const sha=/^[a-f0-9]{64}$/;
const observationId=/^[a-zA-Z0-9:_-]{1,256}$/;
const EMPTY=()=>({state:'unavailable',coverage:{partial:true},predictions:[],positions:[]});
function parseStopIds(value) {
  if(typeof value!=='string'||value.length>2100) return null;
  const ids=value.split(',');
  if(ids.length<1||ids.length>8||new Set(ids).size!==ids.length||ids.some(x=>!/^EXT:[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]{1,256}$/.test(x))) return null;
  return ids.sort();
}
function createDemandObservationsManager({fetchFn=fetch,now=Date.now,cacheMs=5000,maxKeys=256,maxAge=90,onInvalidate=()=>{}}={}) {
  const cache=new Map(),pending=new Map(),epochs=new Map();
  const history=createDirectObservationHistory({now,maxAge,maxKeys});
  const version=key=>epochs.get(key)||0;
  function invalidate(key){onInvalidate(key);history.clearFeed(key);epochs.set(key,version(key)+1);for(const [k,v] of cache)if(v.feed===key)cache.delete(k);for(const [k,v] of pending)if(v.feed===key)pending.delete(k);}
  const keyOf=c=>JSON.stringify([c.feed.agency_key,c.digest,c.route,c.kind,c.stops,c.scope||null]);
  function fresh(value){
    const t=now();const filter=(rows,isEta)=>rows.flatMap(row=>{
      const age=Math.max(row.ageSeconds+Math.max(0,Math.ceil((t-(value.checkedAt??t))/1000)),Math.ceil((t-Date.parse(row.receivedAt))/1000));
      return Number.isFinite(age)&&age>=0&&age<=maxAge&&Date.parse(row.receivedAt)<=t&&(!isEta||Date.parse(row.arrivalTime)>=t)?[{...row,ageSeconds:age}]:[];
    });
    const predictions=filter(value.predictions,true),positions=filter(value.positions,false);
    return {...value,checkedAt:t,predictions,positions,coverage:{...value.coverage,partial:Boolean(value.coverage?.partial)||predictions.length!==value.predictions.length||positions.length!==value.positions.length},state:value.state==='pending'?'pending':predictions.length||positions.length?'fresh':'unavailable'};
  }
  async function boundedJson(response){
    if(Number(response.headers?.get('content-length'))>1024*1024)throw Error('demand body too large');
    if(!response.body?.getReader)throw Error('invalid demand body');
    const reader=response.body.getReader(), chunks=[];let n=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>1024*1024)throw Error('demand body too large');chunks.push(Buffer.from(value));}}
    finally{await reader.cancel().catch(()=>{});}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  function verifiedAvailable(body,c){
    if(c.feed.demandLookback!==true||c.kind!=='stop-predictions'||c.scope||body.error||body.status!=='fresh'||!body.coverage)return [];
    const {requestedStopIds,availableStopIds,pendingStopIds,unavailableStopIds}=body.coverage;
    const valid=rows=>Array.isArray(rows)&&rows.length<=8&&new Set(rows).size===rows.length&&rows.every(id=>c.stops.includes(id));
    if(![requestedStopIds,availableStopIds,pendingStopIds,unavailableStopIds].every(valid)||requestedStopIds.length!==c.stops.length)return [];
    return availableStopIds.filter(id=>!pendingStopIds.includes(id)&&!unavailableStopIds.includes(id));
  }
  function scopedProofs(body,c,stamp,status){
    if(!c.scope||(c.scope.cacheOnly?status!==200:status!==200&&status!==202)||body.error||body.cacheOnly!==(c.scope.cacheOnly?true:undefined)||
      !Array.isArray(body.observations)||body.observations.length!==c.stops.length||!Array.isArray(body.predictions))return null;
    const proofs=[],seen=new Set();
    for(const o of body.observations){
      if(!o||!c.stops.includes(o.stopId)||seen.has(o.stopId)||o.shapeId!==c.scope.shapeId||
        !['fresh','fetched_no_eta','pending','unavailable','inactive'].includes(o.status))return null;
      seen.add(o.stopId);
      const rows=body.predictions.filter(p=>p?.stopId===o.stopId);
      if(o.status==='fresh'||o.status==='fetched_no_eta'){
        const received=Date.parse(o.receivedAt);
        if(typeof o.receivedAt!=='string'||!Number.isFinite(received)||new Date(received).toISOString()!==o.receivedAt||received>stamp||stamp-received>maxAge*1000)return null;
        if(o.status==='fetched_no_eta'&&(rows.length||c.stops.length===1&&(status!==200||body.status!=='fresh')))return null;
        if(o.status==='fresh'&&!rows.length)return null;
      }else if(rows.length)return null;
      proofs.push({stopId:c.feed.prefix+o.stopId,shapeId:c.feed.prefix+o.shapeId,status:o.status,
        ...(o.receivedAt?{receivedAt:o.receivedAt}:{}),...(typeof o.reason==='string'&&o.reason.length<=128?{reason:o.reason}:{})});
    }
    if(body.predictions.some(p=>!p||!seen.has(p.stopId)||p.shapeId!==c.scope.shapeId))return null;
    return proofs;
  }
  function normalize(body,c,status){
    if(body?.version!==1||body.kind!==c.kind||body.routeId!==c.route||body.staticSha256!==c.digest||
       typeof body.generationId!=='string'||!['fresh','pending','unavailable'].includes(body.status))return EMPTY();
    const prefix=c.feed.prefix,stamp=now(),result={...EMPTY(),state:body.status,coverage:{sourceCoverage:'unknown',partial:body.coverage?.partial!==false}};
    const input=c.kind==='stop-predictions'?body.predictions:body.positions;
    if(!Array.isArray(input)||input.length>512)return EMPTY();
    if(c.scope){
      if(!body.generationId||body.generationId.length>256||body.generationId!==c.scope.generationId)return EMPTY();
      result.generationId=body.generationId;
      result.proofs=scopedProofs(body,c,stamp,status);
      if(!result.proofs)return EMPTY();
      if(c.stops.length===1)result.proof=result.proofs[0];
    }else if(c.feed.demandLookback===true&&c.kind==='stop-predictions'&&body.generationId&&body.generationId.length<=256){result.generationId=body.generationId;result.generationObservedAt=stamp;result.availableStopIds=verifiedAvailable(body,c);}
    if(body.status==='unavailable')return result;
    const conflictingPredictions=new Set(),conflictingVehicles=new Set(),conflictingStops=new Map();
    for(const row of input){
      if(!row||typeof row!=='object'||typeof row.receivedAt!=='string')continue;
      const receipt=Date.parse(row.receivedAt),age=Math.max(row.ageSeconds,Math.ceil((stamp-receipt)/1000));
      if(row.routeId!==c.route||!Number.isFinite(receipt)||receipt>stamp||typeof row.ageSeconds!=='number'||!Number.isFinite(row.ageSeconds)||row.ageSeconds<0||age>maxAge)continue;
      if(c.kind==='stop-predictions'){
        if(!c.stops.includes(row.stopId)||(c.scope&&(row.shapeId!==c.scope.shapeId||row.receivedAt!==result.proofs.find(o=>o.stopId===prefix+row.stopId)?.receivedAt))||typeof row.predictionId!=='string'||!observationId.test(row.predictionId)||typeof row.arrivalTime!=='string'||!Number.isFinite(Date.parse(row.arrivalTime))||Date.parse(row.arrivalTime)<stamp)continue;
        const k=prefix+row.stopId+'|'+prefix+row.predictionId;
        const shapeId=validShapeId(row.shapeId)&&id.test(row.shapeId)?prefix+row.shapeId:null,destination=shapeId?safeDestination(row.destination):null;
        const item={routeId:prefix+c.route,stopId:prefix+row.stopId,predictionId:prefix+row.predictionId,arrivalTime:new Date(row.arrivalTime).toISOString(),receivedAt:new Date(receipt).toISOString(),ageSeconds:age,...(shapeId?{shapeId}:{}),...(destination?{destination}:{})};
        const idx=result.predictions.findIndex(p=>p.stopId+'|'+p.predictionId===k);
        if(idx>=0){const prior=result.predictions[idx];if(prior.arrivalTime!==item.arrivalTime||prior.shapeId!==item.shapeId||prior.destination!==item.destination){conflictingPredictions.add(k);conflictingStops.set(item.stopId,Math.max(conflictingStops.get(item.stopId)||0,receipt,Date.parse(prior.receivedAt)));} else if(Date.parse(item.receivedAt)>Date.parse(prior.receivedAt))result.predictions[idx]=item;continue;}
        result.predictions.push(item);
      }else{
        if(typeof row.vehicleId!=='string'||!observationId.test(row.vehicleId)||typeof row.latitude!=='number'||typeof row.longitude!=='number'||!Number.isFinite(row.latitude)||!Number.isFinite(row.longitude)||Math.abs(row.latitude)>90||Math.abs(row.longitude)>180||typeof row.shapeId!=='string'||!id.test(row.shapeId))continue;
        const vehicleId=prefix+row.vehicleId,prior=result.positions.find(p=>p.vehicleId===vehicleId);
        if(prior){if(prior.latitude!==row.latitude||prior.longitude!==row.longitude||prior.shapeId!==prefix+row.shapeId)conflictingVehicles.add(vehicleId);continue;}
        result.positions.push({routeId:prefix+c.route,shapeId:prefix+row.shapeId,vehicleId,latitude:row.latitude,longitude:row.longitude,receivedAt:new Date(receipt).toISOString(),ageSeconds:age});
      }
    }
    result.predictions=result.predictions.filter(p=>!conflictingPredictions.has(p.stopId+'|'+p.predictionId));
    result.positions=result.positions.filter(p=>!conflictingVehicles.has(p.vehicleId));
    if(c.scope){
      // Scoped cache/auxiliary observations must never replace a coherent
      // unscoped target cohort or appear on the legacy route cache endpoint.
      if(conflictingPredictions.size||result.predictions.length!==input.length||result.proofs.some(o=>o.status==='fresh'&&!result.predictions.some(p=>p.stopId===o.stopId)))return EMPTY();
      return fresh(result);
    }
    return fresh(c.kind==='stop-predictions'?history.remember(c,result,{conflicts:conflictingStops}):result);
  }
  async function get(c){
    if(!sha.test(c.digest)||!id.test(c.route)||!c.valid())return EMPTY();
    if(c.scope&&(typeof c.scope.generationId!=='string'||!c.scope.generationId||c.scope.generationId.length>256||!Number.isInteger(c.scope.revision)||c.scope.revision<1||c.feed.demandLookback!==true||c.kind!=='stop-predictions'||!Array.isArray(c.stops)||!c.stops.length||c.stops.length>8||new Set(c.stops).size!==c.stops.length||!c.stops.every(s=>id.test(s))||!id.test(c.scope.shapeId)||c.scope.auxiliary===true&&c.stops.length!==1||
      (c.scope.cacheOnly===true)===(c.scope.auxiliary===true)))return EMPTY();
    const k=keyOf(c),hit=cache.get(k),at=now();
    if(hit&&at>=hit.at&&at-hit.at<cacheMs)return fresh(hit.value);
    if(pending.has(k))return pending.get(k).promise;
    if(pending.size>=maxKeys)return EMPTY();
    const epoch=version(c.feed.agency_key),valid=()=>epoch===version(c.feed.agency_key)&&c.valid();
    const promise=Promise.resolve().then(async()=>{let value=EMPTY();try{
      if(!valid())return value;
      const response=await fetchFn(c.feed.demandUrl,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({version:1,kind:c.kind,routeId:c.route,staticSha256:c.digest,...(c.kind==='stop-predictions'?{stopIds:c.stops}:{}),
        ...(c.scope?{shapeIds:[c.scope.shapeId],...(c.scope.cacheOnly?{cacheOnly:true}:{admissionClass:'auxiliary'})}:{})}),signal:AbortSignal.timeout(2000)});
      const rejectGeneration=()=>{
        // Keep a normal negative TTL for the triggering exact key while
        // invalidating all old-generation in-flight work and observations.
        invalidate(c.feed.agency_key);
        if(version(c.feed.agency_key)===epoch+1)cache.set(k,{feed:c.feed.agency_key,route:c.route,kind:c.kind,digest:c.digest,at:now(),value:EMPTY(),scoped:Boolean(c.scope)});
      };
      if(response.status===409&&valid()&&c.kind==='stop-predictions')rejectGeneration();
      if(response.ok&&valid()){
        const body=await boundedJson(response);
        if(valid()){
          if(c.kind==='stop-predictions'&&body?.version===1&&body.kind===c.kind&&body.routeId===c.route&&body.staticSha256!==c.digest)rejectGeneration();
          else value=normalize(body,c,response.status);
        }
      }
    }catch{}finally{
      if(valid()){while(cache.size>=maxKeys)cache.delete(cache.keys().next().value);cache.set(k,{feed:c.feed.agency_key,route:c.route,kind:c.kind,digest:c.digest,at:now(),value,scoped:Boolean(c.scope)});}
      if(epoch===version(c.feed.agency_key))pending.delete(k);
    }return valid()?fresh(value):EMPTY()});
    pending.set(k,{feed:c.feed.agency_key,promise});return promise;
  }
  function cached(c){
    const result=EMPTY(),items=new Map(),vehicles=new Map(),conflicts=new Set();if(!c.valid())return result;
    for(const value of cache.values()){
      if(value.scoped||value.feed!==c.feed.agency_key||value.route!==c.route||value.kind!==c.kind||value.digest!==c.digest)continue;
      const v=fresh(value.value);for(const p of v.predictions){
        const k=p.stopId+'|'+p.predictionId,prior=items.get(k);
        if(!prior||Date.parse(p.receivedAt)>Date.parse(prior.receivedAt)){items.set(k,p);conflicts.delete(k);}
        else if(p.receivedAt===prior.receivedAt&&(p.arrivalTime!==prior.arrivalTime||p.shapeId!==prior.shapeId||p.destination!==prior.destination))conflicts.add(k);
      }
      for(const p of v.positions){const prior=vehicles.get(p.vehicleId);if(!prior||Date.parse(p.receivedAt)>Date.parse(prior.receivedAt))vehicles.set(p.vehicleId,p);}
    }
    result.predictions=[...items].filter(([k])=>!conflicts.has(k)).map(([,v])=>v);result.positions=[...vehicles.values()];
    if(c.kind==='stop-predictions')result.predictions=history.filterCurrent(c,result.predictions);
    return fresh(result);
  }
  return {get,cached,invalidate,epoch:version,refresh:fresh,history:c=>c.valid()?history.read(c):[],current:(c,rows)=>c.valid()?history.filterCurrent(c,rows):[]};
}
module.exports={createDemandObservationsManager,parseStopIds};
