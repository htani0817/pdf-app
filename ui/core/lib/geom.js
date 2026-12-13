/* 画面で見えている向きの座標(左上が原点・単位はポイント)と、PDF の座標(左下が原点)を行き来する。
   view は pdf.js の page.view([x0, y0, x1, y1])、rot はページの /Rotate(0・90・180・270)。 */

export function pageGeom(view, rot = 0) {
  const [x0, y0, x1, y1] = [Math.min(view[0], view[2]), Math.min(view[1], view[3]), Math.max(view[0], view[2]), Math.max(view[1], view[3])];
  const pw = x1 - x0;
  const ph = y1 - y0;
  const r = ((rot % 360) + 360) % 360;
  const turned = r === 90 || r === 270;
  const w = turned ? ph : pw;
  const h = turned ? pw : ph;

  // 見えている向き → PDF
  function toPdf(dx, dy) {
    switch (r) {
      case 90: return [x0 + dy, y0 + dx];
      case 180: return [x1 - dx, y0 + dy];
      case 270: return [x1 - dy, y1 - dx];
      default: return [x0 + dx, y1 - dy];
    }
  }
  // PDF → 見えている向き
  function toDisplay(x, y) {
    switch (r) {
      case 90: return [y - y0, x - x0];
      case 180: return [x1 - x, y - y0];
      case 270: return [y1 - y, x1 - x];
      default: return [x - x0, y1 - y];
    }
  }
  // 見えている向きの四角 → PDF の四角 [左, 下, 右, 上]
  function rectToPdf({ x, y, w: bw, h: bh }) {
    const a = toPdf(x, y);
    const b = toPdf(x + bw, y + bh);
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  }
  // PDF の四角 → 見えている向きの四角
  function rectToDisplay([ax, ay, bx, by]) {
    const a = toDisplay(ax, ay);
    const b = toDisplay(bx, by);
    return { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(a[0] - b[0]), h: Math.abs(a[1] - b[1]) };
  }
  // 見えている四角の左下(文字や画像を置く起点)と、まっすぐ見せるための回転(反時計回り・度)
  function frame(box) {
    const [x, y] = toPdf(box.x, box.y + box.h);
    return { x, y, angle: r };
  }
  return { w, h, rot: r, view: [x0, y0, x1, y1], toPdf, toDisplay, rectToPdf, rectToDisplay, frame };
}

// 見えている向きで、点 (dx, dy) を角度 angle(反時計回り)の枠の中の (lx, ly) へずらした PDF の点
export function offsetInFrame(fr, lx, ly) {
  const t = (fr.angle * Math.PI) / 180;
  return [fr.x + lx * Math.cos(t) - ly * Math.sin(t), fr.y + lx * Math.sin(t) + ly * Math.cos(t)];
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const MM = 72 / 25.4;
