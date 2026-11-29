use crate::approvals::resolve_approval;
use crate::browser::{run_isolated_browser_session, BrowserRunRequest};
use crate::context::{compact_conversation, compute_context_breakdown, CompactableTurn};
use crate::db::Database;
use crate::engine::{build_attachments_meta, AttachmentInput, RunManager, StartRunRequest};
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
use crate::orchestrator::{create_bot_profile, rename_bot_profile, update_bot_profile};
use crate::providers::{
    cloud_base_url, extract_cloud_error_message, list_cached_models, list_providers,
    refresh_provider_models, save_provider_key, test_provider_connection, upsert_custom_provider,
};
use crate::scheduler::{create_local_schedule, list_local_schedules};
use crate::search::search_and_verify;
use crate::security::{redact_sensitive_text, resolve_within_workspace, sha256_bytes};
use crate::tools::{
    apply_patch, build_folder_tree, delete_workspace_file, detect_workspace_tasks, prepare_patch,
    read_workspace_file_full, revert_patch_preserving_user_edits, run_terminal_command,
    TerminalRunSpec,
};
use crate::voice::{list_voice_catalog, synthesize_speech, transcribe_audio};
use axum::{
    extract::{Path as AxPath, Query, State},
    http::{HeaderMap, StatusCode},
    response::sse::{Event, KeepAlive, Sse},
    routing::{get, patch, post, put},
    Json, Router,
};
use chrono::Utc;
use futures::stream::Stream;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::watch;
use tower_http::cors::{Any, CorsLayer};

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Database>,
    pub runs: Arc<RunManager>,
    pub google_auth: Arc<GoogleAuthManager>,
    pub auth_token: Option<String>,
    pub runtime_dir: PathBuf,
    pub global_skills_dir: PathBuf,
    pub scope_nonce: Arc<std::sync::Mutex<String>>,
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
        .route("/api/bots/:id", put(edit_bot).patch(rename_bot_route))
        .route("/api/conversations", get(list_conversations).post(create_conversation))
        .route("/api/conversations/:id", patch(update_conversation_meta).delete(delete_conversation))
        .route("/api/conversations/:id/messages", get(list_messages))
        .route("/api/conversations/:id/runs", get(list_conversation_runs))
        .route("/api/context/breakdown", post(context_breakdown))
        .route("/api/context/compact", post(compact_conv))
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
    Json(json!({ "ok": true, "service": "gemini-bots-runtime", "version": "0.7.0" }))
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

async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT id, role, content, reasoning_summary, attachments_json, usage_json, bot_id, bot_name, worker_reports_json, citations_json, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map(params![id], |r| {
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
        })
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "messages": rows.filter_map(|x| x.ok()).collect::<Vec<_>>() })))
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
            }))
        })
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "runs": rows.filter_map(|x| x.ok()).collect::<Vec<_>>() })))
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
    turns: Vec<CompactableTurn>,
    changed_files: Vec<String>,
    last_test: Option<String>,
}

async fn compact_conv(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CompactBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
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
    if body.provider_id == "gemini_studio" {
        let auth_st = state.google_auth.get_status(&state.db).map_err(err_resp)?;
        let has_tokens = has_cloud_or_google_auth(&state.db);
        let has_local_override = crate::providers::load_provider_key(&state.db, "gemini_studio")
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
    let default_steps = if body.boost_mode || body.goal_mode || body.swarm_mode || body.teamwork_mode || body.computer_mode {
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
                }))
            },
        )
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "run": run })))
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
}

async fn api_workspace_file_write(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspaceFileWriteBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = Path::new(&body.workspace_root);
    let abs = resolve_within_workspace(ws, &body.path).map_err(err_resp)?;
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
    let rel = delete_workspace_file(Path::new(&body.workspace_root), &body.path).map_err(err_resp)?;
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
