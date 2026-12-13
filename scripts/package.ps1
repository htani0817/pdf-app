# 配布用の ZIP を作る（先に build.ps1 で release 版をビルドしておく）
# 中身: pdf-app.exe（画面は exe に埋め込み済み）・はじめに.txt・licenses/（同梱した部品のライセンス）
# 置き場所の既定はビルドの出力の dist/（Google Drive のバックアップに載らない）。-OutDir で変えられる
param([string]$OutDir = (Join-Path $env:LOCALAPPDATA 'cargo-target/pdf-app/dist'))
$ErrorActionPreference = 'Stop'
$app = Split-Path $PSScriptRoot
$tauri = Join-Path $app 'src-tauri'
$exe = Join-Path $env:LOCALAPPDATA 'cargo-target/pdf-app/release/pdf-app.exe'
if (-not (Test-Path $exe)) { throw "release 版がありません: $exe（先に build.ps1 を動かす）" }

$ver = (Get-Content (Join-Path $tauri 'tauri.conf.json') -Raw | ConvertFrom-Json).version
$name = "pdf-app-$ver-windows-x64"
$stage = Join-Path $OutDir $name
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }   # 前回の作りかけ（この script が作ったもの）
New-Item -ItemType Directory -Force (Join-Path $stage 'licenses/ui'), (Join-Path $stage 'licenses/rust') | Out-Null
Copy-Item $exe $stage

# はじめに.txt（BOM なし UTF-8・CRLF。Windows のメモ帳で読む前提）
$readme = @"
pdf-app $ver（Windows x64）

PDF を開く・編集する・分割する・結合する・比べる、ためのアプリです。
インストールは要りません。このフォルダのまま pdf-app.exe を起動します。

■ 動く条件
・Windows 10 / 11（64 ビット）
・Microsoft Edge WebView2 ランタイム（Windows 11 には最初から入っています）

■ 通信について
このアプリは、インターネットにも社内のネットワークにもつなぎません。
ファイルは、この PC の中だけで扱います。
（WebView2 ランタイムそのものの更新は、Microsoft Edge と同じ仕組みで Windows が行います）

■ Word・Excel・PowerPoint を PDF にするとき
Microsoft 365 か LibreOffice が、この PC に入っていると使えます。
どちらも、このアプリには入っていません。

■ 作業のファイル
作業中のファイルと設定は %LOCALAPPDATA%\app.pdfapp.desktop に置きます。
アプリを消すときは、pdf-app.exe とこのフォルダを消します。

■ ライセンス
同梱した部品のライセンスは licenses フォルダにあります。
"@
[IO.File]::WriteAllText((Join-Path $stage 'はじめに.txt'), ($readme -replace "`r?`n", "`r`n"), [Text.UTF8Encoding]::new($false))

# 画面の部品（vendor/ の下のライセンスの書類を、フォルダの形のまま写す）
$vendor = Join-Path $app 'ui/vendor'
Get-ChildItem $vendor -Recurse -File | Where-Object { $_.Name -match '(?i)licen[cs]e|^OFL|notice' } | ForEach-Object {
    $rel = $_.FullName.Substring($vendor.Length + 1)
    $dst = Join-Path $stage "licenses/ui/$rel"
    New-Item -ItemType Directory -Force (Split-Path $dst) | Out-Null
    Copy-Item $_.FullName $dst
}

# Rust の部品（Windows x64 で exe に入るものだけ。ビルドの依存と開発の依存は除く）
Push-Location $tauri
try { $meta = cargo metadata --format-version 1 --offline --filter-platform x86_64-pc-windows-msvc | ConvertFrom-Json -Depth 100 }
finally { Pop-Location }
$pkgs = @{}; foreach ($p in $meta.packages) { $pkgs[$p.id] = $p }
$nodes = @{}; foreach ($n in $meta.resolve.nodes) { $nodes[$n.id] = $n }
$root = $meta.resolve.root
$seen = @{}; $stack = [System.Collections.Generic.Stack[string]]::new(); $stack.Push($root)
while ($stack.Count) {
    $id = $stack.Pop()
    if ($seen.ContainsKey($id)) { continue }
    $seen[$id] = 1
    foreach ($d in $nodes[$id].deps) {
        if ($d.dep_kinds | Where-Object { $null -eq $_.kind }) { $stack.Push($d.pkg) }
    }
}
$list = foreach ($id in $seen.Keys) {
    if ($id -eq $root) { continue }
    $p = $pkgs[$id]
    $dir = Split-Path $p.manifest_path
    $dst = Join-Path $stage "licenses/rust/$($p.name)-$($p.version)"
    $files = Get-ChildItem $dir -File | Where-Object { $_.Name -match '(?i)^(licen[cs]e|copying|notice|copyright)' }
    if ($files) { New-Item -ItemType Directory -Force $dst | Out-Null; $files | Copy-Item -Destination $dst }
    [pscustomobject]@{ Name = $p.name; Version = $p.version; License = $p.license; Files = @($files).Count }
}
$list = $list | Sort-Object Name, Version
$lines = @('Rust の部品の一覧（名前 版 ライセンス）。ライセンスの本文は同じ名前のフォルダにあります', '')
$lines += $list | ForEach-Object { "$($_.Name) $($_.Version) $($_.License)$(if (-not $_.Files) { '（本文の書類なし）' })" }
[IO.File]::WriteAllText((Join-Path $stage 'licenses/rust/一覧.txt'), (($lines -join "`r`n") + "`r`n"), [Text.UTF8Encoding]::new($false))

# ZIP にする
$zip = Join-Path $OutDir "$name.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
$mb = (Get-Item $zip).Length / 1MB
"作りました: $zip"
"大きさ: {0:N2} MB（exe {1:N2} MB・Rust の部品 {2} 個・本文の書類が無いもの {3} 個）" -f $mb, ((Get-Item $exe).Length / 1MB), @($list).Count, @($list | Where-Object Files -eq 0).Count
if ($mb -gt 50) { Write-Warning '50MB を超えました' }
