// Replacement IDs are exact imported route/agency IDs, never public route names.
function replacementRules(value) {
  if (value === undefined) return [];
  const id = v => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f]/.test(v);
  if (!Array.isArray(value) || !value.length || value.length > 100) return null;
  const seen = new Set();
  for (const rule of value) {
    if (!rule || typeof rule !== 'object' || !id(rule.sourceRouteId) ||
        rule.sourceRouteId.startsWith('EXT:') || seen.has(rule.sourceRouteId) ||
        !Array.isArray(rule.sourceAgencyIds) || !rule.sourceAgencyIds.length ||
        !rule.sourceAgencyIds.every(v => id(v) && !v.startsWith('EXT:')) ||
        !id(rule.destinationRouteId) || !Number.isInteger(rule.horizonDays) ||
        rule.horizonDays < 1 || rule.horizonDays > 62 ||
        !Number.isInteger(rule.minServiceDays) || rule.minServiceDays < 1 ||
        rule.minServiceDays > rule.horizonDays) return null;
    seen.add(rule.sourceRouteId);
  }
  return value;
}
// Feed keys form stable namespaces. Invalid optional entries are skipped independently.
function externalAgencies(value = process.env.EXTERNAL_GTFS_FEEDS, warn = console.warn) {
  if (!value || !value.trim()) return [];
  let feeds;
  try { feeds = JSON.parse(value); } catch {
    warn('EXTERNAL_GTFS_FEEDS is invalid JSON; external feeds skipped');
    return [];
  }
  if (!feeds || typeof feeds !== 'object' || Array.isArray(feeds)) {
    warn('EXTERNAL_GTFS_FEEDS must be an object; external feeds skipped');
    return [];
  }
  const validUrl = value => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
    } catch { return false; }
  };
  return Object.entries(feeds).flatMap(([key, feed]) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(key) || !feed || typeof feed !== 'object' ||
        Array.isArray(feed) || !validUrl(feed.staticUrl) ||
        ['tripUpdatesUrl','vehiclePositionsUrl','alertsUrl','stopPredictionsUrl','demandUrl'].some(k => feed[k] != null && !validUrl(feed[k])) ||
        (feed.demandUrl && ['tripUpdatesUrl','vehiclePositionsUrl','alertsUrl','stopPredictionsUrl'].some(k=>feed[k]))) {
      warn('Invalid external GTFS feed configuration; entry skipped');
      return [];
    }
    const rt = (url, timeout) => url ? {url, timeout} : undefined;
    const metadataUrl=feed.stopMetadataUrl&&validUrl(feed.stopMetadataUrl)?feed.stopMetadataUrl:null;
    if(feed.stopMetadataUrl!=null&&!metadataUrl)warn('Invalid optional GTFS stop metadata URL; static feed retained');
    if (feed.demandShapePositions!==undefined&&typeof feed.demandShapePositions!=='boolean')warn('Invalid optional scoped GPS flag; scoped GPS disabled');
    if (feed.demandLookback!==undefined&&typeof feed.demandLookback!=='boolean')warn('Invalid optional demand lookback flag; lookback disabled');
    if (feed.scheduleTimeBasis!==undefined&&!['gtfs','legacy-wall-clock'].includes(feed.scheduleTimeBasis))warn('Invalid optional schedule time basis; legacy clock retained');
    const validLookbackBudget=feed.demandLookbackBudget===undefined||['daily','rate'].includes(feed.demandLookbackBudget);
    if(!validLookbackBudget)warn('Invalid optional demand lookback budget mode; lookback disabled');
    const replacesRoutes = replacementRules(feed.replacesRoutes);
    if (!replacesRoutes) {
      warn('Invalid external GTFS route replacement configuration; entry skipped');
      return [];
    }
    return [{
      ...(replacesRoutes.length ? {replacesRoutes} : {}),
      agency_key: 'External:' + key,
      prefix: 'EXT:' + key + ':',
      url: feed.staticUrl,
      ...(feed.scheduleTimeBasis==='gtfs'?{scheduleTimeBasis:'gtfs'}:{}),
      realtimeTripUpdates: rt(feed.tripUpdatesUrl, 15000),
      realtimeVehiclePositions: rt(feed.vehiclePositionsUrl, 15000),
      realtimeAlerts: rt(feed.alertsUrl, 10000),
      ...(feed.stopPredictionsUrl ? {stopPredictionsUrl:feed.stopPredictionsUrl} : {}),
      ...(feed.demandUrl ? {demandUrl:feed.demandUrl} : {}),
      ...(feed.demandUrl&&feed.demandShapePositions===true?{demandShapePositions:true}:{}),
      ...(feed.demandUrl&&feed.demandLookback===true&&validLookbackBudget ? {demandLookback:true,...(feed.demandLookbackBudget==='rate'?{demandLookbackBudget:'rate'}:{})} : {}),
      ...(metadataUrl ? {stopMetadataUrl:metadataUrl} : {}),
    }];
  });
}
module.exports = { externalAgencies };
