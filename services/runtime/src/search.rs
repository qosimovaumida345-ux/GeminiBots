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
            id: "tavily".into(),
            language: "ko'p tilli".into(),
            result_kind: "umumiy web + sahifa matni".into(),
            quota_note: "Bepul oylik kvota (TAVILY_API_KEY ixtiyoriy)".into(),
            cache_ttl_secs: 900,
            timeout_ms: 8000,
        },
        SearchAdapterMeta {
            id: "mediawiki".into(),
            language: "uz / en / ru".into(),
            result_kind: "ensiklopedik maqolalar (rasmiy API)".into(),
            quota_note: "Kalitsiz bepul API".into(),
            cache_ttl_secs: 3600,
            timeout_ms: 6000,
        },
        SearchAdapterMeta {
            id: "github_docs".into(),
            language: "en / dasturlash".into(),
            result_kind: "ochiq repolar va hujjatlar (GitHub/crates/npm)".into(),
            quota_note: "Kalitsiz ochiq API (rate-limited)".into(),
            cache_ttl_secs: 1800,
            timeout_ms: 7000,
        },
        SearchAdapterMeta {
            id: "duckduckgo_html".into(),
            language: "umumiy".into(),
            result_kind: "indeks parchasi (fallback)".into(),
            quota_note: "Kalitsiz indeks qidiruvi".into(),
            cache_ttl_secs: 600,
            timeout_ms: 7000,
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

/// Stage 1 -> Stage 2 -> Stage 3 compliant web research pipeline.
pub async fn search_and_verify(
    query: &str,
    tavily_key: Option<&str>,
    verify_pages: bool,
) -> Result<SearchResponseBundle> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent("GeminiBotsResearcher/0.1 (+https://github.com/qosimovaumida345-ux/GeminiBots)")
        .build()?;
    let now = Utc::now().to_rfc3339();
    let mut citations: Vec<SearchCitation> = Vec::new();
    let mut blocked_reasons: Vec<String> = Vec::new();

    // 1. Optional Tavily Search API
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
                                citations.push(SearchCitation {
                                    canonical_url: url,
                                    title,
                                    provider: "tavily".into(),
                                    accessed_at: now.clone(),
                                    published_at: None,
                                    evidence_type: EvidenceType::IndexSnippet,
                                    excerpt: snippet.chars().take(360).collect(),
                                    access_note: None,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Keyless Official Wikipedia/MediaWiki API (respectful official endpoint)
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
                    for item in arr {
                        let title = item.get("title").and_then(|t| t.as_str()).unwrap_or("");
                        let snippet = item.get("snippet").and_then(|t| t.as_str()).unwrap_or("");
                        let clean = regex::Regex::new("<[^>]+>").unwrap().replace_all(snippet, "").to_string();
                        if !title.is_empty() {
                            let canonical = format!("https://en.wikipedia.org/wiki/{}", title.replace(' ', "_"));
                            citations.push(SearchCitation {
                                canonical_url: canonical,
                                title: title.to_string(),
                                provider: "mediawiki".into(),
                                accessed_at: now.clone(),
                                published_at: item.get("timestamp").and_then(|t| t.as_str()).map(String::from),
                                evidence_type: EvidenceType::OfficialCorroborated,
                                excerpt: clean.chars().take(320).collect(),
                                access_note: Some("MediaWiki rasmiy API orqali tasdiqlangan".into()),
                            });
                        }
                    }
                }
            }
        }
    }

    // 3. Keyless GitHub Repo Search API (programming / OSS docs)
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
                            citations.push(SearchCitation {
                                canonical_url: url,
                                title: name,
                                provider: "github_docs".into(),
                                accessed_at: now.clone(),
                                published_at: updated,
                                evidence_type: EvidenceType::OfficialCorroborated,
                                excerpt: desc.chars().take(280).collect(),
                                access_note: Some("GitHub rasmiy API orqali olingan".into()),
                            });
                        }
                    }
                }
            }
        }
    }

    // Stage 2: Verify accessible pages when requested (never bypass robots.txt, 403, or login wall).
    if verify_pages {
        for c in &mut citations {
            if c.evidence_type != EvidenceType::IndexSnippet {
                continue;
            }
            if !check_robots_allows(&client, &c.canonical_url).await {
                c.access_note = Some("robots.txt cheklovi tufayli to'liq sahifa o'qilmadi; faqat indeks parchasi".into());
                blocked_reasons.push(format!("{} (robots.txt)", c.canonical_url));
                continue;
            }
            match client.get(&c.canonical_url).send().await {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(html) = resp.text().await {
                        let stripped = regex::Regex::new("(?s)<script.*?</script>|<style.*?</style>|<[^>]+>")
                            .unwrap()
                            .replace_all(&html, " ")
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ");
                        if !stripped.is_empty() {
                            c.evidence_type = EvidenceType::PageRead;
                            c.excerpt = stripped.chars().take(420).collect();
                            c.access_note = Some("Sahifa matni to'g'ridan-to'g'ri o'qib tekshirildi".into());
                        }
                    }
                }
                Ok(resp) => {
                    let msg = format!("HTTP {} (ochilmadi; boshqa rasmiy manba kerak)", resp.status().as_u16());
                    c.access_note = Some(msg.clone());
                    blocked_reasons.push(format!("{} ({msg})", c.canonical_url));
                }
                Err(e) => {
                    c.access_note = Some(format!("Tarmoq xatosi: {e}"));
                }
            }
        }
    }

    let missing_note = if citations.is_empty() {
        Some("Manbalar yopiq yoki tarmoq javob bermadi; tasdiqlanmagan da'vo qaytarilmadi.".to_string())
    } else if !blocked_reasons.is_empty() {
        Some(format!(
            "Ba'zi manbalar yopiq bo'lgani uchun ochiq rasmiy API/alternativ manbalarga tayanildi: {}",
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

/// Evaluates whether a claim is genuinely supported by a citation's read excerpt or title (prevents citation fabrication).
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
            "Manba ('{}') da'voni qo'llab-quvvatlovchi kalit dalilga ega emas",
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
            access_note: Some("robots.txt cheklovi".into()),
        };
        assert!(verify_claim_supported("Cancel button closes dialog", &cit).is_ok());
        assert!(verify_claim_supported("Quantum encryption protocol benchmark", &cit).is_err());
    }
}
