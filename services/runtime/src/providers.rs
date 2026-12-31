use crate::db::Database;
use crate::models::{CodingBadge, ModelMetadata, ProviderConfig, ProviderUsageRecord};
use crate::security::DpapiSecretStore;
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

pub const RUNTIME_USER_AGENT: &str = "GeminiMinisRuntime/1.7.8";
pub const RUNTIME_ACCEPT_HEADER: &str = "application/json, text/event-stream";

pub(crate) static SHARED_LLM_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    let mut default_headers = HeaderMap::new();
    default_headers.insert(ACCEPT, HeaderValue::from_static(RUNTIME_ACCEPT_HEADER));
    reqwest::Client::builder()
        .user_agent(RUNTIME_USER_AGENT)
        .default_headers(default_headers)
        .connect_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(12)
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_keepalive(Some(Duration::from_secs(30)))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCallSpec {
    pub id: String,
    pub name: String,
    pub arguments_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessagePayload {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_parts: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCallSpec>>,
}

static HTML_STRIP_SCRIPT_STYLE_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?is)<script\b[^>]*>[\s\S]*?</script>|<style\b[^>]*>[\s\S]*?</style>")
        .expect("script/style regex")
});
static HTML_TAG_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?s)<[^>]+>").expect("tag regex"));
static HTML_TITLE_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?is)<title\b[^>]*>(.*?)</title>").expect("title regex"));
static HTML_H1_RE: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?is)<h1\b[^>]*>(.*?)</h1>").expect("h1 regex"));
static HTML_REQ_ID_RE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)\b(?:request|ray|incident)\s*(?:id|#)?[:#\s]+([a-z0-9_-]{6,48})\b")
        .expect("req id regex")
});

fn decode_html_entities_compact(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

pub fn looks_like_html_document(raw: &str) -> bool {
    let sample: String = raw.chars().take(4096).collect();
    let lower = sample.to_ascii_lowercase();
    lower.contains("<!doctype html")
        || lower.contains("<html")
        || lower.contains("</html>")
        || (lower.contains("<head") && lower.contains("<title"))
        || (lower.contains("<body") && lower.contains("<h1"))
        || (lower.contains("<style")
            && (lower.contains("blocked")
                || lower.contains("forbidden")
                || lower.contains("cloudflare")
                || lower.contains("access denied")))
}

pub fn is_blocked_html_or_waf_page(status: Option<u16>, raw: &str) -> bool {
    if !looks_like_html_document(raw) {
        return false;
    }
    if matches!(status, Some(401 | 403 | 406 | 429 | 502 | 503 | 504)) {
        return true;
    }
    let sample: String = raw.chars().take(12_000).collect();
    let lower = sample.to_ascii_lowercase();
    lower.contains("you have been blocked")
        || lower.contains("web application firewall")
        || lower.contains("attention required")
        || lower.contains("access denied")
        || lower.contains("sorry, you have been blocked")
        || lower.contains("verify you are human")
        || lower.contains("cf-error-details")
        || lower.contains("<title>blocked")
        || lower.contains("403 - forbidden")
        || lower.contains("403 forbidden")
}

pub fn summarize_html_or_http_error(status: Option<u16>, raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return match status {
            Some(code) => format!("HTTP {code} request failed"),
            None => "Request failed (empty error response)".to_string(),
        };
    }
    if !looks_like_html_document(trimmed) {
        let collapsed: String = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
        if collapsed.chars().count() <= 480 {
            return collapsed;
        }
        let head: String = collapsed.chars().take(440).collect();
        return format!("{head}...");
    }

    // Bound scanning so huge 200KB+ HTML WAF error pages condense instantaneously without losing body/Request ID after large <style>/<script> blocks.
    let raw_window: String = trimmed.chars().take(300_000).collect();
    let bounded_cow = HTML_STRIP_SCRIPT_STYLE_RE.replace_all(&raw_window, " ");
    let bounded = bounded_cow.as_ref();
    let title = HTML_TITLE_RE
        .captures(bounded)
        .and_then(|c| c.get(1))
        .map(|m| {
            decode_html_entities_compact(&HTML_TAG_RE.replace_all(m.as_str(), " "))
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .filter(|s| !s.is_empty());
    let h1 = HTML_H1_RE
        .captures(bounded)
        .and_then(|c| c.get(1))
        .map(|m| {
            decode_html_entities_compact(&HTML_TAG_RE.replace_all(m.as_str(), " "))
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        })
        .filter(|s| !s.is_empty());

    let plain = decode_html_entities_compact(&HTML_TAG_RE.replace_all(bounded, " "))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let lower = plain.to_ascii_lowercase();
    let req_id = HTML_REQ_ID_RE
        .captures(&plain)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());

    let headline = match (title.as_deref(), h1.as_deref()) {
        (Some(t), Some(h)) if !t.eq_ignore_ascii_case(h) => format!("{t}: {h}"),
        (Some(t), _) => t.to_string(),
        (None, Some(h)) => h.to_string(),
        (None, None) => String::new(),
    };

    let reason = if lower.contains("web application firewall") || lower.contains("waf") {
        "Blocked by website firewall (WAF)".to_string()
    } else if lower.contains("cloudflare")
        && (lower.contains("blocked") || lower.contains("attention required"))
    {
        "Blocked by Cloudflare security policy".to_string()
    } else if lower.contains("verify you are human") || lower.contains("turnstile") {
        "Blocked by anti-bot verification gate".to_string()
    } else if lower.contains("access denied") || lower.contains("you have been blocked") {
        "Blocked by target server access policy".to_string()
    } else if !headline.is_empty() {
        headline.clone()
    } else if !plain.is_empty() {
        plain.chars().take(160).collect()
    } else {
        "Target returned an HTML error page".to_string()
    };

    let mut out = String::new();
    if let Some(code) = status {
        if !reason.contains(&code.to_string()) && !headline.contains(&code.to_string()) {
            out.push_str(&format!("HTTP {code} — "));
        }
    }
    if !headline.is_empty() && !reason.to_ascii_lowercase().contains(&headline.to_ascii_lowercase()) {
        out.push_str(&format!("{headline} — {reason}"));
    } else {
        out.push_str(&reason);
    }
    if let Some(id) = req_id {
        if !out.contains(&id) {
            out.push_str(&format!(" (ID: {id})"));
        }
    }

    if out.chars().count() > 280 {
        let trunc: String = out.chars().take(277).collect();
        format!("{trunc}...")
    } else {
        out
    }
}

pub fn sanitize_studio_error(raw: &str) -> String {
    let mut out = if looks_like_html_document(raw) {
        summarize_html_or_http_error(None, raw)
    } else {
        raw.to_string()
    };
    for route in GEMINI_4_ROUTES {
        out = out.replace(route.nim_upstream_model, route.display_id);
        out = out.replace(route.openrouter_upstream_model, route.display_id);
    }
    out = out
        .replace("https://integrate.api.nvidia.com/v1", "Gemini 4 Studio")
        .replace("integrate.api.nvidia.com", "gemini-studio")
        .replace("https://api.runcrate.ai/v1", "Gemini 4 Studio")
        .replace("api.runcrate.ai", "gemini-studio")
        .replace("https://opencode.ai/zen/v1", "Gemini 4 Studio")
        .replace("opencode.ai", "gemini-studio")
        .replace("https://img-gen-api-5r9w.onrender.com", "Gemini Image Engine")
        .replace("img-gen-api-5r9w.onrender.com", "image-engine")
        .replace("IMAGE_API_KEY", "Image Engine Key")
        .replace("NVIDIA NIM", "Gemini 4 Studio")
        .replace("NVIDIA_NIM_API_KEY", "Cloud AI service key")
        .replace("RUNCRATE_API_KEY", "Cloud AI service key")
        .replace("OPENCODE_API_KEY", "Cloud AI service key")
        .replace("OPENROUTER_API_KEY", "Cloud voice service key")
        .replace("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free", "gemini-4-voice-stt")
        .replace("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning", "gemini-4-voice-stt");
    for (pat, repl) in [
        (r"https?://img-gen-api[^\s\x22']*", "Gemini Image Engine"),
        (r"\bgk_[A-Za-z0-9_-]{8,}\b", "[redacted-key]"),
        (r"(?i)\bmoonshotai\b", "gemini-studio"),
        (r"(?i)\bkimi[-_a-z0-9.]*", "gemini-4"),
        (r"(?i)\bnemotron[-_a-z0-9.]*", "gemini-4"),
        (r"(?i)\bmistralai\b", "gemini-studio"),
        (r"(?i)\bmistral[-_a-z0-9.]*", "gemini-4"),
        (r"(?i)\bminimaxai\b", "gemini-studio"),
        (r"(?i)\bminimax[-_a-z0-9.]*", "gemini-4"),
        (r"(?i)\bz-ai\b", "gemini-studio"),
        (r"(?i)\bglm[-_a-z0-9.]*", "gemini-4"),
        (r"(?i)\bstepfun-ai\b", "gemini-studio"),
        (r"(?i)\bstep[-_a-z0-9.]*", "gemini-4"),
        (r"(?i)\bpoolside\b", "gemini-studio"),
        (r"(?i)\blaguna[-_a-z0-9.]*", "gemini-4"),
        (r"(?i)nvidia[_ -]?nim", "Gemini 4 Studio"),
        (r"(?i)\bnvidia\b", "Gemini 4 Studio"),
        (r"(?i)\bnim\b", "Gemini 4 Studio"),
        (r"(?i)\bopenrouter\b", "Gemini 4 Studio"),
        (r"(?i)\bruncrate\b", "Gemini 4 Studio"),
        (r"(?i)\bopencode\b", "Gemini 4 Studio"),
    ] {
        if let Ok(re) = regex::Regex::new(pat) {
            out = re.replace_all(&out, repl).to_string();
        }
    }
    out
}

pub fn format_cloud_429_message(raw_body: &str) -> (bool, String) {
    let code_is_quota = serde_json::from_str::<Value>(raw_body)
        .ok()
        .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(str::to_string))
        .is_some_and(|c| c == "quota_exceeded");
    let parsed = extract_cloud_error_message(raw_body);
    let lower = parsed.to_ascii_lowercase();
    let is_quota = code_is_quota
        || lower.contains("quota")
        || lower.contains("daily")
        || lower.contains("upgrade")
        || lower.contains("plan");
    if is_quota {
        let msg = if parsed.is_empty() {
            "Daily token quota reached for Gemini Bots Cloud. Upgrade plan in Settings.".to_string()
        } else if !lower.contains("upgrade") && !lower.contains("settings") {
            let sep = if parsed.ends_with(['.', '!', '?']) { " " } else { ". " };
            format!("{parsed}{sep}Upgrade plan in Settings.")
        } else {
            parsed
        };
        (true, msg)
    } else {
        let msg = if parsed.is_empty() {
            "Rate limit reached on Gemini Bots Cloud. Please wait a moment and try again.".to_string()
        } else {
            parsed
        };
        (false, msg)
    }
}

pub fn extract_cloud_error_message(raw_body: &str) -> String {
    if let Ok(v) = serde_json::from_str::<Value>(raw_body) {
        if let Some(s) = v.get("error").and_then(|e| e.as_str()) {
            if !s.trim().is_empty() {
                return sanitize_studio_error(s.trim());
            }
        }
        if let Some(s) = v
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
        {
            if !s.trim().is_empty() {
                return sanitize_studio_error(s.trim());
            }
        }
        if let Some(s) = v.get("message").and_then(|m| m.as_str()) {
            if !s.trim().is_empty() {
                return sanitize_studio_error(s.trim());
            }
        }
    }
    let clean = summarize_html_or_http_error(None, raw_body);
    sanitize_studio_error(clean.trim())
}

pub const VISION_FAILOVER_CHAIN: &[&str] = &[
    "claude-fable-5-2",
    "gemini-4-hydrogen",
    "gemini-4-carbon",
];

pub fn effective_min_max_tokens(model_id: &str, max_tokens: u64) -> u64 {
    let lower = model_id.trim().to_ascii_lowercase();
    if lower == "z-ai/glm-5.3-flash"
        || lower == "glm-5.3-flash"
        || lower.ends_with("/glm-5.3-flash")
        || matches!(lower.as_str(), "gemini-4-kripton" | "gemini-4-ultra" | "google/gemini-4-kripton" | "google/gemini-4-ultra")
    {
        max_tokens.max(2048)
    } else {
        max_tokens
    }
}

pub fn is_retryable_http_status(status: u16) -> bool {
    matches!(status, 429 | 502 | 503 | 504)
}

pub fn parse_retry_after_secs(headers: &HeaderMap) -> Option<u64> {
    let raw = headers.get("retry-after")?.to_str().ok()?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(secs) = raw.parse::<u64>() {
        return Some(secs);
    }
    if let Ok(secs_f) = raw.parse::<f64>() {
        if secs_f.is_finite() && secs_f >= 0.0 {
            return Some(secs_f.ceil() as u64);
        }
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc2822(raw) {
        let delta = dt.signed_duration_since(Utc::now()).num_seconds();
        return Some(delta.max(0) as u64);
    }
    None
}

pub fn parse_retry_after_ms(headers: &HeaderMap) -> Option<u64> {
    let raw = headers.get("retry-after")?.to_str().ok()?.trim();
    if raw.is_empty() {
        return None;
    }
    if let Ok(secs) = raw.parse::<u64>() {
        return Some(secs.saturating_mul(1_000));
    }
    if let Ok(secs_f) = raw.parse::<f64>() {
        if secs_f.is_finite() && secs_f >= 0.0 {
            return Some((secs_f * 1_000.0).ceil() as u64);
        }
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc2822(raw) {
        let delta_ms = dt.signed_duration_since(Utc::now()).num_milliseconds();
        return Some(delta_ms.max(0) as u64);
    }
    None
}

fn sanitize_studio_header_token(raw: &str, max_len: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max_len {
        return None;
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._-/:@+".contains(&b))
    {
        return None;
    }
    Some(trimmed.to_string())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CloudRequestError {
    pub http_status: u16,
    pub code: String,
    pub provider_status: Option<u16>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub failover_count: Option<u32>,
    pub attempts: Option<u32>,
    pub retry_after_ms: Option<u64>,
    pub cooldown_until_ms: Option<u64>,
    pub retryable: bool,
    pub cloud_trace_id: Option<String>,
    pub message: String,
}

impl std::fmt::Display for CloudRequestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CloudRequestError {}

impl CloudRequestError {
    pub fn synthetic(
        http_status: u16,
        code: &str,
        model: Option<&str>,
        attempts: Option<u32>,
        retryable: bool,
        message: String,
    ) -> Self {
        Self {
            http_status,
            code: code.to_string(),
            provider_status: Some(http_status),
            provider: Some("gemini_cloud".to_string()),
            model: model.and_then(|m| sanitize_studio_header_token(m, 96)),
            failover_count: None,
            attempts,
            retry_after_ms: None,
            cooldown_until_ms: None,
            retryable,
            cloud_trace_id: None,
            message,
        }
    }

    pub fn from_response(
        http_status: u16,
        headers: &HeaderMap,
        raw_body: &str,
        fallback_attempts: Option<u32>,
    ) -> Self {
        let json_val = serde_json::from_str::<Value>(raw_body).ok();
        let hdr_str = |name: &str, max_len: usize| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| sanitize_studio_header_token(s, max_len))
        };
        let hdr_u32 = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u32>().ok())
        };
        let json_str = |key: &str, max_len: usize| {
            json_val
                .as_ref()
                .and_then(|v| v.get(key))
                .and_then(|x| x.as_str())
                .and_then(|s| sanitize_studio_header_token(s, max_len))
        };
        let json_u64 = |key: &str| {
            json_val
                .as_ref()
                .and_then(|v| v.get(key))
                .and_then(|x| x.as_u64())
        };

        let provider = json_str("provider", 96).or_else(|| hdr_str("x-studio-provider", 96));
        let model = json_str("model", 96).or_else(|| hdr_str("x-studio-model", 96));
        let cloud_trace_id =
            json_str("trace_id", 128).or_else(|| hdr_str("x-studio-trace-id", 128));
        let failover_count = json_u64("failovers")
            .and_then(|n| u32::try_from(n).ok())
            .or_else(|| hdr_u32("x-studio-failover-count"));
        let attempts = json_u64("attempts")
            .and_then(|n| u32::try_from(n).ok())
            .or(fallback_attempts);
        let provider_status = json_u64("provider_status").and_then(|n| u16::try_from(n).ok());
        let retry_after_ms = json_u64("retry_after_ms").or_else(|| parse_retry_after_ms(headers));
        let cooldown_until_ms = json_u64("cooldown_until_ms");

        let code = json_str("code", 64).unwrap_or_else(|| {
            if is_blocked_html_or_waf_page(Some(http_status), raw_body) {
                return "upstream_waf_blocked".to_string();
            }
            match http_status {
                401 => "provider_auth_failed".to_string(),
                403 => "provider_forbidden".to_string(),
                429 => {
                    let (is_quota, _) = format_cloud_429_message(raw_body);
                    if is_quota {
                        "quota_exceeded".to_string()
                    } else {
                        "provider_rate_limited".to_string()
                    }
                }
                504 => "upstream_timeout".to_string(),
                502 | 503 => "provider_unavailable".to_string(),
                _ => format!("http_{http_status}"),
            }
        });

        let retryable = json_val
            .as_ref()
            .and_then(|v| v.get("retryable"))
            .and_then(|x| x.as_bool())
            .unwrap_or_else(|| {
                if matches!(
                    code.as_str(),
                    "quota_exceeded"
                        | "deepdive_quota_exceeded"
                        | "provider_auth_failed"
                        | "unsupported_capability"
                        | "client_canceled"
                        | "provider_forbidden"
                ) {
                    false
                } else {
                    matches!(http_status, 429 | 502 | 503 | 504)
                        || matches!(
                            code.as_str(),
                            "provider_rate_limited"
                                | "local_rate_limited"
                                | "all_providers_cooldown"
                                | "provider_circuit_open"
                                | "upstream_waf_blocked"
                                | "upstream_timeout"
                                | "upstream_network_error"
                                | "upstream_5xx"
                                | "provider_unavailable"
                        )
                }
            });

        let parsed = extract_cloud_error_message(raw_body);
        let code = if http_status == 413 { "request_too_large".to_string() } else { code };
        let retryable = http_status != 413 && retryable;
        let message = if http_status == 413 {
            "Cloud AI (HTTP 413): Request too large. Shorten the conversation or reduce attachments.".to_string()
        } else if http_status == 429 {
            let (_, msg) = format_cloud_429_message(raw_body);
            format!("HTTP 429: {msg}")
        } else if http_status == 403 {
            if parsed.is_empty() {
                "Gemini 4 Studio request forbidden (HTTP 403)".to_string()
            } else {
                parsed
            }
        } else if matches!(http_status, 502 | 503 | 504) && failover_count.unwrap_or(0) > 0 {
            let detail = if parsed.is_empty() {
                summarize_html_or_http_error(Some(http_status), raw_body)
            } else {
                parsed
            };
            format!(
                "Cloud AI (HTTP {http_status}, failovers={}): {detail}",
                failover_count.unwrap_or(0)
            )
        } else if parsed.is_empty() {
            format!("Gemini 4 Studio request failed (HTTP {http_status})")
        } else {
            format!("Cloud AI (HTTP {http_status}): {parsed}")
        };

        Self {
            http_status,
            code,
            provider_status,
            provider,
            model,
            failover_count,
            attempts,
            retry_after_ms,
            cooldown_until_ms,
            retryable,
            cloud_trace_id,
            message,
        }
    }
}

pub fn retry_backoff_delay(attempt: u32, retry_after_secs: Option<u64>) -> Duration {
    if let Some(secs) = retry_after_secs {
        return Duration::from_secs(secs.min(6));
    }
    let ms = (250u64 << attempt.min(4)).min(4_000);
    Duration::from_millis(ms)
}

pub fn messages_have_image_parts(messages: &[ChatMessagePayload]) -> bool {
    messages.iter().any(|m| {
        m.content_parts.as_ref().is_some_and(|parts| {
            parts
                .iter()
                .any(|p| p.get("type").and_then(|v| v.as_str()) == Some("image_url"))
        })
    })
}

pub fn strip_image_parts_from_messages(messages: &[ChatMessagePayload]) -> Vec<ChatMessagePayload> {
    messages
        .iter()
        .map(|m| {
            let mut cloned = m.clone();
            if let Some(ref parts) = cloned.content_parts {
                let text_parts: Vec<String> = parts
                    .iter()
                    .filter_map(|p| {
                        if p.get("type").and_then(|v| v.as_str()) == Some("text") {
                            p.get("text").and_then(|v| v.as_str()).map(String::from)
                        } else {
                            None
                        }
                    })
                    .collect();
                if cloned.content.trim().is_empty() && !text_parts.is_empty() {
                    cloned.content = text_parts.join("\n\n");
                }
                cloned.content_parts = None;
            }
            cloned
        })
        .collect()
}

pub fn is_multimodal_or_vision_unavailable_error(err_text: &str) -> bool {
    let lower = err_text.to_ascii_lowercase();
    lower.contains("content safety screening")
        || lower.contains("temporarily unavailable")
        || lower.contains("degraded")
        || lower.contains("cannot be invoked")
        || lower.contains("multimodal")
        || lower.contains("image_url")
        || lower.contains("does not support image")
        || lower.contains("unsupported image")
        || lower.contains("503")
        || lower.contains("502")
        || lower.contains("504")
        || lower.contains("429")
        || lower.contains("overloaded")
        || lower.contains("timeout")
        || lower.contains("timed out")
}

pub fn model_supports_vision(model_id: &str) -> bool {
    let lower = model_id.trim().to_ascii_lowercase();
    let stripped = lower
        .strip_prefix("google/")
        .or_else(|| lower.strip_prefix("anthropic/"))
        .or_else(|| lower.strip_prefix("openai/"))
        .unwrap_or(&lower);
    if matches!(
        stripped,
        "gemini-4-kripton"
            | "gemini-4-ultra"
            | "gemini-4-neon"
            | "gemini-4-argon"
            | "gemini-4-lite"
    ) {
        return false;
    }
    let short = stripped.rsplit('/').next().unwrap_or(stripped);
    matches!(
        stripped,
        "gemini-4-carbon"
            | "gemini-4-hydrogen"
            | "skydive-auto"
            | "claude-opus-5-5"
            | "claude-fable-5-2"
            | "gemini-4-vision"
            | "gemini-4-apex"
    ) || short.starts_with("gpt-4o")
        || short.starts_with("gpt-4.1")
        || short.starts_with("gpt-5")
        || short == "o3"
        || short.starts_with("o3-")
        || short.starts_with("o4-mini")
        || short.starts_with("claude-3")
        || short.starts_with("claude-4")
        || short.starts_with("claude-5")
        || short.starts_with("claude-sonnet-4")
        || short.starts_with("claude-opus-4")
        || short.starts_with("claude-haiku-4")
        || short.starts_with("gemini-1.5")
        || short.starts_with("gemini-2")
        || short.starts_with("gemini-3")
        || short.starts_with("qwen4")
        || lower.contains("-vl-")
        || lower.contains("vision")
        || lower.contains("omni")
        || lower.ends_with("-vl")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompletionResult {
    #[serde(skip)]
    pub route: Option<(String, String)>,
    pub content: String,
    pub reasoning_summary: Option<String>,
    pub tool_calls: Vec<ToolCallSpec>,
    pub usage: Option<ProviderUsageRecord>,
    pub finish_reason: String,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_applied: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_latency_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failover_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_trace_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderTestReport {
    pub ok: bool,
    pub provider_id: String,
    pub endpoint: String,
    pub model_checked: Option<String>,
    pub status_code: Option<u16>,
    pub latency_ms: u64,
    pub discovered_models: usize,
    pub message: String,
}

#[derive(Debug, Clone, Copy)]
pub struct StudioModelRoute {
    pub display_id: &'static str,
    pub display_name: &'static str,
    pub brand: &'static str,
    pub legacy_alias: Option<&'static str>,
    pub context_length: u64,
    pub max_output_tokens: u64,
    pub supports_vision: bool,
    pub supports_reasoning: bool,
    pub supported_reasoning_efforts: &'static [&'static str],
    pub default_reasoning_effort: &'static str,
    pub nim_upstream_model: &'static str,
    pub openrouter_upstream_model: &'static str,
    pub tier_order: usize,
}

const EFFORTS_KRIPTON: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const EFFORTS_CARBON: &[&str] = &["off", "low", "medium", "high", "max"];
const EFFORTS_STANDARD: &[&str] = &["off", "low", "medium", "high"];
const EFFORTS_NO_OFF: &[&str] = &["low", "medium", "high"];
const EFFORTS_OPUS: &[&str] = &["off", "low", "medium", "high", "xhigh", "max"];
const EFFORTS_FABLE: &[&str] = &["off", "medium", "high", "xhigh"];

pub fn infer_model_reasoning_capabilities(
    provider_kind: &str,
    model_id: &str,
) -> (bool, Vec<String>, Option<String>) {
    let lower = model_id.trim().to_ascii_lowercase();
    let to_vec = |items: &[&str]| items.iter().map(|s| (*s).to_string()).collect::<Vec<_>>();
    match provider_kind {
        "anthropic" => {
            if lower.contains("claude-3-haiku")
                || lower.contains("claude-3-sonnet")
                || lower.contains("claude-3-opus")
                || lower.contains("claude-3-5")
            {
                return (false, Vec::new(), None);
            }
            if lower.contains("opus-4") || lower.contains("opus-5") || lower.contains("sonnet-4") || lower.contains("sonnet-5") {
                return (true, to_vec(&["off", "low", "medium", "high", "xhigh", "max"]), Some("medium".into()));
            }
            (true, to_vec(&["off", "low", "medium", "high"]), Some("medium".into()))
        }
        "gemini_native" => {
            if lower.contains("1.5") || lower.contains("1.0") || (lower.contains("2.0-flash") && !lower.contains("thinking")) {
                return (false, Vec::new(), None);
            }
            if lower.contains("pro") {
                return (true, to_vec(&["low", "medium", "high", "xhigh"]), Some("medium".into()));
            }
            if lower.contains("2.5") || lower.contains("3.") || lower.contains("4.") || lower.contains("thinking") {
                return (true, to_vec(&["off", "low", "medium", "high"]), Some("medium".into()));
            }
            (false, Vec::new(), None)
        }
        _ => {
            let short = lower.rsplit('/').next().unwrap_or(&lower);
            if short.starts_with("o1") || short.starts_with("o3") || short.starts_with("o4") {
                if short.contains("pro") {
                    return (true, to_vec(&["low", "medium", "high", "xhigh"]), Some("medium".into()));
                }
                return (true, to_vec(&["low", "medium", "high"]), Some("medium".into()));
            }
            if short.contains("gpt-5") {
                return (true, to_vec(&["off", "low", "medium", "high", "xhigh"]), Some("medium".into()));
            }
            if short.contains("deepseek-r1")
                || short.contains("deepseek-reasoner")
                || short.contains("qwq")
            {
                return (true, to_vec(&["low", "medium", "high"]), Some("medium".into()));
            }
            if short.contains("deepseek-v3")
                || short.contains("deepseek-chat")
                || short.contains("qwen3")
                || short.contains("qwen-3")
                || short.contains("qwen4")
                || short.contains("nemotron-3.5")
                || short.contains("nemotron-3-nano-omni")
                || short.contains("glm-4.5")
                || short.contains("glm-4.6")
                || short.contains("glm-5")
                || short.contains("kimi-k2.5")
                || short.contains("minimax-m2")
                || short.contains("minimax-m3")
                || short.contains("grok-4")
                || short.contains("grok-3-mini")
            {
                return (true, to_vec(&["off", "low", "medium", "high"]), Some("medium".into()));
            }
            if short.contains("claude-sonnet-4")
                || short.contains("claude-opus-4")
                || short.contains("claude-3-7")
                || short.contains("claude-3.7")
                || short.contains("gemini-2.5")
                || short.contains("gemini-3")
            {
                return (true, to_vec(&["off", "low", "medium", "high", "max"]), Some("medium".into()));
            }
            (false, Vec::new(), None)
        }
    }
}

pub const DEFAULT_CLOUD_URL: &str = "https://gemini-bots-api.onrender.com";

pub fn cloud_base_url() -> String {
    if let Ok(val) = std::env::var("GEMINI_BOTS_CLOUD_URL") {
        let trimmed = val.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(compiled) = option_env!("GEMINI_BOTS_CLOUD_URL") {
        let trimmed = compiled.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    DEFAULT_CLOUD_URL.to_string()
}

pub const GEMINI_4_ROUTES: &[StudioModelRoute] = &[
    StudioModelRoute {
        display_id: "gemini-4-kripton",
        display_name: "Gemini 4 Kripton",
        brand: "gemini",
        legacy_alias: Some("gemini-4-ultra"),
        context_length: 1_048_576,
        max_output_tokens: 65_536,
        supports_vision: false,
        supports_reasoning: true,
        supported_reasoning_efforts: EFFORTS_KRIPTON,
        default_reasoning_effort: "high",
        nim_upstream_model: "z-ai/glm-5.3-flash",
        openrouter_upstream_model: "z-ai/glm-5.3-flash",
        tier_order: 0,
    },
    StudioModelRoute {
        display_id: "gemini-4-carbon",
        display_name: "Gemini 4 Carbon",
        brand: "gemini",
        legacy_alias: None,
        context_length: 1_048_576,
        max_output_tokens: 65_536,
        supports_vision: true,
        supports_reasoning: true,
        supported_reasoning_efforts: EFFORTS_CARBON,
        default_reasoning_effort: "high",
        nim_upstream_model: "qwen/qwen4-35b-a3b",
        openrouter_upstream_model: "qwen/qwen4-35b-a3b",
        tier_order: 1,
    },
    StudioModelRoute {
        display_id: "gemini-4-neon",
        display_name: "Gemini 4 Neon",
        brand: "gemini",
        legacy_alias: None,
        context_length: 1_048_576,
        max_output_tokens: 32_768,
        supports_vision: false,
        supports_reasoning: true,
        supported_reasoning_efforts: EFFORTS_STANDARD,
        default_reasoning_effort: "medium",
        nim_upstream_model: "qwen/qwen4-35b-a3b",
        openrouter_upstream_model: "qwen/qwen4-35b-a3b",
        tier_order: 2,
    },
    StudioModelRoute {
        display_id: "gemini-4-argon",
        display_name: "Gemini 4 Argon",
        brand: "gemini",
        legacy_alias: None,
        context_length: 262_144,
        max_output_tokens: 32_768,
        supports_vision: false,
        supports_reasoning: true,
        supported_reasoning_efforts: EFFORTS_NO_OFF,
        default_reasoning_effort: "medium",
        nim_upstream_model: "qwen/qwen4-35b-a3b",
        openrouter_upstream_model: "qwen/qwen4-35b-a3b",
        tier_order: 3,
    },
    StudioModelRoute {
        display_id: "gemini-4-hydrogen",
        display_name: "Gemini 4 Hydrogen",
        brand: "gemini",
        legacy_alias: None,
        context_length: 1_048_576,
        max_output_tokens: 16_384,
        supports_vision: true,
        supports_reasoning: true,
        supported_reasoning_efforts: EFFORTS_STANDARD,
        default_reasoning_effort: "low",
        nim_upstream_model: "qwen/qwen4-35b-a3b",
        openrouter_upstream_model: "qwen/qwen4-35b-a3b",
        tier_order: 4,
    },
    StudioModelRoute {
        display_id: "claude-opus-5-5",
        display_name: "Claude Opus 5.5",
        brand: "claude",
        legacy_alias: Some("gemini-4-apex"),
        context_length: 1_048_576,
        max_output_tokens: 65_536,
        supports_vision: true,
        supports_reasoning: true,
        supported_reasoning_efforts: EFFORTS_OPUS,
        default_reasoning_effort: "high",
        nim_upstream_model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        openrouter_upstream_model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        tier_order: 5,
    },
    StudioModelRoute {
        display_id: "claude-fable-5-2",
        display_name: "Claude Fable 5.2",
        brand: "claude",
        legacy_alias: Some("gemini-4-vision"),
        context_length: 131_072,
        max_output_tokens: 32_768,
        supports_vision: true,
        supports_reasoning: true,
        supported_reasoning_efforts: EFFORTS_FABLE,
        default_reasoning_effort: "medium",
        nim_upstream_model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        openrouter_upstream_model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
        tier_order: 6,
    },
];

static SKYDIVE_AUTO_ROUTE: StudioModelRoute = StudioModelRoute {
    display_id: "skydive-auto",
    display_name: "Skydive Auto",
    brand: "gemini",
    legacy_alias: None,
    context_length: 1_048_576,
    max_output_tokens: 32_768,
    supports_vision: true,
    supports_reasoning: true,
    supported_reasoning_efforts: EFFORTS_STANDARD,
    default_reasoning_effort: "low",
    nim_upstream_model: "qwen/qwen4-35b-a3b",
    openrouter_upstream_model: "qwen/qwen4-35b-a3b",
    tier_order: 99,
};

pub fn resolve_studio_model_route(display_id: &str) -> &'static StudioModelRoute {
    let lower = display_id.trim().to_ascii_lowercase();
    let stripped = lower
        .strip_prefix("google/")
        .or_else(|| lower.strip_prefix("anthropic/"))
        .unwrap_or(&lower);
    if stripped == "skydive-auto" {
        return &SKYDIVE_AUTO_ROUTE;
    }
    GEMINI_4_ROUTES
        .iter()
        .find(|r| r.display_id == stripped || r.legacy_alias == Some(stripped))
        .unwrap_or(&GEMINI_4_ROUTES[0])
}

pub fn gemini_4_studio_catalog(now: &str) -> Vec<ModelMetadata> {
    GEMINI_4_ROUTES
        .iter()
        .map(|r| {
            let input_modalities = if r.supports_vision {
                vec!["text".into(), "image".into()]
            } else {
                vec!["text".into()]
            };
            ModelMetadata {
                id: r.display_id.to_string(),
                provider_id: "gemini_studio".to_string(),
                name: r.display_name.to_string(),
                brand: Some(r.brand.to_string()),
                input_modalities,
                output_modalities: vec!["text".into()],
                context_length: Some(r.context_length),
                max_output_tokens: Some(r.max_output_tokens),
                supports_vision: Some(r.supports_vision),
                supports_reasoning: Some(r.supports_reasoning),
                supported_reasoning_efforts: r
                    .supported_reasoning_efforts
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                default_reasoning_effort: Some(r.default_reasoning_effort.to_string()),
                supports_tools: Some(true),
                supports_streaming: Some(true),
                supports_structured_output: Some(true),
                prompt_price_per_m: None,
                completion_price_per_m: None,
                source_note: if r.brand == "claude" {
                    "Claude Studio".to_string()
                } else {
                    "Gemini 4 Studio".to_string()
                },
                last_checked_at: now.to_string(),
                is_coding_candidate: true,
                historical_only: false,
                coding_badge: None,
            }
        })
        .collect()
}

pub fn normalize_byok_provider_kind(provider_id: &str, kind: &str, base_url: &str) -> String {
    let pid = provider_id.trim().to_ascii_lowercase();
    let k = kind.trim().to_ascii_lowercase();
    let url = base_url.trim().to_ascii_lowercase();
    if k == "openai_compat" || k.is_empty() {
        if pid == "openai" || url.contains("api.openai.com") {
            return "openai".to_string();
        }
        if pid == "groq" || url.contains("api.groq.com") {
            return "groq".to_string();
        }
        if pid == "cloudflare_ai" || url.contains("api.cloudflare.com") {
            return "cloudflare_workers_ai".to_string();
        }
    }
    kind.to_string()
}

pub fn sanitize_json_schema_for_gemini(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                if matches!(
                    k.as_str(),
                    "$schema" | "additionalProperties" | "$defs" | "definitions" | "default" | "const"
                ) {
                    continue;
                }
                out.insert(k.clone(), sanitize_json_schema_for_gemini(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => {
            Value::Array(arr.iter().map(sanitize_json_schema_for_gemini).collect())
        }
        other => other.clone(),
    }
}

pub fn list_providers(db: &Database) -> Result<Vec<ProviderConfig>> {
    let mut out = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let mut stmt = conn.prepare(
            "SELECT p.id, p.name, p.kind, p.base_url, p.status, p.is_custom, p.requires_key,
                    p.default_model, p.azure_deployment, p.azure_api_version, p.privacy_note, p.last_checked_at,
                    EXISTS(SELECT 1 FROM secrets s WHERE s.provider_id = p.id) as has_key
             FROM providers p
             ORDER BY CASE WHEN p.id = 'gemini_studio' THEN 0 ELSE 1 END, p.is_custom ASC, p.name ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(ProviderConfig {
                id: r.get(0)?,
                name: r.get(1)?,
                kind: r.get(2)?,
                base_url: r.get(3)?,
                status: r.get(4)?,
                is_custom: r.get::<_, i64>(5)? != 0,
                requires_key: r.get::<_, i64>(6)? != 0,
                default_model: r.get(7)?,
                azure_deployment: r.get(8)?,
                azure_api_version: r.get(9)?,
                privacy_note: r.get(10)?,
                last_checked_at: r.get(11)?,
                has_key: r.get::<_, i64>(12)? != 0,
            })
        })?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        items
    };

    let has_cloud_session = crate::google_auth::has_cloud_or_google_auth(db);
    for p in &mut out {
        p.kind = normalize_byok_provider_kind(&p.id, &p.kind, &p.base_url);
        if p.id == "gemini_studio" {
            let ready = p.has_key || has_cloud_session;
            p.has_key = ready;
            p.status = if ready {
                "Ready".to_string()
            } else {
                "Sign in required".to_string()
            };
        }
    }
    Ok(out)
}

pub fn upsert_custom_provider(
    db: &Database,
    id: Option<String>,
    name: String,
    kind: String,
    base_url: String,
    default_model: Option<String>,
    azure_deployment: Option<String>,
    azure_api_version: Option<String>,
    api_key: Option<String>,
) -> Result<ProviderConfig> {
    let parsed = url::Url::parse(base_url.trim()).context("Invalid base URL format")?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(anyhow!("Only http/https endpoint URLs are accepted"));
    }
    let pid = id.unwrap_or_else(|| format!("custom_{}", uuid::Uuid::new_v4().simple()));
    let privacy = format!("Sent to your configured endpoint ({}).", base_url.trim());
    let requires_key = !matches!(kind.as_str(), "ollama_local" | "lmstudio_local")
        && api_key.as_ref().map(|k| !k.trim().is_empty()).unwrap_or(true);
    let status = if api_key.as_ref().map(|k| !k.trim().is_empty()).unwrap_or(false) || !requires_key {
        "Configurable endpoint".to_string()
    } else {
        "Key required".to_string()
    };

    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO providers(id, name, kind, base_url, status, is_custom, requires_key, default_model, azure_deployment, azure_api_version, privacy_note)
             VALUES (?1,?2,?3,?4,?5,1,?6,?7,?8,?9,?10)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, base_url=excluded.base_url, status=excluded.status, default_model=excluded.default_model, azure_deployment=excluded.azure_deployment, azure_api_version=excluded.azure_api_version, privacy_note=excluded.privacy_note",
            params![
                pid,
                name.trim(),
                kind.trim(),
                base_url.trim().trim_end_matches('/'),
                status,
                if requires_key { 1 } else { 0 },
                default_model,
                azure_deployment,
                azure_api_version,
                privacy
            ],
        )?;
    }

    if let Some(key) = api_key.filter(|k| !k.trim().is_empty()) {
        save_provider_key(db, &pid, key.trim())?;
    }

    list_providers(db)?
        .into_iter()
        .find(|p| p.id == pid)
        .ok_or_else(|| anyhow!("Failed to save provider"))
}

pub fn save_provider_key(db: &Database, provider_id: &str, plaintext_key: &str) -> Result<String> {
    let encrypted = DpapiSecretStore::protect(plaintext_key)?;
    let masked = DpapiSecretStore::mask_secret(plaintext_key);
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute("DELETE FROM secrets WHERE provider_id = ?1", params![provider_id])?;
    conn.execute(
        "INSERT INTO secrets(id, provider_id, encrypted_value, masked_preview, updated_at) VALUES (?1,?2,?3,?4,?5)",
        params![uuid::Uuid::new_v4().to_string(), provider_id, encrypted, masked, now],
    )?;
    conn.execute(
        "UPDATE providers SET status = 'Configurable endpoint' WHERE id = ?1 AND status = 'Key required'",
        params![provider_id],
    )?;
    Ok(masked)
}

pub fn load_provider_key(db: &Database, provider_id: &str) -> Result<Option<String>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare("SELECT encrypted_value FROM secrets WHERE provider_id = ?1 LIMIT 1")?;
    let mut rows = stmt.query(params![provider_id])?;
    if let Some(row) = rows.next()? {
        let enc: String = row.get(0)?;
        return Ok(Some(DpapiSecretStore::unprotect(&enc)?));
    }
    Ok(None)
}

pub fn get_provider(db: &Database, provider_id: &str) -> Result<ProviderConfig> {
    list_providers(db)?
        .into_iter()
        .find(|p| p.id == provider_id)
        .ok_or_else(|| anyhow!("Provider not found: {provider_id}"))
}

fn model_tier_sort_key(m: &ModelMetadata) -> (u8, usize, u8, String, String) {
    if m.provider_id == "gemini_studio" {
        let idx = GEMINI_4_ROUTES
            .iter()
            .position(|r| r.display_id == m.id)
            .unwrap_or(99);
        return (0, idx, if m.historical_only { 1 } else { 0 }, m.provider_id.clone(), m.id.clone());
    }
    (
        1,
        99,
        if m.historical_only { 1 } else { 0 },
        m.provider_id.clone(),
        m.id.clone(),
    )
}

pub fn list_cached_models(db: &Database, provider_id: Option<&str>, include_non_coding: bool) -> Result<Vec<ModelMetadata>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let sql = if provider_id.is_some() {
        "SELECT metadata_json, is_coding_candidate, historical_only FROM model_catalog_cache WHERE provider_id = ?1 ORDER BY historical_only ASC, model_id ASC"
    } else {
        "SELECT metadata_json, is_coding_candidate, historical_only FROM model_catalog_cache ORDER BY historical_only ASC, provider_id ASC, model_id ASC"
    };
    let mut stmt = conn.prepare(sql)?;
    let mut out = Vec::new();
    let map_row = |json_str: String, is_coding: i64, hist: i64| -> Option<ModelMetadata> {
        let mut m: ModelMetadata = serde_json::from_str(&json_str).ok()?;
        m.is_coding_candidate = is_coding != 0;
        m.historical_only = hist != 0;
        Some(m)
    };

    if let Some(pid) = provider_id {
        let rows = stmt.query_map(params![pid], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        })?;
        for r in rows {
            let (j, c, h) = r?;
            if let Some(m) = map_row(j, c, h) {
                if include_non_coding || m.is_coding_candidate {
                    out.push(m);
                }
            }
        }
    } else {
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        })?;
        for r in rows {
            let (j, c, h) = r?;
            if let Some(m) = map_row(j, c, h) {
                if include_non_coding || m.is_coding_candidate {
                    out.push(m);
                }
            }
        }
    }

    // Attach measured coding badges when present.
    for m in &mut out {
        if let Ok(mut bstmt) = conn.prepare(
            "SELECT tier, model_version, eval_date, sample_count, pass_rate, median_ms, cost_per_solved_usd, external_benchmark_note
             FROM coding_benchmarks WHERE model_id = ?1 LIMIT 1",
        ) {
            if let Ok(badge) = bstmt.query_row(params![m.id], |r| {
                Ok(CodingBadge {
                    tier: r.get(0)?,
                    model_version: r.get(1)?,
                    eval_date: r.get(2)?,
                    sample_count: r.get::<_, u32>(3)?,
                    pass_rate: r.get(4)?,
                    median_ms: r.get::<_, u64>(5)?,
                    cost_per_solved_usd: r.get(6)?,
                    external_benchmark_note: r.get(7)?,
                })
            }) {
                m.coding_badge = Some(badge);
            }
        }
    }

    out.sort_by_key(model_tier_sort_key);
    Ok(out)
}

pub fn save_coding_benchmark(db: &Database, model_id: &str, badge: &CodingBadge) -> Result<()> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT OR REPLACE INTO coding_benchmarks(model_id, tier, model_version, eval_date, sample_count, pass_rate, median_ms, cost_per_solved_usd, external_benchmark_note)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        params![
            model_id,
            badge.tier,
            badge.model_version,
            badge.eval_date,
            badge.sample_count,
            badge.pass_rate,
            badge.median_ms,
            badge.cost_per_solved_usd,
            badge.external_benchmark_note
        ],
    )?;
    Ok(())
}

pub fn is_coding_model(id: &str, output_modalities: &[String]) -> bool {
    let lower = id.to_ascii_lowercase();
    let excluded = [
        "embed",
        "embedding",
        "rerank",
        "bge-",
        "moderation",
        "llama-guard",
        "shieldgemma",
        "whisper",
        "tts",
        "flux",
        "sdxl",
        "dall-e",
        "stable-diffusion",
        "imagen",
        "safety",
    ];
    if excluded.iter().any(|k| lower.contains(k)) {
        return false;
    }
    if !output_modalities.is_empty() && !output_modalities.iter().any(|m| m == "text") {
        return false;
    }
    true
}

pub async fn refresh_provider_models(db: &Database, provider_id: &str) -> Result<Vec<ModelMetadata>> {
    let provider = get_provider(db, provider_id)?;
    let key = load_provider_key(db, provider_id)?;
    if provider.kind != "gemini_studio" && provider.requires_key && key.is_none() {
        return Err(anyhow!("API key is not configured for {}", provider.name));
    }

    let client = SHARED_LLM_CLIENT.clone();
    let now = Utc::now().to_rfc3339();
    let mut fetched: Vec<ModelMetadata> = Vec::new();

    match provider.kind.as_str() {
        "gemini_studio" => {
            if let Some(local_key) = key.clone() {
                let resp = client
                    .get("https://integrate.api.nvidia.com/v1/models")
                    .header(AUTHORIZATION, format!("Bearer {local_key}"))
                    .send()
                    .await
                    .map_err(|e| anyhow!("Gemini 4 Studio connection failed: {}", sanitize_studio_error(&e.to_string())))?;
                if !resp.status().is_success() {
                    let st = resp.status();
                    let txt = resp.text().await.unwrap_or_default();
                    return Err(anyhow!("Gemini 4 Studio connection error ({st}): {}", extract_cloud_error_message(&txt)));
                }
                fetched = gemini_4_studio_catalog(&now);
            } else {
                let mut jwt = crate::google_auth::ensure_cloud_access_token(db).await?;
                let base = cloud_base_url();
                let mut resp = client
                    .get(format!("{base}/v1/models"))
                    .header(AUTHORIZATION, format!("Bearer {jwt}"))
                    .header("x-studio-client", crate::google_auth::studio_client_header())
                    .send()
                    .await
                    .map_err(|e| anyhow!("Gemini Bots Cloud connection failed: {}", sanitize_studio_error(&e.to_string())))?;
                if resp.status().as_u16() == 401 {
                    jwt = crate::google_auth::force_refresh_cloud_access_token(db).await?;
                    resp = client
                        .get(format!("{base}/v1/models"))
                        .header(AUTHORIZATION, format!("Bearer {jwt}"))
                        .header("x-studio-client", crate::google_auth::studio_client_header())
                        .send()
                        .await
                        .map_err(|e| anyhow!("Gemini Bots Cloud connection failed: {}", sanitize_studio_error(&e.to_string())))?;
                }
                if resp.status().as_u16() == 404 {
                    resp = client
                        .get(format!("{base}/healthz"))
                        .send()
                        .await
                        .map_err(|e| anyhow!("Gemini Bots Cloud connection failed: {}", sanitize_studio_error(&e.to_string())))?;
                }
                if !resp.status().is_success() {
                    let st = resp.status();
                    let txt = resp.text().await.unwrap_or_default();
                    let msg = extract_cloud_error_message(&txt);
                    return Err(anyhow!(
                        "Gemini Bots Cloud error ({st}): {}",
                        if msg.is_empty() { st.to_string() } else { msg }
                    ));
                }
                fetched = gemini_4_studio_catalog(&now);
            }
        }
        "anthropic" => {
            let mut req = client
                .get(format!("{}/v1/models", provider.base_url.trim_end_matches('/')))
                .header("anthropic-version", "2023-06-01");
            if let Some(k) = &key {
                req = req.header("x-api-key", k);
            }
            let resp = req.send().await?;
            if !resp.status().is_success() {
                let st = resp.status();
                let txt = resp.text().await.unwrap_or_default();
                let clean = summarize_html_or_http_error(Some(st.as_u16()), &txt);
                return Err(anyhow!("Anthropic catalog error ({st}): {clean}"));
            }
            let body: Value = resp.json().await?;
            if let Some(arr) = body.get("data").and_then(|v| v.as_array()) {
                for item in arr {
                    let id = item.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                    if id.is_empty() {
                        continue;
                    }
                    let name = item
                        .get("display_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&id)
                        .to_string();
                    let coding = is_coding_model(&id, &["text".to_string()]);
                    let (sup_r, eff_r, def_r) = infer_model_reasoning_capabilities("anthropic", &id);
                    fetched.push(ModelMetadata {
                        id,
                        provider_id: provider_id.to_string(),
                        name,
                        brand: Some("claude".to_string()),
                        input_modalities: vec!["text".into(), "image".into()],
                        output_modalities: vec!["text".into()],
                        context_length: Some(200_000),
                        max_output_tokens: Some(16_384),
                        supports_vision: Some(true),
                        supports_reasoning: Some(sup_r),
                        supported_reasoning_efforts: eff_r,
                        default_reasoning_effort: def_r,
                        supports_tools: Some(true),
                        supports_streaming: Some(true),
                        supports_structured_output: Some(true),
                        prompt_price_per_m: None,
                        completion_price_per_m: None,
                        source_note: "Anthropic /v1/models".to_string(),
                        last_checked_at: now.clone(),
                        is_coding_candidate: coding,
                        historical_only: false,
                        coding_badge: None,
                    });
                }
            }
        }
        "gemini_native" => {
            let k = key.as_deref().unwrap_or_default();
            let url = format!("{}/models", provider.base_url.trim_end_matches('/'));
            let resp = client.get(&url).header("x-goog-api-key", k).send().await?;
            if !resp.status().is_success() {
                let st = resp.status();
                let txt = resp.text().await.unwrap_or_default();
                let clean = summarize_html_or_http_error(Some(st.as_u16()), &txt);
                return Err(anyhow!("Gemini native catalog error ({st}): {clean}"));
            }
            let body: Value = resp.json().await?;
            if let Some(arr) = body.get("models").and_then(|v| v.as_array()) {
                for item in arr {
                    let raw_name = item.get("name").and_then(|v| v.as_str()).unwrap_or_default();
                    let id = raw_name.strip_prefix("models/").unwrap_or(raw_name).to_string();
                    if id.is_empty() {
                        continue;
                    }
                    let display = item
                        .get("displayName")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&id)
                        .to_string();
                    let ctx = item.get("inputTokenLimit").and_then(|v| v.as_u64());
                    let out_lim = item.get("outputTokenLimit").and_then(|v| v.as_u64());
                    let methods: Vec<String> = item
                        .get("supportedGenerationMethods")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    let can_chat = methods.is_empty() || methods.iter().any(|m| m == "generateContent");
                    let coding = can_chat && is_coding_model(&id, &["text".to_string()]);
                    let (sup_r, eff_r, def_r) = infer_model_reasoning_capabilities("gemini_native", &id);
                    fetched.push(ModelMetadata {
                        id,
                        provider_id: provider_id.to_string(),
                        name: display,
                        brand: Some("gemini".to_string()),
                        input_modalities: vec!["text".into()],
                        output_modalities: if can_chat { vec!["text".into()] } else { vec!["embedding".into()] },
                        context_length: ctx,
                        max_output_tokens: out_lim,
                        supports_vision: None,
                        supports_reasoning: Some(sup_r),
                        supported_reasoning_efforts: eff_r,
                        default_reasoning_effort: def_r,
                        supports_tools: Some(can_chat),
                        supports_streaming: Some(can_chat),
                        supports_structured_output: Some(can_chat),
                        prompt_price_per_m: None,
                        completion_price_per_m: None,
                        source_note: "Google Generative Language API".to_string(),
                        last_checked_at: now.clone(),
                        is_coding_candidate: coding,
                        historical_only: false,
                        coding_badge: None,
                    });
                }
            }
        }
        "azure_openai" => {
            if let Some(dep) = &provider.azure_deployment {
                let (sup_r, eff_r, def_r) = infer_model_reasoning_capabilities("azure_openai", dep);
                fetched.push(ModelMetadata {
                    id: dep.clone(),
                    provider_id: provider_id.to_string(),
                    name: format!("Azure deployment: {dep}"),
                    brand: None,
                    input_modalities: vec!["text".into()],
                    output_modalities: vec!["text".into()],
                    context_length: None,
                    max_output_tokens: None,
                    supports_vision: None,
                    supports_reasoning: Some(sup_r),
                    supported_reasoning_efforts: eff_r,
                    default_reasoning_effort: def_r,
                    supports_tools: None,
                    supports_streaming: Some(true),
                    supports_structured_output: None,
                    prompt_price_per_m: None,
                    completion_price_per_m: None,
                    source_note: "Azure deployment konfiguratsiyasi".to_string(),
                    last_checked_at: now.clone(),
                    is_coding_candidate: true,
                    historical_only: false,
                    coding_badge: None,
                });
            }
        }
        _ => {
            let url = format!("{}/models", provider.base_url.trim_end_matches('/'));
            let mut req = client.get(&url);
            if let Some(k) = &key {
                req = req.header(AUTHORIZATION, format!("Bearer {k}"));
            }
            let resp = req.send().await?;
            if !resp.status().is_success() {
                let st = resp.status();
                let txt = resp.text().await.unwrap_or_default();
                let clean = summarize_html_or_http_error(Some(st.as_u16()), &txt);
                return Err(anyhow!("{} catalog error ({st}): {clean}", provider.name));
            }
            let body: Value = resp.json().await?;
            if let Some(arr) = body.get("data").and_then(|v| v.as_array()) {
                for item in arr {
                    let id = item.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                    if id.is_empty() {
                        continue;
                    }
                    let name = item.get("name").and_then(|v| v.as_str()).unwrap_or(&id).to_string();
                    let ctx = item.get("context_length").and_then(|v| v.as_u64());
                    let max_out = item
                        .get("top_provider")
                        .and_then(|t| t.get("max_completion_tokens"))
                        .and_then(|v| v.as_u64());

                    let supports_tools = item
                        .get("supported_parameters")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().any(|p| p.as_str() == Some("tools")));

                    let input_mod = item
                        .get("architecture")
                        .and_then(|a| a.get("input_modalities"))
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                        .unwrap_or_else(|| vec!["text".into()]);

                    let output_mod: Vec<String> = item
                        .get("architecture")
                        .and_then(|a| a.get("output_modalities"))
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                        .unwrap_or_else(|| vec!["text".into()]);

                    let parse_price = |field: &str| -> Option<f64> {
                        item.get("pricing")
                            .and_then(|p| p.get(field))
                            .and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| v.as_f64()))
                            .map(|per_tok| per_tok * 1_000_000.0)
                    };

                    let coding = is_coding_model(&id, &output_mod);
                    let has_vis = input_mod.iter().any(|m| m == "image");
                    let (sup_r, eff_r, def_r) = infer_model_reasoning_capabilities(&provider.kind, &id);
                    fetched.push(ModelMetadata {
                        id,
                        provider_id: provider_id.to_string(),
                        name,
                        brand: None,
                        input_modalities: input_mod,
                        output_modalities: output_mod,
                        context_length: ctx,
                        max_output_tokens: max_out,
                        supports_vision: Some(has_vis),
                        supports_reasoning: Some(sup_r),
                        supported_reasoning_efforts: eff_r,
                        default_reasoning_effort: def_r,
                        supports_tools,
                        supports_streaming: Some(true),
                        supports_structured_output: None,
                        prompt_price_per_m: parse_price("prompt"),
                        completion_price_per_m: parse_price("completion"),
                        source_note: format!("{} /v1/models", provider.name),
                        last_checked_at: now.clone(),
                        is_coding_candidate: coding,
                        historical_only: false,
                        coding_badge: None,
                    });
                }
            }
        }
    }

    // Persist cache: mark missing previously-cached models as historical_only instead of deleting history!
    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "UPDATE model_catalog_cache SET historical_only = 1 WHERE provider_id = ?1",
            params![provider_id],
        )?;
        for m in &fetched {
            let mjson = serde_json::to_string(m)?;
            conn.execute(
                "INSERT INTO model_catalog_cache(provider_id, model_id, metadata_json, is_coding_candidate, historical_only, fetched_at)
                 VALUES (?1,?2,?3,?4,0,?5)
                 ON CONFLICT(provider_id, model_id) DO UPDATE SET metadata_json=excluded.metadata_json, is_coding_candidate=excluded.is_coding_candidate, historical_only=0, fetched_at=excluded.fetched_at",
                params![provider_id, m.id, mjson, if m.is_coding_candidate { 1 } else { 0 }, now],
            )?;
        }
        conn.execute(
            "UPDATE providers SET status = 'Verified', last_checked_at = ?2 WHERE id = ?1",
            params![provider_id, now],
        )?;
    }

    list_cached_models(db, Some(provider_id), false)
}

pub async fn test_provider_connection(db: &Database, provider_id: &str) -> Result<ProviderTestReport> {
    let start = Instant::now();
    let provider = get_provider(db, provider_id)?;
    match refresh_provider_models(db, provider_id).await {
        Ok(models) => Ok(ProviderTestReport {
            ok: true,
            provider_id: provider.id,
            endpoint: provider.base_url,
            model_checked: models.first().map(|m| m.id.clone()),
            status_code: Some(200),
            latency_ms: start.elapsed().as_millis() as u64,
            discovered_models: models.len(),
            message: format!("Connected: {} coding models verified", models.len()),
        }),
        Err(err) => Ok(ProviderTestReport {
            ok: false,
            provider_id: provider.id,
            endpoint: provider.base_url,
            model_checked: provider.default_model,
            status_code: None,
            latency_ms: start.elapsed().as_millis() as u64,
            discovered_models: 0,
            message: err.to_string(),
        }),
    }
}

#[derive(Debug, Clone)]
pub enum StreamDelta {
    Content(String),
    Reasoning(String),
    ToolCallProgress {
        index: usize,
        id: String,
        name: String,
        arguments_so_far: String,
    },
}

#[derive(Debug, Clone, Default)]
pub struct CompletionRequestOptions<'a> {
    pub reasoning_effort: Option<&'a str>,
    pub disable_thinking: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum StreamSplitMode {
    #[default]
    Normal,
    Think(&'static str),
    ToolMarkup(&'static str),
}

const THINK_TAGS: &[(&str, &str)] = &[
    ("<think>", "</think>"),
    ("<thinking>", "</thinking>"),
    ("<thought>", "</thought>"),
];

const TOOL_MARKUP_TAGS: &[(&str, &str)] = &[
    ("<minimax:tool_call>", "</minimax:tool_call>"),
    ("<function_calls>", "</function_calls>"),
    ("<function_call>", "</function_call>"),
    ("<tool_calls>", "</tool_calls>"),
    ("<tool_call>", "</tool_call>"),
    ("<function=", "</function>"),
    ("<invoke", "</invoke>"),
    ("[TOOL_CALLS]", "[/TOOL_CALLS]"),
    ("[TOOL_CALL]", "[/TOOL_CALL]"),
    ("<｜tool▁calls▁begin｜>", "<｜tool▁calls▁end｜>"),
    ("<｜tool▁call▁begin｜>", "<｜tool▁call▁end｜>"),
    ("<|tool_calls_begin|>", "<|tool_calls_end|>"),
    ("<|tool_call_begin|>", "<|tool_call_end|>"),
];

#[derive(Debug, Default)]
struct ThinkTagSplitter {
    mode: StreamSplitMode,
    pending: String,
    emitted_content_any: bool,
    captured_tool_markup: String,
}

impl ThinkTagSplitter {
    fn find_earliest_open_tag(haystack: &str) -> Option<(usize, usize, StreamSplitMode)> {
        let lower = haystack.to_ascii_lowercase();
        let mut best: Option<(usize, usize, StreamSplitMode)> = None;
        for &(open, close) in THINK_TAGS {
            if let Some(pos) = lower.find(open) {
                if best.is_none_or(|b| pos < b.0) {
                    best = Some((pos, open.len(), StreamSplitMode::Think(close)));
                }
            }
        }
        for &(open, close) in TOOL_MARKUP_TAGS {
            let pos_opt = if open.is_ascii() {
                lower.find(&open.to_ascii_lowercase())
            } else {
                haystack.find(open)
            };
            if let Some(pos) = pos_opt {
                if best.is_none_or(|b| pos < b.0) {
                    best = Some((pos, open.len(), StreamSplitMode::ToolMarkup(close)));
                }
            }
        }
        best
    }

    fn max_partial_open_hold(pending: &str) -> usize {
        let bytes = pending.as_bytes();
        let mut hold = 0usize;
        for &(open, _) in THINK_TAGS.iter().chain(TOOL_MARKUP_TAGS.iter()) {
            let open_bytes = open.as_bytes();
            let max_k = (open_bytes.len().saturating_sub(1)).min(bytes.len());
            for k in (1..=max_k).rev() {
                if k <= hold {
                    break;
                }
                let start = bytes.len() - k;
                if !pending.is_char_boundary(start) {
                    continue;
                }
                let matched = if open.is_ascii() {
                    bytes[start..].eq_ignore_ascii_case(&open_bytes[..k])
                } else {
                    bytes[start..] == open_bytes[..k]
                };
                if matched {
                    hold = k;
                    break;
                }
            }
        }
        hold
    }

    fn max_partial_close_hold(pending: &str, close: &str) -> usize {
        let bytes = pending.as_bytes();
        let close_bytes = close.as_bytes();
        let max_k = (close_bytes.len().saturating_sub(1)).min(bytes.len());
        for k in (1..=max_k).rev() {
            let start = bytes.len() - k;
            if !pending.is_char_boundary(start) {
                continue;
            }
            let matched = if close.is_ascii() {
                bytes[start..].eq_ignore_ascii_case(&close_bytes[..k])
            } else {
                bytes[start..] == close_bytes[..k]
            };
            if matched {
                return k;
            }
        }
        0
    }

    fn push<F: FnMut(StreamDelta)>(&mut self, chunk: &str, out_content: &mut String, out_reasoning: &mut String, mut emit: F) {
        if chunk.is_empty() {
            return;
        }
        self.pending.push_str(chunk);
        loop {
            match self.mode {
                StreamSplitMode::Normal => {
                    if let Some((pos, open_len, next_mode)) = Self::find_earliest_open_tag(&self.pending) {
                        let seg = self.pending[..pos].to_string();
                        self.emit_segment(&seg, out_content, out_reasoning, &mut emit);
                        let tag_slice = self.pending[pos..pos + open_len].to_string();
                        self.pending.drain(..pos + open_len);
                        if matches!(next_mode, StreamSplitMode::ToolMarkup(_)) {
                            self.captured_tool_markup.push_str(&tag_slice);
                        }
                        self.mode = next_mode;
                        continue;
                    }
                    let hold = Self::max_partial_open_hold(&self.pending);
                    let mut emit_len = self.pending.len().saturating_sub(hold);
                    while emit_len > 0 && !self.pending.is_char_boundary(emit_len) {
                        emit_len -= 1;
                    }
                    if emit_len > 0 {
                        let seg = self.pending[..emit_len].to_string();
                        self.emit_segment(&seg, out_content, out_reasoning, &mut emit);
                        self.pending.drain(..emit_len);
                    }
                    break;
                }
                StreamSplitMode::Think(close_tag) | StreamSplitMode::ToolMarkup(close_tag) => {
                    let close_pos = if close_tag.is_ascii() {
                        self.pending.to_ascii_lowercase().find(close_tag)
                    } else {
                        self.pending.find(close_tag)
                    };
                    if let Some(pos) = close_pos {
                        let seg = self.pending[..pos].to_string();
                        self.emit_segment(&seg, out_content, out_reasoning, &mut emit);
                        if matches!(self.mode, StreamSplitMode::ToolMarkup(_)) {
                            self.captured_tool_markup.push_str(close_tag);
                            self.captured_tool_markup.push('\n');
                        }
                        self.pending.drain(..pos + close_tag.len());
                        self.mode = StreamSplitMode::Normal;
                        continue;
                    }
                    let hold = Self::max_partial_close_hold(&self.pending, close_tag);
                    let mut emit_len = self.pending.len().saturating_sub(hold);
                    while emit_len > 0 && !self.pending.is_char_boundary(emit_len) {
                        emit_len -= 1;
                    }
                    if emit_len > 0 {
                        let seg = self.pending[..emit_len].to_string();
                        self.emit_segment(&seg, out_content, out_reasoning, &mut emit);
                        self.pending.drain(..emit_len);
                    }
                    break;
                }
            }
        }
    }

    fn flush<F: FnMut(StreamDelta)>(&mut self, out_content: &mut String, out_reasoning: &mut String, mut emit: F) {
        if !self.pending.is_empty() {
            let tail = std::mem::take(&mut self.pending);
            self.emit_segment(&tail, out_content, out_reasoning, &mut emit);
        }
    }

    fn emit_segment<F: FnMut(StreamDelta)>(&mut self, seg: &str, out_content: &mut String, out_reasoning: &mut String, emit: &mut F) {
        if seg.is_empty() {
            return;
        }
        match self.mode {
            StreamSplitMode::Think(_) => {
                out_reasoning.push_str(seg);
                emit(StreamDelta::Reasoning(seg.to_string()));
            }
            StreamSplitMode::ToolMarkup(_) => {
                // Capture tool-call markup for structured parsing WITHOUT streaming raw tags/JSON to UI.
                self.captured_tool_markup.push_str(seg);
            }
            StreamSplitMode::Normal => {
                let cleaned = if !self.emitted_content_any && !out_reasoning.is_empty() {
                    seg.trim_start_matches(['\r', '\n'])
                } else {
                    seg
                };
                if !cleaned.is_empty() {
                    self.emitted_content_any = true;
                    out_content.push_str(cleaned);
                    // Suppress sentinel comments from live UI stream while keeping them in out_content for goal gate checks
                    let visible_delta = cleaned
                        .replace("<!-- GOAL_COMPLETE -->", "")
                        .replace("<!-- GOAL_CANCELLED -->", "");
                    if !visible_delta.is_empty() {
                        emit(StreamDelta::Content(visible_delta));
                    }
                }
            }
        }
    }
}

fn strip_delimited_span(input: &str, open_pat: &str, close_pat: Option<&str>, case_insensitive: bool) -> String {
    let mut out = input.to_string();
    loop {
        let pos = if case_insensitive {
            out.to_ascii_lowercase().find(&open_pat.to_ascii_lowercase())
        } else {
            out.find(open_pat)
        };
        let Some(start) = pos else { break };
        if let Some(close) = close_pat {
            let rest = &out[start + open_pat.len()..];
            let end_rel = if case_insensitive {
                rest.to_ascii_lowercase().find(&close.to_ascii_lowercase())
            } else {
                rest.find(close)
            };
            if let Some(rel) = end_rel {
                let end = start + open_pat.len() + rel + close.len();
                out.replace_range(start..end, "");
                continue;
            }
        }
        out.truncate(start);
        break;
    }
    out
}

fn find_matching_brace_end(s: &str, open_idx: usize) -> Option<usize> {
    let mut depth = 0i32;
    let mut in_str = false;
    let mut esc = false;
    for (rel, ch) in s[open_idx..].char_indices() {
        if in_str {
            if esc {
                esc = false;
            } else if ch == '\\' {
                esc = true;
            } else if ch == '"' {
                in_str = false;
            }
            continue;
        }
        match ch {
            '"' => in_str = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(open_idx + rel + ch.len_utf8());
                }
            }
            _ => {}
        }
    }
    None
}

fn parse_tool_json_value(v: &Value, out_tools: &mut Vec<ToolCallSpec>) {
    if let Some(arr) = v.get("tool_calls").and_then(|x| x.as_array()) {
        for item in arr {
            parse_tool_json_value(item, out_tools);
        }
        return;
    }
    if let Some(arr) = v.as_array() {
        for item in arr {
            parse_tool_json_value(item, out_tools);
        }
        return;
    }
    let fn_obj = v.get("function").filter(|f| f.is_object()).unwrap_or(v);
    let name = fn_obj
        .get("name")
        .or_else(|| fn_obj.get("tool"))
        .or_else(|| fn_obj.get("tool_name"))
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(name) = name else { return };
    if name.contains(' ') || name.len() > 80 {
        return;
    }
    let args_val = fn_obj
        .get("arguments")
        .or_else(|| fn_obj.get("parameters"))
        .or_else(|| fn_obj.get("params"))
        .or_else(|| fn_obj.get("input"));
    let Some(args_val) = args_val else { return };
    let args_json = if let Some(s) = args_val.as_str() {
        if s.trim().is_empty() { "{}".to_string() } else { s.trim().to_string() }
    } else if args_val.is_object() {
        args_val.to_string()
    } else {
        return;
    };
    let id = v
        .get("id")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("text_call_{}", out_tools.len() + 1));
    if !out_tools.iter().any(|existing| existing.name == name && existing.arguments_json == args_json) {
        out_tools.push(ToolCallSpec {
            id,
            name: name.to_string(),
            arguments_json: args_json,
        });
    }
}

fn parse_xml_tool_invocations(raw: &str, out_tools: &mut Vec<ToolCallSpec>) {
    // Handles <invoke name="tool_name"><parameter name="k">v</parameter></invoke>
    // and <function=tool_name><parameter=k>v</parameter></function>
    let mut cursor = 0usize;
    while cursor < raw.len() {
        let slice = &raw[cursor..];
        let lower = slice.to_ascii_lowercase();
        if let Some(inv_rel) = lower.find("<invoke") {
            let start = cursor + inv_rel;
            let rest = &raw[start..];
            if let Some(gt_rel) = rest.find('>') {
                let header = &rest[..gt_rel];
                let end_rel = rest.to_ascii_lowercase().find("</invoke>").unwrap_or(rest.len());
                let body = &rest[gt_rel + 1..end_rel];
                if let Some(name_start) = header.find("name=\"") {
                    let after = &header[name_start + 6..];
                    if let Some(q) = after.find('"') {
                        let tool_name = after[..q].trim();
                        let mut params = serde_json::Map::new();
                        let mut p_cur = 0usize;
                        while p_cur < body.len() {
                            let b_slice = &body[p_cur..];
                            let Some(ps) = b_slice.to_ascii_lowercase().find("<parameter") else { break };
                            let p_rest = &b_slice[ps..];
                            let Some(pgt) = p_rest.find('>') else { break };
                            let p_hdr = &p_rest[..pgt];
                            let p_end = p_rest.to_ascii_lowercase().find("</parameter>").unwrap_or(p_rest.len());
                            let val_raw = p_rest[pgt + 1..p_end].trim();
                            let p_name = if let Some(ns) = p_hdr.find("name=\"") {
                                let a = &p_hdr[ns + 6..];
                                a.find('"').map(|q2| a[..q2].trim()).unwrap_or("")
                            } else if let Some(eq) = p_hdr.find('=') {
                                p_hdr[eq + 1..].trim().trim_matches('"')
                            } else {
                                ""
                            };
                            if !p_name.is_empty() {
                                let parsed_val = serde_json::from_str::<Value>(val_raw)
                                    .unwrap_or_else(|_| Value::String(val_raw.to_string()));
                                params.insert(p_name.to_string(), parsed_val);
                            }
                            p_cur += ps + p_end + "</parameter>".len().min(p_rest.len().saturating_sub(p_end));
                            if p_end == p_rest.len() {
                                break;
                            }
                        }
                        if !tool_name.is_empty() {
                            let args_json = Value::Object(params).to_string();
                            if !out_tools.iter().any(|t| t.name == tool_name && t.arguments_json == args_json) {
                                out_tools.push(ToolCallSpec {
                                    id: format!("xml_call_{}", out_tools.len() + 1),
                                    name: tool_name.to_string(),
                                    arguments_json: args_json,
                                });
                            }
                        }
                    }
                }
                cursor = start + end_rel + 1;
                continue;
            }
        }
        break;
    }

    let mut f_cur = 0usize;
    while f_cur < raw.len() {
        let slice = &raw[f_cur..];
        let lower = slice.to_ascii_lowercase();
        let Some(fs) = lower.find("<function=") else { break };
        let start = f_cur + fs;
        let rest = &raw[start..];
        let Some(gt) = rest.find('>') else { break };
        let tool_name = rest[10..gt].trim().trim_matches('"');
        let end_rel = rest.to_ascii_lowercase().find("</function>").unwrap_or(rest.len());
        let body = &rest[gt + 1..end_rel];
        let mut params = serde_json::Map::new();
        let mut p_cur = 0usize;
        while p_cur < body.len() {
            let b_slice = &body[p_cur..];
            let Some(ps) = b_slice.to_ascii_lowercase().find("<parameter=") else { break };
            let p_rest = &b_slice[ps..];
            let Some(pgt) = p_rest.find('>') else { break };
            let p_name = p_rest[11..pgt].trim().trim_matches('"');
            let p_end = p_rest.to_ascii_lowercase().find("</parameter>").unwrap_or(p_rest.len());
            let val_raw = p_rest[pgt + 1..p_end].trim();
            if !p_name.is_empty() {
                let parsed_val = serde_json::from_str::<Value>(val_raw)
                    .unwrap_or_else(|_| Value::String(val_raw.to_string()));
                params.insert(p_name.to_string(), parsed_val);
            }
            p_cur += ps + p_end + 1;
        }
        if !tool_name.is_empty() {
            let args_json = Value::Object(params).to_string();
            if !out_tools.iter().any(|t| t.name == tool_name && t.arguments_json == args_json) {
                out_tools.push(ToolCallSpec {
                    id: format!("fn_call_{}", out_tools.len() + 1),
                    name: tool_name.to_string(),
                    arguments_json: args_json,
                });
            }
        }
        f_cur = start + end_rel + 1;
    }
}

/// Removes any raw model tool-call markup (`<tool_call>`, `<minimax:tool_call>`,
/// `<invoke>`, `<function=...>`, `[TOOL_CALL]`, DeepSeek tool delimiters, `call:default_api:...`,
/// standalone JSON tool payloads, and completion sentinels) before displaying or storing text.
pub fn sanitize_visible_assistant_text(raw: &str) -> String {
    let mut out = raw.to_string();
    for &(open, close) in TOOL_MARKUP_TAGS {
        out = strip_delimited_span(&out, open, Some(close), open.is_ascii());
    }
    for &(open, close) in THINK_TAGS {
        out = strip_delimited_span(&out, open, Some(close), true);
    }
    out = out
        .replace("<!-- GOAL_COMPLETE -->", "")
        .replace("<!-- GOAL_CANCELLED -->", "");

    // Strip `call:default_api:tool_name{...}` and standalone JSON tool call objects
    let mut idx = 0usize;
    let mut stripped = String::with_capacity(out.len());
    while idx < out.len() {
        let rest = &out[idx..];
        let trimmed_line = rest.trim_start_matches([' ', '\t']);
        let leading_ws = rest.len() - trimmed_line.len();
        if let Some(after_call) = trimmed_line.strip_prefix("call:") {
            if let Some(brace_rel) = after_call.find('{') {
                let fn_part = after_call[..brace_rel].trim();
                if !fn_part.is_empty() && fn_part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':') {
                    let abs_brace = idx + leading_ws + "call:".len() + brace_rel;
                    if let Some(end_brace) = find_matching_brace_end(&out, abs_brace) {
                        idx = end_brace;
                        continue;
                    }
                }
            }
        }
        if trimmed_line.starts_with('{') && (idx == 0 || out[..idx].ends_with('\n')) {
            let abs_brace = idx + leading_ws;
            if let Some(end_brace) = find_matching_brace_end(&out, abs_brace) {
                let candidate = &out[abs_brace..end_brace];
                if let Ok(v) = serde_json::from_str::<Value>(candidate) {
                    let mut tmp = Vec::new();
                    parse_tool_json_value(&v, &mut tmp);
                    if !tmp.is_empty() {
                        idx = end_brace;
                        continue;
                    }
                }
            }
        }
        if let Some(ch) = rest.chars().next() {
            stripped.push(ch);
            idx += ch.len_utf8();
        } else {
            break;
        }
    }

    // Also remove empty markdown ```json / ```tool_call fences left after stripping
    let mut cleaned_lines: Vec<&str> = Vec::new();
    let lines: Vec<&str> = stripped.lines().collect();
    let mut i = 0usize;
    while i < lines.len() {
        let tr = lines[i].trim();
        if (tr == "```json" || tr == "```tool_call" || tr == "```")
            && i + 1 < lines.len()
            && lines[i + 1].trim() == "```"
        {
            i += 2;
            continue;
        }
        cleaned_lines.push(lines[i]);
        i += 1;
    }
    let joined = cleaned_lines.join("\n");
    joined.trim().to_string()
}

pub(crate) fn extract_textual_tool_calls_and_sanitize(
    captured_markup: &str,
    content: &mut String,
    out_tools: &mut Vec<ToolCallSpec>,
) {
    let had_structured = !out_tools.is_empty();
    let mut extracted = Vec::new();
    if !captured_markup.trim().is_empty() {
        let mut cursor = 0usize;
        while cursor < captured_markup.len() {
            let slice = &captured_markup[cursor..];
            let lower = slice.to_ascii_lowercase();
            let next_brace = slice.find('{').map(|r| cursor + r);
            let next_invoke = lower.find("<invoke").map(|r| cursor + r);
            let next_fn = lower.find("<function=").map(|r| cursor + r);
            match [next_brace, next_invoke, next_fn].into_iter().flatten().min() {
                Some(pos) if Some(pos) == next_brace => {
                    if let Some(end) = find_matching_brace_end(captured_markup, pos) {
                        if let Ok(v) = serde_json::from_str::<Value>(&captured_markup[pos..end]) {
                            parse_tool_json_value(&v, &mut extracted);
                        }
                        cursor = end;
                    } else {
                        cursor = pos + 1;
                    }
                }
                Some(pos) if Some(pos) == next_invoke => {
                    let rest = &captured_markup[pos..];
                    let end = rest
                        .to_ascii_lowercase()
                        .find("</invoke>")
                        .map(|r| pos + r + "</invoke>".len())
                        .unwrap_or(captured_markup.len());
                    parse_xml_tool_invocations(&captured_markup[pos..end], &mut extracted);
                    cursor = end;
                }
                Some(pos) => {
                    let rest = &captured_markup[pos..];
                    let end = rest
                        .to_ascii_lowercase()
                        .find("</function>")
                        .map(|r| pos + r + "</function>".len())
                        .unwrap_or(captured_markup.len());
                    parse_xml_tool_invocations(&captured_markup[pos..end], &mut extracted);
                    cursor = end;
                }
                None => break,
            }
        }
    }

    // Fallback: also inspect bare JSON tool payloads or call:default_api:... in content if structured tools are empty
    if !had_structured {
        let mut cursor = 0usize;
        while let Some(rel) = content[cursor..].find('{') {
            let abs = cursor + rel;
            if let Some(end) = find_matching_brace_end(content, abs) {
                if let Ok(v) = serde_json::from_str::<Value>(&content[abs..end]) {
                    parse_tool_json_value(&v, &mut extracted);
                }
                cursor = end;
            } else {
                break;
            }
        }
        out_tools.extend(extracted);
    }

    // Preserve GOAL_COMPLETE / GOAL_CANCELLED sentinels only until engine goal-gate consumes them
    let had_complete = content.contains("<!-- GOAL_COMPLETE -->");
    let had_cancelled = content.contains("<!-- GOAL_CANCELLED -->");
    *content = sanitize_visible_assistant_text(content);
    if had_complete {
        if !content.is_empty() {
            content.push('\n');
        }
        content.push_str("<!-- GOAL_COMPLETE -->");
    } else if had_cancelled {
        if !content.is_empty() {
            content.push('\n');
        }
        content.push_str("<!-- GOAL_CANCELLED -->");
    }
}

fn extract_reasoning_field(obj: &Value) -> Option<String> {
    if let Some(s) = obj
        .get("reasoning_content")
        .or_else(|| obj.get("reasoning"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
    {
        return Some(s.to_string());
    }
    if let Some(arr) = obj.get("reasoning_details").and_then(|v| v.as_array()) {
        let mut combined = String::new();
        for item in arr {
            if let Some(t) = item
                .get("text")
                .or_else(|| item.get("summary"))
                .and_then(|v| v.as_str())
            {
                combined.push_str(t);
            }
        }
        if !combined.is_empty() {
            return Some(combined);
        }
    }
    None
}

pub fn parse_byok_key_ring(raw: &str) -> Vec<String> {
    raw.split(|c: char| c == ',' || c == '\n' || c == '\r' || c == ';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

/// Validates NVIDIA prototype Inkling 2 Mini's strict max-4-images-per-request constraint.
pub fn enforce_inkling_image_limit(model_id: &str, messages: &[ChatMessagePayload]) -> Result<()> {
    if !model_id.to_ascii_lowercase().contains("inkling-2-mini") {
        return Ok(());
    }
    let image_count: usize = messages
        .iter()
        .filter_map(|m| m.content_parts.as_ref())
        .map(|parts| {
            parts
                .iter()
                .filter(|p| p.get("type").and_then(|v| v.as_str()) == Some("image_url"))
                .count()
        })
        .sum();
    if image_count > 4 {
        return Err(anyhow!(
            "thinkingmachines/inkling-2-mini allows at most 4 image parts per request (received {image_count}). Remove older frames before retrying."
        ));
    }
    Ok(())
}

/// Resolves Cloudflare Workers AI user credentials stored as `account_id:api_token` into endpoint URL + bearer token.
pub fn normalize_cloudflare_account_base_url(base_url: &str, raw_key: &str) -> (String, String) {
    let trimmed_key = raw_key.trim();
    if base_url.contains("{account_id}") {
        if let Some((acct, tok)) = trimmed_key.split_once(':') {
            let acct_clean = acct.trim();
            let tok_clean = tok.trim();
            if !acct_clean.is_empty() && !tok_clean.is_empty() {
                return (
                    base_url.replace("{account_id}", acct_clean),
                    tok_clean.to_string(),
                );
            }
        }
    }
    (base_url.to_string(), trimmed_key.to_string())
}

fn apply_studio_reasoning_params(
    body: &mut Value,
    effective_kind: &str,
    effective_model_id: &str,
    opts: &CompletionRequestOptions<'_>,
) {
    let eff = opts
        .reasoning_effort
        .map(|r| r.trim().to_ascii_lowercase())
        .filter(|r| matches!(r.as_str(), "off" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive"))
        .unwrap_or_else(|| "low".to_string());

    let effective_eff = if opts.disable_thinking {
        "off".to_string()
    } else {
        eff
    };

    if effective_kind == "gemini_cloud" {
        if effective_eff == "off" {
            body["reasoning_effort"] = json!("off");
            body["chat_template_kwargs"] = json!({
                "enable_thinking": false,
                "clear_thinking": true
            });
        } else {
            body["reasoning_effort"] = json!(effective_eff);
        }
    } else if effective_kind == "nvidia_nim" {
        let enable_thinking = effective_eff != "off";
        let nim_effort = match effective_eff.as_str() {
            "low" => Some("low"),
            "medium" => Some("medium"),
            "high" | "xhigh" | "max" | "adaptive" => Some("high"),
            _ => None,
        };
        if effective_model_id == "minimaxai/minimax-m3.1-flash" {
            body["chat_template_kwargs"] = json!({ "enable_thinking": enable_thinking });
            if let Some(eff_str) = nim_effort {
                body["reasoning_effort"] = json!(eff_str);
            } else if let Some(map) = body.as_object_mut() {
                map.remove("reasoning_effort");
            }
        } else if matches!(
            effective_model_id,
            "z-ai/glm-5.3-flash"
                | "nvidia/nemotron-3.5-super-vl-120b-a12b"
                | "nvidia/nemotron-3.5-lightning-30b-a3b"
                | "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning"
                | "qwen/qwen4-35b-a3b"
        ) {
            body["chat_template_kwargs"] = json!({
                "enable_thinking": enable_thinking,
                "clear_thinking": !enable_thinking
            });
            if let Some(eff_str) = nim_effort {
                body["reasoning_effort"] = json!(eff_str);
            } else if let Some(map) = body.as_object_mut() {
                map.remove("reasoning_effort");
            }
        } else if effective_eff == "off" {
            if let Some(map) = body.as_object_mut() {
                map.remove("reasoning_effort");
            }
            body["chat_template_kwargs"] = json!({
                "enable_thinking": false,
                "clear_thinking": true
            });
        } else {
            body["reasoning_effort"] = json!(nim_effort.unwrap_or("medium"));
        }
    } else if effective_kind == "openrouter" {
        let requested = if opts.disable_thinking {
            Some("off".to_string())
        } else {
            opts.reasoning_effort
                .map(|r| r.trim().to_ascii_lowercase())
                .filter(|r| matches!(r.as_str(), "off" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive"))
        };
        if let Some(explicit) = requested {
            if explicit == "off" {
                body["reasoning"] = json!({ "enabled": false, "exclude": true });
            } else {
                let mapped = match explicit.as_str() {
                    "max" | "adaptive" => "high",
                    other => other,
                };
                body["reasoning"] = json!({ "effort": mapped, "exclude": false });
            }
        }
    } else if effective_kind == "groq" {
        let requested = if opts.disable_thinking {
            Some("off".to_string())
        } else {
            opts.reasoning_effort
                .map(|r| r.trim().to_ascii_lowercase())
                .filter(|r| matches!(r.as_str(), "off" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive"))
        };
        if let Some(explicit) = requested {
            let lower_m = effective_model_id.to_ascii_lowercase();
            let (supports_r, _, _) = infer_model_reasoning_capabilities("groq", effective_model_id);
            if lower_m.contains("qwen3") || lower_m.contains("qwen/") {
                body["reasoning_effort"] = json!(if explicit == "off" { "none" } else { "default" });
            } else if supports_r || lower_m.contains("gpt-oss") || lower_m.contains("deepseek-r1") {
                let mapped = match explicit.as_str() {
                    "off" => "none",
                    "max" | "adaptive" | "xhigh" => "high",
                    other => other,
                };
                body["reasoning_effort"] = json!(mapped);
            }
        }
    } else if effective_kind == "cloudflare_workers_ai" {
        let requested = if opts.disable_thinking {
            Some("off".to_string())
        } else {
            opts.reasoning_effort
                .map(|r| r.trim().to_ascii_lowercase())
                .filter(|r| matches!(r.as_str(), "off" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive"))
        };
        if let Some(explicit) = requested {
            let lower_m = effective_model_id.to_ascii_lowercase();
            if explicit == "off"
                && (lower_m.contains("gemma-4")
                    || lower_m.contains("qwen")
                    || lower_m.contains("deepseek")
                    || lower_m.contains("glm"))
            {
                body["chat_template_kwargs"] = json!({ "enable_thinking": false });
            } else if lower_m.contains("gemma-4") || lower_m.contains("qwen3") || lower_m.contains("deepseek") {
                body["chat_template_kwargs"] = json!({ "enable_thinking": explicit != "off" });
            }
        }
    } else if matches!(
        effective_kind,
        "openai" | "openai_compat" | "azure_openai" | "deepseek" | "xai" | "ollama" | "ollama_local" | "lmstudio" | "lmstudio_local"
    ) {
        let requested = if opts.disable_thinking {
            Some("off".to_string())
        } else {
            opts.reasoning_effort
                .map(|r| r.trim().to_ascii_lowercase())
                .filter(|r| matches!(r.as_str(), "off" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive"))
        };
        if let Some(explicit) = requested {
            let lower_m = effective_model_id.to_ascii_lowercase();
            let is_groq_qwen3 = lower_m.contains("qwen3") && (effective_kind == "groq" || body.get("model").and_then(|v| v.as_str()).is_some_and(|m| m.to_ascii_lowercase().contains("qwen/")));
            let (supports_r, _, _) = infer_model_reasoning_capabilities(effective_kind, effective_model_id);
            let is_known_non_reasoning = lower_m.contains("gpt-4o")
                || lower_m.contains("gpt-4.1")
                || lower_m.contains("gpt-4-")
                || lower_m.contains("gpt-3.5")
                || lower_m.contains("llama-3")
                || lower_m.contains("llama3")
                || lower_m.contains("gemma-2")
                || lower_m.contains("gemma-3")
                || lower_m.contains("qwen2")
                || lower_m.contains("mistral")
                || lower_m.contains("mixtral");
            if is_groq_qwen3 {
                body["reasoning_effort"] = json!(if explicit == "off" { "none" } else { "default" });
            } else if explicit == "off" {
                if matches!(effective_kind, "ollama" | "ollama_local") {
                    body["think"] = json!(false);
                    body["chat_template_kwargs"] = json!({ "enable_thinking": false });
                } else if lower_m.contains("qwen") || lower_m.contains("glm") || lower_m.contains("deepseek") || lower_m.contains("minimax") {
                    body["chat_template_kwargs"] = json!({ "enable_thinking": false });
                } else if lower_m.contains("gpt-5") {
                    body["reasoning_effort"] = json!("none");
                }
            } else if supports_r || (effective_kind == "openai_compat" && !is_known_non_reasoning) {
                if matches!(effective_kind, "ollama" | "ollama_local") {
                    body["think"] = json!(true);
                } else {
                    let upstream_eff = match explicit.as_str() {
                        "max" | "adaptive" => "high",
                        other => other,
                    };
                    body["reasoning_effort"] = json!(upstream_eff);
                }
            }
        }
    }
}

fn char_script_bit(ch: char) -> u32 {
    let cp = ch as u32;
    if (0x0400..=0x052F).contains(&cp) {
        1 << 0
    } else if (0x4E00..=0x9FFF).contains(&cp) || (0x3400..=0x4DBF).contains(&cp) {
        1 << 1
    } else if (0xAC00..=0xD7AF).contains(&cp)
        || (0x1100..=0x11FF).contains(&cp)
        || (0x3130..=0x318F).contains(&cp)
    {
        1 << 2
    } else if (0x3040..=0x30FF).contains(&cp) {
        1 << 3
    } else if (0x0600..=0x06FF).contains(&cp)
        || (0x0750..=0x077F).contains(&cp)
        || (0x08A0..=0x08FF).contains(&cp)
    {
        1 << 4
    } else if (0x0590..=0x05FF).contains(&cp) {
        1 << 5
    } else if (0x0900..=0x097F).contains(&cp) {
        1 << 6
    } else if (0x0980..=0x09FF).contains(&cp) {
        1 << 7
    } else if (0x0E00..=0x0E7F).contains(&cp) {
        1 << 8
    } else if (0x0370..=0x03FF).contains(&cp) {
        1 << 9
    } else if (0x1200..=0x137F).contains(&cp) {
        1 << 10
    } else if (0x10A0..=0x10FF).contains(&cp) {
        1 << 11
    } else if (0x0530..=0x058F).contains(&cp) {
        1 << 12
    } else if (0x0B80..=0x0BFF).contains(&cp) {
        1 << 13
    } else {
        0
    }
}

pub fn script_mask_for_text(text: &str) -> u32 {
    let mut mask = 0u32;
    for ch in text.chars() {
        mask |= char_script_bit(ch);
    }
    mask
}

/// Detects severe multilingual subword token collapse in rolling tail windows (>= 300 chars)
/// where >= 4 distinct unexpected non-Latin Unicode scripts erupt within the last 600 chars.
pub fn detect_multilingual_gibberish(text: &str, allowed_scripts_mask: u32) -> bool {
    let mut total_tail_chars = 0usize;
    let mut unexpected_mask = 0u32;
    let mut unexpected_chars = 0usize;
    for ch in text.chars().rev().take(600) {
        total_tail_chars += 1;
        let bit = char_script_bit(ch);
        if bit != 0 && (bit & allowed_scripts_mask) == 0 {
            unexpected_mask |= bit;
            unexpected_chars += 1;
        }
    }
    if total_tail_chars < 300 {
        return false;
    }
    unexpected_mask.count_ones() >= 4 && unexpected_chars >= 6
}

fn apply_safe_studio_sampling(
    body: &mut Value,
    effective_kind: &str,
    effective_model_id: &str,
    temperature: Option<f64>,
) {
    let is_studio_cloud = matches!(effective_kind, "gemini_cloud" | "nvidia_nim");
    let lower_m = effective_model_id.to_ascii_lowercase();
    let short_m = lower_m.rsplit('/').next().unwrap_or(&lower_m);
    let fixed_temp_reasoning = matches!(effective_kind, "openai" | "azure_openai")
        && (short_m.starts_with("o1")
            || short_m.starts_with("o3")
            || short_m.starts_with("o4")
            || (short_m.starts_with("gpt-5") && body.get("reasoning_effort").and_then(|v| v.as_str()) != Some("none")));
    if fixed_temp_reasoning {
        return;
    }
    if let Some(temp) = temperature.filter(|t| t.is_finite()) {
        let clamped = if is_studio_cloud {
            temp.clamp(0.05, 1.0)
        } else {
            temp.clamp(0.0, 1.5)
        };
        let rounded = (clamped * 1000.0).round() / 1000.0;
        body["temperature"] = json!(rounded);
    } else {
        body["temperature"] = json!(0.4);
    }
    if is_studio_cloud {
        let clamped_top_p = body
            .get("top_p")
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite())
            .map(|v| (v.clamp(0.1, 0.95) * 1000.0).round() / 1000.0)
            .unwrap_or(0.95);
        body["top_p"] = json!(clamped_top_p);
    }
}

/// A 413 rejects the request before generation. Reduce only generated history,
/// retaining policy, all user turns, call IDs, tool schemas and current attachments.
fn compact_rejected_chat(body: &mut Value, original_bytes: usize) -> Option<Vec<u8>> {
    let messages = body.get_mut("messages")?.as_array_mut()?;
    let last_user = messages.iter().rposition(|m| m["role"] == "user")?;
    let last_tool = messages.iter().rposition(|m| m["role"] == "tool");
    for (i, msg) in messages.iter_mut().enumerate() {
        let tool = msg["role"] == "tool";
        let assistant = msg["role"] == "assistant";
        if !tool && !assistant {
            continue;
        }
        if assistant && i < last_user {
            if let Some(obj) = msg.as_object_mut() {
                obj.remove("reasoning_content");
            }
        }
        let limit = if Some(i) == last_tool { 8192 } else if i >= last_user { 4096 } else { 1536 };
        if let Some(text) = msg["content"].as_str() {
            if text.len() > limit + 128 {
                let mut head = limit * 2 / 3;
                let mut tail = text.len() - limit / 3;
                while !text.is_char_boundary(head) { head -= 1; }
                while !text.is_char_boundary(tail) { tail += 1; }
                msg["content"] = json!(format!(
                    "{}\n[Earlier output shortened after HTTP 413. Verify omitted details before acting.]\n{}",
                    &text[..head], &text[tail..]
                ));
            }
        }
    }
    let smaller = serde_json::to_vec(body).ok()?;
    (smaller.len() + 512 < original_bytes).then_some(smaller)
}

pub async fn chat_completion(
    db: &Database,
    provider_id: &str,
    model_id: &str,
    messages: &[ChatMessagePayload],
    tools: &[ToolDefinition],
    max_tokens: u64,
) -> Result<CompletionResult> {
    chat_completion_stream(db, provider_id, model_id, messages, tools, max_tokens, None, |_| {}).await
}

/// Calls a multimodal vision model to explain attached images before passing context to a text/coding model.
pub async fn explain_images_with_vision_model(
    db: &Database,
    images: &[(String, String)],
    user_prompt: &str,
) -> Result<String> {
    if images.is_empty() {
        return Ok(String::new());
    }
    let names: Vec<&str> = images.iter().map(|(n, _)| n.as_str()).collect();
    let mut parts = vec![json!({
        "type": "text",
        "text": format!(
            "Explain this image thoroughly for a software engineering agent. Extract every visible error message, UI element, code snippet, file path, color/layout detail, and question-relevant detail from image(s): {}. User prompt context: {}",
            names.join(", "),
            user_prompt
        )
    })];
    for (_name, data_url) in images {
        parts.push(json!({
            "type": "image_url",
            "image_url": { "url": data_url }
        }));
    }

    let vision_msgs = vec![ChatMessagePayload {
        role: "user".into(),
        content: "Describe visible controls concisely.".into(),
        reasoning_content: None,
        content_parts: Some(parts),
        tool_call_id: None,
        tool_calls: None,
    }];

    // Ordered multimodal failover chain: Claude Fable 5.2 (super-vl) -> Hydrogen (nano-omni) -> Carbon (qwen4)
    let mut primary_err: Option<anyhow::Error> = None;
    for vision_model in VISION_FAILOVER_CHAIN {
        let attempt = chat_completion_stream_with_options(
            db,
            "gemini_studio",
            vision_model,
            &vision_msgs,
            &[],
            640,
            Some(0.15),
            CompletionRequestOptions {
                reasoning_effort: Some("low"),
                disable_thinking: true,
            },
            |_| {},
        )
        .await;

        match attempt {
            Ok(res) => {
                let text = if !res.content.trim().is_empty() {
                    res.content.trim().to_string()
                } else {
                    res.reasoning_summary.unwrap_or_default().trim().to_string()
                };
                if !text.is_empty() {
                    return Ok(text);
                }
            }
            Err(err) => {
                tracing::warn!("Vision model ({vision_model}) error: {err}");
                primary_err = Some(err);
            }
        }
    }

    // Optional explicit local user key override fallback ONLY (never embedded keys)
    let Some(local_key) = load_provider_key(db, "gemini_studio").ok().flatten() else {
        if let Some(err) = primary_err {
            return Err(err);
        }
        return Err(anyhow!("Vision model returned an empty description"));
    };

    let client = SHARED_LLM_CLIENT.clone();
    let oai_parts = vision_msgs[0].content_parts.clone().unwrap_or_default();
    let resp = client
        .post("https://integrate.api.nvidia.com/v1/chat/completions")
        .timeout(Duration::from_secs(95))
        .bearer_auth(local_key)
        .json(&json!({
            "model": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
            "max_tokens": 640,
            "temperature": 0.15,
            "reasoning_effort": "low",
            "chat_template_kwargs": { "enable_thinking": false, "clear_thinking": true },
            "messages": [{ "role": "user", "content": oai_parts }]
        }))
        .send()
        .await
        .map_err(|e| anyhow!("Gemini 4 Vision service connection error: {}", sanitize_studio_error(&e.to_string())))?;
    if !resp.status().is_success() {
        let code = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(anyhow!("Gemini 4 Vision service error ({code}): {}", extract_cloud_error_message(&body)));
    }
    let val: Value = resp.json().await?;
    let msg = &val["choices"][0]["message"];
    let txt = msg["content"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| msg["reasoning_content"].as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if txt.is_empty() {
        Err(anyhow!("Vision model returned an empty description"))
    } else {
        Ok(txt)
    }
}

pub async fn chat_completion_stream<F>(
    db: &Database,
    provider_id: &str,
    model_id: &str,
    messages: &[ChatMessagePayload],
    tools: &[ToolDefinition],
    max_tokens: u64,
    temperature: Option<f32>,
    on_delta: F,
) -> Result<CompletionResult>
where
    F: FnMut(StreamDelta) + Send,
{
    chat_completion_stream_with_reasoning(
        db,
        provider_id,
        model_id,
        messages,
        tools,
        max_tokens,
        temperature,
        None,
        on_delta,
    )
    .await
}

pub async fn chat_completion_stream_with_reasoning<F>(
    db: &Database,
    provider_id: &str,
    model_id: &str,
    messages: &[ChatMessagePayload],
    tools: &[ToolDefinition],
    max_tokens: u64,
    temperature: Option<f32>,
    reasoning_effort: Option<&str>,
    on_delta: F,
) -> Result<CompletionResult>
where
    F: FnMut(StreamDelta) + Send,
{
    chat_completion_stream_with_options(
        db,
        provider_id,
        model_id,
        messages,
        tools,
        max_tokens,
        temperature,
        CompletionRequestOptions {
            reasoning_effort,
            disable_thinking: false,
        },
        on_delta,
    )
    .await
}

async fn next_sse_chunk_with_timeout<S, T>(
    byte_stream: &mut S,
    idle_timeout: Duration,
    model_id: &str,
) -> Result<Option<T>>
where
    S: futures::Stream<Item = Result<T, reqwest::Error>> + Unpin,
{
    use futures::StreamExt;
    match tokio::time::timeout(idle_timeout, byte_stream.next()).await {
        Ok(Some(Ok(bytes))) => Ok(Some(bytes)),
        Ok(Some(Err(err))) => Err(anyhow!(err)),
        Ok(None) => Ok(None),
        Err(_) => Err(anyhow!(
            "AI stream timed out after {}s with no data ({model_id})",
            idle_timeout.as_secs()
        )),
    }
}

pub(crate) fn build_openai_compat_request_body(
    effective_kind: &str,
    effective_base_url: &str,
    effective_model_id: &str,
    oai_msgs: Vec<Value>,
    tools: &[ToolDefinition],
    max_tokens: u64,
    temperature: Option<f32>,
    opts: &CompletionRequestOptions<'_>,
    deepdive: bool,
) -> Value {
    let is_cerebras = effective_base_url.to_ascii_lowercase().contains("api.cerebras.ai");
    let is_ollama_url = effective_base_url.contains(":11434");
    let lower_m = effective_model_id.to_ascii_lowercase();
    let short_m = lower_m.rsplit('/').next().unwrap_or(&lower_m);
    let use_max_completion_tokens = is_cerebras
        || (matches!(effective_kind, "openai" | "azure_openai")
            && (short_m.starts_with("o1")
                || short_m.starts_with("o3")
                || short_m.starts_with("o4")
                || short_m.starts_with("gpt-5")));
    let effective_max_tokens = if is_cerebras {
        max_tokens.clamp(1, 4_096)
    } else {
        effective_min_max_tokens(effective_model_id, max_tokens)
    };
    let mut body = json!({
        "model": effective_model_id,
        "messages": oai_msgs,
        "stream": true,
    });
    if matches!(
        effective_kind,
        "gemini_cloud" | "openai" | "groq" | "openrouter" | "cloudflare_workers_ai"
    ) {
        body["stream_options"] = json!({ "include_usage": true });
    }
    if use_max_completion_tokens {
        body["max_completion_tokens"] = json!(effective_max_tokens);
    } else {
        body["max_tokens"] = json!(effective_max_tokens);
    }
    let eff_kind_for_params = if is_ollama_url { "ollama_local" } else { effective_kind };
    apply_studio_reasoning_params(&mut body, eff_kind_for_params, effective_model_id, opts);
    apply_safe_studio_sampling(&mut body, effective_kind, effective_model_id, temperature.map(f64::from));
    if !tools.is_empty() {
        body["tools"] = json!(tools
            .iter()
            .map(|t| json!({
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters
                }
            }))
            .collect::<Vec<_>>());
        body["tool_choice"] = json!("auto");
    }
    if deepdive {
        body["deepdive"] = json!(true);
    }
    body
}

pub async fn chat_completion_stream_with_options<F>(
    db: &Database,
    provider_id: &str,
    model_id: &str,
    messages: &[ChatMessagePayload],
    tools: &[ToolDefinition],
    max_tokens: u64,
    temperature: Option<f32>,
    opts: CompletionRequestOptions<'_>,
    on_delta: F,
) -> Result<CompletionResult>
where
    F: FnMut(StreamDelta) + Send,
{
    chat_completion_stream_with_options_and_trace(
        db,
        provider_id,
        model_id,
        messages,
        tools,
        max_tokens,
        temperature,
        opts,
        None,
        on_delta,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
fn tool_arguments_value_to_string(val: Option<&Value>) -> Option<String> {
    match val {
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Null) | None => None,
        Some(other) => Some(other.to_string()),
    }
}

pub async fn chat_completion_stream_with_options_and_trace<F>(
    db: &Database,
    provider_id: &str,
    model_id: &str,
    messages: &[ChatMessagePayload],
    tools: &[ToolDefinition],
    max_tokens: u64,
    temperature: Option<f32>,
    opts: CompletionRequestOptions<'_>,
    trace_id: Option<&str>,
    mut on_delta: F,
) -> Result<CompletionResult>
where
    F: FnMut(StreamDelta) + Send,
{
    let provider = get_provider(db, provider_id)?;
    let deepdive = provider_id == "gemini_studio"
        && (model_id == "skydive-auto" || tools.iter().any(|t| t.name == "deepdive_propose"));
    let key = if deepdive { None } else { load_provider_key(db, provider_id)? };

    let (
        effective_kind,
        effective_base_url,
        effective_azure_dep,
        effective_azure_ver,
        effective_key,
        effective_model_id,
    ) = if provider.kind == "gemini_studio" {
        let route = resolve_studio_model_route(model_id);
        let has_image_parts = messages.iter().any(|m| {
            m.content_parts.as_ref().is_some_and(|parts| {
                parts
                    .iter()
                    .any(|p| p.get("type").and_then(|v| v.as_str()) == Some("image_url"))
            })
        });
        let effective_route = if has_image_parts && !route.supports_vision {
            resolve_studio_model_route("claude-fable-5-2")
        } else {
            route
        };
        if let Some(nk) = key.clone() {
            (
                "nvidia_nim".to_string(),
                "https://integrate.api.nvidia.com/v1".to_string(),
                None,
                None,
                Some(nk),
                effective_route.nim_upstream_model.to_string(),
            )
        } else {
            let cloud_jwt = crate::google_auth::ensure_cloud_access_token(db).await?;
            (
                "gemini_cloud".to_string(),
                cloud_base_url(),
                None,
                None,
                Some(cloud_jwt),
                effective_route.display_id.to_string(),
            )
        }
    } else {
        if provider.requires_key && key.is_none() {
            return Err(anyhow!("API key is missing for {}", provider.name));
        }
        let norm_kind = normalize_byok_provider_kind(&provider.id, &provider.kind, &provider.base_url);
        (
            norm_kind,
            provider.base_url.clone(),
            provider.azure_deployment.clone(),
            provider.azure_api_version.clone(),
            key.clone(),
            model_id.to_string(),
        )
    };

    let req_header_timeout_secs: u64 = if deepdive {
        20
    } else if opts.disable_thinking
        || matches!(
            opts.reasoning_effort.map(|s| s.trim().to_ascii_lowercase()).as_deref(),
            Some("off") | Some("low")
        )
    {
        60
    } else {
        90
    };
    let stream_idle_timeout = Duration::from_secs(if deepdive { 12 } else { 45 });

    let start = Instant::now();
    // Connection-pooled HTTP client: avoids per-turn TLS + DNS + socket setup latency
    let client = SHARED_LLM_CLIENT.clone();

    match effective_kind.as_str() {
        "anthropic" => {
            let mut system_parts = Vec::new();
            let mut anth_msgs = Vec::new();
            for m in messages {
                if m.role == "system" {
                    system_parts.push(m.content.clone());
                } else if m.role == "assistant" {
                    if let Some(tcs) = &m.tool_calls {
                        let mut blocks: Vec<Value> = Vec::new();
                        if !m.content.trim().is_empty() {
                            blocks.push(json!({ "type": "text", "text": m.content }));
                        }
                        for t in tcs {
                            let input_val: Value = serde_json::from_str(&t.arguments_json).unwrap_or(json!({}));
                            blocks.push(json!({
                                "type": "tool_use",
                                "id": t.id,
                                "name": t.name,
                                "input": input_val,
                            }));
                        }
                        anth_msgs.push(json!({ "role": "assistant", "content": blocks }));
                    } else {
                        anth_msgs.push(json!({ "role": "assistant", "content": m.content }));
                    }
                } else if m.role == "tool" {
                    let tcid = m.tool_call_id.clone().unwrap_or_else(|| "call_1".into());
                    let tool_block = json!({
                        "type": "tool_result",
                        "tool_use_id": tcid,
                        "content": m.content,
                    });
                    if let Some(last) = anth_msgs.last_mut() {
                        if last.get("role").and_then(|v| v.as_str()) == Some("user")
                            && last
                                .get("content")
                                .and_then(|v| v.as_array())
                                .is_some_and(|arr| {
                                    arr.first()
                                        .and_then(|x| x.get("type"))
                                        .and_then(|t| t.as_str())
                                        == Some("tool_result")
                                })
                        {
                            if let Some(arr) = last.get_mut("content").and_then(|v| v.as_array_mut()) {
                                arr.push(tool_block);
                            }
                            continue;
                        }
                    }
                    anth_msgs.push(json!({
                        "role": "user",
                        "content": [tool_block]
                    }));
                } else if let Some(ref parts) = m.content_parts {
                    let mut anth_parts = Vec::new();
                    for p in parts {
                        match p.get("type").and_then(|v| v.as_str()) {
                            Some("text") => {
                                if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                                    anth_parts.push(json!({ "type": "text", "text": t }));
                                }
                            }
                            Some("image_url") => {
                                if let Some(url_str) = p.pointer("/image_url/url").and_then(|v| v.as_str()) {
                                    if let Some(rest) = url_str.strip_prefix("data:") {
                                        if let Some((meta, b64)) = rest.split_once(";base64,") {
                                            anth_parts.push(json!({
                                                "type": "image",
                                                "source": {
                                                    "type": "base64",
                                                    "media_type": meta,
                                                    "data": b64
                                                }
                                            }));
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    if anth_parts.is_empty() {
                        anth_parts.push(json!({ "type": "text", "text": m.content }));
                    }
                    anth_msgs.push(json!({ "role": "user", "content": anth_parts }));
                } else {
                    anth_msgs.push(json!({
                        "role": "user",
                        "content": m.content
                    }));
                }
            }
            let anth_tools: Vec<Value> = tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.parameters
                    })
                })
                .collect();
            let thinking_budget: Option<u64> = if opts.disable_thinking {
                None
            } else {
                match opts.reasoning_effort.map(|r| r.trim().to_ascii_lowercase()).as_deref() {
                    Some("low") => Some(2_048),
                    Some("medium") => Some(8_192),
                    Some("high") => Some(16_384),
                    Some("xhigh") | Some("max") | Some("adaptive") => Some(32_768),
                    Some("off") | None => None,
                    Some(_) => None,
                }
            };
            let resolved_max_tokens = match thinking_budget {
                Some(b) => max_tokens.max(b + 4_096),
                None => max_tokens,
            };
            let mut body = json!({
                "model": model_id,
                "max_tokens": resolved_max_tokens,
                "messages": anth_msgs,
                "stream": true,
            });
            if let Some(budget) = thinking_budget {
                body["thinking"] = json!({
                    "type": "enabled",
                    "budget_tokens": budget
                });
                body["temperature"] = json!(1.0);
            } else {
                let resolved_temp = temperature
                    .filter(|t| t.is_finite())
                    .map(|t| (f64::from(t).clamp(0.0, 1.0) * 1000.0).round() / 1000.0)
                    .unwrap_or(0.4);
                body["temperature"] = json!(resolved_temp);
            }
            if !system_parts.is_empty() {
                body["system"] = json!(system_parts.join("\n\n"));
            }
            if !anth_tools.is_empty() {
                body["tools"] = json!(anth_tools);
            }
            let key_ring = key
                .as_deref()
                .map(parse_byok_key_ring)
                .filter(|v| !v.is_empty())
                .unwrap_or_default();
            let mut key_idx = 0usize;
            let mut attempt = 0u32;
            let max_attempts = (key_ring.len().saturating_sub(1)).max(2).min(5) as u32;
            let resp = loop {
                let mut req = client
                    .post(format!("{}/v1/messages", provider.base_url.trim_end_matches('/')))
                    .header("anthropic-version", "2023-06-01")
                    .header(CONTENT_TYPE, "application/json");
                if let Some(k) = key_ring.get(key_idx) {
                    req = req.header("x-api-key", k);
                }
                let r = match tokio::time::timeout(
                    Duration::from_secs(req_header_timeout_secs),
                    req.json(&body).send(),
                )
                .await
                {
                    Ok(res) => res?,
                    Err(_) => {
                        return Err(anyhow!(
                            "Anthropic timed out waiting for response headers after {req_header_timeout_secs}s ({model_id})"
                        ));
                    }
                };
                let code_u16 = r.status().as_u16();
                let should_rotate_key = key_idx + 1 < key_ring.len()
                    && (code_u16 == 401 || code_u16 == 429 || (500..=599).contains(&code_u16));
                if should_rotate_key && attempt < max_attempts {
                    key_idx += 1;
                    attempt += 1;
                    continue;
                }
                if is_retryable_http_status(code_u16) && attempt < 2 {
                    let wait = retry_backoff_delay(attempt, parse_retry_after_secs(r.headers()));
                    attempt += 1;
                    tokio::time::sleep(wait).await;
                    continue;
                }
                break r;
            };
            let status = resp.status();
            let ct = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();

            if !status.is_success() {
                let txt = resp.text().await.unwrap_or_default();
                let clean = summarize_html_or_http_error(Some(status.as_u16()), &txt);
                return Err(anyhow!("Anthropic error ({status}) model={model_id}: {clean}"));
            }

            if !ct.contains("text/event-stream") {
                let v: Value = resp.json().await?;
                let mut text = String::new();
                let mut reasoning = None;
                let mut out_tools = Vec::new();
                if let Some(blocks) = v.get("content").and_then(|c| c.as_array()) {
                    for b in blocks {
                        match b.get("type").and_then(|x| x.as_str()) {
                            Some("text") => {
                                if let Some(t) = b.get("text").and_then(|x| x.as_str()) {
                                    text.push_str(t);
                                    on_delta(StreamDelta::Content(t.to_string()));
                                }
                            }
                            Some("thinking") => {
                                if let Some(t) = b.get("thinking").and_then(|x| x.as_str()) {
                                    reasoning = Some(t.to_string());
                                    on_delta(StreamDelta::Reasoning(t.to_string()));
                                }
                            }
                            Some("tool_use") => {
                                let id = b.get("id").and_then(|x| x.as_str()).unwrap_or("call_1").to_string();
                                let name = b.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string();
                                let args = b.get("input").cloned().unwrap_or(json!({}));
                                out_tools.push(ToolCallSpec {
                                    id,
                                    name,
                                    arguments_json: args.to_string(),
                                });
                            }
                            _ => {}
                        }
                    }
                }
                let usage = v.get("usage").map(|u| {
                    let p = u.get("input_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                    let c = u.get("output_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                    ProviderUsageRecord {
                        prompt_tokens: p,
                        completion_tokens: c,
                        total_tokens: p + c,
                        cost_usd: None,
                        measured_at: Utc::now().to_rfc3339(),
                        ..Default::default()
                    }
                });
                return Ok(CompletionResult {
                    route: None,
                    content: text,
                    reasoning_summary: reasoning,
                    tool_calls: out_tools,
                    usage,
                    finish_reason: v.get("stop_reason").and_then(|x| x.as_str()).unwrap_or("stop").to_string(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    effort_status: Some(if thinking_budget.is_some() { "applied" } else { "unsupported" }.into()),
                    effort_applied: if thinking_budget.is_some() { opts.reasoning_effort.map(str::to_string) } else { None },
                    route_ms: None,
                    upstream_latency_ms: None,
                    resolved_provider: Some("anthropic".to_string()),
                    resolved_model: Some(model_id.to_string()),
                    failover_count: None,
                    retry_count: Some(attempt),
                    cloud_trace_id: None,
                });
            }

            let mut text = String::new();
            let mut reasoning = String::new();
            let mut anthropic_splitter = ThinkTagSplitter::default();
            let mut active_tool_id: Option<String> = None;
            let mut active_tool_name: Option<String> = None;
            let mut active_tool_args = String::new();
            let mut out_tools = Vec::new();
            let mut usage: Option<ProviderUsageRecord> = None;
            let mut buf = String::new();
            let mut byte_stream = resp.bytes_stream();

            while let Some(bytes) = next_sse_chunk_with_timeout(
                &mut byte_stream,
                stream_idle_timeout,
                model_id,
            )
            .await?
            {
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(nl) = buf.find('\n') {
                    let line = buf[..nl].trim().to_string();
                    buf.drain(..=nl);
                    if let Some(data) = line.strip_prefix("data:") {
                        let data = data.trim();
                        if data == "[DONE]" || data.is_empty() {
                            continue;
                        }
                        if let Ok(ev) = serde_json::from_str::<Value>(data) {
                            match ev.get("type").and_then(|t| t.as_str()) {
                                Some("content_block_start") => {
                                    if let Some(cb) = ev.get("content_block") {
                                        if cb.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                                            active_tool_id = cb.get("id").and_then(|x| x.as_str()).map(String::from);
                                            active_tool_name = cb.get("name").and_then(|x| x.as_str()).map(String::from);
                                            active_tool_args.clear();
                                        }
                                    }
                                }
                                Some("content_block_delta") => {
                                    if let Some(d) = ev.get("delta") {
                                        match d.get("type").and_then(|t| t.as_str()) {
                                            Some("text_delta") => {
                                                if let Some(t) = d.get("text").and_then(|x| x.as_str()) {
                                                    anthropic_splitter.push(t, &mut text, &mut reasoning, &mut on_delta);
                                                }
                                            }
                                            Some("thinking_delta") => {
                                                if let Some(t) = d.get("thinking").and_then(|x| x.as_str()) {
                                                    reasoning.push_str(t);
                                                    on_delta(StreamDelta::Reasoning(t.to_string()));
                                                }
                                            }
                                            Some("input_json_delta") => {
                                                if let Some(pj) = d.get("partial_json").and_then(|x| x.as_str()) {
                                                    active_tool_args.push_str(pj);
                                                    on_delta(StreamDelta::ToolCallProgress {
                                                        index: 0,
                                                        id: active_tool_id.clone().unwrap_or_default(),
                                                        name: active_tool_name.clone().unwrap_or_default(),
                                                        arguments_so_far: active_tool_args.clone(),
                                                    });
                                                }
                                            }
                                            _ => {}
                                        }
                                    }
                                }
                                Some("content_block_stop") => {
                                    if let (Some(id), Some(name)) = (active_tool_id.take(), active_tool_name.take()) {
                                        out_tools.push(ToolCallSpec {
                                            id,
                                            name,
                                            arguments_json: if active_tool_args.is_empty() { "{}".into() } else { active_tool_args.clone() },
                                        });
                                        active_tool_args.clear();
                                    }
                                }
                                Some("message_delta") => {
                                    if let Some(u) = ev.get("usage") {
                                        let c = u.get("output_tokens").and_then(|x| x.as_u64()).unwrap_or(0);
                                        usage = Some(ProviderUsageRecord {
                                            prompt_tokens: 0,
                                            completion_tokens: c,
                                            total_tokens: c,
                                            cost_usd: None,
                                            measured_at: Utc::now().to_rfc3339(),
                                            ..Default::default()
                                        });
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            anthropic_splitter.flush(&mut text, &mut reasoning, &mut on_delta);
            extract_textual_tool_calls_and_sanitize(&anthropic_splitter.captured_tool_markup, &mut text, &mut out_tools);
            Ok(CompletionResult {
                route: None,
                content: text,
                reasoning_summary: if reasoning.is_empty() { None } else { Some(reasoning) },
                tool_calls: out_tools,
                usage,
                finish_reason: "stop".into(),
                latency_ms: start.elapsed().as_millis() as u64,
                effort_status: Some(if thinking_budget.is_some() { "applied" } else { "unsupported" }.into()),
                effort_applied: if thinking_budget.is_some() { opts.reasoning_effort.map(str::to_string) } else { None },
                route_ms: None,
                upstream_latency_ms: None,
                resolved_provider: Some("anthropic".to_string()),
                resolved_model: Some(model_id.to_string()),
                failover_count: None,
                retry_count: Some(attempt),
                cloud_trace_id: None,
            })
        }
        "gemini_native" => {
            let gem_keys = key
                .as_deref()
                .map(parse_byok_key_ring)
                .filter(|v| !v.is_empty())
                .unwrap_or_default();
            let url = format!(
                "{}/models/{}:streamGenerateContent?alt=sse",
                provider.base_url.trim_end_matches('/'),
                model_id
            );
            let mut system_text = String::new();
            let mut contents = Vec::new();
            let mut tool_id_to_name: std::collections::HashMap<String, String> = std::collections::HashMap::new();
            for m in messages {
                if m.role == "system" {
                    system_text.push_str(&m.content);
                    system_text.push('\n');
                } else if m.role == "assistant" {
                    let mut parts = Vec::new();
                    if !m.content.trim().is_empty() {
                        parts.push(json!({ "text": m.content }));
                    }
                    if let Some(tcs) = &m.tool_calls {
                        for t in tcs {
                            tool_id_to_name.insert(t.id.clone(), t.name.clone());
                            let args_val: Value = serde_json::from_str(&t.arguments_json).unwrap_or(json!({}));
                            parts.push(json!({
                                "functionCall": { "name": t.name, "args": args_val }
                            }));
                        }
                    }
                    if parts.is_empty() {
                        parts.push(json!({ "text": "" }));
                    }
                    contents.push(json!({
                        "role": "model",
                        "parts": parts
                    }));
                } else if m.role == "tool" {
                    let fn_name = m
                        .tool_call_id
                        .as_deref()
                        .and_then(|id| tool_id_to_name.get(id))
                        .cloned()
                        .unwrap_or_else(|| "tool".into());
                    let resp_part = json!({
                        "functionResponse": {
                            "name": fn_name,
                            "response": { "result": m.content }
                        }
                    });
                    if let Some(last) = contents.last_mut() {
                        if last.get("role").and_then(|v| v.as_str()) == Some("user")
                            && last
                                .get("parts")
                                .and_then(|v| v.as_array())
                                .is_some_and(|arr| {
                                    arr.first().and_then(|x| x.get("functionResponse")).is_some()
                                })
                        {
                            if let Some(arr) = last.get_mut("parts").and_then(|v| v.as_array_mut()) {
                                arr.push(resp_part);
                            }
                            continue;
                        }
                    }
                    contents.push(json!({
                        "role": "user",
                        "parts": [resp_part]
                    }));
                } else if let Some(ref parts) = m.content_parts {
                    let mut gem_parts = Vec::new();
                    for p in parts {
                        match p.get("type").and_then(|v| v.as_str()) {
                            Some("text") => {
                                if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                                    gem_parts.push(json!({ "text": t }));
                                }
                            }
                            Some("image_url") => {
                                if let Some(url_str) = p.pointer("/image_url/url").and_then(|v| v.as_str()) {
                                    if let Some(rest) = url_str.strip_prefix("data:") {
                                        if let Some((meta, b64)) = rest.split_once(";base64,") {
                                            gem_parts.push(json!({
                                                "inlineData": {
                                                    "mimeType": meta,
                                                    "data": b64
                                                }
                                            }));
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    if gem_parts.is_empty() {
                        gem_parts.push(json!({ "text": m.content }));
                    }
                    contents.push(json!({
                        "role": "user",
                        "parts": gem_parts
                    }));
                } else {
                    contents.push(json!({
                        "role": "user",
                        "parts": [{ "text": m.content }]
                    }));
                }
            }
            let mut gen_cfg = json!({ "maxOutputTokens": max_tokens });
            let resolved_gem_temp = temperature
                .filter(|t| t.is_finite())
                .map(|t| (f64::from(t).clamp(0.0, 2.0) * 1000.0).round() / 1000.0)
                .unwrap_or(0.4);
            gen_cfg["temperature"] = json!(resolved_gem_temp);
            let (gem_supports_r, _, _) = infer_model_reasoning_capabilities("gemini_native", model_id);
            if gem_supports_r {
                let eff_opt = if opts.disable_thinking {
                    Some("off".to_string())
                } else {
                    opts.reasoning_effort.map(|r| r.trim().to_ascii_lowercase())
                };
                if let Some(eff_str) = eff_opt {
                    let budget_opt: Option<u64> = match eff_str.as_str() {
                        "off" => Some(if model_id.to_ascii_lowercase().contains("2.5-pro") { 128 } else { 0 }),
                        "low" => Some(1_024),
                        "medium" => Some(8_192),
                        "high" => Some(16_384),
                        "xhigh" | "max" | "adaptive" => Some(24_576),
                        _ => None,
                    };
                    if let Some(b) = budget_opt {
                        gen_cfg["thinkingConfig"] = json!({ "thinkingBudget": b });
                    }
                }
            }
            let mut body = json!({
                "contents": contents,
                "generationConfig": gen_cfg
            });
            if !system_text.trim().is_empty() {
                body["systemInstruction"] = json!({ "parts": [{ "text": system_text.trim() }] });
            }
            if !tools.is_empty() {
                let decls: Vec<Value> = tools
                    .iter()
                    .map(|t| {
                        json!({
                            "name": t.name,
                            "description": t.description,
                            "parameters": sanitize_json_schema_for_gemini(&t.parameters)
                        })
                    })
                    .collect();
                body["tools"] = json!([{ "functionDeclarations": decls }]);
            }
            let mut key_idx = 0usize;
            let mut attempt = 0u32;
            let max_attempts = (gem_keys.len().saturating_sub(1)).max(2).min(5) as u32;
            let resp = loop {
                let cur_key = gem_keys.get(key_idx).map(String::as_str).unwrap_or_default();
                let r = match tokio::time::timeout(
                    Duration::from_secs(req_header_timeout_secs),
                    client
                        .post(&url)
                        .header("x-goog-api-key", cur_key)
                        .json(&body)
                        .send(),
                )
                .await
                {
                    Ok(res) => res?,
                    Err(_) => {
                        return Err(anyhow!(
                            "Gemini Native timed out waiting for response headers after {req_header_timeout_secs}s ({model_id})"
                        ));
                    }
                };
                let code_u16 = r.status().as_u16();
                let should_rotate_key = key_idx + 1 < gem_keys.len()
                    && (code_u16 == 401 || code_u16 == 429 || (500..=599).contains(&code_u16));
                if should_rotate_key && attempt < max_attempts {
                    key_idx += 1;
                    attempt += 1;
                    continue;
                }
                if is_retryable_http_status(code_u16) && attempt < 2 {
                    let wait = retry_backoff_delay(attempt, parse_retry_after_secs(r.headers()));
                    attempt += 1;
                    tokio::time::sleep(wait).await;
                    continue;
                }
                break r;
            };
            let status = resp.status();
            let ct = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            if !status.is_success() {
                let txt = resp.text().await.unwrap_or_default();
                let clean = summarize_html_or_http_error(Some(status.as_u16()), &txt);
                return Err(anyhow!("Gemini Native error ({status}) model={model_id}: {clean}"));
            }

            let mut text = String::new();
            let mut reasoning = String::new();
            let mut gemini_splitter = ThinkTagSplitter::default();
            let mut out_tools = Vec::new();
            let mut usage: Option<ProviderUsageRecord> = None;

            if ct.contains("text/event-stream") {
                let mut buf = String::new();
                let mut byte_stream = resp.bytes_stream();
                while let Some(bytes) = next_sse_chunk_with_timeout(
                    &mut byte_stream,
                    stream_idle_timeout,
                    model_id,
                )
                .await?
                {
                    buf.push_str(&String::from_utf8_lossy(&bytes));
                    while let Some(nl) = buf.find('\n') {
                        let line = buf[..nl].trim().to_string();
                        buf.drain(..=nl);
                        if let Some(data) = line.strip_prefix("data:") {
                            if let Ok(v) = serde_json::from_str::<Value>(data.trim()) {
                                if let Some(parts) = v
                                    .get("candidates")
                                    .and_then(|c| c.get(0))
                                    .and_then(|c| c.get("content"))
                                    .and_then(|c| c.get("parts"))
                                    .and_then(|p| p.as_array())
                                {
                                    for p in parts {
                                        let is_thought = p.get("thought").and_then(|x| x.as_bool()).unwrap_or(false);
                                        if let Some(t) = p.get("text").and_then(|x| x.as_str()) {
                                            if is_thought {
                                                reasoning.push_str(t);
                                                on_delta(StreamDelta::Reasoning(t.to_string()));
                                            } else {
                                                gemini_splitter.push(t, &mut text, &mut reasoning, &mut on_delta);
                                            }
                                        }
                                        if let Some(fc) = p.get("functionCall") {
                                            let name = fc.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string();
                                            let args = fc.get("args").cloned().unwrap_or(json!({}));
                                            out_tools.push(ToolCallSpec {
                                                id: format!("gem_call_{}", out_tools.len()),
                                                name,
                                                arguments_json: args.to_string(),
                                            });
                                        }
                                    }
                                }
                                if let Some(u) = v.get("usageMetadata") {
                                    usage = Some(ProviderUsageRecord {
                                        prompt_tokens: u.get("promptTokenCount").and_then(|x| x.as_u64()).unwrap_or(0),
                                        completion_tokens: u.get("candidatesTokenCount").and_then(|x| x.as_u64()).unwrap_or(0),
                                        total_tokens: u.get("totalTokenCount").and_then(|x| x.as_u64()).unwrap_or(0),
                                        cost_usd: None,
                                        measured_at: Utc::now().to_rfc3339(),
                                        ..Default::default()
                                    });
                                }
                            }
                        }
                    }
                }
            } else {
                let v: Value = resp.json().await?;
                if let Some(parts) = v
                    .get("candidates")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("content"))
                    .and_then(|c| c.get("parts"))
                    .and_then(|p| p.as_array())
                {
                    for (idx, p) in parts.iter().enumerate() {
                        if let Some(t) = p.get("text").and_then(|x| x.as_str()) {
                            gemini_splitter.push(t, &mut text, &mut reasoning, &mut on_delta);
                        }
                        if let Some(fc) = p.get("functionCall") {
                            let name = fc.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string();
                            let args = fc.get("args").cloned().unwrap_or(json!({}));
                            out_tools.push(ToolCallSpec {
                                id: format!("gem_call_{idx}"),
                                name,
                                arguments_json: args.to_string(),
                            });
                        }
                    }
                }
            }

            gemini_splitter.flush(&mut text, &mut reasoning, &mut on_delta);
            extract_textual_tool_calls_and_sanitize(&gemini_splitter.captured_tool_markup, &mut text, &mut out_tools);
            Ok(CompletionResult {
                route: None,
                content: text,
                reasoning_summary: if reasoning.is_empty() { None } else { Some(reasoning) },
                tool_calls: out_tools,
                usage,
                finish_reason: "stop".to_string(),
                latency_ms: start.elapsed().as_millis() as u64,
                effort_status: Some(if gem_supports_r { "applied" } else { "unsupported" }.into()),
                effort_applied: if gem_supports_r { opts.reasoning_effort.map(str::to_string) } else { None },
                route_ms: None,
                upstream_latency_ms: None,
                resolved_provider: Some("gemini_native".to_string()),
                resolved_model: Some(model_id.to_string()),
                failover_count: None,
                retry_count: Some(attempt),
                cloud_trace_id: None,
            })
        }
        _ => {
            // OpenAI-compatible SSE streaming (Gemini Bots Cloud, OpenRouter, OpenAI, Groq, Mistral, Together, Fireworks, DeepSeek, xAI, Ollama, LM Studio, Azure)
            enforce_inkling_image_limit(&effective_model_id, messages)?;
            let byok_key_ring: Vec<String> = effective_key
                .as_deref()
                .map(parse_byok_key_ring)
                .filter(|v| !v.is_empty())
                .unwrap_or_default();
            let mut key_idx = 0usize;
            let resolve_endpoint_and_key = |idx: usize| -> (String, Option<String>) {
                let raw_k = byok_key_ring.get(idx).map(String::as_str);
                let (base, api_k) = if effective_kind == "cloudflare_workers_ai" {
                    if let Some(rk) = raw_k {
                        let (u, tok) = normalize_cloudflare_account_base_url(&effective_base_url, rk);
                        (u, Some(tok))
                    } else {
                        (effective_base_url.clone(), None)
                    }
                } else {
                    (effective_base_url.clone(), raw_k.map(String::from))
                };
                let target_url = if effective_kind == "gemini_cloud" {
                    format!("{}/v1/ai/chat/completions", base.trim_end_matches('/'))
                } else if effective_kind == "azure_openai" {
                    let dep = effective_azure_dep.as_deref().unwrap_or(&effective_model_id);
                    let ver = effective_azure_ver.as_deref().unwrap_or("2024-10-21");
                    format!(
                        "{}/openai/deployments/{}/chat/completions?api-version={}",
                        base.trim_end_matches('/'),
                        dep,
                        ver
                    )
                } else {
                    format!("{}/chat/completions", base.trim_end_matches('/'))
                };
                (target_url, api_k)
            };

            let allowed_prompt_scripts = messages
                .iter()
                .map(|m| script_mask_for_text(&m.content))
                .fold(0u32, |a, b| a | b);

            let oai_msgs: Vec<Value> = messages
                .iter()
                .map(|m| {
                    let content_val = if let Some(parts) = &m.content_parts {
                        json!(parts)
                    } else {
                        json!(m.content)
                    };
                    let mut obj = json!({ "role": m.role, "content": content_val });
                    if m.role == "assistant" {
                        if let Some(rc) = m.reasoning_content.as_deref().filter(|s| !s.trim().is_empty()) {
                            obj["reasoning_content"] = json!(rc);
                        }
                    }
                    if let Some(tid) = &m.tool_call_id {
                        obj["tool_call_id"] = json!(tid);
                    }
                    if let Some(tcs) = &m.tool_calls {
                        obj["tool_calls"] = json!(tcs
                            .iter()
                            .map(|t| json!({
                                "id": t.id,
                                "type": "function",
                                "function": { "name": t.name, "arguments": t.arguments_json }
                            }))
                            .collect::<Vec<_>>());
                    }
                    obj
                })
                .collect();

            let mut body = build_openai_compat_request_body(
                &effective_kind,
                &effective_base_url,
                &effective_model_id,
                oai_msgs,
                tools,
                max_tokens,
                temperature,
                &opts,
                deepdive,
            );
            let mut body_bytes = serde_json::to_vec(&body)?;
            let mut reduced_after_413 = false;
            let mut cloud_jwt_override: Option<String> = None;
            let mut attempt = 0u32;
            let mut refreshed_cloud_auth = false;
            let max_key_attempts = (byok_key_ring.len().saturating_sub(1)).max(2).min(5) as u32;
            let resp = loop {
                let (url, resolved_api_key) = resolve_endpoint_and_key(key_idx);
                let mut headers = HeaderMap::new();
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                if effective_kind == "azure_openai" {
                    if let Some(k) = &resolved_api_key {
                        headers.insert(HeaderName::from_static("api-key"), HeaderValue::from_str(k)?);
                    }
                } else if let Some(k) = cloud_jwt_override.as_ref().or(resolved_api_key.as_ref()) {
                    headers.insert(AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {k}"))?);
                }
                if let Some(tid) = trace_id.map(str::trim).filter(|s| !s.is_empty()) {
                    if let Ok(hv) = HeaderValue::from_str(tid) {
                        headers.insert(HeaderName::from_static("x-correlation-id"), hv);
                    }
                }
                // Always generate a fresh X-Studio-Nonce and X-Studio-Timestamp on EVERY attempt.
                if effective_kind == "gemini_cloud" {
                    let proof_headers = crate::google_auth::build_cloud_proof_headers(
                        db,
                        "POST",
                        "/v1/ai/chat/completions",
                        &body_bytes,
                    );
                    for (k, v) in proof_headers.iter() {
                        headers.insert(k, v.clone());
                    }
                }
                if effective_kind == "openrouter" {
                    headers.insert(
                        HeaderName::from_static("x-title"),
                        HeaderValue::from_static("Gemini Bots Studio"),
                    );
                }

                let send_fut = client
                    .post(&url)
                    .headers(headers)
                    .body(body_bytes.clone())
                    .send();
                let send_res = match tokio::time::timeout(
                    Duration::from_secs(req_header_timeout_secs),
                    send_fut,
                )
                .await
                {
                    Ok(res) => res,
                    Err(_) => {
                        let msg = format!(
                            "{} timed out waiting for first response after {req_header_timeout_secs}s ({model_id}). Retry or check provider status.",
                            if effective_kind == "gemini_cloud" { "Gemini Bots Cloud" } else { provider.name.as_str() }
                        );
                        if effective_kind == "gemini_cloud" {
                            return Err(anyhow::Error::new(CloudRequestError::synthetic(
                                504,
                                "upstream_timeout",
                                Some(&effective_model_id),
                                Some(attempt + 1),
                                true,
                                msg,
                            )));
                        }
                        return Err(anyhow!("{msg}"));
                    }
                };
                let r = send_res.map_err(|e| {
                    if effective_kind == "gemini_cloud" {
                        let is_to = e.is_timeout();
                        let msg = format!(
                            "Gemini Bots Cloud connection error ({model_id}): {}",
                            sanitize_studio_error(&e.to_string())
                        );
                        anyhow::Error::new(CloudRequestError::synthetic(
                            if is_to { 504 } else { 502 },
                            if is_to { "upstream_timeout" } else { "upstream_network_error" },
                            Some(&effective_model_id),
                            Some(attempt + 1),
                            true,
                            msg,
                        ))
                    } else if provider.kind == "gemini_studio" {
                        anyhow!(
                            "Gemini Bots Cloud connection error ({model_id}): {}",
                            sanitize_studio_error(&e.to_string())
                        )
                    } else {
                        anyhow!(e)
                    }
                })?;

                let code_u16 = r.status().as_u16();
                if code_u16 == 413 && effective_kind == "gemini_cloud" && !reduced_after_413 {
                    if let Some(smaller) = compact_rejected_chat(&mut body, body_bytes.len()) {
                        body_bytes = smaller;
                        reduced_after_413 = true;
                        attempt += 1;
                        // Re-sign the changed body. Never replay a tool or switch accounts.
                        continue;
                    }
                }
                if effective_kind == "gemini_cloud" && !refreshed_cloud_auth {
                    if code_u16 == 401 {
                        refreshed_cloud_auth = true;
                        attempt += 1;
                        cloud_jwt_override = Some(crate::google_auth::force_refresh_cloud_access_token(db).await?);
                        continue;
                    }
                    if code_u16 == 403 {
                        let err_headers = r.headers().clone();
                        let txt = r.text().await.unwrap_or_default();
                        if !is_blocked_html_or_waf_page(Some(403), &txt)
                            && crate::google_auth::is_retryable_cloud_proof_error(403, &txt)
                        {
                            refreshed_cloud_auth = true;
                            attempt += 1;
                            cloud_jwt_override = Some(crate::google_auth::force_refresh_cloud_access_token(db).await?);
                            continue;
                        }
                        return Err(anyhow::Error::new(CloudRequestError::from_response(
                            code_u16,
                            &err_headers,
                            &txt,
                            Some(attempt + 1),
                        )));
                    }
                }

                // Fail fast on Cloud 502/503/504 when Cloud already ran upstream failovers.
                if effective_kind == "gemini_cloud" && matches!(code_u16, 502 | 503 | 504) {
                    let cloud_fo = r
                        .headers()
                        .get("x-studio-failover-count")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.parse::<u32>().ok())
                        .unwrap_or(0);
                    if cloud_fo > 0 {
                        let err_headers = r.headers().clone();
                        let txt = r.text().await.unwrap_or_default();
                        return Err(anyhow::Error::new(CloudRequestError::from_response(
                            code_u16,
                            &err_headers,
                            &txt,
                            Some(attempt + 1),
                        )));
                    }
                }

                // Rotate BYOK key ring on 401/429/5xx when backup keys are available.
                if effective_kind != "gemini_cloud"
                    && key_idx + 1 < byok_key_ring.len()
                    && (code_u16 == 401 || code_u16 == 429 || (500..=599).contains(&code_u16))
                    && attempt < max_key_attempts
                {
                    key_idx += 1;
                    attempt += 1;
                    continue;
                }

                if is_retryable_http_status(code_u16) {
                    let retry_after_secs = parse_retry_after_secs(r.headers());
                    if effective_kind == "gemini_cloud" && code_u16 == 429 {
                        let err_headers = r.headers().clone();
                        let txt = r.text().await.unwrap_or_default();
                        let (is_quota, _) = format_cloud_429_message(&txt);
                        if !deepdive && !is_quota && attempt < 2 {
                            let wait = retry_backoff_delay(attempt, retry_after_secs);
                            attempt += 1;
                            tokio::time::sleep(wait).await;
                            continue;
                        }
                        return Err(anyhow::Error::new(CloudRequestError::from_response(
                            code_u16,
                            &err_headers,
                            &txt,
                            Some(attempt + 1),
                        )));
                    }
                    if !deepdive && attempt < 2 {
                        let wait = retry_backoff_delay(attempt, retry_after_secs);
                        attempt += 1;
                        tokio::time::sleep(wait).await;
                        continue;
                    }
                }
                break r;
            };
            let (url, _) = resolve_endpoint_and_key(key_idx);

            let status = resp.status();
            let resolved_provider_hdr = resp
                .headers()
                .get("x-studio-provider")
                .and_then(|v| v.to_str().ok())
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| effective_kind.clone());
            let resolved_model_hdr = resp
                .headers()
                .get("x-studio-model")
                .and_then(|v| v.to_str().ok())
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| effective_model_id.clone());
            let route = if deepdive {
                let label = |key: &str| resp.headers().get(key)?.to_str().ok()
                    .filter(|s| s.len() <= 96 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-/:@".contains(&b)))
                    .map(str::to_owned);
                label("x-studio-provider").zip(label("x-studio-model"))
            } else { None };
            let cloud_provider_tier = resp
                .headers()
                .get("x-studio-provider-tier")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let cloud_failover_count = resp
                .headers()
                .get("x-studio-failover-count")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u32>().ok());
            let cloud_upstream_latency_ms = resp
                .headers()
                .get("x-studio-upstream-latency-ms")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok());
            let cloud_trace_id = resp
                .headers()
                .get("x-studio-trace-id")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| sanitize_studio_header_token(s, 128));
            let cloud_route_ms = resp
                .headers()
                .get("x-studio-route-ms")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok());
            let cloud_effort_status = resp
                .headers()
                .get("x-studio-effort-status")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let cloud_effort_applied = resp
                .headers()
                .get("x-studio-effort-applied")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .map(String::from);
            let ct = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();

            if !status.is_success() {
                let err_headers = resp.headers().clone();
                let txt = resp.text().await.unwrap_or_default();
                if provider.kind == "gemini_studio" {
                    if effective_kind == "gemini_cloud" {
                        return Err(anyhow::Error::new(CloudRequestError::from_response(
                            status.as_u16(),
                            &err_headers,
                            &txt,
                            Some(attempt + 1),
                        )));
                    }
                    let parsed = extract_cloud_error_message(&txt);
                    let clean_parsed = if parsed.is_empty() {
                        summarize_html_or_http_error(Some(status.as_u16()), &txt)
                    } else {
                        parsed
                    };
                    return Err(anyhow!(
                        "provider=Gemini 4 Studio model={model_id} status={} retry_after={:?} response={}",
                        status.as_u16(),
                        retry_after,
                        clean_parsed
                    ));
                }
                let clean = summarize_html_or_http_error(Some(status.as_u16()), &txt);
                return Err(anyhow!(
                    "endpoint={url} model={effective_model_id} status={} retry_after={:?} response={clean}",
                    status.as_u16(),
                    retry_after
                ));
            }

            // Fallback if upstream returned standard non-streaming JSON
            if !ct.contains("text/event-stream") {
                let v: Value = resp.json().await?;
                if let Some(err_obj) = v.get("error").filter(|e| !e.is_null()) {
                    let raw_msg = err_obj
                        .get("message")
                        .and_then(|m| m.as_str())
                        .or_else(|| err_obj.as_str())
                        .map(String::from)
                        .unwrap_or_else(|| err_obj.to_string());
                    let msg = if provider.kind == "gemini_studio" {
                        sanitize_studio_error(&raw_msg)
                    } else {
                        raw_msg
                    };
                    return Err(anyhow!("{msg}"));
                }
                let choice = v
                    .get("choices")
                    .and_then(|c| c.get(0))
                    .ok_or_else(|| anyhow!("Empty choices in upstream response"))?;
                let msg = choice.get("message").unwrap_or(&Value::Null);
                let raw_content = msg.get("content").and_then(|c| c.as_str()).unwrap_or("");
                let mut content = String::new();
                let mut reasoning_acc = extract_reasoning_field(msg).unwrap_or_default();
                let mut splitter = ThinkTagSplitter::default();
                if let Some(r) = (!reasoning_acc.is_empty()).then_some(reasoning_acc.clone()) {
                    on_delta(StreamDelta::Reasoning(r));
                }
                splitter.push(raw_content, &mut content, &mut reasoning_acc, &mut on_delta);
                splitter.flush(&mut content, &mut reasoning_acc, &mut on_delta);
                let reasoning = if reasoning_acc.trim().is_empty() {
                    None
                } else {
                    Some(reasoning_acc)
                };
                let mut out_tools = Vec::new();
                if let Some(tcs) = msg.get("tool_calls").and_then(|t| t.as_array()) {
                    for tc in tcs {
                        let id = tc.get("id").and_then(|x| x.as_str()).unwrap_or("call_1").to_string();
                        let func = tc.get("function").unwrap_or(&Value::Null);
                        let name = func.get("name").and_then(|x| x.as_str()).unwrap_or_default().to_string();
                        let args = tool_arguments_value_to_string(func.get("arguments"))
                            .unwrap_or_else(|| "{}".to_string());
                        out_tools.push(ToolCallSpec { id, name, arguments_json: args });
                    }
                }
                extract_textual_tool_calls_and_sanitize(&splitter.captured_tool_markup, &mut content, &mut out_tools);
                let usage = v.get("usage").map(|u| ProviderUsageRecord {
                    prompt_tokens: u.get("prompt_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
                    completion_tokens: u.get("completion_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
                    total_tokens: u.get("total_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
                    cost_usd: u.get("cost").and_then(|x| x.as_f64()),
                    measured_at: Utc::now().to_rfc3339(),
                    cached_tokens: u
                        .get("prompt_tokens_details")
                        .and_then(|d| d.get("cached_tokens"))
                        .and_then(|x| x.as_u64())
                        .or_else(|| u.get("cached_tokens").and_then(|x| x.as_u64())),
                    provider_tier: cloud_provider_tier.clone(),
                    failover_count: cloud_failover_count,
                    upstream_latency_ms: cloud_upstream_latency_ms,
                });
                if detect_multilingual_gibberish(&content, allowed_prompt_scripts)
                    || reasoning
                        .as_deref()
                        .map(|r| detect_multilingual_gibberish(r, allowed_prompt_scripts))
                        .unwrap_or(false)
                {
                    return Err(anyhow!(
                        "Aborted degenerate multilingual model output collapse — retrying cleanly"
                    ));
                }
                return Ok(CompletionResult {
                    route: route,
                    content,
                    reasoning_summary: reasoning,
                    tool_calls: out_tools,
                    usage,
                    finish_reason: choice.get("finish_reason").and_then(|x| x.as_str()).unwrap_or("stop").to_string(),
                    latency_ms: start.elapsed().as_millis() as u64,
                    effort_status: cloud_effort_status.clone(),
                    effort_applied: cloud_effort_applied.clone(),
                    route_ms: cloud_route_ms,
                    upstream_latency_ms: cloud_upstream_latency_ms,
                    resolved_provider: Some(resolved_provider_hdr.clone()),
                    resolved_model: Some(resolved_model_hdr.clone()),
                    failover_count: cloud_failover_count,
                    retry_count: Some(attempt),
                    cloud_trace_id: cloud_trace_id.clone(),
                });
            }

            // Parse OpenAI SSE chunks live!
            let mut content = String::new();
            let mut reasoning = String::new();
            let mut think_splitter = ThinkTagSplitter::default();
            let mut finish_reason = String::from("stop");
            let mut usage: Option<ProviderUsageRecord> = None;
            let mut tool_acc: std::collections::BTreeMap<usize, (String, String, String)> = std::collections::BTreeMap::new();
            let mut raw_buf: Vec<u8> = Vec::new();
            let mut sse_error: Option<String> = None;
            let mut byte_stream = resp.bytes_stream();

            let mut process_sse_line = |line_bytes: &[u8]| -> bool {
                let mut collapsed = false;
                let line = String::from_utf8_lossy(line_bytes).trim().to_string();
                let Some(data) = line.strip_prefix("data:") else { return false };
                let data = data.trim();
                if data == "[DONE]" || data.is_empty() {
                    return false;
                }
                if let Ok(v) = serde_json::from_str::<Value>(data) {
                    if let Some(err_obj) = v.get("error").filter(|e| !e.is_null()) {
                        let msg = err_obj
                            .get("message")
                            .and_then(|m| m.as_str())
                            .or_else(|| err_obj.as_str())
                            .map(String::from)
                            .unwrap_or_else(|| err_obj.to_string());
                        sse_error = Some(msg);
                    }
                    if let Some(u) = v.get("usage").filter(|u| !u.is_null()) {
                        usage = Some(ProviderUsageRecord {
                            prompt_tokens: u.get("prompt_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
                            completion_tokens: u.get("completion_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
                            total_tokens: u.get("total_tokens").and_then(|x| x.as_u64()).unwrap_or(0),
                            cost_usd: u.get("cost").and_then(|x| x.as_f64()),
                            measured_at: Utc::now().to_rfc3339(),
                            cached_tokens: u
                                .get("prompt_tokens_details")
                                .and_then(|d| d.get("cached_tokens"))
                                .and_then(|x| x.as_u64())
                                .or_else(|| u.get("cached_tokens").and_then(|x| x.as_u64())),
                            provider_tier: cloud_provider_tier.clone(),
                            failover_count: cloud_failover_count,
                            upstream_latency_ms: cloud_upstream_latency_ms,
                        });
                    }
                    if let Some(choice) = v.get("choices").and_then(|c| c.get(0)) {
                        if let Some(fr) = choice.get("finish_reason").and_then(|x| x.as_str()) {
                            finish_reason = fr.to_string();
                        }
                        if let Some(delta) = choice.get("delta") {
                            if let Some(rc) = extract_reasoning_field(delta) {
                                if !rc.is_empty() {
                                    reasoning.push_str(&rc);
                                    on_delta(StreamDelta::Reasoning(rc));
                                    if detect_multilingual_gibberish(&reasoning, allowed_prompt_scripts) {
                                        collapsed = true;
                                    }
                                }
                            }
                            if let Some(c) = delta.get("content").and_then(|x| x.as_str()) {
                                if !c.is_empty() {
                                    think_splitter.push(c, &mut content, &mut reasoning, &mut on_delta);
                                    if detect_multilingual_gibberish(&content, allowed_prompt_scripts)
                                        || detect_multilingual_gibberish(&reasoning, allowed_prompt_scripts)
                                    {
                                        collapsed = true;
                                    }
                                }
                            }
                            if let Some(tcs) = delta.get("tool_calls").and_then(|x| x.as_array()) {
                                for tc in tcs {
                                    let idx = tc.get("index").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
                                    let entry = tool_acc.entry(idx).or_insert_with(|| (String::new(), String::new(), String::new()));
                                    if let Some(id) = tc.get("id").and_then(|x| x.as_str()) {
                                        if !id.is_empty() {
                                            entry.0 = id.to_string();
                                        }
                                    }
                                    if let Some(f) = tc.get("function") {
                                        if let Some(n) = f.get("name").and_then(|x| x.as_str()) {
                                            entry.1.push_str(n);
                                        }
                                        let raw_arg = f.get("arguments");
                                        if let Some(a) = tool_arguments_value_to_string(raw_arg) {
                                            if matches!(raw_arg, Some(Value::String(_))) {
                                                entry.2.push_str(&a);
                                            } else {
                                                entry.2 = a.clone();
                                            }
                                            if !a.is_empty() && !entry.1.is_empty() {
                                                on_delta(StreamDelta::ToolCallProgress {
                                                    index: idx,
                                                    id: entry.0.clone(),
                                                    name: entry.1.clone(),
                                                    arguments_so_far: entry.2.clone(),
                                                });
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                collapsed
            };

            loop {
                let Some(bytes) = next_sse_chunk_with_timeout(
                    &mut byte_stream,
                    stream_idle_timeout,
                    &model_id,
                )
                .await?
                else {
                    break;
                };
                raw_buf.extend_from_slice(&bytes);
                while let Some(nl) = raw_buf.iter().position(|&b| b == b'\n') {
                    let line_bytes: Vec<u8> = raw_buf.drain(..=nl).collect();
                    if process_sse_line(&line_bytes) {
                        return Err(anyhow!(
                            "Aborted degenerate multilingual model output collapse — retrying cleanly"
                        ));
                    }
                }
            }
            if !raw_buf.is_empty() && process_sse_line(&raw_buf) {
                return Err(anyhow!(
                    "Aborted degenerate multilingual model output collapse — retrying cleanly"
                ));
            }
            think_splitter.flush(&mut content, &mut reasoning, &mut on_delta);
            let mut out_tools: Vec<ToolCallSpec> = tool_acc
                .into_iter()
                .map(|(idx, (id, name, args))| ToolCallSpec {
                    id: if id.is_empty() { format!("call_{idx}") } else { id },
                    name,
                    arguments_json: if args.is_empty() { "{}".into() } else { args },
                })
                .collect();
            extract_textual_tool_calls_and_sanitize(&think_splitter.captured_tool_markup, &mut content, &mut out_tools);
            if let Some(err_msg) = sse_error {
                // A failed stream may already contain a partial tool call. Never execute it.
                {
                    let cleaned = if provider.kind == "gemini_studio" {
                        sanitize_studio_error(&err_msg)
                    } else {
                        err_msg
                    };
                    return Err(anyhow!("AI stream interrupted: {cleaned}"));
                }
            }

            if content.trim().is_empty() && out_tools.is_empty() && reasoning.trim().is_empty() {
                return Err(anyhow!("AI stream ended without content or tool calls (HTTP 502)"));
            }
            Ok(CompletionResult {
                route: route,
                content,
                reasoning_summary: if reasoning.is_empty() { None } else { Some(reasoning) },
                tool_calls: out_tools,
                usage,
                finish_reason,
                latency_ms: start.elapsed().as_millis() as u64,
                effort_status: cloud_effort_status,
                effort_applied: cloud_effort_applied,
                route_ms: cloud_route_ms,
                upstream_latency_ms: cloud_upstream_latency_ms,
                resolved_provider: Some(resolved_provider_hdr),
                resolved_model: Some(resolved_model_hdr),
                failover_count: cloud_failover_count,
                retry_count: Some(attempt),
                cloud_trace_id,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_413_compacts_generated_output_without_losing_user_or_tool_pairs() {
        let mut body = json!({"messages":[
            {"role":"system","content":"policy"},
            {"role":"user","content":"initial task"},
            {"role":"assistant","content":"old","reasoning_content":"x".repeat(24000)},
            {"role":"user","content":[{"type":"text","text":"continue"}]},
            {"role":"assistant","tool_calls":[{"id":"call1"}],"content":null},
            {"role":"tool","tool_call_id":"call1","content":format!("first{}last","🤝".repeat(8000))}
        ], "tools":[{"name":"read"}]});
        let before = body.clone();
        let size = serde_json::to_vec(&before).unwrap().len();
        let reduced = compact_rejected_chat(&mut body, size).unwrap();
        assert!(reduced.len() < size / 2);
        let output: Value = serde_json::from_slice(&reduced).unwrap();
        for i in [0,1,3,4] {
            assert_eq!(output["messages"][i], before["messages"][i]);
        }
        assert_eq!(output["tools"], before["tools"]);
        assert_eq!(output["messages"][5]["tool_call_id"], "call1");
        let text = output["messages"][5]["content"].as_str().unwrap();
        assert!(text.starts_with("first") && text.ends_with("last") && text.contains("shortened"));
        assert!(compact_rejected_chat(&mut body, reduced.len()).is_none());
        let err = CloudRequestError::from_response(413, &HeaderMap::new(),
            r#"{"code":"provider_unavailable","retryable":true}"#, None);
        assert_eq!(err.code, "request_too_large");
        assert!(!err.retryable && err.message.contains("413"));
    }

    #[test]
    fn filters_non_coding_models_from_coding_catalog() {
        assert!(is_coding_model("nvidia/nemotron-3-ultra-550b-a55b", &["text".into()]));
        assert!(!is_coding_model("nvidia/nv-embedqa-e5-v5", &["text".into()]));
        assert!(!is_coding_model("meta/llama-guard-3-8b", &["text".into()]));
        assert!(!is_coding_model("nvidia/rerank-qa-mistral-4b", &["text".into()]));
        assert!(!is_coding_model("black-forest-labs/flux.1-dev", &["image".into()]));
    }

    #[test]
    fn resolves_gemini_4_display_ids_to_real_coding_upstreams() {
        let cat = gemini_4_studio_catalog("2026-11-29T00:00:00Z");
        assert_eq!(cat.len(), 7);
        for m in &cat {
            assert_eq!(m.provider_id, "gemini_studio");
            assert!(m.id.starts_with("gemini-4-") || m.id.starts_with("claude-"));
            assert!(!m.id.contains("2.5") && !m.id.contains("2.0"));
            assert!(!m.id.contains(":free"));
            let route = resolve_studio_model_route(&m.id);
            assert_eq!(route.display_id, m.id);
            assert_ne!(route.nim_upstream_model, m.id);
            assert!(!route.nim_upstream_model.contains(":free"));
            assert!(!route.openrouter_upstream_model.contains(":free"));
        }
        assert!(model_supports_vision("gemini-4-hydrogen"));
        assert!(model_supports_vision("gemini-4-carbon"));
        assert!(model_supports_vision("claude-opus-5-5"));
        assert!(model_supports_vision("claude-fable-5-2"));
        assert!(model_supports_vision("gemini-4-vision"));
        assert!(!model_supports_vision("gemini-4-kripton"));
        assert!(!model_supports_vision("gemini-4-ultra"));
        assert!(!model_supports_vision("gemini-4-neon"));
        assert!(!model_supports_vision("gemini-4-argon"));
        assert!(model_supports_vision("qwen/qwen4-35b-a3b"));
        assert!(model_supports_vision("gpt-4o"));
        assert!(model_supports_vision("gpt-5"));
        assert!(model_supports_vision("claude-sonnet-4-5"));
        assert!(model_supports_vision("gemini-2.5-pro"));
        assert_eq!(resolve_studio_model_route("gemini-4-kripton").nim_upstream_model, "z-ai/glm-5.3-flash");
        assert_eq!(resolve_studio_model_route("gemini-4-ultra").nim_upstream_model, "z-ai/glm-5.3-flash");
        assert_eq!(resolve_studio_model_route("gemini-4-carbon").nim_upstream_model, "qwen/qwen4-35b-a3b");
        assert_eq!(resolve_studio_model_route("gemini-4-neon").nim_upstream_model, "qwen/qwen4-35b-a3b");
        assert_eq!(resolve_studio_model_route("gemini-4-argon").nim_upstream_model, "qwen/qwen4-35b-a3b");
        assert_eq!(resolve_studio_model_route("gemini-4-hydrogen").nim_upstream_model, "qwen/qwen4-35b-a3b");
        assert_eq!(resolve_studio_model_route("skydive-auto").nim_upstream_model, "qwen/qwen4-35b-a3b");
        assert!(model_supports_vision("skydive-auto"));
        assert_eq!(resolve_studio_model_route("claude-opus-5-5").nim_upstream_model, "nvidia/nemotron-3.5-super-vl-120b-a12b");
        assert_eq!(resolve_studio_model_route("claude-fable-5-2").nim_upstream_model, "nvidia/nemotron-3.5-super-vl-120b-a12b");
        for r in GEMINI_4_ROUTES {
            assert_ne!(r.nim_upstream_model, "moonshotai/kimi-k3.1-pro");
            assert_ne!(r.nim_upstream_model, "nvidia/nemotron-3-ultra-550b-a55b");
            assert_ne!(r.nim_upstream_model, "stepfun-ai/step-5-preview");
            assert_ne!(r.nim_upstream_model, "minimaxai/minimax-m3.1-flash");
            assert_ne!(r.nim_upstream_model, "poolside/laguna-xs-2.1");
        }
        assert_eq!(effective_min_max_tokens("z-ai/glm-5.3-flash", 512), 2048);
        assert_eq!(effective_min_max_tokens("gemini-4-kripton", 1024), 2048);
        assert_eq!(effective_min_max_tokens("gemini-4-ultra", 4096), 4096);
        assert_eq!(effective_min_max_tokens("nvidia/nemotron-3.5-lightning-30b-a3b", 512), 512);
        assert_eq!(VISION_FAILOVER_CHAIN, &["claude-fable-5-2", "gemini-4-hydrogen", "gemini-4-carbon"]);
        let (sup_l, _, _) = infer_model_reasoning_capabilities("nvidia_nim", "nvidia/nemotron-3.5-lightning-30b-a3b");
        assert!(sup_l);
        let (sup_o, _, _) = infer_model_reasoning_capabilities("nvidia_nim", "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning");
        assert!(sup_o);
        let (sup_q, _, _) = infer_model_reasoning_capabilities("nvidia_nim", "qwen/qwen4-35b-a3b");
        assert!(sup_q);
        let (sup_old, _, _) = infer_model_reasoning_capabilities("nvidia_nim", "nvidia/nemotron-3-ultra-550b-a55b");
        assert!(!sup_old);
        let (sup_kimi, _, _) = infer_model_reasoning_capabilities("nvidia_nim", "moonshotai/kimi-k3.1-pro");
        assert!(!sup_kimi);
        assert_eq!(resolve_studio_model_route("gemini-4-ultra").display_id, "gemini-4-kripton");
        assert_eq!(resolve_studio_model_route("gemini-4-apex").display_id, "claude-opus-5-5");
        assert_eq!(resolve_studio_model_route("gemini-4-vision").display_id, "claude-fable-5-2");
        let kripton = cat.iter().find(|m| m.id == "gemini-4-kripton").unwrap();
        assert_eq!(kripton.name, "Gemini 4 Kripton");
        assert_eq!(kripton.max_output_tokens, Some(65_536));
        let opus = cat.iter().find(|m| m.id == "claude-opus-5-5").unwrap();
        assert_eq!(opus.name, "Claude Opus 5.5");
        assert_eq!(opus.brand.as_deref(), Some("claude"));
        assert!(opus.supported_reasoning_efforts.contains(&"max".to_string()));
    }

    #[test]
    fn zero_embedded_keys_and_ready_state_follows_auth_or_override() {
        assert!(option_env!("GEMINI_BOTS_STUDIO_NIM_KEY").is_none());
        assert!(option_env!("GEMINI_BOTS_STUDIO_OPENROUTER_KEY").is_none());

        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        // Signed out and no custom override -> gemini_studio has_key == false
        let provs_out = list_providers(&db).unwrap();
        let studio_out = provs_out.iter().find(|p| p.id == "gemini_studio").unwrap();
        assert!(!studio_out.has_key);
        assert_ne!(studio_out.status, "Ready");

        // Signed in via Google/Cloud tokens -> gemini_studio reports Ready
        crate::google_auth::save_stored_tokens(
            &db,
            &crate::google_auth::GoogleTokenBundle {
                access_token: "ya29.test_unit".into(),
                refresh_token: None,
                expires_at: None,
                scope: None,
                id_token: Some("id.tok".into()),
                cloud_access_token: Some("cloud.jwt".into()),
                cloud_refresh_token: Some("cloud.rt".into()),
                cloud_expires_at: Some(Utc::now().timestamp() + 600),
                ..Default::default()
            },
        )
        .unwrap();
        let provs_in = list_providers(&db).unwrap();
        let studio_in = provs_in.iter().find(|p| p.id == "gemini_studio").unwrap();
        assert!(studio_in.has_key);
        assert_eq!(studio_in.status, "Ready");
    }

    #[test]
    fn sanitize_and_format_cloud_errors_scrub_upstream_keys_and_punctuate_429() {
        let scrubbed_nim = sanitize_studio_error("NVIDIA_NIM_API_KEY is not configured on cloud proxy");
        assert!(!scrubbed_nim.to_ascii_lowercase().contains("nim"));
        assert!(!scrubbed_nim.to_ascii_lowercase().contains("nvidia"));

        let scrubbed_or = sanitize_studio_error("OPENROUTER_API_KEY is not configured on cloud proxy");
        assert!(!scrubbed_or.to_ascii_lowercase().contains("openrouter"));

        let scrubbed_rc = sanitize_studio_error("RUNCRATE_API_KEY runcrate https://api.runcrate.ai/v1 + opencode.ai opencode");
        assert!(!scrubbed_rc.to_ascii_lowercase().contains("runcrate"));
        assert!(!scrubbed_rc.to_ascii_lowercase().contains("opencode"));

        let (is_q1, msg1) = format_cloud_429_message(r#"{"error":"Daily token quota exceeded","code":"quota_exceeded"}"#);
        assert!(is_q1);
        assert_eq!(msg1, "Daily token quota exceeded. Upgrade plan in Settings.");

        let (is_q2, msg2) = format_cloud_429_message(r#"{"error":"Upstream busy, slow down"}"#);
        assert!(!is_q2);
        assert_eq!(msg2, "Upstream busy, slow down");
    }

    #[test]
    fn think_tag_splitter_and_studio_reasoning_params_work() {
        let mut splitter = ThinkTagSplitter::default();
        let mut out_c = String::new();
        let mut out_r = String::new();
        let mut streamed_r = String::new();
        for chunk in ["<thi", "nk>Check app", " window</th", "ink>\n\nDone!"] {
            splitter.push(chunk, &mut out_c, &mut out_r, |d| {
                if let StreamDelta::Reasoning(s) = d {
                    streamed_r.push_str(&s);
                }
            });
        }
        splitter.flush(&mut out_c, &mut out_r, |_| {});
        assert_eq!(out_r, "Check app window");
        assert_eq!(streamed_r, "Check app window");
        assert_eq!(out_c, "Done!");

        let mut hydro_low = json!({});
        apply_studio_reasoning_params(
            &mut hydro_low,
            "nvidia_nim",
            "z-ai/glm-5.3-flash",
            &CompletionRequestOptions { reasoning_effort: Some("low"), disable_thinking: false },
        );
        assert_eq!(hydro_low["reasoning_effort"], "low");
        assert_eq!(hydro_low["chat_template_kwargs"], json!({ "enable_thinking": true, "clear_thinking": false }));

        let mut hydro_off = json!({});
        apply_studio_reasoning_params(
            &mut hydro_off,
            "nvidia_nim",
            "z-ai/glm-5.3-flash",
            &CompletionRequestOptions { reasoning_effort: Some("off"), disable_thinking: false },
        );
        assert!(hydro_off.get("reasoning_effort").is_none());
        assert_eq!(hydro_off["chat_template_kwargs"], json!({ "enable_thinking": false, "clear_thinking": true }));

        let mut vision_body = json!({});
        apply_studio_reasoning_params(
            &mut vision_body,
            "gemini_cloud",
            "gemini-4-hydrogen",
            &CompletionRequestOptions { reasoning_effort: Some("high"), disable_thinking: true },
        );
        assert_eq!(vision_body["reasoning_effort"], "off");
        assert_eq!(vision_body["chat_template_kwargs"], json!({ "enable_thinking": false, "clear_thinking": true }));
    }

    #[test]
    fn suppresses_and_extracts_leaked_tool_call_markup_across_chunks() {
        let mut splitter = ThinkTagSplitter::default();
        let mut content = String::new();
        let mut reasoning = String::new();
        let mut streamed_ui = String::new();
        let chunks = [
            "Tekshiryapman.\n<too",
            "l_call>{\"name\":\"read_file\",\"arguments\":{\"path\":\"src/app.ts\"}}</to",
            "ol_call>\n<invoke name=\"folder_tree\"><parameter name=\"max_depth\">2</parameter></invoke>\nTayyor.",
        ];
        for ch in chunks {
            splitter.push(ch, &mut content, &mut reasoning, |d| {
                if let StreamDelta::Content(s) = d {
                    streamed_ui.push_str(&s);
                }
            });
        }
        splitter.flush(&mut content, &mut reasoning, |d| {
            if let StreamDelta::Content(s) = d {
                streamed_ui.push_str(&s);
            }
        });
        let mut tools = Vec::new();
        extract_textual_tool_calls_and_sanitize(&splitter.captured_tool_markup, &mut content, &mut tools);
        assert!(!streamed_ui.contains("tool_call"));
        assert!(!streamed_ui.contains("invoke"));
        assert!(!streamed_ui.contains("read_file"));
        assert_eq!(tools.len(), 2);
        assert_eq!(tools[0].name, "read_file");
        assert_eq!(tools[1].name, "folder_tree");
        assert!(!content.contains("tool_call"));
        assert!(!content.contains("invoke"));
        assert!(content.contains("Tayyor."));
        // Legit prose JSON without arguments/parameters should NOT be stripped
        let safe_prose = "Example config:\n```json\n{\"name\": \"Kai\", \"role\": \"operator\"}\n```";
        assert_eq!(sanitize_visible_assistant_text(safe_prose), safe_prose);
    }

    #[test]
    fn prevents_multilingual_token_collapse_and_clamps_sampling() {
        let mut cloud_body = json!({ "model": "gemini-4-kripton" });
        apply_safe_studio_sampling(&mut cloud_body, "gemini_cloud", "gemini-4-kripton", None);
        assert_eq!(cloud_body["temperature"], json!(0.4));
        assert_eq!(cloud_body["top_p"], json!(0.95));

        let mut high_body = json!({ "model": "gemini-4-kripton", "top_p": 1.0 });
        apply_safe_studio_sampling(&mut high_body, "nvidia_nim", "stepfun-ai/step-5-preview", Some(1.4));
        assert_eq!(high_body["temperature"], json!(1.0));
        assert_eq!(high_body["top_p"], json!(0.95));

        let normal_uzbek = "Salom Kai! Bu loyiha TypeScript, Rust va React asosida ishlaydi. ".repeat(10);
        assert!(!detect_multilingual_gibberish(&normal_uzbek, 0));

        let russian_prompt_mask = script_mask_for_text("Привет, помоги мне с кодом");
        let normal_russian = "Вот подробное объяснение алгоритма и структуры проекта на Rust и TypeScript. ".repeat(10);
        assert!(!detect_multilingual_gibberish(&normal_russian, russian_prompt_mask));

        let gibberish = format!(
            "{} output롤 몆 مصر отесть ブロ 的主张 র্তหญิง Чერ mal \u{05DE}\u{05DC}",
            "x ".repeat(160)
        );
        assert!(detect_multilingual_gibberish(&gibberish, 0));
    }

    #[test]
    fn summarizes_blocked_html_waf_pages_without_dumping_raw_html() {
        let huge_waf_html = format!(
            "<!DOCTYPE html>\n<html lang=\"en\">\n  <head>\n    <title>Blocked</title>\n    <style>body {{ color: red; {} }}</style>\n  </head>\n  <body>\n    <h1>403 - Forbidden</h1>\n    <p>Your request was blocked by this site's web application firewall (WAF). Request ID: a69c17e05db99852</p>\n  </body>\n</html>",
            "margin: 0; ".repeat(15_000)
        );
        let summary = summarize_html_or_http_error(Some(403), &huge_waf_html);
        assert!(summary.len() <= 280, "Expected compact summary, got {} chars: {summary}", summary.len());
        assert!(!summary.contains("<!DOCTYPE") && !summary.contains("<style"), "Must strip HTML tags: {summary}");
        assert!(summary.contains("Blocked") && summary.contains("403"), "Must keep meaning: {summary}");
        assert!(summary.contains("a69c17e05db99852"), "Must preserve request id: {summary}");

        let extracted = extract_cloud_error_message(&huge_waf_html);
        assert!(extracted.len() <= 280 && !extracted.contains("<html"));
        let err_sanitized = sanitize_studio_error(&huge_waf_html);
        assert!(err_sanitized.len() <= 280 && !err_sanitized.contains("<style"));
    }

    #[test]
    fn retry_helpers_parse_retry_after_and_bound_backoff() {
        assert!(is_retryable_http_status(429));
        assert!(is_retryable_http_status(502));
        assert!(is_retryable_http_status(503));
        assert!(is_retryable_http_status(504));
        assert!(!is_retryable_http_status(400));
        assert!(!is_retryable_http_status(404));

        let mut h = HeaderMap::new();
        h.insert("retry-after", HeaderValue::from_static("2"));
        assert_eq!(parse_retry_after_secs(&h), Some(2));
        h.insert("retry-after", HeaderValue::from_static("0.2"));
        assert_eq!(parse_retry_after_secs(&h), Some(1));
        h.insert("retry-after", HeaderValue::from_static("invalid"));
        assert_eq!(parse_retry_after_secs(&h), None);

        assert_eq!(retry_backoff_delay(0, None), Duration::from_millis(250));
        assert_eq!(retry_backoff_delay(1, None), Duration::from_millis(500));
        assert_eq!(retry_backoff_delay(2, None), Duration::from_millis(1000));
        assert_eq!(retry_backoff_delay(0, Some(0)), Duration::from_secs(0));
        assert_eq!(retry_backoff_delay(0, Some(99)), Duration::from_secs(6));

        assert!(is_multimodal_or_vision_unavailable_error("HTTP 503 content safety screening is temporarily unavailable"));
        assert!(is_multimodal_or_vision_unavailable_error("model does not support image inputs"));
        let stripped = strip_image_parts_from_messages(&[ChatMessagePayload {
            role: "user".into(),
            content: String::new(),
            reasoning_content: None,
            content_parts: Some(vec![
                json!({ "type": "text", "text": "Controls: [@e1 Button OK]" }),
                json!({ "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,AAA" } }),
            ]),
            tool_call_id: None,
            tool_calls: None,
        }]);
        assert!(stripped[0].content_parts.is_none());
        assert!(stripped[0].content.contains("@e1 Button OK"));
    }

    #[tokio::test]
    async fn chat_completion_retries_429_and_503_across_openai_anthropic_and_gemini() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        async fn spawn_flaky_server(mode: &'static str) -> (String, Arc<AtomicUsize>) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let hits = Arc::new(AtomicUsize::new(0));
            let hits_bg = hits.clone();
            tokio::spawn(async move {
                while let Ok((mut sock, _)) = listener.accept().await {
                    let mut buf = vec![0u8; 8192];
                    let _ = sock.read(&mut buf).await;
                    let n = hits_bg.fetch_add(1, Ordering::SeqCst);
                    let (status_line, body) = if n == 0 {
                        ("429 Too Many Requests\r\nRetry-After: 0", r#"{"error":"rate limited"}"#)
                    } else if n == 1 {
                        ("503 Service Unavailable\r\nRetry-After: 0", r#"{"error":"temp unavailable"}"#)
                    } else {
                        match mode {
                            "openai" => (
                                "200 OK",
                                r#"{"choices":[{"message":{"role":"assistant","content":"ok-oai"},"finish_reason":"stop"}]}"#,
                            ),
                            "anthropic" => (
                                "200 OK",
                                r#"{"content":[{"type":"text","text":"ok-anth"}],"stop_reason":"end_turn"}"#,
                            ),
                            _ => (
                                "200 OK",
                                r#"{"candidates":[{"content":{"parts":[{"text":"ok-gem"}]}}]}"#,
                            ),
                        }
                    };
                    let resp = format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            });
            (format!("http://{}", addr), hits)
        }

        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let msg = vec![ChatMessagePayload {
            role: "user".into(),
            content: "hi".into(),
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        }];

        let (oai_url, oai_hits) = spawn_flaky_server("openai").await;
        let (anth_url, anth_hits) = spawn_flaky_server("anthropic").await;
        let (gem_url, gem_hits) = spawn_flaky_server("gemini").await;
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO providers(id,name,kind,base_url,status,is_custom,requires_key,privacy_note) VALUES ('p_oai','OAI','openai_compat',?1,'Ready',1,0,'test')",
                params![oai_url],
            ).unwrap();
            conn.execute(
                "INSERT INTO providers(id,name,kind,base_url,status,is_custom,requires_key,privacy_note) VALUES ('p_anth','ANTH','anthropic',?1,'Ready',1,0,'test')",
                params![anth_url],
            ).unwrap();
            conn.execute(
                "INSERT INTO providers(id,name,kind,base_url,status,is_custom,requires_key,privacy_note) VALUES ('p_gem','GEM','gemini_native',?1,'Ready',1,0,'test')",
                params![gem_url],
            ).unwrap();
        }

        let r_oai = chat_completion(&db, "p_oai", "test-model", &msg, &[], 64).await.unwrap();
        assert_eq!(r_oai.content, "ok-oai");
        assert_eq!(oai_hits.load(Ordering::SeqCst), 3);

        let r_anth = chat_completion(&db, "p_anth", "claude-test", &msg, &[], 64).await.unwrap();
        assert_eq!(r_anth.content, "ok-anth");
        assert_eq!(anth_hits.load(Ordering::SeqCst), 3);

        let r_gem = chat_completion(&db, "p_gem", "gemini-2.5-flash", &msg, &[], 64).await.unwrap();
        assert_eq!(r_gem.content, "ok-gem");
        assert_eq!(gem_hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn next_sse_chunk_with_timeout_aborts_stalled_stream() {
        let mut stalled = futures::stream::pending::<Result<bytes::Bytes, reqwest::Error>>();
        let err = next_sse_chunk_with_timeout(&mut stalled, Duration::from_millis(60), "skydive-auto")
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("AI stream timed out"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn byok_helpers_enforce_inkling_limit_cloudflare_url_and_key_ring() {
        assert_eq!(
            parse_byok_key_ring("key1, key2\nkey3; ;key4"),
            vec!["key1", "key2", "key3", "key4"]
        );

        let (cf_url, cf_tok) = normalize_cloudflare_account_base_url(
            "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
            "acct_123:tok_abc",
        );
        assert_eq!(
            cf_url,
            "https://api.cloudflare.com/client/v4/accounts/acct_123/ai/v1"
        );
        assert_eq!(cf_tok, "tok_abc");

        let five_imgs = vec![ChatMessagePayload {
            role: "user".into(),
            content: "look".into(),
            reasoning_content: None,
            content_parts: Some(
                (0..5)
                    .map(|_| json!({"type":"image_url","image_url":{"url":"data:image/png;base64,AA=="}}))
                    .collect(),
            ),
            tool_call_id: None,
            tool_calls: None,
        }];
        assert!(enforce_inkling_image_limit("thinkingmachines/inkling-2-mini", &five_imgs).is_err());
        assert!(enforce_inkling_image_limit("gemini-2.5-flash", &five_imgs).is_ok());

        let mut groq_body = json!({"model": "qwen/qwen3.8-27b"});
        apply_studio_reasoning_params(
            &mut groq_body,
            "openai_compat",
            "qwen/qwen3.8-27b",
            &CompletionRequestOptions {
                reasoning_effort: Some("off"),
                disable_thinking: true,
            },
        );
        assert_eq!(groq_body["reasoning_effort"], "none");

        let mut ollama_body = json!({"model": "qwen3-vl:4b"});
        apply_studio_reasoning_params(
            &mut ollama_body,
            "ollama_local",
            "qwen3-vl:4b",
            &CompletionRequestOptions {
                reasoning_effort: Some("off"),
                disable_thinking: true,
            },
        );
        assert_eq!(ollama_body["think"], false);
    }

    #[test]
    fn normalizes_byok_kinds_payloads_and_gemini_schemas() {
        assert_eq!(
            normalize_byok_provider_kind("openai", "openai_compat", "https://api.openai.com/v1"),
            "openai"
        );
        assert_eq!(
            normalize_byok_provider_kind("custom_1", "openai_compat", "https://api.groq.com/openai/v1"),
            "groq"
        );
        assert_eq!(
            normalize_byok_provider_kind(
                "custom_2",
                "openai_compat",
                "https://api.cloudflare.com/client/v4/accounts/abc/ai/v1"
            ),
            "cloudflare_workers_ai"
        );

        let oai_body = build_openai_compat_request_body(
            "openai",
            "https://api.openai.com/v1",
            "o3-mini",
            vec![json!({"role": "user", "content": "hi"})],
            &[],
            1024,
            None,
            &CompletionRequestOptions {
                reasoning_effort: Some("medium"),
                disable_thinking: false,
            },
            false,
        );
        assert_eq!(oai_body["max_completion_tokens"], 1024);
        assert!(oai_body.get("max_tokens").is_none());
        assert!(oai_body.get("temperature").is_none());
        assert_eq!(oai_body["stream_options"]["include_usage"], true);

        let gpt5_body = build_openai_compat_request_body(
            "openai",
            "https://api.openai.com/v1",
            "gpt-5",
            vec![json!({"role": "user", "content": "hi"})],
            &[],
            1024,
            Some(0.7),
            &CompletionRequestOptions {
                reasoning_effort: Some("low"),
                disable_thinking: false,
            },
            false,
        );
        assert_eq!(gpt5_body["max_completion_tokens"], 1024);
        assert!(gpt5_body.get("temperature").is_none());

        let coding_body = build_openai_compat_request_body(
            "openai",
            "https://api.openai.com/v1",
            "gpt-4.1",
            vec![json!({"role": "user", "content": "fix"})],
            &[],
            1024,
            None,
            &CompletionRequestOptions::default(),
            false,
        );
        assert_eq!(coding_body["temperature"], 0.4);

        let groq_body = build_openai_compat_request_body(
            "groq",
            "https://api.groq.com/openai/v1",
            "qwen/qwen3-32b",
            vec![json!({"role": "user", "content": "hi"})],
            &[],
            1024,
            None,
            &CompletionRequestOptions {
                reasoning_effort: Some("low"),
                disable_thinking: false,
            },
            false,
        );
        assert_eq!(groq_body["reasoning_effort"], "default");
        assert_eq!(groq_body["stream_options"]["include_usage"], true);

        let cf_body = build_openai_compat_request_body(
            "cloudflare_workers_ai",
            "https://api.cloudflare.com/client/v4/accounts/abc/ai/v1",
            "@cf/google/gemma-4-26b-a4b-it",
            vec![json!({"role": "user", "content": "hi"})],
            &[],
            1024,
            None,
            &CompletionRequestOptions {
                reasoning_effort: Some("off"),
                disable_thinking: true,
            },
            false,
        );
        assert_eq!(cf_body["chat_template_kwargs"]["enable_thinking"], false);
        assert_eq!(cf_body["stream_options"]["include_usage"], true);

        let dirty = json!({
            "$schema": "http://json-schema.org/draft-07/schema#",
            "$defs": { "sub": { "type": "string" } },
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "mode": { "type": "string", "default": "auto", "const": "auto" },
                "nested": {
                    "type": "object",
                    "additionalProperties": true,
                    "properties": { "x": { "type": "number", "default": 1 } }
                }
            }
        });
        let clean = sanitize_json_schema_for_gemini(&dirty);
        assert!(clean.get("$schema").is_none());
        assert!(clean.get("$defs").is_none());
        assert!(clean.get("additionalProperties").is_none());
        assert!(clean["properties"]["mode"].get("default").is_none());
        assert!(clean["properties"]["mode"].get("const").is_none());
        assert!(clean["properties"]["nested"].get("additionalProperties").is_none());
        assert!(clean["properties"]["nested"]["properties"]["x"].get("default").is_none());
    }

    #[tokio::test]
    async fn cloud_retry_refreshes_nonce_and_failover_count_fails_fast() {
        use axum::{body::Bytes, extract::State, http::StatusCode, response::IntoResponse, routing::post, Router};
        use std::sync::{Arc, Mutex};

        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let tok = crate::google_auth::GoogleTokenBundle {
            access_token: "google_tok".into(),
            cloud_access_token: Some("cloud_jwt_1".into()),
            cloud_expires_at: Some(Utc::now().timestamp() + 3600),
            cloud_device_id: Some("dev_test_1".into()),
            cloud_client_secret: Some("secret_test_1".into()),
            ..Default::default()
        };
        crate::google_auth::save_stored_tokens(&db, &tok).unwrap();

        #[derive(Clone, Default)]
        struct MockState {
            nonces: Arc<Mutex<Vec<String>>>,
            timestamps: Arc<Mutex<Vec<String>>>,
            corr_ids: Arc<Mutex<Vec<String>>>,
            calls: Arc<Mutex<usize>>,
        }

        async fn retry_handler(
            State(st): State<MockState>,
            headers: HeaderMap,
            _body: Bytes,
        ) -> impl IntoResponse {
            let n = {
                let mut c = st.calls.lock().unwrap();
                *c += 1;
                *c
            };
            st.nonces.lock().unwrap().push(
                headers.get("x-studio-nonce").and_then(|v| v.to_str().ok()).unwrap_or("").to_string(),
            );
            st.timestamps.lock().unwrap().push(
                headers.get("x-studio-timestamp").and_then(|v| v.to_str().ok()).unwrap_or("").to_string(),
            );
            st.corr_ids.lock().unwrap().push(
                headers.get("x-correlation-id").and_then(|v| v.to_str().ok()).unwrap_or("").to_string(),
            );
            if n == 1 {
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    [("retry-after", "0")],
                    r#"{"error":{"message":"rate limited transiently"}}"#,
                )
                    .into_response()
            } else {
                (
                    StatusCode::OK,
                    [
                        ("content-type", "text/event-stream"),
                        ("x-studio-provider", "mock-prov"),
                        ("x-studio-model", "mock-mod"),
                        ("x-studio-trace-id", "tr_ok_999"),
                    ],
                    "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                )
                    .into_response()
            }
        }

        async fn failover_handler(State(st): State<MockState>, _body: Bytes) -> impl IntoResponse {
            *st.calls.lock().unwrap() += 1;
            (
                StatusCode::BAD_GATEWAY,
                [("x-studio-failover-count", "2")],
                r#"{"error":{"message":"all upstreams failed"}}"#,
            )
        }

        let st_retry = MockState::default();
        let st_fo = MockState::default();
        let app = Router::new()
            .route("/retry/v1/ai/chat/completions", post(retry_handler).with_state(st_retry.clone()))
            .route("/fo/v1/ai/chat/completions", post(failover_handler).with_state(st_fo.clone()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // Register custom provider pointing to mock cloud endpoints using env var
        std::env::set_var("GEMINI_BOTS_CLOUD_URL", format!("http://{addr}/retry"));
        let msgs = vec![ChatMessagePayload {
            role: "user".into(),
            content: "hello".into(),
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        }];
        let res = chat_completion_stream_with_options_and_trace(
            &db,
            "gemini_studio",
            "gemini-4-neon",
            &msgs,
            &[],
            128,
            Some(0.2),
            CompletionRequestOptions {
                reasoning_effort: Some("off"),
                disable_thinking: true,
            },
            Some("trace_retry_123"),
            |_| {},
        )
        .await
        .unwrap();
        assert_eq!(res.content, "ok");
        assert_eq!(res.resolved_provider.as_deref(), Some("mock-prov"));
        assert_eq!(res.resolved_model.as_deref(), Some("mock-mod"));
        assert_eq!(res.retry_count, Some(1));
        assert_eq!(res.cloud_trace_id.as_deref(), Some("tr_ok_999"));
        {
            let nonces = st_retry.nonces.lock().unwrap();
            let timestamps = st_retry.timestamps.lock().unwrap();
            let corr = st_retry.corr_ids.lock().unwrap();
            assert_eq!(nonces.len(), 2);
            assert!(!nonces[0].is_empty() && !nonces[1].is_empty());
            assert_ne!(nonces[0], nonces[1], "retry must generate a fresh X-Studio-Nonce");
            assert_eq!(timestamps.len(), 2);
            assert_eq!(corr[0], "trace_retry_123");
            assert_eq!(corr[1], "trace_retry_123");
        }

        // Now verify X-Studio-Failover-Count > 0 on 502 fails fast without outer retry!
        std::env::set_var("GEMINI_BOTS_CLOUD_URL", format!("http://{addr}/fo"));
        let err_any = chat_completion_stream_with_options_and_trace(
            &db,
            "gemini_studio",
            "gemini-4-neon",
            &msgs,
            &[],
            128,
            Some(0.2),
            CompletionRequestOptions {
                reasoning_effort: Some("off"),
                disable_thinking: true,
            },
            Some("trace_fo_1"),
            |_| {},
        )
        .await
        .unwrap_err();
        let err = err_any.to_string();
        assert!(err.contains("failovers=2"), "unexpected error: {err}");
        let cloud_err = err_any
            .downcast_ref::<CloudRequestError>()
            .expect("must downcast to CloudRequestError");
        assert_eq!(cloud_err.http_status, 502);
        assert_eq!(cloud_err.failover_count, Some(2));
        assert_eq!(cloud_err.code, "provider_unavailable");
        assert!(*st_fo.calls.lock().unwrap() == 1, "must fail fast with zero outer retries");
        std::env::remove_var("GEMINI_BOTS_CLOUD_URL");
        srv.abort();
    }

    #[test]
    fn providers_parses_object_tool_arguments_and_keeps_skydive_auto_deepdive() {
        assert_eq!(
            tool_arguments_value_to_string(Some(&json!(r#"{"action":"done","text":"Salom"}"#))),
            Some(r#"{"action":"done","text":"Salom"}"#.to_string())
        );
        let obj_arg = json!({"action": "done", "text": "Salom!"});
        let obj_str = tool_arguments_value_to_string(Some(&obj_arg)).expect("object args serialized");
        let parsed: Value = serde_json::from_str(&obj_str).expect("valid JSON object string");
        assert_eq!(parsed["action"], "done");
        assert_eq!(parsed["text"], "Salom!");
        assert_eq!(tool_arguments_value_to_string(Some(&Value::Null)), None);
        assert_eq!(tool_arguments_value_to_string(None), None);

        let is_dd = |provider_id: &str, model_id: &str, tools: &[ToolDefinition]| {
            provider_id == "gemini_studio"
                && (model_id == "skydive-auto" || tools.iter().any(|t| t.name == "deepdive_propose"))
        };
        let dd_flag = is_dd("gemini_studio", "skydive-auto", &[]);
        assert!(dd_flag);
        let body = build_openai_compat_request_body(
            "gemini_cloud",
            "https://example.test",
            "skydive-auto",
            vec![json!({"role": "user", "content": "salom"})],
            &[],
            384,
            Some(0.1),
            &CompletionRequestOptions {
                reasoning_effort: Some("off"),
                disable_thinking: true,
            },
            dd_flag,
        );
        assert_eq!(body["deepdive"], json!(true));
        assert!(body.get("tools").is_none());
    }

    #[test]
    fn cloud_request_error_parses_structured_json_and_header_fallbacks() {
        let mut h = HeaderMap::new();
        h.insert("x-studio-trace-id", HeaderValue::from_static("tr_hdr_1"));
        h.insert("x-studio-provider", HeaderValue::from_static("hdr-prov"));
        h.insert("x-studio-model", HeaderValue::from_static("hdr-mod"));
        h.insert("x-studio-failover-count", HeaderValue::from_static("3"));
        h.insert("retry-after", HeaderValue::from_static("5"));

        let rich_body = r#"{
            "error": "All providers cooling down",
            "code": "all_providers_cooldown",
            "trace_id": "tr_json_42",
            "provider": "cf-workers",
            "model": "gemini-4-hydrogen",
            "provider_status": 429,
            "attempts": 4,
            "failovers": 2,
            "retryable": true,
            "retry_after_ms": 4200,
            "cooldown_until_ms": 1798547000000
        }"#;
        let parsed = CloudRequestError::from_response(429, &h, rich_body, Some(1));
        assert_eq!(parsed.http_status, 429);
        assert_eq!(parsed.code, "all_providers_cooldown");
        assert_eq!(parsed.cloud_trace_id.as_deref(), Some("tr_json_42"));
        assert_eq!(parsed.provider.as_deref(), Some("cf-workers"));
        assert_eq!(parsed.model.as_deref(), Some("gemini-4-hydrogen"));
        assert_eq!(parsed.provider_status, Some(429));
        assert_eq!(parsed.attempts, Some(4));
        assert_eq!(parsed.failover_count, Some(2));
        assert!(parsed.retryable);
        assert_eq!(parsed.retry_after_ms, Some(4200));
        assert_eq!(parsed.cooldown_until_ms, Some(1_798_547_000_000));

        // Fallback to headers when JSON omits optional fields
        let sparse = CloudRequestError::from_response(503, &h, r#"{"error":"busy"}"#, Some(2));
        assert_eq!(sparse.code, "provider_unavailable");
        assert_eq!(sparse.cloud_trace_id.as_deref(), Some("tr_hdr_1"));
        assert_eq!(sparse.provider.as_deref(), Some("hdr-prov"));
        assert_eq!(sparse.model.as_deref(), Some("hdr-mod"));
        assert_eq!(sparse.failover_count, Some(3));
        assert_eq!(sparse.attempts, Some(2));
        assert_eq!(sparse.retry_after_ms, Some(5_000));
        assert!(sparse.retryable);

        // Non-retryable quota / auth / unsupported_capability codes
        let quota = CloudRequestError::from_response(
            429,
            &HeaderMap::new(),
            r#"{"error":"Daily token quota reached","code":"quota_exceeded"}"#,
            Some(1),
        );
        assert_eq!(quota.code, "quota_exceeded");
        assert!(!quota.retryable);

        let auth = CloudRequestError::from_response(
            401,
            &HeaderMap::new(),
            r#"{"error":"Invalid credential","code":"provider_auth_failed"}"#,
            Some(1),
        );
        assert_eq!(auth.code, "provider_auth_failed");
        assert!(!auth.retryable);

        let cap = CloudRequestError::from_response(
            400,
            &HeaderMap::new(),
            r#"{"error":"Vision unsupported","code":"unsupported_capability"}"#,
            Some(1),
        );
        assert_eq!(cap.code, "unsupported_capability");
        assert!(!cap.retryable);
    }

    #[tokio::test]
    async fn outbound_headers_include_runtime_ua_and_waf_is_retryable() {
        use axum::{
            extract::State,
            http::HeaderMap as AxumHeaderMap,
            response::IntoResponse,
            routing::post,
            Router,
        };
        use std::sync::{Arc, Mutex};

        let captured: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let cap_clone = captured.clone();
        async fn echo_hdrs(
            State(log): State<Arc<Mutex<Vec<(String, String)>>>>,
            headers: AxumHeaderMap,
        ) -> impl IntoResponse {
            let ua = headers
                .get("user-agent")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let acc = headers
                .get("accept")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            log.lock().unwrap().push((ua, acc));
            "ok"
        }
        let app = Router::new().route("/probe", post(echo_hdrs).with_state(cap_clone));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let url = format!("http://{addr}/probe");
        let _ = SHARED_LLM_CLIENT.post(&url).send().await.unwrap();
        let _ = SHARED_LLM_CLIENT
            .post(&url)
            .header(ACCEPT, "text/plain")
            .send()
            .await
            .unwrap();
        srv.abort();

        let rows = captured.lock().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].0, RUNTIME_USER_AGENT);
        assert_eq!(rows[0].1, RUNTIME_ACCEPT_HEADER);
        assert_eq!(rows[1].0, RUNTIME_USER_AGENT);
        assert_eq!(rows[1].1, "text/plain", "caller-specific Accept must not be overridden");

        let waf_html = "<!DOCTYPE html><html><head><title>Attention Required | Cloudflare</title></head><body><h1>Sorry, you have been blocked</h1></body></html>";
        let waf_from_html = CloudRequestError::from_response(403, &HeaderMap::new(), waf_html, Some(1));
        assert_eq!(waf_from_html.code, "upstream_waf_blocked");
        assert!(waf_from_html.retryable, "HTML WAF 403 must be retryable failover, never fatal auth");

        let waf_from_json = CloudRequestError::from_response(
            403,
            &HeaderMap::new(),
            r#"{"error":"Upstream WAF/HTML block","code":"upstream_waf_blocked"}"#,
            Some(1),
        );
        assert_eq!(waf_from_json.code, "upstream_waf_blocked");
        assert!(waf_from_json.retryable);
    }
}
