// Run the existing importer in a separate process to keep its SQLite connection isolated.
process.once('message', async ({config, validate}) => {
  let gtfs;
  try {
    gtfs = await import('gtfs');
    await gtfs.importGtfs(config);
    if (validate && (!gtfs.getStops().length || !gtfs.getRoutes().length || !gtfs.getTrips().length)) {
      throw new Error('Empty feed');
    }
    gtfs.closeDb();
    process.exit(0);
  } catch {
    try { gtfs?.closeDb(); } catch {}
    process.exit(1);
  }
});
