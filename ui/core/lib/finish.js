/* 仕上げの処理: 透かし・ヘッダーとフッター(ページ番号・ベイツ番号)・しおり・添付ファイル・平坦化・非表示の情報の削除。 */
import {
  PDFName, PDFDict, PDFArray, PDFRef, PDFHexString, PDFString, PDFStream, PDFNumber, degrees,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject,
} from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { jpFont } from './fonts.js';
import { colorOf, isolatePage, textOf } from './pdfx.js';
import { pageGeom, offsetInFrame, MM } from './geom.js';

// pdf-lib のページから、見えている向きの座標の変換を作る
export function geomOfLibPage(page) {
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const x0 = Math.max(media.x, crop.x);
  const y0 = Math.max(media.y, crop.y);
  const x1 = Math.min(media.x + media.width, crop.x + crop.width);
  const y1 = Math.min(media.y + media.height, crop.y + crop.height);
  return pageGeom(x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : [media.x, media.y, media.x + media.width, media.y + media.height], page.getRotation().angle);
}

// ---- 透かし ----
// opts: { text, image, size, color, opacity, angle(見た目の傾き・度), position: 'center' | 'tile', scale(画像の大きさ %), pages: Set|null, behind }
export async function addWatermark(doc, opts) {
  const font = opts.text ? await jpFont(doc) : null;
  const pages = doc.getPages();
  for (let i = 0; i < pages.length; i += 1) {
    if (opts.pages && !opts.pages.has(i)) continue;
    const page = pages[i];
    const g = geomOfLibPage(page);
    isolatePage(doc, page);
    const place = (cx, cy) => {
      // 見えている向きの点 (cx, cy) を中心に、見た目で angle 度傾けて置く
      const [px, py] = g.toPdf(cx, cy);
      const ang = g.rot + (opts.angle || 0);
      const t = (ang * Math.PI) / 180;
      if (font) {
        const size = opts.size || 48;
        const w = font.widthOfTextAtSize(opts.text, size);
        const h = size * 0.7;
        const x = px - (Math.cos(t) * w) / 2 + (Math.sin(t) * h) / 2;
        const y = py - (Math.sin(t) * w) / 2 - (Math.cos(t) * h) / 2;
        page.drawText(opts.text, { x, y, size, font, color: colorOf(opts.color || '#888888'), opacity: opts.opacity ?? 0.3, rotate: degrees(ang) });
      } else if (opts.image) {
        const k = (opts.scale || 50) / 100;
        const w = g.w * k;
        const h = (w * opts.image.height) / opts.image.width;
        const x = px - (Math.cos(t) * w) / 2 + (Math.sin(t) * h) / 2;
        const y = py - (Math.sin(t) * w) / 2 - (Math.cos(t) * h) / 2;
        page.drawImage(opts.image, { x, y, width: w, height: h, opacity: opts.opacity ?? 0.3, rotate: degrees(ang) });
      }
    };
    if (opts.position === 'tile') {
      const step = Math.max(120, (opts.size || 48) * 5);
      for (let y = step / 2; y < g.h + step; y += step) for (let x = step / 2; x < g.w + step; x += step) place(x, y);
    } else {
      place(g.w / 2, g.h / 2);
    }
    if (opts.behind) moveLastContentToFront(doc, page);
  }
}

// いま足した描画を、元の内容の後ろ(下)に回す
function moveLastContentToFront(doc, page) {
  const contents = page.node.Contents();
  if (!(contents instanceof PDFArray) || contents.size() < 2) return;
  const last = contents.get(contents.size() - 1);
  contents.remove(contents.size() - 1);
  contents.insert(0, last);
}

// ---- ヘッダーとフッター ----
// slots: { tl, tc, tr, bl, bc, br } の文字。{n} ページ番号・{N} 総ページ数・{date} 今日・{file} ファイル名・{bates} ベイツ番号
export async function addHeaderFooter(doc, { slots, size = 10, color = '#000000', marginMm = 10, start = 1, batesPrefix = '', batesDigits = 6, batesStart = 1, fileName = '', pages = null }) {
  const font = await jpFont(doc);
  const all = doc.getPages();
  const total = all.length;
  const d = new Date();
  const date = `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  const m = marginMm * MM;
  let counter = 0;
  for (let i = 0; i < total; i += 1) {
    if (pages && !pages.has(i)) continue;
    const page = all[i];
    const g = geomOfLibPage(page);
    isolatePage(doc, page);
    const n = start + i;
    const bates = `${batesPrefix}${String(batesStart + counter).padStart(batesDigits, '0')}`;
    counter += 1;
    const fill = (tpl) => tpl.replace(/\{n\}/g, String(n)).replace(/\{N\}/g, String(total + start - 1))
      .replace(/\{date\}/g, date).replace(/\{file\}/g, fileName).replace(/\{bates\}/g, bates);
    for (const [key, tpl] of Object.entries(slots)) {
      if (!tpl) continue;
      const text = fill(tpl);
      const w = font.widthOfTextAtSize(text, size);
      const col = key[1];
      const top = key[0] === 't';
      const dx = col === 'l' ? m : col === 'c' ? (g.w - w) / 2 : g.w - m - w;
      const dy = top ? m + size * 0.8 : g.h - m;
      const fr = { ...g.frame({ x: 0, y: 0, w: g.w, h: g.h }) };
      const [x, y] = offsetInFrame(fr, dx, g.h - dy);
      page.drawText(text, { x, y, size, font, color: colorOf(color), rotate: degrees(g.rot) });
    }
  }
}

// ---- しおり(目次) ----
// pdf.js の getOutline の結果を、{ title, page, items } の木にする
export async function readOutline(pdf) {
  const outline = (await pdf.getOutline()) || [];
  const resolve = async (dest) => {
    try {
      const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest;
      if (!Array.isArray(explicit) || !explicit[0]) return 0;
      return typeof explicit[0] === 'number' ? explicit[0] : await pdf.getPageIndex(explicit[0]);
    } catch {
      return 0;
    }
  };
  const walk = async (items) => Promise.all(items.map(async (it) => ({
    title: it.title || '(無題)', page: await resolve(it.dest), items: await walk(it.items || []),
  })));
  return walk(outline);
}

// 木からしおりを作り直す(元のしおりは置き換わる)
export function writeOutline(doc, tree) {
  const ctx = doc.context;
  const catalog = doc.catalog;
  if (!tree.length) {
    catalog.delete(PDFName.of('Outlines'));
    return;
  }
  const pages = doc.getPages();
  const rootRef = ctx.nextRef();
  const build = (items, parentRef) => {
    const refs = items.map(() => ctx.nextRef());
    let total = 0;
    items.forEach((it, i) => {
      const dict = ctx.obj({
        Title: PDFHexString.fromText(it.title),
        Parent: parentRef,
        Dest: [pages[Math.min(Math.max(0, it.page), pages.length - 1)].ref, 'Fit'],
      });
      if (i > 0) dict.set(PDFName.of('Prev'), refs[i - 1]);
      if (i < items.length - 1) dict.set(PDFName.of('Next'), refs[i + 1]);
      if (it.items?.length) {
        const sub = build(it.items, refs[i]);
        dict.set(PDFName.of('First'), sub.refs[0]);
        dict.set(PDFName.of('Last'), sub.refs[sub.refs.length - 1]);
        dict.set(PDFName.of('Count'), PDFNumber.of(it.open === false ? -sub.total : sub.total));
        total += it.open === false ? 0 : sub.total;
      }
      ctx.assign(refs[i], dict);
      total += 1;
    });
    return { refs, total };
  };
  const top = build(tree, rootRef);
  ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', First: top.refs[0], Last: top.refs[top.refs.length - 1], Count: top.total }));
  catalog.set(PDFName.of('Outlines'), rootRef);
  catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
}

// ---- 添付ファイル ----
export function removeAttachment(doc, name) {
  const names = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  const ef = names?.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict);
  if (!ef) return false;
  let removed = false;
  const visit = (node) => {
    const arr = node.lookupMaybe(PDFName.of('Names'), PDFArray);
    if (arr) {
      for (let i = arr.size() - 2; i >= 0; i -= 2) {
        if (textOf(arr.lookup(i)) === name) { arr.remove(i + 1); arr.remove(i); removed = true; }
      }
    }
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) for (let i = 0; i < kids.size(); i += 1) visit(kids.lookup(i, PDFDict));
  };
  visit(ef);
  return removed;
}

// ---- 平坦化(注釈とフォームを、ページの絵に焼き込む) ----
export function flattenAnnotations(doc, { keepLinks = true } = {}) {
  const ctx = doc.context;
  let count = 0;
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    const keep = [];
    for (let i = 0; i < annots.size(); i += 1) {
      const ref = annots.get(i);
      const annot = ctx.lookup(ref);
      if (!(annot instanceof PDFDict)) continue;
      const subtype = annot.lookup(PDFName.of('Subtype'))?.toString();
      if (subtype === '/Popup') continue;
      if (subtype === '/Link' && keepLinks) { keep.push(ref); continue; }
      const flags = annot.lookup(PDFName.of('F'))?.asNumber?.() ?? 0;
      if (flags & 2) continue; // 隠れているものは描かない
      const ap = appearanceOf(annot, ctx);
      const rect = annot.lookup(PDFName.of('Rect'), PDFArray)?.asRectangle?.();
      if (!ap || !rect) { if (subtype === '/Link') keep.push(ref); continue; }
      const bbox = ap.dict.lookup(PDFName.of('BBox'), PDFArray)?.asRectangle?.();
      if (!bbox || !bbox.width || !bbox.height) continue;
      const mat = ap.dict.lookup(PDFName.of('Matrix'), PDFArray)?.asArray().map((n) => n.asNumber()) || [1, 0, 0, 1, 0, 0];
      // 外観の BBox を Matrix で変換した四角が、注釈の Rect にぴったり重なるようにする
      const corners = [[bbox.x, bbox.y], [bbox.x + bbox.width, bbox.y], [bbox.x, bbox.y + bbox.height], [bbox.x + bbox.width, bbox.y + bbox.height]]
        .map(([x, y]) => [mat[0] * x + mat[2] * y + mat[4], mat[1] * x + mat[3] * y + mat[5]]);
      const tx = Math.min(...corners.map((c) => c[0]));
      const ty = Math.min(...corners.map((c) => c[1]));
      const tw = Math.max(...corners.map((c) => c[0])) - tx || 1;
      const th = Math.max(...corners.map((c) => c[1])) - ty || 1;
      const sx = rect.width / tw;
      const sy = rect.height / th;
      const a = [sx, 0, 0, sy, rect.x - tx * sx, rect.y - ty * sy];
      const m = [
        mat[0] * a[0] + mat[1] * a[2], mat[0] * a[1] + mat[1] * a[3],
        mat[2] * a[0] + mat[3] * a[2], mat[2] * a[1] + mat[3] * a[3],
        mat[4] * a[0] + mat[5] * a[2] + a[4], mat[4] * a[1] + mat[5] * a[3] + a[5],
      ];
      isolatePage(doc, page);
      const apRef = ap.ref || ctx.register(ap.stream);
      if (!ap.dict.has(PDFName.of('Subtype'))) { ap.dict.set(PDFName.of('Type'), PDFName.of('XObject')); ap.dict.set(PDFName.of('Subtype'), PDFName.of('Form')); }
      const name = page.node.newXObject('Flat', apRef);
      page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...m), drawObject(name), popGraphicsState());
      count += 1;
    }
    if (keep.length) page.node.set(PDFName.of('Annots'), ctx.obj(keep));
    else page.node.delete(PDFName.of('Annots'));
  }
  return count;
}

function appearanceOf(annot, ctx) {
  const apDict = annot.lookupMaybe(PDFName.of('AP'), PDFDict);
  if (!apDict) return null;
  const nRaw = apDict.get(PDFName.of('N'));
  let n = nRaw instanceof PDFRef ? ctx.lookup(nRaw) : nRaw;
  let ref = nRaw instanceof PDFRef ? nRaw : null;
  if (n instanceof PDFDict && !(n instanceof PDFStream)) {
    // 状態ごとの外観(チェックボックスなど)は、いまの状態(AS)を使う
    const as = annot.lookup(PDFName.of('AS'));
    if (!as) return null;
    const sRaw = n.get(as);
    ref = sRaw instanceof PDFRef ? sRaw : null;
    n = sRaw instanceof PDFRef ? ctx.lookup(sRaw) : sRaw;
  }
  if (!(n instanceof PDFStream)) return null;
  return { stream: n, dict: n.dict, ref };
}

// ---- 非表示の情報の削除 ----
export function sanitize(doc, { metadata = true, javascript = true, attachments = true, comments = false, thumbnails = true, privateData = true } = {}) {
  const ctx = doc.context;
  const catalog = doc.catalog;
  const done = [];
  if (metadata) {
    catalog.delete(PDFName.of('Metadata'));
    const info = ctx.trailerInfo.Info ? ctx.lookup(ctx.trailerInfo.Info) : null;
    if (info instanceof PDFDict) for (const key of info.keys()) info.delete(key);
    for (const page of doc.getPages()) page.node.delete(PDFName.of('Metadata'));
    done.push('文書の情報');
  }
  const names = catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  if (javascript) {
    names?.delete(PDFName.of('JavaScript'));
    const open = catalog.lookup(PDFName.of('OpenAction'));
    if (open instanceof PDFDict && open.lookup(PDFName.of('S'))?.toString() === '/JavaScript') catalog.delete(PDFName.of('OpenAction'));
    catalog.delete(PDFName.of('AA'));
    for (const page of doc.getPages()) {
      page.node.delete(PDFName.of('AA'));
      const annots = page.node.Annots();
      if (annots) for (let i = 0; i < annots.size(); i += 1) {
        const a = annots.lookup(i);
        if (a instanceof PDFDict) {
          a.delete(PDFName.of('AA'));
          const act = a.lookup(PDFName.of('A'));
          if (act instanceof PDFDict && act.lookup(PDFName.of('S'))?.toString() === '/JavaScript') a.delete(PDFName.of('A'));
        }
      }
    }
    const acro = catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
    acro?.delete(PDFName.of('XFA'));
    done.push('JavaScript');
  }
  if (attachments) {
    names?.delete(PDFName.of('EmbeddedFiles'));
    catalog.delete(PDFName.of('AF'));
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots) continue;
      const keep = annots.asArray().filter((r) => ctx.lookup(r)?.lookup?.(PDFName.of('Subtype'))?.toString() !== '/FileAttachment');
      page.node.set(PDFName.of('Annots'), ctx.obj(keep));
    }
    done.push('添付ファイル');
  }
  if (comments) {
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots) continue;
      const keep = annots.asArray().filter((r) => ['/Link', '/Widget'].includes(ctx.lookup(r)?.lookup?.(PDFName.of('Subtype'))?.toString()));
      page.node.set(PDFName.of('Annots'), ctx.obj(keep));
    }
    done.push('注釈');
  }
  if (thumbnails) {
    for (const page of doc.getPages()) page.node.delete(PDFName.of('Thumb'));
  }
  if (privateData) {
    catalog.delete(PDFName.of('PieceInfo'));
    for (const page of doc.getPages()) page.node.delete(PDFName.of('PieceInfo'));
    done.push('アプリの作業用データ');
  }
  return done;
}

export { PDFString };
