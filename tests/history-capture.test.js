const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createHash}=require('node:crypto');
const {createHistoryCapture,createSpool,staticInfo,schedule,observations,staticWorker}=require('../lib/gtfs/history-capture');
const {updateRealtimeWithQualityRetry}=require('../lib/gtfs/realtime-quality');
const fixed=Date.parse('2031-02-04T02:10:00Z'),start=Math.floor(fixed/1000)-10;
function db(){
 const d=new DatabaseSync(':memory:');
 d.exec(`
 CREATE TABLE routes(route_id TEXT,agency_id TEXT,route_short_name TEXT,route_long_name TEXT);
 INSERT INTO routes VALUES('u','101','3','Urban'),('LR:u','101','3','Independent'),('x','other','3','Other');
 CREATE TABLE trips(trip_id TEXT,route_id TEXT,service_id TEXT,trip_headsign TEXT);
 INSERT INTO trips VALUES('t','u','s','Dest'),('LR:t','LR:u','s','No'),('x','x','s','No');
 CREATE TABLE stops(stop_id TEXT,stop_code TEXT,stop_name TEXT);
 INSERT INTO stops VALUES('p','634','Stop'),('q','635','Next');
 CREATE TABLE stop_times(trip_id TEXT,stop_id TEXT,stop_sequence INTEGER,arrival_time TEXT);
 INSERT INTO stop_times VALUES('t','p',1,'25:10:00'),('t','q',2,'25:12:00'),('LR:t','p',1,'25:10:00'),('x','p',1,'25:10:00');
 CREATE TABLE calendar(service_id TEXT,monday INT,tuesday INT,wednesday INT,thursday INT,friday INT,saturday INT,sunday INT,start_date INT,end_date INT);
 INSERT INTO calendar VALUES('s',1,1,1,1,1,1,1,20310201,20310228);
 CREATE TABLE calendar_dates(service_id TEXT,date INT,exception_type INT);
 CREATE TABLE trip_updates(id TEXT,trip_id TEXT,route_id TEXT,created_timestamp INT,start_date TEXT);
 CREATE TABLE stop_time_updates(trip_update_id TEXT,trip_id TEXT,route_id TEXT,stop_id TEXT,stop_sequence INT,trip_start_date TEXT,arrival_timestamp INT,schedule_relationship TEXT,trip_schedule_relationship TEXT,created_timestamp INT);
 CREATE TABLE vehicle_positions(trip_id TEXT,route_id TEXT,trip_start_date TEXT,created_timestamp INT,vehicle_id TEXT,vehicle_license_plate TEXT,latitude REAL,longitude REAL,speed REAL,occupancy_status TEXT);
 INSERT INTO trip_updates VALUES('a','t','u',${start},'20310203'),('b','LR:t','LR:u',${start},'20310203'),('c','x','x',${start},'20310203'),('old','t','u',${start-1},'20310203');
 INSERT INTO stop_time_updates VALUES('a','t','u','p',1,'20310203',${start+90},'SCHEDULED',NULL,${start}),('a','t','u','q',2,'20310203',NULL,'SKIPPED',NULL,${start}),('b','LR:t','LR:u','p',1,'20310203',${start+90},NULL,NULL,${start}),('c','x','x','p',1,'20310203',${start+90},NULL,NULL,${start}),('old','t','u','p',1,'20310203',${start+90},NULL,NULL,${start-1}),('a','t','u','wrong',1,'20310203',${start+90},NULL,NULL,${start});
 INSERT INTO vehicle_positions VALUES('t','u','20310203',${start},'42','XX',0.1,0.2,10,'EMPTY');
 `);return d;
}
test('OFF is inert without DB or spool I/O',()=>{const bad={get prepare(){throw Error('DB read');}};const h=createHistoryCapture({enabled:false,spool:{enqueue(){throw Error('spool');}}});expect(h.enabled).toBe(false);expect(()=>h.capture(bad,{})).not.toThrow();});
test('direct current urban only, raw 24+ clock, exact descriptors, no invented stop data',()=>{const d=db(),i=staticInfo(d),s=schedule(d,i,'2031-02-03',fixed),o=observations(d,i,start,fixed);
 expect(s.rows.map(x=>[x.tripId,x.stopSequence,x.arrivalTime,x.tripHeadsign])).toEqual([['t',1,'25:10:00','Dest'],['t',2,'25:12:00','Dest']]);
 expect(o.rows).toHaveLength(2);expect(o.rows[0]).toMatchObject({tripId:'t',stopSequence:1,serviceDate:'2031-02-03',arrivalEpochMs:(start+90)*1000,vehicleId:'42'});
 expect(o.rows[1]).toMatchObject({arrivalEpochMs:null,scheduleRelationship:'SKIPPED'});
 d.exec("UPDATE vehicle_positions SET trip_start_date='20310204'");expect(observations(d,i,start,fixed).rows[0].vehicleId).toBeUndefined();
 d.exec("DELETE FROM stop_time_updates WHERE stop_id='p'");expect(observations(d,i,start,fixed).rows).toHaveLength(1);
 d.close();});
test('coherent generation stable on unchanged database and changes with timetable',()=>{const d=db(),i=staticInfo(d);expect(staticInfo(d).id).toBe(i.id);d.exec("UPDATE stop_times SET arrival_time='25:11:00' WHERE trip_id='t'");expect(staticInfo(d).id).not.toBe(i.id);d.close();});
test('quality retry accepts second good snapshot within same guard but does not capture partial',async()=>{
 let attempt=0,guard=false;const accepted=[];
 const result=await updateRealtimeWithQualityRetry({now:()=>fixed,wait:async()=>{},retryDelay:0,
 withImportAssessment:async task=>{guard=true;try{return await task();}finally{guard=false;}},
 importRealtime:async()=>{expect(guard).toBe(true);attempt++;},getVehiclePositions:()=>Array.from({length:5},()=>({created_timestamp:fixed/1000})),
 getTripUpdates:()=>Array.from({length:attempt===1?1:5},()=>({created_timestamp:fixed/1000})),onAccepted:x=>{expect(guard).toBe(true);accepted.push(x);}});
 expect(result.retried).toBe(true);expect(accepted).toHaveLength(1);
});
test('schedules first, previous service day explicit, retry gap, no re-read for unchanged epoch',async()=>{
 const d=db(),jobs=[],spy={enqueue(buffers,done){jobs.push({b:buffers.map(b=>JSON.parse(b)),done});return true;}},h=createHistoryCapture({enabled:true,spool:spy,onGap:()=>{}});
 const arg={staticEpoch:2,startedAt:start,receivedAt:fixed};
 await h.capture(d,arg);expect(jobs[0].b.map(b=>b.kind)).toEqual(['schedule','schedule','observations']);expect(jobs[0].b.map(b=>b.serviceDate)).toEqual(['2031-02-03','2031-02-04',undefined]);
 await h.capture(d,{...arg,startedAt:start+11,receivedAt:fixed+11000});expect(jobs).toHaveLength(1);jobs[0].done(false);await h.capture(d,{...arg,startedAt:start+22,receivedAt:fixed+22000});expect(jobs).toHaveLength(2);jobs[1].done(true);
 await h.capture(d,{...arg,startedAt:start+33,receivedAt:fixed+33000});expect(jobs[2].b.map(b=>b.kind)).toEqual(['observations']);
 d.exec("UPDATE stop_times SET arrival_time='25:11:00' WHERE trip_id='t'");await h.capture(d,{...arg,startedAt:start+44,receivedAt:fixed+44000,staticEpoch:4});expect(jobs[3].b[0].staticGeneration).not.toBe(jobs[0].b[0].staticGeneration);d.close();
});
test('atomic content digest naming, private file, limits retain ready batches',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'history-spool-'));try{
 const gaps=[],s=createSpool({directory:dir,maxBytes:10,onGap:m=>gaps.push(m)}),data=Buffer.from('123456');
 const run=buffer=>new Promise(resolve=>{expect(s.enqueue([buffer],resolve)).toBe(true);});
 expect(await run(data)).toBe(true);const name=createHash('sha256').update(data).digest('hex')+'.json';
 expect(await fs.readdir(dir)).toEqual([name]);expect((await fs.stat(path.join(dir,name))).mode&0o777).toBe(0o600);expect(await run(data)).toBe(true);
 expect(await run(Buffer.from('654321'))).toBe(false);expect(await fs.readFile(path.join(dir,name))).toEqual(data);expect(gaps.length).toBe(1);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('restart can re-emit a schedule if collector state was lost; immutable file digest remains idempotent',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'history-reboot-'));try{
 const a=Buffer.from('first payload'),b=Buffer.from('different capture time');
 const enqueue=(spool,data)=>new Promise(resolve=>expect(spool.enqueue([data],resolve)).toBe(true));
 expect(await enqueue(createSpool({directory:dir}),a)).toBe(true);
 expect(await enqueue(createSpool({directory:dir}),a)).toBe(true);
 expect((await fs.readdir(dir)).filter(n=>n.endsWith('.json'))).toHaveLength(1);
 expect(await enqueue(createSpool({directory:dir}),b)).toBe(true);
 expect((await fs.readdir(dir)).filter(n=>n.endsWith('.json'))).toHaveLength(2);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('queue backpressure and insecure spool are gaps, never delete ready',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'history-insecure-'));try{
 await fs.chmod(dir,0o755);const gaps=[],s=createSpool({directory:dir,queueLimit:1,onGap:m=>gaps.push(m)});
 const completion=new Promise(resolve=>{expect(s.enqueue([Buffer.from('x')],resolve)).toBe(true);expect(s.enqueue([Buffer.from('y')],()=>{})).toBe(false);});
 expect(await completion).toBe(false);expect(gaps).toHaveLength(2);expect(await fs.readdir(dir)).toEqual([]);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('null stop_id resolves unique exact trip/sequence; conflicting or duplicate sequence abstains',()=>{
 const d=db(),i=staticInfo(d);d.exec("UPDATE stop_time_updates SET stop_id=NULL WHERE trip_update_id='a' AND stop_sequence=2");
 expect(observations(d,i,start,fixed).rows.find(r=>r.stopSequence===2).stopId).toBe('q');
 d.exec("INSERT INTO stop_times VALUES('t','p',2,'25:12:00')");expect(observations(d,i,start,fixed).rows.some(r=>r.stopSequence===2)).toBe(false);d.close();
});
test('static generation worker reads readonly snapshot and emits serialized service dates',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'history-static-'));const d=db(),file=path.join(dir,'gtfs.sqlite');
 try{d.prepare('VACUUM INTO ?').run(file);const result=await staticWorker(file,['2031-02-03'],fixed,null,[]);
 expect(result.id).toBe(staticInfo(d).id);expect(JSON.parse(result.buffers[0]).rows[0].arrivalTime).toBe('25:10:00');
 const repeated=await staticWorker(file,['2031-02-03'],fixed,result.id,result.newKeys);expect(repeated.buffers).toHaveLength(0);
 }finally{d.close();await fs.rm(dir,{recursive:true,force:true});}
});

test('epoch changed between accepted snapshot and exclusive backup yields explicit gap, no spool',async()=>{
 const d=db(),jobs=[],gaps=[],h=createHistoryCapture({enabled:true,spool:{enqueue(...a){jobs.push(a);return true;}},isEpochCurrent:()=>false,onGap:m=>gaps.push(m)});
 const token=h.prepare(d,{staticEpoch:2,startedAt:start,receivedAt:fixed});await h.complete(token);
 expect(jobs).toHaveLength(0);expect(gaps).toEqual(['history_capture_epoch_gap']);d.close();
});
test('second-precision overlap abstains; future receipt excluded',async()=>{
 const d=db(),gaps=[],h=createHistoryCapture({enabled:true,spool:{enqueue(){return true;}},onGap:m=>gaps.push(m)});
 d.exec("UPDATE stop_time_updates SET created_timestamp="+(fixed/1000+1)+" WHERE stop_id='p'");
 const token=h.prepare(d,{staticEpoch:2,startedAt:start,receivedAt:fixed});expect(token.obs.rows.map(r=>r.stopId)).toEqual(['q']);
 expect(h.prepare(d,{staticEpoch:2,startedAt:fixed/1000,receivedAt:fixed})).toBeNull();
 expect(gaps).toEqual(['history_capture_receipt_clock_gap']);d.close();
});

test('parent/child descriptor dates exact, valid ISO/compact, malformed or conflict abstain, empty route verified',()=>{
 const d=db(),i=staticInfo(d);
 d.exec("UPDATE stop_time_updates SET trip_start_date=NULL,route_id='' WHERE trip_update_id='a' AND stop_sequence=1; UPDATE trip_updates SET route_id='' WHERE id='a'");
 let rows=observations(d,i,start,fixed).rows;expect(rows[0].serviceDate).toBe('2031-02-03');expect(rows[0].routeId).toBe('u');
 d.exec("UPDATE stop_time_updates SET trip_start_date='2031-02-03' WHERE trip_update_id='a' AND stop_sequence=1");
 expect(observations(d,i,start,fixed).rows[0].serviceDate).toBe('2031-02-03');
 d.exec("UPDATE stop_time_updates SET trip_start_date='20310204' WHERE trip_update_id='a' AND stop_sequence=1");
 expect(observations(d,i,start,fixed).rows.some(x=>x.stopSequence===1)).toBe(false);
 d.exec("UPDATE stop_time_updates SET trip_start_date='20310299' WHERE trip_update_id='a' AND stop_sequence=1");
 expect(observations(d,i,start,fixed).rows.some(x=>x.stopSequence===1)).toBe(false);
 d.exec("UPDATE stop_time_updates SET trip_start_date=NULL WHERE trip_update_id='a' AND stop_sequence=1; UPDATE trip_updates SET start_date='garbage' WHERE id='a'");
 expect(observations(d,i,start,fixed).rows).toHaveLength(0);
 d.exec("UPDATE trip_updates SET start_date='2031-02-03',route_id='other' WHERE id='a'");
 expect(observations(d,i,start,fixed).rows).toHaveLength(0);d.close();
});
