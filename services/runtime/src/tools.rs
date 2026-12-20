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

pub fn line_hash_tag(line: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in line.trim().as_bytes() {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("{:02x}", (hash ^ (hash >> 8)) & 0xff)
}

pub fn read_file_range(
    workspace_root: &Path,
    requested_path: &str,
    start_line: usize,
    end_line: usize,
) -> Result<(String, usize, bool)> {
    read_file_range_with_options(workspace_root, requested_path, start_line, end_line, false)
}

pub fn is_secret_or_credential_path(requested_path: &str) -> bool {
    let trimmed = requested_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let normalized = trimmed.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();
    let filename = lower.rsplit('/').next().unwrap_or(&lower);
    if matches!(filename, ".env.example" | ".env.sample" | ".env.template") {
        return false;
    }
    if filename == ".env" || filename.starts_with(".env.") {
        return true;
    }
    if filename.ends_with(".pem") || filename.ends_with(".key") {
        return true;
    }
    if matches!(
        filename,
        "id_rsa"
            | "id_ed25519"
            | ".git-credentials"
            | ".npmrc"
            | "credentials.json"
            | "secrets.json"
            | "login data"
            | "cookies"
            | "local state"
    ) {
        return true;
    }
    if (filename.starts_with("id_rsa.") || filename.starts_with("id_ed25519."))
        && !filename.ends_with(".pub")
    {
        return true;
    }
    false
}

pub fn read_file_range_with_options(
    workspace_root: &Path,
    requested_path: &str,
    start_line: usize,
    end_line: usize,
    hashed: bool,
) -> Result<(String, usize, bool)> {
    read_file_range_with_approval(workspace_root, requested_path, start_line, end_line, hashed, false)
}

pub fn read_file_range_with_approval(
    workspace_root: &Path,
    requested_path: &str,
    start_line: usize,
    end_line: usize,
    hashed: bool,
    allow_secret: bool,
) -> Result<(String, usize, bool)> {
    if !allow_secret && is_secret_or_credential_path(requested_path) {
        return Err(anyhow!(
            "Safety guard: blocked reading secret/credential file '{requested_path}' without explicit user approval"
        ));
    }
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    if !allow_secret {
        if let Some(name) = abs.file_name().and_then(|s| s.to_str()) {
            if is_secret_or_credential_path(name) {
                return Err(anyhow!(
                    "Safety guard: blocked reading secret/credential file '{requested_path}' without explicit user approval"
                ));
            }
        }
    }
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
            if hashed {
                let tag = line_hash_tag(line);
                chunk.push_str(&format!("L{ln}#{tag}|{line}\n"));
            } else {
                chunk.push_str(&format!("{ln}: {line}\n"));
            }
        }
    }
    Ok((chunk, total, e < total))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RelatedExportHint {
    pub path: String,
    pub symbols: Vec<String>,
}

pub fn extract_related_exports_hints(
    workspace_root: &Path,
    requested_path: &str,
    max_hints: usize,
) -> Option<String> {
    let abs = resolve_within_workspace(workspace_root, requested_path).ok()?;
    let ext = abs
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    if !matches!(ext.as_str(), "ts" | "tsx" | "js" | "jsx" | "mjs" | "rs" | "py") {
        return None;
    }
    let text = std::fs::read_to_string(&abs).ok()?;
    let parent_dir = abs.parent()?;
    let mut candidate_rel_paths: Vec<PathBuf> = Vec::new();
    let re_js_import =
        regex::Regex::new(r#"(?m)(?:from|require\s*\(|import\s*\()\s*['"](\.\.?/[^'"]+)['"]"#).ok()?;
    let re_rs_mod = regex::Regex::new(r"(?m)^\s*(?:pub\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;").ok()?;
    let re_py_rel = regex::Regex::new(r"(?m)^\s*from\s+(\.[A-Za-z0-9_.]*)\s+import\s+").ok()?;

    if matches!(ext.as_str(), "ts" | "tsx" | "js" | "jsx" | "mjs") {
        for line in text.lines().take(70) {
            if let Some(cap) = re_js_import.captures(line) {
                let rel_spec = cap[1].trim();
                let cleaned = rel_spec
                    .strip_suffix(".js")
                    .or_else(|| rel_spec.strip_suffix(".mjs"))
                    .unwrap_or(rel_spec);
                for cand_ext in ["ts", "tsx", "js", "jsx", "mjs"] {
                    let p = parent_dir.join(format!("{cleaned}.{cand_ext}"));
                    if p.is_file() {
                        candidate_rel_paths.push(p);
                        break;
                    }
                    let idx_p = parent_dir.join(cleaned).join(format!("index.{cand_ext}"));
                    if idx_p.is_file() {
                        candidate_rel_paths.push(idx_p);
                        break;
                    }
                }
            }
        }
    } else if ext == "rs" {
        for line in text.lines().take(80) {
            if let Some(cap) = re_rs_mod.captures(line) {
                let m = &cap[1];
                let p1 = parent_dir.join(format!("{m}.rs"));
                let p2 = parent_dir.join(m).join("mod.rs");
                if p1.is_file() {
                    candidate_rel_paths.push(p1);
                } else if p2.is_file() {
                    candidate_rel_paths.push(p2);
                }
            }
        }
    } else if ext == "py" {
        for line in text.lines().take(70) {
            if let Some(cap) = re_py_rel.captures(line) {
                let mod_spec = cap[1].trim_start_matches('.').replace('.', "/");
                if !mod_spec.is_empty() {
                    let p = parent_dir.join(format!("{mod_spec}.py"));
                    if p.is_file() {
                        candidate_rel_paths.push(p);
                    }
                }
            }
        }
    }

    let ws_canon = crate::security::dunce_canonicalize(workspace_root).ok()?;
    let re_export_sym = regex::Regex::new(
        r"(?m)^(?:export\s+(?:async\s+)?(?:function|const|let|class|interface|type|enum)\s+|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const)\s+|(?:async\s+)?def\s+|class\s+)([A-Za-z_][A-Za-z0-9_]*)",
    )
    .ok()?;

    let mut hints: Vec<RelatedExportHint> = Vec::new();
    let mut seen_paths = std::collections::HashSet::new();
    for p in candidate_rel_paths {
        let Ok(canon) = crate::security::dunce_canonicalize(&p) else {
            continue;
        };
        if !canon.starts_with(&ws_canon) || canon == abs {
            continue;
        }
        let rel_display = canon
            .strip_prefix(&ws_canon)
            .unwrap_or(&canon)
            .to_string_lossy()
            .replace('\\', "/");
        if !seen_paths.insert(rel_display.clone()) {
            continue;
        }
        let Ok(src) = std::fs::read_to_string(&canon) else {
            continue;
        };
        let mut syms = Vec::new();
        for cap in re_export_sym.captures_iter(&src) {
            let name = cap[1].to_string();
            if !syms.contains(&name) {
                syms.push(name);
            }
            if syms.len() >= 10 {
                break;
            }
        }
        if !syms.is_empty() {
            hints.push(RelatedExportHint {
                path: rel_display,
                symbols: syms,
            });
            if hints.len() >= max_hints.max(1) {
                break;
            }
        }
    }

    if hints.is_empty() {
        return None;
    }
    let summary = hints
        .into_iter()
        .map(|h| format!("- {}: {}", h.path, h.symbols.join(", ")))
        .collect::<Vec<_>>()
        .join("\n");
    let capped: String = summary.chars().take(780).collect();
    Some(format!("Related local exports:\n{capped}"))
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
    let raw_bytes = if abs.exists() {
        Some(std::fs::read(&abs)?)
    } else {
        None
    };
    let original = raw_bytes
        .as_deref()
        .map(decode_lossy_utf8_or_cp1251)
        .unwrap_or_default();
    let base_sha = raw_bytes.as_deref().map(sha256_bytes);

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
    static ATOMIC_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = ATOMIC_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp_name = format!(
        ".{}.{}.{}.tmp.geminibots",
        abs.file_name().and_then(|s| s.to_str()).unwrap_or("patch"),
        std::process::id(),
        seq
    );
    let tmp = abs.with_file_name(tmp_name);
    if let Err(err) = std::fs::write(&tmp, new_content.as_bytes()) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    if let Err(err) = std::fs::rename(&tmp, &abs) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    crate::checkpoints::record_runtime_write(workspace_root, &abs);
    Ok(sha256_bytes(new_content.as_bytes()))
}

fn leading_indent(line: &str) -> &str {
    let idx = line
        .find(|c: char| c != ' ' && c != '\t')
        .unwrap_or(line.len());
    &line[..idx]
}

fn reindent_replacement_lines(
    repl_lines: &[&str],
    target_base_indent: &str,
    matched_base_indent: &str,
) -> Vec<String> {
    repl_lines
        .iter()
        .map(|line| {
            if line.trim().is_empty() {
                String::new()
            } else if !target_base_indent.is_empty() && line.starts_with(target_base_indent) {
                format!("{matched_base_indent}{}", &line[target_base_indent.len()..])
            } else if target_base_indent.is_empty() {
                let extra = leading_indent(line);
                if extra.is_empty() {
                    format!("{matched_base_indent}{line}")
                } else {
                    format!("{matched_base_indent}{line}")
                }
            } else {
                (*line).to_string()
            }
        })
        .collect()
}

pub fn apply_block_edit_to_text(original: &str, target: &str, replacement: &str) -> Result<String> {
    if target.is_empty() {
        return Err(anyhow!("target block cannot be empty"));
    }
    if original.contains(target) {
        let count = original.matches(target).count();
        if count > 1 {
            return Err(anyhow!(
                "Target block appeared {count} times in file; provide more surrounding context"
            ));
        }
        return Ok(original.replacen(target, replacement, 1));
    }

    // H3.6: Safe indentation-normalized unique fallback (applies ONLY on strictly 1 unique match)
    let line_sep = if original.contains("\r\n") { "\r\n" } else { "\n" };
    let had_trailing_nl = original.ends_with('\n');
    let orig_norm = original.replace("\r\n", "\n");
    let orig_lines: Vec<&str> = orig_norm
        .trim_end_matches('\n')
        .split('\n')
        .collect();
    let target_norm = target.replace("\r\n", "\n");
    let target_lines: Vec<&str> = target_norm
        .trim_end_matches('\n')
        .split('\n')
        .collect();
    if target_lines.is_empty() || !target_lines.iter().any(|l| !l.trim().is_empty()) {
        return Err(anyhow!("Expected target block not found in file"));
    }

    let win_len = target_lines.len();
    let mut matched_starts: Vec<usize> = Vec::new();
    if win_len <= orig_lines.len() {
        for start in 0..=(orig_lines.len() - win_len) {
            let all_match = (0..win_len)
                .all(|k| orig_lines[start + k].trim_start() == target_lines[k].trim_start());
            if all_match {
                matched_starts.push(start);
            }
        }
    }

    if matched_starts.len() > 1 {
        return Err(anyhow!(
            "Target block matched {} locations with normalized indentation; provide more surrounding context",
            matched_starts.len()
        ));
    }
    if matched_starts.is_empty() {
        return Err(anyhow!("Expected target block not found in file"));
    }

    let match_start = matched_starts[0];
    let first_orig_nonempty = orig_lines[match_start..match_start + win_len]
        .iter()
        .find(|l| !l.trim().is_empty())
        .copied()
        .unwrap_or(orig_lines[match_start]);
    let first_target_nonempty = target_lines
        .iter()
        .find(|l| !l.trim().is_empty())
        .copied()
        .unwrap_or(target_lines[0]);
    let matched_indent = leading_indent(first_orig_nonempty);
    let target_indent = leading_indent(first_target_nonempty);

    let repl_norm = replacement.replace("\r\n", "\n");
    let repl_raw_lines: Vec<&str> = if repl_norm.is_empty() {
        Vec::new()
    } else {
        repl_norm.trim_end_matches('\n').split('\n').collect()
    };
    let repl_adjusted =
        reindent_replacement_lines(&repl_raw_lines, target_indent, matched_indent);

    let mut out_lines: Vec<String> = orig_lines.iter().map(|s| (*s).to_string()).collect();
    out_lines.splice(match_start..(match_start + win_len), repl_adjusted);
    let mut out = out_lines.join(line_sep);
    if had_trailing_nl && !out.ends_with('\n') && !out.is_empty() {
        out.push_str(line_sep);
    }
    Ok(out)
}

pub fn parse_line_anchor(anchor: &str) -> Result<(usize, Option<String>)> {
    let trimmed = anchor.trim().trim_start_matches(['L', 'l']);
    if let Some((num_part, hash_part)) = trimmed.split_once('#') {
        let ln: usize = num_part
            .trim()
            .parse()
            .map_err(|_| anyhow!("Invalid line number in anchor '{anchor}'"))?;
        if ln == 0 {
            return Err(anyhow!("Anchor line number must be >= 1"));
        }
        let hash_clean = hash_part
            .split('|')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if hash_clean.is_empty() {
            Ok((ln, None))
        } else {
            Ok((ln, Some(hash_clean)))
        }
    } else {
        let ln: usize = trimmed
            .parse()
            .map_err(|_| anyhow!("Invalid line anchor '{anchor}' (expected e.g. 'L42#ab')"))?;
        if ln == 0 {
            return Err(anyhow!("Anchor line number must be >= 1"));
        }
        Ok((ln, None))
    }
}

pub fn apply_hashed_edit_to_text(
    original: &str,
    start_anchor: &str,
    end_anchor: Option<&str>,
    replacement: &str,
) -> Result<String> {
    let (start_line, start_hash) = parse_line_anchor(start_anchor)?;
    let (end_line, end_hash) = match end_anchor.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ea) => parse_line_anchor(ea)?,
        None => (start_line, start_hash.clone()),
    };
    if end_line < start_line {
        return Err(anyhow!(
            "Invalid anchor range: start line {start_line} > end line {end_line}"
        ));
    }

    let line_sep = if original.contains("\r\n") { "\r\n" } else { "\n" };
    let had_trailing_nl = original.ends_with('\n');
    let orig_norm = original.replace("\r\n", "\n");
    let mut lines: Vec<String> = if orig_norm.is_empty() {
        Vec::new()
    } else {
        orig_norm
            .trim_end_matches('\n')
            .split('\n')
            .map(String::from)
            .collect()
    };
    if start_line > lines.len() || end_line > lines.len() {
        return Err(anyhow!(
            "Anchor out of bounds: file has {} line(s), requested L{start_line}..L{end_line}",
            lines.len()
        ));
    }

    let format_ctx = |center_s: usize, center_e: usize, all_lines: &[String]| -> String {
        let lo = center_s.saturating_sub(2).max(1);
        let hi = (center_e + 2).min(all_lines.len());
        (lo..=hi)
            .map(|ln| {
                let raw = &all_lines[ln - 1];
                format!("L{ln}#{}|{raw}", line_hash_tag(raw))
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    if let Some(ref exp_h) = start_hash {
        let actual_h = line_hash_tag(&lines[start_line - 1]);
        if actual_h != *exp_h {
            return Err(anyhow!(
                "Hash mismatch at L{start_line}: expected #{exp_h}, actual #{actual_h}. Re-anchored lines:\n{}",
                format_ctx(start_line, end_line, &lines)
            ));
        }
    }
    if let Some(ref exp_eh) = end_hash {
        let actual_eh = line_hash_tag(&lines[end_line - 1]);
        if actual_eh != *exp_eh {
            return Err(anyhow!(
                "Hash mismatch at L{end_line}: expected #{exp_eh}, actual #{actual_eh}. Re-anchored lines:\n{}",
                format_ctx(start_line, end_line, &lines)
            ));
        }
    }

    let repl_norm = replacement.replace("\r\n", "\n");
    let repl_lines: Vec<String> = if repl_norm.is_empty() {
        Vec::new()
    } else {
        repl_norm
            .trim_end_matches('\n')
            .split('\n')
            .map(String::from)
            .collect()
    };
    lines.splice((start_line - 1)..end_line, repl_lines);
    let mut out = lines.join(line_sep);
    if had_trailing_nl && !out.ends_with('\n') && !out.is_empty() {
        out.push_str(line_sep);
    }
    Ok(out)
}

pub fn prepare_hashed_edit(
    workspace_root: &Path,
    requested_path: &str,
    start_anchor: &str,
    end_anchor: Option<&str>,
    replacement: &str,
) -> Result<PatchProposal> {
    let abs = resolve_within_workspace(workspace_root, requested_path)?;
    if !abs.exists() {
        return Err(anyhow!("File not found: {requested_path}"));
    }
    let original = decode_lossy_utf8_or_cp1251(&std::fs::read(&abs)?);
    let new_content = apply_hashed_edit_to_text(&original, start_anchor, end_anchor, replacement)
        .map_err(|e| anyhow!("{e} ({requested_path})"))?;
    prepare_patch(workspace_root, requested_path, &new_content)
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
    crate::checkpoints::record_runtime_write(workspace_root, &abs);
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

pub fn is_irreversible_release_or_destructive_cmd(exe: &str, joined_args: &str) -> bool {
    if is_git_push_command(exe, joined_args) {
        return true;
    }
    let exe_base = Path::new(exe)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(exe)
        .to_ascii_lowercase();
    let full = format!("{exe_base} {}", joined_args.to_ascii_lowercase());
    const RELEASE_OR_DESTRUCTIVE_PATTERNS: &[&str] = &[
        r"(?i)\b(?:npm|pnpm|yarn|bun|cargo)(?:\.cmd|\.exe)?\s+publish\b",
        r"(?i)\bgit(?:\.exe)?(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+reset\s+[^\n]*--hard\b",
        r"(?i)\bgit(?:\.exe)?(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+clean\b[^\n]*(?:-[a-z]*f[a-z]*d[a-z]*x|-[a-z]*f[a-z]*x[a-z]*d|-[a-z]*d[a-z]*f[a-z]*x|-[a-z]*d[a-z]*x[a-z]*f|-[a-z]*x[a-z]*f[a-z]*d|-[a-z]*x[a-z]*d[a-z]*f)",
        r"(?i)\bgit(?:\.exe)?(?:\s+-[^\s]+(?:\s+[^\s]+)?)*\s+clean\b(?=[^\n]*(?:^|\s)-f(?:\s|$))(?=[^\n]*(?:^|\s)-d(?:\s|$))(?=[^\n]*(?:^|\s)-x(?:\s|$))",
        r"(?i)\bgh(?:\.exe)?\s+repo\s+delete\b",
        r"(?i)\bvercel(?:\.cmd|\.exe)?\s+(?:deploy\s+)?[^\n]*--prod\b",
        r"(?i)\bwrangler(?:\.cmd|\.exe)?\s+(?:deploy|publish)\b",
        r"(?i)\bdocker(?:\.exe)?\s+push\b",
    ];
    for pat in RELEASE_OR_DESTRUCTIVE_PATTERNS {
        if let Ok(re) = regex::Regex::new(pat) {
            if re.is_match(&full) {
                return true;
            }
        }
    }
    false
}

pub fn check_dangerous_shell_command(raw_command: &str, workspace_root: Option<&Path>) -> Result<()> {
    let lower = raw_command.to_ascii_lowercase();
    let direct_substrings = [
        "rm -rf /",
        "rm -fr /",
        "rm -rf ~",
        "rm -fr ~",
        "rm -rf c:\\",
        "rm -fr c:\\",
        "rm -rf c:/",
        "rm -fr c:/",
        "del /s /q c:\\",
        "rd /s /q c:\\",
        "rmdir /s /q c:\\",
        "shutdown ",
        "mkfs.",
        "dd if=",
        "clear-disk",
        "format-volume",
        "diskpart",
        "bcdedit",
        "vssadmin delete shadows",
        "cipher /w",
        "set-mppreference",
        "netsh advfirewall",
        "set-executionpolicy",
    ];
    if let Some(pat) = direct_substrings.iter().find(|pat| lower.contains(**pat)) {
        return Err(anyhow!(
            "Safety hook: blocked destructive/OS-security command ({pat})"
        ));
    }

    let regex_blocks: &[(&str, &str)] = &[
        ("disk format command", r"(?i)\bformat\s+[a-z]:"),
        ("rm -rf root/home/drive", r"(?i)\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\s+(?:/\s*$|/\*|~|\$home|\$env:userprofile|%userprofile%|[a-z]:[\\/])"),
        ("rmdir /s /q root/system/home", r"(?i)\b(?:rmdir|rd)\s+/s\s+/q\s+['\x22]?(?:[a-z]:[\\/](?:windows|program files|users)?(?:[\\/]|['\x22]|\s|$)|\\(?:$|\s)|%userprofile%|%systemroot%|\$env:userprofile|\$home|~)"),
        ("reg add/delete security key", r"(?i)\breg(?:\.exe)?\s+(?:add|delete)\s+[^\n]*(?:hklm|hkey_local_machine|\\sam\b|\\security\b|\\policies\b|windows defender|winlogon|\\run(?:once)?\b|executionpolicy)"),
        ("icacls/takeown system directory", r"(?i)\b(?:icacls|takeown)(?:\.exe)?(?:\s+/[a-z]+)*\s+['\x22]?(?:[a-z]:[\\/](?:windows|system32|syswow64|program files)|\x22?[a-z]:[\\/]\s|%systemroot%|%windir%)"),
        ("sc delete/config service tampering", r"(?i)\bsc(?:\.exe)?\s+(?:delete|config)\b"),
        ("net user account tampering", r"(?i)\bnet(?:\.exe)?\s+user\b"),
        ("powershell encoded command", r"(?i)\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*(?:\s-(?:encodedcommand|enc|en|e)\s+[A-Za-z0-9+/=]{8,}|\s-(?:encodedcommand|enc)\b)"),
    ];
    for (label, pat) in regex_blocks {
        if let Ok(re) = regex::Regex::new(pat) {
            if re.is_match(raw_command) {
                return Err(anyhow!(
                    "Safety hook: blocked destructive/OS-security command ({label})"
                ));
            }
        }
    }

    if let Ok(re_ri) = regex::Regex::new(r"(?i)\b(?:remove-item|ri)\b([^\n;|]+)") {
        for cap in re_ri.captures_iter(raw_command) {
            let clause = cap.get(1).map(|m| m.as_str()).unwrap_or("");
            let cl = clause.to_ascii_lowercase();
            let has_recurse = cl.contains("-recurse") || regex::Regex::new(r"(?i)\s-r(?:\s|$)").is_ok_and(|r| r.is_match(clause));
            let has_force = cl.contains("-force") || regex::Regex::new(r"(?i)\s-fo(?:\s|$)").is_ok_and(|r| r.is_match(clause));
            if has_recurse && has_force {
                let target_raw = regex::Regex::new(r"(?i)(?:-path|-literalpath)\s+(['\x22][^'\x22]+['\x22]|[^\s]+)")
                    .ok()
                    .and_then(|r| r.captures(clause))
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().trim_matches(|ch| ch == '\'' || ch == '"'))
                    .or_else(|| {
                        clause
                            .split_whitespace()
                            .find(|tok| !tok.starts_with('-'))
                            .map(|tok| tok.trim_matches(|ch| ch == '\'' || ch == '"'))
                    })
                    .unwrap_or("");
                if target_raw.is_empty() {
                    return Err(anyhow!(
                        "Safety hook: blocked ambiguous Remove-Item -Recurse -Force"
                    ));
                }
                let tl = target_raw.to_ascii_lowercase();
                let clearly_outside = tl.starts_with('~')
                    || tl.starts_with("$home")
                    || tl.starts_with("$env:userprofile")
                    || tl.starts_with("%userprofile%")
                    || tl.starts_with("%systemroot%")
                    || tl.contains("..")
                    || tl == "/"
                    || tl == "\\";
                if clearly_outside {
                    return Err(anyhow!(
                        "Safety hook: blocked Remove-Item -Recurse -Force outside workspace ({target_raw})"
                    ));
                }
                let tp = Path::new(target_raw);
                if tp.is_absolute() {
                    let allowed_inside = workspace_root.is_some_and(|ws| {
                        let ws_norm = ws.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_ascii_lowercase();
                        let t_norm = target_raw.replace('\\', "/").to_ascii_lowercase();
                        t_norm == ws_norm || t_norm.starts_with(&format!("{ws_norm}/"))
                    });
                    if !allowed_inside {
                        return Err(anyhow!(
                            "Safety hook: blocked Remove-Item -Recurse -Force outside workspace ({target_raw})"
                        ));
                    }
                }
            }
        }
    }
    Ok(())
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
            .unwrap_or("");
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
        let full_raw = format!("{exe} {raw_args_joined}");
        let effective_ws = workspace_root.map(|p| p.to_path_buf()).or_else(|| {
            args.get("workspace_root")
                .or_else(|| args.get("cwd"))
                .and_then(|v| v.as_str())
                .map(PathBuf::from)
        });
        check_dangerous_shell_command(&full_raw, effective_ws.as_deref())?;

        if is_git_push_command(&exe.to_lowercase(), &raw_args_joined.to_lowercase()) {
            check_secret_write_payload(&raw_args_joined)?;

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
    if matches!(
        tool_name,
        "apply_patch" | "edit_file_block" | "edit_file_lines" | "edit_file_hashed" | "write_file"
    ) {
        let text = args
            .get("new_content")
            .or_else(|| args.get("content"))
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
        crate::checkpoints::record_runtime_write(workspace_root, &abs);
        return Ok(sha256_bytes(agent_before.as_bytes()));
    }
    let disk_bytes = std::fs::read(&abs)?;
    let current_disk = decode_lossy_utf8_or_cp1251(&disk_bytes);
    if current_disk == agent_after
        || current_disk.replace("\r\n", "\n") == agent_after.replace("\r\n", "\n")
    {
        if !existed_before && agent_before.is_empty() {
            std::fs::remove_file(&abs)?;
            crate::checkpoints::record_runtime_write(workspace_root, &abs);
            return Ok(sha256_bytes(b""));
        }
        std::fs::write(&abs, agent_before.as_bytes())?;
        crate::checkpoints::record_runtime_write(workspace_root, &abs);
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
        crate::checkpoints::record_runtime_write(workspace_root, &abs);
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
    crate::checkpoints::record_runtime_write(workspace_root, &abs);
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
    cancel_rx: watch::Receiver<bool>,
) -> Result<TerminalRunResult> {
    run_terminal_command_streaming(workspace_root, spec, cancel_rx, |_, _| {}).await
}

/// Runs a structured command inside a Windows Job Object (when on Windows) and streams
/// live `stdout`/`stderr` lines as they arrive.
pub async fn run_terminal_command_streaming<F>(
    workspace_root: &Path,
    spec: TerminalRunSpec,
    mut cancel_rx: watch::Receiver<bool>,
    on_chunk: F,
) -> Result<TerminalRunResult>
where
    F: Fn(&str, &str) + Send + Sync + 'static,
{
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
    let on_chunk = std::sync::Arc::new(on_chunk);
    let on_chunk_out = on_chunk.clone();
    let on_chunk_err = on_chunk;

    let out_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(s) = stdout {
            let mut reader = BufReader::new(s);
            let mut raw = Vec::new();
            while let Ok(n) = reader.read_until(b'\n', &mut raw).await {
                if n == 0 {
                    break;
                }
                let line = decode_lossy_utf8_or_cp1251(&raw)
                    .trim_end_matches(&['\r', '\n'][..])
                    .to_string();
                on_chunk_out("stdout", &line);
                buf.push_str(&line);
                buf.push('\n');
                raw.clear();
            }
        }
        buf
    });
    let err_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(s) = stderr {
            let mut reader = BufReader::new(s);
            let mut raw = Vec::new();
            while let Ok(n) = reader.read_until(b'\n', &mut raw).await {
                if n == 0 {
                    break;
                }
                let line = decode_lossy_utf8_or_cp1251(&raw)
                    .trim_end_matches(&['\r', '\n'][..])
                    .to_string();
                on_chunk_err("stderr", &line);
                buf.push_str(&line);
                buf.push('\n');
                raw.clear();
            }
        }
        buf
    });

    let timeout = Duration::from_millis(spec.timeout_ms.max(1000));
    let mut canceled = false;
    let mut timed_out = false;

    let wait_cancel = async {
        loop {
            if *cancel_rx.borrow() {
                break;
            }
            if cancel_rx.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    };

    let status = tokio::select! {
        res = child.wait() => Some(res?),
        _ = tokio::time::sleep(timeout) => {
            timed_out = true;
            let _ = child.kill().await;
            None
        }
        _ = wait_cancel => {
            canceled = true;
            let _ = child.kill().await;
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
unsafe impl Sync for JobGuard {}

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
fn attach_job_internal(pid: u32, with_limits: bool) -> Option<JobGuard> {
    use std::mem::size_of;
    use std::ptr;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_PROCESS_MEMORY,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_ALL_ACCESS};

    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        let mut ok_set = 0;
        if with_limits {
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
                | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
            info.BasicLimitInformation.ActiveProcessLimit = 128;
            info.ProcessMemoryLimit = 8usize * 1024 * 1024 * 1024;
            ok_set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
        }
        if ok_set == 0 {
            let mut fallback: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            fallback.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            ok_set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &fallback as *const _ as *const _,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
        }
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

#[cfg(windows)]
pub fn attach_to_kill_on_close_job(pid: u32) -> Option<JobGuard> {
    attach_job_internal(pid, true)
}

/// Attaches kill-on-job-close without memory/process caps for GPU/Chromium child trees.
#[cfg(windows)]
pub fn attach_to_kill_on_close_job_unlimited(pid: u32) -> Option<JobGuard> {
    attach_job_internal(pid, false)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitConflictHunk {
    pub index: usize,
    pub current_label: String,
    pub incoming_label: String,
    pub current_content: String,
    pub incoming_content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_content: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitConflictFile {
    pub path: String,
    pub hunks: Vec<GitConflictHunk>,
}

struct ParsedHunkSpan {
    hunk: GitConflictHunk,
    start_line_idx: usize,
    end_line_idx: usize,
}

fn parse_conflict_spans(content: &str) -> Vec<ParsedHunkSpan> {
    let norm = content.replace("\r\n", "\n");
    let lines: Vec<&str> = norm.split('\n').collect();
    let mut out = Vec::new();
    let mut i = 0usize;

    while i < lines.len() {
        if let Some(cur_rest) = lines[i].strip_prefix("<<<<<<<") {
            let start_idx = i;
            let current_label = cur_rest.trim().to_string();
            let mut cur_lines: Vec<&str> = Vec::new();
            let mut base_lines: Option<Vec<&str>> = None;
            let mut inc_lines: Vec<&str> = Vec::new();
            let mut state = 0u8; // 0 = current, 1 = base, 2 = incoming
            let mut end_idx = None;
            let mut incoming_label = String::new();
            let mut j = i + 1;

            while j < lines.len() {
                let line = lines[j];
                if state == 0 && line.starts_with("|||||||") {
                    base_lines = Some(Vec::new());
                    state = 1;
                } else if (state == 0 || state == 1) && line.starts_with("=======") && line.trim() == "=======" {
                    state = 2;
                } else if state == 2 {
                    if let Some(inc_rest) = line.strip_prefix(">>>>>>>") {
                        incoming_label = inc_rest.trim().to_string();
                        end_idx = Some(j);
                        break;
                    }
                    inc_lines.push(line);
                } else if state == 1 {
                    if let Some(ref mut bl) = base_lines {
                        bl.push(line);
                    }
                } else {
                    cur_lines.push(line);
                }
                j += 1;
            }

            if let Some(end_line_idx) = end_idx {
                let idx = out.len();
                out.push(ParsedHunkSpan {
                    hunk: GitConflictHunk {
                        index: idx,
                        current_label,
                        incoming_label,
                        current_content: cur_lines.join("\n"),
                        incoming_content: inc_lines.join("\n"),
                        base_content: base_lines.map(|b| b.join("\n")),
                        start_line: start_idx + 1,
                        end_line: end_line_idx + 1,
                    },
                    start_line_idx: start_idx,
                    end_line_idx,
                });
                i = end_line_idx + 1;
                continue;
            }
        }
        i += 1;
    }

    out
}

pub fn parse_conflict_hunks(content: &str) -> Vec<GitConflictHunk> {
    parse_conflict_spans(content)
        .into_iter()
        .map(|s| s.hunk)
        .collect()
}

pub fn scan_git_conflicts(workspace_root: &Path) -> Result<Vec<GitConflictFile>> {
    let canon = crate::security::dunce_canonicalize(workspace_root)
        .map_err(|_| anyhow!("Workspace root not found: {}", workspace_root.display()))?;
    if !canon.is_dir() {
        return Err(anyhow!("Workspace root must be a directory"));
    }

    let mut seen_rel = std::collections::BTreeSet::<String>::new();

    // 1. Check git unmerged files if workspace is inside a git repo
    let mut git_cmd = std::process::Command::new("git");
    git_cmd
        .current_dir(&canon)
        .args(["diff", "--name-only", "--diff-filter=U"]);
    let scrubbed = scrub_child_env(&BTreeMap::new());
    git_cmd.env_clear();
    git_cmd.envs(&scrubbed);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        git_cmd.creation_flags(0x0800_0000);
    }
    if let Ok(out) = git_cmd.output() {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let clean = line.trim().replace('\\', "/");
                if !clean.is_empty() {
                    seen_rel.insert(clean);
                }
            }
        }
    }

    // 2. Also walk workspace text files so working-tree conflict markers are always discovered
    let walker = WalkDir::new(&canon)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_dir() {
                let name = e.file_name().to_string_lossy();
                return !matches!(
                    name.as_ref(),
                    ".git" | "node_modules" | "target" | "dist" | "build" | ".geminibots" | ".gemini-bots"
                );
            }
            true
        });

    for entry in walker.flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        if bytes.contains(&0) {
            continue;
        }
        let text = decode_lossy_utf8_or_cp1251(&bytes);
        if text.contains("<<<<<<<") && text.contains("=======") && text.contains(">>>>>>>") {
            if let Ok(rel) = entry.path().strip_prefix(&canon) {
                seen_rel.insert(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }

    let mut files = Vec::new();
    for rel in seen_rel {
        if let Ok(abs) = resolve_within_workspace(&canon, &rel) {
            if let Ok(bytes) = std::fs::read(&abs) {
                if bytes.contains(&0) {
                    continue;
                }
                let text = decode_lossy_utf8_or_cp1251(&bytes);
                let hunks = parse_conflict_hunks(&text);
                if !hunks.is_empty() {
                    files.push(GitConflictFile { path: rel, hunks });
                }
            }
        }
    }

    Ok(files)
}

pub fn smart_merge_conflict_hunk(hunk: &GitConflictHunk, instruction: Option<&str>) -> String {
    let inst = instruction
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if inst.contains("keep current") || inst.contains("only current") || inst.contains("prefer current") {
        return hunk.current_content.clone();
    }
    if inst.contains("keep incoming") || inst.contains("only incoming") || inst.contains("prefer incoming") {
        return hunk.incoming_content.clone();
    }
    if hunk.current_content.trim().is_empty() {
        return hunk.incoming_content.clone();
    }
    if hunk.incoming_content.trim().is_empty() {
        return hunk.current_content.clone();
    }
    if hunk.current_content == hunk.incoming_content {
        return hunk.current_content.clone();
    }

    // Merge line-by-line preserving current lines first, appending non-duplicate incoming lines
    let mut merged: Vec<String> = Vec::new();
    let mut existing = std::collections::HashSet::<String>::new();
    for line in hunk.current_content.lines() {
        merged.push(line.to_string());
        let trimmed = line.trim().to_string();
        if !trimmed.is_empty() {
            existing.insert(trimmed);
        }
    }
    for line in hunk.incoming_content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if !merged.last().is_some_and(|l| l.is_empty()) {
                merged.push(String::new());
            }
        } else if !existing.contains(trimmed) {
            merged.push(line.to_string());
            existing.insert(trimmed.to_string());
        }
    }
    merged.join("\n")
}

pub async fn resolve_git_conflict_async(
    db: Option<&crate::db::Database>,
    workspace_root: &Path,
    path: &str,
    hunk_index: Option<usize>,
    strategy: &str,
    instruction: Option<&str>,
    apply: bool,
) -> std::result::Result<serde_json::Value, (u16, String)> {
    let strat = strategy.trim().to_ascii_lowercase();
    if !matches!(strat.as_str(), "current" | "incoming" | "both" | "ai") {
        return Err((
            400,
            format!("Invalid strategy '{strategy}': expected current|incoming|both|ai"),
        ));
    }
    let canon_ws = crate::security::dunce_canonicalize(workspace_root)
        .map_err(|_| (400, format!("Workspace root not found: {}", workspace_root.display())))?;
    let abs = resolve_within_workspace(&canon_ws, path).map_err(|e| (400, e.to_string()))?;
    if !abs.is_file() {
        return Err((404, format!("Conflicted file not found: {path}")));
    }
    let bytes = std::fs::read(&abs).map_err(|e| (500, format!("Failed reading file: {e}")))?;
    let original = decode_lossy_utf8_or_cp1251(&bytes);
    let spans = parse_conflict_spans(&original);
    if spans.is_empty() {
        return Err((400, format!("No git conflict markers found in '{path}'")));
    }

    if let Some(target_idx) = hunk_index {
        if target_idx >= spans.len() {
            return Err((
                400,
                format!("hunk_index {target_idx} out of range (found {} hunks)", spans.len()),
            ));
        }
    }

    let mut ai_replacements: std::collections::HashMap<usize, String> =
        std::collections::HashMap::new();
    if strat == "ai" {
        // Attempt LLM resolution if a connected/configured provider is available; otherwise fallback cleanly
        if let Some(database) = db {
            if let Ok(mut providers) = crate::providers::list_providers(database) {
                providers.sort_by_key(|p| {
                    if p.is_custom && p.has_key {
                        0u8
                    } else if p.has_key && p.id != "gemini_studio" {
                        1u8
                    } else if p.has_key {
                        2u8
                    } else {
                        3u8
                    }
                });
                if let Some(prov) = providers.into_iter().find(|p| p.has_key || (p.status == "Ready" && p.default_model.is_some())) {
                    let cached_models = crate::providers::list_cached_models(database, Some(&prov.id), false).unwrap_or_default();
                    let model_id_opt = prov
                        .default_model
                        .clone()
                        .or_else(|| cached_models.first().map(|m| m.id.clone()));
                    if let Some(model_id) = model_id_opt {
                        for span in &spans {
                            if hunk_index.is_some_and(|idx| idx != span.hunk.index) {
                                continue;
                            }
                            let user_inst = instruction.unwrap_or("Cleanly combine both changes preserving correctness.");
                            let prompt = format!(
                                "Resolve this git merge conflict for `{}`.\nInstruction: {}\n\nCurrent ({}):\n```\n{}\n```\n\nIncoming ({}):\n```\n{}\n```\n\nOutput ONLY the resolved code with zero conflict markers and no markdown fences.",
                                path,
                                user_inst,
                                span.hunk.current_label,
                                span.hunk.current_content,
                                span.hunk.incoming_label,
                                span.hunk.incoming_content
                            );
                            let msgs = vec![crate::providers::ChatMessagePayload {
                                role: "user".to_string(),
                                content: prompt,
                                reasoning_content: None,
                                content_parts: None,
                                tool_call_id: None,
                                tool_calls: None,
                            }];
                            if let Ok(res) = tokio::time::timeout(
                                Duration::from_secs(10),
                                crate::providers::chat_completion(
                                    database,
                                    &prov.id,
                                    &model_id,
                                    &msgs,
                                    &[],
                                    2048,
                                ),
                            )
                            .await
                            {
                                if let Ok(completion) = res {
                                    let trimmed = completion.content.trim();
                                    let without_open = if let Some(rest) = trimmed.strip_prefix("```") {
                                        rest.split_once('\n').map(|(_, body)| body).unwrap_or(rest)
                                    } else {
                                        trimmed
                                    };
                                    let cleaned = without_open
                                        .trim_end()
                                        .strip_suffix("```")
                                        .unwrap_or(without_open)
                                        .trim()
                                        .to_string();
                                    if !cleaned.is_empty()
                                        && !cleaned.contains("<<<<<<<")
                                        && !cleaned.contains(">>>>>>>")
                                    {
                                        ai_replacements.insert(span.hunk.index, cleaned);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let had_crlf = original.contains("\r\n");
    let had_trailing_nl = original.ends_with('\n');
    let norm = original.replace("\r\n", "\n");
    let lines: Vec<&str> = norm.split('\n').collect();
    let mut out_lines: Vec<String> = Vec::new();
    let mut cursor = 0usize;

    for span in &spans {
        while cursor < span.start_line_idx {
            out_lines.push(lines[cursor].to_string());
            cursor += 1;
        }
        let should_resolve = hunk_index.is_none_or(|idx| idx == span.hunk.index);
        if should_resolve {
            let replacement = match strat.as_str() {
                "current" => span.hunk.current_content.clone(),
                "incoming" => span.hunk.incoming_content.clone(),
                "both" => {
                    if span.hunk.current_content.is_empty() {
                        span.hunk.incoming_content.clone()
                    } else if span.hunk.incoming_content.is_empty() {
                        span.hunk.current_content.clone()
                    } else {
                        format!(
                            "{}\n{}",
                            span.hunk.current_content, span.hunk.incoming_content
                        )
                    }
                }
                "ai" => ai_replacements
                    .remove(&span.hunk.index)
                    .unwrap_or_else(|| smart_merge_conflict_hunk(&span.hunk, instruction)),
                _ => unreachable!(),
            };
            if !replacement.is_empty() {
                for l in replacement.replace("\r\n", "\n").lines() {
                    out_lines.push(l.to_string());
                }
            }
        } else {
            for l in &lines[span.start_line_idx..=span.end_line_idx] {
                out_lines.push((*l).to_string());
            }
        }
        cursor = span.end_line_idx + 1;
    }
    while cursor < lines.len() {
        out_lines.push(lines[cursor].to_string());
        cursor += 1;
    }

    // Avoid extra trailing empty element from split('\n') on trailing newline
    if had_trailing_nl && out_lines.last().is_some_and(|l| l.is_empty()) {
        out_lines.pop();
    }
    let sep = if had_crlf { "\r\n" } else { "\n" };
    let mut resolved_content = out_lines.join(sep);
    if had_trailing_nl && !resolved_content.ends_with('\n') && !resolved_content.is_empty() {
        resolved_content.push_str(sep);
    }

    let rel_path = abs
        .strip_prefix(&canon_ws)
        .unwrap_or(&abs)
        .to_string_lossy()
        .replace('\\', "/");

    let diff = TextDiff::from_lines(&original, &resolved_content)
        .unified_diff()
        .context_radius(3)
        .header(&format!("a/{rel_path}"), &format!("b/{rel_path}"))
        .to_string();

    if apply {
        let tmp = abs.with_extension("tmp.geminibots");
        std::fs::write(&tmp, resolved_content.as_bytes())
            .map_err(|e| (500, format!("Failed writing resolved file: {e}")))?;
        std::fs::rename(&tmp, &abs)
            .map_err(|e| (500, format!("Failed finalizing resolved file: {e}")))?;
        crate::checkpoints::record_runtime_write(&canon_ws, &abs);
        if parse_conflict_hunks(&resolved_content).is_empty() && canon_ws.join(".git").exists() {
            let mut add_cmd = std::process::Command::new("git");
            add_cmd.current_dir(&canon_ws).args(["add", "--", &rel_path]);
            let scrubbed = scrub_child_env(&BTreeMap::new());
            add_cmd.env_clear();
            add_cmd.envs(&scrubbed);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                add_cmd.creation_flags(0x0800_0000);
            }
            let _ = add_cmd.output();
        }
    }

    let remaining_conflicts = parse_conflict_hunks(&resolved_content).len();
    Ok(serde_json::json!({
        "ok": true,
        "path": rel_path,
        "strategy": strat,
        "resolved_content": resolved_content,
        "diff": diff,
        "applied": apply,
        "remaining_conflicts": remaining_conflicts,
    }))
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

    #[test]
    fn destructive_os_security_and_secret_file_guards_block_dangerous_inputs() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::write(ws.join(".env"), "SECRET=demo_placeholder\n").unwrap();
        std::fs::write(ws.join(".env.example"), "SECRET=\n").unwrap();

        for bad in [
            "Clear-Disk -Number 1",
            "Format-Volume -DriveLetter D",
            "diskpart",
            "bcdedit /set testsigning on",
            "vssadmin delete shadows /all",
            "cipher /w:C:",
            "rmdir /s /q C:\\Windows",
            "rm -rf /",
            "rm -fr ~",
            "rm -rf C:\\",
            "Remove-Item -Recurse -Force C:\\Users\\kai\\Documents",
            "Remove-Item -Recurse -Force ../outside",
            "Set-MpPreference -DisableRealtimeMonitoring $true",
            "netsh advfirewall set allprofiles state off",
            "Set-ExecutionPolicy Unrestricted",
            "reg add HKLM\\SOFTWARE\\Policies\\Test /v X",
            "icacls C:\\Windows\\System32 /grant everyone:F",
            "takeown /f C:\\Windows\\System32",
            "sc delete WinDefend",
            "net user hacker Pass123 /add",
            "powershell -EncodedCommand SQBFAFgA",
            "pwsh -enc AAAABBBBCCCC",
        ] {
            assert!(
                check_dangerous_shell_command(bad, Some(ws)).is_err(),
                "Expected dangerous command guard to block: {bad}"
            );
        }

        let inner = ws.join("tmp_build");
        assert!(check_dangerous_shell_command(
            &format!("Remove-Item -Recurse -Force '{}'", inner.display()),
            Some(ws)
        )
        .is_ok());
        assert!(check_dangerous_shell_command("cargo test --lib", Some(ws)).is_ok());

        for (exe, args) in [
            ("npm", "publish"),
            ("cargo", "publish"),
            ("git", "reset --hard HEAD~1"),
            ("git", "clean -fdx"),
            ("gh", "repo delete owner/repo --yes"),
            ("vercel", "--prod"),
            ("wrangler", "deploy"),
            ("docker", "push org/img:latest"),
        ] {
            assert!(
                is_irreversible_release_or_destructive_cmd(exe, args),
                "Expected release/destructive match for: {exe} {args}"
            );
        }
        assert!(!is_irreversible_release_or_destructive_cmd("git", "status"));
        assert!(!is_irreversible_release_or_destructive_cmd("npm", "test"));

        for sec in [
            ".env",
            ".env.local",
            "config/.env.production",
            "certs/server.pem",
            "ssl/private.key",
            "id_rsa",
            "id_ed25519",
            ".git-credentials",
            ".npmrc",
            "credentials.json",
            "secrets.json",
            "Chrome/Default/Login Data",
            "Chrome/Default/Cookies",
            "Chrome/Local State",
        ] {
            assert!(is_secret_or_credential_path(sec), "Expected secret path block: {sec}");
        }
        for safe in [".env.example", ".env.sample", ".env.template", "id_rsa.pub", "src/app.ts"] {
            assert!(!is_secret_or_credential_path(safe), "Unexpected secret block: {safe}");
        }
        assert!(read_file_range(ws, ".env", 1, 10).is_err());
        assert!(read_file_range(ws, ".env.example", 1, 10).is_ok());
        assert!(read_file_range_with_approval(ws, ".env", 1, 10, false, true).is_ok());
    }

    #[tokio::test]
    async fn merge_conflict_scanner_and_strategies_resolve_cleanly() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        let conflicted = "const a = 1;\n<<<<<<< HEAD\nconst b = 'ours';\nconst shared = true;\n=======\nconst b = 'theirs';\nconst extra = 42;\n>>>>>>> feat/branch\nconst end = 9;\n";
        std::fs::write(ws.join("conflict.ts"), conflicted).unwrap();

        let files = scan_git_conflicts(ws).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "conflict.ts");
        assert_eq!(files[0].hunks.len(), 1);
        assert_eq!(files[0].hunks[0].current_label, "HEAD");
        assert_eq!(files[0].hunks[0].incoming_label, "feat/branch");

        // Preview-only current strategy (apply = false)
        let cur_preview = resolve_git_conflict_async(None, ws, "conflict.ts", Some(0), "current", None, false)
            .await
            .unwrap();
        assert_eq!(cur_preview["applied"], false);
        assert!(cur_preview["resolved_content"].as_str().unwrap().contains("ours"));
        assert!(!cur_preview["resolved_content"].as_str().unwrap().contains("<<<<<<<"));
        assert!(std::fs::read_to_string(ws.join("conflict.ts")).unwrap().contains("<<<<<<<"));

        // Apply AI fallback merge (apply = true)
        let ai_applied = resolve_git_conflict_async(None, ws, "conflict.ts", None, "ai", None, true)
            .await
            .unwrap();
        assert_eq!(ai_applied["applied"], true);
        assert_eq!(ai_applied["remaining_conflicts"], 0);
        let on_disk = std::fs::read_to_string(ws.join("conflict.ts")).unwrap();
        assert!(!on_disk.contains("<<<<<<<"));
        assert!(!on_disk.contains("======="));
        assert!(!on_disk.contains(">>>>>>>"));
        assert!(on_disk.contains("extra = 42"));
    }

    #[test]
    fn h3_hash_anchored_edit_indentation_fallback_and_related_exports() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(
            ws.join("src/utils.ts"),
            "export function calcTax(n: number) { return n * 0.1; }\nexport const TAX_RATE = 0.1;\n",
        )
        .unwrap();
        std::fs::write(
            ws.join("src/app.ts"),
            "import { calcTax } from './utils';\nexport function runApp() {\r\n    const val = calcTax(10);\r\n    return val;\r\n}\r\n",
        )
        .unwrap();

        // H3.1 hashed read + edit + drift rejection
        let (hashed_view, _, _) =
            read_file_range_with_options(ws, "src/app.ts", 1, 10, true).unwrap();
        let line3_anchor = hashed_view
            .lines()
            .find(|l| l.starts_with("L3#"))
            .unwrap()
            .split('|')
            .next()
            .unwrap()
            .to_string();
        let edited = apply_hashed_edit_to_text(
            "a\n    old_call();\nb\n",
            &format!("L2#{}|", line_hash_tag("    old_call();")),
            None,
            "    new_call();",
        )
        .unwrap();
        assert_eq!(edited, "a\n    new_call();\nb\n");

        // Stale hash rejected cleanly with re-anchored hint
        let stale_err = apply_hashed_edit_to_text(
            "a\n    old_call();\nb\n",
            "L2#00",
            None,
            "    new_call();",
        )
        .unwrap_err()
        .to_string();
        assert!(stale_err.contains("Hash mismatch at L2"));
        assert!(line3_anchor.starts_with("L3#"));

        // H3.6 indentation-normalized unique fallback + CRLF preservation + ambiguity guard
        let orig_crlf = "fn main() {\r\n    let x = 1;\r\n    let y = 2;\r\n}\r\n";
        let fallback_ok =
            apply_block_edit_to_text(orig_crlf, "let x = 1;\nlet y = 2;", "let x = 42;\nlet y = 99;")
                .unwrap();
        assert_eq!(
            fallback_ok,
            "fn main() {\r\n    let x = 42;\r\n    let y = 99;\r\n}\r\n"
        );
        let exact_dup_err = apply_block_edit_to_text("  a();\n    a();\n", "a();", "b();").unwrap_err();
        assert!(exact_dup_err.to_string().contains("2 times"));
        let norm_dup_err = apply_block_edit_to_text(
            "  a();\n    c();\n\n    a();\n      c();\n",
            "\ta();\n\t  c();",
            "\tb();\n\t  d();",
        )
        .unwrap_err();
        assert!(norm_dup_err.to_string().contains("2 locations"));

        // H3.9 related exports hint extraction
        let hints = extract_related_exports_hints(ws, "src/app.ts", 3).unwrap();
        assert!(hints.contains("src/utils.ts"));
        assert!(hints.contains("calcTax"));
        assert!(hints.contains("TAX_RATE"));
    }
}
