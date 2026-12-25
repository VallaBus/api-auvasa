// Small deterministic, uncompressed ZIP writer for offline fixtures.
const fs=require('fs'), path=require('path');
const root=process.argv[2]; fs.mkdirSync(root,{recursive:true});
function crc32(buf) {
 let c=0xffffffff;
 for(const byte of buf) {c^=byte;for(let i=0;i<8;i++) c=(c>>>1)^((c&1)?0xedb88320:0);}
 return (c^0xffffffff)>>>0;
}
function zip(files) {
 const local=[], central=[]; let offset=0;
 for(const [name,value] of Object.entries(files)) {
   const n=Buffer.from(name), b=Buffer.from(value), crc=crc32(b);
   const h=Buffer.alloc(30);h.writeUInt32LE(0x04034b50,0);h.writeUInt16LE(20,4);
   h.writeUInt32LE(crc,14);h.writeUInt32LE(b.length,18);h.writeUInt32LE(b.length,22);h.writeUInt16LE(n.length,26);
   const c=Buffer.alloc(46);c.writeUInt32LE(0x02014b50,0);c.writeUInt16LE(20,4);c.writeUInt16LE(20,6);
   c.writeUInt32LE(crc,16);c.writeUInt32LE(b.length,20);c.writeUInt32LE(b.length,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);
   local.push(h,n,b);central.push(c,n);offset+=h.length+n.length+b.length;
 }
 const cd=Buffer.concat(central), end=Buffer.alloc(22), count=Object.keys(files).length;
 end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(count,8);end.writeUInt16LE(count,10);
 end.writeUInt32LE(cd.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...local,cd,end]);
}
function write(name,ids,agency,{end='20270131',invalid=false,sparse=false}={}) {
 const files={
  'agency.txt':`agency_id,agency_name,agency_url,agency_timezone\n${agency},Test,http://example.invalid,Europe/Madrid\n`,
  'routes.txt':'route_id,agency_id,route_short_name,route_long_name,route_type,route_color\n'+ids.map(r=>`${r},${agency},${r},Route ${r},3,123456\n`).join(''),
  'stops.txt':'stop_id,stop_name,stop_lat,stop_lon\nS,Stop,41.6,-4.7\n',
  'trips.txt':'route_id,service_id,trip_id\n'+ids.map(r=>`${r},${sparse&&r==='Aprime'?'sparse':agency+'svc'},${r}trip\n`).join(''),
  'stop_times.txt':'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'+ids.map(r=>`${r}trip,08:00:00,08:00:00,${invalid?'missing':'S'},1\n`).join(''),
  'calendar.txt':`service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${agency}svc,1,1,1,1,1,1,1,20260101,${end}\n`+(sparse?`sparse,1,1,1,1,1,1,1,${end},${end}\n`:''),
 };
 const folder=path.join(root,name);fs.mkdirSync(folder,{recursive:true});
 for(const [file,data] of Object.entries(files)) fs.writeFileSync(path.join(folder,file),data);
 fs.writeFileSync(folder+'.zip',zip(files));
}
write('baseline',['A','B'],'base');write('feed',['Aprime','C'],'producer');
write('second',['D'],'other');write('bad',['Aprime','C'],'producer',{invalid:true});
write('short',['Aprime'],'producer');write('new',['Aprime','C'],'producer',{end:'20270228'});
write('renamed',['Aprime','C'],'different');write('superset',['Aprime','C','E'],'producer',{sparse:true});
fs.writeFileSync(path.join(root,'empty.zip'),zip({}));
