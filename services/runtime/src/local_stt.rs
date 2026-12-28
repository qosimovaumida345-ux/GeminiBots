//! DeepDive only. Audio stays on loopback. The only outbound requests here are
//! pinned, anonymous model downloads during preparation, never during decoding.
use crate::voice::SttTranscriptionResult;
use anyhow::{anyhow, ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use sherpa_onnx::{OfflineRecognizer, OfflineRecognizerConfig};
use std::{
    path::{Path, PathBuf},
    time::{Duration, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{OnceCell, Semaphore},
};

struct Asset {
    name: &'static str,
    size: u64,
    sha256: &'static str,
}

struct Model {
    repo: &'static str,
    revision: &'static str,
    files: &'static [Asset],
    ready: OnceCell<OfflineRecognizer>,
}

// NVIDIA STT Uz FastConformer Hybrid Large P&C, CC BY 4.0
// https://creativecommons.org/licenses/by/4.0/ . OpenVoiceOS exported the CTC
// branch. Algorithco added NeMo metadata and quantized MatMul to INT8.
// https://huggingface.co/algorithco/stt_uz_fastconformer_hybrid_large_pc/blob/main/NOTICE
static UZ: Model = Model {
    repo: "algorithco/stt_uz_fastconformer_hybrid_large_pc",
    revision: "1786554e0cdfacb8bf9076b4d9739cb81d2fbb2d",
    files: &[
        Asset {
            name: "model.int8.onnx",
            size: 173888181,
            sha256: "c93339f50c1296f51c9dffaa7ce4ec4468ff331a617c58b6ac5b6fa305a8cb8c",
        },
        Asset {
            name: "tokens.txt",
            size: 9759,
            sha256: "e742d3497df7ae6a82caa92d4bb5a72bdc564f9b718ac1e3914145344ee22c72",
        },
    ],
    ready: OnceCell::const_new(),
};

// Multilingual Whisper Base, not base.en. The same weights support RU, EN
// and language detection on a mixed-language session.
static WHISPER: Model = Model {
    repo: "csukuangfj/sherpa-onnx-whisper-base",
    revision: "bb53ee204431c90d314c1cc08d28d23e5b7927cc",
    files: &[
        Asset {
            name: "base-encoder.int8.onnx",
            size: 29120534,
            sha256: "0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11",
        },
        Asset {
            name: "base-decoder.int8.onnx",
            size: 130672026,
            sha256: "9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d",
        },
        Asset {
            name: "base-tokens.txt",
            size: 816730,
            sha256: "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126",
        },
    ],
    ready: OnceCell::const_new(),
};

const VERIFY_CACHE_MIN_BYTES: u64 = 1_048_576;

fn verified_marker_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".verified");
    PathBuf::from(os)
}

fn file_mtime_stamp(meta: &std::fs::Metadata) -> Option<(u64, u32)> {
    let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some((modified.as_secs(), modified.subsec_nanos()))
}

fn expected_cache_stamp(size: u64, mtime: (u64, u32), sha256: &str) -> String {
    format!("{size}:{}:{}:{sha256}", mtime.0, mtime.1)
}

async fn write_verified_cache(path: &Path, asset: &Asset) {
    if asset.size < VERIFY_CACHE_MIN_BYTES {
        return;
    }
    if let Ok(meta) = tokio::fs::metadata(path).await {
        if meta.len() == asset.size {
            if let Some(mtime) = file_mtime_stamp(&meta) {
                let stamp = expected_cache_stamp(asset.size, mtime, asset.sha256);
                let _ = tokio::fs::write(verified_marker_path(path), stamp).await;
            }
        }
    }
}

async fn valid(path: &Path, asset: &Asset) -> Result<bool> {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    let meta = file.metadata().await?;
    if meta.len() != asset.size {
        return Ok(false);
    }
    if asset.size >= VERIFY_CACHE_MIN_BYTES {
        if let Some(mtime) = file_mtime_stamp(&meta) {
            let expected = expected_cache_stamp(asset.size, mtime, asset.sha256);
            if let Ok(saved) = tokio::fs::read_to_string(verified_marker_path(path)).await {
                if saved.trim() == expected {
                    return Ok(true);
                }
            }
        }
    }
    let mut hash = Sha256::new();
    let mut buf = vec![0; 128 * 1024];
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    let ok = hex::encode(hash.finalize()) == asset.sha256;
    if ok {
        write_verified_cache(path, asset).await;
    }
    Ok(ok)
}

fn cpu_threads() -> i32 {
    std::thread::available_parallelism().map_or(2, |n| (n.get() / 2).clamp(2, 4) as i32)
}

static SLID: OnceCell<sherpa_onnx::SpokenLanguageIdentification> = OnceCell::const_new();

fn load_slid(dir: PathBuf) -> Result<sherpa_onnx::SpokenLanguageIdentification> {
    let filename = |name: &str| Some(dir.join(name).to_string_lossy().into_owned());
    let config = sherpa_onnx::SpokenLanguageIdentificationConfig {
        whisper: sherpa_onnx::SpokenLanguageIdentificationWhisperConfig {
            encoder: filename("base-encoder.int8.onnx"),
            decoder: filename("base-decoder.int8.onnx"),
            tail_paddings: 0,
        },
        num_threads: cpu_threads(),
        debug: false,
        provider: Some("cpu".into()),
    };
    sherpa_onnx::SpokenLanguageIdentification::create(&config)
        .ok_or_else(|| anyhow!("stt_unavailable"))
}

async fn prepare_slid(root: &Path) -> Result<()> {
    SLID.get_or_try_init(|| async {
        let dir = root.join("models").join("deepdive").join(WHISPER.revision);
        tokio::task::spawn_blocking(move || load_slid(dir)).await?
    })
    .await?;
    Ok(())
}

fn detect_language_fast(samples: &[f32]) -> Option<String> {
    let slid = SLID.get()?;
    let stream = slid.create_stream();
    stream.accept_waveform(16000, samples);
    let lang = slid.compute(&stream)?.lang.trim().to_ascii_lowercase();
    (!lang.is_empty()).then_some(lang)
}

impl Model {
    async fn fetch(&self, dir: &Path, asset: &Asset, client: &reqwest::Client) -> Result<()> {
        let path = dir.join(asset.name);
        if valid(&path, asset).await? {
            return Ok(());
        }
        let url = format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            self.repo, self.revision, asset.name
        );
        let mut response = client.get(url).send().await?.error_for_status()?;
        let (file, temp) = tempfile::NamedTempFile::new_in(dir)?.into_parts();
        let mut file = tokio::fs::File::from_std(file);
        let mut size = 0;
        let mut hash = Sha256::new();
        while let Some(bytes) = response.chunk().await? {
            size += bytes.len() as u64;
            ensure!(size <= asset.size, "oversize model");
            hash.update(&bytes);
            file.write_all(&bytes).await?;
        }
        file.flush().await?;
        drop(file);
        ensure!(
            size == asset.size && hex::encode(hash.finalize()) == asset.sha256,
            "invalid model"
        );
        // Same-volume atomic publish. A failed or cancelled download never
        // replaces a working model. TempPath also cleans up on early returns.
        temp.persist(&path)?;
        write_verified_cache(&path, asset).await;
        Ok(())
    }

    fn all_files_present(&self, root: &Path) -> bool {
        let dir = root.join("models").join("deepdive").join(self.revision);
        self.files.iter().all(|asset| {
            std::fs::metadata(dir.join(asset.name))
                .map(|m| m.len() == asset.size)
                .unwrap_or(false)
        })
    }

    async fn prepare(&'static self, root: &Path) -> Result<()> {
        self.ready
            .get_or_try_init(|| async {
                let dir = root.join("models").join("deepdive").join(self.revision);
                tokio::fs::create_dir_all(&dir).await?;
                let client = reqwest::Client::builder()
                    .https_only(true)
                    .connect_timeout(Duration::from_secs(12))
                    .read_timeout(Duration::from_secs(30))
                    .timeout(Duration::from_secs(600))
                    .build()?;
                for asset in self.files {
                    self.fetch(&dir, asset, &client).await?;
                }
                tokio::task::spawn_blocking(move || self.load(dir)).await?
            })
            .await?;
        Ok(())
    }

    fn load(&self, dir: PathBuf) -> Result<OfflineRecognizer> {
        let filename = |name: &str| Some(dir.join(name).to_string_lossy().into_owned());
        let mut config = OfflineRecognizerConfig::default();
        config.decoding_method = Some("greedy_search".into());
        let m = &mut config.model_config;
        m.provider = Some("cpu".into());
        m.num_threads = cpu_threads();
        if std::ptr::eq(self, &UZ) {
            m.nemo_ctc.model = filename("model.int8.onnx");
            m.tokens = filename("tokens.txt");
        } else {
            m.whisper.encoder = filename("base-encoder.int8.onnx");
            m.whisper.decoder = filename("base-decoder.int8.onnx");
            m.whisper.task = Some("transcribe".into());
            // Audio is already endpointed; tail_paddings is in 10ms mel frames (NOT samples).
            // 100 frames = ~1s of tail silence so Whisper Base emits <|endoftext|> without padding every clip to 30s.
            m.whisper.tail_paddings = 100;
            m.tokens = filename("base-tokens.txt");
        }
        OfflineRecognizer::create(&config).ok_or_else(|| anyhow!("stt_unavailable"))
    }
}

pub(crate) async fn prepare(root: &Path, languages: &[&str]) -> Result<()> {
    ensure!(!languages.is_empty(), "unclear languages");
    let uz = languages.contains(&"uz");
    let multilingual = languages.iter().any(|l| matches!(*l, "en" | "ru"));
    let result = match (uz, multilingual) {
        (true, true) => {
            tokio::try_join!(UZ.prepare(root), WHISPER.prepare(root)).map(|_| ())?;
            prepare_slid(root).await
        }
        (true, false) => UZ.prepare(root).await,
        (false, true) => WHISPER.prepare(root).await,
        _ => return Err(anyhow!("unclear languages")),
    };
    // Never forward download URLs, local paths or provider diagnostics to the UI.
    result.map_err(|_| anyhow!("stt_unavailable"))?;
    Ok(())
}

pub(crate) fn models_cached(root: &Path, languages: &[&str]) -> bool {
    if languages.is_empty() {
        return false;
    }
    let uz = languages.contains(&"uz");
    let multilingual = languages.iter().any(|l| matches!(*l, "en" | "ru"));
    if !uz && !multilingual {
        return false;
    }
    (!uz || UZ.all_files_present(root)) && (!multilingual || WHISPER.all_files_present(root))
}

pub(crate) async fn prepare_if_cached(root: &Path, languages: &[&str]) -> bool {
    if !models_cached(root, languages) {
        return false;
    }
    // Listening during a turn must never construct a downloader, even if
    // files disappear between checking the cache and opening the model.
    for model in [&UZ, &WHISPER] {
        let needed = if std::ptr::eq(model, &UZ) {
            languages.contains(&"uz")
        } else {
            languages.iter().any(|l| matches!(*l, "en" | "ru"))
        };
        if !needed { continue; }
        let dir = root.join("models").join("deepdive").join(model.revision);
        if model.ready.get_or_try_init(|| async move {
            for asset in model.files {
                ensure!(valid(&dir.join(asset.name), asset).await?, "stt_unavailable");
            }
            tokio::task::spawn_blocking(move || model.load(dir)).await?
        }).await.is_err() { return false; }
    }
    if languages.contains(&"uz") && languages.iter().any(|l| matches!(*l, "en" | "ru")) {
        if prepare_slid(root).await.is_err() {
            return false;
        }
    }
    true
}

// Accept only the fixed PCM header produced by voiceRecorder.encodeWavBase64.
fn pcm(clip: &str) -> Result<Vec<f32>> {
    let wav = STANDARD
        .decode(clip)
        .map_err(|_| anyhow!("unclear audio"))?;
    ensure!(
        (46..=44 + 32_000 * 25).contains(&wav.len())
            && wav.len() % 2 == 0
            && &wav[..4] == b"RIFF"
            && wav[4..8] == ((wav.len() - 8) as u32).to_le_bytes()
            && &wav[8..16] == b"WAVEfmt "
            && wav[16..20] == 16_u32.to_le_bytes()
            && wav[20..24] == [1, 0, 1, 0]
            && wav[24..28] == 16000_u32.to_le_bytes()
            && wav[28..32] == 32000_u32.to_le_bytes()
            && wav[32..36] == [2, 0, 16, 0]
            && &wav[36..40] == b"data"
            && wav[40..44] == ((wav.len() - 44) as u32).to_le_bytes(),
        "unclear audio"
    );
    Ok(wav[44..]
        .chunks_exact(2)
        .map(|s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0)
        .collect())
}

fn restrict_whisper_candidates(languages: &[&str]) -> Vec<&'static str> {
    let mut out = Vec::new();
    for lang in languages {
        if *lang == "en" && !out.contains(&"en") {
            out.push("en");
        } else if *lang == "ru" && !out.contains(&"ru") {
            out.push("ru");
        }
    }
    out
}

pub(crate) fn normalize_uzbek_local_text(text: &str) -> String {
    text.trim()
        .replace('ʻ', "'")
        .replace('ʼ', "'")
        .replace('’', "'")
        .replace('‘', "'")
}

fn looks_like_uzbek_in_latin(text: &str) -> bool {
    let lower = text.to_lowercase();
    if lower.contains("o'")
        || lower.contains("g'")
        || lower.contains("o‘")
        || lower.contains("g‘")
        || lower.contains("oʻ")
        || lower.contains("gʻ")
    {
        return true;
    }
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric() && c != '\'' && c != '’' && c != '‘' && c != 'ʻ')
        .filter(|w| !w.is_empty())
        .collect();
    let uz_hits = words
        .iter()
        .filter(|w| {
            matches!(
                **w,
                "salom"
                    | "assalomu"
                    | "alaykum"
                    | "qanday"
                    | "qalesiz"
                    | "qalaysiz"
                    | "nima"
                    | "gap"
                    | "kerak"
                    | "uchun"
                    | "bilan"
                    | "emas"
                    | "yoz"
                    | "och"
                    | "yop"
                    | "tekshir"
                    | "boshla"
                    | "to'xta"
                    | "rahmat"
                    | "mayli"
                    | "yaxshi"
                    | "menga"
                    | "senga"
                    | "hozir"
                    | "buni"
                    | "shuni"
                    | "qil"
                    | "qilib"
                    | "ber"
            )
        })
        .count();
    uz_hits >= 1 && (words.len() <= 4 || uz_hits * 2 >= words.len())
}

fn has_cyrillic(text: &str) -> bool {
    text.chars().any(|c| ('\u{0400}'..='\u{04FF}').contains(&c))
}

/// Chooses the safe local STT route without allowing Whisper to drift into Arabic/Turkish
/// when Uzbek (`"uz"`) is configured alongside `"en"` and/or `"ru"`.
pub(crate) fn choose_mixed_stt_target<'a>(
    detected_lang: &str,
    languages: &[&str],
    whisper_text_hint: Option<&'a str>,
) -> &'static str {
    let det = detected_lang.trim().to_ascii_lowercase();
    if matches!(det.as_str(), "en" | "ru") && languages.contains(&det.as_str()) {
        if let Some(txt) = whisper_text_hint {
            let trimmed = txt.trim();
            if det == "ru" && !trimmed.is_empty() && !has_cyrillic(trimmed) {
                return "uz";
            }
            if det == "en" && looks_like_uzbek_in_latin(trimmed) {
                return "uz";
            }
        }
        return if det == "en" { "en" } else { "ru" };
    }
    "uz"
}

fn decode(
    model: &Model,
    samples: &[f32],
    languages: &[&str],
) -> Result<sherpa_onnx::OfflineRecognizerResult> {
    let recognizer = model
        .ready
        .get()
        .ok_or_else(|| anyhow!("stt_unavailable"))?;
    let stream = recognizer.create_stream();
    if std::ptr::eq(model, &WHISPER) {
        let safe = restrict_whisper_candidates(languages);
        if safe.len() == 1 {
            stream.set_option("language", safe[0]);
        } else if !safe.is_empty() {
            stream.set_option("language_candidates", &safe.join(","));
        } else if languages.len() == 1 {
            stream.set_option("language", languages[0]);
        }
    }
    stream.accept_waveform(16000, samples);
    recognizer.decode(&stream);
    stream.get_result().ok_or_else(|| anyhow!("unclear speech"))
}

fn collapse_repeated_phrases(input: &str) -> String {
    let words: Vec<&str> = input.split_whitespace().collect();
    if words.len() < 4 {
        return input.trim().to_owned();
    }
    let norm = |w: &str| {
        w.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'' && c != '’' && c != 'ʻ')
            .to_lowercase()
    };
    let normed: Vec<String> = words.iter().map(|w| norm(w)).collect();
    for period in 1..=6 {
        if words.len() < period * 2 {
            continue;
        }
        let mut reps = 1usize;
        let mut i = period;
        while i < words.len() {
            let chunk_len = period.min(words.len() - i);
            let matches = (0..chunk_len).all(|j| !normed[j].is_empty() && normed[i + j] == normed[j]);
            if !matches {
                break;
            }
            if chunk_len == period {
                reps += 1;
            }
            i += chunk_len;
        }
        if reps >= 2 && i == words.len() {
            return words[..period].join(" ");
        }
    }
    input.trim().to_owned()
}

fn recognize(samples: &[f32], languages: &[&str]) -> Result<SttTranscriptionResult> {
    let has_uz = languages.contains(&"uz");
    let result = |text: String, model: &str| {
        let cleaned = if model.starts_with("whisper-") {
            collapse_repeated_phrases(&text)
        } else {
            normalize_uzbek_local_text(&text)
        };
        SttTranscriptionResult {
            text: cleaned,
            upstream: "local_cpu".into(),
            model_used: model.into(),
        }
    };
    ensure!(!languages.is_empty(), "unclear languages");
    if has_uz && languages.len() > 1 {
        let whisper_langs = restrict_whisper_candidates(languages);
        // Fast 1-token spoken language ID avoids running Whisper's full autoregressive
        // decoder loop on Uzbek clips before routing them to the native UZ CTC model.
        if let Some(detected) = detect_language_fast(samples) {
            let route = choose_mixed_stt_target(&detected, languages, None);
            if route == "en" || route == "ru" {
                let pred = decode(&WHISPER, samples, &[route])?;
                let verified_route = choose_mixed_stt_target(route, languages, Some(&pred.text));
                if verified_route == route {
                    return Ok(result(pred.text, &format!("whisper-base-int8-{route}")));
                }
            }
            return Ok(result(
                decode(&UZ, samples, &["uz"])?.text,
                "nemo-fastconformer-uz-int8",
            ));
        }
        // Fallback when SLID is unavailable: restrict Whisper strictly to configured EN/RU candidates.
        let prediction = decode(&WHISPER, samples, &whisper_langs)?;
        let route = choose_mixed_stt_target(&prediction.lang, languages, Some(&prediction.text));
        if matches!(route, "en" | "ru") {
            return Ok(result(prediction.text, &format!("whisper-base-int8-{route}")));
        }
        // Never emit Arabic/Turkish drift when "uz" is configured; route to native UZ CTC.
        return Ok(result(
            decode(&UZ, samples, &["uz"])?.text,
            "nemo-fastconformer-uz-int8",
        ));
    }
    if languages != ["uz"] {
        let prediction = decode(&WHISPER, samples, languages)?;
        let lang = if languages.len() == 1 {
            languages[0]
        } else {
            prediction.lang.as_str()
        };
        ensure!(languages.contains(&lang), "unclear language");
        return Ok(result(
            prediction.text,
            &format!("whisper-base-int8-{lang}"),
        ));
    }
    ensure!(has_uz, "unclear language");
    Ok(result(
        decode(&UZ, samples, languages)?.text,
        "nemo-fastconformer-uz-int8",
    ))
}

pub(crate) async fn transcribe(
    clip: &str,
    languages: &[&'static str],
) -> Result<SttTranscriptionResult> {
    // A cancelled caller drops its result. Keep the permit inside the CPU job
    // so barge-in cannot pile up several simultaneous model runs, and bound waits
    // so callers never hang indefinitely behind a slow or cancelled decode.
    static SLOT: Semaphore = Semaphore::const_new(1);
    let permit = tokio::time::timeout(Duration::from_secs(6), SLOT.acquire())
        .await
        .map_err(|_| anyhow!("timeout"))??;
    let samples = pcm(clip)?;
    ensure!(
        samples.len() >= 1600 && samples.iter().any(|x| x.abs() > 0.0001),
        "unclear audio"
    );
    let languages = languages.to_vec();
    let handle = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        recognize(&samples, &languages)
    });
    tokio::time::timeout(Duration::from_secs(12), handle)
        .await
        .map_err(|_| anyhow!("timeout"))??
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_recorder_pcm_only() {
        let mut wav = b"RIFF\x28\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0data\x04\0\0\0\0\x80\0\x40".to_vec();
        assert_eq!(pcm(&STANDARD.encode(&wav)).unwrap(), [-1.0, 0.5]);
        for pos in [0, 4, 8, 16, 20, 22, 24, 28, 32, 34, 36, 40] {
            wav[pos] ^= 1;
            assert!(pcm(&STANDARD.encode(&wav)).is_err());
            wav[pos] ^= 1;
        }
        assert!(pcm(&STANDARD.encode(&wav[..43])).is_err());
        assert!(pcm("not audio!").is_err());
    }

    #[tokio::test]
    async fn detects_corrupt_cache_even_with_matching_size() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.onnx");
        let asset = Asset {
            name: "model.onnx",
            size: 3,
            sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        };
        assert!(!valid(&path, &asset).await.unwrap());
        std::fs::write(&path, b"abc").unwrap();
        assert!(valid(&path, &asset).await.unwrap());
        std::fs::write(&path, b"abd").unwrap();
        assert!(!valid(&path, &asset).await.unwrap());
        assert!(prepare(dir.path(), &[]).await.is_err());
    }

    // Explicit opt-in only. Uses published test recordings, no device audio,
    // account, private files, agent calls or desktop actions.
    #[tokio::test]
    #[ignore = "downloads public model weights and published speech samples"]
    async fn public_speech() -> Result<()> {
        let root = PathBuf::from(
            std::env::var_os("GEMINI_BOTS_DATA_DIR").expect("set a model cache root"),
        );
        prepare(&root, &["uz", "en"]).await?;
        let uz = "https://huggingface.co/elchintoyirov/auris-1-uzbek-stt/resolve/74675da96b8285e0bc150956779495b72c5badea/samples";
        let en = "https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base/resolve/bb53ee204431c90d314c1cc08d28d23e5b7927cc/test_wavs";
        let mut failures = 0;
        for (url, lang, expected) in [
            (format!("{uz}/sample_1.wav"), "uz", "bugun"),
            (format!("{uz}/sample_2.wav"), "uz", "tibbiy"),
            (format!("{uz}/sample_3.wav"), "uz", "arxipelag"),
            (format!("{en}/0.wav"), "en", "yellow"),
        ] {
            let audio = reqwest::get(url).await?.error_for_status()?.bytes().await?;
            let wav = STANDARD.encode(audio);
            for languages in [&[lang][..], &["uz", "en"][..]] {
                let start = std::time::Instant::now();
                let transcript = transcribe(&wav, languages).await?;
                eprintln!(
                    "public fixture {languages:?} {} {} ms {:?}",
                    transcript.model_used,
                    start.elapsed().as_millis(),
                    transcript.text
                );
                if !transcript.model_used.contains(lang)
                    || !transcript.text.to_lowercase().contains(expected)
                {
                    failures += 1;
                }
            }
        }
        assert_eq!(failures, 0);
        Ok(())
    }

    // External fixtures (TTS/ffmpeg) often carry an 18-byte `fmt ` chunk or
    // extra LIST chunks. Production `pcm` intentionally accepts only the
    // recorder's canonical 44-byte header, so re-wrap 16 kHz mono PCM16 data
    // into that exact header here instead of loosening the runtime parser.
    fn recorder_wav(bytes: &[u8]) -> Result<Vec<u8>> {
        ensure!(
            bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE",
            "fixture is not RIFF/WAVE"
        );
        let (mut fmt_ok, mut data) = (false, None);
        let mut pos = 12;
        while pos + 8 <= bytes.len() {
            let id = &bytes[pos..pos + 4];
            let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into()?) as usize;
            let body = &bytes[pos + 8..(pos + 8 + size).min(bytes.len())];
            if id == b"fmt " {
                ensure!(body.len() >= 16, "fixture fmt chunk too short");
                fmt_ok = body[..4] == [1, 0, 1, 0]
                    && body[4..8] == 16000_u32.to_le_bytes()
                    && body[14..16] == [16, 0];
            } else if id == b"data" {
                data = Some(body);
            }
            pos += 8 + size + (size & 1);
        }
        ensure!(fmt_ok, "fixture must be PCM16 mono 16 kHz");
        let data = data.ok_or_else(|| anyhow!("fixture has no data chunk"))?;
        let data = &data[..data.len() & !1];
        let mut wav = Vec::with_capacity(44 + data.len());
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&((36 + data.len()) as u32).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16_u32.to_le_bytes());
        wav.extend_from_slice(&[1, 0, 1, 0]);
        wav.extend_from_slice(&16000_u32.to_le_bytes());
        wav.extend_from_slice(&32000_u32.to_le_bytes());
        wav.extend_from_slice(&[2, 0, 16, 0]);
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(data.len() as u32).to_le_bytes());
        wav.extend_from_slice(data);
        Ok(wav)
    }

    #[test]
    fn recorder_wav_normalizes_extended_fmt_chunk() {
        let mut ext = b"RIFF\0\0\0\0WAVEfmt \x12\0\0\0\x01\0\x01\0\x80\x3e\0\0\0\x7d\0\0\x02\0\x10\0\0\0LIST\x02\0\0\0abdata\x04\0\0\0\0\x80\0\x40".to_vec();
        let riff = (ext.len() - 8) as u32;
        ext[4..8].copy_from_slice(&riff.to_le_bytes());
        assert!(pcm(&STANDARD.encode(&ext)).is_err());
        let wav = recorder_wav(&ext).unwrap();
        assert_eq!(wav.len(), 48);
        assert_eq!(pcm(&STANDARD.encode(&wav)).unwrap(), [-1.0, 0.5]);
        let mut stereo = ext.clone();
        stereo[22] = 2;
        assert!(recorder_wav(&stereo).is_err());
    }

    #[test]
    fn collapses_exact_whisper_phrase_loops() {
        assert_eq!(
            collapse_repeated_phrases("Open Roblox Open Roblox Open Roblox Open Roblox Open"),
            "Open Roblox"
        );
        assert_eq!(
            collapse_repeated_phrases("Open Telegram Open Telegram"),
            "Open Telegram"
        );
        assert_eq!(
            collapse_repeated_phrases("Open Telegram and check messages"),
            "Open Telegram and check messages"
        );
    }

    #[test]
    fn mixed_stt_route_prevents_arabic_or_turkish_drift_for_uzbek() {
        assert_eq!(restrict_whisper_candidates(&["uz", "en", "ru"]), vec!["en", "ru"]);
        assert_eq!(restrict_whisper_candidates(&["uz", "en"]), vec!["en"]);
        assert_eq!(choose_mixed_stt_target("ar", &["uz", "en"], Some("مرحبا")), "uz");
        assert_eq!(choose_mixed_stt_target("tr", &["uz", "en"], Some("merhaba")), "uz");
        assert_eq!(choose_mixed_stt_target("en", &["uz", "en"], Some("Salom qandaysiz")), "uz");
        assert_eq!(choose_mixed_stt_target("ru", &["uz", "ru"], Some("salom ok")), "uz");
        assert_eq!(choose_mixed_stt_target("en", &["uz", "en"], Some("Open Chrome")), "en");
        assert_eq!(choose_mixed_stt_target("ru", &["uz", "ru"], Some("Открой хром")), "ru");
        assert_eq!(normalize_uzbek_local_text("oʻzgartir g‘oya"), "o'zgartir g'oya");
    }

    #[tokio::test]
    async fn verify_cache_stamp_and_models_cached_behave_safely() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!models_cached(dir.path(), &["uz"]));
        assert!(!models_cached(dir.path(), &["en"]));
        assert!(!models_cached(dir.path(), &[]));
        assert!(!prepare_if_cached(dir.path(), &["uz"]).await);

        let large_path = dir.path().join("fake-large.onnx");
        let asset = Asset {
            name: "fake-large.onnx",
            size: VERIFY_CACHE_MIN_BYTES,
            sha256: "0000",
        };
        std::fs::write(&large_path, vec![0u8; VERIFY_CACHE_MIN_BYTES as usize]).unwrap();
        let meta = std::fs::metadata(&large_path).unwrap();
        let mtime = file_mtime_stamp(&meta).unwrap();
        let stamp = expected_cache_stamp(asset.size, mtime, asset.sha256);
        std::fs::write(verified_marker_path(&large_path), &stamp).unwrap();
        // Matching size + mtime + stamp hits fast-path without re-hashing.
        assert!(valid(&large_path, &asset).await.unwrap());
        // Mismatched sha256 stamp invalidates fast-path and re-hashes (which fails).
        std::fs::write(verified_marker_path(&large_path), "wrong").unwrap();
        assert!(!valid(&large_path, &asset).await.unwrap());
    }

    #[tokio::test]
    #[ignore = "evaluates optional local WAV fixtures from DEEPDIVE_STT_EVAL_DIR"]
    async fn eval_dir_fixtures() -> Result<()> {
        let root = PathBuf::from(
            std::env::var_os("GEMINI_BOTS_DATA_DIR").expect("set a model cache root"),
        );
        let eval_dir = PathBuf::from(
            std::env::var_os("DEEPDIVE_STT_EVAL_DIR").expect("set DEEPDIVE_STT_EVAL_DIR"),
        );
        prepare(&root, &["uz", "en", "ru"]).await?;
        let mut entries: Vec<_> = std::fs::read_dir(&eval_dir)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("wav"))
            .collect();
        entries.sort();
        for path in entries {
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let wav = STANDARD.encode(recorder_wav(&std::fs::read(&path)?)?);
            let combos: &[&[&'static str]] = if name.starts_with("ru_") {
                &[&["ru"], &["en", "ru"], &["uz", "ru"], &["uz", "en", "ru"]]
            } else {
                &[&["en"], &["en", "ru"], &["uz", "en"], &["uz", "en", "ru"]]
            };
            for languages in combos {
                let start = std::time::Instant::now();
                match transcribe(&wav, languages).await {
                    Ok(tr) => eprintln!(
                        "eval {name} {languages:?} {} {} ms {:?}",
                        tr.model_used,
                        start.elapsed().as_millis(),
                        tr.text
                    ),
                    Err(e) => eprintln!(
                        "eval {name} {languages:?} ERR {} ms {e}",
                        start.elapsed().as_millis()
                    ),
                }
            }
        }
        Ok(())
    }

    #[tokio::test]
    #[ignore = "evaluates local decoded Kai .m4a WAV fixtures in %TEMP%/deepdive_kai_m4a_eval"]
    async fn eval_kai_m4a_clips() -> Result<()> {
        let root = PathBuf::from(
            std::env::var_os("GEMINI_BOTS_DATA_DIR").expect("set GEMINI_BOTS_DATA_DIR"),
        );
        let eval_dir = PathBuf::from(
            std::env::var_os("TEMP")
                .or_else(|| std::env::var_os("TMP"))
                .expect("set TEMP"),
        )
        .join("deepdive_kai_m4a_eval");
        prepare(&root, &["uz", "en", "ru"]).await?;

        let mut clips: Vec<PathBuf> = std::fs::read_dir(&eval_dir)?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("wav"))
            .collect();
        clips.sort();
        ensure!(!clips.is_empty(), "no WAV clips found in {}", eval_dir.display());

        let combos: &[&[&'static str]] = &[
            &["uz"],
            &["en"],
            &["uz", "en"],
            &["uz", "en", "ru"],
        ];

        let stats = |mut vals: Vec<u128>| {
            vals.sort_unstable();
            let min = vals[0];
            let max = vals[vals.len() - 1];
            let p50 = vals[vals.len() / 2];
            let p95_idx = ((vals.len() as f64) * 0.95).ceil() as usize;
            let p95 = vals[p95_idx.saturating_sub(1).min(vals.len() - 1)];
            (min, p50, p95, max)
        };

        let wake_re = regex::Regex::new(
            r"(?iu)^\s*(?:(?:(?:ey|hey|eh|e|oi|salom|эй|хэй)[\s,.:!?—-]+)?(?:(?:deep|dip|dep|dib)[\s-]*(?:dive|dayv|daiv|dayf|tayv|tayl|tail)|dyptail|diptayl|diptayv|дип[\s-]*дайв)|(?:ey|hey|eh|e|oi|salom)[\s,.:!?—-]+(?:jipev|dipev|dipday|diptay))[\s,.:!?—-]+",
        )?;
        for path in clips {
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            let raw = std::fs::read(&path)?;
            let wav = STANDARD.encode(recorder_wav(&raw)?);
            for langs in combos {
                // Warmup 1 pass (excluded from n=5 stats)
                let _ = transcribe(&wav, langs).await?;
                let mut durs = Vec::with_capacity(5);
                let mut last_model = String::new();
                let mut last_text = String::new();
                for _ in 0..5 {
                    let t0 = std::time::Instant::now();
                    let tr = transcribe(&wav, langs).await?;
                    durs.push(t0.elapsed().as_millis());
                    last_model = tr.model_used;
                    last_text = tr.text;
                }
                let (min, p50, p95, max) = stats(durs.clone());
                let wake_hit = wake_re
                    .find(&last_text)
                    .and_then(|m| last_text.get(m.end()..))
                    .map(str::trim)
                    .filter(|r| !r.is_empty() && r.chars().any(char::is_alphabetic));
                println!(
                    "[m4a-eval] clip={name} langs={langs:?} model={last_model} min={min}ms p50={p50}ms p95={p95}ms max={max}ms wake={wake_hit:?} text={last_text:?} raw={durs:?}"
                );
                if (name.contains("22.10_3_") || name.contains("22.10_4_"))
                    && langs.contains(&"uz")
                    && *langs != ["en"]
                {
                    assert!(
                        wake_hit.is_some(),
                        "expected addressed_follow_up=Some for {name} langs={langs:?}, got text={last_text:?}"
                    );
                }
            }
        }
        Ok(())
    }
}
