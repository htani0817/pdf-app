/* ページの整理: 並べ替え・削除・複製・回転・白紙や別のファイルのページの挿入。
   文書はそのまま使い、ページの木(Pages)だけを組み直す(しおり・フォーム・添付ファイルは残る)。 */
import { PDFName, PDFDict, PDFArray, PDFNumber, PDFRef, degrees } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];
const A4 = [595.28, 841.89];

// 親から受け継いでいる指定を、ページ自身に書いておく(木を組み直すと親が変わるため)
function pinInherited(leaf) {
  for (const key of INHERITED) {
    const name = PDFName.of(key);
    if (leaf.get(name)) continue;
    const v = leaf.getInheritableAttribute(name);
    if (v) leaf.set(name, v);
  }
}

// ページの写し(中身は元と共有する。注釈は写しを作る。フォームの欄は写さない)
function clonePage(doc, ref) {
  const ctx = doc.context;
  const leaf = ctx.lookup(ref, PDFDict);
  const copy = leaf.clone(ctx);
  const newRef = ctx.register(copy);
  const annots = leaf.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (annots) {
    const list = [];
    for (const a of annots.asArray()) {
      const dict = ctx.lookup(a);
      if (!(dict instanceof PDFDict)) continue;
      const sub = dict.lookup(PDFName.of('Subtype'))?.toString();
      if (sub === '/Widget' || sub === '/Popup' || dict.has(PDFName.of('Parent'))) continue;
      const ac = dict.clone(ctx);
      ac.set(PDFName.of('P'), newRef);
      ac.delete(PDFName.of('Popup'));
      list.push(ctx.register(ac));
    }
    if (list.length) copy.set(PDFName.of('Annots'), ctx.obj(list));
    else copy.delete(PDFName.of('Annots'));
  }
  copy.delete(PDFName.of('StructParents'));
  return newRef;
}

/**
 * plan の順にページを並べ直す。
 * plan: [{ from: 元のページ番号 } | { blank: [幅, 高さ] } | { ref: copyPages などで作ったページの参照 }] に rot(足す角度)を付けたもの
 */
export function rebuildPages(doc, plan) {
  const ctx = doc.context;
  const pages = doc.getPages();
  for (const p of pages) pinInherited(p.node);
  const used = new Set();
  const refs = [];
  for (const step of plan) {
    let ref;
    if (step.from !== undefined) {
      const src = pages[step.from].ref;
      ref = used.has(src.tag) ? clonePage(doc, src) : src;
      used.add(src.tag);
    } else if (step.blank) {
      const leaf = ctx.obj({
        Type: 'Page', MediaBox: [0, 0, ...(step.blank || A4)], Resources: {}, Contents: ctx.register(ctx.contentStream([])),
      });
      ref = ctx.register(leaf);
    } else if (step.ref) {
      ref = step.ref;
    }
    if (!ref) continue;
    if (step.rot) {
      const leaf = ctx.lookup(ref, PDFDict);
      const now = leaf.lookup(PDFName.of('Rotate'));
      const cur = now instanceof PDFNumber ? now.asNumber() : 0;
      leaf.set(PDFName.of('Rotate'), PDFNumber.of((((cur + step.rot) % 360) + 360) % 360));
    }
    refs.push(ref);
  }
  if (!refs.length) throw new Error('ページが1枚もなくなります');
  // 外したページへのリンクやしおりは、先のページがなくなるので消える(開くアプリが無視する)
  const rootRef = doc.catalog.get(PDFName.of('Pages'));
  const root = ctx.lookup(rootRef, PDFDict);
  root.set(PDFName.of('Kids'), ctx.obj(refs));
  root.set(PDFName.of('Count'), PDFNumber.of(refs.length));
  for (const ref of refs) ctx.lookup(ref, PDFDict).set(PDFName.of('Parent'), rootRef);
  dropDanglingOutline(doc, new Set(refs.map((r) => r.tag)));
  return refs.length;
}

// 消えたページを指すしおりは、行き先を外す(タイトルは残す)
function dropDanglingOutline(doc, alive) {
  const ctx = doc.context;
  const outlines = doc.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict);
  if (!outlines) return;
  const seen = new Set();
  const walk = (ref) => {
    while (ref instanceof PDFRef && !seen.has(ref.tag)) {
      seen.add(ref.tag);
      const item = ctx.lookup(ref, PDFDict);
      const dest = item.lookup(PDFName.of('Dest'));
      if (dest instanceof PDFArray) {
        const target = dest.get(0);
        if (target instanceof PDFRef && !alive.has(target.tag)) item.delete(PDFName.of('Dest'));
      }
      walk(item.get(PDFName.of('First')));
      ref = item.get(PDFName.of('Next'));
    }
  };
  walk(outlines.get(PDFName.of('First')));
}

// 画像を1枚のページにする(A4 の紙に、余白なしで収める)
export async function imagePageRef(doc, image) {
  const size = image.width >= image.height ? [A4[1], A4[0]] : A4;
  const page = doc.addPage(size);
  const k = Math.min(size[0] / image.width, size[1] / image.height);
  const w = image.width * k;
  const h = image.height * k;
  page.drawImage(image, { x: (size[0] - w) / 2, y: (size[1] - h) / 2, width: w, height: h });
  return page.ref;
}

export { degrees };
