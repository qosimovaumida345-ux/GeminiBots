use crate::db::Database;
use crate::models::{ApprovalRequestPayload, BrowserProfileSummary, ExecutionMode, PermissionProfile};
use crate::security::{sha256_bytes, sha256_file};
use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::params;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolActionClass {
    WorkspaceRead,
    WorkspacePatch,
    TerminalTestOrBuild,
    TerminalArbitrary,
    BrowserLocalTest,
    ImageGeneration,
    ExternalPaidOrRelease,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateDecision {
    Allow,
    PreviewOnly,
    RequireApproval,
    Deny(&'static str),
}

/// Evaluates the Section 6 permission matrix cleanly and deterministically.
pub fn evaluate_permission_matrix(
    mode: &ExecutionMode,
    profile: &PermissionProfile,
    class: &ToolActionClass,
    in_trusted_workspace: bool,
    allowlisted_test_cmd: bool,
    approved_test_origin: bool,
    explicit_external_grant: bool,
) -> GateDecision {
    if matches!(mode, ExecutionMode::PlanOnly) {
        return match class {
            ToolActionClass::WorkspaceRead => GateDecision::Allow,
            ToolActionClass::WorkspacePatch => GateDecision::PreviewOnly,
            ToolActionClass::TerminalTestOrBuild
            | ToolActionClass::TerminalArbitrary
            | ToolActionClass::BrowserLocalTest
            | ToolActionClass::ImageGeneration
            | ToolActionClass::ExternalPaidOrRelease => GateDecision::PreviewOnly,
        };
    }

    match (profile, class) {
        (PermissionProfile::AskEveryTime, ToolActionClass::WorkspaceRead)
        | (PermissionProfile::AutoApprove, ToolActionClass::WorkspaceRead)
        | (PermissionProfile::FullAccess, ToolActionClass::WorkspaceRead) => GateDecision::Allow,

        (PermissionProfile::AskEveryTime, ToolActionClass::WorkspacePatch) => GateDecision::RequireApproval,
        (PermissionProfile::AutoApprove, ToolActionClass::WorkspacePatch) => {
            if in_trusted_workspace {
                GateDecision::Allow
            } else {
                GateDecision::RequireApproval
            }
        }
        (PermissionProfile::FullAccess, ToolActionClass::WorkspacePatch) => {
            if in_trusted_workspace {
                GateDecision::Allow
            } else {
                GateDecision::RequireApproval
            }
        }

        (PermissionProfile::AskEveryTime, ToolActionClass::TerminalTestOrBuild) => GateDecision::RequireApproval,
        (PermissionProfile::AutoApprove, ToolActionClass::TerminalTestOrBuild) => {
            if allowlisted_test_cmd {
                GateDecision::Allow
            } else {
                GateDecision::RequireApproval
            }
        }
        (PermissionProfile::FullAccess, ToolActionClass::TerminalTestOrBuild) => GateDecision::Allow,

        (_, ToolActionClass::TerminalArbitrary) => match profile {
            PermissionProfile::FullAccess if in_trusted_workspace => GateDecision::Allow,
            _ => GateDecision::RequireApproval,
        },

        (PermissionProfile::AskEveryTime, ToolActionClass::BrowserLocalTest) => GateDecision::RequireApproval,
        (PermissionProfile::AutoApprove, ToolActionClass::BrowserLocalTest) => {
            if approved_test_origin {
                GateDecision::Allow
            } else {
                GateDecision::RequireApproval
            }
        }
        (PermissionProfile::FullAccess, ToolActionClass::BrowserLocalTest) => {
            if approved_test_origin {
                GateDecision::Allow
            } else {
                GateDecision::RequireApproval
            }
        }

        (_, ToolActionClass::ImageGeneration) => match profile {
            PermissionProfile::AskEveryTime => GateDecision::RequireApproval,
            PermissionProfile::AutoApprove | PermissionProfile::FullAccess => GateDecision::Allow,
        },

        (_, ToolActionClass::ExternalPaidOrRelease) => {
            if explicit_external_grant {
                GateDecision::Allow
            } else {
                GateDecision::RequireApproval
            }
        }
    }
}

pub fn compute_approval_hash(
    tool_name: &str,
    canonical_args: &Value,
    pre_image_hashes: &BTreeMap<String, Option<String>>,
    workspace_root: &str,
    scope_nonce: &str,
) -> String {
    let payload = serde_json::json!({
        "tool_name": tool_name,
        "args": canonicalize_json(canonical_args),
        "pre_hashes": pre_image_hashes,
        "workspace_root": workspace_root,
        "scope_nonce": scope_nonce,
    });
    sha256_bytes(payload.to_string().as_bytes())
}

fn canonicalize_json(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            let mut btree = serde_json::Map::new();
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for k in keys {
                btree.insert(k.clone(), canonicalize_json(&map[k]));
            }
            Value::Object(btree)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_json).collect()),
        other => other.clone(),
    }
}

pub fn collect_file_hashes(workspace_root: &Path, files: &[String]) -> BTreeMap<String, Option<String>> {
    let mut map = BTreeMap::new();
    for rel in files {
        let p = workspace_root.join(rel);
        let h = sha256_file(&p).ok().flatten();
        map.insert(rel.clone(), h);
    }
    map
}

pub fn create_pending_approval(
    db: &Database,
    run_id: &str,
    tool_call_id: &str,
    bot_name: &str,
    goal: &str,
    workspace_root: &Path,
    tool_name: &str,
    canonical_args: &Value,
    files: Vec<String>,
    diff_preview: Option<String>,
    command_preview: Option<String>,
    external_target: Option<String>,
    estimated_cost_usd: Option<f64>,
    scope_nonce: &str,
) -> Result<ApprovalRequestPayload> {
    create_pending_approval_with_context(
        db,
        run_id,
        tool_call_id,
        bot_name,
        goal,
        workspace_root,
        tool_name,
        canonical_args,
        files,
        diff_preview,
        command_preview,
        external_target,
        estimated_cost_usd,
        scope_nonce,
        None,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn create_pending_approval_with_context(
    db: &Database,
    run_id: &str,
    tool_call_id: &str,
    bot_name: &str,
    goal: &str,
    workspace_root: &Path,
    tool_name: &str,
    canonical_args: &Value,
    files: Vec<String>,
    diff_preview: Option<String>,
    command_preview: Option<String>,
    external_target: Option<String>,
    estimated_cost_usd: Option<f64>,
    scope_nonce: &str,
    approval_kind: Option<String>,
    bot_id: Option<String>,
    browser_profile: Option<BrowserProfileSummary>,
) -> Result<ApprovalRequestPayload> {
    let pre_hashes = collect_file_hashes(workspace_root, &files);
    let approval_hash = compute_approval_hash(
        tool_name,
        canonical_args,
        &pre_hashes,
        &workspace_root.to_string_lossy(),
        scope_nonce,
    );
    let id = format!("appr_{}", uuid::Uuid::new_v4().simple());
    let payload = ApprovalRequestPayload {
        id: id.clone(),
        run_id: run_id.to_string(),
        tool_call_id: tool_call_id.to_string(),
        bot_name: bot_name.to_string(),
        goal: goal.to_string(),
        workspace_root: workspace_root.to_string_lossy().to_string(),
        tool_name: tool_name.to_string(),
        files,
        diff_preview,
        command_preview,
        external_target,
        estimated_cost_usd,
        approval_hash: approval_hash.clone(),
        stale: false,
        status: "pending".to_string(),
        approval_kind,
        bot_id,
        browser_profile,
    };
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO approvals(id, run_id, tool_call_id, approval_hash, payload_json, decision, scope_nonce) VALUES (?1,?2,?3,?4,?5,'pending',?6)",
        params![id, run_id, tool_call_id, approval_hash, serde_json::to_string(&payload)?, scope_nonce],
    )?;
    Ok(payload)
}

pub fn resolve_approval(
    db: &Database,
    approval_id: &str,
    approve: bool,
    expected_hash: &str,
    current_workspace_root: &Path,
    current_scope_nonce: &str,
) -> Result<ApprovalRequestPayload> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let (run_id, tool_call_id, stored_hash, payload_json, current_decision, stored_nonce): (
        String,
        String,
        String,
        String,
        String,
        String,
    ) = conn.query_row(
        "SELECT run_id, tool_call_id, approval_hash, payload_json, decision, scope_nonce FROM approvals WHERE id = ?1",
        params![approval_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    )?;

    if current_decision != "pending" {
        return Err(anyhow!("Approval has already finished: {current_decision}"));
    }
    if stored_nonce != current_scope_nonce {
        conn.execute("UPDATE approvals SET decision='stale' WHERE id=?1", params![approval_id])?;
        return Err(anyhow!("Stale approval rejected because the session or workspace changed"));
    }
    if stored_hash != expected_hash {
        conn.execute("UPDATE approvals SET decision='stale' WHERE id=?1", params![approval_id])?;
        return Err(anyhow!("Approval hash mismatch (stale or modified request)"));
    }

    let mut payload: ApprovalRequestPayload = serde_json::from_str(&payload_json)?;

    // Check whether any targeted disk file changed externally while waiting for approval.
    let (args_json, pre_hashes_json): (String, Option<String>) = conn.query_row(
        "SELECT args_json, pre_hashes_json FROM tool_calls WHERE id = ?1",
        params![tool_call_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if let Some(pre_str) = pre_hashes_json {
        let old_hashes: BTreeMap<String, Option<String>> = serde_json::from_str(&pre_str).unwrap_or_default();
        let now_hashes = collect_file_hashes(current_workspace_root, &payload.files);
        if old_hashes != now_hashes {
            conn.execute("UPDATE approvals SET decision='stale' WHERE id=?1", params![approval_id])?;
            payload.stale = true;
            payload.status = "stale".to_string();
            return Err(anyhow!(
                "Target file changed externally while waiting for approval. Prepare a fresh diff."
            ));
        }
    }

    let decision = if approve { "approved" } else { "rejected" };
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "UPDATE approvals SET decision = ?2, decided_at = ?3 WHERE id = ?1",
        params![approval_id, decision, now],
    )?;
    if !approve {
        let sig = sha256_bytes(format!("{}:{}", payload.tool_name, args_json).as_bytes());
        conn.execute(
            "INSERT OR IGNORE INTO denied_actions(run_id, action_signature, created_at) VALUES (?1,?2,?3)",
            params![run_id, sig, now],
        )?;
        conn.execute(
            "UPDATE tool_calls SET side_effect_state = 'rejected', updated_at = ?2 WHERE id = ?1",
            params![tool_call_id, now],
        )?;
    } else {
        conn.execute(
            "UPDATE tool_calls SET side_effect_state = 'approved', updated_at = ?2 WHERE id = ?1",
            params![tool_call_id, now],
        )?;
    }

    payload.status = decision.to_string();
    Ok(payload)
}

pub fn is_action_denied(db: &Database, run_id: &str, tool_name: &str, args_json: &str) -> bool {
    let sig = sha256_bytes(format!("{tool_name}:{args_json}").as_bytes());
    let Ok(conn) = db.conn.lock() else {
        return false;
    };
    conn.query_row(
        "SELECT 1 FROM denied_actions WHERE run_id = ?1 AND action_signature = ?2 LIMIT 1",
        params![run_id, sig],
        |_| Ok(1i64),
    )
    .is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn permission_matrix_respects_plan_only_and_external_gates() {
        assert_eq!(
            evaluate_permission_matrix(
                &ExecutionMode::PlanOnly,
                &PermissionProfile::FullAccess,
                &ToolActionClass::WorkspacePatch,
                true,
                true,
                true,
                true
            ),
            GateDecision::PreviewOnly
        );
        assert_eq!(
            evaluate_permission_matrix(
                &ExecutionMode::Execute,
                &PermissionProfile::FullAccess,
                &ToolActionClass::ExternalPaidOrRelease,
                true,
                true,
                true,
                false
            ),
            GateDecision::RequireApproval
        );
        assert_eq!(
            evaluate_permission_matrix(
                &ExecutionMode::Execute,
                &PermissionProfile::AskEveryTime,
                &ToolActionClass::WorkspacePatch,
                true,
                false,
                false,
                false
            ),
            GateDecision::RequireApproval
        );
        assert_eq!(
            evaluate_permission_matrix(
                &ExecutionMode::PlanOnly,
                &PermissionProfile::FullAccess,
                &ToolActionClass::ImageGeneration,
                true,
                false,
                false,
                false
            ),
            GateDecision::PreviewOnly
        );
        assert_eq!(
            evaluate_permission_matrix(
                &ExecutionMode::Execute,
                &PermissionProfile::AskEveryTime,
                &ToolActionClass::ImageGeneration,
                true,
                false,
                false,
                false
            ),
            GateDecision::RequireApproval
        );
        assert_eq!(
            evaluate_permission_matrix(
                &ExecutionMode::Execute,
                &PermissionProfile::AutoApprove,
                &ToolActionClass::ImageGeneration,
                true,
                false,
                false,
                false
            ),
            GateDecision::Allow
        );
        assert_eq!(
            evaluate_permission_matrix(
                &ExecutionMode::Execute,
                &PermissionProfile::FullAccess,
                &ToolActionClass::ImageGeneration,
                true,
                false,
                false,
                false
            ),
            GateDecision::Allow
        );
    }

    #[test]
    fn stale_approval_rejected_when_file_modified_externally() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("app.ts"), "const ok = false;\n").unwrap();

        let files = vec!["app.ts".to_string()];
        let pre = collect_file_hashes(&ws, &files);
        let args = serde_json::json!({"path": "app.ts"});
        let nonce = "nonce-1";
        let hash = compute_approval_hash("apply_patch", &args, &pre, &ws.to_string_lossy(), nonce);

        {
            let conn = db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute("INSERT INTO conversations(id,title,created_at,updated_at) VALUES ('c1','t',?1,?1)", params![now]).unwrap();
            conn.execute("INSERT INTO runs(id,conversation_id,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at) VALUES ('r1','c1','bot_builder',1,'execute','ask_every_time','nvidia_nim','m','g','s',10,'waiting_approval',?1)", params![now]).unwrap();
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,approval_hash,pre_hashes_json,side_effect_state,created_at,updated_at) VALUES ('tc1','r1','bot_builder','apply_patch',?1,?2,?3,'planned',?4,?4)",
                params![args.to_string(), hash, serde_json::to_string(&pre).unwrap(), now],
            ).unwrap();
        }

        let req = create_pending_approval(
            &db,
            "r1",
            "tc1",
            "Builder",
            "Fix bug",
            &ws,
            "apply_patch",
            &args,
            files,
            Some("-false\n+true".into()),
            None,
            None,
            None,
            nonce,
        ).unwrap();

        // External edit invalidates pending approval!
        std::fs::write(ws.join("app.ts"), "const ok = 'external';\n").unwrap();
        let res = resolve_approval(&db, &req.id, true, &req.approval_hash, &ws, nonce);
        assert!(res.is_err());
    }
}
