use crate::db::Database;
use crate::google_auth::{
    build_cloud_proof_headers, ensure_cloud_access_token, force_refresh_cloud_access_token,
    has_cloud_or_google_auth, is_retryable_cloud_proof_error,
};
use crate::providers::{cloud_base_url, load_provider_key};
use crate::security::resolve_within_workspace;
use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::Utc;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub const DEFAULT_DIRECT_IMAGE_API_URL: &str = "https://img-gen-api-5r9w.onrender.com";
pub const DEFAULT_IMAGE_MODEL: &str = "gemini-web-image";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageGenRequest {
    pub prompt: String,
    #[serde(default = "default_n")]
    pub n: u8,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub save_to: Option<String>,
    #[serde(default)]
    pub workspace_root: Option<PathBuf>,
}

fn default_n() -> u8 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeneratedImageRecord {
    pub id: String,
    pub filename: String,
    pub mime_type: String,
    pub url: String,
    pub local_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_saved_path: Option<String>,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revised_prompt: Option<String>,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub size_bytes: usize,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageGenOutput {
    pub id: String,
    pub prompt: String,
    pub model: String,
    pub provider: String,
    pub duration_ms: u64,
    pub images: Vec<GeneratedImageRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<Value>,
}

pub fn generated_images_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("scratch").join("images")
}

pub fn sanitize_image_error(raw: &str) -> String {
    let mut out = raw
        .replace("https://img-gen-api-5r9w.onrender.com", "Gemini Image Engine")
        .replace("img-gen-api-5r9w.onrender.com", "image-engine")
        .replace("IMAGE_API_KEY", "Image Engine Key");
    if let Ok(re) = regex::Regex::new(r"https?://img-gen-api[^\s\x22']*") {
        out = re.replace_all(&out, "Gemini Image Engine").to_string();
    }
    if let Ok(re) = regex::Regex::new(r"\bgk_[A-Za-z0-9_-]{8,}\b") {
        out = re.replace_all(&out, "[redacted-key]").to_string();
    }
    if let Ok(re) = regex::Regex::new(r"\b[0-9a-fA-F]{32}\b") {
        out = re.replace_all(&out, "[redacted-account]").to_string();
    }
    out.trim().to_string()
}

pub fn sniff_image_format_and_dims(
    bytes: &[u8],
) -> (&'static str, &'static str, Option<u32>, Option<u32>) {
    // PNG magic + IHDR width/height
    if bytes.len() >= 24
        && &bytes[0..8] == b"\x89PNG\r\n\x1a\n"
        && &bytes[12..16] == b"IHDR"
    {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return ("png", "image/png", Some(w), Some(h));
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return ("png", "image/png", None, None);
    }

    // JPEG magic + SOF marker scan for dimensions
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut i = 2usize;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xFF {
                i += 1;
                continue;
            }
            let marker = bytes[i + 1];
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
                i += 2;
                continue;
            }
            let seg_len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
            if seg_len < 2 {
                break;
            }
            if matches!(
                marker,
                0xC0 | 0xC1 | 0xC2 | 0xC3 | 0xC5 | 0xC6 | 0xC7 | 0xC9 | 0xCA | 0xCB | 0xCD | 0xCE | 0xCF
            ) && i + 9 <= bytes.len()
            {
                let h = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as u32;
                return ("jpg", "image/jpeg", Some(w), Some(h));
            }
            i += 2 + seg_len;
        }
        return ("jpg", "image/jpeg", None, None);
    }

    // WebP RIFF + VP8/VP8L/VP8X
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        if bytes.len() >= 30 && &bytes[12..16] == b"VP8X" {
            let w = (1 + (bytes[24] as u32 | ((bytes[25] as u32) << 8) | ((bytes[26] as u32) << 16))) as u32;
            let h = (1 + (bytes[27] as u32 | ((bytes[28] as u32) << 8) | ((bytes[29] as u32) << 16))) as u32;
            return ("webp", "image/webp", Some(w), Some(h));
        }
        return ("webp", "image/webp", None, None);
    }

    ("png", "image/png", None, None)
}

pub const DEFAULT_CLOUDFLARE_IMAGE_MODEL: &str = "@cf/black-forest-labs/flux-1-schnell";

#[derive(Debug, Clone)]
pub struct CloudflareImageConfig {
    pub account_id: String,
    pub api_token: String,
    pub model: String,
    pub worker_url: Option<String>,
    pub source: &'static str,
}

pub fn resolve_cloudflare_image_config(_db: &Database) -> Option<CloudflareImageConfig> {
    let model = std::env::var("CLOUDFLARE_IMAGE_MODEL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_CLOUDFLARE_IMAGE_MODEL.to_string());

    let worker_url = std::env::var("CLOUDFLARE_IMAGE_WORKER_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty());

    let env_aid = std::env::var("CLOUDFLARE_ACCOUNT_ID")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let env_tok = std::env::var("CLOUDFLARE_API_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if worker_url.is_some() || (env_aid.is_some() && env_tok.is_some()) {
        return Some(CloudflareImageConfig {
            account_id: env_aid.unwrap_or_default(),
            api_token: env_tok.unwrap_or_default(),
            model,
            worker_url,
            source: "env",
        });
    }

    None
}

pub fn resolve_direct_image_config(db: &Database) -> Option<(String, String)> {
    let base_url = std::env::var("IMAGE_API_BASE_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_DIRECT_IMAGE_API_URL.to_string());

    let api_key = std::env::var("IMAGE_API_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            load_provider_key(db, "image_gen")
                .ok()
                .flatten()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })?;

    Some((base_url, api_key))
}

fn extract_error_payload(raw_body: &str) -> (Option<String>, String) {
    if let Ok(v) = serde_json::from_str::<Value>(raw_body) {
        let code = v
            .get("code")
            .and_then(|c| c.as_str())
            .or_else(|| v.get("error").and_then(|e| e.get("code")).and_then(|c| c.as_str()))
            .map(|s| s.trim().to_string());
        let msg = v
            .get("error")
            .and_then(|e| e.as_str())
            .or_else(|| {
                v.get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
            })
            .or_else(|| v.get("message").and_then(|m| m.as_str()))
            .or_else(|| v.get("detail").and_then(|m| m.as_str()))
            .unwrap_or(raw_body)
            .trim();
        return (code, sanitize_image_error(msg));
    }
    (None, sanitize_image_error(raw_body))
}

fn is_valid_safe_filename(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 140
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
}

pub fn read_generated_image_file(
    runtime_dir: &Path,
    filename: &str,
) -> Result<(Vec<u8>, &'static str)> {
    let trimmed = filename.trim();
    if !is_valid_safe_filename(trimmed) {
        return Err(anyhow!("Invalid generated image filename"));
    }
    let path = generated_images_dir(runtime_dir).join(trimmed);
    if !path.is_file() {
        return Err(anyhow!("Generated image not found"));
    }
    let bytes = std::fs::read(&path)?;
    let (_, mime, _, _) = sniff_image_format_and_dims(&bytes);
    Ok((bytes, mime))
}

pub fn save_generated_image_to_target(
    runtime_dir: &Path,
    filename: &str,
    workspace_root: Option<&Path>,
    relative_path: Option<&str>,
) -> Result<String> {
    let (bytes, _) = read_generated_image_file(runtime_dir, filename)?;
    if let (Some(ws), Some(rel)) = (workspace_root, relative_path.map(str::trim).filter(|s| !s.is_empty())) {
        let dest = resolve_within_workspace(ws, rel)?;
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&dest, &bytes)?;
        return Ok(dest.to_string_lossy().to_string());
    }

    let downloads_dir = dirs_downloads_fallback(runtime_dir);
    std::fs::create_dir_all(&downloads_dir)?;
    let dest = downloads_dir.join(filename);
    std::fs::write(&dest, &bytes)?;
    Ok(dest.to_string_lossy().to_string())
}

fn dirs_downloads_fallback(runtime_dir: &Path) -> PathBuf {
    if let Ok(profile) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let trimmed = profile.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("Downloads");
        }
    }
    generated_images_dir(runtime_dir)
}

pub fn check_image_gen_health(db: &Database) -> Value {
    let cloud_ready = has_cloud_or_google_auth(db);
    let direct_ready = resolve_direct_image_config(db).is_some();
    let cf_cfg = resolve_cloudflare_image_config(db);
    let cf_ready = cf_cfg.is_some();
    let cf_hint = cf_cfg.as_ref().and_then(|c| {
        if c.account_id.len() >= 8 {
            Some(format!("{}...{}", &c.account_id[..4], &c.account_id[c.account_id.len() - 4..]))
        } else if !c.account_id.is_empty() {
            Some(c.account_id.clone())
        } else {
            None
        }
    });
    json!({
        "ok": true,
        "ready": cloud_ready || direct_ready || cf_ready,
        "cloud_ready": cloud_ready,
        "direct_configured": direct_ready,
        "cloudflare_configured": cf_ready,
        "cloudflare_source": cf_cfg.as_ref().map(|c| c.source),
        "cloudflare_account_hint": cf_hint,
        "cloudflare_model": DEFAULT_CLOUDFLARE_IMAGE_MODEL,
        "default_model": if cf_ready { DEFAULT_CLOUDFLARE_IMAGE_MODEL } else { DEFAULT_IMAGE_MODEL },
        "quota_note": "Cloudflare Workers AI free tier: ~10,000 neurons/day (FLUX.1 Schnell) · Cloud plans: Basic 3/day · Pro 20/day · Max 60/day",
    })
}

pub async fn generate_images(
    db: &Database,
    app_data_dir: &Path,
    req: ImageGenRequest,
) -> Result<ImageGenOutput> {
    let prompt = req.prompt.trim().to_string();
    if prompt.is_empty() || prompt.chars().count() > 8000 {
        return Err(anyhow!("Image prompt must be between 1 and 8000 characters."));
    }
    let n = req.n.clamp(1, 4);
    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_IMAGE_MODEL)
        .to_string();

    let started = Instant::now();
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(165))
        .build()?;

    let mut payload = json!({
        "prompt": prompt,
        "n": n,
        "response_format": "b64_json",
        "model": model,
    });
    let clean_prov_opt = req
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|s| matches!(*s, "cloudflare" | "web" | "mock"));
    if let Some(clean_prov) = clean_prov_opt {
        payload["provider"] = json!(clean_prov);
    }

    let cf_cfg = resolve_cloudflare_image_config(db);
    let direct_cfg = resolve_direct_image_config(db);
    let prefer_direct =
        std::env::var("GEMINI_BOTS_IMAGE_DIRECT_OVERRIDE").ok().as_deref() == Some("1");
    let cloud_signed_in = has_cloud_or_google_auth(db);

    let mut response_json: Option<Value> = None;
    let mut download_base_and_key: Option<(String, String)> = None;

    let prefer_local_cf = clean_prov_opt != Some("mock")
        && clean_prov_opt != Some("web")
        && cf_cfg.is_some()
        && (clean_prov_opt == Some("cloudflare")
            || model.starts_with("@cf/")
            || !cloud_signed_in
            || prefer_direct
            || cf_cfg.as_ref().is_some_and(|c| c.source == "settings" || c.source == "env" || c.source == "connector"));

    if prefer_local_cf {
        if let Some(ref cfg) = cf_cfg {
            match call_cloudflare_image_api(&client, cfg, &prompt, n as usize, Some(model.as_str())).await {
                Ok(v) => response_json = Some(v),
                Err(cf_err) => {
                    if clean_prov_opt == Some("cloudflare") && !cloud_signed_in && direct_cfg.is_none() {
                        return Err(cf_err);
                    }
                    // Fall back to Cloud Proxy or direct gemini-web API below if available
                }
            }
        }
    }

    if response_json.is_none() && cloud_signed_in && !prefer_direct {
        let mut jwt = ensure_cloud_access_token(db).await?;
        let cloud_url = format!("{}/v1/ai/images/generations", cloud_base_url());
        let mut used_direct_fallback = false;
        let payload_bytes = serde_json::to_vec(&payload)?;

        for attempt in 0..2 {
            let proof_headers = build_cloud_proof_headers(
                db,
                "POST",
                "/v1/ai/images/generations",
                &payload_bytes,
            );
            let resp = client
                .post(&cloud_url)
                .headers(proof_headers)
                .header(AUTHORIZATION, format!("Bearer {jwt}"))
                .header(CONTENT_TYPE, "application/json")
                .body(payload_bytes.clone())
                .send()
                .await
                .map_err(|e| {
                    anyhow!(
                        "Image generation connection error: {}",
                        sanitize_image_error(&e.to_string())
                    )
                })?;

            let status = resp.status();
            if status.as_u16() == 401 && attempt == 0 {
                if let Ok(refreshed) = force_refresh_cloud_access_token(db).await {
                    jwt = refreshed;
                    continue;
                }
            }
            if status.as_u16() == 503 && direct_cfg.is_some() {
                used_direct_fallback = true;
                break;
            }
            if !status.is_success() {
                let raw = resp.text().await.unwrap_or_default();
                if attempt == 0 && is_retryable_cloud_proof_error(status.as_u16(), &raw) {
                    if let Ok(refreshed) = force_refresh_cloud_access_token(db).await {
                        jwt = refreshed;
                        continue;
                    }
                }
                let (code, msg) = extract_error_payload(&raw);
                if status.as_u16() == 429 || code.as_deref() == Some("image_quota_exceeded") {
                    return Err(anyhow!("{msg}"));
                }
                return Err(anyhow!("Image generation failed ({status}): {msg}"));
            }
            response_json = Some(resp.json::<Value>().await?);
            break;
        }

        if used_direct_fallback {
            if let Some((base_url, api_key)) = direct_cfg.clone() {
                download_base_and_key = Some((base_url.clone(), api_key.clone()));
                response_json =
                    Some(call_direct_image_api(&client, &base_url, &api_key, &payload).await?);
            }
        }
    } else if response_json.is_none() {
        if let Some((base_url, api_key)) = direct_cfg {
            download_base_and_key = Some((base_url.clone(), api_key.clone()));
            response_json = Some(call_direct_image_api(&client, &base_url, &api_key, &payload).await?);
        } else if clean_prov_opt == Some("cloudflare") && cf_cfg.is_none() {
            return Err(anyhow!(
                "Sign in with Google to generate images through our backend Cloudflare Workers AI service (Basic plan includes 3 free images/day)."
            ));
        } else {
            return Err(anyhow!(
                "Sign in with Google to generate images (Basic plan includes 3 free images/day)."
            ));
        }
    }

    let val = response_json.ok_or_else(|| anyhow!("Image generation returned empty response"))?;
    let data_arr = val["data"]
        .as_array()
        .ok_or_else(|| anyhow!("Image generation response missing data array"))?;
    if data_arr.is_empty() {
        return Err(anyhow!("Image generation returned zero images"));
    }

    let out_dir = generated_images_dir(app_data_dir);
    std::fs::create_dir_all(&out_dir)?;

    let batch_id = format!("img_{}", uuid::Uuid::new_v4().simple());
    let created_at = Utc::now().to_rfc3339();
    let resp_model = val["model"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&model)
        .to_string();
    let resp_provider = val["provider"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini-web")
        .to_string();
    let quota_val = if val["quota"].is_null() {
        None
    } else {
        Some(val["quota"].clone())
    };

    let mut records = Vec::with_capacity(data_arr.len());
    for (idx, item) in data_arr.iter().enumerate() {
        let mut decoded_bytes: Option<Vec<u8>> = None;
        if let Some(raw_b64) = item["b64_json"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            let clean_b64 = raw_b64
                .split_once(";base64,")
                .map(|(_, b)| b.trim())
                .unwrap_or(raw_b64);
            if let Ok(bytes) = B64.decode(clean_b64) {
                if !bytes.is_empty() {
                    decoded_bytes = Some(bytes);
                }
            }
        }
        if decoded_bytes.is_none() {
            if let (Some(raw_url), Some((ref base_url, ref api_key))) = (
                item["url"].as_str().map(str::trim).filter(|s| !s.is_empty()),
                &download_base_and_key,
            ) {
                let target = if raw_url.starts_with('/') {
                    format!("{base_url}{raw_url}")
                } else {
                    raw_url.to_string()
                };
                if let Ok(dl) = client
                    .get(&target)
                    .header(AUTHORIZATION, format!("Bearer {api_key}"))
                    .send()
                    .await
                {
                    if dl.status().is_success() {
                        if let Ok(b) = dl.bytes().await {
                            if !b.is_empty() {
                                decoded_bytes = Some(b.to_vec());
                            }
                        }
                    }
                }
            }
        }

        let bytes = decoded_bytes
            .ok_or_else(|| anyhow!("Image generation item {} contained no image bytes", idx + 1))?;
        let (ext, mime_type, width, height) = sniff_image_format_and_dims(&bytes);
        let item_id = format!("{}_{}", batch_id, idx + 1);
        let filename = format!("{item_id}.{ext}");
        let disk_path = out_dir.join(&filename);
        std::fs::write(&disk_path, &bytes)?;

        // Always store generated images strictly inside local AppData scratch; copy to workspace only via explicit user action/command.
        let workspace_saved_path: Option<String> = None;
        let _ = (&req.workspace_root, &req.save_to);

        records.push(GeneratedImageRecord {
            id: item_id,
            filename: filename.clone(),
            mime_type: mime_type.to_string(),
            url: format!("/api/images/{filename}"),
            local_path: disk_path.to_string_lossy().to_string(),
            workspace_saved_path,
            prompt: prompt.clone(),
            revised_prompt: item["revised_prompt"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            model: resp_model.clone(),
            width,
            height,
            size_bytes: bytes.len(),
            created_at: created_at.clone(),
        });
    }

    Ok(ImageGenOutput {
        id: batch_id,
        prompt,
        model: resp_model,
        provider: resp_provider,
        duration_ms: started.elapsed().as_millis().max(1) as u64,
        images: records,
        quota: quota_val,
    })
}

async fn call_cloudflare_image_api(
    client: &reqwest::Client,
    cfg: &CloudflareImageConfig,
    prompt: &str,
    n: usize,
    requested_model: Option<&str>,
) -> Result<Value> {
    let eff_model = requested_model
        .map(str::trim)
        .filter(|s| s.starts_with("@cf/"))
        .unwrap_or(&cfg.model);
    let endpoint = cfg.worker_url.clone().unwrap_or_else(|| {
        format!(
            "https://api.cloudflare.com/client/v4/accounts/{}/ai/run/{}",
            cfg.account_id, eff_model
        )
    });
    let is_flux_schnell = eff_model.contains("flux-1-schnell");
    let body = if is_flux_schnell {
        json!({ "prompt": prompt, "steps": 6 })
    } else {
        json!({ "prompt": prompt, "width": 1024, "height": 1024 })
    };

    let mut data_items = Vec::with_capacity(n);
    for _ in 0..n {
        let mut req_builder = client
            .post(&endpoint)
            .header(CONTENT_TYPE, "application/json")
            .json(&body);
        if !cfg.api_token.is_empty() {
            req_builder = req_builder.header(AUTHORIZATION, format!("Bearer {}", cfg.api_token));
        }
        let resp = req_builder.send().await.map_err(|e| {
            anyhow!(
                "Cloudflare Workers AI unreachable: {}",
                sanitize_image_error(&e.to_string())
            )
        })?;
        let status = resp.status();
        let ct = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        if !status.is_success() {
            let raw = resp.text().await.unwrap_or_default();
            let (_, msg) = extract_error_payload(&raw);
            if status.as_u16() == 401 || status.as_u16() == 403 {
                return Err(anyhow!(
                    "Cloudflare Workers AI rejected credentials ({status}). Verify your Account ID and API Token (Workers AI permission)."
                ));
            }
            return Err(anyhow!("Cloudflare Workers AI failed ({status}): {msg}"));
        }

        if ct.starts_with("image/") || ct == "application/octet-stream" {
            let bytes = resp.bytes().await?.to_vec();
            if bytes.is_empty() {
                return Err(anyhow!("Cloudflare Workers AI returned empty binary image"));
            }
            data_items.push(json!({
                "url": null,
                "b64_json": B64.encode(&bytes),
                "revised_prompt": null
            }));
        } else {
            let v: Value = resp.json().await?;
            if v.get("success").and_then(|s| s.as_bool()) == Some(false) {
                let err_msg = v
                    .get("errors")
                    .and_then(|e| e.as_array())
                    .and_then(|a| a.first())
                    .and_then(|item| item.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("Cloudflare Workers AI error");
                return Err(anyhow!(
                    "Cloudflare Workers AI failed: {}",
                    sanitize_image_error(err_msg)
                ));
            }
            let raw_b64 = v
                .pointer("/result/image")
                .and_then(|x| x.as_str())
                .or_else(|| v.get("image").and_then(|x| x.as_str()))
                .or_else(|| v.pointer("/data/0/b64_json").and_then(|x| x.as_str()))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("Cloudflare Workers AI response did not include image bytes"))?;
            data_items.push(json!({
                "url": null,
                "b64_json": raw_b64,
                "revised_prompt": null
            }));
        }
    }

    Ok(json!({
        "created": Utc::now().timestamp(),
        "model": eff_model,
        "provider": "cloudflare-flux",
        "data": data_items
    }))
}

async fn call_direct_image_api(
    client: &reqwest::Client,
    base_url: &str,
    api_key: &str,
    payload: &Value,
) -> Result<Value> {
    let url = format!("{base_url}/v1/images/generations");
    let resp = client
        .post(&url)
        .header(AUTHORIZATION, format!("Bearer {api_key}"))
        .header(CONTENT_TYPE, "application/json")
        .json(payload)
        .send()
        .await
        .map_err(|e| {
            anyhow!(
                "Image engine unreachable: {}",
                sanitize_image_error(&e.to_string())
            )
        })?;

    let status = resp.status();
    if !status.is_success() {
        let raw = resp.text().await.unwrap_or_default();
        let (_, msg) = extract_error_payload(&raw);
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(anyhow!(
                "Image service rejected the API key (401). Check IMAGE_API_KEY configuration."
            ));
        }
        return Err(anyhow!("Image generation failed ({status}): {msg}"));
    }

    Ok(resp.json::<Value>().await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Json, Router};
    use tempfile::tempdir;

    #[tokio::test]
    async fn direct_image_gen_decodes_saves_and_guards_traversal() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let runtime_dir = dir.path().join("runtime");
        let ws_dir = dir.path().join("workspace");
        std::fs::create_dir_all(&runtime_dir).unwrap();
        std::fs::create_dir_all(&ws_dir).unwrap();

        // Valid 1x1 transparent PNG bytes
        let png_bytes: Vec<u8> = B64
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
            .unwrap();
        let (_, mime, w, h) = sniff_image_format_and_dims(&png_bytes);
        assert_eq!(mime, "image/png");
        assert_eq!(w, Some(1));
        assert_eq!(h, Some(1));

        let png_b64 = B64.encode(&png_bytes);
        let app = Router::new().route(
            "/v1/images/generations",
            post(move |Json(body): Json<Value>| {
                let b64 = png_b64.clone();
                async move {
                    assert_eq!(body["response_format"], "b64_json");
                    Json(json!({
                        "created": 1,
                        "model": "gemini-web-image",
                        "provider": "mock",
                        "data": [{
                            "url": null,
                            "b64_json": b64,
                            "revised_prompt": null
                        }]
                    }))
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::new();
        let val = call_direct_image_api(
            &client,
            &format!("http://{addr}"),
            "gk_test_mock_key",
            &json!({
                "prompt": "Minimal ceramic cup",
                "n": 1,
                "response_format": "b64_json",
                "model": "gemini-web-image",
                "provider": "mock"
            }),
        )
        .await
        .unwrap();
        assert_eq!(val["provider"], "mock");

        let scrubbed = sanitize_image_error(
            "Error from https://img-gen-api-5r9w.onrender.com using gk_ZNgtY_secret12345",
        );
        assert!(!scrubbed.contains("img-gen-api-5r9w.onrender.com"));
        assert!(!scrubbed.contains("gk_ZNgtY"));

        assert!(generated_images_dir(&runtime_dir).ends_with(Path::new("scratch").join("images")));
        assert!(read_generated_image_file(&runtime_dir, "../etc/passwd").is_err());
        assert!(read_generated_image_file(&runtime_dir, "missing.png").is_err());
        let _ = (db, ws_dir);
    }

    #[tokio::test]
    async fn cloudflare_image_api_handles_json_binary_and_settings_config() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        let png_bytes: Vec<u8> = B64
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
            .unwrap();
        let png_b64 = B64.encode(&png_bytes);
        let png_b64_clone = png_b64.clone();
        let png_bytes_clone = png_bytes.clone();

        let app = Router::new()
            .route(
                "/cf-json",
                post(move |Json(body): Json<Value>| {
                    let b64 = png_b64_clone.clone();
                    async move {
                        assert_eq!(body["steps"], 6);
                        Json(json!({
                            "success": true,
                            "result": { "image": b64 }
                        }))
                    }
                }),
            )
            .route(
                "/cf-bin",
                post(move || {
                    let b = png_bytes_clone.clone();
                    async move { ([(CONTENT_TYPE, "image/png")], b) }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let client = reqwest::Client::new();
        let cfg_json = CloudflareImageConfig {
            account_id: "acc_test_1234567890".into(),
            api_token: "cf_tok".into(),
            model: DEFAULT_CLOUDFLARE_IMAGE_MODEL.into(),
            worker_url: Some(format!("http://{addr}/cf-json")),
            source: "settings",
        };
        let out_json = call_cloudflare_image_api(&client, &cfg_json, "Studio mug", 1, None)
            .await
            .unwrap();
        assert_eq!(out_json["provider"], "cloudflare-flux");
        assert_eq!(out_json["data"][0]["b64_json"], png_b64);

        let cfg_bin = CloudflareImageConfig {
            worker_url: Some(format!("http://{addr}/cf-bin")),
            ..cfg_json.clone()
        };
        let out_bin = call_cloudflare_image_api(&client, &cfg_bin, "Binary test", 1, None)
            .await
            .unwrap();
        assert_eq!(out_bin["data"][0]["b64_json"], png_b64);

        let scrubbed_cf = sanitize_image_error(
            "Error from https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/ai/run",
        );
        assert!(!scrubbed_cf.contains("0123456789abcdef"));
        let _ = db;
    }
}
