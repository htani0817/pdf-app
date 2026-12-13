/* OCR(画像の中の文字を読み取って、選択・検索できる透明な文字を重ねる)。
   読み取りは tesseract.js(WebAssembly)をこのブラウザの中で動かす。言語データも同じサイトから読む。 */
import {
  beginText, endText, setFontAndSize, setTextRenderingMode, TextRenderingMode, setCharacterSqueeze,
  rotateAndSkewTextDegreesAndTranslate, showText,
} from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { renderPage } from './pdfjs.js';
import { pageGeom, offsetInFrame } from './geom.js';
import { jpFont } from './fonts.js';
import { isolatePage } from './pdfx.js';

const BASE = new URL('../../vendor/tesseract/', import.meta.url).href;
let onLog = null;

async function createWorker() {
  const mod = await import('../../vendor/tesseract/tesseract.esm.min.js');
  const T = mod.default || mod;
  const worker = await T.createWorker(['jpn', 'eng'], 1, {
    workerPath: `${BASE}worker.min.js`,
    corePath: `${BASE}core`,
    langPath: `${BASE}lang`,
    workerBlobURL: false,
    gzip: true,
    cacheMethod: 'none',
    logger: (m) => onLog?.(m),
  });
  // 「まばらな文字」の読み方にする。表・色の付いた所・透かしのあるページでも、文字を拾い漏らしにくい
  await worker.setParameters({ tessedit_pageseg_mode: '11' });
  return worker;
}

// 日本語の字と字のあいだに入る空白を詰める
const CJK = '　-ヿ㐀-鿿豈-﫿＀-￯';
const tidy = (s) => s.replace(new RegExp(`(?<=[${CJK}])\\s+(?=[${CJK}])`, 'g'), '').replace(/\s+/g, ' ').trim();

/**
 * @param doc pdf-lib の文書 / pdf: 同じ中身の pdf.js の文書
 * @param pages 読み取るページ番号(0から)
 */
export async function ocrPages(doc, pdf, pages, { skipWithText = true, dpi = 300, onProgress } = {}) {
  let worker = null;
  const result = { done: 0, skipped: 0, lines: 0 };
  try {
    for (let n = 0; n < pages.length; n += 1) {
      const index = pages[n];
      const pj = await pdf.getPage(index + 1);
      if (skipWithText) {
        const tc = await pj.getTextContent();
        if (tc.items.some((it) => it.str && it.str.trim())) { result.skipped += 1; continue; }
      }
      onProgress?.({ page: n + 1, pages: pages.length, step: '準備' });
      if (!worker) {
        onLog = (m) => {
          if (m.status === 'recognizing text') onProgress?.({ page: n + 1, pages: pages.length, step: '読み取り', ratio: m.progress });
          else if (/loading|initializ/.test(m.status)) onProgress?.({ page: n + 1, pages: pages.length, step: '読み取りの準備（初回は少し時間がかかります）', ratio: m.progress });
        };
        worker = await createWorker();
      }
      const geom = pageGeom(pj.view, pj.rotate);
      const scale = Math.min(dpi / 72, 4200 / Math.max(geom.w, geom.h));
      const canvas = await renderPage(pj, scale, { annotations: false });
      pj.cleanup();
      const blob = await new Promise((ok) => canvas.toBlob(ok, 'image/png'));
      canvas.width = 0;
      const { data } = await worker.recognize(blob, {}, { blocks: true, text: false });
      const lines = [];
      for (const block of data.blocks || []) for (const para of block.paragraphs || []) for (const line of para.lines || []) {
        const text = tidy(line.text || '');
        if (!text || line.confidence < 30) continue;
        const { x0, y0, x1, y1 } = line.bbox;
        lines.push({ text, box: { x: x0 / scale, y: y0 / scale, w: (x1 - x0) / scale, h: (y1 - y0) / scale } });
      }
      if (lines.length) {
        const page = doc.getPage(index);
        const font = await jpFont(doc);
        isolatePage(doc, page);
        const key = page.node.newFontDictionary('Ocr', font.ref);
        const ops = [];
        for (const { text, box } of lines) {
          const size = Math.max(1, box.h * 0.82);
          const natural = font.widthOfTextAtSize(text, size) || 1;
          const fr = geom.frame(box);
          const [x, y] = offsetInFrame(fr, 0, box.h * 0.2);
          ops.push(
            beginText(), setFontAndSize(key, size), setTextRenderingMode(TextRenderingMode.Invisible),
            setCharacterSqueeze((box.w / natural) * 100),
            rotateAndSkewTextDegreesAndTranslate(fr.angle, 0, 0, x, y),
            showText(font.encodeText(text)), endText(),
          );
        }
        page.pushOperators(...ops);
        result.lines += lines.length;
      }
      result.done += 1;
    }
  } finally {
    onLog = null;
    await worker?.terminate();
  }
  return result;
}
