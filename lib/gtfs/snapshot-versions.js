function createSnapshotVersions() {
  let staticEpoch = 0;
  let staticWriting = false;
  let realtimeRevision = 0;
  return {
    version: () => ({ staticEpoch, realtimeRevision }),
    isStable: () => !staticWriting,
    async swap(task) {
      staticWriting = true;
      staticEpoch++;
      try { return await task(); }
      finally { staticEpoch++; staticWriting = false; }
    },
    async realtime(task) {
      try { return await task(); }
      finally { realtimeRevision++; }
    },
    async read(task) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const epoch = staticEpoch;
        if (staticWriting) continue;
        try {
          const result = await task();
          if (!staticWriting && epoch === staticEpoch) return result;
        } catch (error) {
          if (!staticWriting && epoch === staticEpoch) throw error;
        }
      }
      throw new Error('GTFS static data changed during request');
    },
  };
}

module.exports = { createSnapshotVersions };
