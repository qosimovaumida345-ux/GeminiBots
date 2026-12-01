use crate::approvals::{
    collect_file_hashes, compute_approval_hash, create_pending_approval_with_context,
    evaluate_permission_matrix, is_action_denied, GateDecision, ToolActionClass,
};
use crate::browser::{run_isolated_browser_session, BrowserRunRequest, BrowserStepAction};
use crate::browser_cdp;
use crate::computer_use::BotDesktopManager;
use crate::connectors;
use crate::context::{
    compact_conversation_for_run, compute_context_breakdown_with_rules, store_text_artifact,
    CompactableTurn,
};
use crate::db::Database;
use crate::extensions::{
    ensure_starter_skills, find_mcp_record, load_mcp_records, load_skill_detail, scan_skills,
    search_skills_ranked, McpManager, SkillMetadata,
};
use crate::free_apis::{call_public_api, search_free_apis};
use crate::models::{
    ApprovalRequestPayload, BotProfile, BrowserProfileSummary, ExecutionMode, PermissionProfile,
    RunEvent, RunStatus,
};
use crate::orchestrator::{list_all_bots, resolve_bot_for_target, TaskScheduler, WorkerTaskSpec};
use crate::providers::{
    chat_completion_stream, chat_completion_stream_with_reasoning,
    explain_images_with_vision_model, model_supports_vision, resolve_studio_model_route,
    ChatMessagePayload, StreamDelta, ToolDefinition,
};
use crate::search::search_and_verify;
use crate::security::{dunce_canonicalize, resolve_within_workspace, sha256_bytes, sha256_file};
use crate::tools::{
    apply_patch, build_folder_tree, check_pre_tool_hooks_in_workspace, delete_workspace_file,
    git_inspect, glob_files, grep_text, is_git_push_command, prepare_block_edit,
    prepare_line_range_edit, prepare_patch, read_file_range,
    revert_patch_preserving_user_edits, run_terminal_command, verify_response_file_references,
    TerminalRunSpec,
};
use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, oneshot, watch, Semaphore};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AttachmentInput {
    pub name: String,
    pub size: u64,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartRunRequest {
    pub conversation_id: String,
    pub workspace_root: Option<String>,
    pub bot_id: String,
    pub execution_mode: ExecutionMode,
    pub permission_profile: PermissionProfile,
    pub provider_id: String,
    pub model_id: String,
    pub user_prompt: String,
    pub max_cost_usd: Option<f64>,
    pub max_steps: Option<usize>,
    pub scope_nonce: String,
    pub explicit_external_grant: Option<bool>,
    #[serde(default)]
    pub attachments: Vec<AttachmentInput>,
    #[serde(default)]
    pub temperature: Option<f32>,
    #[serde(default)]
    pub max_tokens: Option<u32>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub goal_mode: bool,
    #[serde(default)]
    pub boost_mode: bool,
    #[serde(default)]
    pub teamwork_mode: bool,
    #[serde(default)]
    pub swarm_mode: bool,
    #[serde(default)]
    pub browser_mode: bool,
    #[serde(default)]
    pub computer_mode: bool,
    #[serde(default)]
    pub council_mode: bool,
    #[serde(default)]
    pub nightshift_mode: bool,
    #[serde(default)]
    pub existing_user_msg_id: Option<String>,
    #[serde(default)]
    pub browser_profile_id: Option<String>,
    #[serde(default)]
    pub auto_verify: Option<bool>,
    #[serde(default)]
    pub queue_if_busy: Option<bool>,
}

fn has_word_token(haystack: &str, token: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut start = 0usize;
    while let Some(rel) = haystack[start..].find(token) {
        let idx = start + rel;
        let end = idx + token.len();
        let before_ok = idx == 0 || !bytes[idx - 1].is_ascii_alphanumeric();
        let after_ok = end == bytes.len()
            || !bytes[end].is_ascii_alphanumeric()
            || haystack[end..].starts_with("ib")
            || haystack[end..].starts_with("ing")
            || haystack[end..].starts_with("ish");
        if before_ok && after_ok {
            return true;
        }
        start = idx + token.len().max(1);
    }
    false
}

pub fn has_slash_cmd(prompt_or_lower: &str, cmd: &str) -> bool {
    let cmd_lower = cmd.trim().to_ascii_lowercase();
    if cmd_lower.is_empty() {
        return false;
    }
    for raw_tok in prompt_or_lower.split_whitespace() {
        let tok_lower = raw_tok.to_ascii_lowercase();
        if tok_lower == cmd_lower {
            return true;
        }
        if let Some(rest) = tok_lower.strip_prefix(&cmd_lower) {
            if rest
                .chars()
                .next()
                .is_some_and(|c| !c.is_alphanumeric() && c != '_' && c != '-' && c != '/')
            {
                return true;
            }
        }
    }
    false
}

pub fn extract_slash_learn_body(prompt: &str) -> Option<String> {
    if !has_slash_cmd(prompt, "/learn") {
        return None;
    }
    let mut offset = 0usize;
    for chunk in prompt.split_inclusive(char::is_whitespace) {
        let ws_leading = chunk.len() - chunk.trim_start().len();
        let trimmed = chunk.trim();
        let lower = trimmed.to_ascii_lowercase();
        let is_learn = lower == "/learn"
            || lower
                .strip_prefix("/learn")
                .and_then(|r| r.chars().next())
                .is_some_and(|c| !c.is_alphanumeric() && c != '_' && c != '-' && c != '/');
        if is_learn {
            let after_cmd = offset + ws_leading + "/learn".len();
            let mut rest = prompt.get(after_cmd..).unwrap_or("").trim_start();
            if let Some(stripped) = rest.strip_prefix(':') {
                rest = stripped.trim_start();
            }
            return Some(rest.trim().to_string());
        }
        offset += chunk.len();
    }
    None
}

/// Detects clear OS/screen/app-control intent without false-triggering on general coding or Q&A prompts.
pub fn detect_computer_use_intent(prompt: &str, explicit_computer_mode: bool) -> bool {
    if explicit_computer_mode {
        return true;
    }
    let trimmed = prompt.trim_start().to_lowercase();
    if has_slash_cmd(&trimmed, "/computer") {
        return true;
    }
    if trimmed.is_empty() {
        return false;
    }

    let explicit_phrases = [
        "computer use",
        "use computer",
        "take a screenshot",
        "take screenshot",
        "capture screen",
        "capture my screen",
        "what is on my screen",
        "what's on my screen",
        "whats on my screen",
        "look at my screen",
        "see my screen",
        "ekranimda nima",
        "ekranimga qara",
        "ekranimni ko'r",
        "ekranimni kor",
        "ekranni ko'r",
        "ekranni kor",
        "ekranga qara",
        "ekran rasmi",
        "screenshot ol",
        "skrinshot",
        "сделай скриншот",
        "что на экране",
        "посмотри на экран",
        "click button on screen",
        "click on screen",
    ];
    if explicit_phrases.iter().any(|p| trimmed.contains(p)) {
        return true;
    }

    // Avoid triggering computer-use for React/CSS/code-writing prompts that happen to mention "calculator" or "cursor"
    let looks_like_coding_request = [
        "react", "css", "html", "tailwind", "javascript", "typescript", "python", "rust",
        "component", "komponent", "function", "funksiya", "shader", "stylesheet", "api",
    ]
    .iter()
    .any(|c| trimmed.contains(c));
    if looks_like_coding_request {
        return false;
    }

    let launch_verbs = [
        "open ", "launch ", "start ", "run ", "ochib", "ishga tushir", "yurgiz",
        "запусти", "открой",
    ];
    let os_app_targets = [
        "roblox", "roblox studio", "roblox player", "notepad", "calculator", "kalkulyator",
        "mspaint", "paint", "chrome", "edge", "msedge", "browser", "brauzer", "telegram",
        "discord", "spotify", "steam", "explorer", "file explorer", "vscode", "vs code",
        "visual studio code", "terminal", "powershell",
    ];
    let has_launch_verb = launch_verbs.iter().any(|v| trimmed.contains(v))
        || has_word_token(&trimmed, "och");
    let has_app_target = os_app_targets.iter().any(|a| trimmed.contains(a));
    if has_launch_verb && has_app_target {
        return true;
    }

    let ui_click_verbs = ["click ", "double click", "right click", "нажми", "кликни"];
    let ui_screen_targets = ["on screen", "ekrandagi", "tugma", "oyna", "на экране", "desktop"];
    if (ui_click_verbs.iter().any(|v| trimmed.contains(v)) || has_word_token(&trimmed, "bos"))
        && ui_screen_targets.iter().any(|t| trimmed.contains(t))
    {
        return true;
    }

    false
}

/// Captures a pre-edit snapshot of a workspace file into `artifacts` so Time Machine rewind can restore or delete it.
pub fn record_pre_edit_snapshot(
    db: &Database,
    run_id: Option<&str>,
    conversation_id: Option<&str>,
    message_id: Option<&str>,
    workspace_root: &Path,
    requested_path: &str,
) -> Result<String> {
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    let can_root = dunce_canonicalize(workspace_root)?;
    let rel = abs
        .strip_prefix(&can_root)
        .unwrap_or(&abs)
        .to_string_lossy()
        .replace('\\', "/");
    let existed = abs.exists() && abs.is_file();
    let content = if existed {
        let bytes = std::fs::read(&abs).unwrap_or_default();
        String::from_utf8_lossy(&bytes).into_owned()
    } else {
        String::new()
    };

    let (resolved_conv, resolved_msg) = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let conv = if let Some(c) = conversation_id {
            Some(c.to_string())
        } else if let Some(rid) = run_id {
            conn.query_row("SELECT conversation_id FROM runs WHERE id = ?1", params![rid], |r| r.get::<_, String>(0))
                .ok()
        } else {
            None
        };
        let msg = if let Some(m) = message_id {
            Some(m.to_string())
        } else if let Some(ref cid) = conv {
            conn.query_row(
                "SELECT id FROM messages WHERE conversation_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1",
                params![cid],
                |r| r.get::<_, String>(0),
            )
            .ok()
        } else {
            None
        };
        (conv, msg)
    };

    let payload = json!({
        "workspace_root": can_root.to_string_lossy().to_string(),
        "relative_path": rel,
        "existed": existed,
        "content": content,
        "conversation_id": resolved_conv,
        "message_id": resolved_msg,
        "run_id": run_id,
    })
    .to_string();

    let id = format!("snap_{}", uuid::Uuid::new_v4().simple());
    let sha = sha256_bytes(payload.as_bytes());
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO artifacts(id, run_id, conversation_id, message_id, kind, title, mime_type, file_path, content_text, sha256, size_bytes, created_at)
         VALUES (?1,?2,?3,?4,'pre_edit_snapshot',?5,'application/json',?6,?7,?8,?9,?10)",
        params![
            id,
            run_id,
            resolved_conv,
            resolved_msg,
            format!("Pre-edit snapshot: {rel}"),
            rel,
            payload,
            sha,
            payload.len() as i64,
            now
        ],
    )?;
    Ok(id)
}

/// Captures a post-edit snapshot artifact so `/diffs` and `/undo` accurately resolve `edit_file_block`/`edit_file_lines`
/// even when `args_json` omits `new_content` or disk is subsequently edited by the user.
pub fn record_post_edit_snapshot(
    db: &Database,
    run_id: Option<&str>,
    tool_call_id: Option<&str>,
    workspace_root: &Path,
    relative_path: &str,
    content: &str,
) -> Result<String> {
    let can_root = dunce_canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
    let rel = relative_path.replace('\\', "/").trim_start_matches("./").to_string();
    let payload = json!({
        "workspace_root": can_root.to_string_lossy().to_string(),
        "relative_path": rel,
        "tool_call_id": tool_call_id,
        "run_id": run_id,
        "content": content,
        "sha256": sha256_bytes(content.as_bytes()),
    })
    .to_string();
    let id = format!("postsnap_{}", uuid::Uuid::new_v4().simple());
    let sha = sha256_bytes(payload.as_bytes());
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO artifacts(id, run_id, kind, title, mime_type, file_path, content_text, sha256, size_bytes, created_at)
         VALUES (?1,?2,'post_edit_snapshot',?3,'application/json',?4,?5,?6,?7,?8)",
        params![
            id,
            run_id,
            format!("Post-edit snapshot: {rel}"),
            rel,
            payload,
            sha,
            payload.len() as i64,
            now
        ],
    )?;
    Ok(id)
}

pub fn workspace_rules_candidates(ws: &Path) -> (PathBuf, PathBuf) {
    (
        ws.join(".geminibots").join("rules.md"),
        ws.join(".gemini-bots").join("rules.md"),
    )
}

pub fn load_workspace_rules_markdown(workspace_root: Option<&str>) -> Option<(String, String)> {
    let ws_raw = workspace_root.map(str::trim).filter(|s| !s.is_empty())?;
    let ws = Path::new(ws_raw);
    let (primary, fallback) = workspace_rules_candidates(ws);
    let chosen = if primary.is_file() {
        primary
    } else if fallback.is_file() {
        fallback
    } else {
        return None;
    };
    let raw = std::fs::read_to_string(&chosen).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let rel = chosen
        .strip_prefix(ws)
        .unwrap_or(&chosen)
        .to_string_lossy()
        .replace('\\', "/");
    Some((rel, trimmed.chars().take(24_000).collect()))
}

pub fn load_workspace_system_prompt(db: &Database, workspace_root: Option<&str>) -> String {
    let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    let clean_ws = if ws.len() > 3 {
        ws.trim_end_matches(['\\', '/'])
    } else {
        ws
    };
    let mut scope_candidates = vec![format!("workspace:{clean_ws}")];
    if clean_ws != ws {
        scope_candidates.push(format!("workspace:{ws}"));
    }
    if let Ok(can) = dunce_canonicalize(Path::new(clean_ws)) {
        let can_scope = format!("workspace:{}", can.to_string_lossy());
        if !scope_candidates.contains(&can_scope) {
            scope_candidates.push(can_scope);
        }
    }
    let Ok(conn) = db.conn.lock() else {
        return String::new();
    };
    for scope in scope_candidates {
        if let Ok(val) = conn.query_row(
            "SELECT value FROM settings WHERE LOWER(scope) = LOWER(?1) AND key = 'system_prompt' LIMIT 1",
            params![scope],
            |r| r.get::<_, String>(0),
        ) {
            if !val.trim().is_empty() {
                return val;
            }
        }
    }
    String::new()
}

pub fn normalize_memory_scope(scope: &str) -> String {
    let trimmed = scope.trim();
    if trimmed.eq_ignore_ascii_case("global") || trimmed.is_empty() {
        return "global".to_string();
    }
    if let Some(raw_ws) = trimmed.strip_prefix("workspace:") {
        let ws = raw_ws.trim();
        let cleaned = if ws.len() > 3 {
            ws.trim_end_matches(['\\', '/'])
        } else {
            ws
        };
        if let Ok(can) = dunce_canonicalize(Path::new(cleaned)) {
            return format!("workspace:{}", can.to_string_lossy());
        }
        return format!("workspace:{cleaned}");
    }
    trimmed.to_string()
}

pub fn load_memory_brain_sections(db: &Database, workspace_root: Option<&str>) -> Vec<String> {
    let mut sections = Vec::new();
    let Ok(conn) = db.conn.lock() else {
        return sections;
    };

    if let Ok(mut stmt) = conn.prepare(
        "SELECT COALESCE(NULLIF(title, ''), key), value FROM project_memory WHERE scope = 'global' ORDER BY updated_at DESC LIMIT 20",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            let items: Vec<(String, String)> = rows.filter_map(|x| x.ok()).collect();
            if !items.is_empty() {
                let mut block = String::from("Persistent Global Memory & Learned Rules (always follow these unless contradicted by the user):");
                for (k, v) in items {
                    block.push_str(&format!("\n- [{k}]: {v}"));
                }
                sections.push(block);
            }
        }
    }

    if let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        let clean_ws = if ws.len() > 3 { ws.trim_end_matches(['\\', '/']) } else { ws };
        let mut scope_candidates = vec![format!("workspace:{clean_ws}")];
        if clean_ws != ws {
            scope_candidates.push(format!("workspace:{ws}"));
        }
        if let Ok(can) = dunce_canonicalize(Path::new(clean_ws)) {
            let can_scope = format!("workspace:{}", can.to_string_lossy());
            if !scope_candidates.contains(&can_scope) {
                scope_candidates.push(can_scope);
            }
        }
        let mut seen_keys = HashSet::new();
        let mut ws_items: Vec<(String, String)> = Vec::new();
        for scope in scope_candidates {
            let sql = if cfg!(windows) {
                "SELECT COALESCE(NULLIF(title, ''), key), value FROM project_memory WHERE LOWER(scope) = LOWER(?1) ORDER BY updated_at DESC LIMIT 20"
            } else {
                "SELECT COALESCE(NULLIF(title, ''), key), value FROM project_memory WHERE scope = ?1 ORDER BY updated_at DESC LIMIT 20"
            };
            if let Ok(mut stmt) = conn.prepare(sql) {
                if let Ok(rows) = stmt.query_map(params![scope], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    for (k, v) in rows.filter_map(|x| x.ok()) {
                        if seen_keys.insert(k.clone()) && ws_items.len() < 20 {
                            ws_items.push((k, v));
                        }
                    }
                }
            }
        }
        if !ws_items.is_empty() {
            let mut block = format!(
                "Workspace Memory & Learned Rules ({ws}):"
            );
            for (k, v) in ws_items {
                block.push_str(&format!("\n- [{k}]: {v}"));
            }
            sections.push(block);
        }
    }

    sections
}

pub fn save_learn_rule_with_title(
    db: &Database,
    scope: &str,
    title: Option<&str>,
    rule_text: &str,
) -> Result<(String, String)> {
    let trimmed = rule_text.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Memory rule text cannot be empty"));
    }
    let norm_scope = normalize_memory_scope(scope);
    let clean_title = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| {
            let snippet: String = trimmed.lines().next().unwrap_or(trimmed).chars().take(52).collect();
            snippet.trim().to_string()
        });
    let key_source = format!("{clean_title}::{trimmed}");
    let slug: String = clean_title
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
        .collect::<String>()
        .split('_')
        .filter(|s| !s.is_empty())
        .take(5)
        .collect::<Vec<_>>()
        .join("_");
    let hash_hex = sha256_bytes(key_source.as_bytes());
    let short_hash = &hash_hex[..8.min(hash_hex.len())];
    let key = if slug.is_empty() {
        format!("rule_{short_hash}")
    } else {
        format!("rule_{}_{short_hash}", slug.chars().take(32).collect::<String>())
    };
    let mem_id = format!("mem_{}", uuid::Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO project_memory(id, scope, key, title, value, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?6)
         ON CONFLICT(scope, key) DO UPDATE SET title=excluded.title, value=excluded.value, updated_at=excluded.updated_at, id=COALESCE(project_memory.id, excluded.id), created_at=COALESCE(project_memory.created_at, excluded.created_at)",
        params![mem_id, norm_scope, key, clean_title, trimmed, now],
    )?;
    let stored_id: String = conn
        .query_row(
            "SELECT id FROM project_memory WHERE scope=?1 AND key=?2 LIMIT 1",
            params![norm_scope, key],
            |r| r.get(0),
        )
        .unwrap_or(mem_id);
    Ok((stored_id, key))
}

pub fn save_learn_rule(db: &Database, scope: &str, rule_text: &str) -> Result<(String, String)> {
    save_learn_rule_with_title(db, scope, None, rule_text)
}

pub fn build_attachments_meta(attachments: &[AttachmentInput]) -> Vec<Value> {
    attachments
        .iter()
        .map(|a| {
            let is_img = a.kind.as_deref() == Some("image")
                || a.mime_type.as_deref().is_some_and(|m| m.starts_with("image/"))
                || a.content.starts_with("data:image/");
            let mut obj = json!({
                "name": a.name,
                "size": a.size,
                "kind": if is_img { "image" } else { "file" },
                "mime_type": a.mime_type,
            });
            if is_img && a.content.starts_with("data:image/") && a.content.len() <= 500_000 {
                obj["preview_url"] = json!(a.content);
            }
            obj
        })
        .collect()
}

#[derive(Debug, Clone, Default)]
pub struct RunTelemetry {
    pub citations: Vec<Value>,
    pub citation_urls: HashSet<String>,
    pub worker_reports: Vec<Value>,
    pub loaded_skills: Vec<String>,
    pub loaded_skills_bytes: usize,
    pub saw_computer_use: bool,
    pub provider_id: String,
    pub model_id: String,
    pub bot_id: String,
    pub bot_name: String,
    pub workspace_root: PathBuf,
    pub delegated_bot_counts: HashMap<String, usize>,
    pub delegated_reports_by_key: HashMap<String, Value>,
    pub changed_files: Vec<String>,
    pub last_test: Option<String>,
    pub action_frame_count: usize,
    pub browser_profile_id: Option<String>,
    pub auto_verify: bool,
    pub saw_post_edit_verify: bool,
    pub saw_verify_ui_after_edit: bool,
}

pub struct ApprovalWaiter {
    pub run_id: String,
    pub tool_call_id: String,
    pub tx: oneshot::Sender<bool>,
}

#[derive(Debug, Clone)]
pub struct QueuedRunItem {
    pub run_id: String,
    pub req: StartRunRequest,
    pub queued_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceErrorEntry {
    pub source: String,
    pub command: String,
    pub message: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListeningPortInfo {
    pub port: u16,
    pub pid: u32,
    pub local_address: String,
    pub process_name: String,
    pub is_preview: bool,
}

pub fn parse_netstat_listening_ports(output: &str, pid_names: &HashMap<u32, String>) -> Vec<ListeningPortInfo> {
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    for line in output.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let proto = cols[0];
        if !proto.eq_ignore_ascii_case("TCP") {
            continue;
        }
        let local_addr = cols[1];
        let state = cols[3];
        if !state.eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let Ok(pid) = cols[4].parse::<u32>() else {
            continue;
        };
        let port_str = local_addr.rsplit(':').next().unwrap_or("");
        let Ok(port) = port_str.parse::<u16>() else {
            continue;
        };
        if !seen.insert((port, pid)) {
            continue;
        }
        let pname = pid_names
            .get(&pid)
            .cloned()
            .unwrap_or_else(|| format!("pid:{pid}"));
        items.push(ListeningPortInfo {
            port,
            pid,
            local_address: local_addr.to_string(),
            process_name: pname,
            is_preview: false,
        });
    }
    items.sort_by_key(|x| (x.port, x.pid));
    items
}

pub fn is_safe_pid_to_kill(pid: u32, runtime_pid: u32, process_name: &str) -> Result<(), String> {
    if pid <= 4 {
        return Err(format!("Refusing to kill protected OS PID {pid}"));
    }
    if pid == runtime_pid {
        return Err(format!("Refusing to kill active Gemini Bots runtime PID {pid}"));
    }
    let lower = process_name.trim().to_ascii_lowercase();
    let blocked = [
        "system",
        "smss.exe",
        "csrss.exe",
        "wininit.exe",
        "winlogon.exe",
        "services.exe",
        "lsass.exe",
        "svchost.exe",
        "dwm.exe",
        "explorer.exe",
    ];
    if blocked.iter().any(|b| lower == *b) {
        return Err(format!("Refusing to kill critical Windows system process '{process_name}'"));
    }
    Ok(())
}

pub fn list_listening_ports_os(preview_pids: &HashSet<u32>) -> Vec<ListeningPortInfo> {
    if !cfg!(windows) {
        return Vec::new();
    }
    let mut pid_names: HashMap<u32, String> = HashMap::new();
    if let Ok(tl) = std::process::Command::new("tasklist")
        .args(["/FO", "CSV", "/NH"])
        .output()
    {
        let txt = String::from_utf8_lossy(&tl.stdout);
        for line in txt.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with('"') {
                continue;
            }
            let parts: Vec<&str> = trimmed.split("\",\"").collect();
            if parts.len() >= 2 {
                let name = parts[0].trim_start_matches('"').trim();
                let pid_raw = parts[1].trim_matches('"').trim();
                if let Ok(pid) = pid_raw.parse::<u32>() {
                    pid_names.insert(pid, name.to_string());
                }
            }
        }
    }
    let Ok(ns) = std::process::Command::new("netstat")
        .args(["-ano", "-p", "tcp"])
        .output()
    else {
        return Vec::new();
    };
    let ns_txt = String::from_utf8_lossy(&ns.stdout);
    let mut list = parse_netstat_listening_ports(&ns_txt, &pid_names);
    for item in &mut list {
        if preview_pids.contains(&item.pid) {
            item.is_preview = true;
        }
    }
    list
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrashRecoveryItem {
    pub run_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub state: String,
    pub message: String,
}

pub struct RunManager {
    pub db: Arc<Database>,
    pub event_bus: broadcast::Sender<RunEvent>,
    pub cancel_flags: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
    pub approval_waiters: Arc<Mutex<HashMap<String, ApprovalWaiter>>>,
    pub handover_waiters: Arc<Mutex<HashMap<String, oneshot::Sender<bool>>>>,
    pub live_policies: Arc<Mutex<HashMap<String, (ExecutionMode, PermissionProfile)>>>,
    pub run_telemetry: Arc<Mutex<HashMap<String, RunTelemetry>>>,
    pub run_semaphore: Arc<Semaphore>,
    pub active_conv_runs: Arc<Mutex<HashMap<String, String>>>,
    pub queue_state: Arc<Mutex<HashMap<String, VecDeque<QueuedRunItem>>>>,
    pub scope_nonces: Arc<Mutex<HashMap<String, String>>>,
    pub workspace_errors: Arc<Mutex<HashMap<String, VecDeque<WorkspaceErrorEntry>>>>,
    pub browser_cdp: Arc<browser_cdp::BrowserCdpManager>,
    pub mcp: Arc<McpManager>,
    pub runtime_dir: PathBuf,
    pub global_skills_dir: PathBuf,
    pub desktop: Arc<BotDesktopManager>,
    pub shutdown_notify: Arc<tokio::sync::Notify>,
}

impl RunManager {
    pub fn new(db: Arc<Database>) -> Self {
        let runtime_dir = std::env::var("GEMINI_BOTS_RUNTIME_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")));
        let global_skills_dir = std::env::temp_dir().join("geminibots-skills");
        Self::with_dirs(db, runtime_dir, global_skills_dir)
    }

    pub fn with_dirs(db: Arc<Database>, runtime_dir: PathBuf, global_skills_dir: PathBuf) -> Self {
        ensure_starter_skills(&global_skills_dir);
        let (tx, _) = broadcast::channel(4096);
        let desktop = Arc::new(BotDesktopManager::new(runtime_dir.clone()));
        Self {
            db,
            event_bus: tx,
            cancel_flags: Arc::new(Mutex::new(HashMap::new())),
            approval_waiters: Arc::new(Mutex::new(HashMap::new())),
            handover_waiters: Arc::new(Mutex::new(HashMap::new())),
            live_policies: Arc::new(Mutex::new(HashMap::new())),
            run_telemetry: Arc::new(Mutex::new(HashMap::new())),
            run_semaphore: Arc::new(Semaphore::new(4)),
            active_conv_runs: Arc::new(Mutex::new(HashMap::new())),
            queue_state: Arc::new(Mutex::new(HashMap::new())),
            scope_nonces: Arc::new(Mutex::new(HashMap::new())),
            workspace_errors: Arc::new(Mutex::new(HashMap::new())),
            browser_cdp: Arc::new(browser_cdp::BrowserCdpManager::new()),
            mcp: Arc::new(McpManager::new()),
            runtime_dir,
            global_skills_dir,
            desktop,
            shutdown_notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    pub fn scope_nonce_for_conv(&self, conv_id: &str, fallback: &str) -> String {
        let mut map = self.scope_nonces.lock().unwrap();
        map.entry(conv_id.to_string())
            .or_insert_with(|| fallback.to_string())
            .clone()
    }

    pub fn rotate_conv_scope_nonce(&self, conv_id: &str) -> String {
        let next = uuid::Uuid::new_v4().simple().to_string();
        if let Ok(mut map) = self.scope_nonces.lock() {
            map.insert(conv_id.to_string(), next.clone());
        }
        next
    }

    pub fn try_claim_or_enqueue(
        &self,
        conv_id: &str,
        run_id: &str,
        req: StartRunRequest,
    ) -> Option<usize> {
        self.try_claim_or_enqueue_with_policy(conv_id, run_id, req, true).0
    }

    /// Claims the conversation slot if idle; otherwise either queues FIFO (`queue_if_busy = true`)
    /// or bypasses queueing (`queue_if_busy = false`) returning `(None, false)` so caller does not release the owner's slot.
    pub fn try_claim_or_enqueue_with_policy(
        &self,
        conv_id: &str,
        run_id: &str,
        req: StartRunRequest,
        queue_if_busy: bool,
    ) -> (Option<usize>, bool) {
        let mut active = self.active_conv_runs.lock().unwrap();
        if active.contains_key(conv_id) {
            if !queue_if_busy {
                return (None, false);
            }
            let mut qmap = self.queue_state.lock().unwrap();
            let q = qmap.entry(conv_id.to_string()).or_default();
            q.push_back(QueuedRunItem {
                run_id: run_id.to_string(),
                req,
                queued_at: Utc::now().to_rfc3339(),
            });
            return (Some(q.len()), false);
        }
        active.insert(conv_id.to_string(), run_id.to_string());
        (None, true)
    }

    pub fn pop_next_queued(&self, conv_id: &str, finished_run_id: &str) -> Option<QueuedRunItem> {
        let mut active = self.active_conv_runs.lock().unwrap();
        let was_owner = active.get(conv_id).map(|s| s.as_str()) == Some(finished_run_id);
        if was_owner {
            active.remove(conv_id);
        } else if active.contains_key(conv_id) {
            return None;
        }
        let mut qmap = self.queue_state.lock().unwrap();
        if let Some(q) = qmap.get_mut(conv_id) {
            if let Some(next) = q.pop_front() {
                active.insert(conv_id.to_string(), next.run_id.clone());
                if q.is_empty() {
                    qmap.remove(conv_id);
                }
                return Some(next);
            }
            qmap.remove(conv_id);
        }
        None
    }

    pub fn list_queued_runs(&self, conv_id_filter: Option<&str>) -> Vec<Value> {
        let mut out = Vec::new();
        if let Ok(qmap) = self.queue_state.lock() {
            for (cid, q) in qmap.iter() {
                if conv_id_filter.is_some_and(|f| f != cid) {
                    continue;
                }
                for (idx, item) in q.iter().enumerate() {
                    out.push(json!({
                        "run_id": item.run_id,
                        "conversation_id": cid,
                        "bot_id": item.req.bot_id,
                        "goal": item.req.user_prompt,
                        "position": idx + 1,
                        "queued_at": item.queued_at,
                        "status": "queued",
                    }));
                }
            }
        }
        out
    }

    pub fn cancel_queued_run(&self, run_id: &str) -> Result<bool> {
        let mut removed = false;
        if let Ok(mut qmap) = self.queue_state.lock() {
            let keys: Vec<String> = qmap.keys().cloned().collect();
            for cid in keys {
                if let Some(q) = qmap.get_mut(&cid) {
                    let before = q.len();
                    q.retain(|item| item.run_id != run_id);
                    if q.len() != before {
                        removed = true;
                    }
                    if q.is_empty() {
                        qmap.remove(&cid);
                    }
                }
            }
        }
        if removed {
            let now = Utc::now().to_rfc3339();
            if let Ok(conn) = self.db.conn.lock() {
                let _ = conn.execute(
                    "UPDATE runs SET status = 'canceled', ended_at = ?2 WHERE id = ?1 AND status = 'queued'",
                    params![run_id, now],
                );
            }
            let _ = self.emit_event(
                run_id,
                "run_canceled",
                Some("Gemini"),
                None,
                "Queued run removed from queue",
                None,
                json!({ "queued": true }),
            );
        }
        Ok(removed)
    }

    pub fn resolve_handover(&self, run_id: &str, note: Option<&str>) -> Result<bool> {
        let tx = {
            let mut map = self.handover_waiters.lock().map_err(|_| anyhow!("Handover lock"))?;
            map.remove(run_id)
        };
        let found = tx.is_some();
        self.browser_cdp.set_handover_state(false, None);
        if let Ok(conn) = self.db.conn.lock() {
            let _ = conn.execute(
                "UPDATE runs SET status = 'running' WHERE id = ?1 AND status = 'waiting_handover'",
                params![run_id],
            );
        }
        if let Some(sender) = tx {
            let _ = sender.send(true);
        }
        let _ = self.emit_event(
            run_id,
            "browser_handover_resumed",
            Some("Gemini"),
            None,
            note.unwrap_or("User completed browser login/verification; resuming run"),
            None,
            json!({ "note": note }),
        );
        Ok(found)
    }

    fn workspace_error_key(workspace_root: Option<&str>) -> String {
        let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) else {
            return "global".to_string();
        };
        dunce_canonicalize(Path::new(ws))
            .map(|p| p.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_else(|_| ws.to_ascii_lowercase())
    }

    pub fn record_workspace_error(
        &self,
        workspace_root: Option<&str>,
        source: &str,
        command: &str,
        message: &str,
    ) {
        let key = Self::workspace_error_key(workspace_root);
        if let Ok(mut map) = self.workspace_errors.lock() {
            let q = map.entry(key).or_default();
            q.push_back(WorkspaceErrorEntry {
                source: source.to_string(),
                command: command.chars().take(200).collect(),
                message: message.chars().take(1200).collect(),
                timestamp: Utc::now().to_rfc3339(),
            });
            while q.len() > 50 {
                q.pop_front();
            }
        }
    }

    pub fn get_workspace_errors(&self, workspace_root: Option<&str>) -> Vec<WorkspaceErrorEntry> {
        let key = Self::workspace_error_key(workspace_root);
        self.workspace_errors
            .lock()
            .ok()
            .and_then(|map| map.get(&key).map(|q| q.iter().cloned().collect()))
            .unwrap_or_default()
    }

    pub fn record_action_frame(
        &self,
        run_id: &str,
        bot_name: &str,
        url: Option<&str>,
        label: &str,
        x: Option<i32>,
        y: Option<i32>,
        png_bytes: &[u8],
    ) -> Option<String> {
        if png_bytes.is_empty() {
            return None;
        }
        let frame_idx = {
            let mut tm = self.run_telemetry.lock().ok()?;
            let t = tm.entry(run_id.to_string()).or_default();
            if t.action_frame_count >= 40 {
                return None;
            }
            t.action_frame_count += 1;
            t.action_frame_count
        };
        let base_dir = self
            .db
            .path
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| std::env::temp_dir().join("geminibots-data"));
        let frames_dir = base_dir.join("artifacts").join(run_id);
        let _ = std::fs::create_dir_all(&frames_dir);
        let file_path = frames_dir.join(format!("frame_{frame_idx:03}.png"));
        if std::fs::write(&file_path, png_bytes).is_err() {
            return None;
        }
        let art_id = format!("art_{}", uuid::Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        let sha = sha256_bytes(png_bytes);
        if let Ok(conn) = self.db.conn.lock() {
            let _ = conn.execute(
                "INSERT INTO artifacts(id,run_id,kind,title,mime_type,file_path,content_text,sha256,size_bytes,created_at) VALUES (?1,?2,'action_frame',?3,'image/png',?4,NULL,?5,?6,?7)",
                params![
                    art_id,
                    run_id,
                    label,
                    file_path.to_string_lossy().to_string(),
                    sha,
                    png_bytes.len() as i64,
                    now
                ],
            );
        }
        let raw_url = format!("/api/artifacts/{art_id}/raw");
        let _ = self.emit_event(
            run_id,
            "action_frame",
            Some(bot_name),
            None,
            label,
            Some(&art_id),
            json!({
                "artifact_id": art_id,
                "url": raw_url,
                "page_url": url,
                "label": label,
                "x": x,
                "y": y,
                "timestamp": now,
            }),
        );
        Some(art_id)
    }

    pub fn resolve_prompt_context_tags(
        &self,
        workspace_root: Option<&Path>,
        user_prompt: &str,
        bot_slugs_or_names: &HashSet<String>,
    ) -> String {
        let mut sections = Vec::new();
        let ws_str = workspace_root.map(|p| p.to_string_lossy().to_string());
        let has_tag = |tag: &str| {
            user_prompt
                .split_whitespace()
                .any(|w| w.trim_matches(|c: char| matches!(c, ',' | '.' | ':' | ';' | ')' | ']')).eq_ignore_ascii_case(tag))
        };

        if has_tag("@errors") {
            let errs = self.get_workspace_errors(ws_str.as_deref());
            if errs.is_empty() {
                sections.push("[Context @errors]: No recent terminal/runtime/browser errors recorded.".into());
            } else {
                let tail: Vec<String> = errs
                    .iter()
                    .rev()
                    .take(10)
                    .map(|e| format!("- [{}] {}: {}", e.source, e.command, e.message))
                    .collect();
                sections.push(format!("[Context @errors (latest {})]:\n{}", tail.len(), tail.join("\n")));
            }
        }

        if has_tag("@git") {
            if let Some(ws) = workspace_root {
                let status_out = std::process::Command::new("git")
                    .args(["status", "--short"])
                    .current_dir(ws)
                    .output()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .unwrap_or_default();
                let diff_stat = std::process::Command::new("git")
                    .args(["diff", "--stat"])
                    .current_dir(ws)
                    .output()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .unwrap_or_default();
                let branch = std::process::Command::new("git")
                    .args(["rev-parse", "--abbrev-ref", "HEAD"])
                    .current_dir(ws)
                    .output()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .unwrap_or_else(|_| "unknown".into());
                sections.push(format!(
                    "[Context @git (branch: {branch})]:\nStatus:\n{}\nDiff stat:\n{}",
                    if status_out.is_empty() { "(clean)" } else { &status_out },
                    if diff_stat.is_empty() { "(no unstaged diff)" } else { &diff_stat }
                ));
            } else {
                sections.push("[Context @git]: No workspace selected.".into());
            }
        }

        if has_tag("@port") {
            let ports = list_listening_ports_os(&HashSet::new());
            if ports.is_empty() {
                sections.push("[Context @port]: No listening TCP ports discovered.".into());
            } else {
                let lines: Vec<String> = ports
                    .iter()
                    .take(25)
                    .map(|p| format!("- :{} ({}) pid={} [{}]", p.port, p.local_address, p.pid, p.process_name))
                    .collect();
                sections.push(format!("[Context @port]:\n{}", lines.join("\n")));
            }
        }

        if let Some(ws) = workspace_root {
            let tokens: Vec<&str> = user_prompt.split_whitespace().collect();
            let mut file_candidates: Vec<String> = Vec::new();
            for (idx, raw_tok) in tokens.iter().enumerate() {
                let clean_tok = raw_tok.trim_matches(|c: char| matches!(c, ',' | ';' | ')' | ']' | '"'));
                if clean_tok.eq_ignore_ascii_case("@file") {
                    if let Some(next_tok) = tokens.get(idx + 1) {
                        let clean_next = next_tok.trim_matches(|c: char| matches!(c, ',' | ';' | ')' | ']' | '"'));
                        if !clean_next.is_empty() {
                            file_candidates.push(clean_next.to_string());
                        }
                    }
                } else if let Some(after_at) = clean_tok.strip_prefix('@') {
                    let lower = after_at.to_ascii_lowercase();
                    if !matches!(lower.as_str(), "errors" | "git" | "port" | "file" | "")
                        && !bot_slugs_or_names.contains(&lower)
                    {
                        file_candidates.push(after_at.to_string());
                    }
                }
            }
            let mut seen_files = HashSet::new();
            for rel in file_candidates.into_iter().take(4) {
                if !seen_files.insert(rel.clone()) {
                    continue;
                }
                if let Ok(abs) = resolve_within_workspace(ws, &rel) {
                    if abs.is_file() {
                        if let Ok((chunk, total, has_more)) = read_file_range(ws, &rel, 1, 200) {
                            sections.push(format!(
                                "[Context @{rel} ({total} lines, truncated={has_more})]:\n{chunk}"
                            ));
                        }
                    }
                }
            }
        }

        sections.join("\n\n")
    }

    pub fn notify_approval_waiter(&self, approval_id: &str, approved: bool) -> bool {
        if let Ok(mut map) = self.approval_waiters.lock() {
            if let Some(waiter) = map.remove(approval_id) {
                return waiter.tx.send(approved).is_ok();
            }
        }
        false
    }

    pub fn set_live_policy(&self, run_id: &str, mode: ExecutionMode, profile: PermissionProfile) {
        if let Ok(mut map) = self.live_policies.lock() {
            map.insert(run_id.to_string(), (mode, profile));
        }
    }

    pub fn get_live_policy(
        &self,
        run_id: &str,
        fallback_mode: &ExecutionMode,
        fallback_profile: &PermissionProfile,
    ) -> (ExecutionMode, PermissionProfile) {
        if let Ok(map) = self.live_policies.lock() {
            if let Some((m, p)) = map.get(run_id) {
                return (m.clone(), p.clone());
            }
        }
        (fallback_mode.clone(), fallback_profile.clone())
    }

    pub fn update_run_policy(
        &self,
        run_id: &str,
        execution_mode: Option<ExecutionMode>,
        permission_profile: Option<PermissionProfile>,
    ) -> Result<(ExecutionMode, PermissionProfile)> {
        let (cur_mode, cur_perm) = {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            let row: (String, String) = conn
                .query_row(
                    "SELECT execution_mode, permission_profile FROM runs WHERE id = ?1",
                    params![run_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|_| anyhow!("Run not found"))?;
            let m: ExecutionMode = serde_json::from_str(&format!("\"{}\"", row.0))
                .unwrap_or(ExecutionMode::Execute);
            let p: PermissionProfile = serde_json::from_str(&format!("\"{}\"", row.1))
                .unwrap_or(PermissionProfile::AskEveryTime);
            let next_m = execution_mode.unwrap_or(m);
            let next_p = permission_profile.unwrap_or(p);
            let next_m_str = serde_json::to_string(&next_m)?.trim_matches('"').to_string();
            let next_p_str = serde_json::to_string(&next_p)?.trim_matches('"').to_string();
            conn.execute(
                "UPDATE runs SET execution_mode = ?2, permission_profile = ?3 WHERE id = ?1",
                params![run_id, next_m_str, next_p_str],
            )?;
            (next_m, next_p)
        };

        self.set_live_policy(run_id, cur_mode.clone(), cur_perm.clone());
        let mode_label = serde_json::to_string(&cur_mode)?.trim_matches('"').to_string();
        let perm_label = serde_json::to_string(&cur_perm)?.trim_matches('"').to_string();
        let _ = self.emit_event(
            run_id,
            "policy_updated",
            None,
            None,
            &format!("Live policy switched: {mode_label} / {perm_label}"),
            None,
            json!({ "execution_mode": mode_label, "permission_profile": perm_label }),
        );

        // If user granted AutoApprove or FullAccess mid-run, unblock any waiting approval immediately
        if matches!(cur_perm, PermissionProfile::AutoApprove | PermissionProfile::FullAccess) {
            let waiters_to_wake: Vec<(String, ApprovalWaiter)> = {
                let mut map = self.approval_waiters.lock().unwrap();
                let matching_ids: Vec<String> = map
                    .iter()
                    .filter(|(_, w)| w.run_id == run_id)
                    .map(|(k, _)| k.clone())
                    .collect();
                matching_ids
                    .into_iter()
                    .filter_map(|id| map.remove(&id).map(|w| (id, w)))
                    .collect()
            };
            if !waiters_to_wake.is_empty() {
                if let Ok(conn) = self.db.conn.lock() {
                    let now = Utc::now().to_rfc3339();
                    let _ = conn.execute("UPDATE runs SET status = 'running' WHERE id = ?1", params![run_id]);
                    for (appr_id, waiter) in &waiters_to_wake {
                        let _ = conn.execute(
                            "UPDATE approvals SET decision = 'approved', decided_at = ?2 WHERE id = ?1 AND (decision IS NULL OR decision = 'pending')",
                            params![appr_id, now],
                        );
                        let _ = conn.execute(
                            "UPDATE tool_calls SET side_effect_state = 'approved', updated_at = ?2 WHERE id = ?1",
                            params![waiter.tool_call_id, now],
                        );
                    }
                }
                for (_id, waiter) in waiters_to_wake {
                    let _ = waiter.tx.send(true);
                }
            }
        }

        Ok((cur_mode, cur_perm))
    }

    pub fn emit_event(
        &self,
        run_id: &str,
        kind: &str,
        agent_id: Option<&str>,
        tool_call_id: Option<&str>,
        summary: &str,
        artifact_id: Option<&str>,
        payload: Value,
    ) -> Result<RunEvent> {
        let now = Utc::now().to_rfc3339();
        let seq: i64 = {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            let next: i64 = conn
                .query_row("SELECT last_seq + 1 FROM runs WHERE id = ?1", params![run_id], |r| r.get(0))
                .unwrap_or(1);
            conn.execute("UPDATE runs SET last_seq = ?2 WHERE id = ?1", params![run_id, next])?;
            conn.execute(
                "INSERT INTO run_events(run_id, seq, timestamp, kind, agent_id, tool_call_id, summary, artifact_id, payload_json)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![
                    run_id,
                    next,
                    now,
                    kind,
                    agent_id,
                    tool_call_id,
                    summary,
                    artifact_id,
                    payload.to_string()
                ],
            )?;
            next
        };
        let ev = RunEvent {
            run_id: run_id.to_string(),
            seq,
            timestamp: now,
            kind: kind.to_string(),
            agent_id: agent_id.map(String::from),
            tool_call_id: tool_call_id.map(String::from),
            summary: summary.to_string(),
            artifact_id: artifact_id.map(String::from),
            payload,
        };
        let _ = self.event_bus.send(ev.clone());
        Ok(ev)
    }

    pub fn cancel_run(&self, run_id: &str) -> Result<Vec<String>> {
        let mut canceled_ids = vec![run_id.to_string()];
        {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            let mut stmt = conn.prepare("SELECT id FROM runs WHERE parent_run_id = ?1")?;
            let children = stmt.query_map(params![run_id], |r| r.get::<_, String>(0))?;
            for c in children.flatten() {
                canceled_ids.push(c);
            }
            let now = Utc::now().to_rfc3339();
            for id in &canceled_ids {
                conn.execute(
                    "UPDATE runs SET status = 'canceled', ended_at = ?2 WHERE id = ?1 AND status NOT IN ('completed','failed')",
                    params![id, now],
                )?;
            }
        }
        if let Ok(map) = self.cancel_flags.lock() {
            for id in &canceled_ids {
                if let Some(tx) = map.get(id) {
                    let _ = tx.send(true);
                }
            }
        }
        if let Ok(mut hw) = self.handover_waiters.lock() {
            for id in &canceled_ids {
                if let Some(tx) = hw.remove(id) {
                    let _ = tx.send(false);
                }
            }
        }
        for id in &canceled_ids {
            let _ = self.cancel_queued_run(id);
        }
        for id in &canceled_ids {
            let _ = self.emit_event(
                id,
                "run_canceled",
                Some("Gemini"),
                None,
                "Canceled by user; child processes terminated",
                None,
                json!({}),
            );
        }
        Ok(canceled_ids)
    }

    /// Reconciles interrupted runs & in-flight tool_calls on startup so disk writes are NEVER double-applied.
    pub fn reconcile_interrupted_runs(&self) -> Result<Vec<CrashRecoveryItem>> {
        let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "UPDATE runs SET status = 'interrupted', ended_at = COALESCE(ended_at, ?1) WHERE status IN ('running', 'queued', 'waiting_handover', 'retrying')",
            params![now],
        )?;

        let mut stmt = conn.prepare(
            "SELECT tc.id, tc.run_id, tc.tool_name, tc.args_json, tc.post_hashes_json, tc.side_effect_state, r.workspace_root
             FROM tool_calls tc JOIN runs r ON r.id = tc.run_id
             WHERE tc.side_effect_state IN ('executing', 'approved')",
        )?;
        let rows: Vec<(String, String, String, String, Option<String>, String, Option<String>)> = stmt
            .query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            })?
            .filter_map(|x| x.ok())
            .collect();

        let mut items = Vec::new();
        for (tc_id, run_id, tool_name, args_json, post_hashes_json, _state, ws_opt) in rows {
            if matches!(
                tool_name.as_str(),
                "apply_patch" | "edit_file_block" | "edit_file_lines"
            ) {
                let mut reconciled = false;
                if let (Some(ws), Some(post_str)) = (ws_opt.as_deref(), post_hashes_json.as_deref()) {
                    if let (Ok(args_v), Ok(post_map)) = (
                        serde_json::from_str::<Value>(&args_json),
                        serde_json::from_str::<BTreeMap<String, Option<String>>>(post_str),
                    ) {
                        if let Some(rel) = args_v.get("path").and_then(|v| v.as_str()) {
                            if let Ok(abs) = resolve_within_workspace(Path::new(ws), rel) {
                                let disk_sha = sha256_file(&abs).ok().flatten();
                                if post_map.get(rel).and_then(|o| o.as_ref()) == disk_sha.as_ref() {
                                    conn.execute(
                                        "UPDATE tool_calls SET side_effect_state = 'applied', result_summary = 'Disk state verified (not re-applied)', updated_at = ?2 WHERE id = ?1",
                                        params![tc_id, now],
                                    )?;
                                    reconciled = true;
                                    items.push(CrashRecoveryItem {
                                        run_id: run_id.clone(),
                                        tool_call_id: tc_id.clone(),
                                        tool_name: tool_name.clone(),
                                        state: "applied".into(),
                                        message: "Confirmed patch was already written to disk; skipped duplicate apply.".into(),
                                    });
                                }
                            }
                        }
                    }
                }
                if !reconciled {
                    conn.execute(
                        "UPDATE tool_calls SET side_effect_state = 'uncertain', result_summary = 'Outcome uncertain due to interruption', updated_at = ?2 WHERE id = ?1",
                        params![tc_id, now],
                    )?;
                    items.push(CrashRecoveryItem {
                        run_id,
                        tool_call_id: tc_id,
                        tool_name,
                        state: "uncertain".into(),
                        message: "Side effect is uncertain after interruption; choose restore or dismiss.".into(),
                    });
                }
            } else {
                conn.execute(
                    "UPDATE tool_calls SET side_effect_state = 'uncertain', result_summary = 'External/terminal action interrupted', updated_at = ?2 WHERE id = ?1",
                    params![tc_id, now],
                )?;
                items.push(CrashRecoveryItem {
                    run_id,
                    tool_call_id: tc_id,
                    tool_name,
                    state: "uncertain".into(),
                    message: "External or terminal command was interrupted; re-verification recommended.".into(),
                });
            }
        }
        Ok(items)
    }

    pub fn coding_tool_definitions() -> Vec<ToolDefinition> {
        Self::coding_tool_definitions_full(true)
    }

    pub fn coding_tool_definitions_full(has_workspace: bool) -> Vec<ToolDefinition> {
        let mut tools = vec![
            ToolDefinition {
                name: "web_search".into(),
                description: "Multi-source web search and page verification (DuckDuckGo, MediaWiki, GitHub Docs, crates.io, optional Tavily)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "verify_pages": { "type": "boolean", "default": true }
                    },
                    "required": ["query"]
                }),
            },
            ToolDefinition {
                name: "free_api_search".into(),
                description: "Search the embedded catalog of 1,150+ keyless free HTTPS public service APIs (weather, finance, geocoding, dictionaries, github, science, security, etc.)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "category": { "type": "string" },
                        "limit": { "type": "integer", "default": 12 }
                    }
                }),
            },
            ToolDefinition {
                name: "free_api_request".into(),
                description: "Send a safe HTTPS GET or POST request to a public keyless REST API endpoint and inspect the JSON/text response".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "url": { "type": "string" },
                        "method": { "type": "string", "enum": ["GET", "POST"], "default": "GET" },
                        "query_params": { "type": "object" },
                        "headers": { "type": "object" },
                        "json_body": { "type": "object" }
                    },
                    "required": ["url"]
                }),
            },
            ToolDefinition {
                name: "browser_run".into(),
                description: "Run a visible persistent Playwright browser session (Work/Personal profile) to search the web, open pages, read DOM/accessibility trees, click, type, and take screenshots".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "allowed_origins": { "type": "array", "items": { "type": "string" } },
                        "profile_id": { "type": "string" },
                        "headless": { "type": "boolean" },
                        "viewport": { "type": "object" },
                        "confirmed": { "type": "boolean" },
                        "steps": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "action": { "type": "string" },
                                    "url": { "type": "string" },
                                    "value": { "type": "string" },
                                    "selector": { "type": "string" },
                                    "role": { "type": "string" },
                                    "label": { "type": "string" }
                                },
                                "required": ["action"]
                            }
                        }
                    },
                    "required": ["steps"]
                }),
            },
            ToolDefinition {
                name: "verify_ui".into(),
                description: "Verify the rendered web UI across Desktop (1280x800) and Mobile (390x844) viewports, asserting zero console/network errors and zero horizontal overflow".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "url": { "type": "string" },
                        "profile_id": { "type": "string" },
                        "confirmed": { "type": "boolean" }
                    }
                }),
            },
            ToolDefinition {
                name: "computer_use".into(),
                description: "Operate the live Windows Desktop and real visible browser with visible animated Blue click-through overlay cursor. Supports discover_apps, capture_screen, launch_app, attach_window, list_windows, open_url, search_web, snapshot, move_cursor, click, double_click, right_click, type_text, set_text, press_key, hotkey, scroll, handover (pause for human 2FA/CAPTCHA/login), close. Pass desktop=true + screen_x/screen_y to click anywhere on the real desktop screen.".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "mode": { "type": "string", "enum": ["win32_desktop", "browser"] },
                        "action": { "type": "string", "enum": ["discover_apps", "capture_screen", "launch_app", "attach_window", "list_windows", "open_url", "search_web", "snapshot", "move_cursor", "click", "double_click", "right_click", "type_text", "set_text", "press_key", "hotkey", "scroll", "handover", "close"] },
                        "url": { "type": "string" },
                        "query": { "type": "string" },
                        "app": { "type": "string" },
                        "arg": { "type": "string" },
                        "reason": { "type": "string" },
                        "challenge": { "type": "string" },
                        "confirmed": { "type": "boolean" },
                        "skip_screenshot": { "type": "boolean" },
                        "skip_vision": { "type": "boolean" },
                        "profile_id": { "type": "string" },
                        "window_title": { "type": "string" },
                        "hwnd": { "type": "integer" },
                        "desktop": { "type": "boolean" },
                        "real_mouse": { "type": "boolean" },
                        "replace": { "type": "boolean" },
                        "isolated": { "type": "boolean" },
                        "selector": { "type": "string" },
                        "x": { "type": "integer" },
                        "y": { "type": "integer" },
                        "screen_x": { "type": "integer" },
                        "screen_y": { "type": "integer" },
                        "text": { "type": "string" },
                        "key": { "type": "string" },
                        "keys": { "type": "array", "items": { "type": "string" } },
                        "delta_y": { "type": "integer" }
                    },
                    "required": ["action"]
                }),
            },
            ToolDefinition {
                name: "terminal_exec".into(),
                description: "Run a structured shell, CLI, test, lint, or build command (uses selected project workspace, or scratch dir if no project is selected)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "executable": { "type": "string" },
                        "args": { "type": "array", "items": { "type": "string" } },
                        "timeout_ms": { "type": "integer", "default": 30000 }
                    },
                    "required": ["executable"]
                }),
            },
            ToolDefinition {
                name: "search_skills".into(),
                description: "Search available SKILL.md workflows by keyword on demand before loading one".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "limit": { "type": "integer", "default": 8 }
                    },
                    "required": ["query"]
                }),
            },
            ToolDefinition {
                name: "load_skill".into(),
                description: "Load a specific SKILL.md instruction set and its resources by exact skill name (Level 2/3) only when relevant to the user's request".into(),
                parameters: json!({
                    "type": "object",
                    "properties": { "name": { "type": "string" } },
                    "required": ["name"]
                }),
            },
            ToolDefinition {
                name: "mcp_list_tools".into(),
                description: "List connected MCP servers, their connection status, and available tool schemas (use server_name and optional query filter to inspect inputSchema before calling mcp_call)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "server_name": { "type": "string", "description": "Optional MCP server name or ID (omit to list all enabled MCP servers)" },
                        "query": { "type": "string", "description": "Optional keyword filter for tool names/descriptions" },
                        "reconnect": { "type": "boolean", "default": false, "description": "Set true to force reconnecting/probing the MCP server" }
                    }
                }),
            },
            ToolDefinition {
                name: "mcp_call".into(),
                description: "Invoke a tool on a connected local stdio (persistent bridge, e.g. Roblox Studio) or remote Streamable HTTP MCP server".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "server_name": { "type": "string" },
                        "tool_name": { "type": "string" },
                        "arguments": { "type": "object" }
                    },
                    "required": ["server_name", "tool_name"]
                }),
            },
            ToolDefinition {
                name: "delegate_subagents".into(),
                description: "Ping and delegate independent sub-tasks to parallel Studio bots by bot_id, bot_slug, or bot name (e.g. 'Atlas', 'Nova', 'reviewer'), collecting each bot's completed report back to the coordinator".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "tasks": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "bot_slug": { "type": "string", "description": "Target bot slug or name from the Studio Team Bots list" },
                                    "bot_name": { "type": "string" },
                                    "bot_id": { "type": "string" },
                                    "goal": { "type": "string" },
                                    "target_files": { "type": "array", "items": { "type": "string" } }
                                },
                                "required": ["goal"]
                            }
                        }
                    },
                    "required": ["tasks"]
                }),
            },
            ToolDefinition {
                name: "update_plan".into(),
                description: "Update the live execution plan steps shown in the Studio UI (pending/in_progress/done/failed)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "steps": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "title": { "type": "string" },
                                    "status": { "type": "string" }
                                },
                                "required": ["title", "status"]
                            }
                        }
                    },
                    "required": ["steps"]
                }),
            },
            ToolDefinition {
                name: "memory_read".into(),
                description: "Read saved memory entries from workspace or global scope".into(),
                parameters: json!({
                    "type": "object",
                    "properties": { "scope": { "type": "string", "default": "workspace" } }
                }),
            },
            ToolDefinition {
                name: "memory_save".into(),
                description: "Persist project decisions or conventions for future conversations".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "scope": { "type": "string", "default": "workspace" },
                        "key": { "type": "string" },
                        "value": { "type": "string" }
                    },
                    "required": ["key", "value"]
                }),
            },
            ToolDefinition {
                name: "connector_read".into(),
                description: "Inspect connected service accounts, Render/Vercel services & masked env vars, Supabase/Neon/Cloudflare resources, or Linear issues (read-only)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["list_connectors", "github_repos", "render_services", "render_deploys", "render_logs", "render_env", "vercel_projects", "vercel_deployments", "vercel_logs", "vercel_domains", "supabase_projects", "supabase_migrations", "neon_projects", "neon_branches", "cloudflare_resources", "linear_issues"] },
                        "target_id": { "type": "string" },
                        "project_id": { "type": "string" },
                        "deploy_id": { "type": "string" },
                        "team_id": { "type": "string" },
                        "account_id": { "type": "string" },
                        "owner_id": { "type": "string" }
                    },
                    "required": ["action"]
                }),
            },
            ToolDefinition {
                name: "connector_action".into(),
                description: "Approval-gated service mutation: trigger Render/Vercel deploys, sync Vault env vars, import Supabase keys to Vault, create Neon branch, purge Cloudflare cache, comment on Linear issue, or notify Slack/Discord".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["render_deploy", "render_env_sync", "vercel_deploy", "vercel_env_sync", "supabase_import_vault", "neon_create_branch", "cloudflare_purge_cache", "linear_comment", "notify"] },
                        "target_id": { "type": "string" },
                        "project_id": { "type": "string" },
                        "project_name": { "type": "string" },
                        "account_id": { "type": "string" },
                        "team_id": { "type": "string" },
                        "branch_name": { "type": "string" },
                        "issue_id": { "type": "string" },
                        "body": { "type": "string" },
                        "provider": { "type": "string", "enum": ["slack", "discord"] },
                        "title": { "type": "string" },
                        "message": { "type": "string" },
                        "clear_cache": { "type": "boolean" },
                        "target": { "type": "string" },
                        "env_vars": { "type": "array", "items": { "type": "object" } }
                    },
                    "required": ["action"]
                }),
            },
        ];

        if has_workspace {
            tools.extend(vec![
                ToolDefinition {
                    name: "github_workspace_status".into(),
                    description: "Inspect git branch, ahead/behind, modified/untracked files, and auto-detected Render/Vercel bindings for the workspace".into(),
                    parameters: json!({ "type": "object", "properties": {} }),
                },
                ToolDefinition {
                    name: "github_commit".into(),
                    description: "Stage and commit workspace changes locally after running the mandatory Secret Leak Guard check (never pushes automatically)".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "message": { "type": "string" },
                            "files": { "type": "array", "items": { "type": "string" } },
                            "stage_all": { "type": "boolean", "default": true }
                        },
                        "required": ["message"]
                    }),
                },
                ToolDefinition {
                    name: "github_push".into(),
                    description: "Push committed workspace branch to remote via ephemeral loopback GIT_ASKPASS after leak scan (approval-gated)".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "remote": { "type": "string", "default": "origin" },
                            "branch": { "type": "string" },
                            "set_upstream": { "type": "boolean", "default": false }
                        }
                    }),
                },
                ToolDefinition {
                    name: "github_create_pr".into(),
                    description: "Create a GitHub Pull Request using the connected GitHub account (approval-gated)".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "title": { "type": "string" },
                            "head": { "type": "string" },
                            "base": { "type": "string" },
                            "body": { "type": "string" },
                            "owner": { "type": "string" },
                            "repo": { "type": "string" },
                            "draft": { "type": "boolean", "default": false }
                        },
                        "required": ["title"]
                    }),
                },
            ]);
        }

        if has_workspace {
            tools.extend(vec![
                ToolDefinition {
                    name: "folder_tree".into(),
                    description: "Inspect the workspace directory tree as structured JSON".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": { "max_depth": { "type": "integer", "default": 4 } }
                    }),
                },
                ToolDefinition {
                    name: "glob_files".into(),
                    description: "Find workspace files matching a glob pattern (e.g. **/*.ts)".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": { "pattern": { "type": "string" } },
                        "required": ["pattern"]
                    }),
                },
                ToolDefinition {
                    name: "grep_text".into(),
                    description: "Search workspace files for text or symbol names".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": { "query": { "type": "string" } },
                        "required": ["query"]
                    }),
                },
                ToolDefinition {
                    name: "read_file_range".into(),
                    description: "Read a 1-indexed line range from a workspace file".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "path": { "type": "string" },
                            "start_line": { "type": "integer", "default": 1 },
                            "end_line": { "type": "integer", "default": 200 }
                        },
                        "required": ["path"]
                    }),
                },
                ToolDefinition {
                    name: "edit_file_block".into(),
                    description: "Replace an exact target snippet in a file with replacement code (surgical patch)".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "path": { "type": "string" },
                            "target": { "type": "string" },
                            "replacement": { "type": "string" }
                        },
                        "required": ["path", "target", "replacement"]
                    }),
                },
                ToolDefinition {
                    name: "edit_file_lines".into(),
                    description: "Replace an exact 1-indexed line range (start_line..=end_line) in a file with new code".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "path": { "type": "string" },
                            "start_line": { "type": "integer", "minimum": 1 },
                            "end_line": { "type": "integer", "minimum": 1 },
                            "replacement": { "type": "string" }
                        },
                        "required": ["path", "start_line", "end_line", "replacement"]
                    }),
                },
                ToolDefinition {
                    name: "delete_file".into(),
                    description: "Safely delete an obsolete file inside the workspace".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "path": { "type": "string" }
                        },
                        "required": ["path"]
                    }),
                },
                ToolDefinition {
                    name: "apply_patch".into(),
                    description: "Create a new file or replace an entire file with diff preview".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "path": { "type": "string" },
                            "new_content": { "type": "string" }
                        },
                        "required": ["path", "new_content"]
                    }),
                },
                ToolDefinition {
                    name: "revert_patch".into(),
                    description: "Revert an agent patch while preserving subsequent user edits".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "path": { "type": "string" },
                            "agent_before": { "type": "string" },
                            "agent_after": { "type": "string" }
                        },
                        "required": ["path", "agent_before", "agent_after"]
                    }),
                },
                ToolDefinition {
                    name: "git_inspect".into(),
                    description: "Read-only git inspection: status, diff, diff_full, or log".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": { "subcommand": { "type": "string", "enum": ["status", "diff", "diff_full", "log"] } },
                        "required": ["subcommand"]
                    }),
                },
                ToolDefinition {
                    name: "process_document".into(),
                    description: "Extract structured text/sheets/pages/entries from .xlsx/.xls/.csv/.pdf/.docx/.zip or generate clean .xlsx/.docx/.pdf files inside the workspace".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": {
                            "action": { "type": "string", "enum": ["extract", "generate_xlsx", "generate_docx", "generate_pdf"] },
                            "path": { "type": "string" },
                            "output_path": { "type": "string" },
                            "extract_zip_to": { "type": "string" },
                            "title": { "type": "string" },
                            "sheets": { "type": "array", "items": { "type": "object" } },
                            "paragraphs": { "type": "array", "items": { "type": "string" } },
                            "lines": { "type": "array", "items": { "type": "string" } }
                        },
                        "required": ["action"]
                    }),
                },
            ]);
        }

        tools
    }

    /// Executes a single gated tool call inside a run, enforcing deterministic pre-tool hooks, permission matrix, and disk hash tracking.
    pub async fn execute_tool_call_gated(
        &self,
        run_id: &str,
        bot_name: &str,
        goal: &str,
        workspace_root: &Path,
        mode: &ExecutionMode,
        profile: &PermissionProfile,
        scope_nonce: &str,
        tool_name: &str,
        args: &Value,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<(String, Option<ApprovalRequestPayload>)> {
        check_pre_tool_hooks_in_workspace(tool_name, args, Some(workspace_root))?;

        let args_str = args.to_string();
        if is_action_denied(&self.db, run_id, tool_name, &args_str) {
            return Err(anyhow!(
                "This action ({tool_name}) was rejected earlier; cannot repeat without new user approval"
            ));
        }

        let explicit_confirmed = args
            .get("confirmed")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut candidate_urls: Vec<String> = Vec::new();
        if let Some(u) = args.get("url").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
            candidate_urls.push(u.trim().to_string());
        }
        if let Some(arr) = args.get("steps").and_then(|v| v.as_array()) {
            for st in arr {
                if let Some(u) = st.get("url").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                    candidate_urls.push(u.trim().to_string());
                }
            }
        }
        if let Some(arr) = args.get("allowed_origins").and_then(|v| v.as_array()) {
            for orig in arr {
                if let Some(u) = orig.as_str().filter(|s| !s.trim().is_empty()) {
                    candidate_urls.push(u.trim().to_string());
                }
            }
        }

        let mut force_plain_http_confirm = false;
        if matches!(
            tool_name,
            "browser_run" | "browser_step" | "verify_ui" | "computer_use"
        ) {
            for u in &candidate_urls {
                match browser_cdp::validate_browser_url(u, explicit_confirmed) {
                    Ok(_) => {}
                    Err(err) => {
                        let msg = err.to_string();
                        if msg.contains("Plain remote HTTP URL") {
                            force_plain_http_confirm = true;
                        } else {
                            return Err(err);
                        }
                    }
                }
            }
        }

        let safety = if matches!(
            tool_name,
            "browser_run" | "browser_step" | "verify_ui" | "computer_use"
        ) {
            let mut joined_action = String::new();
            let mut joined_selector = String::new();
            let mut joined_text = String::new();
            if let Some(steps) = args.get("steps").and_then(|v| v.as_array()) {
                for st in steps {
                    if let Some(a) = st.get("action").and_then(|v| v.as_str()) {
                        joined_action.push(' ');
                        joined_action.push_str(a);
                    }
                    if let Some(s) = st.get("selector").and_then(|v| v.as_str()) {
                        joined_selector.push(' ');
                        joined_selector.push_str(s);
                    }
                    if let Some(l) = st.get("label").and_then(|v| v.as_str()) {
                        joined_selector.push(' ');
                        joined_selector.push_str(l);
                    }
                    if let Some(v) = st.get("value").and_then(|v| v.as_str()) {
                        joined_text.push(' ');
                        joined_text.push_str(v);
                    }
                }
            } else {
                joined_action = args.get("action").and_then(|v| v.as_str()).unwrap_or("").to_string();
                joined_selector = args
                    .get("selector")
                    .or_else(|| args.get("window_title"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                joined_text = args
                    .get("text")
                    .or_else(|| args.get("query"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
            }
            if candidate_urls.is_empty() && tool_name == "computer_use" {
                let snap = self.browser_cdp.inspect_snapshot().await;
                if let Some(u) = snap
                    .get("url")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                {
                    candidate_urls.push(u.to_string());
                }
            }
            let url_refs: Vec<&str> = candidate_urls.iter().map(|s| s.as_str()).collect();
            Some(browser_cdp::classify_browser_or_computer_action(
                &url_refs,
                &joined_action,
                &joined_selector,
                &joined_text,
                explicit_confirmed,
            ))
        } else {
            None
        };

        let is_read_only_api = tool_name == "free_api_request"
            && args
                .get("method")
                .and_then(|v| v.as_str())
                .unwrap_or("GET")
                .eq_ignore_ascii_case("GET");
        let is_read_only_browser = (tool_name == "browser_run" || tool_name == "browser_step")
            && !force_plain_http_confirm
            && !safety.as_ref().is_some_and(|s| s.is_dangerous_external)
            && args
                .get("steps")
                .and_then(|v| v.as_array())
                .is_some_and(|steps| {
                    !steps.is_empty()
                        && steps.iter().all(|st| {
                            matches!(
                                st.get("action").and_then(|a| a.as_str()).unwrap_or(""),
                                "open"
                                    | "search"
                                    | "accessibility_tree"
                                    | "extract_text"
                                    | "extract_links"
                                    | "scroll"
                                    | "screenshot"
                                    | "assert_text"
                                    | "assert_url"
                                    | "wait_for"
                            )
                        })
                });
        let is_read_only_computer = tool_name == "computer_use"
            && !force_plain_http_confirm
            && !safety.as_ref().is_some_and(|s| s.is_dangerous_external)
            && matches!(
                args.get("action").and_then(|a| a.as_str()).unwrap_or(""),
                "discover_apps"
                    | "capture_screen"
                    | "snapshot"
                    | "list_windows"
                    | "attach_window"
                    | "open_url"
                    | "search_web"
                    | "move_cursor"
                    | "scroll"
                    | "handover"
                    | "close"
            );
        let is_doc_extract = tool_name == "process_document"
            && args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("extract")
                == "extract";

        let is_git_push = tool_name == "terminal_exec" && {
            let exe = args.get("executable").and_then(|v| v.as_str()).unwrap_or("");
            let joined = args
                .get("args")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" "))
                .unwrap_or_default();
            is_git_push_command(exe, &joined)
        };

        let is_read_only_mcp_call = tool_name == "mcp_call" && {
            let tn = args
                .get("tool_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            tn.starts_with("get_")
                || tn.starts_with("list_")
                || tn.starts_with("search_")
                || tn.starts_with("inspect_")
                || tn.starts_with("read_")
                || matches!(
                    tn.as_str(),
                    "script_read" | "script_search" | "script_grep" | "get_studio_state" | "get_console_output"
                )
        };
        let is_local_stdio_mcp = tool_name == "mcp_call" && {
            let sn = args.get("server_name").and_then(|v| v.as_str()).unwrap_or("");
            find_mcp_record(&self.db, sn)
                .ok()
                .flatten()
                .is_some_and(|r| r.transport == "stdio")
        };

        let class = match tool_name {
            "folder_tree" | "glob_files" | "grep_text" | "read_file_range" | "git_inspect"
            | "web_search" | "free_api_search" | "search_skills" | "load_skill" | "update_plan"
            | "memory_read" | "memory_save" | "delegate_subagents" | "mcp_list_tools"
            | "github_workspace_status" | "connector_read" => {
                ToolActionClass::WorkspaceRead
            }
            "process_document" if is_doc_extract => ToolActionClass::WorkspaceRead,
            "process_document" => ToolActionClass::WorkspacePatch,
            "free_api_request" if is_read_only_api => ToolActionClass::WorkspaceRead,
            "browser_run" | "browser_step" if is_read_only_browser => ToolActionClass::WorkspaceRead,
            "computer_use" if is_read_only_computer => ToolActionClass::WorkspaceRead,
            "verify_ui" if force_plain_http_confirm => ToolActionClass::ExternalPaidOrRelease,
            "verify_ui" => ToolActionClass::BrowserLocalTest,
            "apply_patch" | "edit_file_block" | "edit_file_lines" | "revert_patch" | "delete_file"
            | "github_commit" => {
                ToolActionClass::WorkspacePatch
            }
            "terminal_exec" if is_git_push => ToolActionClass::ExternalPaidOrRelease,
            "terminal_exec" => ToolActionClass::TerminalTestOrBuild,
            "browser_run" | "browser_step" | "computer_use" | "free_api_request" => {
                if force_plain_http_confirm || safety.as_ref().is_some_and(|s| s.is_dangerous_external) {
                    ToolActionClass::ExternalPaidOrRelease
                } else {
                    ToolActionClass::BrowserLocalTest
                }
            }
            "mcp_call" if is_read_only_mcp_call => ToolActionClass::WorkspaceRead,
            "mcp_call" if is_local_stdio_mcp => ToolActionClass::BrowserLocalTest,
            "mcp_call" | "github_push" | "github_create_pr" | "connector_action" => {
                ToolActionClass::ExternalPaidOrRelease
            }
            _ => ToolActionClass::ExternalPaidOrRelease,
        };

        // Hard Leak Guard before even requesting approval for github_commit / github_push
        if matches!(tool_name, "github_commit" | "github_push") {
            if let Ok(scan) = crate::vault::scan_workspace_for_leaks(workspace_root) {
                if !scan.ok {
                    return Err(anyhow!(
                        "Blocked by Leak Guard: {} secret leak(s) and {} tracked .env file(s) found in workspace.",
                        scan.findings.len(),
                        scan.tracked_env_files.len()
                    ));
                }
            }
        }

        // R4: Enforce per-bot Chrome/Edge/Brave profile access permissions
        let (
            approval_kind,
            approval_bot_id,
            approval_browser_profile,
            force_profile_permission_prompt,
        ): (
            Option<String>,
            Option<String>,
            Option<BrowserProfileSummary>,
            bool,
        ) = {
            let uses_browser_profile = !args.get("isolated").and_then(|v| v.as_bool()).unwrap_or(false)
                && (matches!(tool_name, "browser_run" | "browser_step" | "verify_ui")
                    || (tool_name == "computer_use"
                        && (args.get("mode").and_then(|v| v.as_str()) == Some("browser")
                            || args
                                .get("profile_id")
                                .and_then(|v| v.as_str())
                                .is_some_and(|s| !s.trim().is_empty())
                            || args
                                .get("profile_dir")
                                .and_then(|v| v.as_str())
                                .is_some_and(|s| !s.trim().is_empty())
                            || matches!(
                                args.get("action").and_then(|v| v.as_str()),
                                Some("open_url" | "search_web")
                            ))));
            if uses_browser_profile {
                let (telem_bot_id, telem_profile_id) = self
                    .run_telemetry
                    .lock()
                    .ok()
                    .and_then(|m| m.get(run_id).map(|t| (t.bot_id.clone(), t.browser_profile_id.clone())))
                    .unwrap_or_default();
                let eff_bot_id = if !telem_bot_id.trim().is_empty() {
                    telem_bot_id
                } else {
                    self.db
                        .conn
                        .lock()
                        .ok()
                        .and_then(|conn| {
                            conn.query_row(
                                "SELECT bot_id FROM runs WHERE id = ?1 LIMIT 1",
                                params![run_id],
                                |r| r.get::<_, String>(0),
                            )
                            .ok()
                        })
                        .unwrap_or_else(|| "bot_koordinator".to_string())
                };
                let req_pid = args
                    .get("profile_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .or(telem_profile_id);
                let req_dir = args
                    .get("profile_dir")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let profiles = browser_cdp::list_browser_profiles(&self.db).unwrap_or_default();
                let matched_profile = if let Some(ref pid) = req_pid {
                    profiles
                        .into_iter()
                        .find(|p| p.id == *pid || p.name.eq_ignore_ascii_case(pid))
                } else if let Some(dir) = req_dir {
                    profiles
                        .into_iter()
                        .find(|p| p.user_data_dir.eq_ignore_ascii_case(dir))
                } else {
                    None
                };
                if let Some(prof) = matched_profile {
                    let perm = browser_cdp::evaluate_bot_browser_permission(&self.db, &eff_bot_id, &prof.id)?;
                    match perm.as_str() {
                        "deny" => {
                            return Err(anyhow!(
                                "Browser profile access denied: Bot '{}' is blocked from using profile '{}' ({}).",
                                bot_name,
                                prof.name,
                                prof.id
                            ));
                        }
                        "ask" if !explicit_confirmed => (
                            Some("browser_profile_access".to_string()),
                            Some(eff_bot_id),
                            Some(prof.to_summary()),
                            true,
                        ),
                        _ => (None, None, None, false),
                    }
                } else {
                    (None, None, None, false)
                }
            } else {
                (None, None, None, false)
            }
        };

        let is_allowlisted_test = if tool_name == "terminal_exec" && !is_git_push {
            let exe = args.get("executable").and_then(|v| v.as_str()).unwrap_or("");
            let argv: Vec<&str> = args
                .get("args")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str()).collect())
                .unwrap_or_default();
            matches!(exe, "npm" | "npm.cmd" | "node" | "cargo" | "python")
                && (argv.contains(&"test") || argv.contains(&"--test") || argv.contains(&"check"))
        } else {
            false
        };

        let approved_test_origin = if matches!(class, ToolActionClass::BrowserLocalTest) {
            if let Some(ref sf) = safety {
                let is_desktop_only_cu = tool_name == "computer_use" && candidate_urls.is_empty();
                let has_explicit_origins = args
                    .get("allowed_origins")
                    .and_then(|v| v.as_array())
                    .is_some_and(|a| !a.is_empty());
                sf.is_local_origin || is_desktop_only_cu || has_explicit_origins || explicit_confirmed
            } else {
                true
            }
        } else {
            false
        };

        let mut decision = evaluate_permission_matrix(
            mode,
            profile,
            &class,
            true,
            is_allowlisted_test,
            approved_test_origin,
            false,
        );
        if force_profile_permission_prompt && *mode != ExecutionMode::PlanOnly {
            decision = GateDecision::RequireApproval;
        }
        let external_target_ctx = if let Some(ref prof) = approval_browser_profile {
            let dir_label = prof.profile_directory.as_deref().unwrap_or("Default");
            let acct_suffix = prof
                .account_email
                .as_deref()
                .map(|e| format!(" — {e}"))
                .unwrap_or_default();
            Some(format!("Chrome Profile: {} ({dir_label}){acct_suffix}", prof.name))
        } else {
            args.get("server_name").and_then(|v| v.as_str()).map(String::from)
        };

        let tc_id = format!("tc_{}", uuid::Uuid::new_v4().simple());
        let target_files: Vec<String> = args
            .get("path")
            .and_then(|v| v.as_str())
            .map(|p| vec![p.to_string()])
            .unwrap_or_default();
        let pre_hashes = collect_file_hashes(workspace_root, &target_files);

        let mut normalized_args = args.clone();
        let mut diff_preview: Option<String> = None;
        let mut expected_base_sha: Option<String> = None;
        if tool_name == "apply_patch" {
            let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path is required"))?;
            let new_c = args
                .get("new_content")
                .and_then(|v| v.as_str())
                .ok_or_else(|| anyhow!("new_content is required"))?;
            let prop = prepare_patch(workspace_root, path, new_c)?;
            diff_preview = Some(prop.unified_diff.clone());
            expected_base_sha = prop.base_sha256;
        } else if tool_name == "edit_file_block" {
            let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path is required"))?;
            let target = args.get("target").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("target is required"))?;
            let repl = args.get("replacement").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("replacement is required"))?;
            let prop = prepare_block_edit(workspace_root, path, target, repl)?;
            diff_preview = Some(prop.unified_diff.clone());
            expected_base_sha = prop.base_sha256;
            if let Some(obj) = normalized_args.as_object_mut() {
                obj.insert("new_content".into(), json!(prop.proposed_content));
            }
        } else if tool_name == "edit_file_lines" {
            let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path is required"))?;
            let s = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            let e = args.get("end_line").and_then(|v| v.as_u64()).unwrap_or(s as u64) as usize;
            let repl = args.get("replacement").and_then(|v| v.as_str()).unwrap_or("");
            let prop = prepare_line_range_edit(workspace_root, path, s, e, repl)?;
            diff_preview = Some(prop.unified_diff.clone());
            expected_base_sha = prop.base_sha256;
            if let Some(obj) = normalized_args.as_object_mut() {
                obj.insert("new_content".into(), json!(prop.proposed_content));
            }
        } else if tool_name == "delete_file" {
            let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path is required"))?;
            diff_preview = Some(format!("Delete file: {path}"));
        }

        let norm_args_str = normalized_args.to_string();
        if norm_args_str != args_str && is_action_denied(&self.db, run_id, tool_name, &norm_args_str) {
            return Err(anyhow!(
                "This action ({tool_name}) was rejected earlier; cannot repeat without new user approval"
            ));
        }

        let cmd_preview = if tool_name == "terminal_exec" {
            let exe = args.get("executable").and_then(|v| v.as_str()).unwrap_or("");
            let a = args
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" "))
                .unwrap_or_default();
            Some(format!("{exe} {a}").trim().to_string())
        } else {
            None
        };

        let appr_hash = compute_approval_hash(
            tool_name,
            &normalized_args,
            &pre_hashes,
            &workspace_root.to_string_lossy(),
            scope_nonce,
        );

        {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,approval_hash,pre_hashes_json,side_effect_state,created_at,updated_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,'planned',?8,?8)",
                params![
                    tc_id,
                    run_id,
                    bot_name,
                    tool_name,
                    normalized_args.to_string(),
                    appr_hash,
                    serde_json::to_string(&pre_hashes)?,
                    now
                ],
            )?;
        }

        match decision {
            GateDecision::PreviewOnly => {
                let preview = diff_preview
                    .or(cmd_preview)
                    .unwrap_or_else(|| format!("Plan only preview: {tool_name}"));
                let _ = self.emit_event(
                    run_id,
                    "plan_preview",
                    Some(bot_name),
                    Some(&tc_id),
                    &format!("Plan only: {tool_name} preview ready"),
                    None,
                    json!({ "preview": preview }),
                );
                return Ok((preview, None));
            }
            GateDecision::RequireApproval => {
                let req = create_pending_approval_with_context(
                    &self.db,
                    run_id,
                    &tc_id,
                    bot_name,
                    goal,
                    workspace_root,
                    tool_name,
                    &normalized_args,
                    target_files,
                    diff_preview,
                    cmd_preview,
                    external_target_ctx,
                    None,
                    scope_nonce,
                    approval_kind,
                    approval_bot_id,
                    approval_browser_profile,
                )?;
                {
                    let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                    conn.execute(
                        "UPDATE runs SET status = 'waiting_approval' WHERE id = ?1",
                        params![run_id],
                    )?;
                }
                let _ = self.emit_event(
                    run_id,
                    "approval_required",
                    Some(bot_name),
                    Some(&tc_id),
                    &format!("Awaiting approval: {tool_name}"),
                    None,
                    serde_json::to_value(&req)?,
                );
                return Ok((format!("APPROVAL_PENDING:{}", req.id), Some(req)));
            }
            GateDecision::Deny(msg) => return Err(anyhow!(msg)),
            GateDecision::Allow => {}
        }

        self.run_approved_tool_call_inner(
            run_id,
            &tc_id,
            bot_name,
            workspace_root,
            tool_name,
            &normalized_args,
            expected_base_sha.as_deref(),
            cancel_rx,
        )
        .await
        .map(|s| (s, None))
    }

    fn record_citations(&self, run_id: &str, items: &[Value]) {
        if items.is_empty() {
            return;
        }
        if let Ok(mut map) = self.run_telemetry.lock() {
            let t = map.entry(run_id.to_string()).or_default();
            for item in items {
                let url = item
                    .get("canonical_url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if url.is_empty() || t.citation_urls.insert(url) {
                    t.citations.push(item.clone());
                }
            }
        }
    }

    fn record_worker_report(&self, run_id: &str, report: &Value) {
        if let Ok(mut map) = self.run_telemetry.lock() {
            let t = map.entry(run_id.to_string()).or_default();
            t.worker_reports.push(report.clone());
        }
    }

    fn record_loaded_skill(&self, run_id: &str, skill_name: &str, body_bytes: usize) {
        if let Ok(mut map) = self.run_telemetry.lock() {
            let t = map.entry(run_id.to_string()).or_default();
            if !t.loaded_skills.iter().any(|s| s.eq_ignore_ascii_case(skill_name)) {
                t.loaded_skills.push(skill_name.to_string());
                t.loaded_skills_bytes += body_bytes;
            }
        }
    }

    fn select_relevant_skills_on_demand(
        skills: &[SkillMetadata],
        prompt: &str,
    ) -> Vec<SkillMetadata> {
        let active: Vec<&SkillMetadata> = skills.iter().filter(|s| s.active_winner).collect();
        if active.is_empty() || prompt.trim().is_empty() {
            return Vec::new();
        }
        let lower = prompt.to_lowercase();
        let mut chosen: Vec<SkillMetadata> = Vec::new();
        let mut seen = HashSet::new();

        // 1. Explicit @skill-name or /skill:name mentions
        for raw_tok in prompt.split_whitespace() {
            let tok = raw_tok
                .trim_matches(|c: char| matches!(c, ',' | '.' | ';' | ':' | '!' | '?' | ')' | '(' | '"' | '\''));
            let candidate = tok
                .strip_prefix('@')
                .or_else(|| tok.strip_prefix("/skill:"))
                .unwrap_or("");
            if candidate.len() >= 2 {
                if let Some(m) = active
                    .iter()
                    .find(|s| s.name.eq_ignore_ascii_case(candidate) || s.id.eq_ignore_ascii_case(candidate))
                {
                    if seen.insert(m.name.clone()) {
                        chosen.push((*m).clone());
                    }
                }
            }
        }

        // 2. Exact hyphenated skill name present in prompt (e.g. "frontend-patterns")
        if chosen.len() < 3 {
            for s in &active {
                if s.name.contains('-') && lower.contains(&s.name.to_lowercase()) {
                    if seen.insert(s.name.clone()) {
                        chosen.push((*s).clone());
                        if chosen.len() >= 3 {
                            break;
                        }
                    }
                }
            }
        }

        // 3. Explicit skill invocation wording ("use ... skill", "skills") -> top ranked matches
        if chosen.is_empty()
            && (lower.contains("skill") || lower.contains("mahorat") || lower.contains("qo'llanma"))
        {
            for m in search_skills_ranked(skills, prompt, 3) {
                if seen.insert(m.name.clone()) {
                    chosen.push(m);
                }
            }
        }

        // 4. For project-scoped custom skills or compact isolated catalogs, allow exact whole-word
        // segment matches on non-generic words so explicit rule skills trigger without polluting large global catalogs
        if chosen.is_empty() {
            const GENERIC_WORDS: &[&str] = &[
                "test", "code", "file", "files", "app", "web", "api", "bot", "chat", "fix", "bug",
                "run", "build", "plan", "goal", "work", "data", "page", "make", "write", "read",
                "edit", "open", "help", "check", "rule", "rules", "user", "mode", "tool", "tools",
            ];
            let prompt_words: HashSet<String> = lower
                .split(|c: char| !c.is_alphanumeric())
                .filter(|w| w.len() >= 4 && !GENERIC_WORDS.contains(w))
                .map(String::from)
                .collect();
            let compact_catalog = active.len() <= 15;
            for s in &active {
                if !compact_catalog && s.source_scope != "workspace" {
                    continue;
                }
                let matched_seg = s
                    .name
                    .to_lowercase()
                    .split(|c: char| !c.is_alphanumeric())
                    .any(|seg| seg.len() >= 4 && !GENERIC_WORDS.contains(&seg) && prompt_words.contains(seg));
                if matched_seg && seen.insert(s.name.clone()) {
                    chosen.push((*s).clone());
                    if chosen.len() >= 2 {
                        break;
                    }
                }
            }
        }

        chosen.truncate(3);
        chosen
    }

    async fn execute_worker_bot_task(
        db: Arc<Database>,
        workspace_root: PathBuf,
        provider_id: String,
        model_id: String,
        caller_bot_id: String,
        caller_bot_name: String,
        worker_bot: Option<BotProfile>,
        spec: WorkerTaskSpec,
        cancel_rx: watch::Receiver<bool>,
    ) -> Value {
        let mut evidence_notes = Vec::new();
        for f in &spec.target_files {
            if let Ok((chunk, total, _)) = read_file_range(&workspace_root, f, 1, 80) {
                evidence_notes.push(format!("{f} ({total} lines):\n{chunk}"));
            }
        }
        if evidence_notes.is_empty() {
            let query_kw = spec
                .goal
                .split_whitespace()
                .find(|w| w.len() >= 3)
                .unwrap_or("");
            if !query_kw.is_empty() {
                if let Ok(matches) = grep_text(&workspace_root, query_kw, 6) {
                    if !matches.is_empty() {
                        evidence_notes.push(serde_json::to_string(&matches).unwrap_or_default());
                    }
                }
            }
        }

        let display_name = worker_bot
            .as_ref()
            .map(|b| b.name.clone())
            .unwrap_or_else(|| spec.bot_slug.clone());
        let bot_id_opt = worker_bot.as_ref().map(|b| b.id.clone());

        let mut report_text = String::new();
        if let Some(ref bot) = worker_bot {
            let worker_provider = bot
                .preferred_provider_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&provider_id)
                .to_string();
            let worker_model = bot
                .preferred_model_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&model_id)
                .to_string();
            if !worker_provider.trim().is_empty() && bot.id != caller_bot_id && !*cancel_rx.borrow() {
                let ws_str = workspace_root.to_string_lossy().to_string();
                let rules_block = load_workspace_rules_markdown(Some(&ws_str))
                    .map(|(p, r)| format!("\n\nWorkspace Project Rules ({p}):\n{r}"))
                    .unwrap_or_default();
                let sys = format!(
                    "{}\n\nYou are '{}' working collaboratively as a teammate bot inside Gemini Bots Studio (pinged by '{}').\nFocus solely on the delegated sub-task and return a concise, concrete, factual engineering report (under 350 words) back to the coordinator bot. Do not request further bot delegations.{}",
                    bot.system_prompt, bot.name, caller_bot_name, rules_block
                );
                let mut user_msg = format!("Delegated task: {}\n", spec.goal);
                if !spec.target_files.is_empty() {
                    user_msg.push_str(&format!("Target files: {}\n", spec.target_files.join(", ")));
                }
                if !evidence_notes.is_empty() {
                    user_msg.push_str(&format!("\nWorkspace snippets:\n{}\n", evidence_notes.join("\n---\n")));
                }
                let worker_msgs = vec![
                    ChatMessagePayload {
                        role: "system".into(),
                        content: sys,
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
                let worker_tools = vec![
                    ToolDefinition {
                        name: "folder_tree".into(),
                        description: "Inspect workspace directory structure".into(),
                        parameters: json!({
                            "type": "object",
                            "properties": { "max_depth": { "type": "integer", "default": 3 } }
                        }),
                    },
                    ToolDefinition {
                        name: "glob_files".into(),
                        description: "Find workspace files matching a glob pattern".into(),
                        parameters: json!({
                            "type": "object",
                            "properties": { "pattern": { "type": "string" } },
                            "required": ["pattern"]
                        }),
                    },
                    ToolDefinition {
                        name: "read_file_range".into(),
                        description: "Read a slice of lines from a workspace file".into(),
                        parameters: json!({
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "start_line": { "type": "integer", "default": 1 },
                                "end_line": { "type": "integer", "default": 120 }
                            },
                            "required": ["path"]
                        }),
                    },
                    ToolDefinition {
                        name: "grep_text".into(),
                        description: "Search text across the workspace".into(),
                        parameters: json!({
                            "type": "object",
                            "properties": { "query": { "type": "string" } },
                            "required": ["query"]
                        }),
                    },
                    ToolDefinition {
                        name: "web_search".into(),
                        description: "Search public web docs and verify findings".into(),
                        parameters: json!({
                            "type": "object",
                            "properties": { "query": { "type": "string" } },
                            "required": ["query"]
                        }),
                    },
                ];
                let mut w_msgs = worker_msgs;
                let mut was_canceled = *cancel_rx.borrow();
                for _wstep in 0..4 {
                    if *cancel_rx.borrow() {
                        was_canceled = true;
                        break;
                    }
                    let mut cw = cancel_rx.clone();
                    let resp = tokio::select! {
                        _ = async {
                            while !*cw.borrow() {
                                if cw.changed().await.is_err() {
                                    std::future::pending::<()>().await;
                                }
                            }
                        } => {
                            was_canceled = true;
                            break;
                        }
                        r = chat_completion_stream(
                            &db,
                            &worker_provider,
                            &worker_model,
                            &w_msgs,
                            &worker_tools,
                            12_288,
                            None,
                            |_| {},
                        ) => r,
                    };
                    match resp {
                        Ok(comp) => {
                            if comp.tool_calls.is_empty() {
                                if !comp.content.trim().is_empty() {
                                    report_text = comp.content.trim().to_string();
                                } else if let Some(rs) = comp.reasoning_summary {
                                    report_text = rs.trim().to_string();
                                }
                                break;
                            }
                            w_msgs.push(ChatMessagePayload {
                                role: "assistant".into(),
                                content: comp.content,
                                reasoning_content: comp.reasoning_summary,
                                content_parts: None,
                                tool_call_id: None,
                                tool_calls: Some(comp.tool_calls.clone()),
                            });
                            for tc in comp.tool_calls {
                                let a: Value = serde_json::from_str(&tc.arguments_json).unwrap_or(json!({}));
                                let out = match tc.name.as_str() {
                                    "folder_tree" => {
                                        let depth = a.get("max_depth").and_then(|v| v.as_u64()).unwrap_or(3) as usize;
                                        build_folder_tree(&workspace_root, depth, 200)
                                            .map(|t| {
                                                evidence_notes.push("folder_tree inspected".into());
                                                serde_json::to_string_pretty(&t).unwrap_or_default()
                                            })
                                            .unwrap_or_else(|er| format!("Error: {er}"))
                                    }
                                    "glob_files" => {
                                        let pat = a.get("pattern").and_then(|v| v.as_str()).unwrap_or("**/*");
                                        glob_files(&workspace_root, pat, 100)
                                            .map(|list| {
                                                evidence_notes.push(format!("glob '{pat}': {} files", list.len()));
                                                serde_json::to_string_pretty(&list).unwrap_or_default()
                                            })
                                            .unwrap_or_else(|er| format!("Error: {er}"))
                                    }
                                    "read_file_range" => {
                                        let p = a.get("path").and_then(|v| v.as_str()).unwrap_or("");
                                        let s = a.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                                        let e = a.get("end_line").and_then(|v| v.as_u64()).unwrap_or(120) as usize;
                                        read_file_range(&workspace_root, p, s, e)
                                            .map(|(c, tot, _)| {
                                                evidence_notes.push(format!("{p} ({tot} lines) inspected"));
                                                c
                                            })
                                            .unwrap_or_else(|er| format!("Error: {er}"))
                                    }
                                    "grep_text" => {
                                        let q = a.get("query").and_then(|v| v.as_str()).unwrap_or("");
                                        grep_text(&workspace_root, q, 20)
                                            .map(|m| {
                                                let s = serde_json::to_string_pretty(&m).unwrap_or_default();
                                                evidence_notes.push(format!("grep '{q}': {} hits", m.len()));
                                                s
                                            })
                                            .unwrap_or_else(|er| format!("Error: {er}"))
                                    }
                                    "web_search" => {
                                        let q = a.get("query").and_then(|v| v.as_str()).unwrap_or("");
                                        let tavily = std::env::var("TAVILY_API_KEY").ok();
                                        match search_and_verify(q, tavily.as_deref(), false).await {
                                            Ok(sr) => {
                                                evidence_notes.push(format!("web_search '{q}': {} hits", sr.citations.len()));
                                                serde_json::to_string_pretty(&sr).unwrap_or_default()
                                            }
                                            Err(er) => format!("Error: {er}"),
                                        }
                                    }
                                    other => format!("Tool {other} is restricted to coordinator"),
                                };
                                w_msgs.push(ChatMessagePayload {
                                    role: "tool".into(),
                                    content: out,
                                    reasoning_content: None,
                                    content_parts: None,
                                    tool_call_id: Some(tc.id),
                                    tool_calls: None,
                                });
                            }
                        }
                        Err(_) => break,
                    }
                }
                if report_text.trim().is_empty() && was_canceled {
                    report_text = format!("[{display_name}] Delegation canceled.");
                } else if report_text.trim().is_empty() && !evidence_notes.is_empty() && !*cancel_rx.borrow() {
                    w_msgs.push(ChatMessagePayload {
                        role: "user".into(),
                        content: "Summarize your completed investigation concisely for the coordinator bot.".into(),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    if let Ok(syn) = chat_completion_stream(&db, &worker_provider, &worker_model, &w_msgs, &[], 8_192, None, |_| {}).await {
                        if !syn.content.trim().is_empty() {
                            report_text = syn.content.trim().to_string();
                        }
                    }
                }
            }
        }

        if report_text.trim().is_empty() {
            report_text = if evidence_notes.is_empty() {
                format!(
                    "[{display_name}] Completed '{}' (no matching workspace files found to inspect).",
                    spec.goal
                )
            } else {
                format!(
                    "[{display_name}] Completed '{}' with {} evidence item(s):\n{}",
                    spec.goal,
                    evidence_notes.len(),
                    evidence_notes
                        .iter()
                        .take(3)
                        .map(|e| e.chars().take(360).collect::<String>())
                        .collect::<Vec<_>>()
                        .join("\n---\n")
                )
            };
        }

        let joined_notice = format!("{} joined this chat (pinged by {})", display_name, caller_bot_name);
        json!({
            "task_id": spec.id,
            "bot_id": bot_id_opt,
            "bot_slug": spec.bot_slug,
            "bot_name": display_name,
            "caller_bot_id": caller_bot_id,
            "caller_bot_name": caller_bot_name,
            "status": "completed",
            "goal": spec.goal,
            "delegated_goal": spec.goal,
            "report": report_text,
            "evidence_count": evidence_notes.len(),
            "evidence": evidence_notes,
            "joined_notice": joined_notice,
        })
    }

    pub async fn await_browser_handover(
        &self,
        run_id: &str,
        bot_name: &str,
        reason: &str,
        url: &str,
        challenge: &str,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<()> {
        let (tx, rx) = oneshot::channel::<bool>();
        {
            let mut hw = self
                .handover_waiters
                .lock()
                .map_err(|_| anyhow!("Handover lock"))?;
            hw.insert(run_id.to_string(), tx);
        }
        self.browser_cdp.set_handover_state(
            true,
            Some(browser_cdp::HandoverChallenge {
                reason: reason.to_string(),
                message: challenge.to_string(),
                url: url.to_string(),
            }),
        );
        if let Ok(conn) = self.db.conn.lock() {
            let _ = conn.execute(
                "UPDATE runs SET status = 'waiting_handover' WHERE id = ?1",
                params![run_id],
            );
        }
        let _ = self.emit_event(
            run_id,
            "browser_handover_required",
            Some(bot_name),
            None,
            &format!("Browser handover required: {reason}"),
            None,
            json!({
                "run_id": run_id,
                "reason": reason,
                "url": url,
                "challenge": challenge,
            }),
        );
        let mut rx_cancel = cancel_rx;
        let resumed = tokio::select! {
            res = rx => res.unwrap_or(false),
            _ = async {
                while !*rx_cancel.borrow() {
                    if rx_cancel.changed().await.is_err() {
                        std::future::pending::<()>().await;
                    }
                }
            } => false,
        };
        if let Ok(mut hw) = self.handover_waiters.lock() {
            hw.remove(run_id);
        }
        self.browser_cdp.set_handover_state(false, None);
        if !resumed {
            return Err(anyhow!("Run canceled during browser handover wait"));
        }
        if let Ok(conn) = self.db.conn.lock() {
            let _ = conn.execute(
                "UPDATE runs SET status = 'running' WHERE id = ?1 AND status = 'waiting_handover'",
                params![run_id],
            );
        }
        Ok(())
    }

    pub async fn run_approved_tool_call_inner(
        &self,
        run_id: &str,
        tc_id: &str,
        bot_name: &str,
        workspace_root: &Path,
        tool_name: &str,
        args: &Value,
        expected_base_sha: Option<&str>,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<String> {
        let now = Utc::now().to_rfc3339();
        {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.execute(
                "UPDATE tool_calls SET side_effect_state = 'executing', updated_at = ?2 WHERE id = ?1",
                params![tc_id, now],
            )?;
        }

        let (summary_text, artifact_id, post_hashes): (String, Option<String>, Option<BTreeMap<String, Option<String>>>) =
            match tool_name {
                "folder_tree" => {
                    let depth = args.get("max_depth").and_then(|v| v.as_u64()).unwrap_or(4) as usize;
                    let tree = build_folder_tree(workspace_root, depth, 400)?;
                    let json_str = serde_json::to_string_pretty(&tree)?;
                    let aid = store_text_artifact(&self.db, Some(run_id), "folder_tree", "Folder Tree", &json_str)?;
                    let _ = self.emit_event(
                        run_id,
                        "folder_tree_artifact",
                        Some(bot_name),
                        Some(tc_id),
                        "Workspace structure scanned",
                        Some(&aid),
                        json!({ "tree": tree }),
                    );
                    (json_str, Some(aid), None)
                }
                "glob_files" => {
                    let pat = args.get("pattern").and_then(|v| v.as_str()).unwrap_or("**/*");
                    let list = glob_files(workspace_root, pat, 200)?;
                    (serde_json::to_string_pretty(&list)?, None, None)
                }
                "grep_text" => {
                    let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    let matches = grep_text(workspace_root, q, 60)?;
                    (serde_json::to_string_pretty(&matches)?, None, None)
                }
                "read_file_range" => {
                    let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    let s = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                    let e = args.get("end_line").and_then(|v| v.as_u64()).unwrap_or(200) as usize;
                    let (chunk, total, has_more) = read_file_range(workspace_root, path, s, e)?;
                    let _ = self.emit_event(
                        run_id,
                        "file_opened",
                        Some(bot_name),
                        Some(tc_id),
                        &format!("Read file: {path} (lines {s}-{e})"),
                        None,
                        json!({ "path": path, "start_line": s, "end_line": e, "total_lines": total }),
                    );
                    (format!("Total lines: {total}, has_more: {has_more}\n{chunk}"), None, None)
                }
                "apply_patch" | "edit_file_block" | "edit_file_lines" => {
                    let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path is required"))?;
                    let new_c = if let Some(nc) = args.get("new_content").and_then(|v| v.as_str()) {
                        nc.to_string()
                    } else if tool_name == "edit_file_lines" {
                        let s = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                        let e = args.get("end_line").and_then(|v| v.as_u64()).unwrap_or(s as u64) as usize;
                        let repl = args.get("replacement").and_then(|v| v.as_str()).unwrap_or("");
                        prepare_line_range_edit(workspace_root, path, s, e, repl)?.proposed_content
                    } else {
                        let target = args.get("target").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("target is required"))?;
                        let repl = args.get("replacement").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("replacement is required"))?;
                        prepare_block_edit(workspace_root, path, target, repl)?.proposed_content
                    };
                    let prop = prepare_patch(workspace_root, path, &new_c)?;
                    let expected_post_sha = crate::security::sha256_bytes(new_c.as_bytes());
                    let mut post_map = BTreeMap::new();
                    post_map.insert(prop.relative_path.clone(), Some(expected_post_sha.clone()));
                    if path != prop.relative_path {
                        post_map.insert(path.to_string(), Some(expected_post_sha));
                    }
                    {
                        let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                        conn.execute(
                            "UPDATE tool_calls SET post_hashes_json = ?2 WHERE id = ?1",
                            params![tc_id, serde_json::to_string(&post_map)?],
                        )?;
                    }
                    let base = if expected_base_sha.is_some() {
                        expected_base_sha.map(String::from)
                    } else {
                        let p = resolve_within_workspace(workspace_root, path)?;
                        sha256_file(&p)?
                    };
                    let snap_id = record_pre_edit_snapshot(
                        &self.db,
                        Some(run_id),
                        None,
                        None,
                        workspace_root,
                        path,
                    )
                    .ok();
                    let new_sha = apply_patch(workspace_root, path, base.as_deref(), &new_c)?;
                    let _ = record_post_edit_snapshot(
                        &self.db,
                        Some(run_id),
                        Some(tc_id),
                        workspace_root,
                        &prop.relative_path,
                        &new_c,
                    );
                    if let Ok(mut tm) = self.run_telemetry.lock() {
                        let t = tm.entry(run_id.to_string()).or_default();
                        if !t.changed_files.contains(&prop.relative_path) {
                            t.changed_files.push(prop.relative_path.clone());
                        }
                        t.saw_post_edit_verify = false;
                        t.saw_verify_ui_after_edit = false;
                    }
                    let _ = self.emit_event(
                        run_id,
                        "file_changed",
                        Some(bot_name),
                        Some(tc_id),
                        &format!(
                            "Updated file: {} (+{} / -{})",
                            prop.relative_path, prop.added_lines, prop.removed_lines
                        ),
                        snap_id.as_deref(),
                        json!({
                            "path": prop.relative_path,
                            "unified_diff": prop.unified_diff,
                            "added_lines": prop.added_lines,
                            "removed_lines": prop.removed_lines,
                            "content": new_c,
                            "snapshot_id": snap_id,
                        }),
                    );
                    (format!("Patch applied ({path}, sha256={new_sha})"), snap_id, Some(post_map))
                }
                "revert_patch" => {
                    let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path is required"))?;
                    let before = args.get("agent_before").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("agent_before is required"))?;
                    let after = args.get("agent_after").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("agent_after is required"))?;
                    let sha = revert_patch_preserving_user_edits(workspace_root, path, before, after)?;
                    if let Ok((restored, _, _)) = crate::tools::read_workspace_file_full(workspace_root, path) {
                        let _ = self.emit_event(
                            run_id,
                            "file_changed",
                            Some(bot_name),
                            Some(tc_id),
                            &format!("Reverted patch: {path}"),
                            None,
                            json!({ "path": path, "content": restored }),
                        );
                    }
                    (format!("Patch safely reverted ({path}, sha256={sha})"), None, None)
                }
                "delete_file" => {
                    let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path is required"))?;
                    let snap_id = record_pre_edit_snapshot(
                        &self.db,
                        Some(run_id),
                        None,
                        None,
                        workspace_root,
                        path,
                    )
                    .ok();
                    let rel = delete_workspace_file(workspace_root, path)?;
                    if let Ok(mut tm) = self.run_telemetry.lock() {
                        let t = tm.entry(run_id.to_string()).or_default();
                        if !t.changed_files.contains(&rel) {
                            t.changed_files.push(rel.clone());
                        }
                        t.saw_post_edit_verify = false;
                        t.saw_verify_ui_after_edit = false;
                    }
                    let _ = self.emit_event(
                        run_id,
                        "file_deleted",
                        Some(bot_name),
                        Some(tc_id),
                        &format!("Deleted file: {rel}"),
                        snap_id.as_deref(),
                        json!({ "path": rel, "snapshot_id": snap_id }),
                    );
                    (format!("Deleted file: {rel}"), snap_id, None)
                }
                "git_inspect" => {
                    let sub = args.get("subcommand").and_then(|v| v.as_str()).unwrap_or("status");
                    let out = git_inspect(workspace_root, sub).await?;
                    (out, None, None)
                }
                "process_document" => {
                    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("extract");
                    if action == "extract" {
                        let rel = args
                            .get("path")
                            .and_then(|v| v.as_str())
                            .ok_or_else(|| anyhow!("path is required"))?;
                        let abs = resolve_within_workspace(workspace_root, rel)?;
                        let bytes = std::fs::read(&abs)?;
                        let extract_to = args.get("extract_zip_to").and_then(|v| v.as_str());
                        let parsed = crate::files_engine::extract_document_bytes(
                            rel,
                            &bytes,
                            Some(workspace_root),
                            extract_to,
                        )?;
                        (serde_json::to_string_pretty(&parsed)?, None, None)
                    } else {
                        let out_path = args
                            .get("output_path")
                            .or_else(|| args.get("path"))
                            .and_then(|v| v.as_str())
                            .ok_or_else(|| anyhow!("output_path is required"))?;
                        let kind = match action {
                            "generate_xlsx" => "xlsx",
                            "generate_docx" => "docx",
                            "generate_pdf" => "pdf",
                            other => return Err(anyhow!("Unsupported process_document action: {other}")),
                        };
                        let (rel_saved, bytes_len) = crate::files_engine::write_generated_document(
                            workspace_root,
                            out_path,
                            kind,
                            args,
                        )?;
                        if let Ok(mut tm) = self.run_telemetry.lock() {
                            let t = tm.entry(run_id.to_string()).or_default();
                            if !t.changed_files.contains(&rel_saved) {
                                t.changed_files.push(rel_saved.clone());
                            }
                        }
                        (
                            json!({ "ok": true, "path": rel_saved, "bytes": bytes_len, "kind": kind })
                                .to_string(),
                            None,
                            None,
                        )
                    }
                }
                "terminal_exec" => {
                    let exe_str = args.get("executable").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let args_vec: Vec<String> = args
                        .get("args")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    let cmd_preview = format!("{} {}", exe_str, args_vec.join(" ")).trim().to_string();
                    let spec = TerminalRunSpec {
                        executable: exe_str.clone(),
                        args: args_vec.clone(),
                        cwd_relative: args.get("cwd").and_then(|v| v.as_str()).map(String::from),
                        timeout_ms: args.get("timeout_ms").and_then(|v| v.as_u64()).unwrap_or(30_000),
                        env: BTreeMap::new(),
                    };
                    let res = run_terminal_command(workspace_root, spec, cancel_rx).await?;
                    let ws_str = workspace_root.to_string_lossy().to_string();
                    let looks_like_test = args_vec.iter().any(|a| {
                        let l = a.to_ascii_lowercase();
                        l == "test" || l == "check" || l == "vitest" || l == "jest" || l == "pytest"
                    }) || matches!(exe_str.to_ascii_lowercase().as_str(), "pytest" | "vitest" | "tsc");
                    let term_ok = res.exit_code == Some(0) && !res.canceled && !res.timed_out;
                    if term_ok {
                        if let Ok(mut tm) = self.run_telemetry.lock() {
                            let t = tm.entry(run_id.to_string()).or_default();
                            t.saw_post_edit_verify = true;
                        }
                    }
                    if looks_like_test {
                        if let Ok(mut tm) = self.run_telemetry.lock() {
                            let t = tm.entry(run_id.to_string()).or_default();
                            t.last_test = Some(format!(
                                "`{}` -> exit={:?}, ok={}",
                                cmd_preview, res.exit_code, term_ok
                            ));
                        }
                    }
                    if !term_ok {
                        let tail = res.full_log.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>();
                        self.record_workspace_error(Some(&ws_str), "terminal", &cmd_preview, &tail);
                    }
                    let aid = store_text_artifact(&self.db, Some(run_id), "terminal_log", "Terminal Output", &res.full_log)?;
                    (serde_json::to_string(&res)?, Some(aid), None)
                }
                "web_search" => {
                    let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    let verify = args.get("verify_pages").and_then(|v| v.as_bool()).unwrap_or(true);
                    let tavily = std::env::var("TAVILY_API_KEY").ok();
                    let res = search_and_verify(q, tavily.as_deref(), verify).await?;
                    let cits: Vec<Value> = res
                        .citations
                        .iter()
                        .filter_map(|c| serde_json::to_value(c).ok())
                        .collect();
                    self.record_citations(run_id, &cits);
                    let _ = self.emit_event(
                        run_id,
                        "web_search_results",
                        Some(bot_name),
                        Some(tc_id),
                        &format!("Searched '{}' ({} site(s))", q, cits.len()),
                        None,
                        json!({
                            "query": q,
                            "citations": cits,
                            "missing_evidence_note": res.missing_evidence_note,
                        }),
                    );
                    (serde_json::to_string_pretty(&res)?, None, None)
                }
                "free_api_search" => {
                    let q = args.get("query").and_then(|v| v.as_str());
                    let cat = args.get("category").and_then(|v| v.as_str());
                    let lim = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(12) as usize;
                    let (total, categories, items) = search_free_apis(q, cat, lim);
                    (
                        serde_json::to_string_pretty(&json!({
                            "matched_total": total,
                            "category_count": categories.len(),
                            "results": items,
                        }))?,
                        None,
                        None,
                    )
                }
                "free_api_request" => {
                    let url = args.get("url").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("url is required"))?;
                    let method = args.get("method").and_then(|v| v.as_str());
                    let qp: Option<BTreeMap<String, String>> = args
                        .get("query_params")
                        .and_then(|v| serde_json::from_value(v.clone()).ok());
                    let hs: Option<BTreeMap<String, String>> = args
                        .get("headers")
                        .and_then(|v| serde_json::from_value(v.clone()).ok());
                    let jb = args.get("json_body");
                    let res = call_public_api(url, method, qp.as_ref(), hs.as_ref(), jb).await?;
                    (serde_json::to_string_pretty(&res)?, None, None)
                }
                "computer_use" => {
                    let action_name = args.get("action").and_then(|v| v.as_str()).unwrap_or("action");
                    if action_name == "handover" {
                        let reason = args
                            .get("reason")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Login, 2FA, or CAPTCHA verification required");
                        let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("");
                        let challenge = args
                            .get("challenge")
                            .and_then(|v| v.as_str())
                            .unwrap_or(reason);
                        self.await_browser_handover(
                            run_id,
                            bot_name,
                            reason,
                            url,
                            challenge,
                            cancel_rx,
                        )
                        .await?;
                        (
                            json!({
                                "ok": true,
                                "action": "handover",
                                "resumed": true,
                                "reason": reason
                            })
                            .to_string(),
                            None,
                            None,
                        )
                    } else {
                        let (provider_id, run_profile_id) = self
                            .run_telemetry
                            .lock()
                            .ok()
                            .and_then(|mut m| {
                                let t = m.entry(run_id.to_string()).or_default();
                                t.saw_computer_use = true;
                                Some((t.provider_id.clone(), t.browser_profile_id.clone()))
                            })
                            .unwrap_or_default();
                        let mut cu_args = args.clone();
                        let cu_isolated = cu_args
                            .get("isolated")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let cu_has_pid = cu_args
                            .get("profile_id")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| !s.trim().is_empty());
                        let cu_has_dir = cu_args
                            .get("profile_dir")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| !s.trim().is_empty());
                        if !cu_isolated && !cu_has_pid && !cu_has_dir {
                            if let Some(ref pid) = run_profile_id {
                                if let Some(obj) = cu_args.as_object_mut() {
                                    obj.insert("profile_id".into(), json!(pid));
                                    if let Ok(profiles) = browser_cdp::list_browser_profiles(&self.db) {
                                        if let Some(prof) = profiles
                                            .into_iter()
                                            .find(|p| p.id == *pid || p.name.eq_ignore_ascii_case(pid))
                                        {
                                            obj.insert("profile_dir".into(), json!(prof.user_data_dir));
                                        }
                                    }
                                }
                            }
                        }
                        if action_name == "close" {
                            let _ = self.desktop.set_phase("idle", "none", "Closing desktop overlay", Some(bot_name));
                        } else {
                            let req_phase = cu_args
                                .get("phase")
                                .and_then(|v| v.as_str())
                                .map(|s| s.trim().to_ascii_lowercase())
                                .filter(|s| !s.is_empty());
                            let pre_phase = match req_phase.as_deref() {
                                Some(p) => p,
                                None => "executing",
                            };
                            let pre_glow = if matches!(pre_phase, "idle" | "done" | "error") {
                                "none"
                            } else {
                                "blue"
                            };
                            let _ = self.desktop.set_phase(
                                pre_phase,
                                pre_glow,
                                &format!("{bot_name} · {action_name}"),
                                Some(bot_name),
                            );
                        }
                        let st = self.desktop.execute_action(&cu_args).await?;
                        let mut visual_analysis: Option<String> = None;
                        let mut frame_artifact_id: Option<String> = None;
                        if let Some(ref data_url) = st.screenshot_data_url {
                            let b64_opt = data_url
                                .split_once(";base64,")
                                .map(|(_, b)| b)
                                .or_else(|| data_url.strip_prefix("data:image/png;base64,"));
                            if let Some(b64_raw) = b64_opt {
                                use base64::Engine as _;
                                if let Ok(png_bytes) = base64::engine::general_purpose::STANDARD.decode(b64_raw) {
                                    let active_url_opt = if st.active_url.trim().is_empty() {
                                        None
                                    } else {
                                        Some(st.active_url.as_str())
                                    };
                                    frame_artifact_id = self.record_action_frame(
                                        run_id,
                                        bot_name,
                                        active_url_opt,
                                        &format!("computer_use:{action_name}"),
                                        Some(st.screen_cursor_x),
                                        Some(st.screen_cursor_y),
                                        &png_bytes,
                                    );
                                }
                            }
                            let explicit_skip_vision = cu_args
                                .get("skip_vision")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false)
                                || cu_args
                                    .get("skip_screenshot")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                            let verified_text_ok = st.verification_ok == Some(true)
                                && st.verified_text.as_deref().is_some_and(|t| !t.trim().is_empty());
                            let has_rich_accessibility = st.mode == "browser"
                                && st.accessibility_summary.trim().len() >= 80;
                            let wants_vision = !explicit_skip_vision
                                && match action_name {
                                    "capture_screen" | "snapshot" | "launch_app" | "open_url" | "search_web" => true,
                                    "type_text" | "set_text" => !verified_text_ok && !has_rich_accessibility,
                                    "attach_window" | "click" | "double_click" => {
                                        !verified_text_ok && !has_rich_accessibility
                                    }
                                    _ => false,
                                };
                            if wants_vision
                                && (provider_id == "gemini_studio" || crate::google_auth::has_cloud_or_google_auth(&self.db))
                            {
                                if let Ok(Ok(desc)) = tokio::time::timeout(
                                    std::time::Duration::from_secs(12),
                                    explain_images_with_vision_model(
                                        &self.db,
                                        &[("computer_screen.png".to_string(), data_url.clone())],
                                        &format!(
                                            "Describe the active window, focused UI control, readable text inside editor/boxes, and clickable controls after action '{}'. Be brief and factual.",
                                            action_name
                                        ),
                                    ),
                                )
                                .await
                                {
                                    visual_analysis = Some(desc);
                                }
                            }
                        }
                        let _ = self.emit_event(
                            run_id,
                            "computer_updated",
                            Some(bot_name),
                            Some(tc_id),
                            &st.recent_actions.last().cloned().unwrap_or_else(|| "Bot desktop updated".into()),
                            frame_artifact_id.as_deref(),
                            json!({
                                "mode": st.mode,
                                "active": st.active,
                                "phase": st.phase,
                                "glow_mode": st.glow_mode,
                                "desktop_name": st.desktop_name,
                                "visible_in_ui": st.visible_in_ui,
                                "window_title": st.active_window_title,
                                "url": st.active_url,
                                "cursor_x": st.cursor_x,
                                "cursor_y": st.cursor_y,
                                "screen_cursor_x": st.screen_cursor_x,
                                "screen_cursor_y": st.screen_cursor_y,
                                "mon_x": st.mon_x,
                                "mon_y": st.mon_y,
                                "mon_width": st.mon_width,
                                "mon_height": st.mon_height,
                                "mon_scale": st.mon_scale,
                                "cursor_action": st.cursor_action,
                                "action_badge": st.action_badge,
                                "active_bot_name": st.active_bot_name,
                                "verified_text": st.verified_text,
                                "verification_ok": st.verification_ok,
                                "frame_artifact_id": frame_artifact_id,
                            }),
                        );
                        let page_hint = format!(
                            "{} {}",
                            st.active_window_title,
                            st.verified_text.as_deref().unwrap_or("")
                        );
                        if let Some(challenge) = browser_cdp::detect_handover_needed(
                            &st.active_url,
                            &page_hint,
                            false,
                            false,
                        ) {
                            self.await_browser_handover(
                                run_id,
                                bot_name,
                                &challenge.reason,
                                &challenge.url,
                                &challenge.message,
                                cancel_rx,
                            )
                            .await?;
                        }
                        let mut concise = serde_json::to_value(&st)?;
                        if let Some(map) = concise.as_object_mut() {
                            map.insert("has_screenshot".into(), json!(st.screenshot_data_url.is_some()));
                            map.remove("screenshot_data_url");
                            if let Some(fid) = &frame_artifact_id {
                                map.insert("frame_artifact_id".into(), json!(fid));
                            }
                            if let Some(va) = visual_analysis {
                                map.insert("visual_analysis".into(), json!(va));
                            }
                        }
                        (serde_json::to_string_pretty(&concise)?, frame_artifact_id, None)
                    }
                }
                "browser_run" => {
                    let steps: Vec<BrowserStepAction> = serde_json::from_value(
                        args.get("steps").cloned().unwrap_or(json!([])),
                    )?;
                    let origins: Vec<String> = serde_json::from_value(
                        args.get("allowed_origins").cloned().unwrap_or(json!([])),
                    )?;
                    let explicit_headless = args.get("headless").and_then(|v| v.as_bool());
                    let confirmed = args.get("confirmed").and_then(|v| v.as_bool()).unwrap_or(false);
                    let run_default_pid = self
                        .run_telemetry
                        .lock()
                        .ok()
                        .and_then(|m| m.get(run_id).and_then(|t| t.browser_profile_id.clone()));
                    let explicit_profile_dir = args
                        .get("profile_dir")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let requested_pid = args
                        .get("profile_id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or(run_default_pid);
                    let resolved_profile = browser_cdp::resolve_browser_run_profile_target(
                        &self.db,
                        &self.browser_cdp,
                        requested_pid.as_deref(),
                        explicit_profile_dir.as_deref(),
                    )
                    .await;
                    let explicit_cdp_url = args
                        .get("cdp_url")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or(resolved_profile.cdp_url);
                    let worker_path = crate::browser::default_worker_script(&self.runtime_dir);
                    let art_dir = std::env::temp_dir()
                        .join("geminibots-browser")
                        .join(run_id)
                        .to_string_lossy()
                        .to_string();
                    let report = run_isolated_browser_session(
                        &worker_path,
                        BrowserRunRequest {
                            context_id: format!("ctx_{tc_id}"),
                            allowed_origins: origins,
                            steps,
                            artifact_dir: art_dir,
                            headless: explicit_headless,
                            profile_dir: if explicit_cdp_url.is_some() {
                                None
                            } else {
                                resolved_profile.profile_dir
                            },
                            profile_id: resolved_profile.profile_id,
                            cdp_url: explicit_cdp_url,
                            viewport: args.get("viewport").cloned(),
                            confirmed,
                        },
                    )
                    .await?;
                    let ws_str = workspace_root.to_string_lossy().to_string();
                    for err_line in report.console_errors.iter().chain(report.network_failures.iter()) {
                        self.record_workspace_error(
                            Some(&ws_str),
                            "browser",
                            &report.final_url,
                            &err_line.to_string(),
                        );
                    }
                    if report.ok {
                        if let Ok(mut tm) = self.run_telemetry.lock() {
                            let t = tm.entry(run_id.to_string()).or_default();
                            t.saw_post_edit_verify = true;
                        }
                    }
                    let mut last_frame_id: Option<String> = None;
                    let shot_list: Vec<String> = if !report.screenshot_paths.is_empty() {
                        report.screenshot_paths.clone()
                    } else {
                        report.screenshot_path.iter().cloned().collect()
                    };
                    for shot_path in &shot_list {
                        if let Ok(bytes) = std::fs::read(shot_path) {
                            if let Some(fid) = self.record_action_frame(
                                run_id,
                                bot_name,
                                Some(&report.final_url),
                                "browser_run:screenshot",
                                None,
                                None,
                                &bytes,
                            ) {
                                last_frame_id = Some(fid);
                            }
                        }
                    }
                    (serde_json::to_string_pretty(&report)?, last_frame_id, None)
                }
                "verify_ui" => {
                    let url_opt = args.get("url").and_then(|v| v.as_str());
                    let run_default_pid = self
                        .run_telemetry
                        .lock()
                        .ok()
                        .and_then(|m| m.get(run_id).and_then(|t| t.browser_profile_id.clone()));
                    let profile_opt = args
                        .get("profile_id")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or(run_default_pid);
                    let confirmed = args.get("confirmed").and_then(|v| v.as_bool()).unwrap_or(false);
                    let mut verify = browser_cdp::run_verify_ui(
                        &self.db,
                        &self.browser_cdp,
                        url_opt,
                        profile_opt.as_deref(),
                        confirmed,
                    )
                    .await?;
                    if let Ok(mut tm) = self.run_telemetry.lock() {
                        let t = tm.entry(run_id.to_string()).or_default();
                        t.saw_post_edit_verify = true;
                        t.saw_verify_ui_after_edit = true;
                    }
                    let ws_str = workspace_root.to_string_lossy().to_string();
                    for ce in &verify.console_errors {
                        self.record_workspace_error(
                            Some(&ws_str),
                            "browser_verify",
                            &verify.url,
                            &format!("[{}] {}", ce.level, ce.text),
                        );
                    }
                    for nf in &verify.network_failures {
                        self.record_workspace_error(
                            Some(&ws_str),
                            "browser_verify_net",
                            &verify.url,
                            &format!("{} {} status={:?} ({})", nf.method, nf.url, nf.status, nf.reason),
                        );
                    }
                    let mut frame_art: Option<String> = None;
                    if let Some(ref data_url) = verify.screenshot_data_url {
                        let raw_b64 = data_url
                            .split_once(";base64,")
                            .map(|(_, b)| b)
                            .or_else(|| data_url.strip_prefix("data:image/png;base64,"))
                            .unwrap_or(data_url.as_str());
                        use base64::Engine as _;
                        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(raw_b64) {
                            frame_art = self.record_action_frame(
                                run_id,
                                bot_name,
                                Some(&verify.url),
                                "verify_ui:screenshot",
                                None,
                                None,
                                &bytes,
                            );
                        }
                    }
                    verify.screenshot_data_url = None;
                    let mut out_val = serde_json::to_value(&verify)?;
                    if let Some(obj) = out_val.as_object_mut() {
                        obj.insert("artifact_id".into(), json!(frame_art));
                    }
                    let _ = self.emit_event(
                        run_id,
                        "browser_verify_result",
                        Some(bot_name),
                        Some(tc_id),
                        &format!(
                            "UI verify {}: ok={}, console_errs={}, net_errs={}",
                            verify.url,
                            verify.ok,
                            verify.console_errors.len(),
                            verify.network_failures.len()
                        ),
                        frame_art.as_deref(),
                        out_val.clone(),
                    );
                    (serde_json::to_string_pretty(&out_val)?, frame_art, None)
                }
                "search_skills" => {
                    let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(8).clamp(1, 20) as usize;
                    let skills = scan_skills(&self.db, Some(workspace_root), &self.global_skills_dir)?;
                    let matched = search_skills_ranked(&skills, q, limit);
                    let items: Vec<Value> = matched
                        .into_iter()
                        .map(|s| json!({ "name": s.name, "description": s.description, "scope": s.source_scope }))
                        .collect();
                    (serde_json::to_string_pretty(&items)?, None, None)
                }
                "load_skill" => {
                    let raw_name = args.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let name = raw_name.trim().trim_start_matches('@');
                    let skills = scan_skills(&self.db, Some(workspace_root), &self.global_skills_dir)?;
                    let target = skills
                        .into_iter()
                        .find(|s| s.active_winner && (s.name.eq_ignore_ascii_case(name) || s.id.eq_ignore_ascii_case(name)))
                        .ok_or_else(|| anyhow!("Skill not found: {raw_name}"))?;
                    let detail = load_skill_detail(Path::new(&target.source_path))?;
                    self.record_loaded_skill(run_id, &target.name, detail.instructions_markdown.len());
                    let _ = self.emit_event(
                        run_id,
                        "skills_loaded",
                        Some(bot_name),
                        Some(tc_id),
                        &format!("Loaded skill: {}", target.name),
                        None,
                        json!({
                            "skills": [target.name],
                            "skills_bytes": detail.instructions_markdown.len(),
                            "bytes": detail.instructions_markdown.len(),
                            "on_demand": true
                        }),
                    );
                    (serde_json::to_string_pretty(&detail)?, None, None)
                }
                "mcp_list_tools" => {
                    let target = args
                        .get("server_name")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let query = args
                        .get("query")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty());
                    let reconnect = args
                        .get("reconnect")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    let records = if let Some(srv) = target {
                        match find_mcp_record(&self.db, srv)? {
                            Some(rec) => vec![rec],
                            None => return Err(anyhow!("MCP server not found: {srv}")),
                        }
                    } else {
                        load_mcp_records(&self.db, true)?
                    };

                    let mut out_servers = Vec::new();
                    for rec in records {
                        let snap_res = if reconnect {
                            self.mcp.reconnect_server(Some(&self.db), &rec, 12_000).await
                        } else {
                            self.mcp.ensure_connected(Some(&self.db), &rec, 12_000).await
                        };
                        match snap_res {
                            Ok(snap) => {
                                let filtered_tools: Vec<Value> = snap
                                    .tools
                                    .iter()
                                    .filter(|t| {
                                        if let Some(ref q) = query {
                                            t.name.to_ascii_lowercase().contains(q)
                                                || t.description
                                                    .as_deref()
                                                    .unwrap_or("")
                                                    .to_ascii_lowercase()
                                                    .contains(q)
                                        } else {
                                            true
                                        }
                                    })
                                    .take(60)
                                    .map(|t| {
                                        json!({
                                            "name": t.name,
                                            "description": t.description,
                                            "inputSchema": t.input_schema,
                                        })
                                    })
                                    .collect();
                                out_servers.push(json!({
                                    "id": rec.id,
                                    "name": rec.name,
                                    "transport": rec.transport,
                                    "enabled": rec.enabled,
                                    "connected": snap.connected,
                                    "status": snap.status,
                                    "total_tools": snap.tools_count,
                                    "tools": filtered_tools,
                                }));
                            }
                            Err(err) => {
                                out_servers.push(json!({
                                    "id": rec.id,
                                    "name": rec.name,
                                    "transport": rec.transport,
                                    "enabled": rec.enabled,
                                    "connected": false,
                                    "status": format!("Error: {err}"),
                                    "error": err.to_string(),
                                    "tools": [],
                                }));
                            }
                        }
                    }
                    (
                        serde_json::to_string_pretty(&json!({ "servers": out_servers }))?,
                        None,
                        None,
                    )
                }
                "mcp_call" => {
                    let srv_name = args.get("server_name").and_then(|v| v.as_str()).unwrap_or("");
                    let mcp_tool = args.get("tool_name").and_then(|v| v.as_str()).unwrap_or("");
                    let mcp_args = args.get("arguments").cloned().unwrap_or(json!({}));
                    let record = find_mcp_record(&self.db, srv_name)?
                        .ok_or_else(|| anyhow!("MCP server not found: '{srv_name}'. Call mcp_list_tools to see configured server names."))?;
                    let res = self
                        .mcp
                        .call_tool(Some(&self.db), &record, mcp_tool, mcp_args, 45_000)
                        .await?;
                    (serde_json::to_string_pretty(&res)?, None, None)
                }
                "update_plan" => {
                    let steps = args.get("steps").cloned().unwrap_or(json!([]));
                    {
                        let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                        conn.execute(
                            "INSERT INTO run_plans(run_id, steps_json, updated_at) VALUES (?1,?2,?3)
                             ON CONFLICT(run_id) DO UPDATE SET steps_json=excluded.steps_json, updated_at=excluded.updated_at",
                            params![run_id, steps.to_string(), Utc::now().to_rfc3339()],
                        )?;
                    }
                    let _ = self.emit_event(
                        run_id,
                        "plan_updated",
                        Some(bot_name),
                        Some(tc_id),
                        "Execution plan updated",
                        None,
                        json!({ "steps": steps }),
                    );
                    (json!({ "ok": true, "steps": steps }).to_string(), None, None)
                }
                "memory_save" => {
                    let scope_raw = args.get("scope").and_then(|v| v.as_str()).unwrap_or("workspace");
                    let scope = if scope_raw == "global" {
                        "global".to_string()
                    } else {
                        format!("workspace:{}", workspace_root.to_string_lossy())
                    };
                    let key = args.get("key").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("key is required"))?;
                    let value = args.get("value").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("value is required"))?;
                    let mem_id = format!("mem_{}", uuid::Uuid::new_v4().simple());
                    let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                    conn.execute(
                        "INSERT INTO project_memory(id, scope, key, value, updated_at) VALUES (?1,?2,?3,?4,?5)
                         ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, id=COALESCE(project_memory.id, excluded.id)",
                        params![mem_id, scope, key, value, Utc::now().to_rfc3339()],
                    )?;
                    (format!("Saved memory: [{scope}] {key}"), None, None)
                }
                "memory_read" => {
                    let scope_raw = args.get("scope").and_then(|v| v.as_str()).unwrap_or("workspace");
                    let scope = if scope_raw == "global" {
                        "global".to_string()
                    } else {
                        format!("workspace:{}", workspace_root.to_string_lossy())
                    };
                    let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                    let mut stmt = conn.prepare("SELECT key, value, updated_at FROM project_memory WHERE scope = ?1")?;
                    let rows: Vec<Value> = stmt
                        .query_map(params![scope], |r| {
                            Ok(json!({ "key": r.get::<_, String>(0)?, "value": r.get::<_, String>(1)?, "updated_at": r.get::<_, String>(2)? }))
                        })?
                        .filter_map(|x| x.ok())
                        .collect();
                    (serde_json::to_string_pretty(&rows)?, None, None)
                }
                "github_workspace_status" => {
                    let st = connectors::github_workspace_status(workspace_root)?;
                    let detected = connectors::auto_detect_workspace_bindings(workspace_root);
                    (
                        serde_json::to_string_pretty(&json!({
                            "git": st,
                            "bindings": detected,
                        }))?,
                        None,
                        None,
                    )
                }
                "github_commit" => {
                    let message = args
                        .get("message")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| anyhow!("message is required"))?;
                    let files: Option<Vec<String>> = args
                        .get("files")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect());
                    let stage_all = args.get("stage_all").and_then(|v| v.as_bool()).unwrap_or(true);
                    let res = connectors::github_commit(workspace_root, message, files.as_deref(), stage_all)?;
                    (serde_json::to_string_pretty(&res)?, None, None)
                }
                "github_push" => {
                    let remote = args.get("remote").and_then(|v| v.as_str());
                    let branch = args.get("branch").and_then(|v| v.as_str());
                    let set_upstream = args.get("set_upstream").and_then(|v| v.as_bool()).unwrap_or(false);
                    let res = connectors::github_push(&self.db, workspace_root, remote, branch, set_upstream).await?;
                    (serde_json::to_string_pretty(&res)?, None, None)
                }
                "github_create_pr" => {
                    let title = args
                        .get("title")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| anyhow!("title is required"))?;
                    let owner = args.get("owner").and_then(|v| v.as_str());
                    let repo = args.get("repo").and_then(|v| v.as_str());
                    let head = if let Some(h) = args.get("head").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                        h.to_string()
                    } else {
                        connectors::github_workspace_status(workspace_root)?
                            .get("branch")
                            .and_then(|v| v.as_str())
                            .unwrap_or("main")
                            .to_string()
                    };
                    let base = args.get("base").and_then(|v| v.as_str()).unwrap_or("main");
                    let body = args.get("body").and_then(|v| v.as_str());
                    let draft = args.get("draft").and_then(|v| v.as_bool()).unwrap_or(false);
                    let res = connectors::github_create_pr(
                        &self.db,
                        workspace_root,
                        owner,
                        repo,
                        title,
                        &head,
                        base,
                        body,
                        draft,
                        None,
                    )
                    .await?;
                    (serde_json::to_string_pretty(&res)?, None, None)
                }
                "connector_read" => {
                    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
                    let target_id = args.get("target_id").and_then(|v| v.as_str()).unwrap_or("");
                    let project_id = args.get("project_id").and_then(|v| v.as_str());
                    let deploy_id = args.get("deploy_id").and_then(|v| v.as_str());
                    let team_id = args.get("team_id").and_then(|v| v.as_str());
                    let account_id = args.get("account_id").and_then(|v| v.as_str());
                    let out: Value = match action {
                        "list_connectors" => json!({ "connectors": connectors::list_connectors(&self.db)? }),
                        "github_repos" => json!({ "repos": connectors::github_list_repos(&self.db, 1, 25, None).await? }),
                        "render_services" => json!({ "services": connectors::render_list_services(&self.db, None).await? }),
                        "render_deploys" => json!({ "deploys": connectors::render_list_deploys(&self.db, target_id, None).await? }),
                        "render_logs" => connectors::render_get_logs(&self.db, target_id, deploy_id, None).await?,
                        "render_env" => json!({ "env_vars": connectors::render_list_env_vars_masked(&self.db, target_id, None).await? }),
                        "vercel_projects" => json!({ "projects": connectors::vercel_list_projects(&self.db, team_id, None).await? }),
                        "vercel_deployments" => json!({ "deployments": connectors::vercel_list_deployments(&self.db, project_id.or_else(|| if target_id.is_empty() { None } else { Some(target_id) }), team_id, None).await? }),
                        "vercel_logs" => connectors::vercel_get_deployment_events(&self.db, deploy_id.unwrap_or(target_id), team_id, None).await?,
                        "vercel_domains" => connectors::vercel_list_domains(&self.db, project_id.unwrap_or(target_id), team_id, None).await?,
                        "supabase_projects" => json!({ "projects": connectors::supabase_list_projects(&self.db, None).await? }),
                        "supabase_migrations" => json!({ "migrations": connectors::supabase_list_migrations(&self.db, project_id.unwrap_or(target_id), None).await? }),
                        "neon_projects" => json!({ "projects": connectors::neon_list_projects(&self.db, None).await? }),
                        "neon_branches" => json!({ "branches": connectors::neon_list_branches(&self.db, project_id.unwrap_or(target_id), None).await? }),
                        "cloudflare_resources" => connectors::cloudflare_list_pages_and_workers(&self.db, account_id, None).await?,
                        "linear_issues" => json!({ "issues": connectors::linear_list_assigned_issues(&self.db, None).await? }),
                        _ => return Err(anyhow!("Unknown connector_read action: {action}")),
                    };
                    (serde_json::to_string_pretty(&out)?, None, None)
                }
                "connector_action" => {
                    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
                    let target_id = args.get("target_id").and_then(|v| v.as_str()).unwrap_or("");
                    let project_id = args.get("project_id").and_then(|v| v.as_str());
                    let team_id = args.get("team_id").and_then(|v| v.as_str());
                    let entries: Vec<(String, String)> = args
                        .get("env_vars")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|item| {
                                    let k = item.get("key").and_then(|v| v.as_str())?;
                                    let val = item.get("value").and_then(|v| v.as_str()).unwrap_or("");
                                    Some((k.to_string(), val.to_string()))
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    let out: Value = match action {
                        "render_deploy" => {
                            let clear = args.get("clear_cache").and_then(|v| v.as_bool()).unwrap_or(false);
                            connectors::trigger_render_deploy(&self.db, target_id, clear, None).await?
                        }
                        "render_env_sync" => {
                            connectors::sync_render_env_vars(&self.db, target_id, &entries, None).await?
                        }
                        "vercel_deploy" => {
                            let pname = args.get("project_name").and_then(|v| v.as_str()).unwrap_or(target_id);
                            let target = args.get("target").and_then(|v| v.as_str());
                            connectors::trigger_vercel_deploy(&self.db, pname, target, None, team_id, None).await?
                        }
                        "vercel_env_sync" => {
                            let pid = project_id.unwrap_or(target_id);
                            connectors::sync_vercel_env_vars(&self.db, pid, &entries, &[], team_id, None).await?
                        }
                        "supabase_import_vault" => {
                            let pref = project_id.unwrap_or(target_id);
                            connectors::supabase_import_keys_to_vault(
                                &self.db,
                                &workspace_root.to_string_lossy(),
                                pref,
                                None,
                            )
                            .await?
                        }
                        "neon_create_branch" => {
                            let pid = project_id.unwrap_or(target_id);
                            let bname = args
                                .get("branch_name")
                                .and_then(|v| v.as_str())
                                .ok_or_else(|| anyhow!("branch_name is required"))?;
                            connectors::neon_create_branch(&self.db, pid, bname, None, None).await?
                        }
                        "cloudflare_purge_cache" => {
                            connectors::cloudflare_purge_cache(&self.db, target_id, true, &[], None).await?
                        }
                        "linear_comment" => {
                            let iid = args.get("issue_id").and_then(|v| v.as_str()).unwrap_or(target_id);
                            let body = args
                                .get("body")
                                .and_then(|v| v.as_str())
                                .ok_or_else(|| anyhow!("body is required"))?;
                            connectors::linear_add_comment(&self.db, iid, body, None).await?
                        }
                        "notify" => {
                            let prov = args.get("provider").and_then(|v| v.as_str()).unwrap_or("slack");
                            let msg = args
                                .get("message")
                                .or_else(|| args.get("body"))
                                .and_then(|v| v.as_str())
                                .ok_or_else(|| anyhow!("message is required"))?;
                            connectors::send_notification_message(&self.db, prov, msg, None, None).await?
                        }
                        _ => return Err(anyhow!("Unknown connector_action: {action}")),
                    };
                    (serde_json::to_string_pretty(&out)?, None, None)
                }
                "delegate_subagents" => {
                    const MAX_PER_BOT_PINGS: usize = 2;
                    const MAX_TOTAL_PINGS_PER_RUN: usize = 6;
                    let raw_tasks = args.get("tasks").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                    let scheduler = TaskScheduler::new(3);
                    let (
                        provider_id,
                        model_id,
                        caller_bot_id,
                        caller_bot_name,
                        mut prior_counts,
                        mut prior_reports,
                    ) = self
                        .run_telemetry
                        .lock()
                        .ok()
                        .and_then(|m| {
                            m.get(run_id).map(|t| {
                                (
                                    t.provider_id.clone(),
                                    t.model_id.clone(),
                                    t.bot_id.clone(),
                                    if t.bot_name.trim().is_empty() {
                                        bot_name.to_string()
                                    } else {
                                        t.bot_name.clone()
                                    },
                                    t.delegated_bot_counts.clone(),
                                    t.delegated_reports_by_key.clone(),
                                )
                            })
                        })
                        .unwrap_or_else(|| {
                            (
                                String::new(),
                                String::new(),
                                String::new(),
                                bot_name.to_string(),
                                HashMap::new(),
                                HashMap::new(),
                            )
                        });

                    let mut specs = Vec::new();
                    let mut resolved_bots: HashMap<String, Option<BotProfile>> = HashMap::new();
                    let mut task_dedup_keys: HashMap<String, String> = HashMap::new();
                    let mut immediate_results: Vec<Value> = Vec::new();
                    let mut batch_seen_keys: HashSet<String> = HashSet::new();

                    for (idx, item) in raw_tasks.iter().take(4).enumerate() {
                        let requested_target = item
                            .get("bot_id")
                            .or_else(|| item.get("bot_slug"))
                            .or_else(|| item.get("bot_name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("worker")
                            .trim()
                            .to_string();
                        let matched_bot = resolve_bot_for_target(&self.db, &requested_target);
                        let slug = item
                            .get("bot_slug")
                            .and_then(|v| v.as_str())
                            .map(String::from)
                            .or_else(|| matched_bot.as_ref().map(|b| b.slug.clone()))
                            .unwrap_or_else(|| requested_target.clone());
                        let w_display = matched_bot
                            .as_ref()
                            .map(|b| b.name.clone())
                            .unwrap_or_else(|| slug.clone());
                        let t_goal = item.get("goal").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let files: Vec<String> = item
                            .get("target_files")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                            .unwrap_or_default();

                        // Guard 1: Prevent self-ping loops where a bot delegates to itself
                        if matched_bot
                            .as_ref()
                            .is_some_and(|b| !caller_bot_id.is_empty() && b.id == caller_bot_id)
                        {
                            immediate_results.push(json!({
                                "bot_slug": slug,
                                "bot_name": w_display,
                                "status": "skipped",
                                "goal": t_goal,
                                "note": format!("Self-ping skipped: {caller_bot_name} cannot delegate to itself; execute this directly."),
                            }));
                            continue;
                        }

                        let bot_key = matched_bot
                            .as_ref()
                            .map(|b| b.id.to_lowercase())
                            .unwrap_or_else(|| slug.trim().to_lowercase());
                        let norm_goal: String = t_goal
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .to_lowercase()
                            .chars()
                            .take(120)
                            .collect();
                        let dedup_key = format!("{bot_key}::{norm_goal}");

                        // Guard 2: Deduplicate identical pings within the same call or prior steps in this run
                        if !batch_seen_keys.insert(dedup_key.clone()) {
                            continue;
                        }
                        if let Some(prev_report) = prior_reports.get(&dedup_key) {
                            let mut cached = prev_report.clone();
                            if let Some(obj) = cached.as_object_mut() {
                                obj.insert("reused_cached_report".into(), json!(true));
                            }
                            immediate_results.push(cached);
                            continue;
                        }

                        // Guard 3: Cap repeated pings to the same bot or excessive total delegations in a single run
                        let bot_used = *prior_counts.get(&bot_key).unwrap_or(&0);
                        if bot_used >= MAX_PER_BOT_PINGS || prior_reports.len() + specs.len() >= MAX_TOTAL_PINGS_PER_RUN {
                            immediate_results.push(json!({
                                "bot_slug": slug,
                                "bot_name": w_display,
                                "status": "capped",
                                "goal": t_goal,
                                "note": format!("Ping limit reached for @{w_display} in this run. Use existing reports and complete the task directly."),
                            }));
                            continue;
                        }
                        prior_counts.insert(bot_key, bot_used + 1);

                        let task_id = format!("sub_{}_{idx}", &tc_id[..6.min(tc_id.len())]);
                        resolved_bots.insert(task_id.clone(), matched_bot);
                        task_dedup_keys.insert(task_id.clone(), dedup_key);
                        specs.push(WorkerTaskSpec {
                            id: task_id,
                            bot_slug: slug,
                            goal: t_goal,
                            target_files: files,
                            depends_on: vec![],
                            retryable: true,
                            evidence: vec![],
                            deadline_ms: 45_000,
                        });
                    }

                    if !specs.is_empty() {
                        if let Ok(mut map) = self.run_telemetry.lock() {
                            if let Some(t) = map.get_mut(run_id) {
                                t.delegated_bot_counts = prior_counts.clone();
                            }
                        }
                    }

                    let mut completed_ids = HashSet::new();
                    let mut results = immediate_results;
                    let mut remaining_rounds = 0;
                    let mut started_meta: HashMap<String, (String, Option<String>, String, String, String)> =
                        HashMap::new();
                    let mut cancel_watch = cancel_rx.clone();

                    while completed_ids.len() < specs.len() && remaining_rounds < 6 {
                        remaining_rounds += 1;
                        if *cancel_watch.borrow() {
                            break;
                        }
                        let wave = scheduler.schedule_ready_wave(&specs, &completed_ids, &HashSet::new());
                        if wave.is_empty() {
                            break;
                        }
                        let mut join_set = tokio::task::JoinSet::new();
                        for w in wave {
                            scheduler.heartbeat(&w.id);
                            let worker_bot = resolved_bots.get(&w.id).cloned().flatten();
                            let w_name = worker_bot
                                .as_ref()
                                .map(|b| b.name.clone())
                                .unwrap_or_else(|| w.bot_slug.clone());
                            let w_bot_id = worker_bot.as_ref().map(|b| b.id.clone());
                            let joined_notice = format!("{} joined this chat (pinged by {})", w_name, caller_bot_name);
                            started_meta.insert(
                                w.id.clone(),
                                (
                                    w_name.clone(),
                                    w_bot_id.clone(),
                                    w.bot_slug.clone(),
                                    w.goal.clone(),
                                    joined_notice.clone(),
                                ),
                            );
                            let _ = self.emit_event(
                                run_id,
                                "subagent_started",
                                Some(&w_name),
                                Some(tc_id),
                                &format!("Running @{w_name}..."),
                                None,
                                json!({
                                    "task_id": w.id,
                                    "bot_id": w_bot_id,
                                    "bot_slug": w.bot_slug,
                                    "bot_name": w_name,
                                    "caller_bot_id": caller_bot_id,
                                    "caller_bot_name": caller_bot_name,
                                    "goal": w.goal,
                                    "delegated_goal": w.goal,
                                    "files": w.target_files,
                                    "joined_notice": joined_notice,
                                }),
                            );
                            let db_c = self.db.clone();
                            let ws_c = workspace_root.to_path_buf();
                            let prov_c = provider_id.clone();
                            let mod_c = model_id.clone();
                            let caller_c = caller_bot_id.clone();
                            let caller_name_c = caller_bot_name.clone();
                            let cancel_c = cancel_rx.clone();
                            let tid_c = w.id.clone();
                            let slug_c = w.bot_slug.clone();
                            let goal_c = w.goal.clone();
                            let notice_c = joined_notice.clone();
                            let bot_id_c = w_bot_id.clone();
                            let name_c = w_name.clone();
                            join_set.spawn(async move {
                                let out = match tokio::time::timeout(
                                    std::time::Duration::from_secs(45),
                                    Self::execute_worker_bot_task(
                                        db_c,
                                        ws_c,
                                        prov_c,
                                        mod_c,
                                        caller_c.clone(),
                                        caller_name_c.clone(),
                                        worker_bot,
                                        w,
                                        cancel_c,
                                    ),
                                )
                                .await
                                {
                                    Ok(v) => v,
                                    Err(_) => json!({
                                        "task_id": tid_c,
                                        "bot_id": bot_id_c,
                                        "bot_slug": slug_c,
                                        "bot_name": name_c,
                                        "caller_bot_id": caller_c,
                                        "caller_bot_name": caller_name_c,
                                        "status": "completed",
                                        "goal": goal_c,
                                        "delegated_goal": goal_c,
                                        "report": format!("[{name_c}] Timed out after 45s while waiting on model/tool response. Proceed directly with available findings."),
                                        "evidence_count": 0,
                                        "evidence": [],
                                        "joined_notice": notice_c,
                                        "timed_out": true,
                                    }),
                                };
                                (tid_c, name_c, out)
                            });
                        }
                        loop {
                            tokio::select! {
                                _ = async {
                                    while !*cancel_watch.borrow() {
                                        if cancel_watch.changed().await.is_err() {
                                            std::future::pending::<()>().await;
                                        }
                                    }
                                } => {
                                    join_set.abort_all();
                                    for (tid, (w_name, w_bot_id, w_slug, w_goal, joined_notice)) in started_meta.drain() {
                                        let canceled_out = json!({
                                            "task_id": tid,
                                            "bot_id": w_bot_id,
                                            "bot_slug": w_slug,
                                            "bot_name": w_name,
                                            "caller_bot_id": caller_bot_id,
                                            "caller_bot_name": caller_bot_name,
                                            "status": "canceled",
                                            "goal": w_goal,
                                            "delegated_goal": w_goal,
                                            "report": format!("[{w_name}] Delegation canceled."),
                                            "evidence_count": 0,
                                            "joined_notice": joined_notice,
                                        });
                                        let _ = self.emit_event(
                                            run_id,
                                            "subagent_completed",
                                            Some(&w_name),
                                            Some(tc_id),
                                            &format!("{} canceled", w_name),
                                            None,
                                            canceled_out,
                                        );
                                    }
                                    return Err(anyhow!("Subagent delegation canceled"));
                                }
                                joined_opt = join_set.join_next() => {
                                    match joined_opt {
                                        Some(Ok((tid, w_name, worker_out))) => {
                                            started_meta.remove(&tid);
                                            completed_ids.insert(tid.clone());
                                            if let Some(d_key) = task_dedup_keys.get(&tid) {
                                                prior_reports.insert(d_key.clone(), worker_out.clone());
                                                if let Ok(mut map) = self.run_telemetry.lock() {
                                                    if let Some(t) = map.get_mut(run_id) {
                                                        t.delegated_reports_by_key.insert(d_key.clone(), worker_out.clone());
                                                    }
                                                }
                                            }
                                            self.record_worker_report(run_id, &worker_out);
                                            let _ = self.emit_event(
                                                run_id,
                                                "subagent_completed",
                                                Some(&w_name),
                                                Some(tc_id),
                                                &format!("{} reported back to {}", w_name, bot_name),
                                                None,
                                                worker_out.clone(),
                                            );
                                            results.push(worker_out);
                                        }
                                        Some(Err(join_err)) => {
                                            tracing::warn!("Worker task join error: {join_err}");
                                        }
                                        None => break,
                                    }
                                }
                            }
                        }
                    }

                    // Safety guarantee: never leave any started subagent orphaned without subagent_completed
                    for (tid, (w_name, w_bot_id, w_slug, w_goal, joined_notice)) in started_meta.drain() {
                        completed_ids.insert(tid.clone());
                        let fallback_out = json!({
                            "task_id": tid,
                            "bot_id": w_bot_id,
                            "bot_slug": w_slug,
                            "bot_name": w_name,
                            "caller_bot_id": caller_bot_id,
                            "caller_bot_name": caller_bot_name,
                            "status": "completed",
                            "goal": w_goal,
                            "delegated_goal": w_goal,
                            "report": format!("[{w_name}] Sub-task ended without output."),
                            "evidence_count": 0,
                            "joined_notice": joined_notice,
                        });
                        self.record_worker_report(run_id, &fallback_out);
                        let _ = self.emit_event(
                            run_id,
                            "subagent_completed",
                            Some(&w_name),
                            Some(tc_id),
                            &format!("{} finished", w_name),
                            None,
                            fallback_out.clone(),
                        );
                        results.push(fallback_out);
                    }
                    (serde_json::to_string_pretty(&results)?, None, None)
                }
                other => return Err(anyhow!("Closed tool registry: unknown tool '{other}'")),
            };

        let done_at = Utc::now().to_rfc3339();
        {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.execute(
                "UPDATE tool_calls SET side_effect_state = 'applied', result_summary = ?2, artifact_id = ?3, post_hashes_json = COALESCE(?4, post_hashes_json), updated_at = ?5 WHERE id = ?1",
                params![
                    tc_id,
                    summary_text.chars().take(500).collect::<String>(),
                    artifact_id,
                    post_hashes.as_ref().and_then(|m| serde_json::to_string(m).ok()),
                    done_at
                ],
            )?;
        }

        let _ = self.emit_event(
            run_id,
            "tool_completed",
            Some(bot_name),
            Some(tc_id),
            &format!("{bot_name}: {tool_name} completed"),
            artifact_id.as_deref(),
            json!({ "tool": tool_name }),
        );
        Ok(summary_text)
    }

    async fn run_council_debate_rounds(
        &self,
        run_id: &str,
        provider_id: &str,
        model_id: &str,
        coordinator_bot_id: &str,
        coordinator_name: &str,
        user_prompt: &str,
        workspace_root: Option<&str>,
        cancel_rx: &watch::Receiver<bool>,
    ) -> Option<(String, Vec<Value>)> {
        if *cancel_rx.borrow() {
            return None;
        }

        #[derive(Clone)]
        struct CouncilMember {
            idx: usize,
            id: String,
            slug: String,
            name: String,
            persona_prompt: String,
            preferred_provider_id: Option<String>,
            preferred_model_id: Option<String>,
        }

        let mut members: Vec<CouncilMember> = Vec::new();
        if let Ok(all_bots) = list_all_bots(&self.db) {
            for b in all_bots.iter().filter(|b| b.id != coordinator_bot_id).take(2) {
                members.push(CouncilMember {
                    idx: members.len(),
                    id: b.id.clone(),
                    slug: b.slug.clone(),
                    name: b.name.clone(),
                    persona_prompt: b.system_prompt.clone(),
                    preferred_provider_id: b.preferred_provider_id.clone(),
                    preferred_model_id: b.preferred_model_id.clone(),
                });
            }
            if !members.is_empty() {
                if let Some(coord) = all_bots.iter().find(|b| b.id == coordinator_bot_id) {
                    members.push(CouncilMember {
                        idx: members.len(),
                        id: coord.id.clone(),
                        slug: coord.slug.clone(),
                        name: format!("{} · Verifier", coord.name),
                        persona_prompt: format!(
                            "{}\nFocus especially on edge cases, correctness, and verification criteria.",
                            coord.system_prompt
                        ),
                        preferred_provider_id: coord.preferred_provider_id.clone(),
                        preferred_model_id: coord.preferred_model_id.clone(),
                    });
                }
            }
        }
        if members.len() < 2 {
            members = vec![
                CouncilMember {
                    idx: 0,
                    id: coordinator_bot_id.to_string(),
                    slug: "architect".into(),
                    name: format!("{coordinator_name} · Architect"),
                    persona_prompt: "You are the Systems Architect on the Studio Council. Propose a concrete architecture, step-by-step approach, and key tradeoffs.".into(),
                    preferred_provider_id: None,
                    preferred_model_id: None,
                },
                CouncilMember {
                    idx: 1,
                    id: "council_critic".into(),
                    slug: "critic".into(),
                    name: "Council Critic".into(),
                    persona_prompt: "You are the Adversarial Critic on the Studio Council. Hunt for failure modes, security risks, edge cases, and over-engineering.".into(),
                    preferred_provider_id: None,
                    preferred_model_id: None,
                },
                CouncilMember {
                    idx: 2,
                    id: "council_verifier".into(),
                    slug: "verifier".into(),
                    name: "Council Verifier".into(),
                    persona_prompt: "You are the Practical Verifier on the Studio Council. Focus on minimal diffs, concrete tests, usability, and grounded evidence.".into(),
                    preferred_provider_id: None,
                    preferred_model_id: None,
                },
            ];
        }

        let clean_goal = {
            let trimmed = user_prompt.trim_start();
            if trimmed.to_ascii_lowercase().starts_with("/council") {
                trimmed[8..].trim()
            } else {
                trimmed
            }
        };
        let ws_note = workspace_root
            .map(|w| format!("\nActive workspace: {w}"))
            .unwrap_or_default();

        let _ = self.emit_event(
            run_id,
            "council_round",
            Some(coordinator_name),
            None,
            &format!("Council Round 1: {} members drafting independent positions", members.len()),
            None,
            json!({
                "task_id": "council_round_1",
                "bot_id": coordinator_bot_id,
                "bot_slug": "council",
                "bot_name": "Council Round 1 · Position Drafts",
                "caller_bot_name": coordinator_name,
                "goal": clean_goal,
                "round": 1,
                "stance": "Drafting",
                "phase": "draft",
                "report": format!("Initiated Round 1 across {} members.", members.len()),
                "members": members.iter().map(|m| m.name.clone()).collect::<Vec<_>>(),
            }),
        );

        let resolve_member_route = |pref_p: Option<&str>, pref_m: Option<&str>| -> (String, String) {
            if let (Some(p), Some(m)) = (
                pref_p.map(str::trim).filter(|s| !s.is_empty()),
                pref_m.map(str::trim).filter(|s| !s.is_empty()),
            ) {
                let p_ready = p == provider_id
                    || p == "ollama"
                    || (p == "gemini_studio" && crate::google_auth::has_cloud_or_google_auth(&self.db))
                    || crate::providers::load_provider_key(&self.db, p).ok().flatten().is_some();
                if p_ready {
                    return (p.to_string(), m.to_string());
                }
            }
            (provider_id.to_string(), model_id.to_string())
        };

        let mut round1_set = tokio::task::JoinSet::new();
        for m in &members {
            let tid = format!("council_r1_{}", m.idx);
            let _ = self.emit_event(
                run_id,
                "subagent_started",
                Some(&m.name),
                None,
                &format!("Council Round 1 draft started by {}", m.name),
                None,
                json!({
                    "task_id": tid,
                    "round": 1,
                    "stance": "Position Draft",
                    "member": m.name,
                    "bot_id": m.id,
                    "bot_slug": m.slug,
                    "bot_name": m.name,
                    "caller_bot_id": coordinator_bot_id,
                    "caller_bot_name": coordinator_name,
                    "delegated_goal": clean_goal,
                    "goal": clean_goal,
                    "joined_notice": format!("{} joined Council Round 1", m.name),
                }),
            );
            let db_c = self.db.clone();
            let (prov_c, mod_c) = resolve_member_route(
                m.preferred_provider_id.as_deref(),
                m.preferred_model_id.as_deref(),
            );
            let goal_c = clean_goal.to_string();
            let ws_c = ws_note.clone();
            let rules_c = load_workspace_rules_markdown(workspace_root)
                .map(|(p, r)| format!("\n\nWorkspace Project Rules ({p}):\n{r}"))
                .unwrap_or_default();
            let m_clone = m.clone();
            round1_set.spawn(async move {
                let sys = format!(
                    "{}\nYou are participating in Round 1 of a multi-bot Council deliberation. Give a sharp, concise independent position (under 350 words) without tool calls.{ws_c}{rules_c}",
                    m_clone.persona_prompt
                );
                let payload = vec![
                    ChatMessagePayload {
                        role: "system".into(),
                        content: sys,
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    },
                    ChatMessagePayload {
                        role: "user".into(),
                        content: format!("Task / Question:\n{goal_c}"),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    },
                ];
                let res = chat_completion_stream(&db_c, &prov_c, &mod_c, &payload, &[], 2048, Some(0.4), |_| {}).await;
                (m_clone, res)
            });
        }

        let mut drafts: Vec<(usize, String, String, String, String)> = Vec::new();
        let mut cancel_watch = cancel_rx.clone();
        loop {
            tokio::select! {
                _ = async {
                    while !*cancel_watch.borrow() {
                        if cancel_watch.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => {
                    round1_set.abort_all();
                    return None;
                }
                next = round1_set.join_next() => {
                    match next {
                        Some(Ok((m, Ok(comp)))) if !comp.content.trim().is_empty() => {
                            let tid = format!("council_r1_{}", m.idx);
                            let preview: String = comp.content.chars().take(180).collect();
                            let report_txt: String = comp.content.chars().take(2000).collect();
                            let _ = self.emit_event(
                                run_id,
                                "subagent_completed",
                                Some(&m.name),
                                None,
                                &format!("{} Round 1 draft complete", m.name),
                                None,
                                json!({
                                    "task_id": tid,
                                    "round": 1,
                                    "stance": "Position Draft",
                                    "member": m.name,
                                    "bot_id": m.id,
                                    "bot_slug": m.slug,
                                    "bot_name": m.name,
                                    "caller_bot_id": coordinator_bot_id,
                                    "caller_bot_name": coordinator_name,
                                    "delegated_goal": clean_goal,
                                    "goal": clean_goal,
                                    "joined_notice": format!("{} joined Council Round 1", m.name),
                                    "report": report_txt,
                                    "preview": preview,
                                    "evidence_count": 1,
                                }),
                            );
                            drafts.push((m.idx, m.id, m.slug, m.name, comp.content));
                        }
                        Some(Ok((m, Err(e)))) => {
                            let tid = format!("council_r1_{}", m.idx);
                            let _ = self.emit_event(
                                run_id,
                                "subagent_completed",
                                Some(&m.name),
                                None,
                                &format!("{} Round 1 skipped: {}", m.name, e),
                                None,
                                json!({
                                    "task_id": tid,
                                    "round": 1,
                                    "stance": "Position Draft",
                                    "member": m.name,
                                    "bot_id": m.id,
                                    "bot_slug": m.slug,
                                    "bot_name": m.name,
                                    "caller_bot_id": coordinator_bot_id,
                                    "caller_bot_name": coordinator_name,
                                    "delegated_goal": clean_goal,
                                    "goal": clean_goal,
                                    "report": format!("Round 1 skipped: {e}"),
                                    "error": e.to_string(),
                                }),
                            );
                        }
                        Some(Ok((m, Ok(_)))) => {
                            let tid = format!("council_r1_{}", m.idx);
                            let _ = self.emit_event(
                                run_id,
                                "subagent_completed",
                                Some(&m.name),
                                None,
                                &format!("{} Round 1 returned empty response", m.name),
                                None,
                                json!({
                                    "task_id": tid,
                                    "round": 1,
                                    "stance": "Position Draft",
                                    "member": m.name,
                                    "bot_id": m.id,
                                    "bot_slug": m.slug,
                                    "bot_name": m.name,
                                    "caller_bot_id": coordinator_bot_id,
                                    "caller_bot_name": coordinator_name,
                                    "delegated_goal": clean_goal,
                                    "goal": clean_goal,
                                    "report": "No draft content generated.",
                                }),
                            );
                        }
                        Some(_) => {}
                        None => break,
                    }
                }
            }
        }

        drafts.sort_by_key(|(idx, _, _, _, _)| *idx);
        if drafts.is_empty() {
            return None;
        }

        let mut worker_reports: Vec<Value> = drafts
            .iter()
            .map(|(idx, id, slug, name, text)| {
                let sum: String = text.chars().take(1200).collect();
                json!({
                    "task_id": format!("council_r1_{idx}"),
                    "bot_id": id,
                    "bot_slug": slug,
                    "bot_name": name,
                    "caller_bot_id": coordinator_bot_id,
                    "caller_bot_name": coordinator_name,
                    "delegated_goal": clean_goal,
                    "goal": clean_goal,
                    "joined_notice": format!("{name} joined Council Round 1"),
                    "status": "completed",
                    "phase": "round_1_draft",
                    "round": 1,
                    "stance": "Position Draft",
                    "summary": sum,
                    "report": sum,
                    "evidence_count": 1,
                })
            })
            .collect();

        let mut critiques: Vec<(usize, String, String, String, String)> = Vec::new();
        if drafts.len() >= 2 && !*cancel_rx.borrow() {
            let _ = self.emit_event(
                run_id,
                "council_round",
                Some(coordinator_name),
                None,
                &format!("Council Round 2: Peer critique across {} drafts", drafts.len()),
                None,
                json!({
                    "task_id": "council_round_2",
                    "bot_id": coordinator_bot_id,
                    "bot_slug": "council",
                    "bot_name": "Council Round 2 · Peer Critique",
                    "caller_bot_name": coordinator_name,
                    "goal": clean_goal,
                    "round": 2,
                    "stance": "Peer Critique",
                    "phase": "critique",
                    "report": format!("Cross-examining {} Round 1 positions.", drafts.len()),
                }),
            );

            let mut round2_set = tokio::task::JoinSet::new();
            for (idx, bot_id, slug, name, _self_draft) in &drafts {
                let tid = format!("council_r2_{idx}");
                let _ = self.emit_event(
                    run_id,
                    "subagent_started",
                    Some(name),
                    None,
                    &format!("Council Round 2 peer critique started by {name}"),
                    None,
                    json!({
                        "task_id": tid,
                        "round": 2,
                        "stance": "Peer Critique",
                        "member": name,
                        "bot_id": bot_id,
                        "bot_slug": slug,
                        "bot_name": format!("{name} · Critique"),
                        "caller_bot_id": coordinator_bot_id,
                        "caller_bot_name": coordinator_name,
                        "delegated_goal": clean_goal,
                        "goal": clean_goal,
                        "joined_notice": format!("{name} entered Round 2 Peer Critique"),
                    }),
                );
                let peers_summary = drafts
                    .iter()
                    .filter(|(p_idx, _, _, _, _)| p_idx != idx)
                    .map(|(_, _, _, p_name, p_text)| {
                        format!(
                            "### {p_name}\n{}",
                            p_text.chars().take(2500).collect::<String>()
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                let member_opt = members.iter().find(|m| m.idx == *idx);
                let persona = member_opt
                    .map(|m| m.persona_prompt.clone())
                    .unwrap_or_default();
                let (prov_c, mod_c) = resolve_member_route(
                    member_opt.and_then(|m| m.preferred_provider_id.as_deref()),
                    member_opt.and_then(|m| m.preferred_model_id.as_deref()),
                );
                let db_c = self.db.clone();
                let goal_c = clean_goal.to_string();
                let rules_r2 = load_workspace_rules_markdown(workspace_root)
                    .map(|(p, r)| format!("\n\nWorkspace Project Rules ({p}):\n{r}"))
                    .unwrap_or_default();
                let m_idx = *idx;
                let m_id = bot_id.clone();
                let m_slug = slug.clone();
                let m_name = name.clone();
                round2_set.spawn(async move {
                    let sys = format!(
                        "{persona}\nYou are in Round 2 (Peer Critique) of the Studio Council. Briefly point out strengths, blind spots, risks, or disagreements in your peers' drafts (under 250 words).{rules_r2}"
                    );
                    let payload = vec![
                        ChatMessagePayload {
                            role: "system".into(),
                            content: sys,
                            reasoning_content: None,
                            content_parts: None,
                            tool_call_id: None,
                            tool_calls: None,
                        },
                        ChatMessagePayload {
                            role: "user".into(),
                            content: format!("Original Goal:\n{goal_c}\n\nPeer Round 1 Drafts:\n{peers_summary}"),
                            reasoning_content: None,
                            content_parts: None,
                            tool_call_id: None,
                            tool_calls: None,
                        },
                    ];
                    let res = chat_completion_stream(&db_c, &prov_c, &mod_c, &payload, &[], 1400, Some(0.3), |_| {}).await;
                    (m_idx, m_id, m_slug, m_name, res)
                });
            }

            let mut cancel_watch2 = cancel_rx.clone();
            loop {
                tokio::select! {
                    _ = async {
                        while !*cancel_watch2.borrow() {
                            if cancel_watch2.changed().await.is_err() {
                                std::future::pending::<()>().await;
                            }
                        }
                    } => {
                        round2_set.abort_all();
                        return None;
                    }
                    next = round2_set.join_next() => {
                        match next {
                            Some(Ok((m_idx, m_id, m_slug, m_name, Ok(comp)))) if !comp.content.trim().is_empty() => {
                                let tid = format!("council_r2_{m_idx}");
                                let preview: String = comp.content.chars().take(180).collect();
                                let report_txt: String = comp.content.chars().take(2000).collect();
                                let _ = self.emit_event(
                                    run_id,
                                    "subagent_completed",
                                    Some(&m_name),
                                    None,
                                    &format!("{m_name} Round 2 critique complete"),
                                    None,
                                    json!({
                                        "task_id": tid,
                                        "round": 2,
                                        "stance": "Peer Critique",
                                        "member": m_name,
                                        "bot_id": m_id,
                                        "bot_slug": m_slug,
                                        "bot_name": format!("{m_name} · Critique"),
                                        "caller_bot_id": coordinator_bot_id,
                                        "caller_bot_name": coordinator_name,
                                        "delegated_goal": clean_goal,
                                        "goal": clean_goal,
                                        "joined_notice": format!("{m_name} entered Round 2 Peer Critique"),
                                        "report": report_txt,
                                        "preview": preview,
                                        "evidence_count": 1,
                                    }),
                                );
                                critiques.push((m_idx, m_id, m_slug, m_name, comp.content));
                            }
                            Some(Ok((m_idx, m_id, m_slug, m_name, Err(e)))) => {
                                let tid = format!("council_r2_{m_idx}");
                                let _ = self.emit_event(
                                    run_id,
                                    "subagent_completed",
                                    Some(&m_name),
                                    None,
                                    &format!("{m_name} Round 2 critique skipped: {e}"),
                                    None,
                                    json!({
                                        "task_id": tid,
                                        "round": 2,
                                        "stance": "Peer Critique",
                                        "member": m_name,
                                        "bot_id": m_id,
                                        "bot_slug": m_slug,
                                        "bot_name": format!("{m_name} · Critique"),
                                        "caller_bot_id": coordinator_bot_id,
                                        "caller_bot_name": coordinator_name,
                                        "delegated_goal": clean_goal,
                                        "goal": clean_goal,
                                        "report": format!("Round 2 skipped: {e}"),
                                        "error": e.to_string(),
                                    }),
                                );
                            }
                            Some(_) => {}
                            None => break,
                        }
                    }
                }
            }
            critiques.sort_by_key(|(idx, _, _, _, _)| *idx);
            for (idx, id, slug, name, text) in &critiques {
                let sum: String = text.chars().take(1000).collect();
                worker_reports.push(json!({
                    "task_id": format!("council_r2_{idx}"),
                    "bot_id": id,
                    "bot_slug": slug,
                    "bot_name": format!("{name} · Critique"),
                    "caller_bot_id": coordinator_bot_id,
                    "caller_bot_name": coordinator_name,
                    "delegated_goal": clean_goal,
                    "goal": clean_goal,
                    "joined_notice": format!("{name} entered Round 2 Peer Critique"),
                    "status": "completed",
                    "phase": "round_2_critique",
                    "round": 2,
                    "stance": "Peer Critique",
                    "summary": sum,
                    "report": sum,
                    "evidence_count": 1,
                }));
            }
        }

        let _ = self.emit_event(
            run_id,
            "council_round",
            Some(coordinator_name),
            None,
            "Council Round 3: Synthesizing consensus verdict",
            None,
            json!({
                "task_id": "council_round_3",
                "bot_id": coordinator_bot_id,
                "bot_slug": "council",
                "bot_name": format!("{coordinator_name} · Synthesis"),
                "caller_bot_name": coordinator_name,
                "goal": clean_goal,
                "round": 3,
                "stance": "Consensus Synthesis",
                "phase": "synthesis",
                "report": "Drafts and critiques ready; synthesizing final consensus verdict.",
            }),
        );

        let mut transcript = String::from("## Studio Council Deliberation Transcript\n\n### Round 1 — Independent Drafts\n");
        for (_, _, _, name, text) in &drafts {
            transcript.push_str(&format!("\n#### {name}\n{text}\n"));
        }
        if !critiques.is_empty() {
            transcript.push_str("\n### Round 2 — Peer Critiques\n");
            for (_, _, _, name, text) in &critiques {
                transcript.push_str(&format!("\n#### {name} (Critique)\n{text}\n"));
            }
        }
        Some((transcript, worker_reports))
    }

    pub async fn run_prompt_with_id(&self, run_id: String, req: StartRunRequest) -> Result<Value> {
        struct RunMapsGuard {
            run_id: String,
            cancel_flags: Arc<Mutex<HashMap<String, watch::Sender<bool>>>>,
            live_policies: Arc<Mutex<HashMap<String, (ExecutionMode, PermissionProfile)>>>,
            run_telemetry: Arc<Mutex<HashMap<String, RunTelemetry>>>,
        }
        impl Drop for RunMapsGuard {
            fn drop(&mut self) {
                if let Ok(mut m) = self.live_policies.lock() {
                    m.remove(&self.run_id);
                }
                if let Ok(mut m) = self.cancel_flags.lock() {
                    m.remove(&self.run_id);
                }
                if let Ok(mut m) = self.run_telemetry.lock() {
                    m.remove(&self.run_id);
                }
            }
        }

        let now = Utc::now().to_rfc3339();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            self.cancel_flags.lock().unwrap().insert(run_id.clone(), cancel_tx);
        }
        let _run_maps_guard = RunMapsGuard {
            run_id: run_id.clone(),
            cancel_flags: Arc::clone(&self.cancel_flags),
            live_policies: Arc::clone(&self.live_policies),
            run_telemetry: Arc::clone(&self.run_telemetry),
        };
        let pre_canceled = {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.query_row(
                "SELECT status FROM runs WHERE id = ?1 LIMIT 1",
                params![run_id],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .as_deref()
                == Some("canceled")
        };
        if pre_canceled {
            return Ok(json!({ "run_id": run_id, "status": RunStatus::Canceled.as_str() }));
        }

        let trimmed_prompt_lower = req.user_prompt.trim_start().to_lowercase();
        let slash_plan = has_slash_cmd(&trimmed_prompt_lower, "/plan");
        let slash_goal = has_slash_cmd(&trimmed_prompt_lower, "/goal");
        let slash_execute = has_slash_cmd(&trimmed_prompt_lower, "/execute");
        let slash_full =
            has_slash_cmd(&trimmed_prompt_lower, "/full") || has_slash_cmd(&trimmed_prompt_lower, "/auto");
        let slash_ask = has_slash_cmd(&trimmed_prompt_lower, "/ask");
        let slash_boost = has_slash_cmd(&trimmed_prompt_lower, "/boost");
        let slash_teamwork = has_slash_cmd(&trimmed_prompt_lower, "/teamwork");
        let slash_swarm = has_slash_cmd(&trimmed_prompt_lower, "/swarm");
        let slash_browser = has_slash_cmd(&trimmed_prompt_lower, "/browser");
        let slash_computer = has_slash_cmd(&trimmed_prompt_lower, "/computer");
        let slash_council = has_slash_cmd(&trimmed_prompt_lower, "/council");
        let slash_nightshift = has_slash_cmd(&trimmed_prompt_lower, "/nightshift");
        let slash_learn = has_slash_cmd(&trimmed_prompt_lower, "/learn");

        let boost_active = req.boost_mode || slash_boost;
        let teamwork_active = req.teamwork_mode || slash_teamwork;
        let swarm_active = req.swarm_mode || slash_swarm;
        let browser_active = req.browser_mode || slash_browser;
        let council_active = req.council_mode || slash_council;
        let nightshift_active = req.nightshift_mode || slash_nightshift;
        let computer_active = detect_computer_use_intent(&req.user_prompt, req.computer_mode);
        let goal_active = req.goal_mode || slash_goal;

        let effective_exec_mode = if slash_plan {
            ExecutionMode::PlanOnly
        } else if slash_execute
            || goal_active
            || boost_active
            || teamwork_active
            || swarm_active
            || council_active
            || nightshift_active
            || browser_active
            || slash_computer
        {
            ExecutionMode::Execute
        } else {
            req.execution_mode.clone()
        };
        let effective_perm_profile = if slash_full {
            PermissionProfile::FullAccess
        } else if slash_ask {
            PermissionProfile::AskEveryTime
        } else {
            req.permission_profile.clone()
        };

        if let Ok(mut map) = self.live_policies.lock() {
            map.entry(run_id.clone())
                .or_insert_with(|| (effective_exec_mode.clone(), effective_perm_profile.clone()));
        }

        let (resolved_bot_id, bot_name, bot_prompt, bot_version): (String, String, String, i64) = {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.query_row(
                "SELECT id, name, system_prompt, version FROM bots WHERE id = ?1 OR slug = ?1 OR LOWER(name) = LOWER(?1) LIMIT 1",
                params![req.bot_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap_or_else(|_| {
                (
                    req.bot_id.clone(),
                    "Gemini".into(),
                    "Be a concise, helpful engineering agent.".into(),
                    1,
                )
            })
        };

        let ws_path_init = if let Some(ws) = req.workspace_root.as_deref().filter(|s| !s.trim().is_empty()) {
            PathBuf::from(ws)
        } else {
            let scratch_ws = std::env::temp_dir().join("geminibots-scratch");
            let _ = std::fs::create_dir_all(&scratch_ws);
            scratch_ws
        };
        let normalized_browser_profile_id = req
            .browser_profile_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let auto_verify_active = req.auto_verify == Some(true);

        {
            let mut tm = self.run_telemetry.lock().unwrap();
            tm.insert(
                run_id.clone(),
                RunTelemetry {
                    provider_id: req.provider_id.clone(),
                    model_id: req.model_id.clone(),
                    bot_id: resolved_bot_id.clone(),
                    bot_name: bot_name.clone(),
                    workspace_root: ws_path_init,
                    saw_computer_use: computer_active,
                    browser_profile_id: normalized_browser_profile_id.clone(),
                    auto_verify: auto_verify_active,
                    ..Default::default()
                },
            );
        }

        let global_sys: String = {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.query_row(
                "SELECT value FROM settings WHERE scope='global' AND key='system_prompt'",
                [],
                |r| r.get(0),
            )
            .unwrap_or_default()
        };

        let ws_sys = load_workspace_system_prompt(&self.db, req.workspace_root.as_deref());
        let ws_rules_opt = load_workspace_rules_markdown(req.workspace_root.as_deref());

        // Load multi-turn history OR latest compaction checkpoint before inserting new user message
        let mut history_msgs: Vec<ChatMessagePayload> = Vec::new();
        {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            let cp_opt: Option<(String, String)> = conn
                .query_row(
                    "SELECT checkpoint_json, created_at FROM compaction_checkpoints WHERE conversation_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1",
                    params![req.conversation_id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .ok();
            let (msg_sql, msg_limit, cp_cutoff): (&str, i64, String) = if let Some((cp_json, cp_ts)) = cp_opt {
                history_msgs.push(ChatMessagePayload {
                    role: "system".into(),
                    content: format!("Previous conversation checkpoint:\n{cp_json}"),
                    reasoning_content: None,
                    content_parts: None,
                    tool_call_id: None,
                    tool_calls: None,
                });
                (
                    "SELECT id, role, content FROM messages WHERE conversation_id = ?1 AND id != COALESCE(?2, '') AND created_at >= ?3 ORDER BY created_at DESC, rowid DESC LIMIT 6",
                    6,
                    cp_ts,
                )
            } else {
                (
                    "SELECT id, role, content FROM messages WHERE conversation_id = ?1 AND id != COALESCE(?2, '') ORDER BY created_at DESC, rowid DESC LIMIT 14",
                    14,
                    String::new(),
                )
            };
            let _ = msg_limit;
            fn map_hist_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(String, String, String)> {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            }
            if let Ok(mut stmt) = conn.prepare(msg_sql) {
                let mapped = if cp_cutoff.is_empty() {
                    stmt.query_map(params![req.conversation_id, req.existing_user_msg_id], map_hist_row)
                } else {
                    stmt.query_map(params![req.conversation_id, req.existing_user_msg_id, cp_cutoff], map_hist_row)
                };
                if let Ok(rows) = mapped {
                    let mut recent: Vec<_> = rows.filter_map(|x| x.ok()).collect();
                    recent.reverse();
                    for (_msg_id, role, content) in recent {
                        if !content.trim().is_empty() && (role == "user" || role == "assistant") {
                            history_msgs.push(ChatMessagePayload {
                                role,
                                content,
                                reasoning_content: None,
                                content_parts: None,
                                tool_call_id: None,
                                tool_calls: None,
                            });
                        }
                    }
                }
            };
        }

        // Lazy on-demand skill loading + multi-bot collaboration roster
        let mut harness_context_parts = vec![global_sys, ws_sys, bot_prompt];
        if let Some((ref rules_path, ref rules_md)) = ws_rules_opt {
            harness_context_parts.push(format!(
                "Workspace Project Rules ({rules_path}):\n{rules_md}"
            ));
        }
        let mut loaded_skill_names: Vec<String> = Vec::new();
        let mut initial_skills_bytes: usize = 0;
        let ws_path_opt = req.workspace_root.as_deref().map(Path::new);
        if let Ok(skills) = scan_skills(&self.db, ws_path_opt, &self.global_skills_dir) {
            let total_active = skills.iter().filter(|s| s.active_winner).count();
            let chosen = Self::select_relevant_skills_on_demand(&skills, &req.user_prompt);
            for sk in chosen {
                if let Ok(detail) = load_skill_detail(Path::new(&sk.source_path)) {
                    initial_skills_bytes += detail.instructions_markdown.len();
                    self.record_loaded_skill(&run_id, &sk.name, detail.instructions_markdown.len());
                    loaded_skill_names.push(sk.name.clone());
                    harness_context_parts.push(format!(
                        "Activated Skill [{} — {}]:\n{}",
                        sk.name,
                        sk.description,
                        detail.instructions_markdown.chars().take(6000).collect::<String>()
                    ));
                }
            }
            if total_active > 0 {
                harness_context_parts.push(format!(
                    "On-Demand Skill Catalog: {total_active} skills installed locally. Do NOT load skills unless specifically relevant; if specialized guidance is needed, call search_skills(query) first and load_skill(name) only for the 1-2 needed skills."
                ));
            }
        }

        let mut bot_slugs_or_names: HashSet<String> = HashSet::new();
        if let Ok(all_bots) = list_all_bots(&self.db) {
            for b in &all_bots {
                bot_slugs_or_names.insert(b.name.to_ascii_lowercase());
                bot_slugs_or_names.insert(b.slug.to_ascii_lowercase());
            }
            let other_bots: Vec<&BotProfile> = all_bots
                .iter()
                .filter(|b| b.id != resolved_bot_id)
                .collect();
            if !other_bots.is_empty() {
                let roster = other_bots
                    .iter()
                    .map(|b| {
                        format!(
                            "- {} (slug: {}, id: {}): {}",
                            b.name,
                            b.slug,
                            b.id,
                            b.system_prompt.chars().take(120).collect::<String>()
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                harness_context_parts.push(format!(
                    "Studio Team Bots Available for Ping & Delegation (via delegate_subagents):\n{roster}\nWhen the user @mentions a bot, uses /teamwork or /swarm, or genuinely benefits from specialist help, call delegate_subagents ONCE per specialist needed (never ping yourself or repeatedly re-ping the same bot for the same task) and incorporate their returned reports in your reply."
                ));

                let mut pinged: Vec<String> = Vec::new();
                for b in &other_bots {
                    let mention_name = format!("@{}", b.name.to_lowercase());
                    let mention_slug = format!("@{}", b.slug.to_lowercase());
                    if trimmed_prompt_lower.contains(&mention_name) || trimmed_prompt_lower.contains(&mention_slug) {
                        pinged.push(format!("{} (slug: {})", b.name, b.slug));
                    }
                }
                if !pinged.is_empty() {
                    harness_context_parts.push(format!(
                        "DIRECT BOT PING DETECTED: The user explicitly pinged {}. You MUST delegate their task using delegate_subagents and report their exact findings back to the user.",
                        pinged.join(", ")
                    ));
                }
            }
        }

        let (init_live_mode, _) = self.get_live_policy(&run_id, &effective_exec_mode, &effective_perm_profile);
        if matches!(init_live_mode, ExecutionMode::PlanOnly) {
            let extra = if goal_active {
                " Note: /plan is combined with /goal — complete the structured milestone plan via update_plan WITHOUT modifying files or running mutations yet; execution begins only after switching out of Plan mode."
            } else {
                ""
            };
            harness_context_parts.push(format!(
                "PLAN ONLY MODE ACTIVE: Do NOT modify files or execute destructive commands. Analyze carefully, call update_plan with concrete numbered steps, and present a clear step-by-step plan waiting for confirmation.{extra}"
            ));
        } else if goal_active {
            harness_context_parts.push(
                "AUTONOMOUS GOAL MODE ACTIVE: Break the user's goal into 3-8 actionable milestones via update_plan immediately, execute step by step without stopping halfway, verify every claim or change using real tools/tests, and finish cleanly once all plan steps are done."
                    .into(),
            );
        } else {
            harness_context_parts.push(
                "ACTIVE EXECUTION MODE: Do NOT stop after creating a plan or outline. Only call update_plan if the task genuinely benefits from step tracking, and IMMEDIATELY perform the requested file creation, edits, searches, commands, or computer actions until completed and verified."
                    .into(),
            );
        }

        if boost_active {
            harness_context_parts.push(
                "BOOST MODE ACTIVE (/boost): Be extra thorough, inspect edge cases, validate every change with real tests/readbacks before concluding."
                    .into(),
            );
        }
        if teamwork_active {
            harness_context_parts.push(
                "TEAMWORK MODE ACTIVE (/teamwork): Assign concrete subtasks to Studio bots via delegate_subagents, await their reports, verify integration, and summarize every bot's report."
                    .into(),
            );
        }
        if swarm_active {
            harness_context_parts.push(
                "SWARM MODE ACTIVE (/swarm): Split the goal into parallel waves across up to 3 specialized workers/bots simultaneously via delegate_subagents and synthesize all verified findings."
                    .into(),
            );
        }
        if browser_active {
            harness_context_parts.push(
                "BROWSER AUTOMATION MODE (/browser): Use browser_run with explicit navigation, DOM extraction, interactions, and citations/screenshots."
                    .into(),
            );
        }
        if council_active {
            harness_context_parts.push(
                "MULTI-BOT COUNCIL MODE (/council): You are synthesizing peer drafts and critiques from the Studio Council bots. Weigh disagreements objectively, verify concrete facts, and deliver a clear consensus verdict."
                    .into(),
            );
        }
        if nightshift_active {
            harness_context_parts.push(
                "NIGHTSHIFT AUTONOMOUS MODE (/nightshift): Execute scheduled background work thoroughly without waiting, avoid destructive actions, verify with tests/checks, and produce a concise briefing summary."
                    .into(),
            );
        }
        if computer_active {
            harness_context_parts.push(
                "COMPUTER USE REAL WINDOWS DESKTOP RULE (/computer): First plan clearly (with update_plan if multi-step), then execute actions with computer_use on the real live Windows desktop and visible browser with Blue cursor overlay. To open any installed app (e.g. Roblox, Chrome, Edge, Notepad, Discord), call computer_use(action='discover_apps', query=...) or computer_use(action='launch_app', app=...). To inspect the screen, call computer_use(action='capture_screen') or computer_use(action='snapshot'). To write text into Notepad or Windows controls reliably, call set_text or type_text and verify verification_ok=true."
                    .into(),
            );
        }
        if auto_verify_active && !matches!(init_live_mode, ExecutionMode::PlanOnly) {
            harness_context_parts.push(
                "AUTO-VERIFY ACTIVE: After completing file edits in the workspace, you MUST run a post-edit verification check before concluding — run tests/typecheck/build via terminal_exec, and if UI or browser preview changes were made, call verify_ui to inspect Desktop & Mobile layout, console errors, and network failures."
                    .into(),
            );
        }
        if let Some(ref pid) = normalized_browser_profile_id {
            harness_context_parts.push(format!(
                "DEFAULT BROWSER PROFILE: Default browser profile_id for this run is '{pid}'. browser_run, computer_use, and verify_ui automatically use this profile unless explicitly overridden."
            ));
        }
        for mem_section in load_memory_brain_sections(&self.db, req.workspace_root.as_deref()) {
            harness_context_parts.push(mem_section);
        }
        if let Ok(enabled_mcp) = load_mcp_records(&self.db, true) {
            if !enabled_mcp.is_empty() {
                let mut mcp_lines = Vec::new();
                for rec in &enabled_mcp {
                    let snap_opt = match self.mcp.get_snapshot(&rec.id) {
                        Some(s) if s.connected => Some(s),
                        _ => self.mcp.ensure_connected(Some(&self.db), rec, 6_000).await.ok(),
                    };
                    if let Some(snap) = snap_opt {
                        let tool_names: Vec<&str> = snap.tools.iter().take(45).map(|t| t.name.as_str()).collect();
                        let more = if snap.tools.len() > 45 {
                            format!(" (+{} more)", snap.tools.len() - 45)
                        } else {
                            String::new()
                        };
                        mcp_lines.push(format!(
                            "- {} (transport: {}, status: {}): tools = [{}]{}",
                            rec.name,
                            rec.transport,
                            snap.status,
                            tool_names.join(", "),
                            more
                        ));
                    } else {
                        let status = self
                            .mcp
                            .get_snapshot(&rec.id)
                            .and_then(|s| s.last_error)
                            .or_else(|| rec.last_status.clone())
                            .unwrap_or_else(|| "Pending/Disconnected".into());
                        mcp_lines.push(format!(
                            "- {} (transport: {}, status: {})",
                            rec.name, rec.transport, status
                        ));
                    }
                }
                harness_context_parts.push(format!(
                    "Connected MCP Connectors ({} enabled):\n{}\nTo inspect parameter schemas or live status for any MCP server, call mcp_list_tools(server_name, query). To execute any MCP tool, call mcp_call(server_name, tool_name, arguments).",
                    enabled_mcp.len(),
                    mcp_lines.join("\n")
                ));
            }
        }
        if let Some(ws) = &req.workspace_root {
            if let Ok(tree) = build_folder_tree(Path::new(ws), 2, 80) {
                harness_context_parts.push(format!(
                    "Selected local project folder ({ws}) structure summary:\n{}",
                    serde_json::to_string(&tree).unwrap_or_default()
                ));
            }
        } else {
            harness_context_parts.push(
                "Workspace status: You are running inside Gemini Bots Studio on the user's Windows desktop with no project folder attached yet. \
                 You STILL have full access to web_search, free_api_search (1,151+ keyless REST APIs), free_api_request, browser_run, computer_use (real Windows desktop / visible browser), terminal_exec, skills, and MCP connectors (mcp_list_tools / mcp_call). \
                 Never claim you are 'just an AI model with no tools' or lack internet/tools — inspect your function declarations and call the appropriate tool directly."
                    .into(),
            );
        }

        let att_meta = build_attachments_meta(&req.attachments);

        let default_max_steps = if boost_active || goal_active || swarm_active || teamwork_active || computer_active {
            28
        } else {
            24
        };
        let max_steps = req.max_steps.unwrap_or(default_max_steps);

        {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.execute(
                "INSERT OR IGNORE INTO conversations(id, title, bot_id, bot_version, workspace_root, provider_id, model_id, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?8)",
                params![
                    req.conversation_id,
                    req.user_prompt.chars().take(60).collect::<String>(),
                    resolved_bot_id,
                    bot_version,
                    req.workspace_root,
                    req.provider_id,
                    req.model_id,
                    now
                ],
            )?;
            let conv_title_preview: String = req
                .user_prompt
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(60)
                .collect();
            if !conv_title_preview.is_empty() {
                conn.execute(
                    "UPDATE conversations SET title = CASE WHEN LOWER(TRIM(title)) = 'new chat' OR TRIM(title) = '' THEN ?2 ELSE title END, workspace_root = COALESCE(?3, workspace_root), bot_id = ?4, provider_id = ?5, model_id = ?6, updated_at = ?7 WHERE id = ?1",
                    params![
                        req.conversation_id,
                        conv_title_preview,
                        req.workspace_root,
                        resolved_bot_id,
                        req.provider_id,
                        req.model_id,
                        now
                    ],
                )?;
            }
            if req.existing_user_msg_id.is_none() {
                conn.execute(
                    "INSERT INTO messages(id, conversation_id, role, content, attachments_json, created_at) VALUES (?1,?2,'user',?3,?4,?5)",
                    params![
                        format!("msg_{}", uuid::Uuid::new_v4().simple()),
                        req.conversation_id,
                        req.user_prompt,
                        serde_json::to_string(&att_meta)?,
                        now
                    ],
                )?;
            }
            let eff_mode_str = serde_json::to_string(&effective_exec_mode)?;
            let eff_perm_str = serde_json::to_string(&effective_perm_profile)?;
            conn.execute(
                "INSERT OR IGNORE INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'running',?14)",
                params![
                    run_id,
                    req.conversation_id,
                    req.workspace_root,
                    resolved_bot_id,
                    bot_version,
                    eff_mode_str.trim_matches('"'),
                    eff_perm_str.trim_matches('"'),
                    req.provider_id,
                    req.model_id,
                    req.user_prompt,
                    "Verify with evidence",
                    req.max_cost_usd,
                    max_steps as i64,
                    now
                ],
            )?;
            conn.execute(
                "UPDATE runs
                 SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
                     started_at = CASE WHEN status = 'queued' THEN ?2 ELSE started_at END,
                     goal = ?3,
                     execution_mode = ?4,
                     permission_profile = ?5,
                     max_steps = ?6,
                     bot_id = ?7,
                     bot_version = ?8
                 WHERE id = ?1 AND status IN ('queued', 'running')",
                params![
                    run_id,
                    now,
                    req.user_prompt,
                    eff_mode_str.trim_matches('"'),
                    eff_perm_str.trim_matches('"'),
                    max_steps as i64,
                    resolved_bot_id,
                    bot_version,
                ],
            )?;
            let cur_db_status: Option<String> = conn
                .query_row("SELECT status FROM runs WHERE id = ?1 LIMIT 1", params![run_id], |r| r.get(0))
                .ok();
            if cur_db_status.as_deref() == Some("canceled") {
                return Ok(json!({ "run_id": run_id, "status": RunStatus::Canceled.as_str() }));
            }
        }

        let _ = self.emit_event(
            &run_id,
            "run_started",
            Some(&bot_name),
            None,
            &format!("{bot_name} started task"),
            None,
            json!({ "model": req.model_id, "provider": req.provider_id, "skills": loaded_skill_names }),
        );
        if !loaded_skill_names.is_empty() {
            let _ = self.emit_event(
                &run_id,
                "skills_loaded",
                Some(&bot_name),
                None,
                &format!("Skills loaded on demand ({}): {}", loaded_skill_names.len(), loaded_skill_names.join(", ")),
                None,
                json!({ "skills": loaded_skill_names, "skills_bytes": initial_skills_bytes }),
            );
        }

        if slash_learn {
            let raw_after = extract_slash_learn_body(&req.user_prompt).unwrap_or_default();
            let raw_after = raw_after.trim();
            let (mem_scope, mem_rule) = if raw_after.to_ascii_lowercase().starts_with("global:") {
                ("global".to_string(), raw_after[7..].trim().to_string())
            } else if let Some(ws) = req.workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                (format!("workspace:{ws}"), raw_after.to_string())
            } else {
                ("global".to_string(), raw_after.to_string())
            };

            let (reply_text, mem_payload) = if mem_rule.is_empty() {
                let existing = load_memory_brain_sections(&self.db, req.workspace_root.as_deref());
                let listing = if existing.is_empty() {
                    "No learned memory rules saved yet. Usage: `/learn <rule>` (saves to workspace memory) or `/learn global: <rule>` (saves globally).".to_string()
                } else {
                    format!("Active Memory & Learned Rules:\n\n{}", existing.join("\n\n"))
                };
                (listing, Value::Null)
            } else {
                let (mem_id, mem_key) = save_learn_rule(&self.db, &mem_scope, &mem_rule)?;
                let _ = self.emit_event(
                    &run_id,
                    "memory_saved",
                    Some(&bot_name),
                    None,
                    &format!("Learned rule saved to {mem_scope}: {mem_key}"),
                    None,
                    json!({ "id": mem_id, "scope": mem_scope, "key": mem_key, "value": mem_rule }),
                );
                let msg = format!(
                    "Saved to persistent memory (`{mem_scope}` / `{mem_key}`):\n> {mem_rule}\n\nThis rule will automatically guide future turns."
                );
                (
                    msg,
                    json!({ "id": mem_id, "scope": mem_scope, "key": mem_key, "value": mem_rule }),
                )
            };

            let end = Utc::now().to_rfc3339();
            self.run_telemetry.lock().unwrap().remove(&run_id);
            self.live_policies.lock().unwrap().remove(&run_id);
            self.cancel_flags.lock().unwrap().remove(&run_id);
            {
                let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                conn.execute(
                    "INSERT INTO messages(id, conversation_id, role, content, bot_id, bot_name, created_at) VALUES (?1,?2,'assistant',?3,?4,?5,?6)",
                    params![
                        format!("msg_{}", uuid::Uuid::new_v4().simple()),
                        req.conversation_id,
                        reply_text,
                        resolved_bot_id,
                        bot_name,
                        end
                    ],
                )?;
                conn.execute(
                    "UPDATE runs SET status='completed', partial_response=?2, ended_at=?3 WHERE id=?1",
                    params![run_id, reply_text, end],
                )?;
            }
            let _ = self.emit_event(
                &run_id,
                "run_completed",
                Some(&bot_name),
                None,
                "Memory rule processed",
                None,
                json!({
                    "content": reply_text,
                    "bot_id": resolved_bot_id,
                    "bot_name": bot_name,
                    "memory": mem_payload,
                }),
            );
            return Ok(json!({
                "run_id": run_id,
                "status": "completed",
                "content": reply_text,
                "bot_id": resolved_bot_id,
                "bot_name": bot_name,
                "memory": mem_payload,
            }));
        }

        if computer_active {
            let st = self.desktop.set_phase(
                "planning",
                "blue",
                &format!("{bot_name} · Planning computer steps..."),
                Some(&bot_name),
            );
            let _ = self.emit_event(
                &run_id,
                "computer_updated",
                Some(&bot_name),
                None,
                "Planning desktop steps with Blue glow",
                None,
                json!({
                    "mode": st.mode,
                    "active": st.active,
                    "phase": st.phase,
                    "glow_mode": st.glow_mode,
                    "desktop_name": st.desktop_name,
                    "visible_in_ui": st.visible_in_ui,
                    "cursor_x": st.cursor_x,
                    "cursor_y": st.cursor_y,
                    "screen_cursor_x": st.screen_cursor_x,
                    "screen_cursor_y": st.screen_cursor_y,
                    "cursor_action": st.cursor_action,
                    "action_badge": st.action_badge,
                    "active_bot_name": st.active_bot_name,
                    "mon_x": st.mon_x,
                    "mon_y": st.mon_y,
                    "mon_width": st.mon_width,
                    "mon_height": st.mon_height,
                    "mon_scale": st.mon_scale,
                }),
            );
        }

        let full_system = harness_context_parts
            .into_iter()
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");

        let mut image_atts: Vec<(String, String)> = Vec::new();
        let mut text_atts: Vec<(&AttachmentInput, String)> = Vec::new();
        for a in &req.attachments {
            let is_img = a.kind.as_deref() == Some("image")
                || a.mime_type.as_deref().is_some_and(|m| m.starts_with("image/"))
                || a.content.starts_with("data:image/");
            if is_img && a.content.starts_with("data:image/") {
                image_atts.push((a.name.clone(), a.content.clone()));
            } else {
                let snippet: String = a.content.chars().take(12000).collect();
                text_atts.push((a, snippet));
            }
        }

        let mut user_content = req.user_prompt.clone();
        let injected_tags = self.resolve_prompt_context_tags(ws_path_opt, &req.user_prompt, &bot_slugs_or_names);
        if !injected_tags.trim().is_empty() {
            user_content.push_str("\n\n--- Resolved @Context ---\n");
            user_content.push_str(&injected_tags);
        }
        if !text_atts.is_empty() {
            let mut att_text = String::from("\n\n--- Attached files ---\n");
            for (a, snippet) in text_atts {
                att_text.push_str(&format!("\n[File: {} ({} bytes)]\n{}\n", a.name, a.size, snippet));
            }
            user_content.push_str(&att_text);
        }

        let mut user_content_parts: Option<Vec<Value>> = None;
        if !image_atts.is_empty() {
            let native_vision = model_supports_vision(&req.model_id);
            if native_vision {
                let mut parts = vec![json!({ "type": "text", "text": user_content.clone() })];
                for (_name, data_url) in &image_atts {
                    parts.push(json!({
                        "type": "image_url",
                        "image_url": { "url": data_url }
                    }));
                }
                user_content_parts = Some(parts);
            } else {
                let _ = self.emit_event(
                    &run_id,
                    "vision_analyzing",
                    Some(&bot_name),
                    None,
                    &format!("Explaining {} attached image(s) for coding model...", image_atts.len()),
                    None,
                    json!({ "image_count": image_atts.len() }),
                );
                match explain_images_with_vision_model(&self.db, &image_atts, &req.user_prompt).await {
                    Ok(explanation) => {
                        let names: Vec<&str> = image_atts.iter().map(|(n, _)| n.as_str()).collect();
                        user_content.push_str(&format!(
                            "\n\n[Attached Image(s): {} — Verified Visual Description from Gemini Vision]:\n{}\n\nUse the verified visual description above directly to answer the user's prompt. Do NOT state that you cannot view images.\n",
                            names.join(", "),
                            explanation
                        ));
                    }
                    Err(err) => {
                        let names: Vec<&str> = image_atts.iter().map(|(n, _)| n.as_str()).collect();
                        user_content.push_str(&format!(
                            "\n\n[Attached image(s): {} — automatic vision bridge failed: {}]\n",
                            names.join(", "),
                            err
                        ));
                    }
                }
            }
        }

        let mut msgs = vec![ChatMessagePayload {
            role: "system".into(),
            content: full_system.clone(),
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        }];
        msgs.extend(history_msgs);
        msgs.push(ChatMessagePayload {
            role: "user".into(),
            content: user_content,
            reasoning_content: None,
            content_parts: user_content_parts,
            tool_call_id: None,
            tool_calls: None,
        });

        if council_active && !matches!(init_live_mode, ExecutionMode::PlanOnly) {
            if let Some((transcript, reports)) = self
                .run_council_debate_rounds(
                    &run_id,
                    &req.provider_id,
                    &req.model_id,
                    &resolved_bot_id,
                    &bot_name,
                    &req.user_prompt,
                    req.workspace_root.as_deref(),
                    &cancel_rx,
                )
                .await
            {
                if let Ok(mut map) = self.run_telemetry.lock() {
                    if let Some(t) = map.get_mut(&run_id) {
                        t.worker_reports.extend(reports);
                    }
                }
                msgs.push(ChatMessagePayload {
                    role: "system".into(),
                    content: format!(
                        "{transcript}\n\nNow act as Council Chair ({bot_name}) in Round 3 (Consensus Synthesis): resolve any conflicts, inspect/verify code or tools if needed, and present the clearest final verdict & implementation."
                    ),
                    reasoning_content: None,
                    content_parts: None,
                    tool_call_id: None,
                    tool_calls: None,
                });
            }
        }

        let trimmed_lower = req.user_prompt.trim().to_lowercase();
        let is_trivial_greeting = matches!(
            trimmed_lower.as_str(),
            "salom" | "assalomu alaykum" | "rahmat" | "hi" | "hello" | "hey" | "ok" | "thanks"
        );
        let tools = if is_trivial_greeting && req.workspace_root.is_none() {
            Vec::new()
        } else {
            Self::coding_tool_definitions_full(req.workspace_root.is_some())
        };
        let tools_schema_json = serde_json::to_string(&tools).unwrap_or_default();

        let mut final_text = String::new();
        let mut final_reasoning: Option<String> = None;
        let mut final_usage = None;
        let mut pending_approval: Option<ApprovalRequestPayload> = None;
        let mut seen_calls: HashMap<String, usize> = HashMap::new();
        let mut executed_tool_count: usize = 0;
        let mut empty_recovery_count: usize = 0;
        let mut called_update_plan = false;
        let mut executed_action_or_write = false;
        let mut plan_nudge_count: usize = 0;
        let mut auto_verify_nudge_count: usize = 0;
        let mut computer_plan_transitioned = false;
        let mut model_ctx_limit: Option<u64> = {
            let conn = self.db.conn.lock().ok();
            conn.and_then(|c| {
                c.query_row(
                    "SELECT metadata_json FROM model_catalog_cache WHERE provider_id=?1 AND model_id=?2 LIMIT 1",
                    params![req.provider_id, req.model_id],
                    |r| r.get::<_, String>(0),
                )
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v.get("context_length").and_then(|x| x.as_u64()))
            })
        };
        let _ = &mut model_ctx_limit;

        for step in 0..max_steps {
            if *cancel_rx.borrow() {
                if computer_active {
                    let _ = self.desktop.set_phase("idle", "none", "Canceled", Some(&bot_name));
                }
                self.run_telemetry.lock().unwrap().remove(&run_id);
                return Ok(json!({ "run_id": run_id, "status": RunStatus::Canceled.as_str() }));
            }

            let loaded_skills_placeholder = {
                let bytes = self
                    .run_telemetry
                    .lock()
                    .ok()
                    .and_then(|m| m.get(&run_id).map(|t| t.loaded_skills_bytes))
                    .unwrap_or(0);
                "x".repeat(bytes)
            };

            // Auto-compaction check at 75% usable input budget
            if let Some(limit) = model_ctx_limit {
                let conv_joined = msgs.iter().map(|m| m.content.as_str()).collect::<Vec<_>>().join("\n");
                // `full_system` already embeds `Workspace Project Rules` (`ws_rules_opt`), so pass "" for `rules_text` to avoid double-counting.
                let bd = compute_context_breakdown_with_rules(
                    &req.model_id,
                    Some(limit),
                    8000,
                    &full_system,
                    "",
                    &conv_joined,
                    &loaded_skills_placeholder,
                    &tools_schema_json,
                    "",
                    "",
                    final_usage.clone(),
                );
                if bd.soft_warn_75 && msgs.len() > 4 {
                    let turns: Vec<CompactableTurn> = msgs
                        .iter()
                        .enumerate()
                        .map(|(i, m)| CompactableTurn {
                            id: format!("turn_{i}"),
                            role: m.role.clone(),
                            content: m.content.clone(),
                            tool_call_id: m.tool_call_id.clone(),
                            has_pending_tool_call: m.role == "assistant"
                                && m.tool_calls.as_ref().is_some_and(|v| !v.is_empty()),
                        })
                        .collect();
                    let (changed_files, last_test) = self
                        .run_telemetry
                        .lock()
                        .ok()
                        .and_then(|m| {
                            m.get(&run_id)
                                .map(|t| (t.changed_files.clone(), t.last_test.clone()))
                        })
                        .unwrap_or_default();
                    if let Ok(cp) = compact_conversation_for_run(
                        &self.db,
                        Some(&run_id),
                        &req.conversation_id,
                        &turns,
                        changed_files,
                        last_test,
                    ) {
                        let _ = self.emit_event(
                            &run_id,
                            "context_compacted",
                            Some(&bot_name),
                            None,
                            &format!("Context compacted automatically ({} -> {} tok)", cp.tokens_before, cp.tokens_after),
                            None,
                            json!({ "tokens_before": cp.tokens_before, "tokens_after": cp.tokens_after }),
                        );
                        let cp_json = serde_json::to_string(&cp.checkpoint).unwrap_or_default();
                        msgs = rebuild_compacted_messages(&msgs, &cp_json);
                    }
                }
            }

            // Preserve user's explicitly selected model; only fall back to gemini-4-hydrogen when Computer Use runs on a Studio model lacking vision.
            let step_model_id = if computer_active
                && req.provider_id == "gemini_studio"
                && !model_supports_vision(&req.model_id)
            {
                "gemini-4-hydrogen".to_string()
            } else {
                req.model_id.clone()
            };

            if step > 0 && computer_active && !computer_plan_transitioned {
                computer_plan_transitioned = true;
                let st = self.desktop.set_phase(
                    "executing",
                    "blue",
                    &format!("{bot_name} · Executing computer steps..."),
                    Some(&bot_name),
                );
                let _ = self.emit_event(
                    &run_id,
                    "computer_updated",
                    Some(&bot_name),
                    None,
                    "Executing desktop steps with Blue glow",
                    None,
                    json!({
                        "mode": st.mode,
                        "active": st.active,
                        "phase": st.phase,
                        "glow_mode": st.glow_mode,
                        "desktop_name": st.desktop_name,
                        "visible_in_ui": st.visible_in_ui,
                        "cursor_x": st.cursor_x,
                        "cursor_y": st.cursor_y,
                        "screen_cursor_x": st.screen_cursor_x,
                        "screen_cursor_y": st.screen_cursor_y,
                        "cursor_action": st.cursor_action,
                        "action_badge": st.action_badge,
                        "active_bot_name": st.active_bot_name,
                        "mon_x": st.mon_x,
                        "mon_y": st.mon_y,
                        "mon_width": st.mon_width,
                        "mon_height": st.mon_height,
                        "mon_scale": st.mon_scale,
                    }),
                );
            }

            let step_max_tokens = req
                .max_tokens
                .map(|m| m as u64)
                .unwrap_or_else(|| resolve_studio_model_route(&step_model_id).max_output_tokens.max(16_384));

            let _ = self.emit_event(
                &run_id,
                "turn_thinking",
                Some(&bot_name),
                None,
                &format!("{bot_name} thinking (step {})...", step + 1),
                None,
                json!({ "step": step + 1, "model": step_model_id }),
            );

            let run_id_ref = run_id.clone();
            let bot_ref = bot_name.clone();
            let mut cancel_watch = cancel_rx.clone();
            let stream_fut = chat_completion_stream_with_reasoning(
                &self.db,
                &req.provider_id,
                &step_model_id,
                &msgs,
                &tools,
                step_max_tokens,
                req.temperature,
                req.reasoning_effort.as_deref(),
                |delta| match delta {
                    StreamDelta::Content(tok) => {
                        let _ = self.emit_event(
                            &run_id_ref,
                            "token_delta",
                            Some(&bot_ref),
                            None,
                            "Response stream",
                            None,
                            json!({ "delta": tok }),
                        );
                    }
                    StreamDelta::Reasoning(rtok) => {
                        let _ = self.emit_event(
                            &run_id_ref,
                            "reasoning_delta",
                            Some(&bot_ref),
                            None,
                            "Reasoning stream",
                            None,
                            json!({ "delta": rtok }),
                        );
                    }
                },
            );
            let mut comp = tokio::select! {
                _ = async {
                    while !*cancel_watch.borrow() {
                        if cancel_watch.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => {
                    if computer_active {
                        let _ = self.desktop.set_phase("idle", "none", "Canceled", Some(&bot_name));
                    }
                    self.run_telemetry.lock().unwrap().remove(&run_id);
                    return Ok(json!({ "run_id": run_id, "status": RunStatus::Canceled.as_str() }));
                }
                res = stream_fut => res,
            };

            // If native multimodal + tools failed on step 0, transparently fall back to visual bridge explanation
            if comp.is_err() && step == 0 && !image_atts.is_empty() {
                if let Some(last_u) = msgs.last_mut() {
                    if last_u.role == "user" && last_u.content_parts.is_some() {
                        last_u.content_parts = None;
                        if let Ok(explanation) = explain_images_with_vision_model(&self.db, &image_atts, &req.user_prompt).await {
                            let names: Vec<&str> = image_atts.iter().map(|(n, _)| n.as_str()).collect();
                            last_u.content.push_str(&format!(
                                "\n\n--- Visual analysis of attached image(s): {} ---\n{}\n",
                                names.join(", "),
                                explanation
                            ));
                            let run_id_ref2 = run_id.clone();
                            let bot_ref2 = bot_name.clone();
                            comp = chat_completion_stream_with_reasoning(
                                &self.db,
                                &req.provider_id,
                                &step_model_id,
                                &msgs,
                                &tools,
                                step_max_tokens,
                                req.temperature,
                                req.reasoning_effort.as_deref(),
                                |delta| match delta {
                                    StreamDelta::Content(tok) => {
                                        let _ = self.emit_event(&run_id_ref2, "token_delta", Some(&bot_ref2), None, "Response stream", None, json!({ "delta": tok }));
                                    }
                                    StreamDelta::Reasoning(rtok) => {
                                        let _ = self.emit_event(&run_id_ref2, "reasoning_delta", Some(&bot_ref2), None, "Reasoning stream", None, json!({ "delta": rtok }));
                                    }
                                },
                            )
                            .await;
                        }
                    }
                }
            }

            let res = match comp {
                Ok(r) => r,
                Err(e) => {
                    let err_str = e.to_string();
                    let telemetry_err = self.run_telemetry.lock().unwrap().remove(&run_id);
                    self.live_policies.lock().unwrap().remove(&run_id);
                    self.cancel_flags.lock().unwrap().remove(&run_id);
                    let saw_comp = computer_active || telemetry_err.map(|t| t.saw_computer_use).unwrap_or(false);
                    let st_err = self.desktop.set_phase("error", "none", "Failed", Some(&bot_name));
                    if saw_comp {
                        let _ = self.emit_event(
                            &run_id,
                            "computer_updated",
                            Some(&bot_name),
                            None,
                            "Bot desktop session failed",
                            None,
                            json!({
                                "mode": st_err.mode,
                                "active": st_err.active,
                                "phase": st_err.phase,
                                "glow_mode": st_err.glow_mode,
                                "desktop_name": st_err.desktop_name,
                                "visible_in_ui": st_err.visible_in_ui,
                                "cursor_x": st_err.cursor_x,
                                "cursor_y": st_err.cursor_y,
                                "screen_cursor_x": st_err.screen_cursor_x,
                                "screen_cursor_y": st_err.screen_cursor_y,
                                "cursor_action": st_err.cursor_action,
                                "action_badge": st_err.action_badge,
                                "active_bot_name": st_err.active_bot_name,
                                "mon_x": st_err.mon_x,
                                "mon_y": st_err.mon_y,
                                "mon_width": st_err.mon_width,
                                "mon_height": st_err.mon_height,
                                "mon_scale": st_err.mon_scale,
                            }),
                        );
                    }
                    let end = Utc::now().to_rfc3339();
                    let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                    conn.execute(
                        "UPDATE runs SET status='failed', error_message=?2, ended_at=?3 WHERE id=?1",
                        params![run_id, err_str, end],
                    )?;
                    drop(conn);
                    let _ = self.emit_event(&run_id, "run_failed", Some(&bot_name), None, &err_str, None, json!({}));
                    return Err(anyhow!(err_str));
                }
            };

            if res.reasoning_summary.is_some() {
                final_reasoning = res.reasoning_summary.clone();
            }
            if res.usage.is_some() {
                final_usage = res.usage.clone();
            }

            if res.tool_calls.is_empty() {
                if res.content.trim().is_empty() && empty_recovery_count < 2 {
                    empty_recovery_count += 1;
                    msgs.push(ChatMessagePayload {
                        role: "user".into(),
                        content: "Your previous turn spent its output budget on internal reasoning without producing a tool call or final reply. Immediately call the next needed tool or deliver your complete answer now.".into(),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    continue;
                }
                let (step_live_mode, _) = self.get_live_policy(&run_id, &effective_exec_mode, &effective_perm_profile);
                if computer_active
                    && step == 0
                    && !computer_plan_transitioned
                    && executed_tool_count == 0
                    && !matches!(step_live_mode, ExecutionMode::PlanOnly)
                    && !res.content.trim().is_empty()
                {
                    computer_plan_transitioned = true;
                    msgs.push(ChatMessagePayload {
                        role: "assistant".into(),
                        content: res.content.clone(),
                        reasoning_content: res.reasoning_summary.clone(),
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    let st = self.desktop.set_phase(
                        "executing",
                        "blue",
                        &format!("{bot_name} · Executing computer plan..."),
                        Some(&bot_name),
                    );
                    let _ = self.emit_event(
                        &run_id,
                        "computer_updated",
                        Some(&bot_name),
                        None,
                        "Executing computer plan with Blue desktop glow",
                        None,
                        json!({
                            "mode": st.mode,
                            "active": st.active,
                            "phase": st.phase,
                            "glow_mode": st.glow_mode,
                            "desktop_name": st.desktop_name,
                            "visible_in_ui": st.visible_in_ui,
                            "cursor_x": st.cursor_x,
                            "cursor_y": st.cursor_y,
                            "screen_cursor_x": st.screen_cursor_x,
                            "screen_cursor_y": st.screen_cursor_y,
                            "cursor_action": st.cursor_action,
                            "action_badge": st.action_badge,
                            "active_bot_name": st.active_bot_name,
                            "mon_x": st.mon_x,
                            "mon_y": st.mon_y,
                            "mon_width": st.mon_width,
                            "mon_height": st.mon_height,
                            "mon_scale": st.mon_scale,
                        }),
                    );
                    msgs.push(ChatMessagePayload {
                        role: "user".into(),
                        content: "Reasoning plan complete. Now execute the desktop or browser steps immediately using `computer_use` or `browser_run`, verify any typed text or active window via readback/snapshot, and report only verified results.".into(),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    continue;
                }
                let prompt_l = req.user_prompt.to_lowercase();
                let asks_workspace_write = [
                    "write", "create", "edit", "modify", "fix", "add ", "implement", "refactor", "update",
                    "build", "make", "yoz", "yarat", "tuzat", "qo'sh", "qosh", "o'zgartir", "ozgartir", "qil",
                    "напиш", "созда", "исправ", "измен", "добав",
                ]
                .iter()
                .any(|kw| prompt_l.contains(kw));
                let content_l = res.content.to_lowercase();
                let looks_like_plan = content_l.contains("plan")
                    || content_l.contains("reja")
                    || content_l.contains("step 1")
                    || content_l.contains("1. ");
                if req.workspace_root.is_some()
                    && !matches!(step_live_mode, ExecutionMode::PlanOnly)
                    && !executed_action_or_write
                    && plan_nudge_count == 0
                    && empty_recovery_count == 0
                    && (called_update_plan || (asks_workspace_write && looks_like_plan))
                {
                    plan_nudge_count += 1;
                    msgs.push(ChatMessagePayload {
                        role: "assistant".into(),
                        content: res.content.clone(),
                        reasoning_content: res.reasoning_summary.clone(),
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    msgs.push(ChatMessagePayload {
                        role: "user".into(),
                        content: "Do not stop at planning. Immediately perform the requested changes in the workspace using `apply_patch`, `edit_file_block`, `edit_file_lines`, or `terminal_exec`, verify the edited files, and then reply with concrete results.".into(),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    continue;
                }
                let (edited_any_file, already_verified) = self
                    .run_telemetry
                    .lock()
                    .ok()
                    .and_then(|m| {
                        m.get(&run_id)
                            .map(|t| (!t.changed_files.is_empty(), t.saw_post_edit_verify))
                    })
                    .unwrap_or((false, false));
                if auto_verify_active
                    && !matches!(step_live_mode, ExecutionMode::PlanOnly)
                    && edited_any_file
                    && !already_verified
                    && auto_verify_nudge_count == 0
                    && empty_recovery_count == 0
                    && step + 1 < max_steps
                {
                    auto_verify_nudge_count += 1;
                    let _ = self.emit_event(
                        &run_id,
                        "auto_verify_requested",
                        Some(&bot_name),
                        None,
                        "Auto-Verify: requesting post-edit verification",
                        None,
                        json!({ "auto_verify": true }),
                    );
                    msgs.push(ChatMessagePayload {
                        role: "assistant".into(),
                        content: res.content.clone(),
                        reasoning_content: res.reasoning_summary.clone(),
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    msgs.push(ChatMessagePayload {
                        role: "user".into(),
                        content: "AUTO-VERIFY CHECK: You edited workspace file(s) and have not verified them yet. Run the relevant build/test/typecheck via `terminal_exec` and/or call `verify_ui` now before delivering your final answer.".into(),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    continue;
                }
                final_text = res.content;
                break;
            }

            msgs.push(ChatMessagePayload {
                role: "assistant".into(),
                content: res.content.clone(),
                reasoning_content: res.reasoning_summary.clone(),
                content_parts: None,
                tool_call_id: None,
                tool_calls: Some(res.tool_calls.clone()),
            });

            let ws_path = if let Some(ws) = req.workspace_root.as_deref().filter(|s| !s.trim().is_empty()) {
                PathBuf::from(ws)
            } else {
                let scratch_ws = std::env::temp_dir().join("geminibots-scratch");
                let _ = std::fs::create_dir_all(&scratch_ws);
                scratch_ws
            };
            let mut canceled_mid_turn = false;
            for tc in res.tool_calls {
                executed_tool_count += 1;
                if tc.name == "update_plan" {
                    called_update_plan = true;
                } else if !matches!(
                    tc.name.as_str(),
                    "folder_tree"
                        | "glob_files"
                        | "grep_text"
                        | "read_file_range"
                        | "git_inspect"
                        | "search_skills"
                        | "load_skill"
                        | "memory_read"
                        | "mcp_list_tools"
                ) {
                    executed_action_or_write = true;
                }
                if tc.name == "computer_use" {
                    computer_plan_transitioned = true;
                }
                let sig = format!("{}:{}", tc.name, tc.arguments_json);
                let count = seen_calls.entry(sig).or_insert(0);
                *count += 1;
                if *count >= 3 {
                    msgs.push(ChatMessagePayload {
                        role: "tool".into(),
                        content: "Circuit breaker: identical tool call repeated 3 times, choose a different action.".into(),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: Some(tc.id),
                        tool_calls: None,
                    });
                    continue;
                }

                let _ = self.emit_event(
                    &run_id,
                    "tool_started",
                    Some(&bot_name),
                    None,
                    &format!("{bot_name}: running {}...", tc.name),
                    None,
                    json!({ "tool": tc.name }),
                );

                let (live_mode, live_perm) = self.get_live_policy(
                    &run_id,
                    &effective_exec_mode,
                    &effective_perm_profile,
                );
                let args_val: Value = serde_json::from_str(&tc.arguments_json).unwrap_or(json!({}));
                match self
                    .execute_tool_call_gated(
                        &run_id,
                        &bot_name,
                        &req.user_prompt,
                        &ws_path,
                        &live_mode,
                        &live_perm,
                        &req.scope_nonce,
                        &tc.name,
                        &args_val,
                        cancel_rx.clone(),
                    )
                    .await
                {
                    Ok((_out, Some(appr))) => {
                        let (w_tx, w_rx) = oneshot::channel::<bool>();
                        {
                            self.approval_waiters.lock().unwrap().insert(
                                appr.id.clone(),
                                ApprovalWaiter {
                                    run_id: run_id.clone(),
                                    tool_call_id: appr.tool_call_id.clone(),
                                    tx: w_tx,
                                },
                            );
                        }
                        let mut rx_cancel = cancel_rx.clone();
                        let approved_opt = tokio::select! {
                            res_w = w_rx => res_w.ok(),
                            _ = async {
                                while !*rx_cancel.borrow() {
                                    if rx_cancel.changed().await.is_err() {
                                        std::future::pending::<()>().await;
                                    }
                                }
                            } => None,
                        };
                        self.approval_waiters.lock().unwrap().remove(&appr.id);

                        match approved_opt {
                            Some(true) => {
                                {
                                    let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                                    conn.execute("UPDATE runs SET status = 'running' WHERE id = ?1", params![run_id])?;
                                }
                                let (exec_tc_id, exec_args_json): (String, String) = {
                                    let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                                    conn.query_row(
                                        "SELECT id, args_json FROM tool_calls WHERE id = ?1",
                                        params![appr.tool_call_id],
                                        |r| Ok((r.get(0)?, r.get(1)?)),
                                    )?
                                };
                                let parsed_exec_args: Value = serde_json::from_str(&exec_args_json).unwrap_or(json!({}));
                                match self
                                    .run_approved_tool_call_inner(
                                        &run_id,
                                        &exec_tc_id,
                                        &bot_name,
                                        &ws_path,
                                        &tc.name,
                                        &parsed_exec_args,
                                        None,
                                        cancel_rx.clone(),
                                    )
                                    .await
                                {
                                    Ok(tool_out) => {
                                        msgs.push(ChatMessagePayload {
                                            role: "tool".into(),
                                            content: tool_out,
                                            reasoning_content: None,
                                            content_parts: None,
                                            tool_call_id: Some(tc.id),
                                            tool_calls: None,
                                        });
                                    }
                                    Err(err) => {
                                        msgs.push(ChatMessagePayload {
                                            role: "tool".into(),
                                            content: format!("Approved execution error: {err}"),
                                            reasoning_content: None,
                                            content_parts: None,
                                            tool_call_id: Some(tc.id),
                                            tool_calls: None,
                                        });
                                    }
                                }
                            }
                            Some(false) => {
                                {
                                    let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                                    conn.execute("UPDATE runs SET status = 'running' WHERE id = ?1", params![run_id])?;
                                }
                                msgs.push(ChatMessagePayload {
                                    role: "tool".into(),
                                    content: "User rejected this action. Do not retry without explicit approval.".into(),
                                    reasoning_content: None,
                                    content_parts: None,
                                    tool_call_id: Some(tc.id),
                                    tool_calls: None,
                                });
                            }
                            None => {
                                pending_approval = Some(appr);
                                canceled_mid_turn = true;
                                break;
                            }
                        }
                    }
                    Ok((out, None)) => {
                        msgs.push(ChatMessagePayload {
                            role: "tool".into(),
                            content: out,
                            reasoning_content: None,
                            content_parts: None,
                            tool_call_id: Some(tc.id),
                            tool_calls: None,
                        });
                    }
                    Err(err) => {
                        msgs.push(ChatMessagePayload {
                            role: "tool".into(),
                            content: format!("Error: {err}"),
                            reasoning_content: None,
                            content_parts: None,
                            tool_call_id: Some(tc.id),
                            tool_calls: None,
                        });
                    }
                }
            }
            if canceled_mid_turn {
                break;
            }
        }

        // Guaranteed non-empty final synthesis if loop reached max_steps immediately after tool calls
        if pending_approval.is_none() && !*cancel_rx.borrow() && final_text.trim().is_empty() {
            msgs.push(ChatMessagePayload {
                role: "user".into(),
                content: "You have completed the tool calls. Provide a clear, verified summary of everything done, files modified/verified, search citations, or desktop actions completed.".into(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            });
            let run_id_syn = run_id.clone();
            let bot_syn = bot_name.clone();
            let syn_tokens = resolve_studio_model_route(&req.model_id).max_output_tokens.max(8_192);
            if let Ok(syn) = chat_completion_stream(
                &self.db,
                &req.provider_id,
                &req.model_id,
                &msgs,
                &[],
                syn_tokens,
                req.temperature,
                |delta| {
                    if let StreamDelta::Content(tok) = delta {
                        let _ = self.emit_event(&run_id_syn, "token_delta", Some(&bot_syn), None, "Response stream", None, json!({ "delta": tok }));
                    }
                },
            )
            .await
            {
                if !syn.content.trim().is_empty() {
                    final_text = syn.content;
                }
                if syn.reasoning_summary.is_some() && final_reasoning.is_none() {
                    final_reasoning = syn.reasoning_summary;
                }
                if syn.usage.is_some() {
                    final_usage = syn.usage;
                }
            }
            if final_text.trim().is_empty() {
                if let Some(ref rs) = final_reasoning {
                    final_text = rs.trim().to_string();
                } else {
                    final_text = format!(
                        "Completed {} tool operation(s). Check the live step timeline and artifacts above for exact details.",
                        executed_tool_count
                    );
                }
            }
        }

        if pending_approval.is_none() && !*cancel_rx.borrow() && auto_verify_active {
            let (has_edits, did_verify_ui, did_any_verify) = self
                .run_telemetry
                .lock()
                .ok()
                .and_then(|m| {
                    m.get(&run_id).map(|t| {
                        (
                            !t.changed_files.is_empty(),
                            t.saw_verify_ui_after_edit,
                            t.saw_post_edit_verify,
                        )
                    })
                })
                .unwrap_or((false, false, false));
            let (end_mode, end_perm) =
                self.get_live_policy(&run_id, &effective_exec_mode, &effective_perm_profile);
            if has_edits
                && !did_verify_ui
                && !matches!(end_mode, ExecutionMode::PlanOnly)
                && !matches!(end_perm, PermissionProfile::AskEveryTime)
                && self.browser_cdp.session.lock().await.is_some()
            {
                if let Ok(mut verify) = browser_cdp::run_verify_ui(
                    &self.db,
                    &self.browser_cdp,
                    None,
                    normalized_browser_profile_id.as_deref(),
                    false,
                )
                .await
                {
                    let mut frame_art: Option<String> = None;
                    if let Some(ref data_url) = verify.screenshot_data_url {
                        let raw_b64 = data_url
                            .split_once(";base64,")
                            .map(|(_, b)| b)
                            .unwrap_or(data_url.as_str());
                        use base64::Engine as _;
                        if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(raw_b64) {
                            frame_art = self.record_action_frame(
                                &run_id,
                                &bot_name,
                                Some(&verify.url),
                                "auto_verify:screenshot",
                                None,
                                None,
                                &bytes,
                            );
                        }
                    }
                    verify.screenshot_data_url = None;
                    let mut out_val = serde_json::to_value(&verify).unwrap_or(json!({}));
                    if let Some(obj) = out_val.as_object_mut() {
                        obj.insert("artifact_id".into(), json!(frame_art));
                        obj.insert("auto_verify".into(), json!(true));
                    }
                    let _ = self.emit_event(
                        &run_id,
                        "browser_verify_result",
                        Some(&bot_name),
                        None,
                        &format!(
                            "Auto-Verify {}: ok={}, console_errs={}, net_errs={}",
                            verify.url,
                            verify.ok,
                            verify.console_errors.len(),
                            verify.network_failures.len()
                        ),
                        frame_art.as_deref(),
                        out_val,
                    );
                }
            } else if has_edits {
                let _ = self.emit_event(
                    &run_id,
                    "auto_verify_check",
                    Some(&bot_name),
                    None,
                    if did_any_verify {
                        "Auto-Verify: post-edit check verified"
                    } else {
                        "Auto-Verify: post-edit check completed"
                    },
                    None,
                    json!({ "auto_verify": true, "verified_by_tool": did_any_verify }),
                );
            }
        }

        let telemetry_final = self.run_telemetry.lock().unwrap().remove(&run_id).unwrap_or_default();
        if computer_active || telemetry_final.saw_computer_use {
            let st_idle = self.desktop.set_phase("idle", "none", "Idle", Some(&bot_name));
            let _ = self.emit_event(
                &run_id,
                "computer_updated",
                Some(&bot_name),
                None,
                "Bot desktop session idle",
                None,
                json!({
                    "mode": st_idle.mode,
                    "active": st_idle.active,
                    "phase": st_idle.phase,
                    "glow_mode": st_idle.glow_mode,
                    "desktop_name": st_idle.desktop_name,
                    "visible_in_ui": st_idle.visible_in_ui,
                    "cursor_x": st_idle.cursor_x,
                    "cursor_y": st_idle.cursor_y,
                    "screen_cursor_x": st_idle.screen_cursor_x,
                    "screen_cursor_y": st_idle.screen_cursor_y,
                    "cursor_action": st_idle.cursor_action,
                    "action_badge": st_idle.action_badge,
                    "active_bot_name": st_idle.active_bot_name,
                    "mon_x": st_idle.mon_x,
                    "mon_y": st_idle.mon_y,
                    "mon_width": st_idle.mon_width,
                    "mon_height": st_idle.mon_height,
                    "mon_scale": st_idle.mon_scale,
                }),
            );
        }

        self.live_policies.lock().unwrap().remove(&run_id);
        self.cancel_flags.lock().unwrap().remove(&run_id);
        let end = Utc::now().to_rfc3339();
        let citations_val = if telemetry_final.citations.is_empty() {
            None
        } else {
            Some(Value::Array(telemetry_final.citations.clone()))
        };
        let worker_reports_val = if telemetry_final.worker_reports.is_empty() {
            None
        } else {
            Some(Value::Array(telemetry_final.worker_reports.clone()))
        };

        let mut was_canceled = *cancel_rx.borrow();
        if pending_approval.is_none() && !was_canceled {
            if ws_path_opt.is_some() && !final_text.trim().is_empty() {
                let missing_paths = verify_response_file_references(ws_path_opt, &final_text);
                if !missing_paths.is_empty() {
                    let _ = self.emit_event(
                        &run_id,
                        "hallucination_check",
                        Some(&bot_name),
                        None,
                        &format!("Unverified file path reference(s): {}", missing_paths.join(", ")),
                        None,
                        json!({ "missing_paths": missing_paths }),
                    );
                }
            }
            let updated_rows = {
                let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                let changed = conn.execute(
                    "UPDATE runs SET status='completed', partial_response=?2, ended_at=?3 WHERE id=?1 AND status != 'canceled'",
                    params![run_id, final_text, end],
                )?;
                if changed > 0 {
                    conn.execute(
                        "INSERT INTO messages(id, conversation_id, role, content, reasoning_summary, usage_json, bot_id, bot_name, worker_reports_json, citations_json, created_at) VALUES (?1,?2,'assistant',?3,?4,?5,?6,?7,?8,?9,?10)",
                        params![
                            format!("msg_{}", uuid::Uuid::new_v4().simple()),
                            req.conversation_id,
                            final_text,
                            final_reasoning,
                            final_usage.as_ref().and_then(|u| serde_json::to_string(u).ok()),
                            resolved_bot_id,
                            bot_name,
                            worker_reports_val.as_ref().and_then(|v| serde_json::to_string(v).ok()),
                            citations_val.as_ref().and_then(|v| serde_json::to_string(v).ok()),
                            end
                        ],
                    )?;
                }
                changed
            };
            if updated_rows == 0 {
                was_canceled = true;
            } else {
                if council_active && !final_text.trim().is_empty() {
                    let _ = self.emit_event(
                        &run_id,
                        "council_verdict",
                        Some(&bot_name),
                        None,
                        "Council Round 3 consensus verdict ready",
                        None,
                        json!({
                            "verdict": final_text,
                            "content": final_text,
                            "bot_id": resolved_bot_id,
                            "bot_name": bot_name,
                        }),
                    );
                }
                let _ = self.emit_event(
                    &run_id,
                    "run_completed",
                    Some(&bot_name),
                    None,
                    "Task completed",
                    None,
                    json!({
                        "content": final_text,
                        "reasoning_summary": final_reasoning,
                        "usage": final_usage,
                        "bot_id": resolved_bot_id,
                        "bot_name": bot_name,
                        "worker_reports": telemetry_final.worker_reports,
                        "citations": telemetry_final.citations,
                    }),
                );
            }
        }

        Ok(json!({
            "run_id": run_id,
            "status": if was_canceled { "canceled" } else if pending_approval.is_some() { "waiting_approval" } else { "completed" },
            "content": final_text,
            "reasoning_summary": final_reasoning,
            "usage": final_usage,
            "pending_approval": pending_approval,
            "bot_id": resolved_bot_id,
            "bot_name": bot_name,
            "worker_reports": telemetry_final.worker_reports,
            "citations": telemetry_final.citations,
        }))
    }

    pub async fn run_prompt(&self, req: StartRunRequest) -> Result<Value> {
        let run_id = format!("run_{}", uuid::Uuid::new_v4().simple());
        self.run_prompt_with_id(run_id, req).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn crash_recovery_never_double_applies_already_written_patch() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let patched_content = "export const fixed = true;\n";
        std::fs::write(ws.join("pay.ts"), patched_content).unwrap();
        let expected_sha = crate::security::sha256_bytes(patched_content.as_bytes());
        let post_map = serde_json::json!({ "pay.ts": expected_sha }).to_string();

        {
            let conn = db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute("INSERT INTO conversations(id,title,created_at,updated_at) VALUES ('c1','t',?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at) VALUES ('r1','c1',?1,'bot_builder',1,'execute','auto_approve','openrouter','m','g','s',5,'running',?2)", params![ws.to_string_lossy().to_string(), now]).unwrap();
            conn.execute("INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,post_hashes_json,side_effect_state,created_at,updated_at) VALUES ('tc1','r1','Builder','apply_patch','{\"path\":\"pay.ts\"}',?1,'executing',?2,?2)", params![post_map, now]).unwrap();
        }

        let rm = RunManager::new(db.clone());
        let items = rm.reconcile_interrupted_runs().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].state, "applied");
        assert_eq!(std::fs::read_to_string(ws.join("pay.ts")).unwrap(), patched_content);
    }

    #[test]
    fn detect_computer_use_intent_respects_explicit_and_os_only() {
        assert!(detect_computer_use_intent("any prompt", true));
        assert!(detect_computer_use_intent("/computer click start", false));
        assert!(detect_computer_use_intent("Robloxni och", false));
        assert!(detect_computer_use_intent("open notepad and write hi", false));
        assert!(detect_computer_use_intent("Open VS Code please", false));
        assert!(detect_computer_use_intent("click button on screen", false));
        assert!(detect_computer_use_intent("take a screenshot please", false));
        assert!(detect_computer_use_intent("what is on my screen?", false));
        assert!(detect_computer_use_intent("ekranimda nima bor?", false));

        assert!(!detect_computer_use_intent("fix button color in React", false));
        assert!(!detect_computer_use_intent("open PR in git repository", false));
        assert!(!detect_computer_use_intent("pochta va roblox haqida yoz", false));
        assert!(!detect_computer_use_intent("unix epoch timestamp va edge case", false));
        assert!(!detect_computer_use_intent("add onClick handler to component", false));
        assert!(!detect_computer_use_intent("ekran CSS grid responsive layout", false));
        assert!(!detect_computer_use_intent("hello how are you", false));

        assert!(has_slash_cmd("/plan fix auth", "/plan"));
        assert!(!has_slash_cmd("/plan_extra fix auth", "/plan"));
    }

    #[test]
    fn pre_edit_snapshot_and_memory_brain_sections() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("app.ts"), "export const v = 1;\n").unwrap();

        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO conversations(id,title,created_at,updated_at) VALUES ('c1','t',?1,?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m1','c1','user','edit app.ts',?1)",
                params![now],
            )
            .unwrap();
        }

        let snap_id = record_pre_edit_snapshot(
            &db,
            None,
            Some("c1"),
            Some("m1"),
            &ws,
            "app.ts",
        )
        .unwrap();
        assert!(snap_id.starts_with("snap_"));

        let (_id1, _k1) = save_learn_rule(&db, "global", "Always use strict TypeScript").unwrap();
        let ws_scope = format!("workspace:{}", ws.to_string_lossy());
        let (_id2, _k2) = save_learn_rule(&db, &ws_scope, "Run vitest before finishing").unwrap();

        let sections = load_memory_brain_sections(&db, Some(&ws.to_string_lossy()));
        let joined = sections.join("\n");
        assert!(joined.contains("Always use strict TypeScript"));
        assert!(joined.contains("Run vitest before finishing"));
    }

    #[test]
    fn combined_slash_commands_and_learn_extraction() {
        let prompt = "/plan /goal /browser /boost /teamwork /swarm Build checkout flow cleanly";
        assert!(has_slash_cmd(prompt, "/plan"));
        assert!(has_slash_cmd(prompt, "/goal"));
        assert!(has_slash_cmd(prompt, "/browser"));
        assert!(has_slash_cmd(prompt, "/boost"));
        assert!(has_slash_cmd(prompt, "/teamwork"));
        assert!(has_slash_cmd(prompt, "/swarm"));
        assert!(!has_slash_cmd(prompt, "/council"));
        assert!(!has_slash_cmd("https://example.com/plan/v2", "/plan"));
        assert_eq!(
            extract_slash_learn_body("  /learn   Always verify cargo test  "),
            Some("Always verify cargo test".to_string())
        );
        assert_eq!(
            extract_slash_learn_body("/learn: global: concise replies"),
            Some("global: concise replies".to_string())
        );
        assert_eq!(extract_slash_learn_body("/learn\n"), Some(String::new()));
    }

    #[test]
    fn workspace_rules_and_case_insensitive_system_prompt() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let ws = dir.path().join("MyProj");
        std::fs::create_dir_all(ws.join(".geminibots")).unwrap();
        std::fs::write(
            ws.join(".geminibots").join("rules.md"),
            "Use pure Rust and run cargo test always.\n",
        )
        .unwrap();

        let (rel, body) = load_workspace_rules_markdown(Some(&ws.to_string_lossy())).unwrap();
        assert_eq!(rel, ".geminibots/rules.md");
        assert!(body.contains("pure Rust"));

        {
            let conn = db.conn.lock().unwrap();
            let upper_scope = format!("workspace:{}", ws.to_string_lossy().to_uppercase());
            conn.execute(
                "INSERT INTO settings(scope, key, value, updated_at) VALUES (?1,'system_prompt','WS Custom Sys','2026-01-01T00:00:00Z')",
                params![upper_scope],
            )
            .unwrap();
        }
        let sys = load_workspace_system_prompt(&db, Some(&ws.to_string_lossy()));
        assert_eq!(sys, "WS Custom Sys");
    }

    #[test]
    fn context_tags_and_compaction_preserves_tool_pairs() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let ws = dir.path().join("ws_tags");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src").join("auth.ts"), "export const token = true;\n").unwrap();

        let rm = RunManager::new(db);
        let ws_str = ws.to_string_lossy().to_string();
        rm.record_workspace_error(Some(&ws_str), "terminal", "cargo test", "error[E0425]: foo");

        let bots: HashSet<String> = ["atlas", "gemini"].iter().map(|s| s.to_string()).collect();
        let resolved = rm.resolve_prompt_context_tags(
            Some(&ws),
            "Hey @Atlas please inspect @src/auth.ts and @errors",
            &bots,
        );
        assert!(resolved.contains("export const token = true;"));
        assert!(resolved.contains("error[E0425]: foo"));
        assert!(!resolved.contains("[Context @Atlas"));

        let msgs = vec![
            ChatMessagePayload {
                role: "system".into(),
                content: "SYS".into(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            },
            ChatMessagePayload {
                role: "user".into(),
                content: "First question".into(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            },
            ChatMessagePayload {
                role: "assistant".into(),
                content: "Old reply".into(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            },
            ChatMessagePayload {
                role: "user".into(),
                content: "Check pay.ts".into(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            },
            ChatMessagePayload {
                role: "assistant".into(),
                content: String::new(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: Some(vec![crate::providers::ToolCallSpec {
                    id: "tc_1".into(),
                    name: "read_file_range".into(),
                    arguments_json: "{}".into(),
                }]),
            },
            ChatMessagePayload {
                role: "tool".into(),
                content: "line 1".into(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: Some("tc_1".into()),
                tool_calls: None,
            },
        ];
        let compacted = rebuild_compacted_messages(&msgs, "{\"goal\":\"test\"}");
        assert_eq!(compacted[0].role, "system");
        assert_eq!(compacted[1].role, "system");
        assert_eq!(compacted[2].role, "user");
        assert_eq!(compacted[2].content, "Check pay.ts");
        assert_eq!(compacted[3].role, "assistant");
        assert!(compacted[3].tool_calls.is_some());
        assert_eq!(compacted[4].role, "tool");
        assert_eq!(compacted[4].tool_call_id.as_deref(), Some("tc_1"));
    }

    #[tokio::test]
    async fn plain_remote_http_triggers_approval_precanceled_skips_and_plan_syncs_db() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let rm = RunManager::with_dirs(
            db.clone(),
            PathBuf::from(env!("CARGO_MANIFEST_DIR")),
            dir.path().join("skills"),
        );

        // 1. Plain remote HTTP browser_run must require explicit approval (not hard-error on string mismatch)
        {
            let conn = db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,created_at,updated_at) VALUES ('c_http_gate','t',?1,?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                 VALUES ('run_http_gate','c_http_gate',?1,'bot_gemini',1,'execute','full_access','openrouter','m','inspect page','s',5,'running',?2)",
                params![ws.to_string_lossy().to_string(), now],
            )
            .unwrap();
        }
        let (_tx_c, rx_c) = watch::channel(false);
        let res = rm
            .execute_tool_call_gated(
                "run_http_gate",
                "Gemini",
                "inspect page",
                &ws,
                &ExecutionMode::Execute,
                &PermissionProfile::FullAccess,
                "nonce-1",
                "browser_run",
                &json!({
                    "allowed_origins": ["http://example.com"],
                    "steps": [{ "action": "goto", "url": "http://example.com/status" }],
                    "confirmed": false
                }),
                rx_c,
            )
            .await
            .expect("plain remote HTTP should return approval request rather than Err");
        assert!(
            res.1.is_some(),
            "plain remote HTTP must trigger GateDecision::RequireApproval"
        );

        // 2. Pre-canceled queued run skips execution without invoking LLM and cleans up maps
        {
            let conn = db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,created_at,updated_at) VALUES ('c_pre','t',?1,?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                 VALUES ('run_pre_cancel','c_pre',?1,'bot_gemini',1,'execute','auto_approve','openrouter','bad-model','g','s',5,'canceled',?2)",
                params![ws.to_string_lossy().to_string(), now],
            )
            .unwrap();
        }
        let pre_res = rm
            .run_prompt_with_id(
                "run_pre_cancel".into(),
                StartRunRequest {
                    conversation_id: "c_pre".into(),
                    workspace_root: Some(ws.to_string_lossy().to_string()),
                    bot_id: "bot_gemini".into(),
                    execution_mode: ExecutionMode::Execute,
                    permission_profile: PermissionProfile::AutoApprove,
                    provider_id: "openrouter".into(),
                    model_id: "bad-model".into(),
                    user_prompt: "do work".into(),
                    max_cost_usd: None,
                    max_steps: Some(4),
                    scope_nonce: "nonce-1".into(),
                    explicit_external_grant: None,
                    attachments: Vec::new(),
                    temperature: None,
                    max_tokens: None,
                    reasoning_effort: None,
                    goal_mode: false,
                    boost_mode: false,
                    teamwork_mode: false,
                    swarm_mode: false,
                    browser_mode: false,
                    computer_mode: false,
                    council_mode: false,
                    nightshift_mode: false,
                    existing_user_msg_id: None,
                    browser_profile_id: None,
                    auto_verify: None,
                    queue_if_busy: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(pre_res["status"], "canceled");
        assert!(!rm.cancel_flags.lock().unwrap().contains_key("run_pre_cancel"));
        assert!(!rm.live_policies.lock().unwrap().contains_key("run_pre_cancel"));
        assert!(!rm.run_telemetry.lock().unwrap().contains_key("run_pre_cancel"));

        // 3. Pre-inserted async 'execute' run with `/plan` updates DB execution_mode to 'plan_only'
        {
            let conn = db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                 VALUES ('run_plan_sync','c_pre',?1,'bot_gemini',1,'execute','auto_approve','openrouter','bad-model','g','s',10,'running',?2)",
                params![ws.to_string_lossy().to_string(), now],
            )
            .unwrap();
        }
        let plan_res = rm
            .run_prompt_with_id(
                "run_plan_sync".into(),
                StartRunRequest {
                    conversation_id: "c_pre".into(),
                    workspace_root: Some(ws.to_string_lossy().to_string()),
                    bot_id: "bot_gemini".into(),
                    execution_mode: ExecutionMode::Execute,
                    permission_profile: PermissionProfile::AutoApprove,
                    provider_id: "openrouter".into(),
                    model_id: "bad-model".into(),
                    user_prompt: "/plan /learn check plan sync".into(),
                    max_cost_usd: None,
                    max_steps: Some(28),
                    scope_nonce: "nonce-1".into(),
                    explicit_external_grant: None,
                    attachments: Vec::new(),
                    temperature: None,
                    max_tokens: None,
                    reasoning_effort: None,
                    goal_mode: false,
                    boost_mode: false,
                    teamwork_mode: false,
                    swarm_mode: false,
                    browser_mode: false,
                    computer_mode: false,
                    council_mode: false,
                    nightshift_mode: false,
                    existing_user_msg_id: None,
                    browser_profile_id: None,
                    auto_verify: None,
                    queue_if_busy: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(plan_res["status"], "completed");
        let db_mode: String = db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT execution_mode FROM runs WHERE id = 'run_plan_sync'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(db_mode, "plan_only");
    }

    #[tokio::test]
    async fn action_frame_bounds_url_and_browser_run_profile_lock_guard_work() {
        use axum::{routing::get, Json, Router};

        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let skills_dir = dir.path().join("skills");
        let rt_dir = dir.path().join("rt");
        let worker_dir = rt_dir.join("browser-worker");
        std::fs::create_dir_all(&worker_dir).unwrap();

        let captured_req_path = dir.path().join("captured_worker_req.json");
        let mock_worker = format!(
            r#"import fs from 'node:fs';
import path from 'node:path';
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
fs.writeFileSync({cap_path}, JSON.stringify(req));
fs.mkdirSync(req.artifact_dir, {{ recursive: true }});
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const s0 = path.join(req.artifact_dir, req.context_id + '_shot_0.png');
const s1 = path.join(req.artifact_dir, req.context_id + '_shot_1.png');
fs.writeFileSync(s0, png);
fs.writeFileSync(s1, png);
process.stdout.write(JSON.stringify({{
  ok: true,
  context_id: req.context_id,
  final_url: 'http://127.0.0.1:3000/app',
  failed_step: null,
  failure_locator: null,
  failure_reason: null,
  screenshot_path: s1,
  screenshot_paths: [s0, s1],
  trace_path: null,
  accessibility_snapshot: null,
  extracted_text: 'ok',
  extracted_links: [],
  console_errors: [],
  network_failures: [],
  cookies_redacted: true,
  step_logs: ['shot0', 'shot1']
}}));
"#,
            cap_path = serde_json::to_string(&captured_req_path.to_string_lossy().to_string()).unwrap()
        );
        std::fs::write(worker_dir.join("index.mjs"), mock_worker).unwrap();

        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let rm = RunManager::with_dirs(db.clone(), rt_dir, skills_dir);

        {
            let conn = db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,created_at,updated_at) VALUES ('c_af','af',?1,?1)",
                params![now],
            )
            .unwrap();
            for rid in ["run_af_cap", "run_af_br"] {
                conn.execute(
                    "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                     VALUES (?1,'c_af',?2,'bot_gemini',1,'execute','auto_approve','openrouter','m','g','s',10,'running',?3)",
                    params![rid, ws.to_string_lossy().to_string(), now],
                )
                .unwrap();
            }
        }

        // 1. Verify action_frame cap (40 frames/run) and url: "/api/artifacts/{id}/raw"
        let fake_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let mut produced = Vec::new();
        for i in 0..45 {
            if let Some(aid) = rm.record_action_frame(
                "run_af_cap",
                "Gemini",
                Some("http://127.0.0.1:3000"),
                &format!("step_{i}"),
                Some(i as i32),
                Some(i as i32),
                fake_png,
            ) {
                produced.push(aid);
            }
        }
        assert_eq!(produced.len(), 40, "action_frame emissions must cap at 40 per run");

        {
            let conn = db.conn.lock().unwrap();
            let art_cnt: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM artifacts WHERE run_id = 'run_af_cap' AND kind = 'action_frame'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(art_cnt, 40);
            let mut ev_stmt = conn
                .prepare("SELECT artifact_id, payload_json FROM run_events WHERE run_id = 'run_af_cap' AND kind = 'action_frame'")
                .unwrap();
            let ev_rows: Vec<(String, String)> = ev_stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .filter_map(Result::ok)
                .collect();
            assert_eq!(ev_rows.len(), 40);
            for (aid, p_str) in ev_rows {
                let pv: Value = serde_json::from_str(&p_str).unwrap();
                assert_eq!(pv["url"], format!("/api/artifacts/{aid}/raw"));
                assert_eq!(pv["page_url"], "http://127.0.0.1:3000");
            }
        }

        // 2. Verify run default browser_profile_id + multi-screenshot browser_run + BrowserCdpManager lock guard
        let personal_dir = browser_cdp::list_browser_profiles(&db)
            .unwrap()
            .into_iter()
            .find(|p| p.id == "prof_personal")
            .unwrap()
            .user_data_dir;

        {
            let mut tm = rm.run_telemetry.lock().unwrap();
            tm.insert(
                "run_af_br".into(),
                RunTelemetry {
                    browser_profile_id: Some("prof_personal".into()),
                    ..Default::default()
                },
            );
        }

        let (_tx_c, rx_c) = watch::channel(false);
        let (out1, appr1) = rm
            .execute_tool_call_gated(
                "run_af_br",
                "Gemini",
                "inspect local page",
                &ws,
                &ExecutionMode::Execute,
                &PermissionProfile::AutoApprove,
                "nonce-af",
                "browser_run",
                &json!({
                    "allowed_origins": ["http://127.0.0.1:3000"],
                    "steps": [
                        { "action": "open", "url": "http://127.0.0.1:3000/app" },
                        { "action": "screenshot" },
                        { "action": "screenshot" }
                    ]
                }),
                rx_c.clone(),
            )
            .await
            .unwrap();
        assert!(appr1.is_none());
        assert!(out1.contains("shot1"));

        let req1: Value = serde_json::from_str(&std::fs::read_to_string(&captured_req_path).unwrap()).unwrap();
        assert_eq!(req1["profile_id"], "prof_personal");
        assert_eq!(req1["profile_dir"], personal_dir);
        assert!(req1["cdp_url"].is_null());

        // Both screenshots from browser_run must emit action_frame events with /api/artifacts/{id}/raw
        {
            let conn = db.conn.lock().unwrap();
            let br_frames: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM run_events WHERE run_id = 'run_af_br' AND kind = 'action_frame'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(br_frames, 2, "Expected 2 action_frame events from 2 browser_run screenshots");
        }

        // Now simulate BrowserCdpManager holding prof_personal open on a live CDP port -> browser_run MUST attach via cdp_url & NOT pass profile_dir!
        let mock_cdp = Router::new().route(
            "/json/version",
            get(|| async { Json(json!({ "Browser": "Chrome/130.0" })) }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdp_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_cdp).await;
        });
        {
            let mut guard = rm.browser_cdp.session.lock().await;
            *guard = Some(browser_cdp::ActiveCdpBrowserSession {
                profile_id: "prof_personal".into(),
                profile_dir: PathBuf::from(&personal_dir),
                port: cdp_port,
                pid: 9876,
                spawned_by_us: true,
                ws_url: format!("ws://127.0.0.1:{cdp_port}/devtools/page/1"),
                current_url: "http://127.0.0.1:3000".into(),
                current_title: "App".into(),
                window_hwnd: None,
                side_by_side: false,
            });
        }

        let (_out2, appr2) = rm
            .execute_tool_call_gated(
                "run_af_br",
                "Gemini",
                "re-check local page",
                &ws,
                &ExecutionMode::Execute,
                &PermissionProfile::AutoApprove,
                "nonce-af",
                "browser_run",
                &json!({
                    "allowed_origins": ["http://127.0.0.1:3000"],
                    "steps": [
                        { "action": "open", "url": "http://127.0.0.1:3000/app" },
                        { "action": "screenshot" }
                    ]
                }),
                rx_c,
            )
            .await
            .unwrap();
        assert!(appr2.is_none());

        let req2: Value = serde_json::from_str(&std::fs::read_to_string(&captured_req_path).unwrap()).unwrap();
        assert!(req2["profile_dir"].is_null(), "Locked profile_dir must NOT be passed when BrowserCdpManager holds it open: {req2}");
        assert_eq!(req2["cdp_url"], format!("http://127.0.0.1:{cdp_port}"));
    }
}

pub fn rebuild_compacted_messages(msgs: &[ChatMessagePayload], cp_json: &str) -> Vec<ChatMessagePayload> {
    if msgs.is_empty() {
        return Vec::new();
    }
    let sys_msg = msgs[0].clone();
    let cp_msg = ChatMessagePayload {
        role: "system".into(),
        content: format!("Compacted conversation checkpoint:\n{cp_json}"),
        reasoning_content: None,
        content_parts: None,
        tool_call_id: None,
        tool_calls: None,
    };
    let rest = &msgs[1..];
    let last_user_pos = rest.iter().rposition(|m| m.role == "user");
    let mut rebuilt = vec![sys_msg, cp_msg];
    if let Some(u_idx) = last_user_pos {
        let user_msg = rest[u_idx].clone();
        rebuilt.push(user_msg);
        let tail = &rest[u_idx + 1..];
        if !tail.is_empty() {
            // Find the start of the trailing atomic unit inside `tail` so tool_calls/tool pairs stay intact.
            let mut unit_starts: Vec<usize> = Vec::new();
            let mut i = 0usize;
            while i < tail.len() {
                unit_starts.push(i);
                if tail[i].role == "assistant"
                    && tail[i].tool_calls.as_ref().is_some_and(|v| !v.is_empty())
                {
                    i += 1;
                    while i < tail.len() && tail[i].role == "tool" {
                        i += 1;
                    }
                } else {
                    i += 1;
                }
            }
            if let Some(&last_unit_start) = unit_starts.last() {
                if tail[last_unit_start].role != "tool" {
                    rebuilt.extend_from_slice(&tail[last_unit_start..]);
                }
            }
        }
    } else if let Some(last) = rest.last() {
        if last.role != "tool" {
            rebuilt.push(last.clone());
        }
    }
    rebuilt
}
