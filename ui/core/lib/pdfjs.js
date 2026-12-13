/* Web 版の lib/pdfjs.js と同じ形の入口（写した lib/*.js がここを読む）。
   pdf.js の読み込みは core/pdfjs.js と共有し、二重に読み込まない。
   ここで開くのは手元にあるバイト列（比較・OCR・墨消しの検査など）。開いた文書の表示は core/pdfjs.js の openDocument を使う。 */
import { loadPdfjs } from '../pdfjs.js';

export { loadPdfjs };
export const PDFJS_VENDOR = new URL('../../vendor/pdfjs/', import.meta.url).href;

// pdf.js は渡したバッファを worker へ移すので、写しを渡す。パスワードが違うときは PasswordException で失敗する
export async function openPdfjs(bytes, { password } = {}) {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    password,
    cMapUrl: `${PDFJS_VENDOR}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${PDFJS_VENDOR}standard_fonts/`,
    wasmUrl: `${PDFJS_VENDOR}wasm/`,
    // WebAssembly と eval を使わない経路で動かす(画像の復号は JS 版を使う)
    useWasm: false,
    isEvalSupported: false,
    enableXfa: false,
    stopAtErrors: false,
  });
  if (password === undefined) task.onPassword = () => task.destroy();
  return task.promise;
}

// 開いた文書を閉じる。pdf.js 6 では文書そのものに destroy が無く、読み込みの task から閉じる
export function closePdf(doc) {
  if (!doc) return;
  const p = doc.loadingTask?.destroy ? doc.loadingTask.destroy() : doc.destroy?.();
  p?.catch?.(() => {});
}

// ページを canvas に描く。scale は 1 = 72dpi。rotation を渡すと、その向きで描く(0 = 回転なしの PDF の向き)
export async function renderPage(page, scale, { annotations = true, background = '#ffffff', rotation, canvas: given } = {}) {
  const pdfjs = await loadPdfjs();
  const viewport = page.getViewport(rotation === undefined ? { scale } : { scale, rotation });
  const canvas = given || document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({
    canvasContext: ctx,
    canvas,
    viewport,
    annotationMode: annotations ? pdfjs.AnnotationMode.ENABLE : pdfjs.AnnotationMode.DISABLE,
    background,
  }).promise;
  return canvas;
}
