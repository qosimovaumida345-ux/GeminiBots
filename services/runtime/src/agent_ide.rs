use crate::checkpoints::record_runtime_write;
use crate::ci_diagnostics::{
    detect_github_repo, diagnose_ci_run, extract_ci_error_lines_and_hints, fetch_ci_runs,
    scan_local_workflows, WorkspaceErrorHint,
};
use crate::cloud_sync::load_cloud_run_links;
use crate::db::Database;
use crate::engine::{list_listening_ports_os, RunManager};
use crate::harness::normalize_workspace_scope;
use crate::security::{resolve_within_workspace, scrub_child_env, sha256_bytes};
use anyhow::{anyhow, Result};
use base64::Engine as _;
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::time::Instant;
use tokio::process::Command as TokioCommand;
use tokio::task::JoinSet;

// ============================================================================
// 1. Structured Workspace Artifacts & Plan Approval Records
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceArtifactRecord {
    pub id: String,
    pub conversation_id: Option<String>,
    pub run_id: Option<String>,
    pub workspace_scope: String,
    pub artifact_type: String,
    pub title: String,
    pub summary: String,
    pub content_md: String,
    pub status: String,
    pub request_feedback: bool,
    pub feedback_note: Option<String>,
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "artifact".to_string()
    } else {
        trimmed
    }
}

fn maybe_mirror_artifact_to_workspace(
    workspace_root: Option<&Path>,
    artifact_id: &str,
    title: &str,
    content_md: &str,
) {
    let Some(ws) = workspace_root else {
        return;
    };
    if !ws.exists() {
        return;
    }
    let rel = format!(
        ".gemini-bots/artifacts/{}-{}.md",
        sanitize_slug(title),
        artifact_id.chars().take(12).collect::<String>()
    );
    if let Ok(abs) = resolve_within_workspace(ws, &rel) {
        if let Some(parent) = abs.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if std::fs::write(&abs, content_md).is_ok() {
            record_runtime_write(ws, &abs);
        }
    }
}

pub fn create_workspace_artifact(
    db: &Database,
    workspace_root: Option<&Path>,
    conversation_id: Option<&str>,
    run_id: Option<&str>,
    artifact_type: &str,
    title: &str,
    summary: &str,
    content_md: &str,
    request_feedback: bool,
    mirror_to_workspace: bool,
) -> Result<WorkspaceArtifactRecord> {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        return Err(anyhow!("Artifact title cannot be empty"));
    }
    if content_md.trim().is_empty() {
        return Err(anyhow!("Artifact content_md cannot be empty"));
    }
    let clean_type = match artifact_type.trim().to_ascii_lowercase().as_str() {
        "plan" | "implementation_plan" => "plan",
        "walkthrough" => "walkthrough",
        "task" => "task",
        "spec" => "spec",
        _ => "report",
    }
    .to_string();
    let scope = normalize_workspace_scope(workspace_root.and_then(|p| p.to_str()));
    let id = format!("art_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let now = Utc::now().to_rfc3339();
    let status = if request_feedback {
        "pending_review".to_string()
    } else {
        "draft".to_string()
    };

    let rec = WorkspaceArtifactRecord {
        id: id.clone(),
        conversation_id: conversation_id.map(str::trim).filter(|s| !s.is_empty()).map(String::from),
        run_id: run_id.map(str::trim).filter(|s| !s.is_empty()).map(String::from),
        workspace_scope: scope.clone(),
        artifact_type: clean_type,
        title: clean_title.to_string(),
        summary: summary.trim().to_string(),
        content_md: content_md.to_string(),
        status: status.clone(),
        request_feedback,
        feedback_note: None,
        version: 1,
        created_at: now.clone(),
        updated_at: now.clone(),
    };

    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO workspace_artifacts(
                id, conversation_id, run_id, workspace_scope, artifact_type, title, summary,
                content_md, status, request_feedback, feedback_note, version, created_at, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
            params![
                rec.id,
                rec.conversation_id,
                rec.run_id,
                rec.workspace_scope,
                rec.artifact_type,
                rec.title,
                rec.summary,
                rec.content_md,
                rec.status,
                if rec.request_feedback { 1 } else { 0 },
                rec.feedback_note,
                rec.version,
                rec.created_at,
                rec.updated_at,
            ],
        )?;
    }

    if mirror_to_workspace {
        maybe_mirror_artifact_to_workspace(workspace_root, &rec.id, &rec.title, &rec.content_md);
    }

    Ok(rec)
}

pub fn update_workspace_artifact(
    db: &Database,
    workspace_root: Option<&Path>,
    artifact_id: &str,
    title: Option<&str>,
    summary: Option<&str>,
    content_md: &str,
    request_feedback: Option<bool>,
    mirror_to_workspace: bool,
) -> Result<WorkspaceArtifactRecord> {
    if content_md.trim().is_empty() {
        return Err(anyhow!("Updated artifact content_md cannot be empty"));
    }
    let existing = get_workspace_artifact(db, artifact_id)?
        .ok_or_else(|| anyhow!("Workspace artifact '{}' not found", artifact_id))?;
    let next_req_fb = request_feedback.unwrap_or(existing.request_feedback);
    let next_status = if next_req_fb {
        "pending_review".to_string()
    } else if existing.status == "pending_review" {
        "draft".to_string()
    } else {
        existing.status.clone()
    };
    let next_title = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&existing.title)
        .to_string();
    let next_summary = summary
        .map(|s| s.trim().to_string())
        .unwrap_or(existing.summary.clone());
    let next_version = existing.version + 1;
    let now = Utc::now().to_rfc3339();

    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "UPDATE workspace_artifacts
             SET title=?2, summary=?3, content_md=?4, status=?5, request_feedback=?6,
                 version=?7, updated_at=?8
             WHERE id=?1",
            params![
                artifact_id,
                next_title,
                next_summary,
                content_md,
                next_status,
                if next_req_fb { 1 } else { 0 },
                next_version,
                now,
            ],
        )?;
    }

    let updated = get_workspace_artifact(db, artifact_id)?
        .ok_or_else(|| anyhow!("Failed to reload artifact '{}'", artifact_id))?;
    if mirror_to_workspace {
        maybe_mirror_artifact_to_workspace(workspace_root, &updated.id, &updated.title, &updated.content_md);
    }
    Ok(updated)
}

fn map_artifact_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceArtifactRecord> {
    Ok(WorkspaceArtifactRecord {
        id: r.get(0)?,
        conversation_id: r.get(1)?,
        run_id: r.get(2)?,
        workspace_scope: r.get(3)?,
        artifact_type: r.get(4)?,
        title: r.get(5)?,
        summary: r.get(6)?,
        content_md: r.get(7)?,
        status: r.get(8)?,
        request_feedback: r.get::<_, i64>(9)? != 0,
        feedback_note: r.get(10)?,
        version: r.get(11)?,
        created_at: r.get(12)?,
        updated_at: r.get(13)?,
    })
}

pub fn get_workspace_artifact(db: &Database, artifact_id: &str) -> Result<Option<WorkspaceArtifactRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT id, conversation_id, run_id, workspace_scope, artifact_type, title, summary,
                content_md, status, request_feedback, feedback_note, version, created_at, updated_at
         FROM workspace_artifacts WHERE id = ?1 LIMIT 1",
    )?;
    let mut rows = stmt.query_map(params![artifact_id], map_artifact_row)?;
    match rows.next() {
        Some(Ok(rec)) => Ok(Some(rec)),
        Some(Err(e)) => Err(e.into()),
        None => Ok(None),
    }
}

pub fn list_workspace_artifacts(
    db: &Database,
    workspace_root: Option<&str>,
    conversation_id: Option<&str>,
    limit: usize,
) -> Result<Vec<WorkspaceArtifactRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let cap = limit.clamp(1, 200) as i64;
    let out = if let Some(cid) = conversation_id.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn.prepare(
            "SELECT id, conversation_id, run_id, workspace_scope, artifact_type, title, summary,
                    content_md, status, request_feedback, feedback_note, version, created_at, updated_at
             FROM workspace_artifacts WHERE conversation_id = ?1
             ORDER BY updated_at DESC LIMIT ?2",
        )?;
        let rows: Vec<_> = stmt
            .query_map(params![cid, cap], map_artifact_row)?
            .filter_map(|r| r.ok())
            .collect();
        rows
    } else if let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        let scope = normalize_workspace_scope(Some(ws));
        let mut stmt = conn.prepare(
            "SELECT id, conversation_id, run_id, workspace_scope, artifact_type, title, summary,
                    content_md, status, request_feedback, feedback_note, version, created_at, updated_at
             FROM workspace_artifacts WHERE LOWER(workspace_scope) = LOWER(?1) OR workspace_scope = 'global'
             ORDER BY updated_at DESC LIMIT ?2",
        )?;
        let rows: Vec<_> = stmt
            .query_map(params![scope, cap], map_artifact_row)?
            .filter_map(|r| r.ok())
            .collect();
        rows
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, conversation_id, run_id, workspace_scope, artifact_type, title, summary,
                    content_md, status, request_feedback, feedback_note, version, created_at, updated_at
             FROM workspace_artifacts ORDER BY updated_at DESC LIMIT ?1",
        )?;
        let rows: Vec<_> = stmt
            .query_map(params![cap], map_artifact_row)?
            .filter_map(|r| r.ok())
            .collect();
        rows
    };
    Ok(out)
}

pub fn review_workspace_artifact(
    db: &Database,
    artifact_id: &str,
    decision: &str,
    note: Option<&str>,
) -> Result<WorkspaceArtifactRecord> {
    let next_status = match decision.trim().to_ascii_lowercase().as_str() {
        "approve" | "approved" | "proceed" => "approved",
        "request_changes" | "changes_requested" | "reject" | "rejected" => "changes_requested",
        other => return Err(anyhow!("Invalid artifact review decision '{other}'")),
    };
    let clean_note = note.map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    let now = Utc::now().to_rfc3339();
    let changed = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "UPDATE workspace_artifacts
             SET status=?2, feedback_note=?3, request_feedback=0, updated_at=?4
             WHERE id=?1",
            params![artifact_id, next_status, clean_note, now],
        )?
    };
    if changed == 0 {
        return Err(anyhow!("Workspace artifact '{}' not found", artifact_id));
    }
    get_workspace_artifact(db, artifact_id)?
        .ok_or_else(|| anyhow!("Workspace artifact '{}' not found", artifact_id))
}

// ============================================================================
// 8. Persistent Workspace Knowledge & AGENTS.md Distiller
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceKnowledgeRecord {
    pub id: String,
    pub workspace_scope: String,
    pub category: String,
    pub title: String,
    pub content: String,
    pub tags: Vec<String>,
    pub source_run_id: Option<String>,
    pub confidence: f64,
    pub usage_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

fn map_knowledge_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceKnowledgeRecord> {
    let tags_raw: String = r.get(5)?;
    let tags: Vec<String> = serde_json::from_str(&tags_raw).unwrap_or_default();
    Ok(WorkspaceKnowledgeRecord {
        id: r.get(0)?,
        workspace_scope: r.get(1)?,
        category: r.get(2)?,
        title: r.get(3)?,
        content: r.get(4)?,
        tags,
        source_run_id: r.get(6)?,
        confidence: r.get(7)?,
        usage_count: r.get(8)?,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
    })
}

pub fn save_knowledge(
    db: &Database,
    workspace_root: Option<&str>,
    category: &str,
    title: &str,
    content: &str,
    tags: &[String],
    source_run_id: Option<&str>,
    confidence: Option<f64>,
) -> Result<WorkspaceKnowledgeRecord> {
    let clean_title = title.trim();
    let clean_content = content.trim();
    if clean_title.is_empty() || clean_content.is_empty() {
        return Err(anyhow!("Knowledge title and content are required"));
    }
    let scope = normalize_workspace_scope(workspace_root);
    let clean_cat = match category.trim().to_ascii_lowercase().as_str() {
        "architecture" | "convention" | "pitfall" | "command" | "decision" => category.trim().to_ascii_lowercase(),
        _ => "convention".to_string(),
    };
    let clean_tags: Vec<String> = tags
        .iter()
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .take(12)
        .collect();
    let tags_json = serde_json::to_string(&clean_tags).unwrap_or_else(|_| "[]".into());
    let conf = confidence.unwrap_or(0.85).clamp(0.1, 1.0);
    let now = Utc::now().to_rfc3339();
    let new_id = format!("know_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);

    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO workspace_knowledge(
                id, workspace_scope, category, title, content, tags_json, source_run_id,
                confidence, usage_count, created_at, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,0,?9,?9)
            ON CONFLICT(workspace_scope, title) DO UPDATE SET
                category = excluded.category,
                content = excluded.content,
                tags_json = excluded.tags_json,
                source_run_id = COALESCE(excluded.source_run_id, workspace_knowledge.source_run_id),
                confidence = excluded.confidence,
                updated_at = excluded.updated_at",
            params![
                new_id,
                scope,
                clean_cat,
                clean_title,
                clean_content,
                tags_json,
                source_run_id.map(String::from),
                conf,
                now,
            ],
        )?;
    }

    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT id, workspace_scope, category, title, content, tags_json, source_run_id,
                confidence, usage_count, created_at, updated_at
         FROM workspace_knowledge WHERE workspace_scope = ?1 AND title = ?2 LIMIT 1",
    )?;
    let rec = stmt.query_row(params![scope, clean_title], map_knowledge_row)?;
    Ok(rec)
}

pub fn list_knowledge(
    db: &Database,
    workspace_root: Option<&str>,
    limit: usize,
) -> Result<Vec<WorkspaceKnowledgeRecord>> {
    let scope = normalize_workspace_scope(workspace_root);
    let cap = limit.clamp(1, 200) as i64;
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT id, workspace_scope, category, title, content, tags_json, source_run_id,
                confidence, usage_count, created_at, updated_at
         FROM workspace_knowledge
         WHERE LOWER(workspace_scope) = LOWER(?1) OR workspace_scope = 'global'
         ORDER BY CASE WHEN LOWER(workspace_scope) = LOWER(?1) THEN 0 ELSE 1 END,
                  confidence DESC, usage_count DESC, updated_at DESC
         LIMIT ?2",
    )?;
    let list = stmt
        .query_map(params![scope, cap], map_knowledge_row)?
        .filter_map(|r| r.ok())
        .collect();
    Ok(list)
}

pub fn search_knowledge(
    db: &Database,
    workspace_root: Option<&str>,
    query: &str,
    limit: usize,
) -> Result<Vec<WorkspaceKnowledgeRecord>> {
    let all = list_knowledge(db, workspace_root, 200)?;
    let q_lower = query.trim().to_ascii_lowercase();
    if q_lower.is_empty() {
        return Ok(all.into_iter().take(limit.clamp(1, 50)).collect());
    }
    let terms: Vec<&str> = q_lower.split_whitespace().filter(|s| s.len() >= 2).collect();
    let mut scored: Vec<(i32, WorkspaceKnowledgeRecord)> = Vec::new();
    for rec in all {
        let hay_title = rec.title.to_ascii_lowercase();
        let hay_body = rec.content.to_ascii_lowercase();
        let hay_tags = rec.tags.join(" ").to_ascii_lowercase();
        let mut score = 0i32;
        if hay_title.contains(&q_lower) {
            score += 40;
        }
        if hay_body.contains(&q_lower) {
            score += 20;
        }
        for term in &terms {
            if hay_title.contains(term) {
                score += 12;
            }
            if hay_tags.contains(term) {
                score += 10;
            }
            if hay_body.contains(term) {
                score += 6;
            }
        }
        if score > 0 {
            score += (rec.confidence * 10.0) as i32;
            scored.push((score, rec));
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0));
    let matched: Vec<WorkspaceKnowledgeRecord> = scored
        .into_iter()
        .take(limit.clamp(1, 50))
        .map(|(_, r)| r)
        .collect();

    if !matched.is_empty() {
        if let Ok(conn) = db.conn.lock() {
            for r in &matched {
                let _ = conn.execute(
                    "UPDATE workspace_knowledge SET usage_count = usage_count + 1 WHERE id = ?1",
                    params![r.id],
                );
            }
        }
    }
    Ok(matched)
}

pub fn delete_knowledge(db: &Database, knowledge_id: &str) -> Result<bool> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let changed = conn.execute("DELETE FROM workspace_knowledge WHERE id = ?1", params![knowledge_id])?;
    Ok(changed > 0)
}

pub fn format_knowledge_prompt_section(db: &Database, workspace_root: Option<&str>) -> String {
    let Ok(items) = list_knowledge(db, workspace_root, 8) else {
        return String::new();
    };
    if items.is_empty() {
        return String::new();
    }
    let mut lines = vec![
        "Persistent Workspace Knowledge & Learned Conventions (use this facts base automatically):".to_string(),
    ];
    for item in items {
        let preview = item.content.replace('\n', " ");
        let short = if preview.chars().count() > 260 {
            format!("{}...", preview.chars().take(260).collect::<String>())
        } else {
            preview
        };
        lines.push(format!("- [{}] {}: {}", item.category, item.title, short));
    }
    lines.join("\n")
}

pub fn distill_agents_md(
    db: &Database,
    workspace_root: &Path,
) -> Result<Value> {
    let ws_str = workspace_root.to_string_lossy().to_string();
    let entries = list_knowledge(db, Some(&ws_str), 40)?;
    let target = resolve_within_workspace(workspace_root, "AGENTS.md")?;

    let start_marker = "<!-- GEMINI_BOTS_KNOWLEDGE_START -->";
    let end_marker = "<!-- GEMINI_BOTS_KNOWLEDGE_END -->";

    let mut section = String::new();
    section.push_str(start_marker);
    section.push_str("\n## Learned Project Knowledge (Gemini Bots Studio)\n\n");
    if entries.is_empty() {
        section.push_str("_No distilled entries saved yet._\n");
    } else {
        for rec in &entries {
            let tag_str = if rec.tags.is_empty() {
                String::new()
            } else {
                format!(" `#{}`", rec.tags.join("` `#"))
            };
            section.push_str(&format!(
                "- **[{}] {}**{} — {}\n",
                rec.category,
                rec.title,
                tag_str,
                rec.content.trim().replace("\r\n", "\n").replace('\n', " ")
            ));
        }
    }
    section.push_str(end_marker);

    let existing = if target.exists() {
        std::fs::read_to_string(&target)?
    } else {
        "# Project Agent Instructions\n\n".to_string()
    };

    let updated = if let (Some(s_idx), Some(e_idx)) = (existing.find(start_marker), existing.find(end_marker)) {
        if e_idx >= s_idx {
            let after = &existing[e_idx + end_marker.len()..];
            format!("{}{}{}", &existing[..s_idx], section, after)
        } else {
            format!("{}\n\n{}\n", existing.trim_end(), section)
        }
    } else {
        format!("{}\n\n{}\n", existing.trim_end(), section)
    };

    std::fs::write(&target, updated.as_bytes())?;
    record_runtime_write(workspace_root, &target);

    Ok(json!({
        "ok": true,
        "path": "AGENTS.md",
        "entries_written": entries.len(),
        "bytes": updated.len(),
    }))
}

// ============================================================================
// 6. Codebase Workflow Orchestrator (`run_workflow`)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowStageSpec {
    pub id: Option<String>,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub parallel: bool,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowRunRecord {
    pub id: String,
    pub run_id: Option<String>,
    pub workspace_scope: String,
    pub name: String,
    pub language: String,
    pub status: String,
    pub steps_json: Value,
    pub result_json: Value,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: i64,
    pub created_at: String,
    pub updated_at: String,
}

async fn run_workflow_subprocess(
    workspace_root: &Path,
    program: &str,
    args: &[String],
    extra_env: &[(&str, String)],
    timeout_ms: u64,
) -> Result<(i32, String, String, bool)> {
    let mut cmd = TokioCommand::new(program);
    cmd.args(args)
        .current_dir(workspace_root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd.env_clear();
    cmd.envs(scrub_child_env(&std::collections::BTreeMap::new()));
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    let child = cmd
        .spawn()
        .map_err(|e| anyhow!("Failed to launch '{program}': {e}"))?;
    #[cfg(windows)]
    let _job_guard = child.id().and_then(crate::tools::attach_to_kill_on_close_job);

    let wait_dur = std::time::Duration::from_millis(timeout_ms.clamp(500, 180_000));
    match tokio::time::timeout(wait_dur, child.wait_with_output()).await {
        Ok(res) => {
            let out = res?;
            let stdout = String::from_utf8_lossy(&out.stdout)
                .chars()
                .take(32_000)
                .collect();
            let stderr = String::from_utf8_lossy(&out.stderr)
                .chars()
                .take(16_000)
                .collect();
            Ok((out.status.code().unwrap_or(1), stdout, stderr, false))
        }
        Err(_) => {
            Ok((
                -1,
                String::new(),
                format!("Workflow stage timed out after {timeout_ms}ms"),
                true,
            ))
        }
    }
}

pub async fn execute_codebase_workflow(
    db: &Database,
    workspace_root: &Path,
    run_id: Option<&str>,
    args: &Value,
) -> Result<WorkflowRunRecord> {
    let wf_id = format!("wf_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let name = args
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Workflow Run")
        .to_string();
    let scope = normalize_workspace_scope(workspace_root.to_str());
    let now = Utc::now().to_rfc3339();
    let timeout_ms = args
        .get("timeout_ms")
        .and_then(|v| v.as_u64())
        .unwrap_or(45_000)
        .clamp(1_000, 180_000);

    let stages_opt: Vec<WorkflowStageSpec> = args
        .get("stages")
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let script_opt = args
        .get("script")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let language = if script_opt.is_some() {
        args.get("language")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("node")
            .to_ascii_lowercase()
    } else {
        "stages".to_string()
    };

    if stages_opt.is_empty() && script_opt.is_none() {
        return Err(anyhow!(
            "run_workflow requires either a non-empty 'stages' array or 'script'"
        ));
    }

    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO workflow_runs(
                id, run_id, workspace_scope, name, language, status, steps_json,
                result_json, stdout, stderr, duration_ms, created_at, updated_at
             ) VALUES (?1,?2,?3,?4,?5,'running','[]','{}','','',0,?6,?6)",
            params![
                wf_id,
                run_id.map(String::from),
                scope,
                name,
                language,
                now,
            ],
        )?;
    }

    let started = Instant::now();
    let mut final_ok = true;
    let mut stage_results: Vec<Value> = Vec::new();
    let mut agg_stdout = String::new();
    let mut agg_stderr = String::new();
    let mut parsed_result = json!({});

    if let Some(script_body) = script_opt {
        let ext = match language.as_str() {
            "python" | "py" => "py",
            "node" | "js" | "mjs" => "mjs",
            other => {
                return Err(anyhow!(
                    "Unsupported script workflow language '{other}'. Use 'node' or 'python', or use 'stages'."
                ))
            }
        };
        let rel_dir = ".gemini-bots/workflows";
        let rel_script = format!("{rel_dir}/{wf_id}.{ext}");
        let abs_script = resolve_within_workspace(workspace_root, &rel_script)?;
        if let Some(p) = abs_script.parent() {
            std::fs::create_dir_all(p)?;
        }
        std::fs::write(&abs_script, script_body.as_bytes())?;
        let inputs_json = args
            .get("inputs")
            .cloned()
            .unwrap_or_else(|| json!({}))
            .to_string();
        let prog = if ext == "py" { "python" } else { "node" };
        let run_res = run_workflow_subprocess(
            workspace_root,
            prog,
            &[abs_script.to_string_lossy().to_string()],
            &[
                ("WORKFLOW_WORKSPACE", workspace_root.to_string_lossy().to_string()),
                ("WORKFLOW_INPUTS_JSON", inputs_json),
            ],
            timeout_ms,
        )
        .await;
        let _ = std::fs::remove_file(&abs_script);

        match run_res {
            Ok((code, out, err, timed_out)) => {
                final_ok = code == 0 && !timed_out;
                agg_stdout = out;
                agg_stderr = err;
                if let Some(last_json) = agg_stdout
                    .lines()
                    .rev()
                    .find_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
                {
                    parsed_result = last_json;
                } else {
                    parsed_result = json!({ "exit_code": code, "timed_out": timed_out });
                }
                stage_results.push(json!({
                    "name": name,
                    "ok": final_ok,
                    "exit_code": code,
                    "timed_out": timed_out,
                }));
            }
            Err(e) => {
                final_ok = false;
                agg_stderr = e.to_string();
                parsed_result = json!({ "error": agg_stderr });
            }
        }
    } else {
        let mut idx = 0usize;
        while idx < stages_opt.len() {
            if stages_opt[idx].parallel {
                let mut batch: Vec<(usize, WorkflowStageSpec)> = Vec::new();
                while idx < stages_opt.len() && stages_opt[idx].parallel && batch.len() < 6 {
                    batch.push((idx, stages_opt[idx].clone()));
                    idx += 1;
                }
                let ctx_json = serde_json::to_string(&stage_results).unwrap_or_else(|_| "[]".into());
                let mut set = JoinSet::new();
                for (stage_idx, st) in batch {
                    let ws = workspace_root.to_path_buf();
                    let ctx_copy = ctx_json.clone();
                    let st_timeout = st.timeout_ms.unwrap_or(timeout_ms);
                    set.spawn(async move {
                        let res = execute_stage_spec(&ws, &st, &ctx_copy, st_timeout).await;
                        (stage_idx, st, res)
                    });
                }
                let mut batch_out: Vec<(usize, Value)> = Vec::new();
                while let Some(joined) = set.join_next().await {
                    if let Ok((stage_idx, st, res)) = joined {
                        let (st_ok, item_val, so, se) = normalize_stage_outcome(&st, res);
                        if !st_ok {
                            final_ok = false;
                        }
                        if !so.is_empty() {
                            agg_stdout.push_str(&format!("[{}]\n{}\n", st.name, so));
                        }
                        if !se.is_empty() {
                            agg_stderr.push_str(&format!("[{}]\n{}\n", st.name, se));
                        }
                        batch_out.push((stage_idx, item_val));
                    }
                }
                batch_out.sort_by_key(|(i, _)| *i);
                for (_, val) in batch_out {
                    stage_results.push(val);
                }
            } else {
                let st = stages_opt[idx].clone();
                idx += 1;
                let ctx_json = serde_json::to_string(&stage_results).unwrap_or_else(|_| "[]".into());
                let st_timeout = st.timeout_ms.unwrap_or(timeout_ms);
                let res = execute_stage_spec(workspace_root, &st, &ctx_json, st_timeout).await;
                let (st_ok, item_val, so, se) = normalize_stage_outcome(&st, res);
                if !st_ok {
                    final_ok = false;
                }
                if !so.is_empty() {
                    agg_stdout.push_str(&format!("[{}]\n{}\n", st.name, so));
                }
                if !se.is_empty() {
                    agg_stderr.push_str(&format!("[{}]\n{}\n", st.name, se));
                }
                stage_results.push(item_val);
            }
        }
        parsed_result = json!({
            "ok": final_ok,
            "total_stages": stage_results.len(),
            "stages": stage_results,
        });
    }

    let duration_ms = started.elapsed().as_millis() as i64;
    let status = if final_ok { "completed" } else { "failed" }.to_string();
    let ended = Utc::now().to_rfc3339();
    let rec = WorkflowRunRecord {
        id: wf_id.clone(),
        run_id: run_id.map(String::from),
        workspace_scope: scope,
        name,
        language,
        status: status.clone(),
        steps_json: json!(stage_results),
        result_json: parsed_result,
        stdout: agg_stdout.chars().take(24_000).collect(),
        stderr: agg_stderr.chars().take(12_000).collect(),
        duration_ms,
        created_at: now,
        updated_at: ended.clone(),
    };

    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "UPDATE workflow_runs
             SET status=?2, steps_json=?3, result_json=?4, stdout=?5, stderr=?6,
                 duration_ms=?7, updated_at=?8
             WHERE id=?1",
            params![
                rec.id,
                rec.status,
                rec.steps_json.to_string(),
                rec.result_json.to_string(),
                rec.stdout,
                rec.stderr,
                rec.duration_ms,
                rec.updated_at,
            ],
        )?;
    }

    Ok(rec)
}

async fn execute_stage_spec(
    workspace_root: &Path,
    stage: &WorkflowStageSpec,
    context_json: &str,
    timeout_ms: u64,
) -> Result<(i32, String, String, bool)> {
    let env_pairs = [
        ("GEMINI_WORKFLOW_CONTEXT_JSON", context_json.to_string()),
        ("WORKFLOW_WORKSPACE", workspace_root.to_string_lossy().to_string()),
    ];
    if stage.args.is_empty() && cfg!(windows) {
        run_workflow_subprocess(
            workspace_root,
            "cmd",
            &["/C".to_string(), stage.command.clone()],
            &env_pairs,
            timeout_ms,
        )
        .await
    } else if stage.args.is_empty() {
        run_workflow_subprocess(
            workspace_root,
            "sh",
            &["-lc".to_string(), stage.command.clone()],
            &env_pairs,
            timeout_ms,
        )
        .await
    } else {
        run_workflow_subprocess(
            workspace_root,
            &stage.command,
            &stage.args,
            &env_pairs,
            timeout_ms,
        )
        .await
    }
}

fn normalize_stage_outcome(
    stage: &WorkflowStageSpec,
    res: Result<(i32, String, String, bool)>,
) -> (bool, Value, String, String) {
    match res {
        Ok((code, so, se, timed_out)) => {
            let ok = code == 0 && !timed_out;
            let val = json!({
                "id": stage.id.clone().unwrap_or_else(|| sanitize_slug(&stage.name)),
                "name": stage.name,
                "parallel": stage.parallel,
                "ok": ok,
                "exit_code": code,
                "timed_out": timed_out,
                "stdout_preview": so.chars().take(1200).collect::<String>(),
                "stderr_preview": se.chars().take(800).collect::<String>(),
            });
            (ok, val, so, se)
        }
        Err(e) => {
            let err_str = e.to_string();
            let val = json!({
                "id": stage.id.clone().unwrap_or_else(|| sanitize_slug(&stage.name)),
                "name": stage.name,
                "parallel": stage.parallel,
                "ok": false,
                "exit_code": -1,
                "error": err_str,
            });
            (false, val, String::new(), err_str)
        }
    }
}

pub fn list_workflow_runs(
    db: &Database,
    workspace_root: Option<&str>,
    limit: usize,
) -> Result<Vec<WorkflowRunRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let cap = limit.clamp(1, 100) as i64;
    let scope_opt = workspace_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| normalize_workspace_scope(Some(s)));
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<WorkflowRunRecord> {
        let steps_raw: String = r.get(6)?;
        let result_raw: String = r.get(7)?;
        Ok(WorkflowRunRecord {
            id: r.get(0)?,
            run_id: r.get(1)?,
            workspace_scope: r.get(2)?,
            name: r.get(3)?,
            language: r.get(4)?,
            status: r.get(5)?,
            steps_json: serde_json::from_str(&steps_raw).unwrap_or_else(|_| json!([])),
            result_json: serde_json::from_str(&result_raw).unwrap_or_else(|_| json!({})),
            stdout: r.get(8)?,
            stderr: r.get(9)?,
            duration_ms: r.get(10)?,
            created_at: r.get(11)?,
            updated_at: r.get(12)?,
        })
    };
    let rows = if let Some(scope) = scope_opt {
        let mut stmt = conn.prepare(
            "SELECT id, run_id, workspace_scope, name, language, status, steps_json,
                    result_json, stdout, stderr, duration_ms, created_at, updated_at
             FROM workflow_runs
             WHERE LOWER(workspace_scope) = LOWER(?1) OR workspace_scope = 'global'
             ORDER BY created_at DESC LIMIT ?2",
        )?;
        let out: Vec<_> = stmt
            .query_map(params![scope, cap], map_row)?
            .filter_map(|r| r.ok())
            .collect();
        out
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, run_id, workspace_scope, name, language, status, steps_json,
                    result_json, stdout, stderr, duration_ms, created_at, updated_at
             FROM workflow_runs ORDER BY created_at DESC LIMIT ?1",
        )?;
        let out: Vec<_> = stmt
            .query_map(params![cap], map_row)?
            .filter_map(|r| r.ok())
            .collect();
        out
    };
    Ok(rows)
}

// ============================================================================
// 9. Multimodal Visual & Media Inspector (`inspect_media`)
// ============================================================================

fn parse_png_dims(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" && &bytes[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return Some((w, h));
    }
    None
}

fn parse_gif_dims(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 10 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        return Some((w, h));
    }
    None
}

fn parse_bmp_dims(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 26 && &bytes[0..2] == b"BM" {
        let w = i32::from_le_bytes([bytes[18], bytes[19], bytes[20], bytes[21]]).unsigned_abs();
        let h = i32::from_le_bytes([bytes[22], bytes[23], bytes[24], bytes[25]]).unsigned_abs();
        return Some((w, h));
    }
    None
}

fn parse_jpeg_dims(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut i = 2usize;
    while i + 4 < bytes.len() {
        if bytes[i] != 0xFF {
            i += 1;
            continue;
        }
        let marker = bytes[i + 1];
        i += 2;
        if marker == 0xD8 || marker == 0xD9 || marker == 0x00 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if i + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[i], bytes[i + 1]]) as usize;
        if seg_len < 2 || i + seg_len > bytes.len() {
            break;
        }
        if matches!(
            marker,
            0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE | 0xCF
        ) && seg_len >= 7
        {
            let h = u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]) as u32;
            let w = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
            return Some((w, h));
        }
        i += seg_len;
    }
    None
}

fn parse_webp_dims(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        if &bytes[12..16] == b"VP8X" {
            let w = 1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16));
            let h = 1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16));
            return Some((w, h));
        }
        if &bytes[12..16] == b"VP8 " && bytes.len() >= 30 && bytes[23] == 0x9D && bytes[24] == 0x01 && bytes[25] == 0x2A {
            let w = u16::from_le_bytes([bytes[26], bytes[27]]) as u32 & 0x3FFF;
            let h = u16::from_le_bytes([bytes[28], bytes[29]]) as u32 & 0x3FFF;
            return Some((w, h));
        }
    }
    None
}

fn parse_svg_dims(text: &str) -> Option<(u32, u32)> {
    let re_vb = regex::Regex::new(r#"viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)"#).ok()?;
    if let Some(cap) = re_vb.captures(text) {
        let w = cap[1].parse::<f64>().ok()?.round() as u32;
        let h = cap[2].parse::<f64>().ok()?.round() as u32;
        return Some((w, h));
    }
    None
}

fn parse_mp4_mvhd_duration(bytes: &[u8]) -> Option<f64> {
    let pos = bytes.windows(4).position(|w| w == b"mvhd")?;
    if pos + 24 >= bytes.len() {
        return None;
    }
    let version = bytes[pos + 4];
    if version == 0 && pos + 24 < bytes.len() {
        let timescale = u32::from_be_bytes([bytes[pos + 16], bytes[pos + 17], bytes[pos + 18], bytes[pos + 19]]);
        let duration = u32::from_be_bytes([bytes[pos + 20], bytes[pos + 21], bytes[pos + 22], bytes[pos + 23]]);
        if timescale > 0 {
            return Some(duration as f64 / timescale as f64);
        }
    } else if version == 1 && pos + 36 < bytes.len() {
        let timescale = u32::from_be_bytes([bytes[pos + 24], bytes[pos + 25], bytes[pos + 26], bytes[pos + 27]]);
        let duration = u64::from_be_bytes([
            bytes[pos + 28],
            bytes[pos + 29],
            bytes[pos + 30],
            bytes[pos + 31],
            bytes[pos + 32],
            bytes[pos + 33],
            bytes[pos + 34],
            bytes[pos + 35],
        ]);
        if timescale > 0 {
            return Some(duration as f64 / timescale as f64);
        }
    }
    None
}

fn fallback_pdf_summary(bytes: &[u8]) -> (usize, String) {
    let raw = String::from_utf8_lossy(bytes);
    let page_count = raw.matches("/Type /Page").count().saturating_sub(raw.matches("/Type /Pages").count()).max(1);
    let re = regex::Regex::new(r"\(([^()]{2,200})\)\s*Tj").ok();
    let mut chunks: Vec<String> = Vec::new();
    if let Some(re) = re {
        for cap in re.captures_iter(&raw) {
            let s = cap[1].replace("\\(", "(").replace("\\)", ")").trim().to_string();
            if !s.is_empty() {
                chunks.push(s);
            }
            if chunks.len() >= 120 {
                break;
            }
        }
    }
    (page_count, chunks.join(" "))
}

pub async fn inspect_media_file(workspace_root: &Path, args: &Value) -> Result<Value> {
    let rel_path = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("inspect_media requires 'path'"))?;
    let mode = args
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("metadata");
    let include_preview_b64 = args
        .get("include_preview")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let abs = resolve_within_workspace(workspace_root, rel_path)?;
    if !abs.is_file() {
        return Err(anyhow!("Media file not found: {rel_path}"));
    }

    let meta = std::fs::metadata(&abs)?;
    let size_bytes = meta.len();
    let ext = abs
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let header_bytes = {
        let raw = std::fs::read(&abs)?;
        raw
    };
    let sha256 = sha256_bytes(&header_bytes);

    if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg") {
        let dims = match ext.as_str() {
            "png" => parse_png_dims(&header_bytes),
            "gif" => parse_gif_dims(&header_bytes),
            "bmp" => parse_bmp_dims(&header_bytes),
            "jpg" | "jpeg" => parse_jpeg_dims(&header_bytes),
            "webp" => parse_webp_dims(&header_bytes),
            "svg" => parse_svg_dims(&String::from_utf8_lossy(&header_bytes)),
            _ => None,
        };
        let aspect = dims.and_then(|(w, h)| if h > 0 { Some((w as f64 / h as f64 * 100.0).round() / 100.0) } else { None });
        let preview_b64 = if include_preview_b64 && header_bytes.len() <= 256 * 1024 {
            let mime = match ext.as_str() {
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "gif" => "image/gif",
                "webp" => "image/webp",
                "svg" => "image/svg+xml",
                _ => "application/octet-stream",
            };
            Some(format!(
                "data:{mime};base64,{}",
                base64::engine::general_purpose::STANDARD.encode(&header_bytes)
            ))
        } else {
            None
        };
        return Ok(json!({
            "ok": true,
            "kind": "image",
            "path": rel_path,
            "format": ext,
            "size_bytes": size_bytes,
            "sha256": sha256,
            "width": dims.map(|d| d.0),
            "height": dims.map(|d| d.1),
            "aspect_ratio": aspect,
            "preview_data_url": preview_b64,
        }));
    }

    if ext == "pdf" {
        let (pages, excerpt) = fallback_pdf_summary(&header_bytes);
        let mut rich_text = excerpt;
        let mut rich_pages = pages;
        if let Ok((0, out, _, false)) = run_workflow_subprocess(
            workspace_root,
            "python",
            &[
                "-c".to_string(),
                "import sys, json\np=sys.argv[1]\ntry:\n import pypdf; r=pypdf.PdfReader(p); txt='\\n'.join((pg.extract_text() or '') for pg in r.pages[:6]); print(json.dumps({'pages':len(r.pages),'text':txt[:4000]}))\nexcept Exception:\n sys.exit(2)".to_string(),
                abs.to_string_lossy().to_string(),
            ],
            &[],
            6_000,
        )
        .await
        {
            if let Ok(parsed) = serde_json::from_str::<Value>(out.trim()) {
                if let Some(p) = parsed.get("pages").and_then(|v| v.as_u64()) {
                    rich_pages = p as usize;
                }
                if let Some(t) = parsed.get("text").and_then(|v| v.as_str()) {
                    if !t.trim().is_empty() {
                        rich_text = t.to_string();
                    }
                }
            }
        }
        return Ok(json!({
            "ok": true,
            "kind": "pdf",
            "path": rel_path,
            "size_bytes": size_bytes,
            "sha256": sha256,
            "pages": rich_pages,
            "text_excerpt": rich_text.chars().take(4000).collect::<String>(),
        }));
    }

    if matches!(ext.as_str(), "mp4" | "mov" | "webm" | "mkv") {
        let mut duration_sec = if ext == "mp4" || ext == "mov" {
            parse_mp4_mvhd_duration(&header_bytes)
        } else {
            None
        };
        let mut width: Option<u64> = None;
        let mut height: Option<u64> = None;
        let mut codec: Option<String> = None;

        if let Ok((0, out, _, false)) = run_workflow_subprocess(
            workspace_root,
            "ffprobe",
            &[
                "-v".into(),
                "quiet".into(),
                "-print_format".into(),
                "json".into(),
                "-show_format".into(),
                "-show_streams".into(),
                abs.to_string_lossy().to_string(),
            ],
            &[],
            8_000,
        )
        .await
        {
            if let Ok(v) = serde_json::from_str::<Value>(&out) {
                if let Some(d) = v["format"]["duration"].as_str().and_then(|s| s.parse::<f64>().ok()) {
                    duration_sec = Some((d * 100.0).round() / 100.0);
                }
                if let Some(streams) = v["streams"].as_array() {
                    if let Some(vs) = streams.iter().find(|s| s["codec_type"] == "video") {
                        width = vs["width"].as_u64();
                        height = vs["height"].as_u64();
                        codec = vs["codec_name"].as_str().map(String::from);
                    }
                }
            }
        }

        let mut extracted_frames: Vec<Value> = Vec::new();
        let mut frame_note: Option<String> = None;
        if mode == "extract_frames" {
            let max_frames = args
                .get("max_frames")
                .and_then(|v| v.as_u64())
                .unwrap_or(4)
                .clamp(1, 8);
            let stem = sanitize_slug(abs.file_stem().and_then(|s| s.to_str()).unwrap_or("video"));
            let out_rel_dir = format!(".gemini-bots/media-frames/{stem}");
            if let Ok(abs_frames_dir) = resolve_within_workspace(workspace_root, &out_rel_dir) {
                let _ = std::fs::create_dir_all(&abs_frames_dir);
                let dur = duration_sec.unwrap_or(4.0).max(0.5);
                let mut ffmpeg_missing = false;
                for i in 0..max_frames {
                    let ts = ((i as f64 + 0.5) / max_frames as f64) * dur;
                    let frame_name = format!("frame_{:02}.jpg", i + 1);
                    let frame_abs = abs_frames_dir.join(&frame_name);
                    match run_workflow_subprocess(
                        workspace_root,
                        "ffmpeg",
                        &[
                            "-y".into(),
                            "-ss".into(),
                            format!("{ts:.2}"),
                            "-i".into(),
                            abs.to_string_lossy().to_string(),
                            "-frames:v".into(),
                            "1".into(),
                            "-q:v".into(),
                            "4".into(),
                            frame_abs.to_string_lossy().to_string(),
                        ],
                        &[],
                        10_000,
                    )
                    .await
                    {
                        Ok((0, _, _, false)) if frame_abs.exists() => {
                            record_runtime_write(workspace_root, &frame_abs);
                            extracted_frames.push(json!({
                                "path": format!("{out_rel_dir}/{frame_name}"),
                                "timestamp_sec": (ts * 100.0).round() / 100.0,
                            }));
                        }
                        Err(e) if e.to_string().contains("Failed to launch 'ffmpeg'") => {
                            ffmpeg_missing = true;
                            break;
                        }
                        _ => {}
                    }
                }
                if ffmpeg_missing {
                    frame_note = Some("ffmpeg executable not installed in PATH; returning container metadata only.".into());
                }
            }
        }

        return Ok(json!({
            "ok": true,
            "kind": "video",
            "path": rel_path,
            "format": ext,
            "size_bytes": size_bytes,
            "sha256": sha256,
            "duration_sec": duration_sec,
            "width": width,
            "height": height,
            "codec": codec,
            "frames": extracted_frames,
            "note": frame_note,
        }));
    }

    Ok(json!({
        "ok": true,
        "kind": "binary",
        "path": rel_path,
        "format": ext,
        "size_bytes": size_bytes,
        "sha256": sha256,
    }))
}

// ============================================================================
// 10. Autonomous CI Watch & Fix Planner (`ci_watch_and_fix`)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CiWatchRecord {
    pub id: String,
    pub workspace_scope: String,
    pub repo: String,
    pub branch: String,
    pub gh_run_id: Option<i64>,
    pub status: String,
    pub diagnosis_json: Value,
    pub fix_plan_md: String,
    pub created_at: String,
    pub updated_at: String,
}

fn suggest_verify_commands(workspace_root: &Path, hints: &[WorkspaceErrorHint]) -> Vec<String> {
    let mut cmds = Vec::new();
    let has_rust = workspace_root.join("Cargo.toml").exists()
        || workspace_root.join("services/runtime/Cargo.toml").exists()
        || hints.iter().any(|h| h.path.ends_with(".rs"));
    let has_node = workspace_root.join("package.json").exists()
        || hints.iter().any(|h| h.path.ends_with(".ts") || h.path.ends_with(".tsx") || h.path.ends_with(".js"));
    if has_rust {
        cmds.push("cargo test --manifest-path services/runtime/Cargo.toml --lib".into());
    }
    if has_node {
        cmds.push("npm run typecheck && npm test".into());
    }
    if cmds.is_empty() {
        cmds.push("git status --short".into());
    }
    cmds
}

fn build_fix_plan_markdown(
    repo_label: &str,
    workspace_root: &Path,
    error_lines: &[String],
    hints: &[WorkspaceErrorHint],
) -> String {
    let mut md = format!("### CI Auto-Fix Plan ({repo_label})\n\n");
    if error_lines.is_empty() && hints.is_empty() {
        md.push_str("No failing lines detected in current CI log.\n");
        return md;
    }
    if !error_lines.is_empty() {
        md.push_str("#### Key Failure Signals\n");
        for l in error_lines.iter().take(8) {
            md.push_str(&format!("- `{}`\n", l.replace('`', "'")));
        }
        md.push('\n');
    }
    if !hints.is_empty() {
        md.push_str("#### Failing Files & Context\n");
        for h in hints.iter().take(8) {
            let loc = h.line.map(|n| format!(":{n}")).unwrap_or_default();
            md.push_str(&format!("- **{}{}** — {}\n", h.path, loc, h.message));
            if let (Ok(abs), Some(line_no)) = (resolve_within_workspace(workspace_root, &h.path), h.line) {
                if let Ok(content) = std::fs::read_to_string(&abs) {
                    let start = line_no.saturating_sub(2).max(1);
                    let end = line_no + 2;
                    let snippet: Vec<String> = content
                        .lines()
                        .enumerate()
                        .filter_map(|(i, txt)| {
                            let ln = i + 1;
                            if ln >= start && ln <= end {
                                Some(format!("  L{ln}: {txt}"))
                            } else {
                                None
                            }
                        })
                        .collect();
                    if !snippet.is_empty() {
                        md.push_str("```text\n");
                        md.push_str(&snippet.join("\n"));
                        md.push_str("\n```\n");
                    }
                }
            }
        }
        md.push('\n');
    }
    md.push_str("#### Verification Commands After Patch\n");
    for c in suggest_verify_commands(workspace_root, hints) {
        md.push_str(&format!("- `{c}`\n"));
    }
    md
}

pub async fn run_ci_watch_and_fix(
    db: &Database,
    workspace_root: &Path,
    args: &Value,
) -> Result<CiWatchRecord> {
    let scope = normalize_workspace_scope(workspace_root.to_str());
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("watch");
    let raw_log = args.get("raw_log").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty());
    let branch = args
        .get("branch")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("main")
        .to_string();
    let requested_run_id = args.get("gh_run_id").and_then(|v| v.as_i64());

    let local_workflows = scan_local_workflows(workspace_root);
    let mut repo_label = String::from("local-workspace");
    let mut gh_run_id: Option<i64> = requested_run_id;
    let status: String;
    let mut diagnosis_json = json!({
        "action": action,
        "local_workflows": local_workflows,
    });
    let fix_plan_md: String;

    if let Some(log_txt) = raw_log {
        let (error_lines, hints) = extract_ci_error_lines_and_hints(workspace_root, log_txt);
        status = if error_lines.is_empty() && hints.is_empty() {
            "passed".into()
        } else {
            "needs_fix".into()
        };
        fix_plan_md = build_fix_plan_markdown(&repo_label, workspace_root, &error_lines, &hints);
        diagnosis_json = json!({
            "action": action,
            "source": "raw_log",
            "error_lines": error_lines,
            "workspace_hints": hints,
            "verify_commands": suggest_verify_commands(workspace_root, &hints),
            "local_workflows": local_workflows,
        });
    } else if let Ok(repo_ref) = detect_github_repo(workspace_root) {
        repo_label = format!("{}/{}", repo_ref.owner, repo_ref.repo);
        let runs_res = fetch_ci_runs(db, workspace_root, None).await;
        match runs_res {
            Ok(runs_val) => {
                let runs_list = runs_val
                    .get("runs")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let target_id = requested_run_id.or_else(|| {
                    runs_list
                        .iter()
                        .find(|r| {
                            r.get("conclusion").and_then(|v| v.as_str()) == Some("failure")
                        })
                        .or_else(|| runs_list.first())
                        .and_then(|r| r.get("id").and_then(|v| v.as_i64()))
                });
                gh_run_id = target_id;
                if let Some(rid) = target_id {
                    match diagnose_ci_run(db, workspace_root, rid as u64, None).await {
                        Ok(report) => {
                            let failed = report.conclusion.as_deref() == Some("failure")
                                || !report.error_lines.is_empty();
                            status = if failed {
                                "needs_fix".into()
                            } else if report.status == "completed" {
                                "passed".into()
                            } else {
                                report.status.clone()
                            };
                            fix_plan_md = build_fix_plan_markdown(
                                &repo_label,
                                workspace_root,
                                &report.error_lines,
                                &report.workspace_hints,
                            );
                            diagnosis_json = serde_json::to_value(&report).unwrap_or_else(|_| json!({}));
                        }
                        Err(e) => {
                            status = "warning".into();
                            fix_plan_md = format!("Could not fetch logs for CI run #{rid}: {e}");
                            diagnosis_json = json!({
                                "error": e.to_string(),
                                "recent_runs": runs_list,
                                "local_workflows": local_workflows,
                            });
                        }
                    }
                } else {
                    status = "no_runs".into();
                    fix_plan_md = "No GitHub Actions runs found for this branch.".into();
                }
            }
            Err(e) => {
                status = "offline".into();
                fix_plan_md = format!(
                    "GitHub API query unavailable ({e}). Pass `raw_log` directly to generate an instant workspace fix plan."
                );
                diagnosis_json = json!({
                    "error": e.to_string(),
                    "local_workflows": local_workflows,
                });
            }
        }
    } else {
        status = "no_remote".into();
        fix_plan_md =
            "No GitHub origin remote detected. Pass `raw_log` to analyze CI or test failure logs locally."
                .into();
    }

    let id = format!("ciw_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO ci_watch_sessions(
                id, workspace_scope, repo, branch, gh_run_id, status, diagnosis_json,
                fix_plan_md, created_at, updated_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
            params![
                id,
                scope,
                repo_label,
                branch,
                gh_run_id,
                status,
                diagnosis_json.to_string(),
                fix_plan_md,
                now,
            ],
        )?;
    }

    Ok(CiWatchRecord {
        id,
        workspace_scope: scope,
        repo: repo_label,
        branch,
        gh_run_id,
        status,
        diagnosis_json,
        fix_plan_md,
        created_at: now.clone(),
        updated_at: now,
    })
}

pub fn list_ci_watch_sessions(
    db: &Database,
    workspace_root: Option<&str>,
    limit: usize,
) -> Result<Vec<CiWatchRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let cap = limit.clamp(1, 50) as i64;
    let scope_opt = workspace_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| normalize_workspace_scope(Some(s)));
    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<CiWatchRecord> {
        let diag_raw: String = r.get(6)?;
        Ok(CiWatchRecord {
            id: r.get(0)?,
            workspace_scope: r.get(1)?,
            repo: r.get(2)?,
            branch: r.get(3)?,
            gh_run_id: r.get(4)?,
            status: r.get(5)?,
            diagnosis_json: serde_json::from_str(&diag_raw).unwrap_or_else(|_| json!({})),
            fix_plan_md: r.get(7)?,
            created_at: r.get(8)?,
            updated_at: r.get(9)?,
        })
    };
    let rows = if let Some(scope) = scope_opt {
        let mut stmt = conn.prepare(
            "SELECT id, workspace_scope, repo, branch, gh_run_id, status, diagnosis_json,
                    fix_plan_md, created_at, updated_at
             FROM ci_watch_sessions
             WHERE LOWER(workspace_scope) = LOWER(?1) OR workspace_scope = 'global'
             ORDER BY updated_at DESC LIMIT ?2",
        )?;
        let out: Vec<_> = stmt
            .query_map(params![scope, cap], map_row)?
            .filter_map(|r| r.ok())
            .collect();
        out
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, workspace_scope, repo, branch, gh_run_id, status, diagnosis_json,
                    fix_plan_md, created_at, updated_at
             FROM ci_watch_sessions ORDER BY updated_at DESC LIMIT ?1",
        )?;
        let out: Vec<_> = stmt
            .query_map(params![cap], map_row)?
            .filter_map(|r| r.ok())
            .collect();
        out
    };
    Ok(rows)
}

// ============================================================================
// 7. Unified Mission Control Snapshot
// ============================================================================

pub async fn build_mission_control_snapshot(
    db: &Database,
    runs: &RunManager,
    workspace_root: Option<&str>,
) -> Result<Value> {
    let ws_clean = workspace_root.map(str::trim).filter(|s| !s.is_empty());

    let (local_runs, pending_approvals): (Vec<Value>, Vec<Value>) = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let mut stmt_r = conn.prepare(
            "SELECT r.id, r.conversation_id, r.bot_id, COALESCE(b.name, r.bot_id), r.model_id,
                    r.status, r.execution_mode, r.started_at, r.ended_at, c.title, r.error_message
             FROM runs r
             LEFT JOIN bots b ON b.id = r.bot_id
             LEFT JOIN conversations c ON c.id = r.conversation_id
             ORDER BY r.started_at DESC LIMIT 20",
        )?;
        let lr: Vec<Value> = stmt_r
            .query_map([], |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "conversation_id": r.get::<_, String>(1)?,
                    "bot_id": r.get::<_, String>(2)?,
                    "bot_name": r.get::<_, String>(3)?,
                    "model_id": r.get::<_, String>(4)?,
                    "status": r.get::<_, String>(5)?,
                    "execution_mode": r.get::<_, String>(6)?,
                    "started_at": r.get::<_, String>(7)?,
                    "ended_at": r.get::<_, Option<String>>(8)?,
                    "conversation_title": r.get::<_, Option<String>>(9)?,
                    "error_message": r.get::<_, Option<String>>(10)?,
                }))
            })?
            .filter_map(|x| x.ok())
            .collect();

        let mut stmt_a = conn.prepare(
            "SELECT id, run_id, payload_json, COALESCE(decided_at, '')
             FROM approvals WHERE decision = 'pending' LIMIT 20",
        )?;
        let ap: Vec<Value> = stmt_a
            .query_map([], |r| {
                let raw_payload: String = r.get(2)?;
                let parsed: Value = serde_json::from_str(&raw_payload).unwrap_or_else(|_| json!({}));
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "run_id": r.get::<_, String>(1)?,
                    "tool_name": parsed.get("tool_name").and_then(|v| v.as_str()).unwrap_or("tool"),
                    "title": parsed.get("title").and_then(|v| v.as_str()).unwrap_or("Approval Required"),
                    "summary": parsed.get("summary").and_then(|v| v.as_str()).unwrap_or(""),
                    "created_at": r.get::<_, String>(3)?,
                }))
            })?
            .filter_map(|x| x.ok())
            .collect();
        (lr, ap)
    };
    let swarm_tasks = runs.teams.all_tasks_snapshot();

    let cloud_runs = load_cloud_run_links(db, None).unwrap_or_default();
    let pending_cloud_patches: Vec<Value> = cloud_runs
        .iter()
        .filter_map(|c| {
            let pending: Vec<Value> = c
                .pending_patches
                .iter()
                .filter(|p| p.status == "pending")
                .filter_map(|p| serde_json::to_value(p).ok())
                .collect();
            if pending.is_empty() {
                None
            } else {
                Some(json!({
                    "cloud_run_id": c.cloud_run_id,
                    "conversation_id": c.conversation_id,
                    "count": pending.len(),
                    "patches": pending,
                }))
            }
        })
        .collect();

    let bg_shells = runs.harness.bg_shells.list();
    let preview_pids: HashSet<u32> = {
        let mgr = runs.preview.lock().await;
        mgr.sessions.values().filter_map(|s| s.info.pid).collect()
    };
    let ports = tokio::task::spawn_blocking(move || list_listening_ports_os(&preview_pids))
        .await
        .unwrap_or_default();

    let artifacts = list_workspace_artifacts(db, ws_clean, None, 25).unwrap_or_default();
    let workflows = list_workflow_runs(db, ws_clean, 15).unwrap_or_default();
    let knowledge = list_knowledge(db, ws_clean, 40).unwrap_or_default();
    let ci_watches = list_ci_watch_sessions(db, ws_clean, 10).unwrap_or_default();

    Ok(json!({
        "generated_at": Utc::now().to_rfc3339(),
        "workspace_root": ws_clean,
        "counts": {
            "local_runs": local_runs.len(),
            "active_local_runs": local_runs.iter().filter(|r| matches!(r["status"].as_str(), Some("running" | "waiting_approval" | "waiting_choice" | "waiting_handover"))).count(),
            "cloud_runs": cloud_runs.len(),
            "active_cloud_runs": cloud_runs.iter().filter(|c| c.status == "running" || c.status == "reconnecting").count(),
            "swarm_tasks": swarm_tasks.len(),
            "bg_shells": bg_shells.len(),
            "ports": ports.len(),
            "pending_approvals": pending_approvals.len(),
            "pending_cloud_diffs": pending_cloud_patches.len(),
            "artifacts": artifacts.len(),
            "pending_artifacts": artifacts.iter().filter(|a| a.status == "pending_review").count(),
            "workflows": workflows.len(),
            "knowledge": knowledge.len(),
            "ci_watches": ci_watches.len(),
        },
        "local_runs": local_runs,
        "cloud_runs": cloud_runs,
        "swarm_tasks": swarm_tasks,
        "pending_approvals": pending_approvals,
        "pending_cloud_diffs": pending_cloud_patches,
        "bg_shells": bg_shells,
        "ports": ports,
        "artifacts": artifacts,
        "workflows": workflows,
        "knowledge": knowledge,
        "ci_watches": ci_watches,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn workspace_artifacts_crud_review_and_mirror_work() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("test.db")).unwrap();

        let created = create_workspace_artifact(
            &db,
            Some(dir.path()),
            Some("conv_1"),
            Some("run_1"),
            "plan",
            "Auth Overhaul Plan",
            "Step-by-step migration",
            "# Plan\n\n- Update JWT verify",
            true,
            true,
        )
        .unwrap();
        assert_eq!(created.status, "pending_review");
        assert_eq!(created.version, 1);
        assert!(dir.path().join(".gemini-bots/artifacts").exists());

        let updated = update_workspace_artifact(
            &db,
            Some(dir.path()),
            &created.id,
            None,
            Some("Updated summary"),
            "# Plan v2\n\n- Update JWT verify + tests",
            Some(true),
            true,
        )
        .unwrap();
        assert_eq!(updated.version, 2);
        assert_eq!(updated.status, "pending_review");

        let reviewed = review_workspace_artifact(&db, &created.id, "approve", Some("Ship it")).unwrap();
        assert_eq!(reviewed.status, "approved");
        assert_eq!(reviewed.feedback_note.as_deref(), Some("Ship it"));
        assert!(!reviewed.request_feedback);

        let list = list_workspace_artifacts(&db, Some(&dir.path().to_string_lossy()), Some("conv_1"), 10).unwrap();
        assert_eq!(list.len(), 1);
    }

    #[test]
    fn knowledge_save_search_and_agents_md_distill_preserve_manual_text() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("test.db")).unwrap();
        let agents_path = dir.path().join("AGENTS.md");
        std::fs::write(
            &agents_path,
            "# Manual Team Rules\n\nAlways keep TypeScript strict.\n\n<!-- GEMINI_BOTS_KNOWLEDGE_START -->\nold\n<!-- GEMINI_BOTS_KNOWLEDGE_END -->\n\n## Footer\nKeep this footer.\n",
        )
        .unwrap();

        let ws_str = dir.path().to_string_lossy().to_string();
        let saved = save_knowledge(
            &db,
            Some(&ws_str),
            "convention",
            "PowerShell 5.1 Syntax",
            "Never use && chaining in Windows PowerShell 5.1; use semicolons.",
            &["windows".into(), "shell".into()],
            Some("run_2"),
            Some(0.95),
        )
        .unwrap();
        assert_eq!(saved.title, "PowerShell 5.1 Syntax");

        let hits = search_knowledge(&db, Some(&ws_str), "powershell chaining", 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, saved.id);

        let prompt_sec = format_knowledge_prompt_section(&db, Some(&ws_str));
        assert!(prompt_sec.contains("PowerShell 5.1 Syntax"));

        let res = distill_agents_md(&db, dir.path()).unwrap();
        assert_eq!(res["entries_written"], 1);

        let updated_md = std::fs::read_to_string(&agents_path).unwrap();
        assert!(updated_md.contains("Always keep TypeScript strict."));
        assert!(updated_md.contains("Keep this footer."));
        assert!(updated_md.contains("PowerShell 5.1 Syntax"));
        assert!(!updated_md.contains("\nold\n"));
    }

    #[tokio::test]
    async fn workflow_orchestrator_runs_parallel_stages_and_node_script() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("test.db")).unwrap();

        let stage_res = execute_codebase_workflow(
            &db,
            dir.path(),
            Some("run_wf"),
            &json!({
                "name": "Parallel Fanout Check",
                "stages": [
                    { "name": "s1", "command": "node", "args": ["-e", "console.log('a1')"], "parallel": true },
                    { "name": "s2", "command": "node", "args": ["-e", "console.log('a2')"], "parallel": true },
                    { "name": "s3", "command": "node", "args": ["-e", "const ctx=JSON.parse(process.env.GEMINI_WORKFLOW_CONTEXT_JSON||'[]'); console.log('count:'+ctx.length)"], "parallel": false }
                ]
            }),
        )
        .await
        .unwrap();
        assert_eq!(stage_res.status, "completed");
        assert!(stage_res.stdout.contains("count:2"));

        let script_res = execute_codebase_workflow(
            &db,
            dir.path(),
            Some("run_wf"),
            &json!({
                "name": "Node Script Workflow",
                "language": "node",
                "inputs": { "target": 42 },
                "script": "const inp = JSON.parse(process.env.WORKFLOW_INPUTS_JSON); console.log(JSON.stringify({ ok: true, doubled: inp.target * 2 }));"
            }),
        )
        .await
        .unwrap();
        assert_eq!(script_res.status, "completed");
        assert_eq!(script_res.result_json["doubled"], 84);
    }

    #[tokio::test]
    async fn media_inspector_reads_png_svg_and_blocks_traversal() {
        let dir = tempdir().unwrap();
        // Minimal valid 24-byte PNG signature + IHDR for 320x240 image
        let mut png = Vec::from(*b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR");
        png.extend_from_slice(&320u32.to_be_bytes());
        png.extend_from_slice(&240u32.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0]);
        std::fs::write(dir.path().join("shot.png"), &png).unwrap();
        std::fs::write(
            dir.path().join("logo.svg"),
            r#"<svg viewBox="0 0 120 64"><circle cx="30" cy="30" r="20"/></svg>"#,
        )
        .unwrap();

        let png_res = inspect_media_file(dir.path(), &json!({ "path": "shot.png", "include_preview": true }))
            .await
            .unwrap();
        assert_eq!(png_res["kind"], "image");
        assert_eq!(png_res["width"], 320);
        assert_eq!(png_res["height"], 240);
        assert!(png_res["preview_data_url"].as_str().unwrap().starts_with("data:image/png;base64,"));

        let svg_res = inspect_media_file(dir.path(), &json!({ "path": "logo.svg" }))
            .await
            .unwrap();
        assert_eq!(svg_res["width"], 120);
        assert_eq!(svg_res["height"], 64);

        let err = inspect_media_file(dir.path(), &json!({ "path": "../secret.png" })).await;
        assert!(err.is_err());
    }

    #[tokio::test]
    async fn ci_watch_diagnoses_raw_failure_log_into_fix_plan() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("test.db")).unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(
            dir.path().join("src/main.rs"),
            "fn main() {\n    let x: i32 = \"bad\";\n}\n",
        )
        .unwrap();

        let rec = run_ci_watch_and_fix(
            &db,
            dir.path(),
            &json!({
                "action": "diagnose_and_plan_fix",
                "branch": "main",
                "raw_log": "error[E0308]: mismatched types\n --> src/main.rs:2:18\nError: Process completed with exit code 101"
            }),
        )
        .await
        .unwrap();
        assert_eq!(rec.status, "needs_fix");
        assert!(rec.fix_plan_md.contains("src/main.rs:2"));
        assert!(rec.fix_plan_md.contains("let x: i32"));
    }
}
