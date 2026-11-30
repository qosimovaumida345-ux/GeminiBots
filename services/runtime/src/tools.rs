use crate::models::FolderTreeNode;
use crate::security::{resolve_within_workspace, scrub_child_env, sha256_bytes};
use anyhow::{anyhow, Context, Result};
use globset::Glob;
use serde::{Deserialize, Serialize};
use similar::TextDiff;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatchProposal {
    pub relative_path: String,
    pub base_sha256: Option<String>,
    pub unified_diff: String,
    pub original_content: String,
    pub proposed_content: String,
    pub added_lines: usize,
    pub removed_lines: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalRunSpec {
    pub executable: String,
    pub args: Vec<String>,
    pub cwd_relative: Option<String>,
    pub timeout_ms: u64,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalRunResult {
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub canceled: bool,
    pub timed_out: bool,
    pub stdout_preview: String,
    pub stderr_preview: String,
    pub full_log: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DetectedTaskCommand {
    pub id: String,
    pub label: String,
    pub kind: String, // test | lint | typecheck | build
    pub executable: String,
    pub args: Vec<String>,
    pub source: String,
}

pub fn build_folder_tree(workspace_root: &Path, max_depth: usize, max_entries: usize) -> Result<FolderTreeNode> {
    let root_name = workspace_root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| workspace_root.to_string_lossy().to_string());
    let mut counter = 0usize;
    build_tree_rec(workspace_root, workspace_root, &root_name, 0, max_depth, &mut counter, max_entries)
}

fn build_tree_rec(
    root: &Path,
    dir: &Path,
    name: &str,
    depth: usize,
    max_depth: usize,
    counter: &mut usize,
    max_entries: usize,
) -> Result<FolderTreeNode> {
    let rel = dir
        .strip_prefix(root)
        .unwrap_or(dir)
        .to_string_lossy()
        .replace('\\', "/");
    let rel_norm = if rel.is_empty() { ".".to_string() } else { rel };

    let mut children = Vec::new();
    if depth < max_depth && *counter < max_entries {
        let mut entries: Vec<_> = std::fs::read_dir(dir)?
            .filter_map(|e| e.ok())
            .filter(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                !matches!(n.as_str(), ".git" | "node_modules" | "target" | "dist" | ".next" | ".turbo")
            })
            .collect();
        entries.sort_by_key(|e| (!e.path().is_dir(), e.file_name().to_string_lossy().to_lowercase()));

        for entry in entries {
            if *counter >= max_entries {
                break;
            }
            *counter += 1;
            let p = entry.path();
            let child_name = entry.file_name().to_string_lossy().to_string();
            if p.is_dir() {
                children.push(build_tree_rec(root, &p, &child_name, depth + 1, max_depth, counter, max_entries)?);
            } else {
                let size = entry.metadata().map(|m| m.len()).ok();
                let c_rel = p
                    .strip_prefix(root)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/");
                children.push(FolderTreeNode {
                    name: child_name,
                    kind: "file".to_string(),
                    relative_path: c_rel,
                    size_bytes: size,
                    children: Vec::new(),
                });
            }
        }
    }

    Ok(FolderTreeNode {
        name: name.to_string(),
        kind: "dir".to_string(),
        relative_path: rel_norm,
        size_bytes: None,
        children,
    })
}

pub fn glob_files(workspace_root: &Path, pattern: &str, limit: usize) -> Result<Vec<String>> {
    let matcher = Glob::new(pattern)?.compile_matcher();
    let mut results = Vec::new();
    for entry in WalkDir::new(workspace_root)
        .into_iter()
        .filter_entry(|e| {
            let n = e.file_name().to_string_lossy();
            n != ".git" && n != "node_modules" && n != "target"
        })
        .filter_map(|e| e.ok())
    {
        if !entry.file_type().is_file() {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(workspace_root) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if matcher.is_match(&rel_str) {
                results.push(rel_str);
                if results.len() >= limit {
                    break;
                }
            }
        }
    }
    Ok(results)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrepMatch {
    pub relative_path: String,
    pub line: usize,
    pub snippet: String,
}

pub fn grep_text(workspace_root: &Path, query: &str, max_matches: usize) -> Result<Vec<GrepMatch>> {
    let needle = query.trim();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let lower = needle.to_lowercase();
    let mut out = Vec::new();
    for entry in WalkDir::new(workspace_root)
        .into_iter()
        .filter_entry(|e| {
            let n = e.file_name().to_string_lossy();
            n != ".git" && n != "node_modules" && n != "target" && n != "dist"
        })
        .filter_map(|e| e.ok())
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) if m.len() <= 2 * 1024 * 1024 => m,
            _ => continue,
        };
        let _ = meta;
        let bytes = match std::fs::read(entry.path()) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.contains(&0) {
            continue; // skip binary files
        }
        let text = decode_lossy_utf8_or_cp1251(&bytes);
        let rel = entry
            .path()
            .strip_prefix(workspace_root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        for (idx, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&lower) {
                out.push(GrepMatch {
                    relative_path: rel.clone(),
                    line: idx + 1,
                    snippet: line.chars().take(240).collect(),
                });
                if out.len() >= max_matches {
                    return Ok(out);
                }
            }
        }
    }
    Ok(out)
}

pub fn read_file_range(
    workspace_root: &Path,
    requested_path: &str,
    start_line: usize,
    end_line: usize,
) -> Result<(String, usize, bool)> {
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    let bytes = std::fs::read(&abs).with_context(|| format!("Failed to read file: {}", abs.display()))?;
    if bytes.contains(&0) {
        return Err(anyhow!("Cannot read binary file as UTF-8 text"));
    }
    let decoded = decode_lossy_utf8_or_cp1251(&bytes);
    let lines: Vec<&str> = decoded.lines().collect();
    let total = lines.len();
    let s = start_line.max(1);
    let e = end_line.max(s).min(total.max(1));
    let mut chunk = String::new();
    for (i, line) in lines.iter().enumerate() {
        let ln = i + 1;
        if ln >= s && ln <= e {
            chunk.push_str(&format!("{ln}: {line}\n"));
        }
    }
    Ok((chunk, total, e < total))
}

fn decode_lossy_utf8_or_cp1251(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (cow, _, _) = encoding_rs::WINDOWS_1251.decode(bytes);
            cow.into_owned()
        }
    }
}

pub fn prepare_patch(
    workspace_root: &Path,
    requested_path: &str,
    new_content: &str,
) -> Result<PatchProposal> {
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    let original = if abs.exists() {
        let b = std::fs::read(&abs)?;
        decode_lossy_utf8_or_cp1251(&b)
    } else {
        String::new()
    };
    let base_sha = if abs.exists() {
        Some(sha256_bytes(original.as_bytes()))
    } else {
        None
    };

    let rel = abs
        .strip_prefix(crate::security::dunce_canonicalize(workspace_root)?)
        .unwrap_or(&abs)
        .to_string_lossy()
        .replace('\\', "/");

    let diff = TextDiff::from_lines(original.as_str(), new_content);
    let unified = diff
        .unified_diff()
        .context_radius(3)
        .header(&format!("a/{rel}"), &format!("b/{rel}"))
        .to_string();

    let mut added = 0usize;
    let mut removed = 0usize;
    for change in diff.iter_all_changes() {
        match change.tag() {
            similar::ChangeTag::Insert => added += 1,
            similar::ChangeTag::Delete => removed += 1,
            similar::ChangeTag::Equal => {}
        }
    }

    Ok(PatchProposal {
        relative_path: rel,
        base_sha256: base_sha,
        unified_diff: unified,
        original_content: original,
        proposed_content: new_content.to_string(),
        added_lines: added,
        removed_lines: removed,
    })
}

pub fn apply_patch(
    workspace_root: &Path,
    requested_path: &str,
    expected_base_sha256: Option<&str>,
    new_content: &str,
) -> Result<String> {
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    let current_sha = if abs.exists() {
        Some(sha256_bytes(&std::fs::read(&abs)?))
    } else {
        None
    };
    if current_sha.as_deref() != expected_base_sha256 {
        return Err(anyhow!(
            "Target file changed externally (SHA mismatch); stale patch canceled"
        ));
    }
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = abs.with_extension("tmp.geminibots");
    std::fs::write(&tmp, new_content.as_bytes())?;
    std::fs::rename(&tmp, &abs)?;
    Ok(sha256_bytes(new_content.as_bytes()))
}

pub fn apply_block_edit_to_text(original: &str, target: &str, replacement: &str) -> Result<String> {
    if target.is_empty() {
        return Err(anyhow!("target block cannot be empty"));
    }
    if !original.contains(target) {
        return Err(anyhow!("Expected target block not found in file"));
    }
    let count = original.matches(target).count();
    if count > 1 {
        return Err(anyhow!(
            "Target block appeared {count} times in file; provide more surrounding context"
        ));
    }
    Ok(original.replacen(target, replacement, 1))
}

pub fn apply_line_range_edit_to_text(
    original: &str,
    start_line: usize,
    end_line: usize,
    replacement: &str,
) -> Result<String> {
    if start_line == 0 || end_line < start_line {
        return Err(anyhow!(
            "Invalid line range: start_line={start_line}, end_line={end_line}"
        ));
    }
    let had_trailing_nl = original.ends_with('\n');
    let mut lines: Vec<String> = original.lines().map(String::from).collect();
    if lines.is_empty() && start_line == 1 {
        lines.push(String::new());
    }
    if start_line > lines.len() {
        return Err(anyhow!(
            "File has only {} lines; line {start_line} does not exist",
            lines.len()
        ));
    }
    let clamped_end = end_line.min(lines.len());
    let repl_norm = replacement.replace("\r\n", "\n");
    let repl_lines: Vec<String> = if repl_norm.is_empty() {
        Vec::new()
    } else {
        repl_norm.trim_end_matches('\n').split('\n').map(String::from).collect()
    };
    lines.splice((start_line - 1)..clamped_end, repl_lines);
    let mut new_content = lines.join("\n");
    if had_trailing_nl && !new_content.ends_with('\n') && !new_content.is_empty() {
        new_content.push('\n');
    }
    Ok(new_content)
}

/// Surgical block replacement: verifies `target` matches uniquely (or first exact match), produces new content + proposal.
pub fn prepare_block_edit(
    workspace_root: &Path,
    requested_path: &str,
    target: &str,
    replacement: &str,
) -> Result<PatchProposal> {
    if target.is_empty() {
        return Err(anyhow!("target block cannot be empty"));
    }
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    if !abs.exists() {
        return Err(anyhow!("File not found: {requested_path}"));
    }
    let original = decode_lossy_utf8_or_cp1251(&std::fs::read(&abs)?);
    let new_content = apply_block_edit_to_text(&original, target, replacement)
        .map_err(|e| anyhow!("{e}: {requested_path}"))?;
    prepare_patch(workspace_root, requested_path, &new_content)
}

/// Surgical 1-based inclusive line-range edit (`start_line..=end_line` replaced by `replacement`).
pub fn prepare_line_range_edit(
    workspace_root: &Path,
    requested_path: &str,
    start_line: usize,
    end_line: usize,
    replacement: &str,
) -> Result<PatchProposal> {
    if start_line == 0 || end_line < start_line {
        return Err(anyhow!(
            "Invalid line range: start_line={start_line}, end_line={end_line}"
        ));
    }
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    if !abs.exists() {
        return Err(anyhow!("File not found: {requested_path}"));
    }
    let original = decode_lossy_utf8_or_cp1251(&std::fs::read(&abs)?);
    let new_content = apply_line_range_edit_to_text(&original, start_line, end_line, replacement)?;
    prepare_patch(workspace_root, requested_path, &new_content)
}

pub fn read_workspace_file_full(
    workspace_root: &Path,
    requested_path: &str,
) -> Result<(String, usize, u64)> {
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    if !abs.exists() || !abs.is_file() {
        return Err(anyhow!("File not found: {requested_path}"));
    }
    let meta = std::fs::metadata(&abs)?;
    if meta.len() > 2 * 1024 * 1024 {
        return Err(anyhow!("File exceeds 2 MB; use read_file_range instead"));
    }
    let bytes = std::fs::read(&abs)?;
    if bytes.contains(&0) {
        return Err(anyhow!("Cannot open binary file in code viewer"));
    }
    let text = decode_lossy_utf8_or_cp1251(&bytes);
    let line_count = text.lines().count().max(1);
    Ok((text, line_count, meta.len()))
}

pub fn delete_workspace_file(workspace_root: &Path, requested_path: &str) -> Result<String> {
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    let can_root = crate::security::dunce_canonicalize(workspace_root)?;
    if abs == can_root {
        return Err(anyhow!("Cannot delete the workspace root directory"));
    }
    if !abs.exists() {
        return Err(anyhow!("File to delete was not found: {requested_path}"));
    }
    if !abs.is_file() {
        return Err(anyhow!("Only regular files can be deleted: {requested_path}"));
    }
    std::fs::remove_file(&abs)?;
    let rel = abs
        .strip_prefix(&can_root)
        .unwrap_or(&abs)
        .to_string_lossy()
        .replace('\\', "/");
    Ok(rel)
}

/// Deterministic Pre-Tool Safety Hook (blocks catastrophic commands, hardcoded secret writes, and unsafe git pushes).
pub fn check_pre_tool_hooks(tool_name: &str, args: &serde_json::Value) -> Result<()> {
    check_pre_tool_hooks_in_workspace(tool_name, args, None)
}

pub fn is_git_push_command(exe: &str, joined_args: &str) -> bool {
    let exe_base = Path::new(exe)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(exe)
        .to_ascii_lowercase();
    let args_l = joined_args.to_ascii_lowercase();
    if exe_base == "git" || exe_base == "git.exe" {
        let toks: Vec<&str> = args_l.split_whitespace().collect();
        let mut i = 0;
        while i < toks.len() {
            let t = toks[i];
            if matches!(t, "-c" | "--git-dir" | "--work-tree" | "--namespace" | "--exec-path") {
                i += 2;
                continue;
            }
            if t.starts_with('-') {
                i += 1;
                continue;
            }
            return t == "push";
        }
        return false;
    }
    let full = format!("{exe_base} {args_l}");
    if let Ok(re) = regex::Regex::new(r"(?i)\bgit(?:\.exe)?(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+push(?:\s|$)") {
        if re.is_match(&full) {
            return true;
        }
    }
    false
}

pub fn check_pre_tool_hooks_in_workspace(
    tool_name: &str,
    args: &serde_json::Value,
    workspace_root: Option<&Path>,
) -> Result<()> {
    if tool_name == "terminal_exec" {
        let exe = args
            .get("executable")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_lowercase();
        let joined_args = args
            .get("args")
            .and_then(|v| v.as_array())
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default()
            .to_lowercase();
        let full = format!("{exe} {joined_args}");
        let dangerous = [
            "rm -rf /",
            "rm -rf ~",
            "rm -rf c:\\",
            "del /s /q c:\\",
            "rd /s /q c:\\",
            "format c:",
            "shutdown ",
            "mkfs.",
            "dd if=",
        ];
        if dangerous.iter().any(|pat| full.contains(pat)) {
            return Err(anyhow!(
                "Safety hook: blocked destructive system command ({full})"
            ));
        }

        if is_git_push_command(&exe, &joined_args) {
            let raw_args_joined = args
                .get("args")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str())
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            check_secret_write_payload(&raw_args_joined)?;

            let effective_ws = workspace_root.map(|p| p.to_path_buf()).or_else(|| {
                args.get("workspace_root")
                    .or_else(|| args.get("cwd"))
                    .and_then(|v| v.as_str())
                    .map(PathBuf::from)
            });
            if let Some(ref ws) = effective_ws {
                if ws.is_dir() {
                    if let Ok(scan) = crate::vault::scan_workspace_for_leaks(ws) {
                        if !scan.ok {
                            let first_hint = scan
                                .findings
                                .first()
                                .map(|f| format!("{}:{} ({})", f.file, f.line, f.rule))
                                .or_else(|| {
                                    scan.tracked_env_files
                                        .first()
                                        .map(|e| format!("tracked env file: {e}"))
                                })
                                .unwrap_or_default();
                            return Err(anyhow!(
                                "Safety hook: blocked `git push` due to {} secret leak(s) and {} tracked .env file(s): {first_hint}",
                                scan.findings.len(),
                                scan.tracked_env_files.len()
                            ));
                        }
                    }
                }
            }
        }
    }
    if matches!(tool_name, "apply_patch" | "edit_file_block" | "edit_file_lines") {
        let text = args
            .get("new_content")
            .or_else(|| args.get("replacement"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        check_secret_write_payload(text)?;
    }
    Ok(())
}

/// Checks outgoing source/code text for leaked credentials or private keys before writing to disk.
pub fn check_secret_write_payload(text: &str) -> Result<()> {
    let secret_markers = [
        "nvapi-",
        "sk-or-v1-",
        "sk_live_",
        "whsec_",
        "ghp_",
        "github_pat_",
        "-----BEGIN RSA PRIVATE KEY-----",
        "-----BEGIN OPENSSH PRIVATE KEY-----",
        "-----BEGIN PRIVATE KEY-----",
        "-----BEGIN EC PRIVATE KEY-----",
    ];
    for m in secret_markers {
        if text.contains(m) {
            return Err(anyhow!(
                "Safety hook: blocked writing raw secret material ({m}...) to disk"
            ));
        }
    }
    let secret_regexes = [
        ("API secret key (sk-...)", r"(?:^|[^A-Za-z0-9_])(sk-(?:proj-|or-v1-)?[A-Za-z0-9_\-]{16,})"),
        ("Bearer token (Bearer ...)", r"(?i)\bBearer\s+[A-Za-z0-9._\-]{16,}"),
        ("Database URL credentials", r"(?i)(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://[^:\s/]+:[^@\s]{4,}@[^\s/]+"),
        ("Google API key (AIza...)", r"AIza[0-9A-Za-z_\-]{20,}"),
        ("AWS Access Key (AKIA...)", r"AKIA[0-9A-Z]{16}"),
    ];
    for (label, pat) in secret_regexes {
        if let Ok(re) = regex::Regex::new(pat) {
            for cap in re.captures_iter(text) {
                let matched = cap.get(1).or_else(|| cap.get(0)).map(|m| m.as_str()).unwrap_or("");
                if !matched.is_empty() && !crate::vault::is_placeholder_credential(matched) {
                    return Err(anyhow!(
                        "Safety hook: blocked writing raw secret material ({label}) to disk"
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Scans backticked relative file path references in a model response and returns any that do not exist inside `workspace_root`.
pub fn verify_response_file_references(workspace_root: Option<&Path>, response_text: &str) -> Vec<String> {
    let Some(ws) = workspace_root else {
        return Vec::new();
    };
    let Ok(re) = regex::Regex::new(r"`([A-Za-z0-9_.\-/\\]+)`") else {
        return Vec::new();
    };
    let mut missing = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let exts = [
        ".rs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".toml", ".py", ".html",
        ".css", ".scss", ".md", ".yaml", ".yml", ".sql",
    ];
    for cap in re.captures_iter(response_text) {
        let token = cap.get(1).map(|m| m.as_str()).unwrap_or("");
        if token.len() < 3
            || token.starts_with('/')
            || token.starts_with("http")
            || token.contains("..")
            || token.contains('*')
        {
            continue;
        }
        let has_sep = token.contains('/') || token.contains('\\');
        let has_ext = exts.iter().any(|e| token.to_ascii_lowercase().ends_with(e));
        if !(has_sep && has_ext) {
            continue;
        }
        if !seen.insert(token.to_string()) {
            continue;
        }
        if let Ok(resolved) = resolve_within_workspace(ws, token) {
            if !resolved.exists() {
                missing.push(token.to_string());
            }
        }
    }
    missing
}

/// Safe read-only Git inspector (`status`, `diff`, `log`).
pub async fn git_inspect(workspace_root: &Path, subcmd: &str) -> Result<String> {
    if !workspace_root.join(".git").exists() {
        return Ok("No .git repository found in this directory.".to_string());
    }
    let args: Vec<String> = match subcmd {
        "status" => vec!["status".into(), "-sb".into()],
        "diff" => vec!["diff".into(), "--stat".into()],
        "diff_full" => vec!["diff".into()],
        "log" => vec!["log".into(), "-n".into(), "10".into(), "--oneline".into()],
        other => return Err(anyhow!("Only read-only git inspection subcommands are permitted: {other}")),
    };
    let (_tx, rx) = watch::channel(false);
    let res = run_terminal_command(
        workspace_root,
        TerminalRunSpec {
            executable: "git".into(),
            args,
            cwd_relative: None,
            timeout_ms: 8_000,
            env: BTreeMap::new(),
        },
        rx,
    )
    .await?;
    Ok(if res.stdout_preview.is_empty() {
        res.stderr_preview
    } else {
        res.stdout_preview
    })
}

/// Reverts only the exact hunks introduced by `agent_after`, preserving independent user edits made afterwards.
pub fn revert_patch_preserving_user_edits(
    workspace_root: &Path,
    requested_path: &str,
    agent_before: &str,
    agent_after: &str,
) -> Result<String> {
    revert_patch_preserving_user_edits_with_existence(
        workspace_root,
        requested_path,
        agent_before,
        agent_after,
        !agent_before.is_empty(),
    )
}

pub fn revert_patch_preserving_user_edits_with_existence(
    workspace_root: &Path,
    requested_path: &str,
    agent_before: &str,
    agent_after: &str,
    existed_before: bool,
) -> Result<String> {
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    if !abs.exists() {
        if !existed_before && agent_before.is_empty() {
            return Ok(sha256_bytes(b""));
        }
        if let Some(parent) = abs.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&abs, agent_before.as_bytes())?;
        return Ok(sha256_bytes(agent_before.as_bytes()));
    }
    let disk_bytes = std::fs::read(&abs)?;
    let current_disk = decode_lossy_utf8_or_cp1251(&disk_bytes);
    if current_disk == agent_after
        || current_disk.replace("\r\n", "\n") == agent_after.replace("\r\n", "\n")
    {
        if !existed_before && agent_before.is_empty() {
            std::fs::remove_file(&abs)?;
            return Ok(sha256_bytes(b""));
        }
        std::fs::write(&abs, agent_before.as_bytes())?;
        return Ok(sha256_bytes(agent_before.as_bytes()));
    }

    // Line-based merge: apply inverse of (agent_before -> agent_after) on top of current_disk when lines don't collide.
    let before_lines: Vec<&str> = agent_before.lines().collect();
    let after_lines: Vec<&str> = agent_after.lines().collect();
    let mut result_lines: Vec<String> = current_disk.lines().map(String::from).collect();

    let diff = TextDiff::from_slices(&before_lines, &after_lines);
    for op in diff.ops().iter().rev() {
        match *op {
            similar::DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                let original_block: Vec<String> = before_lines[old_index..old_index + old_len]
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect();
                if let Some(pos) = find_hunk_in_result(&result_lines, &after_lines, new_index, new_len) {
                    result_lines.splice(pos..pos + new_len, original_block);
                } else {
                    return Err(anyhow!(
                        "Subsequent user edit overlapped the agent-modified line; manual review required"
                    ));
                }
            }
            similar::DiffOp::Insert {
                new_index, new_len, ..
            } => {
                if let Some(pos) = find_hunk_in_result(&result_lines, &after_lines, new_index, new_len) {
                    result_lines.drain(pos..pos + new_len);
                } else {
                    return Err(anyhow!(
                        "Subsequent user edit overlapped the agent-inserted line; manual review required"
                    ));
                }
            }
            similar::DiffOp::Delete {
                old_index,
                old_len,
                new_index,
            } => {
                let restored: Vec<String> = before_lines[old_index..old_index + old_len]
                    .iter()
                    .map(|s| (*s).to_string())
                    .collect();
                let insert_at = find_delete_restore_index(&result_lines, &after_lines, new_index);
                result_lines.splice(insert_at..insert_at, restored);
            }
            similar::DiffOp::Equal { .. } => {}
        }
    }

    if !existed_before && agent_before.is_empty() && !agent_after.is_empty() && result_lines.is_empty() {
        std::fs::remove_file(&abs)?;
        return Ok(sha256_bytes(b""));
    }

    let trailing_nl = if agent_before.ends_with('\n') || current_disk.ends_with('\n') {
        "\n"
    } else {
        ""
    };
    let merged = if result_lines.is_empty() {
        String::new()
    } else {
        format!("{}{}", result_lines.join("\n"), trailing_nl)
    };
    std::fs::write(&abs, merged.as_bytes())?;
    Ok(sha256_bytes(merged.as_bytes()))
}

fn find_hunk_in_result(
    result_lines: &[String],
    after_lines: &[&str],
    new_index: usize,
    new_len: usize,
) -> Option<usize> {
    let inserted = &after_lines[new_index..new_index + new_len];
    if inserted.is_empty() {
        return Some(new_index.min(result_lines.len()));
    }
    for ctx_len in [2usize, 1] {
        let pre_start = new_index.saturating_sub(ctx_len);
        let post_end = (new_index + new_len + ctx_len).min(after_lines.len());
        if pre_start < new_index && post_end > new_index + new_len {
            let full = &after_lines[pre_start..post_end];
            if let Some(pos) = find_subslice_nearest(result_lines, full, pre_start) {
                return Some(pos + (new_index - pre_start));
            }
        }
        if pre_start < new_index {
            let pre_slice = &after_lines[pre_start..new_index + new_len];
            if let Some(pos) = find_subslice_nearest(result_lines, pre_slice, pre_start) {
                return Some(pos + (new_index - pre_start));
            }
        }
        if post_end > new_index + new_len {
            let post_slice = &after_lines[new_index..post_end];
            if let Some(pos) = find_subslice_nearest(result_lines, post_slice, new_index) {
                return Some(pos);
            }
        }
    }
    find_subslice_nearest(result_lines, inserted, new_index)
}

fn find_delete_restore_index(result_lines: &[String], after_lines: &[&str], new_index: usize) -> usize {
    if new_index > 0 {
        for ctx_len in [3usize, 2, 1] {
            let start = new_index.saturating_sub(ctx_len);
            let ctx = &after_lines[start..new_index];
            if !ctx.is_empty() {
                if let Some(pos) = find_subslice_nearest(result_lines, ctx, start) {
                    return pos + ctx.len();
                }
            }
        }
    }
    if new_index < after_lines.len() {
        for ctx_len in [3usize, 2, 1] {
            let end = (new_index + ctx_len).min(after_lines.len());
            let ctx = &after_lines[new_index..end];
            if !ctx.is_empty() {
                if let Some(pos) = find_subslice_nearest(result_lines, ctx, new_index) {
                    return pos;
                }
            }
        }
    }
    new_index.min(result_lines.len())
}

fn find_subslice_nearest(haystack: &[String], needle: &[&str], hint_index: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(hint_index.min(haystack.len()));
    }
    haystack
        .windows(needle.len())
        .enumerate()
        .filter(|(_, w)| w.iter().zip(needle.iter()).all(|(a, b)| a == b))
        .map(|(idx, _)| idx)
        .min_by_key(|&idx| idx.abs_diff(hint_index))
}

pub fn detect_workspace_tasks(workspace_root: &Path) -> Vec<DetectedTaskCommand> {
    let mut tasks = Vec::new();
    let pkg_path = workspace_root.join("package.json");
    if pkg_path.exists() {
        if let Ok(raw) = std::fs::read_to_string(&pkg_path) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(scripts) = v.get("scripts").and_then(|s| s.as_object()) {
                    for name in ["test", "lint", "typecheck", "build", "dev", "preview", "start", "serve"] {
                        if scripts.contains_key(name) {
                            let kind = if matches!(name, "dev" | "preview" | "start" | "serve") {
                                "preview"
                            } else {
                                name
                            };
                            tasks.push(DetectedTaskCommand {
                                id: format!("npm_{name}"),
                                label: format!("npm run {name}"),
                                kind: kind.to_string(),
                                executable: if cfg!(windows) { "npm.cmd".into() } else { "npm".into() },
                                args: vec!["run".into(), name.into()],
                                source: "package.json".into(),
                            });
                        }
                    }
                }
            }
        }
    }
    if !tasks.iter().any(|t| t.kind == "preview") {
        for cand in ["index.html", "public/index.html", "dist/index.html"] {
            if workspace_root.join(cand).exists() {
                let rel_dir = Path::new(cand)
                    .parent()
                    .map(|p| p.to_string_lossy().replace('\\', "/"))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| ".".into());
                tasks.push(DetectedTaskCommand {
                    id: "static_preview".into(),
                    label: format!("Static Preview ({cand})"),
                    kind: "preview".into(),
                    executable: "internal_static".into(),
                    args: vec![rel_dir],
                    source: cand.into(),
                });
                break;
            }
        }
    }
    if workspace_root.join("Cargo.toml").exists() {
        tasks.push(DetectedTaskCommand {
            id: "cargo_test".into(),
            label: "cargo test".into(),
            kind: "test".into(),
            executable: "cargo".into(),
            args: vec!["test".into()],
            source: "Cargo.toml".into(),
        });
        tasks.push(DetectedTaskCommand {
            id: "cargo_check".into(),
            label: "cargo check".into(),
            kind: "typecheck".into(),
            executable: "cargo".into(),
            args: vec!["check".into()],
            source: "Cargo.toml".into(),
        });
    }
    if workspace_root.join("pyproject.toml").exists() || workspace_root.join("pytest.ini").exists() {
        tasks.push(DetectedTaskCommand {
            id: "pytest".into(),
            label: "python -m pytest".into(),
            kind: "test".into(),
            executable: "python".into(),
            args: vec!["-m".into(), "pytest".into()],
            source: "pyproject.toml".into(),
        });
    }
    tasks
}

/// Runs a structured command inside a Windows Job Object (when on Windows) so canceling kills the entire child tree.
pub async fn run_terminal_command(
    workspace_root: &Path,
    spec: TerminalRunSpec,
    mut cancel_rx: watch::Receiver<bool>,
) -> Result<TerminalRunResult> {
    let cwd: PathBuf = match &spec.cwd_relative {
        Some(rel) if !rel.trim().is_empty() && rel != "." => resolve_within_workspace(workspace_root, rel)?,
        _ => crate::security::dunce_canonicalize(workspace_root)?,
    };

    let clean_env = scrub_child_env(&spec.env);
    let mut cmd = Command::new(&spec.executable);
    cmd.args(&spec.args)
        .current_dir(&cwd)
        .env_clear()
        .envs(&clean_env)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW avoids flashing console windows in GUI mode
        cmd.creation_flags(0x08000000);
    }

    let start = Instant::now();
    let mut child = cmd
        .spawn()
        .with_context(|| format!("Failed to launch command: {}", spec.executable))?;

    #[cfg(windows)]
    let _job_guard = child.id().and_then(attach_to_kill_on_close_job);

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let out_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(s) = stdout {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                buf.push_str(&line);
                buf.push('\n');
            }
        }
        buf
    });
    let err_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(s) = stderr {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                buf.push_str(&line);
                buf.push('\n');
            }
        }
        buf
    });

    let timeout = Duration::from_millis(spec.timeout_ms.max(1000));
    let mut canceled = false;
    let mut timed_out = false;

    let status = tokio::select! {
        res = child.wait() => Some(res?),
        _ = tokio::time::sleep(timeout) => {
            timed_out = true;
            let _ = child.kill().await;
            None
        }
        _ = cancel_rx.changed() => {
            if *cancel_rx.borrow() {
                canceled = true;
                let _ = child.kill().await;
            }
            None
        }
    };

    #[cfg(windows)]
    drop(_job_guard); // Dropping Job handle terminates all descendants immediately on cancel/timeout.

    let full_out = out_task.await.unwrap_or_default();
    let full_err = err_task.await.unwrap_or_default();
    let full_log = format!("=== STDOUT ===\n{full_out}\n=== STDERR ===\n{full_err}");
    let limit = 4000usize;
    let truncated = full_out.len() > limit || full_err.len() > limit;

    Ok(TerminalRunResult {
        exit_code: status.and_then(|s| s.code()),
        duration_ms: start.elapsed().as_millis() as u64,
        canceled,
        timed_out,
        stdout_preview: full_out.chars().take(limit).collect(),
        stderr_preview: full_err.chars().take(limit).collect(),
        full_log,
        truncated,
    })
}

#[cfg(windows)]
pub struct JobGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for JobGuard {}

#[cfg(windows)]
impl Drop for JobGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1);
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
pub fn attach_to_kill_on_close_job(pid: u32) -> Option<JobGuard> {
    use std::mem::size_of;
    use std::ptr;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_ALL_ACCESS};

    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok_set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok_set == 0 {
            CloseHandle(job);
            return None;
        }
        let proc_h = OpenProcess(PROCESS_ALL_ACCESS, 0, pid);
        if proc_h.is_null() {
            CloseHandle(job);
            return None;
        }
        let ok_assign = AssignProcessToJobObject(job, proc_h);
        CloseHandle(proc_h);
        if ok_assign == 0 {
            CloseHandle(job);
            return None;
        }
        Some(JobGuard(job))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn revert_preserves_subsequent_user_edits() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        let before = "line1\nline2_buggy\nline3\nuser_tail\n";
        let after = "line1\nline2_fixed\nline3\nuser_tail\n";
        let with_user_edit = "line1\nline2_fixed\nline3\nuser_tail\nuser_added_later\n";
        std::fs::write(ws.join("sample.ts"), with_user_edit).unwrap();

        revert_patch_preserving_user_edits(ws, "sample.ts", before, after).unwrap();
        let final_txt = std::fs::read_to_string(ws.join("sample.ts")).unwrap();
        assert!(final_txt.contains("line2_buggy"));
        assert!(final_txt.contains("user_added_later"));

        // Duplicate block earlier in file must not be touched when reverting second block
        let dup_before = "fn a() {\n  return 0;\n}\nfn b() {\n  return 0;\n}\n";
        let dup_after = "fn a() {\n  return 0;\n}\nfn b() {\n  return 1;\n}\n";
        let dup_disk = "// user header\nfn a() {\n  return 0;\n}\nfn b() {\n  return 1;\n}\n";
        std::fs::write(ws.join("dup.rs"), dup_disk).unwrap();
        revert_patch_preserving_user_edits_with_existence(ws, "dup.rs", dup_before, dup_after, true).unwrap();
        let dup_final = std::fs::read_to_string(ws.join("dup.rs")).unwrap();
        assert_eq!(dup_final, "// user header\nfn a() {\n  return 0;\n}\nfn b() {\n  return 0;\n}\n");

        // Pre-existing 0-byte file is restored to 0 bytes instead of deleted
        std::fs::write(ws.join("keep.txt"), "agent wrote\n").unwrap();
        revert_patch_preserving_user_edits_with_existence(ws, "keep.txt", "", "agent wrote\n", true).unwrap();
        assert!(ws.join("keep.txt").exists());
        assert_eq!(std::fs::read_to_string(ws.join("keep.txt")).unwrap(), "");

        // Newly-created 0-byte file IS deleted when reverted
        std::fs::write(ws.join("created_empty.txt"), "").unwrap();
        revert_patch_preserving_user_edits_with_existence(ws, "created_empty.txt", "", "", false).unwrap();
        assert!(!ws.join("created_empty.txt").exists());

        assert!(is_git_push_command("powershell.exe", "-Command \"git -C sub push origin main\""));
        assert!(!is_git_push_command("git", "log --grep=push"));
    }

    #[test]
    fn line_range_edit_updates_exact_lines_and_produces_diff() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::write(ws.join("calc.js"), "line1\nconst bug = 1;\nconst bad = 2;\nline4\n").unwrap();
        let prop = prepare_line_range_edit(ws, "calc.js", 2, 3, "const fixed = 42;").unwrap();
        assert_eq!(prop.removed_lines, 2);
        assert_eq!(prop.added_lines, 1);
        assert!(prop.unified_diff.contains("-const bug = 1;"));
        assert!(prop.unified_diff.contains("+const fixed = 42;"));
        assert_eq!(prop.proposed_content, "line1\nconst fixed = 42;\nline4\n");
    }

    #[tokio::test]
    async fn terminal_cancel_kills_process_tree() {
        let dir = tempdir().unwrap();
        let (tx, rx) = watch::channel(false);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(180)).await;
            let _ = tx.send(true);
        });
        let spec = TerminalRunSpec {
            executable: "cmd".into(),
            args: vec!["/C".into(), "ping -n 15 127.0.0.1 >nul".into()],
            cwd_relative: None,
            timeout_ms: 10_000,
            env: BTreeMap::new(),
        };
        let res = run_terminal_command(dir.path(), spec, rx).await.unwrap();
        assert!(res.canceled);
        assert!(res.duration_ms < 7500);
    }

    #[test]
    fn secret_hook_blocks_new_key_patterns_and_path_verifier_flags_missing() {
        for bad in [
            "const k = 'ghp_1234567890abcdefghij123456';",
            "const k2 = 'github_pat_11AAAAAA_0123456789abcdef';",
            "const g = 'AIzaSyDummyKeyForTest123456789012345';",
            "const aws = 'AKIA1234567890ABCDEF';",
            "-----BEGIN PRIVATE KEY-----\nABC",
        ] {
            assert!(
                check_secret_write_payload(bad).is_err(),
                "Expected secret hook to block: {bad}"
            );
        }
        assert!(check_secret_write_payload("const ok = 'hello world';").is_ok());

        let dir = tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/real.ts"), "export {};").unwrap();
        let missing = verify_response_file_references(
            Some(dir.path()),
            "Updated `src/real.ts` and referenced `src/ghost_file.ts`.",
        );
        assert_eq!(missing, vec!["src/ghost_file.ts"]);
    }
}
