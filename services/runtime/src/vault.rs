use crate::db::Database;
use crate::security::{dunce_canonicalize, resolve_within_workspace, DpapiSecretStore};
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use regex::Regex;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvEntryMasked {
    pub key: String,
    pub masked_value: String,
    pub is_empty: bool,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvFileSummary {
    pub file: String,
    pub entries: Vec<EnvEntryMasked>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VaultSecretMeta {
    pub id: String,
    pub workspace_root: String,
    pub key_name: String,
    pub masked_preview: String,
    pub notes: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitignoreEnvStatus {
    pub exists: bool,
    pub protected: bool,
    pub missing_rules: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvOverview {
    pub workspace_root: String,
    pub files: Vec<EnvFileSummary>,
    pub vault_secrets: Vec<VaultSecretMeta>,
    pub example_diff: EnvExampleDiff,
    pub gitignore: GitignoreEnvStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvExampleDiff {
    pub has_example: bool,
    pub missing_in_example: Vec<String>,
    pub missing_in_env: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvWriteEntry {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeakFinding {
    pub file: String,
    pub line: usize,
    pub rule: String,
    pub preview_masked: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeakScanReport {
    pub ok: bool,
    pub findings: Vec<LeakFinding>,
    pub tracked_env_files: Vec<String>,
    pub gitignore_protected: bool,
}

pub fn secret_regex_rules() -> Vec<(&'static str, Regex)> {
    let defs = [
        ("OpenAI / API key (sk-...)", r"(?:^|[^A-Za-z0-9_])(sk-(?:proj-|or-v1-)?[A-Za-z0-9_\-]{16,})"),
        ("Stripe Live Key (sk_live_...)", r"(sk_live_[A-Za-z0-9]{10,})"),
        ("Stripe Webhook Secret (whsec_...)", r"(whsec_[A-Za-z0-9_\-]{12,})"),
        ("NVIDIA NIM Key (nvapi-...)", r"(nvapi-[A-Za-z0-9_\-]{12,})"),
        ("GitHub Token (ghp_/github_pat_)", r"((?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})"),
        ("Google API Key (AIza...)", r"(AIza[0-9A-Za-z_\-]{20,})"),
        ("AWS Access Key (AKIA...)", r"(AKIA[0-9A-Z]{16})"),
        ("Private Key Block", r"(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)"),
        ("Bearer Token", r"(?i)(Bearer\s+[A-Za-z0-9._\-]{16,})"),
        ("Database URL Credentials", r"(?i)((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis)://[^:\s/]+:[^@\s]{4,}@[^\s/]+)"),
    ];
    defs.into_iter()
        .filter_map(|(label, pat)| Regex::new(pat).ok().map(|r| (label, r)))
        .collect()
}

pub fn is_placeholder_credential(matched: &str) -> bool {
    let l = matched.to_ascii_lowercase();
    l.contains("example")
        || l.contains("placeholder")
        || l.contains("your_")
        || l.contains("changeme")
        || l.contains("***")
        || l.contains("<password>")
        || l.contains("<token>")
        || l.contains("postgres:postgres@localhost")
        || l.contains("user:pass@localhost")
}

pub fn mask_line_match(matched: &str) -> String {
    let trimmed = matched.trim();
    if trimmed.len() <= 10 {
        return "****".to_string();
    }
    format!("{}...{}", &trimmed[..5], &trimmed[trimmed.len() - 4..])
}

fn is_allowed_env_filename(rel: &str) -> bool {
    let base = Path::new(rel)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    base == ".env" || (base.starts_with(".env.") && !base.contains(".."))
}

fn parse_env_text_entries(raw: &str) -> Vec<(String, String, usize)> {
    let mut out = Vec::new();
    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let cleaned = trimmed.strip_prefix("export ").map(str::trim).unwrap_or(trimmed);
        let Some((k, v)) = cleaned.split_once('=') else {
            continue;
        };
        let key = k.trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        let mut val = v.trim().to_string();
        if (val.starts_with('"') && val.ends_with('"') && val.len() >= 2)
            || (val.starts_with('\'') && val.ends_with('\'') && val.len() >= 2)
        {
            val = val[1..val.len() - 1].to_string();
        }
        out.push((key.to_string(), val, idx + 1));
    }
    out
}

pub fn mask_env_value(val: &str) -> String {
    if val.is_empty() {
        return String::new();
    }
    DpapiSecretStore::mask_secret(val)
}

pub fn check_gitignore_env_protection(workspace_root: &Path) -> GitignoreEnvStatus {
    let gi_path = workspace_root.join(".gitignore");
    if !gi_path.exists() {
        return GitignoreEnvStatus {
            exists: false,
            protected: false,
            missing_rules: vec![".env".into(), ".env.*".into(), "!.env.example".into()],
        };
    }
    let content = std::fs::read_to_string(&gi_path).unwrap_or_default();
    let lines: Vec<String> = content
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    let has_env = lines.iter().any(|l| matches!(l.as_str(), ".env" | "/.env" | ".env*"));
    let has_env_star = lines.iter().any(|l| matches!(l.as_str(), ".env.*" | ".env*" | ".env.local"));
    let mut missing = Vec::new();
    if !has_env {
        missing.push(".env".into());
    }
    if !has_env_star {
        missing.push(".env.*".into());
    }
    GitignoreEnvStatus {
        exists: true,
        protected: missing.is_empty(),
        missing_rules: missing,
    }
}

pub fn ensure_gitignore_env_rules(workspace_root: &Path) -> Result<GitignoreEnvStatus> {
    let abs = resolve_within_workspace(workspace_root, ".gitignore")?;
    let mut existing = if abs.exists() {
        std::fs::read_to_string(&abs).unwrap_or_default()
    } else {
        String::new()
    };
    let status = check_gitignore_env_protection(workspace_root);
    if !status.protected {
        if !existing.is_empty() && !existing.ends_with('\n') {
            existing.push('\n');
        }
        existing.push_str("\n# Gemini Bots Vault Guard\n");
        for rule in &status.missing_rules {
            existing.push_str(rule);
            existing.push('\n');
        }
        if !existing.lines().any(|l| l.trim() == "!.env.example") {
            existing.push_str("!.env.example\n");
        }
        std::fs::write(&abs, existing.as_bytes())?;
    }
    Ok(check_gitignore_env_protection(workspace_root))
}

pub fn list_env_overview(db: &Database, workspace_root: &Path) -> Result<EnvOverview> {
    let can_ws = dunce_canonicalize(workspace_root)?;
    let ws_str = can_ws.to_string_lossy().to_string();

    let mut env_files = Vec::new();
    let mut all_secret_keys: BTreeSet<String> = BTreeSet::new();
    let mut example_keys: BTreeSet<String> = BTreeSet::new();
    let mut has_example = false;

    if let Ok(rd) = std::fs::read_dir(&can_ws) {
        let mut names: Vec<String> = rd
            .flatten()
            .filter(|e| e.path().is_file())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| is_allowed_env_filename(n))
            .collect();
        names.sort();
        for fname in names {
            let raw = std::fs::read_to_string(can_ws.join(&fname)).unwrap_or_default();
            let parsed = parse_env_text_entries(&raw);
            let is_example = fname == ".env.example" || fname == ".env.sample" || fname == ".env.template";
            if is_example {
                has_example = true;
            }
            let entries = parsed
                .into_iter()
                .map(|(k, v, line)| {
                    if is_example {
                        example_keys.insert(k.clone());
                    } else {
                        all_secret_keys.insert(k.clone());
                    }
                    EnvEntryMasked {
                        key: k,
                        masked_value: if is_example { v.clone() } else { mask_env_value(&v) },
                        is_empty: v.is_empty(),
                        line,
                    }
                })
                .collect();
            env_files.push(EnvFileSummary {
                file: fname,
                entries,
            });
        }
    }

    let missing_in_example: Vec<String> = all_secret_keys
        .difference(&example_keys)
        .cloned()
        .collect();
    let missing_in_env: Vec<String> = example_keys
        .difference(&all_secret_keys)
        .cloned()
        .collect();

    let vault_secrets = list_vault_secrets(db, &ws_str)?;
    let gitignore = check_gitignore_env_protection(&can_ws);

    Ok(EnvOverview {
        workspace_root: ws_str,
        files: env_files,
        vault_secrets,
        example_diff: EnvExampleDiff {
            has_example,
            missing_in_example,
            missing_in_env,
        },
        gitignore,
    })
}

pub fn list_vault_secrets(db: &Database, workspace_root: &str) -> Result<Vec<VaultSecretMeta>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT id, workspace_root, key_name, masked_preview, notes, updated_at
         FROM vault_secrets
         WHERE LOWER(workspace_root) = LOWER(?1) OR workspace_root = ''
         ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map(params![workspace_root], |r| {
        Ok(VaultSecretMeta {
            id: r.get(0)?,
            workspace_root: r.get(1)?,
            key_name: r.get(2)?,
            masked_preview: r.get(3)?,
            notes: r.get(4)?,
            updated_at: r.get(5)?,
        })
    })?;
    Ok(rows.filter_map(Result::ok).collect())
}

pub fn upsert_vault_secret(
    db: &Database,
    workspace_root: &str,
    key_name: &str,
    plaintext: &str,
    notes: Option<&str>,
) -> Result<VaultSecretMeta> {
    let key = key_name.trim();
    if key.is_empty() {
        return Err(anyhow!("Secret key_name cannot be empty"));
    }
    let enc = DpapiSecretStore::protect(plaintext)?;
    let masked = DpapiSecretStore::mask_secret(plaintext);
    let now = Utc::now().to_rfc3339();
    let id = format!("vs_{}", uuid::Uuid::new_v4().simple());
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO vault_secrets(id, workspace_root, key_name, encrypted_value, masked_preview, notes, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?7)
         ON CONFLICT(workspace_root, key_name) DO UPDATE SET
            encrypted_value=excluded.encrypted_value,
            masked_preview=excluded.masked_preview,
            notes=COALESCE(excluded.notes, vault_secrets.notes),
            updated_at=excluded.updated_at",
        params![id, workspace_root, key, enc, masked, notes, now],
    )?;
    let stored_id: String = conn
        .query_row(
            "SELECT id FROM vault_secrets WHERE workspace_root=?1 AND key_name=?2 LIMIT 1",
            params![workspace_root, key],
            |r| r.get(0),
        )
        .unwrap_or(id);
    Ok(VaultSecretMeta {
        id: stored_id,
        workspace_root: workspace_root.to_string(),
        key_name: key.to_string(),
        masked_preview: masked,
        notes: notes.map(String::from),
        updated_at: now,
    })
}

pub fn get_vault_secret_by_key(
    db: &Database,
    workspace_root: Option<&str>,
    key_names: &[&str],
) -> Option<String> {
    let ws = workspace_root
        .and_then(|w| dunce_canonicalize(Path::new(w)).ok())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let conn = db.conn.lock().ok()?;
    for k in key_names {
        if let Ok(enc) = conn.query_row(
            "SELECT encrypted_value FROM vault_secrets WHERE (LOWER(workspace_root) = LOWER(?1) OR workspace_root = '') AND UPPER(key_name) = UPPER(?2) ORDER BY CASE WHEN workspace_root != '' THEN 0 ELSE 1 END LIMIT 1",
            params![ws, k],
            |r| r.get::<_, String>(0),
        ) {
            if let Ok(plain) = DpapiSecretStore::unprotect(&enc) {
                if !plain.trim().is_empty() {
                    return Some(plain);
                }
            }
        }
    }
    None
}

pub fn upsert_env_entries(
    db: &Database,
    workspace_root: &Path,
    file: Option<&str>,
    entries: &[EnvWriteEntry],
    sync_example: bool,
    ensure_gitignore: bool,
    store_in_vault: bool,
) -> Result<EnvOverview> {
    let can_ws = dunce_canonicalize(workspace_root)?;
    let target_file = file
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(".env");
    let target_base = Path::new(target_file)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    if !is_allowed_env_filename(target_file)
        || matches!(target_base, ".env.example" | ".env.sample" | ".env.template")
    {
        return Err(anyhow!(
            "Target must be a .env file such as .env or .env.local (never write secrets into .env.example)"
        ));
    }
    let abs = resolve_within_workspace(&can_ws, target_file)?;
    let existing = if abs.exists() {
        std::fs::read_to_string(&abs).unwrap_or_default()
    } else {
        String::new()
    };

    let mut updates: BTreeMap<String, String> = BTreeMap::new();
    for entry in entries {
        let k = entry.key.trim();
        if k.is_empty() || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(anyhow!("Invalid env key name: '{}'", entry.key));
        }
        updates.insert(k.to_string(), entry.value.clone());
    }

    let mut remaining = updates.clone();
    let mut new_lines: Vec<String> = Vec::new();
    for line in existing.lines() {
        let trimmed = line.trim();
        let cleaned = trimmed.strip_prefix("export ").map(str::trim).unwrap_or(trimmed);
        if !trimmed.is_empty() && !trimmed.starts_with('#') {
            if let Some((k, _)) = cleaned.split_once('=') {
                let key = k.trim();
                if let Some(new_val) = remaining.remove(key) {
                    new_lines.push(format!("{key}={}", format_env_value(&new_val)));
                    continue;
                }
            }
        }
        new_lines.push(line.to_string());
    }
    for (k, v) in remaining {
        new_lines.push(format!("{k}={}", format_env_value(&v)));
    }

    let mut final_content = new_lines.join("\n");
    if !final_content.is_empty() && !final_content.ends_with('\n') {
        final_content.push('\n');
    }
    std::fs::write(&abs, final_content.as_bytes())?;

    if store_in_vault {
        let ws_str = can_ws.to_string_lossy().to_string();
        for (k, v) in &updates {
            if !v.is_empty() {
                let _ = upsert_vault_secret(db, &ws_str, k, v, Some(target_file));
            }
        }
    }

    if sync_example {
        sync_env_example(&can_ws, target_file)?;
    }
    if ensure_gitignore {
        ensure_gitignore_env_rules(&can_ws)?;
    }

    list_env_overview(db, &can_ws)
}

fn format_env_value(val: &str) -> String {
    if val.contains(' ') || val.contains('#') || val.contains('\n') {
        format!("\"{}\"", val.replace('"', "\\\""))
    } else {
        val.to_string()
    }
}

pub fn sync_env_example(workspace_root: &Path, source_file: &str) -> Result<()> {
    let src_abs = resolve_within_workspace(workspace_root, source_file)?;
    let src_raw = if src_abs.exists() {
        std::fs::read_to_string(&src_abs).unwrap_or_default()
    } else {
        String::new()
    };
    let src_keys: Vec<String> = parse_env_text_entries(&src_raw)
        .into_iter()
        .map(|(k, _, _)| k)
        .collect();

    let ex_abs = resolve_within_workspace(workspace_root, ".env.example")?;
    let ex_raw = if ex_abs.exists() {
        std::fs::read_to_string(&ex_abs).unwrap_or_default()
    } else {
        String::new()
    };
    let existing_keys: BTreeSet<String> = parse_env_text_entries(&ex_raw)
        .into_iter()
        .map(|(k, _, _)| k)
        .collect();

    let mut out = ex_raw;
    for key in src_keys {
        if !existing_keys.contains(&key) {
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            // Never copy secret values into .env.example — keys only!
            out.push_str(&format!("{key}=\n"));
        }
    }
    std::fs::write(&ex_abs, out.as_bytes())?;
    Ok(())
}

pub fn reveal_env_or_vault_secret(
    db: &Database,
    workspace_root: Option<&str>,
    file: Option<&str>,
    key: &str,
    vault_id: Option<&str>,
) -> Result<String> {
    if let Some(vid) = vault_id.map(str::trim).filter(|s| !s.is_empty()) {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let enc: String = conn
            .query_row(
                "SELECT encrypted_value FROM vault_secrets WHERE id = ?1",
                params![vid],
                |r| r.get(0),
            )
            .context("Vault secret not found")?;
        return DpapiSecretStore::unprotect(&enc);
    }

    if let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        let ws_path = Path::new(ws);
        let fname = file.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(".env");
        if is_allowed_env_filename(fname) {
            if let Ok(abs) = resolve_within_workspace(ws_path, fname) {
                if abs.exists() {
                    let raw = std::fs::read_to_string(&abs)?;
                    for (k, v, _) in parse_env_text_entries(&raw) {
                        if k == key {
                            return Ok(v);
                        }
                    }
                }
            }
        }
        if let Some(v) = get_vault_secret_by_key(db, Some(ws), &[key]) {
            return Ok(v);
        }
    }
    Err(anyhow!("Secret key '{key}' not found"))
}

pub fn scan_workspace_for_leaks(workspace_root: &Path) -> Result<LeakScanReport> {
    let can_ws = dunce_canonicalize(workspace_root)?;
    let rules = secret_regex_rules();
    let mut findings = Vec::new();

    for entry in WalkDir::new(&can_ws)
        .into_iter()
        .filter_entry(|e| {
            let n = e.file_name().to_string_lossy();
            !matches!(
                n.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | ".next" | ".turbo" | "build"
            )
        })
        .filter_map(Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let fname = entry.file_name().to_string_lossy().to_string();
        if fname == ".env" || (fname.starts_with(".env.") && fname != ".env.example") {
            continue; // untracked local .env is inspected via git ls-files check below
        }
        if let Ok(meta) = entry.metadata() {
            if meta.len() > 2 * 1024 * 1024 {
                continue;
            }
        }
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        if bytes.contains(&0) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        let rel = entry
            .path()
            .strip_prefix(&can_ws)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");

        for (line_idx, line) in text.lines().enumerate() {
            for (rule_name, re) in &rules {
                if let Some(caps) = re.captures(line) {
                    let m = caps.get(1).or_else(|| caps.get(0)).map(|x| x.as_str()).unwrap_or("");
                    if !m.is_empty() && !is_placeholder_credential(m) {
                        findings.push(LeakFinding {
                            file: rel.clone(),
                            line: line_idx + 1,
                            rule: (*rule_name).to_string(),
                            preview_masked: mask_line_match(m),
                        });
                        if findings.len() >= 100 {
                            break;
                        }
                    }
                }
            }
            if findings.len() >= 100 {
                break;
            }
        }
    }

    let mut tracked_env_files = Vec::new();
    if can_ws.join(".git").exists() {
        let mut cmd = std::process::Command::new("git");
        cmd.args(["ls-files"]).current_dir(&can_ws);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout);
                for line in s.lines() {
                    let trimmed = line.trim();
                    let base = Path::new(trimmed)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("");
                    if (base == ".env" || base.starts_with(".env."))
                        && base != ".env.example"
                        && base != ".env.sample"
                        && base != ".env.template"
                    {
                        tracked_env_files.push(trimmed.to_string());
                    }
                }
            }
        }
    }

    let gi = check_gitignore_env_protection(&can_ws);
    let ok = findings.is_empty() && tracked_env_files.is_empty();
    Ok(LeakScanReport {
        ok,
        findings,
        tracked_env_files,
        gitignore_protected: gi.protected,
    })
}

const PRE_PUSH_GUARD_START: &str = "# Gemini Bots Pre-Push Leak Guard";
const PRE_PUSH_GUARD_END: &str = "# End Gemini Bots Pre-Push Leak Guard";
const PRE_PUSH_LEGACY_START: &str = "# Installed by Gemini Bots Studio Vault Guard";

fn build_pre_push_guard_block() -> &'static str {
    concat!(
        "# Gemini Bots Pre-Push Leak Guard\n",
        "if git ls-files | grep -E '(^|/)\\.env(\\..*)?$' | grep -vE '\\.env\\.(example|sample|template)$' >/dev/null 2>&1; then\n",
        "  echo \"BLOCKED by Gemini Bots Leak Guard: .env file is tracked in git!\" >&2\n",
        "  exit 1\n",
        "fi\n",
        "if git grep -nE '(sk-(proj-|or-v1-)?[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|BEGIN [A-Z0-9 ]*PRIVATE KEY)' -- ':!*.lock' ':!*.example' >/dev/null 2>&1; then\n",
        "  echo \"BLOCKED by Gemini Bots Leak Guard: potential hardcoded secret detected in tracked files!\" >&2\n",
        "  exit 1\n",
        "fi\n",
        "# End Gemini Bots Pre-Push Leak Guard"
    )
}

fn strip_pre_push_guard_block(content: &str) -> (String, bool, bool) {
    let lines: Vec<&str> = content.lines().collect();
    let mut kept: Vec<&str> = Vec::new();
    let mut i = 0usize;
    let mut removed_any = false;
    let mut removed_legacy = false;

    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed == PRE_PUSH_GUARD_START {
            removed_any = true;
            i += 1;
            let mut found_end = false;
            while i < lines.len() {
                let inner_t = lines[i].trim();
                if inner_t == PRE_PUSH_GUARD_END {
                    i += 1;
                    found_end = true;
                    break;
                }
                i += 1;
            }
            let _ = found_end;
            continue;
        }
        if trimmed == PRE_PUSH_LEGACY_START {
            removed_any = true;
            removed_legacy = true;
            i += 1;
            while i < lines.len() {
                let inner_t = lines[i].trim();
                i += 1;
                if inner_t == "exit 0" || inner_t == PRE_PUSH_GUARD_END {
                    break;
                }
            }
            continue;
        }
        kept.push(lines[i]);
        i += 1;
    }

    // Collapse excess blank lines introduced by stripping
    let mut normalized: Vec<&str> = Vec::new();
    for line in kept {
        if line.trim().is_empty() && normalized.last().is_some_and(|prev: &&str| prev.trim().is_empty()) {
            continue;
        }
        normalized.push(line);
    }
    while normalized.last().is_some_and(|l| l.trim().is_empty()) {
        normalized.pop();
    }
    let out = if normalized.is_empty() {
        String::new()
    } else {
        format!("{}\n", normalized.join("\n"))
    };
    (out, removed_any, removed_legacy)
}

fn has_non_guard_hook_commands(remaining: &str, removed_legacy: bool) -> bool {
    for line in remaining.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("#!") {
            continue;
        }
        if removed_legacy && (t == "set -e" || t == "exit 0") {
            continue;
        }
        return true;
    }
    false
}

pub fn install_pre_push_hook(workspace_root: &Path) -> Result<String> {
    let can_ws = dunce_canonicalize(workspace_root)?;
    let git_dir = can_ws.join(".git");
    if !git_dir.exists() {
        return Err(anyhow!("Workspace does not contain a .git directory"));
    }
    let hooks_dir = git_dir.join("hooks");
    std::fs::create_dir_all(&hooks_dir)?;
    let hook_path = hooks_dir.join("pre-push");
    let guard_block = build_pre_push_guard_block();

    let final_script = if hook_path.exists() {
        let existing = std::fs::read_to_string(&hook_path).unwrap_or_default();
        let (stripped, _, removed_legacy) = strip_pre_push_guard_block(&existing);
        if !has_non_guard_hook_commands(&stripped, removed_legacy) {
            format!("#!/usr/bin/env sh\n\n{guard_block}\n")
        } else {
            let mut lines: Vec<&str> = stripped.lines().collect();
            if lines.first().is_some_and(|l| l.trim_start().starts_with("#!")) {
                let shebang = lines.remove(0);
                while lines.first().is_some_and(|l| l.trim().is_empty()) {
                    lines.remove(0);
                }
                let rest = lines.join("\n");
                if rest.is_empty() {
                    format!("{shebang}\n\n{guard_block}\n")
                } else {
                    format!("{shebang}\n\n{guard_block}\n\n{rest}\n")
                }
            } else {
                format!("#!/usr/bin/env sh\n\n{guard_block}\n\n{}", stripped.trim_start())
            }
        }
    } else {
        format!("#!/usr/bin/env sh\n\n{guard_block}\n")
    };

    std::fs::write(&hook_path, final_script.as_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&hook_path)?.permissions();
        perms.set_mode(0o755);
        let _ = std::fs::set_permissions(&hook_path, perms);
    }
    Ok(hook_path.to_string_lossy().to_string())
}

pub fn uninstall_pre_push_hook(workspace_root: &Path) -> Result<String> {
    let can_ws = dunce_canonicalize(workspace_root)?;
    let git_dir = can_ws.join(".git");
    if !git_dir.exists() {
        return Err(anyhow!("Workspace does not contain a .git directory"));
    }
    let hook_path = git_dir.join("hooks").join("pre-push");
    if !hook_path.exists() {
        return Ok(hook_path.to_string_lossy().to_string());
    }
    let existing = std::fs::read_to_string(&hook_path)?;
    let (remaining, removed_any, removed_legacy) = strip_pre_push_guard_block(&existing);
    if removed_any {
        if !has_non_guard_hook_commands(&remaining, removed_legacy) {
            std::fs::remove_file(&hook_path)?;
        } else {
            std::fs::write(&hook_path, remaining.as_bytes())?;
        }
    }
    Ok(hook_path.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn env_masking_example_sync_gitignore_and_leak_scan_work() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let ws = dir.path().join("proj");
        std::fs::create_dir_all(ws.join("src")).unwrap();

        let ov = upsert_env_entries(
            &db,
            &ws,
            Some(".env"),
            &[
                EnvWriteEntry {
                    key: "STRIPE_SECRET".into(),
                    value: "sk_live_supersecret123456".into(),
                },
                EnvWriteEntry {
                    key: "APP_PORT".into(),
                    value: "3000".into(),
                },
            ],
            true,
            true,
            true,
        )
        .unwrap();

        assert!(ov.gitignore.protected);
        let env_file = ov.files.iter().find(|f| f.file == ".env").unwrap();
        let stripe_entry = env_file.entries.iter().find(|e| e.key == "STRIPE_SECRET").unwrap();
        assert_ne!(stripe_entry.masked_value, "sk_live_supersecret123456");
        assert!(stripe_entry.masked_value.contains("..."));

        let ex_content = std::fs::read_to_string(ws.join(".env.example")).unwrap();
        assert!(ex_content.contains("STRIPE_SECRET="));
        assert!(!ex_content.contains("sk_live_supersecret123456"));

        let revealed = reveal_env_or_vault_secret(&db, Some(&ws.to_string_lossy()), Some(".env"), "STRIPE_SECRET", None).unwrap();
        assert_eq!(revealed, "sk_live_supersecret123456");

        std::fs::write(ws.join("src/bad.ts"), "const exampleKey = 'whsec_testsecretkeyvalue999'; // example comment\n").unwrap();
        let scan = scan_workspace_for_leaks(&ws).unwrap();
        assert!(!scan.ok);
        assert!(scan.findings.iter().any(|f| f.file == "src/bad.ts" && f.rule.contains("whsec_")));
    }

    #[test]
    fn pre_push_hook_install_and_uninstall_preserve_custom_hooks_and_clean_up_standalone() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("repo");
        std::fs::create_dir_all(ws.join(".git").join("hooks")).unwrap();
        let hook_path = ws.join(".git").join("hooks").join("pre-push");

        // 1. Standalone install -> uninstall deletes the hook file
        install_pre_push_hook(&ws).unwrap();
        assert!(hook_path.exists());
        let txt = std::fs::read_to_string(&hook_path).unwrap();
        assert!(txt.contains("# Gemini Bots Pre-Push Leak Guard"));
        uninstall_pre_push_hook(&ws).unwrap();
        assert!(!hook_path.exists(), "Standalone guard hook file must be removed on uninstall");

        // 2. Preserves pre-existing custom hook commands across install -> uninstall
        std::fs::write(&hook_path, "#!/usr/bin/env sh\necho running-custom-tests\n").unwrap();
        install_pre_push_hook(&ws).unwrap();
        let combined = std::fs::read_to_string(&hook_path).unwrap();
        assert!(combined.contains("# Gemini Bots Pre-Push Leak Guard"));
        assert!(combined.contains("echo running-custom-tests"));

        uninstall_pre_push_hook(&ws).unwrap();
        assert!(hook_path.exists(), "Custom hook file must remain after removing Gemini Bots block");
        let after = std::fs::read_to_string(&hook_path).unwrap();
        assert!(!after.contains("Gemini Bots Pre-Push Leak Guard"));
        assert!(!after.contains("BLOCKED by Gemini Bots Leak Guard"));
        assert!(after.contains("echo running-custom-tests"));

        // 3. Legacy guard file is also cleanly removed
        std::fs::write(
            &hook_path,
            "#!/usr/bin/env sh\n# Installed by Gemini Bots Studio Vault Guard\nset -e\nexit 0\n",
        )
        .unwrap();
        uninstall_pre_push_hook(&ws).unwrap();
        assert!(!hook_path.exists(), "Legacy standalone guard must be deleted on uninstall");
    }
}
