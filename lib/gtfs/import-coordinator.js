function createImportCoordinator() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}
function realtimeConfigs(config) {
  return {
    general: {...config,agencies:config.agencies.filter(a=>a.agency_key !== 'LaRegional' && !a.agency_key.startsWith('External:'))},
    external: {...config,agencies:config.agencies.filter(a=>a.agency_key.startsWith('External:') && (a.realtimeTripUpdates || a.realtimeVehiclePositions || a.realtimeAlerts))},
    arroyo: {...config,agencies:config.agencies.filter(a=>a.agency_key==='LaRegional' && (a.realtimeTripUpdates || a.realtimeVehiclePositions || a.realtimeAlerts))},
  };
}
// RT imports may await downloads concurrently: native SQLite transactions are
// synchronous in this process. Static schema replacement must remain exclusive.
function createRealtimeImportGate() {
  let active = 0;
  let exclusive = false;
  const queue = [];
  function drain() {
    if (exclusive) return;
    if (queue[0]?.exclusive) {
      if (active) return;
      const item = queue.shift();exclusive = true;item.resolve();return;
    }
    while (queue.length && !queue[0].exclusive) {
      active += 1;queue.shift().resolve();
    }
  }
  async function run(task, isExclusive) {
    await new Promise(resolve => {queue.push({resolve,exclusive:isExclusive});drain();});
    try {return await task();}
    finally {if(isExclusive)exclusive=false;else active-=1;drain();}
  }
  return {realtime:task=>run(task,false),static:task=>run(task,true)};
}
module.exports={createImportCoordinator,createRealtimeImportGate,realtimeConfigs};
