use crate::db::Database;
use crate::devtools::{extract_code_outline, run_workspace_diagnostics};
use crate::engine::{emit_run_event_raw, extract_patch_line_range, load_workspace_rules_markdown};
use crate::models::RunEvent;
use crate::harness::{build_repo_map, format_dual_form_tool_output, run_post_edit_hooks, search_symbols_in_workspace};
use crate::orchestrator::resolve_bot_for_target;
use crate::providers::{
    chat_completion_stream, is_blocked_html_or_waf_page, summarize_html_or_http_error,
    ChatMessagePayload, CloudRequestError, ToolDefinition,
};
use crate::search::search_and_verify;
use crate::tools::{
    apply_patch, build_folder_tree, check_pre_tool_hooks_in_workspace, git_inspect, glob_files, grep_text,
    is_git_push_command, prepare_block_edit, prepare_line_range_edit, prepare_patch, read_file_range,
    run_terminal_command, TerminalRunSpec,
};
use anyhow::{anyhow, Result};
use chrono::Utc;
use futures::FutureExt;
use globset::Glob;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::panic::AssertUnwindSafe;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, watch, Notify};
use tokio::task::AbortHandle;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamContext {
    pub run_id: String,
    pub workspace_root: PathBuf,
    pub provider_id: String,
    pub model_id: String,
    pub caller_bot_id: String,
    pub caller_bot_name: String,
    pub max_worker_steps: usize,
    pub worker_timeout_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamMailboxMessage {
    pub id: String,
    pub from: String,
    pub to: String,
    pub kind: String, // assignment | report | question | review_feedback | revision_request
    pub body: String,
    pub changed_files: Vec<String>,
    pub review_verdict: Option<String>,
    pub read: bool,
    pub created_at: String,
}

#[derive(Debug, Clone)]
struct TeamMemberState {
    id: String,
    name: String,
    role: String,
    mode: String, // implement | review | research
    bot_id: Option<String>,
    bot_slug: String,
    provider_id: String,
    model_id: String,
    caller_bot_id: String,
    caller_bot_name: String,
    workspace_root: PathBuf,
    goal: String,
    owned_paths: Vec<String>,
    status: String,        // running | completed | failed | canceled
    review_status: String, // pending | approved | changes_requested
    changed_files: Vec<String>,
    evidence: Vec<String>,
    report: String,
    messages: Vec<ChatMessagePayload>,
    pending_feedback: Vec<ChatMessagePayload>,
    rounds: usize,
    updated_at: String,
    abort_handle: Option<AbortHandle>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileLease {
    pub path: String,
    pub owner: String,
    pub acquired_at: String,
}

pub struct TeamSession {
    members: HashMap<String, TeamMemberState>,
    mailbox: VecDeque<TeamMailboxMessage>,
    file_leases: HashMap<String, FileLease>,
    notify: Arc<Notify>,
    closed: bool,
}

impl TeamSession {
    fn new() -> Self {
        Self {
            members: HashMap::new(),
            mailbox: VecDeque::new(),
            file_leases: HashMap::new(),
            notify: Arc::new(Notify::new()),
            closed: false,
        }
    }
}

#[derive(Default)]
pub struct AgentTeamCoordinator {
    sessions: Arc<Mutex<HashMap<String, Arc<Mutex<TeamSession>>>>>,
}

impl AgentTeamCoordinator {
    fn get_or_create_session(&self, run_id: &str) -> Arc<Mutex<TeamSession>> {
        let mut map = self.sessions.lock().unwrap();
        map.entry(run_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(TeamSession::new())))
            .clone()
    }

    pub fn cleanup_run(
        &self,
        db: &Arc<Database>,
        event_bus: &broadcast::Sender<RunEvent>,
        run_id: &str,
    ) -> Vec<Value> {
        let session_opt = self.sessions.lock().ok().and_then(|mut m| m.remove(run_id));
        let Some(session) = session_opt else {
            return Vec::new();
        };
        let Ok(mut guard) = session.lock() else {
            return Vec::new();
        };
        guard.closed = true;
        for m in guard.members.values_mut() {
            if let Some(handle) = m.abort_handle.take() {
                handle.abort();
            }
            if m.status != "running" {
                continue;
            }
            m.status = "canceled".into();
            m.report = "Stopped because the coordinator run ended.".into();
            m.updated_at = Utc::now().to_rfc3339();
            let _ = emit_run_event_raw(
                db,
                event_bus,
                run_id,
                "subagent_completed",
                Some(&m.name),
                None,
                &format!("@{} canceled round {}", m.name, m.rounds),
                None,
                member_report_json(m),
            );
        }
        guard.file_leases.clear();
        guard.notify.notify_waiters();
        guard.members.values().map(member_report_json).collect()
    }

    pub fn has_active_workers(&self, run_id: &str) -> bool {
        let session_opt = self.sessions.lock().ok().and_then(|m| m.get(run_id).cloned());
        let Some(session) = session_opt else {
            return false;
        };
        session
            .lock()
            .map(|g| g.members.values().any(|m| m.status == "running"))
            .unwrap_or(false)
    }

    pub fn has_unread_reports(&self, run_id: &str) -> bool {
        let session_opt = self.sessions.lock().ok().and_then(|m| m.get(run_id).cloned());
        let Some(session) = session_opt else {
            return false;
        };
        session
            .lock()
            .map(|g| {
                g.mailbox
                    .iter()
                    .any(|msg| !msg.read && msg.to.eq_ignore_ascii_case("coordinator"))
            })
            .unwrap_or(false)
    }

    pub fn active_worker_names(&self, run_id: &str) -> Vec<String> {
        let session_opt = self.sessions.lock().ok().and_then(|m| m.get(run_id).cloned());
        let Some(session) = session_opt else {
            return Vec::new();
        };
        session
            .lock()
            .map(|g| {
                g.members
                    .values()
                    .filter(|m| m.status == "running")
                    .map(|m| format!("{} ({})", m.name, m.role))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn status_snapshot(&self, run_id: &str) -> Value {
        let session = self.get_or_create_session(run_id);
        let Ok(g) = session.lock() else {
            return json!({ "members": [], "running_count": 0, "unread_count": 0, "mailbox": [] });
        };
        let mut members: Vec<Value> = g.members.values().map(member_summary_json).collect();
        members.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        let running_count = g.members.values().filter(|m| m.status == "running").count();
        let unread_count = g
            .mailbox
            .iter()
            .filter(|m| !m.read && m.to.eq_ignore_ascii_case("coordinator"))
            .count();
        let recent_mail: Vec<&TeamMailboxMessage> = g.mailbox.iter().rev().take(20).collect();
        json!({
            "running_count": running_count,
            "unread_count": unread_count,
            "members": members,
            "mailbox": recent_mail,
        })
    }

    pub fn all_tasks_snapshot(&self) -> Vec<Value> {
        let mut out = Vec::new();
        let Ok(sessions) = self.sessions.lock() else {
            return out;
        };
        for (run_id, session) in sessions.iter() {
            if let Ok(g) = session.lock() {
                for m in g.members.values() {
                    let sum = if !m.report.trim().is_empty() {
                        m.report.chars().take(240).collect::<String>()
                    } else {
                        m.goal.chars().take(240).collect::<String>()
                    };
                    out.push(json!({
                        "id": m.id,
                        "run_id": run_id,
                        "bot_name": m.name,
                        "role": m.role,
                        "status": m.status,
                        "summary": sum,
                        "created_at": m.updated_at,
                    }));
                }
            }
        }
        out
    }

    pub fn spawn_members(
        &self,
        db: Arc<Database>,
        event_bus: broadcast::Sender<RunEvent>,
        ctx: TeamContext,
        raw_members: &[Value],
        cancel_rx: watch::Receiver<bool>,
        desktop: Option<Arc<crate::computer_use::BotDesktopManager>>,
    ) -> Result<Value> {
        if raw_members.is_empty() {
            return Err(anyhow!("`members` array is required with at least 1 teammate"));
        }
        if *cancel_rx.borrow() {
            return Err(anyhow!("Coordinator run canceled"));
        }
        let members: Vec<(&Value, &str)> = raw_members
            .iter()
            .take(4)
            .map(|item| {
                let goal = item
                    .get("goal")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|goal| !goal.is_empty())
                    .ok_or_else(|| anyhow!("Each spawned team member requires a concrete goal"))?;
                Ok((item, goal))
            })
            .collect::<Result<_>>()?;
        let session = self.get_or_create_session(&ctx.run_id);
        let mut spawned_summaries = Vec::new();
        let mut spawn_specs: Vec<(String, String, TeamContext)> = Vec::new();

        {
            let mut guard = session.lock().map_err(|_| anyhow!("Team session lock"))?;
            if guard.closed || *cancel_rx.borrow() {
                return Err(anyhow!("Coordinator run ended"));
            }
            if guard.members.len() + members.len() > 10 {
                return Err(anyhow!("Team member cap (10) reached for this run; reuse existing members via agent_team_send."));
            }
            for (idx, (item, goal)) in members.into_iter().enumerate() {
                let raw_name = item
                    .get("name")
                    .or_else(|| item.get("bot_slug"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("teammate");
                let slug = raw_name
                    .to_ascii_lowercase()
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
                    .collect::<String>()
                    .trim_matches('-')
                    .to_string();
                let clean_slug = if slug.is_empty() {
                    format!("worker-{}", idx + 1)
                } else {
                    slug
                };
                let role = item
                    .get("role")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Specialist Engineer")
                    .to_string();
                let mode = match item
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("implement")
                    .trim()
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "review" | "reviewer" | "audit" => "review".to_string(),
                    "research" | "readonly" => "research".to_string(),
                    _ => "implement".to_string(),
                };
                let goal = goal.to_string();
                let owned_paths: Vec<String> = item
                    .get("owned_paths")
                    .or_else(|| item.get("target_files"))
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                    .unwrap_or_default();

                // Optional matching Studio bot for personality / preferred model
                let requested_bot = item
                    .get("bot_slug")
                    .or_else(|| item.get("bot_id"))
                    .or_else(|| item.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let matched_bot = resolve_bot_for_target(&db, requested_bot)
                    .filter(|b| b.id != ctx.caller_bot_id);

                let w_provider = matched_bot
                    .as_ref()
                    .and_then(|b| b.preferred_provider_id.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&ctx.provider_id)
                    .to_string();
                let w_model = matched_bot
                    .as_ref()
                    .and_then(|b| b.preferred_model_id.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&ctx.model_id)
                    .to_string();

                let mut unique_name = clean_slug.clone();
                let mut suffix = 2usize;
                while guard.members.values().any(|m| m.bot_slug == unique_name) {
                    unique_name = format!("{clean_slug}-{suffix}");
                    suffix += 1;
                }

                let member_id = format!("tm_{}_{}", &uuid::Uuid::new_v4().simple().to_string()[..8], idx);
                let mut display_name = item
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .unwrap_or_else(|| unique_name.clone());
                if guard.members.values().any(|m| m.name.eq_ignore_ascii_case(&display_name)) {
                    display_name = unique_name.clone();
                }

                let ws_str = ctx.workspace_root.to_string_lossy().to_string();
                let rules_block = load_workspace_rules_markdown(Some(&ws_str))
                    .map(|(p, r)| format!("\n\nWorkspace Project Rules ({p}):\n{r}"))
                    .unwrap_or_default();
                let persona_base = matched_bot
                    .as_ref()
                    .map(|b| b.system_prompt.as_str())
                    .unwrap_or("You are a disciplined software engineer working on an autonomous engineering team.");
                let mode_rules = match mode.as_str() {
                    "review" => "ROLE MODE = READ-ONLY REVIEWER / AUDITOR. Inspect modified files, diffs (`git_inspect`), and diagnostics (`workspace_diagnostics`) carefully. You CANNOT modify files. List exact file/line bugs, contract mismatches between Frontend and Backend, or missing tests, and end with clear verdict (`APPROVED` or `CHANGES_REQUESTED`).",
                    "research" => "ROLE MODE = RESEARCHER. Read and inspect files, symbols, and docs, and return a factual engineering briefing.",
                    _ => "ROLE MODE = IMPLEMENTER. Inspect existing files first, implement clean complete code directly using write_file / edit_file_block / edit_file_lines, respect your owned_paths scope, run build/test checks via terminal_exec or workspace_diagnostics, and end with a concrete factual report of changed files and verification results.",
                };
                let owned_note = if owned_paths.is_empty() {
                    String::new()
                } else {
                    format!("\nOWNED FILE SCOPE (do NOT modify files outside): {}", owned_paths.join(", "))
                };
                let scratch_note = crate::harness::read_workspace_scratchpad(&ctx.workspace_root)
                    .map(|s| format!("\n\n<shared_scratchpad>\n{s}\n</shared_scratchpad>"))
                    .unwrap_or_default();
                let sys_prompt = format!(
                    "{persona_base}\n\nYou are team member '{display_name}' ({role}), spawned by Coordinator '{}'.\n{mode_rules}{owned_note}{rules_block}{scratch_note}",
                    ctx.caller_bot_name
                );

                let init_user = format!(
                    "Assigned Mission for @{display_name} ({role}):\n{goal}\n\nWhen finished (or if blocked by another team member's interface), summarize exact changed files, commands executed, test results, and any warnings for the Coordinator."
                );
                let init_msgs = vec![
                    ChatMessagePayload {
                        role: "system".into(),
                        content: sys_prompt,
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    },
                    ChatMessagePayload {
                        role: "user".into(),
                        content: init_user.clone(),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    },
                ];

                let joined_notice = format!("{} ({} · {}) joined the team (assigned by {})", display_name, role, mode, ctx.caller_bot_name);
                let now = Utc::now().to_rfc3339();
                guard.mailbox.push_back(TeamMailboxMessage {
                    id: format!("mb_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
                    from: "coordinator".to_string(),
                    to: display_name.clone(),
                    kind: "assignment".to_string(),
                    body: goal.clone(),
                    changed_files: owned_paths.clone(),
                    review_verdict: None,
                    read: true,
                    created_at: now.clone(),
                });

                let state = TeamMemberState {
                    id: member_id.clone(),
                    name: display_name.clone(),
                    role: role.clone(),
                    mode: mode.clone(),
                    bot_id: matched_bot.as_ref().map(|b| b.id.clone()),
                    bot_slug: unique_name.clone(),
                    provider_id: w_provider,
                    model_id: w_model,
                    caller_bot_id: ctx.caller_bot_id.clone(),
                    caller_bot_name: ctx.caller_bot_name.clone(),
                    workspace_root: ctx.workspace_root.clone(),
                    goal: goal.clone(),
                    owned_paths: owned_paths.clone(),
                    status: "running".to_string(),
                    review_status: "pending".to_string(),
                    changed_files: Vec::new(),
                    evidence: Vec::new(),
                    report: String::new(),
                    messages: init_msgs,
                    pending_feedback: Vec::new(),
                    rounds: 1,
                    updated_at: now,
                    abort_handle: None,
                };

                spawned_summaries.push(member_summary_json(&state));
                guard.members.insert(member_id.clone(), state);
                spawn_specs.push((member_id.clone(), display_name.clone(), ctx.clone()));

                let _ = emit_run_event_raw(
                    &db,
                    &event_bus,
                    &ctx.run_id,
                    "subagent_started",
                    Some(&display_name),
                    None,
                    &format!("Team spawned @{display_name} ({role})..."),
                    None,
                    json!({
                        "task_id": member_id,
                        "bot_id": matched_bot.as_ref().map(|b| b.id.clone()),
                        "bot_slug": unique_name,
                        "bot_name": display_name,
                        "role": role,
                        "mode": mode,
                        "caller_bot_id": ctx.caller_bot_id,
                        "caller_bot_name": ctx.caller_bot_name,
                        "goal": goal,
                        "delegated_goal": goal,
                        "files": owned_paths,
                        "joined_notice": joined_notice,
                    }),
                );
            }
        }

        // Launch asynchronous background tasks for every newly spawned teammate with bounded stagger
        for (idx, (mid, _, worker_ctx)) in spawn_specs.into_iter().enumerate() {
            self.launch_member_task(
                session.clone(),
                db.clone(),
                event_bus.clone(),
                worker_ctx,
                mid,
                cancel_rx.clone(),
                std::time::Duration::from_millis(200 * idx as u64),
                desktop.clone(),
            );
        }

        Ok(json!({
            "ok": true,
            "status": "running",
            "spawned": spawned_summaries,
            "instruction": "Teammates are now working concurrently in background tasks. Stay open and call `agent_team_wait` to receive worker reports as they finish, review their changes carefully, and send fixes via `agent_team_send` if needed.",
        }))
    }

    fn launch_member_task(
        &self,
        session: Arc<Mutex<TeamSession>>,
        db: Arc<Database>,
        event_bus: broadcast::Sender<RunEvent>,
        ctx: TeamContext,
        member_id: String,
        cancel_rx: watch::Receiver<bool>,
        initial_delay: std::time::Duration,
        desktop: Option<Arc<crate::computer_use::BotDesktopManager>>,
    ) {
        let Ok(mut guard) = session.lock() else { return };
        if guard.closed {
            return;
        }
        let Some(member) = guard.members.get_mut(&member_id) else { return };
        if member.status != "running" {
            return;
        }
        let sess_c = session.clone();
        member.abort_handle = Some(tokio::spawn(async move {
            let mid_c = member_id;
            let _ = wait_with_cancel(initial_delay, &cancel_rx).await;
            let (
                display_name,
                mode,
                bot_id,
                provider_id,
                model_id,
                ws_root,
                owned_paths,
                w_msgs_init,
                rounds,
            ) = {
                let Ok(g) = sess_c.lock() else { return };
                let Some(m) = g.members.get(&mid_c) else { return };
                if g.closed || m.status != "running" {
                    return;
                }
                (
                    m.name.clone(),
                    m.mode.clone(),
                    m.bot_id.clone(),
                    m.provider_id.clone(),
                    m.model_id.clone(),
                    m.workspace_root.clone(),
                    m.owned_paths.clone(),
                    m.messages.clone(),
                    m.rounds,
                )
            };

            let allow_write = mode == "implement";
            let timeout_dur = std::time::Duration::from_secs(ctx.worker_timeout_secs.clamp(30, 300));
            let res = tokio::time::timeout(
                timeout_dur,
                AssertUnwindSafe(execute_scoped_worker_loop(
                    WorkerExecInput {
                        db: db.clone(),
                        event_bus: Some((ctx.run_id.clone(), event_bus.clone())),
                        workspace_root: ws_root,
                        provider_id,
                        model_id,
                        display_name: display_name.clone(),
                        bot_id: bot_id.clone(),
                        task_id: Some(mid_c.clone()),
                        allow_write,
                        owned_paths,
                        max_steps: ctx.max_worker_steps.clamp(4, 16),
                        initial_messages: w_msgs_init,
                        mailbox_notify: Some((sess_c.clone(), display_name.clone())),
                        desktop: desktop.clone(),
                    },
                    cancel_rx.clone(),
                ))
                .catch_unwind(),
            )
            .await;

            let (final_status, report_text, evidence, changed_files, next_msgs, timed_out, error_opt) = match res {
                Ok(Ok(out)) => {
                    let st = if out.canceled {
                        "canceled"
                    } else if out.failed {
                        "failed"
                    } else {
                        "completed"
                    };
                    (
                        st.to_string(),
                        out.report,
                        out.evidence,
                        out.changed_files,
                        out.messages,
                        false,
                        out.error,
                    )
                }
                Ok(Err(_)) => (
                    "failed".to_string(),
                    format!("[{display_name}] Worker task stopped unexpectedly."),
                    Vec::new(),
                    Vec::new(),
                    Vec::new(),
                    false,
                    Some("Worker task stopped unexpectedly.".into()),
                ),
                Err(_) => {
                    let err_msg = format!(
                        "Timed out after {}s while executing subtasks.",
                        timeout_dur.as_secs()
                    );
                    (
                        "failed".to_string(),
                        format!("[{display_name}] {err_msg} Review partial files/reports."),
                        Vec::new(),
                        Vec::new(),
                        Vec::new(),
                        true,
                        Some(err_msg),
                    )
                }
            };

            let now = Utc::now().to_rfc3339();
            let Ok(mut g) = sess_c.lock() else { return };
            if g.closed {
                return;
            }
            let Some(m) = g.members.get_mut(&mid_c) else { return };
            if m.status != "running" || m.rounds != rounds {
                return;
            }
            m.status = final_status.clone();
            if !report_text.trim().is_empty() {
                m.report = report_text.clone();
            }
            for ev in evidence {
                if !m.evidence.contains(&ev) {
                    m.evidence.push(ev);
                }
            }
            for cf in &changed_files {
                if !m.changed_files.contains(cf) {
                    m.changed_files.push(cf.clone());
                }
            }
            if !next_msgs.is_empty() {
                m.messages = next_msgs;
            }
            m.messages.append(&mut m.pending_feedback);
            m.updated_at = now.clone();
            m.abort_handle = None;
            let mut completed_payload = member_report_json(m);
            completed_payload["timed_out"] = json!(timed_out);
            if let Some(err) = &error_opt {
                completed_payload["error"] = json!(err);
            }
            g.file_leases
                .retain(|_, lease| !lease.owner.eq_ignore_ascii_case(&display_name));
            g.mailbox.push_back(TeamMailboxMessage {
                id: format!("mb_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
                from: display_name.clone(),
                to: "coordinator".to_string(),
                kind: "report".to_string(),
                body: report_text.clone(),
                changed_files: changed_files.clone(),
                review_verdict: None,
                read: false,
                created_at: now.clone(),
            });

            let event_summary = match final_status.as_str() {
                "canceled" => format!("@{display_name} canceled round {rounds}"),
                "failed" => {
                    let brief = error_opt
                        .as_deref()
                        .unwrap_or("worker failed")
                        .chars()
                        .take(140)
                        .collect::<String>();
                    format!("@{display_name} failed round {rounds}: {brief}")
                }
                _ => format!(
                    "@{display_name} finished round {rounds} ({} file(s) modified)",
                    changed_files.len()
                ),
            };
            let _ = emit_run_event_raw(
                &db,
                &event_bus,
                &ctx.run_id,
                "subagent_completed",
                Some(&display_name),
                None,
                &event_summary,
                None,
                completed_payload,
            );
            g.notify.notify_waiters();
        })
        .abort_handle());
    }

    pub async fn wait_for_team(
        &self,
        run_id: &str,
        wait_for: &str,
        timeout_ms: u64,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Result<Value> {
        let session = self.get_or_create_session(run_id);
        let notify = session
            .lock()
            .map_err(|_| anyhow!("Team lock"))?
            .notify
            .clone();

        let wait_all = wait_for.trim().eq_ignore_ascii_case("all");
        let deadline = tokio::time::Instant::now()
            + std::time::Duration::from_millis(timeout_ms.clamp(500, 90_000));
        #[allow(unused_assignments)]
        let mut woke_by = "all_done";

        loop {
            if *cancel_rx.borrow() {
                return Err(anyhow!("Team wait canceled"));
            }
            // Register before inspecting the mailbox so a report arriving during the
            // inspection cannot make the coordinator sleep until its timeout.
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let (running_count, unread_count) = {
                let g = session.lock().map_err(|_| anyhow!("Team lock"))?;
                let rc = g.members.values().filter(|m| m.status == "running").count();
                let uc = g
                    .mailbox
                    .iter()
                    .filter(|m| !m.read && m.to.eq_ignore_ascii_case("coordinator"))
                    .count();
                (rc, uc)
            };

            if running_count == 0 {
                woke_by = "all_done";
                break;
            }
            if !wait_all && unread_count > 0 {
                woke_by = "worker_event";
                break;
            }

            let now = tokio::time::Instant::now();
            if now >= deadline {
                woke_by = "timeout";
                break;
            }

            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {
                    woke_by = "timeout";
                    break;
                }
                _ = async {
                    while !*cancel_rx.borrow() {
                        if cancel_rx.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => {
                    return Err(anyhow!("Team wait canceled"));
                }
            }
        }

        let mut g = session.lock().map_err(|_| anyhow!("Team lock"))?;
        let mut unread_msgs = Vec::new();
        for msg in g.mailbox.iter_mut() {
            if !msg.read && msg.to.eq_ignore_ascii_case("coordinator") {
                msg.read = true;
                unread_msgs.push(msg.clone());
            }
        }
        let mut members: Vec<Value> = g.members.values().map(member_summary_json).collect();
        members.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        let running_members: Vec<String> = g
            .members
            .values()
            .filter(|m| m.status == "running")
            .map(|m| m.name.clone())
            .collect();

        Ok(json!({
            "woke_by": woke_by,
            "running_count": running_members.len(),
            "running_members": running_members,
            "unread_messages": unread_msgs,
            "members": members,
        }))
    }

    pub fn send_to_member(
        &self,
        db: Arc<Database>,
        event_bus: broadcast::Sender<RunEvent>,
        ctx: TeamContext,
        target: &str,
        message: &str,
        review_verdict: Option<&str>,
        resume_worker: bool,
        cancel_rx: watch::Receiver<bool>,
        desktop: Option<Arc<crate::computer_use::BotDesktopManager>>,
    ) -> Result<Value> {
        let session = self.get_or_create_session(&ctx.run_id);
        let clean_target = target.trim().trim_start_matches('@').to_ascii_lowercase();
        if clean_target.is_empty() || message.trim().is_empty() {
            return Err(anyhow!("`member` and `message` are required"));
        }
        let verdict_clean = review_verdict
            .map(str::trim)
            .filter(|s| matches!(*s, "approved" | "changes_requested"))
            .map(String::from);

        let mut g = session.lock().map_err(|_| anyhow!("Team lock"))?;
        let (member_id, member_name, should_launch) = {
            if g.closed || *cancel_rx.borrow() {
                return Err(anyhow!("Coordinator run ended"));
            }
            let key = g
                .members
                .iter()
                .find(|(_, m)| {
                    m.id.eq_ignore_ascii_case(&clean_target)
                        || m.name.eq_ignore_ascii_case(&clean_target)
                        || m.bot_slug.eq_ignore_ascii_case(&clean_target)
                })
                .map(|(k, _)| k.clone())
                .ok_or_else(|| anyhow!("Team member '{target}' not found in this run"))?;

            let member = g.members.get_mut(&key).unwrap();
            if let Some(ref v) = verdict_clean {
                member.review_status = v.clone();
            }
            let will_resume = resume_worker
                && verdict_clean.as_deref() != Some("approved")
                && member.status != "running";

            let feedback = ChatMessagePayload {
                role: "user".into(),
                content: format!(
                    "Coordinator message / Review feedback ({}):\n{}\n\nAddress every point directly, re-verify your changes, and report back cleanly.",
                    verdict_clean.as_deref().unwrap_or("instruction"),
                    message.trim()
                ),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            };
            if member.status == "running" {
                member.pending_feedback.push(feedback);
            } else {
                member.messages.push(feedback);
            }

            if will_resume {
                member.status = "running".to_string();
                member.rounds += 1;
                member.updated_at = Utc::now().to_rfc3339();
            }
            let mname = member.name.clone();
            let now = Utc::now().to_rfc3339();
            g.mailbox.push_back(TeamMailboxMessage {
                id: format!("mb_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
                from: "coordinator".to_string(),
                to: mname.clone(),
                kind: if verdict_clean.is_some() {
                    "review_feedback".to_string()
                } else {
                    "revision_request".to_string()
                },
                body: message.trim().to_string(),
                changed_files: Vec::new(),
                review_verdict: verdict_clean.clone(),
                read: true,
                created_at: now,
            });
            (key, mname, will_resume)
        };

        let _ = emit_run_event_raw(
            &db,
            &event_bus,
            &ctx.run_id,
            "team_mailbox_message",
            Some("Coordinator"),
            None,
            &format!("Coordinator -> @{member_name}: {}", message.trim().chars().take(110).collect::<String>()),
            None,
            json!({
                "from": "coordinator",
                "to": member_name,
                "review_verdict": verdict_clean,
                "body": message.trim(),
                "resumed": should_launch,
            }),
        );

        if should_launch {
            let _ = emit_run_event_raw(
                &db,
                &event_bus,
                &ctx.run_id,
                "subagent_reopened",
                Some(&member_name),
                None,
                &format!("Reopened @{member_name} to address review feedback..."),
                None,
                json!({
                    "task_id": member_id,
                    "bot_name": member_name,
                    "review_verdict": verdict_clean,
                }),
            );
        }
        drop(g);
        if should_launch {
            self.launch_member_task(
                session,
                db,
                event_bus,
                ctx,
                member_id.clone(),
                cancel_rx,
                std::time::Duration::ZERO,
                desktop,
            );
        }

        Ok(json!({
            "ok": true,
            "member_id": member_id,
            "member_name": member_name,
            "review_verdict": verdict_clean,
            "resumed_worker": should_launch,
        }))
    }
}

fn member_summary_json(m: &TeamMemberState) -> Value {
    json!({
        "id": m.id,
        "name": m.name,
        "role": m.role,
        "mode": m.mode,
        "status": m.status,
        "review_status": m.review_status,
        "changed_files": m.changed_files,
        "rounds": m.rounds,
        "report": m.report,
        "updated_at": m.updated_at,
    })
}

fn member_report_json(m: &TeamMemberState) -> Value {
    json!({
        "task_id": m.id,
        "bot_id": m.bot_id,
        "bot_slug": m.bot_slug,
        "bot_name": m.name,
        "role": m.role,
        "mode": m.mode,
        "caller_bot_id": m.caller_bot_id,
        "caller_bot_name": m.caller_bot_name,
        "status": m.status,
        "review_status": m.review_status,
        "goal": m.goal,
        "delegated_goal": m.goal,
        "report": m.report,
        "evidence_count": m.evidence.len(),
        "changed_files": m.changed_files,
        "rounds": m.rounds,
        "joined_notice": format!("{} ({})", m.name, m.role),
    })
}

pub fn summarize_tool_call(tool_name: &str, args: &Value) -> (String, String, Option<String>) {
    let pick_path = || {
        args.get("path")
            .or_else(|| args.get("file_path"))
            .or_else(|| args.get("target_path"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };
    match tool_name {
        "terminal_exec" => {
            let exe = args.get("executable").and_then(|v| v.as_str()).unwrap_or("").trim();
            let args_vec: Vec<&str> = args
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|x| x.as_str()).collect())
                .unwrap_or_default();
            let raw_cmd = args
                .get("command")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|| format!("{} {}", exe, args_vec.join(" ")).trim().to_string());
            let cmd = if raw_cmd.is_empty() { "terminal command".to_string() } else { raw_cmd };
            let cwd = args.get("cwd").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
            let detail = match cwd {
                Some(dir) => format!("$ {cmd} (in {dir})"),
                None => format!("$ {cmd}"),
            };
            ("terminal".to_string(), detail, Some(cmd))
        }
        "bg_shell_start" => {
            let cmd = args.get("command").and_then(|v| v.as_str()).unwrap_or("background shell").trim();
            ("terminal".to_string(), format!("bg $ {cmd}"), Some(cmd.to_string()))
        }
        "bg_shell_read" => {
            let id = args.get("session_id").or_else(|| args.get("id")).and_then(|v| v.as_str()).unwrap_or("shell");
            ("terminal".to_string(), format!("Read bg shell `{id}`"), Some(id.to_string()))
        }
        "bg_shell_stop" => {
            let id = args.get("session_id").or_else(|| args.get("id")).and_then(|v| v.as_str()).unwrap_or("shell");
            ("terminal".to_string(), format!("Stop bg shell `{id}`"), Some(id.to_string()))
        }
        "read_file_range" | "read_file" => {
            let p = pick_path().unwrap_or_else(|| "file".to_string());
            let s = args.get("start_line").and_then(|v| v.as_u64());
            let e = args.get("end_line").and_then(|v| v.as_u64());
            let range = match (s, e) {
                (Some(a), Some(b)) => format!(" (L{a}-L{b})"),
                (Some(a), None) => format!(" (from L{a})"),
                _ => String::new(),
            };
            ("read".to_string(), format!("Read {p}{range}"), Some(p))
        }
        "grep_text" => {
            let q = args
                .get("query")
                .or_else(|| args.get("pattern"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let sub = args.get("path_prefix").or_else(|| args.get("path")).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
            let detail = match sub {
                Some(dir) => format!("Grep \"{q}\" in {dir}"),
                None => format!("Grep \"{q}\""),
            };
            ("search".to_string(), detail, Some(q.to_string()))
        }
        "symbol_search" => {
            let sym = args.get("query").or_else(|| args.get("symbol")).and_then(|v| v.as_str()).unwrap_or("").trim();
            ("search".to_string(), format!("Symbol search `{sym}`"), Some(sym.to_string()))
        }
        "folder_tree" => {
            let depth = args.get("max_depth").and_then(|v| v.as_u64()).unwrap_or(4);
            ("analyze".to_string(), format!("Scan folder tree (depth {depth})"), pick_path())
        }
        "glob_files" => {
            let pat = args.get("pattern").and_then(|v| v.as_str()).unwrap_or("**/*");
            ("analyze".to_string(), format!("List files matching `{pat}`"), Some(pat.to_string()))
        }
        "repo_map" => ("analyze".to_string(), "Map repository symbols & layout".to_string(), pick_path()),
        "code_outline" => {
            let p = pick_path().unwrap_or_else(|| "file".to_string());
            ("analyze".to_string(), format!("Analyze code outline: {p}"), Some(p))
        }
        "git_inspect" => {
            let mode = args.get("mode").or_else(|| args.get("action")).and_then(|v| v.as_str()).unwrap_or("status");
            ("analyze".to_string(), format!("Git inspect ({mode})"), Some(mode.to_string()))
        }
        "workspace_diagnostics" => {
            let target = pick_path();
            let detail = match &target {
                Some(p) => format!("Run diagnostics on {p}"),
                None => "Run workspace diagnostics".to_string(),
            };
            ("analyze".to_string(), detail, target)
        }
        "audit_packages" => ("analyze".to_string(), "Audit workspace dependencies".to_string(), None),
        "edit_file_block" | "edit_file_lines" | "apply_patch" | "write_file" => {
            let p = pick_path().unwrap_or_else(|| "file".to_string());
            let verb = if tool_name == "write_file" { "Write" } else { "Edit" };
            ("edit".to_string(), format!("{verb} {p}"), Some(p))
        }
        "delete_file" | "revert_patch" => {
            let p = pick_path().unwrap_or_else(|| "file".to_string());
            let verb = if tool_name == "delete_file" { "Delete" } else { "Revert" };
            ("edit".to_string(), format!("{verb} {p}"), Some(p))
        }
        "web_search" => {
            let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
            ("web".to_string(), format!("Web search: {q}"), Some(q.to_string()))
        }
        "browser_run" | "browser_step" | "browser_snapshot_refs" | "verify_ui" => {
            let act = args.get("action").or_else(|| args.get("url")).and_then(|v| v.as_str()).unwrap_or(tool_name);
            ("web".to_string(), format!("{tool_name}: {act}"), Some(act.to_string()))
        }
        "computer_use" => {
            let act = args
                .get("action")
                .and_then(|v| v.as_str())
                .map(String::from)
                .unwrap_or_else(|| {
                    let count = args.get("actions").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(1);
                    format!("{count} action(s)")
                });
            ("computer".to_string(), format!("Computer control: {act}"), Some(act))
        }
        "agent_team_spawn" => {
            let names: Vec<String> = args
                .get("members")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("name").and_then(|n| n.as_str()).map(|s| format!("@{s}")))
                        .collect()
                })
                .unwrap_or_default();
            let detail = if names.is_empty() {
                "Spawn agent teammates".to_string()
            } else {
                format!("Spawn team: {}", names.join(", "))
            };
            ("team".to_string(), detail, None)
        }
        "agent_team_wait" => ("team".to_string(), "Await teammate updates".to_string(), None),
        "agent_team_send" => {
            let member = args.get("member").and_then(|v| v.as_str()).unwrap_or("teammate");
            ("team".to_string(), format!("Review & message @{member}"), Some(member.to_string()))
        }
        "agent_team_status" => ("team".to_string(), "Check team progress".to_string(), None),
        "delegate_subagents" => ("team".to_string(), "Delegate parallel specialist subtasks".to_string(), None),
        "ping_bot" => {
            let bot = args
                .get("bot_id_or_name")
                .or_else(|| args.get("bot"))
                .and_then(|v| v.as_str())
                .unwrap_or("bot")
                .trim();
            ("team".to_string(), format!("Ping specialist bot @{bot}"), Some(bot.to_string()))
        }
        "browser_console_errors" => (
            "browser".to_string(),
            "Inspect live Chrome console & network errors".to_string(),
            None,
        ),
        _ => ("tool".to_string(), tool_name.to_string(), pick_path()),
    }
}

pub fn summarize_tool_result(tool_name: &str, raw_out: &str) -> (bool, Option<i32>, String) {
    let trimmed = raw_out.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        if tool_name == "terminal_exec" || val.get("exit_code").is_some() {
            let code_i64 = val.get("exit_code").and_then(|v| v.as_i64());
            let code = code_i64.map(|c| c as i32);
            let timed_out = val.get("timed_out").and_then(|v| v.as_bool()).unwrap_or(false);
            let canceled = val.get("canceled").and_then(|v| v.as_bool()).unwrap_or(false);
            let ok = code == Some(0) && !timed_out && !canceled;
            let raw_text = val
                .get("full_log")
                .or_else(|| val.get("stderr"))
                .or_else(|| val.get("stdout"))
                .or_else(|| val.get("stderr_preview"))
                .or_else(|| val.get("stdout_preview"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let preview_lines: Vec<&str> = raw_text.lines().rev().take(6).collect();
            let ordered: String = preview_lines.into_iter().rev().collect::<Vec<_>>().join("\n");
            let preview: String = ordered.chars().take(320).collect();
            return (ok, code, preview);
        }
        let ok = val.get("ok").and_then(|v| v.as_bool()).unwrap_or_else(|| {
            val.get("error").is_none()
        });
        let preview = val
            .get("error")
            .or_else(|| val.get("summary"))
            .or_else(|| val.get("message"))
            .and_then(|v| v.as_str())
            .map(|s| s.chars().take(320).collect())
            .unwrap_or_else(|| trimmed.chars().take(240).collect());
        return (ok, None, preview);
    }
    let is_err = trimmed.starts_with("Error:") || trimmed.starts_with("Failed:");
    (!is_err, None, trimmed.chars().take(280).collect())
}

pub struct WorkerExecInput {
    pub db: Arc<Database>,
    pub event_bus: Option<(String, broadcast::Sender<RunEvent>)>,
    pub workspace_root: PathBuf,
    pub provider_id: String,
    pub model_id: String,
    pub display_name: String,
    pub bot_id: Option<String>,
    pub task_id: Option<String>,
    pub allow_write: bool,
    pub owned_paths: Vec<String>,
    pub max_steps: usize,
    pub initial_messages: Vec<ChatMessagePayload>,
    pub mailbox_notify: Option<(Arc<Mutex<TeamSession>>, String)>,
    pub desktop: Option<Arc<crate::computer_use::BotDesktopManager>>,
}

pub struct WorkerExecOutput {
    pub report: String,
    pub evidence: Vec<String>,
    pub changed_files: Vec<String>,
    pub messages: Vec<ChatMessagePayload>,
    pub canceled: bool,
    pub failed: bool,
    pub error: Option<String>,
}

const WORKER_LLM_MAX_TRANSIENT_RETRIES: u32 = 2;
const WORKER_LLM_RETRY_MAX_DELAY_MS: u64 = 8_000;
const MULTIAGENT_LLM_MAX_CONCURRENCY: usize = 3;

static MULTIAGENT_LLM_SEMAPHORE: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> =
    std::sync::OnceLock::new();

pub(crate) fn shared_multiagent_llm_semaphore() -> &'static Arc<tokio::sync::Semaphore> {
    MULTIAGENT_LLM_SEMAPHORE.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(MULTIAGENT_LLM_MAX_CONCURRENCY)))
}

/// Adds bounded 150..550ms jitter to retry delays >= 100ms so concurrent agents never retry in lockstep.
pub(crate) fn jitter_retry_delay(base: std::time::Duration, salt: u64) -> std::time::Duration {
    if base < std::time::Duration::from_millis(100) {
        return base;
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let jitter_ms = 150 + ((nanos ^ salt.wrapping_mul(0x9E37_79B9)) % 401);
    base.saturating_add(std::time::Duration::from_millis(jitter_ms))
        .min(std::time::Duration::from_millis(WORKER_LLM_RETRY_MAX_DELAY_MS))
}

/// Sleeps for `delay`, returning `false` immediately if `cancel_rx` becomes `true`.
pub(crate) async fn wait_with_cancel(
    delay: std::time::Duration,
    cancel_rx: &watch::Receiver<bool>,
) -> bool {
    if *cancel_rx.borrow() {
        return false;
    }
    if delay.is_zero() {
        return true;
    }
    let mut cw = cancel_rx.clone();
    tokio::select! {
        _ = async {
            while !*cw.borrow() {
                if cw.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        } => false,
        _ = tokio::time::sleep(delay) => !*cw.borrow(),
    }
}

fn parse_retry_after_ms_from_text(lower_msg: &str) -> Option<u64> {
    if let Some(idx) = lower_msg.find("retry_after_ms") {
        let digits: String = lower_msg[idx + "retry_after_ms".len()..]
            .chars()
            .skip_while(|c| !c.is_ascii_digit())
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let Ok(ms) = digits.parse::<u64>() {
            return Some(ms.min(WORKER_LLM_RETRY_MAX_DELAY_MS));
        }
    }
    for marker in ["retry-after:", "retry-after ", "retry after "] {
        if let Some(idx) = lower_msg.find(marker) {
            let tail = lower_msg[idx + marker.len()..].trim_start();
            let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(val) = digits.parse::<u64>() {
                let after = tail[digits.len()..].trim_start();
                let ms = if after.starts_with("ms") {
                    val
                } else {
                    val.saturating_mul(1_000)
                };
                return Some(ms.min(WORKER_LLM_RETRY_MAX_DELAY_MS));
            }
        }
    }
    None
}

/// Returns the bounded retry delay (<= 8s) if `err` is a transient worker LLM error eligible for retry.
pub(crate) fn classify_transient_worker_llm_error(
    err: &anyhow::Error,
    attempt: u32,
) -> Option<std::time::Duration> {
    let default_ms = (1_000u64 << attempt.min(3)).min(WORKER_LLM_RETRY_MAX_DELAY_MS);
    if let Some(ce) = err.downcast_ref::<CloudRequestError>() {
        if matches!(
            ce.code.as_str(),
            "quota_exceeded"
                | "deepdive_quota_exceeded"
                | "provider_auth_failed"
                | "unsupported_capability"
                | "client_canceled"
                | "provider_forbidden"
        ) {
            return None;
        }
        let is_transient = matches!(ce.http_status, 429 | 502 | 503 | 504)
            || matches!(
                ce.code.as_str(),
                "provider_rate_limited"
                    | "local_rate_limited"
                    | "all_providers_cooldown"
                    | "provider_circuit_open"
                    | "upstream_waf_blocked"
                    | "upstream_timeout"
                    | "upstream_5xx"
                    | "provider_unavailable"
                    | "upstream_network_error"
            );
        if !is_transient {
            return None;
        }
        let ms = ce
            .retry_after_ms
            .unwrap_or(default_ms)
            .min(WORKER_LLM_RETRY_MAX_DELAY_MS);
        return Some(std::time::Duration::from_millis(ms));
    }

    let raw = err.to_string();
    let lower = raw.to_ascii_lowercase();
    if lower.contains("quota_exceeded")
        || lower.contains("deepdive_quota_exceeded")
        || lower.contains("insufficient_quota")
        || lower.contains("provider_auth_failed")
    {
        return None;
    }
    let is_transient = lower.contains("provider_rate_limited")
        || lower.contains("all_providers_cooldown")
        || lower.contains("upstream_waf_blocked")
        || lower.contains("upstream_timeout")
        || lower.contains("http 429")
        || lower.contains("(429")
        || lower.contains("status 429")
        || lower.contains("error 429")
        || lower.contains("429 too many")
        || lower.contains("http 503")
        || lower.contains("(503")
        || lower.contains("status 503")
        || lower.contains("error 503")
        || lower.contains("503 service")
        || is_blocked_html_or_waf_page(None, &raw);
    if !is_transient {
        return None;
    }
    let ms = parse_retry_after_ms_from_text(&lower)
        .unwrap_or(default_ms)
        .min(WORKER_LLM_RETRY_MAX_DELAY_MS);
    Some(std::time::Duration::from_millis(ms))
}

pub fn path_matches_owned_scope(rel_path: &str, owned_paths: &[String]) -> bool {
    if owned_paths.is_empty() {
        return true;
    }
    let clean = rel_path.trim().replace('\\', "/");
    let clean = clean.trim_start_matches("./");
    for pat in owned_paths {
        let p = pat.trim().replace('\\', "/");
        let p = p.trim_start_matches("./");
        if p.is_empty() || p == "*" || p == "**/*" || clean == p || clean.starts_with(&format!("{}/", p.trim_end_matches('/'))) {
            return true;
        }
        if let Ok(glob) = Glob::new(p) {
            if glob.compile_matcher().is_match(clean) {
                return true;
            }
        }
    }
    false
}

pub fn worker_tool_definitions(allow_write: bool, has_team_mailbox: bool) -> Vec<ToolDefinition> {
    let mut tools = vec![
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
                    "end_line": { "type": "integer", "default": 200 }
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
            name: "repo_map".into(),
            description: "Inspect structural AST symbols across the workspace".into(),
            parameters: json!({
                "type": "object",
                "properties": { "query": { "type": "string" }, "max_files": { "type": "integer", "default": 25 } }
            }),
        },
        ToolDefinition {
            name: "symbol_search".into(),
            description: "Search functions, classes, and structs across source files".into(),
            parameters: json!({
                "type": "object",
                "properties": { "query": { "type": "string" } },
                "required": ["query"]
            }),
        },
        ToolDefinition {
            name: "code_outline".into(),
            description: "Extract symbol outline of a file".into(),
            parameters: json!({
                "type": "object",
                "properties": { "path": { "type": "string" } },
                "required": ["path"]
            }),
        },
        ToolDefinition {
            name: "git_inspect".into(),
            description: "Inspect git status, diff, or log inside workspace".into(),
            parameters: json!({
                "type": "object",
                "properties": { "subcommand": { "type": "string", "enum": ["status", "diff", "log"] } },
                "required": ["subcommand"]
            }),
        },
        ToolDefinition {
            name: "workspace_diagnostics".into(),
            description: "Run structured compiler/typecheck diagnostics (cargo check, tsc, eslint, ruff)".into(),
            parameters: json!({
                "type": "object",
                "properties": { "kind": { "type": "string", "default": "auto" }, "path": { "type": "string" } }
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

    if allow_write {
        tools.extend([
            ToolDefinition {
                name: "write_file".into(),
                description: "Create or overwrite a workspace file cleanly (must stay inside owned_paths if specified)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "content": { "type": "string" }
                    },
                    "required": ["path", "content"]
                }),
            },
            ToolDefinition {
                name: "edit_file_block".into(),
                description: "Replace a unique code block inside a workspace file".into(),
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
                description: "Replace exact line numbers in a workspace file".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "start_line": { "type": "integer" },
                        "end_line": { "type": "integer" },
                        "replacement": { "type": "string" }
                    },
                    "required": ["path", "start_line", "end_line", "replacement"]
                }),
            },
            ToolDefinition {
                name: "terminal_exec".into(),
                description: "Run build, test, or lint command in workspace (git push blocked in worker)".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "executable": { "type": "string" },
                        "args": { "type": "array", "items": { "type": "string" } },
                        "cwd_relative": { "type": "string" },
                        "timeout_ms": { "type": "integer", "default": 30000 }
                    },
                    "required": ["executable"]
                }),
            },
            ToolDefinition {
                name: "computer_use".into(),
                description: "Silently control the live Windows desktop or visible browser for delegated UI tasks with this worker's own color-coded cursor badge.".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["snapshot", "list_windows", "launch_app", "attach_window", "click", "double_click", "right_click", "move_cursor", "type_text", "press_key", "hotkey", "scroll", "close"] },
                        "app": { "type": "string" },
                        "url": { "type": "string" },
                        "window_title": { "type": "string" },
                        "ref_id": { "type": "string" },
                        "screen_x": { "type": "integer" },
                        "screen_y": { "type": "integer" },
                        "text": { "type": "string" },
                        "direction": { "type": "string", "enum": ["up", "down"] },
                        "desktop": { "type": "boolean" },
                        "actions": { "type": "array", "items": { "type": "object" } }
                    }
                }),
            },
        ]);
    }

    if has_team_mailbox {
        tools.push(ToolDefinition {
            name: "send_team_message".into(),
            description: "Post a progress update, interface question, or blocker notice to the Coordinator mailbox".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "message": { "type": "string" },
                    "kind": { "type": "string", "enum": ["question", "report"], "default": "question" }
                },
                "required": ["message"]
            }),
        });
    }

    tools
}

pub async fn execute_scoped_worker_loop(
    mut input: WorkerExecInput,
    cancel_rx: watch::Receiver<bool>,
) -> WorkerExecOutput {
    let mut w_msgs = std::mem::take(&mut input.initial_messages);
    let tools = worker_tool_definitions(input.allow_write, input.mailbox_notify.is_some());
    let mut evidence = Vec::new();
    let mut changed_files: Vec<String> = Vec::new();
    let mut changed_set: HashSet<String> = HashSet::new();
    let mut report_text = String::new();
    let mut was_canceled = *cancel_rx.borrow();
    let mut last_error: Option<String> = None;
    let eff_steps = input.max_steps.clamp(2, 16);
    let take_feedback = || {
        let Some((session, _)) = &input.mailbox_notify else {
            return Vec::new();
        };
        let Ok(mut team) = session.lock() else {
            return Vec::new();
        };
        input
            .task_id
            .as_ref()
            .and_then(|id| team.members.get_mut(id))
            .map(|m| std::mem::take(&mut m.pending_feedback))
            .unwrap_or_default()
    };

    if !was_canceled && input.provider_id.trim().is_empty() {
        let err_msg = format!(
            "No LLM provider configured for worker '{}' (provider_id is empty).",
            input.display_name
        );
        return WorkerExecOutput {
            report: format!("[{}] Failed: {err_msg}", input.display_name),
            evidence,
            changed_files,
            messages: w_msgs,
            canceled: false,
            failed: true,
            error: Some(err_msg),
        };
    }

    let emit_progress = |phase: &str,
                         detail: &str,
                         extra: Option<Value>| {
        if let Some((ref rid, ref bus)) = input.event_bus {
            let _team_guard = if let Some((session, _)) = &input.mailbox_notify {
                let Ok(team) = session.lock() else { return };
                if team.closed {
                    return;
                }
                Some(team)
            } else {
                None
            };
            let mut payload = json!({
                "task_id": input.task_id,
                "bot_id": input.bot_id,
                "bot_name": input.display_name,
                "phase": phase,
                "detail": detail,
            });
            if let (Some(obj), Some(Value::Object(ext))) = (payload.as_object_mut(), extra) {
                for (k, v) in ext {
                    obj.insert(k, v);
                }
            }
            let _ = emit_run_event_raw(
                &input.db,
                bus,
                rid,
                "subagent_progress",
                Some(&input.display_name),
                None,
                &format!("@{}: {}", input.display_name, detail),
                None,
                payload,
            );
        }
    };

    for _wstep in 0..eff_steps {
        if *cancel_rx.borrow() {
            was_canceled = true;
            break;
        }
        w_msgs.extend(take_feedback());
        emit_progress(
            "thinking",
            &format!("Step {} — analyzing & planning...", _wstep + 1),
            Some(json!({ "step": _wstep + 1 })),
        );
        let mut retry_attempt: u32 = 0;
        let resp = loop {
            let mut cw = cancel_rx.clone();
            let permit = tokio::select! {
                _ = async {
                    while !*cw.borrow() {
                        if cw.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => {
                    was_canceled = true;
                    break None;
                }
                p = shared_multiagent_llm_semaphore().clone().acquire_owned() => match p {
                    Ok(permit) => permit,
                    Err(_) => {
                        was_canceled = true;
                        break None;
                    }
                }
            };
            let attempt_res = tokio::select! {
                _ = async {
                    while !*cw.borrow() {
                        if cw.changed().await.is_err() {
                            std::future::pending::<()>().await;
                        }
                    }
                } => {
                    drop(permit);
                    was_canceled = true;
                    break None;
                }
                r = chat_completion_stream(
                    &input.db,
                    &input.provider_id,
                    &input.model_id,
                    &w_msgs,
                    &tools,
                    12_288,
                    None,
                    |_| {},
                ) => r,
            };
            drop(permit);
            match attempt_res {
                Ok(comp) => break Some(Ok(comp)),
                Err(e) => {
                    if *cancel_rx.borrow() {
                        was_canceled = true;
                        break None;
                    }
                    if retry_attempt < WORKER_LLM_MAX_TRANSIENT_RETRIES {
                        if let Some(delay) = classify_transient_worker_llm_error(&e, retry_attempt) {
                            let wait_delay = jitter_retry_delay(delay, (_wstep as u64) * 31 + retry_attempt as u64);
                            let clean_e = summarize_html_or_http_error(None, &e.to_string());
                            emit_progress(
                                "retrying",
                                &format!(
                                    "Transient error ({clean_e}) — retry {}/{} in {}ms",
                                    retry_attempt + 1,
                                    WORKER_LLM_MAX_TRANSIENT_RETRIES,
                                    wait_delay.as_millis()
                                ),
                                Some(json!({
                                    "step": _wstep + 1,
                                    "retry": retry_attempt + 1,
                                    "max_retries": WORKER_LLM_MAX_TRANSIENT_RETRIES,
                                    "delay_ms": wait_delay.as_millis() as u64,
                                    "error": clean_e,
                                })),
                            );
                            if !wait_with_cancel(wait_delay, &cancel_rx).await {
                                was_canceled = true;
                                break None;
                            }
                            retry_attempt += 1;
                            continue;
                        }
                    }
                    break Some(Err(e));
                }
            }
        };
        let Some(resp) = resp else {
            break;
        };

        match resp {
            Ok(comp) => {
                if comp.tool_calls.is_empty() {
                    if !comp.content.trim().is_empty() {
                        report_text = comp.content.trim().to_string();
                    } else if let Some(rs) = comp.reasoning_summary {
                        report_text = rs.trim().to_string();
                    }
                    w_msgs.push(ChatMessagePayload {
                        role: "assistant".into(),
                        content: report_text.clone(),
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: None,
                        tool_calls: None,
                    });
                    let feedback = take_feedback();
                    if !feedback.is_empty() {
                        w_msgs.extend(feedback);
                        report_text.clear();
                        continue;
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
                    if *cancel_rx.borrow() {
                        was_canceled = true;
                        break;
                    }
                    let a: Value = serde_json::from_str(&tc.arguments_json).unwrap_or(json!({}));
                    let (cat, detail, target) = summarize_tool_call(&tc.name, &a);
                    emit_progress(
                        "tool_started",
                        &detail,
                        Some(json!({
                            "step": _wstep + 1,
                            "tool": tc.name,
                            "tool_call_id": tc.id,
                            "category": cat,
                            "target": target,
                            "command": if tc.name == "terminal_exec" { target.clone() } else { None::<String> },
                        })),
                    );
                    let raw_out = execute_worker_tool_call(
                        &input,
                        &tc.id,
                        &tc.name,
                        &a,
                        cancel_rx.clone(),
                        &mut evidence,
                        &mut changed_set,
                        &mut changed_files,
                    )
                    .await;
                    let (ok, exit_code, preview) = summarize_tool_result(&tc.name, &raw_out);
                    emit_progress(
                        "tool_completed",
                        &detail,
                        Some(json!({
                            "step": _wstep + 1,
                            "tool": tc.name,
                            "tool_call_id": tc.id,
                            "category": cat,
                            "target": target,
                            "command": if tc.name == "terminal_exec" { target.clone() } else { None::<String> },
                            "ok": ok,
                            "exit_code": exit_code,
                            "output_preview": preview,
                            "changed_files": changed_files.clone(),
                        })),
                    );
                    let bounded_out = if let Some((ref rid, _)) = input.event_bus {
                        format_dual_form_tool_output(&input.db, rid, &tc.id, &tc.name, &raw_out).prompt_text
                    } else {
                        raw_out
                    };
                    w_msgs.push(ChatMessagePayload {
                        role: "tool".into(),
                        content: bounded_out,
                        reasoning_content: None,
                        content_parts: None,
                        tool_call_id: Some(tc.id),
                        tool_calls: None,
                    });
                }
            }
            Err(e) => {
                last_error = Some(summarize_html_or_http_error(None, &e.to_string()));
                break;
            }
        }
    }

    was_canceled |= *cancel_rx.borrow();
    if report_text.trim().is_empty() && was_canceled {
        report_text = format!("[{}] Task canceled.", input.display_name);
    } else if report_text.trim().is_empty()
        && last_error.is_none()
        && !*cancel_rx.borrow()
        && (!evidence.is_empty() || !changed_files.is_empty())
    {
        w_msgs.push(ChatMessagePayload {
            role: "user".into(),
            content: "Summarize all completed edits, inspections, and verification outputs concisely for the Coordinator.".into(),
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        });
        let mut summary_cancel = cancel_rx.clone();
        let summary = tokio::select! {
            _ = summary_cancel.wait_for(|canceled| *canceled) => {
                was_canceled = true;
                None
            }
            result = async {
                let _permit = shared_multiagent_llm_semaphore().acquire().await.ok()?;
                chat_completion_stream(
                    &input.db,
                    &input.provider_id,
                    &input.model_id,
                    &w_msgs,
                    &[],
                    8_192,
                    None,
                    |_| {},
                ).await.ok()
            } => result,
        };
        if let Some(syn) = summary {
            if !syn.content.trim().is_empty() {
                report_text = syn.content.trim().to_string();
            }
        }
    }

    let failed = !was_canceled && last_error.is_some();
    if report_text.trim().is_empty() {
        if let Some(ref err_s) = last_error {
            report_text = format!(
                "[{}] Failed ({} changed file(s), {} inspection note(s)): {err_s}",
                input.display_name,
                changed_files.len(),
                evidence.len()
            );
        } else if was_canceled {
            report_text = format!("[{}] Task canceled.", input.display_name);
        } else {
            report_text = format!(
                "[{}] Completed work ({} changed file(s), {} inspection note(s)).",
                input.display_name,
                changed_files.len(),
                evidence.len()
            );
        }
    }

    WorkerExecOutput {
        report: report_text,
        evidence,
        changed_files,
        messages: w_msgs,
        canceled: was_canceled,
        failed,
        error: if failed { last_error } else { None },
    }
}

async fn execute_worker_tool_call(
    input: &WorkerExecInput,
    tc_id: &str,
    tool_name: &str,
    a: &Value,
    cancel_rx: watch::Receiver<bool>,
    evidence: &mut Vec<String>,
    changed_set: &mut HashSet<String>,
    changed_files: &mut Vec<String>,
) -> String {
    match tool_name {
        "folder_tree" => {
            let depth = a.get("max_depth").and_then(|v| v.as_u64()).unwrap_or(3) as usize;
            build_folder_tree(&input.workspace_root, depth, 250)
                .map(|t| {
                    evidence.push("folder_tree inspected".into());
                    serde_json::to_string_pretty(&t).unwrap_or_default()
                })
                .unwrap_or_else(|e| format!("Error: {e}"))
        }
        "glob_files" => {
            let pat = a.get("pattern").and_then(|v| v.as_str()).unwrap_or("**/*");
            glob_files(&input.workspace_root, pat, 150)
                .map(|list| {
                    evidence.push(format!("glob '{pat}': {} files", list.len()));
                    serde_json::to_string_pretty(&list).unwrap_or_default()
                })
                .unwrap_or_else(|e| format!("Error: {e}"))
        }
        "read_file_range" | "read_file" => {
            let p = a.get("path").or_else(|| a.get("file_path")).and_then(|v| v.as_str()).unwrap_or("");
            let s = a.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            let e = a.get("end_line").and_then(|v| v.as_u64()).unwrap_or(1000) as usize;
            read_file_range(&input.workspace_root, p, s, e)
                .map(|(c, tot, _)| {
                    if let Some((ref rid, ref bus)) = input.event_bus {
                        let _ = emit_run_event_raw(
                            &input.db,
                            bus,
                            rid,
                            "agent_code_cursor",
                            Some(&input.display_name),
                            Some(tc_id),
                            &format!("{} inspecting {p} L{s}-{}", input.display_name, e.min(tot.max(1))),
                            None,
                            json!({
                                "bot_id": input.bot_id.clone().unwrap_or_else(|| input.display_name.clone()),
                                "bot_name": input.display_name,
                                "action": "reading",
                                "path": p,
                                "start_line": s,
                                "end_line": e.min(tot.max(1)),
                                "active_line": s,
                                "total_lines": tot,
                            }),
                        );
                    }
                    evidence.push(format!("{p} ({tot} lines) inspected"));
                    c
                })
                .unwrap_or_else(|er| format!("Error: {er}"))
        }
        "grep_text" => {
            let q = a.get("query").and_then(|v| v.as_str()).unwrap_or("");
            grep_text(&input.workspace_root, q, 30)
                .map(|m| {
                    evidence.push(format!("grep '{q}': {} hits", m.len()));
                    serde_json::to_string_pretty(&m).unwrap_or_default()
                })
                .unwrap_or_else(|er| format!("Error: {er}"))
        }
        "repo_map" => {
            let q = a.get("query").and_then(|v| v.as_str());
            let max_f = a.get("max_files").and_then(|v| v.as_u64()).unwrap_or(25) as usize;
            build_repo_map(&input.workspace_root, q, max_f)
                .map(|v| serde_json::to_string_pretty(&v).unwrap_or_default())
                .unwrap_or_else(|er| format!("Error: {er}"))
        }
        "symbol_search" => {
            let q = a.get("query").and_then(|v| v.as_str()).unwrap_or("");
            search_symbols_in_workspace(&input.workspace_root, q, 30)
                .map(|v| serde_json::to_string_pretty(&v).unwrap_or_default())
                .unwrap_or_else(|er| format!("Error: {er}"))
        }
        "code_outline" => {
            let p = a.get("path").and_then(|v| v.as_str()).unwrap_or("");
            extract_code_outline(&input.workspace_root, p, 100)
                .map(|v| serde_json::to_string_pretty(&v).unwrap_or_default())
                .unwrap_or_else(|er| format!("Error: {er}"))
        }
        "git_inspect" => {
            let sub = a.get("subcommand").and_then(|v| v.as_str()).unwrap_or("status");
            git_inspect(&input.workspace_root, sub)
                .await
                .unwrap_or_else(|er| format!("Error: {er}"))
        }
        "workspace_diagnostics" => {
            run_workspace_diagnostics(&input.workspace_root, a, cancel_rx)
                .await
                .map(|v| serde_json::to_string_pretty(&v).unwrap_or_default())
                .unwrap_or_else(|er| format!("Error: {er}"))
        }
        "web_search" => {
            let q = a.get("query").and_then(|v| v.as_str()).unwrap_or("");
            let tavily = std::env::var("TAVILY_API_KEY").ok();
            match search_and_verify(q, tavily.as_deref(), false).await {
                Ok(sr) => {
                    evidence.push(format!("web_search '{q}': {} hits", sr.citations.len()));
                    serde_json::to_string_pretty(&sr).unwrap_or_default()
                }
                Err(er) => format!("Error: {er}"),
            }
        }
        "write_file" | "edit_file_block" | "edit_file_lines" => {
            if !input.allow_write {
                return format!("Permission denied: {} is read-only (reviewer/researcher).", input.display_name);
            }
            let path = a.get("path").or_else(|| a.get("file_path")).and_then(|v| v.as_str()).unwrap_or("");
            if path.trim().is_empty() {
                return "Error: `path` is required".to_string();
            }
            if !path_matches_owned_scope(path, &input.owned_paths) {
                return format!(
                    "Ownership scope guard: '{}' is outside your owned_paths ({}). Coordinate with Coordinator before touching files you don't own.",
                    path,
                    input.owned_paths.join(", ")
                );
            }
            if let Err(er) = check_pre_tool_hooks_in_workspace(tool_name, a, Some(&input.workspace_root)) {
                return format!("Blocked by safety hook: {er}");
            }
            let next_res: Result<String> = (|| {
                let new_c = if let Some(nc) = a.get("new_content").or_else(|| a.get("content")).and_then(|v| v.as_str()) {
                    nc.to_string()
                } else if tool_name == "edit_file_lines" {
                    let s = a.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                    let e = a.get("end_line").and_then(|v| v.as_u64()).unwrap_or(s as u64) as usize;
                    let repl = a.get("replacement").and_then(|v| v.as_str()).unwrap_or("");
                    prepare_line_range_edit(&input.workspace_root, path, s, e, repl)?.proposed_content
                } else {
                    let target = a.get("target").or_else(|| a.get("search")).and_then(|v| v.as_str()).ok_or_else(|| anyhow!("target is required"))?;
                    let repl = a.get("replacement").or_else(|| a.get("replace")).and_then(|v| v.as_str()).ok_or_else(|| anyhow!("replacement is required"))?;
                    prepare_block_edit(&input.workspace_root, path, target, repl)?.proposed_content
                };
                let prop = prepare_patch(&input.workspace_root, path, &new_c)?;
                let (cur_start, cur_end, total_lines) = extract_patch_line_range(&prop.unified_diff, &new_c);
                let rel_norm = prop.relative_path.clone();
                if let Some((ref sess_arc, ref owner_name)) = input.mailbox_notify {
                    let lease_key = rel_norm.replace('\\', "/").to_ascii_lowercase();
                    if let Ok(mut g) = sess_arc.lock() {
                        if let Some(existing) = g.file_leases.get(&lease_key) {
                            let holder_active = g.members.values().any(|m| {
                                m.name.eq_ignore_ascii_case(&existing.owner) && m.status == "running"
                            });
                            if holder_active && !existing.owner.eq_ignore_ascii_case(owner_name) {
                                return Err(anyhow!(
                                    "File lease conflict: '{}' is currently locked by teammate '@{}'. Coordinate via `send_team_message` instead of overwriting.",
                                    rel_norm,
                                    existing.owner
                                ));
                            }
                        }
                        g.file_leases.insert(
                            lease_key,
                            FileLease {
                                path: rel_norm.clone(),
                                owner: owner_name.clone(),
                                acquired_at: Utc::now().to_rfc3339(),
                            },
                        );
                    }
                }
                apply_patch(&input.workspace_root, &rel_norm, prop.base_sha256.as_deref(), &new_c)?;
                if changed_set.insert(rel_norm.clone()) {
                    changed_files.push(rel_norm.clone());
                }
                evidence.push(format!("modified {rel_norm}"));
                if let Some((ref rid, ref bus)) = input.event_bus {
                    let _ = emit_run_event_raw(
                        &input.db,
                        bus,
                        rid,
                        "agent_code_cursor",
                        Some(&input.display_name),
                        Some(tc_id),
                        &format!("{} writing {rel_norm} (L{cur_start}-L{cur_end})", input.display_name),
                        None,
                        json!({
                            "bot_id": input.bot_id.clone().unwrap_or_else(|| input.display_name.clone()),
                            "bot_name": input.display_name,
                            "action": "editing",
                            "path": rel_norm,
                            "start_line": cur_start,
                            "end_line": cur_end,
                            "active_line": cur_start,
                            "total_lines": total_lines,
                        }),
                    );
                }
                Ok(rel_norm)
            })();
            match next_res {
                Ok(rel_norm) => {
                    let mut reply = format!("Successfully updated `{rel_norm}`");
                    if let Some(note) = run_post_edit_hooks(&input.db, &input.workspace_root, tool_name, &[rel_norm]).await {
                        reply.push_str("\n\n");
                        reply.push_str(&note);
                    }
                    reply
                }
                Err(er) => format!("Error: {er}"),
            }
        }
        "terminal_exec" => {
            if !input.allow_write {
                return format!("Permission denied: {} is read-only (cannot execute terminal commands).", input.display_name);
            }
            let exe = a.get("executable").and_then(|v| v.as_str()).unwrap_or("").trim();
            if exe.is_empty() {
                return "Error: `executable` is required".to_string();
            }
            let args_vec: Vec<String> = a
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let joined_args = args_vec.join(" ");
            if is_git_push_command(exe, &joined_args) {
                return "Blocked: workers cannot run git push; report to Coordinator instead.".to_string();
            }
            if let Err(er) = check_pre_tool_hooks_in_workspace("terminal_exec", a, Some(&input.workspace_root)) {
                return format!("Blocked by safety hook: {er}");
            }
            let spec = TerminalRunSpec {
                executable: exe.to_string(),
                args: args_vec,
                cwd_relative: a.get("cwd_relative").and_then(|v| v.as_str()).map(String::from),
                timeout_ms: a.get("timeout_ms").and_then(|v| v.as_u64()).unwrap_or(30_000).clamp(1_000, 90_000),
                env: BTreeMap::new(),
            };
            match run_terminal_command(&input.workspace_root, spec, cancel_rx).await {
                Ok(tr) => {
                    evidence.push(format!("ran `{exe} {joined_args}` -> exit={:?}", tr.exit_code));
                    serde_json::to_string_pretty(&tr).unwrap_or_default()
                }
                Err(er) => format!("Error: {er}"),
            }
        }
        "computer_use" => {
            if !input.allow_write {
                return format!("Permission denied: {} is read-only (reviewer/researcher).", input.display_name);
            }
            let Some(ref desktop) = input.desktop else {
                return "Error: desktop controller is not attached to this worker.".to_string();
            };
            let action = a.get("action").and_then(|v| v.as_str()).unwrap_or("snapshot");
            let label = format!("@{}: {action}", input.display_name);
            desktop.set_phase("executing", "none", &label, Some(&input.display_name));
            let res = desktop.with_action_agent(&input.display_name, async {
                if a.get("actions").and_then(|v| v.as_array()).is_some() {
                    desktop
                        .execute_batch(a)
                        .await
                        .map(|b| serde_json::to_string_pretty(&b).unwrap_or_default())
                } else {
                    desktop.execute_action(a).await.map(|st| {
                        evidence.push(format!("computer_use {action}: {}", st.active_window_title));
                        json!({
                            "ok": st.last_error.is_none() && st.verification_ok != Some(false),
                            "verification_ok": st.verification_ok,
                            "active_window": st.active_window_title,
                            "screen_cursor_x": st.screen_cursor_x,
                            "screen_cursor_y": st.screen_cursor_y,
                            "last_error": st.last_error,
                            "agent_color": crate::computer_use::resolve_agent_cursor_color(&input.display_name),
                        })
                        .to_string()
                    })
                }
            }).await;
            if action.eq_ignore_ascii_case("close") {
                desktop.clear_agent_cursors(Some(&input.display_name));
            }
            match res {
                Ok(out) => out,
                Err(er) => format!("Error: {er}"),
            }
        }
        "send_team_message" => {
            let body = a.get("message").and_then(|v| v.as_str()).unwrap_or("").trim();
            let kind = a.get("kind").and_then(|v| v.as_str()).unwrap_or("question");
            if body.is_empty() {
                return "Error: `message` is required".to_string();
            }
            if let Some((ref sess_arc, ref sender_name)) = input.mailbox_notify {
                let Ok(mut g) = sess_arc.lock() else {
                    return "Coordinator mailbox is unavailable.".to_string();
                };
                if g.closed {
                    return "Coordinator run ended.".to_string();
                }
                g.mailbox.push_back(TeamMailboxMessage {
                    id: format!("mb_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]),
                    from: sender_name.clone(),
                    to: "coordinator".to_string(),
                    kind: kind.to_string(),
                    body: body.to_string(),
                    changed_files: changed_files.clone(),
                    review_verdict: None,
                    read: false,
                    created_at: Utc::now().to_rfc3339(),
                });
                if let Some((ref rid, ref bus)) = input.event_bus {
                    let _ = emit_run_event_raw(
                        &input.db,
                        bus,
                        rid,
                        "team_mailbox_message",
                        Some(sender_name),
                        Some(tc_id),
                        &format!("@{sender_name} -> Coordinator: {}", body.chars().take(110).collect::<String>()),
                        None,
                        json!({
                            "from": sender_name,
                            "to": "coordinator",
                            "kind": kind,
                            "body": body,
                        }),
                    );
                }
                g.notify.notify_waiters();
                "Delivered message to Coordinator mailbox.".to_string()
            } else {
                "No coordinator mailbox attached.".to_string()
            }
        }
        other => format!("Tool `{other}` is restricted to Coordinator."),
    }
}

pub fn team_tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition {
            name: "agent_team_spawn".into(),
            description: "Spawn 1-4 autonomous specialist teammates concurrently in background (e.g. Frontend Engineer + Backend Engineer + Read-Only Reviewer). Returns immediately so the Coordinator stays open to monitor and review their reports.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "members": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": { "type": "string", "description": "Short unique teammate handle (e.g. 'frontend-dev', 'backend-dev', 'reviewer')" },
                                "role": { "type": "string", "description": "Job title (e.g. 'Frontend Engineer', 'Backend Engineer', 'Code Reviewer')" },
                                "mode": { "type": "string", "enum": ["implement", "review", "research"], "default": "implement" },
                                "goal": { "type": "string", "description": "Detailed assignment specification, expected API contracts, files, and tests to run" },
                                "owned_paths": { "type": "array", "items": { "type": "string" }, "description": "Glob paths this teammate is allowed to modify (prevents Frontend/Backend write collisions)" },
                                "bot_slug": { "type": "string", "description": "Optional existing Studio bot slug/name to use as persona" }
                            },
                            "required": ["name", "role", "goal"]
                        }
                    }
                },
                "required": ["members"]
            }),
        },
        ToolDefinition {
            name: "agent_team_wait".into(),
            description: "Wait for spawned teammates to finish or send mailbox reports (`wait_for='any'` wakes immediately when any teammate completes so you can review it while others keep working).".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "wait_for": { "type": "string", "enum": ["any", "all"], "default": "any" },
                    "timeout_ms": { "type": "integer", "default": 45000 }
                }
            }),
        },
        ToolDefinition {
            name: "agent_team_send".into(),
            description: "Send review feedback, API contract updates, or fixup instructions to a teammate. If the teammate already finished and `review_verdict` is not `'approved'`, automatically reopens that teammate with full history to fix issues.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "member": { "type": "string", "description": "Teammate name or id" },
                    "message": { "type": "string", "description": "Concrete review feedback, bug report, or next instruction" },
                    "review_verdict": { "type": "string", "enum": ["approved", "changes_requested"] },
                    "resume_worker": { "type": "boolean", "default": true }
                },
                "required": ["member", "message"]
            }),
        },
        ToolDefinition {
            name: "agent_team_status".into(),
            description: "Inspect live status, changed files, review states, and recent mailbox messages of all team members.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
        },
        ToolDefinition {
            name: "agent_team_verify".into(),
            description: "Verify merge integrity (zero conflict markers) and run an isolated read-only adversarial Reviewer verification pass over changed files.".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "goal": { "type": "string" },
                    "changed_files": { "type": "array", "items": { "type": "string" } },
                    "evidence_summary": { "type": "string" }
                },
                "required": ["goal"]
            }),
        },
    ]
}

pub fn verify_team_merge_integrity(workspace_root: &std::path::Path, changed_files: &[String]) -> Value {
    let mut conflicts: Vec<Value> = Vec::new();
    let mut checked = 0usize;
    let paths: Vec<String> = if !changed_files.is_empty() {
        changed_files.to_vec()
    } else {
        std::process::Command::new("git")
            .args(["diff", "--name-only"])
            .current_dir(workspace_root)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .map(|l| l.trim().replace('\\', "/"))
                    .filter(|l| !l.is_empty())
                    .collect()
            })
            .unwrap_or_default()
    };

    for rel in &paths {
        let Ok(abs) = crate::security::resolve_within_workspace(workspace_root, rel) else {
            continue;
        };
        let Ok(raw) = std::fs::read_to_string(&abs) else {
            continue;
        };
        checked += 1;
        let has_conflict = raw.lines().any(|l| {
            let t = l.trim_start();
            t.starts_with("<<<<<<<") || t.starts_with("=======") || t.starts_with(">>>>>>>")
        });
        if has_conflict {
            conflicts.push(json!({ "path": rel, "issue": "Unresolved merge conflict marker" }));
        }
    }

    json!({
        "ok": conflicts.is_empty(),
        "checked_files": checked,
        "conflicts": conflicts,
    })
}

pub async fn run_adversarial_verifier(
    db: Arc<Database>,
    workspace_root: &std::path::Path,
    provider_id: &str,
    model_id: &str,
    goal: &str,
    changed_files: &[String],
    evidence_summary: &str,
) -> Result<Value> {
    let merge_check = verify_team_merge_integrity(workspace_root, changed_files);
    let diff_text = git_inspect(workspace_root, "diff_full")
        .await
        .unwrap_or_default()
        .chars()
        .take(14_000)
        .collect::<String>();

    let review_prompt = format!(
        "GOAL:\n{goal}\n\nCHANGED FILES:\n{}\n\nTEST & VERIFICATION EVIDENCE:\n{evidence_summary}\n\nGIT DIFF:\n{diff_text}\n\nRespond strictly with JSON: {{\"verdict\":\"approved\"|\"changes_requested\",\"issues\":[\"...\"],\"summary\":\"...\"}}",
        changed_files.join(", ")
    );
    let msgs = vec![
        ChatMessagePayload {
            role: "system".into(),
            content: "You are an isolated adversarial Code Reviewer. You have zero shared author bias. Reject incomplete implementations, broken edge cases, missing error handling, or unverified claims.".into(),
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        },
        ChatMessagePayload {
            role: "user".into(),
            content: review_prompt,
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        },
    ];
    let comp = chat_completion_stream(&db, provider_id, model_id, &msgs, &[], 2_048, Some(0.1), |_| {}).await;
    match comp {
        Ok(res) => Ok(json!({
            "ok": merge_check["ok"].as_bool().unwrap_or(true),
            "merge_integrity": merge_check,
            "verifier_review": res.content.trim(),
        })),
        Err(err) => Ok(json!({
            "ok": merge_check["ok"].as_bool().unwrap_or(true),
            "merge_integrity": merge_check,
            "verifier_review_error": err.to_string(),
        })),
    }
}

/// Deterministic `/goal` Completion Gate: prevents premature chat termination before plan steps,
/// running teammates, unread team reports, or verification milestones actually complete.
pub fn should_continue_goal_run(
    db: &Database,
    teams: &AgentTeamCoordinator,
    run_id: &str,
    assistant_content: &str,
    has_workspace: bool,
    executed_tool_count: usize,
    user_prompt: &str,
    step: usize,
    max_steps: usize,
    goal_nudge_count: usize,
) -> Option<String> {
    if goal_nudge_count >= 8 || step + 1 >= max_steps {
        return None;
    }

    // 1. Active teammates still running concurrently -> never exit prematurely!
    let active_workers = teams.active_worker_names(run_id);
    if !active_workers.is_empty() {
        return Some(format!(
            "GOAL MODE GUARD: Background teammate(s) are still running: [{}]. Call `agent_team_wait` to receive their finished reports and review their work before ending the goal.",
            active_workers.join(", ")
        ));
    }

    // 2. Unread teammate reports sitting in Coordinator mailbox -> inspect & review first!
    if teams.has_unread_reports(run_id) {
        return Some(
            "GOAL MODE GUARD: Unread teammate report(s) are waiting in your mailbox. Call `agent_team_wait(wait_for='any')` or `agent_team_status` to read and review their work, request fixes if needed, and verify integration before concluding."
                .to_string(),
        );
    }

    // 3. Unfinished steps in `run_plans`
    let unfinished_plan_steps: Vec<String> = {
        let Ok(conn) = db.conn.lock() else {
            return None;
        };
        let steps_json: Option<String> = conn
            .query_row(
                "SELECT steps_json FROM run_plans WHERE run_id = ?1 LIMIT 1",
                params![run_id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        if let Some(raw) = steps_json {
            serde_json::from_str::<Vec<Value>>(&raw)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|s| {
                    let st = s.get("status").and_then(|v| v.as_str()).unwrap_or("pending");
                    if matches!(st, "pending" | "in_progress" | "failed") {
                        s.get("title").and_then(|v| v.as_str()).map(|t| format!("{t} [{st}]"))
                    } else {
                        None
                    }
                })
                .collect()
        } else {
            Vec::new()
        }
    };
    if !unfinished_plan_steps.is_empty() {
        return Some(format!(
            "GOAL MODE GUARD: Your execution plan still has unfinished step(s): {}. Complete every remaining step via tools, mark them `done` via `update_plan`, verify the implementation, and conclude with `<!-- GOAL_COMPLETE -->`.",
            unfinished_plan_steps.join(" | ")
        ));
    }

    // 4. Open `in_progress` items in `run_ledgers`
    if let Ok(Some(ledger)) = crate::harness::get_run_ledger(db, run_id) {
        if !ledger.in_progress.is_empty() {
            return Some(format!(
                "GOAL MODE GUARD: `progress_ledger` still lists in-progress work: [{}]. Complete and verify those items and mark them `completed` before concluding.",
                ledger.in_progress.join(" | ")
            ));
        }
    }

    // 5. Missing explicit completion marker on workspace/implementation tasks without explicit user block
    let trimmed = assistant_content.trim();
    if trimmed.contains("<!-- GOAL_COMPLETE -->") || trimmed.contains("<!-- GOAL_CANCELLED -->") {
        return None;
    }

    let lower_reply = trimmed.to_ascii_lowercase();
    let lower_prompt = user_prompt.to_ascii_lowercase();
    let explicitly_blocked_on_user = [
        "please confirm",
        "tasdiqlang",
        "api key",
        "credentials",
        "waiting for your",
        "missing secret",
    ]
    .iter()
    .any(|kw| lower_reply.contains(kw));
    if explicitly_blocked_on_user {
        return None;
    }

    // Catch partial status handoffs like "Next I will...", "Part 1 done...", or ending on an action request before tools ran
    let looks_half_finished = [
        "next, i will",
        "next step",
        "i will now",
        "part 1",
        "let me now",
        "remaining work",
        "keyingi qadam",
        "davom etaman",
        "продолжу",
    ]
    .iter()
    .any(|kw| lower_reply.contains(kw));

    let prompt_looks_trivial = user_prompt.split_whitespace().count() <= 4
        && !lower_prompt.contains("build")
        && !lower_prompt.contains("fix")
        && !lower_prompt.contains("create")
        && !lower_prompt.contains("yarat")
        && !lower_prompt.contains("tuzat");

    if looks_half_finished || (has_workspace && !prompt_looks_trivial && executed_tool_count == 0) {
        return Some(
            "GOAL MODE GUARD: Do NOT stop after a partial message or outline. Execute all remaining actions in the workspace, verify the results with real checks/tests, and ONLY finish once verified (append `<!-- GOAL_COMPLETE -->` on your true final response)."
                .to_string(),
        );
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn owned_scope_blocks_cross_boundary_edits() {
        let fe_scope = vec!["apps/web/**".to_string(), "src/components/*.tsx".to_string()];
        assert!(path_matches_owned_scope("apps/web/src/App.tsx", &fe_scope));
        assert!(path_matches_owned_scope("./src/components/Button.tsx", &fe_scope));
        assert!(!path_matches_owned_scope("services/backend/server.rs", &fe_scope));
        assert!(path_matches_owned_scope("anything/at/all.rs", &[]));
    }

    #[test]
    fn goal_completion_gate_enforces_continuation_across_all_unfinished_signals() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("goal.db")).unwrap();
        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("INSERT INTO conversations(id, title, created_at, updated_at) VALUES ('c1','T',?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at) VALUES ('b1','bot','Bot','assistant','sys','balanced','[]',1,?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at) VALUES ('r_g','c1',NULL,'b1',1,'execute','auto_approve','gemini_studio','m1','Build app','ok',1.0,96,'running',?1)", params![now]).unwrap();
            conn.execute(
                "INSERT INTO run_plans(run_id, steps_json, updated_at) VALUES ('r_g', ?1, ?2)",
                params![r#"[{"title":"Build backend","status":"done"},{"title":"Build frontend","status":"in_progress"}]"#, now],
            )
            .unwrap();
        }
        let teams = AgentTeamCoordinator::default();
        let nudge = should_continue_goal_run(&db, &teams, "r_g", "Backend finished, working on frontend next.", true, 2, "Build fullstack app", 3, 96, 0);
        assert!(nudge.is_some());
        assert!(nudge.unwrap().contains("Build frontend [in_progress]"));

        // Mark all plan steps done and emit GOAL_COMPLETE -> allows clean exit
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE run_plans SET steps_json = ?1 WHERE run_id = 'r_g'",
                params![r#"[{"title":"Build backend","status":"done"},{"title":"Build frontend","status":"done"}]"#],
            )
            .unwrap();
        }
        let done = should_continue_goal_run(&db, &teams, "r_g", "All verified! <!-- GOAL_COMPLETE -->", true, 6, "Build fullstack app", 8, 96, 1);
        assert!(done.is_none());
    }

    #[tokio::test]
    async fn agent_team_spawn_wait_review_and_reopen_roundtrip() {
        use axum::{routing::post, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempdir().unwrap();
        let ws = dir.path().join("team_ws");
        std::fs::create_dir_all(ws.join("frontend")).unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let now = Utc::now().to_rfc3339();

        let call_seq = Arc::new(AtomicUsize::new(0));
        let seq_c = Arc::clone(&call_seq);
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |Json(body): Json<Value>| {
                let s = Arc::clone(&seq_c);
                async move {
                    let msgs = body.get("messages").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                    let last_msg = msgs.last().cloned().unwrap_or(json!({}));
                    let last_role = last_msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let last_content = last_msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
                    let idx = s.fetch_add(1, Ordering::SeqCst);

                    if last_content.contains("Fix button type") {
                        return Json(json!({
                            "id": format!("cmpl_{idx}"),
                            "choices": [{
                                "finish_reason": "tool_calls",
                                "message": {
                                    "role": "assistant",
                                    "content": "",
                                    "tool_calls": [{
                                        "id": format!("tc_fix_{idx}"),
                                        "type": "function",
                                        "function": {
                                            "name": "write_file",
                                            "arguments": json!({
                                                "path": "frontend/Button.tsx",
                                                "content": "export const Button = ({ label }: { label: string }) => <button>{label}</button>;\n"
                                            }).to_string()
                                        }
                                    }]
                                }
                            }]
                        }));
                    }

                    if last_role == "user" && last_content.contains("Assigned Mission") {
                        return Json(json!({
                            "id": format!("cmpl_{idx}"),
                            "choices": [{
                                "finish_reason": "tool_calls",
                                "message": {
                                    "role": "assistant",
                                    "content": "",
                                    "tool_calls": [{
                                        "id": format!("tc_fe_{idx}"),
                                        "type": "function",
                                        "function": {
                                            "name": "write_file",
                                            "arguments": json!({
                                                "path": "frontend/Button.tsx",
                                                "content": "export const Button = () => <button>Click</button>;\n"
                                            }).to_string()
                                        }
                                    }]
                                }
                            }]
                        }));
                    }

                    Json(json!({
                        "id": format!("cmpl_{idx}"),
                        "choices": [{
                            "finish_reason": "stop",
                            "message": {
                                "role": "assistant",
                                "content": "Frontend Button component written and updated cleanly."
                            }
                        }]
                    }))
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO providers(id, name, kind, base_url, status, is_custom, requires_key, default_model, azure_deployment, azure_api_version, privacy_note)
                 VALUES ('mock_team','MockTeam','openai_compat',?1,'connected',1,0,'gpt-mock',NULL,NULL,'test')",
                params![format!("http://{addr}/v1")],
            ).unwrap();
            conn.execute("INSERT INTO conversations(id, title, created_at, updated_at) VALUES ('c_team','T',?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at) VALUES ('bot_main','planner','Planner','coordinator','Lead','balanced','[]',1,?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at) VALUES ('r_team','c_team',?1,'bot_main',1,'execute','auto_approve','mock_team','gpt-mock','Team build','ok',1.0,96,'running',?2)", params![ws.to_string_lossy().to_string(), now]).unwrap();
        }

        let coordinator = AgentTeamCoordinator::default();
        let (tx, _) = broadcast::channel(64);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let ctx = TeamContext {
            run_id: "r_team".into(),
            workspace_root: ws.clone(),
            provider_id: "mock_team".into(),
            model_id: "gpt-mock".into(),
            caller_bot_id: "bot_main".into(),
            caller_bot_name: "Planner".into(),
            max_worker_steps: 8,
            worker_timeout_secs: 30,
        };

        let spawned = coordinator
            .spawn_members(
                db.clone(),
                tx.clone(),
                ctx.clone(),
                &[json!({
                    "name": "frontend-dev",
                    "role": "Frontend Engineer",
                    "mode": "implement",
                    "goal": "Create frontend/Button.tsx",
                    "owned_paths": ["frontend/**"]
                })],
                cancel_rx.clone(),
                None,
            )
            .unwrap();
        assert_eq!(spawned["ok"], true);
        assert!(coordinator
            .spawn_members(
                db.clone(),
                tx.clone(),
                ctx.clone(),
                &[
                    json!({ "name": "valid", "goal": "Read test files" }),
                    json!({ "name": "invalid" }),
                ],
                cancel_rx.clone(),
                None,
            )
            .is_err());
        assert_eq!(
            coordinator.status_snapshot("r_team")["members"].as_array().unwrap().len(),
            1,
            "a malformed member must not leave earlier members from the same call running",
        );

        let waited = coordinator
            .wait_for_team("r_team", "any", 10_000, cancel_rx.clone())
            .await
            .unwrap();
        assert_eq!(waited["running_count"], 0);
        assert!(std::fs::read_to_string(ws.join("frontend").join("Button.tsx")).unwrap().contains("<button>Click</button>"));

        // Send review revision request -> reopens worker and fixes file!
        let sent = coordinator
            .send_to_member(
                db.clone(),
                tx.clone(),
                ctx.clone(),
                "frontend-dev",
                "Fix button type to accept a label prop",
                Some("changes_requested"),
                true,
                cancel_rx.clone(),
                None,
            )
            .unwrap();
        assert_eq!(sent["resumed_worker"], true);

        let waited2 = coordinator
            .wait_for_team("r_team", "all", 10_000, cancel_rx.clone())
            .await
            .unwrap();
        assert_eq!(waited2["running_count"], 0);
        assert!(std::fs::read_to_string(ws.join("frontend").join("Button.tsx")).unwrap().contains("label: string"));

        let mut events = tx.subscribe();
        let queued = coordinator
            .spawn_members(
                db.clone(),
                tx.clone(),
                ctx,
                &[
                    json!({ "name": "backend-dev", "goal": "Inspect API", "mode": "review" }),
                    json!({ "name": "backend-dev", "goal": "Inspect routes", "mode": "review" }),
                ],
                cancel_rx,
                None,
            )
            .unwrap();
        assert_ne!(queued["spawned"][0]["name"], queued["spawned"][1]["name"]);
        let final_reports = coordinator.cleanup_run(&db, &tx, "r_team");
        assert_eq!(final_reports.len(), 3);
        assert_eq!(final_reports.iter().filter(|m| m["status"] == "canceled").count(), 2);
        assert_eq!(final_reports.iter().filter(|m| m["status"] == "completed").count(), 1);
        assert!(!coordinator.has_active_workers("r_team"));
        assert!(coordinator.cleanup_run(&db, &tx, "r_team").is_empty());
        tokio::task::yield_now().await;
        let canceled_events: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
            .filter(|event| event.kind == "subagent_completed")
            .map(|event| event.payload)
            .collect();
        assert_eq!(canceled_events.len(), 2);
        assert!(canceled_events.iter().all(|payload| payload["status"] == "canceled"));
        assert_ne!(canceled_events[0]["task_id"], canceled_events[1]["task_id"]);
    }

    #[test]
    fn summarize_tool_call_and_result_extract_exact_commands_and_files() {
        let (cat, detail, target) = summarize_tool_call(
            "terminal_exec",
            &json!({ "executable": "cargo", "args": ["test", "--lib"], "cwd": "services/runtime" }),
        );
        assert_eq!(cat, "terminal");
        assert_eq!(detail, "$ cargo test --lib (in services/runtime)");
        assert_eq!(target.as_deref(), Some("cargo test --lib"));

        let (cat_r, detail_r, target_r) = summarize_tool_call(
            "read_file_range",
            &json!({ "path": "src/App.tsx", "start_line": 10, "end_line": 50 }),
        );
        assert_eq!(cat_r, "read");
        assert_eq!(detail_r, "Read src/App.tsx (L10-L50)");
        assert_eq!(target_r.as_deref(), Some("src/App.tsx"));

        let (ok, code, preview) = summarize_tool_result(
            "terminal_exec",
            r#"{"exit_code":101,"full_log":"compiling...\nerror[E0425]: cannot find value x","timed_out":false,"canceled":false}"#,
        );
        assert!(!ok);
        assert_eq!(code, Some(101));
        assert!(preview.contains("E0425"));
    }

    #[test]
    fn transient_worker_llm_error_classifier_covers_all_codes_and_caps_retry_after() {
        use axum::http::HeaderMap;

        let hdrs = HeaderMap::new();
        for (status, body, expected_ms) in [
            (429, r#"{"code":"provider_rate_limited","retry_after_ms":1250}"#, 1250),
            (429, r#"{"code":"provider_rate_limited","retry_after_ms":60000}"#, 8000),
            (503, r#"{"code":"provider_unavailable","retry_after_ms":500}"#, 500),
            (403, r#"{"code":"upstream_waf_blocked","retry_after_ms":15000}"#, 8000),
            (504, r#"{"code":"upstream_timeout","retry_after_ms":900}"#, 900),
            (503, r#"{"code":"all_providers_cooldown","retry_after_ms":2000}"#, 2000),
        ] {
            let err = anyhow::Error::new(CloudRequestError::from_response(status, &hdrs, body, Some(1)));
            assert_eq!(
                classify_transient_worker_llm_error(&err, 0),
                Some(std::time::Duration::from_millis(expected_ms)),
                "status={status} body={body}"
            );
        }

        // Non-transient CloudRequestErrors must not retry.
        for (status, body) in [
            (429, r#"{"code":"quota_exceeded","error":"hard quota"}"#),
            (401, r#"{"code":"provider_auth_failed","error":"bad key"}"#),
            (403, r#"{"code":"provider_forbidden","error":"forbidden"}"#),
            (400, r#"{"code":"bad_request","error":"invalid json"}"#),
        ] {
            let err = anyhow::Error::new(CloudRequestError::from_response(status, &hdrs, body, Some(1)));
            assert_eq!(
                classify_transient_worker_llm_error(&err, 0),
                None,
                "must not retry status={status} body={body}"
            );
        }

        // Raw error string fallbacks including WAF HTML and capped Retry-After.
        assert_eq!(
            classify_transient_worker_llm_error(&anyhow!("HTTP 429 Too Many Requests; Retry-After: 3"), 0),
            Some(std::time::Duration::from_secs(3))
        );
        assert_eq!(
            classify_transient_worker_llm_error(&anyhow!("HTTP 503 Service Unavailable; retry-after: 45"), 0),
            Some(std::time::Duration::from_secs(8))
        );
        assert!(classify_transient_worker_llm_error(
            &anyhow!("<html><title>Attention Required</title>Cloudflare sorry, you have been blocked</html>"),
            0
        )
        .is_some());
        assert!(classify_transient_worker_llm_error(&anyhow!("upstream_waf_blocked"), 0).is_some());
        assert!(classify_transient_worker_llm_error(&anyhow!("all_providers_cooldown"), 0).is_some());
        assert!(classify_transient_worker_llm_error(&anyhow!("upstream_timeout"), 0).is_some());
    }

    #[tokio::test]
    async fn wait_with_cancel_aborts_promptly_when_canceled() {
        let (tx_pre, rx_pre) = watch::channel(true);
        let t0 = std::time::Instant::now();
        assert!(!wait_with_cancel(std::time::Duration::from_secs(10), &rx_pre).await);
        assert!(t0.elapsed() < std::time::Duration::from_millis(200));
        drop(tx_pre);

        let (tx_mid, rx_mid) = watch::channel(false);
        let t1 = std::time::Instant::now();
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            let _ = tx_mid.send(true);
        });
        assert!(!wait_with_cancel(std::time::Duration::from_secs(10), &rx_mid).await);
        assert!(t1.elapsed() < std::time::Duration::from_millis(1000));

        let (_tx_ok, rx_ok) = watch::channel(false);
        assert!(wait_with_cancel(std::time::Duration::from_millis(10), &rx_ok).await);
    }

    #[tokio::test]
    async fn execute_scoped_worker_loop_empty_provider_returns_failed_not_completed() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("empty_prov.db")).unwrap());
        let (_tx, rx) = watch::channel(false);
        let out = execute_scoped_worker_loop(
            WorkerExecInput {
                db,
                event_bus: None,
                workspace_root: dir.path().to_path_buf(),
                provider_id: String::new(),
                model_id: String::new(),
                display_name: "Worker".into(),
                bot_id: None,
                task_id: Some("t1".into()),
                allow_write: false,
                owned_paths: vec![],
                max_steps: 4,
                initial_messages: vec![],
                mailbox_notify: None,
                desktop: None,
            },
            rx,
        )
        .await;
        assert!(out.failed);
        assert!(!out.canceled);
        assert!(out.error.as_deref().unwrap_or("").contains("empty"));
        assert!(!out.report.contains("Completed"));
    }

    #[tokio::test]
    async fn execute_scoped_worker_loop_retries_waf_and_preserves_single_tool_execution() {
        use axum::{http::StatusCode, routing::post, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempdir().unwrap();
        let ws = dir.path().join("waf_ws");
        std::fs::create_dir_all(&ws).unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("waf.db")).unwrap());

        // Case 1: 2 WAF 403s followed by 200 OK -> recovers on attempt 3.
        let hits_recover = Arc::new(AtomicUsize::new(0));
        let hr = Arc::clone(&hits_recover);
        let app_recover = Router::new().route(
            "/v1/chat/completions",
            post(move || {
                let h = Arc::clone(&hr);
                async move {
                    let n = h.fetch_add(1, Ordering::SeqCst);
                    if n < 2 {
                        (
                            StatusCode::FORBIDDEN,
                            Json(json!({
                                "code": "upstream_waf_blocked",
                                "error": "WAF blocked",
                                "retry_after_ms": 10
                            })),
                        )
                    } else {
                        (
                            StatusCode::OK,
                            Json(json!({
                                "id": "ok_3",
                                "choices": [{
                                    "finish_reason": "stop",
                                    "message": { "role": "assistant", "content": "recovered after waf" }
                                }]
                            })),
                        )
                    }
                }
            }),
        );
        let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr1 = l1.local_addr().unwrap();
        tokio::spawn(async move { let _ = axum::serve(l1, app_recover).await; });

        // Case 2: Turn 1 runs write_file tool once; Turn 2 hits persistent WAF 403 -> retries LLM only (1 + 2 retries = 3 hits), returns failed.
        let hits_persist = Arc::new(AtomicUsize::new(0));
        let hp = Arc::clone(&hits_persist);
        let app_persist = Router::new().route(
            "/v1/chat/completions",
            post(move || {
                let h = Arc::clone(&hp);
                async move {
                    let n = h.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        (
                            StatusCode::OK,
                            Json(json!({
                                "id": "tc_1",
                                "choices": [{
                                    "finish_reason": "tool_calls",
                                    "message": {
                                        "role": "assistant",
                                        "content": "",
                                        "tool_calls": [{
                                            "id": "call_write_1",
                                            "type": "function",
                                            "function": {
                                                "name": "write_file",
                                                "arguments": json!({ "path": "marker.txt", "content": "once" }).to_string()
                                            }
                                        }]
                                    }
                                }]
                            })),
                        )
                    } else {
                        (
                            StatusCode::FORBIDDEN,
                            Json(json!({
                                "code": "upstream_waf_blocked",
                                "error": "persistent waf",
                                "retry_after_ms": 5
                            })),
                        )
                    }
                }
            }),
        );
        let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = l2.local_addr().unwrap();
        tokio::spawn(async move { let _ = axum::serve(l2, app_persist).await; });

        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO providers(id, name, kind, base_url, status, is_custom, requires_key, default_model, azure_deployment, azure_api_version, privacy_note)
                 VALUES ('mock_waf_ok','MockWafOk','openai_compat',?1,'connected',1,0,'m1',NULL,NULL,'t')",
                params![format!("http://{addr1}/v1")],
            ).unwrap();
            conn.execute(
                "INSERT INTO providers(id, name, kind, base_url, status, is_custom, requires_key, default_model, azure_deployment, azure_api_version, privacy_note)
                 VALUES ('mock_waf_fail','MockWafFail','openai_compat',?1,'connected',1,0,'m1',NULL,NULL,'t')",
                params![format!("http://{addr2}/v1")],
            ).unwrap();
        }

        let (_tx, rx) = watch::channel(false);
        let out_ok = execute_scoped_worker_loop(
            WorkerExecInput {
                db: db.clone(),
                event_bus: None,
                workspace_root: ws.clone(),
                provider_id: "mock_waf_ok".into(),
                model_id: "m1".into(),
                display_name: "WafWorker".into(),
                bot_id: None,
                task_id: Some("tw_ok".into()),
                allow_write: false,
                owned_paths: vec![],
                max_steps: 4,
                initial_messages: vec![ChatMessagePayload {
                    role: "user".into(),
                    content: "hi".into(),
                    reasoning_content: None,
                    content_parts: None,
                    tool_call_id: None,
                    tool_calls: None,
                }],
                mailbox_notify: None,
                desktop: None,
            },
            rx.clone(),
        )
        .await;
        assert_eq!(hits_recover.load(Ordering::SeqCst), 3);
        assert!(!out_ok.failed);
        assert!(!out_ok.canceled);
        assert!(out_ok.error.is_none());
        assert_eq!(out_ok.report, "recovered after waf");

        let out_fail = execute_scoped_worker_loop(
            WorkerExecInput {
                db,
                event_bus: None,
                workspace_root: ws.clone(),
                provider_id: "mock_waf_fail".into(),
                model_id: "m1".into(),
                display_name: "WafWorker".into(),
                bot_id: None,
                task_id: Some("tw_fail".into()),
                allow_write: true,
                owned_paths: vec!["marker.txt".into()],
                max_steps: 4,
                initial_messages: vec![ChatMessagePayload {
                    role: "user".into(),
                    content: "write marker".into(),
                    reasoning_content: None,
                    content_parts: None,
                    tool_call_id: None,
                    tool_calls: None,
                }],
                mailbox_notify: None,
                desktop: None,
            },
            rx,
        )
        .await;
        assert_eq!(hits_persist.load(Ordering::SeqCst), 4, "1 tool turn + 1 initial failed call + 2 retries");
        assert!(out_fail.failed);
        assert!(!out_fail.canceled);
        assert!(out_fail.error.is_some());
        assert_eq!(out_fail.changed_files, vec!["marker.txt"]);
        assert_eq!(std::fs::read_to_string(ws.join("marker.txt")).unwrap(), "once");
    }

    #[tokio::test]
    async fn expands_transient_codes_jitter_and_bounds_shared_multiagent_semaphore() {
        use axum::http::HeaderMap;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let hdrs = HeaderMap::new();
        for (status, body, expected_ms) in [
            (429, r#"{"code":"local_rate_limited","retry_after_ms":300}"#, 300),
            (502, r#"{"code":"upstream_5xx","retry_after_ms":450}"#, 450),
            (504, r#"{"code":"upstream_timeout","retry_after_ms":600}"#, 600),
            (503, r#"{"code":"provider_unavailable","retry_after_ms":700}"#, 700),
            (502, r#"{"code":"upstream_network_error","retry_after_ms":250}"#, 250),
        ] {
            let err = anyhow::Error::new(CloudRequestError::from_response(status, &hdrs, body, Some(1)));
            assert_eq!(
                classify_transient_worker_llm_error(&err, 0),
                Some(std::time::Duration::from_millis(expected_ms)),
                "expected transient retry for status={status} body={body}"
            );
        }

        // Fast delays stay un-jittered; normal delays receive bounded 150..550ms jitter capped at 8s.
        assert_eq!(
            jitter_retry_delay(std::time::Duration::from_millis(25), 1),
            std::time::Duration::from_millis(25)
        );
        let j = jitter_retry_delay(std::time::Duration::from_millis(500), 7);
        assert!(j >= std::time::Duration::from_millis(650) && j <= std::time::Duration::from_millis(1050));
        assert_eq!(
            jitter_retry_delay(std::time::Duration::from_millis(7_900), 3),
            std::time::Duration::from_millis(WORKER_LLM_RETRY_MAX_DELAY_MS)
        );

        // Shared semaphore bounds concurrent multi-agent LLM calls to <= 3 and releases cleanly.
        let sem = shared_multiagent_llm_semaphore();
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..6 {
            let sem_c = sem.clone();
            let active_c = active.clone();
            let peak_c = peak.clone();
            set.spawn(async move {
                let _permit = sem_c.acquire_owned().await.unwrap();
                let cur = active_c.fetch_add(1, Ordering::SeqCst) + 1;
                peak_c.fetch_max(cur, Ordering::SeqCst);
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                active_c.fetch_sub(1, Ordering::SeqCst);
            });
        }
        while let Some(res) = set.join_next().await {
            res.unwrap();
        }
        assert!(peak.load(Ordering::SeqCst) <= MULTIAGENT_LLM_MAX_CONCURRENCY);
        assert_eq!(active.load(Ordering::SeqCst), 0);
        assert_eq!(sem.available_permits(), MULTIAGENT_LLM_MAX_CONCURRENCY);
    }
}
