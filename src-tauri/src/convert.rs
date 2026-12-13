//! Office のファイル（Word・Excel・PowerPoint など）を PDF にして開く（段 6）。
//!
//! 変換は、そのファイルを開く Microsoft 365 のアプリ（Word・Excel・PowerPoint）が入っていれば COM で頼み
//! （office_com.rs）、無いか失敗したら LibreOffice（soffice）に頼む。
//! 元のファイルは作業フォルダへ写してから渡す。どちらもマクロは動かさない
//! （LibreOffice はこのアプリ専用のプロファイル lo-profile で止め、Office は AutomationSecurity で止める）。
//! 120 秒で止め、止めるときは自分が起動したプロセスだけを終わらせる。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::files::{self, DocInfo, Docs};
use crate::pages;

/// PDF にして開く拡張子
pub(crate) const OFFICE_EXTS: [&str; 13] =
    ["docx", "doc", "docm", "xlsx", "xls", "xlsm", "pptx", "ppt", "pptm", "odt", "ods", "odp", "rtf"];
/// これより長くかかったら止める
const LIMIT: Duration = Duration::from_secs(120);
/// 終わったか・やめるように頼まれたかを見る間隔
const POLL: Duration = Duration::from_millis(100);
/// 変換は 1 つずつ（同じプロファイルを 2 つの soffice で使わない）
static BUSY: Mutex<()> = Mutex::new(());

/// 変換に使えるものが何も無いときの文
const NO_CONVERTER: &str = "Office のファイルを PDF にするには、Microsoft 365 または LibreOffice が必要です";
/// 書き出したものが PDF でなかったときの文
const NOT_PDF: &str = "PDF にできませんでした。パスワードの掛かったファイルや、壊れたファイルは変換できません";

/// Office のファイルを開く Microsoft 365 のアプリ
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) enum OfficeApp {
    Word,
    Excel,
    PowerPoint,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl OfficeApp {
    const ALL: [OfficeApp; 3] = [OfficeApp::Word, OfficeApp::Excel, OfficeApp::PowerPoint];

    /// 画面に出す名前（正式な製品名）
    pub(crate) fn name(self) -> &'static str {
        match self {
            OfficeApp::Word => "Microsoft Word",
            OfficeApp::Excel => "Microsoft Excel",
            OfficeApp::PowerPoint => "Microsoft PowerPoint",
        }
    }

    pub(crate) fn prog_id(self) -> &'static str {
        match self {
            OfficeApp::Word => "Word.Application",
            OfficeApp::Excel => "Excel.Application",
            OfficeApp::PowerPoint => "PowerPoint.Application",
        }
    }

    /// プロセスの名前
    pub(crate) fn exe(self) -> &'static str {
        match self {
            OfficeApp::Word => "WINWORD.EXE",
            OfficeApp::Excel => "EXCEL.EXE",
            OfficeApp::PowerPoint => "POWERPNT.EXE",
        }
    }

    /// このアプリで開く拡張子（合わせると OFFICE_EXTS になる）
    fn exts(self) -> &'static [&'static str] {
        match self {
            OfficeApp::Word => &["docx", "doc", "docm", "odt", "rtf"],
            OfficeApp::Excel => &["xlsx", "xls", "xlsm", "ods"],
            OfficeApp::PowerPoint => &["pptx", "ppt", "pptm", "odp"],
        }
    }

    fn for_ext(ext: &str) -> Option<OfficeApp> {
        OfficeApp::ALL.into_iter().find(|a| a.exts().contains(&ext))
    }

    /// この PC に入っているか（COM の登録を見る）
    pub(crate) fn installed(self) -> bool {
        // 試し用（debug のときだけ）: PDFAPP_FAKE_OFFICE=Word,PowerPoint のように付けて起動すると、
        // そのアプリが入っているものとして扱う（起動はできないので、LibreOffice へ回るところを試せる）
        #[cfg(debug_assertions)]
        if let Some(v) = std::env::var_os("PDFAPP_FAKE_OFFICE") {
            let me = self.prog_id().trim_end_matches(".Application");
            if v.to_string_lossy().split(',').any(|n| n.trim().eq_ignore_ascii_case(me)) {
                return true;
            }
        }
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Registry::HKEY_CLASSES_ROOT;
            reg::read_sz(HKEY_CLASSES_ROOT, &format!(r"{}\CLSID", self.prog_id())).is_some()
        }
        #[cfg(not(windows))]
        {
            false
        }
    }
}

/// 専用プロファイルに書いておく設定。マクロは動かさず（最高の安全レベル・実行を止める）、
/// 信頼できない参照元のリンクは読まず、更新の確認もしない
const XCU: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Jobs/Jobs/org.openoffice.Office.Jobs:Job['UpdateCheck']/Arguments"><prop oor:name="AutoCheckEnabled" oor:op="fuse"><value>false</value></prop></item>
</oor:items>
"#;
/// 専用プロファイルの設定が入っているかの目印
const XCU_MARK: &str = "DisableMacrosExecution";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeStatus {
    /// LibreOffice の soffice の場所（見つからなければ null）
    libre_office: Option<String>,
    /// Microsoft 365 のアプリ（Word・Excel・PowerPoint のどれか）が入っているか
    office: bool,
    /// 入っている Microsoft 365 のアプリの名前
    office_apps: Vec<&'static str>,
    /// PDF にできる拡張子（入っているものから決まる）
    convertible: Vec<&'static str>,
}

/// 変換に使えるものを調べる
#[tauri::command]
pub fn office_status() -> OfficeStatus {
    let libre = find_soffice();
    let apps: Vec<OfficeApp> = OfficeApp::ALL.into_iter().filter(|a| a.installed()).collect();
    let convertible = OFFICE_EXTS
        .into_iter()
        .filter(|e| libre.is_some() || OfficeApp::for_ext(e).is_some_and(|a| apps.contains(&a)))
        .collect();
    OfficeStatus {
        libre_office: libre.map(|p| files::display_path(&p)),
        office: !apps.is_empty(),
        office_apps: apps.iter().map(|a| a.name()).collect(),
        convertible,
    }
}

/// 受け付けたパスの Office のファイルを PDF にして、新しい文書として開く（保存先は無い）
#[tauri::command]
pub async fn convert_to_pdf(app: AppHandle, path: String, task: u32) -> Result<DocInfo, String> {
    tauri::async_runtime::spawn_blocking(move || convert(&app, &path, task))
        .await
        .map_err(|e| e.to_string())?
}

fn convert(app: &AppHandle, path: &str, task: u32) -> Result<DocInfo, String> {
    // 前の「やめる」の頼みを消してから始める（順番待ちのあいだの頼みは残す）
    pages::task_begin(task);
    let docs = app.state::<Docs>();
    let full = Path::new(path)
        .canonicalize()
        .map_err(|_| "ファイルが見つかりません".to_string())?;
    if !docs.is_allowed(&full) {
        return Err("このファイルは開けません（選ぶか置くかしたファイルだけを開きます）".into());
    }
    let ext = ext_of(&full);
    if !is_office_ext(&ext) {
        return Err("PDF にできるのは Word・Excel・PowerPoint などのファイルです".into());
    }
    let size = full.metadata().map_err(|e| format!("ファイルを読めません: {e}"))?.len();
    if size > files::MAX_FILE {
        return Err("200MB より大きいファイルは PDF にできません".into());
    }
    // 探す順は「Office（COM）→ LibreOffice」
    let com_app = OfficeApp::for_ext(&ext).filter(|a| a.installed());
    let soffice = find_soffice();
    if com_app.is_none() && soffice.is_none() {
        return Err(match OfficeApp::for_ext(&ext) {
            Some(a) if has_office() => format!("このファイルを PDF にするには、{} または LibreOffice が必要です", a.name()),
            _ => NO_CONVERTER.into(),
        });
    }
    let profile = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("lo-profile");
    let session = docs.inner.lock().unwrap().session.clone().ok_or("作業フォルダがありません")?;
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = session.join(format!("convert-{task}-{stamp}"));
    let stem = full
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "document".into());

    let res = (|| {
        let (input, out) = (dir.join("in").join(format!("input.{ext}")), dir.join("out"));
        fs::create_dir_all(input.parent().unwrap()).map_err(|e| format!("作業フォルダを作れません: {e}"))?;
        fs::create_dir_all(&out).map_err(|e| format!("作業フォルダを作れません: {e}"))?;
        // 元のファイルは読むだけ（Word などで開いたままでも読めるように、共有で開いて写す）
        let mut src = files::open_shared(&full).map_err(|e| format!("ファイルを読めません: {e}"))?;
        let mut dst = fs::File::create(&input).map_err(|e| format!("作業フォルダに書けません: {e}"))?;
        io::copy(&mut src, &mut dst).map_err(|e| format!("作業フォルダに写せません: {e}"))?;
        drop(dst);

        let _busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        if pages::task_cancelled(task) {
            return Err("やめました".to_string());
        }
        let pdf = out.join("input.pdf");
        let mut done = false;
        #[cfg(windows)]
        if let Some(kind) = com_app {
            let (start, mut shown, mut aborted) = (Instant::now(), 0, false);
            pages::emit_progress(app, task, 0, LIMIT.as_secs() as usize);
            let r = crate::office_com::run(kind, &input, &pdf, || {
                if pages::task_cancelled(task) {
                    aborted = true;
                    return Err("やめました".into());
                }
                if start.elapsed() >= LIMIT {
                    aborted = true;
                    return Err(format!("{} 秒たっても終わらなかったので止めました", LIMIT.as_secs()));
                }
                let secs = start.elapsed().as_secs() as usize;
                if secs != shown {
                    shown = secs;
                    pages::emit_progress(app, task, secs, LIMIT.as_secs() as usize);
                }
                Ok(())
            });
            match r {
                Ok(()) if is_pdf_file(&pdf) => done = true,
                // やめた・時間切れのときは LibreOffice で試し直さない
                Err(e) if aborted => return Err(e),
                Ok(()) if soffice.is_none() => return Err(NOT_PDF.into()),
                Err(e) if soffice.is_none() => return Err(e),
                // Office で失敗したら LibreOffice で試し直す
                _ => {
                    let _ = fs::remove_file(&pdf);
                }
            }
        }
        #[cfg(not(windows))]
        let _ = com_app;
        if !done {
            let soffice = soffice.as_ref().ok_or(NO_CONVERTER)?;
            prepare_profile(&profile)?;
            pages::emit_progress(app, task, 0, LIMIT.as_secs() as usize);
            run_soffice(app, soffice, &profile, &input, &out, task)?;
            if !is_pdf_file(&pdf) {
                return Err(NOT_PDF.into());
            }
        }
        docs.adopt_work(format!("{}.pdf", files::safe_file_name(&stem)), &pdf)
    })();
    pages::task_begin(task);
    remove_work_dir(&dir);
    res
}

/// 頭が PDF のファイルか
fn is_pdf_file(pdf: &Path) -> bool {
    fs::File::open(pdf)
        .ok()
        .and_then(|f| files::read_exact_at(&f, 0, f.metadata().ok()?.len().min(1024) as usize).ok())
        .is_some_and(|h| files::is_pdf_head(&h))
}

fn ext_of(p: &Path) -> String {
    p.extension().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default()
}

fn is_office_ext(ext: &str) -> bool {
    OFFICE_EXTS.contains(&ext)
}

/// 専用プロファイルを用意する。マクロを止める設定が無ければ書く
/// （LibreOffice は初めて起動したときにプロファイルを作り、この設定を読み込んで残す）
fn prepare_profile(profile: &Path) -> Result<(), String> {
    let user = profile.join("user");
    let xcu = user.join("registrymodifications.xcu");
    let ok = fs::read_to_string(&xcu).map(|s| s.contains(XCU_MARK)).unwrap_or(false);
    if !ok {
        fs::create_dir_all(&user).map_err(|e| format!("LibreOffice の設定フォルダを作れません: {e}"))?;
        fs::write(&xcu, XCU).map_err(|e| format!("LibreOffice の設定を書けません: {e}"))?;
    }
    Ok(())
}

/// soffice を起動して、終わるまで待つ。やめる頼み・120 秒で、起動したもの（と子）を止める
fn run_soffice(app: &AppHandle, soffice: &Path, profile: &Path, input: &Path, out: &Path, task: u32) -> Result<(), String> {
    let mut cmd = Command::new(soffice);
    cmd.arg(format!("-env:UserInstallation={}", file_url(profile)))
        .args(["--headless", "--invisible", "--norestore", "--nologo", "--nodefault", "--nolockcheck"])
        .args(["--convert-to", "pdf", "--outdir"])
        .arg(out)
        .arg(input)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: 黒い窓を出さない
        cmd.creation_flags(0x0800_0000);
    }
    let job = Job::new();
    let mut child = cmd.spawn().map_err(|e| format!("LibreOffice を起動できません: {e}"))?;
    if let Some(j) = &job {
        j.assign(&child);
    }
    let start = Instant::now();
    let mut shown = 0;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(e) => {
                stop(&mut child, &job);
                return Err(format!("LibreOffice の様子を見られません: {e}"));
            }
        }
        if pages::task_cancelled(task) {
            stop(&mut child, &job);
            return Err("やめました".into());
        }
        let secs = start.elapsed().as_secs() as usize;
        if start.elapsed() >= LIMIT {
            stop(&mut child, &job);
            return Err(format!("{} 秒たっても終わらなかったので止めました", LIMIT.as_secs()));
        }
        if secs != shown {
            shown = secs;
            pages::emit_progress(app, task, secs, LIMIT.as_secs() as usize);
        }
        std::thread::sleep(POLL);
    }
    // soffice.exe が終わったあとに子（soffice.bin）が残っていたら止め、終わるまで待つ
    if let Some(j) = &job {
        j.kill();
        j.wait_empty(GONE_WAIT);
    }
    drop(job);
    Ok(())
}

/// 止めたプロセスが本当に終わるまで待つ長さ
const GONE_WAIT: Duration = Duration::from_secs(10);

fn stop(child: &mut Child, job: &Option<Job>) {
    if let Some(j) = job {
        j.kill();
    }
    let _ = child.kill();
    let _ = child.wait();
    // soffice.exe が終わっても、子の soffice.bin はまだ終わりかけのことがある
    if let Some(j) = job {
        j.wait_empty(GONE_WAIT);
    }
}

/// 作業フォルダを消す。止めたばかりのプロセスがファイルを開いたままのことがあるので、少し試し直す
fn remove_work_dir(dir: &Path) {
    let start = Instant::now();
    while fs::remove_dir_all(dir).is_err() && dir.exists() && start.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// パスを file:/// の URL にする（日本語や空白は %XX に）
fn file_url(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let mut url = String::from("file:///");
    for b in s.trim_start_matches('/').bytes() {
        if b.is_ascii_alphanumeric() || b"-._~/:".contains(&b) {
            url.push(b as char);
        } else {
            url.push_str(&format!("%{b:02X}"));
        }
    }
    url
}

// ---------------------------------------------------------------- 探す

/// LibreOffice の soffice を探す（Windows はレジストリ → Program Files の順）
fn find_soffice() -> Option<PathBuf> {
    // 試し用（debug のときだけ）: PDFAPP_NO_LIBRE を付けて起動すると、LibreOffice が無いときを試せる
    #[cfg(debug_assertions)]
    if std::env::var_os("PDFAPP_NO_LIBRE").is_some() {
        return None;
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Registry::HKEY_LOCAL_MACHINE;
        if let Some(dir) = reg::read_sz(HKEY_LOCAL_MACHINE, r"SOFTWARE\LibreOffice\UNO\InstallPath") {
            let p = PathBuf::from(dir).join("soffice.exe");
            if p.is_file() {
                return Some(p);
            }
        }
        for var in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(base) = std::env::var_os(var) {
                let p = PathBuf::from(base).join(r"LibreOffice\program\soffice.exe");
                if p.is_file() {
                    return Some(p);
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        ["/Applications/LibreOffice.app/Contents/MacOS/soffice", "/usr/bin/soffice", "/usr/local/bin/soffice"]
            .iter()
            .map(PathBuf::from)
            .find(|p| p.is_file())
    }
}

/// Microsoft 365 のアプリ（Word・Excel・PowerPoint のどれか）が入っているか
fn has_office() -> bool {
    OfficeApp::ALL.into_iter().any(OfficeApp::installed)
}

#[cfg(windows)]
mod reg {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY, RRF_RT_REG_SZ};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    /// キーの既定の値（文字列）を読む
    pub fn read_sz(root: HKEY, key: &str) -> Option<String> {
        let k = wide(key);
        let mut len: u32 = 0;
        // SAFETY: 大きさだけを聞く（書き込み先は渡さない）
        let r = unsafe { RegGetValueW(root, k.as_ptr(), null(), RRF_RT_REG_SZ, null_mut(), null_mut(), &mut len) };
        if r != 0 || len == 0 {
            return None;
        }
        let mut buf = vec![0u16; len as usize / 2 + 1];
        let mut cap = (buf.len() * 2) as u32;
        // SAFETY: buf は cap バイトある
        let r = unsafe { RegGetValueW(root, k.as_ptr(), null(), RRF_RT_REG_SZ, null_mut(), buf.as_mut_ptr().cast(), &mut cap) };
        if r != 0 {
            return None;
        }
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..n]))
    }
}

// ---------------------------------------------------------------- 起動したものを止める

/// 起動した soffice とその子をまとめて止めるための Job（Windows）。閉じると中のプロセスも止まる
#[cfg(windows)]
struct Job(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Job {
    fn new() -> Option<Job> {
        use windows_sys::Win32::System::JobObjects::*;
        // SAFETY: 名前の無い Job を作り、閉じたら中を止めるように設定する
        unsafe {
            let h = CreateJobObjectW(null(), null());
            if h.is_null() {
                return None;
            }
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            Some(Job(h))
        }
    }

    fn assign(&self, child: &Child) {
        use std::os::windows::io::AsRawHandle;
        // SAFETY: 自分が起動した子のハンドル
        unsafe {
            windows_sys::Win32::System::JobObjects::AssignProcessToJobObject(self.0, child.as_raw_handle() as _);
        }
    }

    fn kill(&self) {
        // SAFETY: 自分で作った Job
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1);
        }
    }

    /// Job の中のプロセスが 1 つも無くなるまで待つ（最長 limit）。
    /// 止める頼みは非同期で、すぐには終わらない。終わる前は作業フォルダのファイルが開いたままで消せない
    fn wait_empty(&self, limit: Duration) {
        use windows_sys::Win32::System::JobObjects::*;
        let start = Instant::now();
        loop {
            let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            // SAFETY: 自分で作った Job の数を、同じ大きさの入れ物に読む
            let ok = unsafe {
                QueryInformationJobObject(
                    self.0,
                    JobObjectBasicAccountingInformation,
                    &mut info as *mut _ as *mut core::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 || info.ActiveProcesses == 0 || start.elapsed() >= limit {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: 自分で作った Job を 1 度だけ閉じる
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
use std::ptr::null;

/// Windows 以外では Job を使わない（子だけを止める）
#[cfg(not(windows))]
struct Job;

#[cfg(not(windows))]
impl Job {
    fn new() -> Option<Job> {
        None
    }
    fn assign(&self, _: &Child) {}
    fn kill(&self) {}
    fn wait_empty(&self, _: Duration) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_url_escapes() {
        assert_eq!(file_url(Path::new(r"C:\Users\a b\lo-profile")), "file:///C:/Users/a%20b/lo-profile");
        assert_eq!(file_url(Path::new(r"C:\ユ")), "file:///C:/%E3%83%A6");
        assert_eq!(file_url(Path::new("/Users/x/lo")), "file:///Users/x/lo");
    }

    #[test]
    fn office_exts() {
        assert!(is_office_ext("docx") && is_office_ext("xls") && is_office_ext("pptx"));
        assert!(!is_office_ext("pdf") && !is_office_ext("png") && !is_office_ext(""));
        assert_eq!(ext_of(Path::new("a/B.DOCX")), "docx");
    }

    // 拡張子は、どれか 1 つの Office のアプリにだけ割り当たる
    #[test]
    fn every_ext_has_one_app() {
        for e in OFFICE_EXTS {
            let n = OfficeApp::ALL.iter().filter(|a| a.exts().contains(&e)).count();
            assert_eq!(n, 1, "{e}");
        }
        let total: usize = OfficeApp::ALL.iter().map(|a| a.exts().len()).sum();
        assert_eq!(total, OFFICE_EXTS.len());
        assert_eq!(OfficeApp::for_ext("pptm"), Some(OfficeApp::PowerPoint));
        assert_eq!(OfficeApp::for_ext("pdf"), None);
    }

    #[test]
    fn profile_gets_macro_settings() {
        let dir = std::env::temp_dir().join(format!("pdfapp-lo-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        prepare_profile(&dir).unwrap();
        let s = fs::read_to_string(dir.join("user/registrymodifications.xcu")).unwrap();
        assert!(s.contains("MacroSecurityLevel") && s.contains(XCU_MARK));
        // 目印の無い設定は書き直す
        fs::write(dir.join("user/registrymodifications.xcu"), "<x/>").unwrap();
        prepare_profile(&dir).unwrap();
        assert!(fs::read_to_string(dir.join("user/registrymodifications.xcu")).unwrap().contains(XCU_MARK));
        let _ = fs::remove_dir_all(&dir);
    }
}
