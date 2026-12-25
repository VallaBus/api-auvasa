// Offline replay. Supply frozen inputs with LKG_FIXTURE_ROOT if using another location.
const fs=require('fs'),path=require('path'),assert=require('assert/strict');
const root=process.env.LKG_FIXTURE_ROOT || '/private/tmp';
const work=fs.mkdtempSync(path.join(require('os').tmpdir(),'auvasa-lkg-chain-'));
const staticRoot=path.join(root,'auvasa-baseline-replay-e2e/lib/gtfs/static');
const rules=JSON.parse(fs.readFileSync(path.join(root,'auvasa-route-replacement-validation/rules.json')));
const aliasConfig=JSON.parse(fs.readFileSync(path.join(root,'auvasa-migration-aliases.example.json')));
const zip=path.join(root,'buscyl-release-integration-20261224/all-lines.zip');
const renewedZip=path.join(root,'buscyl-release-integration-20261224/all-lines-renewed.zip');
const baseline=[
 {agency_key:'AUVASA',path:path.join(root,'auvasa-baseline-replay-e2e/validation-data/static')},
 {agency_key:'ECSA',path:staticRoot+'/ecsa'},
 {agency_key:'LaRegional',path:staticRoot+'/laregional',prefix:'LR:'},
 {agency_key:'LaRegionalRioShOverlay',path:staticRoot+'/laregional-overlay',prefix:'LR:'},
 {agency_key:'LINECAR',path:staticRoot+'/linecar'},
];
const agency={agency_key:'External:buscyl',prefix:'EXT:buscyl:',url:'http://127.0.0.1/frozen',replacesRoutes:rules};
const config={sqlitePath:work+'/database.sqlite',agencies:[...baseline,agency],ignoreDuplicates:true,ignoreErrors:true};
const {importStaticWithExternal,getExternalStaticDiagnostics}=require('../lib/gtfs/external-import');
const {createMigrationResolver}=require('../lib/gtfs/migration-aliases');
(async()=>{
 const g=await import('gtfs'); const results=[];
 let mode='good';
 global.fetch=async()=>mode==='renewed'?new Response(fs.readFileSync(renewedZip)):mode==='good'?new Response(fs.readFileSync(zip)):
   mode==='down'?new Response('',{status:503}):new Response('broken');
 async function run(label,now,cacheOnly=false) {
   g.openDb(config);
   const active=await importStaticWithExternal(config,g,undefined,{cacheOnly,now:new Date(now)});
   const routes=g.getRoutes(), ids=routes.map(r=>r.route_id);
   const resolver=createMigrationResolver(aliasConfig,new Set(active));
   const target=routes.find(r=>r.route_id==='EXT:buscyl:'+aliasConfig.routes[0].target.id);
   const fields=target&&resolver.routeFields(target);
   results.push({label,routes:routes.length,external:ids.filter(i=>i.startsWith('EXT:buscyl:')).length,
     unique:new Set(ids).size,alias:!!fields?.aliasesLinea,diagnostic:getExternalStaticDiagnostics()['External:buscyl']?.staticState});
   assert.equal(new Set(ids).size,ids.length);
   if(active.length) {
     assert.ok(fields?.aliasesLinea);assert.equal(ids.length,71);
     assert.match(target.route_color,/^[0-9a-f]{6}$/i);
     const db=g.openDb(config);
     assert.ok(db.prepare('SELECT 1 FROM trips t JOIN stop_times s ON s.trip_id=t.trip_id WHERE t.route_id=? LIMIT 1').get(target.route_id));
     const stops=g.getStops(), groups=resolver.groupStops(stops);
     for(const entry of aliasConfig.stops) {
       const id='EXT:buscyl:'+entry.target.id;
       const group=groups.filter(x=>x.canonical.stop_id===id);
       assert.equal(group.length,1,id);
       assert.ok(resolver.requestedGroups(entry.displayCode,[]).includes(entry));
     }
     results.at(-1).stopAliasGroups=aliasConfig.stops.length;
     results.at(-1).scheduleAndColor=true;
   }
   else {assert.equal(ids.length,62);assert.equal(target,undefined);}
   if (process.env.LKG_BASELINE_ROOT && ['fresh','expired','recovery-after-expiry'].includes(label))
     await require('./perf-http-compare.cjs')({gtfs:g,active,aliases:aliasConfig,now});
   g.closeDb();
 }
 await run('fresh','2026-12-24T12:00Z');
 if(process.env.LKG_COMPARE_FRESH_ONLY) return;
 mode='down'; await run('503','2026-12-24T12:00Z');
 await run('restart-cache-only','2026-12-24T12:00Z',true);
 mode='bad'; await run('corrupt-origin','2026-12-24T12:00Z');
 await run('expired','2027-01-24T12:00Z',true);
 mode='renewed'; await run('recovery-after-expiry','2027-01-24T12:00Z');
 fs.writeFileSync(path.join(__dirname,'lkg-full-chain-results.json'),JSON.stringify({work,results},null,2));
 console.log(JSON.stringify({work,results},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;});
