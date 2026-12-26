const {createShapePositionsManager,parseShapeId}=require('../lib/gtfs/shape-positions');
const {externalAgencies}=require('../lib/gtfs/external-config');
const {makeObservations}=require('../lib/gtfs/observations');
const digest='a'.repeat(64),start=Date.parse('2026-12-25T17:35:20.955Z'),riso=new Date(start).toISOString();
const feed={agency_key:'External:fixture',prefix:'EXT:fixture:',demandUrl:'http://private/interest',demandShapePositions:true};
const ctx=(extra={})=>({feed,digest,route:'route',positionShapeId:'shape',valid:()=>true,...extra});
const row={routeId:'route',shapeId:'shape',vehicleId:'284',latitude:41.58,longitude:-4.72,receivedAt:riso,ageSeconds:0};
const response=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const data=(over={})=>{
 const shape=over.positions?.[0]?.shapeId||'shape',state=over.status||'fresh';
 return {version:1,kind:'vehicle-positions',routeId:'route',staticSha256:digest,generationId:'gen-a',status:state,positions:[row],
  receivedAt:state==='fresh'?riso:undefined,coverage:{partial:state!=='fresh',requestedShapeIds:[shape],availableShapeIds:state==='fresh'?[shape]:[],pendingShapeIds:state==='pending'?[shape]:[],unavailableShapeIds:state==='unavailable'?[shape]:[]},...over};
};
const cacheData=(over={})=>data({cacheOnly:true,receivedAt:riso,coverage:{sourceCoverage:'unknown',partial:false,requestedShapeIds:['shape'],availableShapeIds:['shape'],pendingShapeIds:[],unavailableShapeIds:[]},...over});
test('100 users share one normal dispatch; pending one pure recheck; no new physical within 60s',async()=>{
 let time=start;const fetchFn=jest.fn(async(_url,opt)=>JSON.parse(opt.body).cacheOnly?response(cacheData()):response(data({status:'pending',positions:[]}),202));
 const m=createShapePositionsManager({fetchFn,now:()=>time});
 const first=await Promise.all(Array.from({length:100},()=>m.get(ctx(),true)));
 expect(first.every(x=>x.state==='pending'&&x.positions.length===0)).toBe(true);
 expect(fetchFn).toHaveBeenCalledTimes(1);expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toEqual({version:1,kind:'vehicle-positions',routeId:'route',shapeIds:['shape'],staticSha256:digest});expect(fetchFn.mock.calls[0][1].redirect).toBe('error');
 time+=5500;const second=await Promise.all(Array.from({length:100},()=>m.get(ctx(),false)));
 expect(second.every(x=>x.state==='fresh'&&x.positions.length===1)).toBe(true);expect(fetchFn).toHaveBeenCalledTimes(2);
 expect(JSON.parse(fetchFn.mock.calls[1][1].body).cacheOnly).toBe(true);
 expect(second[0].positions[0]).toMatchObject({routeId:'EXT:fixture:route',shapeId:'EXT:fixture:shape',vehicleId:'EXT:fixture:284',receivedAt:riso});
 expect(second[0].positions[0]).not.toHaveProperty('tripId');expect(second[0].positions[0]).not.toHaveProperty('timestamp');
 time+=5000;await m.get(ctx(),true);expect(JSON.parse(fetchFn.mock.calls[2][1].body).cacheOnly).toBe(true);
 time=start+60000;await m.get(ctx(),true);expect(JSON.parse(fetchFn.mock.calls[3][1].body).cacheOnly).toBeUndefined();
});
test('cache-only first is pure, later explicit interest is not suppressed by a miss, 429/error cannot bypass cooldown',async()=>{
 let time=start;const fetchFn=jest.fn(async()=>response({},429));const m=createShapePositionsManager({fetchFn,now:()=>time});
 expect((await m.get(ctx(),false)).state).toBe('unavailable');expect(JSON.parse(fetchFn.mock.calls[0][1].body).cacheOnly).toBe(true);
 await m.get(ctx(),true);expect(fetchFn).toHaveBeenCalledTimes(2);expect(JSON.parse(fetchFn.mock.calls[1][1].body).cacheOnly).toBeUndefined();
 time+=6000;await m.get(ctx(),true);expect(JSON.parse(fetchFn.mock.calls[2][1].body).cacheOnly).toBe(true);
});
test('genuine empty proof and expiry, malformed or conflicting rows abstain, strict shape/receipt',async()=>{
 let time=start,mode=cacheData({positions:[]});
 const m=createShapePositionsManager({fetchFn:async()=>response(mode),now:()=>time,cacheMs:0});
 expect((await m.get(ctx(),false)).state).toBe('fresh');
 time+=91000;expect((await m.get(ctx(),false)).state).toBe('unavailable');
 time=start;for(const rows of [[{...row,shapeId:'other'}],[{...row,receivedAt:'2026-12-25'}],[row,{...row,latitude:42}],[{...row,ageSeconds:null}]]){
  mode=cacheData({positions:rows});expect((await m.get(ctx(),false)).state).toBe('unavailable');
 }
 mode=cacheData({positions:[row],receivedAt:undefined});expect((await m.get(ctx(),false)).state).toBe('unavailable');
 mode=cacheData({positions:[row]});const valid=await m.get(ctx(),false);expect(valid.positions).toHaveLength(1);
 time+=91000;expect(m.refresh(ctx(),valid).positions).toEqual([]);
});
test('same-SHA producer generation transition and delayed older reply cannot resurrect prior GPS',async()=>{
 let time=start,resolveOld;
 const fetchFn=jest.fn((_url,opt)=>{
  const raw=JSON.parse(opt.body);if(raw.shapeIds[0]==='old')return new Promise(r=>resolveOld=r);
  if(raw.shapeIds[0]==='new')return Promise.resolve(response(data({generationId:'gen-b',positions:[{...row,shapeId:'new'}]})));
  return Promise.resolve(response(data()));
 });
 const m=createShapePositionsManager({fetchFn,now:()=>time,cacheMs:0});
 const first=await m.get(ctx(),true);
 const old=m.get(ctx({positionShapeId:'old'}),true);await Promise.resolve();
 const newResult=await m.get(ctx({positionShapeId:'new'}),true);expect(newResult.positions).toHaveLength(1);
 resolveOld(response(data({positions:[{...row,shapeId:'old'}]})));expect((await old).positions).toEqual([]);
 expect(m.refresh(ctx(),first).positions).toEqual([]);
});
test('A→B→A generation ID ABA cannot bless a late old A receipt with the new revision',async()=>{
 let resolveEarly;
 const fetchFn=jest.fn((_url,opt)=>{const s=JSON.parse(opt.body).shapeIds[0];return s==='early'?new Promise(r=>resolveEarly=r):Promise.resolve(response(data({generationId:s==='b'?'gen-b':'gen-a',positions:[{...row,shapeId:s}]})));});
 const m=createShapePositionsManager({fetchFn,now:()=>start,cacheMs:0});
 const early=m.get(ctx({positionShapeId:'early'}),true);await Promise.resolve();
 expect((await m.get(ctx({positionShapeId:'b'}),true)).positions).toHaveLength(1);
 expect((await m.get(ctx({positionShapeId:'a'}),true)).positions).toHaveLength(1);
 resolveEarly(response(data({generationId:'gen-a',positions:[{...row,shapeId:'early'}]})));
 expect((await early).positions).toEqual([]);
});
test('normal legacy rows without exact proof yield empty pending, pure recheck proves receipt; genuine empty and pending proof',async()=>{
 let time=start,mode=data({receivedAt:undefined});const fetchFn=jest.fn(async()=>response(mode,mode.status==='pending'&&!mode.cacheOnly?202:200));
 const m=createShapePositionsManager({fetchFn,now:()=>time,cacheMs:0});
 let v=await m.get(ctx(),true);expect(v.state).toBe('pending');expect(v.positions).toEqual([]);
 time+=5500;mode=cacheData();v=await m.get(ctx(),false);expect(v.state).toBe('fresh');expect(v.positions).toHaveLength(1);
 expect(JSON.parse(fetchFn.mock.calls[1][1].body).cacheOnly).toBe(true);
 time=start+60000;mode=data({positions:[],receivedAt:new Date(time).toISOString()});v=await m.get(ctx(),true);expect(v.state).toBe('fresh');expect(v.confirmedEmpty).toBe(true);
 mode=cacheData({status:'pending',receivedAt:undefined,coverage:{requestedShapeIds:['shape'],availableShapeIds:['shape'],pendingShapeIds:['shape'],unavailableShapeIds:[]}});v=await m.get(ctx(),false);expect(v.state).toBe('pending');expect(v.positions).toEqual([]);
 time+=1000;const freshReceipt=new Date(time).toISOString();
 mode={...mode,receivedAt:freshReceipt,positions:[{...row,receivedAt:freshReceipt}]};v=await m.get(ctx(),false);expect(v.state).toBe('pending');expect(v.positions).toHaveLength(1);
});
test('same raw scope across different static digest cannot admit another normal until 60s',async()=>{
 let time=start;const newDigest='b'.repeat(64),fetchFn=jest.fn(async(_url,opt)=>{const request=JSON.parse(opt.body);return response((request.cacheOnly?cacheData:data)({staticSha256:request.staticSha256}));});
 const m=createShapePositionsManager({fetchFn,now:()=>time,cacheMs:0});
 await m.get(ctx(),true);m.invalidate(feed.agency_key);
 time+=5000;await m.get(ctx({digest:newDigest}),true);expect(JSON.parse(fetchFn.mock.calls[1][1].body).cacheOnly).toBe(true);
 time=start+60000;await m.get(ctx({digest:newDigest}),true);expect(JSON.parse(fetchFn.mock.calls[2][1].body).cacheOnly).toBeUndefined();
});
test('static/epoch invalidation in-flight and 409 do not allow immediate duplicate normal dispatch',async()=>{
 let time=start,resolve,valid=true;const fetchFn=jest.fn(()=>new Promise(r=>resolve=r));
 const m=createShapePositionsManager({fetchFn,now:()=>time});
 const old=m.get(ctx({valid:()=>valid}),true);await Promise.resolve();valid=false;m.invalidate(feed.agency_key);
 resolve(response(data()));expect((await old).positions).toEqual([]);
 const next=m.get(ctx(),true);await Promise.resolve();expect(JSON.parse(fetchFn.mock.calls[1][1].body).cacheOnly).toBe(true);
 resolve(response({},409));expect((await next).positions).toEqual([]);
});
test('opt-in capability scoped route only and strict opaque shape query',()=>{
 for(const s of ['',null,'shape','EXT:fixture:bad shape',['EXT:fixture:shape']])expect(parseShapeId(s)).toBeNull();
 expect(parseShapeId('EXT:fixture:shape')).toBe('EXT:fixture:shape');
 const a=externalAgencies(JSON.stringify({fixture:{staticUrl:'http://private/zip',demandUrl:'http://private/interest',demandShapePositions:true}}));
 const old=externalAgencies(JSON.stringify({fixture:{staticUrl:'http://private/zip',demandUrl:'http://private/interest'}}));
 const base={route:{route_id:'EXT:fixture:route'},active:new Set(['External:fixture']),ready:true,stopIds:new Set(),stopGroups:[]};
 expect(makeObservations({...base,agencies:a})).toMatchObject({positions:true,demand:true,shapePositions:true});
 expect(makeObservations({...base,agencies:old})).not.toHaveProperty('shapePositions');
 expect(makeObservations({...base,agencies:a,date:'20261226'})).toBeUndefined();
 expect(makeObservations({...base,agencies:a,route:{route_id:'19'}})).toBeUndefined();
});

const retainedData=(reason='network',status='unavailable',only=true,over={})=>data({
 status,receivedAt:riso,positions:[row],
 ...(only?{cacheOnly:true}:{}),
 coverage:{sourceCoverage:'unknown',partial:true,requestedShapeIds:['shape'],availableShapeIds:['shape'],pendingShapeIds:status==='pending'?['shape']:[],unavailableShapeIds:[],retained:true,retainedReason:reason},...over
});
test('explicit producer retained proof through transient and pending, same receipt/age, no extra normal interest',async()=>{
 let time=start,mode=data();const fetchFn=jest.fn(async(_url,opt)=>response(mode,mode.status==='pending'&&!mode.cacheOnly?202:200));
 const m=createShapePositionsManager({fetchFn,now:()=>time,cacheMs:0});
 const first=await m.get(ctx(),true);expect(first.state).toBe('fresh');expect(first.positions[0].receivedAt).toBe(riso);
 time+=60000;mode=retainedData('pending','pending',false);const pending=await m.get(ctx(),true);expect(pending.state).toBe('pending');expect(pending.coverage.retained).toBe(true);expect(pending.positions[0].ageSeconds).toBe(60);
 time+=5500;mode=retainedData('network');const retained=await m.get(ctx(),false);expect(retained.state).toBe('retained');expect(retained.coverage).toMatchObject({retained:true,retainedReason:'network',partial:true});expect(retained.positions[0].receivedAt).toBe(riso);expect(retained.positions[0].ageSeconds).toBe(66);
 expect(JSON.parse(fetchFn.mock.calls[2][1].body).cacheOnly).toBe(true);expect(fetchFn).toHaveBeenCalledTimes(3);
 time=start+90000;const expired=m.refresh(ctx(),retained);expect(expired.state).toBe('unavailable');expect(expired.positions).toEqual([]);expect(expired.coverage.retained).toBeUndefined();
});
test('retained proof can initialize a new consumer; unknown unavailable never supplies fallback',async()=>{
 let time=start,mode=retainedData('http');const m=createShapePositionsManager({fetchFn:async()=>response(mode),now:()=>time,cacheMs:0});
 expect((await m.get(ctx(),false)).state).toBe('retained');
 time+=1000;mode=cacheData({status:'unavailable',positions:[],receivedAt:undefined,coverage:{requestedShapeIds:['shape'],availableShapeIds:[],pendingShapeIds:[],unavailableShapeIds:['shape'],partial:true}});
 const missing=await m.get(ctx(),false);expect(missing.state).toBe('unavailable');expect(missing.positions).toEqual([]);
 mode=retainedData('network');expect((await m.get(ctx(),false)).positions).toEqual([]);
});
test('newer verified empty and equal-receipt coordinate conflict prohibit old retained resurrection',async()=>{
 let time=start,mode=retainedData('budget');const m=createShapePositionsManager({fetchFn:async()=>response(mode),now:()=>time,cacheMs:0});
 const old=await m.get(ctx(),false);expect(old.positions).toHaveLength(1);
 time+=10000;mode=cacheData({positions:[],receivedAt:new Date(time).toISOString()});
 expect((await m.get(ctx(),false)).confirmedEmpty).toBe(true);expect(m.refresh(ctx(),old).positions).toEqual([]);
 mode=retainedData('network');expect((await m.get(ctx(),false)).positions).toEqual([]);
 time+=1000;const nextReceipt=new Date(time).toISOString(),nextRow={...row,receivedAt:nextReceipt};
 mode=cacheData({positions:[nextRow],receivedAt:nextReceipt});expect((await m.get(ctx(),false)).positions).toHaveLength(1);
 mode=retainedData('http','unavailable',true,{positions:[{...nextRow,latitude:42}],receivedAt:nextReceipt});expect((await m.get(ctx(),false)).positions).toEqual([]);
 mode=retainedData('http','unavailable',true,{positions:[nextRow],receivedAt:nextReceipt});expect((await m.get(ctx(),false)).positions).toEqual([]);
});
test('malformed retained marker/receipt/coverage or trip identity cannot paint',async()=>{
 let time=start,mode;const fetchFn=jest.fn(async()=>response(mode));
 const m=createShapePositionsManager({fetchFn,now:()=>time,cacheMs:0});
 for(const bad of [
  retainedData('unknown'),retainedData('pending'),
  retainedData('network','unavailable',true,{positions:[]}),
  retainedData('network','fresh'),
  retainedData('network','unavailable',true,{receivedAt:undefined}),
  retainedData('network','unavailable',true,{positions:[{...row,shapeId:'wrong'}]}),
  retainedData('network','unavailable',true,{positions:[{...row,tripId:'not-linked'}]}),
  retainedData('network','unavailable',true,{coverage:{...retainedData().coverage,partial:false}}),
  retainedData('network','unavailable',true,{coverage:{...retainedData().coverage,unavailableShapeIds:['shape']}})
 ]){mode=bad;expect((await m.get(ctx(),false)).positions).toEqual([]);}
});
