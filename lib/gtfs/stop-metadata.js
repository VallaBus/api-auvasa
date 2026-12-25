// Optional stop metadata is bound to the exact accepted static archive; never infer names.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {Readable}=require('node:stream');
const StreamZip=require('node-stream-zip');
const csv=require('csv-parser');
const cache=require('./external-static-cache');
const MAX_BODY=8*1024*1024,MAX_CSV=32*1024*1024,MAX_STOPS=100000;
const SHA=/^[a-f0-9]{64}$/;
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const controls=/\p{C}/u;
function municipalityName(value){
 if(typeof value!=='string'||value.length>256||controls.test(value))return null;
 const n=value.normalize('NFC').trim();return n&&n.length<=128?n:null;
}
function rawId(value){return typeof value==='string'&&value.length>0&&value.length<=256&&!controls.test(value);}
function identity(agency,archiveDigest){return hash(JSON.stringify([1,agency.agency_key,agency.prefix,agency.stopMetadataUrl,archiveDigest]));}
function validateDocument(body,archiveDigest,ids){
 if(body?.schemaVersion!==1||body.feedSha256!==archiveDigest||!Array.isArray(body.stops)||body.stops.length>MAX_STOPS)throw Error('Invalid stop metadata document');
 const names=new Map();
 for(const row of body.stops){
   const name=municipalityName(row?.municipality);
   if(!rawId(row?.stopId)||!ids.has(row.stopId)||!name)throw Error('Invalid or unknown stop metadata');
   if(names.has(row.stopId)&&names.get(row.stopId)!==name)throw Error('Conflicting stop metadata');
   names.set(row.stopId,name);
 }
 const stops=[...names].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([stopId,municipality])=>({stopId,municipality}));
 return {schemaVersion:1,feedSha256:archiveDigest,stops};
}
async function archiveStopIds(file){
 const zip=new StreamZip.async({file,skipEntryNameValidation:false});
 try{
   const entry=await zip.entry('stops.txt');if(!entry||entry.isDirectory||entry.size>MAX_CSV)throw Error('Invalid GTFS stop catalogue');
   const data=await zip.entryData('stops.txt');if(data.length!==entry.size)throw Error('Invalid GTFS stop catalogue length');
   const ids=new Set();
   const stream=Readable.from([data]).pipe(csv({strict:true,maxRowBytes:65536,mapHeaders:({header})=>header.replace(/^\ufeff/,'')}));
   stream.once('headers',headers=>{if(headers.filter(h=>h==='stop_id').length!==1)stream.destroy(new Error('Invalid GTFS stop_id header'));});
   for await(const row of stream){
     if(!rawId(row.stop_id)||ids.has(row.stop_id)||ids.size>=MAX_STOPS)throw Error('Invalid GTFS stop identity');
     ids.add(row.stop_id);
   }
   if(!ids.size)throw Error('Empty GTFS stop catalogue');return ids;
 }finally{await zip.close();}
}
async function responseJson(response){
 if(!response.ok||!response.body?.getReader||Number(response.headers?.get('content-length'))>MAX_BODY)throw Error('Metadata unavailable');
 const reader=response.body.getReader(),chunks=[];let n=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>MAX_BODY)throw Error('Metadata too large');chunks.push(Buffer.from(value));}}
 finally{await reader.cancel().catch(()=>{});}
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
}
const filename=(dir,digest)=>path.join(dir,'stop-metadata-'+digest+'.json');
function readVerified(dir,agency,entry,ids){
 try{
   const ref=entry?.stopMetadata;
   if(!ref||ref.identity!==identity(agency,entry.digest)||!SHA.test(ref.digest)||!Number.isInteger(ref.length)||ref.length<1||ref.length>MAX_BODY)return null;
   const file=filename(dir,ref.digest),stat=fs.lstatSync(file);
   if(!stat.isFile()||stat.size!==ref.length)return null;
   const bytes=fs.readFileSync(file);if(hash(bytes)!==ref.digest)return null;
   return {ref,document:validateDocument(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)),entry.digest,ids)};
 }catch{return null;}
}
function store(dir,agency,document){
 const bytes=Buffer.from(JSON.stringify(document));if(bytes.length>MAX_BODY)throw Error('Metadata too large');
 const digest=hash(bytes),ref={identity:identity(agency,document.feedSha256),digest,length:bytes.length};
 const file=filename(dir,digest);
 let valid=false;try{valid=fs.lstatSync(file).isFile()&&fs.statSync(file).size===bytes.length&&hash(fs.readFileSync(file))===digest;}catch{}
 if(!valid)cache.atomicJson(file,document);
 return {ref,document};
}
// Any metadata failure is optional and cannot invalidate a static feed. A prior
// accepted sidecar survives failed or incomplete refreshes only for same SHA/URL.
async function selectStopMetadata({dir,agency,selected,cacheOnly,fallbackEntries=[],fetchFn=fetch}){
 if(!agency.stopMetadataUrl)return null;
 try{
   const ids=await archiveStopIds(selected.file);
   const prior=[selected,...fallbackEntries].filter(entry=>entry?.digest===selected.digest).map(entry=>readVerified(dir,agency,entry,ids)).find(Boolean)||null;
   if(cacheOnly)return prior;
   try{
     const url=new URL(agency.stopMetadataUrl);url.searchParams.set('sha256',selected.digest);
     const response=await fetchFn(url.toString(),{redirect:'error',signal:AbortSignal.timeout(10000)});
     const document=validateDocument(await responseJson(response),selected.digest,ids);
     if(!document.stops.length)return prior;
     if(prior){
       const received=new Set(document.stops.map(x=>x.stopId));
       if(prior.document.stops.some(x=>!received.has(x.stopId)))return prior;
     }
     return store(dir,agency,document);
   }catch{return prior;}
 }catch{return null;}
}
function groupMunicipality(group,lookup){
 const canonical=lookup(group.canonical.stop_id);
 const names=[canonical,...(group.entry?group.members.map(x=>lookup(x.stop_id)):[])].filter(Boolean);
 if(!names.length)return undefined;
 const comparable=n=>n.normalize('NFC').toLowerCase();
 return names.every(n=>comparable(n)===comparable(names[0]))?names[0]:undefined;
}
module.exports={selectStopMetadata,validateDocument,archiveStopIds,readVerified,groupMunicipality,municipalityName};
