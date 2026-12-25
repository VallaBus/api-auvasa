const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname,'../../..');
const {importStaticWithExternal,getExternalStaticDiagnostics} = require(root+'/lib/gtfs/external-import');
(async()=>{
 const options = JSON.parse(fs.readFileSync(process.argv[2]));
 const dir = options.dir, fixture = options.fixture;
 const agency = {agency_key:'External:x',prefix:'EXT:x:',url:'http://127.0.0.1/x',
   replacesRoutes:[{sourceRouteId:'A',sourceAgencyIds:['base'],destinationRouteId:'Aprime',horizonDays:7,minServiceDays:5}]};
 const second = {agency_key:'External:y',prefix:'EXT:y:',url:'http://127.0.0.1/y'};
 const competing = {...second,replacesRoutes:[{sourceRouteId:'A',sourceAgencyIds:['base'],destinationRouteId:'D',horizonDays:7,minServiceDays:5}]};
 const healthy = {agency_key:'External:z',prefix:'EXT:z:',url:'http://127.0.0.1/z'};
 if (options.changed) agency.replacesRoutes[0].minServiceDays=6;
 if (options.urlChanged) agency.url+='?token=secret';
 const config = {sqlitePath:dir+'/database.sqlite',agencies:[
   {agency_key:'base',path:fixture+'/baseline'}, ...(options.remove||options.conflict?[]:[agency]), ...(options.two?[second]:[]),
   ...(options.conflict?(options.reverse?[competing,agency,healthy]:[agency,competing,healthy]):[])],
   ignoreErrors:false,ignoreDuplicates:true};
 global.fetch=async url=>{
   const mode = url.endsWith('/z') ? 'second' : url.endsWith('/y') ? options.y : options.x;
   if (!mode || mode === 'down') return new Response('',{status:503});
   if (mode === 'timeout') throw Error('timeout');
   if (mode === 'corrupt') return new Response('bad zip');
   if (mode === 'truncated') return new Response(Buffer.from('PK'),{headers:{'content-length':'100'}});
   return new Response(fs.readFileSync(fixture+'/'+mode+'.zip'));
 };
 const g=await import(root+'/node_modules/gtfs/dist/index.js');
 g.openDb(config);
 const rename=fs.renameSync;
 if (options.failSwap) fs.renameSync=(a,b)=>{
   if (b.endsWith('/generation.json') || (b===config.sqlitePath && a.includes('.gtfs-stage-'))) throw Error('Injected swap failure');
   return rename(a,b);
 };
 if (options.failManifest) fs.renameSync=(a,b)=>{
   if (b.endsWith('/generation.json')) throw Error('Injected manifest failure');
   return rename(a,b);
 };
 let error=null;
 let opens = 0;
 const adapter = options.failOpen ? {...g,openDb(c) {
   if (++opens === 1) throw Error('Injected reopen failure');
   return g.openDb(c);
 }} : g;
 try { await importStaticWithExternal(config,adapter,undefined,{cacheOnly:!!options.cacheOnly,now:new Date(options.now||'2026-12-24T12:00:00Z')}); }
 catch(e) { error=e.message; }
 finally { fs.renameSync=rename; }
 const rows=g.getRoutes().map(r=>r.route_id).sort();
 g.closeDb();
 console.log('RESULT '+JSON.stringify({rows,error,diagnostics:getExternalStaticDiagnostics()}));
})().catch(e=>{console.error(e);process.exitCode=1;});
