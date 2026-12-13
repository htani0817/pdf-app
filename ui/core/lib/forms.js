/* フォーム: 入力欄に書き込む・新しい欄を作る。 */
import {
  PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList, degrees,
} from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { jpFont } from './fonts.js';

// pdf.js の注釈(page.getAnnotations())から、画面に重ねる入力欄の情報を作る
export function widgetsOf(annotations) {
  return annotations.filter((a) => a.subtype === 'Widget' && a.fieldName && !a.hidden).map((a) => {
    let kind = null;
    if (a.fieldType === 'Tx') kind = a.multiLine ? 'multiline' : 'text';
    else if (a.fieldType === 'Btn' && a.checkBox) kind = 'checkbox';
    else if (a.fieldType === 'Btn' && a.radioButton) kind = 'radio';
    else if (a.fieldType === 'Ch') kind = a.combo ? 'dropdown' : 'list';
    return {
      kind, name: a.fieldName, rect: a.rect, readOnly: Boolean(a.readOnly),
      value: a.fieldValue, exportValue: a.exportValue || a.buttonValue, options: (a.options || []).map((o) => ({ value: o.exportValue, label: o.displayValue })),
      maxLen: a.maxLen || 0, password: Boolean(a.password),
    };
  }).filter((w) => w.kind);
}

// 入れた値を書き込む。values: Map(欄の名前 → 値)。チェックは true/false、ラジオは選んだ値
export async function fillFields(doc, values) {
  const form = doc.getForm();
  let count = 0;
  const failed = [];
  for (const [name, value] of values) {
    let field;
    try { field = form.getField(name); } catch { failed.push(name); continue; }
    try {
      if (field instanceof PDFTextField) field.setText(String(value ?? ''));
      else if (field instanceof PDFCheckBox) { if (value) field.check(); else field.uncheck(); }
      else if (field instanceof PDFRadioGroup) { if (value) field.select(String(value)); else field.clear(); }
      else if (field instanceof PDFDropdown || field instanceof PDFOptionList) { if (value) field.select(String(value)); else field.clear(); }
      else continue;
      count += 1;
    } catch {
      failed.push(name);
    }
  }
  if (count) {
    // 日本語も見えるよう、書き換えた欄の見た目を日本語のフォントで描き直す
    const font = await jpFont(doc);
    try { form.updateFieldAppearances(font); } catch { /* 見た目を作れない欄は、開くアプリに任せる */ }
  }
  return { count, failed };
}

const uniqueName = (form, base) => {
  const names = new Set(form.getFields().map((f) => f.getName()));
  if (!names.has(base)) return base;
  let i = 2;
  while (names.has(`${base}_${i}`)) i += 1;
  return `${base}_${i}`;
};

// 新しい欄を作る。box は見えている向きの四角
export async function createField(doc, page, geom, box, { kind, name, options = [], value = '' }) {
  const form = doc.getForm();
  const font = await jpFont(doc);
  const fr = geom.frame(box);
  const place = {
    x: fr.x, y: fr.y, width: box.w, height: box.h, rotate: degrees(fr.angle), font,
    borderWidth: 1, textColor: undefined,
  };
  delete place.textColor;
  if (kind === 'radio') {
    // 同じ名前のラジオがあれば、その選択肢を足す
    let group = null;
    try { group = form.getRadioGroup(name); } catch { group = form.createRadioGroup(uniqueName(form, name || 'radio')); }
    // 選択肢の名前は value か options の先頭(フォーム作成の道具は options で渡す)。同じ名前が既にあれば番号を付ける
    const have = new Set(group.getOptions());
    const base = value || options[0] || '';
    let opt = base || `選択肢${have.size + 1}`;
    for (let i = 2; have.has(opt); i += 1) opt = base ? `${base}${i}` : `選択肢${have.size + i}`;
    group.addOptionToPage(opt, page, place);
    return group.getName();
  }
  const fieldName = uniqueName(form, name || ({ text: 'text', multiline: 'text', checkbox: 'check', dropdown: 'list', list: 'list' }[kind] || 'field'));
  if (kind === 'text' || kind === 'multiline') {
    const f = form.createTextField(fieldName);
    if (kind === 'multiline') f.enableMultiline();
    if (value) f.setText(value);
    f.addToPage(page, place);
    f.updateAppearances(font);
  } else if (kind === 'checkbox') {
    const f = form.createCheckBox(fieldName);
    f.addToPage(page, place);
  } else if (kind === 'dropdown' || kind === 'list') {
    const f = kind === 'dropdown' ? form.createDropdown(fieldName) : form.createOptionList(fieldName);
    const opts = options.length ? options : ['選択肢1', '選択肢2'];
    f.addOptions(opts);
    f.addToPage(page, place);
    f.updateAppearances(font);
  }
  return fieldName;
}

export function flattenForm(doc) {
  const form = doc.getForm();
  const n = form.getFields().length;
  if (n) form.flatten({ updateFieldAppearances: false });
  return n;
}
