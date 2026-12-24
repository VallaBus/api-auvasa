// Run with Node 26. Uses loopback-only mock servers and the real GTFS importer.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const fixture = path.join(__dirname, 'fixtures/external/feed.zip');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(resolve));

async function child() {
  const gtfs = await import('gtfs');
  const {externalAgencies} = require('../lib/gtfs/external-config');
  const {importStaticWithExternal} = require('../lib/gtfs/external-import');
  const feeds = externalAgencies(process.env.TEST_FEEDS);
  const config = {sqlitePath:path.join(process.env.TEST_DIR,'live.sqlite'),
    agencies:[{agency_key:'baseline',path:fixture}, ...feeds], ignoreErrors:false};
  gtfs.openDb(config);
  await importStaticWithExternal(config, gtfs);
  for (const agency of feeds) await gtfs.updateGtfsRealtime({...config,agencies:[agency]});
  gtfs.closeDb();
}

async function parent() {
  const proxyCalls = [], directCalls = [];
  const zip = fs.readFileSync(fixture);
  const pb = Buffer.from([10,5,10,3,50,46,48]);
  const respond = (req,res) => res.end(req.url.includes('.zip') ? zip : pb);
  const proxy = http.createServer((req,res) => {proxyCalls.push(req.url); respond(req,res);});
  const direct = http.createServer((req,res) => {directCalls.push(req.url); respond(req,res);});
  const proxyPort = await listen(proxy), directPort = await listen(direct);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'proxy-test-'));
  try {
    const env = {...process.env};
    for (const key of Object.keys(env)) if (/^(https?_proxy|no_proxy|all_proxy|node_use_env_proxy)$/i.test(key)) delete env[key];
    const urls = base => ({staticUrl:base+'.zip',tripUpdatesUrl:base+'.pb',vehiclePositionsUrl:base+'-positions.pb'});
    Object.assign(env, {NODE_USE_ENV_PROXY:'1',HTTP_PROXY:'http://127.0.0.1:'+proxyPort,
      HTTPS_PROXY:'http://127.0.0.1:'+proxyPort,NO_PROXY:'localhost,127.0.0.1',
      TEST_DIR:dir,TEST_FEEDS:JSON.stringify({remote:urls('http://proxy-target.invalid/feed'),
        local:urls('http://127.0.0.1:'+directPort+'/feed')})});
    const result = await new Promise((resolve,reject) => {
      const proc = spawn(process.execPath,[__filename,'child'],{env,stdio:['ignore','ignore','pipe']});
      let err = '';
      proc.stderr.on('data',d => {err = (err+d).slice(-2000);});
      proc.on('error',reject); proc.on('exit',code => resolve({code,err}));
    });
    assert.equal(result.code,0,result.err);
    assert.deepEqual([...proxyCalls].sort(),[
      'http://proxy-target.invalid/feed.zip','http://proxy-target.invalid/feed.pb',
      'http://proxy-target.invalid/feed-positions.pb'].sort());
    assert.deepEqual([...directCalls].sort(),['/feed.zip','/feed.pb','/feed-positions.pb'].sort());
    console.log('Native proxy static and realtime, NO_PROXY direct: passed on '+process.version);
  } finally {
    await close(proxy); await close(direct);
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
(process.argv[2] === 'child' ? child() : parent()).catch(error => {
  console.error(error.message); process.exitCode = 1;
});
