use crate::db::Database;
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use regex::Regex;
use reqwest::Method;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::net::IpAddr;
use std::path::Path;
use std::time::{Duration, Instant};
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredHttpEndpoint {
    pub method: String,
    pub path: String,
    pub framework: String,
    pub file: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpRequestInput {
    pub workspace_root: Option<String>,
    pub method: Option<String>,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub query: BTreeMap<String, String>,
    pub json_body: Option<Value>,
    pub body_text: Option<String>,
    #[serde(default)]
    pub confirmed: bool,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HttpHistoryItem {
    pub id: String,
    pub workspace_root: Option<String>,
    pub method: String,
    pub url: String,
    pub headers: Value,
    pub query: Value,
    pub body_text: Option<String>,
    pub status: Option<i64>,
    pub duration_ms: i64,
    pub response_headers: Value,
    pub response_preview: Option<String>,
    pub created_at: String,
}

pub fn scan_workspace_endpoints(workspace_root: &Path) -> Vec<DiscoveredHttpEndpoint> {
    let mut endpoints = Vec::new();
    let mut seen = HashSet::new();

    let re_express = Regex::new(
        r#"(?i)\b(?:app|router|fastify|server)\.(get|post|put|patch|delete|options|head|all)\s*\(\s*['"`]([^'"`]+)['"`]"#,
    )
    .ok();
    let re_axum = Regex::new(
        r#"\.route\s*\(\s*["']([^"']+)["']\s*,\s*([^\n]+)"#,
    )
    .ok();
    let re_fastapi = Regex::new(
        r#"(?i)@(?:app|router|bp)\.(get|post|put|patch|delete|route)\s*\(\s*["']([^"']+)["']"#,
    )
    .ok();
    let re_next_export = Regex::new(
        r#"export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b"#,
    )
    .ok();

    for entry in WalkDir::new(workspace_root)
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
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "rs" | "py") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        let rel = path
            .strip_prefix(workspace_root)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/");

        // Next.js App Router: app/api/**/route.ts or src/app/api/**/route.ts
        let is_next_app_route = (rel.starts_with("app/api/") || rel.starts_with("src/app/api/"))
            && (rel.ends_with("/route.ts")
                || rel.ends_with("/route.js")
                || rel.ends_with("/route.tsx"));
        if is_next_app_route {
            let route_path = rel
                .trim_start_matches("src/")
                .trim_start_matches("app")
                .trim_end_matches("/route.ts")
                .trim_end_matches("/route.tsx")
                .trim_end_matches("/route.js");
            let api_path = if route_path.is_empty() { "/api" } else { route_path };
            if let Some(ref re) = re_next_export {
                for (line_idx, line) in text.lines().enumerate() {
                    if let Some(c) = re.captures(line) {
                        let method = c[1].to_ascii_uppercase();
                        let key = format!("{method}:{api_path}:{rel}");
                        if seen.insert(key) {
                            endpoints.push(DiscoveredHttpEndpoint {
                                method,
                                path: api_path.to_string(),
                                framework: "nextjs".into(),
                                file: rel.clone(),
                                line: line_idx + 1,
                            });
                        }
                    }
                }
            }
        } else if (rel.starts_with("pages/api/") || rel.starts_with("src/pages/api/"))
            && matches!(ext.as_str(), "ts" | "js")
        {
            let p = rel
                .trim_start_matches("src/")
                .trim_start_matches("pages")
                .trim_end_matches(".ts")
                .trim_end_matches(".js")
                .trim_end_matches("/index");
            let key = format!("ANY:{p}:{rel}");
            if seen.insert(key) {
                endpoints.push(DiscoveredHttpEndpoint {
                    method: "ANY".into(),
                    path: p.to_string(),
                    framework: "nextjs".into(),
                    file: rel.clone(),
                    line: 1,
                });
            }
        }

        let text_lines: Vec<&str> = text.lines().collect();
        for (idx, line) in text_lines.iter().enumerate() {
            if matches!(ext.as_str(), "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs") {
                if let Some(ref re) = re_express {
                    for c in re.captures_iter(line) {
                        let method = c[1].to_ascii_uppercase();
                        let route = c[2].to_string();
                        let key = format!("{method}:{route}:{rel}");
                        if seen.insert(key) {
                            endpoints.push(DiscoveredHttpEndpoint {
                                method,
                                path: route,
                                framework: "express".into(),
                                file: rel.clone(),
                                line: idx + 1,
                            });
                        }
                    }
                }
            }
            if ext == "rs" {
                if let Some(ref re) = re_axum {
                    for c in re.captures_iter(line) {
                        let route = c[1].to_string();
                        let mut combined_handlers = c[2].split(';').next().unwrap_or("").to_string();
                        if let Some(next_line) = text_lines.get(idx + 1) {
                            if !combined_handlers.contains(';') {
                                combined_handlers.push(' ');
                                combined_handlers.push_str(next_line.split(';').next().unwrap_or(""));
                            }
                        }
                        let handlers = combined_handlers
                            .split(".route(")
                            .next()
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        let mut matched_any = false;
                        for verb in ["get", "post", "put", "patch", "delete", "head", "options"] {
                            if handlers.contains(&format!("{verb}(")) {
                                matched_any = true;
                                let method = verb.to_ascii_uppercase();
                                let key = format!("{method}:{route}:{rel}");
                                if seen.insert(key) {
                                    endpoints.push(DiscoveredHttpEndpoint {
                                        method,
                                        path: route.clone(),
                                        framework: "axum".into(),
                                        file: rel.clone(),
                                        line: idx + 1,
                                    });
                                }
                            }
                        }
                        if !matched_any {
                            let key = format!("GET:{route}:{rel}");
                            if seen.insert(key) {
                                endpoints.push(DiscoveredHttpEndpoint {
                                    method: "GET".into(),
                                    path: route,
                                    framework: "axum".into(),
                                    file: rel.clone(),
                                    line: idx + 1,
                                });
                            }
                        }
                    }
                }
            }
            if ext == "py" {
                if let Some(ref re) = re_fastapi {
                    for c in re.captures_iter(line) {
                        let raw_m = c[1].to_ascii_uppercase();
                        let method = if raw_m == "ROUTE" { "ANY".into() } else { raw_m };
                        let route = c[2].to_string();
                        let key = format!("{method}:{route}:{rel}");
                        if seen.insert(key) {
                            endpoints.push(DiscoveredHttpEndpoint {
                                method,
                                path: route,
                                framework: "fastapi".into(),
                                file: rel.clone(),
                                line: idx + 1,
                            });
                        }
                    }
                }
            }
        }
        if endpoints.len() >= 250 {
            break;
        }
    }

    endpoints.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.method.cmp(&b.method)));
    endpoints
}

fn is_cloud_metadata_or_forbidden_ip(ip: IpAddr, allow_private_lan: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_link_local() || v4.is_unspecified() || v4.is_broadcast() || v4.is_multicast() {
                return true;
            }
            if v4.is_loopback() {
                return false;
            }
            if !allow_private_lan
                && (v4.is_private()
                    || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000))
            {
                return true;
            }
            false
        }
        IpAddr::V6(v6) => {
            if let Some(mapped_v4) = v6.to_ipv4_mapped() {
                return is_cloud_metadata_or_forbidden_ip(IpAddr::V4(mapped_v4), allow_private_lan);
            }
            if v6.is_unspecified() || v6.is_multicast() || ((v6.segments()[0] & 0xffc0) == 0xfe80) {
                return true;
            }
            if v6.is_loopback() {
                return false;
            }
            if !allow_private_lan && ((v6.segments()[0] & 0xfe00) == 0xfc00) {
                return true;
            }
            false
        }
    }
}

pub fn validate_http_tester_url(raw_url: &str, confirmed: bool) -> Result<url::Url> {
    let parsed = url::Url::parse(raw_url.trim()).context("Invalid HTTP request URL")?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(anyhow!("Only http:// and https:// URLs are permitted"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("Missing hostname in URL"))?
        .to_ascii_lowercase();

    let host_unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    let is_localhost = host_unbracketed == "localhost"
        || host_unbracketed == "127.0.0.1"
        || host_unbracketed == "::1";

    if host_unbracketed == "169.254.169.254"
        || host_unbracketed == "metadata.google.internal"
        || host_unbracketed == "metadata.goog"
        || host_unbracketed.starts_with("169.254.")
    {
        return Err(anyhow!(
            "Security guard: blocked cloud metadata / link-local IP target ({host})"
        ));
    }

    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        if is_cloud_metadata_or_forbidden_ip(ip, confirmed) {
            return Err(anyhow!("Security guard: blocked non-public IP target ({ip})"));
        }
    }

    if scheme == "http" && !is_localhost && !confirmed {
        return Err(anyhow!(
            "Plain remote HTTP requires explicit confirmation (confirmed: true); use HTTPS or localhost"
        ));
    }

    Ok(parsed)
}

fn redact_headers_for_history(headers: &BTreeMap<String, String>) -> Value {
    let mut map = serde_json::Map::new();
    for (k, v) in headers {
        let kl = k.to_ascii_lowercase();
        if matches!(
            kl.as_str(),
            "authorization" | "cookie" | "set-cookie" | "x-api-key" | "proxy-authorization"
        ) {
            map.insert(k.clone(), json!("[REDACTED]"));
        } else {
            map.insert(k.clone(), json!(v));
        }
    }
    Value::Object(map)
}

pub async fn execute_http_request(db: &Database, input: HttpRequestInput) -> Result<Value> {
    let parsed = validate_http_tester_url(&input.url, input.confirmed)?;
    let method_str = input
        .method
        .as_deref()
        .unwrap_or("GET")
        .trim()
        .to_ascii_uppercase();
    let method = Method::from_bytes(method_str.as_bytes())
        .with_context(|| format!("Unsupported HTTP method: {method_str}"))?;
    if !matches!(
        method_str.as_str(),
        "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
    ) {
        return Err(anyhow!("Unsupported HTTP method: {method_str}"));
    }

    if let Some(host) = parsed.host_str() {
        let unbracketed = host.trim_start_matches('[').trim_end_matches(']');
        if unbracketed != "localhost" && unbracketed != "127.0.0.1" && unbracketed != "::1" {
            let port = parsed.port_or_known_default().unwrap_or(443);
            if let Ok(addrs) = tokio::net::lookup_host((unbracketed, port)).await {
                for a in addrs {
                    if is_cloud_metadata_or_forbidden_ip(a.ip(), input.confirmed) {
                        return Err(anyhow!(
                            "Security guard: DNS resolved to blocked IP ({})",
                            a.ip()
                        ));
                    }
                }
            }
        }
    }

    let initial_host = parsed
        .host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let initial_is_local =
        initial_host == "localhost" || initial_host == "127.0.0.1" || initial_host == "::1";
    let timeout_ms = input.timeout_ms.unwrap_or(20_000).clamp(1000, 60_000);
    let confirmed_flag = input.confirmed;
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error(anyhow!("Too many redirects"));
        }
        match validate_http_tester_url(attempt.url().as_str(), confirmed_flag) {
            Err(e) => attempt.error(e),
            Ok(redir_u) => {
                let rhost = redir_u
                    .host_str()
                    .unwrap_or("")
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .to_ascii_lowercase();
                let redir_is_local = rhost == "localhost" || rhost == "127.0.0.1" || rhost == "::1";
                if !initial_is_local && redir_is_local {
                    attempt.error(anyhow!(
                        "Security guard: blocked remote redirect to localhost ({rhost})"
                    ))
                } else {
                    attempt.follow()
                }
            }
        }
    });
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_millis(timeout_ms))
        .redirect(redirect_policy)
        .build()?;

    let mut req = client.request(method, parsed.clone());
    if !input.query.is_empty() {
        req = req.query(&input.query);
    }
    for (k, v) in &input.headers {
        if !k.eq_ignore_ascii_case("host") {
            req = req.header(k, v);
        }
    }
    if let Some(ref jb) = input.json_body {
        req = req.json(jb);
    } else if let Some(ref bt) = input.body_text {
        req = req.body(bt.clone());
    }

    let started = Instant::now();
    let resp = req.send().await.context("HTTP request failed")?;
    let duration_ms = started.elapsed().as_millis() as i64;
    let status = resp.status().as_u16() as i64;
    let ok = resp.status().is_success();

    let mut resp_headers = serde_json::Map::new();
    for (k, v) in resp.headers() {
        if let Ok(vs) = v.to_str() {
            resp_headers.insert(k.to_string(), json!(vs));
        }
    }
    let resp_headers_val = Value::Object(resp_headers);

    let raw_body_text = resp.text().await.unwrap_or_default();
    let body_text = if !ok && crate::providers::is_blocked_html_or_waf_page(Some(status as u16), &raw_body_text) {
        crate::providers::summarize_html_or_http_error(Some(status as u16), &raw_body_text)
    } else {
        raw_body_text
    };
    let body_json: Option<Value> = serde_json::from_str(&body_text).ok();
    let preview: String = body_text.chars().take(12_000).collect();

    let id = format!("http_{}", uuid::Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let saved_body = input
        .body_text
        .clone()
        .or_else(|| input.json_body.as_ref().map(|v| v.to_string()));
    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO http_request_history(id, workspace_root, method, url, headers_json, query_json, body_text, status, duration_ms, response_headers_json, response_preview, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
            params![
                id,
                input.workspace_root,
                method_str,
                parsed.to_string(),
                redact_headers_for_history(&input.headers).to_string(),
                serde_json::to_string(&input.query).unwrap_or_else(|_| "{}".into()),
                saved_body,
                status,
                duration_ms,
                resp_headers_val.to_string(),
                preview,
                now
            ],
        )?;
    }

    Ok(json!({
        "id": id,
        "ok": ok,
        "method": method_str,
        "url": parsed.to_string(),
        "status": status,
        "duration_ms": duration_ms,
        "headers": resp_headers_val,
        "body_json": body_json,
        "body_text": body_text,
        "created_at": now,
    }))
}

pub fn list_http_history(
    db: &Database,
    workspace_root: Option<&str>,
    limit: usize,
) -> Result<Vec<HttpHistoryItem>> {
    let cap = limit.clamp(1, 200) as i64;
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut items = Vec::new();
    if let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn.prepare(
            "SELECT id, workspace_root, method, url, headers_json, query_json, body_text, status, duration_ms, response_headers_json, response_preview, created_at
             FROM http_request_history
             WHERE LOWER(COALESCE(workspace_root, '')) = LOWER(?1) OR workspace_root IS NULL
             ORDER BY created_at DESC, rowid DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![ws, cap], map_history_row)?;
        items.extend(rows.filter_map(Result::ok));
    } else {
        let mut stmt = conn.prepare(
            "SELECT id, workspace_root, method, url, headers_json, query_json, body_text, status, duration_ms, response_headers_json, response_preview, created_at
             FROM http_request_history
             ORDER BY created_at DESC, rowid DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![cap], map_history_row)?;
        items.extend(rows.filter_map(Result::ok));
    }
    Ok(items)
}

fn map_history_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<HttpHistoryItem> {
    let hdr_s: String = r.get(4)?;
    let qry_s: String = r.get(5)?;
    let rh_s: String = r.get(9)?;
    Ok(HttpHistoryItem {
        id: r.get(0)?,
        workspace_root: r.get(1)?,
        method: r.get(2)?,
        url: r.get(3)?,
        headers: serde_json::from_str(&hdr_s).unwrap_or(json!({})),
        query: serde_json::from_str(&qry_s).unwrap_or(json!({})),
        body_text: r.get(6)?,
        status: r.get(7)?,
        duration_ms: r.get(8)?,
        response_headers: serde_json::from_str(&rh_s).unwrap_or(json!({})),
        response_preview: r.get(10)?,
        created_at: r.get(11)?,
    })
}

pub fn delete_http_history_item(db: &Database, id: &str) -> Result<bool> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let changed = conn.execute("DELETE FROM http_request_history WHERE id = ?1", params![id])?;
    Ok(changed > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::{get, post}, response::Redirect, Router};
    use tempfile::tempdir;

    #[test]
    fn scans_express_axum_fastapi_nextjs_and_blocks_metadata_ssrf() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::create_dir_all(ws.join("app/api/users")).unwrap();
        std::fs::write(ws.join("src/server.ts"), "app.get('/api/health', handler);\nrouter.post('/api/items', createItem);\n").unwrap();
        std::fs::write(ws.join("src/routes.rs"), "Router::new().route(\"/api/ports\", get(list_ports).post(kill_port));\n").unwrap();
        std::fs::write(ws.join("src/main.py"), "@app.get(\"/py/status\")\ndef status(): pass\n").unwrap();
        std::fs::write(ws.join("app/api/users/route.ts"), "export async function GET() {}\nexport async function POST() {}\n").unwrap();

        let eps = scan_workspace_endpoints(ws);
        assert!(eps.iter().any(|e| e.framework == "express" && e.method == "GET" && e.path == "/api/health"));
        assert!(eps.iter().any(|e| e.framework == "axum" && e.method == "POST" && e.path == "/api/ports"));
        assert!(eps.iter().any(|e| e.framework == "fastapi" && e.method == "GET" && e.path == "/py/status"));
        assert!(eps.iter().any(|e| e.framework == "nextjs" && e.method == "POST" && e.path == "/api/users"));

        assert!(validate_http_tester_url("http://127.0.0.1:43111/healthz", false).is_ok());
        assert!(validate_http_tester_url("http://localhost:3000/api", false).is_ok());
        assert!(validate_http_tester_url("https://api.github.com/zen", false).is_ok());
        assert!(validate_http_tester_url("http://169.254.169.254/latest/meta-data", true).is_err());
        assert!(validate_http_tester_url("http://[::ffff:169.254.169.254]/latest/meta-data", true).is_err());
        assert!(validate_http_tester_url("https://[::ffff:10.0.0.1]/secret", false).is_err());
        assert!(validate_http_tester_url("https://169.254.169.254/latest/meta-data", true).is_err());
        assert!(validate_http_tester_url("http://example.com/plain", false).is_err());
        assert!(validate_http_tester_url("http://example.com/plain", true).is_ok());
    }

    #[tokio::test]
    async fn executes_localhost_http_request_and_persists_redacted_history() {
        let mock_app = Router::new()
            .route(
                "/echo",
                post(|axum::Json(v): axum::Json<Value>| async move {
                    axum::Json(json!({ "echoed": v }))
                }),
            )
            .route(
                "/ssrf-redir",
                get(|| async { Redirect::temporary("http://169.254.169.254/latest/meta-data") }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let mut headers = BTreeMap::new();
        headers.insert("Authorization".into(), "Bearer super-secret-jwt-123456".into());

        let res = execute_http_request(
            &db,
            HttpRequestInput {
                workspace_root: Some(dir.path().to_string_lossy().to_string()),
                method: Some("POST".into()),
                url: format!("http://{addr}/echo"),
                headers,
                query: BTreeMap::new(),
                json_body: Some(json!({ "hello": "world" })),
                body_text: None,
                confirmed: false,
                timeout_ms: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(res["status"], 200);
        assert_eq!(res["body_json"]["echoed"]["hello"], "world");

        let hist = list_http_history(&db, None, 20).unwrap();
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0].headers["Authorization"], "[REDACTED]");
        let hid = hist[0].id.clone();
        assert!(delete_http_history_item(&db, &hid).unwrap());
        assert!(list_http_history(&db, None, 20).unwrap().is_empty());

        let ssrf_res = execute_http_request(
            &db,
            HttpRequestInput {
                workspace_root: None,
                method: Some("GET".into()),
                url: format!("http://{addr}/ssrf-redir"),
                headers: BTreeMap::new(),
                query: BTreeMap::new(),
                json_body: None,
                body_text: None,
                confirmed: true,
                timeout_ms: Some(3000),
            },
        )
        .await;
        assert!(ssrf_res.is_err(), "Redirect to cloud metadata IP must be blocked");
    }
}
