const madridDate = now => new Intl.DateTimeFormat('sv-SE', {
  timeZone:'Europe/Madrid', year:'numeric', month:'2-digit', day:'2-digit',
}).format(now);
const dayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
function parseDate(value) {
  const s = String(value);
  if (!/^\d{8}$/.test(s)) throw new Error('Invalid service date');
  const iso = s.slice(0,4)+'-'+s.slice(4,6)+'-'+s.slice(6,8);
  const d = new Date(iso+'T00:00:00Z');
  if (!Number.isFinite(+d) || d.toISOString().slice(0,10) !== iso) throw new Error('Invalid service date');
  return d;
}
function dateKey(d) { return d.toISOString().slice(0,10).replace(/-/g,''); }
function serviceDates(calendar, exceptions, today) {
  const result = new Set();
  const start = parseDate(today);
  if (calendar) {
    const first = parseDate(calendar.start_date), last = parseDate(calendar.end_date);
    if (+last - +first > 366 * 100 * 86400000) throw new Error('Service range too large');
    for (let d = new Date(Math.max(+first,+start)); d <= last; d.setUTCDate(d.getUTCDate()+1)) {
      if (Number(calendar[dayNames[d.getUTCDay()]]) === 1) result.add(dateKey(d));
    }
  }
  for (const e of exceptions) {
    const d = parseDate(e.date), key = dateKey(d);
    if (+d < +start) continue;
    if (Number(e.exception_type) === 1) result.add(key);
    else if (Number(e.exception_type) === 2) result.delete(key);
    else throw new Error('Invalid exception');
  }
  return result;
}
function validateReferences(db) {
  if (db.pragma('quick_check',{simple:true}) !== 'ok') throw new Error('SQLite integrity');
  const checks = [
    'SELECT 1 FROM routes r LEFT JOIN agency a ON a.agency_id=r.agency_id WHERE a.agency_id IS NULL LIMIT 1',
    'SELECT 1 FROM trips t LEFT JOIN routes r ON r.route_id=t.route_id WHERE r.route_id IS NULL LIMIT 1',
    'SELECT 1 FROM stop_times s LEFT JOIN trips t ON t.trip_id=s.trip_id WHERE t.trip_id IS NULL LIMIT 1',
    'SELECT 1 FROM stop_times s LEFT JOIN stops p ON p.stop_id=s.stop_id WHERE p.stop_id IS NULL LIMIT 1',
    'SELECT 1 FROM trips t WHERE NOT EXISTS (SELECT 1 FROM calendar c WHERE c.service_id=t.service_id) AND NOT EXISTS (SELECT 1 FROM calendar_dates d WHERE d.service_id=t.service_id) LIMIT 1',
  ];
  if (checks.some(sql=>db.prepare(sql).get())) throw new Error('Invalid database references');
}
function validateDatabase(db, prefix, now = new Date()) {
  if (db.pragma('quick_check', {simple:true}) !== 'ok') throw new Error('SQLite integrity');
  const routes = db.prepare('SELECT route_id,agency_id FROM routes WHERE substr(route_id,1,?)=?').all(prefix.length,prefix);
  const agencies = db.prepare('SELECT agency_id FROM agency WHERE substr(agency_id,1,?)=?').all(prefix.length,prefix);
  const owned = new Set(agencies.map(a=>String(a.agency_id)));
  if (!routes.length || !owned.size || routes.some(r=>!owned.has(String(r.agency_id)))) throw new Error('Invalid agency ownership');
  const bad = db.prepare(`SELECT 1 FROM trips t LEFT JOIN routes r ON r.route_id=t.route_id
    WHERE substr(t.trip_id,1,?)=? AND (r.route_id IS NULL OR substr(t.route_id,1,?)<>?) LIMIT 1`).get(prefix.length,prefix,prefix.length,prefix);
  const badStops = db.prepare(`SELECT 1 FROM stop_times s LEFT JOIN trips t ON t.trip_id=s.trip_id
    LEFT JOIN stops p ON p.stop_id=s.stop_id WHERE substr(s.trip_id,1,?)=? AND
    (t.trip_id IS NULL OR p.stop_id IS NULL) LIMIT 1`).get(prefix.length,prefix);
  if (bad || badStops) throw new Error('Invalid references');
  const calendars = new Map(db.prepare('SELECT * FROM calendar').all().map(c=>[c.service_id,c]));
  const exceptions = new Map();
  for (const row of db.prepare('SELECT * FROM calendar_dates').all()) {
    if (!exceptions.has(row.service_id)) exceptions.set(row.service_id,[]);
    exceptions.get(row.service_id).push(row);
  }
  const today = madridDate(now), todayKey = today.replace(/-/g,'');
  const dates = new Map();
  const trips = db.prepare(`SELECT DISTINCT t.route_id,t.service_id FROM trips t
    WHERE substr(t.route_id,1,?)=?`).all(prefix.length,prefix);
  const missingTimes = db.prepare(`SELECT 1 FROM trips t WHERE substr(t.route_id,1,?)=?
    AND NOT EXISTS (SELECT 1 FROM stop_times s WHERE s.trip_id=t.trip_id) LIMIT 1`).get(prefix.length,prefix);
  if (missingTimes) throw new Error('Trip without stop times');
  const coverage = Object.fromEntries(routes.map(r=>[r.route_id,new Set()]));
  for (const t of trips) {
    if (!calendars.has(t.service_id) && !exceptions.has(t.service_id)) throw new Error('Missing service');
    if (!dates.has(t.service_id)) dates.set(t.service_id,serviceDates(calendars.get(t.service_id),exceptions.get(t.service_id)||[],todayKey));
    for (const d of dates.get(t.service_id)) coverage[t.route_id]?.add(d);
  }
  const perRoute = Object.fromEntries(Object.entries(coverage).map(([id,set])=>{
    const sorted = [...set].sort();
    return [id,{first:sorted[0]||null,last:sorted.at(-1)||null,days:sorted.length}];
  }));
  const last = Object.values(perRoute).map(r=>r.last).filter(Boolean).sort().at(-1);
  if (!last) throw new Error('No current or future service');
  return {routeIds:routes.map(r=>r.route_id).sort(),agencyIds:[...owned].sort(),validThrough:last,perRoute};
}
function regression(previous, candidate) {
  if (!previous) return false;
  if (JSON.stringify(previous.agencyIds) !== JSON.stringify(candidate.agencyIds)) return true;
  return previous.routeIds.some(id=>!candidate.routeIds.includes(id)) ||
    previous.routeIds.some(id=>previous.perRoute[id]?.last && (!candidate.perRoute[id]?.last ||
      candidate.perRoute[id].last < previous.perRoute[id].last &&
      (+parseDate(previous.perRoute[id].last) - +parseDate(candidate.perRoute[id].last)) > 7*86400000));
}
module.exports = {madridDate,parseDate,serviceDates,validateDatabase,validateReferences,regression};
