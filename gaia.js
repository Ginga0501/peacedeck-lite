// FiiO BTR15 volume over Bluetooth LE (GAIA), ported from the Windows PeaceDeck GaiaVolume class.
// Frames: GET  00 0a 04 HH LL        SET 00 0a 04 (HH|0x10) LL value
//         reply 00 0a 84 HH 00 LL [value]  (HH has 0x10 set for a SET acknowledgement)
'use strict';

const Gaia = (() => {
  const SVC = '00001100-d102-11e1-9b23-00025b00a5a5';
  const CMD = '00001101-d102-11e1-9b23-00025b00a5a5';
  const RSP = '00001102-d102-11e1-9b23-00025b00a5a5';
  const ID = { bt: 0x0209, usb: 0x020A, maxVol: 0x0204 };

  let device = null, cmd = null, rsp = null;
  let connected = false, status = '未接続';
  const vals = new Map();
  const listeners = new Set();
  let queue = Promise.resolve();
  let pendingSet = new Map(), setTimer = null, lastSet = 0;
  let pollTimer = null;
  let autoRetry = 0;

  const supported = () => !!(navigator.bluetooth && navigator.bluetooth.requestDevice);
  const fire = () => listeners.forEach(f => { try { f(); } catch (e) { console.error(e); } });
  const setStatus = s => { status = s; fire(); };

  function write(bytes) {
    // GATT allows one operation at a time; chain them.
    queue = queue.then(() => cmd ? cmd.writeValueWithResponse(new Uint8Array(bytes)) : Promise.reject(new Error('未接続')))
      .catch(e => { if (connected) drop('切断: ' + e.message); });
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

  function onDisconnected() { if (connected) drop('切断されたよ'); scheduleReconnect(); }

  async function open(dev) {
    device = dev;
    device.removeEventListener('gattserverdisconnected', onDisconnected);
    device.addEventListener('gattserverdisconnected', onDisconnected);
    setStatus('接続中…');
    const server = await device.gatt.connect();
    const svc = await server.getPrimaryService(SVC);
    cmd = await svc.getCharacteristic(CMD);
    rsp = await svc.getCharacteristic(RSP);
    rsp.addEventListener('characteristicvaluechanged', onNotify);
    await rsp.startNotifications();
    connected = true; autoRetry = 0;
    setStatus('BLE接続');
    [ID.maxVol, ID.bt, ID.usb].forEach(get);
    startPoll();
  }

  // Must be called from a user gesture (button click): Chrome shows its device picker.
  async function connect() {
    if (!supported()) throw new Error('このブラウザはWeb Bluetoothに対応してないみたい');
    const dev = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'FiiO' }, { namePrefix: 'FIIO' }, { namePrefix: 'BTR15' }, { services: [SVC] }],
      optionalServices: [SVC],
    });
    try { await open(dev); }
    catch (e) { drop('つながらなかった: ' + e.message); throw e; }
  }

  // Reconnect to a device picked earlier without the picker (Chrome's getDevices, needs permission persistence).
  async function reconnectKnown() {
    if (!supported() || !navigator.bluetooth.getDevices) return false;
    const list = await navigator.bluetooth.getDevices().catch(() => []);
    const dev = list.find(d => /fiio|btr15/i.test(d.name || ''));
    if (!dev) return false;
    try { await open(dev); return true; } catch (e) { drop('自動接続に失敗: ' + e.message); return false; }
  }

  function scheduleReconnect() {
    if (!device || autoRetry > 5) return;
    const wait = Math.min(60, 3 * 2 ** autoRetry++) * 1000;
    setTimeout(() => { if (!connected && device) open(device).catch(e => { drop('再接続に失敗: ' + e.message); scheduleReconnect(); }); }, wait);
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
    onChange(f) { listeners.add(f); },
  };
})();
