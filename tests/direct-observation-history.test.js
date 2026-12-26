const {createDirectObservationHistory}=require('../lib/gtfs/direct-observation-history');
const stamp=Date.parse('2026-12-26T09:00:00Z'),context={feed:{agency_key:'External:x'},digest:'a'.repeat(64),route:'r'};
let clock,history;
beforeEach(()=>{clock=stamp;history=createDirectObservationHistory({now:()=>clock});});
const row=(id='p',changes={})=>({routeId:'EXT:x:r',stopId:'EXT:x:s',predictionId:id,shapeId:'EXT:x:h',destination:'Town',
  receivedAt:new Date(stamp).toISOString(),ageSeconds:0,arrivalTime:new Date(stamp+180000).toISOString(),...changes});
const remember=(predictions,conflicts)=>history.remember(context,{predictions},{conflicts});
test('pending/empty retains original future direct evidence, never refreshes clock',()=>{
 remember([row()]);clock+=10000;remember([]);expect(history.read(context)[0]).toMatchObject({predictionId:'p',receivedAt:new Date(stamp).toISOString(),ageSeconds:10});
 clock+=80001;expect(history.read(context)).toEqual([]);
});
test('new direct cohort replaces old absent IDs and older later response cannot resurrect',()=>{
 remember([row('a'),row('b')]);clock+=10000;remember([row('b',{receivedAt:new Date(clock).toISOString(),ageSeconds:0})]);
 expect(history.read(context).map(x=>x.predictionId)).toEqual(['b']);
 expect(remember([row('a')]).predictions).toEqual([]);
 expect(history.filterCurrent(context,[row('a')])).toEqual([]);
 expect(history.read(context).map(x=>x.predictionId)).toEqual(['b']);
});
test('same receipt conflict invalidates prior and other cache batch cannot resurrect it',()=>{
 remember([row('a')]);clock+=5000;
 expect(remember([row('a',{arrivalTime:new Date(stamp+200000).toISOString()})]).predictions).toEqual([]);
 expect(history.read(context)).toEqual([]);expect(history.filterCurrent(context,[row('a')])).toEqual([]);
 expect(remember([row('a')]).predictions).toEqual([]);
 clock+=1000;expect(remember([row('a',{receivedAt:new Date(clock).toISOString()})]).predictions).toHaveLength(1);
});
test('same source receipt cannot resurrect removed IDs or reduce effective age',()=>{
 remember([row('a',{ageSeconds:20}),row('b')]);clock+=5000;
 const newRows=remember([row('a')]).predictions;expect(newRows[0].ageSeconds).toBe(25);
 expect(history.read(context).map(x=>x.predictionId)).toEqual(['a']);
 expect(remember([row('a'),row('b')]).predictions).toEqual([]);
});
test('same-response conflict tombstone, digest/feed isolation, future ETA only',()=>{
 remember([row()]);remember([] ,new Map([['EXT:x:s',stamp]]));expect(history.read(context)).toEqual([]);
 expect(remember([row()]).predictions).toEqual([]);
 history.clearFeed('External:x');remember([row('near',{arrivalTime:new Date(stamp+2000).toISOString()})]);
 expect(history.read({...context,digest:'b'.repeat(64)})).toEqual([]);
 clock+=2001;expect(history.read(context)).toEqual([]);
});
test('verified shape/destination may be stripped without discarding legitimate direct ETA',()=>{
 remember([row()]);const {shapeId,destination,...without}=row();
 expect(history.filterCurrent(context,[without])).toHaveLength(1);
 expect(history.filterCurrent(context,[row('p',{shapeId:'wrong'})])).toEqual([]);
});
