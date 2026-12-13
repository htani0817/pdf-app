/* ページの並びから、新しい PDF を作る。元の PDF のページはそのまま写す(描き直さないので、文字や画質は変わらない)。 */
import { PDFDocument, degrees } from '../vendor/pdf-lib/pdf-lib.esm.min.js';
import { getSource } from './sources.js';

// A4(pt)。画像は向きに合わせた A4 の紙に、余白なしで収める
const A4 = [595.28, 841.89];

/**
 * @param {{src: string, page: number, rot: number}[]} items 並び順のページ
 * @returns {Promise<Uint8Array>}
 */
export async function buildPdf(items) {
  const out = await PDFDocument.create();
  const slots = new Array(items.length);

  // 同じ PDF のページは1回の copyPages でまとめて写す(フォントなどを1回だけ写すため)。
  // 同じページが2回出てくるときは、2回目を別の回に回す
  const byDoc = new Map();
  items.forEach((item, at) => {
    const doc = getSource(item.src).doc;
    if (doc.kind !== 'pdf') return;
    if (!byDoc.has(doc)) byDoc.set(doc, []);
    byDoc.get(doc).push({ at, page: item.page });
  });
  for (const [doc, wants] of byDoc) {
    let rest = wants;
    while (rest.length) {
      const seen = new Set();
      const round = [];
      const later = [];
      for (const w of rest) {
        if (seen.has(w.page)) later.push(w);
        else round.push(w);
        seen.add(w.page);
      }
      const copied = await out.copyPages(doc.lib, round.map((w) => w.page));
      round.forEach((w, i) => { slots[w.at] = copied[i]; });
      rest = later;
    }
  }

  const embedded = new Map();
  for (let at = 0; at < items.length; at += 1) {
    const item = items[at];
    const doc = getSource(item.src).doc;
    let page = slots[at];
    if (doc.kind === 'pdf') {
      out.addPage(page);
    } else if (doc.kind === 'blank') {
      page = out.addPage([doc.pages[0].w, doc.pages[0].h]);
    } else {
      if (!embedded.has(doc)) embedded.set(doc, await embedImage(out, doc));
      const img = embedded.get(doc);
      const size = img.width >= img.height ? [A4[1], A4[0]] : A4;
      page = out.addPage(size);
      const k = Math.min(size[0] / img.width, size[1] / img.height);
      const w = img.width * k;
      const h = img.height * k;
      page.drawImage(img, { x: (size[0] - w) / 2, y: (size[1] - h) / 2, width: w, height: h });
    }
    if (item.rot) {
      const now = page.getRotation().angle;
      page.setRotation(degrees((((now + item.rot) % 360) + 360) % 360));
    }
  }
  return out.save({ useObjectStreams: true });
}

// 画像は向きを直した状態(createImageBitmap の結果)を描き直して埋め込む。PNG は透明を残すため PNG のまま
export async function embedImage(out, doc) {
  const { bitmap } = doc;
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d');
  if (!doc.png) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(bitmap, 0, 0);
  const blob = await canvas.convertToBlob(doc.png ? { type: 'image/png' } : { type: 'image/jpeg', quality: 0.92 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return doc.png ? out.embedPng(bytes) : out.embedJpg(bytes);
}

// ファイル名に使えない文字を除く
export function safeName(name, fallback = 'document') {
  const cleaned = String(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120);
  return cleaned || fallback;
}

export function withPdfExt(name) {
  const base = safeName(name).replace(/\.pdf$/i, '');
  return `${base || 'document'}.pdf`;
}

export function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
