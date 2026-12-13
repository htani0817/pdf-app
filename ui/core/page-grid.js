/* ページのサムネイルを格子に並べる。行(タイル)は key ごとに作り置きし、並べ替えでは同じ要素を並べ直す
   (描いたサムネイルを捨てないため)。
   merge: ドラッグで並べ替え・回転・削除 / split: 回転・含める/外す */
import { h, svg } from './dom.js';
import { createThumb, placeThumb, copyThumb } from './thumbs.js';
import { getSource } from './sources.js';

const ICON = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
export const rotateIcon = () => svg('svg', ICON,
  svg('path', { d: 'M20 11a8 8 0 1 0-2.34 5.66' }),
  svg('path', { d: 'M20 4v7h-7' }));
export const trashIcon = () => svg('svg', ICON,
  svg('path', { d: 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3' }));
export const gripIcon = () => svg('svg', ICON,
  ...[[9, 5], [9, 12], [9, 19], [15, 5], [15, 12], [15, 19]].map(([cx, cy]) => svg('circle', { cx, cy, r: 1 })));
export const copyIcon = () => svg('svg', ICON, svg('rect', { x: 8, y: 8, width: 12, height: 12, rx: 2 }), svg('path', { d: 'M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2' }));
const eyeOffIcon = () => svg('svg', ICON, svg('path', { d: 'M5 12h14' }));
const checkIcon = () => svg('svg', ICON, svg('path', { d: 'm5 12 5 5 9-10' }));

export function createPageGrid(listEl, { mode, onMove, onRotate, onRemove, onToggle, onThumb, onDuplicate }) {
  const tiles = new Map();

  function tileFor(item) {
    let t = tiles.get(item.key);
    if (t) return t;
    const src = getSource(item.src);
    const canvas = createThumb(src.doc, item.page, () => onThumb?.(item.key));
    const frame = h('div', { class: 'tile-frame' }, canvas);
    const no = h('span', { class: 'tile-no' });
    const sub = h('span', { class: 'tile-sub' });
    const badge = h('span', { class: 'tile-badge' });
    const rotBtn = h('button', { type: 'button', class: 'icon-btn', title: '右に90°回す', onClick: () => onRotate(item.key) }, rotateIcon());
    const tools = h('div', { class: 'tile-tools' });
    let grip = null;
    let toggle = null;
    let del = null;
    if (mode === 'merge') {
      grip = h('button', { type: 'button', class: 'icon-btn grip', title: 'ドラッグで並べ替え（矢印キーでも動きます）' }, gripIcon());
      grip.addEventListener('keydown', (e) => {
        const d = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
        if (!d) return;
        e.preventDefault();
        const at = order.indexOf(item.key);
        const gap = d < 0 ? at - 1 : at + 2;
        if (gap < 0 || gap > order.length) return;
        refocus = grip;
        onMove(item.key, gap);
      });
      del = h('button', { type: 'button', class: 'icon-btn', title: 'このページを外す', onClick: () => onRemove(item.key) }, trashIcon());
      tools.append(grip, rotBtn);
      if (onDuplicate) tools.append(h('button', { type: 'button', class: 'icon-btn', title: 'このページを複製', 'aria-label': 'このページを複製', onClick: () => onDuplicate(item.key) }, copyIcon()));
      tools.append(del);
    } else {
      toggle = h('button', { type: 'button', class: 'icon-btn toggle', onClick: () => onToggle(item.key) });
      tools.append(rotBtn, toggle);
    }
    const li = h('li', { class: 'tile', dataset: { key: item.key } }, frame,
      h('div', { class: 'tile-bar' }, no, sub, badge), tools);
    if (mode === 'merge') li.addEventListener('pointerdown', (e) => startDrag(e, item.key));
    t = { li, canvas, no, sub, badge, rotBtn, grip, toggle, del, rot: -1 };
    tiles.set(item.key, t);
    return t;
  }

  let order = [];
  let refocus = null;

  /** @param {{key, src, page, rot, label?: string, excluded?: boolean, badge?: string}[]} items */
  function render(items) {
    order = items.map((i) => i.key);
    const active = refocus || (listEl.contains(document.activeElement) ? document.activeElement : null);
    refocus = null;
    const total = items.length;
    const lis = items.map((item, at) => {
      const t = tileFor(item);
      if (t.rot !== item.rot) { placeThumb(t.canvas, item.rot); t.rot = item.rot; }
      const src = getSource(item.src);
      const pageNo = item.page + 1;
      t.no.textContent = String(mode === 'merge' ? at + 1 : pageNo);
      t.sub.textContent = item.label ?? (src.doc.kind === 'pdf' || src.doc.kind === 'rust' ? `${src.name} · p${pageNo}` : src.name);
      t.sub.title = t.sub.textContent;
      t.badge.textContent = item.badge || '';
      t.badge.hidden = !item.badge;
      const name = mode === 'merge' ? `${at + 1}枚目（${t.sub.textContent}）` : `${pageNo}ページ`;
      t.li.setAttribute('aria-label', name);
      t.rotBtn.setAttribute('aria-label', `${name}を右に90°回す`);
      if (t.grip) t.grip.setAttribute('aria-label', `${name}を動かす。${at + 1} / ${total}。矢印キーで前後へ`);
      if (t.del) t.del.setAttribute('aria-label', `${name}を外す`);
      if (t.toggle) {
        const kept = !item.excluded;
        t.toggle.replaceChildren(kept ? checkIcon() : eyeOffIcon());
        t.toggle.setAttribute('aria-pressed', String(kept));
        t.toggle.setAttribute('aria-label', `${name}を書き出しに含める`);
        t.toggle.title = kept ? '書き出しに含めています（押すと外す）' : '書き出しから外しています（押すと含める）';
      }
      t.li.dataset.excluded = String(Boolean(item.excluded));
      return t.li;
    });
    listEl.replaceChildren(...lis);
    if (active && listEl.contains(active)) active.focus({ preventScroll: true });
  }

  const thumbFor = (key) => tiles.get(key)?.canvas;

  // 使わなくなったタイルを捨てる(元に戻す用に残したものも含めて)
  function forget(keep) {
    for (const key of tiles.keys()) if (!keep.has(key)) tiles.delete(key);
  }

  // ---- ドラッグで並べ替え。マウスはタイルのどこからでも、指はつまみから ----
  function startDrag(e, key) {
    if (e.button !== 0) return;
    if (e.target.closest('button') && !e.target.closest('.grip')) return;
    if (e.pointerType !== 'mouse' && !e.target.closest('.grip')) return;
    const t = tiles.get(key);
    const li = t.li;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let ghost = null;
    let gap = -1;
    let px = x0;
    let py = y0;
    let scrollReq = 0;
    try { li.setPointerCapture(e.pointerId); } catch { /* 捕まえられなくても動かせる */ }
    if (e.pointerType === 'mouse') e.preventDefault();

    const others = () => [...listEl.children];
    const clear = () => others().forEach((el) => { delete el.dataset.drop; });

    function begin() {
      li.classList.add('is-dragging');
      document.body.classList.add('is-sorting');
      const r = li.getBoundingClientRect();
      ghost = li.cloneNode(true);
      ghost.classList.add('drag-ghost');
      ghost.classList.remove('is-dragging');
      ghost.style.width = `${r.width}px`;
      ghost.removeAttribute('aria-label');
      ghost.setAttribute('aria-hidden', 'true');
      const gc = ghost.querySelector('canvas');
      gc.width = t.canvas.width;
      gc.height = t.canvas.height;
      gc.getContext('2d').drawImage(t.canvas, 0, 0);
      document.body.append(ghost);
      ghost._dx = x0 - r.left;
      ghost._dy = y0 - r.top;
      scrollLoop();
    }

    function locate() {
      ghost.style.transform = `translate(${px - ghost._dx}px, ${py - ghost._dy}px) rotate(2deg)`;
      const els = others();
      let best = null;
      let bestD = Infinity;
      els.forEach((el, i) => {
        const b = el.getBoundingClientRect();
        const cx = b.left + b.width / 2;
        const cy = b.top + b.height / 2;
        const dx = Math.max(0, Math.abs(px - cx) - b.width / 2);
        const dy = Math.max(0, Math.abs(py - cy) - b.height / 2);
        const d = dx * dx + dy * dy * 4;
        if (d < bestD || (d === bestD && best && Math.abs(px - cx) < best.dist)) { bestD = d; best = { i, el, cx, dist: Math.abs(px - cx) }; }
      });
      clear();
      if (!best) return;
      const after = px > best.cx;
      gap = best.i + (after ? 1 : 0);
      best.el.dataset.drop = after ? 'after' : 'before';
    }

    function scrollLoop() {
      scrollReq = requestAnimationFrame(() => {
        const edge = 72;
        let dy = 0;
        if (py < edge + 56) dy = -Math.ceil((edge + 56 - py) / 6);
        else if (py > innerHeight - edge) dy = Math.ceil((py - (innerHeight - edge)) / 6);
        if (dy) { scrollBy(0, dy); locate(); }
        scrollLoop();
      });
    }

    const handleMove = (ev) => {
      px = ev.clientX;
      py = ev.clientY;
      if (!ghost) {
        if (Math.hypot(px - x0, py - y0) < 6) return;
        begin();
      }
      locate();
    };
    const end = (commit) => {
      li.removeEventListener('pointermove', handleMove);
      li.removeEventListener('pointerup', onUp);
      li.removeEventListener('pointercancel', onCancel);
      cancelAnimationFrame(scrollReq);
      clear();
      li.classList.remove('is-dragging');
      document.body.classList.remove('is-sorting');
      if (!ghost) return;
      ghost.remove();
      if (commit && gap >= 0) onMove(key, gap);
    };
    const onUp = () => end(true);
    const onCancel = () => end(false);
    li.addEventListener('pointermove', handleMove);
    li.addEventListener('pointerup', onUp);
    li.addEventListener('pointercancel', onCancel);
  }

  return { render, thumbFor, forget, copyThumb };
}
