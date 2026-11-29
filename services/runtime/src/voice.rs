use crate::db::Database;
use crate::google_auth::{
    ensure_cloud_access_token, force_refresh_cloud_access_token, has_cloud_or_google_auth,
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

    let cloud_signed_in = has_cloud_or_google_auth(db);
    let custom_or_key = resolve_custom_openrouter_key(db);
    if !cloud_signed_in && custom_or_key.is_none() {
        return Err(anyhow!(
            "Sign in with Google to use Gemini Bots Cloud voice, or add a custom OpenRouter API key in Settings."
        ));
    }

    let primary_model = model_id
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("heygen/heygen-voice-1-turbo");
    let primary_voice = voice
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(if primary_model.contains("heygen") { "noelle" } else { "default" });

    let candidates: Vec<(&str, &str, &str)> = if primary_model.contains("fish-audio") {
        vec![
            (primary_model, primary_voice, "mp3"),
            ("heygen/heygen-voice-1-turbo", "noelle", "pcm"),
        ]
    } else {
        vec![
            (primary_model, primary_voice, "pcm"),
            ("fish-audio/s2.1-pro", "default", "mp3"),
        ]
    };

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(95))
        .build()?;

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

                    let mut resp_res = client
                        .post(&cloud_tts_url)
                        .header(AUTHORIZATION, format!("Bearer {jwt}"))
                        .json(&payload)
                        .send()
                        .await;
                    if let Ok(ref r) = resp_res {
                        if r.status().as_u16() == 401 {
                            if let Ok(new_jwt) = force_refresh_cloud_access_token(db).await {
                                jwt = new_jwt;
                                resp_res = client
                                    .post(&cloud_tts_url)
                                    .header(AUTHORIZATION, format!("Bearer {jwt}"))
                                    .json(&payload)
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
                            if !st.is_success() {
                                let err_txt = resp.text().await.unwrap_or_default();
                                if st.as_u16() == 429 {
                                    let (is_quota, msg) = format_cloud_429_message(&err_txt);
                                    if is_quota {
                                        return Err(anyhow!("{msg}"));
                                    }
                                    last_err = format!("{m_id} HTTP {st}: {msg}");
                                    continue;
                                }
                                let cleaned = extract_cloud_error_message(&err_txt);
                                last_err = format!(
                                    "{m_id} HTTP {st}: {}",
                                    if cleaned.is_empty() { err_txt } else { cleaned }
                                );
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
                                } else if *fmt == "mp3" {
                                    ("audio/mpeg".to_string(), raw_bytes)
                                } else {
                                    ("audio/wav".to_string(), wrap_pcm16_as_wav(&raw_bytes, 44_100, 1))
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
                    if !st.is_success() {
                        let err_txt = resp.text().await.unwrap_or_default();
                        last_err = format!("{m_id} HTTP {st}: {err_txt}");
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
                        } else if *fmt == "mp3" {
                            ("audio/mpeg".to_string(), raw_bytes)
                        } else {
                            ("audio/wav".to_string(), wrap_pcm16_as_wav(&raw_bytes, 44_100, 1))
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

    Err(anyhow!("Speech synthesis failed: {last_err}"))
}

pub async fn transcribe_audio(
    db: &Database,
    audio_base64: &str,
    format_hint: Option<&str>,
    hint_lang: Option<&str>,
) -> Result<SttTranscriptionResult> {
    let cleaned_b64 = audio_base64
        .trim()
        .split_once("base64,")
        .map(|(_, b)| b)
        .unwrap_or(audio_base64.trim());
    if cleaned_b64.is_empty() {
        return Err(anyhow!("Recorded audio payload is empty"));
    }

    let cloud_signed_in = has_cloud_or_google_auth(db);
    let custom_or_key = resolve_custom_openrouter_key(db);
    if !cloud_signed_in && custom_or_key.is_none() {
        return Err(anyhow!(
            "Sign in with Google to use Gemini Bots Cloud voice transcription, or add a custom OpenRouter API key in Settings."
        ));
    }

    let fmt = format_hint.unwrap_or("wav").trim();
    let lang_note = hint_lang
        .filter(|s| !s.trim().is_empty())
        .map(|l| format!(" Language hint: {l}."))
        .unwrap_or_default();

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(95))
        .build()?;

    let mut last_err = String::new();

    if cloud_signed_in {
        match ensure_cloud_access_token(db).await {
            Ok(mut jwt) => {
                let cloud_stt_url = format!("{}/v1/voice/transcribe", cloud_base_url());
                let body = json!({
                    "audio_base64": cleaned_b64,
                    "format_hint": fmt,
                    "mime_format": fmt,
                    "hint_lang": hint_lang,
                });
                let mut resp_res = client
                    .post(&cloud_stt_url)
                    .header(AUTHORIZATION, format!("Bearer {jwt}"))
                    .json(&body)
                    .send()
                    .await;
                if let Ok(ref r) = resp_res {
                    if r.status().as_u16() == 401 {
                        if let Ok(new_jwt) = force_refresh_cloud_access_token(db).await {
                            jwt = new_jwt;
                            resp_res = client
                                .post(&cloud_stt_url)
                                .header(AUTHORIZATION, format!("Bearer {jwt}"))
                                .json(&body)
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
                                            .filter(|s| !s.is_empty())
                                            .unwrap_or("gemini-4-voice-stt")
                                            .to_string(),
                                        upstream: "gemini_cloud".into(),
                                    });
                                }
                            }
                            last_err = "Cloud transcription returned empty text".into();
                        } else {
                            let st = r.status();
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
                last_err = format!("OpenRouter STT network error: {e}");
            }
        }
    }

    Err(anyhow!("Speech transcription unavailable: {last_err}"))
}

fn extract_cloud_transcript_text(v: &Value) -> Option<String> {
    if let Some(t) = v["text"].as_str().filter(|s| !s.trim().is_empty()) {
        return Some(t.trim().to_string());
    }
    if let Some(t) = v["transcript"]["text"].as_str().filter(|s| !s.trim().is_empty()) {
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
}
