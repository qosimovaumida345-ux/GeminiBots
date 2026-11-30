use crate::approvals::{
    collect_file_hashes, compute_approval_hash, create_pending_approval, evaluate_permission_matrix,
    is_action_denied, GateDecision, ToolActionClass,
};
use crate::browser::{run_isolated_browser_session, BrowserRunRequest, BrowserStepAction};
use crate::computer_use::BotDesktopManager;
use crate::context::{
    compact_conversation, compute_context_breakdown, store_text_artifact, CompactableTurn,
};
use crate::db::Database;
use crate::extensions::{
    ensure_starter_skills, load_skill_detail, scan_skills, search_skills_ranked, McpClient,
    SkillMetadata,
};
use crate::free_apis::{call_public_api, search_free_apis};
use crate::models::{
    ApprovalRequestPayload, BotProfile, ExecutionMode, PermissionProfile, RunEvent, RunStatus,
};
use crate::orchestrator::{list_all_bots, resolve_bot_for_target, TaskScheduler, WorkerTaskSpec};
use crate::providers::{
    chat_completion_stream, explain_images_with_vision_model, model_supports_vision,
    resolve_studio_model_route, ChatMessagePayload, StreamDelta, ToolDefinition,
};
use crate::search::search_and_verify;
use crate::security::{dunce_canonicalize, resolve_within_workspace, sha256_bytes, sha256_file};
use crate::tools::{
    apply_patch, build_folder_tree, check_pre_tool_hooks, delete_workspace_file, git_inspect,
    glob_files, grep_text, prepare_block_edit, prepare_line_range_edit, prepare_patch,
    read_file_range, revert_patch_preserving_user_edits, run_terminal_command,
    verify_response_file_references, TerminalRunSpec,
};
use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, oneshot, watch};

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

fn has_slash_cmd(lower_trimmed: &str, cmd: &str) -> bool {
    if lower_trimmed == cmd {
        return true;
    }
    if let Some(rest) = lower_trimmed.strip_prefix(cmd) {
        return rest
            .chars()
            .next()
            .is_some_and(|c| !c.is_alphanumeric() && c != '_' && c != '-');
    }
    false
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
}

pub struct ApprovalWaiter {
    pub run_id: String,
    pub tool_call_id: String,
    pub tx: oneshot::Sender<bool>,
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
    pub live_policies: Arc<Mutex<HashMap<String, (ExecutionMode, PermissionProfile)>>>,
    pub run_telemetry: Arc<Mutex<HashMap<String, RunTelemetry>>>,
    pub runtime_dir: PathBuf,
    pub global_skills_dir: PathBuf,
    pub desktop: Arc<BotDesktopManager>,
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
        let (tx, _) = broadcast::channel(1024);
        let desktop = Arc::new(BotDesktopManager::new(runtime_dir.clone()));
        Self {
            db,
            event_bus: tx,
            cancel_flags: Arc::new(Mutex::new(HashMap::new())),
            approval_waiters: Arc::new(Mutex::new(HashMap::new())),
            live_policies: Arc::new(Mutex::new(HashMap::new())),
            run_telemetry: Arc::new(Mutex::new(HashMap::new())),
            runtime_dir,
            global_skills_dir,
            desktop,
        }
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
            "UPDATE runs SET status = 'interrupted', ended_at = COALESCE(ended_at, ?1) WHERE status IN ('running', 'queued', 'retrying')",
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
            if tool_name == "apply_patch" || tool_name == "edit_file_block" {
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
                description: "Run an isolated Playwright BrowserContext to search the web, open HTTPS pages, read DOM/accessibility trees, click, type, and take screenshots".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "allowed_origins": { "type": "array", "items": { "type": "string" } },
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
                name: "computer_use".into(),
                description: "Operate the live Windows Desktop and real visible browser with visible animated Blue click-through overlay cursor. Supports discover_apps (Start Menu, Desktop shortcuts, Roblox, Registry App Paths, PATH), capture_screen (live monitor/window screenshot), launch_app, attach_window, list_windows, open_url, search_web, snapshot, move_cursor, click, double_click, right_click, type_text, set_text, press_key, hotkey, scroll, close. Pass desktop=true + screen_x/screen_y to click anywhere on the real desktop screen.".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "mode": { "type": "string", "enum": ["win32_desktop", "browser"] },
                        "action": { "type": "string", "enum": ["discover_apps", "capture_screen", "launch_app", "attach_window", "list_windows", "open_url", "search_web", "snapshot", "move_cursor", "click", "double_click", "right_click", "type_text", "set_text", "press_key", "hotkey", "scroll", "close"] },
                        "url": { "type": "string" },
                        "query": { "type": "string" },
                        "app": { "type": "string" },
                        "arg": { "type": "string" },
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
                name: "mcp_call".into(),
                description: "Invoke a tool on a connected local stdio or remote Streamable HTTP MCP server".into(),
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
        ];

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
        check_pre_tool_hooks(tool_name, args)?;

        let args_str = args.to_string();
        if is_action_denied(&self.db, run_id, tool_name, &args_str) {
            return Err(anyhow!(
                "This action ({tool_name}) was rejected earlier; cannot repeat without new user approval"
            ));
        }

        let is_read_only_api = tool_name == "free_api_request"
            && args
                .get("method")
                .and_then(|v| v.as_str())
                .unwrap_or("GET")
                .eq_ignore_ascii_case("GET");
        let is_read_only_browser = (tool_name == "browser_run" || tool_name == "browser_step")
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
                    | "close"
            );

        let class = match tool_name {
            "folder_tree" | "glob_files" | "grep_text" | "read_file_range" | "git_inspect"
            | "web_search" | "free_api_search" | "search_skills" | "load_skill" | "update_plan"
            | "memory_read" | "memory_save" | "delegate_subagents" => ToolActionClass::WorkspaceRead,
            "free_api_request" if is_read_only_api => ToolActionClass::WorkspaceRead,
            "browser_run" | "browser_step" if is_read_only_browser => ToolActionClass::WorkspaceRead,
            "computer_use" if is_read_only_computer => ToolActionClass::WorkspaceRead,
            "apply_patch" | "edit_file_block" | "edit_file_lines" | "revert_patch" | "delete_file" => {
                ToolActionClass::WorkspacePatch
            }
            "terminal_exec" => ToolActionClass::TerminalTestOrBuild,
            "browser_run" | "browser_step" | "computer_use" | "free_api_request" => {
                ToolActionClass::BrowserLocalTest
            }
            "mcp_call" => ToolActionClass::ExternalPaidOrRelease,
            _ => ToolActionClass::ExternalPaidOrRelease,
        };

        let is_allowlisted_test = if tool_name == "terminal_exec" {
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

        let decision = evaluate_permission_matrix(
            mode,
            profile,
            &class,
            true,
            is_allowlisted_test,
            true,
            false,
        );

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
                let req = create_pending_approval(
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
                    args.get("server_name").and_then(|v| v.as_str()).map(String::from),
                    None,
                    scope_nonce,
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
            if !worker_provider.trim().is_empty() && bot.id != caller_bot_id {
                let sys = format!(
                    "{}\n\nYou are '{}' working collaboratively as a teammate bot inside Gemini Bots Studio (pinged by '{}').\nFocus solely on the delegated sub-task and return a clear, factual engineering report back to the coordinator bot.",
                    bot.system_prompt, bot.name, caller_bot_name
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
                for _wstep in 0..5 {
                    let resp = chat_completion_stream(
                        &db,
                        &worker_provider,
                        &worker_model,
                        &w_msgs,
                        &worker_tools,
                        16_384,
                        None,
                        |_| {},
                    )
                    .await;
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
                if report_text.trim().is_empty() && !evidence_notes.is_empty() {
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
                    post_map.insert(path.to_string(), Some(expected_post_sha));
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
                    let _ = record_pre_edit_snapshot(
                        &self.db,
                        Some(run_id),
                        None,
                        None,
                        workspace_root,
                        path,
                    );
                    let new_sha = apply_patch(workspace_root, path, base.as_deref(), &new_c)?;
                    let _ = self.emit_event(
                        run_id,
                        "file_changed",
                        Some(bot_name),
                        Some(tc_id),
                        &format!(
                            "Updated file: {} (+{} / -{})",
                            prop.relative_path, prop.added_lines, prop.removed_lines
                        ),
                        None,
                        json!({
                            "path": prop.relative_path,
                            "unified_diff": prop.unified_diff,
                            "added_lines": prop.added_lines,
                            "removed_lines": prop.removed_lines,
                            "content": new_c,
                        }),
                    );
                    (format!("Patch applied ({path}, sha256={new_sha})"), None, Some(post_map))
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
                    let _ = record_pre_edit_snapshot(
                        &self.db,
                        Some(run_id),
                        None,
                        None,
                        workspace_root,
                        path,
                    );
                    let rel = delete_workspace_file(workspace_root, path)?;
                    let _ = self.emit_event(
                        run_id,
                        "file_deleted",
                        Some(bot_name),
                        Some(tc_id),
                        &format!("Deleted file: {rel}"),
                        None,
                        json!({ "path": rel }),
                    );
                    (format!("Deleted file: {rel}"), None, None)
                }
                "git_inspect" => {
                    let sub = args.get("subcommand").and_then(|v| v.as_str()).unwrap_or("status");
                    let out = git_inspect(workspace_root, sub).await?;
                    (out, None, None)
                }
                "terminal_exec" => {
                    let spec = TerminalRunSpec {
                        executable: args.get("executable").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        args: args
                            .get("args")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                            .unwrap_or_default(),
                        cwd_relative: args.get("cwd").and_then(|v| v.as_str()).map(String::from),
                        timeout_ms: args.get("timeout_ms").and_then(|v| v.as_u64()).unwrap_or(30_000),
                        env: BTreeMap::new(),
                    };
                    let res = run_terminal_command(workspace_root, spec, cancel_rx).await?;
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
                    let provider_id = self
                        .run_telemetry
                        .lock()
                        .ok()
                        .and_then(|mut m| {
                            let t = m.entry(run_id.to_string()).or_default();
                            t.saw_computer_use = true;
                            if t.provider_id.is_empty() {
                                None
                            } else {
                                Some(t.provider_id.clone())
                            }
                        })
                        .unwrap_or_default();
                    if action_name == "close" {
                        let _ = self.desktop.set_phase("idle", "none", "Closing desktop overlay", Some(bot_name));
                    } else {
                        let req_phase = args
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
                    let st = self.desktop.execute_action(args).await?;
                    let mut visual_analysis: Option<String> = None;
                    if let Some(ref data_url) = st.screenshot_data_url {
                        let wants_vision = matches!(
                            action_name,
                            "capture_screen" | "snapshot" | "launch_app" | "attach_window" | "click" | "double_click" | "type_text" | "set_text" | "open_url" | "search_web"
                        );
                        if wants_vision
                            && (provider_id == "gemini_studio" || crate::google_auth::has_cloud_or_google_auth(&self.db))
                        {
                            if let Ok(desc) = explain_images_with_vision_model(
                                &self.db,
                                &[("computer_screen.png".to_string(), data_url.clone())],
                                &format!(
                                    "Describe the active window, focused UI control, readable text inside editor/boxes, and clickable controls after action '{}'. Be brief and factual.",
                                    action_name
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
                        None,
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
                        }),
                    );
                    let mut concise = serde_json::to_value(&st)?;
                    if let Some(map) = concise.as_object_mut() {
                        map.insert("has_screenshot".into(), json!(st.screenshot_data_url.is_some()));
                        map.remove("screenshot_data_url");
                        if let Some(va) = visual_analysis {
                            map.insert("visual_analysis".into(), json!(va));
                        }
                    }
                    (serde_json::to_string_pretty(&concise)?, None, None)
                }
                "browser_run" => {
                    let steps: Vec<BrowserStepAction> = serde_json::from_value(
                        args.get("steps").cloned().unwrap_or(json!([])),
                    )?;
                    let origins: Vec<String> = serde_json::from_value(
                        args.get("allowed_origins").cloned().unwrap_or(json!([])),
                    )?;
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
                        },
                    )
                    .await?;
                    (serde_json::to_string_pretty(&report)?, None, None)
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
                "mcp_call" => {
                    let srv_name = args.get("server_name").and_then(|v| v.as_str()).unwrap_or("");
                    let mcp_tool = args.get("tool_name").and_then(|v| v.as_str()).unwrap_or("");
                    let mcp_args = args.get("arguments").cloned().unwrap_or(json!({}));
                    let (transport, cmd_or_url, srv_args_json): (String, String, String) = {
                        let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                        conn.query_row(
                            "SELECT transport, command_or_url, args_json FROM mcp_servers WHERE name = ?1 OR id = ?1 LIMIT 1",
                            params![srv_name],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )?
                    };
                    let srv_args: Vec<String> = serde_json::from_str(&srv_args_json).unwrap_or_default();
                    let (_tools, res) = if transport == "stdio" {
                        McpClient::stdio_list_and_call(
                            &cmd_or_url,
                            &srv_args,
                            &BTreeMap::new(),
                            Some((mcp_tool, mcp_args)),
                            15_000,
                        )
                        .await?
                    } else {
                        McpClient::streamable_http_list_and_call(
                            &cmd_or_url,
                            None,
                            Some((mcp_tool, mcp_args)),
                            15_000,
                        )
                        .await?
                    };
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
                "delegate_subagents" => {
                    let raw_tasks = args.get("tasks").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                    let scheduler = TaskScheduler::new(3);
                    let mut specs = Vec::new();
                    let mut resolved_bots: HashMap<String, Option<BotProfile>> = HashMap::new();
                    for (idx, item) in raw_tasks.iter().take(6).enumerate() {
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
                        let t_goal = item.get("goal").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let files: Vec<String> = item
                            .get("target_files")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                            .unwrap_or_default();
                        let task_id = format!("sub_{}_{idx}", &tc_id[..6.min(tc_id.len())]);
                        resolved_bots.insert(task_id.clone(), matched_bot);
                        specs.push(WorkerTaskSpec {
                            id: task_id,
                            bot_slug: slug,
                            goal: t_goal,
                            target_files: files,
                            depends_on: vec![],
                            retryable: true,
                            evidence: vec![],
                            deadline_ms: 20_000,
                        });
                    }

                    let (provider_id, model_id, caller_bot_id, caller_bot_name) = self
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
                                )
                            })
                        })
                        .unwrap_or_else(|| (String::new(), String::new(), String::new(), bot_name.to_string()));

                    let mut completed_ids = HashSet::new();
                    let mut results = Vec::new();
                    let mut remaining_rounds = 0;
                    while completed_ids.len() < specs.len() && remaining_rounds < 6 {
                        remaining_rounds += 1;
                        if *cancel_rx.borrow() {
                            return Err(anyhow!("Subagent delegation canceled"));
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
                            let _ = self.emit_event(
                                run_id,
                                "subagent_started",
                                Some(&w_name),
                                Some(tc_id),
                                &format!("{} started: {}", w_name, w.goal),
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
                            join_set.spawn(async move {
                                let out = Self::execute_worker_bot_task(
                                    db_c,
                                    ws_c,
                                    prov_c,
                                    mod_c,
                                    caller_c,
                                    caller_name_c,
                                    worker_bot,
                                    w.clone(),
                                )
                                .await;
                                (w.id, w_name, out)
                            });
                        }
                        while let Some(joined) = join_set.join_next().await {
                            if let Ok((tid, w_name, worker_out)) = joined {
                                completed_ids.insert(tid);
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
                        }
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
            let m_clone = m.clone();
            round1_set.spawn(async move {
                let sys = format!(
                    "{}\nYou are participating in Round 1 of a multi-bot Council deliberation. Give a sharp, concise independent position (under 350 words) without tool calls.{ws_c}",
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
                let m_idx = *idx;
                let m_id = bot_id.clone();
                let m_slug = slug.clone();
                let m_name = name.clone();
                round2_set.spawn(async move {
                    let sys = format!(
                        "{persona}\nYou are in Round 2 (Peer Critique) of the Studio Council. Briefly point out strengths, blind spots, risks, or disagreements in your peers' drafts (under 250 words)."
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
        let now = Utc::now().to_rfc3339();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            self.cancel_flags.lock().unwrap().insert(run_id.clone(), cancel_tx);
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

        let ws_sys: String = if let Some(ws) = &req.workspace_root {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.query_row(
                "SELECT value FROM settings WHERE scope=?1 AND key='system_prompt'",
                params![format!("workspace:{ws}")],
                |r| r.get(0),
            )
            .unwrap_or_default()
        } else {
            String::new()
        };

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

        if let Ok(all_bots) = list_all_bots(&self.db) {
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
                    "Studio Team Bots Available for Ping & Delegation (via delegate_subagents):\n{roster}\nWhen the user @mentions a bot, uses /teamwork or /swarm, or benefits from specialist help, call delegate_subagents targeting them and incorporate their returned reports in your reply."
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
        if goal_active {
            harness_context_parts.push(
                "AUTONOMOUS GOAL MODE ACTIVE: Break the user's goal into 3-8 actionable milestones via update_plan immediately, execute step by step without stopping halfway, verify every claim or change using real tools/tests, and finish cleanly once all plan steps are done."
                    .into(),
            );
        } else if matches!(init_live_mode, ExecutionMode::PlanOnly) {
            harness_context_parts.push(
                "PLAN ONLY MODE ACTIVE: Do NOT modify files or execute destructive commands. Analyze carefully, call update_plan with concrete numbered steps, and present a clear step-by-step plan waiting for confirmation."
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
        for mem_section in load_memory_brain_sections(&self.db, req.workspace_root.as_deref()) {
            harness_context_parts.push(mem_section);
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
                 You STILL have full access to web_search, free_api_search (1,151+ keyless REST APIs), free_api_request, browser_run, computer_use (real Windows desktop / visible browser), terminal_exec, and skills. \
                 Never claim you run on a remote sandbox or lack internet/tools — only ask the user to click 'Select Project' if they want you to read/edit files inside a specific local codebase."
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
            conn.execute(
                "INSERT OR IGNORE INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'running',?14)",
                params![
                    run_id,
                    req.conversation_id,
                    req.workspace_root,
                    resolved_bot_id,
                    bot_version,
                    serde_json::to_string(&effective_exec_mode)?.trim_matches('"'),
                    serde_json::to_string(&effective_perm_profile)?.trim_matches('"'),
                    req.provider_id,
                    req.model_id,
                    req.user_prompt,
                    "Verify with evidence",
                    req.max_cost_usd,
                    max_steps as i64,
                    now
                ],
            )?;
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
            let raw_after = req.user_prompt.trim_start().get(6..).unwrap_or("").trim();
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
                let bd = compute_context_breakdown(
                    &req.model_id,
                    Some(limit),
                    8000,
                    &full_system,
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
                            has_pending_tool_call: false,
                        })
                        .collect();
                    if let Ok(cp) = compact_conversation(&self.db, &req.conversation_id, &turns, vec![], None) {
                        let _ = self.emit_event(
                            &run_id,
                            "context_compacted",
                            Some(&bot_name),
                            None,
                            &format!("Context compacted automatically ({} -> {} tok)", cp.tokens_before, cp.tokens_after),
                            None,
                            json!({ "tokens_before": cp.tokens_before, "tokens_after": cp.tokens_after }),
                        );
                        let sys_msg = msgs.first().cloned().unwrap();
                        let last_msg = msgs.last().cloned().unwrap();
                        msgs = vec![
                            sys_msg,
                            ChatMessagePayload {
                                role: "system".into(),
                                content: format!("Compacted conversation checkpoint:\n{}", serde_json::to_string(&cp.checkpoint).unwrap_or_default()),
                                reasoning_content: None,
                                content_parts: None,
                                tool_call_id: None,
                                tool_calls: None,
                            },
                            last_msg,
                        ];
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
            let stream_fut = chat_completion_stream(
                &self.db,
                &req.provider_id,
                &step_model_id,
                &msgs,
                &tools,
                step_max_tokens,
                req.temperature,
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
                            comp = chat_completion_stream(
                                &self.db,
                                &req.provider_id,
                                &step_model_id,
                                &msgs,
                                &tools,
                                step_max_tokens,
                                req.temperature,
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
                            _ = rx_cancel.changed() => None,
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

        if pending_approval.is_none() && !*cancel_rx.borrow() {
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
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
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
            conn.execute(
                "UPDATE runs SET status='completed', partial_response=?2, ended_at=?3 WHERE id=?1",
                params![run_id, final_text, end],
            )?;
            drop(conn);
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

        Ok(json!({
            "run_id": run_id,
            "status": if *cancel_rx.borrow() { "canceled" } else if pending_approval.is_some() { "waiting_approval" } else { "completed" },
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
}
