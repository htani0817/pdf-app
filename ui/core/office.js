/* Office のファイル（Word・Excel・PowerPoint など）を PDF にする（段 6。Rust の convert.rs・office_com.rs）。
   変換は、そのファイルを開く Microsoft 365 のアプリがあればそれに、無ければ LibreOffice に頼み、この PC の中だけで行う。
   どちらも無いときは、Microsoft 365 または LibreOffice が必要なことだけを知らせる（入れ方の案内はしない。2026-12-13 ユーザーの指示）。 */
import { h } from './dom.js';
import { officeStatus, convertToPdf } from '../bridge/ipc.js';
import { withTask } from './ui/progress.js';
import { openDialog } from './ui/dialogs.js';
import { InputError } from './sources.js';

// Rust の OfficeApp::exts と同じ割り当て（合わせると OFFICE_EXTS）。名前は正式な製品名
const APPS = [
  ['Microsoft Word', ['docx', 'doc', 'docm', 'odt', 'rtf']],
  ['Microsoft Excel', ['xlsx', 'xls', 'xlsm', 'ods']],
  ['Microsoft PowerPoint', ['pptx', 'ppt', 'pptm', 'odp']],
];
const OFFICE_EXTS = new Set(APPS.flatMap(([, exts]) => exts));
const extOf = (name) => (name.match(/\.([^.\\/]+)$/)?.[1] || '').toLowerCase();
const fileName = (path) => path.split(/[\\/]/).pop() || path;
const appFor = (ext) => APPS.find(([, exts]) => exts.includes(ext))?.[0];

export const isOfficePath = (path) => OFFICE_EXTS.has(extOf(path));

/* 変換して、Rust の文書として開く。返すのは DocInfo（やめた・失敗した・変換に使えるものが無いときは undefined）。
   進み具合の枠（経った秒数）と「やめる」を出す。失敗の文は下の知らせに出る */
export async function convertOffice(path) {
  const st = await officeStatus();
  const ext = extOf(path);
  if (!st.convertible.includes(ext)) {
    await showRequirement(st.office ? appFor(ext) : null);
    return undefined;
  }
  const label = `${fileName(path)} を PDF にしています…`;
  return withTask(label, (task) => convertToPdf(path, task), {
    format: (p) => `${label} ${p.done} 秒`,
    bar: false,
  });
}

// 進み具合の枠を出さずに変換するときの番号（withTask の番号と重ならないようにする）
let quietSeq = 0;

/* ほかの処理の途中（結合・ページを足す）で変換する。枠は出さない。失敗は InputError で投げる */
export async function convertOfficeQuiet(path) {
  const st = await officeStatus();
  const ext = extOf(path);
  if (!st.convertible.includes(ext)) {
    throw new InputError(st.office
      ? `このファイルを PDF にするには、${appFor(ext)} または LibreOffice が必要です`
      : 'Office のファイルを PDF にするには、Microsoft 365 または LibreOffice が必要です');
  }
  quietSeq = (quietSeq + 1) % 0x3fffffff;
  return convertToPdf(path, 0x40000000 + quietSeq);
}

/* 変換に要るものを知らせる（入れ方の案内はしない）。製品名は正式な表記で書く。
   missingApp は、Microsoft 365 は入っているが、このファイルを開くアプリが無いときのアプリ名 */
function showRequirement(missingApp) {
  return openDialog((done) =>
    h('div', { class: 'dlg-body office-guide' },
      h('h2', { class: 'dlg-title', text: 'Microsoft 365 または LibreOffice が必要です' }),
      h('p', { class: 'dlg-text', text: 'Word・Excel・PowerPoint のファイルを PDF にするには、この PC に Microsoft 365 または LibreOffice が入っている必要があります。' }),
      missingApp ? h('p', { class: 'hint', text: `この PC の Microsoft 365 には、このファイルを開く ${missingApp} が入っていません。` }) : null,
      h('p', { class: 'hint', text: '変換はこの PC の中だけで行い、ファイルはどこにも送りません。' }),
      h('div', { class: 'dlg-actions' },
        h('button', { type: 'button', class: 'btn btn-primary', text: '閉じる', autofocus: true, onClick: () => done(null) }))));
}
