// A geometry-only view: a shape is not the identity of an operational trip.
// Stops are included only if every compatible static trip serves them.
const {publicStopCode} = require('./compatibility');

const featureCollection = features => ({type:'FeatureCollection',features});
const validCoords = (lat,lon) => Number.isFinite(lat) && Number.isFinite(lon) &&
  Math.abs(lat)<=90 && Math.abs(lon)<=180;
const validId = id => typeof id==='string' && id.length<=200 && /^[a-zA-Z0-9:@_-]+$/.test(id);

function getRouteShapeMap(db,routeId,shapeId,stopId) {
  if (![routeId,shapeId,stopId].every(validId)) return null;
  // Exact IDs only. Neither a public stop code nor a route alias is sufficient.
  const matching=db.prepare(`SELECT t.trip_id FROM trips t WHERE t.route_id=? AND t.shape_id=?
    AND EXISTS (SELECT 1 FROM stop_times s WHERE s.trip_id=t.trip_id AND s.stop_id=?) LIMIT 1`).get(routeId,shapeId,stopId);
  if (!matching) return null;
  const points=db.prepare('SELECT shape_pt_lat,shape_pt_lon FROM shapes WHERE shape_id=? ORDER BY shape_pt_sequence').all(shapeId);
  if (points.length<2 || points.some(p=>!validCoords(p.shape_pt_lat,p.shape_pt_lon))) return null;
  const stops=db.prepare(`WITH compatible AS MATERIALIZED (
    SELECT t.trip_id FROM trips t WHERE t.route_id=? AND t.shape_id=?
    AND EXISTS (SELECT 1 FROM stop_times st WHERE st.trip_id=t.trip_id AND st.stop_id=?)
  ), common AS (
    SELECT st.stop_id
    FROM compatible c JOIN stop_times st ON st.trip_id=c.trip_id
    GROUP BY st.stop_id HAVING COUNT(DISTINCT st.trip_id)=(SELECT COUNT(*) FROM compatible)
  ) SELECT s.stop_id,s.stop_code,s.stop_name,s.stop_lat,s.stop_lon
    FROM common c JOIN stops s ON s.stop_id=c.stop_id
    ORDER BY s.stop_id`).all(routeId,shapeId,stopId).filter(s=>validCoords(s.stop_lat,s.stop_lon));
  if (!stops.some(s=>s.stop_id===stopId)) return null;
  return {routeId,shapeId,stopId,
    shapes:featureCollection([{type:'Feature',properties:{shape_id:shapeId,route_id:routeId},
      geometry:{type:'LineString',coordinates:points.map(p=>[p.shape_pt_lon,p.shape_pt_lat])}}]),
    stops:featureCollection(stops.map(s=>({type:'Feature',properties:{
      stop_id:s.stop_id,stop_code:publicStopCode(s),stop_name:s.stop_name},
      geometry:{type:'Point',coordinates:[s.stop_lon,s.stop_lat]}})))};
}
module.exports={getRouteShapeMap,validId};
