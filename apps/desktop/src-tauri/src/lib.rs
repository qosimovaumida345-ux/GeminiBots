use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use tauri::{Manager, RunEvent};
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_shell::ShellExt;

struct RuntimeConnection {
    base_url: String,
    token: String,
    child: Mutex<Option<CommandChild>>,
}

#[tauri::command]
fn get_runtime_connection(state: tauri::State<'_, Arc<RuntimeConnection>>) -> serde_json::Value {
    serde_json::json!({
        "baseUrl": state.base_url,
        "token": state.token,
        "mode": "tauri_sidecar"
    })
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
    });

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(conn_state.clone())
        .invoke_handler(tauri::generate_handler![get_runtime_connection])
        .setup(move |app| {
            // Spawn the bundled Rust runtime sidecar in release/packaged mode (or fall back in dev if started separately)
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
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Gemini Bots oynasini ishga tushirishda xato");

    let exit_state = app.state::<Arc<RuntimeConnection>>().inner().clone();
    app.run(move |_app_handle, event| {
        if let RunEvent::ExitRequested { .. } | RunEvent::Exit = event {
            if let Some(child) = exit_state.child.lock().unwrap().take() {
                let _ = child.kill();
            }
        }
    });
}
