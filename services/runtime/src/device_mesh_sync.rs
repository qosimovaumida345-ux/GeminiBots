use anyhow::{anyhow, Result};
use chrono::Utc;
use futures::StreamExt;
use rusqlite::params;
use serde_json::{json, Value};
use std::sync::Arc;

use crate::cloud_sync::compress_data_url_for_cloud;
use crate::db::Database;
use crate::engine::{RunManager, StartRunRequest};
use crate::google_auth::ensure_cloud_access_token;
use crate::models::{ExecutionMode, PermissionProfile};
use crate::phone_bridge::PhoneBridge;
use crate::providers::cloud_base_url;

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

    match command_type {
        "desktop_status" => {
            let desktop_st = runs.desktop.get_state();
            let phone_st = phone_bridge.refresh_status().await;
            submit_cloud_command_result(
                &client,
                &base,
                &token,
                &cmd_id,
                "completed",
                Some(json!({
                    "ok": true,
                    "hostname": std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows PC".into()),
                    "active_window": desktop_st.active_window_title,
                    "computer_active": desktop_st.active,
                    "phone_summary": phone_st,
                })),
                None,
            )
            .await;
        }
        "desktop_screenshot" => {
            match runs
                .desktop
                .execute_action(&json!({ "action": "capture_screen", "desktop": true }))
                .await
            {
                Ok(st) => {
                    let preview = st
                        .screenshot_data_url
                        .as_deref()
                        .and_then(compress_data_url_for_cloud)
                        .map(|(_, url)| url);
                    submit_cloud_command_result(
                        &client,
                        &base,
                        &token,
                        &cmd_id,
                        "completed",
                        Some(json!({
                            "ok": true,
                            "active_window": st.active_window_title,
                            "screenshot_data_url": preview,
                        })),
                        None,
                    )
                    .await;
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
        "desktop_prompt" => {
            let prompt = payload
                .get("prompt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if prompt.is_empty() {
                submit_cloud_command_result(
                    &client,
                    &base,
                    &token,
                    &cmd_id,
                    "failed",
                    None,
                    Some("Empty prompt received from phone"),
                )
                .await;
                return;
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

            let res = match runs.run_semaphore.clone().acquire_owned().await {
                Ok(_permit) => runs.run_prompt_with_id(run_id.clone(), req).await,
                Err(e) => Err(anyhow!("Failed acquiring run slot: {e}")),
            };

            match res {
                Ok(val) => {
                    let final_txt = val
                        .get("final_text")
                        .or_else(|| val.get("assistant_message").and_then(|m| m.get("content")))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Completed on Windows PC")
                        .to_string();
                    let desktop_st = runs.desktop.get_state();
                    let screenshot = desktop_st
                        .screenshot_data_url
                        .as_deref()
                        .and_then(compress_data_url_for_cloud)
                        .map(|(_, url)| url);
                    submit_cloud_command_result(
                        &client,
                        &base,
                        &token,
                        &cmd_id,
                        "completed",
                        Some(json!({
                            "ok": true,
                            "summary": final_txt,
                            "conversation_id": conv_id,
                            "run_id": run_id,
                            "active_window": desktop_st.active_window_title,
                            "screenshot_data_url": screenshot,
                        })),
                        None,
                    )
                    .await;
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
        other => {
            submit_cloud_command_result(
                &client,
                &base,
                &token,
                &cmd_id,
                "failed",
                None,
                Some(&format!("Unsupported desktop command '{other}'")),
            )
            .await;
        }
    }
}

/// Spawns lightweight USB ADB watcher + Internet Cloud Device Mesh listener for bidirectional PC <-> Phone control.
pub fn spawn_device_mesh_and_phone_watcher(
    db: Arc<Database>,
    runs: Arc<RunManager>,
    phone_bridge: Arc<PhoneBridge>,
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

    // 2. Cloud Device Mesh Relay SSE + Heartbeat listener
    let shutdown_mesh = runs.shutdown_notify.clone();
    tokio::spawn(async move {
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(45))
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

            let reg_res = client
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

            if let Ok(resp) = client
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
                                let _ = client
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
