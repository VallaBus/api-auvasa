const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const StreamZip = require('node-stream-zip');

const MAX_BYTES = 256 * 1024 * 1024;
const MAX_EXPANDED = 1024 * 1024 * 1024;
const SCHEMA = 1;
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function identity(agency) {
  if (!/^External:[a-zA-Z0-9_-]+$/.test(agency.agency_key) ||
      agency.prefix !== 'EXT:' + agency.agency_key.slice(9) + ':') throw new Error('Invalid namespace');
  return hash(JSON.stringify(canonical({
    schema: SCHEMA, key: agency.agency_key, prefix: agency.prefix,
    urlHash: hash(agency.url), rules: agency.replacesRoutes || [],
  })));
}
function cacheDirectory(config) {
  const configured = process.env.GTFS_EXTERNAL_STATIC_CACHE_DIR;
  if (configured && !path.isAbsolute(configured)) throw new Error('Cache directory must be absolute');
  return configured || path.join(path.dirname(path.resolve(config.sqlitePath)), '.external-static-cache');
}
function syncFile(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function atomicJson(file, data) {
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  const restore = file + '.' + crypto.randomUUID() + '.tmp';
  const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), {flag:'wx', mode:0o600});
    syncFile(tmp);
    fs.renameSync(tmp, file); renamed = true;
    syncFile(path.dirname(file));
  } catch (error) {
    if (renamed) {
      if (previous) {
        fs.writeFileSync(restore,previous,{flag:'wx',mode:0o600});
        syncFile(restore);
        fs.renameSync(restore,file);
      } else fs.rmSync(file,{force:true});
      syncFile(path.dirname(file));
    }
    throw error;
  } finally {
    fs.rmSync(tmp, {force:true});
    fs.rmSync(restore, {force:true});
  }
}

function digest(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > MAX_BYTES || !stat.size) throw new Error('Invalid archive size');
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(65536);
  try {
    let n;
    while ((n = fs.readSync(fd, buf))) h.update(buf.subarray(0,n));
  } finally { fs.closeSync(fd); }
  return {digest:h.digest('hex'), length:stat.size};
}
async function inspectZip(file) {
  const zip = new StreamZip.async({file, skipEntryNameValidation:false});
  try {
    const entries = Object.values(await zip.entries());
    if (!entries.length || entries.length > 512) throw new Error('Invalid ZIP entry count');
    let total = 0;
    const names = new Set();
    for (const e of entries) {
      const name = e.name;
      const mode = (e.attr >>> 16) & 0xf000;
      if (!name || name.includes('\\') || name.startsWith('/') || /^[a-z]:/i.test(name) ||
          name.split('/').some(p => p === '..' || p === '.') || (mode && mode !== 0x8000 && mode !== 0x4000) ||
          names.has(name.toLowerCase()) || (e.flags & 1)) throw new Error('Unsafe ZIP entry');
      names.add(name.toLowerCase());
      total += e.size;
      if (!Number.isSafeInteger(total) || total > MAX_EXPANDED) throw new Error('ZIP expanded size exceeded');
    }
    // Read every entry to detect truncated streams and enforce actual expansion limits.
    let actual = 0;
    for (const e of entries.filter(e => !e.isDirectory)) {
      let count = 0;
      const stream = await zip.stream(e.name);
      for await (const chunk of stream) {
        count += chunk.length; actual += chunk.length;
        if (actual > MAX_EXPANDED || count > e.size) throw new Error('ZIP expanded size exceeded');
      }
      if (count !== e.size) throw new Error('Truncated ZIP entry');
    }
  } finally { await zip.close(); }
}
async function download(url, target) {
  const response = await fetch(url, {signal:AbortSignal.timeout(10000), redirect:'error'});
  if (!response.ok || !response.body) throw new Error('Origin HTTP failure');
  const handle = await fs.promises.open(target, 'wx', 0o600);
  const h = crypto.createHash('sha256');
  let length = 0;
  try {
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > MAX_BYTES) throw new Error('Archive too large');
      h.update(chunk);
      await handle.writeFile(chunk);
    }
    if (!length || (response.headers.get('content-length') &&
        Number(response.headers.get('content-length')) !== length)) throw new Error('Incomplete download');
    await handle.sync();
    return {digest:h.digest('hex'), length, fetchedAt:new Date().toISOString()};
  } finally { await handle.close(); }
}
function readGeneration(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'generation.json'), 'utf8'));
    if (data.schema !== SCHEMA || !data.feeds || typeof data.feeds !== 'object') return {schema:SCHEMA, feeds:{}};
    return data;
  } catch { return {schema:SCHEMA, feeds:{}}; }
}
function verifiedFile(dir, agency, entry) {
  if (!entry || entry.identity !== identity(agency) || !/^[a-f0-9]{64}$/.test(entry.digest)) return null;
  try {
    const file = path.join(dir, entry.digest + '.zip');
    const actual = digest(file);
    return actual.digest === entry.digest && actual.length === entry.length ? file : null;
  } catch { return null; }
}
function storeArchive(dir, source, entry) {
  const dest = path.join(dir, entry.digest + '.zip');
  if (fs.existsSync(dest)) {
    try {
      const d = digest(dest);
      if (d.digest === entry.digest && d.length === entry.length) return dest;
    } catch { /* Replace a damaged archive with the validated candidate. */ }
  }
  const tmp = dest + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.copyFileSync(source, tmp, fs.constants.COPYFILE_EXCL);
    syncFile(tmp);
    fs.renameSync(tmp, dest);
    syncFile(dir);
    return dest;
  } finally { fs.rmSync(tmp, {force:true}); }
}
function prune(dir, generation) {
  const keep = new Set(Object.values(generation.feeds).flatMap(f => [f.current?.digest, f.previous?.digest])
    .filter(Boolean).map(d => d + '.zip'));
  const metadataKeep=new Set(Object.values(generation.feeds).flatMap(f=>[f.current?.stopMetadata?.digest,f.previous?.stopMetadata?.digest])
    .filter(d=>typeof d==='string'&&/^[a-f0-9]{64}$/.test(d)).map(d=>'stop-metadata-'+d+'.json'));
  for (const name of fs.readdirSync(dir)) {
    if ((/^stop-metadata-[a-f0-9]{64}\.json$/.test(name)&&!metadataKeep.has(name)) ||
        /^stop-metadata-[a-f0-9]{64}\.json\.[a-f0-9-]+\.tmp$/.test(name) ||
        (/^[a-f0-9]{64}\.zip$/.test(name) && !keep.has(name)) || /^[a-f0-9]{64}\.zip\.[a-f0-9-]+\.tmp$/.test(name) ||
        /^generation\.json\.[a-f0-9-]+\.tmp$/.test(name)) fs.rmSync(path.join(dir,name), {force:true});
  }
}
module.exports = {SCHEMA, identity, cacheDirectory, syncFile, atomicJson, digest, inspectZip,
  download, readGeneration, verifiedFile, storeArchive, prune};
