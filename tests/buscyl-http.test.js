const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const fixture = path.join(__dirname, 'fixtures/buscyl');
const zip = fs.readFileSync(path.join(fixture, 'feed.zip'));
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));

async function freePort() {
  const server = http.createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

async function startApi(enabled, producerPort) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'buscyl-api-test-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['--require', path.join(fixture, 'preload.cjs'), 'index.js'], {
    cwd: root,
    env: {...process.env, HOST:'127.0.0.1', PORT:String(port), GTFS_DIR:directory,
      BUSCYL_GTFS_ENABLED:String(enabled), BUSCYL_GTFS_BASE_URL:'',
      BUSCYL_GTFS_FEEDS:JSON.stringify({M5:'http://127.0.0.1:'+producerPort+'/M5/', M28:'http://127.0.0.1:'+producerPort+'/M28/'})},
    stdio:['ignore','pipe','pipe'],
  });
  let output = '';
  child.stdout.on('data', data => { output = (output + data).slice(-6000); });
  child.stderr.on('data', data => { output = (output + data).slice(-6000); });
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(directory, {recursive:true, force:true});
  };
  try {
    for (let i=0; i<200; i++) {
      if (child.exitCode !== null) throw Error(output);
      try {
        const response = await fetch('http://127.0.0.1:'+port+'/', {redirect:'manual'});
        if (response.status < 500) return {port, stop, output:() => output};
      } catch {}
      await new Promise(resolve => setTimeout(resolve,100));
    }
    throw Error('API startup timed out: '+output);
  } catch (error) {
    await stop();
    throw error;
  }
}

test('real API entry point preserves existing source and optionally imports simulated Buscyl', async () => {
  const calls = [];
  const producer = http.createServer((req,res) => {
    calls.push(req.url);
    if (/^\/M(5|28)\/gtfs-static.zip$/.test(req.url)) {
      res.writeHead(200, {'content-type':'application/zip'});
      return res.end(req.url.startsWith('/M28/') ? fs.readFileSync(path.join(fixture,'feed-m28.zip')) : zip);
    }
    if (/^\/M(5|28)\/(trip-updates|vehicle-positions)$/.test(req.url)) {
      res.writeHead(200, {'content-type':'application/x-protobuf'});
      return res.end(Buffer.from([10,5,10,3,50,46,48]));
    }
    res.writeHead(404); res.end();
  });
  const port = await listen(producer);
  let api;
  try {
    api = await startApi(false, port);
    let response = await fetch('http://127.0.0.1:'+api.port+'/v2/parada/BCSTOP1/M5/20261223');
    let body = await response.json();
    expect(body.lineas[0]).toMatchObject({linea:'M5',colorLinea:'#188B6F',colorTexto:'#000000'});
    expect(calls).toEqual([]);
    await api.stop(); api = null;
    api = await startApi(true, port);
    response = await fetch('http://127.0.0.1:'+api.port+'/v2/parada/BCSTOP1/M5/20261223');
    body = await response.json();
    expect(body.lineas).toEqual(expect.arrayContaining([
      expect.objectContaining({lineaId:'BC:M5:R1',colorLinea:'#188B6F',colorTexto:'#000000'}),
    ]));
    expect(body.lineas.find(line => line.lineaId === 'BC:M5:R1').horarios[0].trip_id)
      .toBe('BC:M5:0567e258-9837-49f9-b0e1-c6b69cfee060@20261223');
    const trip = await fetch('http://127.0.0.1:'+api.port+'/v2/tripSequence/'+encodeURIComponent('BC:M5:0567e258-9837-49f9-b0e1-c6b69cfee060@20261223'));
    expect((await trip.json()).length).toBeGreaterThan(0);
    response = await fetch('http://127.0.0.1:'+api.port+'/v2/parada/BCSTOP1/M28/20261223');
    body = await response.json();
    expect(body.lineas[0]).toMatchObject({lineaId:'BC:M28:R1',colorLinea:'#847418',colorTexto:'#FFFFFF'});
    expect(calls).toEqual(expect.arrayContaining(['/M5/gtfs-static.zip','/M28/gtfs-static.zip',
      '/M5/trip-updates','/M5/vehicle-positions','/M28/trip-updates','/M28/vehicle-positions']));
  } finally {
    if (api) await api.stop();
    await close(producer);
  }
}, 60000);
