/* 書き出し: ページを画像に・文字をテキストファイルに・印刷。 */
import { renderPage } from './pdfjs.js';
import { pageText } from './text.js';

// ページを画像にする。files: [{ name, data }]
export async function pagesToImages(pdf, pages, { format = 'png', dpi = 150, base = 'page', onProgress } = {}) {
  const files = [];
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  const digits = String(pdf.numPages).length;
  for (let n = 0; n < pages.length; n += 1) {
    onProgress?.(n + 1, pages.length);
    const pj = await pdf.getPage(pages[n] + 1);
    const vp = pj.getViewport({ scale: 1 });
    const scale = Math.min(dpi / 72, 8000 / Math.max(vp.width, vp.height));
    const canvas = await renderPage(pj, scale);
    pj.cleanup();
    const blob = await new Promise((ok) => canvas.toBlob(ok, format === 'jpeg' ? 'image/jpeg' : 'image/png', 0.9));
    canvas.width = 0;
    files.push({ name: `${base}_p${String(pages[n] + 1).padStart(digits, '0')}.${ext}`, data: new Uint8Array(await blob.arrayBuffer()) });
  }
  return files;
}

// 文書の文字を取り出す(ページの区切りに見出しの行を入れる)
export async function pdfToText(pdf, { onProgress } = {}) {
  const parts = [];
  for (let i = 1; i <= pdf.numPages; i += 1) {
    onProgress?.(i, pdf.numPages);
    const pj = await pdf.getPage(i);
    const { text } = await pageText(pj);
    pj.cleanup();
    parts.push(`――― ${i}ページ ―――\n${text.replace(/[ \t]+\n/g, '\n').trim()}\n`);
  }
  return parts.join('\n');
}

// 印刷: ページを画像にして、印刷用の場所に並べてから印刷の画面を開く
export async function printPdf(pdf, area, { dpi = 150, onProgress } = {}) {
  const imgs = [];
  for (let i = 1; i <= pdf.numPages; i += 1) {
    onProgress?.(i, pdf.numPages);
    const pj = await pdf.getPage(i);
    const vp = pj.getViewport({ scale: 1 });
    const canvas = await renderPage(pj, Math.min(dpi / 72, 3000 / Math.max(vp.width, vp.height)));
    pj.cleanup();
    const img = new Image();
    img.src = canvas.toDataURL('image/jpeg', 0.92);
    img.className = 'print-page';
    img.style.aspectRatio = `${vp.width} / ${vp.height}`;
    canvas.width = 0;
    imgs.push(img);
  }
  area.replaceChildren(...imgs);
  await Promise.all(imgs.map((img) => img.decode().catch(() => {})));
  const clear = () => { area.replaceChildren(); removeEventListener('afterprint', clear); };
  addEventListener('afterprint', clear);
  window.print();
}
