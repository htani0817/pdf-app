/* サイドバーのページ一覧。見えているものだけ小さく描く。本文の描画より後回しにする。 */
import { renderPage } from '../core/pdfjs.js';

const WIDTH = 112;   // 一覧での幅（CSS px）
const PARALLEL = 2;

export class Thumbs {
  constructor({ list, onPick }) {
    this.list = list;
    this.onPick = onPick;
    this.doc = null;
    this.items = [];
    this.queue = [];
    this.running = 0;
    this.paused = true;
    this.io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const i = Number(e.target.dataset.i);
        this.io.unobserve(e.target);
        this.queue.push(i);
      }
      this.pump();
    }, { root: list, rootMargin: '400px 0px' });

    list.addEventListener('click', (e) => {
      const item = e.target.closest('.thumb-item');
      if (item) this.onPick?.(Number(item.dataset.i) + 1);
    });
  }

  /* 枠だけ先に並べる。ratio は最初のページの縦横比 */
  show(doc, ratio) {
    this.clear();
    this.doc = doc;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < doc.numPages; i++) {
      const b = document.createElement('button');
      b.className = 'thumb-item';
      b.dataset.i = String(i);
      b.setAttribute('aria-label', `${i + 1} ページへ`);
      const mini = document.createElement('div');
      mini.className = 'mini';
      mini.style.height = `${Math.round(WIDTH * ratio)}px`;
      const n = document.createElement('span');
      n.className = 'n';
      n.textContent = String(i + 1);
      b.append(mini, n);
      this.items.push(b);
      frag.append(b);
    }
    this.list.append(frag);
    for (const b of this.items) this.io.observe(b);
    this.mark(1);
  }

  clear() {
    this.io.disconnect();
    this.queue = [];
    this.items = [];
    this.list.replaceChildren();
    this.doc = null;
    this.paused = true;
  }

  /* 本文の最初のページが出てから描き始める */
  start() {
    this.paused = false;
    this.pump();
  }

  pump() {
    while (!this.paused && this.running < PARALLEL && this.queue.length) this.draw(this.queue.shift());
  }

  async draw(i) {
    const doc = this.doc;
    this.running++;
    try {
      const page = await doc.getPage(i + 1);
      if (doc !== this.doc) return;
      const vp = page.getViewport({ scale: 1 });
      const scale = (WIDTH * devicePixelRatio) / vp.width;
      const canvas = document.createElement('canvas');
      await renderPage(page, scale, canvas).promise;
      if (doc !== this.doc) return;
      const mini = this.items[i].firstChild;
      mini.style.height = `${Math.round((WIDTH * vp.height) / vp.width)}px`;
      mini.replaceChildren(canvas);
    } catch (e) {
      if (e?.name !== 'RenderingCancelledException') console.error(`${i + 1} ページの縮小図を描けませんでした`, e);
    } finally {
      this.running--;
      this.pump();
    }
  }

  /* 今のページに印を付け、一覧の見える場所に入れる */
  mark(n) {
    for (const b of this.list.querySelectorAll('[aria-current="true"]')) b.removeAttribute('aria-current');
    const b = this.items[n - 1];
    if (!b) return;
    b.setAttribute('aria-current', 'true');
    const r = b.getBoundingClientRect();
    const box = this.list.getBoundingClientRect();
    if (r.top < box.top || r.bottom > box.bottom) b.scrollIntoView({ block: 'nearest' });
  }
}
