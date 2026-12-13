/* ページの文字の並びと、その位置(見えている向きの座標・単位はポイント)。検索・墨消し・比較で使う。 */
import { loadPdfjs } from './pdfjs.js';

// pdf.js のページ → { text, items }。text はページの文字をつないだもの、items はそれぞれの文字の塊の位置
export async function pageText(page) {
  const pdfjs = await loadPdfjs();
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = [];
  let text = '';
  for (const it of tc.items) {
    if (typeof it.str !== 'string') continue;
    const tx = pdfjs.Util.transform(vp.transform, it.transform);
    const fh = Math.hypot(tx[2], tx[3]) || it.height || 1;
    const ul = Math.hypot(tx[0], tx[1]) || 1;
    items.push({
      start: text.length, str: it.str, w: it.width,
      o: [tx[4], tx[5]], u: [tx[0] / ul, tx[1] / ul], n: [tx[2] / fh, tx[3] / fh], fh,
    });
    text += it.str;
    if (it.hasEOL) text += '\n';
  }
  return { text, items };
}

// 文字の範囲 [start, end) が占める四角(塊ごとに1つ)
export function rangeBoxes({ items }, start, end) {
  const boxes = [];
  for (const it of items) {
    const len = it.str.length;
    if (!len) continue;
    const s = Math.max(start, it.start);
    const e = Math.min(end, it.start + len);
    if (s >= e) continue;
    const f0 = (s - it.start) / len;
    const f1 = (e - it.start) / len;
    const pts = [];
    for (const f of [f0, f1]) {
      const bx = it.o[0] + it.u[0] * it.w * f;
      const by = it.o[1] + it.u[1] * it.w * f;
      // 下へ 0.22 文字ぶん(下に出る字)、上へ 0.95 文字ぶん
      pts.push([bx - it.n[0] * it.fh * 0.22, by - it.n[1] * it.fh * 0.22]);
      pts.push([bx + it.n[0] * it.fh * 0.95, by + it.n[1] * it.fh * 0.95]);
    }
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    boxes.push({ x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y });
  }
  return boxes;
}

// 文字を探す(大文字・小文字は区別しない)。見つかった範囲の配列
export function findAll({ text }, query) {
  const q = query.toLowerCase();
  if (!q) return [];
  const hay = text.toLowerCase();
  const out = [];
  let at = hay.indexOf(q);
  while (at >= 0 && out.length < 5000) {
    out.push({ start: at, end: at + q.length });
    at = hay.indexOf(q, at + q.length);
  }
  return out;
}

// 正規表現で探す(電話番号やメールアドレスなどの墨消しに使う)
export function findPattern({ text }, re) {
  const out = [];
  for (const m of text.matchAll(re)) {
    if (!m[0]) continue;
    out.push({ start: m.index, end: m.index + m[0].length });
    if (out.length >= 5000) break;
  }
  return out;
}

// 墨消しでよく使う決まった形
export const PATTERNS = {
  email: { label: 'メールアドレス', re: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g },
  phone: { label: '電話番号', re: /(?:\+?\d{1,3}[-\s]?)?(?:\(?0\d{1,4}\)?[-\s]?)\d{1,4}[-\s]?\d{3,4}/g },
  postal: { label: '郵便番号', re: /〒?\s?\d{3}-\d{4}/g },
  card: { label: 'カード番号らしき数字', re: /\b(?:\d[ -]?){13,16}\b/g },
};
