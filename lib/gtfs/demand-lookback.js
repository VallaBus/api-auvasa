const {createDirectObservationHistory}=require('./direct-observation-history');
const stampDay=t=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).format(t);

function createDemandLookback({now=Date.now,cooldownMs=120000,readMs=5000,maxAge=90,maxKeys=256,maxAdmissions=50}={}){
  const admissions=new Map(),rawGuard=new Map(),routeGuard=new Map(),sourceScopes=new Map(),generations=new Map(),sourceHistory=createDirectObservationHistory({now,maxAge,maxKeys});
  let day=null,count=0,generationRevision=0;
  const key=(c,item)=>JSON.stringify([c.feed.agency_key,c.digest,c.route,item.target,item.shapeId]);
  const rawKey=(c,item)=>JSON.stringify([c.feed.agency_key,c.digest,item.source]);
  const routeKey=c=>JSON.stringify([c.feed.agency_key,c.digest,c.route]);
  const generationKey=c=>JSON.stringify([c.feed.agency_key,c.digest]);
  const scopeKey=(c,shapeId,generationId,revision)=>JSON.stringify([c.feed.agency_key,c.digest,c.route,shapeId,generationId,revision]);
  const scopeSource=(c,item)=>({...c,route:JSON.stringify([c.route,item.shapeId,item.generationId,item.revision])});
  const generationMatches=(c,generationId,revision)=>{const g=generations.get(generationKey(c));return typeof generationId==='string'&&generationId.length>0&&Number.isInteger(revision)&&g?.id===generationId&&g.revision===revision;};
  function clearSources(feed){
    for(const [k,v] of sourceScopes)if(v.feed===feed)sourceScopes.delete(k);
    sourceHistory.clearFeed(feed);
    for(const v of admissions.values())if(v.feed===feed)v.done=true;
  }
  // An ordinary producer response supplies a real observed generation timestamp,
  // not a time renewed by local cache reads. Same-SHA generation A→B→A may
  // happen, but old observations must never reappear after either transition.
  function observeGeneration(c,generationId,observedAt){
    if(c.feed.demandLookback!==true||!c.valid()||typeof generationId!=='string'||!generationId||generationId.length>256||
      !Number.isFinite(observedAt)||observedAt>now())return false;
    const k=generationKey(c),prior=generations.get(k);
    if(prior&&observedAt<prior.at)return prior.id===generationId&&observedAt>=prior.since?prior.revision:false;
    if(prior&&observedAt===prior.at){
      if(prior.id===generationId)return prior.revision;
      if(prior.id!==null){clearSources(c.feed.agency_key);generations.set(k,{feed:c.feed.agency_key,id:null,at:observedAt,since:observedAt,revision:++generationRevision});}
      return false;
    }
    if(!prior&&generations.size>=maxKeys)return false;
    if(prior&&prior.id===generationId){prior.at=observedAt;return prior.revision;}
    if(prior)clearSources(c.feed.agency_key);
    const revision=++generationRevision;
    generations.set(k,{feed:c.feed.agency_key,id:generationId,at:observedAt,since:observedAt,revision});
    return revision;
  }
  function prune(t){
    for(const [k,v] of admissions)if(v.until<=t)admissions.delete(k);
    for(const [k,v] of rawGuard)if(v.until<=t)rawGuard.delete(k);
    for(const [k,v] of routeGuard)if(v.until<=t)routeGuard.delete(k);
    for(const [k,v] of sourceScopes)if(v.until<=t)sourceScopes.delete(k);
  }
  function invalidate(feed){
    for(const map of [admissions,rawGuard,routeGuard,sourceScopes,generations])for(const [k,v] of map)if(v.feed===feed)map.delete(k);
    sourceHistory.clearFeed(feed);
  }
  function sources(c,generationId,revision){
    if(c.feed.demandLookback!==true||!c.valid()||!generationMatches(c,generationId,revision))return [];
    const t=now();prune(t);
    return [...sourceScopes.values()].filter(v=>v.feed===c.feed.agency_key&&v.digest===c.digest&&v.route===c.route&&v.generationId===generationId&&v.revision===revision)
      .flatMap(v=>sourceHistory.read(scopeSource(c,v)));
  }
  function scope(c,shapeId,stopIds,cacheOnly,generationId,revision){
    if(!generationMatches(c,generationId,revision)||!shapeId.startsWith(c.feed.prefix)||!Array.isArray(stopIds)||!stopIds.length||stopIds.length>8||new Set(stopIds).size!==stopIds.length||
      stopIds.some(id=>!id.startsWith(c.feed.prefix))||!cacheOnly&&stopIds.length!==1)return null;
    return {...c,stops:stopIds.map(id=>id.slice(c.feed.prefix.length)).sort(),scope:{shapeId:shapeId.slice(c.feed.prefix.length),generationId,revision,
      ...(cacheOnly?{cacheOnly:true}:{auxiliary:true})}};
  }
  function freshProof(proof,status,item,c,isTarget){
    const stop=isTarget?item.target:item.source,t=now(),receipt=Date.parse(proof?.receivedAt);
    return c.valid()&&proof?.status===status&&proof.stopId===stop&&proof.shapeId===item.shapeId&&
      typeof proof.receivedAt==='string'&&Number.isFinite(receipt)&&new Date(receipt).toISOString()===proof.receivedAt&&receipt<=t&&t-receipt<=maxAge*1000;
  }
  function remember(c,item,result,revision){
    if(!Array.isArray(result?.predictions)||!c.valid()||!generationMatches(c,result.generationId,revision))return false;
    const proofs=result.proofs||[result.proof],rows=[];
    for(const proof of proofs){
      if(!proof||!freshProof(proof,'fresh',{...item,source:proof.stopId},c,false))continue;
      const matched=result.predictions.filter(p=>p.routeId===c.feed.prefix+c.route&&p.shapeId===item.shapeId&&p.stopId===proof.stopId&&p.receivedAt===proof.receivedAt);
      rows.push(...matched);
    }
    if(!rows.length||rows.length!==result.predictions.length)return false;
    const k=scopeKey(c,item.shapeId,result.generationId,revision),existing=sourceScopes.get(k);
    if(!existing&&sourceScopes.size>=maxKeys)return false;
    const until=Math.max(...rows.map(p=>Date.parse(p.receivedAt)))+maxAge*1000;
    sourceScopes.set(k,{feed:c.feed.agency_key,digest:c.digest,route:c.route,shapeId:item.shapeId,generationId:result.generationId,revision,until:Math.max(until,existing?.until||0)});
    return sourceHistory.remember(scopeSource(c,{...item,generationId:result.generationId,revision}),{predictions:rows}).predictions.length>0;
  }
  function hasTarget(c,target,generationId,revision){
    if(c.feed.demandLookback!==true||!c.valid()||!generationMatches(c,generationId,revision))return false;
    prune(now());return [...admissions.values()].some(v=>!v.done&&v.feed===c.feed.agency_key&&v.digest===c.digest&&v.route===c.route&&v.item.target===target&&v.generationId===generationId&&v.revision===revision);
  }
  // Exactly one physical auxiliary admission at most. Cache-only predecessor
  // reads can ask about up to 8 independently verified earlier stops without
  // enqueuing any source work. No periodic callbacks or polling.
  async function resolve(c,item,result,get,stillMissing=()=>true,revision){
    if(c.feed.demandLookback!==true||!item||!c.valid()||!generationMatches(c,result?.generationId,revision)||!stillMissing())return false;
    const start=now(),k=key(c,item);prune(start);
    const prior=admissions.get(k);
    if(prior){
      if(prior.done||prior.generationId!==result.generationId||prior.revision!==revision||start<prior.nextRead||start>=prior.readUntil||!c.valid()||!stillMissing())return false;
      const request=scope(c,prior.item.shapeId,[prior.item.source],true,result.generationId,revision);if(!request)return false;
      prior.nextRead=start+readMs;
      const response=await get(request);
      if(c.valid()&&admissions.get(k)===prior){if(response?.generationId===prior.generationId)remember(c,prior.item,response,revision);prior.done=response?.generationId!==prior.generationId||response?.proof?.status!=='pending';}
      return true;
    }
    const targetRaw=item.target.slice(c.feed.prefix.length);
    const dailyMode=c.feed.demandLookbackBudget!=='rate';
    const firstDay=stampDay(start);
    if(dailyMode&&firstDay!==day){day=firstDay;count=0;}
    const earlier=item.earlier||[item.source];
    if(!result?.availableStopIds?.includes(targetRaw)||!earlier.length||earlier.length>8)return false;
    const proofRequest=scope(c,item.shapeId,[item.target],true,result.generationId,revision);
    if(!proofRequest)return false;
    const proof=await get(proofRequest);
    if(!generationMatches(c,result.generationId,revision)||proof?.generationId!==result.generationId||!freshProof(proof?.proof,'fetched_no_eta',item,c,true)||!stillMissing())return false;
    const readRequest=scope(c,item.shapeId,earlier,true,result.generationId,revision);
    if(!readRequest)return false;
    const read=await get(readRequest);
    if(!c.valid()||!generationMatches(c,proof.generationId,revision)||read?.generationId!==proof.generationId||!Array.isArray(read?.proofs)||read.proofs.length!==earlier.length||
      new Set(read.proofs.map(p=>p.stopId)).size!==earlier.length||
      read.proofs.some(p=>!earlier.includes(p.stopId)||p.shapeId!==item.shapeId))return false;
    const evidence=remember(c,item,read,revision);
    if(evidence||!stillMissing())return true;
    // A verified cache miss/expiry alone can justify an auxiliary interest.
    // Unknown, malformed, failed, inactive or pending reads never spend it.
    if(read.proofs.some(p=>p.status==='pending'||p.status==='inactive'||p.status==='fresh'||
      p.status==='unavailable'&&!['cache_miss','cache_expired'].includes(p.reason)))return false;
    const source=earlier.find(id=>read.proofs.some(p=>p.stopId===id&&p.status==='unavailable'&&['cache_miss','cache_expired'].includes(p.reason))&&!rawGuard.has(rawKey(c,{source:id})));
    if(!source)return false;
    const selected={...item,source},raw=rawKey(c,selected),t=now();prune(t);
    const today=stampDay(t);
    if(dailyMode&&today!==day){day=today;count=0;}
    if(!generationMatches(c,proof.generationId,revision)||!freshProof(proof?.proof,'fetched_no_eta',item,c,true)||rawGuard.has(raw)||routeGuard.has(routeKey(c))||admissions.has(k)||admissions.size>=maxKeys||rawGuard.size>=maxKeys||routeGuard.size>=maxKeys||(dailyMode&&count>=maxAdmissions)||!stillMissing())return false;
    const request=scope(c,item.shapeId,[source],false,result.generationId,revision);if(!request)return false;
    const record={feed:c.feed.agency_key,digest:c.digest,route:c.route,item:selected,generationId:proof.generationId,revision,until:t+cooldownMs,readUntil:t+maxAge*1000,nextRead:t+readMs};
    admissions.set(k,record);rawGuard.set(raw,{feed:c.feed.agency_key,until:t+cooldownMs});routeGuard.set(routeKey(c),{feed:c.feed.agency_key,until:t+cooldownMs});if(dailyMode)count++;
    // One source admission, not a physical ledger. Producer durable budget
    // is authoritative. Explicit rate mode has no local fixed daily count;
    // the same route/raw cooldown and bounded queues still apply.
    const response=await get(request);
    if(c.valid()&&admissions.get(k)===record){if(response?.generationId===record.generationId)remember(c,selected,response,revision);record.done=response?.generationId!==record.generationId||response?.proof?.status!=='pending';}
    return true;
  }
  return {resolve,sources,invalidate,hasTarget,observeGeneration,isCurrentGeneration:generationMatches};
}
module.exports={createDemandLookback};
