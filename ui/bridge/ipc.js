/* Rust 側とのやりとりはここに集める。画面のほかの場所から __TAURI__ を直接さわらない。 */
const T = window.__TAURI__;

export const invoke = (cmd, args, options) => T.core.invoke(cmd, args, options);
export const listen = (name, fn) => T.event.listen(name, (e) => fn(e.payload));
export const win = () => T.window.getCurrentWindow();

/* Rust が一度に返す量の上限（files.rs の MAX_CHUNK と同じ） */
const MAX_CHUNK = 8 * 1024 * 1024;

export const pickOpen = () => invoke('pick_open');
export const openPath = (path) => invoke('open_path', { path });
export const closeDocument = (id) => invoke('close_document', { id });
export const startupFiles = () => invoke('startup_files');
export const chromeInfo = () => invoke('chrome_info');
export const snapOverlay = () => invoke('snap_overlay');
export const dragWindow = () => invoke('drag_window').catch(() => {});
export const devLog = (msg) => invoke('dev_log', { msg }).catch(() => {});

/* 版の操作。どれも新しい DocInfo（id・name・path・size・gen・canUndo・canRedo）を返す */
export const undoVersion = (id) => invoke('undo_version', { id });
export const redoVersion = (id) => invoke('redo_version', { id });
/* path を省くと元のファイルへ上書き。返すのは保存したあとの DocInfo（名前・パスが替わる） */
export const saveDocument = (id, path) => invoke('save_document', { id, path: path ?? null });
/* 保存ダイアログ。やめたら null */
export const pickSave = (name) => invoke('pick_save', { name });

/* バイト列は JSON にせず、そのまま送る（大きな PDF でも配列に直さない） */
const raw = (bytes) => (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));

/* 手元のバイト列を文書として開く（画像から作った PDF・白紙など）。
   secret はパスワードを外した文書（作業フォルダに残さず、復旧の対象にしない） */
export const openBytes = (bytes, name, { secret = false } = {}) =>
  invoke('open_bytes', raw(bytes), {
    headers: { 'x-name': encodeURIComponent(name || '無題.pdf'), ...(secret ? { 'x-secret': '1' } : {}) },
  });

/* 書くときに一度に送る量。IPC は送る量の何倍ものメモリを使うので、大きな版は分けて送る（R2） */
const PART = 16 * 1024 * 1024;

/* 編集した結果を新しい版として書く */
export async function writeVersion(id, bytes) {
  bytes = raw(bytes);
  if (bytes.length <= PART) return invoke('write_version', bytes, { headers: { 'x-doc-id': String(id) } });
  for (let o = 0; o < bytes.length; o += PART) {
    await invoke('write_part', bytes.slice(o, o + PART), { headers: { 'x-doc-id': String(id), 'x-offset': String(o) } });
  }
  return invoke('commit_parts', { id, size: bytes.length });
}

/* 文書とは別のバイト列（画像・テキスト・ZIP など）を保存する。やめたら null */
export const saveBytes = (bytes, name) =>
  invoke('save_bytes', raw(bytes), { headers: { 'x-name': encodeURIComponent(name || 'file') } });

/* 今の版を丸ごと読む（pdf-lib で書き込むとき）。doc は DocInfo。
   一度に読むと IPC でメモリが膨らむので、read_range で分けて読んでつなぐ（R2） */
export async function readAll(doc) {
  const out = new Uint8Array(doc.size);
  let done = 0;
  while (done < doc.size) {
    const part = new Uint8Array(await invoke('read_range', { id: doc.id, gen: doc.gen, start: done, len: Math.min(MAX_CHUNK, doc.size - done) }));
    if (part.length === 0) break;
    out.set(part, done);
    done += part.length;
  }
  if (done !== doc.size) throw new Error('文書を最後まで読めませんでした');
  return out;
}
/* 開いていないファイルを読む（画像・別の PDF を差し込むとき。200MB まで） */
export const readFile = async (path) => new Uint8Array(await invoke('read_file', { path }));

/* 開いた文書の start から len バイトを読む。大きな頼みは分けて読み、つないで返す。
   gen は版の番号。版が替わったあとの古い頼みは Rust が断る */
/* 読んだ量の合計（開く速さを測るときに使う） */
export const readStats = { bytes: 0, calls: 0 };

export async function readRange(id, gen, start, len) {
  readStats.bytes += len;
  readStats.calls++;
  if (len <= MAX_CHUNK) return new Uint8Array(await invoke('read_range', { id, gen, start, len }));
  const out = new Uint8Array(len);
  let done = 0;
  while (done < len) {
    const part = new Uint8Array(await invoke('read_range', { id, gen, start: start + done, len: Math.min(MAX_CHUNK, len - done) }));
    if (part.length === 0) break;
    out.set(part, done);
    done += part.length;
  }
  return done === len ? out : out.subarray(0, done);
}

/* ===== ページの組み替え・分割・結合（段 4。pages.rs）===== */
/* いくつかのファイルを選ぶ。返すのはパスの並び（やめたら空） */
export const pickOpenMany = () => invoke('pick_open_many');
/* 開いた文書のページの大きさ [{w, h, rotate}] */
export const pageSizes = (id) => invoke('page_sizes', { id });
/* 並べ替え・回転・外す・足すを、新しい版にする。pages は [{doc?, page, rot}]。返すのは新しい DocInfo */
export const organizePages = (id, gen, pages, task) => invoke('organize_pages', { id, gen, pages, task });
/* 並べたページ [{doc, page, rot}] を 1 つの PDF にして保存する。返すのは保存したパス（やめたら null） */
export const mergeSave = (items, name, task) => invoke('merge_save', { items, name, task });
/* 組 [{name, items}] を保存する。how は file・zip・folder */
export const splitSave = (groups, how, zipName, task) => invoke('split_save', { groups, how, zipName: zipName ?? null, task });
export const cancelTask = (task) => invoke('cancel_task', { task });
/* 進み具合 {task, done, total} */
export const onProgress = (fn) => listen('pages-progress', fn);

/* ===== Office → PDF（段 6。convert.rs）===== */
/* 変換に使えるもの {libreOffice: soffice の場所か null, office: Microsoft 365 のアプリが入っているか,
   officeApps: 入っているアプリの名前, convertible: PDF にできる拡張子} */
export const officeStatus = () => invoke('office_status');
/* 受け付けたパスの Office のファイルを PDF にして、新しい文書として開く。返すのは DocInfo。
   進み具合は pages-progress（done は経った秒数、total は止めるまでの秒数）、cancelTask(task) で止まる */
export const convertToPdf = (path, task) => invoke('convert_to_pdf', { path, task });

/* ===== 強制終了からの復旧（段 5。recovery.rs）===== */
/* 前回の起動が残した、戻せる作業 [{key, name, path, time, size, pending, dirty}] */
export const recoveryList = () => invoke('recovery_list');
/* 1 つ戻す。返すのは {info: DocInfo, pending: 置いたものの JSON か null, dirty} */
export const recoveryRestore = (key) => invoke('recovery_restore', { key });
/* 捨てる */
export const recoveryDiscard = (keys) => invoke('recovery_discard', { keys });
/* まだ書き込んでいない置いたものを控える。count が 0 なら控えを消す */
export const recoveryPending = (id, json, count) =>
  invoke('recovery_pending', new TextEncoder().encode(json), { headers: { 'x-doc-id': String(id), 'x-count': String(count) } });
