// Real SQLite and the durable selector, with faults injected only inside the swap.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'auvasa-swap-'));
 try {
  const gen=spawnSync(process.execPath,[path.join(__dirname,'fixtures/lkg/create.cjs'),dir+'/fixture'],{encoding:'utf8'});
  assert.equal(gen.status,0,gen.stderr);
  const g=await import('gtfs');
  const {importStaticWithExternal}=require('../lib/gtfs/external-import');
  const config={sqlitePath:dir+'/live.sqlite',ignoreErrors:false,ignoreDuplicates:true,agencies:[
   {agency_key:'base',path:dir+'/fixture/baseline'},
   {agency_key:'External:x',prefix:'EXT:x:',url:'http://127.0.0.1/frozen'}]};
  global.fetch=async()=>new Response(fs.readFileSync(dir+'/fixture/feed.zip'));
  const opts={now:new Date('2026-12-24T12:00:00Z')};
  const active=await importStaticWithExternal(config,g,undefined,opts);
  assert.deepEqual(active,['External:x']);
  const selector=dir+'/.external-static-cache/generation.json';
  const original=fs.readFileSync(selector,'utf8');
  const ids=()=>g.getRoutes().map(r=>r.route_id).sort();
  const expected=ids();
  for(const fault of ['link','rename','reopen','restore']) {
   let opens=0;
   const adapter={...g,openDb(c){
    opens++;
    if((fault==='reopen'||fault==='restore') && opens===2) throw Error('injected reopen');
    return g.openDb(c);
   }};
   const swap=task=>{
    const link=fs.linkSync,rename=fs.renameSync;
    fs.linkSync=(a,b)=>{if(fault==='link')throw Error('injected link');return link(a,b);};
    fs.renameSync=(a,b)=>{
     if(fault==='rename' && b===config.sqlitePath)throw Error('injected rename');
     if(fault==='restore' && String(a).includes('.rollback-'))throw Error('injected restore');
     return rename(a,b);
    };
    try{return task();}finally{fs.linkSync=link;fs.renameSync=rename;}
   };
   let committed=false;
   await assert.rejects(importStaticWithExternal(config,adapter,swap,{...opts,cacheOnly:true,onCommit:()=>{committed=true;}}),
    e=>fault==='restore'?e.gtfsUnavailable===true:!e.gtfsUnavailable);
   assert.equal(committed,false);
   assert.equal(fs.readFileSync(selector,'utf8'),original);
   if(fault==='restore'){
    const backup=fs.readdirSync(dir).find(n=>n.startsWith('live.sqlite.rollback-'));
    assert.ok(backup);
    fs.renameSync(dir+'/'+backup,config.sqlitePath);
    g.openDb(config);
   }
   assert.deepEqual(ids(),expected);
  }
  g.closeDb();
  console.log('REAL_SWAP_FAULTS PASS link rename reopen restore selector');
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
