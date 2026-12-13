/* 分け方(1ページずつ・Nページごと・範囲)から、書き出すファイルの組を作る。ページ番号は 1 から数える。 */

const pad = (n, width) => String(n).padStart(width, '0');

/**
 * 「1-3, 5, 8-」のような書き方を読む。
 * @returns {{groups: number[][], error: string}} groups は 0 から数えたページの組
 */
export function parseRanges(text, count) {
  const groups = [];
  const parts = String(text)
    .replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0))
    .replace(/[～〜~ー－−–—]/g, '-')
    .replace(/[、，;；\s]+/g, ',')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) return { groups, error: '範囲を入れてください（例: 1-3, 4, 5-）' };
  for (const part of parts) {
    const m = /^(\d*)(-?)(\d*)$/.exec(part);
    if (!m || (!m[1] && !m[3])) return { groups: [], error: `「${part}」は読めません。1-3 や 5 のように書きます` };
    const from = m[1] ? Number(m[1]) : 1;
    const to = m[2] ? (m[3] ? Number(m[3]) : count) : from;
    if (from < 1 || to < 1 || from > count || to > count) return { groups: [], error: `「${part}」はページの数（${count}）を超えています` };
    if (from > to) return { groups: [], error: `「${part}」は始めが終わりより後ろです` };
    const g = [];
    for (let p = from; p <= to; p += 1) g.push(p - 1);
    groups.push(g);
  }
  return { groups, error: '' };
}

/**
 * @param {{count: number, mode: 'each'|'every'|'ranges', every: number, ranges: string, excluded: Set<number>}} opts
 * @returns {{groups: number[][], error: string}}
 */
export function planSplit({ count, mode, every, ranges, excluded }) {
  const kept = [];
  for (let i = 0; i < count; i += 1) if (!excluded.has(i)) kept.push(i);
  if (mode === 'each') return { groups: kept.map((i) => [i]), error: kept.length ? '' : 'すべてのページを外しています' };
  if (mode === 'every') {
    const n = Math.max(1, Math.floor(Number(every) || 1));
    const groups = [];
    for (let i = 0; i < kept.length; i += n) groups.push(kept.slice(i, i + n));
    return { groups, error: kept.length ? '' : 'すべてのページを外しています' };
  }
  const parsed = parseRanges(ranges, count);
  if (parsed.error) return parsed;
  const groups = parsed.groups.map((g) => g.filter((i) => !excluded.has(i))).filter((g) => g.length);
  return { groups, error: groups.length ? '' : '範囲のページをすべて外しています' };
}

// 書き出すファイルの名前。1ページなら「名前_p03.pdf」、続いたページなら「名前_p01-03.pdf」、飛び飛びなら「名前_part1.pdf」
export function groupFileName(base, group, index, count) {
  const width = String(count).length;
  const first = group[0] + 1;
  const last = group[group.length - 1] + 1;
  const contiguous = group.every((p, i) => i === 0 || p === group[i - 1] + 1);
  if (group.length === 1) return `${base}_p${pad(first, width)}.pdf`;
  if (contiguous) return `${base}_p${pad(first, width)}-${pad(last, width)}.pdf`;
  return `${base}_part${index + 1}.pdf`;
}

// 画面に出すページの書き方(「1–3, 5」)
export function describePages(group) {
  const runs = [];
  for (const p of group) {
    const last = runs[runs.length - 1];
    if (last && p === last[1] + 1) last[1] = p;
    else runs.push([p, p]);
  }
  return runs.map(([a, b]) => (a === b ? `${a + 1}` : `${a + 1}–${b + 1}`)).join(', ');
}
