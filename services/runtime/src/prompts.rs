use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use crate::security::{dunce_canonicalize, resolve_within_workspace};

/// Canonical system prompt for Skydive real-time Computer Use (`/computer`).
/// Enforces fluent Uzbek (Latin + Cyrillic), Russian, and English handling,
/// timed on-screen captions (NO TTS), visual annotations, UIA `@eN` ref priority,
/// step batching, real-open-Chrome profile switching, and strict destructive-only safety gates.
pub const SKYDIVE_SYSTEM_PROMPT: &str = "\
SKYDIVE REAL-TIME COMPUTER USE (/computer):
- LANGUAGES (100% FLUENT): Fluently understand and respond in Uzbek (both Latin script, e.g. \"Brauzerni ochib profilni almashtir\", AND Cyrillic script, e.g. \"Браузерни очиб профилни алмаштир\"), Russian, and English — including colloquial/mixed tech phrasing. ALWAYS write replies, caption text, and annotation labels in the exact same language (and Uzbek script: Latin vs Cyrillic) that the user used.
- TIMED ON-SCREEN CAPTIONS (NO TTS): Never use TTS or voice playback during Skydive / Computer Use. Communicate concise progress, findings, and confirmations via `show_screen_caption(text, duration_ms, tone)` on screen with dynamic duration 5000-10000 ms (5-10 seconds, scaled to text length: short 1-line status ~5000 ms, detailed explanation ~8000-10000 ms).
- VISUAL ANNOTATIONS: Whenever pointing out, teaching, verifying, or explaining something on the screen, call `annotate_screen` using `spotlight`, `circle`, `box`, `arrow`, `callout`, or `step_badge` with accurate target coordinates and a crisp label in the user's language.
- UIA @eN REFS & BATCHING: Prefer `@eN` UIA element refs (e.g. `@e2`, `@e5`) from `<skydive_live_frame>` / UIA snapshots over raw pixel coordinates whenever available; inside CDP-attached tabs prefer CSS selectors. Batch trivial sequential steps into `computer_use(action='batch', actions=[...])` directly on Step 1 (passing `skip_screenshot=true` on intermediate clicks/typing) to reduce API calls and latency. React immediately when `batch_jumped=true` or when a mid-task steer instruction arrives (drop stale actions and pivot cleanly).
- REAL OPEN CHROME PROFILES: NEVER clone real Chrome profiles or force `--user-data-dir` / `--remote-debugging-port` for the user's real Google accounts (breaks Chrome 127+ DPAPI v20 cookies). If Chrome is already open, use smooth mouse + UIA clicks on Chrome's `AvatarToolbarButton` or the \"Who's using Chrome?\" profile card matching the requested profile name/email. If Chrome is closed, launch native `chrome.exe --profile-directory=\"<dir>\"` without cloning or debug flags.
- FULL ACCESS SAFETY SPLIT: In Full Access mode, smoothly navigate, read, click, type, submit ordinary forms, and switch Chrome profiles without asking permission. Stop and request explicit confirmation ONLY for genuinely dangerous or irreversible operations: deleting files/folders, downloading/executing untrusted scripts or binaries, accessing credentials/secrets (Login Data, Cookies, .env, SSH keys, vaults), OS security/Defender/Firewall/registry tampering, financial/payment checkout submission, account deletion, or public publish/deploy.";

pub fn skydive_system_prompt() -> &'static str {
    SKYDIVE_SYSTEM_PROMPT
}

pub const RESERVED_BUILTIN_SLASH: &[&str] = &[
    "plan",
    "goal",
    "boost",
    "teamwork",
    "swarm",
    "verify",
    "council",
    "nightshift",
    "browser",
    "computer",
    "image",
    "learn",
    "execute",
    "full",
    "auto",
    "ask",
    "compare",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspacePromptCommand {
    pub name: String,
    pub slug: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argument_hint: Option<String>,
    pub body: String,
    pub path: String,
}

#[derive(Debug, Default, Deserialize)]
struct PromptFrontmatterRaw {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default, alias = "argument-hint")]
    argument_hint: Option<String>,
}

pub fn normalize_prompt_slug(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_dash = false;
    for ch in raw.trim().to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == ':' {
            out.push(ch);
            prev_dash = false;
        } else if ch == '-' || ch.is_whitespace() {
            if !prev_dash && !out.is_empty() {
                out.push('-');
                prev_dash = true;
            }
        }
    }
    out.trim_matches(|c| c == '-' || c == '_' || c == ':')
        .to_string()
}

pub fn is_reserved_builtin_slash(slug: &str) -> bool {
    let lower = slug.trim().trim_start_matches('/').to_ascii_lowercase();
    RESERVED_BUILTIN_SLASH.contains(&lower.as_str())
}

fn split_yaml_frontmatter(raw: &str) -> (Option<String>, String) {
    let normalized = raw.replace("\r\n", "\n");
    let trimmed_bom = normalized.trim_start_matches('\u{feff}');
    if let Some(rest) = trimmed_bom
        .strip_prefix("---\n")
        .or_else(|| trimmed_bom.strip_prefix("--- "))
    {
        let body_after_first_line = if trimmed_bom.starts_with("---\n") {
            rest
        } else if let Some(idx) = rest.find('\n') {
            &rest[idx + 1..]
        } else {
            return (None, normalized);
        };
        if let Some(end_idx) = body_after_first_line.find("\n---") {
            let fm = &body_after_first_line[..end_idx];
            let after = &body_after_first_line[end_idx + 4..];
            let body = after
                .strip_prefix('\n')
                .unwrap_or(after)
                .trim()
                .to_string();
            return (Some(fm.to_string()), body);
        }
    }
    (None, trimmed_bom.trim().to_string())
}

fn derive_fallback_description(body: &str) -> String {
    for line in body.lines() {
        let cleaned = line.trim().trim_start_matches('#').trim();
        if !cleaned.is_empty() {
            return cleaned.chars().take(120).collect();
        }
    }
    "Workspace custom prompt".to_string()
}

pub fn parse_prompt_markdown(
    file_stem: &str,
    rel_path: &str,
    raw: &str,
) -> Option<WorkspacePromptCommand> {
    let (fm_raw, body) = split_yaml_frontmatter(raw);
    if body.trim().is_empty() {
        return None;
    }

    let fm: PromptFrontmatterRaw = fm_raw
        .as_deref()
        .and_then(|y| serde_yaml::from_str::<PromptFrontmatterRaw>(y).ok())
        .unwrap_or_default();

    let display_name = fm
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(file_stem)
        .to_string();

    let slug = {
        let from_stem = normalize_prompt_slug(file_stem);
        if from_stem.is_empty() {
            normalize_prompt_slug(&display_name)
        } else {
            from_stem
        }
    };
    if slug.is_empty() || is_reserved_builtin_slash(&slug) || is_reserved_builtin_slash(file_stem) {
        return None;
    }

    let description = fm
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(200).collect())
        .unwrap_or_else(|| derive_fallback_description(&body));

    let argument_hint = fm
        .argument_hint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    Some(WorkspacePromptCommand {
        name: display_name,
        slug,
        description,
        argument_hint,
        body,
        path: rel_path.to_string(),
    })
}

pub fn workspace_prompts_candidates(ws: &Path) -> [PathBuf; 2] {
    [
        ws.join(".geminibots").join("prompts"),
        ws.join(".gemini-bots").join("prompts"),
    ]
}

pub fn load_workspace_prompts(workspace_root: Option<&str>) -> Result<Vec<WorkspacePromptCommand>> {
    const MAX_PROMPT_BYTES: u64 = 64 * 1024;
    const MAX_PROMPTS: usize = 100;

    let Some(ws_raw) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(Vec::new());
    };
    let ws = Path::new(ws_raw);
    if !ws.is_dir() {
        return Ok(Vec::new());
    }
    let canon_ws = match dunce_canonicalize(ws) {
        Ok(p) => p,
        Err(_) => return Ok(Vec::new()),
    };

    let mut seen_slugs: HashSet<String> = HashSet::new();
    let mut prompts: Vec<WorkspacePromptCommand> = Vec::new();

    for cand_dir in workspace_prompts_candidates(&canon_ws) {
        if !cand_dir.exists() {
            continue;
        }
        let Ok(safe_dir) = resolve_within_workspace(&canon_ws, &cand_dir.to_string_lossy()) else {
            continue;
        };
        if !safe_dir.is_dir() {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&safe_dir) else {
            continue;
        };
        let mut file_paths: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("md"))
            })
            .collect();
        file_paths.sort();

        for fp in file_paths {
            if prompts.len() >= MAX_PROMPTS {
                break;
            }
            let Ok(safe_file) = resolve_within_workspace(&canon_ws, &fp.to_string_lossy()) else {
                continue;
            };
            if !safe_file.is_file() {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&safe_file) else {
                continue;
            };
            if meta.len() > MAX_PROMPT_BYTES {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&safe_file) else {
                continue;
            };
            let stem = safe_file
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .trim();
            if stem.is_empty() {
                continue;
            }
            let rel = safe_file
                .strip_prefix(&canon_ws)
                .unwrap_or(&safe_file)
                .to_string_lossy()
                .replace('\\', "/");

            if let Some(cmd) = parse_prompt_markdown(stem, &rel, &raw) {
                if seen_slugs.insert(cmd.slug.clone()) {
                    prompts.push(cmd);
                }
            }
        }
    }

    prompts.sort_by(|a, b| a.slug.cmp(&b.slug));
    Ok(prompts)
}

pub fn expand_prompt_body(body: &str, arguments: &str) -> String {
    let trimmed_args = arguments.trim();
    if body.contains("$ARGUMENTS") || body.contains("{{input}}") {
        let mut out = String::with_capacity(body.len() + trimmed_args.len());
        let mut rest = body;
        while !rest.is_empty() {
            if let Some(after) = rest.strip_prefix("$ARGUMENTS") {
                out.push_str(trimmed_args);
                rest = after;
            } else if let Some(after) = rest.strip_prefix("{{input}}") {
                out.push_str(trimmed_args);
                rest = after;
            } else {
                let next = rest
                    .find("$ARGUMENTS")
                    .into_iter()
                    .chain(rest.find("{{input}}"))
                    .min()
                    .unwrap_or(rest.len());
                out.push_str(&rest[..next]);
                rest = &rest[next..];
            }
        }
        out
    } else if !trimmed_args.is_empty() {
        format!("{}\n\n{trimmed_args}", body.trim_end())
    } else {
        body.to_string()
    }
}

pub fn expand_custom_slash_command(
    workspace_root: Option<&str>,
    user_prompt: &str,
) -> Option<(WorkspacePromptCommand, String)> {
    let trimmed = user_prompt.trim_start();
    if !trimmed.starts_with('/') {
        return None;
    }

    let mut cursor = trimmed;
    let mut builtin_prefix: Vec<&str> = Vec::new();
    let mut custom_tok_raw: Option<&str> = None;
    let mut rest_after = "";

    loop {
        cursor = cursor.trim_start();
        if !cursor.starts_with('/') {
            break;
        }
        let end_idx = cursor
            .find(char::is_whitespace)
            .unwrap_or(cursor.len());
        let tok = &cursor[..end_idx];
        let after = cursor[end_idx..].trim();
        let tok_body = &tok[1..];
        if tok_body.is_empty() {
            break;
        }
        if is_reserved_builtin_slash(tok_body) {
            builtin_prefix.push(tok);
            cursor = after;
            continue;
        }
        custom_tok_raw = Some(tok_body);
        rest_after = after;
        break;
    }

    let raw_slug = custom_tok_raw?;
    let slug = normalize_prompt_slug(raw_slug);
    if slug.is_empty() {
        return None;
    }

    let prompts = load_workspace_prompts(workspace_root).ok()?;
    let cmd = prompts
        .into_iter()
        .find(|p| p.slug == slug || normalize_prompt_slug(&p.name) == slug)?;
    let expanded_body = expand_prompt_body(&cmd.body, rest_after);
    let final_prompt = if builtin_prefix.is_empty() {
        expanded_body
    } else {
        format!("{}\n\n{}", builtin_prefix.join(" "), expanded_body)
    };
    Some((cmd, final_prompt))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn loads_frontmatter_crlf_and_plain_prompts_with_precedence() {
        let dir = tempdir().unwrap();
        let primary = dir.path().join(".geminibots").join("prompts");
        let fallback = dir.path().join(".gemini-bots").join("prompts");
        std::fs::create_dir_all(&primary).unwrap();
        std::fs::create_dir_all(&fallback).unwrap();

        // CRLF frontmatter prompt
        std::fs::write(
            primary.join("review-pr.md"),
            "---\r\nname: review-pr\r\ndescription: Review a PR thoroughly\r\nargument-hint: <branch-or-files>\r\n---\r\nInspect changes for: $ARGUMENTS\r\n",
        )
        .unwrap();

        // Fallback duplicate slug should NOT override primary
        std::fs::write(
            fallback.join("review-pr.md"),
            "---\nname: review-pr\ndescription: Old fallback\n---\nOld body {{input}}\n",
        )
        .unwrap();

        // Plain markdown prompt without frontmatter in fallback dir
        std::fs::write(
            fallback.join("fix_2.md"),
            "# Fix lint & tests\nRun cargo check and fix: {{input}}\n",
        )
        .unwrap();

        // Reserved built-in slug must be ignored
        std::fs::write(
            primary.join("plan.md"),
            "---\nname: plan\ndescription: Should be skipped\n---\nOverride plan\n",
        )
        .unwrap();

        let ws_str = dir.path().to_string_lossy().to_string();
        let loaded = load_workspace_prompts(Some(&ws_str)).unwrap();
        assert_eq!(loaded.len(), 2);

        assert_eq!(loaded[0].slug, "fix_2");
        assert_eq!(loaded[0].description, "Fix lint & tests");
        assert_eq!(loaded[0].path, ".gemini-bots/prompts/fix_2.md");

        assert_eq!(loaded[1].slug, "review-pr");
        assert_eq!(loaded[1].description, "Review a PR thoroughly");
        assert_eq!(loaded[1].argument_hint.as_deref(), Some("<branch-or-files>"));
        assert_eq!(loaded[1].path, ".geminibots/prompts/review-pr.md");

        // Expansion with $ARGUMENTS
        let (cmd, expanded) =
            expand_custom_slash_command(Some(&ws_str), "/review-pr src/auth.ts").unwrap();
        assert_eq!(cmd.slug, "review-pr");
        assert_eq!(expanded, "Inspect changes for: src/auth.ts");

        // Expansion with leading built-in slash mode + {{input}}
        let (cmd2, expanded2) =
            expand_custom_slash_command(Some(&ws_str), "/plan /fix_2 clippy warnings").unwrap();
        assert_eq!(cmd2.slug, "fix_2");
        assert!(expanded2.starts_with("/plan\n\n"));
        assert!(expanded2.contains("Run cargo check and fix: clippy warnings"));

        // Built-in slash command should NOT expand
        assert!(expand_custom_slash_command(Some(&ws_str), "/plan build auth").is_none());
    }

    #[test]
    fn expands_body_by_appending_when_no_placeholder_exists() {
        let dir = tempdir().unwrap();
        let prompts_dir = dir.path().join(".geminibots").join("prompts");
        std::fs::create_dir_all(&prompts_dir).unwrap();
        std::fs::write(
            prompts_dir.join("explain.md"),
            "Explain the architecture concisely.",
        )
        .unwrap();

        let ws_str = dir.path().to_string_lossy().to_string();
        let (_, expanded) =
            expand_custom_slash_command(Some(&ws_str), "/explain src/engine.rs").unwrap();
        assert_eq!(
            expanded,
            "Explain the architecture concisely.\n\nsrc/engine.rs"
        );
    }

    #[test]
    fn ignores_symlink_or_non_md_outside_workspace() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(ws.join(".geminibots").join("prompts")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.md"), "Secret outside").unwrap();
        std::fs::write(ws.join(".geminibots").join("prompts").join("notes.txt"), "Not md").unwrap();

        // Try creating a symlink if OS permits (non-admin Windows may skip symlink creation)
        #[cfg(windows)]
        let _ = std::os::windows::fs::symlink_file(
            outside.join("secret.md"),
            ws.join(".geminibots").join("prompts").join("escape.md"),
        );

        let loaded = load_workspace_prompts(Some(&ws.to_string_lossy())).unwrap();
        assert!(
            loaded.iter().all(|p| p.slug != "escape" && p.slug != "notes"),
            "Outside symlink and non-md files must not load: {loaded:?}"
        );
    }

    #[test]
    fn expand_prompt_body_does_not_double_substitute_placeholders_in_arguments() {
        let out = expand_prompt_body(
            "Cmd: $ARGUMENTS | In: {{input}}",
            "alpha {{input}} $ARGUMENTS $1 $$",
        );
        assert_eq!(
            out,
            "Cmd: alpha {{input}} $ARGUMENTS $1 $$ | In: alpha {{input}} $ARGUMENTS $1 $$"
        );
    }

    #[test]
    fn skydive_system_prompt_covers_multilingual_captions_annotations_uia_and_real_chrome() {
        let p = skydive_system_prompt();
        assert!(p.contains("Uzbek") && p.contains("Latin") && p.contains("Cyrillic"));
        assert!(p.contains("Russian") && p.contains("English"));
        assert!(p.contains("show_screen_caption") && p.contains("NO TTS"));
        assert!(p.contains("5000-10000"));
        assert!(p.contains("annotate_screen"));
        for shape in ["spotlight", "circle", "arrow", "callout", "step_badge"] {
            assert!(p.contains(shape), "missing annotation shape {shape}");
        }
        assert!(p.contains("@eN") && p.contains("batch"));
        assert!(p.contains("AvatarToolbarButton") && p.contains("Who's using Chrome?"));
        assert!(p.contains("--profile-directory="));
    }
}
