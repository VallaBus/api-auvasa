// A route-variant destination is not proof of a scheduled trip identity.
const idPattern = /^[a-zA-Z0-9:_-]{1,256}$/;
function validShapeId(value) {
  return typeof value === 'string' && idPattern.test(value);
}
function safeDestination(value) {
  if (typeof value !== 'string' || value.length > 160 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
  return value.trim() || null;
}

// One batch per exact route/static generation. Missing and conflicting
// headsigns both suppress a destination. Shape/stop identity stays separate.
function indexRouteDestinations(db, routeId) {
  const rows=db.prepare(
    'SELECT DISTINCT t.shape_id, st.stop_id, t.trip_headsign ' +
    'FROM trips t JOIN stop_times st ON st.trip_id=t.trip_id ' +
    'WHERE t.route_id=? AND t.shape_id IS NOT NULL'
  ).all(routeId);
  const shapes=new Map();
  for (const row of rows) {
    if (!row.shape_id || !row.stop_id) continue;
    if (!shapes.has(row.shape_id)) shapes.set(row.shape_id,new Map());
    const stops=shapes.get(row.shape_id),destination=safeDestination(row.trip_headsign);
    if (!stops.has(row.stop_id)) stops.set(row.stop_id,destination);
    else if (stops.get(row.stop_id)!==destination) stops.set(row.stop_id,null);
  }
  return shapes;
}

async function validatePredictionDestinations(predictions, loadIndex) {
  const routes=new Map();
  for (const row of predictions) if (row.shapeId && !routes.has(row.routeId))
    routes.set(row.routeId,Promise.resolve().then(()=>loadIndex(row.routeId)).catch(()=>null));
  await Promise.all(routes.values());
  const indices=new Map();
  for (const [route,pending] of routes) indices.set(route,await pending);
  return predictions.map(row=>{
    if (!row.shapeId && !Object.hasOwn(row,'destination')) return row;
    const {shapeId,destination,...base}=row;
    const stops=indices.get(row.routeId)?.get(shapeId);
    if (!stops?.has(row.stopId)) return base;
    const consensus=stops.get(row.stopId);
    return {...base,shapeId,...(consensus && safeDestination(destination)===consensus ? {destination:consensus} : {})};
  });
}
module.exports={validShapeId,safeDestination,indexRouteDestinations,validatePredictionDestinations};
