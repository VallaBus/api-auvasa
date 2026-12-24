// Each feed has a stable key and its own GTFS namespace.
function buscylAgencies(env = process.env) {
  if (env.BUSCYL_GTFS_ENABLED !== 'true') return [];
  let feeds;
  if (env.BUSCYL_GTFS_FEEDS) {
    if (env.BUSCYL_GTFS_BASE_URL) throw new Error('Configure BUSCYL_GTFS_FEEDS or BUSCYL_GTFS_BASE_URL, only one');
    try { feeds = JSON.parse(env.BUSCYL_GTFS_FEEDS); }
    catch { throw new Error('BUSCYL_GTFS_FEEDS must be a JSON object'); }
    if (!feeds || Array.isArray(feeds) || typeof feeds !== 'object' || !Object.keys(feeds).length) {
      throw new Error('BUSCYL_GTFS_FEEDS must be a non-empty JSON object');
    }
  } else {
    feeds = { default: env.BUSCYL_GTFS_BASE_URL };
  }
  return Object.entries(feeds).map(([key, url]) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error('Invalid Buscyl feed key');
    let base;
    try { base = new URL(url); }
    catch { throw new Error('Buscyl feed URL must be an absolute HTTP(S) URL'); }
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password ||
        base.search || base.hash) {
      throw new Error('Buscyl feed URL must be HTTP(S) without credentials, query or fragment');
    }
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    const endpoint = name => new URL(name, base).href;
    return {
      agency_key: key === 'default' ? 'Buscyl' : 'Buscyl:' + key,
      prefix: key === 'default' ? 'BC:' : 'BC:' + key + ':',
      url: endpoint('gtfs-static.zip'),
      ...(env.BUSCYL_GTFS_RT_ENABLED === 'false' ? {} : {
        realtimeTripUpdates: { url: endpoint('trip-updates'), timeout: 15000 },
        realtimeVehiclePositions: { url: endpoint('vehicle-positions'), timeout: 15000 },
      }),
    };
  });
}
module.exports = { buscylAgencies };
