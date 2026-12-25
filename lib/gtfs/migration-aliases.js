// Optional, explicitly validated crosswalks. No inference from short code or GPS.
const stringId = value => typeof value === 'string' && /^[a-zA-Z0-9:_-]+$/.test(value);
const unique = (rows, key) => [...new Map(rows.map(row => [key(row), row])).values()];

function loadMigrationAliases(value = process.env.GTFS_MIGRATION_ALIASES, warn = console.warn) {
  const empty = {feedKey:null,routes:[],stops:[]};
  if (!value) return empty;
  try {
    const config = JSON.parse(value);
    if (config.version !== 1 || typeof config.feedKey !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(config.feedKey) ||
        !Array.isArray(config.routes) || !Array.isArray(config.stops)) throw Error('invalid migration crosswalk');
    const routeIds = new Set(), legacyIds = new Set(), stopIds = new Set(), stopCodes = new Set();
    for (const route of config.routes) {
      if (!stringId(route.target?.id) || !stringId(route.target?.agencyId) || !stringId(route.target?.code) ||
          routeIds.has(route.target.id) || !Array.isArray(route.legacy) || !route.legacy.length) throw Error('invalid route crosswalk');
      routeIds.add(route.target.id);
      for (const old of route.legacy) {
        const key = `${old.agencyId}|${old.id}`;
        if (!stringId(old.id) || !stringId(old.agencyId) || !stringId(old.code) || legacyIds.has(key)) throw Error('invalid legacy route');
        legacyIds.add(key);
      }
    }
    for (const group of config.stops) {
      if (!stringId(group.target?.id) || !stringId(group.target?.code) || !Array.isArray(group.members) || !group.members.length ||
          !stringId(group.displayCode) || !['hub','boarding_point'].includes(group.kind)) throw Error('invalid stop crosswalk');
      const ids = [`EXT:${config.feedKey}:${group.target.id}`, ...group.members.map(m => m.id)];
      const codes = [group.target.code,group.displayCode,...group.members.flatMap(m => m.codes || [])];
      if (group.members.some(m=>!stringId(m.id)||!Array.isArray(m.codes)||m.codes.some(code=>!stringId(code))) ||
          ids.some(id=>stopIds.has(id)) || codes.some(code=>stopCodes.has(code))) throw Error('overlapping stop crosswalk');
      for (const id of ids) stopIds.add(id);
      for (const code of codes) stopCodes.add(code);
    }
    return config;
  } catch {
    warn('GTFS_MIGRATION_ALIASES invalid; aliases disabled'); return empty;
  }
}

function createMigrationResolver(config, activeKeys) {
  const enabled = config.feedKey && activeKeys.has(`External:${config.feedKey}`);
  const prefix = `EXT:${config.feedKey}:`;
  const targetRoute = (route, entry) => route.route_id === prefix+entry.target.id &&
    route.agency_id === prefix+entry.target.agencyId && route.route_short_name === entry.target.code;
  const legacyRoute = (route, entry) => entry.legacy.some(old=>route.route_id===old.id && route.agency_id===old.agencyId);
  const routeEntry = route => enabled ? config.routes.find(entry=>targetRoute(route,entry)) : undefined;
  const routeFields = route => {
    const entry = routeEntry(route);
    return entry ? {linea:entry.legacy[0].code,codigoPublico:entry.target.code,aliasesLinea:[...new Set(entry.legacy.flatMap(old=>[old.id,old.code]))]} : {linea:route.route_short_name};
  };
  function selectRoutes(routes, requested = null) {
    const active = enabled ? config.routes.filter(entry=>routes.some(r=>targetRoute(r,entry))) : [];
    // Only collapse a legacy counterpart when the exact target is available at
    // this stop/group. An unrelated provider using the same short code survives.
    const collapsed = unique(routes.filter(r=>!active.some(entry=>legacyRoute(r,entry))),r=>r.route_id);
    if (requested == null) return collapsed;
    const input=String(requested);
    const exactIds=collapsed.filter(r=>r.route_id===input);
    if(exactIds.length)return exactIds;
    const exactCodes=collapsed.filter(r=>r.route_short_name===input);
    const legacyMatches=collapsed.filter(r=>active.some(entry=>targetRoute(r,entry)&&(entry.target.id===input||entry.legacy.some(old=>old.id===input||old.code===input))));
    // Never use a short alias to displace an unrelated direct code.
    return exactCodes.length ? exactCodes : legacyMatches;
  }
  const idsFor = entry => [prefix+entry.target.id,...entry.members.map(m=>m.id)];
  const codesFor = entry => [...new Set([entry.displayCode,entry.target.code,...entry.members.flatMap(m=>m.codes)])];
  const activeGroups = stops => enabled ? config.stops.filter(entry=>stops.some(stop=>stop.stop_id===prefix+entry.target.id&&String(stop.stop_code)===entry.target.code)) : [];
  function requestedGroups(requested, legacyIds, directStops=[]) {
    if(!enabled)return [];
    const code=String(requested), found=[];
    for(const entry of config.stops){
      const ids=idsFor(entry), codes=codesFor(entry);
      const memberIds=entry.members.map(m=>m.id);
      const explicitCode=codes.includes(code), explicitId=(ids.includes(code)||entry.target.id===code) && (!/^\d+$/.test(code)||!directStops.some(s=>!ids.includes(s.stop_id)));
      if(explicitCode||explicitId||legacyIds.some(id=>memberIds.includes(id)))found.push(entry);
    }
    return found;
  }
  function groupStops(stops) {
    const groups=activeGroups(stops), covered=new Set(), output=[];
    for(const entry of groups){
      const ids=idsFor(entry), members=unique(stops.filter(s=>ids.includes(s.stop_id)), s=>s.stop_id);
      const canonical=members.find(s=>s.stop_id===ids[0]);
      members.forEach(s=>covered.add(s.stop_id));
      output.push({entry,members,canonical});
    }
    for(const stop of unique(stops,s=>s.stop_id))if(!covered.has(stop.stop_id))output.push({entry:null,members:[stop],canonical:stop});
    return output;
  }
  const stopFields = group => group.entry ? {
    canonicalStopId:group.canonical.stop_id,codigoPublico:group.entry.target.code,
    aliasesParada:codesFor(group.entry),tipoGrupo:group.entry.kind,
    puntosSubida:group.members.map(s=>({stop_id:s.stop_id,stop_code:s.stop_code,latitud:s.stop_lat,longitud:s.stop_lon})),
  } : {};
  return {selectRoutes,routeFields,requestedGroups,idsFor,activeGroups,groupStops,stopFields};
}

module.exports={loadMigrationAliases,createMigrationResolver,unique};
