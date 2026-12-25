const fs=require('fs');
const Module=require('module');
const path=require('path');
const {loadMigrationAliases,createMigrationResolver}=require('../lib/gtfs/migration-aliases');
const config={version:1,feedKey:'buscyl',routes:[{target:{id:'line-v057',agencyId:'V057',code:'M13'},legacy:[{id:'L02',agencyId:'ECSA',code:'L02'}]}],stops:[
  {kind:'hub',displayCode:'VA:1',target:{id:'terminal',code:'470001'},members:[{id:'VA:1',codes:['VA:1']},{id:'LR:1',codes:['LR:1']}]},
  {kind:'boarding_point',displayCode:'651',target:{id:'street',code:'471134'},members:[{id:'75',codes:['651']}]},
]};
const active=new Set(['External:buscyl']);
const legacy={route_id:'L02',agency_id:'ECSA',route_short_name:'L02'};
const target={route_id:'EXT:buscyl:line-v057',agency_id:'EXT:buscyl:V057',route_short_name:'M13'};
const other={route_id:'EXT:buscyl:line-v159',agency_id:'EXT:buscyl:V159',route_short_name:'M13'};
const urban={route_id:'urban-13',agency_id:'101',route_short_name:'M13'};
const stop=(stop_id,stop_code)=>({stop_id,stop_code,stop_name:stop_code,stop_lat:41.7,stop_lon:-4.6});
const terminal=stop('EXT:buscyl:terminal','470001'),street=stop('EXT:buscyl:street','471134'),va=stop('VA:1','VA:1'),lr=stop('LR:1','VA:1'),oldStreet=stop('75','651'),otherStreet=stop('103','649');

test('route aliases require active exact target and preserve providers/IDs',()=>{
  const resolver=createMigrationResolver(loadMigrationAliases(JSON.stringify(config)),active);
  expect(resolver.selectRoutes([target,legacy,other,urban])).toEqual([target,other,urban]);
  expect(resolver.selectRoutes([target,legacy,other,urban],'L02')).toEqual([target]);
  expect(resolver.selectRoutes([target,legacy,other,urban],'M13')).toEqual([target,other,urban]);
  expect(resolver.selectRoutes([target,other],target.route_id)).toEqual([target]);
  expect(resolver.selectRoutes([legacy,other],'L02')).toEqual([legacy]);
  expect(createMigrationResolver(config,new Set()).selectRoutes([legacy],'L02')).toEqual([legacy]);
  expect(resolver.routeFields(target)).toMatchObject({linea:'L02',codigoPublico:'M13'});
  expect(resolver.routeFields(other)).toEqual({linea:'M13'});
  expect(loadMigrationAliases('{',()=>{}).routes).toEqual([]);
});

function loadWithGtfs(mock,enabled,configured=true){
  const filename=path.resolve(__dirname,'../lib/gtfs/index.js');
  const compiled=new Module(filename,module);compiled.filename=filename;compiled.paths=Module._nodeModulePaths(path.dirname(filename));
  const source=fs.readFileSync(filename,'utf8').replace("const gtfsConfig = require('./config');",
    `const gtfsConfig = {...require('./config'),agencies:[...require('./config').agencies${configured?",{agency_key:'External:buscyl',prefix:'EXT:buscyl:'}":""}]};`)
    .replace('const migrationAliases = loadMigrationAliases();',`const migrationAliases = loadMigrationAliases(${JSON.stringify(JSON.stringify(config))});`);
  compiled._compile(`${source}\nmodule.exports.__inject = (value,keys)=>{gtfs=value; activeExternalKeys=keys;};`,filename);
  compiled.exports.__inject(mock,enabled?active:new Set());return compiled.exports;
}
function db(enabled){
  const rows=enabled?[va,lr,oldStreet,otherStreet,terminal,street]:[va,lr,oldStreet,otherStreet];
  const allRoutes=enabled?[legacy,target,other]:[legacy];
  const trip={trip_id:'EXT:buscyl:trip@20261224',route_id:target.route_id,service_id:'s',trip_headsign:'Destino'};
  const oldTrip={...trip,trip_id:'old-trip',route_id:legacy.route_id};
  const allTrips=enabled?[trip,oldTrip]:[oldTrip];
  const filter=(rows,q)=>rows.filter(row=>Object.entries(q||{}).every(([key,v])=>Array.isArray(v)?v.includes(row[key]):row[key]===v));
  return {getStops:jest.fn(q=>filter(rows,q)),getRoutes:jest.fn(q=>q?.stop_id?allRoutes:filter(allRoutes,q)),
    getTrips:jest.fn(q=>filter(allTrips,q)),getStoptimes:jest.fn(q=>allTrips.map(t=>({trip_id:t.trip_id,stop_id:q.stop_id,stop_sequence:1,arrival_time:'12:00:00'}))),
    getCalendarDates:jest.fn(()=>[{date:20261224,exception_type:1,service_id:'s'}]),getCalendars:jest.fn(()=>[])};
}
test('union of live hub members, separate street stop, legacy fallback and unique canonical schedules',async()=>{
  const mock=db(true),api=loadWithGtfs(mock,true);
  for(const key of ['VA:1','LR:1','470001',terminal.stop_id]){
    const found=await api.getStopsForPublicCode(key);expect(new Set(found.map(s=>s.stop_id))).toEqual(new Set(['VA:1','LR:1',terminal.stop_id]));
  }
  expect((await api.getStopsForPublicCode('651')).map(s=>s.stop_id).sort()).toEqual(['75',street.stop_id].sort());
  expect((await api.getStopsForPublicCode('649')).map(s=>s.stop_id)).toEqual(['103']);
  const result=await api.gtfsGetStop('VA:1','L02','20261224');
  expect(result.parada).toHaveLength(1);expect(result.parada[0]).toMatchObject({numeroParada:'VA:1',canonicalStopId:terminal.stop_id,codigoPublico:'470001'});
  expect(result.parada[0].puntosSubida).toHaveLength(3);
  expect(result.lineas).toHaveLength(1);expect(result.lineas[0]).toMatchObject({linea:'L02',lineaId:target.route_id,codigoPublico:'M13',operador:target.agency_id});
  expect(result.lineas[0].horarios).toHaveLength(1);expect(result.lineas[0].horarios[0].trip_id).toBe('EXT:buscyl:trip@20261224');
  const discovery=await api.gtfsGetStops();expect(discovery.map(s=>s.parada.numero).sort()).toEqual(['649','651','VA:1'].sort());
  const fallback=loadWithGtfs(db(false),false);
  expect((await fallback.getStopsForPublicCode('VA:1')).map(s=>s.stop_id).sort()).toEqual(['LR:1','VA:1']);
  expect((await fallback.gtfsGetStop('VA:1','L02','20261224')).lineas[0].lineaId).toBe('L02');
});


test('historical stop rows are hidden but old codes reach active target; absent target falls back',async()=>{
  const historical=db(true), original=historical.getRoutes;
  historical.getRoutes=jest.fn(q=>q?.stop_id&&['VA:1','LR:1','75'].includes(q.stop_id)?[]:original(q));
  const api=loadWithGtfs(historical,true);
  expect((await api.getStopsForPublicCode('VA:1')).map(s=>s.stop_id)).toEqual([terminal.stop_id]);
  const discovery=await api.gtfsGetStops();expect(discovery).toHaveLength(3);
  expect(discovery.find(s=>s.parada.numero==='VA:1').parada.puntosSubida).toHaveLength(1);
  const stale=db(false); // key active in config but missing exact destination row
  const absent=loadWithGtfs(stale,true);
  expect((await absent.getStopsForPublicCode('VA:1')).map(s=>s.stop_id).sort()).toEqual(['LR:1','VA:1']);
});


test('orphan realtime vehicle positions never revive a retired trip ID',async()=>{
  const mock=db(true),api=loadWithGtfs(mock,true);
  mock.getVehiclePositions=jest.fn(()=>[{trip_id:'retired-trip',latitude:41.7,longitude:-4.6}]);
  expect(await api.gtfsGetBusPosition('retired-trip')).toMatchObject({error:expect.any(String)});
  expect(mock.getVehiclePositions).not.toHaveBeenCalled();
  mock.getVehiclePositions.mockReturnValue([{trip_id:'EXT:buscyl:trip@20261224',latitude:41.7,longitude:-4.6}]);
  expect(await api.gtfsGetBusPosition('EXT:buscyl:trip@20261224')).toMatchObject([{tripId:'EXT:buscyl:trip@20261224'}]);
});

test('dormant connector retains old legacy stop mapping and discovery DTO',async()=>{
 const api=loadWithGtfs(db(false),false,false);
 expect((await api.getStopsForPublicCode('VA:1')).map(s=>s.stop_id)).toEqual(['LR:1']);
 const catalogue=await api.gtfsGetStops();
 expect(catalogue.every(row=>!Object.hasOwn(row.lineas,'detalle'))).toBe(true);
 expect((await api.gtfsGetStop('VA:1','L02','20261224')).lineas[0]).not.toHaveProperty('operador');
});
