use crate::approvals::resolve_approval;
use crate::browser::{run_isolated_browser_session, BrowserRunRequest};
use crate::computer_use::{capture_desktop_screen, discover_installed_apps, get_visible_windows, read_windows_clipboard_text};
use crate::context::{compact_conversation, compute_context_breakdown, CompactableTurn};
use crate::db::Database;
use crate::engine::{
    build_attachments_meta, normalize_memory_scope, record_pre_edit_snapshot, save_learn_rule_with_title,
    AttachmentInput, RunManager, StartRunRequest,
};
use crate::extensions::{
    delete_skill_file, ensure_starter_skills, install_or_upgrade_plugin, install_skill_markdown,
    list_connector_presets, list_plugins, load_skill_detail, scan_skills, McpClient, PluginManifest,
};
use crate::free_apis::{call_public_api, search_free_apis};
use crate::google_auth::{
    ensure_cloud_access_token, force_refresh_cloud_access_token, has_cloud_or_google_auth,
    GoogleAuthManager, StartLoopbackOptions,
};
use crate::models::{BotProfile, ExecutionMode, PermissionProfile, RunEvent};
use crate::orchestrator::{
    create_bot_profile, create_bot_squad, rename_bot_profile, save_bot_avatar, update_bot_profile,
};
use crate::providers::{
    chat_completion_stream, cloud_base_url, explain_images_with_vision_model,
    extract_cloud_error_message, list_cached_models, list_providers, load_provider_key,
    refresh_provider_models, save_provider_key, test_provider_connection, upsert_custom_provider,
    ChatMessagePayload,
};
use crate::scheduler::{
    claim_due_local_schedules, create_local_schedule, finish_schedule_run, list_local_schedules,
};
use crate::search::search_and_verify;
use crate::security::{
    dunce_canonicalize, redact_sensitive_text, resolve_within_workspace, sha256_bytes, DpapiSecretStore,
};
use crate::tools::{
    apply_patch, build_folder_tree, check_secret_write_payload, delete_workspace_file,
    detect_workspace_tasks, prepare_line_range_edit, prepare_patch, read_workspace_file_full,
    revert_patch_preserving_user_edits, run_terminal_command, TerminalRunSpec,
};
use crate::voice::{list_voice_catalog, synthesize_speech, transcribe_audio};
use axum::{
    extract::{Path as AxPath, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use chrono::Utc;
use futures::stream::Stream;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::{oneshot, watch};
use tower_http::cors::{Any, CorsLayer};

#[derive(Debug, Clone, Serialize)]
pub struct PreviewSessionInfo {
    pub id: String,
    pub workspace_root: String,
    pub command: String,
    pub url: String,
    pub port: u16,
    pub status: String,
    pub logs: Vec<String>,
    pub started_at: String,
}

struct ActivePreviewProcess {
    info: PreviewSessionInfo,
    logs: Arc<StdMutex<Vec<String>>>,
    detected_url: Arc<StdMutex<Option<String>>>,
    child: Option<tokio::process::Child>,
    static_shutdown: Option<oneshot::Sender<()>>,
    #[cfg(windows)]
    _job: Option<crate::tools::JobGuard>,
}

impl Drop for ActivePreviewProcess {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.start_kill();
        }
        if let Some(tx) = self.static_shutdown.take() {
            let _ = tx.send(());
        }
    }
}

#[derive(Default)]
pub struct PreviewManager {
    sessions: HashMap<String, ActivePreviewProcess>,
}

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Database>,
    pub runs: Arc<RunManager>,
    pub google_auth: Arc<GoogleAuthManager>,
    pub auth_token: Option<String>,
    pub runtime_dir: PathBuf,
    pub global_skills_dir: PathBuf,
    pub scope_nonce: Arc<std::sync::Mutex<String>>,
    pub preview: Arc<tokio::sync::Mutex<PreviewManager>>,
}

fn check_auth(state: &AppState, headers: &HeaderMap) -> Result<(), (StatusCode, Json<Value>)> {
    let Some(expected) = &state.auth_token else {
        return Ok(());
    };
    let provided = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    if provided != expected {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized request (runtime token mismatch)" })),
        ));
    }
    Ok(())
}

fn err_resp(err: anyhow::Error) -> (StatusCode, Json<Value>) {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": err.to_string() })))
}

pub fn spawn_cloud_warmup() {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let base = cloud_base_url();
        handle.spawn(async move {
            if let Ok(client) = reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(15))
                .timeout(std::time::Duration::from_secs(45))
                .build()
            {
                let _ = client.get(format!("{base}/healthz")).send().await;
            }
        });
    }
}

pub fn build_router(state: AppState) -> Router {
    spawn_cloud_warmup();

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/api/recovery", get(get_recovery))
        .route("/api/settings", get(get_settings).put(put_setting))
        .route("/api/diagnostics/export", get(export_diagnostics))
        .route("/api/auth/google/status", get(api_google_auth_status))
        .route("/api/auth/google/config", post(api_google_auth_config))
        .route("/api/auth/google/start", post(api_google_auth_start))
        .route("/api/auth/google/logout", post(api_google_auth_logout))
        .route("/api/cloud/account", get(api_cloud_account))
        .route("/api/cloud/redeem", post(api_cloud_redeem))
        .route("/api/cloud/admin/grant-plan", post(api_cloud_admin_grant_plan))
        .route(
            "/api/cloud/admin/codes",
            get(api_cloud_admin_list_codes).post(api_cloud_admin_create_code),
        )
        .route("/api/workspaces", get(list_workspaces).post(select_workspace))
        .route("/api/workspaces/tree", post(workspace_tree))
        .route("/api/workspaces/tasks", post(workspace_tasks))
        .route("/api/workspaces/file/read", post(api_workspace_file_read))
        .route("/api/workspaces/file/write", post(api_workspace_file_write))
        .route("/api/workspaces/file/delete", post(api_workspace_file_delete))
        .route("/api/providers", get(get_providers).post(create_custom_provider))
        .route("/api/providers/:id/key", post(set_provider_key))
        .route("/api/providers/:id/test", post(probe_provider))
        .route("/api/models", get(get_models))
        .route("/api/models/refresh", post(refresh_models))
        .route("/api/bots", get(get_bots).post(create_bot))
        .route("/api/bots/squad", post(api_create_bot_squad))
        .route("/api/bots/:id", put(edit_bot).patch(rename_bot_route))
        .route("/api/bots/:id/avatar", put(api_save_bot_avatar))
        .route("/api/conversations", get(list_conversations).post(create_conversation))
        .route("/api/conversations/:id", patch(update_conversation_meta).delete(delete_conversation))
        .route("/api/conversations/:id/messages", get(list_messages))
        .route("/api/conversations/:id/runs", get(list_conversation_runs))
        .route("/api/conversations/:id/rewind", post(api_rewind_conversation))
        .route("/api/conversations/:id/fork", post(api_fork_conversation))
        .route("/api/context/breakdown", post(context_breakdown))
        .route("/api/context/compact", post(compact_conv))
        .route("/api/patch/inline-ai", post(api_inline_ai_patch))
        .route("/api/preview/start", post(api_preview_start))
        .route("/api/preview/stop", post(api_preview_stop))
        .route("/api/preview/status", get(api_preview_status))
        .route("/api/memory", get(api_list_memory).post(api_upsert_memory))
        .route("/api/memory/:id", delete(api_delete_memory))
        .route("/api/exports/html", post(api_export_conversation_html))
        .route("/api/updates/check", get(api_check_updates))
        .route("/api/runs", post(start_run))
        .route("/api/runs/:id", get(get_run))
        .route("/api/runs/:id/events", get(stream_run_events))
        .route("/api/runs/:id/policy", patch(update_run_policy))
        .route("/api/runs/:id/cancel", post(cancel_run))
        .route("/api/runs/:id/tool", post(run_direct_tool))
        .route("/api/approvals/:id", post(decide_approval))
        .route("/api/tools/patch/prepare", post(api_prepare_patch))
        .route("/api/tools/patch/apply", post(api_apply_patch))
        .route("/api/tools/patch/revert", post(api_revert_patch))
        .route("/api/tools/terminal", post(api_terminal_exec))
        .route("/api/skills", get(api_list_skills))
        .route("/api/skills/detail", post(api_skill_detail))
        .route("/api/skills/install", post(api_install_skill))
        .route("/api/skills/delete", post(api_delete_skill))
        .route("/api/connectors/presets", get(api_connector_presets))
        .route("/api/mcp/servers", get(api_list_mcp).post(api_add_mcp))
        .route("/api/mcp/servers/:id", patch(api_toggle_mcp).delete(api_delete_mcp))
        .route("/api/mcp/probe", post(api_probe_mcp))
        .route("/api/plugins", get(api_list_plugins).post(api_install_plugin))
        .route("/api/free-apis", get(api_list_free_apis))
        .route("/api/free-apis/test", post(api_test_free_api))
        .route("/api/voice/models", get(api_voice_models))
        .route("/api/voice/tts", post(api_voice_tts))
        .route("/api/voice/transcribe", post(api_voice_transcribe))
        .route("/api/computer/state", get(api_computer_state))
        .route("/api/computer/action", post(api_computer_action))
        .route("/api/computer/visibility", post(api_computer_visibility))
        .route("/api/computer/close", post(api_computer_close))
        .route("/api/computer/windows", get(api_computer_windows))
        .route("/api/computer/apps", get(api_computer_apps))
        .route("/api/computer/capture", post(api_computer_capture))
        .route("/api/clipboard/read", post(api_clipboard_read))
        .route("/api/pet/status", get(api_pet_status))
        .route("/api/search", post(api_web_search))
        .route("/api/browser/run", post(api_browser_run))
        .route("/api/schedules", get(api_list_schedules).post(api_create_schedule))
        .route("/api/schedules/:id/pause", post(api_pause_schedule))
        .route("/api/artifacts/:id", get(api_get_artifact))
        .layer(cors)
        .with_state(state)
}

async fn healthz() -> Json<Value> {
    Json(json!({ "ok": true, "service": "gemini-bots-runtime", "version": env!("CARGO_PKG_VERSION") }))
}

async fn readyz(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let db_ok = state.db.conn.lock().is_ok();
    let status = if !db_ok {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    };
    (
        status,
        Json(json!({
            "ready": db_ok,
            "degraded_readonly": state.db.degraded_readonly,
            "migration_error": state.db.migration_error,
            "backup_path": state.db.backup_path,
        })),
    )
}

async fn get_recovery(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = state.runs.reconcile_interrupted_runs().map_err(err_resp)?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
struct SettingsQuery {
    scope: Option<String>,
}

async fn get_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<SettingsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let scope = q.scope.unwrap_or_else(|| "global".into());
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT key, value, updated_at FROM settings WHERE scope = ?1")
        .map_err(|e| err_resp(e.into()))?;
    let mut map = serde_json::Map::new();
    let rows = stmt
        .query_map(params![scope], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })
        .map_err(|e| err_resp(e.into()))?;
    for r in rows.flatten() {
        map.insert(r.0, json!({ "value": r.1, "updated_at": r.2 }));
    }
    if scope == "global" {
        map.entry("voice_auto_speak".to_string())
            .or_insert_with(|| json!({ "value": "false", "updated_at": "" }));
    }
    Ok(Json(json!({ "scope": scope, "settings": map })))
}

#[derive(Deserialize)]
struct PutSettingBody {
    scope: String,
    key: String,
    value: String,
}

async fn put_setting(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PutSettingBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if state.db.degraded_readonly {
        return Err((
            StatusCode::CONFLICT,
            Json(json!({ "error": "Database is in read-only recovery mode; writes are disabled" })),
        ));
    }
    let now = Utc::now().to_rfc3339();
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute(
        "INSERT INTO settings(scope, key, value, updated_at) VALUES (?1,?2,?3,?4)
         ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        params![body.scope, body.key, body.value, now],
    )
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "updated_at": now })))
}

async fn export_diagnostics(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut known_secrets = Vec::new();
    {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        if let Ok(mut stmt) = conn.prepare("SELECT encrypted_value FROM secrets") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for enc in rows.flatten() {
                    if let Ok(plain) = crate::security::DpapiSecretStore::unprotect(&enc) {
                        known_secrets.push(plain);
                    }
                }
            }
        };
    }
    for key in ["google_oauth_client_secret", "google_oauth_tokens"] {
        if let Ok(Some(enc)) = crate::google_auth::read_global_setting(&state.db, key) {
            if let Ok(plain) = crate::security::DpapiSecretStore::unprotect(&enc) {
                if let Ok(val) = serde_json::from_str::<Value>(&plain) {
                    for field in [
                        "access_token",
                        "refresh_token",
                        "id_token",
                        "cloud_access_token",
                        "cloud_refresh_token",
                    ] {
                        if let Some(tok) = val.get(field).and_then(|v| v.as_str()) {
                            if !tok.is_empty() {
                                known_secrets.push(tok.to_string());
                            }
                        }
                    }
                }
                known_secrets.push(plain);
            }
        }
    }
    let providers = list_providers(&state.db).map_err(err_resp)?;
    let raw_dump = serde_json::to_string_pretty(&json!({
        "generated_at": Utc::now().to_rfc3339(),
        "degraded_readonly": state.db.degraded_readonly,
        "providers": providers,
    }))
    .map_err(|e| err_resp(e.into()))?;
    let redacted = redact_sensitive_text(&raw_dump, &known_secrets);
    Ok(Json(json!({ "diagnostics_json": redacted, "secrets_redacted": true })))
}

async fn list_workspaces(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT id, name, root_path, has_git, last_opened_at FROM workspaces ORDER BY last_opened_at DESC")
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "root_path": r.get::<_, String>(2)?,
                "has_git": r.get::<_, i64>(3)? != 0,
                "last_opened_at": r.get::<_, String>(4)?,
            }))
        })
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "workspaces": rows.filter_map(|x| x.ok()).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct SelectWorkspaceBody {
    root_path: String,
}

async fn select_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SelectWorkspaceBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let p = Path::new(&body.root_path);
    if !p.exists() || !p.is_dir() {
        return Err(err_resp(anyhow::anyhow!("Selected folder does not exist: {}", body.root_path)));
    }
    let canonical = crate::security::dunce_canonicalize(p).map_err(|e| err_resp(e.into()))?;
    let name = canonical
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| canonical.to_string_lossy().to_string());
    let has_git = canonical.join(".git").exists();
    let now = Utc::now().to_rfc3339();
    let id = format!("ws_{}", uuid::Uuid::new_v4().simple());
    let norm_path = canonical.to_string_lossy().to_string();

    {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        conn.execute(
            "INSERT INTO workspaces(id,name,root_path,has_git,last_opened_at) VALUES (?1,?2,?3,?4,?5)
             ON CONFLICT(root_path) DO UPDATE SET has_git=excluded.has_git, last_opened_at=excluded.last_opened_at",
            params![id, name, norm_path, if has_git { 1 } else { 0 }, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    // Rotate scope nonce on workspace change so stale session approvals never carry over.
    let new_nonce = uuid::Uuid::new_v4().to_string();
    *state.scope_nonce.lock().unwrap() = new_nonce.clone();

    Ok(Json(json!({
        "name": name,
        "root_path": norm_path,
        "has_git": has_git,
        "scope_nonce": new_nonce
    })))
}

#[derive(Deserialize)]
struct WorkspacePathBody {
    workspace_root: String,
    max_depth: Option<usize>,
}

async fn workspace_tree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspacePathBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let tree = build_folder_tree(Path::new(&body.workspace_root), body.max_depth.unwrap_or(4), 400)
        .map_err(err_resp)?;
    Ok(Json(json!({ "tree": tree })))
}

async fn workspace_tasks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspacePathBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let tasks = detect_workspace_tasks(Path::new(&body.workspace_root));
    Ok(Json(json!({ "tasks": tasks })))
}

async fn get_providers(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let providers = list_providers(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "providers": providers })))
}

#[derive(Deserialize)]
struct CustomProviderBody {
    id: Option<String>,
    name: String,
    kind: String,
    base_url: String,
    default_model: Option<String>,
    azure_deployment: Option<String>,
    azure_api_version: Option<String>,
    api_key: Option<String>,
}

async fn create_custom_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CustomProviderBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let p = upsert_custom_provider(
        &state.db,
        body.id,
        body.name,
        body.kind,
        body.base_url,
        body.default_model,
        body.azure_deployment,
        body.azure_api_version,
        body.api_key,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "provider": p })))
}

#[derive(Deserialize)]
struct KeyBody {
    api_key: String,
}

async fn set_provider_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<KeyBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let masked = save_provider_key(&state.db, &id, body.api_key.trim()).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "provider_id": id, "masked_preview": masked })))
}

async fn probe_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let report = test_provider_connection(&state.db, &id).await.map_err(err_resp)?;
    Ok(Json(json!({ "report": report })))
}

#[derive(Deserialize)]
struct ModelsQuery {
    provider_id: Option<String>,
    include_non_coding: Option<bool>,
}

async fn get_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ModelsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let models = list_cached_models(
        &state.db,
        q.provider_id.as_deref(),
        q.include_non_coding.unwrap_or(false),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "models": models })))
}

#[derive(Deserialize)]
struct RefreshModelsBody {
    provider_id: String,
}

async fn refresh_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RefreshModelsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let models = refresh_provider_models(&state.db, &body.provider_id)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "models": models, "refreshed_at": Utc::now().to_rfc3339() })))
}

async fn get_bots(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT id, slug, name, role, system_prompt, model_policy, preferred_provider_id, preferred_model_id, enabled_skills_json, version FROM bots ORDER BY created_at ASC")
        .map_err(|e| err_resp(e.into()))?;
    let bots: Vec<BotProfile> = stmt
        .query_map([], |r| {
            let skills_str: String = r.get(8)?;
            Ok(BotProfile {
                id: r.get(0)?,
                slug: r.get(1)?,
                name: r.get(2)?,
                role: r.get(3)?,
                system_prompt: r.get(4)?,
                model_policy: r.get(5)?,
                preferred_provider_id: r.get(6)?,
                preferred_model_id: r.get(7)?,
                enabled_skills: serde_json::from_str(&skills_str).unwrap_or_default(),
                version: r.get(9)?,
                last_run_at: None,
                last_run_status: None,
            })
        })
        .map_err(|e| err_resp(e.into()))?
        .filter_map(|x| x.ok())
        .collect();
    Ok(Json(json!({ "bots": bots })))
}

#[derive(Deserialize)]
struct EditBotBody {
    name: String,
    role: String,
    system_prompt: String,
    model_policy: String,
    enabled_skills: Vec<String>,
}

async fn edit_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<EditBotBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ver = update_bot_profile(
        &state.db,
        &id,
        &body.name,
        &body.role,
        &body.system_prompt,
        &body.model_policy,
        &body.enabled_skills,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "version": ver })))
}

#[derive(Deserialize)]
struct RenameBotBody {
    name: String,
}

async fn rename_bot_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<RenameBotBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let bot = rename_bot_profile(&state.db, &id, &body.name).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "bot": bot })))
}

async fn list_conversations(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, title, workspace_id, bot_id, bot_version, workspace_root, provider_id, model_id, archived_at, created_at, updated_at,
                    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = conversations.id) AS message_count
             FROM conversations ORDER BY updated_at DESC",
        )
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "workspace_id": r.get::<_, Option<String>>(2)?,
                "bot_id": r.get::<_, Option<String>>(3)?,
                "bot_version": r.get::<_, Option<i64>>(4)?,
                "workspace_root": r.get::<_, Option<String>>(5)?,
                "provider_id": r.get::<_, Option<String>>(6)?,
                "model_id": r.get::<_, Option<String>>(7)?,
                "archived_at": r.get::<_, Option<String>>(8)?,
                "created_at": r.get::<_, String>(9)?,
                "updated_at": r.get::<_, String>(10)?,
                "message_count": r.get::<_, i64>(11)?,
            }))
        })
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "conversations": rows.filter_map(|x| x.ok()).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct NewConvBody {
    title: Option<String>,
    workspace_id: Option<String>,
    bot_id: Option<String>,
    workspace_root: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
}

async fn create_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<NewConvBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let now = Utc::now().to_rfc3339();
    let title = body.title.unwrap_or_else(|| "New Chat".into());
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;

    if title.trim().eq_ignore_ascii_case("New Chat") {
        let existing_empty: Option<(String, Option<String>, Option<String>, Option<String>, String)> = conn
            .query_row(
                "SELECT id, workspace_root, provider_id, model_id, created_at
                 FROM conversations
                 WHERE archived_at IS NULL
                   AND LOWER(TRIM(title)) = 'new chat'
                   AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)
                   AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = conversations.id)
                 ORDER BY updated_at DESC
                 LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .ok();
        if let Some((eid, ews, eprov, emod, ecreated)) = existing_empty {
            let final_ws = body.workspace_root.clone().or(ews);
            let final_prov = body.provider_id.clone().or(eprov);
            let final_mod = body.model_id.clone().or(emod);
            let _ = conn.execute(
                "UPDATE conversations SET workspace_root = COALESCE(?2, workspace_root), bot_id = COALESCE(?3, bot_id), provider_id = COALESCE(?4, provider_id), model_id = COALESCE(?5, model_id), updated_at = ?6 WHERE id = ?1",
                params![eid, final_ws, body.bot_id, final_prov, final_mod, now],
            );
            return Ok(Json(json!({
                "id": eid,
                "title": "New Chat",
                "workspace_root": final_ws,
                "provider_id": final_prov,
                "model_id": final_mod,
                "created_at": ecreated,
                "message_count": 0,
                "reused": true,
            })));
        }
    }

    let id = format!("conv_{}", uuid::Uuid::new_v4().simple());
    conn.execute(
        "INSERT INTO conversations(id,title,workspace_id,bot_id,bot_version,workspace_root,provider_id,model_id,created_at,updated_at) VALUES (?1,?2,?3,?4,1,?5,?6,?7,?8,?8)",
        params![id, title, body.workspace_id, body.bot_id, body.workspace_root, body.provider_id, body.model_id, now],
    )
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({
        "id": id,
        "title": title,
        "workspace_root": body.workspace_root,
        "provider_id": body.provider_id,
        "model_id": body.model_id,
        "created_at": now,
        "message_count": 0,
        "reused": false,
    })))
}

#[derive(Deserialize)]
struct UpdateConvMetaBody {
    workspace_root: Option<Option<String>>,
    provider_id: Option<String>,
    model_id: Option<String>,
    bot_id: Option<String>,
    title: Option<String>,
    archived: Option<bool>,
}

async fn update_conversation_meta(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<UpdateConvMetaBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let now = Utc::now().to_rfc3339();
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute(
        "INSERT OR IGNORE INTO conversations(id,title,bot_version,created_at,updated_at) VALUES (?1,'New Chat',1,?2,?2)",
        params![id, now],
    )
    .map_err(|e| err_resp(e.into()))?;
    if let Some(ws) = body.workspace_root {
        conn.execute(
            "UPDATE conversations SET workspace_root = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, ws, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(pid) = body.provider_id {
        conn.execute(
            "UPDATE conversations SET provider_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, pid, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(mid) = body.model_id {
        conn.execute(
            "UPDATE conversations SET model_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, mid, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(bid) = body.bot_id {
        conn.execute(
            "UPDATE conversations SET bot_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, bid, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(t) = body.title {
        conn.execute(
            "UPDATE conversations SET title = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, t.trim(), now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(archived) = body.archived {
        let arch_val: Option<&str> = if archived { Some(&now) } else { None };
        conn.execute(
            "UPDATE conversations SET archived_at = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, arch_val, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn delete_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let _ = conn.execute("DELETE FROM runs WHERE conversation_id = ?1", params![id]);
    let _ = conn.execute("DELETE FROM compaction_checkpoints WHERE conversation_id = ?1", params![id]);
    conn.execute("DELETE FROM conversations WHERE id = ?1", params![id])
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "deleted_id": id })))
}

fn load_conversation_messages_vec(conn: &rusqlite::Connection, conv_id: &str) -> Result<Vec<Value>, rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT id, role, content, reasoning_summary, attachments_json, usage_json, bot_id, bot_name, worker_reports_json, citations_json, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC",
    )?;
    let rows = stmt.query_map(params![conv_id], |r| {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "role": r.get::<_, String>(1)?,
            "content": r.get::<_, String>(2)?,
            "reasoning_summary": r.get::<_, Option<String>>(3)?,
            "attachments": serde_json::from_str::<Value>(&r.get::<_, String>(4)?).unwrap_or(json!([])),
            "usage": r.get::<_, Option<String>>(5)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
            "bot_id": r.get::<_, Option<String>>(6)?,
            "bot_name": r.get::<_, Option<String>>(7)?,
            "worker_reports": r.get::<_, Option<String>>(8)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(json!([])),
            "citations": r.get::<_, Option<String>>(9)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(json!([])),
            "created_at": r.get::<_, String>(10)?,
        }))
    })?;
    Ok(rows.filter_map(|x| x.ok()).collect())
}

fn query_pending_approval_for_run(conn: &rusqlite::Connection, run_id: &str) -> Option<Value> {
    let payload_str: String = conn
        .query_row(
            "SELECT payload_json FROM approvals WHERE run_id = ?1 AND decision = 'pending' ORDER BY rowid DESC LIMIT 1",
            params![run_id],
            |r| r.get(0),
        )
        .ok()?;
    serde_json::from_str::<Value>(&payload_str).ok()
}

async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let msgs = load_conversation_messages_vec(&conn, &id).map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "messages": msgs })))
}

async fn list_conversation_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, status, last_seq, partial_response, error_message, started_at, ended_at FROM runs WHERE conversation_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 50",
        )
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map(params![id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, String>(9)?,
                r.get::<_, i64>(10)?,
                r.get::<_, String>(11)?,
                r.get::<_, Option<String>>(12)?,
                r.get::<_, String>(13)?,
                r.get::<_, Option<String>>(14)?,
            ))
        })
        .map_err(|e| err_resp(e.into()))?;
    let collected: Vec<_> = rows.filter_map(|x| x.ok()).collect();
    let runs: Vec<Value> = collected
        .into_iter()
        .map(|(rid, cid, ws, bid, bver, emode, pprof, pid, mid, st, lseq, presp, emsg, sat, eat)| {
            let pending_approval = query_pending_approval_for_run(&conn, &rid);
            json!({
                "id": rid,
                "conversation_id": cid,
                "workspace_root": ws,
                "bot_id": bid,
                "bot_version": bver,
                "execution_mode": emode,
                "permission_profile": pprof,
                "provider_id": pid,
                "model_id": mid,
                "status": st,
                "last_seq": lseq,
                "partial_response": presp,
                "error_message": emsg,
                "started_at": sat,
                "ended_at": eat,
                "pending_approval": pending_approval,
            })
        })
        .collect();
    Ok(Json(json!({ "runs": runs })))
}

#[derive(Deserialize)]
struct ContextBreakdownBody {
    model_id: String,
    context_limit: Option<u64>,
    reserved_output_tokens: Option<u64>,
    system_prompt: String,
    conversation_text: String,
    skill_metadata_text: String,
    tool_schemas_text: String,
    attachments_text: String,
    tool_results_text: String,
}

async fn context_breakdown(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ContextBreakdownBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let breakdown = compute_context_breakdown(
        &b.model_id,
        b.context_limit,
        b.reserved_output_tokens.unwrap_or(8000),
        &b.system_prompt,
        &b.conversation_text,
        &b.skill_metadata_text,
        &b.tool_schemas_text,
        &b.attachments_text,
        &b.tool_results_text,
        None,
    );
    Ok(Json(json!({ "breakdown": breakdown })))
}

#[derive(Deserialize)]
struct CompactBody {
    conversation_id: String,
    #[serde(default)]
    turns: Vec<CompactableTurn>,
    #[serde(default)]
    changed_files: Vec<String>,
    last_test: Option<String>,
}

async fn compact_conv(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut b): Json<CompactBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if b.turns.is_empty() {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let mut stmt = conn
            .prepare("SELECT id, role, content FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")
            .map_err(|e| err_resp(e.into()))?;
        b.turns = stmt
            .query_map(params![b.conversation_id], |r| {
                Ok(CompactableTurn {
                    id: r.get(0)?,
                    role: r.get(1)?,
                    content: r.get(2)?,
                    tool_call_id: None,
                    has_pending_tool_call: false,
                })
            })
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .collect();
        if b.changed_files.is_empty() {
            if let Ok(mut art_stmt) = conn.prepare(
                "SELECT DISTINCT file_path FROM artifacts WHERE conversation_id = ?1 AND file_path IS NOT NULL ORDER BY created_at DESC LIMIT 20",
            ) {
                if let Ok(rows) = art_stmt.query_map(params![b.conversation_id], |r| r.get::<_, String>(0)) {
                    b.changed_files = rows.filter_map(|x| x.ok()).collect();
                }
            }
        }
    }
    let res = compact_conversation(&state.db, &b.conversation_id, &b.turns, b.changed_files, b.last_test)
        .map_err(err_resp)?;
    Ok(Json(json!({ "compaction": res })))
}

#[derive(Deserialize)]
struct ApiStartRunBody {
    conversation_id: String,
    workspace_root: Option<String>,
    bot_id: String,
    execution_mode: ExecutionMode,
    permission_profile: PermissionProfile,
    provider_id: String,
    model_id: String,
    user_prompt: String,
    max_cost_usd: Option<f64>,
    max_steps: Option<usize>,
    #[serde(default)]
    attachments: Vec<AttachmentInput>,
    async_mode: Option<bool>,
    temperature: Option<f32>,
    max_tokens: Option<u32>,
    #[serde(default)]
    goal_mode: bool,
    #[serde(default)]
    boost_mode: bool,
    #[serde(default)]
    teamwork_mode: bool,
    #[serde(default)]
    swarm_mode: bool,
    #[serde(default)]
    browser_mode: bool,
    #[serde(default)]
    computer_mode: bool,
    #[serde(default)]
    council_mode: bool,
    #[serde(default)]
    nightshift_mode: bool,
}

fn query_conversation_summary(conn: &rusqlite::Connection, conv_id: &str) -> anyhow::Result<Value> {
    conn.query_row(
        "SELECT id, title, workspace_id, bot_id, bot_version, workspace_root, provider_id, model_id, archived_at, created_at, updated_at,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = conversations.id) AS message_count
         FROM conversations WHERE id = ?1 LIMIT 1",
        params![conv_id],
        |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "workspace_id": r.get::<_, Option<String>>(2)?,
                "bot_id": r.get::<_, Option<String>>(3)?,
                "bot_version": r.get::<_, Option<i64>>(4)?,
                "workspace_root": r.get::<_, Option<String>>(5)?,
                "provider_id": r.get::<_, Option<String>>(6)?,
                "model_id": r.get::<_, Option<String>>(7)?,
                "archived_at": r.get::<_, Option<String>>(8)?,
                "created_at": r.get::<_, String>(9)?,
                "updated_at": r.get::<_, String>(10)?,
                "message_count": r.get::<_, i64>(11)?,
            }))
        },
    )
    .map_err(Into::into)
}

async fn start_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ApiStartRunBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let trimmed_prompt_lower = body.user_prompt.trim_start().to_ascii_lowercase();
    let is_slash_learn = trimmed_prompt_lower == "/learn" || trimmed_prompt_lower.starts_with("/learn ");
    if body.provider_id == "gemini_studio" && !is_slash_learn {
        let auth_st = state.google_auth.get_status(&state.db).map_err(err_resp)?;
        let has_tokens = has_cloud_or_google_auth(&state.db);
        let has_local_override = load_provider_key(&state.db, "gemini_studio")
            .ok()
            .flatten()
            .is_some();
        if !auth_st.signed_in && !has_tokens && !has_local_override {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "error": "Please sign in with Google before using Gemini 4 models.",
                    "code": "google_auth_required"
                })),
            ));
        }
    }
    let nonce = state.scope_nonce.lock().unwrap().clone();
    let default_steps = if body.boost_mode
        || body.goal_mode
        || body.swarm_mode
        || body.teamwork_mode
        || body.computer_mode
        || body.council_mode
        || body.nightshift_mode
    {
        28
    } else {
        24
    };
    let is_async = body.async_mode.unwrap_or(false);
    let run_id = format!("run_{}", uuid::Uuid::new_v4().simple());
    let user_msg_id = format!("msg_{}", uuid::Uuid::new_v4().simple());
    let att_meta = build_attachments_meta(&body.attachments);

    let mut req = StartRunRequest {
        conversation_id: body.conversation_id,
        workspace_root: body.workspace_root,
        bot_id: body.bot_id,
        execution_mode: body.execution_mode,
        permission_profile: body.permission_profile,
        provider_id: body.provider_id,
        model_id: body.model_id,
        user_prompt: body.user_prompt,
        max_cost_usd: body.max_cost_usd,
        max_steps: Some(body.max_steps.unwrap_or(default_steps)),
        scope_nonce: nonce,
        explicit_external_grant: None,
        attachments: body.attachments,
        temperature: body.temperature,
        max_tokens: body.max_tokens,
        goal_mode: body.goal_mode,
        boost_mode: body.boost_mode,
        teamwork_mode: body.teamwork_mode,
        swarm_mode: body.swarm_mode,
        browser_mode: body.browser_mode,
        computer_mode: body.computer_mode,
        council_mode: body.council_mode,
        nightshift_mode: body.nightshift_mode,
        existing_user_msg_id: Some(user_msg_id.clone()),
    };

    // Synchronously persist conversation, derived non-default title, initial user message (and async run row)
    // BEFORE returning HTTP 200 so immediate UI refreshes or New Chat clicks never lose the sent prompt.
    let now = Utc::now().to_rfc3339();
    let (conv_summary, user_msg_json) = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let resolved_bot_id: String = conn
            .query_row(
                "SELECT id FROM bots WHERE id = ?1 OR slug = ?1 OR LOWER(name) = LOWER(?1) LIMIT 1",
                params![req.bot_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| req.bot_id.clone());

        let auto_title_raw: String = req
            .user_prompt
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(60)
            .collect();
        let auto_title = if !auto_title_raw.is_empty() {
            auto_title_raw
        } else if let Some(first_att) = req.attachments.first() {
            format!("File: {}", first_att.name).chars().take(60).collect()
        } else {
            String::new()
        };
        let initial_title = if auto_title.is_empty() {
            "New Chat".to_string()
        } else {
            auto_title.clone()
        };

        conn.execute(
            "INSERT OR IGNORE INTO conversations(id, title, bot_id, bot_version, workspace_root, provider_id, model_id, created_at, updated_at) VALUES (?1,?2,?3,1,?4,?5,?6,?7,?7)",
            params![
                req.conversation_id,
                initial_title,
                resolved_bot_id,
                req.workspace_root,
                req.provider_id,
                req.model_id,
                now
            ],
        )
        .map_err(|e| err_resp(e.into()))?;

        conn.execute(
            "UPDATE conversations
             SET title = CASE WHEN (LOWER(TRIM(title)) = 'new chat' OR TRIM(title) = '') AND ?6 != '' THEN ?6 ELSE title END,
                 workspace_root = COALESCE(?2, workspace_root),
                 bot_id = ?7,
                 provider_id = ?3,
                 model_id = ?4,
                 updated_at = ?5
             WHERE id = ?1",
            params![
                req.conversation_id,
                req.workspace_root,
                req.provider_id,
                req.model_id,
                now,
                auto_title,
                resolved_bot_id
            ],
        )
        .map_err(|e| err_resp(e.into()))?;

        let att_json_str = serde_json::to_string(&att_meta).map_err(|e| err_resp(e.into()))?;
        conn.execute(
            "INSERT INTO messages(id, conversation_id, role, content, attachments_json, created_at) VALUES (?1,?2,'user',?3,?4,?5)",
            params![
                user_msg_id,
                req.conversation_id,
                req.user_prompt,
                att_json_str,
                now
            ],
        )
        .map_err(|e| err_resp(e.into()))?;

        if is_async {
            conn.execute(
                "INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at)
                 VALUES (?1,?2,?3,?4,1,?5,?6,?7,?8,?9,'Verify with evidence',?10,?11,'running',?12)",
                params![
                    run_id,
                    req.conversation_id,
                    req.workspace_root,
                    resolved_bot_id,
                    serde_json::to_string(&req.execution_mode).unwrap().trim_matches('"'),
                    serde_json::to_string(&req.permission_profile).unwrap().trim_matches('"'),
                    req.provider_id,
                    req.model_id,
                    req.user_prompt,
                    req.max_cost_usd,
                    req.max_steps.unwrap_or(10) as i64,
                    now
                ],
            )
            .map_err(|e| err_resp(e.into()))?;
        }

        let conv_summary = query_conversation_summary(&conn, &req.conversation_id).map_err(err_resp)?;
        let msg_json = json!({
            "id": user_msg_id,
            "conversation_id": req.conversation_id,
            "role": "user",
            "content": req.user_prompt,
            "attachments": att_meta,
            "created_at": now,
        });
        (conv_summary, msg_json)
    };

    if is_async {
        let conv_id = req.conversation_id.clone();
        let runs = state.runs.clone();
        let spawn_id = run_id.clone();
        tokio::spawn(async move {
            if let Err(err) = runs.run_prompt_with_id(spawn_id.clone(), req).await {
                let err_str = err.to_string();
                let mut should_emit = false;
                if let Ok(conn) = runs.db.conn.lock() {
                    let end = Utc::now().to_rfc3339();
                    if let Ok(changed) = conn.execute(
                        "UPDATE runs SET status='failed', error_message=?2, ended_at=?3 WHERE id=?1 AND status IN ('running', 'queued', 'retrying', 'waiting_approval')",
                        params![spawn_id, err_str, end],
                    ) {
                        should_emit = changed > 0;
                    }
                }
                if should_emit {
                    let _ = runs.emit_event(&spawn_id, "run_failed", None, None, &err_str, None, json!({}));
                }
            }
        });
        return Ok(Json(json!({
            "run_id": run_id,
            "status": "running",
            "conversation_id": conv_id,
            "conversation": conv_summary,
            "user_message": user_msg_json,
        })));
    }

    let conv_id = req.conversation_id.clone();
    req.existing_user_msg_id = Some(user_msg_id);
    let mut out = state
        .runs
        .run_prompt_with_id(run_id, req)
        .await
        .map_err(err_resp)?;
    let latest_conv = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        query_conversation_summary(&conn, &conv_id).unwrap_or(conv_summary)
    };
    if let Some(obj) = out.as_object_mut() {
        obj.insert("conversation_id".into(), json!(conv_id));
        obj.insert("conversation".into(), latest_conv);
        obj.insert("user_message".into(), user_msg_json);
    }
    Ok(Json(out))
}

#[derive(Deserialize)]
struct UpdateRunPolicyBody {
    execution_mode: Option<ExecutionMode>,
    permission_profile: Option<PermissionProfile>,
}

async fn update_run_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<UpdateRunPolicyBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (next_mode, next_perm) = state
        .runs
        .update_run_policy(&id, body.execution_mode, body.permission_profile)
        .map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "execution_mode": next_mode,
        "permission_profile": next_perm,
    })))
}

async fn get_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let pending_approval = query_pending_approval_for_run(&conn, &id);
    let run = conn
        .query_row(
            "SELECT id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, status, last_seq, partial_response, error_message, started_at, ended_at FROM runs WHERE id = ?1",
            params![id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "conversation_id": r.get::<_, String>(1)?,
                    "workspace_root": r.get::<_, Option<String>>(2)?,
                    "bot_id": r.get::<_, String>(3)?,
                    "bot_version": r.get::<_, i64>(4)?,
                    "execution_mode": r.get::<_, String>(5)?,
                    "permission_profile": r.get::<_, String>(6)?,
                    "provider_id": r.get::<_, String>(7)?,
                    "model_id": r.get::<_, String>(8)?,
                    "status": r.get::<_, String>(9)?,
                    "last_seq": r.get::<_, i64>(10)?,
                    "partial_response": r.get::<_, String>(11)?,
                    "error_message": r.get::<_, Option<String>>(12)?,
                    "started_at": r.get::<_, String>(13)?,
                    "ended_at": r.get::<_, Option<String>>(14)?,
                    "pending_approval": pending_approval,
                }))
            },
        )
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "run": run, "pending_approval": pending_approval })))
}

#[derive(Deserialize)]
struct EventsQuery {
    last_seq: Option<i64>,
    token: Option<String>,
}

async fn stream_run_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
    Query(q): Query<EventsQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, (StatusCode, Json<Value>)> {
    if let Some(expected) = &state.auth_token {
        let header_tok = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "));
        let query_tok = q.token.as_deref();
        if header_tok != Some(expected.as_str()) && query_tok != Some(expected.as_str()) {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Unauthorized SSE request (runtime token mismatch)" })),
            ));
        }
    }
    let after_seq = q.last_seq.unwrap_or(0);
    let historical: Vec<RunEvent> = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let mut stmt = conn
            .prepare("SELECT run_id, seq, timestamp, kind, agent_id, tool_call_id, summary, artifact_id, payload_json FROM run_events WHERE run_id = ?1 AND seq > ?2 ORDER BY seq ASC")
            .map_err(|e| err_resp(e.into()))?;
        let mapped = stmt
            .query_map(params![run_id, after_seq], |r| {
                Ok(RunEvent {
                    run_id: r.get(0)?,
                    seq: r.get(1)?,
                    timestamp: r.get(2)?,
                    kind: r.get(3)?,
                    agent_id: r.get(4)?,
                    tool_call_id: r.get(5)?,
                    summary: r.get(6)?,
                    artifact_id: r.get(7)?,
                    payload: serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or(json!({})),
                })
            })
            .map_err(|e| err_resp(e.into()))?;
        let collected: Vec<RunEvent> = mapped.filter_map(|x| x.ok()).collect();
        collected
    };

    let mut rx = state.runs.event_bus.subscribe();
    let stream = async_stream::stream! {
        let mut high_seq = after_seq;
        for ev in historical {
            if ev.seq > high_seq {
                high_seq = ev.seq;
                if let Ok(data) = serde_json::to_string(&ev) {
                    yield Ok(Event::default().id(ev.seq.to_string()).data(data));
                }
            }
        }
        loop {
            match rx.recv().await {
                Ok(ev) if ev.run_id == run_id && ev.seq > high_seq => {
                    high_seq = ev.seq;
                    if let Ok(data) = serde_json::to_string(&ev) {
                        yield Ok(Event::default().id(ev.seq.to_string()).data(data));
                    }
                }
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
            }
        }
    };

    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

async fn cancel_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let canceled = state.runs.cancel_run(&run_id).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "canceled_run_ids": canceled })))
}

#[derive(Deserialize)]
struct DirectToolBody {
    bot_name: Option<String>,
    goal: Option<String>,
    workspace_root: String,
    execution_mode: ExecutionMode,
    permission_profile: PermissionProfile,
    tool_name: String,
    args: Value,
}

async fn run_direct_tool(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
    Json(body): Json<DirectToolBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let nonce = state.scope_nonce.lock().unwrap().clone();
    let (_tx, rx) = watch::channel(false);
    let (res, pending) = state
        .runs
        .execute_tool_call_gated(
            &run_id,
            body.bot_name.as_deref().unwrap_or("Builder"),
            body.goal.as_deref().unwrap_or("Direct workspace tool"),
            Path::new(&body.workspace_root),
            &body.execution_mode,
            &body.permission_profile,
            &nonce,
            &body.tool_name,
            &body.args,
            rx,
        )
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "output": res, "pending_approval": pending })))
}

#[derive(Deserialize)]
struct DecideApprovalBody {
    approve: bool,
    approval_hash: String,
    workspace_root: String,
}

async fn decide_approval(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(approval_id): AxPath<String>,
    Json(body): Json<DecideApprovalBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let nonce = state.scope_nonce.lock().unwrap().clone();
    let resolved = resolve_approval(
        &state.db,
        &approval_id,
        body.approve,
        &body.approval_hash,
        Path::new(&body.workspace_root),
        &nonce,
    )
    .map_err(err_resp)?;

    // If an active async agent loop is paused waiting for this approval, wake it up so it executes & continues!
    if state.runs.notify_approval_waiter(&approval_id, body.approve) {
        return Ok(Json(json!({ "approval": resolved, "resumed_loop": true })));
    }

    if body.approve {
        // Execute the approved tool_call now
        let (tc_id, run_id, tool_name, args_json): (String, String, String, String) = {
            let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
            conn.query_row(
                "SELECT id, run_id, tool_name, args_json FROM tool_calls WHERE id = ?1",
                params![resolved.tool_call_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|e| err_resp(e.into()))?
        };
        let args_val: Value = serde_json::from_str(&args_json).unwrap_or(json!({}));
        let (_tx, rx) = watch::channel(false);
        let out = state
            .runs
            .run_approved_tool_call_inner(
                &run_id,
                &tc_id,
                &resolved.bot_name,
                Path::new(&body.workspace_root),
                &tool_name,
                &args_val,
                None,
                rx,
            )
            .await
            .map_err(err_resp)?;
        return Ok(Json(json!({ "approval": resolved, "execution_output": out })));
    }

    Ok(Json(json!({ "approval": resolved })))
}

#[derive(Deserialize)]
struct PreparePatchBody {
    workspace_root: String,
    path: String,
    new_content: String,
}

async fn api_prepare_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<PreparePatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let prop = prepare_patch(Path::new(&b.workspace_root), &b.path, &b.new_content).map_err(err_resp)?;
    Ok(Json(json!({ "proposal": prop })))
}

#[derive(Deserialize)]
struct ApplyPatchBody {
    workspace_root: String,
    path: String,
    expected_base_sha256: Option<String>,
    new_content: String,
}

async fn api_apply_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ApplyPatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let sha = apply_patch(
        Path::new(&b.workspace_root),
        &b.path,
        b.expected_base_sha256.as_deref(),
        &b.new_content,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "sha256": sha })))
}

#[derive(Deserialize)]
struct RevertPatchBody {
    workspace_root: String,
    path: String,
    agent_before: String,
    agent_after: String,
}

async fn api_revert_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RevertPatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let sha = revert_patch_preserving_user_edits(
        Path::new(&b.workspace_root),
        &b.path,
        &b.agent_before,
        &b.agent_after,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "sha256": sha })))
}

#[derive(Deserialize)]
struct TerminalExecBody {
    workspace_root: String,
    executable: String,
    args: Vec<String>,
    cwd_relative: Option<String>,
    timeout_ms: Option<u64>,
    env: Option<BTreeMap<String, String>>,
}

async fn api_terminal_exec(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<TerminalExecBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (_tx, rx) = watch::channel(false);
    let res = run_terminal_command(
        Path::new(&b.workspace_root),
        TerminalRunSpec {
            executable: b.executable,
            args: b.args,
            cwd_relative: b.cwd_relative,
            timeout_ms: b.timeout_ms.unwrap_or(30_000),
            env: b.env.unwrap_or_default(),
        },
        rx,
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "result": res })))
}

#[derive(Deserialize)]
struct SkillsQuery {
    workspace_root: Option<String>,
}

async fn api_list_skills(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<SkillsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    ensure_starter_skills(&state.global_skills_dir);
    let ws_path = q.workspace_root.as_deref().map(Path::new);
    let skills = scan_skills(&state.db, ws_path, &state.global_skills_dir).map_err(err_resp)?;
    Ok(Json(json!({ "skills": skills })))
}

#[derive(Deserialize)]
struct InstallSkillBody {
    scope: Option<String>,
    workspace_root: Option<String>,
    name: String,
    description: String,
    instructions: String,
}

async fn api_install_skill(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<InstallSkillBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let scope = b.scope.as_deref().unwrap_or("global");
    let ws_path = b.workspace_root.as_deref().map(Path::new);
    let skill = install_skill_markdown(
        &state.global_skills_dir,
        ws_path,
        scope,
        &b.name,
        &b.description,
        &b.instructions,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "skill": skill, "ok": true })))
}

#[derive(Deserialize)]
struct DeleteSkillBody {
    source_path: String,
}

async fn api_delete_skill(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<DeleteSkillBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    delete_skill_file(Path::new(&b.source_path)).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_connector_presets(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    Ok(Json(json!({ "presets": list_connector_presets() })))
}

#[derive(Deserialize)]
struct SkillDetailBody {
    source_path: String,
}

async fn api_skill_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<SkillDetailBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let detail = load_skill_detail(Path::new(&b.source_path)).map_err(err_resp)?;
    Ok(Json(json!({ "skill": detail })))
}

async fn api_list_mcp(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT id, name, transport, command_or_url, args_json, env_allowlist_json, enabled, last_status FROM mcp_servers")
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "transport": r.get::<_, String>(2)?,
                "command_or_url": r.get::<_, String>(3)?,
                "args": serde_json::from_str::<Value>(&r.get::<_, String>(4)?).unwrap_or(json!([])),
                "env_allowlist": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or(json!([])),
                "enabled": r.get::<_, i64>(6)? != 0,
                "last_status": r.get::<_, Option<String>>(7)?,
            }))
        })
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "servers": rows.filter_map(|x| x.ok()).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct AddMcpBody {
    name: String,
    transport: String,
    command_or_url: String,
    args: Option<Vec<String>>,
    env_allowlist: Option<Vec<String>>,
}

async fn api_add_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<AddMcpBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let id = format!("mcp_{}", uuid::Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute(
        "INSERT INTO mcp_servers(id,name,transport,command_or_url,args_json,env_allowlist_json,enabled,updated_at) VALUES (?1,?2,?3,?4,?5,?6,1,?7)",
        params![
            id,
            b.name,
            b.transport,
            b.command_or_url,
            serde_json::to_string(&b.args.unwrap_or_default()).unwrap(),
            serde_json::to_string(&b.env_allowlist.unwrap_or_default()).unwrap(),
            now
        ],
    )
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "id": id, "ok": true })))
}

#[derive(Deserialize)]
struct ProbeMcpBody {
    transport: String,
    command_or_url: String,
    args: Option<Vec<String>>,
    call_tool_name: Option<String>,
    call_tool_args: Option<Value>,
}

async fn api_probe_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ProbeMcpBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let call_tuple = b
        .call_tool_name
        .as_deref()
        .map(|n| (n, b.call_tool_args.clone().unwrap_or(json!({}))));
    let (tools, call_res) = if b.transport == "stdio" {
        McpClient::stdio_list_and_call(
            &b.command_or_url,
            &b.args.unwrap_or_default(),
            &BTreeMap::new(),
            call_tuple,
            10_000,
        )
        .await
        .map_err(err_resp)?
    } else {
        McpClient::streamable_http_list_and_call(&b.command_or_url, None, call_tuple, 10_000)
            .await
            .map_err(err_resp)?
    };
    Ok(Json(json!({ "tools": tools, "call_result": call_res })))
}

async fn api_list_plugins(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let plugins = list_plugins(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "plugins": plugins })))
}

#[derive(Deserialize)]
struct InstallPluginBody {
    manifest: PluginManifest,
    consent_granted: bool,
}

async fn api_install_plugin(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<InstallPluginBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = install_or_upgrade_plugin(&state.db, &b.manifest, b.consent_granted).map_err(err_resp)?;
    Ok(Json(json!({ "plugin": rec })))
}

#[derive(Deserialize)]
struct SearchBody {
    query: String,
    tavily_key: Option<String>,
    verify_pages: Option<bool>,
}

async fn api_web_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<SearchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = search_and_verify(&b.query, b.tavily_key.as_deref(), b.verify_pages.unwrap_or(true))
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "search": res })))
}

async fn api_browser_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<BrowserRunRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let worker_path = crate::browser::default_worker_script(&state.runtime_dir);
    let report = run_isolated_browser_session(&worker_path, b).await.map_err(err_resp)?;
    Ok(Json(json!({ "report": report })))
}

async fn api_list_schedules(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = list_local_schedules(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "schedules": items })))
}

#[derive(Deserialize)]
struct CreateScheduleBody {
    name: String,
    workspace_root: Option<String>,
    bot_id: String,
    prompt: String,
    cron_expr: Option<String>,
    one_shot_at: Option<String>,
    timezone: String,
    misfire_policy: String,
}

async fn api_create_schedule(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CreateScheduleBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = create_local_schedule(
        &state.db,
        &b.name,
        b.workspace_root.as_deref(),
        &b.bot_id,
        &b.prompt,
        b.cron_expr.as_deref(),
        b.one_shot_at.as_deref(),
        &b.timezone,
        &b.misfire_policy,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "schedule": rec })))
}

async fn api_pause_schedule(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute(
        "UPDATE schedules SET status = CASE WHEN status='active' THEN 'paused' ELSE 'active' END WHERE id = ?1",
        params![id],
    )
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_get_artifact(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let art = conn
        .query_row(
            "SELECT id, run_id, kind, title, mime_type, content_text, sha256, size_bytes, created_at FROM artifacts WHERE id = ?1",
            params![id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "run_id": r.get::<_, Option<String>>(1)?,
                    "kind": r.get::<_, String>(2)?,
                    "title": r.get::<_, String>(3)?,
                    "mime_type": r.get::<_, String>(4)?,
                    "content_text": r.get::<_, Option<String>>(5)?,
                    "sha256": r.get::<_, String>(6)?,
                    "size_bytes": r.get::<_, i64>(7)?,
                    "created_at": r.get::<_, String>(8)?,
                }))
            },
        )
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "artifact": art })))
}

#[derive(Deserialize)]
struct CreateBotBody {
    name: String,
    role: Option<String>,
    system_prompt: Option<String>,
    model_policy: Option<String>,
    enabled_skills: Option<Vec<String>>,
}

async fn create_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateBotBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let role = body.role.unwrap_or_else(|| "specialist".into());
    let prompt = body.system_prompt.unwrap_or_else(|| {
        "You are a specialized assistant bot in Gemini Bots Studio. Complete tasks accurately with concrete verification.".into()
    });
    let policy = body.model_policy.unwrap_or_else(|| "balanced".into());
    let skills = body.enabled_skills.unwrap_or_default();
    let bot = create_bot_profile(&state.db, &body.name, &role, &prompt, &policy, &skills)
        .map_err(err_resp)?;
    Ok(Json(json!({ "bot": bot })))
}

async fn api_google_auth_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    state.google_auth.refresh_cached_avatar_if_remote(&state.db).await;
    let status = state.google_auth.get_status(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "auth": status })))
}

#[derive(Deserialize)]
struct GoogleAuthConfigBody {
    client_id: String,
    client_secret: Option<String>,
}

async fn api_google_auth_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GoogleAuthConfigBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let status = state
        .google_auth
        .save_config(&state.db, &body.client_id, body.client_secret.as_deref())
        .map_err(err_resp)?;
    Ok(Json(json!({ "auth": status })))
}

async fn api_google_auth_start(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = state
        .google_auth
        .start_loopback_login(
            state.db.clone(),
            StartLoopbackOptions {
                open_browser: true,
                ..Default::default()
            },
        )
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "started": res })))
}

async fn api_google_auth_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let status = state.google_auth.logout(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "auth": status })))
}

#[derive(Deserialize)]
struct WorkspaceFileReadBody {
    workspace_root: String,
    path: String,
    conversation_id: Option<String>,
    message_id: Option<String>,
}

async fn api_workspace_file_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspaceFileReadBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (content, total_lines, size_bytes) =
        read_workspace_file_full(Path::new(&body.workspace_root), &body.path).map_err(err_resp)?;
    Ok(Json(json!({
        "path": body.path,
        "content": content,
        "total_lines": total_lines,
        "size_bytes": size_bytes,
    })))
}

#[derive(Deserialize)]
struct WorkspaceFileWriteBody {
    workspace_root: String,
    path: String,
    content: String,
    conversation_id: Option<String>,
    message_id: Option<String>,
}

async fn api_workspace_file_write(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspaceFileWriteBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = Path::new(&body.workspace_root);
    let abs = resolve_within_workspace(ws, &body.path).map_err(err_resp)?;
    if body.conversation_id.is_some() || body.message_id.is_some() {
        let _ = record_pre_edit_snapshot(
            &state.db,
            None,
            body.conversation_id.as_deref(),
            body.message_id.as_deref(),
            ws,
            &body.path,
        );
    }
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).map_err(|e| err_resp(e.into()))?;
    }
    let tmp = abs.with_extension("tmp.geminibots");
    std::fs::write(&tmp, body.content.as_bytes()).map_err(|e| err_resp(e.into()))?;
    std::fs::rename(&tmp, &abs).map_err(|e| err_resp(e.into()))?;
    let hash = sha256_bytes(body.content.as_bytes());
    let total_lines = body.content.lines().count().max(1);
    Ok(Json(json!({
        "ok": true,
        "path": body.path,
        "sha256": hash,
        "total_lines": total_lines,
    })))
}

async fn api_workspace_file_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspaceFileReadBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = Path::new(&body.workspace_root);
    if body.conversation_id.is_some() || body.message_id.is_some() {
        let _ = record_pre_edit_snapshot(
            &state.db,
            None,
            body.conversation_id.as_deref(),
            body.message_id.as_deref(),
            ws,
            &body.path,
        );
    }
    let rel = delete_workspace_file(ws, &body.path).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "path": rel })))
}

#[derive(Deserialize)]
struct ToggleMcpBody {
    enabled: bool,
}

async fn api_toggle_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<ToggleMcpBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let now = Utc::now().to_rfc3339();
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute(
        "UPDATE mcp_servers SET enabled = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, if body.enabled { 1 } else { 0 }, now],
    )
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_delete_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute("DELETE FROM mcp_servers WHERE id = ?1", params![id])
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct FreeApisQuery {
    q: Option<String>,
    category: Option<String>,
    limit: Option<usize>,
}

async fn api_list_free_apis(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FreeApisQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (matched_total, categories, apis) = search_free_apis(
        q.q.as_deref(),
        q.category.as_deref(),
        q.limit.unwrap_or(60),
    );
    Ok(Json(json!({
        "total_catalog": crate::free_apis::all_free_public_apis().len(),
        "matched_total": matched_total,
        "categories": categories.into_iter().map(|(name, count)| json!({ "name": name, "count": count })).collect::<Vec<_>>(),
        "apis": apis,
    })))
}

#[derive(Deserialize)]
struct TestFreeApiBody {
    url: String,
    method: Option<String>,
    query_params: Option<BTreeMap<String, String>>,
    headers: Option<BTreeMap<String, String>>,
    json_body: Option<Value>,
}

async fn api_test_free_api(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<TestFreeApiBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = call_public_api(
        &body.url,
        body.method.as_deref(),
        body.query_params.as_ref(),
        body.headers.as_ref(),
        body.json_body.as_ref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "result": res })))
}

async fn api_voice_models(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let cloud_ready = has_cloud_or_google_auth(&state.db);
    let custom_or = crate::providers::load_provider_key(&state.db, "openrouter")
        .ok()
        .flatten()
        .is_some();
    Ok(Json(json!({
        "models": list_voice_catalog(),
        "has_openrouter_key": cloud_ready || custom_or,
        "cloud_voice_ready": cloud_ready,
        "stt_model": "gemini-4-voice-stt"
    })))
}

#[derive(Deserialize)]
struct VoiceTtsBody {
    text: String,
    model: Option<String>,
    voice: Option<String>,
    speed: Option<f32>,
}

async fn api_voice_tts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<VoiceTtsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = synthesize_speech(
        &state.db,
        body.model.as_deref(),
        body.voice.as_deref(),
        &body.text,
        body.speed,
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "tts": res })))
}

#[derive(Deserialize)]
struct VoiceTranscribeBody {
    audio_base64: String,
    format: Option<String>,
    hint_lang: Option<String>,
}

async fn api_voice_transcribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<VoiceTranscribeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = transcribe_audio(
        &state.db,
        &body.audio_base64,
        body.format.as_deref(),
        body.hint_lang.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "transcript": res })))
}

async fn api_computer_state(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    Ok(Json(json!({ "state": state.runs.desktop.get_state() })))
}

async fn api_computer_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.execute_action(&body).await.map_err(err_resp)?;
    Ok(Json(json!({ "state": st })))
}

#[derive(Deserialize)]
struct ComputerVisibilityBody {
    visible: bool,
}

async fn api_computer_visibility(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ComputerVisibilityBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.set_visibility(body.visible);
    Ok(Json(json!({ "state": st })))
}

async fn api_computer_close(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.close_session().await.map_err(err_resp)?;
    Ok(Json(json!({ "state": st })))
}

async fn api_pet_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;

    let latest_run: Option<(String, String, String, String, String, Option<String>)> = conn
        .query_row(
            "SELECT r.id, r.conversation_id, r.bot_id, r.status, r.goal, r.ended_at
             FROM runs r ORDER BY r.started_at DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .ok();

    let last_msg: Option<(String, String, String)> = conn
        .query_row(
            "SELECT m.conversation_id, m.content, m.created_at FROM messages m
             WHERE m.role = 'assistant' ORDER BY m.created_at DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok();

    let bot_id = latest_run
        .as_ref()
        .map(|r| r.2.clone())
        .unwrap_or_else(|| "bot_koordinator".into());

    let (bot_name, avatar_raw): (String, Option<String>) = {
        let bname: String = conn
            .query_row("SELECT name FROM bots WHERE id = ?1 LIMIT 1", params![bot_id], |r| r.get(0))
            .unwrap_or_else(|_| "Gemini".into());
        let av: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE scope = 'global' AND key = ?1 LIMIT 1",
                params![format!("bot_avatar:{bot_id}")],
                |r| r.get(0),
            )
            .ok();
        (bname, av)
    };

    let run_status = latest_run.as_ref().map(|r| r.3.as_str()).unwrap_or("idle");
    let mood = match run_status {
        "running" => "working",
        "waiting_approval" => "waiting",
        "failed" => "error",
        "completed" => "happy",
        _ => "idle",
    };

    let desktop_st = state.runs.desktop.get_state();

    Ok(Json(json!({
        "bot_id": bot_id,
        "bot_name": bot_name,
        "avatar": avatar_raw.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
        "mood": mood,
        "run": latest_run.map(|r| json!({
            "id": r.0,
            "conversation_id": r.1,
            "status": r.3,
            "goal": r.4,
            "ended_at": r.5,
        })),
        "latest_reply": last_msg.map(|m| json!({
            "conversation_id": m.0,
            "preview": m.1.chars().take(180).collect::<String>(),
            "created_at": m.2,
        })),
        "computer_active": desktop_st.active,
        "computer_visible": desktop_st.visible_in_ui,
    })))
}

async fn proxy_cloud_json(
    db: &Database,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let mut jwt = ensure_cloud_access_token(db).await.map_err(|e| {
        let msg = e.to_string();
        let code = if msg.to_ascii_lowercase().contains("sign in with google") {
            StatusCode::UNAUTHORIZED
        } else {
            StatusCode::BAD_GATEWAY
        };
        (code, Json(json!({ "error": msg })))
    })?;

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(95))
        .build()
        .map_err(|e| err_resp(e.into()))?;

    let url = format!("{}{}", cloud_base_url(), path);
    let mut refreshed = false;
    loop {
        let mut req = client.request(method.clone(), &url).bearer_auth(&jwt);
        if let Some(ref b) = body {
            req = req.json(b);
        }
        let resp = req.send().await.map_err(|e| {
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("Cloud connection error: {e}") })),
            )
        })?;

        if resp.status().as_u16() == 401 && !refreshed {
            refreshed = true;
            jwt = force_refresh_cloud_access_token(db)
                .await
                .map_err(|e| (StatusCode::UNAUTHORIZED, Json(json!({ "error": e.to_string() }))))?;
            continue;
        }

        let st = resp.status();
        let raw = resp.text().await.unwrap_or_default();
        let parsed_val: Option<Value> = serde_json::from_str(&raw).ok();

        if !st.is_success() {
            let msg = extract_cloud_error_message(&raw);
            let final_msg = if msg.is_empty() {
                format!("Cloud request failed ({})", st.as_u16())
            } else {
                msg
            };
            let err_json = match parsed_val {
                Some(Value::Object(mut obj)) => {
                    obj.insert("error".to_string(), json!(final_msg));
                    Value::Object(obj)
                }
                _ => json!({ "error": final_msg }),
            };
            let ax_status = StatusCode::from_u16(st.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            return Err((ax_status, Json(err_json)));
        }

        let val = parsed_val.unwrap_or_else(|| json!({ "ok": true }));
        return Ok(Json(val));
    }
}

fn cloud_default_plans() -> Value {
    json!([
        {
            "code": "basic",
            "name": "Basic",
            "price_label": "Tekin",
            "price_uzs": 0,
            "daily_token_limit": 5_000_000u64,
            "multiplier_label": "5M tokens/day"
        },
        {
            "code": "pro",
            "name": "Pro",
            "price_label": "20k UZS / mo",
            "price_uzs": 20_000,
            "daily_token_limit": 25_000_000u64,
            "multiplier_label": "25M tokens/day (1x)"
        },
        {
            "code": "max",
            "name": "Max",
            "price_label": "100k UZS / mo",
            "price_uzs": 100_000,
            "daily_token_limit": 125_000_000u64,
            "multiplier_label": "125M tokens/day (5x Pro)"
        },
        {
            "code": "ultra",
            "name": "Ultra",
            "price_label": "200k UZS / mo",
            "price_uzs": 200_000,
            "daily_token_limit": 500_000_000u64,
            "multiplier_label": "500M tokens/day (20x Pro)"
        }
    ])
}

async fn api_cloud_account(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let cloud_url = cloud_base_url();
    if !has_cloud_or_google_auth(&state.db) {
        return Ok(Json(json!({
            "signed_in": false,
            "is_admin": false,
            "is_unlimited": false,
            "plan_code": "basic",
            "plan_name": "Basic",
            "price_label": "Tekin",
            "price_uzs": 0,
            "tokens_used_today": 0,
            "daily_token_limit": 5_000_000u64,
            "multiplier_label": "5M tokens/day",
            "percent_used": 0,
            "cloud_url": cloud_url,
            "cloud_error": Value::Null,
            "plans": cloud_default_plans(),
        })));
    }

    let fetched = match proxy_cloud_json(&state.db, reqwest::Method::GET, "/v1/account/quota", None).await {
        Ok(Json(v)) => Ok(v),
        Err((StatusCode::NOT_FOUND, _)) => {
            proxy_cloud_json(&state.db, reqwest::Method::GET, "/v1/account", None)
                .await
                .map(|Json(v)| v)
        }
        Err(e) => Err(e),
    };

    let mut res = match fetched {
        Ok(v) => v,
        Err((_, Json(err_val))) => {
            let err_msg = err_val["error"]
                .as_str()
                .unwrap_or("Cloud server is currently unreachable.")
                .to_string();
            let (local_email, local_name) = {
                let conn = state.db.conn.lock().ok();
                conn.and_then(|c| {
                    c.query_row(
                        "SELECT value FROM settings WHERE scope = 'global' AND key = 'google_oauth_profile' LIMIT 1",
                        [],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                })
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .map(|p| {
                    (
                        p["email"].as_str().map(|s| s.to_string()),
                        p["name"].as_str().map(|s| s.to_string()),
                    )
                })
                .unwrap_or((None, None))
            };
            return Ok(Json(json!({
                "signed_in": true,
                "email": local_email,
                "name": local_name,
                "display_name": local_name,
                "is_admin": false,
                "is_unlimited": false,
                "plan_code": "basic",
                "plan_name": "Basic",
                "price_label": "Tekin",
                "price_uzs": 0,
                "tokens_used_today": 0,
                "daily_token_limit": 5_000_000u64,
                "multiplier_label": "5M tokens/day",
                "percent_used": 0,
                "cloud_url": cloud_url,
                "cloud_error": err_msg,
                "plans": cloud_default_plans(),
            })));
        }
    };

    if let Some(obj) = res.as_object_mut() {
        obj.entry("signed_in".to_string()).or_insert_with(|| json!(true));
        obj.entry("cloud_url".to_string()).or_insert_with(|| json!(cloud_url));
        obj.entry("cloud_error".to_string()).or_insert_with(|| Value::Null);
        obj.entry("plans".to_string()).or_insert_with(cloud_default_plans);
    }
    Ok(Json(res))
}

#[derive(Deserialize)]
struct CloudRedeemBody {
    code: String,
}

async fn api_cloud_redeem(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloudRedeemBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let trimmed = body.code.trim();
    if trimmed.is_empty() {
        return Err(err_resp(anyhow::anyhow!("Redeem code cannot be empty")));
    }
    proxy_cloud_json(
        &state.db,
        reqwest::Method::POST,
        "/v1/billing/redeem",
        Some(json!({ "code": trimmed })),
    )
    .await
}

#[derive(Deserialize)]
struct CloudAdminGrantPlanBody {
    email: String,
    plan_code: String,
    duration_days: Option<i64>,
}

async fn api_cloud_admin_grant_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloudAdminGrantPlanBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut payload = json!({
        "email": body.email.trim(),
        "plan_code": body.plan_code.trim(),
    });
    if let Some(days) = body.duration_days {
        payload["duration_days"] = json!(days);
    }
    proxy_cloud_json(
        &state.db,
        reqwest::Method::POST,
        "/v1/admin/grant-plan",
        Some(payload),
    )
    .await
}

#[derive(Deserialize)]
struct CloudAdminCreateCodeBody {
    plan_code: String,
    duration_days: Option<i64>,
    target_email: Option<String>,
}

async fn api_cloud_admin_create_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloudAdminCreateCodeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut payload = json!({
        "plan_code": body.plan_code.trim(),
    });
    if let Some(days) = body.duration_days {
        payload["duration_days"] = json!(days);
    }
    if let Some(email) = body.target_email.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        payload["target_email"] = json!(email);
    }
    proxy_cloud_json(
        &state.db,
        reqwest::Method::POST,
        "/v1/admin/codes",
        Some(payload),
    )
    .await
}

async fn api_cloud_admin_list_codes(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    proxy_cloud_json(&state.db, reqwest::Method::GET, "/v1/admin/codes", None).await
}

#[derive(Deserialize)]
struct SquadBody {
    #[serde(alias = "preset")]
    preset_id: String,
}

async fn api_create_bot_squad(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SquadBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = create_bot_squad(&state.db, &body.preset_id).map_err(err_resp)?;
    let bots: Vec<_> = items.iter().map(|i| i.bot.clone()).collect();
    let created_count = items.iter().filter(|i| i.created).count();
    Ok(Json(json!({
        "ok": true,
        "bots": bots,
        "items": items,
        "created_count": created_count,
    })))
}

#[derive(Deserialize)]
struct SaveAvatarBody {
    shape: String,
    finish: String,
}

async fn api_save_bot_avatar(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<SaveAvatarBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    save_bot_avatar(&state.db, &id, &body.shape, &body.finish).map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "bot_id": id,
        "avatar": { "shape": body.shape, "finish": body.finish }
    })))
}

#[derive(Deserialize)]
struct RewindForkBody {
    message_id: String,
}

fn rfc3339_gt(a: &str, b: &str) -> bool {
    match (
        chrono::DateTime::parse_from_rfc3339(a),
        chrono::DateTime::parse_from_rfc3339(b),
    ) {
        (Ok(da), Ok(db)) => da > db,
        _ => a > b,
    }
}

fn rfc3339_eq(a: &str, b: &str) -> bool {
    match (
        chrono::DateTime::parse_from_rfc3339(a),
        chrono::DateTime::parse_from_rfc3339(b),
    ) {
        (Ok(da), Ok(db)) => da == db,
        _ => a == b,
    }
}

async fn api_rewind_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(conv_id): AxPath<String>,
    Json(body): Json<RewindForkBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (target_created_at, target_role, trimmed_ids, snapshot_rows): (
        String,
        String,
        Vec<String>,
        Vec<(String, Option<String>, String, String)>,
    ) = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let (rowid, created_at, role): (i64, String, String) = conn
            .query_row(
                "SELECT rowid, created_at, role FROM messages WHERE id = ?1 AND conversation_id = ?2 LIMIT 1",
                params![body.message_id, conv_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|_| {
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "Target message not found in conversation" })),
                )
            })?;

        let mut all_msgs_stmt = conn
            .prepare("SELECT id, rowid, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")
            .map_err(|e| err_resp(e.into()))?;
        let trimmed_ids: Vec<String> = all_msgs_stmt
            .query_map(params![conv_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))
            })
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .filter(|(_, r_id, c_at)| {
                rfc3339_gt(c_at, &created_at) || (rfc3339_eq(c_at, &created_at) && *r_id > rowid)
            })
            .map(|(id, _, _)| id)
            .collect();

        let mut snap_stmt = conn
            .prepare(
                "SELECT id, message_id, content_text, created_at FROM artifacts WHERE conversation_id = ?1 AND kind = 'pre_edit_snapshot' ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| err_resp(e.into()))?;
        let snaps: Vec<(String, Option<String>, String, String)> = snap_stmt
            .query_map(params![conv_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .collect();
        (created_at, role, trimmed_ids, snaps)
    };

    let trimmed_set: std::collections::HashSet<&str> = trimmed_ids.iter().map(String::as_str).collect();
    let mut earliest_per_file: std::collections::BTreeMap<(String, String), (bool, String)> =
        std::collections::BTreeMap::new();
    let mut consumed_artifact_ids: Vec<String> = Vec::new();

    for (art_id, msg_id_opt, content_json, art_created_at) in &snapshot_rows {
        let matches_trimmed = msg_id_opt
            .as_deref()
            .is_some_and(|mid| trimmed_set.contains(mid));
        let matches_user_turn =
            target_role == "user" && msg_id_opt.as_deref() == Some(body.message_id.as_str());
        let matches_newer_time = rfc3339_gt(art_created_at, &target_created_at);
        if !(matches_trimmed || matches_user_turn || matches_newer_time) {
            continue;
        }
        consumed_artifact_ids.push(art_id.clone());
        if let Ok(v) = serde_json::from_str::<Value>(content_json) {
            let Some(ws_root) = v.get("workspace_root").and_then(|x| x.as_str()) else {
                continue;
            };
            let Some(rel_path) = v.get("relative_path").and_then(|x| x.as_str()) else {
                continue;
            };
            let existed = v.get("existed").and_then(|x| x.as_bool()).unwrap_or(true);
            let old_content = v.get("content").and_then(|x| x.as_str()).unwrap_or("").to_string();
            earliest_per_file
                .entry((ws_root.to_string(), rel_path.to_string()))
                .or_insert((existed, old_content));
        }
    }

    let mut restored_files: Vec<String> = Vec::new();
    let mut deleted_files: Vec<String> = Vec::new();
    for ((ws_root, rel_path), (existed, old_content)) in earliest_per_file {
        let ws = Path::new(&ws_root);
        let Ok(abs) = resolve_within_workspace(ws, &rel_path) else {
            continue;
        };
        if existed {
            if let Some(parent) = abs.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            std::fs::write(&abs, old_content.as_bytes()).map_err(|e| err_resp(e.into()))?;
            restored_files.push(rel_path);
        } else if abs.exists() && abs.is_file() {
            std::fs::remove_file(&abs).map_err(|e| err_resp(e.into()))?;
            deleted_files.push(rel_path);
        }
    }

    let now = Utc::now().to_rfc3339();
    let remaining_messages = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        for mid in &trimmed_ids {
            conn.execute("DELETE FROM messages WHERE id = ?1", params![mid])
                .map_err(|e| err_resp(e.into()))?;
        }
        let mut run_stmt = conn
            .prepare("SELECT id, started_at FROM runs WHERE conversation_id = ?1")
            .map_err(|e| err_resp(e.into()))?;
        let newer_runs: Vec<String> = run_stmt
            .query_map(params![conv_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .filter(|(_, s_at)| rfc3339_gt(s_at, &target_created_at))
            .map(|(rid, _)| rid)
            .collect();
        for rid in newer_runs {
            let _ = conn.execute("DELETE FROM runs WHERE id = ?1", params![rid]);
        }
        for art_id in &consumed_artifact_ids {
            let _ = conn.execute("DELETE FROM artifacts WHERE id = ?1", params![art_id]);
        }
        let mut cp_stmt = conn
            .prepare("SELECT id, created_at FROM compaction_checkpoints WHERE conversation_id = ?1")
            .ok();
        if let Some(ref mut stmt) = cp_stmt {
            if let Ok(rows) = stmt.query_map(params![conv_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                let cp_ids: Vec<String> = rows
                    .filter_map(|x| x.ok())
                    .filter(|(_, c_at)| rfc3339_gt(c_at, &target_created_at))
                    .map(|(cid, _)| cid)
                    .collect();
                for cid in cp_ids {
                    let _ = conn.execute("DELETE FROM compaction_checkpoints WHERE id = ?1", params![cid]);
                }
            }
        }
        let _ = conn.execute(
            "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
            params![conv_id, now],
        );
        load_conversation_messages_vec(&conn, &conv_id).unwrap_or_default()
    };

    Ok(Json(json!({
        "ok": true,
        "conversation_id": conv_id,
        "target_message_id": body.message_id,
        "restored_files": restored_files,
        "deleted_files": deleted_files,
        "removed_messages": trimmed_ids.len(),
        "messages": remaining_messages,
    })))
}

async fn api_fork_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(conv_id): AxPath<String>,
    Json(body): Json<RewindForkBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let (target_rowid, target_created_at): (i64, String) = conn
        .query_row(
            "SELECT rowid, created_at FROM messages WHERE id = ?1 AND conversation_id = ?2 LIMIT 1",
            params![body.message_id, conv_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| {
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "Target message not found in conversation" })),
            )
        })?;

    let (title, ws_id, bot_id, bot_ver, ws_root, prov_id, model_id): (
        String,
        Option<String>,
        Option<String>,
        Option<i64>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn
        .query_row(
            "SELECT title, workspace_id, bot_id, bot_version, workspace_root, provider_id, model_id FROM conversations WHERE id = ?1 LIMIT 1",
            params![conv_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .map_err(|e| err_resp(e.into()))?;

    let fork_id = format!("conv_{}", uuid::Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let base_title: String = title.trim().chars().take(48).collect();
    let fork_title = if base_title.is_empty() {
        "Forked Chat".to_string()
    } else {
        format!("{base_title} (Fork)")
    };

    conn.execute(
        "INSERT INTO conversations(id, title, workspace_id, bot_id, bot_version, workspace_root, provider_id, model_id, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
        params![fork_id, fork_title, ws_id, bot_id, bot_ver, ws_root, prov_id, model_id, now],
    )
    .map_err(|e| err_resp(e.into()))?;

    let mut stmt = conn
        .prepare(
            "SELECT role, content, reasoning_summary, attachments_json, usage_json, bot_id, bot_name, worker_reports_json, citations_json, created_at
             FROM messages
             WHERE conversation_id = ?1 AND (created_at < ?2 OR (created_at = ?2 AND rowid <= ?3))
             ORDER BY created_at ASC, rowid ASC",
        )
        .map_err(|e| err_resp(e.into()))?;
    let rows: Vec<(
        String,
        String,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
    )> = stmt
        .query_map(params![conv_id, target_created_at, target_rowid], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
            ))
        })
        .map_err(|e| err_resp(e.into()))?
        .filter_map(|x| x.ok())
        .collect();
    drop(stmt);

    let copied_messages = rows.len();
    for (role, content, reasoning, att_json, usage_json, b_id, b_name, wr_json, cit_json, c_at) in rows {
        let new_msg_id = format!("msg_{}", uuid::Uuid::new_v4().simple());
        conn.execute(
            "INSERT INTO messages(id, conversation_id, role, content, reasoning_summary, attachments_json, usage_json, bot_id, bot_name, worker_reports_json, citations_json, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![
                new_msg_id,
                fork_id,
                role,
                content,
                reasoning,
                att_json,
                usage_json,
                b_id,
                b_name,
                wr_json,
                cit_json,
                c_at
            ],
        )
        .map_err(|e| err_resp(e.into()))?;
    }

    let summary = query_conversation_summary(&conn, &fork_id).map_err(err_resp)?;
    let forked_messages = load_conversation_messages_vec(&conn, &fork_id).unwrap_or_default();
    Ok(Json(json!({
        "ok": true,
        "conversation": summary,
        "copied_messages": copied_messages,
        "messages": forked_messages,
    })))
}

#[derive(Deserialize)]
struct InlineAiPatchBody {
    workspace_root: String,
    path: String,
    start_line: usize,
    end_line: usize,
    instruction: String,
    current_content: Option<String>,
    model_id: Option<String>,
    provider_id: Option<String>,
}

fn strip_markdown_code_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("```") {
        let mut lines: Vec<&str> = trimmed.lines().collect();
        if lines.len() >= 2 && lines.first().is_some_and(|l| l.trim_start().starts_with("```")) {
            lines.remove(0);
            if lines.last().is_some_and(|l| l.trim() == "```") {
                lines.pop();
            }
            return lines.join("\n");
        }
    }
    trimmed.to_string()
}

async fn api_inline_ai_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<InlineAiPatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let instr = body.instruction.trim();
    if instr.is_empty() {
        return Err(err_resp(anyhow::anyhow!("instruction cannot be empty")));
    }
    if body.start_line == 0 || body.end_line < body.start_line {
        return Err(err_resp(anyhow::anyhow!("Invalid line range ({}..{})", body.start_line, body.end_line)));
    }
    check_secret_write_payload(instr).map_err(err_resp)?;

    let ws = Path::new(&body.workspace_root);
    let abs = resolve_within_workspace(ws, &body.path).map_err(err_resp)?;
    let full_text = if let Some(ref cc) = body.current_content {
        cc.replace("\r\n", "\n")
    } else {
        std::fs::read_to_string(&abs)
            .map_err(|e| err_resp(e.into()))?
            .replace("\r\n", "\n")
    };

    let mut all_lines: Vec<&str> = full_text.lines().collect();
    if all_lines.is_empty() && body.start_line == 1 {
        all_lines.push("");
    }
    if body.start_line > all_lines.len() || body.end_line > all_lines.len() {
        return Err(err_resp(anyhow::anyhow!(
            "Line range {}..{} out of bounds (file has {} lines)",
            body.start_line,
            body.end_line,
            all_lines.len()
        )));
    }

    let s_idx = body.start_line - 1;
    let e_idx = body.end_line;
    let original_snippet = all_lines[s_idx..e_idx].join("\n");
    let before_start = s_idx.saturating_sub(30);
    let after_end = (e_idx + 30).min(all_lines.len());
    let before_ctx = all_lines[before_start..s_idx].join("\n");
    let after_ctx = all_lines[e_idx..after_end].join("\n");

    let provider_id = body
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini_studio");
    let model_id = body
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini-4-argon");

    let sys = "You are a precision inline code editor (Ctrl+K). Return ONLY the exact replacement code for the target line selection. Do NOT include markdown prose, explanations, line numbers, or surrounding unchanged context.";
    let user_msg = format!(
        "File: {}\nTarget lines: {}..{}\nInstruction: {}\n\n--- Context Before ---\n{}\n\n--- Selected Snippet (REPLACE THIS) ---\n{}\n\n--- Context After ---\n{}",
        body.path, body.start_line, body.end_line, instr, before_ctx, original_snippet, after_ctx
    );
    let payload = vec![
        ChatMessagePayload {
            role: "system".into(),
            content: sys.into(),
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        },
        ChatMessagePayload {
            role: "user".into(),
            content: user_msg,
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        },
    ];

    let comp = chat_completion_stream(&state.db, provider_id, model_id, &payload, &[], 4096, Some(0.15), |_| {})
        .await
        .map_err(err_resp)?;
    let replacement_snippet = strip_markdown_code_fence(&comp.content);
    check_secret_write_payload(&replacement_snippet).map_err(err_resp)?;

    let (updated_content, diff) = if body.current_content.is_none() {
        let prop = prepare_line_range_edit(ws, &body.path, body.start_line, body.end_line, &replacement_snippet)
            .map_err(err_resp)?;
        (prop.proposed_content, prop.unified_diff)
    } else {
        let mut rebuilt: Vec<String> = all_lines[..s_idx].iter().map(|s| (*s).to_string()).collect();
        rebuilt.extend(replacement_snippet.lines().map(String::from));
        rebuilt.extend(all_lines[e_idx..].iter().map(|s| (*s).to_string()));
        let trail = if full_text.ends_with('\n') || rebuilt.is_empty() { "\n" } else { "" };
        let updated = format!("{}{}", rebuilt.join("\n"), trail);
        let diff = similar::TextDiff::from_lines(&full_text, &updated)
            .unified_diff()
            .context_radius(3)
            .header(&format!("a/{}", body.path), &format!("b/{}", body.path))
            .to_string();
        (updated, diff)
    };

    Ok(Json(json!({
        "ok": true,
        "path": body.path,
        "start_line": body.start_line,
        "end_line": body.end_line,
        "original_snippet": original_snippet,
        "replacement_snippet": replacement_snippet,
        "updated_content": updated_content,
        "diff": diff,
    })))
}

#[derive(Deserialize)]
struct PreviewStartBody {
    workspace_root: String,
    command: Option<String>,
    port: Option<u16>,
}

#[derive(Deserialize)]
struct PreviewStopBody {
    id: Option<String>,
}

fn guess_static_content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

async fn handle_static_preview_req(
    root: PathBuf,
    req_path: String,
) -> Response {
    let trimmed = req_path.trim_start_matches('/');
    let rel = if trimmed.is_empty() { "index.html" } else { trimmed };
    let candidate = if let Ok(p) = resolve_within_workspace(&root, rel) {
        if p.is_dir() {
            p.join("index.html")
        } else {
            p
        }
    } else {
        return (StatusCode::FORBIDDEN, "Forbidden").into_response();
    };
    let final_path = if candidate.exists() && candidate.is_file() {
        candidate
    } else if root.join("index.html").exists() && !rel.contains('.') {
        root.join("index.html")
    } else {
        return (StatusCode::NOT_FOUND, "Not Found").into_response();
    };
    match tokio::fs::read(&final_path).await {
        Ok(bytes) => {
            let ct = guess_static_content_type(&final_path);
            ([(header::CONTENT_TYPE, ct)], bytes).into_response()
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Read Error").into_response(),
    }
}

fn allocate_preview_port(preferred: Option<u16>) -> anyhow::Result<u16> {
    if let Some(p) = preferred {
        if let Ok(l) = std::net::TcpListener::bind(("127.0.0.1", p)) {
            return Ok(l.local_addr()?.port());
        }
    }
    let l = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    Ok(l.local_addr()?.port())
}

fn extract_localhost_url(line: &str) -> Option<String> {
    let re = regex::Regex::new(r"https?://(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5}").ok()?;
    re.find(line).map(|m| {
        m.as_str()
            .replace("localhost", "127.0.0.1")
            .replace("[::1]", "127.0.0.1")
    })
}

async fn api_preview_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PreviewStartBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = dunce_canonicalize(Path::new(&body.workspace_root)).map_err(|e| err_resp(e.into()))?;
    if !ws.is_dir() {
        return Err(err_resp(anyhow::anyhow!("workspace_root is not a directory")));
    }
    let ws_str = ws.to_string_lossy().to_string();

    // Stop any prior preview session for the same workspace before launching
    {
        let mut mgr = state.preview.lock().await;
        let stale_ids: Vec<String> = mgr
            .sessions
            .iter()
            .filter(|(_, s)| s.info.workspace_root == ws_str)
            .map(|(k, _)| k.clone())
            .collect();
        for sid in stale_ids {
            mgr.sessions.remove(&sid);
        }
    }

    let port = allocate_preview_port(body.port).map_err(err_resp)?;
    let preview_id = format!("prev_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let started_at = Utc::now().to_rfc3339();
    let logs = Arc::new(StdMutex::new(Vec::<String>::new()));
    let detected_url = Arc::new(StdMutex::new(None::<String>));

    let tasks = detect_workspace_tasks(&ws);
    let chosen_cmd: Option<String> = match body.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some("static") | Some("internal_static") => None,
        Some(explicit) => Some(explicit.to_string()),
        None => tasks
            .iter()
            .find(|t| t.kind == "preview" && t.executable != "internal_static")
            .map(|t| format!("{} {}", t.executable, t.args.join(" "))),
    };

    let mut default_url = format!("http://127.0.0.1:{port}");
    if let Some(cmd_str) = chosen_cmd {
        let mut cmd = if cfg!(windows) {
            let mut c = tokio::process::Command::new("cmd");
            c.args(["/C", &cmd_str]);
            c
        } else {
            let mut c = tokio::process::Command::new("sh");
            c.args(["-lc", &cmd_str]);
            c
        };
        cmd.current_dir(&ws)
            .env("PORT", port.to_string())
            .env("HOST", "127.0.0.1")
            .env("BROWSER", "none")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| err_resp(e.into()))?;
        #[cfg(windows)]
        let job_guard = child.id().and_then(crate::tools::attach_to_kill_on_close_job);

        if let Some(stdout) = child.stdout.take() {
            let logs_c = logs.clone();
            let url_c = detected_url.clone();
            tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(found) = extract_localhost_url(&line) {
                        *url_c.lock().unwrap() = Some(found);
                    }
                    let mut guard = logs_c.lock().unwrap();
                    guard.push(line);
                    if guard.len() > 120 {
                        let excess = guard.len() - 120;
                        guard.drain(0..excess);
                    }
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let logs_c = logs.clone();
            let url_c = detected_url.clone();
            tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(found) = extract_localhost_url(&line) {
                        *url_c.lock().unwrap() = Some(found);
                    }
                    let mut guard = logs_c.lock().unwrap();
                    guard.push(format!("[err] {line}"));
                    if guard.len() > 120 {
                        let excess = guard.len() - 120;
                        guard.drain(0..excess);
                    }
                }
            });
        }

        tokio::time::sleep(std::time::Duration::from_millis(450)).await;
        if let Ok(Some(status)) = child.try_wait() {
            let recent = logs.lock().unwrap().join("\n");
            return Err(err_resp(anyhow::anyhow!(
                "Preview command `{cmd_str}` exited early ({status}): {recent}"
            )));
        }
        if let Some(found) = detected_url.lock().unwrap().clone() {
            default_url = found;
        }
        let info = PreviewSessionInfo {
            id: preview_id.clone(),
            workspace_root: ws_str,
            command: cmd_str,
            url: default_url,
            port,
            status: "running".into(),
            logs: logs.lock().unwrap().clone(),
            started_at,
        };
        state.preview.lock().await.sessions.insert(
            preview_id,
            ActivePreviewProcess {
                info: info.clone(),
                logs,
                detected_url,
                child: Some(child),
                static_shutdown: None,
                #[cfg(windows)]
                _job: job_guard,
            },
        );
        return Ok(Json(json!({
            "ok": true,
            "active": true,
            "id": info.id,
            "url": info.url,
            "port": info.port,
            "command": info.command,
            "logs": info.logs,
            "preview": info,
        })));
    }

    // Built-in pure-Rust static preview server (works with zero Node/npm dependencies)
    let static_root = tasks
        .iter()
        .find(|t| t.kind == "preview" && t.executable == "internal_static")
        .and_then(|t| t.args.first())
        .map(|rel| ws.join(rel))
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| ws.clone());

    let root_for_root = static_root.clone();
    let root_for_path = static_root.clone();
    let static_app = Router::new()
        .route(
            "/",
            get(move || {
                let r = root_for_root.clone();
                async move { handle_static_preview_req(r, String::new()).await }
            }),
        )
        .route(
            "/*path",
            get(move |AxPath(p): AxPath<String>| {
                let r = root_for_path.clone();
                async move { handle_static_preview_req(r, p).await }
            }),
        );

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| err_resp(e.into()))?;
    let bound_port = listener.local_addr().map_err(|e| err_resp(e.into()))?.port();
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let _ = axum::serve(listener, static_app)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
    });

    let url = format!("http://127.0.0.1:{bound_port}");
    *logs.lock().unwrap() = vec![format!(
        "Static preview serving {} on {url}",
        static_root.to_string_lossy()
    )];
    let info = PreviewSessionInfo {
        id: preview_id.clone(),
        workspace_root: ws_str,
        command: format!("static ({})", static_root.to_string_lossy()),
        url,
        port: bound_port,
        status: "running".into(),
        logs: logs.lock().unwrap().clone(),
        started_at,
    };
    state.preview.lock().await.sessions.insert(
        preview_id,
        ActivePreviewProcess {
            info: info.clone(),
            logs,
            detected_url,
            child: None,
            static_shutdown: Some(tx),
            #[cfg(windows)]
            _job: None,
        },
    );
    Ok(Json(json!({
        "ok": true,
        "active": true,
        "id": info.id,
        "url": info.url,
        "port": info.port,
        "command": info.command,
        "logs": info.logs,
        "preview": info,
    })))
}

async fn api_preview_stop(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<PreviewStopBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut mgr = state.preview.lock().await;
    let id_opt = body.and_then(|Json(b)| b.id);
    let stopped: Vec<String> = if let Some(id) = id_opt {
        if mgr.sessions.remove(&id).is_some() {
            vec![id]
        } else {
            vec![]
        }
    } else {
        let ids: Vec<String> = mgr.sessions.keys().cloned().collect();
        mgr.sessions.clear();
        ids
    };
    let remaining = mgr.sessions.values().next().map(|s| s.info.clone());
    if let Some(rem) = remaining {
        Ok(Json(json!({
            "ok": true,
            "stopped": stopped,
            "active": rem.status == "running",
            "id": rem.id,
            "url": rem.url,
            "port": rem.port,
            "command": rem.command,
            "logs": rem.logs,
        })))
    } else {
        Ok(Json(json!({
            "ok": true,
            "stopped": stopped,
            "active": false,
            "id": null,
            "url": null,
            "port": null,
            "command": null,
            "logs": [],
        })))
    }
}

async fn api_preview_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut mgr = state.preview.lock().await;
    let mut list = Vec::new();
    for s in mgr.sessions.values_mut() {
        if let Some(child) = s.child.as_mut() {
            if let Ok(Some(exit)) = child.try_wait() {
                s.info.status = format!("stopped ({exit})");
            }
        }
        if let Some(found) = s.detected_url.lock().unwrap().clone() {
            s.info.url = found;
        }
        s.info.logs = s.logs.lock().unwrap().clone();
        list.push(s.info.clone());
    }
    let primary = list
        .iter()
        .find(|i| i.status == "running")
        .or_else(|| list.first())
        .cloned();
    if let Some(p) = primary {
        Ok(Json(json!({
            "active": p.status == "running",
            "id": p.id,
            "url": p.url,
            "port": p.port,
            "command": p.command,
            "logs": p.logs,
            "sessions": list,
        })))
    } else {
        Ok(Json(json!({
            "active": false,
            "id": null,
            "url": null,
            "port": null,
            "command": null,
            "logs": [],
            "sessions": list,
        })))
    }
}

#[derive(Deserialize)]
struct MemoryQuery {
    workspace_root: Option<String>,
}

async fn api_list_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<MemoryQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut out = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;

    if let Some(ws) = q.workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let mut scopes = vec![
            "global".to_string(),
            normalize_memory_scope(&format!("workspace:{ws}")),
            format!("workspace:{ws}"),
        ];
        if let Ok(can) = dunce_canonicalize(Path::new(ws)) {
            let can_scope = format!("workspace:{}", can.to_string_lossy());
            if !scopes.contains(&can_scope) {
                scopes.push(can_scope);
            }
        }
        for sc in scopes {
            let sql = if cfg!(windows) {
                "SELECT COALESCE(id, scope || ':' || key), scope, COALESCE(NULLIF(title, ''), key), key, value, COALESCE(created_at, updated_at), updated_at FROM project_memory WHERE LOWER(scope) = LOWER(?1) ORDER BY updated_at DESC"
            } else {
                "SELECT COALESCE(id, scope || ':' || key), scope, COALESCE(NULLIF(title, ''), key), key, value, COALESCE(created_at, updated_at), updated_at FROM project_memory WHERE scope = ?1 ORDER BY updated_at DESC"
            };
            let mut stmt = conn.prepare(sql).map_err(|e| err_resp(e.into()))?;
            let rows = stmt
                .query_map(params![sc], |r| {
                    let val: String = r.get(4)?;
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "scope": r.get::<_, String>(1)?,
                        "title": r.get::<_, String>(2)?,
                        "key": r.get::<_, String>(3)?,
                        "content": val,
                        "value": val,
                        "created_at": r.get::<_, String>(5)?,
                        "updated_at": r.get::<_, String>(6)?,
                    }))
                })
                .map_err(|e| err_resp(e.into()))?;
            for item in rows.filter_map(|x| x.ok()) {
                let dedup = format!(
                    "{}::{}",
                    item.get("scope").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("key").and_then(|v| v.as_str()).unwrap_or("")
                );
                if seen_keys.insert(dedup) {
                    out.push(item);
                }
            }
        }
    } else {
        let mut stmt = conn
            .prepare("SELECT COALESCE(id, scope || ':' || key), scope, COALESCE(NULLIF(title, ''), key), key, value, COALESCE(created_at, updated_at), updated_at FROM project_memory ORDER BY updated_at DESC LIMIT 200")
            .map_err(|e| err_resp(e.into()))?;
        let rows = stmt
            .query_map([], |r| {
                let val: String = r.get(4)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "scope": r.get::<_, String>(1)?,
                    "title": r.get::<_, String>(2)?,
                    "key": r.get::<_, String>(3)?,
                    "content": val,
                    "value": val,
                    "created_at": r.get::<_, String>(5)?,
                    "updated_at": r.get::<_, String>(6)?,
                }))
            })
            .map_err(|e| err_resp(e.into()))?;
        for item in rows.filter_map(|x| x.ok()) {
            out.push(item);
        }
    }
    Ok(Json(json!({ "memories": out })))
}

#[derive(Deserialize)]
struct UpsertMemoryBody {
    scope: Option<String>,
    workspace_root: Option<String>,
    title: Option<String>,
    key: Option<String>,
    content: Option<String>,
    value: Option<String>,
}

async fn api_upsert_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpsertMemoryBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let val = body
        .content
        .as_deref()
        .or(body.value.as_deref())
        .unwrap_or("")
        .trim();
    if val.is_empty() {
        return Err(err_resp(anyhow::anyhow!("Memory content/value cannot be empty")));
    }
    let scope = match body.scope.as_deref().map(str::trim) {
        Some("global") => "global".to_string(),
        Some(s) if s.starts_with("workspace:") => normalize_memory_scope(s),
        _ => {
            if let Some(ws) = body.workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                normalize_memory_scope(&format!("workspace:{ws}"))
            } else {
                "global".to_string()
            }
        }
    };
    let title_opt = body
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(explicit_key) = body.key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let title_str = title_opt.unwrap_or(explicit_key);
        let mem_id = format!("mem_{}", uuid::Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        conn.execute(
            "INSERT INTO project_memory(id, scope, key, title, value, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?6)
             ON CONFLICT(scope, key) DO UPDATE SET title=excluded.title, value=excluded.value, updated_at=excluded.updated_at, id=COALESCE(project_memory.id, excluded.id), created_at=COALESCE(project_memory.created_at, excluded.created_at)",
            params![mem_id, scope, explicit_key, title_str, val, now],
        )
        .map_err(|e| err_resp(e.into()))?;
        let actual_id: String = conn
            .query_row(
                "SELECT id FROM project_memory WHERE scope=?1 AND key=?2 LIMIT 1",
                params![scope, explicit_key],
                |r| r.get(0),
            )
            .unwrap_or(mem_id);
        Ok(Json(json!({
            "ok": true,
            "memory": {
                "id": actual_id,
                "scope": scope,
                "title": title_str,
                "key": explicit_key,
                "content": val,
                "value": val,
                "created_at": now,
                "updated_at": now,
            }
        })))
    } else {
        let (mem_id, key) = save_learn_rule_with_title(&state.db, &scope, title_opt, val).map_err(err_resp)?;
        let title_str = title_opt
            .map(String::from)
            .unwrap_or_else(|| val.lines().next().unwrap_or(val).chars().take(52).collect());
        let now = Utc::now().to_rfc3339();
        Ok(Json(json!({
            "ok": true,
            "memory": {
                "id": mem_id,
                "scope": scope,
                "title": title_str,
                "key": key,
                "content": val,
                "value": val,
                "created_at": now,
                "updated_at": now,
            }
        })))
    }
}

async fn api_delete_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let deleted = conn
        .execute("DELETE FROM project_memory WHERE id = ?1", params![id])
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "deleted": deleted })))
}

#[derive(Deserialize)]
struct ExportHtmlBody {
    conversation_id: Option<String>,
    workspace_root: Option<String>,
    save_to_workspace: Option<bool>,
    title: Option<String>,
    html_content: Option<String>,
    filename: Option<String>,
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

fn sanitize_export_html_filename(raw: Option<&str>, fallback: &str) -> String {
    let base = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| Path::new(s).file_name().and_then(|n| n.to_str()))
        .unwrap_or(fallback);
    let mut cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    cleaned = cleaned.trim_matches('.').to_string();
    if cleaned.is_empty() {
        cleaned = fallback.to_string();
    }
    if !cleaned.to_ascii_lowercase().ends_with(".html") {
        cleaned.push_str(".html");
    }
    cleaned
}

async fn api_export_conversation_html(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ExportHtmlBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;

    if let Some(raw_html) = body.html_content.as_deref().filter(|s| !s.trim().is_empty()) {
        let title_str = body
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Gemini Bots Studio Export")
            .to_string();
        let safe_name = sanitize_export_html_filename(body.filename.as_deref(), "gemini-bots-export.html");
        let saved_path_buf = if let Some(ws) = body.workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            resolve_within_workspace(Path::new(ws), &safe_name).map_err(err_resp)?
        } else {
            let export_dir = state
                .db
                .path
                .parent()
                .unwrap_or(&state.runtime_dir)
                .join("exports");
            std::fs::create_dir_all(&export_dir).map_err(|e| err_resp(e.into()))?;
            export_dir.join(&safe_name)
        };
        std::fs::write(&saved_path_buf, raw_html.as_bytes()).map_err(|e| err_resp(e.into()))?;
        let saved_str = saved_path_buf.to_string_lossy().to_string();
        return Ok(Json(json!({
            "ok": true,
            "title": title_str,
            "filename": safe_name,
            "path": saved_str,
            "saved_path": saved_str,
            "html": raw_html,
        })));
    }

    let conv_id = body
        .conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err_resp(anyhow::anyhow!("conversation_id or html_content is required")))?
        .to_string();

    let (title, created_at, ws_opt, messages) = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let (t, c_at, ws): (String, String, Option<String>) = conn
            .query_row(
                "SELECT title, created_at, workspace_root FROM conversations WHERE id = ?1 LIMIT 1",
                params![conv_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|_| {
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "Conversation not found" })),
                )
            })?;
        let mut stmt = conn
            .prepare(
                "SELECT role, content, reasoning_summary, bot_name, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| err_resp(e.into()))?;
        let msgs: Vec<(String, String, Option<String>, Option<String>, String)> = stmt
            .query_map(params![conv_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .collect();
        (t, c_at, ws, msgs)
    };

    let mut cards = String::new();
    for (role, content, reasoning, bot_name, m_at) in messages {
        let role_label = if role == "user" {
            "Operator".to_string()
        } else {
            bot_name.unwrap_or_else(|| "Gemini".to_string())
        };
        let role_cls = if role == "user" { "msg-user" } else { "msg-assistant" };
        let reason_block = reasoning
            .as_deref()
            .filter(|r| !r.trim().is_empty())
            .map(|r| {
                format!(
                    "<details class=\"reasoning\"><summary>Reasoning Trace</summary><pre>{}</pre></details>",
                    html_escape(r)
                )
            })
            .unwrap_or_default();
        cards.push_str(&format!(
            "<article class=\"msg {role_cls}\"><header><span class=\"badge\">{}</span><time>{}</time></header>{reason_block}<pre class=\"body\">{}</pre></article>\n",
            html_escape(&role_label),
            html_escape(&m_at),
            html_escape(&content)
        ));
    }

    let safe_title = html_escape(&title);
    let safe_ws = html_escape(ws_opt.as_deref().unwrap_or("No workspace attached"));
    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{safe_title} — Gemini Bots Studio Session</title>
<style>
  :root {{ color-scheme: dark; }}
  body {{ margin: 0; font-family: Inter, Segoe UI, system-ui, sans-serif; background: #090A0F; color: #E6EDF3; line-height: 1.55; }}
  .wrap {{ max-width: 920px; margin: 0 auto; padding: 32px 20px 64px; }}
  .hero {{ border: 1px solid rgba(255,255,255,0.09); background: #0E1117; border-radius: 14px; padding: 20px 24px; margin-bottom: 24px; }}
  .hero h1 {{ margin: 0 0 8px; font-size: 20px; }}
  .meta {{ font-size: 12px; color: #8B949E; display: flex; flex-wrap: wrap; gap: 16px; }}
  .print-btn {{ float: right; background: #1D4ED8; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; cursor: pointer; font-size: 12px; }}
  .msg {{ border: 1px solid rgba(255,255,255,0.08); background: #0E1117; border-radius: 12px; padding: 16px 18px; margin-bottom: 14px; }}
  .msg-user {{ border-left: 3px solid #3B82F6; }}
  .msg-assistant {{ border-left: 3px solid #10B981; }}
  .msg header {{ display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; font-size: 12px; }}
  .badge {{ font-weight: 600; color: #F0F6FC; }}
  time {{ color: #8B949E; }}
  pre.body {{ margin: 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, Consolas, monospace; font-size: 13px; }}
  details.reasoning {{ margin-bottom: 10px; background: rgba(255,255,255,0.03); border-radius: 8px; padding: 8px 12px; font-size: 12px; color: #9CA3AF; }}
  details.reasoning pre {{ white-space: pre-wrap; margin: 8px 0 0; }}
  @media print {{ .print-btn {{ display: none; }} body {{ background: #fff; color: #111; }} .hero, .msg {{ background: #fff; border-color: #ddd; }} }}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <button class="print-btn" onclick="window.print()">Print / Save PDF</button>
    <h1>{safe_title}</h1>
    <div class="meta"><span>Gemini Bots Studio Export</span><span>Workspace: {safe_ws}</span><span>Created: {}</span></div>
  </div>
  {cards}
</div>
</body>
</html>"#,
        html_escape(&created_at)
    );

    let short_id: String = conv_id.chars().take(12).collect();
    let filename = sanitize_export_html_filename(body.filename.as_deref(), &format!("gemini-bots-export-{short_id}.html"));
    let mut saved_path: Option<String> = None;
    if body.save_to_workspace.unwrap_or(false) {
        if let Some(ws) = body.workspace_root.as_deref().or(ws_opt.as_deref()) {
            if let Ok(abs) = resolve_within_workspace(Path::new(ws), &filename) {
                std::fs::write(&abs, html.as_bytes()).map_err(|e| err_resp(e.into()))?;
                saved_path = Some(abs.to_string_lossy().to_string());
            }
        }
    }

    Ok(Json(json!({
        "ok": true,
        "title": title,
        "filename": filename,
        "path": saved_path,
        "saved_path": saved_path,
        "html": html,
    })))
}

fn parse_semver_tuple(raw: &str) -> (u64, u64, u64) {
    let cleaned = raw
        .trim()
        .trim_start_matches('v')
        .split(['-', '+'])
        .next()
        .unwrap_or("0.0.0");
    let mut parts = cleaned.split('.').map(|p| p.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

async fn api_check_updates(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let current = env!("CARGO_PKG_VERSION").to_string();
    let endpoint = std::env::var("GEMINI_BOTS_UPDATES_URL")
        .unwrap_or_else(|_| "https://api.github.com/repos/qosimovaumida345-ux/GeminiBots/releases/latest".to_string());

    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .user_agent(format!("GeminiBotsRuntime/{current}"))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return Ok(Json(json!({
                "ok": true,
                "current_version": current,
                "latest_version": current,
                "has_update": false,
                "download_url": Value::Null,
                "release_url": Value::Null,
                "notes": Value::Null,
                "error": e.to_string(),
            })));
        }
    };

    match client.get(&endpoint).send().await {
        Ok(resp) if resp.status().is_success() => {
            let v: Value = resp.json().await.unwrap_or_else(|_| json!({}));
            let tag = v
                .get("tag_name")
                .and_then(|x| x.as_str())
                .unwrap_or(&current)
                .trim_start_matches('v')
                .to_string();
            let has_update = parse_semver_tuple(&tag) > parse_semver_tuple(&current);
            let release_url = v.get("html_url").cloned().unwrap_or(Value::Null);
            let notes = v.get("body").cloned().unwrap_or(Value::Null);
            let download_url = v
                .get("assets")
                .and_then(|a| a.as_array())
                .and_then(|arr| {
                    arr.iter().find_map(|item| {
                        let name = item.get("name").and_then(|n| n.as_str()).unwrap_or("");
                        let lower = name.to_ascii_lowercase();
                        if lower.ends_with(".exe") || lower.ends_with(".msi") {
                            item.get("browser_download_url").cloned()
                        } else {
                            None
                        }
                    })
                })
                .unwrap_or_else(|| release_url.clone());

            Ok(Json(json!({
                "ok": true,
                "current_version": current,
                "latest_version": tag,
                "has_update": has_update,
                "download_url": download_url,
                "release_url": release_url,
                "notes": notes,
            })))
        }
        Ok(resp) => Ok(Json(json!({
            "ok": true,
            "current_version": current,
            "latest_version": current,
            "has_update": false,
            "download_url": Value::Null,
            "release_url": Value::Null,
            "notes": Value::Null,
            "error": format!("Release check returned HTTP {}", resp.status().as_u16()),
        }))),
        Err(e) => Ok(Json(json!({
            "ok": true,
            "current_version": current,
            "latest_version": current,
            "has_update": false,
            "download_url": Value::Null,
            "release_url": Value::Null,
            "notes": Value::Null,
            "error": e.to_string(),
        }))),
    }
}

async fn api_computer_windows(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let windows = get_visible_windows();
    Ok(Json(json!({ "windows": windows })))
}

#[derive(Deserialize)]
struct AppsQuery {
    q: Option<String>,
}

async fn api_computer_apps(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AppsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let apps = discover_installed_apps(q.q.as_deref());
    Ok(Json(json!({ "apps": apps })))
}

#[derive(Deserialize)]
struct CaptureBody {
    hwnd: Option<Value>,
    title: Option<String>,
    analyze: Option<bool>,
    prompt: Option<String>,
}

fn parse_opt_hwnd_val(val: &Option<Value>) -> Option<isize> {
    match val {
        Some(Value::Number(n)) => n.as_i64().map(|x| x as isize),
        Some(Value::String(s)) => s.trim().parse::<isize>().ok(),
        _ => None,
    }
}

async fn api_computer_capture(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<CaptureBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let body = body.map(|Json(b)| b).unwrap_or(CaptureBody {
        hwnd: None,
        title: None,
        analyze: None,
        prompt: None,
    });
    let target_hwnd = if let Some(h) = parse_opt_hwnd_val(&body.hwnd) {
        Some(h)
    } else if let Some(ref title_q) = body.title {
        let lower = title_q.trim().to_ascii_lowercase();
        get_visible_windows()
            .into_iter()
            .find(|w| w.title.to_ascii_lowercase().contains(&lower))
            .map(|w| w.hwnd)
    } else {
        None
    };

    let capture = capture_desktop_screen(target_hwnd, None).map_err(err_resp)?;
    let analysis = if body.analyze.unwrap_or(false) {
        let prompt = body
            .prompt
            .as_deref()
            .unwrap_or("Describe what is shown on this screen/window concisely.");
        explain_images_with_vision_model(
            &state.db,
            &[("screen_capture.png".to_string(), capture.data_url.clone())],
            prompt,
        )
        .await
        .ok()
    } else {
        None
    };
    Ok(Json(json!({
        "ok": true,
        "data_url": capture.data_url,
        "title": capture.window_title,
        "width": capture.width,
        "height": capture.height,
        "capture": capture,
        "analysis": analysis,
    })))
}

#[derive(Deserialize, Default)]
struct ClipboardReadBody {
    redact: Option<bool>,
}

async fn api_clipboard_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<ClipboardReadBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let redact = body.and_then(|Json(b)| b.redact).unwrap_or(true);
    let known_secrets: Vec<String> = if redact {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let mut out = Vec::new();
        if let Ok(mut stmt) = conn.prepare("SELECT encrypted_value FROM secrets") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for enc in rows.filter_map(|x| x.ok()) {
                    if let Ok(plain) = DpapiSecretStore::unprotect(&enc) {
                        if plain.trim().len() >= 6 {
                            out.push(plain);
                        }
                    }
                }
            }
        }
        out
    } else {
        Vec::new()
    };
    let text = read_windows_clipboard_text(&known_secrets, redact).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "text": text })))
}

fn select_scheduler_provider_and_model(db: &Database) -> anyhow::Result<(String, String)> {
    let auth_ok = has_cloud_or_google_auth(db)
        || load_provider_key(db, "gemini_studio").ok().flatten().is_some();
    if auth_ok {
        return Ok(("gemini_studio".to_string(), "gemini-4-argon".to_string()));
    }
    let providers = list_providers(db)?;
    for p in providers {
        if p.has_key || !p.requires_key {
            let model = p.default_model.unwrap_or_else(|| "gpt-4o-mini".to_string());
            return Ok((p.id, model));
        }
    }
    Err(anyhow::anyhow!("No authenticated AI provider configured for Nightshift"))
}

pub async fn run_due_schedules_once(state: &AppState) -> usize {
    let due = match claim_due_local_schedules(&state.db, Utc::now()) {
        Ok(list) => list,
        Err(e) => {
            tracing::warn!("Nightshift claim_due_local_schedules failed: {e}");
            return 0;
        }
    };
    let mut processed = 0usize;
    for item in due {
        processed += 1;
        let (provider_id, model_id) = match select_scheduler_provider_and_model(&state.db) {
            Ok(pair) => pair,
            Err(e) => {
                let _ = finish_schedule_run(&state.db, &item.id, &item.schedule_run_id, "failed", &e.to_string());
                continue;
            }
        };
        let conv_id = format!("conv_sched_{}", item.id);
        let nonce = state.scope_nonce.lock().unwrap().clone();
        let req = StartRunRequest {
            conversation_id: conv_id,
            workspace_root: item.workspace_root.clone(),
            bot_id: item.bot_id.clone(),
            execution_mode: ExecutionMode::Execute,
            permission_profile: PermissionProfile::AutoApprove,
            provider_id,
            model_id,
            user_prompt: format!("/nightshift {}", item.prompt),
            max_cost_usd: None,
            max_steps: Some(24),
            scope_nonce: nonce,
            explicit_external_grant: None,
            attachments: Vec::new(),
            temperature: Some(0.2),
            max_tokens: None,
            goal_mode: false,
            boost_mode: false,
            teamwork_mode: false,
            swarm_mode: false,
            browser_mode: false,
            computer_mode: false,
            council_mode: false,
            nightshift_mode: true,
            existing_user_msg_id: None,
        };
        match state.runs.run_prompt(req).await {
            Ok(val) => {
                let summary = val
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Completed")
                    .chars()
                    .take(240)
                    .collect::<String>();
                let _ = finish_schedule_run(&state.db, &item.id, &item.schedule_run_id, "completed", &summary);
            }
            Err(e) => {
                let _ = finish_schedule_run(&state.db, &item.id, &item.schedule_run_id, "failed", &e.to_string());
            }
        }
    }
    processed
}

pub fn spawn_background_scheduler(state: AppState) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(20));
            loop {
                interval.tick().await;
                let _ = run_due_schedules_once(&state).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tempfile::tempdir;
    use tower::ServiceExt;

    fn test_app_state(dir: &Path) -> AppState {
        let db = Arc::new(Database::open_with_migrations(&dir.join("studio.db")).unwrap());
        let skills_dir = dir.join("skills");
        std::fs::create_dir_all(&skills_dir).unwrap();
        let runs = Arc::new(RunManager::with_dirs(db.clone(), dir.to_path_buf(), skills_dir.clone()));
        AppState {
            db,
            runs,
            google_auth: Arc::new(GoogleAuthManager::new()),
            auth_token: None,
            runtime_dir: dir.to_path_buf(),
            global_skills_dir: skills_dir,
            scope_nonce: Arc::new(std::sync::Mutex::new("test_nonce".into())),
            preview: Arc::new(tokio::sync::Mutex::new(PreviewManager::default())),
        }
    }

    async fn json_req(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let req_builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json");
        let req = match body {
            Some(v) => req_builder.body(Body::from(v.to_string())).unwrap(),
            None => req_builder.body(Body::empty()).unwrap(),
        };
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json_val = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
        (status, json_val)
    }

    #[tokio::test]
    async fn healthz_reports_0_9_0_and_squad_memory_export_compact_work() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        let (st, hz) = json_req(&app, "GET", "/healthz", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(hz["version"], env!("CARGO_PKG_VERSION"));

        // Squad creation
        let (st_sq, sq) = json_req(&app, "POST", "/api/bots/squad", Some(json!({ "preset": "web_studio" }))).await;
        assert_eq!(st_sq, StatusCode::OK);
        assert_eq!(sq["bots"].as_array().unwrap().len(), 3);

        // /api/memory CRUD + /learn via /api/runs offline
        let (st_m1, m1) = json_req(
            &app,
            "POST",
            "/api/memory",
            Some(json!({ "scope": "global", "value": "Always validate inputs before saving" })),
        )
        .await;
        assert_eq!(st_m1, StatusCode::OK);
        let mem_id = m1["memory"]["id"].as_str().unwrap().to_string();

        let (st_learn, learn_res) = json_req(
            &app,
            "POST",
            "/api/runs",
            Some(json!({
                "conversation_id": "conv_learn_test",
                "bot_id": "bot_koordinator",
                "execution_mode": "execute",
                "permission_profile": "auto_approve",
                "provider_id": "gemini_studio",
                "model_id": "gemini-4-argon",
                "user_prompt": "/learn global: Prefer Rust unit tests for backend handlers"
            })),
        )
        .await;
        assert_eq!(st_learn, StatusCode::OK);
        assert_eq!(learn_res["status"], "completed");

        let (st_list, list_res) = json_req(&app, "GET", "/api/memory", None).await;
        assert_eq!(st_list, StatusCode::OK);
        assert!(list_res["memories"].as_array().unwrap().len() >= 2);

        let (st_del, _) = json_req(&app, "DELETE", &format!("/api/memory/{mem_id}"), None).await;
        assert_eq!(st_del, StatusCode::OK);

        // Save 3D avatar & verify /api/pet/status returns it, plus windows/apps endpoints
        let (st_av, av) = json_req(
            &app,
            "PUT",
            "/api/bots/bot_koordinator/avatar",
            Some(json!({ "shape": "owl", "finish": "cobalt_glass" })),
        )
        .await;
        assert_eq!(st_av, StatusCode::OK);
        assert_eq!(av["avatar"]["shape"], "owl");
        let (st_pet, pet) = json_req(&app, "GET", "/api/pet/status", None).await;
        assert_eq!(st_pet, StatusCode::OK);
        assert_eq!(pet["avatar"]["finish"], "cobalt_glass");

        let (st_win, win_res) = json_req(&app, "GET", "/api/computer/windows", None).await;
        assert_eq!(st_win, StatusCode::OK);
        assert!(win_res["windows"].is_array());

        let (st_apps, apps_res) = json_req(&app, "GET", "/api/computer/apps?q=edge", None).await;
        assert_eq!(st_apps, StatusCode::OK);
        assert!(apps_res["apps"].is_array());

        // Compact conversation without supplying turns explicitly + HTML export
        let (st_cmp, cmp) = json_req(
            &app,
            "POST",
            "/api/context/compact",
            Some(json!({ "conversation_id": "conv_learn_test" })),
        )
        .await;
        assert_eq!(st_cmp, StatusCode::OK);
        assert!(cmp["compaction"]["checkpoint"]["goal"].is_string());
        assert!(!cmp["compaction"]["checkpoint"]["goal"].as_str().unwrap().is_empty());

        let (st_exp, exp) = json_req(
            &app,
            "POST",
            "/api/exports/html",
            Some(json!({ "conversation_id": "conv_learn_test" })),
        )
        .await;
        assert_eq!(st_exp, StatusCode::OK);
        let html = exp["html"].as_str().unwrap();
        assert!(html.contains("<!doctype html>"));
        assert!(html.contains("Prefer Rust unit tests"));
    }

    #[tokio::test]
    async fn time_machine_rewind_and_fork_restore_files_and_branch_messages() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("main.ts"), "export const v = 1;\n").unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        {
            let conn = state.db.conn.lock().unwrap();
            let t1 = "2026-11-30T00:00:01Z";
            let t2 = "2026-11-30T00:00:02Z";
            let t3 = "2026-11-30T00:00:03Z";
            let t4 = "2026-11-30T00:00:04Z";
            conn.execute(
                "INSERT INTO conversations(id,title,workspace_root,created_at,updated_at) VALUES ('c_tm','TM Test',?1,?2,?2)",
                params![ws.to_string_lossy().to_string(), t1],
            )
            .unwrap();
            conn.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m1','c_tm','user','init',?1)", params![t1]).unwrap();
            conn.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m2','c_tm','assistant','kept v1',?1)", params![t2]).unwrap();
            conn.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m3','c_tm','user','break v2',?1)", params![t3]).unwrap();
            conn.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m4','c_tm','assistant','wrote v2',?1)", params![t4]).unwrap();
        }

        // Write via workspace API tagged to m3 so pre_edit_snapshot captures v1 -> v2 AND new.ts creation
        let (st_w1, _) = json_req(
            &app,
            "POST",
            "/api/workspaces/file/write",
            Some(json!({
                "workspace_root": ws.to_string_lossy().to_string(),
                "path": "main.ts",
                "content": "export const v = 2;\n",
                "conversation_id": "c_tm",
                "message_id": "m3"
            })),
        )
        .await;
        assert_eq!(st_w1, StatusCode::OK);

        let (st_w2, _) = json_req(
            &app,
            "POST",
            "/api/workspaces/file/write",
            Some(json!({
                "workspace_root": ws.to_string_lossy().to_string(),
                "path": "added.ts",
                "content": "export const extra = true;\n",
                "conversation_id": "c_tm",
                "message_id": "m3"
            })),
        )
        .await;
        assert_eq!(st_w2, StatusCode::OK);
        assert!(ws.join("added.ts").exists());

        // Fork at m2 first
        let (st_fk, fk) = json_req(
            &app,
            "POST",
            "/api/conversations/c_tm/fork",
            Some(json!({ "message_id": "m2" })),
        )
        .await;
        assert_eq!(st_fk, StatusCode::OK);
        assert_eq!(fk["copied_messages"], 2);
        let fork_id = fk["conversation"]["id"].as_str().unwrap().to_string();
        assert_ne!(fork_id, "c_tm");

        // Rewind original conversation back to m2
        let (st_rw, rw) = json_req(
            &app,
            "POST",
            "/api/conversations/c_tm/rewind",
            Some(json!({ "message_id": "m2" })),
        )
        .await;
        assert_eq!(st_rw, StatusCode::OK);
        assert_eq!(rw["removed_messages"], 2);
        assert_eq!(std::fs::read_to_string(ws.join("main.ts")).unwrap(), "export const v = 1;\n");
        assert!(!ws.join("added.ts").exists());
    }

    #[tokio::test]
    async fn static_preview_server_starts_serves_html_and_stops() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("web_ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("index.html"), "<h1>Live Preview OK</h1>").unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        let (st, started) = json_req(
            &app,
            "POST",
            "/api/preview/start",
            Some(json!({ "workspace_root": ws.to_string_lossy().to_string() })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let url = started["preview"]["url"].as_str().unwrap().to_string();
        let body = reqwest::get(&url).await.unwrap().text().await.unwrap();
        assert!(body.contains("Live Preview OK"));

        let (st_stat, stat) = json_req(&app, "GET", "/api/preview/status", None).await;
        assert_eq!(st_stat, StatusCode::OK);
        assert_eq!(stat["sessions"].as_array().unwrap().len(), 1);

        let (st_stop, _) = json_req(&app, "POST", "/api/preview/stop", Some(json!({}))).await;
        assert_eq!(st_stop, StatusCode::OK);
    }

    #[tokio::test]
    async fn updates_check_and_scheduler_due_runner_handle_gracefully() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        let (st_up, up) = json_req(&app, "GET", "/api/updates/check", None).await;
        assert_eq!(st_up, StatusCode::OK);
        assert_eq!(up["current_version"], env!("CARGO_PKG_VERSION"));

        // Verify due schedule claims & finishes gracefully even when offline
        let past = (Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
        {
            let conn = state.db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO schedules(id,name,scope,workspace_root,bot_id,prompt,cron_expr,one_shot_at,timezone,misfire_policy,status,next_run_utc,created_at)
                 VALUES ('sched_1','Nightshift Check','local',NULL,'bot_koordinator','check status',NULL,?1,'UTC','run_once','active',?1,?1)",
                params![past],
            )
            .unwrap();
        }
        let processed = run_due_schedules_once(&state).await;
        assert_eq!(processed, 1);
    }

    #[tokio::test]
    async fn v090_frontend_contract_fields_and_hydration_work_end_to_end() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("web_contract_ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("index.html"), "<h1>Contract OK</h1>").unwrap();
        std::fs::write(ws.join("empty.ts"), "").unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        // 1. Squad preset_id contract returns BotProfile[] in `bots`, plus `items` & `created_count`
        let (st_sq, sq) = json_req(
            &app,
            "POST",
            "/api/bots/squad",
            Some(json!({ "preset_id": "research_council" })),
        )
        .await;
        assert_eq!(st_sq, StatusCode::OK);
        assert_eq!(sq["created_count"], 3);
        let bots = sq["bots"].as_array().unwrap();
        assert_eq!(bots.len(), 3);
        assert!(bots[0]["id"].is_string() && bots[0]["name"].is_string() && bots[0]["slug"].is_string());
        assert_eq!(sq["items"].as_array().unwrap().len(), 3);

        // 2. Memory { scope, title, content } roundtrip
        let (st_mem, mem_res) = json_req(
            &app,
            "POST",
            "/api/memory",
            Some(json!({
                "scope": "global",
                "title": "Code Discipline",
                "content": "Never ignore failing Rust unit tests"
            })),
        )
        .await;
        assert_eq!(st_mem, StatusCode::OK);
        assert_eq!(mem_res["memory"]["title"], "Code Discipline");
        assert_eq!(mem_res["memory"]["content"], "Never ignore failing Rust unit tests");
        let (st_mlist, mlist) = json_req(&app, "GET", "/api/memory", None).await;
        assert_eq!(st_mlist, StatusCode::OK);
        assert!(mlist["memories"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["title"] == "Code Discipline" && m["content"] == "Never ignore failing Rust unit tests"));

        // 3. Direct HTML export { title, html_content, filename } without conversation_id + path sanitization
        let (st_exp, exp_res) = json_req(
            &app,
            "POST",
            "/api/exports/html",
            Some(json!({
                "title": "Session Snapshot",
                "html_content": "<!doctype html><h1>Snapshot</h1>",
                "filename": "../../evil/my-export.html"
            })),
        )
        .await;
        assert_eq!(st_exp, StatusCode::OK);
        assert_eq!(exp_res["filename"], "my-export.html");
        let saved_p = exp_res["saved_path"].as_str().unwrap();
        assert_eq!(exp_res["path"], saved_p);
        assert!(Path::new(saved_p).exists());
        assert!(std::fs::read_to_string(saved_p).unwrap().contains("Snapshot"));

        // 4. Preview start/status/stop top-level PreviewStatus fields + empty stop body
        let (st_ps, ps) = json_req(
            &app,
            "POST",
            "/api/preview/start",
            Some(json!({ "workspace_root": ws.to_string_lossy().to_string() })),
        )
        .await;
        assert_eq!(st_ps, StatusCode::OK);
        assert_eq!(ps["active"], true);
        assert!(ps["url"].as_str().unwrap().starts_with("http://127.0.0.1:"));
        assert!(ps["id"].is_string());

        let (st_stat, pstat) = json_req(&app, "GET", "/api/preview/status", None).await;
        assert_eq!(st_stat, StatusCode::OK);
        assert_eq!(pstat["active"], true);
        assert_eq!(pstat["url"], ps["url"]);

        let req_empty_stop = Request::builder()
            .method("POST")
            .uri("/api/preview/stop")
            .body(Body::empty())
            .unwrap();
        let resp_stop = app.clone().oneshot(req_empty_stop).await.unwrap();
        assert_eq!(resp_stop.status(), StatusCode::OK);
        let stop_bytes = resp_stop.into_body().collect().await.unwrap().to_bytes();
        let stop_json: Value = serde_json::from_slice(&stop_bytes).unwrap();
        assert_eq!(stop_json["active"], false);

        // 5. Pending approval hydration in get_run & list_conversation_runs
        {
            let conn = state.db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,created_at,updated_at) VALUES ('c_appr','Appr',?1,?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                 VALUES ('run_appr_1','c_appr',NULL,'bot_koordinator',1,'execute','ask_every_time','gemini_studio','gemini-4-argon','test','ok',5,'waiting_approval',?1)",
                params![now],
            )
            .unwrap();
            let appr_payload = json!({
                "id": "appr_1",
                "run_id": "run_appr_1",
                "tool_call_id": "tc_appr_1",
                "bot_name": "Gemini",
                "goal": "Write file",
                "workspace_root": ws.to_string_lossy().to_string(),
                "tool_name": "write_file_full",
                "files": ["index.html"],
                "approval_hash": "hash123",
                "stale": false,
                "status": "pending"
            });
            conn.execute(
                "INSERT INTO approvals(id,run_id,tool_call_id,approval_hash,payload_json,decision,scope_nonce)
                 VALUES ('appr_1','run_appr_1','tc_appr_1','hash123',?1,'pending','test_nonce')",
                params![appr_payload.to_string()],
            )
            .unwrap();
        }
        let (st_run, run_res) = json_req(&app, "GET", "/api/runs/run_appr_1", None).await;
        assert_eq!(st_run, StatusCode::OK);
        assert_eq!(run_res["pending_approval"]["id"], "appr_1");
        assert_eq!(run_res["run"]["pending_approval"]["id"], "appr_1");

        let (st_cruns, cruns) = json_req(&app, "GET", "/api/conversations/c_appr/runs", None).await;
        assert_eq!(st_cruns, StatusCode::OK);
        assert_eq!(cruns["runs"][0]["pending_approval"]["id"], "appr_1");

        // 6. Capture desktop endpoint returns top-level data_url & title cleanly and accepts string hwnd
        #[cfg(windows)]
        {
            let (st_cap, cap) = json_req(
                &app,
                "POST",
                "/api/computer/capture",
                Some(json!({ "hwnd": "0" })),
            )
            .await;
            assert_eq!(st_cap, StatusCode::OK);
            assert!(cap["data_url"].as_str().unwrap().starts_with("data:image/png;base64,"));
            assert!(cap["title"].is_string());

            let (st_clip, clip) = json_req(
                &app,
                "POST",
                "/api/clipboard/read",
                Some(json!({ "redact": true })),
            )
            .await;
            assert_eq!(st_clip, StatusCode::OK);
            assert!(clip["text"].is_string());
        }
    }
}
