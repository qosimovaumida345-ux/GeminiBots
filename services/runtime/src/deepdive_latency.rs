//! Turn-local metrics and safe incremental display. No input or transcript in logs.
use serde::Serialize;
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, OnceLock};
use std::time::Instant;

const TRACE_MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
const TRACE_BACKUP_COUNT: usize = 2;

static TRACE_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static TRACE_TX: OnceLock<mpsc::SyncSender<String>> = OnceLock::new();

pub(super) fn set_data_dir(dir: &Path) {
    let _ = TRACE_DATA_DIR.set(dir.to_path_buf());
}

fn trace_writer_tx() -> &'static mpsc::SyncSender<String> {
    TRACE_TX.get_or_init(|| {
        let (tx, rx) = mpsc::sync_channel::<String>(256);
        let _ = std::thread::Builder::new()
            .name("deepdive-trace-log".into())
            .spawn(move || {
                while let Ok(line) = rx.recv() {
                    if let Some(root) = TRACE_DATA_DIR.get() {
                        let log_dir = root.join("logs");
                        let _ = write_jsonl_rolling(
                            &log_dir,
                            "deepdive.jsonl",
                            &line,
                            TRACE_MAX_FILE_BYTES,
                            TRACE_BACKUP_COUNT,
                        );
                    }
                }
            });
        tx
    })
}

fn write_jsonl_rolling(
    log_dir: &Path,
    file_name: &str,
    line: &str,
    max_bytes: u64,
    backups: usize,
) -> std::io::Result<()> {
    std::fs::create_dir_all(log_dir)?;
    let active = log_dir.join(file_name);
    let line_len = line.len() as u64 + 1;
    let cur_len = std::fs::metadata(&active).map(|m| m.len()).unwrap_or(0);
    if cur_len > 0 && cur_len.saturating_add(line_len) > max_bytes && backups > 0 {
        let oldest = log_dir.join(format!("{file_name}.{backups}"));
        let _ = std::fs::remove_file(&oldest);
        for idx in (1..backups).rev() {
            let src = log_dir.join(format!("{file_name}.{idx}"));
            let dst = log_dir.join(format!("{file_name}.{}", idx + 1));
            if src.exists() {
                let _ = std::fs::rename(&src, &dst);
            }
        }
        let first_backup = log_dir.join(format!("{file_name}.1"));
        let _ = std::fs::rename(&active, &first_backup);
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&active)?;
    file.write_all(line.as_bytes())?;
    file.write_all(b"\n")?;
    Ok(())
}

#[derive(Default, Serialize)]
pub(super) struct Timing {
    #[serde(skip)]
    pub start: Option<Instant>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    pub vad_ms: u64,
    pub gate_ms: u64,
    pub encode_ms: u64,
    // Elapsed wall time when the local speaker check and Opus overlap.
    pub prepare_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_age_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trailing_trim_ms: Option<u64>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_step_ttft_ms: Option<u128>,
    pub llm_total_ms: Option<u128>,
    pub llm_provider: Option<String>,
    pub llm_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cloud_trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failing_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failing_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooldown_until_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer_len: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub steps_count: Option<usize>,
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
            if let Ok(mut val) = serde_json::to_value(&*self) {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("ts".into(), Value::String(chrono::Utc::now().to_rfc3339()));
                    obj.insert("kind".into(), Value::String("deepdive_turn".into()));
                    obj.insert("source".into(), Value::String("deepdive".into()));
                    obj.insert("stage".into(), Value::String("deepdive".into()));
                    obj.insert(
                        "runtime_version".into(),
                        Value::String(env!("CARGO_PKG_VERSION").into()),
                    );
                    if let Some(total) = self.total_ms {
                        obj.insert("duration_ms".into(), Value::from(total as u64));
                    }
                }
                if let Ok(line) = serde_json::to_string(&val) {
                    eprintln!("[deepdive-timing] {line}");
                    if TRACE_DATA_DIR.get().is_some() {
                        let _ = trace_writer_tx().try_send(line);
                    }
                }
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
      r"(?i)\[(?:noise|music|inaudible|silence|blank_audio|crosstalk|overlap)\]|(?:subtitles by|captions by|transcribed by|translated by|amara.org|субтитры|редактор субтитров)|^(?:u+h+|u+m+|e+|er+|a+h+|h+m+|m+|э+|а+|м+|гм|thank(?:s| you)(?: (?:so|very) much)?(?: (?:for watching|please subscribe|subscribe))|(?:please )?subscribe(?: to (?:my|our) channel)?|applause|laughter|music|you|спасибо за просмотр|продолжение следует|подписывайтесь(?: на канал)?|подпишись|до свидания)$"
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
        for valid in ["thanks", "Thanks!", "thank you", "bye", "bye bye"] {
            assert!(
                acceptable_speech(valid, 450),
                "real short reply should be accepted: {valid}"
            );
        }
        assert!(!acceptable_speech("thank you for watching", 950));
    }
    #[test]
    fn jsonl_trace_writer_rolls_two_backups() {
        let dir = tempfile::tempdir().expect("tempdir");
        for i in 0..8 {
            let line = format!(r#"{{"seq":{i},"kind":"deepdive_turn","pad":"0123456789abcdef"}}"#);
            write_jsonl_rolling(dir.path(), "deepdive.jsonl", &line, 120, 2).expect("write");
        }
        assert!(dir.path().join("deepdive.jsonl").is_file());
        assert!(dir.path().join("deepdive.jsonl.1").is_file());
        assert!(dir.path().join("deepdive.jsonl.2").is_file());
        assert!(!dir.path().join("deepdive.jsonl.3").exists());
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
