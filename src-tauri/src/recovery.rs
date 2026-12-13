//! 強制終了したときの復旧（設計 11 章・段 5）。
//!
//! 作業フォルダ `<root>/<pid>-<ミリ秒>/<文書id>/` に、版のほかに次の 2 つを置く。
//! - manifest.json: 名前・保存先・今の版の番号・保存していない変更があるか（版が替わるたびに書く）
//! - pending.json: まだ PDF に書き込んでいない置いたもの（画面が 2 秒の間を置いて送る）
//!
//! 正しく閉じたときは今までどおりフォルダごと消すので、残っているのは強制終了した起動の分だけ。
//! 動いている起動のフォルダは `.lock` を開いたまま持つので、次の起動はそれを見て触らない。

use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use tauri::ipc::Request;
use tauri::{AppHandle, Manager};

use crate::files::{self, DocInfo, Docs, Doc, Inner, Version};

/// 前回の作業を残しておく日数。これより古いものは起動のときに消す
const KEEP_DAYS: u64 = 7;
/// 置いたものの JSON の上限（画像を data URL で持つので大きめ）
const MAX_PENDING: usize = 64 * 1024 * 1024;

const MANIFEST: &str = "manifest.json";
const PENDING: &str = "pending.json";
const LOCK: &str = ".lock";

/// manifest.json の中身
#[derive(Serialize, Deserialize, Clone)]
struct Manifest {
    v: u32,
    name: String,
    /// 保存先（上書きするパス）。無ければ None
    path: Option<String>,
    /// 最初の版を読んだ元のファイル
    src: Option<String>,
    /// 今の版の番号と、作業フォルダでのファイル名（元のファイルの版なら None）
    cur: u32,
    file: Option<String>,
    /// 今の版を保存していない
    dirty: bool,
    /// 元のファイルを別の中身で上書きした（file が None の版はもう読めない）
    #[serde(rename = "baseLost")]
    base_lost: bool,
    /// まだ PDF に書き込んでいない置いたものの数と、それを置いた版の番号
    pending: u32,
    #[serde(rename = "pendingCur")]
    pending_cur: u32,
    /// 書いた時刻（ミリ秒）
    time: u64,
    size: u64,
}

/// 戻せる前回の作業（1 文書ぶん）
pub(crate) struct Entry {
    key: u32,
    /// 前回の文書フォルダ
    dir: PathBuf,
    m: Manifest,
}

/// 画面に見せる一覧の 1 行
#[derive(Serialize)]
pub struct EntryInfo {
    key: u32,
    name: String,
    path: String,
    time: u64,
    size: u64,
    /// 戻すと付いてくる、置いたものの数
    pending: u32,
    /// PDF に書き込んだ変更があって、保存していない
    dirty: bool,
}

/// 戻した結果
#[derive(Serialize)]
pub struct Restored {
    info: DocInfo,
    /// 置いたもの（画面が送った JSON のまま）。無ければ None
    pending: Option<String>,
    dirty: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 一時ファイルに書いてから置き換える（書いている途中で落ちても、前の中身が残る）
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)
}

/// この起動の作業フォルダに鍵を掛ける（ほかのプロセスが開けないように開いたまま持つ）
pub(crate) fn take_lock(dir: &Path) -> Option<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).truncate(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.share_mode(0);
    }
    opts.open(dir.join(LOCK)).ok()
}

/// ほかの起動がまだ動いているフォルダか（`.lock` を開けなければ、開いたまま持っている起動がある）
fn in_use(dir: &Path) -> bool {
    let lock = dir.join(LOCK);
    if !lock.exists() {
        return false;
    }
    match take_lock(dir) {
        Some(f) => {
            drop(f);
            false
        }
        None => true,
    }
}

/// 文書の今の状態を manifest.json に書く。パスワードを外した文書は書かない（復旧の対象にしない）
pub(crate) fn write_manifest(inner: &Inner, id: u32) {
    let (Some(session), Some(doc)) = (inner.session.as_ref(), inner.open.get(&id)) else {
        return;
    };
    if doc.secret {
        return;
    }
    let dir = session.join(id.to_string());
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    // 置いたものを書いた版の番号は、前の manifest から引き継ぐ
    let pending_cur = read_manifest(&dir).map(|m| m.pending_cur).unwrap_or(0);
    let m = manifest_of(doc, pending_cur);
    if let Ok(json) = serde_json::to_vec(&m) {
        let _ = write_atomic(&dir.join(MANIFEST), &json);
    }
}

fn manifest_of(doc: &Doc, pending_cur: u32) -> Manifest {
    let cur = doc.cur();
    Manifest {
        v: 1,
        name: doc.name.clone(),
        path: doc.path.as_deref().map(files::display_path),
        src: doc.src.as_deref().map(files::display_path),
        cur: cur.seq,
        file: cur.work.as_ref().and_then(|p| p.file_name()).map(|s| s.to_string_lossy().to_string()),
        dirty: doc.saved != Some(cur.seq),
        base_lost: doc.base_lost,
        pending: doc.pending,
        pending_cur,
        time: now_ms(),
        size: cur.size,
    }
}

fn read_manifest(dir: &Path) -> Option<Manifest> {
    let bytes = fs::read(dir.join(MANIFEST)).ok()?;
    let m: Manifest = serde_json::from_slice(&bytes).ok()?;
    (m.v == 1).then_some(m)
}

/// 前回の文書フォルダを戻せるか（保存していない変更か置いたものがあって、今の版が読める）
fn restorable(dir: &Path, m: &Manifest) -> bool {
    let has_pending = m.pending > 0 && m.pending_cur == m.cur && dir.join(PENDING).exists();
    if !m.dirty && !has_pending {
        return false;
    }
    match &m.file {
        Some(f) => dir.join(f).is_file(),
        None => !m.base_lost && m.src.as_deref().is_some_and(|s| Path::new(s).is_file()),
    }
}

/// フォルダの中に文書フォルダが残っていなければ、フォルダごと消す
fn remove_if_empty(session: &Path) {
    let has_doc = fs::read_dir(session)
        .map(|rd| rd.flatten().any(|e| e.path().is_dir()))
        .unwrap_or(true);
    if !has_doc {
        let _ = fs::remove_dir_all(session);
    }
}

/// 起動のときに、前回までの起動が残したフォルダを調べる。
/// 戻せるものは候補として返し、戻せないもの・7 日より古いもの・manifest の無いものは消す。
/// ほかの起動が動いているフォルダには触らない
pub(crate) fn scan(root: &Path, current: &Path) -> Vec<Entry> {
    let mut found = Vec::new();
    let Ok(rd) = fs::read_dir(root) else {
        return found;
    };
    let limit_ms = now_ms().saturating_sub(KEEP_DAYS * 24 * 3600 * 1000);
    let limit = SystemTime::now() - Duration::from_secs(KEEP_DAYS * 24 * 3600);
    for e in rd.flatten() {
        let session = e.path();
        if session == current || !session.is_dir() || in_use(&session) {
            continue;
        }
        let docs = fs::read_dir(&session).map(|rd| rd.flatten().map(|e| e.path()).collect::<Vec<_>>()).unwrap_or_default();
        for dir in docs.into_iter().filter(|p| p.is_dir()) {
            match read_manifest(&dir) {
                Some(m) if m.time >= limit_ms && restorable(&dir, &m) => {
                    found.push(Entry { key: found.len() as u32 + 1, dir, m });
                }
                _ => {
                    let _ = fs::remove_dir_all(&dir);
                }
            }
        }
        // 文書フォルダが残っていなくても、古いものは消す（段 4 までの残りも、ここで片付く）
        let old = e.metadata().and_then(|m| m.modified()).map(|t| t < limit).unwrap_or(false);
        if old && found.iter().all(|f| !f.dir.starts_with(&session)) {
            let _ = fs::remove_dir_all(&session);
        } else {
            remove_if_empty(&session);
        }
    }
    // 新しいものから並べる
    found.sort_by(|a, b| b.m.time.cmp(&a.m.time));
    found
}

/// 戻せる前回の作業の一覧
#[tauri::command]
pub fn recovery_list(app: AppHandle) -> Vec<EntryInfo> {
    let docs = app.state::<Docs>();
    let inner = docs.inner.lock().unwrap();
    inner
        .recovery
        .iter()
        .map(|e| EntryInfo {
            key: e.key,
            name: e.m.name.clone(),
            path: e.m.path.clone().unwrap_or_default(),
            time: e.m.time,
            size: e.m.size,
            pending: if e.m.pending_cur == e.m.cur { e.m.pending } else { 0 },
            dirty: e.m.dirty,
        })
        .collect()
}

/// 前回の作業を 1 つ戻し、新しい文書として開く（元に戻すの控えは戻さない。保存していない扱い）
#[tauri::command]
pub async fn recovery_restore(app: AppHandle, key: u32) -> Result<Restored, String> {
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    let at = inner.recovery.iter().position(|e| e.key == key).ok_or("もう戻せません")?;
    // 失敗しても一覧からは外す（フォルダは残すので、次の起動でまた出る）
    let entry = inner.recovery.remove(at);
    let m = &entry.m;
    let session = inner.session.clone().ok_or("作業フォルダがありません")?;
    inner.next += 1;
    inner.gen += 1;
    let (id, gen) = (inner.next, inner.gen);

    let src = m.src.as_deref().and_then(|s| Path::new(s).canonicalize().ok());
    let version = match &m.file {
        Some(f) => {
            // 前回の版を、この起動の文書フォルダへ移す（同じドライブなので名前を替えるだけ）
            let dir = session.join(id.to_string());
            fs::create_dir_all(&dir).map_err(|e| format!("作業フォルダを作れません: {e}"))?;
            let to = dir.join("0.pdf");
            let from = entry.dir.join(f);
            if fs::rename(&from, &to).is_err() {
                fs::copy(&from, &to).map_err(|e| format!("前回の作業を読めません: {e}"))?;
            }
            let file = files::open_shared(&to).map_err(|e| e.to_string())?;
            let size = file.metadata().map_err(|e| e.to_string())?.len();
            Version { file, size, work: Some(to), seq: 0 }
        }
        None => {
            let full = src.clone().ok_or("元のファイルが見つかりません")?;
            let file = files::open_shared(&full).map_err(|e| format!("元のファイルを読めません: {e}"))?;
            let size = file.metadata().map_err(|e| e.to_string())?.len();
            Version { file, size, work: None, seq: 0 }
        }
    };
    let head = files::read_exact_at(&version.file, 0, version.size.min(1024) as usize).map_err(|e| e.to_string())?;
    if !files::is_pdf_head(&head) {
        return Err("前回の作業が PDF として読めませんでした".into());
    }
    let pending = (m.pending > 0 && m.pending_cur == m.cur)
        .then(|| fs::read_to_string(entry.dir.join(PENDING)).ok())
        .flatten();

    // 保存先と元のファイルは、前回受け付けたパス。今回も開いてよいパスに入れる
    let path = m.path.as_deref().map(|p| {
        let p = PathBuf::from(p);
        p.canonicalize().unwrap_or(p)
    });
    if let Some(p) = &path {
        inner.allowed.insert(p.clone());
    }
    if let Some(s) = &src {
        inner.allowed.insert(s.clone());
    }
    let mut doc = Doc::new(path, if m.file.is_none() { src } else { None }, m.name.clone(), version, gen, false);
    if m.dirty {
        doc.saved = None;
    }
    let info = files::info_of(id, &doc);
    inner.open.insert(id, doc);
    write_manifest(&inner, id);
    let dirty = m.dirty;
    drop(inner);

    let _ = fs::remove_dir_all(&entry.dir);
    if let Some(parent) = entry.dir.parent() {
        remove_if_empty(parent);
    }
    Ok(Restored { info, pending, dirty })
}

/// 前回の作業を捨てる（作業フォルダの一時ファイルなので、消してよい）
#[tauri::command]
pub fn recovery_discard(app: AppHandle, keys: Vec<u32>) {
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    let (gone, keep): (Vec<Entry>, Vec<Entry>) = std::mem::take(&mut inner.recovery).into_iter().partition(|e| keys.contains(&e.key));
    inner.recovery = keep;
    drop(inner);
    for e in gone {
        let _ = fs::remove_dir_all(&e.dir);
        if let Some(parent) = e.dir.parent() {
            remove_if_empty(parent);
        }
    }
}

/// まだ PDF に書き込んでいない置いたものを pending.json に書く。ヘッダー x-doc-id と x-count（数）。
/// 数が 0 ならファイルを消す。パスワードを外した文書は書かない
#[tauri::command]
pub async fn recovery_pending(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    let id = files::header_id(&request)?;
    let count: u32 = files::header(&request, "x-count").and_then(|v| v.parse().ok()).unwrap_or(0);
    let body = files::raw_body(&request)?;
    if body.len() > MAX_PENDING {
        return Err("置いたものが多すぎて、控えを書けません".into());
    }
    let docs = app.state::<Docs>();
    let mut inner = docs.inner.lock().unwrap();
    let session = inner.session.clone().ok_or("作業フォルダがありません")?;
    let doc = inner.open.get_mut(&id).ok_or("閉じた文書です")?;
    if doc.secret {
        return Ok(());
    }
    let cur = doc.cur().seq;
    doc.pending = count;
    let dir = session.join(id.to_string());
    fs::create_dir_all(&dir).map_err(|e| format!("作業フォルダを作れません: {e}"))?;
    if count == 0 {
        let _ = fs::remove_file(dir.join(PENDING));
    } else {
        write_atomic(&dir.join(PENDING), body).map_err(|e| format!("控えを書けません: {e}"))?;
    }
    // どの版の上に置いたものかを残す（書き込んだあとの版に、同じものを二重に戻さない）
    let m = manifest_of(doc, cur);
    if let Ok(json) = serde_json::to_vec(&m) {
        let _ = write_atomic(&dir.join(MANIFEST), &json);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn man(dirty: bool, pending: u32, file: Option<&str>) -> Manifest {
        Manifest {
            v: 1,
            name: "a.pdf".into(),
            path: None,
            src: None,
            cur: 3,
            file: file.map(String::from),
            dirty,
            base_lost: false,
            pending,
            pending_cur: 3,
            time: now_ms(),
            size: 10,
        }
    }

    #[test]
    fn scan_keeps_only_restorable() {
        let root = std::env::temp_dir().join(format!("pdfapp-test-{}", now_ms()));
        let old = root.join("1-1");
        let cur = root.join("2-2");
        // 戻せる: 保存していない版がある
        let a = old.join("1");
        fs::create_dir_all(&a).unwrap();
        fs::write(a.join("3.pdf"), b"%PDF-1.7").unwrap();
        fs::write(a.join(MANIFEST), serde_json::to_vec(&man(true, 0, Some("3.pdf"))).unwrap()).unwrap();
        // 戻せない: 変更が無い
        let b = old.join("2");
        fs::create_dir_all(&b).unwrap();
        fs::write(b.join(MANIFEST), serde_json::to_vec(&man(false, 0, Some("3.pdf"))).unwrap()).unwrap();
        // 戻せない: manifest が無い（段 4 までの残り）
        let c = old.join("3");
        fs::create_dir_all(&c).unwrap();
        fs::create_dir_all(&cur).unwrap();
        let found = scan(&root, &cur);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].dir, a);
        assert!(!b.exists() && !c.exists());
        // 動いている起動のフォルダには触らない
        let live = root.join("3-3");
        fs::create_dir_all(live.join("1")).unwrap();
        let lock = take_lock(&live).unwrap();
        let _ = scan(&root, &cur);
        assert!(live.join("1").exists());
        drop(lock);
        let _ = fs::remove_dir_all(&root);
    }
}
