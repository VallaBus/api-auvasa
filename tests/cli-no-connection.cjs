// Exercise the real import helper in a process with no open GTFS connection.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
async function child(dir) {
 const config={sqlitePath:path.join(dir,'live.sqlite'),
   agencies:[{agency_key:'base',path:path.join(dir,'fixture','baseline')}],
   ignoreErrors:false,ignoreDuplicates:true};
 const key=require.resolve('../lib/gtfs/config');
 require(key);require.cache[key].exports=config;
 const {importGtfs}=require('../lib/gtfs/helpers/import');
 assert.equal(fs.existsSync(config.sqlitePath),false);
 const committed=[];
 assert.deepEqual(await importGtfs({cacheOnly:true,baselineOnly:true,onCommit:keys=>committed.push(keys)}),[]);
 assert.deepEqual(committed,[[]]);
 const g=await import('gtfs');
 const db=g.openDb(config);
 assert.deepEqual(g.getRoutes().map(r=>r.route_id).sort(),['A','B']);
 assert.equal(db.pragma('quick_check',{simple:true}),'ok');
 assert.equal(fs.existsSync(path.join(dir,'.external-static-cache','generation.json')),false);
 g.closeDb(db);
 console.log('CLI_HELPER_NO_CONNECTION PASS');
}
if(process.argv[2]) child(process.argv[2]).catch(e=>{console.error(e);process.exitCode=1;});
else {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'auvasa-cli-'));
 try {
  fs.mkdirSync(path.join(dir,'static'));fs.writeFileSync(path.join(dir,'static','routes.txt'),'marker');
  const gen=spawnSync(process.execPath,[path.join(__dirname,'fixtures/lkg/create.cjs'),path.join(dir,'fixture')],{encoding:'utf8'});
  assert.equal(gen.status,0,gen.stderr);
  const run=spawnSync(process.execPath,[__filename,dir],{encoding:'utf8',timeout:180000});
  process.stdout.write(run.stdout||'');process.stderr.write(run.stderr||'');
  assert.equal(run.status,0,run.stderr);
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
}
