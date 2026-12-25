const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {spawnSync} = require('node:child_process');
const {madridDate,serviceDates,regression} = require('../lib/gtfs/external-static-validation');
test('Madrid dates, exceptions, leap day and weekends',()=>{
 assert.equal(madridDate(new Date('2026-12-24T23:30:00Z')),'2026-12-25');
 const c={start_date:'20280228',end_date:'20280305',monday:1,tuesday:1,wednesday:1,thursday:1,friday:1};
 assert.deepEqual([...serviceDates(c,[{date:'20280229',exception_type:2},{date:'20280304',exception_type:1}],'20280228')].sort(),
 ['20280228','20280301','20280302','20280303','20280304']);
 assert.deepEqual([...serviceDates(null,[{date:'20280229',exception_type:1}],'20280229')],['20280229']);
 assert.throws(()=>serviceDates(null,[{date:'20280230',exception_type:1}],'20280228'));
 assert.equal(serviceDates({...c,end_date:'20280228'},[{date:'20280228',exception_type:2}],'20280228').size,0);
});
test('durable generations, independent feeds, failed swaps and expiry across processes',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lkg-test-')), fixture=dir+'/fixtures', db=dir+'/db';
 fs.mkdirSync(db);
 const gen=spawnSync(process.execPath,[path.join(__dirname,'fixtures/lkg/create.cjs'),fixture],{encoding:'utf8'});
 assert.equal(gen.status,0,gen.stderr);
 let i=0;
 const run=options=>{
   const f=dir+'/options-'+(++i)+'.json';
   fs.writeFileSync(f,JSON.stringify({dir:db,fixture,...options}));
   const p=spawnSync(process.execPath,[path.join(__dirname,'fixtures/lkg/run.cjs'),f],{encoding:'utf8',timeout:180000});
   assert.equal(p.status,0,p.stderr+' '+p.stdout);
   const line=p.stdout.split('\n').find(l=>l.startsWith('RESULT '));
   assert.ok(line,p.stdout); return JSON.parse(line.slice(7));
 };
 const manifest=db+'/.external-static-cache/generation.json';
 const expected=['B','EXT:x:Aprime','EXT:x:C'];
 try {
   let r=run({x:'feed'}); assert.deepEqual(r.rows,expected); assert.equal(r.diagnostics['External:x'].staticState,'fresh');
   const receipt=JSON.parse(fs.readFileSync(manifest)).feeds['External:x'].current.fetchedAt;
   const digestBefore=JSON.parse(fs.readFileSync(manifest)).feeds['External:x'].current.digest;
   r=run({x:'superset'}); assert.deepEqual(r.rows,expected);
   assert.equal(r.diagnostics['External:x'].staticState,'cached');
   assert.equal(r.diagnostics['External:x'].lastError,'combined_validation_failed');
   assert.equal(JSON.parse(fs.readFileSync(manifest)).feeds['External:x'].current.digest,digestBefore);

   for (const x of ['down','timeout','corrupt','truncated','empty','bad','short','renamed']) {
     r=run({x}); assert.deepEqual(r.rows,expected,x); assert.equal(r.diagnostics['External:x'].staticState,'cached',x);
     assert.equal(JSON.parse(fs.readFileSync(manifest)).feeds['External:x'].current.fetchedAt,receipt);
   }
   // Simulate an interrupted write and a database left between swap and selector commit.
   const orphan=path.join(path.dirname(manifest),'a'.repeat(64)+'.zip');
   fs.writeFileSync(orphan,'uncommitted');
   fs.writeFileSync(db+'/database.sqlite','');
   r=run({cacheOnly:true}); assert.deepEqual(r.rows,expected); assert.equal(r.diagnostics['External:x'].staticState,'cached');
   assert.equal(fs.existsSync(orphan),false);
   const before=fs.readFileSync(manifest,'utf8');
   for (const flag of ['failSwap','failManifest','failOpen']) {
     r=run({x:'new',[flag]:true}); assert.ok(r.error,flag); assert.deepEqual(r.rows,expected);
     assert.equal(fs.readFileSync(manifest,'utf8'),before,flag);
   }
   for (const reverse of [false,true]) {
     r=run({x:'feed',y:'second',conflict:true,reverse});
     assert.deepEqual(r.rows,['A','B','EXT:z:D']);
     for (const key of ['External:x','External:y']) {
       assert.equal(r.diagnostics[key].lastError,'source_route_claimed_twice');
       assert.equal(r.diagnostics[key].replacementState,'inactive');
     }
     assert.equal(r.diagnostics['External:z'].staticState,'fresh');
   }
   r=run({x:'feed',two:true,y:'second'}); assert.deepEqual(r.rows,[...expected,'EXT:y:D'].sort());
   r=run({x:'down',two:true,y:'second'}); assert.deepEqual(r.rows,[...expected,'EXT:y:D'].sort());
   assert.equal(r.diagnostics['External:y'].staticState,'fresh');
   r=run({x:'down',two:true,y:'down',now:'2027-01-29T12:00:00Z'});
   assert.deepEqual(r.rows,['A','B','EXT:y:D']); // x fails the five-day replacement threshold
   r=run({x:'new',two:true,y:'second',now:'2027-01-29T12:00:00Z'});
   assert.deepEqual(r.rows,[...expected,'EXT:y:D'].sort());
   r=run({cacheOnly:true,remove:true}); assert.deepEqual(r.rows,['A','B']);
   r=run({cacheOnly:true}); assert.deepEqual(r.rows,['A','B']);
   r=run({x:'feed'}); assert.deepEqual(r.rows,expected);
   r=run({cacheOnly:true,changed:true}); assert.deepEqual(r.rows,['A','B']);
   r=run({x:'feed'}); assert.deepEqual(r.rows,expected);
   r=run({cacheOnly:true,urlChanged:true}); assert.deepEqual(r.rows,['A','B']);
   r=run({x:'feed'}); assert.deepEqual(r.rows,expected);
   const entry=JSON.parse(fs.readFileSync(manifest)).feeds['External:x'].current;
   fs.writeFileSync(path.join(path.dirname(manifest),entry.digest+'.zip'),'');
   r=run({cacheOnly:true}); assert.deepEqual(r.rows,['A','B']); assert.equal(r.diagnostics['External:x'].staticState,'unavailable');
   r=run({x:'feed'}); assert.deepEqual(r.rows,expected);
   r=run({x:'new'}); assert.deepEqual(r.rows,expected);
   const latest=JSON.parse(fs.readFileSync(manifest)).feeds['External:x'].current;
   fs.writeFileSync(path.join(path.dirname(manifest),latest.digest+'.zip'),'corrupt');
   r=run({cacheOnly:true}); assert.deepEqual(r.rows,expected);
   r=run({cacheOnly:true,now:'2027-02-01T12:00:00Z'}); assert.deepEqual(r.rows,['A','B']);
   assert.equal(r.diagnostics['External:x'].staticState,'expired');
   r=run({x:'new',now:'2027-02-01T12:00:00Z'}); assert.deepEqual(r.rows,expected);
   assert.equal(r.diagnostics['External:x'].staticState,'fresh');
   assert.ok(fs.readdirSync(path.dirname(manifest)).filter(n=>n.endsWith('.zip')).length<=2);
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test('a validated archive can replace a zero-length content-addressed file',()=>{
 const cache=require('../lib/gtfs/external-static-cache');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lkg-repair-'));
 try {
   const source=path.join(dir,'source');
   fs.writeFileSync(source,'validated fixture bytes');
   const receipt=cache.digest(source);
   const target=path.join(dir,receipt.digest+'.zip');
   fs.writeFileSync(target,'');
   assert.equal(cache.storeArchive(dir,source,receipt),target);
   assert.deepEqual(cache.digest(target),receipt);
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
