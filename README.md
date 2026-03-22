# HTML Movie Maker

HTML/JS/CSSで作ったアニメーションを、マシン速度に関係なく **フレーム単位で正確に動画化** するツールです。
BGM・効果音（Web Audio API）も含めてそのまま出力できます。

---

## 必要なもの

| ソフト | 確認方法 | 入手先 |
|--------|----------|--------|
| **Node.js** v18以上 | ターミナルで `node -v` | https://nodejs.org |
| **Google Chrome** | 通常インストール済み | https://www.google.com/chrome |
| **ffmpeg** | ターミナルで `ffmpeg -version` | 下記参照 |

### ffmpeg のインストール（Mac）

```bash
# Homebrew を使う場合（推奨）
brew install ffmpeg
```

Homebrew 自体が入っていない場合：

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
```

---

## セットアップ

```bash
# 1. このフォルダへ移動
cd html_movie_maker

# 2. 依存パッケージをインストール（初回のみ）
npm install

# 3. サーバーを起動
node server.js
```

ターミナルに以下が表示されれば起動成功です：

```
 HTML Movie Maker サーバー起動
 http://localhost:3000
 Chrome: /Applications/Google Chrome.app/...
 ffmpeg: ✅
```

ブラウザで **http://localhost:3000** を開いてください。

---

## 使い方

### プロジェクトフォルダごと動画化する（推奨）

画像・音声ファイルを使っているアニメーションはこちら。

1. 画面右の **🖥 CDP** タブを選ぶ
2. **プロジェクトフォルダ** に `index.html` が入ったフォルダのパスを入力
   例：`/Users/yourname/Desktop/myAnimation`
3. スタートボタンがある場合は **トリガーセレクタ** に CSS セレクタを入力
   例：`#startBtn`
4. **時間・FPS・解像度** を設定
5. **サーバーレンダリング実行** をクリック

完了すると **デスクトップに自動保存** されます（`hmm_日時.mp4`）。

### コードを貼り付けて動画化する

外部ファイルを使っていないシンプルなアニメーションはこちら。

1. 中央のエディタに HTML コードを貼り付ける
2. 🖥 CDP タブで設定して実行

---

## 設定項目

| 項目 | 説明 |
|------|------|
| **時間（秒）** | 録画する長さ |
| **FPS** | フレームレート（30 または 60 推奨） |
| **解像度** | 出力動画のサイズ |
| **ビットレート** | 画質。8000000（8Mbps）が標準 |
| **フォーマット** | MP4（H.264）または WebM（VP9） |
| **トリガーセレクタ** | アニメ開始ボタンの CSS セレクタ（例：`#startBtn`、`.play-button`） |

---

## よくある質問

**Q. 音が出ない**
A. BGM に `new Audio()` を使っている場合と、Web Audio API（`AudioContext`）を使っている場合の両方に対応しています。どちらも自動でキャプチャされます。

**Q. ダウンロードリンクが「期限切れ」と表示される**
A. 動画はレンダリング完了と同時に **デスクトップに自動保存** されています（`hmm_日時.mp4`）。そちらをご利用ください。

**Q. 動画が途中で真っ暗になる**
A. 録画時間が短い可能性があります。アニメの全体の長さに合わせて時間を設定してください。

**Q. `ffmpeg: ❌` と表示される**
A. ffmpeg がインストールされていません。上記の手順でインストールしてください。

**Q. Chrome が見つかりませんと表示される**
A. Google Chrome を通常の場所（`/Applications/Google Chrome.app`）にインストールしてください。

---

## 対応している機能

- `requestAnimationFrame` ベースのアニメーション
- `setTimeout` / `setInterval`
- `new Audio()` による BGM / SE
- `AudioContext` による Web Audio API サウンド
- Canvas 2D / WebGL
- 外部画像・音声・動画ファイル（プロジェクトフォルダ指定時）

---

## ライセンス

MIT
