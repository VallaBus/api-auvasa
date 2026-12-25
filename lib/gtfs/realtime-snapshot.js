const { boundedDelay, noData } = require('./delay-propagation');

// GTFS accepts arrays as IN predicates. Limit parameters for SQLite builds with
// a low variable limit. All reads are synchronous: no import can interleave.
function batches(ids, read) {
  const rows = [];
  for (let i = 0; i < ids.length; i += 400) {
    for (const row of read(ids.slice(i, i + 400))) rows.push(row);
  }
  return rows;
}

function groupByTrip(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.trip_id)) groups.set(row.trip_id, []);
    groups.get(row.trip_id).push(row);
  }
  return groups;
}

function createRealtimeSnapshot(gtfs, tripIds, version, knownStoptimes, request) {
  const ids = [...new Set(tripIds)];
  const updates = batches(ids, trip_id => gtfs.getStopTimeUpdates({ trip_id }));
  const byTrip = groupByTrip(updates);
  let vehicleRows = [];
  if (!knownStoptimes) {
    try {
      vehicleRows = batches(ids, trip_id => gtfs.getVehiclePositions({ trip_id }));
    } catch {
      // The legacy endpoint tolerates a failed vehicle lookup for one trip.
      for (const trip_id of ids) {
        try {
          for (const row of gtfs.getVehiclePositions({ trip_id })) vehicleRows.push(row);
        } catch (error) {
          console.warn(`Error getting vehicle position for trip ${trip_id}:`, error);
        }
      }
    }
  }
  const positions = groupByTrip(vehicleRows);
  const bySequence = new Map();
  for (const [tripId, rows] of byTrip) {
    const sequences = new Map();
    for (const row of rows) {
      if (!sequences.has(row.stop_sequence)) sequences.set(row.stop_sequence, []);
      sequences.get(row.stop_sequence).push(row);
    }
    bySequence.set(tripId, sequences);
  }
  // Only trips with a scheduled stop lacking a direct update need propagation.
  const relevant = request
    ? [...new Set(request.stops.filter(stop =>
        byTrip.has(stop.trip_id) &&
        !bySequence.get(stop.trip_id)?.get(stop.stop_sequence)?.some(row => row.route_id === request.routeId)
      ).map(stop => stop.trip_id))]
    : [...byTrip.keys()];
  const stoptimes = groupByTrip(knownStoptimes ||
    batches(relevant, trip_id => gtfs.getStoptimes({ trip_id })));
  return { ...version, updates, byTrip, bySequence, positions, stoptimes };
}

// Preserve the legacy traversal and first matching update. NO_DATA uses
// the existing boundary algorithm; zero delay remains falsy at the caller.
function delayFromSnapshot({ stopSequence, stoptimes, updates, updateBySequence, scheduledEpoch, scheduledArrival }) {
  if (updates.some(noData)) {
    return boundedDelay({ stopSequence, stoptimes, updates, scheduledEpoch });
  }
  function delay(stoptime, update) {
    const scheduled = scheduledArrival(stoptime.arrival_time);
    const timestamp = new Date(update.arrival_timestamp * 1000).toISOString();
    // Legacy formats the timestamp to whole seconds before subtraction.
    const updated = timestamp.replace(/\.\d{3}Z$/, 'Z');
    return (new Date(updated) - new Date(scheduled)) / 1000;
  }
  for (let i = stoptimes.length - 1; i >= 0; i--) {
    const stop = stoptimes[i];
    if (stop.stop_sequence < stopSequence) {
      const update = updateBySequence?.get(stop.stop_sequence)?.[0] ||
        updates.find(row => row.stop_sequence === stop.stop_sequence);
      if (update) return delay(stop, update);
    }
  }
  for (const stop of stoptimes) {
    if (stop.stop_sequence > stopSequence) {
      const update = updateBySequence?.get(stop.stop_sequence)?.[0] ||
        updates.find(row => row.stop_sequence === stop.stop_sequence);
      if (update) return delay(stop, update);
    }
  }
  return null;
}

module.exports = { createRealtimeSnapshot, delayFromSnapshot };
