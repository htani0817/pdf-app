/* 文書の中で、どこからも使われなくなった部品(古いページの中身など)を消す。
   墨消しのあとに必ず呼ぶ(消した文字が、使われない部品としてファイルに残らないように)。 */
import { PDFRef, PDFDict, PDFArray, PDFStream } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

export function removeUnused(doc) {
  const ctx = doc.context;
  const seen = new Set();
  const stack = [];
  const push = (v) => {
    if (!v) return;
    if (v instanceof PDFRef) {
      if (seen.has(v.tag)) return;
      seen.add(v.tag);
      const o = ctx.lookup(v);
      if (o) stack.push(o);
    } else if (v instanceof PDFDict || v instanceof PDFArray || v instanceof PDFStream) {
      stack.push(v);
    }
  };
  for (const v of Object.values(ctx.trailerInfo)) push(v);
  while (stack.length) {
    const o = stack.pop();
    if (o instanceof PDFStream) push(o.dict);
    else if (o instanceof PDFDict) for (const [, v] of o.entries()) push(v);
    else if (o instanceof PDFArray) for (const v of o.asArray()) push(v);
  }
  let removed = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    if (!seen.has(ref.tag)) { ctx.delete(ref); removed += 1; }
  }
  return removed;
}
