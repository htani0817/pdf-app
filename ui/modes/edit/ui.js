/* 道具の設定画面を作る小さな部品。 */
import { h, nextId } from '../../core/dom.js';
import { UserError } from '../../core/ui/status.js';

export const title = (text) => h('h3', { class: 'tp-title', text });
export const note = (text) => h('p', { class: 'hint', text });
export const btn = (text, onClick, cls = '') => h('button', { type: 'button', class: `btn ${cls}`.trim(), text, onClick });
export const row = (...kids) => h('div', { class: 'tp-row' }, ...kids);
export const group = (...kids) => h('div', { class: 'tp-group' }, ...kids);

export function field(label, control, hint) {
  const id = control.id || nextId('f');
  control.id = id;
  return h('div', { class: 'field' },
    h('label', { class: 'f-label', for: id, text: label }),
    control,
    hint ? h('span', { class: 'hint', text: hint }) : null);
}

export function textIn(value = '', attrs = {}) {
  const el = h('input', { type: 'text', class: 'text-in', autocomplete: 'off', spellcheck: 'false', ...attrs });
  el.value = value;
  return el;
}

export function numIn(value, { min = 0, max = 9999, step = 1 } = {}) {
  const el = h('input', { type: 'number', class: 'num', min, max, step });
  el.value = String(value);
  return el;
}
export const numOf = (el, fallback = 0) => {
  const v = Number(el.value);
  return Number.isFinite(v) ? v : fallback;
};

export function selectIn(options, value) {
  const el = h('select', { class: 'text-in' }, options.map(([v, label]) => h('option', { value: v, text: label })));
  el.value = value;
  return el;
}

export function check(label, checked = false, onChange) {
  const input = h('input', { type: 'checkbox' });
  input.checked = checked;
  if (onChange) input.addEventListener('change', () => onChange(input.checked));
  const el = h('label', { class: 'inline check' }, input, label);
  el.input = input;
  return el;
}

// いくつかのうち1つを選ぶ(見た目はつながったボタン)
export function seg(options, value, onChange, { label = '', wrap = false } = {}) {
  const name = nextId('seg');
  const el = h('div', { class: `ctl-seg${wrap ? ' is-wrap' : ''}`, role: 'radiogroup', 'aria-label': label || null },
    options.map(([v, text]) => {
      const input = h('input', { type: 'radio', name, value: v });
      input.checked = v === value;
      input.addEventListener('change', () => { if (input.checked) onChange(v); });
      return h('label', { class: 'seg-item' }, input, h('span', { text }));
    }));
  el.value = () => el.querySelector('input:checked')?.value;
  return el;
}

const PALETTE = ['#000000', '#d8232a', '#1f6feb', '#1a7f37', '#ffd400', '#ff3d9a', '#ffffff'];
// 色を選ぶ。決まった色と、自由な色
export function colorPick(value, onChange, { palette = PALETTE, label = '色' } = {}) {
  let cur = value;
  const free = h('input', { type: 'color', class: 'sw-free', 'aria-label': `${label}（自由に選ぶ）`, title: '自由に選ぶ' });
  free.value = value;
  const sws = palette.map((c) => h('button', {
    type: 'button', class: 'sw', style: `--sw:${c}`, 'aria-label': `${label} ${c}`, title: c,
    onClick: () => setColor(c),
  }));
  function setColor(c) {
    cur = c;
    free.value = c;
    for (const b of sws) b.setAttribute('aria-pressed', String(b.title === c));
    onChange(c);
  }
  free.addEventListener('input', () => setColor(free.value));
  for (const b of sws) b.setAttribute('aria-pressed', String(b.title === value));
  const el = h('div', { class: 'swatches', role: 'group', 'aria-label': label }, sws, free);
  el.value = () => cur;
  return el;
}

// "1-3, 5, 8-" → ページ番号(0から)の配列。空なら全部
export function parsePages(text, count) {
  const s = String(text || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[〜～ー−–]/g, '-').trim();
  if (!s) return Array.from({ length: count }, (_, i) => i);
  const out = new Set();
  for (const part of s.split(/[,、\s]+/).filter(Boolean)) {
    const m = /^(\d*)\s*(-?)\s*(\d*)$/.exec(part);
    if (!m || (!m[1] && !m[3])) throw new UserError(`ページの指定「${part}」が読めません（例: 1-3, 5）`);
    const a = m[1] ? Number(m[1]) : 1;
    const b = m[2] ? (m[3] ? Number(m[3]) : count) : a;
    if (a < 1 || b < a || a > count) throw new UserError(`ページの指定「${part}」が範囲の外です（1〜${count}）`);
    for (let i = a; i <= Math.min(b, count); i += 1) out.add(i - 1);
  }
  return [...out].sort((x, y) => x - y);
}

export function pagesIn(placeholder = 'すべて') {
  return textIn('', { placeholder, inputmode: 'numeric', class: 'text-in mono' });
}

// ファイルを選ばせる
export function pickFiles(accept, multiple = false) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, hidden: true });
    input.multiple = multiple;
    input.addEventListener('change', () => { resolve([...input.files]); input.remove(); });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

// ファイル → data: の URL(画像を画面に出すため。blob: は使わない)
export const dataUrlOf = (blob) => new Promise((ok, ng) => {
  const r = new FileReader();
  r.onload = () => ok(r.result);
  r.onerror = () => ng(r.error);
  r.readAsDataURL(blob);
});

export function bytesOfDataUrl(url) {
  const bin = atob(url.slice(url.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export const formatBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(n >= 10485760 ? 0 : 1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);

let authorCache = null;
export function getAuthor() {
  if (authorCache === null) {
    try { authorCache = localStorage.getItem('pdf-tool.author') || ''; } catch { authorCache = ''; }
  }
  return authorCache;
}
export function setAuthor(v) {
  authorCache = v;
  try { localStorage.setItem('pdf-tool.author', v); } catch { /* 覚えられなくても動く */ }
}
