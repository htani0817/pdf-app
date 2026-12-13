/* 道具(ページ): ページの整理(並べ替え・削除・複製・回転・挿入)と切り抜き。 */
import { h } from '../../core/dom.js';
import { title, note, btn, row, field, numIn, numOf, seg } from './ui.js';
import { createPageGrid } from '../../core/page-grid.js';
import { createMergeState } from '../../core/merge-state.js';
import { registerRust, getSource, forgetSources } from '../../core/sources.js';
import { openForPages, openBlankForPages } from '../../core/rust-open.js';
import { withTask } from '../../core/ui/progress.js';
import { pageSizes, organizePages, pickOpenMany } from '../../bridge/ipc.js';
import { geomOfLibPage } from '../../core/lib/finish.js';
import { MM } from '../../core/lib/geom.js';
import { PDFName } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

// ---------------- ページの整理 ----------------
const organize = {
  id: 'organize', group: 'ページ', label: 'ページの整理', icon: 'M4 4h7v7H4Z M13 4h7v7h-7Z M4 13h7v7H4Z M13 13h7v7h-7Z',
  wide: true,
  build(panel, ctx) {
    ctx.setMode({ kind: 'none' });
    const area = ctx.showOrganize(true);
    const list = h('ol', { class: 'page-grid', 'aria-label': 'ページの並び' });
    const count = h('p', { class: 'hint' });
    area.replaceChildren(list);
    let mainId = null;
    let owned = [];
    const grid = createPageGrid(list, {
      mode: 'merge',
      onMove: (key, gap) => st.movePage(key, gap),
      onRotate: (key) => st.rotate([key], 90),
      onRemove: (key) => st.remove([key]),
      onDuplicate: (key) => st.duplicate(key),
    });
    const st = createMergeState(() => {
      grid.render(st.items.map((i) => ({ ...i, label: i.src === mainId ? `p${i.page + 1}` : getSource(i.src).name })));
      count.textContent = `${st.items.length} ページ`;
      undoBtn.disabled = !st.canUndo;
      redoBtn.disabled = !st.canRedo;
      applyBtn.disabled = !st.canUndo;
    });

    // 組み替える文書は丸ごと読まない。Rust にページの大きさだけ聞き、描くときも範囲で読む（段 4）
    async function reload() {
      forgetSources(owned);
      owned = [];
      const info = ctx.state.info;
      const { id, count: n } = registerRust(info, await pageSizes(info.id), ctx.state.name, { owned: false });
      mainId = id;
      owned.push(id);
      grid.forget(new Set());
      st.reset(Array.from({ length: n }, (_, page) => ({ src: id, page })));
    }

    const undoBtn = btn('元に戻す', () => st.undo(), 'btn-small');
    const redoBtn = btn('やり直す', () => st.redo(), 'btn-small');
    // 並べ直しは Rust が新しい版にする（ページの中身は読み直さない。足したファイル・白紙・画像も Rust の文書）
    const applyBtn = btn('この並びにする', async () => {
      const items = st.items;
      if (!items.length) { ctx.announce('ページが1枚もなくなります', 'error'); return; }
      const done = await withTask('ページを並べ直しています…', async (task) => {
        await ctx.commit();
        const info = ctx.state.info;
        const pages = items.map((it) => (it.src === mainId
          ? { doc: null, page: it.page, rot: it.rot || 0 }
          : { doc: getSource(it.src).doc.info.id, page: it.page, rot: it.rot || 0 }));
        await ctx.state.applyInfo(await organizePages(info.id, info.gen, pages, task));
        return true;
      });
      if (done) ctx.announce(`${items.length} ページに並べ直しました`);
    }, 'btn-primary');

    const addFile = btn('ファイルのページを足す', async () => {
      const paths = await pickOpenMany();
      if (!paths?.length) return;
      await ctx.busy('読み込んでいます…', async () => {
        const add = [];
        for (const p of paths) {
          const { id, count: n } = await openForPages(p, { allowImages: true });
          owned.push(id);
          for (let page = 0; page < n; page += 1) add.push({ src: id, page });
        }
        st.addPages(add);
        ctx.announce(`${add.length} ページを最後に足しました（ドラッグで動かせます）`);
      });
    }, 'btn-small');
    const addBlank = btn('白紙を足す', () => ctx.busy('白紙を作っています…', async () => {
      const g = ctx.viewer.pages[ctx.viewer.currentPage()]?.geom;
      const { id } = await openBlankForPages(g?.w || 595.28, g?.h || 841.89);
      owned.push(id);
      st.addPages([{ src: id, page: 0 }]);
    }), 'btn-small');
    const rotAll = btn('すべて右へ90°', () => st.rotate(st.items.map((i) => i.key), 90), 'btn-small');

    reload().catch((err) => ctx.announce(err.message, 'error'));
    ctx.onDoc(() => reload().catch((err) => ctx.announce(err.message, 'error')));

    panel.append(
      title('ページの整理'),
      note('ドラッグで並べ替え、ボタンで回転・複製・削除ができます。「この並びにする」を押すまで、文書は変わりません。'),
      count,
      row(addFile, addBlank),
      row(rotAll),
      row(undoBtn, redoBtn),
      applyBtn,
      note('しおり・フォーム・添付ファイルはそのまま残ります（消したページを指すしおりは、行き先だけ外れます）。'),
    );
    return () => { forgetSources(owned); ctx.showOrganize(false); };
  },
};

// ---------------- 切り抜き ----------------
const crop = {
  id: 'crop', group: 'ページ', label: '切り抜き', icon: 'M6 2v16h16 M2 6h16v16',
  build(panel, ctx) {
    let scope = 'this';
    const help = note('残したい範囲をドラッグで囲んでください。角で大きさを変えられます。');
    ctx.setMode({
      kind: 'box', cursor: 'crosshair', defaultSize: [200, 200],
      create: (page, b) => {
        ctx.objects.clear((o) => o.type === 'crop');
        ctx.objects.add({ type: 'crop', page, box: b, color: '#ff3d9a' });
      },
    });
    const margins = ['上', '下', '左', '右'].map(() => numIn(0, { min: 0, max: 500, step: 1 }));

    const setCrop = (doc, pick, only = ctx.viewer.currentPage()) => {
      const pages = doc.getPages();
      const targets = scope === 'all' ? pages.map((_, i) => i) : [only];
      for (const i of targets) {
        const p = pages[i];
        const g = geomOfLibPage(p);
        const b = pick(g, i);
        if (!b || b.w < 10 || b.h < 10) continue;
        const [x0, y0, x1, y1] = g.rectToPdf(b);
        p.setCropBox(x0, y0, x1 - x0, y1 - y0);
      }
    };

    const byBox = btn('囲んだ範囲で切り抜く', () => ctx.busy('切り抜いています…', async () => {
      const o = ctx.objects.list.find((x) => x.type === 'crop');
      if (!o) { ctx.announce('先に、残したい範囲を囲んでください', 'error'); return; }
      const src = ctx.viewer.pages[o.page].geom;
      await ctx.commit();
      await ctx.state.apply((doc) => setCrop(doc, (g) => {
        // ほかのページには、同じ割合の範囲を使う
        const kx = g.w / src.w;
        const ky = g.h / src.h;
        return { x: o.box.x * kx, y: o.box.y * ky, w: o.box.w * kx, h: o.box.h * ky };
      }, o.page));
      ctx.objects.clear((x) => x.type === 'crop');
      ctx.announce('切り抜きました（見える範囲を変えただけで、外側の中身は残っています）');
    }), 'btn-primary');

    const byMargin = btn('余白を切る', () => ctx.busy('切り抜いています…', async () => {
      const [t, b, l, r] = margins.map((m) => numOf(m, 0) * MM);
      if (!(t || b || l || r)) { ctx.announce('切る幅を入れてください', 'error'); return; }
      await ctx.commit();
      await ctx.state.apply((doc) => setCrop(doc, (g) => ({ x: l, y: t, w: g.w - l - r, h: g.h - t - b })));
      ctx.announce('余白を切りました');
    }), 'btn-small');

    const reset = btn('切り抜きを戻す', () => ctx.busy('戻しています…', async () => {
      await ctx.commit();
      await ctx.state.apply((doc) => {
        const pages = doc.getPages();
        const targets = scope === 'all' ? pages : [pages[ctx.viewer.currentPage()]];
        for (const p of targets) { p.node.delete(PDFName.of('CropBox')); p.node.delete(PDFName.of('TrimBox')); p.node.delete(PDFName.of('ArtBox')); }
      });
      ctx.announce('切り抜く前の大きさに戻しました');
    }), 'btn-small');

    panel.append(
      title('切り抜き'),
      seg([['this', '今のページ'], ['all', 'すべてのページ']], scope, (v) => { scope = v; }, { label: '切り抜くページ' }),
      help,
      byBox,
      title('余白で切る（mm）'),
      h('div', { class: 'tp-grid4' }, margins.map((m, i) => field(['上', '下', '左', '右'][i], m))),
      byMargin,
      reset,
    );
    return () => ctx.objects.clear((o) => o.type === 'crop');
  },
};

export const PAGE_TOOLS = [organize, crop];
