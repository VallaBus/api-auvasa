const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const file = path.resolve(__dirname, '../lib/gtfs/index.js');
const compiled = new Module(file, module);
compiled.filename = file;
compiled.paths = Module._nodeModulePaths(path.dirname(file));
compiled._compile(fs.readFileSync(file, 'utf8') +
  '\nmodule.exports.testing = { set: x => { gtfs = x; }, getActiveServiceIds, coordinateImport };', file);
const api = compiled.exports;

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  return {
    getCalendarDates: jest.fn(() => [
      {service_id:'holiday', date:20261225, exception_type:1},
      {service_id:'next', date:20261226, exception_type:1},
    ]),
    getCalendars: jest.fn(() => []),
    getTrips: jest.fn(() => []),
    getRoutes: jest.fn(query => query ? [{route_id:'19',route_short_name:'19'}, {route_id:'C1',route_short_name:'C1'}] : []),
    getStops: jest.fn(() => [{stop_id:'LR:1', stop_code:'alias', stop_name:'Plaza', stop_lat:1, stop_lon:2}]),
    getServiceAlerts: jest.fn(() => []),
  };
}

const nativeGlobal = require('node:vm').runInThisContext('globalThis');
const NativeDate = nativeGlobal.Date;
let clock;
beforeEach(async () => {
  clock = NativeDate.parse('2026-12-25T13:30:00+01:00');
  nativeGlobal.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  };
  await api.testing.coordinateImport(() => {});
});
afterEach(() => { nativeGlobal.Date = NativeDate; });

test('coalesces dates independently and respects Madrid midnight', async () => {
  const db = fixture();
  api.testing.set(db);
  const results = await Promise.all(Array.from({length:9}, () => api.testing.getActiveServiceIds()));
  expect(results[0]).toEqual(new Set(['holiday']));
  expect(db.getCalendarDates).toHaveBeenCalledTimes(1);
  expect(db.getTrips).toHaveBeenCalledTimes(1);
  await expect(api.testing.getActiveServiceIds('20261226')).resolves.toEqual(new Set(['next']));
  clock = NativeDate.parse('2026-12-25T23:01:00Z');
  await expect(api.testing.getActiveServiceIds()).resolves.toEqual(new Set(['next']));
  expect(db.getCalendarDates).toHaveBeenCalledTimes(2);
});

test('calendar errors recover and a failed swap cannot publish an old flight', async () => {
  const db = fixture();
  api.testing.set(db);
  db.getCalendarDates.mockImplementationOnce(() => { throw Error('calendar failed'); });
  await expect(api.testing.getActiveServiceIds()).rejects.toThrow('calendar failed');
  const pending = deferred();
  db.getCalendarDates.mockImplementationOnce(() => pending.promise);
  const old = api.testing.getActiveServiceIds();
  await Promise.resolve();
  await expect(api.testing.coordinateImport(() => { throw Error('swap failed'); })).rejects.toThrow('swap failed');
  pending.resolve([{service_id:'old',date:20261225,exception_type:1}]);
  await expect(old).resolves.toEqual(new Set(['holiday']));
  await expect(api.testing.getActiveServiceIds()).resolves.toEqual(new Set(['holiday']));
  expect(db.getCalendarDates).toHaveBeenCalledTimes(3);
});

test('catalogue is shared internally and copied for each caller', async () => {
  const db = fixture();
  api.testing.set(db);
  const catalogues = await Promise.all(Array.from({length:5}, () => api.gtfsGetStops()));
  expect(db.getStops).toHaveBeenCalledTimes(1);
  expect(db.getRoutes).toHaveBeenCalledTimes(1);
  expect(catalogues[0][0].parada.numero).toBe('LR:1');
  catalogues[0][0].lineas.ordinarias.push('changed');
  catalogues[0][0].parada.nombre = 'changed';
  expect(catalogues[1][0].parada.nombre).toBe('Plaza');
  expect((await api.gtfsGetStops())[0].lineas.ordinarias).toEqual(['19','C1']);
  db.getRoutes.mockImplementationOnce(() => { throw Error('partial'); });
  await api.testing.coordinateImport(() => {});
  await expect(api.gtfsGetStops()).rejects.toThrow('partial');
  await expect(api.gtfsGetStops()).resolves.toHaveLength(1);
});

test('empty alerts skip the catalogue while failures follow the legacy path', async () => {
  const db = fixture();
  api.testing.set(db);
  await expect(api.suspendedStops()).resolves.toEqual([]);
  expect(db.getRoutes).toHaveBeenCalledTimes(1);
  expect(db.getStops).toHaveBeenCalledTimes(1);
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    db.getServiceAlerts.mockImplementationOnce(() => { throw Error('alerts failed'); });
    await expect(api.suspendedStops()).resolves.toEqual([]);
    expect(db.getRoutes).toHaveBeenCalledTimes(2);
    expect(db.getStops).toHaveBeenCalledTimes(2);
  } finally { error.mockRestore(); }
});

test('suppression preserves first matching name, order and deduplication', async () => {
  const db = fixture();
  db.getServiceAlerts.mockReturnValue([
    {id:'a',description_text:'Paradas suprimidas: Plaza, desconocida, Plaza'},
    {id:'b',description_text:'Parada suprimida: Plaza'},
  ]);
  api.testing.set(db);
  await expect(api.suspendedStops()).resolves.toEqual([{nombre:'Plaza',numero:'LR:1'}]);
  await expect(api.suspendedStops()).resolves.toEqual([{nombre:'Plaza',numero:'LR:1'}]);
  expect(db.getServiceAlerts).toHaveBeenCalledTimes(2);
});

test('calendar_dates parent fallback and explicit removal retain legacy rules', async () => {
  const db = fixture();
  db.getCalendarDates.mockReturnValue([
    {service_id:'P',date:20261225,exception_type:1},
    {service_id:'removed',date:20261225,exception_type:2},
  ]);
  db.getCalendars.mockReturnValue([
    {service_id:'P_variant',start_date:20260101,end_date:20261231,friday:0},
    {service_id:'removed',start_date:20260101,end_date:20261231,friday:1},
  ]);
  db.getTrips.mockReturnValue([{route_id:'R',service_id:'P_variant'}, {route_id:'R',service_id:'removed'}]);
  db.getRoutes.mockReturnValue([{route_id:'R',agency_id:'101'}]);
  api.testing.set(db);
  await expect(api.testing.getActiveServiceIds()).resolves.toEqual(new Set(['P','P_variant']));
});

test('catalogue crossing a successful swap retries with the new generation', async () => {
  const db = fixture();
  const pending = deferred();
  db.getStops.mockImplementationOnce(() => pending.promise);
  api.testing.set(db);
  const old = api.gtfsGetStops();
  await Promise.resolve();
  await api.testing.coordinateImport(() => {});
  pending.resolve([{stop_id:'old',stop_name:'Old'}]);
  await expect(old).resolves.toEqual([expect.objectContaining({
    parada: expect.objectContaining({nombre:'Plaza'}),
  })]);
  expect(db.getStops).toHaveBeenCalledTimes(2);
});

test('a calendar flight started before a swap cannot repopulate its cache', async () => {
  const db = fixture();
  const pending = deferred();
  db.getCalendarDates.mockImplementationOnce(() => pending.promise);
  api.testing.set(db);
  const old = api.testing.getActiveServiceIds();
  await Promise.resolve();
  await api.testing.coordinateImport(() => {});
  pending.resolve([{service_id:'old',date:20261225,exception_type:1}]);
  await expect(old).resolves.toEqual(new Set(['holiday']));
  await expect(api.testing.getActiveServiceIds()).resolves.toEqual(new Set(['holiday']));
  expect(db.getCalendarDates).toHaveBeenCalledTimes(2);
});

test('unrecoverable database failure closes reads until a successful swap', async () => {
  api.testing.set(fixture());
  const fatal = Object.assign(Error('recovery failed'), {gtfsUnavailable:true});
  try {
    await expect(api.testing.coordinateImport(() => { throw fatal; })).rejects.toThrow('recovery failed');
    await expect(api.gtfsGetStops()).rejects.toThrow('unavailable');
    await expect(api.gtfsGetStop(999)).rejects.toThrow('unavailable');
    await expect(api.fetchStopsForTrip('trip')).rejects.toThrow('unavailable');
    await api.testing.coordinateImport(() => {});
    await expect(api.gtfsGetStops()).resolves.toHaveLength(1);
  } finally { await api.testing.coordinateImport(() => {}); }
});
