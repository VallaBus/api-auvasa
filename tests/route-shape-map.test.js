const {DatabaseSync}=require('node:sqlite');
const {getRouteShapeMap,validId}=require('../lib/gtfs/route-shape-map');
let db;
beforeEach(()=>{
 db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE trips(trip_id TEXT PRIMARY KEY,route_id TEXT,shape_id TEXT);
 CREATE TABLE stop_times(trip_id TEXT,stop_id TEXT,stop_sequence INTEGER);
 CREATE TABLE stops(stop_id TEXT,stop_code TEXT,stop_name TEXT,stop_lat REAL,stop_lon REAL);
 CREATE TABLE shapes(shape_id TEXT,shape_pt_lat REAL,shape_pt_lon REAL,shape_pt_sequence INTEGER);
 INSERT INTO trips VALUES('T1','R','SH'),('T2','R','SH'),('T3','R','SH'),('T4','OTHER','SH'),('T5','R','OPPOSITE');
 INSERT INTO stop_times VALUES('T1','S',1),('T1','A',2),('T1','S',3),('T1','B',4),('T2','S',1),('T2','A',2),('T2','C',3),('T3','B',1),('T4','S',1),('T4','D',2),('T5','S',1),('T5','D',2);
 INSERT INTO stops VALUES ('S','999','Selected',41,-4),('A','2','Common',42,-5),('B','999','Same code but distinct',42,-4),('C','3','Other',41,-3),('D','4','Other route',40,-4);
 INSERT INTO shapes VALUES('SH',41.2,-4.2,2),('SH',41.1,-4.1,1),('OPPOSITE',41,-4,1),('OPPOSITE',42,-4,2);`);
});
afterEach(()=>db.close());
test('exact membership, geometry order, repeated stops deduplicated and uncertain stops omitted',()=>{
 const response=getRouteShapeMap(db,'R','SH','S');
 expect(response).toMatchObject({routeId:'R',shapeId:'SH',stopId:'S'});
 expect(response.shapes.features[0].geometry.coordinates).toEqual([[-4.1,41.1],[-4.2,41.2]]);
 expect(response.stops.features.map(f=>f.properties.stop_id)).toEqual(['A','S']);
 expect(response.stops.features.find(f=>f.properties.stop_id==='S').properties.stop_code).toEqual('999');
 expect(JSON.stringify(response)).not.toMatch(/tripId|trip_id|arrival/);
});
test('unknown, wrong-route, numeric code and mismatched shape rejected; separate variant exact',()=>{
 for (const ids of [['NO','SH','S'],['R','MISSING','S'],['R','SH','999'],['R','SH','D'],['R','OPPOSITE','A'],['R','SH','S;DROP']]) expect(getRouteShapeMap(db,...ids)).toBeNull();
 expect(getRouteShapeMap(db,'OTHER','SH','S').stops.features.map(f=>f.properties.stop_id)).toEqual(['D','S']);
 expect(getRouteShapeMap(db,'R','OPPOSITE','S').stops.features.map(f=>f.properties.stop_id)).toEqual(['D','S']);
 expect(validId('EXT:buscyl:123-abc')).toBe(true);
 expect(validId('X'.repeat(201))).toBe(false);
});
test('missing or malformed geometry or selected stop coordinates rejected',()=>{
 db.exec("UPDATE shapes SET shape_pt_lat=91 WHERE shape_id='SH' LIMIT 1".replace(' LIMIT 1',''));
 expect(getRouteShapeMap(db,'R','SH','S')).toBeNull();
});
