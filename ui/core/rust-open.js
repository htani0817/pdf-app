/* 分割・結合で使うファイルを、Rust の文書として開く（アプリで足した所）。
   PDF は丸ごと読まずに Rust で開き、ページの大きさだけを聞く。
   画像は JS で 1 ページの PDF（A4）にしてから Rust に渡す（ページは Rust がまとめて書き出すため）。 */
import { openPath, openBytes, readFile, pageSizes, closeDocument } from '../bridge/ipc.js';
import { loadFile, forgetSources, registerRust, registerBlank, getSource, baseName, InputError } from './sources.js';
import { buildPdf } from './pdf-out.js';
import { isOfficePath, convertOfficeQuiet } from './office.js';

const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const extOf = (name) => (name.match(/\.([^.\\/]+)$/)?.[1] || '').toLowerCase();
export const fileName = (path) => path.split(/[\\/]/).pop() || path;
export const isPdfPath = (path) => extOf(path) === 'pdf';
export const isImagePath = (path) => Boolean(IMAGE_TYPES[extOf(path)]);

/* パスを開いて、sources に入れる。返すのは {id, count}。allowImages が偽なら PDF だけ */
export async function openForPages(path, { allowImages = false } = {}) {
  const name = fileName(path);
  const ext = extOf(name);
  if (IMAGE_TYPES[ext] && allowImages) {
    const bytes = await readFile(path);
    const img = await loadFile(new File([bytes], name, { type: IMAGE_TYPES[ext] }), { allowImages: true });
    let pdf;
    try { pdf = await buildPdf([{ src: img.id, page: 0, rot: 0 }]); } finally { forgetSources([img.id]); }
    const info = await openBytes(pdf, `${baseName(name)}.pdf`);
    const got = await withSizes(info, name);
    // 一覧で「画像 → A4 の1ページ」と出すための印
    got.doc.image = true;
    return got.ref;
  }
  if (isOfficePath(path) && allowImages) {
    // Word・Excel・PowerPoint などは、Microsoft 365 か LibreOffice で PDF にしてから足す
    let info;
    try {
      info = await convertOfficeQuiet(path);
    } catch (e) {
      throw new InputError(`${name}: ${e?.message || e}`);
    }
    return (await withSizes(info, name)).ref;
  }
  if (ext !== 'pdf') throw new InputError(`${name}: ${allowImages ? 'PDF・画像・Office のファイル' : 'PDF'} ではないので開けません`);
  let info;
  try {
    info = await openPath(path);
  } catch (e) {
    throw new InputError(`${name}: ${e}`);
  }
  return (await withSizes(info, name)).ref;
}

/* 白紙のページ（w×h ポイント）を 1 ページの PDF にして Rust で開く。返すのは {id, count} */
export async function openBlankForPages(w, h) {
  const blank = registerBlank(w, h);
  let pdf;
  try { pdf = await buildPdf([{ src: blank.id, page: 0, rot: 0 }]); } finally { forgetSources([blank.id]); }
  const info = await openBytes(pdf, '白紙.pdf');
  const got = await withSizes(info, '白紙');
  got.doc.blank = true;
  return got.ref;
}

async function withSizes(info, name) {
  let sizes;
  try {
    sizes = await pageSizes(info.id);
  } catch (e) {
    closeDocument(info.id).catch(() => {});
    throw new InputError(`${name}: 読み込めませんでした（${e}）`);
  }
  const ref = registerRust(info, sizes, name);
  return { ref, doc: getSource(ref.id).doc };
}
