const {makeObservations}=require('../lib/gtfs/observations');
const route={route_id:'EXT:test:r1'};
const enabled={agency_key:'External:test',prefix:'EXT:test:',realtimeVehiclePositions:{url:'http://localhost/vp'},stopPredictionsUrl:'http://localhost/predictions'};
const group=(...members)=>({members:members.map(stop_id=>({stop_id,stop_code:'470183'}))});
test('exact static UUID, verified alias, reject distinct physical groups despite same public code',()=>{
 const input={route,agencies:[enabled],active:new Set(['External:test']),ready:true,date:null};
 const stopIds=new Set(['EXT:test:uuid1','EXT:test:uuid2']);
 expect(makeObservations({...input,stopIds,stopGroups:[group('old','EXT:test:uuid1')]})).toEqual({positions:true,predictions:true,stopIds:['EXT:test:uuid1']});
 expect(makeObservations({...input,stopIds,stopGroups:[group('old','EXT:test:uuid1'),group('EXT:test:uuid2')]})).toEqual({positions:true,predictions:false,stopIds:[]});
 expect(makeObservations({...input,stopIds,stopGroups:[group('old','EXT:test:uuid1'),group('EXT:other:uuid1')]})).toEqual({positions:true,predictions:true,stopIds:['EXT:test:uuid1']});
 expect(makeObservations({...input,stopIds,stopGroups:[group('EXT:test:not-served')]})).toEqual({positions:true,predictions:false,stopIds:[]});
});
test('urban, disabled, dated, inactive, static-only do not advertise',()=>{
 const base={route,agencies:[enabled],active:new Set(['External:test']),ready:true,date:null,stopIds:new Set(['EXT:test:uuid1']),stopGroups:[group('EXT:test:uuid1')]};
 for(const override of [{route:{route_id:'1'}},{route:{route_id:'EXT:other:r1'}},{active:new Set()},{ready:false},{date:'20261225'},{agencies:[{agency_key:'External:test',prefix:'EXT:test:'}]}]){
   expect(makeObservations({...base,...override})).toBeUndefined();
 }
 expect(makeObservations({...base,agencies:[{...enabled,stopPredictionsUrl:undefined}]})).toEqual({positions:true,predictions:false,stopIds:[]});
 expect(makeObservations({...base,agencies:[{...enabled,realtimeVehiclePositions:undefined}]})).toEqual({positions:false,predictions:true,stopIds:['EXT:test:uuid1']});
});
