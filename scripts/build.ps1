# 配布用にビルドする（リリース版）。exe は %LOCALAPPDATA%/cargo-target/pdf-app/release/ にできる
$env:CARGO_TARGET_DIR = Join-Path $env:LOCALAPPDATA 'cargo-target/pdf-app'
Set-Location (Join-Path $PSScriptRoot '../src-tauri')
cargo build --release @args
