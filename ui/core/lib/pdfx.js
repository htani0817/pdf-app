/* pdf-lib で文書を開く・保存する・ページに描くときの共通の部品。 */
import {
  PDFDocument, PDFName, PDFArray, PDFRef, PDFString, rgb, degrees, pushGraphicsState, popGraphicsState,
} from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { jpFont } from './fonts.js';
import { offsetInFrame } from './geom.js';

export const loadLib = (bytes) => PDFDocument.load(bytes, { updateMetadata: false });
export const saveLib = (doc, opts = {}) => doc.save({ useObjectStreams: true, updateFieldAppearances: false, addDefaultPage: false, ...opts });

// 元のページの描画命令が描画状態(座標の変換など)を戻さずに終わっていても、足したものがずれないよう q … Q で包む
const isolated = new WeakSet();
export function isolatePage(doc, page) {
  if (isolated.has(page)) return;
  isolated.add(page);
  const ctx = doc.context;
  const node = page.node;
  const contents = node.get(PDFName.of('Contents'));
  if (!contents) return;
  const resolved = contents instanceof PDFRef ? ctx.lookup(contents) : contents;
  const list = resolved instanceof PDFArray ? resolved.asArray() : [contents];
  const start = ctx.register(ctx.contentStream([pushGraphicsState()]));
  const end = ctx.register(ctx.contentStream([popGraphicsState()]));
  node.set(PDFName.of('Contents'), ctx.obj([start, ...list, end]));
}

// '#ff3d9a' → pdf-lib の色 / [r, g, b]
export function colorOf(hex) {
  const [r, g, b] = colorArray(hex);
  return rgb(r, g, b);
}
export function colorArray(hex = '#000000') {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex) || [0, '00', '00', '00'];
  return [1, 2, 3].map((i) => parseInt(m[i], 16) / 255);
}

// PDF の日付の文字列(D:20261129120000+09'00')
export function pdfDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return PDFString.of(`D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${sign}${p(Math.floor(Math.abs(off) / 60))}'${p(Math.abs(off) % 60)}'`);
}

// 行の高さに対する、行の上端から文字の並びの基準線までの距離(Noto Sans JP・行の高さ 1.25 のとき。画面の見え方と合わせる)
export const LINE_HEIGHT = 1.25;
export const BASELINE = 1.061;
export const PAD = 2;

// 見えている向きの四角の中に、複数行の文字を書く(ページが回っていても、見た目はまっすぐになる)
export async function drawTextBox(doc, page, geom, box, text, { size = 14, color = '#000000', opacity = 1 } = {}) {
  const font = await jpFont(doc);
  isolatePage(doc, page);
  const fr = geom.frame(box);
  const lines = String(text).split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!line) return;
    const fromTop = PAD + i * size * LINE_HEIGHT + size * BASELINE;
    const [x, y] = offsetInFrame(fr, PAD, box.h - fromTop);
    page.drawText(line, { x, y, size, font, color: colorOf(color), opacity, rotate: degrees(fr.angle) });
  });
  return font;
}

export function drawImageBox(doc, page, geom, box, image, { opacity = 1 } = {}) {
  isolatePage(doc, page);
  const fr = geom.frame(box);
  page.drawImage(image, { x: fr.x, y: fr.y, width: box.w, height: box.h, opacity, rotate: degrees(fr.angle) });
}

export function drawRectBox(doc, page, geom, box, { color, opacity = 1, borderColor, borderWidth = 0 } = {}) {
  isolatePage(doc, page);
  const fr = geom.frame(box);
  page.drawRectangle({
    x: fr.x, y: fr.y, width: box.w, height: box.h, rotate: degrees(fr.angle),
    color: color ? colorOf(color) : undefined, opacity,
    borderColor: borderColor ? colorOf(borderColor) : undefined, borderWidth, borderOpacity: opacity,
  });
}

// 画像のバイト列を埋め込む(PNG と JPEG。ほかの形式は PNG に描き直す)
export async function embedImageBytes(doc, bytes, type) {
  if (type === 'image/jpeg') return doc.embedJpg(bytes);
  if (type === 'image/png') return doc.embedPng(bytes);
  const bitmap = await createImageBitmap(new Blob([bytes], { type }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  const png = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  return doc.embedPng(png);
}

// ページの参照 → 何ページ目か
export function pageIndexOfRef(doc, ref) {
  return doc.getPages().findIndex((p) => p.ref === ref || (p.ref.objectNumber === ref?.objectNumber && p.ref.generationNumber === ref?.generationNumber));
}

// 文字列(PDFString / PDFHexString)を読む
export const textOf = (v) => (v && typeof v.decodeText === 'function' ? v.decodeText() : '');
