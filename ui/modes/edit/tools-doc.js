/* 道具(仕上げ・守る・変換): 透かし・ヘッダーとフッター・しおり・文書の情報・添付ファイル・平坦化、
   パスワード・墨消し・非表示の情報の削除、圧縮・文字の読み取り(OCR)・書き出し。 */
import { h } from '../../core/dom.js';
import { title, note, btn, row, group, field, textIn, numIn, numOf, selectIn, check, seg, colorPick, parsePages, pagesIn, pickFiles, formatBytes } from './ui.js';
import { addWatermark, addHeaderFooter, readOutline, writeOutline, removeAttachment, flattenAnnotations, sanitize } from '../../core/lib/finish.js';
import { flattenForm } from '../../core/lib/forms.js';
import { embedImageBytes, saveLib } from '../../core/lib/pdfx.js';
import { encryptPdf } from '../../core/lib/crypt.js';
import { applyRedactions } from '../../core/lib/redact.js';
import { findAll, findPattern, rangeBoxes, PATTERNS } from '../../core/lib/text.js';
import { compressPdf } from '../../core/lib/compress.js';
import { ocrPages } from '../../core/lib/ocr.js';
import { pagesToImages, pdfToText, printPdf } from '../../core/lib/export.js';
import { makeZip } from '../../core/zip.js';
import { askConfirm } from '../../core/ui/dialogs.js';
import { PDFName } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const pagesSet = (input, count) => {
  if (!input.value.trim()) return null;
  return new Set(parsePages(input.value, count));
};

// ---------------- 透かし ----------------
const watermark = {
  id: 'watermark', group: '仕上げ', label: '透かし', icon: 'M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11Z',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const o = { kind: 'text', color: '#888888', position: 'center' };
    const text = textIn('社外秘', { placeholder: '透かしの文字' });
    const size = numIn(60, { min: 6, max: 300 });
    const angle = numIn(45, { min: -180, max: 180 });
    const opacity = numIn(25, { min: 5, max: 100 });
    const scale = numIn(50, { min: 5, max: 100 });
    const pages = pagesIn();
    const behind = check('文字の後ろに入れる', false);
    let image = null;
    const imgName = h('span', { class: 'hint' });
    const pickImg = btn('画像を選ぶ', async () => {
      const [f] = await pickFiles('image/png,image/jpeg');
      if (!f) return;
      image = { bytes: new Uint8Array(await f.arrayBuffer()), mime: f.type || (/\.png$/i.test(f.name) ? 'image/png' : 'image/jpeg') };
      imgName.textContent = f.name;
    }, 'btn-small');
    const textBox = group(field('文字', text), field('大きさ（pt）', size), field('色', colorPick(o.color, (c) => { o.color = c; })));
    const imageBox = group(row(pickImg, imgName), field('大きさ（ページの幅の %）', scale));
    imageBox.hidden = true;
    panel.append(
      title('透かし'),
      seg([['text', '文字'], ['image', '画像']], o.kind, (v) => { o.kind = v; textBox.hidden = v !== 'text'; imageBox.hidden = v !== 'image'; }, { label: '透かしの種類' }),
      textBox, imageBox,
      field('傾き（度）', angle),
      field('濃さ（%）', opacity),
      seg([['center', '真ん中に1つ'], ['tile', '敷き詰める']], o.position, (v) => { o.position = v; }, { label: '置き方' }),
      field('ページ', pages, '空なら全部。例: 1-3, 5'),
      behind,
      btn('透かしを入れる', () => ctx.busy('透かしを入れています…', async () => {
        if (o.kind === 'text' && !text.value.trim()) { ctx.announce('透かしの文字を入れてください', 'error'); return; }
        if (o.kind === 'image' && !image) { ctx.announce('画像を選んでください', 'error'); return; }
        const set = pagesSet(pages, ctx.pageCount());
        await ctx.commit();
        await ctx.state.apply(async (doc) => {
          await addWatermark(doc, {
            text: o.kind === 'text' ? text.value.trim() : '',
            image: o.kind === 'image' ? await embedImageBytes(doc, image.bytes, image.mime) : null,
            size: numOf(size, 60), color: o.color, opacity: numOf(opacity, 25) / 100, angle: numOf(angle, 45),
            position: o.position, scale: numOf(scale, 50), pages: set, behind: behind.input.checked,
          });
        });
        ctx.announce('透かしを入れました');
      }), 'btn-primary'),
    );
  },
};

// ---------------- ヘッダーとフッター ----------------
const headerfooter = {
  id: 'headerfooter', group: '仕上げ', label: 'ページ番号', icon: 'M4 4h16 M4 20h16 M9 12h6',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const slots = Object.fromEntries(['tl', 'tc', 'tr', 'bl', 'bc', 'br'].map((k) => [k, textIn('', { 'aria-label': k })]));
    slots.bc.value = '{n} / {N}';
    let color = '#000000';
    const size = numIn(10, { min: 4, max: 48 });
    const margin = numIn(10, { min: 0, max: 60 });
    const start = numIn(1, { min: -9999, max: 99999 });
    const prefix = textIn('', { placeholder: '例: ABC-' });
    const digits = numIn(6, { min: 1, max: 12 });
    const bStart = numIn(1, { min: 0, max: 1e9 });
    const pages = pagesIn();
    const preset = (map) => { for (const [k, el] of Object.entries(slots)) el.value = map[k] || ''; };
    panel.append(
      title('ヘッダーとフッター'),
      note('使える記号: {n} ページ番号 / {N} 総ページ数 / {date} 今日 / {file} ファイル名 / {bates} ベイツ番号'),
      row(btn('「1 / 10」', () => preset({ bc: '{n} / {N}' }), 'btn-small'), btn('「- 1 -」', () => preset({ bc: '- {n} -' }), 'btn-small'), btn('ベイツ番号', () => preset({ br: '{bates}' }), 'btn-small')),
      h('p', { class: 'f-label', text: '上（左・中・右）' }),
      h('div', { class: 'tp-grid3' }, slots.tl, slots.tc, slots.tr),
      h('p', { class: 'f-label', text: '下（左・中・右）' }),
      h('div', { class: 'tp-grid3' }, slots.bl, slots.bc, slots.br),
      field('文字の大きさ（pt）', size),
      field('色', colorPick(color, (c) => { color = c; })),
      field('ふちからの距離（mm）', margin),
      field('最初の番号', start),
      title('ベイツ番号'),
      field('前に付ける文字', prefix),
      h('div', { class: 'tp-grid2' }, field('桁数', digits), field('始まりの番号', bStart)),
      field('ページ', pages, '空なら全部'),
      btn('入れる', () => ctx.busy('番号を入れています…', async () => {
        const s = Object.fromEntries(Object.entries(slots).map(([k, el]) => [k, el.value]));
        if (!Object.values(s).some((v) => v.trim())) { ctx.announce('どこかに文字を入れてください', 'error'); return; }
        const set = pagesSet(pages, ctx.pageCount());
        await ctx.commit();
        await ctx.state.apply((doc) => addHeaderFooter(doc, {
          slots: s, size: numOf(size, 10), color, marginMm: numOf(margin, 10), start: numOf(start, 1),
          batesPrefix: prefix.value, batesDigits: numOf(digits, 6), batesStart: numOf(bStart, 1), fileName: ctx.state.name, pages: set,
        }));
        ctx.announce('ヘッダーとフッターを入れました');
      }), 'btn-primary'),
    );
  },
};

// ---------------- しおり ----------------
const outline = {
  id: 'outline', group: '仕上げ', label: 'しおり', icon: 'M6 3h12v18l-6-4-6 4Z',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    let rows = []; // { title, page, level }
    let dirty = false;
    const list = h('ol', { class: 'ol-edit', 'aria-label': 'しおりの一覧' });
    const flat = (tree, level = 0, out = []) => { for (const it of tree) { out.push({ title: it.title, page: it.page, level }); flat(it.items, level + 1, out); } return out; };
    const toTree = () => {
      const root = [];
      const stack = [{ level: -1, items: root }];
      for (const r of rows) {
        while (stack[stack.length - 1].level >= r.level) stack.pop();
        const node = { title: r.title || '(無題)', page: r.page, items: [] };
        stack[stack.length - 1].items.push(node);
        stack.push({ level: r.level, items: node.items });
      }
      return root;
    };
    const render = () => {
      list.replaceChildren(...rows.map((r, i) => {
        const t = textIn(r.title, { 'aria-label': `しおり${i + 1}の名前` });
        t.addEventListener('input', () => { r.title = t.value; dirty = true; });
        const p = numIn(r.page + 1, { min: 1, max: ctx.pageCount() });
        p.setAttribute('aria-label', `しおり${i + 1}のページ`);
        p.addEventListener('input', () => { r.page = Math.max(0, Math.min(ctx.pageCount() - 1, Math.round(numOf(p, 1)) - 1)); dirty = true; });
        const move = (fn) => () => { fn(); dirty = true; render(); };
        return h('li', { class: 'ol-row', style: `--lv:${r.level}` },
          t, p,
          h('div', { class: 'ol-tools' },
            btn('↑', move(() => { if (i > 0) [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; }), 'btn-icon'),
            btn('↓', move(() => { if (i < rows.length - 1) [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]]; }), 'btn-icon'),
            btn('←', move(() => { r.level = Math.max(0, r.level - 1); }), 'btn-icon'),
            btn('→', move(() => { const prev = rows[i - 1]; r.level = Math.min(prev ? prev.level + 1 : 0, r.level + 1); }), 'btn-icon'),
            btn('移動', () => ctx.viewer.scrollToPage(r.page, { smooth: true }), 'btn-icon'),
            btn('×', move(() => { rows.splice(i, 1); }), 'btn-icon')));
      }));
      for (const b of list.querySelectorAll('.btn-icon')) {
        b.setAttribute('aria-label', { '↑': '上へ', '↓': '下へ', '←': '階層を上げる', '→': '階層を下げる', '移動': 'そのページへ', '×': '消す' }[b.textContent]);
      }
    };
    const load = async () => {
      try { rows = flat(await readOutline(ctx.state.pdf)); } catch { rows = []; }
      dirty = false;
      render();
    };
    load();
    ctx.onDoc(() => { if (!dirty) load(); });
    panel.append(
      title('しおり'),
      note('しおりは、PDF を開いたときの目次です。今見ているページを足して、名前を付けてください。'),
      row(btn('今のページを足す', () => {
        const page = ctx.viewer.currentPage();
        const level = rows.length ? rows[rows.length - 1].level : 0;
        rows.push({ title: `${page + 1}ページ`, page, level });
        dirty = true;
        render();
        list.lastElementChild?.querySelector('input')?.select();
      }, 'btn-small')),
      list,
      row(btn('しおりを保存', () => ctx.busy('しおりを書き込んでいます…', async () => {
        await ctx.commit();
        await ctx.state.apply((doc) => writeOutline(doc, toTree()));
        dirty = false;
        ctx.announce(rows.length ? `しおりを ${rows.length} 件にしました` : 'しおりを消しました');
      }), 'btn-primary'), btn('元に戻す', () => load(), 'btn-small')),
    );
  },
};

// ---------------- 文書の情報 ----------------
const props = {
  id: 'props', group: '仕上げ', label: '文書の情報', icon: 'M12 8v.01 M11 12h1v5h1 M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const fields = { title: textIn(), author: textIn(), subject: textIn(), keywords: textIn('', { placeholder: ', で区切る' }), creator: textIn() };
    const layout = selectIn([['', '指定しない'], ['SinglePage', '1ページずつ'], ['OneColumn', '続けて縦に'], ['TwoColumnLeft', '見開き（左から）'], ['TwoPageRight', '見開き（表紙あり）']], '');
    const pmode = selectIn([['', '指定しない'], ['UseNone', 'ページだけ'], ['UseOutlines', 'しおりを開く'], ['UseThumbs', 'サムネイルを開く'], ['FullScreen', '全画面']], '');
    const info = h('dl', { class: 'info-list' });
    const load = async () => {
      const { info: meta } = await ctx.state.pdf.getMetadata().catch(() => ({ info: {} }));
      fields.title.value = meta.Title || '';
      fields.author.value = meta.Author || '';
      fields.subject.value = meta.Subject || '';
      fields.keywords.value = meta.Keywords || '';
      fields.creator.value = meta.Creator || '';
      const pdf = ctx.state.pdf;
      const page = await pdf.getPage(1);
      const [x0, y0, x1, y1] = page.view;
      const mm = (v) => Math.round((v * 25.4) / 72);
      const rows = [
        ['ページ数', String(pdf.numPages)],
        ['ファイルの大きさ', formatBytes(ctx.state.size)],
        ['1ページ目の大きさ', `${mm(x1 - x0)} × ${mm(y1 - y0)} mm`],
        ['PDF の版', meta.PDFFormatVersion || '—'],
        ['作ったアプリ', meta.Producer || '—'],
        ['作った日', meta.CreationDate ? fmtDate(meta.CreationDate) : '—'],
        ['変えた日', meta.ModDate ? fmtDate(meta.ModDate) : '—'],
      ];
      info.replaceChildren(...rows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]));
    };
    load();
    ctx.onDoc(load);
    panel.append(
      title('文書の情報'),
      field('タイトル', fields.title), field('作成者', fields.author), field('サブタイトル', fields.subject), field('キーワード', fields.keywords), field('作成アプリ', fields.creator),
      title('開いたときの見せ方'),
      field('ページの並べ方', layout), field('最初に開くもの', pmode),
      btn('保存', () => ctx.busy('書き込んでいます…', async () => {
        await ctx.commit();
        await ctx.state.apply((doc) => {
          doc.setTitle(fields.title.value, { showInWindowTitleBar: Boolean(fields.title.value) });
          doc.setAuthor(fields.author.value);
          doc.setSubject(fields.subject.value);
          doc.setKeywords(fields.keywords.value.split(/[,、]/).map((s) => s.trim()).filter(Boolean));
          doc.setCreator(fields.creator.value);
          doc.setModificationDate(new Date());
          // XMP の情報が残っていると、そちらを優先するアプリがあるので消す
          doc.catalog.delete(PDFName.of('Metadata'));
          if (layout.value) doc.catalog.set(PDFName.of('PageLayout'), PDFName.of(layout.value));
          if (pmode.value) doc.catalog.set(PDFName.of('PageMode'), PDFName.of(pmode.value));
        });
        ctx.announce('文書の情報を書き込みました');
      }), 'btn-primary'),
      title('このPDFについて'),
      info,
    );
  },
};

function fmtDate(s) {
  const m = /D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(s);
  if (!m) return s;
  return `${m[1]}/${m[2] || '01'}/${m[3] || '01'}${m[4] ? ` ${m[4]}:${m[5] || '00'}` : ''}`;
}

// ---------------- 添付ファイル ----------------
const attach = {
  id: 'attach', group: '仕上げ', label: '添付ファイル', icon: 'M21 12 12.5 20.5a5 5 0 0 1-7-7L14 5a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 8',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const list = h('ul', { class: 'att-list' });
    const load = async () => {
      const pdf = ctx.state.pdf;
      const all = (await pdf.getAttachments().catch(() => null)) || {};
      // pdf.js 6 は Map で返し、中身は別に取り出す(古い形は、中身つきの普通のオブジェクト)
      const items = all instanceof Map ? [...all.entries()] : Object.entries(all);
      const contentOf = async (key, a) => a.content || await pdf.getAttachmentContent(key).catch(() => null);
      if (!items.length) { list.replaceChildren(h('li', { class: 'hint', text: '添付ファイルはありません' })); return; }
      const rows = await Promise.all(items.map(async ([key, a]) => {
        const name = a.filename || key;
        const content = await contentOf(key, a);
        return h('li', { class: 'att-row' },
          h('span', { class: 'att-name', text: name, title: name }),
          h('span', { class: 'hint', text: content ? formatBytes(content.length) : '' }),
          btn('保存', () => { if (content) ctx.saveBytes(content, name); else ctx.announce('中身を読めませんでした', 'error'); }, 'btn-small'),
          btn('外す', () => ctx.busy('外しています…', async () => {
            await ctx.commit();
            const res = await ctx.state.apply((doc) => (removeAttachment(doc, key) || removeAttachment(doc, name) ? undefined : false));
            ctx.announce(res === false ? '外せませんでした（ページに貼った添付は「注釈」なので、平坦化か非表示の情報の削除で消せます）' : `${name} を外しました`, res === false ? 'error' : 'ok');
          }), 'btn-small btn-danger'));
      }));
      // 読んでいるあいだに文書が変わっていたら、古い一覧は出さない
      if (pdf === ctx.state.pdf) list.replaceChildren(...rows);
    };
    load();
    ctx.onDoc(load);
    panel.append(
      title('添付ファイル'),
      note('PDF の中に、別のファイルを入れておけます（元のデータ・表計算のファイルなど）。'),
      list,
      btn('ファイルを添付', async () => {
        const files = await pickFiles('*/*', true);
        if (!files.length) return;
        await ctx.busy('添付しています…', async () => {
          await ctx.commit();
          await ctx.state.apply(async (doc) => {
            for (const f of files) {
              await doc.attach(new Uint8Array(await f.arrayBuffer()), f.name, {
                mimeType: f.type || 'application/octet-stream', creationDate: new Date(f.lastModified || Date.now()), modificationDate: new Date(f.lastModified || Date.now()),
              });
            }
          });
          ctx.announce(`${files.length} 件を添付しました`);
        });
      }, 'btn-primary'),
    );
  },
};

// ---------------- 平坦化 ----------------
const flatten = {
  id: 'flatten', group: '仕上げ', label: '平坦化', icon: 'M3 12h18 M3 6h18 M3 18h18',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const form = check('フォームの欄', true);
    const annots = check('注釈（ハイライト・スタンプなど）', true);
    const links = check('リンクは残す', true);
    panel.append(
      title('平坦化'),
      note('入力欄や注釈を、ページの絵に焼き込みます。あとから書き換えられなくなり、どのアプリで開いても同じに見えます。'),
      form, annots, links,
      btn('平坦化する', () => ctx.busy('焼き込んでいます…', async () => {
        await ctx.commit();
        let nf = 0;
        let na = 0;
        await ctx.state.apply((doc) => {
          if (form.input.checked) nf = flattenForm(doc);
          if (annots.input.checked) na = flattenAnnotations(doc, { keepLinks: links.input.checked });
        });
        ctx.announce(`焼き込みました（フォームの欄 ${nf} 個${annots.input.checked ? `・注釈 ${na ?? 0} 個` : ''}）`);
      }), 'btn-primary'),
    );
  },
};

// ---------------- パスワード ----------------
const protect = {
  id: 'protect', group: '守る', label: 'パスワード', icon: 'M6 10V8a6 6 0 0 1 12 0v2 M5 10h14v11H5Z M12 14v3',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const user = h('input', { type: 'password', class: 'text-in', autocomplete: 'new-password' });
    const user2 = h('input', { type: 'password', class: 'text-in', autocomplete: 'new-password' });
    const owner = h('input', { type: 'password', class: 'text-in', autocomplete: 'new-password' });
    const perms = {
      print: check('印刷', true), copy: check('文字のコピー', true), modify: check('ページの編集', true),
      annotate: check('注釈', true), fill: check('フォームの入力', true), assemble: check('ページの整理', true),
    };
    const restrict = check('ほかの人ができることを制限する', false, (v) => { permBox.hidden = !v; });
    const permBox = group(field('制限を外すパスワード', owner, '空なら、だれにも分からない長い文字列を使います（制限は外せなくなります）。'), ...Object.values(perms));
    permBox.hidden = true;
    panel.append(
      title('パスワードで守る'),
      note('AES-256 で暗号にした PDF を、別のファイルとして保存します。編集中の文書はそのままです。'),
      field('開くときのパスワード', user, '空なら、だれでも開けます（制限だけ付けるとき）。'),
      field('もう一度', user2),
      restrict, permBox,
      btn('守ったPDFを保存', () => ctx.busy('暗号にしています…', async () => {
        if (user.value !== user2.value) { ctx.announce('パスワードが2回で違います', 'error'); return; }
        if (!user.value && !restrict.input.checked) { ctx.announce('パスワードを入れるか、制限を付けてください', 'error'); return; }
        await ctx.commit();
        const permissions = restrict.input.checked
          ? { print: perms.print.input.checked, highPrint: perms.print.input.checked, copy: perms.copy.input.checked, modify: perms.modify.input.checked, annotate: perms.annotate.input.checked, fill: perms.fill.input.checked, assemble: perms.assemble.input.checked }
          : {};
        const out = await encryptPdf(await ctx.state.readBytes(), { userPassword: user.value, ownerPassword: restrict.input.checked ? owner.value : user.value, permissions });
        await ctx.saveBytes(out, `${ctx.fileBase()}_保護.pdf`);
        user.value = ''; user2.value = ''; owner.value = '';
        ctx.announce('守ったPDFを保存しました（パスワードは忘れると開けません）');
      }), 'btn-primary'),
      note('パスワードはこの画面の中だけで使い、どこにも送りません。'),
    );
  },
};

// ---------------- 墨消し ----------------
const redact = {
  id: 'redact', group: '守る', label: '墨消し', icon: 'M4 6h16v4H4Z M4 14h10v4H4Z',
  build(panel, ctx) {
    let color = '#000000';
    ctx.setMode({ kind: 'box', cursor: 'crosshair', defaultSize: [120, 18], create: (page, b) => ctx.objects.add({ type: 'redact', page, box: b, color }) });
    const count = h('p', { class: 'hint' });
    const refresh = () => {
      const n = ctx.objects.list.filter((o) => o.type === 'redact').length;
      count.textContent = n ? `墨消しの印: ${n} か所` : 'まだ印はありません';
      runBtn.disabled = !n;
    };
    const query = textIn('', { placeholder: '消したい言葉' });
    const markRanges = async (find) => {
      let n = 0;
      for (const p of ctx.viewer.pages) {
        const data = await ctx.viewer.textOf(p.index);
        for (const r of find(data)) {
          for (const b of rangeBoxes(data, r.start, r.end)) {
            ctx.objects.add({ type: 'redact', page: p.index, box: { x: b.x - 1, y: b.y - 1, w: b.w + 2, h: b.h + 2 }, color });
            n += 1;
          }
        }
      }
      ctx.objects.select(null);
      return n;
    };
    const pats = Object.entries(PATTERNS).map(([k, p]) => [k, check(p.label, false)]);
    const clean = check('非表示の情報（作成者・添付など）も消す', true);
    const runBtn = btn('墨消しを実行', async () => {
      const marks = new Map();
      for (const o of ctx.objects.list.filter((x) => x.type === 'redact')) {
        if (!marks.has(o.page)) marks.set(o.page, []);
        marks.get(o.page).push(o.box);
      }
      const ok = await askConfirm('墨消しを実行しますか', `${marks.size} ページを画像に描き直して、印の所を塗りつぶします。そのページの文字は選べなくなり、元に戻すボタン以外では元に戻せません。保存したファイルからは消えた中身を取り出せません。`, { ok: '墨消しする', danger: true });
      if (!ok) return;
      await ctx.busy('墨消ししています…', async () => {
        await ctx.commit();
        await ctx.state.apply(async (doc) => {
          await applyRedactions(doc, ctx.state.pdf, marks, { color, onProgress: (i, n) => ctx.announce(`墨消ししています… ${i} / ${n} ページ`, 'busy', true) });
          if (clean.input.checked) sanitize(doc, { comments: false });
        });
        ctx.objects.clear((o) => o.type === 'redact');
        ctx.announce(`${marks.size} ページの墨消しが終わりました`);
      });
    }, 'btn-primary btn-danger');
    ctx.onChange(refresh);
    refresh();
    panel.append(
      title('墨消し'),
      note('消したい所をドラッグで囲むか、言葉や決まった形で探して印を付けます。'),
      field('塗る色', colorPick(color, (c) => { color = c; }, { palette: ['#000000', '#ffffff', '#d8232a'] })),
      field('言葉で探す', query),
      btn('見つかった所に印', () => ctx.busy('探しています…', async () => {
        const q = query.value.trim();
        if (!q) return;
        const n = await markRanges((data) => findAll(data, q));
        ctx.announce(n ? `${n} か所に印を付けました` : '見つかりませんでした', n ? 'ok' : 'error');
      }), 'btn-small'),
      title('決まった形で探す'),
      ...pats.map(([, c]) => c),
      btn('この形に印', () => ctx.busy('探しています…', async () => {
        const picked = pats.filter(([, c]) => c.input.checked).map(([k]) => PATTERNS[k].re);
        if (!picked.length) { ctx.announce('探す形を選んでください', 'error'); return; }
        const n = await markRanges((data) => picked.flatMap((re) => findPattern(data, new RegExp(re.source, re.flags))));
        ctx.announce(n ? `${n} か所に印を付けました` : '見つかりませんでした', n ? 'ok' : 'error');
      }), 'btn-small'),
      count,
      clean,
      runBtn,
      btn('印を全部消す', () => ctx.objects.clear((o) => o.type === 'redact'), 'btn-small'),
      note('黒い四角を重ねるだけではなく、印のあるページの中身ごと描き直すので、下の文字は残りません。'),
    );
    return () => ctx.objects.clear((o) => o.type === 'redact');
  },
};

// ---------------- 非表示の情報の削除 ----------------
const sanitizeTool = {
  id: 'sanitize', group: '守る', label: '非表示の情報', icon: 'M3 6h18 M8 6V4h8v2 M6 6l1 14h10l1-14',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const o = {
      metadata: check('文書の情報（作成者・タイトルなど）', true),
      javascript: check('JavaScript（開いたときに動くもの）', true),
      attachments: check('添付ファイル', true),
      comments: check('注釈（ハイライト・メモなど）', false),
      thumbnails: check('埋め込まれたサムネイル', true),
      privateData: check('アプリの作業用データ', true),
    };
    panel.append(
      title('非表示の情報の削除'),
      note('人に渡す前に、画面には出ないけれどファイルに残っている情報を消します。'),
      ...Object.values(o),
      btn('消す', () => ctx.busy('消しています…', async () => {
        await ctx.commit();
        let done = [];
        await ctx.state.apply((doc) => { done = sanitize(doc, Object.fromEntries(Object.entries(o).map(([k, c]) => [k, c.input.checked]))); });
        ctx.announce(done.length ? `${done.join('・')}を消しました` : '消すものを選んでください');
      }), 'btn-primary'),
    );
  },
};

// ---------------- 圧縮 ----------------
const compress = {
  id: 'compress', group: '変換', label: '圧縮', icon: 'M8 3v6H2 M16 3v6h6 M8 21v-6H2 M16 21v-6h6',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    let level = 'medium';
    const size = h('p', { class: 'hint' });
    const show = () => { size.textContent = `今の大きさ: ${formatBytes(ctx.state.size)}`; };
    show();
    ctx.onDoc(show);
    panel.append(
      title('圧縮'),
      note('写真などの画像を小さくし、使っていないデータを消して、ファイルを軽くします。文字や図形はそのままです。'),
      seg([['low', '少し（きれい）'], ['medium', 'ふつう'], ['high', 'たくさん（荒い）']], level, (v) => { level = v; }, { label: '圧縮の強さ' }),
      size,
      btn('圧縮する', () => ctx.busy('圧縮しています…', async () => {
        await ctx.commit();
        const before = ctx.state.size;
        let images = 0;
        const res = await ctx.state.apply(async (doc) => {
          ({ images } = await compressPdf(doc, { level, onProgress: (i, n) => ctx.announce(`画像を小さくしています… ${i} / ${n}`, 'busy', true) }));
          const out = await saveLib(doc);
          return out.length < before ? { bytes: out } : false;
        });
        if (res === false) ctx.announce('これ以上小さくなりませんでした（元のままにしました）');
        else ctx.announce(`${formatBytes(before)} → ${formatBytes(ctx.state.size)}（画像 ${images} 枚を小さくしました）`);
      }), 'btn-primary'),
    );
  },
};

// ---------------- 文字の読み取り(OCR) ----------------
const ocr = {
  id: 'ocr', group: '変換', label: '文字の読み取り', icon: 'M4 7V4h3 M17 4h3v3 M20 17v3h-3 M7 20H4v-3 M8 12h8',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const pages = pagesIn();
    const skip = check('もう文字があるページは飛ばす', true);
    const bar = h('progress', { class: 'progress', max: 1, value: 0, hidden: true });
    panel.append(
      title('文字の読み取り（OCR）'),
      note('スキャンした PDF の絵から文字を読み取り、見えない文字として重ねます。選んでコピーや検索ができるようになります（日本語と英語）。'),
      field('ページ', pages, '空なら全部'),
      skip,
      bar,
      btn('読み取る', () => ctx.busy('文字を読み取っています…', async () => {
        const list = parsePages(pages.value, ctx.pageCount());
        await ctx.commit();
        bar.hidden = false;
        let res = null;
        await ctx.state.apply(async (doc) => {
          res = await ocrPages(doc, ctx.state.pdf, list, {
            skipWithText: skip.input.checked,
            onProgress: ({ page, pages: n, step, ratio }) => {
              bar.value = (page - 1 + (ratio || 0)) / n;
              ctx.announce(`${step}… ${page} / ${n} ページ`, 'busy', true);
            },
          });
          return res.done ? undefined : false;
        });
        bar.hidden = true;
        if (!res?.done) ctx.announce(res?.skipped ? 'どのページにも、もう文字がありました' : '文字は見つかりませんでした');
        else ctx.announce(`${res.done} ページから ${res.lines} 行を読み取りました${res.skipped ? `（${res.skipped} ページは飛ばしました）` : ''}`);
      }), 'btn-primary'),
      note('読み取りはこのブラウザの中で行います。初めて使うときは、読み取りのデータ（約 15MB）を読み込みます。'),
    );
  },
};

// ---------------- 書き出し ----------------
const exportTool = {
  id: 'export', group: '変換', label: '書き出し', icon: 'M12 3v12 M7 10l5 5 5-5 M4 21h16',
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    let format = 'png';
    let dpi = 150;
    const pages = pagesIn();
    panel.append(
      title('画像にする'),
      seg([['png', 'PNG'], ['jpeg', 'JPEG']], format, (v) => { format = v; }, { label: '画像の形式' }),
      seg([['72', '72dpi'], ['150', '150dpi'], ['300', '300dpi']], String(dpi), (v) => { dpi = Number(v); }, { label: '解像度' }),
      field('ページ', pages, '空なら全部。2枚以上は ZIP にまとめます'),
      btn('画像で保存', () => ctx.busy('画像にしています…', async () => {
        const list = parsePages(pages.value, ctx.pageCount());
        await ctx.commit();
        const files = await pagesToImages(ctx.state.pdf, list, { format, dpi, base: ctx.fileBase(), onProgress: (i, n) => ctx.announce(`画像にしています… ${i} / ${n}`, 'busy', true) });
        if (files.length === 1) await ctx.saveBytes(files[0].data, files[0].name);
        else await ctx.saveBytes(makeZip(files), `${ctx.fileBase()}_画像.zip`);
        ctx.announce(`${files.length} 枚の画像を保存しました`);
      }), 'btn-primary'),
      title('文字だけ取り出す'),
      btn('テキストで保存', () => ctx.busy('文字を取り出しています…', async () => {
        await ctx.commit();
        const text = await pdfToText(ctx.state.pdf);
        await ctx.saveBytes(new Blob([`\ufeff${text}`]), `${ctx.fileBase()}.txt`);
        ctx.announce('テキストを保存しました');
      }), 'btn-small'),
      title('印刷'),
      btn('印刷する', () => ctx.busy('印刷の準備をしています…', async () => {
        await ctx.commit();
        await printPdf(ctx.state.pdf, ctx.printArea, { onProgress: (i, n) => ctx.announce(`印刷の準備… ${i} / ${n}`, 'busy', true) });
        ctx.announce('印刷の画面を開きました');
      }), 'btn-small'),
      title('ほかの画面へ送る'),
      row(btn('分割へ', () => ctx.sendTo('split'), 'btn-small'), btn('結合へ', () => ctx.sendTo('merge'), 'btn-small')),
    );
  },
};

export const DOC_TOOLS = [watermark, headerfooter, outline, props, attach, flatten, protect, redact, sanitizeTool, compress, ocr, exportTool];
