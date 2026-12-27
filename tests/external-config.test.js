const { externalAgencies } = require('../lib/gtfs/external-config');
const { realtimeConfigs } = require('../lib/gtfs/import-coordinator');
const { internalTripCandidates, publicTripId } = require('../lib/gtfs/compatibility');

test('empty configuration leaves existing sources alone', () => {
  expect(externalAgencies('')).toEqual([]);
  expect(externalAgencies(undefined, () => {})).toEqual([]);
});

test('generic feeds have stable namespaces and optional realtime URLs', () => {
  const feeds = externalAgencies(JSON.stringify({
    north:{staticUrl:'https://example.org/a.zip',tripUpdatesUrl:'https://example.org/a.pb'},
    south:{staticUrl:'http://example.org/b.zip'}
  }));
  expect(feeds.map(f => f.prefix)).toEqual(['EXT:north:', 'EXT:south:']);
  expect(feeds[1].realtimeTripUpdates).toBeUndefined();
  const configs = realtimeConfigs({agencies:[{agency_key:'AUVASA'}, ...feeds]});
  expect(configs.general.agencies.map(a => a.agency_key)).toEqual(['AUVASA']);
  expect(configs.external.agencies).toEqual([feeds[0]]);
  expect(internalTripCandidates('trip@date',['LR:','EXT:north:'])).toContain('EXT:north:trip@date');
  expect(publicTripId('LR:trip@date')).toBe('LR:trip@date');
});

test('invalid configuration and invalid entries are skipped independently', () => {
  const warn = jest.fn();
  expect(externalAgencies('{', warn)).toEqual([]);
  const feeds = externalAgencies(JSON.stringify({
    bad:{staticUrl:'file:///tmp/feed'}, good:{staticUrl:'https://example.org/feed.zip'},
    broken:{staticUrl:'https://example.org/feed.zip',alertsUrl:'ftp://example.org/a'}
  }), warn);
  expect(feeds.map(f => f.agency_key)).toEqual(['External:good']);
  expect(warn).toHaveBeenCalled();
});

test('route replacements require exact source, namespace-safe IDs and explicit service coverage', () => {
  const valid = {sourceRouteId:'LR:old',sourceAgencyIds:['LR:operator'],destinationRouteId:'new',horizonDays:30,minServiceDays:10};
  const feed = replacesRoutes => ({staticUrl:'http://example.org/feed.zip',replacesRoutes});
  const result = externalAgencies(JSON.stringify({
    valid:feed([valid]),
    unsafe:feed([{...valid,sourceRouteId:'EXT:elsewhere:old'}]),
    weak:feed([{...valid,minServiceDays:0}]),
    duplicate:feed([valid,valid]),
    plain:{staticUrl:'http://example.org/other.zip'},
  }), () => {});
  expect(result.map(a=>a.agency_key)).toEqual(['External:valid','External:plain']);
  expect(result[0].replacesRoutes).toEqual([valid]);
});

test('standard elapsed GTFS time is generic explicit opt-in, legacy defaults stay unchanged',()=>{
  const warn=jest.fn();const staticUrl='https://example.org/feed.zip';
  const feeds=externalAgencies(JSON.stringify({standard:{staticUrl,scheduleTimeBasis:'gtfs'},legacy:{staticUrl},explicitLegacy:{staticUrl,scheduleTimeBasis:'legacy-wall-clock'},invalid:{staticUrl,scheduleTimeBasis:'bad'}}),warn);
  expect(feeds.map(a=>a.scheduleTimeBasis)).toEqual(['gtfs',undefined,undefined,undefined]);
  expect(warn).toHaveBeenCalled();
});
