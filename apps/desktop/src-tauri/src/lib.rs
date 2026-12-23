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
pub const SKYDIVE_WINDOW_LABEL: &str = "skydive";
pub const SKYDIVE_WINDOW_URL: &str = "index.html?window=skydive";
pub const SKYDIVE_WINDOW_W: f64 = 64.0;
pub const SKYDIVE_WINDOW_H: f64 = 64.0;
pub const SKYDIVE_COLLAPSED_W: f64 = 124.0;
pub const SKYDIVE_COLLAPSED_H: f64 = 90.0;

pub fn compute_skydive_window_position(
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
    scale: f64,
    win_w: f64,
    win_h: f64,
) -> (i32, i32) {
    let sf = if scale > 0.0 && scale.is_finite() {
        scale
    } else {
        1.0
    };
    let phys_w = (win_w * sf).round();
    let phys_h = (win_h * sf).round();
    let raw_x = mon_x as f64 + ((mon_w as f64 - phys_w) / 2.0).max(16.0 * sf);
    let raw_y = mon_y as f64 + (16.0 * sf).round();
    let max_x = mon_x as f64 + (mon_w as f64 - phys_w).max(0.0);
    let max_y = mon_y as f64 + (mon_h as f64 - phys_h).max(0.0);
    (
        raw_x.clamp(mon_x as f64, max_x.max(mon_x as f64)).round() as i32,
        raw_y.clamp(mon_y as f64, max_y.max(mon_y as f64)).round() as i32,
    )
}
pub static OVERLAY_ACTIVE_GLOBAL: AtomicBool = AtomicBool::new(false);
pub static ANY_RUN_OR_COMPUTER_ACTIVE_GLOBAL: AtomicBool = AtomicBool::new(false);
pub static DEEPDIVE_ORB_PARKED: AtomicBool = AtomicBool::new(false);
pub static DEEPDIVE_USER_VISIBLE: AtomicBool = AtomicBool::new(false);
pub static DEEPDIVE_OVERLAY_VISIBLE: AtomicBool = AtomicBool::new(false);
pub static DEEPDIVE_HIDDEN_FOR_CAPTURE: AtomicBool = AtomicBool::new(false);
pub static DEEPDIVE_WAS_EXPANDED: AtomicBool = AtomicBool::new(false);
pub static CAPTURE_VISIBLE_TO_OTHERS: AtomicBool = AtomicBool::new(true);

pub fn capture_affinity_flag(visible_in_capture: bool) -> u32 {
    if visible_in_capture {
        0x00
    } else {
        0x11
    }
}

pub fn should_restore_skydive_orb(
    user_visible: bool,
    orb_parked: bool,
    hidden_for_capture: bool,
) -> bool {
    user_visible && !orb_parked && !hidden_for_capture
}

pub fn compute_deepdive_surface_size(
    expanded: bool,
    has_approval: bool,
    has_calibration: bool,
    mon_w: u32,
    mon_h: u32,
    scale: f64,
) -> (u32, u32) {
    let sf = if scale > 0.0 && scale.is_finite() {
        scale
    } else {
        1.0
    };
    if !expanded {
        let w = (SKYDIVE_COLLAPSED_W * sf).round().max(1.0) as u32;
        let h = (SKYDIVE_COLLAPSED_H * sf).round().max(1.0) as u32;
        return (w.min(mon_w.max(w)), h.min(mon_h.max(h)));
    }
    let logical_mon_w = (mon_w as f64 / sf).max(1.0);
    let logical_w = 440.0_f64.min((logical_mon_w - 32.0).max(260.0));
    let logical_h = if has_calibration {
        252.0
    } else if has_approval {
        192.0
    } else {
        88.0
    };
    let w = (logical_w * sf).round().max(1.0) as u32;
    let h = (logical_h * sf).round().max(1.0) as u32;
    (
        if mon_w > 0 { w.min(mon_w) } else { w },
        if mon_h > 0 { h.min(mon_h) } else { h },
    )
}

pub fn resolve_deepdive_point(
    point: Option<[f64; 2]>,
    ann_pt: Option<[f64; 2]>,
    physical: bool,
) -> ([f64; 2], bool) {
    if let Some(pt) = point.or(ann_pt) {
        (pt, physical)
    } else {
        // Never follow or sample the physical OS cursor; anchor at top-center.
        ([500.0, 56.0], false)
    }
}

pub fn project_deepdive_point(
    point: [f64; 2],
    physical: bool,
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
) -> [f64; 2] {
    if physical {
        let w = mon_w.max(1) as f64;
        let h = mon_h.max(1) as f64;
        [
            ((point[0] - mon_x as f64) * 1000.0 / w).clamp(0.0, 1000.0),
            ((point[1] - mon_y as f64) * 1000.0 / h).clamp(0.0, 1000.0),
        ]
    } else {
        [point[0].clamp(0.0, 1000.0), point[1].clamp(0.0, 1000.0)]
    }
}

const VALID_ANNOTATION_KINDS: &[&str] = &[
    "answer",
    "label",
    "box",
    "circle",
    "line",
    "arrow",
    "pointer",
];

fn sanitize_annotation_color(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 36 {
        return None;
    }
    let ok = trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '#' | '(' | ')' | ',' | '.' | '%' | ' '));
    if ok {
        Some(trimmed.to_string())
    } else {
        None
    }
}

pub fn normalize_deepdive_annotation(
    ann: Option<serde_json::Value>,
    text: &str,
    norm_xy: [f64; 2],
    physical: bool,
    origin: (i32, i32),
    screen: (u32, u32),
    region: Option<&str>,
) -> Option<serde_json::Value> {
    let mw = screen.0.max(1) as f64;
    let mh = screen.1.max(1) as f64;
    if let Some(mut val) = ann {
        let ann_physical = val
            .as_object()
            .and_then(|o| o.get("physical"))
            .and_then(|v| v.as_bool())
            .unwrap_or(physical);
        let proj_x = |v: f64| {
            if ann_physical {
                ((v - origin.0 as f64) * 1000.0 / mw).clamp(0.0, 1000.0)
            } else {
                v.clamp(0.0, 1000.0)
            }
        };
        let proj_y = |v: f64| {
            if ann_physical {
                ((v - origin.1 as f64) * 1000.0 / mh).clamp(0.0, 1000.0)
            } else {
                v.clamp(0.0, 1000.0)
            }
        };
        let proj_w = |v: f64| {
            if ann_physical {
                (v * 1000.0 / mw).clamp(0.0, 1000.0)
            } else {
                v.clamp(0.0, 1000.0)
            }
        };
        let proj_h = |v: f64| {
            if ann_physical {
                (v * 1000.0 / mh).clamp(0.0, 1000.0)
            } else {
                v.clamp(0.0, 1000.0)
            }
        };
        let proj_dw = |v: f64| {
            if ann_physical {
                (v * 1000.0 / mw).clamp(-1000.0, 1000.0)
            } else {
                v.clamp(-1000.0, 1000.0)
            }
        };
        let proj_dh = |v: f64| {
            if ann_physical {
                (v * 1000.0 / mh).clamp(-1000.0, 1000.0)
            } else {
                v.clamp(-1000.0, 1000.0)
            }
        };
        if let Some(obj) = val.as_object_mut() {
            let norm_kind = obj
                .get("kind")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| VALID_ANNOTATION_KINDS.contains(&s.as_str()))
                .unwrap_or_else(|| "label".to_string());
            let is_vector = norm_kind == "line" || norm_kind == "arrow";
            obj.insert("kind".into(), serde_json::json!(norm_kind));

            let anchor_x = obj
                .get("anchor")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first())
                .and_then(|v| v.as_f64());
            let anchor_y = obj
                .get("anchor")
                .and_then(|v| v.as_array())
                .and_then(|a| a.get(1))
                .and_then(|v| v.as_f64());
            if let Some(x) = obj.get("x").and_then(|v| v.as_f64()).or(anchor_x) {
                let nx = proj_x(x);
                obj.insert("x".into(), serde_json::json!(nx));
                if obj.contains_key("anchor") {
                    let ny = obj
                        .get("y")
                        .and_then(|v| v.as_f64())
                        .or(anchor_y)
                        .map(proj_y)
                        .unwrap_or(norm_xy[1]);
                    obj.insert("anchor".into(), serde_json::json!([nx, ny]));
                }
            } else {
                obj.insert("x".into(), serde_json::json!(norm_xy[0]));
            }
            if let Some(y) = obj.get("y").and_then(|v| v.as_f64()).or(anchor_y) {
                obj.insert("y".into(), serde_json::json!(proj_y(y)));
            } else {
                obj.insert("y".into(), serde_json::json!(norm_xy[1]));
            }
            if let Some(x2) = obj.get("x2").and_then(|v| v.as_f64()) {
                obj.insert("x2".into(), serde_json::json!(proj_x(x2)));
            }
            if let Some(y2) = obj.get("y2").and_then(|v| v.as_f64()) {
                obj.insert("y2".into(), serde_json::json!(proj_y(y2)));
            }
            let had_w = obj.contains_key("w");
            let had_h = obj.contains_key("h");
            if let Some(w) = obj.get("w").and_then(|v| v.as_f64()) {
                let nw = if is_vector { proj_dw(w) } else { proj_w(w) };
                obj.insert("w".into(), serde_json::json!(nw));
            }
            if let Some(h) = obj.get("h").and_then(|v| v.as_f64()) {
                let nh = if is_vector { proj_dh(h) } else { proj_h(h) };
                obj.insert("h".into(), serde_json::json!(nh));
            }
            if let Some(rect_arr) = obj.get("rect").and_then(|v| v.as_array()).cloned() {
                if rect_arr.len() == 4 {
                    if let (Some(rx), Some(ry), Some(rw), Some(rh)) = (
                        rect_arr[0].as_f64(),
                        rect_arr[1].as_f64(),
                        rect_arr[2].as_f64(),
                        rect_arr[3].as_f64(),
                    ) {
                        let nrx = proj_x(rx);
                        let nry = proj_y(ry);
                        let nrw = if is_vector { proj_dw(rw) } else { proj_w(rw) };
                        let nrh = if is_vector { proj_dh(rh) } else { proj_h(rh) };
                        obj.insert("rect".into(), serde_json::json!([nrx, nry, nrw, nrh]));
                        if !had_w {
                            obj.insert("w".into(), serde_json::json!(nrw));
                        }
                        if !had_h {
                            obj.insert("h".into(), serde_json::json!(nrh));
                        }
                    }
                }
            }
            if let Some(raw_color) = obj.get("color").and_then(|v| v.as_str()).map(|s| s.to_string()) {
                if let Some(safe) = sanitize_annotation_color(&raw_color) {
                    obj.insert("color".into(), serde_json::json!(safe));
                } else {
                    obj.remove("color");
                }
            }
            obj.insert("physical".into(), serde_json::json!(false));
            if !obj.contains_key("text") && !text.is_empty() {
                obj.insert("text".into(), serde_json::json!(text));
            }
            if !obj.contains_key("region") {
                if let Some(r) = region {
                    obj.insert("region".into(), serde_json::json!(r));
                }
            }
        }
        return Some(val);
    }

    if !text.is_empty() {
        return Some(serde_json::json!({
            "kind": "answer",
            "text": text,
            "x": norm_xy[0],
            "y": norm_xy[1],
            "region": region.unwrap_or("top"),
        }));
    }
    None
}

pub fn normalize_deepdive_annotations(
    annotations: Option<Vec<serde_json::Value>>,
    fallback_xy: [f64; 2],
    physical: bool,
    origin: (i32, i32),
    screen: (u32, u32),
    region: Option<&str>,
) -> Vec<serde_json::Value> {
    annotations
        .unwrap_or_default()
        .into_iter()
        .filter_map(|item| {
            let item_text = item
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            normalize_deepdive_annotation(
                Some(item),
                &item_text,
                fallback_xy,
                physical,
                origin,
                screen,
                region,
            )
        })
        .collect()
}

pub fn should_monitor_double_escape(overlay_active: bool, any_run_or_computer_active: bool) -> bool {
    overlay_active || any_run_or_computer_active
}

pub fn extract_any_active_flag(body: &serde_json::Value) -> Option<bool> {
    if let Some(v) = body
        .get("any_active_run")
        .or_else(|| body.get("any_active"))
        .or_else(|| body.get("has_active_run"))
        .and_then(|v| v.as_bool())
    {
        return Some(v || body.get("active").and_then(|x| x.as_bool()).unwrap_or(false)
            || body.get("skydive_live").and_then(|x| x.as_bool()).unwrap_or(false));
    }
    if let Some(runs) = body.get("active_runs").and_then(|v| v.as_u64()) {
        return Some(runs > 0);
    }
    if let Some(runs) = body.get("active_runs").and_then(|v| v.as_array()) {
        return Some(!runs.is_empty());
    }
    let st = extract_overlay_state_value(body).unwrap_or(body);
    let active = st.get("active").and_then(|v| v.as_bool());
    let skydive = st.get("skydive_live").and_then(|v| v.as_bool());
    let any_nested = st.get("any_active_run").and_then(|v| v.as_bool());
    if active.is_some() || skydive.is_some() || any_nested.is_some() {
        return Some(any_nested.unwrap_or(false) || active.unwrap_or(false) || skydive.unwrap_or(false) || should_show_overlay(st));
    }
    None
}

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
        apply_window_capture_affinity(&existing);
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

    apply_window_capture_affinity(&win);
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
fn apply_window_capture_affinity(win: &WebviewWindow) {
    if let Ok(hwnd) = win.hwnd() {
        let affinity =
            if capture_affinity_flag(CAPTURE_VISIBLE_TO_OTHERS.load(Ordering::SeqCst)) == 0x00 {
                windows_sys::Win32::UI::WindowsAndMessaging::WDA_NONE
            } else {
                windows_sys::Win32::UI::WindowsAndMessaging::WDA_EXCLUDEFROMCAPTURE
            };
        unsafe {
            let _ = windows_sys::Win32::UI::WindowsAndMessaging::SetWindowDisplayAffinity(
                hwnd.0 as windows_sys::Win32::Foundation::HWND,
                affinity,
            );
        }
    }
}

#[cfg(not(windows))]
fn apply_window_capture_affinity(_win: &WebviewWindow) {}

#[cfg(windows)]
fn set_window_noactivate(win: &WebviewWindow, noactivate: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_NOACTIVATE,
    };
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            let h = hwnd.0 as windows_sys::Win32::Foundation::HWND;
            let cur = GetWindowLongPtrW(h, GWL_EXSTYLE);
            let next = if noactivate {
                cur | (WS_EX_NOACTIVATE as isize)
            } else {
                cur & !(WS_EX_NOACTIVATE as isize)
            };
            if next != cur {
                SetWindowLongPtrW(h, GWL_EXSTYLE, next);
                let _ = SetWindowPos(
                    h,
                    std::ptr::null_mut(),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }
}

#[cfg(not(windows))]
fn set_window_noactivate(_win: &WebviewWindow, _noactivate: bool) {}

#[cfg(windows)]
fn show_window_noactivate(win: &WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNA};
    set_window_noactivate(win, true);
    if let Ok(hwnd) = win.hwnd() {
        unsafe {
            let h = hwnd.0 as windows_sys::Win32::Foundation::HWND;
            let _ = ShowWindow(h, SW_SHOWNA);
        }
        return true;
    }
    false
}

#[cfg(not(windows))]
fn show_window_noactivate(win: &WebviewWindow) -> bool {
    win.show().is_ok()
}

fn enforce_overlay_clickthrough_noactivate(overlay: &WebviewWindow) {
    apply_window_capture_affinity(overlay);
    let _ = overlay.set_ignore_cursor_events(true);
    // Re-apply WS_EX_NOACTIVATE AFTER set_ignore_cursor_events(true) so Tauri's GWL_EXSTYLE update
    // does not drop the non-activating flag on Windows.
    set_window_noactivate(overlay, true);
}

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
    // Honor the runtime's explicit data root for isolated desktop sessions.
    let data_dir = std::env::var_os("GEMINI_BOTS_DATA_DIR")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| app.path().app_local_data_dir().ok())
        .unwrap_or_else(|| std::env::temp_dir().join("GeminiBots"));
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
    _close_companion_windows: bool,
) {
    // 1) Mark quitting and hide main + companion windows immediately.
    // Never call win.close() from background async teardown on Windows WebView2 (risks COM STA deadlock);
    // app.exit(0) destroys all windows cleanly on the main UI thread.
    state.quitting.store(true, Ordering::SeqCst);
    if let Some(app_h) = app {
        hide_all_app_windows(app_h);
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

    // 2) Attempt graceful HTTP shutdown with 3500ms timeout (allows 2400ms auto Cloud handoff + WAL checkpoint).
    let mut graceful_ok = false;
    if !state.shutdown_http_sent.swap(true, Ordering::SeqCst) && !state.base_url.is_empty() {
        if let Ok(client) = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_millis(400))
            .timeout(std::time::Duration::from_millis(3500))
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
                wait_for_handle_exit(&h_wait, 1500)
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

pub const COMPANION_WINDOW_LABELS: &[&str] = &[
    "pet",
    SKYDIVE_WINDOW_LABEL,
    "computer-overlay",
    "screen-annotate",
    "screen-guide-highlight",
    "screen-guide-hud",
];

fn hide_all_app_windows(app_h: &tauri::AppHandle) {
    for label in std::iter::once(&"main").chain(COMPANION_WINDOW_LABELS.iter()) {
        if let Some(win) = app_h.get_webview_window(label) {
            let _ = win.hide();
        }
    }
}

pub fn should_start_clean_exit(quitting: &AtomicBool) -> bool {
    !quitting.swap(true, Ordering::SeqCst)
}

pub fn trigger_clean_app_exit(app: tauri::AppHandle) {
    let state = app.state::<Arc<RuntimeConnection>>().inner().clone();
    // Hide all windows synchronously so X / Quit feels instant (<20ms).
    hide_all_app_windows(&app);
    if !should_start_clean_exit(&state.quitting) {
        return;
    }

    // Failsafe watchdog guarantees the process cannot hang forever on WebView2 COM teardown;
    // Windows JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE reaps gemini-bots-runtime.exe automatically.
    let _ = std::thread::Builder::new()
        .name("exit-watchdog".to_string())
        .spawn(|| {
            std::thread::sleep(std::time::Duration::from_millis(5500));
            std::process::exit(0);
        });

    tauri::async_runtime::spawn(async move {
        shutdown_sidecar_and_wait(&app).await;
        app.exit(0);
    });
}

pub async fn shutdown_sidecar_and_wait(app: &tauri::AppHandle) {
    let state = app.state::<Arc<RuntimeConnection>>().inner().clone();
    shutdown_connection_and_wait_opts(&state, Some(app), false).await;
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
    let skydive_live = st
        .get("skydive_live")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let has_caption = st
        .get("caption")
        .and_then(|v| v.get("text"))
        .and_then(|v| v.as_str())
        .is_some_and(|t| !t.trim().is_empty());
    let has_annotations = st
        .get("annotations")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| !arr.is_empty());
    if skydive_live && !has_caption && !has_annotations {
        // The composer owns all persistent Skydive chrome. Show the transparent
        // overlay only for click receipts, annotations and timed captions.
        return matches!(st.get("cursor_action").and_then(|v| v.as_str()),
            Some("click" | "double_click" | "right_click"));
    }
    if has_caption || has_annotations {
        return true;
    }
    let glow_mode = st
        .get("glow_mode")
        .and_then(|v| v.as_str())
        .unwrap_or("none");
    let phase = st.get("phase").and_then(|v| v.as_str()).unwrap_or("idle");
    let active = st.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
    let is_terminal_phase = matches!(phase, "idle" | "done" | "error");
    glow_mode == "blue"
        && !is_terminal_phase
        && (active || matches!(phase, "planning" | "executing" | "verifying" | "listening"))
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

        // Never emit takeover pause or a full-screen blue border frame in DeepDive RC.
        obj.insert("paused_by_user_takeover".into(), serde_json::json!(false));
        obj.insert("glow_mode".into(), serde_json::json!("none"));

        if force_hide {
            obj.insert("active".into(), serde_json::json!(false));
        } else {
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
    if let Some(any_active) = extract_any_active_flag(st) {
        ANY_RUN_OR_COMPUTER_ACTIVE_GLOBAL.store(any_active || should_show, Ordering::SeqCst);
    }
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

        if !*was_visible && !DEEPDIVE_HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst) {
            enforce_overlay_clickthrough_noactivate(&overlay);
            let _ = show_window_noactivate(&overlay);
            enforce_overlay_clickthrough_noactivate(&overlay);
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
        if !DEEPDIVE_OVERLAY_VISIBLE.load(Ordering::SeqCst) {
            let _ = overlay.hide();
        }
        enforce_overlay_clickthrough_noactivate(&overlay);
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

// The WebView supplies only its own hit mask. Coordinates below are
// physical desktop pixels including negative monitor origins.
#[tauri::command]
fn companion_surface(window: WebviewWindow, placement: String, anchor: i32, walk: i32,
                     regions: Option<Vec<[i32; 4]>>, hide_full: bool) -> Result<[bool; 3], String> {
    if window.label() != "pet" { return Err("Pet only".into()); }
    let visible = window.is_visible().unwrap_or(false);
    if PET_DRAG_ACTIVE.load(std::sync::atomic::Ordering::Acquire) {
        return Ok([visible, false, false]);
    }
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        type Handle = *mut c_void;
        #[derive(Default, Clone, Copy)]
        #[repr(C)] struct Rect { x:i32, y:i32, right:i32, bottom:i32 }
        #[repr(C)] struct Monitor { size:u32, bounds:Rect, work:Rect, flags:u32 }
        #[link(name="user32")]
        extern "system" {
            fn MonitorFromWindow(w:Handle, flags:u32)->Handle;
            fn GetMonitorInfoW(m:Handle, info:*mut Monitor)->i32;
            fn GetForegroundWindow()->Handle;
            fn IsIconic(w:Handle)->i32;
            fn IsWindowVisible(w:Handle)->i32;
            fn GetShellWindow()->Handle;
            fn IsZoomed(w:Handle)->i32;
            fn GetWindowRect(w:Handle,r:*mut Rect)->i32;
            fn SetWindowRgn(w:Handle,r:Handle,redraw:i32)->i32;
        }
        #[link(name="dwmapi")]
        extern "system" { fn DwmGetWindowAttribute(w:Handle,id:u32,p:*mut Rect,size:u32)->i32; }
        #[link(name="gdi32")]
        extern "system" {
            fn CreateRectRgn(x:i32,y:i32,r:i32,b:i32)->Handle;
            fn CombineRgn(out:Handle,a:Handle,b:Handle,mode:i32)->i32;
            fn DeleteObject(obj:Handle)->i32;
        }
        let pet = window.hwnd().map_err(|_| "Pet unavailable")?.0 as Handle;
        let mut bounds = Rect::default();
        let mut target = Rect::default();
        let mut mon = Monitor { size: std::mem::size_of::<Monitor>() as u32,
            bounds:Rect::default(),work:Rect::default(),flags:0 };
        // No cross-process writes. DWM supplies the visible frame without resize margins.
        let (valid,maximized) = unsafe {
            if GetWindowRect(pet,&mut bounds)==0 { return Err("Pet bounds unavailable".into()); }
            let fg = GetForegroundWindow();
            let usable = !fg.is_null() && fg!=pet && fg!=GetShellWindow()
                && IsWindowVisible(fg)!=0 && IsIconic(fg)==0
                && DwmGetWindowAttribute(fg,9,&mut target,std::mem::size_of::<Rect>() as u32)==0;
            let m = MonitorFromWindow(if usable && placement=="window" {fg} else {pet},2);
            if GetMonitorInfoW(m,&mut mon)==0 { return Err("Monitor unavailable".into()); }
            (usable && MonitorFromWindow(fg,2)==m, usable && IsZoomed(fg)!=0)
        };
        let full = valid && !maximized && target.x<=mon.bounds.x && target.y<=mon.bounds.y
            && target.right>=mon.bounds.right && target.bottom>=mon.bounds.bottom;
        let w=bounds.right-bounds.x;
        let h=bounds.bottom-bounds.y;
        let work=mon.work;
        let sit=placement=="window" && valid && !maximized && target.y-work.y>=anchor
            && target.right-target.x>=w && target.y<work.bottom;
        if visible && !(full && hide_full) && matches!(placement.as_str(),"window"|"taskbar") {
            let left=if sit {target.x} else {work.x};
            let right=if sit {target.right} else {work.right};
            let x=(left + ((right-left-w).max(0) as f64 * (walk.clamp(0,1000) as f64/1000.0)) as i32)
                .clamp(work.x, (work.right-w).max(work.x));
            let y=(if sit {target.y-anchor.clamp(0,h)} else {work.bottom-h})
                .clamp(work.y,(work.bottom-h).max(work.y));
            if x!=bounds.x || y!=bounds.y {
                window.set_position(PhysicalPosition::new(x,y)).map_err(|_|"Placement failed")?;
            }
        }
        if let Some(rects)=regions {
            if rects.len()>160 {return Err("Invalid pet region".into());}
            unsafe {
                if rects.is_empty() {
                    SetWindowRgn(pet,std::ptr::null_mut(),1);
                } else {
                    let region=CreateRectRgn(0,0,0,0);
                    if region.is_null() {return Err("Pet region unavailable".into());}
                    for [x,y,r,b] in rects {
                        let part=CreateRectRgn(x.max(0),y.max(0),r.min(w),b.min(h));
                        if part.is_null() {DeleteObject(region);return Err("Pet region unavailable".into());}
                        CombineRgn(region,region,part,2);
                        DeleteObject(part);
                    }
                    // Windows owns the region only after successful SetWindowRgn.
                    if SetWindowRgn(pet,region,1)==0 {DeleteObject(region);return Err("Pet region failed".into());}
                }
            }
        }
        return Ok([visible,full && hide_full,sit]);
    }
    #[cfg(not(windows))]
    Ok([visible,false,false])
}

// Separate the companion's own-window drag from WebView pointer capture;
// changing Win32 hit-test regions while moving can otherwise end the drag.
static PET_DRAG_ACTIVE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
fn resize_pet_window(window: WebviewWindow, size: u32, auto: bool) -> Result<(), String> {
    if window.label() != "pet" { return Err("Pet only".into()); }
    if PET_DRAG_ACTIVE.load(std::sync::atomic::Ordering::Acquire) { return Ok(()); }
    let Some(mon) = window.current_monitor().map_err(|_| "Monitor unavailable")? else { return Ok(()) };
    let scale=mon.scale_factor();
    let work=mon.work_area();
    let old=window.outer_size().map_err(|_| "Pet size unavailable")?;
    let at=window.outer_position().map_err(|_| "Pet position unavailable")?;
    let height=if auto { size.clamp(104,300)+110 } else {264};
    let width=if auto { 280u32.max((size.clamp(104,300) as f64*0.83).ceil() as u32+24) } else {260};
    let w=((width as f64*scale).round() as u32).min(work.size.width);
    let h=((height as f64*scale).round() as u32).min(work.size.height);
    if w==old.width && h==old.height { return Ok(()); }
    let x=(at.x+(old.width as i32-w as i32)/2).clamp(work.position.x,work.position.x+work.size.width.saturating_sub(w) as i32);
    let y=(at.y+old.height as i32-h as i32).clamp(work.position.y,work.position.y+work.size.height.saturating_sub(h) as i32);
    window.set_size(tauri::PhysicalSize::new(w,h)).map_err(|_| "Pet resize failed")?;
    window.set_position(PhysicalPosition::new(x,y)).map_err(|_| "Pet reposition failed")?;
    Ok(())
}

#[tauri::command]
async fn drag_pet_window(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "pet" { return Err("Pet only".into()); }
    #[cfg(windows)]
    {
        use std::sync::atomic::Ordering;
        #[derive(Default, Clone, Copy)]
        #[repr(C)]
        struct Point { x: i32, y: i32 }
        #[link(name="user32")]
        extern "system" {
            fn GetCursorPos(point: *mut Point) -> i32;
            fn GetAsyncKeyState(key: i32) -> i16;
        }
        if unsafe { GetAsyncKeyState(1) } >= 0 { return Ok(()); }
        if PET_DRAG_ACTIVE.swap(true, Ordering::AcqRel) { return Ok(()); }
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) { PET_DRAG_ACTIVE.store(false, Ordering::Release); }
        }
        let _guard = Reset;
        let mut start = Point::default();
        if unsafe { GetCursorPos(&mut start) } == 0 { return Err("Cursor unavailable".into()); }
        let origin = window.outer_position().map_err(|_| "Pet position unavailable")?;
        let mut last = origin;
        let started = std::time::Instant::now();
        while unsafe { GetAsyncKeyState(1) } < 0
            && started.elapsed().as_secs() < 60
            && window.is_visible().unwrap_or(false)
        {
            let mut pos = Point::default();
            if unsafe { GetCursorPos(&mut pos) } == 0 { break; }
            let next = PhysicalPosition::new(
                origin.x.saturating_add(pos.x.saturating_sub(start.x)),
                origin.y.saturating_add(pos.y.saturating_sub(start.y)),
            );
            if next != last {
                // Move only this companion window, never the user's cursor.
                window.set_position(next).map_err(|_| "Pet drag failed")?;
                last = next;
            }
            tokio::time::sleep(std::time::Duration::from_millis(16)).await;
        }
        if unsafe { GetAsyncKeyState(1) } >= 0 {
            finish_pet_drag(window).await?;
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        window.start_dragging().map_err(|e| e.to_string())
    }
}

#[tauri::command]
async fn finish_pet_drag(window: WebviewWindow) -> Result<(), String> {
    if window.label() != "pet" { return Err("Pet only".into()); }
    #[cfg(windows)]
    {
        #[link(name="user32")]
        extern "system" { fn GetAsyncKeyState(key: i32) -> i16; }
        let start = std::time::Instant::now();
        while unsafe { GetAsyncKeyState(1) } < 0 && start.elapsed().as_secs() < 60 {
            tokio::time::sleep(std::time::Duration::from_millis(32)).await;
        }
        // Keep the entire frameless overlay inside the monitor work area on drop.
        if let Ok(Some(monitor)) = window.current_monitor() {
            let work = monitor.work_area();
            let sz = window.outer_size().map_err(|_| "Pet size unavailable")?;
            let pos = window.outer_position().map_err(|_| "Pet position unavailable")?;
            let x = pos.x.clamp(work.position.x, work.position.x + work.size.width.saturating_sub(sz.width) as i32);
            let y = pos.y.clamp(work.position.y, work.position.y + work.size.height.saturating_sub(sz.height) as i32);
            if x != pos.x || y != pos.y {
                window.set_position(PhysicalPosition::new(x,y)).map_err(|_| "Pet placement failed")?;
            }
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

fn emit_skydive_visibility(app: &tauri::AppHandle, visible: bool) {
    let payload = serde_json::json!({ "visible": visible });
    if let Some(win) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) {
        let _ = win.emit("skydive-window-visibility", payload.clone());
    }
    let _ = app.emit("skydive-window-visibility", payload);
}

fn position_skydive_window(app: &tauri::AppHandle, win: &WebviewWindow, only_if_offscreen: bool) {
    let target_mon = resolve_overlay_monitor(app, None);
    let Some(ref mon) = target_mon else {
        return;
    };
    let pos = mon.position();
    let sz = mon.size();
    let sf = mon.scale_factor();

    if only_if_offscreen {
        if let Ok(cur) = win.outer_position() {
            let inside = cur.x >= pos.x - 16
                && cur.x < pos.x + sz.width as i32 - 48
                && cur.y >= pos.y - 16
                && cur.y < pos.y + sz.height as i32 - 48;
            if inside {
                return;
            }
        }
    }

    let (px, py) = compute_skydive_window_position(
        pos.x,
        pos.y,
        sz.width,
        sz.height,
        sf,
        SKYDIVE_COLLAPSED_W,
        SKYDIVE_COLLAPSED_H,
    );
    let _ = win.set_position(PhysicalPosition::new(px, py));
}

fn clear_and_hide_skydive(app: &tauri::AppHandle) {
    DEEPDIVE_USER_VISIBLE.store(false, Ordering::SeqCst);
    DEEPDIVE_ORB_PARKED.store(false, Ordering::SeqCst);
    DEEPDIVE_OVERLAY_VISIBLE.store(false, Ordering::SeqCst);
    DEEPDIVE_WAS_EXPANDED.store(false, Ordering::SeqCst);
    if let Some(layer) = app.get_webview_window("computer-overlay") {
        let _ = layer.emit("deepdive-overlay", serde_json::Value::Null);
        let _ = layer.emit("deepdive-ink", serde_json::Value::Null);
        if !OVERLAY_ACTIVE_GLOBAL.load(Ordering::SeqCst) {
            let _ = layer.hide();
        }
    }
    emit_skydive_visibility(app, false);
    if let Some(win) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) {
        set_window_noactivate(&win, true);
        let _ = win.hide();
    }
}

fn ensure_and_show_skydive_window(app: &tauri::AppHandle) -> Result<(), String> {
    DEEPDIVE_USER_VISIBLE.store(true, Ordering::SeqCst);
    DEEPDIVE_ORB_PARKED.store(false, Ordering::SeqCst);
    DEEPDIVE_WAS_EXPANDED.store(false, Ordering::SeqCst);
    if let Some(existing) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) {
        // Dispatch once to the window thread. Multiple synchronous monitor/position
        // requests across threads can stall behind WebView2 during startup.
        let handle = app.clone();
        return app.run_on_main_thread(move || {
            apply_window_capture_affinity(&existing);
            set_window_noactivate(&existing, true);
            if let Some(mon) = resolve_overlay_monitor(&handle, None) {
                let sz = mon.size();
                let sf = mon.scale_factor();
                let (w, h) = compute_deepdive_surface_size(false, false, false, sz.width, sz.height, sf);
                let _ = existing.set_size(PhysicalSize::new(w, h));
            }
            position_skydive_window(&handle, &existing, true);
            if should_restore_skydive_orb(
                DEEPDIVE_USER_VISIBLE.load(Ordering::SeqCst),
                DEEPDIVE_ORB_PARKED.load(Ordering::SeqCst),
                DEEPDIVE_HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst),
            ) && show_window_noactivate(&existing)
            {
                emit_skydive_visibility(&handle, true);
            }
        }).map_err(|e| e.to_string());
    }

    let win = WebviewWindowBuilder::new(
        app,
        SKYDIVE_WINDOW_LABEL,
        WebviewUrl::App(SKYDIVE_WINDOW_URL.into()),
    )
    .title("DeepDive")
    .inner_size(SKYDIVE_COLLAPSED_W, SKYDIVE_COLLAPSED_H)
    .min_inner_size(64.0, 64.0)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(false)
    .resizable(true)
    .focused(false)
    .visible(false)
    .build()
    .map_err(|e| format!("Failed to open Skydive window: {e}"))?;

    // Exclude Skydive's own floating window from DXGI/GDI screen captures BEFORE showing.
    apply_window_capture_affinity(&win);
    set_window_noactivate(&win, true);
    if let Some(mon) = resolve_overlay_monitor(app, None) {
        let sz = mon.size();
        let sf = mon.scale_factor();
        let (w, h) = compute_deepdive_surface_size(false, false, false, sz.width, sz.height, sf);
        let _ = win.set_size(PhysicalSize::new(w, h));
    }
    position_skydive_window(app, &win, false);
    if !DEEPDIVE_HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst) && show_window_noactivate(&win) {
        emit_skydive_visibility(app, true);
    }
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
async fn deepdive_surface(
    window: WebviewWindow,
    expanded: bool,
    text: String,
    point: Option<[f64; 2]>,
    physical: bool,
    follow: bool,
    pulse: bool,
    park_orb: Option<bool>,
    has_approval: Option<bool>,
    has_calibration: Option<bool>,
    annotation: Option<serde_json::Value>,
    annotations: Option<Vec<serde_json::Value>>,
    orb_state: Option<String>,
    click_at_ms: Option<u64>,
    action_seq: Option<u64>,
    id: Option<String>,
    region: Option<String>,
    status_label: Option<String>,
    heard_text: Option<String>,
) -> Result<(), String> {
    if window.label() != SKYDIVE_WINDOW_LABEL {
        return Err("Wrong window".into());
    }
    let app = window.app_handle().clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let dispatch = app.clone();
    dispatch
        .run_on_main_thread(move || {
            let result = (|| -> Result<(), String> {
                let overlay = app
                    .get_webview_window("computer-overlay")
                    .ok_or_else(|| "No overlay".to_string())?;
                let pos = window.outer_position().map_err(|e| e.to_string())?;
                let size = window.outer_size().map_err(|e| e.to_string())?;
                let mon = window
                    .current_monitor()
                    .map_err(|e| e.to_string())?
                    .or_else(|| resolve_overlay_monitor(&app, None))
                    .ok_or_else(|| "No monitor".to_string())?;
                let m = mon.position();
                let s = mon.size();
                let scale = mon.scale_factor();

                let should_park = park_orb.unwrap_or(follow || pulse);
                DEEPDIVE_ORB_PARKED.store(should_park, Ordering::SeqCst);

                let (w, h) = compute_deepdive_surface_size(
                    expanded,
                    has_approval.unwrap_or(false),
                    has_calibration.unwrap_or(false),
                    s.width,
                    s.height,
                    scale,
                );
                let cx = pos.x + size.width as i32 / 2;
                let x = (cx - w as i32 / 2).clamp(m.x, m.x + s.width.saturating_sub(w) as i32);
                let y = pos.y.clamp(m.y, m.y + s.height.saturating_sub(h) as i32);

                let was_expanded = DEEPDIVE_WAS_EXPANDED.swap(expanded, Ordering::SeqCst);
                set_window_noactivate(&window, !expanded);
                if size.width != w || size.height != h {
                    window
                        .set_size(PhysicalSize::new(w, h))
                        .map_err(|e| e.to_string())?;
                    window
                        .set_position(PhysicalPosition::new(x, y))
                        .map_err(|e| e.to_string())?;
                }

                // OpenSky Visibility + MarkVisibility coordination:
                // strictly one orb on screen; restore "skydive" ONLY if user has not closed it.
                if should_park {
                    let _ = window.hide();
                } else if should_restore_skydive_orb(
                    DEEPDIVE_USER_VISIBLE.load(Ordering::SeqCst),
                    false,
                    DEEPDIVE_HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst),
                ) {
                    apply_window_capture_affinity(&window);
                    if expanded {
                        let _ = window.show();
                        if !was_expanded {
                            let _ = window.set_focus();
                        }
                    } else {
                        let _ = show_window_noactivate(&window);
                    }
                }

                let clean_heard_text = heard_text
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let has_annotation = annotation.is_some();
                let normalized_anns_present = annotations.as_ref().is_some_and(|a| !a.is_empty());
                let show_overlay = !text.is_empty()
                    || clean_heard_text.is_some()
                    || follow
                    || pulse
                    || should_park
                    || has_annotation
                    || normalized_anns_present;
                if !show_overlay {
                    DEEPDIVE_OVERLAY_VISIBLE.store(false, Ordering::SeqCst);
                    let _ = overlay.emit("deepdive-overlay", serde_json::Value::Null);
                    let _ = overlay.emit("deepdive-ink", serde_json::Value::Null);
                    if !OVERLAY_ACTIVE_GLOBAL.load(Ordering::SeqCst) {
                        let _ = overlay.hide();
                    }
                    return Ok(());
                }

                let ann_pt = annotation
                    .as_ref()
                    .or_else(|| annotations.as_ref().and_then(|a| a.first()))
                    .and_then(|a| {
                        if let (Some(x), Some(y)) = (
                            a.get("x").and_then(|v| v.as_f64()),
                            a.get("y").and_then(|v| v.as_f64()),
                        ) {
                            return Some([x, y]);
                        }
                        let arr = a.get("anchor").and_then(|v| v.as_array())?;
                        Some([arr.first()?.as_f64()?, arr.get(1)?.as_f64()?])
                    });
                let (raw_pt, pt_physical) = resolve_deepdive_point(point, ann_pt, physical);
                let _ = follow;

                let monitor = if pt_physical {
                    app.monitor_from_point(raw_pt[0], raw_pt[1])
                        .ok()
                        .flatten()
                        .unwrap_or(mon)
                } else {
                    mon
                };
                let origin = monitor.position();
                let screen = monitor.size();
                let norm_xy = project_deepdive_point(
                    raw_pt,
                    pt_physical,
                    origin.x,
                    origin.y,
                    screen.width,
                    screen.height,
                );
                let normalized_ann = normalize_deepdive_annotation(
                    annotation,
                    &text,
                    norm_xy,
                    physical,
                    (origin.x, origin.y),
                    (screen.width, screen.height),
                    region.as_deref(),
                );
                let normalized_anns = normalize_deepdive_annotations(
                    annotations,
                    norm_xy,
                    physical,
                    (origin.x, origin.y),
                    (screen.width, screen.height),
                    region.as_deref(),
                );
                let pct_xy = [norm_xy[0] / 10.0, norm_xy[1] / 10.0];

                DEEPDIVE_OVERLAY_VISIBLE.store(true, Ordering::SeqCst);
                let need_bounds = overlay.outer_position().ok() != Some(*origin)
                    || overlay.outer_size().ok() != Some(*screen);
                if need_bounds {
                    let _ = overlay.set_position(*origin);
                    let _ = overlay.set_size(*screen);
                }
                enforce_overlay_clickthrough_noactivate(&overlay);
                if !DEEPDIVE_HIDDEN_FOR_CAPTURE.load(Ordering::SeqCst)
                    && !overlay.is_visible().unwrap_or(false)
                {
                    let _ = show_window_noactivate(&overlay);
                    enforce_overlay_clickthrough_noactivate(&overlay);
                }

                let resolved_orb_state = orb_state
                    .unwrap_or_else(|| if should_park || follow { "action".into() } else { "idle".into() });
                let clean_status_label = status_label
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let payload = serde_json::json!({
                    "id": id,
                    "text": text,
                    "heard_text": clean_heard_text,
                    "xy": pct_xy,
                    "x": norm_xy[0],
                    "y": norm_xy[1],
                    "orb": should_park || follow || pulse,
                    "orb_state": resolved_orb_state,
                    "status_label": clean_status_label,
                    "follow": follow,
                    "pulse": pulse,
                    "click_at_ms": click_at_ms,
                    "action_seq": action_seq,
                    "region": region,
                    "monitor": {
                        "x": origin.x,
                        "y": origin.y,
                        "width": screen.width,
                        "height": screen.height,
                        "scaleFactor": monitor.scale_factor(),
                    },
                    "annotation": normalized_ann,
                    "annotations": normalized_anns,
                });
                overlay
                    .emit("deepdive-overlay", payload)
                    .map_err(|e| e.to_string())?;
                let _ = overlay.emit(
                    "deepdive-ink",
                    serde_json::json!({
                        "text": text,
                        "xy": pct_xy,
                        "follow": follow,
                        "pulse": pulse,
                        "click_at_ms": click_at_ms,
                    }),
                );
                Ok(())
            })();
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "deepdive_surface dropped".to_string())?
}

#[tauri::command(rename_all = "snake_case")]
async fn deepdive_hide_for_capture(app: tauri::AppHandle, hidden: bool) -> Result<(), String> {
    DEEPDIVE_HIDDEN_FOR_CAPTURE.store(hidden, Ordering::SeqCst);
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    let dispatch = app.clone();
    dispatch
        .run_on_main_thread(move || {
            if hidden {
                if let Some(overlay) = app.get_webview_window("computer-overlay") {
                    let _ = overlay.hide();
                }
                if let Some(win) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) {
                    let _ = win.hide();
                }
            } else {
                if should_restore_skydive_orb(
                    DEEPDIVE_USER_VISIBLE.load(Ordering::SeqCst),
                    DEEPDIVE_ORB_PARKED.load(Ordering::SeqCst),
                    false,
                ) {
                    if let Some(win) = app.get_webview_window(SKYDIVE_WINDOW_LABEL) {
                        apply_window_capture_affinity(&win);
                        if DEEPDIVE_WAS_EXPANDED.load(Ordering::SeqCst) {
                            let _ = win.show();
                        } else {
                            let _ = show_window_noactivate(&win);
                        }
                    }
                }
                if DEEPDIVE_OVERLAY_VISIBLE.load(Ordering::SeqCst)
                    || OVERLAY_ACTIVE_GLOBAL.load(Ordering::SeqCst)
                {
                    if let Some(overlay) = app.get_webview_window("computer-overlay") {
                        enforce_overlay_clickthrough_noactivate(&overlay);
                        let _ = show_window_noactivate(&overlay);
                        enforce_overlay_clickthrough_noactivate(&overlay);
                    }
                }
            }
            let _ = tx.send(Ok(()));
        })
        .map_err(|e| e.to_string())?;
    rx.await
        .map_err(|_| "deepdive_hide_for_capture dropped".to_string())?
}

#[tauri::command]
async fn open_skydive_window(app: tauri::AppHandle) -> Result<(), String> {
    ensure_and_show_skydive_window(&app)
}

#[tauri::command]
async fn close_skydive_window(app: tauri::AppHandle) -> Result<(), String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let dispatch = app.clone();
    dispatch
        .run_on_main_thread(move || {
            clear_and_hide_skydive(&app);
            let _ = tx.send(());
        })
        .map_err(|e| e.to_string())?;
    let _ = rx.await;
    Ok(())
}

#[tauri::command]
async fn toggle_skydive_window(app: tauri::AppHandle) -> Result<bool, String> {
    let is_shown = DEEPDIVE_USER_VISIBLE.load(Ordering::SeqCst)
        || app
            .get_webview_window(SKYDIVE_WINDOW_LABEL)
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
    if is_shown {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let dispatch = app.clone();
        dispatch
            .run_on_main_thread(move || {
                clear_and_hide_skydive(&app);
                let _ = tx.send(());
            })
            .map_err(|e| e.to_string())?;
        let _ = rx.await;
        return Ok(false);
    }
    ensure_and_show_skydive_window(&app)?;
    Ok(true)
}

#[tauri::command]
async fn set_capture_visibility(app: tauri::AppHandle, visible: bool) -> Result<bool, String> {
    CAPTURE_VISIBLE_TO_OTHERS.store(visible, Ordering::SeqCst);
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let dispatch = app.clone();
    dispatch
        .run_on_main_thread(move || {
            for label in COMPANION_WINDOW_LABELS {
                if let Some(win) = app.get_webview_window(label) {
                    apply_window_capture_affinity(&win);
                }
            }
            let _ = tx.send(());
        })
        .map_err(|e| e.to_string())?;
    let _ = rx.await;
    Ok(visible)
}

#[tauri::command]
fn get_capture_visibility() -> bool {
    CAPTURE_VISIBLE_TO_OTHERS.load(Ordering::SeqCst)
}

#[tauri::command]
fn set_computer_overlay_visible(app: tauri::AppHandle, visible: bool) -> Result<bool, String> {
    OVERLAY_ACTIVE_GLOBAL.store(visible, Ordering::SeqCst);
    if let Some(overlay) = app.get_webview_window("computer-overlay") {
        if visible {
            enforce_overlay_clickthrough_noactivate(&overlay);
            let _ = show_window_noactivate(&overlay);
            enforce_overlay_clickthrough_noactivate(&overlay);
        } else {
            let _ = overlay.hide();
            enforce_overlay_clickthrough_noactivate(&overlay);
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
async fn open_screen_guide(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<RuntimeConnection>>,
    guide: serde_json::Value,
) -> Result<(), String> {
    {
        *lock_recover(&state.active_guide) = Some(guide.clone());
    }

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

    apply_window_capture_affinity(&hl);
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

    apply_window_capture_affinity(&hud);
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
    trigger_clean_app_exit(app);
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
            companion_surface,
            resize_pet_window,
            drag_pet_window,
            finish_pet_drag,
            set_pet_visible,
            is_pet_visible,
            open_skydive_window,
            deepdive_surface,
            deepdive_hide_for_capture,
            close_skydive_window,
            toggle_skydive_window,
            set_capture_visibility,
            get_capture_visibility,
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

            // 1b. Background Skydive-style Double-Escape emergency abort watcher while ANY run or computer session is active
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
                        if !should_monitor_double_escape(
                            OVERLAY_ACTIVE_GLOBAL.load(Ordering::Relaxed),
                            ANY_RUN_OR_COMPUTER_ACTIVE_GLOBAL.load(Ordering::Relaxed),
                        ) {
                            detector.reset();
                            was_down = false;
                            std::thread::sleep(std::time::Duration::from_millis(180));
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
                                ANY_RUN_OR_COMPUTER_ACTIVE_GLOBAL.store(false, Ordering::SeqCst);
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
                .focused(false)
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
                apply_window_capture_affinity(&pet);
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
                if let Ok(Some(mon)) = app.primary_monitor() {
                    let sz = mon.size();
                    let pos = mon.position();
                    let _ = overlay.set_position(PhysicalPosition::new(pos.x, pos.y));
                    let _ = overlay.set_size(PhysicalSize::new(sz.width, sz.height));
                }
                enforce_overlay_clickthrough_noactivate(&overlay);
            }

            // 2c. Pre-create hidden floating Skydive window in setup() so opening it NEVER deadlocks Windows WebView2 STA
            if let Ok(skydive_win) = WebviewWindowBuilder::new(
                handle,
                SKYDIVE_WINDOW_LABEL,
                WebviewUrl::App(SKYDIVE_WINDOW_URL.into()),
            )
            .title("DeepDive")
            .inner_size(SKYDIVE_COLLAPSED_W, SKYDIVE_COLLAPSED_H)
            .min_inner_size(64.0, 64.0)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(false)
            .resizable(true)
            .focused(false)
            .visible(false)
            .build()
            {
                apply_window_capture_affinity(&skydive_win);
                set_window_noactivate(&skydive_win, true);
                if let Some(mon) = resolve_overlay_monitor(handle, None) {
                    let sz = mon.size();
                    let sf = mon.scale_factor();
                    let (w, h) = compute_deepdive_surface_size(false, false, false, sz.width, sz.height, sf);
                    let _ = skydive_win.set_size(PhysicalSize::new(w, h));
                }
                position_skydive_window(handle, &skydive_win, false);
            }

            // Lightweight background active-run poller so global Dual-Esc works for ANY active run (even without computer overlay)
            {
                let status_conn = conn_state.clone();
                tauri::async_runtime::spawn(async move {
                    let client = reqwest::Client::builder()
                        .timeout(std::time::Duration::from_millis(800))
                        .build()
                        .unwrap_or_else(|_| reqwest::Client::new());
                    let mut active_endpoint_supported = true;
                    loop {
                        if status_conn.quitting.load(Ordering::SeqCst) {
                            break;
                        }
                        let url = if active_endpoint_supported {
                            format!("{}/api/computer/active-status", status_conn.base_url)
                        } else {
                            format!("{}/api/computer/overlay-state", status_conn.base_url)
                        };
                        if let Ok(resp) = client
                            .get(&url)
                            .header("Authorization", format!("Bearer {}", status_conn.token))
                            .send()
                            .await
                        {
                            if resp.status() == reqwest::StatusCode::NOT_FOUND && active_endpoint_supported {
                                active_endpoint_supported = false;
                                continue;
                            }
                            if resp.status().is_success() {
                                if let Ok(txt) = resp.text().await {
                                    if let Ok(body) = serde_json::from_str::<serde_json::Value>(&txt) {
                                        if let Some(any_active) = extract_any_active_flag(&body) {
                                            ANY_RUN_OR_COMPUTER_ACTIVE_GLOBAL.store(any_active, Ordering::SeqCst);
                                        }
                                    }
                                }
                            }
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
                    }
                });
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

            // 3. System Tray menu for quick reopen, Skydive, pet toggle, restart, and clean quit
            let show_item = MenuItem::with_id(handle, "show_studio", "Open Gemini Minis", true, None::<&str>)?;

            let toggle_pet_item = MenuItem::with_id(handle, "toggle_pet", "Toggle Desktop Pet", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(handle, "restart_studio", "Restart Studio", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(handle, "quit_studio", "Quit Gemini Minis", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                handle,
                &[&show_item, &toggle_pet_item, &restart_item, &quit_item],
            )?;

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
                            trigger_clean_app_exit(app_h.clone());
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
            if let WindowEvent::CloseRequested { api, .. } = event {
                let label = window.label();
                if label == "main" {
                    // Clicking X / Alt+F4 / Taskbar Close shuts down cleanly instead of silently hiding to tray.
                    api.prevent_close();
                    trigger_clean_app_exit(window.app_handle().clone());
                } else if COMPANION_WINDOW_LABELS.contains(&label) {
                    let state = window.state::<Arc<RuntimeConnection>>();
                    if !state.quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        if label == SKYDIVE_WINDOW_LABEL {
                            clear_and_hide_skydive(window.app_handle());
                        } else {
                            let _ = window.hide();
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
        assert!(should_show_overlay(&serde_json::json!({"skydive_live":true,"cursor_action":"click"})));
        assert!(!should_show_overlay(&serde_json::json!({
            "active": false,
            "phase": "listening",
            "glow_mode": "blue",
            "skydive_live": true
        })));
        assert!(should_show_overlay(&serde_json::json!({
            "active": false,
            "phase": "idle",
            "glow_mode": "none",
            "caption": { "text": "Salom!" }
        })));
        assert!(!should_show_overlay(&serde_json::json!({
            "active": false,
            "phase": "idle",
            "glow_mode": "none",
            "skydive_live": false
        })));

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
        assert_eq!(hidden["paused_by_user_takeover"], false);
        assert_eq!(enriched["glow_mode"], "none");
        assert_eq!(enriched["paused_by_user_takeover"], false);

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

    #[test]
    fn dual_esc_monitors_any_active_run_or_computer_session() {
        assert!(!should_monitor_double_escape(false, false));
        assert!(should_monitor_double_escape(true, false));
        assert!(should_monitor_double_escape(false, true));
        assert!(should_monitor_double_escape(true, true));

        assert_eq!(
            extract_any_active_flag(&serde_json::json!({ "any_active_run": true })),
            Some(true)
        );
        assert_eq!(
            extract_any_active_flag(&serde_json::json!({ "any_active_run": false, "active": false, "skydive_live": false })),
            Some(false)
        );
        assert_eq!(
            extract_any_active_flag(&serde_json::json!({ "state": { "active": false, "skydive_live": true } })),
            Some(true)
        );
        assert_eq!(
            extract_any_active_flag(&serde_json::json!({ "active_runs": 2 })),
            Some(true)
        );
        assert_eq!(
            extract_any_active_flag(&serde_json::json!({ "active_runs": 0 })),
            Some(false)
        );
    }

    #[test]
    fn skydive_standalone_window_config_and_placement_work() {
        assert_eq!(SKYDIVE_WINDOW_LABEL, "skydive");
        assert_eq!(SKYDIVE_WINDOW_URL, "index.html?window=skydive");

        // 1920x1080 @ 1.0x -> centered horizontally at (928, 16)
        assert_eq!(
            compute_skydive_window_position(0, 0, 1920, 1080, 1.0, SKYDIVE_WINDOW_W, SKYDIVE_WINDOW_H),
            (928, 16)
        );

        // 2560x1440 @ 1.25x -> 80x80 physical, 20px top margin
        assert_eq!(
            compute_skydive_window_position(0, 0, 2560, 1440, 1.25, SKYDIVE_WINDOW_W, SKYDIVE_WINDOW_H),
            (1240, 20)
        );

        // Negative secondary monitor origin (-1920, 0)
        assert_eq!(
            compute_skydive_window_position(-1920, 0, 1920, 1080, 1.0, SKYDIVE_WINDOW_W, SKYDIVE_WINDOW_H),
            (-992, 16)
        );

        let caps_txt = include_str!("../capabilities/default.json");
        let caps: serde_json::Value = serde_json::from_str(caps_txt).expect("valid capabilities json");
        let windows = caps["windows"].as_array().expect("windows array");
        assert!(windows.iter().any(|w| w.as_str() == Some("skydive")));
    }

    #[test]
    fn deepdive_visibility_sizing_and_multimonitor_projection_work() {
        // Visibility + MarkVisibility: never restore orb after user Close or during capture hide.
        assert!(should_restore_skydive_orb(true, false, false));
        assert!(!should_restore_skydive_orb(false, false, false));
        assert!(!should_restore_skydive_orb(true, true, false));
        assert!(!should_restore_skydive_orb(true, false, true));

        // Sizing: collapsed 124x90 (fits 52px orb + status pill beneath); expanded compact pill 440x88 (192 approval, 252 calibration).
        assert_eq!(compute_deepdive_surface_size(false, false, false, 1920, 1080, 1.0), (124, 90));
        assert_eq!(compute_deepdive_surface_size(false, false, false, 2560, 1440, 1.25), (155, 113));
        assert_eq!(compute_deepdive_surface_size(true, false, false, 1920, 1080, 1.0), (440, 88));
        assert_eq!(compute_deepdive_surface_size(true, true, false, 1920, 1080, 1.0), (440, 192));
        assert_eq!(compute_deepdive_surface_size(true, false, true, 1920, 1080, 1.0), (440, 252));
        assert_eq!(compute_deepdive_surface_size(true, true, true, 1920, 1080, 1.0), (440, 252));
        assert_eq!(compute_deepdive_surface_size(true, false, false, 360, 800, 1.0), (328, 88));
        assert_eq!(compute_deepdive_surface_size(true, false, false, 2560, 1440, 1.25), (550, 110));

        // AI-only orb point resolution: never falls back to OS cursor.
        assert_eq!(resolve_deepdive_point(None, None, true), ([500.0, 56.0], false));
        assert_eq!(
            resolve_deepdive_point(Some([320.0, 640.0]), None, false),
            ([320.0, 640.0], false)
        );
        assert_eq!(
            resolve_deepdive_point(None, Some([2400.0, 500.0]), true),
            ([2400.0, 500.0], true)
        );

        // Multi-monitor & DPI projection: both physical px and 0..1000 normalized.
        assert_eq!(
            project_deepdive_point([-960.0, 540.0], true, -1920, 0, 1920, 1080),
            [500.0, 500.0]
        );
        assert_eq!(
            project_deepdive_point([250.0, 750.0], false, -1920, 0, 1920, 1080),
            [250.0, 750.0]
        );
        assert_eq!(
            project_deepdive_point([1400.0, -50.0], false, 0, 0, 1920, 1080),
            [1000.0, 0.0]
        );

        let ann = normalize_deepdive_annotation(
            Some(serde_json::json!({ "kind": "box", "x": 1920.0, "y": 540.0, "w": 384.0, "h": 216.0 })),
            "Save",
            [500.0, 500.0],
            true,
            (1920, 0),
            (1920, 1080),
            Some("middle"),
        )
        .expect("annotation");
        assert_eq!(ann["x"], 0.0);
        assert_eq!(ann["y"], 500.0);
        assert_eq!(ann["w"], 200.0);
        assert_eq!(ann["h"], 200.0);
        assert_eq!(ann["text"], "Save");
        assert_eq!(ann["region"], "middle");
        assert_eq!(ann["physical"], false);

        let ann_rt = normalize_deepdive_annotation(
            Some(serde_json::json!({
                "kind": "label",
                "text": "Mana shu tugma",
                "anchor": [2400.0, 270.0],
                "rect": [2304.0, 216.0, 192.0, 108.0],
                "physical": true,
            })),
            "",
            [500.0, 500.0],
            true,
            (1920, 0),
            (1920, 1080),
            None,
        )
        .expect("runtime annotation");
        assert_eq!(ann_rt["x"], 250.0);
        assert_eq!(ann_rt["y"], 250.0);
        assert_eq!(ann_rt["w"], 100.0);
        assert_eq!(ann_rt["h"], 100.0);
        assert_eq!(ann_rt["anchor"], serde_json::json!([250.0, 250.0]));
        assert_eq!(ann_rt["rect"], serde_json::json!([200.0, 200.0, 100.0, 100.0]));
        assert_eq!(ann_rt["physical"], false);

        // Normalized ai_cursor (physical=false) paired with physical=true annotation still projects annotation accurately.
        let ann_mixed = normalize_deepdive_annotation(
            Some(serde_json::json!({
                "kind": "label",
                "text": "Play",
                "anchor": [2400.0, 270.0],
                "physical": true,
            })),
            "",
            [250.0, 250.0],
            false,
            (1920, 0),
            (1920, 1080),
            None,
        )
        .expect("mixed annotation");
        assert_eq!(ann_mixed["x"], 250.0);
        assert_eq!(ann_mixed["y"], 250.0);
        assert_eq!(ann_mixed["physical"], false);

        let answer = normalize_deepdive_annotation(
            None,
            "Tayyor o‘zgartirildi",
            [500.0, 118.0],
            false,
            (0, 0),
            (1920, 1080),
            Some("top"),
        )
        .expect("answer annotation");
        assert_eq!(answer["kind"], "answer");
        assert_eq!(answer["region"], "top");
        assert_eq!(answer["text"], "Tayyor o‘zgartirildi");

        let multi = normalize_deepdive_annotations(
            Some(vec![
                serde_json::json!({
                    "kind": "arrow",
                    "x": 2880.0,
                    "y": 810.0,
                    "x2": 2400.0,
                    "y2": 270.0,
                    "color": "#38BDF8",
                    "physical": true,
                    "text": "Shu yerga"
                }),
                serde_json::json!({
                    "kind": "line",
                    "x": 600.0,
                    "y": 400.0,
                    "w": -200.0,
                    "h": -120.0,
                    "color": "bad<script>"
                }),
                serde_json::json!({
                    "kind": "circle",
                    "x": 500.0,
                    "y": 300.0,
                    "w": 120.0,
                    "h": 120.0
                }),
            ]),
            [500.0, 500.0],
            false,
            (1920, 0),
            (1920, 1080),
            None,
        );
        assert_eq!(multi.len(), 3);
        assert_eq!(multi[0]["kind"], "arrow");
        assert_eq!(multi[0]["x"], 500.0);
        assert_eq!(multi[0]["y"], 750.0);
        assert_eq!(multi[0]["x2"], 250.0);
        assert_eq!(multi[0]["y2"], 250.0);
        assert_eq!(multi[0]["color"], "#38BDF8");
        assert_eq!(multi[1]["w"], -200.0);
        assert_eq!(multi[1]["h"], -120.0);
        assert!(multi[1].get("color").is_none());
        assert_eq!(multi[2]["kind"], "circle");
    }

    #[test]
    fn clean_exit_guard_runs_once_and_companion_labels_include_skydive() {
        let quitting = AtomicBool::new(false);
        assert!(should_start_clean_exit(&quitting));
        assert!(!should_start_clean_exit(&quitting));
        assert!(quitting.load(Ordering::SeqCst));
        assert!(COMPANION_WINDOW_LABELS.contains(&SKYDIVE_WINDOW_LABEL));
        assert!(COMPANION_WINDOW_LABELS.contains(&"computer-overlay"));
        assert!(COMPANION_WINDOW_LABELS.contains(&"pet"));
    }

    #[test]
    fn capture_visibility_defaults_true_and_maps_win32_affinity_flags() {
        assert!(CAPTURE_VISIBLE_TO_OTHERS.load(Ordering::SeqCst));
        assert_eq!(capture_affinity_flag(true), 0x00);
        assert_eq!(capture_affinity_flag(false), 0x11);
    }
}
