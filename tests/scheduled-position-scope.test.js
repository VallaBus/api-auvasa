const {indexScheduledPositionProof}=require('../lib/gtfs/scheduled-position-scope');
const p='EXT:fixture:',r={route_id:p+'route'},f={prefix:p,demandUrl:'http://private/interest',demandShapePositions:true},o={shapePositions:true,demand:true,positions:true,stopIds:[p+'stop']};
const trip={trip_id:p+'trip@20261226',route_id:r.route_id,shape_id:p+'shape',service_id:'service'},st={trip_id:trip.trip_id,stop_sequence:9,stop_id:p+'stop'};
const row={trip_id:trip.trip_id,stop_sequence:9,fechaHoraLlegada:'2026-12-26T14:14:00+01:00'};
const proof=(trips=[trip],stops=[st],route=r,feed=f,obs=o,schedule=row)=>indexScheduledPositionProof(trips,stops)(route,feed,obs,schedule);
test('exact static trip+sequence+route+shape and verified physical stop group; no trip or delay inferred',()=>{
 expect(proof()).toEqual({shapeId:p+'shape',stopId:p+'stop'});
 expect(proof([trip,trip],[st,st])).toEqual({shapeId:p+'shape',stopId:p+'stop'});
 expect(row).toEqual({trip_id:trip.trip_id,stop_sequence:9,fechaHoraLlegada:'2026-12-26T14:14:00+01:00'});
});
test('same trip repeated at different sequences uses exact requested occurrence; missing/ambiguous key omitted',()=>{
 const other={...st,stop_sequence:19,stop_id:p+'other'};
 expect(proof([trip],[st,other],r,f,{...o,stopIds:[p+'stop',p+'other']},{...row,stop_sequence:19})).toEqual({shapeId:p+'shape',stopId:p+'other'});
 expect(proof([trip],[st,{...st,stop_id:p+'other'}],r,f,{...o,stopIds:[p+'stop',p+'other']})).toBeUndefined();
 expect(proof([trip],[st,{...st,stop_id:null},st])).toBeUndefined();
 expect(proof([trip],[st],r,f,o,{...row,stop_sequence:19})).toBeUndefined();
 expect(proof([trip],[st],r,f,o,{...row,stop_sequence:'9'})).toBeUndefined();
});
test('ambiguous trip evidence including route/shape/service conflicts permanently suppresses proof',()=>{
 for(const bad of [{...trip,route_id:p+'other'},{...trip,shape_id:p+'other'},{...trip,service_id:'other'},{...trip,shape_id:null}]){
  expect(proof([trip,bad,trip])).toBeUndefined();
 }
 expect(proof([{...trip,route_id:p+'other'}])).toBeUndefined();
});
test('wrong namespace, malformed identifiers, unverified aliases and no capability omit metadata',()=>{
 for(const bad of [{...trip,shape_id:'EXT:other:shape'},{...trip,shape_id:p+'bad shape'},{...trip,shape_id:p}])expect(proof([bad])).toBeUndefined();
 expect(proof([trip],[{...st,stop_id:'EXT:other:stop'}],r,f,{...o,stopIds:['EXT:other:stop']})).toBeUndefined();
 expect(proof([trip],[st],r,f,{...o,stopIds:[]})).toBeUndefined();
 expect(proof([trip],[st],r,f,{...o,stopIds:[p+'other']})).toBeUndefined();
 expect(proof([trip],[st],r,{...f,demandShapePositions:false})).toBeUndefined();
 expect(proof([trip],[st],r,f,null)).toBeUndefined();
 expect(proof([trip],[st],r,f,{...o,shapePositions:false})).toBeUndefined();
 expect(proof([trip],[st],{route_id:'19'},f,o)).toBeUndefined();
});
