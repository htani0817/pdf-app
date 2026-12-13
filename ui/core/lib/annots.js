/* 注釈(ハイライト・メモ・手書き・図形・スタンプ・リンク)を、PDF の本物の注釈として足す。
   どのビューアでも同じに見えるよう、見た目(外観ストリーム)も自分で描いて入れる。
   座標はすべて「見えている向き」(lib/geom.js)で受け取り、ここで PDF の座標へ直す。 */
import { PDFHexString, PDFString, PDFName, PDFNumber } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { colorArray, pdfDate, LINE_HEIGHT, BASELINE, PAD } from './pdfx.js';
import { jpFont } from './fonts.js';
import { offsetInFrame } from './geom.js';

const f = (n) => String(Math.round(n * 1000) / 1000);
const rg = (hex) => `${colorArray(hex).map(f).join(' ')} rg`;
const RG = (hex) => `${colorArray(hex).map(f).join(' ')} RG`;

function bboxOf(points, pad = 0) {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
}

function appearance(doc, bbox, ops, resources) {
  const ctx = doc.context;
  return ctx.register(ctx.flateStream(ops, {
    Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: bbox, Resources: resources || {},
  }));
}

function addAnnot(doc, page, subtype, rect, entries, ap) {
  const ctx = doc.context;
  const dict = ctx.obj({
    Type: 'Annot', Subtype: subtype, Rect: rect, P: page.ref, F: 4,
    NM: PDFString.of(`ta-${crypto.randomUUID()}`),
    ...entries,
  });
  dict.set(PDFName.of('M'), pdfDate());
  dict.set(PDFName.of('CreationDate'), pdfDate());
  if (ap) dict.set(PDFName.of('AP'), ctx.obj({ N: ap }));
  const ref = ctx.register(dict);
  page.node.addAnnot(ref);
  return ref;
}

const common = ({ color, opacity = 1, author = '', contents = '' }) => ({
  ...(color ? { C: colorArray(color) } : {}),
  CA: opacity,
  ...(author ? { T: PDFHexString.fromText(author) } : {}),
  ...(contents ? { Contents: PDFHexString.fromText(contents) } : {}),
});

const gsOpacity = (doc, opacity, blend) => doc.context.obj({
  Type: 'ExtGState', CA: opacity, ca: opacity, ...(blend ? { BM: blend } : {}),
});

// ---- 文字の上に引くもの(ハイライト・下線・取り消し線) ----
// rects: 見えている向きの四角の配列(1行に1つ)
export function addTextMarkup(doc, page, geom, kind, rects, opts) {
  const quads = rects.map((r) => [
    geom.toPdf(r.x, r.y), geom.toPdf(r.x + r.w, r.y), geom.toPdf(r.x, r.y + r.h), geom.toPdf(r.x + r.w, r.y + r.h),
  ]);
  const rect = bboxOf(quads.flat(), 1);
  const color = opts.color;
  let ops = '';
  if (kind === 'Highlight') {
    ops = `/GS0 gs ${rg(color)}\n${quads.map(([tl, tr, bl, br]) => `${f(tl[0])} ${f(tl[1])} m ${f(tr[0])} ${f(tr[1])} l ${f(br[0])} ${f(br[1])} l ${f(bl[0])} ${f(bl[1])} l h f`).join('\n')}`;
  } else {
    const at = kind === 'Underline' ? 0.08 : 0.48;
    ops = `/GS0 gs ${RG(color)}\n${quads.map(([tl, tr, bl, br]) => {
      const lh = Math.hypot(tl[0] - bl[0], tl[1] - bl[1]);
      const a = [bl[0] + (tl[0] - bl[0]) * at, bl[1] + (tl[1] - bl[1]) * at];
      const b = [br[0] + (tr[0] - br[0]) * at, br[1] + (tr[1] - br[1]) * at];
      return `${f(Math.max(0.8, lh * 0.07))} w ${f(a[0])} ${f(a[1])} m ${f(b[0])} ${f(b[1])} l S`;
    }).join('\n')}`;
  }
  const ap = appearance(doc, rect, ops, { ExtGState: { GS0: gsOpacity(doc, opts.opacity ?? 1, kind === 'Highlight' ? 'Multiply' : null) } });
  const qp = quads.flatMap(([tl, tr, bl, br]) => [...tl, ...tr, ...bl, ...br]);
  return addAnnot(doc, page, kind, rect, { ...common(opts), QuadPoints: qp }, ap);
}

// ---- 付箋のメモ ----
export function addNote(doc, page, geom, at, opts) {
  const [x, y] = geom.toPdf(at.x, at.y);
  const s = 22;
  const rect = [x, y - s, x + s, y];
  const fill = rg(opts.color || '#ffd400');
  const ops = [
    `${fill} 0.35 0.35 0.35 RG 0.8 w`,
    '1.5 4.5 m 1.5 20.5 l 20.5 20.5 l 20.5 4.5 l 9 4.5 l 4 0.8 l 5.2 4.5 l h B',
    '0.25 0.25 0.25 RG 1.2 w 5 15.5 m 17 15.5 l S 5 12 m 17 12 l S 5 8.5 m 13 8.5 l S',
  ].join('\n');
  const ap = appearance(doc, [0, 0, s, s], ops);
  return addAnnot(doc, page, 'Text', rect, { ...common(opts), Name: 'Comment', Open: false }, ap);
}

// ---- 文字のコメント(枠の中に文字) ----
export async function addFreeText(doc, page, geom, box, opts) {
  const font = await jpFont(doc);
  const rect = geom.rectToPdf(box);
  const size = opts.size || 14;
  const fr = geom.frame(box);
  const t = (fr.angle * Math.PI) / 180;
  const [c, s] = [Math.cos(t), Math.sin(t)];
  const lines = String(opts.text || '').split(/\r?\n/);
  let ops = '';
  if (opts.fill) ops += `${rg(opts.fill)} ${f(rect[0])} ${f(rect[1])} ${f(rect[2] - rect[0])} ${f(rect[3] - rect[1])} re f\n`;
  if (opts.border) ops += `${RG(opts.border)} 1 w ${f(rect[0] + 0.5)} ${f(rect[1] + 0.5)} ${f(rect[2] - rect[0] - 1)} ${f(rect[3] - rect[1] - 1)} re S\n`;
  ops += `BT /F1 ${f(size)} Tf ${rg(opts.color || '#000000')}\n`;
  lines.forEach((line, i) => {
    if (!line) return;
    const [x, y] = offsetInFrame(fr, PAD, box.h - (PAD + i * size * LINE_HEIGHT + size * BASELINE));
    ops += `${f(c)} ${f(s)} ${f(-s)} ${f(c)} ${f(x)} ${f(y)} Tm ${font.encodeText(line).toString()} Tj\n`;
  });
  ops += 'ET';
  const ap = appearance(doc, rect, ops, { Font: { F1: font.ref } });
  return addAnnot(doc, page, 'FreeText', rect, {
    ...common({ ...opts, contents: opts.text }),
    DA: PDFString.of(`${colorArray(opts.color || '#000000').map(f).join(' ')} rg /F1 ${f(size)} Tf`),
    ...(fr.angle ? { Rotate: fr.angle } : {}),
  }, ap);
}

// ---- 手書き ----
// strokes: 見えている向きの点の列の配列
export function addInk(doc, page, geom, strokes, opts) {
  const w = opts.width || 2;
  const paths = strokes.map((pts) => pts.map((p) => geom.toPdf(p[0], p[1])));
  const rect = bboxOf(paths.flat(), w + 1);
  const ops = `/GS0 gs ${RG(opts.color)} ${f(w)} w 1 J 1 j\n${paths.map((pts) => pts.map((p, i) => `${f(p[0])} ${f(p[1])} ${i ? 'l' : 'm'}`).join(' ') + (pts.length === 1 ? ` ${f(pts[0][0] + 0.1)} ${f(pts[0][1])} l` : '') + ' S').join('\n')}`;
  const ap = appearance(doc, rect, ops, { ExtGState: { GS0: gsOpacity(doc, opts.opacity ?? 1) } });
  return addAnnot(doc, page, 'Ink', rect, {
    ...common(opts), InkList: paths.map((pts) => pts.flat()), BS: { W: w, S: 'S' },
  }, ap);
}

// ---- 四角・丸 ----
export function addShape(doc, page, geom, kind, box, opts) {
  const w = opts.width || 2;
  const rect = geom.rectToPdf(box);
  const [x0, y0, x1, y1] = [rect[0] + w / 2, rect[1] + w / 2, rect[2] - w / 2, rect[3] - w / 2];
  const paint = opts.fill ? 'B' : 'S';
  let path;
  if (kind === 'Square') {
    path = `${f(x0)} ${f(y0)} ${f(x1 - x0)} ${f(y1 - y0)} re ${paint}`;
  } else {
    const k = 0.5523;
    const [cx, cy, rx, ry] = [(x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2];
    path = [
      `${f(cx + rx)} ${f(cy)} m`,
      `${f(cx + rx)} ${f(cy + ry * k)} ${f(cx + rx * k)} ${f(cy + ry)} ${f(cx)} ${f(cy + ry)} c`,
      `${f(cx - rx * k)} ${f(cy + ry)} ${f(cx - rx)} ${f(cy + ry * k)} ${f(cx - rx)} ${f(cy)} c`,
      `${f(cx - rx)} ${f(cy - ry * k)} ${f(cx - rx * k)} ${f(cy - ry)} ${f(cx)} ${f(cy - ry)} c`,
      `${f(cx + rx * k)} ${f(cy - ry)} ${f(cx + rx)} ${f(cy - ry * k)} ${f(cx + rx)} ${f(cy)} c h ${paint}`,
    ].join(' ');
  }
  const ops = `/GS0 gs ${RG(opts.color)} ${opts.fill ? rg(opts.fill) : ''} ${f(w)} w\n${path}`;
  const ap = appearance(doc, rect, ops, { ExtGState: { GS0: gsOpacity(doc, opts.opacity ?? 1) } });
  return addAnnot(doc, page, kind, rect, {
    ...common(opts), BS: { W: w, S: 'S' }, ...(opts.fill ? { IC: colorArray(opts.fill) } : {}),
  }, ap);
}

// ---- 線・矢印 ----
export function addLine(doc, page, geom, a, b, opts) {
  const w = opts.width || 2;
  const p = geom.toPdf(a.x, a.y);
  const q = geom.toPdf(b.x, b.y);
  let ops = `/GS0 gs ${RG(opts.color)} ${f(w)} w 1 J 1 j\n${f(p[0])} ${f(p[1])} m ${f(q[0])} ${f(q[1])} l S`;
  const extra = [];
  if (opts.arrow) {
    const ang = Math.atan2(q[1] - p[1], q[0] - p[0]);
    const len = Math.max(8, w * 4);
    for (const d of [Math.PI * 0.85, -Math.PI * 0.85]) {
      const e = [q[0] + Math.cos(ang + d) * len, q[1] + Math.sin(ang + d) * len];
      extra.push(e);
      ops += `\n${f(q[0])} ${f(q[1])} m ${f(e[0])} ${f(e[1])} l S`;
    }
  }
  const rect = bboxOf([p, q, ...extra], w + 2);
  const ap = appearance(doc, rect, ops, { ExtGState: { GS0: gsOpacity(doc, opts.opacity ?? 1) } });
  return addAnnot(doc, page, 'Line', rect, {
    ...common(opts), L: [...p, ...q], BS: { W: w, S: 'S' }, LE: ['None', opts.arrow ? 'OpenArrow' : 'None'],
  }, ap);
}

// ---- スタンプ(枠付きの文字) ----
export async function addStamp(doc, page, geom, box, opts) {
  const font = await jpFont(doc);
  const rect = geom.rectToPdf(box);
  const fr = geom.frame(box);
  const t = (fr.angle * Math.PI) / 180;
  const [c, s] = [Math.cos(t), Math.sin(t)];
  const label = opts.label || '確認済';
  const sub = opts.sub || '';
  const color = opts.color || '#d8232a';
  const bw = Math.max(1.5, Math.min(box.w, box.h) * 0.06);
  // 枠(見えている向きの四角をそのまま PDF の四角にする)
  let ops = `/GS0 gs ${RG(color)} ${rg(color)} ${f(bw)} w ${f(rect[0] + bw)} ${f(rect[1] + bw)} ${f(rect[2] - rect[0] - bw * 2)} ${f(rect[3] - rect[1] - bw * 2)} re S\n`;
  const mainSize = Math.min(box.h * (sub ? 0.46 : 0.62), (box.w * 0.86) / Math.max(1, font.widthOfTextAtSize(label, 1)));
  const subSize = Math.min(box.h * 0.2, (box.w * 0.86) / Math.max(1, font.widthOfTextAtSize(sub || ' ', 1)));
  const put = (text, size, fromTop) => {
    const tw = font.widthOfTextAtSize(text, size);
    const [x, y] = offsetInFrame(fr, (box.w - tw) / 2, box.h - fromTop);
    ops += `BT /F1 ${f(size)} Tf ${f(c)} ${f(s)} ${f(-s)} ${f(c)} ${f(x)} ${f(y)} Tm ${font.encodeText(text).toString()} Tj ET\n`;
  };
  if (sub) {
    put(label, mainSize, box.h * 0.12 + mainSize * 0.88);
    put(sub, subSize, box.h * 0.88 - subSize * 0.2);
  } else {
    put(label, mainSize, (box.h + mainSize * 0.72) / 2);
  }
  const ap = appearance(doc, rect, ops, { Font: { F1: font.ref }, ExtGState: { GS0: gsOpacity(doc, opts.opacity ?? 1) } });
  return addAnnot(doc, page, 'Stamp', rect, {
    ...common({ ...opts, color, contents: [label, sub].filter(Boolean).join(' ') }), Name: 'Approved',
  }, ap);
}

// ---- リンク(URL か、文書の中のページ) ----
export function addLink(doc, page, geom, box, { url, pageIndex }) {
  const ctx = doc.context;
  const rect = geom.rectToPdf(box);
  const entries = { Border: [0, 0, 0] };
  if (url) entries.A = { S: 'URI', URI: PDFString.of(url) };
  else entries.Dest = [doc.getPage(pageIndex).ref, 'Fit'];
  const ref = addAnnot(doc, page, 'Link', rect, entries);
  ctx.lookup(ref).delete(PDFName.of('CA'));
  return ref;
}

export { PDFNumber };
