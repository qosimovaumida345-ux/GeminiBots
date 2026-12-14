use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::sync::OnceLock;
use std::time::Duration;

const RAW_PUBLIC_APIS_JSON: &str = include_str!("../data/public_apis_keyless.json");

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FreePublicApiEntry {
    pub id: String,
    pub category: String,
    pub name: String,
    pub url: String,
    pub description: String,
    pub cors: String,
}

#[derive(Debug, Clone, Deserialize)]
struct PublicApiCatalogFile {
    #[serde(default)]
    pub _source: Option<String>,
    #[serde(default)]
    pub _total: Option<usize>,
    pub apis: Vec<FreePublicApiEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FreeApiCallResult {
    pub ok: bool,
    pub url: String,
    pub status: u16,
    pub content_type: String,
    pub body: Value,
    pub raw_preview: String,
}

static CATALOG_CACHE: OnceLock<Vec<FreePublicApiEntry>> = OnceLock::new();

pub fn all_free_public_apis() -> &'static [FreePublicApiEntry] {
    CATALOG_CACHE.get_or_init(|| {
        serde_json::from_str::<PublicApiCatalogFile>(RAW_PUBLIC_APIS_JSON)
            .map(|c| c.apis)
            .unwrap_or_default()
    })
}

pub fn list_free_api_categories() -> Vec<(String, usize)> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for item in all_free_public_apis() {
        *counts.entry(item.category.clone()).or_insert(0) += 1;
    }
    counts.into_iter().collect()
}

pub fn search_free_apis(
    query: Option<&str>,
    category: Option<&str>,
    limit: usize,
) -> (usize, Vec<(String, usize)>, Vec<FreePublicApiEntry>) {
    let all = all_free_public_apis();
    let q = query.unwrap_or("").trim().to_ascii_lowercase();
    let cat = category.unwrap_or("").trim().to_ascii_lowercase();
    let cap = limit.clamp(1, 200);

    let mut matched: Vec<FreePublicApiEntry> = all
        .iter()
        .filter(|entry| {
            if !cat.is_empty() && cat != "all" && entry.category.to_ascii_lowercase() != cat {
                return false;
            }
            if q.is_empty() {
                return true;
            }
            entry.name.to_ascii_lowercase().contains(&q)
                || entry.description.to_ascii_lowercase().contains(&q)
                || entry.category.to_ascii_lowercase().contains(&q)
                || entry.url.to_ascii_lowercase().contains(&q)
        })
        .cloned()
        .collect();

    let matched_total = matched.len();
    matched.truncate(cap);
    (matched_total, list_free_api_categories(), matched)
}

fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000) // CGNAT 100.64.0.0/10
        }
        IpAddr::V6(v6) => {
            if let Some(mapped_v4) = v6.to_ipv4_mapped() {
                return is_forbidden_ip(IpAddr::V4(mapped_v4));
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || ((v6.segments()[0] & 0xfe00) == 0xfc00) // ULA fc00::/7
                || ((v6.segments()[0] & 0xffc0) == 0xfe80) // link-local fe80::/10
        }
    }
}

/// Validates public API target URLs strictly to block SSRF into loopback, LAN, or metadata IPs.
pub fn validate_public_api_url(raw_url: &str) -> Result<url::Url> {
    let parsed = url::Url::parse(raw_url.trim()).context("Invalid public API URL")?;
    if parsed.scheme() != "https" {
        return Err(anyhow!("Only HTTPS URLs are permitted for public API calls"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("Missing hostname in public API URL"))?
        .to_ascii_lowercase();
    let host_unbracketed = host.trim_start_matches('[').trim_end_matches(']');
    if host_unbracketed == "localhost" || host_unbracketed.ends_with(".local") || host_unbracketed.ends_with(".internal") {
        return Err(anyhow!("Blocked internal/local hostname: {host}"));
    }
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        if is_forbidden_ip(ip) {
            return Err(anyhow!("Blocked non-public IP target: {ip}"));
        }
    }
    Ok(parsed)
}

/// Executes an HTTP request against a public REST endpoint (used by both the catalog tester UI and agent tool).
pub async fn call_public_api(
    raw_url: &str,
    method: Option<&str>,
    query_params: Option<&BTreeMap<String, String>>,
    custom_headers: Option<&BTreeMap<String, String>>,
    json_body: Option<&Value>,
) -> Result<FreeApiCallResult> {
    let parsed = validate_public_api_url(raw_url)?;
    let verb = method.unwrap_or("GET").trim().to_ascii_uppercase();
    if !matches!(verb.as_str(), "GET" | "POST") {
        return Err(anyhow!("Only GET and POST methods are supported for public API requests"));
    }

    if let Some(host) = parsed.host_str() {
        let port = parsed.port_or_known_default().unwrap_or(443);
        if let Ok(addrs) = tokio::net::lookup_host((host, port)).await {
            for addr in addrs {
                if is_forbidden_ip(addr.ip()) {
                    return Err(anyhow!("DNS resolved to blocked private/loopback IP: {}", addr.ip()));
                }
            }
        }
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("GeminiBotsStudio/0.7 (+https://github.com/qosimovaumida345-ux/GeminiBots)")
        .build()?;

    let mut req = if verb == "POST" {
        client.post(parsed.clone())
    } else {
        client.get(parsed.clone())
    };
    if let Some(qp) = query_params {
        req = req.query(qp);
    }
    if let Some(hs) = custom_headers {
        for (k, v) in hs {
            let lower = k.to_ascii_lowercase();
            if lower != "host" {
                req = req.header(k, v);
            }
        }
    }
    if verb == "POST" {
        if let Some(b) = json_body {
            req = req.json(b);
        }
    }

    let resp = req.send().await?;
    let status = resp.status().as_u16();
    let ok = resp.status().is_success();
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("text/plain")
        .to_string();

    let raw = resp.text().await.unwrap_or_default();
    let (preview, parsed_body) =
        if !ok && crate::providers::is_blocked_html_or_waf_page(Some(status), &raw) {
            let summary = crate::providers::summarize_html_or_http_error(Some(status), &raw);
            (
                summary.clone(),
                json!({
                    "blocked": true,
                    "status": status,
                    "summary": summary,
                }),
            )
        } else {
            let preview: String = raw.chars().take(12_000).collect();
            let parsed_body = serde_json::from_str::<Value>(&preview).unwrap_or_else(|_| json!(preview));
            (preview, parsed_body)
        };

    Ok(FreeApiCallResult {
        ok,
        url: parsed.to_string(),
        status,
        content_type: ct,
        body: parsed_body,
        raw_preview: preview,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embeds_over_one_thousand_keyless_public_apis() {
        let all = all_free_public_apis();
        assert!(all.len() >= 1000, "Expected 1000+ APIs, got {}", all.len());
        let (total, cats, hits) = search_free_apis(Some("weather"), None, 10);
        assert!(total > 0);
        assert!(cats.len() >= 40);
        assert!(!hits.is_empty());
    }

    #[test]
    fn blocks_ssrf_private_and_loopback_targets() {
        assert!(validate_public_api_url("http://api.open-meteo.com/v1/forecast").is_err());
        assert!(validate_public_api_url("https://127.0.0.1/admin").is_err());
        assert!(validate_public_api_url("https://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_public_api_url("https://localhost:8080/health").is_err());
        assert!(validate_public_api_url("https://[::ffff:127.0.0.1]/admin").is_err());
        assert!(validate_public_api_url("https://[::ffff:169.254.169.254]/latest/meta-data").is_err());
        assert!(validate_public_api_url("https://api.open-meteo.com/v1/forecast?latitude=41&longitude=69").is_ok());
    }
}
