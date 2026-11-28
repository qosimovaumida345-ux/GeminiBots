use crate::db::Database;
use crate::security::scrub_child_env;
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, CONTENT_TYPE};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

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

/// Scans workspace and global skill directories using Agent Skills YAML frontmatter progressive disclosure (Level 1).
pub fn scan_skills(db: &Database, workspace_root: Option<&Path>, global_skills_dir: &Path) -> Result<Vec<SkillMetadata>> {
    let mut found: Vec<SkillMetadata> = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();

    let mut dirs_with_scope: Vec<(std::path::PathBuf, &'static str)> = Vec::new();
    if let Some(ws) = workspace_root {
        dirs_with_scope.push((ws.join(".gemini-bots").join("skills"), "workspace"));
        dirs_with_scope.push((ws.join(".agents").join("skills"), "workspace"));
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
        return Err(anyhow!("SKILL.md frontmatter topilmadi"));
    }
    let rest = &trimmed[3..];
    let end = rest.find("\n---").ok_or_else(|| anyhow!("Yopilmagan frontmatter"))?;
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolSpec {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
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
        let mut cmd = Command::new(command);
        cmd.args(args)
            .env_clear()
            .envs(&clean_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        let mut child = cmd.spawn().with_context(|| format!("MCP stdio server ishga tushmadi: {command}"))?;
        let mut stdin = child.stdin.take().ok_or_else(|| anyhow!("stdin yo'q"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("stdout yo'q"))?;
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
                "clientInfo": { "name": "GeminiBotsRuntime", "version": "0.1.0" }
            }
        });
        stdin.write_all(format!("{init_msg}\n").as_bytes()).await?;
        let _init_resp = tokio::time::timeout(dur, reader.next_line())
            .await?
            .map_err(|e| anyhow!("MCP read xato: {e}"))?;

        // notifications/initialized
        let notif = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        stdin.write_all(format!("{notif}\n").as_bytes()).await?;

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
            let line = tokio::time::timeout(dur, reader.next_line())
                .await?
                .map_err(|e| anyhow!("MCP tools/list xato: {e}"))?
                .ok_or_else(|| anyhow!("MCP server EOF"))?;
            let resp: Value = serde_json::from_str(&line)?;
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
            let line = tokio::time::timeout(dur, reader.next_line())
                .await?
                .map_err(|e| anyhow!("MCP tools/call xato: {e}"))?
                .ok_or_else(|| anyhow!("MCP call EOF"))?;
            let resp: Value = serde_json::from_str(&line)?;
            if let Some(err) = resp.get("error") {
                let _ = child.kill().await;
                return Err(anyhow!("MCP xato: {err}"));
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
                "clientInfo": { "name": "GeminiBotsRuntime", "version": "0.1.0" }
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
            return Err(anyhow!("MCP HTTP initialize xato: {}", init_resp.status()));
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
                return Err(anyhow!("MCP HTTP tool xatosi: {err}"));
            }
            call_res = v.get("result").cloned();
        }

        Ok((all_tools, call_res))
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
        return Err(anyhow!("SSE javobida JSON topilmadi"));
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
            return Err(anyhow!("Yetishmayotgan plagin bog'liqligi (dependency): '{dep}'"));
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
                "Plagin yangilanishi yangi ruxsat so'ramoqda ({}); avvalgi rozilik uni qamrab olmaydi, qayta tasdiq zarur",
                new_perms.join(", ")
            ));
        }
    } else if !manifest.requested_permissions.is_empty() && !consent_granted {
        return Err(anyhow!(
            "Plagin ruxsatlari tasdiqlanmadi: {}",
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
}
