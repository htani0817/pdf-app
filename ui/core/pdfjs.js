/* pdf.js の読み込みと、文書を開く処理。
   ファイルは丸ごと読まない。pdf.js が要る範囲を頼み、そのつど Rust から読む（1GB でも先頭だけで開ける）。 */
import { readRange } from '../bridge/ipc.js';

const VENDOR = new URL('../vendor/pdfjs/', import.meta.url).href;
/* pdf.js に頼まれる単位。小さいほど最初の 1 ページが早く出る */
const CHUNK = 64 * 1024;
let pdfjsPromise = null;

export function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdfjs/pdf.min.mjs').then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = `${VENDOR}pdf.worker.min.mjs`;
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

/* info は Rust の open_path が返したもの（id・size） */
export async function openDocument(info, { password } = {}) {
  const pdfjs = await loadPdfjs();

  class IpcRange extends pdfjs.PDFDataRangeTransport {
    requestDataRange(begin, end) {
      readRange(info.id, info.gen, begin, end - begin)
        .then((chunk) => this.onDataRange(begin, chunk))
        // 版が替わったあとの古い頼みは断られる。その文書はもう閉じるので放っておく
        .catch((e) => console.warn('読み出しに失敗', e));
    }
  }

  const head = await readRange(info.id, info.gen, 0, Math.min(CHUNK, info.size));
  const range = new IpcRange(info.size, head);
  const task = pdfjs.getDocument({
    range,
    length: info.size,
    rangeChunkSize: CHUNK,
    // 見ていないページの分まで先に読みに行かない
    disableAutoFetch: true,
    disableStream: true,
    password,
    cMapUrl: `${VENDOR}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${VENDOR}standard_fonts/`,
    wasmUrl: `${VENDOR}wasm/`,
    // WebAssembly と eval を使わない経路で動かす（画像の復号は JS 版を使う）
    useWasm: false,
    isEvalSupported: false,
    enableXfa: false,
    stopAtErrors: false,
  });
  if (password !== undefined) return task.promise;
  // パスワードを聞かれたら止め、呼んだ側に PasswordException として知らせる
  let needPassword = false;
  task.onPassword = () => { needPassword = true; task.destroy(); };
  try {
    return await task.promise;
  } catch (e) {
    if (!needPassword) throw e;
    const err = new Error('パスワードで守られた PDF です');
    err.name = 'PasswordException';
    throw err;
  }
}

/* pdf.js 6 では文書そのものに destroy が無く、読み込みの task から閉じる */
export function closePdf(doc) {
  if (!doc) return;
  const p = doc.loadingTask?.destroy ? doc.loadingTask.destroy() : doc.destroy?.();
  p?.catch?.(() => {});
}

/* ページを canvas に描く。scale は 1 = 72dpi。描き直しで前の描画を止められるよう、task も返す */
export function renderPage(page, scale, canvas) {
  const viewport = page.getViewport({ scale });
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  return page.render({ canvasContext: ctx, canvas, viewport, background: '#ffffff' });
}
