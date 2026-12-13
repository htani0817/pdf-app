/* 分割の画面。土台は Web 版 pdf-tool の page.js（分割の部分）と index.html（#panel-split）。
   アプリでは PDF を丸ごと読まず Rust の文書として開き、書き出しも Rust（split_save）に任せる。
   ページ数・組の数に上限は無い。 */
import { h, nextId } from '../../core/dom.js';
import { getSource, forgetSources, aliasSource, baseName } from '../../core/sources.js';
import { createPageGrid } from '../../core/page-grid.js';
import { planSplit, groupFileName, describePages } from '../../core/split-plan.js';
import { uniqueNames } from '../../core/zip.js';
import { safeName } from '../../core/pdf-out.js';
import { openForPages, isPdfPath, fileName } from '../../core/rust-open.js';
import { announce, isBusy, onBusyChange, withBusy } from '../../core/ui/status.js';
import { withTask } from '../../core/ui/progress.js';
import { pickOpen, splitSave } from '../../bridge/ipc.js';

// 書き出す PDF の一覧は、この数ずつ足して出す（全部を一度に作らない）
const ROWS_STEP = 200;

export function createSplit(root, { onSendToMerge } = {}) {
  const split = { src: null, items: [], excluded: new Set(), groups: [], names: [] };
  let rowsShown = ROWS_STEP;

  /* ---- 骨組み ---- */
  const pickBtn = h('button', { type: 'button', class: 'btn primary btn-large', text: 'PDFを選ぶ', onClick: () => pick() });
  const empty = h('div', { class: 'pv-empty' },
    h('p', { class: 'pv-empty-title', text: '分けたいPDFを1つ選んでください' }),
    h('p', { class: 'pv-empty-sub', text: 'ここへ置いても開けます。ページ数に上限はありません' }),
    pickBtn);

  const fileName_ = h('span', { class: 'pv-file-name' });
  const fileMeta = h('span', { class: 'pv-file-meta' });
  const replaceBtn = h('button', { type: 'button', class: 'btn btn-small', text: '別のPDF', onClick: () => pick() });

  const modeName = nextId('splitMode');
  const radio = (value, label, checked = false) => h('label', { class: 'pv-radio' },
    h('input', { type: 'radio', name: modeName, value, checked, onChange: () => { syncMode(); render(); } }),
    h('span', { text: label }));
  const modes = h('div', { class: 'pv-radios', role: 'radiogroup', 'aria-label': '分け方' },
    radio('each', '1ページずつ', true), radio('every', 'Nページごと'), radio('ranges', '範囲を指定'));
  const every = h('input', { type: 'number', class: 'pv-input pv-num', min: 1, value: 2, 'aria-label': '何ページごとに分けるか', onInput: () => render() });
  const everyField = h('label', { class: 'pv-field', hidden: true }, every, h('span', { text: 'ページごとに1つのPDFにする' }));
  const ranges = h('input', { type: 'text', class: 'pv-input', spellcheck: 'false', 'aria-label': 'ページの範囲', onInput: () => render() });
  const rangesField = h('div', { class: 'pv-field pv-col', hidden: true },
    ranges,
    h('span', { class: 'pv-hint', text: '「,」で区切った1つずつが、1つのPDFになります。例: 1-3, 4-10, 11-' }));
  const error = h('p', { class: 'pv-error', role: 'alert', hidden: true });

  const summary = h('span', { class: 'pv-summary' });
  const outList = h('ol', { class: 'out-list' });
  const zipBtn = h('button', { type: 'button', class: 'btn primary', text: 'ZIPでまとめて保存', onClick: () => saveAll('zip') });
  const folderBtn = h('button', { type: 'button', class: 'btn', text: 'フォルダーに保存', onClick: () => saveAll('folder') });
  const toMergeBtn = h('button', { type: 'button', class: 'btn', text: '結合へ送る →', onClick: () => sendToMerge() });

  const allOnBtn = h('button', { type: 'button', class: 'btn btn-small btn-quiet', text: 'すべて含める', onClick: () => { split.excluded.clear(); render(); } });
  const allRotBtn = h('button', {
    type: 'button', class: 'btn btn-small btn-quiet', text: 'すべて右に回す',
    onClick: () => { split.items = split.items.map((i) => ({ ...i, rot: (i.rot + 90) % 360 })); render(); },
  });
  const gridEl = h('ol', { class: 'page-grid', 'aria-label': '分けるPDFのページ' });
  const grid = createPageGrid(gridEl, {
    mode: 'split',
    onRotate: (key) => {
      split.items = split.items.map((i) => (i.key === key ? { ...i, rot: (i.rot + 90) % 360 } : i));
      render();
    },
    onToggle: (key) => {
      const at = split.items.findIndex((i) => i.key === key);
      if (split.excluded.has(at)) split.excluded.delete(at);
      else split.excluded.add(at);
      render();
    },
  });

  const work = h('div', { class: 'pv-work', hidden: true },
    h('aside', { class: 'pv-panel' },
      h('div', { class: 'pv-file' }, h('div', { class: 'pv-file-text' }, fileName_, fileMeta), replaceBtn),
      h('h2', { class: 'pv-head', text: '分け方' }),
      modes, everyField, rangesField, error,
      h('div', { class: 'pv-head-row' }, h('h2', { class: 'pv-head', text: '書き出すPDF' }), summary),
      outList,
      h('div', { class: 'pv-actions' }, zipBtn, folderBtn, toMergeBtn)),
    h('section', { class: 'pv-pages' },
      h('div', { class: 'pv-pages-bar' }, h('h2', { class: 'pv-head', text: 'ページ' }), h('div', { class: 'pv-tools' }, allOnBtn, allRotBtn)),
      h('p', { class: 'pv-hint', text: '右上の印で、書き出しに含めるページを選びます。札の「→ 2」は、2つ目のPDFに入るという意味です' }),
      gridEl));
  root.append(empty, work);

  const mode = () => root.querySelector(`input[name="${modeName}"]:checked`)?.value || 'each';
  function syncMode() {
    everyField.hidden = mode() !== 'every';
    rangesField.hidden = mode() !== 'ranges';
  }

  /* ---- 開く ---- */
  async function pick() {
    if (isBusy()) return;
    const path = await pickOpen();
    if (path) openPath(path);
  }

  function openPath(path) {
    if (!isPdfPath(path)) { announce('分割できるのはPDFだけです', 'error'); return; }
    const name = fileName(path);
    withBusy(`${name} を開いています…`, async () => {
      const { id, count } = await openForPages(path);
      setSource(id, count);
      announce(`${name}（${count.toLocaleString()}ページ）を開きました`);
    });
  }

  function setSource(id, count) {
    if (split.src) forgetSources([split.src]);
    split.src = id;
    split.items = Array.from({ length: count }, (_, page) => ({ key: nextId('sp'), src: id, page, rot: 0 }));
    split.excluded = new Set();
    rowsShown = ROWS_STEP;
    grid.forget(new Set());
    if (!ranges.value) {
      const half = Math.ceil(count / 2);
      ranges.value = count > 1 ? `1-${half}, ${half + 1}-` : '1';
    }
    render();
  }

  /* ---- 描く ---- */
  function render() {
    const has = Boolean(split.src);
    empty.hidden = has;
    work.hidden = !has;
    if (!has) { syncButtons(); return; }
    const src = getSource(split.src);
    const count = split.items.length;
    fileName_.textContent = src.name;
    fileName_.title = src.name;
    fileMeta.textContent = `${count.toLocaleString()}ページ`;

    const plan = planSplit({ count, mode: mode(), every: every.value, ranges: ranges.value, excluded: split.excluded });
    split.groups = plan.groups;
    error.textContent = plan.error;
    error.hidden = !plan.error;
    ranges.setAttribute('aria-invalid', String(Boolean(plan.error) && mode() === 'ranges'));

    // ページごとに、どのファイルに入るか
    const where = new Map();
    split.groups.forEach((g, gi) => g.forEach((p) => {
      if (!where.has(p)) where.set(p, []);
      where.get(p).push(gi + 1);
    }));
    grid.render(split.items.map((item, at) => ({
      ...item,
      excluded: split.excluded.has(at),
      badge: split.excluded.has(at) ? '外す' : where.has(at) ? `→ ${where.get(at).join('・')}` : '入らない',
    })));

    const base = safeName(baseName(src.name));
    split.names = uniqueNames(split.groups.map((g, i) => groupFileName(base, g, i, count)));
    summary.textContent = split.groups.length ? `${split.groups.length.toLocaleString()}個のPDFになります` : 'PDFは作られません';
    renderRows();
    syncButtons();
  }

  function renderRows() {
    const { groups, names } = split;
    const shown = Math.min(groups.length, rowsShown);
    const rows = [];
    for (let i = 0; i < shown; i += 1) {
      rows.push(h('li', { class: 'out-row' },
        h('span', { class: 'out-no', text: String(i + 1), 'aria-hidden': 'true' }),
        h('span', { class: 'out-text' },
          h('span', { class: 'out-name', text: names[i], title: names[i] }),
          h('span', { class: 'out-sub', text: `p${describePages(groups[i])} · ${groups[i].length}ページ` })),
        h('button', {
          type: 'button', class: 'btn btn-small', text: '保存', 'aria-label': `${names[i]}を保存`,
          onClick: () => saveOne(i),
        })));
    }
    if (groups.length > shown) {
      rows.push(h('li', { class: 'out-more' },
        h('span', { text: `ほか ${(groups.length - shown).toLocaleString()} 個（ZIP・フォルダーにはすべて入ります）` }),
        h('button', { type: 'button', class: 'btn btn-small btn-quiet', text: 'もっと見る', onClick: () => { rowsShown += ROWS_STEP; renderRows(); syncButtons(); } })));
    }
    outList.replaceChildren(...rows);
  }

  /* ---- 保存 ---- */
  const docOf = (srcId) => getSource(srcId).doc.info.id;
  const groupFor = (i) => ({
    name: split.names[i],
    items: split.groups[i].map((p) => {
      const it = split.items[p];
      return { doc: docOf(it.src), page: it.page, rot: it.rot };
    }),
  });

  function saveOne(i) {
    const name = split.names[i];
    withTask(`${name} を作っています…`, async (task) => {
      const shown = await splitSave([groupFor(i)], 'file', null, task);
      if (shown) announce(`${shown} に保存しました`);
    });
  }

  function saveAll(how) {
    const n = split.groups.length;
    if (!n) return;
    const base = safeName(baseName(getSource(split.src).name));
    withTask(`${n.toLocaleString()}個のPDFを作っています…`, async (task) => {
      const groups = split.groups.map((_, i) => groupFor(i));
      const shown = await splitSave(groups, how, `${base}_分割.zip`, task);
      if (!shown) return;
      announce(how === 'zip'
        ? `${n.toLocaleString()}個のPDFを ${shown} にまとめて保存しました`
        : `${n.toLocaleString()}個のPDFを ${shown} に保存しました`);
    });
  }

  function sendToMerge() {
    const list = split.groups.flatMap((g, i) => {
      const alias = aliasSource(split.src, split.names[i]);
      return g.map((p) => ({ src: alias, page: split.items[p].page, rot: split.items[p].rot }));
    });
    onSendToMerge?.(list);
    announce(`${split.groups.length.toLocaleString()}個に分けたものを、結合の並びの最後に足しました`);
  }

  /* ---- ボタン ---- */
  function syncButtons() {
    const busy = isBusy();
    const ready = Boolean(split.src) && split.groups.length > 0;
    zipBtn.disabled = busy || !ready;
    folderBtn.disabled = busy || !ready;
    toMergeBtn.disabled = busy || !ready;
    pickBtn.disabled = busy;
    replaceBtn.disabled = busy;
    for (const b of outList.querySelectorAll('button')) b.disabled = busy;
  }
  onBusyChange(syncButtons);

  render();

  return {
    /* 置かれたファイル。分割は 1 つずつ */
    drop(paths) {
      if (isBusy()) return;
      const pdf = paths.find(isPdfPath);
      if (!pdf) { announce('分割できるのはPDFだけです', 'error'); return; }
      openPath(pdf);
      if (paths.length > 1) setTimeout(() => announce('分割は1つずつです。最初のPDFだけを開きました'), 1500);
    },
    openPath,
    /* 編集の画面から送られた文書（Rust の文書。持ち主は編集なので閉じない） */
    adopt(ref) { setSource(ref.id, ref.count); },
    hasWork: () => Boolean(split.src),
  };
}
