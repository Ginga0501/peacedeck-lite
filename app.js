// PeaceDeck Lite: UI wiring.
'use strict';

const $ = id => document.getElementById(id);
const pref = {
  get(k, d) { try { const v = localStorage.getItem('pd.' + k); return v == null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('pd.' + k, v); } catch { /* ignore */ } },
};

// ---------- toast ----------
let toastTimer;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}
function fail(e) { console.error(e); toast(friendly(e)); }
function friendly(e) {
  if (e && e.reason === 'NO_ACTIVE_DEVICE') return '再生先がないよ。「再生先 ›」から選んでね';
  if (e && e.reason === 'PREMIUM_REQUIRED') return '再生の操作にはSpotify Premiumが必要みたい';
  if (e && e.status === 403) return 'Spotifyに断られちゃった（' + e.message + '）';
  return (e && e.message) || String(e);
}

// ---------- theme ----------
function applyTheme() {
  const t = pref.get('theme', 'auto');
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
}
applyTheme();

const fmt = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const setP = el => el.style.setProperty('--p', ((el.value - el.min) / (el.max - el.min) * 100) + '%');

// =====================================================================
// PLAYER
// =====================================================================
const player = {
  state: null, at: 0, pollTimer: null, artUrl: '', busyUntil: 0,

  async poll() {
    if (!SpotifyApi.loggedIn()) return;
    try {
      const s = await SpotifyApi.api('/me/player', { query: { additional_types: 'episode' } });
      if (Date.now() < this.busyUntil && s && this.state && s.is_playing !== this.state.is_playing) return; // wait for the command to land
      this.state = s; this.at = Date.now();
      this.render();
      if (s && s.device) devices.markActive(s.device.id, s.device.volume_percent);
    } catch (e) { if (e.status !== 401) console.warn('poll', e); }
  },

  start() {
    this.stop();
    if (document.visibilityState !== 'visible') return;
    this.poll();
    this.pollTimer = setInterval(() => this.poll(), 2000);
    this.tick = setInterval(() => this.renderProgress(), 250);
  },
  stop() { clearInterval(this.pollTimer); clearInterval(this.tick); this.pollTimer = null; },

  position() {
    const s = this.state; if (!s || !s.item) return 0;
    return Math.min(s.item.duration_ms, s.progress_ms + (s.is_playing ? Date.now() - this.at : 0));
  },

  render() {
    const s = this.state, item = s && s.item;
    $('npDot').classList.toggle('on', !!(s && s.is_playing));
    $('npState').textContent = s ? (s.is_playing ? 'NOW PLAYING' : 'PAUSED') : 'NOT PLAYING';
    $('npDevice').textContent = (s && s.device ? s.device.name : '再生先') + ' ›';
    if (item) {
      $('npTitle').textContent = item.name;
      const artists = item.artists ? item.artists.map(a => a.name).join(', ') : (item.show && item.show.name) || '';
      const album = item.album ? item.album.name : '';
      $('npSub').textContent = [artists, album].filter(Boolean).join(' · ');
      const imgs = (item.album && item.album.images) || item.images || [];
      const url = imgs.length ? imgs[0].url : '';   // largest: the cover fills half the screen
      if (url !== this.artUrl) {
        this.artUrl = url;
        $('art').innerHTML = url ? `<img alt="" src="${url}">` : '<div class="art-empty">♪</div>';
      }
      document.title = item.name + ' · PeaceDeck Lite';
    } else if (SpotifyApi.loggedIn()) {
      $('npTitle').textContent = '何も再生してないよ';
      $('npSub').textContent = 'ライブラリから選ぶか、Spotifyアプリで再生してね';
      if (this.artUrl) { this.artUrl = ''; $('art').innerHTML = '<div class="art-empty">♪</div>'; }
      document.title = 'PeaceDeck Lite';
    }
    const playing = !!(s && s.is_playing);
    $('playBtn').classList.toggle('lit', playing);
    $('playIcon').textContent = playing ? '❚❚' : '▶';
    $('shufBtn').classList.toggle('on', !!(s && s.shuffle_state));
    const rep = s ? s.repeat_state : 'off';
    $('repBtn').classList.toggle('on', rep !== 'off');
    $('repBtn').textContent = rep === 'track' ? 'ONE' : 'REP';
    tiles.markPlaying(s && s.context && s.context.uri);
    this.renderProgress();
  },

  renderProgress() {
    const s = this.state, dur = s && s.item ? s.item.duration_ms : 0, pos = this.position();
    $('seekFill').style.width = dur ? (pos / dur * 100) + '%' : '0';
    $('seek').setAttribute('aria-valuenow', dur ? Math.round(pos / dur * 100) : 0);
    $('tPos').textContent = fmt(pos); $('tDur').textContent = fmt(dur);
  },

  async cmd(fn, optimistic) {
    if (!SpotifyApi.loggedIn()) { openSettings(); return; }
    if (optimistic && this.state) { optimistic(this.state); this.at = Date.now(); this.render(); this.busyUntil = Date.now() + 1500; }
    try { await fn(); } catch (e) { fail(e); }
    setTimeout(() => this.poll(), 400);
  },
};

$('playBtn').onclick = () => {
  const playing = player.state && player.state.is_playing;
  player.cmd(() => SpotifyApi.api('/me/player/' + (playing ? 'pause' : 'play'), { method: 'PUT' }),
    s => { s.progress_ms = player.position(); s.is_playing = !playing; });
};
$('prevBtn').onclick = () => player.cmd(() => SpotifyApi.api('/me/player/previous', { method: 'POST' }));
$('nextBtn').onclick = () => player.cmd(() => SpotifyApi.api('/me/player/next', { method: 'POST' }));
$('shufBtn').onclick = () => {
  const v = !(player.state && player.state.shuffle_state);
  player.cmd(() => SpotifyApi.api('/me/player/shuffle', { method: 'PUT', query: { state: v } }), s => { s.shuffle_state = v; });
};
$('repBtn').onclick = () => {
  const order = ['off', 'context', 'track'];
  const cur = player.state ? player.state.repeat_state : 'off';
  const next = order[(order.indexOf(cur) + 1) % 3];
  player.cmd(() => SpotifyApi.api('/me/player/repeat', { method: 'PUT', query: { state: next } }), s => { s.repeat_state = next; });
};
function seekTo(frac) {
  const s = player.state; if (!s || !s.item) return;
  const ms = Math.round(Math.max(0, Math.min(1, frac)) * s.item.duration_ms);
  player.cmd(() => SpotifyApi.api('/me/player/seek', { method: 'PUT', query: { position_ms: ms } }), st => { st.progress_ms = ms; });
}
$('seek').addEventListener('pointerdown', e => { const r = e.currentTarget.getBoundingClientRect(); seekTo((e.clientX - r.left) / r.width); });
$('seek').addEventListener('keydown', e => {
  const s = player.state; if (!s || !s.item) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    seekTo((player.position() + (e.key === 'ArrowLeft' ? -10000 : 10000)) / s.item.duration_ms);
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { sheets.close(); return; }
  if (e.target.closest('input, select, textarea, dialog[open]')) return;
  if (e.code === 'Space' && !e.target.closest('button')) { e.preventDefault(); $('playBtn').click(); }
  else if (e.key === 'MediaTrackNext') $('nextBtn').click();
  else if (e.key === 'MediaTrackPrevious') $('prevBtn').click();
});

// =====================================================================
// SPOTIFY CONNECT DEVICES + SPOTIFY VOLUME
// =====================================================================
const devices = {
  list: [], activeId: null,
  async load() {
    if (!SpotifyApi.loggedIn()) return;
    try {
      const j = await SpotifyApi.api('/me/player/devices'); this.list = (j && j.devices) || [];
      // The in-app player can take a few seconds to show up in Spotify's list: add it ourselves meanwhile.
      if (local.id && !this.list.some(d => d.id === local.id)) this.list.unshift({ id: local.id, name: local.name, type: 'Chromebook' });
      this.list.sort((a, b) => (b.id === local.id) - (a.id === local.id));
      this.render();
    }
    catch (e) { console.warn('devices', e); }
  },
  markActive(id, vol) {
    if (id !== this.activeId) { this.activeId = id; this.render(); }
    const sl = $('spVol');
    if (vol != null && document.activeElement !== sl && Date.now() > this.volBusy) { sl.value = vol; setP(sl); }
    sl.disabled = vol == null;
    if (vol != null && Date.now() > this.volBusy) this.vol = vol;
    homeVol.render();
  },
  vol: null,
  volBusy: 0,
  render() {
    const ul = $('devices');
    if (!this.list.length) { ul.innerHTML = '<li class="empty">再生先が見つからないよ。' + (local.note || 'Spotifyアプリを開いてね') + '</li>'; return; }
    ul.innerHTML = '';
    for (const d of this.list) {
      const li = document.createElement('li'), b = document.createElement('button');
      b.type = 'button'; b.className = d.id === this.activeId || d.is_active ? 'on' : '';
      const mine = d.id === local.id;
      b.innerHTML = `<b></b><span>${mine ? 'このChromebook' : d.type}</span>`; b.querySelector('b').textContent = d.name;
      b.onclick = () => player.cmd(() => SpotifyApi.api('/me/player', { method: 'PUT', body: { device_ids: [d.id], play: !!(player.state && player.state.is_playing) } }))
        .then(() => { sheets.close(); setTimeout(() => this.load(), 800); });
      if (mine) b.addEventListener('click', () => local.activate());
      li.appendChild(b); ul.appendChild(li);
    }
  },
};
let spVolTimer;
$('spVol').addEventListener('input', e => {
  setP(e.target); devices.volBusy = Date.now() + 2000; devices.vol = +e.target.value; homeVol.render();
  clearTimeout(spVolTimer);
  spVolTimer = setTimeout(() => SpotifyApi.api('/me/player/volume', { method: 'PUT', query: { volume_percent: e.target.value } }).catch(fail), 150);
});

// =====================================================================
// THIS CHROMEBOOK as a Spotify Connect device (Web Playback SDK, needs Premium)
// =====================================================================
const local = {
  id: null, name: 'PeaceDeck Lite (Chromebook)', sdk: null, note: '', started: false,
  start() {
    if (this.started || !SpotifyApi.loggedIn()) return;
    if (SpotifyApi.canStream() === false) {
      this.note = '設定 → ログアウト → ログインし直すと、このChromebookも再生先に出るよ';
      toast('このChromebookで再生するには、一度ログインし直してね（設定から）');
      return;
    }
    this.started = true;
    window.onSpotifyWebPlaybackSDKReady = () => {
      const p = new Spotify_Player();
      this.sdk = p;
      p.addListener('ready', ({ device_id }) => { this.id = device_id; this.note = ''; devices.load(); });
      p.addListener('not_ready', () => { this.id = null; devices.load(); });
      p.addListener('player_state_changed', () => setTimeout(() => player.poll(), 300));
      p.addListener('authentication_error', ({ message }) => { this.note = 'ログインし直してね'; toast('このChromebookの再生：認証エラー（' + message + '）'); });
      p.addListener('account_error', () => { this.note = 'Chromebookでの再生はSpotify Premiumが必要'; toast(this.note); });
      p.addListener('initialization_error', ({ message }) => { this.note = 'このブラウザでは再生できないみたい'; toast(this.note + '（' + message + '）'); });
      p.addListener('playback_error', ({ message }) => console.warn('playback_error', message));
      p.connect();
    };
    const Spotify_Player = function () {
      return new window.Spotify.Player({
        name: local.name, volume: 1,
        getOAuthToken: cb => SpotifyApi.token().then(cb).catch(fail),
      });
    };
    const sc = document.createElement('script');
    sc.src = 'https://sdk.scdn.co/spotify-player.js';
    sc.onerror = () => { this.started = false; this.note = '再生用の部品を読み込めなかった'; };
    document.head.appendChild(sc);
  },
  // Chrome blocks audio until the page has had a click: call this from the click that starts playback.
  activate() { try { this.sdk && this.sdk.activateElement && this.sdk.activateElement(); } catch { /* ignore */ } },
};

// =====================================================================
// LIBRARY
// =====================================================================
const tiles = {
  tab: pref.get('libTab', 'playlists'), cache: {}, loadedAt: {}, playingUri: null,

  // tab defaults to the visible one; pins call load(false, 'playlists') in the background.
  async load(force, tab = this.tab) {
    const box = $('tiles'), shown = tab === this.tab;
    if (!SpotifyApi.loggedIn()) { if (shown) box.innerHTML = '<p class="empty">Spotifyにログインするとライブラリが出るよ</p>'; return; }
    if (!force && this.cache[tab] && Date.now() - this.loadedAt[tab] < 5 * 60 * 1000) { if (shown) this.render(); return; }
    if (!this.cache[tab] && shown) box.innerHTML = '<p class="empty">読み込み中…</p>';
    try {
      let items = [];
      if (tab === 'playlists') {
        for (let url = '/me/playlists?limit=50'; url && items.length < 200;) {
          const j = await SpotifyApi.api(url); items.push(...j.items.filter(Boolean).map(p => ({
            uri: p.uri, name: p.name, meta: (p.tracks ? p.tracks.total + '曲' : '') + (p.owner ? ' · ' + p.owner.display_name : ''), images: p.images,
          }))); url = j.next;
        }
      } else if (tab === 'albums') {
        for (let url = '/me/albums?limit=50'; url && items.length < 200;) {
          const j = await SpotifyApi.api(url); items.push(...j.items.map(({ album: a }) => ({
            uri: a.uri, name: a.name, meta: a.artists.map(x => x.name).join(', '), images: a.images,
          }))); url = j.next;
        }
      } else {
        const j = await SpotifyApi.api('/me/player/recently-played', { query: { limit: 50 } });
        const seen = new Set();
        for (const { track: t } of j.items) {
          if (!t || seen.has(t.uri)) continue; seen.add(t.uri);
          items.push({ uri: t.uri, track: true, name: t.name, meta: t.artists.map(x => x.name).join(', '), images: t.album.images });
        }
      }
      if (tab === 'playlists') items = plOrder.apply(items);
      this.cache[tab] = items; this.loadedAt[tab] = Date.now();
      if (tab === 'playlists') deck.render();
      if (tab === this.tab) this.render();
    } catch (e) { if (tab === this.tab) box.innerHTML = `<p class="empty"></p>`, box.firstChild.textContent = '読み込めなかった：' + friendly(e); }
  },

  render() {
    const box = $('tiles'), items = this.cache[this.tab] || [];
    if (!items.length) { box.innerHTML = '<p class="empty">ここには何もないみたい</p>'; return; }
    const frag = document.createDocumentFragment();
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'tile'; b.dataset.uri = it.uri;
      const img = it.images && it.images.length ? (it.images.find(i => i.width && i.width <= 300) || it.images[it.images.length - 1] || it.images[0]).url : '';
      b.innerHTML = `<div class="cover">${img ? `<img loading="lazy" decoding="async" alt="" src="${img}">` : ''}</div><div class="name"></div><div class="meta"></div>`;
      b.querySelector('.name').textContent = it.name; b.querySelector('.meta').textContent = it.meta || '';
      b.title = it.name;
      b.onclick = () => { this.play(it); sheets.close(); };
      frag.appendChild(b);
    }
    box.replaceChildren(frag);
    this.markPlaying(this.playingUri);
  },

  play(it) {
    const body = it.track ? { uris: [it.uri] } : { context_uri: it.uri };
    const deviceId = player.state && player.state.device ? null : (local.id || (devices.list[0] && devices.list[0].id));
    if (deviceId === local.id) local.activate();
    player.cmd(() => SpotifyApi.api('/me/player/play', { method: 'PUT', body, query: deviceId ? { device_id: deviceId } : null }));
  },

  markPlaying(uri) {
    this.playingUri = uri;
    document.querySelectorAll('.tile, .pin').forEach(t => t.classList.toggle('playing', !!uri && t.dataset.uri === uri));
  },
};
document.querySelectorAll('.tab').forEach(b => {
  b.classList.toggle('on', b.dataset.tab === tiles.tab);
  b.onclick = () => {
    tiles.tab = b.dataset.tab; pref.set('libTab', tiles.tab);
    document.querySelectorAll('.tab').forEach(x => x.classList.toggle('on', x === b));
    tiles.load();
  };
});
$('libReload').onclick = () => { tiles.load(true); devices.load(); };

// =====================================================================
// AMP: BTR15 volume over Web Bluetooth
// =====================================================================
const defaultAmpNote = $('ampNote').textContent;
const amp = {
  target: pref.get('volTarget', 'bt'),
  presets: { iem: +pref.get('volIem', 25), hp: +pref.get('volHeadphone', 40) },
  id() { return this.target === 'usb' ? Gaia.ID.usb : Gaia.ID.bt; },
  render() {
    const on = Gaia.connected, v = Gaia.value(this.id()), lim = Gaia.limit();
    $('btChip').classList.toggle('on', on);
    $('btChipText').textContent = on ? (Gaia.name || 'BTR15') : 'BTR15 · ' + Gaia.status;
    $('ampSrc').textContent = 'BTR15 · ' + (on ? (this.target === 'usb' ? 'USB' : 'BLE') : '—');
    $('volNum').textContent = on && v >= 0 ? v : '--';
    $('volMax').textContent = lim < 60 ? `/60（上限${lim}）` : '/60';
    const sl = $('volSlider');
    sl.disabled = !on;
    if (on && v >= 0 && document.activeElement !== sl) { sl.value = v; }
    setP(sl);
    ['volDown', 'volUp', 'presetIem', 'presetHp'].forEach(k => { $(k).disabled = !on; });
    $('volConnect').textContent = on ? '切断' : '接続';
    $('presetIem').querySelector('span').textContent = this.presets.iem;
    $('presetHp').querySelector('span').textContent = this.presets.hp;
    $('presetIem').classList.toggle('lit', on && v === Math.min(lim, this.presets.iem));
    $('presetHp').classList.toggle('lit', on && v === Math.min(lim, this.presets.hp));
    document.querySelectorAll('.seg button[data-target]').forEach(b => b.classList.toggle('on', b.dataset.target === this.target));
    const note = $('ampNote');
    if (Gaia.lastError && !on) { note.textContent = '接続エラー：' + Gaia.lastError; note.classList.add('warn'); }
    else if (Gaia.autoHint && !on) { note.textContent = Gaia.autoHint; note.classList.add('warn'); }
    else { note.textContent = defaultAmpNote; note.classList.remove('warn'); }
    $('volScanAll').hidden = on;
    homeVol.render();
    if (!Gaia.supported()) { note.textContent = 'このブラウザはWeb Bluetoothに対応してないよ。ChromebookのChromeで開いてね'; note.classList.add('warn'); $('volConnect').disabled = true; }
  },
  step(d) { const v = Gaia.value(this.id()); if (v >= 0) Gaia.set(this.id(), v + d); },
};
Gaia.onChange(() => amp.render());
async function btConnect(all) {
  try { await Gaia.connect(all); }
  catch (e) {
    if (e.name === 'NotFoundError' && /cancel/i.test(e.message)) return;   // picker closed
    fail(e); amp.render();
  }
}
$('volConnect').onclick = () => { if (Gaia.connected) Gaia.disconnect(); else btConnect(false); };
$('volScanAll').onclick = () => btConnect(true);
$('btChip').onclick = () => { if (Gaia.connected) sheets.open('ampSheet'); else $('volConnect').click(); };
$('volDown').onclick = () => amp.step(-1);
$('volUp').onclick = () => amp.step(1);
$('volSlider').addEventListener('input', e => { setP(e.target); Gaia.set(amp.id(), +e.target.value); });
for (const [btnId, key, prefKey] of [['presetIem', 'iem', 'volIem'], ['presetHp', 'hp', 'volHeadphone']]) {
  const b = $(btnId);
  b.onclick = () => { if (!b.longPressed) Gaia.set(amp.id(), amp.presets[key]); b.longPressed = false; };
  const register = () => {
    const v = Gaia.value(amp.id()); if (v < 0) return;
    amp.presets[key] = v; pref.set(prefKey, v); amp.render();
    toast(`今の音量 ${v} を「${key === 'iem' ? 'IEM' : 'ヘッドホン'}」に登録したよ`);
  };
  b.addEventListener('contextmenu', e => { e.preventDefault(); register(); });
  let lp;
  b.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') lp = setTimeout(() => { b.longPressed = true; register(); }, 600); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(t => b.addEventListener(t, () => clearTimeout(lp)));
}
document.querySelectorAll('.seg button[data-target]').forEach(b => b.onclick = () => { amp.target = b.dataset.target; pref.set('volTarget', amp.target); pref.set('volTargetManual', '1'); amp.render(); homeVol.render(); });

// =====================================================================
// HOME: volume pair, pinned playlists, sheets
// =====================================================================
// Right-click, or long-press on touch, runs fn (and the following click is ignored).
function onHold(el, fn) {
  el.addEventListener('contextmenu', e => { e.preventDefault(); fn(); });
  let t;
  el.addEventListener('pointerdown', e => { if (e.pointerType !== 'mouse') t = setTimeout(() => { el.longPressed = true; fn(); }, 600); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(k => el.addEventListener(k, () => clearTimeout(t)));
}

// The − [n] + on the home screen move the BTR15 when it is connected, otherwise Spotify's own volume.
const homeVol = {
  render() {
    const bt = Gaia.connected, v = bt ? Gaia.value(amp.id()) : devices.vol;
    $('hvVal').textContent = v != null && v >= 0 ? v : '--';
    $('hvLabel').textContent = bt ? 'BTR15' : 'SPOTIFY';
    $('hvDown').disabled = $('hvUp').disabled = !(bt ? v >= 0 : v != null);
  },
  step(d) {
    if (Gaia.connected) { amp.step(d); return; }
    if (devices.vol == null) return;
    const v = Math.max(0, Math.min(100, devices.vol + d * 5));
    devices.vol = v; devices.volBusy = Date.now() + 2000; this.render();
    const sl = $('spVol'); sl.value = v; setP(sl);
    clearTimeout(spVolTimer);
    spVolTimer = setTimeout(() => SpotifyApi.api('/me/player/volume', { method: 'PUT', query: { volume_percent: v } }).catch(fail), 150);
  },
};
$('hvDown').onclick = () => homeVol.step(-1);
$('hvUp').onclick = () => homeVol.step(1);
$('hvNum').onclick = () => sheets.open('ampSheet');

// Playlist order shared with the PC app: its %LOCALAPPDATA%\PeaceDeck\playlist_order.txt (one URI per line).
// Same rule as PlaylistOrder.Apply there: playlists missing from the file come first, then the file's order.
const plOrder = {
  list: (() => { try { return JSON.parse(pref.get('plOrder', '[]')) || []; } catch { return []; } })(),
  apply(items) {
    if (!this.list.length) return items;
    const rank = new Map(); this.list.forEach((u, i) => { if (!rank.has(u)) rank.set(u, i); });
    const fresh = items.filter(x => !rank.has(x.uri));
    const known = items.filter(x => rank.has(x.uri)).sort((a, b) => rank.get(a.uri) - rank.get(b.uri));
    return fresh.concat(known);
  },
  import(text) {
    const uris = text.split(/\r?\n/).map(x => x.trim().replace(/^\uFEFF/, '')).filter(x => x.startsWith('spotify:'));
    if (!uris.length) throw new Error('プレイリストの並び順が入ってないファイルみたい');
    this.list = uris; pref.set('plOrder', JSON.stringify(uris));
    delete tiles.cache.playlists; tiles.load(true, 'playlists');
    return uris.length;
  },
};

// Home playlist deck: all playlists in PC order, 4 per page. Horizontal scroll / swipe flips a page like a
// picture-story show; the ends don't loop, they stretch and spring back (Android 12 style overscroll).
const deck = {
  page: +pref.get('deckPage', 0) || 0,
  acc: 0, lockUntil: 0, stretch: 0, relaxTimer: null,
  items() { return tiles.cache.playlists || []; },
  pages() { return Math.max(1, Math.ceil(this.items().length / 4)); },
  render() {
    const box = $('pins'), items = this.items();
    this.page = Math.min(this.page, this.pages() - 1);
    const track = document.createElement('div'); track.className = 'deck-track'; track.id = 'deckTrack';
    if (!items.length) {
      const pg = document.createElement('div'); pg.className = 'deck-page';
      for (let i = 0; i < 4; i++) pg.insertAdjacentHTML('beforeend', '<div class="pin ghost"><div class="cover"></div><div class="name">&nbsp;</div></div>');
      track.appendChild(pg);
    }
    for (let p = 0; p < this.pages() && items.length; p++) {
      const pg = document.createElement('div'); pg.className = 'deck-page';
      for (const it of items.slice(p * 4, p * 4 + 4)) {
        const b = document.createElement('button'), img = pickImg(it.images);
        b.type = 'button'; b.className = 'pin'; b.dataset.uri = it.uri; b.title = it.name;
        b.innerHTML = `<div class="cover">${img ? `<img alt="" loading="lazy" src="${img}">` : ''}</div><div class="name"></div>`;
        b.querySelector('.name').textContent = it.name;
        b.onclick = () => { if (this.dragged) return; tiles.play(it); };
        pg.appendChild(b);
      }
      track.appendChild(pg);
    }
    box.replaceChildren(track);
    this.place(false);
    tiles.markPlaying(tiles.playingUri);
  },
  place(animate = true) {
    const t = $('deckTrack'); if (!t) return;
    t.style.transition = animate ? '' : 'none';
    t.style.transform = `translateX(calc(${-this.page} * (100% + 24px)))`;
    const dots = $('deckDots'); dots.innerHTML = '';
    const n = this.pages();
    for (let i = 0; i < n && n > 1; i++) dots.insertAdjacentHTML('beforeend', `<i class="${i === this.page ? 'on' : ''}"></i>`);
  },
  go(dir) {
    const next = this.page + dir;
    if (next < 0 || next >= this.pages()) { this.overscroll(dir * 40); return; }
    this.page = next; pref.set('deckPage', next); this.place();
  },
  // Stretch toward the edge being pushed, then spring back once input stops.
  overscroll(amount) {
    const box = $('pins');
    this.stretch = Math.max(-1, Math.min(1, this.stretch + amount / 300));
    const s = this.stretch;
    box.style.transition = 'none';
    box.style.transformOrigin = s > 0 ? 'right center' : 'left center';
    box.style.transform = `scaleX(${1 + Math.abs(s) * 0.08})`;
    box.classList.toggle('glow-l', s < 0); box.classList.toggle('glow-r', s > 0);
    clearTimeout(this.relaxTimer);
    this.relaxTimer = setTimeout(() => this.relax(), 120);
  },
  relax() {
    const box = $('pins');
    this.stretch = 0;
    box.style.transition = 'transform .45s cubic-bezier(.2,.9,.3,1.25)';
    box.style.transform = 'scaleX(1)';
    box.classList.remove('glow-l', 'glow-r');
  },
  wheel(e) {
    const dx = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : (e.shiftKey ? e.deltaY : 0);
    if (!dx) return;
    e.preventDefault();
    const atEdge = (dx < 0 && this.page === 0) || (dx > 0 && this.page === this.pages() - 1);
    if (atEdge) { this.overscroll(dx); this.acc = 0; return; }
    if (Date.now() < this.lockUntil) return;          // swallow the tail of a fling after a flip
    this.acc += dx;
    if (Math.abs(this.acc) >= 60) { this.go(this.acc > 0 ? 1 : -1); this.acc = 0; this.lockUntil = Date.now() + 450; }
  },
};
(() => {
  const box = $('pins');
  box.addEventListener('wheel', e => deck.wheel(e), { passive: false });
  // Touch / mouse drag: follow the finger, flip past 15% of the width.
  let x0 = null, w = 1, id = null;
  box.addEventListener('pointerdown', e => { if (e.button) return; x0 = e.clientX; w = box.clientWidth; id = e.pointerId; deck.dragged = false; });
  box.addEventListener('pointermove', e => {
    if (x0 === null || e.pointerId !== id) return;
    const dx = e.clientX - x0;
    if (!deck.dragged && Math.abs(dx) < 8) return;
    if (!deck.dragged) { deck.dragged = true; try { box.setPointerCapture(id); } catch { /* ignore */ } }
    const t = $('deckTrack');
    const atEdge = (dx > 0 && deck.page === 0) || (dx < 0 && deck.page === deck.pages() - 1);
    if (atEdge) { deck.stretch = 0; deck.overscroll(-dx * 0.6); return; }
    t.style.transition = 'none';
    t.style.transform = `translateX(calc(${-deck.page} * (100% + 24px) + ${dx}px))`;
  });
  const end = e => {
    if (x0 === null || e.pointerId !== id) return;
    const dx = e.clientX - x0; x0 = null;
    if (!deck.dragged) return;
    if (Math.abs(dx) > w * 0.15 && !((dx > 0 && deck.page === 0) || (dx < 0 && deck.page === deck.pages() - 1))) deck.go(dx < 0 ? 1 : -1);
    else deck.place();
    deck.relax();
    setTimeout(() => { deck.dragged = false; }, 0);
  };
  box.addEventListener('pointerup', end); box.addEventListener('pointercancel', end);
})();
function pickImg(images) { return images && images.length ? (images.find(i => i.width && i.width <= 300) || images[0]).url : ''; }

const sheets = {
  open(id) { this.close(); $(id).hidden = false; if (id === 'libSheet') tiles.load(); if (id === 'devSheet') devices.load(); if (id === 'eqSheet') eqUi.open(); },
  close() { document.querySelectorAll('.sheet-pane').forEach(p => { p.hidden = true; }); },
};
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => sheets.close());
$('libOpen').onclick = () => sheets.open('libSheet');
$('npDevice').onclick = () => sheets.open('devSheet');

// =====================================================================
// EQ + HALL (PeaceDeck Engine in the Chromebook's Linux)
// =====================================================================
const eqUi = {
  timer: null, busy: 0,
  async open() { this.render(); await Engine.refresh(); this.render(); clearInterval(this.timer); this.timer = setInterval(() => this.tick(), 3000); },
  async tick() {
    if ($('eqSheet').hidden || document.visibilityState !== 'visible') { clearInterval(this.timer); this.timer = null; return; }
    if (Date.now() < this.busy) return;
    const wasIn = Engine.state && Engine.state.chain.logged_in;
    await Engine.refresh(); this.render();
    if (!wasIn && Engine.state && Engine.state.chain.logged_in) { toast('Linux側のSpotifyにログインしたよ！'); setTimeout(() => devices.load(), 2000); }
  },
  device() { const n = Engine.state && Engine.state.device_name; return n ? devices.list.find(d => d.name === n) : null; },
  chip() {
    $('eqChip').classList.toggle('on', Engine.online);
    if (!Engine.online) return;
    pref.set('engine', '1');
    // The Linux side can see whether the BTR15 is plugged in as a USB DAC: then the volume that matters is its USB volume.
    const usb = !!Engine.state.btr15_usb;
    if (pref.get('volTargetManual', '') !== '1' && amp.target !== (usb ? 'usb' : 'bt')) {
      amp.target = usb ? 'usb' : 'bt'; pref.set('volTarget', amp.target); amp.render(); homeVol.render();
    }
  },
  // Only look for the engine on its own once it has been found before: the first look can make Chrome ask
  // about local network access, which should only happen when you open EQ yourself.
  probe() { if (pref.get('engine', '') === '1') Engine.refresh().then(() => this.chip()); },
  render() {
    this.chip();
    const st = Engine.state;
    $('eqOff').hidden = !!st; $('eqOn').hidden = !st;
    if (!st) { $('eqSrc').textContent = 'Linux · みつからない'; return; }
    const ch = st.chain;
    $('eqSrc').textContent = 'Linux · ' + (ch.camilladsp && ch.librespot ? (ch.logged_in ? '準備OK' : 'ログイン待ち') : '起動中…');
    $('eqLogin').hidden = !ch.login_url;
    // where Spotify is playing right now
    const mine = this.device(), active = devices.list.find(d => d.id === devices.activeId || d.is_active);
    const here = mine && active && mine.id === active.id;
    $('eqRoute').textContent = here ? '「' + st.device_name + '」で再生中。EQ・ホールが効いてるよ'
      : '再生先が「' + st.device_name + '」のときだけ効くよ' + (active ? '（今は ' + active.name + '）' : '');
    $('eqHere').hidden = !!here;
    // EQ
    const eq = st.eq;
    $('eqToggle').textContent = eq.enabled ? 'ON' : 'OFF'; $('eqToggle').classList.toggle('on', eq.enabled);
    $('eqPre').textContent = 'PREAMP ' + (st.dsp.preamp || 0).toFixed(1) + ' dB';
    const pr = $('eqPresets');
    if (pr.childElementCount !== st.eq_presets.length) {
      pr.innerHTML = '';
      for (const p of st.eq_presets) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'tab'; b.dataset.id = p.id; b.textContent = p.name;
        b.onclick = () => this.send(() => Engine.eq({ preset: p.id, enabled: true })); pr.appendChild(b);
      }
    }
    pr.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.id === eq.preset));
    const box = $('eqBands');
    if (box.childElementCount !== eq.freqs.length) {
      box.innerHTML = '';
      eq.freqs.forEach((f, i) => {
        const col = document.createElement('label'); col.className = 'band';
        col.innerHTML = '<b></b><input type="range" min="-12" max="12" step="0.5"><span></span>';
        col.querySelector('span').textContent = f >= 1000 ? (f / 1000) + 'k' : f;
        const r = col.querySelector('input'); r.setAttribute('aria-label', (f >= 1000 ? f / 1000 + 'kHz' : f + 'Hz'));
        let t;
        r.addEventListener('input', () => {
          this.busy = Date.now() + 1500; this.paintBand(col, +r.value);
          clearTimeout(t); t = setTimeout(() => this.send(() => Engine.eq({ band: i, gain: +r.value })), 120);
        });
        r.addEventListener('dblclick', () => { r.value = 0; r.dispatchEvent(new Event('input')); });
        box.appendChild(col);
      });
    }
    [...box.children].forEach((col, i) => {
      const r = col.querySelector('input');
      if (document.activeElement !== r || Date.now() > this.busy) r.value = eq.gains[i];
      r.disabled = !eq.enabled; this.paintBand(col, +r.value);
    });
    // HALL
    const h = st.hall;
    $('hallToggle').textContent = h.enabled ? 'ON' : 'OFF'; $('hallToggle').classList.toggle('on', h.enabled);
    const rooms = $('hallRooms');
    if (rooms.dataset.sig !== st.rooms.map(r => r.id).join('|')) {
      rooms.dataset.sig = st.rooms.map(r => r.id).join('|'); rooms.innerHTML = '';
      for (const r of st.rooms) {
        const b = document.createElement('button'); b.type = 'button'; b.className = 'tab'; b.dataset.id = r.id; b.textContent = (r.custom ? '★ ' : '') + r.name;
        b.onclick = () => this.send(() => Engine.hall({ room: r.id, enabled: true })); rooms.appendChild(b);
      }
    }
    rooms.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', h.enabled && b.dataset.id === h.room));
    const seats = $('hallSeats');
    if (seats.childElementCount !== st.seats.length) {
      seats.innerHTML = '';
      for (const s of st.seats) {
        const b = document.createElement('button'); b.type = 'button'; b.dataset.id = s.id; b.textContent = s.name; b.setAttribute('role', 'radio');
        b.onclick = () => this.send(() => Engine.hall({ seat: s.id })); seats.appendChild(b);
      }
    }
    seats.querySelectorAll('button').forEach(b => { const on = b.dataset.id === h.seat; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); b.disabled = !h.enabled; });
    const err = ch.error || (!ch.have_librespot || !ch.have_camilladsp ? '部品が足りないみたい。install.sh をもう一度動かしてね' : '');
    $('eqErr').hidden = !err; $('eqErr').textContent = err;
  },
  paintBand(col, v) {
    const r = col.querySelector('input');
    r.style.setProperty('--p', ((v + 12) / 24 * 100) + '%');
    col.querySelector('b').textContent = (v > 0 ? '+' : '') + (Number.isInteger(v) ? v : v.toFixed(1));
    col.classList.toggle('lit', v !== 0);
  },
  async send(fn) {
    this.busy = Date.now() + 1500;
    try { await fn(); } catch (e) { fail(new Error('Linux側に届かなかった…（' + e.message + '）')); await Engine.refresh(); }
    this.busy = 0; this.render();
  },
};
$('eqChip').onclick = () => sheets.open('eqSheet');
$('eqRetry').onclick = () => eqUi.open().then(() => { if (!Engine.online) toast('まだ見つからないよ…'); });
$('eqInstall').onclick = () => navigator.clipboard && navigator.clipboard.writeText($('eqInstall').textContent).then(() => toast('コピーしたよ'));
$('eqToggle').onclick = () => eqUi.send(() => Engine.eq({ enabled: !Engine.state.eq.enabled }));
$('hallToggle').onclick = () => eqUi.send(() => Engine.hall({ enabled: !Engine.state.hall.enabled }));
$('eqLoginBtn').onclick = () => { const u = Engine.state && Engine.state.chain.login_url; if (u) window.open(u, '_blank', 'noopener'); };
$('eqHere').onclick = async () => {
  await devices.load();
  const d = eqUi.device();
  if (!d) { toast(Engine.state && Engine.state.chain.logged_in ? 'Spotifyの一覧にまだ出てないよ。少し待ってね' : '先にLinux側でSpotifyにログインしてね'); return; }
  await player.cmd(() => SpotifyApi.api('/me/player', { method: 'PUT', body: { device_ids: [d.id], play: true } }));
  setTimeout(() => { devices.load().then(() => eqUi.render()); }, 1200);
};

// =====================================================================
// SETTINGS + AUTH
// =====================================================================
function openSettings() {
  $('clientIdInput').value = SpotifyApi.clientId();
  $('redirectUri').textContent = SpotifyApi.redirectUri();
  $('themeSel').value = pref.get('theme', 'auto');
  renderAuth(); renderOrderState();
  $('settings').showModal();
}
function renderAuth() {
  $('authState').textContent = SpotifyApi.loggedIn() ? 'ログイン中' + (userName ? '：' + userName : '') : 'まだログインしてないよ';
  $('logoutBtn').disabled = !SpotifyApi.loggedIn();
}
$('settingsBtn').onclick = openSettings;
$('orderFile').onchange = async e => {
  const f = e.target.files && e.target.files[0]; e.target.value = '';
  if (!f) return;
  try { const n = plOrder.import(await f.text()); renderOrderState(); toast('PC版の並び順を読み込んだよ（' + n + '件）'); }
  catch (err) { fail(err); }
};
$('orderReset').onclick = () => { plOrder.list = []; pref.set('plOrder', '[]'); renderOrderState(); delete tiles.cache.playlists; tiles.load(true, 'playlists'); };
function renderOrderState() { $('orderState').textContent = plOrder.list.length ? '読み込み済み（' + plOrder.list.length + '件）' : 'まだ読み込んでないよ（Spotifyの順で表示中）'; }
$('themeSel').onchange = e => { pref.set('theme', e.target.value); applyTheme(); };
$('clientIdInput').onchange = e => SpotifyApi.setClientId(e.target.value);
$('redirectUri').onclick = () => navigator.clipboard && navigator.clipboard.writeText(SpotifyApi.redirectUri()).then(() => toast('コピーしたよ'));
$('loginBtn').onclick = () => { SpotifyApi.setClientId($('clientIdInput').value); SpotifyApi.login().catch(fail); };
$('logoutBtn').onclick = () => { SpotifyApi.logout(); userName = ''; $('userName').textContent = ''; renderAuth(); player.state = null; player.render(); tiles.cache = {}; tiles.load(); };

let userName = '';
async function loadUser() {
  try { const me = await SpotifyApi.api('/me'); userName = me.display_name || me.id; $('userName').textContent = userName; }
  catch (e) { console.warn('me', e); }
}

// ---------- install (PWA) ----------
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('installBtn').hidden = false; });
$('installBtn').onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $('installBtn').hidden = true; };
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});

// ---------- lifecycle: nothing polls while hidden ----------
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { player.start(); tiles.load(); devices.load(); if (!Gaia.connected) Gaia.reconnectKnown(); eqUi.probe(); }
  else player.stop();
});
setInterval(() => { if (document.visibilityState === 'visible') devices.load(); }, 15000);

(async function boot() {
  amp.render(); deck.render();
  try { if (await SpotifyApi.handleRedirect()) toast('Spotifyにログインしたよ！'); }
  catch (e) { fail(e); }
  if (SpotifyApi.loggedIn()) {
    loadUser(); player.start(); devices.load(); tiles.load(false, 'playlists'); local.start();
  } else {
    player.render();
    $('npTitle').textContent = 'Spotifyにログインしてね';
    $('npSub').textContent = '右上の 設定 から';
  }
  Gaia.reconnectKnown();
  eqUi.probe();
})();
