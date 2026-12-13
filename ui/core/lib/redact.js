/* 墨消し。印を付けたページを画像に描き直し、その上を塗りつぶして、元のページの中身と入れ替える。
   黒い四角を重ねるだけだと下の文字が残るので、ページの中身ごと消す(文字の選択や検索はできなくなる)。 */
import { PDFName, PDFDict, PDFArray } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { renderPage } from './pdfjs.js';
import { pageGeom } from './geom.js';
import { colorArray } from './pdfx.js';
import { removeUnused } from './cleanup.js';

/**
 * @param doc pdf-lib の文書
 * @param pdf 同じ中身を開いた pdf.js の文書
 * @param marks Map(ページ番号(0から) → 見えている向きの四角の配列)
 */
export async function applyRedactions(doc, pdf, marks, { dpi = 200, color = '#000000', onProgress } = {}) {
  const ctx = doc.context;
  const form = doc.getForm();
  let done = 0;
  for (const [index, boxes] of marks) {
    if (!boxes.length) continue;
    onProgress?.(done + 1, marks.size);
    const pj = await pdf.getPage(index + 1);
    const geom = pageGeom(pj.view, pj.rotate);
    const [x0, y0, x1, y1] = geom.view;
    // 大きなページは画素が多くなりすぎないよう、解像度を下げる
    const scale = Math.min(dpi / 72, 6000 / Math.max(x1 - x0, y1 - y0));
    const canvas = await renderPage(pj, scale, { annotations: true, rotation: 0 });
    pj.cleanup();
    const g = canvas.getContext('2d');
    const [r, gg, b] = colorArray(color).map((v) => Math.round(v * 255));
    g.fillStyle = `rgb(${r}, ${gg}, ${b})`;
    for (const box of boxes) {
      const [l, bt, rt, tp] = geom.rectToPdf(box);
      g.fillRect(Math.floor((l - x0) * scale), Math.floor((y1 - tp) * scale), Math.ceil((rt - l) * scale) + 1, Math.ceil((tp - bt) * scale) + 1);
    }
    const blob = await new Promise((ok) => canvas.toBlob(ok, 'image/jpeg', 0.9));
    const jpg = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
    canvas.width = 0;

    const page = doc.getPage(index);
    // このページにあるフォームの欄は、欄ごと消す
    const annots = page.node.Annots();
    const here = new Set(annots ? annots.asArray().map((ref) => ctx.lookup(ref)) : []);
    for (const field of form.getFields()) {
      if (field.acroField.getWidgets().some((w) => here.has(w.dict))) {
        try { form.removeField(field); } catch { /* 消せない欄は、下でページから外す */ }
      }
    }
    page.node.delete(PDFName.of('Annots'));
    page.node.delete(PDFName.of('Thumb'));
    page.node.delete(PDFName.of('PieceInfo'));
    page.node.delete(PDFName.of('StructParents'));
    // 中身を、画像を1枚描くだけのものに入れ替える(向きと大きさはそのまま)
    const resources = ctx.obj({ XObject: { Im0: jpg.ref } });
    page.node.set(PDFName.of('Resources'), resources);
    const stream = ctx.flateStream(`q ${x1 - x0} 0 0 ${y1 - y0} ${x0} ${y0} cm /Im0 Do Q`);
    page.node.set(PDFName.of('Contents'), ctx.register(stream));
    done += 1;
  }
  // 文書全体の検索用の文字の構造(タグ)は、消した文字を含むので外す
  if (done) {
    doc.catalog.delete(PDFName.of('StructTreeRoot'));
    const mark = doc.catalog.lookupMaybe(PDFName.of('MarkInfo'), PDFDict);
    mark?.delete(PDFName.of('Marked'));
    // 消したページの部品が残らないよう、使われない部品を捨てる(画像は保存のときに書かれるので、先に埋め込む)
    await doc.flush();
    removeUnused(doc);
  }
  return done;
}

export { PDFArray };
