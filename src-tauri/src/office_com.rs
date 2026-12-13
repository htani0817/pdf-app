//! Microsoft 365 のアプリ（Microsoft Word・Microsoft Excel・Microsoft PowerPoint）に COM で頼んで PDF にする
//! （段 6 の続き。Windows だけ）。
//!
//! 作業フォルダに写したファイルを、Office のアプリで「読み取り専用・マクロを動かさない・確認の窓を出さない」で開き、
//! PDF に書き出す。COM の呼び出しは止まることがあるので別のスレッドで行い、呼んだ側は 100 ms ごとに
//! 「やめる」と 120 秒を見る（`check`）。
//! 止めるときに終わらせるのは、この変換のために起動した Office のプロセスだけ。前から動いていた Office は、
//! 利用者が使っているかもしれないので、閉じも止めもしない。

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

use crate::convert::OfficeApp;

/// 終わったか・やめるように頼まれたかを見る間隔
const POLL: Duration = Duration::from_millis(100);
/// 止めたあと、変換のスレッドが片付けを終えるのを待つ長さ
const SETTLE: Duration = Duration::from_secs(10);
/// パスワードの掛かったファイルで、パスワードを聞く窓を出させないための仮のパスワード
/// （掛かっていないファイルでは使われない。掛かっていれば、聞かれずに開けないで終わる）
const NO_PASSWORD: &str = "pdf-app-no-password";

enum Msg {
    /// Office を起動した（この変換のために起動したプロセスなら、その印）
    Started(Option<Arc<proc::Proc>>),
    Done(Result<(), String>),
}

/// `input` を `pdf` に書き出す。`check` が Err を返したら止めて、その Err を返す
pub(crate) fn run(
    kind: OfficeApp,
    input: &Path,
    pdf: &Path,
    mut check: impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let (input, pdf, flag) = (input.to_path_buf(), pdf.to_path_buf(), stop.clone());
    std::thread::spawn(move || worker(kind, &input, &pdf, &flag, &tx));
    let mut ours: Option<Arc<proc::Proc>> = None;
    loop {
        match rx.recv_timeout(POLL) {
            Ok(Msg::Started(p)) => ours = p,
            Ok(Msg::Done(res)) => return res,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Some(p) = &ours {
                    p.kill();
                }
                return Err(format!("{} での変換が途中で止まりました", kind.name()));
            }
        }
        if let Err(e) = check() {
            stop.store(true, Ordering::SeqCst);
            // この変換のために起動した Office なら止める（呼び出し中の COM はすぐ失敗して、スレッドが片付ける）。
            // 前から動いていた Office には手を出さない（スレッドは終わったら自分で閉じる）
            if let Some(p) = &ours {
                p.kill();
                let _ = rx.recv_timeout(SETTLE);
            }
            return Err(e);
        }
    }
}

/// 変換のスレッド。COM の準備から Office の片付けまで
fn worker(kind: OfficeApp, input: &Path, pdf: &Path, stop: &AtomicBool, tx: &mpsc::Sender<Msg>) {
    // SAFETY: このスレッドで COM を使う準備（MTA。Office は別のプロセスなので、どちらの方式でも呼べる）
    if unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_err() {
        let _ = tx.send(Msg::Done(Err("COM を使う準備ができません".into())));
        return;
    }
    let mut ours: Option<Arc<proc::Proc>> = None;
    let res = (|| {
        let before = proc::pids(kind.exe());
        let app = com::Obj::create(kind.prog_id()).map_err(|e| format!("{} を起動できません（{e}）", kind.name()))?;
        // 起動の前に無かったプロセスが 1 つだけ増えていれば、それがこの変換のための Office
        let new: Vec<u32> = proc::pids(kind.exe()).difference(&before).copied().collect();
        if let [pid] = new[..] {
            ours = proc::Proc::open(pid).map(Arc::new);
        }
        let _ = tx.send(Msg::Started(ours.clone()));
        let r = export(kind, &app, ours.is_some(), input, pdf, stop);
        if ours.is_some() {
            let _ = match kind {
                OfficeApp::Word => app.call("Quit", &[com::Arg::I4(0)]), // wdDoNotSaveChanges
                _ => app.call("Quit", &[]),
            };
        }
        r
    })();
    // ここまでで COM のオブジェクトはすべて手放している
    // SAFETY: 上の CoInitializeEx と対になる
    unsafe { CoUninitialize() };
    if let Some(p) = &ours {
        // Quit で終わらなければ止める（見えない Office を残さない）
        p.wait_or_kill(SETTLE);
    }
    let _ = tx.send(Msg::Done(res));
}

/// アプリ全体の設定を変え、終わったら戻す（前から動いていた Office を借りたときだけ戻す。
/// PowerPoint は 1 つしか動かないので、利用者の PowerPoint を借りることがある）
struct Settings<'a> {
    app: &'a com::Obj,
    restore: bool,
    saved: Vec<(&'static str, com::Value)>,
}

impl Settings<'_> {
    fn set(&mut self, name: &'static str, arg: com::Arg) {
        if self.restore {
            match self.app.get(name) {
                Ok(v) => self.saved.push((name, v)),
                // 戻せない設定は変えない
                Err(_) => return,
            }
        }
        let _ = self.app.put(name, arg);
    }
}

impl Drop for Settings<'_> {
    fn drop(&mut self) {
        for (name, v) in self.saved.drain(..).rev() {
            let arg = match v {
                com::Value::Int(n) => com::Arg::I4(n as i32),
                com::Value::Bool(b) => com::Arg::Bool(b),
                _ => continue,
            };
            let _ = self.app.put(name, arg);
        }
    }
}

/// 開いて PDF に書き出し、閉じる（保存はしない）。ours はこの変換のために起動した Office か
fn export(kind: OfficeApp, app: &com::Obj, ours: bool, input: &Path, pdf: &Path, stop: &AtomicBool) -> Result<(), String> {
    use com::Arg::{Bool, Missing, Str, I4};
    let mut set = Settings { app, restore: !ours, saved: Vec::new() };
    let (inp, out) = (input.to_string_lossy().to_string(), pdf.to_string_lossy().to_string());
    let fail = |e: String| format!("{} で PDF にできませんでした（{e}）", kind.name());
    let stopped = || -> Result<(), String> {
        if stop.load(Ordering::SeqCst) {
            Err("やめました".into())
        } else {
            Ok(())
        }
    };
    // マクロを動かさない（msoAutomationSecurityForceDisable）。失敗しても続ける（読み取り専用で開くので保存もしない）
    set.set("AutomationSecurity", I4(3));
    stopped()?;
    match kind {
        OfficeApp::Word => {
            set.set("DisplayAlerts", I4(0)); // wdAlertsNone
            let docs = app.get("Documents").and_then(com::Value::obj).map_err(fail)?;
            // Open(FileName, ConfirmConversions, ReadOnly, AddToRecentFiles, PasswordDocument, PasswordTemplate,
            //      Revert, WritePasswordDocument, WritePasswordTemplate, Format, Encoding, Visible, OpenAndRepair,
            //      DocumentDirection, NoEncodingDialog)
            let doc = docs
                .call(
                    "Open",
                    &[
                        Str(&inp), Bool(false), Bool(true), Bool(false), Str(NO_PASSWORD), Missing,
                        Missing, Missing, Missing, Missing, Missing, Bool(false), Bool(false),
                        Missing, Bool(true),
                    ],
                )
                .and_then(com::Value::obj)
                .map_err(fail)?;
            // ExportAsFixedFormat(OutputFileName, ExportFormat=wdExportFormatPDF, OpenAfterExport, OptimizeFor=印刷,
            //      Range=文書全体, From, To, Item=本文, IncludeDocProps, KeepIRM, CreateBookmarks=見出し,
            //      DocStructureTags, BitmapMissingFonts, UseISO19005_1)
            let r = stopped().and_then(|_| {
                doc.call(
                    "ExportAsFixedFormat",
                    &[
                        Str(&out), I4(17), Bool(false), I4(0), I4(0), Missing, Missing, I4(0), Bool(true),
                        Bool(true), I4(1), Bool(true), Bool(true), Bool(false),
                    ],
                )
                .map(drop)
                .map_err(fail)
            });
            let _ = doc.call("Close", &[I4(0)]); // wdDoNotSaveChanges
            r
        }
        OfficeApp::Excel => {
            set.set("DisplayAlerts", Bool(false));
            set.set("AskToUpdateLinks", Bool(false));
            set.set("ScreenUpdating", Bool(false));
            set.set("EnableEvents", Bool(false));
            let books = app.get("Workbooks").and_then(com::Value::obj).map_err(fail)?;
            // Open(Filename, UpdateLinks=しない, ReadOnly, Format, Password, WriteResPassword,
            //      IgnoreReadOnlyRecommended, Origin, Delimiter, Editable, Notify, Converter, AddToMru)
            let book = books
                .call(
                    "Open",
                    &[
                        Str(&inp), I4(0), Bool(true), Missing, Str(NO_PASSWORD), Missing, Bool(true),
                        Missing, Missing, Bool(false), Bool(false), Missing, Bool(false),
                    ],
                )
                .and_then(com::Value::obj)
                .map_err(fail)?;
            // ブック全体を書き出す。ExportAsFixedFormat(Type=xlTypePDF, Filename, Quality=標準,
            //      IncludeDocProperties, IgnorePrintAreas, From, To, OpenAfterPublish)
            let r = stopped().and_then(|_| {
                book.call(
                    "ExportAsFixedFormat",
                    &[I4(0), Str(&out), I4(0), Bool(true), Bool(false), Missing, Missing, Bool(false)],
                )
                .map(drop)
                .map_err(fail)
            });
            let _ = book.call("Close", &[Bool(false)]);
            r
        }
        OfficeApp::PowerPoint => {
            set.set("DisplayAlerts", I4(1)); // ppAlertsNone
            let list = app.get("Presentations").and_then(com::Value::obj).map_err(fail)?;
            // Open(FileName, ReadOnly=msoTrue, Untitled=msoFalse, WithWindow=msoFalse)
            let pres = list
                .call("Open", &[Str(&inp), I4(-1), I4(0), I4(0)])
                .and_then(com::Value::obj)
                .map_err(fail)?;
            // SaveAs(FileName, FileFormat=ppSaveAsPDF)
            let r = stopped().and_then(|_| pres.call("SaveAs", &[Str(&out), I4(32)]).map(drop).map_err(fail));
            let _ = pres.call("Close", &[]);
            r
        }
    }
}

// ---------------------------------------------------------------- COM（IDispatch）を名前で呼ぶ

pub(crate) mod com {
    use std::mem::ManuallyDrop;
    use std::ptr::null_mut;
    use std::time::Duration;

    use windows::core::{BSTR, GUID, HSTRING, PCWSTR};
    use windows::Win32::Foundation::VARIANT_BOOL;
    use windows::Win32::System::Com::{
        CLSIDFromProgID, CoCreateInstance, IDispatch, CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, DISPATCH_FLAGS,
        DISPATCH_METHOD, DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS, EXCEPINFO,
    };
    use windows::Win32::System::Ole::DISPID_PROPERTYPUT;
    use windows::Win32::System::Variant::{
        VariantClear, VARIANT, VT_BOOL, VT_BSTR, VT_DISPATCH, VT_EMPTY, VT_ERROR, VT_I2, VT_I4, VT_INT,
    };

    const LOCALE_USER_DEFAULT: u32 = 0x0400;
    /// 引数を省いたことを表す値
    const DISP_E_PARAMNOTFOUND: i32 = 0x8002_0004u32 as i32;
    /// Office が忙しくて呼び出しを断ったとき（少し待って呼び直す）
    const RPC_E_CALL_REJECTED: i32 = 0x8001_0001u32 as i32;
    const RPC_E_SERVERCALL_RETRYLATER: i32 = 0x8001_010Au32 as i32;
    /// 忙しいときに呼び直す回数と間隔（合わせて最大 10 秒）
    const RETRY: (u32, Duration) = (40, Duration::from_millis(250));

    pub enum Arg<'a> {
        Str(&'a str),
        I4(i32),
        Bool(bool),
        /// 省く（既定の値を使ってもらう）
        Missing,
    }

    #[derive(Debug)]
    // 文字列は今はテストでだけ読む
    #[cfg_attr(not(test), allow(dead_code))]
    pub enum Value {
        Obj(Obj),
        Str(String),
        Int(i64),
        Bool(bool),
        Empty,
    }

    impl Value {
        pub fn obj(self) -> Result<Obj, String> {
            match self {
                Value::Obj(o) => Ok(o),
                _ => Err("オブジェクトが返りませんでした".into()),
            }
        }
    }

    #[derive(Debug)]
    pub struct Obj(IDispatch);

    impl Obj {
        /// ProgID（Word.Application など）から作る
        pub fn create(prog_id: &str) -> Result<Obj, String> {
            // SAFETY: COM の準備はこのスレッドで済ませてある（呼ぶ側の責任）
            unsafe {
                let clsid = CLSIDFromProgID(&HSTRING::from(prog_id)).map_err(|e| hr_text(&e))?;
                let d: IDispatch =
                    CoCreateInstance(&clsid, None, CLSCTX_LOCAL_SERVER | CLSCTX_INPROC_SERVER).map_err(|e| hr_text(&e))?;
                Ok(Obj(d))
            }
        }

        /// メソッドを呼ぶ（引数付きのプロパティもこれで読める）
        pub fn call(&self, name: &str, args: &[Arg]) -> Result<Value, String> {
            self.invoke(name, DISPATCH_FLAGS(DISPATCH_METHOD.0 | DISPATCH_PROPERTYGET.0), args, false)
        }

        pub fn get(&self, name: &str) -> Result<Value, String> {
            self.invoke(name, DISPATCH_PROPERTYGET, &[], false)
        }

        pub fn put(&self, name: &str, arg: Arg) -> Result<(), String> {
            self.invoke(name, DISPATCH_PROPERTYPUT, &[arg], true).map(drop)
        }

        fn id(&self, name: &str) -> Result<i32, String> {
            let w: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
            let names = [PCWSTR(w.as_ptr())];
            let mut id = 0;
            // SAFETY: 名前 1 つと、受け取り 1 つ
            unsafe { self.0.GetIDsOfNames(&GUID::zeroed(), names.as_ptr(), 1, LOCALE_USER_DEFAULT, &mut id) }
                .map_err(|e| format!("{name} がありません（{}）", hr_text(&e)))?;
            Ok(id)
        }

        fn invoke(&self, name: &str, flags: DISPATCH_FLAGS, args: &[Arg], put: bool) -> Result<Value, String> {
            let id = self.id(name)?;
            // IDispatch の引数は後ろから並べる
            let mut vars: Vec<VARIANT> = args.iter().rev().map(to_variant).collect();
            let mut named = DISPID_PROPERTYPUT;
            let params = DISPPARAMS {
                rgvarg: if vars.is_empty() { null_mut() } else { vars.as_mut_ptr() },
                rgdispidNamedArgs: if put { &mut named } else { null_mut() },
                cArgs: vars.len() as u32,
                cNamedArgs: put as u32,
            };
            let mut tries = 0;
            let res = loop {
                let mut out = VARIANT::default();
                let mut ex = EXCEPINFO::default();
                // SAFETY: params の中身（vars・named）はこの関数の終わりまで生きている
                let r = unsafe {
                    self.0.Invoke(id, &GUID::zeroed(), LOCALE_USER_DEFAULT, flags, &params, Some(&mut out as *mut _), Some(&mut ex as *mut _), None)
                };
                let desc = take_excep(&mut ex);
                match r {
                    Ok(()) => break Ok(from_variant(out)),
                    Err(e) if [RPC_E_CALL_REJECTED, RPC_E_SERVERCALL_RETRYLATER].contains(&e.code().0) && tries < RETRY.0 => {
                        tries += 1;
                        std::thread::sleep(RETRY.1);
                    }
                    Err(e) => break Err(format!("{name}: {}", desc.unwrap_or_else(|| hr_text(&e)))),
                }
            };
            for v in &mut vars {
                // SAFETY: to_variant で作った値（BSTR はここで放す）
                let _ = unsafe { VariantClear(v) };
            }
            res
        }
    }

    fn hr_text(e: &windows::core::Error) -> String {
        let m = e.message();
        let m = m.trim();
        if m.is_empty() {
            format!("0x{:08X}", e.code().0)
        } else {
            format!("{m} 0x{:08X}", e.code().0)
        }
    }

    /// 例外の説明を取り出し、文字列を放す
    fn take_excep(ex: &mut EXCEPINFO) -> Option<String> {
        // SAFETY: Invoke が入れた BSTR（入っていなければ空）を 1 度だけ取り出す
        unsafe {
            let _ = ManuallyDrop::take(&mut ex.bstrSource);
            let _ = ManuallyDrop::take(&mut ex.bstrHelpFile);
            let d = ManuallyDrop::take(&mut ex.bstrDescription).to_string();
            let d = d.trim().to_string();
            (!d.is_empty()).then_some(d)
        }
    }

    fn to_variant(a: &Arg) -> VARIANT {
        let mut v = VARIANT::default();
        // SAFETY: 空の VARIANT に、型と値を 1 組だけ書く
        unsafe {
            let inner = &mut *v.Anonymous.Anonymous;
            match a {
                Arg::Str(s) => {
                    inner.vt = VT_BSTR;
                    inner.Anonymous.bstrVal = ManuallyDrop::new(BSTR::from(*s));
                }
                Arg::I4(n) => {
                    inner.vt = VT_I4;
                    inner.Anonymous.lVal = *n;
                }
                Arg::Bool(b) => {
                    inner.vt = VT_BOOL;
                    inner.Anonymous.boolVal = VARIANT_BOOL(if *b { -1 } else { 0 });
                }
                Arg::Missing => {
                    inner.vt = VT_ERROR;
                    inner.Anonymous.scode = DISP_E_PARAMNOTFOUND;
                }
            }
        }
        v
    }

    fn from_variant(mut v: VARIANT) -> Value {
        // SAFETY: vt を見てから、その型の値だけを読む。オブジェクトは取り出して空にしてから放す
        unsafe {
            let inner = &mut *v.Anonymous.Anonymous;
            let vt = inner.vt;
            let val = if vt == VT_DISPATCH {
                let d = ManuallyDrop::take(&mut inner.Anonymous.pdispVal);
                inner.vt = VT_EMPTY;
                d.map_or(Value::Empty, |d| Value::Obj(Obj(d)))
            } else if vt == VT_BSTR {
                Value::Str((*inner.Anonymous.bstrVal).to_string())
            } else if vt == VT_BOOL {
                Value::Bool(inner.Anonymous.boolVal.0 != 0)
            } else if vt == VT_I4 || vt == VT_INT {
                Value::Int(inner.Anonymous.lVal as i64)
            } else if vt == VT_I2 {
                Value::Int(inner.Anonymous.iVal as i64)
            } else {
                Value::Empty
            };
            let _ = VariantClear(&mut v);
            val
        }
    }
}

// ---------------------------------------------------------------- プロセス

pub(crate) mod proc {
    use std::collections::HashSet;
    use std::time::Duration;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    /// 名前が exe のプロセスの ID（大文字・小文字は区別しない）
    pub fn pids(exe: &str) -> HashSet<u32> {
        let mut set = HashSet::new();
        // SAFETY: 一覧を撮って読み、閉じる
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return set;
            }
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut e) != 0;
            while ok {
                let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                if String::from_utf16_lossy(&e.szExeFile[..n]).eq_ignore_ascii_case(exe) {
                    set.insert(e.th32ProcessID);
                }
                ok = Process32NextW(snap, &mut e) != 0;
            }
            CloseHandle(snap);
        }
        set
    }

    /// この変換のために起動したプロセス。開いておくので、ID が別のプロセスに使い回されることはない
    #[derive(Debug)]
    pub struct Proc(HANDLE);

    // SAFETY: プロセスのハンドルはどのスレッドからでも使える
    unsafe impl Send for Proc {}
    unsafe impl Sync for Proc {}

    impl Proc {
        pub fn open(pid: u32) -> Option<Proc> {
            // SAFETY: 止めると待つだけの権限で開く
            let h = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, pid) };
            (!h.is_null()).then_some(Proc(h))
        }

        pub fn kill(&self) {
            // SAFETY: 自分で開いたハンドル
            unsafe {
                TerminateProcess(self.0, 1);
                WaitForSingleObject(self.0, 5000);
            }
        }

        /// limit まで終わるのを待ち、終わらなければ止める
        pub fn wait_or_kill(&self, limit: Duration) {
            // SAFETY: 自分で開いたハンドル
            if unsafe { WaitForSingleObject(self.0, limit.as_millis() as u32) } != WAIT_OBJECT_0 {
                self.kill();
            }
        }
    }

    impl Drop for Proc {
        fn drop(&mut self) {
            // SAFETY: 自分で開いたハンドルを 1 度だけ閉じる
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::com::{Arg, Obj, Value};
    use super::*;

    /// テストのスレッドで COM を使えるようにする
    fn com_init() {
        // SAFETY: テストのスレッドごとに 1 度（2 度目は S_FALSE で害はない）
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    }

    // Office の無い PC でも、名前で呼ぶ仕組み（引数・プロパティの読み書き・オブジェクトの受け取り）を
    // Windows に入っている COM（Scripting.Dictionary・Shell.Application）で確かめる
    #[test]
    fn dispatch_by_name() {
        com_init();
        let d = Obj::create("Scripting.Dictionary").expect("Scripting.Dictionary");
        d.put("CompareMode", Arg::I4(1)).unwrap(); // 大文字・小文字を区別しない
        d.call("Add", &[Arg::Str("キー"), Arg::Bool(true)]).unwrap();
        d.call("Add", &[Arg::Str("Two"), Arg::I4(2)]).unwrap();
        assert!(matches!(d.get("Count").unwrap(), Value::Int(2)));
        assert!(matches!(d.call("Exists", &[Arg::Str("two")]).unwrap(), Value::Bool(true)));
        assert!(matches!(d.call("Item", &[Arg::Str("TWO")]).unwrap(), Value::Int(2)));
        // 無い名前はエラーで返る（落ちない）
        assert!(d.call("NoSuchMethod", &[]).is_err());
        // 同じキーを 2 度足すと、説明付きのエラーで返る
        assert!(d.call("Add", &[Arg::Str("キー"), Arg::Missing]).is_err());

        let shell = Obj::create("Shell.Application").expect("Shell.Application");
        let dir = std::env::temp_dir();
        let folder = shell.call("NameSpace", &[Arg::Str(&dir.to_string_lossy())]).unwrap().obj().unwrap();
        let Value::Str(title) = folder.get("Title").unwrap() else { panic!("Title が文字列でない") };
        assert!(!title.is_empty());
    }

    // Office の無い PC では、変換のスレッドが「起動できません」を返して終わる（止まったままにならない）
    #[test]
    fn run_without_office_returns() {
        if OfficeApp::Word.installed() {
            return;
        }
        let dir = std::env::temp_dir();
        let r = run(OfficeApp::Word, &dir.join("none.docx"), &dir.join("none.pdf"), || Ok(()));
        assert!(r.unwrap_err().contains("Microsoft Word を起動できません"));
    }

    #[test]
    fn unknown_prog_id() {
        com_init();
        assert!(Obj::create("PdfApp.NoSuchThing").is_err());
    }

    // 起動したプロセスを、増えた ID で見つけて止められる
    #[test]
    fn find_and_kill_new_process() {
        use std::os::windows::process::CommandExt;
        let before = proc::pids("PING.EXE");
        let mut child = std::process::Command::new("ping")
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap();
        let new: Vec<u32> = proc::pids("ping.exe").difference(&before).copied().collect();
        assert!(new.contains(&child.id()));
        let p = proc::Proc::open(child.id()).unwrap();
        p.wait_or_kill(Duration::from_millis(200));
        assert!(child.wait().is_ok());
        assert!(!proc::pids("PING.EXE").contains(&child.id()));
    }
}
