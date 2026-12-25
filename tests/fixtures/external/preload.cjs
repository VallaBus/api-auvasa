// Isolate the real HTTP entry point from public feeds during integration tests.
const path = require('path');
const root = path.resolve(__dirname, '../../..');
const config = require(path.join(root, 'lib/gtfs/config'));
const external = config.agencies.filter(a => a.agency_key.startsWith('External:'));
config.agencies = [{agency_key:'AUVASA', path:path.join(__dirname, 'feed.zip')}, ...external];
require(path.join(root, 'lib/gtfs/helpers/import')).importGtfs = async ({baselineOnly = false, coordinateSwap, cacheOnly, onCommit} = {}) => {
  const gtfs = await import('gtfs');
  const {importStaticWithExternal} = require(path.join(root, 'lib/gtfs/external-import'));
  return await importStaticWithExternal(baselineOnly ? {...config, agencies:config.agencies.filter(a => !a.agency_key.startsWith('External:'))} : config, gtfs, coordinateSwap, {cacheOnly,onCommit});
};
