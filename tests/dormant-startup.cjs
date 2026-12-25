// Offline integration of real index.js bootstrap/handlers, with simulated
// download failure and temporary filesystem. Supply a validated baseline DB.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {IncomingMessage,ServerResponse}=require('node:http'),net=require('node:net');
const {spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const fixture=process.env.DORMANT_DB_FIXTURE,dates=process.env.DORMANT_CALENDAR_FIXTURE;
if(!fixture||!dates)throw Error('DORMANT_DB_FIXTURE and DORMANT_CALENDAR_FIXTURE required');
const mode=process.argv[2];
if(!mode){
 for(const scenario of ['valid','missing','corrupt','fatal','selector']){
   const child=spawnSync(process.execPath,[__filename,scenario],{env:process.env,encoding:'utf8',timeout:45000});
   assert.equal(child.status,0,scenario+': '+child.stdout+child.stderr);
   console.log(child.stdout.trim().split('\n').at(-1));
 }
 process.exit(0);
}
const work=fs.mkdtempSync(path.join(os.tmpdir(),'dormant-startup-'));process.chdir(work);
fs.mkdirSync('data/static',{recursive:true});fs.copyFileSync(dates,'data/static/calendar_dates.txt');
if(['valid','fatal','selector'].includes(mode))fs.copyFileSync(fixture,'data/database.sqlite');
if(mode==='corrupt')fs.writeFileSync('data/database.sqlite','not SQLite');
if(mode==='selector'){fs.mkdirSync('data/.external-static-cache');fs.writeFileSync('data/.external-static-cache/generation.json','{}');}
delete process.env.EXTERNAL_GTFS_FEEDS;delete process.env.GTFS_MIGRATION_ALIASES;delete process.env.GTFS_EXTERNAL_STATIC_CACHE_DIR;
process.env.GTFS_DIR='data';process.env.TZ='Europe/Madrid';process.env.GTFS_STATIC_REFRESH_RATE='50';
process.env.GTFS_REFRESH_RATE='60000';process.env.GTFS_RT_RETRY_DELAY='1';
const fixed=Date.parse('2026-12-24T12:00:00Z'),NativeDate=Date;global.Date=class extends NativeDate{constructor(...a){super(...(a.length?a:[fixed]))}static now(){return fixed;}};
const gtfsRT=require('gtfs-realtime-bindings');
const empty=gtfsRT.transit_realtime.FeedMessage.encode({header:{gtfsRealtimeVersion:'2.0'},entity:[]}).finish();
const calls=[];global.fetch=async u=>{u=String(u);calls.push(u);assert.ok(!u.includes('buscyl'));return new Response(u.includes('GTFSFile')?'':empty,{status:u.includes('GTFSFile')?503:200});};
const helper=require(root+'/lib/gtfs/helpers/import');
let attempts=0;helper.importGtfs=async()=>{
 attempts++;
 const response=await fetch('http://127.0.0.1/GTFSFile');
 assert.equal(response.status,503);
 throw Object.assign(Error('simulated static download/import failure'),mode==='fatal'?{gtfsUnavailable:true}:{});
};
let listening=false;
const express=require('express');const saved=express.application.listen;
let resolveListen;const listened=new Promise(r=>{resolveListen=r;});
express.application.listen=function(...args){listening=true;resolveListen(this);return {};};
let rejectBootstrap;const rejected=new Promise(resolve=>{rejectBootstrap=resolve;});process.on('unhandledRejection',rejectBootstrap);
function get(app,url){return new Promise((resolve,reject)=>{const req=new IncomingMessage(new net.Socket());req.method='GET';req.url=url;req.headers={};const res=new ServerResponse(req);res.end=body=>resolve({status:res.statusCode,text:body.toString()});app.handle(req,res,error=>error?reject(error):resolve({status:404,text:''}))});}
(async()=>{
 const app=require(root+'/index');
 const result=await Promise.race([listened.then(()=> 'listen'),rejected.then(()=> 'rejected'),new Promise(r=>setTimeout(()=>r('timeout'),15000))]);
 if(mode==='valid'){
   assert.equal(result,'listen');
   const health=await get(app,'/health/gtfs'),route=await get(app,'/v2/parada/999/19'),status=await get(app,'/v2/status'),optional=await get(app,'/v2/linePositions/1');
   assert.equal(health.status,200);assert.equal(route.status,200);assert.ok(JSON.parse(route.text).lineas.length);
   assert.equal(status.status,200);assert.ok(!Object.hasOwn(JSON.parse(status.text).gtfs,'externalStatic'));assert.equal(optional.status,404);
   await new Promise(r=>setTimeout(r,150));assert.ok(attempts>=2,'scheduled retry must continue');
   assert.equal((await get(app,'/v2/parada/999/19')).status,200);
   console.log('DORMANT_STARTUP valid PASS '+JSON.stringify({health:health.status,schedule:route.status,status:status.status,optional:optional.status,attempts}));
 }else{
   assert.equal(result,'rejected');assert.equal(listening,false);
   console.log('DORMANT_STARTUP '+mode+' PASS fail closed');
 }
 express.application.listen=saved;fs.rmSync(work,{recursive:true,force:true});process.exit(0);
})().catch(error=>{console.error(error);process.exit(1);});
