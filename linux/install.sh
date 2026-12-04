#!/usr/bin/env bash
# PeaceDeck for Linux: one-shot installer.
#   curl -fsSL https://ginga0501.github.io/peacedeck-lite/linux/install.sh | bash
# Puts a "PeaceDeck EQ" output in front of your speakers/BTR15 (PipeWire), so every app gets the EQ and hall.
# Works on Linux with PipeWire (Ubuntu 22.10+, Debian 12+, Fedora, Arch, openSUSE…).
# Installs into your home folder; only missing system packages need sudo.
set -euo pipefail

BASE_URL="${PEACEDECK_BASE_URL:-https://ginga0501.github.io/peacedeck-lite/linux}"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}/peacedeck"
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/peacedeck"
LOCALBIN="$HOME/.local/bin"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

say()  { printf '\033[38;5;208m●\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[31m✕\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -ne 0 ] || die "root じゃなくて、ふつうのユーザーで動かしてね（sudo なしで）"

# where the other files come from: next to this script when run from a clone, else the website
SRC=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/peacedeck-engine.py" ]; then
  SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi
fetch() {  # fetch <name> <dest>
  if [ -n "$SRC" ]; then cp "$SRC/$1" "$2"; else curl -fsSL "$BASE_URL/$1" -o "$2"; fi
}

# ---------------------------------------------------------------- system packages
command -v pipewire >/dev/null 2>&1 || die "PipeWire が入ってないみたい。PipeWire で音を出してるLinuxで動かしてね"
need=""
for c in python3 curl pw-cli pw-dump wpctl; do command -v "$c" >/dev/null 2>&1 || need="$need $c"; done
if [ -n "$need" ]; then
  say "足りない道具（$need ）を入れるよ（パスワードを聞かれたら入れてね）"
  if command -v apt-get >/dev/null; then sudo apt-get update -qq && sudo apt-get install -y -qq python3 curl pipewire-bin wireplumber >/dev/null
  elif command -v dnf >/dev/null; then sudo dnf install -y -q python3 curl pipewire-utils wireplumber
  elif command -v pacman >/dev/null; then sudo pacman -S --needed --noconfirm python curl pipewire wireplumber
  elif command -v zypper >/dev/null; then sudo zypper --non-interactive install python3 curl pipewire-tools wireplumber
  else die "足りない道具を入れられなかった…（$need ）"; fi
fi
mkdir -p "$DATA" "$CONF/ir" "$LOCALBIN" "$UNIT_DIR"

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
Description=PeaceDeck Engine (system-wide EQ + hall)
After=pipewire.service wireplumber.service
Wants=pipewire.service wireplumber.service

[Service]
ExecStart=/usr/bin/python3 $DATA/peacedeck-engine.py
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF

rm -rf "$DATA/bin" "$DATA/camilladsp.yml" "$DATA/peacedeck-engine.v1.py"   # leftovers of version 1 (librespot + CamillaDSP)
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
echo "   出力に「PeaceDeck EQ」ができて、パソコンの音ぜんぶにEQとホールがかかるよ"
echo "   アプリ一覧の「PeaceDeck」を開いて（または peacedeck open）→ 右上の「EQ」で調整してね"
echo
echo "   困ったら:  peacedeck status / peacedeck log / peacedeck off（EQを通さない）"
if ! command -v google-chrome >/dev/null 2>&1 && ! command -v google-chrome-stable >/dev/null 2>&1 \
   && ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1 \
   && command -v brave-browser >/dev/null 2>&1; then
  echo "   Braveで開くよ。BTR15の音量を使うには brave://flags/#brave-web-bluetooth-api を Enabled にしてね"
fi
case ":$PATH:" in *":$LOCALBIN:"*) ;; *) echo "   （peacedeck コマンドは、ターミナルを開き直すと使えるよ）";; esac
