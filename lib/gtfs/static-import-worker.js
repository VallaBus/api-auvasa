const { validateDatabase, validateReferences } = require('./external-static-validation');
process.once('message', async ({config, validate, replacements, audit, now}) => {
  let gtfs;
  try {
    gtfs = await import('gtfs');
    let report;
    if (replacements) {
      const db = gtfs.openDb(config);
      report = {errors:require('./route-replacements').applyReplacements(db,replacements,{now:new Date(now || Date.now())})};
    } else if (audit) {
      const db = gtfs.openDb(config);
      validateReferences(db);
      report = Object.fromEntries(audit.map(a=>[a.agency_key,validateDatabase(db,a.prefix,new Date(now || Date.now()))]));
    } else {
      await gtfs.importGtfs(config);
      const db = gtfs.openDb(config);
      if (db.pragma('quick_check',{simple:true}) !== 'ok') throw new Error('Integrity');
      if (validate) report = validateDatabase(db,validate.prefix,new Date(now || Date.now()));
      else {
        validateReferences(db);
        if (!db.prepare('SELECT 1 FROM stops LIMIT 1').get() || !db.prepare('SELECT 1 FROM routes LIMIT 1').get() || !db.prepare('SELECT 1 FROM trips LIMIT 1').get()) throw new Error('Empty baseline');
        report = {routeIds:db.prepare('SELECT route_id FROM routes ORDER BY route_id').all().map(r=>r.route_id)};
      }
    }
    gtfs.closeDb();
    if (process.send) process.send(report || {},()=>process.exit(0));
    else process.exit(0);
  } catch {
    try { gtfs?.closeDb(); } catch {}
    process.exit(1);
  }
});
