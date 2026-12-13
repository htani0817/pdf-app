/* 小さな確認の画面(パスワードの入力・文字の入力・確かめ)。<dialog> を使い、閉じるまで待つ。 */
import { h } from '../dom.js';

function open(build) {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: 'dlg' });
    let result = null;
    const done = (value) => { result = value; dlg.close(); };
    dlg.append(build(done));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(result); });
    document.body.append(dlg);
    dlg.showModal();
    dlg.querySelector('[autofocus]')?.focus();
  });
}

// パスワードを聞く。やめたら null
export function askPassword(message, { error = '' } = {}) {
  return open((done) => {
    const input = h('input', { type: 'password', class: 'text-in', autocomplete: 'off', autofocus: true, 'aria-label': 'パスワード' });
    const show = h('input', { type: 'checkbox', onChange: () => { input.type = show.checked ? 'text' : 'password'; } });
    return h('form', { method: 'dialog', class: 'dlg-body', onSubmit: (e) => { e.preventDefault(); done(input.value); } },
      h('h2', { class: 'dlg-title', text: 'パスワード' }),
      h('p', { class: 'dlg-text', text: message }),
      error ? h('p', { class: 'field-error', role: 'alert', text: error }) : null,
      input,
      h('label', { class: 'inline' }, show, '入力した文字を見せる'),
      h('p', { class: 'hint', text: 'パスワードはこのブラウザの中で使うだけで、どこにも送りません。' }),
      h('div', { class: 'dlg-actions' },
        h('button', { type: 'button', class: 'btn', text: 'やめる', onClick: () => done(null) }),
        h('button', { type: 'submit', class: 'btn btn-primary', text: '開く' })));
  });
}

// 1行か複数行の文字を聞く。やめたら null
export function askText(title, { value = '', multiline = false, label = '', placeholder = '' } = {}) {
  return open((done) => {
    const input = multiline
      ? h('textarea', { class: 'text-in', rows: 5, autofocus: true, placeholder, 'aria-label': label || title })
      : h('input', { type: 'text', class: 'text-in', autofocus: true, placeholder, 'aria-label': label || title });
    input.value = value;
    return h('form', { method: 'dialog', class: 'dlg-body', onSubmit: (e) => { e.preventDefault(); done(input.value); } },
      h('h2', { class: 'dlg-title', text: title }),
      label ? h('p', { class: 'dlg-text', text: label }) : null,
      input,
      h('div', { class: 'dlg-actions' },
        h('button', { type: 'button', class: 'btn', text: 'やめる', onClick: () => done(null) }),
        h('button', { type: 'submit', class: 'btn btn-primary', text: 'OK' })));
  });
}

// はい/いいえを聞く
export function askConfirm(title, message, { ok = 'OK', danger = false } = {}) {
  return open((done) => h('div', { class: 'dlg-body' },
    h('h2', { class: 'dlg-title', text: title }),
    h('p', { class: 'dlg-text', text: message }),
    h('div', { class: 'dlg-actions' },
      h('button', { type: 'button', class: 'btn', text: 'やめる', onClick: () => done(false) }),
      h('button', { type: 'button', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, text: ok, autofocus: true, onClick: () => done(true) }))));
}

// 中身を自由に組む画面(署名など)。build(done) が中身を返す
export const openDialog = open;
