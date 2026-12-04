// PeaceDeck Lite <-> PeaceDeck Engine (the Linux side: system-wide EQ + hall through PipeWire).
// The engine listens on http://localhost:43830.
'use strict';

const Engine = {
  base: 'http://localhost:43830',
  state: null,
  online: false,
  async call(path, body) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), body ? 12000 : 3000);
    try {
      const r = await fetch(this.base + path, body
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal }
        : { signal: ctl.signal, cache: 'no-store' });
      const j = await r.json();
      if (!r.ok || !j.ok) throw new Error(j.error || ('engine ' + r.status));
      this.state = j; this.online = true;
      return j;
    } catch (e) {
      if (!body) { this.online = false; this.state = null; }
      throw e;
    } finally { clearTimeout(t); }
  },
  async refresh() { try { await this.call('/api/state'); } catch { /* not installed or not running */ } return this.state; },
  eq(body) { return this.call('/api/eq', body); },
  hall(body) { return this.call('/api/hall', body); },
  route(on) { return this.call('/api/route', { on }); },
};
