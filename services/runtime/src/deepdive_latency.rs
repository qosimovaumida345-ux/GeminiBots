//! Turn-local metrics and safe incremental display. No input or transcript in logs.
use serde::Serialize;
use serde_json::Value;
use std::time::Instant;

#[derive(Default, Serialize)]
pub(super) struct Timing {
    #[serde(skip)]
    pub start: Option<Instant>,
    pub vad_ms: u64,
    pub gate_ms: u64,
    pub encode_ms: u64,
    // Elapsed wall time when the local speaker check and Opus overlap.
    pub prepare_ms: Option<u64>,
    pub upload_bytes: usize,
    pub stt_ms: Option<u128>,
    pub stt_provider: Option<String>,
    pub stt_model: Option<String>,
    pub capture_ms: Option<u128>,
    pub uia_ms: Option<u128>,
    pub uia_timeout: bool,
    pub context_ms: Option<u128>,
    pub payload_bytes: usize,
    pub llm_ttft_ms: Option<u128>,
    pub llm_total_ms: Option<u128>,
    pub llm_provider: Option<String>,
    pub llm_model: Option<String>,
    pub route_ms: Option<u64>,
    pub failover_count: Option<u32>,
    pub upstream_latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
    pub tool_ms: Option<u128>,
    pub action_verify_ms: Option<u128>,
    pub first_answer_ms: Option<u128>,
    pub total_ms: Option<u128>,
    pub echo_corr: Option<f32>,
    pub comm_active: bool,
    pub window_max_peak: Option<f32>,
}
impl Timing {
    pub fn elapsed(&self) -> Option<u128> {
        self.start.map(|s| {
            s.elapsed().as_millis() + u128::from(self.vad_ms + self.prepare_ms.unwrap_or(self.gate_ms + self.encode_ms))
        })
    }
    pub fn finish(&mut self) {
        if self.total_ms.is_none() && self.start.is_some() {
            self.total_ms = self.elapsed();
            if let Ok(line) = serde_json::to_string(self) {
                eprintln!("[deepdive-timing] {line}");
            }
        }
    }
}

fn value_prefix(s: &str) -> Option<(Value, usize)> {
    let mut values = serde_json::Deserializer::from_str(s).into_iter::<Value>();
    let v = values.next()?.ok()?;
    Some((v, values.byte_offset()))
}

// Parse complete sibling values, then only the string at the root answer key.
// An unfinished escape, surrogate pair, or nested thought is never displayed.
fn root_answer(s: &str) -> Option<String> {
    let mut rest = s.strip_prefix('{')?.trim_start();
    loop {
        let (key, used) = value_prefix(rest)?;
        rest = rest[used..].trim_start().strip_prefix(':')?.trim_start();
        if key.as_str()? == "answer" {
            let body = rest.strip_prefix('"')?;
            let mut escape = false;
            let mut end = 0;
            for (i, c) in body.char_indices() {
                if !escape && c == '"' {
                    break;
                }
                if !escape && c == '\\' {
                    escape = true;
                    continue;
                }
                escape = false;
                end = i + c.len_utf8();
            }
            // Only an incomplete escape at the very end can need trimming.
            for _ in 0..=12 {
                if let Ok(v) = serde_json::from_str::<String>(&format!("\"{}\"", &body[..end])) {
                    return Some(v);
                }
                end = body[..end].char_indices().next_back()?.0;
            }
            return None;
        }
        let (_, used) = value_prefix(rest)?;
        rest = rest[used..].trim_start().strip_prefix(',')?.trim_start();
    }
}
pub(super) fn visible_prefix(raw: &str) -> String {
    let s = raw.trim_start();
    let value = if s.starts_with('{') || s.starts_with("```json") {
        root_answer(s.trim_start_matches("```json").trim_start()).unwrap_or_default()
    } else if s.starts_with(['[', '"', '<', '`']) {
        String::new()
    } else {
        s.to_owned()
    };
    let clean = value.split(['{', '<', '`']).next().unwrap_or_default();
    if clean.trim_start().starts_with('"') || clean.to_ascii_lowercase().contains("thought:") {
        return String::new();
    }
    super::sanitize_visible_answer(clean)
}

pub(super) fn acceptable_speech(s: &str, ms: u64) -> bool {
    static NOISE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
      r"(?i)\[(?:noise|music|inaudible|silence|blank_audio|crosstalk|overlap)\]|(?:subtitles by|captions by|transcribed by|translated by|amara.org|субтитры|редактор субтитров)|^(?:u+h+|u+m+|e+|er+|a+h+|h+m+|m+|э+|а+|м+|гм|thank(?:s| you)(?: (?:so|very) much)?(?: for watching)?(?: (?:please )?subscribe)?|(?:please )?subscribe(?: to (?:my|our) channel)?|bye(?: bye)?|applause|laughter|music|you|спасибо за просмотр|продолжение следует|подписывайтесь(?: на канал)?|подпишись|до свидания)$"
    ).expect("noise expression")
    });
    let norm = s
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    !norm.is_empty()
        && !NOISE.is_match(s)
        && !NOISE.is_match(&norm)
        && !(ms > 0 && ms < 240 && matches!(norm.as_str(), "ok" | "okay" | "yeah" | "hi" | "hey"))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn streams_only_visible_answer() {
        let raw =
            r#"{"thought":{"answer":"private"},"answer":"Salom \uD83D\uDE00","action":"click"}"#;
        for (i, _) in raw.char_indices() {
            let part = visible_prefix(&raw[..i]);
            assert!("Salom 😀".starts_with(&part), "{part}");
        }
        assert_eq!(visible_prefix(raw), "Salom 😀");
        assert_eq!(
            visible_prefix(r#"{"thought":"private","answer":"Salo"#),
            "Salo"
        );
        assert_eq!(visible_prefix("Yaxshi. {\"thou"), "Yaxshi.");
        assert_eq!(visible_prefix("<think>private"), "");
        assert_eq!(visible_prefix(r#"{"action":"click"}"#), "");
    }
    #[test]
    fn combined_turn_filters_noise() {
        for s in [
            "[overlap] bos",
            "Thanks for watching!",
            "ee...",
            "...",
            "[noise]",
        ] {
            assert!(!acceptable_speech(s, 950))
        }
        assert!(acceptable_speech("Chrome'ni och, потом scroll down", 1230));
    }
    #[test]
    fn timing_elapsed_prefers_prepare_ms_without_double_counting() {
        let none_timing = Timing {
            vad_ms: 120,
            gate_ms: 300,
            encode_ms: 200,
            prepare_ms: Some(340),
            ..Default::default()
        };
        assert_eq!(none_timing.elapsed(), None);

        let overlapped = Timing {
            start: Some(Instant::now()),
            vad_ms: 120,
            gate_ms: 300,
            encode_ms: 200,
            prepare_ms: Some(340),
            ..Default::default()
        };
        let overlapped_ms = overlapped.elapsed().expect("start is set");
        assert!(
            (460..600).contains(&overlapped_ms),
            "expected ~460ms (vad_ms + prepare_ms), got {overlapped_ms}"
        );

        let sequential = Timing {
            start: Some(Instant::now()),
            vad_ms: 120,
            gate_ms: 300,
            encode_ms: 200,
            prepare_ms: None,
            ..Default::default()
        };
        let sequential_ms = sequential.elapsed().expect("start is set");
        assert!(
            (620..1000).contains(&sequential_ms),
            "expected ~620ms (vad_ms + gate_ms + encode_ms), got {sequential_ms}"
        );
    }
}
