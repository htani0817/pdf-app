/* Rust に頼む長い処理（組み替え・分割・結合）の進み具合と「やめる」。
   Rust は pages-progress で {task, done, total} を知らせ、cancel_task で止まる（pages.rs）。 */
import { h } from '../dom.js';
import { withBusy, announce, UserError } from './status.js';
import { onProgress, cancelTask } from '../../bridge/ipc.js';

let seq = 0;
let box = null;

function ensureBox() {
  if (box) return box;
  const text = h('span', { class: 'task-text' });
  const bar = h('progress', { class: 'task-bar', max: 1, value: 0 });
  const stop = h('button', { type: 'button', class: 'btn btn-small', text: 'やめる' });
  const el = h('div', { class: 'floating task-box', role: 'status', 'aria-live': 'polite', hidden: true }, text, bar, stop);
  document.getElementById('app').append(el);
  box = { el, text, bar, stop };
  return box;
}

/* label を出しながら run(task) を動かす。Rust のエラー（文字列）は、そのまま利用者に見せる文として扱う。
   やめたときは undefined を返す。
   format(p) を渡すと、進み具合の文をそれで作る（ページ数でない処理。Office の変換は経った秒数）。
   bar が偽なら、棒は終わりの見えない形のままにする */
export async function withTask(label, run, { format = null, bar = true } = {}) {
  const task = (seq = (seq + 1) % 0x7fffffff) || 1;
  const b = ensureBox();
  let cancelled = false;
  b.text.textContent = label;
  b.bar.removeAttribute('value');
  b.stop.disabled = false;
  b.stop.onclick = () => { cancelled = true; b.stop.disabled = true; cancelTask(task).catch(() => {}); };
  // すぐ終わる処理では出さない（ちらつかせない）
  const show = setTimeout(() => { b.el.hidden = false; }, 300);
  const off = await onProgress((p) => {
    if (p.task !== task || !p.total) return;
    if (bar) {
      b.bar.max = p.total;
      b.bar.value = p.done;
    }
    b.text.textContent = format ? format(p) : `${label} ${p.done.toLocaleString()} / ${p.total.toLocaleString()} ページ`;
  });
  try {
    return await withBusy(label, async () => {
      try {
        return await run(task);
      } catch (e) {
        if (cancelled) { announce('やめました'); return undefined; }
        throw typeof e === 'string' ? new UserError(e) : e;
      }
    });
  } finally {
    clearTimeout(show);
    off();
    b.el.hidden = true;
  }
}
