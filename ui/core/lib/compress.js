/* 圧縮。大きな写真を小さく描き直して JPEG にし、圧縮されていない部品を縮め、使われない部品を捨てる。
   文字や図形(線で描かれたもの)はそのまま。 */
import { PDFName, PDFArray, PDFRawStream, PDFRef, PDFNumber, PDFDict, PDFStream } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { removeUnused } from './cleanup.js';

export const LEVELS = {
  low: { label: '弱い（画質を優先）', max: 3000, quality: 0.85 },
  medium: { label: 'ふつう', max: 2000, quality: 0.72 },
  high: { label: '強い（小ささを優先）', max: 1300, quality: 0.58 },
};

const N = (s) => PDFName.of(s);
const nameOf = (v) => (v instanceof PDFName ? v.decodeText() : null);

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function filtersOf(dict) {
  const f = dict.lookup(N('Filter'));
  if (!f) return [];
  if (f instanceof PDFArray) return f.asArray().map((x) => nameOf(x instanceof PDFRef ? null : x));
  return [nameOf(f)];
}

// 色の数(1 = 白黒の濃淡、3 = RGB)。それ以外は扱わない
function componentsOf(ctx, cs) {
  const name = nameOf(cs);
  if (name === 'DeviceRGB') return 3;
  if (name === 'DeviceGray') return 1;
  if (cs instanceof PDFArray && nameOf(cs.lookup(0)) === 'ICCBased') {
    const icc = cs.lookup(1);
    const n = icc instanceof PDFStream ? icc.dict.lookup(N('N')) : null;
    const v = n instanceof PDFNumber ? n.asNumber() : 0;
    return v === 3 || v === 1 ? v : 0;
  }
  return 0;
}

async function decodeImage(ctx, stream) {
  const d = stream.dict;
  if (d.lookup(N('ImageMask'))?.asBoolean?.() || d.has(N('Decode'))) return null;
  if (d.lookup(N('Mask')) instanceof PDFArray) return null; // 色で抜く指定は JPEG にすると崩れる
  const bpc = d.lookup(N('BitsPerComponent'));
  if (!(bpc instanceof PDFNumber) || bpc.asNumber() !== 8) return null;
  const comps = componentsOf(ctx, d.lookup(N('ColorSpace')));
  if (!comps) return null;
  const w = d.lookup(N('Width'))?.asNumber?.();
  const h = d.lookup(N('Height'))?.asNumber?.();
  if (!w || !h || w * h > 40e6 || Math.max(w, h) < 64) return null;
  const filters = filtersOf(d);
  if (filters.length === 1 && filters[0] === 'DCTDecode') {
    if (d.has(N('DecodeParms'))) return null;
    const bitmap = await createImageBitmap(new Blob([stream.contents], { type: 'image/jpeg' }));
    return { bitmap, w, h, comps, jpeg: true };
  }
  if (filters.length > 1 || (filters.length === 1 && filters[0] !== 'FlateDecode')) return null;
  const parms = d.lookup(N('DecodeParms'));
  if (parms instanceof PDFDict && (parms.lookup(N('Predictor'))?.asNumber?.() || 1) > 1) return null;
  const raw = filters.length ? await inflate(stream.contents) : stream.contents;
  if (raw.length < w * h * comps) return null;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, j = 0; i < w * h; i += 1, j += comps) {
    const k = i * 4;
    if (comps === 1) { rgba[k] = rgba[k + 1] = rgba[k + 2] = raw[j]; } else { rgba[k] = raw[j]; rgba[k + 1] = raw[j + 1]; rgba[k + 2] = raw[j + 2]; }
    rgba[k + 3] = 255;
  }
  const bitmap = await createImageBitmap(new ImageData(rgba, w, h));
  return { bitmap, w, h, comps, jpeg: false };
}

/** @returns {{images: number, before: number, after: number}} */
export async function compressPdf(doc, { level = 'medium', onProgress } = {}) {
  const preset = LEVELS[level] || LEVELS.medium;
  const ctx = doc.context;
  // 透明の指定(SMask)に使われている画像は、白黒の濃淡のまま残す
  const masks = new Set();
  const all = ctx.enumerateIndirectObjects();
  for (const [, obj] of all) {
    if (obj instanceof PDFStream) {
      const sm = obj.dict.get(N('SMask'));
      if (sm instanceof PDFRef) masks.add(sm.tag);
    }
  }
  const images = all.filter(([ref, obj]) => obj instanceof PDFRawStream && !masks.has(ref.tag) && nameOf(obj.dict.lookup(N('Subtype'))) === 'Image');
  let changed = 0;
  for (let i = 0; i < images.length; i += 1) {
    const [ref, stream] = images[i];
    onProgress?.(i + 1, images.length);
    let img = null;
    try {
      img = await decodeImage(ctx, stream);
      if (!img) continue;
      const k = Math.min(1, preset.max / Math.max(img.w, img.h));
      const nw = Math.max(1, Math.round(img.w * k));
      const nh = Math.max(1, Math.round(img.h * k));
      const canvas = new OffscreenCanvas(nw, nh);
      const g = canvas.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(img.bitmap, 0, 0, nw, nh);
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: preset.quality });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // 小さくならないときは元のまま
      if (bytes.length >= stream.contents.length * 0.92) continue;
      const dict = stream.dict.clone(ctx);
      dict.set(N('Width'), PDFNumber.of(nw));
      dict.set(N('Height'), PDFNumber.of(nh));
      dict.set(N('Filter'), N('DCTDecode'));
      dict.set(N('BitsPerComponent'), PDFNumber.of(8));
      dict.delete(N('DecodeParms'));
      if (img.comps === 1) dict.set(N('ColorSpace'), N('DeviceRGB'));
      ctx.assign(ref, PDFRawStream.of(dict, bytes));
      changed += 1;
    } catch {
      // 読めない画像はそのまま
    } finally {
      img?.bitmap?.close();
    }
  }
  // 圧縮されていない部品(文字の多いページの中身など)を Flate で縮める
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || obj.dict.has(N('Filter')) || obj.contents.length < 256) continue;
    if (nameOf(obj.dict.lookup(N('Type'))) === 'Metadata') continue;
    try {
      const z = await deflate(obj.contents);
      if (z.length >= obj.contents.length) continue;
      const dict = obj.dict.clone(ctx);
      dict.set(N('Filter'), N('FlateDecode'));
      ctx.assign(ref, PDFRawStream.of(dict, z));
    } catch { /* そのまま */ }
  }
  removeUnused(doc);
  return { images: changed };
}
