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
  const baseline = config.agencies.filter(a => !isExternal(a));
  if (!config.agencies.length) throw new Error('No GTFS agencies to import');
  const livePath = path.resolve(config.sqlitePath);
  const directory = await fs.promises.mkdtemp(path.join(path.dirname(livePath), '.gtfs-stage-'));
  let retainStage = false;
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
    let active = prepared;
    let stagedPath = path.join(directory, 'combined.sqlite');
    try {
      await runImporter({...config, sqlitePath:stagedPath, agencies:[...baseline, ...prepared]}, true);
    } catch (error) {
      if (!prepared.length || !baseline.length) throw error;
      console.warn('Combined GTFS import failed; retrying existing sources only');
      active = [];
      stagedPath = path.join(directory, 'baseline.sqlite');
      await runImporter({...config, sqlitePath:stagedPath, agencies:baseline}, true);
    }
    // Only the synchronous connection swap needs exclusive access.
    try {
      await coordinateSwap(() => swapDatabase(gtfs, config, stagedPath, livePath, directory));
    } catch (error) {
      retainStage = Boolean(error.gtfsUnavailable);
      throw error;
    }
    return active.map(agency => agency.agency_key);
  } finally {
    if (!retainStage) await fs.promises.rm(directory, {recursive:true, force:true});
  }
}

function swapDatabase(gtfs, config, stagedPath, livePath, directory) {
  const backup = path.join(directory, 'previous.sqlite');
  let installed = false;
  try {
    const liveDb = gtfs.openDb(config);
    gtfs.closeDb(liveDb);
    fs.linkSync(livePath, backup);
    fs.renameSync(stagedPath, livePath);
    installed = true;
    gtfs.openDb(config);
  } catch (error) {
    try {
      if (installed) {
        // openDb closes its new connection if setup fails.
        fs.renameSync(backup, livePath);
      }
      gtfs.openDb(config);
    } catch (recoveryError) {
      const fatal = new Error('GTFS database recovery failed; staging retained', {cause: recoveryError});
      fatal.gtfsUnavailable = true;
      throw fatal;
    }
    throw error;
  }
}

module.exports = { importStaticWithExternal, isExternal };
