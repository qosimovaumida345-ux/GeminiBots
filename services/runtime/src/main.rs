use gemini_bots_runtime::db::Database;
use gemini_bots_runtime::engine::RunManager;
use gemini_bots_runtime::google_auth::GoogleAuthManager;
use gemini_bots_runtime::server::{build_router, spawn_background_scheduler, AppState};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn main() -> anyhow::Result<()> {
    let runtime = tokio::runtime::Runtime::new()?;
    let result = runtime.block_on(serve_runtime());
    // A stale blocking worker must not outlive the shell's graceful exit budget.
    runtime.shutdown_timeout(std::time::Duration::from_millis(250));
    result
}

async fn serve_runtime() -> anyhow::Result<()> {
    use std::future::IntoFuture;
    use std::time::Duration;
    gemini_bots_runtime::computer_use::ensure_dpi_aware();
    tracing_subscriber::fmt()
        .with_env_filter(
            std::env::var("RUST_LOG").unwrap_or_else(|_| "gemini_bots_runtime=info".into()),
        )
        .init();

    let port: u16 = std::env::var("GEMINI_BOTS_RUNTIME_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(43111);

    let data_dir = std::env::var("GEMINI_BOTS_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::var("LOCALAPPDATA")
                .map(|l| PathBuf::from(l).join("GeminiBots"))
                .unwrap_or_else(|_| PathBuf::from(".gemini-bots-data"))
        });
    std::fs::create_dir_all(&data_dir)?;

    let db_path = data_dir.join("studio.db");
    let db = Arc::new(Database::open_with_migrations(&db_path)?);
    let runtime_dir = std::env::var("GEMINI_BOTS_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")));
    let global_skills_dir = data_dir.join("skills");
    std::fs::create_dir_all(&global_skills_dir)?;

    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        runtime_dir.clone(),
        global_skills_dir.clone(),
    ));
    if let Err(e) = gemini_bots_runtime::chrome_ext::extract_extension_to_dir(
        &data_dir,
        port,
        &runs.chrome_bridge.extension_token,
    ) {
        tracing::warn!("Failed to extract Chrome Inspector extension on startup: {e}");
    }
    let recovered = runs.reconcile_interrupted_runs().unwrap_or_default();
    if !recovered.is_empty() {
        tracing::info!(
            "Crash recovery reconciled {} in-flight tool calls",
            recovered.len()
        );
    }

    let auth_token = std::env::var("GEMINI_BOTS_RUNTIME_TOKEN")
        .ok()
        .filter(|s| !s.trim().is_empty());

    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token,
        runtime_dir,
        global_skills_dir,
        scope_nonce: Arc::new(Mutex::new(uuid::Uuid::new_v4().to_string())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };

    {
        let mcp_runs = runs.clone();
        let mcp_db = db.clone();
        tokio::spawn(async move {
            mcp_runs.mcp.connect_all_enabled(&mcp_db).await;
        });
    }

    let shutdown_notify = state.runs.shutdown_notify.clone();
    spawn_parent_pid_watchdog(shutdown_notify.clone());

    spawn_background_scheduler(state.clone());
    gemini_bots_runtime::cloud_sync::spawn_cloud_sync_loop(db.clone(), runs.clone());
    gemini_bots_runtime::device_mesh_sync::spawn_device_mesh_and_phone_watcher_on_port(
        db.clone(),
        runs.clone(),
        runs.phone_bridge.clone(),
        port,
    );
    let app = build_router(state.clone());
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    tracing::info!("Gemini Bots Runtime listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let sig_notify = shutdown_notify.clone();
    let (draining, drain_started) = tokio::sync::oneshot::channel();
    let server = axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = sig_notify.notified() => {
                    tracing::info!("Runtime graceful shutdown signaled via API or parent watchdog");
                }
                _ = tokio::signal::ctrl_c() => {
                    tracing::info!("Runtime Ctrl+C received; initiating graceful shutdown");
                    sig_notify.notify_waiters();
                }
            }
            let _ = draining.send(());
        })
        .into_future();
    tokio::pin!(server);
    tokio::select! {
        result = &mut server => result?,
        _ = drain_started => {
            // Notify::notify_waiters can land between SSE yields. Allow the shutdown
            // response to flush, then stop waiting on an idle event subscriber.
            match tokio::time::timeout(Duration::from_millis(400), &mut server).await {
                Ok(result) => result?,
                Err(_) => tracing::warn!("Runtime stream drain deadline reached"),
            }
        }
    }

    if tokio::time::timeout(Duration::from_millis(550), async {
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(800),
            state.runs.desktop.close_session(),
        )
        .await;
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(800),
            state.runs.browser_cdp.close_session(),
        )
        .await;
        let _ =
            tokio::time::timeout(Duration::from_millis(300), state.runs.mcp.disconnect_all()).await;
        {
            let mut p = state.preview.lock().await;
            p.stop_all();
        }
        if let Ok(conn) = state.db.conn.lock() {
            let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        }
    })
    .await
    .is_err()
    {
        tracing::warn!("Runtime final cleanup deadline reached");
    }
    Ok(())
}

fn spawn_parent_pid_watchdog(shutdown_notify: Arc<tokio::sync::Notify>) {
    let Ok(ppid_str) = std::env::var("GEMINI_BOTS_PARENT_PID") else {
        return;
    };
    let Ok(ppid) = ppid_str.trim().parse::<u32>() else {
        return;
    };
    if ppid == 0 {
        return;
    }

    #[cfg(windows)]
    std::thread::spawn(move || {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, WaitForSingleObject,
        };
        const SYNCHRONIZE_AND_QUERY: u32 = 0x0010_0000 | 0x1000;
        const WAIT_INFINITE: u32 = 0xFFFF_FFFF;
        const STILL_ACTIVE_CODE: u32 = 259;

        unsafe {
            let handle = OpenProcess(SYNCHRONIZE_AND_QUERY, 0, ppid);
            if handle == std::ptr::null_mut() || handle == 0 as _ {
                tracing::warn!(
                    "Parent PID {ppid} no longer accessible; shutting down runtime sidecar"
                );
                shutdown_notify.notify_waiters();
                return;
            }
            let mut exit_code: u32 = 0;
            if GetExitCodeProcess(handle, &mut exit_code) != 0 && exit_code != STILL_ACTIVE_CODE {
                let _ = CloseHandle(handle);
                tracing::warn!(
                    "Parent PID {ppid} already exited ({exit_code}); shutting down runtime sidecar"
                );
                shutdown_notify.notify_waiters();
                return;
            }
            let _ = WaitForSingleObject(handle, WAIT_INFINITE);
            let _ = CloseHandle(handle);
            tracing::warn!("Parent PID {ppid} exited; shutting down runtime sidecar");
            shutdown_notify.notify_waiters();
        }
    });

    #[cfg(not(windows))]
    std::thread::spawn(move || {
        let _ = (ppid, shutdown_notify);
    });
}
