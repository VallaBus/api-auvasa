const gtfsConfig = require('../config');
const { importGtfsStatics, copyFiles } = require('.');
const fs = require('fs');
const path = require('path');
const { importStaticWithExternal } = require('../external-import');

async function importGtfs({baselineOnly = false, coordinateSwap, cacheOnly = false, onCommit} = {}) {
  let gtfs;
  await import('gtfs').then((module) => {
    gtfs = module;
  });

  try {
    if (cacheOnly) {
      const staticPath = path.join(path.dirname(path.resolve(gtfsConfig.sqlitePath)), 'static');
      if (!fs.existsSync(path.join(staticPath,'routes.txt'))) {
        fs.mkdirSync(staticPath,{recursive:true});
        await copyFiles('gtfs-files',staticPath);
      }
    } else await importGtfsStatics();
    const config = baselineOnly
      ? {...gtfsConfig, agencies:gtfsConfig.agencies.filter(a => !a.agency_key.startsWith('External:'))}
      : gtfsConfig;
    return await importStaticWithExternal(config, gtfs, coordinateSwap, {cacheOnly,onCommit});
  } catch (err) {
    console.error(err);
    // El proceso principal debe seguir vivo para poder reintentar la
    // actualización estática en el siguiente ciclo.
    throw err;
  }
}

// Ejecutar importGtfs() si lo llamamos directamente
if (require.main === module) {
  importGtfs();
}

module.exports = { importGtfs };
