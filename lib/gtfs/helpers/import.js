const gtfsConfig = require('../config');
const { importGtfsStatics } = require('.');
const { importStaticWithExternal } = require('../external-import');

async function importGtfs() {
  let gtfs;
  await import('gtfs').then((module) => {
    gtfs = module;
  });

  try {
    await importGtfsStatics();
    return await importStaticWithExternal(gtfsConfig, gtfs);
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
