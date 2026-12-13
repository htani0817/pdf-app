/* 日本語の文字を PDF に書くためのフォント(Noto Sans JP)。使った字の形だけを埋め込む。
   フォントは大きい(約5.5MB)ので、文字を書く機能を初めて使うときに読み込む。

   pdf-lib の「subset: true」は、このフォントでは字の形が欠けて何も描かれないため使わない。
   代わりに subset: false で埋め込み、保存するときにフォントのバイト列を
   「字の番号はそのままで、使っていない字の形を空にしたもの」に差し替える。
   pdf-lib は元の字の番号をそのまま PDF に書く(CIDToGIDMap Identity)ので、番号を変えなければずれない。 */
const FONT_URL = new URL('../../vendor/fonts/NotoSansJP-Regular.ttf', import.meta.url).href;
let fontkitPromise = null;
let bytesPromise = null;
const perDoc = new WeakMap();

function loadParts() {
  fontkitPromise ??= import('../../vendor/fontkit/fontkit.mjs').then((m) => m.default);
  bytesPromise ??= fetch(FONT_URL).then((r) => {
    if (!r.ok) throw new Error('フォントを読み込めませんでした');
    return r.arrayBuffer();
  });
  return Promise.all([fontkitPromise, bytesPromise]);
}

// pdf-lib の文書ごとに1回だけ埋め込む
export function jpFont(doc) {
  if (!perDoc.has(doc)) {
    perDoc.set(doc, loadParts().then(async ([fontkit, bytes]) => {
      doc.registerFontkit(fontkit);
      const font = await doc.embedFont(bytes, { subset: false });
      trimOnSave(font.embedder);
      return font;
    }));
  }
  return perDoc.get(doc);
}

// 使った字を覚えておき、保存のときに使った字だけのフォントにする
function trimOnSave(emb) {
  if (!emb?.font || typeof emb.encodeText !== 'function') return;
  const used = new Map(); // 字の番号 → 字
  const remember = (text) => {
    for (const g of emb.font.layout(text, emb.fontFeatures).glyphs) used.set(g.id, g);
  };
  const encode = emb.encodeText.bind(emb);
  emb.encodeText = (text) => { remember(text); return encode(text); };
  const width = emb.widthOfTextAtSize?.bind(emb);
  if (width) emb.widthOfTextAtSize = (text, size) => { remember(text); return width(text, size); };
  // 幅の表と、コピーしたときの文字の対応も、使った字の分だけにする
  emb.glyphCache = {
    access: () => [...used.values()].sort((a, b) => a.id - b.id),
    invalidate() {},
  };
  emb.serializeFont = async () => keepGlyphs(new Uint8Array(emb.fontData), new Set(used.keys()));
}

// 先に読み込んでおく(ボタンを押したときの待ち時間を減らす)
export function preloadFont() {
  loadParts().catch(() => {});
}

// ---- TrueType の字の形を間引く ----
// 残す表。字の置き換え(GSUB)や位置の調整(GPOS)は、PDF に書いたあとは使わないので落とす
const KEEP_TABLES = ['OS/2', 'cmap', 'cvt ', 'fpgm', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post', 'prep'];

export function keepGlyphs(src, used) {
  const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const tables = new Map();
  const count = dv.getUint16(4);
  for (let i = 0; i < count; i += 1) {
    const p = 12 + i * 16;
    const tag = String.fromCharCode(src[p], src[p + 1], src[p + 2], src[p + 3]);
    tables.set(tag, { off: dv.getUint32(p + 8), len: dv.getUint32(p + 12) });
  }
  const head = tables.get('head');
  const loca = tables.get('loca');
  const glyf = tables.get('glyf');
  const maxp = tables.get('maxp');
  if (!head || !loca || !glyf || !maxp) return src; // TrueType の形でなければ、そのまま
  const longLoca = dv.getInt16(head.off + 50) === 1;
  const numGlyphs = dv.getUint16(maxp.off + 4);
  const at = (g) => (longLoca ? dv.getUint32(loca.off + g * 4) : dv.getUint16(loca.off + g * 2) * 2);

  // 組み合わせの字(部品を参照する字)は、部品も残す
  const keep = new Set([0]);
  for (const g of used) if (g < numGlyphs) keep.add(g);
  const stack = [...keep];
  while (stack.length) {
    const g = stack.pop();
    const s = at(g);
    if (at(g + 1) - s < 10) continue;
    let q = glyf.off + s;
    if (dv.getInt16(q) >= 0) continue; // 普通の字
    q += 10;
    for (;;) {
      const flags = dv.getUint16(q);
      const part = dv.getUint16(q + 2);
      if (part < numGlyphs && !keep.has(part)) { keep.add(part); stack.push(part); }
      q += 4 + (flags & 1 ? 4 : 2);
      if (flags & 8) q += 2;
      else if (flags & 0x40) q += 4;
      else if (flags & 0x80) q += 8;
      if (!(flags & 0x20)) break;
    }
  }

  // 新しい glyf と loca(いつも4バイトの形)
  let size = 0;
  for (const g of keep) size += (at(g + 1) - at(g) + 3) & ~3;
  const newGlyf = new Uint8Array(size);
  const newLoca = new Uint8Array((numGlyphs + 1) * 4);
  const lv = new DataView(newLoca.buffer);
  let o = 0;
  for (let g = 0; g < numGlyphs; g += 1) {
    lv.setUint32(g * 4, o);
    if (!keep.has(g)) continue;
    const s = at(g);
    const e = at(g + 1);
    newGlyf.set(src.subarray(glyf.off + s, glyf.off + e), o);
    o += (e - s + 3) & ~3;
  }
  lv.setUint32(numGlyphs * 4, o);

  const out = new Map();
  for (const tag of KEEP_TABLES) {
    const t = tables.get(tag);
    if (t) out.set(tag, src.slice(t.off, t.off + t.len));
  }
  out.set('glyf', newGlyf);
  out.set('loca', newLoca);
  const newHead = out.get('head');
  const hv = new DataView(newHead.buffer);
  hv.setUint32(8, 0); // checkSumAdjustment は後で入れる
  hv.setInt16(50, 1);
  // 字の名前の表(post 2.0)は大きいので、名前なし(3.0)にする
  const post = out.get('post');
  if (post && post.length >= 32) {
    const p3 = post.slice(0, 32);
    new DataView(p3.buffer).setUint32(0, 0x00030000);
    out.set('post', p3);
  }
  return buildFont(dv.getUint32(0), out);
}

function checksum(bytes) {
  const padded = bytes.length % 4 ? new Uint8Array((bytes.length + 3) & ~3) : bytes;
  if (padded !== bytes) padded.set(bytes);
  const v = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  let sum = 0;
  for (let i = 0; i < padded.length; i += 4) sum = (sum + v.getUint32(i)) >>> 0;
  return sum;
}

function buildFont(version, tables) {
  const tags = [...tables.keys()].sort();
  const n = tags.length;
  let total = 12 + n * 16;
  for (const t of tags) total += (tables.get(t).length + 3) & ~3;
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  const pow = 2 ** Math.floor(Math.log2(n));
  v.setUint32(0, version);
  v.setUint16(4, n);
  v.setUint16(6, pow * 16);
  v.setUint16(8, Math.log2(pow));
  v.setUint16(10, n * 16 - pow * 16);
  let off = 12 + n * 16;
  let headOff = 0;
  tags.forEach((tag, i) => {
    const data = tables.get(tag);
    const p = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[p + k] = tag.charCodeAt(k);
    v.setUint32(p + 4, checksum(data));
    v.setUint32(p + 8, off);
    v.setUint32(p + 12, data.length);
    out.set(data, off);
    if (tag === 'head') headOff = off;
    off += (data.length + 3) & ~3;
  });
  if (headOff) v.setUint32(headOff + 8, (0xB1B0AFBA - checksum(out)) >>> 0);
  return out;
}
