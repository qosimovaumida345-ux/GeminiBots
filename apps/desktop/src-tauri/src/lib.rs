use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::ShellExt;

struct RuntimeConnection {
    base_url: String,
    token: String,
    child: Mutex<Option<CommandChild>>,
    quitting: AtomicBool,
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
    if let Some(overlay) = app.get_webview_window("computer-overlay") {
        let _ = overlay.set_ignore_cursor_events(true);
        if visible {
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
fn quit_app(app: tauri::AppHandle, state: tauri::State<'_, Arc<RuntimeConnection>>) {
    state.quitting.store(true, Ordering::SeqCst);
    if let Some(child) = state.child.lock().unwrap().take() {
        let _ = child.kill();
    }
    app.exit(0);
}

#[tauri::command]
fn restart_app(app: tauri::AppHandle, state: tauri::State<'_, Arc<RuntimeConnection>>) {
    state.quitting.store(true, Ordering::SeqCst);
    if let Some(child) = state.child.lock().unwrap().take() {
        let _ = child.kill();
    }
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
    let conn_state = Arc::new(RuntimeConnection {
        base_url: base_url.clone(),
        token: token.clone(),
        child: Mutex::new(None),
        quitting: AtomicBool::new(false),
    });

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
            quit_app,
            restart_app,
        ])
        .setup(move |app| {
            let handle = app.handle();

            // 1. Spawn the bundled Rust runtime sidecar
            if let Ok(sidecar) = app.shell().sidecar("gemini-bots-runtime") {
                let data_dir = app
                    .path()
                    .app_local_data_dir()
                    .unwrap_or_else(|_| std::env::temp_dir().join("GeminiBots"));
                let _ = std::fs::create_dir_all(&data_dir);
                if let Ok((_rx, child)) = sidecar
                    .env("GEMINI_BOTS_RUNTIME_PORT", port.to_string())
                    .env("GEMINI_BOTS_RUNTIME_TOKEN", &token)
                    .env("GEMINI_BOTS_DATA_DIR", data_dir.to_string_lossy().to_string())
                    .spawn()
                {
                    *conn_state.child.lock().unwrap() = Some(child);
                }
            }

            // 2. Create floating transparent frameless always-on-top Desktop Pet Companion window
            let pet_w = 260.0f64;
            let pet_h = 240.0f64;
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
                let _ = overlay.set_ignore_cursor_events(true);
            }

            // Poll runtime computer state to drive the click-through Blue-only screen edge glow + multi-monitor Bot Cursor
            {
                let poll_app = handle.clone();
                let poll_conn = conn_state.clone();
                tauri::async_runtime::spawn(async move {
                    let client = reqwest::Client::builder()
                        .timeout(std::time::Duration::from_millis(900))
                        .build()
                        .unwrap_or_else(|_| reqwest::Client::new());
                    let mut was_visible = false;
                    let mut last_monitor_bounds: Option<(i32, i32, u32, u32)> = None;
                    loop {
                        let sleep_ms = if was_visible { 95 } else { 160 };
                        tokio::time::sleep(std::time::Duration::from_millis(sleep_ms)).await;
                        if poll_conn.quitting.load(Ordering::SeqCst) {
                            break;
                        }
                        let url = format!("{}/api/computer/state", poll_conn.base_url);
                        let resp = client
                            .get(&url)
                            .header("Authorization", format!("Bearer {}", poll_conn.token))
                            .send()
                            .await;
                        if let Ok(r) = resp {
                            if r.status().is_success() {
                                if let Ok(txt) = r.text().await {
                                    if let Ok(body) = serde_json::from_str::<serde_json::Value>(&txt) {
                                        if let Some(st) = body.get("state") {
                                            let glow_mode = st.get("glow_mode").and_then(|v| v.as_str()).unwrap_or("none");
                                            let phase = st.get("phase").and_then(|v| v.as_str()).unwrap_or("idle");
                                            let active = st.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
                                            let is_terminal_phase = matches!(phase, "idle" | "done" | "error");
                                            let should_show = glow_mode == "blue"
                                                && !is_terminal_phase
                                                && (active || matches!(phase, "planning" | "executing" | "verifying"));
                                            if let Some(overlay) = poll_app.get_webview_window("computer-overlay") {
                                                let mut payload = st.clone();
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

                                                    if let Some(mon) = target_mon {
                                                        let sz = mon.size();
                                                        let pos = mon.position();
                                                        let scale = mon.scale_factor();
                                                        let bounds = (pos.x, pos.y, sz.width, sz.height);
                                                        if !was_visible || last_monitor_bounds != Some(bounds) {
                                                            let _ = overlay.set_position(PhysicalPosition::new(pos.x, pos.y));
                                                            let _ = overlay.set_size(PhysicalSize::new(sz.width, sz.height));
                                                            last_monitor_bounds = Some(bounds);
                                                        }
                                                        if let Some(obj) = payload.as_object_mut() {
                                                            obj.insert("glow_mode".into(), serde_json::json!("blue"));
                                                            obj.insert("mon_x".into(), serde_json::json!(pos.x));
                                                            obj.insert("mon_y".into(), serde_json::json!(pos.y));
                                                            obj.insert("mon_width".into(), serde_json::json!(sz.width));
                                                            obj.insert("mon_height".into(), serde_json::json!(sz.height));
                                                            obj.insert("mon_scale".into(), serde_json::json!(scale));
                                                            if let (Some(cx), Some(cy)) = (sx, sy) {
                                                                obj.insert("relative_cursor_x".into(), serde_json::json!(cx - pos.x as i64));
                                                                obj.insert("relative_cursor_y".into(), serde_json::json!(cy - pos.y as i64));
                                                            }
                                                        }
                                                    }

                                                    if !was_visible {
                                                        let _ = overlay.show();
                                                        let _ = overlay.set_ignore_cursor_events(true);
                                                        was_visible = true;
                                                    }
                                                    let _ = overlay.emit("computer-overlay-state", payload.clone());
                                                    let _ = overlay.emit("computer-overlay-update", payload);
                                                } else if was_visible {
                                                    if let Some(obj) = payload.as_object_mut() {
                                                        obj.insert("active".into(), serde_json::json!(false));
                                                        obj.insert("glow_mode".into(), serde_json::json!("none"));
                                                    }
                                                    let _ = overlay.emit("computer-overlay-state", payload.clone());
                                                    let _ = overlay.emit("computer-overlay-update", payload);
                                                    let _ = overlay.hide();
                                                    let _ = overlay.set_ignore_cursor_events(true);
                                                    was_visible = false;
                                                    last_monitor_bounds = None;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                });
            }

            // 3. System Tray so closing the Studio keeps the Pet companion running cleanly on desktop
            let show_item = MenuItem::with_id(handle, "show_studio", "Open Gemini Bots Studio", true, None::<&str>)?;
            let toggle_pet_item = MenuItem::with_id(handle, "toggle_pet", "Toggle Desktop Pet", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(handle, "restart_studio", "Restart Studio", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(handle, "quit_studio", "Quit Gemini Bots", true, None::<&str>)?;
            let tray_menu = Menu::with_items(handle, &[&show_item, &toggle_pet_item, &restart_item, &quit_item])?;

            if let Some(icon) = app.default_window_icon().cloned() {
                let state_for_menu = conn_state.clone();
                let state_for_tray = conn_state.clone();
                let _ = TrayIconBuilder::new()
                    .icon(icon)
                    .tooltip("Gemini Bots Studio")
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
                            if let Some(child) = state_for_menu.child.lock().unwrap().take() {
                                let _ = child.kill();
                            }
                            app_h.restart();
                        }
                        "quit_studio" => {
                            state_for_menu.quitting.store(true, Ordering::SeqCst);
                            if let Some(child) = state_for_menu.child.lock().unwrap().take() {
                                let _ = child.kill();
                            }
                            app_h.exit(0);
                        }
                        _ => {}
                    })
                    .build(app);
            }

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
        .expect("Failed to launch Gemini Bots Studio window");

    let exit_state = app.state::<Arc<RuntimeConnection>>().inner().clone();
    app.run(move |_app_handle, event| {
        match event {
            RunEvent::ExitRequested { code: Some(_), .. } | RunEvent::Exit => {
                exit_state.quitting.store(true, Ordering::SeqCst);
                if let Some(child) = exit_state.child.lock().unwrap().take() {
                    let _ = child.kill();
                }
            }
            RunEvent::ExitRequested { code: None, .. } => {
                if exit_state.quitting.load(Ordering::SeqCst) {
                    if let Some(child) = exit_state.child.lock().unwrap().take() {
                        let _ = child.kill();
                    }
                }
            }
            _ => {}
        }
    });
}
