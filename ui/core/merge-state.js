/* 結合の並び順。中身は「ページの並び」1本だけで持つ。
   一覧に出す「ファイル」は、同じファイルのページが続いているところ(ブロック)として、並びから毎回求める。
   ページを1枚だけ別の場所へ動かすと、そのファイルは一覧で2つのブロックに分かれる。 */
import { nextId } from './dom.js';

const HISTORY = 100;

export function createMergeState(onChange) {
  /** @type {{key: string, src: string, page: number, rot: number}[]} */
  let items = [];
  const past = [];
  const future = [];

  function set(next) {
    past.push(items);
    if (past.length > HISTORY) past.shift();
    future.length = 0;
    items = next;
    onChange();
  }

  const state = {
    get items() { return items; },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },

    blocks() {
      const blocks = [];
      items.forEach((item, at) => {
        const last = blocks[blocks.length - 1];
        if (last && last.src === item.src) last.items.push(item);
        else blocks.push({ id: `b-${item.key}`, src: item.src, start: at, items: [item] });
      });
      return blocks;
    },

    /** @param {{src: string, page: number, rot?: number}[]} list 末尾に足すページ */
    addPages(list) {
      if (!list.length) return;
      set([...items, ...list.map((p) => ({ key: nextId('pg'), src: p.src, page: p.page, rot: p.rot || 0 }))]);
    },

    // ページを to の位置(動かす前の並びで数えた、入る隙間の番号)へ動かす
    movePage(key, gap) {
      const from = items.findIndex((i) => i.key === key);
      if (from < 0) return;
      const to = gap > from ? gap - 1 : gap;
      if (to === from) return;
      const next = items.slice();
      const [moved] = next.splice(from, 1);
      next.splice(Math.max(0, Math.min(next.length, to)), 0, moved);
      set(next);
    },

    // ブロックを、ブロックの並びで to 番目へ動かす
    moveBlock(blockId, to) {
      const blocks = state.blocks();
      const from = blocks.findIndex((b) => b.id === blockId);
      if (from < 0) return;
      const t = Math.max(0, Math.min(blocks.length - 1, to));
      if (t === from) return;
      const [moved] = blocks.splice(from, 1);
      blocks.splice(t, 0, moved);
      set(blocks.flatMap((b) => b.items));
    },

    rotate(keys, by) {
      const set_ = new Set(keys);
      set(items.map((i) => (set_.has(i.key) ? { ...i, rot: (((i.rot + by) % 360) + 360) % 360 } : i)));
    },

    remove(keys) {
      const set_ = new Set(keys);
      set(items.filter((i) => !set_.has(i.key)));
    },

    clear() { if (items.length) set([]); },

    // ページの写しを、すぐ後ろに入れる
    duplicate(key) {
      const at = items.findIndex((i) => i.key === key);
      if (at < 0) return;
      const next = items.slice();
      next.splice(at + 1, 0, { ...items[at], key: nextId('pg') });
      set(next);
    },

    // 並びを最初から作り直す(元に戻す履歴も消す)
    reset(list) {
      items = list.map((p) => ({ key: nextId('pg'), src: p.src, page: p.page, rot: p.rot || 0 }));
      past.length = 0;
      future.length = 0;
      onChange();
    },

    undo() {
      if (!past.length) return;
      future.push(items);
      items = past.pop();
      onChange();
    },
    redo() {
      if (!future.length) return;
      past.push(items);
      items = future.pop();
      onChange();
    },
  };
  return state;
}
