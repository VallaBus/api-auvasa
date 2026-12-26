// Retention of coherent direct source cohorts. Receipt and original age are
// immutable; a failed/empty refresh never extends expiry or fabricates a trip.
function createDirectObservationHistory({now=Date.now,maxAge=90,maxKeys=256}={}) {
  const values=new Map();
  const keyOf=(c,stop)=>JSON.stringify([c.feed.agency_key,c.digest,c.route,stop]);
  const belongs=(v,c)=>v.feed===c.feed.agency_key&&v.digest===c.digest&&v.route===c.route;
  const live=(v,t)=>v.receipt<=t&&t-v.receipt<=maxAge*1000;
  function prune(t){for(const [k,v] of values)if(!live(v,t))values.delete(k);}
  function clearFeed(feed){for(const [k,v] of values)if(v.feed===feed)values.delete(k);}
  function clearRoute(c){for(const [k,v] of values)if(belongs(v,c))values.delete(k);}
  function age(row,checkedAt,t){
    return Math.max(row.ageSeconds+Math.max(0,Math.ceil((t-checkedAt)/1000)),Math.ceil((t-Date.parse(row.receivedAt))/1000));
  }
  function fresh(v,t){
    if(!v||v.conflict||!live(v,t))return [];
    return v.rows.flatMap(row=>{
      const a=age(row,v.checkedAt,t);
      return Number.isFinite(a)&&a<=maxAge&&Date.parse(row.arrivalTime)>=t?[{...row,ageSeconds:a}]:[];
    });
  }
  function store(c,stop,receipt,rows,conflict,t){
    const k=keyOf(c,stop);
    // Never evict an active conflict tombstone to admit another request.
    if(!values.has(k)&&values.size>=maxKeys)return;
    values.set(k,{feed:c.feed.agency_key,digest:c.digest,route:c.route,stop,receipt,checkedAt:t,rows,conflict});
  }
  function same(a,b){
    return a.arrivalTime===b.arrivalTime&&a.shapeId===b.shapeId&&a.destination===b.destination&&a.stopId===b.stopId&&a.routeId===b.routeId;
  }
  function remember(c,value,{conflicts=new Map()}={}){
    const t=now();prune(t);
    const rejected=new Set(),byStop=new Map(),accepted=new Map();
    for(const row of value.predictions){if(!byStop.has(row.stopId))byStop.set(row.stopId,[]);byStop.get(row.stopId).push(row);}
    for(const [stop,receipt] of conflicts){
      const prior=values.get(keyOf(c,stop));
      if(prior&&prior.receipt>receipt)continue;
      rejected.add(stop);store(c,stop,receipt,[],true,t);
    }
    for(const [stop,rows] of byStop){
      if(rejected.has(stop))continue;
      const receipts=new Set(rows.map(row=>Date.parse(row.receivedAt))),receipt=Math.max(...receipts);
      if(!Number.isFinite(receipt)||receipt>t||t-receipt>maxAge*1000)continue;
      const prior=values.get(keyOf(c,stop));
      // A late response cannot resurrect a superseded cohort or conflict.
      if(prior&&prior.receipt>receipt){rejected.add(stop);continue;}
      if(receipts.size!==1){rejected.add(stop);store(c,stop,receipt,[],true,t);continue;}
      if(prior&&prior.receipt===receipt){
        const byId=new Map(prior.rows.map(row=>[row.predictionId,row]));
        if(prior.conflict||rows.some(row=>!byId.has(row.predictionId)||!same(byId.get(row.predictionId),row))){
          rejected.add(stop);store(c,stop,receipt,[],true,t);continue;
        }
        // A repeated source receipt may lose elapsed ETA rows; do not merge
        // removed IDs or lower the effective age of any accepted prior row.
        const aged=rows.map(row=>({...row,ageSeconds:Math.max(row.ageSeconds,age(byId.get(row.predictionId),prior.checkedAt,t))}));
        store(c,stop,receipt,aged,false,t);accepted.set(stop,aged);
      }else store(c,stop,receipt,rows.map(row=>({...row})),false,t);
    }
    return {...value,predictions:[...byStop].flatMap(([stop,rows])=>rejected.has(stop)?[]:accepted.get(stop)||rows)};
  }
  function filterCurrent(c,rows){
    const t=now();prune(t);
    return rows.flatMap(row=>{
      const v=values.get(keyOf(c,row.stopId)),receipt=Date.parse(row.receivedAt);
      if(!v||v.receipt<receipt)return [row];
      if(v.receipt>receipt||v.conflict)return [];
      const current=fresh(v,t).find(x=>x.predictionId===row.predictionId);
      // The public validator may intentionally omit an unverified shape or
      // destination without invalidating the underlying real stop ETA.
      const agrees=current&&current.arrivalTime===row.arrivalTime&&current.routeId===row.routeId&&current.stopId===row.stopId&&
        (!row.shapeId||current.shapeId===row.shapeId)&&(!row.destination||current.destination===row.destination);
      return agrees?[{...row,ageSeconds:Math.max(row.ageSeconds,current.ageSeconds)}]:[];
    });
  }
  function read(c){
    const t=now();prune(t);
    return [...values.values()].filter(v=>belongs(v,c)).flatMap(v=>fresh(v,t));
  }
  return {remember,read,filterCurrent,clearFeed,clearRoute};
}
module.exports={createDirectObservationHistory};
