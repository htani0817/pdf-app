/* 前回の起動が途中で終わったときに残った作業を、起動したときに見せる（段 5。Rust 側は recovery.rs）。
   1 つ選んで「戻す」、選んだものを「捨てる」、「あとで」（次の起動でまた聞く）から選ぶ。
   閉じる前の確認（保存していない変更があるとき）もここで受け持つ。 */
import { h } from '../core/dom.js';
import { openDialog } from '../core/ui/dialogs.js';
import { announce, errorText } from '../core/ui/status.js';
import { win, recoveryList, recoveryRestore, recoveryDiscard } from '../bridge/ipc.js';

const fmtSize = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const fmtTime = (ms) => new Date(ms).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function metaOf(e) {
  const parts = [fmtTime(e.time), fmtSize(e.size)];
  if (e.dirty) parts.push('保存していない変更あり');
  if (e.pending) parts.push(`まだ書き込んでいないもの ${e.pending} 件`);
  return parts.join(' ・ ');
}

/* 一覧を見せて、選んだものを返す。{action: 'restore'|'discard', key} か、あとでなら null */
function ask(list) {
  return openDialog((done) => {
    let picked = list[0].key;
    const rows = list.map((e, i) => {
      const radio = h('input', { type: 'radio', name: 'rec-pick', value: e.key, checked: i === 0, onChange: () => { picked = e.key; } });
      return h('label', { class: 'rec-item' }, radio,
        h('span', { class: 'rec-main' },
          h('span', { class: 'rec-name', text: e.name }),
          h('span', { class: 'rec-meta', text: metaOf(e) }),
          e.path ? h('span', { class: 'rec-path', text: e.path, title: e.path }) : null));
    });
    return h('div', { class: 'dlg-body' },
      h('h2', { class: 'dlg-title', text: '前回の作業が残っています' }),
      h('p', { class: 'dlg-text', text: list.length > 1
        ? 'アプリが途中で終わったため、保存していない作業が残っています。戻すものを 1 つ選んでください。ほかのものは残り、次の起動でまた聞きます。'
        : 'アプリが途中で終わったため、保存していない作業が残っています。' }),
      h('div', { class: `rec-list${list.length > 1 ? '' : ' is-single'}`, role: 'radiogroup', 'aria-label': '残っている作業' }, rows),
      h('div', { class: 'dlg-actions' },
        h('button', { type: 'button', class: 'btn btn-danger rec-discard', text: '捨てる', onClick: () => done({ action: 'discard', key: picked }) }),
        h('button', { type: 'button', class: 'btn', text: 'あとで', onClick: () => done(null) }),
        h('button', { type: 'button', class: 'btn btn-primary', text: '戻す', autofocus: true, onClick: () => done({ action: 'restore', key: picked }) })));
  });
}

/* 起動したときに呼ぶ。戻せるものが無ければ何もしない */
export async function offerRecovery(editor) {
  let list;
  try { list = await recoveryList(); } catch { return; }
  while (list?.length) {
    const choice = await ask(list);
    if (!choice) return;
    if (choice.action === 'discard') {
      try { await recoveryDiscard([choice.key]); } catch (e) { announce(errorText(e), 'error'); return; }
      list = list.filter((e) => e.key !== choice.key);
      if (!list.length) announce('残っていた作業を捨てました');
      continue;
    }
    try {
      await editor.openRecovered(await recoveryRestore(choice.key));
    } catch (e) {
      announce(`戻せませんでした（${e?.message || e}）`, 'error');
    }
    return;
  }
}

/* 閉じる前に、保存していない変更があれば確かめる。
   受け手を登録すると Rust は自分では閉じないので、閉じてよいときは destroy() で閉じる */
export function guardClose(editor) {
  const w = win();
  let asking = false;
  w.onCloseRequested(async (e) => {
    if (!editor.isDirty()) return;
    e.preventDefault();
    if (asking) return;
    asking = true;
    try {
      const choice = await openDialog((done) => h('div', { class: 'dlg-body' },
        h('h2', { class: 'dlg-title', text: '保存していない変更があります' }),
        h('p', { class: 'dlg-text', text: '保存しないで閉じると、この変更は消えます。' }),
        h('div', { class: 'dlg-actions' },
          h('button', { type: 'button', class: 'btn btn-danger rec-discard', text: '保存しないで閉じる', onClick: () => done('close') }),
          h('button', { type: 'button', class: 'btn', text: 'やめる', onClick: () => done(null) }),
          h('button', { type: 'button', class: 'btn btn-primary', text: '保存して閉じる', autofocus: true, onClick: () => done('save') }))));
      if (choice === 'save') {
        await editor.save();
        if (editor.isDirty()) return; // 保存をやめた・失敗したときは閉じない
      }
      if (choice) await w.destroy();
    } finally {
      asking = false;
    }
  });
}
