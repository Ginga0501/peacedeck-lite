# PeaceDeck Lite

Chromebook向けの軽量PeaceDeck（PWA）。Windows版PeaceDeckのうち、ChromeOSでも動く部分だけを持ってきたもの。

- **PLAYER**: Spotifyの再生中の曲・シーク・PREV/PLAY/NEXT/SHUF/REP
- **AMP**: FiiO BTR15の本体音量（Web Bluetooth / GAIA、実験的）、Spotify Connectの再生先と音量
- **LIBRARY**: プレイリスト / アルバム / 最近（タップで再生）

ローカルファイル再生は入っていません。EQ・ホールは、ChromebookのLinuxを使う「PeaceDeck Engine」を入れると使えます（下）。

## 使い方
1. ChromebookのChromeで GitHub Pages のURLを開く → 右上の「インストール」
2. 設定 → SpotifyのクライアントID（PC版と同じでOK）を入れる
3. Spotify for Developers のアプリ設定で、設定画面に出るURLを Redirect URIs に追加
4. ログイン

トークンやクライアントIDはその端末のブラウザ（localStorage）にだけ保存されます。

## Linux版（EQ・ホール）
Linuxで動く「PeaceDeck Engine」。PipeWireに **「PeaceDeck EQ」という出力** を作って、本物の出力（BTR15やスピーカー）の手前に挟みます。だから、PeaceDeckのブラウザ再生・Spotifyアプリ・YouTube… **パソコンの音ぜんぶ** にEQとホールがかかります（Windows版のEqualizer APOと同じ考え方）。

```
アプリの音 ─▶ PeaceDeck EQ（ホール＋10バンドEQ、PipeWire filter-chain）─▶ BTR15 / スピーカー
                 ▲ 操作は PeaceDeck Lite の「EQ」から（http://localhost:43830）
```

### 入れかた
ターミナルで：

```
curl -fsSL https://ginga0501.github.io/peacedeck-lite/linux/install.sh | bash
```

PipeWireで音を出しているLinux（Ubuntu 22.10以降、Debian 12以降、Fedora、Arch、openSUSE…）向けです。

- アプリ一覧の **PeaceDeck**（または `peacedeck open`）で開いて、右上の **EQ** で調整
- BTR15がつながっていればBTR15へ、なければいつもの出力へ自動で流します
- 自分のIR（PC版のホールの .wav など）は `~/.config/peacedeck/ir/` に置くと、ホールの一覧に ★ 付きで出ます
- BTR15の本体音量はWeb Bluetooth（BLE）で読みます。USBでつないだままでもOK（最初に一度だけBluetoothでペアリング）。Braveなら `brave://flags/#brave-web-bluetooth-api` を Enabled に
- 困ったら `peacedeck status` / `peacedeck log` / `peacedeck off`（EQを通さず元の出力に戻す）/ `peacedeck on`
- 消すときは `peacedeck uninstall`

中身：`linux/peacedeck-engine.py`（Python標準ライブラリだけ）、`linux/install.sh`、`linux/peacedeck`。設定は `~/.config/peacedeck/state.json`。

> 1.0 は librespot（Linux側のSpotify Connect）＋CamillaDSPでしたが、2025年末からSpotifyが librespot に曲の鍵を渡さなくなり再生できないため、2.0 でこの方式に変えました。
