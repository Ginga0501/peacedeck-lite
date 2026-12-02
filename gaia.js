// FiiO BTR15 volume over Bluetooth LE (GAIA), ported from the Windows PeaceDeck GaiaVolume class.
// Frames: GET  00 0a 04 HH LL        SET 00 0a 04 (HH|0x10) LL value
//         reply 00 0a 84 HH 00 LL [value]  (HH has 0x10 set for a SET acknowledgement)
'use strict';

const Gaia = (() => {
  const SVC = '00001100-d102-11e1-9b23-00025b00a5a5';
  const CMD = '00001101-d102-11e1-9b23-00025b00a5a5';
  const RSP = '00001102-d102-11e1-9b23-00025b00a5a5';
  const DAT = '00001103-d102-11e1-9b23-00025b00a5a5';
  const ID = { bt: 0x0209, usb: 0x020A, maxVol: 0x0204 };

  let device = null, cmd = null, rsp = null;
  let connected = false, status = '未接続';
  const vals = new Map();
  const listeners = new Set();
  let queue = Promise.resolve();
  let pendingSet = new Map(), setTimer = null, lastSet = 0;
  let pollTimer = null;
  let autoRetry = 0;
  let lastError = '';

  // Services we ask permission for, so a failed lookup can say what the device does expose.
  const DIAG = [0x180a, 0x180f, 0x1844, 0x184e, 0xfe2c, 0xfe03, 0xfd90];
  const short = u => /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/.test(u) ? '0x' + u.slice(4, 8) : u.slice(0, 8) + '…';
  const supported = () => !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
  const fire = () => listeners.forEach(f => { try { f(); } catch (e) { console.error(e); } });
  const setStatus = s => { status = s; fire(); };

  // Some stacks reject write-with-response on the GAIA command characteristic: fall back to without-response.
  let writeMode = 'resp';
  async function rawWrite(data) {
    if (!cmd) throw new Error('未接続');
    if (writeMode === 'noresp') return cmd.writeValueWithoutResponse(data);
    try { return await cmd.writeValueWithResponse(data); }
    catch (e) {
      if (!cmd.properties.writeWithoutResponse || /in progress/i.test(e.message)) throw e;
      await cmd.writeValueWithoutResponse(data);
      writeMode = 'noresp';
    }
  }
  function props() {
    const p = cmd && cmd.properties; if (!p) return '';
    return ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate', 'authenticatedSignedWrites'].filter(k => p[k]).join('/');
  }
  function write(bytes) {
    // GATT allows one operation at a time; chain them.
    queue = queue.then(() => rawWrite(new Uint8Array(bytes)))
      .catch(e => {
        if (!connected || opening || /in progress/i.test(e.message)) return;
        lastError = '書き込みに失敗：' + e.message + '（コマンド特性: ' + (props() || '?') + '）。ChromeOSの設定でBTR15とペア設定し直すと通るかも';
        drop('書き込みに失敗');
      });
    return queue;
  }

  function get(id) { return write([0x00, 0x0a, 0x04, id >> 8, id & 0xff]); }

  function onNotify(e) {
    const b = new Uint8Array(e.target.value.buffer);
    if (b.length < 6 || b[0] !== 0x00 || b[1] !== 0x0a || b[2] !== 0x84 || b[4] !== 0x00) return;
    const id = (b[3] << 8) | b[5];
    if (id & 0x1000) { get(id & ~0x1000); return; }   // SET acknowledged → read it back
    if (b.length < 7) return;
    if (vals.get(id) !== b[6]) { vals.set(id, b[6]); fire(); }
  }

  // Ignore disconnect events we cause ourselves while opening; auto-reconnect only a link that had fully worked.
  function onDisconnected() {
    if (opening) return;
    const was = connected;
    if (was) drop('切断されたよ');
    if (was || autoRetry > 0) scheduleReconnect();
  }

  // Only one open at a time: a second call (button + auto-reconnect) shares the one in flight.
  let opening = null;
  function open(dev) {
    if (opening) return opening;
    opening = openRaw(dev).finally(() => { opening = null; });
    return opening;
  }

  async function openRaw(dev) {
    if (connected && device === dev) return;
    device = dev;
    device.removeEventListener('gattserverdisconnected', onDisconnected);
    device.addEventListener('gattserverdisconnected', onDisconnected);
    const step = async (label, p) => {
      setStatus(label + '…');
      try { return await p(); }
      catch (e) { const err = new Error(label + 'で失敗：' + (e.name ? e.name + ' ' : '') + e.message); err.step = label; err.cause = e; throw err; }
    };
    let server = await step('BLE接続', () => device.gatt.connect());
    let svc;
    try { svc = await server.getPrimaryService(SVC); }
    catch (e) {
      // ChromeOS sometimes serves a stale/partial service list right after connecting: reconnect once and retry.
      setStatus('GAIAを探し直し中…');
      try { device.gatt.disconnect(); } catch { /* ignore */ }
      await new Promise(r => setTimeout(r, 1200));
      server = await step('BLE再接続', () => device.gatt.connect());
      try { svc = await server.getPrimaryService(SVC); }
      catch (e2) {
        const seen = await server.getPrimaryServices().then(l => l.map(x => short(x.uuid)).join(', ')).catch(() => '');
        throw new Error('GAIAが見つからない（「' + (device.name || '名前なし') + '」で見えた窓口: ' + (seen || 'なし') + '）');
      }
    }
    cmd = await step('コマンド特性取得', () => svc.getCharacteristic(CMD));
    rsp = await step('応答特性取得', () => svc.getCharacteristic(RSP));
    // Like the PC app: read the data characteristic first. On an encrypted characteristic this can make the
    // OS start pairing (a ChromeOS pairing prompt may appear).
    try { const dat = await svc.getCharacteristic(DAT); await dat.readValue(); } catch { /* optional */ }
    rsp.addEventListener('characteristicvaluechanged', onNotify);
    await step('通知の登録', () => rsp.startNotifications());
    connected = true; autoRetry = 0; writeMode = 'resp'; lastError = ''; autoHint = '';
    try { localStorage.setItem('pd.btId', device.id); } catch { /* ignore */ }
    setStatus('BLE接続');
    [ID.maxVol, ID.bt, ID.usb].forEach(get);
    startPoll();
  }

  // Must be called from a user gesture (button click): Chrome shows its device picker.
  // all = true lists every nearby BLE device (for when the BTR15 advertises under an unexpected name).
  async function connect(all) {
    if (!supported()) throw new Error('このブラウザはWeb Bluetoothに対応してないみたい');
    if (navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability()))
      throw new Error('Bluetoothがオフか、使えない状態みたい');
    const dev = await navigator.bluetooth.requestDevice(all
      ? { acceptAllDevices: true, optionalServices: [SVC, ...DIAG] }
      : { filters: [{ namePrefix: 'FiiO' }, { namePrefix: 'FIIO' }, { namePrefix: 'Fiio' }, { namePrefix: 'BTR' }, { services: [SVC] }], optionalServices: [SVC, ...DIAG] });
    lastError = '';
    try { await open(dev); }
    catch (e) {
      lastError = e.message; autoRetry = 0;
      if (device === dev) device = null;          // don't auto-retry a device that never worked
      drop('つながらなかった');
      try { dev.gatt.disconnect(); } catch { /* ignore */ }
      throw e;
    }
  }

  // Reconnect on app start to the BTR15 picked earlier, without the picker. Needs Chrome's getDevices()
  // (persistent Web Bluetooth permissions). Returns 'ok' | 'none' (nothing remembered) | 'noapi' | 'failed'.
  let autoHint = '';
  async function reconnectKnown() {
    if (!supported()) return 'noapi';
    if (!navigator.bluetooth.getDevices) {
      autoHint = '開いたときに自動でつなぐには、Chromeで chrome://flags/#enable-web-bluetooth-new-permissions-backend を「Enabled」にして再起動してね';
      fire(); return 'noapi';
    }
    if (opening || connected) return 'ok';
    let list;
    try { list = await navigator.bluetooth.getDevices(); }
    catch (e) { autoHint = '自動接続：覚えた機器を読めなかった（' + e.message + '）'; fire(); return 'failed'; }
    let remembered = ''; try { remembered = localStorage.getItem('pd.btId') || ''; } catch { /* ignore */ }
    const dev = list.find(d => d.id === remembered) || list.find(d => /fiio|btr/i.test(d.name || ''));
    if (!dev) {
      autoHint = '自動接続：覚えているBTR15がまだないよ（Chromeが覚えている機器: ' + (list.map(d => d.name || '名前なし').join(', ') || 'なし') + '）。一度「接続」で選んでから開き直してね';
      fire(); return 'none';
    }
    setStatus('自動接続中…');
    try { await open(dev); return 'ok'; }
    catch (e) {
      try { dev.gatt.disconnect(); } catch { /* ignore */ }
      // Not in range / asleep yet: wait for it to advertise, then connect (up to 60 s).
      if (dev.watchAdvertisements) {
        try {
          const ac = new AbortController();
          setStatus('BTR15を待ってるよ…');
          const onAdv = () => { ac.abort(); dev.removeEventListener('advertisementreceived', onAdv); open(dev).catch(() => drop('未接続')); };
          dev.addEventListener('advertisementreceived', onAdv);
          await dev.watchAdvertisements({ signal: ac.signal });
          setTimeout(() => { if (!connected && !opening) { ac.abort(); dev.removeEventListener('advertisementreceived', onAdv); autoHint = '自動接続：1分待ったけどBTR15が見つからなかった（' + e.message + '）'; drop('未接続'); } }, 60000);
          return 'failed';
        } catch { /* fall through */ }
      }
      autoHint = '自動接続に失敗：' + e.message;
      drop('未接続');
      return 'failed';
    }
  }

  function scheduleReconnect() {
    if (!device || autoRetry > 5) return;
    const wait = Math.min(60, 3 * 2 ** autoRetry++) * 1000;
    setTimeout(() => { if (!connected && !opening && device) open(device).catch(e => { drop('再接続に失敗: ' + e.message); scheduleReconnect(); }); }, wait);
  }

  function drop(why) {
    connected = false; cmd = null;
    try { rsp && rsp.removeEventListener('characteristicvaluechanged', onNotify); } catch { /* ignore */ }
    rsp = null; vals.clear(); stopPoll();
    setStatus(why);
  }

  function disconnect() { const d = device; device = null; drop('未接続'); try { d && d.gatt.disconnect(); } catch { /* ignore */ } }

  // Device buttons don't notify, so re-read every 1.5 s while the page is visible (like the PC app).
  function startPoll() {
    stopPoll();
    pollTimer = setInterval(() => { if (connected && document.visibilityState === 'visible') { get(ID.bt); get(ID.usb); } }, 1500);
  }
  function stopPoll() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }

  // Coalesced: only the newest value per id goes out, at most every 100 ms.
  function set(id, v) {
    v = Math.max(0, Math.min(limit(), Math.round(v)));
    vals.set(id, v); fire();
    pendingSet.set(id, v);
    if (setTimer) return;
    const flush = () => {
      setTimer = null;
      for (const [k, val] of pendingSet) write([0x00, 0x0a, 0x04, (k | 0x1000) >> 8, k & 0xff, val]);
      pendingSet.clear(); lastSet = Date.now();
    };
    setTimer = setTimeout(flush, Math.max(0, 100 - (Date.now() - lastSet)));
  }

  function value(id) { return vals.has(id) ? vals.get(id) : -1; }
  // BTR15 caps volume at its max-volume setting: 20 + 5 * index (index 0..8).
  function limit() { const m = value(ID.maxVol); return m >= 0 && m <= 8 ? 20 + 5 * m : 60; }

  return {
    ID, supported, connect, reconnectKnown, disconnect, set, value, limit,
    get connected() { return connected; }, get status() { return status; },
    get name() { return device ? device.name : ''; },
    get lastError() { return lastError; },
    get autoHint() { return autoHint; },
    onChange(f) { listeners.add(f); },
  };
})();
