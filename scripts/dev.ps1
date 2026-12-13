# 開発用に起動する（デバッグ版）。ビルドの出力は同期フォルダの外（%LOCALAPPDATA%）に置く
$env:CARGO_TARGET_DIR = Join-Path $env:LOCALAPPDATA 'cargo-target/pdf-app'
Set-Location (Join-Path $PSScriptRoot '../src-tauri')
cargo run @args
