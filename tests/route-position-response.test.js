const {formatRouteVehiclePositions} = require('../lib/gtfs/route-position-response');

describe('route-level vehicle position response', () => {
  const routes = [
    {route_id:'EXT:buscyl:line-uuid', route_short_name:'M1B'},
    {route_id:'EXT:other:line-uuid', route_short_name:'M1B'},
  ];
  const routeFields = route => ({linea:route.route_short_name});
  const now=Date.parse('2026-12-24T17:05:15Z');
  const format = (positions, trips=[]) => formatRouteVehiclePositions({
    routes:[routes[0]], positions:positions.map(position=>({created_timestamp:1798131910,expiration_timestamp:1798132090,...position})), trips, routeFields, publicTripId:value=>value, now:()=>now,
  });

  test('surfaces route-scoped GPS without creating a trip id', () => {
    const rows = format([{route_id:routes[0].route_id, trip_id:null, vehicle_id:'bus-5', latitude:41.6, longitude:-4.7}]);
    expect(rows).toEqual([expect.objectContaining({linea:'M1B',lineaId:routes[0].route_id,tripId:null,vehicleId:'bus-5',latitud:41.6,longitud:-4.7})]);
  });

  test('preserves valid trip-linked positions, while excluding orphan/mismatched IDs and other namespaces', () => {
    const rows = format([
      {route_id:routes[0].route_id,trip_id:'good',latitude:1,longitude:2},
      {route_id:routes[0].route_id,trip_id:'orphan',latitude:1,longitude:2},
      {route_id:'EXT:other:line-uuid',trip_id:null,latitude:1,longitude:2},
      {route_id:'EXT:other:line-uuid',trip_id:'good',latitude:1,longitude:2},
    ], [{trip_id:'good',route_id:routes[0].route_id}]);
    expect(rows).toHaveLength(1);
    expect(rows[0].tripId).toBe('good');
  });

  test('does not drop zero speed or fabricate timestamp', () => {
    const [row] = format([{route_id:routes[0].route_id,trip_id:null,vehicle_id:'v',latitude:1,longitude:2,speed:0}]);
    expect(row.velocidad).toBe(0);
    expect(row.timestamp).toBeNull();
    expect(row.receivedAt).toBe('2026-12-24T17:05:10.000Z');
  });

  test('fails closed for missing/stale/expired route-only positions and invalid coordinates', () => {
    const rows=format([
      {route_id:routes[0].route_id,vehicle_id:'missing',latitude:1,longitude:2,created_timestamp:null},
      {route_id:routes[0].route_id,vehicle_id:'stale',latitude:1,longitude:2,created_timestamp:1798131824},
      {route_id:routes[0].route_id,vehicle_id:'expired',latitude:1,longitude:2,expiration_timestamp:1798131914},
      {route_id:routes[0].route_id,vehicle_id:'bad-coordinates',latitude:91,longitude:2},
      {route_id:routes[0].route_id,vehicle_id:'missing-coordinates',latitude:null,longitude:2},
      {route_id:routes[0].route_id,vehicle_id:'blank-coordinates',latitude:1,longitude:' '},
      {route_id:routes[0].route_id,vehicle_id:'empty-coordinates',latitude:'',longitude:2},
    ]);
    expect(rows).toEqual([]);
  });
});
