#!/usr/bin/env python3
"""PeaceDeck Engine (Linux): the part of PeaceDeck that only Linux can do.

  Spotify (librespot, a Spotify Connect device "PeaceDeck Linux")
      -> pipe -> CamillaDSP (HALL convolution + 10-band EQ) -> speakers / BTR15

PeaceDeck Lite (the PWA) talks to this over http://localhost:43830 to change the EQ and hall.
Only the Python standard library is used. State lives in ~/.config/peacedeck/state.json.
"""
import json
import math
import os
import random
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = '1.0.0'
PORT = int(os.environ.get('PEACEDECK_PORT', '43830'))
RATE = 44100
HOME = Path.home()
CONF = Path(os.environ.get('XDG_CONFIG_HOME', HOME / '.config')) / 'peacedeck'
DATA = Path(os.environ.get('XDG_DATA_HOME', HOME / '.local' / 'share')) / 'peacedeck'
CACHE = Path(os.environ.get('XDG_CACHE_HOME', HOME / '.cache')) / 'peacedeck'
BIN = DATA / 'bin'
IR_DIR = DATA / 'ir'           # generated rooms
MY_IR_DIR = CONF / 'ir'        # put your own .wav IRs here (e.g. the ones from the PC version)
STATE_FILE = CONF / 'state.json'
CAMILLA_YML = DATA / 'camilladsp.yml'

ALLOWED_ORIGINS = {'https://ginga0501.github.io'}
ALLOWED_ORIGIN_RE = re.compile(r'^http://(localhost|127\.0\.0\.1)(:\d+)?$')

EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
EQ_Q = 1.41
EQ_PRESETS = {
    'flat':   ('フラット',     [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    'bass':   ('低音マシマシ', [6, 5, 3, 1, 0, 0, 0, 0, 0, 0]),
    'vocal':  ('ボーカル',     [-2, -1, 0, 1, 3, 3, 2, 1, 0, -1]),
    'vshape': ('ドンシャリ',   [5, 4, 2, 0, -2, -2, 0, 2, 4, 5]),
    'iem':    ('IEMやさしめ',  [1, 1, 0, 0, 0, 0, -1, -2, -2, -1]),
    'live':   ('ライブ感',     [3, 2, 1, 0, -1, 0, 2, 3, 2, 1]),
}

# Synthetic rooms (generated once into IR_DIR). rt60 = seconds for the tail to fall 60 dB.
ROOMS = {
    'club':      dict(name='ライブハウス',            rt60=0.9, early=[(7, .55), (13, .40), (19, .30), (31, .22)], width=.6, dark=.45),
    'hall':      dict(name='コンサートホール',        rt60=2.1, early=[(17, .45), (29, .38), (41, .30), (59, .22)], width=.8, dark=.55),
    'arena':     dict(name='アリーナ（武道館っぽく）', rt60=2.8, early=[(31, .42), (53, .34), (79, .26), (113, .18)], width=.9, dark=.65),
    'cathedral': dict(name='大聖堂',                  rt60=4.2, early=[(23, .35), (47, .30), (89, .24), (131, .18)], width=1.0, dark=.75),
}
# Seat = how far back you sit: more room, less direct sound, later first reflection.
SEATS = {
    'front':  dict(name='前のほう', dry=0.0,  wet=-15.0, predelay=4),
    'middle': dict(name='まんなか', dry=-1.0, wet=-10.0, predelay=12),
    'back':   dict(name='うしろ',   dry=-3.5, wet=-6.0,  predelay=24),
}

DEFAULT_STATE = {
    'eq': {'enabled': True, 'preset': 'flat', 'gains': [0] * 10},
    'hall': {'enabled': False, 'room': 'hall', 'seat': 'middle'},
    'device_name': 'PeaceDeck Linux',
    'bitrate': 320,
    'playback_device': 'default',
}


def log(*a):
    print(time.strftime('%H:%M:%S'), *a, file=sys.stderr, flush=True)


# ----------------------------------------------------------------------------------------------
# state
# ----------------------------------------------------------------------------------------------
def load_state():
    s = json.loads(json.dumps(DEFAULT_STATE))
    try:
        saved = json.loads(STATE_FILE.read_text('utf-8'))
        for k, v in saved.items():
            if isinstance(v, dict) and isinstance(s.get(k), dict):
                s[k].update(v)
            else:
                s[k] = v
    except FileNotFoundError:
        pass
    except Exception as e:  # a broken file should never stop the music
        log('state.json could not be read, using defaults:', e)
    g = s['eq'].get('gains') or []
    s['eq']['gains'] = [clamp(float(x), -12, 12) for x in (list(g) + [0] * 10)[:10]]
    return s


def save_state(s):
    CONF.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix('.tmp')
    tmp.write_text(json.dumps(s, ensure_ascii=False, indent=2), 'utf-8')
    tmp.replace(STATE_FILE)


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


# ----------------------------------------------------------------------------------------------
# impulse responses
# ----------------------------------------------------------------------------------------------
def make_ir(path, rt60, early, width, dark, seed):
    """Stereo room impulse response: a few early reflections + a decaying, darkening noise tail.
    Normalised to unit energy per channel so the wet level (dB) means the same for every room."""
    rnd = random.Random(seed)
    n = int(RATE * min(rt60 * 1.15, 5.0))
    k = math.log(1000.0) / (rt60 * RATE)          # amplitude e-folding giving -60 dB at rt60
    chans = []
    for ch in range(2):
        buf = [0.0] * n
        for ms, g in early:
            jitter = rnd.uniform(-1.5, 1.5) * (1 + ch * width)
            i = int((ms + jitter) * RATE / 1000)
            if 0 <= i < n:
                buf[i] += g * (1 if rnd.random() > .3 else -1)
        start = int(early[0][0] * RATE / 1000)
        lp = 0.0
        for i in range(start, n):
            t = (i - start)
            # the tail loses its treble as it decays: one-pole low-pass whose cutoff falls over time
            a = min(0.97, dark * (0.2 + 0.8 * t / n))
            lp = a * lp + (1 - a) * rnd.gauss(0, 1)
            fade_in = min(1.0, t / (RATE * 0.02))
            buf[i] += 0.35 * lp * math.sqrt((1 + a) / (1 - a)) * math.exp(-k * t) * fade_in  # keep RMS while darkening
        e = math.sqrt(sum(x * x for x in buf)) or 1.0
        chans.append([x / e for x in buf])
    peak = max(abs(x) for c in chans for x in c) or 1.0
    scale = min(1.0, 0.98 / peak)  # stored as 16-bit; the gain lost here is re-added via 'gain' below
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(RATE)
        frames = bytearray()
        for l, r in zip(*chans):
            frames += struct.pack('<hh', int(l * scale * 32767), int(r * scale * 32767))
        w.writeframes(bytes(frames))
    return 20 * math.log10(1 / scale)


def ensure_irs():
    meta_file = IR_DIR / 'meta.json'
    try:
        meta = json.loads(meta_file.read_text('utf-8'))
    except Exception:
        meta = {}
    changed = False
    for i, (rid, r) in enumerate(ROOMS.items()):
        p = IR_DIR / f'{rid}.wav'
        if p.exists() and rid in meta:
            continue
        log('making room IR:', r['name'])
        meta[rid] = {'makeup_db': make_ir(p, r['rt60'], r['early'], r['width'], r['dark'], 1000 + i)}
        changed = True
    if changed:
        meta_file.write_text(json.dumps(meta), 'utf-8')
    return meta


def list_rooms(meta):
    rooms = [{'id': rid, 'name': r['name'], 'file': str(IR_DIR / f'{rid}.wav'),
              'makeup_db': meta.get(rid, {}).get('makeup_db', 0.0), 'custom': False} for rid, r in ROOMS.items()]
    if MY_IR_DIR.is_dir():
        for p in sorted(MY_IR_DIR.glob('*.wav')):
            info = wav_info(p) or (2, 0.0)  # float WAVs: Python can't open them, CamillaDSP can
            rooms.append({'id': 'my:' + p.name, 'name': p.stem, 'file': str(p), 'makeup_db': info[1],
                          'custom': True, 'channels': info[0]})
    return rooms


_wav_cache = {}


def wav_info(p):
    """(channels, makeup dB) for your own IR: like the generated rooms, scale it to unit energy so the
    seat's wet level sounds about the same whatever file you drop in."""
    try:
        key = (str(p), p.stat().st_mtime)
        if key in _wav_cache:
            return _wav_cache[key]
        with wave.open(str(p), 'rb') as w:
            ch, sw, n = w.getnchannels(), w.getsampwidth(), w.getnframes()
            raw = w.readframes(min(n, RATE * 10))
        if sw == 2:
            vals = struct.unpack('<%dh' % (len(raw) // 2), raw)
            full = 32768.0
        elif sw == 3:
            vals = [int.from_bytes(raw[i:i + 3], 'little', signed=True) for i in range(0, len(raw), 3)]
            full = 8388608.0
        elif sw == 4:
            vals = struct.unpack('<%di' % (len(raw) // 4), raw)
            full = 2147483648.0
        else:
            return None
        e = math.sqrt(sum((v / full) ** 2 for v in vals) / max(1, ch)) or 1.0
        _wav_cache[key] = (ch, -20 * math.log10(e))
        return _wav_cache[key]
    except Exception:
        return None


# ----------------------------------------------------------------------------------------------
# CamillaDSP config
# ----------------------------------------------------------------------------------------------
def yq(s):
    return json.dumps(str(s), ensure_ascii=False)  # JSON strings are valid YAML strings


def build_config(s, rooms):
    eq, hall = s['eq'], s['hall']
    gains = eq['gains'] if eq['enabled'] else [0] * 10
    room = next((r for r in rooms if r['id'] == hall.get('room')), None)
    use_hall = bool(hall['enabled'] and room and Path(room['file']).exists())
    seat = SEATS.get(hall.get('seat'), SEATS['middle'])
    # keep headroom: never let the EQ push past 0 dBFS, and give the reverb tail some room
    preamp = 0.0 - max([0.0] + list(gains)) - (3.0 if use_hall else 0.0)

    L = []
    L += ['devices:',
          f'  samplerate: {RATE}',
          '  chunksize: 1024',
          '  queuelimit: 4',
          '  capture:',
          '    type: Stdin',
          '    channels: 2',
          '    format: S16LE',
          '  playback:',
          '    type: Alsa',
          '    channels: 2',
          f'    device: {yq(s.get("playback_device") or "default")}',
          '    format: S16LE',
          'filters:',
          '  preamp:',
          '    type: Gain',
          '    parameters:',
          f'      gain: {preamp:.2f}',
          '      inverted: false']
    eq_names = []
    for f, g in zip(EQ_FREQS, gains):
        if abs(g) < 0.05:
            continue
        name = f'eq_{f}'
        eq_names.append(name)
        L += [f'  {name}:', '    type: Biquad', '    parameters:', '      type: Peaking',
              f'      freq: {f}', f'      gain: {g:.2f}', f'      q: {EQ_Q}']
    if use_hall:
        stereo = room.get('channels', 2) != 1
        for ch in (0, 1):
            L += [f'  hall_{ch}:', '    type: Conv', '    parameters:', '      type: Wav',
                  f'      filename: {yq(room["file"])}', f'      channel: {ch if stereo else 0}']
        L += ['  predelay:', '    type: Delay', '    parameters:', f'      delay: {seat["predelay"]}',
              '      unit: ms', '      subsample: false']
        wet = seat['wet'] + room['makeup_db']
        L += ['mixers:',
              '  split:', '    channels:', '      in: 2', '      out: 4', '    mapping:']
        for dest, src in ((0, 0), (1, 1), (2, 0), (3, 1)):
            L += [f'      - dest: {dest}', '        sources:', f'          - channel: {src}',
                  '            gain: 0', '            inverted: false']
        L += ['  join:', '    channels:', '      in: 4', '      out: 2', '    mapping:']
        for dest, (dry_ch, wet_ch) in ((0, (0, 2)), (1, (1, 3))):
            L += [f'      - dest: {dest}', '        sources:',
                  f'          - channel: {dry_ch}', f'            gain: {seat["dry"]:.2f}', '            inverted: false',
                  f'          - channel: {wet_ch}', f'            gain: {wet:.2f}', '            inverted: false']
    L += ['pipeline:']
    if use_hall:
        L += ['  - type: Mixer', '    name: split',
              '  - type: Filter', '    channels: [2]', '    names: [predelay, hall_0]',
              '  - type: Filter', '    channels: [3]', '    names: [predelay, hall_1]',
              '  - type: Mixer', '    name: join']
    L += ['  - type: Filter', '    channels: [0, 1]', '    names: [' + ', '.join(['preamp'] + eq_names) + ']']
    return '\n'.join(L) + '\n', {'preamp': round(preamp, 2), 'hall_active': use_hall}


# ----------------------------------------------------------------------------------------------
# the audio chain: librespot -> os.pipe -> camilladsp
# ----------------------------------------------------------------------------------------------
def find_bin(name):
    p = BIN / name
    if p.exists() and os.access(p, os.X_OK):
        return str(p)
    return shutil.which(name)


class Chain:
    def __init__(self, engine):
        self.e = engine
        self.lib = None
        self.dsp = None
        self.login_url = None
        self.logged_in = False
        self.last_error = ''
        self.lock = threading.Lock()
        self.stopping = False
        self.restarts = 0

    def status(self):
        alive = lambda p: bool(p and p.poll() is None)
        return {'librespot': alive(self.lib), 'camilladsp': alive(self.dsp),
                'login_url': self.login_url, 'logged_in': self.logged_in, 'error': self.last_error,
                'have_librespot': bool(find_bin('librespot')), 'have_camilladsp': bool(find_bin('camilladsp'))}

    def start(self):
        lib, dsp = find_bin('librespot'), find_bin('camilladsp')
        if not lib or not dsp:
            self.last_error = 'librespot か camilladsp が見つからないよ。install.sh をもう一度動かしてね'
            log(self.last_error)
            return False
        CACHE.mkdir(parents=True, exist_ok=True)
        r, w = os.pipe()
        self.dsp = subprocess.Popen([dsp, '-l', 'warn', str(CAMILLA_YML)], stdin=r,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
                                    errors='replace')
        s = self.e.state
        args = [lib, '--name', s.get('device_name') or 'PeaceDeck Linux',
                '--backend', 'pipe', '--device', f'/dev/fd/{w}', '--format', 'S16',
                '--bitrate', str(s.get('bitrate', 320)),
                '--cache', str(CACHE / 'librespot'), '--disable-audio-cache',
                '--disable-discovery', '--volume-ctrl', 'linear', '--initial-volume', '70']
        if not (CACHE / 'librespot' / 'credentials.json').exists():
            # first run: librespot prints "Browse to: https://accounts.spotify.com/..." and waits for the
            # redirect on 127.0.0.1:5588 (ChromeOS forwards that port into the Linux container by itself)
            args.append('--enable-oauth')
        self.lib = subprocess.Popen(args, pass_fds=(w,), stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                    errors='replace')
        os.close(r)
        os.close(w)
        threading.Thread(target=self._read_lib, args=(self.lib,), daemon=True).start()
        threading.Thread(target=self._read_dsp, args=(self.dsp,), daemon=True).start()
        self.last_error = ''
        log('started librespot pid', self.lib.pid, '+ camilladsp pid', self.dsp.pid)
        return True

    def _read_lib(self, p):
        for line in p.stdout:
            line = line.rstrip()
            if not line:
                continue
            m = re.search(r'(https://accounts\.spotify\.com/\S+)', line)
            if m:
                self.login_url = m.group(1)
                self.logged_in = False
                log('Spotify login needed. Open in Chrome:', self.login_url)
                continue
            low = line.lower()
            if 'authenticated as' in low or 'connected to ap' in low or 'country:' in low:
                if not self.logged_in:
                    log('librespot:', line)
                self.logged_in = True
                self.login_url = None
            elif 'error' in low or 'warn' in low:
                log('librespot:', line)
                if 'error' in low:
                    self.last_error = line[-200:]

    def _read_dsp(self, p):
        for line in p.stderr:
            line = line.rstrip()
            if line:
                log('camilladsp:', line)
                if 'error' in line.lower():
                    self.last_error = line[-200:]

    def reload(self):
        """CamillaDSP re-reads its config file on SIGHUP: EQ/hall change without a gap."""
        if self.dsp and self.dsp.poll() is None:
            self.dsp.send_signal(signal.SIGHUP)

    def stop(self):
        for p in (self.lib, self.dsp):
            if p and p.poll() is None:
                p.terminate()
        for p in (self.lib, self.dsp):
            if p:
                try:
                    p.wait(3)
                except subprocess.TimeoutExpired:
                    p.kill()

    def supervise(self):
        backoff = 2
        while not self.stopping:
            with self.lock:
                dead = not (self.lib and self.lib.poll() is None and self.dsp and self.dsp.poll() is None)
                if dead:
                    self.stop()
                    ok = self.start()
                    self.restarts += 1
            time.sleep(backoff if dead else 2)
            backoff = min(30, backoff * 2) if dead else 2


# ----------------------------------------------------------------------------------------------
# engine + HTTP API
# ----------------------------------------------------------------------------------------------
def btr15_on_usb():
    """True when a FiiO BTR15 is plugged in as a USB DAC (its ALSA card shows up)."""
    try:
        return 'BTR15' in Path('/proc/asound/cards').read_text('utf-8', 'replace')
    except OSError:
        return False


class Engine:
    def __init__(self):
        self.state = load_state()
        self.meta = ensure_irs()
        self.rooms = list_rooms(self.meta)
        self.info = {}
        self.write_config()
        self.chain = Chain(self)

    def write_config(self):
        self.rooms = list_rooms(self.meta)
        yml, self.info = build_config(self.state, self.rooms)
        DATA.mkdir(parents=True, exist_ok=True)
        tmp = CAMILLA_YML.with_suffix('.tmp')
        tmp.write_text(yml, 'utf-8')
        tmp.replace(CAMILLA_YML)

    def apply(self):
        save_state(self.state)
        self.write_config()
        self.chain.reload()

    def snapshot(self):
        return {
            'ok': True, 'version': VERSION, 'device_name': self.state.get('device_name'),
            'eq': {**self.state['eq'], 'freqs': EQ_FREQS},
            'eq_presets': [{'id': k, 'name': v[0], 'gains': v[1]} for k, v in EQ_PRESETS.items()],
            'hall': self.state['hall'],
            'rooms': [{'id': r['id'], 'name': r['name'], 'custom': r['custom']} for r in self.rooms],
            'seats': [{'id': k, 'name': v['name']} for k, v in SEATS.items()],
            'dsp': self.info, 'chain': self.chain.status(), 'ir_dir': str(MY_IR_DIR),
            'btr15_usb': btr15_on_usb(),
        }

    def set_eq(self, body):
        eq = self.state['eq']
        if 'enabled' in body:
            eq['enabled'] = bool(body['enabled'])
        if 'preset' in body and body['preset'] in EQ_PRESETS:
            eq['preset'] = body['preset']
            eq['gains'] = list(EQ_PRESETS[body['preset']][1])
        if 'gains' in body:
            g = [clamp(float(x), -12, 12) for x in body['gains']][:10]
            eq['gains'] = g + [0] * (10 - len(g))
            eq['preset'] = next((k for k, v in EQ_PRESETS.items() if v[1] == [round(x) for x in eq['gains']]
                                 and all(x == round(x) for x in eq['gains'])), 'custom')
        if 'band' in body and 'gain' in body:
            i = int(body['band'])
            if 0 <= i < 10:
                eq['gains'][i] = clamp(round(float(body['gain']) * 2) / 2, -12, 12)
                eq['preset'] = 'custom'
        self.apply()

    def set_hall(self, body):
        h = self.state['hall']
        if 'enabled' in body:
            h['enabled'] = bool(body['enabled'])
        if 'room' in body and any(r['id'] == body['room'] for r in list_rooms(self.meta)):
            h['room'] = body['room']
        if 'seat' in body and body['seat'] in SEATS:
            h['seat'] = body['seat']
        self.apply()


class Api(BaseHTTPRequestHandler):
    engine: Engine = None
    server_version = 'PeaceDeckEngine/' + VERSION

    def log_message(self, fmt, *a):
        pass

    def _origin_ok(self):
        o = self.headers.get('Origin')
        return o is None or o in ALLOWED_ORIGINS or bool(ALLOWED_ORIGIN_RE.match(o))

    def _cors(self):
        o = self.headers.get('Origin')
        if o and self._origin_ok():
            self.send_header('Access-Control-Allow-Origin', o)
            self.send_header('Vary', 'Origin')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            self.send_header('Access-Control-Allow-Private-Network', 'true')
            self.send_header('Access-Control-Max-Age', '600')

    def _json(self, code, obj):
        b = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(b)))
        self.send_header('Cache-Control', 'no-store')
        self._cors()
        self.end_headers()
        self.wfile.write(b)

    def do_OPTIONS(self):
        self.send_response(204 if self._origin_ok() else 403)
        self._cors()
        self.send_header('Content-Length', '0')
        self.end_headers()

    def do_GET(self):
        if not self._origin_ok():
            return self._json(403, {'ok': False, 'error': 'origin'})
        if self.path.split('?')[0] in ('/', '/api/state'):
            return self._json(200, self.engine.snapshot())
        self._json(404, {'ok': False})

    def do_POST(self):
        if not self._origin_ok():
            return self._json(403, {'ok': False, 'error': 'origin'})
        try:
            n = int(self.headers.get('Content-Length') or 0)
            body = json.loads(self.rfile.read(min(n, 65536)) or b'{}')
            path = self.path.split('?')[0]
            if path == '/api/eq':
                self.engine.set_eq(body)
            elif path == '/api/hall':
                self.engine.set_hall(body)
            elif path == '/api/restart':
                with self.engine.chain.lock:
                    self.engine.chain.stop()
            else:
                return self._json(404, {'ok': False})
            self._json(200, self.engine.snapshot())
        except Exception as e:
            log('api error', e)
            self._json(400, {'ok': False, 'error': str(e)})


def main():
    if '--print-config' in sys.argv:
        e = load_state()
        sys.stdout.write(build_config(e, list_rooms(ensure_irs()))[0])
        return
    engine = Engine()
    Api.engine = engine
    host = os.environ.get('PEACEDECK_HOST', '127.0.0.1')
    srv = ThreadingHTTPServer((host, PORT), Api)
    srv.daemon_threads = True

    def bye(*_):
        engine.chain.stopping = True
        engine.chain.stop()
        os._exit(0)
    signal.signal(signal.SIGTERM, bye)
    signal.signal(signal.SIGINT, bye)
    if '--no-audio' not in sys.argv:
        threading.Thread(target=engine.chain.supervise, daemon=True).start()
    log(f'PeaceDeck Engine {VERSION} on http://{host}:{PORT}')
    srv.serve_forever()


if __name__ == '__main__':
    main()
