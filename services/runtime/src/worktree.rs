use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::checkpoints::record_runtime_write;
use crate::db::Database;
use crate::security::{dunce_canonicalize, scrub_child_env};

static WORKTREE_OP_LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();

fn acquire_worktree_op_lock() -> std::result::Result<std::sync::MutexGuard<'static, ()>, WorktreeError> {
    WORKTREE_OP_LOCK
        .get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .map_err(|_| WorktreeError::Internal("Worktree lock poison".to_string()))
}

#[derive(Debug, Clone)]
pub enum WorktreeError {
    BadRequest(String),
    NotFound(String),
    Conflict(String),
    Internal(String),
}

impl std::fmt::Display for WorktreeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            WorktreeError::BadRequest(m)
            | WorktreeError::NotFound(m)
            | WorktreeError::Conflict(m)
            | WorktreeError::Internal(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for WorktreeError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorktreeRecord {
    pub id: String,
    pub conversation_id: Option<String>,
    pub run_id: Option<String>,
    pub workspace_root: String,
    pub worktree_path: String,
    pub branch_name: String,
    pub branch: String,
    pub base_branch: Option<String>,
    pub status: String,
    pub dirty: bool,
    pub created_at: String,
    pub updated_at: String,
}

fn normalize_ws_cmp(p: &Path) -> String {
    let canon = dunce_canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = canon.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    {
        s.trim_end_matches('/').to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s.trim_end_matches('/').to_string()
    }
}

fn run_git(cwd: &Path, args: &[&str]) -> std::result::Result<std::process::Output, WorktreeError> {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .args(["-c", "core.autocrlf=false"])
        .args(args);
    let scrubbed = scrub_child_env(&BTreeMap::new());
    cmd.env_clear();
    cmd.envs(&scrubbed);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.output()
        .map_err(|e| WorktreeError::Internal(format!("Failed to execute git: {e}")))
}

fn resolve_git_repo_root(workspace_root: &Path) -> std::result::Result<PathBuf, WorktreeError> {
    let canon = dunce_canonicalize(workspace_root).map_err(|_| {
        WorktreeError::BadRequest(format!(
            "Workspace root does not exist: {}",
            workspace_root.display()
        ))
    })?;
    if !canon.is_dir() {
        return Err(WorktreeError::BadRequest(
            "Workspace root must be a directory".to_string(),
        ));
    }
    let out = run_git(&canon, &["rev-parse", "--show-toplevel"])?;
    if !out.status.success() {
        return Err(WorktreeError::BadRequest(
            "Workspace is not a git repository; git worktree isolation requires a git repository"
                .to_string(),
        ));
    }
    let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if top.is_empty() {
        return Err(WorktreeError::BadRequest(
            "Workspace is not a git repository".to_string(),
        ));
    }
    let head_check = run_git(&canon, &["rev-parse", "--verify", "HEAD"])?;
    if !head_check.status.success() {
        return Err(WorktreeError::BadRequest(
            "Git repository has no commits yet (HEAD does not exist)".to_string(),
        ));
    }
    Ok(dunce_canonicalize(Path::new(&top)).unwrap_or_else(|_| PathBuf::from(top)))
}

fn ensure_local_git_exclude(repo_root: &Path) {
    let exclude_path = repo_root.join(".git").join("info").join("exclude");
    if !exclude_path.exists() {
        return;
    }
    if let Ok(content) = std::fs::read_to_string(&exclude_path) {
        if !content.lines().any(|l| l.trim() == ".geminibots/") {
            let mut next = content;
            if !next.is_empty() && !next.ends_with('\n') {
                next.push('\n');
            }
            next.push_str(".geminibots/\n");
            let _ = std::fs::write(&exclude_path, next);
        }
    }
}

fn current_git_branch(repo_root: &Path) -> Option<String> {
    let out = run_git(repo_root, &["rev-parse", "--abbrev-ref", "HEAD"]).ok()?;
    if !out.status.success() {
        return None;
    }
    let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if name.is_empty() || name == "HEAD" {
        None
    } else {
        Some(name)
    }
}

fn is_worktree_dirty(worktree_path: &Path) -> bool {
    if !worktree_path.exists() {
        return false;
    }
    run_git(worktree_path, &["status", "--porcelain"])
        .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false)
}

pub fn ensure_worktree_for_conversation(
    db: &Database,
    workspace_root: &Path,
    conversation_id: Option<&str>,
) -> std::result::Result<WorktreeRecord, WorktreeError> {
    let _wt_guard = acquire_worktree_op_lock()?;
    let repo_root = resolve_git_repo_root(workspace_root)?;
    let repo_root_str = repo_root.to_string_lossy().to_string();
    let repo_cmp = normalize_ws_cmp(&repo_root);
    let conv_clean = conversation_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(conv) = &conv_clean {
        let existing: Option<(String, String, String, Option<String>, Option<String>, Option<String>, String, String)> = {
            let conn = db
                .conn
                .lock()
                .map_err(|_| WorktreeError::Internal("DB lock poison".to_string()))?;
            let mut stmt = conn
                .prepare(
                    "SELECT id, workspace_root, worktree_path, branch_name, base_branch, run_id, status, created_at
                     FROM workspace_worktrees
                     WHERE conversation_id = ?1 AND status = 'active'
                     ORDER BY created_at DESC",
                )
                .map_err(|e| WorktreeError::Internal(e.to_string()))?;
            let found = stmt
                .query_map(params![conv], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        Some(r.get::<_, String>(3)?),
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, String>(6)?,
                        r.get::<_, String>(7)?,
                    ))
                })
                .map_err(|e| WorktreeError::Internal(e.to_string()))?
                .filter_map(|x| x.ok())
                .find(|row| {
                    normalize_ws_cmp(Path::new(&row.1)) == repo_cmp && Path::new(&row.2).is_dir()
                });
            found
        };
        if let Some((id, ws_str, wt_str, branch_opt, base_branch_opt, run_id_opt, status, created_at)) = existing {
            let now = Utc::now().to_rfc3339();
            if let Ok(conn) = db.conn.lock() {
                let _ = conn.execute(
                    "UPDATE workspace_worktrees SET updated_at = ?2 WHERE id = ?1",
                    params![id, now],
                );
            }
            let wt_path = PathBuf::from(&wt_str);
            let branch_val = branch_opt.unwrap_or_default();
            return Ok(WorktreeRecord {
                id,
                conversation_id: Some(conv.clone()),
                run_id: run_id_opt,
                workspace_root: ws_str,
                worktree_path: wt_str.clone(),
                branch: branch_val.clone(),
                branch_name: branch_val,
                base_branch: base_branch_opt.filter(|s| !s.is_empty()),
                status,
                dirty: is_worktree_dirty(&wt_path),
                created_at,
                updated_at: now,
            });
        }
    }

    ensure_local_git_exclude(&repo_root);
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..10];
    let id = format!("wt_{short_id}");
    let branch_name = format!("geminibots/wt-{short_id}");
    let base_branch = current_git_branch(&repo_root);
    let wt_parent = repo_root.join(".geminibots").join("worktrees");
    std::fs::create_dir_all(&wt_parent)
        .map_err(|e| WorktreeError::Internal(format!("Failed to create worktree dir: {e}")))?;
    let wt_path = wt_parent.join(&id);
    let wt_str = wt_path.to_string_lossy().to_string();

    let out = run_git(
        &repo_root,
        &["worktree", "add", "-b", &branch_name, &wt_str, "HEAD"],
    )?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(WorktreeError::BadRequest(format!(
            "git worktree add failed: {stderr}"
        )));
    }
    let canon_wt = dunce_canonicalize(&wt_path).unwrap_or(wt_path);
    let canon_wt_str = canon_wt.to_string_lossy().to_string();
    let now = Utc::now().to_rfc3339();

    let conn = db
        .conn
        .lock()
        .map_err(|_| WorktreeError::Internal("DB lock poison".to_string()))?;
    conn.execute(
        "INSERT INTO workspace_worktrees(id, conversation_id, run_id, workspace_root, worktree_path, branch_name, base_branch, status, created_at, updated_at)
         VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, 'active', ?7, ?7)",
        params![
            id,
            conv_clean,
            repo_root_str,
            canon_wt_str,
            branch_name,
            base_branch,
            now
        ],
    )
    .map_err(|e| WorktreeError::Internal(e.to_string()))?;

    Ok(WorktreeRecord {
        id,
        conversation_id: conv_clean,
        run_id: None,
        workspace_root: repo_root_str,
        worktree_path: canon_wt_str,
        branch: branch_name.clone(),
        branch_name,
        base_branch,
        status: "active".to_string(),
        dirty: false,
        created_at: now.clone(),
        updated_at: now,
    })
}

pub fn set_worktree_run_id(db: &Database, worktree_id: &str, run_id: &str) {
    let now = Utc::now().to_rfc3339();
    if let Ok(conn) = db.conn.lock() {
        let _ = conn.execute(
            "UPDATE workspace_worktrees SET run_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![worktree_id, run_id, now],
        );
    }
}

pub fn resolve_main_repo_for_worktree_path(db: &Database, candidate: &Path) -> Option<PathBuf> {
    let cmp = normalize_ws_cmp(candidate);
    if let Ok(conn) = db.conn.lock() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT workspace_root, worktree_path FROM workspace_worktrees WHERE status != 'deleted'",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                for (repo_ws, wt_ws) in rows.flatten() {
                    if normalize_ws_cmp(Path::new(&wt_ws)) == cmp {
                        let p = PathBuf::from(repo_ws);
                        if p.is_dir() {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }
    // Path heuristic for .../.geminibots/worktrees/<wt_id>
    let mut cur = candidate;
    for _ in 0..3 {
        if let Some(name) = cur.file_name().and_then(|n| n.to_str()) {
            if name.eq_ignore_ascii_case(".geminibots") {
                if let Some(parent) = cur.parent() {
                    if parent.join(".git").exists() {
                        return Some(parent.to_path_buf());
                    }
                }
            }
        }
        cur = cur.parent()?;
    }
    None
}

pub fn list_worktrees(
    db: &Database,
    workspace_root: Option<&Path>,
) -> std::result::Result<Vec<WorktreeRecord>, WorktreeError> {
    let filter_cmp = workspace_root.map(normalize_ws_cmp);
    let conn = db
        .conn
        .lock()
        .map_err(|_| WorktreeError::Internal("DB lock poison".to_string()))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, conversation_id, run_id, workspace_root, worktree_path, branch_name, base_branch, status, created_at, updated_at
             FROM workspace_worktrees
             WHERE status != 'deleted'
             ORDER BY created_at DESC",
        )
        .map_err(|e| WorktreeError::Internal(e.to_string()))?;

    let rows: Vec<WorktreeRecord> = stmt
        .query_map([], |r| {
            let wt_str: String = r.get(4)?;
            let branch_val: String = r.get(5)?;
            Ok(WorktreeRecord {
                id: r.get(0)?,
                conversation_id: r.get(1)?,
                run_id: r.get(2)?,
                workspace_root: r.get(3)?,
                dirty: is_worktree_dirty(Path::new(&wt_str)),
                worktree_path: wt_str,
                branch: branch_val.clone(),
                branch_name: branch_val,
                base_branch: r.get(6)?,
                status: r.get(7)?,
                created_at: r.get(8)?,
                updated_at: r.get(9)?,
            })
        })
        .map_err(|e| WorktreeError::Internal(e.to_string()))?
        .filter_map(|x| x.ok())
        .filter(|w| match &filter_cmp {
            Some(target) => normalize_ws_cmp(Path::new(&w.workspace_root)) == *target,
            None => true,
        })
        .collect();
    Ok(rows)
}

fn load_worktree_by_id(
    db: &Database,
    worktree_id: &str,
) -> std::result::Result<WorktreeRecord, WorktreeError> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| WorktreeError::Internal("DB lock poison".to_string()))?;
    let row: Option<WorktreeRecord> = conn
        .query_row(
            "SELECT id, conversation_id, run_id, workspace_root, worktree_path, branch_name, base_branch, status, created_at, updated_at
             FROM workspace_worktrees WHERE id = ?1 AND status != 'deleted'",
            params![worktree_id],
            |r| {
                let wt_str: String = r.get(4)?;
                let branch_val: String = r.get(5)?;
                Ok(WorktreeRecord {
                    id: r.get(0)?,
                    conversation_id: r.get(1)?,
                    run_id: r.get(2)?,
                    workspace_root: r.get(3)?,
                    dirty: is_worktree_dirty(Path::new(&wt_str)),
                    worktree_path: wt_str,
                    branch: branch_val.clone(),
                    branch_name: branch_val,
                    base_branch: r.get(6)?,
                    status: r.get(7)?,
                    created_at: r.get(8)?,
                    updated_at: r.get(9)?,
                })
            },
        )
        .optional()
        .map_err(|e| WorktreeError::Internal(e.to_string()))?;

    row.ok_or_else(|| WorktreeError::NotFound(format!("Worktree '{}' not found", worktree_id)))
}

pub fn merge_worktree(
    db: &Database,
    worktree_id: &str,
    commit_message: Option<&str>,
) -> std::result::Result<Value, WorktreeError> {
    let _wt_guard = acquire_worktree_op_lock()?;
    let rec = load_worktree_by_id(db, worktree_id)?;
    let repo_root = PathBuf::from(&rec.workspace_root);
    let wt_path = PathBuf::from(&rec.worktree_path);
    if !wt_path.is_dir() {
        return Err(WorktreeError::BadRequest(
            "Worktree directory is missing on disk".to_string(),
        ));
    }

    // Commit any uncommitted edits in the worktree branch first
    if is_worktree_dirty(&wt_path) {
        let add_out = run_git(&wt_path, &["add", "-A"])?;
        if !add_out.status.success() {
            return Err(WorktreeError::Internal(
                String::from_utf8_lossy(&add_out.stderr).to_string(),
            ));
        }
        let msg = commit_message
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Merge worktree changes");
        let commit_out = run_git(
            &wt_path,
            &[
                "-c",
                "user.name=Gemini Bots",
                "-c",
                "user.email=runtime@geminibots.local",
                "commit",
                "-m",
                msg,
            ],
        )?;
        if !commit_out.status.success() {
            let err_txt = String::from_utf8_lossy(&commit_out.stderr).trim().to_string();
            return Err(WorktreeError::BadRequest(format!(
                "Failed to commit worktree changes: {err_txt}"
            )));
        }
    }

    // Inspect changed files relative to current main HEAD
    let diff_out = run_git(&repo_root, &["diff", "--name-only", &format!("HEAD..{}", rec.branch_name)])?;
    let changed_files: Vec<String> = if diff_out.status.success() {
        String::from_utf8_lossy(&diff_out.stdout)
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()
    } else {
        Vec::new()
    };

    let merge_msg = commit_message
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("Merge {}", rec.branch_name));
    let merge_out = run_git(
        &repo_root,
        &[
            "-c",
            "user.name=Gemini Bots",
            "-c",
            "user.email=runtime@geminibots.local",
            "merge",
            "--no-ff",
            "-m",
            &merge_msg,
            &rec.branch_name,
        ],
    )?;
    if !merge_out.status.success() {
        let stdout = String::from_utf8_lossy(&merge_out.stdout);
        let stderr = String::from_utf8_lossy(&merge_out.stderr);
        if stdout.contains("CONFLICT") || stderr.contains("CONFLICT") {
            return Err(WorktreeError::Conflict(format!(
                "Merge conflict merging '{}': {}",
                rec.branch_name,
                if stderr.trim().is_empty() {
                    stdout.trim()
                } else {
                    stderr.trim()
                }
            )));
        }
        return Err(WorktreeError::BadRequest(format!(
            "git merge failed: {}",
            stderr.trim()
        )));
    }

    for rel in &changed_files {
        record_runtime_write(&repo_root, &repo_root.join(rel));
    }

    let head_hash = run_git(&repo_root, &["rev-parse", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();

    let now = Utc::now().to_rfc3339();
    if let Ok(conn) = db.conn.lock() {
        let _ = conn.execute(
            "UPDATE workspace_worktrees SET status = 'merged', updated_at = ?2 WHERE id = ?1",
            params![rec.id, now],
        );
    }

    Ok(json!({
        "ok": true,
        "worktree_id": rec.id,
        "branch_name": rec.branch_name,
        "merged_files": changed_files,
        "commit_hash": head_hash,
    }))
}

pub fn delete_worktree(
    db: &Database,
    worktree_id: &str,
) -> std::result::Result<Value, WorktreeError> {
    let _wt_guard = acquire_worktree_op_lock()?;
    let rec = load_worktree_by_id(db, worktree_id)?;
    let repo_root = PathBuf::from(&rec.workspace_root);
    let wt_path = PathBuf::from(&rec.worktree_path);

    if repo_root.is_dir() {
        let _ = run_git(&repo_root, &["worktree", "remove", "--force", &rec.worktree_path]);
        let _ = run_git(&repo_root, &["worktree", "prune"]);
        let _ = run_git(&repo_root, &["branch", "-D", &rec.branch_name]);
    }
    if wt_path.exists() {
        let _ = std::fs::remove_dir_all(&wt_path);
    }

    let now = Utc::now().to_rfc3339();
    let conn = db
        .conn
        .lock()
        .map_err(|_| WorktreeError::Internal("DB lock poison".to_string()))?;
    conn.execute(
        "UPDATE workspace_worktrees SET status = 'deleted', updated_at = ?2 WHERE id = ?1",
        params![rec.id, now],
    )
    .map_err(|e| WorktreeError::Internal(e.to_string()))?;

    Ok(json!({
        "ok": true,
        "deleted": true,
        "id": rec.id,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn git_ok(dir: &Path, args: &[&str]) {
        let out = Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[test]
    fn non_git_workspace_fails_cleanly_with_bad_request() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let plain = dir.path().join("plain_dir");
        std::fs::create_dir_all(&plain).unwrap();

        let err = ensure_worktree_for_conversation(&db, &plain, Some("conv_1")).unwrap_err();
        assert!(matches!(err, WorktreeError::BadRequest(_)));
    }

    #[test]
    fn worktree_lifecycle_create_reuse_merge_and_delete() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git_ok(&repo, &["init"]);
        git_ok(&repo, &["config", "user.name", "Tester"]);
        git_ok(&repo, &["config", "user.email", "test@example.com"]);
        std::fs::write(repo.join("README.md"), "base\n").unwrap();
        git_ok(&repo, &["add", "."]);
        git_ok(&repo, &["commit", "-m", "initial"]);

        let wt1 = ensure_worktree_for_conversation(&db, &repo, Some("conv_a")).unwrap();
        assert!(Path::new(&wt1.worktree_path).is_dir());
        let wt1_reused = ensure_worktree_for_conversation(&db, &repo, Some("conv_a")).unwrap();
        assert_eq!(wt1.id, wt1_reused.id);

        // Edit file only in worktree
        std::fs::write(Path::new(&wt1.worktree_path).join("feature.txt"), "isolated work\n").unwrap();
        assert!(!repo.join("feature.txt").exists());

        let merged = merge_worktree(&db, &wt1.id, Some("feat: merge isolated work")).unwrap();
        assert_eq!(merged["ok"], true);
        assert!(repo.join("feature.txt").exists());

        let del = delete_worktree(&db, &wt1.id).unwrap();
        assert_eq!(del["deleted"], true);
        assert!(matches!(
            delete_worktree(&db, &wt1.id),
            Err(WorktreeError::NotFound(_))
        ));
    }
}
