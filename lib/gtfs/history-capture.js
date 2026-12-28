'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {resolveActiveServices}=require('./service-calendar');
const MAX_STATIC_ROWS=400000, MAX_OBSERVATIONS=20000;
const sha=b=>createHash('sha256').update(b).digest('hex');
const urban="CAST(r.agency_id AS TEXT)='101' AND t.trip_id NOT LIKE 'LR:%' AND t.trip_id NOT LIKE 'EXT:%' AND r.route_id NOT LIKE 'LR:%' AND r.route_id NOT LIKE 'EXT:%'";
const membership=" FROM stop_times s JOIN trips t ON t.trip_id=s.trip_id JOIN routes r ON r.route_id=t.route_id JOIN stops p ON p.stop_id=s.stop_id WHERE "+urban;
const staticQuery="SELECT t.trip_id tripId,t.service_id serviceId,t.trip_headsign tripHeadsign,r.route_id routeId,r.route_short_name line,r.route_long_name routeName,p.stop_id stopId,p.stop_code stopCode,p.stop_name stopName,s.stop_sequence stopSequence,s.arrival_time arrivalTime"+membership;
function dateISO(raw){
 const s=String(raw??'');
 if(!/^\d{8}$/.test(s)&&!/^\d{4}-\d{2}-\d{2}$/.test(s))return null;
 const x=s.length===8?s.slice(0,4)+'-'+s.slice(4,6)+'-'+s.slice(6):s;
 const d=new Date(x+'T00:00:00Z');return Number.isFinite(+d)&&d.toISOString().slice(0,10)===x?x:null;
}
// Missing descriptor can defer to its exact parent; malformed/conflicting
// explicit dates are ambiguous and cannot safely become an observation.
function resolveDate(child,parent){
 const provided=x=>x!==null&&x!==undefined&&x!=='';
 const a=dateISO(child),b=dateISO(parent);
 if((provided(child)&&!a)||(provided(parent)&&!b)||(a&&b&&a!==b))return undefined;
 return a||b||null;
}
function madridDate(ms){
 const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'});
 const p=Object.fromEntries(fmt.formatToParts(new Date(ms)).map(r=>[r.type,r.value]));
 const iso=p.year+'-'+p.month+'-'+p.day;
 const prior=new Date(Date.parse(iso+'T00:00:00Z')-86400000).toISOString().slice(0,10);
 return {iso,prior,early:Number(p.hour)<5};
}
function sorted(db,sql,...params){const rows=db.prepare(sql).all(...params);if(rows.length>MAX_STATIC_ROWS)throw Error('history static row limit');return rows;}
function staticInfo(db){
 const h=createHash('sha256');
 // Hash the urban membership and raw service calendar deterministically only
 // on epoch changes. Calendar/route metadata can change without clock changes.
 let n=0;for(const row of db.prepare(staticQuery+' ORDER BY t.trip_id,s.stop_sequence LIMIT '+(MAX_STATIC_ROWS+1)).iterate()){
  if(++n>MAX_STATIC_ROWS)throw Error('history static row limit');h.update(JSON.stringify(row)+'\n');
 }
 const trips=sorted(db,'SELECT DISTINCT t.trip_id,t.route_id,t.service_id FROM trips t JOIN routes r ON r.route_id=t.route_id WHERE '+urban+' ORDER BY t.trip_id LIMIT '+(MAX_STATIC_ROWS+1));
 const serviceIds=new Set();for(const trip of trips){const id=String(trip.service_id);serviceIds.add(id);for(let n=id.indexOf('_');n>=0;n=id.indexOf('_',n+1))serviceIds.add(id.slice(0,n));}
 const calendars=sorted(db,'SELECT * FROM calendar ORDER BY service_id LIMIT '+(MAX_STATIC_ROWS+1)).filter(r=>serviceIds.has(r.service_id));
 const calendarDates=sorted(db,'SELECT * FROM calendar_dates ORDER BY service_id,date LIMIT '+(MAX_STATIC_ROWS+1)).filter(r=>serviceIds.has(r.service_id));
 const routes=sorted(db,"SELECT route_id,agency_id FROM routes WHERE CAST(agency_id AS TEXT)='101' ORDER BY route_id LIMIT "+(MAX_STATIC_ROWS+1));
 for(const list of [calendars,calendarDates,trips,routes])h.update(JSON.stringify(list)+'\n');
 return {id:h.digest('hex'),calendars,calendarDates,trips,routes};
}
function schedule(db,info,serviceDate,at){
 const date=Number(serviceDate.replaceAll('-',''));
 const active=resolveActiveServices({...info,date,dayOfWeek:new Date(serviceDate+'T00:00:00Z').getUTCDay()}).serviceIds;
 const rows=[];let n=0;
 for(const {serviceId,...row} of db.prepare(staticQuery+' ORDER BY t.trip_id,s.stop_sequence LIMIT '+(MAX_STATIC_ROWS+1)).iterate()){
  if(++n>MAX_STATIC_ROWS)throw Error('history schedule row limit');if(!active.has(serviceId))continue;
  if(!/^\d{2,3}:[0-5]\d:[0-5]\d$/.test(row.arrivalTime)||row.stopId==null||!Number.isInteger(row.stopSequence))continue;
  rows.push({...row,stopCode:String(row.stopCode??''),line:String(row.line??''),tripId:String(row.tripId),routeId:String(row.routeId),stopId:String(row.stopId)});
 }
 return {schemaVersion:1,kind:'schedule',agencyId:'101',capturedAt:new Date(at).toISOString(),staticGeneration:info.id,serviceDate,rows};
}
function observations(db,info,startedAt,at){
 const sql=`SELECT u.trip_id tripId,t.route_id routeId,s.stop_id stopId,u.stop_sequence stopSequence,u.trip_start_date childDate,tu.start_date parentDate,
 u.arrival_timestamp arrival,u.schedule_relationship rel,u.trip_schedule_relationship tripRel
 FROM stop_time_updates u JOIN trip_updates tu ON tu.id=u.trip_update_id AND tu.trip_id=u.trip_id
 JOIN stop_times s ON s.trip_id=u.trip_id AND s.stop_sequence=u.stop_sequence AND (u.stop_id IS NULL OR u.stop_id='' OR s.stop_id=u.stop_id)
 JOIN trips t ON t.trip_id=s.trip_id JOIN routes r ON r.route_id=t.route_id
 WHERE ${urban} AND u.created_timestamp BETWEEN ? AND ? AND tu.created_timestamp BETWEEN ? AND ?
 AND NOT EXISTS (SELECT 1 FROM stop_times other WHERE other.trip_id=s.trip_id AND other.stop_sequence=s.stop_sequence AND other.stop_id<>s.stop_id)
 AND (u.route_id IS NULL OR u.route_id='' OR u.route_id=t.route_id) AND (tu.route_id IS NULL OR tu.route_id='' OR tu.route_id=t.route_id)
 ORDER BY u.trip_id,u.stop_sequence,u.trip_start_date LIMIT ${MAX_OBSERVATIONS+1}`;
 const last=Math.floor(at/1000);
 const raw=db.prepare(sql).all(startedAt,last,startedAt,last);
 if(raw.length>MAX_OBSERVATIONS)throw Error('history observations row limit');
 const direct=raw.map(d=>({...d,serviceDate:resolveDate(d.childDate,d.parentDate)})).filter(d=>d.serviceDate!==undefined);
 if(direct.length>MAX_OBSERVATIONS)throw Error('history observations row limit');
 const vehicles=db.prepare(`SELECT v.* FROM vehicle_positions v JOIN trips t ON t.trip_id=v.trip_id JOIN routes r ON r.route_id=t.route_id WHERE ${urban} AND v.created_timestamp BETWEEN ? AND ? AND (v.route_id IS NULL OR v.route_id='' OR v.route_id=t.route_id) LIMIT ${MAX_OBSERVATIONS+1}`).all(startedAt,last);
 if(vehicles.length>MAX_OBSERVATIONS)throw Error('history vehicles row limit');
 const positions=new Map();for(const v of vehicles){if(positions.has(v.trip_id))positions.set(v.trip_id,null);else positions.set(v.trip_id,v);}
 const seen=new Set(),duplicates=new Set();for(const d of direct){const key=JSON.stringify([d.tripId,d.stopId,d.stopSequence,d.serviceDate]);if(seen.has(key))duplicates.add(key);seen.add(key);}
 const rows=[];
 for(const d of direct){
  const key=JSON.stringify([d.tripId,d.stopId,d.stopSequence,d.serviceDate]);if(duplicates.has(key))continue;
  const serviceDate=d.serviceDate,v=positions.get(d.tripId);
  const rel=d.tripRel==='CANCELED'?'CANCELED':d.rel??d.tripRel??null;
  const row={tripId:String(d.tripId),routeId:String(d.routeId),stopId:String(d.stopId),stopSequence:d.stopSequence,
    ...(serviceDate?{serviceDate}:{}),arrivalEpochMs:d.arrival==null||!Number.isSafeInteger(Number(d.arrival)*1000)||Number(d.arrival)<=0?null:Number(d.arrival)*1000,
    scheduleRelationship:rel==null?null:String(rel)};
  if(v&&serviceDate&&serviceDate===dateISO(v.trip_start_date)){
   for(const [to,from] of [['vehicleId','vehicle_id'],['matricula','vehicle_license_plate'],['latitud','latitude'],['longitud','longitude'],['velocidad','speed'],['ocupacion','occupancy_status']])if(v[from]!=null)row[to]=v[from];
  }
  rows.push(row);
 }
 return {schemaVersion:1,kind:'observations',agencyId:'101',receivedAt:new Date(at).toISOString(),staticGeneration:info.id,rows};
}
function createSpool({directory,maxBytes=256*1024*1024,queueLimit=2,onGap=console.warn}){
 let pending=[],running=false,bytes=0;
 async function append(buff){
  if(!path.isAbsolute(directory))throw Error('history spool path must be absolute');
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const stat=await fs.lstat(directory);if(!stat.isDirectory()||(stat.mode&0o077)!==0)throw Error('history spool not private');
  const name=sha(buff)+'.json',dest=path.join(directory,name);
  let present=false;try{const prior=await fs.readFile(dest);if(sha(prior)!==name.slice(0,64))throw Error('history existing batch hash mismatch');present=true;}catch(e){if(e.code!=='ENOENT')throw e;}
  const entries=await fs.readdir(directory,{withFileTypes:true});if(entries.length>10000)throw Error('history spool entry limit');
  let disk=0;for(const entry of entries){
   if(entry.isFile()){try{disk+=(await fs.stat(path.join(directory,entry.name))).size;}catch(e){if(e.code!=='ENOENT')throw e;}}
  }
  if(disk+(present?0:buff.length)>maxBytes)throw Error('history spool byte limit');
  async function atomic(target,bytes){
   const temp=path.join(directory,'.'+randomUUID()+'.tmp');
   try{const fd=await fs.open(temp,'wx',0o600);try{await fd.writeFile(bytes);await fd.sync();}finally{await fd.close();}
    await fs.rename(temp,target);const dir=await fs.open(directory,'r');try{await dir.sync();}finally{await dir.close();}
   }catch(e){await fs.unlink(temp).catch(()=>{});throw e;}
  }
  if(!present)await atomic(dest,buff);

 }
 async function drain(){
  if(running)return;running=true;
  while(pending.length){
   const job=pending[0];try{for(let i=0;i<job.buffers.length;i++)await append(job.buffers[i]);job.done(true);}catch(e){onGap('history_capture_write_gap '+e.message);job.done(false);}
   pending.shift();bytes-=job.size;
  }
  running=false;
 }
 return {enqueue(buffers,done){
  const size=buffers.reduce((sum,b)=>sum+b.length,0);
  if(pending.length>=queueLimit||bytes+size>maxBytes){onGap('history_capture_queue_gap');return false;}
  pending.push({buffers,done,size});bytes+=size;setImmediate(()=>void drain());return true;
 },idle:()=>!running&&!pending.length};
}
const {Worker,isMainThread,workerData,parentPort}=require('node:worker_threads');
function readStaticBatches(db,dates,at,knownId,knownKeys){
 const info=staticInfo(db);
 const keys=dates.map(d=>info.id+'|'+d);
 const skip=knownId===info.id?new Set(knownKeys):new Set();
 const newKeys=keys.filter(k=>!skip.has(k));
 return {id:info.id,newKeys,buffers:newKeys.map(k=>Buffer.from(JSON.stringify(schedule(db,info,k.split('|').at(-1),at))))};
}
if(!isMainThread&&workerData?.historyStatic){
 const {DatabaseSync,backup}=require('node:sqlite');
 // Incremental SQLite backup releases the read lock between chunks, then all
 // expensive hashing/serialization runs against an isolated private copy.
 (async()=>{
  const source=new DatabaseSync(workerData.sqlitePath,{readOnly:true});
  try{await backup(source,workerData.snapshot,{rate:256});}finally{source.close();}
  parentPort.postMessage({backupReady:true});
  const db=new DatabaseSync(workerData.snapshot,{readOnly:true});
  let result;try{result=readStaticBatches(db,workerData.dates,workerData.at,workerData.knownId,workerData.knownKeys);}finally{db.close();}
  parentPort.postMessage(result);
 })().catch(error=>{throw error;});
}
async function staticWorker(sqlitePath,dates,at,knownId,knownKeys,onBackupReady=()=>{}){
 const size=(await fs.stat(sqlitePath)).size;
 if(size>512*1024*1024)throw Error('history static snapshot byte limit');
 const tmpRoot=require('node:os').tmpdir(),prefix='auvasa-history-static-'+sha(sqlitePath).slice(0,16)+'-';
 // Only remove an orphan of this exact database, owned by this process user,
 // strictly older than the worker's entire lifetime. Never touch spool files.
 for(const entry of await fs.readdir(tmpRoot,{withFileTypes:true})){
  if(!entry.isDirectory()||!entry.name.startsWith(prefix)||!new RegExp('^'+prefix+'[a-zA-Z0-9]{6}$').test(entry.name))continue;
  const dir=path.join(tmpRoot,entry.name),st=await fs.lstat(dir);
  if(st.isDirectory()&&st.uid===process.getuid?.()&&(st.mode&0o077)===0&&Date.now()-st.mtimeMs>3600000){
   const files=await fs.readdir(dir);if(files.every(n=>n==='snapshot.sqlite'||n==='snapshot.sqlite-journal'))await fs.rm(dir,{recursive:true,force:true});
  }
 }
 const space=await fs.statfs(tmpRoot);
 if(space.bavail*space.bsize<size+32*1024*1024)throw Error('history static snapshot available-space limit');
 const temp=await fs.mkdtemp(path.join(tmpRoot,prefix));
 try{return await new Promise((resolve,reject)=>{
  const worker=new Worker(__filename,{workerData:{historyStatic:true,sqlitePath,snapshot:path.join(temp,'snapshot.sqlite'),dates,at,knownId,knownKeys}});
  let done=false;const settle=(error,result)=>{if(done)return;done=true;clearTimeout(timer);if(error)reject(error);else resolve(result);};
  const timer=setTimeout(()=>{void worker.terminate().then(()=>settle(Error('history static worker timeout')),settle);},15000);
  worker.on('message',value=>{if(value.backupReady){onBackupReady();return;}settle(null,{...value,buffers:value.buffers.map(b=>Buffer.from(b))});});
  worker.once('error',error=>settle(error));worker.once('exit',code=>{if(!done)settle(Error('history static worker exited '+code));});
 });}finally{await fs.rm(temp,{recursive:true,force:true});}
}
function createHistoryCapture({enabled=false,directory,maxBytes,onGap=console.warn,spool,sqlitePath,exclusive=task=>task(),isEpochCurrent=()=>true}={}){
 if(!enabled)return {enabled:false,capture(){},prepare(){},complete(){}};
 spool ||= createSpool({directory,maxBytes,onGap});
 let epoch,id,emitted=new Set(),pending=new Set(),lastReceiptSecond=null;
 function prepare(db,{staticEpoch,startedAt,receivedAt}){
  try{
   if(lastReceiptSecond!==null&&startedAt<=lastReceiptSecond){onGap('history_capture_receipt_clock_gap');return null;}
   lastReceiptSecond=Math.floor(receivedAt/1000);
   // Copy direct accepted rows synchronously before releasing RT import guard.
   const obs=observations(db,{id},startedAt,receivedAt),date=madridDate(receivedAt);
   const dates=[date.iso];if(date.early||obs.rows.some(r=>r.serviceDate===date.prior))dates.unshift(date.prior);
   return {staticEpoch,receivedAt,obs,dates,db};
  }catch(e){onGap('history_capture_extract_gap '+e.message);return null;}
 }
 async function complete(token){
  if(!token)return;
  try{
   const {staticEpoch,receivedAt,obs,dates,db}=token;
   if(!isEpochCurrent(staticEpoch)){onGap('history_capture_epoch_gap');return;}
   const knownKeys=dates.map(d=>id+'|'+d);
   if(epoch===staticEpoch&&knownKeys.some(k=>pending.has(k))){onGap('history_capture_schedule_pending_gap');return;}
   let newKeys=[],buffers=[];
   if(epoch!==staticEpoch||!id||knownKeys.some(k=>!emitted.has(k))){
    const known=[...emitted,...pending];
    // This is invoked *after* leaving the general RT import gate. A rare
    // exclusive section keeps other native SQLite writers out of the backup.
    // Passenger requests don't acquire this gate, and hashing stays off-thread.
    let flight;
    const captured=await exclusive(async()=>{
      if(!isEpochCurrent(staticEpoch))throw Error('history static epoch changed');
      if(!sqlitePath)return readStaticBatches(db,dates,receivedAt,id,known);
      let ready;const backupReady=new Promise(resolve=>{ready=resolve;});
      flight=staticWorker(sqlitePath,dates,receivedAt,id,known,ready);
      // Release exclusive access immediately when readonly source is closed;
      // the worker thereafter touches only its private immutable copy.
      await Promise.race([backupReady,flight.then(()=>{})]);
    });
    const work=flight?await flight:captured;
    if(id!==work.id){emitted=new Set();pending=new Set();}
    id=work.id;epoch=staticEpoch;newKeys=work.newKeys;buffers=work.buffers;
    if(dates.some(d=>pending.has(id+'|'+d))){onGap('history_capture_schedule_pending_gap');return;}
   }
   obs.staticGeneration=id;buffers.push(Buffer.from(JSON.stringify(obs)));
   const thisPending=pending,thisEmitted=emitted;
   if(spool.enqueue(buffers,success=>{for(const k of newKeys){thisPending.delete(k);if(success)thisEmitted.add(k);}}))for(const k of newKeys)pending.add(k);
  }catch(e){onGap('history_capture_extract_gap '+e.message);}
 }
 return {enabled:true,prepare,complete,capture:(db,context)=>complete(prepare(db,context))};
}
module.exports={createHistoryCapture,createSpool,staticInfo,schedule,observations,dateISO,madridDate,staticWorker};
