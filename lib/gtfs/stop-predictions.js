const {validShapeId,safeDestination}=require('./prediction-destination');
const DEFAULT_MAX_AGE_SECONDS = 90;
const idPattern = /^[a-zA-Z0-9:_-]{1,256}$/;
const dateValue = value => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

// Optional non-GTFS JSON adapter, cached and namespaced per external feed.
// A source prediction identity is not proven to be a GTFS trip_id.
function createStopPredictionsManager({fetchFn = fetch, now = Date.now, maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS, cacheMs = 10000} = {}) {
  const cache = new Map();
  const pending = new Map();
  const epochs = new Map();
  function invalidate(key) {
    epochs.set(key,(epochs.get(key)||0)+1);
    cache.delete(key);
    pending.delete(key);
  }
  async function get(feed) {
    const cached = cache.get(feed.agency_key);
    const at = now();
    if (cached && at >= cached.checkedAt && at - cached.checkedAt < cacheMs) {
      if (!cached.value) return null;
      const elapsedSeconds = Math.max(0, Math.ceil((at - cached.checkedAt) / 1000));
      return {...cached.value, predictions:cached.value.predictions.flatMap(row => {
        const ageSeconds=Math.max(row.ageSeconds+elapsedSeconds,Math.ceil((at-Date.parse(row.receivedAt))/1000));
        return ageSeconds<=maxAgeSeconds && Date.parse(row.arrivalTime)>=at ? [{...row,ageSeconds}] : [];
      })};
    }
    if (pending.has(feed.agency_key)) return pending.get(feed.agency_key);
    const epoch = epochs.get(feed.agency_key) || 0;
    const currentEpoch = () => (epochs.get(feed.agency_key) || 0) === epoch;
    const request = (async () => {
      try {
        const response = await Promise.resolve().then(()=>fetchFn(feed.stopPredictionsUrl, {signal:AbortSignal.timeout(10000)}));
        if (!response.ok) throw new Error('stop prediction feed unavailable');
        const body = await response.json();
        if (body?.version !== 1 || typeof body.generationId !== 'string' || !Array.isArray(body.predictions)) throw new Error('invalid stop prediction feed');
        const prefix = feed.prefix;
        const current = now();
        const predictions = body.predictions.flatMap(row => {
          const receivedAtMs = dateValue(row.receivedAt);
          const arrivalAtMs = dateValue(row.arrivalTime);
          const reportedAgeSeconds = Number(row.ageSeconds);
          const ageSeconds = Math.max(reportedAgeSeconds, Math.max(0, Math.ceil((current - receivedAtMs) / 1000)));
          if (!idPattern.test(row.routeId || '') || !idPattern.test(row.stopId || '') || !idPattern.test(row.predictionId || '') ||
              receivedAtMs === null || arrivalAtMs === null || !Number.isFinite(reportedAgeSeconds) || reportedAgeSeconds < 0 ||
              ageSeconds > maxAgeSeconds || arrivalAtMs < current || receivedAtMs > current + 30000) return [];
          const shapeId=validShapeId(row.shapeId)?prefix+row.shapeId:null;
          const destination=shapeId?safeDestination(row.destination):null;
          return [{routeId:prefix + row.routeId,stopId:prefix + row.stopId,predictionId:prefix + row.predictionId,
            arrivalTime:new Date(arrivalAtMs).toISOString(),receivedAt:new Date(receivedAtMs).toISOString(),ageSeconds,
            ...(shapeId?{shapeId}:{}),...(destination?{destination}:{})}];
        });
        const value = {version:1,generationId:body.generationId,coverage:{...(body.coverage||{}),partial:Boolean(body.coverage?.partial)},predictions};
        if (!currentEpoch()) return null;
        cache.set(feed.agency_key,{checkedAt:current,value});
        return value;
      } catch {
        // A failed refresh never serves stale predictions as current.
        if (currentEpoch()) cache.set(feed.agency_key,{checkedAt:now(),value:null});
        return null;
      } finally {if (currentEpoch()) pending.delete(feed.agency_key);}
    })();
    pending.set(feed.agency_key,request);
    return request;
  }
  return {get,invalidate};
}
module.exports={createStopPredictionsManager,DEFAULT_MAX_AGE_SECONDS};
