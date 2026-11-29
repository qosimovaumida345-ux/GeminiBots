use crate::db::Database;
use crate::providers::{
    builtin_studio_nim_key, builtin_studio_openrouter_key, load_provider_key,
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

fn resolve_openrouter_key(db: &Database) -> Option<String> {
    load_provider_key(db, "openrouter")
        .ok()
        .flatten()
        .or_else(builtin_studio_openrouter_key)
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

    let or_key = resolve_openrouter_key(db).ok_or_else(|| {
        anyhow!("OpenRouter studio key is not configured for server-side TTS; falling back to local browser speech")
    })?;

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
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(45))
        .build()?;

    let mut last_err = String::new();
    for (m_id, v_name, fmt) in candidates {
        let mut payload = json!({
            "model": m_id,
            "input": clean_text,
            "response_format": fmt,
        });
        if !m_id.contains("fish-audio") || v_name != "default" {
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
                let (mime, final_bytes) = if ct.contains("mpeg") || ct.contains("mp3") || fmt == "mp3" {
                    ("audio/mpeg".to_string(), raw_bytes)
                } else if ct.contains("wav") || raw_bytes.starts_with(b"RIFF") {
                    ("audio/wav".to_string(), raw_bytes)
                } else {
                    ("audio/wav".to_string(), wrap_pcm16_as_wav(&raw_bytes, 44_100, 1))
                };

                let encoded = B64.encode(&final_bytes);
                let data_url = format!("data:{mime};base64,{encoded}");
                return Ok(TtsSynthesisResult {
                    model: m_id.to_string(),
                    voice: v_name.to_string(),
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

    Err(anyhow!("OpenRouter Speech synthesis failed: {last_err}"))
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
    let fmt = format_hint.unwrap_or("wav").trim();
    let lang_note = hint_lang
        .filter(|s| !s.trim().is_empty())
        .map(|l| format!(" Language hint: {l}."))
        .unwrap_or_default();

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

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(45))
        .build()?;

    let mut last_err = String::new();

    if let Some(or_key) = resolve_openrouter_key(db) {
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

        if let Ok(r) = resp {
            if r.status().is_success() {
                if let Ok(v) = r.json::<Value>().await {
                    if let Some(t) = extract_transcript_text(&v) {
                        return Ok(SttTranscriptionResult {
                            text: t,
                            model_used: "gemini-4-voice-stt".into(),
                            upstream: "openrouter".into(),
                        });
                    }
                }
            } else {
                let st = r.status();
                let txt = r.text().await.unwrap_or_default();
                last_err = format!(
                    "Primary STT HTTP {st}: {}",
                    crate::providers::sanitize_studio_error(&txt)
                );
            }
        }
    }

    if let Some(nim_key) = load_provider_key(db, "nvidia_nim")
        .ok()
        .flatten()
        .or_else(builtin_studio_nim_key)
    {
        let resp = client
            .post("https://integrate.api.nvidia.com/v1/chat/completions")
            .header(AUTHORIZATION, format!("Bearer {nim_key}"))
            .json(&json!({
                "model": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
                "temperature": 0.0,
                "max_tokens": 1024,
                "messages": messages
            }))
            .send()
            .await;

        if let Ok(r) = resp {
            if r.status().is_success() {
                if let Ok(v) = r.json::<Value>().await {
                    if let Some(t) = extract_transcript_text(&v) {
                        return Ok(SttTranscriptionResult {
                            text: t,
                            model_used: "gemini-4-voice-stt".into(),
                            upstream: "gemini_studio".into(),
                        });
                    }
                }
            } else {
                let st = r.status();
                let txt = r.text().await.unwrap_or_default();
                last_err = format!(
                    "Studio STT HTTP {st}: {}",
                    crate::providers::sanitize_studio_error(&txt)
                );
            }
        }
    }

    Err(anyhow!("Speech transcription unavailable: {last_err}"))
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
