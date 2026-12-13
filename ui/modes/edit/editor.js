/* 編集の画面。Web 版 editor/editor.js（道具・置いたもの・確定・取り消し・検索・キー操作）を土台に、アプリの画面の形に組み替えた。
   - 道具の一覧・設定・ファイルの欄は右のインスペクター（#insp）に、よく使う道具は文書の上に浮かぶバー（#markup）に出す
   - ページの移動と拡大は下の帯（#zoombar）、検索は Ctrl+F で右上に出す欄（#find）
   - 文書は Rust が持つ。開く・保存は IPC で、書き込みは pdf-lib で新しい版を作る（state.js） */
import { h, svg } from '../../core/dom.js';
import { PDFDocument } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { createEditorState } from './state.js';
import { createViewer } from './viewer.js';
import { createObjects } from './objects.js';
import { applyObjects, APPLIED_TYPES } from './apply.js';
import { fillFields } from '../../core/lib/forms.js';
import { findAll, rangeBoxes } from '../../core/lib/text.js';
import { loadFile, baseName, forgetSources } from '../../core/sources.js';
import { buildPdf, safeName, withPdfExt } from '../../core/pdf-out.js';
import { announce, withBusy, isBusy, onBusyChange, UserError } from '../../core/ui/status.js';
import { askConfirm } from '../../core/ui/dialogs.js';
import { btn, getAuthor, bytesOfDataUrl } from './ui.js';
import { pickOpen, pickSave, readFile, saveBytes, devLog, readStats, recoveryPending } from '../../bridge/ipc.js';
import { isOfficePath, convertOffice } from '../../core/office.js';
import { WRITE_TOOLS } from './tools-write.js';
import { PAGE_TOOLS } from './tools-pages.js';
import { DOC_TOOLS } from './tools-doc.js';
import { Thumbs } from '../../shell/thumbs.js';

const TOOLS = [...WRITE_TOOLS.slice(0, 2), ...PAGE_TOOLS, ...WRITE_TOOLS.slice(2), ...DOC_TOOLS];
const GROUPS = ['見る', 'ページ', '書き込む', '仕上げ', '守る', '変換'];
const ICON = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
const toolIcon = (d) => svg('svg', ICON, svg('path', { d }));
// index.html の sprite の絵を使うボタン
const useIcon = (id) => svg('svg', { class: 'i', 'aria-hidden': 'true' }, svg('use', { href: `#${id}` }));
const iconBtn = (id, label, onClick) => h('button', { type: 'button', class: 'icon-btn', 'aria-label': label, title: label, onClick }, useIcon(id));

const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const extOf = (name) => (name.match(/\.([^.\\/]+)$/)?.[1] || '').toLowerCase();
const fileName = (path) => path.split(/[\\/]/).pop() || path;
const fmtSize = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/* 浮かぶバーの道具。tool は右の道具の id、pick はその道具の中で選ぶ種類、kinds はこのボタンが押された状態になる種類 */
const MARKS = [
  { icon: 'i-select', label: '選ぶ', tool: 'view' },
  { icon: 'i-text', label: '文字', tool: 'edit', pick: 'text' },
  { icon: 'i-pen', label: '手書き', tool: 'annotate', pick: 'ink', kinds: ['ink'] },
  { icon: 'i-marker', label: 'マーカー', tool: 'annotate', pick: 'highlight', kinds: ['highlight', 'underline', 'strike'] },
  { icon: 'i-shape', label: '図形', tool: 'annotate', pick: 'rect', kinds: ['rect', 'ellipse', 'line', 'arrow'] },
  { icon: 'i-note', label: '付箋', tool: 'annotate', pick: 'note', kinds: ['note', 'freetext', 'stamp'] },
  { icon: 'i-sign', label: '署名と入力', tool: 'fill' },
  { icon: 'i-redact', label: '墨消し', tool: 'redact' },
];

export function createEditor({ onOpenChange, onSendTo } = {}) {
  const $ = (id) => document.getElementById(id);
  const app = $('app');
  const scroller = $('canvas');
  const pagesEl = $('pages');
  const organizeEl = $('organize');
  const printArea = $('printArea');
  const insp = $('insp');
  const markup = $('markup');
  const zoombar = $('zoombar');
  const findBox = $('find');
  const pendingBox = $('pendingBox');
  const saveBtn = $('btnSave');
  const findBtn = $('btnFind');

  // ---- インスペクター: ファイルの欄・道具の一覧・道具の設定 ----
  const nameIn = h('input', { type: 'text', class: 'text-in', 'aria-label': 'ファイル名（名前を付けて保存のときの名前）', autocomplete: 'off', spellcheck: 'false' });
  nameIn.addEventListener('input', () => { state.name = nameIn.value; });
  const fileMeta = h('span', { class: 'meta' });
  const fileCard = h('div', { class: 'ed-file' },
    h('div', { class: 'ed-file-row' }, nameIn),
    h('div', { class: 'ed-file-row' }, fileMeta),
    h('div', { class: 'ed-file-row' },
      btn('別のPDF', () => pickAndOpen(), 'btn-small'),
      btn('白紙', () => newBlank(), 'btn-small'),
      btn('名前を付けて保存', () => save(true), 'btn-small'),
      btn('閉じる', () => closeDoc(), 'btn-small btn-quiet')));
  const toolNav = h('nav', { class: 'ed-tools', 'aria-label': '道具' });
  const panel = h('div', { class: 'ed-panel', id: 'edPanel', 'aria-live': 'off' });
  insp.replaceChildren(
    h('div', { class: 'insp-head' }, h('h2', { text: '道具' }), iconBtn('i-close', '道具を隠す', () => showInspector(false))),
    fileCard, toolNav, panel);

  // ---- 浮かぶバー ----
  const markButtons = MARKS.map((m) => {
    const b = iconBtn(m.icon, m.label, () => pickMark(m));
    b.setAttribute('aria-pressed', 'false');
    return b;
  });
  const undoBtn = iconBtn('i-undo', '元に戻す（Ctrl+Z）', () => undo());
  const redoBtn = iconBtn('i-redo', 'やり直す（Ctrl+Y）', () => redo());
  const moreBtn = iconBtn('i-more', '道具をすべて見る', () => showInspector(!app.classList.contains('has-insp')));
  markup.replaceChildren(...markButtons, h('span', { class: 'sep' }), undoBtn, redoBtn, h('span', { class: 'sep' }), moreBtn);

  // ---- 下の帯: ページ・拡大 ----
  const pageIn = h('input', { type: 'text', class: 'text-in pg-in', inputmode: 'numeric', 'aria-label': 'ページ番号' });
  const pageAll = h('span', { class: 'meta', text: '/ 1' });
  pageIn.addEventListener('change', () => {
    const n = Number(pageIn.value.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)));
    if (Number.isFinite(n)) viewer.scrollToPage(Math.round(n) - 1);
    else pageIn.value = String(viewer.currentPage() + 1);
  });
  pageIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { pageIn.blur(); } });
  const zoomLabel = h('button', { type: 'button', class: 'z-btn z-val', title: '100% にする', 'aria-label': '100% にする', onClick: () => setZoom(1) });
  zoombar.replaceChildren(
    iconBtn('i-prev', '前のページ', () => viewer.scrollToPage(viewer.currentPage() - 1)),
    pageIn, pageAll,
    iconBtn('i-next', '次のページ', () => viewer.scrollToPage(viewer.currentPage() + 1)),
    h('span', { class: 'sep' }),
    iconBtn('i-minus', '縮小（Ctrl+-）', () => zoomBy(1 / 1.2)),
    zoomLabel,
    iconBtn('i-plus', '拡大（Ctrl+=）', () => zoomBy(1.2)),
    h('span', { class: 'sep' }),
    h('button', { type: 'button', class: 'z-btn', text: '幅', title: '幅に合わせる', onClick: () => { viewer.fitWidth(); showZoom(); } }),
    h('button', { type: 'button', class: 'z-btn', text: '全体', title: 'ページ全体を見る', onClick: () => { viewer.fitPage(); showZoom(); } }));

  // ---- 検索の欄 ----
  const searchIn = h('input', { type: 'search', class: 'text-in', placeholder: '文書の中を検索', 'aria-label': '文書の中を検索' });
  const searchCount = h('span', { class: 'meta', 'aria-live': 'polite' });
  searchIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if (search.q === searchIn.value.trim()) stepHit(e.shiftKey ? -1 : 1); else runSearch(); }
    if (e.key === 'Escape') { e.preventDefault(); showFind(false); }
  });
  searchIn.addEventListener('input', () => { if (!searchIn.value) clearSearch(); });
  findBox.replaceChildren(searchIn, searchCount,
    iconBtn('i-up', '前の一致（Shift+Enter）', () => stepHit(-1)),
    iconBtn('i-down', '次の一致（Enter）', () => stepHit(1)),
    iconBtn('i-close', '検索を閉じる（Esc）', () => showFind(false)));

  // ---- まだ書き込んでいないもの ----
  const pendingEl = h('span', { class: 'ed-pending' });
  const commitBtn = btn('確定', () => withBusy('書き込んでいます…', async () => { await commit(); announce('書き込みました'); }), 'btn-small btn-primary');
  const discardBtn = btn('取り消す', () => discardPending(), 'btn-small');
  pendingBox.replaceChildren(pendingEl, commitBtn, discardBtn);

  // ---- 中身 ----
  const formValues = new Map();
  const state = createEditorState((kind) => onState(kind));
  let loadMark = null; // 開いてから最初のページが出るまでを測る
  const viewer = createViewer(scroller, pagesEl, {
    onCurrentPage: (i) => {
      if (document.activeElement !== pageIn) pageIn.value = String(i + 1);
      thumbs.mark(i + 1);
    },
    onFirstDraw: () => {
      thumbs.start();
      if (loadMark) {
        const m = loadMark;
        loadMark = null;
        devLog(`最初のページまで ${Math.round(performance.now() - m.t0)} ms（${fmtSize(state.size)}・${viewer.pages.length} ページ・読んだ量 ${fmtSize(readStats.bytes - m.b0)} / ${readStats.calls - m.c0} 回）`);
      }
    },
  });
  const objects = createObjects(viewer, scroller, { onChange: () => objectsChanged() });
  const thumbs = new Thumbs({ list: $('thumbs'), onPick: (n) => viewer.scrollToPage(n - 1) });

  let tool = null; // { def, cleanup, onDoc: Set, onChange: Set }
  const toolButtons = new Map();
  for (const g of GROUPS) {
    const list = TOOLS.filter((t) => t.group === g);
    toolNav.append(h('div', { class: 'ed-tool-group' },
      h('p', { class: 'ed-tool-head', text: g }),
      h('div', { class: 'ed-tool-list' }, list.map((t) => {
        const b = h('button', { type: 'button', class: 'ed-tool', 'aria-pressed': 'false', title: t.label, onClick: () => selectTool(t.id) }, toolIcon(t.icon), h('span', { text: t.label }));
        toolButtons.set(t.id, b);
        return b;
      }))));
  }

  const ctx = {
    state, viewer, objects, formValues, printArea,
    setMode: (m) => objects.setMode(m),
    announce,
    busy: (label, task) => withBusy(label, task),
    commit: () => commit(),
    onDoc: (fn) => tool?.onDoc.add(fn),
    onChange: (fn) => tool?.onChange.add(fn),
    changed: () => objectsChanged(),
    pageCount: () => viewer.pages.length,
    // ページの整理は、文書の代わりにページの格子を出す
    showOrganize: (on) => {
      organizeEl.hidden = !on;
      pagesEl.hidden = on;
      app.classList.toggle('is-organizing', on);
      syncMarkup();
      if (!on) organizeEl.replaceChildren();
      return organizeEl;
    },
    // 文書とは別のもの（画像・テキスト・ZIP・守った PDF など）を保存する。保存先は Rust の窓で選ぶ
    saveBytes: async (bytes, name) => {
      const data = bytes instanceof Blob ? new Uint8Array(await bytes.arrayBuffer()) : bytes;
      const path = await saveBytes(data, name);
      if (!path) throw new UserError('保存をやめました');
      return path;
    },
    fileBase: () => safeName(baseName(state.name || 'document')),
    // 分割へ・結合へ。まだ文書に入れていない書き込みは、先に入れてから送る
    sendTo: async (to) => {
      if (!state.isOpen || isBusy()) return;
      const ok = await withBusy('書き込みを文書に入れています…', async () => { await commit(); return true; });
      if (ok) await onSendTo?.(to, state.info, state.name);
    },
  };

  function selectTool(id) {
    const def = TOOLS.find((t) => t.id === id) || TOOLS[0];
    if (tool) {
      try { tool.cleanup?.(); } catch (err) { console.error(err); }
    }
    objects.setMode({ kind: 'none' });
    tool = { def, cleanup: null, onDoc: new Set(), onChange: new Set() };
    for (const [k, b] of toolButtons) b.setAttribute('aria-pressed', String(k === def.id));
    panel.replaceChildren();
    app.dataset.tool = def.id;
    tool.cleanup = def.build(panel, ctx) || null;
    syncMarkup();
  }

  // 浮かぶバーから選ぶ。道具を開き、その中の種類を選ぶ
  function pickMark(m) {
    if (isBusy() || !state.isOpen) return;
    if (tool?.def.id !== m.tool) selectTool(m.tool);
    if (m.pick) {
      const input = panel.querySelector(`.ctl-seg input[value="${m.pick}"]`);
      const cur = currentKind();
      if (input && !(m.kinds || [m.pick]).includes(cur) && !input.checked) input.click();
    }
    syncMarkup();
  }
  const currentKind = () => panel.querySelector('.ctl-seg input:checked')?.value;
  function syncMarkup() {
    const kind = currentKind();
    MARKS.forEach((m, i) => {
      const on = tool?.def.id === m.tool && (!m.kinds || m.kinds.includes(kind));
      markButtons[i].setAttribute('aria-pressed', String(Boolean(on)));
    });
    markup.classList.toggle('hidden', !state.isOpen || app.classList.contains('is-organizing'));
  }
  panel.addEventListener('change', () => syncMarkup());

  function showInspector(on) {
    app.classList.toggle('has-insp', on);
    moreBtn.setAttribute('aria-pressed', String(on));
  }

  function showFind(on) {
    if (!state.isOpen) on = false;
    findBox.hidden = !on;
    findBtn.setAttribute('aria-pressed', String(on));
    if (on) { searchIn.focus(); searchIn.select(); }
    else { clearSearch(); if (findBox.contains(document.activeElement)) scroller.focus(); }
  }
  findBtn.addEventListener('click', () => showFind(findBox.hidden));
  saveBtn.addEventListener('click', () => save());

  // ---- 開く ----
  async function confirmDiscard() {
    if (!isDirty()) return true;
    return askConfirm('今の文書を閉じますか', '保存していない変更は消えます。', { ok: '閉じる', danger: true });
  }

  async function pickAndOpen() {
    if (isBusy()) return;
    const path = await pickOpen().catch(() => null);
    if (path) await openPath(path);
  }

  // パスから開く。PDF はそのまま Rust で開き、画像は 1 ページの PDF に、Office は Microsoft 365 か LibreOffice で PDF にしてから開く
  async function openPath(path) {
    if (isBusy()) return;
    if (!(await confirmDiscard())) return;
    const name = fileName(path);
    const ext = extOf(name);
    if (isOfficePath(path)) {
      const info = await convertOffice(path);
      if (!info) return;
      await withBusy(`${info.name} を開いています…`, async () => {
        discardPending(true);
        await state.restore(info);
        announce(`${name} を PDF にして開きました（${state.pdf?.numPages ?? 0}ページ）`);
      });
      return;
    }
    await withBusy(`${name} を開いています…`, async () => {
      loadMark = { t0: performance.now(), b0: readStats.bytes, c0: readStats.calls };
      discardPending(true);
      try {
        if (IMAGE_TYPES[ext]) {
          const bytes = await readFile(path);
          const { id } = await loadFile(new File([bytes], name, { type: IMAGE_TYPES[ext] }), { allowImages: true });
          let pdf;
          try { pdf = await buildPdf([{ src: id, page: 0, rot: 0 }]); } finally { forgetSources([id]); }
          await state.load({ bytes: pdf, name: `${baseName(name)}.pdf` });
        } else if (ext === 'pdf') {
          await state.load({ path });
        } else {
          throw new UserError('開けるのは PDF・画像（PNG・JPEG・WebP）・Office（Word・Excel・PowerPoint など）のファイルです');
        }
      } catch (e) {
        loadMark = null;
        if (e?.name === 'InvalidPDFException' || e?.name === 'MissingPDFException' || e?.name === 'UnknownErrorException') {
          throw new UserError('この PDF は開けませんでした。壊れているか、PDF ではない可能性があります');
        }
        if (e?.name === 'PasswordException') throw new UserError('パスワードが違うか、入力をやめたので開けませんでした');
        throw e;
      }
      announce(`${name}（${state.pdf?.numPages ?? 0}ページ）を開きました`);
    });
  }

  async function newBlank() {
    if (isBusy()) return;
    if (!(await confirmDiscard())) return;
    await withBusy('白紙の文書を作っています…', async () => {
      discardPending(true);
      const doc = await PDFDocument.create();
      doc.addPage([595.28, 841.89]);
      await state.load({ bytes: await doc.save(), name: '新しい文書.pdf' });
      announce('白紙のA4を1枚作りました。「ページの整理」でページを足せます');
    });
  }

  async function closeDoc() {
    if (isBusy()) return;
    if (!(await confirmDiscard())) return;
    discardPending(true);
    if (tool) { try { tool.cleanup?.(); } catch { /* 片付けの失敗は無視 */ } tool = null; }
    state.close();
  }

  // ---- 文書が変わったとき ----
  let fitTimer = 0;
  async function onState(kind) {
    const open = state.isOpen;
    app.classList.toggle('is-empty', !open);
    $('empty').hidden = open;
    zoombar.hidden = !open;
    $('btnSide').disabled = !open;
    findBtn.disabled = !open;
    onOpenChange?.(open);
    if (!open) {
      viewer.clear();
      thumbs.clear();
      organizeEl.hidden = true;
      pagesEl.hidden = false;
      app.classList.remove('is-organizing');
      showInspector(false);
      showFind(false);
      panel.replaceChildren();
      $('docTitle').textContent = '';
      $('docMeta').textContent = '';
      document.title = 'pdf-app';
      syncMarkup();
      syncBar();
      return;
    }
    nameIn.value = state.name;
    clearSearch();
    if (kind === 'load') {
      showInspector(true);
      savedVersion = state.version;
    }
    await viewer.load(state.pdf, { keepPosition: kind !== 'load' });
    const count = viewer.pages.length;
    objects.clear((o) => o.page >= count);
    objects.renderAll();
    const g = viewer.pages[0].geom;
    thumbs.show(state.pdf, g.h / g.w);
    // 開いたときは本文の最初のページが出るのを待つ(onFirstDraw)。版が替わっただけならすぐ描く
    // (ページの整理の画面では本文が隠れていて、最初のページの合図が来ない)
    if (kind !== 'load') thumbs.start();
    pageAll.textContent = `/ ${count}`;
    showDocMeta();
    if (kind === 'load') {
      // インスペクターが開ききってから幅に合わせ直す（開く途中の幅で決めない）
      fit();
      scroller.scrollTop = 0;
      clearTimeout(fitTimer);
      const z = viewer.zoom;
      fitTimer = setTimeout(() => { if (viewer.zoom === z) fit(); }, 380);
      selectTool(tool?.def.id || 'view');
    } else {
      for (const fn of tool?.onDoc || []) {
        try { await fn(kind); } catch (err) { console.error(err); }
      }
    }
    syncMarkup();
    syncBar();
    if (kind !== 'load' && appliedCount()) sendPending(true);
  }
  function fit() {
    viewer.fitWidth();
    if (viewer.zoom > 1.5) viewer.setZoom(1.5);
    showZoom();
  }
  function showDocMeta() {
    const count = viewer.pages.length;
    const meta = `${count}ページ · ${fmtSize(state.size)}`;
    fileMeta.textContent = state.path ? `${meta} · ${state.path}` : `${meta} · まだ保存していません`;
    fileMeta.title = state.path || '';
    $('docTitle').textContent = state.name;
    $('docMeta').textContent = `${count} ページ ・ ${fmtSize(state.size)}`;
    document.title = `${state.name} - pdf-app`;
  }

  // ---- 置いたもの ----
  const appliedCount = () => objects.list.filter((o) => APPLIED_TYPES.has(o.type)).length + formValues.size;
  function objectsChanged() {
    for (const fn of tool?.onChange || []) fn();
    syncBar();
    sendPending();
  }

  // ---- 強制終了に備えた控え（段 5）----
  // 置いたものを Rust に送り、作業フォルダの pending.json に残す。打つたびには送らず 2 秒の間を置く。
  // 数が 0 になったとき（確定・取り消し）は、古い控えを残さないようすぐ送る
  let pendingTimer = 0;
  let committing = false;
  function pendingJson() {
    // 画像のバイト列は送らない（src の data: URL から作り直せる）。id は置き直すときに振り直す
    const list = objects.list.filter((o) => APPLIED_TYPES.has(o.type)).map(({ id, bytes, ...rest }) => rest);
    return JSON.stringify({ v: 1, objects: list, form: [...formValues] });
  }
  function sendPending(now = false) {
    clearTimeout(pendingTimer);
    if (!state.isOpen || committing) return;
    const id = state.info.id;
    const run = () => {
      if (!state.isOpen || state.info.id !== id) return;
      const n = appliedCount();
      recoveryPending(id, n ? pendingJson() : '', n).catch((e) => devLog(`置いたものの控えを書けません: ${e}`));
    };
    if (now || !appliedCount()) run();
    else pendingTimer = setTimeout(run, 2000);
  }

  // 前回の作業から戻す。restored は recovery_restore の結果 {info, pending, dirty}
  async function openRecovered(restored) {
    const { info, pending, dirty } = restored;
    await withBusy(`${info.name} を戻しています…`, async () => {
      discardPending(true);
      await state.restore(info);
      if (dirty) savedVersion = -1;
      let data = null;
      if (pending) {
        try { data = JSON.parse(pending); } catch { data = null; /* 壊れた控えは使わない */ }
      }
      let n = 0;
      for (const o of data?.objects || []) {
        if (!APPLIED_TYPES.has(o.type) || !(o.page < viewer.pages.length)) continue;
        if (typeof o.src === 'string' && o.src.startsWith('data:')) o.bytes = bytesOfDataUrl(o.src);
        objects.add(o);
        n += 1;
      }
      for (const [k, v] of data?.form || []) { formValues.set(k, v); n += 1; }
      objects.select(null);
      // フォームの欄の上に出している入力欄を、戻した値で描き直す
      if (data?.form?.length) for (const fn of tool?.onDoc || []) fn('discard');
      syncBar();
      sendPending(true);
      announce(n ? `${info.name} を戻しました（まだ書き込んでいないもの ${n} 件）` : `${info.name} を戻しました`);
    });
  }

  async function commit() {
    if (!state.isOpen) return;
    const list = objects.list.filter((o) => APPLIED_TYPES.has(o.type));
    if (!list.length && !formValues.size) return;
    const geoms = await viewer.allGeoms();
    const values = new Map(formValues);
    let failed = [];
    // 書き込んだものを、新しい版の上の置いたものとして控えに送らない（戻したときに二重になる）
    committing = true;
    try {
      await state.apply(async (doc) => {
        if (values.size) ({ failed } = await fillFields(doc, values));
        await applyObjects(doc, list, geoms, { author: getAuthor() });
      });
      const done = new Set(list);
      objects.clear((o) => done.has(o));
      formValues.clear();
    } finally {
      committing = false;
    }
    if (failed.length) announce(`入力できなかった欄があります: ${failed.join('、')}`, 'error');
    syncBar();
    sendPending(true);
  }

  function discardPending(silent = false) {
    objects.clear((o) => APPLIED_TYPES.has(o.type));
    const hadForm = formValues.size > 0;
    formValues.clear();
    if (hadForm && state.isOpen) for (const fn of tool?.onDoc || []) fn('discard');
    if (!silent) announce('置いたものを取り消しました');
    syncBar();
    sendPending(true);
  }

  function undo() {
    if (isBusy() || !state.isOpen) return;
    if (objects.removeLast()) return;
    if (formValues.size) { discardPending(); return; }
    withBusy('元に戻しています…', () => state.undo());
  }
  function redo() {
    if (isBusy() || !state.canRedo) return;
    withBusy('やり直しています…', () => state.redo());
  }

  // ---- 保存 ----
  // 開いた場所があればそこへ上書き。無いとき（白紙・画像・パスワードを外したもの）と「名前を付けて保存」は保存先を選ぶ
  let savedVersion = -1;
  async function save(as = false) {
    if (isBusy() || !state.isOpen) return;
    await withBusy('保存しています…', async () => {
      await commit();
      let path;
      if (as || !state.path) {
        path = await pickSave(withPdfExt(state.name || 'document'));
        if (!path) { announce('保存をやめました'); return; }
      }
      const info = await state.save(path);
      savedVersion = state.version;
      nameIn.value = state.name;
      showDocMeta();
      announce(`${info.name}（${fmtSize(info.size)}）を保存しました`);
      syncBar();
    });
  }
  const isDirty = () => state.isOpen && (appliedCount() > 0 || state.version !== savedVersion);

  // ---- 拡大・縮小 ----
  function showZoom() { zoomLabel.textContent = `${Math.round(viewer.zoom * 100)}%`; }
  function setZoom(z) { clearTimeout(fitTimer); viewer.setZoom(z); showZoom(); }
  function zoomBy(k) { setZoom(viewer.zoom * k); }
  scroller.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !state.isOpen) return;
    e.preventDefault();
    zoomBy(Math.exp(-e.deltaY / 300));
  }, { passive: false });

  // ---- 検索 ----
  const search = { q: '', hits: [], at: -1, token: 0 };
  function clearSearch() {
    search.q = '';
    search.hits = [];
    search.at = -1;
    search.token += 1;
    searchCount.textContent = '';
    viewer.setHits([]);
  }
  async function runSearch() {
    const q = searchIn.value.trim();
    clearSearch();
    if (!q) return;
    const t = search.token;
    search.q = q;
    searchCount.textContent = '探しています…';
    const hits = [];
    for (const p of viewer.pages) {
      const data = await viewer.textOf(p.index);
      if (t !== search.token) return;
      for (const r of findAll(data, q)) hits.push({ page: p.index, boxes: rangeBoxes(data, r.start, r.end) });
    }
    search.hits = hits;
    if (!hits.length) { searchCount.textContent = '0件'; viewer.setHits([]); return; }
    // 今見ているページから先の、最初の一致へ
    const cur = viewer.currentPage();
    search.at = Math.max(0, hits.findIndex((x) => x.page >= cur));
    showHit();
  }
  function stepHit(d) {
    if (!search.hits.length) { runSearch(); return; }
    search.at = (search.at + d + search.hits.length) % search.hits.length;
    showHit();
  }
  function showHit() {
    const hit = search.hits[search.at];
    searchCount.textContent = `${search.at + 1} / ${search.hits.length}`;
    viewer.setHits(search.hits, search.at);
    const y = hit.boxes[0]?.y ?? 0;
    viewer.scrollToPage(hit.page, { y: Math.max(0, y - 60) });
  }

  // ---- ボタンの状態 ----
  function syncBar() {
    const busy = isBusy();
    const open = state.isOpen;
    const n = appliedCount();
    pendingBox.hidden = !n;
    pendingEl.textContent = `まだ書き込んでいないもの ${n} 件`;
    undoBtn.disabled = busy || !open || (!state.canUndo && !n);
    redoBtn.disabled = busy || !open || !state.canRedo;
    saveBtn.disabled = busy || !open;
    saveBtn.title = isDirty() ? '保存していない変更があります（Ctrl+S）' : '保存（Ctrl+S）';
    commitBtn.disabled = busy;
    $('btnOpen').disabled = busy;
    for (const b of toolButtons.values()) b.disabled = busy;
    for (const b of markButtons) b.disabled = busy || !open;
    for (const b of fileCard.querySelectorAll('button')) b.disabled = busy;
  }
  onBusyChange(syncBar);

  // ---- キーボード ----
  function handleKey(e) {
    if (!state.isOpen) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    const inField = e.target.closest?.('input, textarea, select, [contenteditable]');
    if (mod && k === 's') { e.preventDefault(); save(e.shiftKey); return; }
    if (mod && k === 'f') { e.preventDefault(); showFind(true); return; }
    if (isBusy()) return;
    if (inField) return;
    if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
    if (objects.handleKey(e)) return;
    if (mod && (k === '=' || k === '+' || k === ';')) { e.preventDefault(); zoomBy(1.2); return; }
    if (mod && k === '-') { e.preventDefault(); zoomBy(1 / 1.2); return; }
    if (mod && k === '0') { e.preventDefault(); setZoom(1); return; }
    if (!mod && (e.key === 'Home' || e.key === 'End')) { e.preventDefault(); viewer.scrollToPage(e.key === 'Home' ? 0 : viewer.pages.length - 1); }
  }

  syncMarkup();
  syncBar();
  return { openPath, pickAndOpen, openRecovered, save, handleKey, isDirty, get isOpen() { return state.isOpen; } };
}
