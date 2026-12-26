const {propagatePredictions,segment,indexRouteTrips,predictionsState}=require('../lib/gtfs/propagated-eta');
const {DatabaseSync}=require('node:sqlite');
const stamp=Date.parse('2026-12-26T09:00:00Z'),routeId='EXT:fixture:R',shapeId='EXT:fixture:SH';
const date=new Set(['day']),empty=new Set();
const raw=(stop,id='prediction',changes={})=>({routeId,shapeId,stopId:stop,predictionId:id,
 arrivalTime:new Date(stamp+60000).toISOString(),receivedAt:new Date(stamp-10000).toISOString(),ageSeconds:10,destination:'Town',...changes});
const trip=(stops,serviceId='day')=>({serviceId,destination:'Town',stops:stops.map(([id,seconds,lat=41,lon=-4],sequence)=>({id,seconds,sequence,lat,lon}))});
const makeIndex=(...trips)=>new Map([[shapeId,new Map(trips.map((t,i)=>['t'+i,t]))]]);
const run=(index,cached,direct=[],changes={})=>propagatePredictions({routeId,targets:['C'],direct,cached,index,activeToday:date,activeYesterday:empty,now:stamp,...changes});
const base=makeIndex(trip([['A',100],['B',200],['C',400]]),trip([['A',1000],['B',1100],['C',1300]]));
test('nearest predecessor cohort uses original receipt, exact variant and duration, never trip identity',()=>{
 const rows=run(base,[raw('A','far'),raw('B','near1'),raw('B','near2')]);
 expect(rows).toHaveLength(2);
 for(const row of rows){
   expect(row).toMatchObject({routeId,shapeId,stopId:'C',sourceStopId:'B',destination:'Town',predictionType:'propagated',ageSeconds:10,
      receivedAt:new Date(stamp-10000).toISOString(),arrivalTime:new Date(stamp+260000).toISOString()});
   expect(row.predictionId).toMatch(/^derived:[0-9a-f]{64}$/);
   expect(row.tripId).toBeUndefined();expect(row.trip_id).toBeUndefined();
 }
 expect(rows[0].predictionId).not.toBe(rows[1].predictionId);
});
test('direct always wins; expired rows, already-past forecast and chained predictions are excluded',()=>{
 expect(run(base,[raw('B')],[raw('C','direct')])).toEqual([]);
 expect(run(base,[raw('B','x',{ageSeconds:91})])).toEqual([]);
 expect(run(base,[raw('B','x',{receivedAt:new Date(stamp-91000).toISOString()})])).toEqual([]);
 expect(run(base,[raw('B','x',{arrivalTime:new Date(stamp-1).toISOString()})])).toEqual([]);
 expect(run(base,[raw('B','x',{predictionType:'propagated'})])).toEqual([]);
 expect(run(base,[raw('B','x',{shapeId:'wrong'})])).toEqual([]);
 expect(run(base,[raw('B','x',{routeId:'other'})])).toEqual([]);
});
test('no uncertain circular order, missing occurrence, reversed, bad time or disagreeing duration',()=>{
 for(const bad of [
  trip([['B',100],['C',200],['B',300]]),trip([['B',100],['C',200],['C',300]]),
  trip([['C',100],['B',200]]),trip([['B',100],['A',200]]),
  trip([['B',100],['C',90]]),trip([['B',100],['C',4000]]),
  trip([['B',100],['C',500]])
 ])expect(run(makeIndex(trip([['B',100],['C',300]]),bad),[raw('B')])).toEqual([]);
});
test('incomparable candidate nearest order abstains',()=>{
 const idx=makeIndex(trip([['A',100],['B',200],['C',300]]),trip([['B',100],['A',200],['C',300]]));
 expect(run(idx,[raw('A','a'),raw('B','b')])).toEqual([]);
});
test('prior overnight service admitted only for GTFS extended hours and same exact order',()=>{
 const idx=makeIndex(trip([['B',86500],['C',86700]],'yesterday'));
 expect(run(idx,[raw('B')])).toEqual([]);
 expect(run(idx,[raw('B')],[],{activeYesterday:new Set(['yesterday'])})).toHaveLength(1);
 const earlier=makeIndex(trip([['B',500],['C',700]],'yesterday'));
 expect(run(earlier,[raw('B')],[],{activeYesterday:new Set(['yesterday'])})).toEqual([]);
});
test('real SQL index orders stop_times and excludes wrong route',()=>{
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE trips(trip_id TEXT,route_id TEXT,service_id TEXT,shape_id TEXT,trip_headsign TEXT);
 CREATE TABLE stop_times(trip_id TEXT,stop_id TEXT,stop_sequence INTEGER,arrival_timestamp INTEGER);
 CREATE TABLE stops(stop_id TEXT,stop_lat REAL,stop_lon REAL);
 INSERT INTO stops VALUES('B',41,-4),('C',41,-4),('D',41,-4);
 INSERT INTO trips VALUES('T1','R','day','S','Town'),('T2','other','day','S','Town');
 INSERT INTO stop_times VALUES('T1','C',3,300),('T1','B',2,100),('T2','D',1,500);`);
 const result=indexRouteTrips(db,'R');expect(result.get('S').size).toBe(1);
 expect(result.get('S').get('T1').stops.map(s=>s.id)).toEqual(['B','C']);db.close();
});
test('invalid nearer or ambiguous earlier candidate never falls back to farther source',()=>{
 const idx=makeIndex(trip([['A',100],['B',200],['B',250],['C',400]]),trip([['A',1000],['B',1100],['C',1300]]));
 expect(run(idx,[raw('A','far'),raw('B','ambiguous')])).toEqual([]);
});

test('impossible physical segment and missing coordinates abstain',()=>{
 const fast=makeIndex(trip([['B',100,41,-4],['C',110,42,-4]]));
 expect(run(fast,[raw('B')])).toEqual([]);
 const missing=makeIndex(trip([['B',100,null,-4],['C',300,41,-4]]));
 expect(run(missing,[raw('B')])).toEqual([]);
});
test('bounded large source set abstains rather than choosing an unrepresentative subset',()=>{
 const rows=Array.from({length:513},(_,i)=>raw('B','source'+i));
 expect(run(base,rows)).toEqual([]);
});

test('last row expiring changes status to unavailable except genuine pending',()=>{
 expect(predictionsState('fresh',[])).toBe('unavailable');
 expect(predictionsState('pending',[])).toBe('pending');
 expect(predictionsState('unavailable',[{}])).toBe('fresh');
});
