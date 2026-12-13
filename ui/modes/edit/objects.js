/* まだ PDF に書き込んでいない「置いたもの」(文字・画像・注釈・墨消しの印など)。
   ページの上で動かす・大きさを変える・消すができ、「確定」したときにまとめて PDF に書き込む。
   位置は見えている向きのポイント(viewer.js と同じ)。 */
import { h, svg, nextId } from '../../core/dom.js';
import { box as boxStyle } from './viewer.js';

const MIN = 6;
const hasBox = (o) => Boolean(o.box);

export function createObjects(viewer, scroller, { onChange, onSelect } = {}) {
  let list = [];
  let selected = null;
  let mode = { kind: 'none' };
  const els = new Map();

  const find = (id) => list.find((o) => o.id === id);

  function setMode(next) {
    mode = next || { kind: 'none' };
    scroller.dataset.mode = mode.kind;
    if (mode.cursor) scroller.style.setProperty('--ed-cursor', mode.cursor);
    else scroller.style.removeProperty('--ed-cursor');
  }

  function add(o) {
    o.id = nextId('ob');
    list.push(o);
    renderOne(o);
    select(o.id);
    onChange?.();
    return o;
  }
  function remove(id) {
    const o = find(id);
    if (!o) return;
    list = list.filter((x) => x !== o);
    els.get(id)?.remove();
    els.delete(id);
    if (selected === id) select(null);
    onChange?.();
  }
  function update(id, patch) {
    const o = find(id);
    if (!o) return;
    Object.assign(o, patch);
    renderOne(o);
    onChange?.();
  }
  function clear(test = () => true) {
    for (const o of list.filter(test)) { els.get(o.id)?.remove(); els.delete(o.id); }
    list = list.filter((o) => !test(o));
    if (selected && !find(selected)) select(null);
    onChange?.();
  }
  function select(id) {
    if (selected) els.get(selected)?.classList.remove('is-selected');
    selected = id && find(id) ? id : null;
    if (selected) els.get(selected)?.classList.add('is-selected');
    onSelect?.(selected ? find(selected) : null);
  }

  // ---- 見た目 ----
  function renderAll() {
    for (const el of els.values()) el.remove();
    els.clear();
    for (const o of list) renderOne(o);
    if (selected) els.get(selected)?.classList.add('is-selected');
  }

  function renderOne(o) {
    els.get(o.id)?.remove();
    const p = viewer.pages[o.page];
    if (!p) return;
    let el;
    if (o.rects) {
      el = h('div', { class: `ob-rects ob-${o.type}`, dataset: { id: o.id } },
        o.rects.map((r) => h('div', { class: 'ob-rect', style: `${boxStyle(r)};--c:${o.color}` })));
      p.over.append(el);
    } else if (o.strokes || o.a) {
      const w = o.width || 2;
      const d = o.strokes
        ? o.strokes.map((pts) => pts.map((q, i) => `${i ? 'L' : 'M'}${q[0]} ${q[1]}`).join(' ') + (pts.length === 1 ? ` l0.1 0` : '')).join(' ')
        : lineD(o);
      el = svg('g', { class: 'ob-g', 'data-id': o.id },
        svg('path', { d, class: 'ob-hit', 'stroke-width': Math.max(10, w + 8) }),
        svg('path', { d, class: 'ob-stroke', stroke: o.color, 'stroke-width': w, 'stroke-opacity': o.opacity ?? 1 }));
      p.shapes.append(el);
    } else {
      el = h('div', { class: `ob ob-${o.type}`, dataset: { id: o.id }, style: `${boxStyle(o.box)};--c:${o.color || '#000'}` });
      fill(o, el);
      el.append(h('button', { type: 'button', class: 'ob-x', 'aria-label': '消す', title: '消す（Delete）', text: '×' }));
      if (o.type !== 'note') el.append(h('span', { class: 'ob-h', 'aria-hidden': 'true' }));
      p.over.append(el);
    }
    els.set(o.id, el);
    if (selected === o.id) el.classList.add('is-selected');
  }

  function lineD(o) {
    let d = `M${o.a.x} ${o.a.y} L${o.b.x} ${o.b.y}`;
    if (o.type === 'arrow') {
      const ang = Math.atan2(o.b.y - o.a.y, o.b.x - o.a.x);
      const len = Math.max(8, (o.width || 2) * 4);
      for (const s of [Math.PI * 0.85, -Math.PI * 0.85]) d += ` M${o.b.x} ${o.b.y} L${o.b.x + Math.cos(ang + s) * len} ${o.b.y + Math.sin(ang + s) * len}`;
    }
    return d;
  }

  // 中身(種類ごと)
  function fill(o, el) {
    const fs = `font-size:calc(var(--z) * ${o.size || 14}px)`;
    switch (o.type) {
      case 'text':
      case 'edittext':
      case 'freetext': {
        const ta = h('textarea', {
          class: 'ob-text', spellcheck: 'false', 'aria-label': '文字',
          style: `${fs};color:${o.color || '#000'};${o.bg ? `background:${o.bg};` : ''}${o.fill ? `background:${o.fill};` : ''}${o.border ? `border-color:${o.border};` : ''}`,
        });
        ta.value = o.text || '';
        ta.addEventListener('input', () => {
          o.text = ta.value;
          // 文字が増えたら枠を下へ広げる
          const need = ta.scrollHeight / viewer.zoom;
          if (need > o.box.h + 0.5) { o.box.h = need; el.style.height = `calc(var(--z) * ${need}px)`; }
          onChange?.();
        });
        el.append(ta);
        break;
      }
      case 'image':
      case 'sign':
      case 'mark':
        el.append(h('img', { src: o.src, alt: '', draggable: 'false' }));
        break;
      case 'stamp':
        el.append(h('span', { class: 'ob-stamp-label', text: o.label, style: `font-size:calc(var(--z) * ${Math.min(o.box.h * (o.sub ? 0.42 : 0.56), o.box.w / Math.max(1, o.label.length) * 0.9)}px)` }));
        if (o.sub) el.append(h('span', { class: 'ob-stamp-sub', text: o.sub, style: `font-size:calc(var(--z) * ${Math.min(o.box.h * 0.18, o.box.w / Math.max(1, o.sub.length) * 1.4)}px)` }));
        break;
      case 'note':
        el.title = o.text || 'メモ（ダブルクリックで書き直す）';
        el.append(h('span', { class: 'ob-note-icon', 'aria-hidden': 'true' }));
        break;
      case 'link':
        el.append(h('span', { class: 'ob-tag', text: o.url ? o.url : `${(o.pageIndex ?? 0) + 1}ページへ` }));
        break;
      case 'field':
        el.append(h('span', { class: 'ob-tag', text: `${{ text: '文字', multiline: '複数行', checkbox: 'チェック', radio: 'ラジオ', dropdown: 'リスト', list: '一覧' }[o.kind] || o.kind}: ${o.name}` }));
        break;
      case 'redact':
        el.append(h('span', { class: 'ob-tag', text: '墨消し' }));
        break;
      case 'crop':
        el.append(h('span', { class: 'ob-tag', text: '切り抜く範囲' }));
        break;
      default:
        break;
    }
  }

  // ---- 操作 ----
  const pageOf = (target) => target.closest?.('.pg');
  const idOf = (target) => target.closest?.('[data-id]')?.dataset.id || target.closest?.('[data-id]')?.getAttribute('data-id');

  function clampBox(b, geom) {
    b.w = Math.max(MIN, Math.min(b.w, geom.w));
    b.h = Math.max(MIN, Math.min(b.h, geom.h));
    b.x = Math.max(0, Math.min(geom.w - b.w, b.x));
    b.y = Math.max(0, Math.min(geom.h - b.h, b.y));
    return b;
  }

  function drag(e, onMove, onUp) {
    const target = e.target;
    const move = (ev) => onMove(ev);
    const up = (ev) => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      onUp?.(ev);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
    return target;
  }

  scroller.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const pg = pageOf(e.target);
    if (!pg) { select(null); return; }
    const index = Number(pg.dataset.index);
    const page = viewer.pages[index];
    const z = () => viewer.zoom;
    const start = viewer.pointIn(pg, e.clientX, e.clientY);
    const id = idOf(e.target);

    // 置いたものを触った
    if (id && find(id)) {
      const o = find(id);
      if (e.target.closest('.ob-x')) { e.preventDefault(); remove(id); return; }
      const wasSelected = selected === id;
      select(id);
      const editing = e.target.closest('textarea');
      if (editing && wasSelected) return;
      if (o.rects) return;
      e.preventDefault();
      const resize = e.target.closest('.ob-h');
      const orig = JSON.parse(JSON.stringify({ box: o.box, a: o.a, b: o.b, strokes: o.strokes }));
      let moved = false;
      drag(e, (ev) => {
        const pt = viewer.pointIn(pg, ev.clientX, ev.clientY);
        const dx = pt.x - start.x;
        const dy = pt.y - start.y;
        if (!moved && Math.hypot(dx * z(), dy * z()) < 3) return;
        moved = true;
        if (hasBox(o)) {
          if (resize) {
            let w = orig.box.w + dx;
            let hh = orig.box.h + dy;
            if (o.aspect) hh = w / o.aspect;
            o.box = clampBox({ x: orig.box.x, y: orig.box.y, w, h: hh }, page.geom);
            if (o.aspect) o.box.h = o.box.w / o.aspect;
          } else {
            o.box = clampBox({ ...orig.box, x: orig.box.x + dx, y: orig.box.y + dy }, page.geom);
          }
          const el = els.get(o.id);
          el.style.cssText = `${boxStyle(o.box)};--c:${o.color || '#000'}`;
          if (o.type === 'stamp') renderOne(o);
        } else if (o.a) {
          o.a = { x: orig.a.x + dx, y: orig.a.y + dy };
          o.b = { x: orig.b.x + dx, y: orig.b.y + dy };
          renderOne(o);
        } else if (o.strokes) {
          o.strokes = orig.strokes.map((pts) => pts.map((q) => [q[0] + dx, q[1] + dy]));
          renderOne(o);
        }
      }, () => {
        if (moved) onChange?.();
        else if (editing) editing.focus();
      });
      return;
    }

    select(null);
    const k = mode.kind;
    if (k === 'none' || k === 'textsel' || k === 'textclick') return;
    e.preventDefault();

    if (k === 'point') {
      mode.create(index, start, page);
      return;
    }
    if (k === 'box') {
      const band = h('div', { class: 'ob-band' });
      page.over.append(band);
      let b = { x: start.x, y: start.y, w: 0, h: 0 };
      drag(e, (ev) => {
        const pt = viewer.pointIn(pg, ev.clientX, ev.clientY);
        const x = Math.max(0, Math.min(page.geom.w, pt.x));
        const y = Math.max(0, Math.min(page.geom.h, pt.y));
        b = { x: Math.min(start.x, x), y: Math.min(start.y, y), w: Math.abs(x - start.x), h: Math.abs(y - start.y) };
        band.style.cssText = boxStyle(b);
      }, () => {
        band.remove();
        if (b.w < 4 && b.h < 4) {
          const [dw, dh] = mode.defaultSize || [160, 40];
          b = { x: start.x, y: start.y, w: dw, h: dh };
        }
        mode.create(index, clampBox(b, page.geom), page);
      });
      return;
    }
    if (k === 'ink' || k === 'line') {
      const live = svg('path', { class: 'ob-stroke', stroke: mode.color || '#000', 'stroke-width': mode.width || 2 });
      page.shapes.append(live);
      const pts = [[start.x, start.y]];
      let end = start;
      drag(e, (ev) => {
        end = viewer.pointIn(pg, ev.clientX, ev.clientY);
        if (k === 'ink') {
          const last = pts[pts.length - 1];
          if (Math.hypot(end.x - last[0], end.y - last[1]) * z() < 2) return;
          pts.push([end.x, end.y]);
          live.setAttribute('d', pts.map((q, i) => `${i ? 'L' : 'M'}${q[0]} ${q[1]}`).join(' '));
        } else {
          live.setAttribute('d', `M${start.x} ${start.y} L${end.x} ${end.y}`);
        }
      }, () => {
        live.remove();
        if (k === 'ink') mode.create(index, { points: pts }, page);
        else if (Math.hypot(end.x - start.x, end.y - start.y) > 3) mode.create(index, { a: start, b: end }, page);
      });
      return;
    }
    if (k === 'custom') mode.down?.(index, start, e, pg);
  });

  // ダブルクリック(メモの書き直しなど)
  scroller.addEventListener('dblclick', (e) => {
    const id = idOf(e.target);
    const o = id && find(id);
    if (o && mode.edit) mode.edit(o);
  });

  // 文字を選んだとき(ハイライトなど)
  scroller.addEventListener('pointerup', (e) => {
    if (mode.kind === 'textsel') setTimeout(() => readSelection(), 0);
    if (mode.kind === 'textclick') {
      const span = e.target.closest?.('.textLayer span');
      const pg = pageOf(e.target);
      if (!span || !pg || !span.textContent.trim()) return;
      const r = span.getBoundingClientRect();
      const a = viewer.pointIn(pg, r.left, r.top);
      const b = viewer.pointIn(pg, r.right, r.bottom);
      mode.onSpan?.(Number(pg.dataset.index), { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y }, span.textContent, span);
    }
  });

  function readSelection() {
    const sel = getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const byPage = new Map();
    for (let i = 0; i < sel.rangeCount; i += 1) {
      for (const r of sel.getRangeAt(i).getClientRects()) {
        if (r.width < 1 || r.height < 1) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const pg = document.elementsFromPoint(cx, cy).find((el) => el.classList?.contains('pg'));
        if (!pg) continue;
        const a = viewer.pointIn(pg, r.left, r.top);
        const b = viewer.pointIn(pg, r.right, r.bottom);
        const idx = Number(pg.dataset.index);
        if (!byPage.has(idx)) byPage.set(idx, []);
        byPage.get(idx).push({ x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y });
      }
    }
    const text = sel.toString();
    sel.removeAllRanges();
    for (const [idx, rects] of byPage) mode.onSelect?.(idx, mergeLines(rects), text);
  }

  // 同じ行の四角をつなぐ
  function mergeLines(rects) {
    const out = [];
    for (const r of rects.sort((p, q) => p.y - q.y || p.x - q.x)) {
      const last = out[out.length - 1];
      if (last && Math.abs(last.y - r.y) < r.h * 0.5 && Math.abs(last.h - r.h) < r.h * 0.5 && r.x <= last.x + last.w + r.h) {
        const x = Math.min(last.x, r.x);
        const y = Math.min(last.y, r.y);
        last.w = Math.max(last.x + last.w, r.x + r.w) - x;
        last.h = Math.max(last.y + last.h, r.y + r.h) - y;
        last.x = x;
        last.y = y;
      } else {
        out.push({ ...r });
      }
    }
    return out;
  }

  // キーボード: 消す・少しずつ動かす
  // 選んでいるものがあるとき、キーを処理したら true
  function handleKey(e) {
    if (!selected || e.target.closest?.('textarea, input, select')) return false;
    const o = find(selected);
    if (!o) return false;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); remove(o.id); return true; }
    if (e.key === 'Escape') { select(null); return true; }
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!d || !o.box) return false;
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    o.box = clampBox({ ...o.box, x: o.box.x + d[0] * step, y: o.box.y + d[1] * step }, viewer.pages[o.page].geom);
    renderOne(o);
    onChange?.();
    return true;
  }

  return {
    add, remove, update, clear, select, setMode, renderAll, handleKey,
    get list() { return list; },
    get selected() { return selected ? find(selected) : null; },
    get mode() { return mode; },
    removeLast() { const o = list[list.length - 1]; if (o) remove(o.id); return Boolean(o); },
  };
}
