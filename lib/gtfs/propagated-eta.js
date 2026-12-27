const {createHash}=require('node:crypto');
const {safeDestination}=require('./prediction-destination');

const MAX_ROWS=60000,MAX_AGE=90,MAX_SEGMENT=1800;
const median=values=>{
  const sorted=[...values].sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2;
};

// One bounded route-wide query, lazy and scoped to the static epoch. Keep
// exact trip/stop order internally; the output never links a trip.
function indexRouteTrips(db,routeId) {
  const rows=db.prepare(`SELECT t.trip_id,t.service_id,t.shape_id,t.trip_headsign,
    st.stop_id,st.stop_sequence,st.arrival_timestamp,s.stop_lat,s.stop_lon FROM trips t
    JOIN stop_times st ON st.trip_id=t.trip_id LEFT JOIN stops s ON s.stop_id=st.stop_id WHERE t.route_id=? AND t.shape_id IS NOT NULL
    ORDER BY t.trip_id,st.stop_sequence LIMIT ${MAX_ROWS+1}`).all(routeId);
  if (rows.length>MAX_ROWS) return null;
  const shapes=new Map();
  for (const row of rows) {
    if (!row.shape_id) continue;
    if (!shapes.has(row.shape_id)) shapes.set(row.shape_id,new Map());
    const trips=shapes.get(row.shape_id);
    if (!trips.has(row.trip_id)) trips.set(row.trip_id,{serviceId:row.service_id,destination:row.trip_headsign,stops:[]});
    trips.get(row.trip_id).stops.push({id:row.stop_id,sequence:row.stop_sequence,seconds:row.arrival_timestamp,lat:row.stop_lat,lon:row.stop_lon});
  }
  return shapes;
}

function physicallyPlausible(stops,a,b) {
  // Straight-line distance is a lower bound. Minute-rounded GTFS schedules
  // may assign the same time to adjacent stops, only tolerate short hops.
  const rad=x=>x*Math.PI/180;
  for(let i=a;i<b;i++){
    const p=stops[i],q=stops[i+1],seconds=q.seconds-p.seconds;
    if(![p.lat,p.lon,q.lat,q.lon].every(Number.isFinite)||Math.abs(p.lat)>90||Math.abs(q.lat)>90||
      Math.abs(p.lon)>180||Math.abs(q.lon)>180||!Number.isInteger(p.seconds)||!Number.isInteger(q.seconds)||seconds<0||
      !Number.isInteger(p.sequence)||!Number.isInteger(q.sequence)||q.sequence<=p.sequence)return false;
    const h=Math.sin(rad(q.lat-p.lat)/2)**2+Math.cos(rad(p.lat))*Math.cos(rad(q.lat))*Math.sin(rad(q.lon-p.lon)/2)**2;
    const distance=2*6371000*Math.asin(Math.sqrt(Math.min(1,h)));
    if(seconds===0?distance>100:distance/seconds>120/3.6)return false;
  }
  return true;
}
function segment(trips,source,target,activeToday,activeYesterday) {
  const signatures=new Map(),durations=[],destinations=new Set();
  for (const [tripId,trip] of trips) {
    if(!activeToday.has(trip.serviceId)&&!activeYesterday.has(trip.serviceId))continue;
    const sourceIndices=trip.stops.flatMap((stop,i)=>stop.id===source?[i]:[]);
    // Previous service dates only contribute overnight stop_times, not
    // normal departures the preceding day. No selection by ETA/trip ID.
    const today=activeToday.has(trip.serviceId);
    const yesterday=activeYesterday.has(trip.serviceId)&&sourceIndices.some(i=>trip.stops[i].seconds>=86400);
    if (!today&&!yesterday) continue;
    const targetIndices=trip.stops.flatMap((stop,i)=>stop.id===target?[i]:[]);
    if (sourceIndices.length!==1||targetIndices.length!==1) return null;
    const a=sourceIndices[0],b=targetIndices[0];
    if (a>=b) return null;
    const start=trip.stops[a],end=trip.stops[b],duration=end.seconds-start.seconds;
    if (!Number.isInteger(start.seconds)||!Number.isInteger(end.seconds)||!Number.isInteger(start.sequence)||!Number.isInteger(end.sequence)||
      start.sequence>=end.sequence||duration<=0||duration>MAX_SEGMENT||!physicallyPlausible(trip.stops,a,b)) return null;
    signatures.set(tripId,b-a); durations.push(duration); destinations.add(safeDestination(trip.destination));
  }
  if (!durations.length) return null;
  const duration=median(durations),spread=Math.max(...durations)-Math.min(...durations);
  if (spread>60||spread>duration*.2) return null;
  return {duration:Math.round(duration),signatures,destination:destinations.size===1?[...destinations][0]:null};
}

// Different candidate predecessor cohorts must have the same possible trips,
// and nearest must be uniquely no farther in every trip.
function couldPrecede(trips,source,target,activeToday,activeYesterday) {
  for(const trip of trips.values()) {
    if(!activeToday.has(trip.serviceId)&&!activeYesterday.has(trip.serviceId))continue;
    const sourceIndices=trip.stops.flatMap((stop,i)=>stop.id===source?[i]:[]);
    if(!activeToday.has(trip.serviceId)&&!(activeYesterday.has(trip.serviceId)&&sourceIndices.some(i=>trip.stops[i].seconds>=86400)))continue;
    if(sourceIndices.some(i=>trip.stops.slice(i+1).some(stop=>stop.id===target)))return true;
  }
  return false;
}
function dominates(a,b) {
  if(a.segment.signatures.size!==b.segment.signatures.size)return false;
  let strict=false;
  for(const [id,distance] of a.segment.signatures){
    const other=b.segment.signatures.get(id);
    if(other===undefined||distance>other)return false;
    if(distance<other)strict=true;
  }
  return strict;
}
function freshSource(row,now,{allowNow=false}={}) {
  const receipt=Date.parse(row.receivedAt),arrival=Date.parse(row.arrivalTime);
  return !row.predictionType&&typeof row.ageSeconds==='number'&&Number.isFinite(row.ageSeconds)&&row.ageSeconds>=0&&row.ageSeconds<=MAX_AGE&&
    Number.isFinite(receipt)&&receipt<=now&&now-receipt<=MAX_AGE*1000&&Number.isFinite(arrival)&&(allowNow?arrival>=now:arrival>now);
}

function propagatePredictions({routeId,targets,direct,cached,index,activeToday,activeYesterday,now=Date.now()}) {
  if(!index||!activeToday||!activeYesterday)return [];
  const sources=cached.filter(row=>row.routeId===routeId&&row.shapeId&&index.has(row.shapeId)&&freshSource(row,now));
  // Bound work under unusually many independent clients. Abstain rather
  // than silently sampling or guessing which observation cohort to use.
  if(new Set(sources.map(row=>JSON.stringify([row.shapeId,row.stopId]))).size>32||sources.length>512)return [];
  const result=[];
  for(const target of targets) {
    if(direct.some(row=>row.stopId===target&&row.routeId===routeId&&freshSource(row,now,{allowNow:true})))continue;
    const shapes=new Map();
    for(const row of sources) {
      if(row.stopId===target)continue;
      if(!shapes.has(row.shapeId))shapes.set(row.shapeId,new Map());
      const cohorts=shapes.get(row.shapeId);
      if(!cohorts.has(row.stopId))cohorts.set(row.stopId,[]);
      cohorts.get(row.stopId).push(row);
    }
    const derived=[];
    for(const [shapeId,cohorts] of shapes){
      const matching=[];let uncertainPredecessor=false;
      for(const [source,rows] of cohorts) {
        const proof=segment(index.get(shapeId),source,target,activeToday,activeYesterday);
        if(proof)matching.push({source,rows,segment:proof});
        else if(couldPrecede(index.get(shapeId),source,target,activeToday,activeYesterday))uncertainPredecessor=true;
      }
      if(uncertainPredecessor)continue;
      const selected=matching.find(a=>matching.every(b=>a===b||dominates(a,b)));
      if(!selected)continue;
      for(const row of selected.rows) {
        const arrival=Date.parse(row.arrivalTime)+selected.segment.duration*1000;
        if(!Number.isFinite(arrival)||arrival<=now)continue;
        const predictionId='derived:'+createHash('sha256').update(JSON.stringify([routeId,shapeId,row.stopId,row.predictionId,target])).digest('hex');
        const destination=selected.segment.destination;
        derived.push({sourcePredictionId:row.predictionId,row:{routeId,shapeId,stopId:target,predictionId,
          arrivalTime:new Date(arrival).toISOString(),receivedAt:row.receivedAt,
          ageSeconds:Math.max(row.ageSeconds,Math.ceil((now-Date.parse(row.receivedAt))/1000)),
          ...(destination&&safeDestination(row.destination)===destination?{destination}:{}),
          predictionType:'propagated',sourceStopId:row.stopId}});
      }
    }
    // A conflicting opaque prediction across variants is not a proven bus.
    const occurrences=new Map();
    for(const item of derived)occurrences.set(item.sourcePredictionId,(occurrences.get(item.sourcePredictionId)||0)+1);
    result.push(...derived.filter(item=>occurrences.get(item.sourcePredictionId)===1).map(item=>item.row));
  }
  return result;
}
// A single candidate lookup across the entire explicit target request.
// Static order evaluation is local; it never consults any earlier stop itself.
function chooseLookbackCandidate({index,targets,activeToday,activeYesterday,wallSeconds,elapsedSeconds}) {
  // Standard GTFS feed: each service date has its own noon-minus-12 anchor.
  // Adjacent anchors are not necessarily 24h apart during DST. Old feeds
  // keep their exact wall-clock admission logic and the same hard bounds.
  const todaySeconds=elapsedSeconds===undefined?wallSeconds:elapsedSeconds?.today;
  const yesterdaySeconds=elapsedSeconds===undefined?wallSeconds+86400:elapsedSeconds?.yesterday;
  if(!index||!Number.isFinite(todaySeconds)||!Number.isFinite(yesterdaySeconds))return null;
  const selections=[];
  for(const target of targets){
    const variants=[];
    for(const [shapeId,trips] of index){
      let nearest=null,example=null,ambiguous=false;
      for(const trip of trips.values()){
        if(!activeToday.has(trip.serviceId)&&!activeYesterday.has(trip.serviceId))continue;
        const hits=trip.stops.flatMap((stop,i)=>stop.id===target?[i]:[]);
        for(const i of hits){
          const seconds=trip.stops[i].seconds;
          if(!Number.isInteger(seconds))continue;
          const possible=[];
          if(activeToday.has(trip.serviceId))possible.push(seconds-todaySeconds);
          if(activeYesterday.has(trip.serviceId)&&seconds>=86400)possible.push(seconds-yesterdaySeconds);
          for(const d of possible)if(d>=-600&&d<=1800){
            if(hits.length!==1)ambiguous=true;
            if(nearest===null||Math.abs(d)<Math.abs(nearest)){nearest=d;example={trip,index:i};}
          }
        }
      }
      if(nearest!==null)variants.push({shapeId,trips,nearest,example,ambiguous});
    }
    // Multiple plausible active variants cannot justify picking one bus.
    if(variants.length!==1||variants[0].ambiguous)continue;
    const v=variants[0];
    const earlier=[...new Set(v.example.trip.stops.slice(0,v.example.index).map(s=>s.id).reverse())];
    const options=[];
    // Evaluate local earlier stop identities (no source scans). Conservative
    // bounded set nearest to target; never claim an untested alternative.
    for(const source of earlier.slice(0,32)){
      const proof=segment(v.trips,source,target,activeToday,activeYesterday);
      if(proof)options.push({source,segment:proof});
    }
    const winner=options.find(a=>options.every(b=>a===b||dominates(a,b)));
    if(winner){
      const ordered=[winner],remaining=options.filter(a=>a!==winner);
      while(ordered.length<8&&remaining.length){
        const next=remaining.find(a=>remaining.every(b=>a===b||dominates(a,b)));
        if(!next)break;
        ordered.push(next);remaining.splice(remaining.indexOf(next),1);
      }
      selections.push({target,shapeId:v.shapeId,source:winner.source,earlier:ordered.map(x=>x.source),duration:winner.segment.duration,nearSeconds:v.nearest});
    }
  }
  return selections.sort((a,b)=>Math.abs(a.nearSeconds)-Math.abs(b.nearSeconds)||a.target.localeCompare(b.target))[0]||null;
}
// Pending reflects a genuine outstanding producer request; an expired empty
// result cannot advertise fresh merely because the previous rows were fresh.
const predictionsState=(state,rows)=>state==='pending'?'pending':rows.length?'fresh':'unavailable';
module.exports={indexRouteTrips,propagatePredictions,segment,freshSource,predictionsState,chooseLookbackCandidate};
