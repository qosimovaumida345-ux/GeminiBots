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
    pub mode: String, // "browser" | "win32_desktop"
    pub desktop_name: String,
    pub visible_in_ui: bool,
    pub active_window_title: String,
    pub active_url: String,
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub width: u32,
    pub height: u32,
    pub screenshot_data_url: Option<String>,
    pub accessibility_summary: String,
    pub recent_actions: Vec<String>,
    pub updated_at: String,
}

impl Default for BotComputerState {
    fn default() -> Self {
        Self {
            active: false,
            mode: "browser".into(),
            desktop_name: "GeminiBotsDesktop".into(),
            visible_in_ui: true,
            active_window_title: "Isolated Bot Workspace (Ready)".into(),
            active_url: "about:blank".into(),
            cursor_x: 640,
            cursor_y: 380,
            width: 1280,
            height: 760,
            screenshot_data_url: None,
            accessibility_summary: String::new(),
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
}

impl BotDesktopManager {
    pub fn new(runtime_dir: PathBuf) -> Self {
        Self {
            runtime_dir,
            state: Arc::new(Mutex::new(BotComputerState::default())),
            browser_daemon: tokio::sync::Mutex::new(None),
            win32_pids: Arc::new(Mutex::new(Vec::new())),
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
        let requested_mode = args
            .get("mode")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase());

        let current_mode = requested_mode.unwrap_or_else(|| {
            if action == "launch_app" {
                "win32_desktop".into()
            } else if action == "open_url" || action == "search_web" {
                "browser".into()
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

        if action == "close" {
            let _ = self.call_browser_daemon(json!({ "action": "close" })).await;
            let mut st = BotComputerState::default();
            st.visible_in_ui = self.get_state().visible_in_ui;
            if let Ok(mut guard) = self.state.lock() {
                *guard = st.clone();
            }
            return Ok(st);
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
            "type_text" => format!("Typed {} chars", args.get("text").and_then(|v| v.as_str()).unwrap_or("").len()),
            "press_key" => format!("Pressed key {}", args.get("key").and_then(|v| v.as_str()).unwrap_or("")),
            "scroll" => format!("Scrolled page"),
            _ => "Captured isolated browser snapshot".into(),
        };
        self.push_action_log(label);

        let updated = {
            let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
            st.active = true;
            st.mode = "browser".into();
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
            st.cursor_x = res.get("cursor_x").and_then(|v| v.as_i64()).unwrap_or(st.cursor_x as i64) as i32;
            st.cursor_y = res.get("cursor_y").and_then(|v| v.as_i64()).unwrap_or(st.cursor_y as i64) as i32;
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
            st.updated_at = Utc::now().to_rfc3339();
            st.clone()
        };

        Ok(updated)
    }

    async fn execute_win32_action(&self, action: &str, args: &Value) -> Result<BotComputerState> {
        #[cfg(not(windows))]
        {
            let _ = (action, args);
            return Err(anyhow!("Isolated Win32 Desktop is supported on Windows hosts only"));
        }

        #[cfg(windows)]
        {
            let action_owned = action.to_string();
            let args_owned = args.clone();
            let pids_arc = self.win32_pids.clone();
            let prev_state = self.get_state();

            let outcome = tokio::task::spawn_blocking(move || {
                win32_desktop::perform_isolated_win32_action(&action_owned, &args_owned, &prev_state, &pids_arc)
            })
            .await
            .map_err(|e| anyhow!("Win32 desktop worker join error: {e}"))??;

            self.push_action_log(outcome.log_summary);
            let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
            st.active = outcome.active;
            st.mode = "win32_desktop".into();
            st.active_window_title = outcome.window_title;
            st.active_url = String::new();
            st.cursor_x = outcome.cursor_x;
            st.cursor_y = outcome.cursor_y;
            st.width = outcome.width;
            st.height = outcome.height;
            if outcome.png_data_url.is_some() {
                st.screenshot_data_url = outcome.png_data_url;
            }
            st.accessibility_summary = outcome.windows_summary;
            st.updated_at = Utc::now().to_rfc3339();
            Ok(st.clone())
        }
    }

    pub async fn close_session(&self) -> Result<BotComputerState> {
        let _ = self.call_browser_daemon(json!({ "action": "close" })).await;
        #[cfg(windows)]
        {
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
    // 14x18 crisp pointer glyph (white border, indigo fill)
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
                rgba[idx] = 129;
                rgba[idx + 1] = 140;
                rgba[idx + 2] = 248;
                rgba[idx + 3] = 255;
            }
        }
    }
}

#[cfg(windows)]
mod win32_desktop {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{BOOL, CloseHandle, HWND, LPARAM, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC,
        DeleteObject, DIB_RGB_COLORS, GetDC, GetDIBits, ReleaseDC, SelectObject,
    };
    use windows_sys::Win32::Storage::Xps::PrintWindow;
    const PW_RENDERFULLCONTENT: u32 = 2;
    use windows_sys::Win32::System::StationsAndDesktops::{
        CloseDesktop, CreateDesktopW, EnumDesktopWindows, SetThreadDesktop, DESKTOP_CREATEMENU,
        DESKTOP_CREATEWINDOW, DESKTOP_ENUMERATE, DESKTOP_HOOKCONTROL, DESKTOP_READOBJECTS,
        DESKTOP_SWITCHDESKTOP, DESKTOP_WRITEOBJECTS, HDESK,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, OpenProcess, TerminateProcess, PROCESS_INFORMATION, PROCESS_TERMINATE,
        STARTUPINFOW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, GetWindowTextW, IsWindowVisible, PostMessageW, SW_SHOW, ShowWindow,
        WM_CHAR, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP,
        WM_MOUSEMOVE, WM_RBUTTONDOWN, WM_RBUTTONUP,
    };

    const GENERIC_ALL_ACCESS: u32 = 0x1000_0000;

    pub struct Win32Outcome {
        pub active: bool,
        pub window_title: String,
        pub cursor_x: i32,
        pub cursor_y: i32,
        pub width: u32,
        pub height: u32,
        pub png_data_url: Option<String>,
        pub windows_summary: String,
        pub log_summary: String,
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

    fn resolve_allowed_app_command(app_name: &str, url_or_arg: Option<&str>) -> Result<String> {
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
            "edge" | "msedge" | "browser" => {
                let target = if arg_clean.starts_with("http") { arg_clean } else { "about:blank" };
                format!(
                    "\"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe\" --new-window --no-first-run \"{target}\""
                )
            }
            _ => {
                // Allow launching local built binaries / simple windows utilities without shell metacharacters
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

    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let vec = &mut *(lparam as *mut Vec<(HWND, String, RECT)>);
        if IsWindowVisible(hwnd) != 0 {
            let mut buf = [0u16; 256];
            let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            let title = String::from_utf16_lossy(&buf[..len.max(0) as usize]).trim().to_string();
            let mut rect: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut rect) != 0 {
                let w = rect.right - rect.left;
                let h = rect.bottom - rect.top;
                if w > 80 && h > 50 {
                    vec.push((hwnd, if title.is_empty() { "Window".into() } else { title }, rect));
                }
            }
        }
        1
    }

    pub fn perform_isolated_win32_action(
        action: &str,
        args: &Value,
        prev_state: &BotComputerState,
        pids_arc: &Arc<Mutex<Vec<u32>>>,
    ) -> Result<Win32Outcome> {
        let desktop_wide = to_wide("GeminiBotsDesktop");
        let desktop_path_wide = to_wide("winsta0\\GeminiBotsDesktop");
        let access = GENERIC_ALL_ACCESS
            | DESKTOP_CREATEWINDOW
            | DESKTOP_CREATEMENU
            | DESKTOP_ENUMERATE
            | DESKTOP_HOOKCONTROL
            | DESKTOP_READOBJECTS
            | DESKTOP_WRITEOBJECTS
            | DESKTOP_SWITCHDESKTOP;

        let hdesk: HDESK = unsafe {
            CreateDesktopW(
                desktop_wide.as_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                access,
                ptr::null(),
            )
        };
        if hdesk.is_null() {
            return Err(anyhow!(
                "Failed to create isolated Win32 desktop GeminiBotsDesktop (Win32 error {})",
                std::io::Error::last_os_error()
            ));
        }

        // Note: SetThreadDesktop ONLY works on a clean thread inside spawn_blocking (never the UI thread)
        let ok_set = unsafe { SetThreadDesktop(hdesk) };
        if ok_set == 0 {
            unsafe { CloseDesktop(hdesk) };
            return Err(anyhow!(
                "SetThreadDesktop failed on worker thread ({})",
                std::io::Error::last_os_error()
            ));
        }

        let mut cursor_x = args.get("x").and_then(|v| v.as_i64()).unwrap_or(prev_state.cursor_x as i64) as i32;
        let mut cursor_y = args.get("y").and_then(|v| v.as_i64()).unwrap_or(prev_state.cursor_y as i64) as i32;
        let mut log_summary = format!("Win32 action: {action}");

        if action == "launch_app" {
            let app = args.get("app").and_then(|v| v.as_str()).unwrap_or("notepad");
            let arg = args.get("arg").and_then(|v| v.as_str());
            let mut cmd_wide = to_wide(&resolve_allowed_app_command(app, arg)?);
            let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
            si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            si.lpDesktop = desktop_path_wide.as_ptr() as *mut u16;
            let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
            let spawned = unsafe {
                CreateProcessW(
                    ptr::null(),
                    cmd_wide.as_mut_ptr(),
                    ptr::null(),
                    ptr::null(),
                    0,
                    0,
                    ptr::null(),
                    ptr::null(),
                    &si,
                    &mut pi,
                )
            };
            if spawned == 0 {
                unsafe { CloseDesktop(hdesk) };
                return Err(anyhow!(
                    "Failed to launch app on isolated desktop: {}",
                    std::io::Error::last_os_error()
                ));
            }
            if let Ok(mut pids) = pids_arc.lock() {
                pids.push(pi.dwProcessId);
            }
            unsafe {
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
            }
            std::thread::sleep(std::time::Duration::from_millis(650));
            log_summary = format!("Launched '{app}' inside isolated Win32 GeminiBotsDesktop");
        }

        let mut wins: Vec<(HWND, String, RECT)> = Vec::new();
        unsafe {
            EnumDesktopWindows(hdesk, Some(enum_cb), &mut wins as *mut _ as LPARAM);
        }

        let mut target_hwnd: Option<(HWND, String, RECT)> = wins.first().cloned();
        if let Some((hwnd, ref title, _)) = target_hwnd {
            let _ = title;
            unsafe {
                ShowWindow(hwnd, SW_SHOW);
            }
            let lparam: LPARAM = (((cursor_y & 0xffff) << 16) | (cursor_x & 0xffff)) as isize;
            match action {
                "move_cursor" => unsafe {
                    PostMessageW(hwnd, WM_MOUSEMOVE, 0, lparam);
                    log_summary = format!("Moved virtual cursor to ({cursor_x}, {cursor_y})");
                },
                "click" => unsafe {
                    PostMessageW(hwnd, WM_MOUSEMOVE, 0, lparam);
                    PostMessageW(hwnd, WM_LBUTTONDOWN, 1, lparam);
                    PostMessageW(hwnd, WM_LBUTTONUP, 0, lparam);
                    log_summary = format!("Virtual left-click at ({cursor_x}, {cursor_y})");
                },
                "double_click" => unsafe {
                    PostMessageW(hwnd, WM_MOUSEMOVE, 0, lparam);
                    PostMessageW(hwnd, WM_LBUTTONDBLCLK, 1, lparam);
                    PostMessageW(hwnd, WM_LBUTTONUP, 0, lparam);
                    log_summary = format!("Virtual double-click at ({cursor_x}, {cursor_y})");
                },
                "right_click" => unsafe {
                    PostMessageW(hwnd, WM_MOUSEMOVE, 0, lparam);
                    PostMessageW(hwnd, WM_RBUTTONDOWN, 2, lparam);
                    PostMessageW(hwnd, WM_RBUTTONUP, 0, lparam);
                    log_summary = format!("Virtual right-click at ({cursor_x}, {cursor_y})");
                },
                "type_text" => {
                    let txt = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    for u in txt.encode_utf16() {
                        unsafe {
                            PostMessageW(hwnd, WM_CHAR, u as WPARAM, 1);
                        }
                    }
                    log_summary = format!("Sent {} chars to isolated desktop window", txt.len());
                }
                "press_key" => {
                    let key_name = args.get("key").and_then(|v| v.as_str()).unwrap_or("Return");
                    let vk: WPARAM = match key_name.to_ascii_lowercase().as_str() {
                        "enter" | "return" => 0x0D,
                        "tab" => 0x09,
                        "escape" | "esc" => 0x1B,
                        "backspace" => 0x08,
                        "space" => 0x20,
                        _ => 0x0D,
                    };
                    unsafe {
                        PostMessageW(hwnd, WM_KEYDOWN, vk, 0);
                        PostMessageW(hwnd, WM_KEYUP, vk, 0);
                    }
                    log_summary = format!("Sent key '{key_name}' to isolated desktop window");
                }
                _ => {}
            }
            std::thread::sleep(std::time::Duration::from_millis(120));
        }

        // Capture visible primary window on isolated desktop without disturbing physical desktop
        let (png_data_url, w_px, h_px, win_title) = if let Some((hwnd, title, rect)) = target_hwnd.take() {
            let w = (rect.right - rect.left).clamp(160, 1280) as u32;
            let h = (rect.bottom - rect.top).clamp(120, 800) as u32;
            cursor_x = cursor_x.clamp(0, w as i32 - 1);
            cursor_y = cursor_y.clamp(0, h as i32 - 1);
            let captured = unsafe { capture_hwnd_png(hwnd, w, h, cursor_x, cursor_y).ok() };
            (captured, w, h, title)
        } else {
            // Render clean blank obsidian canvas with virtual cursor if no window open yet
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
            (img, w, h, "GeminiBotsDesktop (No Windows Open)".into())
        };

        let windows_summary = if wins.is_empty() {
            "No windows open on GeminiBotsDesktop. Call launch_app to start notepad/calc/edge cleanly.".into()
        } else {
            wins.iter()
                .map(|(_, t, r)| format!("- {t} ({}x{})", r.right - r.left, r.bottom - r.top))
                .collect::<Vec<_>>()
                .join("\n")
        };

        unsafe { CloseDesktop(hdesk) };

        Ok(Win32Outcome {
            active: !wins.is_empty() || action != "close",
            window_title: win_title,
            cursor_x,
            cursor_y,
            width: w_px,
            height: h_px,
            png_data_url,
            windows_summary,
            log_summary,
        })
    }

    unsafe fn capture_hwnd_png(
        hwnd: HWND,
        w: u32,
        h: u32,
        cursor_x: i32,
        cursor_y: i32,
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
        bmi.bmiHeader.biHeight = -(h as i32); // top-down DIB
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

        // Convert BGRA -> RGBA and force opaque alpha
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
}
