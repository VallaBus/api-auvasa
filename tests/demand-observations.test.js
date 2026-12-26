const {createDemandObservationsManager,parseStopIds}=require('../lib/gtfs/demand-observations');
const {externalAgencies}=require('../lib/gtfs/external-config');
const {realtimeConfigs}=require('../lib/gtfs/import-coordinator');
const {makeObservations}=require('../lib/gtfs/observations');
const start=Date.parse('2026-12-25T17:35:00Z'),digest='a'.repeat(64),feed={agency_key:'External:fixture',prefix:'EXT:fixture:',demandUrl:'http://private/interest'};
const context=(over={})=>({feed,digest,route:'route-a',kind:'stop-predictions',stops:['stop-a'],valid:()=>true,...over});
const eta={routeId:'route-a',stopId:'stop-a',predictionId:'variant:opr',shapeId:'variant',destination:'VALLADOLID',receivedAt:new Date(start-5000).toISOString(),arrivalTime:new Date(start+180000).toISOString(),ageSeconds:10};
const body=(over={})=>({version:1,kind:'stop-predictions',routeId:'route-a',staticSha256:digest,generationId:'gen-a',status:'fresh',coverage:{partial:true},predictions:[eta],...over});
const res=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'content-type':'application/json'}});
test('100 same consumer interests share one POST; legacy read only and stale receipt not renewed',async()=>{
 let time=start;const fetchFn=jest.fn(async()=>res(body()));const m=createDemandObservationsManager({fetchFn,now:()=>time,cacheMs:120000});
 expect(m.cached(context()).predictions).toEqual([]);expect(fetchFn).not.toHaveBeenCalled();
 const results=await Promise.all(Array.from({length:100},()=>m.get(context())));
 expect(fetchFn).toHaveBeenCalledTimes(1);expect(results[0].predictions).toHaveLength(1);expect(fetchFn.mock.calls[0][1].redirect).toBe('error');
 expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({version:1,kind:'stop-predictions',routeId:'route-a',staticSha256:digest,stopIds:['stop-a']});
 expect(results[0].predictions[0]).toMatchObject({predictionId:'EXT:fixture:variant:opr',destination:'VALLADOLID',ageSeconds:10});
 time+=81000;expect(m.cached(context()).predictions).toEqual([]);expect((await m.get(context())).predictions).toEqual([]);expect(fetchFn).toHaveBeenCalledTimes(1);
});
test('wrong cohort, invalid rows, pending subset and negative retry',async()=>{
 let time=start,mode='bad';const fetchFn=jest.fn(async()=>mode==='bad'?res(body({staticSha256:'b'.repeat(64)})):mode==='pending'?res(body({status:'pending',predictions:[eta,{...eta,stopId:'other'}, {...eta,predictionId:'bad',ageSeconds:null}]}),202):res({},429));const m=createDemandObservationsManager({fetchFn,now:()=>time});
 expect((await m.get(context())).predictions).toEqual([]);await m.get(context());expect(fetchFn).toHaveBeenCalledTimes(1);
 time+=6000;mode='pending';const value=await m.get(context());expect(value.state).toBe('pending');expect(value.predictions).toHaveLength(1);
 time+=6000;mode='fail';expect((await m.get(context())).predictions).toEqual([]);expect(m.cached(context()).predictions).toEqual([]);await m.get(context());expect(fetchFn).toHaveBeenCalledTimes(3);
});
test('generation invalidation during flight discards all rows and prevents second dispatch',async()=>{
 let resolve,valid=true;const fetchFn=jest.fn(()=>new Promise(r=>resolve=r)),m=createDemandObservationsManager({fetchFn,now:()=>start});
 const p=m.get(context({valid:()=>valid}));await Promise.resolve();valid=false;m.invalidate(feed.agency_key);resolve(res(body()));
 expect((await p).predictions).toEqual([]);expect(m.cached(context()).predictions).toEqual([]);expect(fetchFn).toHaveBeenCalledTimes(1);
});
test('GPS route-only raw wire, no fabricated timestamp or trip; strict route validation',async()=>{
 const v={routeId:'route-a',shapeId:'variant',vehicleId:'6372',latitude:41.6,longitude:-4.7,receivedAt:eta.receivedAt,ageSeconds:5};
 const m=createDemandObservationsManager({fetchFn:async()=>res(body({kind:'vehicle-positions',positions:[v,{...v,routeId:'other'},{...v,latitude:null}]})),now:()=>start});
 const result=await m.get(context({kind:'vehicle-positions',stops:[]}));expect(result.positions).toEqual([{routeId:'EXT:fixture:route-a',shapeId:'EXT:fixture:variant',vehicleId:'EXT:fixture:6372',latitude:41.6,longitude:-4.7,receivedAt:eta.receivedAt,ageSeconds:5}]);
 expect(result.positions[0]).not.toHaveProperty('tripId');expect(result.positions[0]).not.toHaveProperty('timestamp');
});
test('query and capability strict, scheduled integration unaffected',()=>{
 expect(parseStopIds('EXT:fixture:s2,EXT:fixture:s1')).toEqual(['EXT:fixture:s1','EXT:fixture:s2']);
 for(const v of ['',[], 'EXT:fixture:a,EXT:fixture:a',Array.from({length:9},(_,i)=>'EXT:x:s'+i).join(','),'M13','EXT:x:a%20'])expect(parseStopIds(v)).toBeNull();
 const a=externalAgencies(JSON.stringify({fixture:{staticUrl:'http://private/zip',demandUrl:'http://private/interest'}}));
 expect(a).toHaveLength(1);expect(realtimeConfigs({agencies:a}).external.agencies).toEqual([]);
 expect(externalAgencies(JSON.stringify({fixture:{staticUrl:'http://private/zip',demandUrl:'http://private/interest',vehiclePositionsUrl:'http://private/positions'}}),()=>{})).toEqual([]);
 const cfg={route:{route_id:'EXT:fixture:route-a'},agencies:a,active:new Set(['External:fixture']),ready:true,stopIds:new Set(['EXT:fixture:stop-a']),stopGroups:[{members:[{stop_id:'EXT:fixture:stop-a'}]}]};
 expect(makeObservations(cfg)).toEqual({positions:true,predictions:true,stopIds:['EXT:fixture:stop-a'],demand:true});
 expect(makeObservations({...cfg,date:'20261226'})).toBeUndefined();expect(makeObservations({...cfg,route:{route_id:'19'}})).toBeUndefined();
});

test('conflicting duplicate predictions abstain; overlapping cached batches prefer newer receipt; post-await age rechecked',async()=>{
 let time=start,mode=0;
 const first={...eta,arrivalTime:new Date(start+120000).toISOString()};
 const newer={...eta,receivedAt:new Date(start-1000).toISOString(),ageSeconds:1,arrivalTime:new Date(start+180000).toISOString()};
 const fetchFn=jest.fn(async()=>res(body({predictions:mode===0?[first,{...first,shapeId:'other'}]:mode===1?[first]:mode===2?[newer]:[{...newer,arrivalTime:new Date(start+240000).toISOString()}]})));
 const m=createDemandObservationsManager({fetchFn,now:()=>time,cacheMs:0});
 expect((await m.get(context())).predictions).toEqual([]);
 mode=1;await m.get(context());mode=2;const fresh=await m.get(context({stops:['stop-a','stop-b']}));
 expect(m.cached(context()).predictions[0].arrivalTime).toEqual(newer.arrivalTime);
 mode=3;await m.get(context({stops:['stop-a','stop-c']}));expect(m.cached(context()).predictions).toEqual([]);
 time+=91000;expect(m.refresh(fresh).predictions).toEqual([]);
});

test('actual history persists through pending and failed target refresh without historical public read or extra POST; mismatch clears',async()=>{
 let time=start,mode='direct';
 const fetchFn=jest.fn(async()=>mode==='direct'?res(body()):mode==='pending'?res(body({status:'pending',predictions:[]}),202):mode==='mismatch'?res({},409):res({},503));
 const m=createDemandObservationsManager({fetchFn,now:()=>time});
 await m.get(context());expect(m.history(context())[0]).toMatchObject({predictionId:'EXT:fixture:variant:opr',receivedAt:eta.receivedAt,ageSeconds:10});
 time+=6000;mode='pending';const pending=await m.get(context());expect(pending.predictions).toEqual([]);expect(pending.state).toBe('pending');
 expect(m.history(context())[0].ageSeconds).toBe(16);expect(m.history(context())[0].receivedAt).toBe(eta.receivedAt);expect(m.cached(context()).predictions).toEqual([]);
 time+=6000;mode='error';await m.get(context());expect(m.history(context())).toHaveLength(1);
 expect(fetchFn).toHaveBeenCalledTimes(3);
 time+=6000;mode='mismatch';await m.get(context());expect(m.history(context())).toEqual([]);expect(m.cached(context()).predictions).toEqual([]);
 await m.get(context());expect(fetchFn).toHaveBeenCalledTimes(4);
});
test('accepted direct history cannot be repopulated by older in-flight response after feed invalidation',async()=>{
 let resolve,valid=true;const fetchFn=jest.fn(()=>new Promise(r=>resolve=r)),m=createDemandObservationsManager({fetchFn,now:()=>start});
 const promise=m.get(context({valid:()=>valid}));await Promise.resolve();valid=false;m.invalidate(feed.agency_key);resolve(res(body()));
 expect((await promise).predictions).toEqual([]);expect(m.history(context())).toEqual([]);
});
test('producer mismatch invalidates a concurrent API context at the same static epoch and keeps 5s negative cache',async()=>{
 let time=start,mode='direct';const fetchFn=jest.fn(async()=>mode==='direct'?res(body()):res({},409));const m=createDemandObservationsManager({fetchFn,now:()=>time});
 const make=()=>{const epoch=m.epoch(feed.agency_key);return context({valid:()=>m.epoch(feed.agency_key)===epoch})};
 const original=make();await m.get(original);expect(m.history(original)).toHaveLength(1);
 time+=6000;mode='mismatch';const concurrent=make();await m.get(concurrent);
 expect(original.valid()).toBe(false);expect(concurrent.valid()).toBe(false);
 expect(m.history(make())).toEqual([]);await m.get(make());expect(fetchFn).toHaveBeenCalledTimes(2);
});
