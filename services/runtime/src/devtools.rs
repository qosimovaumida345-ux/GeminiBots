use crate::api_tester::{self, HttpRequestInput};
use crate::db::Database;
use crate::db_explorer;
use crate::security::{dunce_canonicalize, resolve_within_workspace, scrub_child_env};
use crate::tools::{detect_workspace_tasks, run_terminal_command, TerminalRunSpec};
use crate::vault;
use anyhow::{anyhow, Result};
use axum::{
    extract::Path as AxPath,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::{oneshot, watch};
use walkdir::WalkDir;

pub type PreviewErrorCallback = Arc<dyn Fn(&str, &str, &str) + Send + Sync>;

#[derive(Debug, Clone, Serialize)]
pub struct PreviewSessionInfo {
    pub id: String,
    pub workspace_root: String,
    pub command: String,
    pub url: String,
    pub port: u16,
    #[serde(default)]
    pub pid: Option<u32>,
    pub status: String,
    pub logs: Vec<String>,
    pub started_at: String,
}

pub struct ActivePreviewProcess {
    pub info: PreviewSessionInfo,
    pub logs: Arc<StdMutex<Vec<String>>>,
    pub detected_url: Arc<StdMutex<Option<String>>>,
    pub child: Option<tokio::process::Child>,
    pub static_shutdown: Option<oneshot::Sender<()>>,
    #[cfg(windows)]
    pub _job: Option<crate::tools::JobGuard>,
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
    pub sessions: HashMap<String, ActivePreviewProcess>,
}

impl PreviewManager {
    pub fn stop_all(&mut self) {
        self.sessions.clear();
    }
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

async fn handle_static_preview_req(root: PathBuf, req_path: String) -> Response {
    let trimmed = req_path.trim_start_matches('/');
    let rel = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };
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

fn allocate_preview_port(preferred: Option<u16>) -> Result<u16> {
    if let Some(p) = preferred {
        if let Ok(l) = std::net::TcpListener::bind(("127.0.0.1", p)) {
            return Ok(l.local_addr()?.port());
        }
    }
    let l = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    Ok(l.local_addr()?.port())
}

fn extract_localhost_url(line: &str) -> Option<String> {
    let re = Regex::new(r"https?://(?:127\.0\.0\.1|localhost|\[::1\]):\d{2,5}").ok()?;
    re.find(line).map(|m| {
        m.as_str()
            .replace("localhost", "127.0.0.1")
            .replace("[::1]", "127.0.0.1")
    })
}

pub async fn start_preview_session(
    preview: &Arc<tokio::sync::Mutex<PreviewManager>>,
    workspace_root: &str,
    command: Option<&str>,
    preferred_port: Option<u16>,
    error_cb: Option<PreviewErrorCallback>,
) -> Result<Value> {
    let ws = dunce_canonicalize(Path::new(workspace_root))?;
    if !ws.is_dir() {
        return Err(anyhow!("workspace_root is not a directory"));
    }
    let ws_str = ws.to_string_lossy().to_string();

    // Stop any prior preview session for the same workspace before launching
    {
        let mut mgr = preview.lock().await;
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

    let port = allocate_preview_port(preferred_port)?;
    let preview_id = format!("prev_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let started_at = Utc::now().to_rfc3339();
    let logs = Arc::new(StdMutex::new(Vec::<String>::new()));
    let detected_url = Arc::new(StdMutex::new(None::<String>));

    let tasks = detect_workspace_tasks(&ws);
    let chosen_cmd: Option<String> = match command.map(str::trim).filter(|s| !s.is_empty()) {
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
        let mut extra_env = BTreeMap::new();
        extra_env.insert("PORT".to_string(), port.to_string());
        extra_env.insert("HOST".to_string(), "127.0.0.1".to_string());
        extra_env.insert("BROWSER".to_string(), "none".to_string());
        let scrubbed_env = scrub_child_env(&extra_env);
        cmd.current_dir(&ws)
            .env_clear()
            .envs(&scrubbed_env)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn()?;
        let child_pid = child.id();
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
            let cb_c = error_cb.clone();
            let ws_err = ws_str.clone();
            let cmd_err = cmd_str.clone();
            tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if let Some(found) = extract_localhost_url(&line) {
                        *url_c.lock().unwrap() = Some(found);
                    }
                    if let Some(ref cb) = cb_c {
                        cb(&ws_err, &cmd_err, &line);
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
            return Err(anyhow!(
                "Preview command `{cmd_str}` exited early ({status}): {recent}"
            ));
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
            pid: child_pid,
            status: "running".into(),
            logs: logs.lock().unwrap().clone(),
            started_at,
        };
        preview.lock().await.sessions.insert(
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
        return Ok(json!({
            "ok": true,
            "active": true,
            "id": info.id,
            "url": info.url,
            "port": info.port,
            "command": info.command,
            "logs": info.logs,
            "preview": info,
        }));
    }

    // Built-in pure-Rust static preview server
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

    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let bound_port = listener.local_addr()?.port();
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
        pid: None,
        status: "running".into(),
        logs: logs.lock().unwrap().clone(),
        started_at,
    };
    preview.lock().await.sessions.insert(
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
    Ok(json!({
        "ok": true,
        "active": true,
        "id": info.id,
        "url": info.url,
        "port": info.port,
        "command": info.command,
        "logs": info.logs,
        "preview": info,
    }))
}

pub async fn stop_preview_session(
    preview: &Arc<tokio::sync::Mutex<PreviewManager>>,
    id_opt: Option<&str>,
) -> Value {
    let mut mgr = preview.lock().await;
    let stopped: Vec<String> = if let Some(id) = id_opt.map(str::trim).filter(|s| !s.is_empty()) {
        if mgr.sessions.remove(id).is_some() {
            vec![id.to_string()]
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
        json!({
            "ok": true,
            "stopped": stopped,
            "active": rem.status == "running",
            "id": rem.id,
            "url": rem.url,
            "port": rem.port,
            "command": rem.command,
            "logs": rem.logs,
        })
    } else {
        json!({
            "ok": true,
            "stopped": stopped,
            "active": false,
            "id": null,
            "url": null,
            "port": null,
            "command": null,
            "logs": [],
        })
    }
}

pub async fn preview_status_json(preview: &Arc<tokio::sync::Mutex<PreviewManager>>) -> Value {
    let mut mgr = preview.lock().await;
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
        json!({
            "active": p.status == "running",
            "id": p.id,
            "url": p.url,
            "port": p.port,
            "command": p.command,
            "logs": p.logs,
            "sessions": list,
        })
    } else {
        json!({
            "active": false,
            "id": null,
            "url": null,
            "port": null,
            "command": null,
            "logs": [],
            "sessions": list,
        })
    }
}

pub async fn preview_logs_json(
    preview: &Arc<tokio::sync::Mutex<PreviewManager>>,
    id_opt: Option<&str>,
    tail_lines: usize,
) -> Value {
    let tail = tail_lines.clamp(1, 200);
    let mut mgr = preview.lock().await;
    let target = if let Some(id) = id_opt.map(str::trim).filter(|s| !s.is_empty()) {
        mgr.sessions.get_mut(id)
    } else {
        mgr.sessions.values_mut().next()
    };
    if let Some(s) = target {
        if let Some(child) = s.child.as_mut() {
            if let Ok(Some(exit)) = child.try_wait() {
                s.info.status = format!("stopped ({exit})");
            }
        }
        let all_logs = s.logs.lock().unwrap().clone();
        let start = all_logs.len().saturating_sub(tail);
        let sliced = all_logs[start..].to_vec();
        json!({
            "ok": true,
            "active": s.info.status == "running",
            "id": s.info.id,
            "url": s.info.url,
            "port": s.info.port,
            "status": s.info.status,
            "total_lines": all_logs.len(),
            "logs": sliced,
        })
    } else {
        json!({
            "ok": true,
            "active": false,
            "id": null,
            "logs": [],
        })
    }
}

pub fn validate_dev_server_manage_args(args: &Value) -> Result<()> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("status")
        .trim()
        .to_ascii_lowercase();
    match action.as_str() {
        "start" | "stop" | "status" | "logs" => {}
        other => return Err(anyhow!("Unsupported dev_server_manage action: {other}")),
    }
    if let Some(raw_port) = args.get("port").filter(|v| !v.is_null()) {
        let valid = raw_port
            .as_u64()
            .filter(|&p| (1..=65535).contains(&p))
            .is_some();
        if !valid {
            return Err(anyhow!(
                "Invalid dev_server_manage port: expected integer in 1..=65535"
            ));
        }
    }
    Ok(())
}

pub async fn run_dev_server_manage(
    preview: &Arc<tokio::sync::Mutex<PreviewManager>>,
    workspace_root: &Path,
    args: &Value,
    error_cb: Option<PreviewErrorCallback>,
) -> Result<Value> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("action is required (start|stop|status|logs)"))?
        .trim()
        .to_ascii_lowercase();
    match action.as_str() {
        "start" => {
            let ws_str = workspace_root.to_string_lossy().to_string();
            let command = args.get("command").and_then(|v| v.as_str());
            let port = match args.get("port") {
                Some(v) if !v.is_null() => {
                    let raw = v
                        .as_i64()
                        .ok_or_else(|| anyhow!("Invalid dev_server_manage port: expected integer 1..=65535"))?;
                    if !(1..=65_535).contains(&raw) {
                        return Err(anyhow!("Invalid port {raw}: must be between 1 and 65535"));
                    }
                    Some(raw as u16)
                }
                _ => None,
            };
            let mut res =
                start_preview_session(preview, &ws_str, command, port, error_cb).await?;
            if let Some(p) = res.get("port").and_then(|v| v.as_u64()).and_then(|n| u16::try_from(n).ok()) {
                let probe_ok = tokio::net::TcpStream::connect(("127.0.0.1", p)).await.is_ok();
                if let Some(obj) = res.as_object_mut() {
                    obj.insert("port_listening".into(), json!(probe_ok));
                }
            }
            Ok(res)
        }
        "stop" => {
            let id = args.get("id").and_then(|v| v.as_str());
            Ok(stop_preview_session(preview, id).await)
        }
        "status" => Ok(preview_status_json(preview).await),
        "logs" => {
            let id = args.get("id").and_then(|v| v.as_str());
            let tail = args
                .get("tail_lines")
                .and_then(|v| v.as_u64())
                .unwrap_or(60) as usize;
            Ok(preview_logs_json(preview, id, tail).await)
        }
        other => Err(anyhow!("Unsupported dev_server_manage action: {other}")),
    }
}

// ============================================================================
// F4: workspace_diagnostics & code_outline
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiagnosticEntry {
    pub file: String,
    pub line: Option<u32>,
    pub col: Option<u32>,
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub message: String,
    pub source: String,
}

pub fn parse_cargo_json_diagnostics(stdout: &str, ws_root: Option<&Path>) -> Vec<DiagnosticEntry> {
    let mut out = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if v.get("reason").and_then(|r| r.as_str()) != Some("compiler-message") {
            continue;
        }
        let Some(msg_obj) = v.get("message") else {
            continue;
        };
        let level = msg_obj
            .get("level")
            .and_then(|l| l.as_str())
            .unwrap_or("warning");
        if !matches!(level, "error" | "warning" | "ice") {
            continue;
        }
        let text = msg_obj
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if text.is_empty() {
            continue;
        }
        let code = msg_obj
            .pointer("/code/code")
            .and_then(|c| c.as_str())
            .map(String::from);
        let spans = msg_obj.get("spans").and_then(|s| s.as_array());
        let primary_span = spans
            .and_then(|arr| {
                arr.iter()
                    .find(|s| s.get("is_primary").and_then(|p| p.as_bool()) == Some(true))
                    .or_else(|| arr.first())
            });
        let file = primary_span
            .and_then(|s| s.get("file_name").and_then(|f| f.as_str()))
            .map(|f| normalize_diag_path(f, ws_root))
            .unwrap_or_else(|| "<unknown>".to_string());
        let line_num = primary_span
            .and_then(|s| s.get("line_start").and_then(|n| n.as_u64()))
            .map(|n| n as u32);
        let col_num = primary_span
            .and_then(|s| s.get("column_start").and_then(|n| n.as_u64()))
            .map(|n| n as u32);

        out.push(DiagnosticEntry {
            file,
            line: line_num,
            col: col_num,
            severity: if level == "ice" {
                "error".to_string()
            } else {
                level.to_string()
            },
            code,
            message: text,
            source: "cargo".to_string(),
        });
    }
    out
}

pub fn parse_tsc_diagnostics(output: &str, ws_root: Option<&Path>) -> Vec<DiagnosticEntry> {
    let mut out = Vec::new();
    let Ok(re) = Regex::new(r"^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$") else {
        return out;
    };
    for line in output.lines() {
        let t = line.trim();
        if let Some(caps) = re.captures(t) {
            let file = normalize_diag_path(&caps[1], ws_root);
            let line_n = caps[2].parse::<u32>().ok();
            let col_n = caps[3].parse::<u32>().ok();
            let sev = caps[4].to_ascii_lowercase();
            let code = Some(caps[5].to_string());
            let message = caps[6].trim().to_string();
            out.push(DiagnosticEntry {
                file,
                line: line_n,
                col: col_n,
                severity: sev,
                code,
                message,
                source: "tsc".to_string(),
            });
        }
    }
    out
}

pub fn parse_eslint_json_diagnostics(stdout: &str, ws_root: Option<&Path>) -> Vec<DiagnosticEntry> {
    let mut out = Vec::new();
    let trimmed = stdout.trim();
    let start_idx = trimmed.find('[');
    let json_slice = match start_idx {
        Some(idx) => &trimmed[idx..],
        None => return out,
    };
    let Ok(Value::Array(files)) = serde_json::from_str::<Value>(json_slice) else {
        return out;
    };
    for file_entry in files {
        let fpath = file_entry
            .get("filePath")
            .and_then(|v| v.as_str())
            .map(|f| normalize_diag_path(f, ws_root))
            .unwrap_or_else(|| "<unknown>".to_string());
        if let Some(msgs) = file_entry.get("messages").and_then(|v| v.as_array()) {
            for m in msgs {
                let sev_num = m.get("severity").and_then(|v| v.as_u64()).unwrap_or(1);
                let sev = if sev_num >= 2 { "error" } else { "warning" };
                let message = m
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if message.is_empty() {
                    continue;
                }
                out.push(DiagnosticEntry {
                    file: fpath.clone(),
                    line: m.get("line").and_then(|v| v.as_u64()).map(|n| n as u32),
                    col: m.get("column").and_then(|v| v.as_u64()).map(|n| n as u32),
                    severity: sev.to_string(),
                    code: m.get("ruleId").and_then(|v| v.as_str()).map(String::from),
                    message,
                    source: "eslint".to_string(),
                });
            }
        }
    }
    out
}

pub fn parse_ruff_json_diagnostics(stdout: &str, ws_root: Option<&Path>) -> Vec<DiagnosticEntry> {
    let mut out = Vec::new();
    let trimmed = stdout.trim();
    let Some(start_idx) = trimmed.find('[') else {
        return out;
    };
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&trimmed[start_idx..]) else {
        return out;
    };
    for it in items {
        let file = it
            .get("filename")
            .and_then(|v| v.as_str())
            .map(|f| normalize_diag_path(f, ws_root))
            .unwrap_or_else(|| "<unknown>".to_string());
        let message = it
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if message.is_empty() {
            continue;
        }
        out.push(DiagnosticEntry {
            file,
            line: it.pointer("/location/row").and_then(|v| v.as_u64()).map(|n| n as u32),
            col: it.pointer("/location/column").and_then(|v| v.as_u64()).map(|n| n as u32),
            severity: "error".to_string(),
            code: it.get("code").and_then(|v| v.as_str()).map(String::from),
            message,
            source: "ruff".to_string(),
        });
    }
    out
}

fn normalize_diag_path(raw: &str, ws_root: Option<&Path>) -> String {
    let p = Path::new(raw);
    if let Some(ws) = ws_root {
        if let Ok(rel) = p.strip_prefix(ws) {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }
    raw.replace('\\', "/")
}

pub async fn run_workspace_diagnostics(
    workspace_root: &Path,
    args: &Value,
    cancel_rx: watch::Receiver<bool>,
) -> Result<Value> {
    let kind = args
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("auto")
        .trim()
        .to_ascii_lowercase();
    let max_diags = args
        .get("max_diagnostics")
        .and_then(|v| v.as_u64())
        .unwrap_or(50)
        .clamp(1, 300) as usize;
    let rel_cwd = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let target_dir = if let Some(rel) = rel_cwd {
        let p = resolve_within_workspace(workspace_root, rel)?;
        if p.is_file() {
            p.parent().unwrap_or(workspace_root).to_path_buf()
        } else {
            p
        }
    } else {
        dunce_canonicalize(workspace_root)?
    };
    let cwd_rel = target_dir
        .strip_prefix(&dunce_canonicalize(workspace_root)?)
        .ok()
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .filter(|s| !s.is_empty());

    let has_cargo = target_dir.join("Cargo.toml").is_file();
    let has_tsconfig = target_dir.join("tsconfig.json").is_file();
    let has_eslint = [
        "eslint.config.js",
        "eslint.config.mjs",
        "eslint.config.ts",
        ".eslintrc.json",
        ".eslintrc.js",
        ".eslintrc.cjs",
    ]
    .iter()
    .any(|f| target_dir.join(f).is_file());
    let has_python = target_dir.join("pyproject.toml").is_file()
        || target_dir.join("ruff.toml").is_file()
        || WalkDir::new(&target_dir)
            .max_depth(3)
            .into_iter()
            .filter_map(Result::ok)
            .any(|e| {
                e.file_type().is_file()
                    && e.path()
                        .extension()
                        .and_then(|x| x.to_str())
                        .is_some_and(|x| x.eq_ignore_ascii_case("py"))
            });

    let mut checks_run: Vec<String> = Vec::new();
    let mut skipped_checks: Vec<String> = Vec::new();
    let mut diagnostics: Vec<DiagnosticEntry> = Vec::new();

    if (kind == "auto" || kind == "rust") && has_cargo {
        let spec = TerminalRunSpec {
            executable: "cargo".into(),
            args: vec!["check".into(), "--message-format=json".into(), "--quiet".into()],
            cwd_relative: cwd_rel.clone(),
            timeout_ms: 45_000,
            env: BTreeMap::new(),
        };
        match run_terminal_command(workspace_root, spec, cancel_rx.clone()).await {
            Ok(res) => {
                checks_run.push("rust:cargo_check".into());
                diagnostics.extend(parse_cargo_json_diagnostics(
                    &res.full_log,
                    Some(workspace_root),
                ));
            }
            Err(e) => skipped_checks.push(format!("rust:cargo_check ({e})")),
        }
    } else if kind == "rust" && !has_cargo {
        skipped_checks.push("rust:cargo_check (no Cargo.toml found)".into());
    }

    if (kind == "auto" || kind == "typescript") && has_tsconfig {
        let local_tsc = if cfg!(windows) {
            target_dir.join("node_modules/.bin/tsc.cmd")
        } else {
            target_dir.join("node_modules/.bin/tsc")
        };
        let (exe, argv) = if local_tsc.is_file() {
            (
                local_tsc.to_string_lossy().to_string(),
                vec!["--noEmit".into(), "--pretty".into(), "false".into()],
            )
        } else {
            (
                if cfg!(windows) { "npx.cmd" } else { "npx" }.to_string(),
                vec![
                    "--no-install".into(),
                    "tsc".into(),
                    "--noEmit".into(),
                    "--pretty".into(),
                    "false".into(),
                ],
            )
        };
        let spec = TerminalRunSpec {
            executable: exe,
            args: argv,
            cwd_relative: cwd_rel.clone(),
            timeout_ms: 35_000,
            env: BTreeMap::new(),
        };
        match run_terminal_command(workspace_root, spec, cancel_rx.clone()).await {
            Ok(res) => {
                checks_run.push("typescript:tsc".into());
                diagnostics.extend(parse_tsc_diagnostics(&res.full_log, Some(workspace_root)));
            }
            Err(e) => skipped_checks.push(format!("typescript:tsc ({e})")),
        }
    } else if kind == "typescript" && !has_tsconfig {
        skipped_checks.push("typescript:tsc (no tsconfig.json found)".into());
    }

    if (kind == "auto" || kind == "eslint") && has_eslint {
        let local_eslint = if cfg!(windows) {
            target_dir.join("node_modules/.bin/eslint.cmd")
        } else {
            target_dir.join("node_modules/.bin/eslint")
        };
        let (exe, argv) = if local_eslint.is_file() {
            (
                local_eslint.to_string_lossy().to_string(),
                vec!["--format".into(), "json".into(), ".".into()],
            )
        } else {
            (
                if cfg!(windows) { "npx.cmd" } else { "npx" }.to_string(),
                vec![
                    "--no-install".into(),
                    "eslint".into(),
                    "--format".into(),
                    "json".into(),
                    ".".into(),
                ],
            )
        };
        let spec = TerminalRunSpec {
            executable: exe,
            args: argv,
            cwd_relative: cwd_rel.clone(),
            timeout_ms: 35_000,
            env: BTreeMap::new(),
        };
        match run_terminal_command(workspace_root, spec, cancel_rx.clone()).await {
            Ok(res) => {
                checks_run.push("eslint".into());
                diagnostics.extend(parse_eslint_json_diagnostics(
                    &res.full_log,
                    Some(workspace_root),
                ));
            }
            Err(e) => skipped_checks.push(format!("eslint ({e})")),
        }
    } else if kind == "eslint" && !has_eslint {
        skipped_checks.push("eslint (no eslint config found)".into());
    }

    if (kind == "auto" || kind == "python") && has_python {
        let ruff_spec = TerminalRunSpec {
            executable: "ruff".into(),
            args: vec!["check".into(), "--output-format".into(), "json".into(), ".".into()],
            cwd_relative: cwd_rel.clone(),
            timeout_ms: 25_000,
            env: BTreeMap::new(),
        };
        match run_terminal_command(workspace_root, ruff_spec, cancel_rx.clone()).await {
            Ok(res) => {
                checks_run.push("python:ruff".into());
                diagnostics.extend(parse_ruff_json_diagnostics(
                    &res.full_log,
                    Some(workspace_root),
                ));
            }
            Err(_) => {
                skipped_checks.push("python:ruff (ruff not installed)".into());
            }
        }
    } else if kind == "python" && !has_python {
        skipped_checks.push("python (no Python project files found)".into());
    }

    if checks_run.is_empty() && skipped_checks.is_empty() {
        skipped_checks.push("no supported project manifest detected".into());
    }

    let error_count = diagnostics.iter().filter(|d| d.severity == "error").count();
    let warning_count = diagnostics
        .iter()
        .filter(|d| d.severity == "warning")
        .count();
    let truncated = diagnostics.len() > max_diags;
    diagnostics.truncate(max_diags);

    Ok(json!({
        "ok": error_count == 0,
        "checks_run": checks_run,
        "skipped_checks": skipped_checks,
        "error_count": error_count,
        "warning_count": warning_count,
        "truncated": truncated,
        "diagnostics": diagnostics,
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CodeSymbolEntry {
    pub name: String,
    pub kind: String,
    pub line: usize,
    pub visibility: String,
    pub signature: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
}

pub fn extract_code_outline(
    workspace_root: &Path,
    rel_path: &str,
    max_symbols: usize,
) -> Result<Value> {
    const MAX_BYTES: u64 = 512 * 1024;
    let abs = resolve_within_workspace(workspace_root, rel_path)?;
    if !abs.is_file() {
        return Err(anyhow!("Target path is not a file: {rel_path}"));
    }
    let meta = std::fs::metadata(&abs)?;
    if meta.len() > MAX_BYTES {
        return Err(anyhow!(
            "File exceeds 512KB limit for code_outline ({} bytes)",
            meta.len()
        ));
    }
    let content = std::fs::read_to_string(&abs)?;
    let ext = abs
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let cap = max_symbols.clamp(1, 500);
    let (language, all_symbols) = extract_symbols_for_extension(&ext, &content);
    let total = all_symbols.len();
    let truncated = total > cap;
    let symbols: Vec<CodeSymbolEntry> = all_symbols.into_iter().take(cap).collect();

    Ok(json!({
        "path": rel_path.replace('\\', "/"),
        "language": language,
        "total_symbols": total,
        "truncated": truncated,
        "symbols": symbols,
    }))
}

fn extract_symbols_for_extension(ext: &str, content: &str) -> (&'static str, Vec<CodeSymbolEntry>) {
    match ext {
        "rs" => ("rust", parse_rust_outline(content)),
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" => ("typescript", parse_ts_js_outline(content)),
        "py" => ("python", parse_python_outline(content)),
        "go" => ("go", parse_go_outline(content)),
        "md" | "markdown" => ("markdown", parse_markdown_outline(content)),
        "json" => ("json", parse_json_outline(content)),
        _ => ("text", Vec::new()),
    }
}

fn parse_rust_outline(content: &str) -> Vec<CodeSymbolEntry> {
    let re = Regex::new(
        r"^(pub(?:\([^)]*\))?\s+)?(?:(async|unsafe|const)\s+)*(fn|struct|enum|trait|impl|mod|type|const)\s+([A-Za-z_][A-Za-z0-9_<>:]*)",
    )
    .unwrap();
    let mut out = Vec::new();
    for (idx, raw) in content.lines().enumerate() {
        let trimmed = raw.trim();
        if trimmed.starts_with("//") || trimmed.starts_with("/*") {
            continue;
        }
        if let Some(caps) = re.captures(trimmed) {
            let vis = caps
                .get(1)
                .map(|m| m.as_str().trim().to_string())
                .unwrap_or_else(|| "private".into());
            let kind = caps[3].to_string();
            let name = caps[4].to_string();
            out.push(CodeSymbolEntry {
                name,
                kind,
                line: idx + 1,
                visibility: vis,
                signature: trimmed.chars().take(160).collect(),
                parent: None,
            });
        }
    }
    out
}

fn parse_ts_js_outline(content: &str) -> Vec<CodeSymbolEntry> {
    let re_decl = Regex::new(
        r"^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:(async)\s+)?(function\*?|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)",
    )
    .unwrap();
    let re_const_fn = Regex::new(
        r"^(export\s+)?(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>",
    )
    .unwrap();
    let re_method = Regex::new(
        r"^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{}()]*>)?\s*\([^)]*\)\s*(?::\s*[^\{=;]+)?\{",
    )
    .unwrap();
    let mut out = Vec::new();
    let mut brace_depth: usize = 0;
    let mut class_stack: Vec<(usize, String)> = Vec::new();
    for (idx, raw) in content.lines().enumerate() {
        let trimmed = raw.trim();
        let closes_leading = trimmed.starts_with('}');
        let eff_depth = if closes_leading {
            brace_depth.saturating_sub(trimmed.chars().take_while(|&c| c == '}').count())
        } else {
            brace_depth
        };
        while class_stack.last().is_some_and(|(cd, _)| eff_depth < *cd) {
            class_stack.pop();
        }
        let skip_match = trimmed.starts_with("//") || trimmed.starts_with("/*") || trimmed.starts_with('*');
        if !skip_match {
            if let Some(caps) = re_decl.captures(trimmed) {
                let vis = if caps.get(1).is_some() {
                    "export"
                } else {
                    "local"
                };
                let kind = caps[3].trim_end_matches('*').to_string();
                let name = caps[4].to_string();
                out.push(CodeSymbolEntry {
                    name: name.clone(),
                    kind: kind.clone(),
                    line: idx + 1,
                    visibility: vis.into(),
                    signature: trimmed.chars().take(160).collect(),
                    parent: class_stack.last().map(|(_, cn)| cn.clone()),
                });
                if kind == "class" && trimmed.contains('{') && !trimmed.contains('}') {
                    let open_cnt = trimmed.matches('{').count();
                    let close_cnt = trimmed.matches('}').count();
                    let next_depth = brace_depth + open_cnt - close_cnt.min(brace_depth + open_cnt);
                    if next_depth > brace_depth {
                        class_stack.push((brace_depth + 1, name));
                    }
                }
            } else if let Some(caps) = re_const_fn.captures(trimmed) {
                let vis = if caps.get(1).is_some() {
                    "export"
                } else {
                    "local"
                };
                out.push(CodeSymbolEntry {
                    name: caps[3].to_string(),
                    kind: "function".into(),
                    line: idx + 1,
                    visibility: vis.into(),
                    signature: trimmed.chars().take(160).collect(),
                    parent: class_stack.last().map(|(_, cn)| cn.clone()),
                });
            } else if let Some((_, ref cls_name)) = class_stack.last().filter(|(cd, _)| eff_depth == *cd) {
                if let Some(caps) = re_method.captures(trimmed) {
                    let mname = caps[1].to_string();
                    if !matches!(
                        mname.as_str(),
                        "if" | "else" | "for" | "while" | "switch" | "catch" | "with" | "return"
                    ) {
                        let vis = if trimmed.starts_with("private ") {
                            "private"
                        } else if trimmed.starts_with("protected ") {
                            "protected"
                        } else {
                            "public"
                        };
                        out.push(CodeSymbolEntry {
                            name: mname,
                            kind: "method".into(),
                            line: idx + 1,
                            visibility: vis.into(),
                            signature: trimmed.chars().take(160).collect(),
                            parent: Some(cls_name.clone()),
                        });
                    }
                }
            }
        }
        let open_cnt = raw.matches('{').count();
        let close_cnt = raw.matches('}').count();
        brace_depth = (brace_depth + open_cnt).saturating_sub(close_cnt);
        while class_stack.last().is_some_and(|(cd, _)| brace_depth < *cd) {
            class_stack.pop();
        }
    }
    out
}

fn parse_python_outline(content: &str) -> Vec<CodeSymbolEntry> {
    let re = Regex::new(r"^(\s*)(?:(async)\s+)?(class|def)\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap();
    let mut out = Vec::new();
    let mut current_class: Option<(usize, String)> = None;
    for (idx, raw) in content.lines().enumerate() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(caps) = re.captures(raw) {
            let indent = caps[1].len();
            let kind = caps[3].to_string();
            let name = caps[4].to_string();
            if kind == "class" {
                current_class = Some((indent, name.clone()));
            } else if let Some((cls_indent, _)) = &current_class {
                if indent <= *cls_indent {
                    current_class = None;
                }
            }
            let parent = if kind == "def" {
                current_class
                    .as_ref()
                    .filter(|(ci, _)| indent > *ci)
                    .map(|(_, cname)| cname.clone())
            } else {
                None
            };
            let vis = if name.starts_with('_') {
                "private"
            } else {
                "public"
            };
            out.push(CodeSymbolEntry {
                name,
                kind,
                line: idx + 1,
                visibility: vis.into(),
                signature: trimmed.chars().take(160).collect(),
                parent,
            });
        }
    }
    out
}

fn parse_go_outline(content: &str) -> Vec<CodeSymbolEntry> {
    let re_func = Regex::new(r"^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)").unwrap();
    let re_type = Regex::new(r"^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)").unwrap();
    let mut out = Vec::new();
    for (idx, raw) in content.lines().enumerate() {
        let trimmed = raw.trim();
        if let Some(caps) = re_func.captures(trimmed) {
            let name = caps[1].to_string();
            let vis = if name.chars().next().is_some_and(|c| c.is_uppercase()) {
                "exported"
            } else {
                "package"
            };
            out.push(CodeSymbolEntry {
                name,
                kind: "func".into(),
                line: idx + 1,
                visibility: vis.into(),
                signature: trimmed.chars().take(160).collect(),
                parent: None,
            });
        } else if let Some(caps) = re_type.captures(trimmed) {
            let name = caps[1].to_string();
            let vis = if name.chars().next().is_some_and(|c| c.is_uppercase()) {
                "exported"
            } else {
                "package"
            };
            out.push(CodeSymbolEntry {
                name,
                kind: caps[2].to_string(),
                line: idx + 1,
                visibility: vis.into(),
                signature: trimmed.chars().take(160).collect(),
                parent: None,
            });
        }
    }
    out
}

fn parse_markdown_outline(content: &str) -> Vec<CodeSymbolEntry> {
    let mut out = Vec::new();
    let mut in_fence = false;
    for (idx, raw) in content.lines().enumerate() {
        let trimmed = raw.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let hashes = trimmed.chars().take_while(|&c| c == '#').count();
        if (1..=6).contains(&hashes) {
            let title = trimmed[hashes..].trim();
            if !title.is_empty() {
                out.push(CodeSymbolEntry {
                    name: title.to_string(),
                    kind: format!("h{hashes}"),
                    line: idx + 1,
                    visibility: "public".into(),
                    signature: trimmed.chars().take(160).collect(),
                    parent: None,
                });
            }
        }
    }
    out
}

fn parse_json_outline(content: &str) -> Vec<CodeSymbolEntry> {
    let mut out = Vec::new();
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(content) {
        for (k, v) in map {
            let kind = match v {
                Value::Object(_) => "object",
                Value::Array(_) => "array",
                Value::String(_) => "string",
                Value::Number(_) => "number",
                Value::Bool(_) => "boolean",
                Value::Null => "null",
            };
            out.push(CodeSymbolEntry {
                name: k.clone(),
                kind: kind.into(),
                line: 1,
                visibility: "public".into(),
                signature: format!("\"{k}\": <{kind}>"),
                parent: None,
            });
        }
    }
    out
}

// ============================================================================
// F5: local_http_probe & db_inspect_query
// ============================================================================

pub async fn run_local_http_probe(
    db: &Database,
    workspace_root: Option<&Path>,
    args: &Value,
    confirmed_override: bool,
) -> Result<Value> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("request")
        .trim()
        .to_ascii_lowercase();
    let ws_str = workspace_root.map(|p| p.to_string_lossy().to_string());

    match action.as_str() {
        "endpoints" => {
            let ws = workspace_root.ok_or_else(|| anyhow!("Workspace root is required"))?;
            let endpoints = api_tester::scan_workspace_endpoints(ws);
            Ok(json!({
                "ok": true,
                "count": endpoints.len(),
                "endpoints": endpoints,
            }))
        }
        "history" => {
            let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(20) as usize;
            let items = api_tester::list_http_history(db, ws_str.as_deref(), limit)?;
            Ok(json!({
                "ok": true,
                "count": items.len(),
                "history": items,
            }))
        }
        "request" => {
            let url = args
                .get("url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("url is required"))?
                .to_string();
            let headers: BTreeMap<String, String> = args
                .get("headers")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let query: BTreeMap<String, String> = args
                .get("query")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let confirmed = confirmed_override
                || args
                    .get("confirmed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
            let input = HttpRequestInput {
                workspace_root: ws_str,
                method: args.get("method").and_then(|v| v.as_str()).map(String::from),
                url,
                headers,
                query,
                json_body: args.get("json_body").cloned(),
                body_text: args.get("body_text").and_then(|v| v.as_str()).map(String::from),
                confirmed,
                timeout_ms: args.get("timeout_ms").and_then(|v| v.as_u64()),
            };
            let mut res = api_tester::execute_http_request(db, input).await?;
            if let Some(obj) = res.as_object_mut() {
                if let Some(bt) = obj.get("body_text").and_then(|v| v.as_str()) {
                    if bt.chars().count() > 12_000 {
                        let truncated: String = bt.chars().take(12_000).collect();
                        obj.insert("body_text".into(), json!(truncated));
                        obj.insert("body_truncated".into(), json!(true));
                    }
                }
            }
            Ok(res)
        }
        other => Err(anyhow!("Unsupported local_http_probe action: {other}")),
    }
}

pub async fn run_db_inspect_query(
    db: &Database,
    workspace_root: Option<&Path>,
    args: &Value,
    approved_write: bool,
) -> Result<Value> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("tables")
        .trim()
        .to_ascii_lowercase();
    let ws_str = workspace_root.map(|p| p.to_string_lossy().to_string());
    let conn_id = args
        .get("connection_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let raw_url = args
        .get("url")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let kind = args.get("kind").and_then(|v| v.as_str());

    let mut fallback_conn_id: Option<String> = None;
    let mut fallback_url: Option<String> = None;
    if action != "discover" && conn_id.is_none() && raw_url.is_none() {
        let env_has_db_url = workspace_root
            .map(|ws| ws.join(".env"))
            .filter(|p| p.is_file())
            .and_then(|p| std::fs::read_to_string(p).ok())
            .is_some_and(|raw| {
                raw.lines().any(|line| {
                    line.trim()
                        .split_once('=')
                        .is_some_and(|(k, v)| k.trim().eq_ignore_ascii_case("DATABASE_URL") && !v.trim().is_empty())
                })
            });
        if !env_has_db_url {
            if let Ok((saved, discovered)) = db_explorer::list_db_connections(db, ws_str.as_deref()) {
                let same_ws = |a: &str, b: &str| -> bool {
                    let norm = |s: &str| -> String {
                        let p = std::path::Path::new(s.trim());
                        let canon = crate::security::dunce_canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
                        let out = canon.to_string_lossy().replace('\\', "/");
                        let trimmed = out.trim_end_matches('/').to_string();
                        if cfg!(windows) {
                            trimmed.to_ascii_lowercase()
                        } else {
                            trimmed
                        }
                    };
                    norm(a) == norm(b)
                };
                if let Some(ws) = ws_str.as_deref() {
                    if let Some(s) = saved
                        .iter()
                        .find(|c| c.workspace_root.as_deref().is_some_and(|w| same_ws(w, ws)))
                    {
                        fallback_conn_id = Some(s.id.clone());
                    }
                    if fallback_conn_id.is_none() {
                        if let Some(cand) = discovered.into_iter().find(|d| d.raw_ref.is_some()) {
                            fallback_url = cand.raw_ref;
                        }
                    }
                } else if saved.len() == 1 && saved[0].workspace_root.is_none() {
                    fallback_conn_id = Some(saved[0].id.clone());
                }
            }
        }
    }
    let eff_conn_id = conn_id.or(fallback_conn_id.as_deref());
    let eff_url = raw_url.or(fallback_url.as_deref());

    match action.as_str() {
        "discover" => {
            let (saved, discovered) = db_explorer::list_db_connections(db, ws_str.as_deref())?;
            Ok(json!({
                "ok": true,
                "saved": saved,
                "discovered": discovered,
            }))
        }
        "tables" => {
            let tables =
                db_explorer::list_tables(db, eff_conn_id, eff_url, kind, ws_str.as_deref()).await?;
            Ok(json!({
                "ok": true,
                "table_count": tables.len(),
                "tables": tables,
            }))
        }
        "rows" => {
            let table = args
                .get("table")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("table is required for action='rows'"))?;
            let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
            let offset = args.get("offset").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let res = db_explorer::fetch_table_rows(
                db,
                eff_conn_id,
                eff_url,
                kind,
                ws_str.as_deref(),
                table,
                limit,
                offset,
            )
            .await?;
            Ok(res)
        }
        "query" => {
            let sql = args
                .get("sql")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("sql is required for action='query'"))?;
            let confirmed = approved_write
                || args
                    .get("confirmed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
            let res = db_explorer::execute_sql_query(
                db,
                eff_conn_id,
                eff_url,
                kind,
                ws_str.as_deref(),
                sql,
                confirmed,
            )
            .await?;
            Ok(res)
        }
        other => Err(anyhow!("Unsupported db_inspect_query action: {other}")),
    }
}

// ============================================================================
// F6: env_audit & audit_packages
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvUsageLocation {
    pub file: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodeEnvUsage {
    pub key: String,
    pub locations: Vec<EnvUsageLocation>,
}

pub fn run_env_audit(
    db: &Database,
    workspace_root: &Path,
    include_locations: bool,
    max_files: usize,
) -> Result<Value> {
    let can_ws = dunce_canonicalize(workspace_root)?;
    let overview = vault::list_env_overview(db, &can_ws)?;
    let leak_scan = vault::scan_workspace_for_leaks(&can_ws)?;

    let re_js_dot = Regex::new(r"\b(?:process\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]{1,63})\b")?;
    let re_js_bracket =
        Regex::new(r#"\bprocess\.env\[['"]([A-Z][A-Z0-9_]{1,63})['"]\]"#)?;
    let re_rust_var =
        Regex::new(r#"\b(?:std::env::var(?:_os)?|env::var(?:_os)?|option_env!|env!)\(\s*"([A-Z][A-Z0-9_]{1,63})""#)?;
    let re_py_env = Regex::new(
        r#"\b(?:os\.getenv\(\s*|os\.environ\.get\(\s*|os\.environ\[)['"]([A-Z][A-Z0-9_]{1,63})['"]"#,
    )?;

    let mut code_map: BTreeMap<String, Vec<EnvUsageLocation>> = BTreeMap::new();
    let cap_files = max_files.clamp(1, 5000);
    let mut scanned_files = 0usize;

    for entry in WalkDir::new(&can_ws)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".next" | ".venv" | "venv"
            )
        })
        .filter_map(Result::ok)
    {
        if scanned_files >= cap_files {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let p = entry.path();
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(
            ext.as_str(),
            "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go"
        ) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > 256 * 1024 {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(p) else {
            continue;
        };
        scanned_files += 1;
        let rel = p
            .strip_prefix(&can_ws)
            .unwrap_or(p)
            .to_string_lossy()
            .replace('\\', "/");

        for (idx, line) in raw.lines().enumerate() {
            for re in [&re_js_dot, &re_js_bracket, &re_rust_var, &re_py_env] {
                for caps in re.captures_iter(line) {
                    let key = caps[1].to_string();
                    let locs = code_map.entry(key).or_default();
                    if locs.len() < 10 {
                        locs.push(EnvUsageLocation {
                            file: rel.clone(),
                            line: idx + 1,
                        });
                    }
                }
            }
        }
    }

    let mut env_keys: BTreeSet<String> = BTreeSet::new();
    let mut example_keys: BTreeSet<String> = BTreeSet::new();
    let mut empty_in_env: Vec<Value> = Vec::new();

    for f in &overview.files {
        let is_example =
            f.file == ".env.example" || f.file == ".env.sample" || f.file == ".env.template";
        for e in &f.entries {
            if is_example {
                example_keys.insert(e.key.clone());
            } else {
                env_keys.insert(e.key.clone());
                if e.is_empty {
                    empty_in_env.push(json!({ "file": f.file, "key": e.key, "line": e.line }));
                }
            }
        }
    }
    let vault_keys: BTreeSet<String> = overview
        .vault_secrets
        .iter()
        .map(|s| s.key_name.clone())
        .collect();
    let code_keys: BTreeSet<String> = code_map.keys().cloned().collect();

    let missing_everywhere: Vec<String> = code_keys
        .iter()
        .filter(|k| {
            !env_keys.contains(*k) && !example_keys.contains(*k) && !vault_keys.contains(*k)
        })
        .cloned()
        .collect();
    let missing_in_env: Vec<String> = code_keys
        .union(&example_keys)
        .filter(|k| !env_keys.contains(*k) && !vault_keys.contains(*k))
        .cloned()
        .collect();
    let missing_in_example: Vec<String> = code_keys
        .union(&env_keys)
        .filter(|k| !example_keys.contains(*k))
        .cloned()
        .collect();
    let unused_in_code: Vec<String> = env_keys
        .union(&example_keys)
        .filter(|k| !code_keys.contains(*k))
        .cloned()
        .collect();

    let code_usages: Vec<Value> = code_map
        .into_iter()
        .map(|(k, locs)| {
            if include_locations {
                json!({ "key": k, "locations": locs })
            } else {
                json!({ "key": k, "count": locs.len() })
            }
        })
        .collect();

    Ok(json!({
        "ok": missing_everywhere.is_empty() && leak_scan.ok,
        "scanned_files": scanned_files,
        "code_usages": code_usages,
        "env_files": overview.files,
        "vault_secrets": overview.vault_secrets,
        "missing_everywhere": missing_everywhere,
        "missing_in_env": missing_in_env,
        "missing_in_example": missing_in_example,
        "unused_in_code": unused_in_code,
        "empty_in_env": empty_in_env,
        "gitignore": overview.gitignore,
        "leak_scan": {
            "ok": leak_scan.ok,
            "finding_count": leak_scan.findings.len(),
            "tracked_env_files": leak_scan.tracked_env_files,
            "findings": leak_scan.findings,
        },
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackageFinding {
    pub manifest: String,
    pub ecosystem: String,
    pub package: String,
    pub spec: String,
    pub severity: String,
    pub category: String,
    pub message: String,
}

fn has_any_lockfile(dir: &Path, ws_root: &Path, names: &[&str]) -> bool {
    names
        .iter()
        .any(|n| dir.join(n).is_file() || ws_root.join(n).is_file())
}

fn check_unpinned_spec(spec: &str) -> Option<&'static str> {
    let s = spec.trim();
    if s.is_empty() || s == "*" || s.eq_ignore_ascii_case("latest") {
        return Some("Wildcard or 'latest' dependency version is non-reproducible");
    }
    if s.starts_with("http://") || s.contains("git+http://") {
        return Some("Insecure plaintext HTTP dependency reference");
    }
    if s.starts_with("git+") || s.starts_with("github:") {
        return Some("Unpinned VCS dependency reference");
    }
    if s.starts_with(">=") && !s.contains('<') && !s.contains(',') {
        return Some("Open-ended '>=' dependency constraint without upper bound");
    }
    None
}

fn parse_simple_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw
        .trim()
        .trim_start_matches(|c: char| !c.is_ascii_digit());
    let core = cleaned.split(['-', '+', ' ', ',']).next().unwrap_or("");
    let mut parts = core.split('.');
    let maj = parts.next()?.parse::<u64>().ok()?;
    let min = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let pat = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    Some((maj, min, pat))
}

fn check_advisory(ecosystem: &str, name: &str, spec: &str) -> Option<(&'static str, &'static str)> {
    let lower = name.trim().to_ascii_lowercase();
    let ver = parse_simple_semver(spec);
    match ecosystem {
        "npm" => match lower.as_str() {
            "request" => Some(("medium", "Deprecated package 'request'; migrate to native fetch or undici")),
            "node-uuid" => Some(("medium", "Deprecated 'node-uuid'; replace with 'uuid'")),
            "faker" => Some(("high", "Deprecated/compromised 'faker' package; migrate to '@faker-js/faker'")),
            "event-stream" => Some(("critical", "Historical supply-chain compromised package 'event-stream'")),
            "lodash" if ver.is_some_and(|v| v < (4, 17, 21)) => {
                Some(("high", "lodash < 4.17.21 has known prototype pollution CVEs; upgrade >= 4.17.21"))
            }
            "minimist" if ver.is_some_and(|v| v < (1, 2, 6)) => {
                Some(("high", "minimist < 1.2.6 has prototype pollution CVEs; upgrade >= 1.2.6"))
            }
            "axios" if ver.is_some_and(|v| v < (1, 6, 0)) => {
                Some(("medium", "axios < 1.6.0 has known SSRF/CSRF advisories; upgrade >= 1.6.0"))
            }
            "jsonwebtoken" if ver.is_some_and(|v| v < (9, 0, 0)) => {
                Some(("high", "jsonwebtoken < 9.0.0 has algorithm confusion CVEs; upgrade >= 9.0.0"))
            }
            "semver" if ver.is_some_and(|v| v < (7, 5, 2)) => {
                Some(("medium", "semver < 7.5.2 has ReDoS vulnerability; upgrade >= 7.5.2"))
            }
            _ => None,
        },
        "cargo" => match lower.as_str() {
            "failure" => Some(("medium", "Deprecated crate 'failure'; migrate to 'anyhow' or 'thiserror'")),
            "chrono" if ver.is_some_and(|v| v < (0, 4, 20)) => {
                Some(("medium", "chrono < 0.4.20 affected by RUSTSEC-2020-0159; upgrade >= 0.4.20"))
            }
            "time" if ver.is_some_and(|v| v < (0, 3, 20)) => {
                Some(("medium", "time < 0.3.20 affected by RUSTSEC-2020-0071; upgrade >= 0.3.20"))
            }
            _ => None,
        },
        "python" => match lower.as_str() {
            "pycrypto" => Some(("high", "Unmaintained/vulnerable 'pycrypto'; migrate to 'pycryptodome' or 'cryptography'")),
            "nose" => Some(("low", "Unmaintained 'nose' test runner; migrate to 'pytest'")),
            "pyyaml" if ver.is_some_and(|v| v < (5, 4, 0)) => {
                Some(("high", "pyyaml < 5.4 has arbitrary code execution CVEs; upgrade >= 5.4"))
            }
            "requests" if ver.is_some_and(|v| v < (2, 31, 0)) => {
                Some(("medium", "requests < 2.31.0 leaks Proxy-Authorization on redirects; upgrade >= 2.31.0"))
            }
            "urllib3" if ver.is_some_and(|v| v < (1, 26, 18)) => {
                Some(("medium", "urllib3 < 1.26.18 has security advisories; upgrade >= 1.26.18"))
            }
            _ => None,
        },
        _ => None,
    }
}

fn parse_cargo_toml_deps(raw: &str) -> Vec<(String, String)> {
    let mut deps = Vec::new();
    let mut in_deps = false;
    let re_kv = Regex::new(r#"^([A-Za-z0-9_-]+)\s*=\s*(.+)$"#).unwrap();
    let re_ver = Regex::new(r#"version\s*=\s*["']([^"']+)["']"#).unwrap();

    for line in raw.lines() {
        let trimmed = line.split('#').next().unwrap_or("").trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let sec = trimmed.trim_matches(['[', ']']).trim();
            in_deps = matches!(
                sec,
                "dependencies"
                    | "dev-dependencies"
                    | "build-dependencies"
                    | "workspace.dependencies"
            ) || sec.ends_with(".dependencies")
                || sec.ends_with(".dev-dependencies");
            continue;
        }
        if !in_deps {
            continue;
        }
        if let Some(caps) = re_kv.captures(trimmed) {
            let name = caps[1].to_string();
            let rhs = caps[2].trim();
            let spec = if rhs.starts_with('"') || rhs.starts_with('\'') {
                rhs.trim_matches(['"', '\'']).to_string()
            } else if let Some(vc) = re_ver.captures(rhs) {
                vc[1].to_string()
            } else if rhs.contains("git") {
                "git+unpinned".to_string()
            } else {
                "".to_string()
            };
            if !spec.is_empty() {
                deps.push((name, spec));
            }
        }
    }
    deps
}

fn parse_pyproject_deps(raw: &str) -> Vec<(String, String)> {
    let mut deps = Vec::new();
    let mut in_poetry_deps = false;
    let mut in_pep621_array = false;
    let re_pep508 = Regex::new(r#"["']([A-Za-z0-9_.-]+)\s*([^"']*)["']"#).unwrap();
    let re_poetry_kv = Regex::new(r#"^([A-Za-z0-9_.-]+)\s*=\s*(.+)$"#).unwrap();

    for line in raw.lines() {
        let trimmed = line.split('#').next().unwrap_or("").trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let sec = trimmed.trim_matches(['[', ']']).trim();
            in_poetry_deps = sec == "tool.poetry.dependencies" || sec == "tool.poetry.dev-dependencies";
            in_pep621_array = false;
            continue;
        }
        if trimmed.starts_with("dependencies") && trimmed.contains('[') {
            in_pep621_array = !trimmed.ends_with(']');
            for caps in re_pep508.captures_iter(trimmed) {
                deps.push((caps[1].to_string(), caps[2].trim().to_string()));
            }
            continue;
        }
        if in_pep621_array {
            for caps in re_pep508.captures_iter(trimmed) {
                deps.push((caps[1].to_string(), caps[2].trim().to_string()));
            }
            if trimmed.ends_with(']') {
                in_pep621_array = false;
            }
            continue;
        }
        if in_poetry_deps {
            if let Some(caps) = re_poetry_kv.captures(trimmed) {
                let name = caps[1].to_string();
                if name.eq_ignore_ascii_case("python") {
                    continue;
                }
                let rhs = caps[2].trim().trim_matches(['"', '\'']).to_string();
                deps.push((name, rhs));
            }
        }
    }
    deps
}

pub async fn run_audit_packages(
    workspace_root: &Path,
    run_online_audit: bool,
    max_manifests: usize,
    cancel_rx: watch::Receiver<bool>,
) -> Result<Value> {
    let can_ws = dunce_canonicalize(workspace_root)?;
    let cap = max_manifests.clamp(1, 50);

    let mut manifests_scanned: Vec<String> = Vec::new();
    let mut missing_lockfiles: Vec<Value> = Vec::new();
    let mut findings: Vec<PackageFinding> = Vec::new();
    let mut manifest_dirs_npm: Vec<PathBuf> = Vec::new();
    let mut manifest_dirs_cargo: Vec<PathBuf> = Vec::new();

    for entry in WalkDir::new(&can_ws)
        .max_depth(6)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".next" | ".venv" | "venv"
            )
        })
        .filter_map(Result::ok)
    {
        if manifests_scanned.len() >= cap {
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let fname = entry.file_name().to_string_lossy().to_string();
        if !matches!(fname.as_str(), "package.json" | "Cargo.toml" | "pyproject.toml") {
            continue;
        }
        let p = entry.path();
        let dir = p.parent().unwrap_or(&can_ws).to_path_buf();
        let rel = p
            .strip_prefix(&can_ws)
            .unwrap_or(p)
            .to_string_lossy()
            .replace('\\', "/");
        let Ok(raw) = std::fs::read_to_string(p) else {
            continue;
        };
        manifests_scanned.push(rel.clone());

        match fname.as_str() {
            "package.json" => {
                manifest_dirs_npm.push(dir.clone());
                if !has_any_lockfile(
                    &dir,
                    &can_ws,
                    &[
                        "package-lock.json",
                        "pnpm-lock.yaml",
                        "yarn.lock",
                        "bun.lockb",
                        "bun.lock",
                    ],
                ) {
                    missing_lockfiles.push(json!({
                        "manifest": rel,
                        "ecosystem": "npm",
                        "expected": ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb"],
                    }));
                }
                if let Ok(pkg) = serde_json::from_str::<Value>(&raw) {
                    for section in ["dependencies", "devDependencies", "optionalDependencies"] {
                        if let Some(obj) = pkg.get(section).and_then(|v| v.as_object()) {
                            for (dep_name, dep_val) in obj {
                                let spec = dep_val.as_str().unwrap_or("").trim();
                                if let Some(msg) = check_unpinned_spec(spec) {
                                    findings.push(PackageFinding {
                                        manifest: rel.clone(),
                                        ecosystem: "npm".into(),
                                        package: dep_name.clone(),
                                        spec: spec.to_string(),
                                        severity: "medium".into(),
                                        category: "unpinned_spec".into(),
                                        message: msg.into(),
                                    });
                                }
                                if let Some((sev, msg)) = check_advisory("npm", dep_name, spec) {
                                    findings.push(PackageFinding {
                                        manifest: rel.clone(),
                                        ecosystem: "npm".into(),
                                        package: dep_name.clone(),
                                        spec: spec.to_string(),
                                        severity: sev.into(),
                                        category: "advisory".into(),
                                        message: msg.into(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
            "Cargo.toml" => {
                manifest_dirs_cargo.push(dir.clone());
                let deps = parse_cargo_toml_deps(&raw);
                if !deps.is_empty() && !has_any_lockfile(&dir, &can_ws, &["Cargo.lock"]) {
                    missing_lockfiles.push(json!({
                        "manifest": rel,
                        "ecosystem": "cargo",
                        "expected": ["Cargo.lock"],
                    }));
                }
                for (dep_name, spec) in deps {
                    if let Some(msg) = check_unpinned_spec(&spec) {
                        findings.push(PackageFinding {
                            manifest: rel.clone(),
                            ecosystem: "cargo".into(),
                            package: dep_name.clone(),
                            spec: spec.clone(),
                            severity: "medium".into(),
                            category: "unpinned_spec".into(),
                            message: msg.into(),
                        });
                    }
                    if let Some((sev, msg)) = check_advisory("cargo", &dep_name, &spec) {
                        findings.push(PackageFinding {
                            manifest: rel.clone(),
                            ecosystem: "cargo".into(),
                            package: dep_name,
                            spec,
                            severity: sev.into(),
                            category: "advisory".into(),
                            message: msg.into(),
                        });
                    }
                }
            }
            "pyproject.toml" => {
                let deps = parse_pyproject_deps(&raw);
                if !deps.is_empty()
                    && !has_any_lockfile(
                        &dir,
                        &can_ws,
                        &["uv.lock", "poetry.lock", "pdm.lock", "Pipfile.lock"],
                    )
                {
                    missing_lockfiles.push(json!({
                        "manifest": rel,
                        "ecosystem": "python",
                        "expected": ["uv.lock", "poetry.lock", "pdm.lock", "Pipfile.lock"],
                    }));
                }
                for (dep_name, spec) in deps {
                    if spec.is_empty() {
                        findings.push(PackageFinding {
                            manifest: rel.clone(),
                            ecosystem: "python".into(),
                            package: dep_name.clone(),
                            spec: "(unpinned)".into(),
                            severity: "low".into(),
                            category: "unpinned_spec".into(),
                            message: "Python dependency has no version constraint".into(),
                        });
                    } else if let Some(msg) = check_unpinned_spec(&spec) {
                        findings.push(PackageFinding {
                            manifest: rel.clone(),
                            ecosystem: "python".into(),
                            package: dep_name.clone(),
                            spec: spec.clone(),
                            severity: "medium".into(),
                            category: "unpinned_spec".into(),
                            message: msg.into(),
                        });
                    }
                    if let Some((sev, msg)) = check_advisory("python", &dep_name, &spec) {
                        findings.push(PackageFinding {
                            manifest: rel.clone(),
                            ecosystem: "python".into(),
                            package: dep_name,
                            spec,
                            severity: sev.into(),
                            category: "advisory".into(),
                            message: msg.into(),
                        });
                    }
                }
            }
            _ => {}
        }
    }

    let mut online_audit_notes: Vec<String> = Vec::new();
    if run_online_audit {
        let mut seen_npm_dirs = HashSet::new();
        for d in manifest_dirs_npm {
            if !seen_npm_dirs.insert(d.clone()) {
                continue;
            }
            let rel_dir = d
                .strip_prefix(&can_ws)
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .filter(|s| !s.is_empty());
            let spec = TerminalRunSpec {
                executable: if cfg!(windows) { "npm.cmd" } else { "npm" }.into(),
                args: vec!["audit".into(), "--json".into()],
                cwd_relative: rel_dir,
                timeout_ms: 25_000,
                env: BTreeMap::new(),
            };
            match run_terminal_command(&can_ws, spec, cancel_rx.clone()).await {
                Ok(res) => {
                    online_audit_notes.push(format!(
                        "npm audit exit={:?} ({})",
                        res.exit_code,
                        d.display()
                    ));
                }
                Err(e) => {
                    online_audit_notes.push(format!("npm audit skipped ({e})"));
                }
            }
        }
        if !manifest_dirs_cargo.is_empty() {
            let spec = TerminalRunSpec {
                executable: "cargo".into(),
                args: vec!["audit".into(), "--json".into()],
                cwd_relative: None,
                timeout_ms: 25_000,
                env: BTreeMap::new(),
            };
            match run_terminal_command(&can_ws, spec, cancel_rx).await {
                Ok(res) => {
                    online_audit_notes.push(format!("cargo audit exit={:?}", res.exit_code));
                }
                Err(e) => {
                    online_audit_notes.push(format!("cargo audit skipped ({e})"));
                }
            }
        }
    }

    let high_or_critical = findings
        .iter()
        .filter(|f| matches!(f.severity.as_str(), "high" | "critical"))
        .count();

    Ok(json!({
        "ok": high_or_critical == 0 && missing_lockfiles.is_empty(),
        "manifests_scanned": manifests_scanned,
        "missing_lockfiles": missing_lockfiles,
        "finding_count": findings.len(),
        "high_or_critical_count": high_or_critical,
        "findings": findings,
        "online_audit_notes": online_audit_notes,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn code_outline_extracts_rust_typescript_and_python_symbols() {
        let dir = tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join("src/sample.rs"),
            "pub struct Server {\n    port: u16,\n}\npub async fn start_server() {}\nfn internal_helper() {}\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("src/app.ts"),
            "export interface User { id: string }\nexport const greet = (name: string) => name;\nclass LocalCache {}\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("src/worker.py"),
            "class Runner:\n    async def step(self):\n        pass\ndef _private():\n    pass\n",
        )
        .unwrap();

        let rs = extract_code_outline(dir.path(), "src/sample.rs", 50).unwrap();
        assert_eq!(rs["language"], "rust");
        let rs_syms = rs["symbols"].as_array().unwrap();
        assert_eq!(rs_syms.len(), 3);
        assert_eq!(rs_syms[0]["name"], "Server");
        assert_eq!(rs_syms[0]["visibility"], "pub");
        assert_eq!(rs_syms[1]["name"], "start_server");
        assert_eq!(rs_syms[2]["visibility"], "private");

        let ts = extract_code_outline(dir.path(), "src/app.ts", 50).unwrap();
        assert_eq!(ts["language"], "typescript");
        let ts_syms = ts["symbols"].as_array().unwrap();
        assert_eq!(ts_syms.len(), 3);
        assert_eq!(ts_syms[1]["name"], "greet");
        assert_eq!(ts_syms[1]["kind"], "function");

        let py = extract_code_outline(dir.path(), "src/worker.py", 50).unwrap();
        let py_syms = py["symbols"].as_array().unwrap();
        assert_eq!(py_syms[1]["name"], "step");
        assert_eq!(py_syms[1]["parent"], "Runner");
        assert_eq!(py_syms[2]["visibility"], "private");
    }

    #[test]
    fn diagnostics_parsers_handle_cargo_tsc_and_eslint() {
        let cargo_ndjson = r#"{"reason":"compiler-message","message":{"code":{"code":"E0308"},"level":"error","message":"mismatched types","spans":[{"file_name":"src/main.rs","line_start":12,"column_start":5,"is_primary":true}]}}"#;
        let c = parse_cargo_json_diagnostics(cargo_ndjson, None);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].code.as_deref(), Some("E0308"));
        assert_eq!(c[0].line, Some(12));

        let tsc_out = "src/App.tsx(42,10): error TS2322: Type 'number' is not assignable to type 'string'.\n";
        let t = parse_tsc_diagnostics(tsc_out, None);
        assert_eq!(t.len(), 1);
        assert_eq!(t[0].code.as_deref(), Some("TS2322"));
        assert_eq!(t[0].line, Some(42));

        let eslint_out = r#"[{"filePath":"src/index.ts","messages":[{"ruleId":"no-unused-vars","severity":2,"message":"'x' is assigned a value but never used.","line":3,"column":7}]}]"#;
        let e = parse_eslint_json_diagnostics(eslint_out, None);
        assert_eq!(e.len(), 1);
        assert_eq!(e[0].severity, "error");
        assert_eq!(e[0].code.as_deref(), Some("no-unused-vars"));
    }

    #[tokio::test]
    async fn workspace_diagnostics_empty_workspace_skips_gracefully() {
        let dir = tempdir().unwrap();
        let (_tx, rx) = watch::channel(false);
        let res = run_workspace_diagnostics(dir.path(), &json!({}), rx)
            .await
            .unwrap();
        assert_eq!(res["ok"], true);
        assert!(res["skipped_checks"].as_array().unwrap().len() >= 1);
    }

    #[test]
    fn env_audit_cross_references_and_never_leaks_plaintext_secrets() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join("src/app.ts"),
            "const k = process.env.API_KEY;\nconst p = process.env.PORT;\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("src/main.rs"),
            "let db = std::env::var(\"DB_URL\").unwrap();\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join(".env"),
            "PORT=3000\nUNUSED_VAR=super_secret_plaintext_99999\nEMPTY_VAR=\n",
        )
        .unwrap();
        std::fs::write(dir.path().join(".env.example"), "PORT=\n").unwrap();

        let ws_str = dir.path().to_string_lossy().to_string();
        vault::upsert_vault_secret(
            &db,
            &ws_str,
            "VAULT_ONLY_TOKEN",
            "vault_plaintext_secret_88888",
            Some("test"),
        )
        .unwrap();

        let report = run_env_audit(&db, dir.path(), true, 200).unwrap();
        let serialized = serde_json::to_string(&report).unwrap();
        assert!(
            !serialized.contains("super_secret_plaintext_99999"),
            "env_audit must NEVER leak .env secret values!"
        );
        assert!(
            !serialized.contains("vault_plaintext_secret_88888"),
            "env_audit must NEVER leak Vault secret values!"
        );

        let missing_everywhere: Vec<String> = serde_json::from_value(report["missing_everywhere"].clone()).unwrap();
        assert!(missing_everywhere.contains(&"API_KEY".to_string()));
        assert!(missing_everywhere.contains(&"DB_URL".to_string()));

        let unused: Vec<String> = serde_json::from_value(report["unused_in_code"].clone()).unwrap();
        assert!(unused.contains(&"UNUSED_VAR".to_string()));

        let empty_arr = report["empty_in_env"].as_array().unwrap();
        assert!(empty_arr.iter().any(|x| x["key"] == "EMPTY_VAR"));
    }

    #[tokio::test]
    async fn audit_packages_detects_missing_lockfiles_unpinned_and_advisories() {
        let dir = tempdir().unwrap();
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"name":"demo","dependencies":{"request":"*","lodash":"4.17.15"}}"#,
        )
        .unwrap();
        std::fs::write(
            dir.path().join("Cargo.toml"),
            "[package]\nname=\"demo\"\nversion=\"0.1.0\"\n[dependencies]\nfailure = \"*\"\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("pyproject.toml"),
            "[project]\nname=\"demo\"\ndependencies=[\"pycrypto\", \"requests==2.25.0\"]\n",
        )
        .unwrap();

        let (_tx, rx) = watch::channel(false);
        let res = run_audit_packages(dir.path(), false, 20, rx).await.unwrap();
        assert_eq!(res["ok"], false);
        assert_eq!(res["missing_lockfiles"].as_array().unwrap().len(), 3);
        let findings = res["findings"].as_array().unwrap();
        assert!(findings.iter().any(|f| f["package"] == "request" && f["category"] == "advisory"));
        assert!(findings.iter().any(|f| f["package"] == "lodash" && f["severity"] == "high"));
        assert!(findings.iter().any(|f| f["package"] == "failure" && f["category"] == "unpinned_spec"));
        assert!(findings.iter().any(|f| f["package"] == "pycrypto" && f["severity"] == "high"));
    }

    #[tokio::test]
    async fn db_inspect_query_auto_discovers_sqlite_and_enforces_write_guard() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();

        // Without any DB in workspace, missing connection_id/url errors cleanly
        let empty_err = run_db_inspect_query(&db, Some(&ws), &json!({ "action": "tables" }), false).await;
        assert!(empty_err.is_err());

        let app_db = ws.join("app.db");
        {
            let conn = rusqlite::Connection::open(&app_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT);
                 INSERT INTO items(id, name) VALUES (1, 'alpha');",
            )
            .unwrap();
        }

        let disc = run_db_inspect_query(&db, Some(&ws), &json!({ "action": "discover" }), false)
            .await
            .unwrap();
        assert_eq!(disc["discovered"].as_array().unwrap().len(), 1);

        let tables = run_db_inspect_query(&db, Some(&ws), &json!({ "action": "tables" }), false)
            .await
            .unwrap();
        assert_eq!(tables["table_count"], 1);

        let rows = run_db_inspect_query(
            &db,
            Some(&ws),
            &json!({ "action": "rows", "table": "items" }),
            false,
        )
        .await
        .unwrap();
        assert_eq!(rows["rows"][0]["name"], "alpha");

        let blocked = run_db_inspect_query(
            &db,
            Some(&ws),
            &json!({ "action": "query", "sql": "DELETE FROM items WHERE id = 1" }),
            false,
        )
        .await;
        assert!(blocked.is_err());

        // Cross-workspace isolation: a saved DB in `ws` must NOT auto-resolve when querying `empty_ws`
        let _saved = db_explorer::create_db_connection(
            &db,
            "WS1 DB",
            Some("sqlite"),
            &app_db.to_string_lossy(),
            Some(&ws.to_string_lossy()),
        )
        .unwrap();
        let empty_ws = dir.path().join("empty_ws");
        std::fs::create_dir_all(&empty_ws).unwrap();
        let cross_ws_err = run_db_inspect_query(
            &db,
            Some(&empty_ws),
            &json!({ "action": "tables" }),
            false,
        )
        .await;
        assert!(
            cross_ws_err.is_err(),
            "run_db_inspect_query must not fall back to another workspace's saved DB connection"
        );
    }
}
