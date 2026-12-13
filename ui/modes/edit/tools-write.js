/* 道具(見る・書き込む): 閲覧・測定・注釈・テキストと画像・入力と署名・フォーム作成。 */
import { h, svg } from '../../core/dom.js';
import { title, note, btn, row, group, field, textIn, numIn, numOf, selectIn, check, seg, colorPick, pickFiles, dataUrlOf, getAuthor, setAuthor } from './ui.js';
import { box as boxStyle } from './viewer.js';
import { readOutline } from '../../core/lib/finish.js';
import { widgetsOf } from '../../core/lib/forms.js';
import { makeSignature, makeMark } from '../../core/ui/sign-pad.js';
import { askText } from '../../core/ui/dialogs.js';

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
};

// ---------------- 閲覧と検索 ----------------
const view = {
  id: 'view', group: '見る', label: '閲覧', icon: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const list = h('ul', { class: 'ol-list', 'aria-label': 'しおり' });
    const empty = note('このPDFにはしおり（目次）がありません。');
    const render = async () => {
      let tree = [];
      try { tree = await readOutline(ctx.state.pdf); } catch { tree = []; }
      const rows = [];
      const walk = (items, level) => items.forEach((it) => {
        rows.push(h('li', {}, h('button', {
          type: 'button', class: 'ol-link', style: `padding-left:${8 + level * 14}px`, text: it.title,
          onClick: () => ctx.viewer.scrollToPage(it.page, { smooth: true }),
        })));
        walk(it.items, level + 1);
      });
      walk(tree, 0);
      list.replaceChildren(...rows);
      empty.hidden = rows.length > 0;
    };
    render();
    ctx.onDoc(render);
    panel.append(
      title('閲覧と検索'),
      note('文字はそのまま選んでコピーできます。文書の中の文字は、上の検索の欄で探せます（Ctrl+F）。'),
      title('しおり'), list, empty,
    );
  },
};

// ---------------- 測定 ----------------
const measure = {
  id: 'measure', group: '見る', label: '測定', icon: 'M3 17 17 3l4 4L7 21Z M7 13l2 2 M10 10l2 2 M13 7l2 2',
  build(panel, ctx) {
    let kind = 'distance';
    let ratio = 1;
    let unit = 'mm';
    const results = h('ul', { class: 'ms-list' });
    const marks = [];
    const unitK = { mm: 25.4 / 72, cm: 2.54 / 72, m: 0.0254 / 72, in: 1 / 72, pt: 1 };
    const fmt = (pt, power = 1) => {
      const v = pt * Math.pow(unitK[unit] * ratio, power);
      return `${v.toFixed(v < 10 ? 2 : 1)} ${unit}${power === 2 ? '²' : ''}`;
    };
    const label = (page, at, text) => {
      const el = h('span', { class: 'ms-label', text, style: `left:calc(var(--z) * ${at.x}px);top:calc(var(--z) * ${at.y}px)` });
      page.over.append(el);
      return el;
    };
    const addResult = (text, els) => {
      const item = { els };
      marks.push(item);
      results.prepend(h('li', { text }));
    };
    let poly = null;
    const finishPoly = () => {
      if (!poly || poly.pts.length < 3) return;
      const { pts, page, g } = poly;
      let area = 0;
      let per = 0;
      for (let i = 0; i < pts.length; i += 1) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        area += a.x * b.y - b.x * a.y;
        per += Math.hypot(b.x - a.x, b.y - a.y);
      }
      g.setAttribute('d', `${pts.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' ')} Z`);
      const c = pts.reduce((s, p) => ({ x: s.x + p.x / pts.length, y: s.y + p.y / pts.length }), { x: 0, y: 0 });
      const text = `面積 ${fmt(Math.abs(area) / 2, 2)}（周り ${fmt(per)}）`;
      addResult(`p${page.index + 1}: ${text}`, [g, label(page, c, text)]);
      poly = null;
    };
    const setMode = () => ctx.setMode({
      kind: 'custom', cursor: 'crosshair',
      down(index, start, e, pg) {
        const page = ctx.viewer.pages[index];
        if (kind === 'distance') {
          const g = svg('path', { class: 'ms-line' });
          page.shapes.append(g);
          let end = start;
          const move = (ev) => {
            end = ctx.viewer.pointIn(pg, ev.clientX, ev.clientY);
            g.setAttribute('d', `M${start.x} ${start.y} L${end.x} ${end.y}`);
          };
          const up = () => {
            removeEventListener('pointermove', move);
            removeEventListener('pointerup', up);
            const d = Math.hypot(end.x - start.x, end.y - start.y);
            if (d < 2) { g.remove(); return; }
            const text = fmt(d);
            addResult(`p${index + 1}: 距離 ${text}`, [g, label(page, { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 }, text)]);
          };
          addEventListener('pointermove', move);
          addEventListener('pointerup', up);
        } else {
          if (poly && poly.page.index !== index) finishPoly();
          if (!poly) {
            const g = svg('path', { class: 'ms-line ms-area' });
            page.shapes.append(g);
            poly = { page, g, pts: [] };
          }
          const first = poly.pts[0];
          if (first && poly.pts.length >= 3 && Math.hypot(first.x - start.x, first.y - start.y) * ctx.viewer.zoom < 10) { finishPoly(); return; }
          poly.pts.push(start);
          poly.g.setAttribute('d', poly.pts.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' '));
        }
      },
    });
    setMode();
    const ratioIn = numIn(1, { min: 0.0001, max: 1e6, step: 'any' });
    ratioIn.addEventListener('input', () => { ratio = numOf(ratioIn, 1) || 1; });
    const unitSel = selectIn([['mm', 'mm'], ['cm', 'cm'], ['m', 'm'], ['in', 'インチ'], ['pt', 'ポイント']], unit);
    unitSel.addEventListener('change', () => { unit = unitSel.value; });
    panel.append(
      title('測定'),
      seg([['distance', '距離'], ['area', '面積']], kind, (v) => { finishPoly(); kind = v; }, { label: '測るもの' }),
      note('距離: 始まりから終わりまでドラッグ。面積: 角を順にクリックし、最初の点をもう一度クリックで閉じます。'),
      row(h('span', { class: 'f-label', text: '縮尺 1 :' }), ratioIn, unitSel),
      note('縮尺は図面の倍率です（実物の大きさ = 紙の上の長さ × この数）。'),
      results,
      btn('測った線を消す', () => {
        for (const m of marks) for (const el of m.els) el.remove();
        marks.length = 0;
        poly?.g.remove();
        poly = null;
        results.replaceChildren();
      }, 'btn-small'),
    );
    return () => {
      for (const m of marks) for (const el of m.els) el.remove();
      poly?.g.remove();
    };
  },
};

// ---------------- 注釈 ----------------
const STAMPS = ['承認', '確認済', '至急', '社外秘', '下書き', '却下', '済', '要確認'];
const annotate = {
  id: 'annotate', group: '書き込む', label: '注釈', icon: 'M4 20h4L19 9l-4-4L4 16Z M13 7l4 4',
  build(panel, ctx) {
    const opts = { tool: 'highlight', color: '#ffd400', width: 2, opacity: 1, fill: false, stamp: '承認', stampSub: true };
    const defaults = { highlight: '#ffd400', underline: '#1f6feb', strike: '#d8232a', note: '#ffd400', freetext: '#000000', ink: '#d8232a', rect: '#d8232a', ellipse: '#d8232a', line: '#d8232a', arrow: '#d8232a', stamp: '#d8232a' };
    const author = textIn(getAuthor(), { placeholder: '名前（注釈に残る）', autocomplete: 'name' });
    author.addEventListener('input', () => setAuthor(author.value.trim()));
    const opBox = h('div', { class: 'tp-group' });
    const colors = colorPick(opts.color, (c) => { opts.color = c; apply(); });
    const widthIn = numIn(2, { min: 0.5, max: 20, step: 0.5 });
    widthIn.addEventListener('input', () => { opts.width = numOf(widthIn, 2); apply(); });
    const opIn = h('input', { type: 'range', min: 10, max: 100, value: 100, class: 'range', 'aria-label': '濃さ' });
    opIn.addEventListener('input', () => { opts.opacity = Number(opIn.value) / 100; });
    const fillChk = check('中を塗る（薄く）', false, (v) => { opts.fill = v; });
    const stampSel = selectIn([...STAMPS.map((s) => [s, s]), ['__custom', '自由に入れる…']], opts.stamp);
    const stampSub = check('日付と名前を入れる', true, (v) => { opts.stampSub = v; });

    const tools = [
      ['highlight', 'ハイライト'], ['underline', '下線'], ['strike', '取り消し線'], ['note', '付箋'], ['freetext', 'コメント枠'],
      ['ink', 'ペン'], ['rect', '四角'], ['ellipse', '丸'], ['line', '線'], ['arrow', '矢印'], ['stamp', 'スタンプ'],
    ];
    const pick = seg(tools, opts.tool, (v) => { opts.tool = v; colors.querySelector(`[title="${defaults[v]}"]`)?.click(); apply(); }, { label: '注釈の種類', wrap: true });
    const help = note('');

    function apply() {
      const t = opts.tool;
      const add = (o) => ctx.objects.add({ color: opts.color, opacity: opts.opacity, ...o });
      const showWidth = ['ink', 'rect', 'ellipse', 'line', 'arrow'].includes(t);
      opBox.replaceChildren(
        field('色', colors),
        showWidth ? field('線の太さ（pt）', widthIn) : null,
        t === 'ink' ? field('濃さ', opIn) : null,
        t === 'rect' || t === 'ellipse' ? fillChk : null,
        t === 'stamp' ? field('スタンプ', stampSel) : null,
        t === 'stamp' ? stampSub : null,
      );
      if (['highlight', 'underline', 'strike'].includes(t)) {
        help.textContent = '文字をドラッグで選ぶと、そこに付きます。';
        ctx.setMode({
          kind: 'textsel',
          onSelect: (page, rects, text) => add({ type: t, page, rects, text, opacity: t === 'highlight' ? 1 : opts.opacity }),
        });
      } else if (t === 'note') {
        help.textContent = '付箋を貼る場所をクリック。ダブルクリックで書き直せます。';
        ctx.setMode({
          kind: 'point', cursor: 'copy',
          create: async (page, p) => {
            const text = await askText('付箋のメモ', { multiline: true });
            if (text === null) return;
            add({ type: 'note', page, box: { x: p.x, y: p.y, w: 22, h: 22 }, text });
          },
          edit: async (o) => {
            const text = await askText('付箋のメモ', { multiline: true, value: o.text });
            if (text !== null) ctx.objects.update(o.id, { text });
          },
        });
      } else if (t === 'freetext') {
        help.textContent = 'ドラッグで枠を作り、文字を入れます。';
        ctx.setMode({
          kind: 'box', defaultSize: [180, 44], cursor: 'crosshair',
          create: (page, b) => { const o = add({ type: 'freetext', page, box: b, text: '', size: 12, border: opts.color, fill: '#ffffff', color: '#000000' }); focusText(o); },
        });
      } else if (t === 'ink') {
        help.textContent = 'ページの上をなぞって書きます。';
        ctx.setMode({ kind: 'ink', color: opts.color, width: opts.width, cursor: 'crosshair', create: (page, { points }) => add({ type: 'ink', page, strokes: [points], width: opts.width }) });
      } else if (t === 'rect' || t === 'ellipse') {
        help.textContent = 'ドラッグで描きます。';
        ctx.setMode({ kind: 'box', defaultSize: [120, 80], cursor: 'crosshair', create: (page, b) => add({ type: t, page, box: b, width: opts.width, fill: opts.fill ? lighten(opts.color) : null }) });
      } else if (t === 'line' || t === 'arrow') {
        help.textContent = '始まりから終わりまでドラッグします。';
        ctx.setMode({ kind: 'line', color: opts.color, width: opts.width, cursor: 'crosshair', create: (page, { a, b }) => add({ type: t, page, a, b, width: opts.width }) });
      } else if (t === 'stamp') {
        help.textContent = 'スタンプを押す場所をクリック（ドラッグで大きさを決めることもできます）。';
        ctx.setMode({
          kind: 'box', defaultSize: [140, 52], cursor: 'copy',
          create: async (page, b) => {
            let label = stampSel.value;
            if (label === '__custom') {
              label = await askText('スタンプの文字', { placeholder: '例: 受領' });
              if (!label) return;
            }
            const sub = opts.stampSub ? [today(), getAuthor()].filter(Boolean).join(' ') : '';
            add({ type: 'stamp', page, box: b, label, sub });
          },
        });
      }
    }
    apply();
    panel.append(title('注釈'), pick, help, opBox, field('名前', author, '注釈の書いた人として残ります。'),
      note('注釈は PDF の本物の注釈として入るので、ほかのアプリでも見たり消したりできます。'));
  },
};

function lighten(hex) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (v) => Math.round(v + (255 - v) * 0.75).toString(16).padStart(2, '0');
  return `#${mix((n >> 16) & 255)}${mix((n >> 8) & 255)}${mix(n & 255)}`;
}

// 大きさはそのままで、ページからはみ出さない位置にずらす
function inPage(b, geom) {
  const w = Math.min(b.w, geom.w);
  const hh = Math.min(b.h, geom.h);
  return { x: Math.max(0, Math.min(b.x, geom.w - w)), y: Math.max(0, Math.min(b.y, geom.h - hh)), w, h: hh };
}

function focusText(o) {
  requestAnimationFrame(() => document.querySelector(`[data-id="${o.id}"] textarea`)?.focus());
}

// ---------------- テキストと画像 ----------------
const edit = {
  id: 'edit', group: '書き込む', label: 'テキストと画像', icon: 'M5 5h14 M12 5v14 M9 19h6',
  build(panel, ctx) {
    const opts = { tool: 'text', size: 14, color: '#000000', bg: '#ffffff', link: 'url' };
    const sizeIn = numIn(14, { min: 4, max: 144, step: 1 });
    sizeIn.addEventListener('input', () => { opts.size = numOf(sizeIn, 14); });
    const colors = colorPick(opts.color, (c) => { opts.color = c; });
    const bgColors = colorPick(opts.bg, (c) => { opts.bg = c; }, { label: '塗る色' });
    const urlIn = textIn('', { placeholder: 'https://', inputmode: 'url' });
    const pageNo = numIn(1, { min: 1, max: 99999 });
    const linkKind = seg([['url', 'Webページ'], ['page', 'このPDFのページ']], 'url', (v) => { opts.link = v; apply(); }, { label: 'リンク先' });
    const opBox = group();
    const help = note('');
    let image = null;
    const imgBtn = btn('画像を選ぶ', async () => {
      const [file] = await pickFiles('image/png,image/jpeg,image/webp');
      if (!file) return;
      try {
        const bitmap = await createImageBitmap(file);
        const aspect = bitmap.width / bitmap.height;
        bitmap.close();
        image = { src: await dataUrlOf(file), bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type || 'image/png', aspect, name: file.name };
        imgName.textContent = file.name;
        apply();
      } catch { ctx.announce('画像を読めませんでした', 'error'); }
    }, 'btn-small');
    const imgName = h('span', { class: 'hint' });

    function apply() {
      const t = opts.tool;
      opBox.replaceChildren(
        t === 'text' || t === 'fix' ? field('文字の大きさ（pt）', sizeIn) : null,
        t === 'text' || t === 'fix' ? field('文字の色', colors) : null,
        t === 'whiteout' ? field('塗る色', bgColors) : null,
        t === 'image' ? row(imgBtn, imgName) : null,
        t === 'link' ? linkKind : null,
        t === 'link' && opts.link === 'url' ? field('URL', urlIn) : null,
        t === 'link' && opts.link === 'page' ? field('ページ', pageNo) : null,
      );
      if (t === 'text') {
        help.textContent = 'ドラッグかクリックで、文字の枠を置きます。';
        ctx.setMode({
          kind: 'box', cursor: 'text', defaultSize: [220, opts.size * 1.25 + 6],
          create: (page, b) => focusText(ctx.objects.add({ type: 'text', page, box: b, text: '', size: opts.size, color: opts.color })),
        });
      } else if (t === 'fix') {
        help.textContent = '直したい文字をクリックすると、その行を書き換えられます（元の文字は背景の色で隠して、上に書きます）。';
        ctx.setMode({
          kind: 'textclick',
          onSpan: (page, b, text) => {
            const p = ctx.viewer.pages[page];
            const { bg, fg } = sampleColors(p.canvas, p.geom, b);
            const size = Math.max(4, Math.round(b.h * 0.92 * 2) / 2);
            const o = ctx.objects.add({ type: 'edittext', page, box: { x: b.x - 1, y: b.y - 1, w: b.w + 8, h: b.h + 3 }, text, size, color: fg, bg });
            focusText(o);
          },
        });
      } else if (t === 'image') {
        help.textContent = image ? '画像を置く場所をクリック（角をドラッグで大きさを変えられます）。' : 'まず画像を選んでください。';
        ctx.setMode(image ? {
          kind: 'point', cursor: 'copy',
          create: (page, p) => {
            const { geom } = ctx.viewer.pages[page];
            const w = Math.min(200, geom.w * 0.5);
            ctx.objects.add({ type: 'image', page, box: inPage({ x: p.x, y: p.y, w, h: w / image.aspect }, geom), ...image });
          },
        } : { kind: 'none' });
      } else if (t === 'whiteout') {
        help.textContent = 'ドラッグした所を塗って隠します（下の文字は消えません。消すときは「墨消し」を使ってください）。';
        ctx.setMode({ kind: 'box', cursor: 'crosshair', defaultSize: [120, 24], create: (page, b) => ctx.objects.add({ type: 'whiteout', page, box: b, color: opts.bg }) });
      } else if (t === 'link') {
        help.textContent = 'リンクにする所をドラッグで囲みます。';
        ctx.setMode({
          kind: 'box', cursor: 'crosshair', defaultSize: [120, 20],
          create: (page, b) => {
            if (opts.link === 'url') {
              const url = urlIn.value.trim();
              if (!/^(https?:|mailto:)/i.test(url)) { ctx.announce('https:// か mailto: で始まる URL を入れてください', 'error'); return; }
              ctx.objects.add({ type: 'link', page, box: b, url });
            } else {
              const n = Math.round(numOf(pageNo, 1));
              if (n < 1 || n > ctx.pageCount()) { ctx.announce(`ページは 1〜${ctx.pageCount()} で入れてください`, 'error'); return; }
              ctx.objects.add({ type: 'link', page, box: b, pageIndex: n - 1 });
            }
          },
        });
      }
    }
    const pick = seg([['text', '文字を足す'], ['fix', '文字を直す'], ['image', '画像'], ['whiteout', '塗って隠す'], ['link', 'リンク']], opts.tool, (v) => { opts.tool = v; apply(); }, { label: '編集の種類', wrap: true });
    apply();
    panel.append(title('テキストと画像'), pick, help, opBox,
      note('日本語の文字は Noto Sans JP で書き込みます（使った字だけを PDF に入れます）。'));
  },
};

// 文字の後ろの色と、文字の色を、描いた絵から拾う
function sampleColors(canvas, geom, b) {
  const k = canvas.width / geom.w;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const x = Math.max(0, Math.floor(b.x * k));
  const y = Math.max(0, Math.floor(b.y * k));
  const w = Math.max(1, Math.min(canvas.width - x, Math.ceil(b.w * k)));
  const hh = Math.max(1, Math.min(canvas.height - y, Math.ceil(b.h * k)));
  const hex = (r, gg, bb) => `#${[r, gg, bb].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  try {
    const d = g.getImageData(x, y, w, hh).data;
    // いちばん多い色を後ろの色、それからいちばん遠い色を文字の色とする
    const counts = new Map();
    for (let i = 0; i < d.length; i += 16) {
      const key = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let bgKey = 0;
    let best = -1;
    for (const [key, n] of counts) if (n > best) { best = n; bgKey = key; }
    const bg = [((bgKey >> 10) & 31) * 8 + 4, ((bgKey >> 5) & 31) * 8 + 4, (bgKey & 31) * 8 + 4];
    let fg = [0, 0, 0];
    let far = -1;
    for (let i = 0; i < d.length; i += 4) {
      const dist = Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]);
      if (dist > far) { far = dist; fg = [d[i], d[i + 1], d[i + 2]]; }
    }
    return { bg: hex(...bg.map((v) => Math.min(255, v))), fg: hex(...fg) };
  } catch {
    return { bg: '#ffffff', fg: '#000000' };
  }
}

// ---------------- 入力と署名 ----------------
const signatures = [];
const fill = {
  id: 'fill', group: '書き込む', label: '入力と署名', icon: 'M3 17c3-1 4-6 6-6s1 5 3 5 3-3 4-3 2 2 5 2 M4 21h16',
  build(panel, ctx) {
    const formBox = group();
    const sigList = h('div', { class: 'sig-list' });
    const help = note('');
    let placing = null;
    const inputs = [];

    // フォームの欄の上に入力欄を重ねる
    async function showForm() {
      for (const el of inputs) el.remove();
      inputs.length = 0;
      let total = 0;
      for (const p of ctx.viewer.pages) {
        const page = await ctx.state.pdf.getPage(p.index + 1);
        const ws = widgetsOf(await page.getAnnotations({ intent: 'display' }));
        for (const w of ws) {
          total += 1;
          const b = p.geom.rectToDisplay(w.rect);
          const style = `${boxStyle(b)};font-size:calc(var(--z) * ${Math.max(6, Math.min(b.h * 0.62, 13))}px)`;
          const pending = ctx.formValues.get(w.name);
          let el;
          if (w.kind === 'text' || w.kind === 'multiline') {
            el = h(w.kind === 'multiline' ? 'textarea' : 'input', { class: 'fx', style, 'aria-label': w.name, title: w.name, ...(w.kind === 'text' ? { type: w.password ? 'password' : 'text' } : {}) });
            if (w.maxLen) el.maxLength = w.maxLen;
            el.value = pending ?? (typeof w.value === 'string' ? w.value : '');
            el.addEventListener('input', () => { ctx.formValues.set(w.name, el.value); ctx.changed(); });
          } else if (w.kind === 'checkbox') {
            el = h('input', { type: 'checkbox', class: 'fx fx-check', style, 'aria-label': w.name, title: w.name });
            el.checked = pending ?? (w.value && w.value !== 'Off');
            el.addEventListener('change', () => { ctx.formValues.set(w.name, el.checked); ctx.changed(); });
          } else if (w.kind === 'radio') {
            el = h('input', { type: 'radio', class: 'fx fx-check', name: `fx-${w.name}`, value: w.exportValue, style, 'aria-label': `${w.name} ${w.exportValue}` });
            el.checked = pending !== undefined ? pending === w.exportValue : w.value === w.exportValue;
            el.addEventListener('change', () => { if (el.checked) { ctx.formValues.set(w.name, w.exportValue); ctx.changed(); } });
          } else {
            el = h('select', { class: 'fx', style, 'aria-label': w.name, title: w.name }, h('option', { value: '', text: '' }), w.options.map((o) => h('option', { value: o.value, text: o.label })));
            el.value = pending ?? (Array.isArray(w.value) ? w.value[0] : w.value) ?? '';
            el.addEventListener('change', () => { ctx.formValues.set(w.name, el.value); ctx.changed(); });
          }
          if (w.readOnly) el.disabled = true;
          p.over.append(el);
          inputs.push(el);
        }
      }
      formBox.replaceChildren(
        title('フォームに入力'),
        note(total ? `入力欄が ${total} 個あります。ページの上の欄に、そのまま入力してください。日本語も入ります。` : 'このPDFには入力欄がありません。好きな所に文字を書くときは、下の「文字」を使ってください。'),
      );
    }
    showForm();
    ctx.onDoc(showForm);

    function renderSigs() {
      sigList.replaceChildren(...signatures.map((s, i) => h('button', {
        type: 'button', class: `sig-chip${placing === s ? ' is-on' : ''}`, 'aria-label': `署名${i + 1}を置く`,
        onClick: () => place(s, 'sign'),
      }, h('img', { src: s.src, alt: '' }))));
    }
    function place(item, type, width = 140) {
      placing = item;
      renderSigs();
      help.textContent = '置く場所をクリックしてください。';
      ctx.setMode({
        kind: 'point', cursor: 'copy',
        create: (page, p) => {
          const { geom } = ctx.viewer.pages[page];
          const w = Math.min(width, geom.w * 0.6);
          const hh = w / item.aspect;
          ctx.objects.add({ type, page, box: inPage({ x: p.x - w / 2, y: p.y - hh / 2, w, h: hh }, geom), ...item });
        },
      });
    }
    const marks = [['check', '✓'], ['cross', '×'], ['dot', '●'], ['circle', '○']].map(([k, label]) => btn(label, () => place(makeMark(k), 'mark', 14), 'btn-small mark-btn'));
    const textBtn = btn('文字', () => {
      placing = null; renderSigs();
      help.textContent = '文字を書く場所をクリックしてください。';
      ctx.setMode({ kind: 'box', cursor: 'text', defaultSize: [200, 20], create: (page, b) => focusText(ctx.objects.add({ type: 'text', page, box: b, text: '', size: 12, color: '#000000' })) });
    }, 'btn-small');
    const dateBtn = btn('日付', () => {
      placing = null; renderSigs();
      help.textContent = '日付を入れる場所をクリックしてください。';
      ctx.setMode({ kind: 'box', cursor: 'text', defaultSize: [90, 18], create: (page, b) => ctx.objects.add({ type: 'text', page, box: b, text: today(), size: 11, color: '#000000' }) });
    }, 'btn-small');

    ctx.setMode({ kind: 'none' });
    renderSigs();
    panel.append(
      formBox,
      title('署名'),
      row(btn('署名を作る', async () => {
        const sig = await makeSignature();
        if (!sig) return;
        signatures.push(sig);
        place(sig, 'sign');
      }, 'btn-small')),
      sigList,
      title('記入'),
      row(textBtn, dateBtn, ...marks),
      help,
      note('ここでの署名は、手書きの署名を画像として貼るものです（電子証明書による署名ではありません）。'),
    );
    return () => { for (const el of inputs) el.remove(); };
  },
};

// ---------------- フォーム作成 ----------------
const formcreate = {
  id: 'formcreate', group: '書き込む', label: 'フォーム作成', icon: 'M4 5h16v4H4Z M4 13h10v6H4Z M17 15l2 2 3-4',
  build(panel, ctx) {
    let kind = 'text';
    const name = textIn('', { placeholder: '自動で付けます' });
    const options = textIn('', { placeholder: '例: はい, いいえ' });
    const optField = field('選択肢（, で区切る）', options);
    const sizes = { text: [160, 22], multiline: [220, 64], checkbox: [14, 14], radio: [14, 14], dropdown: [140, 22], list: [140, 60] };
    const help = note('');
    const apply = () => {
      optField.hidden = !['dropdown', 'list', 'radio'].includes(kind);
      help.textContent = kind === 'radio'
        ? '同じ名前のラジオは1つのグループになります。選択肢に書いた順に、クリックした所へ1つずつ置きます。'
        : '欄を置く所をドラッグ（クリックで決まった大きさ）。';
      let radioAt = 0;
      ctx.setMode({
        kind: 'box', cursor: 'crosshair', defaultSize: sizes[kind],
        create: (page, b) => {
          const opts = options.value.split(/[,、]/).map((s) => s.trim()).filter(Boolean);
          const base = name.value.trim() || { text: '文字', multiline: '文字', checkbox: 'チェック', radio: 'ラジオ', dropdown: 'リスト', list: 'リスト' }[kind];
          if (kind === 'radio') {
            const value = opts[radioAt] || `選択肢${radioAt + 1}`;
            radioAt += 1;
            ctx.objects.add({ type: 'field', page, box: b, kind, name: base, options: [value], color: '#ff3d9a' });
            return;
          }
          const used = new Set(ctx.objects.list.filter((o) => o.type === 'field').map((o) => o.name));
          let n = base;
          let i = 2;
          while (used.has(n)) { n = `${base}${i}`; i += 1; }
          ctx.objects.add({ type: 'field', page, box: b, kind, name: n, options: opts, color: '#ff3d9a' });
        },
      });
    };
    const pick = seg([['text', '1行'], ['multiline', '複数行'], ['checkbox', 'チェック'], ['radio', 'ラジオ'], ['dropdown', 'プルダウン'], ['list', '一覧']], kind, (v) => { kind = v; apply(); }, { label: '欄の種類', wrap: true });
    apply();
    panel.append(title('フォーム作成'), pick, field('名前', name, '同じ名前の欄は、同じ内容になります。'), optField, help,
      note('作った欄は、ほかのPDFアプリでも入力できます。'));
  },
};

export const WRITE_TOOLS = [view, measure, annotate, edit, fill, formcreate];
