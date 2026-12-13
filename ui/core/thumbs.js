/* ページのサムネイル。画面に近づいたものから順に、2枚ずつ描く。
   向きの変更は描き直さず CSS で回す(回すたびに PDF を描き直さないため)。 */
import { viewDoc } from './sources.js';

const MAX_SIDE = 220; // 描く大きさ(長い辺の px)
const RUNNING = 2;

const queue = [];
let running = 0;
const done = new WeakSet();
const listeners = new WeakMap();

const io = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    io.unobserve(entry.target);
    queue.push(entry.target);
  }
  pump();
}, { rootMargin: '600px 0px' });

// 回す前(PDF の /Rotate だけを入れた)向きの大きさ
export function baseSize(page) {
  const turned = page.rotate % 180 !== 0;
  return turned ? { w: page.h, h: page.w } : { w: page.w, h: page.h };
}

// サムネイル用の canvas を作る。白い紙の形を先に出し、中身はあとで描く
export function createThumb(doc, index, onDrawn) {
  const page = doc.pages[index];
  const { w, h } = baseSize(page);
  const k = MAX_SIDE / Math.max(w, h);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * k));
  canvas.height = Math.max(1, Math.round(h * k));
  canvas.className = 'page-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  canvas._job = { doc, index };
  if (onDrawn) listeners.set(canvas, onDrawn);
  io.observe(canvas);
  return canvas;
}

export const isDrawn = (canvas) => done.has(canvas);

async function pump() {
  while (running < RUNNING && queue.length) {
    const canvas = queue.shift();
    if (done.has(canvas)) continue;
    running += 1;
    drawUnlessGone(canvas).catch(() => canvas.classList.add('is-broken')).finally(() => {
      running -= 1;
      done.add(canvas);
      listeners.get(canvas)?.(canvas);
      pump();
    });
  }
}

// 文書が閉じられたら、描き終わるのを待たずに順番を空ける。
// 版が替わると古い版の読み出しは断られ、pdf.js の getPage は終わらないまま残るため
function drawUnlessGone(canvas) {
  const { signal } = (canvas._job.doc.gone ??= new AbortController());
  if (signal.aborted) return Promise.reject(new Error('閉じた文書です'));
  let stop;
  const gone = new Promise((_, reject) => {
    stop = () => reject(new Error('閉じた文書です'));
    signal.addEventListener('abort', stop, { once: true });
  });
  return Promise.race([draw(canvas), gone]).finally(() => signal.removeEventListener('abort', stop));
}

async function draw(canvas) {
  const { doc, index } = canvas._job;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (doc.kind === 'image') {
    ctx.drawImage(doc.bitmap, 0, 0, canvas.width, canvas.height);
    return;
  }
  if (doc.kind === 'blank') return;
  const pdf = await viewDoc(doc);
  const page = await pdf.getPage(index + 1);
  const vp1 = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: canvas.width / vp1.width });
  await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
  page.cleanup();
}

// 回したときの見た目の大きさ。枠(幅:高さ = 3:4)の中に収まるよう、cqw で canvas の大きさを決める
export function placeThumb(canvas, rot) {
  const turned = rot % 180 !== 0;
  const cw = canvas.width;
  const ch = canvas.height;
  const vw = turned ? ch : cw;
  const vh = turned ? cw : ch;
  const frame = 3 / 4;
  const aspect = vw / vh;
  // 見た目の箱(cqw)
  const boxW = aspect >= frame ? 100 : (100 / frame) * aspect;
  const boxH = aspect >= frame ? 100 / aspect : 100 / frame;
  const w = turned ? boxH : boxW;
  const h = turned ? boxW : boxH;
  canvas.style.width = `${w}cqw`;
  canvas.style.height = `${h}cqw`;
  canvas.style.transform = rot ? `rotate(${rot}deg)` : '';
}

// 一覧の小さな目印に、描いたサムネイルを写す
export function copyThumb(from, to, rot) {
  const ctx = to.getContext('2d');
  ctx.clearRect(0, 0, to.width, to.height);
  if (!from || !isDrawn(from)) return;
  const turned = rot % 180 !== 0;
  const vw = turned ? from.height : from.width;
  const vh = turned ? from.width : from.height;
  const k = Math.min(to.width / vw, to.height / vh);
  ctx.save();
  ctx.translate(to.width / 2, to.height / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(from, (-from.width * k) / 2, (-from.height * k) / 2, from.width * k, from.height * k);
  ctx.restore();
}
