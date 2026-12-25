const Database=require('better-sqlite3');
const {indexRouteDestinations,validatePredictionDestinations}=require('../lib/gtfs/prediction-destination');
function fixture(){
 const db=new Database(':memory:');
 db.exec('CREATE TABLE trips(trip_id TEXT,route_id TEXT,shape_id TEXT,trip_headsign TEXT);CREATE TABLE stop_times(trip_id TEXT,stop_id TEXT);'+
 "INSERT INTO trips VALUES('T1','EXT:a:R','EXT:a:OUT','VALLADOLID'),('T2','EXT:a:R','EXT:a:OUT','VALLADOLID'),('T3','EXT:a:R','EXT:a:BACK','LAGUNA'),('T4','EXT:b:R','EXT:b:OUT','OTHER'),('T5','EXT:a:R','EXT:a:CONFLICT','A'),('T6','EXT:a:R','EXT:a:CONFLICT','B'),('T7','EXT:a:R','EXT:a:MISSING','A'),('T8','EXT:a:R','EXT:a:MISSING',NULL);"+
 "INSERT INTO stop_times VALUES('T1','EXT:a:S'),('T2','EXT:a:S'),('T1','EXT:a:S2'),('T3','EXT:a:S'),('T4','EXT:b:S'),('T5','EXT:a:S'),('T6','EXT:a:S'),('T7','EXT:a:S'),('T8','EXT:a:S');");
 return db;
}
const row=(shapeId,destination,stopId='EXT:a:S',routeId='EXT:a:R')=>({routeId,stopId,predictionId:'OPAQUE',arrivalTime:'2026-12-25T18:00:00Z',shapeId,destination});
test('exact route/shape/stop consensus, shared stop and opposite direction, no selection of trip',async()=>{
 const db=fixture();
 try{
 const load=jest.fn(id=>indexRouteDestinations(db,id));
 const input=[row('EXT:a:OUT','VALLADOLID'),row('EXT:a:BACK','LAGUNA'),row('EXT:a:OUT','VALLADOLID','EXT:a:S2'),row('EXT:b:OUT','OTHER','EXT:b:S','EXT:b:R')];
 expect(await validatePredictionDestinations(input,load)).toEqual(input);
 expect(load).toHaveBeenCalledTimes(2);
 }finally{db.close();}
});
test('unknown/mismatched tuple removes shape, conflicting/blank/mismatch removes destination but preserves ETA',async()=>{
 const db=fixture();
 try{
 const input=[row('EXT:a:OUT','LAGUNA'),row('EXT:a:CONFLICT','A'),row('EXT:a:MISSING','A'),row('EXT:a:OUT','VALLADOLID','EXT:a:UNKNOWN'),row('EXT:b:OUT','OTHER')];
 const out=await validatePredictionDestinations(input,id=>indexRouteDestinations(db,id));
 expect(out.every(r=>!Object.hasOwn(r,'destination')&&r.arrivalTime===input[0].arrivalTime)).toBe(true);
 expect(out.slice(0,3).every(r=>r.shapeId)).toBe(true);
 expect(out.slice(3).every(r=>!Object.hasOwn(r,'shapeId'))).toBe(true);
 }finally{db.close();}
});
test('old rows never read destination index; a database failure keeps actual ETA without optional metadata',async()=>{
 const load=jest.fn(()=>{throw Error('offline');});
 const old={routeId:'EXT:a:R',stopId:'EXT:a:S',predictionId:'OPAQUE',arrivalTime:'2026-12-25T18:00:00Z'};
 expect(await validatePredictionDestinations([old],load)).toEqual([old]);
 expect(load).not.toHaveBeenCalled();
 expect(await validatePredictionDestinations([row('EXT:a:OUT','VALLADOLID')],load)).toEqual([old]);
});
