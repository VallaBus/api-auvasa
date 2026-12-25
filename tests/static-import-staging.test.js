const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {fork} = require('child_process');
const {importStaticWithExternal} = require('../lib/gtfs/external-import');
jest.mock('child_process', () => ({fork:jest.fn()}));

let dir, config, gtfs, connection, child, message;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(),'gtfs-stage-test-'));
  config = {sqlitePath:path.join(dir,'live.sqlite'), agencies:[{agency_key:'AUVASA',path:'/local'}],ignoreErrors:true,downloadTimeout:30000};
  fs.writeFileSync(config.sqlitePath,'old');
  connection = null;
  gtfs = {
    openDb:jest.fn(() => connection ||= {}),
    closeDb:jest.fn(() => { connection=null; }),
  };
  child = new EventEmitter();
  child.send = jest.fn(value => {message=value;});
  child.kill = jest.fn();
  fork.mockReturnValue(child);
});
afterEach(() => {jest.restoreAllMocks();fs.rmSync(dir,{recursive:true,force:true});});
function finish(code=0) {
  if (!code) fs.writeFileSync(message.config.sqlitePath,'new');
  child.emit('exit',code);
}
function start(swap=task=>task()) {return importStaticWithExternal(config,gtfs,swap);}
async function workerStarted() {
  for (let i=0;i<100 && !child.send.mock.calls.length;i++) await new Promise(r=>setImmediate(r));
  expect(child.send).toHaveBeenCalled();
}

test('slow worker leaves live data available until the synchronous swap, including CLI without open connection', async () => {
  const swap = jest.fn(task=>task());
  const importing = start(swap);
  await workerStarted();
  expect(swap).not.toHaveBeenCalled();
  expect(fs.readFileSync(config.sqlitePath,'utf8')).toBe('old');
  expect(message.config).toMatchObject({agencies:config.agencies,ignoreErrors:true,downloadTimeout:30000});
  expect(message.validate).toBeUndefined();
  finish();
  await expect(importing).resolves.toEqual([]);
  expect(swap).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync(config.sqlitePath,'utf8')).toBe('new');
  expect(gtfs.closeDb).toHaveBeenCalled();
});

test('worker failure leaves the live database and coordination untouched', async () => {
  const swap = jest.fn(task=>task());
  const importing = start(swap);
  const rejected = expect(importing).rejects.toThrow('GTFS validation failed');
  await workerStarted(); finish(1); await rejected;
  expect(swap).not.toHaveBeenCalled();
  expect(fs.readFileSync(config.sqlitePath,'utf8')).toBe('old');
});

test.each(['link','rename','reopen'])('%s failure restores the old database', async fault => {
  const rename = fs.renameSync.bind(fs);
  if (fault==='link') jest.spyOn(fs,'linkSync').mockImplementationOnce(()=>{throw Error('link failed');});
  else if (fault==='rename') jest.spyOn(fs,'renameSync').mockImplementationOnce(()=>{throw Error('rename failed');}).mockImplementation(rename);
  else gtfs.openDb.mockImplementationOnce(()=>connection ||= {}).mockImplementationOnce(()=>{throw Error('reopen failed');}).mockImplementation(()=>connection ||= {});
  const importing = start();
  const rejected = expect(importing).rejects.toThrow(fault+' failed');
  await workerStarted(); finish(); await rejected;
  expect(fs.readFileSync(config.sqlitePath,'utf8')).toBe('old');
  expect(connection).toBeTruthy();
});

test('unrecoverable rollback marks the database unavailable and retains staging', async () => {
  gtfs.openDb.mockImplementationOnce(()=>connection ||= {}).mockImplementation(()=>{throw Error('cannot reopen');});
  const rename = fs.renameSync.bind(fs);
  jest.spyOn(fs,'renameSync').mockImplementation((a,b)=>{if(String(a).includes('.rollback-')) throw Error('restore failed');return rename(a,b);});
  const importing = start();
  const rejected = expect(importing).rejects.toMatchObject({gtfsUnavailable:true});
  await workerStarted(); finish(); await rejected;
  expect(fs.readdirSync(dir).some(name=>name.startsWith('.gtfs-stage-'))).toBe(true);
  const backup=fs.readdirSync(dir).find(name=>name.includes('.rollback-'));
  expect(fs.readFileSync(path.join(dir,backup),'utf8')).toBe('old');
});
