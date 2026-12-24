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

// Keep the full identifier, including the feed namespace.
const publicTripId = tripId => tripId;

const internalTripCandidates = (tripId, prefixes = [LA_REGIONAL_PREFIX]) => {
  const value = String(tripId ?? '');
  if (!value || prefixes.some(prefix => value.startsWith(prefix))) return [value];
  return [...new Set([value, ...prefixes.map(prefix => prefix + value)])];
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
