//! 主の窓。枠は自前で描き（decorations なし）、背景は Windows 11 のマイカにする。
//! 外のページへは移らない・新しい窓を開かない・WebView2 の裏の通信を止める。

use serde::Serialize;
use tauri::webview::NewWindowResponse;
use tauri::{App, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// WebView2 の起動引数。Tauri の既定（msWebOOUI など）を消さないよう、同じものも並べる
const BROWSER_ARGS: &str = concat!(
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,msEdgeTranslate,",
    "AutofillServerCommunication,OptimizationHints,MediaRouter,SpareRendererForSitePerProcess ",
    "--disable-background-networking --disable-component-update --disable-domain-reliability ",
    "--disable-sync --no-pings --disable-client-side-phishing-detection --disable-breakpad ",
    "--no-default-browser-check ",
    // プロキシの自動検出（WPAD: DHCP と DNS の「wpad」）を走らせない。外へ出ないアプリにプロキシは要らない
    "--no-proxy-server"
);

/// 画面に知らせる、窓の飾りの状態
#[derive(Serialize, Clone, Copy)]
pub struct Chrome {
    /// マイカが使えたか（使えないときは画面側で背景を塗る）
    mica: bool,
}

/// アプリ自身の画面だけを開いてよい
fn is_local(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

pub fn create(app: &App) -> tauri::Result<WebviewWindow> {
    let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("pdf-app")
        .inner_size(1280.0, 820.0)
        .min_inner_size(720.0, 520.0)
        .center()
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .visible(false)
        .additional_browser_args(BROWSER_ARGS)
        .on_navigation(is_local)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()?;

    let mica = window_vibrancy::apply_mica(&win, None).is_ok();
    app.manage(Chrome { mica });

    // 画面が自分で出し損ねたときのために、3 秒たったら必ず出す
    let late = win.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(3));
        if !late.is_visible().unwrap_or(true) {
            let _ = late.show();
        }
    });
    Ok(win)
}

#[tauri::command]
pub fn chrome_info(chrome: tauri::State<'_, Chrome>) -> Chrome {
    *chrome
}

/// ツールバーを押したまま動かしたとき、窓を動かす（Windows の移動ループに任せるので、
/// 端へ運んだときのスナップ・最大化からの引きはがしも Windows がやる）。
/// Tauri の start_dragging は使わない。tao は「ドラッグ中」の印を移動ループの終わり
/// （WM_EXITSIZEMOVE）でしか消さないので、動かさずに放すと印が残り、以後のドラッグが全部効かなくなる。
/// ここでは印を持たず、ボタンがまだ押されているときだけ Windows にタイトルバーを押したと伝える。
#[tauri::command]
pub fn drag_window(window: WebviewWindow) {
    #[cfg(windows)]
    {
        let Ok(hwnd) = window.hwnd() else { return };
        let hwnd = hwnd.0 as isize;
        // 窓の操作は窓を作ったスレッド（主スレッド）で行う
        let _ = window.run_on_main_thread(move || unsafe {
            use windows_sys::Win32::Foundation::POINT;
            use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
                GetAsyncKeyState, ReleaseCapture, VK_LBUTTON, VK_RBUTTON,
            };
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                GetCursorPos, GetSystemMetrics, PostMessageW, HTCAPTION, SM_SWAPBUTTON,
                WM_NCLBUTTONDOWN,
            };

            // 左右のボタンを入れ替えている人は、物理的な主ボタンが右になる
            let vk = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
            if (GetAsyncKeyState(vk as i32) as u16) & 0x8000 == 0 {
                return; // もう放している（ただのクリック）
            }
            let mut pt = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut pt) == 0 {
                return;
            }
            // WebView2 が握っているマウスを放してから、タイトルバーを押したことにする
            ReleaseCapture();
            let lparam = (((pt.y as u32) & 0xFFFF) << 16 | ((pt.x as u32) & 0xFFFF)) as isize;
            PostMessageW(hwnd as _, WM_NCLBUTTONDOWN, HTCAPTION as usize, lparam);
        });
    }
}

/// 最大化ボタンに乗ったとき、Windows 11 のスナップレイアウトを出す。
/// 枠を自前で描くと Windows が最大化ボタンの場所を知らないので、Win+Z を送って出す。
/// 窓が手前にないときは何もしない（ほかのアプリにキーを送らない）。
#[tauri::command]
pub fn snap_overlay(window: WebviewWindow) {
    #[cfg(windows)]
    unsafe {
        use std::mem::size_of;
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VK_LWIN,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

        let Ok(hwnd) = window.hwnd() else { return };
        if GetForegroundWindow() as isize != hwnd.0 as isize {
            return;
        }
        let key = |vk: u16, flags: u32| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT { wVk: vk, wScan: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 },
            },
        };
        // 押して放すまでを 1 回で送る（Win が押されたまま残らないように）
        let inputs = [
            key(VK_LWIN, 0),
            key(b'Z' as u16, 0),
            key(b'Z' as u16, KEYEVENTF_KEYUP),
            key(VK_LWIN, KEYEVENTF_KEYUP),
        ];
        SendInput(inputs.len() as u32, inputs.as_ptr(), size_of::<INPUT>() as i32);
    }
}
