const { buscylAgencies } = require('../lib/gtfs/buscyl-config');
const { realtimeConfigs } = require('../lib/gtfs/import-coordinator');
const { internalTripCandidates, publicTripId } = require('../lib/gtfs/compatibility');

test('disabled by default and isolated from existing agencies', () => {
  expect(buscylAgencies({})).toEqual([]);
  const [agency] = buscylAgencies({
    BUSCYL_GTFS_ENABLED: 'true',
    BUSCYL_GTFS_BASE_URL: 'http://producer:3102/experimental/lines/abc',
  });
  expect(agency.url).toBe('http://producer:3102/experimental/lines/abc/gtfs-static.zip');
  const configs = realtimeConfigs({agencies: [{agency_key:'AUVASA'}, agency]});
  expect(configs.general.agencies.map(a => a.agency_key)).toEqual(['AUVASA']);
  expect(configs.buscyl.agencies).toEqual([agency]);
  expect(internalTripCandidates('trip@20261223')).toContain('BC:trip@20261223');
  expect(publicTripId('BC:trip@20261223')).toBe('BC:trip@20261223');
});

test.each(['file:///tmp/feed', 'http://user:pass@host/', 'https://host/?token=x', ''])(
  'rejects invalid producer URL', url => {
    expect(() => buscylAgencies({BUSCYL_GTFS_ENABLED:'true', BUSCYL_GTFS_BASE_URL:url})).toThrow();
  }
);

test('static-only mode', () => {
  const [agency] = buscylAgencies({BUSCYL_GTFS_ENABLED:'true', BUSCYL_GTFS_BASE_URL:'https://host/', BUSCYL_GTFS_RT_ENABLED:'false'});
  expect(agency.realtimeTripUpdates).toBeUndefined();
});

test('multiple feeds have separate stable namespaces', () => {
  const feeds = buscylAgencies({BUSCYL_GTFS_ENABLED:'true', BUSCYL_GTFS_FEEDS:JSON.stringify({
    M5:'http://producer/experimental/lines/a', M28:'http://producer/experimental/lines/b'
  })});
  expect(feeds.map(f => f.prefix)).toEqual(['BC:M5:', 'BC:M28:']);
  expect(realtimeConfigs({agencies:feeds}).general.agencies).toEqual([]);
});
