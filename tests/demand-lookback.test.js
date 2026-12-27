const {createDemandLookback}=require('../lib/gtfs/demand-lookback');
const {chooseLookbackCandidate}=require('../lib/gtfs/propagated-eta');
const {createDemandObservationsManager}=require('../lib/gtfs/demand-observations');
const {externalAgencies}=require('../lib/gtfs/external-config');
const start=Date.parse('2026-12-26T09:00:00Z'),feed={agency_key:'External:x',prefix:'EXT:x:',demandUrl:'http://local.invalid/interest',demandLookback:true};
const ctx={feed,digest:'a'.repeat(64),route:'R',kind:'stop-predictions',stops:['T'],valid:()=>true};
const item={target:'EXT:x:T',shapeId:'EXT:x:H',source:'EXT:x:S'};
const rawResult={generationId:'g',availableStopIds:['T']},receipt=new Date(start).toISOString();
const active=l=>{const revision=l.observeGeneration(ctx,'g',start);return {
 resolve:(c,i,r,get,still)=>l.resolve(c,i,r.generationId?r:{...r,generationId:'g'},get,still,revision),
 sources:c=>l.sources(c,'g',revision),invalidate:l.invalidate,
 };};
const source={routeId:'EXT:x:R',shapeId:item.shapeId,stopId:item.source,predictionId:'p',receivedAt:receipt,ageSeconds:0,arrivalTime:new Date(start+180000).toISOString()};
const result=(status,which='target',rows=[],reason)=>{const proof={status,stopId:item[which==='target'?'target':'source'],shapeId:item.shapeId,receivedAt:receipt,...(reason?{reason}:{})};return {generationId:'g',proof,proofs:[proof],predictions:rows};};
test('100 callers coalesce one actual auxiliary admission, then cacheOnly on real request only; fresh source immutable',async()=>{
 let time=start,calls=[],done=false;
 const l=active(createDemandLookback({now:()=>time}));
 const mock=async c=>{calls.push(c);if(c.stops[0]==='T')return result('fetched_no_eta');if(c.scope.auxiliary)return result('pending','source');return done?result('fresh','source',[source]):result('unavailable','source',[],'cache_miss');};
 await Promise.all(Array.from({length:100},()=>l.resolve(ctx,item,rawResult,mock)));
 expect(calls.filter(c=>c.scope.auxiliary)).toHaveLength(1);
 expect(l.sources(ctx)).toEqual([]);
 time+=6000;done=true;
 await l.resolve(ctx,item,{},mock);
 expect(calls.filter(c=>c.stops[0]==='S'&&c.scope.cacheOnly).length).toBeGreaterThanOrEqual(2);
 expect(l.sources(ctx)[0]).toMatchObject({receivedAt:receipt,ageSeconds:6});
 const before=calls.length;time+=10000;await l.resolve(ctx,item,{},mock);expect(calls).toHaveLength(before);
 time=start+91000;expect(l.sources(ctx)).toEqual([]);
});
test('never admit after pending/error/unknown/invalid receipt, disabled flag, no positive normal available, or target recovered',async()=>{
 for(const bad of ['pending','unavailable','inactive','fresh']){
  const l=active(createDemandLookback({now:()=>start})),mock=jest.fn(async()=>result(bad));
  await l.resolve(ctx,item,rawResult,mock);expect(mock).toHaveBeenCalledTimes(1);expect(mock.mock.calls[0][0].scope.cacheOnly).toBe(true);
 }
 const l=active(createDemandLookback({now:()=>start})),mock=jest.fn(async()=>result('fetched_no_eta'));
 await l.resolve({...ctx,feed:{...feed,demandLookback:false}},item,rawResult,mock);
 await l.resolve(ctx,item,{},mock);await l.resolve(ctx,item,rawResult,mock,()=>false);
 expect(mock).not.toHaveBeenCalled();
 let still=true;const bad=jest.fn(async()=>{still=false;return result('fetched_no_eta')});
 await l.resolve(ctx,item,rawResult,bad,()=>still);expect(bad).toHaveBeenCalledTimes(1);
});
test('raw predecessor dedup cross-route, local admission cap, cooldown and invalidation',async()=>{
 let time=start;const l=active(createDemandLookback({now:()=>time,maxAdmissions:1})),mock=jest.fn(async c=>c.scope.auxiliary?result('pending','source'):c.stops[0]==='T'?result('fetched_no_eta'):result('unavailable','source',[],'cache_miss'));
 await l.resolve(ctx,item,rawResult,mock);await l.resolve({...ctx,route:'OTHER'},item,rawResult,mock);
 expect(mock.mock.calls.filter(([c])=>c.scope.auxiliary)).toHaveLength(1);
 time+=121000;await l.resolve(ctx,item,rawResult,mock);expect(mock.mock.calls.filter(([c])=>c.scope.auxiliary)).toHaveLength(1);
 l.invalidate(feed.agency_key);expect(l.sources(ctx)).toEqual([]);
});
test('selector may choose any earlier verified stop; near service / unique active variant and physical sequence required',()=>{
 const trip=(stops)=>({serviceId:'d',destination:'Town',stops:stops.map(([id,seconds,lat=41,lon=-4],sequence)=>({id,seconds,sequence,lat,lon}))});
 const idx=new Map([[item.shapeId,new Map([['a',trip([['EXT:x:A',36000],['EXT:x:S',36060],['EXT:x:T',36120]])],['b',trip([['EXT:x:A',36600],['EXT:x:S',36660],['EXT:x:T',36720]])]])]]);
 const params={index:idx,targets:[item.target],activeToday:new Set(['d']),activeYesterday:new Set(),wallSeconds:36000};
 expect(chooseLookbackCandidate(params)).toMatchObject({...item,duration:60});
 expect(chooseLookbackCandidate({...params,wallSeconds:10000})).toBeNull();
 const other=new Map(idx);other.set('EXT:x:OTHER',new Map([['other',trip([['EXT:x:A',36000],['EXT:x:T',36120]])]]));
 expect(chooseLookbackCandidate({...params,index:other})).toBeNull();
 const farther=new Map([[item.shapeId,new Map([['a',trip([['EXT:x:A',36000],['EXT:x:S',36060],['EXT:x:T',36120]])],['b',trip([['EXT:x:A',36600],['EXT:x:B',36660],['EXT:x:T',36720]])]])]]);
 expect(chooseLookbackCandidate({...params,index:farther})).toMatchObject({source:'EXT:x:A',duration:120});
});
test('scoped proof exact wire, never affects normal history/old cache; positive available only precise normal arrays',async()=>{
 const body={version:1,kind:'stop-predictions',routeId:'R',generationId:'g',staticSha256:ctx.digest,status:'fresh',
 coverage:{requestedStopIds:['T'],availableStopIds:['T'],pendingStopIds:[],unavailableStopIds:[],partial:false},predictions:[]};
 let mode='normal';
 const fetchFn=jest.fn(async(_url,opt)=>{
  const req=JSON.parse(opt.body);
  if(mode==='normal')return new Response(JSON.stringify(body));
  if(mode==='badproof')return new Response(JSON.stringify({...body,cacheOnly:true,observations:[{stopId:'T',shapeId:'wrong',status:'fetched_no_eta',receivedAt:receipt}]}));
  if(mode==='badreceipt')return new Response(JSON.stringify({...body,cacheOnly:true,observations:[{stopId:'T',shapeId:'H',status:'fetched_no_eta',receivedAt:'2026-12-26 09:00:00Z'}]}));
  if(mode==='goodproof')return new Response(JSON.stringify({...body,cacheOnly:true,observations:[{stopId:'T',shapeId:'H',status:'fetched_no_eta',receivedAt:receipt}]}));
  return new Response(JSON.stringify({...body,observations:[{stopId:'S',shapeId:'H',status:'fresh',receivedAt:receipt}],predictions:[{...source,routeId:'R',shapeId:'H',stopId:'S'}]}));
 });
 const m=createDemandObservationsManager({fetchFn,now:()=>start,cacheMs:0});
 expect((await m.get(ctx)).availableStopIds).toEqual(['T']);const proofCtx={...ctx,scope:{shapeId:'H',cacheOnly:true,generationId:'g',revision:1}};
 mode='badproof';expect((await m.get(proofCtx)).proof).toBeUndefined();
 mode='badreceipt';expect((await m.get(proofCtx)).proof).toBeUndefined();
 mode='goodproof';expect((await m.get(proofCtx)).proof.status).toBe('fetched_no_eta');
 mode='aux';expect((await m.get({...ctx,stops:['S'],scope:{shapeId:'H',auxiliary:true,generationId:'g',revision:1}})).predictions).toHaveLength(1);
 expect(m.history(ctx)).toEqual([]);expect(m.cached(ctx).predictions).toEqual([]);
 expect(JSON.parse(fetchFn.mock.calls[4][1].body)).toMatchObject({shapeIds:['H'],stopIds:['S'],admissionClass:'auxiliary'});
 const disabled=externalAgencies(JSON.stringify({x:{staticUrl:'http://x/s',demandUrl:'http://x/d'}}));
 expect(disabled[0].demandLookback).toBeUndefined();
 expect(externalAgencies(JSON.stringify({x:{staticUrl:'http://x/s',demandUrl:'http://x/d',demandLookback:true}}))[0].demandLookback).toBe(true);
});

test('already materialized farther preceding source from bounded cacheOnly batch prevents any auxiliary admission',async()=>{
 const l=active(createDemandLookback({now:()=>start})),far={...source,stopId:'EXT:x:A'},given={...item,earlier:[item.source,'EXT:x:A']};
 const calls=[];const get=async c=>{calls.push(c);if(c.stops[0]==='T')return result('fetched_no_eta');return {generationId:'g',proofs:[{stopId:item.source,shapeId:item.shapeId,status:'unavailable',reason:'cache_miss'},{stopId:'EXT:x:A',shapeId:item.shapeId,status:'fresh',receivedAt:receipt}],predictions:[far]};};
 await l.resolve(ctx,given,rawResult,get);expect(calls).toHaveLength(2);expect(calls.every(c=>c.scope.cacheOnly)).toBe(true);expect(l.sources(ctx)[0].stopId).toBe('EXT:x:A');
});
test('failed predecessor batch and explicit source_error never permit auxiliary admission',async()=>{
 for(const read of [{},{generationId:'g',proofs:[{stopId:item.source,shapeId:item.shapeId,status:'unavailable',reason:'source_error'}],predictions:[]}]){
  const l=active(createDemandLookback({now:()=>start}));const get=jest.fn(async c=>c.stops[0]==='T'?result('fetched_no_eta'):read);
  await l.resolve(ctx,item,rawResult,get);expect(get).toHaveBeenCalledTimes(2);expect(get.mock.calls.every(([c])=>c.scope.cacheOnly)).toBe(true);
 }
});

test('producer generation changes between target proof and prior batch: no auxiliary',async()=>{
 const l=active(createDemandLookback({now:()=>start})),get=jest.fn(async c=>c.stops[0]==='T'?result('fetched_no_eta'):{...result('unavailable','source',[],'cache_miss'),generationId:'other'});
 await l.resolve(ctx,item,rawResult,get);expect(get).toHaveBeenCalledTimes(2);expect(get.mock.calls.every(([c])=>c.scope.cacheOnly)).toBe(true);
});

test('same-route concurrent distinct targets/predecessors admit at most one auxiliary in 120 seconds',async()=>{
 let time=start;const l=createDemandLookback({now:()=>time}),rev=l.observeGeneration(ctx,'g',time);
 const other={target:'EXT:x:T2',shapeId:'EXT:x:H2',source:'EXT:x:S2'},calls=[];
 const get=async c=>{calls.push(c);const stop=c.stops[0],isTarget=stop==='T'||stop==='T2';
  const proof={stopId:'EXT:x:'+stop,shapeId:'EXT:x:'+c.scope.shapeId,status:isTarget?'fetched_no_eta':c.scope.auxiliary?'pending':'unavailable',receivedAt:new Date(time).toISOString(),reason:'cache_miss'};
  return {generationId:'g',proof,proofs:[proof],predictions:[]};};
 await Promise.all([l.resolve(ctx,item,rawResult,get,()=>true,rev),l.resolve(ctx,other,{...rawResult,availableStopIds:['T2']},get,()=>true,rev)]);
 expect(calls.filter(c=>c.scope.auxiliary)).toHaveLength(1);
 expect(calls.filter(c=>c.scope.cacheOnly)).toHaveLength(4);
});
test('same SHA producer generation ABA never revives source evidence or an old in-flight proof',async()=>{
 let time=start;const l=createDemandLookback({now:()=>time}),a=l.observeGeneration(ctx,'g',time),calls=[];
 const get=async c=>{calls.push(c);return c.stops[0]==='T'?result('fetched_no_eta'):result('fresh','source',[source]);};
 await l.resolve(ctx,item,rawResult,get,()=>true,a);expect(l.sources(ctx,'g',a)).toHaveLength(1);
 // Start another target proof in generation A and defer it until B→A occurs.
 const other={target:'EXT:x:T2',shapeId:item.shapeId,source:item.source};let release;
 const delayed=l.resolve(ctx,other,{...rawResult,availableStopIds:['T2']},()=>new Promise(r=>{release=r;}),()=>true,a);
 await Promise.resolve();
 time+=1000;const b=l.observeGeneration(ctx,'g2',time);expect(b).not.toBe(a);expect(l.sources(ctx,'g',a)).toEqual([]);
 time+=1000;const again=l.observeGeneration(ctx,'g',time);expect(again).not.toBe(a);expect(l.sources(ctx,'g',again)).toEqual([]);
 expect(l.observeGeneration(ctx,'g',start)).toBe(false); // old locally cached normal result
 release({generationId:'g',proof:{stopId:other.target,shapeId:other.shapeId,status:'fetched_no_eta',receivedAt:receipt},predictions:[]});
 expect(await delayed).toBe(false);expect(l.sources(ctx,'g',again)).toEqual([]);expect(calls.every(c=>c.scope.cacheOnly)).toBe(true);
});

test('scope cache keys include producer generation revision to prevent A→B→A reuse',async()=>{
 const fetchFn=jest.fn(async()=>new Response(JSON.stringify({version:1,kind:'stop-predictions',routeId:'R',generationId:'g',staticSha256:ctx.digest,status:'fresh',cacheOnly:true,coverage:{partial:false},predictions:[],observations:[{stopId:'T',shapeId:'H',status:'fetched_no_eta',receivedAt:receipt}]})));
 const m=createDemandObservationsManager({fetchFn,now:()=>start});
 const scoped={...ctx,scope:{shapeId:'H',cacheOnly:true,generationId:'g',revision:1}};
 expect((await m.get(scoped)).proof.status).toBe('fetched_no_eta');await m.get(scoped);
 expect(fetchFn).toHaveBeenCalledTimes(1);
 expect((await m.get({...scoped,scope:{...scoped.scope,revision:3}})).proof.status).toBe('fetched_no_eta');
 expect(fetchFn).toHaveBeenCalledTimes(2);
 expect((await m.get({...scoped,scope:{...scoped.scope,generationId:'other',revision:4}})).proof).toBeUndefined();
 expect(fetchFn).toHaveBeenCalledTimes(3);
});
test('read-only generation guard denies prior auxiliary revision after same SHA change without mutating state',()=>{
 let time=start;const l=createDemandLookback({now:()=>time}),a=l.observeGeneration(ctx,'g',time);
 expect(l.isCurrentGeneration(ctx,'g',a)).toBe(true);
 time+=1000;const b=l.observeGeneration(ctx,'g2',time);
 expect(l.isCurrentGeneration(ctx,'g',a)).toBe(false);expect(l.isCurrentGeneration(ctx,'g2',b)).toBe(true);
 time+=1000;const again=l.observeGeneration(ctx,'g',time);
 expect(l.isCurrentGeneration(ctx,'g',a)).toBe(false);expect(l.isCurrentGeneration(ctx,'g',again)).toBe(true);
});
test('explicit rate mode passes daily admission ceiling but preserves route/raw cooldown and no retry on rate rejection',async()=>{
 let time=start;const l=createDemandLookback({now:()=>time,maxAdmissions:1}), rateCtx={...ctx,feed:{...feed,demandLookbackBudget:'rate'}},calls=[];
 const get=async c=>{
   calls.push(c);const stop=c.stops[0],isTarget=stop==='T'||stop==='T2';
   if(c.scope.auxiliary)return {}; // rejected producer 429 or unavailable: no retry
   const proof={stopId:'EXT:x:'+stop,shapeId:'EXT:x:'+c.scope.shapeId,status:isTarget?'fetched_no_eta':'unavailable',receivedAt:new Date(time).toISOString(),reason:'cache_miss'};
   return {generationId:'g',proof,proofs:[proof],predictions:[]};
 };
 const act=()=>l.observeGeneration(rateCtx,'g',time);
 let rev=act();await l.resolve(rateCtx,item,rawResult,get,()=>true,rev);
 const other={target:'EXT:x:T2',shapeId:'EXT:x:H2',source:'EXT:x:S2'};
 time+=6000;rev=act();await l.resolve(rateCtx,other,{...rawResult,availableStopIds:['T2']},get,()=>true,rev);
 expect(calls.filter(c=>c.scope.auxiliary)).toHaveLength(1);
 time+=115000;rev=act();await l.resolve(rateCtx,other,{...rawResult,availableStopIds:['T2']},get,()=>true,rev);
 expect(calls.filter(c=>c.scope.auxiliary)).toHaveLength(2); // same day, beyond local fixed daily ceiling
 time+=6000;rev=act();await l.resolve(rateCtx,other,{...rawResult,availableStopIds:['T2']},get,()=>true,rev);
 expect(calls.filter(c=>c.scope.auxiliary)).toHaveLength(2);
});
test('rate budget opt-in exact, absent mode retains daily default, invalid mode disables lookback safely',()=>{
 const make=(mode,lookback=true)=>externalAgencies(JSON.stringify({x:{staticUrl:'http://x/s',demandUrl:'http://x/d',demandLookback:lookback,...(mode===undefined?{}:{demandLookbackBudget:mode})}}),()=>{})[0];
 expect(make(undefined)).toMatchObject({demandLookback:true});
 expect(make(undefined).demandLookbackBudget).toBeUndefined();
 expect(make('daily').demandLookbackBudget).toBeUndefined();
 expect(make('rate')).toMatchObject({demandLookback:true,demandLookbackBudget:'rate'});
 expect(make('rate',false).demandLookbackBudget).toBeUndefined();
 expect(make('unrecognized').demandLookback).toBeUndefined();
 expect(make(true).demandLookback).toBeUndefined();
});
test('producer rate-limit proof reason is never treated as cache miss or positive no ETA',async()=>{
 const l=createDemandLookback({now:()=>start}),rateCtx={...ctx,feed:{...feed,demandLookbackBudget:'rate'}},revision=l.observeGeneration(rateCtx,'g',start);
 for(const reason of ['origin_rate_limit','origin_minute_limit','origin_hour_limit','origin_auxiliary_rate_limited','origin_auxiliary_minute_limit']){
   const get=jest.fn(async c=>c.stops[0]==='T'?result('fetched_no_eta'):{generationId:'g',proofs:[{stopId:item.source,shapeId:item.shapeId,status:'unavailable',reason}],predictions:[]});
   await l.resolve(rateCtx,item,rawResult,get,()=>true,revision);
   expect(get).toHaveBeenCalledTimes(2);expect(get.mock.calls.every(([c])=>c.scope.cacheOnly)).toBe(true);
 }
});

test('standard lookback uses each service anchor across spring/fall folds and prior day, without relaxing bounds',()=>{
 const {elapsedServiceSeconds}=require('../lib/gtfs/service-time');
 const indexFor=(seconds)=>new Map([[item.shapeId,new Map([['trip',{serviceId:'d',destination:'Town',stops:[
   {id:item.source,seconds:seconds-120,sequence:1,lat:41,lon:-4},
   {id:item.target,seconds,sequence:2,lat:41,lon:-4},
 ]}]])]]);
 const check=(now,today,yesterday,wallSeconds,target,prior=false)=>{
   const params={index:indexFor(target),targets:[item.target],activeToday:new Set(prior?[]:['d']),activeYesterday:new Set(prior?['d']:[]),wallSeconds};
   expect(chooseLookbackCandidate(params)).toBeNull();
   const elapsedSeconds={today:elapsedServiceSeconds(Date.parse(now),today),yesterday:elapsedServiceSeconds(Date.parse(now),yesterday)};
   expect(chooseLookbackCandidate({...params,elapsedSeconds})).toMatchObject({source:item.source,duration:120});
   expect(chooseLookbackCandidate({...params,elapsedSeconds:{today:null,yesterday:elapsedSeconds.yesterday}})).toBeNull();
 };
 check('2027-03-28T00:50:00Z','20270328','20270327',6600,11400);
 check('2027-10-31T00:50:00Z','20271031','20271030',10200,7800);
 check('2027-10-31T01:10:00Z','20271031','20271030',7800,98400,true);
 const ordinary={index:indexFor(36120),targets:[item.target],activeToday:new Set(['d']),activeYesterday:new Set(),wallSeconds:36000};
 expect(chooseLookbackCandidate({...ordinary,elapsedSeconds:{today:36000,yesterday:122400}})).toEqual(chooseLookbackCandidate(ordinary));
});
