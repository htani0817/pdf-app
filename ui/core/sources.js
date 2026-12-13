/* 読み込んだファイル(PDF と画像)を持つ。中身はこのブラウザのメモリにだけ置き、保存も送信もしない。
   PDF は2つのライブラリで開く: 描画は pdf.js、ページの取り出しと書き出しは pdf-lib。
   パスワードの付いた PDF は、ここでパスワードを聞いて暗号を外してから持つ。 */
import { PDFDocument } from '../vendor/pdf-lib/pdf-lib.esm.min.js';
import { nextId } from './dom.js';
import { openPdfjs, closePdf } from './lib/pdfjs.js';
import { openDocument } from './pdfjs.js';
import { closeDocument } from '../bridge/ipc.js';
import { readEncryption, checkPassword, isRestricted, decryptPdf } from './lib/crypt.js';
import { askPassword } from './ui/dialogs.js';

export const MAX_FILE_BYTES = 200 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

export class InputError extends Error {}

// id → 読み込んだファイル。分割結果を結合へ送るときは、同じ中身(doc)を別の名前で持つ
const sources = new Map();

export const getSource = (id) => sources.get(id);

export function forgetSources(ids) {
  for (const id of ids) {
    const src = sources.get(id);
    sources.delete(id);
    // 同じ中身を使うものがほかに無ければ、pdf.js の文書を閉じる
    if (src && ![...sources.values()].some((s) => s.doc === src.doc)) {
      // 描きかけのサムネイルを止める（古い版の読み出しは断られ、pdf.js は待ったままになる）
      (src.doc.gone ??= new AbortController()).abort();
      src.doc.view?.then((d) => closePdf(d)).catch(() => {});
      // このモードが Rust で開いた文書は、Rust でも閉じる（作業フォルダの版も消える）
      if (src.doc.kind === 'rust' && src.doc.owned) closeDocument(src.doc.info.id).catch(() => {});
    }
  }
}

export const isPdfFile = (file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
export const isImageFile = (file) => IMAGE_TYPES.includes(file.type) || /\.(png|jpe?g|webp)$/i.test(file.name);

export const baseName = (name) => name.replace(/\.[^.]+$/, '') || 'document';

export async function loadFile(file, { allowImages = false } = {}) {
  if (file.size > MAX_FILE_BYTES) throw new InputError(`${file.name}: 200MB を超えるファイルは読み込めません`);
  if (isPdfFile(file)) return registerPdf(await readPdfFile(file), file.name);
  if (allowImages && isImageFile(file)) return loadImage(file);
  throw new InputError(`${file.name}: ${allowImages ? 'PDF・PNG・JPEG・WebP' : 'PDF'} ではないので読み込めません`);
}

// PDF のファイルを読み、パスワードがあれば外したバイト列を返す
export async function readPdfFile(file) {
  if (file.size > MAX_FILE_BYTES) throw new InputError(`${file.name}: 200MB を超えるファイルは読み込めません`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!startsWithPdfHeader(bytes)) throw new InputError(`${file.name}: PDF として読めませんでした`);
  return unlockPdf(bytes, file.name);
}

// 暗号化された PDF は、パスワードを聞いて暗号のない PDF に書き直す。
// 編集の制限がある PDF は、権限パスワード(制限を決めた人のパスワード)を知っているときだけ外す
export async function unlockPdf(bytes, name) {
  const info = readEncryption(bytes);
  if (!info) return bytes;
  if (info.filter !== 'Standard') throw new InputError(`${name}: 証明書で保護されたPDFは開けません`);
  let password = '';
  let role = await checkPassword(info, '');
  let error = '';
  while (!role) {
    const pw = await askPassword(`「${name}」はパスワードで保護されています。開くパスワードを入れてください。`, { error });
    if (pw === null) throw new InputError(`${name}: パスワードを入れなかったので開きませんでした`);
    role = await checkPassword(info, pw);
    password = pw;
    error = 'パスワードが違います';
  }
  if (role === 'user' && isRestricted(info)) {
    error = '';
    for (;;) {
      const pw = await askPassword(`「${name}」には編集の制限（印刷・変更・コピーなど）が付いています。編集するには、制限を付けた人の権限パスワードを入れてください。`, { error });
      if (pw === null) throw new InputError(`${name}: 権限パスワードがないので、編集用には開けません（制限は外しません）`);
      if (await checkPassword(info, pw) === 'owner') { password = pw; break; }
      error = '権限パスワードが違います';
    }
  }
  try {
    const out = await decryptPdf(bytes, password);
    if (!out) throw new Error('鍵を作れませんでした');
    return out;
  } catch (err) {
    console.error(err);
    throw new InputError(`${name}: パスワードを外せませんでした（対応していない暗号の形式です）`);
  }
}

// PDF のバイト列を持つ
export async function registerPdf(bytes, name) {
  let lib;
  let pages;
  try {
    lib = await PDFDocument.load(bytes, { updateMetadata: false });
    // 目次(ページの木)が壊れていると、ここで初めて失敗する
    pages = lib.getPages().map((p) => {
      const { width, height } = p.getSize();
      return { w: width, h: height, rotate: ((p.getRotation().angle % 360) + 360) % 360 };
    });
  } catch (err) {
    if (err?.constructor?.name === 'EncryptedPDFError' || /encrypt/i.test(String(err?.message))) {
      throw new InputError(`${name}: 暗号を外せないPDFです`);
    }
    throw new InputError(`${name}: 読み込めませんでした（壊れているか、対応していない形式です）`);
  }
  const count = pages.length;
  if (!count) throw new InputError(`${name}: ページがありません`);
  const doc = { kind: 'pdf', key: nextId('doc'), bytes, lib, pages, view: null };
  const id = nextId('src');
  sources.set(id, { id, name, doc });
  return { id, count };
}

// 白紙のページ(1枚)
export function registerBlank(w = 595.28, h = 841.89) {
  const doc = { kind: 'blank', key: nextId('doc'), pages: [{ w, h, rotate: 0 }] };
  const id = nextId('src');
  sources.set(id, { id, name: '白紙', doc });
  return { id, count: 1 };
}

// Rust が開いた文書（アプリの分割・結合・比較）。中身は JS に持たず、描くときも範囲で読む。
// info は DocInfo、pages は page_sizes の答え。owned なら、忘れるときに Rust でも閉じる
export function registerRust(info, pages, name = info.name, { owned = true } = {}) {
  if (!pages.length) throw new InputError(`${name}: ページがありません`);
  const doc = { kind: 'rust', key: nextId('doc'), info, pages, view: null, owned };
  const id = nextId('src');
  sources.set(id, { id, name, doc });
  return { id, count: pages.length };
}

// pdf.js の文書は、描くときに初めて開く
export function viewDoc(doc) {
  doc.view ??= doc.kind === 'rust' ? openDocument(doc.info) : openPdfjs(doc.bytes);
  return doc.view;
}

async function loadImage(file) {
  let bitmap;
  try {
    // 写真の向き(EXIF)は createImageBitmap が直す
    bitmap = await createImageBitmap(file);
  } catch {
    throw new InputError(`${file.name}: 画像として読めませんでした`);
  }
  if (bitmap.width > 12000 || bitmap.height > 12000) {
    bitmap.close();
    throw new InputError(`${file.name}: 長い辺が 12000px を超える画像は読み込めません`);
  }
  const doc = {
    kind: 'image', key: nextId('doc'), bitmap, png: file.type === 'image/png' || /\.png$/i.test(file.name),
    pages: [{ w: bitmap.width, h: bitmap.height, rotate: 0 }],
  };
  const id = nextId('src');
  sources.set(id, { id, name: file.name, doc });
  return { id, count: 1 };
}

// 同じ中身を別の名前で持つ(分割した結果を結合へ送るとき)
export function aliasSource(id, name) {
  const src = sources.get(id);
  const alias = nextId('src');
  sources.set(alias, { id: alias, name, doc: src.doc });
  return alias;
}

export function startsWithPdfHeader(bytes) {
  // %PDF- が先頭 1024 バイトのどこかにあれば PDF とみなす(前にゴミが付いたファイルもある)
  const head = bytes.subarray(0, 1024);
  for (let i = 0; i + 4 < head.length; i += 1) {
    if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46 && head[i + 4] === 0x2d) return true;
  }
  return false;
}
