use axum::{
    extract::{
        ws::{rejection::WebSocketUpgradeRejection, Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::security::{dunce_canonicalize, scrub_child_env};
use crate::server::AppState;

#[derive(Debug, Deserialize)]
pub struct TerminalWsQuery {
    pub token: Option<String>,
    pub workspace_root: Option<String>,
    pub shell: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientFrame {
    Input {
        #[serde(default)]
        data: String,
    },
    Resize {
        #[serde(default)]
        #[allow(dead_code)]
        cols: i64,
        #[serde(default)]
        #[allow(dead_code)]
        rows: i64,
    },
    Signal {
        #[serde(default)]
        signal: String,
    },
    Close,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerFrame {
    Output { stream: &'static str, data: String },
    Exit { code: i32 },
    Error { data: String },
}

pub fn check_ws_auth(
    expected_token: Option<&str>,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> bool {
    let Some(expected) = expected_token else {
        return true;
    };
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        if let Some(bearer) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            if bearer.trim() == expected {
                return true;
            }
        }
    }
    if let Some(tok) = query_token {
        if tok.trim() == expected {
            return true;
        }
    }
    false
}

pub fn validate_terminal_workspace(
    requested: Option<&str>,
    fallback: &Path,
) -> std::result::Result<PathBuf, String> {
    let chosen = match requested.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => PathBuf::from(raw),
        None => fallback.to_path_buf(),
    };
    let canon = dunce_canonicalize(&chosen)
        .map_err(|_| format!("Invalid workspace_root: {}", chosen.display()))?;
    if !canon.is_dir() {
        return Err(format!("workspace_root is not a directory: {}", canon.display()));
    }
    Ok(canon)
}

pub fn resolve_shell_spec(shell: Option<&str>) -> std::result::Result<(&'static str, Vec<&'static str>), String> {
    let clean = shell
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("powershell")
        .to_ascii_lowercase();
    match clean.as_str() {
        "powershell" | "ps" => Ok((
            "powershell.exe",
            vec!["-NoLogo", "-NoProfile", "-Command", "-"],
        )),
        "pwsh" => Ok(("pwsh.exe", vec!["-NoLogo", "-NoProfile", "-Command", "-"])),
        "cmd" => Ok(("cmd.exe", vec!["/Q"])),
        other => Err(format!("Unsupported shell '{other}': expected powershell|pwsh|cmd")),
    }
}

fn normalize_terminal_input_bytes(raw: &str) -> Vec<u8> {
    // Convert standalone '\r' (xterm Enter) to "\r\n" while preserving existing "\r\n" and '\n'
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                out.push('\r');
                out.push('\n');
                let _ = chars.next();
            } else {
                out.push_str("\r\n");
            }
        } else {
            out.push(c);
        }
    }
    out.into_bytes()
}

pub async fn ws_terminal_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<TerminalWsQuery>,
    ws_res: std::result::Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    if !check_ws_auth(
        state.auth_token.as_deref(),
        &headers,
        query.token.as_deref(),
    ) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized WebSocket connection" })),
        )
            .into_response();
    }

    let workspace = match validate_terminal_workspace(
        query.workspace_root.as_deref(),
        &state.runtime_dir,
    ) {
        Ok(p) => p,
        Err(msg) => return (StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response(),
    };

    let (program, args) = match resolve_shell_spec(query.shell.as_deref()) {
        Ok(spec) => spec,
        Err(msg) => return (StatusCode::BAD_REQUEST, Json(json!({ "error": msg }))).into_response(),
    };

    let ws = match ws_res {
        Ok(w) => w,
        Err(rej) => return rej.into_response(),
    };

    ws.on_upgrade(move |socket| handle_terminal_socket(socket, workspace, program, args))
}

struct SpawnedShell {
    child_stdin: Option<tokio::process::ChildStdin>,
    kill_tx: mpsc::Sender<bool>,
    wait_task: Option<tokio::task::JoinHandle<()>>,
}

fn spawn_shell_instance(
    workspace: &PathBuf,
    program: &'static str,
    args: &[&'static str],
    out_tx: &mpsc::Sender<ServerFrame>,
) -> std::result::Result<SpawnedShell, String> {
    let mut cmd = Command::new(program);
    cmd.current_dir(workspace)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let scrubbed = scrub_child_env(&BTreeMap::new());
    cmd.env_clear();
    cmd.envs(&scrubbed);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| format!("Failed to spawn shell '{program}': {err}"))?;

    #[cfg(windows)]
    let job_guard = child
        .id()
        .and_then(crate::tools::attach_to_kill_on_close_job);

    let child_stdin = child.stdin.take();
    let mut child_stdout = child.stdout.take();
    let mut child_stderr = child.stderr.take();

    let out_tx_stdout = out_tx.clone();
    let stdout_task = tokio::spawn(async move {
        if let Some(ref mut reader) = child_stdout {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&buf[..n]).to_string();
                        if out_tx_stdout
                            .send(ServerFrame::Output {
                                stream: "stdout",
                                data: text,
                            })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
        }
    });

    let out_tx_stderr = out_tx.clone();
    let stderr_task = tokio::spawn(async move {
        if let Some(ref mut reader) = child_stderr {
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&buf[..n]).to_string();
                        if out_tx_stderr
                            .send(ServerFrame::Output {
                                stream: "stderr",
                                data: text,
                            })
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
        }
    });

    let (kill_tx, mut kill_rx) = mpsc::channel::<bool>(4);
    let out_tx_wait = out_tx.clone();
    let wait_task = tokio::spawn(async move {
        #[cfg(windows)]
        let _jg = job_guard;
        let (code, emit_exit) = tokio::select! {
            status = child.wait() => {
                (status.ok().and_then(|s| s.code()).unwrap_or(0), true)
            }
            emit_opt = kill_rx.recv() => {
                let _ = child.kill().await;
                (-1, emit_opt.unwrap_or(false))
            }
        };
        let _ = tokio::time::timeout(std::time::Duration::from_millis(250), stdout_task).await;
        let _ = tokio::time::timeout(std::time::Duration::from_millis(250), stderr_task).await;
        if emit_exit {
            let _ = out_tx_wait.send(ServerFrame::Exit { code }).await;
        }
    });

    Ok(SpawnedShell {
        child_stdin,
        kill_tx,
        wait_task: Some(wait_task),
    })
}

async fn handle_terminal_socket(
    socket: WebSocket,
    workspace: PathBuf,
    program: &'static str,
    args: Vec<&'static str>,
) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<ServerFrame>(256);

    let mut shell = match spawn_shell_instance(&workspace, program, &args, &out_tx) {
        Ok(s) => s,
        Err(err_text) => {
            let msg = serde_json::to_string(&ServerFrame::Error { data: err_text })
                .unwrap_or_default();
            let _ = ws_tx.send(Message::Text(msg)).await;
            let _ = ws_tx.close().await;
            return;
        }
    };

    let writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let Ok(json_str) = serde_json::to_string(&frame) {
                if ws_tx.send(Message::Text(json_str)).await.is_err() {
                    break;
                }
            }
        }
        let _ = ws_tx.close().await;
    });

    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            Message::Text(text) => {
                if let Ok(frame) = serde_json::from_str::<ClientFrame>(&text) {
                    match frame {
                        ClientFrame::Input { data } => {
                            if let Some(stdin) = shell.child_stdin.as_mut() {
                                let bytes = normalize_terminal_input_bytes(&data);
                                if stdin.write_all(&bytes).await.is_err()
                                    || stdin.flush().await.is_err()
                                {
                                    break;
                                }
                            }
                        }
                        ClientFrame::Resize { cols: _, rows: _ } => {}
                        ClientFrame::Signal { signal } => {
                            let sig = signal.trim().to_ascii_uppercase();
                            if matches!(sig.as_str(), "SIGINT" | "SIGTERM" | "SIGKILL" | "CTRL_C") {
                                if sig == "SIGINT" || sig == "CTRL_C" {
                                    drop(shell.child_stdin.take());
                                    let _ = shell.kill_tx.try_send(false);
                                    if let Some(wt) = shell.wait_task.take() {
                                        let _ = tokio::time::timeout(
                                            std::time::Duration::from_millis(400),
                                            wt,
                                        )
                                        .await;
                                    }
                                    match spawn_shell_instance(&workspace, program, &args, &out_tx) {
                                        Ok(next_shell) => {
                                            shell = next_shell;
                                            let _ = out_tx
                                                .send(ServerFrame::Output {
                                                    stream: "stdout",
                                                    data: "^C\r\n".to_string(),
                                                })
                                                .await;
                                        }
                                        Err(err_text) => {
                                            let _ = out_tx
                                                .send(ServerFrame::Error { data: err_text })
                                                .await;
                                            break;
                                        }
                                    }
                                } else {
                                    let _ = shell.kill_tx.send(true).await;
                                    break;
                                }
                            }
                        }
                        ClientFrame::Close => {
                            drop(shell.child_stdin.take());
                            let _ = shell.kill_tx.send(true).await;
                            break;
                        }
                    }
                } else if let Some(stdin) = shell.child_stdin.as_mut() {
                    let bytes = normalize_terminal_input_bytes(&text);
                    if stdin.write_all(&bytes).await.is_err() || stdin.flush().await.is_err() {
                        break;
                    }
                }
            }
            Message::Binary(bin) => {
                if let Some(stdin) = shell.child_stdin.as_mut() {
                    if stdin.write_all(&bin).await.is_err() || stdin.flush().await.is_err() {
                        break;
                    }
                }
            }
            Message::Close(_) => {
                drop(shell.child_stdin.take());
                let _ = shell.kill_tx.send(true).await;
                break;
            }
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }

    drop(shell.child_stdin.take());
    let _ = shell.kill_tx.try_send(false);
    drop(out_tx);
    if let Some(wt) = shell.wait_task.take() {
        let _ = tokio::time::timeout(std::time::Duration::from_millis(800), wt).await;
    }
    let _ = tokio::time::timeout(std::time::Duration::from_millis(500), writer_task).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;
    use tempfile::tempdir;

    #[test]
    fn ws_auth_checks_bearer_and_query_token() {
        let headers = HeaderMap::new();
        assert!(!check_ws_auth(Some("secret-123"), &headers, None));
        assert!(!check_ws_auth(Some("secret-123"), &headers, Some("wrong")));
        assert!(check_ws_auth(Some("secret-123"), &headers, Some("secret-123")));

        let mut bearer_headers = HeaderMap::new();
        bearer_headers.insert("authorization", HeaderValue::from_static("Bearer secret-123"));
        assert!(check_ws_auth(Some("secret-123"), &bearer_headers, None));
        assert!(check_ws_auth(None, &HeaderMap::new(), None));
    }

    #[test]
    fn shell_spec_and_workspace_validation() {
        assert_eq!(resolve_shell_spec(None).unwrap().0, "powershell.exe");
        assert_eq!(resolve_shell_spec(Some("cmd")).unwrap().0, "cmd.exe");
        assert!(resolve_shell_spec(Some("zsh")).is_err());

        let dir = tempdir().unwrap();
        assert!(validate_terminal_workspace(None, dir.path()).is_ok());
        assert!(validate_terminal_workspace(
            Some(dir.path().to_str().unwrap()),
            dir.path()
        )
        .is_ok());
        assert!(validate_terminal_workspace(Some("Z:\\definitely\\missing\\ws"), dir.path()).is_err());
        assert_eq!(normalize_terminal_input_bytes("echo hi\r"), b"echo hi\r\n");
    }
}
