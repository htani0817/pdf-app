---
title: pdf-app
date: 2026-12-14
tags:
  - コーディング/rust
  - コーディング/pdf
  - プロジェクト/開発中
status: active
related:
  - "[[pdf-app-設計]]"
---

# pdf-app

Windows 向けの PDF 編集アプリです。PDF を開いて書き込む・ページを並べ替える・分割する・結合する・2 つの版を比べる、をひとつの窓でできます。

ファイルはこの PC の中だけで扱い、インターネットにも社内のネットワークにもつなぎません。1GB を超える PDF でも、必要な範囲だけを読み込んで開きます。

> [!NOTE]
> 1.0.0-beta.2 はベータ版です。動作を確かめていない部分は「[動作環境と制限](#動作環境と制限)」にまとめています。

[English summary](#english)

![編集の画面](docs/screenshots/edit.png)

画面の例は、アプリの確認のために作った架空の資料です。

## ダウンロードと起動

1. [Releases](https://github.com/htani0817/pdf-app/releases) から `pdf-app-<バージョン>-windows-x64.zip` をダウンロードします
2. 好きな場所に展開します
3. 展開したフォルダの `pdf-app.exe` を起動します

インストーラーはありません。PDF を `pdf-app.exe` にドラッグするか、「プログラムから開く」で選んでも開けます。

> [!WARNING]
> 実行ファイルにはコード署名をしていないため、初回の起動で「Windows によって PC が保護されました」と表示されることがあります。「詳細情報」→「実行」を押すと起動できます。

## できること

画面の上のタブで、編集・分割・結合・比較を切り替えます。

### 編集

右の「道具」から選びます。書き込んだものは、確定するまで動かしたり消したりできます。元に戻す・やり直す、`Ctrl+S` の上書き保存、`Ctrl+F` の検索にも対応しています。

| 群 | 道具 |
| --- | --- |
| 見る | 閲覧・測定 |
| ページ | ページの整理（回転・削除・並べ替え・白紙やファイルの追加）・切り抜き |
| 書き込む | 注釈（手書き・マーカー・図形・付箋）・テキストと画像・入力と署名（手書きの署名）・フォーム作成 |
| 仕上げ | 透かし・ページ番号・しおり・文書の情報・添付ファイル・平坦化 |
| 守る | パスワード・墨消し・非表示の情報の削除 |
| 変換 | 圧縮・文字の読み取り（OCR。日本語と英語）・書き出し（PNG・JPEG・テキスト） |

![ページの整理](docs/screenshots/organize.png)

### 分割

1 ページずつ・N ページごと・範囲の指定で分けます。ファイルごとに保存するほか、ZIP にまとめたり、フォルダーへ一度に書き出したりできます。分ける数に上限はありません。

![分割](docs/screenshots/split.png)

### 結合

複数の PDF と画像を 1 つにまとめます。ファイルの単位でもページの単位でも、ドラッグで並べ替えられます。画像は A4 の 1 ページにして足します。

![結合](docs/screenshots/merge.png)

### 比較

古い版と新しい版を比べ、違いのあるページだけを出します。増えた文字はピンク、消えた文字は青で示し、ページの見た目の違いにも印を付けます。

![比較](docs/screenshots/compare.png)

### そのほか

| 機能 | 内容 |
| --- | --- |
| 画像を開く | PNG・JPEG などを開くと 1 ページの PDF になる |
| Office のファイルを開く | Word・Excel・PowerPoint のファイルを PDF にして開く。Microsoft 365 か LibreOffice が要る（どちらも同梱しない）。120 秒で終わらなければ止める |
| 自動保存と復旧 | 書き込んだり確定したりすると、少しあとに作業フォルダーへ控えを書く。アプリが途中で落ちても、次に起動したときに「前回の作業が残っています」から戻せる |
| テーマ | Windows の設定に合わせてライトとダークが切り替わる |
| 二重の起動 | 起動中にもう一度 PDF を開くと、今の窓に渡す |

## 通信について

pdf-app は通信をしません。次の 3 つで止めています。

- 画面の CSP で、アプリの中のファイル以外を読み込まない
- Tauri の権限で、画面から使える機能をこのアプリのコマンドだけにする
- WebView2 の起動引数で、更新の確認・プロキシの自動検出などを止める

パケットの記録（pktmon）・接続の監査・DNS のログで、開く・編集・OCR・分割・結合・比較・Office の変換をひととおり行い、外への通信が 0 件であることを確かめています。WebView2 ランタイムそのものの更新は、Microsoft Edge と同じ仕組みで Windows が行います。

## 作業のファイルとアンインストール

作業中のファイルと設定は `%LOCALAPPDATA%\app.pdfapp.desktop` に置きます。

アンインストールは、pdf-app を終了してから、展開したフォルダーと `%LOCALAPPDATA%\app.pdfapp.desktop` を削除します。

## 動作環境と制限

- Windows 10 / 11 の 64 ビット（x64）。Windows 11 で確かめています
- Microsoft Edge WebView2 ランタイム（Windows 11 には最初から入っています）
- 画面の表示は日本語だけです
- Office のファイルの変換は LibreOffice で確かめました。Microsoft 365 で変換する道も入っていますが、Office の入った PC ではまだ動かしていません
- 1GB を超える PDF を結合に足すと、一時的に多くのメモリを使います（7,000 ページ・1GB で約 14GB。約 1 分で下がります）
- パスワードの掛かった Office のファイルは変換できません
- 電子署名（証明書による署名）と PDF/A の書き出しはまだありません

## 不具合の報告

[Issues](https://github.com/htani0817/pdf-app/issues) にお願いします。Windows のバージョン（`winver` で表示されるもの）、操作の手順、出たメッセージがあると調べやすくなります。PDF の中身は送らなくてかまいません。

## 開発者向け

Tauri 2 のアプリです。画面は `ui/` の HTML・CSS・JavaScript（ビルドの道具や npm は使いません）、ファイルの読み書きとページの組み替えは `src-tauri/` の Rust で書いています。

### ビルド

Rust（stable）と、Visual Studio Build Tools の C++（Windows SDK を含む）が必要です。

```powershell
./scripts/build.ps1
```

release 版の exe が `%LOCALAPPDATA%\cargo-target\pdf-app\release\pdf-app.exe` にできます。ビルドの出力は同期フォルダーに載らないよう、`CARGO_TARGET_DIR` で外に出しています。`ui/` は exe に埋め込まれるので、画面を変えたら組み直します。

| スクリプト | 動作 |
| --- | --- |
| `scripts/dev.ps1` | debug 版をビルドして起動する |
| `scripts/build.ps1` | release 版をビルドする |
| `scripts/package.ps1` | release 版から配布用の ZIP（exe・はじめに.txt・licenses/）を作る。版は `src-tauri/tauri.conf.json` から取る |

### テスト

```powershell
cd src-tauri
cargo test
```

ページの組み替え・分割・結合、自動保存と復旧、Office の変換まわりの判断を確かめます。1GB の PDF を使う試しは `--ignored` を付けたときだけ動きます（環境変数 `PDFAPP_BIG` に PDF のパスを入れます）。

### 構成

```text
pdf-app/
├─ ui/                 画面（WebView2）
│  ├─ shell/           窓・タブ・サイドバー・復旧のダイアログ
│  ├─ modes/           編集・分割・結合・比較
│  ├─ core/            PDF の処理（pdf.js・pdf-lib を使う部分）
│  ├─ bridge/          Rust のコマンドを呼ぶ口
│  ├─ styles/          見た目
│  └─ vendor/          pdf.js・pdf-lib・fontkit・tesseract.js・Noto Sans JP
├─ src-tauri/          Rust
│  └─ src/             files（開く・保存）・pages（組み替え・分割・結合）・convert（Office）・recovery（自動保存）・window（窓）
└─ scripts/            ビルドと配布物の作成
```

`ui/core/` の多くは、作者の Web 版の PDF 編集ツールから写したものです。写した元と変えたところは [ui/core/ORIGIN.md](ui/core/ORIGIN.md) にあります。

## ライセンス

[MIT License](LICENSE) です。同梱した部品のライセンスは `ui/vendor/` の各フォルダーにあります（pdf.js・tesseract.js は Apache-2.0、pdf-lib・fontkit・pako は MIT、Noto Sans JP は SIL OFL 1.1）。配布用の ZIP には、exe に入る Rust の部品のライセンスも `licenses/` に入れています。

## English

pdf-app is a PDF editor for Windows built with Tauri 2. It can annotate, write text and images, fill and create forms, redact, add watermarks, page numbers and bookmarks, OCR (Japanese and English), reorganize pages, split, merge and compare two versions of a PDF. It opens files over 1 GB by reading only the ranges it needs. It never connects to the network; this was checked with packet capture and connection auditing. Office files can be converted to PDF when Microsoft 365 or LibreOffice is installed (the Microsoft 365 path is not yet tested). The UI is Japanese only.

Download `pdf-app-<version>-windows-x64.zip` from [Releases](https://github.com/htani0817/pdf-app/releases), extract it and run `pdf-app.exe`. It requires Windows 10/11 x64 and the WebView2 runtime. The executable is not code-signed, so SmartScreen may warn you on first launch. Version 1.0.0-beta.2 is a beta. Licensed under the [MIT License](LICENSE).
