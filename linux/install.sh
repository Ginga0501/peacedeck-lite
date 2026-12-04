#!/usr/bin/env bash
# PeaceDeck for Linux: one-shot installer.
#   curl -fsSL https://ginga0501.github.io/peacedeck-lite/linux/install.sh | bash
# Works on regular Linux (Ubuntu/Debian/Mint, Fedora, Arch, openSUSE) and on a Chromebook's Linux (Crostini).
# Installs into your home folder; only the apt packages need sudo.
set -euo pipefail

BASE_URL="${PEACEDECK_BASE_URL:-https://ginga0501.github.io/peacedeck-lite/linux}"
CAMILLA_VERSION="v3.0.1"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/peacedeck"
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/peacedeck"
BIN="$DATA/bin"
LOCALBIN="$HOME/.local/bin"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

say()  { printf '\033[38;5;208m●\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m✕\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -ne 0 ] || die "root じゃなくて、ふつうのユーザーで動かしてね（sudo なしで）"

case "$(uname -m)" in
  x86_64)          ARCH=amd64 ;;
  aarch64|arm64)   ARCH=aarch64 ;;
  armv7l)          ARCH=armv7 ;;
  *) die "この CPU ($(uname -m)) はまだ対応してないよ" ;;
esac
say "CPU: $(uname -m)"

# where the other files come from: next to this script when run from a clone, else the website
SRC=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/peacedeck-engine.py" ]; then
  SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi
fetch() {  # fetch <name> <dest>
  if [ -n "$SRC" ]; then cp "$SRC/$1" "$2"; else curl -fsSL "$BASE_URL/$1" -o "$2"; fi
}

# ---------------------------------------------------------------- system packages
# ALSA "default" has to reach the sound server (PipeWire or PulseAudio): that's what the plugin packages do.
PW=""; command -v pipewire >/dev/null 2>&1 && PW=1
say "必要なパッケージを入れるよ（パスワードを聞かれたら入れてね）"
if command -v apt-get >/dev/null; then
  PM=apt
  sudo apt-get update -qq
  sudo apt-get install -y -qq python3 curl ca-certificates alsa-utils libasound2-plugins >/dev/null
  [ -n "$PW" ] && { sudo apt-get install -y -qq pipewire-alsa >/dev/null 2>&1 || true; }
  sudo apt-get install -y -qq libpulse0 >/dev/null 2>&1 || true
elif command -v dnf >/dev/null; then
  PM=dnf
  sudo dnf install -y -q python3 curl alsa-utils alsa-plugins-pulseaudio pulseaudio-libs
  [ -n "$PW" ] && { sudo dnf install -y -q pipewire-alsa || true; }
elif command -v pacman >/dev/null; then
  PM=pacman
  sudo pacman -S --needed --noconfirm python curl alsa-utils alsa-plugins libpulse
  [ -n "$PW" ] && { sudo pacman -S --needed --noconfirm pipewire-alsa || true; }
elif command -v zypper >/dev/null; then
  PM=zypper
  sudo zypper --non-interactive install python3 curl alsa-utils alsa-plugins-pulse libpulse0
  [ -n "$PW" ] && { sudo zypper --non-interactive install pipewire-alsa || true; }
else
  die "パッケージの入れかたがわからないLinuxだった…（apt / dnf / pacman / zypper に対応してるよ）"
fi
say "パッケージOK（$PM）"

mkdir -p "$BIN" "$CONF/ir" "$LOCALBIN" "$UNIT_DIR"

# ---------------------------------------------------------------- CamillaDSP (EQ + hall)
if [ ! -x "$BIN/camilladsp" ]; then
  say "CamillaDSP ${CAMILLA_VERSION} をダウンロード中…"
  tmp="$(mktemp -d)"
  curl -fsSL "https://github.com/HEnquist/camilladsp/releases/download/${CAMILLA_VERSION}/camilladsp-linux-${ARCH}.tar.gz" -o "$tmp/c.tgz"
  tar -xzf "$tmp/c.tgz" -C "$tmp"
  install -m 755 "$(find "$tmp" -type f -name camilladsp | head -n1)" "$BIN/camilladsp"
  rm -rf "$tmp"
fi
"$BIN/camilladsp" --version || die "CamillaDSP が起動できなかった…"

# ---------------------------------------------------------------- librespot (Spotify Connect)
have_librespot() { [ -x "$BIN/librespot" ] && "$BIN/librespot" --help 2>&1 | grep -q -- '--enable-oauth'; }
if ! have_librespot; then
  say "librespot（Spotify Connect）を用意するよ"
  # 1) raspotify's package repo has a prebuilt librespot for amd64/arm64/armhf. We download the .deb
  #    straight from it and take only the binary out (works on any distro, installs no service).
  DEB_ARCH="$ARCH"; [ "$ARCH" = aarch64 ] && DEB_ARCH=arm64; [ "$ARCH" = armv7 ] && DEB_ARCH=armhf
  tmp="$(mktemp -d)"
  if python3 - "$DEB_ARCH" "$tmp" <<'PY'
import io, lzma, re, sys, tarfile, urllib.request
arch, out = sys.argv[1], sys.argv[2]
repo = 'https://dtcooper.github.io/raspotify'
idx = urllib.request.urlopen(f'{repo}/dists/raspotify/main/binary-{arch}/Packages', timeout=30).read().decode()
best = None
for block in idx.split('\n\n'):
    f = dict(re.findall(r'^(\w[\w-]*): (.*)$', block, re.M))
    if f.get('Package') == 'raspotify' and 'Filename' in f:
        key = [int(x) for x in re.findall(r'\d+', f.get('Version', '0'))]
        if best is None or key > best[0]:
            best = (key, f['Filename'])
if not best:
    sys.exit(1)
deb = urllib.request.urlopen(f'{repo}/{best[1]}', timeout=120).read()
assert deb[:8] == b'!<arch>\n'
i = 8
while i < len(deb):
    name = deb[i:i + 16].decode().strip().rstrip('/')
    size = int(deb[i + 48:i + 58].decode().strip())
    body = deb[i + 60:i + 60 + size]
    if name.startswith('data.tar'):
        if name.endswith('.zst'):
            import subprocess
            body = subprocess.run(['zstd', '-dc'], input=body, capture_output=True, check=True).stdout
        with tarfile.open(fileobj=io.BytesIO(body)) as t:
            m = next(m for m in t.getmembers() if m.name.endswith('/librespot') and m.isfile())
            open(f'{out}/librespot', 'wb').write(t.extractfile(m).read())
        sys.exit(0)
    i += 60 + size + (size % 2)
sys.exit(1)
PY
  then
    install -m 755 "$tmp/librespot" "$BIN/librespot"
  fi
  rm -rf "$tmp"
  # 1b) Arch has librespot in its own repos
  if ! have_librespot && [ "$PM" = pacman ]; then
    sudo pacman -S --needed --noconfirm librespot >/dev/null 2>&1 && ln -sf "$(command -v librespot)" "$BIN/librespot" || true
  fi
  # 2) fallback: build it (slow on a Chromebook: 15–40 minutes)
  if ! have_librespot; then
    warn "パッケージから取れなかったので、librespot をビルドするよ。けっこう時間かかる…！"
    case "$PM" in
      apt)    sudo apt-get install -y -qq build-essential pkg-config libasound2-dev libpulse-dev >/dev/null ;;
      dnf)    sudo dnf install -y -q gcc pkgconf-pkg-config alsa-lib-devel pulseaudio-libs-devel ;;
      pacman) sudo pacman -S --needed --noconfirm base-devel pkgconf alsa-lib libpulse ;;
      zypper) sudo zypper --non-interactive install gcc pkg-config alsa-devel libpulse-devel ;;
    esac
    # distro cargo is often too old for librespot (needs Rust 1.85+), so use rustup's
    if ! command -v "$HOME/.cargo/bin/cargo" >/dev/null; then
      curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal >/dev/null
    fi
    "$HOME/.cargo/bin/cargo" install librespot --locked --root "$DATA/cargo"
    install -m 755 "$DATA/cargo/bin/librespot" "$BIN/librespot"
  fi
  have_librespot || die "librespot が用意できなかった…（OAuthログインに対応した新しめの版が必要だよ）"
fi
say "librespot: $("$BIN/librespot" --version 2>/dev/null | head -n1 || echo ok)"

# ---------------------------------------------------------------- the engine + CLI + service
fetch peacedeck-engine.py "$DATA/peacedeck-engine.py"
fetch peacedeck "$LOCALBIN/peacedeck"
chmod 755 "$DATA/peacedeck-engine.py" "$LOCALBIN/peacedeck"

# app-menu launcher: opens PeaceDeck Lite in its own window (Chrome / Chromium / Edge / Brave)
mkdir -p "$HOME/.local/share/applications" "$HOME/.local/share/icons"
if [ -n "$SRC" ]; then cp "$SRC/../icons/icon-192.png" "$HOME/.local/share/icons/peacedeck.png" 2>/dev/null || true
else curl -fsSL "${BASE_URL%/linux}/icons/icon-192.png" -o "$HOME/.local/share/icons/peacedeck.png" || true; fi
cat > "$HOME/.local/share/applications/peacedeck.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=PeaceDeck
Comment=Spotify + EQ + ホール + BTR15
Exec=$LOCALBIN/peacedeck open
Icon=$HOME/.local/share/icons/peacedeck.png
Categories=AudioVideo;Audio;Player;
Terminal=false
StartupWMClass=ginga0501.github.io__peacedeck-lite
EOF
command -v update-desktop-database >/dev/null && update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true

cat > "$UNIT_DIR/peacedeck.service" <<EOF
[Unit]
Description=PeaceDeck Engine (Spotify Connect + EQ + hall)
After=sound.target network-online.target

[Service]
ExecStart=/usr/bin/python3 $DATA/peacedeck-engine.py
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF

# check the generated DSP config before starting
python3 "$DATA/peacedeck-engine.py" --print-config > "$DATA/check.yml"
"$BIN/camilladsp" -c "$DATA/check.yml" >/dev/null || die "CamillaDSP の設定チェックで止まっちゃった。peacedeck log を見せてね"
rm -f "$DATA/check.yml"

systemctl --user daemon-reload
systemctl --user enable --now peacedeck.service
systemctl --user restart peacedeck.service

say "起動を待ってるよ…"
for _ in $(seq 1 20); do
  curl -fsS -o /dev/null http://127.0.0.1:43830/api/state 2>/dev/null && break
  sleep 1
done

echo
say "できたよ！ PeaceDeck Engine が動いてる 🎸"
echo "   1. アプリ一覧の「PeaceDeck」を開く（または peacedeck open）→ 右上の「EQ」"
echo "   2. はじめてだけ「Linux側でSpotifyにログイン」を押す"
echo "   3. 再生先を「PeaceDeck Linux」にすると、EQ とホールがかかるよ"
echo
echo "   困ったら:  peacedeck status / peacedeck log / peacedeck login"
if ! command -v google-chrome >/dev/null 2>&1 && ! command -v google-chrome-stable >/dev/null 2>&1 \
   && ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1 \
   && command -v brave-browser >/dev/null 2>&1; then
  echo "   Braveで開くよ。BTR15の音量を使うには brave://flags/#brave-web-bluetooth-api を Enabled にしてね"
fi
case ":$PATH:" in *":$LOCALBIN:"*) ;; *) echo "   （peacedeck コマンドは、ターミナルを開き直すと使えるよ）";; esac
