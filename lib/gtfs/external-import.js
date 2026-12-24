const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');

const isExternal = agency => agency.agency_key.startsWith('External:');

function runImporter(config, validate = false) {
  return new Promise((resolve, reject) => {
    const child = fork(path.join(__dirname, 'static-import-worker.js'), [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 180000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error('GTFS import failed'));
    });
    child.send({config, validate});
  });
}

async function downloadFeed(url, target) {
  const response = await fetch(url, {signal: AbortSignal.timeout(10000)});
  if (!response.ok || !response.body) throw new Error('Feed unavailable');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 256 * 1024 * 1024) throw new Error('Feed too large');
    chunks.push(chunk);
  }
  await fs.promises.writeFile(target, Buffer.concat(chunks));
}

// Stage imports beside the live database so a failed import cannot replace it.
async function importStaticWithExternal(config, gtfs, coordinateSwap = task => task()) {
  const external = config.agencies.filter(isExternal);
  if (!external.length) { await gtfs.importGtfs(config); return []; }
  const livePath = path.resolve(config.sqlitePath);
  const directory = await fs.promises.mkdtemp(path.join(path.dirname(livePath), '.gtfs-stage-'));
  try {
    const prepared = (await Promise.all(external.map(async (agency, index) => {
      const feedPath = path.join(directory, 'feed-' + index + '.zip');
      try {
        await downloadFeed(agency.url, feedPath);
        const {url, realtimeTripUpdates, realtimeVehiclePositions, realtimeAlerts, ...rest} = agency;
        const local = {...rest, path: feedPath};
        await runImporter({...config, sqlitePath:path.join(directory, 'check-' + index + '.sqlite'),
          agencies:[local], ignoreErrors:false}, true);
        return local;
      } catch {
        console.warn('External GTFS static feed skipped:', agency.agency_key);
        return null;
      }
    }))).filter(Boolean);
    const baseline = config.agencies.filter(a => !isExternal(a));
    let active = prepared;
    let stagedPath = path.join(directory, 'combined.sqlite');
    try {
      await runImporter({...config, sqlitePath:stagedPath, agencies:[...baseline, ...prepared]});
    } catch (error) {
      if (!prepared.length) throw error;
      console.warn('Combined GTFS import failed; retrying existing sources only');
      active = [];
      stagedPath = path.join(directory, 'baseline.sqlite');
      await runImporter({...config, sqlitePath:stagedPath, agencies:baseline});
    }
    // Only the synchronous connection swap needs exclusive access.
    await coordinateSwap(() => {
      gtfs.closeDb();
      try {
        fs.renameSync(stagedPath, livePath);
      } finally {
        gtfs.openDb(config);
      }
    });
    return active.map(agency => agency.agency_key);
  } finally {
    await fs.promises.rm(directory, {recursive:true, force:true});
  }
}

module.exports = { importStaticWithExternal, isExternal };
