#!/usr/bin/env python3
"""PeaceDeck Engine (Linux): the part of PeaceDeck that only Linux can do.

  every app's sound -> PipeWire virtual sink "PeaceDeck EQ" (HALL convolution + 10-band EQ)
      -> speakers / BTR15   (like Equalizer APO on the Windows PeaceDeck)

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

VERSION = '2.0.0'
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
    'route': True,     # make "PeaceDeck EQ" the default output
    'output': None,    # node.name of the real output; None = BTR15 if present, else the default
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
# PipeWire: a virtual sink "PeaceDeck EQ" (filter-chain) in front of the real output
#
#   apps (Spotify in the browser, YouTube, …) -> [PeaceDeck EQ sink]
#       copy -> dry ──────────────┐
#            -> convolver (hall) ─┴ mixer (dry/wet × preamp) -> 10 × bq_peaking -> BTR15 / speakers
#
# Gains change live (pw-cli set-param). Turning the hall on/off, the room or the seat rebuilds the
# graph: the filter runs in its own small `pipewire -c` process, so only it restarts (~0.5 s gap).
# ----------------------------------------------------------------------------------------------
NODE = 'peacedeck_eq'
CONF_FILE = DATA / 'filter-chain.conf'
GRAPH_RATE = 48000


def sq(v):
    return json.dumps(str(v), ensure_ascii=False)


def db2lin(db):
    return 10 ** (db / 20.0)


def run(args, timeout=5):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except Exception as e:  # missing binary, hang…
        log('run failed', args[0], e)
        return None


def pw_nodes():
    r = run(['pw-dump'], timeout=8)
    if not r or r.returncode:
        return []
    out = []
    try:
        for o in json.loads(r.stdout):
            if not str(o.get('type', '')).endswith('Node'):
                continue
            pr = (o.get('info') or {}).get('props') or {}
            out.append({'id': o['id'], 'name': pr.get('node.name', ''), 'desc': pr.get('node.description') or pr.get('node.nick') or pr.get('node.name', ''),
                        'cls': pr.get('media.class', '')})
    except Exception as e:
        log('pw-dump parse', e)
    return out


def default_sink_name():
    r = run(['wpctl', 'inspect', '@DEFAULT_AUDIO_SINK@'])
    if r and not r.returncode:
        m = re.search(r'node\.name = "([^"]+)"', r.stdout)
        if m:
            return m.group(1)
    return None


def mix_plan(s, rooms):
    """What the graph looks like (structure) and the live control values."""
    eq, hall = s['eq'], s['hall']
    gains = [float(g) for g in eq['gains']] if eq['enabled'] else [0.0] * 10
    room = next((r for r in rooms if r['id'] == hall.get('room')), None)
    use_hall = bool(hall['enabled'] and room and Path(room['file']).exists())
    seat = SEATS.get(hall.get('seat'), SEATS['middle'])
    preamp = 0.0 - max([0.0] + gains) - (3.0 if use_hall else 0.0)
    structure = {'hall': use_hall, 'file': room['file'] if use_hall else None,
                 'channels': room.get('channels', 2) if use_hall else 2,
                 'predelay': seat['predelay'] if use_hall else 0}
    controls = {}
    for ch in 'lr':
        controls[f'mix_{ch}:Gain 1'] = db2lin(preamp + (seat['dry'] if use_hall else 0.0))
        if use_hall:
            controls[f'mix_{ch}:Gain 2'] = db2lin(preamp + seat['wet'] + room['makeup_db'])
        for f, g in zip(EQ_FREQS, gains):
            controls[f'eq_{ch}_{f}:Gain'] = g
    return structure, controls, {'preamp': round(preamp, 2), 'hall_active': use_hall}


def build_conf(structure, controls, target):
    nodes, links = [], []
    for i, ch in enumerate('lr'):
        if structure['hall']:
            nodes.append(f'{{ type = builtin name = copy_{ch} label = copy }}')
            nodes.append(f'{{ type = builtin name = conv_{ch} label = convolver config = {{ filename = {sq(structure["file"])} '
                         f'channel = {i if structure["channels"] != 1 else 0} '
                         f'delay = {int(structure["predelay"] * GRAPH_RATE / 1000)} gain = 1.0 }} }}')
            links += [f'{{ output = "copy_{ch}:Out" input = "mix_{ch}:In 1" }}',
                      f'{{ output = "copy_{ch}:Out" input = "conv_{ch}:In" }}',
                      f'{{ output = "conv_{ch}:Out" input = "mix_{ch}:In 2" }}']
        mc = f'"Gain 1" = {controls[f"mix_{ch}:Gain 1"]:.6f}'
        if structure['hall']:
            mc += f' "Gain 2" = {controls[f"mix_{ch}:Gain 2"]:.6f}'
        nodes.append(f'{{ type = builtin name = mix_{ch} label = mixer control = {{ {mc} }} }}')
        prev = f'mix_{ch}:Out'
        for f in EQ_FREQS:
            nodes.append(f'{{ type = builtin name = eq_{ch}_{f} label = bq_peaking control = {{ "Freq" = {f}.0 "Q" = {EQ_Q} '
                         f'"Gain" = {controls[f"eq_{ch}_{f}:Gain"]:.2f} }} }}')
            links.append(f'{{ output = "{prev}" input = "eq_{ch}_{f}:In" }}')
            prev = f'eq_{ch}_{f}:Out'
    first = ('copy_{}:In' if structure['hall'] else 'mix_{}:In 1')
    ins = ' '.join(sq(first.format(ch)) for ch in 'lr')
    outs = ' '.join(sq(f'eq_{ch}_16000:Out') for ch in 'lr')
    nl = '\n            '
    return f"""# generated by PeaceDeck Engine — edits are overwritten
context.properties = {{ log.level = 0 }}
context.spa-libs = {{
    audio.convert.* = audioconvert/libspa-audioconvert
    support.*       = support/libspa-support
}}
context.modules = [
    {{ name = libpipewire-module-rt flags = [ ifexists nofail ] }}
    {{ name = libpipewire-module-protocol-native }}
    {{ name = libpipewire-module-client-node }}
    {{ name = libpipewire-module-adapter }}
    {{ name = libpipewire-module-filter-chain
        args = {{
            node.description = "PeaceDeck EQ"
            media.name       = "PeaceDeck EQ"
            filter.graph = {{
                nodes = [
            {nl.join(nodes)}
                ]
                links = [
            {nl.join(links)}
                ]
                inputs  = [ {ins} ]
                outputs = [ {outs} ]
            }}
            audio.channels = 2
            audio.position = [ FL FR ]
            capture.props = {{
                node.name   = "{NODE}"
                media.class = Audio/Sink
            }}
            playback.props = {{
                node.name    = "{NODE}.out"
                node.passive = true
                target.object = {sq(target or '')}
                node.dont-reconnect = true
            }}
        }}
    }}
]
"""


class Chain:
    """Runs the filter in its own pipewire process and keeps it pointed at the real output."""

    def __init__(self, engine):
        self.e = engine
        self.proc = None
        self.structure = None
        self.target = None
        self.node_id = None
        self.last_error = ''
        self.lock = threading.RLock()
        self.stopping = False
        self.sinks = []

    def hw_sinks(self):
        return [n for n in pw_nodes() if n['cls'] == 'Audio/Sink' and not n['name'].startswith(NODE)]

    def pick_target(self, sinks):
        names = [n['name'] for n in sinks]
        want = self.e.state.get('output')
        if want in names:
            return want
        for n in sinks:
            if re.search(r'btr15|fiio', n['name'] + n['desc'], re.I):
                return n['name']
        d = default_sink_name()
        if d in names:
            return d
        return names[0] if names else None

    def status(self):
        alive = bool(self.proc and self.proc.poll() is None)
        out = next((n['desc'] for n in self.sinks if n['name'] == self.target), self.target)
        return {'running': alive and self.node_id is not None, 'output': out, 'output_name': self.target,
                'routed': default_sink_name() == NODE, 'error': self.last_error,
                'have_pipewire': bool(shutil.which('pipewire') and shutil.which('pw-cli') and shutil.which('wpctl'))}

    def find_node(self, wait=6.0):
        t0 = time.time()
        while time.time() - t0 < wait:
            for n in pw_nodes():
                if n['name'] == NODE:
                    return n['id']
            time.sleep(0.3)
        return None

    def start(self, structure, controls):
        self.sinks = self.hw_sinks()
        self.target = self.pick_target(self.sinks)
        if not self.target:
            self.last_error = '音の出口（スピーカーやBTR15）が見つからないよ'
            return False
        DATA.mkdir(parents=True, exist_ok=True)
        CONF_FILE.write_text(build_conf(structure, controls, self.target), 'utf-8')
        self.proc = subprocess.Popen(['pipewire', '-c', str(CONF_FILE)], stdout=subprocess.DEVNULL,
                                     stderr=subprocess.PIPE, text=True, errors='replace')
        threading.Thread(target=self._read_err, args=(self.proc,), daemon=True).start()
        self.structure = structure
        self.node_id = self.find_node()
        if self.node_id is None:
            self.last_error = self.last_error or 'EQの仮想スピーカーが立ち上がらなかった…'
            return False
        if self.e.state.get('route', True):
            run(['wpctl', 'set-default', str(self.node_id)])
        self.last_error = ''
        log('filter running: node', self.node_id, '->', self.target, '(hall' if structure['hall'] else '(no hall', ')')
        return True

    def _read_err(self, p):
        for line in p.stderr:
            line = line.rstrip()
            if line:
                log('pipewire:', line)
                if re.search(r'error|fail|E\]', line, re.I):
                    self.last_error = line[-200:]

    def stop(self, restore=True):
        if self.proc and self.proc.poll() is None:
            if restore and default_sink_name() == NODE and self.target:
                tid = next((n['id'] for n in self.hw_sinks() if n['name'] == self.target), None)
                if tid is not None:
                    run(['wpctl', 'set-default', str(tid)])
            self.proc.terminate()
            try:
                self.proc.wait(3)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.proc = None
        self.node_id = None

    def apply(self, structure, controls):
        """Live when only gains changed; rebuild when the graph's shape changed."""
        with self.lock:
            alive = self.proc and self.proc.poll() is None and self.node_id is not None
            if alive and structure == self.structure:
                parts = ' '.join(f'{sq(k)} {v:.6f}' for k, v in controls.items())
                r = run(['pw-cli', 'set-param', str(self.node_id), 'Props', '{ params = [ ' + parts + ' ] }'])
                if r and r.returncode == 0:
                    return
                log('set-param failed, rebuilding', r.stderr if r else '')
            self.stop(restore=False)
            self.start(structure, controls)

    def route(self, on):
        with self.lock:
            if on and self.node_id is not None:
                run(['wpctl', 'set-default', str(self.node_id)])
            elif not on and self.target:
                tid = next((n['id'] for n in self.hw_sinks() if n['name'] == self.target), None)
                if tid is not None:
                    run(['wpctl', 'set-default', str(tid)])

    def supervise(self):
        backoff = 2
        while not self.stopping:
            time.sleep(backoff)
            with self.lock:
                structure, controls, _ = self.e.plan()
                alive = self.proc and self.proc.poll() is None and self.node_id is not None
                sinks = self.hw_sinks()
                self.sinks = sinks
                names = [n['name'] for n in sinks]
                want = self.pick_target(sinks)
                if not alive or (self.target not in names) or (want and want != self.target):
                    self.stop(restore=False)
                    ok = self.start(structure, controls)
                    backoff = 3 if ok else min(30, backoff * 2)
                else:
                    backoff = 3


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
        self.chain = Chain(self)

    def plan(self):
        self.rooms = list_rooms(self.meta)
        structure, controls, self.info = mix_plan(self.state, self.rooms)
        return structure, controls, self.info

    def apply(self):
        save_state(self.state)
        structure, controls, _ = self.plan()
        self.chain.apply(structure, controls)

    def snapshot(self):
        self.plan()
        return {
            'ok': True, 'version': VERSION, 'mode': 'system',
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
            eq['preset'] = next((k for k, v in EQ_PRESETS.items() if v[1] == eq['gains']), 'custom')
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

    def set_route(self, body):
        on = bool(body.get('on', True))
        self.state['route'] = on
        save_state(self.state)
        self.chain.route(on)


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
            elif path == '/api/route':
                self.engine.set_route(body)
            elif path == '/api/restart':
                with self.engine.chain.lock:
                    self.engine.chain.stop(restore=False)
            else:
                return self._json(404, {'ok': False})
            self._json(200, self.engine.snapshot())
        except Exception as e:
            log('api error', e)
            self._json(400, {'ok': False, 'error': str(e)})


def main():
    if '--print-config' in sys.argv:
        st, ctl, _ = mix_plan(load_state(), list_rooms(ensure_irs()))
        sys.stdout.write(build_conf(st, ctl, 'TARGET'))
        return
    engine = Engine()
    Api.engine = engine
    host = os.environ.get('PEACEDECK_HOST', '127.0.0.1')
    srv = ThreadingHTTPServer((host, PORT), Api)
    srv.daemon_threads = True

    def bye(*_):
        engine.chain.stopping = True
        with engine.chain.lock:
            engine.chain.stop()
        os._exit(0)
    signal.signal(signal.SIGTERM, bye)
    signal.signal(signal.SIGINT, bye)
    if '--no-audio' not in sys.argv:
        def boot():
            with engine.chain.lock:
                engine.chain.start(*engine.plan()[:2])
            engine.chain.supervise()
        threading.Thread(target=boot, daemon=True).start()
    log(f'PeaceDeck Engine {VERSION} on http://{host}:{PORT}')
    srv.serve_forever()


if __name__ == '__main__':
    main()
