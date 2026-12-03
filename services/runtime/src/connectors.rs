use crate::db::Database;
use crate::security::{dunce_canonicalize, redact_sensitive_text, resolve_within_workspace, scrub_child_env, DpapiSecretStore};
use crate::tools::check_secret_write_payload;
use crate::vault::{get_vault_secret_by_key, scan_workspace_for_leaks, upsert_vault_secret};
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectorRecord {
    pub id: String,
    pub provider: String,
    pub display_name: String,
    pub auth_mode: String,
    pub status: String,
    pub account_label: Option<String>,
    pub account_meta: Value,
    pub scopes: Vec<String>,
    pub api_base_url: Option<String>,
    pub masked_preview: String,
    pub last_checked_at: Option<String>,
    pub last_error: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectorBindingRecord {
    pub workspace_root: String,
    pub connector_id: String,
    pub target_id: String,
    pub target_name: String,
    pub config: Value,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ConnectorCredentials {
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectorProviderDescriptor {
    pub provider: String,
    pub display_name: String,
    pub default_api_base: String,
    pub auth_modes: Vec<String>,
}

pub trait ConnectorService {
    fn provider(&self) -> &'static str;
    fn display_name(&self) -> &'static str;
    fn default_api_base(&self) -> &'static str;
}

pub fn normalize_provider_id(raw: &str) -> Result<String> {
    let clean = raw.trim().to_ascii_lowercase();
    match clean.as_str() {
        "github" | "render" | "vercel" | "supabase" | "neon" | "cloudflare" | "linear" | "slack"
        | "discord" => Ok(clean),
        _ => Err(anyhow!("Unsupported connector provider: '{raw}'")),
    }
}

pub fn connector_id_for_provider(provider: &str) -> Result<String> {
    let norm = normalize_provider_id(provider)?;
    Ok(format!("conn_{norm}"))
}

pub fn provider_display_name(provider: &str) -> &'static str {
    match provider {
        "github" => "GitHub",
        "render" => "Render",
        "vercel" => "Vercel",
        "supabase" => "Supabase",
        "neon" => "Neon",
        "cloudflare" => "Cloudflare",
        "linear" => "Linear",
        "slack" => "Slack",
        "discord" => "Discord",
        _ => "Service Connector",
    }
}

pub fn default_api_base_for_provider(provider: &str) -> Result<&'static str> {
    match provider.trim().to_ascii_lowercase().as_str() {
        "github" => Ok("https://api.github.com"),
        "render" => Ok("https://api.render.com/v1"),
        "vercel" => Ok("https://api.vercel.com"),
        "supabase" => Ok("https://api.supabase.com/v1"),
        "neon" => Ok("https://console.neon.tech/api/v2"),
        "cloudflare" => Ok("https://api.cloudflare.com/client/v4"),
        "linear" => Ok("https://api.linear.app/graphql"),
        "slack" => Ok("https://slack.com/api"),
        "discord" => Ok("https://discord.com/api/v10"),
        other => Err(anyhow!("Unsupported connector provider: '{other}'")),
    }
}

fn official_hosts_for_provider(provider: &str) -> &'static [&'static str] {
    match provider {
        "github" => &["api.github.com", "github.com"],
        "render" => &["api.render.com"],
        "vercel" => &["api.vercel.com", "vercel.com"],
        "supabase" => &["api.supabase.com"],
        "neon" => &["console.neon.tech"],
        "cloudflare" => &["api.cloudflare.com"],
        "linear" => &["api.linear.app"],
        "slack" => &["slack.com", "hooks.slack.com"],
        "discord" => &["discord.com", "discordapp.com"],
        _ => &[],
    }
}

fn is_forbidden_ip_for_connector(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_loopback() {
                return false;
            }
            v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000)
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_ip_for_connector(IpAddr::V4(mapped));
            }
            if v6.is_loopback() {
                return false;
            }
            v6.is_unspecified()
                || v6.is_multicast()
                || ((v6.segments()[0] & 0xffc0) == 0xfe80)
                || ((v6.segments()[0] & 0xfe00) == 0xfc00)
        }
    }
}

fn is_loopback_host(host: &str) -> bool {
    host == "127.0.0.1" || host == "localhost" || host == "::1"
}

pub fn validate_connector_api_base(provider: &str, override_url: Option<&str>) -> Result<String> {
    let norm = normalize_provider_id(provider)?;
    let default_base = default_api_base_for_provider(&norm)?;
    let Some(raw) = override_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(default_base.to_string());
    };
    let parsed = url::Url::parse(raw).context("Invalid connector API base URL")?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(anyhow!("Security guard: credentials in connector URL are forbidden"));
    }
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow!("Connector URL must use https:// or localhost http://"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("Connector URL is missing a host"))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();

    if host == "169.254.169.254"
        || host == "metadata.google.internal"
        || host == "metadata.goog"
        || host.starts_with("169.254.")
        || host.ends_with(".internal")
    {
        return Err(anyhow!("Security guard: blocked cloud metadata or internal host ({host})"));
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_forbidden_ip_for_connector(ip) {
            return Err(anyhow!("Security guard: blocked private/non-loopback IP ({ip})"));
        }
    }

    let is_local = is_loopback_host(&host);
    if !is_local {
        if parsed.scheme() != "https" {
            return Err(anyhow!(
                "Security guard: remote connector endpoint must use HTTPS ({raw})"
            ));
        }
        let allowed = official_hosts_for_provider(&norm);
        if !allowed.iter().any(|h| *h == host) {
            return Err(anyhow!(
                "Security guard: host '{host}' is not an official {norm} endpoint (expected {:?} or loopback override)",
                allowed
            ));
        }
    }
    Ok(raw.trim_end_matches('/').to_string())
}

pub fn validate_webhook_url(provider: &str, raw_url: &str) -> Result<String> {
    let norm = normalize_provider_id(provider)?;
    let trimmed = raw_url.trim();
    let parsed = url::Url::parse(trimmed).context("Invalid webhook URL")?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(anyhow!("Security guard: credentials in webhook URL are forbidden"));
    }
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow!("Webhook URL must use http:// (localhost) or https://"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("Missing host in webhook URL"))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_forbidden_ip_for_connector(ip) {
            return Err(anyhow!("Security guard: blocked non-loopback private IP ({ip})"));
        }
    }
    if !is_loopback_host(&host) {
        if parsed.scheme() != "https" {
            return Err(anyhow!("Security guard: remote webhook URL must use HTTPS"));
        }
        let ok_host = match norm.as_str() {
            "slack" => host == "hooks.slack.com" || host == "slack.com",
            "discord" => host == "discord.com" || host == "discordapp.com",
            _ => false,
        };
        if !ok_host {
            return Err(anyhow!(
                "Security guard: unexpected webhook host '{host}' for {norm}"
            ));
        }
    }
    Ok(trimmed.to_string())
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .user_agent("GeminiBotsStudio/1.0")
        .build()?)
}

pub fn save_connector(
    db: &Database,
    provider: &str,
    auth_mode: &str,
    status: &str,
    account_label: Option<&str>,
    account_meta: Value,
    scopes: &[String],
    api_base_url: Option<&str>,
    creds: &ConnectorCredentials,
    last_error: Option<&str>,
) -> Result<ConnectorRecord> {
    let norm = normalize_provider_id(provider)?;
    let id = connector_id_for_provider(&norm)?;
    let display = provider_display_name(&norm).to_string();
    let validated_base = match api_base_url {
        Some(raw) if !raw.trim().is_empty() => Some(validate_connector_api_base(&norm, Some(raw))?),
        _ => None,
    };

    let primary_secret = if !creds.access_token.trim().is_empty() {
        creds.access_token.trim()
    } else if let Some(ref wh) = creds.webhook_url {
        wh.trim()
    } else {
        ""
    };
    let masked = if primary_secret.is_empty() {
        "****".to_string()
    } else {
        DpapiSecretStore::mask_secret(primary_secret)
    };
    let creds_json = serde_json::to_string(creds)?;
    let encrypted = DpapiSecretStore::protect(&creds_json)?;
    let meta_json = serde_json::to_string(&account_meta)?;
    let scopes_json = serde_json::to_string(scopes)?;
    let now = Utc::now().to_rfc3339();

    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO service_connectors(
            id, provider, display_name, auth_mode, status, account_label, account_meta_json,
            scopes_json, api_base_url, encrypted_credentials, masked_preview, last_checked_at,
            last_error, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?12)
         ON CONFLICT(id) DO UPDATE SET
            display_name = excluded.display_name,
            auth_mode = excluded.auth_mode,
            status = excluded.status,
            account_label = excluded.account_label,
            account_meta_json = excluded.account_meta_json,
            scopes_json = excluded.scopes_json,
            api_base_url = COALESCE(excluded.api_base_url, service_connectors.api_base_url),
            encrypted_credentials = excluded.encrypted_credentials,
            masked_preview = excluded.masked_preview,
            last_checked_at = excluded.last_checked_at,
            last_error = excluded.last_error,
            updated_at = excluded.updated_at",
        params![
            id,
            norm,
            display,
            auth_mode,
            status,
            account_label,
            meta_json,
            scopes_json,
            validated_base,
            encrypted,
            masked,
            now,
            last_error
        ],
    )?;

    Ok(ConnectorRecord {
        id,
        provider: norm,
        display_name: display,
        auth_mode: auth_mode.to_string(),
        status: status.to_string(),
        account_label: account_label.map(String::from),
        account_meta,
        scopes: scopes.to_vec(),
        api_base_url: validated_base,
        masked_preview: masked,
        last_checked_at: Some(now.clone()),
        last_error: last_error.map(String::from),
        updated_at: now,
    })
}

fn row_to_connector_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<ConnectorRecord> {
    let meta_raw: String = r.get(6)?;
    let scopes_raw: String = r.get(7)?;
    Ok(ConnectorRecord {
        id: r.get(0)?,
        provider: r.get(1)?,
        display_name: r.get(2)?,
        auth_mode: r.get(3)?,
        status: r.get(4)?,
        account_label: r.get(5)?,
        account_meta: serde_json::from_str(&meta_raw).unwrap_or_else(|_| json!({})),
        scopes: serde_json::from_str(&scopes_raw).unwrap_or_default(),
        api_base_url: r.get(8)?,
        masked_preview: r.get(9)?,
        last_checked_at: r.get(10)?,
        last_error: r.get(11)?,
        updated_at: r.get(12)?,
    })
}

pub fn list_connectors(db: &Database) -> Result<Vec<ConnectorRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT id, provider, display_name, auth_mode, status, account_label, account_meta_json,
                scopes_json, api_base_url, masked_preview, last_checked_at, last_error, updated_at
         FROM service_connectors
         ORDER BY provider ASC",
    )?;
    let rows = stmt.query_map([], row_to_connector_record)?;
    Ok(rows.filter_map(Result::ok).collect())
}

pub fn get_connector(db: &Database, provider_or_id: &str) -> Result<Option<ConnectorRecord>> {
    let key = provider_or_id.trim();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let res = conn.query_row(
        "SELECT id, provider, display_name, auth_mode, status, account_label, account_meta_json,
                scopes_json, api_base_url, masked_preview, last_checked_at, last_error, updated_at
         FROM service_connectors
         WHERE id = ?1 OR LOWER(provider) = LOWER(?1)
         LIMIT 1",
        params![key],
        row_to_connector_record,
    );
    match res {
        Ok(rec) => Ok(Some(rec)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn disconnect_connector(db: &Database, provider_or_id: &str) -> Result<bool> {
    let existing = get_connector(db, provider_or_id)?;
    let Some(rec) = existing else {
        return Ok(false);
    };
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "DELETE FROM connector_workspace_bindings WHERE connector_id = ?1",
        params![rec.id],
    )?;
    let deleted = conn.execute(
        "DELETE FROM service_connectors WHERE id = ?1",
        params![rec.id],
    )?;
    Ok(deleted > 0)
}

pub fn load_connector_credentials(
    db: &Database,
    provider_or_id: &str,
) -> Option<ConnectorCredentials> {
    let key = provider_or_id.trim();
    let conn = db.conn.lock().ok()?;
    let enc: String = conn
        .query_row(
            "SELECT encrypted_credentials FROM service_connectors
             WHERE id = ?1 OR LOWER(provider) = LOWER(?1)
             LIMIT 1",
            params![key],
            |r| r.get(0),
        )
        .ok()?;
    let plain = DpapiSecretStore::unprotect(&enc).ok()?;
    serde_json::from_str::<ConnectorCredentials>(&plain).ok()
}

pub fn load_connector_secret(db: &Database, provider: &str) -> Option<String> {
    let creds = load_connector_credentials(db, provider)?;
    let tok = creds.access_token.trim();
    if !tok.is_empty() {
        return Some(tok.to_string());
    }
    creds
        .webhook_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

pub fn collect_all_connector_secrets(db: &Database) -> Vec<String> {
    let mut secrets = Vec::new();
    let Ok(conn) = db.conn.lock() else {
        return secrets;
    };
    let Ok(mut stmt) = conn.prepare("SELECT encrypted_credentials FROM service_connectors") else {
        return secrets;
    };
    if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
        for enc in rows.flatten() {
            if let Ok(plain) = DpapiSecretStore::unprotect(&enc) {
                if let Ok(creds) = serde_json::from_str::<ConnectorCredentials>(&plain) {
                    if !creds.access_token.trim().is_empty() {
                        secrets.push(creds.access_token);
                    }
                    if let Some(rt) = creds.refresh_token.filter(|s| !s.trim().is_empty()) {
                        secrets.push(rt);
                    }
                    if let Some(wh) = creds.webhook_url.filter(|s| !s.trim().is_empty()) {
                        secrets.push(wh);
                    }
                } else if !plain.trim().is_empty() {
                    secrets.push(plain);
                }
            }
        }
    }
    secrets
}

fn update_connector_check_status(
    db: &Database,
    connector_id: &str,
    status: &str,
    account_label: Option<&str>,
    account_meta: Option<Value>,
    last_error: Option<&str>,
) -> Result<ConnectorRecord> {
    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let meta_str = account_meta.map(|v| v.to_string());
        conn.execute(
            "UPDATE service_connectors
             SET status = ?2,
                 account_label = COALESCE(?3, account_label),
                 account_meta_json = COALESCE(?4, account_meta_json),
                 last_checked_at = ?5,
                 last_error = ?6,
                 updated_at = ?5
             WHERE id = ?1",
            params![connector_id, status, account_label, meta_str, now, last_error],
        )?;
    }
    get_connector(db, connector_id)?
        .ok_or_else(|| anyhow!("Connector '{connector_id}' disappeared after update"))
}

pub fn upsert_workspace_binding(
    db: &Database,
    workspace_root: &str,
    connector_id: &str,
    target_id: &str,
    target_name: &str,
    config: Value,
) -> Result<ConnectorBindingRecord> {
    let ws = dunce_canonicalize(Path::new(workspace_root))
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| workspace_root.trim().to_string());
    let cid = if connector_id.starts_with("conn_") {
        connector_id.trim().to_string()
    } else {
        connector_id_for_provider(connector_id)?
    };
    let now = Utc::now().to_rfc3339();
    let cfg_json = serde_json::to_string(&config)?;
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO connector_workspace_bindings(workspace_root, connector_id, target_id, target_name, config_json, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6)
         ON CONFLICT(workspace_root, connector_id) DO UPDATE SET
            target_id = excluded.target_id,
            target_name = excluded.target_name,
            config_json = excluded.config_json,
            updated_at = excluded.updated_at",
        params![ws, cid, target_id.trim(), target_name.trim(), cfg_json, now],
    )?;
    Ok(ConnectorBindingRecord {
        workspace_root: ws,
        connector_id: cid,
        target_id: target_id.trim().to_string(),
        target_name: target_name.trim().to_string(),
        config,
        updated_at: now,
    })
}

pub fn list_workspace_bindings(
    db: &Database,
    workspace_root: &str,
) -> Result<Vec<ConnectorBindingRecord>> {
    let ws = dunce_canonicalize(Path::new(workspace_root))
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| workspace_root.trim().to_string());
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT workspace_root, connector_id, target_id, target_name, config_json, updated_at
         FROM connector_workspace_bindings
         WHERE LOWER(workspace_root) = LOWER(?1)
         ORDER BY connector_id ASC",
    )?;
    let rows = stmt.query_map(params![ws], |r| {
        let cfg_str: String = r.get(4)?;
        Ok(ConnectorBindingRecord {
            workspace_root: r.get(0)?,
            connector_id: r.get(1)?,
            target_id: r.get(2)?,
            target_name: r.get(3)?,
            config: serde_json::from_str(&cfg_str).unwrap_or_else(|_| json!({})),
            updated_at: r.get(5)?,
        })
    })?;
    Ok(rows.filter_map(Result::ok).collect())
}

pub fn delete_workspace_binding(
    db: &Database,
    workspace_root: &str,
    connector_id: &str,
) -> Result<bool> {
    let ws = dunce_canonicalize(Path::new(workspace_root))
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| workspace_root.trim().to_string());
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let deleted = conn.execute(
        "DELETE FROM connector_workspace_bindings WHERE LOWER(workspace_root) = LOWER(?1) AND connector_id = ?2",
        params![ws, connector_id],
    )?;
    Ok(deleted > 0)
}

pub fn detect_render_yaml(workspace_root: &Path) -> Option<Value> {
    for fname in ["render.yaml", "render.yml"] {
        let p = workspace_root.join(fname);
        if p.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&p) {
                if let Ok(yaml_val) = serde_yaml::from_str::<serde_yaml::Value>(&raw) {
                    if let Ok(json_val) = serde_json::to_value(yaml_val) {
                        let services = json_val
                            .get("services")
                            .and_then(|s| s.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .map(|svc| {
                                        json!({
                                            "name": svc.get("name"),
                                            "type": svc.get("type"),
                                            "env": svc.get("env").or_else(|| svc.get("runtime")),
                                            "branch": svc.get("branch"),
                                        })
                                    })
                                    .collect::<Vec<_>>()
                            })
                            .unwrap_or_default();
                        return Some(json!({
                            "file": fname,
                            "services": services,
                        }));
                    }
                }
            }
        }
    }
    None
}

pub fn detect_vercel_workspace(workspace_root: &Path) -> Option<Value> {
    let proj_json = workspace_root.join(".vercel").join("project.json");
    let vercel_json = workspace_root.join("vercel.json");
    let proj_val = if proj_json.is_file() {
        std::fs::read_to_string(&proj_json)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
    } else {
        None
    };
    let config_val = if vercel_json.is_file() {
        std::fs::read_to_string(&vercel_json)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
    } else {
        None
    };
    if proj_val.is_none() && config_val.is_none() {
        return None;
    }
    Some(json!({
        "project_id": proj_val.as_ref().and_then(|v| v.get("projectId")).cloned().unwrap_or(Value::Null),
        "org_id": proj_val.as_ref().and_then(|v| v.get("orgId")).cloned().unwrap_or(Value::Null),
        "project_name": proj_val.as_ref().and_then(|v| v.get("projectName")).cloned().unwrap_or(Value::Null),
        "has_vercel_json": config_val.is_some(),
    }))
}

pub fn auto_detect_workspace_bindings(workspace_root: &Path) -> Value {
    let github = crate::ci_diagnostics::detect_github_repo(workspace_root).ok();
    let render = detect_render_yaml(workspace_root);
    let vercel = detect_vercel_workspace(workspace_root);
    let has_wrangler = workspace_root.join("wrangler.toml").is_file()
        || workspace_root.join("wrangler.jsonc").is_file();
    let has_supabase = workspace_root.join("supabase").join("config.toml").is_file();
    json!({
        "github": github,
        "render": render,
        "vercel": vercel,
        "cloudflare": if has_wrangler { json!({ "detected": true }) } else { Value::Null },
        "supabase": if has_supabase { json!({ "detected": true }) } else { Value::Null },
    })
}

fn require_connector_base_and_token(
    db: &Database,
    provider: &str,
    api_base_override: Option<&str>,
) -> Result<(String, ConnectorCredentials)> {
    let norm = normalize_provider_id(provider)?;
    let rec = get_connector(db, &norm)?
        .ok_or_else(|| anyhow!("{norm} connector is not connected"))?;
    let creds = load_connector_credentials(db, &rec.id)
        .ok_or_else(|| anyhow!("Missing or undecryptable credentials for {norm}"))?;
    let base = validate_connector_api_base(
        &norm,
        api_base_override.or(rec.api_base_url.as_deref()),
    )?;
    Ok((base, creds))
}

// ============================================================================
// GitHub Connector (Device Flow, PAT, Repos, Local Commit, Gated Askpass Push, PR)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitHubDeviceFlowStart {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitHubDeviceFlowPoll {
    pub status: String, // "connected" | "authorization_pending" | "slow_down" | "error"
    pub error: Option<String>,
    pub connector: Option<ConnectorRecord>,
}

pub async fn github_device_flow_start(
    client_id: &str,
    scopes: &[String],
    oauth_base_override: Option<&str>,
) -> Result<GitHubDeviceFlowStart> {
    let cid = client_id.trim();
    if cid.is_empty() {
        return Err(anyhow!("GitHub OAuth client_id is required"));
    }
    let oauth_base = match oauth_base_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => validate_connector_api_base("github", Some(raw))?,
        None => "https://github.com".to_string(),
    };
    let scope_str = if scopes.is_empty() {
        "repo read:user workflow".to_string()
    } else {
        scopes.join(" ")
    };
    let client = build_http_client(15)?;
    let resp = client
        .post(format!("{oauth_base}/login/device/code"))
        .header(ACCEPT, "application/json")
        .json(&json!({ "client_id": cid, "scope": scope_str }))
        .send()
        .await
        .context("GitHub Device Flow start failed")?;
    let st = resp.status();
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!(
            "GitHub device code endpoint returned HTTP {}: {}",
            st.as_u16(),
            body
        ));
    }
    let device_code = body
        .get("device_code")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("Missing device_code in GitHub OAuth response"))?
        .to_string();
    let user_code = body
        .get("user_code")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("Missing user_code in GitHub OAuth response"))?
        .to_string();
    let verification_uri = body
        .get("verification_uri")
        .and_then(|v| v.as_str())
        .unwrap_or("https://github.com/login/device")
        .to_string();
    let expires_in = body.get("expires_in").and_then(|v| v.as_u64()).unwrap_or(900);
    let interval = body.get("interval").and_then(|v| v.as_u64()).unwrap_or(5);
    Ok(GitHubDeviceFlowStart {
        device_code,
        user_code,
        verification_uri,
        expires_in,
        interval,
    })
}

pub async fn github_device_flow_poll(
    db: &Database,
    client_id: &str,
    device_code: &str,
    oauth_base_override: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<GitHubDeviceFlowPoll> {
    let cid = client_id.trim();
    let dcode = device_code.trim();
    if cid.is_empty() || dcode.is_empty() {
        return Err(anyhow!("client_id and device_code are required"));
    }
    let oauth_base = match oauth_base_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => validate_connector_api_base("github", Some(raw))?,
        None => "https://github.com".to_string(),
    };
    let client = build_http_client(15)?;
    let resp = client
        .post(format!("{oauth_base}/login/oauth/access_token"))
        .header(ACCEPT, "application/json")
        .json(&json!({
            "client_id": cid,
            "device_code": dcode,
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
        }))
        .send()
        .await
        .context("GitHub Device Flow poll failed")?;
    let body: Value = resp.json().await.unwrap_or_else(|_| json!({}));

    if let Some(err_code) = body.get("error").and_then(|v| v.as_str()) {
        return match err_code {
            "authorization_pending" => Ok(GitHubDeviceFlowPoll {
                status: "authorization_pending".into(),
                error: None,
                connector: None,
            }),
            "slow_down" => Ok(GitHubDeviceFlowPoll {
                status: "slow_down".into(),
                error: None,
                connector: None,
            }),
            other => Ok(GitHubDeviceFlowPoll {
                status: "error".into(),
                error: Some(
                    body.get("error_description")
                        .and_then(|v| v.as_str())
                        .unwrap_or(other)
                        .to_string(),
                ),
                connector: None,
            }),
        };
    }

    let access_token = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("GitHub OAuth response missing access_token"))?;
    let scopes: Vec<String> = body
        .get("scope")
        .and_then(|v| v.as_str())
        .map(|s| {
            s.split([' ', ','])
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();

    let rec = connect_github_with_mode(
        db,
        access_token,
        "oauth_device",
        &scopes,
        api_base_override,
    )
    .await?;
    Ok(GitHubDeviceFlowPoll {
        status: "connected".into(),
        error: None,
        connector: Some(rec),
    })
}

async fn connect_github_with_mode(
    db: &Database,
    token: &str,
    auth_mode: &str,
    explicit_scopes: &[String],
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let tok = token.trim();
    if tok.is_empty() {
        return Err(anyhow!("GitHub token cannot be empty"));
    }
    let base = validate_connector_api_base("github", api_base_override)?;
    let client = build_http_client(15)?;
    let resp = client
        .get(format!("{base}/user"))
        .header(ACCEPT, "application/vnd.github+json")
        .bearer_auth(tok)
        .send()
        .await
        .context("Failed to verify GitHub token")?;
    let st = resp.status();
    let header_scopes: Vec<String> = resp
        .headers()
        .get("x-oauth-scopes")
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    let user_val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!(
            "GitHub authentication failed (HTTP {}): {}",
            st.as_u16(),
            user_val
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Unauthorized")
        ));
    }
    let login = user_val
        .get("login")
        .and_then(|v| v.as_str())
        .map(String::from);
    let scopes = if header_scopes.is_empty() {
        explicit_scopes.to_vec()
    } else {
        header_scopes
    };
    let creds = ConnectorCredentials {
        access_token: tok.to_string(),
        ..Default::default()
    };
    save_connector(
        db,
        "github",
        auth_mode,
        "connected",
        login.as_deref(),
        json!({
            "login": login,
            "id": user_val.get("id"),
            "name": user_val.get("name"),
            "avatar_url": user_val.get("avatar_url"),
            "html_url": user_val.get("html_url"),
        }),
        &scopes,
        api_base_override,
        &creds,
        None,
    )
}

pub async fn connect_github_pat(
    db: &Database,
    token: &str,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    connect_github_with_mode(db, token, "pat", &[], api_base_override).await
}

pub async fn github_list_repos(
    db: &Database,
    page: u32,
    per_page: u32,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "github", api_base_override)?;
    let client = build_http_client(15)?;
    let resp = client
        .get(format!(
            "{base}/user/repos?sort=updated&per_page={}&page={}",
            per_page.clamp(1, 100),
            page.max(1)
        ))
        .header(ACCEPT, "application/vnd.github+json")
        .bearer_auth(&creds.access_token)
        .send()
        .await
        .context("Failed to list GitHub repositories")?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("GitHub repos API returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.as_array().cloned().unwrap_or_default())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GitHubCreateRepoSpec {
    pub name: String,
    pub description: Option<String>,
    pub private: bool,
    pub auto_init: bool,
}

pub async fn github_create_repo(
    db: &Database,
    spec: GitHubCreateRepoSpec,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let repo_name = spec.name.trim();
    if repo_name.is_empty() || repo_name.len() > 100 {
        return Err(anyhow!("GitHub repository name must be 1..100 characters"));
    }
    check_secret_write_payload(repo_name)?;
    if let Some(ref desc) = spec.description {
        check_secret_write_payload(desc)?;
    }
    let (base, creds) = require_connector_base_and_token(db, "github", api_base_override)?;
    let client = build_http_client(20)?;
    let mut payload = json!({
        "name": repo_name,
        "private": spec.private,
        "auto_init": spec.auto_init,
    });
    if let Some(desc) = spec.description.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        payload.as_object_mut().unwrap().insert("description".into(), json!(desc));
    }
    let resp = client
        .post(format!("{base}/user/repos"))
        .header(ACCEPT, "application/vnd.github+json")
        .bearer_auth(&creds.access_token)
        .json(&payload)
        .send()
        .await
        .context("GitHub create repository request failed")?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("GitHub create repo returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

fn ensure_git_identity_fallback_with_label(workspace_root: &Path, preferred_name: Option<&str>) {
    if let Ok((ok_n, n, _)) = run_git_sync(workspace_root, &["config", "--get", "user.name"]) {
        if !ok_n || n.trim().is_empty() {
            let name_val = preferred_name
                .map(|s| s.trim_start_matches('@').trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("Gemini Bots");
            let _ = run_git_sync(workspace_root, &["config", "user.name", name_val]);
        }
    }
    if let Ok((ok_e, e, _)) = run_git_sync(workspace_root, &["config", "--get", "user.email"]) {
        if !ok_e || e.trim().is_empty() {
            let _ = run_git_sync(workspace_root, &["config", "user.email", "bot@geminibots.local"]);
        }
    }
}

fn ensure_safe_gitignore_defaults(workspace_root: &Path) {
    let gitignore_path = workspace_root.join(".gitignore");
    if gitignore_path.exists() {
        return;
    }
    let body = ".env\n.env.*\n!.env.example\nnode_modules/\ntarget/\ndist/\n";
    let _ = std::fs::write(&gitignore_path, body);
}

#[allow(clippy::too_many_arguments)]
pub async fn github_init_and_push(
    db: &Database,
    workspace_root: &Path,
    repo_name: Option<&str>,
    description: Option<&str>,
    private: bool,
    branch: Option<&str>,
    commit_message: Option<&str>,
    remote_url: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    if !workspace_root.is_dir() {
        return Err(anyhow!("Workspace directory does not exist"));
    }
    let pat_available = load_connector_secret(db, "github").is_some()
        || get_vault_secret_by_key(
            db,
            Some(&workspace_root.to_string_lossy()),
            &["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PAT"],
        )
        .is_some();
    if !pat_available {
        return Err(anyhow!(
            "GitHub connector is not connected. Open Skills & MCP -> Connected Services and connect GitHub first."
        ));
    }

    ensure_safe_gitignore_defaults(workspace_root);
    let scan = scan_workspace_for_leaks(workspace_root)?;
    if !scan.ok {
        return Err(anyhow!(
            "Push blocked by Leak Guard: {} secret finding(s) and {} tracked .env file(s)",
            scan.findings.len(),
            scan.tracked_env_files.len()
        ));
    }

    let branch_name = branch
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("main")
        .to_string();
    let valid_branch = validate_git_ref_arg("branch", &branch_name)?;

    let mut git_initialized_now = false;
    if !workspace_root.join(".git").exists() {
        let (ok_init, _, err_init) = run_git_sync(workspace_root, &["init", "-b", &valid_branch])?;
        if !ok_init {
            let (ok_plain, _, err_plain) = run_git_sync(workspace_root, &["init"])?;
            if !ok_plain {
                return Err(anyhow!("git init failed: {err_init} {err_plain}"));
            }
            let _ = run_git_sync(workspace_root, &["checkout", "-B", &valid_branch]);
        }
        git_initialized_now = true;
    }

    let label_opt = get_connector(db, "github")
        .ok()
        .flatten()
        .and_then(|c| c.account_label);
    ensure_git_identity_fallback_with_label(workspace_root, label_opt.as_deref());

    let mut created_repo: Option<Value> = None;
    let (_, existing_origin, _) = run_git_sync(workspace_root, &["remote", "get-url", "origin"])?;
    let effective_remote_url = if let Some(explicit) = remote_url.map(str::trim).filter(|s| !s.is_empty()) {
        if existing_origin.trim().is_empty() {
            let (ok, _, err) = run_git_sync(workspace_root, &["remote", "add", "origin", explicit])?;
            if !ok {
                return Err(anyhow!("Failed to add origin remote: {err}"));
            }
        } else if existing_origin.trim() != explicit {
            let (ok, _, err) = run_git_sync(workspace_root, &["remote", "set-url", "origin", explicit])?;
            if !ok {
                return Err(anyhow!("Failed to update origin remote: {err}"));
            }
        }
        explicit.to_string()
    } else if !existing_origin.trim().is_empty() {
        existing_origin.trim().to_string()
    } else {
        let derived_name = repo_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| {
                workspace_root
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("gemini-bots-project")
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '-' })
                    .collect::<String>()
            });
        let created = github_create_repo(
            db,
            GitHubCreateRepoSpec {
                name: derived_name,
                description: description.map(String::from),
                private,
                auto_init: false,
            },
            api_base_override,
        )
        .await?;
        let clone_url = created
            .get("clone_url")
            .or_else(|| created.get("html_url"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| anyhow!("GitHub create repo response missing clone_url"))?
            .to_string();
        let (ok, _, err) = run_git_sync(workspace_root, &["remote", "add", "origin", &clone_url])?;
        if !ok {
            return Err(anyhow!("Failed to configure origin remote: {err}"));
        }
        created_repo = Some(created);
        clone_url
    };

    let (has_head, _, _) = run_git_sync(workspace_root, &["rev-parse", "--verify", "HEAD"])?;
    let (_, porcelain, _) = run_git_sync(workspace_root, &["status", "--porcelain"])?;
    let mut commit_res: Option<Value> = None;
    if !has_head || !porcelain.trim().is_empty() {
        let msg = commit_message
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Initial commit from Gemini Bots Studio");
        commit_res = Some(github_commit(workspace_root, msg, None, true)?);
    }

    let (_, cur_br, _) = run_git_sync(workspace_root, &["branch", "--show-current"])?;
    if cur_br.trim().is_empty() || (branch.is_some() && cur_br.trim() != valid_branch) {
        let _ = run_git_sync(workspace_root, &["branch", "-M", &valid_branch]);
    }

    let push_res = github_push(db, workspace_root, Some("origin"), Some(&valid_branch), true).await?;
    Ok(json!({
        "ok": true,
        "git_initialized": git_initialized_now,
        "repo_created": created_repo.is_some(),
        "repository": created_repo,
        "remote_url": effective_remote_url,
        "branch": valid_branch,
        "commit": commit_res,
        "push": push_res,
    }))
}

fn run_git_sync(workspace_root: &Path, args: &[&str]) -> Result<(bool, String, String)> {
    let mut cmd = std::process::Command::new("git");
    cmd.args(args).current_dir(workspace_root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd
        .output()
        .with_context(|| format!("Failed to execute git {}", args.join(" ")))?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    Ok((out.status.success(), stdout, stderr))
}

pub fn github_workspace_status(workspace_root: &Path) -> Result<Value> {
    if !workspace_root.join(".git").exists() {
        return Ok(json!({
            "is_git": false,
            "branch": null,
            "remote_url": null,
            "github_repo": null,
            "status_lines": [],
            "clean": true,
        }));
    }
    let (_, branch_raw, _) = run_git_sync(workspace_root, &["branch", "--show-current"])?;
    let branch = branch_raw.trim().to_string();
    let (has_remote, remote_raw, _) = run_git_sync(workspace_root, &["remote", "get-url", "origin"])?;
    let remote_url = if has_remote {
        Some(remote_raw.trim().to_string())
    } else {
        None
    };
    let (_, status_raw, _) = run_git_sync(workspace_root, &["status", "--porcelain=v1", "-b"])?;
    let lines: Vec<String> = status_raw
        .lines()
        .map(str::trim_end)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    let dirty_count = lines.iter().filter(|l| !l.starts_with("##")).count();
    let gh_repo = crate::ci_diagnostics::detect_github_repo(workspace_root).ok();
    Ok(json!({
        "is_git": true,
        "branch": if branch.is_empty() { Value::Null } else { json!(branch) },
        "remote_url": remote_url,
        "github_repo": gh_repo,
        "status_lines": lines,
        "dirty_count": dirty_count,
        "clean": dirty_count == 0,
    }))
}

pub fn github_commit(
    workspace_root: &Path,
    message: &str,
    files: Option<&[String]>,
    add_all: bool,
) -> Result<Value> {
    let msg = message.trim();
    if msg.is_empty() {
        return Err(anyhow!("Commit message cannot be empty"));
    }
    check_secret_write_payload(msg)?;
    if !workspace_root.join(".git").exists() {
        return Err(anyhow!("Workspace is not a git repository"));
    }

    let scan = scan_workspace_for_leaks(workspace_root)?;
    if !scan.ok {
        return Err(anyhow!(
            "Commit blocked by Leak Guard: {} secret finding(s) and {} tracked .env file(s)",
            scan.findings.len(),
            scan.tracked_env_files.len()
        ));
    }

    if let Some(paths) = files.filter(|p| !p.is_empty()) {
        let mut rels = Vec::new();
        let can_ws = dunce_canonicalize(workspace_root)?;
        for f in paths {
            let abs = resolve_within_workspace(&can_ws, f)?;
            let rel = abs
                .strip_prefix(&can_ws)
                .unwrap_or(&abs)
                .to_string_lossy()
                .replace('\\', "/");
            let base = Path::new(&rel)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if (base == ".env" || base.starts_with(".env."))
                && base != ".env.example"
                && base != ".env.sample"
                && base != ".env.template"
            {
                return Err(anyhow!("Refusing to stage sensitive env file '{rel}'"));
            }
            rels.push(rel);
        }
        let mut add_args = vec!["add", "--"];
        for r in &rels {
            add_args.push(r.as_str());
        }
        let (ok, _, err) = run_git_sync(workspace_root, &add_args)?;
        if !ok {
            return Err(anyhow!("git add failed: {err}"));
        }
    } else if add_all {
        let (ok, _, err) = run_git_sync(workspace_root, &["add", "-A"])?;
        if !ok {
            return Err(anyhow!("git add -A failed: {err}"));
        }
        // Re-check after staging to ensure no .env file was ever staged
        let post_scan = scan_workspace_for_leaks(workspace_root)?;
        if !post_scan.ok {
            let _ = run_git_sync(workspace_root, &["reset"]);
            return Err(anyhow!(
                "Commit blocked after staging: {} secret finding(s), {} tracked .env file(s)",
                post_scan.findings.len(),
                post_scan.tracked_env_files.len()
            ));
        }
    }

    ensure_git_identity_fallback_with_label(workspace_root, None);
    let (ok, out, err) = run_git_sync(workspace_root, &["commit", "-m", msg])?;
    if !ok {
        return Err(anyhow!("git commit failed: {err} {out}"));
    }
    let (_, sha_raw, _) = run_git_sync(workspace_root, &["rev-parse", "HEAD"])?;
    let (_, branch_raw, _) = run_git_sync(workspace_root, &["branch", "--show-current"])?;
    Ok(json!({
        "ok": true,
        "pushed": false,
        "branch": branch_raw.trim(),
        "commit_sha": sha_raw.trim(),
        "message": msg,
        "summary": out.trim(),
    }))
}

pub struct EphemeralAskpassGuard {
    pub script_path: PathBuf,
    pub askpass_url: String,
    pub nonce: String,
    server_task: JoinHandle<()>,
}

impl Drop for EphemeralAskpassGuard {
    fn drop(&mut self) {
        self.server_task.abort();
        let _ = std::fs::remove_file(&self.script_path);
    }
}

fn parse_http_request_query(req_text: &str) -> Option<(String, String)> {
    let first_line = req_text.lines().next()?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?;
    if method != "GET" {
        return None;
    }
    let target = parts.next()?;
    let (_, query) = target.split_once('?')?;
    let mut nonce = String::new();
    let mut prompt = String::new();
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        if k == "nonce" {
            nonce = v.into_owned();
        } else if k == "prompt" {
            prompt = v.into_owned();
        }
    }
    Some((nonce, prompt))
}

pub async fn spawn_ephemeral_askpass_server(token: String) -> Result<EphemeralAskpassGuard> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let nonce_clone = nonce.clone();
    let username_served = Arc::new(AtomicBool::new(false));
    let password_served = Arc::new(AtomicBool::new(false));

    let server_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let tok = token.clone();
            let expected_nonce = nonce_clone.clone();
            let u_flag = username_served.clone();
            let p_flag = password_served.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                let req_str = String::from_utf8_lossy(&buf[..n]);
                let (status, body) = match parse_http_request_query(&req_str) {
                    Some((req_nonce, prompt)) if req_nonce == expected_nonce => {
                        if prompt.to_ascii_lowercase().contains("username") {
                            if !u_flag.swap(true, Ordering::SeqCst) {
                                ("200 OK", "x-access-token\n".to_string())
                            } else {
                                ("403 Forbidden", "username nonce exhausted\n".to_string())
                            }
                        } else if !p_flag.swap(true, Ordering::SeqCst) {
                            ("200 OK", format!("{tok}\n"))
                        } else {
                            ("403 Forbidden", "password nonce already consumed\n".to_string())
                        }
                    }
                    _ => ("403 Forbidden", "forbidden\n".to_string()),
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            });
        }
    });

    let askpass_url = format!("http://127.0.0.1:{port}/askpass?nonce={nonce}");
    let script_id = uuid::Uuid::new_v4().simple().to_string();
    let script_path = if cfg!(windows) {
        let p = std::env::temp_dir().join(format!("gb_askpass_{script_id}.cmd"));
        // Contains ONLY the loopback URL + nonce (never the PAT!)
        let content = format!(
            "@echo off\r\ncurl.exe -fsS --get --data-urlencode \"prompt=%~1\" \"{askpass_url}\"\r\n"
        );
        std::fs::write(&p, content.as_bytes())?;
        p
    } else {
        let p = std::env::temp_dir().join(format!("gb_askpass_{script_id}.sh"));
        let content = format!(
            "#!/usr/bin/env sh\ncurl -fsS --get --data-urlencode \"prompt=$1\" \"{askpass_url}\"\n"
        );
        std::fs::write(&p, content.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&p)?.permissions();
            perms.set_mode(0o700);
            let _ = std::fs::set_permissions(&p, perms);
        }
        p
    };

    Ok(EphemeralAskpassGuard {
        script_path,
        askpass_url,
        nonce,
        server_task,
    })
}

fn validate_git_ref_arg(label: &str, val: &str) -> Result<String> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("{label} cannot be empty"));
    }
    if trimmed.starts_with('-')
        || trimmed.contains("..")
        || trimmed.contains('\0')
        || trimmed.contains(char::is_whitespace)
    {
        return Err(anyhow!("Invalid git {label}: '{trimmed}'"));
    }
    check_secret_write_payload(trimmed)?;
    Ok(trimmed.to_string())
}

pub async fn github_push(
    db: &Database,
    workspace_root: &Path,
    remote: Option<&str>,
    branch: Option<&str>,
    set_upstream: bool,
) -> Result<Value> {
    if !workspace_root.join(".git").exists() {
        return Err(anyhow!("Workspace is not a git repository"));
    }

    // 1. Hard Leak Scan on workspace & tracked .env files
    let scan = scan_workspace_for_leaks(workspace_root)?;
    if !scan.ok {
        return Err(anyhow!(
            "Push blocked by Leak Guard: {} secret leak(s) and {} tracked .env file(s)",
            scan.findings.len(),
            scan.tracked_env_files.len()
        ));
    }

    // 2. Scan recent outgoing commit patch content as well
    if let Ok((true, patch_txt, _)) = run_git_sync(workspace_root, &["show", "--format=", "--patch", "HEAD"]) {
        check_secret_write_payload(&patch_txt)?;
    }

    let remote_name = validate_git_ref_arg("remote", remote.unwrap_or("origin"))?;
    let branch_name = if let Some(b) = branch.map(str::trim).filter(|s| !s.is_empty()) {
        validate_git_ref_arg("branch", b)?
    } else {
        let (ok, cur, _) = run_git_sync(workspace_root, &["branch", "--show-current"])?;
        if !ok || cur.trim().is_empty() {
            return Err(anyhow!("Could not determine current git branch"));
        }
        validate_git_ref_arg("branch", cur.trim())?
    };

    let pat = load_connector_secret(db, "github").or_else(|| {
        get_vault_secret_by_key(
            db,
            Some(&workspace_root.to_string_lossy()),
            &["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PAT"],
        )
    });

    // Require GitHub credentials for non-local remotes; still exercise transient askpass guard when PAT is present
    let (_, remote_url, _) = run_git_sync(workspace_root, &["remote", "get-url", &remote_name])?;
    let remote_url_trimmed = remote_url.trim();
    let is_remote_http = remote_url_trimmed.starts_with("http://") || remote_url_trimmed.starts_with("https://");
    if is_remote_http && pat.is_none() {
        return Err(anyhow!(
            "GitHub connector is not connected. Connect GitHub (Device Flow or PAT) before pushing to {remote_url_trimmed}."
        ));
    }

    let _askpass_guard = if let Some(ref tok) = pat {
        Some(spawn_ephemeral_askpass_server(tok.clone()).await?)
    } else {
        None
    };

    let mut clean_env = scrub_child_env(&BTreeMap::new());
    clean_env.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    clean_env.insert("GCM_INTERACTIVE".into(), "never".into());
    if let Some(ref g) = _askpass_guard {
        clean_env.insert(
            "GIT_ASKPASS".into(),
            g.script_path.to_string_lossy().to_string(),
        );
    }

    let mut push_args: Vec<String> = vec!["push".into()];
    if set_upstream {
        push_args.push("-u".into());
    }
    push_args.push(remote_name.clone());
    push_args.push(branch_name.clone());

    let mut cmd = tokio::process::Command::new("git");
    cmd.args(&push_args)
        .current_dir(workspace_root)
        .env_clear()
        .envs(&clean_env);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    let out = cmd.output().await.context("Failed to run git push")?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();

    let known: Vec<String> = pat.into_iter().collect();
    let safe_stdout = redact_sensitive_text(&stdout, &known);
    let safe_stderr = redact_sensitive_text(&stderr, &known);

    if !out.status.success() {
        return Err(anyhow!("git push failed: {safe_stderr} {safe_stdout}"));
    }

    Ok(json!({
        "ok": true,
        "remote": remote_name,
        "branch": branch_name,
        "remote_url": remote_url_trimmed,
        "stdout": safe_stdout,
        "stderr": safe_stderr,
    }))
}

pub async fn github_create_pr(
    db: &Database,
    workspace_root: &Path,
    owner: Option<&str>,
    repo: Option<&str>,
    title: &str,
    head: &str,
    base: &str,
    body: Option<&str>,
    draft: bool,
    api_base_override: Option<&str>,
) -> Result<Value> {
    check_secret_write_payload(title)?;
    if let Some(b) = body {
        check_secret_write_payload(b)?;
    }
    let scan = scan_workspace_for_leaks(workspace_root)?;
    if !scan.ok {
        return Err(anyhow!(
            "Create PR blocked by Leak Guard: {} secret finding(s), {} tracked .env file(s)",
            scan.findings.len(),
            scan.tracked_env_files.len()
        ));
    }

    let (resolved_owner, resolved_repo) = match (
        owner.map(str::trim).filter(|s| !s.is_empty()),
        repo.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        (Some(o), Some(r)) => (o.to_string(), r.to_string()),
        _ => {
            let detected = crate::ci_diagnostics::detect_github_repo(workspace_root)?;
            (detected.owner, detected.repo)
        }
    };

    let (api_base, creds) = require_connector_base_and_token(db, "github", api_base_override)?;
    let client = build_http_client(20)?;
    let resp = client
        .post(format!("{api_base}/repos/{resolved_owner}/{resolved_repo}/pulls"))
        .header(ACCEPT, "application/vnd.github+json")
        .bearer_auth(&creds.access_token)
        .json(&json!({
            "title": title.trim(),
            "head": head.trim(),
            "base": base.trim(),
            "body": body.unwrap_or(""),
            "draft": draft,
        }))
        .send()
        .await
        .context("GitHub Create PR request failed")?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("GitHub PR API returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

// ============================================================================
// Render Connector
// ============================================================================

pub async fn connect_render(
    db: &Database,
    api_key: &str,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(anyhow!("Render API key cannot be empty"));
    }
    let base = validate_connector_api_base("render", api_base_override)?;
    let client = build_http_client(15)?;
    let resp = client
        .get(format!("{base}/owners?limit=10"))
        .bearer_auth(key)
        .send()
        .await
        .context("Failed to connect to Render API")?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Render auth failed (HTTP {}): {val}", st.as_u16()));
    }
    let owner_obj = val
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|item| item.get("owner").or(Some(item)))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let label = owner_obj
        .get("email")
        .or_else(|| owner_obj.get("name"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let creds = ConnectorCredentials {
        access_token: key.to_string(),
        ..Default::default()
    };
    save_connector(
        db,
        "render",
        "api_key",
        "connected",
        label.as_deref(),
        owner_obj,
        &[],
        api_base_override,
        &creds,
        None,
    )
}

pub async fn render_list_services(
    db: &Database,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/services?limit=50"))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Render list services returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.as_array().cloned().unwrap_or_default())
}

pub async fn render_list_deploys(
    db: &Database,
    service_id: &str,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/services/{}/deploys?limit=20", service_id.trim()))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Render list deploys returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.as_array().cloned().unwrap_or_default())
}

pub async fn render_get_logs(
    db: &Database,
    service_id: &str,
    deploy_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let url = match deploy_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(did) => format!("{base}/services/{}/deploys/{did}", service_id.trim()),
        None => format!("{base}/services/{}/logs?limit=100", service_id.trim()),
    };
    let resp = build_http_client(15)?
        .get(url)
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Render logs returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn render_list_env_vars_masked(
    db: &Database,
    service_id: &str,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/services/{}/env-vars?limit=100", service_id.trim()))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Render env-vars returned HTTP {}: {val}", st.as_u16()));
    }
    let arr = val.as_array().cloned().unwrap_or_default();
    let masked = arr
        .into_iter()
        .map(|item| {
            let env_obj = item.get("envVar").unwrap_or(&item);
            let k = env_obj.get("key").and_then(|v| v.as_str()).unwrap_or("");
            let v = env_obj.get("value").and_then(|x| x.as_str()).unwrap_or("");
            json!({
                "key": k,
                "masked_value": if v.is_empty() { String::new() } else { DpapiSecretStore::mask_secret(v) },
                "is_empty": v.is_empty(),
            })
        })
        .collect();
    Ok(masked)
}

pub async fn trigger_render_deploy(
    db: &Database,
    service_id: &str,
    clear_cache: bool,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let clear_str = if clear_cache { "clear" } else { "do_not_clear" };
    let resp = build_http_client(20)?
        .post(format!("{base}/services/{}/deploys", service_id.trim()))
        .bearer_auth(&creds.access_token)
        .json(&json!({ "clearCache": clear_str }))
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Render deploy returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn sync_render_env_vars(
    db: &Database,
    service_id: &str,
    entries: &[(String, String)],
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let payload: Vec<Value> = entries
        .iter()
        .filter(|(k, _)| !k.trim().is_empty())
        .map(|(k, v)| json!({ "key": k.trim(), "value": v }))
        .collect();
    let keys: Vec<String> = entries.iter().map(|(k, _)| k.trim().to_string()).collect();
    let resp = build_http_client(20)?
        .put(format!("{base}/services/{}/env-vars", service_id.trim()))
        .bearer_auth(&creds.access_token)
        .json(&payload)
        .send()
        .await?;
    let st = resp.status();
    if !st.is_success() {
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Render sync env-vars returned HTTP {}: {txt}", st.as_u16()));
    }
    Ok(json!({ "ok": true, "service_id": service_id.trim(), "synced_keys": keys }))
}

pub async fn render_list_owners(
    db: &Database,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/owners?limit=20"))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Render owners returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.as_array().cloned().unwrap_or_default())
}

pub async fn render_resolve_owner_id(
    db: &Database,
    explicit_owner_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<String> {
    if let Some(id) = explicit_owner_id.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(id.to_string());
    }
    if let Ok(Some(rec)) = get_connector(db, "render") {
        if let Some(id) = rec
            .account_meta
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Ok(id.to_string());
        }
    }
    let owners = render_list_owners(db, api_base_override).await?;
    let first_id = owners
        .first()
        .and_then(|item| item.get("owner").or(Some(item)))
        .and_then(|obj| obj.get("id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("Could not resolve Render ownerId from /owners"))?;
    Ok(first_id.to_string())
}

pub async fn render_get_service(
    db: &Database,
    service_id: &str,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/services/{}", service_id.trim()))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Render service details returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RenderCreateServiceSpec {
    pub service_type: Option<String>,
    pub name: String,
    pub owner_id: Option<String>,
    pub repo: String,
    pub branch: Option<String>,
    pub root_dir: Option<String>,
    pub runtime: Option<String>,
    pub plan: Option<String>,
    pub region: Option<String>,
    pub build_command: Option<String>,
    pub start_command: Option<String>,
    pub publish_path: Option<String>,
    pub health_check_path: Option<String>,
    pub dockerfile_path: Option<String>,
    pub docker_context: Option<String>,
    pub schedule: Option<String>,
    pub auto_deploy: Option<bool>,
    pub env_vars: Vec<(String, String)>,
}

pub async fn render_create_service(
    db: &Database,
    spec: RenderCreateServiceSpec,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let svc_name = spec.name.trim();
    if svc_name.is_empty() {
        return Err(anyhow!("Render service name is required"));
    }
    let repo_url = spec.repo.trim();
    if repo_url.is_empty() {
        return Err(anyhow!("Render service repository URL is required (e.g. https://github.com/user/repo)"));
    }
    let svc_type = spec
        .service_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("web_service");

    let owner_id = render_resolve_owner_id(db, spec.owner_id.as_deref(), api_base_override).await?;
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;

    let details = if svc_type == "static_site" {
        let mut obj = serde_json::Map::new();
        if let Some(b) = spec.build_command.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("buildCommand".into(), json!(b));
        }
        obj.insert(
            "publishPath".into(),
            json!(spec.publish_path.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("dist")),
        );
        Value::Object(obj)
    } else {
        let runtime = spec
            .runtime
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("node");
        let plan = spec
            .plan
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("free");
        let region = spec
            .region
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("oregon");
        let mut obj = serde_json::Map::new();
        obj.insert("runtime".into(), json!(runtime));
        obj.insert("plan".into(), json!(plan));
        obj.insert("region".into(), json!(region));
        if let Some(hp) = spec.health_check_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("healthCheckPath".into(), json!(hp));
        }
        if let Some(sched) = spec.schedule.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            obj.insert("schedule".into(), json!(sched));
        }
        if runtime.eq_ignore_ascii_case("docker") || runtime.eq_ignore_ascii_case("image") {
            let mut env_spec = serde_json::Map::new();
            if let Some(dp) = spec.dockerfile_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                env_spec.insert("dockerfilePath".into(), json!(dp));
            }
            if let Some(dc) = spec.docker_context.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                env_spec.insert("dockerContext".into(), json!(dc));
            }
            if !env_spec.is_empty() {
                obj.insert("envSpecificDetails".into(), Value::Object(env_spec));
            }
        } else {
            let build_cmd = spec
                .build_command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("npm install");
            let start_cmd = spec
                .start_command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("npm start");
            obj.insert(
                "envSpecificDetails".into(),
                json!({
                    "buildCommand": build_cmd,
                    "startCommand": start_cmd,
                }),
            );
        }
        Value::Object(obj)
    };

    let mut payload = json!({
        "type": svc_type,
        "name": svc_name,
        "ownerId": owner_id,
        "repo": repo_url,
        "branch": spec.branch.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("main"),
        "autoDeploy": if spec.auto_deploy.unwrap_or(true) { "yes" } else { "no" },
        "serviceDetails": details,
    });
    if let Some(rd) = spec.root_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        payload.as_object_mut().unwrap().insert("rootDir".into(), json!(rd));
    }
    let env_items: Vec<Value> = spec
        .env_vars
        .iter()
        .filter(|(k, _)| !k.trim().is_empty())
        .map(|(k, v)| json!({ "key": k.trim(), "value": v }))
        .collect();
    if !env_items.is_empty() {
        payload.as_object_mut().unwrap().insert("envVars".into(), json!(env_items));
    }

    let resp = build_http_client(25)?
        .post(format!("{base}/services"))
        .bearer_auth(&creds.access_token)
        .json(&payload)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Render create service returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn render_suspend_or_resume_service(
    db: &Database,
    service_id: &str,
    suspend: bool,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let verb = if suspend { "suspend" } else { "resume" };
    let resp = build_http_client(20)?
        .post(format!("{base}/services/{}/{verb}", service_id.trim()))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    if !st.is_success() {
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Render {verb} returned HTTP {}: {txt}", st.as_u16()));
    }
    Ok(json!({ "ok": true, "service_id": service_id.trim(), "action": verb }))
}

pub async fn render_upsert_env_var(
    db: &Database,
    service_id: &str,
    key: &str,
    value: &str,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let k = key.trim();
    if k.is_empty() {
        return Err(anyhow!("Env var key cannot be empty"));
    }
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let encoded_key: String = url::form_urlencoded::byte_serialize(k.as_bytes()).collect();
    let resp = build_http_client(20)?
        .put(format!("{base}/services/{}/env-vars/{encoded_key}", service_id.trim()))
        .bearer_auth(&creds.access_token)
        .json(&json!({ "value": value }))
        .send()
        .await?;
    let st = resp.status();
    if !st.is_success() {
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Render upsert env var returned HTTP {}: {txt}", st.as_u16()));
    }
    Ok(json!({ "ok": true, "service_id": service_id.trim(), "key": k }))
}

pub async fn render_list_postgres(
    db: &Database,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/postgres?limit=50"))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Render postgres list returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.as_array().cloned().unwrap_or_default())
}

#[allow(clippy::too_many_arguments)]
pub async fn render_create_postgres(
    db: &Database,
    name: &str,
    owner_id: Option<&str>,
    database_name: Option<&str>,
    database_user: Option<&str>,
    plan: Option<&str>,
    region: Option<&str>,
    version: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let db_display = name.trim();
    if db_display.is_empty() {
        return Err(anyhow!("Render Postgres name is required"));
    }
    let resolved_owner = render_resolve_owner_id(db, owner_id, api_base_override).await?;
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let mut payload = json!({
        "name": db_display,
        "ownerId": resolved_owner,
        "plan": plan.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("free"),
        "region": region.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("oregon"),
        "version": version.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("16"),
    });
    if let Some(dn) = database_name.map(str::trim).filter(|s| !s.is_empty()) {
        payload.as_object_mut().unwrap().insert("databaseName".into(), json!(dn));
    }
    if let Some(du) = database_user.map(str::trim).filter(|s| !s.is_empty()) {
        payload.as_object_mut().unwrap().insert("databaseUser".into(), json!(du));
    }
    let resp = build_http_client(25)?
        .post(format!("{base}/postgres"))
        .bearer_auth(&creds.access_token)
        .json(&payload)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Render create postgres returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn render_get_postgres_connection_info(
    db: &Database,
    postgres_id: &str,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/postgres/{}/connection-info", postgres_id.trim()))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Render postgres connection-info returned HTTP {}: {val}", st.as_u16()));
    }
    let mut masked_map = serde_json::Map::new();
    if let Some(obj) = val.as_object() {
        for (k, v) in obj {
            if let Some(s) = v.as_str() {
                let is_secret = k.to_ascii_lowercase().contains("password")
                    || k.to_ascii_lowercase().contains("string")
                    || k.to_ascii_lowercase().contains("command");
                masked_map.insert(
                    k.clone(),
                    json!(if is_secret && !s.is_empty() { DpapiSecretStore::mask_secret(s) } else { s.to_string() }),
                );
            } else {
                masked_map.insert(k.clone(), v.clone());
            }
        }
    }
    Ok(Value::Object(masked_map))
}

pub async fn render_list_key_value(
    db: &Database,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/key-value?limit=50"))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Render key-value list returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.as_array().cloned().unwrap_or_default())
}

pub async fn render_create_key_value(
    db: &Database,
    name: &str,
    owner_id: Option<&str>,
    plan: Option<&str>,
    region: Option<&str>,
    maxmemory_policy: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let kv_name = name.trim();
    if kv_name.is_empty() {
        return Err(anyhow!("Render Key-Value name is required"));
    }
    let resolved_owner = render_resolve_owner_id(db, owner_id, api_base_override).await?;
    let (base, creds) = require_connector_base_and_token(db, "render", api_base_override)?;
    let mut payload = json!({
        "name": kv_name,
        "ownerId": resolved_owner,
        "plan": plan.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("free"),
        "region": region.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("oregon"),
    });
    if let Some(policy) = maxmemory_policy.map(str::trim).filter(|s| !s.is_empty()) {
        payload.as_object_mut().unwrap().insert("maxmemoryPolicy".into(), json!(policy));
    }
    let resp = build_http_client(25)?
        .post(format!("{base}/key-value"))
        .bearer_auth(&creds.access_token)
        .json(&payload)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Render create key-value returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

// ============================================================================
// Vercel Connector
// ============================================================================

pub async fn connect_vercel(
    db: &Database,
    token: &str,
    team_id: Option<&str>,
    pkce_meta: Option<Value>,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let tok = token.trim();
    if tok.is_empty() {
        return Err(anyhow!("Vercel token cannot be empty"));
    }
    let base = validate_connector_api_base("vercel", api_base_override)?;
    let client = build_http_client(15)?;
    let user_resp = client
        .get(format!("{base}/v2/user"))
        .bearer_auth(tok)
        .send()
        .await
        .context("Failed to connect to Vercel API")?;
    let st = user_resp.status();
    let user_val: Value = user_resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Vercel auth failed (HTTP {}): {user_val}", st.as_u16()));
    }
    let teams_json: Value = match client.get(format!("{base}/v2/teams")).bearer_auth(tok).send().await {
        Ok(r) if r.status().is_success() => r.json().await.unwrap_or_else(|_| json!({})),
        _ => json!({}),
    };

    let user_obj = user_val.get("user").unwrap_or(&user_val);
    let label = user_obj
        .get("email")
        .or_else(|| user_obj.get("username"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let auth_mode = if pkce_meta.is_some() { "oauth_pkce" } else { "pat" };
    let creds = ConnectorCredentials {
        access_token: tok.to_string(),
        team_id: team_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        extra: pkce_meta,
        ..Default::default()
    };
    save_connector(
        db,
        "vercel",
        auth_mode,
        "connected",
        label.as_deref(),
        json!({
            "user": user_obj,
            "teams": teams_json.get("teams").cloned().unwrap_or_else(|| json!([])),
            "team_id": creds.team_id,
        }),
        &[],
        api_base_override,
        &creds,
        None,
    )
}

fn vercel_team_query(team_id: Option<&str>, fallback: Option<&str>) -> String {
    match team_id
        .or(fallback)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(tid) => format!("teamId={}", url::form_urlencoded::byte_serialize(tid.as_bytes()).collect::<String>()),
        None => String::new(),
    }
}

pub async fn vercel_list_projects(
    db: &Database,
    team_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "vercel", api_base_override)?;
    let tq = vercel_team_query(team_id, creds.team_id.as_deref());
    let url = if tq.is_empty() {
        format!("{base}/v9/projects")
    } else {
        format!("{base}/v9/projects?{tq}")
    };
    let resp = build_http_client(15)?
        .get(url)
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Vercel projects returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val
        .get("projects")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default())
}

#[allow(clippy::too_many_arguments)]
pub async fn vercel_create_project(
    db: &Database,
    name: &str,
    framework: Option<&str>,
    git_repo: Option<&str>,
    root_dir: Option<&str>,
    build_command: Option<&str>,
    output_dir: Option<&str>,
    team_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let proj_name = name.trim();
    if proj_name.is_empty() {
        return Err(anyhow!("Vercel project name is required"));
    }
    let (base, creds) = require_connector_base_and_token(db, "vercel", api_base_override)?;
    let tq = vercel_team_query(team_id, creds.team_id.as_deref());
    let url = if tq.is_empty() {
        format!("{base}/v10/projects")
    } else {
        format!("{base}/v10/projects?{tq}")
    };
    let mut payload = json!({ "name": proj_name });
    let obj = payload.as_object_mut().unwrap();
    if let Some(fw) = framework.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("framework".into(), json!(fw));
    }
    if let Some(rd) = root_dir.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("rootDirectory".into(), json!(rd));
    }
    if let Some(bc) = build_command.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("buildCommand".into(), json!(bc));
    }
    if let Some(od) = output_dir.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("outputDirectory".into(), json!(od));
    }
    if let Some(repo) = git_repo.map(str::trim).filter(|s| !s.is_empty()) {
        obj.insert("gitRepository".into(), json!({ "type": "github", "repo": repo }));
    }
    let resp = build_http_client(20)?
        .post(url)
        .bearer_auth(&creds.access_token)
        .json(&payload)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Vercel create project returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn vercel_list_deployments(
    db: &Database,
    project_id: Option<&str>,
    team_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "vercel", api_base_override)?;
    let mut qp = Vec::new();
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        qp.push(format!("projectId={pid}"));
    }
    let tq = vercel_team_query(team_id, creds.team_id.as_deref());
    if !tq.is_empty() {
        qp.push(tq);
    }
    let url = if qp.is_empty() {
        format!("{base}/v6/deployments")
    } else {
        format!("{base}/v6/deployments?{}", qp.join("&"))
    };
    let resp = build_http_client(15)?
        .get(url)
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Vercel deployments returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val
        .get("deployments")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default())
}

pub async fn vercel_get_deployment_events(
    db: &Database,
    deployment_id: &str,
    team_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "vercel", api_base_override)?;
    let tq = vercel_team_query(team_id, creds.team_id.as_deref());
    let url = if tq.is_empty() {
        format!("{base}/v3/deployments/{}/events", deployment_id.trim())
    } else {
        format!("{base}/v3/deployments/{}/events?{tq}", deployment_id.trim())
    };
    let resp = build_http_client(15)?
        .get(url)
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Vercel deployment events returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn vercel_list_domains(
    db: &Database,
    project_id: &str,
    team_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "vercel", api_base_override)?;
    let tq = vercel_team_query(team_id, creds.team_id.as_deref());
    let url = if tq.is_empty() {
        format!("{base}/v9/projects/{}/domains", project_id.trim())
    } else {
        format!("{base}/v9/projects/{}/domains?{tq}", project_id.trim())
    };
    let resp = build_http_client(15)?
        .get(url)
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Vercel domains returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn trigger_vercel_deploy(
    db: &Database,
    project_name: &str,
    target: Option<&str>,
    git_source: Option<Value>,
    team_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "vercel", api_base_override)?;
    let tq = vercel_team_query(team_id, creds.team_id.as_deref());
    let url = if tq.is_empty() {
        format!("{base}/v13/deployments")
    } else {
        format!("{base}/v13/deployments?{tq}")
    };
    let mut body = json!({
        "name": project_name.trim(),
        "target": target.unwrap_or("preview"),
    });
    if let Some(gs) = git_source {
        body.as_object_mut()
            .unwrap()
            .insert("gitSource".into(), gs);
    }
    let resp = build_http_client(20)?
        .post(url)
        .bearer_auth(&creds.access_token)
        .json(&body)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Vercel deploy returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn sync_vercel_env_vars(
    db: &Database,
    project_id: &str,
    entries: &[(String, String)],
    targets: &[String],
    team_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "vercel", api_base_override)?;
    let tq = vercel_team_query(team_id, creds.team_id.as_deref());
    let url = if tq.is_empty() {
        format!("{base}/v10/projects/{}/env?upsert=true", project_id.trim())
    } else {
        format!("{base}/v10/projects/{}/env?upsert=true&{tq}", project_id.trim())
    };
    let env_targets = if targets.is_empty() {
        vec!["production".to_string(), "preview".to_string()]
    } else {
        targets.to_vec()
    };
    let payload: Vec<Value> = entries
        .iter()
        .filter(|(k, _)| !k.trim().is_empty())
        .map(|(k, v)| {
            json!({
                "key": k.trim(),
                "value": v,
                "type": "encrypted",
                "target": env_targets,
            })
        })
        .collect();
    let keys: Vec<String> = entries.iter().map(|(k, _)| k.trim().to_string()).collect();
    let resp = build_http_client(20)?
        .post(url)
        .bearer_auth(&creds.access_token)
        .json(&payload)
        .send()
        .await?;
    let st = resp.status();
    if !st.is_success() {
        let txt = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Vercel env sync returned HTTP {}: {txt}", st.as_u16()));
    }
    Ok(json!({ "ok": true, "project_id": project_id.trim(), "synced_keys": keys }))
}

// ============================================================================
// Companion Connectors: Supabase, Neon, Cloudflare, Linear, Slack / Discord
// ============================================================================

pub async fn connect_supabase(
    db: &Database,
    token: &str,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let tok = token.trim();
    if tok.is_empty() {
        return Err(anyhow!("Supabase access token cannot be empty"));
    }
    let base = validate_connector_api_base("supabase", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/projects"))
        .bearer_auth(tok)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Supabase auth failed (HTTP {}): {val}", st.as_u16()));
    }
    let projects = val.as_array().cloned().unwrap_or_default();
    let label = projects
        .first()
        .and_then(|p| p.get("name").and_then(|v| v.as_str()))
        .map(|n| format!("{} ({} project(s))", n, projects.len()))
        .or_else(|| Some(format!("{} project(s)", projects.len())));
    let creds = ConnectorCredentials {
        access_token: tok.to_string(),
        ..Default::default()
    };
    save_connector(
        db,
        "supabase",
        "pat",
        "connected",
        label.as_deref(),
        json!({ "project_count": projects.len() }),
        &[],
        api_base_override,
        &creds,
        None,
    )
}

pub async fn supabase_list_projects(
    db: &Database,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "supabase", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/projects"))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Supabase projects returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.as_array().cloned().unwrap_or_default())
}

pub async fn supabase_import_keys_to_vault(
    db: &Database,
    workspace_root: &str,
    project_ref: &str,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "supabase", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/projects/{}/api-keys", project_ref.trim()))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Supabase api-keys returned HTTP {}: {val}", st.as_u16()));
    }
    let mut imported = Vec::new();
    for item in val.as_array().into_iter().flatten() {
        let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let api_key = item.get("api_key").and_then(|v| v.as_str()).unwrap_or("");
        if name.is_empty() || api_key.is_empty() {
            continue;
        }
        let vault_key = format!("SUPABASE_{}_KEY", name.to_ascii_uppercase().replace('-', "_"));
        let meta = upsert_vault_secret(db, workspace_root, &vault_key, api_key, Some("Imported from Supabase"))?;
        imported.push(json!({ "key_name": meta.key_name, "masked_preview": meta.masked_preview }));
    }
    Ok(json!({ "ok": true, "project_ref": project_ref.trim(), "imported": imported }))
}

pub async fn supabase_list_migrations(
    db: &Database,
    project_ref: &str,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "supabase", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/projects/{}/database/migrations", project_ref.trim()))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!([]));
    if !st.is_success() {
        return Err(anyhow!("Supabase migrations returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.as_array().cloned().unwrap_or_default())
}

pub async fn connect_neon(
    db: &Database,
    api_key: &str,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(anyhow!("Neon API key cannot be empty"));
    }
    let base = validate_connector_api_base("neon", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/projects"))
        .bearer_auth(key)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Neon auth failed (HTTP {}): {val}", st.as_u16()));
    }
    let count = val.get("projects").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    let label = Some(format!("Neon ({count} project(s))"));
    let creds = ConnectorCredentials {
        access_token: key.to_string(),
        ..Default::default()
    };
    save_connector(
        db,
        "neon",
        "api_key",
        "connected",
        label.as_deref(),
        json!({ "project_count": count }),
        &[],
        api_base_override,
        &creds,
        None,
    )
}

pub async fn neon_list_projects(
    db: &Database,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "neon", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/projects"))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Neon projects returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.get("projects").and_then(|v| v.as_array()).cloned().unwrap_or_default())
}

pub async fn neon_list_branches(
    db: &Database,
    project_id: &str,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "neon", api_base_override)?;
    let resp = build_http_client(15)?
        .get(format!("{base}/projects/{}/branches", project_id.trim()))
        .bearer_auth(&creds.access_token)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Neon branches returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val.get("branches").and_then(|v| v.as_array()).cloned().unwrap_or_default())
}

pub async fn neon_create_branch(
    db: &Database,
    project_id: &str,
    branch_name: &str,
    parent_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "neon", api_base_override)?;
    let mut branch_obj = json!({ "name": branch_name.trim() });
    if let Some(pid) = parent_id.map(str::trim).filter(|s| !s.is_empty()) {
        branch_obj.as_object_mut().unwrap().insert("parent_id".into(), json!(pid));
    }
    let resp = build_http_client(20)?
        .post(format!("{base}/projects/{}/branches", project_id.trim()))
        .bearer_auth(&creds.access_token)
        .json(&json!({ "branch": branch_obj }))
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Neon create branch returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn neon_create_project(
    db: &Database,
    name: Option<&str>,
    region_id: Option<&str>,
    pg_version: Option<u64>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "neon", api_base_override)?;
    let mut proj_obj = serde_json::Map::new();
    if let Some(n) = name.map(str::trim).filter(|s| !s.is_empty()) {
        proj_obj.insert("name".into(), json!(n));
    }
    if let Some(r) = region_id.map(str::trim).filter(|s| !s.is_empty()) {
        proj_obj.insert("region_id".into(), json!(r));
    }
    if let Some(v) = pg_version {
        proj_obj.insert("pg_version".into(), json!(v));
    }
    let resp = build_http_client(20)?
        .post(format!("{base}/projects"))
        .bearer_auth(&creds.access_token)
        .json(&json!({ "project": Value::Object(proj_obj) }))
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Neon create project returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn connect_cloudflare(
    db: &Database,
    api_token: &str,
    account_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let tok = api_token.trim();
    if tok.is_empty() {
        return Err(anyhow!("Cloudflare API token cannot be empty"));
    }
    let base = validate_connector_api_base("cloudflare", api_base_override)?;
    let client = build_http_client(15)?;
    let resp = client
        .get(format!("{base}/user/tokens/verify"))
        .bearer_auth(tok)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() || val.get("success").and_then(|v| v.as_bool()) == Some(false) {
        return Err(anyhow!("Cloudflare token verification failed (HTTP {}): {val}", st.as_u16()));
    }
    let mut resolved_account_id = account_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let mut account_name: Option<String> = None;
    if let Ok(acc_resp) = client.get(format!("{base}/accounts")).bearer_auth(tok).send().await {
        if acc_resp.status().is_success() {
            if let Ok(acc_val) = acc_resp.json::<Value>().await {
                if let Some(first) = acc_val.get("result").and_then(|r| r.as_array()).and_then(|a| a.first()) {
                    if resolved_account_id.is_none() {
                        resolved_account_id = first.get("id").and_then(|v| v.as_str()).map(String::from);
                    }
                    account_name = first.get("name").and_then(|v| v.as_str()).map(String::from);
                }
            }
        }
    }
    let creds = ConnectorCredentials {
        access_token: tok.to_string(),
        account_id: resolved_account_id.clone(),
        ..Default::default()
    };
    save_connector(
        db,
        "cloudflare",
        "api_key",
        "connected",
        account_name.as_deref().or(resolved_account_id.as_deref()),
        json!({ "verify": val.get("result"), "account_id": resolved_account_id, "account_name": account_name }),
        &[],
        api_base_override,
        &creds,
        None,
    )
}

pub async fn cloudflare_list_pages_and_workers(
    db: &Database,
    account_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "cloudflare", api_base_override)?;
    let aid = account_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(creds.account_id.as_deref())
        .ok_or_else(|| anyhow!("Cloudflare account_id is required"))?;
    let client = build_http_client(15)?;
    let pages_val: Value = client
        .get(format!("{base}/accounts/{aid}/pages/projects"))
        .bearer_auth(&creds.access_token)
        .send()
        .await?
        .json()
        .await
        .unwrap_or_else(|_| json!({}));
    let workers_val: Value = client
        .get(format!("{base}/accounts/{aid}/workers/scripts"))
        .bearer_auth(&creds.access_token)
        .send()
        .await?
        .json()
        .await
        .unwrap_or_else(|_| json!({}));
    Ok(json!({
        "account_id": aid,
        "pages_projects": pages_val.get("result").cloned().unwrap_or_else(|| json!([])),
        "workers_scripts": workers_val.get("result").cloned().unwrap_or_else(|| json!([])),
    }))
}

pub async fn cloudflare_purge_cache(
    db: &Database,
    zone_id: &str,
    purge_everything: bool,
    files: &[String],
    api_base_override: Option<&str>,
) -> Result<Value> {
    let (base, creds) = require_connector_base_and_token(db, "cloudflare", api_base_override)?;
    let body = if purge_everything || files.is_empty() {
        json!({ "purge_everything": true })
    } else {
        json!({ "files": files })
    };
    let resp = build_http_client(20)?
        .post(format!("{base}/zones/{}/purge_cache", zone_id.trim()))
        .bearer_auth(&creds.access_token)
        .json(&body)
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() {
        return Err(anyhow!("Cloudflare purge_cache returned HTTP {}: {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn connect_linear(
    db: &Database,
    api_key: &str,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let key = api_key.trim();
    if key.is_empty() {
        return Err(anyhow!("Linear API key cannot be empty"));
    }
    let base = validate_connector_api_base("linear", api_base_override)?;
    let resp = build_http_client(15)?
        .post(&base)
        .header(AUTHORIZATION, key)
        .header(CONTENT_TYPE, "application/json")
        .json(&json!({ "query": "query { viewer { id name email } }" }))
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() || val.get("errors").is_some() {
        return Err(anyhow!("Linear auth failed (HTTP {}): {val}", st.as_u16()));
    }
    let viewer = val.pointer("/data/viewer").cloned().unwrap_or_else(|| json!({}));
    let label = viewer
        .get("email")
        .or_else(|| viewer.get("name"))
        .and_then(|v| v.as_str())
        .map(String::from);
    let creds = ConnectorCredentials {
        access_token: key.to_string(),
        ..Default::default()
    };
    save_connector(
        db,
        "linear",
        "api_key",
        "connected",
        label.as_deref(),
        viewer,
        &[],
        api_base_override,
        &creds,
        None,
    )
}

pub async fn linear_list_assigned_issues(
    db: &Database,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "linear", api_base_override)?;
    let resp = build_http_client(15)?
        .post(&base)
        .header(AUTHORIZATION, &creds.access_token)
        .json(&json!({
            "query": "query { viewer { assignedIssues(first: 25) { nodes { id identifier title url state { id name } } } } }"
        }))
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() || val.get("errors").is_some() {
        return Err(anyhow!("Linear query failed (HTTP {}): {val}", st.as_u16()));
    }
    Ok(val
        .pointer("/data/viewer/assignedIssues/nodes")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default())
}

pub async fn linear_add_comment(
    db: &Database,
    issue_id: &str,
    body_text: &str,
    api_base_override: Option<&str>,
) -> Result<Value> {
    check_secret_write_payload(body_text)?;
    let (base, creds) = require_connector_base_and_token(db, "linear", api_base_override)?;
    let resp = build_http_client(15)?
        .post(&base)
        .header(AUTHORIZATION, &creds.access_token)
        .json(&json!({
            "query": "mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success comment { id } } }",
            "variables": { "issueId": issue_id.trim(), "body": body_text }
        }))
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() || val.get("errors").is_some() {
        return Err(anyhow!("Linear comment failed (HTTP {}): {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn linear_list_teams(
    db: &Database,
    api_base_override: Option<&str>,
) -> Result<Vec<Value>> {
    let (base, creds) = require_connector_base_and_token(db, "linear", api_base_override)?;
    let resp = build_http_client(15)?
        .post(&base)
        .header(AUTHORIZATION, &creds.access_token)
        .json(&json!({ "query": "query { teams(first: 25) { nodes { id name key } } }" }))
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() || val.get("errors").is_some() {
        return Err(anyhow!("Linear teams query failed (HTTP {}): {val}", st.as_u16()));
    }
    Ok(val
        .pointer("/data/teams/nodes")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default())
}

pub async fn linear_create_issue(
    db: &Database,
    team_id: &str,
    title: &str,
    description: Option<&str>,
    priority: Option<u64>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    check_secret_write_payload(title)?;
    if let Some(d) = description {
        check_secret_write_payload(d)?;
    }
    let resolved_team = if team_id.trim().is_empty() {
        let teams = linear_list_teams(db, api_base_override).await?;
        teams
            .first()
            .and_then(|t| t.get("id"))
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .ok_or_else(|| anyhow!("Linear team_id could not be resolved"))?
    } else {
        team_id.trim().to_string()
    };
    let (base, creds) = require_connector_base_and_token(db, "linear", api_base_override)?;
    let resp = build_http_client(15)?
        .post(&base)
        .header(AUTHORIZATION, &creds.access_token)
        .json(&json!({
            "query": "mutation($teamId: String!, $title: String!, $description: String, $priority: Int) { issueCreate(input: { teamId: $teamId, title: $title, description: $description, priority: $priority }) { success issue { id identifier title url } } }",
            "variables": {
                "teamId": resolved_team,
                "title": title.trim(),
                "description": description.unwrap_or(""),
                "priority": priority,
            }
        }))
        .send()
        .await?;
    let st = resp.status();
    let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
    if !st.is_success() || val.get("errors").is_some() {
        return Err(anyhow!("Linear issueCreate failed (HTTP {}): {val}", st.as_u16()));
    }
    Ok(val)
}

pub async fn connect_webhook_or_bot(
    db: &Database,
    provider: &str,
    webhook_url: Option<&str>,
    bot_token: Option<&str>,
    channel_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let norm = normalize_provider_id(provider)?;
    if norm != "slack" && norm != "discord" {
        return Err(anyhow!("Webhook/bot connect only supports slack or discord"));
    }

    if let Some(wh) = webhook_url.map(str::trim).filter(|s| !s.is_empty()) {
        let valid_wh = validate_webhook_url(&norm, wh)?;
        let creds = ConnectorCredentials {
            webhook_url: Some(valid_wh.clone()),
            channel_id: channel_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            ..Default::default()
        };
        let host_label = url::Url::parse(&valid_wh)
            .ok()
            .and_then(|u| u.host_str().map(String::from))
            .unwrap_or_else(|| norm.clone());
        return save_connector(
            db,
            &norm,
            "webhook",
            "connected",
            Some(&format!("{norm} webhook ({host_label})")),
            json!({ "mode": "webhook", "channel_id": creds.channel_id }),
            &[],
            api_base_override,
            &creds,
            None,
        );
    }

    let tok = bot_token
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("Provide either webhook_url or bot_token for {norm}"))?;
    let base = validate_connector_api_base(&norm, api_base_override)?;
    let client = build_http_client(15)?;
    let (label, meta) = if norm == "slack" {
        let resp = client
            .post(format!("{base}/auth.test"))
            .bearer_auth(tok)
            .send()
            .await?;
        let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
        if val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            return Err(anyhow!("Slack auth.test failed: {val}"));
        }
        let lbl = val
            .get("team")
            .and_then(|v| v.as_str())
            .map(String::from);
        (lbl, val)
    } else {
        let resp = client
            .get(format!("{base}/users/@me"))
            .header(AUTHORIZATION, format!("Bot {tok}"))
            .send()
            .await?;
        let st = resp.status();
        let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
        if !st.is_success() {
            return Err(anyhow!("Discord auth failed (HTTP {}): {val}", st.as_u16()));
        }
        let lbl = val
            .get("username")
            .and_then(|v| v.as_str())
            .map(String::from);
        (lbl, val)
    };

    let creds = ConnectorCredentials {
        access_token: tok.to_string(),
        channel_id: channel_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        ..Default::default()
    };
    save_connector(
        db,
        &norm,
        "bot_token",
        "connected",
        label.as_deref(),
        meta,
        &[],
        api_base_override,
        &creds,
        None,
    )
}

pub async fn send_notification_message(
    db: &Database,
    provider: &str,
    text: &str,
    channel_id: Option<&str>,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let norm = normalize_provider_id(provider)?;
    if norm != "slack" && norm != "discord" {
        return Err(anyhow!("Notification dispatch only supports slack or discord"));
    }
    check_secret_write_payload(text)?;
    let known = collect_all_connector_secrets(db);
    let safe_text = redact_sensitive_text(text, &known);

    let (base, creds) = require_connector_base_and_token(db, &norm, api_base_override)?;
    let client = build_http_client(15)?;

    if let Some(ref wh) = creds.webhook_url {
        let valid_wh = validate_webhook_url(&norm, wh)?;
        let body = if norm == "slack" {
            json!({ "text": safe_text })
        } else {
            json!({ "content": safe_text })
        };
        let resp = client.post(valid_wh).json(&body).send().await?;
        let st = resp.status();
        if !st.is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("{norm} webhook returned HTTP {}: {txt}", st.as_u16()));
        }
        return Ok(json!({ "ok": true, "provider": norm, "mode": "webhook" }));
    }

    let target_ch = channel_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(creds.channel_id.as_deref())
        .ok_or_else(|| anyhow!("channel_id is required for {norm} bot_token delivery"))?;

    if norm == "slack" {
        let resp = client
            .post(format!("{base}/chat.postMessage"))
            .bearer_auth(&creds.access_token)
            .json(&json!({ "channel": target_ch, "text": safe_text }))
            .send()
            .await?;
        let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
        if val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
            return Err(anyhow!("Slack chat.postMessage failed: {val}"));
        }
        Ok(val)
    } else {
        let resp = client
            .post(format!("{base}/channels/{target_ch}/messages"))
            .header(AUTHORIZATION, format!("Bot {}", creds.access_token))
            .json(&json!({ "content": safe_text }))
            .send()
            .await?;
        let st = resp.status();
        let val: Value = resp.json().await.unwrap_or_else(|_| json!({}));
        if !st.is_success() {
            return Err(anyhow!("Discord message failed (HTTP {}): {val}", st.as_u16()));
        }
        Ok(val)
    }
}

pub async fn test_connector(
    db: &Database,
    provider_or_id: &str,
    api_base_override: Option<&str>,
) -> Result<ConnectorRecord> {
    let rec = get_connector(db, provider_or_id)?
        .ok_or_else(|| anyhow!("Connector '{provider_or_id}' not found"))?;
    let Some(creds) = load_connector_credentials(db, &rec.id) else {
        return update_connector_check_status(
            db,
            &rec.id,
            "error",
            None,
            None,
            Some("Credentials missing or could not be decrypted"),
        );
    };
    let eff_base = api_base_override.or(rec.api_base_url.as_deref());
    let outcome: Result<ConnectorRecord> = match rec.provider.as_str() {
        "github" => connect_github_with_mode(db, &creds.access_token, &rec.auth_mode, &rec.scopes, eff_base).await,
        "render" => connect_render(db, &creds.access_token, eff_base).await,
        "vercel" => connect_vercel(db, &creds.access_token, creds.team_id.as_deref(), creds.extra.clone(), eff_base).await,
        "supabase" => connect_supabase(db, &creds.access_token, eff_base).await,
        "neon" => connect_neon(db, &creds.access_token, eff_base).await,
        "cloudflare" => connect_cloudflare(db, &creds.access_token, creds.account_id.as_deref(), eff_base).await,
        "linear" => connect_linear(db, &creds.access_token, eff_base).await,
        "slack" | "discord" => {
            connect_webhook_or_bot(
                db,
                &rec.provider,
                creds.webhook_url.as_deref(),
                if creds.access_token.is_empty() { None } else { Some(creds.access_token.as_str()) },
                creds.channel_id.as_deref(),
                eff_base,
            )
            .await
        }
        other => Err(anyhow!("Unsupported connector provider: {other}")),
    };
    match outcome {
        Ok(updated) => Ok(updated),
        Err(err) => {
            let _ = update_connector_check_status(
                db,
                &rec.id,
                "error",
                None,
                None,
                Some(&err.to_string()),
            );
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        http::{HeaderMap, StatusCode},
        routing::{get, post},
        Json, Router,
    };
    use std::sync::{Arc as StdArc, Mutex as StdMutex};
    use tempfile::tempdir;

    #[test]
    fn ssrf_guard_allows_official_and_loopback_and_blocks_private_or_spoofed_hosts() {
        assert!(validate_connector_api_base("github", None).unwrap() == "https://api.github.com");
        assert!(validate_connector_api_base("github", Some("http://127.0.0.1:9000")).is_ok());
        assert!(validate_connector_api_base("render", Some("http://localhost:8080/v1")).is_ok());
        assert!(validate_connector_api_base("github", Some("https://evil.example.com")).is_err());
        assert!(validate_connector_api_base("github", Some("http://api.github.com")).is_err());
        assert!(validate_connector_api_base("vercel", Some("https://169.254.169.254/latest")).is_err());
        assert!(validate_connector_api_base("neon", Some("https://10.0.0.5/api")).is_err());
        assert!(validate_connector_api_base("github", Some("https://user:pass@api.github.com")).is_err());

        assert!(validate_webhook_url("slack", "https://hooks.slack.com/services/T0/B0/X").is_ok());
        assert!(validate_webhook_url("slack", "http://127.0.0.1:4000/hook").is_ok());
        assert!(validate_webhook_url("slack", "https://evil.com/hook").is_err());
        assert!(validate_webhook_url("discord", "https://discord.com/api/webhooks/1/2").is_ok());
    }

    #[tokio::test]
    async fn github_device_flow_pat_commit_leak_block_bare_push_askpass_and_redaction() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        let captured_pr: StdArc<StdMutex<Option<Value>>> = StdArc::new(StdMutex::new(None));
        let captured_pr_clone = captured_pr.clone();
        let poll_calls = StdArc::new(std::sync::atomic::AtomicUsize::new(0));
        let poll_calls_clone = poll_calls.clone();

        let mock_gh = Router::new()
            .route(
                "/login/device/code",
                post(|| async {
                    Json(json!({
                        "device_code": "dev_code_123",
                        "user_code": "ABCD-1234",
                        "verification_uri": "https://github.com/login/device",
                        "expires_in": 900,
                        "interval": 5
                    }))
                }),
            )
            .route(
                "/login/oauth/access_token",
                post(move || {
                    let c = poll_calls_clone.fetch_add(1, Ordering::SeqCst);
                    async move {
                        if c == 0 {
                            Json(json!({ "error": "authorization_pending" }))
                        } else {
                            Json(json!({
                                "access_token": "gho_mockdeviceflowtoken999999",
                                "scope": "repo read:user",
                                "token_type": "bearer"
                            }))
                        }
                    }
                }),
            )
            .route(
                "/user",
                get(|headers: HeaderMap| async move {
                    let auth = headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth == "Bearer gho_mockdeviceflowtoken999999"
                        || auth == "Bearer ghp_mockpat1234567890abcdef"
                    {
                        (
                            StatusCode::OK,
                            [("x-oauth-scopes", "repo, read:user")],
                            Json(json!({ "id": 77, "login": "kai-dev", "name": "Kai" })),
                        )
                    } else {
                        (
                            StatusCode::UNAUTHORIZED,
                            [("x-oauth-scopes", "")],
                            Json(json!({ "message": "Bad credentials" })),
                        )
                    }
                }),
            )
            .route(
                "/user/repos",
                get(|| async {
                    Json(json!([{ "id": 1, "full_name": "kai-dev/studio-demo", "private": true }]))
                }),
            )
            .route(
                "/repos/kai-dev/studio-demo/pulls",
                post(move |Json(body): Json<Value>| {
                    let slot = captured_pr_clone.clone();
                    async move {
                        *slot.lock().unwrap() = Some(body.clone());
                        Json(json!({ "number": 42, "html_url": "https://github.com/kai-dev/studio-demo/pull/42", "title": body["title"] }))
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_gh).await;
        });
        let base = format!("http://{addr}");

        // 1. Device Flow start + pending + connected
        let start = github_device_flow_start("client_1", &[], Some(&base))
            .await
            .unwrap();
        assert_eq!(start.user_code, "ABCD-1234");
        let p1 = github_device_flow_poll(&db, "client_1", &start.device_code, Some(&base), Some(&base))
            .await
            .unwrap();
        assert_eq!(p1.status, "authorization_pending");
        let p2 = github_device_flow_poll(&db, "client_1", &start.device_code, Some(&base), Some(&base))
            .await
            .unwrap();
        assert_eq!(p2.status, "connected");
        assert_eq!(p2.connector.unwrap().account_label.as_deref(), Some("kai-dev"));

        // 2. PAT connect + DPAPI encrypted storage + diagnostics secret scrubbing
        let pat_rec = connect_github_pat(&db, "ghp_mockpat1234567890abcdef", Some(&base))
            .await
            .unwrap();
        assert_eq!(pat_rec.status, "connected");
        assert!(pat_rec.masked_preview.contains("..."));
        assert!(!pat_rec.masked_preview.contains("1234567890"));
        assert_eq!(
            load_connector_secret(&db, "github").as_deref(),
            Some("ghp_mockpat1234567890abcdef")
        );
        let scrubbed = redact_sensitive_text(
            "token=ghp_mockpat1234567890abcdef",
            &collect_all_connector_secrets(&db),
        );
        assert!(!scrubbed.contains("ghp_mockpat1234567890abcdef"));

        let repos = github_list_repos(&db, 1, 10, Some(&base)).await.unwrap();
        assert_eq!(repos[0]["full_name"], "kai-dev/studio-demo");

        // 3. Ephemeral loopback GIT_ASKPASS single-use nonce test
        let askpass = spawn_ephemeral_askpass_server("ghp_mockpat1234567890abcdef".into())
            .await
            .unwrap();
        let script_path = askpass.script_path.clone();
        assert!(script_path.exists());
        let script_txt = std::fs::read_to_string(&script_path).unwrap();
        assert!(
            !script_txt.contains("ghp_mockpat"),
            "Askpass script on disk must NEVER contain the PAT"
        );
        // Simulate git invoking GIT_ASKPASS for Username then Password, and check replay fails
        let run_askpass = |prompt: &str| {
            let sp = script_path.clone();
            let p_str = prompt.to_string();
            async move {
                if cfg!(windows) {
                    let mut c = tokio::process::Command::new("cmd");
                    c.args(["/C", &sp.to_string_lossy(), &p_str]);
                    #[cfg(windows)]
                    c.creation_flags(0x0800_0000);
                    c.output().await.unwrap()
                } else {
                    tokio::process::Command::new(&sp)
                        .arg(&p_str)
                        .output()
                        .await
                        .unwrap()
                }
            }
        };
        let u_out = run_askpass("Username for 'https://github.com': ").await;
        assert!(u_out.status.success());
        assert_eq!(String::from_utf8_lossy(&u_out.stdout).trim(), "x-access-token");

        let p_out = run_askpass("Password for 'https://x-access-token@github.com': ").await;
        assert!(p_out.status.success());
        assert_eq!(
            String::from_utf8_lossy(&p_out.stdout).trim(),
            "ghp_mockpat1234567890abcdef"
        );

        let replay_out = run_askpass("Password for 'https://x-access-token@github.com': ").await;
        assert!(!replay_out.status.success(), "Single-use password nonce must reject replay");
        drop(askpass);
        assert!(!script_path.exists(), "Temp askpass script must be deleted on drop");

        // 4. Local bare git repo + work repo commit/leak-block/push + PR creation
        let bare_dir = dir.path().join("origin.git");
        let work_dir = dir.path().join("work");
        std::fs::create_dir_all(&bare_dir).unwrap();
        std::fs::create_dir_all(&work_dir).unwrap();
        assert!(
            std::process::Command::new("git")
                .args(["init", "--bare"])
                .current_dir(&bare_dir)
                .status()
                .unwrap()
                .success()
        );
        assert!(
            std::process::Command::new("git")
                .args(["init", "-b", "main"])
                .current_dir(&work_dir)
                .status()
                .unwrap()
                .success()
        );
        std::process::Command::new("git")
            .args(["config", "user.email", "kai@example.com"])
            .current_dir(&work_dir)
            .status()
            .unwrap();
        std::process::Command::new("git")
            .args(["config", "user.name", "Kai"])
            .current_dir(&work_dir)
            .status()
            .unwrap();
        std::process::Command::new("git")
            .args(["remote", "add", "origin", &bare_dir.to_string_lossy()])
            .current_dir(&work_dir)
            .status()
            .unwrap();

        std::fs::write(work_dir.join("README.md"), "# Studio Demo\n").unwrap();
        let commit_res = github_commit(&work_dir, "chore: initial commit", None, true).unwrap();
        assert_eq!(commit_res["ok"], true);
        assert_eq!(commit_res["pushed"], false);

        // Push clean repo to local bare repo
        let push_ok = github_push(&db, &work_dir, Some("origin"), Some("main"), true)
            .await
            .unwrap();
        assert_eq!(push_ok["ok"], true);

        // Verify .git/config does NOT contain any PAT
        let git_cfg = std::fs::read_to_string(work_dir.join(".git/config")).unwrap();
        assert!(!git_cfg.contains("ghp_mockpat"));

        // Verify bare repo actually received the commit
        let log_out = std::process::Command::new("git")
            .args(["log", "--oneline", "main"])
            .current_dir(&bare_dir)
            .output()
            .unwrap();
        assert!(String::from_utf8_lossy(&log_out.stdout).contains("initial commit"));

        // Now write a hardcoded secret -> both github_commit and github_push MUST block!
        std::fs::write(
            work_dir.join("leak.ts"),
            "export const key = 'sk_live_TESTSECRET9876543210';\n",
        )
        .unwrap();
        assert!(github_commit(&work_dir, "bad", None, true).is_err());
        assert!(
            github_push(&db, &work_dir, Some("origin"), Some("main"), false)
                .await
                .is_err()
        );
        std::fs::remove_file(work_dir.join("leak.ts")).unwrap();

        // PR creation via mock API
        let pr = github_create_pr(
            &db,
            &work_dir,
            Some("kai-dev"),
            Some("studio-demo"),
            "feat: wave 2a",
            "main",
            "develop",
            Some("Automated PR"),
            false,
            Some(&base),
        )
        .await
        .unwrap();
        assert_eq!(pr["number"], 42);
        assert_eq!(captured_pr.lock().unwrap().as_ref().unwrap()["title"], "feat: wave 2a");
    }

    #[tokio::test]
    async fn render_vercel_and_companion_connectors_work_with_local_axum_mocks() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let ws = dir.path().join("app");
        std::fs::create_dir_all(ws.join(".vercel")).unwrap();
        std::fs::write(
            ws.join("render.yaml"),
            "services:\n  - type: web\n    name: studio-api\n    runtime: node\n",
        )
        .unwrap();
        std::fs::write(
            ws.join(".vercel/project.json"),
            r#"{"projectId":"prj_123","orgId":"team_456","projectName":"studio-web"}"#,
        )
        .unwrap();

        let detected = auto_detect_workspace_bindings(&ws);
        assert_eq!(detected["render"]["services"][0]["name"], "studio-api");
        assert_eq!(detected["vercel"]["project_id"], "prj_123");

        let app = Router::new()
            // Render mocks
            .route(
                "/owners",
                get(|| async { Json(json!([{ "owner": { "id": "own_1", "email": "ops@studio.test" } }])) }),
            )
            .route(
                "/services",
                get(|| async { Json(json!([{ "service": { "id": "srv_1", "name": "studio-api" } }])) }),
            )
            .route(
                "/services/srv_1/env-vars",
                get(|| async {
                    Json(json!([{ "envVar": { "key": "DATABASE_URL", "value": "postgres://user:supersecret@db.host/app" } }]))
                })
                .put(|| async { Json(json!([])) }),
            )
            .route(
                "/services/srv_1/deploys",
                post(|| async { Json(json!({ "id": "dep_r1", "status": "created" })) }),
            )
            // Vercel mocks
            .route(
                "/v2/user",
                get(|| async { Json(json!({ "user": { "id": "u_1", "email": "kai@vercel.test" } })) }),
            )
            .route(
                "/v2/teams",
                get(|| async { Json(json!({ "teams": [{ "id": "team_456", "slug": "studio" }] })) }),
            )
            .route(
                "/v9/projects",
                get(|| async { Json(json!({ "projects": [{ "id": "prj_123", "name": "studio-web" }] })) }),
            )
            .route(
                "/v13/deployments",
                post(|| async { Json(json!({ "id": "dpl_v1", "url": "studio-web-abc.vercel.app" })) }),
            )
            // Supabase mocks
            .route(
                "/projects",
                get(|| async {
                    Json(json!([{ "id": "supa_1", "name": "prod-db" }]))
                }),
            )
            .route(
                "/projects/supa_1/api-keys",
                get(|| async {
                    Json(json!([{ "name": "anon", "api_key": "sb_anon_secret_value_123456" }]))
                }),
            )
            // Cloudflare mocks
            .route(
                "/user/tokens/verify",
                get(|| async { Json(json!({ "success": true, "result": { "status": "active" } })) }),
            )
            .route(
                "/accounts",
                get(|| async { Json(json!({ "result": [{ "id": "cf_acc_1", "name": "Kai CF" }] })) }),
            )
            // Linear GraphQL mock
            .route(
                "/graphql",
                post(|Json(body): Json<Value>| async move {
                    let q = body.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    if q.contains("assignedIssues") {
                        Json(json!({ "data": { "viewer": { "assignedIssues": { "nodes": [{ "id": "iss_1", "identifier": "GEM-12", "title": "Fix connectors" }] } } } }))
                    } else if q.contains("commentCreate") {
                        Json(json!({ "data": { "commentCreate": { "success": true, "comment": { "id": "cmt_1" } } } }))
                    } else {
                        Json(json!({ "data": { "viewer": { "id": "lin_1", "name": "Kai", "email": "kai@linear.test" } } }))
                    }
                }),
            )
            // Slack / Discord webhook mock
            .route(
                "/hook",
                post(|Json(body): Json<Value>| async move {
                    let txt = body.get("text").or_else(|| body.get("content")).and_then(|v| v.as_str()).unwrap_or("");
                    if txt.contains("sk_live_") {
                        (StatusCode::BAD_REQUEST, Json(json!({ "error": "leaked" })))
                    } else {
                        (StatusCode::OK, Json(json!({ "ok": true })))
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://{addr}");

        // Render flow + masked env vars
        let r_conn = connect_render(&db, "rnd_apikey_1234567890", Some(&base))
            .await
            .unwrap();
        assert_eq!(r_conn.account_label.as_deref(), Some("ops@studio.test"));
        assert_eq!(render_list_services(&db, Some(&base)).await.unwrap().len(), 1);
        let envs = render_list_env_vars_masked(&db, "srv_1", Some(&base))
            .await
            .unwrap();
        assert_eq!(envs[0]["key"], "DATABASE_URL");
        assert!(!envs[0]["masked_value"].as_str().unwrap().contains("supersecret"));
        let r_dep = trigger_render_deploy(&db, "srv_1", false, Some(&base))
            .await
            .unwrap();
        assert_eq!(r_dep["id"], "dep_r1");
        let r_sync = sync_render_env_vars(
            &db,
            "srv_1",
            &[("PORT".into(), "43111".into())],
            Some(&base),
        )
        .await
        .unwrap();
        assert_eq!(r_sync["ok"], true);

        // Vercel flow + workspace binding
        let v_conn = connect_vercel(&db, "vrc_token_1234567890", Some("team_456"), None, Some(&base))
            .await
            .unwrap();
        assert_eq!(v_conn.account_label.as_deref(), Some("kai@vercel.test"));
        let binding = upsert_workspace_binding(
            &db,
            &ws.to_string_lossy(),
            &v_conn.id,
            "prj_123",
            "studio-web",
            json!({ "team_id": "team_456" }),
        )
        .unwrap();
        assert_eq!(binding.target_id, "prj_123");
        assert_eq!(
            list_workspace_bindings(&db, &ws.to_string_lossy()).unwrap().len(),
            1
        );
        let v_dep = trigger_vercel_deploy(&db, "studio-web", Some("preview"), None, None, Some(&base))
            .await
            .unwrap();
        assert_eq!(v_dep["id"], "dpl_v1");

        // Supabase + vault import
        let s_conn = connect_supabase(&db, "sbp_token_1234567890", Some(&base))
            .await
            .unwrap();
        assert_eq!(s_conn.status, "connected");
        let s_imp = supabase_import_keys_to_vault(&db, &ws.to_string_lossy(), "supa_1", Some(&base))
            .await
            .unwrap();
        assert_eq!(s_imp["imported"][0]["key_name"], "SUPABASE_ANON_KEY");

        // Cloudflare + Linear + Slack webhook
        let cf_conn = connect_cloudflare(&db, "cf_token_1234567890", None, Some(&base))
            .await
            .unwrap();
        assert_eq!(cf_conn.account_label.as_deref(), Some("Kai CF"));

        let lin_conn = connect_linear(&db, "lin_api_1234567890", Some(&format!("{base}/graphql")))
            .await
            .unwrap();
        assert_eq!(lin_conn.account_label.as_deref(), Some("kai@linear.test"));
        let issues = linear_list_assigned_issues(&db, Some(&format!("{base}/graphql")))
            .await
            .unwrap();
        assert_eq!(issues[0]["identifier"], "GEM-12");

        let sl_conn = connect_webhook_or_bot(
            &db,
            "slack",
            Some(&format!("{base}/hook")),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(sl_conn.auth_mode, "webhook");
        assert!(send_notification_message(&db, "slack", "Deploy succeeded!", None, None).await.is_ok());
        assert!(send_notification_message(&db, "slack", "sk_live_secret123456789", None, None).await.is_err());

        // Test connection re-probe + disconnect cleanup
        let tested = test_connector(&db, "render", None).await.unwrap();
        assert_eq!(tested.status, "connected");
        assert!(disconnect_connector(&db, "vercel").unwrap());
        assert!(list_workspace_bindings(&db, &ws.to_string_lossy()).unwrap().is_empty());
    }

    #[tokio::test]
    async fn github_init_push_and_render_vercel_neon_linear_creation_work_with_mocks() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        let bare_remote = dir.path().join("auto_remote.git");
        let work_dir = dir.path().join("fresh-app");
        std::fs::create_dir_all(&bare_remote).unwrap();
        std::fs::create_dir_all(&work_dir).unwrap();
        std::fs::write(work_dir.join("index.js"), "console.log('ready');\n").unwrap();
        assert!(std::process::Command::new("git")
            .args(["init", "--bare"])
            .current_dir(&bare_remote)
            .output()
            .unwrap()
            .status
            .success());

        let bare_url = bare_remote.to_string_lossy().replace('\\', "/");
        let app = Router::new()
            .route("/user", get(|| async { Json(json!({ "login": "kai-dev" })) }))
            .route(
                "/user/repos",
                post(move |Json(body): Json<Value>| {
                    let u = bare_url.clone();
                    async move {
                        Json(json!({
                            "id": 991,
                            "name": body["name"],
                            "full_name": format!("kai-dev/{}", body["name"].as_str().unwrap_or("app")),
                            "html_url": format!("https://github.com/kai-dev/{}", body["name"].as_str().unwrap_or("app")),
                            "clone_url": u,
                            "private": body["private"],
                            "default_branch": "main",
                        }))
                    }
                }),
            )
            .route(
                "/owners",
                get(|| async { Json(json!([{ "owner": { "id": "own_99", "email": "kai@render.test" } }])) }),
            )
            .route(
                "/services",
                post(|Json(body): Json<Value>| async move {
                    Json(json!({ "service": { "id": "srv_new_1", "name": body["name"], "ownerId": body["ownerId"], "type": body["type"] } }))
                }),
            )
            .route(
                "/services/srv_new_1/env-vars/NODE_ENV",
                axum::routing::put(|Json(body): Json<Value>| async move {
                    Json(json!({ "envVar": { "key": "NODE_ENV", "value": body["value"] } }))
                }),
            )
            .route("/services/srv_new_1/suspend", post(|| async { StatusCode::ACCEPTED }))
            .route("/services/srv_new_1/resume", post(|| async { StatusCode::ACCEPTED }))
            .route(
                "/postgres",
                get(|| async { Json(json!([{ "postgres": { "id": "pg_1", "name": "studio-db" } }])) })
                    .post(|Json(body): Json<Value>| async move {
                        Json(json!({ "id": "pg_new_1", "name": body["name"], "ownerId": body["ownerId"], "plan": body["plan"] }))
                    }),
            )
            .route(
                "/postgres/pg_new_1/connection-info",
                get(|| async {
                    Json(json!({
                        "externalConnectionString": "postgresql://user:secretpass@dpg-x.oregon-postgres.render.com/db",
                        "password": "secretpass"
                    }))
                }),
            )
            .route(
                "/key-value",
                get(|| async { Json(json!([{ "keyValue": { "id": "kv_1", "name": "cache" } }])) })
                    .post(|Json(body): Json<Value>| async move {
                        Json(json!({ "id": "kv_new_1", "name": body["name"], "ownerId": body["ownerId"] }))
                    }),
            )
            .route(
                "/v10/projects",
                post(|Json(body): Json<Value>| async move { Json(json!({ "id": "prj_new_1", "name": body["name"] })) }),
            )
            .route(
                "/v2/user",
                get(|| async { Json(json!({ "user": { "id": "u_v1", "email": "kai@vercel.test" } })) }),
            )
            .route(
                "/projects",
                get(|| async { Json(json!({ "projects": [{ "id": "neon_1" }] })) })
                    .post(|Json(body): Json<Value>| async move {
                        Json(json!({ "project": { "id": "neon_new_1", "name": body["project"]["name"] } }))
                    }),
            )
            .route(
                "/graphql",
                post(|Json(body): Json<Value>| async move {
                    let q = body.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    if q.contains("teams") {
                        Json(json!({ "data": { "teams": { "nodes": [{ "id": "team_lin_1", "name": "Core", "key": "COR" }] } } }))
                    } else if q.contains("issueCreate") {
                        Json(json!({ "data": { "issueCreate": { "success": true, "issue": { "id": "iss_9", "identifier": "COR-9", "title": body["variables"]["title"] } } } }))
                    } else {
                        Json(json!({ "data": { "viewer": { "id": "lin_u1", "name": "Kai", "email": "kai@linear.test" } } }))
                    }
                }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://{addr}");

        connect_github_pat(&db, "ghp_init_push_token_123456", Some(&base))
            .await
            .unwrap();
        let ip = github_init_and_push(
            &db,
            &work_dir,
            Some("my-fresh-app"),
            Some("Created by Gemini Bots"),
            true,
            Some("main"),
            Some("feat: initial bootstrap"),
            None,
            Some(&base),
        )
        .await
        .unwrap();
        assert_eq!(ip["ok"], true);
        assert_eq!(ip["git_initialized"], true);
        assert_eq!(ip["repo_created"], true);
        assert_eq!(ip["branch"], "main");
        assert!(work_dir.join(".git").exists());

        connect_render(&db, "rnd_create_key_123456", Some(&base)).await.unwrap();
        let r_svc = render_create_service(
            &db,
            RenderCreateServiceSpec {
                service_type: Some("web_service".into()),
                name: "fresh-api".into(),
                repo: "https://github.com/kai-dev/my-fresh-app".into(),
                runtime: Some("node".into()),
                ..Default::default()
            },
            Some(&base),
        )
        .await
        .unwrap();
        assert_eq!(r_svc["service"]["id"], "srv_new_1");
        assert_eq!(r_svc["service"]["ownerId"], "own_99");

        let r_pg = render_create_postgres(&db, "fresh-pg", None, None, None, None, None, None, Some(&base))
            .await
            .unwrap();
        assert_eq!(r_pg["id"], "pg_new_1");
        assert_eq!(render_list_postgres(&db, Some(&base)).await.unwrap().len(), 1);

        let pg_conn = render_get_postgres_connection_info(&db, "pg_new_1", Some(&base))
            .await
            .unwrap();
        assert!(!pg_conn["externalConnectionString"].as_str().unwrap().contains("secretpass"));

        let r_kv = render_create_key_value(&db, "fresh-kv", None, None, None, None, Some(&base))
            .await
            .unwrap();
        assert_eq!(r_kv["id"], "kv_new_1");
        assert_eq!(render_list_key_value(&db, Some(&base)).await.unwrap().len(), 1);

        let up = render_upsert_env_var(&db, "srv_new_1", "NODE_ENV", "production", Some(&base))
            .await
            .unwrap();
        assert_eq!(up["key"], "NODE_ENV");
        assert_eq!(render_suspend_or_resume_service(&db, "srv_new_1", true, Some(&base)).await.unwrap()["action"], "suspend");
        assert_eq!(render_suspend_or_resume_service(&db, "srv_new_1", false, Some(&base)).await.unwrap()["action"], "resume");

        connect_vercel(&db, "vrc_create_123456", None, None, Some(&base)).await.unwrap();
        let vp = vercel_create_project(&db, "fresh-web", Some("vite"), None, None, None, None, None, Some(&base))
            .await
            .unwrap();
        assert_eq!(vp["id"], "prj_new_1");

        connect_neon(&db, "neon_create_123456", Some(&base)).await.unwrap();
        let np = neon_create_project(&db, Some("fresh-neon"), None, Some(16), Some(&base))
            .await
            .unwrap();
        assert_eq!(np["project"]["id"], "neon_new_1");

        connect_linear(&db, "lin_create_123456", Some(&format!("{base}/graphql")))
            .await
            .unwrap();
        let iss = linear_create_issue(
            &db,
            "",
            "Ship v1.0.4",
            Some("Include connectors"),
            Some(2),
            Some(&format!("{base}/graphql")),
        )
        .await
        .unwrap();
        assert_eq!(iss["data"]["issueCreate"]["issue"]["identifier"], "COR-9");
    }
}
