// Runs against an already opened frozen database. No source requests are permitted.
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const crypto=require('node:crypto'),assert=require('node:assert/strict');
module.exports=async function compare({gtfs,active,aliases,now}) {
 const root=path.resolve(__dirname,'..'), baseline=process.env.LKG_BASELINE_ROOT;
 if (!baseline) throw Error('LKG_BASELINE_ROOT required');
 const file=path.join(root,'lib/gtfs/index.js');
 const realDate=Date, oldFetch=global.fetch, oldAliases=process.env.GTFS_MIGRATION_ALIASES;
 process.env.GTFS_MIGRATION_ALIASES=JSON.stringify(aliases);
 const config=require('../lib/gtfs/config');
 const originalAgencies=config.agencies;
 if(active.includes('External:buscyl')) config.agencies=[...originalAgencies,{
   agency_key:'External:buscyl',prefix:'EXT:buscyl:',stopPredictionsUrl:'http://127.0.0.1/frozen-predictions'
 }];
 const time=Date.parse(now);
 global.Date=class extends realDate {constructor(...args){super(...(args.length?args:[time]));}static now(){return time;}};
 const route=gtfs.getRoutes().find(r=>r.route_id.startsWith('EXT:')) || gtfs.getRoutes()[0];
 const trip=gtfs.getTrips({route_id:route.route_id}).find(t=>gtfs.getStoptimes({trip_id:t.trip_id}).length>=3);
 assert.ok(trip);
 const times=gtfs.getStoptimes({trip_id:trip.trip_id});
 const stamp=Math.floor(time/1000);
 const updates=[{trip_id:trip.trip_id,route_id:route.route_id,stop_sequence:times[0].stop_sequence,arrival_timestamp:stamp+120,schedule_relationship:'SCHEDULED'},
 {trip_id:trip.trip_id,route_id:route.route_id,stop_sequence:times.at(-1).stop_sequence,arrival_timestamp:stamp+60,schedule_relationship:'SCHEDULED'}];
 const positions=[{trip_id:trip.trip_id,route_id:route.route_id,vehicle_id:'synthetic',latitude:41.6,longitude:-4.7,timestamp:stamp}];
 const filter=(rows,q={})=>rows.filter(r=>Object.entries(q).every(([k,v])=>Array.isArray(v)?v.includes(r[k]):r[k]===v));
 const hashes={};
 try {
  for (const mode of ['empty','synthetic']) {
   global.fetch=async url=>{
    if(mode==='synthetic' && String(url).endsWith('/frozen-predictions'))
      return new Response(JSON.stringify({version:1,generationId:'synthetic',coverage:{partial:true},
       predictions:[{routeId:route.route_id.replace(/^EXT:buscyl:/,''),stopId:'synthetic-stop',
        predictionId:'synthetic-prediction',arrivalTime:new Date(time+120000).toISOString(),
        receivedAt:new Date(time).toISOString(),ageSeconds:0}]}));
    return new Response('{}',{status:503});
   };
   for (const [label,source] of [['baseline',path.join(baseline,'lib/gtfs/index.js')],['candidate',file]]) {
    const counts={};
    const db=new Proxy({...gtfs},{get(target,key){
      if(mode==='synthetic' && key==='getStopTimeUpdates')return q=>{counts[key]=(counts[key]||0)+1;return filter(updates,q);};
      if(mode==='synthetic' && key==='getVehiclePositions')return q=>{counts[key]=(counts[key]||0)+1;return filter(positions,q);};
      const value=target[key];
      return typeof value==='function'? (...args)=>{counts[key]=(counts[key]||0)+1;return value(...args);}:value;
    }});
    const compiled=new Module(file,module);compiled.filename=file;compiled.paths=Module._nodeModulePaths(path.dirname(file));
    compiled._compile(fs.readFileSync(source,'utf8')+'\nmodule.exports.inject = (db, keys) => {gtfs=db;activeExternalKeys=new Set(keys);};',file);
    compiled.exports.inject(db,active);
    require('../lib/gtfs/external-import').setStaticReady(true);
    require.cache[file]=compiled;
    for(const name of ['../lib/v2','../routes/v2']) delete require.cache[require.resolve(name)];
    const express=require('express'), request=require('supertest');
    const app=express();app.use(require('../routes/v2'));
    const stop=aliases.stops[0].displayCode;
    const paths=['/paradas','/paradas/suprimidas','/parada/'+encodeURIComponent(stop),
      '/parada/'+encodeURIComponent(stop)+'/'+encodeURIComponent(route.route_id),
      '/tripSequence/'+encodeURIComponent(trip.trip_id),'/busPosition/'+encodeURIComponent(trip.trip_id),
      '/linePositions/'+encodeURIComponent(route.route_id),'/linePredictions/'+encodeURIComponent(route.route_id),'/status'];
    const results=[];
    for(const url of paths) {
      const response=await request(app).get(url);
      if(url.startsWith('/parada/') && !url.slice('/parada/'.length).includes('/') && active.length)
        assert.ok(!response.body.error, 'alias stop must resolve');
      if(mode==='synthetic' && active.length && url.startsWith('/linePredictions/'))
        assert.ok(response.body.predictions?.length, 'synthetic prediction must be returned');
      results.push({url,status:response.status,sha256:crypto.createHash('sha256').update(response.text).digest('hex')});
    }
    const before={...counts};
    await request(app).get('/paradas');
    await request(app).get('/tripSequence/'+encodeURIComponent(trip.trip_id));
    const hot=Object.fromEntries(Object.keys(counts).map(k=>[k,counts[k]-(before[k]||0)]));
    hashes[mode] ||= {};
    hashes[mode][label]={results,cold:before,hot};
   }
   assert.deepEqual(hashes[mode].candidate.results,hashes[mode].baseline.results,mode+' HTTP mismatch');
  }
  console.log('PERF_HTTP_COMPARISON '+JSON.stringify(hashes));
 } finally {
  global.Date=realDate;global.fetch=oldFetch;config.agencies=originalAgencies;
  if(oldAliases===undefined)delete process.env.GTFS_MIGRATION_ALIASES;
  else process.env.GTFS_MIGRATION_ALIASES=oldAliases;
 }
};
