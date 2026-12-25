const { createGenerationMemo } = require('../lib/gtfs/generation-memo');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('shares cold loads by date and bounds stored entries', async () => {
  const memo = createGenerationMemo({version: () => 1, isStable: () => true, limit: 2});
  const load = jest.fn(async () => ['first']);
  const results = await Promise.all(Array.from({length: 9}, () => memo.get('day1', load)));
  expect(load).toHaveBeenCalledTimes(1);
  expect(results.every(x => x === results[0])).toBe(true);
  await memo.get('day2', load);
  await memo.get('day3', load);
  await memo.get('day1', load);
  expect(load).toHaveBeenCalledTimes(4);
});

test('does not publish an invalidated flight or delete its replacement', async () => {
  let epoch = 0;
  let stable = true;
  const memo = createGenerationMemo({version: () => epoch, isStable: () => stable, limit: 1});
  const old = deferred();
  const next = deferred();
  const a = memo.get('catalogue', () => old.promise);
  epoch++;
  stable = false;
  memo.invalidate();
  await expect(memo.get('catalogue', () => 'partial')).rejects.toThrow();
  epoch++;
  stable = true;
  memo.invalidate();
  const b = memo.get('catalogue', () => next.promise);
  old.resolve('old');
  await a;
  const c = memo.get('catalogue', () => 'wrong');
  expect(c).toBe(b);
  next.resolve('new');
  await expect(c).resolves.toBe('new');
  await expect(memo.get('catalogue', () => 'wrong')).resolves.toBe('new');
});

test('retries a rejected load and ignores an epoch change without explicit invalidation', async () => {
  let epoch = 1;
  const memo = createGenerationMemo({version: () => epoch, isStable: () => true, limit: 1});
  await expect(memo.get('day', () => { throw Error('failed'); })).rejects.toThrow('failed');
  const pending = deferred();
  const old = memo.get('day', () => pending.promise);
  epoch++;
  pending.resolve('old');
  await old;
  await expect(memo.get('day', () => 'fresh')).resolves.toBe('fresh');
});
