use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, BufWriter};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotComputerState {
    pub active: bool,
    pub mode: String,          // "browser" | "win32_desktop"
    pub phase: String,         // "idle" | "planning" | "executing" | "verifying" | "done" | "error"
    pub glow_mode: String,     // "none" | "blue" | "rainbow"
    pub desktop_name: String,  // "Default" (real hybrid desktop) or "GeminiBotsDesktop"
    pub visible_in_ui: bool,
    pub active_window_title: String,
    pub active_url: String,
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub screen_cursor_x: i32,
    pub screen_cursor_y: i32,
    pub cursor_action: String, // "idle" | "move" | "click" | "type" | "key" | "scroll" | "plan"
    pub action_badge: String,
    pub active_bot_name: String,
    pub width: u32,
    pub height: u32,
    pub screenshot_data_url: Option<String>,
    pub accessibility_summary: String,
    pub verified_text: Option<String>,
    pub verification_ok: Option<bool>,
    pub recent_actions: Vec<String>,
    pub updated_at: String,
}

impl Default for BotComputerState {
    fn default() -> Self {
        Self {
            active: false,
            mode: "browser".into(),
            phase: "idle".into(),
            glow_mode: "none".into(),
            desktop_name: "Default".into(),
            visible_in_ui: true,
            active_window_title: "Bot Computer (Ready)".into(),
            active_url: "about:blank".into(),
            cursor_x: 640,
            cursor_y: 380,
            screen_cursor_x: 640,
            screen_cursor_y: 380,
            cursor_action: "idle".into(),
            action_badge: String::new(),
            active_bot_name: "Gemini".into(),
            width: 1280,
            height: 760,
            screenshot_data_url: None,
            accessibility_summary: String::new(),
            verified_text: None,
            verification_ok: None,
            recent_actions: Vec::new(),
            updated_at: Utc::now().to_rfc3339(),
        }
    }
}

struct DaemonHandle {
    _child: Child,
    stdin: BufWriter<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

pub struct BotDesktopManager {
    runtime_dir: PathBuf,
    state: Arc<Mutex<BotComputerState>>,
    browser_daemon: tokio::sync::Mutex<Option<DaemonHandle>>,
    win32_pids: Arc<Mutex<Vec<u32>>>,
    target_hwnd: Arc<Mutex<Option<isize>>>,
    target_meta: Arc<Mutex<Option<(u32, String)>>>,
}

impl BotDesktopManager {
    pub fn new(runtime_dir: PathBuf) -> Self {
        Self {
            runtime_dir,
            state: Arc::new(Mutex::new(BotComputerState::default())),
            browser_daemon: tokio::sync::Mutex::new(None),
            win32_pids: Arc::new(Mutex::new(Vec::new())),
            target_hwnd: Arc::new(Mutex::new(None)),
            target_meta: Arc::new(Mutex::new(None)),
        }
    }

    pub fn get_state(&self) -> BotComputerState {
        self.state.lock().map(|s| s.clone()).unwrap_or_default()
    }

    pub fn set_visibility(&self, visible: bool) -> BotComputerState {
        if let Ok(mut s) = self.state.lock() {
            s.visible_in_ui = visible;
            s.updated_at = Utc::now().to_rfc3339();
            return s.clone();
        }
        BotComputerState::default()
    }

    pub fn set_phase(
        &self,
        phase: &str,
        glow_mode: &str,
        action_badge: &str,
        bot_name: Option<&str>,
    ) -> BotComputerState {
        if let Ok(mut s) = self.state.lock() {
            s.phase = phase.to_string();
            s.glow_mode = glow_mode.to_string();
            s.action_badge = action_badge.to_string();
            if let Some(bn) = bot_name {
                s.active_bot_name = bn.to_string();
            }
            if matches!(phase, "planning" | "executing" | "verifying") {
                s.active = true;
            }
            if phase == "planning" {
                s.cursor_action = "plan".into();
            } else if phase == "idle" {
                s.cursor_action = "idle".into();
            }
            s.updated_at = Utc::now().to_rfc3339();
            return s.clone();
        }
        BotComputerState::default()
    }

    fn push_action_log(&self, entry: String) {
        if let Ok(mut s) = self.state.lock() {
            s.recent_actions.push(format!("[{}] {entry}", Utc::now().format("%H:%M:%S")));
            if s.recent_actions.len() > 24 {
                let drain = s.recent_actions.len() - 24;
                s.recent_actions.drain(0..drain);
            }
            s.updated_at = Utc::now().to_rfc3339();
        }
    }

    async fn call_browser_daemon(&self, payload: Value) -> Result<Value> {
        let mut guard = self.browser_daemon.lock().await;
        if guard.is_none() {
            let script = find_desktop_daemon_script(&self.runtime_dir)?;
            let mut cmd = Command::new("node");
            cmd.arg(&script)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            cmd.creation_flags(0x08000000);
            let mut child = cmd.spawn().context("Failed to start isolated Playwright browser desktop")?;
            let stdin = child.stdin.take().ok_or_else(|| anyhow!("Missing browser daemon stdin"))?;
            let stdout = child.stdout.take().ok_or_else(|| anyhow!("Missing browser daemon stdout"))?;
            *guard = Some(DaemonHandle {
                _child: child,
                stdin: BufWriter::new(stdin),
                stdout: BufReader::new(stdout),
                next_id: 1,
            });
        }

        let handle = guard.as_mut().unwrap();
        let req_id = handle.next_id;
        handle.next_id += 1;

        let mut req_obj = payload;
        if let Some(map) = req_obj.as_object_mut() {
            map.insert("id".into(), json!(req_id));
        }
        let line = serde_json::to_string(&req_obj)?;
        if let Err(e) = handle.stdin.write_all(format!("{line}\n").as_bytes()).await {
            *guard = None;
            return Err(anyhow!("Browser daemon write failed: {e}"));
        }
        if let Err(e) = handle.stdin.flush().await {
            *guard = None;
            return Err(anyhow!("Browser daemon flush failed: {e}"));
        }

        let mut resp_line = String::new();
        let read_res = tokio::time::timeout(
            std::time::Duration::from_secs(45),
            handle.stdout.read_line(&mut resp_line),
        )
        .await;

        let Ok(Ok(n)) = read_res else {
            *guard = None;
            return Err(anyhow!("Isolated browser action timed out or closed"));
        };
        if n == 0 {
            *guard = None;
            return Err(anyhow!("Isolated browser daemon exited unexpectedly"));
        }

        let resp_val: Value = serde_json::from_str(resp_line.trim())?;
        if !resp_val.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            let msg = resp_val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown browser error");
            return Err(anyhow!(msg.to_string()));
        }
        Ok(resp_val.get("result").cloned().unwrap_or(json!({})))
    }

    pub async fn execute_action(&self, args: &Value) -> Result<BotComputerState> {
        let action = args
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("snapshot")
            .trim()
            .to_ascii_lowercase();
        if action == "close" {
            return self.close_session().await;
        }
        let requested_mode = args
            .get("mode")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase());

        let current_mode = requested_mode.unwrap_or_else(|| {
            if matches!(action.as_str(), "launch_app" | "attach_window" | "list_windows" | "set_text") {
                "win32_desktop".into()
            } else if matches!(action.as_str(), "open_url" | "search_web") {
                "browser".into()
            } else if args.get("app").is_some() || args.get("window_title").is_some() {
                "win32_desktop".into()
            } else {
                self.get_state().mode
            }
        });

        if current_mode == "win32_desktop" {
            return self.execute_win32_action(&action, args).await;
        }

        if let Some(u) = args.get("url").and_then(|v| v.as_str()) {
            let parsed = url::Url::parse(u.trim()).context("Invalid URL for browser screen")?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err(anyhow!("Only http/https URLs are supported in isolated browser mode"));
            }
        }

        let res = self.call_browser_daemon(args.clone()).await?;
        let png_b64 = res.get("png_base64").and_then(|v| v.as_str()).unwrap_or("");
        let data_url = if png_b64.is_empty() {
            None
        } else {
            Some(format!("data:image/png;base64,{png_b64}"))
        };

        let label = match action.as_str() {
            "open_url" => format!("Opened {}", res.get("url").and_then(|v| v.as_str()).unwrap_or("")),
            "search_web" => format!("Searched web: {}", args.get("query").and_then(|v| v.as_str()).unwrap_or("")),
            "click" | "double_click" | "right_click" => format!(
                "{action} at ({}, {})",
                res.get("cursor_x").and_then(|v| v.as_i64()).unwrap_or(0),
                res.get("cursor_y").and_then(|v| v.as_i64()).unwrap_or(0)
            ),
            "type_text" | "set_text" => format!(
                "Typed {} chars in browser{}",
                args.get("text").and_then(|v| v.as_str()).unwrap_or("").len(),
                if res.get("verification_ok").and_then(|v| v.as_bool()) == Some(true) {
                    " (verified)"
                } else {
                    ""
                }
            ),
            "press_key" => format!("Pressed key {}", args.get("key").and_then(|v| v.as_str()).unwrap_or("")),
            "scroll" => "Scrolled page".into(),
            _ => "Captured browser snapshot".into(),
        };
        self.push_action_log(label.clone());

        let updated = {
            let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
            st.active = true;
            st.mode = "browser".into();
            apply_phase_and_glow_override(&mut st, args, true);
            st.desktop_name = "Isolated Browser".into();
            st.active_window_title = res
                .get("title")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("Isolated Browser Screen")
                .to_string();
            st.active_url = res
                .get("url")
                .and_then(|v| v.as_str())
                .unwrap_or("about:blank")
                .to_string();
            let cx = res.get("cursor_x").and_then(|v| v.as_i64()).unwrap_or(st.cursor_x as i64) as i32;
            let cy = res.get("cursor_y").and_then(|v| v.as_i64()).unwrap_or(st.cursor_y as i64) as i32;
            st.cursor_x = cx;
            st.cursor_y = cy;
            st.screen_cursor_x = cx;
            st.screen_cursor_y = cy;
            st.cursor_action = match action.as_str() {
                "click" | "double_click" | "right_click" => "click".into(),
                "type_text" | "set_text" => "type".into(),
                "press_key" => "key".into(),
                "scroll" => "scroll".into(),
                _ => "move".into(),
            };
            st.action_badge = label;
            st.width = res.get("viewport_width").and_then(|v| v.as_u64()).unwrap_or(1280) as u32;
            st.height = res.get("viewport_height").and_then(|v| v.as_u64()).unwrap_or(760) as u32;
            if data_url.is_some() {
                st.screenshot_data_url = data_url;
            }
            st.accessibility_summary = res
                .get("accessibility_summary")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            st.verified_text = res
                .get("verified_text")
                .and_then(|v| v.as_str())
                .map(String::from);
            st.verification_ok = res.get("verification_ok").and_then(|v| v.as_bool());
            st.updated_at = Utc::now().to_rfc3339();
            st.clone()
        };

        Ok(updated)
    }

    async fn execute_win32_action(&self, action: &str, args: &Value) -> Result<BotComputerState> {
        #[cfg(not(windows))]
        {
            let _ = (action, args);
            return Err(anyhow!("Win32 Desktop automation is supported on Windows hosts only"));
        }

        #[cfg(windows)]
        {
            let action_owned = action.to_string();
            let args_owned = args.clone();
            let pids_arc = self.win32_pids.clone();
            let hwnd_arc = self.target_hwnd.clone();
            let meta_arc = self.target_meta.clone();
            let prev_state = self.get_state();

            let outcome = tokio::task::spawn_blocking(move || {
                win32_desktop::perform_hybrid_win32_action(
                    &action_owned,
                    &args_owned,
                    &prev_state,
                    &pids_arc,
                    &hwnd_arc,
                    &meta_arc,
                )
            })
            .await
            .map_err(|e| anyhow!("Win32 desktop worker join error: {e}"))??;

            self.push_action_log(outcome.log_summary.clone());
            let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
            st.active = outcome.active;
            st.mode = "win32_desktop".into();
            apply_phase_and_glow_override(&mut st, args, outcome.active);
            st.desktop_name = outcome.desktop_name;
            st.active_window_title = outcome.window_title;
            st.active_url = String::new();
            st.cursor_x = outcome.cursor_x;
            st.cursor_y = outcome.cursor_y;
            st.screen_cursor_x = outcome.screen_cursor_x;
            st.screen_cursor_y = outcome.screen_cursor_y;
            st.cursor_action = outcome.cursor_action;
            st.action_badge = outcome.log_summary;
            st.width = outcome.width;
            st.height = outcome.height;
            if outcome.png_data_url.is_some() {
                st.screenshot_data_url = outcome.png_data_url;
            }
            st.accessibility_summary = outcome.windows_summary;
            st.verified_text = outcome.verified_text;
            st.verification_ok = outcome.verification_ok;
            st.updated_at = Utc::now().to_rfc3339();
            Ok(st.clone())
        }
    }

    pub async fn close_session(&self) -> Result<BotComputerState> {
        let has_browser_daemon = self.browser_daemon.lock().await.is_some();
        if has_browser_daemon {
            let _ = self.call_browser_daemon(json!({ "action": "close" })).await;
            let mut guard = self.browser_daemon.lock().await;
            if let Some(mut handle) = guard.take() {
                let _ = handle._child.kill().await;
            }
        }
        #[cfg(windows)]
        {
            if let Ok(mut h) = self.target_hwnd.lock() {
                *h = None;
            }
            if let Ok(mut m) = self.target_meta.lock() {
                *m = None;
            }
            let pids: Vec<u32> = self
                .win32_pids
                .lock()
                .map(|mut p| std::mem::take(&mut *p))
                .unwrap_or_default();
            win32_desktop::terminate_pids(&pids);
        }
        let mut reset = BotComputerState::default();
        reset.visible_in_ui = self.get_state().visible_in_ui;
        if let Ok(mut guard) = self.state.lock() {
            *guard = reset.clone();
        }
        Ok(reset)
    }
}

const EMBEDDED_DESKTOP_DAEMON_SCRIPT: &str = include_str!("../browser-worker/desktop_daemon.mjs");

fn find_desktop_daemon_script(runtime_dir: &Path) -> Result<PathBuf> {
    let direct = runtime_dir.join("browser-worker").join("desktop_daemon.mjs");
    if direct.exists() {
        return Ok(direct);
    }
    if let Ok(cwd) = std::env::current_dir() {
        let candidate = cwd.join("services").join("runtime").join("browser-worker").join("desktop_daemon.mjs");
        if candidate.exists() {
            return Ok(candidate);
        }
        let candidate2 = cwd.join("browser-worker").join("desktop_daemon.mjs");
        if candidate2.exists() {
            return Ok(candidate2);
        }
    }
    let materialized_dir = std::env::temp_dir().join("geminibots-worker");
    std::fs::create_dir_all(&materialized_dir).context("Failed to create worker script staging dir")?;
    let materialized = materialized_dir.join("desktop_daemon.mjs");
    let needs_write = std::fs::read_to_string(&materialized)
        .map(|existing| existing != EMBEDDED_DESKTOP_DAEMON_SCRIPT)
        .unwrap_or(true);
    if needs_write {
        std::fs::write(&materialized, EMBEDDED_DESKTOP_DAEMON_SCRIPT)
            .context("Failed to materialize embedded desktop_daemon.mjs")?;
    }
    Ok(materialized)
}

fn apply_phase_and_glow_override(st: &mut BotComputerState, args: &Value, active: bool) {
    let req_phase = args
        .get("phase")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let req_glow = args
        .get("glow_mode")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    if let Some(ref p) = req_phase {
        st.phase = p.clone();
        if let Some(ref g) = req_glow {
            st.glow_mode = g.clone();
        } else {
            st.glow_mode = match p.as_str() {
                "planning" => "blue".into(),
                "executing" | "verifying" => "rainbow".into(),
                "idle" | "done" | "error" => "none".into(),
                _ => st.glow_mode.clone(),
            };
        }
    } else if let Some(ref g) = req_glow {
        st.glow_mode = g.clone();
        if g == "blue" {
            st.phase = "planning".into();
        } else if g == "rainbow" {
            st.phase = "executing".into();
        } else if g == "none" && !active {
            st.phase = "idle".into();
        } else if st.phase == "idle" && active {
            st.phase = "executing".into();
        }
    } else if st.phase == "idle" && active {
        st.phase = "executing".into();
        st.glow_mode = "rainbow".into();
    }
}

fn is_interactive_desktop_action(action: &str) -> bool {
    matches!(
        action,
        "click"
            | "double_click"
            | "right_click"
            | "type_text"
            | "set_text"
            | "press_key"
            | "scroll"
            | "move_cursor"
            | "attach_window"
    )
}

pub fn text_matches_readback(readback: &str, expected: &str) -> bool {
    let norm_actual = readback.replace("\r\n", "\n").replace('\r', "\n");
    let norm_expected = expected.replace("\r\n", "\n").replace('\r', "\n");
    if norm_expected.is_empty() {
        return true;
    }
    if norm_actual.contains(&norm_expected) {
        return true;
    }
    let trimmed_exp = norm_expected.trim();
    if !trimmed_exp.is_empty() && norm_actual.contains(trimmed_exp) {
        return true;
    }
    false
}

/// Encodes an RGBA pixel buffer into a crisp PNG data URI after stamping a virtual bot cursor overlay.
pub fn encode_rgba_with_cursor_to_png_data_url(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    cursor_x: i32,
    cursor_y: i32,
) -> Result<String> {
    draw_virtual_cursor(rgba, width as i32, height as i32, cursor_x, cursor_y);
    let mut png_bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(rgba)?;
    }
    Ok(format!("data:image/png;base64,{}", B64.encode(png_bytes)))
}

fn draw_virtual_cursor(rgba: &mut [u8], w: i32, h: i32, cx: i32, cy: i32) {
    for dy in 0..16 {
        let row_w = ((dy * 10) / 15).max(1);
        for dx in 0..=row_w {
            let px = cx + dx;
            let py = cy + dy;
            if px < 0 || py < 0 || px >= w || py >= h {
                continue;
            }
            let idx = ((py * w + px) * 4) as usize;
            if idx + 3 >= rgba.len() {
                continue;
            }
            let is_border = dx == 0 || dx == row_w || dy == 15;
            if is_border {
                rgba[idx] = 255;
                rgba[idx + 1] = 255;
                rgba[idx + 2] = 255;
                rgba[idx + 3] = 255;
            } else {
                rgba[idx] = 56;
                rgba[idx + 1] = 189;
                rgba[idx + 2] = 248;
                rgba[idx + 3] = 255;
            }
        }
    }
}

pub fn ensure_dpi_aware() {
    #[cfg(windows)]
    win32_desktop::ensure_per_monitor_dpi_aware();
}

#[cfg(windows)]
mod win32_desktop {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use std::sync::Once;
    use windows::core::BSTR;
    use windows::Win32::Foundation::HWND as WinRsHwnd;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
        IUIAutomationTextPattern, IUIAutomationValuePattern, TreeScope_Descendants,
        UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_InvokePatternId, UIA_TextPatternId,
        UIA_ValuePatternId,
    };
    use windows_sys::Win32::Foundation::{BOOL, CloseHandle, HWND, LPARAM, POINT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CreateCompatibleBitmap, CreateCompatibleDC,
        DeleteDC, DeleteObject, DIB_RGB_COLORS, GetDC, GetDIBits, ReleaseDC, ScreenToClient,
        SelectObject, SRCCOPY,
    };
    use windows_sys::Win32::Storage::Xps::PrintWindow;
    use windows_sys::Win32::System::StationsAndDesktops::{
        CloseDesktop, CreateDesktopW, EnumDesktopWindows, GetThreadDesktop, SetThreadDesktop,
        DESKTOP_CREATEMENU, DESKTOP_CREATEWINDOW, DESKTOP_ENUMERATE, DESKTOP_HOOKCONTROL,
        DESKTOP_READOBJECTS, DESKTOP_SWITCHDESKTOP, DESKTOP_WRITEOBJECTS, HDESK,
    };
    use windows_sys::Win32::System::Threading::{
        AttachThreadInput, CreateProcessW, GetCurrentThreadId, OpenProcess, TerminateProcess,
        CREATE_NEW_PROCESS_GROUP, PROCESS_INFORMATION, PROCESS_TERMINATE, STARTF_USESHOWWINDOW,
        STARTUPINFOW,
    };
    use windows_sys::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, SetFocus, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP,
        KEYEVENTF_UNICODE, VK_BACK, VK_CONTROL, VK_RETURN, VK_TAB,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, ChildWindowFromPointEx, CWP_SKIPINVISIBLE, EnumChildWindows, EnumWindows,
        GetClassNameW, GetForegroundWindow, GetWindowRect, GetWindowTextW,
        GetWindowThreadProcessId, IsChild, IsIconic, IsWindow, IsWindowVisible, PeekMessageW,
        PostMessageW, SendMessageTimeoutW, SetForegroundWindow, ShowWindow, MSG, PM_NOREMOVE,
        SMTO_ABORTIFHUNG, SW_RESTORE, SW_SHOW, SW_SHOWNORMAL, WM_GETTEXT, WM_GETTEXTLENGTH,
        WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE,
        WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SETTEXT,
    };

    static DPI_INIT: Once = Once::new();

    pub fn ensure_per_monitor_dpi_aware() {
        DPI_INIT.call_once(|| unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        });
    }

    fn ensure_thread_message_queue() {
        unsafe {
            let mut msg: MSG = std::mem::zeroed();
            let _ = PeekMessageW(&mut msg, ptr::null_mut(), 0, 0, PM_NOREMOVE);
        }
    }

    fn pack_lparam(x: i32, y: i32) -> isize {
        ((y as u16 as isize) << 16) | (x as u16 as isize)
    }

    fn screen_to_client_point(hwnd: HWND, screen_x: i32, screen_y: i32) -> (i32, i32) {
        let mut pt = POINT {
            x: screen_x,
            y: screen_y,
        };
        unsafe {
            if ScreenToClient(hwnd, &mut pt) != 0 {
                (pt.x, pt.y)
            } else {
                let mut r: RECT = std::mem::zeroed();
                if GetWindowRect(hwnd, &mut r) != 0 {
                    (screen_x - r.left, screen_y - r.top)
                } else {
                    (screen_x, screen_y)
                }
            }
        }
    }

    const PW_RENDERFULLCONTENT: u32 = 2;
    const GENERIC_ALL_ACCESS: u32 = 0x1000_0000;
    const EM_REPLACESEL_MSG: u32 = 0x00C2;
    const WM_MOUSEWHEEL_MSG: u32 = 0x020A;

    pub struct Win32Outcome {
        pub active: bool,
        pub desktop_name: String,
        pub window_title: String,
        pub cursor_x: i32,
        pub cursor_y: i32,
        pub screen_cursor_x: i32,
        pub screen_cursor_y: i32,
        pub cursor_action: String,
        pub width: u32,
        pub height: u32,
        pub png_data_url: Option<String>,
        pub windows_summary: String,
        pub log_summary: String,
        pub verified_text: Option<String>,
        pub verification_ok: Option<bool>,
    }

    struct DesktopGuard {
        prev_desk: HDESK,
        owned_desk: HDESK,
    }

    impl DesktopGuard {
        unsafe fn switch_isolated() -> Result<Self> {
            let prev_desk = GetThreadDesktop(GetCurrentThreadId());
            let desktop_wide = to_wide("GeminiBotsDesktop");
            let access = GENERIC_ALL_ACCESS
                | DESKTOP_CREATEWINDOW
                | DESKTOP_CREATEMENU
                | DESKTOP_ENUMERATE
                | DESKTOP_HOOKCONTROL
                | DESKTOP_READOBJECTS
                | DESKTOP_WRITEOBJECTS
                | DESKTOP_SWITCHDESKTOP;
            let owned_desk = CreateDesktopW(
                desktop_wide.as_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                access,
                ptr::null(),
            );
            if owned_desk.is_null() {
                return Err(anyhow!(
                    "Failed to create isolated Win32 desktop ({})",
                    std::io::Error::last_os_error()
                ));
            }
            if SetThreadDesktop(owned_desk) == 0 {
                CloseDesktop(owned_desk);
                return Err(anyhow!(
                    "SetThreadDesktop failed ({})",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(Self { prev_desk, owned_desk })
        }
    }

    impl Drop for DesktopGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.prev_desk.is_null() {
                    let _ = SetThreadDesktop(self.prev_desk);
                }
                if !self.owned_desk.is_null() {
                    let _ = CloseDesktop(self.owned_desk);
                }
            }
        }
    }

    struct ComInitGuard {
        should_uninit: bool,
    }

    impl ComInitGuard {
        fn init() -> Self {
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            Self {
                should_uninit: hr.is_ok(),
            }
        }
    }

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    #[derive(Clone)]
    struct WinInfo {
        hwnd: HWND,
        pid: u32,
        title: String,
        class_name: String,
        rect: RECT,
    }

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn terminate_pids(pids: &[u32]) {
        for &pid in pids {
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
                if !h.is_null() {
                    let _ = TerminateProcess(h, 0);
                    let _ = CloseHandle(h);
                }
            }
        }
    }

    pub fn resolve_allowed_app_command(app_name: &str, url_or_arg: Option<&str>) -> Result<String> {
        let lower = app_name.trim().to_ascii_lowercase();
        let arg_clean = url_or_arg.unwrap_or("").trim();
        let cmd = match lower.as_str() {
            "notepad" | "notepad.exe" => {
                if arg_clean.is_empty() {
                    "notepad.exe".to_string()
                } else {
                    format!("notepad.exe \"{}\"", arg_clean.replace('"', ""))
                }
            }
            "calc" | "calculator" | "calc.exe" => "calc.exe".to_string(),
            "mspaint" | "paint" => "mspaint.exe".to_string(),
            "explorer" | "explorer.exe" => {
                if arg_clean.is_empty() {
                    "explorer.exe".to_string()
                } else {
                    format!("explorer.exe \"{}\"", arg_clean.replace('"', ""))
                }
            }
            "edge" | "msedge" | "browser" => {
                let target = if arg_clean.starts_with("http") { arg_clean } else { "about:blank" };
                format!(
                    "\"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe\" --new-window --no-first-run \"{target}\""
                )
            }
            _ => {
                if app_name.contains('&') || app_name.contains('|') || app_name.contains(';') {
                    return Err(anyhow!("Unsafe shell characters in launch_app command"));
                }
                if arg_clean.is_empty() {
                    app_name.trim().to_string()
                } else {
                    format!("{} {}", app_name.trim(), arg_clean)
                }
            }
        };
        Ok(cmd)
    }

    unsafe fn window_class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        String::from_utf16_lossy(&buf[..len.max(0) as usize]).trim().to_string()
    }

    unsafe fn window_title_text(hwnd: HWND) -> String {
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        String::from_utf16_lossy(&buf[..len.max(0) as usize]).trim().to_string()
    }

    unsafe extern "system" fn enum_top_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let vec = &mut *(lparam as *mut Vec<WinInfo>);
        if IsWindowVisible(hwnd) != 0 {
            let title = window_title_text(hwnd);
            let class_name = window_class_name(hwnd);
            if !title.is_empty() && !matches!(class_name.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") {
                let mut rect: RECT = std::mem::zeroed();
                if GetWindowRect(hwnd, &mut rect) != 0 {
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    if w > 80 && h > 50 {
                        let mut pid = 0u32;
                        GetWindowThreadProcessId(hwnd, &mut pid);
                        vec.push(WinInfo {
                            hwnd,
                            pid,
                            title,
                            class_name,
                            rect,
                        });
                    }
                }
            }
        }
        1
    }

    unsafe extern "system" fn enum_child_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let vec = &mut *(lparam as *mut Vec<(HWND, String, RECT)>);
        let class_name = window_class_name(hwnd);
        let mut rect: RECT = std::mem::zeroed();
        let _ = GetWindowRect(hwnd, &mut rect);
        vec.push((hwnd, class_name, rect));
        1
    }

    fn collect_visible_windows(isolated_hdesk: Option<HDESK>) -> Vec<WinInfo> {
        let mut wins: Vec<WinInfo> = Vec::new();
        unsafe {
            if let Some(hd) = isolated_hdesk {
                EnumDesktopWindows(hd, Some(enum_top_cb), &mut wins as *mut _ as LPARAM);
            } else {
                EnumWindows(Some(enum_top_cb), &mut wins as *mut _ as LPARAM);
            }
        }
        wins
    }

    fn find_best_editor_child(parent: HWND) -> (HWND, String, RECT) {
        let mut children: Vec<(HWND, String, RECT)> = Vec::new();
        unsafe {
            EnumChildWindows(parent, Some(enum_child_cb), &mut children as *mut _ as LPARAM);
        }
        let priority = [
            "RichEditD2DPT",
            "RICHEDIT50W",
            "RichEdit20W",
            "Edit",
            "Scintilla",
            "NotepadTextBox",
            "DirectUIHWND",
        ];
        for cls in priority {
            if let Some(found) = children.iter().find(|(_, c, r)| {
                c.eq_ignore_ascii_case(cls) && (r.right - r.left) > 10 && (r.bottom - r.top) > 10
            }) {
                return found.clone();
            }
        }
        for cls in priority {
            if let Some(found) = children.iter().find(|(_, c, _)| c.eq_ignore_ascii_case(cls)) {
                return found.clone();
            }
        }
        let mut rect: RECT = unsafe { std::mem::zeroed() };
        unsafe { GetWindowRect(parent, &mut rect) };
        (parent, unsafe { window_class_name(parent) }, rect)
    }

    fn read_win32_wm_gettext(hwnd: HWND) -> Option<String> {
        unsafe {
            let mut len_res: usize = 0;
            let ok_len = SendMessageTimeoutW(
                hwnd,
                WM_GETTEXTLENGTH,
                0,
                0,
                SMTO_ABORTIFHUNG,
                400,
                &mut len_res,
            );
            if ok_len == 0 {
                return None;
            }
            if len_res == 0 {
                return Some(String::new());
            }
            let cap = (len_res + 2).min(262_144);
            let mut buf = vec![0u16; cap];
            let mut copied: usize = 0;
            let ok_txt = SendMessageTimeoutW(
                hwnd,
                WM_GETTEXT,
                cap as WPARAM,
                buf.as_mut_ptr() as LPARAM,
                SMTO_ABORTIFHUNG,
                600,
                &mut copied,
            );
            if ok_txt == 0 {
                return None;
            }
            let actual = copied.min(buf.len());
            Some(String::from_utf16_lossy(&buf[..actual]))
        }
    }

    fn write_win32_bg_text(hwnd: HWND, class_name: &str, text: &str, replace: bool) -> bool {
        if class_name.eq_ignore_ascii_case("RichEditD2DPT") {
            // Windows 11 Notepad RichEditD2DPT rejects unfocused WM_SETTEXT/EM_REPLACESEL cleanly;
            // we still allow fallback verification rather than trusting a blind return code.
            return false;
        }
        let wide = to_wide(text);
        let mut res: usize = 0;
        unsafe {
            let msg = if replace { WM_SETTEXT } else { EM_REPLACESEL_MSG };
            let wparam = if replace { 0 } else { 1 };
            let ok = SendMessageTimeoutW(
                hwnd,
                msg,
                wparam,
                wide.as_ptr() as LPARAM,
                SMTO_ABORTIFHUNG,
                600,
                &mut res,
            );
            ok != 0 && res != 0
        }
    }

    fn read_uia_text(automation: &IUIAutomation, target_hwnd: HWND, editor_hwnd: HWND) -> Option<String> {
        let try_elem = |h: HWND| -> Option<String> {
            let elem = unsafe { automation.ElementFromHandle(WinRsHwnd(h as _)).ok()? };
            if let Ok(tp) = unsafe { elem.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) } {
                if let Ok(range) = unsafe { tp.DocumentRange() } {
                    if let Ok(bstr) = unsafe { range.GetText(-1) } {
                        return Some(bstr.to_string());
                    }
                }
            }
            if let Ok(vp) = unsafe { elem.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
                if let Ok(bstr) = unsafe { vp.CurrentValue() } {
                    return Some(bstr.to_string());
                }
            }
            None
        };

        if let Some(s) = try_elem(editor_hwnd) {
            return Some(s);
        }
        if editor_hwnd != target_hwnd {
            if let Some(s) = try_elem(target_hwnd) {
                return Some(s);
            }
        }
        // Walk descendants of target_hwnd looking for Document or Edit control
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            if let Ok(cond) = unsafe { automation.CreateTrueCondition() } {
                if let Ok(all) = unsafe { root.FindAll(TreeScope_Descendants, &cond) } {
                    let count = unsafe { all.Length().unwrap_or(0) }.min(48);
                    for i in 0..count {
                        if let Ok(el) = unsafe { all.GetElement(i) } {
                            let ct = unsafe { el.CurrentControlType().ok() };
                            if ct == Some(UIA_DocumentControlTypeId) || ct == Some(UIA_EditControlTypeId) {
                                if let Ok(tp) = unsafe { el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) } {
                                    if let Ok(range) = unsafe { tp.DocumentRange() } {
                                        if let Ok(bstr) = unsafe { range.GetText(-1) } {
                                            return Some(bstr.to_string());
                                        }
                                    }
                                }
                                if let Ok(vp) = unsafe { el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
                                    if let Ok(bstr) = unsafe { vp.CurrentValue() } {
                                        return Some(bstr.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        None
    }

    fn read_control_text(automation: Option<&IUIAutomation>, target_hwnd: HWND, editor_hwnd: HWND) -> String {
        if let Some(auto) = automation {
            if let Some(t) = read_uia_text(auto, target_hwnd, editor_hwnd) {
                if !t.is_empty() {
                    return t;
                }
            }
        }
        if let Some(t) = read_win32_wm_gettext(editor_hwnd) {
            if !t.is_empty() {
                return t;
            }
        }
        if editor_hwnd != target_hwnd {
            if let Some(t) = read_win32_wm_gettext(target_hwnd) {
                return t;
            }
        }
        String::new()
    }

    fn try_uia_set_value(automation: &IUIAutomation, target_hwnd: HWND, editor_hwnd: HWND, text: &str) -> bool {
        let try_set = |el: &IUIAutomationElement| -> bool {
            if let Ok(vp) = unsafe { el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
                let ro = unsafe { vp.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(true) };
                if !ro {
                    let b = BSTR::from(text);
                    if unsafe { vp.SetValue(&b) }.is_ok() {
                        return true;
                    }
                }
            }
            false
        };
        if let Ok(el) = unsafe { automation.ElementFromHandle(WinRsHwnd(editor_hwnd as _)) } {
            if try_set(&el) {
                return true;
            }
        }
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            if let Ok(cond) = unsafe { automation.CreateTrueCondition() } {
                if let Ok(all) = unsafe { root.FindAll(TreeScope_Descendants, &cond) } {
                    let count = unsafe { all.Length().unwrap_or(0) }.min(40);
                    for i in 0..count {
                        if let Ok(el) = unsafe { all.GetElement(i) } {
                            let ct = unsafe { el.CurrentControlType().ok() };
                            if (ct == Some(UIA_EditControlTypeId) || ct == Some(UIA_DocumentControlTypeId))
                                && try_set(&el)
                            {
                                return true;
                            }
                        }
                    }
                }
            }
        }
        false
    }

    fn collect_uia_summary(automation: &IUIAutomation, target_hwnd: HWND) -> String {
        let Ok(root) = (unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) }) else {
            return String::new();
        };
        let Ok(cond) = (unsafe { automation.CreateTrueCondition() }) else {
            return String::new();
        };
        let Ok(all) = (unsafe { root.FindAll(TreeScope_Descendants, &cond) }) else {
            return String::new();
        };
        let count = unsafe { all.Length().unwrap_or(0) }.min(40);
        let mut lines = Vec::new();
        for i in 0..count {
            if let Ok(el) = unsafe { all.GetElement(i) } {
                let name = unsafe { el.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
                let aid = unsafe { el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default() };
                let cls = unsafe { el.CurrentClassName().map(|b| b.to_string()).unwrap_or_default() };
                let rect = unsafe { el.CurrentBoundingRectangle().ok() };
                if name.trim().is_empty() && aid.trim().is_empty() && cls.trim().is_empty() {
                    continue;
                }
                let r_txt = rect
                    .map(|r| format!("[{},{},{}x{}]", r.left, r.top, r.right - r.left, r.bottom - r.top))
                    .unwrap_or_default();
                lines.push(format!("- class=\"{cls}\" name=\"{name}\" id=\"{aid}\" {r_txt}"));
            }
        }
        lines.join("\n")
    }

    fn try_uia_invoke_by_selector(automation: &IUIAutomation, target_hwnd: HWND, selector: &str) -> Option<(i32, i32, String)> {
        let needle = selector.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return None;
        }
        let root = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)).ok()? };
        let cond = unsafe { automation.CreateTrueCondition().ok()? };
        let all = unsafe { root.FindAll(TreeScope_Descendants, &cond).ok()? };
        let count = unsafe { all.Length().unwrap_or(0) }.min(80);
        for i in 0..count {
            if let Ok(el) = unsafe { all.GetElement(i) } {
                let name = unsafe { el.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
                let aid = unsafe { el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default() };
                if name.to_ascii_lowercase().contains(&needle) || aid.to_ascii_lowercase().contains(&needle) {
                    let rect = unsafe { el.CurrentBoundingRectangle().ok() };
                    let (cx, cy) = rect
                        .map(|r| ((r.left + r.right) / 2, (r.top + r.bottom) / 2))
                        .unwrap_or((0, 0));
                    if let Ok(inv) = unsafe { el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) } {
                        if unsafe { inv.Invoke() }.is_ok() {
                            return Some((cx, cy, if name.is_empty() { aid } else { name }));
                        }
                    }
                    let _ = unsafe { el.SetFocus() };
                    return Some((cx, cy, if name.is_empty() { aid } else { name }));
                }
            }
        }
        None
    }

    fn focus_uia_editor_descendant(automation: &IUIAutomation, target_hwnd: HWND, editor_hwnd: HWND) {
        if let Ok(el) = unsafe { automation.ElementFromHandle(WinRsHwnd(editor_hwnd as _)) } {
            let _ = unsafe { el.SetFocus() };
        }
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            if let Ok(cond) = unsafe { automation.CreateTrueCondition() } {
                if let Ok(all) = unsafe { root.FindAll(TreeScope_Descendants, &cond) } {
                    let count = unsafe { all.Length().unwrap_or(0) }.min(40);
                    for i in 0..count {
                        if let Ok(el) = unsafe { all.GetElement(i) } {
                            let ct = unsafe { el.CurrentControlType().ok() };
                            if ct == Some(UIA_DocumentControlTypeId) || ct == Some(UIA_EditControlTypeId) {
                                let _ = unsafe { el.SetFocus() };
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    fn send_unicode_text_via_sendinput(text: &str, select_all_first: bool) -> Result<()> {
        let mut inputs: Vec<INPUT> = Vec::new();
        if select_all_first {
            // Ctrl+A
            inputs.push(make_vk_input(VK_CONTROL, false));
            inputs.push(make_vk_input(0x41, false));
            inputs.push(make_vk_input(0x41, true));
            inputs.push(make_vk_input(VK_CONTROL, true));
        }

        let norm = text.replace("\r\n", "\n");
        if select_all_first && norm.is_empty() {
            inputs.push(make_vk_input(VK_BACK, false));
            inputs.push(make_vk_input(VK_BACK, true));
        }
        for unit in norm.encode_utf16() {
            if unit == b'\n' as u16 {
                inputs.push(make_vk_input(VK_RETURN, false));
                inputs.push(make_vk_input(VK_RETURN, true));
            } else if unit == b'\t' as u16 {
                inputs.push(make_vk_input(VK_TAB, false));
                inputs.push(make_vk_input(VK_TAB, true));
            } else {
                inputs.push(make_unicode_input(unit, false));
                inputs.push(make_unicode_input(unit, true));
            }
        }

        for chunk in inputs.chunks(40) {
            let sent = unsafe {
                SendInput(
                    chunk.len() as u32,
                    chunk.as_ptr(),
                    std::mem::size_of::<INPUT>() as i32,
                )
            };
            if sent == 0 {
                return Err(anyhow!(
                    "SendInput blocked or failed (OS error {})",
                    std::io::Error::last_os_error()
                ));
            }
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
        Ok(())
    }

    fn make_vk_input(vk: u16, key_up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if key_up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    fn make_unicode_input(scan: u16, key_up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: 0,
                    wScan: scan,
                    dwFlags: KEYEVENTF_UNICODE | if key_up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    pub fn verify_written_text(actual: &str, expected: &str, replace: bool) -> bool {
        let a_norm = actual
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .trim_end_matches('\0')
            .to_string();
        let e_norm = expected
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .trim_end_matches('\0')
            .to_string();
        if replace {
            if e_norm.is_empty() {
                return a_norm.trim().is_empty();
            }
            if a_norm == e_norm {
                return true;
            }
            if !e_norm.ends_with('\n') && a_norm.trim_end_matches('\n') == e_norm {
                return true;
            }
            false
        } else {
            text_matches_readback(&a_norm, &e_norm)
        }
    }

    fn send_vk_with_focus_restore(
        automation: Option<&IUIAutomation>,
        target_hwnd: HWND,
        editor_hwnd: HWND,
        vk: u16,
    ) -> Result<()> {
        unsafe {
            ensure_thread_message_queue();
            let prev_fg = GetForegroundWindow();
            let cur_tid = GetCurrentThreadId();
            let prev_tid = if !prev_fg.is_null() {
                GetWindowThreadProcessId(prev_fg, ptr::null_mut())
            } else {
                0
            };
            let tgt_tid = GetWindowThreadProcessId(target_hwnd, ptr::null_mut());
            let ed_tid = GetWindowThreadProcessId(editor_hwnd, ptr::null_mut());
            if prev_tid != 0 && prev_tid != cur_tid {
                AttachThreadInput(cur_tid, prev_tid, 1);
            }
            if tgt_tid != 0 && tgt_tid != cur_tid {
                AttachThreadInput(cur_tid, tgt_tid, 1);
            }
            if ed_tid != 0 && ed_tid != cur_tid && ed_tid != tgt_tid {
                AttachThreadInput(cur_tid, ed_tid, 1);
            }
            if IsIconic(target_hwnd) != 0 {
                ShowWindow(target_hwnd, SW_RESTORE);
            }
            let _ = BringWindowToTop(target_hwnd);
            let _ = SetForegroundWindow(target_hwnd);
            SetFocus(editor_hwnd);
            if let Some(auto) = automation {
                focus_uia_editor_descendant(auto, target_hwnd, editor_hwnd);
            }
            std::thread::sleep(std::time::Duration::from_millis(55));

            let fg_now = GetForegroundWindow();
            let focused_ok = fg_now == target_hwnd || IsChild(target_hwnd, fg_now) != 0;
            let res = if focused_ok {
                let pair = [make_vk_input(vk, false), make_vk_input(vk, true)];
                let sent = SendInput(pair.len() as u32, pair.as_ptr(), std::mem::size_of::<INPUT>() as i32);
                std::thread::sleep(std::time::Duration::from_millis(60));
                if sent == 0 {
                    Err(anyhow!("SendInput failed while sending key"))
                } else {
                    Ok(())
                }
            } else {
                Err(anyhow!("Target window refused foreground activation for key input"))
            };

            if !prev_fg.is_null() && prev_fg != target_hwnd {
                let _ = SetForegroundWindow(prev_fg);
            }
            if ed_tid != 0 && ed_tid != cur_tid && ed_tid != tgt_tid {
                AttachThreadInput(cur_tid, ed_tid, 0);
            }
            if tgt_tid != 0 && tgt_tid != cur_tid {
                AttachThreadInput(cur_tid, tgt_tid, 0);
            }
            if prev_tid != 0 && prev_tid != cur_tid {
                AttachThreadInput(cur_tid, prev_tid, 0);
            }
            res
        }
    }

    fn window_matches_query(w: &WinInfo, query: &str) -> bool {
        let q = query.trim().to_ascii_lowercase();
        if q.is_empty() {
            return false;
        }
        let title_l = w.title.to_ascii_lowercase();
        let cls_l = w.class_name.to_ascii_lowercase();
        if title_l.contains(&q) || cls_l.contains(&q) {
            return true;
        }
        if q.contains("notepad") && w.class_name.eq_ignore_ascii_case("Notepad") {
            return true;
        }
        if (q == "mspaint" || q == "paint")
            && (w.class_name.eq_ignore_ascii_case("MSPaintApp") || title_l.contains("paint"))
        {
            return true;
        }
        if (q == "calc" || q == "calc.exe" || q == "calculator") && title_l.contains("calculator") {
            return true;
        }
        if (q == "edge" || q == "msedge") && title_l.contains("edge") {
            return true;
        }
        false
    }

    pub fn select_matching_window_idx(
        candidates: &[(isize, bool)],
        action: &str,
        saved_hwnd: Option<isize>,
    ) -> Option<usize> {
        if candidates.is_empty() {
            return None;
        }
        if action != "attach_window" {
            if let Some(saved) = saved_hwnd {
                if let Some(idx) = candidates.iter().position(|(h, _)| *h == saved) {
                    return Some(idx);
                }
            }
        }
        candidates
            .iter()
            .position(|(_, has_editor)| *has_editor)
            .or(Some(0))
    }

    pub fn compute_launch_startup_flags(isolated: bool) -> (u32, u16, u32) {
        let (dw_flags, show_cmd) = if !isolated {
            (STARTF_USESHOWWINDOW, SW_SHOWNORMAL as u16)
        } else {
            (0, 0)
        };
        (dw_flags, show_cmd, CREATE_NEW_PROCESS_GROUP)
    }

    pub fn record_new_launched_pid(
        pids: &mut Vec<u32>,
        before_pids: &std::collections::HashSet<u32>,
        is_new_window: bool,
        pid: u32,
    ) -> bool {
        if is_new_window && pid != 0 && !before_pids.contains(&pid) && !pids.contains(&pid) {
            pids.push(pid);
            true
        } else {
            false
        }
    }

    fn save_target_ref(
        hwnd_arc: &Arc<Mutex<Option<isize>>>,
        meta_arc: &Arc<Mutex<Option<(u32, String)>>>,
        win: &WinInfo,
    ) {
        if let Ok(mut h) = hwnd_arc.lock() {
            *h = Some(win.hwnd as isize);
        }
        if let Ok(mut m) = meta_arc.lock() {
            *m = Some((win.pid, win.class_name.clone()));
        }
    }

    fn clear_target_ref(
        hwnd_arc: &Arc<Mutex<Option<isize>>>,
        meta_arc: &Arc<Mutex<Option<(u32, String)>>>,
    ) {
        if let Ok(mut h) = hwnd_arc.lock() {
            *h = None;
        }
        if let Ok(mut m) = meta_arc.lock() {
            *m = None;
        }
    }

    pub fn perform_hybrid_win32_action(
        action: &str,
        args: &Value,
        prev_state: &BotComputerState,
        pids_arc: &Arc<Mutex<Vec<u32>>>,
        hwnd_arc: &Arc<Mutex<Option<isize>>>,
        meta_arc: &Arc<Mutex<Option<(u32, String)>>>,
    ) -> Result<Win32Outcome> {
        ensure_per_monitor_dpi_aware();
        ensure_thread_message_queue();
        let isolated = args.get("isolated").and_then(|v| v.as_bool()).unwrap_or(false);
        let _desk_guard = if isolated {
            Some(unsafe { DesktopGuard::switch_isolated()? })
        } else {
            None
        };
        let _com_guard = ComInitGuard::init();
        let automation: Option<IUIAutomation> =
            unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok() };
        let isolated_hdesk = _desk_guard.as_ref().map(|g| g.owned_desk);
        let desktop_name = if isolated {
            "GeminiBotsDesktop".to_string()
        } else {
            "Default".to_string()
        };

        let mut cursor_x = args.get("x").and_then(|v| v.as_i64()).unwrap_or(prev_state.cursor_x as i64) as i32;
        let mut cursor_y = args.get("y").and_then(|v| v.as_i64()).unwrap_or(prev_state.cursor_y as i64) as i32;
        let mut screen_cursor_x = prev_state.screen_cursor_x;
        let mut screen_cursor_y = prev_state.screen_cursor_y;
        let mut cursor_action = "move".to_string();
        let mut log_summary = format!("Desktop action: {action}");
        let mut verified_text: Option<String> = None;
        let mut verification_ok: Option<bool> = None;

        if action == "launch_app" {
            let app = args.get("app").and_then(|v| v.as_str()).unwrap_or("notepad");
            let arg = args.get("arg").and_then(|v| v.as_str());
            let before_wins = collect_visible_windows(isolated_hdesk);
            let before_hwnds: std::collections::HashSet<isize> =
                before_wins.iter().map(|w| w.hwnd as isize).collect();
            let before_pids: std::collections::HashSet<u32> =
                before_wins.iter().map(|w| w.pid).collect();

            let mut cmd_wide = to_wide(&resolve_allowed_app_command(app, arg)?);
            let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
            si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            let (dw_flags, show_cmd, creation_flags) = compute_launch_startup_flags(isolated);
            si.dwFlags = dw_flags;
            si.wShowWindow = show_cmd;
            let desk_path_wide = if isolated {
                Some(to_wide("winsta0\\GeminiBotsDesktop"))
            } else {
                None
            };
            if let Some(ref dw) = desk_path_wide {
                si.lpDesktop = dw.as_ptr() as *mut u16;
            }
            let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
            let spawned = unsafe {
                CreateProcessW(
                    ptr::null(),
                    cmd_wide.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    0,
                    creation_flags,
                    ptr::null(),
                    ptr::null(),
                    &si,
                    &mut pi,
                )
            };
            if spawned == 0 {
                return Err(anyhow!(
                    "Failed to launch app '{app}': {}",
                    std::io::Error::last_os_error()
                ));
            }
            let spawned_pid = pi.dwProcessId;
            if let Ok(mut pids) = pids_arc.lock() {
                if !pids.contains(&spawned_pid) {
                    pids.push(spawned_pid);
                }
            }
            unsafe {
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
            }

            let app_lower = app.trim().to_ascii_lowercase();
            let mut found_win: Option<WinInfo> = None;
            let mut launch_found_new_window = false;
            for _ in 0..20 {
                std::thread::sleep(std::time::Duration::from_millis(150));
                let cur = collect_visible_windows(isolated_hdesk);
                if let Some(w) = cur.iter().find(|w| w.pid == spawned_pid) {
                    launch_found_new_window = !before_hwnds.contains(&(w.hwnd as isize));
                    found_win = Some(w.clone());
                    break;
                }
                if let Some(w) = cur.iter().find(|w| {
                    !before_hwnds.contains(&(w.hwnd as isize)) && window_matches_query(w, &app_lower)
                }) {
                    launch_found_new_window = true;
                    found_win = Some(w.clone());
                    break;
                }
            }
            if found_win.is_none() {
                // Windows 11 single-instance packaged apps (e.g. Store Notepad) may reuse an existing window/tab
                let cur = collect_visible_windows(isolated_hdesk);
                found_win = cur.into_iter().find(|w| window_matches_query(w, &app_lower));
                if let Some(ref fw) = found_win {
                    launch_found_new_window = !before_hwnds.contains(&(fw.hwnd as isize));
                }
            }
            if let Some(mut fw) = found_win {
                let mut real_pid = fw.pid;
                unsafe {
                    let mut queried_pid = 0u32;
                    GetWindowThreadProcessId(fw.hwnd, &mut queried_pid);
                    if queried_pid != 0 {
                        real_pid = queried_pid;
                    }
                }
                if let Ok(mut pids) = pids_arc.lock() {
                    record_new_launched_pid(&mut pids, &before_pids, launch_found_new_window, real_pid);
                }
                if app_lower.contains("notepad") {
                    for _ in 0..14 {
                        let cur = collect_visible_windows(isolated_hdesk);
                        // Store Notepad may create a second HWND (with RichEditD2DPT) and later hide the initial frame
                        if let Some(better) = cur.iter().find(|w| {
                            (w.pid == real_pid || (!before_hwnds.contains(&(w.hwnd as isize)) && window_matches_query(w, &app_lower)))
                                && {
                                    let (ed_h, ed_cls, _) = find_best_editor_child(w.hwnd);
                                    ed_h != w.hwnd || ed_cls.eq_ignore_ascii_case("RichEditD2DPT")
                                }
                        }) {
                            fw = better.clone();
                            launch_found_new_window = !before_hwnds.contains(&(fw.hwnd as isize));
                            break;
                        }
                        let (ed_h, ed_cls, _) = find_best_editor_child(fw.hwnd);
                        if ed_h != fw.hwnd || ed_cls.eq_ignore_ascii_case("RichEditD2DPT") {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(120));
                    }
                    let mut final_pid = fw.pid;
                    unsafe {
                        let mut queried_pid = 0u32;
                        GetWindowThreadProcessId(fw.hwnd, &mut queried_pid);
                        if queried_pid != 0 {
                            final_pid = queried_pid;
                        }
                    }
                    if let Ok(mut pids) = pids_arc.lock() {
                        record_new_launched_pid(&mut pids, &before_pids, launch_found_new_window, final_pid);
                    }
                }
                save_target_ref(hwnd_arc, meta_arc, &fw);
                cursor_x = ((fw.rect.right - fw.rect.left) / 2).max(10);
                cursor_y = ((fw.rect.bottom - fw.rect.top) / 2).max(10);
                screen_cursor_x = fw.rect.left + cursor_x;
                screen_cursor_y = fw.rect.top + cursor_y;
                log_summary = format!("Launched '{}' ({})", app, fw.title);
            } else {
                clear_target_ref(hwnd_arc, meta_arc);
                log_summary = format!("Launched '{app}' (waiting for window)");
            }
        }

        let wins = collect_visible_windows(isolated_hdesk);
        let explicit_app = args
            .get("window_title")
            .or_else(|| args.get("app"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        let saved_hwnd_opt = hwnd_arc.lock().ok().and_then(|g| *g);
        let mut target_win: Option<WinInfo> = None;
        if let Some(ref query) = explicit_app {
            let matching: Vec<&WinInfo> = wins.iter().filter(|w| window_matches_query(w, query)).collect();
            let candidates: Vec<(isize, bool)> = matching
                .iter()
                .map(|w| (w.hwnd as isize, find_best_editor_child(w.hwnd).0 != w.hwnd))
                .collect();
            if let Some(idx) = select_matching_window_idx(&candidates, action, saved_hwnd_opt) {
                target_win = Some(matching[idx].clone());
            }
            if let Some(ref tw) = target_win {
                save_target_ref(hwnd_arc, meta_arc, tw);
            }
        }
        if target_win.is_none() && (explicit_app.is_none() || action == "launch_app") {
            if let Some(saved) = saved_hwnd_opt {
                let h = saved as HWND;
                if unsafe { IsWindow(h) != 0 && IsWindowVisible(h) != 0 } {
                    target_win = wins.iter().find(|w| w.hwnd == h).cloned().or_else(|| {
                        if isolated {
                            None
                        } else {
                            let mut rect: RECT = unsafe { std::mem::zeroed() };
                            unsafe { GetWindowRect(h, &mut rect) };
                            let mut pid = 0u32;
                            unsafe { GetWindowThreadProcessId(h, &mut pid) };
                            Some(WinInfo {
                                hwnd: h,
                                pid,
                                title: unsafe { window_title_text(h) },
                                class_name: unsafe { window_class_name(h) },
                                rect,
                            })
                        }
                    });
                }
            }
            // If Store Notepad hid its initial splash HWND and replaced it with a second HWND in the same PID
            if target_win.is_none() {
                let saved_meta = meta_arc.lock().ok().and_then(|g| g.clone());
                if let Some((saved_pid, saved_cls)) = saved_meta {
                    if saved_pid != 0 {
                        let pid_matches: Vec<&WinInfo> = wins
                            .iter()
                            .filter(|w| w.pid == saved_pid && w.class_name.eq_ignore_ascii_case(&saved_cls))
                            .collect();
                        target_win = pid_matches
                            .iter()
                            .copied()
                            .find(|w| find_best_editor_child(w.hwnd).0 != w.hwnd)
                            .or_else(|| pid_matches.first().copied())
                            .cloned();
                        if let Some(ref tw) = target_win {
                            save_target_ref(hwnd_arc, meta_arc, tw);
                        }
                    }
                }
            }
        }
        if target_win.is_none() && explicit_app.is_none() {
            if action != "list_windows"
                && action != "launch_app"
                && !is_interactive_desktop_action(action)
            {
                target_win = wins.first().cloned();
            }
        }

        if let Some(ref tw) = target_win {
            let hwnd = tw.hwnd;
            unsafe {
                ShowWindow(hwnd, SW_SHOW);
            }
            let (editor_hwnd, editor_cls, editor_rect) = find_best_editor_child(hwnd);
            let win_w = (tw.rect.right - tw.rect.left).max(120);
            let win_h = (tw.rect.bottom - tw.rect.top).max(100);

            match action {
                "move_cursor" => {
                    cursor_x = cursor_x.clamp(0, win_w - 1);
                    cursor_y = cursor_y.clamp(0, win_h - 1);
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    cursor_action = "move".into();
                    let (cx, cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                    let lparam = pack_lparam(cx, cy);
                    unsafe { PostMessageW(hwnd, WM_MOUSEMOVE, 0, lparam) };
                    log_summary = format!("Moved Bot Cursor to ({screen_cursor_x}, {screen_cursor_y})");
                }
                "click" | "double_click" | "right_click" => {
                    cursor_action = "click".into();
                    if let Some(sel) = args.get("selector").and_then(|v| v.as_str()) {
                        if let Some(ref auto) = automation {
                            if let Some((cx, cy, matched)) = try_uia_invoke_by_selector(auto, hwnd, sel) {
                                screen_cursor_x = cx;
                                screen_cursor_y = cy;
                                cursor_x = (cx - tw.rect.left).clamp(0, win_w - 1);
                                cursor_y = (cy - tw.rect.top).clamp(0, win_h - 1);
                                log_summary = format!("Invoked UIA control '{matched}'");
                            } else {
                                return Err(anyhow!("Could not find UIA control matching selector '{sel}' in '{}'", tw.title));
                            }
                        }
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                        screen_cursor_x = tw.rect.left + cursor_x;
                        screen_cursor_y = tw.rect.top + cursor_y;
                        let (hwnd_cx, hwnd_cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                        let pt = POINT {
                            x: hwnd_cx,
                            y: hwnd_cy,
                        };
                        let child = unsafe { ChildWindowFromPointEx(hwnd, pt, CWP_SKIPINVISIBLE) };
                        let target_click = if !child.is_null() { child } else { hwnd };
                        let (tgt_cx, tgt_cy) = screen_to_client_point(target_click, screen_cursor_x, screen_cursor_y);
                        let lparam = pack_lparam(tgt_cx, tgt_cy);
                        unsafe {
                            PostMessageW(target_click, WM_MOUSEMOVE, 0, lparam);
                            match action {
                                "double_click" => {
                                    PostMessageW(target_click, WM_LBUTTONDBLCLK, 1, lparam);
                                    PostMessageW(target_click, WM_LBUTTONUP, 0, lparam);
                                }
                                "right_click" => {
                                    PostMessageW(target_click, WM_RBUTTONDOWN, 2, lparam);
                                    PostMessageW(target_click, WM_RBUTTONUP, 0, lparam);
                                }
                                _ => {
                                    PostMessageW(target_click, WM_LBUTTONDOWN, 1, lparam);
                                    PostMessageW(target_click, WM_LBUTTONUP, 0, lparam);
                                }
                            }
                        }
                        log_summary = format!("Bot {action} at ({screen_cursor_x}, {screen_cursor_y}) in '{}'", tw.title);
                    }
                }
                "type_text" | "set_text" => {
                    cursor_action = "type".into();
                    let txt = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let replace = action == "set_text"
                        || args.get("replace").and_then(|v| v.as_bool()).unwrap_or(false);
                    let ed_cx = ((editor_rect.left + editor_rect.right) / 2).max(tw.rect.left + 20);
                    let ed_cy = ((editor_rect.top + editor_rect.bottom) / 2).max(tw.rect.top + 40);
                    screen_cursor_x = ed_cx;
                    screen_cursor_y = ed_cy;
                    cursor_x = (ed_cx - tw.rect.left).clamp(0, win_w - 1);
                    cursor_y = (ed_cy - tw.rect.top).clamp(0, win_h - 1);

                    let before_text = read_control_text(automation.as_ref(), hwnd, editor_hwnd);
                    let before_norm = before_text.replace("\r\n", "\n").replace('\r', "\n");
                    let uia_target_text = if replace {
                        txt.to_string()
                    } else {
                        format!("{before_norm}{txt}")
                    };
                    let mut wrote_and_verified = false;
                    let mut after_text = String::new();

                    // Tier 1: Background UIA ValuePattern (no focus steal; supports both set_text and type_text append)
                    if let Some(ref auto) = automation {
                        if try_uia_set_value(auto, hwnd, editor_hwnd, &uia_target_text) {
                            std::thread::sleep(std::time::Duration::from_millis(60));
                            after_text = read_control_text(automation.as_ref(), hwnd, editor_hwnd);
                            if verify_written_text(&after_text, &uia_target_text, true) {
                                wrote_and_verified = true;
                            }
                        }
                    }

                    // Tier 2: Background child HWND WM_SETTEXT / EM_REPLACESEL (no focus steal)
                    if !wrote_and_verified && write_win32_bg_text(editor_hwnd, &editor_cls, txt, replace) {
                        std::thread::sleep(std::time::Duration::from_millis(60));
                        after_text = read_control_text(automation.as_ref(), hwnd, editor_hwnd);
                        if verify_written_text(&after_text, txt, replace) {
                            wrote_and_verified = true;
                        }
                    }

                    // Tier 3: Brief focus-save -> target focus -> SendInput Unicode -> focus-restore (needed for Win11 RichEditD2DPT when UIA ValuePattern isn't writable)
                    if !wrote_and_verified && !isolated {
                        unsafe {
                            let prev_fg = GetForegroundWindow();
                            let cur_tid = GetCurrentThreadId();
                            let prev_tid = if !prev_fg.is_null() {
                                GetWindowThreadProcessId(prev_fg, ptr::null_mut())
                            } else {
                                0
                            };
                            let tgt_tid = GetWindowThreadProcessId(hwnd, ptr::null_mut());
                            let ed_tid = GetWindowThreadProcessId(editor_hwnd, ptr::null_mut());
                            if prev_tid != 0 && prev_tid != cur_tid {
                                AttachThreadInput(cur_tid, prev_tid, 1);
                            }
                            if tgt_tid != 0 && tgt_tid != cur_tid {
                                AttachThreadInput(cur_tid, tgt_tid, 1);
                            }
                            if ed_tid != 0 && ed_tid != cur_tid && ed_tid != tgt_tid {
                                AttachThreadInput(cur_tid, ed_tid, 1);
                            }
                            if IsIconic(hwnd) != 0 {
                                ShowWindow(hwnd, SW_RESTORE);
                            }
                            let _ = BringWindowToTop(hwnd);
                            let _ = SetForegroundWindow(hwnd);
                            SetFocus(editor_hwnd);
                            if let Some(ref auto) = automation {
                                focus_uia_editor_descendant(auto, hwnd, editor_hwnd);
                            }
                            std::thread::sleep(std::time::Duration::from_millis(75));

                            let fg_now = GetForegroundWindow();
                            let has_fg = fg_now == hwnd || IsChild(hwnd, fg_now) != 0;
                            let send_res = if has_fg {
                                let r = send_unicode_text_via_sendinput(txt, replace);
                                for wait_ms in [70u64, 100, 140] {
                                    std::thread::sleep(std::time::Duration::from_millis(wait_ms));
                                    after_text = read_control_text(automation.as_ref(), hwnd, editor_hwnd);
                                    if verify_written_text(&after_text, txt, replace) {
                                        break;
                                    }
                                }
                                r
                            } else {
                                Err(anyhow!(
                                    "Could not safely activate target window '{}' without risking keystroke leakage into another app",
                                    tw.title
                                ))
                            };

                            if !prev_fg.is_null() && prev_fg != hwnd {
                                let _ = SetForegroundWindow(prev_fg);
                            }
                            if ed_tid != 0 && ed_tid != cur_tid && ed_tid != tgt_tid {
                                AttachThreadInput(cur_tid, ed_tid, 0);
                            }
                            if tgt_tid != 0 && tgt_tid != cur_tid {
                                AttachThreadInput(cur_tid, tgt_tid, 0);
                            }
                            if prev_tid != 0 && prev_tid != cur_tid {
                                AttachThreadInput(cur_tid, prev_tid, 0);
                            }
                            send_res?;
                        }
                        wrote_and_verified = verify_written_text(&after_text, txt, replace);
                    }

                    verified_text = Some(after_text.chars().take(1200).collect());
                    verification_ok = Some(wrote_and_verified);
                    if !wrote_and_verified {
                        return Err(anyhow!(
                            "Text write verification failed on '{}' (control='{}'): readback remained '{}'. Will not falsely claim success.",
                            tw.title,
                            editor_cls,
                            after_text.chars().take(120).collect::<String>()
                        ));
                    }
                    log_summary = format!(
                        "Verified wrote {} chars into '{}' ({})",
                        txt.len(),
                        tw.title,
                        editor_cls
                    );
                }
                "press_key" => {
                    cursor_action = "key".into();
                    let key_name = args.get("key").and_then(|v| v.as_str()).unwrap_or("Return");
                    let vk: u16 = match key_name.to_ascii_lowercase().as_str() {
                        "enter" | "return" => 0x0D,
                        "tab" => 0x09,
                        "escape" | "esc" => 0x1B,
                        "backspace" => 0x08,
                        "space" => 0x20,
                        _ => 0x0D,
                    };
                    if !isolated && editor_cls.eq_ignore_ascii_case("RichEditD2DPT") {
                        if let Err(fg_err) = send_vk_with_focus_restore(automation.as_ref(), hwnd, editor_hwnd, vk) {
                            let mut bg_applied = false;
                            if matches!(vk, 0x0D | 0x09 | 0x20 | 0x08) {
                                if let Some(ref auto) = automation {
                                    let before_norm = read_control_text(Some(auto), hwnd, editor_hwnd)
                                        .replace("\r\n", "\n")
                                        .replace('\r', "\n");
                                    let next_txt = match vk {
                                        0x0D => format!("{before_norm}\n"),
                                        0x09 => format!("{before_norm}\t"),
                                        0x20 => format!("{before_norm} "),
                                        0x08 => {
                                            let mut s = before_norm;
                                            s.pop();
                                            s
                                        }
                                        _ => before_norm,
                                    };
                                    if try_uia_set_value(auto, hwnd, editor_hwnd, &next_txt) {
                                        std::thread::sleep(std::time::Duration::from_millis(60));
                                        let after = read_control_text(Some(auto), hwnd, editor_hwnd);
                                        if verify_written_text(&after, &next_txt, true) {
                                            verified_text = Some(after.chars().take(1200).collect());
                                            verification_ok = Some(true);
                                            bg_applied = true;
                                        }
                                    }
                                }
                            }
                            if !bg_applied {
                                return Err(fg_err);
                            }
                        }
                    } else {
                        unsafe {
                            PostMessageW(editor_hwnd, WM_KEYDOWN, vk as WPARAM, 0);
                            PostMessageW(editor_hwnd, WM_KEYUP, vk as WPARAM, 0);
                        }
                    }
                    log_summary = format!("Sent key '{key_name}' to '{}'", tw.title);
                }
                "scroll" => {
                    cursor_action = "scroll".into();
                    let delta_y = args
                        .get("delta_y")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(240)
                        .clamp(-2400, 2400);
                    if args.get("x").is_none() && args.get("y").is_none() {
                        cursor_x = (win_w / 2).max(10);
                        cursor_y = (win_h / 2).max(10);
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                    }
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    let target_scroll = if editor_hwnd != hwnd {
                        editor_hwnd
                    } else {
                        let (hwnd_cx, hwnd_cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                        let pt = POINT {
                            x: hwnd_cx,
                            y: hwnd_cy,
                        };
                        let child = unsafe { ChildWindowFromPointEx(hwnd, pt, CWP_SKIPINVISIBLE) };
                        if !child.is_null() { child } else { hwnd }
                    };
                    let wheel_delta = (-delta_y) as i16;
                    let wparam = (wheel_delta as u16 as usize) << 16;
                    let lparam = pack_lparam(screen_cursor_x, screen_cursor_y);
                    unsafe {
                        PostMessageW(target_scroll, WM_MOUSEWHEEL_MSG, wparam, lparam);
                    }
                    log_summary = format!("Scrolled ({delta_y}) in '{}'", tw.title);
                }
                "launch_app" | "attach_window" => {
                    if args.get("x").is_none() && args.get("y").is_none() {
                        cursor_x = (win_w / 2).max(10);
                        cursor_y = (win_h / 2).max(10);
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                    }
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    if let Some(ref auto) = automation {
                        let txt = read_control_text(Some(auto), hwnd, editor_hwnd);
                        if !txt.is_empty() {
                            verified_text = Some(txt.chars().take(1200).collect());
                        }
                    }
                    if action == "attach_window" {
                        log_summary = format!("Attached to '{}' ({})", tw.title, tw.class_name);
                    }
                }
                _ => {
                    if args.get("x").is_none() && args.get("y").is_none() {
                        cursor_x = (win_w / 2).max(10);
                        cursor_y = (win_h / 2).max(10);
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                    }
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    if let Some(ref auto) = automation {
                        let txt = read_control_text(Some(auto), hwnd, editor_hwnd);
                        if !txt.is_empty() {
                            verified_text = Some(txt.chars().take(1200).collect());
                        }
                    }
                    log_summary = format!("Captured snapshot of '{}'", tw.title);
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(80));
        } else if is_interactive_desktop_action(action) {
            return Err(anyhow!(
                "No visible desktop target window found for '{action}'. Launch or attach a window first."
            ));
        }

        let (png_data_url, w_px, h_px, win_title) = if let Some(ref tw) = target_win {
            let w = (tw.rect.right - tw.rect.left).clamp(160, 1920) as u32;
            let h = (tw.rect.bottom - tw.rect.top).clamp(120, 1080) as u32;
            cursor_x = cursor_x.clamp(0, w as i32 - 1);
            cursor_y = cursor_y.clamp(0, h as i32 - 1);
            let captured = unsafe { capture_window_png(tw.hwnd, &tw.rect, w, h, cursor_x, cursor_y, !isolated).ok() };
            (captured, w, h, tw.title.clone())
        } else {
            let w = 960u32;
            let h = 540u32;
            let mut blank = vec![0x18u8; (w * h * 4) as usize];
            for px in blank.chunks_exact_mut(4) {
                px[0] = 0x16;
                px[1] = 0x18;
                px[2] = 0x1e;
                px[3] = 0xff;
            }
            let img = encode_rgba_with_cursor_to_png_data_url(&mut blank, w, h, cursor_x, cursor_y).ok();
            (img, w, h, "Windows Desktop (Ready)".into())
        };

        let mut summary_parts = Vec::new();
        if let (Some(ref auto), Some(ref tw)) = (&automation, &target_win) {
            let uia = collect_uia_summary(auto, tw.hwnd);
            if !uia.is_empty() {
                summary_parts.push(format!("Controls in '{}':\n{}", tw.title, uia));
            }
        }
        if !wins.is_empty() {
            let list = wins
                .iter()
                .take(12)
                .map(|w| format!("- {} [{}] ({}x{})", w.title, w.class_name, w.rect.right - w.rect.left, w.rect.bottom - w.rect.top))
                .collect::<Vec<_>>()
                .join("\n");
            summary_parts.push(format!("Visible windows:\n{list}"));
        }
        let windows_summary = if summary_parts.is_empty() {
            "No visible desktop target window found. Call launch_app or attach_window.".into()
        } else {
            summary_parts.join("\n\n")
        };

        Ok(Win32Outcome {
            active: action != "close",
            desktop_name,
            window_title: win_title,
            cursor_x,
            cursor_y,
            screen_cursor_x,
            screen_cursor_y,
            cursor_action,
            width: w_px,
            height: h_px,
            png_data_url,
            windows_summary,
            log_summary,
            verified_text,
            verification_ok,
        })
    }

    unsafe fn capture_window_png(
        hwnd: HWND,
        rect: &RECT,
        w: u32,
        h: u32,
        cursor_x: i32,
        cursor_y: i32,
        allow_screen_bitblt_fallback: bool,
    ) -> Result<String> {
        let hdc_screen = GetDC(ptr::null_mut());
        if hdc_screen.is_null() {
            return Err(anyhow!("GetDC failed"));
        }
        let mem_dc = CreateCompatibleDC(hdc_screen);
        let bmp = CreateCompatibleBitmap(hdc_screen, w as i32, h as i32);
        let old = SelectObject(mem_dc, bmp);

        let _ = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT);

        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = w as i32;
        bmi.bmiHeader.biHeight = -(h as i32);
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut rgba = vec![0u8; (w * h * 4) as usize];
        GetDIBits(
            mem_dc,
            bmp,
            0,
            h,
            rgba.as_mut_ptr() as *mut _,
            &mut bmi,
            DIB_RGB_COLORS,
        );

        let all_black = rgba.chunks_exact(4).take(1600).all(|p| p[0] == 0 && p[1] == 0 && p[2] == 0);
        if all_black && allow_screen_bitblt_fallback {
            let _ = BitBlt(mem_dc, 0, 0, w as i32, h as i32, hdc_screen, rect.left, rect.top, SRCCOPY);
            GetDIBits(
                mem_dc,
                bmp,
                0,
                h,
                rgba.as_mut_ptr() as *mut _,
                &mut bmi,
                DIB_RGB_COLORS,
            );
        }

        for px in rgba.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }

        SelectObject(mem_dc, old);
        DeleteObject(bmp);
        DeleteDC(mem_dc);
        ReleaseDC(ptr::null_mut(), hdc_screen);

        encode_rgba_with_cursor_to_png_data_url(&mut rgba, w, h, cursor_x, cursor_y)
    }

    #[cfg(test)]
    pub fn test_in_proc_edit_write_and_readback(text: &str) -> Result<String> {
        use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WS_CHILD, WS_OVERLAPPEDWINDOW};
        unsafe {
            let hinst = ptr::null_mut();
            let cls = to_wide("EDIT");
            let empty = to_wide("");
            let parent_cls = to_wide("STATIC");
            let parent = CreateWindowExW(0, parent_cls.as_ptr(), empty.as_ptr(), WS_OVERLAPPEDWINDOW, 0, 0, 300, 120, ptr::null_mut(), ptr::null_mut(), hinst, ptr::null());
            if parent.is_null() {
                return Err(anyhow!("Failed to create parent test window"));
            }
            let edit = CreateWindowExW(0, cls.as_ptr(), empty.as_ptr(), WS_CHILD, 10, 10, 260, 40, parent, ptr::null_mut(), hinst, ptr::null());
            if edit.is_null() {
                DestroyWindow(parent);
                return Err(anyhow!("Failed to create EDIT control"));
            }
            let wrote = write_win32_bg_text(edit, "Edit", text, true);
            let readback = read_win32_wm_gettext(edit).unwrap_or_default();
            DestroyWindow(parent);
            if !wrote || !text_matches_readback(&readback, text) {
                return Err(anyhow!("Edit readback mismatch: '{readback}'"));
            }
            Ok(readback)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase_transitions_update_edge_glow_and_readback_matcher_normalizes_crlf() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        let plan_st = mgr.set_phase("planning", "blue", "Planning with Gemini 4 Neon", Some("Gemini"));
        assert!(plan_st.active);
        assert_eq!(plan_st.phase, "planning");
        assert_eq!(plan_st.glow_mode, "blue");

        let exec_st = mgr.set_phase("executing", "rainbow", "Executing step", Some("Gemini"));
        assert_eq!(exec_st.phase, "executing");
        assert_eq!(exec_st.glow_mode, "rainbow");

        let idle_st = mgr.set_phase("idle", "none", "", None);
        assert_eq!(idle_st.phase, "idle");
        assert_eq!(idle_st.glow_mode, "none");

        assert!(text_matches_readback("Hello\r\nWorld", "Hello\nWorld"));
        assert!(text_matches_readback("Line 1\rLine 2", "Line 1\nLine 2"));
        assert!(!text_matches_readback("", "Expected text"));
    }

    #[cfg(windows)]
    #[test]
    fn win32_background_edit_write_verifies_exact_readback() {
        let res = win32_desktop::test_in_proc_edit_write_and_readback("Salom Gemini Bots v0.7.0!").unwrap();
        assert_eq!(res, "Salom Gemini Bots v0.7.0!");
        assert!(win32_desktop::verify_written_text("", "", true));
        assert!(!win32_desktop::verify_written_text("leftover", "", true));
        assert!(win32_desktop::verify_written_text("Line 1\rLine 2\r", "Line 1\nLine 2", true));
        assert!(!win32_desktop::verify_written_text("Old Line\nNew Line", "New Line", true));
        assert!(!win32_desktop::verify_written_text("", "\n", true));
        assert!(win32_desktop::verify_written_text("First Line Appended", "Appended", false));
    }

    #[tokio::test]
    async fn close_action_resets_win32_state_preserving_visibility() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        mgr.set_visibility(false);
        mgr.set_phase("executing", "rainbow", "Working", Some("Atlas"));
        let closed = mgr.execute_action(&json!({ "mode": "win32_desktop", "action": "close" })).await.unwrap();
        assert!(!closed.active);
        assert_eq!(closed.phase, "idle");
        assert_eq!(closed.glow_mode, "none");
        assert!(!closed.visible_in_ui);
    }

    #[test]
    fn phase_and_glow_override_honors_explicit_caller_values() {
        let mut st = BotComputerState::default();
        assert_eq!(st.phase, "idle");
        assert_eq!(st.glow_mode, "none");

        apply_phase_and_glow_override(
            &mut st,
            &json!({ "phase": "planning", "glow_mode": "blue" }),
            true,
        );
        assert_eq!(st.phase, "planning");
        assert_eq!(st.glow_mode, "blue");

        apply_phase_and_glow_override(
            &mut st,
            &json!({ "phase": "executing", "glow_mode": "rainbow" }),
            true,
        );
        assert_eq!(st.phase, "executing");
        assert_eq!(st.glow_mode, "rainbow");

        // Single-field override keeps phase/glow_mode coherent
        apply_phase_and_glow_override(&mut st, &json!({ "phase": "planning" }), true);
        assert_eq!(st.phase, "planning");
        assert_eq!(st.glow_mode, "blue");

        apply_phase_and_glow_override(&mut st, &json!({ "glow_mode": "rainbow" }), true);
        assert_eq!(st.phase, "executing");
        assert_eq!(st.glow_mode, "rainbow");

        // Omitting both falls back from idle -> executing/rainbow when active
        let mut idle_st = BotComputerState::default();
        apply_phase_and_glow_override(&mut idle_st, &json!({ "action": "list_windows" }), true);
        assert_eq!(idle_st.phase, "executing");
        assert_eq!(idle_st.glow_mode, "rainbow");
    }

    #[cfg(windows)]
    #[test]
    fn win32_launch_flags_and_pid_tracking_protect_preexisting_windows() {
        let (flags, show_cmd, creation_flags) = win32_desktop::compute_launch_startup_flags(false);
        assert_eq!(flags, 0x0000_0001); // STARTF_USESHOWWINDOW
        assert_eq!(show_cmd, 1); // SW_SHOWNORMAL
        assert_eq!(creation_flags, 0x0000_0200); // CREATE_NEW_PROCESS_GROUP

        let (iso_flags, iso_show, iso_creation) = win32_desktop::compute_launch_startup_flags(true);
        assert_eq!(iso_flags, 0);
        assert_eq!(iso_show, 0);
        assert_eq!(iso_creation, 0x0000_0200);

        let mut pids = vec![1001];
        let before_pids: std::collections::HashSet<u32> = [5555].into_iter().collect();
        // Pre-existing window or pre-existing PID must NEVER be added
        assert!(!win32_desktop::record_new_launched_pid(&mut pids, &before_pids, false, 7777));
        assert!(!win32_desktop::record_new_launched_pid(&mut pids, &before_pids, true, 5555));
        assert!(!win32_desktop::record_new_launched_pid(&mut pids, &before_pids, true, 0));
        // Newly created hand-off child PID (e.g. Store Notepad) MUST be recorded once
        assert!(win32_desktop::record_new_launched_pid(&mut pids, &before_pids, true, 8888));
        assert!(!win32_desktop::record_new_launched_pid(&mut pids, &before_pids, true, 8888));
        assert_eq!(pids, vec![1001, 8888]);
    }

    #[cfg(windows)]
    #[test]
    fn win32_window_selection_prefers_saved_target_without_hijacking_preexisting() {
        // Two Notepad windows match query "notepad": pre-existing (100) before launched (200)
        let candidates = vec![(100isize, true), (200isize, true)];
        assert_eq!(
            win32_desktop::select_matching_window_idx(&candidates, "set_text", Some(200)),
            Some(1)
        );
        // Explicit attach_window allows switching to top matching editor window
        assert_eq!(
            win32_desktop::select_matching_window_idx(&candidates, "attach_window", Some(200)),
            Some(0)
        );
        // If no candidates match query, returns None
        assert_eq!(
            win32_desktop::select_matching_window_idx(&[], "attach_window", Some(200)),
            None
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn win32_input_actions_error_when_target_window_is_missing() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        for action in [
            "set_text",
            "type_text",
            "click",
            "double_click",
            "right_click",
            "press_key",
            "scroll",
            "move_cursor",
            "attach_window",
        ] {
            // 1. Explicit nonexistent window_title must fail instead of returning silent 200 OK
            let err = mgr
                .execute_action(&json!({
                    "mode": "win32_desktop",
                    "action": action,
                    "window_title": "__NonExistentTargetWindow_DefectB_99999__",
                    "text": "should not silently succeed",
                    "key": "Return",
                    "x": 10,
                    "y": 10
                }))
                .await
                .unwrap_err();
            let msg = err.to_string();
            assert!(
                msg.contains("No visible desktop target window found"),
                "Unexpected error for {action}: {msg}"
            );
            assert!(msg.contains(action), "Error message must name action {action}: {msg}");

            // 2. Missing window with no launched/attached hwnd must also fail instead of touching random desktop windows
            let err_no_hwnd = mgr
                .execute_action(&json!({
                    "mode": "win32_desktop",
                    "action": action,
                    "text": "should not hijack desktop",
                    "key": "Return"
                }))
                .await
                .unwrap_err();
            assert!(
                err_no_hwnd
                    .to_string()
                    .contains("No visible desktop target window found"),
                "Unexpected no-hwnd error for {action}: {err_no_hwnd}"
            );
        }

        // Read-only list_windows still succeeds AND honors explicit planning/blue phase/glow_mode
        let listed = mgr
            .execute_action(&json!({
                "mode": "win32_desktop",
                "action": "list_windows",
                "phase": "planning",
                "glow_mode": "blue"
            }))
            .await
            .unwrap();
        assert_eq!(listed.phase, "planning");
        assert_eq!(listed.glow_mode, "blue");

        let exec_listed = mgr
            .execute_action(&json!({
                "mode": "win32_desktop",
                "action": "list_windows",
                "phase": "executing",
                "glow_mode": "rainbow"
            }))
            .await
            .unwrap();
        assert_eq!(exec_listed.phase, "executing");
        assert_eq!(exec_listed.glow_mode, "rainbow");
    }
}
