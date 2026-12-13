/* 編集画面のページの表示。Web 版の editor/viewer.js と同じ形（createViewer と box）で、開き方だけアプリ向けに変えた。
   1ページは「絵(canvas)・文字の層(選択と検索用)・検索の印・編集の層」の4枚重ね。
   位置はすべて「見えている向きのポイント」で持ち、CSS の --z(1ポイントあたりの画面の px)で大きさを決める。
   アプリで変えた所:
   - 全ページの getPage を待たずに並べる。1ページ目の大きさを仮に全ページへ入れ、本当の大きさは裏で順に取って直す（1GB・大量ページでも先に見せる）
   - 絵を持つのは近くの 12 枚まで。遠いページの canvas は捨てる（メモリを使いすぎない） */
import { h, svg } from '../../core/dom.js';
import { loadPdfjs } from '../../core/pdfjs.js';
import { pageGeom } from '../../core/lib/geom.js';
import { pageText } from '../../core/lib/text.js';

const RUNNING = 2;
const MAX_PIXELS = 16e6;
const KEEP = 12;   // 絵を持っておく枚数（見えているものが多いときはその数まで）

export function createViewer(scroller, pagesEl, { onCurrentPage, onPagesReady, onFirstDraw } = {}) {
  let pdf = null;
  let z = 1;
  let pages = [];
  let token = 0;
  const queue = new Set();
  let running = 0;
  const visible = new Set();
  const textCache = new Map(); // ページ番号 → pageText の結果(検索用)
  const drawn = [];            // 絵を持っているページ（古い順）
  let firstDrawn = false;
  let geomsDone = Promise.resolve();

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const i = Number(e.target.dataset.index);
      if (e.isIntersecting) visible.add(i);
      else visible.delete(i);
    }
    schedule();
    reportCurrent();
  }, { root: scroller, rootMargin: '800px 0px' });

  function schedule() {
    for (const i of visible) {
      const p = pages[i];
      if (p && p.drawnZ !== z) queue.add(i);
    }
    pump();
  }
  function pump() {
    while (running < RUNNING && queue.size) {
      const [i] = queue;
      queue.delete(i);
      const p = pages[i];
      if (!p || p.drawnZ === z || !visible.has(i)) continue;
      running += 1;
      const t = token;
      draw(p, z, t).catch((err) => { if (t === token && err?.name !== 'RenderingCancelledException') console.error(err); }).finally(() => { running -= 1; pump(); });
    }
  }

  async function draw(p, zoom, t) {
    const pdfjs = await loadPdfjs();
    const page = await pdf.getPage(p.index + 1);
    if (t !== token) return;
    fixGeom(p, pageGeom(page.view, page.rotate));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let scale = zoom * dpr;
    const area = p.geom.w * p.geom.h * scale * scale;
    if (area > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / area);
    const viewport = page.getViewport({ scale });
    // 描き終わるまで前の絵を見せておき、描けたら差し替える
    const canvas = document.createElement('canvas');
    canvas.className = 'pg-canvas';
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport, annotationMode: pdfjs.AnnotationMode.ENABLE, background: '#ffffff' }).promise;
    if (t !== token) return;
    p.canvas.replaceWith(canvas);
    p.canvas = canvas;
    p.drawnZ = zoom;
    p.el.classList.remove('loading');
    keepNear(p);
    if (!firstDrawn) { firstDrawn = true; onFirstDraw?.(); }
    // 文字の層(選択・コピー・文字の上の印に使う)。大きさは CSS の倍率に合わせて変わるので、作るのは1回だけ
    if (p.hasText) return;
    p.hasText = true;
    const tl = h('div', { class: 'textLayer' });
    const layer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent({ includeMarkedContent: true }), container: tl, viewport: page.getViewport({ scale: zoom }) });
    await layer.render().catch(() => {});
    if (t !== token) return;
    tl.append(h('div', { class: 'endOfContent' }));
    p.text.replaceWith(tl);
    p.text = tl;
  }

  // 絵を持つページを KEEP 枚までにする。見えているものと、今のページに近いものを残す
  function keepNear(p) {
    const at = drawn.indexOf(p);
    if (at >= 0) drawn.splice(at, 1);
    drawn.push(p);
    const limit = Math.max(KEEP, visible.size);
    if (drawn.length <= limit) return;
    const cur = currentPage();
    drawn.sort((a, b) => Math.abs(b.index - cur) - Math.abs(a.index - cur));
    while (drawn.length > limit) {
      const far = drawn.find((x) => !visible.has(x.index));
      if (!far) break;
      drawn.splice(drawn.indexOf(far), 1);
      const blank = h('canvas', { class: 'pg-canvas' });
      far.canvas.replaceWith(blank);
      far.canvas = blank;
      far.drawnZ = 0;
      far.el.classList.add('loading');
    }
  }

  // 仮に入れた大きさを本当の大きさに直す。今より上のページが変わったら、見ている場所がずれないよう流す量も足す
  function fixGeom(p, geom) {
    if (p.geomReal) return;
    p.geomReal = true;
    if (p.geom.w === geom.w && p.geom.h === geom.h && p.geom.rot === geom.rot) { p.geom = geom; return; }
    const above = p.el.offsetTop + p.el.offsetHeight <= scroller.scrollTop;
    const before = p.el.offsetHeight;
    p.geom = geom;
    p.el.style.setProperty('--pw', String(geom.w));
    p.el.style.setProperty('--ph', String(geom.h));
    p.shapes.setAttribute('viewBox', `0 0 ${geom.w} ${geom.h}`);
    if (above) scroller.scrollTop += p.el.offsetHeight - before;
  }

  // 裏で全ページの本当の大きさを取る。描画の邪魔にならないよう、少しずつ進める
  async function readGeoms(t) {
    for (const p of pages) {
      if (t !== token) return;
      if (p.geomReal) continue;
      const page = await pdf.getPage(p.index + 1).catch(() => null);
      if (t !== token) return;
      if (page) fixGeom(p, pageGeom(page.view, page.rotate));
      if (p.index % 20 === 19) await new Promise((r) => setTimeout(r, 0));
    }
  }

  function reportCurrent() {
    onCurrentPage?.(currentPage());
  }

  // 画面の上の方に見えているページ
  function currentPage() {
    if (!pages.length || !visible.size) return 0;
    const top = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.25;
    let best = -1;
    for (const i of visible) {
      const r = pages[i].el.getBoundingClientRect();
      if (r.top <= top) best = Math.max(best, i);
    }
    return best >= 0 ? best : Math.min(...visible);
  }

  async function load(next, { keepPosition = false } = {}) {
    const at = keepPosition ? anchor() : null;
    token += 1;
    const t = token;
    pdf = next;
    textCache.clear();
    queue.clear();
    drawn.length = 0;
    firstDrawn = false;
    const first = await pdf.getPage(1);
    if (t !== token) return;
    const g1 = pageGeom(first.view, first.rotate);
    const old = pages;
    pages = [];
    for (let index = 0; index < pdf.numPages; index += 1) {
      // 前の版と同じページ数なら前の大きさを、そうでなければ 1 ページ目の大きさを仮に使う
      const prev = old.length === pdf.numPages ? old[index] : null;
      const geom = index === 0 ? g1 : prev ? prev.geom : g1;
      const keep = prev && prev.geom.w === geom.w && prev.geom.h === geom.h && prev.drawnZ;
      const canvas = keep ? prev.canvas : h('canvas', { class: 'pg-canvas' });
      const text = h('div', { class: 'textLayer' });
      const hits = h('div', { class: 'pg-hits' });
      const shapes = svg('svg', { class: 'pg-svg', viewBox: `0 0 ${geom.w} ${geom.h}`, preserveAspectRatio: 'none' });
      const over = h('div', { class: 'pg-over' }, shapes);
      const el = h('div', {
        class: keep ? 'pg' : 'pg loading', dataset: { index: String(index) }, role: 'img', 'aria-label': `${index + 1}ページ`,
        style: `--pw:${geom.w};--ph:${geom.h}`,
      }, canvas, text, hits, over);
      pages.push({ index, geom, geomReal: index === 0, el, canvas, text, hits, over, shapes, drawnZ: 0 });
    }
    io.disconnect();
    visible.clear();
    pagesEl.replaceChildren(...pages.map((p) => p.el));
    for (const p of pages) io.observe(p.el);
    if (at) restore(at);
    geomsDone = readGeoms(t);
    onPagesReady?.(pages);
  }

  // 拡大・縮小しても、見ていた場所がずれないようにする
  function anchor() {
    if (!pages.length) return null;
    const i = currentPage();
    const r = pages[i].el.getBoundingClientRect();
    const sr = scroller.getBoundingClientRect();
    return { i, frac: (sr.top - r.top) / Math.max(1, r.height), left: scroller.scrollLeft / Math.max(1, scroller.scrollWidth) };
  }
  function restore(a) {
    const p = pages[Math.min(a.i, pages.length - 1)];
    if (!p) return;
    const sr = scroller.getBoundingClientRect();
    const r = p.el.getBoundingClientRect();
    scroller.scrollTop += r.top - sr.top + a.frac * r.height;
    scroller.scrollLeft = a.left * scroller.scrollWidth;
  }

  function setZoom(next) {
    const v = Math.min(6, Math.max(0.1, next));
    if (Math.abs(v - z) < 1e-4) return z;
    const a = anchor();
    z = v;
    scroller.style.setProperty('--z', String(z));
    if (a) restore(a);
    clearTimeout(setZoom.timer);
    // 続けて拡大しているあいだは描き直さない
    setZoom.timer = setTimeout(schedule, 120);
    onZoomChange?.(z);
    return z;
  }
  let onZoomChange = null;
  function fitWidth() {
    if (!pages.length) return z;
    const maxW = Math.max(...pages.filter((p) => p.geomReal).map((p) => p.geom.w), pages[0].geom.w);
    return setZoom((scroller.clientWidth - 48) / maxW);
  }
  function fitPage() {
    if (!pages.length) return z;
    const p = pages[currentPage()];
    return setZoom(Math.min((scroller.clientWidth - 48) / p.geom.w, (scroller.clientHeight - 32) / p.geom.h));
  }

  function scrollToPage(i, { y = 0, smooth = false } = {}) {
    const p = pages[Math.max(0, Math.min(pages.length - 1, i))];
    if (!p) return;
    const sr = scroller.getBoundingClientRect();
    const r = p.el.getBoundingClientRect();
    scroller.scrollTo({ top: scroller.scrollTop + r.top - sr.top - 12 + y * z, behavior: smooth ? 'smooth' : 'auto' });
  }

  // 画面の点 → { x, y }(見えている向きのポイント)
  function pointIn(pageEl, clientX, clientY) {
    const r = pageEl.getBoundingClientRect();
    return { x: (clientX - r.left) / z, y: (clientY - r.top) / z };
  }

  async function textOf(i) {
    if (!textCache.has(i)) {
      textCache.set(i, pdf.getPage(i + 1).then((page) => pageText(page)));
    }
    return textCache.get(i);
  }

  // 検索の印。hits: [{ page, boxes }]、active: その中の何番目を強く見せるか
  function setHits(hits, active = -1) {
    for (const p of pages) p.hits.replaceChildren();
    hits.forEach((hit, n) => {
      const p = pages[hit.page];
      if (!p) return;
      for (const b of hit.boxes) {
        p.hits.append(h('div', { class: `hit${n === active ? ' is-active' : ''}`, style: box(b) }));
      }
    });
  }

  addEventListener('resize', () => schedule());
  scroller.addEventListener('scroll', () => reportCurrent(), { passive: true });

  return {
    load, setZoom, fitWidth, fitPage, scrollToPage, pointIn, textOf, setHits, currentPage,
    get zoom() { return z; },
    get pages() { return pages; },
    get pdf() { return pdf; },
    set onZoom(fn) { onZoomChange = fn; },
    // 全ページの本当の大きさがそろうのを待つ（書き込む前に使う）
    allGeoms: async () => { await geomsDone; return pages.map((p) => p.geom); },
    redraw() { for (const p of pages) p.drawnZ = 0; schedule(); },
    clear() { token += 1; io.disconnect(); visible.clear(); queue.clear(); drawn.length = 0; pages = []; pdf = null; pagesEl.replaceChildren(); },
  };
}

// ポイントの四角 → 位置の style(--z を掛ける)
export const box = (b) => `left:calc(var(--z) * ${b.x}px);top:calc(var(--z) * ${b.y}px);width:calc(var(--z) * ${b.w}px);height:calc(var(--z) * ${b.h}px)`;
