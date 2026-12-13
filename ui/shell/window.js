/* 窓の飾り。枠を自前で描くので、最小化・最大化・閉じるのボタンと、スナップレイアウトをここで受け持つ。 */
import { win, chromeInfo, snapOverlay, dragWindow } from '../bridge/ipc.js';

export async function setupWindow(app) {
  const w = win();
  const $ = (id) => document.getElementById(id);

  // マイカが使えないときは、枠を不透明に塗る
  chromeInfo().then((c) => app.classList.toggle('no-mica', !c.mica)).catch(() => app.classList.add('no-mica'));

  $('wMin').addEventListener('click', () => w.minimize());
  $('wMax').addEventListener('click', () => w.toggleMaximize());
  $('wClose').addEventListener('click', () => w.close());

  const syncMax = async () => {
    const max = await w.isMaximized();
    app.classList.toggle('maximized', max);
    $('wMax').setAttribute('aria-label', max ? '元のサイズに戻す' : '最大化');
  };
  w.onResized(syncMax);
  syncMax();

  // ツールバーの空いたところを押して動かすと窓が動き、2 回押すと最大化・元に戻す。
  // Tauri の data-tauri-drag-region は使わない（start_dragging が一度クリックすると以後効かなくなるため。window.rs の drag_window）
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !isDragArea(e.composedPath())) return;
    e.preventDefault(); // 文字を選び始めない
    if (e.detail === 1) dragWindow();
    else if (e.detail === 2) w.toggleMaximize();
  });

  // 最大化ボタンに少し留まったら、Windows 11 のスナップレイアウトを出す
  let timer = 0;
  $('wMax').addEventListener('mouseenter', () => {
    timer = setTimeout(() => snapOverlay().catch(() => {}), 450);
  });
  $('wMax').addEventListener('mouseleave', () => clearTimeout(timer));
  $('wMax').addEventListener('mousedown', () => clearTimeout(timer));
}

/* 押したところが窓を動かす場所か。data-drag="deep" の中で、押せる部品（ボタン・入力・タブなど）の上でなければ動かす */
const CLICKABLE = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'SUMMARY']);
const ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option']);
function isDragArea(path) {
  for (const el of path) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.dataset.drag === 'deep') return true;
    const editable = el.isContentEditable;
    const focusable = el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1';
    if (CLICKABLE.has(el.tagName) || editable || focusable || ROLES.has(el.getAttribute('role'))) return false;
  }
  return false;
}

/* 最初の描画が終わってから窓を出す（白い窓が一瞬見えないように） */
export function revealWindow() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const w = win();
    w.show().then(() => w.setFocus());
  }));
}
