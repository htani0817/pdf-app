/* 署名を作る画面(手で書く・文字で作る・画像から)。できた署名は透明な背景の PNG。
   署名はこのページを開いているあいだだけ覚える(保存しない)。 */
import { h } from '../dom.js';
import { openDialog } from './dialogs.js';
import { seg, colorPick, pickFiles, bytesOfDataUrl } from '../../modes/edit/ui.js';

// 描いたもののまわりの透明なところを切り落とす
function trim(canvas) {
  const g = canvas.getContext('2d');
  const { width: w, height: hh } = canvas;
  const data = g.getImageData(0, 0, w, hh).data;
  let x0 = w; let y0 = hh; let x1 = -1; let y1 = -1;
  for (let y = 0; y < hh; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (data[(y * w + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;
  const pad = 6;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad);
  x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(hh - 1, y1 + pad);
  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext('2d').drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

const result = (canvas) => {
  const src = canvas.toDataURL('image/png');
  return { src, bytes: bytesOfDataUrl(src), mime: 'image/png', aspect: canvas.width / canvas.height };
};

export function makeSignature() {
  return openDialog((done) => {
    let tab = 'draw';
    let color = '#111111';
    const W = 720;
    const H = 240;
    // 手で書く
    const pad = h('canvas', { class: 'sig-canvas', width: W, height: H, 'aria-label': '署名を書くところ' });
    const pg = pad.getContext('2d');
    let drawing = false;
    let last = null;
    const pos = (e) => {
      const r = pad.getBoundingClientRect();
      return [((e.clientX - r.left) / r.width) * W, ((e.clientY - r.top) / r.height) * H];
    };
    pad.addEventListener('pointerdown', (e) => {
      drawing = true;
      try { pad.setPointerCapture(e.pointerId); } catch { /* 捕まえられなくても書ける */ }
      last = pos(e);
      pg.fillStyle = color;
      pg.beginPath();
      pg.arc(last[0], last[1], 1.6, 0, Math.PI * 2);
      pg.fill();
    });
    pad.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = pos(e);
      pg.strokeStyle = color;
      pg.lineWidth = Math.max(2, 4.2 - Math.hypot(p[0] - last[0], p[1] - last[1]) / 18);
      pg.lineCap = 'round';
      pg.lineJoin = 'round';
      pg.beginPath();
      pg.moveTo(last[0], last[1]);
      pg.lineTo(p[0], p[1]);
      pg.stroke();
      last = p;
    });
    const stop = () => { drawing = false; };
    pad.addEventListener('pointerup', stop);
    pad.addEventListener('pointercancel', stop);

    // 文字で作る
    const name = h('input', { type: 'text', class: 'text-in', placeholder: '名前', autocomplete: 'name', 'aria-label': '署名にする名前' });
    let face = 'serif';
    const preview = h('canvas', { class: 'sig-canvas', width: W, height: H, 'aria-hidden': 'true' });
    const drawType = () => {
      const g = preview.getContext('2d');
      g.clearRect(0, 0, W, H);
      const text = name.value.trim();
      if (!text) return;
      const family = { serif: '"Yu Mincho", "Hiragino Mincho ProN", "Noto Serif JP", serif', sans: '"Noto Sans JP", sans-serif', script: '"Segoe Script", "Brush Script MT", cursive' }[face];
      let size = 120;
      g.font = `${face === 'script' ? 'italic ' : ''}${size}px ${family}`;
      while (g.measureText(text).width > W - 40 && size > 20) { size -= 4; g.font = `${face === 'script' ? 'italic ' : ''}${size}px ${family}`; }
      g.fillStyle = color;
      g.textBaseline = 'middle';
      g.fillText(text, 20, H / 2);
    };
    name.addEventListener('input', drawType);
    const faces = seg([['serif', '明朝'], ['sans', 'ゴシック'], ['script', '筆記体']], face, (v) => { face = v; drawType(); }, { label: '文字の形' });

    // 画像から
    const imgCanvas = h('canvas', { class: 'sig-canvas', width: W, height: H, 'aria-hidden': 'true' });
    let imgBitmap = null;
    let knockWhite = true;
    const drawImg = () => {
      const g = imgCanvas.getContext('2d', { willReadFrequently: true });
      g.clearRect(0, 0, W, H);
      if (!imgBitmap) return;
      const k = Math.min(W / imgBitmap.width, H / imgBitmap.height);
      const w = imgBitmap.width * k;
      const hh = imgBitmap.height * k;
      g.drawImage(imgBitmap, (W - w) / 2, (H - hh) / 2, w, hh);
      if (knockWhite) {
        const d = g.getImageData(0, 0, W, H);
        for (let i = 0; i < d.data.length; i += 4) {
          const v = Math.min(d.data[i], d.data[i + 1], d.data[i + 2]);
          if (v > 200) d.data[i + 3] = Math.max(0, 255 - (v - 200) * 4.6);
        }
        g.putImageData(d, 0, 0);
      }
    };
    const knock = h('label', { class: 'inline check' }, h('input', { type: 'checkbox', checked: true, onChange: (e) => { knockWhite = e.target.checked; drawImg(); } }), '白い背景を透明にする');
    const pickImg = h('button', {
      type: 'button', class: 'btn btn-small', text: '画像を選ぶ',
      onClick: async () => {
        const [file] = await pickFiles('image/png,image/jpeg,image/webp');
        if (!file) return;
        try { imgBitmap = await createImageBitmap(file); drawImg(); } catch { /* 読めない画像は無視 */ }
      },
    });

    const panes = {
      draw: h('div', { class: 'sig-pane' }, pad, h('div', { class: 'tp-row' }, h('span', { class: 'hint', text: 'マウスや指で書いてください' }), h('button', { type: 'button', class: 'btn btn-small', text: '書き直す', onClick: () => pg.clearRect(0, 0, W, H) }))),
      type: h('div', { class: 'sig-pane' }, name, faces, preview),
      image: h('div', { class: 'sig-pane' }, h('div', { class: 'tp-row' }, pickImg, knock), imgCanvas),
    };
    const show = () => { for (const [k, el] of Object.entries(panes)) el.hidden = k !== tab; };
    show();
    const tabs = seg([['draw', '手で書く'], ['type', '文字で作る'], ['image', '画像から']], tab, (v) => { tab = v; show(); }, { label: '署名の作り方' });
    const colors = colorPick(color, (c) => { color = c; drawType(); }, { palette: ['#111111', '#1f3fae', '#b3261e'], label: 'インクの色' });

    const empty = h('p', { class: 'field-error', role: 'alert', hidden: true, text: 'まだ何も書かれていません。署名を書くか、名前を入れてください。' });
    const finish = () => {
      const src = { draw: pad, type: preview, image: imgCanvas }[tab];
      const cut = trim(src);
      if (!cut) { empty.hidden = false; return; }
      done(result(cut));
    };
    return h('div', { class: 'dlg-body dlg-wide' },
      h('h2', { class: 'dlg-title', text: '署名を作る' }),
      tabs,
      h('div', { class: 'tp-row' }, h('span', { class: 'f-label', text: 'インク' }), colors),
      ...Object.values(panes),
      empty,
      h('p', { class: 'hint', text: '作った署名は、このページを閉じると消えます（どこにも保存・送信しません）。' }),
      h('div', { class: 'dlg-actions' },
        h('button', { type: 'button', class: 'btn', text: 'やめる', onClick: () => done(null) }),
        h('button', { type: 'button', class: 'btn btn-primary', text: 'この署名を使う', onClick: finish })));
  });
}

// チェック・バツ・丸などの印(PNG)
export function makeMark(kind, color = '#111111') {
  const s = 96;
  const c = document.createElement('canvas');
  c.width = s;
  c.height = s;
  const g = c.getContext('2d');
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineWidth = 10;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.beginPath();
  if (kind === 'check') { g.moveTo(16, 52); g.lineTo(38, 76); g.lineTo(82, 22); g.stroke(); }
  else if (kind === 'cross') { g.moveTo(20, 20); g.lineTo(76, 76); g.moveTo(76, 20); g.lineTo(20, 76); g.stroke(); }
  else if (kind === 'dot') { g.arc(48, 48, 22, 0, Math.PI * 2); g.fill(); }
  else if (kind === 'circle') { g.lineWidth = 7; g.arc(48, 48, 40, 0, Math.PI * 2); g.stroke(); }
  return result(c);
}
