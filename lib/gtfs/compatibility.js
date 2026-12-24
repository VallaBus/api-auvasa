const aliases = require('./laregional-aliases.json');

const LA_REGIONAL_PREFIX = 'LR:';
const stopMigrations = require('./laregional-stop-migrations.json');
const canonicalStopId = (id) => {
  const native = String(id).replace(/^LR:/, '');
  return stopMigrations[native] ? `LR:${stopMigrations[native]}` : id;
};

const resolveLaRegionalStopIds = (publicCode) => {
  const code = String(publicCode ?? '');

  if (aliases.publicToInternal[code]) {
    return [...new Set(aliases.publicToInternal[code].map(canonicalStopId))];
  }

  if (code.startsWith(LA_REGIONAL_PREFIX)) {
    return [canonicalStopId(code)];
  }

  return null;
};

const publicStopCode = (stop) => {
  if (stop?.stop_code) return stop.stop_code;
  return aliases.internalToPublic[stop?.stop_id] || stop?.stop_id || null;
};

const discoveryStopCode = (stop) => {
  if (String(stop?.stop_id || '').startsWith(LA_REGIONAL_PREFIX)) {
    return stop.stop_id;
  }
  return publicStopCode(stop);
};

const responseStopCode = (stop, requestedCode) => {
  if (String(requestedCode || '').startsWith(LA_REGIONAL_PREFIX)) {
    return stop?.stop_id || requestedCode;
  }
  if (aliases.publicToInternal[requestedCode]) return requestedCode;
  return publicStopCode(stop);
};

const publicTripId = (tripId) => {
  if (tripId === null || tripId === undefined) return tripId;
  const value = String(tripId ?? '');
  return value.startsWith(LA_REGIONAL_PREFIX)
    ? value.slice(LA_REGIONAL_PREFIX.length)
    : value;
};

const internalTripCandidates = (tripId) => {
  const value = String(tripId ?? '');
  if (!value || value.startsWith(LA_REGIONAL_PREFIX)) return [value];
  return [value, `${LA_REGIONAL_PREFIX}${value}`, `BC:${value}`];
};

module.exports = {
  LA_REGIONAL_PREFIX,
  internalTripCandidates,
  discoveryStopCode,
  publicStopCode,
  publicTripId,
  responseStopCode,
  resolveLaRegionalStopIds,
};
