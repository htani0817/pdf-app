/* 画面の組み立て。窓・ツールバー・置く操作・起動時に渡されたファイルを、今のモード（編集・分割・結合・比較）につなぐ。 */
import { startupFiles, listen, devLog, pickOpen, pickOpenMany, pageSizes } from '../bridge/ipc.js';
import { setupWindow, revealWindow } from './window.js';
import { offerRecovery, guardClose } from './recover.js';
import { createEditor } from '../modes/edit/editor.js';
import { createSplit } from '../modes/split/split.js';
import { createMerge } from '../modes/merge/merge.js';
import { createCompare } from '../modes/compare/compare.js';
import { registerRust } from '../core/sources.js';
import { announce, isBusy, withBusy } from '../core/ui/status.js';

const $ = (id) => document.getElementById(id);
const app = $('app');
const canvas = $('canvas');

/* 画面側で起きたエラーは、開発中はログに出す（リリースでは devLog が何もしない） */
addEventListener('error', (e) => devLog(`エラー: ${e.message} (${e.filename}:${e.lineno})`));
addEventListener('unhandledrejection', (e) => devLog(`エラー: ${e.reason?.stack || e.reason}`));

const editor = createEditor({ onSendTo: sendFromEditor });
const split = createSplit($('view-split'), {
  // 分割の結果を結合へ送る
  onSendToMerge: (list) => { merge.addPages(list); setMode('merge'); },
});
const merge = createMerge($('view-merge'));
const compare = createCompare($('view-compare'));

/* ===== モード ===== */
const mode = () => app.dataset.mode;

function setMode(m) {
  if (m === mode()) return;
  if (isBusy()) { announce('いまの作業が終わってから切り替えてください'); return; }
  app.dataset.mode = m;
  for (const b of $('segment').querySelectorAll('button')) b.setAttribute('aria-selected', String(b.dataset.mode === m));
  for (const id of ['split', 'merge', 'compare']) $(`view-${id}`).hidden = id !== m;
  placeSegmentThumb();
}

$('segment').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (b) setMode(b.dataset.mode);
});

/* 編集の画面の「分割へ」「結合へ」。編集中の文書を、閉じずに貸す（持ち主は編集） */
async function sendFromEditor(to, info, name) {
  await withBusy('ページを読んでいます…', async () => {
    const sizes = await pageSizes(info.id);
    const ref = registerRust(info, sizes, name, { owned: false });
    if (to === 'split') split.adopt(ref);
    else merge.addPages(sizes.map((_, page) => ({ src: ref.id, page, rot: 0 })));
  });
  setMode(to);
}

/* 置かれた・渡されたファイルは、今のモードへ */
async function openMany(paths) {
  if (!paths?.length) return;
  switch (mode()) {
    case 'split': split.drop(paths); return;
    case 'merge': merge.drop(paths); return;
    case 'compare': compare.drop(paths); return;
    default:
      await editor.openPath(paths[0]);
      if (paths.length > 1) announce(`${paths.length} 個のうち、最初の 1 つを開きました（まとめるときは「結合」へ）`);
  }
}

async function pickForMode() {
  if (isBusy()) return;
  switch (mode()) {
    case 'split': { const p = await pickOpen(); if (p) split.openPath(p); return; }
    case 'merge': { const ps = await pickOpenMany(); if (ps?.length) merge.add(ps); return; }
    case 'compare': return;
    default: editor.pickAndOpen();
  }
}

/* ===== ツールバー ===== */
function placeSegmentThumb() {
  const seg = $('segment');
  const sel = seg.querySelector('[aria-selected="true"]');
  const th = seg.querySelector('.thumb');
  th.style.left = `${sel.offsetLeft}px`;
  th.style.width = `${sel.offsetWidth}px`;
}

$('btnSide').addEventListener('click', () => {
  const shown = !app.classList.toggle('no-side');
  $('btnSide').setAttribute('aria-pressed', String(shown));
  $('btnSide').setAttribute('aria-label', shown ? 'サイドバーを隠す' : 'サイドバーを出す');
});
$('btnOpen').addEventListener('click', () => editor.pickAndOpen());

/* ===== キーボード ===== */
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.shiftKey && e.key.toLowerCase() === 'o') { e.preventDefault(); pickForMode(); return; }
  // ダイアログが開いているあいだは、そちらに任せる
  if (document.querySelector('dialog[open]')) return;
  if (mode() === 'edit') editor.handleKey(e);
  else if (mode() === 'merge') merge.handleKey(e);
});

/* ===== 置く ===== */
const setOver = (on) => {
  const m = mode();
  $('drop').classList.toggle('over', on && m === 'edit' && !editor.isOpen);
  canvas.classList.toggle('over', on && m === 'edit' && editor.isOpen);
  for (const id of ['split', 'merge', 'compare']) $(`view-${id}`).classList.toggle('over', on && m === id);
};
listen('tauri://drag-enter', () => setOver(true));
listen('tauri://drag-leave', () => setOver(false));
listen('tauri://drag-drop', () => setOver(false));
listen('files-opened', openMany);

/* ===== 起動 ===== */
await setupWindow(app);
guardClose(editor);
placeSegmentThumb();
revealWindow();
// 前回の作業が残っていれば先に聞く。戻したあとに渡されたファイルがあれば、いつもどおり開く（閉じてよいかは editor が聞く）
await offerRecovery(editor);
openMany(await startupFiles());
