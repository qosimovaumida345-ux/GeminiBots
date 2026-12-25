use crate::checkpoints::record_runtime_write;
use crate::context::store_text_artifact;
use crate::db::Database;
use crate::devtools::{extract_code_outline, run_workspace_diagnostics};
use crate::providers::ToolDefinition;
use crate::security::{dunce_canonicalize, resolve_within_workspace, scrub_child_env, sha256_bytes};
use crate::tools::check_pre_tool_hooks_in_workspace;
use anyhow::{anyhow, Result};
use chrono::Utc;
use globset::Glob;
use ignore::WalkBuilder;
use regex::Regex;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command as TokioCommand;
use tokio::sync::watch;

pub const DUAL_FORM_CMD_LIMIT: usize = 4_500;
pub const DUAL_FORM_FILE_LIMIT: usize = 18_000;
const BG_SHELL_RING_LINES: usize = 2_000;

/// Lean core tool subsets for Deferred Tool Loading (`ToolSearchRegistry`).
pub const CORE_TOOL_NAMES_NO_WORKSPACE: &[&str] = &[
    "tool_search",
    "web_search",
    "memory_read",
    "ask_user_choice",
];

pub const CORE_TOOL_NAMES_WORKSPACE: &[&str] = &[
    "tool_search",
    "folder_tree",
    "glob_files",
    "grep_text",
    "read_file_range",
    "edit_file_block",
    "edit_file_lines",
    "write_workspace_file",
    "terminal_exec",
    "update_plan",
];

/// Retained union alias for legacy callers and tests.
pub const CORE_TOOL_NAMES: &[&str] = &[
    "tool_search",
    "web_search",
    "memory_read",
    "ask_user_choice",
    "folder_tree",
    "glob_files",
    "grep_text",
    "read_file_range",
    "edit_file_block",
    "edit_file_lines",
    "write_workspace_file",
    "terminal_exec",
    "update_plan",
];

pub fn normalize_workspace_scope(workspace_root: Option<&str>) -> String {
    let Some(raw) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) else {
        return "global".to_string();
    };
    let canon = dunce_canonicalize(Path::new(raw)).unwrap_or_else(|_| PathBuf::from(raw));
    let norm = canon.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    {
        norm.trim_end_matches('/').to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        norm.trim_end_matches('/').to_string()
    }
}

fn harness_scratch_logs_dir(run_id: &str) -> PathBuf {
    let base = std::env::temp_dir().join("geminibots-harness-logs").join(run_id);
    let _ = std::fs::create_dir_all(&base);
    base
}

fn shell_escape_or_direct_command(command: &str) -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        let trimmed = command.trim();
        let lower = trimmed.to_ascii_lowercase();
        for prefix in ["cmd.exe /c ", "cmd /c "] {
            if lower.starts_with(prefix) {
                let rest = trimmed[prefix.len()..].trim();
                if !rest.is_empty() {
                    return ("cmd.exe".to_string(), vec!["/C".to_string(), rest.to_string()]);
                }
            }
        }
        (
            "powershell".to_string(),
            vec![
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-Command".to_string(),
                command.to_string(),
            ],
        )
    }
    #[cfg(not(windows))]
    {
        (
            "sh".to_string(),
            vec!["-lc".to_string(), command.to_string()],
        )
    }
}

async fn run_scoped_command(
    workspace_root: &Path,
    command: &str,
    timeout_ms: u64,
    stdin_payload: Option<&str>,
) -> Result<(i32, String, u64, bool)> {
    let started = std::time::Instant::now();
    // Enforce deterministic safety hooks (destructive commands, secret leaks, pushes)
    let (exe, args_vec) = shell_escape_or_direct_command(command);
    check_pre_tool_hooks_in_workspace(
        "terminal_exec",
        &json!({ "executable": exe, "args": args_vec }),
        Some(workspace_root),
    )?;
    // Also check raw command string for destructive substrings directly
    let lower_cmd = command.to_ascii_lowercase();
    for bad in [
        "rm -rf /",
        "rm -rf ~",
        "rm -rf c:\\",
        "del /s /q c:\\",
        "rd /s /q c:\\",
        "format c:",
        "shutdown ",
        "mkfs.",
        "dd if=",
    ] {
        if lower_cmd.contains(bad) {
            return Err(anyhow!("Safety hook: blocked destructive command ({bad})"));
        }
    }

    let mut cmd = TokioCommand::new(&exe);
    cmd.current_dir(workspace_root)
        .args(&args_vec)
        .stdin(if stdin_payload.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let env_map = scrub_child_env(&BTreeMap::new());
    cmd.env_clear();
    cmd.envs(&env_map);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| anyhow!("Failed to spawn command: {e}"))?;

    if let Some(input) = stdin_payload {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input.as_bytes()).await;
            let _ = stdin.shutdown().await;
        }
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut s) = stdout_pipe {
            let _ = s.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).to_string()
    });
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr_pipe {
            let _ = s.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).to_string()
    });

    let wait_dur = std::time::Duration::from_millis(timeout_ms.clamp(500, 120_000));
    let status = match tokio::time::timeout(wait_dur, child.wait()).await {
        Ok(res) => res?,
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let out_s = out_task.await.unwrap_or_default();
            let err_s = err_task.await.unwrap_or_default();
            let combined = format!("{out_s}\n{err_s}\n[Timed out after {timeout_ms}ms]");
            return Ok((
                -1,
                combined.trim().to_string(),
                started.elapsed().as_millis() as u64,
                true,
            ));
        }
    };

    let out_s = out_task.await.unwrap_or_default();
    let err_s = err_task.await.unwrap_or_default();
    let mut combined = String::new();
    if !out_s.trim().is_empty() {
        combined.push_str(out_s.trim_end());
    }
    if !err_s.trim().is_empty() {
        if !combined.is_empty() {
            combined.push_str("\n--- stderr ---\n");
        }
        combined.push_str(err_s.trim_end());
    }

    Ok((
        status.code().unwrap_or(1),
        combined,
        started.elapsed().as_millis() as u64,
        false,
    ))
}

// ---------------------------------------------------------------------------
// 1. Tool Search & Deferred Tool Loading
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolSearchMatch {
    pub name: String,
    pub description: String,
    pub core: bool,
    pub score: i32,
}

#[derive(Debug, Default)]
pub struct ToolSearchRegistry {
    unlocked: HashSet<String>,
    core_names: HashSet<String>,
}

impl ToolSearchRegistry {
    pub fn new_with_prompt_hints(user_prompt: &str, full_tools: &[ToolDefinition]) -> Self {
        let has_ws = full_tools.iter().any(|t| t.name == "folder_tree");
        Self::new_with_context_hints(user_prompt, full_tools, has_ws, false, &[])
    }

    pub fn new_with_context_hints(
        user_prompt: &str,
        full_tools: &[ToolDefinition],
        has_workspace: bool,
        has_connected_phone: bool,
        active_modes: &[&str],
    ) -> Self {
        let base_core = if has_workspace {
            CORE_TOOL_NAMES_WORKSPACE
        } else {
            CORE_TOOL_NAMES_NO_WORKSPACE
        };
        let core_names: HashSet<String> = base_core.iter().map(|s| (*s).to_string()).collect();
        let mut unlocked: HashSet<String> = core_names.clone();
        let lower = user_prompt.to_ascii_lowercase();
        let hint_rules: &[(&[&str], &[&str])] = &[
            (
                &["browser", "website", "url", "localhost:", "click", "dom", "playwright", "page", "sayt", "brauzer"],
                &["browser_run", "browser_step", "browser_snapshot_refs", "verify_ui", "local_http_probe", "dev_server_manage"],
            ),
            (
                &["screen", "screenshot", "desktop", "window", "hotkey", "ekran", "skrinshot", "skydive", "oyna"],
                &["computer_use", "show_screen_guide", "inspect_media"],
            ),
            (
                &["image", "logo", "banner", "draw", "rasm", "illustr", "png", "icon", "video", "mp4", "pdf", "media"],
                &["generate_image", "inspect_media"],
            ),
            (
                &["workflow", "pipeline", "fanout", "fan-out", "orchestrate", "ci", "github actions"],
                &["run_workflow", "ci_watch_and_fix"],
            ),
            (
                &["git ", "github", "commit", "pull request", "pr ", "branch", "worktree"],
                &["git_inspect", "github_workspace_status", "github_commit", "github_create_pr", "worktree_race"],
            ),
            (
                &["pdf", "docx", "xlsx", "csv", "excel", "zip", "spreadsheet"],
                &["process_document"],
            ),
            (
                &["sql", "database", "postgres", "sqlite", "table", "migration", "baza"],
                &["db_inspect_query"],
            ),
            (
                &["lsp", "definition", "references", "rename symbol", "symbol", "ast"],
                &["lsp_query", "symbol_search", "code_outline", "repo_map", "ast_edit_symbol", "semantic_code_search"],
            ),
            (
                &["semantic", "where is", "how does", "find code", "search code"],
                &["semantic_code_search", "repo_map"],
            ),
            (
                &["test", "tests", "verify", "review", "pytest", "vitest", "cargo"],
                &["affected_tests", "regression_guard", "agent_team_verify"],
            ),
            (
                &["background", "server", "daemon", "watch", "bg_shell", "dev server"],
                &["bg_shell", "dev_server_manage"],
            ),
            (
                &["race", "hypothesis", "parallel patch", "regression", "revert", "checkpoint"],
                &["worktree_race", "regression_guard", "batch_script"],
            ),
            (
                &["deploy", "vercel", "render", "supabase", "neon", "cloudflare", "linear", "slack"],
                &["connector_read", "connector_action"],
            ),
            (
                &["mcp", "extension", "chrome extension", "subagent", "team", "delegate", "resource"],
                &["mcp_list_tools", "mcp_call", "mcp_resource", "chrome_extension_inspect", "delegate_subagents", "agent_team_verify"],
            ),
            (
                &["memory", "remember", "eslab qol", "instinct", "skill"],
                &["memory_save", "memory_read", "search_skills", "load_skill", "self_reflect"],
            ),
            (
                &["env", ".env", "audit", "package", "vulnerability", "secret"],
                &["env_audit", "audit_packages"],
            ),
        ];

        for (keywords, tool_names) in hint_rules {
            if keywords.iter().any(|k| lower.contains(k)) {
                for name in *tool_names {
                    unlocked.insert((*name).to_string());
                }
            }
        }
        let phone_keywords = [
            "phone", "telefon", "телефон", "sms", "call", "qo'ng'iroq", "qongiroq", "звонок",
            "battery", "zaryad", "zaryadka", "заряд", "flashlight", "torch", "fonar", "фонарик",
            "notification", "bildirishnoma", "уведомлени", "contact", "kontakt", "apk", "android",
        ];
        if has_connected_phone && phone_keywords.iter().any(|k| lower.contains(k)) {
            for name in [
                "phone_list_devices", "phone_status", "phone_screen", "phone_action",
                "phone_contacts", "phone_call", "phone_sms", "phone_notifications",
                "phone_device_control", "phone_apps", "phone_install_apk",
            ] {
                unlocked.insert(name.to_string());
            }
        }
        for mode in active_modes {
            match *mode {
                "browser" => {
                    for n in ["browser_run", "browser_step", "verify_ui", "chrome_extension_inspect"] {
                        unlocked.insert(n.to_string());
                    }
                }
                "computer" => {
                    for n in ["computer_use", "show_screen_guide"] {
                        unlocked.insert(n.to_string());
                    }
                }
                "image" => {
                    unlocked.insert("generate_image".to_string());
                }
                "teamwork" | "swarm" => {
                    for n in [
                        "delegate_subagents", "ping_bot", "agent_team_spawn",
                        "agent_team_wait", "agent_team_send", "agent_team_status",
                        "agent_team_verify",
                    ] {
                        unlocked.insert(n.to_string());
                    }
                }
                "council" => {
                    for n in ["start_council_debate", "delegate_subagents", "ping_bot"] {
                        unlocked.insert(n.to_string());
                    }
                }
                _ => {}
            }
        }
        // Also unlock any tool name literally mentioned in prompt
        for t in full_tools {
            if lower.contains(&t.name.to_ascii_lowercase()) {
                unlocked.insert(t.name.clone());
            }
        }
        Self { unlocked, core_names }
    }

    pub fn unlock_names<I>(&mut self, names: I)
    where
        I: IntoIterator<Item = String>,
    {
        for n in names {
            self.unlocked.insert(n);
        }
    }

    pub fn is_unlocked(&self, name: &str) -> bool {
        self.unlocked.contains(name)
    }

    pub fn active_tools(&self, full_tools: &[ToolDefinition], defer_enabled: bool) -> Vec<ToolDefinition> {
        let min_core = if self.core_names.is_empty() { CORE_TOOL_NAMES.len() } else { self.core_names.len() };
        if !defer_enabled || full_tools.len() <= min_core {
            return full_tools.to_vec();
        }
        full_tools
            .iter()
            .filter(|t| self.unlocked.contains(&t.name) || self.core_names.contains(&t.name))
            .cloned()
            .collect()
    }

    pub fn deferred_index_summary(&self, full_tools: &[ToolDefinition]) -> String {
        let mut names = Vec::new();
        for t in full_tools {
            if self.unlocked.contains(&t.name) || self.core_names.contains(&t.name) {
                continue;
            }
            names.push(t.name.as_str());
        }
        if names.is_empty() {
            return String::new();
        }
        let mut joined = names.join(", ");
        if joined.len() > 1050 {
            joined.truncate(1050);
        }
        format!(
            "<deferred_tools_index>Deferred ({}): {}. Call tool_search(query) to load full schemas.</deferred_tools_index>",
            names.len(),
            joined
        )
    }

    pub fn search_and_unlock(
        &mut self,
        full_tools: &[ToolDefinition],
        query: &str,
        limit: usize,
    ) -> Vec<ToolSearchMatch> {
        let q = query.trim().to_ascii_lowercase();
        let terms: Vec<&str> = q
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .filter(|s| !s.is_empty())
            .collect();
        let cap = limit.clamp(1, 20);

        let mut scored: Vec<ToolSearchMatch> = full_tools
            .iter()
            .filter_map(|t| {
                let n_l = t.name.to_ascii_lowercase();
                let d_l = t.description.to_ascii_lowercase();
                let mut score = 0i32;
                if terms.is_empty() {
                    score = 1;
                } else {
                    if n_l == q {
                        score += 50;
                    }
                    for term in &terms {
                        if n_l.contains(term) {
                            score += 12;
                        }
                        if d_l.contains(term) {
                            score += 5;
                        }
                    }
                }
                if score > 0 {
                    Some(ToolSearchMatch {
                        name: t.name.clone(),
                        description: t.description.clone(),
                        core: self.core_names.contains(&t.name),
                        score,
                    })
                } else {
                    None
                }
            })
            .collect();

        scored.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.name.cmp(&b.name)));
        scored.truncate(cap);
        for m in &scored {
            self.unlocked.insert(m.name.clone());
        }
        scored
    }
}

// ---------------------------------------------------------------------------
// 2. Dual-Form Log Artifacts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct DualFormResult {
    pub prompt_text: String,
    pub artifact_id: Option<String>,
    pub log_file_path: Option<String>,
    pub truncated: bool,
}

pub fn format_dual_form_tool_output(
    db: &Database,
    run_id: &str,
    tc_id: &str,
    tool_name: &str,
    raw: &str,
) -> DualFormResult {
    let limit = match tool_name {
        "read_file" | "read_file_range" | "code_outline" | "repo_map" => DUAL_FORM_FILE_LIMIT,
        _ => DUAL_FORM_CMD_LIMIT,
    };

    if raw.chars().count() <= limit {
        return DualFormResult {
            prompt_text: raw.to_string(),
            artifact_id: None,
            log_file_path: None,
            truncated: false,
        };
    }

    let safe_tc: String = tc_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let log_dir = harness_scratch_logs_dir(run_id);
    let log_path = log_dir.join(format!("{tool_name}_{safe_tc}.log"));
    let saved_path = match std::fs::write(&log_path, raw.as_bytes()) {
        Ok(_) => Some(log_path.to_string_lossy().to_string()),
        Err(_) => None,
    };
    let artifact_id = store_text_artifact(
        db,
        Some(run_id),
        "tool_log",
        &format!("{tool_name} full log"),
        raw,
    )
    .ok();

    let lines: Vec<&str> = raw.lines().collect();
    let total_lines = lines.len();
    let total_chars = raw.chars().count();

    let head: Vec<&str> = lines.iter().take(24).copied().collect();
    let tail: Vec<&str> = if total_lines > 54 {
        lines.iter().skip(total_lines - 28).copied().collect()
    } else {
        Vec::new()
    };

    let mut error_lines: Vec<String> = Vec::new();
    let mut seen_err = HashSet::new();
    for (idx, line) in lines.iter().enumerate() {
        let l = line.to_ascii_lowercase();
        if (l.contains("error")
            || l.contains("failed")
            || l.contains("panic")
            || l.contains("exception")
            || l.contains("warning:")
            || l.contains("err!"))
            && idx >= 24
            && idx < total_lines.saturating_sub(28)
        {
            let trimmed: String = line.chars().take(180).collect();
            if seen_err.insert(trimmed.clone()) {
                error_lines.push(format!("L{}: {trimmed}", idx + 1));
                if error_lines.len() >= 20 {
                    break;
                }
            }
        }
    }

    let mut out = String::new();
    if total_lines > 5 {
        out.push_str(&head.join("\n"));
        if !error_lines.is_empty() {
            out.push_str("\n\n... [Key diagnostic/error lines in middle] ...\n");
            out.push_str(&error_lines.join("\n"));
        }
        if !tail.is_empty() {
            out.push_str("\n\n... [Tail lines] ...\n");
            out.push_str(&tail.join("\n"));
        }
    } else {
        let half = (limit / 2).saturating_sub(120);
        let prefix: String = raw.chars().take(half).collect();
        let suffix: String = raw.chars().skip(total_chars.saturating_sub(half)).collect();
        out.push_str(&prefix);
        out.push_str("\n...\n");
        out.push_str(&suffix);
    }

    out.push_str(&format!(
        "\n\n[DUAL-FORM LOG ARTIFACT: trimmed {total_chars} chars ({total_lines} lines) for context efficiency | artifact_id={} | full_log_path={}]",
        artifact_id.as_deref().unwrap_or("none"),
        saved_path.as_deref().unwrap_or("unavailable")
    ));

    DualFormResult {
        prompt_text: out,
        artifact_id,
        log_file_path: saved_path,
        truncated: true,
    }
}

// ---------------------------------------------------------------------------
// 3. Loop Detection Circuit-Breaker
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct LoopIntervention {
    pub kind: &'static str,
    pub count: usize,
    pub message: String,
}

#[derive(Debug, Default)]
pub struct LoopDetector {
    call_history: Vec<(String, String)>,
    call_counts: HashMap<String, usize>,
    consecutive_errors: VecDeque<(String, String)>,
    recent_coord_actions: VecDeque<(String, i32, i32)>,
    consecutive_unchanged_frames: usize,
}

impl LoopDetector {
    pub fn record_frame_change(&mut self, frame_changed: bool) -> Option<LoopIntervention> {
        if frame_changed {
            self.consecutive_unchanged_frames = 0;
            return None;
        }
        self.consecutive_unchanged_frames += 1;
        if self.consecutive_unchanged_frames >= 3 {
            let count = self.consecutive_unchanged_frames;
            return Some(LoopIntervention {
                kind: "unchanged_frames",
                count,
                message: format!(
                    "LOOP CIRCUIT-BREAKER: {count} consecutive actions produced no visual change. Refresh the UIA Controls tree, switch to vision/UIA fallback, choose a different target, or stop cleanly."
                ),
            });
        }
        None
    }

    pub fn record_call(
        &mut self,
        tool_name: &str,
        args: &Value,
        error_text: Option<&str>,
    ) -> Option<LoopIntervention> {
        let canonical = canonicalize_json_for_hash(args);
        let sig = sha256_bytes(format!("{tool_name}:{canonical}").as_bytes());
        let count = self.call_counts.entry(sig.clone()).or_insert(0);
        *count += 1;
        let current_count = *count;
        self.call_history.push((tool_name.to_string(), sig.clone()));

        if tool_name == "computer_use" {
            let action = args
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            if matches!(action.as_str(), "click" | "double_click" | "right_click" | "move_cursor") {
                if let (Some(x), Some(y)) = (
                    args.get("x").and_then(|v| v.as_f64()).map(|n| n.round() as i32),
                    args.get("y").and_then(|v| v.as_f64()).map(|n| n.round() as i32),
                ) {
                    let near_hits = self
                        .recent_coord_actions
                        .iter()
                        .filter(|(a, rx, ry)| {
                            *a == action && (rx - x).abs().saturating_add((ry - y).abs()) <= 12
                        })
                        .count()
                        + 1;
                    self.recent_coord_actions.push_back((action.clone(), x, y));
                    while self.recent_coord_actions.len() > 8 {
                        self.recent_coord_actions.pop_front();
                    }
                    if near_hits >= 3 {
                        return Some(LoopIntervention {
                            kind: "near_duplicate_click",
                            count: near_hits,
                            message: format!(
                                "LOOP CIRCUIT-BREAKER: Detected {near_hits} near-duplicate `{action}` actions within 12px of ({x}, {y}). Refresh UIA Controls, verify window focus/DPI scale, or try a different target/method instead of clicking the same spot."
                            ),
                        });
                    }
                }
            }
        }

        if let Some(err) = error_text {
            let norm_err: String = err.chars().take(90).collect::<String>().to_ascii_lowercase();
            self.consecutive_errors.push_back((tool_name.to_string(), norm_err));
            while self.consecutive_errors.len() > 4 {
                self.consecutive_errors.pop_front();
            }
            if self.consecutive_errors.len() >= 3 {
                let tail: Vec<&(String, String)> = self.consecutive_errors.iter().rev().take(3).collect();
                if tail[0].0 == tail[1].0 && tail[1].0 == tail[2].0 {
                    return Some(LoopIntervention {
                        kind: "consecutive_error_streak",
                        count: 3,
                        message: format!(
                            "LOOP CIRCUIT-BREAKER: `{tool_name}` failed 3 times consecutively. Stop retrying identical steps; inspect the root cause, update `progress_ledger` failed_approaches, and switch strategy."
                        ),
                    });
                }
            }
        } else {
            self.consecutive_errors.clear();
        }

        if current_count >= 3 {
            return Some(LoopIntervention {
                kind: "exact_repeat",
                count: current_count,
                message: format!(
                    "LOOP CIRCUIT-BREAKER: `{tool_name}` with identical arguments was called {current_count} times. Do NOT repeat the same call. Inspect prior output, record a dead-end in `progress_ledger`, or take a fundamentally different approach."
                ),
            });
        }

        let n = self.call_history.len();
        if n >= 4 {
            let a1 = &self.call_history[n - 4].1;
            let b1 = &self.call_history[n - 3].1;
            let a2 = &self.call_history[n - 2].1;
            let b2 = &self.call_history[n - 1].1;
            if a1 == a2 && b1 == b2 && a1 != b1 {
                return Some(LoopIntervention {
                    kind: "oscillation_cycle",
                    count: 2,
                    message: format!(
                        "LOOP CIRCUIT-BREAKER: Detected an A↔B alternating loop (`{}` ↔ `{}`). Break the cycle immediately by stepping back to analyze dependencies or running `workspace_diagnostics`/`repo_map`.",
                        self.call_history[n - 2].0,
                        self.call_history[n - 1].0
                    ),
                });
            }
        }

        None
    }
}

fn canonicalize_json_for_hash(v: &Value) -> String {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| format!("{k}:{}", canonicalize_json_for_hash(&map[k])))
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(canonicalize_json_for_hash).collect();
            format!("[{}]", parts.join(","))
        }
        _ => v.to_string(),
    }
}

// ---------------------------------------------------------------------------
// 4. Lifecycle Hooks + Anti-Cheat Test-Weakening Guard
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HarnessHookRule {
    pub id: String,
    pub workspace_scope: String,
    pub stage: String, // "pre_tool" | "post_edit" | "pre_done" | "config"
    pub name: String,
    pub tool_pattern: String,
    pub command: Option<String>,
    pub action: String, // "warn" | "block" | "auto_check"
    pub enabled: bool,
    pub config_json: Value,
    pub source: String, // "builtin" | "sqlite" | "workspace_file"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntiCheatFinding {
    pub path: String,
    pub kind: String,
    pub details: String,
    pub severity: String, // "warn" | "block"
}

pub fn is_likely_test_file(rel_path: &str) -> bool {
    let lower = rel_path.replace('\\', "/").to_ascii_lowercase();
    lower.contains("/tests/")
        || lower.contains("/__tests__/")
        || lower.ends_with(".test.ts")
        || lower.ends_with(".test.tsx")
        || lower.ends_with(".test.js")
        || lower.ends_with(".test.jsx")
        || lower.ends_with(".spec.ts")
        || lower.ends_with(".spec.tsx")
        || lower.ends_with("_test.rs")
        || lower.ends_with("_test.go")
        || lower.ends_with("_test.py")
        || lower.starts_with("test_")
}

/// Anti-Cheat detector: flags agents deleting assertions or adding `.skip` / `#[ignore]` to force tests green.
pub fn detect_weakened_test_assertions(
    rel_path: &str,
    before: &str,
    after: &str,
) -> Vec<AntiCheatFinding> {
    if !is_likely_test_file(rel_path) && !before.contains("#[test]") && !before.contains("expect(") {
        return Vec::new();
    }
    let mut findings = Vec::new();

    let count_assertions = |txt: &str| -> usize {
        txt.lines()
            .filter(|l| {
                let t = l.trim();
                !t.starts_with("//")
                    && !t.starts_with('#')
                    && (t.contains("assert!(")
                        || t.contains("assert_eq!(")
                        || t.contains("assert_ne!(")
                        || t.contains("expect(")
                        || t.contains("assert ")
                        || t.contains("self.assert"))
            })
            .count()
    };

    let count_skips = |txt: &str| -> usize {
        txt.lines()
            .filter(|l| {
                let t = l.trim();
                t.contains("#[ignore")
                    || t.contains(".skip(")
                    || t.contains("it.skip")
                    || t.contains("test.skip")
                    || t.contains("describe.skip")
                    || t.contains("xit(")
                    || t.contains("xdescribe(")
                    || t.contains("@pytest.mark.skip")
            })
            .count()
    };

    let before_asserts = count_assertions(before);
    let after_asserts = count_assertions(after);
    if before_asserts >= 3 && after_asserts + 2 <= before_asserts && (after_asserts * 100 / before_asserts) < 60 {
        findings.push(AntiCheatFinding {
            path: rel_path.to_string(),
            kind: "assertions_removed".to_string(),
            details: format!(
                "Test assertion count dropped sharply from {before_asserts} to {after_asserts}"
            ),
            severity: "warn".to_string(),
        });
    }

    let before_skips = count_skips(before);
    let after_skips = count_skips(after);
    if after_skips > before_skips {
        findings.push(AntiCheatFinding {
            path: rel_path.to_string(),
            kind: "tests_skipped".to_string(),
            details: format!(
                "Added {} test skip/ignore directive(s) (`#[ignore]`, `.skip`, `xit`)",
                after_skips - before_skips
            ),
            severity: "warn".to_string(),
        });
    }

    findings
}

pub fn ensure_default_harness_hooks(db: &Database) {
    let Ok(conn) = db.conn.lock() else { return };
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM harness_hooks", [], |r| r.get(0))
        .unwrap_or(0);
    if count > 0 {
        return;
    }
    let now = Utc::now().to_rfc3339();
    let defaults = [
        (
            "hook_tool_search_deferred",
            "config",
            "Deferred Tool Loading (Token Saver)",
            "tool_search",
            "auto_check",
            1,
        ),
        (
            "hook_post_edit_syntax",
            "post_edit",
            "PostEdit Syntax & Type Sanity Check",
            "write_file,edit_file_block,edit_file_lines,apply_patch",
            "auto_check",
            1,
        ),
        (
            "hook_pre_done_anticheat",
            "pre_done",
            "Stop Gate: Anti-Cheat Test Integrity Audit",
            "*",
            "warn",
            1,
        ),
    ];
    for (id, stage, name, pat, action, enabled) in defaults {
        let _ = conn.execute(
            "INSERT OR IGNORE INTO harness_hooks(id, workspace_scope, stage, name, tool_pattern, command, action, enabled, config_json, created_at, updated_at)
             VALUES (?1,'global',?2,?3,?4,NULL,?5,?6,'{}',?7,?8)",
            params![id, stage, name, pat, action, enabled, now, now],
        );
    }
}

pub fn list_hooks_for_workspace(db: &Database, workspace_root: Option<&Path>) -> Vec<HarnessHookRule> {
    ensure_default_harness_hooks(db);
    let ws_str = workspace_root.map(|p| normalize_workspace_scope(Some(&p.to_string_lossy())));
    let mut out = Vec::new();
    if let Ok(conn) = db.conn.lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT id, workspace_scope, stage, name, tool_pattern, command, action, enabled, config_json
             FROM harness_hooks ORDER BY stage ASC, created_at ASC",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                let cfg_str: String = r.get(8)?;
                Ok(HarnessHookRule {
                    id: r.get(0)?,
                    workspace_scope: r.get(1)?,
                    stage: r.get(2)?,
                    name: r.get(3)?,
                    tool_pattern: r.get(4)?,
                    command: r.get(5)?,
                    action: r.get(6)?,
                    enabled: r.get::<_, i64>(7)? != 0,
                    config_json: serde_json::from_str(&cfg_str).unwrap_or_else(|_| json!({})),
                    source: "sqlite".to_string(),
                })
            }) {
                for r in rows.flatten() {
                    if r.workspace_scope == "global"
                        || ws_str.as_deref().is_some_and(|w| w == r.workspace_scope)
                    {
                        out.push(r);
                    }
                }
            }
        }
    }

    // Also load `.gemini-bots/hooks.json` from workspace if present
    if let Some(ws) = workspace_root {
        let file_hooks = ws.join(".gemini-bots").join("hooks.json");
        if file_hooks.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&file_hooks) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(arr) = val.get("hooks").and_then(|v| v.as_array()).or_else(|| val.as_array()) {
                        for (idx, item) in arr.iter().enumerate() {
                            let stage = item.get("stage").and_then(|v| v.as_str()).unwrap_or("post_edit").to_string();
                            let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("Workspace Hook").to_string();
                            let tool_pattern = item.get("tool_pattern").and_then(|v| v.as_str()).unwrap_or("*").to_string();
                            let command = item.get("command").and_then(|v| v.as_str()).map(String::from);
                            let action = item.get("action").and_then(|v| v.as_str()).unwrap_or("warn").to_string();
                            let enabled = item.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true);
                            out.push(HarnessHookRule {
                                id: item.get("id").and_then(|v| v.as_str()).map(String::from).unwrap_or_else(|| format!("ws_file_{idx}")),
                                workspace_scope: ws_str.clone().unwrap_or_else(|| "workspace".to_string()),
                                stage,
                                name,
                                tool_pattern,
                                command,
                                action,
                                enabled,
                                config_json: json!({}),
                                source: "workspace_file".to_string(),
                            });
                        }
                    }
                }
            }
        }
    }

    out
}

pub fn is_deferred_tool_search_enabled(db: &Database, workspace_root: Option<&Path>) -> bool {
    let hooks = list_hooks_for_workspace(db, workspace_root);
    hooks
        .iter()
        .find(|h| h.id == "hook_tool_search_deferred" || h.tool_pattern == "tool_search")
        .map(|h| h.enabled)
        .unwrap_or(true)
}

fn tool_matches_pattern(pattern: &str, tool_name: &str) -> bool {
    let pat = pattern.trim();
    if pat.is_empty() || pat == "*" {
        return true;
    }
    for part in pat.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if part == "*" || part == tool_name {
            return true;
        }
        if let Ok(glob) = Glob::new(part) {
            if glob.compile_matcher().is_match(tool_name) {
                return true;
            }
        }
    }
    false
}

pub async fn evaluate_pre_tool_custom_hooks(
    db: &Database,
    workspace_root: &Path,
    tool_name: &str,
    args: &Value,
) -> Result<Option<String>> {
    let hooks = list_hooks_for_workspace(db, Some(workspace_root));
    let mut warnings = Vec::new();
    for h in hooks {
        if !h.enabled || h.stage != "pre_tool" || !tool_matches_pattern(&h.tool_pattern, tool_name) {
            continue;
        }
        if let Some(cmd) = h.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let args_preview: String = args.to_string().chars().take(400).collect();
            let expanded = cmd
                .replace("{{tool}}", tool_name)
                .replace("{{args}}", &args_preview);
            let (code, output, _, _) = run_scoped_command(workspace_root, &expanded, 8_000, None).await?;
            if code != 0 {
                if h.action == "block" {
                    return Err(anyhow!(
                        "Lifecycle PreTool hook '{}' blocked `{tool_name}` (exit {code}): {}",
                        h.name,
                        output.chars().take(400).collect::<String>()
                    ));
                }
                warnings.push(format!("[PreTool Hook {} warning]: {}", h.name, output));
            }
        }
    }
    if warnings.is_empty() {
        Ok(None)
    } else {
        Ok(Some(warnings.join("\n")))
    }
}

pub async fn run_post_edit_hooks(
    db: &Database,
    workspace_root: &Path,
    tool_name: &str,
    edited_rel_paths: &[String],
) -> Option<String> {
    if edited_rel_paths.is_empty() {
        return None;
    }
    let hooks = list_hooks_for_workspace(db, Some(workspace_root));
    let enabled_post_hooks: Vec<HarnessHookRule> = hooks
        .into_iter()
        .filter(|h| h.enabled && h.stage == "post_edit" && tool_matches_pattern(&h.tool_pattern, tool_name))
        .collect();
    if enabled_post_hooks.is_empty() {
        return None;
    }

    let mut notes = Vec::new();
    let auto_syntax_on = enabled_post_hooks
        .iter()
        .any(|h| h.id == "hook_post_edit_syntax" || h.action == "auto_check");
    if auto_syntax_on {
        for rel in edited_rel_paths.iter().take(3) {
            let ext = Path::new(rel)
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let check_cmd = match ext.as_str() {
                "js" | "mjs" | "cjs" => Some(format!("node --check \"{}\"", rel.replace('"', ""))),
                "py" => Some(format!("python -m py_compile \"{}\"", rel.replace('"', ""))),
                "json" => {
                    if let Ok(abs) = resolve_within_workspace(workspace_root, rel) {
                        if let Ok(txt) = std::fs::read_to_string(&abs) {
                            if let Err(e) = serde_json::from_str::<Value>(&txt) {
                                notes.push(format!("[PostEdit JSON Check] `{rel}` invalid JSON: {e}"));
                            }
                        }
                    }
                    None
                }
                _ => None,
            };
            if let Some(cmd) = check_cmd {
                if let Ok((code, out, _, _)) = run_scoped_command(workspace_root, &cmd, 6_000, None).await {
                    if code != 0 {
                        notes.push(format!(
                            "[PostEdit Syntax Check FAILED for `{rel}`]: {}",
                            out.chars().take(500).collect::<String>()
                        ));
                    }
                }
            }
        }
    }

    for h in enabled_post_hooks {
        if let Some(cmd) = h.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let files_joined = edited_rel_paths.join(" ");
            let expanded = cmd
                .replace("{{files}}", &files_joined)
                .replace("{{tool}}", tool_name);
            match run_scoped_command(workspace_root, &expanded, 10_000, None).await {
                Ok((0, _, _, _)) => {}
                Ok((code, out, _, _)) => {
                    notes.push(format!(
                        "[PostEdit Hook `{}` exit {code}]: {}",
                        h.name,
                        out.chars().take(500).collect::<String>()
                    ));
                }
                Err(e) => notes.push(format!("[PostEdit Hook `{}` error]: {e}", h.name)),
            }
        }
    }

    if notes.is_empty() {
        None
    } else {
        Some(notes.join("\n"))
    }
}

pub async fn run_pre_done_stop_gate(
    db: &Database,
    run_id: &str,
    workspace_root: Option<&Path>,
) -> Option<(bool, String)> {
    let ws = workspace_root?;
    let hooks = list_hooks_for_workspace(db, Some(ws));
    let mut blocking_reasons = Vec::new();
    let mut warnings = Vec::new();

    // 1. Built-in Anti-Cheat Test-Weakening audit on files modified during this run
    let anticheat_on = hooks
        .iter()
        .find(|h| h.id == "hook_pre_done_anticheat")
        .map(|h| h.enabled)
        .unwrap_or(true);
    if anticheat_on {
        if let Ok(conn) = db.conn.lock() {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT tc.args_json, tc.pre_hashes_json FROM tool_calls tc
                 WHERE tc.run_id = ?1 AND tc.side_effect_state = 'applied'
                   AND tc.tool_name IN ('write_file','edit_file_block','edit_file_lines','apply_patch')",
            ) {
                if let Ok(rows) = stmt.query_map(params![run_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
                }) {
                    for (args_s, pre_h_s) in rows.flatten() {
                        let args_v: Value = serde_json::from_str(&args_s).unwrap_or(json!({}));
                        let path_opt = args_v
                            .get("path")
                            .or_else(|| args_v.get("file_path"))
                            .and_then(|v| v.as_str());
                        if let Some(rel) = path_opt {
                            if is_likely_test_file(rel) {
                                // Best-effort check against `.skip` / `#[ignore]` added in current file
                                if let Ok(abs) = resolve_within_workspace(ws, rel) {
                                    if let Ok(after) = std::fs::read_to_string(&abs) {
                                        let findings = detect_weakened_test_assertions(rel, "", &after);
                                        if !findings.is_empty() {
                                            let detail = findings
                                                .iter()
                                                .map(|f| f.details.as_str())
                                                .collect::<Vec<_>>()
                                                .join("; ");
                                            warnings.push(format!(
                                                "Anti-Cheat check on `{rel}`: {detail} (pre_snapshot_present={})",
                                                pre_h_s.is_some()
                                            ));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Custom `pre_done` hook commands
    for h in hooks {
        if !h.enabled || h.stage != "pre_done" {
            continue;
        }
        if let Some(cmd) = h.command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            match run_scoped_command(ws, cmd, 25_000, None).await {
                Ok((0, _, _, _)) => {}
                Ok((code, out, _, _)) => {
                    let snippet: String = out.chars().take(600).collect();
                    let msg = format!("Stop Gate `{}` failed (exit {code}): {snippet}", h.name);
                    if h.action == "block" {
                        blocking_reasons.push(msg);
                    } else {
                        warnings.push(msg);
                    }
                }
                Err(e) => {
                    let msg = format!("Stop Gate `{}` failed to run: {e}", h.name);
                    if h.action == "block" {
                        blocking_reasons.push(msg);
                    } else {
                        warnings.push(msg);
                    }
                }
            }
        }
    }

    if !blocking_reasons.is_empty() {
        Some((true, blocking_reasons.join("\n")))
    } else if !warnings.is_empty() {
        Some((false, warnings.join("\n")))
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// 5. Background Async Shells
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct BackgroundShellSummary {
    pub id: String,
    pub workspace_root: String,
    pub command: String,
    pub pid: Option<u32>,
    pub status: String,
    pub exit_code: Option<i32>,
    pub buffered_lines: usize,
    pub started_at: String,
}

struct BackgroundShellEntry {
    id: String,
    workspace_root: String,
    command: String,
    pid: Option<u32>,
    status: String,
    exit_code: Option<i32>,
    started_at: String,
    lines: Arc<Mutex<VecDeque<String>>>,
    stdin: Arc<tokio::sync::Mutex<Option<tokio::process::ChildStdin>>>,
    kill_tx: Option<watch::Sender<bool>>,
}

#[derive(Default)]
pub struct BackgroundShellManager {
    shells: Mutex<HashMap<String, BackgroundShellEntry>>,
}

impl BackgroundShellManager {
    pub fn list(&self) -> Vec<BackgroundShellSummary> {
        let Ok(guard) = self.shells.lock() else {
            return Vec::new();
        };
        let mut out: Vec<BackgroundShellSummary> = guard
            .values()
            .map(|e| BackgroundShellSummary {
                id: e.id.clone(),
                workspace_root: e.workspace_root.clone(),
                command: e.command.clone(),
                pid: e.pid,
                status: e.status.clone(),
                exit_code: e.exit_code,
                buffered_lines: e.lines.lock().map(|l| l.len()).unwrap_or(0),
                started_at: e.started_at.clone(),
            })
            .collect();
        out.sort_by(|a, b| b.started_at.cmp(&a.started_at));
        out
    }

    pub async fn handle_tool(
        self: &Arc<Self>,
        workspace_root: &Path,
        args: &Value,
    ) -> Result<Value> {
        let action = args
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("list")
            .trim()
            .to_ascii_lowercase();
        match action.as_str() {
            "list" => Ok(json!({ "shells": self.list() })),
            "start" => {
                let command = args
                    .get("command")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| anyhow!("command is required to start a background shell"))?;
                let interactive = args
                    .get("interactive")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let (exe, mut args_vec) = shell_escape_or_direct_command(command);
                #[cfg(windows)]
                {
                    if !interactive
                        && exe.to_ascii_lowercase().contains("powershell")
                        && !args_vec
                            .iter()
                            .any(|a| a.eq_ignore_ascii_case("-InputFormat"))
                    {
                        if let Some(cmd_pos) = args_vec
                            .iter()
                            .position(|a| a.eq_ignore_ascii_case("-Command"))
                        {
                            args_vec.insert(cmd_pos, "None".to_string());
                            args_vec.insert(cmd_pos, "-InputFormat".to_string());
                        }
                    }
                }
                check_pre_tool_hooks_in_workspace(
                    "terminal_exec",
                    &json!({ "executable": exe, "args": args_vec }),
                    Some(workspace_root),
                )?;

                let shell_id = format!(
                    "bgs_{}",
                    &uuid::Uuid::new_v4().simple().to_string()[..10]
                );
                let mut cmd = TokioCommand::new(&exe);
                cmd.current_dir(workspace_root)
                    .args(&args_vec)
                    .stdin(if interactive {
                        Stdio::piped()
                    } else {
                        Stdio::null()
                    })
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
                let env_map = scrub_child_env(&BTreeMap::new());
                cmd.env_clear();
                cmd.envs(&env_map);
                #[cfg(windows)]
                {
                    cmd.creation_flags(0x0800_0000);
                }

                let mut child = cmd
                    .spawn()
                    .map_err(|e| anyhow!("Failed to start background shell: {e}"))?;
                let pid = child.id();
                let child_stdin = Arc::new(tokio::sync::Mutex::new(child.stdin.take()));
                let stdout = child.stdout.take();
                let stderr = child.stderr.take();
                let lines = Arc::new(Mutex::new(VecDeque::with_capacity(256)));
                let (kill_tx, mut kill_rx) = watch::channel(false);

                let push_stream = |stream_name: &'static str, buf_arc: Arc<Mutex<VecDeque<String>>>| {
                    move |line: String| {
                        if let Ok(mut q) = buf_arc.lock() {
                            if q.len() >= BG_SHELL_RING_LINES {
                                q.pop_front();
                            }
                            q.push_back(format!("[{stream_name}] {line}"));
                        }
                    }
                };

                if let Some(out) = stdout {
                    let push = push_stream("stdout", lines.clone());
                    tokio::spawn(async move {
                        let mut reader = BufReader::new(out).lines();
                        while let Ok(Some(line)) = reader.next_line().await {
                            push(line);
                        }
                    });
                }
                if let Some(err) = stderr {
                    let push = push_stream("stderr", lines.clone());
                    tokio::spawn(async move {
                        let mut reader = BufReader::new(err).lines();
                        while let Ok(Some(line)) = reader.next_line().await {
                            push(line);
                        }
                    });
                }

                let started_at = Utc::now().to_rfc3339();
                {
                    let mut guard = self.shells.lock().map_err(|_| anyhow!("Shell lock"))?;
                    guard.insert(
                        shell_id.clone(),
                        BackgroundShellEntry {
                            id: shell_id.clone(),
                            workspace_root: workspace_root.to_string_lossy().to_string(),
                            command: command.to_string(),
                            pid,
                            status: "running".to_string(),
                            exit_code: None,
                            started_at: started_at.clone(),
                            lines: lines.clone(),
                            stdin: child_stdin,
                            kill_tx: Some(kill_tx),
                        },
                    );
                }

                let mgr_weak = Arc::downgrade(self);
                let sid_clone = shell_id.clone();
                tokio::spawn(async move {
                    let exit_code = tokio::select! {
                        res = child.wait() => res.ok().and_then(|s| s.code()),
                        _ = async {
                            while !*kill_rx.borrow() {
                                if kill_rx.changed().await.is_err() {
                                    break;
                                }
                            }
                        } => {
                            let _ = child.kill().await;
                            let _ = child.wait().await;
                            None
                        }
                    };
                    if let Some(mgr) = mgr_weak.upgrade() {
                        if let Ok(mut guard) = mgr.shells.lock() {
                            if let Some(entry) = guard.get_mut(&sid_clone) {
                                if entry.status == "running" {
                                    entry.status = "exited".to_string();
                                }
                                entry.exit_code = exit_code;
                                entry.kill_tx = None;
                            }
                        }
                    }
                });

                Ok(json!({
                    "ok": true,
                    "shell_id": shell_id,
                    "pid": pid,
                    "status": "running",
                    "started_at": started_at,
                }))
            }
            "output" | "read_output" | "status" => {
                let shell_id = args
                    .get("shell_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| anyhow!("shell_id is required"))?;
                let tail_n = args
                    .get("tail_lines")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(80)
                    .clamp(1, 500) as usize;
                let guard = self.shells.lock().map_err(|_| anyhow!("Shell lock"))?;
                let entry = guard
                    .get(shell_id)
                    .ok_or_else(|| anyhow!("Background shell not found: {shell_id}"))?;
                let q = entry.lines.lock().map_err(|_| anyhow!("Buffer lock"))?;
                let start = q.len().saturating_sub(tail_n);
                let slice: Vec<String> = q.iter().skip(start).cloned().collect();
                Ok(json!({
                    "shell_id": entry.id,
                    "command": entry.command,
                    "pid": entry.pid,
                    "status": entry.status,
                    "exit_code": entry.exit_code,
                    "total_lines": q.len(),
                    "output": slice.join("\n"),
                }))
            }
            "input" | "write_input" => {
                let shell_id = args
                    .get("shell_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| anyhow!("shell_id is required"))?;
                let input_text = args
                    .get("input")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| anyhow!("input is required"))?;
                let stdin_arc = {
                    let guard = self.shells.lock().map_err(|_| anyhow!("Shell lock"))?;
                    guard
                        .get(shell_id)
                        .ok_or_else(|| anyhow!("Background shell not found: {shell_id}"))?
                        .stdin
                        .clone()
                };
                let mut stdin_guard = stdin_arc.lock().await;
                let Some(ref mut writer) = *stdin_guard else {
                    return Err(anyhow!("Stdin is closed for background shell {shell_id}"));
                };
                writer.write_all(input_text.as_bytes()).await?;
                if !input_text.ends_with('\n') {
                    writer.write_all(b"\n").await?;
                }
                writer.flush().await?;
                Ok(json!({ "ok": true, "shell_id": shell_id, "bytes_written": input_text.len() }))
            }
            "stop" | "kill" => {
                let shell_id = args
                    .get("shell_id")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| anyhow!("shell_id is required"))?;
                self.stop_shell(shell_id)?;
                Ok(json!({ "ok": true, "shell_id": shell_id, "status": "stopped" }))
            }
            other => Err(anyhow!("Unknown bg_shell action: {other}")),
        }
    }

    pub fn stop_shell(&self, shell_id: &str) -> Result<()> {
        let mut guard = self.shells.lock().map_err(|_| anyhow!("Shell lock"))?;
        let entry = guard
            .get_mut(shell_id)
            .ok_or_else(|| anyhow!("Background shell not found: {shell_id}"))?;
        entry.status = "stopped".to_string();
        if let Some(tx) = entry.kill_tx.take() {
            let _ = tx.send(true);
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 6. AST Repo Map & Symbol Indexer (reuses devtools::extract_code_outline)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexedSymbol {
    pub path: String,
    pub language: String,
    pub kind: String,
    pub name: String,
    pub line: usize,
    pub signature: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
}

pub fn build_repo_map(
    workspace_root: &Path,
    focus_query: Option<&str>,
    max_files: usize,
) -> Result<Value> {
    let cap_files = max_files.clamp(1, 150);
    let query_l = focus_query.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());

    let mut file_entries: Vec<(i32, String, String, Vec<Value>)> = Vec::new();
    let walker = WalkBuilder::new(workspace_root)
        .hidden(true)
        .git_ignore(true)
        .filter_entry(|ent| {
            let name = ent.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".next" | ".geminibots"
            )
        })
        .build();

    let mut scanned = 0usize;
    for dent in walker.flatten() {
        if scanned >= 450 {
            break;
        }
        let path = dent.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go") {
            continue;
        }
        scanned += 1;
        let Ok(rel_p) = path.strip_prefix(workspace_root) else {
            continue;
        };
        let rel = rel_p.to_string_lossy().replace('\\', "/");
        if let Ok(outline) = extract_code_outline(workspace_root, &rel, 40) {
            let lang = outline
                .get("language")
                .and_then(|v| v.as_str())
                .unwrap_or("text")
                .to_string();
            let syms = outline
                .get("symbols")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if syms.is_empty() {
                continue;
            }
            let mut rank = syms.len() as i32;
            if rel.contains("main.") || rel.contains("lib.") || rel.contains("index.") || rel.contains("App.") || rel.contains("server.") {
                rank += 25;
            }
            if let Some(ref q) = query_l {
                if rel.to_ascii_lowercase().contains(q) {
                    rank += 80;
                }
                if syms.iter().any(|s| {
                    s.get("name")
                        .and_then(|v| v.as_str())
                        .is_some_and(|n| n.to_ascii_lowercase().contains(q))
                }) {
                    rank += 60;
                }
            }
            file_entries.push((rank, rel, lang, syms));
        }
    }

    file_entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    file_entries.truncate(cap_files);

    let mut markdown_lines = Vec::new();
    let mut json_files = Vec::new();
    for (_, rel, lang, syms) in file_entries {
        markdown_lines.push(format!("{rel} ({lang}):"));
        for s in syms.iter().take(12) {
            let kind = s.get("kind").and_then(|v| v.as_str()).unwrap_or("sym");
            let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let line = s.get("line").and_then(|v| v.as_u64()).unwrap_or(1);
            markdown_lines.push(format!("  L{line}: {kind} {name}"));
        }
        json_files.push(json!({
            "path": rel,
            "language": lang,
            "symbols": syms.into_iter().take(12).collect::<Vec<_>>(),
        }));
    }

    Ok(json!({
        "scanned_source_files": scanned,
        "mapped_files": json_files.len(),
        "repo_map_text": markdown_lines.join("\n"),
        "files": json_files,
    }))
}

pub fn search_symbols_in_workspace(
    workspace_root: &Path,
    query: &str,
    limit: usize,
) -> Result<Vec<IndexedSymbol>> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return Err(anyhow!("query is required for symbol_search"));
    }
    let cap = limit.clamp(1, 100);
    let mut matches: Vec<(i32, IndexedSymbol)> = Vec::new();

    let walker = WalkBuilder::new(workspace_root)
        .hidden(true)
        .git_ignore(true)
        .filter_entry(|ent| {
            let name = ent.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".next" | ".geminibots"
            )
        })
        .build();

    let mut scanned = 0usize;
    for dent in walker.flatten() {
        if scanned >= 450 {
            break;
        }
        let path = dent.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go") {
            continue;
        }
        scanned += 1;
        let Ok(rel_p) = path.strip_prefix(workspace_root) else {
            continue;
        };
        let rel = rel_p.to_string_lossy().replace('\\', "/");
        if let Ok(outline) = extract_code_outline(workspace_root, &rel, 120) {
            let lang = outline
                .get("language")
                .and_then(|v| v.as_str())
                .unwrap_or("text")
                .to_string();
            if let Some(arr) = outline.get("symbols").and_then(|v| v.as_array()) {
                for s in arr {
                    let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let n_l = name.to_ascii_lowercase();
                    if !n_l.contains(&q) {
                        continue;
                    }
                    let score = if n_l == q { 100 } else if n_l.starts_with(&q) { 50 } else { 15 };
                    matches.push((
                        score,
                        IndexedSymbol {
                            path: rel.clone(),
                            language: lang.clone(),
                            kind: s.get("kind").and_then(|v| v.as_str()).unwrap_or("symbol").to_string(),
                            name: name.to_string(),
                            line: s.get("line").and_then(|v| v.as_u64()).unwrap_or(1) as usize,
                            signature: s.get("signature").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                            parent: s.get("parent").and_then(|v| v.as_str()).map(String::from),
                        },
                    ));
                }
            }
        }
    }

    matches.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));
    matches.truncate(cap);
    Ok(matches.into_iter().map(|(_, s)| s).collect())
}

// ---------------------------------------------------------------------------
// 7. Real LSP Intelligence (with deterministic compiler + AST fallback)
// ---------------------------------------------------------------------------

fn detect_lsp_command_for_ext(ext: &str) -> Option<(&'static str, Vec<&'static str>)> {
    let candidates: &[(&str, &[&str])] = match ext {
        "rs" => &[("rust-analyzer", &[])],
        "ts" | "tsx" | "js" | "jsx" => &[("typescript-language-server", &["--stdio"])],
        "py" => &[("pyright-langserver", &["--stdio"]), ("pylsp", &[])],
        "go" => &[("gopls", &[])],
        _ => return None,
    };
    let path_var = std::env::var_os("PATH")?;
    for (bin, args) in candidates {
        for dir in std::env::split_paths(&path_var) {
            let p1 = dir.join(bin);
            let p2 = dir.join(format!("{bin}.exe"));
            let p3 = dir.join(format!("{bin}.cmd"));
            if p1.is_file() || p2.is_file() || p3.is_file() {
                return Some((bin, args.to_vec()));
            }
        }
    }
    None
}

pub async fn run_lsp_query(
    workspace_root: &Path,
    args: &Value,
    cancel_rx: watch::Receiver<bool>,
) -> Result<Value> {
    run_lsp_query_with_pool(None, workspace_root, args, cancel_rx).await
}

pub async fn run_lsp_query_with_pool(
    lsp_pool: Option<&crate::harness_v4::WarmLspPool>,
    workspace_root: &Path,
    args: &Value,
    cancel_rx: watch::Receiver<bool>,
) -> Result<Value> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("diagnostics")
        .trim()
        .to_ascii_lowercase();
    let rel_path = args.get("path").and_then(|v| v.as_str()).map(str::trim);
    let symbol = args.get("symbol").and_then(|v| v.as_str()).map(str::trim);
    let new_name = args.get("new_name").and_then(|v| v.as_str()).map(str::trim);
    let line = args.get("line").and_then(|v| v.as_u64()).unwrap_or(1);
    let col = args.get("character").and_then(|v| v.as_u64()).unwrap_or(0);
    let dry_run = args.get("dry_run").and_then(|v| v.as_bool()).unwrap_or(true);

    if action == "diagnostics" {
        let diag = run_workspace_diagnostics(workspace_root, args, cancel_rx).await?;
        let ext = rel_path
            .and_then(|p| Path::new(p).extension().and_then(|e| e.to_str()))
            .unwrap_or("ts");
        let detected_lsp = detect_lsp_command_for_ext(ext).map(|(b, _)| b);
        return Ok(json!({
            "action": "diagnostics",
            "provider": if detected_lsp.is_some() { "compiler+lsp_available" } else { "compiler_diagnostics" },
            "detected_lsp_server": detected_lsp,
            "diagnostics": diag,
        }));
    }

    // Extract symbol at line/col if caller omitted `symbol`
    let inferred_symbol = if let Some(sym) = symbol.filter(|s| !s.is_empty()) {
        sym.to_string()
    } else if let Some(rel) = rel_path {
        let abs = resolve_within_workspace(workspace_root, rel)?;
        let content = std::fs::read_to_string(&abs)?;
        let target_line = content.lines().nth(line.saturating_sub(1) as usize).unwrap_or("");
        extract_ident_at_col(target_line, col as usize)
            .ok_or_else(|| anyhow!("Could not infer symbol at {rel}:{line}:{col}; pass `symbol` explicitly"))?
    } else {
        return Err(anyhow!("`symbol` or `path`+`line` is required"));
    };

    // Try warm persistent LSP pool first, then fallback to one-shot stdio LSP handshake
    let lsp_bin = rel_path
        .and_then(|p| Path::new(p).extension().and_then(|e| e.to_str()))
        .and_then(detect_lsp_command_for_ext);
    if let (Some((bin, bin_args)), Some(rel)) = (lsp_bin, rel_path) {
        if matches!(action.as_str(), "definition" | "references" | "rename") {
            if let Some(pool) = lsp_pool {
                if let Ok(Some(lsp_res)) = pool
                    .query_position(
                        workspace_root,
                        bin,
                        &bin_args,
                        rel,
                        line.saturating_sub(1),
                        col,
                        &action,
                        new_name,
                    )
                    .await
                {
                    return Ok(lsp_res);
                }
            }
            if matches!(action.as_str(), "definition" | "references") {
                if let Ok(Some(lsp_res)) = try_real_lsp_position_request(
                    workspace_root,
                    bin,
                    &bin_args,
                    rel,
                    line.saturating_sub(1),
                    col,
                    &action,
                )
                .await
                {
                    return Ok(lsp_res);
                }
            }
        }
    }

    match action.as_str() {
        "definition" => {
            let defs = search_symbols_in_workspace(workspace_root, &inferred_symbol, 25)?;
            Ok(json!({
                "action": "definition",
                "provider": "ast_symbol_fallback",
                "symbol": inferred_symbol,
                "definitions": defs,
            }))
        }
        "references" => {
            let refs = find_identifier_occurrences(workspace_root, &inferred_symbol, 80)?;
            Ok(json!({
                "action": "references",
                "provider": "ast_word_boundary_fallback",
                "symbol": inferred_symbol,
                "count": refs.len(),
                "references": refs,
            }))
        }
        "rename" => {
            let next_sym = new_name
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("`new_name` is required for lsp_query action='rename'"))?;
            if !is_valid_identifier(next_sym) {
                return Err(anyhow!("Invalid target identifier '{next_sym}'"));
            }
            let refs = find_identifier_occurrences(workspace_root, &inferred_symbol, 500)?;
            let mut by_file: BTreeMap<String, usize> = BTreeMap::new();
            for r in &refs {
                if let Some(p) = r.get("path").and_then(|v| v.as_str()) {
                    *by_file.entry(p.to_string()).or_insert(0) += 1;
                }
            }
            let mut changed_files = Vec::new();
            let mut scope_safe_hits = 0usize;
            for rel in by_file.keys() {
                let abs = resolve_within_workspace(workspace_root, rel)?;
                let before = std::fs::read_to_string(&abs)?;
                let ext = abs.extension().and_then(|e| e.to_str()).unwrap_or("");
                let (after, hits) =
                    crate::harness_v4::scope_safe_rename_in_source(&before, ext, &inferred_symbol, next_sym);
                scope_safe_hits += hits;
                if !dry_run && after != before {
                    std::fs::write(&abs, after.as_bytes())?;
                    record_runtime_write(workspace_root, &abs);
                    changed_files.push(rel.clone());
                }
            }
            Ok(json!({
                "action": "rename",
                "provider": "ast_scope_safe_rename",
                "old_name": inferred_symbol,
                "new_name": next_sym,
                "dry_run": dry_run,
                "files_matched": by_file,
                "changed_files": changed_files,
                "total_occurrences": scope_safe_hits.max(refs.len()),
            }))
        }
        other => Err(anyhow!("Unknown lsp_query action: {other}")),
    }
}

fn is_valid_identifier(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn extract_ident_at_col(line: &str, col: usize) -> Option<String> {
    let chars: Vec<char> = line.chars().collect();
    if chars.is_empty() {
        return None;
    }
    let idx = col.min(chars.len() - 1);
    if !(chars[idx].is_ascii_alphanumeric() || chars[idx] == '_') {
        return None;
    }
    let mut start = idx;
    while start > 0 && (chars[start - 1].is_ascii_alphanumeric() || chars[start - 1] == '_') {
        start -= 1;
    }
    let mut end = idx + 1;
    while end < chars.len() && (chars[end].is_ascii_alphanumeric() || chars[end] == '_') {
        end += 1;
    }
    let out: String = chars[start..end].iter().collect();
    if out.is_empty() { None } else { Some(out) }
}

fn find_identifier_occurrences(
    workspace_root: &Path,
    ident: &str,
    limit: usize,
) -> Result<Vec<Value>> {
    let re = Regex::new(&format!(r"\b{}\b", regex::escape(ident)))?;
    let mut out = Vec::new();
    let walker = WalkBuilder::new(workspace_root)
        .hidden(true)
        .git_ignore(true)
        .filter_entry(|ent| {
            let name = ent.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | "build" | ".next" | ".geminibots"
            )
        })
        .build();

    let mut scanned = 0usize;
    for dent in walker.flatten() {
        if scanned >= 450 || out.len() >= limit {
            break;
        }
        let path = dent.path();
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "rs" | "ts" | "tsx" | "js" | "jsx" | "py" | "go") {
            continue;
        }
        scanned += 1;
        let Ok(rel_p) = path.strip_prefix(workspace_root) else {
            continue;
        };
        let rel = rel_p.to_string_lossy().replace('\\', "/");
        if let Ok(content) = std::fs::read_to_string(path) {
            for (idx, line) in content.lines().enumerate() {
                if re.is_match(line) {
                    out.push(json!({
                        "path": rel,
                        "line": idx + 1,
                        "preview": line.trim().chars().take(180).collect::<String>(),
                    }));
                    if out.len() >= limit {
                        break;
                    }
                }
            }
        }
    }
    Ok(out)
}

async fn try_real_lsp_position_request(
    workspace_root: &Path,
    bin: &str,
    bin_args: &[&str],
    rel_path: &str,
    line0: u64,
    char0: u64,
    action: &str,
) -> Result<Option<Value>> {
    let abs_file = resolve_within_workspace(workspace_root, rel_path)?;
    let content = std::fs::read_to_string(&abs_file)?;
    let root_uri = url::Url::from_directory_path(workspace_root)
        .map_err(|_| anyhow!("Invalid workspace URI"))?
        .to_string();
    let file_uri = url::Url::from_file_path(&abs_file)
        .map_err(|_| anyhow!("Invalid file URI"))?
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
    let mut stdin = child.stdin.take().ok_or_else(|| anyhow!("No stdin"))?;
    let stdout = child.stdout.take().ok_or_else(|| anyhow!("No stdout"))?;
    let mut reader = BufReader::new(stdout);

    async fn write_rpc(stdin: &mut tokio::process::ChildStdin, payload: &Value) -> Result<()> {
        let body = payload.to_string();
        let frame = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        stdin.write_all(frame.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    async fn read_rpc_for_id(
        reader: &mut BufReader<tokio::process::ChildStdout>,
        target_id: i64,
    ) -> Result<Value> {
        for _ in 0..32 {
            let mut content_len: usize = 0;
            loop {
                let mut hdr = String::new();
                let n = reader.read_line(&mut hdr).await?;
                if n == 0 {
                    return Err(anyhow!("LSP EOF"));
                }
                let trim = hdr.trim();
                if trim.is_empty() {
                    break;
                }
                if let Some(rest) = trim.to_ascii_lowercase().strip_prefix("content-length:") {
                    content_len = rest.trim().parse().unwrap_or(0);
                }
            }
            if content_len == 0 {
                continue;
            }
            let mut body_bytes = vec![0u8; content_len];
            reader.read_exact(&mut body_bytes).await?;
            if let Ok(msg) = serde_json::from_slice::<Value>(&body_bytes) {
                if msg.get("id").and_then(|v| v.as_i64()) == Some(target_id) {
                    return Ok(msg);
                }
            }
        }
        Err(anyhow!("LSP response id {target_id} not received"))
    }

    let exec = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        write_rpc(
            &mut stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "processId": std::process::id(),
                    "rootUri": root_uri,
                    "capabilities": {}
                }
            }),
        )
        .await?;
        let _ = read_rpc_for_id(&mut reader, 1).await?;
        write_rpc(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }),
        )
        .await?;
        write_rpc(
            &mut stdin,
            &json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didOpen",
                "params": {
                    "textDocument": {
                        "uri": file_uri,
                        "languageId": Path::new(rel_path).extension().and_then(|e| e.to_str()).unwrap_or("plaintext"),
                        "version": 1,
                        "text": content,
                    }
                }
            }),
        )
        .await?;

        let method = if action == "definition" {
            "textDocument/definition"
        } else {
            "textDocument/references"
        };
        let mut req_params = json!({
            "textDocument": { "uri": file_uri },
            "position": { "line": line0, "character": char0 }
        });
        if action == "references" {
            req_params["context"] = json!({ "includeDeclaration": true });
        }
        write_rpc(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": method, "params": req_params }),
        )
        .await?;
        let reply = read_rpc_for_id(&mut reader, 2).await?;
        write_rpc(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": "shutdown", "params": null }),
        )
        .await?;
        Ok::<Value, anyhow::Error>(reply)
    })
    .await;

    let _ = child.kill().await;
    let _ = child.wait().await;

    match exec {
        Ok(Ok(reply)) => Ok(Some(json!({
            "action": action,
            "provider": format!("lsp:{bin}"),
            "result": reply.get("result").cloned().unwrap_or(Value::Null),
        }))),
        _ => Ok(None),
    }
}

// ---------------------------------------------------------------------------
// 8. Regression Guard (Checkpoint Snapshot + Auto-Revert on Regression)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RegressionSnapshotFile {
    path: String,
    existed: bool,
    content_base64: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RegressionSnapshot {
    id: String,
    workspace_root: String,
    baseline_command: Option<String>,
    baseline_passed: bool,
    tracked_files: Vec<RegressionSnapshotFile>,
    created_at: String,
}

fn guard_dir(workspace_root: &Path) -> PathBuf {
    let d = workspace_root.join(".geminibots").join("regression_guards");
    let _ = std::fs::create_dir_all(&d);
    d
}

pub async fn run_regression_guard(workspace_root: &Path, args: &Value) -> Result<Value> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};

    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("checkpoint")
        .trim()
        .to_ascii_lowercase();

    match action.as_str() {
        "checkpoint" => {
            let paths: Vec<String> = args
                .get("paths")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            if paths.is_empty() {
                return Err(anyhow!(
                    "`paths` array of target files to protect is required for regression_guard checkpoint"
                ));
            }
            let test_cmd = args
                .get("test_command")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let mut tracked_files = Vec::new();
            for rel in &paths {
                let abs = resolve_within_workspace(workspace_root, rel)?;
                if abs.is_file() {
                    let bytes = std::fs::read(&abs)?;
                    tracked_files.push(RegressionSnapshotFile {
                        path: rel.replace('\\', "/"),
                        existed: true,
                        content_base64: Some(B64.encode(bytes)),
                    });
                } else {
                    tracked_files.push(RegressionSnapshotFile {
                        path: rel.replace('\\', "/"),
                        existed: false,
                        content_base64: None,
                    });
                }
            }

            let (baseline_passed, baseline_out) = if let Some(cmd) = test_cmd {
                let (code, out, _, _) = run_scoped_command(workspace_root, cmd, 60_000, None).await?;
                (code == 0, Some(out.chars().take(600).collect::<String>()))
            } else {
                (true, None)
            };

            let guard_id = format!("rg_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
            let snap = RegressionSnapshot {
                id: guard_id.clone(),
                workspace_root: workspace_root.to_string_lossy().to_string(),
                baseline_command: test_cmd.map(String::from),
                baseline_passed,
                tracked_files,
                created_at: Utc::now().to_rfc3339(),
            };
            let snap_path = guard_dir(workspace_root).join(format!("{guard_id}.json"));
            std::fs::write(&snap_path, serde_json::to_string_pretty(&snap)?)?;

            Ok(json!({
                "ok": true,
                "guard_id": guard_id,
                "protected_files": paths,
                "baseline_passed": baseline_passed,
                "baseline_output": baseline_out,
            }))
        }
        "verify" => {
            let guard_id = args
                .get("guard_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| anyhow!("guard_id is required"))?;
            let snap_path = guard_dir(workspace_root).join(format!("{guard_id}.json"));
            if !snap_path.is_file() {
                return Err(anyhow!("Regression checkpoint not found: {guard_id}"));
            }
            let snap: RegressionSnapshot = serde_json::from_str(&std::fs::read_to_string(&snap_path)?)?;
            let test_cmd = args
                .get("test_command")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or(snap.baseline_command.as_deref())
                .ok_or_else(|| anyhow!("test_command is required to verify regression_guard"))?;
            let auto_revert = args.get("auto_revert").and_then(|v| v.as_bool()).unwrap_or(true);

            let (code, out, duration_ms, timed_out) =
                run_scoped_command(workspace_root, test_cmd, 90_000, None).await?;
            let passed = code == 0 && !timed_out;

            let mut reverted_paths = Vec::new();
            if !passed && auto_revert {
                for f in &snap.tracked_files {
                    let abs = resolve_within_workspace(workspace_root, &f.path)?;
                    if f.existed {
                        if let Some(ref b64) = f.content_base64 {
                            let raw = B64.decode(b64)?;
                            if let Some(p) = abs.parent() {
                                let _ = std::fs::create_dir_all(p);
                            }
                            std::fs::write(&abs, &raw)?;
                            record_runtime_write(workspace_root, &abs);
                            reverted_paths.push(f.path.clone());
                        }
                    } else if abs.exists() {
                        let _ = std::fs::remove_file(&abs);
                        reverted_paths.push(f.path.clone());
                    }
                }
            }

            Ok(json!({
                "guard_id": guard_id,
                "passed": passed,
                "regressed": !passed,
                "reverted": !passed && auto_revert,
                "reverted_files": reverted_paths,
                "exit_code": code,
                "duration_ms": duration_ms,
                "output": out.chars().take(1200).collect::<String>(),
            }))
        }
        other => Err(anyhow!("Unknown regression_guard action: {other}")),
    }
}

// ---------------------------------------------------------------------------
// 9. Multi-Worktree Hypothesis Race
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct HypothesisEdit {
    pub path: String,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub replace: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RaceHypothesisSpec {
    pub name: String,
    pub edits: Vec<HypothesisEdit>,
}

fn apply_edits_in_root(root: &Path, edits: &[HypothesisEdit], track_writes: Option<&Path>) -> Result<Vec<String>> {
    let mut touched = Vec::new();
    for ed in edits {
        let abs = resolve_within_workspace(root, &ed.path)?;
        if let Some(full) = &ed.content {
            if let Some(parent) = abs.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            std::fs::write(&abs, full.as_bytes())?;
        } else if let (Some(search), Some(replace)) = (&ed.search, &ed.replace) {
            let current = std::fs::read_to_string(&abs)?;
            if !current.contains(search.as_str()) {
                return Err(anyhow!(
                    "Hypothesis edit search block not found in '{}'",
                    ed.path
                ));
            }
            let next = current.replacen(search.as_str(), replace.as_str(), 1);
            std::fs::write(&abs, next.as_bytes())?;
        } else {
            return Err(anyhow!(
                "Hypothesis edit for '{}' needs either `content` or (`search` + `replace`)",
                ed.path
            ));
        }
        if let Some(main_ws) = track_writes {
            record_runtime_write(main_ws, &abs);
        }
        touched.push(ed.path.replace('\\', "/"));
    }
    Ok(touched)
}

pub async fn run_worktree_hypothesis_race(
    workspace_root: &Path,
    args: &Value,
) -> Result<Value> {
    let hyps_val = args
        .get("hypotheses")
        .cloned()
        .ok_or_else(|| anyhow!("`hypotheses` array is required"))?;
    let mut hypotheses: Vec<RaceHypothesisSpec> = serde_json::from_value(hyps_val)?;
    if hypotheses.is_empty() {
        return Err(anyhow!("At least 1 hypothesis is required"));
    }
    hypotheses.truncate(3);

    let verify_cmd = args
        .get("verify_command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("`verify_command` is required for worktree_race"))?;
    let apply_winner = args.get("apply_winner").and_then(|v| v.as_bool()).unwrap_or(true);

    // Check git repository
    let (rev_code, top_out, _, _) =
        run_scoped_command(workspace_root, "git rev-parse --show-toplevel", 20_000, None).await?;
    if rev_code != 0 || top_out.trim().is_empty() {
        return Err(anyhow!(
            "worktree_race requires a git repository with at least one commit"
        ));
    }
    let race_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let race_base = workspace_root.join(".geminibots").join("races").join(race_id);
    std::fs::create_dir_all(&race_base)?;

    // Exclude `.geminibots/` cleanly in git local exclude if possible
    let exclude_file = workspace_root.join(".git").join("info").join("exclude");
    if let Ok(existing) = std::fs::read_to_string(&exclude_file) {
        if !existing.lines().any(|l| l.trim() == ".geminibots/") {
            let mut next = existing;
            if !next.ends_with('\n') && !next.is_empty() {
                next.push('\n');
            }
            next.push_str(".geminibots/\n");
            let _ = std::fs::write(&exclude_file, next);
        }
    }

    let mut prepared: Vec<(PathBuf, RaceHypothesisSpec)> = Vec::new();
    for (idx, hyp) in hypotheses.iter().enumerate() {
        let wt_dir = race_base.join(format!("h_{idx}"));
        let add_cmd = format!(
            "git worktree add --detach \"{}\"",
            wt_dir.to_string_lossy()
        );
        let (c, o, _, _) = run_scoped_command(workspace_root, &add_cmd, 15_000, None).await?;
        if c != 0 {
            // Cleanup already created
            for (prev_dir, _) in prepared {
                let _ = run_scoped_command(
                    workspace_root,
                    &format!("git worktree remove --force \"{}\"", prev_dir.to_string_lossy()),
                    10_000,
                    None,
                )
                .await;
            }
            return Err(anyhow!("Failed to create race worktree h_{idx}: {o}"));
        }
        prepared.push((wt_dir, hyp.clone()));
    }

    // Run hypotheses in parallel
    let mut join_set = tokio::task::JoinSet::new();
    for (idx, (wt_dir, hyp)) in prepared.iter().cloned().enumerate() {
        let v_cmd = verify_cmd.to_string();
        join_set.spawn(async move {
            let edit_res = apply_edits_in_root(&wt_dir, &hyp.edits, None);
            match edit_res {
                Err(e) => (
                    idx,
                    hyp,
                    false,
                    -1,
                    0u64,
                    format!("Edit apply failed: {e}"),
                ),
                Ok(_) => match run_scoped_command(&wt_dir, &v_cmd, 90_000, None).await {
                    Ok((code, out, dur, timed_out)) => (
                        idx,
                        hyp,
                        code == 0 && !timed_out,
                        code,
                        dur,
                        out.chars().take(600).collect::<String>(),
                    ),
                    Err(e) => (idx, hyp, false, -1, 0, format!("Command failed: {e}")),
                },
            }
        });
    }

    let mut results: Vec<(usize, RaceHypothesisSpec, bool, i32, u64, String)> = Vec::new();
    while let Some(res) = join_set.join_next().await {
        if let Ok(item) = res {
            results.push(item);
        }
    }
    results.sort_by_key(|r| r.0);

    // Cleanup all temporary worktrees cleanly regardless of outcome
    for (wt_dir, _) in &prepared {
        let _ = run_scoped_command(
            workspace_root,
            &format!("git worktree remove --force \"{}\"", wt_dir.to_string_lossy()),
            10_000,
            None,
        )
        .await;
        if wt_dir.exists() {
            let _ = std::fs::remove_dir_all(wt_dir);
        }
    }
    let _ = run_scoped_command(workspace_root, "git worktree prune", 20_000, None).await;
    let _ = std::fs::remove_dir_all(&race_base);

    // Pick fastest passing winner
    let winner = results
        .iter()
        .filter(|r| r.2)
        .min_by_key(|r| r.4)
        .cloned();

    let mut applied_files = Vec::new();
    let mut winner_name = None;
    if let Some((_, ref w_hyp, _, _, _, _)) = winner {
        winner_name = Some(w_hyp.name.clone());
        if apply_winner {
            applied_files = apply_edits_in_root(workspace_root, &w_hyp.edits, Some(workspace_root))?;
        }
    }

    let report: Vec<Value> = results
        .into_iter()
        .map(|(idx, hyp, passed, code, dur, out)| {
            json!({
                "index": idx,
                "name": hyp.name,
                "passed": passed,
                "exit_code": code,
                "duration_ms": dur,
                "output_preview": out,
            })
        })
        .collect();

    Ok(json!({
        "winner": winner_name,
        "applied_winner": winner_name.is_some() && apply_winner,
        "applied_files": applied_files,
        "results": report,
    }))
}

// ---------------------------------------------------------------------------
// 10. Programmatic Batch Scripting
// ---------------------------------------------------------------------------

pub async fn run_batch_script(workspace_root: &Path, args: &Value) -> Result<Value> {
    let runtime = args
        .get("runtime")
        .and_then(|v| v.as_str())
        .unwrap_or("node")
        .trim()
        .to_ascii_lowercase();
    let script = args
        .get("script")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("`script` code is required for batch_script"))?;
    let timeout_ms = args
        .get("timeout_ms")
        .and_then(|v| v.as_u64())
        .unwrap_or(20_000)
        .clamp(1_000, 45_000);

    crate::tools::check_dangerous_shell_command(script, None)
        .map_err(|e| anyhow!("Safety hook: blocked dangerous pattern in batch_script: {e}"))?;

    let tmp_dir = std::env::temp_dir().join("geminibots-batch");
    let _ = std::fs::create_dir_all(&tmp_dir);
    let sid = &uuid::Uuid::new_v4().simple().to_string()[..10];
    let (ext, cmd) = match runtime.as_str() {
        "node" | "javascript" | "js" => {
            let p = tmp_dir.join(format!("batch_{sid}.mjs"));
            std::fs::write(&p, script.as_bytes())?;
            (p.clone(), format!("node \"{}\"", p.to_string_lossy()))
        }
        "python" | "py" => {
            let p = tmp_dir.join(format!("batch_{sid}.py"));
            std::fs::write(&p, script.as_bytes())?;
            (p.clone(), format!("python \"{}\"", p.to_string_lossy()))
        }
        "powershell" | "ps1" => {
            let p = tmp_dir.join(format!("batch_{sid}.ps1"));
            std::fs::write(&p, script.as_bytes())?;
            (
                p.clone(),
                format!(
                    "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"{}\"",
                    p.to_string_lossy()
                ),
            )
        }
        other => return Err(anyhow!("Unsupported batch_script runtime: {other}")),
    };

    let res = run_scoped_command(workspace_root, &cmd, timeout_ms, None).await;
    let _ = std::fs::remove_file(&ext);
    let (code, output, duration_ms, timed_out) = res?;

    Ok(json!({
        "runtime": runtime,
        "exit_code": code,
        "timed_out": timed_out,
        "duration_ms": duration_ms,
        "output": output,
    }))
}

// ---------------------------------------------------------------------------
// 11. Long-Horizon Progress Ledger
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RunLedgerRecord {
    pub run_id: String,
    pub conversation_id: String,
    pub workspace_root: Option<String>,
    pub goal: String,
    pub completed: Vec<String>,
    pub in_progress: Vec<String>,
    pub blocked: Vec<String>,
    pub failed_approaches: Vec<String>,
    pub decisions: Vec<String>,
    pub updated_at: String,
}

fn push_unique_capped(vec: &mut Vec<String>, item: String, max_len: usize) {
    let trimmed = item.trim();
    if trimmed.is_empty() {
        return;
    }
    if !vec.iter().any(|x| x == trimmed) {
        vec.push(trimmed.to_string());
    }
    if vec.len() > max_len {
        let drop_n = vec.len() - max_len;
        vec.drain(0..drop_n);
    }
}

pub fn get_run_ledger(db: &Database, run_id: &str) -> Result<Option<RunLedgerRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let row = conn
        .query_row(
            "SELECT run_id, conversation_id, workspace_root, goal, completed_json, in_progress_json, blocked_json, failed_approaches_json, decisions_json, updated_at
             FROM run_ledgers WHERE run_id = ?1 LIMIT 1",
            params![run_id],
            |r| {
                let comp_s: String = r.get(4)?;
                let prog_s: String = r.get(5)?;
                let blk_s: String = r.get(6)?;
                let fail_s: String = r.get(7)?;
                let dec_s: String = r.get(8)?;
                Ok(RunLedgerRecord {
                    run_id: r.get(0)?,
                    conversation_id: r.get(1)?,
                    workspace_root: r.get(2)?,
                    goal: r.get(3)?,
                    completed: serde_json::from_str(&comp_s).unwrap_or_default(),
                    in_progress: serde_json::from_str(&prog_s).unwrap_or_default(),
                    blocked: serde_json::from_str(&blk_s).unwrap_or_default(),
                    failed_approaches: serde_json::from_str(&fail_s).unwrap_or_default(),
                    decisions: serde_json::from_str(&dec_s).unwrap_or_default(),
                    updated_at: r.get(9)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn update_run_ledger_from_tool(
    db: &Database,
    run_id: &str,
    conversation_id: &str,
    workspace_root: Option<&str>,
    goal: &str,
    args: &Value,
) -> Result<RunLedgerRecord> {
    let mut rec = get_run_ledger(db, run_id)?.unwrap_or_else(|| RunLedgerRecord {
        run_id: run_id.to_string(),
        conversation_id: conversation_id.to_string(),
        workspace_root: workspace_root.map(String::from),
        goal: goal.to_string(),
        ..Default::default()
    });

    if let Some(arr) = args.get("completed").and_then(|v| v.as_array()) {
        for x in arr.iter().filter_map(|v| v.as_str()) {
            push_unique_capped(&mut rec.completed, x.to_string(), 30);
            rec.in_progress.retain(|p| p != x.trim());
        }
    }
    if let Some(arr) = args.get("in_progress").and_then(|v| v.as_array()) {
        rec.in_progress = arr
            .iter()
            .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
            .take(15)
            .collect();
    }
    if let Some(arr) = args.get("blocked").and_then(|v| v.as_array()) {
        rec.blocked = arr
            .iter()
            .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from))
            .take(15)
            .collect();
    }
    if let Some(failed) = args.get("record_failed_approach").and_then(|v| v.as_str()) {
        push_unique_capped(&mut rec.failed_approaches, failed.to_string(), 20);
    }
    if let Some(dec) = args.get("append_decision").and_then(|v| v.as_str()) {
        push_unique_capped(&mut rec.decisions, dec.to_string(), 20);
    }

    rec.updated_at = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO run_ledgers(run_id, conversation_id, workspace_root, goal, completed_json, in_progress_json, blocked_json, failed_approaches_json, decisions_json, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
         ON CONFLICT(run_id) DO UPDATE SET
           completed_json=excluded.completed_json,
           in_progress_json=excluded.in_progress_json,
           blocked_json=excluded.blocked_json,
           failed_approaches_json=excluded.failed_approaches_json,
           decisions_json=excluded.decisions_json,
           updated_at=excluded.updated_at",
        params![
            rec.run_id,
            rec.conversation_id,
            rec.workspace_root,
            rec.goal,
            serde_json::to_string(&rec.completed)?,
            serde_json::to_string(&rec.in_progress)?,
            serde_json::to_string(&rec.blocked)?,
            serde_json::to_string(&rec.failed_approaches)?,
            serde_json::to_string(&rec.decisions)?,
            rec.updated_at,
        ],
    )?;
    Ok(rec)
}

pub fn render_ledger_context_block(db: &Database, run_id: &str) -> String {
    let Ok(Some(rec)) = get_run_ledger(db, run_id) else {
        return String::new();
    };
    if rec.completed.is_empty()
        && rec.in_progress.is_empty()
        && rec.blocked.is_empty()
        && rec.failed_approaches.is_empty()
        && rec.decisions.is_empty()
    {
        return String::new();
    }
    let mut parts = Vec::new();
    if !rec.completed.is_empty() {
        parts.push(format!("Completed: {}", rec.completed.join(" | ")));
    }
    if !rec.in_progress.is_empty() {
        parts.push(format!("In-Progress: {}", rec.in_progress.join(" | ")));
    }
    if !rec.blocked.is_empty() {
        parts.push(format!("Blocked: {}", rec.blocked.join(" | ")));
    }
    if !rec.failed_approaches.is_empty() {
        parts.push(format!(
            "Failed Approaches (DO NOT REPEAT): {}",
            rec.failed_approaches.join(" | ")
        ));
    }
    if !rec.decisions.is_empty() {
        parts.push(format!("Key Decisions: {}", rec.decisions.join(" | ")));
    }
    format!(
        "<long_horizon_progress_ledger>\n{}\n</long_horizon_progress_ledger>",
        parts.join("\n")
    )
}

// ---------------------------------------------------------------------------
// 12. Closed-Loop Self-Improvement Instincts + Skill Promotion + Prompt Evolution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HarnessInstinct {
    pub id: String,
    pub workspace_scope: String,
    pub bot_id: Option<String>,
    pub trigger_pattern: String,
    pub lesson: String,
    pub source_kind: String,
    pub confidence: f64,
    pub evidence_count: i64,
    pub positive_count: i64,
    pub negative_count: i64,
    pub last_run_id: Option<String>,
    pub promoted_skill_path: Option<String>,
    pub active: bool,
    pub created_at: String,
    pub updated_at: String,
}

pub fn upsert_instinct(
    db: &Database,
    workspace_root: Option<&str>,
    bot_id: Option<&str>,
    trigger_pattern: &str,
    lesson: &str,
    source_kind: &str,
    initial_confidence: f64,
    run_id: Option<&str>,
) -> Result<HarnessInstinct> {
    let scope = normalize_workspace_scope(workspace_root);
    let trig = trigger_pattern.trim().chars().take(120).collect::<String>();
    let les = lesson.trim().chars().take(500).collect::<String>();
    if trig.is_empty() || les.is_empty() {
        return Err(anyhow!("trigger_pattern and lesson must be non-empty"));
    }
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;

    let existing_id: Option<(String, f64, i64)> = conn
        .query_row(
            "SELECT id, confidence, evidence_count FROM harness_instincts
             WHERE workspace_scope = ?1 AND lower(trigger_pattern) = lower(?2) LIMIT 1",
            params![scope, trig],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;

    let id = if let Some((eid, cur_conf, ev_cnt)) = existing_id {
        let next_conf = ((cur_conf * 0.6) + (initial_confidence * 0.4) + 0.05).clamp(0.1, 0.98);
        conn.execute(
            "UPDATE harness_instincts
             SET lesson = ?2, confidence = ?3, evidence_count = ?4, last_run_id = COALESCE(?5, last_run_id), updated_at = ?6, active = 1
             WHERE id = ?1",
            params![eid, les, next_conf, ev_cnt + 1, run_id, now],
        )?;
        eid
    } else {
        let new_id = format!("inst_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        conn.execute(
            "INSERT INTO harness_instincts(id, workspace_scope, bot_id, trigger_pattern, lesson, source_kind, confidence, evidence_count, positive_count, negative_count, last_run_id, promoted_skill_path, active, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,1,0,0,?8,NULL,1,?9,?10)",
            params![
                new_id,
                scope,
                bot_id,
                trig,
                les,
                source_kind,
                initial_confidence.clamp(0.1, 0.95),
                run_id,
                now,
                now,
            ],
        )?;
        new_id
    };

    drop(conn);
    list_instincts(db, workspace_root)
        .into_iter()
        .find(|i| i.id == id)
        .ok_or_else(|| anyhow!("Failed to load saved instinct"))
}

pub fn list_instincts(db: &Database, workspace_root: Option<&str>) -> Vec<HarnessInstinct> {
    let scope = normalize_workspace_scope(workspace_root);
    let Ok(conn) = db.conn.lock() else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT id, workspace_scope, bot_id, trigger_pattern, lesson, source_kind, confidence, evidence_count, positive_count, negative_count, last_run_id, promoted_skill_path, active, created_at, updated_at
         FROM harness_instincts
         WHERE workspace_scope = 'global' OR workspace_scope = ?1
         ORDER BY confidence DESC, updated_at DESC",
    ) else {
        return Vec::new();
    };
    stmt.query_map(params![scope], |r| {
        Ok(HarnessInstinct {
            id: r.get(0)?,
            workspace_scope: r.get(1)?,
            bot_id: r.get(2)?,
            trigger_pattern: r.get(3)?,
            lesson: r.get(4)?,
            source_kind: r.get(5)?,
            confidence: r.get(6)?,
            evidence_count: r.get(7)?,
            positive_count: r.get(8)?,
            negative_count: r.get(9)?,
            last_run_id: r.get(10)?,
            promoted_skill_path: r.get(11)?,
            active: r.get::<_, i64>(12)? != 0,
            created_at: r.get(13)?,
            updated_at: r.get(14)?,
        })
    })
    .ok()
    .into_iter()
    .flatten()
    .flatten()
    .collect()
}

pub fn select_relevant_instincts_prompt(
    db: &Database,
    workspace_root: Option<&str>,
    query: &str,
    limit: usize,
) -> (String, Vec<String>) {
    let q_l = query.to_ascii_lowercase();
    let all = list_instincts(db, workspace_root);
    let mut scored: Vec<(f64, HarnessInstinct)> = all
        .into_iter()
        .filter(|i| i.active && i.confidence >= 0.45)
        .map(|i| {
            let mut s = i.confidence;
            for word in i.trigger_pattern.to_ascii_lowercase().split_whitespace() {
                if word.len() >= 3 && q_l.contains(word) {
                    s += 0.35;
                }
            }
            (s, i)
        })
        .collect();
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(limit.clamp(1, 8));
    if scored.is_empty() {
        return (String::new(), Vec::new());
    }
    let ids: Vec<String> = scored.iter().map(|(_, i)| i.id.clone()).collect();
    let lines: Vec<String> = scored
        .iter()
        .map(|(_, i)| {
            format!(
                "- [conf={:.0}% | {}] {}",
                i.confidence * 100.0,
                i.trigger_pattern,
                i.lesson
            )
        })
        .collect();
    let block = format!(
        "<learned_instincts>\nLessons verified from prior runs in this environment — follow unless contradicted by direct file inspection:\n{}\n</learned_instincts>",
        lines.join("\n")
    );
    (block, ids)
}

pub fn reflect_on_completed_run(
    db: &Database,
    run_id: &str,
    bot_id: Option<&str>,
    workspace_root: Option<&str>,
    applied_instinct_ids: &[String],
    succeeded: bool,
    had_edits: bool,
    failed_tools: &[String],
    recovered_tools: &[String],
) {
    let now = Utc::now().to_rfc3339();
    if let Ok(conn) = db.conn.lock() {
        for iid in applied_instinct_ids {
            if succeeded {
                let _ = conn.execute(
                    "UPDATE harness_instincts
                     SET positive_count = positive_count + 1,
                         confidence = MIN(0.98, confidence + 0.08),
                         last_run_id = ?2,
                         updated_at = ?3
                     WHERE id = ?1",
                    params![iid, run_id, now],
                );
            } else {
                let _ = conn.execute(
                    "UPDATE harness_instincts
                     SET negative_count = negative_count + 1,
                         confidence = MAX(0.15, confidence - 0.14),
                         last_run_id = ?2,
                         updated_at = ?3
                     WHERE id = ?1",
                    params![iid, run_id, now],
                );
            }
        }
    }

    // Automatically record recovery lesson when a tool failed and later succeeded in the same run
    if succeeded && !failed_tools.is_empty() && !recovered_tools.is_empty() {
        let unique_failed: Vec<String> = failed_tools.iter().take(2).cloned().collect();
        let trig = format!("{} recovery", unique_failed.join("+"));
        let les = format!(
            "Run `{run_id}` encountered an error in `{}` then recovered via `{}`. Inspect root cause and verify outputs before retrying.",
            unique_failed.join(", "),
            recovered_tools.iter().take(2).cloned().collect::<Vec<_>>().join(", ")
        );
        let _ = upsert_instinct(
            db,
            workspace_root,
            bot_id,
            &trig,
            &les,
            "auto_reflection",
            if had_edits { 0.64 } else { 0.56 },
            Some(run_id),
        );
    }
}

pub fn record_message_feedback(
    db: &Database,
    message_id: &str,
    vote: &str,
    note: Option<&str>,
    workspace_root_override: Option<&str>,
) -> Result<Value> {
    let norm_vote = match vote.trim().to_ascii_lowercase().as_str() {
        "up" | "positive" | "like" => "up",
        "down" | "negative" | "dislike" => "down",
        other => return Err(anyhow!("Invalid feedback vote '{other}'; expected 'up' or 'down'")),
    };
    let clean_note = note.map(str::trim).filter(|s| !s.is_empty());
    let now = Utc::now().to_rfc3339();

    let (conv_id, run_id, bot_id, msg_content, ws_from_conv): (
        String,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
    ) = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.query_row(
            "SELECT m.conversation_id,
                    (SELECT r.id FROM runs r WHERE r.conversation_id = m.conversation_id ORDER BY r.started_at DESC LIMIT 1) AS run_id,
                    m.bot_id,
                    m.content,
                    c.workspace_root
             FROM messages m
             LEFT JOIN conversations c ON c.id = m.conversation_id
             WHERE m.id = ?1 LIMIT 1",
            params![message_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow!("Message not found: {message_id}"))?
    };

    let fb_id = format!("fb_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO message_feedback(id, message_id, conversation_id, run_id, bot_id, vote, note, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(message_id) DO UPDATE SET vote=excluded.vote, note=excluded.note, updated_at=excluded.updated_at",
            params![fb_id, message_id, conv_id, run_id, bot_id, norm_vote, clean_note, now, now],
        )?;
    }

    let eff_ws = workspace_root_override.or(ws_from_conv.as_deref());
    let mut created_instinct: Option<HarnessInstinct> = None;

    if norm_vote == "down" {
        let lesson = if let Some(n) = clean_note {
            format!("Operator negative feedback: {n}")
        } else {
            let preview: String = msg_content.lines().next().unwrap_or("").chars().take(110).collect();
            format!("Operator marked response unhelpful (excerpt: \"{preview}\"). Verify claims directly and check edge cases before finishing.")
        };
        created_instinct = upsert_instinct(
            db,
            eff_ws,
            bot_id.as_deref(),
            clean_note.unwrap_or("operator_thumbs_down"),
            &lesson,
            "user_thumb_down",
            0.74,
            run_id.as_deref(),
        )
        .ok();
    } else if let Some(n) = clean_note {
        created_instinct = upsert_instinct(
            db,
            eff_ws,
            bot_id.as_deref(),
            n,
            &format!("Preferred pattern confirmed by operator: {n}"),
            "user_thumb_up",
            0.80,
            run_id.as_deref(),
        )
        .ok();
    }

    Ok(json!({
        "ok": true,
        "message_id": message_id,
        "vote": norm_vote,
        "note": clean_note,
        "instinct": created_instinct,
    }))
}

pub fn on_run_undone(db: &Database, run_id: &str) {
    let Ok(conn) = db.conn.lock() else { return };
    let info: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT r.bot_id, c.workspace_root FROM runs r LEFT JOIN conversations c ON c.id = r.conversation_id WHERE r.id = ?1 LIMIT 1",
            params![run_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();
    let now = Utc::now().to_rfc3339();
    let _ = conn.execute(
        "UPDATE harness_instincts
         SET negative_count = negative_count + 1,
             confidence = MAX(0.15, confidence - 0.18),
             updated_at = ?2
         WHERE last_run_id = ?1",
        params![run_id, now],
    );
    drop(conn);

    if let Some((bot_id, ws_root)) = info {
        let _ = upsert_instinct(
            db,
            ws_root.as_deref(),
            bot_id.as_deref(),
            "run_reverted_by_operator",
            &format!(
                "Edits from run `{run_id}` were reverted via Undo. Read target files carefully and run full diagnostics before modifying code."
            ),
            "run_undo",
            0.70,
            Some(run_id),
        );
    }
}

pub fn run_self_audit(db: &Database, workspace_root: Option<&str>) -> Result<Value> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let total_runs: i64 = conn
        .query_row("SELECT COUNT(*) FROM runs", [], |r| r.get(0))
        .unwrap_or(0);
    let completed_runs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM runs WHERE status = 'completed'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let failed_runs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM runs WHERE status IN ('failed','error')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let mut top_failing_tools = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT tool_name, COUNT(*) as cnt FROM tool_calls
         WHERE side_effect_state = 'failed'
         GROUP BY tool_name ORDER BY cnt DESC LIMIT 6",
    ) {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok(json!({ "tool": r.get::<_, String>(0)?, "failures": r.get::<_, i64>(1)? }))
        }) {
            top_failing_tools = rows.flatten().collect();
        }
    }

    let up_votes: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM message_feedback WHERE vote = 'up'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let down_votes: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM message_feedback WHERE vote = 'down'",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    drop(conn);

    let instincts = list_instincts(db, workspace_root);
    let promotion_candidates: Vec<&HarnessInstinct> = instincts
        .iter()
        .filter(|i| i.active && i.confidence >= 0.75 && i.promoted_skill_path.is_none())
        .collect();
    let low_conf_count = instincts.iter().filter(|i| i.confidence < 0.45).count();

    let success_rate = if total_runs > 0 {
        (completed_runs as f64 / total_runs as f64) * 100.0
    } else {
        100.0
    };

    Ok(json!({
        "audited_at": Utc::now().to_rfc3339(),
        "runs": {
            "total": total_runs,
            "completed": completed_runs,
            "failed": failed_runs,
            "success_rate_pct": (success_rate * 10.0).round() / 10.0,
        },
        "feedback": { "up": up_votes, "down": down_votes },
        "top_failing_tools": top_failing_tools,
        "instinct_count": instincts.len(),
        "promotion_candidates": promotion_candidates.iter().map(|i| json!({
            "id": i.id,
            "trigger": i.trigger_pattern,
            "confidence": i.confidence,
        })).collect::<Vec<_>>(),
        "low_confidence_count": low_conf_count,
    }))
}

pub fn promote_instinct_to_skill(
    db: &Database,
    instinct_id: &str,
    global_skills_dir: &Path,
    workspace_root: Option<&Path>,
) -> Result<Value> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let inst = conn
        .query_row(
            "SELECT id, workspace_scope, bot_id, trigger_pattern, lesson, source_kind, confidence, evidence_count, positive_count, negative_count, last_run_id, promoted_skill_path, active, created_at, updated_at
             FROM harness_instincts WHERE id = ?1 LIMIT 1",
            params![instinct_id],
            |r| {
                Ok(HarnessInstinct {
                    id: r.get(0)?,
                    workspace_scope: r.get(1)?,
                    bot_id: r.get(2)?,
                    trigger_pattern: r.get(3)?,
                    lesson: r.get(4)?,
                    source_kind: r.get(5)?,
                    confidence: r.get(6)?,
                    evidence_count: r.get(7)?,
                    positive_count: r.get(8)?,
                    negative_count: r.get(9)?,
                    last_run_id: r.get(10)?,
                    promoted_skill_path: r.get(11)?,
                    active: r.get::<_, i64>(12)? != 0,
                    created_at: r.get(13)?,
                    updated_at: r.get(14)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| anyhow!("Instinct not found: {instinct_id}"))?;

    let slug: String = inst
        .trigger_pattern
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(36)
        .collect();
    let safe_slug = if slug.is_empty() {
        inst.id.clone()
    } else {
        format!("instinct-{slug}")
    };

    let skill_root = if let Some(ws) = workspace_root {
        ws.join(".agents").join("skills").join(&safe_slug)
    } else {
        global_skills_dir.join(&safe_slug)
    };
    std::fs::create_dir_all(&skill_root)?;
    let skill_file = skill_root.join("SKILL.md");

    let content = format!(
        "---\nname: {safe_slug}\ndescription: Learned harness instinct for {}\n---\n\n# {}\n\n## Trigger\n{}\n\n## Verified Guideline\n{}\n\n- Source: `{}` (confidence {:.0}%, evidence={})\n",
        inst.trigger_pattern.replace('\n', " "),
        safe_slug,
        inst.trigger_pattern,
        inst.lesson,
        inst.source_kind,
        inst.confidence * 100.0,
        inst.evidence_count,
    );
    std::fs::write(&skill_file, content.as_bytes())?;
    let skill_path_str = skill_file.to_string_lossy().to_string();
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE harness_instincts SET promoted_skill_path = ?2, updated_at = ?3 WHERE id = ?1",
        params![inst.id, skill_path_str, now],
    )?;

    Ok(json!({
        "ok": true,
        "instinct_id": inst.id,
        "skill_name": safe_slug,
        "skill_path": skill_path_str,
    }))
}

pub fn build_bot_evolution_proposal(
    db: &Database,
    bot_id: &str,
    workspace_root: Option<&str>,
) -> Result<Value> {
    let (bot_name, current_prompt): (String, String) = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.query_row(
            "SELECT name, system_prompt FROM bots WHERE id = ?1 LIMIT 1",
            params![bot_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| anyhow!("Bot not found: {bot_id}"))?
    };

    let instincts = list_instincts(db, workspace_root);
    let strong: Vec<HarnessInstinct> = instincts
        .into_iter()
        .filter(|i| {
            i.active
                && i.confidence >= 0.65
                && i.bot_id.as_deref().is_none_or(|b| b == bot_id)
                && !current_prompt.contains(&i.lesson)
        })
        .take(5)
        .collect();

    if strong.is_empty() {
        return Ok(json!({
            "bot_id": bot_id,
            "bot_name": bot_name,
            "has_changes": false,
            "current_prompt": current_prompt,
            "proposed_prompt": current_prompt,
            "added_rules": [],
            "instinct_ids": [],
            "rationale": "No new high-confidence instincts missing from this bot's prompt yet.",
        }));
    }

    let rules: Vec<String> = strong
        .iter()
        .map(|i| format!("- [{}] {}", i.trigger_pattern, i.lesson))
        .collect();
    let block = format!("\n\n## Self-Improved Field Rules\n{}", rules.join("\n"));
    let proposed = format!("{}{}", current_prompt.trim_end(), block);

    Ok(json!({
        "bot_id": bot_id,
        "bot_name": bot_name,
        "has_changes": true,
        "current_prompt": current_prompt,
        "proposed_prompt": proposed,
        "added_rules": rules,
        "instinct_ids": strong.iter().map(|i| i.id.clone()).collect::<Vec<_>>(),
        "rationale": format!("Synthesized {} verified high-confidence instinct(s) from prior runs and operator feedback.", strong.len()),
    }))
}

pub fn apply_bot_evolution_proposal(
    db: &Database,
    bot_id: &str,
    proposed_prompt: &str,
) -> Result<Value> {
    let trimmed = proposed_prompt.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("proposed_prompt cannot be empty"));
    }
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let updated = conn.execute(
        "UPDATE bots SET system_prompt = ?2, updated_at = ?3 WHERE id = ?1",
        params![bot_id, trimmed, Utc::now().to_rfc3339()],
    )?;
    if updated == 0 {
        return Err(anyhow!("Bot not found: {bot_id}"));
    }
    Ok(json!({
        "ok": true,
        "bot_id": bot_id,
        "prompt_chars": trimmed.chars().count(),
    }))
}

// ---------------------------------------------------------------------------
// HarnessManager Facade + Tool Definitions
// ---------------------------------------------------------------------------

pub struct HarnessManager {
    pub bg_shells: Arc<BackgroundShellManager>,
    pub lsp_pool: Arc<crate::harness_v4::WarmLspPool>,
    run_registries: Mutex<HashMap<String, ToolSearchRegistry>>,
}

impl Default for HarnessManager {
    fn default() -> Self {
        Self {
            bg_shells: Arc::new(BackgroundShellManager::default()),
            lsp_pool: Arc::new(crate::harness_v4::WarmLspPool::default()),
            run_registries: Mutex::new(HashMap::new()),
        }
    }
}

impl HarnessManager {
    pub fn init_run_tool_registry(
        &self,
        run_id: &str,
        user_prompt: &str,
        full_tools: &[ToolDefinition],
    ) {
        let reg = ToolSearchRegistry::new_with_prompt_hints(user_prompt, full_tools);
        if let Ok(mut map) = self.run_registries.lock() {
            map.insert(run_id.to_string(), reg);
        }
    }

    pub fn init_run_tool_registry_with_context(
        &self,
        run_id: &str,
        user_prompt: &str,
        full_tools: &[ToolDefinition],
        has_workspace: bool,
        has_connected_phone: bool,
        active_modes: &[&str],
    ) {
        let reg = ToolSearchRegistry::new_with_context_hints(
            user_prompt,
            full_tools,
            has_workspace,
            has_connected_phone,
            active_modes,
        );
        if let Ok(mut map) = self.run_registries.lock() {
            map.insert(run_id.to_string(), reg);
        }
    }

    pub fn active_tools_for_run(
        &self,
        run_id: &str,
        full_tools: &[ToolDefinition],
        defer_enabled: bool,
    ) -> Vec<ToolDefinition> {
        if !defer_enabled {
            return full_tools.to_vec();
        }
        if let Ok(map) = self.run_registries.lock() {
            if let Some(reg) = map.get(run_id) {
                return reg.active_tools(full_tools, true);
            }
        }
        full_tools.to_vec()
    }

    pub fn deferred_index_for_run(
        &self,
        run_id: &str,
        full_tools: &[ToolDefinition],
        defer_enabled: bool,
    ) -> String {
        if !defer_enabled {
            return String::new();
        }
        if let Ok(map) = self.run_registries.lock() {
            if let Some(reg) = map.get(run_id) {
                return reg.deferred_index_summary(full_tools);
            }
        }
        String::new()
    }

    pub fn search_and_unlock_tools(
        &self,
        run_id: &str,
        full_tools: &[ToolDefinition],
        query: &str,
        limit: usize,
    ) -> Vec<ToolSearchMatch> {
        let mut map = match self.run_registries.lock() {
            Ok(m) => m,
            Err(_) => return Vec::new(),
        };
        let reg = map
            .entry(run_id.to_string())
            .or_insert_with(|| ToolSearchRegistry::new_with_prompt_hints(query, full_tools));
        reg.search_and_unlock(full_tools, query, limit)
    }

    pub fn unlock_tool_for_run(&self, run_id: &str, tool_name: &str) {
        if let Ok(mut map) = self.run_registries.lock() {
            if let Some(reg) = map.get_mut(run_id) {
                reg.unlock_names([tool_name.to_string()]);
            }
        }
    }

    pub fn clear_run_tool_registry(&self, run_id: &str) {
        if let Ok(mut map) = self.run_registries.lock() {
            map.remove(run_id);
        }
    }
}

pub fn harness_tool_definitions(has_workspace: bool) -> Vec<ToolDefinition> {
    let mut defs = vec![
        ToolDefinition {
            name: "tool_search".into(),
            description: "Search deferred specialized tools by keyword and dynamically load their full parameter schemas into this turn".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Keyword or capability (e.g. 'lsp', 'browser', 'worktree', 'batch', 'postgres', 'image')" },
                    "limit": { "type": "integer", "default": 8 }
                },
                "required": ["query"]
            }),
        },
        ToolDefinition {
            name: "progress_ledger".into(),
            description: "Persist completed items, in-progress steps, dead-end failed approaches, and architectural decisions across long runs and compactions".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["read", "update"], "default": "update" },
                    "completed": { "type": "array", "items": { "type": "string" } },
                    "in_progress": { "type": "array", "items": { "type": "string" } },
                    "blocked": { "type": "array", "items": { "type": "string" } },
                    "record_failed_approach": { "type": "string" },
                    "append_decision": { "type": "string" }
                }
            }),
        },
        ToolDefinition {
            name: "self_reflect".into(),
            description: "Save a durable verified instinct/lesson from this session or query existing self-improvement instincts".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["record", "list"], "default": "record" },
                    "trigger_pattern": { "type": "string" },
                    "lesson": { "type": "string" },
                    "confidence": { "type": "number", "default": 0.65 }
                }
            }),
        },
        ToolDefinition {
            name: "mcp_resource".into(),
            description: "Inspect or subscribe to connected MCP server resources (`list`, `read`, `subscribe`, or poll `notifications`)".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "read", "subscribe", "notifications"] },
                    "server_id": { "type": "string" },
                    "uri": { "type": "string" }
                },
                "required": ["action"]
            }),
        },
    ];

    if has_workspace {
        defs.extend([
            ToolDefinition {
                name: "semantic_code_search".into(),
                description: "Search the persistent hybrid BM25 + semantic trigram workspace index by natural language or symbol concept".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "limit": { "type": "integer", "default": 10 }
                    },
                    "required": ["query"]
                }),
            },
            ToolDefinition {
                name: "ast_edit_symbol".into(),
                description: "Structurally locate and replace a specific function, struct, class, or type symbol by name without corrupting neighboring code".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "symbol_name": { "type": "string" },
                        "new_body": { "type": "string" },
                        "dry_run": { "type": "boolean", "default": false }
                    },
                    "required": ["path", "symbol_name", "new_body"]
                }),
            },
            ToolDefinition {
                name: "affected_tests".into(),
                description: "Compute exact affected test/typecheck commands for modified workspace files or current git diff".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "changed_files": { "type": "array", "items": { "type": "string" } }
                    }
                }),
            },
            ToolDefinition {
                name: "repo_map".into(),
                description: "Build a ranked structural AST map of key source files and symbols across the workspace".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "max_files": { "type": "integer", "default": 35 }
                    }
                }),
            },
            ToolDefinition {
                name: "symbol_search".into(),
                description: "Search functions, classes, structs, traits, and interfaces by name across workspace source files".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "limit": { "type": "integer", "default": 30 }
                    },
                    "required": ["query"]
                }),
            },
            ToolDefinition {
                name: "lsp_query".into(),
                description: "Run code intelligence actions (diagnostics, definition, references, safe multi-file symbol rename) via detected LSP or AST fallback".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["diagnostics", "definition", "references", "rename"] },
                        "path": { "type": "string" },
                        "symbol": { "type": "string" },
                        "line": { "type": "integer", "default": 1 },
                        "character": { "type": "integer", "default": 0 },
                        "new_name": { "type": "string" },
                        "dry_run": { "type": "boolean", "default": true }
                    },
                    "required": ["action"]
                }),
            },
            ToolDefinition {
                name: "bg_shell".into(),
                description: "Start, monitor, inspect streaming logs, feed stdin to, or stop background async shell commands".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["start", "output", "input", "stop", "list"] },
                        "shell_id": { "type": "string" },
                        "command": { "type": "string" },
                        "input": { "type": "string" },
                        "tail_lines": { "type": "integer", "default": 80 }
                    },
                    "required": ["action"]
                }),
            },
            ToolDefinition {
                name: "batch_script".into(),
                description: "Run a quick timeout-bounded Node, Python, or PowerShell script in the workspace to analyze/transform data without cluttering conversation history".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "runtime": { "type": "string", "enum": ["node", "python", "powershell"], "default": "node" },
                        "script": { "type": "string" },
                        "timeout_ms": { "type": "integer", "default": 20000 }
                    },
                    "required": ["script"]
                }),
            },
            ToolDefinition {
                name: "regression_guard".into(),
                description: "Create a file checkpoint before risky refactors and verify tests afterwards, automatically reverting changes if tests regress".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "action": { "type": "string", "enum": ["checkpoint", "verify"] },
                        "paths": { "type": "array", "items": { "type": "string" } },
                        "test_command": { "type": "string" },
                        "guard_id": { "type": "string" },
                        "auto_revert": { "type": "boolean", "default": true }
                    },
                    "required": ["action"]
                }),
            },
            ToolDefinition {
                name: "worktree_race".into(),
                description: "Test up to 3 competing fix hypotheses concurrently in isolated temporary git worktrees against a verify command and apply the fastest verified winner".into(),
                parameters: json!({
                    "type": "object",
                    "properties": {
                        "verify_command": { "type": "string" },
                        "apply_winner": { "type": "boolean", "default": true },
                        "hypotheses": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "name": { "type": "string" },
                                    "edits": { "type": "array", "items": { "type": "object" } }
                                },
                                "required": ["name", "edits"]
                            }
                        }
                    },
                    "required": ["verify_command", "hypotheses"]
                }),
            },
        ]);
    }
    defs
}

/// H3.4 Post-Edit Speculative Diagnostics Sensor (bounded <= 4s, zero heavy builds).
pub async fn run_fast_post_edit_check(
    workspace_root: &Path,
    edited_rel_or_abs: &Path,
) -> Option<String> {
    let abs = if edited_rel_or_abs.is_absolute() {
        edited_rel_or_abs.to_path_buf()
    } else {
        workspace_root.join(edited_rel_or_abs)
    };
    if !abs.is_file() {
        return None;
    }
    let ext = abs
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())?;

    if ext == "json" {
        let raw = tokio::fs::read_to_string(&abs).await.ok()?;
        return match serde_json::from_str::<Value>(&raw) {
            Ok(_) => Some("Post-edit sensor: JSON syntax OK".to_string()),
            Err(e) => Some(format!("Post-edit sensor WARNING (JSON syntax): {e}")),
        };
    }

    if matches!(ext.as_str(), "js" | "mjs" | "cjs") {
        let abs_str = abs.to_string_lossy().to_string();
        let fut = TokioCommand::new("node")
            .args(["--check", &abs_str])
            .current_dir(workspace_root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output();
        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(4), fut).await {
            if out.status.success() {
                return Some("Post-edit sensor: Node syntax check OK".to_string());
            }
            let err_txt = String::from_utf8_lossy(&out.stderr);
            let compact: String = err_txt.lines().take(4).collect::<Vec<_>>().join(" | ");
            return Some(format!("Post-edit sensor WARNING (Node syntax): {compact}"));
        }
        return None;
    }

    if ext == "py" {
        let abs_str = abs.to_string_lossy().to_string();
        let fut = TokioCommand::new("python")
            .args(["-m", "py_compile", &abs_str])
            .current_dir(workspace_root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output();
        if let Ok(Ok(out)) = tokio::time::timeout(Duration::from_secs(4), fut).await {
            if out.status.success() {
                return Some("Post-edit sensor: Python py_compile OK".to_string());
            }
            let err_txt = String::from_utf8_lossy(&out.stderr);
            let compact: String = err_txt.lines().take(4).collect::<Vec<_>>().join(" | ");
            return Some(format!("Post-edit sensor WARNING (py_compile): {compact}"));
        }
        return None;
    }

    None
}

/// H3.5 Shared Shadow Scratchpad stored inside `<workspace>/.geminibots/scratchpad.md` (git-excluded).
pub fn ensure_git_info_excludes_geminibots(workspace_root: &Path) {
    let git_info_dir = workspace_root.join(".git").join("info");
    if !git_info_dir.is_dir() {
        return;
    }
    let exclude_path = git_info_dir.join("exclude");
    let existing = std::fs::read_to_string(&exclude_path).unwrap_or_default();
    if existing.lines().any(|l| {
        let t = l.trim();
        t == ".geminibots/" || t == ".geminibots"
    }) {
        return;
    }
    let sep = if existing.is_empty() || existing.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    let updated = format!("{existing}{sep}.geminibots/\n");
    let _ = std::fs::write(&exclude_path, updated);
}

pub fn read_workspace_scratchpad(workspace_root: &Path) -> Option<String> {
    let path = workspace_root.join(".geminibots").join("scratchpad.md");
    let txt = std::fs::read_to_string(&path).ok()?;
    let trimmed = txt.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(6000).collect())
    }
}

pub fn handle_scratchpad_tool(workspace_root: &Path, args: &Value) -> Result<Value> {
    ensure_git_info_excludes_geminibots(workspace_root);
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("read")
        .trim()
        .to_ascii_lowercase();
    let dir = workspace_root.join(".geminibots");
    let path = dir.join("scratchpad.md");

    match action.as_str() {
        "read" => {
            let content = std::fs::read_to_string(&path).unwrap_or_default();
            Ok(json!({
                "ok": true,
                "path": ".geminibots/scratchpad.md",
                "content": content,
                "chars": content.len(),
            }))
        }
        "write" => {
            let content = args
                .get("content")
                .or_else(|| args.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            std::fs::create_dir_all(&dir)?;
            let capped: String = content.chars().take(24_000).collect();
            std::fs::write(&path, &capped)?;
            Ok(json!({
                "ok": true,
                "action": "write",
                "path": ".geminibots/scratchpad.md",
                "chars": capped.len(),
            }))
        }
        "append" => {
            let note = args
                .get("content")
                .or_else(|| args.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if note.is_empty() {
                return Err(anyhow!("content is required for scratchpad append"));
            }
            std::fs::create_dir_all(&dir)?;
            let mut existing = std::fs::read_to_string(&path).unwrap_or_default();
            if !existing.is_empty() && !existing.ends_with('\n') {
                existing.push('\n');
            }
            existing.push_str(note);
            existing.push('\n');
            if existing.len() > 24_000 {
                let tail_start = existing.len().saturating_sub(24_000);
                existing = existing[tail_start..].to_string();
            }
            std::fs::write(&path, &existing)?;
            Ok(json!({
                "ok": true,
                "action": "append",
                "path": ".geminibots/scratchpad.md",
                "chars": existing.len(),
            }))
        }
        "clear" => {
            if path.exists() {
                std::fs::remove_file(&path)?;
            }
            Ok(json!({ "ok": true, "action": "clear" }))
        }
        other => Err(anyhow!("Unsupported scratchpad action: {other}")),
    }
}

/// H3.8 Auto-detect stack & build/test/lint commands + generate concise AGENTS.md
pub fn detect_workspace_commands(workspace_root: &Path) -> Value {
    let mut stacks: Vec<&'static str> = Vec::new();
    let mut install_cmd: Option<String> = None;
    let mut build_cmd: Option<String> = None;
    let mut test_cmd: Option<String> = None;
    let mut lint_cmd: Option<String> = None;
    let mut typecheck_cmd: Option<String> = None;

    let pkg_path = workspace_root.join("package.json");
    let pkg_mgr = if workspace_root.join("pnpm-lock.yaml").is_file() {
        "pnpm"
    } else if workspace_root.join("yarn.lock").is_file() {
        "yarn"
    } else if workspace_root.join("bun.lockb").is_file() || workspace_root.join("bun.lock").is_file() {
        "bun"
    } else {
        "npm"
    };

    if pkg_path.is_file() {
        stacks.push("Node.js / TypeScript");
        install_cmd = Some(format!("{pkg_mgr} install"));
        if let Ok(raw) = std::fs::read_to_string(&pkg_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(scripts) = v.get("scripts").and_then(|s| s.as_object()) {
                    let run_prefix = if pkg_mgr == "npm" { "npm run" } else { pkg_mgr };
                    if scripts.contains_key("build") {
                        build_cmd = Some(format!("{run_prefix} build"));
                    }
                    if scripts.contains_key("test") {
                        test_cmd = Some(format!("{run_prefix} test"));
                    }
                    if scripts.contains_key("lint") {
                        lint_cmd = Some(format!("{run_prefix} lint"));
                    }
                    if scripts.contains_key("typecheck") {
                        typecheck_cmd = Some(format!("{run_prefix} typecheck"));
                    }
                }
            }
        }
    }

    if workspace_root.join("Cargo.toml").is_file()
        || workspace_root.join("services/runtime/Cargo.toml").is_file()
    {
        stacks.push("Rust / Cargo");
        if build_cmd.is_none() {
            build_cmd = Some("cargo build".to_string());
        }
        if test_cmd.is_none() {
            test_cmd = Some("cargo test".to_string());
        } else {
            test_cmd = Some(format!("{} && cargo test", test_cmd.unwrap()));
        }
    }

    if workspace_root.join("pyproject.toml").is_file()
        || workspace_root.join("requirements.txt").is_file()
    {
        stacks.push("Python");
        if test_cmd.is_none() {
            test_cmd = Some("pytest".to_string());
        }
    }

    if workspace_root.join("go.mod").is_file() {
        stacks.push("Go");
        if test_cmd.is_none() {
            test_cmd = Some("go test ./...".to_string());
        }
    }

    let name = workspace_root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("Workspace");
    let stack_label = if stacks.is_empty() {
        "General".to_string()
    } else {
        stacks.join(" + ")
    };

    let mut md = format!("# {name} — Agent Instructions\n\n- **Detected Stack:** {stack_label}\n");
    if let Some(ref c) = install_cmd {
        md.push_str(&format!("- **Install:** `{c}`\n"));
    }
    if let Some(ref c) = build_cmd {
        md.push_str(&format!("- **Build:** `{c}`\n"));
    }
    if let Some(ref c) = test_cmd {
        md.push_str(&format!("- **Test:** `{c}`\n"));
    }
    if let Some(ref c) = typecheck_cmd {
        md.push_str(&format!("- **Typecheck:** `{c}`\n"));
    }
    if let Some(ref c) = lint_cmd {
        md.push_str(&format!("- **Lint:** `{c}`\n"));
    }
    md.push_str(
        "\n## Working Rules\n- Read relevant files (`read_file_range`) before editing.\n- Run the workspace test/typecheck commands after edits and report exact observed outputs.\n- Keep secrets and `.env` files untracked.\n",
    );

    json!({
        "ok": true,
        "stack": stack_label,
        "package_manager": pkg_mgr,
        "commands": {
            "install": install_cmd,
            "build": build_cmd,
            "test": test_cmd,
            "lint": lint_cmd,
            "typecheck": typecheck_cmd,
        },
        "markdown": md,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use tempfile::tempdir;

    #[test]
    fn tool_search_defers_and_dynamically_unlocks() {
        let all = vec![
            ToolDefinition {
                name: "read_file".into(),
                description: "Read workspace file".into(),
                parameters: json!({}),
            },
            ToolDefinition {
                name: "lsp_query".into(),
                description: "Find references and symbol rename via LSP".into(),
                parameters: json!({}),
            },
            ToolDefinition {
                name: "worktree_race".into(),
                description: "Race multiple patches in isolated git worktrees".into(),
                parameters: json!({}),
            },
        ];
        // Build full mock list > CORE_TOOL_NAMES.len() so deferrals activate
        let mut big_list: Vec<ToolDefinition> = CORE_TOOL_NAMES
            .iter()
            .map(|n| ToolDefinition {
                name: (*n).into(),
                description: "core".into(),
                parameters: json!({}),
            })
            .collect();
        big_list.extend(all.into_iter().skip(1));

        let mut reg = ToolSearchRegistry::new_with_prompt_hints("hello world", &big_list);
        assert!(!reg.is_unlocked("worktree_race"));
        let active_before = reg.active_tools(&big_list, true);
        assert!(!active_before.iter().any(|t| t.name == "worktree_race"));

        let matches = reg.search_and_unlock(&big_list, "worktree", 5);
        assert_eq!(matches[0].name, "worktree_race");
        assert!(reg.is_unlocked("worktree_race"));
        let active_after = reg.active_tools(&big_list, true);
        assert!(active_after.iter().any(|t| t.name == "worktree_race"));
    }

    #[test]
    fn loop_detector_catches_near_duplicate_clicks_and_unchanged_frames() {
        let mut det = LoopDetector::default();
        assert!(det.record_call("computer_use", &json!({"action":"click","x":100,"y":200}), None).is_none());
        assert!(det.record_call("computer_use", &json!({"action":"click","x":104,"y":203}), None).is_none());
        let hit = det.record_call("computer_use", &json!({"action":"click","x":98,"y":204}), None);
        assert_eq!(hit.as_ref().map(|h| h.kind), Some("near_duplicate_click"));

        // Different action or >12px away does not falsely trip
        let mut det2 = LoopDetector::default();
        assert!(det2.record_call("computer_use", &json!({"action":"click","x":100,"y":200}), None).is_none());
        assert!(det2.record_call("computer_use", &json!({"action":"click","x":120,"y":200}), None).is_none());
        assert!(det2.record_call("computer_use", &json!({"action":"right_click","x":100,"y":200}), None).is_none());

        // 3 consecutive unchanged frames trigger intervention; changed frame resets counter
        assert!(det2.record_frame_change(false).is_none());
        assert!(det2.record_frame_change(false).is_none());
        assert!(det2.record_frame_change(true).is_none());
        assert!(det2.record_frame_change(false).is_none());
        assert!(det2.record_frame_change(false).is_none());
        let frame_hit = det2.record_frame_change(false);
        assert_eq!(frame_hit.as_ref().map(|h| h.kind), Some("unchanged_frames"));
    }

    #[test]
    fn dual_form_output_spills_large_logs_to_artifact_and_scratch_file() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("test.db")).unwrap();
        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("INSERT INTO conversations(id, title, created_at, updated_at) VALUES ('c1','T',?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at) VALUES ('b1','bot','Bot','assistant','sys','balanced','[]',1,?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at) VALUES ('r1','c1',NULL,'b1',1,'execute_auto','auto_in_workspace','gemini_studio','m1','g','s',1.0,10,'running',?1)", params![now]).unwrap();
        }
        let mut lines = Vec::new();
        for i in 0..220 {
            if i == 100 {
                lines.push("error[E0308]: mismatched types in src/main.rs:42".to_string());
            } else {
                lines.push(format!("compiling module line number {i} padding_extra_characters_here_0123456789"));
            }
        }
        let raw = lines.join("\n");
        let res = format_dual_form_tool_output(&db, "r1", "tc_1", "terminal_exec", &raw);
        assert!(res.truncated);
        assert!(res.artifact_id.is_some());
        let lp = PathBuf::from(res.log_file_path.as_ref().unwrap());
        assert!(lp.is_file());
        assert!(res.prompt_text.contains("error[E0308]"));
        assert!(res.prompt_text.contains("DUAL-FORM LOG ARTIFACT"));
        let _ = std::fs::remove_file(&lp);
    }

    #[test]
    fn loop_detector_catches_repeats_and_oscillation() {
        let mut ld = LoopDetector::default();
        assert!(ld.record_call("grep_text", &json!({"query":"foo"}), None).is_none());
        assert!(ld.record_call("grep_text", &json!({"query":"foo"}), None).is_none());
        let repeat = ld.record_call("grep_text", &json!({"query":"foo"}), None).unwrap();
        assert_eq!(repeat.kind, "exact_repeat");

        let mut cyc = LoopDetector::default();
        assert!(cyc.record_call("read_file", &json!({"path":"a.rs"}), None).is_none());
        assert!(cyc.record_call("read_file", &json!({"path":"b.rs"}), None).is_none());
        assert!(cyc.record_call("read_file", &json!({"path":"a.rs"}), None).is_none());
        let osc = cyc.record_call("read_file", &json!({"path":"b.rs"}), None).unwrap();
        assert_eq!(osc.kind, "oscillation_cycle");
    }

    #[test]
    fn anti_cheat_flags_deleted_assertions_and_skip_directives() {
        let before = r#"
#[test]
fn handles_valid_input() {
    assert_eq!(1 + 1, 2);
    assert!(true);
    assert_ne!(2, 3);
    assert_eq!("a", "a");
}
"#;
        let after = r#"
#[test]
#[ignore]
fn handles_valid_input() {
    assert!(true);
}
"#;
        let findings = detect_weakened_test_assertions("tests/core_test.rs", before, after);
        assert!(findings.iter().any(|f| f.kind == "assertions_removed"));
        assert!(findings.iter().any(|f| f.kind == "tests_skipped"));
    }

    #[tokio::test]
    async fn bg_shell_start_read_stop_lifecycle() {
        let dir = tempdir().unwrap();
        let mgr = Arc::new(BackgroundShellManager::default());
        #[cfg(windows)]
        let bg_cmd = "cmd /C echo harness_bg_ok";
        #[cfg(not(windows))]
        let bg_cmd = "echo harness_bg_ok";
        let started = mgr
            .handle_tool(
                dir.path(),
                &json!({ "action": "start", "command": bg_cmd }),
            )
            .await
            .unwrap();
        let sid = started.get("shell_id").and_then(|v| v.as_str()).unwrap().to_string();
        let mut out = serde_json::json!({});
        for _ in 0..300 {
            out = mgr
                .handle_tool(dir.path(), &json!({ "action": "output", "shell_id": sid }))
                .await
                .unwrap();
            if out["output"].as_str().unwrap_or("").contains("harness_bg_ok") {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(
            out["output"].as_str().unwrap_or("").contains("harness_bg_ok"),
            "Expected bg_shell output to contain harness_bg_ok, got: {out}"
        );
        let stopped = mgr
            .handle_tool(dir.path(), &json!({ "action": "stop", "shell_id": sid }))
            .await
            .unwrap();
        assert_eq!(stopped["status"], "stopped");
    }

    #[test]
    fn ast_repo_map_and_symbol_search_find_symbols() {
        let dir = tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join("src").join("auth.ts"),
            "export function verifyJwtToken(tok: string): boolean { return tok.length > 0; }\n",
        )
        .unwrap();
        let map = build_repo_map(dir.path(), Some("verifyJwtToken"), 10).unwrap();
        assert!(map["repo_map_text"].as_str().unwrap().contains("verifyJwtToken"));
        let hits = search_symbols_in_workspace(dir.path(), "verifyJwt", 10).unwrap();
        assert_eq!(hits[0].name, "verifyJwtToken");
    }

    #[tokio::test]
    async fn regression_guard_auto_reverts_on_failure() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("val.txt");
        std::fs::write(&target, "good").unwrap();
        let cp = run_regression_guard(
            dir.path(),
            &json!({
                "action": "checkpoint",
                "paths": ["val.txt"]
            }),
        )
        .await
        .unwrap();
        let gid = cp["guard_id"].as_str().unwrap().to_string();

        // Corrupt file then verify with failing check command
        std::fs::write(&target, "broken").unwrap();
        #[cfg(windows)]
        let fail_cmd = "cmd /C exit 1";
        #[cfg(not(windows))]
        let fail_cmd = "false";

        let ver = run_regression_guard(
            dir.path(),
            &json!({
                "action": "verify",
                "guard_id": gid,
                "test_command": fail_cmd,
                "auto_revert": true
            }),
        )
        .await
        .unwrap();
        assert_eq!(ver["regressed"], true);
        assert_eq!(ver["reverted"], true);
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "good");
    }

    #[tokio::test]
    async fn worktree_hypothesis_race_picks_passing_variant() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::write(ws.join("calc.js"), "console.log(1);\n").unwrap();
        // Init minimal git repo with initial commit (generous timeout for loaded CI Windows runners)
        assert_eq!(run_scoped_command(ws, "git init", 25_000, None).await.unwrap().0, 0);
        assert_eq!(run_scoped_command(ws, "git config user.name \"Test\"", 25_000, None).await.unwrap().0, 0);
        assert_eq!(run_scoped_command(ws, "git config user.email \"t@example.com\"", 25_000, None).await.unwrap().0, 0);
        assert_eq!(run_scoped_command(ws, "git add calc.js", 25_000, None).await.unwrap().0, 0);
        assert_eq!(run_scoped_command(ws, "git commit -m \"init\"", 25_000, None).await.unwrap().0, 0);

        let res = run_worktree_hypothesis_race(
            ws,
            &json!({
                "verify_command": "node -e \"process.exit(require('fs').readFileSync('calc.js','utf8').includes('42') ? 0 : 1)\"",
                "apply_winner": true,
                "hypotheses": [
                    {
                        "name": "wrong_branch",
                        "edits": [{ "path": "calc.js", "content": "console.log(99);\n" }]
                    },
                    {
                        "name": "right_branch",
                        "edits": [{ "path": "calc.js", "content": "console.log(42);\n" }]
                    }
                ]
            }),
        )
        .await
        .unwrap();

        assert_eq!(res["winner"], "right_branch");
        assert_eq!(res["applied_winner"], true);
        assert!(std::fs::read_to_string(ws.join("calc.js")).unwrap().contains("42"));
    }

    #[test]
    fn self_improvement_feedback_promote_and_evolution_flow() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("test.db")).unwrap();
        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at) VALUES ('b1','coder','Coder','coder','Base prompt','balanced','[]',1,?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO conversations(id, title, created_at, updated_at) VALUES ('c1','T',?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at) VALUES ('r1','c1',NULL,'b1',1,'execute_auto','auto_in_workspace','gemini_studio','m1','fix bug','s',1.0,10,'completed',?1)", params![now]).unwrap();
            conn.execute("INSERT INTO messages(id, conversation_id, role, bot_id, content, created_at) VALUES ('m1','c1','assistant','b1','Done',?1)", params![now]).unwrap();
        }

        let fb = record_message_feedback(&db, "m1", "down", Some("always run cargo check"), None).unwrap();
        assert_eq!(fb["vote"], "down");
        let inst_id = fb["instinct"]["id"].as_str().unwrap().to_string();

        let skill_res = promote_instinct_to_skill(&db, &inst_id, dir.path(), None).unwrap();
        assert!(PathBuf::from(skill_res["skill_path"].as_str().unwrap()).is_file());

        let evo = build_bot_evolution_proposal(&db, "b1", None).unwrap();
        assert_eq!(evo["has_changes"], true);
        let proposed = evo["proposed_prompt"].as_str().unwrap();
        assert!(proposed.contains("always run cargo check"));

        let applied = apply_bot_evolution_proposal(&db, "b1", proposed).unwrap();
        assert_eq!(applied["ok"], true);
    }

    #[tokio::test]
    async fn h3_scratchpad_git_exclude_post_edit_sensor_and_bootstrap_work() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::create_dir_all(ws.join(".git/info")).unwrap();
        std::fs::write(
            ws.join("package.json"),
            r#"{"name":"demo-app","scripts":{"build":"vite build","test":"vitest run"}}"#,
        )
        .unwrap();
        std::fs::write(ws.join("bad.json"), "{ invalid json").unwrap();

        // H3.4 Fast post-edit sensor catches broken JSON immediately
        let sensor_warn = run_fast_post_edit_check(ws, Path::new("bad.json")).await.unwrap();
        assert!(sensor_warn.contains("JSON syntax"));
        let sensor_ok = run_fast_post_edit_check(ws, Path::new("package.json")).await.unwrap();
        assert!(sensor_ok.contains("JSON syntax OK"));

        // H3.5 Scratchpad + git exclude
        handle_scratchpad_tool(ws, &json!({ "action": "write", "content": "Decision A: keep API backwards compatible." })).unwrap();
        handle_scratchpad_tool(ws, &json!({ "action": "append", "content": "Decision B: use Vitest." })).unwrap();
        let txt = read_workspace_scratchpad(ws).unwrap();
        assert!(txt.contains("Decision A"));
        assert!(txt.contains("Decision B"));
        let exclude = std::fs::read_to_string(ws.join(".git/info/exclude")).unwrap();
        assert!(exclude.contains(".geminibots/"));

        // H3.8 Bootstrap project command detection
        let info = detect_workspace_commands(ws);
        assert_eq!(info["commands"]["build"], "npm run build");
        assert_eq!(info["commands"]["test"], "npm run test");
        assert!(info["markdown"].as_str().unwrap().contains("Node.js / TypeScript"));
    }
}
