use crate::checkpoints::record_runtime_write;
use crate::db::Database;
use crate::harness::normalize_workspace_scope;
use crate::security::{resolve_within_workspace, scrub_child_env, sha256_bytes};
use anyhow::{anyhow, Result};
use chrono::Utc;
use ignore::WalkBuilder;
use regex::Regex;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command as TokioCommand};
use tokio::sync::Mutex as AsyncMutex;

// ===========================================================================
// A. Warm Persistent LSP Server Pool
// ===========================================================================

struct WarmLspInner {
    child: Child,
    stdin: ChildStdin,
    reader: BufReader<ChildStdout>,
    open_versions: HashMap<String, i32>,
}

pub struct WarmLspSession {
    pub key: String,
    pub binary: String,
    pub workspace_root: PathBuf,
    next_id: AtomicI64,
    inner: AsyncMutex<WarmLspInner>,
    diagnostics: Arc<Mutex<HashMap<String, Vec<Value>>>>,
    #[cfg(windows)]
    _job_guard: Option<crate::tools::JobGuard>,
}

#[derive(Default)]
pub struct WarmLspPool {
    sessions: AsyncMutex<HashMap<String, Arc<WarmLspSession>>>,
}

async fn write_lsp_rpc(stdin: &mut ChildStdin, payload: &Value) -> Result<()> {
    let body = payload.to_string();
    let frame = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
    stdin.write_all(frame.as_bytes()).await?;
    stdin.flush().await?;
    Ok(())
}

async fn read_lsp_rpc_for_id(
    reader: &mut BufReader<ChildStdout>,
    target_id: i64,
    diagnostics: &Arc<Mutex<HashMap<String, Vec<Value>>>>,
) -> Result<Value> {
    for _ in 0..64 {
        let mut content_len: usize = 0;
        loop {
            let mut hdr = String::new();
            let n = reader.read_line(&mut hdr).await?;
            if n == 0 {
                return Err(anyhow!("Persistent LSP EOF"));
            }
            let trim = hdr.trim();
            if trim.is_empty() {
                break;
            }
            if let Some(rest) = trim.to_ascii_lowercase().strip_prefix("content-length:") {
                content_len = rest.trim().parse().unwrap_or(0);
            }
        }
        if content_len == 0 || content_len > 16 * 1024 * 1024 {
            continue;
        }
        let mut body_bytes = vec![0u8; content_len];
        reader.read_exact(&mut body_bytes).await?;
        let Ok(msg) = serde_json::from_slice::<Value>(&body_bytes) else {
            continue;
        };
        if msg.get("method").and_then(|v| v.as_str()) == Some("textDocument/publishDiagnostics") {
            if let Some(params_obj) = msg.get("params") {
                if let (Some(uri), Some(diags)) = (
                    params_obj.get("uri").and_then(|v| v.as_str()),
                    params_obj.get("diagnostics").and_then(|v| v.as_array()),
                ) {
                    if let Ok(mut map) = diagnostics.lock() {
                        map.insert(uri.to_string(), diags.clone());
                    }
                }
            }
        }
        if msg.get("id").and_then(|v| v.as_i64()) == Some(target_id) {
            return Ok(msg);
        }
    }
    Err(anyhow!("Persistent LSP response id {target_id} not received"))
}

impl WarmLspPool {
    pub fn new() -> Self {
        Self::default()
    }

    fn session_key(workspace_root: &Path, bin: &str) -> String {
        let ws = normalize_workspace_scope(workspace_root.to_str());
        format!("{ws}::{bin}")
    }

    async fn get_or_spawn_session(
        &self,
        workspace_root: &Path,
        bin: &str,
        bin_args: &[&str],
    ) -> Result<Arc<WarmLspSession>> {
        let key = Self::session_key(workspace_root, bin);
        let existing_opt = {
            let map = self.sessions.lock().await;
            map.get(&key).cloned()
        };
        if let Some(existing) = existing_opt {
            let alive = {
                let mut guard = existing.inner.lock().await;
                matches!(guard.child.try_wait(), Ok(None))
            };
            if alive {
                return Ok(existing);
            }
            let mut map = self.sessions.lock().await;
            map.remove(&key);
        }

        let root_uri = url::Url::from_directory_path(workspace_root)
            .map_err(|_| anyhow!("Invalid workspace URI"))?
            .to_string();

        let mut cmd = TokioCommand::new(bin);
        cmd.current_dir(workspace_root)
            .args(bin_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let env_map = scrub_child_env(&BTreeMap::new());
        cmd.env_clear();
        cmd.envs(&env_map);
        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = cmd.spawn()?;
        #[cfg(windows)]
        let job_guard = child.id().and_then(crate::tools::attach_to_kill_on_close_job);
        let mut stdin = child.stdin.take().ok_or_else(|| anyhow!("No LSP stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("No LSP stdout"))?;
        let mut reader = BufReader::new(stdout);
        let diagnostics = Arc::new(Mutex::new(HashMap::new()));

        let init_id = 1i64;
        let init_res = tokio::time::timeout(std::time::Duration::from_secs(8), async {
            write_lsp_rpc(
                &mut stdin,
                &json!({
                    "jsonrpc": "2.0",
                    "id": init_id,
                    "method": "initialize",
                    "params": {
                        "processId": std::process::id(),
                        "rootUri": root_uri,
                        "capabilities": {
                            "textDocument": {
                                "definition": { "dynamicRegistration": false },
                                "references": { "dynamicRegistration": false },
                                "rename": { "prepareSupport": true }
                            }
                        }
                    }
                }),
            )
            .await?;
            let _ = read_lsp_rpc_for_id(&mut reader, init_id, &diagnostics).await?;
            write_lsp_rpc(
                &mut stdin,
                &json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }),
            )
            .await?;
            Ok::<(), anyhow::Error>(())
        })
        .await;

        if init_res.is_err() || init_res.as_ref().is_ok_and(|r| r.is_err()) {
            let _ = child.kill().await;
            return Err(anyhow!("Failed to initialize warm LSP session for {bin}"));
        }

        let session = Arc::new(WarmLspSession {
            key: key.clone(),
            binary: bin.to_string(),
            workspace_root: workspace_root.to_path_buf(),
            next_id: AtomicI64::new(2),
            inner: AsyncMutex::new(WarmLspInner {
                child,
                stdin,
                reader,
                open_versions: HashMap::new(),
            }),
            diagnostics,
            #[cfg(windows)]
            _job_guard: job_guard,
        });

        let mut map = self.sessions.lock().await;
        map.insert(key, session.clone());
        Ok(session)
    }

    pub async fn notify_file_changed(&self, workspace_root: &Path, rel_path: &str) {
        let ws_scope = normalize_workspace_scope(workspace_root.to_str());
        let matching: Vec<Arc<WarmLspSession>> = {
            let map = self.sessions.lock().await;
            map.iter()
                .filter(|(k, _)| k.starts_with(&format!("{ws_scope}::")))
                .map(|(_, s)| s.clone())
                .collect()
        };
        if matching.is_empty() {
            return;
        }
        let Ok(abs_file) = resolve_within_workspace(workspace_root, rel_path) else {
            return;
        };
        let Ok(content) = std::fs::read_to_string(&abs_file) else {
            return;
        };
        let Ok(file_uri) = url::Url::from_file_path(&abs_file).map(|u| u.to_string()) else {
            return;
        };
        for sess in matching {
            let mut guard = sess.inner.lock().await;
            let next_ver = guard
                .open_versions
                .get(&file_uri)
                .map(|v| *v + 1)
                .unwrap_or(1);
            let msg = if guard.open_versions.contains_key(&file_uri) {
                json!({
                    "jsonrpc": "2.0",
                    "method": "textDocument/didChange",
                    "params": {
                        "textDocument": { "uri": file_uri, "version": next_ver },
                        "contentChanges": [{ "text": content }]
                    }
                })
            } else {
                json!({
                    "jsonrpc": "2.0",
                    "method": "textDocument/didOpen",
                    "params": {
                        "textDocument": {
                            "uri": file_uri,
                            "languageId": Path::new(rel_path).extension().and_then(|e| e.to_str()).unwrap_or("plaintext"),
                            "version": next_ver,
                            "text": content
                        }
                    }
                })
            };
            guard.open_versions.insert(file_uri.clone(), next_ver);
            let _ = write_lsp_rpc(&mut guard.stdin, &msg).await;
        }
    }

    pub async fn query_position(
        &self,
        workspace_root: &Path,
        bin: &str,
        bin_args: &[&str],
        rel_path: &str,
        line0: u64,
        char0: u64,
        action: &str,
        new_name: Option<&str>,
    ) -> Result<Option<Value>> {
        let abs_file = resolve_within_workspace(workspace_root, rel_path)?;
        let content = std::fs::read_to_string(&abs_file)?;
        let file_uri = url::Url::from_file_path(&abs_file)
            .map_err(|_| anyhow!("Invalid file URI"))?
            .to_string();

        let sess = match self.get_or_spawn_session(workspace_root, bin, bin_args).await {
            Ok(s) => s,
            Err(_) => return Ok(None),
        };

        let mut guard = sess.inner.lock().await;
        let prev_ver = guard.open_versions.get(&file_uri).copied();
        let next_ver = prev_ver.map(|v| v + 1).unwrap_or(1);

        let sync_msg = if prev_ver.is_some() {
            json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didChange",
                "params": {
                    "textDocument": { "uri": file_uri, "version": next_ver },
                    "contentChanges": [{ "text": content }]
                }
            })
        } else {
            json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didOpen",
                "params": {
                    "textDocument": {
                        "uri": file_uri,
                        "languageId": Path::new(rel_path).extension().and_then(|e| e.to_str()).unwrap_or("plaintext"),
                        "version": next_ver,
                        "text": content
                    }
                }
            })
        };
        guard.open_versions.insert(file_uri.clone(), next_ver);

        let req_id = sess.next_id.fetch_add(1, Ordering::Relaxed);
        let method = match action {
            "definition" => "textDocument/definition",
            "rename" => "textDocument/rename",
            _ => "textDocument/references",
        };
        let mut req_params = json!({
            "textDocument": { "uri": file_uri },
            "position": { "line": line0, "character": char0 }
        });
        if action == "references" {
            req_params["context"] = json!({ "includeDeclaration": true });
        } else if action == "rename" {
            req_params["newName"] = json!(new_name.unwrap_or("renamed_symbol"));
        }

        let diags = sess.diagnostics.clone();
        let exec = tokio::time::timeout(std::time::Duration::from_secs(8), async {
            write_lsp_rpc(&mut guard.stdin, &sync_msg).await?;
            write_lsp_rpc(
                &mut guard.stdin,
                &json!({ "jsonrpc": "2.0", "id": req_id, "method": method, "params": req_params }),
            )
            .await?;
            read_lsp_rpc_for_id(&mut guard.reader, req_id, &diags).await
        })
        .await;

        match exec {
            Ok(Ok(reply)) => {
                let cached_diags = diags
                    .lock()
                    .ok()
                    .and_then(|m| m.get(&file_uri).cloned())
                    .unwrap_or_default();
                Ok(Some(json!({
                    "action": action,
                    "provider": format!("warm_lsp:{bin}"),
                    "warm_session": true,
                    "result": reply.get("result").cloned().unwrap_or(Value::Null),
                    "cached_diagnostics": cached_diags,
                })))
            }
            _ => {
                let _ = guard.child.start_kill();
                drop(guard);
                let mut map = self.sessions.lock().await;
                map.remove(&sess.key);
                Ok(None)
            }
        }
    }

    pub async fn stats(&self) -> Vec<Value> {
        let map = self.sessions.lock().await;
        map.values()
            .map(|s| {
                json!({
                    "key": s.key,
                    "binary": s.binary,
                    "workspace_root": s.workspace_root.to_string_lossy(),
                })
            })
            .collect()
    }

    pub async fn shutdown_all(&self) {
        let items: Vec<Arc<WarmLspSession>> = {
            let mut map = self.sessions.lock().await;
            map.drain().map(|(_, s)| s).collect()
        };
        for sess in items {
            let mut guard = sess.inner.lock().await;
            let _ = write_lsp_rpc(
                &mut guard.stdin,
                &json!({ "jsonrpc": "2.0", "id": 999_999, "method": "shutdown", "params": null }),
            )
            .await;
            let _ = guard.child.start_kill();
        }
    }
}

// ===========================================================================
// B. Scope-Aware Structural AST Lexer & Symbol Editor
// ===========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StructuralSymbol {
    pub kind: String,
    pub name: String,
    pub start_line: usize,
    pub end_line: usize,
    pub signature: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LexState {
    Code,
    LineComment,
    BlockComment,
    SingleQuote,
    DoubleQuote,
    TemplateQuote,
}

fn scan_code_byte_spans(source: &str, ext: &str) -> Vec<bool> {
    let bytes = source.as_bytes();
    let mut is_code = vec![true; bytes.len()];
    let hash_comments = matches!(ext.to_ascii_lowercase().as_str(), "py" | "sh" | "yaml" | "yml" | "toml");
    let mut state = LexState::Code;
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        let next = bytes.get(i + 1).copied().unwrap_or(0);
        match state {
            LexState::Code => {
                if b == b'/' && next == b'/' && !hash_comments {
                    is_code[i] = false;
                    is_code[i + 1] = false;
                    state = LexState::LineComment;
                    i += 2;
                    continue;
                }
                if b == b'/' && next == b'*' && !hash_comments {
                    is_code[i] = false;
                    is_code[i + 1] = false;
                    state = LexState::BlockComment;
                    i += 2;
                    continue;
                }
                if b == b'#' && hash_comments {
                    is_code[i] = false;
                    state = LexState::LineComment;
                    i += 1;
                    continue;
                }
                if b == b'"' {
                    is_code[i] = false;
                    state = LexState::DoubleQuote;
                    i += 1;
                    continue;
                }
                if b == b'\'' {
                    // Rust lifetimes (`'a`, `'static`) don't have a closing `'`; only treat `'x'` or JS/TS/Py strings as quotes.
                    let is_rust = ext.eq_ignore_ascii_case("rs");
                    let is_char_literal = is_rust
                        && (bytes.get(i + 2).copied() == Some(b'\'')
                            || (next == b'\\' && bytes.get(i + 3).copied() == Some(b'\'')));
                    if !is_rust || is_char_literal {
                        is_code[i] = false;
                        state = LexState::SingleQuote;
                        i += 1;
                        continue;
                    }
                }
                if b == b'`' {
                    is_code[i] = false;
                    state = LexState::TemplateQuote;
                    i += 1;
                    continue;
                }
                i += 1;
            }
            LexState::LineComment => {
                is_code[i] = false;
                if b == b'\n' {
                    state = LexState::Code;
                }
                i += 1;
            }
            LexState::BlockComment => {
                is_code[i] = false;
                if b == b'*' && next == b'/' {
                    is_code[i + 1] = false;
                    state = LexState::Code;
                    i += 2;
                    continue;
                }
                i += 1;
            }
            LexState::SingleQuote => {
                is_code[i] = false;
                if b == b'\\' && i + 1 < bytes.len() {
                    is_code[i + 1] = false;
                    i += 2;
                    continue;
                }
                if b == b'\'' {
                    state = LexState::Code;
                }
                i += 1;
            }
            LexState::DoubleQuote => {
                is_code[i] = false;
                if b == b'\\' && i + 1 < bytes.len() {
                    is_code[i + 1] = false;
                    i += 2;
                    continue;
                }
                if b == b'"' {
                    state = LexState::Code;
                }
                i += 1;
            }
            LexState::TemplateQuote => {
                is_code[i] = false;
                if b == b'\\' && i + 1 < bytes.len() {
                    is_code[i + 1] = false;
                    i += 2;
                    continue;
                }
                if b == b'`' {
                    state = LexState::Code;
                }
                i += 1;
            }
        }
    }
    is_code
}

/// Replace `old_name` with `new_name` ONLY on identifier token boundaries outside strings and comments.
pub fn scope_safe_rename_in_source(
    source: &str,
    ext: &str,
    old_name: &str,
    new_name: &str,
) -> (String, usize) {
    if old_name.is_empty() || old_name == new_name {
        return (source.to_string(), 0);
    }
    let code_mask = scan_code_byte_spans(source, ext);
    let bytes = source.as_bytes();
    let old_bytes = old_name.as_bytes();
    let mut out = String::with_capacity(source.len());
    let mut count = 0usize;
    let mut i = 0usize;
    let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';

    while i < bytes.len() {
        if code_mask[i]
            && i + old_bytes.len() <= bytes.len()
            && &bytes[i..i + old_bytes.len()] == old_bytes
            && (i..i + old_bytes.len()).all(|idx| code_mask[idx])
        {
            let before_ok = i == 0 || !is_ident(bytes[i - 1]);
            let after_ok = i + old_bytes.len() == bytes.len() || !is_ident(bytes[i + old_bytes.len()]);
            if before_ok && after_ok {
                out.push_str(new_name);
                count += 1;
                i += old_bytes.len();
                continue;
            }
        }
        // Push one UTF-8 char
        let ch = source[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, count)
}

static DECL_RUST_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|impl)\s+(?:<[^>]+>\s*)?([A-Za-z_][A-Za-z0-9_]*)")
        .unwrap()
});
static DECL_TS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(function|class|interface|type|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)")
        .unwrap()
});
static DECL_PY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap()
});
static DECL_GO_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:func\s+(?:\([^)]+\)\s*)?|type\s+)([A-Za-z_][A-Za-z0-9_]*)").unwrap()
});

pub fn scan_structural_symbols(source: &str, ext: &str) -> Vec<StructuralSymbol> {
    let norm = source.replace("\r\n", "\n");
    let lines: Vec<&str> = norm.split('\n').collect();
    let code_mask = scan_code_byte_spans(&norm, ext);
    let mut line_starts = Vec::with_capacity(lines.len());
    let mut offset = 0usize;
    for l in &lines {
        line_starts.push(offset);
        offset += l.len() + 1;
    }

    let ext_l = ext.to_ascii_lowercase();
    let mut out = Vec::new();

    if ext_l == "py" {
        for (idx, line) in lines.iter().enumerate() {
            let start_off = line_starts[idx];
            if start_off >= code_mask.len() || !code_mask[start_off] {
                continue;
            }
            if let Some(cap) = DECL_PY_RE.captures(line) {
                let indent = cap[1].len();
                let kind = if &cap[2] == "def" { "function" } else { "class" };
                let name = cap[3].to_string();
                let mut end_idx = idx;
                for j in (idx + 1)..lines.len() {
                    let t = lines[j].trim();
                    if t.is_empty() || t.starts_with('#') {
                        continue;
                    }
                    let cur_indent = lines[j].len() - lines[j].trim_start().len();
                    if cur_indent <= indent {
                        break;
                    }
                    end_idx = j;
                }
                out.push(StructuralSymbol {
                    kind: kind.to_string(),
                    name,
                    start_line: idx + 1,
                    end_line: end_idx + 1,
                    signature: line.trim().chars().take(140).collect(),
                });
            }
        }
        return out;
    }

    let mut line_brace_deltas: Vec<(i32, i32, bool)> = Vec::with_capacity(lines.len());
    let mut depth = 0i32;
    for (idx, line) in lines.iter().enumerate() {
        let start_b = line_starts[idx];
        let end_b = (start_b + line.len()).min(code_mask.len());
        let before_depth = depth;
        let mut saw_open = false;
        let bytes = norm.as_bytes();
        for bi in start_b..end_b {
            if !code_mask[bi] {
                continue;
            }
            if bytes[bi] == b'{' {
                depth += 1;
                saw_open = true;
            } else if bytes[bi] == b'}' {
                depth -= 1;
            }
        }
        line_brace_deltas.push((before_depth, depth, saw_open));
    }

    for (idx, line) in lines.iter().enumerate() {
        let start_off = line_starts[idx];
        let first_non_ws = line.len() - line.trim_start().len();
        let probe_off = (start_off + first_non_ws).min(code_mask.len().saturating_sub(1));
        if !code_mask.is_empty() && !code_mask[probe_off] {
            continue;
        }
        let matched: Option<(String, String)> = match ext_l.as_str() {
            "rs" => DECL_RUST_RE
                .captures(line)
                .map(|c| (c[1].to_string(), c[2].to_string())),
            "go" => DECL_GO_RE.captures(line).map(|c| {
                let kind = if line.trim_start().starts_with("func") {
                    "function"
                } else {
                    "type"
                };
                (kind.to_string(), c[1].to_string())
            }),
            "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" => DECL_TS_RE
                .captures(line)
                .map(|c| (c[1].to_string(), c[2].to_string())),
            _ => None,
        };
        let Some((kind, name)) = matched else {
            continue;
        };
        let base_depth = line_brace_deltas[idx].0;
        let mut seen_open = line_brace_deltas[idx].2;
        let mut end_idx = idx;
        if seen_open && line_brace_deltas[idx].1 <= base_depth {
            end_idx = idx;
        } else {
            for j in (idx + 1)..lines.len() {
                let (_, after_d, open_j) = line_brace_deltas[j];
                if open_j {
                    seen_open = true;
                }
                end_idx = j;
                if seen_open && after_d <= base_depth {
                    break;
                }
                if !seen_open && j > idx + 8 {
                    end_idx = idx;
                    break;
                }
            }
        }
        out.push(StructuralSymbol {
            kind,
            name,
            start_line: idx + 1,
            end_line: end_idx + 1,
            signature: line.trim().chars().take(140).collect(),
        });
    }
    out
}

pub fn ast_edit_symbol(
    workspace_root: &Path,
    rel_path: &str,
    symbol_name: &str,
    new_body: &str,
    dry_run: bool,
) -> Result<Value> {
    let abs = resolve_within_workspace(workspace_root, rel_path)?;
    let raw = std::fs::read_to_string(&abs)?;
    let has_crlf = raw.contains("\r\n");
    let norm = raw.replace("\r\n", "\n");
    let ext = abs.extension().and_then(|e| e.to_str()).unwrap_or("");
    let syms = scan_structural_symbols(&norm, ext);
    let sym = syms
        .into_iter()
        .find(|s| s.name == symbol_name)
        .ok_or_else(|| anyhow!("Structural symbol `{symbol_name}` not found in {rel_path}"))?;

    let lines: Vec<&str> = norm.split('\n').collect();
    let replacement_norm = new_body.replace("\r\n", "\n");
    let mut updated_lines: Vec<String> = Vec::with_capacity(lines.len());
    updated_lines.extend(lines[..sym.start_line - 1].iter().map(|s| (*s).to_string()));
    updated_lines.push(replacement_norm.trim_end_matches('\n').to_string());
    if sym.end_line < lines.len() {
        updated_lines.extend(lines[sym.end_line..].iter().map(|s| (*s).to_string()));
    }
    let mut next_content = updated_lines.join("\n");
    if has_crlf {
        next_content = next_content.replace('\n', "\r\n");
    }

    let diff = similar::TextDiff::from_lines(&raw, &next_content)
        .unified_diff()
        .context_radius(3)
        .header(&format!("a/{rel_path}"), &format!("b/{rel_path}"))
        .to_string();

    if !dry_run {
        std::fs::write(&abs, next_content.as_bytes())?;
        record_runtime_write(workspace_root, &abs);
    }

    Ok(json!({
        "ok": true,
        "path": rel_path,
        "symbol": sym.name,
        "kind": sym.kind,
        "replaced_lines": [sym.start_line, sym.end_line],
        "dry_run": dry_run,
        "diff": diff,
    }))
}

// ===========================================================================
// C. Persistent Hybrid BM25 + Trigram Semantic Codebase Index
// ===========================================================================

fn tokenize_code_terms(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = text.chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if ch.is_ascii_alphanumeric() {
            let prev = idx.checked_sub(1).and_then(|p| chars.get(p).copied());
            let split_camel = ch.is_ascii_uppercase()
                && prev.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit());
            if split_camel && !cur.is_empty() {
                if cur.len() >= 2 {
                    out.push(cur.to_ascii_lowercase());
                }
                cur.clear();
            }
            cur.push(ch);
        } else if !cur.is_empty() {
            if cur.len() >= 2 {
                out.push(cur.to_ascii_lowercase());
            }
            cur.clear();
        }
    }
    if cur.len() >= 2 {
        out.push(cur.to_ascii_lowercase());
    }
    out
}

fn fnv1a_32(s: &[u8]) -> u32 {
    let mut h: u32 = 0x811c_9dc5;
    for &b in s {
        h ^= b as u32;
        h = h.wrapping_mul(0x0100_0193);
    }
    h
}

fn compute_trigram_embedding(text: &str) -> Vec<f32> {
    const DIMS: usize = 64;
    let mut vec = vec![0.0f32; DIMS];
    let lower = text.to_ascii_lowercase();
    for term in tokenize_code_terms(&lower) {
        let idx = (fnv1a_32(term.as_bytes()) as usize) % DIMS;
        vec[idx] += 2.0;
        let tb = term.as_bytes();
        if tb.len() >= 3 {
            for win in tb.windows(3) {
                let tri_idx = (fnv1a_32(win) as usize) % DIMS;
                vec[tri_idx] += 1.0;
            }
        }
    }
    let norm = vec.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 1e-6 {
        for v in &mut vec {
            *v /= norm;
        }
    }
    vec
}

fn cosine_sim(a: &[f32], b: &[f32]) -> f32 {
    let len = a.len().min(b.len());
    let mut sum = 0.0f32;
    for i in 0..len {
        sum += a[i] * b[i];
    }
    sum
}

pub fn sync_workspace_index(db: &Database, workspace_root: &Path) -> Result<Value> {
    let scope = normalize_workspace_scope(workspace_root.to_str());
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock poisoned"))?;
    let mut existing_hashes: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT rel_path, MAX(file_hash) FROM code_search_index WHERE workspace_scope = ?1 GROUP BY rel_path",
        )?;
        let rows = stmt.query_map(params![scope], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for r in rows.flatten() {
            existing_hashes.insert(r.0, r.1);
        }
    }

    let walker = WalkBuilder::new(workspace_root)
        .hidden(true)
        .git_ignore(true)
        .filter_entry(|ent| {
            let name = ent.file_name().to_string_lossy().to_ascii_lowercase();
            !matches!(
                name.as_str(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".next" | ".venv" | "venv" | "__pycache__" | ".geminibots"
            )
        })
        .build();

    let mut active_paths: HashSet<String> = HashSet::new();
    let mut indexed_files = 0usize;
    let mut skipped_unchanged = 0usize;
    let mut total_chunks = 0usize;
    let now = Utc::now().to_rfc3339();

    for dent in walker.flatten() {
        if active_paths.len() >= 1_200 {
            break;
        }
        let path = dent.path();
        if !path.is_file() {
            continue;
        }
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        if !matches!(
            ext.as_str(),
            "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go" | "java" | "kt" | "cs" | "cpp" | "c" | "h" | "md" | "sql" | "toml" | "json"
        ) {
            continue;
        }
        let Ok(meta) = std::fs::metadata(path) else { continue; };
        if meta.len() > 256 * 1024 {
            continue;
        }
        let Ok(rel_p) = path.strip_prefix(workspace_root) else { continue; };
        let rel = rel_p.to_string_lossy().replace('\\', "/");
        active_paths.insert(rel.clone());

        let Ok(bytes) = std::fs::read(path) else { continue; };
        let file_hash = sha256_bytes(&bytes);
        if existing_hashes.get(&rel).is_some_and(|h| h == &file_hash) {
            skipped_unchanged += 1;
            continue;
        }
        let Ok(content) = String::from_utf8(bytes) else { continue; };
        conn.execute(
            "DELETE FROM code_search_index WHERE workspace_scope = ?1 AND rel_path = ?2",
            params![scope, rel],
        )?;

        let lines: Vec<&str> = content.lines().collect();
        let syms = scan_structural_symbols(&content, &ext);
        let mut chunks: Vec<(Option<String>, usize, usize, String)> = Vec::new();
        if !syms.is_empty() {
            for s in syms.into_iter().take(48) {
                let s_idx = s.start_line.saturating_sub(1).min(lines.len());
                let e_idx = s.end_line.min(lines.len());
                let chunk_txt = lines[s_idx..e_idx].join("\n").chars().take(4000).collect::<String>();
                if !chunk_txt.trim().is_empty() {
                    chunks.push((Some(s.name), s.start_line, s.end_line, chunk_txt));
                }
            }
        }
        if chunks.is_empty() && !lines.is_empty() {
            let mut start = 0usize;
            while start < lines.len() {
                let end = (start + 60).min(lines.len());
                let chunk_txt = lines[start..end].join("\n").chars().take(4000).collect::<String>();
                if !chunk_txt.trim().is_empty() {
                    chunks.push((None, start + 1, end, chunk_txt));
                }
                if end == lines.len() {
                    break;
                }
                start += 45;
            }
        }

        for (cidx, (sym_name, sline, eline, body)) in chunks.into_iter().enumerate() {
            let chunk_id = format!("c{cidx}_{sline}_{eline}");
            let mut tf: BTreeMap<String, usize> = BTreeMap::new();
            for t in tokenize_code_terms(&format!("{rel} {} {body}", sym_name.as_deref().unwrap_or(""))) {
                *tf.entry(t).or_insert(0) += 1;
            }
            let emb = compute_trigram_embedding(&format!("{rel} {} {body}", sym_name.as_deref().unwrap_or("")));
            conn.execute(
                "INSERT OR REPLACE INTO code_search_index(workspace_scope, rel_path, chunk_id, symbol_name, start_line, end_line, file_hash, content, tokens_json, vec_json, updated_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params![
                    scope,
                    rel,
                    chunk_id,
                    sym_name,
                    sline as i64,
                    eline as i64,
                    file_hash,
                    body,
                    serde_json::to_string(&tf).unwrap_or_default(),
                    serde_json::to_string(&emb).unwrap_or_default(),
                    now,
                ],
            )?;
            total_chunks += 1;
        }
        indexed_files += 1;
    }

    for stale in existing_hashes.keys() {
        if !active_paths.contains(stale) {
            let _ = conn.execute(
                "DELETE FROM code_search_index WHERE workspace_scope = ?1 AND rel_path = ?2",
                params![scope, stale],
            );
        }
    }

    Ok(json!({
        "ok": true,
        "indexed_files": indexed_files,
        "skipped_unchanged": skipped_unchanged,
        "chunks_written": total_chunks,
    }))
}

pub fn hybrid_semantic_search(
    db: &Database,
    workspace_root: &Path,
    query: &str,
    limit: usize,
) -> Result<Value> {
    let q = query.trim();
    if q.is_empty() {
        return Err(anyhow!("query is required for semantic_code_search"));
    }
    let sync_stats = sync_workspace_index(db, workspace_root)?;
    let scope = normalize_workspace_scope(workspace_root.to_str());
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock poisoned"))?;
    let mut stmt = conn.prepare(
        "SELECT rel_path, symbol_name, start_line, end_line, content, tokens_json, vec_json FROM code_search_index WHERE workspace_scope = ?1",
    )?;
    struct RowItem {
        rel_path: String,
        symbol_name: Option<String>,
        start_line: usize,
        end_line: usize,
        content: String,
        tf: HashMap<String, usize>,
        vec: Vec<f32>,
    }
    let rows: Vec<RowItem> = stmt
        .query_map(params![scope], |r| {
            let tf_s: String = r.get(5)?;
            let vec_s: String = r.get(6)?;
            Ok(RowItem {
                rel_path: r.get(0)?,
                symbol_name: r.get(1)?,
                start_line: r.get::<_, i64>(2)? as usize,
                end_line: r.get::<_, i64>(3)? as usize,
                content: r.get(4)?,
                tf: serde_json::from_str(&tf_s).unwrap_or_default(),
                vec: serde_json::from_str(&vec_s).unwrap_or_default(),
            })
        })?
        .filter_map(|x| x.ok())
        .collect();

    let n_docs = rows.len().max(1) as f64;
    let q_terms = tokenize_code_terms(q);
    let q_vec = compute_trigram_embedding(q);
    let avg_dl = (rows.iter().map(|r| r.tf.values().sum::<usize>()).sum::<usize>() as f64 / n_docs).max(1.0);

    let mut df: HashMap<String, usize> = HashMap::new();
    for term in &q_terms {
        let count = rows.iter().filter(|r| r.tf.contains_key(term)).count();
        df.insert(term.clone(), count);
    }

    let k1 = 1.5;
    let b = 0.75;
    let mut scored: Vec<(f64, Value)> = Vec::with_capacity(rows.len());
    for row in rows {
        let dl = row.tf.values().sum::<usize>().max(1) as f64;
        let mut bm25 = 0.0f64;
        for term in &q_terms {
            let tf_val = *row.tf.get(term).unwrap_or(&0) as f64;
            if tf_val == 0.0 {
                continue;
            }
            let df_val = *df.get(term).unwrap_or(&0) as f64;
            let idf = ((n_docs - df_val + 0.5) / (df_val + 0.5) + 1.0).ln();
            let numer = tf_val * (k1 + 1.0);
            let denom = tf_val + k1 * (1.0 - b + b * (dl / avg_dl));
            bm25 += idf * (numer / denom);
        }
        let cos = cosine_sim(&q_vec, &row.vec).max(0.0) as f64;
        let bm25_norm = bm25 / (bm25 + 2.5);
        let sym_bonus = row
            .symbol_name
            .as_deref()
            .is_some_and(|s| s.to_ascii_lowercase().contains(&q.to_ascii_lowercase()))
            as i32 as f64
            * 0.15;
        let score = 0.55 * bm25_norm + 0.45 * cos + sym_bonus;
        if score > 0.04 {
            scored.push((
                score,
                json!({
                    "path": row.rel_path,
                    "symbol_name": row.symbol_name,
                    "start_line": row.start_line,
                    "end_line": row.end_line,
                    "score": (score * 1000.0).round() / 1000.0,
                    "preview": row.content.lines().take(12).collect::<Vec<_>>().join("\n"),
                }),
            ));
        }
    }

    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(limit.clamp(1, 30));

    Ok(json!({
        "ok": true,
        "query": q,
        "sync": sync_stats,
        "matches": scored.into_iter().map(|(_, v)| v).collect::<Vec<_>>(),
    }))
}

// ===========================================================================
// D. Hard Token / Cost Budget Governor
// ===========================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BudgetDecision {
    Continue,
    WarnWrapUp(String),
    HardStop(String),
}

#[derive(Debug, Clone, Default)]
pub struct RunBudgetGovernor {
    pub max_cost_usd: Option<f64>,
    pub max_total_tokens: Option<u64>,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub estimated_cost_usd: f64,
    pub warned_80: bool,
    pub hard_stopped: bool,
}

impl RunBudgetGovernor {
    pub fn new(max_cost_usd: Option<f64>, max_total_tokens: Option<u64>) -> Self {
        Self {
            max_cost_usd: max_cost_usd.filter(|v| v.is_finite() && *v > 0.0),
            max_total_tokens: max_total_tokens.filter(|v| *v > 0),
            ..Default::default()
        }
    }

    pub fn record_turn(
        &mut self,
        prompt_tok: u64,
        completion_tok: u64,
        cached_tok: u64,
        prompt_rate_per_m: Option<f64>,
        completion_rate_per_m: Option<f64>,
    ) {
        self.prompt_tokens = self.prompt_tokens.saturating_add(prompt_tok);
        self.completion_tokens = self.completion_tokens.saturating_add(completion_tok);
        self.cached_tokens = self.cached_tokens.saturating_add(cached_tok);
        let p_rate = prompt_rate_per_m.unwrap_or(0.5);
        let c_rate = completion_rate_per_m.unwrap_or(1.5);
        let uncached_p = prompt_tok.saturating_sub(cached_tok) as f64;
        let cached_p = cached_tok as f64;
        self.estimated_cost_usd +=
            (uncached_p * p_rate + cached_p * p_rate * 0.25 + (completion_tok as f64) * c_rate)
                / 1_000_000.0;
    }

    pub fn evaluate(&mut self) -> BudgetDecision {
        let total_tok = self.prompt_tokens.saturating_add(self.completion_tokens);
        if let Some(max_tok) = self.max_total_tokens {
            if total_tok >= max_tok {
                self.hard_stopped = true;
                return BudgetDecision::HardStop(format!(
                    "Token budget limit reached ({total_tok}/{max_tok} tokens)."
                ));
            }
            if !self.warned_80 && (total_tok as f64) >= (max_tok as f64) * 0.8 {
                self.warned_80 = true;
                return BudgetDecision::WarnWrapUp(format!(
                    "Token budget at >=80% ({total_tok}/{max_tok} tokens). Finish final verification cleanly."
                ));
            }
        }
        if let Some(max_cost) = self.max_cost_usd {
            if self.estimated_cost_usd >= max_cost {
                self.hard_stopped = true;
                return BudgetDecision::HardStop(format!(
                    "Cost budget limit reached (${:.4}/${max_cost:.4}).",
                    self.estimated_cost_usd
                ));
            }
            if !self.warned_80 && self.estimated_cost_usd >= max_cost * 0.8 {
                self.warned_80 = true;
                return BudgetDecision::WarnWrapUp(format!(
                    "Cost budget at >=80% (${:.4}/${max_cost:.4}). Wrap up cleanly.",
                    self.estimated_cost_usd
                ));
            }
        }
        BudgetDecision::Continue
    }
}

// ===========================================================================
// E. Structured Compiler/Test Diagnostic Oracle & Affected-Test Selector
// ===========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StructuredDiagnostic {
    pub tool: String,
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub message: String,
}

static RUSTC_ERR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(error|warning)(?:\[(E\d+)\])?:\s*(.+)$").unwrap());
static RUSTC_LOC_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*-->\s+([^:\n]+):(\d+):(\d+)\s*$").unwrap());
static TSC_DIAG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([^\s()]+)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$").unwrap()
});
static PYTEST_FAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^FAILED\s+([^\s:]+)(?:::([^\s-]+))?\s*-\s*(.+)$").unwrap());
static VITEST_FAIL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"FAIL\s+([^\s]+\.(?:test|spec)\.[a-zA-Z0-9]+)").unwrap());

pub fn parse_structured_diagnostics(raw_output: &str) -> Vec<StructuredDiagnostic> {
    let norm = raw_output.replace("\r\n", "\n");
    let lines: Vec<&str> = norm.split('\n').collect();
    let mut out = Vec::new();
    let mut pending_rust: Option<(String, Option<String>, String)> = None;

    for line in &lines {
        let trimmed = line.trim_end();
        if let Some(cap) = TSC_DIAG_RE.captures(trimmed.trim()) {
            out.push(StructuredDiagnostic {
                tool: "tsc".into(),
                severity: cap[4].to_string(),
                code: Some(cap[5].to_string()),
                file: cap[1].replace('\\', "/"),
                line: cap[2].parse().unwrap_or(1),
                column: cap[3].parse().unwrap_or(1),
                message: cap[6].trim().to_string(),
            });
            continue;
        }
        if let Some(cap) = PYTEST_FAIL_RE.captures(trimmed.trim()) {
            out.push(StructuredDiagnostic {
                tool: "pytest".into(),
                severity: "error".into(),
                code: cap.get(2).map(|m| m.as_str().to_string()),
                file: cap[1].replace('\\', "/"),
                line: 1,
                column: 1,
                message: cap[3].trim().to_string(),
            });
            continue;
        }
        if let Some(cap) = VITEST_FAIL_RE.captures(trimmed.trim()) {
            out.push(StructuredDiagnostic {
                tool: "vitest".into(),
                severity: "error".into(),
                code: None,
                file: cap[1].replace('\\', "/"),
                line: 1,
                column: 1,
                message: "Test suite failure".to_string(),
            });
            continue;
        }
        if let Some(cap) = RUSTC_ERR_RE.captures(trimmed.trim()) {
            pending_rust = Some((
                cap[1].to_string(),
                cap.get(2).map(|m| m.as_str().to_string()),
                cap[3].trim().to_string(),
            ));
            continue;
        }
        if let Some((sev, code, msg)) = pending_rust.as_ref() {
            if let Some(loc) = RUSTC_LOC_RE.captures(trimmed) {
                out.push(StructuredDiagnostic {
                    tool: "cargo/rustc".into(),
                    severity: sev.clone(),
                    code: code.clone(),
                    file: loc[1].replace('\\', "/"),
                    line: loc[2].parse().unwrap_or(1),
                    column: loc[3].parse().unwrap_or(1),
                    message: msg.clone(),
                });
                pending_rust = None;
            }
        }
        if out.len() >= 40 {
            break;
        }
    }
    out
}

pub fn select_affected_tests(workspace_root: &Path, changed_files: &[String]) -> Value {
    let mut normalized: Vec<String> = changed_files
        .iter()
        .map(|s| s.trim().replace('\\', "/"))
        .filter(|s| !s.is_empty())
        .collect();
    if normalized.is_empty() {
        if let Ok(out) = std::process::Command::new("git")
            .args(["diff", "--name-only"])
            .current_dir(workspace_root)
            .output()
        {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    let clean = line.trim().replace('\\', "/");
                    if !clean.is_empty() {
                        normalized.push(clean);
                    }
                }
            }
        }
    }

    let mut commands: Vec<Value> = Vec::new();
    let mut seen_cmds: HashSet<String> = HashSet::new();
    let mut push_cmd = |scope: &str, cmd: String, reason: &str| {
        if seen_cmds.insert(cmd.clone()) {
            commands.push(json!({
                "scope": scope,
                "command": cmd,
                "reason": reason,
            }));
        }
    };

    for rel in &normalized {
        let lower = rel.to_ascii_lowercase();
        if lower.ends_with(".rs") {
            let mod_hint = Path::new(rel)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if lower.contains("services/runtime/") {
                let target_cmd = if mod_hint.is_empty() || mod_hint == "lib" || mod_hint == "main" {
                    "cargo test --manifest-path services/runtime/Cargo.toml".to_string()
                } else {
                    format!("cargo test --manifest-path services/runtime/Cargo.toml {mod_hint}")
                };
                push_cmd("rust-runtime", target_cmd, rel);
            } else if workspace_root.join("Cargo.toml").is_file() {
                let target_cmd = if mod_hint.is_empty() || mod_hint == "lib" || mod_hint == "main" {
                    "cargo test".to_string()
                } else {
                    format!("cargo test {mod_hint}")
                };
                push_cmd("cargo", target_cmd, rel);
            }
        } else if lower.contains("services/cloud/") && (lower.ends_with(".ts") || lower.ends_with(".sql")) {
            push_cmd(
                "cloud-service",
                "npm --prefix services/cloud run typecheck; npm --prefix services/cloud test".to_string(),
                rel,
            );
        } else if lower.contains("apps/desktop/") && (lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".css")) {
            push_cmd(
                "desktop-ui",
                "npm --prefix apps/desktop run typecheck; npm --prefix apps/desktop test".to_string(),
                rel,
            );
        } else if lower.contains("apps/web/") && (lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".css")) {
            push_cmd("web", "npm --prefix apps/web run build".to_string(), rel);
        } else if lower.ends_with(".py") {
            let stem = Path::new(rel).file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let cmd = if stem.is_empty() {
                "pytest".to_string()
            } else {
                format!("pytest -k {stem}")
            };
            push_cmd("python", cmd, rel);
        } else if (lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".js"))
            && workspace_root.join("package.json").is_file()
        {
            push_cmd("node-project", "npm test".to_string(), rel);
        }
    }

    json!({
        "ok": true,
        "changed_files": normalized,
        "recommended_checks": commands,
    })
}

pub fn git_bisect_plan(
    workspace_root: &Path,
    good_ref: &str,
    bad_ref: &str,
    test_command: &str,
) -> Value {
    let commits = std::process::Command::new("git")
        .args(["rev-list", "--oneline", "-n", "40", &format!("{good_ref}..{bad_ref}")])
        .current_dir(workspace_root)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    json!({
        "ok": true,
        "good_ref": good_ref,
        "bad_ref": bad_ref,
        "test_command": test_command,
        "candidate_commit_count": commits.len(),
        "estimated_steps": if commits.is_empty() { 0 } else { (commits.len() as f64).log2().ceil() as usize },
        "commits_preview": commits.into_iter().take(15).collect::<Vec<_>>(),
        "commands": [
            format!("git bisect start {bad_ref} {good_ref}"),
            format!("git bisect run {test_command}"),
            "git bisect reset",
        ],
    })
}

// ===========================================================================
// F. Deterministic Trace Replay Eval Runner
// ===========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayTraceRecord {
    pub run_id: String,
    pub workspace_scope: String,
    pub model_id: String,
    pub status: String,
    pub steps: usize,
    pub tool_calls_total: usize,
    pub tool_calls_failed: usize,
    pub loop_interventions: usize,
    pub changed_files: Vec<String>,
    pub unresolved_diagnostics: usize,
    pub total_tokens: u64,
    pub estimated_cost_usd: f64,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ReplayExpectations {
    pub expected_status: Option<String>,
    pub max_steps: Option<usize>,
    pub max_failed_tools: Option<usize>,
    pub max_loop_interventions: Option<usize>,
    pub required_changed_files: Option<Vec<String>>,
    pub max_unresolved_diagnostics: Option<usize>,
}

pub fn record_replay_trace(db: &Database, trace: &ReplayTraceRecord) -> Result<()> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock poisoned"))?;
    conn.execute(
        "INSERT OR REPLACE INTO harness_replay_traces(run_id, workspace_scope, model_id, status, trace_json, created_at)
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            trace.run_id,
            trace.workspace_scope,
            trace.model_id,
            trace.status,
            serde_json::to_string(trace)?,
            Utc::now().to_rfc3339(),
        ],
    )?;
    Ok(())
}

pub fn evaluate_replay_trace(trace: &ReplayTraceRecord, exp: &ReplayExpectations) -> Value {
    let mut failures: Vec<String> = Vec::new();
    let expected_status = exp.expected_status.as_deref().unwrap_or("completed");
    if trace.status != expected_status {
        failures.push(format!("Expected status '{expected_status}', got '{}'", trace.status));
    }
    if let Some(max_steps) = exp.max_steps {
        if trace.steps > max_steps {
            failures.push(format!("Exceeded max_steps: {} > {max_steps}", trace.steps));
        }
    }
    if let Some(max_failed) = exp.max_failed_tools {
        if trace.tool_calls_failed > max_failed {
            failures.push(format!(
                "Too many failed tool calls: {} > {max_failed}",
                trace.tool_calls_failed
            ));
        }
    }
    if let Some(max_loops) = exp.max_loop_interventions {
        if trace.loop_interventions > max_loops {
            failures.push(format!(
                "Too many loop interventions: {} > {max_loops}",
                trace.loop_interventions
            ));
        }
    }
    if let Some(max_diags) = exp.max_unresolved_diagnostics {
        if trace.unresolved_diagnostics > max_diags {
            failures.push(format!(
                "Unresolved diagnostics: {} > {max_diags}",
                trace.unresolved_diagnostics
            ));
        }
    }
    if let Some(req_files) = &exp.required_changed_files {
        for rf in req_files {
            if !trace.changed_files.iter().any(|c| c == rf) {
                failures.push(format!("Missing expected changed file: {rf}"));
            }
        }
    }

    let tool_success_rate = if trace.tool_calls_total == 0 {
        1.0
    } else {
        (trace.tool_calls_total.saturating_sub(trace.tool_calls_failed) as f64)
            / (trace.tool_calls_total as f64)
    };
    let passed = failures.is_empty();
    let mut score = 100.0 * tool_success_rate;
    if trace.status != expected_status {
        score -= 40.0;
    }
    score -= (trace.loop_interventions as f64) * 10.0;
    score -= (trace.unresolved_diagnostics as f64) * 15.0;

    json!({
        "ok": true,
        "run_id": trace.run_id,
        "passed": passed,
        "score": score.clamp(0.0, 100.0).round(),
        "tool_success_rate": (tool_success_rate * 1000.0).round() / 1000.0,
        "failures": failures,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn scope_safe_rename_ignores_strings_and_comments() {
        let src = r#"
// oldVar comment should remain oldVar
fn helper() {
    let oldVar = 10;
    let label = "oldVar literal";
    println!("{} {}", oldVar, label);
}
"#;
        let (renamed, hits) = scope_safe_rename_in_source(src, "rs", "oldVar", "nextVar");
        assert_eq!(hits, 2);
        assert!(renamed.contains("// oldVar comment should remain oldVar"));
        assert!(renamed.contains("\"oldVar literal\""));
        assert!(renamed.contains("let nextVar = 10;"));
        assert!(renamed.contains("println!(\"{} {}\", nextVar, label);"));
    }

    #[test]
    fn structural_ast_scanner_and_symbol_edit_work_across_languages() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("sample.ts");
        std::fs::write(
            &file,
            "export function greet(name: string) {\n  return `hi ${name}`;\n}\n\nexport function bye() {\n  return 'bye';\n}\n",
        )
        .unwrap();

        let syms = scan_structural_symbols(&std::fs::read_to_string(&file).unwrap(), "ts");
        assert_eq!(syms.len(), 2);
        assert_eq!(syms[0].name, "greet");
        assert_eq!(syms[0].start_line, 1);
        assert_eq!(syms[0].end_line, 3);

        let edited = ast_edit_symbol(
            dir.path(),
            "sample.ts",
            "greet",
            "export function greet(name: string) {\n  return `hello ${name}!`;\n}",
            false,
        )
        .unwrap();
        assert_eq!(edited["ok"], true);
        let after = std::fs::read_to_string(&file).unwrap();
        assert!(after.contains("hello ${name}!"));
        assert!(after.contains("export function bye()"));
    }

    #[test]
    fn hybrid_semantic_search_indexes_and_ranks_symbols() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("idx.db")).unwrap();
        let ws = dir.path().join("repo");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(
            ws.join("src/authToken.ts"),
            "export function refreshOAuthSessionToken(token: string) { return token + '_fresh'; }",
        )
        .unwrap();
        std::fs::write(
            ws.join("src/snowfall.ts"),
            "export function drawSnowflakeCrystal() { return 6; }",
        )
        .unwrap();

        let res = hybrid_semantic_search(&db, &ws, "refresh oauth session token", 5).unwrap();
        let matches = res["matches"].as_array().unwrap();
        assert!(!matches.is_empty());
        assert_eq!(matches[0]["path"], "src/authToken.ts");
    }

    #[test]
    fn budget_governor_warns_at_80_percent_and_stops_at_100_percent() {
        let mut gov = RunBudgetGovernor::new(None, Some(1000));
        gov.record_turn(600, 100, 0, None, None);
        assert_eq!(gov.evaluate(), BudgetDecision::Continue);
        gov.record_turn(150, 0, 0, None, None);
        assert!(matches!(gov.evaluate(), BudgetDecision::WarnWrapUp(_)));
        gov.record_turn(200, 0, 0, None, None);
        assert!(matches!(gov.evaluate(), BudgetDecision::HardStop(_)));
    }

    #[test]
    fn diagnostic_oracle_parses_rustc_tsc_vitest_and_pytest_errors() {
        let log = r#"
error[E0425]: cannot find value `missing_x` in this scope
  --> services/runtime/src/engine.rs:42:9
apps/desktop/src/App.tsx(120,5): error TS2304: Cannot find name 'badVar'.
FAIL tests/winterAndAdminUi.test.tsx
FAILED tests/test_auth.py::test_login - AssertionError: 401 != 200
"#;
        let diags = parse_structured_diagnostics(log);
        assert_eq!(diags.len(), 4);
        assert_eq!(diags[0].tool, "cargo/rustc");
        assert_eq!(diags[0].line, 42);
        assert_eq!(diags[1].tool, "tsc");
        assert_eq!(diags[1].code.as_deref(), Some("TS2304"));
        assert_eq!(diags[2].tool, "vitest");
        assert_eq!(diags[3].tool, "pytest");
    }

    #[test]
    fn affected_tests_and_replay_eval_produce_actionable_results() {
        let dir = tempdir().unwrap();
        let aff = select_affected_tests(
            dir.path(),
            &[
                "services/runtime/src/harness_v4.rs".to_string(),
                "apps/desktop/src/App.tsx".to_string(),
            ],
        );
        let cmds = aff["recommended_checks"].as_array().unwrap();
        assert!(cmds.len() >= 2);

        let trace = ReplayTraceRecord {
            run_id: "r_eval_1".into(),
            workspace_scope: "test".into(),
            model_id: "gemini-4-kripton".into(),
            status: "completed".into(),
            steps: 5,
            tool_calls_total: 10,
            tool_calls_failed: 0,
            loop_interventions: 0,
            changed_files: vec!["src/App.tsx".into()],
            unresolved_diagnostics: 0,
            total_tokens: 4500,
            estimated_cost_usd: 0.01,
            duration_ms: 2100,
        };
        let eval_ok = evaluate_replay_trace(
            &trace,
            &ReplayExpectations {
                expected_status: Some("completed".into()),
                max_steps: Some(8),
                required_changed_files: Some(vec!["src/App.tsx".into()]),
                ..Default::default()
            },
        );
        assert_eq!(eval_ok["passed"], true);
        assert_eq!(eval_ok["score"], 100.0);
    }
}
