// 画面から呼べるコマンドを、ここに並べたものだけにする（capabilities で許したものだけが通る）
const COMMANDS: &[&str] = &[
    "office_status",
    "convert_to_pdf",
    "pick_open",
    "pick_open_many",
    "open_path",
    "read_range",
    "read_file",
    "open_bytes",
    "write_version",
    "write_part",
    "commit_parts",
    "undo_version",
    "redo_version",
    "pick_save",
    "save_document",
    "save_bytes",
    "close_document",
    "startup_files",
    "recovery_list",
    "recovery_restore",
    "recovery_discard",
    "recovery_pending",
    "organize_pages",
    "merge_save",
    "split_save",
    "cancel_task",
    "page_sizes",
    "chrome_info",
    "snap_overlay",
    "drag_window",
    "dev_log",
];

fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("tauri-build に失敗しました");
}
