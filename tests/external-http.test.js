const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const fixture = path.join(__dirname, 'fixtures/external');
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'external-api-test-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['--require', path.join(fixture, 'preload.cjs'), 'index.js'], {
    cwd: root,
    env: {...process.env, HOST:'127.0.0.1', PORT:String(port), GTFS_DIR:directory,
      EXTERNAL_GTFS_FEEDS:enabled ? JSON.stringify(Object.fromEntries(['a','b','down','bad'].map(key => {
        const base = 'http://127.0.0.1:'+producerPort+'/'+key;
        return [key,{staticUrl:base+'.zip',tripUpdatesUrl:base+'.pb',vehiclePositionsUrl:base+'-positions.pb'}];
      }))) : ''},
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

test('real API entry point isolates failed external feeds and preserves existing sources', async () => {
  const calls = [];
  let releaseDown;
  const downReady = new Promise(resolve => { releaseDown = resolve; });
  const producer = http.createServer(async (req,res) => {
    calls.push(req.url);
    if (req.url === '/down.zip') { await downReady; res.writeHead(503); return res.end(); }
    if (['/a.zip','/b.zip'].includes(req.url)) {
      res.writeHead(200, {'content-type':'application/zip'});
      return res.end(req.url === '/b.zip' ? fs.readFileSync(path.join(fixture,'feed-b.zip')) : zip);
    }
    if (req.url === '/bad.zip') return res.end('invalid zip');
    if (req.url === '/b.pb') { res.writeHead(503); return res.end(); }
    if (/^\/[ab](-positions)?\.pb$/.test(req.url)) {
      res.writeHead(200, {'content-type':'application/x-protobuf'});
      return res.end(Buffer.from([10,5,10,3,50,46,48]));
    }
    res.writeHead(404); res.end();
  });
  const port = await listen(producer);
  let api;
  try {
    api = await startApi(false, port);
    let response = await fetch('http://127.0.0.1:'+api.port+'/v2/parada/TESTSTOP1/A1/20261223');
    let body = await response.json();
    expect(body.lineas[0]).toMatchObject({linea:'A1',colorLinea:'#188B6F',colorTexto:'#000000'});
    expect(calls).toEqual([]);
    await api.stop(); api = null;
    api = await startApi(true, port);
    // The existing source is available even while an optional download is stalled.
    response = await fetch('http://127.0.0.1:'+api.port+'/v2/parada/TESTSTOP1/A1/20261223');
    body = await response.json();
    expect(body.lineas.some(line => line.lineaId === 'R1')).toBe(true);
    releaseDown();
    for (let i=0; i<200; i++) {
      const probe = await fetch('http://127.0.0.1:'+api.port+'/v2/parada/TESTSTOP1/B2/20261223');
      const data = await probe.json();
      if (data.lineas?.some(line => line.lineaId === 'EXT:b:R1') && calls.includes('/b.pb')) break;
      await new Promise(resolve => setTimeout(resolve,100));
    }
    response = await fetch('http://127.0.0.1:'+api.port+'/v2/parada/TESTSTOP1/A1/20261223');
    body = await response.json();
    expect(body.lineas).toEqual(expect.arrayContaining([
      expect.objectContaining({lineaId:'EXT:a:R1',colorLinea:'#188B6F',colorTexto:'#000000'}),
    ]));
    expect(body.lineas.find(line => line.lineaId === 'EXT:a:R1').horarios[0].trip_id)
      .toBe('EXT:a:0567e258-9837-49f9-b0e1-c6b69cfee060@20261223');
    const trip = await fetch('http://127.0.0.1:'+api.port+'/v2/tripSequence/'+encodeURIComponent('EXT:a:0567e258-9837-49f9-b0e1-c6b69cfee060@20261223'));
    expect((await trip.json()).length).toBeGreaterThan(0);
    response = await fetch('http://127.0.0.1:'+api.port+'/v2/parada/TESTSTOP1/B2/20261223');
    body = await response.json();
    expect(body.lineas[0]).toMatchObject({lineaId:'EXT:b:R1',colorLinea:'#847418',colorTexto:'#FFFFFF'});
    const ambiguous = await fetch('http://127.0.0.1:'+api.port+'/v2/tripSequence/'+encodeURIComponent('0567e258-9837-49f9-b0e1-c6b69cfee060@20261223'));
    expect(ambiguous.status).toBe(409);
    expect(calls).toEqual(expect.arrayContaining(['/a.zip','/b.zip','/down.zip','/bad.zip',
      '/a.pb','/a-positions.pb','/b.pb','/b-positions.pb']));
    expect(calls).not.toContain('/bad.pb');
  } finally {
    releaseDown();
    if (api) await api.stop();
    await close(producer);
  }
}, 60000);
