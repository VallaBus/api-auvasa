const { createRealtimeSnapshot, delayFromSnapshot } = require('../lib/gtfs/realtime-snapshot');

describe('realtime request snapshot', () => {
  const stops = [1, 2, 3, 4].map(stop_sequence => ({
    trip_id: 'T', stop_sequence, arrival_time: String(stop_sequence * 100),
  }));
  const run = (updates, stopSequence) => delayFromSnapshot({
    stopSequence, stoptimes: stops, updates,
    scheduledEpoch: Number, scheduledArrival: x => new Date(Number(x) * 1000).toISOString(),
  });
  const update = (stop_sequence, arrival_timestamp, schedule_relationship = 'SCHEDULED') =>
    ({ stop_sequence, arrival_timestamp, schedule_relationship });
  test('preserves previous then next, first duplicate, zero and negative', () => {
    const rows = [update(3, 290), update(1, 100), update(1, 150)];
    expect(run(rows, 2)).toBe(0);
    expect(run(rows, 4)).toBe(-10);
    expect(run([update(3, 320)], 1)).toBe(20);
    expect(run([], 1)).toBeNull();
  });
  test.each(['NO_DATA', 2])('respects %s boundary', relationship => {
    const rows = [update(1, 120), update(2, null, relationship), update(4, 420)];
    expect(run(rows, 3)).toBeNull();
    expect(run(rows, 4)).toBe(20);
  });
  test('batches trips, avoids static reads without updates, isolates captures', () => {
    const api = {
      getStopTimeUpdates: jest.fn(({trip_id}) => trip_id.includes('T') ?
        [{trip_id:'T', stop_sequence:1}, {trip_id:'T', stop_sequence:1}] : []),
      getVehiclePositions: jest.fn(() => []),
      getStoptimes: jest.fn(() => stops),
    };
    const ids = ['T', ...Array.from({length: 800}, (_,i) => String(i))];
    const snapshot = createRealtimeSnapshot(api, ids, {staticEpoch:1, realtimeRevision:2});
    expect(api.getStopTimeUpdates).toHaveBeenCalledTimes(3);
    expect(api.getVehiclePositions).toHaveBeenCalledTimes(3);
    expect(api.getStoptimes).toHaveBeenCalledTimes(1);
    expect(snapshot.bySequence.get('T').get(1)).toHaveLength(2);
    expect(createRealtimeSnapshot(api, ['none'], {}).byTrip.size).toBe(0);
    expect(api.getStoptimes).toHaveBeenCalledTimes(1);
  });
});

const { createSnapshotVersions } = require('../lib/gtfs/snapshot-versions');
test('retries a read crossing a swap, including a failed swap', async () => {
  const versions = createSnapshotVersions();
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const read = versions.read(async () => {
    const n = ++calls;
    if (n === 1) await wait;
    return n;
  });
  await expect(versions.swap(() => { throw Error('failed'); })).rejects.toThrow('failed');
  release();
  await expect(read).resolves.toBe(2);
  expect(versions.version().staticEpoch).toBe(2);
  await versions.realtime(async () => {});
  expect(versions.version().realtimeRevision).toBe(1);
});

test('rejects reads during an unfinished static mutation', async () => {
  const versions = createSnapshotVersions();
  let release;
  const swap = versions.swap(() => new Promise(resolve => { release = resolve; }));
  await expect(versions.read(() => 'partial')).rejects.toThrow('GTFS static data changed');
  release();
  await swap;
  await expect(versions.read(() => 'complete')).resolves.toBe('complete');
});

test('each request reads fresh realtime rows without retaining expired snapshots', () => {
  let rows = [{trip_id:'T', stop_sequence:1, arrival_timestamp:123}];
  const api = {
    getStopTimeUpdates: () => rows,
    getVehiclePositions: () => [],
    getStoptimes: () => [],
  };
  const first = createRealtimeSnapshot(api, ['T'], {realtimeRevision:1});
  rows = [];
  const second = createRealtimeSnapshot(api, ['T'], {realtimeRevision:2});
  expect(first.byTrip.get('T')).toHaveLength(1);
  expect(second.byTrip.has('T')).toBe(false);
});

test('only loads static stops for trips that need propagation', () => {
  const api = {
    getStopTimeUpdates: () => [{trip_id:'T', route_id:'R', stop_sequence:1}],
    getVehiclePositions: () => [],
    getStoptimes: jest.fn(() => []),
  };
  createRealtimeSnapshot(api, ['T'], {}, undefined, {
    routeId:'R', stops:[{trip_id:'T', stop_sequence:1}],
  });
  expect(api.getStoptimes).not.toHaveBeenCalled();
  createRealtimeSnapshot(api, ['T'], {}, undefined, {
    routeId:'R', stops:[{trip_id:'T', stop_sequence:2}],
  });
  expect(api.getStoptimes).toHaveBeenCalledTimes(1);
});
