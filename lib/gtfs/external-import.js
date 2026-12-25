const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {fork} = require('child_process');
const cache = require('./external-static-cache');
const {selectStopMetadata}=require('./stop-metadata');
const {regression,madridDate} = require('./external-static-validation');
const isExternal = a => a.agency_key.startsWith('External:');
let diagnostics = {};
let stopMunicipalities=new Map();
const getStopMunicipality=id=>stopMunicipalities.get(id);
let staticReady = false;
function setStaticReady(value) { staticReady = value; }
function isStaticReady() { return staticReady; }
function getExternalStaticDiagnostics() { return diagnostics; }
function runImporter(config, options = {}) {
  return new Promise((resolve,reject)=>{
    const child = fork(path.join(__dirname,'static-import-worker.js'),[],{stdio:['ignore','ignore','ignore','ipc']});
    const timer = setTimeout(()=>child.kill('SIGKILL'),180000);
    let report;
    child.on('message',m=>{report=m;});
    child.once('error',e=>{clearTimeout(timer);reject(e);});
    child.once('exit',code=>{clearTimeout(timer);code === 0 ? resolve(report) : reject(new Error('GTFS validation failed'));});
    child.send({config,...options});
  });
}
// Reject every claimant before incremental builds, regardless of feed order.
function conflictingClaims(agencies) {
  const owners = new Map(), conflicts = new Set();
  for (const agency of agencies) for (const rule of agency.replacesRoutes || []) {
    const owner = owners.get(rule.sourceRouteId);
    if (owner && owner !== agency.agency_key) {
      conflicts.add(owner); conflicts.add(agency.agency_key);
    } else owners.set(rule.sourceRouteId,agency.agency_key);
  }
  return conflicts;
}
function localAgency(agency, file) {
  const {url,realtimeTripUpdates,realtimeVehiclePositions,realtimeAlerts,stopPredictionsUrl,demandUrl,stopMetadataUrl,...rest} = agency;
  return {...rest,path:file};
}
// Keep the durable selector and the live database in the same exclusive swap.
function swapDatabase({gtfs,config,stagedPath,live,commit = ()=>{}}) {
  const backup = live+'.rollback-'+crypto.randomUUID();
  let backed = false, installed = false, opened = null;
  try {
    const liveDb = gtfs.openDb(config);
    gtfs.closeDb(liveDb);
    if (['-wal','-shm','-journal'].some(s=>fs.existsSync(live+s))) throw new Error('Live database has sidecars');
    if (fs.existsSync(live)) { fs.linkSync(live,backup); backed = true; cache.syncFile(path.dirname(live)); }
    fs.renameSync(stagedPath,live); installed = true;
    cache.syncFile(path.dirname(live));
    opened = gtfs.openDb(config);
    commit();
  } catch (error) {
    try {
      if (opened) gtfs.closeDb(opened);
      if (installed) {
        if (!backed) throw new Error('No previous database available');
        fs.renameSync(backup,live);
        cache.syncFile(path.dirname(live));
        backed = false;
      }
      gtfs.openDb(config);
    } catch (recoveryError) {
      const fatal = new Error('GTFS database recovery failed; staging retained',{cause:recoveryError});
      fatal.gtfsUnavailable = true;
      throw fatal;
    }
    if (backed) { try { fs.rmSync(backup,{force:true}); } catch { console.warn('Rollback cleanup failed'); } }
    throw error;
  }
  if (backed) { try { fs.rmSync(backup,{force:true}); } catch { console.warn('Rollback cleanup failed'); } }
}

async function importStaticWithExternal(config, gtfs, coordinateSwap = task=>task(),
  {cacheOnly = false, now = new Date(), onCommit = ()=>{}} = {}) {
  const external = config.agencies.filter(isExternal);
  if (!external.length && !fs.existsSync(path.join(cache.cacheDirectory(config),'generation.json'))) {
    const live = path.resolve(config.sqlitePath);
    fs.mkdirSync(path.dirname(live),{recursive:true});
    const stage = fs.mkdtempSync(path.join(path.dirname(live),'.gtfs-stage-'));
    let retain = false;
    try {
      const stagedPath = path.join(stage,'baseline.sqlite');
      await runImporter({...config,sqlitePath:stagedPath});
      cache.syncFile(stagedPath);
      await coordinateSwap(()=>{
        swapDatabase({gtfs,config,stagedPath,live});
        diagnostics = {};
        stopMunicipalities=new Map();
        onCommit([]);
      });
      return [];
    } catch (error) {
      retain = Boolean(error.gtfsUnavailable);
      throw error;
    } finally {
      if (!retain) fs.rmSync(stage,{recursive:true,force:true});
    }
  }
  const live = path.resolve(config.sqlitePath), dir = cache.cacheDirectory(config);
  fs.mkdirSync(path.dirname(live),{recursive:true});
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const old = cache.readGeneration(dir);
  const stagePrefix = '.gtfs-stage-'+crypto.createHash('sha256').update(live).digest('hex').slice(0,12)+'-';
  const stage = fs.mkdtempSync(path.join(path.dirname(live),stagePrefix));
  const baseline = config.agencies.filter(a=>!isExternal(a));
  const conflicts = conflictingClaims(external);
  const states = {}, chosen = new Map(), pending = new Map();
  let retainStage = false;
  const stamp = new Date(now).toISOString();
  const validate = async (agency, file) => {
    await cache.inspectZip(file);
    return runImporter({...config,sqlitePath:path.join(stage,crypto.randomUUID()+'.sqlite'),
      agencies:[localAgency(agency,file)],ignoreErrors:false,ignoreDuplicates:false},
      {validate:agency,now:stamp});
  };
  try {
    for (const agency of external) {
      const key = agency.agency_key, identity = cache.identity(agency);
      if (conflicts.has(key)) {
        states[key] = {staticState:'unavailable',originState:'unknown',replacementState:'inactive',
          lastError:'source_route_claimed_twice'};
        continue;
      }
      let prior;
      for (const entry of [old.feeds[key]?.current,old.feeds[key]?.previous]) {
        const file = cache.verifiedFile(dir,agency,entry);
        if (!file) continue;
        try {
          const coverage = await validate(agency,file);
          prior = {...entry,coverage,file};
          break;
        } catch { /* Try the previous accepted archive. */ }
      }
      let selected = prior, error = null, fresh = false;
      if (!cacheOnly) {
        const target = path.join(stage,crypto.randomUUID()+'.zip');
        try {
          const receipt = await cache.download(agency.url,target);
          const coverage = await validate(agency,target);
          if (regression(prior?.coverage,coverage)) throw new Error('Catalogue regression');
          const unchanged = prior?.digest === receipt.digest;
          selected = unchanged ? {...prior,checkedAt:receipt.fetchedAt} :
            {...receipt,identity,coverage,file:target,checkedAt:receipt.fetchedAt};
          fresh = true;
        } catch {
          error = 'origin_or_candidate_invalid';
        }
      }
      states[key] = {staticState:selected ? (fresh?'fresh':'cached') :
        old.feeds[key]?.current?.coverage?.validThrough < madridDate(now).replace(/-/g,'') ? 'expired' : 'unavailable',
        lastFetch:selected?.fetchedAt || null,lastOriginCheck:selected?.checkedAt || null,
        validThrough:selected?.coverage.validThrough || null,originState:cacheOnly?'unknown':fresh?'healthy':'unavailable',lastError:error,cacheAgeSeconds:selected ? Math.max(0,Math.floor((+new Date(now)-Date.parse(selected.fetchedAt))/1000)) : null,
        replacementState:selected?'active':'inactive'};
      if (selected) {
        chosen.set(key,localAgency(agency,selected.file));
        pending.set(key,{agency,selected,prior,fresh});
      }
    }
    let lastStage, baselineRouteIds;
    const build = async () => {
      if (lastStage) fs.rmSync(lastStage,{force:true});
      const stagedPath = path.join(stage,crypto.randomUUID()+'.sqlite');
      const imported = await runImporter({...config,sqlitePath:stagedPath,agencies:[...baseline,...chosen.values()]});
      if (!chosen.size) baselineRouteIds = imported.routeIds;
      else {
        const ids = new Set(imported.routeIds);
        if (baselineRouteIds.some(id=>!ids.has(id))) throw new Error('Incomplete baseline');
      }
      const feeds = [...chosen.values()].filter(a=>a.replacesRoutes?.length);
      const report = feeds.length ? await runImporter({sqlitePath:stagedPath},{replacements:feeds,now:stamp}) : {errors:{}};
      if (Object.keys(report.errors).length) { fs.rmSync(stagedPath,{force:true}); return {errors:report.errors}; }
      const audited = await runImporter({sqlitePath:stagedPath},{audit:[...chosen.values()],now:stamp});
      for (const key of chosen.keys()) {
        if (JSON.stringify(audited[key].routeIds) !== JSON.stringify(pending.get(key).selected.coverage.routeIds))
          throw new Error('Incomplete external feed');
      }
      lastStage = stagedPath;
      return {stagedPath};
    };
    let result;
    // Incremental validation isolates combined failures to the newly added feed.
    const all = new Map(chosen);
    chosen.clear();
    await build(); // Baseline must be independently usable.
    for (const agency of external) {
      const key = agency.agency_key;
      if (!all.has(key)) continue;
      chosen.set(key,all.get(key));
      try {
        result = await build();
        if (result.errors) throw new Error('Replacement rejected');
      } catch {
        chosen.delete(key);
        const item = pending.get(key);
        const priorFile = item.prior && cache.verifiedFile(dir,agency,item.prior);
        if (item.fresh && priorFile) {
          const rejected = item.selected;
          chosen.set(key,localAgency(agency,priorFile));
          item.selected = item.prior;
          try {
            result = await build();
            if (result.errors) throw new Error('Replacement rejected');
            item.fresh = false;
            states[key] = {staticState:'cached',lastFetch:item.prior.fetchedAt,
              lastOriginCheck:item.prior.checkedAt || null,validThrough:item.prior.coverage.validThrough,
              lastError:'combined_validation_failed',originState:'unavailable',replacementState:'active'};
            continue;
          } catch { item.selected = rejected; chosen.delete(key); }
        }
        pending.delete(key);
        states[key] = {...states[key],staticState:'unavailable',replacementState:'inactive',lastError:'combined_validation_failed'};
      }
    }
    result = await build();
    if (result.errors) throw new Error('Combined validation failed');
    const generation = {schema:cache.SCHEMA,id:crypto.randomUUID(),feeds:{}};
    const nextMunicipalities=new Map();
    for (const key of chosen.keys()) {
      const {agency,selected,prior} = pending.get(key);
      cache.storeArchive(dir,selected.file,selected);
      const {file,...entry} = selected;
      delete entry.stopMetadata;
      const metadata=await selectStopMetadata({dir,agency,selected,cacheOnly,fallbackEntries:[old.feeds[key]?.current,old.feeds[key]?.previous]});
      if(metadata){
        entry.stopMetadata=metadata.ref;
        for(const row of metadata.document.stops)nextMunicipalities.set(agency.prefix+row.stopId,row.municipality);
      }
      generation.feeds[key] = {current:entry,previous:prior && prior.digest !== entry.digest
        ? (({file,...rest})=>rest)(prior) : old.feeds[key]?.previous?.digest !== entry.digest && old.feeds[key]?.previous?.identity === entry.identity
          ? old.feeds[key].previous : null};
    }
    cache.syncFile(result.stagedPath);
    // The selector is committed only after the new database opens successfully.
    // On any restart the selector is replayed and validated from scratch.
    await coordinateSwap(()=>{
      swapDatabase({gtfs,config,stagedPath:result.stagedPath,live,
        commit:()=>cache.atomicJson(path.join(dir,'generation.json'),generation)});
      diagnostics = states;
      stopMunicipalities=nextMunicipalities;
      onCommit([...chosen.keys()]);
    });
    // Remove abandoned files only after a successful durable commit.
    try {
      const parent = path.dirname(live);
      for (const name of fs.readdirSync(parent)) {
        if ((name !== path.basename(stage) && name.startsWith(stagePrefix) && /^[a-zA-Z0-9]{6}$/.test(name.slice(stagePrefix.length))) ||
            (name.startsWith(path.basename(live)+'.rollback-') &&
             /^[a-f0-9-]{36}$/.test(name.slice((path.basename(live)+'.rollback-').length)))) {
          fs.rmSync(path.join(parent,name),{recursive:true,force:true});
        }
      }
    } catch { console.warn('Staging cleanup failed'); }
    try { cache.prune(dir,generation); } catch { console.warn('External static cache pruning failed'); }
    return [...chosen.keys()];
  } catch (error) {
    retainStage = Boolean(error.gtfsUnavailable);
    throw error;
  } finally {
    if (!retainStage) fs.rmSync(stage,{recursive:true,force:true});
    try { cache.prune(dir,cache.readGeneration(dir)); } catch { /* Retry on next import. */ }
  }
}
module.exports = {importStaticWithExternal,conflictingClaims,isExternal,getExternalStaticDiagnostics,setStaticReady,isStaticReady,getStopMunicipality};
