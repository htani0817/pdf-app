/* 結合の並び順を、ファイル(ブロック)単位で見せる一覧。上の行ほど先のページになる。
   つまみを上下にドラッグするか、矢印キーで並べ替える。 */
import { h } from './dom.js';
import { getSource } from './sources.js';
import { copyThumb } from './thumbs.js';
import { rotateIcon, trashIcon, gripIcon } from './page-grid.js';
import { describePages } from './split-plan.js';

export function createBlockList(listEl, { state, thumbFor }) {
  let refocus = null;
  const thumbs = new Map(); // block id → 小さな canvas

  function render() {
    const blocks = state.blocks();
    const n = blocks.length;
    const seen = new Set();
    listEl.replaceChildren(...blocks.map((b, i) => {
      seen.add(b.id);
      return row(b, i, n);
    }));
    for (const id of thumbs.keys()) if (!seen.has(id)) thumbs.delete(id);
    if (refocus) {
      listEl.querySelector(`[data-id="${refocus.id}"] .${refocus.part}`)?.focus();
      refocus = null;
    }
  }

  function row(block, index, n) {
    const src = getSource(block.src);
    const first = block.items[0];
    const thumb = h('canvas', { class: 'thumb', width: 72, height: 96, 'aria-hidden': 'true' });
    thumbs.set(block.id, { canvas: thumb, key: first.key, rot: first.rot });
    copyThumb(thumbFor(first.key), thumb, first.rot);

    const total = getSource(block.src).doc.pages.length;
    const pages = block.items.map((i) => i.page);
    const isWhole = total === pages.length && pages.every((p, i) => p === i);
    const sub = src.doc.kind === 'image' || src.doc.image
      ? '画像 → A4 の1ページ'
      : `${isWhole ? '全' : 'p' + describePages(pages) + ' · '}${pages.length}ページ`;

    const grip = h('button', {
      type: 'button', class: 'grip',
      'aria-label': `${src.name}の順番を変える。${index + 1} / ${n}。上下の矢印キーで動かせます`,
      title: 'ドラッグで並べ替え',
      onKeydown: (e) => {
        const d = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
        if (!d) return;
        e.preventDefault();
        refocus = { id: block.id, part: 'grip' };
        state.moveBlock(block.id, index + d);
      },
    }, gripIcon());
    grip.addEventListener('pointerdown', (e) => dragReorder(e, block));

    const keys = block.items.map((i) => i.key);
    const li = h('li', { class: 'block-row', dataset: { id: block.id } },
      grip,
      h('span', { class: 'block-order', text: String(index + 1), 'aria-hidden': 'true' }),
      thumb,
      h('span', { class: 'block-text' },
        h('span', { class: 'block-name', text: src.name, title: src.name }),
        h('span', { class: 'block-sub', text: sub })),
      h('button', {
        type: 'button', class: 'icon-btn rot', title: 'このファイルのページをすべて右に90°回す', 'aria-label': `${src.name}を右に90°回す`,
        onClick: () => { refocus = { id: block.id, part: 'rot' }; state.rotate(keys, 90); },
      }, rotateIcon()),
      h('button', {
        type: 'button', class: 'icon-btn', title: '並びから外す', 'aria-label': `${src.name}を並びから外す`,
        onClick: () => state.remove(keys),
      }, trashIcon()));
    return li;
  }

  // つまみを上下にドラッグして並べ替える。指の位置より上にある行の数で、入る場所を決める
  function dragReorder(e, block) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const grip = e.currentTarget;
    const rows = [...listEl.children];
    const self = rows.find((r) => r.dataset.id === block.id);
    const others = rows.filter((r) => r !== self);
    const y0 = e.clientY;
    let moving = false;
    let target = -1;
    try { grip.setPointerCapture(e.pointerId); } catch { /* 捕まえられなくても動かせる */ }

    const clear = () => rows.forEach((r) => { delete r.dataset.drop; });
    const onMove = (ev) => {
      if (!moving && Math.abs(ev.clientY - y0) < 4) return;
      moving = true;
      self.classList.add('is-dragging');
      target = others.filter((r) => { const b = r.getBoundingClientRect(); return b.top + b.height / 2 < ev.clientY; }).length;
      clear();
      if (target < others.length) others[target].dataset.drop = 'before';
      else if (others.length) others[others.length - 1].dataset.drop = 'after';
    };
    const onUp = () => {
      grip.removeEventListener('pointermove', onMove);
      grip.removeEventListener('pointerup', onUp);
      grip.removeEventListener('pointercancel', onUp);
      clear();
      self.classList.remove('is-dragging');
      if (!moving) return;
      state.moveBlock(block.id, target);
    };
    grip.addEventListener('pointermove', onMove);
    grip.addEventListener('pointerup', onUp);
    grip.addEventListener('pointercancel', onUp);
  }

  // サムネイルが描けたら、そのページを先頭に持つ行の目印も描き直す
  function refreshThumb(key) {
    for (const t of thumbs.values()) if (t.key === key) copyThumb(thumbFor(key), t.canvas, t.rot);
  }

  return { render, refreshThumb };
}
