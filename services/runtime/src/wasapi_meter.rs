//! Windows WASAPI multi-device render peak monitor and shared-mode loopback echo correlator.
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread::JoinHandle;
use std::time::Instant;

const PEAK_HISTORY_CAP: usize = 500; // 10s @ 20ms
const LOOPBACK_HISTORY_CAP: usize = 1000; // 10s @ 10ms (~20 KB for [f32; 5])
const DEFAULT_MAX_LAG_FRAMES: usize = 90; // 900ms @ 10ms
const ENV_WEIGHTS: [f32; 5] = [0.35, 0.15, 0.20, 0.20, 0.10];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SystemAudioWindowStats {
    pub instant_peak: f32,
    pub window_max_peak: f32,
    pub window_p85_peak: f32,
    pub comm_peak: f32,
    pub comm_active: bool,
    pub active_sessions: u32,
    pub loopback_active: bool,
    pub loopback_window_rms: f32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EchoCorrelationResult {
    pub echo_corr: f32,
    pub best_lag_ms: u32,
    pub loopback_rms: f32,
    pub echo_detected: bool,
    pub stats: SystemAudioWindowStats,
}

#[derive(Clone, Copy)]
struct PeakSample {
    ts_ms: u64,
    max_peak: f32,
    comm_peak: f32,
    comm_active: bool,
    active_sessions: u32,
}

#[derive(Clone, Copy)]
struct LoopbackFrame {
    ts_ms: u64,
    env: [f32; 5],
}

struct AudioHistory {
    peaks: VecDeque<PeakSample>,
    loopback: VecDeque<LoopbackFrame>,
    loopback_active: bool,
}

impl AudioHistory {
    fn new() -> Self {
        Self {
            peaks: VecDeque::with_capacity(PEAK_HISTORY_CAP),
            loopback: VecDeque::with_capacity(LOOPBACK_HISTORY_CAP),
            loopback_active: false,
        }
    }

    fn push_peak(&mut self, sample: PeakSample) {
        if self.peaks.len() >= PEAK_HISTORY_CAP {
            self.peaks.pop_front();
        }
        self.peaks.push_back(sample);
    }

    fn push_loopback(&mut self, frame: LoopbackFrame) {
        if self.loopback.len() >= LOOPBACK_HISTORY_CAP {
            self.loopback.pop_front();
        }
        self.loopback.push_back(frame);
    }
}

struct MonitorHandle {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

static MONOTONIC_ORIGIN: LazyLock<Instant> = LazyLock::new(Instant::now);
static HISTORY: LazyLock<Mutex<AudioHistory>> = LazyLock::new(|| Mutex::new(AudioHistory::new()));
static MONITOR: LazyLock<Mutex<Option<MonitorHandle>>> = LazyLock::new(|| Mutex::new(None));

fn now_ms() -> u64 {
    MONOTONIC_ORIGIN.elapsed().as_millis() as u64
}

fn history_guard() -> std::sync::MutexGuard<'static, AudioHistory> {
    HISTORY.lock().unwrap_or_else(|e| e.into_inner())
}

/// Reads the maximum peak amplitude across all active `eRender` endpoints (including `eConsole`
/// and `eCommunications`), normalized to `0.0..=1.0`. Safely returns `0.0` on any error,
/// headless system without audio devices, or non-Windows OS.
pub fn read_system_audio_peak() -> f32 {
    #[cfg(windows)]
    {
        return win32::read_peak_inner().unwrap_or(0.0);
    }
    #[cfg(not(windows))]
    {
        0.0
    }
}

/// Lazily starts the background `WasapiAudioGuard` polling and loopback capture thread on Windows.
/// Safe to call repeatedly; no-op on non-Windows targets.
pub fn ensure_monitor_running() {
    #[cfg(windows)]
    {
        let mut guard = MONITOR.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut handle) = *guard {
            let alive = handle
                .thread
                .as_ref()
                .is_some_and(|t| !t.is_finished());
            if alive && !handle.stop.load(Ordering::Acquire) {
                return;
            }
            handle.stop.store(true, Ordering::Release);
            if let Some(t) = handle.thread.take() {
                let _ = t.join();
            }
            *guard = None;
        }
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        if let Ok(thread) = std::thread::Builder::new()
            .name("wasapi-audio-guard".into())
            .spawn(move || win32::monitor_loop(stop_flag))
        {
            *guard = Some(MonitorHandle {
                stop,
                thread: Some(thread),
            });
        }
    }
}

/// Signals the background `WasapiAudioGuard` thread to stop and joins it cleanly (<100ms).
pub fn stop_background_monitor() {
    let mut guard = MONITOR.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(mut handle) = guard.take() {
        handle.stop.store(true, Ordering::Release);
        if let Some(t) = handle.thread.take() {
            let _ = t.join();
        }
    }
    history_guard().loopback_active = false;
}

/// Computes the best lag-aligned weighted normalized Pearson correlation between a microphone
/// 5-channel envelope `[total_rms, b0_80_300, b1_300_1k, b2_1k_3k, b3_3k_7k]` and a loopback
/// reference envelope (10ms per frame).
///
/// Slides `mic_env` over `loopback_env` for lags `0..=max_lag_frames` where `mic` hears audio
/// played earlier on loopback (`mic[end - d]` matches `loopback[end - lag - d]`).
/// Returns `(best_corr.clamp(0.0, 1.0), best_lag_ms, loopback_rms)`.
pub fn compute_envelope_correlation(
    mic_env: &[[f32; 5]],
    loopback_env: &[[f32; 5]],
    max_lag_frames: usize,
) -> (f32, u32, f32) {
    if loopback_env.is_empty() {
        return (0.0, 0, 0.0);
    }
    let lb_sq_sum: f64 = loopback_env
        .iter()
        .map(|f| {
            let v = if f[0].is_finite() { f[0].max(0.0) } else { 0.0 };
            (v as f64) * (v as f64)
        })
        .sum();
    let loopback_rms = (lb_sq_sum / loopback_env.len() as f64).sqrt() as f32;
    if !loopback_rms.is_finite() || loopback_rms < 0.004 || mic_env.len() < 4 || loopback_env.len() < 4 {
        return (0.0, 0, if loopback_rms.is_finite() { loopback_rms } else { 0.0 });
    }

    let m_len = mic_env.len();
    let l_len = loopback_env.len();
    let max_lag = max_lag_frames.min(l_len.saturating_sub(4));

    let mut best_corr = f32::NEG_INFINITY;
    let mut best_lag = 0usize;

    for lag in 0..=max_lag {
        let lb_end = l_len - lag;
        let overlap = m_len.min(lb_end);
        if overlap < 4 {
            continue;
        }
        let m_start = m_len - overlap;
        let l_start = lb_end - overlap;

        let mut weighted_sum = 0.0f64;
        let mut weight_total = 0.0f64;

        for ch in 0..5 {
            let mut sum_m = 0.0f64;
            let mut sum_l = 0.0f64;
            for j in 0..overlap {
                let mv = mic_env[m_start + j][ch];
                let lv = loopback_env[l_start + j][ch];
                sum_m += if mv.is_finite() { mv as f64 } else { 0.0 };
                sum_l += if lv.is_finite() { lv as f64 } else { 0.0 };
            }
            let mean_m = sum_m / overlap as f64;
            let mean_l = sum_l / overlap as f64;

            let mut cov = 0.0f64;
            let mut var_m = 0.0f64;
            let mut var_l = 0.0f64;
            for j in 0..overlap {
                let mv = mic_env[m_start + j][ch];
                let lv = loopback_env[l_start + j][ch];
                let dm = (if mv.is_finite() { mv as f64 } else { 0.0 }) - mean_m;
                let dl = (if lv.is_finite() { lv as f64 } else { 0.0 }) - mean_l;
                cov += dm * dl;
                var_m += dm * dm;
                var_l += dl * dl;
            }
            if var_m > 1e-10 && var_l > 1e-10 {
                let r = (cov / (var_m * var_l).sqrt()).clamp(-1.0, 1.0);
                let w = ENV_WEIGHTS[ch] as f64;
                weighted_sum += w * r;
                weight_total += w;
            }
        }

        if weight_total > 0.0 {
            let score = (weighted_sum / weight_total) as f32;
            if score > best_corr {
                best_corr = score;
                best_lag = lag;
            }
        }
    }

    if !best_corr.is_finite() {
        return (0.0, 0, loopback_rms);
    }
    (best_corr.clamp(0.0, 1.0), best_lag as u32 * 10, loopback_rms)
}

/// Queries recent render peak, active session, and loopback RMS statistics over `window_ms`.
pub fn query_window_audio_state(window_ms: u64) -> SystemAudioWindowStats {
    let win = window_ms.clamp(100, 10_000);
    let now = now_ms();

    let (fresh_peak, window_peaks, comm_peak, comm_active, active_sessions, loopback_active, loopback_rms) = {
        let hist = history_guard();
        let fresh_peak = hist
            .peaks
            .back()
            .filter(|s| now.saturating_sub(s.ts_ms) <= 100)
            .map(|s| s.max_peak);

        let mut peaks: Vec<f32> = Vec::new();
        let mut comm_peak = 0.0f32;
        let mut comm_active = false;
        let mut active_sessions = 0u32;

        for s in hist.peaks.iter().rev() {
            if now.saturating_sub(s.ts_ms) > win {
                break;
            }
            peaks.push(s.max_peak);
            if s.comm_peak > comm_peak {
                comm_peak = s.comm_peak;
            }
            comm_active |= s.comm_active;
            if s.active_sessions > active_sessions {
                active_sessions = s.active_sessions;
            }
        }

        let mut lb_sq_sum = 0.0f64;
        let mut lb_cnt = 0usize;
        for f in hist.loopback.iter().rev() {
            if now.saturating_sub(f.ts_ms) > win {
                break;
            }
            let v = if f.env[0].is_finite() {
                f.env[0].max(0.0)
            } else {
                0.0
            };
            lb_sq_sum += (v as f64) * (v as f64);
            lb_cnt += 1;
        }
        let lb_rms = if lb_cnt > 0 {
            (lb_sq_sum / lb_cnt as f64).sqrt() as f32
        } else {
            0.0
        };

        (
            fresh_peak,
            peaks,
            comm_peak,
            comm_active,
            active_sessions,
            hist.loopback_active,
            lb_rms,
        )
    };

    let instant_peak = fresh_peak.unwrap_or_else(read_system_audio_peak);
    let (window_max_peak, window_p85_peak) = if window_peaks.is_empty() {
        (instant_peak, instant_peak)
    } else {
        let mut sorted = window_peaks;
        sorted.sort_by(|a, b| a.total_cmp(b));
        let max_p = *sorted.last().unwrap_or(&instant_peak);
        let idx = (((sorted.len() - 1) as f32) * 0.85).round() as usize;
        let p85 = sorted[idx.min(sorted.len() - 1)];
        (max_p, p85)
    };

    SystemAudioWindowStats {
        instant_peak,
        window_max_peak,
        window_p85_peak,
        comm_peak,
        comm_active,
        active_sessions,
        loopback_active,
        loopback_window_rms: if loopback_rms.is_finite() {
            loopback_rms
        } else {
            0.0
        },
    }
}

/// A communications session is "active" only when audio is actually audible.
/// Silent apps (browsers, games, messengers, music players paused) routinely hold an
/// `AudioSessionStateActive` WASAPI session, so a session count alone must never flip
/// `comm_active` on.
pub(crate) fn compute_comm_active(active_sessions: u32, max_peak: f32, comm_peak: f32) -> bool {
    let max_peak = if max_peak.is_finite() { max_peak } else { 0.0 };
    let comm_peak = if comm_peak.is_finite() { comm_peak } else { 0.0 };
    comm_peak > 0.025 || (active_sessions > 0 && max_peak > 0.035)
}

/// PC-audio echo decision. Quiet room noise (tiny loopback RMS, moderate correlation)
/// must never be classified as `pc_audio_echo`.
pub(crate) fn is_echo_detected(loopback_rms: f32, echo_corr: f32, comm_active: bool) -> bool {
    if !loopback_rms.is_finite() || !echo_corr.is_finite() {
        return false;
    }
    (loopback_rms > 0.015 && echo_corr >= 0.56)
        || (comm_active && loopback_rms > 0.01 && echo_corr >= 0.48)
}

/// Evaluates a microphone 5-channel envelope against the buffered WASAPI loopback history.
pub fn evaluate_mic_against_loopback(mic_env: &[[f32; 5]], window_ms: u64) -> EchoCorrelationResult {
    evaluate_mic_against_loopback_with_timing(mic_env, window_ms, None, None)
}

/// Evaluates a microphone 5-channel envelope against buffered WASAPI loopback history,
/// optionally shifting backward by `ended_age_ms` and `trailing_trim_ms` when evaluated
/// after endpointing/VAD trimming so delayed clips still align against the real render audio.
pub fn evaluate_mic_against_loopback_with_timing(
    mic_env: &[[f32; 5]],
    window_ms: u64,
    ended_age_ms: Option<u64>,
    trailing_trim_ms: Option<u64>,
) -> EchoCorrelationResult {
    let win = window_ms.clamp(100, 10_000);
    let end_shift_ms = ended_age_ms
        .unwrap_or(0)
        .saturating_add(trailing_trim_ms.unwrap_or(0))
        .min(9_500);
    let stats = query_window_audio_state(win.saturating_add(end_shift_ms).min(10_000));
    if mic_env.is_empty() {
        return EchoCorrelationResult {
            echo_corr: 0.0,
            best_lag_ms: 0,
            loopback_rms: stats.loopback_window_rms,
            echo_detected: false,
            stats,
        };
    }

    let now = now_ms();
    let lb_end = now.saturating_sub(end_shift_ms);
    let lb_window = win.saturating_add(DEFAULT_MAX_LAG_FRAMES as u64 * 10).min(10_000);
    let lb_start = lb_end.saturating_sub(lb_window);
    let loopback_env: Vec<[f32; 5]> = {
        let hist = history_guard();
        hist.loopback
            .iter()
            .filter(|f| f.ts_ms >= lb_start && f.ts_ms <= lb_end)
            .map(|f| f.env)
            .collect()
    };

    let (echo_corr, best_lag_ms, loopback_rms) =
        compute_envelope_correlation(mic_env, &loopback_env, DEFAULT_MAX_LAG_FRAMES);
    let echo_detected = is_echo_detected(loopback_rms, echo_corr, stats.comm_active);

    EchoCorrelationResult {
        echo_corr,
        best_lag_ms,
        loopback_rms,
        echo_detected,
        stats,
    }
}

/// Decodes a signed 24-bit little-endian PCM sample (3 bytes) to normalized `[-1.0, 1.0]` f32.
pub(crate) fn pcm24_le_to_f32(b0: u8, b1: u8, b2: u8) -> f32 {
    let raw = (b0 as i32) | ((b1 as i32) << 8) | ((b2 as i8 as i32) << 16);
    (raw as f32 / 8_388_608.0).clamp(-1.0, 1.0)
}

#[cfg(windows)]
mod win32 {
    use super::{compute_comm_active, history_guard, now_ms, LoopbackFrame, PeakSample};
    use std::collections::HashSet;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;
    use windows::core::{GUID, Interface, PWSTR};
    use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
    use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
    use windows::Win32::Media::Audio::{
        AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
        AudioSessionStateActive, DEVICE_STATE_ACTIVE, IAudioCaptureClient, IAudioClient,
        IAudioSessionControl2, IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator,
        MMDeviceEnumerator, WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM, eCommunications,
        eConsole, eRender,
    };
    use windows::Win32::System::Com::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
        CoUninitialize,
    };

    const WAVE_FORMAT_IEEE_FLOAT_TAG: u16 = 0x0003;
    const WAVE_FORMAT_EXTENSIBLE_TAG: u16 = 0xFFFE;
    const KSDATAFORMAT_SUBTYPE_PCM: GUID = GUID::from_u128(0x00000001_0000_0010_8000_00aa00389b71);
    const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
        GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
    const TARGET_SR: f64 = 16_000.0;
    const FRAME_SAMPLES_10MS: usize = 160;
    const HNS_BUFFER_200MS: i64 = 2_000_000;

    struct ComGuard {
        should_uninit: bool,
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    struct PwstrGuard(PWSTR);

    impl PwstrGuard {
        fn to_string_lossy(&self) -> String {
            if self.0.is_null() {
                return String::new();
            }
            unsafe { self.0.to_string().unwrap_or_default() }
        }
    }

    impl Drop for PwstrGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CoTaskMemFree(Some(self.0.0.cast()));
                }
            }
        }
    }

    struct WfxGuard(*mut WAVEFORMATEX);

    impl Drop for WfxGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CoTaskMemFree(Some(self.0.cast()));
                }
            }
        }
    }

    fn init_com_mta() -> Option<ComGuard> {
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            if hr == S_OK || hr == S_FALSE {
                Some(ComGuard {
                    should_uninit: true,
                })
            } else if hr == RPC_E_CHANGED_MODE {
                // Caller already initialized a foreign COM apartment; never uninitialize it.
                Some(ComGuard {
                    should_uninit: false,
                })
            } else {
                None
            }
        }
    }

    fn read_meter_peak(meter: &IAudioMeterInformation) -> Option<f32> {
        let peak = unsafe { meter.GetPeakValue().ok()? };
        if peak.is_finite() {
            Some(peak.clamp(0.0, 1.0))
        } else {
            Some(0.0)
        }
    }

    fn device_id(device: &IMMDevice) -> String {
        unsafe {
            device
                .GetId()
                .map(|p| PwstrGuard(p).to_string_lossy())
                .unwrap_or_default()
        }
    }

    fn collect_render_devices(
        enumerator: &IMMDeviceEnumerator,
    ) -> (Vec<(String, IMMDevice, IAudioMeterInformation)>, String) {
        let mut seen = HashSet::new();
        let mut devices = Vec::new();
        let mut comm_id = String::new();

        unsafe {
            if let Ok(comm) = enumerator.GetDefaultAudioEndpoint(eRender, eCommunications) {
                comm_id = device_id(&comm);
                if let Ok(meter) = comm.Activate::<IAudioMeterInformation>(CLSCTX_ALL, None) {
                    if !comm_id.is_empty() {
                        seen.insert(comm_id.clone());
                    }
                    devices.push((comm_id.clone(), comm, meter));
                }
            }
            if let Ok(console) = enumerator.GetDefaultAudioEndpoint(eRender, eConsole) {
                let id = device_id(&console);
                if id.is_empty() || seen.insert(id.clone()) {
                    if let Ok(meter) = console.Activate::<IAudioMeterInformation>(CLSCTX_ALL, None) {
                        devices.push((id, console, meter));
                    }
                }
            }
            if let Ok(collection) = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) {
                if let Ok(count) = collection.GetCount() {
                    for i in 0..count.min(32) {
                        if let Ok(dev) = collection.Item(i) {
                            let id = device_id(&dev);
                            if !id.is_empty() && !seen.insert(id.clone()) {
                                continue;
                            }
                            if let Ok(meter) = dev.Activate::<IAudioMeterInformation>(CLSCTX_ALL, None)
                            {
                                devices.push((id, dev, meter));
                            }
                        }
                    }
                }
            }
        }

        (devices, comm_id)
    }

    fn count_active_sessions(devices: &[(String, IMMDevice, IAudioMeterInformation)]) -> u32 {
        let mut seen_sessions = HashSet::new();
        let mut count = 0u32;
        unsafe {
            for (_id, dev, _meter) in devices {
                let Ok(mgr) = dev.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else {
                    continue;
                };
                let Ok(ses_enum) = mgr.GetSessionEnumerator() else {
                    continue;
                };
                let Ok(n) = ses_enum.GetCount() else {
                    continue;
                };
                for idx in 0..n.min(64) {
                    let Ok(ctrl) = ses_enum.GetSession(idx) else {
                        continue;
                    };
                    if ctrl.GetState().ok() != Some(AudioSessionStateActive) {
                        continue;
                    }
                    let Ok(ctrl2) = ctrl.cast::<IAudioSessionControl2>() else {
                        count += 1;
                        continue;
                    };
                    if ctrl2.IsSystemSoundsSession() == S_OK {
                        continue;
                    }
                    let key = ctrl2
                        .GetSessionIdentifier()
                        .map(|p| PwstrGuard(p).to_string_lossy())
                        .ok()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| {
                            let pid = ctrl2.GetProcessId().unwrap_or(0);
                            format!("pid:{pid}:{idx}")
                        });
                    if seen_sessions.insert(key) {
                        count += 1;
                    }
                }
            }
        }
        count
    }

    pub(super) fn read_peak_inner() -> Option<f32> {
        let _com = init_com_mta()?;
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
            let (devices, _comm_id) = collect_render_devices(&enumerator);
            let mut max_peak = 0.0f32;
            for (_id, _dev, meter) in &devices {
                if let Some(p) = read_meter_peak(meter) {
                    if p > max_peak {
                        max_peak = p;
                    }
                }
            }
            Some(max_peak.clamp(0.0, 1.0))
        }
    }

    #[derive(Clone, Copy)]
    enum SampleKind {
        Float32,
        Int16,
        Int24Packed,
        Int24In32,
    }

    #[derive(Clone, Copy)]
    struct BiquadBandpass {
        b0: f32,
        b2: f32,
        a1: f32,
        a2: f32,
        x1: f32,
        x2: f32,
        y1: f32,
        y2: f32,
    }

    impl BiquadBandpass {
        fn new(center_hz: f32, q: f32, sample_rate: f32) -> Self {
            let w0 = 2.0 * std::f32::consts::PI * center_hz / sample_rate;
            let cos_w0 = w0.cos();
            let alpha = w0.sin() / (2.0 * q.max(0.1));
            let a0 = 1.0 + alpha;
            Self {
                b0: alpha / a0,
                b2: -alpha / a0,
                a1: (-2.0 * cos_w0) / a0,
                a2: (1.0 - alpha) / a0,
                x1: 0.0,
                x2: 0.0,
                y1: 0.0,
                y2: 0.0,
            }
        }

        fn process(&mut self, x: f32) -> f32 {
            let y = self.b0 * x + self.b2 * self.x2 - self.a1 * self.y1 - self.a2 * self.y2;
            self.x2 = self.x1;
            self.x1 = x;
            self.y2 = self.y1;
            self.y1 = if y.is_finite() { y } else { 0.0 };
            self.y1
        }
    }

    struct EnvelopeExtractor {
        src_rate: f64,
        resample_phase: f64,
        frame_buf: Vec<f32>,
        bands: [BiquadBandpass; 4],
    }

    impl EnvelopeExtractor {
        fn new(src_rate: u32) -> Self {
            let sr = TARGET_SR as f32;
            Self {
                src_rate: (src_rate.max(8_000)) as f64,
                resample_phase: 0.0,
                frame_buf: Vec::with_capacity(FRAME_SAMPLES_10MS),
                bands: [
                    BiquadBandpass::new(180.0, 0.80, sr),  // b0: ~80-300 Hz
                    BiquadBandpass::new(600.0, 0.85, sr),  // b1: ~300-1k Hz
                    BiquadBandpass::new(1800.0, 0.90, sr), // b2: ~1k-3k Hz
                    BiquadBandpass::new(4600.0, 1.15, sr), // b3: ~3k-7k Hz
                ],
            }
        }

        fn push_mono(&mut self, sample: f32, out: &mut Vec<[f32; 5]>) {
            let clean = if sample.is_finite() {
                sample.clamp(-1.0, 1.0)
            } else {
                0.0
            };
            self.resample_phase += TARGET_SR;
            while self.resample_phase >= self.src_rate {
                self.resample_phase -= self.src_rate;
                self.frame_buf.push(clean);
                if self.frame_buf.len() >= FRAME_SAMPLES_10MS {
                    let mut sq_total = 0.0f32;
                    let mut sq_bands = [0.0f32; 4];
                    for &s in &self.frame_buf {
                        sq_total += s * s;
                        for (idx, bp) in self.bands.iter_mut().enumerate() {
                            let y = bp.process(s);
                            sq_bands[idx] += y * y;
                        }
                    }
                    let inv_n = 1.0 / FRAME_SAMPLES_10MS as f32;
                    out.push([
                        (sq_total * inv_n).sqrt(),
                        (sq_bands[0] * inv_n).sqrt(),
                        (sq_bands[1] * inv_n).sqrt(),
                        (sq_bands[2] * inv_n).sqrt(),
                        (sq_bands[3] * inv_n).sqrt(),
                    ]);
                    self.frame_buf.clear();
                }
            }
        }
    }

    struct LoopbackCapture {
        client: IAudioClient,
        capture: IAudioCaptureClient,
        channels: usize,
        block_align: usize,
        sample_kind: SampleKind,
        extractor: EnvelopeExtractor,
    }

    impl Drop for LoopbackCapture {
        fn drop(&mut self) {
            unsafe {
                let _ = self.client.Stop();
            }
        }
    }

    impl LoopbackCapture {
        fn open(enumerator: &IMMDeviceEnumerator) -> Option<Self> {
            Self::open_role(enumerator, eConsole).or_else(|| Self::open_role(enumerator, eCommunications))
        }

        fn open_role(
            enumerator: &IMMDeviceEnumerator,
            role: windows::Win32::Media::Audio::ERole,
        ) -> Option<Self> {
            unsafe {
                let dev = enumerator
                    .GetDefaultAudioEndpoint(eRender, role)
                    .ok()?;
                let client: IAudioClient = dev.Activate(CLSCTX_ALL, None).ok()?;
                let pwfx_raw = client.GetMixFormat().ok()?;
                if pwfx_raw.is_null() {
                    return None;
                }
                let _wfx_guard = WfxGuard(pwfx_raw);
                let wfx = *pwfx_raw;
                let channels = (wfx.nChannels as usize).max(1);
                let bits = wfx.wBitsPerSample;
                let block_align = (wfx.nBlockAlign as usize).max(channels * ((bits as usize) / 8).max(2));
                let sample_rate = wfx.nSamplesPerSec;

                let sample_kind = if wfx.wFormatTag == WAVE_FORMAT_IEEE_FLOAT_TAG && bits == 32 {
                    SampleKind::Float32
                } else if wfx.wFormatTag == WAVE_FORMAT_PCM as u16 && bits == 16 {
                    SampleKind::Int16
                } else if wfx.wFormatTag == WAVE_FORMAT_PCM as u16 && bits == 24 {
                    SampleKind::Int24Packed
                } else if wfx.wFormatTag == WAVE_FORMAT_EXTENSIBLE_TAG
                    && (wfx.cbSize as usize) >= 22
                {
                    let ext = std::ptr::read_unaligned(pwfx_raw.cast::<WAVEFORMATEXTENSIBLE>());
                    let sub_format = ext.SubFormat;
                    if sub_format == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT && bits == 32 {
                        SampleKind::Float32
                    } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM && bits == 16 {
                        SampleKind::Int16
                    } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM && bits == 24 {
                        SampleKind::Int24Packed
                    } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM && bits == 32 {
                        SampleKind::Int24In32
                    } else {
                        return None;
                    }
                } else {
                    return None;
                };

                client
                    .Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        AUDCLNT_STREAMFLAGS_LOOPBACK,
                        HNS_BUFFER_200MS,
                        0,
                        pwfx_raw,
                        None,
                    )
                    .ok()?;
                let capture: IAudioCaptureClient = client.GetService().ok()?;
                client.Start().ok()?;

                Some(Self {
                    client,
                    capture,
                    channels,
                    block_align,
                    sample_kind,
                    extractor: EnvelopeExtractor::new(sample_rate),
                })
            }
        }

        fn drain(&mut self, out: &mut Vec<[f32; 5]>) -> bool {
            unsafe {
                let mut iterations = 0usize;
                loop {
                    if iterations >= 32 {
                        break;
                    }
                    iterations += 1;
                    let packet_frames = match self.capture.GetNextPacketSize() {
                        Ok(n) => n,
                        Err(_) => return false,
                    };
                    if packet_frames == 0 {
                        break;
                    }
                    let mut data_ptr: *mut u8 = std::ptr::null_mut();
                    let mut num_frames: u32 = 0;
                    let mut flags: u32 = 0;
                    if self
                        .capture
                        .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                        .is_err()
                    {
                        return false;
                    }

                    let silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data_ptr.is_null();
                    let frame_count = num_frames as usize;
                    if silent {
                        // Cap silent expansion per packet to avoid stalls on huge device buffers.
                        for _ in 0..frame_count.min(4800) {
                            self.extractor.push_mono(0.0, out);
                        }
                    } else {
                        let byte_len = frame_count.saturating_mul(self.block_align);
                        let bytes = std::slice::from_raw_parts(data_ptr, byte_len);
                        let inv_ch = 1.0 / self.channels as f32;
                        for f in 0..frame_count {
                            let base = f * self.block_align;
                            let mut sum = 0.0f32;
                            match self.sample_kind {
                                SampleKind::Float32 => {
                                    for ch in 0..self.channels {
                                        let off = base + ch * 4;
                                        if off + 4 <= bytes.len() {
                                            sum += f32::from_le_bytes([
                                                bytes[off],
                                                bytes[off + 1],
                                                bytes[off + 2],
                                                bytes[off + 3],
                                            ]);
                                        }
                                    }
                                }
                                SampleKind::Int16 => {
                                    for ch in 0..self.channels {
                                        let off = base + ch * 2;
                                        if off + 2 <= bytes.len() {
                                            let s = i16::from_le_bytes([bytes[off], bytes[off + 1]]);
                                            sum += s as f32 / 32768.0;
                                        }
                                    }
                                }
                                SampleKind::Int24Packed => {
                                    for ch in 0..self.channels {
                                        let off = base + ch * 3;
                                        if off + 3 <= bytes.len() {
                                            sum += super::pcm24_le_to_f32(
                                                bytes[off],
                                                bytes[off + 1],
                                                bytes[off + 2],
                                            );
                                        }
                                    }
                                }
                                SampleKind::Int24In32 => {
                                    for ch in 0..self.channels {
                                        let off = base + ch * 4;
                                        if off + 4 <= bytes.len() {
                                            let s = i32::from_le_bytes([
                                                bytes[off],
                                                bytes[off + 1],
                                                bytes[off + 2],
                                                bytes[off + 3],
                                            ]);
                                            sum += (s as f32 / 2_147_483_648.0).clamp(-1.0, 1.0);
                                        }
                                    }
                                }
                            }
                            self.extractor.push_mono(sum * inv_ch, out);
                        }
                    }

                    if self.capture.ReleaseBuffer(num_frames).is_err() {
                        return false;
                    }
                }
                true
            }
        }
    }

    pub(super) fn monitor_loop(stop: Arc<AtomicBool>) {
        let Some(_com) = init_com_mta() else {
            history_guard().loopback_active = false;
            return;
        };

        let mut enumerator: Option<IMMDeviceEnumerator> = unsafe {
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()
        };
        let mut devices: Vec<(String, IMMDevice, IAudioMeterInformation)> = Vec::new();
        let mut comm_id = String::new();
        let mut active_sessions = 0u32;
        let mut loopback: Option<LoopbackCapture> = None;
        let mut tick: u64 = 0;
        let mut next_loopback_retry_tick: u64 = 0;
        let mut drained_envs: Vec<[f32; 5]> = Vec::with_capacity(16);

        while !stop.load(Ordering::Acquire) {
            if enumerator.is_none() && tick % 100 == 0 {
                enumerator = unsafe {
                    CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()
                };
            }

            if let Some(ref enum_ref) = enumerator {
                if tick % 5 == 0 || devices.is_empty() {
                    let (new_devices, new_comm_id) = collect_render_devices(enum_ref);
                    devices = new_devices;
                    comm_id = new_comm_id;
                    active_sessions = count_active_sessions(&devices);
                }

                if loopback.is_none() && tick >= next_loopback_retry_tick {
                    loopback = LoopbackCapture::open(enum_ref);
                    if loopback.is_none() {
                        next_loopback_retry_tick = tick + 25; // retry every 500ms
                    }
                }
            }

            let mut max_peak = 0.0f32;
            let mut comm_peak = 0.0f32;
            let mut any_meter_err = false;
            for (id, _dev, meter) in &devices {
                match read_meter_peak(meter) {
                    Some(p) => {
                        if p > max_peak {
                            max_peak = p;
                        }
                        if !comm_id.is_empty() && *id == comm_id && p > comm_peak {
                            comm_peak = p;
                        }
                    }
                    None => {
                        any_meter_err = true;
                    }
                }
            }
            if any_meter_err {
                devices.clear();
            }

            drained_envs.clear();
            let mut lb_ok = false;
            if let Some(ref mut cap) = loopback {
                if cap.drain(&mut drained_envs) {
                    lb_ok = true;
                } else {
                    loopback = None;
                    next_loopback_retry_tick = tick + 25;
                }
            }

            let ts = now_ms();
            let comm_active = compute_comm_active(active_sessions, max_peak, comm_peak);
            {
                let mut hist = history_guard();
                hist.push_peak(PeakSample {
                    ts_ms: ts,
                    max_peak,
                    comm_peak,
                    comm_active,
                    active_sessions,
                });
                hist.loopback_active = lb_ok;
                let n = drained_envs.len();
                for (i, env) in drained_envs.iter().copied().enumerate() {
                    let frame_ts = ts.saturating_sub(((n - 1 - i) * 10) as u64);
                    hist.push_loopback(LoopbackFrame { ts_ms: frame_ts, env });
                }
            }

            tick = tick.wrapping_add(1);
            if stop.load(Ordering::Acquire) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }

        drop(loopback);
        history_guard().loopback_active = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_speech_envelope(
        frames: usize,
        seed: u64,
        syllable_len: usize,
        mod_freq: f32,
        mod_phase: f32,
    ) -> Vec<[f32; 5]> {
        let mut s = seed.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut next_u = || {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            ((s & 0xFFFF) as f32) / 65535.0
        };
        let mut env = Vec::with_capacity(frames);
        let mut syllable = 0.0f32;
        for i in 0..frames {
            if i % syllable_len == 0 {
                syllable = if next_u() > 0.3 { 0.04 + next_u() * 0.14 } else { 0.003 };
            }
            let total = (syllable * (0.6 + 0.4 * (i as f32 * mod_freq + mod_phase).sin().abs()))
                .clamp(0.001, 0.3);
            let b0 = total * (0.25 + 0.4 * next_u());
            let b1 = total * (0.35 + 0.45 * next_u());
            let b2 = total * (0.20 + 0.5 * next_u());
            let b3 = total * (0.05 + 0.35 * next_u());
            env.push([total, b0, b1, b2, b3]);
        }
        env
    }

    #[test]
    fn read_system_audio_peak_returns_finite_unit_range() {
        let peak = read_system_audio_peak();
        assert!(peak.is_finite(), "peak must be finite, got {peak}");
        assert!(
            (0.0..=1.0).contains(&peak),
            "peak must be within 0.0..=1.0, got {peak}"
        );
    }

    #[test]
    fn compute_envelope_correlation_detects_delayed_pc_echo_and_allows_independent_voice() {
        let loopback = synthetic_speech_envelope(200, 42, 9, 0.37, 0.0);
        let delay_frames = 7usize; // 70ms

        // Delayed, attenuated, lightly filtered PC echo
        let mut echo_mic = vec![[0.001, 0.0005, 0.0005, 0.0004, 0.0002]; 200];
        for i in delay_frames..200 {
            let src = loopback[i - delay_frames];
            echo_mic[i] = [
                src[0] * 0.42 + 0.001,
                src[1] * 0.35 + 0.0005,
                src[2] * 0.48 + 0.0004,
                src[3] * 0.38 + 0.0003,
                src[4] * 0.25 + 0.0002,
            ];
        }

        let (corr, lag_ms, lb_rms) =
            compute_envelope_correlation(&echo_mic, &loopback, DEFAULT_MAX_LAG_FRAMES);
        assert!(lb_rms > 0.008, "expected audible loopback rms, got {lb_rms}");
        assert!(corr > 0.75, "expected high echo correlation, got {corr}");
        assert!(
            (lag_ms as i32 - 70).abs() <= 20,
            "expected lag_ms near 70ms (±20ms), got {lag_ms}ms"
        );

        let independent_voice = synthetic_speech_envelope(200, 1337, 14, 0.19, 1.7);
        let (ind_corr, _ind_lag, _) =
            compute_envelope_correlation(&independent_voice, &loopback, DEFAULT_MAX_LAG_FRAMES);
        assert!(
            ind_corr < 0.25,
            "expected low correlation for independent voice, got {ind_corr}"
        );
    }

    #[test]
    fn silent_active_session_is_not_comm_active() {
        // Roblox/Chrome/Telegram holding a silent active WASAPI session.
        assert!(!compute_comm_active(3, 0.002, 0.0));
        assert!(!compute_comm_active(1, 0.03, 0.02));
        assert!(compute_comm_active(1, 0.08, 0.0));
        assert!(compute_comm_active(0, 0.05, 0.05));
        assert!(!compute_comm_active(0, 0.2, 0.0));
        assert!(!compute_comm_active(2, f32::NAN, f32::NAN));
    }

    #[test]
    fn quiet_room_noise_never_triggers_pc_audio_echo() {
        assert!(!is_echo_detected(0.006, 0.50, false));
        assert!(!is_echo_detected(0.009, 0.60, true));
        assert!(!is_echo_detected(0.012, 0.50, false));
        assert!(!is_echo_detected(0.02, 0.40, true));
        assert!(is_echo_detected(0.02, 0.60, false));
        assert!(is_echo_detected(0.012, 0.50, true));
        assert!(!is_echo_detected(f32::NAN, 0.9, true));
    }

    #[test]
    fn monitor_start_query_and_stop_lifecycle_is_safe() {
        ensure_monitor_running();
        ensure_monitor_running(); // idempotent
        std::thread::sleep(std::time::Duration::from_millis(60));
        let stats = query_window_audio_state(500);
        assert!(stats.instant_peak.is_finite() && (0.0..=1.0).contains(&stats.instant_peak));
        assert!(stats.window_max_peak.is_finite() && (0.0..=1.0).contains(&stats.window_max_peak));
        assert!(stats.window_p85_peak.is_finite() && (0.0..=1.0).contains(&stats.window_p85_peak));
        assert!(stats.comm_peak.is_finite() && (0.0..=1.0).contains(&stats.comm_peak));
        assert!(stats.loopback_window_rms.is_finite() && stats.loopback_window_rms >= 0.0);

        let eval = evaluate_mic_against_loopback(&[], 500);
        assert_eq!(eval.echo_corr, 0.0);
        assert!(!eval.echo_detected);

        let t0 = Instant::now();
        stop_background_monitor();
        stop_background_monitor(); // idempotent
        assert!(
            t0.elapsed().as_millis() < 250,
            "stop_background_monitor took too long: {:?}",
            t0.elapsed()
        );
    }

    #[test]
    fn detects_550ms_delayed_echo_and_decodes_24bit_pcm() {
        assert_eq!(DEFAULT_MAX_LAG_FRAMES, 90);
        let loopback = synthetic_speech_envelope(240, 99, 8, 0.31, 0.2);
        let delay_frames = 55usize; // 550ms
        let mut echo_mic = vec![[0.001, 0.0005, 0.0005, 0.0004, 0.0002]; 240];
        for i in delay_frames..240 {
            let src = loopback[i - delay_frames];
            echo_mic[i] = [
                src[0] * 0.45 + 0.001,
                src[1] * 0.40 + 0.0005,
                src[2] * 0.50 + 0.0004,
                src[3] * 0.35 + 0.0003,
                src[4] * 0.30 + 0.0002,
            ];
        }
        let (corr, lag_ms, lb_rms) =
            compute_envelope_correlation(&echo_mic, &loopback, DEFAULT_MAX_LAG_FRAMES);
        assert!(lb_rms > 0.01);
        assert!(corr > 0.75, "expected high 550ms lag correlation, got {corr}");
        assert!(
            (lag_ms as i32 - 550).abs() <= 20,
            "expected lag_ms near 550ms (±20ms), got {lag_ms}ms"
        );

        assert!((pcm24_le_to_f32(0x00, 0x00, 0x40) - 0.5).abs() < 1e-5);
        assert!((pcm24_le_to_f32(0x00, 0x00, 0x80) - (-1.0)).abs() < 1e-5);
        assert!((pcm24_le_to_f32(0x00, 0x00, 0x00)).abs() < 1e-5);
    }
}
