use gemini_bots_runtime::db::Database;
use gemini_bots_runtime::engine::RunManager;
use gemini_bots_runtime::google_auth::GoogleAuthManager;
use gemini_bots_runtime::server::{
    build_router, spawn_background_scheduler, AppState, PreviewManager,
};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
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
    let recovered = runs.reconcile_interrupted_runs().unwrap_or_default();
    if !recovered.is_empty() {
        tracing::info!("Crash recovery reconciled {} in-flight tool calls", recovered.len());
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
        preview: Arc::new(tokio::sync::Mutex::new(PreviewManager::default())),
    };

    {
        let mcp_runs = runs.clone();
        let mcp_db = db.clone();
        tokio::spawn(async move {
            mcp_runs.mcp.connect_all_enabled(&mcp_db).await;
        });
    }

    spawn_background_scheduler(state.clone());
    let app = build_router(state);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    tracing::info!("Gemini Bots Runtime listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}
