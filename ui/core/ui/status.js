/* 画面の下に出す知らせと、処理中のあいだ他の操作を止める仕組み(タブで共通)。 */
import { InputError } from '../sources.js';

const statusEl = () => document.getElementById('status');
let timer = 0;
const listeners = new Set();

export function announce(message, kind = 'ok', keep = false) {
  const el = statusEl();
  el.textContent = message;
  el.dataset.kind = kind;
  clearTimeout(timer);
  if (!keep) timer = setTimeout(() => { el.textContent = ''; el.dataset.kind = ''; }, 7000);
}

export const errorText = (err) => (err instanceof InputError || err?.userFacing ? err.message : `うまくいきませんでした（${err?.message || err}）`);

// 利用者に見せてよい文のエラー
export class UserError extends Error {
  constructor(message) { super(message); this.userFacing = true; }
}

let busy = false;
export const isBusy = () => busy;
export const onBusyChange = (fn) => listeners.add(fn);

export async function withBusy(label, task) {
  if (busy) return undefined;
  busy = true;
  document.body.classList.add('is-busy');
  for (const fn of listeners) fn(true);
  announce(label, 'busy', true);
  try {
    return await task();
  } catch (err) {
    console.error(err);
    announce(errorText(err), 'error');
    return undefined;
  } finally {
    busy = false;
    document.body.classList.remove('is-busy');
    for (const fn of listeners) fn(false);
  }
}

export const tick = () => new Promise((r) => setTimeout(r, 0));
