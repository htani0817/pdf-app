---
title: pdf-app 外から持ってきたもの
date: 2026-12-13
tags:
  - コーディング/pdf
aliases:
  - pdf-app ORIGIN
---

# 外から持ってきたもの

[[pdf-app-設計]] の段 3 で写したものの出どころ。

## 配布物（vendor/）

| もの | 版 | 元 | ライセンス |
| --- | --- | --- | --- |
| `ui/vendor/pdfjs/`（pdf.min.mjs・pdf.worker.min.mjs・cmaps・standard_fonts・wasm） | pdf.js 6.5.438 | Web 版（releases/pdf-tool/vendor/pdfjs/）から写した。中身は Mozilla の配布物のまま | Apache-2.0（`ui/vendor/pdfjs/LICENSE-pdfjs.txt`） |
| `ui/vendor/pdf-lib/pdf-lib.esm.min.js` | Web 版に入っているもの（版の表記は無し） | Web 版の vendor/pdf-lib/ から写した。中身はそのまま | MIT（`LICENSE-pdf-lib.txt`） |
| `ui/vendor/fontkit/fontkit.mjs` | @pdf-lib/fontkit 1.1.1 ＋ pako 2.1.0 | Web 版の vendor/fontkit/ から写した | MIT（`LICENSE-fontkit.txt`・`LICENSE-pako.txt`） |
| `ui/vendor/fonts/NotoSansJP-Regular.ttf` | Web 版に入っているもの | Web 版の vendor/fonts/ から写した | SIL OFL 1.1（`OFL-NotoSansJP.txt`） |
| `ui/vendor/tesseract/`（本体・worker・core・言語データ eng/jpn） | tesseract.js（core は 7.0.0） | Web 版の vendor/tesseract/ から写した | Apache-2.0（`LICENSE-tesseract.js*.txt`） |

pdf.js を新しくするときは、Mozilla の配布物から 5 つを入れ替え、この表の版を直す。

## Web 版から写したコード（段 3）

元は作者の Web 版の PDF 編集ツール（`releases/pdf-tool/`。最後の commit は 4be70a0・2026-11-30）。Web 版は変えていない。

| アプリ側 | Web 版 | 変えたところ |
| --- | --- | --- |
| `core/lib/*.js`（14 本） | `lib/*.js` | import の道（`../vendor/` → `../../vendor/`）。`lib/pdfjs.js` だけは書き直し、pdf.js の読み込みを `core/pdfjs.js` と共有した。export・geom・text は同じ |
| `core/ui/dialogs.js`・`status.js` | `ui/` | 同じ |
| `core/ui/sign-pad.js` | `ui/sign-pad.js` | import の道 |
| `core/dom.js` | `dom.js` | `h()` の style を cssText で入れる（CSP が style 属性を止めるため） |
| `core/sources.js`・`pdf-out.js` | 同名 | import の道。保存は IPC（`bridge/ipc.js`）で行い、`saveBlob` は使わない |
| `core/merge-state.js`・`page-grid.js`・`split-plan.js`・`thumbs.js`・`zip.js` | 同名 | 同じ（分割・結合の段で使う） |
| `modes/edit/objects.js`・`apply.js`・`ui.js` | `editor/` の同名 | import の道 |
| `modes/edit/tools-*.js` | `editor/tools-*.js` | 文書のバイト列を持たない形に合わせた（`state.bytes` → `state.readBytes()`、`saveBlob` → `ctx.saveBytes`） |
| `modes/edit/state.js` | `editor/state.js` | 書き直し。文書は Rust が持ち、版（元に戻す・やり直す）も Rust が数える |
| `modes/edit/viewer.js` | `editor/viewer.js` | 範囲読み込み（read_range）で開いた pdf.js の文書を描く形に合わせた |
| `modes/edit/editor.js` | `editor/editor.js` | 画面の形を組み替えた（右のインスペクター・浮かぶバー・下の帯・検索の欄）。開く・保存は IPC |

Web 版を直したときは、同じ直しをこちらにも入れるか決める。差を見るときは、上の表の「同じ」のものはそのまま比べられる。

## Web 版から写したコード（段 4）

元は段 3 と同じ（`prd/releases/pdf-tool/`・4be70a0）。Web 版は変えていない。

| アプリ側 | Web 版 | 変えたところ |
| --- | --- | --- |
| `modes/split/split.js` | `page.js`（分割の部分）・`index.html`（`#panel-split`） | 書き直し。ファイルは Rust の文書として開き、書き出しは `split_save`（1 つずつ・ZIP・フォルダ）。ページ数と組の数の上限を外した |
| `modes/merge/merge.js` | `page.js`（結合の部分）・`index.html`（`#panel-merge`） | 書き直し。ファイルは Rust の文書として開き、書き出しは `merge_save`。「一度に 50 個まで」を外した |
| `modes/compare/compare.js` | `compare.js` | 範囲読み込みで開く。「先頭の 300 ページまで」を外し、比べる間は絵を残さない。違いのあるページだけ出し、絵は画面に近づいたときに描く。途中でやめられる |
| `core/blocks-list.js` | `blocks-list.js` | 画像から作った PDF（`doc.image`）も画像として表示する |
| `core/page-grid.js` | `page-grid.js` | Rust の文書（`kind: 'rust'`）にも「名前 · pN」を出す |
| `core/sources.js` | `sources.js` | `registerRust`（Rust の文書を登録。`owned` なら忘れるときに Rust でも閉じる）。`viewDoc` は Rust の文書を範囲読み込みで開く。忘れるときに `doc.gone` を abort する |
| `core/thumbs.js` | `thumbs.js` | 文書が忘れられたら、描きかけのサムネイルを待たずに順番を空ける（`drawUnlessGone`）。古い版の読み出しは断られ、pdf.js の getPage が終わらないまま残るため |

アプリで足したもの（Web 版に無い）: `core/rust-open.js`（Rust の文書として開く・白紙）、`core/ui/progress.js`（Rust の長い処理の進み具合とやめる）。編集の「ページの整理」（`modes/edit/tools-pages.js`）は、pdf-lib で組み直す形から Rust の `organize_pages` に替えた。
