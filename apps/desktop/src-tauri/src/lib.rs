use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::ShellExt;

pub const HANDS_FREE_HOTKEY_LABEL: &str = "Ctrl+Shift+Space";
pub const SCREEN_GUIDE_HOTKEY_LABEL: &str = "Alt+X";
pub static OVERLAY_ACTIVE_GLOBAL: AtomicBool = AtomicBool::new(false);

/// Detects rapid double-Escape presses within a configurable window (Skydive-style emergency abort).
#[derive(Debug, Default)]
pub struct DoubleEscapeDetector {
    first_press_ms: Option<u64>,
    window_ms: u64,
}

impl DoubleEscapeDetector {
    pub fn new(window_ms: u64) -> Self {
        Self {
            first_press_ms: None,
            window_ms: window_ms.max(150),
        }
    }

    pub fn record_press_at(&mut self, now_ms: u64) -> bool {
        if let Some(prev) = self.first_press_ms {
            if now_ms.saturating_sub(prev) <= self.window_ms {
                self.first_press_ms = None;
                return true;
            }
        }
        self.first_press_ms = Some(now_ms);
        false
    }

    pub fn reset(&mut self) {
        self.first_press_ms = None;
    }
}

pub fn build_handsfree_hotkey_payload() -> serde_json::Value {
    serde_json::json!({
        "hotkey": HANDS_FREE_HOTKEY_LABEL,
        "source": "global_hotkey",
    })
}

async fn capture_screen_before_annotate_overlay(
    app: &tauri::AppHandle,
    state: &RuntimeConnection,
) -> Option<serde_json::Value> {
    if let Some(existing) = app.get_webview_window("screen-annotate") {
        if existing.is_visible().unwrap_or(false) {
            let _ = existing.hide();
            tokio::time::sleep(std::time::Duration::from_millis(90)).await;
        }
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(4))
        .build()
        .ok()?;
    let url = format!("{}/api/screen/capture", state.base_url.trim_end_matches('/'));
    let resp = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", state.token))
        .header("Content-Type", "application/json")
        .body("{}")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body_text = resp.text().await.ok()?;
    let json = serde_json::from_str::<serde_json::Value>(&body_text).ok()?;
    let data_url = json.get("data_url").and_then(|v| v.as_str()).unwrap_or("");
    if data_url.is_empty() {
        return None;
    }
    let payload = serde_json::json!({
        "data_url": data_url,
        "width": json.get("width").cloned().unwrap_or(serde_json::Value::Null),
        "height": json.get("height").cloned().unwrap_or(serde_json::Value::Null),
        "title": json.get("title").cloned().unwrap_or(serde_json::Value::Null),
        "capture": json.get("capture").cloned().unwrap_or(serde_json::Value::Null),
    });
    if let Ok(mut pending) = state.pending_annotate_capture.lock() {
        *pending = Some(payload.clone());
    }
    Some(payload)
}

async fn open_screen_annotate_window_async(app: tauri::AppHandle) -> Result<(), String> {
    let conn = app.state::<Arc<RuntimeConnection>>().inner().clone();
    let captured = capture_screen_before_annotate_overlay(&app, &conn).await;
    let open_payload = match captured {
        Some(mut cap) => {
            if let Some(obj) = cap.as_object_mut() {
                obj.insert("hotkey".to_string(), serde_json::json!(SCREEN_GUIDE_HOTKEY_LABEL));
            }
            cap
        }
        None => serde_json::json!({ "hotkey": SCREEN_GUIDE_HOTKEY_LABEL }),
    };

    let target_mon = resolve_overlay_monitor(&app, None);
    if let Some(existing) = app.get_webview_window("screen-annotate") {
        exclude_window_from_capture(&existing);
        if let Some(ref mon) = target_mon {
            let sz = mon.size();
            let pos = mon.position();
            let _ = existing.set_position(PhysicalPosition::new(pos.x, pos.y));
            let _ = existing.set_size(PhysicalSize::new(sz.width, sz.height));
        }
        let _ = existing.show();
        let _ = existing.set_focus();
        let _ = existing.emit("screen-annotate-open", open_payload);
        return Ok(());
    }

    let win = WebviewWindowBuilder::new(
        &app,
        "screen-annotate",
        WebviewUrl::App("index.html?window=screen-annotate".into()),
    )
    .title("Gemini Screen Annotate")
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .visible(false)
    .build()
    .map_err(|e| format!("Failed to open screen-annotate overlay: {e}"))?;

    exclude_window_from_capture(&win);
    if let Some(ref mon) = target_mon {
        let sz = mon.size();
        let pos = mon.position();
        let _ = win.set_position(PhysicalPosition::new(pos.x, pos.y));
        let _ = win.set_size(PhysicalSize::new(sz.width, sz.height));
    }
    let _ = win.show();
    let _ = win.set_focus();
    let _ = win.emit("screen-annotate-open", open_payload);
    Ok(())
}

#[cfg(windows)]
fn spawn_global_pet_hotkey_listener(app_handle: tauri::AppHandle) {
    let _ = std::thread::Builder::new()
        .name("pet-global-hotkey".to_string())
        .spawn(move || {
            use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
                RegisterHotKey, UnregisterHotKey, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, VK_SPACE,
            };
            use windows_sys::Win32::UI::WindowsAndMessaging::{GetMessageW, MSG, WM_HOTKEY};

            const HOTKEY_ID_PET: i32 = 1;
            const HOTKEY_ID_SCREEN_GUIDE: i32 = 2;
            const MOD_ALT_FLAG: u32 = 0x0001;
            const VK_X_CODE: u32 = 0x58;

            let pet_ok = unsafe {
                RegisterHotKey(
                    std::ptr::null_mut(),
                    HOTKEY_ID_PET,
                    MOD_CONTROL | MOD_SHIFT | MOD_NOREPEAT,
                    VK_SPACE as u32,
                )
            } != 0;
            if !pet_ok {
                eprintln!(
                    "[tauri] RegisterHotKey(Ctrl+Shift+Space) failed ({})",
                    std::io::Error::last_os_error()
                );
            }

            let guide_ok = unsafe {
                RegisterHotKey(
                    std::ptr::null_mut(),
                    HOTKEY_ID_SCREEN_GUIDE,
                    MOD_ALT_FLAG | MOD_NOREPEAT,
                    VK_X_CODE,
                )
            } != 0;
            if !guide_ok {
                eprintln!(
                    "[tauri] RegisterHotKey(Alt+X) failed ({})",
                    std::io::Error::last_os_error()
                );
            }

            if !pet_ok && !guide_ok {
                return;
            }

            let mut msg: MSG = unsafe { std::mem::zeroed() };
            while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
                if msg.message == WM_HOTKEY {
                    let id = msg.wParam as i32;
                    if id == HOTKEY_ID_PET {
                        if let Some(pet) = app_handle.get_webview_window("pet") {
                            let _ = pet.show();
                            let _ = pet.set_focus();
                        }
                        let _ = app_handle.emit("pet-handsfree-trigger", build_handsfree_hotkey_payload());
                    } else if id == HOTKEY_ID_SCREEN_GUIDE {
                        let app_clone = app_handle.clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = open_screen_annotate_window_async(app_clone).await;
                        });
                    }
                }
            }

            unsafe {
                if pet_ok {
                    UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID_PET);
                }
                if guide_ok {
                    UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID_SCREEN_GUIDE);
                }
            }
        });
}

#[cfg(windows)]
pub struct JobGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for JobGuard {}

#[cfg(windows)]
unsafe impl Sync for JobGuard {}

#[cfg(windows)]
impl JobGuard {
    pub fn terminate_and_close(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1);
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
            self.0 = std::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
impl Drop for JobGuard {
    fn drop(&mut self) {
        self.terminate_and_close();
    }
}

#[cfg(windows)]
pub fn attach_pid_to_kill_on_close_job(pid: u32) -> Option<JobGuard> {
    use std::mem::size_of;
    use std::ptr;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    if pid == 0 {
        return None;
    }
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok_set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok_set == 0 {
            CloseHandle(job);
            return None;
        }
        let proc_h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if proc_h.is_null() {
            CloseHandle(job);
            return None;
        }
        let ok_assign = AssignProcessToJobObject(job, proc_h);
        CloseHandle(proc_h);
        if ok_assign == 0 {
            CloseHandle(job);
            return None;
        }
        Some(JobGuard(job))
    }
}

#[cfg(windows)]
struct SyncProcessHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for SyncProcessHandle {}

#[cfg(windows)]
unsafe impl Sync for SyncProcessHandle {}

#[cfg(windows)]
impl Drop for SyncProcessHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
            self.0 = std::ptr::null_mut();
        }
    }
}

#[cfg(windows)]
fn open_process_for_sync(pid: u32) -> Option<SyncProcessHandle> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let h = windows_sys::Win32::System::Threading::OpenProcess(
            windows_sys::Win32::System::Threading::PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if h.is_null() {
            None
        } else {
            Some(SyncProcessHandle(h))
        }
    }
}

#[cfg(windows)]
fn wait_for_handle_exit(proc_h: &SyncProcessHandle, timeout_ms: u32) -> bool {
    unsafe {
        windows_sys::Win32::System::Threading::WaitForSingleObject(proc_h.0, timeout_ms)
            == windows_sys::Win32::Foundation::WAIT_OBJECT_0
    }
}

#[cfg(windows)]
fn taskkill_pid_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    if pid == 0 {
        return;
    }
    let _ = std::process::Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

#[cfg(windows)]
fn exclude_window_from_capture(win: &WebviewWindow) {
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            let _ = windows_sys::Win32::UI::WindowsAndMessaging::SetWindowDisplayAffinity(
                hwnd.0 as windows_sys::Win32::Foundation::HWND,
                windows_sys::Win32::UI::WindowsAndMessaging::WDA_EXCLUDEFROMCAPTURE,
            );
        }
    }
}

#[cfg(not(windows))]
fn exclude_window_from_capture(_win: &WebviewWindow) {}

fn lock_recover<'a, T>(m: &'a Mutex<T>) -> std::sync::MutexGuard<'a, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn resolve_overlay_monitor(
    app: &tauri::AppHandle,
    pt: Option<(i64, i64)>,
) -> Option<tauri::Monitor> {
    if let (Some((cx, cy)), Ok(mons)) = (pt, app.available_monitors()) {
        if let Some(found) = mons.into_iter().find(|m| {
            let mp = m.position();
            let ms = m.size();
            cx >= mp.x as i64
                && cx < mp.x as i64 + ms.width as i64
                && cy >= mp.y as i64
                && cy < mp.y as i64 + ms.height as i64
        }) {
            return Some(found);
        }
    }
    if let Some(main_win) = app.get_webview_window("main") {
        if let Ok(Some(cur)) = main_win.current_monitor() {
            return Some(cur);
        }
    }
    app.primary_monitor().ok().flatten()
}

fn spawn_sidecar_process(app: &tauri::AppHandle, conn_state: &RuntimeConnection) -> Result<(), String> {
    let port_str = conn_state
        .base_url
        .rsplit(':')
        .next()
        .filter(|s| s.chars().all(|c| c.is_ascii_digit()) && !s.is_empty())
        .unwrap_or("43111");
    let sidecar = app
        .shell()
        .sidecar("gemini-bots-runtime")
        .map_err(|e| format!("Failed to resolve sidecar command: {e}"))?;
    let data_dir = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("GeminiBots"));
    let _ = std::fs::create_dir_all(&data_dir);
    let (_rx, child) = sidecar
        .env("GEMINI_BOTS_RUNTIME_PORT", port_str)
        .env("GEMINI_BOTS_RUNTIME_TOKEN", &conn_state.token)
        .env("GEMINI_BOTS_DATA_DIR", data_dir.to_string_lossy().to_string())
        .env("GEMINI_BOTS_PARENT_PID", std::process::id().to_string())
        .spawn()
        .map_err(|e| format!("Failed to spawn sidecar: {e}"))?;

    let pid = child.pid();
    conn_state.quitting.store(false, Ordering::SeqCst);
    conn_state.shutdown_http_sent.store(false, Ordering::SeqCst);
    *lock_recover(&conn_state.sidecar_pid) = Some(pid);
    #[cfg(windows)]
    {
        *lock_recover(&conn_state.job) = attach_pid_to_kill_on_close_job(pid);
    }
    *lock_recover(&conn_state.child) = Some(child);
    Ok(())
}

pub struct RuntimeConnection {
    base_url: String,
    token: String,
    child: Mutex<Option<CommandChild>>,
    sidecar_pid: Mutex<Option<u32>>,
    #[cfg(windows)]
    job: Mutex<Option<JobGuard>>,
    quitting: AtomicBool,
    shutdown_http_sent: AtomicBool,
    shutdown_lock: tokio::sync::Mutex<()>,
    active_guide: Mutex<Option<serde_json::Value>>,
    pending_annotate_capture: Mutex<Option<serde_json::Value>>,
}

impl RuntimeConnection {
    fn new(base_url: String, token: String) -> Self {
        Self {
            base_url,
            token,
            child: Mutex::new(None),
            sidecar_pid: Mutex::new(None),
            #[cfg(windows)]
            job: Mutex::new(None),
            quitting: AtomicBool::new(false),
            shutdown_http_sent: AtomicBool::new(false),
            shutdown_lock: tokio::sync::Mutex::new(()),
            active_guide: Mutex::new(None),
            pending_annotate_capture: Mutex::new(None),
        }
    }
}

#[cfg(test)]
async fn shutdown_connection_and_wait(state: &RuntimeConnection, app: Option<&tauri::AppHandle>) {
    shutdown_connection_and_wait_opts(state, app, true).await;
}

async fn shutdown_connection_and_wait_opts(
    state: &RuntimeConnection,
    app: Option<&tauri::AppHandle>,
    close_companion_windows: bool,
) {
    // 1) Mark quitting and hide/close companion windows safely (before waiting on lock so UI hides immediately).
    state.quitting.store(true, Ordering::SeqCst);
    if let Some(app_h) = app {
        for label in [
            "pet",
            "computer-overlay",
            "screen-annotate",
            "screen-guide-highlight",
            "screen-guide-hud",
        ] {
            if let Some(win) = app_h.get_webview_window(label) {
                let _ = win.hide();
                if close_companion_windows {
                    let _ = win.close();
                }
            }
        }
    }

    // Serialize shutdown so concurrent callers (e.g. Quit + RunEvent::Exit) cannot skip graceful wait
    // and prematurely TerminateJobObject mid-WAL-checkpoint.
    let _shutdown_guard = state.shutdown_lock.lock().await;

    let pid_opt = (*lock_recover(&state.sidecar_pid))
        .or_else(|| lock_recover(&state.child).as_ref().map(|c| c.pid()));

    #[cfg(windows)]
    let has_job = lock_recover(&state.job).is_some();
    #[cfg(not(windows))]
    let has_job = false;

    let has_child = lock_recover(&state.child).is_some();

    if pid_opt.is_none() && !has_job && !has_child {
        return;
    }

    #[cfg(windows)]
    let proc_handle = pid_opt.and_then(open_process_for_sync).map(Arc::new);

    // 2) Attempt graceful HTTP shutdown with 6500ms timeout (allows auto Cloud handoff + WAL checkpoint).
    let mut graceful_ok = false;
    if !state.shutdown_http_sent.swap(true, Ordering::SeqCst) && !state.base_url.is_empty() {
        if let Ok(client) = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_millis(400))
            .timeout(std::time::Duration::from_millis(6500))
            .build()
        {
            let url = format!("{}/api/system/shutdown", state.base_url);
            if let Ok(resp) = client
                .post(&url)
                .header("Authorization", format!("Bearer {}", state.token))
                .send()
                .await
            {
                graceful_ok = resp.status().is_success();
            }
        }
    }

    // Give graceful shutdown a brief window to flush WAL and exit cleanly before Job termination.
    #[cfg(windows)]
    if graceful_ok {
        if let Some(ref h_arc) = proc_handle {
            let h_wait = h_arc.clone();
            let exited_gracefully = tokio::task::spawn_blocking(move || {
                wait_for_handle_exit(&h_wait, 650)
            })
            .await
            .unwrap_or(false);
            if exited_gracefully {
                let _ = lock_recover(&state.job).take();
                let _ = lock_recover(&state.child).take();
                *lock_recover(&state.sidecar_pid) = None;
                return;
            }
        }
    }
    #[cfg(not(windows))]
    let _ = graceful_ok;

    // 3) Drop/terminate JobGuard, call child.kill() if present, wait up to 1500ms, taskkill fallback.
    #[cfg(windows)]
    let job_to_drop = lock_recover(&state.job).take();
    let child_to_kill = lock_recover(&state.child).take();
    *lock_recover(&state.sidecar_pid) = None;

    let _ = tokio::task::spawn_blocking(move || {
        #[cfg(windows)]
        drop(job_to_drop);

        if let Some(child) = child_to_kill {
            let _ = child.kill();
        }

        #[cfg(windows)]
        if let Some(pid) = pid_opt {
            if let Some(ref h_arc) = proc_handle {
                if !wait_for_handle_exit(h_arc, 1500) {
                    taskkill_pid_tree(pid);
                    let _ = wait_for_handle_exit(h_arc, 500);
                }
            }
        }

        #[cfg(not(windows))]
        let _ = pid_opt;
    })
    .await;
}

pub async fn shutdown_sidecar_and_wait(app: &tauri::AppHandle) {
    let state = app.state::<Arc<RuntimeConnection>>().inner().clone();
    shutdown_connection_and_wait_opts(&state, Some(app), true).await;
}

fn extract_overlay_state_value(body: &serde_json::Value) -> Option<&serde_json::Value> {
    body.get("state").or_else(|| {
        if body.is_object()
            && (body.get("phase").is_some()
                || body.get("active").is_some()
                || body.get("glow_mode").is_some())
        {
            Some(body)
        } else {
            None
        }
    })
}

fn should_show_overlay(st: &serde_json::Value) -> bool {
    let glow_mode = st
        .get("glow_mode")
        .and_then(|v| v.as_str())
        .unwrap_or("none");
    let phase = st.get("phase").and_then(|v| v.as_str()).unwrap_or("idle");
    let active = st.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
    let is_terminal_phase = matches!(phase, "idle" | "done" | "error");
    glow_mode == "blue"
        && !is_terminal_phase
        && (active || matches!(phase, "planning" | "executing" | "verifying"))
}

fn enrich_overlay_payload(
    st: &serde_json::Value,
    mon_bounds: Option<(i32, i32, u32, u32, f64)>,
    force_hide: bool,
) -> serde_json::Value {
    let mut payload = st.clone();
    if let Some(obj) = payload.as_object_mut() {
        let sx = obj.get("screen_cursor_x").and_then(|v| v.as_i64());
        let sy = obj.get("screen_cursor_y").and_then(|v| v.as_i64());

        if let Some(x) = sx {
            obj.insert("screen_cursor_x".into(), serde_json::json!(x));
        }
        if let Some(y) = sy {
            obj.insert("screen_cursor_y".into(), serde_json::json!(y));
        }
        if !obj.contains_key("capture_origin_x") {
            let ox = obj.get("mon_x").and_then(|v| v.as_i64()).unwrap_or(0);
            obj.insert("capture_origin_x".into(), serde_json::json!(ox));
        }
        if !obj.contains_key("capture_origin_y") {
            let oy = obj.get("mon_y").and_then(|v| v.as_i64()).unwrap_or(0);
            obj.insert("capture_origin_y".into(), serde_json::json!(oy));
        }
        if !obj.contains_key("capture_scale") {
            obj.insert("capture_scale".into(), serde_json::json!(1.0));
        }
        if !obj.contains_key("cursor_action") {
            obj.insert("cursor_action".into(), serde_json::json!("idle"));
        }
        if !obj.contains_key("updated_at") {
            obj.insert("updated_at".into(), serde_json::json!(""));
        }

        // Bridge field names cleanly between BotComputerOverlayState and ComputerOverlay.tsx
        if !obj.contains_key("active_bot_name") {
            if let Some(bot) = obj.get("active_bot").cloned() {
                obj.insert("active_bot_name".into(), bot);
            }
        }
        if !obj.contains_key("action_badge") {
            if let Some(sum) = obj.get("action_summary").cloned() {
                obj.insert("action_badge".into(), sum);
            }
        }
        if !obj.contains_key("active_window_title") {
            if let Some(win_t) = obj.get("target_window").cloned() {
                obj.insert("active_window_title".into(), win_t);
            }
        }

        if force_hide {
            obj.insert("active".into(), serde_json::json!(false));
            obj.insert("glow_mode".into(), serde_json::json!("none"));
        } else {
            obj.insert("glow_mode".into(), serde_json::json!("blue"));
            if let Some((px, py, width, height, scale)) = mon_bounds {
                obj.insert("mon_x".into(), serde_json::json!(px));
                obj.insert("mon_y".into(), serde_json::json!(py));
                obj.insert("mon_width".into(), serde_json::json!(width));
                obj.insert("mon_height".into(), serde_json::json!(height));
                obj.insert("mon_scale".into(), serde_json::json!(scale));
                if let (Some(cx), Some(cy)) = (sx, sy) {
                    obj.insert("relative_cursor_x".into(), serde_json::json!(cx - px as i64));
                    obj.insert("relative_cursor_y".into(), serde_json::json!(cy - py as i64));
                }
            }
        }
    }
    payload
}

fn parse_sse_byte_frames(buffer: &mut Vec<u8>) -> Vec<String> {
    let mut frames = Vec::new();
    loop {
        let mut sep: Option<(usize, usize)> = None;
        let len = buffer.len();
        let mut i = 0;
        while i + 1 < len {
            if buffer[i] == b'\n' && buffer[i + 1] == b'\n' {
                sep = Some((i, 2));
                break;
            }
            if i + 3 < len
                && buffer[i] == b'\r'
                && buffer[i + 1] == b'\n'
                && buffer[i + 2] == b'\r'
                && buffer[i + 3] == b'\n'
            {
                sep = Some((i, 4));
                break;
            }
            i += 1;
        }
        let Some((idx, delim_len)) = sep else {
            break;
        };
        let raw_bytes: Vec<u8> = buffer.drain(..idx + delim_len).take(idx).collect();
        let raw_event = String::from_utf8_lossy(&raw_bytes).replace("\r\n", "\n");
        let mut data_lines = Vec::new();
        for line in raw_event.lines() {
            if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.trim_start());
            }
        }
        if !data_lines.is_empty() {
            frames.push(data_lines.join("\n"));
        }
    }
    if buffer.len() > 512 * 1024 {
        buffer.clear();
    }
    frames
}

fn process_overlay_state_value(
    poll_app: &tauri::AppHandle,
    st: &serde_json::Value,
    was_visible: &mut bool,
    last_monitor_bounds: &mut Option<(i32, i32, u32, u32)>,
    last_emitted: &mut Option<serde_json::Value>,
) {
    let should_show = should_show_overlay(st);
    let Some(overlay) = poll_app.get_webview_window("computer-overlay") else {
        return;
    };

    if should_show {
        let _ = overlay.set_ignore_cursor_events(true);
        let sx = st.get("screen_cursor_x").and_then(|v| v.as_i64());
        let sy = st.get("screen_cursor_y").and_then(|v| v.as_i64());

        let target_mon = poll_app
            .available_monitors()
            .ok()
            .and_then(|mons| {
                if let (Some(cx), Some(cy)) = (sx, sy) {
                    mons.iter()
                        .find(|m| {
                            let mp = m.position();
                            let ms = m.size();
                            cx >= mp.x as i64
                                && cx < mp.x as i64 + ms.width as i64
                                && cy >= mp.y as i64
                                && cy < mp.y as i64 + ms.height as i64
                        })
                        .cloned()
                } else {
                    None
                }
            })
            .or_else(|| poll_app.primary_monitor().ok().flatten());

        let mon_bounds = target_mon.map(|mon| {
            let sz = mon.size();
            let pos = mon.position();
            let scale = mon.scale_factor();
            let bounds = (pos.x, pos.y, sz.width, sz.height);
            if !*was_visible || *last_monitor_bounds != Some(bounds) {
                let _ = overlay.set_position(PhysicalPosition::new(pos.x, pos.y));
                let _ = overlay.set_size(PhysicalSize::new(sz.width, sz.height));
                *last_monitor_bounds = Some(bounds);
            }
            (pos.x, pos.y, sz.width, sz.height, scale)
        });

        let payload = enrich_overlay_payload(st, mon_bounds, false);
        OVERLAY_ACTIVE_GLOBAL.store(true, Ordering::SeqCst);

        if !*was_visible {
            exclude_window_from_capture(&overlay);
            let _ = overlay.show();
            let _ = overlay.set_ignore_cursor_events(true);
            *was_visible = true;
        }
        if last_emitted.as_ref() != Some(&payload) {
            *last_emitted = Some(payload.clone());
            let _ = overlay.emit("computer-overlay-state", payload);
        }
    } else if *was_visible {
        OVERLAY_ACTIVE_GLOBAL.store(false, Ordering::SeqCst);
        let payload = enrich_overlay_payload(st, None, true);
        let _ = overlay.emit("computer-overlay-state", payload);
        let _ = overlay.hide();
        let _ = overlay.set_ignore_cursor_events(true);
        *was_visible = false;
        *last_monitor_bounds = None;
        *last_emitted = None;
    }
}

#[tauri::command]
fn get_runtime_connection(state: tauri::State<'_, Arc<RuntimeConnection>>) -> serde_json::Value {
    serde_json::json!({
        "baseUrl": state.base_url,
        "token": state.token,
        "mode": "tauri_sidecar"
    })
}

#[tauri::command]
fn open_main_window(app: tauri::AppHandle, conversation_id: Option<String>) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        if let Some(cid) = conversation_id {
            let _ = win.emit("pet-open-conversation", serde_json::json!({ "conversation_id": cid }));
        }
    }
    Ok(())
}

#[tauri::command]
fn set_pet_visible(app: tauri::AppHandle, visible: bool) -> Result<bool, String> {
    if let Some(pet) = app.get_webview_window("pet") {
        if visible {
            let _ = pet.show();
        } else {
            let _ = pet.hide();
        }
        return Ok(visible);
    }
    Ok(false)
}

#[tauri::command]
fn is_pet_visible(app: tauri::AppHandle) -> bool {
    app.get_webview_window("pet")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

#[tauri::command]
fn set_computer_overlay_visible(app: tauri::AppHandle, visible: bool) -> Result<bool, String> {
    OVERLAY_ACTIVE_GLOBAL.store(visible, Ordering::SeqCst);
    if let Some(overlay) = app.get_webview_window("computer-overlay") {
        let _ = overlay.set_ignore_cursor_events(true);
        if visible {
            exclude_window_from_capture(&overlay);
            let _ = overlay.show();
            let _ = overlay.set_ignore_cursor_events(true);
        } else {
            let _ = overlay.hide();
        }
        return Ok(visible);
    }
    Ok(false)
}

#[tauri::command]
async fn open_screen_annotate(app: tauri::AppHandle) -> Result<(), String> {
    open_screen_annotate_window_async(app).await
}

#[tauri::command]
fn get_screen_annotate_capture(
    state: tauri::State<'_, Arc<RuntimeConnection>>,
) -> Option<serde_json::Value> {
    state
        .pending_annotate_capture
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

#[tauri::command]
fn close_screen_annotate(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("screen-annotate") {
        let _ = win.hide();
    }
    Ok(())
}

#[tauri::command]
fn submit_screen_annotate(app: tauri::AppHandle, payload: serde_json::Value) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("screen-annotate") {
        let _ = win.hide();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.emit("screen-annotate-submitted", payload);
    } else {
        let _ = app.emit("screen-annotate-submitted", payload);
    }
    Ok(())
}

#[tauri::command]
fn get_active_screen_guide(
    state: tauri::State<'_, Arc<RuntimeConnection>>,
) -> Option<serde_json::Value> {
    state.active_guide.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
fn open_screen_guide(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<RuntimeConnection>>,
    guide: serde_json::Value,
) -> Result<(), String> {
    *lock_recover(&state.active_guide) = Some(guide.clone());

    let step_idx = guide.get("current_step").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let step_pt = guide
        .get("steps")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.get(step_idx).or_else(|| arr.first()))
        .and_then(|st| {
            let tx = st.get("target_x").and_then(|v| v.as_i64())?;
            let ty = st.get("target_y").and_then(|v| v.as_i64())?;
            Some((tx, ty))
        });
    let target_mon = resolve_overlay_monitor(&app, step_pt);

    let hl = if let Some(existing) = app.get_webview_window("screen-guide-highlight") {
        existing
    } else {
        WebviewWindowBuilder::new(
            &app,
            "screen-guide-highlight",
            WebviewUrl::App("index.html?window=screen-guide-highlight".into()),
        )
        .title("Gemini Screen Highlight")
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|e| format!("Failed to create guide highlight window: {e}"))?
    };

    exclude_window_from_capture(&hl);
    if let Some(ref mon) = target_mon {
        let sz = mon.size();
        let pos = mon.position();
        let _ = hl.set_position(PhysicalPosition::new(pos.x, pos.y));
        let _ = hl.set_size(PhysicalSize::new(sz.width, sz.height));
    }
    let _ = hl.show();
    let _ = hl.set_ignore_cursor_events(true);

    let hud_w = 432.0f64;
    let hud_h = 204.0f64;
    let hud = if let Some(existing) = app.get_webview_window("screen-guide-hud") {
        existing
    } else {
        WebviewWindowBuilder::new(
            &app,
            "screen-guide-hud",
            WebviewUrl::App("index.html?window=screen-guide-hud".into()),
        )
        .title("Gemini Step Guide")
        .inner_size(hud_w, hud_h)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .visible(false)
        .build()
        .map_err(|e| format!("Failed to create guide HUD window: {e}"))?
    };

    exclude_window_from_capture(&hud);
    if let Some(ref mon) = target_mon {
        let sf = mon.scale_factor();
        let sz = mon.size();
        let pos = mon.position();
        let px = pos.x + ((sz.width as f64 - hud_w * sf) / 2.0).max(16.0) as i32;
        let py = pos.y + (sz.height as f64 - (hud_h + 74.0) * sf).max(32.0) as i32;
        let _ = hud.set_position(PhysicalPosition::new(px, py));
    }
    let _ = hud.show();

    let _ = hl.emit("screen-guide-update", guide.clone());
    let _ = hud.emit("screen-guide-update", guide.clone());
    let _ = app.emit("screen-guide-update", guide);
    Ok(())
}

#[tauri::command]
fn update_screen_guide(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<RuntimeConnection>>,
    guide: serde_json::Value,
) -> Result<(), String> {
    if let Ok(mut g) = state.active_guide.lock() {
        *g = Some(guide.clone());
    }
    let _ = app.emit("screen-guide-update", guide);
    Ok(())
}

#[tauri::command]
fn close_screen_guide(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<RuntimeConnection>>,
) -> Result<(), String> {
    if let Ok(mut g) = state.active_guide.lock() {
        *g = None;
    }
    for label in ["screen-guide-highlight", "screen-guide-hud"] {
        if let Some(win) = app.get_webview_window(label) {
            let _ = win.hide();
        }
    }
    let _ = app.emit("screen-guide-closed", serde_json::json!({ "active": false }));
    Ok(())
}

#[tauri::command]
async fn prepare_for_update(
    state: tauri::State<'_, Arc<RuntimeConnection>>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let _ = state;
    shutdown_sidecar_and_wait(&app).await;
    Ok(())
}

#[tauri::command]
async fn recover_sidecar_after_failed_update(
    state: tauri::State<'_, Arc<RuntimeConnection>>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let already_alive = lock_recover(&state.child).is_some();
    if already_alive {
        state.quitting.store(false, Ordering::SeqCst);
        state.shutdown_http_sent.store(false, Ordering::SeqCst);
        return Ok(());
    }
    spawn_sidecar_process(&app, &state)
}

#[tauri::command]
async fn quit_app(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<RuntimeConnection>>,
) -> Result<(), String> {
    let _ = state;
    shutdown_sidecar_and_wait(&app).await;
    app.exit(0);
    Ok(())
}

#[tauri::command]
async fn restart_app(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<RuntimeConnection>>,
) -> Result<(), String> {
    let _ = state;
    shutdown_sidecar_and_wait(&app).await;
    app.restart();
}

fn pick_free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(43111)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port = pick_free_port();
    let token = uuid::Uuid::new_v4().to_string();
    let base_url = format!("http://127.0.0.1:{port}");
    let conn_state = Arc::new(RuntimeConnection::new(base_url, token.clone()));

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(conn_state.clone())
        .invoke_handler(tauri::generate_handler![
            get_runtime_connection,
            open_main_window,
            set_pet_visible,
            is_pet_visible,
            set_computer_overlay_visible,
            open_screen_annotate,
            get_screen_annotate_capture,
            close_screen_annotate,
            submit_screen_annotate,
            get_active_screen_guide,
            open_screen_guide,
            update_screen_guide,
            close_screen_guide,
            prepare_for_update,
            recover_sidecar_after_failed_update,
            quit_app,
            restart_app,
        ])
        .setup(move |app| {
            let handle = app.handle();

            // 1. Spawn the bundled Rust runtime sidecar + attach Windows Job Object + pass parent PID
            let _ = spawn_sidecar_process(handle, &conn_state);

            // 1b. Background Skydive-style Double-Escape emergency abort watcher while overlay is active
            #[cfg(windows)]
            {
                let esc_app = handle.clone();
                let esc_conn = conn_state.clone();
                std::thread::spawn(move || {
                    use std::time::{SystemTime, UNIX_EPOCH};
                    let mut detector = DoubleEscapeDetector::new(450);
                    let mut was_down = false;
                    loop {
                        if esc_conn.quitting.load(Ordering::SeqCst) {
                            break;
                        }
                        if !OVERLAY_ACTIVE_GLOBAL.load(Ordering::Relaxed) {
                            detector.reset();
                            was_down = false;
                            std::thread::sleep(std::time::Duration::from_millis(220));
                            continue;
                        }
                        let is_down = unsafe {
                            (windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(0x1B)
                                & (0x8000u16 as i16))
                                != 0
                        };
                        if is_down && !was_down {
                            let now_ms = SystemTime::now()
                                .duration_since(UNIX_EPOCH)
                                .map(|d| d.as_millis() as u64)
                                .unwrap_or(0);
                            if detector.record_press_at(now_ms) {
                                OVERLAY_ACTIVE_GLOBAL.store(false, Ordering::SeqCst);
                                let _ = esc_app.emit(
                                    "computer-double-escape-abort",
                                    serde_json::json!({ "reason": "double_escape" }),
                                );
                                let abort_base = esc_conn.base_url.trim_end_matches('/').to_string();
                                let abort_tok = esc_conn.token.clone();
                                tauri::async_runtime::spawn(async move {
                                    if let Ok(c) = reqwest::Client::builder()
                                        .timeout(std::time::Duration::from_secs(3))
                                        .build()
                                    {
                                        let url = format!("{abort_base}/api/runs/abort-active");
                                        let _ = c
                                            .post(&url)
                                            .header("Authorization", format!("Bearer {abort_tok}"))
                                            .header("Content-Type", "application/json")
                                            .body("{\"reason\":\"double_escape\"}")
                                            .send()
                                            .await;
                                    }
                                });
                            }
                        }
                        was_down = is_down;
                        std::thread::sleep(std::time::Duration::from_millis(40));
                    }
                });
            }

            // 2. Create floating transparent frameless always-on-top Desktop Pet Companion window
            let pet_w = 260.0f64;
            let pet_h = 264.0f64;
            if let Ok(pet) = WebviewWindowBuilder::new(
                handle,
                "pet",
                WebviewUrl::App("index.html?window=pet".into()),
            )
            .title("Gemini Pet")
            .inner_size(pet_w, pet_h)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .visible(false)
            .build()
            {
                exclude_window_from_capture(&pet);
                if let Ok(Some(mon)) = app.primary_monitor() {
                    let sf = mon.scale_factor();
                    let sz = mon.size();
                    let px = (sz.width as f64 - (pet_w + 26.0) * sf).max(40.0) as i32;
                    let py = (sz.height as f64 - (pet_h + 72.0) * sf).max(40.0) as i32;
                    let _ = pet.set_position(PhysicalPosition::new(px, py));
                }
            }

            // 2b. Create click-through full-screen transparent Computer Overlay window
            if let Ok(overlay) = WebviewWindowBuilder::new(
                handle,
                "computer-overlay",
                WebviewUrl::App("index.html?window=computer-overlay".into()),
            )
            .title("Gemini Computer Overlay")
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(false)
            .build()
            {
                exclude_window_from_capture(&overlay);
                if let Ok(Some(mon)) = app.primary_monitor() {
                    let sz = mon.size();
                    let pos = mon.position();
                    let _ = overlay.set_position(PhysicalPosition::new(pos.x, pos.y));
                    let _ = overlay.set_size(PhysicalSize::new(sz.width, sz.height));
                }
                let _ = overlay.set_ignore_cursor_events(true);
            }

            // Stream or poll lightweight runtime computer overlay state to drive the click-through Blue screen glow + multi-monitor Bot Cursor
            {
                let poll_app = handle.clone();
                let poll_conn = conn_state.clone();
                tauri::async_runtime::spawn(async move {
                    let poll_client = reqwest::Client::builder()
                        .timeout(std::time::Duration::from_millis(900))
                        .build()
                        .unwrap_or_else(|_| reqwest::Client::new());
                    let stream_client = reqwest::Client::builder()
                        .connect_timeout(std::time::Duration::from_millis(800))
                        .build()
                        .unwrap_or_else(|_| reqwest::Client::new());

                    let mut was_visible = false;
                    let mut last_monitor_bounds: Option<(i32, i32, u32, u32)> = None;
                    let mut last_emitted: Option<serde_json::Value> = None;
                    let mut stream_supported = true;
                    let mut overlay_endpoint_supported = true;

                    loop {
                        if poll_conn.quitting.load(Ordering::SeqCst) {
                            break;
                        }

                        if stream_supported {
                            let stream_url = format!("{}/api/computer/stream", poll_conn.base_url);
                            let stream_resp = stream_client
                                .get(&stream_url)
                                .header("Authorization", format!("Bearer {}", poll_conn.token))
                                .send()
                                .await;

                            match stream_resp {
                                Ok(mut resp) if resp.status().is_success() => {
                                    let mut sse_bytes: Vec<u8> = Vec::new();
                                    loop {
                                        if poll_conn.quitting.load(Ordering::SeqCst) {
                                            return;
                                        }
                                        match tokio::time::timeout(
                                            std::time::Duration::from_secs(30),
                                            resp.chunk(),
                                        )
                                        .await
                                        {
                                            Ok(Ok(Some(bytes))) => {
                                                sse_bytes.extend_from_slice(&bytes);
                                                for frame in parse_sse_byte_frames(&mut sse_bytes) {
                                                    if let Ok(body) = serde_json::from_str::<serde_json::Value>(&frame) {
                                                        if let Some(st) = extract_overlay_state_value(&body) {
                                                            process_overlay_state_value(
                                                                &poll_app,
                                                                st,
                                                                &mut was_visible,
                                                                &mut last_monitor_bounds,
                                                                &mut last_emitted,
                                                            );
                                                        }
                                                    }
                                                }
                                            }
                                            Ok(Ok(None)) => break, // stream closed cleanly, reconnect
                                            Ok(Err(_)) | Err(_) => break, // error or timeout, reconnect
                                        }
                                    }
                                    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                                    continue;
                                }
                                Ok(resp) if resp.status() == reqwest::StatusCode::NOT_FOUND => {
                                    stream_supported = false;
                                }
                                _ => {
                                    // Runtime still booting or transient failure; wait before retrying.
                                    tokio::time::sleep(std::time::Duration::from_millis(160)).await;
                                    continue;
                                }
                            }
                        }

                        let sleep_ms = if was_visible { 50 } else { 160 };
                        tokio::time::sleep(std::time::Duration::from_millis(sleep_ms)).await;
                        if poll_conn.quitting.load(Ordering::SeqCst) {
                            break;
                        }

                        let url = if overlay_endpoint_supported {
                            format!("{}/api/computer/overlay-state", poll_conn.base_url)
                        } else {
                            format!("{}/api/computer/state", poll_conn.base_url)
                        };

                        let resp = poll_client
                            .get(&url)
                            .header("Authorization", format!("Bearer {}", poll_conn.token))
                            .send()
                            .await;

                        if let Ok(r) = resp {
                            if r.status() == reqwest::StatusCode::NOT_FOUND && overlay_endpoint_supported {
                                overlay_endpoint_supported = false;
                                continue;
                            }
                            if r.status().is_success() {
                                if let Ok(txt) = r.text().await {
                                    if let Ok(body) = serde_json::from_str::<serde_json::Value>(&txt) {
                                        if let Some(st) = extract_overlay_state_value(&body) {
                                            process_overlay_state_value(
                                                &poll_app,
                                                st,
                                                &mut was_visible,
                                                &mut last_monitor_bounds,
                                                &mut last_emitted,
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                });
            }

            // 3. System Tray so closing the Studio keeps the Pet companion running cleanly on desktop
            let show_item = MenuItem::with_id(handle, "show_studio", "Open Gemini Minis", true, None::<&str>)?;
            let toggle_pet_item = MenuItem::with_id(handle, "toggle_pet", "Toggle Desktop Pet", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(handle, "restart_studio", "Restart Studio", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(handle, "quit_studio", "Quit Gemini Minis", true, None::<&str>)?;
            let tray_menu = Menu::with_items(handle, &[&show_item, &toggle_pet_item, &restart_item, &quit_item])?;

            if let Some(icon) = app.default_window_icon().cloned() {
                let state_for_menu = conn_state.clone();
                let state_for_tray = conn_state.clone();
                let _ = TrayIconBuilder::new()
                    .icon(icon)
                    .tooltip("Gemini Minis")
                    .menu(&tray_menu)
                    .show_menu_on_left_click(false)
                    .on_tray_icon_event(move |tray, event| {
                        if let TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        } = event
                        {
                            if let Some(win) = tray.app_handle().get_webview_window("main") {
                                let _ = win.unminimize();
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        let _ = &state_for_tray;
                    })
                    .on_menu_event(move |app_h, event| match event.id().as_ref() {
                        "show_studio" => {
                            if let Some(win) = app_h.get_webview_window("main") {
                                let _ = win.unminimize();
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                        "toggle_pet" => {
                            if let Some(pet) = app_h.get_webview_window("pet") {
                                if pet.is_visible().unwrap_or(false) {
                                    let _ = pet.hide();
                                } else {
                                    let _ = pet.show();
                                }
                            }
                        }
                        "restart_studio" => {
                            state_for_menu.quitting.store(true, Ordering::SeqCst);
                            let h = app_h.clone();
                            tauri::async_runtime::spawn(async move {
                                shutdown_sidecar_and_wait(&h).await;
                                h.restart();
                            });
                        }
                        "quit_studio" => {
                            state_for_menu.quitting.store(true, Ordering::SeqCst);
                            let h = app_h.clone();
                            tauri::async_runtime::spawn(async move {
                                shutdown_sidecar_and_wait(&h).await;
                                h.exit(0);
                            });
                        }
                        _ => {}
                    })
                    .build(app);
            }

            #[cfg(windows)]
            spawn_global_pet_hotkey_listener(app.handle().clone());

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<Arc<RuntimeConnection>>();
                    if !state.quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        let _ = window.hide();
                        if let Some(pet) = window.app_handle().get_webview_window("pet") {
                            let _ = pet.show();
                        }
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("Failed to launch Gemini Minis window");

    let exit_state = app.state::<Arc<RuntimeConnection>>().inner().clone();
    app.run(move |app_handle, event| {
        match event {
            RunEvent::ExitRequested { code: Some(_), .. } => {
                tauri::async_runtime::block_on(shutdown_connection_and_wait_opts(
                    &exit_state,
                    Some(app_handle),
                    false,
                ));
            }
            RunEvent::ExitRequested { code: None, .. } => {
                if exit_state.quitting.load(Ordering::SeqCst) {
                    tauri::async_runtime::block_on(shutdown_connection_and_wait_opts(
                        &exit_state,
                        Some(app_handle),
                        false,
                    ));
                }
            }
            RunEvent::Exit => {
                tauri::async_runtime::block_on(shutdown_connection_and_wait_opts(
                    &exit_state,
                    Some(app_handle),
                    false,
                ));
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn job_guard_terminates_child_process_on_drop() {
        use std::os::windows::process::CommandExt;
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn dummy child");
        let pid = child.id();
        let sync_h = open_process_for_sync(pid).expect("open process handle");
        let job = attach_pid_to_kill_on_close_job(pid).expect("attach job");

        // Process should still be running while JobGuard is alive
        assert!(!wait_for_handle_exit(&sync_h, 50));

        // Dropping JobGuard must terminate the process and close the job handle
        drop(job);
        assert!(wait_for_handle_exit(&sync_h, 2500));
        let _ = child.wait();
    }

    #[cfg(windows)]
    #[test]
    fn shutdown_connection_calls_http_shutdown_and_cleans_up_process() {
        use std::io::{Read, Write};
        use std::os::windows::process::CommandExt;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let port = listener.local_addr().unwrap().port();
        let req_seen = Arc::new(Mutex::new(String::new()));
        let req_seen_srv = req_seen.clone();

        let srv_handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                *req_seen_srv.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).to_string();
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
            }
        });

        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn mock sidecar");
        let pid = child.id();
        let sync_h = open_process_for_sync(pid).expect("sync handle");
        let job = attach_pid_to_kill_on_close_job(pid);

        let conn = Arc::new(RuntimeConnection::new(
            format!("http://127.0.0.1:{port}"),
            "test-secret-tok".into(),
        ));
        *conn.sidecar_pid.lock().unwrap() = Some(pid);
        *conn.job.lock().unwrap() = job;

        // Exercise concurrent shutdown callers to verify shutdown_lock serializes gracefully.
        let c1 = conn.clone();
        let c2 = conn.clone();
        tauri::async_runtime::block_on(async move {
            let t1 = tauri::async_runtime::spawn(async move {
                shutdown_connection_and_wait(&c1, None).await;
            });
            let t2 = tauri::async_runtime::spawn(async move {
                shutdown_connection_and_wait(&c2, None).await;
            });
            t1.await.expect("shutdown task 1");
            t2.await.expect("shutdown task 2");
        });

        assert!(conn.quitting.load(Ordering::SeqCst));
        assert!(conn.sidecar_pid.lock().unwrap().is_none());
        assert!(conn.job.lock().unwrap().is_none());
        assert!(wait_for_handle_exit(&sync_h, 2500));

        let _ = srv_handle.join();
        let recorded = req_seen.lock().unwrap().clone();
        assert!(recorded.contains("POST /api/system/shutdown"));
        assert!(recorded.contains("authorization: Bearer test-secret-tok") || recorded.contains("Authorization: Bearer test-secret-tok"));
        let _ = child.wait();
    }

    #[test]
    fn overlay_payload_helpers_normalize_and_parse_sse() {
        let state = serde_json::json!({
            "active": true,
            "phase": "executing",
            "glow_mode": "blue",
            "target_window": "Notepad",
            "action_summary": "Typing text",
            "active_bot": "Atlas",
            "cursor_x": 300,
            "cursor_y": 200,
            "screen_cursor_x": 2220,
            "screen_cursor_y": 350,
            "capture_origin_x": 1920,
            "capture_origin_y": 0,
            "capture_scale": 0.75,
            "cursor_action": "click",
            "updated_at": "2026-12-01T10:00:00Z"
        });
        assert!(should_show_overlay(&state));

        let enriched = enrich_overlay_payload(&state, Some((1920, 0, 2560, 1440, 1.25)), false);
        assert_eq!(enriched["relative_cursor_x"], 300);
        assert_eq!(enriched["relative_cursor_y"], 350);
        assert_eq!(enriched["screen_cursor_x"], 2220);
        assert_eq!(enriched["capture_origin_x"], 1920);
        assert_eq!(enriched["capture_scale"], 0.75);
        assert_eq!(enriched["cursor_action"], "click");
        assert_eq!(enriched["updated_at"], "2026-12-01T10:00:00Z");
        assert_eq!(enriched["active_bot_name"], "Atlas");
        assert_eq!(enriched["action_badge"], "Typing text");
        assert_eq!(enriched["active_window_title"], "Notepad");

        let hidden = enrich_overlay_payload(&state, None, true);
        assert_eq!(hidden["active"], false);
        assert_eq!(hidden["glow_mode"], "none");

        // Split multi-byte UTF-8 sequence ('·' = [0xC2, 0xB7]) across two TCP chunks
        let full = "event: computer\r\ndata: {\"action_summary\":\"Atlas · click\"}\r\n\r\ndata: {\"phase\":\"done\"}";
        let split_at = full.as_bytes().windows(2).position(|w| w == [0xC2, 0xB7]).unwrap() + 1;
        let mut buf = full.as_bytes()[..split_at].to_vec();
        assert!(parse_sse_byte_frames(&mut buf).is_empty());
        buf.extend_from_slice(&full.as_bytes()[split_at..]);
        let frames = parse_sse_byte_frames(&mut buf);
        assert_eq!(frames, vec!["{\"action_summary\":\"Atlas · click\"}"]);
        assert_eq!(String::from_utf8_lossy(&buf), "data: {\"phase\":\"done\"}");
    }

    #[test]
    fn handsfree_global_hotkey_metadata_matches_spec() {
        assert_eq!(HANDS_FREE_HOTKEY_LABEL, "Ctrl+Shift+Space");
        let payload = build_handsfree_hotkey_payload();
        assert_eq!(payload["hotkey"], "Ctrl+Shift+Space");
        assert_eq!(payload["source"], "global_hotkey");
    }

    #[test]
    fn double_escape_detector_triggers_within_window_and_resets() {
        let mut det = DoubleEscapeDetector::new(450);
        assert!(!det.record_press_at(1000));
        assert!(det.record_press_at(1320));
        // Resets immediately after firing so a 3rd key doesn't spuriously re-trigger
        assert!(!det.record_press_at(1450));
        // Expired gap (>450ms) starts fresh window
        assert!(!det.record_press_at(2100));
        assert!(det.record_press_at(2400));
    }
}
