use crate::db::Database;
use crate::security::scrub_child_env;
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, CONTENT_TYPE};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillMetadata {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub source_scope: String, // workspace | global | plugin
    pub source_path: String,
    pub active_winner: bool,
    pub enabled_for_bots: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillDetail {
    pub metadata: SkillMetadata,
    pub instructions_markdown: String,
    pub scripts: Vec<String>,
    pub references: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectorPreset {
    pub id: String,
    pub name: String,
    pub description: String,
    pub transport: String,
    pub command_or_url: String,
    pub args: Vec<String>,
    pub category: String,
}

pub fn list_connector_presets() -> Vec<ConnectorPreset> {
    vec![
        ConnectorPreset {
            id: "playwright-mcp".into(),
            name: "Playwright Browser MCP".into(),
            description: "Official Playwright MCP browser automation connector.".into(),
            transport: "stdio".into(),
            command_or_url: if cfg!(windows) { "npx.cmd".into() } else { "npx".into() },
            args: vec!["-y".into(), "@playwright/mcp@latest".into()],
            category: "Browser & QA".into(),
        },
        ConnectorPreset {
            id: "filesystem-mcp".into(),
            name: "Filesystem MCP".into(),
            description: "Standardized MCP workspace file & directory inspector.".into(),
            transport: "stdio".into(),
            command_or_url: if cfg!(windows) { "npx.cmd".into() } else { "npx".into() },
            args: vec!["-y".into(), "@modelcontextprotocol/server-filesystem".into(), ".".into()],
            category: "Workspace".into(),
        },
        ConnectorPreset {
            id: "memory-mcp".into(),
            name: "Knowledge Graph Memory MCP".into(),
            description: "Persistent cross-session entity memory graph over stdio.".into(),
            transport: "stdio".into(),
            command_or_url: if cfg!(windows) { "npx.cmd".into() } else { "npx".into() },
            args: vec!["-y".into(), "@modelcontextprotocol/server-memory".into()],
            category: "Memory".into(),
        },
        ConnectorPreset {
            id: "fetch-mcp".into(),
            name: "Web Fetch MCP".into(),
            description: "Read web docs and markdown cleanly via MCP.".into(),
            transport: "stdio".into(),
            command_or_url: if cfg!(windows) { "uvx".into() } else { "uvx".into() },
            args: vec!["mcp-server-fetch".into()],
            category: "Web".into(),
        },
        ConnectorPreset {
            id: "context7-mcp".into(),
            name: "Context7 Docs MCP".into(),
            description: "Up-to-date framework and library documentation connector.".into(),
            transport: "stdio".into(),
            command_or_url: if cfg!(windows) { "npx.cmd".into() } else { "npx".into() },
            args: vec!["-y".into(), "@upstash/context7-mcp".into()],
            category: "Docs".into(),
        },
        ConnectorPreset {
            id: "github-mcp".into(),
            name: "GitHub MCP".into(),
            description: "Official GitHub remote MCP server for repositories, pull requests, issues, and CI runs.".into(),
            transport: "streamable_http".into(),
            command_or_url: "https://api.githubcopilot.com/mcp/".into(),
            args: vec![],
            category: "Developer & Git".into(),
        },
        ConnectorPreset {
            id: "supabase-mcp".into(),
            name: "Supabase MCP".into(),
            description: "Managed Postgres schema, migrations, Edge Functions, and project management via Supabase MCP.".into(),
            transport: "streamable_http".into(),
            command_or_url: "https://mcp.supabase.com/mcp".into(),
            args: vec![],
            category: "Database & Backend".into(),
        },
        ConnectorPreset {
            id: "cloudflare-mcp".into(),
            name: "Cloudflare MCP".into(),
            description: "Cloudflare Workers, Pages, DNS, and documentation MCP server.".into(),
            transport: "streamable_http".into(),
            command_or_url: "https://docs.mcp.cloudflare.com/mcp".into(),
            args: vec![],
            category: "Cloud & Edge".into(),
        },
        ConnectorPreset {
            id: "linear-mcp".into(),
            name: "Linear MCP".into(),
            description: "Linear issues, cycles, projects, and roadmap workflows over Streamable HTTP MCP.".into(),
            transport: "streamable_http".into(),
            command_or_url: "https://mcp.linear.app/mcp".into(),
            args: vec![],
            category: "Project Management".into(),
        },
    ]
}

pub fn linked_connector_provider_for_preset(preset_id: &str) -> Option<&'static str> {
    match preset_id.trim().to_ascii_lowercase().as_str() {
        "github-mcp" => Some("github"),
        "supabase-mcp" => Some("supabase"),
        "cloudflare-mcp" => Some("cloudflare"),
        "linear-mcp" => Some("linear"),
        _ => None,
    }
}

pub fn linked_mcp_preset_for_connector(provider: &str) -> Option<&'static str> {
    match provider.trim().to_ascii_lowercase().as_str() {
        "github" => Some("github-mcp"),
        "supabase" => Some("supabase-mcp"),
        "cloudflare" => Some("cloudflare-mcp"),
        "linear" => Some("linear-mcp"),
        _ => None,
    }
}

pub fn infer_connector_provider_for_mcp(name: &str, command_or_url: &str) -> Option<&'static str> {
    let n = name.to_ascii_lowercase();
    let u = command_or_url.to_ascii_lowercase();
    if n.contains("github") || u.contains("githubcopilot.com") || u.contains("github.com") {
        Some("github")
    } else if n.contains("linear") || u.contains("linear.app") {
        Some("linear")
    } else if n.contains("supabase") || u.contains("supabase.com") {
        Some("supabase")
    } else if n.contains("cloudflare") || u.contains("cloudflare.com") {
        Some("cloudflare")
    } else if n.contains("vercel") || u.contains("vercel.com") {
        Some("vercel")
    } else if n.contains("render") || u.contains("render.com") {
        Some("render")
    } else if n.contains("neon") || u.contains("neon.tech") {
        Some("neon")
    } else {
        None
    }
}

pub fn suggested_secret_id_for_provider(provider: &str) -> String {
    format!("conn_{}", provider.trim().to_ascii_lowercase())
}

pub fn ensure_starter_skills(global_skills_dir: &Path) {
    let starters = [
        (
            "computer-use-operator",
            "Operate the live Windows Desktop & visible browser with real OS mouse/keyboard and Blue click-through overlay.",
            "1.2.0",
            "# Computer Use Operator\n\n- Start with `update_plan` during planning (Blue glow), then execute actions via `computer_use` (Blue glow + live OS Bot Cursor).\n- Call `discover_apps` or `launch_app` to find and launch Start Menu / Desktop / Registry apps (like Roblox, Notepad, Chrome, Edge).\n- Call `capture_screen` or `snapshot` to inspect the live Windows desktop, and `set_text` / `type_text` / `click` with verified readback.\n- Always verify `verification_ok=true` and `verified_text` readback before reporting success.\n- Never bypass CAPTCHAs, UAC prompts, or payments.\n",
        ),
        (
            "browser-web-researcher",
            "Conduct multi-source live web search, Playwright page inspection, and source corroboration before answering current-state questions.",
            "1.0.0",
            "# Browser Web Researcher\n\n- Start with `web_search` (DuckDuckGo, Wikipedia, GitHub, crates.io, Tavily).\n- Use `browser_run` with `open`, `search`, `extract_text`, `extract_links`, and `accessibility_tree` for dynamic pages.\n- Verify claims directly from fetched content and cite exact URLs.\n",
        ),
        (
            "free-api-connector",
            "Discover and call 1,150+ keyless public REST endpoints from the embedded Public APIs catalog without managing API keys.",
            "1.0.0",
            "# Free Public API Connector\n\n- Call `free_api_search` with a topic (weather, finance, geocoding, dictionaries, github, science, security).\n- Inspect candidate HTTPS endpoints and invoke live GET/POST queries via `free_api_request`.\n- Never hallucinate response payloads; quote returned JSON fields directly.\n",
        ),
        (
            "tdd-verifier",
            "Follow write-test-first verification: read existing tests, write minimal patches, run test/build commands via terminal_exec, and confirm zero regressions.",
            "1.0.0",
            "# TDD & Build Verifier\n\n- Inspect tests and build manifests (`package.json`, `Cargo.toml`, `pyproject.toml`) before editing.\n- Apply minimal surgical edits (`edit_file_block` / `edit_file_lines`).\n- Run the relevant check command via `terminal_exec` after the final edit.\n",
        ),
        (
            "code-reviewer",
            "Review diffs strictly for correctness, edge cases, injection/SSRF boundaries, performance, and unused dead code.",
            "1.0.0",
            "# Senior Code Reviewer\n\n- Use `git_inspect(subcommand=\"diff_full\")` to read every changed line.\n- Check error propagation, bounds, SSRF/path guards, and missing tests.\n- Provide concise, file-linked actionable findings.\n",
        ),
    ];

    for (slug, desc, ver, body) in starters {
        let dir = global_skills_dir.join(slug);
        let md_path = dir.join("SKILL.md");
        if !md_path.exists() {
            if std::fs::create_dir_all(&dir).is_ok() {
                let raw = format!(
                    "---\nname: {slug}\ndescription: {desc}\nmetadata:\n  version: \"{ver}\"\n---\n\n{body}"
                );
                let _ = std::fs::write(&md_path, raw);
            }
        }
    }
}

pub fn install_skill_markdown(
    global_skills_dir: &Path,
    workspace_root: Option<&Path>,
    scope: &str,
    name: &str,
    description: &str,
    instructions: &str,
) -> Result<SkillMetadata> {
    let clean_name: String = name
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let slug = clean_name.trim_matches('-').to_string();
    if slug.is_empty() {
        return Err(anyhow!("Skill name must contain letters or digits"));
    }
    let target_base = if scope == "workspace" {
        let ws = workspace_root.ok_or_else(|| anyhow!("Select a project folder to install a workspace skill"))?;
        ws.join(".gemini-bots").join("skills")
    } else {
        global_skills_dir.to_path_buf()
    };
    let dir = target_base.join(&slug);
    std::fs::create_dir_all(&dir)?;
    let skill_md = dir.join("SKILL.md");
    let raw = format!(
        "---\nname: {slug}\ndescription: {}\nmetadata:\n  version: \"1.0.0\"\n---\n\n{}\n",
        description.trim().replace('\n', " "),
        instructions.trim()
    );
    std::fs::write(&skill_md, raw)?;
    Ok(SkillMetadata {
        id: format!("{scope}:{slug}"),
        name: slug,
        description: description.trim().to_string(),
        version: "1.0.0".into(),
        source_scope: scope.to_string(),
        source_path: skill_md.to_string_lossy().to_string(),
        active_winner: true,
        enabled_for_bots: vec!["koordinator".into(), "builder".into()],
    })
}

pub fn delete_skill_file(skill_path: &Path) -> Result<()> {
    if !skill_path.exists() {
        return Err(anyhow!("Skill file not found"));
    }
    if skill_path.file_name().and_then(|n| n.to_str()) != Some("SKILL.md") {
        return Err(anyhow!("Refusing to delete non-SKILL.md file"));
    }
    std::fs::remove_file(skill_path)?;
    if let Some(parent) = skill_path.parent() {
        let _ = std::fs::remove_dir(parent);
    }
    Ok(())
}

/// Scans workspace (`.gemini-bots`, `.agents`, `.codex`, `.gemini`) and global skill directories using YAML frontmatter progressive disclosure (Level 1).
pub fn scan_skills(db: &Database, workspace_root: Option<&Path>, global_skills_dir: &Path) -> Result<Vec<SkillMetadata>> {
    let mut found: Vec<SkillMetadata> = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();

    let mut dirs_with_scope: Vec<(std::path::PathBuf, &'static str)> = Vec::new();
    if let Some(ws) = workspace_root {
        dirs_with_scope.push((ws.join(".geminibots").join("skills"), "workspace"));
        dirs_with_scope.push((ws.join(".gemini-bots").join("skills"), "workspace"));
        dirs_with_scope.push((ws.join(".agents").join("skills"), "workspace"));
        dirs_with_scope.push((ws.join(".codex").join("skills"), "workspace"));
        dirs_with_scope.push((ws.join(".gemini").join("skills"), "workspace"));
    }
    dirs_with_scope.push((global_skills_dir.to_path_buf(), "global"));

    for (dir, scope) in dirs_with_scope {
        if !dir.exists() {
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let skill_md = entry.path().join("SKILL.md");
                if !skill_md.exists() {
                    continue;
                }
                if let Ok((fm, _body)) = parse_skill_md(&skill_md) {
                    let is_winner = seen_names.insert(fm.name.clone());
                    let id = format!("{scope}:{}", fm.name);
                    found.push(SkillMetadata {
                        id,
                        name: fm.name,
                        description: fm.description,
                        version: fm.version,
                        source_scope: scope.to_string(),
                        source_path: skill_md.to_string_lossy().to_string(),
                        active_winner: is_winner,
                        enabled_for_bots: vec!["koordinator".into(), "builder".into()],
                    });
                }
            }
        }
    }

    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute("DELETE FROM skills_state", [])?;
    for s in &found {
        conn.execute(
            "INSERT INTO skills_state(id,name,description,source_scope,source_path,version,enabled_for_bots_json,active_winner,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                s.id,
                s.name,
                s.description,
                s.source_scope,
                s.source_path,
                s.version,
                serde_json::to_string(&s.enabled_for_bots)?,
                if s.active_winner { 1 } else { 0 },
                now
            ],
        )?;
    }

    Ok(found)
}

#[derive(Debug, Deserialize)]
struct SkillFrontmatterRaw {
    name: String,
    description: String,
    #[serde(default)]
    metadata: BTreeMap<String, Value>,
}

struct ParsedFrontmatter {
    name: String,
    description: String,
    version: String,
}

fn parse_skill_md(path: &Path) -> Result<(ParsedFrontmatter, String)> {
    let raw = std::fs::read_to_string(path)?;
    let trimmed = raw.trim_start();
    if !trimmed.starts_with("---") {
        return Err(anyhow!("Missing SKILL.md YAML frontmatter"));
    }
    let rest = &trimmed[3..];
    let end = rest.find("\n---").ok_or_else(|| anyhow!("Unclosed SKILL.md YAML frontmatter"))?;
    let yaml_part = &rest[..end];
    let body = rest[end + 4..].trim().to_string();
    let parsed: SkillFrontmatterRaw = serde_yaml::from_str(yaml_part)?;
    let version = parsed
        .metadata
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("1.0.0")
        .to_string();
    Ok((
        ParsedFrontmatter {
            name: parsed.name,
            description: parsed.description,
            version,
        },
        body,
    ))
}

/// Level 2+3 progressive load: reads full SKILL.md instructions and resource paths ONLY when activated.
pub fn load_skill_detail(skill_path: &Path) -> Result<SkillDetail> {
    let (fm, body) = parse_skill_md(skill_path)?;
    let parent = skill_path.parent().unwrap_or_else(|| Path::new("."));
    let mut scripts = Vec::new();
    let mut references = Vec::new();
    if let Ok(rd) = std::fs::read_dir(parent.join("scripts")) {
        for e in rd.flatten() {
            scripts.push(e.file_name().to_string_lossy().to_string());
        }
    }
    if let Ok(rd) = std::fs::read_dir(parent.join("references")) {
        for e in rd.flatten() {
            references.push(e.file_name().to_string_lossy().to_string());
        }
    }
    Ok(SkillDetail {
        metadata: SkillMetadata {
            id: fm.name.clone(),
            name: fm.name,
            description: fm.description,
            version: fm.version,
            source_scope: "resolved".into(),
            source_path: skill_path.to_string_lossy().to_string(),
            active_winner: true,
            enabled_for_bots: vec![],
        },
        instructions_markdown: body,
        scripts,
        references,
    })
}

/// Searches active-winner skills lazily by query string, returning ranked matches without dumping all skills into context.
pub fn search_skills_ranked(skills: &[SkillMetadata], query: &str, limit: usize) -> Vec<SkillMetadata> {
    let q = query.trim().to_ascii_lowercase();
    let cap = limit.clamp(1, 25);
    let tokens: Vec<&str> = q
        .split(|c: char| !c.is_alphanumeric() && c != '-' && c != '_')
        .filter(|t| t.len() >= 2)
        .collect();

    let mut scored: Vec<(i32, &SkillMetadata)> = skills
        .iter()
        .filter(|s| s.active_winner)
        .filter_map(|s| {
            if q.is_empty() {
                return Some((1, s));
            }
            let name_l = s.name.to_ascii_lowercase();
            let desc_l = s.description.to_ascii_lowercase();
            let mut score = 0i32;
            if name_l == q {
                score += 100;
            } else if name_l.contains(&q) {
                score += 50;
            }
            if desc_l.contains(&q) {
                score += 25;
            }
            for tok in &tokens {
                if name_l.contains(tok) {
                    score += 15;
                } else if desc_l.contains(tok) {
                    score += 6;
                }
            }
            if score > 0 {
                Some((score, s))
            } else {
                None
            }
        })
        .collect();

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
    scored.into_iter().take(cap).map(|(_, s)| s.clone()).collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolSpec {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ParsedMcpServerConfig {
    pub name: String,
    pub transport: String,
    pub command_or_url: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub enabled: bool,
}

#[derive(Debug, Clone)]
pub struct McpServerRecord {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub command_or_url: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub secret_id: Option<String>,
    pub enabled: bool,
    pub last_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerSnapshot {
    pub id: String,
    pub name: String,
    pub connected: bool,
    pub status: String,
    pub tools_count: usize,
    pub tools: Vec<McpToolSpec>,
    pub last_error: Option<String>,
    pub updated_at: String,
}

pub fn normalize_mcp_lookup_key(s: &str) -> String {
    s.trim()
        .to_ascii_lowercase()
        .replace(['_', '-'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn parse_env_allowlist_json(raw: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return out;
    };
    match val {
        Value::Object(map) => {
            for (k, v) in map {
                let key = k.trim();
                if key.is_empty() {
                    continue;
                }
                let s = match v {
                    Value::String(s) => s,
                    Value::Null => continue,
                    other => other.to_string(),
                };
                out.insert(key.to_string(), s);
            }
        }
        Value::Array(arr) => {
            for item in arr {
                let Some(raw_item) = item.as_str() else { continue };
                let trimmed = raw_item.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Some((k, v)) = trimmed.split_once('=') {
                    if !k.trim().is_empty() {
                        out.insert(k.trim().to_string(), v.to_string());
                    }
                } else if let Ok(v) = std::env::var(trimmed) {
                    out.insert(trimmed.to_string(), v);
                }
            }
        }
        _ => {}
    }
    out
}

pub fn load_mcp_records(db: &Database, only_enabled: bool) -> Result<Vec<McpServerRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let sql = if only_enabled {
        "SELECT id, name, transport, command_or_url, args_json, env_allowlist_json, secret_id, enabled, last_status FROM mcp_servers WHERE enabled != 0 ORDER BY rowid ASC"
    } else {
        "SELECT id, name, transport, command_or_url, args_json, env_allowlist_json, secret_id, enabled, last_status FROM mcp_servers ORDER BY rowid ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([], |r| {
        let args_str: String = r.get(4)?;
        let env_str: String = r.get(5)?;
        Ok(McpServerRecord {
            id: r.get(0)?,
            name: r.get(1)?,
            transport: r.get(2)?,
            command_or_url: r.get(3)?,
            args: serde_json::from_str(&args_str).unwrap_or_default(),
            env: parse_env_allowlist_json(&env_str),
            secret_id: r.get(6)?,
            enabled: r.get::<_, i64>(7)? != 0,
            last_status: r.get(8)?,
        })
    })?;
    Ok(rows.filter_map(|x| x.ok()).collect())
}

pub fn resolve_mcp_bearer_secret(db: Option<&Database>, record: &McpServerRecord) -> Option<String> {
    if let (Some(database), Some(sid)) = (
        db,
        record
            .secret_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    ) {
        if let Some(provider) = sid
            .strip_prefix("conn_")
            .or_else(|| sid.strip_prefix("connector:"))
            .or_else(|| sid.strip_prefix("connector_"))
        {
            if let Some(tok) = crate::connectors::load_connector_secret(database, provider) {
                if !tok.trim().is_empty() {
                    return Some(tok);
                }
            }
        }

        if let Ok(conn) = database.conn.lock() {
            let enc_opt: Option<String> = conn
                .query_row(
                    "SELECT encrypted_value FROM vault_secrets WHERE id = ?1 LIMIT 1",
                    params![sid],
                    |r| r.get(0),
                )
                .ok()
                .or_else(|| {
                    conn.query_row(
                        "SELECT encrypted_value FROM vault_secrets WHERE key_name = ?1 ORDER BY updated_at DESC LIMIT 1",
                        params![sid],
                        |r| r.get(0),
                    )
                    .ok()
                })
                .or_else(|| {
                    conn.query_row(
                        "SELECT encrypted_value FROM secrets WHERE id = ?1 LIMIT 1",
                        params![sid],
                        |r| r.get(0),
                    )
                    .ok()
                });
            if let Some(enc) = enc_opt {
                if let Ok(plain) = crate::security::DpapiSecretStore::unprotect(&enc) {
                    if !plain.trim().is_empty() {
                        return Some(plain);
                    }
                }
            }
        }

        // Fallback if secret_id directly names a service connector provider
        if let Some(tok) = crate::connectors::load_connector_secret(database, sid) {
            if !tok.trim().is_empty() {
                return Some(tok);
            }
        }
    }
    None
}

pub async fn install_mcp_preset(
    db: &Database,
    mcp: &McpManager,
    preset_id: &str,
    secret_id_override: Option<&str>,
    name_override: Option<&str>,
    command_or_url_override: Option<&str>,
) -> std::result::Result<(McpServerRecord, McpServerSnapshot), (u16, String)> {
    let presets = list_connector_presets();
    let preset = presets
        .into_iter()
        .find(|p| p.id.eq_ignore_ascii_case(preset_id.trim()))
        .ok_or_else(|| (404, format!("Unknown MCP preset '{preset_id}'")))?;

    let linked_provider = linked_connector_provider_for_preset(&preset.id);
    let auto_secret_id = linked_provider.and_then(|prov| {
        crate::connectors::load_connector_secret(db, prov)
            .filter(|t| !t.trim().is_empty())
            .map(|_| suggested_secret_id_for_provider(prov))
    });

    let effective_secret_id = secret_id_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(auto_secret_id);

    let effective_name = name_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| preset.name.clone());

    let effective_command_or_url = command_or_url_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| preset.command_or_url.clone());

    let id = format!("mcp_preset_{}", preset.id.replace('-', "_"));
    let args_json = serde_json::to_string(&preset.args).unwrap_or_else(|_| "[]".to_string());
    let now = Utc::now().to_rfc3339();
    {
        let conn = db
            .conn
            .lock()
            .map_err(|_| (500, "DB lock poison".to_string()))?;
        conn.execute(
            "INSERT INTO mcp_servers(id, name, transport, command_or_url, args_json, env_allowlist_json, secret_id, enabled, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, '{}', ?6, 1, ?7)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                transport = excluded.transport,
                command_or_url = excluded.command_or_url,
                args_json = excluded.args_json,
                secret_id = COALESCE(excluded.secret_id, mcp_servers.secret_id),
                enabled = 1,
                updated_at = excluded.updated_at",
            params![
                id,
                effective_name,
                preset.transport,
                effective_command_or_url,
                args_json,
                effective_secret_id,
                now
            ],
        )
        .map_err(|e| (500, format!("Failed saving MCP preset server: {e}")))?;
    }

    let record = find_mcp_record(db, &id)
        .map_err(|e| (500, e.to_string()))?
        .ok_or_else(|| (500, "Saved MCP preset server not found".to_string()))?;

    let snapshot = mcp
        .ensure_connected(Some(db), &record, 3000)
        .await
        .unwrap_or_else(|e| McpServerSnapshot {
            id: record.id.clone(),
            name: record.name.clone(),
            connected: false,
            status: format!("Error: {e}"),
            tools_count: 0,
            tools: Vec::new(),
            last_error: Some(e.to_string()),
            updated_at: Utc::now().to_rfc3339(),
        });

    Ok((record, snapshot))
}

pub fn find_mcp_record(db: &Database, name_or_id: &str) -> Result<Option<McpServerRecord>> {
    let records = load_mcp_records(db, false)?;
    let needle_raw = name_or_id.trim();
    if needle_raw.is_empty() {
        return Ok(None);
    }
    if let Some(exact) = records.iter().find(|r| r.id == needle_raw || r.name == needle_raw) {
        return Ok(Some(exact.clone()));
    }
    let needle_norm = normalize_mcp_lookup_key(needle_raw);
    Ok(records
        .into_iter()
        .find(|r| r.id.eq_ignore_ascii_case(needle_raw) || normalize_mcp_lookup_key(&r.name) == needle_norm))
}

fn strip_markdown_json_fences(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest
            .split_once('\n')
            .map(|(_, body)| body)
            .unwrap_or(rest);
        if let Some(body) = after_lang.strip_suffix("```") {
            return body.trim().to_string();
        }
    }
    trimmed.to_string()
}

fn parse_single_mcp_entry(default_name: Option<&str>, obj: &serde_json::Map<String, Value>) -> Result<ParsedMcpServerConfig> {
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| default_name.map(str::trim).filter(|s| !s.is_empty()).map(String::from));

    let cmd_opt = obj
        .get("command")
        .or_else(|| obj.get("command_or_url"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let url_opt = obj
        .get("url")
        .or_else(|| obj.get("serverUrl"))
        .or_else(|| obj.get("httpUrl"))
        .or_else(|| obj.get("endpoint"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let explicit_transport = obj
        .get("transport")
        .or_else(|| obj.get("type"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase());

    let (transport, command_or_url) = if let Some(cmd) = cmd_opt {
        if cmd.starts_with("http://") || cmd.starts_with("https://") {
            ("streamable_http".to_string(), cmd.to_string())
        } else {
            let t = match explicit_transport.as_deref() {
                Some("http") | Some("sse") | Some("streamable_http") | Some("streamable-http") => {
                    "streamable_http"
                }
                _ => "stdio",
            };
            (t.to_string(), cmd.to_string())
        }
    } else if let Some(url) = url_opt {
        ("streamable_http".to_string(), url.to_string())
    } else {
        return Err(anyhow!(
            "MCP server entry is missing 'command' or 'url'"
        ));
    };

    let args: Vec<String> = match obj.get("args") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                Value::Bool(b) => Some(b.to_string()),
                _ => None,
            })
            .collect(),
        Some(Value::String(s)) => s
            .split_whitespace()
            .map(String::from)
            .collect(),
        _ => Vec::new(),
    };

    let mut env = BTreeMap::new();
    if let Some(Value::Object(env_obj)) = obj.get("env") {
        for (k, v) in env_obj {
            if !k.trim().is_empty() {
                let val_str = match v {
                    Value::String(s) => s.clone(),
                    Value::Null => continue,
                    other => other.to_string(),
                };
                env.insert(k.trim().to_string(), val_str);
            }
        }
    } else if let Some(Value::Array(env_arr)) = obj.get("env_allowlist") {
        for item in env_arr {
            if let Some(s) = item.as_str() {
                if let Some((k, v)) = s.split_once('=') {
                    env.insert(k.trim().to_string(), v.to_string());
                } else if let Ok(v) = std::env::var(s.trim()) {
                    env.insert(s.trim().to_string(), v);
                }
            }
        }
    }

    let enabled = if obj.get("disabled").and_then(|v| v.as_bool()) == Some(true) {
        false
    } else {
        obj.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true)
    };

    let resolved_name = name.unwrap_or_else(|| {
        Path::new(&command_or_url)
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("custom-mcp")
            .to_string()
    });

    Ok(ParsedMcpServerConfig {
        name: resolved_name,
        transport,
        command_or_url,
        args,
        env,
        enabled,
    })
}

/// Parses standard Claude/Cursor/Antigravity/VS Code MCP JSON configs into server definitions.
pub fn parse_mcp_json_config(raw_json: &str) -> Result<Vec<ParsedMcpServerConfig>> {
    let cleaned = strip_markdown_json_fences(raw_json);
    if cleaned.is_empty() {
        return Err(anyhow!("MCP JSON config is empty"));
    }
    let val: Value = serde_json::from_str(&cleaned).map_err(|e| anyhow!("Invalid MCP JSON: {e}"))?;
    let mut out = Vec::new();

    match &val {
        Value::Object(root) => {
            if let Some(Value::Object(map)) = root.get("mcpServers").or_else(|| root.get("servers")) {
                for (name, entry) in map {
                    let obj = entry
                        .as_object()
                        .ok_or_else(|| anyhow!("Server '{name}' must be a JSON object"))?;
                    out.push(parse_single_mcp_entry(Some(name), obj)?);
                }
            } else if root.contains_key("command")
                || root.contains_key("command_or_url")
                || root.contains_key("url")
                || root.contains_key("serverUrl")
                || root.contains_key("httpUrl")
            {
                out.push(parse_single_mcp_entry(None, root)?);
            } else {
                // Direct { "Roblox_Studio": { "command": ..., "args": [...] } } map
                for (name, entry) in root {
                    if let Some(obj) = entry.as_object() {
                        if obj.contains_key("command")
                            || obj.contains_key("command_or_url")
                            || obj.contains_key("url")
                            || obj.contains_key("serverUrl")
                            || obj.contains_key("httpUrl")
                        {
                            out.push(parse_single_mcp_entry(Some(name), obj)?);
                        }
                    }
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                let obj = item
                    .as_object()
                    .ok_or_else(|| anyhow!("Each item in MCP JSON array must be an object"))?;
                out.push(parse_single_mcp_entry(None, obj)?);
            }
        }
        _ => return Err(anyhow!("MCP JSON must be an object or array")),
    }

    if out.is_empty() {
        return Err(anyhow!(
            "No valid MCP server entries found. Expected {{\"mcpServers\": {{\"name\": {{\"command\": ..., \"args\": [...]}}}}}}"
        ));
    }
    Ok(out)
}

fn expand_windows_env_vars(input: &str, env_map: &BTreeMap<String, String>) -> String {
    let mut out = String::with_capacity(input.len());
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '%' {
            if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == '%') {
                let var_name: String = chars[i + 1..i + 1 + rel_end].iter().collect();
                if !var_name.is_empty() && !var_name.contains(' ') {
                    if let Some(val) = env_map
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case(&var_name))
                        .map(|(_, v)| v.as_str())
                        .or_else(|| None)
                    {
                        out.push_str(val);
                        i += rel_end + 2;
                        continue;
                    }
                    if let Ok(val) = std::env::var(&var_name) {
                        out.push_str(&val);
                        i += rel_end + 2;
                        continue;
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpNotificationEvent {
    pub server_id: String,
    pub method: String,
    pub params: Value,
    pub received_at: String,
}

async fn read_rpc_response_by_id(
    reader: &mut Lines<BufReader<ChildStdout>>,
    expected_id: i64,
    dur: Duration,
    stderr_tail: Option<&Arc<StdMutex<VecDeque<String>>>>,
) -> Result<Value> {
    read_rpc_response_by_id_with_notifs(reader, expected_id, dur, stderr_tail, None, "").await
}

async fn read_rpc_response_by_id_with_notifs(
    reader: &mut Lines<BufReader<ChildStdout>>,
    expected_id: i64,
    dur: Duration,
    stderr_tail: Option<&Arc<StdMutex<VecDeque<String>>>>,
    notif_sink: Option<&Arc<StdMutex<VecDeque<McpNotificationEvent>>>>,
    server_id: &str,
) -> Result<Value> {
    let deadline = tokio::time::Instant::now() + dur;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            let tail = stderr_tail
                .and_then(|m| m.lock().ok().map(|q| q.iter().cloned().collect::<Vec<_>>().join(" | ")))
                .unwrap_or_default();
            if tail.is_empty() {
                return Err(anyhow!("MCP request timed out after {}ms", dur.as_millis()));
            }
            return Err(anyhow!(
                "MCP request timed out after {}ms (stderr: {tail})",
                dur.as_millis()
            ));
        }
        let rem = deadline.saturating_duration_since(now);
        let line_opt = tokio::time::timeout(rem, reader.next_line())
            .await
            .map_err(|_| anyhow!("MCP read timed out after {}ms", dur.as_millis()))?
            .map_err(|e| anyhow!("MCP read error: {e}"))?;

        let Some(line) = line_opt else {
            let tail = stderr_tail
                .and_then(|m| m.lock().ok().map(|q| q.iter().cloned().collect::<Vec<_>>().join(" | ")))
                .unwrap_or_default();
            if tail.is_empty() {
                return Err(anyhow!("MCP server EOF"));
            }
            return Err(anyhow!("MCP server EOF (stderr: {tail})"));
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(resp) = serde_json::from_str::<Value>(trimmed) else {
            // Skip stray non-JSON stdout banner/log lines emitted by batch scripts.
            continue;
        };
        let resp_id = resp.get("id").and_then(|v| v.as_i64());
        if resp_id == Some(expected_id) {
            return Ok(resp);
        }
        if resp_id.is_none() {
            if let Some(sink) = notif_sink {
                if let Some(method) = resp.get("method").and_then(|v| v.as_str()) {
                    if let Ok(mut q) = sink.lock() {
                        if q.len() >= 100 {
                            q.pop_front();
                        }
                        q.push_back(McpNotificationEvent {
                            server_id: server_id.to_string(),
                            method: method.to_string(),
                            params: resp.get("params").cloned().unwrap_or(json!({})),
                            received_at: Utc::now().to_rfc3339(),
                        });
                    }
                }
            }
        }
    }
}

/// Real MCP client supporting both local `stdio` subprocesses and remote `Streamable HTTP`.
pub struct McpClient;

static NEXT_RPC_ID: AtomicI64 = AtomicI64::new(1);

impl McpClient {
    pub async fn stdio_list_and_call(
        command: &str,
        args: &[String],
        env_allowlist: &BTreeMap<String, String>,
        call_tool: Option<(&str, Value)>,
        timeout_ms: u64,
    ) -> Result<(Vec<McpToolSpec>, Option<Value>)> {
        let clean_env = scrub_child_env(env_allowlist);
        let resolved_cmd = if command.eq_ignore_ascii_case("cmd") || command.eq_ignore_ascii_case("cmd.exe") {
            command.to_string()
        } else {
            expand_windows_env_vars(command, &clean_env)
        };
        let mut cmd = Command::new(&resolved_cmd);
        cmd.args(args)
            .env_clear()
            .envs(&clean_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        let mut child = cmd
            .spawn()
            .with_context(|| format!("Failed to start MCP stdio server: {resolved_cmd}"))?;
        #[cfg(windows)]
        let _job_guard = child.id().and_then(crate::tools::attach_to_kill_on_close_job);

        let mut stdin = child.stdin.take().ok_or_else(|| anyhow!("Missing MCP stdin handle"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("Missing MCP stdout handle"))?;
        let stderr_tail = Arc::new(StdMutex::new(VecDeque::with_capacity(12)));
        if let Some(stderr) = child.stderr.take() {
            let tail_clone = stderr_tail.clone();
            tokio::spawn(async move {
                let mut err_lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = err_lines.next_line().await {
                    if let Ok(mut q) = tail_clone.lock() {
                        if q.len() >= 12 {
                            q.pop_front();
                        }
                        q.push_back(line);
                    }
                }
            });
        }
        let mut reader = BufReader::new(stdout).lines();

        let dur = Duration::from_millis(timeout_ms.max(1000));

        // 1. initialize
        let init_id = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
        let init_msg = json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": { "listChanged": true } },
                "clientInfo": { "name": "GeminiBotsRuntime", "version": "1.0.0" }
            }
        });
        stdin.write_all(format!("{init_msg}\n").as_bytes()).await?;
        stdin.flush().await?;
        let init_resp = read_rpc_response_by_id(&mut reader, init_id, dur, Some(&stderr_tail)).await?;
        if let Some(err) = init_resp.get("error") {
            let _ = child.kill().await;
            return Err(anyhow!("MCP initialize error: {err}"));
        }

        // notifications/initialized
        let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        stdin.write_all(format!("{notif}\n").as_bytes()).await?;
        stdin.flush().await?;

        // 2. Paginated tools/list
        let mut all_tools = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let lid = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let list_msg = json!({ "jsonrpc": "2.0", "id": lid, "method": "tools/list", "params": params });
            stdin.write_all(format!("{list_msg}\n").as_bytes()).await?;
            stdin.flush().await?;
            let resp = read_rpc_response_by_id(&mut reader, lid, dur, Some(&stderr_tail)).await?;
            if let Some(arr) = resp.get("result").and_then(|r| r.get("tools")).and_then(|t| t.as_array()) {
                for t in arr {
                    all_tools.push(McpToolSpec {
                        name: t.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
                        description: t.get("description").and_then(|x| x.as_str()).map(String::from),
                        input_schema: t.get("inputSchema").cloned().unwrap_or(json!({"type":"object"})),
                    });
                }
            }
            cursor = resp
                .get("result")
                .and_then(|r| r.get("nextCursor"))
                .and_then(|c| c.as_str())
                .map(String::from);
            if cursor.is_none() {
                break;
            }
        }

        // 3. Optional tools/call
        let mut call_res = None;
        if let Some((t_name, t_args)) = call_tool {
            let cid = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
            let call_msg = json!({
                "jsonrpc": "2.0",
                "id": cid,
                "method": "tools/call",
                "params": { "name": t_name, "arguments": t_args }
            });
            stdin.write_all(format!("{call_msg}\n").as_bytes()).await?;
            stdin.flush().await?;
            let resp = read_rpc_response_by_id(&mut reader, cid, dur, Some(&stderr_tail)).await?;
            if let Some(err) = resp.get("error") {
                let _ = child.kill().await;
                return Err(anyhow!("MCP error: {err}"));
            }
            call_res = resp.get("result").cloned();
        }

        let _ = child.kill().await;
        Ok((all_tools, call_res))
    }

    pub async fn streamable_http_list_and_call(
        endpoint_url: &str,
        bearer_secret: Option<&str>,
        call_tool: Option<(&str, Value)>,
        timeout_ms: u64,
    ) -> Result<(Vec<McpToolSpec>, Option<Value>)> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_millis(timeout_ms.max(1000)))
            .build()?;

        let build_headers = |session: Option<&str>| -> Result<HeaderMap> {
            let mut h = HeaderMap::new();
            h.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            h.insert(ACCEPT, HeaderValue::from_static("application/json, text/event-stream"));
            if let Some(tok) = bearer_secret {
                h.insert(
                    reqwest::header::AUTHORIZATION,
                    HeaderValue::from_str(&format!("Bearer {tok}"))?,
                );
            }
            if let Some(sid) = session {
                h.insert("mcp-session-id", HeaderValue::from_str(sid)?);
            }
            Ok(h)
        };

        let init_id = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
        let init_body = json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": { "listChanged": true } },
                "clientInfo": { "name": "GeminiBotsRuntime", "version": "1.0.0" }
            }
        });
        let init_resp = client
            .post(endpoint_url)
            .headers(build_headers(None)?)
            .json(&init_body)
            .send()
            .await?;
        let session_id = init_resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(String::from);
        if !init_resp.status().is_success() {
            return Err(anyhow!("MCP HTTP initialize error: {}", init_resp.status()));
        }

        let mut all_tools = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let lid = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let resp = client
                .post(endpoint_url)
                .headers(build_headers(session_id.as_deref())?)
                .json(&json!({ "jsonrpc": "2.0", "id": lid, "method": "tools/list", "params": params }))
                .send()
                .await?;
            let v: Value = parse_http_or_sse_json(resp).await?;
            if let Some(arr) = v.get("result").and_then(|r| r.get("tools")).and_then(|t| t.as_array()) {
                for t in arr {
                    all_tools.push(McpToolSpec {
                        name: t.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
                        description: t.get("description").and_then(|x| x.as_str()).map(String::from),
                        input_schema: t.get("inputSchema").cloned().unwrap_or(json!({"type":"object"})),
                    });
                }
            }
            cursor = v
                .get("result")
                .and_then(|r| r.get("nextCursor"))
                .and_then(|c| c.as_str())
                .map(String::from);
            if cursor.is_none() {
                break;
            }
        }

        let mut call_res = None;
        if let Some((t_name, t_args)) = call_tool {
            let cid = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
            let resp = client
                .post(endpoint_url)
                .headers(build_headers(session_id.as_deref())?)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": cid,
                    "method": "tools/call",
                    "params": { "name": t_name, "arguments": t_args }
                }))
                .send()
                .await?;
            let v: Value = parse_http_or_sse_json(resp).await?;
            if let Some(err) = v.get("error") {
                return Err(anyhow!("MCP HTTP tool error: {err}"));
            }
            call_res = v.get("result").cloned();
        }

        Ok((all_tools, call_res))
    }
}

struct PersistentStdioInner {
    child: Child,
    stdin: ChildStdin,
    reader: Lines<BufReader<ChildStdout>>,
    stderr_tail: Arc<StdMutex<VecDeque<String>>>,
    #[cfg(windows)]
    _job_guard: Option<crate::tools::JobGuard>,
}

struct PersistentStdioSession {
    server_id: String,
    signature: String,
    started_at: Instant,
    tools: Vec<McpToolSpec>,
    notifications: Arc<StdMutex<VecDeque<McpNotificationEvent>>>,
    subscribed_uris: Arc<StdMutex<HashSet<String>>>,
    inner: tokio::sync::Mutex<PersistentStdioInner>,
}

impl PersistentStdioSession {
    async fn spawn_and_init(record: &McpServerRecord, timeout_ms: u64) -> Result<Self> {
        let clean_env = scrub_child_env(&record.env);
        let resolved_cmd = if record.command_or_url.eq_ignore_ascii_case("cmd")
            || record.command_or_url.eq_ignore_ascii_case("cmd.exe")
        {
            record.command_or_url.clone()
        } else {
            expand_windows_env_vars(&record.command_or_url, &clean_env)
        };
        let mut cmd = Command::new(&resolved_cmd);
        cmd.args(&record.args)
            .env_clear()
            .envs(&clean_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        let mut child = cmd
            .spawn()
            .with_context(|| format!("Failed to start MCP stdio server '{}': {resolved_cmd}", record.name))?;
        #[cfg(windows)]
        let job_guard = child.id().and_then(crate::tools::attach_to_kill_on_close_job);

        let mut stdin = child.stdin.take().ok_or_else(|| anyhow!("Missing MCP stdin handle"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("Missing MCP stdout handle"))?;
        let stderr_tail = Arc::new(StdMutex::new(VecDeque::with_capacity(16)));
        let notifications = Arc::new(StdMutex::new(VecDeque::with_capacity(64)));
        let subscribed_uris = Arc::new(StdMutex::new(HashSet::new()));
        if let Some(stderr) = child.stderr.take() {
            let tail_clone = stderr_tail.clone();
            tokio::spawn(async move {
                let mut err_lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = err_lines.next_line().await {
                    if let Ok(mut q) = tail_clone.lock() {
                        if q.len() >= 16 {
                            q.pop_front();
                        }
                        q.push_back(line);
                    }
                }
            });
        }
        let mut reader = BufReader::new(stdout).lines();
        let dur = Duration::from_millis(timeout_ms.max(2000));

        let init_id = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
        let init_msg = json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {
                    "tools": { "listChanged": true },
                    "resources": { "subscribe": true, "listChanged": true }
                },
                "clientInfo": { "name": "GeminiBotsRuntime", "version": "1.1.0" }
            }
        });
        stdin.write_all(format!("{init_msg}\n").as_bytes()).await?;
        stdin.flush().await?;
        let init_resp = read_rpc_response_by_id_with_notifs(
            &mut reader,
            init_id,
            dur,
            Some(&stderr_tail),
            Some(&notifications),
            &record.id,
        )
        .await?;
        if let Some(err) = init_resp.get("error") {
            let _ = child.kill().await;
            return Err(anyhow!("MCP initialize error: {err}"));
        }

        let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        stdin.write_all(format!("{notif}\n").as_bytes()).await?;
        stdin.flush().await?;

        let mut all_tools = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let lid = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let list_msg = json!({ "jsonrpc": "2.0", "id": lid, "method": "tools/list", "params": params });
            stdin.write_all(format!("{list_msg}\n").as_bytes()).await?;
            stdin.flush().await?;
            let resp = read_rpc_response_by_id_with_notifs(
                &mut reader,
                lid,
                dur,
                Some(&stderr_tail),
                Some(&notifications),
                &record.id,
            )
            .await?;
            if let Some(arr) = resp.get("result").and_then(|r| r.get("tools")).and_then(|t| t.as_array()) {
                for t in arr {
                    all_tools.push(McpToolSpec {
                        name: t.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
                        description: t.get("description").and_then(|x| x.as_str()).map(String::from),
                        input_schema: t.get("inputSchema").cloned().unwrap_or(json!({"type":"object"})),
                    });
                }
            }
            cursor = resp
                .get("result")
                .and_then(|r| r.get("nextCursor"))
                .and_then(|c| c.as_str())
                .map(String::from);
            if cursor.is_none() {
                break;
            }
        }

        let signature = McpManager::record_signature(record);

        Ok(Self {
            server_id: record.id.clone(),
            signature,
            started_at: Instant::now(),
            tools: all_tools,
            notifications,
            subscribed_uris,
            inner: tokio::sync::Mutex::new(PersistentStdioInner {
                child,
                stdin,
                reader,
                stderr_tail,
                #[cfg(windows)]
                _job_guard: job_guard,
            }),
        })
    }

    async fn is_alive(&self) -> bool {
        let mut guard = self.inner.lock().await;
        matches!(guard.child.try_wait(), Ok(None))
    }

    async fn call_tool(&self, tool_name: &str, arguments: Value, timeout_ms: u64) -> Result<Option<Value>> {
        let mut guard = self.inner.lock().await;
        if let Ok(Some(status)) = guard.child.try_wait() {
            return Err(anyhow!("MCP stdio process exited ({status})"));
        }
        let cid = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
        let prog_tok = format!("mcp_prog_{cid}");
        let call_msg = json!({
            "jsonrpc": "2.0",
            "id": cid,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": arguments,
                "_meta": { "progressToken": prog_tok }
            }
        });
        guard.stdin.write_all(format!("{call_msg}\n").as_bytes()).await?;
        guard.stdin.flush().await?;
        let tail = guard.stderr_tail.clone();
        let dur = Duration::from_millis(timeout_ms.max(2000));
        let resp = read_rpc_response_by_id_with_notifs(
            &mut guard.reader,
            cid,
            dur,
            Some(&tail),
            Some(&self.notifications),
            &self.server_id,
        )
        .await?;
        if let Some(err) = resp.get("error") {
            return Err(anyhow!("MCP tool error: {err}"));
        }
        Ok(resp.get("result").cloned())
    }

    async fn rpc_request(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Option<Value>> {
        let mut guard = self.inner.lock().await;
        if let Ok(Some(status)) = guard.child.try_wait() {
            return Err(anyhow!("MCP stdio process exited ({status})"));
        }
        let cid = NEXT_RPC_ID.fetch_add(1, Ordering::Relaxed);
        let msg = json!({
            "jsonrpc": "2.0",
            "id": cid,
            "method": method,
            "params": params
        });
        guard.stdin.write_all(format!("{msg}\n").as_bytes()).await?;
        guard.stdin.flush().await?;
        let tail = guard.stderr_tail.clone();
        let dur = Duration::from_millis(timeout_ms.max(2000));
        let resp = read_rpc_response_by_id_with_notifs(
            &mut guard.reader,
            cid,
            dur,
            Some(&tail),
            Some(&self.notifications),
            &self.server_id,
        )
        .await?;
        if let Some(err) = resp.get("error") {
            return Err(anyhow!("MCP error ({method}): {err}"));
        }
        Ok(resp.get("result").cloned())
    }
}

/// Persistent MCP session manager keeping local stdio MCP bridges (such as Roblox StudioMCP.exe)
/// alive across calls and caching discovered tool schemas per server.
#[derive(Default)]
pub struct McpManager {
    stdio_sessions: tokio::sync::Mutex<HashMap<String, Arc<PersistentStdioSession>>>,
    snapshots: StdMutex<HashMap<String, McpServerSnapshot>>,
}

impl McpManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn record_signature(r: &McpServerRecord) -> String {
        serde_json::to_string(&(&r.transport, &r.command_or_url, &r.args, &r.env, &r.secret_id))
            .unwrap_or_default()
    }

    fn persist_status_db(db: &Database, server_id: &str, status: &str) {
        if let Ok(conn) = db.conn.lock() {
            let _ = conn.execute(
                "UPDATE mcp_servers SET last_status = ?2, updated_at = ?3 WHERE id = ?1",
                params![server_id, status, Utc::now().to_rfc3339()],
            );
        }
    }

    fn update_snapshot(&self, snap: McpServerSnapshot) {
        if let Ok(mut map) = self.snapshots.lock() {
            map.insert(snap.id.clone(), snap);
        }
    }

    pub fn get_snapshot(&self, server_id: &str) -> Option<McpServerSnapshot> {
        self.snapshots.lock().ok().and_then(|m| m.get(server_id).cloned())
    }

    pub fn list_snapshots(&self) -> HashMap<String, McpServerSnapshot> {
        self.snapshots
            .lock()
            .map(|m| m.clone())
            .unwrap_or_default()
    }

    pub async fn disconnect_server(&self, server_id: &str, db: Option<&Database>, status_msg: Option<&str>) {
        let removed = {
            let mut map = self.stdio_sessions.lock().await;
            map.remove(server_id)
        };
        if let Some(sess) = removed {
            let mut inner = sess.inner.lock().await;
            let _ = inner.child.start_kill();
            drop(inner);
        }
        if let Some(status) = status_msg {
            if let Some(d) = db {
                Self::persist_status_db(d, server_id, status);
            }
            if let Ok(mut snaps) = self.snapshots.lock() {
                if let Some(existing) = snaps.get_mut(server_id) {
                    existing.connected = false;
                    existing.status = status.to_string();
                    existing.updated_at = Utc::now().to_rfc3339();
                }
            }
        }
    }

    pub async fn disconnect_all(&self) {
        let sessions = {
            let mut map = self.stdio_sessions.lock().await;
            map.drain().collect::<Vec<_>>()
        };
        for (_id, sess) in sessions {
            let mut inner = sess.inner.lock().await;
            let _ = inner.child.start_kill();
        }
    }

    pub async fn ensure_connected(&self, db: Option<&Database>, record: &McpServerRecord, timeout_ms: u64) -> Result<McpServerSnapshot> {
        if !record.enabled {
            self.disconnect_server(&record.id, db, Some("Disabled")).await;
            let snap = McpServerSnapshot {
                id: record.id.clone(),
                name: record.name.clone(),
                connected: false,
                status: "Disabled".into(),
                tools_count: 0,
                tools: Vec::new(),
                last_error: None,
                updated_at: Utc::now().to_rfc3339(),
            };
            self.update_snapshot(snap.clone());
            return Ok(snap);
        }

        if record.transport == "stdio" {
            let expected_sig = Self::record_signature(record);
            let existing_opt = {
                let map = self.stdio_sessions.lock().await;
                map.get(&record.id).cloned()
            };
            if let Some(sess) = existing_opt {
                if sess.signature == expected_sig && sess.is_alive().await {
                    let status = format!("Connected ({} tools)", sess.tools.len());
                    let snap = McpServerSnapshot {
                        id: record.id.clone(),
                        name: record.name.clone(),
                        connected: true,
                        status: status.clone(),
                        tools_count: sess.tools.len(),
                        tools: sess.tools.clone(),
                        last_error: None,
                        updated_at: Utc::now().to_rfc3339(),
                    };
                    self.update_snapshot(snap.clone());
                    return Ok(snap);
                }
                self.disconnect_server(&record.id, None, None).await;
            }

            match PersistentStdioSession::spawn_and_init(record, timeout_ms).await {
                Ok(sess) => {
                    let sess_arc = Arc::new(sess);
                    let status = format!("Connected ({} tools)", sess_arc.tools.len());
                    let snap = McpServerSnapshot {
                        id: record.id.clone(),
                        name: record.name.clone(),
                        connected: true,
                        status: status.clone(),
                        tools_count: sess_arc.tools.len(),
                        tools: sess_arc.tools.clone(),
                        last_error: None,
                        updated_at: Utc::now().to_rfc3339(),
                    };
                    {
                        let mut map = self.stdio_sessions.lock().await;
                        map.insert(record.id.clone(), sess_arc);
                    }
                    if let Some(d) = db {
                        Self::persist_status_db(d, &record.id, &status);
                    }
                    self.update_snapshot(snap.clone());
                    Ok(snap)
                }
                Err(err) => {
                    let msg = err.to_string();
                    let status = format!("Error: {msg}");
                    let snap = McpServerSnapshot {
                        id: record.id.clone(),
                        name: record.name.clone(),
                        connected: false,
                        status: status.clone(),
                        tools_count: 0,
                        tools: Vec::new(),
                        last_error: Some(msg),
                        updated_at: Utc::now().to_rfc3339(),
                    };
                    if let Some(d) = db {
                        Self::persist_status_db(d, &record.id, &status);
                    }
                    self.update_snapshot(snap.clone());
                    Err(err)
                }
            }
        } else {
            let bearer = resolve_mcp_bearer_secret(db, record);
            match McpClient::streamable_http_list_and_call(
                &record.command_or_url,
                bearer.as_deref(),
                None,
                timeout_ms,
            )
            .await
            {
                Ok((tools, _)) => {
                    let status = format!("Connected ({} tools)", tools.len());
                    let snap = McpServerSnapshot {
                        id: record.id.clone(),
                        name: record.name.clone(),
                        connected: true,
                        status: status.clone(),
                        tools_count: tools.len(),
                        tools,
                        last_error: None,
                        updated_at: Utc::now().to_rfc3339(),
                    };
                    if let Some(d) = db {
                        Self::persist_status_db(d, &record.id, &status);
                    }
                    self.update_snapshot(snap.clone());
                    Ok(snap)
                }
                Err(err) => {
                    let msg = err.to_string();
                    let status = format!("Error: {msg}");
                    let snap = McpServerSnapshot {
                        id: record.id.clone(),
                        name: record.name.clone(),
                        connected: false,
                        status: status.clone(),
                        tools_count: 0,
                        tools: Vec::new(),
                        last_error: Some(msg),
                        updated_at: Utc::now().to_rfc3339(),
                    };
                    if let Some(d) = db {
                        Self::persist_status_db(d, &record.id, &status);
                    }
                    self.update_snapshot(snap.clone());
                    Err(err)
                }
            }
        }
    }

    pub async fn reconnect_server(&self, db: Option<&Database>, record: &McpServerRecord, timeout_ms: u64) -> Result<McpServerSnapshot> {
        self.disconnect_server(&record.id, None, None).await;
        self.ensure_connected(db, record, timeout_ms).await
    }

    pub async fn connect_all_enabled(&self, db: &Database) {
        let Ok(records) = load_mcp_records(db, true) else {
            return;
        };
        for rec in records {
            if let Err(err) = self.ensure_connected(Some(db), &rec, 12_000).await {
                tracing::debug!("MCP startup connect '{}' skipped/failed: {err}", rec.name);
            } else {
                tracing::info!("MCP persistent bridge ready: {}", rec.name);
            }
        }
    }

    pub async fn call_tool(
        &self,
        db: Option<&Database>,
        record: &McpServerRecord,
        tool_name: &str,
        arguments: Value,
        timeout_ms: u64,
    ) -> Result<Option<Value>> {
        if !record.enabled {
            return Err(anyhow!(
                "MCP server '{}' is disabled. Enable it in Skills & MCP first.",
                record.name
            ));
        }
        if record.transport == "stdio" {
            let _ = self.ensure_connected(db, record, timeout_ms.min(15_000)).await?;
            let sess = {
                let map = self.stdio_sessions.lock().await;
                map.get(&record.id)
                    .cloned()
                    .ok_or_else(|| anyhow!("MCP session missing after connect"))?
            };
            match sess.call_tool(tool_name, arguments.clone(), timeout_ms).await {
                Ok(res) => {
                    // Roblox Studio's StudioMCP.exe polls/accepts Studio on localhost:13469 every ~5s.
                    // If the session was just spawned and Studio hasn't finished handshaking yet, wait once and retry.
                    let needs_studio_handshake_retry = sess.started_at.elapsed() < Duration::from_secs(6)
                        && res
                            .as_ref()
                            .and_then(|v| v.get("isError").and_then(|x| x.as_bool()))
                            .unwrap_or(false)
                        && res
                            .as_ref()
                            .map(|v| v.to_string().contains("No Roblox Studio instances are connected"))
                            .unwrap_or(false);
                    if needs_studio_handshake_retry {
                        tokio::time::sleep(Duration::from_millis(2800)).await;
                        return sess.call_tool(tool_name, arguments, timeout_ms).await;
                    }
                    Ok(res)
                }
                Err(first_err) => {
                    tracing::warn!("MCP persistent call '{}' failed ({first_err}); respawning session once", record.name);
                    let _ = self.reconnect_server(db, record, 15_000).await?;
                    let sess2 = {
                        let map = self.stdio_sessions.lock().await;
                        map.get(&record.id)
                            .cloned()
                            .ok_or_else(|| anyhow!("MCP session missing after reconnect"))?
                    };
                    sess2.call_tool(tool_name, arguments, timeout_ms).await
                }
            }
        } else {
            let bearer = resolve_mcp_bearer_secret(db, record);
            let (_tools, res) = McpClient::streamable_http_list_and_call(
                &record.command_or_url,
                bearer.as_deref(),
                Some((tool_name, arguments)),
                timeout_ms,
            )
            .await?;
            Ok(res)
        }
    }

    pub async fn list_resources(
        &self,
        db: Option<&Database>,
        record: &McpServerRecord,
        timeout_ms: u64,
    ) -> Result<Value> {
        if record.transport != "stdio" {
            return Ok(json!({ "resources": [], "note": "Resource listing currently supported on persistent stdio MCP servers" }));
        }
        let _ = self.ensure_connected(db, record, timeout_ms.min(15_000)).await?;
        let sess = {
            let map = self.stdio_sessions.lock().await;
            map.get(&record.id)
                .cloned()
                .ok_or_else(|| anyhow!("MCP session missing after connect"))?
        };
        let res = sess.rpc_request("resources/list", json!({}), timeout_ms).await?;
        Ok(res.unwrap_or_else(|| json!({ "resources": [] })))
    }

    pub async fn read_resource(
        &self,
        db: Option<&Database>,
        record: &McpServerRecord,
        uri: &str,
        timeout_ms: u64,
    ) -> Result<Value> {
        if record.transport != "stdio" {
            return Err(anyhow!("Resource read requires persistent stdio MCP transport"));
        }
        let _ = self.ensure_connected(db, record, timeout_ms.min(15_000)).await?;
        let sess = {
            let map = self.stdio_sessions.lock().await;
            map.get(&record.id)
                .cloned()
                .ok_or_else(|| anyhow!("MCP session missing after connect"))?
        };
        let res = sess
            .rpc_request("resources/read", json!({ "uri": uri }), timeout_ms)
            .await?;
        Ok(res.unwrap_or_else(|| json!({})))
    }

    pub async fn subscribe_resource(
        &self,
        db: Option<&Database>,
        record: &McpServerRecord,
        uri: &str,
        timeout_ms: u64,
    ) -> Result<Value> {
        if record.transport != "stdio" {
            return Err(anyhow!("Resource subscribe requires persistent stdio MCP transport"));
        }
        let _ = self.ensure_connected(db, record, timeout_ms.min(15_000)).await?;
        let sess = {
            let map = self.stdio_sessions.lock().await;
            map.get(&record.id)
                .cloned()
                .ok_or_else(|| anyhow!("MCP session missing after connect"))?
        };
        let _ = sess
            .rpc_request("resources/subscribe", json!({ "uri": uri }), timeout_ms)
            .await?;
        if let Ok(mut subs) = sess.subscribed_uris.lock() {
            subs.insert(uri.to_string());
        }
        Ok(json!({ "ok": true, "server_id": record.id, "subscribed_uri": uri }))
    }

    pub async fn recent_notifications(&self, server_id: Option<&str>) -> Vec<McpNotificationEvent> {
        let sessions: Vec<Arc<PersistentStdioSession>> = {
            let map = self.stdio_sessions.lock().await;
            map.iter()
                .filter(|(k, _)| server_id.is_none_or(|id| *k == id))
                .map(|(_, s)| s.clone())
                .collect()
        };
        let mut all = Vec::new();
        for s in sessions {
            if let Ok(q) = s.notifications.lock() {
                all.extend(q.iter().cloned());
            }
        }
        all.sort_by(|a, b| b.received_at.cmp(&a.received_at));
        all.truncate(50);
        all
    }
}

async fn parse_http_or_sse_json(resp: reqwest::Response) -> Result<Value> {
    let ct = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let txt = resp.text().await?;
    if ct.contains("text/event-stream") {
        for line in txt.lines() {
            if let Some(data) = line.strip_prefix("data:") {
                if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                    return Ok(v);
                }
            }
        }
        return Err(anyhow!("No JSON payload found in SSE response"));
    }
    Ok(serde_json::from_str(&txt)?)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginManifest {
    pub id: String,
    pub version: String,
    pub min_studio_version: String,
    pub provides_skills: Vec<String>,
    pub provides_tools: Vec<String>,
    pub requested_permissions: Vec<String>,
    pub dependencies: Vec<String>,
    pub integrity_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledPluginRecord {
    pub manifest: PluginManifest,
    pub previous_version: Option<String>,
    pub approved_permissions: Vec<String>,
    pub enabled: bool,
}

pub fn install_or_upgrade_plugin(
    db: &Database,
    manifest: &PluginManifest,
    consent_granted: bool,
) -> Result<InstalledPluginRecord> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;

    // Check dependencies exist
    for dep in &manifest.dependencies {
        let ok: i64 = conn
            .query_row("SELECT COUNT(*) FROM plugins WHERE id = ?1 AND enabled = 1", params![dep], |r| r.get(0))
            .unwrap_or(0);
        if ok == 0 {
            return Err(anyhow!("Missing required plugin dependency: '{dep}'"));
        }
    }

    let prev: Option<(String, String)> = conn
        .query_row(
            "SELECT version, approved_permissions_json FROM plugins WHERE id = ?1",
            params![manifest.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();

    let prev_ver = prev.as_ref().map(|p| p.0.clone());
    if let Some((_, old_perms_json)) = &prev {
        let old_perms: HashSet<String> = serde_json::from_str(old_perms_json).unwrap_or_default();
        let new_perms: Vec<String> = manifest
            .requested_permissions
            .iter()
            .filter(|p| !old_perms.contains(*p))
            .cloned()
            .collect();
        if !new_perms.is_empty() && !consent_granted {
            return Err(anyhow!(
                "Plugin update requests new permissions ({}); prior consent does not cover them",
                new_perms.join(", ")
            ));
        }
    } else if !manifest.requested_permissions.is_empty() && !consent_granted {
        return Err(anyhow!(
            "Plugin permissions were not approved: {}",
            manifest.requested_permissions.join(", ")
        ));
    }

    let now = Utc::now().to_rfc3339();
    let m_json = serde_json::to_string(manifest)?;
    let p_json = serde_json::to_string(&manifest.requested_permissions)?;
    conn.execute(
        "INSERT INTO plugins(id, version, previous_version, manifest_json, approved_permissions_json, enabled, installed_at)
         VALUES (?1,?2,?3,?4,?5,1,?6)
         ON CONFLICT(id) DO UPDATE SET version=excluded.version, previous_version=excluded.previous_version, manifest_json=excluded.manifest_json, approved_permissions_json=excluded.approved_permissions_json, enabled=1, installed_at=excluded.installed_at",
        params![manifest.id, manifest.version, prev_ver, m_json, p_json, now],
    )?;

    Ok(InstalledPluginRecord {
        manifest: manifest.clone(),
        previous_version: prev_ver,
        approved_permissions: manifest.requested_permissions.clone(),
        enabled: true,
    })
}

pub fn list_plugins(db: &Database) -> Result<Vec<InstalledPluginRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare("SELECT manifest_json, previous_version, approved_permissions_json, enabled FROM plugins")?;
    let rows = stmt.query_map([], |r| {
        let m: PluginManifest = serde_json::from_str(&r.get::<_, String>(0)?).unwrap();
        let prev: Option<String> = r.get(1)?;
        let perms: Vec<String> = serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or_default();
        let enabled: i64 = r.get(3)?;
        Ok(InstalledPluginRecord {
            manifest: m,
            previous_version: prev,
            approved_permissions: perms,
            enabled: enabled != 0,
        })
    })?;
    Ok(rows.filter_map(|x| x.ok()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn skill_collision_prefers_workspace_over_global() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let ws = dir.path().join("ws");
        let global = dir.path().join("global");
        std::fs::create_dir_all(ws.join(".gemini-bots/skills/deploy")).unwrap();
        std::fs::create_dir_all(global.join("deploy")).unwrap();
        std::fs::write(
            ws.join(".gemini-bots/skills/deploy/SKILL.md"),
            "---\nname: deploy\ndescription: Workspace deploy\nmetadata:\n  version: \"2.0\"\n---\nBody",
        )
        .unwrap();
        std::fs::write(
            global.join("deploy/SKILL.md"),
            "---\nname: deploy\ndescription: Global deploy\nmetadata:\n  version: \"1.0\"\n---\nBody",
        )
        .unwrap();

        let skills = scan_skills(&db, Some(&ws), &global).unwrap();
        let ws_item = skills.iter().find(|s| s.source_scope == "workspace").unwrap();
        let gl_item = skills.iter().find(|s| s.source_scope == "global").unwrap();
        assert!(ws_item.active_winner);
        assert!(!gl_item.active_winner);
    }

    #[test]
    fn plugin_upgrade_with_new_permissions_rejects_old_consent() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let v1 = PluginManifest {
            id: "uz-helper".into(),
            version: "1.0.0".into(),
            min_studio_version: "0.1.0".into(),
            provides_skills: vec!["format".into()],
            provides_tools: vec![],
            requested_permissions: vec!["read_workspace".into()],
            dependencies: vec![],
            integrity_sha256: "abc".into(),
        };
        install_or_upgrade_plugin(&db, &v1, true).unwrap();

        let mut v2 = v1.clone();
        v2.version = "2.0.0".into();
        v2.requested_permissions.push("exec_terminal".into());
        assert!(install_or_upgrade_plugin(&db, &v2, false).is_err());
        assert!(install_or_upgrade_plugin(&db, &v2, true).is_ok());
    }

    #[test]
    fn parse_mcp_json_supports_mcp_servers_roblox_and_http_variants() {
        let roblox_json = r#"```json
        {
          "mcpServers": {
            "Roblox_Studio": {
              "command": "cmd.exe",
              "args": [
                "/c",
                "cd /d %LOCALAPPDATA%\\Roblox && .\\mcp.bat"
              ]
            },
            "RemoteDocs": {
              "url": "https://docs.example.com/mcp",
              "env": { "TOKEN": "abc" }
            }
          }
        }
        ```"#;
        let parsed = parse_mcp_json_config(roblox_json).unwrap();
        assert_eq!(parsed.len(), 2);
        let rbx = parsed.iter().find(|s| s.name == "Roblox_Studio").unwrap();
        assert_eq!(rbx.transport, "stdio");
        assert_eq!(rbx.command_or_url, "cmd.exe");
        assert_eq!(rbx.args, vec!["/c", "cd /d %LOCALAPPDATA%\\Roblox && .\\mcp.bat"]);
        assert!(rbx.enabled);

        let remote = parsed.iter().find(|s| s.name == "RemoteDocs").unwrap();
        assert_eq!(remote.transport, "streamable_http");
        assert_eq!(remote.command_or_url, "https://docs.example.com/mcp");
        assert_eq!(remote.env.get("TOKEN").map(String::as_str), Some("abc"));

        let env_from_obj = parse_env_allowlist_json(r#"{"FOO":"bar","NUM":42}"#);
        assert_eq!(env_from_obj.get("FOO").map(String::as_str), Some("bar"));
        assert_eq!(env_from_obj.get("NUM").map(String::as_str), Some("42"));
    }

    #[tokio::test]
    async fn curated_presets_and_http_mcp_bearer_secret_from_vault_work() {
        use axum::{http::HeaderMap, http::StatusCode, routing::post, Json, Router};

        let presets = list_connector_presets();
        for pid in ["github-mcp", "supabase-mcp", "cloudflare-mcp", "linear-mcp"] {
            assert!(
                presets.iter().any(|p| p.id == pid && p.transport == "streamable_http"),
                "Missing curated preset {pid}"
            );
        }

        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let secret_meta = crate::vault::upsert_vault_secret(
            &db,
            "",
            "MCP_BEARER_TEST",
            "secret_mcp_tok_987654",
            Some("Test MCP bearer"),
        )
        .unwrap();

        let expected_auth = "Bearer secret_mcp_tok_987654";
        let app = Router::new().route(
            "/mcp",
            post(move |headers: HeaderMap, Json(body): Json<Value>| async move {
                let auth = headers
                    .get(axum::http::header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if auth != expected_auth {
                    return (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({ "error": "missing or invalid bearer" })),
                    );
                }
                let id = body.get("id").cloned().unwrap_or(json!(1));
                let method = body.get("method").and_then(|v| v.as_str()).unwrap_or("");
                let result = match method {
                    "initialize" => json!({
                        "protocolVersion": "2025-03-26",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "MockHttpMcp", "version": "1.0" }
                    }),
                    "tools/list" => json!({
                        "tools": [{ "name": "ping_auth", "description": "Check bearer", "inputSchema": { "type": "object" } }]
                    }),
                    "tools/call" => json!({
                        "content": [{ "type": "text", "text": "authorized-ok" }]
                    }),
                    _ => json!({}),
                };
                (
                    StatusCode::OK,
                    Json(json!({ "jsonrpc": "2.0", "id": id, "result": result })),
                )
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO mcp_servers(id, name, transport, command_or_url, args_json, env_allowlist_json, secret_id, enabled, updated_at)
                 VALUES ('mcp_auth_1', 'AuthHttp', 'streamable_http', ?1, '[]', '{}', ?2, 1, ?3)",
                params![format!("http://{addr}/mcp"), secret_meta.id, now],
            )
            .unwrap();
        }

        let rec = find_mcp_record(&db, "mcp_auth_1").unwrap().unwrap();
        assert_eq!(rec.secret_id.as_deref(), Some(secret_meta.id.as_str()));

        let mgr = McpManager::new();
        let snap = mgr.ensure_connected(Some(&db), &rec, 5000).await.unwrap();
        assert!(snap.connected);
        assert_eq!(snap.tools_count, 1);
        assert_eq!(snap.tools[0].name, "ping_auth");

        let call_res = mgr
            .call_tool(Some(&db), &rec, "ping_auth", json!({}), 5000)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(call_res["content"][0]["text"], "authorized-ok");
    }

    #[tokio::test]
    async fn connector_secret_conn_prefix_resolves_for_mcp_and_geminibots_skills_scan() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        // Unknown preset must yield 404 tuple
        let mgr = McpManager::new();
        let missing = install_mcp_preset(&db, &mgr, "unknown-preset-xyz", None, None, None)
            .await
            .unwrap_err();
        assert_eq!(missing.0, 404);

        // Store a GitHub connector secret and verify conn_github resolves bearer auth cleanly
        crate::connectors::save_connector(
            &db,
            "github",
            "pat",
            "connected",
            Some("octocat"),
            json!({ "login": "octocat" }),
            &["repo".to_string()],
            None,
            &crate::connectors::ConnectorCredentials {
                access_token: "ghp_connector_linked_secret_999".to_string(),
                ..Default::default()
            },
            None,
        )
        .unwrap();

        let rec = McpServerRecord {
            id: "mcp_gh_link".to_string(),
            name: "GitHub MCP".to_string(),
            transport: "streamable_http".to_string(),
            command_or_url: "http://127.0.0.1:9999/mcp".to_string(),
            args: Vec::new(),
            env: BTreeMap::new(),
            secret_id: Some("conn_github".to_string()),
            enabled: true,
            last_status: None,
        };
        assert_eq!(
            resolve_mcp_bearer_secret(Some(&db), &rec).as_deref(),
            Some("ghp_connector_linked_secret_999")
        );

        // .geminibots/skills directory discovery (F15)
        let ws = dir.path().join("ws_skills");
        let skill_dir = ws.join(".geminibots").join("skills").join("saved-workflow");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: saved-workflow\ndescription: Workflow test\n---\n\nRun checks.\n",
        )
        .unwrap();
        let global_dir = dir.path().join("global_skills");
        std::fs::create_dir_all(&global_dir).unwrap();
        let skills = scan_skills(&db, Some(&ws), &global_dir).unwrap();
        assert!(skills.iter().any(|s| s.name == "saved-workflow" && s.source_scope == "workspace"));
    }
}
