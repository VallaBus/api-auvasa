const noData = (update) =>
  update?.schedule_relationship === 'NO_DATA' ||
  update?.schedule_relationship === 2;
function boundedDelay({ stopSequence, stoptimes, updates, scheduledEpoch }) {
  const ordered = [...updates].sort(
    (a, b) => Number(a.stop_sequence) - Number(b.stop_sequence),
  );
  const previous = ordered
    .filter((u) => Number(u.stop_sequence) <= Number(stopSequence))
    .at(-1);
  // NO_DATA is a boundary, not an epoch-zero arrival or an on-time estimate.
  if (!previous || noData(previous) || !previous.arrival_timestamp) return null;
  const scheduled = stoptimes.find(
    (s) => Number(s.stop_sequence) === Number(previous.stop_sequence),
  );
  if (!scheduled) return null;
  return (
    Number(previous.arrival_timestamp) - scheduledEpoch(scheduled.arrival_time)
  );
}
module.exports = { boundedDelay, noData };
