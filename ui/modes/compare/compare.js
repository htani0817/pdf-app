/* 2つのPDFを比べる。ページごとに「文字の違い」と「見た目の違い(色の付いた所)」を出す。
   土台は Web 版 pdf-tool の compare.js。アプリで変えた所:
   - ファイルは丸ごと読まず、Rust の文書として開いて pdf.js で範囲読み込みする
   - 「先頭の 300 ページまで」を外した。比べる間は絵を残さず、違いの割合と文字の違いだけを持つ
   - 違いのあるページだけ欄を出し、絵は画面に近づいたときに描き直す（離れたら捨てる）
   - 途中でやめられる */
import { h } from '../../core/dom.js';
import { openDocument, closePdf } from '../../core/pdfjs.js';
import { renderPage } from '../../core/lib/pdfjs.js';
import { pageText } from '../../core/lib/text.js';
import { fileName, isPdfPath } from '../../core/rust-open.js';
import { askPassword } from '../../core/ui/dialogs.js';
import { announce, withBusy, isBusy, onBusyChange, tick, UserError } from '../../core/ui/status.js';
import { pickOpen, openPath, closeDocument } from '../../bridge/ipc.js';

// 違いの絵の幅(px)。比べるときも、見せるときも同じ大きさで描く
const WIDTH = 560;
// 違いがあるとみなす、色の変わった所の割合
const PIXEL_RATIO = 0.0005;
// 違いのあるページの番号を、要約に並べる数
const LIST_PAGES = 40;

// 文字を、英数字の語と、それ以外の1文字ずつに分ける
const tokens = (s) => s.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/g) || [];

// 2つの並びの違い(最長共通部分列)。長すぎるときは行ごとに比べる
function diff(a, b) {
  const n = a.length;
  const m = b.length;
  if (n * m > 4e6) return null;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  const push = (kind, text) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ kind, text });
  };
  while (i < n && j < m) {
    if (a[i] === b[j]) { push('same', a[i]); i += 1; j += 1; } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { push('del', a[i]); i += 1; } else { push('add', b[j]); j += 1; }
  }
  while (i < n) { push('del', a[i]); i += 1; }
  while (j < m) { push('add', b[j]); j += 1; }
  return out;
}

function diffText(a, b) {
  const t = diff(tokens(a), tokens(b));
  if (t) return t;
  // 長い文は行で比べる
  const la = a.split('\n').map((s) => `${s}\n`);
  const lb = b.split('\n').map((s) => `${s}\n`);
  return diff(la, lb) || [{ kind: 'del', text: a }, { kind: 'add', text: b }];
}

const norm = (s) => s.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();

/* 2ページの絵を重ねて、違う所に色を付ける。out を渡すとそこに描く（渡さなければ割合だけ求める） */
async function pixelDiff(pa, pb, out) {
  const va = pa.getViewport({ scale: 1 });
  const scale = WIDTH / va.width;
  const ca = await renderPage(pa, scale);
  const cb = await renderPage(pb, scale * (va.width / pb.getViewport({ scale: 1 }).width));
  const w = ca.width;
  const hh = Math.max(ca.height, cb.height);
  const canvas = out || document.createElement('canvas');
  canvas.width = w;
  canvas.height = hh;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, hh);
  g.drawImage(cb, 0, 0);
  const da = ca.getContext('2d').getImageData(0, 0, w, ca.height).data;
  const db = cb.getContext('2d').getImageData(0, 0, Math.min(w, cb.width), cb.height).data;
  const img = g.getImageData(0, 0, w, hh);
  const d = img.data;
  let changed = 0;
  for (let y = 0; y < hh; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const ia = y < ca.height ? i : -1;
      const ib = y < cb.height && x < cb.width ? (y * cb.width + x) * 4 : -1;
      const a = ia >= 0 ? (da[ia] + da[ia + 1] + da[ia + 2]) / 3 : 255;
      const b = ib >= 0 ? (db[ib] + db[ib + 1] + db[ib + 2]) / 3 : 255;
      if (Math.abs(a - b) > 40) {
        changed += 1;
        // 増えたもの(新しい方だけ濃い)はピンク、消えたもの(古い方だけ濃い)は青
        if (b < a) { d[i] = 255; d[i + 1] = 61; d[i + 2] = 154; } else { d[i] = 31; d[i + 1] = 111; d[i + 2] = 235; }
        d[i + 3] = 255;
      } else {
        // 同じ所は薄く
        d[i] = 255 - (255 - d[i]) * 0.25;
        d[i + 1] = 255 - (255 - d[i + 1]) * 0.25;
        d[i + 2] = 255 - (255 - d[i + 2]) * 0.25;
      }
    }
  }
  if (out) g.putImageData(img, 0, 0);
  else canvas.width = 0;
  ca.width = 0;
  cb.width = 0;
  return changed / (w * hh);
}

export function createCompare(root) {
  const files = { a: null, b: null }; // { name, info, pdf }
  let stop = false;
  let runId = 0;
  const result = h('div', { class: 'cmp-result' });
  const summary = h('p', { class: 'cmp-summary', 'aria-live': 'polite' });

  const slot = (key, label) => {
    const name = h('span', { class: 'cmp-file', text: 'まだ選んでいません' });
    const pick = h('button', {
      type: 'button', class: 'btn btn-small', text: '選ぶ',
      onClick: async () => {
        if (isBusy()) return;
        const path = await pickOpen();
        if (path) open(key, path);
      },
    });
    return { el: h('div', { class: 'cmp-slot' }, h('span', { class: 'cmp-label', text: label }), name, pick), name, pick };
  };
  const A = slot('a', '古い方');
  const B = slot('b', '新しい方');
  const run = h('button', { type: 'button', class: 'btn primary', text: '比べる', disabled: true, onClick: () => compare() });
  const cancel = h('button', { type: 'button', class: 'btn', text: 'やめる', hidden: true, onClick: () => { stop = true; cancel.disabled = true; } });
  root.append(h('div', { class: 'cmp-wrap' },
    h('div', { class: 'cmp-head' },
      h('div', { class: 'cmp-slots' }, A.el, B.el),
      h('div', { class: 'cmp-actions' }, run, cancel,
        h('span', { class: 'pv-hint' }, h('span', { class: 'cmp-key cmp-add', text: 'ピンク' }), ' 増えた所 ', h('span', { class: 'cmp-key cmp-del', text: '青' }), ' 消えた所'))),
    summary,
    result));

  const sync = () => {
    const busy = isBusy();
    run.disabled = busy || !files.a || !files.b;
    A.pick.disabled = busy;
    B.pick.disabled = busy;
  };
  onBusyChange(sync);

  /* ---- 開く ---- */
  async function openPdf(info, name) {
    try {
      return await openDocument(info);
    } catch (e) {
      if (e?.name !== 'PasswordException') throw e;
    }
    let error = '';
    for (;;) {
      const pw = await askPassword(`「${name}」はパスワードで保護されています。開くパスワードを入れてください。`, { error });
      if (pw === null) throw new UserError('パスワードを入れなかったので、開けませんでした');
      try {
        return await openDocument(info, { password: pw });
      } catch (e) {
        if (e?.name !== 'PasswordException') throw e;
        error = 'パスワードが違います';
      }
    }
  }

  function open(key, path) {
    if (!isPdfPath(path)) { announce('比べられるのはPDFだけです', 'error'); return; }
    const name = fileName(path);
    const nameEl = (key === 'a' ? A : B).name;
    withBusy(`${name} を開いています…`, async () => {
      let info;
      try {
        info = await openPath(path);
      } catch (e) {
        throw new UserError(`${name}: ${e}`);
      }
      let pdf;
      try {
        pdf = await openPdf(info, name);
      } catch (e) {
        closeDocument(info.id).catch(() => {});
        throw e;
      }
      release(key);
      files[key] = { name, info, pdf };
      nameEl.textContent = `${name}（${pdf.numPages.toLocaleString()}ページ）`;
      nameEl.title = name;
      clearResult();
      sync();
    });
  }

  function release(key) {
    const f = files[key];
    if (!f) return;
    closePdf(f.pdf);
    closeDocument(f.info.id).catch(() => {});
    files[key] = null;
  }

  /* ---- 結果の絵は、見えたときに描く ---- */
  const drawn = new Set();
  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      const sec = en.target;
      if (en.isIntersecting) draw(sec);
      else if (drawn.has(sec)) {
        // 画面から遠くへ行った絵は捨てる（何千ページあってもメモリを使い切らない）
        sec.querySelector('canvas').width = 0;
        drawn.delete(sec);
      }
    }
  }, { rootMargin: '1200px 0px' });

  async function draw(sec) {
    if (drawn.has(sec)) return;
    drawn.add(sec);
    const mine = runId;
    const i = Number(sec.dataset.page);
    const canvas = sec.querySelector('canvas');
    try {
      const pa = await files.a.pdf.getPage(i + 1);
      const pb = await files.b.pdf.getPage(i + 1);
      if (mine !== runId || !drawn.has(sec)) return;
      await pixelDiff(pa, pb, canvas);
      pa.cleanup();
      pb.cleanup();
    } catch (e) {
      console.warn('違いの絵を描けませんでした', e);
      drawn.delete(sec);
    }
  }

  function clearResult() {
    runId += 1;
    io.disconnect();
    drawn.clear();
    for (const c of result.querySelectorAll('canvas')) c.width = 0;
    result.replaceChildren();
    summary.textContent = '';
  }

  /* ---- 比べる ---- */
  function compare() {
    clearResult();
    stop = false;
    cancel.hidden = false;
    cancel.disabled = false;
    withBusy('比べています…', async () => {
      const { a, b } = files;
      const total = Math.max(a.pdf.numPages, b.pdf.numPages);
      const changedPages = [];
      let done = 0;
      try {
        for (let i = 0; i < total; i += 1) {
          if (stop) break;
          announce(`比べています… ${(i + 1).toLocaleString()} / ${total.toLocaleString()} ページ`, 'busy', true);
          const head = h('h3', { class: 'cmp-page-title', text: `${i + 1}ページ` });
          if (i >= a.pdf.numPages || i >= b.pdf.numPages) {
            changedPages.push(i + 1);
            result.append(h('section', { class: 'cmp-page is-changed' }, head,
              h('p', { class: 'pv-hint', text: i < a.pdf.numPages ? '新しい方にはこのページがありません' : '新しい方で増えたページです' })));
            done += 1;
            continue;
          }
          const pa = await a.pdf.getPage(i + 1);
          const pb = await b.pdf.getPage(i + 1);
          const ta = norm((await pageText(pa)).text);
          const tb = norm((await pageText(pb)).text);
          const parts = ta === tb ? null : diffText(ta, tb);
          const ratio = await pixelDiff(pa, pb);
          pa.cleanup();
          pb.cleanup();
          done += 1;
          if (!parts && ratio <= PIXEL_RATIO) { await tick(); continue; }
          changedPages.push(i + 1);
          const textBox = parts
            ? h('div', { class: 'cmp-text' }, parts.map((p) => (p.kind === 'same' ? document.createTextNode(p.text) : h(p.kind === 'add' ? 'ins' : 'del', { text: p.text }))))
            : h('p', { class: 'pv-hint', text: ta ? '文字の違いはありません' : '文字がないページです（絵だけで比べています）' });
          const sec = h('section', { class: 'cmp-page is-changed', dataset: { page: String(i) } },
            head,
            h('div', { class: 'cmp-body' }, h('div', { class: 'cmp-visual' }, h('canvas', { class: 'cmp-canvas', width: 0, height: 0 })), textBox));
          result.append(sec);
          io.observe(sec);
          await tick();
        }
      } finally {
        cancel.hidden = true;
      }
      const partial = done < total ? `（途中でやめました。${done.toLocaleString()} ページまで比べました）` : '';
      const same = done - changedPages.length;
      summary.textContent = changedPages.length
        ? `違いがあるページ: ${changedPages.slice(0, LIST_PAGES).join('・')}${changedPages.length > LIST_PAGES ? ' ほか' : ''}（${total.toLocaleString()} ページ中 ${changedPages.length.toLocaleString()} ページ。違いのない ${same.toLocaleString()} ページは出していません）${partial}`
        : `${done.toLocaleString()} ページとも、違いは見つかりませんでした${partial}`;
      announce(done < total ? 'やめました' : '比べ終わりました');
    });
  }

  sync();
  return {
    /* 置かれたファイル。2つなら両方、1つなら空いている方（どちらも入っていれば新しい方）へ */
    drop(paths) {
      if (isBusy()) return;
      const pdfs = paths.filter(isPdfPath);
      if (!pdfs.length) { announce('比べられるのはPDFだけです', 'error'); return; }
      if (pdfs.length >= 2) { openBoth(pdfs[0], pdfs[1]); return; }
      open(!files.a ? 'a' : 'b', pdfs[0]);
    },
    hasFiles: () => Boolean(files.a || files.b),
  };

  // withBusy は重ねられないので、1つ目が開き終わってから2つ目を開く
  async function openBoth(p1, p2) {
    open('a', p1);
    while (isBusy()) await new Promise((r) => setTimeout(r, 50));
    open('b', p2);
  }
}
