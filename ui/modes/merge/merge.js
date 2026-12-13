/* 結合の画面。土台は Web 版 pdf-tool の page.js（結合の部分）と index.html（#panel-merge）。
   アプリではファイルを丸ごと読まず Rust の文書として開き、書き出しも Rust（merge_save）に任せる。
   Web 版の「一度に 50 個まで」は外した。 */
import { h } from '../../core/dom.js';
import { getSource, baseName } from '../../core/sources.js';
import { createPageGrid } from '../../core/page-grid.js';
import { createBlockList } from '../../core/blocks-list.js';
import { createMergeState } from '../../core/merge-state.js';
import { safeName, withPdfExt } from '../../core/pdf-out.js';
import { openForPages, fileName } from '../../core/rust-open.js';
import { announce, errorText, isBusy, onBusyChange, withBusy, tick } from '../../core/ui/status.js';
import { withTask } from '../../core/ui/progress.js';
import { pickOpenMany, mergeSave } from '../../bridge/ipc.js';

export function createMerge(root) {
  /* ---- 骨組み ---- */
  const pickBtn = h('button', { type: 'button', class: 'btn primary btn-large', text: 'ファイルを選ぶ', onClick: () => pick() });
  const empty = h('div', { class: 'pv-empty' },
    h('p', { class: 'pv-empty-title', text: 'まとめたいPDFを選んでください' }),
    h('p', { class: 'pv-empty-sub', text: 'PNG・JPEG・WebP の画像も、A4 の1ページとして入れられます。ここへ置いても足せます' }),
    pickBtn);

  const undoBtn = h('button', { type: 'button', class: 'btn btn-small', text: '元に戻す', onClick: () => merge.undo() });
  const redoBtn = h('button', { type: 'button', class: 'btn btn-small', text: 'やり直す', onClick: () => merge.redo() });
  const addBtn = h('button', { type: 'button', class: 'btn btn-small', text: '＋ ファイル', onClick: () => pick() });
  const summary = h('span', { class: 'pv-summary' });
  const blockEl = h('ol', { class: 'block-list', 'aria-label': '並び順' });
  const blockEmpty = h('p', { class: 'pv-hint', text: 'まだ何もありません' });
  const nameInput = h('input', { type: 'text', class: 'pv-input', spellcheck: 'false', 'aria-label': '保存するファイル名', onInput: () => syncButtons() });
  const saveBtn = h('button', { type: 'button', class: 'btn primary', text: '結合して保存', onClick: () => save() });
  const clearBtn = h('button', { type: 'button', class: 'btn btn-small btn-quiet', text: 'すべて外す', onClick: () => merge.clear() });
  const gridEl = h('ol', { class: 'page-grid', id: 'mergeGrid', 'aria-label': '結合するページ' });

  const work = h('div', { class: 'pv-work', hidden: true },
    h('aside', { class: 'pv-panel' },
      h('div', { class: 'pv-bar' }, undoBtn, redoBtn, h('span', { class: 'pv-grow' }), addBtn),
      h('div', { class: 'pv-head-row' }, h('h2', { class: 'pv-head', text: '並び順' }), summary),
      blockEl, blockEmpty,
      h('p', { class: 'pv-hint', text: '上の行から順に1つのPDFになります。左のつまみを上下にドラッグして並べ替えます' }),
      h('h2', { class: 'pv-head', text: 'ファイル名' }),
      nameInput,
      h('div', { class: 'pv-actions' }, saveBtn, clearBtn)),
    h('section', { class: 'pv-pages' },
      h('div', { class: 'pv-pages-bar' }, h('h2', { class: 'pv-head', text: 'ページ' })),
      h('p', { class: 'pv-hint', text: 'ページをドラッグすると、1枚ずつ好きな場所へ動かせます' }),
      gridEl));
  root.append(empty, work);

  /* ---- 状態 ---- */
  const merge = createMergeState(render);
  const grid = createPageGrid(gridEl, {
    mode: 'merge',
    onMove: (key, gap) => merge.movePage(key, gap),
    onRotate: (key) => merge.rotate([key], 90),
    onRemove: (key) => merge.remove([key]),
    onThumb: (key) => blocks.refreshThumb(key),
  });
  const blocks = createBlockList(blockEl, { state: merge, thumbFor: (key) => grid.thumbFor(key) });

  const defaultName = () => {
    const first = merge.blocks()[0];
    return first ? `${safeName(baseName(getSource(first.src).name))}_結合.pdf` : '結合.pdf';
  };

  function render() {
    const items = merge.items;
    const has = items.length > 0;
    empty.hidden = has;
    work.hidden = !has;
    blockEmpty.hidden = has;
    blocks.render();
    grid.render(items);
    // 元に戻す用に、少し前の並びのタイルは残しておく
    if (!merge.canUndo) grid.forget(new Set(items.map((i) => i.key)));
    summary.textContent = has ? `${merge.blocks().length.toLocaleString()}つのまとまり · ${items.length.toLocaleString()}ページ` : '';
    nameInput.placeholder = defaultName();
    syncButtons();
  }

  /* ---- 足す ---- */
  async function pick() {
    if (isBusy()) return;
    const paths = await pickOpenMany();
    if (paths?.length) add(paths);
  }

  function add(paths) {
    if (!paths.length) return;
    withBusy('ファイルを開いています…', async () => {
      const errors = [];
      const list = [];
      for (let i = 0; i < paths.length; i += 1) {
        announce(`${fileName(paths[i])} を開いています… ${i + 1} / ${paths.length}`, 'busy', true);
        try {
          const { id, count } = await openForPages(paths[i], { allowImages: true });
          for (let page = 0; page < count; page += 1) list.push({ src: id, page });
        } catch (err) {
          errors.push(errorText(err));
        }
        await tick();
      }
      merge.addPages(list);
      const added = paths.length - errors.length;
      if (errors.length) announce(`${added ? `${added}個を足しました。` : ''}${errors.join(' / ')}`, 'error');
      else announce(`${added}個のファイルを並びの最後に足しました`);
    });
  }

  /* ---- 保存 ---- */
  function save() {
    const name = withPdfExt(nameInput.value.trim() || defaultName());
    const items = merge.items.map((i) => ({ doc: getSource(i.src).doc.info.id, page: i.page, rot: i.rot }));
    withTask(`${items.length.toLocaleString()}ページを1つのPDFにまとめています…`, async (task) => {
      const shown = await mergeSave(items, name, task);
      if (shown) announce(`${shown}（${items.length.toLocaleString()}ページ）を保存しました`);
    });
  }

  /* ---- ボタン ---- */
  function syncButtons() {
    const busy = isBusy();
    const n = merge.items.length;
    saveBtn.disabled = busy || n === 0;
    undoBtn.disabled = busy || !merge.canUndo;
    redoBtn.disabled = busy || !merge.canRedo;
    clearBtn.disabled = busy || n === 0;
    pickBtn.disabled = busy;
    addBtn.disabled = busy;
  }
  onBusyChange(syncButtons);

  /* ---- キー（結合の画面が出ているときだけ呼ばれる） ---- */
  function handleKey(e) {
    if (isBusy() || e.target.closest?.('input, textarea')) return;
    const mod = e.ctrlKey || e.metaKey;
    const tile = e.target.closest?.('#mergeGrid .tile');
    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) merge.redo();
      else merge.undo();
    } else if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      merge.redo();
    } else if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!saveBtn.disabled) save();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && tile) {
      e.preventDefault();
      const next = tile.nextElementSibling || tile.previousElementSibling;
      merge.remove([tile.dataset.key]);
      next?.querySelector('.grip')?.focus();
    } else if (e.key.toLowerCase() === 'r' && !mod && tile) {
      e.preventDefault();
      merge.rotate([tile.dataset.key], e.shiftKey ? -90 : 90);
    }
  }

  render();

  return {
    drop(paths) { if (!isBusy()) add(paths); },
    add,
    /* 分割・編集から送られたページ（{src, page, rot} の並び） */
    addPages: (list) => merge.addPages(list),
    handleKey,
    hasWork: () => merge.items.length > 0,
  };
}
