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
use crate::extensions::{ensure_starter_skills, load_skill_detail, scan_skills, McpClient};
use crate::free_apis::{call_public_api, search_free_apis};
use crate::models::{ApprovalRequestPayload, ExecutionMode, PermissionProfile, RunEvent, RunStatus};
use crate::orchestrator::{TaskScheduler, WorkerTaskSpec};
use crate::providers::{chat_completion_stream, ChatMessagePayload, StreamDelta, ToolDefinition};
use crate::search::search_and_verify;
use crate::security::{resolve_within_workspace, sha256_file};
use crate::tools::{
    apply_patch, build_folder_tree, check_pre_tool_hooks, delete_workspace_file, git_inspect,
    glob_files, grep_text, prepare_block_edit, prepare_line_range_edit, prepare_patch,
    read_file_range, revert_patch_preserving_user_edits, run_terminal_command, TerminalRunSpec,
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
                description: "Operate an isolated Bot Computer Desktop with its own virtual cursor (mode='browser' for isolated Chromium visual GUI or mode='win32_desktop' for Windows desktop apps inside GeminiBotsDesktop). Never hijacks the user's physical mouse.".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "mode": { "type": "string", "enum": ["browser", "win32_desktop"] },
                        "action": { "type": "string", "enum": ["open_url", "search_web", "launch_app", "snapshot", "move_cursor", "click", "double_click", "right_click", "type_text", "press_key", "scroll", "close"] },
                        "url": { "type": "string" },
                        "query": { "type": "string" },
                        "app": { "type": "string" },
                        "arg": { "type": "string" },
                        "selector": { "type": "string" },
                        "x": { "type": "integer" },
                        "y": { "type": "integer" },
                        "text": { "type": "string" },
                        "key": { "type": "string" },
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
                name: "load_skill".into(),
                description: "Load a SKILL.md instruction set and its resources by skill name (Level 2/3)".into(),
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
                description: "Delegate independent sub-tasks to parallel specialized bots (up to 3 subagents)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "tasks": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "bot_slug": { "type": "string" },
                                    "goal": { "type": "string" },
                                    "target_files": { "type": "array", "items": { "type": "string" } }
                                },
                                "required": ["bot_slug", "goal"]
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

        let class = match tool_name {
            "folder_tree" | "glob_files" | "grep_text" | "read_file_range" | "git_inspect"
            | "web_search" | "free_api_search" | "load_skill" | "update_plan" | "memory_read"
            | "memory_save" | "delegate_subagents" => ToolActionClass::WorkspaceRead,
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
                    let st = self.desktop.execute_action(args).await?;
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
                            "visible_in_ui": st.visible_in_ui,
                            "window_title": st.active_window_title,
                            "url": st.active_url,
                            "cursor_x": st.cursor_x,
                            "cursor_y": st.cursor_y,
                        }),
                    );
                    let mut concise = serde_json::to_value(&st)?;
                    if let Some(map) = concise.as_object_mut() {
                        // Keep screenshot binary out of raw LLM text log; provide metadata + accessibility snapshot cleanly
                        map.insert("has_screenshot".into(), json!(st.screenshot_data_url.is_some()));
                        map.remove("screenshot_data_url");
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
                "load_skill" => {
                    let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let skills = scan_skills(&self.db, Some(workspace_root), &self.global_skills_dir)?;
                    let target = skills
                        .into_iter()
                        .find(|s| s.active_winner && s.name == name)
                        .ok_or_else(|| anyhow!("Skill not found: {name}"))?;
                    let detail = load_skill_detail(Path::new(&target.source_path))?;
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
                    let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                    conn.execute(
                        "INSERT INTO project_memory(scope, key, value, updated_at) VALUES (?1,?2,?3,?4)
                         ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                        params![scope, key, value, Utc::now().to_rfc3339()],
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
                    for (idx, item) in raw_tasks.iter().take(6).enumerate() {
                        let slug = item.get("bot_slug").and_then(|v| v.as_str()).unwrap_or("worker").to_string();
                        let t_goal = item.get("goal").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let files: Vec<String> = item
                            .get("target_files")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                            .unwrap_or_default();
                        specs.push(WorkerTaskSpec {
                            id: format!("sub_{}_{idx}", &tc_id[..6.min(tc_id.len())]),
                            bot_slug: slug,
                            goal: t_goal,
                            target_files: files,
                            depends_on: vec![],
                            retryable: true,
                            evidence: vec![],
                            deadline_ms: 15_000,
                        });
                    }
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
                        for w in &wave {
                            let _ = self.emit_event(
                                run_id,
                                "subagent_started",
                                Some(&w.bot_slug),
                                Some(tc_id),
                                &format!("Subagent started: {} — {}", w.bot_slug, w.goal),
                                None,
                                json!({ "task_id": w.id, "bot_slug": w.bot_slug, "goal": w.goal, "files": w.target_files }),
                            );
                        }
                        for w in wave {
                            scheduler.heartbeat(&w.id);
                            let mut evidence_notes = Vec::new();
                            for f in &w.target_files {
                                if let Ok((chunk, total, _)) = read_file_range(workspace_root, f, 1, 60) {
                                    evidence_notes.push(format!("{f} ({total} lines):\n{chunk}"));
                                }
                            }
                            if evidence_notes.is_empty() {
                                if let Ok(matches) = grep_text(workspace_root, w.goal.split_whitespace().next().unwrap_or(""), 5) {
                                    evidence_notes.push(serde_json::to_string(&matches).unwrap_or_default());
                                }
                            }
                            let worker_out = json!({
                                "task_id": w.id,
                                "bot_slug": w.bot_slug,
                                "status": "completed",
                                "goal": w.goal,
                                "evidence_count": evidence_notes.len(),
                                "evidence": evidence_notes,
                            });
                            completed_ids.insert(w.id.clone());
                            let _ = self.emit_event(
                                run_id,
                                "subagent_completed",
                                Some(&w.bot_slug),
                                Some(tc_id),
                                &format!("Subagent finished: {}", w.bot_slug),
                                None,
                                worker_out.clone(),
                            );
                            results.push(worker_out);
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

    pub async fn run_prompt_with_id(&self, run_id: String, req: StartRunRequest) -> Result<Value> {
        let now = Utc::now().to_rfc3339();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            self.cancel_flags.lock().unwrap().insert(run_id.clone(), cancel_tx);
        }
        self.set_live_policy(&run_id, req.execution_mode.clone(), req.permission_profile.clone());

        let (bot_name, bot_prompt, bot_version): (String, String, i64) = {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.query_row(
                "SELECT name, system_prompt, version FROM bots WHERE id = ?1 OR slug = ?1 LIMIT 1",
                params![req.bot_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap_or_else(|_| ("Gemini".into(), "Be a concise, helpful engineering agent.".into(), 1))
        };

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
            if let Ok(cp_json) = conn.query_row(
                "SELECT checkpoint_json FROM compaction_checkpoints WHERE conversation_id = ?1 ORDER BY created_at DESC LIMIT 1",
                params![req.conversation_id],
                |r| r.get::<_, String>(0),
            ) {
                history_msgs.push(ChatMessagePayload {
                    role: "system".into(),
                    content: format!("Previous conversation checkpoint:\n{cp_json}"),
                    content_parts: None,
                    tool_call_id: None,
                    tool_calls: None,
                });
            }
            if let Ok(mut stmt) = conn.prepare(
                "SELECT role, content FROM messages WHERE conversation_id = ?1 ORDER BY created_at DESC LIMIT 14",
            ) {
                if let Ok(rows) = stmt.query_map(params![req.conversation_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    let mut recent: Vec<_> = rows.filter_map(|x| x.ok()).collect();
                    recent.reverse();
                    for (role, content) in recent {
                        if !content.trim().is_empty() && (role == "user" || role == "assistant") {
                            history_msgs.push(ChatMessagePayload {
                                role,
                                content,
                                content_parts: None,
                                tool_call_id: None,
                                tool_calls: None,
                            });
                        }
                    }
                }
            };
        }

        // Inject compact repo map + Level 1 skills (global + workspace) + project memory into system prompt
        let mut harness_context_parts = vec![global_sys, ws_sys, bot_prompt];
        let mut active_skill_names: Vec<String> = Vec::new();
        let ws_path_opt = req.workspace_root.as_deref().map(Path::new);
        if let Ok(skills) = scan_skills(&self.db, ws_path_opt, &self.global_skills_dir) {
            let winners: Vec<_> = skills.into_iter().filter(|s| s.active_winner).collect();
            let l1: Vec<String> = winners
                .iter()
                .map(|s| format!("- {}: {}", s.name, s.description))
                .collect();
            active_skill_names = winners.iter().map(|s| s.name.clone()).collect();
            if !l1.is_empty() {
                harness_context_parts.push(format!("Available Skills (Level 1 metadata — call load_skill before using):\n{}", l1.join("\n")));
            }
        }
        if req.goal_mode || req.user_prompt.trim_start().to_lowercase().starts_with("/goal") {
            harness_context_parts.push(
                "AUTONOMOUS GOAL MODE ACTIVE: Break the user's goal into 3-8 actionable milestones via update_plan immediately, execute step by step without stopping halfway, verify every claim or change using real tools/tests, and finish cleanly once all plan steps are done."
                    .into(),
            );
        } else if matches!(req.execution_mode, ExecutionMode::PlanOnly) || req.user_prompt.trim_start().to_lowercase().starts_with("/plan") {
            harness_context_parts.push(
                "PLAN ONLY MODE ACTIVE: Do NOT modify files or execute destructive commands. Analyze carefully, call update_plan with concrete numbered steps, and present a clear step-by-step plan waiting for confirmation."
                    .into(),
            );
        }
        if let Some(ws) = &req.workspace_root {
            if let Ok(tree) = build_folder_tree(Path::new(ws), 2, 80) {
                harness_context_parts.push(format!(
                    "Selected local project folder ({ws}) structure summary:\n{}",
                    serde_json::to_string(&tree).unwrap_or_default()
                ));
            }
            if let Ok(conn) = self.db.conn.lock() {
                let scope_key = format!("workspace:{ws}");
                if let Ok(mut stmt) = conn.prepare("SELECT key, value FROM project_memory WHERE scope = ?1") {
                    if let Ok(rows) = stmt.query_map(params![scope_key], |r| {
                        Ok(format!("- {}: {}", r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    }) {
                        let mems: Vec<String> = rows.filter_map(|x| x.ok()).collect();
                        if !mems.is_empty() {
                            harness_context_parts.push(format!("Saved workspace memory:\n{}", mems.join("\n")));
                        }
                    }
                };
            }
        } else {
            harness_context_parts.push(
                "Workspace status: You are running inside Gemini Bots Studio on the user's Windows desktop with no project folder attached yet. \
                 You STILL have full access to web_search, free_api_search (1,151+ keyless REST APIs), free_api_request, browser_run, computer_use (isolated Bot Desktop), terminal_exec, and skills. \
                 Never claim you run on a remote sandbox or lack internet/tools — only ask the user to click 'Select Project' if they want you to read/edit files inside a specific local codebase."
                    .into(),
            );
        }

        let att_meta: Vec<Value> = req
            .attachments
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
            .collect();

        {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.execute(
                "INSERT OR IGNORE INTO conversations(id, title, bot_id, bot_version, workspace_root, provider_id, model_id, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?8)",
                params![
                    req.conversation_id,
                    req.user_prompt.chars().take(60).collect::<String>(),
                    req.bot_id,
                    bot_version,
                    req.workspace_root,
                    req.provider_id,
                    req.model_id,
                    now
                ],
            )?;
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
            conn.execute(
                "INSERT OR IGNORE INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'running',?14)",
                params![
                    run_id,
                    req.conversation_id,
                    req.workspace_root,
                    req.bot_id,
                    bot_version,
                    serde_json::to_string(&req.execution_mode)?.trim_matches('"'),
                    serde_json::to_string(&req.permission_profile)?.trim_matches('"'),
                    req.provider_id,
                    req.model_id,
                    req.user_prompt,
                    "Verify with evidence",
                    req.max_cost_usd,
                    req.max_steps.unwrap_or(10) as i64,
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
            json!({ "model": req.model_id, "provider": req.provider_id, "skills": active_skill_names }),
        );
        if !active_skill_names.is_empty() {
            let _ = self.emit_event(
                &run_id,
                "skills_loaded",
                Some(&bot_name),
                None,
                &format!("Installed Skills Active ({}): {}", active_skill_names.len(), active_skill_names.join(", ")),
                None,
                json!({ "skills": active_skill_names }),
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
            let native_vision = crate::providers::model_supports_vision(&req.model_id);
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
                match crate::providers::explain_images_with_vision_model(&self.db, &image_atts, &req.user_prompt).await {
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
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        }];
        msgs.extend(history_msgs);
        msgs.push(ChatMessagePayload {
            role: "user".into(),
            content: user_content,
            content_parts: user_content_parts,
            tool_call_id: None,
            tool_calls: None,
        });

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

        let max_steps = req.max_steps.unwrap_or(10);
        let mut final_text = String::new();
        let mut final_reasoning: Option<String> = None;
        let mut final_usage = None;
        let mut pending_approval: Option<ApprovalRequestPayload> = None;
        let mut seen_calls: HashMap<String, usize> = HashMap::new();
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
                return Ok(json!({ "run_id": run_id, "status": RunStatus::Canceled.as_str() }));
            }

            // Auto-compaction check at 75% usable input budget
            if let Some(limit) = model_ctx_limit {
                let conv_joined = msgs.iter().map(|m| m.content.as_str()).collect::<Vec<_>>().join("\n");
                let bd = compute_context_breakdown(
                    &req.model_id,
                    Some(limit),
                    8000,
                    &full_system,
                    &conv_joined,
                    "",
                    "",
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
                                content_parts: None,
                                tool_call_id: None,
                                tool_calls: None,
                            },
                            last_msg,
                        ];
                    }
                }
            }

            let _ = self.emit_event(
                &run_id,
                "turn_thinking",
                Some(&bot_name),
                None,
                &format!("{bot_name} thinking (step {})...", step + 1),
                None,
                json!({ "step": step + 1 }),
            );

            let run_id_ref = run_id.clone();
            let bot_ref = bot_name.clone();
            let mut cancel_watch = cancel_rx.clone();
            let stream_fut = chat_completion_stream(
                &self.db,
                &req.provider_id,
                &req.model_id,
                &msgs,
                &tools,
                req.max_tokens.unwrap_or(4096) as u64,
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
                    return Ok(json!({ "run_id": run_id, "status": RunStatus::Canceled.as_str() }));
                }
                res = stream_fut => res,
            };

            // If native multimodal + tools failed on step 0, transparently fall back to visual bridge explanation
            if comp.is_err() && step == 0 && !image_atts.is_empty() {
                if let Some(last_u) = msgs.last_mut() {
                    if last_u.role == "user" && last_u.content_parts.is_some() {
                        last_u.content_parts = None;
                        if let Ok(explanation) = crate::providers::explain_images_with_vision_model(&self.db, &image_atts, &req.user_prompt).await {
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
                                &req.model_id,
                                &msgs,
                                &tools,
                                req.max_tokens.unwrap_or(4096) as u64,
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
                    self.live_policies.lock().unwrap().remove(&run_id);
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
                final_text = res.content;
                break;
            }

            msgs.push(ChatMessagePayload {
                role: "assistant".into(),
                content: res.content.clone(),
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
                let sig = format!("{}:{}", tc.name, tc.arguments_json);
                let count = seen_calls.entry(sig).or_insert(0);
                *count += 1;
                if *count >= 3 {
                    msgs.push(ChatMessagePayload {
                        role: "tool".into(),
                        content: "Circuit breaker: identical tool call repeated 3 times, choose a different action.".into(),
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
                    &req.execution_mode,
                    &req.permission_profile,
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
                                            content_parts: None,
                                            tool_call_id: Some(tc.id),
                                            tool_calls: None,
                                        });
                                    }
                                    Err(err) => {
                                        msgs.push(ChatMessagePayload {
                                            role: "tool".into(),
                                            content: format!("Approved execution error: {err}"),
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
                            content_parts: None,
                            tool_call_id: Some(tc.id),
                            tool_calls: None,
                        });
                    }
                    Err(err) => {
                        msgs.push(ChatMessagePayload {
                            role: "tool".into(),
                            content: format!("Error: {err}"),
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

        self.live_policies.lock().unwrap().remove(&run_id);
        let end = Utc::now().to_rfc3339();
        if pending_approval.is_none() && !*cancel_rx.borrow() {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.execute(
                "INSERT INTO messages(id, conversation_id, role, content, reasoning_summary, usage_json, created_at) VALUES (?1,?2,'assistant',?3,?4,?5,?6)",
                params![
                    format!("msg_{}", uuid::Uuid::new_v4().simple()),
                    req.conversation_id,
                    final_text,
                    final_reasoning,
                    final_usage.as_ref().and_then(|u| serde_json::to_string(u).ok()),
                    end
                ],
            )?;
            conn.execute(
                "UPDATE runs SET status='completed', partial_response=?2, ended_at=?3 WHERE id=?1",
                params![run_id, final_text, end],
            )?;
            drop(conn);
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
                }),
            );
        }

        Ok(json!({
            "run_id": run_id,
            "status": if pending_approval.is_some() { "waiting_approval" } else if *cancel_rx.borrow() { "canceled" } else { "completed" },
            "content": final_text,
            "reasoning_summary": final_reasoning,
            "usage": final_usage,
            "pending_approval": pending_approval,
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
}
