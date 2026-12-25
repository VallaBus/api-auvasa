const {createStopPredictionsManager} = require('../lib/gtfs/stop-predictions');

describe('external stop prediction JSON adapter', () => {
  const now = Date.parse('2026-12-24T17:05:15Z');
  const feed = {agency_key:'External:buscyl',prefix:'EXT:buscyl:',stopPredictionsUrl:'http://127.0.0.1/predictions'};
  const body = {
    version:1,generationId:'gen-a',coverage:{partial:true,availableLineIds:['route-a'],expectedLineIds:['route-a','route-b']},
    predictions:[
      {routeId:'route-a',stopId:'stop-a',predictionId:'variant:expedition',arrivalTime:'2026-12-24T17:08:00Z',receivedAt:'2026-12-24T17:05:00Z',ageSeconds:15},
      {routeId:'route-a',stopId:'stop-b',predictionId:'stale',arrivalTime:'2026-12-24T17:08:00Z',receivedAt:'2026-12-24T17:00:00Z',ageSeconds:315},
    ],
  };
  test('namespaces IDs, preserves actual arrival separately, and excludes stale estimates', async () => {
    const manager=createStopPredictionsManager({fetchFn:async()=>({ok:true,json:async()=>body}),now:()=>now});
    const result=await manager.get(feed);
    expect(result.predictions).toEqual([{routeId:'EXT:buscyl:route-a',stopId:'EXT:buscyl:stop-a',predictionId:'EXT:buscyl:variant:expedition',arrivalTime:'2026-12-24T17:08:00.000Z',receivedAt:'2026-12-24T17:05:00.000Z',ageSeconds:15}]);
    expect(result.coverage.partial).toBe(true);
    expect(result.predictions[0]).not.toHaveProperty('trip_id');
  });
  test('uses one cached request for simultaneous and near-future reads', async () => {
    const fetchFn=jest.fn(async()=>({ok:true,json:async()=>body}));
    const manager=createStopPredictionsManager({fetchFn,now:()=>now});
    const [a,b]=await Promise.all([manager.get(feed),manager.get(feed)]);
    await manager.get(feed);
    expect(fetchFn).toHaveBeenCalledTimes(1);expect(a).toEqual(b);
  });
  test('an unavailable feed fails closed instead of returning cached stale predictions', async () => {
    let fail=false;let clock=now;
    const manager=createStopPredictionsManager({fetchFn:async()=>fail?({ok:false}):({ok:true,json:async()=>body}),now:()=>clock,cacheMs:0});
    expect((await manager.get(feed)).predictions).toHaveLength(1);
    fail=true;clock+=11000;
    expect(await manager.get(feed)).toBeNull();
  });
  test('re-filters cached predictions as they age past the freshness limit', async () => {
    let clock=now;const fetchFn=jest.fn(async()=>({ok:true,json:async()=>body}));
    const manager=createStopPredictionsManager({fetchFn,now:()=>clock,cacheMs:90000,maxAgeSeconds:90});
    expect((await manager.get(feed)).predictions).toHaveLength(1);
    clock+=76000;
    expect((await manager.get(feed)).predictions).toHaveLength(0);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

test('cache updates observed age, drops passed arrivals, and negative-caches temporary failure',async()=>{
 const start=Date.parse('2026-12-25T18:00:00Z');let clock=start,failed=false;
 const feed={agency_key:'External:fixture',prefix:'EXT:fixture:',stopPredictionsUrl:'http://localhost/mock'};
 const fetchFn=jest.fn(async()=>failed?({ok:false}):({ok:true,json:async()=>({version:1,generationId:'g',predictions:[
   {routeId:'r',stopId:'s',predictionId:'p1',arrivalTime:new Date(start+1000).toISOString(),receivedAt:new Date(start-2000).toISOString(),ageSeconds:2},
   {routeId:'r',stopId:'s',predictionId:'p2',arrivalTime:new Date(start+60000).toISOString(),receivedAt:new Date(start-2000).toISOString(),ageSeconds:2}
 ]})}));
 const m=createStopPredictionsManager({fetchFn,now:()=>clock});
 expect((await m.get(feed)).predictions).toHaveLength(2);
 clock+=2000;const hit=await m.get(feed);
 expect(hit.predictions.map(x=>[x.predictionId,x.ageSeconds])).toEqual([['EXT:fixture:p2',4]]);
 expect(fetchFn).toHaveBeenCalledTimes(1);
 failed=true;clock+=10000;expect(await m.get(feed)).toBeNull();expect(await m.get(feed)).toBeNull();
 expect(fetchFn).toHaveBeenCalledTimes(2);
});
test('late materialized observation cannot repopulate invalidated generation',async()=>{
 let resolve;const feed={agency_key:'External:fixture',prefix:'EXT:fixture:',stopPredictionsUrl:'http://localhost/mock'};
 const clock=Date.parse('2026-12-25T18:00:00Z');
 const m=createStopPredictionsManager({fetchFn:()=>new Promise(r=>{resolve=r;}),now:()=>clock});
 const request=m.get(feed);await Promise.resolve();m.invalidate(feed.agency_key);
 resolve({ok:true,json:async()=>({version:1,generationId:'old',predictions:[]})});
 expect(await request).toBeNull();
});

test('optional explicit shape and destination are validated/namespaced, never parsed from opaque predictionId',async()=>{
 const now=Date.parse('2026-12-25T18:00:00Z');
 const feed={agency_key:'External:fixture',prefix:'EXT:fixture:',stopPredictionsUrl:'http://localhost/mock'};
 const common={routeId:'r',stopId:'s',arrivalTime:new Date(now+60000).toISOString(),receivedAt:new Date(now).toISOString(),ageSeconds:0};
 const predictions=[
  {...common,predictionId:'variant:opr',shapeId:'variant',destination:' VALLADOLID '},
  {...common,predictionId:'variant:old',destination:'NO SHAPE'},
  {...common,predictionId:'variant:invalid',shapeId:'spaces not permitted',destination:'INVALID SHAPE'},
  {...common,predictionId:'variant:control',shapeId:'variant',destination:'BAD\u000aHEAD'},
  {...common,predictionId:'variant:long',shapeId:'variant',destination:'A'.repeat(161)},
 ];
 const manager=createStopPredictionsManager({fetchFn:async()=>({ok:true,json:async()=>({version:1,generationId:'g',predictions})}),now:()=>now});
 const rows=(await manager.get(feed)).predictions;
 expect(rows).toHaveLength(5);
 expect(rows[0]).toMatchObject({shapeId:'EXT:fixture:variant',destination:'VALLADOLID'});
 expect(rows.slice(1).every(row=>!Object.hasOwn(row,'destination'))).toBe(true);
 expect(rows.slice(1,3).every(row=>!Object.hasOwn(row,'shapeId'))).toBe(true);
 expect(rows.every(row=>!Object.hasOwn(row,'tripId'))).toBe(true);
 expect((await manager.get(feed)).predictions).toEqual(rows);
});
