use anyhow::{anyhow, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceType {
    IndexSnippet,
    PageRead,
    OfficialCorroborated,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchAdapterMeta {
    pub id: String,
    pub language: String,
    pub result_kind: String,
    pub quota_note: String,
    pub cache_ttl_secs: u64,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchCitation {
    pub canonical_url: String,
    pub title: String,
    pub provider: String,
    pub accessed_at: String,
    pub published_at: Option<String>,
    pub evidence_type: EvidenceType,
    pub excerpt: String,
    pub access_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResponseBundle {
    pub query: String,
    pub adapters_meta: Vec<SearchAdapterMeta>,
    pub citations: Vec<SearchCitation>,
    pub missing_evidence_note: Option<String>,
}

pub fn list_search_adapters_meta() -> Vec<SearchAdapterMeta> {
    vec![
        SearchAdapterMeta {
            id: "duckduckgo".into(),
            language: "global".into(),
            result_kind: "web instant answers + search snippets".into(),
            quota_note: "Keyless public search".into(),
            cache_ttl_secs: 600,
            timeout_ms: 8000,
        },
        SearchAdapterMeta {
            id: "mediawiki".into(),
            language: "en".into(),
            result_kind: "encyclopedic articles (official API)".into(),
            quota_note: "Keyless official API".into(),
            cache_ttl_secs: 3600,
            timeout_ms: 6000,
        },
        SearchAdapterMeta {
            id: "github_docs".into(),
            language: "en / code".into(),
            result_kind: "open-source repos and docs (GitHub/crates.io)".into(),
            quota_note: "Keyless public API".into(),
            cache_ttl_secs: 1800,
            timeout_ms: 7000,
        },
        SearchAdapterMeta {
            id: "tavily".into(),
            language: "multilingual".into(),
            result_kind: "general web + extracted page text".into(),
            quota_note: "Optional free monthly quota (TAVILY_API_KEY)".into(),
            cache_ttl_secs: 900,
            timeout_ms: 8000,
        },
    ]
}

/// Checks robots.txt politely before attempting full page read; never bypasses robots.txt/403/login.
pub async fn check_robots_allows(client: &reqwest::Client, target_url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(target_url) else {
        return false;
    };
    let origin = format!("{}://{}", parsed.scheme(), parsed.host_str().unwrap_or_default());
    let robots_url = format!("{origin}/robots.txt");
    let Ok(resp) = client.get(&robots_url).timeout(Duration::from_secs(3)).send().await else {
        return true;
    };
    if !resp.status().is_success() {
        return true;
    }
    let body = resp.text().await.unwrap_or_default();
    let path = parsed.path();
    let mut applies = false;
    for line in body.lines() {
        let l = line.trim();
        if let Some(ua) = l.strip_prefix("User-agent:") {
            applies = ua.trim() == "*" || ua.to_lowercase().contains("geminibots");
        } else if applies {
            if let Some(dis) = l.strip_prefix("Disallow:") {
                let rule = dis.trim();
                if !rule.is_empty() && (rule == "/" || path.starts_with(rule)) {
                    return false;
                }
            }
        }
    }
    true
}

fn decode_basic_html_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

/// Multi-source web research pipeline (Tavily, DuckDuckGo, MediaWiki, GitHub, crates.io + verified page read).
pub async fn search_and_verify(
    query: &str,
    tavily_key: Option<&str>,
    verify_pages: bool,
) -> Result<SearchResponseBundle> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(8))
        .user_agent("GeminiBotsResearcher/0.7 (+https://github.com/qosimovaumida345-ux/GeminiBots)")
        .build()?;
    let now = Utc::now().to_rfc3339();
    let mut citations: Vec<SearchCitation> = Vec::new();
    let mut blocked_reasons: Vec<String> = Vec::new();

    // Stage 1: Parallel search across Tavily (optional), DuckDuckGo Instant, DuckDuckGo HTML, Wikipedia, GitHub, crates.io
    let tavily_fut = async {
        let mut out = Vec::new();
        if let Some(key) = tavily_key.filter(|k| !k.trim().is_empty()) {
            if let Ok(resp) = client
                .post("https://api.tavily.com/search")
                .json(&json!({
                    "api_key": key,
                    "query": query,
                    "max_results": 4,
                    "include_raw_content": false
                }))
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(v) = resp.json::<Value>().await {
                        if let Some(arr) = v.get("results").and_then(|r| r.as_array()) {
                            for item in arr {
                                let url = item.get("url").and_then(|u| u.as_str()).unwrap_or_default().to_string();
                                let title = item.get("title").and_then(|u| u.as_str()).unwrap_or(&url).to_string();
                                let snippet = item.get("content").and_then(|u| u.as_str()).unwrap_or("").to_string();
                                if !url.is_empty() {
                                    out.push(SearchCitation {
                                        canonical_url: url,
                                        title,
                                        provider: "tavily".into(),
                                        accessed_at: now.clone(),
                                        published_at: None,
                                        evidence_type: EvidenceType::IndexSnippet,
                                        excerpt: snippet.chars().take(420).collect(),
                                        access_note: None,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
        out
    };

    let ddg_api_fut = async {
        let mut out = Vec::new();
        if let Ok(resp) = client
            .get("https://api.duckduckgo.com/")
            .query(&[
                ("q", query),
                ("format", "json"),
                ("no_html", "1"),
                ("skip_disambig", "1"),
            ])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<Value>().await {
                    let abs_url = v.get("AbstractURL").and_then(|u| u.as_str()).unwrap_or("");
                    let abs_txt = v.get("AbstractText").and_then(|u| u.as_str()).unwrap_or("");
                    let heading = v.get("Heading").and_then(|u| u.as_str()).unwrap_or(query);
                    if !abs_url.is_empty() && !abs_txt.is_empty() {
                        out.push(SearchCitation {
                            canonical_url: abs_url.to_string(),
                            title: heading.to_string(),
                            provider: "duckduckgo".into(),
                            accessed_at: now.clone(),
                            published_at: None,
                            evidence_type: EvidenceType::OfficialCorroborated,
                            excerpt: abs_txt.chars().take(420).collect(),
                            access_note: Some("DuckDuckGo Instant Answer API".into()),
                        });
                    }
                    if let Some(topics) = v.get("RelatedTopics").and_then(|r| r.as_array()) {
                        for t in topics.iter().take(4) {
                            if let (Some(u), Some(txt)) = (
                                t.get("FirstURL").and_then(|x| x.as_str()),
                                t.get("Text").and_then(|x| x.as_str()),
                            ) {
                                out.push(SearchCitation {
                                    canonical_url: u.to_string(),
                                    title: txt.split(" - ").next().unwrap_or(u).to_string(),
                                    provider: "duckduckgo".into(),
                                    accessed_at: now.clone(),
                                    published_at: None,
                                    evidence_type: EvidenceType::IndexSnippet,
                                    excerpt: txt.chars().take(320).collect(),
                                    access_note: None,
                                });
                            }
                        }
                    }
                }
            }
        }
        out
    };

    let ddg_html_fut = async {
        let mut out = Vec::new();
        if let Ok(resp) = client
            .get("https://html.duckduckgo.com/html/")
            .query(&[("q", query)])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(html) = resp.text().await {
                    let a_tag_re = regex::Regex::new(r#"(?s)<a\b([^>]*\bresult__a\b[^>]*)>(.*?)</a>"#).unwrap();
                    let href_re = regex::Regex::new(r#"href=["']([^"']+)["']"#).unwrap();
                    let snip_re = regex::Regex::new(r#"(?s)class="[^"]*\bresult__snippet\b[^"]*"[^>]*>(.*?)</(?:a|div|span|td)>"#).unwrap();
                    let strip_tags = regex::Regex::new(r"<[^>]+>").unwrap();
                    let snippets: Vec<String> = snip_re
                        .captures_iter(&html)
                        .map(|c| decode_basic_html_entities(&strip_tags.replace_all(&c[1], "")).trim().to_string())
                        .collect();
                    for (idx, cap) in a_tag_re.captures_iter(&html).take(6).enumerate() {
                        let attrs = &cap[1];
                        let Some(hcap) = href_re.captures(attrs) else { continue };
                        let raw_href = decode_basic_html_entities(&hcap[1]);
                        let resolved = extract_ddg_uddg_url(&raw_href).unwrap_or_else(|| raw_href.clone());
                        let title = decode_basic_html_entities(&strip_tags.replace_all(&cap[2], "")).trim().to_string();
                        let snippet = snippets.get(idx).cloned().unwrap_or_default();
                        if is_safe_public_http_url(&resolved)
                            && !out.iter().any(|c: &SearchCitation| c.canonical_url == resolved)
                        {
                            out.push(SearchCitation {
                                canonical_url: resolved,
                                title,
                                provider: "duckduckgo".into(),
                                accessed_at: now.clone(),
                                published_at: None,
                                evidence_type: EvidenceType::IndexSnippet,
                                excerpt: snippet.chars().take(360).collect(),
                                access_note: Some("DuckDuckGo search index".into()),
                            });
                        }
                    }
                }
            }
        }
        out
    };

    let wiki_fut = async {
        let mut out = Vec::new();
        if let Ok(resp) = client
            .get("https://en.wikipedia.org/w/api.php")
            .query(&[
                ("action", "query"),
                ("list", "search"),
                ("srsearch", query),
                ("format", "json"),
                ("srlimit", "3"),
            ])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(arr) = v.get("query").and_then(|q| q.get("search")).and_then(|s| s.as_array()) {
                        let strip_tags = regex::Regex::new("<[^>]+>").unwrap();
                        for item in arr {
                            let title = item.get("title").and_then(|t| t.as_str()).unwrap_or("");
                            let snippet = item.get("snippet").and_then(|t| t.as_str()).unwrap_or("");
                            let clean = decode_basic_html_entities(&strip_tags.replace_all(snippet, ""));
                            if !title.is_empty() {
                                let canonical = format!("https://en.wikipedia.org/wiki/{}", title.replace(' ', "_"));
                                out.push(SearchCitation {
                                    canonical_url: canonical,
                                    title: title.to_string(),
                                    provider: "mediawiki".into(),
                                    accessed_at: now.clone(),
                                    published_at: item.get("timestamp").and_then(|t| t.as_str()).map(String::from),
                                    evidence_type: EvidenceType::OfficialCorroborated,
                                    excerpt: clean.chars().take(320).collect(),
                                    access_note: Some("Verified via official MediaWiki API".into()),
                                });
                            }
                        }
                    }
                }
            }
        }
        out
    };

    let gh_fut = async {
        let mut out = Vec::new();
        if let Ok(resp) = client
            .get("https://api.github.com/search/repositories")
            .query(&[("q", query), ("per_page", "3")])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(arr) = v.get("items").and_then(|i| i.as_array()) {
                        for item in arr {
                            let url = item.get("html_url").and_then(|u| u.as_str()).unwrap_or_default().to_string();
                            let name = item.get("full_name").and_then(|u| u.as_str()).unwrap_or(&url).to_string();
                            let desc = item.get("description").and_then(|u| u.as_str()).unwrap_or("");
                            let updated = item.get("updated_at").and_then(|u| u.as_str()).map(String::from);
                            if !url.is_empty() {
                                out.push(SearchCitation {
                                    canonical_url: url,
                                    title: name,
                                    provider: "github_docs".into(),
                                    accessed_at: now.clone(),
                                    published_at: updated,
                                    evidence_type: EvidenceType::OfficialCorroborated,
                                    excerpt: desc.chars().take(280).collect(),
                                    access_note: Some("Retrieved via official GitHub API".into()),
                                });
                            }
                        }
                    }
                }
            }
        }
        out
    };

    let crates_fut = async {
        let mut out = Vec::new();
        if let Ok(resp) = client
            .get("https://crates.io/api/v1/crates")
            .query(&[("q", query), ("per_page", "2")])
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(arr) = v.get("crates").and_then(|c| c.as_array()) {
                        for krate in arr.iter().take(2) {
                            let name = krate.get("name").and_then(|s| s.as_str()).unwrap_or("");
                            let ver = krate.get("max_version").and_then(|s| s.as_str()).unwrap_or("");
                            let desc = krate.get("description").and_then(|s| s.as_str()).unwrap_or("");
                            if !name.is_empty() {
                                out.push(SearchCitation {
                                    canonical_url: format!("https://crates.io/crates/{name}"),
                                    title: format!("{name} v{ver}"),
                                    provider: "github_docs".into(),
                                    accessed_at: now.clone(),
                                    published_at: krate.get("updated_at").and_then(|s| s.as_str()).map(String::from),
                                    evidence_type: EvidenceType::OfficialCorroborated,
                                    excerpt: desc.chars().take(240).collect(),
                                    access_note: Some("Verified via crates.io official API".into()),
                                });
                            }
                        }
                    }
                }
            }
        }
        out
    };

    let (r_tavily, r_ddg_api, r_ddg_html, r_wiki, r_gh, r_crates) =
        tokio::join!(tavily_fut, ddg_api_fut, ddg_html_fut, wiki_fut, gh_fut, crates_fut);

    for list in [r_tavily, r_ddg_api, r_ddg_html, r_wiki, r_gh, r_crates] {
        for item in list {
            if !citations.iter().any(|c| c.canonical_url == item.canonical_url) {
                citations.push(item);
            }
        }
    }

    // Stage 2: Parallelize page verification cleanly (never bypass robots.txt, 403, or login wall).
    if verify_pages {
        let strip_html = regex::Regex::new("(?s)<script.*?</script>|<style.*?</style>|<[^>]+>").unwrap();
        let target_indices: Vec<usize> = citations
            .iter()
            .enumerate()
            .filter(|(_, c)| c.evidence_type == EvidenceType::IndexSnippet)
            .map(|(i, _)| i)
            .take(8)
            .collect();

        let verify_futs = target_indices.into_iter().map(|idx| {
            let url = citations[idx].canonical_url.clone();
            let client_ref = &client;
            let strip_ref = &strip_html;
            async move {
                if !is_safe_public_http_url(&url) {
                    return (
                        idx,
                        None,
                        Some("Blocked non-public URL during verification".to_string()),
                        None,
                    );
                }
                if !check_robots_allows(client_ref, &url).await {
                    return (
                        idx,
                        None,
                        Some("Full page skipped per robots.txt; index snippet retained".to_string()),
                        Some(format!("{url} (robots.txt)")),
                    );
                }
                match client_ref.get(&url).timeout(Duration::from_secs(5)).send().await {
                    Ok(resp) if resp.status().is_success() => {
                        if let Ok(html) = resp.text().await {
                            let stripped = decode_basic_html_entities(&strip_ref.replace_all(&html, " "))
                                .split_whitespace()
                                .collect::<Vec<_>>()
                                .join(" ");
                            if !stripped.is_empty() {
                                return (
                                    idx,
                                    Some(stripped.chars().take(480).collect::<String>()),
                                    Some("Verified directly by reading page content".to_string()),
                                    None,
                                );
                            }
                        }
                        (idx, None, None, None)
                    }
                    Ok(resp) => {
                        let msg = format!("HTTP {} (restricted; use official alternative source)", resp.status().as_u16());
                        (idx, None, Some(msg.clone()), Some(format!("{url} ({msg})")))
                    }
                    Err(e) => (idx, None, Some(format!("Network error: {e}")), None),
                }
            }
        });

        for (idx, maybe_excerpt, maybe_note, maybe_blocked) in futures::future::join_all(verify_futs).await {
            if let Some(ex) = maybe_excerpt {
                citations[idx].evidence_type = EvidenceType::PageRead;
                citations[idx].excerpt = ex;
            }
            if let Some(note) = maybe_note {
                citations[idx].access_note = Some(note);
            }
            if let Some(blocked) = maybe_blocked {
                blocked_reasons.push(blocked);
            }
        }
    }

    let missing_note = if citations.is_empty() {
        Some("Sources returned no open results or network failed; no unverified claims returned.".to_string())
    } else if !blocked_reasons.is_empty() {
        Some(format!(
            "Some URLs were restricted, so open official APIs/alternatives were prioritized: {}",
            blocked_reasons.join("; ")
        ))
    } else {
        None
    };

    Ok(SearchResponseBundle {
        query: query.to_string(),
        adapters_meta: list_search_adapters_meta(),
        citations,
        missing_evidence_note: missing_note,
    })
}

fn is_safe_public_http_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".local") || lower == "0.0.0.0" {
        return false;
    }
    if let Ok(ip) = host.trim_matches(|c| c == '[' || c == ']').parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                !v4.is_loopback() && !v4.is_private() && !v4.is_link_local() && !v4.is_unspecified()
            }
            std::net::IpAddr::V6(v6) => !v6.is_loopback() && !v6.is_unspecified(),
        };
    }
    true
}

fn extract_ddg_uddg_url(href: &str) -> Option<String> {
    let decoded = decode_basic_html_entities(href.trim());
    let normalized = if decoded.starts_with("//") {
        format!("https:{decoded}")
    } else if decoded.starts_with('/') {
        format!("https://duckduckgo.com{decoded}")
    } else {
        decoded
    };
    let parsed = url::Url::parse(&normalized).ok()?;
    for (k, v) in parsed.query_pairs() {
        if k == "uddg" && (v.starts_with("https://") || v.starts_with("http://")) {
            return Some(v.to_string());
        }
    }
    if (normalized.starts_with("https://") || normalized.starts_with("http://"))
        && !normalized.contains("duckduckgo.com/l/")
    {
        Some(normalized)
    } else {
        None
    }
}

pub fn verify_claim_supported(claim: &str, citation: &SearchCitation) -> Result<()> {
    let keywords: Vec<String> = claim
        .split_whitespace()
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase())
        .filter(|w| w.len() >= 4)
        .collect();
    if keywords.is_empty() {
        return Ok(());
    }
    let hay = format!("{} {}", citation.title, citation.excerpt).to_lowercase();
    let matched = keywords.iter().filter(|k| hay.contains(k.as_str())).count();
    if matched == 0 {
        return Err(anyhow!(
            "Source ('{}') lacks supporting keyword evidence for the claim",
            citation.canonical_url
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn citation_verifier_distinguishes_snippet_and_unsupported_claims() {
        let cit = SearchCitation {
            canonical_url: "https://example.org/checkout".into(),
            title: "Checkout cancel flow".into(),
            provider: "tavily".into(),
            accessed_at: "2026-11-29T00:00:00Z".into(),
            published_at: None,
            evidence_type: EvidenceType::IndexSnippet,
            excerpt: "Cancel button closes confirmation dialog without creating an order.".into(),
            access_note: Some("robots.txt restriction".into()),
        };
        assert!(verify_claim_supported("Cancel button closes dialog", &cit).is_ok());
        assert!(verify_claim_supported("Quantum encryption protocol benchmark", &cit).is_err());
    }

    #[test]
    fn ddg_url_extractor_decodes_entities_relative_paths_and_blocks_ssrf() {
        assert_eq!(
            extract_ddg_uddg_url("/l/?kh=-1&amp;uddg=https%3A%2F%2Fdoc.rust-lang.org%2Fbook%2F").as_deref(),
            Some("https://doc.rust-lang.org/book/")
        );
        assert_eq!(
            extract_ddg_uddg_url("//duckduckgo.com/l/?uddg=http%3A%2F%2Fexample.org%2Fguide").as_deref(),
            Some("http://example.org/guide")
        );
        assert!(is_safe_public_http_url("https://doc.rust-lang.org/book/"));
        assert!(!is_safe_public_http_url("http://127.0.0.1:8080/secret"));
        assert!(!is_safe_public_http_url("http://169.254.169.254/latest/meta-data"));
    }
}
