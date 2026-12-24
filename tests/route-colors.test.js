const fs = require('fs');
const Module = require('module');
const path = require('path');

function loadWithGtfs(mock) {
  const filename = path.resolve(__dirname, '../lib/gtfs/index.js');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(path.dirname(filename));
  compiled._compile(`${fs.readFileSync(filename, 'utf8')}\nmodule.exports.__inject = value => { gtfs = value; };`, filename);
  compiled.exports.__inject(mock);
  return compiled.exports;
}

describe('route colors in stop responses', () => {
  test.each([
    ['188b6f', '000000', '#188B6F', '#000000'],
    ['847418', 'ffffff', '#847418', '#FFFFFF'],
    [null, '', null, null],
    ['nothex', '#FFFFFF', null, null],
  ])('returns valid GTFS colors and handles missing colors', async (background, text, expectedBackground, expectedText) => {
    const trip = {trip_id:'trip-1',route_id:'route-1',service_id:'service-1',trip_headsign:'Destino'};
    const route = {route_id:'route-1',route_short_name:'M5',route_long_name:'Cabezón',route_color:background,route_text_color:text};
    const stop = {stop_id:'stop-1',stop_code:'470393',stop_name:'Parada',stop_lat:41.7,stop_lon:-4.6};
    const mock = {
      getStops: jest.fn(() => [stop]),
      getStoptimes: jest.fn(() => [{trip_id:'trip-1',stop_id:'stop-1',stop_sequence:1,arrival_time:'12:00:00'}]),
      getTrips: jest.fn(() => [trip]),
      getRoutes: jest.fn(() => [route]),
      getCalendarDates: jest.fn(() => [{date:20261224,exception_type:1,service_id:'service-1'}]),
      getCalendars: jest.fn(() => []),
    };
    const result = await loadWithGtfs(mock).gtfsGetStop('470393','M5','20261224');
    expect(result.lineas[0]).toMatchObject({linea:'M5',lineaId:'route-1',colorLinea:expectedBackground,colorTexto:expectedText});
  });
});
