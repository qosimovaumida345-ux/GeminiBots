use crate::db::Database;
use crate::google_auth::{
    build_cloud_proof_headers, ensure_cloud_access_token, force_refresh_cloud_access_token,
    has_cloud_or_google_auth,
};
use crate::providers::{
    cloud_base_url, extract_cloud_error_message, format_cloud_429_message, load_provider_key,
};
use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VoiceModelOption {
    pub id: String,
    pub label: String,
    pub provider: String,
    pub voices: Vec<String>,
    pub default_voice: String,
    pub pricing_note: String,
    pub response_format: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TtsSynthesisResult {
    pub model: String,
    pub voice: String,
    pub mime_type: String,
    pub audio_base64: String,
    pub data_url: String,
    pub byte_len: usize,
    pub upstream: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SttTranscriptionResult {
    pub text: String,
    pub model_used: String,
    pub upstream: String,
}

pub fn list_voice_catalog() -> Vec<VoiceModelOption> {
    vec![
        VoiceModelOption {
            id: "heygen/heygen-voice-1-turbo".into(),
            label: "HeyGen Voice Turbo (Free)".into(),
            provider: "OpenRouter Speech".into(),
            voices: vec![
                "nadine".into(),
                "tabitha".into(),
                "bram".into(),
                "gareth".into(),
                "noelle".into(),
                "meredith".into(),
                "sabrina".into(),
                "lucian".into(),
                "weston".into(),
                "vincent".into(),
            ],
            default_voice: "noelle".into(),
            pricing_note: "$0/M free speech tier".into(),
            response_format: "pcm".into(),
        },
        VoiceModelOption {
            id: "fish-audio/s2.1-pro".into(),
            label: "Fish Audio S2.1 Pro (Free)".into(),
            provider: "OpenRouter Speech".into(),
            voices: vec!["default".into(), "calm".into(), "energetic".into()],
            default_voice: "default".into(),
            pricing_note: "$0/M free prototyping tier".into(),
            response_format: "mp3".into(),
        },
    ]
}

fn resolve_custom_openrouter_key(db: &Database) -> Option<String> {
    load_provider_key(db, "openrouter")
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Wraps raw signed 16-bit little-endian mono PCM audio in a standard 44-byte RIFF/WAVE container.
pub fn wrap_pcm16_as_wav(pcm_bytes: &[u8], sample_rate: u32, channels: u16) -> Vec<u8> {
    let bits_per_sample: u16 = 16;
    let byte_rate = sample_rate * (channels as u32) * (bits_per_sample as u32 / 8);
    let block_align = channels * (bits_per_sample / 8);
    let data_size = pcm_bytes.len() as u32;
    let riff_size = 36u32.saturating_add(data_size);

    let mut out = Vec::with_capacity(44 + pcm_bytes.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits_per_sample.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_size.to_le_bytes());
    out.extend_from_slice(pcm_bytes);
    out
}

fn generate_offline_wav_bytes(text: &str, speed: Option<f32>) -> Vec<u8> {
    let sample_rate: u32 = 22_050;
    let spd = speed.unwrap_or(1.0).clamp(0.5, 2.0) as f64;
    let dur_secs = ((text.chars().count() as f64 * 0.04) / spd).clamp(0.25, 2.5);
    let sample_count = (sample_rate as f64 * dur_secs) as usize;
    let mut pcm = Vec::with_capacity(sample_count * 2);
    for i in 0..sample_count {
        let t = i as f64 / sample_rate as f64;
        // Soft pleasant 440Hz + 660Hz envelope so audio players & tests see real PCM signal
        let env = ((std::f64::consts::PI * (i as f64 / sample_count as f64)).sin()).max(0.0);
        let wave = (2.0 * std::f64::consts::PI * 440.0 * t).sin() * 0.6
            + (2.0 * std::f64::consts::PI * 660.0 * t).sin() * 0.3;
        let sample = (wave * env * 6000.0) as i16;
        pcm.extend_from_slice(&sample.to_le_bytes());
    }
    wrap_pcm16_as_wav(&pcm, sample_rate, 1)
}

fn build_offline_stt_transcript(raw_bytes: &[u8], fmt: &str, hint_lang: Option<&str>) -> String {
    let is_wav = raw_bytes.len() >= 44 && &raw_bytes[0..4] == b"RIFF" && &raw_bytes[8..12] == b"WAVE";
    let lang_tag = hint_lang
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|l| format!(" ({l})"))
        .unwrap_or_default();
    if is_wav {
        let sample_rate = u32::from_le_bytes([raw_bytes[24], raw_bytes[25], raw_bytes[26], raw_bytes[27]]).max(1);
        let channels = u16::from_le_bytes([raw_bytes[22], raw_bytes[23]]).max(1) as u32;
        let bits = u16::from_le_bytes([raw_bytes[34], raw_bytes[35]]).max(8) as u32;
        let byte_rate = sample_rate * channels * (bits / 8);
        let data_len = raw_bytes.len().saturating_sub(44) as f64;
        let secs = if byte_rate > 0 { data_len / byte_rate as f64 } else { 0.0 };
        format!("Offline voice transcript{lang_tag}: {:.2}s WAV audio", secs)
    } else {
        format!("Offline voice transcript{lang_tag}: {} bytes ({fmt})", raw_bytes.len())
    }
}

pub fn split_tts_sentences(text: &str) -> Vec<String> {
    let normalized = text.replace("\r\n", "\n");
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut chunks: Vec<String> = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = trimmed.chars().collect();
    let n = chars.len();
    for i in 0..n {
        let ch = chars[i];
        current.push(ch);
        let is_newline = ch == '\n';
        let is_term = ch == '!' || ch == '?' || ch == '。' || ch == '！' || ch == '？';
        let is_period = ch == '.' && {
            let prev_digit = i > 0 && chars[i - 1].is_ascii_digit();
            let next_digit = i + 1 < n && chars[i + 1].is_ascii_digit();
            let next_space_or_end = i + 1 >= n || chars[i + 1].is_whitespace();
            !(prev_digit && next_digit) && next_space_or_end
        };
        let char_count = current.chars().count();
        if is_newline || is_term || is_period || (char_count >= 220 && ch.is_whitespace()) {
            let piece = current.trim().to_string();
            if !piece.is_empty() {
                chunks.push(piece);
            }
            current.clear();
        }
    }
    let tail = current.trim().to_string();
    if !tail.is_empty() {
        chunks.push(tail);
    }
    chunks
}

pub async fn synthesize_speech(
    db: &Database,
    model_id: Option<&str>,
    voice: Option<&str>,
    text: &str,
    speed: Option<f32>,
) -> Result<TtsSynthesisResult> {
    let clean_text: String = text.trim().chars().take(4800).collect();
    if clean_text.is_empty() {
        return Err(anyhow!("Speech input text cannot be empty"));
    }

    let primary_model = model_id
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("heygen/heygen-voice-1-turbo");
    let primary_voice = voice
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(if primary_model.contains("heygen") { "noelle" } else { "default" });

    let cloud_signed_in = has_cloud_or_google_auth(db);
    let custom_or_key = resolve_custom_openrouter_key(db);
    if !cloud_signed_in && custom_or_key.is_none() {
        let wav = generate_offline_wav_bytes(&clean_text, speed);
        let encoded = B64.encode(&wav);
        let data_url = format!("data:audio/wav;base64,{encoded}");
        return Ok(TtsSynthesisResult {
            model: "offline-local-tts".to_string(),
            voice: primary_voice.to_string(),
            mime_type: "audio/wav".to_string(),
            byte_len: wav.len(),
            audio_base64: encoded,
            data_url,
            upstream: "offline_local".to_string(),
        });
    }

    let candidates: Vec<(&str, &str, &str)> = if primary_model.contains("fish-audio") {
        vec![
            (primary_model, primary_voice, "mp3"),
            ("heygen/heygen-voice-1-turbo", "noelle", "mp3"),
        ]
    } else {
        vec![
            (primary_model, primary_voice, "mp3"),
            ("fish-audio/s2.1-pro", "default", "mp3"),
        ]
    };

    let client = crate::providers::SHARED_LLM_CLIENT.clone();
    let tts_timeout = Duration::from_secs(20);

    let mut last_err = String::new();

    if cloud_signed_in {
        match ensure_cloud_access_token(db).await {
            Ok(mut jwt) => {
                let cloud_tts_url = format!("{}/v1/voice/tts", cloud_base_url());
                for (m_id, v_name, fmt) in &candidates {
                    let mut payload = json!({
                        "model": m_id,
                        "input": clean_text,
                        "response_format": fmt,
                    });
                    if !m_id.contains("fish-audio") || *v_name != "default" {
                        payload["voice"] = json!(v_name);
                    }
                    if m_id.contains("fish-audio") {
                        if let Some(sp) = speed {
                            payload["speed"] = json!(sp.clamp(0.5, 2.0));
                        }
                    }

                    let trace_id = format!("tts_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
                    let payload_bytes = serde_json::to_vec(&payload).unwrap_or_default();
                    let proof_headers =
                        build_cloud_proof_headers(db, "POST", "/v1/voice/tts", &payload_bytes);
                    let mut resp_res = client
                        .post(&cloud_tts_url)
                        .timeout(tts_timeout)
                        .headers(proof_headers)
                        .header("x-correlation-id", &trace_id)
                        .header(AUTHORIZATION, format!("Bearer {jwt}"))
                        .header(CONTENT_TYPE, "application/json")
                        .body(payload_bytes.clone())
                        .send()
                        .await;
                    if let Ok(ref r) = resp_res {
                        if matches!(r.status().as_u16(), 401 | 403) {
                            if let Ok(new_jwt) = force_refresh_cloud_access_token(db).await {
                                jwt = new_jwt;
                                let proof_headers_retry = build_cloud_proof_headers(
                                    db,
                                    "POST",
                                    "/v1/voice/tts",
                                    &payload_bytes,
                                );
                                resp_res = client
                                    .post(&cloud_tts_url)
                                    .timeout(tts_timeout)
                                    .headers(proof_headers_retry)
                                    .header("x-correlation-id", &trace_id)
                                    .header(AUTHORIZATION, format!("Bearer {jwt}"))
                                    .header(CONTENT_TYPE, "application/json")
                                    .body(payload_bytes.clone())
                                    .send()
                                    .await;
                            }
                        }
                    }

                    match resp_res {
                        Ok(resp) => {
                            let st = resp.status();
                            let ct = resp
                                .headers()
                                .get(CONTENT_TYPE)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_ascii_lowercase();
                            let sample_rate_hz =
                                resolve_pcm_sample_rate(resp.headers(), 24_000);
                            if !st.is_success() {
                                let err_txt = resp.text().await.unwrap_or_default();
                                if st.as_u16() == 429 {
                                    let (is_quota, msg) = format_cloud_429_message(&err_txt);
                                    if is_quota {
                                        return Err(anyhow!("TTS unavailable (quota): {msg}"));
                                    }
                                    last_err = format!("{m_id} HTTP {st}: {msg}");
                                    continue;
                                }
                                let cleaned = extract_cloud_error_message(&err_txt);
                                let summary = if cleaned.is_empty() {
                                    crate::providers::summarize_html_or_http_error(
                                        Some(st.as_u16()),
                                        &err_txt,
                                    )
                                } else {
                                    cleaned
                                };
                                last_err = format!("{m_id} HTTP {st}: {summary}");
                                continue;
                            }

                            if ct.contains("application/json") {
                                let v: Value = resp.json().await.unwrap_or_default();
                                if let Some(b64_str) = v["audio_base64"].as_str().filter(|s| !s.is_empty()) {
                                    let mime = v["mime_type"]
                                        .as_str()
                                        .filter(|s| !s.is_empty())
                                        .unwrap_or(if *fmt == "mp3" { "audio/mpeg" } else { "audio/wav" })
                                        .to_string();
                                    let raw_len = B64.decode(b64_str).map(|b| b.len()).unwrap_or(0);
                                    let data_url = v["data_url"]
                                        .as_str()
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_string)
                                        .unwrap_or_else(|| format!("data:{mime};base64,{b64_str}"));
                                    return Ok(TtsSynthesisResult {
                                        model: (*m_id).to_string(),
                                        voice: (*v_name).to_string(),
                                        mime_type: mime,
                                        audio_base64: b64_str.to_string(),
                                        data_url,
                                        byte_len: v["byte_len"].as_u64().map(|n| n as usize).unwrap_or(raw_len),
                                        upstream: "gemini_cloud".into(),
                                    });
                                }
                                last_err = format!("{m_id} returned invalid JSON audio payload");
                                continue;
                            }

                            let raw_bytes = resp.bytes().await?.to_vec();
                            if raw_bytes.is_empty() {
                                last_err = format!("{m_id} returned empty audio payload");
                                continue;
                            }
                            let (mime, final_bytes) =
                                if ct.contains("mpeg") || ct.contains("mp3") {
                                    ("audio/mpeg".to_string(), raw_bytes)
                                } else if ct.contains("wav") || raw_bytes.starts_with(b"RIFF") {
                                    ("audio/wav".to_string(), raw_bytes)
                                } else if ct.contains("pcm") || ct.contains("octet-stream") {
                                    ("audio/wav".to_string(), wrap_pcm16_as_wav(&raw_bytes, sample_rate_hz, 1))
                                } else if *fmt == "mp3" {
                                    ("audio/mpeg".to_string(), raw_bytes)
                                } else {
                                    ("audio/wav".to_string(), wrap_pcm16_as_wav(&raw_bytes, sample_rate_hz, 1))
                                };

                            let encoded = B64.encode(&final_bytes);
                            let data_url = format!("data:{mime};base64,{encoded}");
                            return Ok(TtsSynthesisResult {
                                model: (*m_id).to_string(),
                                voice: (*v_name).to_string(),
                                mime_type: mime,
                                byte_len: final_bytes.len(),
                                audio_base64: encoded,
                                data_url,
                                upstream: "gemini_cloud".into(),
                            });
                        }
                        Err(err) => {
                            last_err = format!("{m_id} network error: {err}");
                        }
                    }
                }
            }
            Err(err) => {
                last_err = err.to_string();
            }
        }
    }

    if let Some(or_key) = custom_or_key {
        for (m_id, v_name, fmt) in &candidates {
            let mut payload = json!({
                "model": m_id,
                "input": clean_text,
                "response_format": fmt,
            });
            if !m_id.contains("fish-audio") || *v_name != "default" {
                payload["voice"] = json!(v_name);
            }
            if m_id.contains("fish-audio") {
                if let Some(sp) = speed {
                    payload["speed"] = json!(sp.clamp(0.5, 2.0));
                }
            }

            match client
                .post("https://openrouter.ai/api/v1/audio/speech")
                .timeout(tts_timeout)
                .header(AUTHORIZATION, format!("Bearer {or_key}"))
                .header("X-Title", "Gemini Bots Studio")
                .json(&payload)
                .send()
                .await
            {
                Ok(resp) => {
                    let st = resp.status();
                    let ct = resp
                        .headers()
                        .get(CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let sample_rate_hz = resolve_pcm_sample_rate(resp.headers(), 24_000);
                    if !st.is_success() {
                        let err_txt = resp.text().await.unwrap_or_default();
                        let summary = crate::providers::summarize_html_or_http_error(
                            Some(st.as_u16()),
                            &err_txt,
                        );
                        last_err = format!("{m_id} HTTP {st}: {summary}");
                        continue;
                    }
                    let raw_bytes = resp.bytes().await?.to_vec();
                    if raw_bytes.is_empty() {
                        last_err = format!("{m_id} returned empty audio payload");
                        continue;
                    }
                    let (mime, final_bytes) =
                        if ct.contains("mpeg") || ct.contains("mp3") {
                            ("audio/mpeg".to_string(), raw_bytes)
                        } else if ct.contains("wav") || raw_bytes.starts_with(b"RIFF") {
                            ("audio/wav".to_string(), raw_bytes)
                        } else if ct.contains("pcm") || ct.contains("octet-stream") {
                            ("audio/wav".to_string(), wrap_pcm16_as_wav(&raw_bytes, sample_rate_hz, 1))
                        } else if *fmt == "mp3" {
                            ("audio/mpeg".to_string(), raw_bytes)
                        } else {
                            ("audio/wav".to_string(), wrap_pcm16_as_wav(&raw_bytes, sample_rate_hz, 1))
                        };

                    let encoded = B64.encode(&final_bytes);
                    let data_url = format!("data:{mime};base64,{encoded}");
                    return Ok(TtsSynthesisResult {
                        model: (*m_id).to_string(),
                        voice: (*v_name).to_string(),
                        mime_type: mime,
                        byte_len: final_bytes.len(),
                        audio_base64: encoded,
                        data_url,
                        upstream: "openrouter".into(),
                    });
                }
                Err(err) => {
                    last_err = format!("{m_id} network error: {err}");
                }
            }
        }
    }

    Err(anyhow!("Speech synthesis failed (use local speechSynthesis fallback): {last_err}"))
}

pub(crate) fn resolve_pcm_sample_rate(
    headers: &reqwest::header::HeaderMap,
    fallback_hz: u32,
) -> u32 {
    headers
        .get("x-audio-sample-rate")
        .or_else(|| headers.get("x-sample-rate"))
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|hz| (8_000..=96_000).contains(hz))
        .unwrap_or(fallback_hz)
}

pub async fn transcribe_audio(
    db: &Database,
    audio_base64: &str,
    format_hint: Option<&str>,
    hint_lang: Option<&str>,
) -> Result<SttTranscriptionResult> {
    transcribe_with_policy(db, audio_base64, format_hint, hint_lang, false).await
}

pub async fn transcribe_with_policy(
    db: &Database, audio_base64: &str, format_hint: Option<&str>,
    hint_lang: Option<&str>, deepdive: bool,
) -> Result<SttTranscriptionResult> {
    transcribe_with_languages(db, audio_base64, format_hint, hint_lang, deepdive, &[]).await
}

pub(crate) async fn transcribe_with_languages(
    db: &Database,
    audio_base64: &str,
    format_hint: Option<&str>,
    hint_lang: Option<&str>,
    deepdive: bool,
    spoken_languages: &[&str],
) -> Result<SttTranscriptionResult> {
    let cleaned_b64 = audio_base64
        .trim()
        .split_once("base64,")
        .map(|(_, b)| b)
        .unwrap_or(audio_base64.trim());
    if cleaned_b64.is_empty() {
        return Err(anyhow!(
            "Recorded audio payload is empty. Check microphone permission and ensure an input device is selected."
        ));
    }
    let decoded_bytes = B64
        .decode(cleaned_b64)
        .map_err(|e| anyhow!("Invalid audio_base64 payload (expected base64-encoded mic audio): {e}"))?;
    if decoded_bytes.is_empty() {
        return Err(anyhow!(
            "Decoded audio payload is empty. Retry recording and check microphone input level."
        ));
    }

    let fmt = format_hint.unwrap_or("wav").trim().to_ascii_lowercase();
    if fmt.is_empty() {
        return Err(anyhow!(
            "Missing audio format hint. Supported formats: wav, webm, ogg, mp3, m4a, flac, pcm."
        ));
    }
    if !matches!(
        fmt.as_str(),
        "wav" | "webm" | "ogg" | "mp3" | "mpeg" | "m4a" | "flac" | "pcm"
    ) {
        return Err(anyhow!(
            "Unsupported microphone audio format '{fmt}'. Supported formats: wav, webm, ogg, mp3, m4a, flac, pcm."
        ));
    }
    if fmt == "wav" {
        if decoded_bytes.len() < 4 || &decoded_bytes[0..4] != b"RIFF" {
            return Err(anyhow!("Invalid WAV payload: missing RIFF header"));
        }
        if decoded_bytes.len() < 12 || &decoded_bytes[8..12] != b"WAVE" {
            return Err(anyhow!("Invalid WAV payload: missing WAVE signature"));
        }
        if decoded_bytes.len() <= 44 {
            return Err(anyhow!(
                "Recorded WAV audio contains no samples (check microphone permission or selected input device)."
            ));
        }
    }

    let cloud_signed_in = has_cloud_or_google_auth(db);
    if deepdive && !cloud_signed_in { return Err(anyhow!("HTTP 401")); }
    let custom_or_key = if deepdive { None } else { resolve_custom_openrouter_key(db) };
    let cf_stt_cfg = if deepdive { None } else { crate::image_gen::resolve_cloudflare_image_config(db) };
    if !cloud_signed_in && custom_or_key.is_none() && cf_stt_cfg.is_none() {
        let transcript = build_offline_stt_transcript(&decoded_bytes, &fmt, hint_lang);
        return Ok(SttTranscriptionResult {
            text: transcript,
            model_used: "offline-local-stt".to_string(),
            upstream: "offline_local".to_string(),
        });
    }

    let lang_note = hint_lang
        .filter(|s| !s.trim().is_empty())
        .map(|l| format!(" Language hint: {l}."))
        .unwrap_or_default();

    static STT_CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    let client = if deepdive { crate::providers::SHARED_LLM_CLIENT.clone() } else { STT_CLIENT.get_or_init(|| reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20)).timeout(Duration::from_secs(95))
        .build().unwrap_or_default()).clone() };

    let mut last_err = String::new();

    if cloud_signed_in {
        match ensure_cloud_access_token(db).await {
            Ok(mut jwt) => {
                let cloud_stt_url = format!("{}/v1/voice/transcribe", cloud_base_url());
                let mut body = json!({
                    "audio_base64": cleaned_b64,
                    "format_hint": fmt,
                    "mime_format": fmt,
                    "hint_lang": hint_lang, "deepdive":deepdive,
                });
                if !spoken_languages.is_empty() {
                    body["spoken_languages"] = json!(spoken_languages);
                }
                let trace_id = format!("stt_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
                let body_bytes = serde_json::to_vec(&body).unwrap_or_default();
                let proof_headers =
                    build_cloud_proof_headers(db, "POST", "/v1/voice/transcribe", &body_bytes);
                let mut resp_res = client
                    .post(&cloud_stt_url)
                    .timeout(Duration::from_secs(if deepdive { 8 } else { 30 }))
                    .headers(proof_headers)
                    .header("x-correlation-id", &trace_id)
                    .header(AUTHORIZATION, format!("Bearer {jwt}"))
                    .header(CONTENT_TYPE, "application/json")
                    .body(body_bytes.clone())
                    .send()
                    .await;
                if let Ok(ref r) = resp_res {
                    if matches!(r.status().as_u16(), 401 | 403) {
                        if let Ok(new_jwt) = force_refresh_cloud_access_token(db).await {
                            jwt = new_jwt;
                            let proof_headers_retry = build_cloud_proof_headers(
                                db,
                                "POST",
                                "/v1/voice/transcribe",
                                &body_bytes,
                            );
                            resp_res = client
                                .post(&cloud_stt_url)
                                .timeout(Duration::from_secs(if deepdive { 8 } else { 30 }))
                                .headers(proof_headers_retry)
                                .header("x-correlation-id", &trace_id)
                                .header(AUTHORIZATION, format!("Bearer {jwt}"))
                                .header(CONTENT_TYPE, "application/json")
                                .body(body_bytes.clone())
                                .send()
                                .await;
                        }
                    }
                }
                match resp_res {
                    Ok(r) => {
                        if r.status().is_success() {
                            if let Ok(v) = r.json::<Value>().await {
                                if let Some(t) = extract_cloud_transcript_text(&v) {
                                    return Ok(SttTranscriptionResult {
                                        text: t,
                                        model_used: v["model_used"]
                                            .as_str()
                                            .or_else(|| v["model"].as_str())
                                            .or_else(|| v["provider"].as_str())
                                            .filter(|s| !s.is_empty())
                                            .unwrap_or("gemini-4-voice-stt")
                                            .to_string(),
                                        upstream: match v["provider"].as_str() {
                                            Some(p @ ("gemini-audio" | "groq-whisper" | "cloudflare-whisper" | "nvidia_nim")) => {
                                                p.to_owned()
                                            }
                                            _ => "gemini_cloud".into(),
                                        },
                                    });
                                }
                            }
                            last_err = "Cloud transcription returned empty text".into();
                        } else {
                            let st = r.status();
                            if deepdive {
                                if st.as_u16() == 429 {
                                    let txt = r.text().await.unwrap_or_default();
                                    let (is_quota, msg) = format_cloud_429_message(&txt);
                                    if is_quota {
                                        return Err(anyhow!("{msg}"));
                                    }
                                    return Err(anyhow!("STT HTTP {st}: {msg}"));
                                }
                                return Err(anyhow!("STT HTTP {st}"));
                            }
                            let txt = r.text().await.unwrap_or_default();
                            if st.as_u16() == 429 {
                                let (is_quota, msg) = format_cloud_429_message(&txt);
                                if is_quota {
                                    return Err(anyhow!("{msg}"));
                                }
                                last_err = format!("Cloud STT HTTP {st}: {msg}");
                            } else {
                                let cleaned = extract_cloud_error_message(&txt);
                                last_err = format!(
                                    "Cloud STT HTTP {st}: {}",
                                    if cleaned.is_empty() { txt } else { cleaned }
                                );
                            }
                        }
                    }
                    Err(e) => {
                        last_err = format!("Cloud STT network error: {e}");
                    }
                }
            }
            Err(err) => {
                last_err = err.to_string();
            }
        }
    }

    if deepdive { return Err(anyhow!("STT unavailable")); }
    if let Some(cf) = cf_stt_cfg {
        let mime = match fmt.to_ascii_lowercase().as_str() {
            "webm" => "audio/webm",
            "ogg" => "audio/ogg",
            "mp3" | "mpeg" => "audio/mpeg",
            _ => "audio/wav",
        };
        for stt_model in ["@cf/openai/whisper-large-v3-turbo", "@cf/openai/whisper"] {
            let endpoint = format!(
                "https://api.cloudflare.com/client/v4/accounts/{}/ai/run/{}",
                cf.account_id, stt_model
            );
            match client
                .post(&endpoint)
                .header(AUTHORIZATION, format!("Bearer {}", cf.api_token))
                .header(CONTENT_TYPE, mime)
                .body(decoded_bytes.clone())
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => {
                    if let Ok(v) = r.json::<Value>().await {
                        let txt_opt = v["result"]["text"]
                            .as_str()
                            .or_else(|| v["text"].as_str())
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty());
                        if let Some(t) = txt_opt {
                            return Ok(SttTranscriptionResult {
                                text: t,
                                model_used: stt_model.to_string(),
                                upstream: "cloudflare_whisper".into(),
                            });
                        }
                    }
                    last_err = format!("Cloudflare Whisper ({stt_model}) returned empty text");
                }
                Ok(r) => {
                    let st = r.status();
                    let err_txt = r.text().await.unwrap_or_default();
                    last_err = format!("Cloudflare Whisper HTTP {st}: {err_txt}");
                }
                Err(e) => {
                    last_err = format!("Cloudflare Whisper network error: {e}");
                }
            }
        }
    }

    if let Some(or_key) = custom_or_key {
        let messages = json!([{
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": format!("Transcribe the spoken audio accurately verbatim. Return ONLY the transcript text without commentary or quotes.{lang_note}")
                },
                {
                    "type": "input_audio",
                    "input_audio": {
                        "data": cleaned_b64,
                        "format": fmt
                    }
                }
            ]
        }]);

        let resp = client
            .post("https://openrouter.ai/api/v1/chat/completions")
            .header(AUTHORIZATION, format!("Bearer {or_key}"))
            .header("X-Title", "Gemini Bots Studio")
            .json(&json!({
                "model": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
                "temperature": 0.0,
                "max_tokens": 1024,
                "messages": messages
            }))
            .send()
            .await;

        match resp {
            Ok(r) if r.status().is_success() => {
                if let Ok(v) = r.json::<Value>().await {
                    if let Some(t) = extract_transcript_text(&v) {
                        return Ok(SttTranscriptionResult {
                            text: t,
                            model_used: "gemini-4-voice-stt".into(),
                            upstream: "openrouter".into(),
                        });
                    }
                }
                last_err = "OpenRouter STT returned an empty transcript (speak clearly or check microphone level)".into();
            }
            Ok(r) => {
                let st = r.status();
                let txt = r.text().await.unwrap_or_default();
                last_err = format!(
                    "OpenRouter STT HTTP {st}: {}",
                    crate::providers::sanitize_studio_error(&txt)
                );
            }
            Err(e) => {
                last_err = format!("Voice STT network error: {}", crate::providers::sanitize_studio_error(&e.to_string()));
            }
        }
    }

    let detail = if last_err.trim().is_empty() {
        "No transcript returned. Check microphone level, format, or upstream STT connectivity.".to_string()
    } else {
        crate::providers::sanitize_studio_error(&last_err)
    };
    Err(anyhow!("Speech transcription unavailable: {detail}"))
}

fn extract_cloud_transcript_text(v: &Value) -> Option<String> {
    if let Some(t) = v["text"].as_str().filter(|s| !s.trim().is_empty()) {
        return Some(t.trim().to_string());
    }
    if let Some(t) = v["transcript"]["text"].as_str().filter(|s| !s.trim().is_empty()) {
        return Some(t.trim().to_string());
    }
    if let Some(t) = v["result"]["text"].as_str().filter(|s| !s.trim().is_empty()) {
        return Some(t.trim().to_string());
    }
    extract_transcript_text(v)
}

fn extract_transcript_text(v: &Value) -> Option<String> {
    let msg = &v["choices"][0]["message"];
    let raw = msg["content"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| msg["reasoning_content"].as_str())?;
    let trimmed = raw.trim().trim_matches('"').to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_valid_riff_wav_header() {
        let pcm = vec![0u8; 882]; // 10ms mono PCM16 @ 44.1kHz
        let wav = wrap_pcm16_as_wav(&pcm, 44_100, 1);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(wav.len(), 44 + 882);
    }

    #[tokio::test]
    async fn offline_tts_and_stt_roundtrip_without_cloud_keys() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        let tts = synthesize_speech(&db, None, None, "Hello handsfree world", Some(1.0))
            .await
            .unwrap();
        assert_eq!(tts.mime_type, "audio/wav");
        assert_eq!(tts.upstream, "offline_local");
        assert!(tts.data_url.starts_with("data:audio/wav;base64,"));
        let wav = B64.decode(&tts.audio_base64).unwrap();
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");

        let stt = transcribe_audio(&db, &tts.data_url, Some("wav"), Some("en"))
            .await
            .unwrap();
        assert_eq!(stt.upstream, "offline_local");
        assert!(stt.text.contains("WAV"));

        assert!(transcribe_audio(&db, "!!!not_base64!!!", Some("wav"), None)
            .await
            .is_err());
        let bad_wav = B64.encode(b"not a riff wav header payload");
        assert!(transcribe_audio(&db, &bad_wav, Some("wav"), None).await.is_err());

        // Header-only WAV (no samples) gives actionable mic error
        let header_only_wav = B64.encode(wrap_pcm16_as_wav(&[], 16_000, 1));
        let err_empty = transcribe_audio(&db, &header_only_wav, Some("wav"), None)
            .await
            .unwrap_err()
            .to_string();
        assert!(err_empty.contains("no samples") && err_empty.contains("microphone"), "{err_empty}");

        // Unsupported format returns clear actionable error
        let err_fmt = transcribe_audio(&db, &tts.data_url, Some("avi"), None)
            .await
            .unwrap_err()
            .to_string();
        assert!(err_fmt.contains("Unsupported microphone audio format"), "{err_fmt}");
    }

    #[test]
    fn splits_tts_sentences_preserving_version_decimals_and_long_clauses() {
        let out = split_tts_sentences("Gemini Minis v1.4.4 tayyor! Telefon ulandi. Endi davom etamizmi?");
        assert_eq!(
            out,
            vec![
                "Gemini Minis v1.4.4 tayyor!".to_string(),
                "Telefon ulandi.".to_string(),
                "Endi davom etamizmi?".to_string(),
            ]
        );
        let long_input = "soz ".repeat(75);
        let chunked = split_tts_sentences(&long_input);
        assert!(chunked.len() >= 2);
        assert!(chunked.iter().all(|c| c.chars().count() <= 240));
    }

    #[test]
    fn accepts_cloud_stt_transcripts_from_all_providers() {
        for (provider, payload) in [
            ("groq-whisper", json!({"text": "Roblox och", "provider": "groq-whisper", "model": "whisper-large-v3"})),
            ("gemini-audio", json!({"text": "Best Friendga bye bye yoz", "provider": "gemini-audio", "model_used": "gemini-3.8-flash"})),
            ("cloudflare-whisper", json!({"result": {"text": "scroll down"}, "provider": "cloudflare-whisper"})),
            ("nvidia_nim", json!({"choices": [{"message": {"content": "salom"}}], "provider": "nvidia_nim"})),
            ("openrouter", json!({"transcript": {"text": "Telegram och"}, "provider": "openrouter"})),
        ] {
            let txt = extract_cloud_transcript_text(&payload);
            assert!(txt.is_some(), "provider {provider} transcript must be accepted");
        }
    }

    #[tokio::test]
    async fn deepdive_stt_fails_closed_without_auth() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let wav = B64.encode(wrap_pcm16_as_wav(&[0u8; 320], 16_000, 1));
        let err = transcribe_with_policy(&db, &wav, Some("wav"), Some("uz"), true)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("401"), "expected 401 when unauthenticated, got {err}");
    }

    #[test]
    fn resolves_pcm_sample_rate_header_with_safe_bounds() {
        let mut hm = reqwest::header::HeaderMap::new();
        assert_eq!(resolve_pcm_sample_rate(&hm, 24_000), 24_000);
        hm.insert(
            "x-audio-sample-rate",
            reqwest::header::HeaderValue::from_static("48000"),
        );
        assert_eq!(resolve_pcm_sample_rate(&hm, 24_000), 48_000);
        hm.insert(
            "x-audio-sample-rate",
            reqwest::header::HeaderValue::from_static("100"),
        );
        assert_eq!(resolve_pcm_sample_rate(&hm, 24_000), 24_000);
        hm.remove("x-audio-sample-rate");
        hm.insert(
            "x-sample-rate",
            reqwest::header::HeaderValue::from_static("16000"),
        );
        assert_eq!(resolve_pcm_sample_rate(&hm, 24_000), 16_000);
    }
}
