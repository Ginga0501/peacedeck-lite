# PeaceDeck Lite

Chromebook向けの軽量PeaceDeck（PWA）。Windows版PeaceDeckのうち、ChromeOSでも動く部分だけを持ってきたもの。

- **PLAYER**: Spotifyの再生中の曲・シーク・PREV/PLAY/NEXT/SHUF/REP
- **AMP**: FiiO BTR15の本体音量（Web Bluetooth / GAIA、実験的）、Spotify Connectの再生先と音量
- **LIBRARY**: プレイリスト / アルバム / 最近（タップで再生）

EQ・ホール（Equalizer APO）とローカルファイル再生はChromeOSに仕組みがないので入っていません。

## 使い方
1. ChromebookのChromeで GitHub Pages のURLを開く → 右上の「インストール」
2. 設定 → SpotifyのクライアントID（PC版と同じでOK）を入れる
3. Spotify for Developers のアプリ設定で、設定画面に出るURLを Redirect URIs に追加
4. ログイン

トークンやクライアントIDはその端末のブラウザ（localStorage）にだけ保存されます。
