const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {selectStopMetadata,validateDocument,archiveStopIds,groupMunicipality}=require('../lib/gtfs/stop-metadata');
const {externalAgencies}=require('../lib/gtfs/external-config');
const cache=require('../lib/gtfs/external-static-cache');
const zip=path.join(__dirname,'fixtures/external/feed.zip');
const digest=crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
const agency={agency_key:'External:test',prefix:'EXT:test:',stopMetadataUrl:'http://private/metadata'};
const body=(stops,sha=digest)=>({schemaVersion:1,feedSha256:sha,stops});
const res=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'content-type':'application/json'}});
test('exact ID and SHA, names NFC and bounded, no guessing or conflicting aliases',()=>{
 const ids=new Set(['a','b']);
 expect(validateDocument(body([{stopId:'a',municipality:'  Tudela de Duero  '},{stopId:'b',municipality:'Nin\u0303o'}]),digest,ids).stops).toEqual([{stopId:'a',municipality:'Tudela de Duero'},{stopId:'b',municipality:'Niño'}]);
 for(const x of [body([{stopId:'x',municipality:'Unknown'}]),body([{stopId:'a',municipality:'bad\u0000'}]),body([{stopId:'a',municipality:'bad\u200b'}]),body([{stopId:'a',municipality:'X'},{stopId:'a',municipality:'Y'}]),body([{stopId:'a',municipality:'X'.repeat(129)}]),body([], 'a'.repeat(64))])expect(()=>validateDocument(x,digest,ids)).toThrow();
 const group={canonical:{stop_id:'EXT:test:a'},entry:{},members:[{stop_id:'EXT:test:a'},{stop_id:'old'}]};
 expect(groupMunicipality(group,id=>({'EXT:test:a':'Tudela de Duero',old:'TUDELA DE DUERO'})[id])).toBe('Tudela de Duero');
 expect(groupMunicipality(group,id=>({'EXT:test:a':'Tudela de Duero',old:'Valladolid'})[id])).toBeUndefined();
 expect(groupMunicipality({canonical:{stop_id:'urban'},members:[]},()=>undefined)).toBeUndefined();
});
test('optional metadata validated against accepted GTFS ZIP, same SHA LKG preserved; other URL/cache-only no reuse',async()=>{
 const ids=[...await archiveStopIds(zip)];expect(ids.length).toBeGreaterThan(1);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'metadata-'));
 const selected={file:zip,digest};
 const document=body(ids.map((stopId,i)=>({stopId,municipality:'City '+i})));
 let mode='full';
 const fetchFn=jest.fn(async()=>mode==='full'?res(document):mode==='partial'?res(body(document.stops.slice(0,1))):mode==='bad'?res(body(document.stops,'b'.repeat(64))):res({},503));
 try{
 const first=await selectStopMetadata({dir,agency,selected,cacheOnly:false,fetchFn});
 expect(first.document.stops).toHaveLength(ids.length);expect(fetchFn.mock.calls[0][0]).toBe('http://private/metadata?sha256='+digest);expect(fetchFn.mock.calls[0][1].redirect).toBe('error');
 selected.stopMetadata=first.ref;
 const prior=await selectStopMetadata({dir,agency,selected,cacheOnly:true,fetchFn});expect(prior).toEqual(first);expect(fetchFn).toHaveBeenCalledTimes(1);
 const revisited={file:zip,digest};expect(await selectStopMetadata({dir,agency,selected:revisited,cacheOnly:true,fallbackEntries:[{...selected,digest:'b'.repeat(64)},selected],fetchFn})).toEqual(first);expect(fetchFn).toHaveBeenCalledTimes(1);
 for(const m of ['partial','bad','fail']){mode=m;expect(await selectStopMetadata({dir,agency,selected,cacheOnly:false,fetchFn})).toEqual(first);}
 expect(await selectStopMetadata({dir,agency:{...agency,stopMetadataUrl:'http://private/other'},selected,cacheOnly:true,fetchFn})).toBeNull();
 expect(await selectStopMetadata({dir,agency:{...agency,stopMetadataUrl:undefined},selected,cacheOnly:false,fetchFn})).toBeNull();expect(fetchFn).toHaveBeenCalledTimes(4);
 const name='stop-metadata-'+first.ref.digest+'.json';
 cache.prune(dir,{feeds:{fixture:{current:selected}}});expect(fs.existsSync(path.join(dir,name))).toBe(true);
 fs.writeFileSync(path.join(dir,name),'bad');expect(await selectStopMetadata({dir,agency,selected,cacheOnly:true,fetchFn})).toBeNull();
 cache.prune(dir,{feeds:{}});expect(fs.existsSync(path.join(dir,name))).toBe(false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('optional config absent or malformed never disables otherwise valid static feed or demand',()=>{
 const f={staticUrl:'http://private/zip',demandUrl:'http://private/interest'};
 expect(externalAgencies(JSON.stringify({test:{...f,stopMetadataUrl:'http://private/metadata'}}))[0]).toMatchObject({demandUrl:f.demandUrl,stopMetadataUrl:'http://private/metadata'});
 expect(externalAgencies(JSON.stringify({test:{...f,stopMetadataUrl:'file:///etc/passwd'}}),()=>{})).toHaveLength(1);
 expect(externalAgencies(JSON.stringify({test:{...f,stopMetadataUrl:'file:///etc/passwd'}}),()=>{})[0]).not.toHaveProperty('stopMetadataUrl');
});
