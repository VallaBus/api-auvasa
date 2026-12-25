// Runs against a private staged database, never the active SQLite connection.
const dateKey = date => Number(date.toISOString().slice(0,10).replace(/-/g,''));
const days = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];

function serviceDays(db, routeId, start, horizon) {
  const services = db.prepare('SELECT DISTINCT service_id FROM trips WHERE route_id=?').all(routeId).map(x => x.service_id);
  if (!services.length) return 0;
  const calendars = db.prepare('SELECT * FROM calendar WHERE service_id=?');
  const exceptions = db.prepare('SELECT date,exception_type FROM calendar_dates WHERE service_id=?');
  const defs = services.map(id => ({
    calendars: calendars.all(id),
    exceptions: new Map(exceptions.all(id).map(x => [Number(x.date), Number(x.exception_type)])),
  }));
  let count = 0;
  for (let i=0;i<horizon;i++) {
    const d = new Date(start); d.setUTCDate(d.getUTCDate()+i);
    const key = dateKey(d);
    if (defs.some(({calendars,exceptions}) => {
      const explicit = exceptions.get(key);
      return explicit === 1 || (explicit !== 2 && calendars.some(c => Number(c[days[d.getUTCDay()]]) === 1 &&
        key >= Number(c.start_date) && key <= Number(c.end_date)));
    })) count++;
  }
  return count;
}

function applyReplacements(db, agencies, {now=new Date()}={}) {
  const start = new Date(new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Madrid',year:'numeric',month:'2-digit',day:'2-digit'}).format(now)+'T00:00:00Z');
  const rules = agencies.flatMap(a => (a.replacesRoutes || []).map(rule => ({
    ...rule, key:a.agency_key, destination:a.prefix+rule.destinationRouteId,
  })));
  const owners = new Map(), errors = {};
  const fail = (key, message) => { (errors[key] ??= []).push(message); };
  const lookup = db.prepare('SELECT agency_id FROM routes WHERE route_id=?');
  for (const r of rules) {
    const other = owners.get(r.sourceRouteId);
    if (other) { fail(other,'source_route_claimed_twice'); fail(r.key,'source_route_claimed_twice'); }
    owners.set(r.sourceRouteId,r.key);
    const source = lookup.get(r.sourceRouteId), dest = lookup.get(r.destination);
    if (!source || !r.sourceAgencyIds.includes(String(source.agency_id))) fail(r.key,'source_route_missing_or_wrong_agency:'+r.sourceRouteId);
    if (!dest || !String(dest.agency_id).startsWith(r.destination.slice(0, r.destination.length - r.destinationRouteId.length))) {
      fail(r.key,'destination_route_missing_or_wrong_namespace:'+r.destinationRouteId);
      continue;
    }
    const empty = db.prepare('SELECT 1 FROM trips t WHERE t.route_id=? AND NOT EXISTS (SELECT 1 FROM stop_times s WHERE s.trip_id=t.trip_id) LIMIT 1').get(r.destination);
    if (empty || serviceDays(db,r.destination,start,r.horizonDays)<r.minServiceDays)
      fail(r.key,'destination_service_coverage_insufficient:'+r.destinationRouteId);
  }
  if (Object.keys(errors).length) return errors;
  // Remove only explicitly selected route IDs and their dependent trip rows.
  // Leave shared calendars, stops, agencies and shapes unchanged; the discovery
  // layer can map historic stop identifiers, and shared stops may serve other routes.
  db.transaction(() => {
    db.exec('CREATE TEMP TABLE replaced_routes(id TEXT PRIMARY KEY); CREATE TEMP TABLE replaced_trips(id TEXT PRIMARY KEY);');
    const insert = db.prepare('INSERT INTO replaced_routes VALUES (?)');
    for (const r of rules) insert.run(r.sourceRouteId);
    db.exec('INSERT INTO replaced_trips SELECT trip_id FROM trips WHERE route_id IN (SELECT id FROM replaced_routes)');
    // GTFS has optional dependent tables (frequencies, transfers, fare rules,
    // directions, etc.). Remove rows explicitly referring to removed IDs.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    const quote = name => '"'+name.replace(/"/g,'""')+'"';
    for (const {name} of tables) {
      if (['routes','trips'].includes(name)) continue;
      const fields = db.prepare('PRAGMA table_info('+quote(name)+')').all().map(row=>row.name);
      const clauses = fields.flatMap(f => /^(?:from_|to_)?trip_id$/.test(f) ? [quote(f)+' IN (SELECT id FROM replaced_trips)'] :
        /^(?:from_|to_)?route_id$/.test(f) ? [quote(f)+' IN (SELECT id FROM replaced_routes)'] : []);
      if (clauses.length) db.exec('DELETE FROM '+quote(name)+' WHERE '+clauses.join(' OR '));
    }
    db.exec('DELETE FROM trips WHERE trip_id IN (SELECT id FROM replaced_trips); DELETE FROM routes WHERE route_id IN (SELECT id FROM replaced_routes);');
  })();
  return {};
}
module.exports={applyReplacements,serviceDays};
