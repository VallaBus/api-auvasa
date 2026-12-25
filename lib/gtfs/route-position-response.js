// Build a line-scoped position response without inventing a scheduled trip.
// A real GTFS-RT VehiclePosition may contain a route_id but no trip_id.
const DEFAULT_MAX_AGE_SECONDS = 90;
function formatRouteVehiclePositions({routes, positions, trips, routeFields, publicTripId, now = Date.now, maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS}) {
  const routeById = new Map(routes.map(route => [route.route_id, route]));
  const tripRoute = new Map(trips.map(trip => [trip.trip_id, trip.route_id]));
  return positions.flatMap(position => {
    const validCoordinateInput = value => typeof value === 'number' || (typeof value === 'string' && value.trim() !== '');
    if (!validCoordinateInput(position.latitude) || !validCoordinateInput(position.longitude)) return [];
    const latitude = Number(position.latitude);
    const longitude = Number(position.longitude);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return [];
    // For route-only positions the feed has no trip to provide schedule context.
    // Require a recent local receipt and an unexpired GTFS-RT record; this is
    // explicitly not represented as the vehicle measurement timestamp.
    const createdSeconds = Number(position.created_timestamp);
    const expirationSeconds = Number(position.expiration_timestamp);
    const ageSeconds = (now() / 1000) - createdSeconds;
    if (!position.trip_id && (!Number.isFinite(createdSeconds) || createdSeconds <= 0 ||
        !Number.isFinite(expirationSeconds) || expirationSeconds <= now() / 1000 ||
        ageSeconds < 0 || ageSeconds > maxAgeSeconds)) return [];
    let routeId = position.route_id;
    if (position.trip_id) {
      const linkedRoute = tripRoute.get(position.trip_id);
      if (!linkedRoute || (routeId && routeId !== linkedRoute)) return [];
      routeId = routeId || linkedRoute;
    }
    const route = routeById.get(routeId);
    if (!route) return [];
    return [{
      lineaId: route.route_id,
      ...routeFields(route),
      tripId: position.trip_id ? publicTripId(position.trip_id) : null,
      vehicleId: publicTripId(position.vehicle_id || position.id || null),
      latitud: latitude,
      longitud: longitude,
      velocidad: position.speed ?? null,
      timestamp: position.timestamp ?? null,
      receivedAt: Number.isFinite(createdSeconds) && createdSeconds > 0 ? new Date(createdSeconds * 1000).toISOString() : null,
      isUpdated: position.isUpdated ?? null,
    }];
  });
}
module.exports = {formatRouteVehiclePositions};
