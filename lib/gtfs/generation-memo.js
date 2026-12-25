// Cache entries and pending loads belong to one stable static generation.
function createGenerationMemo({ version, isStable, limit }) {
  const values = new Map();
  const flights = new Map();
  let generation = 0;
  let currentEpoch = version();
  function invalidate() {
    generation++;
    values.clear();
    flights.clear();
  }
  function get(key, load) {
    if (!isStable()) return Promise.reject(new Error('GTFS static data is being replaced'));
    const epoch = version();
    if (epoch !== currentEpoch) {
      invalidate();
      currentEpoch = epoch;
    }
    if (values.has(key)) {
      const value = values.get(key);
      values.delete(key);
      values.set(key, value);
      return Promise.resolve(value);
    }
    if (flights.has(key)) return flights.get(key);
    const token = generation;
    const flight = Promise.resolve().then(load).then(value => {
      if (isStable() && version() === epoch && generation === token) {
        values.set(key, value);
        while (values.size > limit) values.delete(values.keys().next().value);
      }
      return value;
    }).finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
    });
    flights.set(key, flight);
    return flight;
  }
  return { get, invalidate };
}
module.exports = { createGenerationMemo };
