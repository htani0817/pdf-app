// リリースのときは黒い窓（コンソール）を出さない
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod convert;
mod files;
#[cfg(windows)]
mod office_com;
mod pages;
mod recovery;
mod window;

use std::sync::Mutex;

use tauri::{DragDropEvent, Emitter, Manager, WindowEvent};

/// 開発のときだけ、画面の記録を端末に出す（測った時間など）
#[tauri::command]
fn dev_log(msg: String) {
    if cfg!(debug_assertions) {
        eprintln!("[ui] {msg}");
    }
}

fn main() {
    let docs = files::Docs::default();
    let startup = files::collect_args(&docs, std::env::args().skip(1));

    tauri::Builder::default()
        // 2 つ目を起こされたら、渡されたファイルを今の窓で開く
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let paths = files::collect_args(&app.state::<files::Docs>(), args.into_iter().skip(1));
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.set_focus();
                if !paths.is_empty() {
                    let _ = win.emit("files-opened", paths);
                }
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(docs)
        .manage(files::Startup(Mutex::new(startup)))
        .setup(|app| {
            // 書き込んだ版の置き場（%LOCALAPPDATA%/<識別子>/work）
            let root = app.path().app_local_data_dir()?.join("work");
            app.state::<files::Docs>().init_work(root);
            window::create(app)?;
            Ok(())
        })
        .on_window_event(|win, event| {
            // 置かれたファイルを受け付けてから、画面に知らせる
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                let docs = win.state::<files::Docs>();
                let ok: Vec<String> = paths.iter().filter_map(|p| docs.allow(p)).collect();
                let _ = win.emit("files-opened", ok);
            }
        })
        .invoke_handler(tauri::generate_handler![
            convert::office_status,
            convert::convert_to_pdf,
            files::pick_open,
            files::pick_open_many,
            files::open_path,
            files::read_range,
            files::read_file,
            files::open_bytes,
            files::write_version,
            files::write_part,
            files::commit_parts,
            files::undo_version,
            files::redo_version,
            files::pick_save,
            files::save_document,
            files::save_bytes,
            files::close_document,
            files::startup_files,
            recovery::recovery_list,
            recovery::recovery_restore,
            recovery::recovery_discard,
            recovery::recovery_pending,
            pages::organize_pages,
            pages::merge_save,
            pages::split_save,
            pages::cancel_task,
            pages::page_sizes,
            window::chrome_info,
            window::snap_overlay,
            window::drag_window,
            dev_log,
        ])
        .build(tauri::generate_context!())
        .expect("アプリを起動できませんでした")
        .run(|app, event| {
            // 終わるときに、この起動の作業フォルダを消す
            if let tauri::RunEvent::Exit = event {
                app.state::<files::Docs>().cleanup();
            }
        });
}
