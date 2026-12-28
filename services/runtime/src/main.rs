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
    let data_dir = std::env::var("GEMINI_BOTS_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            std::env::var("LOCALAPPDATA")
                .map(|l| PathBuf::from(l).join("GeminiBots"))
                .unwrap_or_else(|_| PathBuf::from(".gemini-bots-data"))
        });
    std::fs::create_dir_all(&data_dir)?;
    init_logging(&data_dir);

    let port: u16 = std::env::var("GEMINI_BOTS_RUNTIME_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(43111);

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

fn redact_log_line(raw: &str) -> String {
    static SECRET_PATTERNS: std::sync::LazyLock<Vec<regex::Regex>> =
        std::sync::LazyLock::new(|| {
            vec![
                regex::Regex::new(r"(?i)(bearer\s+)[A-Za-z0-9._\-+/=]{8,}").unwrap(),
                regex::Regex::new(r"\b(sk|gsk|ghp|gho|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_\-]{12,}\b")
                    .unwrap(),
                regex::Regex::new(
                    r#"(?i)("(?:api_key|token|secret|password|authorization|x-studio-proof|access_token|refresh_token|extension_token)"\s*:\s*")[^"]+""#,
                )
                .unwrap(),
            ]
        });
    let mut out = raw.to_string();
    for (idx, re) in SECRET_PATTERNS.iter().enumerate() {
        out = match idx {
            0 => re.replace_all(&out, "${1}[REDACTED]").into_owned(),
            1 => re.replace_all(&out, "[REDACTED]").into_owned(),
            _ => re.replace_all(&out, r#"${1}[REDACTED]""#).into_owned(),
        };
    }
    out
}

#[derive(Clone)]
struct NonBlockingRollingWriter {
    tx: std::sync::mpsc::SyncSender<String>,
}

impl NonBlockingRollingWriter {
    fn spawn(log_dir: PathBuf, file_name: &str, max_bytes: u64) -> Self {
        let _ = std::fs::create_dir_all(&log_dir);
        let active_path = log_dir.join(file_name);
        let rotated_path = log_dir.join(format!("{file_name}.1"));
        let (tx, rx) = std::sync::mpsc::sync_channel::<String>(2048);
        std::thread::Builder::new()
            .name("runtime-jsonl-log".into())
            .spawn(move || {
                use std::io::Write;
                let open_file = |p: &PathBuf| {
                    std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(p)
                        .ok()
                };
                let mut cur_size = std::fs::metadata(&active_path)
                    .map(|m| m.len())
                    .unwrap_or(0);
                let mut file = open_file(&active_path);
                while let Ok(line) = rx.recv() {
                    let clean = redact_log_line(&line);
                    let bytes = clean.as_bytes();
                    if cur_size.saturating_add(bytes.len() as u64) > max_bytes {
                        drop(file.take());
                        let _ = std::fs::remove_file(&rotated_path);
                        let _ = std::fs::rename(&active_path, &rotated_path);
                        cur_size = 0;
                        file = open_file(&active_path);
                    }
                    if let Some(ref mut f) = file {
                        if f.write_all(bytes).is_ok() {
                            cur_size = cur_size.saturating_add(bytes.len() as u64);
                        }
                    }
                }
            })
            .ok();
        Self { tx }
    }
}

struct ChannelLogWriter {
    tx: std::sync::mpsc::SyncSender<String>,
    buf: Vec<u8>,
}

impl std::io::Write for ChannelLogWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(buf);
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let chunk: Vec<u8> = self.buf.drain(..=pos).collect();
            let s = String::from_utf8_lossy(&chunk).into_owned();
            let _ = self.tx.try_send(s);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if !self.buf.is_empty() {
            let mut s = String::from_utf8_lossy(&self.buf).into_owned();
            self.buf.clear();
            if !s.ends_with('\n') {
                s.push('\n');
            }
            let _ = self.tx.try_send(s);
        }
        Ok(())
    }
}

impl Drop for ChannelLogWriter {
    fn drop(&mut self) {
        use std::io::Write;
        let _ = self.flush();
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for NonBlockingRollingWriter {
    type Writer = ChannelLogWriter;

    fn make_writer(&'a self) -> Self::Writer {
        ChannelLogWriter {
            tx: self.tx.clone(),
            buf: Vec::with_capacity(256),
        }
    }
}

fn init_logging(data_dir: &std::path::Path) {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("gemini_bots_runtime=info"));
    let json_writer = NonBlockingRollingWriter::spawn(
        data_dir.join("logs"),
        "runtime.jsonl",
        5 * 1024 * 1024,
    );
    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer())
        .with(
            tracing_subscriber::fmt::layer()
                .json()
                .with_writer(json_writer),
        )
        .try_init();
}
