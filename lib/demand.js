// Optional, best-effort provider-neutral demand notifications. Never await in a route.
class DemandNotifier {
  constructor({providers = [], fetch = global.fetch, now = Date.now} = {}) {
    this.providers = providers;
    this.fetch = fetch;
    this.now = now;
    this.pending = new Map();
    this.sent = new Map();
    this.busy = false;
    if (providers.length) {
      this.timer = setInterval(() => void this.flush(), 5000);
      this.timer.unref();
    }
  }
  record(codes) {
    for (const stopCode of codes) {
      const provider = this.providers.find(p => stopCode.startsWith(p.prefix) && (!p.pattern || p.pattern.test(stopCode)));
      if (!provider) continue;
      const key = `${provider.url}|${stopCode}`;
      if (this.now() - (this.sent.get(key) ?? -Infinity) < 30000) continue;
      if (!this.pending.has(key) && this.pending.size >= 500) continue;
      this.pending.set(key, {provider, stopCode});
    }
  }
  async flush() {
    if (this.busy || !this.pending.size) return;
    this.busy = true;
    const batches = new Map();
    for (const [key, item] of this.pending) {
      const stops = batches.get(item.provider.url) || [];
      stops.push(item.stopCode);
      batches.set(item.provider.url, stops);
      this.sent.set(key, this.now());
    }
    this.pending.clear();
    for (const [key, at] of this.sent) if (this.now() - at >= 30000) this.sent.delete(key);
    try {
      await Promise.all([...batches].map(async ([url, stops]) => {
        try {
          await this.fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({stops}), signal: AbortSignal.timeout(1000)});
        } catch { /* Optional notification: no immediate retries or public failures. */ }
      }));
    } finally { this.busy = false; }
  }
  close() { clearInterval(this.timer); }
}
let providers = [];
try {
  const configured = JSON.parse(process.env.DEMAND_PROVIDERS || '[]');
  if (Array.isArray(configured)) providers = configured.filter(p =>
    typeof p.prefix === 'string' && p.prefix && typeof p.url === 'string' && /^https?:\/\//.test(p.url))
    .map(p=>({...p,pattern:p.stopPattern?new RegExp(p.stopPattern):null}));
} catch { /* Invalid optional configuration leaves demand disabled. */ }
module.exports = {DemandNotifier, demandNotifier: new DemandNotifier({providers})};
