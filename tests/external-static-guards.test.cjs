const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createRealtimeImportGate}=require('../lib/gtfs/import-coordinator');
const {createExternalRealtimeUpdate}=require('../lib/gtfs/external-realtime-guard');
const {createStopPredictionsManager}=require('../lib/gtfs/stop-predictions');
function deferred() {
 let resolve; const promise=new Promise(r=>{resolve=r;}); return {promise,resolve};
}
test('queued external realtime cannot write after an expiry swap',async()=>{
 const gate=createRealtimeImportGate(), hold=deferred();
 let active=true, writes=0, swapped=false;
 const first=gate.realtime(()=>hold.promise);
 const expiry=gate.static(()=>{active=false;swapped=true;});
 const update=createExternalRealtimeUpdate({gate,isActive:()=>active,update:()=>{writes++;}});
 const queued=update();
 await Promise.resolve();
 assert.equal(swapped,false);
 hold.resolve(); await Promise.all([first,expiry,queued]);
 assert.equal(swapped,true); assert.equal(writes,0);
 active=true; await update(); assert.equal(writes,1);
});
test('invalidated prediction requests cannot repopulate or overwrite the new generation',async()=>{
 const old=deferred(), fresh=deferred(); let calls=0;
 const manager=createStopPredictionsManager({fetchFn:()=>++calls===1?old.promise:fresh.promise});
 const feed={agency_key:'External:x',prefix:'EXT:x:',stopPredictionsUrl:'http://127.0.0.1/x'};
 const response=id=>({ok:true,json:async()=>({version:1,generationId:id,predictions:[]})});
 const a=manager.get(feed); await Promise.resolve();
 manager.invalidate(feed.agency_key);
 const b=manager.get(feed); await Promise.resolve();
 fresh.resolve(response('new')); assert.equal((await b).generationId,'new');
 old.resolve(response('old')); assert.equal(await a,null);
 assert.equal((await manager.get(feed)).generationId,'new'); assert.equal(calls,2);
 manager.invalidate(feed.agency_key);
 await manager.get(feed); assert.equal(calls,3);
});
