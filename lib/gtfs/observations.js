// Optional route-scoped observations have no asserted scheduled trip identity.
function observationFeed(route, agencies, active) {
  return agencies.find(feed =>
    feed.agency_key.startsWith('External:') && active.has(feed.agency_key) &&
    typeof feed.prefix === 'string' && route.route_id.startsWith(feed.prefix) &&
    (feed.realtimeVehiclePositions || feed.stopPredictionsUrl || feed.demandUrl));
}

// Prediction wire IDs are the exact GTFS stop_id, not the public stop_code.
// A verified alias may resolve a stop to another ID in its physical group;
// do not mix predictions when the requested code identifies distinct groups.
function makeObservations({route, agencies, active, ready, date, stopIds, stopGroups}) {
  if (date || !ready) return undefined;
  const feed = observationFeed(route,agencies,active);
  if (!feed) return undefined;
  const positions = Boolean(feed.realtimeVehiclePositions || feed.demandUrl);
  let predictionStopIds=[];
  if ((feed.stopPredictionsUrl || feed.demandUrl) && stopIds.size) {
    const groups=stopGroups.map(group=>[...new Set(group.members
      .map(stop=>stop.stop_id)
      .filter(id=>stopIds.has(id) && id.startsWith(feed.prefix)))])
      .filter(ids=>ids.length);
    // Exact IDs separate repeated public codes. If the route is served by
    // multiple distinct groups for this request, the selected stop is ambiguous.
    if (groups.length===1) predictionStopIds=groups[0].sort();
  }
  const predictions=predictionStopIds.length>0;
  if (!positions && !predictions) return undefined;
  return {positions,predictions,stopIds:predictionStopIds,...(feed.demandUrl?{demand:true,...(feed.demandShapePositions===true?{shapePositions:true}:{})}:{})};
}
module.exports={observationFeed,makeObservations};
