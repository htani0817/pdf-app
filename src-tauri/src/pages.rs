//! ページの組み替え・分割・結合。
//!
//! ページの中身（画像や文字のストリーム）は読み直さず、元のファイルのバイトをそのまま写す。
//! メモリに持つのは PDF の木（辞書）だけで、ストリームの中身は持たない。
//! 元のファイルは memmap で開き、書き出しは作業フォルダや保存先へ少しずつ書く。

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use lopdf::xref::XrefEntry;
use lopdf::{Dictionary, Document, LoadOptions, Object, ObjectId, Writer};
use memmap2::Mmap;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::files::{self, DocInfo, Docs};

/// 読み込みのときに、ストリームの中身の長さを入れておく私的なキー（書き出す前に外す）
const KEY_LEN: &[u8] = b"__pdfapp_len";
/// 進み具合を画面に知らせる間隔
const TICK: Duration = Duration::from_millis(120);
/// やめるように頼まれた処理の番号
static CANCELLED: Mutex<Vec<u32>> = Mutex::new(Vec::new());

// ---------------------------------------------------------------- 読み込み

/// 読み込んだ元の文書
struct Source {
    map: Mmap,
    /// %PDF- の位置。lopdf の位置（xref のオフセット）はここからの相対
    base: usize,
    doc: Document,
    /// ページの順（0 から）に、ページの辞書の番号
    pages: Vec<ObjectId>,
    page_set: HashSet<ObjectId>,
}

/// 読み込みのときに、ストリームの中身を捨てる（長さだけ覚えておく）。
/// ObjStm と XRef は lopdf が中を読むので残す
fn drop_contents(id: (u32, u16), obj: &mut Object) -> Option<((u32, u16), Object)> {
    if let Object::Stream(s) = obj {
        if !(s.dict.has_type(b"ObjStm") || s.dict.has_type(b"XRef")) {
            if s.start_position.is_some() {
                // 長さが読めなかったもの。lopdf が後から中身を読み直さないようにする
                s.start_position = None;
            } else {
                s.dict.set(KEY_LEN, Object::Integer(s.content.len() as i64));
            }
            s.content = Vec::new();
        }
    }
    // ObjStm の中のオブジェクトは返した値が使われ、ほかは書き換えた obj が使われる
    Some((id, obj.clone()))
}

fn load(file: &File) -> Result<Source, String> {
    // SAFETY: 読むだけ。ほかのアプリが同じファイルを縮めると読めなくなるが、
    // 版は作業フォルダか、開いた元のファイル（共有の読み書きを許している）にある
    let map = unsafe { Mmap::map(file) }.map_err(|e| format!("ファイルを読めません: {e}"))?;
    let base = map
        .windows(5)
        .position(|w| w == b"%PDF-")
        .ok_or("PDF として読めませんでした")?;
    let opts = LoadOptions { filter: Some(drop_contents), ..Default::default() };
    let doc = Document::load_mem_with_options(&map, opts)
        .map_err(|e| format!("PDF の作りを読めませんでした: {e}"))?;
    if doc.trailer.get(b"Encrypt").is_ok() {
        return Err("鍵の掛かった PDF です。先に鍵を外してください".into());
    }
    let pages: Vec<ObjectId> = doc.page_iter().collect();
    if pages.is_empty() {
        return Err("ページが見つかりませんでした".into());
    }
    let page_set = pages.iter().copied().collect();
    Ok(Source { map, base, doc, pages, page_set })
}

fn is_ws(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\n' | b'\r' | 0x0c | 0)
}

fn at(b: &[u8], i: usize, pat: &[u8]) -> bool {
    b.get(i..).is_some_and(|s| s.starts_with(pat))
}

/// 空白とコメントを読み飛ばす
fn skip_ws(b: &[u8], mut i: usize) -> usize {
    loop {
        while i < b.len() && is_ws(b[i]) {
            i += 1;
        }
        if i < b.len() && b[i] == b'%' {
            while i < b.len() && b[i] != b'\n' && b[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        return i;
    }
}

/// ( で始まる文字列を読み飛ばす（\ の後の 1 文字と、入れ子の括弧を数える）
fn skip_string(b: &[u8], mut i: usize) -> Option<usize> {
    let mut depth = 0usize;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'(' => {
                depth += 1;
                i += 1;
            }
            b')' => {
                depth = depth.checked_sub(1)?;
                i += 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => i += 1,
        }
    }
    None
}

/// << で始まる辞書を読み飛ばす
fn skip_dict(b: &[u8], mut i: usize) -> Option<usize> {
    let mut depth = 0usize;
    while i < b.len() {
        match b[i] {
            b'<' if b.get(i + 1) == Some(&b'<') => {
                depth += 1;
                i += 2;
            }
            b'>' if b.get(i + 1) == Some(&b'>') => {
                depth = depth.checked_sub(1)?;
                i += 2;
                if depth == 0 {
                    return Some(i);
                }
            }
            b'<' => {
                // 16 進の文字列
                while i < b.len() && b[i] != b'>' {
                    i += 1;
                }
                i += 1;
            }
            b'(' => i = skip_string(b, i)?,
            b'%' => {
                while i < b.len() && b[i] != b'\n' && b[i] != b'\r' {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    None
}

/// 「N G obj << ... >> stream」の後の、中身の始まり
fn data_start(b: &[u8], off: usize) -> Option<usize> {
    let mut i = skip_ws(b, off);
    for _ in 0..2 {
        let s = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == s {
            return None;
        }
        i = skip_ws(b, i);
    }
    if !at(b, i, b"obj") {
        return None;
    }
    i = skip_ws(b, i + 3);
    if !at(b, i, b"<<") {
        return None;
    }
    i = skip_ws(b, skip_dict(b, i)?);
    if !at(b, i, b"stream") {
        return None;
    }
    i += 6;
    while i < b.len() && (b[i] == b' ' || b[i] == b'\t') {
        i += 1;
    }
    if at(b, i, b"\r\n") {
        i += 2;
    } else if at(b, i, b"\n") || at(b, i, b"\r") {
        i += 1;
    }
    Some(i)
}

/// 長さの分からないストリームの終わりを、endstream を探して決める
fn find_end(b: &[u8], start: usize) -> Option<usize> {
    let rel = b.get(start..)?.windows(9).position(|w| w == b"endstream")?;
    let mut end = start + rel;
    if end > start && b[end - 1] == b'\n' {
        end -= 1;
    }
    if end > start && b[end - 1] == b'\r' {
        end -= 1;
    }
    Some(end - start)
}

impl Source {
    /// ストリームの中身の、元のファイルでの位置（始まり, 長さ）
    fn span(&self, id: ObjectId, dict: &Dictionary) -> Result<(usize, usize), String> {
        let bad = || format!("ストリーム {} の中身の場所が分かりませんでした", id.0);
        let off = match self.doc.reference_table.get(id.0) {
            Some(XrefEntry::Normal { offset, .. }) => *offset as usize,
            _ => return Err(bad()),
        };
        let b = &self.map[self.base..];
        let start = data_start(b, off).ok_or_else(bad)?;
        let len = match dict.get(KEY_LEN).and_then(Object::as_i64) {
            Ok(n) => n as usize,
            Err(_) => find_end(b, start).ok_or_else(bad)?,
        };
        if start + len > b.len() {
            return Err(bad());
        }
        Ok((self.base + start, len))
    }

    /// 親（Pages）から受け継ぐ値
    fn inherited(&self, page: ObjectId, key: &[u8]) -> Option<Object> {
        let mut cur = self.doc.get_dictionary(page).ok()?.get(b"Parent").ok()?.as_reference().ok()?;
        for _ in 0..64 {
            let d = self.doc.get_dictionary(cur).ok()?;
            if let Ok(v) = d.get(key) {
                return Some(v.clone());
            }
            cur = d.get(b"Parent").ok()?.as_reference().ok()?;
        }
        None
    }

    /// ページの見える範囲（CropBox が無ければ MediaBox）の幅・高さと、/Rotate
    fn size_of(&self, pid: ObjectId) -> PageSize {
        let d = self.doc.get_dictionary(pid).ok();
        let get = |key: &[u8]| d.and_then(|d| d.get(key).ok().cloned()).or_else(|| self.inherited(pid, key));
        let rect = |key: &[u8]| -> Option<[f64; 4]> {
            let v = get(key)?;
            let (_, v) = self.doc.dereference(&v).ok()?;
            let a = v.as_array().ok()?;
            if a.len() != 4 {
                return None;
            }
            let mut r = [0.0; 4];
            for (i, o) in a.iter().enumerate() {
                let (_, o) = self.doc.dereference(o).ok()?;
                r[i] = o.as_float().ok().map(f64::from).or_else(|| o.as_i64().ok().map(|n| n as f64))?;
            }
            Some(r)
        };
        let r = rect(b"CropBox").or_else(|| rect(b"MediaBox")).unwrap_or([0.0, 0.0, 612.0, 792.0]);
        let rotate = get(b"Rotate").and_then(|v| self.int(&v)).unwrap_or(0).rem_euclid(360) / 90 * 90;
        PageSize { w: (r[2] - r[0]).abs().max(1.0), h: (r[3] - r[1]).abs().max(1.0), rotate }
    }

    fn int(&self, obj: &Object) -> Option<i64> {
        self.doc.dereference(obj).ok()?.1.as_i64().ok()
    }
}

// ---------------------------------------------------------------- 書き出し

/// 書いたバイト数を数える
struct Counter<W: Write> {
    w: W,
    pos: u64,
}

impl<W: Write> Write for Counter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.w.write(buf)?;
        self.pos += n as u64;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.w.flush()
    }
}

/// 書き出す 1 ページ（元の何番目の文書の、何ページ目を、何度回すか）
struct Place {
    src: usize,
    page: usize,
    rot: i64,
}

struct Composer<'a, W: Write> {
    srcs: &'a [Source],
    out: Counter<W>,
    /// 番号ごとの書いた位置（0 は未）
    offsets: Vec<u64>,
    next: u32,
    map: HashMap<(usize, ObjectId), u32>,
    queue: VecDeque<(usize, ObjectId, u32)>,
    /// 書き出すページの、最初に置いた新しい番号（リンクや目次の行き先に使う）
    page_ids: HashMap<(usize, ObjectId), u32>,
    /// 組み替え（同じ文書の並べ替え・回転・外す）。注釈とカタログをそのまま残す
    organize: bool,
}

fn io_err(e: io::Error) -> String {
    format!("書き出せませんでした: {e}")
}

impl<W: Write> Composer<'_, W> {
    fn alloc(&mut self) -> u32 {
        let n = self.next;
        self.next += 1;
        n
    }

    fn ref_of(&mut self, si: usize, id: ObjectId) -> Object {
        if let Some(&n) = self.page_ids.get(&(si, id)) {
            return Object::Reference((n, 0));
        }
        let srcs = self.srcs;
        let src = &srcs[si];
        match src.doc.objects.get(&id) {
            None => return Object::Null,
            // 書き出さないページ・ページの木・カタログには行かない
            Some(Object::Dictionary(d))
                if src.page_set.contains(&id) || d.has_type(b"Pages") || d.has_type(b"Catalog") =>
            {
                return Object::Null
            }
            _ => {}
        }
        if let Some(&n) = self.map.get(&(si, id)) {
            return Object::Reference((n, 0));
        }
        let n = self.alloc();
        self.map.insert((si, id), n);
        self.queue.push_back((si, id, n));
        Object::Reference((n, 0))
    }

    fn remap(&mut self, si: usize, obj: &Object) -> Object {
        match obj {
            Object::Reference(id) => self.ref_of(si, *id),
            Object::Array(a) => Object::Array(a.iter().map(|o| self.remap(si, o)).collect()),
            Object::Dictionary(d) => Object::Dictionary(self.remap_dict(si, d)),
            // ストリームは直に入らない（入っていたら空にする）
            Object::Stream(_) => Object::Null,
            o => o.clone(),
        }
    }

    fn remap_dict(&mut self, si: usize, d: &Dictionary) -> Dictionary {
        let mut out = Dictionary::new();
        for (k, v) in d.iter() {
            out.set(k.clone(), self.remap(si, v));
        }
        out
    }

    fn begin(&mut self, n: u32) -> Result<(), String> {
        let i = n as usize;
        if self.offsets.len() <= i {
            self.offsets.resize(i + 1, 0);
        }
        self.offsets[i] = self.out.pos;
        write!(self.out, "{n} 0 obj\n").map_err(io_err)
    }

    fn write_obj(&mut self, n: u32, obj: &Object) -> Result<(), String> {
        self.begin(n)?;
        Writer::write_object(&mut self.out, obj).map_err(io_err)?;
        self.out.write_all(b"\nendobj\n").map_err(io_err)
    }

    /// 写すと決めたオブジェクトを、みな書く
    fn drain(&mut self) -> Result<(), String> {
        let srcs = self.srcs;
        while let Some((si, id, n)) = self.queue.pop_front() {
            let src = &srcs[si];
            match src.doc.objects.get(&id) {
                Some(Object::Stream(s)) => {
                    let mut dict = s.dict.clone();
                    dict.remove(b"Length");
                    dict.remove(KEY_LEN);
                    let mut dict = self.remap_dict(si, &dict);
                    // ObjStm と XRef は中身を持っている（ふつうは参照されない）
                    let in_mem = s.dict.has_type(b"ObjStm") || s.dict.has_type(b"XRef");
                    let (start, len) = if in_mem { (0, s.content.len()) } else { src.span(id, &s.dict)? };
                    dict.set("Length", Object::Integer(len as i64));
                    self.begin(n)?;
                    Writer::write_object(&mut self.out, &Object::Dictionary(dict)).map_err(io_err)?;
                    self.out.write_all(b"\nstream\n").map_err(io_err)?;
                    let data = if in_mem { &s.content[..] } else { &src.map[start..start + len] };
                    self.out.write_all(data).map_err(io_err)?;
                    self.out.write_all(b"\nendstream\nendobj\n").map_err(io_err)?;
                }
                Some(o) => {
                    let o = self.remap(si, o);
                    self.write_obj(n, &o)?;
                }
                None => self.write_obj(n, &Object::Null)?,
            }
        }
        Ok(())
    }

    /// 1 ページを書く
    fn page(&mut self, p: &Place, n: u32) -> Result<(), String> {
        let srcs = self.srcs;
        let src = &srcs[p.src];
        let pid = src.pages[p.page];
        let d = src.doc.get_dictionary(pid).map_err(|e| e.to_string())?;
        let mut page = Dictionary::new();
        for (k, v) in d.iter() {
            let k = k.as_slice();
            if k == b"Parent" || k == b"Rotate" || (!self.keeps_annots(p.src) && k == b"Annots") {
                continue;
            }
            page.set(k.to_vec(), self.remap(p.src, v));
        }
        // 親から受け継いでいたものを、ページに書く
        for key in [&b"Resources"[..], b"MediaBox", b"CropBox"] {
            if !d.has(key) {
                if let Some(v) = src.inherited(pid, key) {
                    page.set(key.to_vec(), self.remap(p.src, &v));
                }
            }
        }
        if !page.has(b"MediaBox") {
            page.set("MediaBox", vec![0.into(), 0.into(), 612.into(), 792.into()]);
        }
        let base = match d.get(b"Rotate") {
            Ok(v) => src.int(v),
            Err(_) => src.inherited(pid, b"Rotate").and_then(|v| src.int(&v)),
        }
        .unwrap_or(0);
        let rot = (base + p.rot).rem_euclid(360) / 90 * 90;
        if rot != 0 {
            page.set("Rotate", Object::Integer(rot));
        }
        page.set("Type", Object::Name(b"Page".to_vec()));
        page.set("Parent", Object::Reference((2, 0)));
        if !self.keeps_annots(p.src) {
            let annots = self.annots(p.src, d, n)?;
            if !annots.is_empty() {
                page.set("Annots", Object::Array(annots));
            }
        }
        self.write_obj(n, &Object::Dictionary(page))?;
        self.drain()
    }

    /// 注釈をそのまま残すか（組み替えで、開いている文書のページのとき）
    fn keeps_annots(&self, si: usize) -> bool {
        self.organize && si == 0
    }

    /// 分割・結合のときの注釈。フォームの部品とポップアップは外し、ほかはこのページの物として写す
    fn annots(&mut self, si: usize, page: &Dictionary, n: u32) -> Result<Vec<Object>, String> {
        let srcs = self.srcs;
        let doc = &srcs[si].doc;
        let Ok(list) = page.get(b"Annots") else { return Ok(Vec::new()) };
        let Ok((_, Object::Array(list))) = doc.dereference(list) else { return Ok(Vec::new()) };
        let mut out = Vec::new();
        for a in list {
            let Ok((_, Object::Dictionary(ad))) = doc.dereference(a) else { continue };
            let sub = ad.get(b"Subtype").and_then(Object::as_name).unwrap_or(b"");
            if sub == b"Widget" || sub == b"Popup" {
                continue;
            }
            let mut nd = Dictionary::new();
            for (k, v) in ad.iter() {
                let k = k.as_slice();
                if k == b"P" || k == b"Popup" || k == b"Parent" {
                    continue;
                }
                nd.set(k.to_vec(), self.remap(si, v));
            }
            nd.set("P", Object::Reference((n, 0)));
            let id = self.alloc();
            self.write_obj(id, &Object::Dictionary(nd))?;
            out.push(Object::Reference((id, 0)));
        }
        Ok(out)
    }
}

/// ページを並べた PDF を w に書く。返すのは w と書いた長さ。
/// tick は 1 ページごとに呼ぶ（Err を返したら止める）
fn compose<W: Write>(
    srcs: &[Source],
    places: &[Place],
    organize: bool,
    w: W,
    tick: &mut dyn FnMut() -> Result<(), String>,
) -> Result<(W, u64), String> {
    if places.is_empty() {
        return Err("ページが 1 つもありません".into());
    }
    let mut c = Composer {
        srcs,
        out: Counter { w, pos: 0 },
        offsets: Vec::new(),
        // 1 はカタログ、2 はページの木、3 からページ
        next: 3 + places.len() as u32,
        map: HashMap::new(),
        queue: VecDeque::new(),
        page_ids: HashMap::new(),
        organize,
    };
    for (i, p) in places.iter().enumerate() {
        let pid = srcs[p.src].pages[p.page];
        c.page_ids.entry((p.src, pid)).or_insert(3 + i as u32);
    }
    let v2 = srcs.iter().any(|s| s.doc.version.starts_with('2'));
    let head: &[u8] = if v2 { b"%PDF-2.0\n%\xE2\xE3\xCF\xD3\n" } else { b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n" };
    c.out.write_all(head).map_err(io_err)?;

    for (i, p) in places.iter().enumerate() {
        tick()?;
        c.page(p, 3 + i as u32)?;
    }

    let kids: Vec<Object> = (0..places.len()).map(|i| Object::Reference((3 + i as u32, 0))).collect();
    let mut tree = Dictionary::new();
    tree.set("Type", Object::Name(b"Pages".to_vec()));
    tree.set("Kids", Object::Array(kids));
    tree.set("Count", Object::Integer(places.len() as i64));
    c.write_obj(2, &Object::Dictionary(tree))?;

    let mut cat = Dictionary::new();
    cat.set("Type", Object::Name(b"Catalog".to_vec()));
    cat.set("Pages", Object::Reference((2, 0)));
    let mut info = None;
    if organize {
        // 組み替えのときだけ、目次・名前・フォームなどを残す（ページ番号の名前と構造は残さない）
        let src = &srcs[0];
        if let Ok(old) = src.doc.catalog() {
            for key in [
                &b"Outlines"[..],
                b"Names",
                b"Dests",
                b"AcroForm",
                b"Lang",
                b"Metadata",
                b"ViewerPreferences",
                b"OCProperties",
                b"PageMode",
                b"PageLayout",
                b"OpenAction",
            ] {
                if let Ok(v) = old.get(key) {
                    let v = c.remap(0, v);
                    cat.set(key.to_vec(), v);
                }
            }
        }
        if let Ok(v) = src.doc.trailer.get(b"Info") {
            info = Some(c.remap(0, v));
        }
    }
    c.write_obj(1, &Object::Dictionary(cat))?;
    c.drain()?;

    // 相互参照表
    let size = c.next as usize;
    c.offsets.resize(size, 0);
    let xref = c.out.pos;
    let mut table = String::with_capacity(20 * size + 32);
    table.push_str(&format!("xref\n0 {size}\n0000000000 65535 f \n"));
    for off in &c.offsets[1..] {
        table.push_str(&format!("{off:010} 00000 n \n"));
    }
    c.out.write_all(table.as_bytes()).map_err(io_err)?;
    let mut trailer = Dictionary::new();
    trailer.set("Size", Object::Integer(size as i64));
    trailer.set("Root", Object::Reference((1, 0)));
    if let Some(i @ Object::Reference(_)) = info {
        trailer.set("Info", i);
    }
    c.out.write_all(b"trailer\n").map_err(io_err)?;
    Writer::write_object(&mut c.out, &Object::Dictionary(trailer)).map_err(io_err)?;
    write!(c.out, "\nstartxref\n{xref}\n%%EOF\n").map_err(io_err)?;
    c.out.flush().map_err(io_err)?;
    Ok((c.out.w, c.out.pos))
}

// ---------------------------------------------------------------- 進み具合とやめる

#[derive(Serialize, Clone)]
struct Progress {
    task: u32,
    done: usize,
    total: usize,
}

struct Ticker {
    app: AppHandle,
    task: u32,
    done: usize,
    total: usize,
    last: Instant,
}

impl Ticker {
    fn new(app: &AppHandle, task: u32, total: usize) -> Self {
        CANCELLED.lock().unwrap().retain(|&t| t != task);
        Ticker { app: app.clone(), task, done: 0, total, last: Instant::now() - TICK }
    }

    fn tick(&mut self) -> Result<(), String> {
        if CANCELLED.lock().unwrap().contains(&self.task) {
            return Err("やめました".into());
        }
        if self.last.elapsed() >= TICK {
            self.last = Instant::now();
            self.emit();
        }
        self.done += 1;
        Ok(())
    }

    fn emit(&self) {
        let p = Progress { task: self.task, done: self.done, total: self.total };
        let _ = self.app.emit("pages-progress", p);
    }
}

impl Drop for Ticker {
    fn drop(&mut self) {
        CANCELLED.lock().unwrap().retain(|&t| t != self.task);
    }
}

/// 長い処理をやめる
#[tauri::command]
pub fn cancel_task(task: u32) {
    CANCELLED.lock().unwrap().push(task);
}

/// ほかの長い処理（Office の変換。convert.rs）から使う。前の「やめる」の頼みを消して始める
pub(crate) fn task_begin(task: u32) {
    CANCELLED.lock().unwrap().retain(|&t| t != task);
}

/// 「やめる」を頼まれたか
pub(crate) fn task_cancelled(task: u32) -> bool {
    CANCELLED.lock().unwrap().contains(&task)
}

/// 進み具合を画面に知らせる（pages-progress）
pub(crate) fn emit_progress(app: &AppHandle, task: u32, done: usize, total: usize) {
    let _ = app.emit("pages-progress", Progress { task, done, total });
}

// ---------------------------------------------------------------- 元の文書を集める

#[derive(Deserialize)]
pub struct PageSpec {
    /// 別の文書から足すページのとき、その文書の番号（無ければ組み替える文書）
    #[serde(default)]
    doc: Option<u32>,
    page: usize,
    #[serde(default)]
    rot: i64,
}

#[derive(Deserialize)]
pub struct Item {
    doc: u32,
    page: usize,
    #[serde(default)]
    rot: i64,
}

#[derive(Deserialize)]
pub struct Group {
    name: String,
    items: Vec<Item>,
}

/// 並べるページの元の文書を読み、ページの並びにする
fn gather(docs: &Docs, lists: &[&[Item]]) -> Result<(Vec<Source>, Vec<Vec<Place>>), String> {
    let mut index: HashMap<u32, usize> = HashMap::new();
    let mut srcs = Vec::new();
    let mut out = Vec::new();
    for list in lists {
        let mut places = Vec::new();
        for it in *list {
            let si = match index.get(&it.doc) {
                Some(&i) => i,
                None => {
                    let (file, name) = docs.source(it.doc, None)?;
                    let src = load(&file).map_err(|e| format!("{name}: {e}"))?;
                    srcs.push(src);
                    index.insert(it.doc, srcs.len() - 1);
                    srcs.len() - 1
                }
            };
            if it.page >= srcs[si].pages.len() {
                return Err("ページの番号が文書のページ数を超えています".into());
            }
            places.push(Place { src: si, page: it.page, rot: it.rot });
        }
        out.push(places);
    }
    Ok((srcs, out))
}

/// 一時ファイルに書いてから置き換える（途中で止まっても、元のファイルを壊さない）
fn replace_with(target: &Path, fill: impl FnOnce(&mut File) -> Result<(), String>) -> Result<(), String> {
    let dir = target.parent().ok_or("保存先のフォルダがありません")?;
    let name = target.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let tmp = dir.join(format!(".{name}.pdfapp-tmp"));
    let res = (|| {
        let mut f = File::create(&tmp).map_err(|e| format!("保存できませんでした: {e}"))?;
        fill(&mut f)?;
        f.sync_all().map_err(io_err)?;
        drop(f);
        fs::rename(&tmp, target).map_err(|e| format!("保存できませんでした: {e}"))
    })();
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

fn write_pdf(file: &mut File, srcs: &[Source], places: &[Place], organize: bool, t: &mut Ticker) -> Result<(), String> {
    let w = BufWriter::with_capacity(1 << 20, file);
    compose(srcs, places, organize, w, &mut || t.tick())?;
    Ok(())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------- コマンド

/// 開いた文書のページを並べ替え・回転・外して、新しい版にする（中身は読み直さない）。
/// pages は新しい順に、元のページ番号（0 から）と足す回転
#[tauri::command]
pub async fn organize_pages(app: AppHandle, id: u32, gen: u32, pages: Vec<PageSpec>, task: u32) -> Result<DocInfo, String> {
    blocking(move || {
        let docs = app.state::<Docs>();
        let (file, _) = docs.source(id, Some(gen))?;
        // 0 番は組み替える文書。足すページの文書は 1 番から
        let mut srcs = vec![load(&file)?];
        let mut index: HashMap<u32, usize> = HashMap::new();
        let mut places = Vec::with_capacity(pages.len());
        for p in &pages {
            let si = match p.doc {
                None => 0,
                Some(d) if d == id => 0,
                Some(d) => match index.get(&d) {
                    Some(&i) => i,
                    None => {
                        let (f, name) = docs.source(d, None)?;
                        srcs.push(load(&f).map_err(|e| format!("{name}: {e}"))?);
                        index.insert(d, srcs.len() - 1);
                        srcs.len() - 1
                    }
                },
            };
            if p.page >= srcs[si].pages.len() {
                return Err("ページの番号が文書のページ数を超えています".into());
            }
            places.push(Place { src: si, page: p.page, rot: p.rot });
        }
        let path = docs.next_work_path(id)?;
        let mut t = Ticker::new(&app, task, places.len());
        let res = File::create(&path)
            .map_err(|e| format!("作業フォルダに書けません: {e}"))
            .and_then(|mut f| write_pdf(&mut f, &srcs, &places, true, &mut t));
        drop(srcs);
        if let Err(e) = res {
            let _ = fs::remove_file(&path);
            return Err(e);
        }
        t.emit();
        docs.push_file(id, path)
    })
    .await
}

/// 文書のページの大きさ（回す前の幅・高さ、/Rotate）。サムネイルの枠を先に出すのに使う
#[derive(Serialize)]
pub struct PageSize {
    w: f64,
    h: f64,
    rotate: i64,
}

#[tauri::command]
pub async fn page_sizes(app: AppHandle, id: u32) -> Result<Vec<PageSize>, String> {
    blocking(move || {
        let docs = app.state::<Docs>();
        let (file, _) = docs.source(id, None)?;
        let src = load(&file)?;
        Ok(src.pages.iter().map(|&pid| src.size_of(pid)).collect())
    })
    .await
}

/// 並べたページを 1 つの PDF にして、保存ダイアログで選んだ所に書く。返すのは保存したパス（やめたら null）
#[tauri::command]
pub async fn merge_save(app: AppHandle, window: WebviewWindow, items: Vec<Item>, name: String, task: u32) -> Result<Option<String>, String> {
    if items.is_empty() {
        return Err("ページが 1 つもありません".into());
    }
    let Some(shown) = files::pick_save(app.clone(), window, name).await else {
        return Ok(None);
    };
    blocking(move || {
        let docs = app.state::<Docs>();
        let (srcs, lists) = gather(&docs, &[&items])?;
        let mut t = Ticker::new(&app, task, items.len());
        let target = PathBuf::from(&shown);
        replace_with(&target, |f| write_pdf(f, &srcs, &lists[0], false, &mut t))?;
        t.emit();
        docs.allow(&target);
        Ok(Some(shown))
    })
    .await
}

/// 分けた組を保存する。how は file（組が 1 つ・保存ダイアログ）・zip（1 つの ZIP）・folder（フォルダーにばらす）。
/// 返すのは保存したパス（やめたら null）
#[tauri::command]
pub async fn split_save(
    app: AppHandle,
    window: WebviewWindow,
    groups: Vec<Group>,
    how: String,
    zip_name: Option<String>,
    task: u32,
) -> Result<Option<String>, String> {
    if groups.is_empty() || groups.iter().any(|g| g.items.is_empty()) {
        return Err("ページの無い組があります".into());
    }
    let target = match how.as_str() {
        "file" => {
            if groups.len() != 1 {
                return Err("1 つの組だけを保存できます".into());
            }
            files::pick_save(app.clone(), window, groups[0].name.clone()).await
        }
        "zip" => {
            let name = zip_name.unwrap_or_else(|| "分割.zip".into());
            files::pick_save(app.clone(), window, name).await
        }
        "folder" => app
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("保存するフォルダーを選ぶ")
            .blocking_pick_folder()
            .and_then(|p| p.into_path().ok())
            .map(|p| files::display_path(&p)),
        _ => return Err("保存のしかたが分かりません".into()),
    };
    let Some(shown) = target else { return Ok(None) };
    blocking(move || {
        let docs = app.state::<Docs>();
        let lists: Vec<&[Item]> = groups.iter().map(|g| g.items.as_slice()).collect();
        let (srcs, places) = gather(&docs, &lists)?;
        let total = places.iter().map(Vec::len).sum();
        let mut t = Ticker::new(&app, task, total);
        let target = PathBuf::from(&shown);
        match how.as_str() {
            "file" => replace_with(&target, |f| write_pdf(f, &srcs, &places[0], false, &mut t))?,
            "zip" => {
                let names: Vec<String> = groups.iter().map(|g| files::safe_file_name(&g.name)).collect();
                replace_with(&target, |f| write_zip(f, &srcs, &places, &names, &mut || t.tick()))?
            }
            _ => {
                let mut used = HashSet::new();
                for (g, list) in groups.iter().zip(&places) {
                    let path = free_name(&target, &files::safe_file_name(&g.name), &mut used);
                    replace_with(&path, |f| write_pdf(f, &srcs, list, false, &mut t))?;
                }
            }
        }
        t.emit();
        Ok(Some(shown))
    })
    .await
}

/// フォルダーの中で、まだ使われていない名前（「名前 (2).pdf」のように番号を足す）
fn free_name(dir: &Path, name: &str, used: &mut HashSet<String>) -> PathBuf {
    let p = Path::new(name);
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| name.into());
    let ext = p.extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
    let mut cand = name.to_string();
    let mut k = 2;
    while used.contains(&cand.to_lowercase()) || dir.join(&cand).exists() {
        cand = format!("{stem} ({k}){ext}");
        k += 1;
    }
    used.insert(cand.to_lowercase());
    dir.join(cand)
}

// ---------------------------------------------------------------- ZIP（無圧縮）

/// CRC を数えながら書く
struct CrcWriter<W: Write> {
    w: W,
    crc: flate2::Crc,
}

impl<W: Write> Write for CrcWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.w.write(buf)?;
        self.crc.update(&buf[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.w.flush()
    }
}

/// ZIP に書く日時（DOS 形式・UTC）
fn dos_time() -> (u16, u16) {
    let secs = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) as i64;
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    // 日数から年月日（Howard Hinnant の方法）
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    let y = y.clamp(1980, 2107);
    let time = ((rem / 3600) << 11 | (rem % 3600 / 60) << 5 | (rem % 60) / 2) as u16;
    let date = ((y - 1980) << 9 | m << 5 | d) as u16;
    (time, date)
}

const ZIP_TOO_BIG: &str = "4GB を超えるので ZIP にできません。フォルダーに保存してください";

fn write_zip(
    f: &mut File,
    srcs: &[Source],
    places: &[Vec<Place>],
    names: &[String],
    tick: &mut dyn FnMut() -> Result<(), String>,
) -> Result<(), String> {
    if places.len() > 65535 {
        return Err("組が多すぎて ZIP にできません。フォルダーに保存してください".into());
    }
    let (time, date) = dos_time();
    let mut entries: Vec<(Vec<u8>, u32, u32, u32)> = Vec::new();
    let mut used = HashSet::new();
    for (list, name) in places.iter().zip(names) {
        // 同じ名前があれば番号を足す
        let mut cand = name.clone();
        let mut k = 2;
        while !used.insert(cand.to_lowercase()) {
            let p = Path::new(name);
            let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            let ext = p.extension().map(|s| format!(".{}", s.to_string_lossy())).unwrap_or_default();
            cand = format!("{stem} ({k}){ext}");
            k += 1;
        }
        let name = cand.into_bytes();
        let at = f.stream_position().map_err(io_err)?;
        if at > u32::MAX as u64 {
            return Err(ZIP_TOO_BIG.into());
        }
        // 先に場所だけ取り、CRC と大きさは書いた後で埋める
        let mut head = Vec::with_capacity(30 + name.len());
        head.extend_from_slice(&0x04034b50u32.to_le_bytes());
        head.extend_from_slice(&20u16.to_le_bytes());
        head.extend_from_slice(&0x0800u16.to_le_bytes()); // 名前は UTF-8
        head.extend_from_slice(&0u16.to_le_bytes()); // 無圧縮
        head.extend_from_slice(&time.to_le_bytes());
        head.extend_from_slice(&date.to_le_bytes());
        head.extend_from_slice(&[0u8; 12]);
        head.extend_from_slice(&(name.len() as u16).to_le_bytes());
        head.extend_from_slice(&0u16.to_le_bytes());
        head.extend_from_slice(&name);
        f.write_all(&head).map_err(io_err)?;
        let w = CrcWriter { w: BufWriter::with_capacity(1 << 20, &mut *f), crc: flate2::Crc::new() };
        let (w, len) = compose(srcs, list, false, w, &mut *tick)?;
        let crc = w.crc.sum();
        drop(w);
        if len > u32::MAX as u64 {
            return Err(ZIP_TOO_BIG.into());
        }
        let len = len as u32;
        let end = f.stream_position().map_err(io_err)?;
        f.seek(SeekFrom::Start(at + 14)).map_err(io_err)?;
        let mut fill = Vec::with_capacity(12);
        fill.extend_from_slice(&crc.to_le_bytes());
        fill.extend_from_slice(&len.to_le_bytes());
        fill.extend_from_slice(&len.to_le_bytes());
        f.write_all(&fill).map_err(io_err)?;
        f.seek(SeekFrom::Start(end)).map_err(io_err)?;
        entries.push((name, crc, len, at as u32));
    }
    let cd_at = f.stream_position().map_err(io_err)?;
    let mut cd = Vec::new();
    for (name, crc, len, at) in &entries {
        cd.extend_from_slice(&0x02014b50u32.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0x0800u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&time.to_le_bytes());
        cd.extend_from_slice(&date.to_le_bytes());
        cd.extend_from_slice(&crc.to_le_bytes());
        cd.extend_from_slice(&len.to_le_bytes());
        cd.extend_from_slice(&len.to_le_bytes());
        cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
        cd.extend_from_slice(&[0u8; 12]); // 拡張・注釈・ディスク・属性
        cd.extend_from_slice(&at.to_le_bytes());
        cd.extend_from_slice(name);
    }
    if cd_at + cd.len() as u64 > u32::MAX as u64 {
        return Err(ZIP_TOO_BIG.into());
    }
    let n = entries.len() as u16;
    let mut eocd = Vec::with_capacity(22);
    eocd.extend_from_slice(&0x06054b50u32.to_le_bytes());
    eocd.extend_from_slice(&[0u8; 4]);
    eocd.extend_from_slice(&n.to_le_bytes());
    eocd.extend_from_slice(&n.to_le_bytes());
    eocd.extend_from_slice(&(cd.len() as u32).to_le_bytes());
    eocd.extend_from_slice(&(cd_at as u32).to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    f.write_all(&cd).map_err(io_err)?;
    f.write_all(&eocd).map_err(io_err)
}

// ---------------------------------------------------------------- 試験

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::{dictionary, Stream};

    /// n ページの試験用 PDF（ページごとに中身のストリームと、長さが間接参照の画像を持つ）
    fn sample(n: usize, tag: &str) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let mut kids = Vec::new();
        for i in 0..n {
            let content = format!("BT /F1 12 Tf 72 720 Td ({tag} page {i}) Tj ET");
            let cid = doc.add_object(Stream::new(dictionary! {}, content.into_bytes()));
            let img = vec![(i % 251) as u8; 3000 + i];
            let iid = doc.add_object(Stream::new(
                dictionary! { "Type" => "XObject", "Subtype" => "Image", "Width" => 10, "Height" => 100 + i as i64,
                    "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8 },
                img,
            ));
            let pid = doc.add_object(dictionary! {
                "Type" => "Page", "Parent" => pages_id, "Contents" => cid,
                "Resources" => dictionary! { "XObject" => dictionary! { "Im0" => iid } },
            });
            kids.push(Object::Reference(pid));
        }
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages", "Kids" => kids, "Count" => n as i64,
                "MediaBox" => vec![0.into(), 0.into(), 595.into(), 842.into()], "Rotate" => 90,
            }),
        );
        let cat = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
        doc.trailer.set("Root", cat);
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    fn temp(name: &str, bytes: &[u8]) -> File {
        let dir = std::env::temp_dir().join("pdfapp-test");
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        fs::write(&p, bytes).unwrap();
        File::open(p).unwrap()
    }

    fn page_text(doc: &Document, i: usize) -> String {
        let pid = doc.page_iter().nth(i).unwrap();
        let c = doc.get_page_content(pid);
        String::from_utf8_lossy(&c).to_string()
    }

    fn rotate_of(doc: &Document, i: usize) -> i64 {
        let pid = doc.page_iter().nth(i).unwrap();
        doc.get_dictionary(pid).unwrap().get(b"Rotate").and_then(Object::as_i64).unwrap_or(0)
    }

    #[test]
    fn organize_keeps_bytes() {
        let a = load(&temp("a.pdf", &sample(5, "A"))).unwrap();
        // 大きなストリームの中身はメモリに持っていない
        assert!(a.doc.objects.values().all(|o| o.as_stream().map_or(true, |s| s.dict.has_type(b"XRef") || s.dict.has_type(b"ObjStm") || s.content.is_empty())));
        let places = vec![Place { src: 0, page: 4, rot: 0 }, Place { src: 0, page: 0, rot: 90 }, Place { src: 0, page: 2, rot: -90 }];
        let (out, len) = compose(&[a], &places, true, Vec::new(), &mut || Ok(())).unwrap();
        assert_eq!(out.len() as u64, len);
        let doc = Document::load_mem(&out).unwrap();
        assert_eq!(doc.get_pages().len(), 3);
        assert!(page_text(&doc, 0).contains("A page 4"));
        assert!(page_text(&doc, 1).contains("A page 0"));
        assert!(page_text(&doc, 2).contains("A page 2"));
        // 受け継いだ 90 度に足す
        assert_eq!(rotate_of(&doc, 0), 90);
        assert_eq!(rotate_of(&doc, 1), 180);
        assert_eq!(rotate_of(&doc, 2), 0);
        // 画像の中身もそのまま
        let pid = doc.page_iter().next().unwrap();
        let res = doc.get_dictionary(pid).unwrap().get(b"Resources").unwrap().as_dict().unwrap();
        let im = res.get(b"XObject").unwrap().as_dict().unwrap().get(b"Im0").unwrap().as_reference().unwrap();
        let s = doc.get_object(im).unwrap().as_stream().unwrap();
        assert_eq!(s.content, vec![4u8; 3004]);
        // 外したページの画像は書かない
        assert_eq!(doc.objects.values().filter(|o| o.as_stream().is_ok_and(|s| s.dict.has_type(b"XObject"))).count(), 3);
    }

    #[test]
    fn merge_two_and_repeat() {
        let a = load(&temp("m1.pdf", &sample(2, "A"))).unwrap();
        let b = load(&temp("m2.pdf", &sample(3, "B"))).unwrap();
        let places = vec![
            Place { src: 0, page: 1, rot: 0 },
            Place { src: 1, page: 0, rot: 0 },
            Place { src: 0, page: 1, rot: 0 },
            Place { src: 1, page: 2, rot: 0 },
        ];
        let (out, _) = compose(&[a, b], &places, false, Vec::new(), &mut || Ok(())).unwrap();
        let doc = Document::load_mem(&out).unwrap();
        assert_eq!(doc.get_pages().len(), 4);
        assert!(page_text(&doc, 0).contains("A page 1"));
        assert!(page_text(&doc, 1).contains("B page 0"));
        assert!(page_text(&doc, 2).contains("A page 1"));
        assert!(page_text(&doc, 3).contains("B page 2"));
    }

    #[test]
    fn zip_opens() {
        let a = load(&temp("z.pdf", &sample(4, "Z"))).unwrap();
        let places = vec![
            vec![Place { src: 0, page: 0, rot: 0 }, Place { src: 0, page: 1, rot: 0 }],
            vec![Place { src: 0, page: 3, rot: 0 }],
        ];
        let dir = std::env::temp_dir().join("pdfapp-test");
        let zp = dir.join("out.zip");
        let mut f = File::options().read(true).write(true).create(true).truncate(true).open(&zp).unwrap();
        write_zip(&mut f, &[a], &places, &["一.pdf".into(), "一.pdf".into()], &mut || Ok(())).unwrap();
        drop(f);
        let z = fs::read(&zp).unwrap();
        // 中央の目録の数と、1 つ目の中身を確かめる
        let eocd = z.len() - 22;
        assert_eq!(&z[eocd..eocd + 4], &0x06054b50u32.to_le_bytes());
        assert_eq!(u16::from_le_bytes([z[eocd + 10], z[eocd + 11]]), 2);
        let len = u32::from_le_bytes(z[22..26].try_into().unwrap()) as usize;
        let nlen = u16::from_le_bytes([z[26], z[27]]) as usize;
        let body = &z[30 + nlen..30 + nlen + len];
        let crc = u32::from_le_bytes(z[14..18].try_into().unwrap());
        let mut c = flate2::Crc::new();
        c.update(body);
        assert_eq!(c.sum(), crc);
        assert_eq!(Document::load_mem(body).unwrap().get_pages().len(), 2);
        assert!(z.windows("一 (2).pdf".len()).any(|w| w == "一 (2).pdf".as_bytes()));
    }

    /// 大きなファイルでの時間を測る（ふだんは走らない）。
    /// PDFAPP_BIG に PDF のパスを入れ、`cargo test --offline big_file -- --ignored --nocapture` で動かす
    #[test]
    #[ignore]
    fn big_file() {
        let Ok(path) = std::env::var("PDFAPP_BIG") else { return };
        let dir = std::env::temp_dir().join("pdfapp-big");
        fs::create_dir_all(&dir).unwrap();
        let t = Instant::now();
        let src = load(&File::open(&path).unwrap()).unwrap();
        let n = src.doc.get_pages().len();
        println!("開く: {n} ページ {:?}", t.elapsed());
        std::thread::sleep(Duration::from_secs(1));
        let srcs = [src];
        let write = |name: &str, places: &[Place]| {
            let f = File::create(dir.join(name)).unwrap();
            let (_, len) = compose(&srcs, places, false, BufWriter::with_capacity(1 << 20, f), &mut || Ok(())).unwrap();
            len
        };
        // 組み替え: 逆順にして全部回す
        let t = Instant::now();
        let rev: Vec<Place> = (0..n).rev().map(|page| Place { src: 0, page, rot: 90 }).collect();
        let len = write("reversed.pdf", &rev);
        println!("組み替え(逆順・回転): {} MB {:?}", len >> 20, t.elapsed());
        std::thread::sleep(Duration::from_secs(1));
        // 分割: 1 ページずつ
        let t = Instant::now();
        let mut sum = 0;
        for page in 0..n {
            sum += write(&format!("p{page:03}.pdf"), &[Place { src: 0, page, rot: 0 }]);
        }
        println!("分割(1ページずつ {n} 個): {} MB {:?}", sum >> 20, t.elapsed());
        std::thread::sleep(Duration::from_secs(1));
        // 結合: 同じファイルを 2 回つなぐ（同じ画像は 1 回だけ書くので大きさは変わらない）
        let t = Instant::now();
        let twice: Vec<Place> = (0..n).chain(0..n).map(|page| Place { src: 0, page, rot: 0 }).collect();
        let len = write("twice.pdf", &twice);
        println!("結合(2回つなぐ): {} MB {:?}", len >> 20, t.elapsed());
        // 結合: 別のファイル（PDFAPP_BIG2）とつなぐ
        if let Ok(p2) = std::env::var("PDFAPP_BIG2") {
            std::thread::sleep(Duration::from_secs(1));
            let t = Instant::now();
            let b = load(&File::open(&p2).unwrap()).unwrap();
            let m = b.doc.get_pages().len();
            let both = [srcs.into_iter().next().unwrap(), b];
            let places: Vec<Place> = (0..n).map(|page| Place { src: 0, page, rot: 0 }).chain((0..m).map(|page| Place { src: 1, page, rot: 0 })).collect();
            let f = File::create(dir.join("both.pdf")).unwrap();
            let (_, len) = compose(&both, &places, false, BufWriter::with_capacity(1 << 20, f), &mut || Ok(())).unwrap();
            println!("結合(2つのファイル): {} MB {:?}", len >> 20, t.elapsed());
            std::thread::sleep(Duration::from_secs(1));
            let t = Instant::now();
            let check = load(&File::open(dir.join("both.pdf")).unwrap()).unwrap();
            assert_eq!(check.doc.get_pages().len(), n + m);
            println!("結合の結果を開き直す: {:?}", t.elapsed());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn finds_data_start() {
        let b = b"12 0 obj\n<< /Length 3 /A (x>>y\\)) /B <3E3E> /C << /D 1 >> >>\nstream\r\nabcendstream";
        assert_eq!(data_start(b, 0), Some(b.len() - 12));
        assert_eq!(find_end(b, b.len() - 12), Some(3));
    }
}
