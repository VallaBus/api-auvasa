// Static-only proof for independent route/shape positions on a scheduled card.
// The selected trip remains a real scheduled trip, never an observed vehicle.
const sequenceKey=(tripId,sequence)=>typeof tripId==='string'&&tripId.length>0&&Number.isInteger(sequence)&&sequence>=0
  ?JSON.stringify([tripId,sequence]):null;
const exactScoped=(prefix,id)=>typeof id==='string'&&id.startsWith(prefix)&&/^[a-zA-Z0-9_-]{1,256}$/.test(id.slice(prefix.length));
function mergeEvidence(map,key,value,equal){
  if(map.has(key)){if(map.get(key)===null||value===null||!equal(map.get(key),value))map.set(key,null);}
  else map.set(key,value);
}
function indexScheduledPositionProof(trips,stopTimes){
  const tripEvidence=new Map(),stopEvidence=new Map();
  for(const trip of trips){
    if(typeof trip?.trip_id!=='string'||!trip.trip_id)continue;
    const value=typeof trip.route_id==='string'&&typeof trip.shape_id==='string'&&typeof trip.service_id==='string'
      ?{routeId:trip.route_id,shapeId:trip.shape_id,serviceId:trip.service_id}:null;
    mergeEvidence(tripEvidence,trip.trip_id,value,(a,b)=>a.routeId===b.routeId&&a.shapeId===b.shapeId&&a.serviceId===b.serviceId);
  }
  for(const row of stopTimes){
    const key=sequenceKey(row?.trip_id,row?.stop_sequence);
    if(key===null)continue;
    const value=typeof row.stop_id==='string'&&row.stop_id?row.stop_id:null;
    mergeEvidence(stopEvidence,key,value,(a,b)=>a===b);
  }
  return (route,feed,observations,schedule)=>{
    if(feed?.demandShapePositions!==true||!feed.demandUrl||observations?.shapePositions!==true||
       observations.demand!==true||observations.positions!==true||!Array.isArray(observations.stopIds)||!observations.stopIds.length||
       typeof feed.prefix!=='string'||!/^EXT:[a-zA-Z0-9_-]+:$/.test(feed.prefix)||!exactScoped(feed.prefix,route?.route_id))return undefined;
    const key=sequenceKey(schedule?.trip_id,schedule?.stop_sequence);
    if(key===null||!schedule.trip_id.startsWith(feed.prefix))return undefined;
    const trip=tripEvidence.get(schedule.trip_id),stopId=stopEvidence.get(key);
    if(!trip||trip.routeId!==route.route_id||!exactScoped(feed.prefix,trip.shapeId)||
       !exactScoped(feed.prefix,stopId)||!observations.stopIds.includes(stopId))return undefined;
    return {shapeId:trip.shapeId,stopId};
  };
}
module.exports={indexScheduledPositionProof};
