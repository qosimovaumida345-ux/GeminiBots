use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use walkdir::{DirEntry, WalkDir};

use crate::db::Database;
use crate::security::{dunce_canonicalize, resolve_within_workspace, sha256_bytes};

const MAX_CHECKPOINT_FILES: usize = 5000;
const MAX_CHECKPOINT_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_WATCHER_HASH_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone)]
pub enum CheckpointError {
    BadRequest(String),
    NotFound(String),
    Internal(String),
}

impl std::fmt::Display for CheckpointError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CheckpointError::BadRequest(m)
            | CheckpointError::NotFound(m)
            | CheckpointError::Internal(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for CheckpointError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointManifestEntry {
    pub path: String,
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointSummary {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub workspace_root: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointFileDiff {
    pub path: String,
    pub status: String, // "added" | "modified" | "deleted"
    pub diff: String,
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointDiffReport {
    pub checkpoint_id: String,
    pub name: String,
    pub workspace_root: String,
    pub added: usize,
    pub modified: usize,
    pub deleted: usize,
    pub unchanged: usize,
    pub total_diffs: usize,
    pub diffs: Vec<CheckpointFileDiff>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExternalEditEntry {
    pub path: String,
    pub change_type: String, // "created" | "modified" | "deleted"
    pub detected_at: String,
    pub size_bytes: u64,
    pub modified_at_ms: i64,
}

#[derive(Debug, Clone)]
struct BaselineFileState {
    rel_path: String,
    sha256: String,
    size_bytes: u64,
    #[allow(dead_code)]
    modified_at_ms: i64,
}

#[derive(Debug, Default)]
struct WatcherWorkspaceState {
    baseline: HashMap<String, BaselineFileState>,
    pending: BTreeMap<String, ExternalEditEntry>,
}

static WATCHER_STATE: OnceLock<Mutex<HashMap<String, WatcherWorkspaceState>>> = OnceLock::new();

fn watcher_map() -> &'static Mutex<HashMap<String, WatcherWorkspaceState>> {
    WATCHER_STATE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_ws_key(workspace_root: &Path) -> String {
    let canon = dunce_canonicalize(workspace_root).unwrap_or_else(|_| workspace_root.to_path_buf());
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

fn normalize_rel_display(rel: &Path) -> String {
    rel.to_string_lossy().replace('\\', "/")
}

fn normalize_rel_key(rel_display: &str) -> String {
    let clean = rel_display.replace('\\', "/");
    #[cfg(windows)]
    {
        clean.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        clean
    }
}

fn is_ignored_dir_entry(entry: &DirEntry, root: &Path) -> bool {
    if !entry.file_type().is_dir() {
        return false;
    }
    let name = entry.file_name().to_string_lossy();
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "build"
            | ".next"
            | ".turbo"
            | ".venv"
            | "__pycache__"
            | ".geminibots"
            | ".gemini-bots"
            | ".vite"
            | ".cache"
            | ".parcel-cache"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | ".svelte-kit"
            | ".nuxt"
            | ".output"
            | "coverage"
            | "playwright-report"
            | "test-results"
    ) {
        return true;
    }
    if let Ok(rel) = entry.path().strip_prefix(root) {
        let rel_norm = normalize_rel_display(rel).to_ascii_lowercase();
        if rel_norm == ".geminibots/worktrees"
            || rel_norm == ".gemini-bots/worktrees"
            || rel_norm == ".geminibots/checkpoints"
            || rel_norm == ".gemini-bots/checkpoints"
        {
            return true;
        }
    }
    false
}

fn is_ignored_file_entry(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(lower.as_str(), ".ds_store" | "thumbs.db" | "desktop.ini") {
        return true;
    }
    lower.ends_with(".tmp")
        || lower.ends_with(".temp")
        || lower.ends_with(".swp")
        || lower.ends_with(".swo")
        || lower.ends_with('~')
        || lower.ends_with(".bak")
        || lower.ends_with(".log")
        || lower.ends_with(".tsbuildinfo")
        || lower.ends_with(".db-wal")
        || lower.ends_with(".db-shm")
        || lower.ends_with(".db-journal")
        || lower.ends_with(".sqlite-wal")
        || lower.ends_with(".sqlite-shm")
}

fn modified_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn collect_workspace_files(workspace_root: &Path, max_bytes: u64) -> Result<Vec<(String, PathBuf, std::fs::Metadata)>> {
    let canon_root = dunce_canonicalize(workspace_root)?;
    if !canon_root.is_dir() {
        return Err(anyhow!("Workspace root is not a directory"));
    }
    let mut out = Vec::new();
    let walker = WalkDir::new(&canon_root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || !is_ignored_dir_entry(e, &canon_root));

    for entry in walker.flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let fname = entry.file_name().to_string_lossy();
        if is_ignored_file_entry(&fname) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > max_bytes {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(&canon_root) else {
            continue;
        };
        let rel_str = normalize_rel_display(rel);
        if rel_str.is_empty() {
            continue;
        }
        out.push((rel_str, entry.path().to_path_buf(), meta));
        if out.len() >= MAX_CHECKPOINT_FILES {
            break;
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

fn hash_file_or_meta(path: &Path, size_bytes: u64, mtime_ms: i64) -> String {
    if size_bytes <= MAX_CHECKPOINT_FILE_BYTES {
        if let Ok(bytes) = std::fs::read(path) {
            return sha256_bytes(&bytes);
        }
    }
    format!("meta:{size_bytes}:{mtime_ms}")
}

fn build_baseline_map(workspace_root: &Path) -> Result<HashMap<String, BaselineFileState>> {
    let files = collect_workspace_files(workspace_root, MAX_CHECKPOINT_FILE_BYTES)?;
    let mut baseline = HashMap::new();
    for (rel_path, full_path, meta) in files {
        let size_bytes = meta.len();
        let mtime_ms = modified_ms(&meta);
        let sha = if size_bytes <= MAX_WATCHER_HASH_BYTES {
            hash_file_or_meta(&full_path, size_bytes, mtime_ms)
        } else {
            format!("meta:{size_bytes}:{mtime_ms}")
        };
        let key = normalize_rel_key(&rel_path);
        baseline.insert(
            key,
            BaselineFileState {
                rel_path,
                sha256: sha,
                size_bytes,
                modified_at_ms: mtime_ms,
            },
        );
    }
    Ok(baseline)
}

/// Initializes or resets the External Edit Watcher baseline for `workspace_root`.
pub fn ensure_baseline(workspace_root: &Path) {
    let Ok(canon) = dunce_canonicalize(workspace_root) else {
        return;
    };
    if !canon.is_dir() {
        return;
    }
    let key = normalize_ws_key(&canon);
    let Ok(baseline) = build_baseline_map(&canon) else {
        return;
    };
    if let Ok(mut guard) = watcher_map().lock() {
        guard.insert(
            key,
            WatcherWorkspaceState {
                baseline,
                pending: BTreeMap::new(),
            },
        );
    }
}

/// Seeds the External Edit Watcher baseline only if this workspace is not yet tracked.
pub fn ensure_baseline_if_missing(workspace_root: &Path) {
    let Ok(canon) = dunce_canonicalize(workspace_root) else {
        return;
    };
    if !canon.is_dir() {
        return;
    }
    let key = normalize_ws_key(&canon);
    if let Ok(guard) = watcher_map().lock() {
        if guard.contains_key(&key) {
            return;
        }
    }
    let Ok(baseline) = build_baseline_map(&canon) else {
        return;
    };
    if let Ok(mut guard) = watcher_map().lock() {
        guard.entry(key).or_insert(WatcherWorkspaceState {
            baseline,
            pending: BTreeMap::new(),
        });
    }
}

/// Records a runtime-originated file write/delete/revert so the External Edit Watcher
/// treats it as intentional rather than an unacknowledged external edit.
pub fn record_runtime_write(workspace_root: &Path, target_path: &Path) {
    let Ok(canon_ws) = dunce_canonicalize(workspace_root) else {
        return;
    };
    if !canon_ws.is_dir() {
        return;
    }
    let ws_key = normalize_ws_key(&canon_ws);

    let abs_target = if target_path.is_absolute() {
        dunce_canonicalize(target_path).unwrap_or_else(|_| target_path.to_path_buf())
    } else {
        dunce_canonicalize(&canon_ws.join(target_path)).unwrap_or_else(|_| canon_ws.join(target_path))
    };

    let rel_path = match abs_target.strip_prefix(&canon_ws) {
        Ok(r) => normalize_rel_display(r),
        Err(_) => {
            // Try string prefix fallback with case-insensitive matching on Windows when file already deleted
            let ws_str = normalize_ws_key(&canon_ws);
            let target_str = abs_target.to_string_lossy().replace('\\', "/");
            #[cfg(windows)]
            let target_cmp = target_str.to_ascii_lowercase();
            #[cfg(not(windows))]
            let target_cmp = target_str.clone();
            if let Some(stripped) = target_cmp.strip_prefix(&format!("{ws_str}/")) {
                let offset = target_str.len() - stripped.len();
                target_str[offset..].to_string()
            } else {
                return;
            }
        }
    };
    if rel_path.is_empty() {
        return;
    }
    let rel_key = normalize_rel_key(&rel_path);

    let new_entry = if abs_target.is_file() {
        match std::fs::metadata(&abs_target) {
            Ok(meta) => {
                let size_bytes = meta.len();
                let mtime_ms = modified_ms(&meta);
                let sha256 = if size_bytes <= MAX_WATCHER_HASH_BYTES {
                    hash_file_or_meta(&abs_target, size_bytes, mtime_ms)
                } else {
                    format!("meta:{size_bytes}:{mtime_ms}")
                };
                Some(BaselineFileState {
                    rel_path: rel_path.clone(),
                    sha256,
                    size_bytes,
                    modified_at_ms: mtime_ms,
                })
            }
            Err(_) => None,
        }
    } else {
        None
    };

    let Ok(mut guard) = watcher_map().lock() else {
        return;
    };
    if !guard.contains_key(&ws_key) {
        drop(guard);
        ensure_baseline(&canon_ws);
        return;
    }
    if let Some(ws_state) = guard.get_mut(&ws_key) {
        ws_state.pending.remove(&rel_key);
        match new_entry {
            Some(entry) => {
                ws_state.baseline.insert(rel_key, entry);
            }
            None => {
                ws_state.baseline.remove(&rel_key);
            }
        }
    }
}

pub fn scan_external_edits(workspace_root: &Path) -> Result<Vec<ExternalEditEntry>> {
    let canon_ws = dunce_canonicalize(workspace_root)
        .map_err(|_| anyhow!("Workspace root not found: {}", workspace_root.display()))?;
    if !canon_ws.is_dir() {
        return Err(anyhow!("Workspace root is not a directory"));
    }
    let ws_key = normalize_ws_key(&canon_ws);

    {
        let guard = watcher_map().lock().map_err(|_| anyhow!("Watcher lock"))?;
        if !guard.contains_key(&ws_key) {
            drop(guard);
            ensure_baseline(&canon_ws);
            return Ok(Vec::new());
        }
    }

    let current_files = collect_workspace_files(&canon_ws, MAX_CHECKPOINT_FILE_BYTES)?;
    let now = Utc::now().to_rfc3339();

    let mut guard = watcher_map().lock().map_err(|_| anyhow!("Watcher lock"))?;
    let ws_state = guard.entry(ws_key).or_default();

    let mut seen_keys = HashSet::new();
    for (rel_path, full_path, meta) in current_files {
        let rel_key = normalize_rel_key(&rel_path);
        seen_keys.insert(rel_key.clone());
        let size_bytes = meta.len();
        let mtime_ms = modified_ms(&meta);

        match ws_state.baseline.get(&rel_key) {
            None => {
                ws_state.pending.insert(
                    rel_key,
                    ExternalEditEntry {
                        path: rel_path,
                        change_type: "created".to_string(),
                        detected_at: now.clone(),
                        size_bytes,
                        modified_at_ms: mtime_ms,
                    },
                );
            }
            Some(base) => {
                let current_sha = if size_bytes <= MAX_WATCHER_HASH_BYTES {
                    hash_file_or_meta(&full_path, size_bytes, mtime_ms)
                } else {
                    format!("meta:{size_bytes}:{mtime_ms}")
                };
                if current_sha != base.sha256 || size_bytes != base.size_bytes {
                    ws_state.pending.insert(
                        rel_key,
                        ExternalEditEntry {
                            path: base.rel_path.clone(),
                            change_type: "modified".to_string(),
                            detected_at: now.clone(),
                            size_bytes,
                            modified_at_ms: mtime_ms,
                        },
                    );
                } else {
                    // Reverted externally back to exact baseline
                    ws_state.pending.remove(&rel_key);
                }
            }
        }
    }

    let deleted_keys: Vec<(String, String)> = ws_state
        .baseline
        .iter()
        .filter(|(k, _)| !seen_keys.contains(*k))
        .map(|(k, b)| (k.clone(), b.rel_path.clone()))
        .collect();

    for (rel_key, rel_path) in deleted_keys {
        ws_state.pending.insert(
            rel_key,
            ExternalEditEntry {
                path: rel_path,
                change_type: "deleted".to_string(),
                detected_at: now.clone(),
                size_bytes: 0,
                modified_at_ms: 0,
            },
        );
    }

    Ok(ws_state.pending.values().cloned().collect())
}

pub fn ack_external_edits(workspace_root: &Path, paths: Option<&[String]>) -> Result<usize> {
    let canon_ws = dunce_canonicalize(workspace_root)
        .map_err(|_| anyhow!("Workspace root not found: {}", workspace_root.display()))?;
    if !canon_ws.is_dir() {
        return Err(anyhow!("Workspace root is not a directory"));
    }
    let ws_key = normalize_ws_key(&canon_ws);
    let fresh_baseline = build_baseline_map(&canon_ws)?;

    let mut guard = watcher_map().lock().map_err(|_| anyhow!("Watcher lock"))?;
    let ws_state = guard.entry(ws_key).or_default();

    let acked = match paths {
        Some(list) if !list.is_empty() => {
            let mut count = 0usize;
            for raw in list {
                let rk = normalize_rel_key(raw.trim().trim_start_matches("./"));
                if ws_state.pending.remove(&rk).is_some() {
                    count += 1;
                }
                if let Some(fresh) = fresh_baseline.get(&rk) {
                    ws_state.baseline.insert(rk, fresh.clone());
                } else {
                    ws_state.baseline.remove(&rk);
                }
            }
            count
        }
        _ => {
            let count = ws_state.pending.len();
            ws_state.pending.clear();
            ws_state.baseline = fresh_baseline;
            count
        }
    };

    Ok(acked)
}

pub fn create_checkpoint(
    db: &Database,
    data_dir: &Path,
    workspace_root: &Path,
    name: &str,
    description: Option<&str>,
) -> std::result::Result<CheckpointSummary, CheckpointError> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err(CheckpointError::BadRequest(
            "Checkpoint name cannot be empty".to_string(),
        ));
    }
    let canon_ws = dunce_canonicalize(workspace_root).map_err(|_| {
        CheckpointError::BadRequest(format!(
            "Workspace root not found: {}",
            workspace_root.display()
        ))
    })?;
    if !canon_ws.is_dir() {
        return Err(CheckpointError::BadRequest(
            "Workspace root must be a directory".to_string(),
        ));
    }

    ensure_baseline_if_missing(&canon_ws);

    let files = collect_workspace_files(&canon_ws, MAX_CHECKPOINT_FILE_BYTES)
        .map_err(|e| CheckpointError::Internal(e.to_string()))?;

    let id = format!("chk_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let storage_dir = data_dir.join("checkpoints").join(&id);
    let files_dir = storage_dir.join("files");
    std::fs::create_dir_all(&files_dir)
        .map_err(|e| CheckpointError::Internal(format!("Failed to create checkpoint dir: {e}")))?;

    let mut manifest = Vec::with_capacity(files.len());
    let mut total_bytes: u64 = 0;

    for (rel_path, full_path, meta) in files {
        let bytes = std::fs::read(&full_path)
            .map_err(|e| CheckpointError::Internal(format!("Read error on {}: {e}", rel_path)))?;
        let sha256 = sha256_bytes(&bytes);
        let size_bytes = meta.len();
        total_bytes = total_bytes.saturating_add(size_bytes);

        let dest = files_dir.join(Path::new(&rel_path));
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                CheckpointError::Internal(format!("Failed creating snapshot subdir: {e}"))
            })?;
        }
        std::fs::write(&dest, &bytes)
            .map_err(|e| CheckpointError::Internal(format!("Failed writing snapshot file: {e}")))?;

        manifest.push(CheckpointManifestEntry {
            path: rel_path,
            sha256,
            size_bytes,
        });
    }

    let now = Utc::now().to_rfc3339();
    let ws_str = canon_ws.to_string_lossy().to_string();
    let storage_str = storage_dir.to_string_lossy().to_string();
    let desc_clean = description
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let manifest_json = serde_json::to_string(&manifest)
        .map_err(|e| CheckpointError::Internal(e.to_string()))?;

    let conn = db
        .conn
        .lock()
        .map_err(|_| CheckpointError::Internal("DB lock poison".to_string()))?;
    conn.execute(
        "INSERT INTO workspace_checkpoints(id, name, description, workspace_root, storage_dir, file_count, total_bytes, manifest_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            id,
            trimmed_name,
            desc_clean,
            ws_str,
            storage_str,
            manifest.len() as i64,
            total_bytes as i64,
            manifest_json,
            now
        ],
    )
    .map_err(|e| CheckpointError::Internal(e.to_string()))?;

    Ok(CheckpointSummary {
        id,
        name: trimmed_name.to_string(),
        description: desc_clean,
        workspace_root: ws_str,
        file_count: manifest.len(),
        total_bytes,
        created_at: now,
    })
}

pub fn list_checkpoints(
    db: &Database,
    workspace_root: Option<&Path>,
) -> std::result::Result<Vec<CheckpointSummary>, CheckpointError> {
    let norm_filter = workspace_root.map(normalize_ws_key);
    let conn = db
        .conn
        .lock()
        .map_err(|_| CheckpointError::Internal("DB lock poison".to_string()))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, description, workspace_root, file_count, total_bytes, created_at
             FROM workspace_checkpoints ORDER BY created_at DESC, rowid DESC",
        )
        .map_err(|e| CheckpointError::Internal(e.to_string()))?;

    let rows: Vec<CheckpointSummary> = stmt
        .query_map([], |r| {
            Ok(CheckpointSummary {
                id: r.get(0)?,
                name: r.get(1)?,
                description: r.get(2)?,
                workspace_root: r.get(3)?,
                file_count: r.get::<_, i64>(4).unwrap_or(0).max(0) as usize,
                total_bytes: r.get::<_, i64>(5).unwrap_or(0).max(0) as u64,
                created_at: r.get(6)?,
            })
        })
        .map_err(|e| CheckpointError::Internal(e.to_string()))?
        .filter_map(|x| x.ok())
        .filter(|cp| match &norm_filter {
            Some(target) => normalize_ws_key(Path::new(&cp.workspace_root)) == *target,
            None => true,
        })
        .collect();
    Ok(rows)
}

struct StoredCheckpoint {
    summary: CheckpointSummary,
    storage_dir: PathBuf,
    manifest: Vec<CheckpointManifestEntry>,
}

fn load_checkpoint(
    db: &Database,
    checkpoint_id: &str,
) -> std::result::Result<StoredCheckpoint, CheckpointError> {
    let conn = db
        .conn
        .lock()
        .map_err(|_| CheckpointError::Internal("DB lock poison".to_string()))?;
    let row: Option<(String, String, Option<String>, String, String, i64, i64, String, String)> = conn
        .query_row(
            "SELECT id, name, description, workspace_root, storage_dir, file_count, total_bytes, manifest_json, created_at
             FROM workspace_checkpoints WHERE id = ?1",
            params![checkpoint_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                ))
            },
        )
        .optional()
        .map_err(|e| CheckpointError::Internal(e.to_string()))?;

    let Some((id, name, description, workspace_root, storage_dir, file_count, total_bytes, manifest_json, created_at)) = row else {
        return Err(CheckpointError::NotFound(format!(
            "Checkpoint '{}' not found",
            checkpoint_id
        )));
    };

    let manifest: Vec<CheckpointManifestEntry> =
        serde_json::from_str(&manifest_json).unwrap_or_default();

    Ok(StoredCheckpoint {
        summary: CheckpointSummary {
            id,
            name,
            description,
            workspace_root,
            file_count: file_count.max(0) as usize,
            total_bytes: total_bytes.max(0) as u64,
            created_at,
        },
        storage_dir: PathBuf::from(storage_dir),
        manifest,
    })
}

fn build_unified_diff(rel_path: &str, old_bytes: &[u8], new_bytes: &[u8]) -> (String, usize, usize) {
    let old_text = match std::str::from_utf8(old_bytes) {
        Ok(s) => s.to_string(),
        Err(_) => return (format!("--- a/{rel_path}\n+++ b/{rel_path}\nBinary files differ\n"), 0, 0),
    };
    let new_text = match std::str::from_utf8(new_bytes) {
        Ok(s) => s.to_string(),
        Err(_) => return (format!("--- a/{rel_path}\n+++ b/{rel_path}\nBinary files differ\n"), 0, 0),
    };
    let diff = similar::TextDiff::from_lines(&old_text, &new_text);
    let mut additions = 0usize;
    let mut deletions = 0usize;
    for change in diff.iter_all_changes() {
        match change.tag() {
            similar::ChangeTag::Insert => additions += 1,
            similar::ChangeTag::Delete => deletions += 1,
            similar::ChangeTag::Equal => {}
        }
    }
    let unified = diff
        .unified_diff()
        .context_radius(3)
        .header(&format!("a/{rel_path}"), &format!("b/{rel_path}"))
        .to_string();
    (unified, additions, deletions)
}

pub fn diff_checkpoint(
    db: &Database,
    checkpoint_id: &str,
    workspace_override: Option<&Path>,
) -> std::result::Result<CheckpointDiffReport, CheckpointError> {
    let stored = load_checkpoint(db, checkpoint_id)?;
    let ws_root = workspace_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(&stored.summary.workspace_root));
    let canon_ws = dunce_canonicalize(&ws_root)
        .map_err(|_| CheckpointError::BadRequest("Workspace root not found".to_string()))?;

    let current_files = collect_workspace_files(&canon_ws, MAX_CHECKPOINT_FILE_BYTES)
        .map_err(|e| CheckpointError::Internal(e.to_string()))?;

    let mut current_map: BTreeMap<String, (String, PathBuf)> = BTreeMap::new();
    for (rel_path, full_path, _) in current_files {
        current_map.insert(normalize_rel_key(&rel_path), (rel_path, full_path));
    }

    let files_dir = stored.storage_dir.join("files");
    let mut cp_keys = HashSet::new();
    let mut added = 0usize;
    let mut modified = 0usize;
    let mut deleted = 0usize;
    let mut unchanged = 0usize;
    let mut diffs = Vec::new();

    for entry in &stored.manifest {
        let key = normalize_rel_key(&entry.path);
        cp_keys.insert(key.clone());
        let snap_file = files_dir.join(Path::new(&entry.path));
        let snap_bytes = std::fs::read(&snap_file).unwrap_or_default();

        match current_map.get(&key) {
            None => {
                deleted += 1;
                let (unified, adds, dels) = build_unified_diff(&entry.path, &snap_bytes, &[]);
                diffs.push(CheckpointFileDiff {
                    path: entry.path.clone(),
                    status: "deleted".to_string(),
                    diff: unified,
                    additions: adds,
                    deletions: dels,
                });
            }
            Some((_, cur_path)) => {
                let cur_bytes = std::fs::read(cur_path).unwrap_or_default();
                let cur_sha = sha256_bytes(&cur_bytes);
                if cur_sha != entry.sha256 {
                    modified += 1;
                    let (unified, adds, dels) =
                        build_unified_diff(&entry.path, &snap_bytes, &cur_bytes);
                    diffs.push(CheckpointFileDiff {
                        path: entry.path.clone(),
                        status: "modified".to_string(),
                        diff: unified,
                        additions: adds,
                        deletions: dels,
                    });
                } else {
                    unchanged += 1;
                }
            }
        }
    }

    for (key, (rel_path, cur_path)) in &current_map {
        if !cp_keys.contains(key) {
            added += 1;
            let cur_bytes = std::fs::read(cur_path).unwrap_or_default();
            let (unified, adds, dels) = build_unified_diff(rel_path, &[], &cur_bytes);
            diffs.push(CheckpointFileDiff {
                path: rel_path.clone(),
                status: "added".to_string(),
                diff: unified,
                additions: adds,
                deletions: dels,
            });
        }
    }

    diffs.sort_by(|a, b| a.path.cmp(&b.path));
    let total_diffs = diffs.len();

    Ok(CheckpointDiffReport {
        checkpoint_id: stored.summary.id,
        name: stored.summary.name,
        workspace_root: canon_ws.to_string_lossy().to_string(),
        added,
        modified,
        deleted,
        unchanged,
        total_diffs,
        diffs,
    })
}

pub fn restore_checkpoint(
    db: &Database,
    checkpoint_id: &str,
    workspace_override: Option<&Path>,
) -> std::result::Result<Value, CheckpointError> {
    let stored = load_checkpoint(db, checkpoint_id)?;
    let ws_root = workspace_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(&stored.summary.workspace_root));
    let canon_ws = dunce_canonicalize(&ws_root)
        .map_err(|_| CheckpointError::BadRequest("Workspace root not found".to_string()))?;

    let files_dir = stored.storage_dir.join("files");
    let mut cp_keys = HashSet::new();
    let mut restored_files = Vec::new();
    let mut deleted_files = Vec::new();

    for entry in &stored.manifest {
        cp_keys.insert(normalize_rel_key(&entry.path));
        let dest = resolve_within_workspace(&canon_ws, &entry.path)
            .map_err(|e| CheckpointError::BadRequest(e.to_string()))?;
        let src = files_dir.join(Path::new(&entry.path));
        let bytes = std::fs::read(&src).map_err(|e| {
            CheckpointError::Internal(format!("Missing snapshot file '{}': {e}", entry.path))
        })?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| CheckpointError::Internal(e.to_string()))?;
        }
        std::fs::write(&dest, &bytes)
            .map_err(|e| CheckpointError::Internal(format!("Failed restoring '{}': {e}", entry.path)))?;
        record_runtime_write(&canon_ws, &dest);
        restored_files.push(entry.path.clone());
    }

    // Remove tracked workspace files added after the checkpoint
    let current_files = collect_workspace_files(&canon_ws, MAX_CHECKPOINT_FILE_BYTES)
        .map_err(|e| CheckpointError::Internal(e.to_string()))?;
    for (rel_path, full_path, _) in current_files {
        let key = normalize_rel_key(&rel_path);
        if !cp_keys.contains(&key) {
            if let Ok(validated) = resolve_within_workspace(&canon_ws, &rel_path) {
                if validated == full_path && std::fs::remove_file(&validated).is_ok() {
                    record_runtime_write(&canon_ws, &validated);
                    deleted_files.push(rel_path);
                }
            }
        }
    }

    // Ensure baseline reflects the restored snapshot cleanly with zero false-positive pending edits
    ensure_baseline(&canon_ws);

    Ok(json!({
        "ok": true,
        "restored_checkpoint_id": stored.summary.id,
        "name": stored.summary.name,
        "workspace_root": canon_ws.to_string_lossy().to_string(),
        "restored_count": restored_files.len(),
        "deleted_count": deleted_files.len(),
        "restored_files": restored_files,
        "deleted_files": deleted_files,
    }))
}

pub fn delete_checkpoint(
    db: &Database,
    checkpoint_id: &str,
) -> std::result::Result<bool, CheckpointError> {
    let stored = load_checkpoint(db, checkpoint_id)?;
    let conn = db
        .conn
        .lock()
        .map_err(|_| CheckpointError::Internal("DB lock poison".to_string()))?;
    let affected = conn
        .execute(
            "DELETE FROM workspace_checkpoints WHERE id = ?1",
            params![checkpoint_id],
        )
        .map_err(|e| CheckpointError::Internal(e.to_string()))?;
    if affected == 0 {
        return Err(CheckpointError::NotFound(format!(
            "Checkpoint '{}' not found",
            checkpoint_id
        )));
    }
    if stored.storage_dir.exists() {
        let _ = std::fs::remove_dir_all(&stored.storage_dir);
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn checkpoint_create_diff_restore_and_delete_roundtrip() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let data_dir = dir.path().join("data");
        let ws = dir.path().join("ws_cp_test");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src/app.rs"), "fn main() { println!(\"v1\"); }\n").unwrap();
        std::fs::write(ws.join("keep.txt"), "unchanged").unwrap();

        let cp = create_checkpoint(&db, &data_dir, &ws, "v1-snap", Some("before edits")).unwrap();
        assert_eq!(cp.name, "v1-snap");
        assert_eq!(cp.file_count, 2);

        let list = list_checkpoints(&db, Some(&ws)).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, cp.id);

        // Mutate workspace: modify app.rs and add extra.txt
        std::fs::write(ws.join("src/app.rs"), "fn main() { println!(\"v2\"); }\n").unwrap();
        std::fs::write(ws.join("extra.txt"), "new file").unwrap();

        let diff = diff_checkpoint(&db, &cp.id, None).unwrap();
        assert_eq!(diff.modified, 1);
        assert_eq!(diff.added, 1);
        assert_eq!(diff.deleted, 0);
        assert_eq!(diff.unchanged, 1);
        assert!(diff.diffs.iter().any(|d| d.path == "src/app.rs" && d.diff.contains("v2")));

        // Restore should bring back v1 and remove extra.txt without creating external edit alerts
        ensure_baseline(&ws);
        let restored = restore_checkpoint(&db, &cp.id, None).unwrap();
        assert_eq!(restored["ok"], true);
        assert_eq!(
            std::fs::read_to_string(ws.join("src/app.rs")).unwrap(),
            "fn main() { println!(\"v1\"); }\n"
        );
        assert!(!ws.join("extra.txt").exists());
        let edits_after_restore = scan_external_edits(&ws).unwrap();
        assert!(edits_after_restore.is_empty(), "Restore must not trigger external edits");

        assert!(delete_checkpoint(&db, &cp.id).unwrap());
        assert!(matches!(
            delete_checkpoint(&db, &cp.id),
            Err(CheckpointError::NotFound(_))
        ));
    }

    #[test]
    fn external_edit_watcher_distinguishes_runtime_and_external_edits() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws_watch_test");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("runtime.txt"), "initial\n").unwrap();
        std::fs::write(ws.join("external.txt"), "aaa\n").unwrap();

        ensure_baseline(&ws);
        assert!(scan_external_edits(&ws).unwrap().is_empty());

        // Runtime-originated write must NOT trigger external edit detection
        std::fs::write(ws.join("runtime.txt"), "runtime-updated\n").unwrap();
        record_runtime_write(&ws, &ws.join("runtime.txt"));
        assert!(scan_external_edits(&ws).unwrap().is_empty());

        // External write with same byte length must STILL be detected via sha256
        std::fs::write(ws.join("external.txt"), "bbb\n").unwrap();
        let detected = scan_external_edits(&ws).unwrap();
        assert_eq!(detected.len(), 1);
        assert_eq!(detected[0].path, "external.txt");
        assert_eq!(detected[0].change_type, "modified");

        // Ack clears pending edits and advances baseline
        let acked = ack_external_edits(&ws, None).unwrap();
        assert_eq!(acked, 1);
        assert!(scan_external_edits(&ws).unwrap().is_empty());
    }

    #[test]
    fn external_edit_watcher_ignores_runtime_scratchpad_and_transient_files() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws_ignore_test");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src/main.ts"), "export const v = 1;\n").unwrap();

        ensure_baseline(&ws);
        assert!(scan_external_edits(&ws).unwrap().is_empty());

        // Agent scratchpad, bundler cache, logs, SQLite WAL, and tsbuildinfo must NEVER trigger external edits
        std::fs::create_dir_all(ws.join(".geminibots")).unwrap();
        std::fs::create_dir_all(ws.join(".vite")).unwrap();
        std::fs::write(ws.join(".geminibots/scratchpad.md"), "# Notes\n").unwrap();
        std::fs::write(ws.join(".vite/deps.js"), "// bundled\n").unwrap();
        std::fs::write(ws.join("dev.log"), "running\n").unwrap();
        std::fs::write(ws.join("app.db-wal"), "wal-bytes").unwrap();
        std::fs::write(ws.join("tsconfig.tsbuildinfo"), "{}").unwrap();
        assert!(
            scan_external_edits(&ws).unwrap().is_empty(),
            "Transient/runtime/cache files must not spam external edits"
        );

        // Genuine external source modification still surfaces cleanly
        std::fs::write(ws.join("src/main.ts"), "export const v = 2;\n").unwrap();
        let edits = scan_external_edits(&ws).unwrap();
        assert_eq!(edits.len(), 1);
        assert_eq!(edits[0].path, "src/main.ts");
        assert_eq!(ack_external_edits(&ws, None).unwrap(), 1);
        assert!(scan_external_edits(&ws).unwrap().is_empty());
    }
}
