#!/usr/bin/env bash
# PeaceDeck for Linux: one-shot installer.
#   curl -fsSL https://ginga0501.github.io/peacedeck-lite/linux/install.sh | bash
# Works on a Chromebook's Linux (Crostini, Debian) and on regular Debian/Ubuntu.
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
command -v apt-get >/dev/null || die "apt がないみたい。Debian / Ubuntu 系のLinuxで動かしてね"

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

# ---------------------------------------------------------------- apt packages
say "必要なパッケージを入れるよ（パスワードを聞かれたら入れてね）"
sudo apt-get update -qq
sudo apt-get install -y -qq python3 curl ca-certificates alsa-utils libasound2-plugins >/dev/null
# libpulse is needed by some librespot builds; the name differs between Debian versions
sudo apt-get install -y -qq libpulse0 >/dev/null 2>&1 || true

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
  # 1) the raspotify apt repo ships a prebuilt librespot for amd64/arm64/armhf.
  #    We only take the binary out of the package: no raspotify service gets installed.
  if [ ! -f /etc/apt/sources.list.d/raspotify.list ]; then
    sudo curl -fsSL https://dtcooper.github.io/raspotify/key.asc -o /usr/share/keyrings/raspotify_key.asc || true
    sudo chmod 644 /usr/share/keyrings/raspotify_key.asc 2>/dev/null || true
    echo 'deb [signed-by=/usr/share/keyrings/raspotify_key.asc] https://dtcooper.github.io/raspotify raspotify main' \
      | sudo tee /etc/apt/sources.list.d/raspotify.list >/dev/null
    sudo apt-get update -qq || true
  fi
  tmp="$(mktemp -d)"
  if (cd "$tmp" && apt-get download raspotify >/dev/null 2>&1); then
    dpkg-deb -x "$tmp"/raspotify_*.deb "$tmp/x"
    lib="$(find "$tmp/x" -type f -name librespot | head -n1)"
    [ -n "$lib" ] && install -m 755 "$lib" "$BIN/librespot"
  fi
  rm -rf "$tmp"
  # 2) fallback: build it (slow on a Chromebook: 15–40 minutes)
  if ! have_librespot; then
    warn "パッケージから取れなかったので、librespot をビルドするよ。けっこう時間かかる…！"
    sudo apt-get install -y -qq build-essential pkg-config libasound2-dev libpulse-dev >/dev/null
    # Debian's own cargo is too old for librespot (needs Rust 1.85+), so use rustup's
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
echo "   1. Chromebook の Chrome で PeaceDeck Lite を開く → 右上の「EQ」"
echo "   2. はじめてだけ「Linux側でSpotifyにログイン」を押す"
echo "   3. 再生先を「PeaceDeck Linux」にすると、EQ とホールがかかるよ"
echo
echo "   困ったら:  peacedeck status / peacedeck log / peacedeck login"
case ":$PATH:" in *":$LOCALBIN:"*) ;; *) echo "   （peacedeck コマンドは、ターミナルを開き直すと使えるよ）";; esac
