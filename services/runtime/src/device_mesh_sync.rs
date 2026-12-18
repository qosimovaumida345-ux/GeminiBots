use anyhow::{anyhow, Result};
use axum::{
    extract::{ConnectInfo, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use chrono::Utc;
use futures::StreamExt;
use rusqlite::params;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;

use crate::cloud_sync::compress_data_url_for_cloud;
use crate::db::Database;
use crate::engine::{RunManager, StartRunRequest};
use crate::google_auth::ensure_cloud_access_token;
use crate::models::{ExecutionMode, PermissionProfile};
use crate::phone_bridge::PhoneBridge;
use crate::providers::cloud_base_url;

pub fn is_allowed_lan_proxy_path(raw_path: &str) -> bool {
    let trimmed = raw_path.trim();
    if trimmed.is_empty()
        || !trimmed.starts_with("/api/")
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.contains('@')
        || trimmed.contains('\r')
        || trimmed.contains('\n')
    {
        return false;
    }
    let clean = trimmed.split('?').next().unwrap_or(trimmed);
    const ALLOWED_PREFIXES: &[&str] = &[
        "/api/computer/",
        "/api/workspaces",
        "/api/browser/",
        "/api/chrome-extension/",
        "/api/mission-control",
        "/api/analytics",
        "/api/schedules",
        "/api/workflows",
        "/api/harness/",
        "/api/cloud-runs",
        "/api/preview/",
        "/api/http/",
        "/api/db/",
        "/api/vault/",
        "/api/ci/",
        "/api/workspace-artifacts",
        "/api/tools/terminal",
    ];
    ALLOWED_PREFIXES.iter().any(|p| clean.starts_with(p))
}

async fn forward_local_runtime_proxy(
    local_runtime_port: u16,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<(u16, Value)> {
    let clean_path = path.trim();
    if !is_allowed_lan_proxy_path(clean_path) {
        return Err(anyhow!("Proxy path '{clean_path}' is not allowlisted"));
    }
    let parsed_method = match method.trim().to_ascii_uppercase().as_str() {
        "GET" | "" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        other => return Err(anyhow!("Unsupported proxy HTTP method '{other}'")),
    };
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());
    let target = format!("http://127.0.0.1:{local_runtime_port}{clean_path}");
    let mut req = client.request(parsed_method.clone(), target);
    if let Ok(tok) = std::env::var("GEMINI_BOTS_RUNTIME_TOKEN") {
        if !tok.trim().is_empty() {
            req = req.bearer_auth(tok.trim());
        }
    }
    if parsed_method != reqwest::Method::GET {
        if let Some(b) = body {
            req = req.json(b);
        } else {
            req = req.header("Content-Type", "application/json").body("{}");
        }
    }
    let resp = req.send().await?;
    let status = resp.status().as_u16();
    let txt = resp.text().await.unwrap_or_default();
    let val = serde_json::from_str::<Value>(&txt).unwrap_or_else(|_| json!({ "raw": txt }));
    Ok((status, val))
}

pub fn resolve_desktop_device_id(db: &Database) -> String {
    if let Ok(conn) = db.conn.lock() {
        if let Ok(id) = conn.query_row(
            "SELECT value FROM settings WHERE scope = 'global' AND key = 'mesh_desktop_device_id' LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        ) {
            if !id.trim().is_empty() {
                return id;
            }
        }
        let generated = format!("dev_pc_{}", &uuid::Uuid::new_v4().simple().to_string()[..16]);
        let _ = conn.execute(
            "INSERT OR REPLACE INTO settings(scope, key, value, updated_at) VALUES ('global', 'mesh_desktop_device_id', ?1, ?2)",
            params![generated, Utc::now().to_rfc3339()],
        );
        return generated;
    }
    format!("dev_pc_{}", &uuid::Uuid::new_v4().simple().to_string()[..16])
}

pub async fn list_cloud_devices(db: &Database) -> Result<Vec<Value>> {
    let token = ensure_cloud_access_token(db).await?;
    let base = cloud_base_url().trim_end_matches('/').to_string();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()?;
    let resp = client
        .get(format!("{base}/v1/devices"))
        .bearer_auth(token)
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(anyhow!("Cloud /v1/devices returned HTTP {}", resp.status()));
    }
    let body: Value = resp.json().await?;
    Ok(body
        .get("devices")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default())
}

pub async fn call_android_via_cloud(
    db: &Database,
    from_desktop_id: Option<&str>,
    to_android_id: &str,
    command_type: &str,
    payload: Value,
    wait_ms: u64,
) -> Result<Value> {
    let token = ensure_cloud_access_token(db).await?;
    let base = cloud_base_url().trim_end_matches('/').to_string();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()?;
    let resp = client
        .post(format!("{base}/v1/devices/{to_android_id}/commands"))
        .bearer_auth(&token)
        .json(&json!({
            "from_device_id": from_desktop_id,
            "command_type": command_type,
            "payload": payload,
            "wait_ms": wait_ms.min(25_000),
        }))
        .send()
        .await?;
    if !resp.status().is_success() {
        let status = resp.status();
        let err = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Cloud device command failed ({status}): {err}"));
    }
    let data: Value = resp.json().await?;
    let cmd = data.get("command").cloned().unwrap_or(json!({}));
    let status_str = cmd.get("status").and_then(|v| v.as_str()).unwrap_or("");
    if status_str == "completed" {
        return Ok(cmd.get("result").cloned().unwrap_or(json!({ "ok": true, "transport": "cloud_relay" })));
    }
    if status_str == "failed" {
        let msg = cmd
            .get("error_message")
            .and_then(|v| v.as_str())
            .unwrap_or("Phone command failed via Cloud Relay");
        return Err(anyhow!("{msg}"));
    }

    // Poll briefly up to remaining timeout if worker exceeded wait_ms
    let Some(cmd_id) = cmd.get("id").and_then(|v| v.as_str()) else {
        return Err(anyhow!("Phone command queued via Cloud Relay without ID"));
    };
    for _ in 0..10 {
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
        if let Ok(r) = client
            .get(format!("{base}/v1/devices/commands/{cmd_id}"))
            .bearer_auth(&token)
            .send()
            .await
        {
            if let Ok(v) = r.json::<Value>().await {
                let c = v.get("command").cloned().unwrap_or(json!({}));
                let st = c.get("status").and_then(|x| x.as_str()).unwrap_or("");
                if st == "completed" {
                    return Ok(c.get("result").cloned().unwrap_or(json!({ "ok": true })));
                }
                if st == "failed" {
                    let msg = c
                        .get("error_message")
                        .and_then(|x| x.as_str())
                        .unwrap_or("Phone command failed");
                    return Err(anyhow!("{msg}"));
                }
            }
        }
    }
    Err(anyhow!("Timed out waiting for phone response via Cloud Relay"))
}

fn detect_local_lan_ip() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let addr = sock.local_addr().ok()?;
    let ip = addr.ip().to_string();
    if ip == "0.0.0.0" || ip.starts_with("127.") {
        None
    } else {
        Some(ip)
    }
}

async fn submit_cloud_command_result(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    cmd_id: &str,
    status: &str,
    result: Option<Value>,
    error_message: Option<&str>,
) {
    let _ = client
        .post(format!("{base}/v1/devices/commands/{cmd_id}/result"))
        .bearer_auth(token)
        .json(&json!({
            "status": status,
            "result": result,
            "error_message": error_message,
        }))
        .send()
        .await;
}

/// Shared executor for desktop control commands arriving over Cloud Device Mesh OR 1ms Wi-Fi LAN Mesh.
pub async fn execute_desktop_command_payload(
    db: &Arc<Database>,
    runs: &Arc<RunManager>,
    phone_bridge: &Arc<PhoneBridge>,
    command_type: &str,
    payload: &Value,
) -> Result<Value> {
    match command_type {
        "desktop_status" => {
            let desktop_st = runs.desktop.get_state();
            let phone_st = phone_bridge.refresh_status().await;
            Ok(json!({
                "ok": true,
                "hostname": std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows PC".into()),
                "active_window": desktop_st.active_window_title,
                "computer_active": desktop_st.active,
                "skydive": runs.desktop.skydive_telemetry_snapshot(),
                "phone_summary": phone_st,
            }))
        }
        "desktop_screenshot" => {
            if let Ok(snap) = runs.desktop.latest_skydive_frame(true).await {
                return Ok(json!({
                    "ok": true,
                    "active_window": snap.window_title,
                    "width": snap.width,
                    "height": snap.height,
                    "screenshot_data_url": snap.data_url,
                }));
            }
            let st = runs
                .desktop
                .execute_action(&json!({ "action": "capture_screen", "desktop": true }))
                .await?;
            let preview = st
                .screenshot_data_url
                .as_deref()
                .and_then(compress_data_url_for_cloud)
                .map(|(_, url)| url);
            Ok(json!({
                "ok": true,
                "active_window": st.active_window_title,
                "screenshot_data_url": preview,
            }))
        }
        "desktop_prompt" => {
            let prompt = payload
                .get("prompt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if prompt.is_empty() {
                return Err(anyhow!("Empty prompt received from phone"));
            }
            let model_id = payload
                .get("model_id")
                .and_then(|v| v.as_str())
                .unwrap_or("gemini-4-kripton")
                .to_string();

            let conv_id = "conv_remote_phone".to_string();
            let now = Utc::now().to_rfc3339();
            if let Ok(conn) = db.conn.lock() {
                let _ = conn.execute(
                    "INSERT OR IGNORE INTO conversations(id, title, bot_id, bot_version, workspace_root, provider_id, model_id, created_at, updated_at)
                     VALUES (?1, 'Remote Phone Control', 'none', 1, NULL, 'gemini_studio', ?2, ?3, ?3)",
                    params![conv_id, model_id, now],
                );
                let umsg_id = format!("msg_{}", uuid::Uuid::new_v4().simple());
                let _ = conn.execute(
                    "INSERT INTO messages(id, conversation_id, role, content, created_at) VALUES (?1,?2,'user',?3,?4)",
                    params![umsg_id, conv_id, prompt, now],
                );
            }

            let run_id = format!("run_mesh_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
            let req = StartRunRequest {
                conversation_id: conv_id.clone(),
                workspace_root: None,
                bot_id: "none".into(),
                execution_mode: ExecutionMode::Execute,
                permission_profile: PermissionProfile::AutoApprove,
                provider_id: "gemini_studio".into(),
                model_id,
                user_prompt: prompt,
                max_cost_usd: None,
                max_steps: Some(12),
                scope_nonce: runs.scope_nonce_for_conv(&conv_id, "remote_phone"),
                explicit_external_grant: Some(false),
                attachments: Vec::new(),
                temperature: None,
                max_tokens: None,
                reasoning_effort: None,
                goal_mode: false,
                boost_mode: false,
                teamwork_mode: false,
                swarm_mode: false,
                browser_mode: false,
                computer_mode: true,
                council_mode: false,
                nightshift_mode: false,
                image_mode: false,
                existing_user_msg_id: None,
                browser_profile_id: None,
                auto_verify: Some(false),
                queue_if_busy: Some(false),
                isolate_worktree: false,
                worktree_path: None,
                cloud_mode: false,
            };

            let _permit = runs
                .run_semaphore
                .clone()
                .acquire_owned()
                .await
                .map_err(|e| anyhow!("Failed acquiring run slot: {e}"))?;
            let val = runs.run_prompt_with_id(run_id.clone(), req).await?;
            let final_txt = val
                .get("content")
                .or_else(|| val.get("final_text"))
                .or_else(|| val.get("assistant_message").and_then(|m| m.get("content")))
                .and_then(|v| v.as_str())
                .unwrap_or("Completed on Windows PC")
                .to_string();
            let desktop_st = runs.desktop.get_state();
            let screenshot = if let Ok(snap) = runs.desktop.latest_skydive_frame(false).await {
                Some(snap.data_url)
            } else {
                desktop_st
                    .screenshot_data_url
                    .as_deref()
                    .and_then(compress_data_url_for_cloud)
                    .map(|(_, url)| url)
            };
            Ok(json!({
                "ok": true,
                "summary": final_txt,
                "reply": final_txt,
                "conversation_id": conv_id,
                "run_id": run_id,
                "active_window": desktop_st.active_window_title,
                "screenshot_data_url": screenshot,
            }))
        }
        "desktop_proxy" => {
            let method = payload.get("method").and_then(|v| v.as_str()).unwrap_or("GET");
            let path = payload.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let req_body = payload.get("body");
            let local_port = payload
                .get("local_runtime_port")
                .and_then(|v| v.as_u64())
                .and_then(|p| u16::try_from(p).ok())
                .unwrap_or(43111);
            let (status, resp_body) =
                forward_local_runtime_proxy(local_port, method, path, req_body).await?;
            Ok(json!({
                "ok": (200..400).contains(&status),
                "status": status,
                "body": resp_body,
            }))
        }
        other => Err(anyhow!("Unsupported desktop command '{other}'")),
    }
}

async fn handle_incoming_desktop_command(
    db: Arc<Database>,
    runs: Arc<RunManager>,
    phone_bridge: Arc<PhoneBridge>,
    base: String,
    token: String,
    cmd: Value,
) {
    let Some(cmd_id) = cmd.get("id").and_then(|v| v.as_str()).map(String::from) else {
        return;
    };
    let status_now = cmd.get("status").and_then(|v| v.as_str()).unwrap_or("");
    if matches!(status_now, "completed" | "failed") {
        return;
    }
    let command_type = cmd
        .get("command_type")
        .and_then(|v| v.as_str())
        .unwrap_or("desktop_prompt");
    let payload = cmd.get("payload").cloned().unwrap_or(json!({}));

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    submit_cloud_command_result(&client, &base, &token, &cmd_id, "running", None, None).await;

    match execute_desktop_command_payload(&db, &runs, &phone_bridge, command_type, &payload).await {
        Ok(res) => {
            submit_cloud_command_result(&client, &base, &token, &cmd_id, "completed", Some(res), None).await;
        }
        Err(e) => {
            submit_cloud_command_result(
                &client,
                &base,
                &token,
                &cmd_id,
                "failed",
                None,
                Some(&e.to_string()),
            )
            .await;
        }
    }
}

#[derive(Clone)]
pub struct DesktopLanState {
    pub db: Arc<Database>,
    pub runs: Arc<RunManager>,
    pub phone_bridge: Arc<PhoneBridge>,
    pub local_runtime_port: u16,
}

async fn lan_ping(State(st): State<DesktopLanState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "pc_id": resolve_desktop_device_id(&st.db),
        "pc_name": std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows-PC".into()),
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn lan_qr_claim(
    State(st): State<DesktopLanState>,
    peer_opt: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let peer_ip = peer_opt.map(|ConnectInfo(addr)| addr.ip().to_string());
    let (dev, desktop_lan_token) = st
        .phone_bridge
        .validate_and_claim_qr(&body, peer_ip.as_deref())
        .map_err(|e| (StatusCode::FORBIDDEN, Json(json!({ "ok": false, "error": e.to_string() }))))?;

    let cloud_tokens = crate::google_auth::load_stored_tokens(&st.db).ok().flatten();
    let cloud_jwt = ensure_cloud_access_token(&st.db).await.ok();
    let cloud_device_id = cloud_tokens
        .as_ref()
        .and_then(|t| t.cloud_device_id.clone());
    let cloud_client_secret = cloud_tokens
        .as_ref()
        .and_then(|t| t.cloud_client_secret.clone());
    let mut provider_keys_map = serde_json::Map::new();
    for pid in ["nvidia_nim", "openrouter", "gemini"] {
        if let Ok(Some(k)) = crate::providers::load_provider_key(&st.db, pid) {
            if !k.trim().is_empty() {
                provider_keys_map.insert(pid.to_string(), json!(k.trim()));
            }
        }
    }

    let (default_provider, default_model) = st
        .db
        .conn
        .lock()
        .ok()
        .map(|conn| {
            let dp: String = conn
                .query_row(
                    "SELECT value FROM settings WHERE scope='global' AND key='default_provider' LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or_else(|_| "gemini_studio".into());
            let dm: String = conn
                .query_row(
                    "SELECT value FROM settings WHERE scope='global' AND key='default_model' LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or_else(|_| "gemini-4-kripton".into());
            (dp, dm)
        })
        .unwrap_or_else(|| ("gemini_studio".into(), "gemini-4-kripton".into()));

    let pc_id = resolve_desktop_device_id(&st.db);
    let pc_name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows-PC".into());
    Ok(Json(json!({
        "ok": true,
        "desktop_id": pc_id,
        "desktop_name": pc_name,
        "desktop_lan_port": crate::phone_bridge::DESKTOP_LAN_MESH_PORT,
        "desktop_lan_token": desktop_lan_token,
        "desktop_cloud_device_id": pc_id,
        "cloud_base_url": cloud_base_url().trim_end_matches('/'),
        "cloud_jwt": cloud_jwt,
        "cloud_device_id": cloud_device_id,
        "cloud_client_secret": cloud_client_secret,
        "ai_bootstrap": {
            "provider_id": default_provider,
            "model_id": default_model,
            "provider_keys": Value::Object(provider_keys_map),
        },
        "paired_device": dev,
    })))
}

async fn lan_desktop_command(
    State(st): State<DesktopLanState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    if !st.phone_bridge.verify_desktop_lan_bearer(auth) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "Unauthorized LAN device token" })),
        ));
    }
    let cmd_type = body
        .get("command_type")
        .and_then(|v| v.as_str())
        .unwrap_or("desktop_prompt");
    let payload = body.get("payload").cloned().unwrap_or_else(|| body.clone());
    match execute_desktop_command_payload(&st.db, &st.runs, &st.phone_bridge, cmd_type, &payload).await {
        Ok(res) => Ok(Json(res)),
        Err(e) => Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": e.to_string() })),
        )),
    }
}

async fn lan_proxy(
    State(st): State<DesktopLanState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let auth = headers.get("authorization").and_then(|v| v.to_str().ok());
    if !st.phone_bridge.verify_desktop_lan_bearer(auth) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "ok": false, "error": "Unauthorized LAN device token" })),
        ));
    }
    let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("GET");
    let path = body.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let req_body = body.get("body");
    match forward_local_runtime_proxy(st.local_runtime_port, method, path, req_body).await {
        Ok((status, resp_body)) => Ok(Json(json!({
            "ok": (200..400).contains(&status),
            "status": status,
            "body": resp_body,
        }))),
        Err(e) => Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": e.to_string() })),
        )),
    }
}

pub fn build_desktop_lan_router(
    db: Arc<Database>,
    runs: Arc<RunManager>,
    phone_bridge: Arc<PhoneBridge>,
) -> Router {
    build_desktop_lan_router_with_port(db, runs, phone_bridge, 43111)
}

pub fn build_desktop_lan_router_with_port(
    db: Arc<Database>,
    runs: Arc<RunManager>,
    phone_bridge: Arc<PhoneBridge>,
    local_runtime_port: u16,
) -> Router {
    let st = DesktopLanState {
        db,
        runs,
        phone_bridge,
        local_runtime_port,
    };
    Router::new()
        .route("/v1/lan/ping", get(lan_ping))
        .route("/v1/lan/qr-claim", post(lan_qr_claim))
        .route("/v1/lan/desktop-command", post(lan_desktop_command))
        .route("/v1/lan/proxy", post(lan_proxy))
        .with_state(st)
}

/// Spawns lightweight USB ADB watcher + Internet Cloud Device Mesh listener for bidirectional PC <-> Phone control.
pub fn spawn_device_mesh_and_phone_watcher(
    db: Arc<Database>,
    runs: Arc<RunManager>,
    phone_bridge: Arc<PhoneBridge>,
) {
    spawn_device_mesh_and_phone_watcher_on_port(db, runs, phone_bridge, 43111);
}

pub fn spawn_device_mesh_and_phone_watcher_on_port(
    db: Arc<Database>,
    runs: Arc<RunManager>,
    phone_bridge: Arc<PhoneBridge>,
    local_runtime_port: u16,
) {
    // 1. Lightweight USB ADB & Wi-Fi Phone watcher
    let bridge_watch = phone_bridge.clone();
    let shutdown_watch = runs.shutdown_notify.clone();
    tokio::spawn(async move {
        loop {
            let _ = bridge_watch.refresh_status().await;
            tokio::select! {
                _ = shutdown_watch.notified() => break,
                _ = tokio::time::sleep(std::time::Duration::from_secs(6)) => {}
            }
        }
    });

    // 1.5 LAN QR & Direct Wi-Fi Device Mesh Listener (0.0.0.0:43220)
    let lan_db = db.clone();
    let lan_runs = runs.clone();
    let lan_bridge = phone_bridge.clone();
    let lan_shutdown = runs.shutdown_notify.clone();
    tokio::spawn(async move {
        let addr = SocketAddr::from(([0, 0, 0, 0], crate::phone_bridge::DESKTOP_LAN_MESH_PORT));
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                tracing::info!("Desktop LAN QR & Device Mesh server listening on http://{addr}");
                let app = build_desktop_lan_router_with_port(
                    lan_db,
                    lan_runs,
                    lan_bridge,
                    local_runtime_port,
                );
                let _ = axum::serve(
                    listener,
                    app.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .with_graceful_shutdown(async move {
                    lan_shutdown.notified().await;
                })
                .await;
            }
            Err(e) => {
                tracing::warn!("Could not bind Desktop LAN Mesh on {addr}: {e}");
            }
        }
    });

    // 2. Cloud Device Mesh Relay SSE + Heartbeat listener
    let shutdown_mesh = runs.shutdown_notify.clone();
    tokio::spawn(async move {
        let api_client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let sse_client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        loop {
            let tok_opt = tokio::select! {
                _ = shutdown_mesh.notified() => break,
                res = ensure_cloud_access_token(&db) => res.ok(),
            };
            let Some(token) = tok_opt else {
                tokio::select! {
                    _ = shutdown_mesh.notified() => break,
                    _ = tokio::time::sleep(std::time::Duration::from_secs(15)) => continue,
                }
            };

            let base = cloud_base_url().trim_end_matches('/').to_string();
            let desktop_id = resolve_desktop_device_id(&db);
            let pc_name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows-PC".into());
            let lan_ip = detect_local_lan_ip();
            let desktop_st = runs.desktop.get_state();

            let reg_res = api_client
                .post(format!("{base}/v1/devices/register"))
                .bearer_auth(&token)
                .json(&json!({
                    "id": desktop_id,
                    "device_type": "desktop",
                    "name": pc_name,
                    "model": "Windows 11 x64",
                    "app_version": env!("CARGO_PKG_VERSION"),
                    "local_ip": lan_ip,
                    "telemetry": {
                        "active_window": desktop_st.active_window_title,
                        "computer_active": desktop_st.active,
                    }
                }))
                .send()
                .await;

            if !reg_res.map(|r| r.status().is_success()).unwrap_or(false) {
                tokio::select! {
                    _ = shutdown_mesh.notified() => break,
                    _ = tokio::time::sleep(std::time::Duration::from_secs(12)) => continue,
                }
            }

            if let Ok(resp) = sse_client
                .get(format!("{base}/v1/devices/{desktop_id}/stream"))
                .bearer_auth(&token)
                .send()
                .await
            {
                if resp.status().is_success() {
                    let mut stream = resp.bytes_stream();
                    let mut buf = String::new();
                    let mut hb = tokio::time::interval(std::time::Duration::from_secs(30));
                    hb.tick().await;
                    loop {
                        tokio::select! {
                            _ = shutdown_mesh.notified() => return,
                            _ = hb.tick() => {
                                let fresh_tok = ensure_cloud_access_token(&db).await.unwrap_or_else(|_| token.clone());
                                let st = runs.desktop.get_state();
                                let _ = api_client
                                    .post(format!("{base}/v1/devices/{desktop_id}/heartbeat"))
                                    .bearer_auth(&fresh_tok)
                                    .json(&json!({
                                        "telemetry": {
                                            "active_window": st.active_window_title,
                                            "computer_active": st.active,
                                        }
                                    }))
                                    .send()
                                    .await;
                            }
                            chunk = stream.next() => {
                                match chunk {
                                    Some(Ok(bytes)) => {
                                        buf.push_str(&String::from_utf8_lossy(&bytes));
                                        while let Some(pos) = buf.find("\n\n") {
                                            let block = buf[..pos].to_string();
                                            buf.drain(..pos + 2);
                                            for line in block.lines() {
                                                if let Some(raw) = line.strip_prefix("data: ") {
                                                    if let Ok(cmd) = serde_json::from_str::<Value>(raw) {
                                                        if cmd.get("command_type").is_some() && cmd.get("id").is_some() {
                                                            let d = db.clone();
                                                            let r = runs.clone();
                                                            let pb = phone_bridge.clone();
                                                            let b = base.clone();
                                                            let t = token.clone();
                                                            tokio::spawn(handle_incoming_desktop_command(d, r, pb, b, t, cmd));
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                    _ => break,
                                }
                            }
                        }
                    }
                }
            }

            tokio::select! {
                _ = shutdown_mesh.notified() => break,
                _ = tokio::time::sleep(std::time::Duration::from_secs(8)) => {}
            }
        }
    });
}
