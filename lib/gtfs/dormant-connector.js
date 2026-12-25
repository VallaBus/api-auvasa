const fs=require('node:fs');
const path=require('node:path');
const {cacheDirectory}=require('./external-static-cache');

function hasExternalSelector(config) {
  return fs.existsSync(path.join(cacheDirectory(config),'generation.json'));
}
function isDormantConnector(config, selectorPresent, activeKeys) {
  return !selectorPresent && activeKeys.size===0 &&
    !config.agencies.some(agency=>agency.agency_key.startsWith('External:'));
}

// This is structural availability, not evidence that the upstream is fresh or
// that buses operate today. A holiday with no active service is not corruption.
function baselineDatabaseUsable(db) {
  try {
    if (db.pragma('quick_check',{simple:true})!=='ok') return false;
    const hasRows=table=>{
      try { return Boolean(db.prepare('SELECT 1 FROM '+table+' LIMIT 1').get()); }
      catch { return false; }
    };
    return ['stops','routes','trips','stop_times'].every(hasRows) &&
      (hasRows('calendar_dates') || hasRows('calendar')) &&
      !db.prepare("SELECT 1 FROM routes WHERE route_id LIKE 'EXT:%' OR agency_id LIKE 'EXT:%' LIMIT 1").get();
  } catch { return false; }
}
module.exports={hasExternalSelector,isDormantConnector,baselineDatabaseUsable};
