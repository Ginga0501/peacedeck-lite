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
ChromebookのLinux（設定 → Linux開発環境）や、ふつうのDebian/Ubuntuで動く「PeaceDeck Engine」。

```
Spotify ─▶ librespot（再生先「PeaceDeck Linux」）─▶ CamillaDSP（ホール＋10バンドEQ）─▶ スピーカー / BTR15
                                  ▲ 操作は PeaceDeck Lite の「EQ」から（http://localhost:43830）
```

### 入れかた
Linuxのターミナルで：

```
curl -fsSL https://ginga0501.github.io/peacedeck-lite/linux/install.sh | bash
```

1. PeaceDeck Lite を開いて、右上の **EQ** → はじめてだけ「ログインする」（Linux側のSpotifyログイン。Premiumが必要）
2. 「ここで鳴らす」で再生先を **PeaceDeck Linux** にする → EQとホールがかかる
3. BTR15の本体音量は今まで通り Lite から（音はChromeOS経由でBTR15に届く）

- 自分のIR（PC版のホールの .wav など）は `~/.config/peacedeck/ir/` に置くと、ホールの一覧に ★ 付きで出ます
- 困ったら `peacedeck status` / `peacedeck log` / `peacedeck login` / `peacedeck restart`
- Chromebookを再起動したあとは、ターミナルを一度開くとLinuxが起きてエンジンも動きます
- 消すときは `peacedeck uninstall`

中身：`linux/peacedeck-engine.py`（Python標準ライブラリだけ）、`linux/install.sh`、`linux/peacedeck`。設定は `~/.config/peacedeck/state.json`。
