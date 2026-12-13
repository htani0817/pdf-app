/* 編集中の文書（アプリ版）。Web 版の editor/state.js と同じ形で、中身の持ち方だけ違う。
   - バイト列は画面に持たない。版は Rust が作業フォルダに持ち、表示は pdf.js が要る範囲だけ読む
   - 書き込むときだけ丸ごと読み（read_range を分けて）、pdf-lib で変えて新しい版にする（大きければ分けて送る）
   - 元に戻す・やり直すは Rust の版を動かし、開き直すだけ */
import { openPath, openBytes, readAll, writeVersion, undoVersion, redoVersion, closeDocument, saveDocument, devLog } from '../../bridge/ipc.js';
import { openDocument, closePdf } from '../../core/pdfjs.js';
import { loadLib, saveLib } from '../../core/lib/pdfx.js';
import { unlockPdf } from '../../core/sources.js';

const isEncrypted = (err) => err?.constructor?.name === 'EncryptedPDFError' || /encrypt/i.test(String(err?.message));

export function createEditorState(onChange) {
  let info = null;   // Rust の DocInfo { id, name, path, size, gen, canUndo, canRedo }
  let name = '';
  let pdf = null;
  let version = 0;

  // 版が替わった info で開き直す。新しく開けてから古いものを閉じる
  async function show(next, password) {
    const doc = await openDocument(next, { password });
    const old = pdf;
    pdf = doc;
    info = next;
    version += 1;
    closePdf(old);
  }

  // 開けたあと: 前の文書を閉じて、画面に知らせる
  async function finish(next) {
    const prev = state._prevId;
    if (prev !== undefined && prev !== next.id) closeDocument(prev).catch(() => {});
    state._prevId = next.id;
    name = next.name;
    await onChange('load');
  }

  const state = {
    get isOpen() { return Boolean(info); },
    get info() { return info; },
    get name() { return name; },
    set name(v) { name = v; },
    get size() { return info?.size ?? 0; },
    get path() { return info?.path || ''; },
    get pdf() { return pdf; },
    get version() { return version; },
    get canUndo() { return Boolean(info?.canUndo); },
    get canRedo() { return Boolean(info?.canRedo); },

    // 今の版を丸ごと読む（書き込み・暗号化・ページの整理など、全体が要るときだけ）
    readBytes: () => readAll(info),

    // 開く。src は { path } か { bytes, name }。開けなかったら Rust 側の文書も閉じて投げ直す
    // パスワードの付いた PDF は、パスワードを聞いて暗号を外したものを開く（保存先は選び直し）
    async load(src) {
      let next = src.path ? await openPath(src.path) : await openBytes(src.bytes, src.name);
      try {
        await show(next);
      } catch (e) {
        if (e?.name !== 'PasswordException') {
          closeDocument(next.id).catch(() => {});
          throw e;
        }
        const locked = next;
        try {
          const plain = await unlockPdf(await readAll(locked), locked.name);
          next = await openBytes(plain, locked.name, { secret: true });
        } finally {
          closeDocument(locked.id).catch(() => {});
        }
        try {
          await show(next);
        } catch (e2) {
          closeDocument(next.id).catch(() => {});
          throw e2;
        }
      }
      await finish(next);
    },

    // 前回の作業から戻した文書（recovery_restore の info）を開く
    async restore(next) {
      try {
        await show(next);
      } catch (e) {
        closeDocument(next.id).catch(() => {});
        throw e;
      }
      await finish(next);
    },

    // pdf-lib で開いて fn で変え、保存したものを新しい版にする。fn が { bytes } を返したら、それを新しい版にする
    async apply(fn) {
      // 時間を測って dev_log に出す（R2: 大きなファイルで書き込みがどこで重いかを見る。release では何も出ない）
      const t = [performance.now()];
      const mark = () => t.push(performance.now());
      let bytes = await readAll(info);
      mark();
      let doc;
      try {
        doc = await loadLib(bytes);
      } catch (e) {
        // 編集の制限が付いた PDF。権限パスワードを聞いて暗号を外してから書く
        if (!isEncrypted(e)) throw e;
        bytes = await unlockPdf(bytes, name);
        doc = await loadLib(bytes);
      }
      mark();
      const res = await fn(doc);
      if (res === false) return res;
      mark();
      const out = res?.bytes || await saveLib(doc);
      mark();
      await state.replace(out);
      mark();
      const d = t.slice(1).map((v, i) => Math.round(v - t[i]));
      devLog(`書き込み ${Math.round(bytes.length / 1024)} KB → ${Math.round(out.length / 1024)} KB: 読む ${d[0]} / 開く ${d[1]} / 変える ${d[2]} / 保存 ${d[3]} / 版にして開き直す ${d[4]} ms`);
      return res;
    },

    // Rust が作った新しい版（組み替えなど）に替える
    async applyInfo(next) {
      await show(next);
      await onChange('edit');
    },

    async replace(bytes) {
      await show(await writeVersion(info.id, bytes));
      await onChange('edit');
    },

    async undo() {
      if (!state.canUndo) return;
      await show(await undoVersion(info.id));
      await onChange('undo');
    },
    async redo() {
      if (!state.canRedo) return;
      await show(await redoVersion(info.id));
      await onChange('redo');
    },

    // 保存。path が無ければ開いた場所に上書きする。保存先が替わると名前とパスも替わる
    async save(path) {
      const next = await saveDocument(info.id, path);
      info = { ...info, ...next };
      name = next.name;
      return next;
    },

    async close() {
      closePdf(pdf);
      if (info) closeDocument(info.id).catch(() => {});
      pdf = null;
      info = null;
      name = '';
      state._prevId = undefined;
      await onChange('close');
    },
  };
  return state;
}
