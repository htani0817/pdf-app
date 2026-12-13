//! 開いた文書の受け付けと読み出し・書き込み。
//! 受け付けるパスは、ダイアログ・ドロップ・コマンドラインで受け取ったものだけにする。
//! 中身は画面へ丸ごと渡さず、pdf.js が要る範囲だけを read_range で読む（1GB の PDF でもメモリに載せない）。
//! 書き込むとき（pdf-lib）だけ全体を渡し、できた版は作業フォルダに置く（設計 D5）。
//! 大きな版は IPC で一度に運ぶとメモリが何倍にも膨らむ（R2: 1GB で 16GB を超えて落ちた）ので、
//! 読むのは read_range を、書くのは write_part → commit_parts を、どちらも分けて呼ぶ。
//! 元に戻すの控えは、元のファイルと作業フォルダの版を合わせて 20 回分。
//! 版が替わるたびに、文書のフォルダへ manifest.json を書く（強制終了したときの復旧に使う。recovery.rs）。

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

/// 1 回に読む量の上限（pdf.js は 64KB 単位で頼むが、まとめて頼まれることもある）
const MAX_CHUNK: u64 = 8 * 1024 * 1024;
/// 元に戻せる回数（Web 版の MAX_STEPS と同じ）
const MAX_STEPS: usize = 20;
/// 画像などを丸ごと読むときの上限
pub(crate) const MAX_FILE: u64 = 200 * 1024 * 1024;

#[derive(Default)]
pub struct Docs {
    pub(crate) inner: Mutex<Inner>,
}

#[derive(Default)]
pub(crate) struct Inner {
    pub(crate) next: u32,
    /// 版を切り替えるたびに増やす。古い版への read_range を断るのに使う
    pub(crate) gen: u32,
    pub(crate) open: HashMap<u32, Doc>,
    pub(crate) allowed: HashSet<PathBuf>,
    /// 保存ダイアログで選ばれた、書いてよいパス
    save_to: HashSet<PathBuf>,
    /// この起動の作業フォルダ
    pub(crate) session: Option<PathBuf>,
    /// この起動の作業フォルダの鍵（開いたままにして、動いている起動のフォルダだと分かるようにする）
    lock: Option<File>,
    /// 前回までの起動が残した、戻せる作業（起動のときに集める）
    pub(crate) recovery: Vec<crate::recovery::Entry>,
}

/// 1 つの版。ファイルは開いたまま持つ（元のファイルを上書きしても、元の中身を読める）
pub(crate) struct Version {
    pub(crate) file: File,
    pub(crate) size: u64,
    /// 作業フォルダに書いた版なら、そのパス（消すときに使う）
    pub(crate) work: Option<PathBuf>,
    /// 版の通し番号（元のファイルと、画面から開いた最初の版は 0）
    pub(crate) seq: u32,
}

pub(crate) struct Doc {
    /// 保存先（元のファイル）。白紙や画像から作った文書は無い
    pub(crate) path: Option<PathBuf>,
    /// 最初の版を読んだ元のファイル（work の無い版の中身）。画面から開いた文書は無い
    pub(crate) src: Option<PathBuf>,
    pub(crate) name: String,
    pub(crate) versions: Vec<Version>,
    pub(crate) cur: usize,
    pub(crate) gen: u32,
    /// 作業フォルダに書いた版の通し番号
    pub(crate) seq: u32,
    /// 保存した（または開いたままの）版の通し番号。今の版と違えば、保存していない変更がある
    pub(crate) saved: Option<u32>,
    /// 元のファイルを別の中身で上書きした（元のファイルの版は、もうパスから読み直せない）
    pub(crate) base_lost: bool,
    /// パスワードを外して開いた文書。復旧の対象にしない（作業フォルダに中身を残さない）
    pub(crate) secret: bool,
    /// まだ PDF に書き込んでいない置いたものの数（pending.json に書いてある）
    pub(crate) pending: u32,
}

impl Doc {
    pub(crate) fn cur(&self) -> &Version {
        &self.versions[self.cur]
    }

    /// 開いたばかりの文書（版は 1 つ。開いたままの中身を保存済みとみなす）
    pub(crate) fn new(path: Option<PathBuf>, src: Option<PathBuf>, name: String, v: Version, gen: u32, secret: bool) -> Doc {
        let seq = v.seq;
        Doc { path, src, name, versions: vec![v], cur: 0, gen, seq, saved: Some(seq), base_lost: false, secret, pending: 0 }
    }
}

#[derive(Serialize, Clone)]
pub struct DocInfo {
    id: u32,
    name: String,
    /// 保存先のパス。無ければ空
    path: String,
    size: u64,
    /// 今の版の番号（read_range に渡す）
    gen: u32,
    #[serde(rename = "canUndo")]
    can_undo: bool,
    #[serde(rename = "canRedo")]
    can_redo: bool,
}

pub(crate) fn info_of(id: u32, d: &Doc) -> DocInfo {
    DocInfo {
        id,
        name: d.name.clone(),
        path: d.path.as_deref().map(display_path).unwrap_or_default(),
        size: d.cur().size,
        gen: d.gen,
        can_undo: d.cur > 0,
        can_redo: d.cur + 1 < d.versions.len(),
    }
}

/// 起動のときにコマンドラインで渡されたファイル（画面が一度だけ受け取る）
#[derive(Default)]
pub struct Startup(pub Mutex<Vec<String>>);

impl Docs {
    /// 受け付けてよいパスに加える。返すのは画面に渡す形のパス
    pub fn allow(&self, path: &Path) -> Option<String> {
        let full = path.canonicalize().ok()?;
        if !full.is_file() {
            return None;
        }
        let shown = display_path(&full);
        self.inner.lock().unwrap().allowed.insert(full);
        Some(shown)
    }

    pub(crate) fn is_allowed(&self, full: &Path) -> bool {
        self.inner.lock().unwrap().allowed.contains(full)
    }

    /// この起動の作業フォルダを決めて鍵を掛け、前回までの起動が残したものを調べる
    /// （戻せるものは復旧の候補に、戻せないものと 7 日より古いものは消す。recovery.rs）
    pub fn init_work(&self, root: PathBuf) {
        let _ = fs::create_dir_all(&root);
        let stamp = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let dir = root.join(format!("{}-{stamp}", std::process::id()));
        let lock = fs::create_dir_all(&dir).ok().and_then(|_| crate::recovery::take_lock(&dir));
        let found = crate::recovery::scan(&root, &dir);
        let mut inner = self.inner.lock().unwrap();
        inner.session = Some(dir);
        inner.lock = lock;
        inner.recovery = found;
    }

    /// 文書の今の版のファイルを写して返す（ページの組み替えで読む）。
    /// gen を渡したら、今の版と同じときだけ返す（古い画面からの頼みを断る）
    pub(crate) fn source(&self, id: u32, gen: Option<u32>) -> Result<(File, String), String> {
        let inner = self.inner.lock().unwrap();
        let doc = inner.open.get(&id).ok_or("閉じた文書です")?;
        if gen.is_some_and(|g| g != doc.gen) {
            return Err("古い版です。開き直してからやり直してください".into());
        }
        let file = doc.cur().file.try_clone().map_err(|e| e.to_string())?;
        Ok((file, doc.name.clone()))
    }

    /// 作業フォルダに、この文書の次の版を書くパスを用意する
    pub(crate) fn next_work_path(&self, id: u32) -> Result<PathBuf, String> {
        let mut inner = self.inner.lock().unwrap();
        let session = inner.session.clone().ok_or("作業フォルダがありません")?;
        let doc = inner.open.get_mut(&id).ok_or("閉じた文書です")?;
        doc.seq += 1;
        let dir = session.join(id.to_string());
        fs::create_dir_all(&dir).map_err(|e| format!("作業フォルダを作れません: {e}"))?;
        Ok(dir.join(format!("{}.pdf", doc.seq)))
    }

    /// 作業フォルダに書き終えたファイルを、今の版にする（next_work_path で決めた番号のまま）
    pub(crate) fn push_file(&self, id: u32, path: PathBuf) -> Result<DocInfo, String> {
        let file = open_shared(&path).map_err(|e| e.to_string())?;
        let size = file.metadata().map_err(|e| e.to_string())?.len();
        // 番号はファイル名から取る（書いているあいだに、ほかの版が番号を進めていてもずれない）
        let mut inner = self.inner.lock().unwrap();
        let seq = match path.file_stem().and_then(|s| s.to_str()).and_then(|s| s.parse().ok()) {
            Some(n) => n,
            None => inner.open.get(&id).ok_or("閉じた文書です")?.seq,
        };
        push_version(&mut inner, id, Version { file, size, work: Some(path), seq })
    }

    /// 作業フォルダの外で作った PDF（Office から変換したもの）を、作業フォルダへ移して新しい文書として開く。
    /// 保存先は無く、保存済みとみなす（元の Office のファイルから作り直せる）
    pub(crate) fn adopt_work(&self, name: String, from: &Path) -> Result<DocInfo, String> {
        let mut inner = self.inner.lock().unwrap();
        let session = inner.session.clone().ok_or("作業フォルダがありません")?;
        inner.next += 1;
        inner.gen += 1;
        let (id, gen) = (inner.next, inner.gen);
        let dir = session.join(id.to_string());
        fs::create_dir_all(&dir).map_err(|e| format!("作業フォルダを作れません: {e}"))?;
        let path = dir.join("0.pdf");
        fs::rename(from, &path).map_err(|e| format!("作業フォルダに移せません: {e}"))?;
        let file = open_shared(&path).map_err(|e| e.to_string())?;
        let size = file.metadata().map_err(|e| e.to_string())?.len();
        let doc = Doc::new(None, None, name, Version { file, size, work: Some(path), seq: 0 }, gen, false);
        let info = info_of(id, &doc);
        inner.open.insert(id, doc);
        crate::recovery::write_manifest(&inner, id);
        Ok(info)
    }

    /// 終わるときに、この起動の作業フォルダを消す（正しく閉じたときは、前回の作業として残さない）
    pub fn cleanup(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.open.clear();
        inner.lock = None;
        if let Some(dir) = inner.session.take() {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

/// `\\?\C:\...` の頭を外した、人が読む形のパス
pub(crate) fn display_path(full: &Path) -> String {
    let s = full.to_string_lossy();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

/// コマンドラインの引数から、受け付けるファイルを拾う
pub fn collect_args<I: IntoIterator<Item = String>>(docs: &Docs, args: I) -> Vec<String> {
    args.into_iter()
        .filter(|a| !a.starts_with('-'))
        .filter_map(|a| docs.allow(Path::new(&a)))
        .collect()
}

pub(crate) fn open_shared(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // ほかのアプリが同じファイルを読み書き・改名できるようにしておく
        opts.share_mode(0x1 | 0x2 | 0x4);
    }
    opts.open(path)
}

fn read_at(file: &File, buf: &mut [u8], offset: u64) -> std::io::Result<usize> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        file.seek_read(buf, offset)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        file.read_at(buf, offset)
    }
}

/// start から len バイトを読み切る（ファイルの終わりで止まる）
pub(crate) fn read_exact_at(file: &File, start: u64, len: usize) -> std::io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len];
    let mut done = 0;
    while done < len {
        let n = read_at(file, &mut buf[done..], start + done as u64)?;
        if n == 0 {
            break;
        }
        done += n;
    }
    buf.truncate(done);
    Ok(buf)
}

pub(crate) fn is_pdf_head(head: &[u8]) -> bool {
    head.windows(5).any(|w| w == b"%PDF-")
}

/// 生のバイト列で送られた本体を取り出す
pub(crate) fn raw_body<'a>(req: &'a Request<'_>) -> Result<&'a [u8], String> {
    match req.body() {
        InvokeBody::Raw(b) => Ok(b),
        _ => Err("バイト列で送ってください".into()),
    }
}

/// ヘッダーの値を読む。日本語は encodeURIComponent で送られてくる
pub(crate) fn header(req: &Request<'_>, key: &str) -> Option<String> {
    let v = req.headers().get(key)?.to_str().ok()?;
    Some(percent_decode(v))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

pub(crate) fn header_id(req: &Request<'_>) -> Result<u32, String> {
    header(req, "x-doc-id")
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| "文書の番号がありません".into())
}

/// ファイル名として使えない文字を外す
pub(crate) fn safe_file_name(name: &str) -> String {
    let s: String = name
        .chars()
        .map(|c| if "\\/:*?\"<>|".contains(c) || c.is_control() { '_' } else { c })
        .collect();
    let s = s.trim().trim_matches('.').to_string();
    if s.is_empty() { "document".into() } else { s }
}

/// 作業フォルダに版を書き、開いたファイルを返す
fn write_work(inner: &mut Inner, id: u32, seq: u32, bytes: &[u8]) -> Result<Version, String> {
    let session = inner.session.clone().ok_or("作業フォルダがありません")?;
    let dir = session.join(id.to_string());
    fs::create_dir_all(&dir).map_err(|e| format!("作業フォルダを作れません: {e}"))?;
    let path = dir.join(format!("{seq}.pdf"));
    fs::write(&path, bytes).map_err(|e| format!("作業フォルダに書けません: {e}"))?;
    let file = open_shared(&path).map_err(|e| e.to_string())?;
    Ok(Version { file, size: bytes.len() as u64, work: Some(path), seq })
}

fn drop_version(v: Version) {
    let Version { file, work, .. } = v;
    drop(file);
    if let Some(p) = work {
        let _ = fs::remove_file(p);
    }
}

/// 開くダイアログで選べる拡張子（PDF・画像と、PDF にして開く Office）
const OPEN_EXTS: [&str; 18] = [
    "pdf", "png", "jpg", "jpeg", "webp", "docx", "doc", "xlsx", "xls", "pptx", "ppt", "odt", "ods", "odp", "rtf", "docm", "xlsm", "pptm",
];

/// PDF を選ぶダイアログを出す。選ばれたパスを受け付けて返す
#[tauri::command]
pub async fn pick_open(app: AppHandle, window: WebviewWindow) -> Option<String> {
    let picked = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("PDF を開く")
        .add_filter("PDF・画像・Office", &OPEN_EXTS)
        .add_filter("PDF", &["pdf"])
        .add_filter("Office（PDF にして開く）", &crate::convert::OFFICE_EXTS)
        .blocking_pick_file()?;
    let path = picked.into_path().ok()?;
    app.state::<Docs>().allow(&path)
}

/// いくつも選べるダイアログ（結合で使う）。選ばれたパスを受け付けて、選んだ順に返す
#[tauri::command]
pub async fn pick_open_many(app: AppHandle, window: WebviewWindow) -> Vec<String> {
    let Some(picked) = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("ファイルを選ぶ")
        .add_filter("PDF・画像・Office", &OPEN_EXTS)
        .add_filter("PDF", &["pdf"])
        .add_filter("Office（PDF にして足す）", &crate::convert::OFFICE_EXTS)
        .blocking_pick_files()
    else {
        return Vec::new();
    };
    let docs = app.state::<Docs>();
    picked
        .into_iter()
        .filter_map(|p| p.into_path().ok())
        .filter_map(|p| docs.allow(&p))
        .collect()
}

/// 受け付けたパスの PDF を開き、番号を返す
#[tauri::command]
pub async fn open_path(app: AppHandle, path: String) -> Result<DocInfo, String> {
    let docs = app.state::<Docs>();
    let full = Path::new(&path)
        .canonicalize()
        .map_err(|_| "ファイルが見つかりません".to_string())?;
    if !docs.is_allowed(&full) {
        return Err("このファイルは開けません（選ぶか置くかしたファイルだけを開きます）".into());
    }
    let file = open_shared(&full).map_err(|e| format!("ファイルを読めません: {e}"))?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    // PDF の頭（%PDF-）は先頭 1024 バイトの中にあればよい
    let head = read_exact_at(&file, 0, size.min(1024) as usize).map_err(|e| e.to_string())?;
    if !is_pdf_head(&head) {
        return Err("PDF として読めませんでした".into());
    }
    let name = full
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut inner = docs.inner.lock().unwrap();
    inner.next += 1;
    inner.gen += 1;
    let (id, gen) = (inner.next, inner.gen);
    let doc = Doc::new(Some(full.clone()), Some(full), name, Version { file, size, work: None, seq: 0 }, gen, false);
    let info = info_of(id, &doc);
    inner.open.insert(id, doc);
    crate::recovery::write_manifest(&inner, id);
    Ok(info)
}

/// 画面で作った PDF（白紙・画像から）を、保存先の無い文書として開く。ヘッダー x-name に名前。
/// x-secret: 1 はパスワードを外した文書（復旧の対象にしない）
#[tauri::command]
pub async fn open_bytes(app: AppHandle, request: Request<'_>) -> Result<DocInfo, String> {
    let bytes = raw_body(&request)?;
    if !is_pdf_head(&bytes[..bytes.len().min(1024)]) {
        return Err("PDF として読めませんでした".into());
    }
    let name = header(&request, "x-name").unwrap_or_else(|| "document.pdf".into());
    let secret = header(&request, "x-secret").as_deref() == Some("1");
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    inner.next += 1;
    inner.gen += 1;
    let (id, gen) = (inner.next, inner.gen);
    let v = write_work(&mut inner, id, 0, bytes)?;
    // 開いたままの中身は失っても困らない（元の画像・白紙は作り直せる）ので、保存済みとみなす。
    // 版を足したときに、はじめて復旧の対象になる
    let doc = Doc::new(None, None, name, v, gen, secret);
    let info = info_of(id, &doc);
    inner.open.insert(id, doc);
    crate::recovery::write_manifest(&inner, id);
    Ok(info)
}

/// 受け付けたパスのファイル（画像など）を丸ごと読む
#[tauri::command]
pub async fn read_file(app: AppHandle, path: String) -> Result<Response, String> {
    let docs = app.state::<Docs>();
    let full = Path::new(&path)
        .canonicalize()
        .map_err(|_| "ファイルが見つかりません".to_string())?;
    if !docs.is_allowed(&full) {
        return Err("このファイルは読めません".into());
    }
    let len = fs::metadata(&full).map_err(|e| e.to_string())?.len();
    if len > MAX_FILE {
        return Err("200MB より大きいファイルは読めません".into());
    }
    fs::read(&full).map(Response::new).map_err(|e| e.to_string())
}

/// 開いた PDF の一部を読む。返すのは生のバイト列（JSON にしない）。
/// gen が今の版と違えば断る（書き込みや元に戻すで、版が替わったあとの古い頼み）
#[tauri::command]
pub async fn read_range(app: AppHandle, id: u32, gen: u32, start: u64, len: u64) -> Result<Response, String> {
    let docs = app.state::<Docs>();
    // 読むあいだ鍵を持たないよう、ファイルの写しを取る
    let (file, size) = {
        let inner = docs.inner.lock().unwrap();
        let doc = inner.open.get(&id).ok_or("閉じた文書です")?;
        if doc.gen != gen {
            return Err("古い版です".into());
        }
        let v = doc.cur();
        (v.file.try_clone().map_err(|e| e.to_string())?, v.size)
    };
    if start >= size {
        return Ok(Response::new(Vec::new()));
    }
    let len = len.min(MAX_CHUNK).min(size - start) as usize;
    read_exact_at(&file, start, len).map(Response::new).map_err(|e| e.to_string())
}

/// 書き込んだ新しい版を作業フォルダに置き、今の版にする。ヘッダー x-doc-id に番号
#[tauri::command]
pub async fn write_version(app: AppHandle, request: Request<'_>) -> Result<DocInfo, String> {
    let id = header_id(&request)?;
    let bytes = raw_body(&request)?;
    if !is_pdf_head(&bytes[..bytes.len().min(1024)]) {
        return Err("書き込んだ結果が PDF になっていません".into());
    }
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    let seq = {
        let doc = inner.open.get_mut(&id).ok_or("閉じた文書です")?;
        doc.seq += 1;
        doc.seq
    };
    let v = write_work(&mut inner, id, seq, bytes)?;
    push_version(&mut inner, id, v)
}

/// 分けて送られた版の一部を、作業フォルダの part.pdf に足す。ヘッダー x-doc-id と x-offset（足す位置）
#[tauri::command]
pub async fn write_part(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let id = header_id(&request)?;
    let offset: u64 = header(&request, "x-offset")
        .and_then(|v| v.parse().ok())
        .ok_or("足す位置がありません")?;
    let bytes = raw_body(&request)?;
    if offset == 0 && !is_pdf_head(&bytes[..bytes.len().min(1024)]) {
        return Err("書き込んだ結果が PDF になっていません".into());
    }
    let path = {
        let docs = app.state::<Docs>();
        let inner = docs.inner.lock().unwrap();
        inner.open.get(&id).ok_or("閉じた文書です")?;
        part_path(&inner, id)?
    };
    let mut file = if offset == 0 {
        File::create(&path)
    } else {
        OpenOptions::new().append(true).open(&path)
    }
    .map_err(|e| format!("作業フォルダに書けません: {e}"))?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    if len != offset {
        return Err("送られた順番がずれました".into());
    }
    file.write_all(bytes).map_err(|e| format!("作業フォルダに書けません: {e}"))
}

/// write_part で受け取り終えた part.pdf を新しい版にする。size は送った合計（受け取り漏れの確かめ）
#[tauri::command]
pub async fn commit_parts(app: AppHandle, id: u32, size: u64) -> Result<DocInfo, String> {
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    let part = part_path(&inner, id)?;
    let got = fs::metadata(&part).map_err(|_| "受け取った分がありません")?.len();
    if got != size {
        let _ = fs::remove_file(&part);
        return Err("受け取った大きさが合いません".into());
    }
    let seq = {
        let doc = inner.open.get_mut(&id).ok_or("閉じた文書です")?;
        doc.seq += 1;
        doc.seq
    };
    let path = part.with_file_name(format!("{seq}.pdf"));
    fs::rename(&part, &path).map_err(|e| format!("作業フォルダに書けません: {e}"))?;
    let file = open_shared(&path).map_err(|e| e.to_string())?;
    push_version(&mut inner, id, Version { file, size, work: Some(path), seq })
}

fn part_path(inner: &Inner, id: u32) -> Result<PathBuf, String> {
    let session = inner.session.clone().ok_or("作業フォルダがありません")?;
    let dir = session.join(id.to_string());
    fs::create_dir_all(&dir).map_err(|e| format!("作業フォルダを作れません: {e}"))?;
    Ok(dir.join("part.pdf"))
}

/// できた版を今の版にする（やり直しの分を捨て、控えを 20 回分に保つ）
fn push_version(inner: &mut Inner, id: u32, v: Version) -> Result<DocInfo, String> {
    inner.gen += 1;
    let gen = inner.gen;
    let doc = inner.open.get_mut(&id).ok_or("閉じた文書です")?;
    // やり直しの分は捨てる
    for old in doc.versions.drain(doc.cur + 1..) {
        drop_version(old);
    }
    doc.versions.push(v);
    // 控えが多すぎたら、古いものから消す（元のファイルは消さないが、戻れる所からは外す）
    while doc.versions.len() > MAX_STEPS + 1 {
        drop_version(doc.versions.remove(0));
    }
    doc.cur = doc.versions.len() - 1;
    doc.gen = gen;
    let info = info_of(id, doc);
    crate::recovery::write_manifest(inner, id);
    Ok(info)
}

fn step(app: &AppHandle, id: u32, back: bool) -> Result<DocInfo, String> {
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    inner.gen += 1;
    let gen = inner.gen;
    let doc = inner.open.get_mut(&id).ok_or("閉じた文書です")?;
    if back && doc.cur > 0 {
        doc.cur -= 1;
    } else if !back && doc.cur + 1 < doc.versions.len() {
        doc.cur += 1;
    } else {
        return Err(if back { "これより前には戻せません" } else { "やり直せるものがありません" }.into());
    }
    doc.gen = gen;
    let info = info_of(id, doc);
    crate::recovery::write_manifest(&inner, id);
    Ok(info)
}

#[tauri::command]
pub async fn undo_version(app: AppHandle, id: u32) -> Result<DocInfo, String> {
    step(&app, id, true)
}

#[tauri::command]
pub async fn redo_version(app: AppHandle, id: u32) -> Result<DocInfo, String> {
    step(&app, id, false)
}

/// 一時ファイルに書いてから置き換える（途中で止まっても、元のファイルを壊さない）
fn write_replace(target: &Path, fill: impl FnOnce(&mut File) -> std::io::Result<()>) -> Result<(), String> {
    let dir = target.parent().ok_or("保存先のフォルダがありません")?;
    let tmp = dir.join(format!(
        ".{}.pdfapp-tmp",
        target.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()
    ));
    let res = (|| {
        let mut f = File::create(&tmp)?;
        fill(&mut f)?;
        f.flush()?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, target)
    })();
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存できませんでした: {e}"));
    }
    Ok(())
}

/// 保存ダイアログを出す。選ばれたパスを「書いてよいパス」に入れて返す
#[tauri::command]
pub async fn pick_save(app: AppHandle, window: WebviewWindow, name: String) -> Option<String> {
    let name = safe_file_name(&name);
    let ext = Path::new(&name)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| "pdf".into());
    let picked = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("保存する")
        .set_file_name(&name)
        .add_filter(ext.to_uppercase(), &[ext.as_str()])
        .blocking_save_file()?;
    let path = picked.into_path().ok()?;
    let shown = display_path(&path);
    // 画面には \\?\ を外した形で返すので、照らし合わせ用にその形でも入れておく
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    inner.save_to.insert(PathBuf::from(&shown));
    inner.save_to.insert(path);
    drop(inner);
    Some(shown)
}

/// 今の版をファイルに書く。path が空なら元のファイルに上書きする（確かめるのは画面の側）
#[tauri::command]
pub async fn save_document(app: AppHandle, id: u32, path: Option<String>) -> Result<DocInfo, String> {
    let docs = app.state::<Docs>();
    let (file, size, target) = {
        let inner = docs.inner.lock().unwrap();
        let doc = inner.open.get(&id).ok_or("閉じた文書です")?;
        let target = match path.filter(|p| !p.is_empty()) {
            Some(p) => {
                let p = PathBuf::from(p);
                if !inner.save_to.contains(&p) {
                    return Err("このパスには保存できません（保存ダイアログで選んでください）".into());
                }
                p
            }
            None => doc.path.clone().ok_or("保存先が決まっていません")?,
        };
        let v = doc.cur();
        (v.file.try_clone().map_err(|e| e.to_string())?, v.size, target)
    };
    write_replace(&target, |out| {
        let mut buf = vec![0u8; MAX_CHUNK as usize];
        let mut pos = 0u64;
        while pos < size {
            let want = (size - pos).min(MAX_CHUNK) as usize;
            let n = read_at(&file, &mut buf[..want], pos)?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n])?;
            pos += n as u64;
        }
        Ok(())
    })?;
    let full = target.canonicalize().unwrap_or(target);
    let mut inner = docs.inner.lock().unwrap();
    inner.allowed.insert(full.clone());
    let doc = inner.open.get_mut(&id).ok_or("閉じた文書です")?;
    // 最初の版を読んだファイルに別の中身を書いたら、その版はもうパスから読み直せない（復旧で使わない）
    if doc.src.as_ref() == Some(&full) && doc.cur().work.is_some() {
        doc.base_lost = true;
    }
    doc.saved = Some(doc.cur().seq);
    doc.name = full.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    doc.path = Some(full);
    let info = info_of(id, doc);
    crate::recovery::write_manifest(&inner, id);
    Ok(info)
}

/// 画面で作ったバイト列（画像・ZIP・文字・保護した PDF など）を、保存ダイアログで選んだ所に書く。
/// ヘッダー x-name に名前。返すのは保存したパス（やめたら null）
#[tauri::command]
pub async fn save_bytes(app: AppHandle, window: WebviewWindow, request: Request<'_>) -> Result<Option<String>, String> {
    let bytes = raw_body(&request)?;
    let name = header(&request, "x-name").unwrap_or_else(|| "document".into());
    let Some(shown) = pick_save(app.clone(), window, name).await else {
        return Ok(None);
    };
    let target = PathBuf::from(&shown);
    write_replace(&target, |f| f.write_all(bytes))?;
    Ok(Some(shown))
}

#[tauri::command]
pub fn close_document(app: AppHandle, id: u32) {
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    if let Some(doc) = inner.open.remove(&id) {
        for v in doc.versions {
            drop_version(v);
        }
        if let Some(s) = &inner.session {
            let _ = fs::remove_dir_all(s.join(id.to_string()));
        }
    }
}

/// 起動のときに渡されたファイルを一度だけ返す
#[tauri::command]
pub fn startup_files(app: AppHandle) -> Vec<String> {
    std::mem::take(&mut *app.state::<Startup>().0.lock().unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode() {
        assert_eq!(percent_decode("%E6%96%87%E6%9B%B8.pdf"), "文書.pdf");
        assert_eq!(percent_decode("a%2"), "a%2");
        assert_eq!(percent_decode("100%"), "100%");
    }

    #[test]
    fn names() {
        assert_eq!(safe_file_name("a/b:c.pdf"), "a_b_c.pdf");
        assert_eq!(safe_file_name("  "), "document");
    }
}
