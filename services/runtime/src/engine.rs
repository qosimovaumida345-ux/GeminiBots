use crate::approvals::{
    collect_file_hashes, compute_approval_hash, create_pending_approval, evaluate_permission_matrix,
    is_action_denied, GateDecision, ToolActionClass,
};
use crate::context::store_text_artifact;
use crate::db::Database;
use crate::models::{ApprovalRequestPayload, ExecutionMode, PermissionProfile, RunEvent, RunStatus};
use crate::providers::{chat_completion, ChatMessagePayload, ToolDefinition};
use crate::security::{resolve_within_workspace, sha256_file};
use crate::tools::{
    apply_patch, build_folder_tree, glob_files, grep_text, prepare_patch, read_file_range,
    run_terminal_command, TerminalRunSpec,
};
use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, watch};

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
}

impl RunManager {
    pub fn new(db: Arc<Database>) -> Self {
        let (tx, _) = broadcast::channel(512);
        Self {
            db,
            event_bus: tx,
            cancel_flags: Arc::new(Mutex::new(HashMap::new())),
        }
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
                Some("coordinator"),
                None,
                "Foydalanuvchi bekor qildi; barcha child jarayonlar to'xtatildi",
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
            if tool_name == "apply_patch" {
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
                                        "UPDATE tool_calls SET side_effect_state = 'applied', result_summary = 'Disk holati tasdiqlandi (qayta qo''llanmadi)', updated_at = ?2 WHERE id = ?1",
                                        params![tc_id, now],
                                    )?;
                                    reconciled = true;
                                    items.push(CrashRecoveryItem {
                                        run_id: run_id.clone(),
                                        tool_call_id: tc_id.clone(),
                                        tool_name: tool_name.clone(),
                                        state: "applied".into(),
                                        message: "Diskdagi patch allaqachon yozilgani tasdiqlandi; ikki marta qo'llanmadi.".into(),
                                    });
                                }
                            }
                        }
                    }
                }
                if !reconciled {
                    conn.execute(
                        "UPDATE tool_calls SET side_effect_state = 'uncertain', result_summary = 'Uzilish tufayli natija noaniq', updated_at = ?2 WHERE id = ?1",
                        params![tc_id, now],
                    )?;
                    items.push(CrashRecoveryItem {
                        run_id,
                        tool_call_id: tc_id,
                        tool_name,
                        state: "uncertain".into(),
                        message: "Jarayon uzilgani sababli side-effect noaniq; tiklash yoki bekor qilishni tanlang.".into(),
                    });
                }
            } else {
                conn.execute(
                    "UPDATE tool_calls SET side_effect_state = 'uncertain', result_summary = 'Tashqi/terminal amal uzilgan', updated_at = ?2 WHERE id = ?1",
                    params![tc_id, now],
                )?;
                items.push(CrashRecoveryItem {
                    run_id,
                    tool_call_id: tc_id,
                    tool_name,
                    state: "uncertain".into(),
                    message: "Tashqi yoki terminal amali uzildi; qayta tekshirish taklif etiladi.".into(),
                });
            }
        }
        Ok(items)
    }

    pub fn coding_tool_definitions() -> Vec<ToolDefinition> {
        vec![
            ToolDefinition {
                name: "folder_tree".into(),
                description: "Workspace papka daraxtini strukturali JSON ko'rinishida olish".into(),
                parameters: json!({
                    "type": "object",
                    "properties": { "max_depth": { "type": "integer", "default": 4 } }
                }),
            },
            ToolDefinition {
                name: "grep_text".into(),
                description: "Workspace fayllarida matn qidirish".into(),
                parameters: json!({
                    "type": "object",
                    "properties": { "query": { "type": "string" } },
                    "required": ["query"]
                }),
            },
            ToolDefinition {
                name: "read_file_range".into(),
                description: "Faylning belgilangan qator oralig'ini o'qish".into(),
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
                name: "apply_patch".into(),
                description: "Faylga tasdiqlanadigan patch qo'llash (diff tayyorlab)".into(),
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
                name: "terminal_exec".into(),
                description: "Strukturali test/lint/build buyrug'ini ishga tushirish".into(),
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
        ]
    }

    /// Executes a single gated tool call inside a run, handling permission matrix, approvals, and disk hash tracking.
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
        let args_str = args.to_string();
        if is_action_denied(&self.db, run_id, tool_name, &args_str) {
            return Err(anyhow!(
                "Bu amal ({tool_name}) avval rad etilgan; koordinator yoki worker uni takrorlay olmaydi"
            ));
        }

        let class = match tool_name {
            "folder_tree" | "glob_files" | "grep_text" | "read_file_range" => ToolActionClass::WorkspaceRead,
            "apply_patch" => ToolActionClass::WorkspacePatch,
            "terminal_exec" => ToolActionClass::TerminalTestOrBuild,
            "browser_step" => ToolActionClass::BrowserLocalTest,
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

        let mut diff_preview: Option<String> = None;
        let mut expected_base_sha: Option<String> = None;
        if tool_name == "apply_patch" {
            let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path kerak"))?;
            let new_c = args
                .get("new_content")
                .and_then(|v| v.as_str())
                .ok_or_else(|| anyhow!("new_content kerak"))?;
            let prop = prepare_patch(workspace_root, path, new_c)?;
            diff_preview = Some(prop.unified_diff.clone());
            expected_base_sha = prop.base_sha256;
        }

        let cmd_preview = if tool_name == "terminal_exec" {
            let exe = args.get("executable").and_then(|v| v.as_str()).unwrap_or("");
            let a = args
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            Some(format!("{exe} {a}").trim().to_string())
        } else {
            None
        };

        let appr_hash = compute_approval_hash(
            tool_name,
            args,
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
                    args_str,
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
                    .unwrap_or_else(|| format!("Plan only rejimida faqat ko'rik: {tool_name}"));
                let _ = self.emit_event(
                    run_id,
                    "plan_preview",
                    Some(bot_name),
                    Some(&tc_id),
                    &format!("Plan only: {tool_name} preview tayyorlandi"),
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
                    args,
                    target_files,
                    diff_preview,
                    cmd_preview,
                    None,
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
                    &format!("Tasdiq kutmoqda: {tool_name}"),
                    None,
                    serde_json::to_value(&req)?,
                );
                return Ok((format!("APPROVAL_PENDING:{}", req.id), Some(req)));
            }
            GateDecision::Deny(msg) => return Err(anyhow!(msg)),
            GateDecision::Allow => {}
        }

        // Execute immediately when allowed.
        self.run_approved_tool_call_inner(
            run_id,
            &tc_id,
            bot_name,
            workspace_root,
            tool_name,
            args,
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
                    let aid = store_text_artifact(&self.db, Some(run_id), "folder_tree", "Papka daraxti", &json_str)?;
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
                    (format!("Jami qator: {total}, davomi bormi: {has_more}\n{chunk}"), None, None)
                }
                "apply_patch" => {
                    let path = args.get("path").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("path kerak"))?;
                    let new_c = args.get("new_content").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("new_content kerak"))?;
                    // Record expected target hash BEFORE disk write for crash-recovery reconciliation.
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
                    let new_sha = apply_patch(workspace_root, path, base.as_deref(), new_c)?;
                    (format!("Patch muvaffaqiyatli qo'llandi ({path}, sha256={new_sha})"), None, Some(post_map))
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
                    let aid = store_text_artifact(&self.db, Some(run_id), "terminal_log", "Terminal chiqishi", &res.full_log)?;
                    (serde_json::to_string(&res)?, Some(aid), None)
                }
                other => return Err(anyhow!("Yopiq reyestr: noma'lum vosita '{other}'")),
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
            &format!("{bot_name}: {tool_name} bajarildi"),
            artifact_id.as_deref(),
            json!({ "tool": tool_name }),
        );
        Ok(summary_text)
    }

    pub async fn run_prompt(&self, req: StartRunRequest) -> Result<Value> {
        let run_id = format!("run_{}", uuid::Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            self.cancel_flags.lock().unwrap().insert(run_id.clone(), cancel_tx);
        }

        let (bot_name, bot_prompt, bot_version): (String, String, i64) = {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.query_row(
                "SELECT name, system_prompt, version FROM bots WHERE id = ?1 OR slug = ?1 LIMIT 1",
                params![req.bot_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap_or_else(|_| ("Koordinator".into(), "Foydali muhandis bo'l.".into(), 1))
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

        {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.execute(
                "INSERT OR IGNORE INTO conversations(id, title, bot_id, bot_version, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?5)",
                params![req.conversation_id, req.user_prompt.chars().take(60).collect::<String>(), req.bot_id, bot_version, now],
            )?;
            conn.execute(
                "INSERT INTO messages(id, conversation_id, role, content, created_at) VALUES (?1,?2,'user',?3,?4)",
                params![format!("msg_{}", uuid::Uuid::new_v4().simple()), req.conversation_id, req.user_prompt, now],
            )?;
            conn.execute(
                "INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at)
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
                    "Dalil bilan yakunlash",
                    req.max_cost_usd,
                    req.max_steps.unwrap_or(8) as i64,
                    now
                ],
            )?;
        }

        let _ = self.emit_event(
            &run_id,
            "run_started",
            Some(&bot_name),
            None,
            &format!("{bot_name} vazifani boshladi"),
            None,
            json!({ "model": req.model_id, "provider": req.provider_id }),
        );

        let full_system = [global_sys, ws_sys, bot_prompt]
            .into_iter()
            .filter(|s| !s.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");

        let mut msgs = vec![
            ChatMessagePayload {
                role: "system".into(),
                content: full_system,
                tool_call_id: None,
                tool_calls: None,
            },
            ChatMessagePayload {
                role: "user".into(),
                content: req.user_prompt.clone(),
                tool_call_id: None,
                tool_calls: None,
            },
        ];

        // Simple question fast-path: if no workspace attached or prompt is a pure general question without coding/files intent, skip tools for 1-turn response.
        let lower = req.user_prompt.to_lowercase();
        let needs_tools = req.workspace_root.is_some()
            && (lower.contains("fayl")
                || lower.contains("papka")
                || lower.contains("kod")
                || lower.contains("test")
                || lower.contains("tuzat")
                || lower.contains("bug")
                || lower.contains("xato")
                || lower.contains("diff")
                || lower.contains("patch")
                || lower.contains("tugma")
                || lower.contains("muammo"));

        let tools = if needs_tools {
            Self::coding_tool_definitions()
        } else {
            Vec::new()
        };

        let max_steps = req.max_steps.unwrap_or(6);
        let mut final_text = String::new();
        let mut final_reasoning: Option<String> = None;
        let mut final_usage = None;
        let mut pending_approval: Option<ApprovalRequestPayload> = None;
        let mut seen_calls: HashMap<String, usize> = HashMap::new();

        for _step in 0..max_steps {
            if *cancel_rx.borrow() {
                return Ok(json!({ "run_id": run_id, "status": RunStatus::Canceled.as_str() }));
            }
            let comp = chat_completion(&self.db, &req.provider_id, &req.model_id, &msgs, &tools, 4096).await;
            let res = match comp {
                Ok(r) => r,
                Err(e) => {
                    let err_str = e.to_string();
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
                let _ = self.emit_event(
                    &run_id,
                    "reasoning_summary",
                    Some(&bot_name),
                    None,
                    "Model fikrlash xulosasini qaytardi",
                    None,
                    json!({ "text": final_reasoning }),
                );
            }
            final_usage = res.usage.clone();

            if res.tool_calls.is_empty() || !needs_tools {
                final_text = res.content;
                break;
            }

            msgs.push(ChatMessagePayload {
                role: "assistant".into(),
                content: res.content.clone(),
                tool_call_id: None,
                tool_calls: Some(res.tool_calls.clone()),
            });

            let ws_path = PathBuf::from(req.workspace_root.as_deref().unwrap_or("."));
            let mut paused = false;
            for tc in res.tool_calls {
                let sig = format!("{}:{}", tc.name, tc.arguments_json);
                let count = seen_calls.entry(sig).or_insert(0);
                *count += 1;
                if *count >= 3 {
                    msgs.push(ChatMessagePayload {
                        role: "tool".into(),
                        content: "Circuit breaker: bir xil tool chaqiruvi 3 marta takrorlandi, boshqa usul tanlang.".into(),
                        tool_call_id: Some(tc.id),
                        tool_calls: None,
                    });
                    continue;
                }
                let args_val: Value = serde_json::from_str(&tc.arguments_json).unwrap_or(json!({}));
                match self
                    .execute_tool_call_gated(
                        &run_id,
                        &bot_name,
                        &req.user_prompt,
                        &ws_path,
                        &req.execution_mode,
                        &req.permission_profile,
                        &req.scope_nonce,
                        &tc.name,
                        &args_val,
                        cancel_rx.clone(),
                    )
                    .await
                {
                    Ok((out, Some(appr))) => {
                        pending_approval = Some(appr);
                        paused = true;
                        final_text = format!("Tasdiq kutilmoqda: {}", out);
                        break;
                    }
                    Ok((out, None)) => {
                        msgs.push(ChatMessagePayload {
                            role: "tool".into(),
                            content: out,
                            tool_call_id: Some(tc.id),
                            tool_calls: None,
                        });
                    }
                    Err(err) => {
                        msgs.push(ChatMessagePayload {
                            role: "tool".into(),
                            content: format!("Xato: {err}"),
                            tool_call_id: Some(tc.id),
                            tool_calls: None,
                        });
                    }
                }
            }
            if paused {
                break;
            }
        }

        let end = Utc::now().to_rfc3339();
        if pending_approval.is_none() {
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
            let _ = self.emit_event(&run_id, "run_completed", Some(&bot_name), None, "Vazifa yakunlandi", None, json!({}));
        }

        Ok(json!({
            "run_id": run_id,
            "status": if pending_approval.is_some() { "waiting_approval" } else { "completed" },
            "content": final_text,
            "reasoning_summary": final_reasoning,
            "usage": final_usage,
            "pending_approval": pending_approval,
        }))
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
