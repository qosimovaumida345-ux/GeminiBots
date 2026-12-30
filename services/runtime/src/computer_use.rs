use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

tokio::task_local! {
    static FOREGROUND_INPUT_LEASE: Arc<tokio::sync::OwnedMutexGuard<()>>;
    static DESKTOP_ACTION_AGENT: String;
}

pub(crate) fn spawn_foreground_worker<F, T>(work: F) -> tokio::task::JoinHandle<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let lease = FOREGROUND_INPUT_LEASE.try_with(Arc::clone).ok();
    tokio::task::spawn_blocking(move || {
        // A dropped caller can cancel its async wait while the worker still releases keys/buttons.
        let _lease = lease;
        work()
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct AnnotationShape {
    pub kind: String, // "spotlight" | "circle" | "box" | "arrow" | "callout" | "step_badge" | "caption"
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub x2: i32,
    pub y2: i32,
    pub label: String,
    pub color: String,
    pub ttl_ms: u64,
    pub created_at_ms: u64,
    pub step_number: Option<u32>,
}

pub fn normalize_annotation_kind(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "spotlight" | "highlight" | "dim" => "spotlight",
        "circle" | "ring" | "oval" => "circle",
        "arrow" | "pointer" => "arrow",
        "callout" | "tooltip" | "bubble" => "callout",
        "step_badge" | "step" | "badge" => "step_badge",
        "caption" | "text" => "caption",
        _ => "box",
    }
}

pub fn is_annotation_expired(ann: &AnnotationShape, now_ms: u64) -> bool {
    ann.ttl_ms > 0 && ann.created_at_ms > 0 && now_ms >= ann.created_at_ms.saturating_add(ann.ttl_ms)
}

impl Serialize for AnnotationShape {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let norm_kind = normalize_annotation_kind(&self.kind);
        let mut st = serializer.serialize_struct("AnnotationShape", 15)?;
        st.serialize_field("kind", norm_kind)?;
        st.serialize_field("shape", norm_kind)?;
        st.serialize_field("x", &self.x)?;
        st.serialize_field("y", &self.y)?;
        st.serialize_field("w", &self.width)?;
        st.serialize_field("width", &self.width)?;
        st.serialize_field("h", &self.height)?;
        st.serialize_field("height", &self.height)?;
        st.serialize_field("x2", &self.x2)?;
        st.serialize_field("to_x", &self.x2)?;
        st.serialize_field("y2", &self.y2)?;
        st.serialize_field("to_y", &self.y2)?;
        st.serialize_field("label", &self.label)?;
        st.serialize_field("color", &self.color)?;
        st.serialize_field("ttl_ms", &self.ttl_ms)?;
        st.serialize_field("created_at_ms", &self.created_at_ms)?;
        st.serialize_field("step_number", &self.step_number)?;
        st.end()
    }
}

impl<'de> Deserialize<'de> for AnnotationShape {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct AnnotationShapeWire {
            #[serde(default)]
            kind: Option<String>,
            #[serde(default)]
            shape: Option<String>,
            #[serde(default)]
            x: i32,
            #[serde(default)]
            y: i32,
            #[serde(default)]
            w: Option<i32>,
            #[serde(default)]
            width: Option<i32>,
            #[serde(default)]
            h: Option<i32>,
            #[serde(default)]
            height: Option<i32>,
            #[serde(default)]
            x2: Option<i32>,
            #[serde(default)]
            to_x: Option<i32>,
            #[serde(default)]
            y2: Option<i32>,
            #[serde(default)]
            to_y: Option<i32>,
            #[serde(default)]
            label: String,
            #[serde(default)]
            color: String,
            #[serde(default = "default_annotation_ttl_ms")]
            ttl_ms: u64,
            #[serde(default)]
            created_at_ms: u64,
            #[serde(default)]
            step_number: Option<u32>,
        }
        let wire = AnnotationShapeWire::deserialize(deserializer)?;
        let raw_kind = wire
            .kind
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| wire.shape.as_deref().filter(|s| !s.trim().is_empty()))
            .unwrap_or("box");
        let color = if wire.color.trim().is_empty() {
            "#00f0ff".to_string()
        } else {
            wire.color
        };
        Ok(Self {
            kind: normalize_annotation_kind(raw_kind).to_string(),
            x: wire.x,
            y: wire.y,
            width: wire.w.or(wire.width).unwrap_or(0),
            height: wire.h.or(wire.height).unwrap_or(0),
            x2: wire.x2.or(wire.to_x).unwrap_or(0),
            y2: wire.y2.or(wire.to_y).unwrap_or(0),
            label: wire.label,
            color,
            ttl_ms: if wire.ttl_ms == 0 {
                default_annotation_ttl_ms()
            } else {
                wire.ttl_ms
            },
            created_at_ms: wire.created_at_ms,
            step_number: wire.step_number,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OverlayCaption {
    pub id: String,
    pub text: String,
    pub duration_ms: u64,
    pub created_at_ms: u64,
    pub tone: String,
}

pub const CAPTION_MIN_MS: u64 = 3_000;
pub const CAPTION_MAX_MS: u64 = 12_000;
pub const CAPTION_DYNAMIC_MIN_MS: u64 = 5_000;
pub const CAPTION_DYNAMIC_MAX_MS: u64 = 10_000;

/// Clamps explicit durations to `3000..=12000` ms, or dynamically scales `5000..=10000` ms by text length.
pub fn compute_caption_duration_ms(text: &str, requested_ms: Option<u64>) -> u64 {
    match requested_ms {
        Some(ms) if ms > 0 => ms.clamp(CAPTION_MIN_MS, CAPTION_MAX_MS),
        _ => {
            let chars = text.trim().chars().count() as u64;
            CAPTION_DYNAMIC_MIN_MS
                .saturating_add(chars.saturating_mul(45))
                .clamp(CAPTION_DYNAMIC_MIN_MS, CAPTION_DYNAMIC_MAX_MS)
        }
    }
}

pub fn normalize_caption_tone(tone: &str) -> &'static str {
    match tone.trim().to_ascii_lowercase().as_str() {
        "action" | "working" => "action",
        "warning" | "warn" => "warning",
        "success" | "ok" | "done" => "success",
        "error" | "danger" => "error",
        _ => "info",
    }
}

pub fn is_caption_expired(caption: &OverlayCaption, now_ms: u64) -> bool {
    now_ms >= caption.created_at_ms.saturating_add(caption.duration_ms.max(1))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SteerInstruction {
    pub id: String,
    pub message: String,
    pub source: String, // "voice" | "text"
    #[serde(default)]
    pub run_id: Option<String>,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CursorMotionProfile {
    pub speed: &'static str,
    pub duration_ms: u64,
    pub steps: u32,
}

pub fn cursor_motion_profile(speed: &str) -> CursorMotionProfile {
    match normalize_cursor_speed(speed) {
        "deliberate" => CursorMotionProfile {
            speed: "deliberate",
            duration_ms: 360,
            steps: 24,
        },
        "instant" => CursorMotionProfile {
            speed: "instant",
            duration_ms: 0,
            steps: 1,
        },
        _ => CursorMotionProfile {
            speed: "guided",
            duration_ms: 210,
            steps: 15,
        },
    }
}

/// Cubic ease-out easing curve: `1 - (1 - t)^3`.
pub fn ease_out_cubic(t: f64) -> f64 {
    let c = t.clamp(0.0, 1.0);
    let inv = 1.0 - c;
    1.0 - inv * inv * inv
}

/// Evaluates a 2D cubic Bezier curve at parameter `u` in `0.0..=1.0`.
pub fn eval_cubic_bezier_point(
    p0: (f64, f64),
    p1: (f64, f64),
    p2: (f64, f64),
    p3: (f64, f64),
    u: f64,
) -> (f64, f64) {
    let t = u.clamp(0.0, 1.0);
    let inv = 1.0 - t;
    let inv2 = inv * inv;
    let t2 = t * t;
    let w0 = inv2 * inv;
    let w1 = 3.0 * inv2 * t;
    let w2 = 3.0 * inv * t2;
    let w3 = t2 * t;
    (
        w0 * p0.0 + w1 * p1.0 + w2 * p2.0 + w3 * p3.0,
        w0 * p0.1 + w1 * p1.1 + w2 * p2.1 + w3 * p3.1,
    )
}

/// Generates a curved cubic-Bezier path with ease-out timing from `start` to `end`.
pub fn compute_cubic_bezier_cursor_path(
    start: (i32, i32),
    end: (i32, i32),
    steps: u32,
) -> Vec<(i32, i32)> {
    if steps <= 1 || start == end {
        return vec![end];
    }
    let dx = (end.0 - start.0) as f64;
    let dy = (end.1 - start.1) as f64;
    let dist = (dx * dx + dy * dy).sqrt();
    if dist < 2.0 {
        return vec![end];
    }
    let nx = -dy / dist;
    let ny = dx / dist;
    let arc = (dist * 0.14).clamp(6.0, 64.0);
    let sign = if (dx * 0.5 + dy) >= 0.0 { 1.0 } else { -1.0 };
    let p0 = (start.0 as f64, start.1 as f64);
    let p3 = (end.0 as f64, end.1 as f64);
    let p1 = (
        p0.0 + dx * 0.30 + nx * arc * sign,
        p0.1 + dy * 0.30 + ny * arc * sign,
    );
    let p2 = (
        p0.0 + dx * 0.72 + nx * (arc * 0.45) * sign,
        p0.1 + dy * 0.72 + ny * (arc * 0.45) * sign,
    );
    let mut out = Vec::with_capacity(steps as usize);
    for i in 1..=steps {
        if i == steps {
            out.push(end);
        } else {
            let eased = ease_out_cubic((i as f64) / (steps as f64));
            let (bx, by) = eval_cubic_bezier_point(p0, p1, p2, p3, eased);
            out.push((bx.round() as i32, by.round() as i32));
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorMoveOutcome {
    Completed {
        steps_run: usize,
        final_pos: (i32, i32),
    },
    Interrupted {
        reason: &'static str, // "takeover" | "abort" | "steer"
        steps_run: usize,
        stopped_pos: (i32, i32),
    },
}

/// Checks drift against both previous sent point and target point so async OS pointer updates don't false-trigger takeover.
pub fn is_step_cursor_drift_takeover(
    prev_sent: (i32, i32),
    target_step: (i32, i32),
    actual: (i32, i32),
    threshold_px: i32,
) -> bool {
    detect_physical_mouse_takeover(prev_sent, actual, threshold_px)
        && detect_physical_mouse_takeover(target_step, actual, threshold_px)
}

/// Runs interpolation steps checking abort, steer_pending, and physical takeover BEFORE every step.
pub fn run_cursor_interpolation_steps<FT, FE>(
    path: &[(i32, i32)],
    step_sleep_ms: u64,
    abort_flag: Option<&AtomicBool>,
    steer_pending: Option<&AtomicBool>,
    mut check_takeover: FT,
    mut emit_step: FE,
) -> Result<CursorMoveOutcome>
where
    FT: FnMut(usize, (i32, i32)) -> bool,
    FE: FnMut(usize, (i32, i32)) -> Result<()>,
{
    let total = path.len();
    if total == 0 {
        return Ok(CursorMoveOutcome::Completed {
            steps_run: 0,
            final_pos: (0, 0),
        });
    }
    let sleep_cap = step_sleep_ms.min(15);
    let started = std::time::Instant::now();
    let mut last_pos = path[0];
    for (idx, &pos) in path.iter().enumerate() {
        if abort_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
            return Ok(CursorMoveOutcome::Interrupted {
                reason: "abort",
                steps_run: idx,
                stopped_pos: last_pos,
            });
        }
        if steer_pending.is_some_and(|f| f.load(Ordering::Acquire)) {
            return Ok(CursorMoveOutcome::Interrupted {
                reason: "steer",
                steps_run: idx,
                stopped_pos: last_pos,
            });
        }
        if check_takeover(idx, pos) {
            return Ok(CursorMoveOutcome::Interrupted {
                reason: "takeover",
                steps_run: idx,
                stopped_pos: last_pos,
            });
        }
        emit_step(idx, pos)?;
        last_pos = pos;
        if idx + 1 < total && sleep_cap > 0 {
            let deadline = std::time::Duration::from_millis(sleep_cap * (idx + 1) as u64);
            std::thread::sleep(deadline.saturating_sub(started.elapsed()));
        }
    }
    Ok(CursorMoveOutcome::Completed {
        steps_run: total,
        final_pos: last_pos,
    })
}

pub fn is_uia_ref_token(s: &str) -> bool {
    let norm = crate::skydive_native::normalize_uia_ref_id(s);
    if let Some(rest) = norm.strip_prefix('e') {
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit())
    } else {
        false
    }
}

fn default_annotation_ttl_ms() -> u64 {
    3500
}

fn default_cursor_speed() -> String {
    "guided".into()
}

pub const TAKEOVER_PAUSED_PREFIX: &str = "Paused: user took over physical mouse/keyboard";
pub const UIPI_BLOCKED_MSG: &str =
    "Blocked by Windows UIPI (elevated window): focus a non-elevated window or retry via UIA";
pub const VERIFY_LUMA_DIFF_THRESHOLD: f32 = 0.008;

/// Normalizes Skydive cursor speed supporting 3 modes (`deliberate`, `guided` default, `instant`).
pub fn normalize_cursor_speed(speed: &str) -> &'static str {
    match speed.trim().to_ascii_lowercase().as_str() {
        "deliberate" | "slow" => "deliberate",
        "default" | "guided" | "normal" => "guided",
        "fastest" | "instant" | "fast" => "instant",
        _ => "guided",
    }
}

/// Computes `out_w / phys_w` scale factor keeping image-space to screen-space conversions synchronized.
pub fn compute_frame_capture_scale(out_w: u32, phys_w: u32) -> f64 {
    if phys_w > 0 && out_w > 0 {
        (out_w as f64) / (phys_w as f64)
    } else {
        1.0
    }
}

/// Evaluates whether a desktop action produced a real observable effect.
pub fn evaluate_post_action_verification(
    luma_diff: f32,
    hwnd_changed: bool,
    title_changed: bool,
    uia_value_changed: bool,
) -> (bool, &'static str, &'static str) {
    if uia_value_changed {
        (true, "uia", "verified_uia_change")
    } else if hwnd_changed || title_changed {
        (true, "window_change", "verified_window_change")
    } else if luma_diff >= VERIFY_LUMA_DIFF_THRESHOLD {
        (true, "luma_diff", "verified_visual_change")
    } else {
        (false, "luma_diff", "no_visual_change")
    }
}

pub fn is_uipi_error_message(msg: &str) -> bool {
    let low = msg.to_ascii_lowercase();
    low.contains("uipi") || low.contains("error_access_denied")
}

pub fn is_mutating_desktop_action(action: &str) -> bool {
    matches!(
        action,
        "click"
            | "double_click"
            | "right_click"
            | "drag"
            | "type_text"
            | "set_text"
            | "press_key"
            | "hotkey"
            | "scroll"
            | "glide_scroll"
            | "launch_app"
            | "open_url"
            | "search_web"
    )
}

/// Computes normalized mean absolute luma difference (0.0..=1.0) between two 16x16 grids.
pub fn compute_frame_luma_diff(a: &[u8; 256], b: &[u8; 256]) -> f32 {
    let total: u32 = a
        .iter()
        .zip(b.iter())
        .map(|(&x, &y)| (x as i32 - y as i32).unsigned_abs())
        .sum();
    (total as f32) / (256.0 * 255.0)
}

/// Samples a 16x16 BT.601 luma fingerprint from RGBA pixel data for fast change detection.
pub fn compute_luma_grid_16x16_rgba(rgba: &[u8], width: u32, height: u32) -> [u8; 256] {
    let grid = compute_luma_grid_rgba(rgba, width, height, 16, 16);
    let mut fixed = [0u8; 256];
    for (dst, src) in fixed.iter_mut().zip(grid.iter()) {
        *dst = *src;
    }
    fixed
}

/// Samples a WxH BT.601 luma fingerprint from RGBA pixel data for perceptual frame diffing.
pub fn compute_luma_grid_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
    grid_w: usize,
    grid_h: usize,
) -> Vec<u8> {
    let total_cells = grid_w.max(1) * grid_h.max(1);
    let mut grid = vec![0u8; total_cells];
    if width == 0 || height == 0 || rgba.len() < 4 || grid_w == 0 || grid_h == 0 {
        return grid;
    }
    let gw = grid_w as u32;
    let gh = grid_h as u32;
    for gy in 0..gh {
        let py = ((gy * 2 + 1) * height) / (gh * 2);
        for gx in 0..gw {
            let px = ((gx * 2 + 1) * width) / (gw * 2);
            let idx = ((py.min(height - 1) * width + px.min(width - 1)) as usize) * 4;
            if idx + 2 < rgba.len() {
                let r = rgba[idx] as u32;
                let g = rgba[idx + 1] as u32;
                let b = rgba[idx + 2] as u32;
                grid[(gy * gw + gx) as usize] = ((77 * r + 150 * g + 29 * b) >> 8) as u8;
            }
        }
    }
    grid
}

/// Samples a crisp 48x30 (1,440-cell) Skydive perceptual luma signature from RGBA pixels.
pub fn compute_luma_grid_48x30_rgba(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
    compute_luma_grid_rgba(rgba, width, height, 48, 30)
}

pub const DHASH_DEDUP_MAX_HAMMING: u32 = 2;

/// Computes a 64-bit horizontal difference perceptual hash (dHash) from a 9x8 BT.601 luma sample.
pub fn compute_dhash_8x8_rgba(rgba: &[u8], width: u32, height: u32) -> u64 {
    if width == 0 || height == 0 || rgba.len() < 4 {
        return 0;
    }
    let luma = compute_luma_grid_rgba(rgba, width, height, 9, 8);
    let mut hash = 0u64;
    for y in 0..8usize {
        let row = y * 9;
        for x in 0..8usize {
            if luma[row + x] > luma[row + x + 1] {
                hash |= 1u64 << (y * 8 + x);
            }
        }
    }
    hash
}

pub fn dhash_hamming_distance(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// UIA-first + 8x8 dHash frame dedup decision for skipping redundant Vision API calls.
pub fn should_skip_vision_request(
    uia_verified: bool,
    prev_hwnd: isize,
    cur_hwnd: isize,
    prev_dhash: Option<u64>,
    cur_dhash: u64,
    max_hamming: u32,
) -> (bool, &'static str) {
    if uia_verified {
        return (true, "uia_verified");
    }
    if let Some(prev) = prev_dhash {
        if prev_hwnd == cur_hwnd && dhash_hamming_distance(prev, cur_dhash) <= max_hamming {
            return (true, "dhash_unchanged");
        }
    }
    (false, "frame_changed")
}

/// Computes normalized mean absolute luma difference (0.0..=1.0) across equal-sized luma grids.
pub fn compute_grid_diff(a: &[u8], b: &[u8]) -> f32 {
    let n = a.len().min(b.len());
    if n == 0 {
        return 1.0;
    }
    let total: u32 = a[..n]
        .iter()
        .zip(b[..n].iter())
        .map(|(&x, &y)| (x as i32 - y as i32).unsigned_abs())
        .sum();
    (total as f32) / ((n as f32) * 255.0)
}

/// Computes localized luma diff around a normalized `(norm_x, norm_y)` point, ignoring outer UI noise.
pub fn compute_localized_target_diff(
    a: &[u8],
    b: &[u8],
    grid_w: usize,
    grid_h: usize,
    norm_x: f32,
    norm_y: f32,
    radius_cells: usize,
) -> f32 {
    if grid_w == 0 || grid_h == 0 || a.len() < grid_w * grid_h || b.len() < grid_w * grid_h {
        return compute_grid_diff(a, b);
    }
    let cx = (norm_x.clamp(0.0, 1.0) * (grid_w.saturating_sub(1) as f32)).round() as isize;
    let cy = (norm_y.clamp(0.0, 1.0) * (grid_h.saturating_sub(1) as f32)).round() as isize;
    let r = radius_cells.max(1) as isize;
    let mut sum = 0u32;
    let mut count = 0u32;
    for dy in -r..=r {
        let yy = cy + dy;
        if yy < 0 || yy >= grid_h as isize {
            continue;
        }
        for dx in -r..=r {
            let xx = cx + dx;
            if xx < 0 || xx >= grid_w as isize {
                continue;
            }
            let idx = (yy as usize) * grid_w + (xx as usize);
            sum += (a[idx] as i32 - b[idx] as i32).unsigned_abs();
            count += 1;
        }
    }
    if count == 0 {
        return 0.0;
    }
    (sum as f32) / ((count as f32) * 255.0)
}

/// Encodes an RGBA frame into a compact, vision-ready JPEG data URI (downscaled to `max_width`).
pub fn encode_rgba_to_skydive_jpeg_data_url(
    rgba: &[u8],
    width: u32,
    height: u32,
    max_width: u32,
    quality: u8,
) -> Result<(String, u32, u32, usize)> {
    if width == 0 || height == 0 || rgba.len() < (width as usize) * (height as usize) * 4 {
        return Err(anyhow!("Invalid RGBA buffer dimensions {width}x{height}"));
    }
    let (rgb, out_w, out_h) = if max_width > 0 && width > max_width {
        let scale = max_width as f64 / (width as f64);
        let new_h = ((height as f64) * scale).round().max(1.0) as u32;
        let out_w = max_width;
        let out_h = new_h;
        let mut rgb = Vec::with_capacity((out_w as usize) * (out_h as usize) * 3);
        let max_x = (width - 1) as usize;
        let max_y = (height - 1) as usize;
        let stride = (width as usize) * 4;
        let mut x_tab = Vec::with_capacity(out_w as usize);
        for ox in 0..(out_w as usize) {
            let fx = if out_w > 1 {
                (ox as u64) * ((max_x as u64) * 256) / ((out_w as u64) - 1)
            } else {
                0
            };
            let x0 = ((fx >> 8) as usize).min(max_x);
            let x1 = (x0 + 1).min(max_x);
            let wx = (fx & 0xFF) as u32;
            let inv_wx = 256 - wx;
            x_tab.push((x0 * 4, x1 * 4, inv_wx, wx));
        }
        for oy in 0..(out_h as usize) {
            let fy = if out_h > 1 {
                (oy as u64) * ((max_y as u64) * 256) / ((out_h as u64) - 1)
            } else {
                0
            };
            let y0 = ((fy >> 8) as usize).min(max_y);
            let y1 = (y0 + 1).min(max_y);
            let wy = (fy & 0xFF) as u32;
            let inv_wy = 256 - wy;
            let row0 = y0 * stride;
            let row1 = y1 * stride;
            for &(ox0, ox1, inv_wx, wx) in &x_tab {
                let w00 = inv_wx * inv_wy;
                let w10 = wx * inv_wy;
                let w01 = inv_wx * wy;
                let w11 = wx * wy;
                let i00 = row0 + ox0;
                let i10 = row0 + ox1;
                let i01 = row1 + ox0;
                let i11 = row1 + ox1;
                for c in 0..3 {
                    let val = (rgba[i00 + c] as u32) * w00
                        + (rgba[i10 + c] as u32) * w10
                        + (rgba[i01 + c] as u32) * w01
                        + (rgba[i11 + c] as u32) * w11;
                    rgb.push(((val + 32768) >> 16) as u8);
                }
            }
        }
        (rgb, out_w, out_h)
    } else {
        let pixel_count = (width as usize) * (height as usize);
        let mut rgb = Vec::with_capacity(pixel_count * 3);
        for px in rgba[..(pixel_count * 4)].chunks_exact(4) {
            rgb.push(px[0]);
            rgb.push(px[1]);
            rgb.push(px[2]);
        }
        (rgb, width, height)
    };
    let mut jpeg_bytes = Vec::with_capacity(32_768);
    {
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(
            &mut jpeg_bytes,
            quality.clamp(35, 95),
        );
        encoder.encode(&rgb, out_w, out_h, image::ExtendedColorType::Rgb8)?;
    }
    let len = jpeg_bytes.len();
    let data_url = format!("data:image/jpeg;base64,{}", B64.encode(&jpeg_bytes));
    Ok((data_url, out_w, out_h, len))
}

/// Deterministic zero-LLM local reflex parser for instant Skydive voice/text imperatives (EN/UZ/RU).
pub fn parse_local_skydive_reflex_command(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    let lower_clean = lower.trim_end_matches(&['.', '!', '?'][..]).trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return None;
    }
    // Never short-circuit multi-clause / complex requests
    if lower_clean.contains(" and ")
        || lower_clean.contains(" then ")
        || lower_clean.contains(" va ")
        || lower_clean.contains(" keyin ")
        || lower_clean.contains(" и ")
        || lower_clean.contains(';')
        || lower_clean.contains(',')
    {
        return None;
    }
    match lower_clean {
        "stop scrolling" | "stop glide" | "freeze" | "hold on" | "stop" | "to'xta" | "toxta" | "stop!" | "стоп" => {
            return Some(json!({ "action": "stop_glide" }));
        }
        "keep scrolling" | "keep scrolling down" | "scroll continuously" | "pastga tushishda davom et" => {
            return Some(json!({ "action": "glide_scroll", "direction": "down", "step_clicks": 260, "interval_ms": 110 }));
        }
        "keep scrolling up" | "tepaga chiqishda davom et" => {
            return Some(json!({ "action": "glide_scroll", "direction": "up", "step_clicks": 260, "interval_ms": 110 }));
        }
        "scroll down" | "page down" | "pastga tush" | "pastga aylantir" | "вниз" | "прокрути вниз" => {
            return Some(json!({ "action": "scroll", "desktop": true, "delta_y": 540, "skip_screenshot": true }));
        }
        "scroll up" | "page up" | "tepaga chiq" | "tepaga aylantir" | "вверх" | "прокрути вверх" => {
            return Some(json!({ "action": "scroll", "desktop": true, "delta_y": -540, "skip_screenshot": true }));
        }
        "press enter" | "hit enter" | "enter" | "enter bos" | "нажми enter" => {
            return Some(json!({ "action": "press_key", "key": "Enter", "skip_screenshot": true }));
        }
        "press escape" | "press esc" | "escape" | "esc" | "escape bos" => {
            return Some(json!({ "action": "press_key", "key": "Escape", "skip_screenshot": true }));
        }
        "next tab" | "keyingi tab" | "следующая вкладка" => {
            return Some(json!({ "action": "hotkey", "keys": ["ctrl", "Tab"], "skip_screenshot": true }));
        }
        "prev tab" | "previous tab" | "oldingi tab" | "предыдущая вкладка" => {
            return Some(json!({ "action": "hotkey", "keys": ["ctrl", "shift", "Tab"], "skip_screenshot": true }));
        }
        "go back" | "back" | "orqaga" | "назад" => {
            return Some(json!({ "action": "hotkey", "keys": ["alt", "Left"], "skip_screenshot": true }));
        }
        "reload page" | "refresh page" | "reload" | "yangila" | "обнови" => {
            return Some(json!({ "action": "hotkey", "keys": ["ctrl", "r"], "skip_screenshot": true }));
        }
        "copy" | "nusxa ol" | "скопируй" => {
            return Some(json!({ "action": "hotkey", "keys": ["ctrl", "c"], "skip_screenshot": true }));
        }
        "paste" | "joylashtir" | "вставь" => {
            return Some(json!({ "action": "hotkey", "keys": ["ctrl", "v"], "skip_screenshot": true }));
        }
        "minimize" | "minimize window" | "oynani kichraytir" | "сверни окно" => {
            return Some(json!({ "action": "hotkey", "keys": ["win", "Down"], "skip_screenshot": true }));
        }
        "close window" | "close tab" | "yop" | "закрыть" => {
            return Some(json!({ "action": "hotkey", "keys": ["ctrl", "w"], "skip_screenshot": true }));
        }
        "flashlight on" | "turn on flashlight" | "fonarni yoq" | "fonar yoq" | "включи фонарик" => {
            return Some(json!({ "reflex_target": "phone", "op": "device_control", "action": "torch", "enabled": true }));
        }
        "flashlight off" | "turn off flashlight" | "fonarni ochir" | "fonarni o'chir" | "fonar o'chir" | "выключи фонарик" => {
            return Some(json!({ "reflex_target": "phone", "op": "device_control", "action": "torch", "enabled": false }));
        }
        "phone battery" | "check phone battery" | "telefon zaryadi" | "zaryadka necha foiz" | "заряд телефона" => {
            return Some(json!({ "reflex_target": "phone", "op": "status" }));
        }
        _ => {}
    }
    if let Some(app_q) = lower_clean
        .strip_prefix("open ")
        .or_else(|| lower_clean.strip_prefix("launch "))
        .or_else(|| lower_clean.strip_prefix("start "))
        .or_else(|| lower_clean.strip_prefix("открой "))
        .or_else(|| lower_clean.strip_suffix(" ni och"))
        .or_else(|| lower_clean.strip_suffix("ni och"))
    {
        let clean_app = app_q.trim();
        let word_cnt = clean_app.split_whitespace().count();
        if !clean_app.is_empty()
            && !clean_app.contains("http")
            && !clean_app.contains('.')
            && !clean_app.contains("tab")
            && !clean_app.contains("url")
            && word_cnt <= 2
            && !matches!(clean_app, "it" | "this" | "that" | "phone" | "screen" | "telefon")
        {
            return Some(json!({ "action": "launch_app", "app": clean_app, "skip_screenshot": true }));
        }
    }
    None
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkydiveFrameSnapshot {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub jpeg_bytes: usize,
    pub luma_diff: f32,
    pub frame_changed: bool,
    pub window_title: String,
    pub hwnd: isize,
    pub captured_at: String,
    #[serde(default)]
    pub frame_seq: u64,
    #[serde(default)]
    pub origin_x: i32,
    #[serde(default)]
    pub origin_y: i32,
    #[serde(default = "default_capture_scale")]
    pub capture_scale: f64,
    #[serde(default)]
    pub source_width: u32,
    #[serde(default)]
    pub source_height: u32,
    #[serde(default)]
    pub dhash: u64,
}

/// Returns true when physical cursor drifted further than `threshold_px` from expected agent cursor.
pub fn detect_physical_mouse_takeover(
    expected: (i32, i32),
    actual: (i32, i32),
    threshold_px: i32,
) -> bool {
    let dx = (actual.0 - expected.0) as i64;
    let dy = (actual.1 - expected.1) as i64;
    let thresh = threshold_px.max(8) as i64;
    (dx * dx + dy * dy) > (thresh * thresh)
}

#[derive(Debug, Clone, Default)]
pub struct LiveFrameCache {
    pub luma_grid: Option<[u8; 256]>,
    pub data_url: Option<String>,
    pub width: u32,
    pub height: u32,
    pub captured_at: Option<std::time::Instant>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentCursorEntry {
    pub agent_id: String,
    pub agent_name: String,
    pub color: String,
    pub x: i32,
    pub y: i32,
    pub action: String,
    pub click_at_ms: u64,
    #[serde(default)]
    pub label: String,
    pub updated_at_ms: u64,
}

pub fn resolve_agent_cursor_color(agent_name: &str) -> String {
    let lower = agent_name.trim().to_ascii_lowercase();
    if lower.contains("spark") {
        return "#00E5A0".to_string();
    }
    if lower.contains("planner") || lower.contains("koordinator") || lower.contains("coord") {
        return "#8B5CF6".to_string();
    }
    if lower.contains("executor") || lower.contains("builder") {
        return "#3B82F6".to_string();
    }
    if lower.contains("reviewer") || lower.contains("qa") {
        return "#F59E0B".to_string();
    }
    if lower.contains("researcher") {
        return "#EC4899".to_string();
    }
    if lower.contains("releaser") {
        return "#14B8A6".to_string();
    }
    if lower.contains("deepdive") || lower.contains("skydive") {
        return "#10B981".to_string();
    }
    const PALETTE: &[&str] = &[
        "#06B6D4", "#F97316", "#A855F7", "#22C55E", "#EF4444", "#EAB308", "#6366F1", "#EC4899",
    ];
    let mut hash: u32 = 2166136261;
    for b in lower.bytes() {
        hash ^= b as u32;
        hash = hash.wrapping_mul(16777619);
    }
    PALETTE[(hash as usize) % PALETTE.len()].to_string()
}

fn upsert_agent_cursor_vec(
    cursors: &mut Vec<AgentCursorEntry>,
    agent_name: &str,
    x: i32,
    y: i32,
    action: &str,
    label: &str,
    now_ms: u64,
) {
    let clean_name = if agent_name.trim().is_empty() {
        "Gemini"
    } else {
        agent_name.trim()
    };
    let agent_id = clean_name
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let id = if agent_id.is_empty() { "gemini".into() } else { agent_id };
    cursors.retain(|c| now_ms.saturating_sub(c.updated_at_ms) <= 10_000);
    let is_click = matches!(action, "click" | "right_click" | "double_click");
    if let Some(existing) = cursors.iter_mut().find(|c| c.agent_id == id) {
        existing.agent_name = clean_name.to_string();
        existing.color = resolve_agent_cursor_color(clean_name);
        existing.x = x;
        existing.y = y;
        existing.action = action.to_string();
        if is_click {
            existing.click_at_ms = now_ms;
        }
        existing.label = label.chars().take(48).collect();
        existing.updated_at_ms = now_ms;
    } else {
        cursors.push(AgentCursorEntry {
            agent_id: id,
            agent_name: clean_name.to_string(),
            color: resolve_agent_cursor_color(clean_name),
            x,
            y,
            action: action.to_string(),
            click_at_ms: if is_click { now_ms } else { 0 },
            label: label.chars().take(48).collect(),
            updated_at_ms: now_ms,
        });
        if cursors.len() > 8 {
            let drain = cursors.len() - 8;
            cursors.drain(0..drain);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotComputerState {
    pub active: bool,
    pub mode: String,          // "win32_desktop" | "browser"
    pub phase: String,         // "idle" | "planning" | "executing" | "verifying" | "done" | "error"
    pub glow_mode: String,     // "none" | "blue"
    pub desktop_name: String,  // "Windows Desktop" | "Default" | "GeminiBotsDesktop"
    pub visible_in_ui: bool,
    pub active_window_title: String,
    pub active_url: String,
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub screen_cursor_x: i32,
    pub screen_cursor_y: i32,
    #[serde(default)]
    pub capture_origin_x: i32,
    #[serde(default)]
    pub capture_origin_y: i32,
    #[serde(default = "default_capture_scale")]
    pub capture_scale: f64,
    #[serde(default = "default_capture_coord_space")]
    pub capture_coord_space: String,
    #[serde(default)]
    pub click_at_ms: u64,
    pub cursor_action: String, // "idle" | "move" | "click" | "type" | "key" | "scroll" | "plan"
    pub action_badge: String,
    pub active_bot_name: String,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub mon_x: i32,
    #[serde(default)]
    pub mon_y: i32,
    #[serde(default = "default_mon_w")]
    pub mon_width: u32,
    #[serde(default = "default_mon_h")]
    pub mon_height: u32,
    #[serde(default = "default_mon_scale")]
    pub mon_scale: f64,
    pub screenshot_data_url: Option<String>,
    pub accessibility_summary: String,
    pub verified_text: Option<String>,
    pub verification_ok: Option<bool>,
    #[serde(default)]
    pub last_error: Option<String>,
    pub recent_actions: Vec<String>,
    pub updated_at: String,
    #[serde(default = "default_cursor_speed")]
    pub cursor_speed: String,
    #[serde(default)]
    pub paused_by_user_takeover: bool,
    #[serde(default)]
    pub annotations: Vec<AnnotationShape>,
    #[serde(default)]
    pub skydive_live: bool,
    #[serde(default)]
    pub stream_fps: f32,
    #[serde(default)]
    pub last_frame_kb: u32,
    #[serde(default)]
    pub frames_suppressed: u64,
    #[serde(default)]
    pub voice_hold_active: bool,
    #[serde(default)]
    pub gliding: bool,
    #[serde(default)]
    pub last_capture_ms: u64,
    #[serde(default)]
    pub last_action_ms: u64,
    #[serde(default)]
    pub active_gear: String,
    #[serde(default)]
    pub speculative_target_x: Option<i32>,
    #[serde(default)]
    pub speculative_target_y: Option<i32>,
    #[serde(default)]
    pub live_transcript: Option<String>,
    #[serde(default)]
    pub frame_seq: u64,
    #[serde(default)]
    pub uipi_blocked: bool,
    #[serde(default)]
    pub notice_kind: Option<String>,
    #[serde(default)]
    pub notice_message: Option<String>,
    #[serde(default)]
    pub verification_mode: Option<String>,
    #[serde(default)]
    pub abort_requested: bool,
    #[serde(default)]
    pub steer_pending: bool,
    #[serde(default)]
    pub pending_steer_count: usize,
    #[serde(default)]
    pub caption: Option<OverlayCaption>,
    #[serde(default)]
    pub captions: Vec<OverlayCaption>,
    #[serde(default)]
    pub last_dhash: u64,
    #[serde(default)]
    pub vision_skipped: bool,
    #[serde(default)]
    pub agent_cursors: Vec<AgentCursorEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BotComputerOverlayState {
    pub active: bool,
    pub mode: String,
    pub phase: String,
    pub glow_mode: String,
    pub target_window: String,
    pub action_summary: String,
    pub cursor_x: i32,
    pub cursor_y: i32,
    pub screen_cursor_x: i32,
    pub screen_cursor_y: i32,
    pub capture_origin_x: i32,
    pub capture_origin_y: i32,
    pub capture_scale: f64,
    #[serde(default)]
    pub click_at_ms: u64,
    pub cursor_action: String,
    pub updated_at: String,
    pub active_bot: String,
    pub last_error: Option<String>,
    pub verification_ok: Option<bool>,
    #[serde(default = "default_cursor_speed")]
    pub cursor_speed: String,
    #[serde(default)]
    pub paused_by_user_takeover: bool,
    #[serde(default)]
    pub annotations: Vec<AnnotationShape>,
    #[serde(default)]
    pub skydive_live: bool,
    #[serde(default)]
    pub stream_fps: f32,
    #[serde(default)]
    pub last_frame_kb: u32,
    #[serde(default)]
    pub frames_suppressed: u64,
    #[serde(default)]
    pub voice_hold_active: bool,
    #[serde(default)]
    pub gliding: bool,
    #[serde(default)]
    pub last_capture_ms: u64,
    #[serde(default)]
    pub last_action_ms: u64,
    #[serde(default)]
    pub active_gear: String,
    #[serde(default)]
    pub speculative_target_x: Option<i32>,
    #[serde(default)]
    pub speculative_target_y: Option<i32>,
    #[serde(default)]
    pub live_transcript: Option<String>,
    #[serde(default)]
    pub frame_seq: u64,
    #[serde(default)]
    pub uipi_blocked: bool,
    #[serde(default)]
    pub notice_kind: Option<String>,
    #[serde(default)]
    pub notice_message: Option<String>,
    #[serde(default)]
    pub verification_mode: Option<String>,
    #[serde(default)]
    pub abort_requested: bool,
    #[serde(default)]
    pub steer_pending: bool,
    #[serde(default)]
    pub pending_steer_count: usize,
    #[serde(default)]
    pub caption: Option<OverlayCaption>,
    #[serde(default)]
    pub captions: Vec<OverlayCaption>,
    #[serde(default)]
    pub agent_cursors: Vec<AgentCursorEntry>,
}

impl From<&BotComputerState> for BotComputerOverlayState {
    fn from(s: &BotComputerState) -> Self {
        let now_ms = now_epoch_ms();
        let live_annotations: Vec<AnnotationShape> = s
            .annotations
            .iter()
            .filter(|a| !is_annotation_expired(a, now_ms))
            .cloned()
            .collect();
        let live_captions: Vec<OverlayCaption> = s
            .captions
            .iter()
            .filter(|c| !is_caption_expired(c, now_ms))
            .cloned()
            .collect();
        let active_caption = live_captions
            .last()
            .cloned()
            .or_else(|| s.caption.clone().filter(|c| !is_caption_expired(c, now_ms)));
        Self {
            active: s.active,
            mode: s.mode.clone(),
            phase: s.phase.clone(),
            glow_mode: s.glow_mode.clone(),
            target_window: s.active_window_title.clone(),
            action_summary: s.action_badge.clone(),
            cursor_x: s.cursor_x,
            cursor_y: s.cursor_y,
            screen_cursor_x: s.screen_cursor_x,
            screen_cursor_y: s.screen_cursor_y,
            capture_origin_x: s.capture_origin_x,
            capture_origin_y: s.capture_origin_y,
            capture_scale: if s.capture_scale > 0.0 {
                s.capture_scale
            } else {
                1.0
            },
            click_at_ms: s.click_at_ms,
            cursor_action: s.cursor_action.clone(),
            updated_at: s.updated_at.clone(),
            active_bot: s.active_bot_name.clone(),
            last_error: s.last_error.clone(),
            verification_ok: s.verification_ok,
            cursor_speed: s.cursor_speed.clone(),
            paused_by_user_takeover: s.paused_by_user_takeover,
            annotations: live_annotations,
            skydive_live: s.skydive_live,
            stream_fps: s.stream_fps,
            last_frame_kb: s.last_frame_kb,
            frames_suppressed: s.frames_suppressed,
            voice_hold_active: s.voice_hold_active,
            gliding: s.gliding,
            last_capture_ms: s.last_capture_ms,
            last_action_ms: s.last_action_ms,
            active_gear: s.active_gear.clone(),
            speculative_target_x: s.speculative_target_x,
            speculative_target_y: s.speculative_target_y,
            live_transcript: s.live_transcript.clone(),
            frame_seq: s.frame_seq,
            uipi_blocked: s.uipi_blocked,
            notice_kind: s.notice_kind.clone(),
            notice_message: s.notice_message.clone(),
            verification_mode: s.verification_mode.clone(),
            abort_requested: s.abort_requested,
            steer_pending: s.steer_pending,
            pending_steer_count: s.pending_steer_count,
            caption: active_caption,
            captions: live_captions,
            agent_cursors: s
                .agent_cursors
                .iter()
                .filter(|c| now_ms.saturating_sub(c.updated_at_ms) <= 10_000)
                .cloned()
                .collect(),
        }
    }
}

fn default_mon_w() -> u32 {
    1920
}
fn default_mon_h() -> u32 {
    1080
}
fn default_mon_scale() -> f64 {
    1.0
}
fn default_capture_scale() -> f64 {
    1.0
}
fn default_capture_coord_space() -> String {
    "screen".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UiaCacheKey {
    pub hwnd: isize,
    pub window_title: String,
    pub window_rect_sig: (i32, i32, i32, i32),
    pub selector: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct UiaBoundingRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[derive(Debug, Clone)]
pub struct UiaCachedEntry {
    pub cx: i32,
    pub cy: i32,
    pub bounding_rect: UiaBoundingRect,
    pub matched_name: String,
    pub cached_at: std::time::Instant,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct UiaCacheStats {
    pub hits: u64,
    pub misses: u64,
    pub invalidations: u64,
    pub entries: usize,
}

#[derive(Debug)]
pub struct UiaCoordCache {
    entries: std::collections::HashMap<UiaCacheKey, UiaCachedEntry>,
    hits: u64,
    misses: u64,
    invalidations: u64,
    ttl: std::time::Duration,
}

impl Default for UiaCoordCache {
    fn default() -> Self {
        Self::new()
    }
}

impl UiaCoordCache {
    pub fn new() -> Self {
        Self::with_ttl(std::time::Duration::from_secs(30))
    }

    pub fn with_ttl(ttl: std::time::Duration) -> Self {
        Self {
            entries: std::collections::HashMap::new(),
            hits: 0,
            misses: 0,
            invalidations: 0,
            ttl,
        }
    }

    pub fn normalize_selector(selector: &str) -> String {
        selector.trim().to_ascii_lowercase()
    }

    pub fn lookup(
        &mut self,
        hwnd: isize,
        window_title: &str,
        rect_sig: (i32, i32, i32, i32),
        selector: &str,
    ) -> Option<UiaCachedEntry> {
        let context_changed = self.entries.keys().any(|k| {
            k.hwnd == hwnd && (k.window_title != window_title || k.window_rect_sig != rect_sig)
        });
        if context_changed {
            self.invalidate_hwnd(hwnd);
            self.misses += 1;
            return None;
        }

        let norm_sel = Self::normalize_selector(selector);
        if norm_sel.is_empty() {
            self.misses += 1;
            return None;
        }
        let key = UiaCacheKey {
            hwnd,
            window_title: window_title.to_string(),
            window_rect_sig: rect_sig,
            selector: norm_sel,
        };
        if let Some(entry) = self.entries.get(&key) {
            if entry.cached_at.elapsed() <= self.ttl {
                self.hits += 1;
                return Some(entry.clone());
            }
            self.entries.remove(&key);
            self.invalidations += 1;
        }
        self.misses += 1;
        None
    }

    pub fn insert(&mut self, mut key: UiaCacheKey, entry: UiaCachedEntry) {
        if entry.bounding_rect.right <= entry.bounding_rect.left
            || entry.bounding_rect.bottom <= entry.bounding_rect.top
            || (entry.cx <= 0 && entry.cy <= 0)
        {
            return;
        }
        key.selector = Self::normalize_selector(&key.selector);
        if key.selector.is_empty() {
            return;
        }
        if self.entries.len() >= 256 && !self.entries.contains_key(&key) {
            self.entries.clear();
            self.invalidations += 1;
        }
        self.entries.insert(key, entry);
    }

    pub fn invalidate_hwnd(&mut self, hwnd: isize) -> usize {
        let before = self.entries.len();
        self.entries.retain(|k, _| k.hwnd != hwnd);
        let removed = before.saturating_sub(self.entries.len());
        self.invalidations += removed as u64;
        removed
    }

    pub fn update_title_preserving_bounds(
        &mut self,
        hwnd: isize,
        old_title: &str,
        new_title: &str,
        rect_sig: (i32, i32, i32, i32),
    ) {
        if old_title == new_title || new_title.trim().is_empty() {
            return;
        }
        let matching_keys: Vec<UiaCacheKey> = self
            .entries
            .keys()
            .filter(|k| k.hwnd == hwnd && k.window_title == old_title && k.window_rect_sig == rect_sig)
            .cloned()
            .collect();
        for key in matching_keys {
            if let Some(entry) = self.entries.remove(&key) {
                let mut next_key = key;
                next_key.window_title = new_title.to_string();
                self.entries.insert(next_key, entry);
            }
        }
    }

    pub fn invalidate_all(&mut self) -> usize {
        let removed = self.entries.len();
        self.entries.clear();
        self.invalidations += removed as u64;
        removed
    }

    pub fn stats(&self) -> UiaCacheStats {
        UiaCacheStats {
            hits: self.hits,
            misses: self.misses,
            invalidations: self.invalidations,
            entries: self.entries.len(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchStepResult {
    pub index: usize,
    pub action: String,
    pub ok: bool,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComputerBatchOutcome {
    pub ok: bool,
    pub total_steps: usize,
    pub completed_steps: usize,
    pub stopped_on_error: bool,
    #[serde(default)]
    pub batch_jumped: bool,
    #[serde(default)]
    pub jump_reason: Option<String>,
    #[serde(default)]
    pub steered: bool,
    #[serde(default)]
    pub steer_instructions: Vec<SteerInstruction>,
    pub steps: Vec<BatchStepResult>,
    pub final_state: BotComputerState,
    pub uia_cache: UiaCacheStats,
    pub batch_cache_hits: u64,
    pub batch_cache_misses: u64,
    pub batch_cache_invalidations: u64,
}

impl Default for BotComputerState {
    fn default() -> Self {
        Self {
            active: false,
            mode: "win32_desktop".into(),
            phase: "idle".into(),
            glow_mode: "none".into(),
            desktop_name: "Windows Desktop".into(),
            visible_in_ui: true,
            active_window_title: "Windows Desktop (Ready)".into(),
            active_url: "about:blank".into(),
            cursor_x: 640,
            cursor_y: 380,
            screen_cursor_x: 640,
            screen_cursor_y: 380,
            capture_origin_x: 0,
            capture_origin_y: 0,
            capture_scale: 1.0,
            capture_coord_space: "screen".into(),
            click_at_ms: 0,
            cursor_action: "idle".into(),
            action_badge: String::new(),
            active_bot_name: "Gemini".into(),
            width: 1280,
            height: 760,
            mon_x: 0,
            mon_y: 0,
            mon_width: 1920,
            mon_height: 1080,
            mon_scale: 1.0,
            screenshot_data_url: None,
            accessibility_summary: String::new(),
            verified_text: None,
            verification_ok: None,
            last_error: None,
            recent_actions: Vec::new(),
            updated_at: Utc::now().to_rfc3339(),
            cursor_speed: "guided".into(),
            paused_by_user_takeover: false,
            annotations: Vec::new(),
            skydive_live: false,
            stream_fps: 0.0,
            last_frame_kb: 0,
            frames_suppressed: 0,
            voice_hold_active: false,
            gliding: false,
            last_capture_ms: 0,
            last_action_ms: 0,
            active_gear: "fast".into(),
            speculative_target_x: None,
            speculative_target_y: None,
            live_transcript: None,
            frame_seq: 0,
            uipi_blocked: false,
            notice_kind: None,
            notice_message: None,
            verification_mode: None,
            abort_requested: false,
            steer_pending: false,
            pending_steer_count: 0,
            caption: None,
            captions: Vec::new(),
            last_dhash: 0,
            vision_skipped: false,
            agent_cursors: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredApp {
    pub name: String,
    pub kind: String,
    pub launch_target: String,
    pub args: Option<String>,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisibleWindowInfo {
    pub hwnd: isize,
    pub pid: u32,
    pub process_name: String,
    pub title: String,
    pub class_name: String,
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
    pub width: i32,
    pub height: i32,
    pub mon_x: i32,
    pub mon_y: i32,
    pub mon_width: u32,
    pub mon_height: u32,
    pub mon_scale: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScreenCaptureResult {
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub mon_x: i32,
    pub mon_y: i32,
    pub mon_width: u32,
    pub mon_height: u32,
    pub mon_scale: f64,
    #[serde(default)]
    pub capture_origin_x: i32,
    #[serde(default)]
    pub capture_origin_y: i32,
    #[serde(default = "default_capture_scale")]
    pub capture_scale: f64,
    pub window_title: String,
    pub hwnd: Option<isize>,
}

#[derive(Debug, Clone)]
struct CdpWsHandle {
    ws_url: String,
}

impl CdpWsHandle {
    fn new(ws_url: String) -> Self {
        Self { ws_url }
    }

    async fn close(&self) {
        // Persistent connection lifecycle is managed centrally by browser_cdp::PersistentCdpConn
    }

    async fn send_command(&self, method: &str, params: Value) -> Result<Value> {
        crate::browser_cdp::cdp_call(&self.ws_url, method, params).await
    }
}

#[derive(Debug, Clone)]
struct CdpSessionState {
    port: u16,
    pid: u32,
    ws_url: String,
    ws_pool: CdpWsHandle,
    #[allow(dead_code)]
    browser_exe: String,
    profile_dir: PathBuf,
    is_ephemeral: bool,
    window_hwnd: Option<isize>,
}

#[derive(Clone)]
struct PreActionNotifier {
    state: Arc<Mutex<BotComputerState>>,
    state_seq: Arc<AtomicU64>,
    overlay_watch_tx: tokio::sync::watch::Sender<u64>,
    overlay_bcast_tx: tokio::sync::broadcast::Sender<BotComputerOverlayState>,
    abort_flag: Arc<AtomicBool>,
    steer_pending: Arc<AtomicBool>,
    last_agent_cursor: Arc<Mutex<Option<(i32, i32, std::time::Instant)>>>,
    agent: Option<String>,
}

impl PreActionNotifier {
    fn cursor_speed(&self) -> String {
        self.state
            .lock()
            .map(|s| normalize_cursor_speed(&s.cursor_speed).to_string())
            .unwrap_or_else(|_| "guided".into())
    }

    fn record_agent_cursor_pos(&self, sx: i32, sy: i32) {
        if let Ok(mut guard) = self.last_agent_cursor.lock() {
            *guard = Some((sx, sy, std::time::Instant::now()));
        }
    }

    #[allow(dead_code)]
    fn mark_takeover_paused(&self, _msg: &str) {
        // Legacy takeover-pause blocking is disabled; active user drag is checked per-action via GetAsyncKeyState.
        let _ = self.state.lock().map(|mut s| {
            s.paused_by_user_takeover = false;
        });
    }

    fn emit_cursor_step(
        &self,
        screen_cursor_x: i32,
        screen_cursor_y: i32,
        capture_origin_x: i32,
        capture_origin_y: i32,
        capture_scale: f64,
        target_window: Option<&str>,
        cursor_action: &str,
    ) {
        let sc = if capture_scale > 0.0 {
            capture_scale
        } else {
            1.0
        };
        let cursor_x = (((screen_cursor_x - capture_origin_x).max(0) as f64) * sc).round() as i32;
        let cursor_y = (((screen_cursor_y - capture_origin_y).max(0) as f64) * sc).round() as i32;
        let updated = if let Ok(mut s) = self.state.lock() {
            s.cursor_x = cursor_x;
            s.cursor_y = cursor_y;
            s.screen_cursor_x = screen_cursor_x;
            s.screen_cursor_y = screen_cursor_y;
            s.capture_origin_x = capture_origin_x;
            s.capture_origin_y = capture_origin_y;
            s.capture_scale = sc;
            if let Some(t) = target_window {
                if !t.is_empty() {
                    s.active_window_title = t.to_string();
                }
            }
            if matches!(cursor_action, "click" | "right_click" | "double_click") {
                s.click_at_ms = now_epoch_ms();
            }
            s.cursor_action = cursor_action.to_string();
            if let Some(agent) = &self.agent {
                upsert_agent_cursor_vec(
                    &mut s.agent_cursors,
                    agent,
                    screen_cursor_x,
                    screen_cursor_y,
                    cursor_action,
                    cursor_action,
                    now_epoch_ms(),
                );
            }
            s.updated_at = Utc::now().to_rfc3339();
            Some(BotComputerOverlayState::from(&*s))
        } else {
            None
        };
        if let Some(st) = updated {
            let seq = self.state_seq.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = self.overlay_watch_tx.send(seq);
            let _ = self.overlay_bcast_tx.send(st);
        }
    }

    fn emit_pre_action_move(
        &self,
        cursor_x: i32,
        cursor_y: i32,
        screen_cursor_x: i32,
        screen_cursor_y: i32,
        capture_origin_x: i32,
        capture_origin_y: i32,
        capture_scale: f64,
        target_window: Option<&str>,
    ) {
        let updated = if let Ok(mut s) = self.state.lock() {
            s.cursor_x = cursor_x;
            s.cursor_y = cursor_y;
            s.screen_cursor_x = screen_cursor_x;
            s.screen_cursor_y = screen_cursor_y;
            s.capture_origin_x = capture_origin_x;
            s.capture_origin_y = capture_origin_y;
            if capture_scale > 0.0 {
                s.capture_scale = capture_scale;
            }
            if let Some(t) = target_window {
                if !t.is_empty() {
                    s.active_window_title = t.to_string();
                }
            }
            s.cursor_action = "move".into();
            s.updated_at = Utc::now().to_rfc3339();
            Some(BotComputerOverlayState::from(&*s))
        } else {
            None
        };
        if let Some(st) = updated {
            let seq = self.state_seq.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = self.overlay_watch_tx.send(seq);
            let _ = self.overlay_bcast_tx.send(st);
        }
    }
}

struct RawCaptureFrame {
    rgba: Vec<u8>,
    width: u32,
    height: u32,
    origin_x: i32,
    origin_y: i32,
    hwnd: isize,
    window_title: String,
    capture_ms: u64,
    backend: &'static str,
}

enum CaptureWorkerJob {
    GrabRaw {
        hwnd_opt: Option<isize>,
        cursor_opt: Option<(i32, i32)>,
        tx: std::sync::mpsc::Sender<Result<RawCaptureFrame>>,
    },
    EncodeRgba {
        rgba: Vec<u8>,
        width: u32,
        height: u32,
        max_width: u32,
        quality: u8,
        tx: std::sync::mpsc::Sender<Result<(String, u32, u32, usize, u64)>>,
    },
}

struct SkydiveFeedRuntime {
    ring: Mutex<VecDeque<SkydiveFrameSnapshot>>,
    last_luma: Mutex<Option<(isize, Vec<u8>, std::time::Instant)>>,
    last_dhash: Mutex<Option<(isize, u64)>>,
    streaming: AtomicBool,
    stream_gen: AtomicU64,
    frame_seq: AtomicU64,
    abort_requested: Arc<AtomicBool>,
    frames_captured: AtomicU64,
    frames_suppressed: AtomicU64,
    vision_skips: AtomicU64,
    dhash_dedup_hits: AtomicU64,
    uia_vision_skips: AtomicU64,
    last_activity_ms: AtomicU64,
    voice_hold_until_ms: AtomicU64,
    glide_cancel: AtomicBool,
    gliding: AtomicBool,
    hook_guard: Mutex<Option<Arc<crate::skydive_native::TakeoverHookGuard>>>,
    capture_worker_tx: Mutex<Option<std::sync::mpsc::Sender<CaptureWorkerJob>>>,
}

impl Default for SkydiveFeedRuntime {
    fn default() -> Self {
        Self {
            ring: Mutex::new(VecDeque::with_capacity(8)),
            last_luma: Mutex::new(None),
            last_dhash: Mutex::new(None),
            streaming: AtomicBool::new(false),
            stream_gen: AtomicU64::new(0),
            frame_seq: AtomicU64::new(0),
            abort_requested: Arc::new(AtomicBool::new(false)),
            frames_captured: AtomicU64::new(0),
            frames_suppressed: AtomicU64::new(0),
            vision_skips: AtomicU64::new(0),
            dhash_dedup_hits: AtomicU64::new(0),
            uia_vision_skips: AtomicU64::new(0),
            last_activity_ms: AtomicU64::new(now_epoch_ms()),
            voice_hold_until_ms: AtomicU64::new(0),
            glide_cancel: AtomicBool::new(false),
            gliding: AtomicBool::new(false),
            hook_guard: Mutex::new(None),
            capture_worker_tx: Mutex::new(None),
        }
    }
}

impl SkydiveFeedRuntime {
    fn get_or_spawn_capture_worker(&self) -> std::sync::mpsc::Sender<CaptureWorkerJob> {
        let mut guard = self.capture_worker_tx.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref tx) = *guard {
            return tx.clone();
        }
        let (tx, rx) = std::sync::mpsc::channel::<CaptureWorkerJob>();
        let _ = std::thread::Builder::new()
            .name("skydive-capture-worker".into())
            .spawn(move || {
                let mut native_cap = crate::skydive_native::PersistentNativeCapture::new();
                while let Ok(job) = rx.recv() {
                    match job {
                        CaptureWorkerJob::GrabRaw {
                            hwnd_opt,
                            cursor_opt,
                            tx: reply,
                        } => {
                            let t0 = std::time::Instant::now();
                            let res = if hwnd_opt.is_none() {
                                if let Some((rgba, w, h, ox, oy, cap_ms, backend)) =
                                    native_cap.try_fast_screen_grab_rgba(cursor_opt)
                                {
                                    let (fg_hwnd, fg_title) =
                                        crate::skydive_native::get_foreground_window_meta();
                                    Ok(RawCaptureFrame {
                                        rgba,
                                        width: w,
                                        height: h,
                                        origin_x: ox,
                                        origin_y: oy,
                                        hwnd: fg_hwnd,
                                        window_title: fg_title,
                                        capture_ms: cap_ms,
                                        backend,
                                    })
                                } else {
                                    capture_fast_raw_rgba_cross_platform(hwnd_opt, cursor_opt).map(
                                        |(rgba, w, h, ch, wt)| {
                                            let (vx, vy, _, _) =
                                                crate::skydive_native::get_virtual_desktop_bounds();
                                            RawCaptureFrame {
                                                rgba,
                                                width: w,
                                                height: h,
                                                origin_x: vx,
                                                origin_y: vy,
                                                hwnd: ch,
                                                window_title: wt,
                                                capture_ms: t0.elapsed().as_millis() as u64,
                                                backend: "gdi_dib",
                                            }
                                        },
                                    )
                                }
                            } else {
                                capture_fast_raw_rgba_cross_platform(hwnd_opt, cursor_opt).map(
                                    |(rgba, w, h, ch, wt)| {
                                        let (ox, oy) = (0, 0);
                                        RawCaptureFrame {
                                            rgba,
                                            width: w,
                                            height: h,
                                            origin_x: ox,
                                            origin_y: oy,
                                            hwnd: ch,
                                            window_title: wt,
                                            capture_ms: t0.elapsed().as_millis() as u64,
                                            backend: "win_print",
                                        }
                                    },
                                )
                            };
                            let _ = reply.send(res);
                        }
                        CaptureWorkerJob::EncodeRgba {
                            rgba,
                            width,
                            height,
                            max_width,
                            quality,
                            tx: reply,
                        } => {
                            let enc = if let Some((url, ow, oh, len, ems, _)) =
                                native_cap.encode_rgba_fast(&rgba, width, height, max_width, quality)
                            {
                                Ok((url, ow, oh, len, ems))
                            } else {
                                let t0 = std::time::Instant::now();
                                encode_rgba_to_skydive_jpeg_data_url(
                                    &rgba, width, height, max_width, quality,
                                )
                                .map(|(u, ow, oh, l)| (u, ow, oh, l, t0.elapsed().as_millis() as u64))
                            };
                            let _ = reply.send(enc);
                        }
                    }
                }
            });
        *guard = Some(tx.clone());
        tx
    }
}

pub struct BotDesktopManager {
    _runtime_dir: PathBuf,
    state: Arc<Mutex<BotComputerState>>,
    state_seq: Arc<AtomicU64>,
    overlay_watch_tx: tokio::sync::watch::Sender<u64>,
    overlay_bcast_tx: tokio::sync::broadcast::Sender<BotComputerOverlayState>,
    cdp_session: tokio::sync::Mutex<Option<CdpSessionState>>,
    win32_pids: Arc<Mutex<Vec<u32>>>,
    target_hwnd: Arc<Mutex<Option<isize>>>,
    target_meta: Arc<Mutex<Option<(u32, String)>>>,
    uia_cache: Arc<Mutex<UiaCoordCache>>,
    last_agent_cursor: Arc<Mutex<Option<(i32, i32, std::time::Instant)>>>,
    frame_cache: Arc<Mutex<LiveFrameCache>>,
    skydive: Arc<SkydiveFeedRuntime>,
    last_uia_refs: Arc<Mutex<Vec<crate::skydive_native::UiaElementRef>>>,
    last_uia_markdown: Arc<Mutex<String>>,
    pub steer_pending: Arc<AtomicBool>,
    steer_queue: Arc<Mutex<VecDeque<SteerInstruction>>>,
    pub(crate) controlling_run: Arc<Mutex<Option<String>>>,
    desktop_action_lock: Arc<tokio::sync::Mutex<()>>,
}

impl BotDesktopManager {
    pub fn new(runtime_dir: PathBuf) -> Self {
        let (overlay_watch_tx, _) = tokio::sync::watch::channel(0u64);
        let (overlay_bcast_tx, _) = tokio::sync::broadcast::channel(64);
        Self {
            _runtime_dir: runtime_dir,
            state: Arc::new(Mutex::new(BotComputerState::default())),
            state_seq: Arc::new(AtomicU64::new(0)),
            overlay_watch_tx,
            overlay_bcast_tx,
            cdp_session: tokio::sync::Mutex::new(None),
            win32_pids: Arc::new(Mutex::new(Vec::new())),
            target_hwnd: Arc::new(Mutex::new(None)),
            target_meta: Arc::new(Mutex::new(None)),
            uia_cache: Arc::new(Mutex::new(UiaCoordCache::new())),
            last_agent_cursor: Arc::new(Mutex::new(None)),
            frame_cache: Arc::new(Mutex::new(LiveFrameCache::default())),
            skydive: Arc::new(SkydiveFeedRuntime::default()),
            last_uia_refs: Arc::new(Mutex::new(Vec::new())),
            last_uia_markdown: Arc::new(Mutex::new(String::new())),
            steer_pending: Arc::new(AtomicBool::new(false)),
            controlling_run: Arc::new(Mutex::new(None)),
            desktop_action_lock: Arc::new(tokio::sync::Mutex::new(())),
            steer_queue: Arc::new(Mutex::new(VecDeque::with_capacity(16))),
        }
    }

    pub fn controls_desktop(&self, id: &str) -> bool {
        self.controlling_run.lock().is_ok_and(|owner| owner.as_deref() == Some(id))
    }

    pub fn is_steer_pending(&self) -> bool {
        self.steer_pending.load(Ordering::Acquire)
    }

    /// Enqueues a non-blocking mid-task redirect instruction (voice or text) and signals active
    /// Bezier cursor interpolation and `execute_batch()` to stop stale clicks immediately without erroring.
    pub fn enqueue_steer(
        &self,
        message: impl Into<String>,
        source: &str,
        run_id: Option<String>,
    ) -> SteerInstruction {
        let msg = message.into().trim().to_string();
        let src = if source.trim().eq_ignore_ascii_case("voice") {
            "voice".to_string()
        } else {
            "text".to_string()
        };
        let item = SteerInstruction {
            id: format!("steer_{}", uuid::Uuid::new_v4().simple()),
            message: msg.clone(),
            source: src.clone(),
            run_id,
            created_at_ms: now_epoch_ms(),
        };
        let mut q = self.steer_queue.lock().unwrap_or_else(|e| e.into_inner());
        let queue_len = {
            if q.len() >= 32 {
                q.pop_front();
            }
            q.push_back(item.clone());
            q.len()
        };
        self.steer_pending.store(true, Ordering::SeqCst);
        self.skydive.glide_cancel.store(true, Ordering::SeqCst);
        self.skydive.gliding.store(false, Ordering::SeqCst);
        // Clear any legacy voice hold so steering pivots immediately instead of stalling.
        self.skydive.voice_hold_until_ms.store(0, Ordering::SeqCst);
        self.touch_skydive_activity();
        let short_msg: String = msg.chars().take(72).collect();
        self.update_state(|s| {
            s.steer_pending = true;
            s.pending_steer_count = queue_len;
            s.gliding = false;
            s.voice_hold_active = false;
            if src == "voice" && !msg.is_empty() {
                s.live_transcript = Some(msg.clone());
            }
            s.notice_kind = Some("steer_queued".into());
            s.notice_message = Some(format!("Redirecting: {short_msg}"));
            if s.active {
                s.action_badge = "Pivoting to new instruction".into();
            }
        });
        item
    }

    pub fn peek_pending_steers(&self) -> Vec<SteerInstruction> {
        self.steer_queue
            .lock()
            .map(|q| q.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn drain_pending_steers(&self) -> Vec<SteerInstruction> {
        let mut q = self.steer_queue.lock().unwrap_or_else(|e| e.into_inner());
        let items = q.drain(..).collect();
        self.steer_pending.store(false, Ordering::SeqCst);
        self.update_state(|s| {
            s.steer_pending = false;
            s.pending_steer_count = 0;
            if s.notice_kind.as_deref() == Some("steer_queued") {
                s.notice_kind = None;
                s.notice_message = None;
            }
        });
        items
    }

    /// Evaluates whether a redundant Vision API call can be skipped via UIA verification or 8x8 dHash.
    pub fn should_skip_vision_for_frame(
        &self,
        uia_verified: bool,
        cur_hwnd: isize,
        cur_dhash: u64,
    ) -> (bool, &'static str) {
        let prev = self.skydive.last_dhash.lock().ok().and_then(|g| *g);
        let (prev_hwnd, prev_dhash) = match prev {
            Some((h, d)) => (h, Some(d)),
            None => (0, None),
        };
        let (skip, reason) = should_skip_vision_request(
            uia_verified,
            prev_hwnd,
            cur_hwnd,
            prev_dhash,
            cur_dhash,
            DHASH_DEDUP_MAX_HAMMING,
        );
        if skip {
            self.skydive.vision_skips.fetch_add(1, Ordering::Relaxed);
            if reason == "uia_verified" {
                self.skydive.uia_vision_skips.fetch_add(1, Ordering::Relaxed);
            } else if reason == "dhash_unchanged" {
                self.skydive.dhash_dedup_hits.fetch_add(1, Ordering::Relaxed);
            }
        }
        (skip, reason)
    }

    pub fn probe_permissions(&self) -> crate::skydive_native::ComputerPermissionsReport {
        crate::skydive_native::probe_computer_permissions()
    }

    fn prune_expired_in_state(s: &mut BotComputerState, now_ms: u64) -> bool {
        let ann_before = s.annotations.len();
        s.annotations.retain(|a| !is_annotation_expired(a, now_ms));
        let cap_before = s.captions.len();
        s.captions.retain(|c| !is_caption_expired(c, now_ms));
        let old_cap_expired = s
            .caption
            .as_ref()
            .is_some_and(|c| is_caption_expired(c, now_ms));
        let changed = s.annotations.len() != ann_before
            || s.captions.len() != cap_before
            || old_cap_expired;
        if s.captions.is_empty() {
            if old_cap_expired || s.captions.len() != cap_before {
                s.caption = None;
            }
        } else {
            s.caption = s.captions.last().cloned();
        }
        changed
    }

    pub fn sweep_expired_overlays(&self) -> bool {
        let now_ms = now_epoch_ms();
        let updated = if let Ok(mut s) = self.state.lock() {
            if Self::prune_expired_in_state(&mut s, now_ms) {
                s.updated_at = Utc::now().to_rfc3339();
                Some(s.clone())
            } else {
                None
            }
        } else {
            None
        };
        if let Some(ref st) = updated {
            self.notify_state(st);
            true
        } else {
            false
        }
    }

    fn schedule_overlay_sweep(&self, delay_ms: u64) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let state_arc = Arc::clone(&self.state);
            let state_seq = Arc::clone(&self.state_seq);
            let watch_tx = self.overlay_watch_tx.clone();
            let bcast_tx = self.overlay_bcast_tx.clone();
            let wait = delay_ms.clamp(50, 35_000) + 40;
            handle.spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
                let now_ms = now_epoch_ms();
                let updated = if let Ok(mut s) = state_arc.lock() {
                    if Self::prune_expired_in_state(&mut s, now_ms) {
                        s.updated_at = Utc::now().to_rfc3339();
                        Some(s.clone())
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(ref st) = updated {
                    let seq = state_seq.fetch_add(1, Ordering::SeqCst) + 1;
                    let _ = watch_tx.send(seq);
                    let _ = bcast_tx.send(BotComputerOverlayState::from(st));
                }
            });
        }
    }

    pub fn show_caption(
        &self,
        text: &str,
        duration_ms: Option<u64>,
        tone: &str,
    ) -> (OverlayCaption, BotComputerState) {
        let clean = text.trim().to_string();
        let dur = compute_caption_duration_ms(&clean, duration_ms);
        let now_ms = now_epoch_ms();
        let cap = OverlayCaption {
            id: format!("cap_{}", uuid::Uuid::new_v4().simple()),
            text: clean,
            duration_ms: dur,
            created_at_ms: now_ms,
            tone: normalize_caption_tone(tone).to_string(),
        };
        let cap_clone = cap.clone();
        let st = self.update_state(|s| {
            Self::prune_expired_in_state(s, now_ms);
            s.captions.push(cap_clone.clone());
            if s.captions.len() > 4 {
                let drain = s.captions.len() - 4;
                s.captions.drain(0..drain);
            }
            s.caption = Some(cap_clone);
        });
        self.schedule_overlay_sweep(dur);
        (cap, st)
    }

    pub fn clear_caption(&self) -> BotComputerState {
        self.update_state(|s| {
            s.caption = None;
            s.captions.clear();
        })
    }

    pub fn touch_skydive_activity(&self) {
        self.skydive
            .last_activity_ms
            .store(now_epoch_ms(), Ordering::Relaxed);
    }

    pub fn current_frame_seq(&self) -> u64 {
        self.skydive.frame_seq.load(Ordering::Acquire)
    }

    pub fn store_uia_refs(&self, refs: Vec<crate::skydive_native::UiaElementRef>, markdown: String) {
        if let Ok(mut r) = self.last_uia_refs.lock() {
            *r = refs;
        }
        if let Ok(mut m) = self.last_uia_markdown.lock() {
            *m = markdown;
        }
    }

    pub fn get_uia_refs(&self) -> Vec<crate::skydive_native::UiaElementRef> {
        self.last_uia_refs
            .lock()
            .map(|r| r.clone())
            .unwrap_or_default()
    }

    pub fn get_uia_markdown(&self) -> String {
        self.last_uia_markdown
            .lock()
            .map(|m| m.clone())
            .unwrap_or_default()
    }

    pub fn set_abort_requested(&self, requested: bool) {
        self.skydive.abort_requested.store(requested, Ordering::SeqCst);
        if requested {
            self.skydive.glide_cancel.store(true, Ordering::SeqCst);
            self.skydive.gliding.store(false, Ordering::SeqCst);
        }
        self.update_state(|s| {
            s.abort_requested = requested;
            if requested {
                s.gliding = false;
            }
        });
    }

    pub fn is_abort_requested(&self) -> bool {
        self.skydive.abort_requested.load(Ordering::Acquire)
    }

    pub fn is_paused_by_takeover(&self) -> bool {
        false
    }

    pub fn set_notice(
        &self,
        kind: Option<&str>,
        message: Option<&str>,
        uipi_blocked: bool,
    ) -> BotComputerState {
        self.update_state(|s| {
            s.notice_kind = kind.map(str::to_string);
            s.notice_message = message.map(str::to_string);
            s.uipi_blocked = uipi_blocked;
        })
    }

    /// Cancels in-flight glide, batches, and live feed cleanly (called from Esc/cancel/abort_active_runs).
    pub fn abort_active_automation(&self) -> BotComputerState {
        self.skydive.abort_requested.store(true, Ordering::SeqCst);
        self.skydive.glide_cancel.store(true, Ordering::SeqCst);
        self.skydive.gliding.store(false, Ordering::SeqCst);
        self.skydive.voice_hold_until_ms.store(0, Ordering::SeqCst);
        let was_streaming = self.skydive.streaming.swap(false, Ordering::SeqCst);
        if was_streaming {
            if let Ok(mut hg) = self.skydive.hook_guard.lock() {
                if let Some(guard) = hg.take() {
                    guard.release();
                }
            }
        }
        self.update_state(|s| {
            s.abort_requested = true;
            s.skydive_live = false;
            s.stream_fps = 0.0;
            s.gliding = false;
            s.voice_hold_active = false;
            s.active_gear = "idle".into();
            s.notice_kind = Some("aborted".into());
            s.notice_message = Some("Active automation aborted".into());
            s.action_badge = "Aborted".into();
        })
    }

    pub fn is_voice_hold_active(&self) -> bool {
        now_epoch_ms() < self.skydive.voice_hold_until_ms.load(Ordering::Relaxed)
    }

    /// Freezes queued clicks & stops active glide immediately when user microphone speech begins.
    pub fn notify_voice_onset(&self, hold_ms: u64) -> BotComputerState {
        let clamped = hold_ms.clamp(200, 3000);
        self.skydive
            .voice_hold_until_ms
            .store(now_epoch_ms().saturating_add(clamped), Ordering::SeqCst);
        self.skydive.glide_cancel.store(true, Ordering::SeqCst);
        self.skydive.gliding.store(false, Ordering::SeqCst);
        self.touch_skydive_activity();
        self.update_state(|s| {
            s.voice_hold_active = true;
            s.gliding = false;
            if s.active {
                s.action_badge = "Voice onset — pausing clicks".into();
            }
        })
    }

    /// Stops any active smooth background scroll glide immediately.
    pub fn stop_glide(&self) -> BotComputerState {
        self.skydive.glide_cancel.store(true, Ordering::SeqCst);
        self.skydive.gliding.store(false, Ordering::SeqCst);
        self.update_state(|s| {
            s.gliding = false;
        })
    }

    /// Starts the continuous 10 FPS RAM JPEG LiveFeed on a dedicated OS thread (DXGI raw -> diff -> WIC JPEG, 0 Tokio block).
    pub fn start_skydive_live_feed(&self) -> BotComputerState {
        self.touch_skydive_activity();
        if self
            .skydive
            .streaming
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            let my_gen = self.skydive.stream_gen.fetch_add(1, Ordering::SeqCst) + 1;
            let hook_guard = Arc::new(crate::skydive_native::acquire_takeover_hook_guard());
            if let Ok(mut hg) = self.skydive.hook_guard.lock() {
                *hg = Some(Arc::clone(&hook_guard));
            }
            let skydive = Arc::clone(&self.skydive);
            let target_hwnd_arc = Arc::clone(&self.target_hwnd);
            let state_arc = Arc::clone(&self.state);
            let state_seq = Arc::clone(&self.state_seq);
            let watch_tx = self.overlay_watch_tx.clone();
            let bcast_tx = self.overlay_bcast_tx.clone();

            let _ = std::thread::Builder::new()
                .name("skydive-capture-loop".into())
                .spawn(move || {
                    let mut native_cap = crate::skydive_native::PersistentNativeCapture::new();
                    let mut window_started = std::time::Instant::now();
                    let mut window_ticks: u32 = 0;

                    while skydive.streaming.load(Ordering::Acquire)
                        && skydive.stream_gen.load(Ordering::Acquire) == my_gen
                    {
                        let tick_start = std::time::Instant::now();
                        let idle_ms = now_epoch_ms()
                            .saturating_sub(skydive.last_activity_ms.load(Ordering::Relaxed));
                        if idle_ms > 600_000 {
                            skydive.streaming.store(false, Ordering::SeqCst);
                            break;
                        }

                        let hwnd_opt = target_hwnd_arc.lock().ok().and_then(|g| *g);
                        let cursor_opt = state_arc
                            .lock()
                            .ok()
                            .map(|s| (s.screen_cursor_x, s.screen_cursor_y));

                        let ring_empty = skydive
                            .ring
                            .lock()
                            .map(|r| r.is_empty())
                            .unwrap_or(true);

                        // Acquire raw RGBA FIRST so unchanged frames incur ZERO JPEG/Base64 allocation.
                        let raw_grab = if hwnd_opt.is_none() {
                            if let Some((rgba, w, h, ox, oy, cap_ms, backend)) =
                                native_cap.try_fast_screen_grab_rgba(cursor_opt)
                            {
                                let (fg_hwnd, fg_title) =
                                    crate::skydive_native::get_foreground_window_meta();
                                Some((rgba, w, h, ox, oy, fg_hwnd, fg_title, cap_ms, backend))
                            } else {
                                None
                            }
                        } else {
                            capture_fast_raw_rgba_cross_platform(hwnd_opt, cursor_opt)
                                .ok()
                                .map(|(rgba, w, h, ch, wt)| {
                                    let (ox, oy) = (0, 0);
                                    (
                                        rgba,
                                        w,
                                        h,
                                        ox,
                                        oy,
                                        ch,
                                        wt,
                                        tick_start.elapsed().as_millis() as u64,
                                        "gdi_dib",
                                    )
                                })
                        };

                        if let Some((rgba, w, h, origin_x, origin_y, cur_hwnd, win_title, cap_ms, raw_backend)) =
                            raw_grab
                        {
                            // Re-check before diff/encode so stopped/aborted threads never stall or write stale state.
                            if !skydive.streaming.load(Ordering::Acquire)
                                || skydive.stream_gen.load(Ordering::Acquire) != my_gen
                            {
                                break;
                            }
                            window_ticks += 1;
                            let grid = compute_luma_grid_48x30_rgba(&rgba, w, h);
                            let cur_dhash = compute_dhash_8x8_rgba(&rgba, w, h);
                            let dhash_matched = {
                                let mut dg = skydive.last_dhash.lock().unwrap_or_else(|e| e.into_inner());
                                let matched = matches!(
                                    dg.as_ref(),
                                    Some((ph, pd)) if *ph == cur_hwnd && dhash_hamming_distance(*pd, cur_dhash) <= DHASH_DEDUP_MAX_HAMMING
                                );
                                if !matched || ring_empty {
                                    *dg = Some((cur_hwnd, cur_dhash));
                                }
                                matched
                            };
                            let (changed, diff) = {
                                let mut guard = skydive.last_luma.lock().unwrap_or_else(|e| e.into_inner());
                                let (chg, d) = match guard.as_ref() {
                                    Some((prev_hwnd, prev_grid, _)) => {
                                        let d = compute_grid_diff(prev_grid, &grid);
                                        let luma_changed = d >= 0.009;
                                        let is_chg = *prev_hwnd != cur_hwnd || (luma_changed && !dhash_matched) || d >= 0.015;
                                        if dhash_matched && !is_chg {
                                            skydive.dhash_dedup_hits.fetch_add(1, Ordering::Relaxed);
                                        }
                                        (is_chg, d)
                                    }
                                    None => (true, 1.0),
                                };
                                if chg || ring_empty {
                                    *guard = Some((cur_hwnd, grid, std::time::Instant::now()));
                                }
                                (chg, d)
                            };
                            if changed || ring_empty {
                                let enc_res = if let Some((url, ow, oh, byte_len, enc_ms, _)) =
                                    native_cap.encode_rgba_fast(&rgba, w, h, 1280, 68)
                                {
                                    Ok((url, ow, oh, byte_len, enc_ms))
                                } else {
                                    let t0 = std::time::Instant::now();
                                    encode_rgba_to_skydive_jpeg_data_url(&rgba, w, h, 1280, 68)
                                        .map(|(u, ow, oh, l)| (u, ow, oh, l, t0.elapsed().as_millis() as u64))
                                };
                                if !skydive.streaming.load(Ordering::Acquire)
                                    || skydive.stream_gen.load(Ordering::Acquire) != my_gen
                                {
                                    break;
                                }
                                if let Ok((data_url, out_w, out_h, byte_len, enc_ms)) = enc_res {
                                    let fseq = skydive.frame_seq.fetch_add(1, Ordering::SeqCst) + 1;
                                    let cap_scale = compute_frame_capture_scale(out_w, w);
                                    let snap = SkydiveFrameSnapshot {
                                        data_url,
                                        width: out_w,
                                        height: out_h,
                                        jpeg_bytes: byte_len,
                                        luma_diff: diff,
                                        frame_changed: changed,
                                        window_title: win_title.clone(),
                                        hwnd: cur_hwnd,
                                        captured_at: Utc::now().to_rfc3339(),
                                        frame_seq: fseq,
                                        origin_x,
                                        origin_y,
                                        capture_scale: cap_scale,
                                        source_width: w,
                                        source_height: h,
                                        dhash: cur_dhash,
                                    };
                                    if !skydive.streaming.load(Ordering::Acquire)
                                        || skydive.stream_gen.load(Ordering::Acquire) != my_gen
                                    {
                                        break;
                                    }
                                    if let Ok(mut ring) = skydive.ring.lock() {
                                        if ring.len() >= 8 {
                                            ring.pop_front();
                                        }
                                        ring.push_back(snap);
                                    }
                                    skydive.frames_captured.fetch_add(1, Ordering::Relaxed);
                                    let elapsed_s = window_started.elapsed().as_secs_f32().max(0.2);
                                    let fps = ((window_ticks as f32 / elapsed_s).min(15.0) * 10.0).round() / 10.0;
                                    if elapsed_s >= 2.0 {
                                        window_started = std::time::Instant::now();
                                        window_ticks = 0;
                                    }
                                    let suppressed = skydive.frames_suppressed.load(Ordering::Relaxed);
                                    let voice_hold = now_epoch_ms() < skydive.voice_hold_until_ms.load(Ordering::Relaxed);
                                    let gliding_now = skydive.gliding.load(Ordering::Relaxed);
                                    let gear_label = if raw_backend == "dxgi" {
                                        "dxgi_wic"
                                    } else {
                                        "gdi_wic"
                                    };
                                    let cloned = if let Ok(mut s) = state_arc.lock() {
                                        if !skydive.streaming.load(Ordering::Acquire)
                                            || skydive.stream_gen.load(Ordering::Acquire) != my_gen
                                        {
                                            None
                                        } else {
                                            s.skydive_live = true;
                                            s.frame_seq = fseq;
                                            s.last_dhash = cur_dhash;
                                            s.stream_fps = fps;
                                            s.last_frame_kb = ((byte_len + 1023) / 1024) as u32;
                                            s.last_capture_ms = cap_ms.saturating_add(enc_ms);
                                            s.capture_scale = cap_scale;
                                            s.width = out_w;
                                            s.height = out_h;
                                            if hwnd_opt.is_none() {
                                                s.capture_origin_x = origin_x;
                                                s.capture_origin_y = origin_y;
                                            }
                                            if s.active_gear.is_empty() || s.active_gear == "idle" {
                                                s.active_gear = gear_label.into();
                                            }
                                            s.frames_suppressed = suppressed;
                                            s.voice_hold_active = voice_hold;
                                            s.gliding = gliding_now;
                                            if !win_title.is_empty()
                                                && (!s.active || s.active_window_title == "Windows Desktop (Ready)")
                                            {
                                                s.active_window_title = win_title;
                                            }
                                            s.updated_at = Utc::now().to_rfc3339();
                                            Some(s.clone())
                                        }
                                    } else {
                                        None
                                    };
                                    if let Some(ref st) = cloned {
                                        let seq = state_seq.fetch_add(1, Ordering::SeqCst) + 1;
                                        let _ = watch_tx.send(seq);
                                        let _ = bcast_tx.send(BotComputerOverlayState::from(st));
                                    } else {
                                        break;
                                    }
                                }
                            } else {
                                let suppressed = skydive.frames_suppressed.fetch_add(1, Ordering::Relaxed) + 1;
                                let still_active = if let Ok(mut s) = state_arc.lock() {
                                    if !skydive.streaming.load(Ordering::Acquire)
                                        || skydive.stream_gen.load(Ordering::Acquire) != my_gen
                                    {
                                        false
                                    } else {
                                        s.skydive_live = true;
                                        s.frames_suppressed = suppressed;
                                        s.voice_hold_active = now_epoch_ms() < skydive.voice_hold_until_ms.load(Ordering::Relaxed);
                                        true
                                    }
                                } else {
                                    false
                                };
                                if !still_active {
                                    break;
                                }
                            }
                        }

                        let spent = tick_start.elapsed();
                        let target = std::time::Duration::from_millis(95);
                        if spent < target {
                            std::thread::sleep(target - spent);
                        }
                    }
                    // Single-release guard guarantees HOOK_ACTIVE_AGENTS decrements at most once.
                    hook_guard.release();
                });
        }
        self.update_state(|s| {
            s.skydive_live = true;
            s.glow_mode = "blue".into();
            if matches!(s.phase.as_str(), "idle" | "done" | "error") {
                s.phase = "listening".into();
            }
            if s.stream_fps <= 0.0 {
                s.stream_fps = 10.0;
            }
        })
    }

    pub fn stop_skydive_live_feed(&self) -> BotComputerState {
        let was_streaming = self.skydive.streaming.swap(false, Ordering::SeqCst);
        if was_streaming {
            if let Ok(mut hg) = self.skydive.hook_guard.lock() {
                if let Some(guard) = hg.take() {
                    guard.release();
                }
            }
        }
        self.skydive.glide_cancel.store(true, Ordering::SeqCst);
        self.skydive.gliding.store(false, Ordering::SeqCst);
        self.update_state(|s| {
            s.skydive_live = false;
            s.stream_fps = 0.0;
            s.gliding = false;
            s.voice_hold_active = false;
            s.active_gear = "idle".into();
            if !s.active {
                s.glow_mode = "none".into();
                s.phase = "idle".into();
            }
        })
    }

    /// Returns a warm cached Skydive JPEG frame (<1ms) or captures a fresh downscaled JPEG frame via persistent worker.
    /// Thin compatibility wrapper calling `latest_skydive_frame_with_opts(force_fresh, true, None)`.
    pub async fn latest_skydive_frame(&self, force_fresh: bool) -> Result<SkydiveFrameSnapshot> {
        match self
            .latest_skydive_frame_with_opts(force_fresh, true, None)
            .await?
        {
            Some(snap) => Ok(snap),
            None => self
                .skydive
                .ring
                .lock()
                .ok()
                .and_then(|r| r.back().cloned())
                .ok_or_else(|| anyhow!("No Skydive frame available")),
        }
    }

    /// Fetches a Skydive frame with passive-poll (`touch_activity = false`) and `since_seq` deduplication.
    /// Returns `Ok(None)` when `!force_fresh && since_seq == Some(current_frame_seq)` so callers transfer zero image bytes.
    pub async fn latest_skydive_frame_with_opts(
        &self,
        force_fresh: bool,
        touch_activity: bool,
        since_seq: Option<u64>,
    ) -> Result<Option<SkydiveFrameSnapshot>> {
        if touch_activity {
            self.touch_skydive_activity();
        }
        let cur_seq = self.skydive.frame_seq.load(Ordering::Acquire);
        if !force_fresh && since_seq.is_some() && since_seq == Some(cur_seq) && cur_seq > 0 {
            let has_ring = self.skydive.ring.lock().map(|r| !r.is_empty()).unwrap_or(false);
            if has_ring {
                return Ok(None);
            }
        }
        if !force_fresh && self.skydive.streaming.load(Ordering::Relaxed) {
            let warm_recent = self
                .skydive
                .last_luma
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|(_, _, ts)| ts.elapsed().as_millis() <= 350))
                .unwrap_or(false);
            if warm_recent {
                if let Ok(ring) = self.skydive.ring.lock() {
                    if let Some(last) = ring.back() {
                        if since_seq == Some(last.frame_seq) && last.frame_seq > 0 {
                            return Ok(None);
                        }
                        return Ok(Some(last.clone()));
                    }
                }
            }
        }

        let hwnd_opt = self.target_hwnd.lock().ok().and_then(|g| *g);
        let cursor_opt = self
            .state
            .lock()
            .ok()
            .map(|s| (s.screen_cursor_x, s.screen_cursor_y));
        let worker_tx = self.skydive.get_or_spawn_capture_worker();
        let (grab_tx, grab_rx) = std::sync::mpsc::channel();
        worker_tx
            .send(CaptureWorkerJob::GrabRaw {
                hwnd_opt,
                cursor_opt,
                tx: grab_tx,
            })
            .map_err(|_| anyhow!("Skydive capture worker channel closed"))?;
        let raw = tokio::task::spawn_blocking(move || {
            grab_rx
                .recv_timeout(std::time::Duration::from_secs(4))
                .map_err(|_| anyhow!("Skydive raw capture timed out"))?
        })
        .await
        .map_err(|e| anyhow!("Skydive frame join error: {e}"))??;

        let grid = compute_luma_grid_48x30_rgba(&raw.rgba, raw.width, raw.height);
        let cur_dhash = compute_dhash_8x8_rgba(&raw.rgba, raw.width, raw.height);
        let ring_empty = self
            .skydive
            .ring
            .lock()
            .map(|r| r.is_empty())
            .unwrap_or(true);
        let dhash_matched = {
            let mut dg = self
                .skydive
                .last_dhash
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let matched = matches!(
                dg.as_ref(),
                Some((ph, pd)) if *ph == raw.hwnd && dhash_hamming_distance(*pd, cur_dhash) <= DHASH_DEDUP_MAX_HAMMING
            );
            if !matched || force_fresh || ring_empty {
                *dg = Some((raw.hwnd, cur_dhash));
            }
            matched
        };
        let (changed, diff) = {
            let mut guard = self
                .skydive
                .last_luma
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let (chg, d) = match guard.as_ref() {
                Some((prev_hwnd, prev_grid, _)) => {
                    let d = compute_grid_diff(prev_grid, &grid);
                    let is_chg = *prev_hwnd != raw.hwnd || (d >= 0.009 && !dhash_matched) || d >= 0.015;
                    if dhash_matched && !is_chg {
                        self.skydive.dhash_dedup_hits.fetch_add(1, Ordering::Relaxed);
                    }
                    (is_chg, d)
                }
                None => (true, 1.0),
            };
            if chg || force_fresh || ring_empty {
                *guard = Some((raw.hwnd, grid, std::time::Instant::now()));
            }
            (chg, d)
        };

        if !changed && !force_fresh && !ring_empty {
            if since_seq.is_some() && since_seq == Some(self.skydive.frame_seq.load(Ordering::Acquire)) {
                return Ok(None);
            }
            if let Ok(ring) = self.skydive.ring.lock() {
                if let Some(last) = ring.back() {
                    let mut cloned = last.clone();
                    cloned.luma_diff = diff;
                    cloned.frame_changed = false;
                    return Ok(Some(cloned));
                }
            }
        }

        let (enc_tx, enc_rx) = std::sync::mpsc::channel();
        worker_tx
            .send(CaptureWorkerJob::EncodeRgba {
                rgba: raw.rgba,
                width: raw.width,
                height: raw.height,
                max_width: 1280,
                quality: 68,
                tx: enc_tx,
            })
            .map_err(|_| anyhow!("Skydive capture worker channel closed during encode"))?;
        let (data_url, out_w, out_h, byte_len, encode_ms) = tokio::task::spawn_blocking(move || {
            enc_rx
                .recv_timeout(std::time::Duration::from_secs(4))
                .map_err(|_| anyhow!("Skydive WIC encode timed out"))?
        })
        .await
        .map_err(|e| anyhow!("Skydive encode join error: {e}"))??;

        let gear_label = if raw.backend == "dxgi" {
            "dxgi_wic"
        } else {
            "gdi_wic"
        };
        let capture_ms_metric = raw.capture_ms.saturating_add(encode_ms);
        let fseq = self.skydive.frame_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let cap_scale = compute_frame_capture_scale(out_w, raw.width);
        let snap = SkydiveFrameSnapshot {
            data_url,
            width: out_w,
            height: out_h,
            jpeg_bytes: byte_len,
            luma_diff: diff,
            frame_changed: changed,
            window_title: raw.window_title.clone(),
            hwnd: raw.hwnd,
            captured_at: Utc::now().to_rfc3339(),
            frame_seq: fseq,
            origin_x: raw.origin_x,
            origin_y: raw.origin_y,
            capture_scale: cap_scale,
            source_width: raw.width,
            source_height: raw.height,
            dhash: cur_dhash,
        };
        if let Ok(mut ring) = self.skydive.ring.lock() {
            if ring.len() >= 8 {
                ring.pop_front();
            }
            ring.push_back(snap.clone());
        }
        self.skydive.frames_captured.fetch_add(1, Ordering::Relaxed);
        self.update_state(|s| {
            s.frame_seq = fseq;
            s.last_dhash = cur_dhash;
            s.width = out_w;
            s.height = out_h;
            s.capture_scale = cap_scale;
            if hwnd_opt.is_none() {
                s.capture_origin_x = raw.origin_x;
                s.capture_origin_y = raw.origin_y;
            }
            if !raw.window_title.is_empty()
                && (!s.active || s.active_window_title == "Windows Desktop (Ready)")
            {
                s.active_window_title = raw.window_title.clone();
            }
            s.last_frame_kb = ((byte_len + 1023) / 1024) as u32;
            s.last_capture_ms = capture_ms_metric;
            if s.active_gear.is_empty() || s.active_gear == "idle" {
                s.active_gear = gear_label.into();
            }
            s.frames_suppressed = self.skydive.frames_suppressed.load(Ordering::Relaxed);
            s.skydive_live = self.skydive.streaming.load(Ordering::Relaxed);
            s.gliding = self.skydive.gliding.load(Ordering::Relaxed);
            s.voice_hold_active = self.is_voice_hold_active();
        });
        Ok(Some(snap))
    }

    pub fn skydive_telemetry_snapshot(&self) -> Value {
        let st = self.get_state();
        json!({
            "skydive_live": self.skydive.streaming.load(Ordering::Relaxed),
            "frame_seq": self.current_frame_seq(),
            "fps": st.stream_fps,
            "last_frame_kb": st.last_frame_kb,
            "last_capture_ms": st.last_capture_ms,
            "last_action_ms": st.last_action_ms,
            "active_gear": st.active_gear,
            "frames_captured": self.skydive.frames_captured.load(Ordering::Relaxed),
            "frames_suppressed": self.skydive.frames_suppressed.load(Ordering::Relaxed),
            "voice_hold_active": self.is_voice_hold_active(),
            "gliding": self.skydive.gliding.load(Ordering::Relaxed),
            "uipi_blocked": st.uipi_blocked,
            "notice_kind": st.notice_kind,
            "notice_message": st.notice_message,
            "verification_mode": st.verification_mode,
            "dhash": format!("{:016x}", st.last_dhash),
            "vision_skips": self.skydive.vision_skips.load(Ordering::Relaxed),
            "dhash_dedup_hits": self.skydive.dhash_dedup_hits.load(Ordering::Relaxed),
            "uia_vision_skips": self.skydive.uia_vision_skips.load(Ordering::Relaxed),
            "steer_pending": self.is_steer_pending(),
            "pending_steer_count": st.pending_steer_count,
            "caption": st.caption,
        })
    }

    pub async fn execute_local_reflex(
        &self,
        phone_bridge: &crate::phone_bridge::PhoneBridge,
        raw_cmd: &str,
    ) -> Option<Result<Value>> {
        let cmd = parse_local_skydive_reflex_command(raw_cmd)?;
        let t0 = std::time::Instant::now();
        if cmd.get("reflex_target").and_then(|v| v.as_str()) == Some("phone") {
            let op = cmd.get("op").and_then(|v| v.as_str()).unwrap_or("status");
            let res = match op {
                "device_control" => {
                    let mut args = serde_json::Map::new();
                    if let Some(a) = cmd.get("action") {
                        args.insert("action".into(), a.clone());
                    }
                    if let Some(e) = cmd.get("enabled") {
                        args.insert("enabled".into(), e.clone());
                    }
                    phone_bridge
                        .execute_phone_tool("phone_device_control", &Value::Object(args))
                        .await
                }
                _ => phone_bridge.execute_phone_tool("phone_status", &json!({})).await,
            };
            let elapsed = t0.elapsed().as_millis() as u64;
            self.update_state(|s| {
                s.active_gear = "reflex".into();
                s.last_action_ms = elapsed;
                s.action_badge = format!("Phone reflex ({elapsed}ms)");
            });
            return Some(res.map(|v| {
                json!({
                    "ok": true,
                    "gear": "reflex",
                    "target": "phone",
                    "elapsed_ms": elapsed,
                    "action": cmd,
                    "result": v,
                })
            }));
        }

        let act_res = self.execute_action(&cmd).await;
        let elapsed = t0.elapsed().as_millis() as u64;
        Some(act_res.map(|_st| {
            let updated = self.update_state(|s| {
                s.active_gear = "reflex".into();
                s.last_action_ms = elapsed;
            });
            json!({
                "ok": true,
                "gear": "reflex",
                "target": "desktop",
                "elapsed_ms": elapsed,
                "action": cmd,
                "state": updated,
            })
        }))
    }

    /// Event-driven perceptual settle helper replacing blind static sleeps after UI input.
    pub async fn wait_reaction_or_settle(
        &self,
        target_norm: Option<(f32, f32)>,
        settle_quiet_ms: u64,
        max_ms: u64,
    ) -> u64 {
        let started = std::time::Instant::now();
        let cap_ms = max_ms.clamp(40, 1200);
        let quiet_ms = settle_quiet_ms.clamp(35, 300);
        let mut prev_grid: Option<Vec<u8>> = None;
        let mut saw_reaction = false;
        let mut last_change_ms = 0u64;

        loop {
            let elapsed = started.elapsed().as_millis() as u64;
            if elapsed >= cap_ms {
                return elapsed;
            }
            let hwnd_opt = self.target_hwnd.lock().ok().and_then(|g| *g);
            if let Ok(Ok((rgba, w, h, _, _))) = tokio::task::spawn_blocking(move || {
                capture_fast_raw_rgba_cross_platform(hwnd_opt, None)
            })
            .await
            {
                let grid = compute_luma_grid_48x30_rgba(&rgba, w, h);
                if let Some(ref pg) = prev_grid {
                    let d = if let Some((nx, ny)) = target_norm {
                        compute_localized_target_diff(pg, &grid, 48, 30, nx, ny, 3)
                    } else {
                        compute_grid_diff(pg, &grid)
                    };
                    if d >= 0.012 {
                        saw_reaction = true;
                        last_change_ms = elapsed;
                    } else if saw_reaction && elapsed.saturating_sub(last_change_ms) >= quiet_ms {
                        return elapsed;
                    }
                }
                prev_grid = Some(grid);
            } else {
                // Non-GUI / headless CI fallback: fast minimal settle
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                return started.elapsed().as_millis() as u64;
            }
            tokio::time::sleep(std::time::Duration::from_millis(35)).await;
        }
    }

    pub fn set_annotations(&self, annotations: Vec<AnnotationShape>) -> BotComputerState {
        let now_ms = now_epoch_ms();
        let mut max_ttl_ms = 0u64;
        let normalized: Vec<AnnotationShape> = annotations
            .into_iter()
            .take(24)
            .map(|mut a| {
                a.kind = normalize_annotation_kind(&a.kind).to_string();
                if a.color.trim().is_empty() {
                    a.color = "#00f0ff".into();
                }
                if a.ttl_ms == 0 {
                    a.ttl_ms = default_annotation_ttl_ms();
                }
                if a.created_at_ms == 0 {
                    a.created_at_ms = now_ms;
                }
                max_ttl_ms = max_ttl_ms.max(a.ttl_ms);
                a
            })
            .filter(|a| !is_annotation_expired(a, now_ms))
            .collect();
        let st = self.update_state(|s| {
            s.annotations = normalized;
        });
        if max_ttl_ms > 0 {
            self.schedule_overlay_sweep(max_ttl_ms);
        }
        st
    }

    pub fn clear_annotations(&self) -> BotComputerState {
        self.update_state(|s| {
            s.annotations.clear();
        })
    }

    pub fn set_cursor_speed(&self, speed: &str) -> BotComputerState {
        let norm = normalize_cursor_speed(speed);
        self.update_state(|s| {
            s.cursor_speed = norm.to_string();
        })
    }

    pub fn record_agent_cursor_pos(&self, sx: i32, sy: i32) {
        if let Ok(mut guard) = self.last_agent_cursor.lock() {
            *guard = Some((sx, sy, std::time::Instant::now()));
        }
    }

    pub fn clear_agent_cursor_tracking(&self) {
        if let Ok(mut guard) = self.last_agent_cursor.lock() {
            *guard = None;
        }
    }

    pub fn check_physical_takeover(&self) -> Option<(i32, i32, i32, i32)> {
        // Legacy takeover-pause locking is disabled; user drags are guarded non-destructively via is_user_mouse_button_down().
        None
    }

    pub fn resume_from_takeover(&self) -> BotComputerState {
        // Kept as a harmless no-op for external callers; paused_by_user_takeover always stays false.
        self.update_state(|s| {
            s.paused_by_user_takeover = false;
        })
    }

    pub fn cache_ephemeral_frame(&self, data_url: String, width: u32, height: u32, luma_grid: [u8; 256]) {
        if let Ok(mut fc) = self.frame_cache.lock() {
            fc.data_url = Some(data_url);
            fc.width = width;
            fc.height = height;
            fc.luma_grid = Some(luma_grid);
            fc.captured_at = Some(std::time::Instant::now());
        }
    }

    pub fn clear_ephemeral_frame(&self) {
        if let Ok(mut fc) = self.frame_cache.lock() {
            *fc = LiveFrameCache::default();
        }
    }

    pub fn uia_cache_stats(&self) -> UiaCacheStats {
        self.uia_cache
            .lock()
            .map(|c| c.stats())
            .unwrap_or_default()
    }

    pub async fn active_cdp_ws_url(&self) -> Option<String> {
        self.cdp_session.lock().await.as_ref().map(|s| s.ws_url.clone())
    }

    pub async fn ensure_native_chrome_devtools_attached(&self) -> bool {
        if let Some(sess) = self.cdp_session.lock().await.clone() {
            if let Some((dt_port, ws_path)) = crate::browser_cdp::read_devtools_active_port(&sess.profile_dir) {
                if crate::browser_cdp::probe_cdp_endpoint(dt_port, Some(&ws_path)).await {
                    return true;
                }
            }
            if crate::browser_cdp::probe_cdp_endpoint(sess.port, None).await {
                return true;
            }
        }
        if let Some((fam, ud, port, ws_path)) =
            crate::browser_cdp::discover_active_native_devtools().await
        {
            if let Ok((ws_url, _, _)) =
                crate::browser_cdp::fetch_cdp_target_ws_with_fallback(port, Some(&ws_path)).await
            {
                let exe = crate::browser_cdp::find_executable_for_family(&fam)
                    .unwrap_or_default();
                let mut existing = self.cdp_session.lock().await;
                *existing = Some(CdpSessionState {
                    port,
                    pid: 0,
                    ws_url: ws_url.clone(),
                    ws_pool: CdpWsHandle::new(ws_url),
                    browser_exe: exe,
                    profile_dir: ud,
                    is_ephemeral: false,
                    window_hwnd: None,
                });
                return true;
            }
        }
        false
    }

    pub fn clear_uia_cache(&self) {
        if let Ok(mut c) = self.uia_cache.lock() {
            c.invalidate_all();
        }
    }

    fn notify_state(&self, st: &BotComputerState) {
        let seq = self.state_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = self.overlay_watch_tx.send(seq);
        let _ = self
            .overlay_bcast_tx
            .send(BotComputerOverlayState::from(st));
    }

    fn pre_action_notifier(&self) -> PreActionNotifier {
        PreActionNotifier {
            state: self.state.clone(),
            state_seq: self.state_seq.clone(),
            overlay_watch_tx: self.overlay_watch_tx.clone(),
            overlay_bcast_tx: self.overlay_bcast_tx.clone(),
            abort_flag: Arc::clone(&self.skydive.abort_requested),
            steer_pending: Arc::clone(&self.steer_pending),
            last_agent_cursor: Arc::clone(&self.last_agent_cursor),
            agent: DESKTOP_ACTION_AGENT.try_with(String::clone).ok(),
        }
    }

    pub fn get_state(&self) -> BotComputerState {
        self.sweep_expired_overlays();
        self.state.lock().map(|s| s.clone()).unwrap_or_default()
    }

    pub fn overlay_state(&self) -> BotComputerOverlayState {
        self.sweep_expired_overlays();
        let st = self.state.lock().map(|s| s.clone()).unwrap_or_default();
        BotComputerOverlayState::from(&st)
    }

    pub fn subscribe_overlay_watch(&self) -> tokio::sync::watch::Receiver<u64> {
        self.overlay_watch_tx.subscribe()
    }

    pub fn subscribe_overlay(&self) -> tokio::sync::broadcast::Receiver<BotComputerOverlayState> {
        self.overlay_bcast_tx.subscribe()
    }

    pub fn update_state<F>(&self, f: F) -> BotComputerState
    where
        F: FnOnce(&mut BotComputerState),
    {
        if let Ok(mut s) = self.state.lock() {
            f(&mut s);
            s.updated_at = Utc::now().to_rfc3339();
            let cloned = s.clone();
            drop(s);
            self.notify_state(&cloned);
            return cloned;
        }
        BotComputerState::default()
    }

    pub fn set_cursor(
        &self,
        cursor_x: i32,
        cursor_y: i32,
        screen_cursor_x: i32,
        screen_cursor_y: i32,
        cursor_action: &str,
        action_badge: Option<&str>,
    ) -> BotComputerState {
        self.update_state(|s| {
            let now_ms = now_epoch_ms();
            s.cursor_x = cursor_x;
            s.cursor_y = cursor_y;
            s.screen_cursor_x = screen_cursor_x;
            s.screen_cursor_y = screen_cursor_y;
            if matches!(cursor_action, "click" | "right_click" | "double_click") {
                s.click_at_ms = now_ms;
            }
            s.cursor_action = cursor_action.to_string();
            if let Some(badge) = action_badge {
                s.action_badge = badge.to_string();
            }
            if screen_cursor_x != 0 || screen_cursor_y != 0 {
                let bot = s.active_bot_name.clone();
                let label = action_badge.unwrap_or(cursor_action).to_string();
                upsert_agent_cursor_vec(
                    &mut s.agent_cursors,
                    &bot,
                    screen_cursor_x,
                    screen_cursor_y,
                    cursor_action,
                    &label,
                    now_ms,
                );
            }
        })
    }

    pub fn upsert_agent_cursor(
        &self,
        agent_name: &str,
        screen_x: i32,
        screen_y: i32,
        action: &str,
        label: &str,
    ) -> BotComputerState {
        self.update_state(|s| {
            upsert_agent_cursor_vec(
                &mut s.agent_cursors,
                agent_name,
                screen_x,
                screen_y,
                action,
                label,
                now_epoch_ms(),
            );
        })
    }

    pub fn clear_agent_cursors(&self, agent_name: Option<&str>) -> BotComputerState {
        self.update_state(|s| {
            if let Some(name) = agent_name {
                let lower = name.trim().to_ascii_lowercase();
                s.agent_cursors
                    .retain(|c| c.agent_name.to_ascii_lowercase() != lower);
            } else {
                s.agent_cursors.clear();
            }
        })
    }

    pub fn set_error(&self, err_msg: &str) -> BotComputerState {
        self.update_state(|s| {
            s.phase = "error".into();
            s.active = false;
            s.glow_mode = "none".into();
            s.cursor_action = "idle".into();
            s.last_error = Some(err_msg.to_string());
            s.action_badge = err_msg.chars().take(120).collect();
        })
    }

    pub fn set_visibility(&self, visible: bool) -> BotComputerState {
        self.update_state(|s| {
            s.visible_in_ui = visible;
        })
    }

    pub fn set_phase(
        &self,
        phase: &str,
        _glow_mode: &str,
        action_badge: &str,
        bot_name: Option<&str>,
    ) -> BotComputerState {
        self.update_state(|s| {
            let norm_phase = phase.trim().to_ascii_lowercase();
            let is_terminal = matches!(norm_phase.as_str(), "idle" | "done" | "error");
            s.phase = norm_phase.clone();
            s.active = !is_terminal;
            s.glow_mode = if is_terminal {
                "none".into()
            } else {
                "blue".into()
            };
            s.action_badge = action_badge.to_string();
            if let Some(bn) = bot_name {
                s.active_bot_name = bn.to_string();
            }
            if norm_phase == "error" {
                if !action_badge.is_empty() {
                    s.last_error = Some(action_badge.to_string());
                }
            } else if !is_terminal {
                s.last_error = None;
            }
            if norm_phase == "planning" {
                s.cursor_action = "plan".into();
            } else if is_terminal {
                s.cursor_action = "idle".into();
                if let Some(bn) = bot_name {
                    let lower = bn.trim().to_ascii_lowercase();
                    s.agent_cursors
                        .retain(|c| c.agent_name.to_ascii_lowercase() != lower);
                } else {
                    s.agent_cursors.clear();
                }
            }
        })
    }

    fn push_action_log(&self, entry: String) {
        if let Ok(mut s) = self.state.lock() {
            s.recent_actions
                .push(format!("[{}] {entry}", Utc::now().format("%H:%M:%S")));
            if s.recent_actions.len() > 24 {
                let drain = s.recent_actions.len() - 24;
                s.recent_actions.drain(0..drain);
            }
            s.updated_at = Utc::now().to_rfc3339();
        }
    }

    pub(crate) async fn with_foreground_input<F: std::future::Future>(&self, future: F) -> F::Output {
        if FOREGROUND_INPUT_LEASE.try_with(|_| ()).is_ok() {
            return future.await;
        }
        let lease = self.desktop_action_lock.clone().lock_owned().await;
        FOREGROUND_INPUT_LEASE.scope(Arc::new(lease), future).await
    }

    pub(crate) async fn with_action_agent<F: std::future::Future>(&self, agent: &str, future: F) -> F::Output {
        DESKTOP_ACTION_AGENT.scope(agent.to_owned(), future).await
    }

    pub async fn execute_action(&self, args: &Value) -> Result<BotComputerState> {
        // The planner and team runner each embed this future in several
        // branches. Keep native capture/dispatch state off their task stacks.
        Box::pin(self.dispatch_action(args)).await
    }

    async fn dispatch_action(&self, args: &Value) -> Result<BotComputerState> {
        self.touch_skydive_activity();
        let action = args
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("snapshot")
            .trim()
            .to_ascii_lowercase();

        if action == "close" {
            self.stop_skydive_live_feed();
            self.clear_ephemeral_frame();
            self.clear_agent_cursor_tracking();
            self.clear_agent_cursors(None);
            self.clear_annotations();
            return self.close_session().await;
        }

        if action == "stop_glide" {
            self.push_action_log("Stopped scroll glide".into());
            return Ok(self.stop_glide());
        }

        // Check abort flag and takeover pause lock on ALL mutating desktop actions (never bypass on Action #2!).
        // NOTE: Legacy blocking/error-returning voice hold removed; mid-task voice/text steering is handled
        // non-blockingly via `steer_pending` so runs pivot immediately without returning errors.
        if is_mutating_desktop_action(&action) {
            if self.is_abort_requested() {
                return Err(anyhow!(
                    "Aborted: active desktop automation was cancelled before '{action}'"
                ));
            }
            if self.is_steer_pending() {
                let steers = self.peek_pending_steers();
                let short = steers
                    .last()
                    .map(|s| s.message.chars().take(72).collect::<String>())
                    .unwrap_or_default();
                let st = self.update_state(|s| {
                    s.steer_pending = true;
                    s.pending_steer_count = steers.len();
                    s.cursor_action = "idle".into();
                    s.notice_kind = Some("steered".into());
                    s.notice_message = Some(if short.is_empty() {
                        "Pivoting on pending steer instruction".into()
                    } else {
                        format!("Pivoting on steer: {short}")
                    });
                    s.action_badge = "Pivoted on steer".into();
                });
                return Ok(st);
            }
        }

        if action == "glide_scroll" {
            let dir = args
                .get("direction")
                .and_then(|v| v.as_str())
                .unwrap_or("down")
                .trim()
                .to_ascii_lowercase();
            let raw_clicks = args
                .get("step_clicks")
                .or_else(|| args.get("delta_y"))
                .and_then(|v| v.as_i64())
                .unwrap_or(240)
                .unsigned_abs()
                .clamp(60, 1200) as i32;
            let signed_delta = if dir == "up" { -raw_clicks } else { raw_clicks };
            let interval_ms = args
                .get("interval_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(110)
                .clamp(50, 500);
            let max_ms = args
                .get("max_duration_ms")
                .and_then(|v| v.as_u64())
                .unwrap_or(25_000)
                .clamp(500, 90_000);

            self.skydive.glide_cancel.store(false, Ordering::SeqCst);
            self.skydive.gliding.store(true, Ordering::SeqCst);
            let glide_state = self.update_state(|s| {
                s.active = true;
                s.phase = "executing".into();
                s.glow_mode = "blue".into();
                s.cursor_action = "scroll".into();
                s.gliding = true;
                s.active_gear = "fast".into();
                s.action_badge = format!("Gliding {dir}");
            });
            let skydive = Arc::clone(&self.skydive);
            let state_arc = Arc::clone(&self.state);
            let last_cursor = Arc::clone(&self.last_agent_cursor);
            let input_lock = Arc::clone(&self.desktop_action_lock);

            tokio::spawn(async move {
                let started = std::time::Instant::now();
                let esc_start = crate::skydive_native::escape_press_count();
                let mut tick = tokio::time::interval(std::time::Duration::from_millis(interval_ms));
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                while !skydive.glide_cancel.load(Ordering::Relaxed)
                    && !skydive.abort_requested.load(Ordering::Relaxed)
                    && (started.elapsed().as_millis() as u64) < max_ms
                {
                    tick.tick().await;
                    if skydive.glide_cancel.load(Ordering::Relaxed)
                        || skydive.abort_requested.load(Ordering::Relaxed)
                        || crate::skydive_native::escape_press_count() != esc_start
                        || crate::skydive_native::is_user_mouse_button_down()
                    {
                        break;
                    }
                    if now_epoch_ms() < skydive.voice_hold_until_ms.load(Ordering::Relaxed) {
                        break;
                    }
                    let (sx, sy, st_active) = state_arc
                        .lock()
                        .map(|s| (s.screen_cursor_x, s.screen_cursor_y, s.active))
                        .unwrap_or((640, 380, false));
                    if !st_active {
                        break;
                    }
                    let Ok(lease) = input_lock.clone().try_lock_owned() else {
                        continue;
                    };
                    let skydive_for_tick = skydive.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        let _lease = lease;
                        if skydive_for_tick.glide_cancel.load(Ordering::Relaxed)
                            || skydive_for_tick.abort_requested.load(Ordering::Relaxed)
                        {
                            return Ok(());
                        }
                        send_wheel_delta_cross_platform(sx, sy, signed_delta)
                    })
                    .await;
                    if let Ok(mut lc) = last_cursor.lock() {
                        *lc = Some((sx, sy, std::time::Instant::now()));
                    }
                }
                skydive.gliding.store(false, Ordering::SeqCst);
                if let Ok(mut s) = state_arc.lock() {
                    s.gliding = false;
                }
            });

            self.push_action_log(format!("Glide scrolling {dir}"));
            return Ok(glide_state);
        }

        if action == "annotate" {
            let shapes = args
                .get("annotations")
                .and_then(|v| serde_json::from_value::<Vec<AnnotationShape>>(v.clone()).ok())
                .unwrap_or_else(|| {
                    let single_kind = args
                        .get("kind")
                        .or_else(|| args.get("shape"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("box");
                    let label = args
                        .get("label")
                        .or_else(|| args.get("text"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    vec![AnnotationShape {
                        kind: normalize_annotation_kind(single_kind).to_string(),
                        x: args.get("x").or_else(|| args.get("screen_x")).and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                        y: args.get("y").or_else(|| args.get("screen_y")).and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                        width: args.get("w").or_else(|| args.get("width")).and_then(|v| v.as_i64()).unwrap_or(140) as i32,
                        height: args.get("h").or_else(|| args.get("height")).and_then(|v| v.as_i64()).unwrap_or(48) as i32,
                        x2: args.get("x2").or_else(|| args.get("to_x")).and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                        y2: args.get("y2").or_else(|| args.get("to_y")).and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                        label,
                        color: args.get("color").and_then(|v| v.as_str()).unwrap_or("#00f0ff").to_string(),
                        ttl_ms: args.get("ttl_ms").and_then(|v| v.as_u64()).unwrap_or(3500),
                        created_at_ms: now_epoch_ms(),
                        step_number: args.get("step_number").and_then(|v| v.as_u64()).map(|n| n as u32),
                    }]
                });
            let count = shapes.len();
            let st = self.set_annotations(shapes);
            self.push_action_log(format!("Overlay annotation ({count} shape(s))"));
            return Ok(st);
        }

        if action == "clear_annotations" || action == "annotations.clear" {
            return Ok(self.clear_annotations());
        }

        if action == "show_screen_caption" || action == "caption" {
            let text = args
                .get("text")
                .or_else(|| args.get("message"))
                .or_else(|| args.get("caption"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if text.is_empty() {
                return Err(anyhow!("show_screen_caption requires non-empty text"));
            }
            let duration_opt = args.get("duration_ms").and_then(|v| v.as_u64());
            let tone = args.get("tone").and_then(|v| v.as_str()).unwrap_or("info");
            let (cap, st) = self.show_caption(text, duration_opt, tone);
            self.push_action_log(format!(
                "Caption ({}ms): {}",
                cap.duration_ms,
                cap.text.chars().take(64).collect::<String>()
            ));
            return Ok(st);
        }

        if action == "clear_caption" {
            return Ok(self.clear_caption());
        }

        if action == "wait_window" {
            return self.execute_wait_window(args).await;
        }

        if action == "clipboard" {
            return self.execute_clipboard_action(args).await;
        }

        if action == "discover_apps" {
            let query = args
                .get("query")
                .or_else(|| args.get("app"))
                .and_then(|v| v.as_str())
                .map(String::from);
            let apps =
                tokio::task::spawn_blocking(move || discover_installed_apps(query.as_deref()))
                    .await
                    .unwrap_or_default();
            let summary_lines: Vec<String> = apps
                .iter()
                .take(25)
                .map(|a| format!("- {} [{}]: {} ({})", a.name, a.kind, a.launch_target, a.source))
                .collect();
            let summary_txt = if summary_lines.is_empty() {
                "No matching installed apps discovered.".to_string()
            } else {
                format!("Discovered Windows apps:\n{}", summary_lines.join("\n"))
            };
            let apps_json = serde_json::to_string(&apps).unwrap_or_else(|_| "[]".into());
            self.push_action_log(format!("Discovered {} installed app(s)", apps.len()));
            let snap_st = self.update_state(|st| {
                st.mode = "win32_desktop".into();
                apply_phase_and_glow_override(st, args, true);
                st.accessibility_summary = summary_txt;
                st.verified_text = Some(apps_json);
                st.verification_ok = Some(!apps.is_empty());
                st.action_badge = format!("Found {} app(s)", apps.len());
            });
            return Ok(snap_st);
        }

        if action == "open_url" || action == "search_web" {
            return self.with_foreground_input(async {
                if self.is_abort_requested() {
                    return Err(anyhow!("Aborted: active desktop automation was cancelled"));
                }
                self.execute_native_visible_browser(&action, args).await
            }).await;
        }

        // If user passes CSS selector (or active window is Chrome with native Remote Debugging / CDP), resolve via CDP first!
        #[cfg(windows)]
        if matches!(
            action.as_str(),
            "click" | "double_click" | "right_click" | "type_text" | "set_text" | "move_cursor" | "press_key" | "scroll"
        ) {
            let sel_opt = args
                .get("selector")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if let Some(sel) = sel_opt {
                if matches!(
                    action.as_str(),
                    "click" | "double_click" | "right_click" | "type_text" | "set_text" | "move_cursor"
                ) {
                    let mut has_cdp = self.cdp_session.lock().await.is_some();
                    if !has_cdp {
                        has_cdp = self.ensure_native_chrome_devtools_attached().await;
                    }
                    if has_cdp {
                        if let Some(st) = self.try_cdp_selector_action(&action, sel, args).await? {
                            return Ok(st);
                        }
                    }
                }
            } else if matches!(
                action.as_str(),
                "click" | "double_click" | "right_click" | "type_text" | "set_text" | "press_key" | "scroll"
            ) {
                if let Some(st) = self.try_cdp_window_action(&action, args).await? {
                    return Ok(st);
                }
            }
        }

        if is_mutating_desktop_action(&action)
            || matches!(action.as_str(), "move_cursor" | "focus_window" | "window_action")
        {
            self.with_foreground_input(async {
                if self.is_abort_requested() {
                    return Err(anyhow!("Aborted: active desktop automation was cancelled"));
                }
                self.execute_win32_action(&action, args).await
            }).await
        } else {
            self.execute_win32_action(&action, args).await
        }
    }

    pub async fn execute_batch(&self, args: &Value) -> Result<ComputerBatchOutcome> {
        let raw_actions = args
            .get("actions")
            .and_then(|v| v.as_array())
            .ok_or_else(|| anyhow!("actions array is required for execute_batch"))?;
        if raw_actions.is_empty() {
            return Err(anyhow!("actions array must not be empty"));
        }
        if raw_actions.len() > 25 {
            return Err(anyhow!("actions batch exceeds maximum of 25 steps"));
        }

        let stop_on_error = args
            .get("stop_on_error")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let total_steps = raw_actions.len();
        let before_stats = self.uia_cache_stats();
        let mut steps_out: Vec<BatchStepResult> = Vec::with_capacity(total_steps);
        let mut stopped_on_error = false;
        let mut batch_jumped = false;
        let mut jump_reason: Option<String> = None;
        let mut steered = false;
        let mut steer_instructions: Vec<SteerInstruction> = Vec::new();
        let mut all_ok = true;
        let mut prev_window_sig: Option<(Option<isize>, String)> = {
            let cur_hwnd = self.target_hwnd.lock().ok().and_then(|g| *g);
            let cur_title = self.get_state().active_window_title;
            Some((cur_hwnd, cur_title))
        };
        let mut prev_intentional_transition = true;

        let inherited_keys = [
            "mode",
            "profile_id",
            "profile_dir",
            "isolated",
            "real_mouse",
            "desktop",
            "window_title",
            "hwnd",
            "confirmed",
        ];

        for (idx, raw_step) in raw_actions.iter().enumerate() {
            if self.is_steer_pending() {
                steered = true;
                steer_instructions = self.peek_pending_steers();
                batch_jumped = true;
                let joined = steer_instructions
                    .iter()
                    .map(|s| s.message.as_str())
                    .collect::<Vec<_>>()
                    .join(" | ");
                jump_reason = Some(format!(
                    "Steered mid-batch ({} pending instruction(s)) — stopped stale actions for immediate pivot.",
                    steer_instructions.len()
                ));
                steps_out.push(BatchStepResult {
                    index: idx,
                    action: "steered".into(),
                    ok: true,
                    summary: "Stopped stale queued action for steer pivot".into(),
                    verified_text: if joined.is_empty() { None } else { Some(joined) },
                    verification_ok: Some(true),
                    error: None,
                });
                break;
            }
            if self.is_abort_requested() {
                all_ok = false;
                stopped_on_error = true;
                steps_out.push(BatchStepResult {
                    index: idx,
                    action: "aborted".into(),
                    ok: false,
                    summary: "Batch aborted by cancellation/Esc".into(),
                    verified_text: None,
                    verification_ok: Some(false),
                    error: Some("Aborted: active automation was cancelled".into()),
                });
                break;
            }
            let mut step = raw_step.clone();
            if let (Some(step_obj), Some(top_obj)) = (step.as_object_mut(), args.as_object()) {
                for key in inherited_keys {
                    if !step_obj.contains_key(key) {
                        if let Some(val) = top_obj.get(key) {
                            step_obj.insert(key.to_string(), val.clone());
                        }
                    }
                }
                let act_name = step_obj
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                let is_last = idx + 1 == total_steps;
                let wants_screen = matches!(act_name.as_str(), "capture_screen" | "snapshot");
                if !is_last && !wants_screen && !step_obj.contains_key("skip_screenshot") {
                    step_obj.insert("skip_screenshot".into(), json!(true));
                } else if is_last && !step_obj.contains_key("skip_screenshot") {
                    if let Some(top_skip) = top_obj.get("skip_screenshot") {
                        step_obj.insert("skip_screenshot".into(), top_skip.clone());
                    }
                }
                if !is_last && !step_obj.contains_key("keep_focus") {
                    step_obj.insert("keep_focus".into(), json!(true));
                }
            }

            let step_action = step
                .get("action")
                .and_then(|v| v.as_str())
                .unwrap_or("snapshot")
                .trim()
                .to_ascii_lowercase();

            if idx > 0 && !prev_intentional_transition {
                let cur_hwnd = self.target_hwnd.lock().ok().and_then(|g| *g);
                let cur_title = self.get_state().active_window_title;
                if let Some((prev_h, ref prev_t)) = prev_window_sig {
                    let hwnd_jumped = prev_h.is_some() && cur_hwnd.is_some() && prev_h != cur_hwnd;
                    let title_jumped = !prev_t.trim().is_empty()
                        && !cur_title.trim().is_empty()
                        && !prev_t.eq_ignore_ascii_case("Windows Desktop (Ready)")
                        && prev_t != &cur_title;
                    if hwnd_jumped || title_jumped {
                        batch_jumped = true;
                        jump_reason = Some(format!(
                            "Window changed unexpectedly from '{}' to '{}' before step '{}' — halting queued blind actions so fresh frame is observed.",
                            prev_t, cur_title, step_action
                        ));
                        break;
                    }
                }
            }

            let is_intentional_transition = matches!(
                step_action.as_str(),
                "launch_app" | "open_url" | "search_web" | "attach_window" | "wait_window" | "hotkey" | "press_key" | "close"
            );

            match self.execute_action(&step).await {
                Ok(st) => {
                    prev_window_sig = Some((self.target_hwnd.lock().ok().and_then(|g| *g), st.active_window_title.clone()));
                    prev_intentional_transition = is_intentional_transition;
                    let summary = if !st.action_badge.trim().is_empty() {
                        st.action_badge.clone()
                    } else {
                        format!("Completed {step_action}")
                    };
                    steps_out.push(BatchStepResult {
                        index: idx,
                        action: step_action,
                        ok: true,
                        summary,
                        verified_text: st.verified_text,
                        verification_ok: st.verification_ok,
                        error: None,
                    });
                    if self.is_steer_pending() {
                        steered = true;
                        steer_instructions = self.peek_pending_steers();
                        batch_jumped = true;
                        jump_reason = Some(format!(
                            "Steered mid-batch ({} pending instruction(s)) — stopped remaining queued actions for immediate pivot.",
                            steer_instructions.len()
                        ));
                        break;
                    }
                }
                Err(err) => {
                    all_ok = false;
                    let err_str = err.to_string();
                    steps_out.push(BatchStepResult {
                        index: idx,
                        action: step_action,
                        ok: false,
                        summary: format!("Failed: {err_str}"),
                        verified_text: None,
                        verification_ok: Some(false),
                        error: Some(err_str),
                    });
                    if stop_on_error {
                        stopped_on_error = true;
                        break;
                    }
                }
            }
        }

        let after_stats = self.uia_cache_stats();
        let final_state = self.get_state();
        Ok(ComputerBatchOutcome {
            ok: all_ok,
            total_steps,
            completed_steps: steps_out.len(),
            stopped_on_error,
            batch_jumped,
            jump_reason,
            steered,
            steer_instructions,
            steps: steps_out,
            final_state,
            batch_cache_hits: after_stats.hits.saturating_sub(before_stats.hits),
            batch_cache_misses: after_stats.misses.saturating_sub(before_stats.misses),
            batch_cache_invalidations: after_stats
                .invalidations
                .saturating_sub(before_stats.invalidations),
            uia_cache: after_stats,
        })
    }

    async fn execute_wait_window(&self, args: &Value) -> Result<BotComputerState> {
        let query = args
            .get("window_title")
            .or_else(|| args.get("app"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let target_hwnd_val = args.get("hwnd").and_then(|v| v.as_i64()).map(|h| h as isize);
        if query.is_none() && target_hwnd_val.is_none() {
            return Err(anyhow!(
                "wait_window requires 'window_title', 'app', or 'hwnd'"
            ));
        }

        let timeout_ms = args
            .get("timeout_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(5000)
            .clamp(50, 30_000);
        let poll_ms = args
            .get("poll_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(100)
            .clamp(20, 1000);
        let skip_screenshot = args
            .get("skip_screenshot")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let isolated = args
            .get("isolated")
            .and_then(|v| v.as_bool())
            .unwrap_or_else(|| self.get_state().desktop_name == "GeminiBotsDesktop");
        let started = std::time::Instant::now();
        let query_label = query
            .clone()
            .or_else(|| target_hwnd_val.map(|h| format!("hwnd:{h}")))
            .unwrap_or_default();

        loop {
            let q_clone = query.clone();
            let found = tokio::task::spawn_blocking(move || {
                let wins = win32_desktop::get_visible_windows_on_desktop_impl(isolated);
                wins.into_iter().find(|w| {
                    if let Some(h) = target_hwnd_val {
                        return w.hwnd == h;
                    }
                    if let Some(ref q) = q_clone {
                        let t = w.title.to_ascii_lowercase();
                        let p = w.process_name.to_ascii_lowercase();
                        let c = w.class_name.to_ascii_lowercase();
                        return t.contains(q) || p.contains(q) || c.contains(q);
                    }
                    false
                })
            })
            .await
            .unwrap_or(None);

            if let Some(win) = found {
                if let Ok(mut h) = self.target_hwnd.lock() {
                    *h = Some(win.hwnd);
                }
                if let Ok(mut m) = self.target_meta.lock() {
                    *m = Some((win.pid, win.class_name.clone()));
                }
                let screenshot_url = if !skip_screenshot {
                    let h = win.hwnd;
                    tokio::task::spawn_blocking(move || {
                        capture_desktop_screen(Some(h), None).ok().map(|s| s.data_url)
                    })
                    .await
                    .unwrap_or(None)
                } else {
                    None
                };
                self.push_action_log(format!("Found window '{}'", win.title));
                let st = self.update_state(|st| {
                    st.active = true;
                    st.mode = "win32_desktop".into();
                    apply_phase_and_glow_override(st, args, true);
                    st.active_window_title = win.title.clone();
                    st.cursor_action = "move".into();
                    st.action_badge = format!("Window ready: {}", win.title);
                    st.verified_text = Some(win.title.clone());
                    st.verification_ok = Some(true);
                    if !skip_screenshot && screenshot_url.is_some() {
                        st.screenshot_data_url = screenshot_url;
                    } else if skip_screenshot {
                        st.screenshot_data_url = None;
                    }
                });
                return Ok(st);
            }

            if started.elapsed().as_millis() as u64 >= timeout_ms {
                return Err(anyhow!(
                    "Timed out after {timeout_ms}ms waiting for window '{query_label}'"
                ));
            }
            tokio::time::sleep(std::time::Duration::from_millis(poll_ms)).await;
        }
    }

    async fn execute_clipboard_action(&self, args: &Value) -> Result<BotComputerState> {
        let op = args
            .get("op")
            .and_then(|v| v.as_str())
            .unwrap_or("get")
            .trim()
            .to_ascii_lowercase();
        match op.as_str() {
            "get" => {
                let redact = args.get("redact").and_then(|v| v.as_bool()).unwrap_or(true);
                let txt = tokio::task::spawn_blocking(move || {
                    read_windows_clipboard_text(&[], redact)
                })
                .await
                .map_err(|e| anyhow!("Clipboard read task error: {e}"))??;
                self.push_action_log(format!("Read {} char(s) from clipboard", txt.len()));
                let st = self.update_state(|st| {
                    st.mode = "win32_desktop".into();
                    apply_phase_and_glow_override(st, args, true);
                    st.verified_text = Some(txt.clone());
                    st.verification_ok = Some(true);
                    st.action_badge = format!("Read clipboard ({} chars)", txt.len());
                    st.screenshot_data_url = None;
                });
                Ok(st)
            }
            "set" => {
                let text = args
                    .get("text")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| anyhow!("clipboard op='set' requires 'text'"))?
                    .to_string();
                let len = text.len();
                let preview: String = text.chars().take(200).collect();
                tokio::task::spawn_blocking(move || write_windows_clipboard_text(&text))
                    .await
                    .map_err(|e| anyhow!("Clipboard write task error: {e}"))??;
                self.push_action_log(format!("Wrote {len} char(s) to clipboard"));
                let st = self.update_state(|st| {
                    st.mode = "win32_desktop".into();
                    apply_phase_and_glow_override(st, args, true);
                    st.verified_text = Some(preview);
                    st.verification_ok = Some(true);
                    st.action_badge = format!("Wrote clipboard ({len} chars)");
                    st.screenshot_data_url = None;
                });
                Ok(st)
            }
            other => Err(anyhow!("Unsupported clipboard op '{other}' (expected 'get' or 'set')")),
        }
    }

    async fn execute_native_visible_browser(
        &self,
        action: &str,
        args: &Value,
    ) -> Result<BotComputerState> {
        let confirmed = args
            .get("confirmed")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let skip_screenshot = args
            .get("skip_screenshot")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let target_url = if action == "search_web" {
            let q = args
                .get("query")
                .or_else(|| args.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if q.is_empty() {
                return Err(anyhow!("search_web requires a non-empty query"));
            }
            let encoded: String = url::form_urlencoded::byte_serialize(q.as_bytes()).collect();
            format!("https://duckduckgo.com/?q={encoded}")
        } else {
            let raw_u = args
                .get("url")
                .and_then(|v| v.as_str())
                .unwrap_or("about:blank")
                .trim();
            if raw_u == "about:blank" {
                "about:blank".to_string()
            } else {
                crate::browser_cdp::validate_browser_url(raw_u, confirmed)?.to_string()
            }
        };

        #[cfg(not(windows))]
        {
            let _ = (target_url, skip_screenshot);
            return Err(anyhow!("Visible desktop browser control requires Windows host"));
        }

        #[cfg(windows)]
        {
            let explicit_exe = args
                .get("executable_path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_profile_directory = args
                .get("profile_directory")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let browser_exe = explicit_exe
                .map(PathBuf::from)
                .filter(|p| p.exists())
                .or_else(find_installed_browser_path)
                .ok_or_else(|| anyhow!("No Chrome, Edge, or Brave installation found in Program Files or LocalAppData"))?;
            let side_by_side = args
                .get("side_by_side")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let isolated = args
                .get("isolated")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let explicit_profile_dir = args
                .get("profile_dir")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            let (profile_dir, is_ephemeral) = if let Some(p) = explicit_profile_dir {
                (p, false)
            } else if isolated {
                let p = std::env::temp_dir()
                    .join(format!("geminibots-cdp-ephemeral-{}", pick_free_local_port()));
                (p, true)
            } else {
                let base = std::env::var("GEMINI_BOTS_BROWSER_PROFILES_DIR")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| {
                        std::env::var("LOCALAPPDATA")
                            .map(|l| PathBuf::from(l).join("GeminiBots").join("browser-profiles"))
                            .unwrap_or_else(|_| std::env::temp_dir().join("geminibots-browser-profiles"))
                    });
                let explicit_pid = args
                    .get("profile_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(pid_name) = explicit_pid {
                    (base.join(pid_name), false)
                } else {
                    // Always use managed isolated profile directory for CDP launches
                    // (never launch Chrome with --remote-debugging-port against default Chrome User Data).
                    (base.join("prof_work"), false)
                }
            };

            let mut existing = self.cdp_session.lock().await;
            let mut active_sess: Option<CdpSessionState> = None;

            if let Some(sess) = existing.as_ref() {
                let reuse_ws_path = crate::browser_cdp::read_devtools_active_port(&sess.profile_dir)
                    .map(|(_, p)| p);
                if let Ok((ws_url, _, _)) = crate::browser_cdp::fetch_cdp_target_ws_with_fallback(
                    sess.port,
                    reuse_ws_path.as_deref(),
                )
                .await
                {
                    let replaced_ws = ws_url != sess.ws_url;
                    let pool = if replaced_ws {
                        sess.ws_pool.close().await;
                        CdpWsHandle::new(ws_url.clone())
                    } else {
                        sess.ws_pool.clone()
                    };
                    if cdp_navigate_url(&pool, &target_url).await.is_ok() {
                        let mut updated_sess = sess.clone();
                        updated_sess.ws_url = ws_url;
                        updated_sess.ws_pool = pool;
                        active_sess = Some(updated_sess);
                    }
                }
            }

            // Safely reuse existing DevToolsActivePort (including Chrome 144+ chrome://inspect/#remote-debugging)
            if active_sess.is_none() && !is_ephemeral {
                if let Some((dt_port, ws_path)) =
                    crate::browser_cdp::read_devtools_active_port(&profile_dir)
                {
                    if let Ok((ws_url, _, _)) =
                        crate::browser_cdp::fetch_cdp_target_ws_with_fallback(dt_port, Some(&ws_path))
                            .await
                    {
                        let pool = CdpWsHandle::new(ws_url.clone());
                        if cdp_navigate_url(&pool, &target_url).await.is_ok() {
                            active_sess = Some(CdpSessionState {
                                port: dt_port,
                                pid: 0,
                                ws_url,
                                ws_pool: pool,
                                browser_exe: browser_exe.to_string_lossy().to_string(),
                                profile_dir: profile_dir.clone(),
                                is_ephemeral: false,
                                window_hwnd: None,
                            });
                        }
                    }
                } else if args.get("profile_id").is_none() && args.get("profile_dir").is_none() {
                    if let Some((fam, nat_ud, dt_port, ws_path)) =
                        crate::browser_cdp::discover_active_native_devtools().await
                    {
                        if let Ok((ws_url, _, _)) =
                            crate::browser_cdp::fetch_cdp_target_ws_with_fallback(
                                dt_port,
                                Some(&ws_path),
                            )
                            .await
                        {
                            let pool = CdpWsHandle::new(ws_url.clone());
                            if cdp_navigate_url(&pool, &target_url).await.is_ok() {
                                let nat_exe = crate::browser_cdp::find_executable_for_family(&fam)
                                    .unwrap_or_else(|| browser_exe.to_string_lossy().to_string());
                                active_sess = Some(CdpSessionState {
                                    port: dt_port,
                                    pid: 0,
                                    ws_url,
                                    ws_pool: pool,
                                    browser_exe: nat_exe,
                                    profile_dir: nat_ud,
                                    is_ephemeral: false,
                                    window_hwnd: None,
                                });
                            }
                        }
                    }
                }
            }

            if active_sess.is_none() {
                // Never pass --remote-debugging-port against Chrome's default User Data dir;
                // redirect launch to managed isolated profile dir instead.
                let launch_profile_dir = if crate::browser_cdp::is_default_chromium_user_data_dir(&profile_dir) {
                    let fallback = std::env::var("LOCALAPPDATA")
                        .map(|l| PathBuf::from(l).join("GeminiBots").join("browser-profiles").join("prof_work"))
                        .unwrap_or_else(|_| PathBuf::from(".gemini-bots-data").join("browser-profiles").join("prof_work"));
                    fallback
                } else {
                    profile_dir.clone()
                };
                if let Some((old_port, _)) = crate::browser_cdp::read_devtools_active_port(&launch_profile_dir) {
                    if !crate::browser_cdp::check_tcp_port_alive_sync(old_port) {
                        let _ = std::fs::remove_file(launch_profile_dir.join("DevToolsActivePort"));
                    }
                }
                let _ = std::fs::create_dir_all(&launch_profile_dir);
                let spawned_pid = win32_desktop::launch_visible_browser_process_with_profile(
                    &browser_exe,
                    0,
                    &launch_profile_dir,
                    &target_url,
                    explicit_profile_directory,
                    explicit_exe,
                )?;
                if let Ok(mut pids) = self.win32_pids.lock() {
                    if spawned_pid != 0 && !pids.contains(&spawned_pid) {
                        pids.push(spawned_pid);
                    }
                }
                let mut found_ws: Option<(u16, String)> = None;
                let mut elapsed_ms = 0u64;
                let mut step_idx = 0usize;
                let schedule = [50u64, 50, 75, 100, 100, 150];
                while elapsed_ms < 6000 {
                    let wait_ms = schedule.get(step_idx).copied().unwrap_or(150);
                    step_idx += 1;
                    tokio::time::sleep(std::time::Duration::from_millis(wait_ms)).await;
                    elapsed_ms += wait_ms;
                    if let Some((dt_port, ws_path)) =
                        crate::browser_cdp::read_devtools_active_port(&launch_profile_dir)
                    {
                        if crate::browser_cdp::check_tcp_port_alive_async(dt_port).await {
                            if let Ok((ws, _, _)) = crate::browser_cdp::fetch_cdp_target_ws_with_fallback(
                                dt_port,
                                Some(&ws_path),
                            )
                            .await
                            {
                                found_ws = Some((dt_port, ws));
                                break;
                            }
                        }
                    }
                }
                if let Some((chosen_port, ws_url)) = found_ws {
                    let pool = CdpWsHandle::new(ws_url.clone());
                    active_sess = Some(CdpSessionState {
                        port: chosen_port,
                        pid: spawned_pid,
                        ws_url,
                        ws_pool: pool,
                        browser_exe: browser_exe.to_string_lossy().to_string(),
                        profile_dir: launch_profile_dir,
                        is_ephemeral,
                        window_hwnd: None,
                    });
                } else {
                    if is_ephemeral {
                        let _ = std::fs::remove_dir_all(&launch_profile_dir);
                    }
                    *existing = None;
                    return Err(anyhow!(
                        "Failed to connect or launch visible browser with CDP on '{}': DevTools debugging port did not become ready",
                        launch_profile_dir.display()
                    ));
                }
            }

            let mut page_title = String::new();
            let mut page_url = target_url.clone();
            let mut dom_summary = String::new();
            let mut cdp_shot: Option<String> = None;

            if let Some(ref mut sess) = active_sess {
                if target_url != "about:blank" {
                    let _ = cdp_wait_dom_ready(&sess.ws_pool, 700).await;
                }
                if let Ok(meta) = cdp_inspect_page(&sess.ws_pool).await {
                    page_title = meta.0;
                    if !meta.1.is_empty() {
                        page_url = meta.1;
                    }
                    dom_summary = meta.2;
                }
                if !skip_screenshot {
                    cdp_shot = cdp_capture_screenshot(&sess.ws_pool).await.ok();
                }
            } else {
                return Err(anyhow!("Visible browser CDP session is unavailable"));
            }

            let pid_hint = active_sess.as_ref().map(|s| s.pid).unwrap_or(0);
            let title_hint = page_title.clone();
            let hwnd_arc = self.target_hwnd.clone();
            let meta_arc = self.target_meta.clone();
            let need_win32_shot = !skip_screenshot && cdp_shot.is_none();

            let win_outcome = if side_by_side || need_win32_shot {
                tokio::task::spawn_blocking(move || {
                    if side_by_side {
                        let _ = win32_desktop::tile_side_by_side_windows(pid_hint, &title_hint);
                    }
                    win32_desktop::attach_and_capture_browser_window(
                        pid_hint,
                        &title_hint,
                        &hwnd_arc,
                        &meta_arc,
                        !need_win32_shot,
                    )
                })
                .await
                .ok()
                .and_then(|r| r.ok())
            } else {
                None
            };

            if let (Some(ref mut sess), Some(ref wo)) = (&mut active_sess, &win_outcome) {
                sess.window_hwnd = wo.hwnd;
            }
            *existing = active_sess;

            let label = if action == "search_web" {
                format!(
                    "Searched web in visible browser: {}",
                    args.get("query").and_then(|v| v.as_str()).unwrap_or("")
                )
            } else {
                format!("Opened {page_url} in visible browser")
            };
            self.push_action_log(label.clone());

            let next_st = self.update_state(|st| {
                st.mode = "win32_desktop".into();
                st.desktop_name = "Windows Desktop".into();
                apply_phase_and_glow_override(st, args, true);
                st.active_url = page_url;
                st.cursor_action = "move".into();
                st.action_badge = label;

                if let Some(wo) = win_outcome {
                    st.active_window_title = if !page_title.is_empty() {
                        page_title
                    } else {
                        wo.window_title
                    };
                    st.cursor_x = wo.cursor_x;
                    st.cursor_y = wo.cursor_y;
                    st.screen_cursor_x = wo.screen_cursor_x;
                    st.screen_cursor_y = wo.screen_cursor_y;
                    st.capture_origin_x = wo.capture_origin_x;
                    st.capture_origin_y = wo.capture_origin_y;
                    st.mon_width = wo.mon_width;
                    st.mon_height = wo.mon_height;
                    st.mon_scale = wo.mon_scale;
                    if skip_screenshot {
                        st.screenshot_data_url = None;
                    } else if let Some(shot) = cdp_shot {
                        if let Some((pw, ph)) = png_dimensions_from_data_url(&shot) {
                            st.width = pw;
                            st.height = ph;
                        }
                        st.screenshot_data_url = Some(shot);
                        st.capture_coord_space = "cdp_viewport".into();
                        st.capture_scale = 1.0;
                    } else {
                        st.width = wo.width;
                        st.height = wo.height;
                        st.screenshot_data_url = wo.png_data_url;
                        st.capture_coord_space = "screen".into();
                        st.capture_scale = wo.capture_scale;
                    }
                    let mut acc = Vec::new();
                    if !dom_summary.is_empty() {
                        acc.push(format!("Browser interactive DOM:\n{dom_summary}"));
                    }
                    if !wo.windows_summary.is_empty() {
                        acc.push(wo.windows_summary);
                    }
                    st.accessibility_summary = acc.join("\n\n");
                } else {
                    st.active_window_title = if page_title.is_empty() {
                        "Visible Browser".into()
                    } else {
                        page_title
                    };
                    if skip_screenshot {
                        st.screenshot_data_url = None;
                    } else if cdp_shot.is_some() {
                        st.screenshot_data_url = cdp_shot;
                    }
                    st.accessibility_summary = dom_summary;
                }
            });
            Ok(next_st)
        }
    }

    #[cfg(windows)]
    async fn try_cdp_selector_action(
        &self,
        action: &str,
        selector: &str,
        args: &Value,
    ) -> Result<Option<BotComputerState>> {
        let sess_opt = self.cdp_session.lock().await.clone();
        let Some(sess) = sess_opt else {
            return Ok(None);
        };
        let Some(loc) = cdp_locate_selector(&sess.ws_pool, selector).await? else {
            return Ok(None);
        };

        let skip_screenshot = args
            .get("skip_screenshot")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let real_mouse = args
            .get("real_mouse")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let hwnd_opt = sess
            .window_hwnd
            .or_else(|| self.target_hwnd.lock().ok().and_then(|g| *g));

        if !real_mouse {
            if let Some(hwnd_val) = hwnd_opt {
                if let Some((sx, sy, win_cx, win_cy, origin_x, origin_y)) =
                    win32_desktop::compute_browser_screen_coords_for_hwnd(hwnd_val, &loc)
                {
                    self.pre_action_notifier().emit_pre_action_move(
                        win_cx,
                        win_cy,
                        sx,
                        sy,
                        origin_x,
                        origin_y,
                        1.0,
                        None,
                    );
                    if action != "move_cursor" {
                        tokio::time::sleep(std::time::Duration::from_millis(45)).await;
                    }
                }
            }

            let cdp_x = (loc.rel_x - loc.vv_offset_x) * loc.vv_scale;
            let cdp_y = (loc.rel_y - loc.vv_offset_y) * loc.vv_scale;
            if action == "move_cursor" {
                cdp_dispatch_mouse_move(&sess.ws_pool, cdp_x, cdp_y).await?;
            } else {
                let button = if action == "right_click" { "right" } else { "left" };
                let clicks = if action == "double_click" { 2 } else { 1 };
                cdp_dispatch_mouse_click(&sess.ws_pool, cdp_x, cdp_y, button, clicks)
                    .await?;
            }
            let text_owned = args
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let replace_mode = action == "set_text"
                || args.get("replace").and_then(|v| v.as_bool()).unwrap_or(false);
            if matches!(action, "type_text" | "set_text") {
                if replace_mode {
                    let sel_esc = serde_json::to_string(selector).unwrap_or_else(|_| "\"\"".into());
                    let _ = sess.ws_pool.send_command(
                        "Runtime.evaluate",
                        json!({
                            "expression": format!(
                                "(() => {{ const el = document.querySelector({sel_esc}); if (el && 'value' in el) {{ el.focus(); el.value = ''; el.dispatchEvent(new Event('input', {{ bubbles: true }})); }} else if (el && el.isContentEditable) {{ el.focus(); el.textContent = ''; }} }})()"
                            ),
                            "returnByValue": true
                        }),
                    ).await;
                }
                if !text_owned.is_empty() {
                    cdp_dispatch_key_text(&sess.ws_pool, &text_owned).await?;
                }
            }
            if action != "move_cursor" {
                let _ = cdp_wait_animation_frame(&sess.ws_pool).await;
            }
            let cdp_shot = if skip_screenshot {
                None
            } else {
                cdp_capture_screenshot(&sess.ws_pool).await.ok()
            };
            let meta = cdp_inspect_page(&sess.ws_pool).await.ok();
            let log_msg = format!(
                "CDP {action} on '{}' ({selector}) without focus steal",
                loc.label
            );
            self.push_action_log(log_msg.clone());
            let next_st = self.update_state(|st| {
                st.mode = "browser".into();
                apply_phase_and_glow_override(st, args, true);
                if let Some((t, u, dom)) = meta {
                    if !t.is_empty() {
                        st.active_window_title = t;
                    }
                    if !u.is_empty() {
                        st.active_url = u;
                    }
                    if !dom.is_empty() {
                        st.accessibility_summary = dom;
                    }
                }
                st.cursor_x = loc.rel_x.round() as i32;
                st.cursor_y = loc.rel_y.round() as i32;
                if let Some(hwnd_val) = hwnd_opt {
                    if let Some((sx, sy, _, _, origin_x, origin_y)) =
                        win32_desktop::compute_browser_screen_coords_for_hwnd(hwnd_val, &loc)
                    {
                        st.screen_cursor_x = sx;
                        st.screen_cursor_y = sy;
                        st.capture_origin_x = origin_x;
                        st.capture_origin_y = origin_y;
                    }
                }
                st.cursor_action = match action {
                    "type_text" => "type".into(),
                    "move_cursor" => "move".into(),
                    _ => "click".into(),
                };
                st.action_badge = log_msg;
                if skip_screenshot {
                    st.screenshot_data_url = None;
                } else if let Some(shot) = cdp_shot {
                    if let Some((pw, ph)) = png_dimensions_from_data_url(&shot) {
                        st.width = pw;
                        st.height = ph;
                    }
                    st.screenshot_data_url = Some(shot);
                    st.capture_coord_space = "cdp_viewport".into();
                    st.capture_scale = 1.0;
                }
                st.verified_text = if text_owned.is_empty() {
                    None
                } else {
                    Some(text_owned)
                };
                st.verification_ok = Some(true);
            });
            return Ok(Some(next_st));
        }

        let Some(hwnd_val) = hwnd_opt else {
            return Ok(None);
        };

        let action_owned = action.to_string();
        let text_owned = args
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let notifier = self.pre_action_notifier();
        let outcome = self.with_foreground_input(async {
            if self.is_abort_requested() {
                return Err(anyhow!("Aborted: active desktop automation was cancelled"));
            }
            spawn_foreground_worker(move || win32_desktop::perform_real_window_rect_action(
                hwnd_val,
                &action_owned,
                &loc,
                &text_owned,
                skip_screenshot,
                Some(&notifier),
            ))
            .await
            .map_err(|e| anyhow!("Browser Win32 click join error: {e}"))?
        }).await?;

        self.push_action_log(outcome.log_summary.clone());
        let next_st = self.update_state(|st| {
            st.mode = "win32_desktop".into();
            apply_phase_and_glow_override(st, args, outcome.active);
            st.active_window_title = outcome.window_title;
            st.cursor_x = outcome.cursor_x;
            st.cursor_y = outcome.cursor_y;
            st.screen_cursor_x = outcome.screen_cursor_x;
            st.screen_cursor_y = outcome.screen_cursor_y;
            st.capture_origin_x = outcome.capture_origin_x;
            st.capture_origin_y = outcome.capture_origin_y;
            st.cursor_action = outcome.cursor_action;
            st.action_badge = outcome.log_summary;
            st.mon_x = outcome.mon_x;
            st.mon_y = outcome.mon_y;
            st.mon_width = outcome.mon_width;
            st.mon_height = outcome.mon_height;
            st.mon_scale = outcome.mon_scale;
            if skip_screenshot {
                st.screenshot_data_url = None;
            } else if outcome.png_data_url.is_some() {
                st.width = outcome.width;
                st.height = outcome.height;
                st.capture_scale = outcome.capture_scale;
                st.capture_coord_space = "screen".into();
                st.screenshot_data_url = outcome.png_data_url;
            }
            st.accessibility_summary = outcome.windows_summary;
            st.verified_text = outcome.verified_text;
            st.verification_ok = outcome.verification_ok;
        });
        Ok(Some(next_st))
    }

    #[cfg(windows)]
    async fn try_cdp_window_action(
        &self,
        action: &str,
        args: &Value,
    ) -> Result<Option<BotComputerState>> {
        let req_app = args
            .get("app")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_ascii_lowercase();
        if !req_app.is_empty()
            && !matches!(
                req_app.as_str(),
                "chrome" | "google chrome" | "chrome.exe" | "edge" | "msedge" | "msedge.exe" | "brave" | "browser"
            )
        {
            return Ok(None);
        }

        let target_is_browser = {
            let mode_is_browser = self
                .state
                .lock()
                .ok()
                .is_some_and(|st| st.mode == "browser");
            let meta_is_browser = self.target_meta.lock().ok().and_then(|g| g.clone()).is_some_and(
                |(_pid, proc_name)| {
                    let low = proc_name.to_ascii_lowercase();
                    low.contains("chrome") || low.contains("msedge") || low.contains("brave")
                },
            );
            let explicit_browser_mode =
                args.get("mode").and_then(|v| v.as_str()) == Some("browser") || !req_app.is_empty();
            mode_is_browser || meta_is_browser || explicit_browser_mode
        };
        if !target_is_browser {
            return Ok(None);
        }

        if self.cdp_session.lock().await.is_none() {
            if !self.ensure_native_chrome_devtools_attached().await {
                return Ok(None);
            }
        }
        let Some(sess) = self.cdp_session.lock().await.clone() else {
            return Ok(None);
        };
        let real_mouse = args.get("real_mouse").and_then(|v| v.as_bool()).unwrap_or(false);
        if real_mouse {
            return Ok(None);
        }

        let skip_screenshot = args
            .get("skip_screenshot")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        match action {
            "click" | "double_click" | "right_click" => {
                let raw_x = args.get("x").and_then(|v| v.as_i64()).map(|n| n as i32);
                let raw_y = args.get("y").and_then(|v| v.as_i64()).map(|n| n as i32);
                let (Some(x_raw), Some(y_raw)) = (raw_x, raw_y) else {
                    return Ok(None);
                };
                let (cap_scale, coord_space, shot_w, shot_h) = self
                    .state
                    .lock()
                    .ok()
                    .map(|s| (s.capture_scale, s.capture_coord_space.clone(), s.width, s.height))
                    .unwrap_or((1.0, "screen".into(), 0, 0));
                let Ok(geom) = sess
                    .ws_pool
                    .send_command(
                        "Runtime.evaluate",
                        json!({
                            "expression": "(() => ({ oh: window.outerHeight, ih: window.innerHeight, ow: window.outerWidth, iw: window.innerWidth, dpr: window.devicePixelRatio || 1 }))()",
                            "returnByValue": true
                        }),
                    )
                    .await
                else {
                    return Ok(None);
                };
                let val = geom.pointer("/result/value").cloned().unwrap_or(json!({}));
                let oh = val.get("oh").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let ih = val.get("ih").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let ow = val.get("ow").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let iw = val.get("iw").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let dpr = val.get("dpr").and_then(|v| v.as_f64()).filter(|&d| d > 0.0).unwrap_or(1.0);
                let mapped = if coord_space == "cdp_viewport" {
                    compute_cdp_direct_viewport_coords(x_raw, y_raw, cap_scale, shot_w, shot_h, iw, ih, dpr)
                } else {
                    compute_cdp_viewport_coords(x_raw, y_raw, cap_scale, ow, iw, oh, ih, dpr)
                };
                let Some((vx, vy)) = mapped else {
                    return Ok(None);
                };
                let button = if action == "right_click" { "right" } else { "left" };
                let clicks = if action == "double_click" { 2 } else { 1 };
                cdp_dispatch_mouse_click(&sess.ws_pool, vx, vy, button, clicks).await?;
                let _ = cdp_wait_animation_frame(&sess.ws_pool).await;
            }
            "type_text" | "set_text" => {
                let txt = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                if txt.is_empty() {
                    return Ok(None);
                }
                let Ok(focused) = sess
                    .ws_pool
                    .send_command(
                        "Runtime.evaluate",
                        json!({
                            "expression": "(() => { const a = document.activeElement; return Boolean(a && (a.isContentEditable || ['INPUT','TEXTAREA','SELECT'].includes(a.tagName))); })()",
                            "returnByValue": true
                        }),
                    )
                    .await
                else {
                    return Ok(None);
                };
                let dom_input_focused = focused
                    .pointer("/result/value")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if !dom_input_focused {
                    return Ok(None);
                }
                if action == "set_text" || args.get("replace").and_then(|v| v.as_bool()).unwrap_or(false) {
                    let _ = sess
                        .ws_pool
                        .send_command(
                            "Runtime.evaluate",
                            json!({
                                "expression": "(() => { const a = document.activeElement; if (a && 'value' in a) { a.value = ''; a.dispatchEvent(new Event('input', { bubbles: true })); } else if (a && a.isContentEditable) { a.textContent = ''; } })()",
                                "returnByValue": true
                            }),
                        )
                        .await;
                }
                cdp_dispatch_key_text(&sess.ws_pool, txt).await?;
                let _ = cdp_wait_animation_frame(&sess.ws_pool).await;
            }
            "press_key" => {
                let raw_key = args
                    .get("key")
                    .or_else(|| args.get("keys"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let Ok(spec) = crate::browser_cdp::cdp_key_spec(raw_key) else {
                    return Ok(None);
                };
                let mut down = json!({
                    "type": if spec.text.is_some() { "keyDown" } else { "rawKeyDown" },
                    "key": spec.key,
                    "modifiers": spec.modifiers
                });
                if !spec.code.is_empty() {
                    down["code"] = json!(spec.code);
                }
                if spec.vk != 0 {
                    down["windowsVirtualKeyCode"] = json!(spec.vk);
                    down["nativeVirtualKeyCode"] = json!(spec.vk);
                }
                if let Some(ref t) = spec.text {
                    down["text"] = json!(t);
                    down["unmodifiedText"] = json!(t);
                }
                let _ = sess.ws_pool.send_command("Input.dispatchKeyEvent", down).await;

                let mut up = json!({
                    "type": "keyUp",
                    "key": spec.key,
                    "modifiers": spec.modifiers
                });
                if !spec.code.is_empty() {
                    up["code"] = json!(spec.code);
                }
                if spec.vk != 0 {
                    up["windowsVirtualKeyCode"] = json!(spec.vk);
                    up["nativeVirtualKeyCode"] = json!(spec.vk);
                }
                let _ = sess.ws_pool.send_command("Input.dispatchKeyEvent", up).await;
                let _ = cdp_wait_animation_frame(&sess.ws_pool).await;
            }
            "scroll" => {
                let raw_dx = args.get("delta_x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let raw_dy = args.get("delta_y").and_then(|v| v.as_f64()).unwrap_or(320.0);
                let (cap_scale, coord_space, shot_w, shot_h) = self
                    .state
                    .lock()
                    .ok()
                    .map(|s| (s.capture_scale, s.capture_coord_space.clone(), s.width, s.height))
                    .unwrap_or((1.0, "screen".into(), 0, 0));
                let geom = sess
                    .ws_pool
                    .send_command(
                        "Runtime.evaluate",
                        json!({
                            "expression": "(() => ({ oh: window.outerHeight, ih: window.innerHeight, ow: window.outerWidth, iw: window.innerWidth, dpr: window.devicePixelRatio || 1 }))()",
                            "returnByValue": true
                        }),
                    )
                    .await
                    .ok();
                let val = geom
                    .as_ref()
                    .and_then(|g| g.pointer("/result/value"))
                    .cloned()
                    .unwrap_or(json!({}));
                let oh = val.get("oh").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let ih = val.get("ih").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let ow = val.get("ow").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let iw = val.get("iw").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let dpr = val
                    .get("dpr")
                    .and_then(|v| v.as_f64())
                    .filter(|&d| d > 0.0)
                    .unwrap_or(1.0);
                let (x, y) = if let (Some(rx), Some(ry)) = (
                    args.get("x").and_then(|v| v.as_i64()).map(|n| n as i32),
                    args.get("y").and_then(|v| v.as_i64()).map(|n| n as i32),
                ) {
                    let mapped = if coord_space == "cdp_viewport" {
                        compute_cdp_direct_viewport_coords(rx, ry, cap_scale, shot_w, shot_h, iw, ih, dpr)
                    } else {
                        compute_cdp_viewport_coords(rx, ry, cap_scale, ow, iw, oh, ih, dpr)
                    };
                    if let Some((vx, vy)) = mapped {
                        (vx as f64, vy as f64)
                    } else {
                        ((iw / 2.0).max(200.0), (ih / 2.0).max(200.0))
                    }
                } else {
                    ((iw / 2.0).max(200.0), (ih / 2.0).max(200.0))
                };
                // Normalize scroll deltas from physical capture pixels into CSS pixels when DPR != 1.0
                let dx = raw_dx / dpr;
                let dy = raw_dy / dpr;
                sess.ws_pool
                    .send_command(
                        "Input.dispatchMouseEvent",
                        json!({
                            "type": "mouseWheel",
                            "x": x,
                            "y": y,
                            "deltaX": dx,
                            "deltaY": dy
                        }),
                    )
                    .await?;
                let _ = cdp_wait_animation_frame(&sess.ws_pool).await;
            }
            _ => return Ok(None),
        }

        let cdp_shot = if skip_screenshot {
            None
        } else {
            cdp_capture_screenshot(&sess.ws_pool).await.ok()
        };
        let meta = cdp_inspect_page(&sess.ws_pool).await.ok();
        let log_msg = format!("CDP {action} on active Chrome/Chromium tab without focus steal");
        self.push_action_log(log_msg.clone());
        let next_st = self.update_state(|st| {
            st.mode = "browser".into();
            apply_phase_and_glow_override(st, args, true);
            if let Some((t, u, dom)) = meta {
                if !t.is_empty() {
                    st.active_window_title = t;
                }
                if !u.is_empty() {
                    st.active_url = u;
                }
                if !dom.is_empty() {
                    st.accessibility_summary = dom;
                }
            }
            st.action_badge = log_msg;
            if skip_screenshot {
                st.screenshot_data_url = None;
            } else if let Some(shot) = cdp_shot {
                if let Some((pw, ph)) = png_dimensions_from_data_url(&shot) {
                    st.width = pw;
                    st.height = ph;
                }
                st.screenshot_data_url = Some(shot);
                st.capture_coord_space = "cdp_viewport".into();
                st.capture_scale = 1.0;
            }
            st.verification_ok = Some(true);
        });
        Ok(Some(next_st))
    }

    async fn execute_win32_action(&self, action: &str, args: &Value) -> Result<BotComputerState> {
        #[cfg(not(windows))]
        {
            let _ = (action, args);
            return Err(anyhow!("Win32 Desktop automation is supported on Windows hosts only"));
        }

        #[cfg(windows)]
        {
            let t0 = std::time::Instant::now();
            let action_owned = action.to_string();
            let mut args_owned = args.clone();
            let skip_screenshot = args
                .get("skip_screenshot")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut spec_x: Option<i32> = None;
            let mut spec_y: Option<i32> = None;

            let ref_candidate = args_owned
                .get("ref_id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .or_else(|| {
                    args_owned
                        .get("selector")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| is_uia_ref_token(s))
                        .map(|s| s.to_string())
                });
            let mut bg_invoked_msg: Option<String> = None;
            let mut resolved_ref_meta: Option<crate::skydive_native::UiaElementRef> = None;
            if let Some(ref rid) = ref_candidate {
                if let Ok(refs) = self.last_uia_refs.lock() {
                    if let Some(r) = crate::skydive_native::lookup_uia_ref(&refs, rid) {
                        resolved_ref_meta = Some(r.clone());
                        spec_x = Some(r.center_x);
                        spec_y = Some(r.center_y);
                    }
                }
            }
            let should_verify_visual = !skip_screenshot
                && matches!(
                    action,
                    "click"
                        | "double_click"
                        | "right_click"
                        | "drag"
                        | "type_text"
                        | "set_text"
                        | "press_key"
                        | "hotkey"
                        | "scroll"
                );
            let prev_state = self.get_state();
            let pre_hwnd = self
                .target_hwnd
                .lock()
                .ok()
                .and_then(|g| *g)
                .unwrap_or_else(|| crate::skydive_native::get_foreground_window_meta().0);
            let pre_title = prev_state.active_window_title.clone();
            let pre_grid: Option<Vec<u8>> = if should_verify_visual {
                let h_opt = self.target_hwnd.lock().ok().and_then(|g| *g);
                tokio::task::spawn_blocking(move || {
                    capture_fast_raw_rgba_cross_platform(h_opt, None)
                        .ok()
                        .map(|(rgba, w, h, _, _)| compute_luma_grid_48x30_rgba(&rgba, w, h))
                })
                .await
                .ok()
                .flatten()
            } else {
                None
            };

            if is_mutating_desktop_action(action) && self.is_abort_requested() {
                return Err(anyhow!("Aborted before desktop dispatch"));
            }
            if ref_candidate.is_some() && resolved_ref_meta.is_none() {
                return Err(anyhow!("Stale UIA reference. Refresh the snapshot before retrying."));
            }
            if let Some(ref r) = resolved_ref_meta {
                if let Some(obj) = args_owned.as_object_mut() {
                    obj.insert("screen_x".into(), json!(r.center_x));
                    obj.insert("screen_y".into(), json!(r.center_y));
                    if obj.get("selector").and_then(|v| v.as_str()).is_some_and(is_uia_ref_token) {
                        obj.remove("selector");
                    }
                }
                let isolated_hint = args_owned.get("isolated").and_then(|v| v.as_bool()).unwrap_or(false);
                if !isolated_hint && matches!(action, "click" | "type_text" | "set_text") && !self.is_steer_pending() {
                    if let Some(h) = self.target_hwnd.lock().ok().and_then(|g| *g) {
                        let txt_arg = args_owned.get("text").and_then(|v| v.as_str()).map(|s| s.to_string());
                        let r_rect = (r.left, r.top, r.right, r.bottom);
                        let act_bg = action_owned.clone();
                        let result = tokio::task::spawn_blocking(move || {
                            crate::skydive_native::try_uia_background_invoke(h, r_rect, &act_bg, txt_arg)
                        }).await?;
                        match result {
                            Ok(msg) => bg_invoked_msg = Some(msg),
                            Err(err) if err.to_string().starts_with("No UIA ") => {
                                // No pattern was dispatched. Fall back to the screen coordinates.
                            }
                            Err(err) => return Err(err),
                        }
                    }
                }
            }

            if let Some((sx, sy)) = spec_x.zip(spec_y) {
                self.update_state(|s| {
                    s.speculative_target_x = Some(sx);
                    s.speculative_target_y = Some(sy);
                });
            } else if let (Some(px), Some(py)) = (
                args_owned.get("x").and_then(|v| v.as_i64()),
                args_owned.get("y").and_then(|v| v.as_i64()),
            ) {
                let prev = self.get_state();
                let sc = if prev.capture_scale > 0.0 { prev.capture_scale } else { 1.0 };
                let sx = prev.capture_origin_x + ((px as f64 / sc).round() as i32);
                let sy = prev.capture_origin_y + ((py as f64 / sc).round() as i32);
                self.update_state(|s| {
                    s.speculative_target_x = Some(sx);
                    s.speculative_target_y = Some(sy);
                });
            }

            if let Some(bg_msg) = bg_invoked_msg {
                let norm_target = resolved_ref_meta.as_ref().and_then(|r| {
                    if prev_state.width > 0 && prev_state.height > 0 {
                        let sc = if prev_state.capture_scale > 0.0 {
                            prev_state.capture_scale
                        } else {
                            1.0
                        };
                        let ix = (r.center_x - prev_state.capture_origin_x) as f64 * sc;
                        let iy = (r.center_y - prev_state.capture_origin_y) as f64 * sc;
                        Some((
                            (ix / prev_state.width as f64).clamp(0.0, 1.0) as f32,
                            (iy / prev_state.height as f64).clamp(0.0, 1.0) as f32,
                        ))
                    } else {
                        None
                    }
                });
                let uia_val_changed = bg_msg == "uia_value_verified";
                let mut post_diff = 0.0f32;
                let mut post_title = pre_title.clone();
                let mut post_hwnd = pre_hwnd;
                let mut post_snap_opt: Option<SkydiveFrameSnapshot> = None;
                if should_verify_visual {
                    let _ = self.wait_reaction_or_settle(norm_target, 55, 180).await;
                    if let Ok(Some(snap)) = self.latest_skydive_frame_with_opts(true, true, None).await {
                        post_title = snap.window_title.clone();
                        post_hwnd = snap.hwnd;
                        if let Some(ref pg) = pre_grid {
                            if let Ok(guard) = self.skydive.last_luma.lock() {
                                if let Some((_, ref post_g, _)) = *guard {
                                    post_diff = compute_grid_diff(pg, post_g);
                                } else {
                                    post_diff = snap.luma_diff;
                                }
                            }
                        } else {
                            post_diff = snap.luma_diff;
                        }
                        post_snap_opt = Some(snap);
                    }
                }
                let (verified, v_mode, v_effect) = evaluate_post_action_verification(
                    post_diff,
                    pre_hwnd != 0 && post_hwnd != 0 && pre_hwnd != post_hwnd,
                    !pre_title.is_empty() && !post_title.is_empty() && pre_title != post_title,
                    uia_val_changed,
                );
                let elapsed_ms = t0.elapsed().as_millis() as u64;
                if verified && (uia_val_changed || v_mode == "uia") {
                    self.skydive.vision_skips.fetch_add(1, Ordering::Relaxed);
                    self.skydive.uia_vision_skips.fetch_add(1, Ordering::Relaxed);
                }
                let msg_badge = format!("{bg_msg} (UIA bg · {v_effect})");
                self.push_action_log(msg_badge.clone());
                let next_st = self.update_state(|st| {
                    st.active = true;
                    st.mode = "win32_desktop".into();
                    apply_phase_and_glow_override(st, &args_owned, true);
                    st.active_gear = "fast".into();
                    st.last_action_ms = elapsed_ms;
                    st.screen_cursor_x = spec_x.unwrap_or(st.screen_cursor_x);
                    st.screen_cursor_y = spec_y.unwrap_or(st.screen_cursor_y);
                    if action == "click" { st.click_at_ms = now_epoch_ms(); }
                    st.cursor_action = if action == "click" { "click".into() } else { "type".into() };
                    st.action_badge = msg_badge;
                    st.speculative_target_x = None;
                    st.speculative_target_y = None;
                    st.uipi_blocked = false;
                    st.verification_ok = Some(verified);
                    st.vision_skipped = verified && (uia_val_changed || v_mode == "uia");
                    st.verification_mode = Some(if uia_val_changed { "uia".into() } else { v_mode.into() });
                    st.notice_kind = Some(if verified { "verified".into() } else { "no_visual_change".into() });
                    st.notice_message = Some(if verified {
                        format!("Verified via {v_mode}")
                    } else {
                        "No visual change detected after UIA invoke".into()
                    });
                    if let Some(snap) = post_snap_opt {
                        st.screenshot_data_url = Some(snap.data_url);
                        st.width = snap.width;
                        st.height = snap.height;
                        st.capture_scale = snap.capture_scale;
                        st.frame_seq = snap.frame_seq;
                    }
                });
                return Ok(next_st);
            }

            let pids_arc = self.win32_pids.clone();
            let hwnd_arc = self.target_hwnd.clone();
            let meta_arc = self.target_meta.clone();
            let cache_arc = self.uia_cache.clone();
            let uia_refs_arc = self.last_uia_refs.clone();
            let uia_md_arc = self.last_uia_markdown.clone();
            let skydive_for_abort = Arc::clone(&self.skydive);
            let notifier = self.pre_action_notifier();
            let mut win32_args = args_owned.clone();
            if should_verify_visual {
                if let Some(obj) = win32_args.as_object_mut() {
                    obj.insert("skip_screenshot".into(), json!(true));
                }
            }
            let prev_for_worker = prev_state.clone();
            let action_for_worker = action_owned.clone();

            if self.is_steer_pending() {
                let st = self.update_state(|s| {
                    s.cursor_action = "idle".into();
                    s.notice_kind = Some("steered".into());
                    s.action_badge = "Pivoted on steer".into();
                });
                return Ok(st);
            }
            let win32_res = spawn_foreground_worker(move || {
                win32_desktop::perform_hybrid_win32_action(
                    &action_for_worker,
                    &win32_args,
                    &prev_for_worker,
                    &pids_arc,
                    &hwnd_arc,
                    &meta_arc,
                    Some(&cache_arc),
                    Some(&notifier),
                    Some((&uia_refs_arc, &uia_md_arc)),
                    Some(skydive_for_abort.abort_requested.as_ref()),
                )
            })
            .await
            .map_err(|e| anyhow!("Win32 desktop worker join error: {e}"))?;

            let outcome = match win32_res {
                Ok(o) => o,
                Err(err) => {
                    let err_msg = err.to_string();
                    if is_uipi_error_message(&err_msg) {
                        // First try UIA background pattern invocation before surfacing UIPI block error.
                        let fb_hwnd = self
                            .target_hwnd
                            .lock()
                            .ok()
                            .and_then(|g| *g)
                            .unwrap_or_else(|| crate::skydive_native::get_foreground_window_meta().0);
                        let fb_rect = if let Some(ref r) = resolved_ref_meta {
                            (r.left, r.top, r.right, r.bottom)
                        } else {
                            let sx = spec_x.unwrap_or(prev_state.screen_cursor_x);
                            let sy = spec_y.unwrap_or(prev_state.screen_cursor_y);
                            (sx - 6, sy - 6, sx + 6, sy + 6)
                        };
                        let txt_arg = args_owned.get("text").and_then(|v| v.as_str()).map(String::from);
                        let act_bg = action_owned.clone();
                        let uia_fb = if fb_hwnd != 0 && matches!(action, "click" | "type_text" | "set_text") {
                            tokio::task::spawn_blocking(move || {
                                crate::skydive_native::try_uia_background_invoke(fb_hwnd, fb_rect, &act_bg, txt_arg)
                            })
                            .await
                            .ok()
                            .and_then(|r| r.ok())
                        } else {
                            None
                        };
                        if let Some(uia_msg) = uia_fb {
                            let elapsed_ms = t0.elapsed().as_millis() as u64;
                            let next_st = self.update_state(|st| {
                                st.active = true;
                                st.uipi_blocked = false;
                                st.verification_ok = Some(true);
                                st.verification_mode = Some("uia".into());
                                st.notice_kind = Some("vision_fallback_uia".into());
                                st.notice_message = Some(format!("UIPI blocked SendInput; succeeded via {uia_msg}"));
                                st.last_error = None;
                                st.last_action_ms = elapsed_ms;
                                st.action_badge = format!("{uia_msg} (UIPI->UIA fallback)");
                            });
                            return Ok(next_st);
                        }
                        self.update_state(|st| {
                            st.uipi_blocked = true;
                            st.notice_kind = Some("uipi_blocked".into());
                            st.notice_message = Some(UIPI_BLOCKED_MSG.into());
                            st.last_error = Some(UIPI_BLOCKED_MSG.into());
                            st.verification_ok = Some(false);
                            st.verification_mode = Some("uia".into());
                            st.action_badge = "Blocked by Windows UIPI".into();
                        });
                        return Err(anyhow!("{UIPI_BLOCKED_MSG}"));
                    }
                    return Err(err);
                }
            };

            // Wait for UI reaction/settle BEFORE grabbing the single post-action verification frame.
            let mut post_snap_opt: Option<SkydiveFrameSnapshot> = None;
            let mut verified_res: Option<(bool, &'static str, &'static str)> = None;
            if should_verify_visual {
                let norm_target = if prev_state.width > 0 && prev_state.height > 0 {
                    Some((
                        (outcome.cursor_x as f32 / prev_state.width as f32).clamp(0.0, 1.0),
                        (outcome.cursor_y as f32 / prev_state.height as f32).clamp(0.0, 1.0),
                    ))
                } else {
                    None
                };
                let _ = self.wait_reaction_or_settle(norm_target, 65, 220).await;
                let mut post_diff = 0.0f32;
                let mut post_title = outcome.window_title.clone();
                let mut post_hwnd = outcome.hwnd.unwrap_or(0);
                if let Ok(Some(snap)) = self.latest_skydive_frame_with_opts(true, true, None).await {
                    if !snap.window_title.is_empty() {
                        post_title = snap.window_title.clone();
                    }
                    if snap.hwnd != 0 {
                        post_hwnd = snap.hwnd;
                    }
                    if let Some(ref pg) = pre_grid {
                        if let Ok(guard) = self.skydive.last_luma.lock() {
                            if let Some((_, ref post_g, _)) = *guard {
                                post_diff = compute_grid_diff(pg, post_g);
                            } else {
                                post_diff = snap.luma_diff;
                            }
                        }
                    } else {
                        post_diff = snap.luma_diff;
                    }
                    post_snap_opt = Some(snap);
                }
                let hwnd_changed = pre_hwnd != 0 && post_hwnd != 0 && pre_hwnd != post_hwnd;
                let title_changed = !pre_title.is_empty()
                    && !post_title.is_empty()
                    && !pre_title.eq_ignore_ascii_case("Windows Desktop (Ready)")
                    && pre_title != post_title;
                let uia_changed = outcome.verification_ok == Some(true)
                    && matches!(action, "type_text" | "set_text");
                verified_res = Some(evaluate_post_action_verification(
                    post_diff,
                    hwnd_changed,
                    title_changed,
                    uia_changed,
                ));
            }

            let elapsed_ms = t0.elapsed().as_millis() as u64;
            let final_badge = if let Some((_v, _m, eff)) = verified_res {
                format!("{} · {eff}", outcome.log_summary)
            } else {
                outcome.log_summary.clone()
            };
            self.push_action_log(final_badge.clone());
            let next_st = self.update_state(|st| {
                st.active = outcome.active;
                st.mode = "win32_desktop".into();
                apply_phase_and_glow_override(st, args, outcome.active);
                st.active_gear = "fast".into();
                st.last_action_ms = elapsed_ms;
                st.speculative_target_x = None;
                st.speculative_target_y = None;
                st.uipi_blocked = false;
                st.last_error = None;
                st.desktop_name = outcome.desktop_name;
                st.active_window_title = outcome.window_title;
                st.active_url = String::new();
                st.cursor_x = outcome.cursor_x;
                st.cursor_y = outcome.cursor_y;
                st.screen_cursor_x = outcome.screen_cursor_x;
                st.screen_cursor_y = outcome.screen_cursor_y;
                st.capture_origin_x = outcome.capture_origin_x;
                st.capture_origin_y = outcome.capture_origin_y;
                st.cursor_action = outcome.cursor_action;
                st.action_badge = final_badge;
                st.mon_x = outcome.mon_x;
                st.mon_y = outcome.mon_y;
                st.mon_width = outcome.mon_width;
                st.mon_height = outcome.mon_height;
                st.mon_scale = outcome.mon_scale;
                if skip_screenshot && action != "capture_screen" {
                    st.screenshot_data_url = None;
                } else if let Some(snap) = post_snap_opt {
                    st.width = snap.width;
                    st.height = snap.height;
                    st.capture_scale = snap.capture_scale;
                    st.capture_origin_x = snap.origin_x;
                    st.capture_origin_y = snap.origin_y;
                    st.capture_coord_space = "screen".into();
                    st.frame_seq = snap.frame_seq;
                    st.screenshot_data_url = Some(snap.data_url);
                } else if outcome.png_data_url.is_some() {
                    st.width = outcome.width;
                    st.height = outcome.height;
                    st.capture_scale = outcome.capture_scale;
                    st.capture_coord_space = "screen".into();
                    st.screenshot_data_url = outcome.png_data_url;
                }
                st.accessibility_summary = outcome.windows_summary;
                st.verified_text = outcome.verified_text;
                if let Some((verified, v_mode, _eff)) = verified_res {
                    st.verification_ok = Some(verified);
                    st.verification_mode = Some(v_mode.into());
                    st.notice_kind = Some(if verified {
                        "verified".into()
                    } else {
                        "no_visual_change".into()
                    });
                    st.notice_message = Some(if verified {
                        format!("Verified ({v_mode})")
                    } else {
                        "No visual change detected after action".into()
                    });
                } else {
                    st.verification_ok = outcome.verification_ok;
                }
            });
            if matches!(
                action,
                "click" | "double_click" | "right_click" | "move_cursor" | "drag" | "type_text" | "set_text"
            ) {
                self.record_agent_cursor_pos(next_st.screen_cursor_x, next_st.screen_cursor_y);
            }
            Ok(next_st)
        }
    }

    pub async fn close_session(&self) -> Result<BotComputerState> {
        self.stop_skydive_live_feed();
        self.clear_ephemeral_frame();
        let old_cdp = {
            let mut guard = self.cdp_session.lock().await;
            guard.take()
        };
        if let Some(ref cdp) = old_cdp {
            cdp.ws_pool.close().await;
        }
        #[cfg(windows)]
        {
            if let Ok(mut h) = self.target_hwnd.lock() {
                *h = None;
            }
            if let Ok(mut m) = self.target_meta.lock() {
                *m = None;
            }
            let mut pids: Vec<u32> = self
                .win32_pids
                .lock()
                .map(|mut p| std::mem::take(&mut *p))
                .unwrap_or_default();
            if let Some(ref cdp) = old_cdp {
                if cdp.pid != 0 && !pids.contains(&cdp.pid) {
                    pids.push(cdp.pid);
                }
            }
            win32_desktop::terminate_pids(&pids);
        }
        if let Some(cdp) = old_cdp {
            if cdp.is_ephemeral {
                let _ = std::fs::remove_dir_all(&cdp.profile_dir);
            }
        }
        self.clear_uia_cache();
        if let Ok(mut refs) = self.last_uia_refs.lock() {
            refs.clear();
        }
        if let Ok(mut md) = self.last_uia_markdown.lock() {
            md.clear();
        }
        self.skydive.abort_requested.store(false, Ordering::SeqCst);
        self.steer_pending.store(false, Ordering::SeqCst);
        if let Ok(mut q) = self.steer_queue.lock() {
            q.clear();
        }
        if let Ok(mut dh) = self.skydive.last_dhash.lock() {
            *dh = None;
        }
        let prev_vis = self.get_state().visible_in_ui;
        let reset = self.update_state(|st| {
            *st = BotComputerState::default();
            st.visible_in_ui = prev_vis;
            st.active = false;
            st.phase = "idle".into();
            st.glow_mode = "none".into();
        });
        Ok(reset)
    }
}

#[cfg(test)]
#[tokio::test]
async fn foreground_lease_survives_canceled_waiter_until_native_work_releases_it() {
    let dir = tempfile::tempdir().unwrap();
    let desktop = std::sync::Arc::new(BotDesktopManager::new(dir.path().to_path_buf()));
    let (started, entered) = tokio::sync::oneshot::channel();
    let (release, wait_for_release) = std::sync::mpsc::channel();
    let job_desktop = desktop.clone();
    let request = tokio::spawn(async move {
        job_desktop.with_foreground_input(async {
            job_desktop.with_foreground_input(async {
                spawn_foreground_worker(move || {
                    started.send(()).unwrap();
                    wait_for_release.recv().unwrap();
                })
                .await
                .unwrap();
            }).await
        }).await
    });
    tokio::time::timeout(std::time::Duration::from_secs(2), entered)
        .await.unwrap().unwrap();
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert!(desktop.desktop_action_lock.try_lock().is_err());
    release.send(()).unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        desktop.with_foreground_input(async {}),
    ).await.unwrap();
}

pub fn score_app_match(app_name: &str, query: &str) -> i32 {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return 10;
    }
    let name_l = app_name.trim().to_ascii_lowercase();
    let mut base = if name_l == q {
        1000
    } else if name_l.starts_with(&q) {
        600
    } else if name_l.contains(&q) {
        350
    } else {
        let tokens: Vec<&str> = q
            .split(|c: char| !c.is_alphanumeric())
            .filter(|t| t.len() >= 2)
            .collect();
        let mut s = 0i32;
        for tok in tokens {
            if name_l == tok {
                s += 200;
            } else if name_l.contains(tok) {
                s += 90;
            }
        }
        s
    };
    if base > 0 {
        if q == "roblox" && !q.contains("studio") {
            if name_l.contains("player") {
                base += 80;
            } else if name_l.contains("studio") {
                base -= 40;
            }
        }
        if name_l.contains("uninstall") || name_l.contains("installer") {
            base = (base - 250).max(1);
        }
    }
    base
}

pub fn find_installed_browser_path() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![
        PathBuf::from(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
    ];
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(&local);
        candidates.push(base.join("Google\\Chrome\\Application\\chrome.exe"));
    }
    candidates.push(PathBuf::from(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"));
    candidates.push(PathBuf::from(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"));
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(local);
        candidates.push(base.join("Microsoft\\Edge\\Application\\msedge.exe"));
        candidates.push(base.join("BraveSoftware\\Brave-Browser\\Application\\brave.exe"));
    }
    candidates.into_iter().find(|p| p.exists())
}

pub fn terminate_process_pid(pid: u32) {
    #[cfg(windows)]
    if pid != 0 {
        win32_desktop::terminate_pids(&[pid]);
    }
    #[cfg(not(windows))]
    let _ = pid;
}

#[cfg(windows)]
pub fn launch_visible_cdp_browser(
    browser_exe: &Path,
    cdp_port: u16,
    profile_dir: &Path,
    url: &str,
) -> Result<u32> {
    win32_desktop::launch_visible_browser_process(browser_exe, cdp_port, profile_dir, url)
}

#[cfg(windows)]
pub fn launch_visible_cdp_browser_with_profile(
    browser_exe: &Path,
    cdp_port: u16,
    profile_dir: &Path,
    url: &str,
    profile_directory: Option<&str>,
    executable_path: Option<&str>,
) -> Result<u32> {
    win32_desktop::launch_visible_browser_process_with_profile(
        browser_exe,
        cdp_port,
        profile_dir,
        url,
        profile_directory,
        executable_path,
    )
}

pub fn build_browser_launch_args(
    browser_exe: &Path,
    cdp_port: u16,
    profile_dir: &Path,
    url: &str,
    profile_directory: Option<&str>,
    executable_path: Option<&str>,
) -> String {
    let exe = executable_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| browser_exe.to_path_buf());
    let profile_dir_flag = profile_directory
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|pd| format!(" --profile-directory=\"{}\"", pd.replace('"', "")))
        .unwrap_or_default();
    format!(
        "\"{}\" --new-window --no-first-run --no-default-browser-check --disable-blink-features=AutomationControlled --remote-debugging-port={} --user-data-dir=\"{}\"{} \"{}\"",
        exe.to_string_lossy(),
        cdp_port,
        profile_dir.to_string_lossy(),
        profile_dir_flag,
        url.replace('"', "")
    )
}

pub fn compute_cdp_viewport_coords(
    x_raw: i32,
    y_raw: i32,
    cap_scale: f64,
    ow: f64,
    iw: f64,
    oh: f64,
    ih: f64,
    dpr: f64,
) -> Option<(f64, f64)> {
    if iw <= 10.0 || ih <= 10.0 {
        return None;
    }
    let eff_dpr = if dpr > 0.0 { dpr } else { 1.0 };
    let win_x = upscale_image_coord(x_raw, cap_scale) as f64;
    let win_y = upscale_image_coord(y_raw, cap_scale) as f64;
    let win_css_x = win_x / eff_dpr;
    let win_css_y = win_y / eff_dpr;
    let border_x = ((ow - iw) / 2.0).max(0.0);
    let top_chrome = (oh - ih - 8.0).max(52.0);
    let vx = win_css_x - border_x;
    let vy = win_css_y - top_chrome;
    if vy < 0.0 || vy > ih || vx < 0.0 || vx > iw {
        return None;
    }
    Some((vx, vy))
}

pub fn png_dimensions_from_data_url(data_url: &str) -> Option<(u32, u32)> {
    let b64 = data_url.strip_prefix("data:image/png;base64,")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    None
}

pub fn compute_cdp_direct_viewport_coords(
    x_raw: i32,
    y_raw: i32,
    cap_scale: f64,
    img_w: u32,
    img_h: u32,
    iw: f64,
    ih: f64,
    dpr: f64,
) -> Option<(f64, f64)> {
    if iw <= 10.0 || ih <= 10.0 {
        return None;
    }
    let eff_dpr = if dpr > 0.0 { dpr } else { 1.0 };
    let ux = upscale_image_coord(x_raw, cap_scale) as f64;
    let uy = upscale_image_coord(y_raw, cap_scale) as f64;
    let (vx, vy) = if img_w > 10 && img_h > 10 {
        (ux * (iw / (img_w as f64)), uy * (ih / (img_h as f64)))
    } else {
        (ux / eff_dpr, uy / eff_dpr)
    };
    if vx < 0.0 || vx > iw || vy < 0.0 || vy > ih {
        return None;
    }
    Some((vx, vy))
}

pub fn upscale_image_coord(coord: i32, capture_scale: f64) -> i32 {
    if capture_scale > 0.0 && (capture_scale - 1.0).abs() > 1e-6 {
        ((coord as f64) / capture_scale).round() as i32
    } else {
        coord
    }
}

pub fn normalize_virtual_screen_coord(coord: i32, origin: i32, extent: i32) -> i32 {
    // SendInput uses 16.16 absolute coordinates. Aim at pixel centers, including
    // on the negative side of the virtual desktop, and preserve edge endpoints.
    let pixels = i64::from(extent.max(1));
    let offset = i64::from(coord) - i64::from(origin);
    if offset <= 0 { return 0; }
    if offset >= pixels - 1 { return 65535; }
    (((offset * 2 + 1) * 32768) / pixels) as i32
}

#[inline]
pub fn is_pointer_within_tolerance(actual: (i32, i32), target: (i32, i32), max_delta: i32) -> bool {
    let tol = max_delta.max(0);
    (actual.0 - target.0).abs() <= tol && (actual.1 - target.1).abs() <= tol
}

pub fn is_frame_all_black_grid(pixels: &[u8], width: u32, height: u32) -> bool {
    if width == 0 || height == 0 || pixels.len() < (width as usize) * (height as usize) * 4 {
        return true;
    }
    for gy in 0..8u32 {
        let y = ((gy * 2 + 1) * height / 16).min(height - 1);
        for gx in 0..8u32 {
            let x = ((gx * 2 + 1) * width / 16).min(width - 1);
            let idx = ((y * width + x) * 4) as usize;
            if pixels[idx] != 0 || pixels[idx + 1] != 0 || pixels[idx + 2] != 0 {
                return false;
            }
        }
    }
    true
}

pub fn win32_text_send_succeeded(replace: bool, send_ok: isize, msg_result: usize) -> bool {
    if replace {
        send_ok != 0 && msg_result != 0
    } else {
        send_ok != 0
    }
}

pub fn map_press_key_vk_with_shift(key_name: &str) -> Result<(u16, bool)> {
    let raw = key_name;
    let trimmed = raw.trim();
    if trimmed.is_empty() && raw != " " {
        return Err(anyhow!("press_key requires a non-empty key name"));
    }
    let lower = trimmed.to_ascii_lowercase();
    let vk = match lower.as_str() {
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "escape" | "esc" => 0x1B,
        "backspace" | "bksp" => 0x08,
        "space" | "spacebar" => 0x20,
        _ if raw == " " => 0x20,
        "up" | "arrowup" | "arrow_up" => 0x26,
        "down" | "arrowdown" | "arrow_down" => 0x28,
        "left" | "arrowleft" | "arrow_left" => 0x25,
        "right" | "arrowright" | "arrow_right" => 0x27,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "page_up" | "pgup" | "prior" => 0x21,
        "pagedown" | "page_down" | "pgdn" | "next" => 0x22,
        "insert" | "ins" => 0x2D,
        "delete" | "del" => 0x2E,
        "capslock" | "caps_lock" => 0x14,
        "numlock" | "num_lock" => 0x90,
        "scrolllock" | "scroll_lock" => 0x91,
        "printscreen" | "prtsc" | "snapshot" => 0x2C,
        "pause" | "break" => 0x13,
        "shift" | "lshift" => 0x10,
        "ctrl" | "control" | "lctrl" => 0x11,
        "alt" | "menu" | "lalt" => 0x12,
        "win" | "lwin" | "super" | "meta" => 0x5B,
        "f1" => 0x70,
        "f2" => 0x71,
        "f3" => 0x72,
        "f4" => 0x73,
        "f5" => 0x74,
        "f6" => 0x75,
        "f7" => 0x76,
        "f8" => 0x77,
        "f9" => 0x78,
        "f10" => 0x79,
        "f11" => 0x7A,
        "f12" => 0x7B,
        _ => {
            let mut chars = trimmed.chars();
            if let (Some(ch), None) = (chars.next(), chars.next()) {
                if ch.is_ascii_alphanumeric() {
                    let shift = ch.is_ascii_uppercase();
                    return Ok((ch.to_ascii_uppercase() as u16, shift));
                }
                #[cfg(windows)]
                {
                    let scan = unsafe {
                        windows_sys::Win32::UI::Input::KeyboardAndMouse::VkKeyScanW(ch as u16)
                    };
                    if scan != -1 {
                        let vk_code = (scan as u16) & 0x00FF;
                        let shift_state = ((scan as u16) >> 8) & 0x00FF;
                        if vk_code != 0 {
                            return Ok((vk_code, (shift_state & 1) != 0));
                        }
                    }
                }
            }
            return Err(anyhow!("Unknown key name '{key_name}'"));
        }
    };
    Ok((vk, false))
}

pub fn map_press_key_vk(key_name: &str) -> Result<u16> {
    map_press_key_vk_with_shift(key_name).map(|(vk, _)| vk)
}

// In shortcut notation the letter names a physical key. Ctrl+Z and Ctrl+z
// both mean Undo. Only a standalone uppercase character implies Shift.
fn hotkey_virtual_keys(keys: &[String]) -> Result<Vec<u16>> {
    anyhow::ensure!(!keys.is_empty(), "No keys specified for hotkey");
    let mut vks = Vec::with_capacity(keys.len() + 1);
    let mut needs_shift = false;
    for key in keys {
        let (vk, shifted) = map_press_key_vk_with_shift(key)?;
        let named_letter = keys.len() > 1 && matches!(key.trim().as_bytes(), [b'A'..=b'Z']);
        needs_shift |= shifted && !named_letter;
        vks.push(vk);
    }
    const SHIFT: u16 = 0x10;
    if needs_shift && !vks.contains(&SHIFT) {
        vks.insert(0, SHIFT);
    }
    Ok(vks)
}

#[cfg(windows)]
pub fn tile_browser_side_by_side(pid_hint: u32, title_hint: &str) -> Result<Option<isize>> {
    win32_desktop::tile_side_by_side_windows(pid_hint, title_hint)
}

pub fn discover_installed_apps(query: Option<&str>) -> Vec<DiscoveredApp> {
    #[cfg(windows)]
    {
        return win32_desktop::discover_windows_apps_impl(query);
    }
    #[cfg(not(windows))]
    {
        let _ = query;
        Vec::new()
    }
}

pub fn get_visible_windows() -> Vec<VisibleWindowInfo> {
    #[cfg(windows)]
    {
        return win32_desktop::get_visible_windows_impl();
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

pub fn get_visible_windows_for_desktop(isolated: bool) -> Vec<VisibleWindowInfo> {
    #[cfg(windows)]
    {
        return win32_desktop::get_visible_windows_on_desktop_impl(isolated);
    }
    #[cfg(not(windows))]
    {
        let _ = isolated;
        Vec::new()
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CaptureRegion {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

pub fn validate_capture_region(region: &CaptureRegion) -> Result<()> {
    if region.width <= 0 || region.height <= 0 || region.width > 16_384 || region.height > 16_384 {
        return Err(anyhow!(
            "Invalid capture region dimensions ({}x{}): width and height must be in 1..=16384",
            region.width,
            region.height
        ));
    }
    #[cfg(windows)]
    {
        if let Some((vx, vy, vw, vh)) = win32_desktop::virtual_screen_bounds() {
            if vw > 0 && vh > 0 {
                let r_right = region.x as i64 + region.width as i64;
                let r_bottom = region.y as i64 + region.height as i64;
                let v_right = vx as i64 + vw as i64;
                let v_bottom = vy as i64 + vh as i64;
                if (region.x as i64) < (vx as i64)
                    || (region.y as i64) < (vy as i64)
                    || r_right > v_right
                    || r_bottom > v_bottom
                {
                    return Err(anyhow!(
                        "Invalid capture region ({},{} {}x{}): outside virtual desktop bounds ({},{} {}x{})",
                        region.x,
                        region.y,
                        region.width,
                        region.height,
                        vx,
                        vy,
                        vw,
                        vh
                    ));
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        if region.x < 0 || region.y < 0 {
            return Err(anyhow!(
                "Invalid capture region origin ({}, {}): x and y must be non-negative",
                region.x,
                region.y
            ));
        }
    }
    Ok(())
}

pub fn capture_desktop_screen(
    hwnd_opt: Option<isize>,
    cursor_pos: Option<(i32, i32)>,
) -> Result<ScreenCaptureResult> {
    #[cfg(windows)]
    {
        return win32_desktop::capture_desktop_screen_impl(hwnd_opt, cursor_pos);
    }
    #[cfg(not(windows))]
    {
        let _ = (hwnd_opt, cursor_pos);
        Err(anyhow!("Desktop screen capture is only supported on Windows"))
    }
}

pub fn send_vk_tap_global(vk: u16) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_vk_tap_global_impl(vk);
    }
    #[cfg(not(windows))]
    {
        let _ = vk;
        Err(anyhow!("Global key injection is only supported on Windows"))
    }
}

pub fn send_game_scancode_key_hold(
    vk: u16,
    with_shift: bool,
    hold_ms: u64,
    cancel_check: impl Fn() -> Result<()>,
) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_game_scancode_key_hold_impl(
            vk,
            with_shift,
            hold_ms,
            cancel_check,
        );
    }
    #[cfg(not(windows))]
    {
        let _ = (vk, with_shift, hold_ms, cancel_check);
        Err(anyhow!("Global scan-code key injection is only supported on Windows"))
    }
}

/// Pure helper used by scan-code dispatch and unit tests to verify RAII key-up ordering
/// even when cancelled or unwinding mid-hold.
#[cfg(test)]
pub(crate) fn run_scancode_hold_with_guard(
    hold_ms: u64,
    mut send_event: impl FnMut(u16, bool),
    pressed_vks: &[u16],
    mut cancel_check: impl FnMut() -> Result<()>,
) -> Result<()> {
    struct Guard<'a, F: FnMut(u16, bool)> {
        vks: &'a [u16],
        send: F,
    }
    impl<'a, F: FnMut(u16, bool)> Drop for Guard<'a, F> {
        fn drop(&mut self) {
            for &vk in self.vks.iter().rev() {
                (self.send)(vk, true);
            }
        }
    }
    let guard = Guard {
        vks: pressed_vks,
        send: &mut send_event,
    };
    for &vk in pressed_vks {
        (guard.send)(vk, false);
    }
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_millis(hold_ms.clamp(12, 1200));
    loop {
        cancel_check()?;
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        std::thread::sleep(
            deadline
                .saturating_duration_since(now)
                .min(std::time::Duration::from_millis(15)),
        );
    }
    drop(guard);
    Ok(())
}

pub fn send_unicode_text_global(text: &str) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_unicode_text_via_sendinput(text, false);
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err(anyhow!("Global text injection is only supported on Windows"))
    }
}

pub fn send_unicode_text_paced(text: &str) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_unicode_text_paced_impl(text);
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err(anyhow!("Paced text injection is only supported on Windows"))
    }
}

pub fn paste_text_preserving_clipboard(text: &str) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::paste_text_preserving_clipboard_impl(text);
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err(anyhow!("Clipboard-safe paste is only supported on Windows"))
    }
}

pub fn bring_window_to_foreground_for_input(hwnd: isize) -> bool {
    #[cfg(windows)]
    {
        return win32_desktop::bring_window_to_foreground_for_input_impl(hwnd);
    }
    #[cfg(not(windows))]
    {
        let _ = hwnd;
        false
    }
}

pub fn launch_visible_executable(exe: &str, args: &[&str]) -> Result<u32> {
    let exe_clean = exe.trim();
    if exe_clean.is_empty() {
        return Err(anyhow!("Executable path must not be empty"));
    }
    if exe_clean.contains('\0') || args.iter().any(|a| a.contains('\0')) {
        return Err(anyhow!("Executable path or arguments contain NUL byte"));
    }
    #[cfg(windows)]
    {
        return win32_desktop::launch_visible_executable_impl(exe_clean, args);
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        Err(anyhow!("Visible executable launch requires Windows host"))
    }
}

pub fn restore_and_activate_window(raw_hwnd: isize) -> bool {
    #[cfg(windows)]
    {
        return win32_desktop::restore_and_activate_window_impl(raw_hwnd);
    }
    #[cfg(not(windows))]
    {
        let _ = raw_hwnd;
        false
    }
}

pub(crate) fn quote_win32_arg(arg: &str) -> String {
    if arg.is_empty() {
        return "\"\"".to_string();
    }
    let needs_quotes = arg
        .chars()
        .any(|c| c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '"');
    if !needs_quotes {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        match ch {
            '\\' => {
                backslashes += 1;
            }
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

pub(crate) fn format_win32_command_line(exe: &str, args: &[&str]) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote_win32_arg(exe));
    for arg in args {
        parts.push(quote_win32_arg(arg));
    }
    parts.join(" ")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RestorePlan {
    pub show_cmd: Option<i32>,
    pub restores_maximized: bool,
}

pub(crate) fn plan_window_restore(
    is_iconic: bool,
    is_visible: bool,
    wp_flags: u32,
    wp_show_cmd: u32,
) -> RestorePlan {
    const SW_SHOWMINIMIZED_U32: u32 = 2;
    const SW_SHOWMAXIMIZED_U32: u32 = 3;
    const SW_SHOW_I32: i32 = 5;
    const SW_RESTORE_I32: i32 = 9;
    const WPF_RESTORETOMAXIMIZED_U32: u32 = 2;

    let restores_maximized =
        (wp_flags & WPF_RESTORETOMAXIMIZED_U32) != 0 || wp_show_cmd == SW_SHOWMAXIMIZED_U32;
    if is_iconic || wp_show_cmd == SW_SHOWMINIMIZED_U32 {
        RestorePlan {
            show_cmd: Some(SW_RESTORE_I32),
            restores_maximized,
        }
    } else if !is_visible {
        RestorePlan {
            show_cmd: Some(SW_SHOW_I32),
            restores_maximized,
        }
    } else {
        RestorePlan {
            show_cmd: None,
            restores_maximized,
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct LaunchWindowCandidate {
    pub title: String,
    pub class_name: String,
    pub width: i32,
    pub height: i32,
    pub is_visible: bool,
    pub is_iconic: bool,
    pub is_new: bool,
    pub matches_spawned_pid: bool,
    pub matches_query: bool,
    pub was_before_iconic: bool,
}

pub(crate) fn is_browser_launch_query(app_lower: &str) -> bool {
    matches!(
        app_lower.trim(),
        "chrome"
            | "google chrome"
            | "chrome.exe"
            | "edge"
            | "microsoft edge"
            | "msedge"
            | "msedge.exe"
            | "brave"
            | "browser"
    )
}

pub(crate) fn is_usable_chrome_window(c: &LaunchWindowCandidate) -> bool {
    if !c.is_visible || c.title.trim().is_empty() {
        return false;
    }
    if c.class_name.eq_ignore_ascii_case("Chrome_WidgetWin_0") {
        return false;
    }
    if !c.is_iconic {
        if c.width <= 0 || c.height <= 0 {
            return false;
        }
        if c.class_name.eq_ignore_ascii_case("Chrome_WidgetWin_1")
            && (c.width < 200 || c.height < 120)
        {
            return false;
        }
        if c.width <= 80 || c.height <= 50 {
            return false;
        }
    }
    true
}

pub(crate) fn select_best_launch_window_idx(
    candidates: &[LaunchWindowCandidate],
    app_lower: &str,
) -> Option<usize> {
    let browser_q = is_browser_launch_query(app_lower);
    let usable = |c: &LaunchWindowCandidate| {
        if browser_q {
            is_usable_chrome_window(c)
        } else {
            c.is_visible && (c.is_iconic || (c.width > 80 && c.height > 50))
        }
    };
    let area = |c: &LaunchWindowCandidate| -> i64 {
        (c.width.max(0) as i64) * (c.height.max(0) as i64)
    };
    let pick_max = |pred: &dyn Fn(&LaunchWindowCandidate) -> bool| -> Option<usize> {
        candidates
            .iter()
            .enumerate()
            .filter(|(_, c)| usable(c) && pred(c))
            .max_by_key(|(_, c)| area(c))
            .map(|(i, _)| i)
    };
    pick_max(&|c| c.matches_spawned_pid && !c.is_iconic && c.is_new)
        .or_else(|| pick_max(&|c| c.matches_spawned_pid && !c.is_iconic))
        .or_else(|| pick_max(&|c| c.is_new && c.matches_query && !c.is_iconic))
        .or_else(|| pick_max(&|c| c.was_before_iconic && !c.is_iconic && c.matches_query))
        .or_else(|| pick_max(&|c| c.matches_spawned_pid && c.is_iconic))
        .or_else(|| pick_max(&|c| c.is_new && c.matches_query && c.is_iconic))
}

pub fn capture_point_patch_signature(px: i32, py: i32, radius: i32) -> Option<Vec<u8>> {
    #[cfg(windows)]
    {
        return win32_desktop::capture_point_patch_signature_impl(px, py, radius);
    }
    #[cfg(not(windows))]
    {
        let _ = (px, py, radius);
        None
    }
}

const PATCH_CELL_DELTA_THRESHOLD: u8 = 8;

/// Computes the fraction (`0.0..=1.0`) of downsampled patch cells that changed meaningfully.
pub fn patch_diff_ratio(a: &[u8], b: &[u8]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let changed = a
        .iter()
        .zip(b.iter())
        .filter(|(&x, &y)| x.abs_diff(y) >= PATCH_CELL_DELTA_THRESHOLD)
        .count();
    (changed as f32) / (a.len() as f32)
}

pub fn hamming_u64(a: u64, b: u64) -> u32 {
    (a ^ b).count_ones()
}

/// Decodes a JPEG/image data URL (or raw base64) and computes its 64-bit 8x8 dHash.
pub fn compute_jpeg_dhash(data_url: &str) -> Option<u64> {
    let trimmed = data_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let b64_payload = if let Some((_, rest)) = trimmed.split_once(";base64,") {
        rest
    } else if trimmed.starts_with("data:") {
        return None;
    } else {
        trimmed
    };
    let bytes = B64.decode(b64_payload.trim()).ok()?;
    let img = image::load_from_memory(&bytes).ok()?;
    let rgba = img.to_rgba8();
    Some(compute_dhash_8x8_rgba(rgba.as_raw(), rgba.width(), rgba.height()))
}

#[cfg(all(test, windows))]
pub(crate) fn read_clipboard_unicode_for_test() -> Result<String> {
    win32_desktop::read_clipboard_unicode_impl()
}

#[cfg(all(test, windows))]
pub(crate) fn write_clipboard_unicode_for_test(text: &str) -> Result<()> {
    win32_desktop::write_clipboard_unicode_impl(text)
}

pub fn send_hotkey_global(keys: &[String]) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_hotkey_combo(keys);
    }
    #[cfg(not(windows))]
    {
        let _ = keys;
        Err(anyhow!("Global hotkey injection is only supported on Windows"))
    }
}

pub fn send_wheel_atomic_restore(screen_x: i32, screen_y: i32, delta_y: i32) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_wheel_atomic_restore_impl(screen_x, screen_y, delta_y);
    }
    #[cfg(not(windows))]
    {
        let _ = (screen_x, screen_y, delta_y);
        Err(anyhow!("Global mouse wheel injection is only supported on Windows"))
    }
}

pub fn send_mouse_action_atomic_restore(screen_x: i32, screen_y: i32, action: &str) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_mouse_action_atomic_restore_impl(screen_x, screen_y, action);
    }
    #[cfg(not(windows))]
    {
        let _ = (screen_x, screen_y, action);
        Err(anyhow!("Global mouse injection is only supported on Windows"))
    }
}

pub fn open_external_url(raw_url: &str) -> Result<()> {
    let parsed = url::Url::parse(raw_url.trim())
        .map_err(|e| anyhow!("Invalid URL '{raw_url}': {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow!("Only http/https URLs may be opened externally"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(anyhow!("Refused URL with embedded credentials"));
    }
    #[cfg(windows)]
    {
        return win32_desktop::shell_execute_open(parsed.as_str(), None);
    }
    #[cfg(not(windows))]
    {
        Err(anyhow!("External URL launch is only supported on Windows"))
    }
}

pub fn capture_desktop_region(region: CaptureRegion) -> Result<ScreenCaptureResult> {
    validate_capture_region(&region)?;
    #[cfg(windows)]
    {
        return win32_desktop::capture_desktop_region_impl(region);
    }
    #[cfg(not(windows))]
    {
        let _ = region;
        Err(anyhow!("Desktop region capture is only supported on Windows"))
    }
}

pub fn read_windows_clipboard_text(known_secrets: &[String], redact: bool) -> Result<String> {
    #[cfg(windows)]
    {
        let raw = win32_desktop::read_clipboard_unicode_impl()?;
        if redact {
            Ok(crate::security::redact_sensitive_text(&raw, known_secrets))
        } else {
            Ok(raw)
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (known_secrets, redact);
        Err(anyhow!("Clipboard read is only supported on Windows"))
    }
}

pub fn write_windows_clipboard_text(text: &str) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::write_clipboard_unicode_impl(text);
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err(anyhow!("Clipboard write is only supported on Windows"))
    }
}

#[cfg(test)]
pub(crate) static CLIPBOARD_TEST_LOCK: tokio::sync::Mutex<()> =
    tokio::sync::Mutex::const_new(());

fn pick_free_local_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(9229)
}

async fn cdp_navigate_url(pool: &CdpWsHandle, url: &str) -> Result<()> {
    let _ = pool.send_command("Page.navigate", json!({ "url": url })).await?;
    Ok(())
}

#[cfg(windows)]
async fn cdp_wait_dom_ready(pool: &CdpWsHandle, max_wait_ms: u64) -> bool {
    let mut elapsed = 0u64;
    let mut idx = 0usize;
    let schedule = [25u64, 25, 50, 50, 100];
    loop {
        if let Ok(res) = pool
            .send_command(
                "Runtime.evaluate",
                json!({
                    "expression": "document.readyState",
                    "returnByValue": true
                }),
            )
            .await
        {
            if let Some(rs) = res.pointer("/result/value").and_then(|v| v.as_str()) {
                if rs == "complete" || rs == "interactive" {
                    return true;
                }
            }
        }
        if elapsed >= max_wait_ms {
            return false;
        }
        let step = schedule.get(idx).copied().unwrap_or(100);
        idx += 1;
        tokio::time::sleep(std::time::Duration::from_millis(step)).await;
        elapsed += step;
    }
}

#[cfg(windows)]
async fn cdp_wait_animation_frame(pool: &CdpWsHandle) -> Result<()> {
    let _ = pool
        .send_command(
            "Runtime.evaluate",
            json!({
                "expression": "new Promise(resolve => requestAnimationFrame(() => resolve(true)))",
                "awaitPromise": true,
                "returnByValue": true
            }),
        )
        .await?;
    Ok(())
}

#[cfg(windows)]
async fn cdp_dispatch_mouse_move(pool: &CdpWsHandle, x: f64, y: f64) -> Result<()> {
    pool.send_command(
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": x, "y": y }),
    )
    .await?;
    Ok(())
}

#[cfg(windows)]
async fn cdp_dispatch_mouse_click(
    pool: &CdpWsHandle,
    x: f64,
    y: f64,
    button: &str,
    click_count: i64,
) -> Result<()> {
    pool.send_command(
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": x, "y": y }),
    )
    .await?;
    let total = click_count.max(1).min(3);
    for seq in 1..=total {
        pool.send_command(
            "Input.dispatchMouseEvent",
            json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "clickCount": seq }),
        )
        .await?;
        pool.send_command(
            "Input.dispatchMouseEvent",
            json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "clickCount": seq }),
        )
        .await?;
        if seq < total {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    }
    Ok(())
}

#[cfg(windows)]
async fn cdp_dispatch_key_text(pool: &CdpWsHandle, text: &str) -> Result<()> {
    pool.send_command("Input.insertText", json!({ "text": text }))
        .await?;
    Ok(())
}

async fn cdp_inspect_page(pool: &CdpWsHandle) -> Result<(String, String, String)> {
    let expr = r#"(() => {
        const els = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"]'))
            .filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 4 && r.height > 4 && r.bottom >= 0 && r.top <= window.innerHeight;
            })
            .slice(0, 24)
            .map(el => {
                const r = el.getBoundingClientRect();
                const txt = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 48);
                const idHint = el.id ? '#' + el.id : (el.name ? el.tagName.toLowerCase() + '[name="' + el.name + '"]' : el.tagName.toLowerCase());
                return `${idHint} "${txt}" [${Math.round(r.left + r.width/2)}, ${Math.round(r.top + r.height/2)}]`;
            });
        return JSON.stringify({
            title: document.title || '',
            url: location.href || '',
            items: els
        });
    })()"#;
    let res = pool
        .send_command(
            "Runtime.evaluate",
            json!({ "expression": expr, "returnByValue": true }),
        )
        .await?;
    let raw = res
        .pointer("/result/value")
        .and_then(|v| v.as_str())
        .unwrap_or("{}");
    let parsed: Value = serde_json::from_str(raw).unwrap_or(json!({}));
    let title = parsed.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let url = parsed.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let items: Vec<String> = parsed
        .get("items")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
        .unwrap_or_default();
    Ok((title, url, items.join("\n")))
}

async fn cdp_capture_screenshot(pool: &CdpWsHandle) -> Result<String> {
    let res = pool
        .send_command("Page.captureScreenshot", json!({ "format": "png" }))
        .await?;
    let b64 = res
        .get("data")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("Empty CDP screenshot"))?;
    Ok(format!("data:image/png;base64,{b64}"))
}

#[derive(Debug, Clone)]
pub struct CdpLocatedSelector {
    pub rel_x: f64,
    pub rel_y: f64,
    pub dpr: f64,
    pub vv_scale: f64,
    pub vv_offset_x: f64,
    pub vv_offset_y: f64,
    pub css_vp_width: f64,
    pub css_vp_height: f64,
    pub inner_w: f64,
    pub inner_h: f64,
    pub label: String,
}

pub fn compute_browser_viewport_screen_coords(
    win_left: i32,
    win_top: i32,
    client_left: i32,
    client_top: i32,
    client_right: i32,
    client_bottom: i32,
    mon_scale: f64,
    loc: &CdpLocatedSelector,
) -> (i32, i32, i32, i32, i32, i32) {
    let safe_mon_scale = if mon_scale > 0.0 { mon_scale } else { 1.0 };
    let dpr = if loc.dpr > 0.0 { loc.dpr } else { safe_mon_scale };
    let browser_zoom = (dpr / safe_mon_scale.max(0.5)).max(0.25);
    let vv_scale = if loc.vv_scale > 0.0 { loc.vv_scale } else { 1.0 };
    let eff_scale = safe_mon_scale * browser_zoom * vv_scale;

    let client_h_px = (client_bottom - client_top).max(1);
    let layout_h_css = if loc.inner_h > 0.0 {
        loc.inner_h
    } else {
        loc.css_vp_height * vv_scale
    };
    let vp_h_px = ((layout_h_css * safe_mon_scale * browser_zoom).round() as i32).clamp(1, client_h_px);

    // Web content starts at client_left even when a right-side vertical scrollbar shrinks css_vp_width,
    // and layout_h_css keeps viewport_top aligned below Chrome chrome without horizontal-scrollbar drift.
    let viewport_left = client_left;
    let viewport_top = (client_bottom - vp_h_px).max(client_top);
    let _ = client_right;

    let screen_x = viewport_left + ((loc.rel_x - loc.vv_offset_x) * eff_scale).round() as i32;
    let screen_y = viewport_top + ((loc.rel_y - loc.vv_offset_y) * eff_scale).round() as i32;
    let win_cx = (screen_x - win_left).max(0);
    let win_cy = (screen_y - win_top).max(0);
    (screen_x, screen_y, win_cx, win_cy, win_left, win_top)
}

#[cfg(windows)]
async fn cdp_locate_selector(
    pool: &CdpWsHandle,
    selector: &str,
) -> Result<Option<CdpLocatedSelector>> {
    let sel_json = serde_json::to_string(selector)?;
    let expr = format!(
        r#"(async () => {{
            const el = document.querySelector({sel_json});
            if (!el) return null;
            el.scrollIntoView({{ block: 'center', inline: 'center' }});
            await new Promise(resolve => requestAnimationFrame(resolve));
            const r = el.getBoundingClientRect();
            const vv = window.visualViewport;
            return JSON.stringify({{
                x: r.left + r.width / 2,
                y: r.top + r.height / 2,
                dpr: window.devicePixelRatio || 1,
                vvScale: (vv && vv.scale) ? vv.scale : 1,
                vvOffsetLeft: (vv && typeof vv.offsetLeft === 'number') ? vv.offsetLeft : 0,
                vvOffsetTop: (vv && typeof vv.offsetTop === 'number') ? vv.offsetTop : 0,
                innerH: window.innerHeight || 1,
                innerW: window.innerWidth || 1,
                label: (el.innerText || el.getAttribute('aria-label') || el.tagName || '').trim().slice(0, 60)
            }});
        }})()"#
    );
    let res = pool
        .send_command(
            "Runtime.evaluate",
            json!({ "expression": expr, "awaitPromise": true, "returnByValue": true }),
        )
        .await?;
    let Some(raw) = res.pointer("/result/value").and_then(|v| v.as_str()) else {
        return Ok(None);
    };
    let v: Value = serde_json::from_str(raw)?;
    let metrics = pool
        .send_command("Page.getLayoutMetrics", json!({}))
        .await
        .ok();
    let inner_w = v.get("innerW").and_then(|x| x.as_f64()).unwrap_or(1280.0);
    let inner_h = v.get("innerH").and_then(|x| x.as_f64()).unwrap_or(760.0);
    let css_vp_width = metrics
        .as_ref()
        .and_then(|m| m.pointer("/cssVisualViewport/clientWidth"))
        .and_then(|x| x.as_f64())
        .unwrap_or(inner_w);
    let css_vp_height = metrics
        .as_ref()
        .and_then(|m| m.pointer("/cssVisualViewport/clientHeight"))
        .and_then(|x| x.as_f64())
        .unwrap_or(inner_h);
    let vv_scale = metrics
        .as_ref()
        .and_then(|m| m.pointer("/cssVisualViewport/scale"))
        .and_then(|x| x.as_f64())
        .filter(|&s| s > 0.0)
        .unwrap_or_else(|| v.get("vvScale").and_then(|x| x.as_f64()).unwrap_or(1.0));
    let vv_offset_x = metrics
        .as_ref()
        .and_then(|m| m.pointer("/cssVisualViewport/offsetX"))
        .and_then(|x| x.as_f64())
        .unwrap_or_else(|| v.get("vvOffsetLeft").and_then(|x| x.as_f64()).unwrap_or(0.0));
    let vv_offset_y = metrics
        .as_ref()
        .and_then(|m| m.pointer("/cssVisualViewport/offsetY"))
        .and_then(|x| x.as_f64())
        .unwrap_or_else(|| v.get("vvOffsetTop").and_then(|x| x.as_f64()).unwrap_or(0.0));

    Ok(Some(CdpLocatedSelector {
        rel_x: v.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0),
        rel_y: v.get("y").and_then(|x| x.as_f64()).unwrap_or(0.0),
        dpr: v.get("dpr").and_then(|x| x.as_f64()).unwrap_or(1.0),
        vv_scale,
        vv_offset_x,
        vv_offset_y,
        css_vp_width,
        css_vp_height,
        inner_w,
        inner_h,
        label: v
            .get("label")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string(),
    }))
}

fn apply_phase_and_glow_override(st: &mut BotComputerState, args: &Value, active: bool) {
    let req_phase = args
        .get("phase")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let req_glow = args
        .get("glow_mode")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    let terminal_phase = req_phase
        .as_deref()
        .is_some_and(|p| matches!(p, "idle" | "done" | "error"));

    if !active || terminal_phase {
        st.active = false;
        st.glow_mode = "none".into();
        st.phase = req_phase.unwrap_or_else(|| "idle".into());
        st.cursor_action = "idle".into();
        return;
    }

    st.active = true;
    // Blue-only edge glow during ALL active automation phases (planning / executing / verifying).
    st.glow_mode = "blue".into();
    if let Some(p) = req_phase {
        st.phase = p;
    } else if req_glow.as_deref() == Some("blue") && matches!(st.phase.as_str(), "idle" | "done" | "error") {
        st.phase = "planning".into();
    } else if matches!(st.phase.as_str(), "idle" | "done" | "error") {
        st.phase = "executing".into();
    }
}

fn is_interactive_desktop_action(action: &str) -> bool {
    matches!(
        action,
        "click"
            | "double_click"
            | "right_click"
            | "drag"
            | "type_text"
            | "set_text"
            | "press_key"
            | "scroll"
            | "move_cursor"
            | "attach_window"
    )
}

pub fn text_matches_readback(readback: &str, expected: &str) -> bool {
    let norm_actual = readback.replace("\r\n", "\n").replace('\r', "\n");
    let norm_expected = expected.replace("\r\n", "\n").replace('\r', "\n");
    if norm_expected.is_empty() {
        return true;
    }
    if norm_actual.contains(&norm_expected) {
        return true;
    }
    let trimmed_exp = norm_expected.trim();
    if !trimmed_exp.is_empty() && norm_actual.contains(trimmed_exp) {
        return true;
    }
    false
}

/// Encodes an RGBA pixel buffer into a crisp PNG data URI after stamping a virtual bot cursor overlay.
pub fn encode_rgba_with_cursor_to_png_data_url(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    cursor_x: i32,
    cursor_y: i32,
) -> Result<String> {
    if cursor_x >= 0 && cursor_y >= 0 {
        draw_virtual_cursor(rgba, width as i32, height as i32, cursor_x, cursor_y);
    }
    let mut png_bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        encoder.set_filter(png::FilterType::Sub);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(rgba)?;
    }
    Ok(format!("data:image/png;base64,{}", B64.encode(png_bytes)))
}

fn draw_virtual_cursor(rgba: &mut [u8], w: i32, h: i32, cx: i32, cy: i32) {
    for dy in 0..16 {
        let row_w = ((dy * 10) / 15).max(1);
        for dx in 0..=row_w {
            let px = cx + dx;
            let py = cy + dy;
            if px < 0 || py < 0 || px >= w || py >= h {
                continue;
            }
            let idx = ((py * w + px) * 4) as usize;
            if idx + 3 >= rgba.len() {
                continue;
            }
            let is_border = dx == 0 || dx == row_w || dy == 15;
            if is_border {
                rgba[idx] = 255;
                rgba[idx + 1] = 255;
                rgba[idx + 2] = 255;
                rgba[idx + 3] = 255;
            } else {
                rgba[idx] = 56;
                rgba[idx + 1] = 189;
                rgba[idx + 2] = 248;
                rgba[idx + 3] = 255;
            }
        }
    }
}

pub fn ensure_dpi_aware() {
    #[cfg(windows)]
    win32_desktop::ensure_per_monitor_dpi_aware();
}

pub fn capture_fast_raw_rgba_cross_platform(
    hwnd_opt: Option<isize>,
    cursor_pos: Option<(i32, i32)>,
) -> Result<(Vec<u8>, u32, u32, isize, String)> {
    #[cfg(windows)]
    {
        return win32_desktop::capture_fast_raw_rgba_impl(hwnd_opt, cursor_pos);
    }
    #[cfg(not(windows))]
    {
        let _ = (hwnd_opt, cursor_pos);
        Err(anyhow!("Fast live desktop capture requires Windows"))
    }
}

pub fn send_wheel_delta_cross_platform(screen_x: i32, screen_y: i32, delta_y: i32) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_wheel_delta_at(screen_x, screen_y, delta_y);
    }
    #[cfg(not(windows))]
    {
        let _ = (screen_x, screen_y, delta_y);
        Err(anyhow!("Mouse wheel injection requires Windows"))
    }
}

pub(crate) fn split_wheel_delta_notches(delta_y: i32) -> Vec<i32> {
    if delta_y == 0 {
        return Vec::new();
    }
    let notches = (delta_y.saturating_abs().saturating_add(60) / 120).clamp(1, 8) as usize;
    let step_delta = if delta_y > 0 { -120 } else { 120 };
    vec![step_delta; notches]
}

pub fn close_window_by_hwnd(hwnd: isize) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::close_window_by_hwnd_impl(hwnd);
    }
    #[cfg(not(windows))]
    {
        if hwnd == 0 {
            return Err(anyhow!("Cannot close invalid window handle (hwnd=0)"));
        }
        Err(anyhow!("Window close by HWND requires Windows"))
    }
}

pub fn is_window_open_and_visible(hwnd: isize) -> bool {
    #[cfg(windows)]
    {
        return win32_desktop::is_window_open_and_visible_impl(hwnd);
    }
    #[cfg(not(windows))]
    {
        let _ = hwnd;
        false
    }
}

pub fn is_window_minimized(hwnd: isize) -> bool {
    #[cfg(windows)]
    {
        return win32_desktop::is_window_minimized_impl(hwnd);
    }
    #[cfg(not(windows))]
    {
        let _ = hwnd;
        false
    }
}

pub fn set_window_state_by_hwnd(hwnd: isize, state: &str) -> Result<()> {
    let norm = state.trim().to_ascii_lowercase();
    if !matches!(norm.as_str(), "minimize" | "maximize" | "restore") {
        return Err(anyhow!(
            "Invalid window state '{state}' (expected minimize, maximize, or restore)"
        ));
    }
    if hwnd == 0 {
        return Err(anyhow!(
            "Cannot change state of invalid window handle (hwnd=0)"
        ));
    }
    #[cfg(windows)]
    {
        return win32_desktop::set_window_state_by_hwnd_impl(hwnd, &norm);
    }
    #[cfg(not(windows))]
    {
        let _ = (hwnd, norm);
        Err(anyhow!("Window state control by HWND requires Windows"))
    }
}

pub fn resize_window_by_hwnd(hwnd: isize, width: i32, height: i32) -> Result<()> {
    let (clamped_w, clamped_h) = clamp_window_resize_dims(width, height);
    if hwnd == 0 {
        return Err(anyhow!("Cannot resize invalid window handle (hwnd=0)"));
    }
    #[cfg(windows)]
    {
        return win32_desktop::resize_window_by_hwnd_impl(hwnd, clamped_w, clamped_h);
    }
    #[cfg(not(windows))]
    {
        let _ = (hwnd, clamped_w, clamped_h);
        Err(anyhow!("Window resize by HWND requires Windows"))
    }
}

pub fn send_drag_atomic_restore(x1: i32, y1: i32, x2: i32, y2: i32) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_drag_atomic_restore_impl(x1, y1, x2, y2);
    }
    #[cfg(not(windows))]
    {
        let _ = (x1, y1, x2, y2);
        Err(anyhow!("Atomic drag requires Windows"))
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct DrawShape {
    #[serde(rename = "type", alias = "kind", default)]
    pub kind: String,
    #[serde(default)]
    pub cx: Option<f64>,
    #[serde(default)]
    pub cy: Option<f64>,
    #[serde(default)]
    pub r: Option<f64>,
    #[serde(default)]
    pub rx: Option<f64>,
    #[serde(default)]
    pub ry: Option<f64>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub w: Option<f64>,
    #[serde(default)]
    pub h: Option<f64>,
    #[serde(default)]
    pub x2: Option<f64>,
    #[serde(default)]
    pub y2: Option<f64>,
    #[serde(default)]
    pub start_deg: Option<f64>,
    #[serde(default)]
    pub end_deg: Option<f64>,
    #[serde(default)]
    pub sides: Option<usize>,
    #[serde(default)]
    pub points: Option<usize>,
    #[serde(default)]
    pub inner_ratio: Option<f64>,
    #[serde(default)]
    pub segments: Option<usize>,
}

/// Linearly subdivides a polyline so consecutive points are at most `max_step_px` apart.
pub(crate) fn subdivide_polyline(pts: &[(i32, i32)], max_step_px: f64) -> Vec<(i32, i32)> {
    if pts.len() <= 1 {
        return pts.to_vec();
    }
    let step = max_step_px.max(1.0);
    let mut out = Vec::with_capacity(pts.len() * 2);
    out.push(pts[0]);
    for win in pts.windows(2) {
        let (x0, y0) = win[0];
        let (x1, y1) = win[1];
        let dx = (x1 - x0) as f64;
        let dy = (y1 - y0) as f64;
        let dist = dx.hypot(dy);
        if dist <= step {
            if (x1, y1) != *out.last().unwrap() {
                out.push((x1, y1));
            }
            continue;
        }
        let n = (dist / step).ceil().clamp(1.0, 256.0) as usize;
        for i in 1..=n {
            let t = i as f64 / n as f64;
            let pt = ((x0 as f64 + dx * t).round() as i32, (y0 as f64 + dy * t).round() as i32);
            if pt != *out.last().unwrap() {
                out.push(pt);
            }
        }
    }
    out
}

/// Smoothly resamples a polyline via Catmull-Rom interpolation (falls back to linear for <3 points).
pub(crate) fn catmull_rom_resample(pts: &[(i32, i32)], step_px: f64) -> Vec<(i32, i32)> {
    if pts.len() < 3 {
        return subdivide_polyline(pts, step_px);
    }
    let step = step_px.max(1.0);
    let mut out = Vec::with_capacity(pts.len() * 4);
    out.push(pts[0]);
    let n = pts.len();
    for i in 0..n - 1 {
        let p1 = (pts[i].0 as f64, pts[i].1 as f64);
        let p2 = (pts[i + 1].0 as f64, pts[i + 1].1 as f64);
        let p0 = if i == 0 {
            (2.0 * p1.0 - p2.0, 2.0 * p1.1 - p2.1)
        } else {
            (pts[i - 1].0 as f64, pts[i - 1].1 as f64)
        };
        let p3 = if i + 2 >= n {
            (2.0 * p2.0 - p1.0, 2.0 * p2.1 - p1.1)
        } else {
            (pts[i + 2].0 as f64, pts[i + 2].1 as f64)
        };
        let dist = (p2.0 - p1.0).hypot(p2.1 - p1.1);
        let samples = (dist / step).ceil().clamp(2.0, 64.0) as usize;
        for s in 1..=samples {
            let t = s as f64 / samples as f64;
            let t2 = t * t;
            let t3 = t2 * t;
            let x = 0.5
                * ((2.0 * p1.0)
                    + (-p0.0 + p2.0) * t
                    + (2.0 * p0.0 - 5.0 * p1.0 + 4.0 * p2.0 - p3.0) * t2
                    + (-p0.0 + 3.0 * p1.0 - 3.0 * p2.0 + p3.0) * t3);
            let y = 0.5
                * ((2.0 * p1.1)
                    + (-p0.1 + p2.1) * t
                    + (2.0 * p0.1 - 5.0 * p1.1 + 4.0 * p2.1 - p3.1) * t2
                    + (-p0.1 + 3.0 * p1.1 - 3.0 * p2.1 + p3.1) * t3);
            let pt = (x.round() as i32, y.round() as i32);
            if pt != *out.last().unwrap() {
                out.push(pt);
            }
        }
    }
    out
}

/// Expands a parametric shape (circle, ellipse, arc, rect, line, polygon, star) into a stroke polyline.
pub(crate) fn expand_shape_to_stroke(shape: &DrawShape) -> Option<Vec<(f64, f64)>> {
    let kind = shape.kind.trim().to_ascii_lowercase();
    let finite = |v: Option<f64>| v.filter(|f| f.is_finite());
    match kind.as_str() {
        "circle" | "ellipse" => {
            let cx = finite(shape.cx)?;
            let cy = finite(shape.cy)?;
            let rx = finite(shape.rx).or_else(|| finite(shape.r))?;
            let ry = finite(shape.ry).or_else(|| finite(shape.r))?;
            if rx <= 0.0 || ry <= 0.0 {
                return None;
            }
            let segs = shape.segments.unwrap_or(36).clamp(8, 128);
            let mut pts = Vec::with_capacity(segs + 1);
            for i in 0..=segs {
                let a = std::f64::consts::TAU * (i as f64 / segs as f64);
                pts.push((cx + rx * a.cos(), cy + ry * a.sin()));
            }
            Some(pts)
        }
        "arc" => {
            let cx = finite(shape.cx)?;
            let cy = finite(shape.cy)?;
            let rx = finite(shape.rx).or_else(|| finite(shape.r))?;
            let ry = finite(shape.ry).or_else(|| finite(shape.r))?;
            if rx <= 0.0 || ry <= 0.0 {
                return None;
            }
            let start = finite(shape.start_deg).unwrap_or(0.0);
            let end = finite(shape.end_deg).unwrap_or(180.0);
            let segs = shape.segments.unwrap_or(24).clamp(4, 128);
            let mut pts = Vec::with_capacity(segs + 1);
            for i in 0..=segs {
                let deg = start + (end - start) * (i as f64 / segs as f64);
                let a = deg.to_radians();
                pts.push((cx + rx * a.cos(), cy + ry * a.sin()));
            }
            Some(pts)
        }
        "rect" | "rectangle" | "box" => {
            let (x0, y0, x1, y1) = if let (Some(x), Some(y), Some(w), Some(h)) =
                (finite(shape.x), finite(shape.y), finite(shape.w), finite(shape.h))
            {
                if w.abs() < 0.5 || h.abs() < 0.5 {
                    return None;
                }
                (x, y, x + w, y + h)
            } else if let (Some(x), Some(y), Some(x2), Some(y2)) =
                (finite(shape.x), finite(shape.y), finite(shape.x2), finite(shape.y2))
            {
                (x, y, x2, y2)
            } else if let (Some(cx), Some(cy), Some(rx), Some(ry)) = (
                finite(shape.cx),
                finite(shape.cy),
                finite(shape.rx).or_else(|| finite(shape.r)),
                finite(shape.ry).or_else(|| finite(shape.r)),
            ) {
                (cx - rx, cy - ry, cx + rx, cy + ry)
            } else {
                return None;
            };
            Some(vec![(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)])
        }
        "line" => {
            let x0 = finite(shape.x)?;
            let y0 = finite(shape.y)?;
            let x1 = finite(shape.x2)?;
            let y1 = finite(shape.y2)?;
            Some(vec![(x0, y0), (x1, y1)])
        }
        "polygon" => {
            let cx = finite(shape.cx)?;
            let cy = finite(shape.cy)?;
            let rx = finite(shape.rx).or_else(|| finite(shape.r))?;
            let ry = finite(shape.ry).or_else(|| finite(shape.r))?;
            let sides = shape.sides.or(shape.points).unwrap_or(3).clamp(3, 64);
            let start = finite(shape.start_deg).unwrap_or(-90.0);
            let mut pts = Vec::with_capacity(sides + 1);
            for i in 0..=sides {
                let a = (start + 360.0 * (i as f64 / sides as f64)).to_radians();
                pts.push((cx + rx * a.cos(), cy + ry * a.sin()));
            }
            Some(pts)
        }
        "star" => {
            let cx = finite(shape.cx)?;
            let cy = finite(shape.cy)?;
            let r_out = finite(shape.r).or_else(|| finite(shape.rx))?;
            let ratio = finite(shape.inner_ratio).unwrap_or(0.45).clamp(0.1, 0.9);
            let r_in = r_out * ratio;
            let count = shape.points.or(shape.sides).unwrap_or(5).clamp(3, 24);
            let start = finite(shape.start_deg).unwrap_or(-90.0);
            let total = count * 2;
            let mut pts = Vec::with_capacity(total + 1);
            for i in 0..=total {
                let rad = if i % 2 == 0 { r_out } else { r_in };
                let a = (start + 360.0 * (i as f64 / total as f64)).to_radians();
                pts.push((cx + rad * a.cos(), cy + rad * a.sin()));
            }
            Some(pts)
        }
        _ => None,
    }
}

/// Builds a bottom-up 32-bpp opaque BGRA `CF_DIB` buffer (40-byte `BITMAPINFOHEADER` + pixels).
pub(crate) fn build_cf_dib_bytes(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>> {
    if width == 0 || height == 0 || width > 8192 || height > 8192 {
        return Err(anyhow!("Invalid CF_DIB image dimensions ({width}x{height})"));
    }
    let px_count = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| anyhow!("CF_DIB pixel count overflow"))?;
    let img_bytes = px_count
        .checked_mul(4)
        .ok_or_else(|| anyhow!("CF_DIB byte count overflow"))?;
    if rgba.len() != img_bytes {
        return Err(anyhow!(
            "CF_DIB RGBA buffer length mismatch: got {}, expected {img_bytes}",
            rgba.len()
        ));
    }
    let mut out = Vec::with_capacity(40 + img_bytes);
    // BITMAPINFOHEADER (40 bytes, little-endian, bottom-up biHeight > 0, BI_RGB = 0)
    out.extend_from_slice(&40u32.to_le_bytes()); // biSize
    out.extend_from_slice(&(width as i32).to_le_bytes()); // biWidth
    out.extend_from_slice(&(height as i32).to_le_bytes()); // biHeight (positive = bottom-up)
    out.extend_from_slice(&1u16.to_le_bytes()); // biPlanes
    out.extend_from_slice(&32u16.to_le_bytes()); // biBitCount
    out.extend_from_slice(&0u32.to_le_bytes()); // biCompression (BI_RGB)
    out.extend_from_slice(&(img_bytes as u32).to_le_bytes()); // biSizeImage
    out.extend_from_slice(&0i32.to_le_bytes()); // biXPelsPerMeter
    out.extend_from_slice(&0i32.to_le_bytes()); // biYPelsPerMeter
    out.extend_from_slice(&0u32.to_le_bytes()); // biClrUsed
    out.extend_from_slice(&0u32.to_le_bytes()); // biClrImportant

    let row_bytes = (width as usize) * 4;
    for y in (0..height as usize).rev() {
        let row = &rgba[y * row_bytes..(y + 1) * row_bytes];
        for px in row.chunks_exact(4) {
            out.push(px[2]); // B
            out.push(px[1]); // G
            out.push(px[0]); // R
            out.push(255); // A (opaque so Paint/Excalidraw never show transparent holes)
        }
    }
    Ok(out)
}

pub fn send_draw_strokes_paced(
    strokes: &[Vec<(i32, i32)>],
    smooth: bool,
    pace_ms: u64,
    target_hwnd: isize,
    cancelled: impl Fn() -> bool,
) -> Result<usize> {
    #[cfg(windows)]
    {
        return win32_desktop::send_draw_strokes_paced_impl(strokes, smooth, pace_ms, target_hwnd, cancelled);
    }
    #[cfg(not(windows))]
    {
        let _ = (strokes, smooth, pace_ms, target_hwnd, cancelled);
        Err(anyhow!("Native stroke drawing requires Windows"))
    }
}

pub fn send_drag_extended(
    x1: i32,
    y1: i32,
    x2: i32,
    y2: i32,
    button: &str,
    modifiers: &[String],
    use_relative: bool,
    target_hwnd: isize,
    cancelled: impl Fn() -> bool,
) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::send_drag_extended_impl(
            x1,
            y1,
            x2,
            y2,
            button,
            modifiers,
            use_relative,
            target_hwnd,
            cancelled,
        );
    }
    #[cfg(not(windows))]
    {
        let _ = (x1, y1, x2, y2, button, modifiers, use_relative, target_hwnd, cancelled);
        Err(anyhow!("Extended drag requires Windows"))
    }
}

pub fn write_rgba_to_clipboard_dib(rgba: &[u8], width: u32, height: u32) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::write_rgba_to_clipboard_dib_impl(rgba, width, height);
    }
    #[cfg(not(windows))]
    {
        let _ = (rgba, width, height);
        Err(anyhow!("CF_DIB clipboard write requires Windows"))
    }
}

pub fn capture_window_or_rect_to_clipboard(
    hwnd: isize,
    crop_px: Option<[i32; 4]>,
    max_width: u32,
) -> Result<(u32, u32)> {
    #[cfg(windows)]
    {
        return win32_desktop::capture_window_or_rect_to_clipboard_impl(hwnd, crop_px, max_width);
    }
    #[cfg(not(windows))]
    {
        let _ = (hwnd, crop_px, max_width);
        Err(anyhow!("Clipboard window snippet requires Windows"))
    }
}

pub fn has_clipboard_image() -> bool {
    #[cfg(windows)]
    {
        return win32_desktop::has_clipboard_image_impl();
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub fn write_clipboard_unicode(text: &str) -> Result<()> {
    #[cfg(windows)]
    {
        return win32_desktop::write_clipboard_unicode_impl(text);
    }
    #[cfg(not(windows))]
    {
        let _ = text;
        Err(anyhow!("Clipboard write requires Windows"))
    }
}

pub fn set_cursor_pos_physical(x: i32, y: i32) -> Result<()> {
    #[cfg(windows)]
    {
        unsafe {
            win32_desktop::ensure_per_monitor_dpi_aware();
            if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(x, y) == 0 {
                return Err(anyhow!("SetCursorPos({x}, {y}) failed"));
            }
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (x, y);
        Err(anyhow!("SetCursorPos requires Windows"))
    }
}

pub(crate) fn clamp_window_resize_dims(width: i32, height: i32) -> (i32, i32) {
    (width.clamp(320, 3840), height.clamp(240, 2160))
}

pub(crate) fn should_register_child_job(isolated: bool, pid: u32) -> bool {
    isolated && pid != 0
}

pub(crate) fn launch_poll_timeout_ms(app_lower: &str) -> u64 {
    if app_lower.contains("chrome")
        || app_lower.contains("edge")
        || app_lower.contains("msedge")
        || app_lower.contains("roblox")
        || app_lower.contains("telegram")
        || app_lower.contains("vscode")
        || app_lower.contains("vs code")
        || app_lower.contains("visual studio code")
        || app_lower.contains("discord")
    {
        5500
    } else {
        3800
    }
}

pub(crate) fn is_safe_chrome_profile_dir_name(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty()
        || s == "."
        || s.contains("..")
        || s.contains('/')
        || s.contains('\\')
        || s.contains(':')
        || s.contains('"')
        || s.contains('\0')
    {
        return false;
    }
    let mut comps = Path::new(s).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(std::path::Component::Normal(_)), None)
    )
}

pub(crate) fn parse_chrome_last_used_profile(raw_json: &str) -> Option<String> {
    let val: Value = serde_json::from_str(raw_json).ok()?;
    let last = val.pointer("/profile/last_used")?.as_str()?.trim();
    if !is_safe_chrome_profile_dir_name(last) {
        return None;
    }
    Some(last.to_string())
}

pub(crate) fn resolve_chrome_default_profile_directory(user_data_dir: &Path) -> Option<String> {
    let local_state = user_data_dir.join("Local State");
    if local_state.is_file() {
        if let Ok(raw) = std::fs::read_to_string(&local_state) {
            if let Some(last_used) = parse_chrome_last_used_profile(&raw) {
                if user_data_dir.join(&last_used).is_dir() {
                    return Some(last_used);
                }
            }
        }
    }
    if user_data_dir.join("Default").is_dir() {
        return Some("Default".to_string());
    }
    None
}

pub(crate) fn window_matches_query_fields(
    title: &str,
    class_name: &str,
    process_name: &str,
    query: &str,
) -> bool {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return false;
    }
    let title_l = title.to_ascii_lowercase();
    let cls_l = class_name.to_ascii_lowercase();
    let proc_l = process_name.to_ascii_lowercase();

    // Avoid matching unrelated Chromium/Electron apps (Edge, ChatGPT, Discord, VS Code)
    // solely because their Win32 class name is `Chrome_WidgetWin_1`.
    let is_browser_alias = matches!(
        q.as_str(),
        "chrome"
            | "google chrome"
            | "chrome.exe"
            | "edge"
            | "microsoft edge"
            | "msedge"
            | "msedge.exe"
    );
    if is_browser_alias {
        if matches!(q.as_str(), "chrome" | "google chrome" | "chrome.exe") {
            return proc_l == "chrome.exe" || title_l.contains("chrome");
        }
        return proc_l == "msedge.exe" || title_l.contains("edge");
    }
    if matches!(q.as_str(), "telegram" | "telegram desktop" | "telegram.exe") {
        return proc_l == "telegram.exe" || title_l.contains("telegram");
    }
    if matches!(q.as_str(), "roblox" | "roblox player" | "robloxplayerbeta.exe") {
        return proc_l.contains("roblox") || title_l.contains("roblox");
    }
    if matches!(
        q.as_str(),
        "settings" | "system settings" | "windows settings" | "systemsettings.exe"
    ) {
        return proc_l == "systemsettings.exe"
            || title_l == "settings"
            || title_l.contains("system settings")
            || (proc_l == "applicationframehost.exe" && title_l == "settings");
    }

    if title_l.contains(&q) || cls_l.contains(&q) || proc_l.contains(&q) {
        return true;
    }
    if q.contains("notepad") && class_name.eq_ignore_ascii_case("Notepad") {
        return true;
    }
    if (q == "mspaint" || q == "paint")
        && (class_name.eq_ignore_ascii_case("MSPaintApp") || title_l.contains("paint"))
    {
        return true;
    }
    if (q == "calc" || q == "calc.exe" || q == "calculator" || q == "kalkulyator")
        && (title_l.contains("calculator") || proc_l.contains("calculator"))
    {
        return true;
    }
    if q.contains("roblox") && (title_l.contains("roblox") || proc_l.contains("roblox")) {
        return true;
    }
    if (q == "vscode" || q == "vs code" || q == "visual studio code")
        && (title_l.contains("visual studio code") || proc_l == "code.exe")
    {
        return true;
    }
    if (q == "file explorer" || q == "explorer")
        && (class_name.eq_ignore_ascii_case("CabinetWClass") || proc_l.contains("explorer.exe"))
    {
        return true;
    }
    if (q == "terminal" || q == "powershell")
        && (proc_l.contains("windowsterminal")
            || proc_l.contains("powershell")
            || proc_l.contains("cmd.exe"))
    {
        return true;
    }
    false
}

pub fn find_owned_popup_title_for_pid(pid: u32, exclude_hwnd: isize) -> Option<String> {
    #[cfg(windows)]
    {
        return win32_desktop::find_owned_popup_title_for_pid_impl(pid, exclude_hwnd);
    }
    #[cfg(not(windows))]
    {
        let _ = (pid, exclude_hwnd);
        None
    }
}

#[cfg(windows)]
mod win32_desktop {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use std::sync::{Once, OnceLock};
    use std::time::{Duration, Instant};
    use walkdir::WalkDir;
    use windows::core::BSTR;
    use windows::Win32::Foundation::{HWND as WinRsHwnd, POINT as WinRsPoint};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
        IUIAutomationTextPattern, IUIAutomationValuePattern, UIA_DocumentControlTypeId,
        UIA_EditControlTypeId, UIA_InvokePatternId, UIA_TextPatternId, UIA_ValuePatternId,
    };
    use windows_sys::Win32::Foundation::{
        BOOL, CloseHandle, ERROR_ACCESS_DENIED, GlobalFree, HWND, LPARAM, POINT, RECT, WPARAM,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, ClientToScreen, CreateCompatibleBitmap,
        CreateCompatibleDC, DeleteDC, DeleteObject, DIB_RGB_COLORS, GetDC, GetDIBits,
        GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, ReleaseDC, ScreenToClient,
        SelectObject, CAPTUREBLT, MONITORINFO, MONITOR_DEFAULTTONEAREST, SRCCOPY,
    };
    use windows_sys::Win32::Storage::Xps::PrintWindow;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable,
        OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, REG_EXPAND_SZ, REG_SZ,
    };
    use windows_sys::Win32::System::StationsAndDesktops::{
        CloseDesktop, CreateDesktopW, EnumDesktopWindows, GetThreadDesktop, SetThreadDesktop,
        DESKTOP_CREATEMENU, DESKTOP_CREATEWINDOW, DESKTOP_ENUMERATE, DESKTOP_HOOKCONTROL,
        DESKTOP_READOBJECTS, DESKTOP_SWITCHDESKTOP, DESKTOP_WRITEOBJECTS, HDESK,
    };
    use windows_sys::Win32::System::Threading::{
        AttachThreadInput, CreateProcessW, GetCurrentThreadId, OpenProcess,
        QueryFullProcessImageNameW, TerminateProcess, CREATE_NEW_PROCESS_GROUP,
        PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
        STARTF_USESHOWWINDOW, STARTUPINFOW,
    };
    use windows_sys::Win32::UI::HiDpi::{
        GetDpiForMonitor, GetDpiForWindow, SetProcessDpiAwarenessContext,
        DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, MDT_EFFECTIVE_DPI,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, MapVirtualKeyW, SendInput, SetFocus, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE,
        KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE, KEYEVENTF_UNICODE,
        MAPVK_VK_TO_VSC, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
        MOUSEEVENTF_WHEEL, MOUSEINPUT, VK_BACK, VK_CONTROL, VK_RETURN, VK_SHIFT, VK_TAB,
    };
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, BringWindowToTop, ChildWindowFromPointEx, CWP_SKIPINVISIBLE,
        EnumChildWindows, EnumWindows, GetClassNameW, GetCursorPos, GetForegroundWindow,
        GetSystemMetrics, GetWindowInfo, GetWindowPlacement, GetWindowRect, GetWindowTextW,
        GetWindowThreadProcessId, IsChild, IsIconic, IsWindow, IsWindowVisible, PeekMessageW,
        PostMessageW, SendMessageTimeoutW, SetForegroundWindow, SetWindowPos, ShowWindow,
        SwitchToThisWindow, HWND_NOTOPMOST, HWND_TOPMOST, MSG, PM_NOREMOVE, SMTO_ABORTIFHUNG,
        SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_MAXIMIZE,
        SW_MINIMIZE, SW_RESTORE, SW_SHOWNORMAL, WINDOWINFO, WINDOWPLACEMENT, WM_CLOSE,
        WM_GETTEXT, WM_GETTEXTLENGTH, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN,
        WM_LBUTTONUP, WM_MOUSEMOVE, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SETTEXT,
    };

    const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
    const DEFAULT_CAPTURE_MAX_WIDTH: u32 = 1600;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmGetWindowAttribute(
            hwnd: HWND,
            dwAttribute: u32,
            pvAttribute: *mut core::ffi::c_void,
            cbAttribute: u32,
        ) -> i32;
    }

    #[derive(Clone)]
    struct UiaRefEntry {
        name: String,
        aid: String,
        cx: i32,
        cy: i32,
        brect: UiaBoundingRect,
    }

    static DPI_INIT: Once = Once::new();
    static CHILD_JOB_MAP: OnceLock<Mutex<HashMap<u32, crate::tools::JobGuard>>> = OnceLock::new();
    static APP_DISCOVERY_CACHE: OnceLock<Mutex<Option<(Instant, Vec<DiscoveredApp>)>>> =
        OnceLock::new();
    static UIA_REF_MAP: OnceLock<Mutex<HashMap<isize, HashMap<String, UiaRefEntry>>>> =
        OnceLock::new();

    fn uia_ref_map() -> &'static Mutex<HashMap<isize, HashMap<String, UiaRefEntry>>> {
        UIA_REF_MAP.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub(super) fn virtual_screen_bounds() -> Option<(i32, i32, i32, i32)> {
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if vw > 0 && vh > 0 {
                Some((vx, vy, vw, vh))
            } else {
                None
            }
        }
    }

    unsafe fn get_accurate_window_rect(hwnd: HWND, out: &mut RECT) -> bool {
        let mut dwm_rect: RECT = std::mem::zeroed();
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut dwm_rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        );
        if hr == 0 && (dwm_rect.right - dwm_rect.left) > 0 && (dwm_rect.bottom - dwm_rect.top) > 0 {
            *out = dwm_rect;
            return true;
        }
        GetWindowRect(hwnd, out) != 0
    }

    pub(super) fn downscale_rgba_triangle_if_needed(
        rgba: Vec<u8>,
        src_w: u32,
        src_h: u32,
        max_w: u32,
    ) -> (Vec<u8>, u32, u32, f64) {
        if src_w > max_w && max_w > 0 && src_h > 0 {
            let cap_scale = max_w as f64 / (src_w as f64);
            let out_h = ((src_h as f64) * cap_scale).round().max(1.0) as u32;
            if let Some(img) = image::ImageBuffer::<image::Rgba<u8>, &[u8]>::from_raw(
                src_w,
                src_h,
                rgba.as_slice(),
            ) {
                let resized = image::imageops::resize(
                    &img,
                    max_w,
                    out_h,
                    image::imageops::FilterType::Triangle,
                );
                return (resized.into_raw(), max_w, out_h, cap_scale);
            }
        }
        (rgba, src_w, src_h, 1.0)
    }

    fn child_job_map() -> &'static Mutex<HashMap<u32, crate::tools::JobGuard>> {
        CHILD_JOB_MAP.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub fn register_child_job(pid: u32) {
        if pid == 0 {
            return;
        }
        if let Some(guard) = crate::tools::attach_to_kill_on_close_job_unlimited(pid) {
            if let Ok(mut map) = child_job_map().lock() {
                map.insert(pid, guard);
            }
        }
    }

    fn format_win32_input_error(context: &str) -> anyhow::Error {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) {
            anyhow!("{UIPI_BLOCKED_MSG} (ERROR_ACCESS_DENIED in {context})")
        } else {
            anyhow!("{context} failed ({err})")
        }
    }

    pub fn ensure_per_monitor_dpi_aware() {
        DPI_INIT.call_once(|| unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        });
    }

    fn ensure_thread_message_queue() {
        unsafe {
            let mut msg: MSG = std::mem::zeroed();
            let _ = PeekMessageW(&mut msg, ptr::null_mut(), 0, 0, PM_NOREMOVE);
        }
    }

    fn wait_until_foreground(target_hwnd: HWND, max_wait_ms: u64) -> bool {
        let mut elapsed = 0u64;
        let schedule = [15u64, 25, 40, 50, 50];
        let mut idx = 0usize;
        loop {
            let fg_now = unsafe { GetForegroundWindow() };
            if fg_now == target_hwnd || unsafe { IsChild(target_hwnd, fg_now) } != 0 {
                return true;
            }
            if elapsed >= max_wait_ms {
                return false;
            }
            let step = schedule.get(idx).copied().unwrap_or(50);
            idx += 1;
            std::thread::sleep(Duration::from_millis(step));
            elapsed += step;
        }
    }

    fn pack_lparam(x: i32, y: i32) -> isize {
        ((y as u16 as isize) << 16) | (x as u16 as isize)
    }

    fn screen_to_client_point(hwnd: HWND, screen_x: i32, screen_y: i32) -> (i32, i32) {
        let mut pt = POINT {
            x: screen_x,
            y: screen_y,
        };
        unsafe {
            if ScreenToClient(hwnd, &mut pt) != 0 {
                (pt.x, pt.y)
            } else {
                let mut r: RECT = std::mem::zeroed();
                if GetWindowRect(hwnd, &mut r) != 0 {
                    (screen_x - r.left, screen_y - r.top)
                } else {
                    (screen_x, screen_y)
                }
            }
        }
    }

    fn get_monitor_for_hwnd(hwnd: HWND) -> (i32, i32, u32, u32, f64) {
        unsafe {
            let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            let mut mi: MONITORINFO = std::mem::zeroed();
            mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            let mut dpi_x = 0u32;
            let mut dpi_y = 0u32;
            let dpi = if !hmon.is_null()
                && GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) == 0
                && dpi_x >= 96
            {
                dpi_x
            } else {
                let wd = GetDpiForWindow(hwnd);
                if wd >= 96 { wd } else { 96 }
            };
            let scale = dpi as f64 / 96.0;
            if !hmon.is_null() && GetMonitorInfoW(hmon, &mut mi) != 0 {
                let w = (mi.rcMonitor.right - mi.rcMonitor.left).max(1) as u32;
                let h = (mi.rcMonitor.bottom - mi.rcMonitor.top).max(1) as u32;
                return (mi.rcMonitor.left, mi.rcMonitor.top, w, h, scale);
            }
            (0, 0, 1920, 1080, scale)
        }
    }

    fn get_monitor_for_point(x: i32, y: i32) -> (i32, i32, u32, u32, f64) {
        unsafe {
            let pt = POINT { x, y };
            let hmon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
            let mut mi: MONITORINFO = std::mem::zeroed();
            mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            let mut dpi_x: u32 = 0;
            let mut dpi_y: u32 = 0;
            let dpi = if !hmon.is_null()
                && GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) == 0
                && dpi_x >= 96
            {
                dpi_x
            } else {
                let fg = GetForegroundWindow();
                let fd = if !fg.is_null() { GetDpiForWindow(fg) } else { 96 };
                if fd >= 96 { fd } else { 96 }
            };
            let scale = dpi as f64 / 96.0;
            if !hmon.is_null() && GetMonitorInfoW(hmon, &mut mi) != 0 {
                let w = (mi.rcMonitor.right - mi.rcMonitor.left).max(1) as u32;
                let h = (mi.rcMonitor.bottom - mi.rcMonitor.top).max(1) as u32;
                return (mi.rcMonitor.left, mi.rcMonitor.top, w, h, scale);
            }
            (0, 0, 1920, 1080, scale)
        }
    }

    fn process_name_for_pid(pid: u32) -> String {
        if pid == 0 {
            return String::new();
        }
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return String::new();
            }
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len);
            CloseHandle(h);
            if ok != 0 && len > 0 {
                let full = String::from_utf16_lossy(&buf[..len as usize]);
                return Path::new(&full)
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or(full);
            }
        }
        String::new()
    }

    const PW_RENDERFULLCONTENT: u32 = 2;
    const GENERIC_ALL_ACCESS: u32 = 0x1000_0000;
    const EM_REPLACESEL_MSG: u32 = 0x00C2;
    const WM_MOUSEWHEEL_MSG: u32 = 0x020A;
    const CF_UNICODETEXT_ID: u32 = 13;

    pub struct Win32Outcome {
        pub active: bool,
        pub hwnd: Option<isize>,
        pub desktop_name: String,
        pub window_title: String,
        pub cursor_x: i32,
        pub cursor_y: i32,
        pub screen_cursor_x: i32,
        pub screen_cursor_y: i32,
        pub capture_origin_x: i32,
        pub capture_origin_y: i32,
        pub capture_scale: f64,
        pub cursor_action: String,
        pub width: u32,
        pub height: u32,
        pub mon_x: i32,
        pub mon_y: i32,
        pub mon_width: u32,
        pub mon_height: u32,
        pub mon_scale: f64,
        pub png_data_url: Option<String>,
        pub windows_summary: String,
        pub log_summary: String,
        pub verified_text: Option<String>,
        pub verification_ok: Option<bool>,
    }

    pub(super) struct DesktopGuard {
        prev_desk: HDESK,
        owned_desk: HDESK,
    }

    impl DesktopGuard {
        pub(super) unsafe fn switch_isolated() -> Result<Self> {
            let prev_desk = GetThreadDesktop(GetCurrentThreadId());
            let desktop_wide = to_wide("GeminiBotsDesktop");
            let access = GENERIC_ALL_ACCESS
                | DESKTOP_CREATEWINDOW
                | DESKTOP_CREATEMENU
                | DESKTOP_ENUMERATE
                | DESKTOP_HOOKCONTROL
                | DESKTOP_READOBJECTS
                | DESKTOP_WRITEOBJECTS
                | DESKTOP_SWITCHDESKTOP;
            let owned_desk = CreateDesktopW(
                desktop_wide.as_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                access,
                ptr::null(),
            );
            if owned_desk.is_null() {
                return Err(anyhow!(
                    "Failed to create isolated Win32 desktop ({})",
                    std::io::Error::last_os_error()
                ));
            }
            if SetThreadDesktop(owned_desk) == 0 {
                CloseDesktop(owned_desk);
                return Err(anyhow!(
                    "SetThreadDesktop failed ({})",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(Self { prev_desk, owned_desk })
        }
    }

    impl Drop for DesktopGuard {
        fn drop(&mut self) {
            unsafe {
                if !self.prev_desk.is_null() {
                    let _ = SetThreadDesktop(self.prev_desk);
                }
                if !self.owned_desk.is_null() {
                    let _ = CloseDesktop(self.owned_desk);
                }
            }
        }
    }

    struct ComInitGuard {
        should_uninit: bool,
    }

    impl ComInitGuard {
        fn init() -> Self {
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            Self {
                should_uninit: hr.is_ok(),
            }
        }
    }

    impl Drop for ComInitGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe { CoUninitialize() };
            }
        }
    }

    #[derive(Clone)]
    pub(super) struct WinInfo {
        hwnd: HWND,
        pid: u32,
        process_name: String,
        title: String,
        class_name: String,
        rect: RECT,
    }

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn terminate_pids(pids: &[u32]) {
        for &pid in pids {
            if let Ok(mut map) = child_job_map().lock() {
                drop(map.remove(&pid));
            }
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
                if !h.is_null() {
                    let _ = TerminateProcess(h, 0);
                    let _ = CloseHandle(h);
                }
            }
        }
    }

    unsafe fn open_clipboard_with_retry() -> bool {
        for attempt in 0..8 {
            if OpenClipboard(ptr::null_mut()) != 0 {
                return true;
            }
            if attempt < 7 {
                std::thread::sleep(Duration::from_millis(12));
            }
        }
        false
    }

    pub fn read_clipboard_unicode_impl() -> Result<String> {
        unsafe {
            if IsClipboardFormatAvailable(CF_UNICODETEXT_ID) == 0 {
                return Ok(String::new());
            }
            if !open_clipboard_with_retry() {
                return Err(anyhow!("Could not open Windows clipboard"));
            }
            let mut result = String::new();
            let handle = GetClipboardData(CF_UNICODETEXT_ID);
            if !handle.is_null() {
                let ptr_u16 = GlobalLock(handle) as *const u16;
                if !ptr_u16.is_null() {
                    let mut len = 0usize;
                    while *ptr_u16.add(len) != 0 && len < 512_000 {
                        len += 1;
                    }
                    let slice = std::slice::from_raw_parts(ptr_u16, len);
                    result = String::from_utf16_lossy(slice);
                    let _ = GlobalUnlock(handle);
                }
            }
            let _ = CloseClipboard();
            Ok(result)
        }
    }

    pub fn write_clipboard_unicode_impl(text: &str) -> Result<()> {
        let wide = to_wide(text);
        let bytes = wide.len() * std::mem::size_of::<u16>();
        unsafe {
            if !open_clipboard_with_retry() {
                return Err(anyhow!("Could not open Windows clipboard for writing"));
            }
            if EmptyClipboard() == 0 {
                let _ = CloseClipboard();
                return Err(anyhow!("EmptyClipboard failed"));
            }
            let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if hmem.is_null() {
                let _ = CloseClipboard();
                return Err(anyhow!("GlobalAlloc failed for clipboard write"));
            }
            let locked = GlobalLock(hmem) as *mut u16;
            if locked.is_null() {
                let _ = GlobalFree(hmem);
                let _ = CloseClipboard();
                return Err(anyhow!("GlobalLock failed for clipboard write"));
            }
            ptr::copy_nonoverlapping(wide.as_ptr(), locked, wide.len());
            let _ = GlobalUnlock(hmem);
            if SetClipboardData(CF_UNICODETEXT_ID, hmem).is_null() {
                let _ = GlobalFree(hmem);
                let _ = CloseClipboard();
                return Err(anyhow!("SetClipboardData(CF_UNICODETEXT) failed"));
            }
            let _ = CloseClipboard();
            Ok(())
        }
    }

    pub(super) fn launch_visible_executable_impl(exe: &str, args: &[&str]) -> Result<u32> {
        let cmd_str = format_win32_command_line(exe, args);
        let mut cmd_wide = to_wide(&cmd_str);
        let app_wide = if Path::new(exe).is_file() {
            Some(to_wide(exe))
        } else {
            None
        };
        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_SHOWNORMAL as u16;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            CreateProcessW(
                app_wide.as_ref().map(|v| v.as_ptr()).unwrap_or(ptr::null()),
                cmd_wide.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                CREATE_NEW_PROCESS_GROUP,
                ptr::null(),
                ptr::null(),
                &si,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(anyhow!(
                "Failed to launch visible executable '{exe}': {}",
                std::io::Error::last_os_error()
            ));
        }
        let pid = pi.dwProcessId;
        unsafe {
            let _ = AllowSetForegroundWindow(pid);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        Ok(pid)
    }

    pub fn launch_visible_browser_process_with_profile(
        browser_exe: &Path,
        cdp_port: u16,
        profile_dir: &Path,
        url: &str,
        profile_directory: Option<&str>,
        executable_path: Option<&str>,
    ) -> Result<u32> {
        let cmd_str = build_browser_launch_args(
            browser_exe,
            cdp_port,
            profile_dir,
            url,
            profile_directory,
            executable_path,
        );
        let mut cmd_wide = to_wide(&cmd_str);
        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_SHOWNORMAL as u16;
        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            CreateProcessW(
                ptr::null(),
                cmd_wide.as_mut_ptr(),
                ptr::null(),
                ptr::null(),
                0,
                CREATE_NEW_PROCESS_GROUP,
                ptr::null(),
                ptr::null(),
                &si,
                &mut pi,
            )
        };
        if ok == 0 {
            return Err(anyhow!(
                "Failed to launch visible browser '{}': {}",
                browser_exe.display(),
                std::io::Error::last_os_error()
            ));
        }
        let pid = pi.dwProcessId;
        register_child_job(pid);
        unsafe {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        Ok(pid)
    }

    pub fn launch_visible_browser_process(
        browser_exe: &Path,
        cdp_port: u16,
        profile_dir: &Path,
        url: &str,
    ) -> Result<u32> {
        launch_visible_browser_process_with_profile(
            browser_exe,
            cdp_port,
            profile_dir,
            url,
            None,
            None,
        )
    }

    fn read_registry_app_paths(root: HKEY, subkey: &str, out: &mut Vec<DiscoveredApp>) {
        unsafe {
            let sub_w = to_wide(subkey);
            let mut hkey: HKEY = ptr::null_mut();
            if RegOpenKeyExW(root, sub_w.as_ptr(), 0, KEY_READ, &mut hkey) != 0 {
                return;
            }
            let mut idx = 0u32;
            loop {
                let mut name_buf = [0u16; 260];
                let mut name_len = name_buf.len() as u32;
                let rc = RegEnumKeyExW(
                    hkey,
                    idx,
                    name_buf.as_mut_ptr(),
                    &mut name_len,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                );
                if rc != 0 {
                    break;
                }
                idx += 1;
                let sub_name = String::from_utf16_lossy(&name_buf[..name_len as usize]);
                let mut child_key: HKEY = ptr::null_mut();
                let child_w = to_wide(&sub_name);
                if RegOpenKeyExW(hkey, child_w.as_ptr(), 0, KEY_READ, &mut child_key) == 0 {
                    let mut val_buf = [0u16; 520];
                    let mut val_bytes = (val_buf.len() * 2) as u32;
                    let mut val_type = 0u32;
                    if RegQueryValueExW(
                        child_key,
                        ptr::null(),
                        ptr::null_mut(),
                        &mut val_type,
                        val_buf.as_mut_ptr() as *mut u8,
                        &mut val_bytes,
                    ) == 0
                        && (val_type == REG_SZ || val_type == REG_EXPAND_SZ)
                    {
                        let u16_len = (val_bytes as usize / 2).saturating_sub(1);
                        let raw_path = String::from_utf16_lossy(&val_buf[..u16_len])
                            .trim_matches('"')
                            .trim()
                            .to_string();
                        if !raw_path.is_empty() {
                            let display = sub_name.trim_end_matches(".exe").to_string();
                            out.push(DiscoveredApp {
                                name: display,
                                kind: "registry".into(),
                                launch_target: raw_path,
                                args: None,
                                source: "Registry App Paths".into(),
                            });
                        }
                    }
                    RegCloseKey(child_key);
                }
                if idx > 250 {
                    break;
                }
            }
            RegCloseKey(hkey);
        }
    }

    fn scan_all_windows_apps() -> Vec<DiscoveredApp> {
        let mut items: Vec<DiscoveredApp> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        let push_item = |list: &mut Vec<DiscoveredApp>, seen_set: &mut HashSet<String>, app: DiscoveredApp| {
            let key = format!(
                "{}|{}",
                app.name.to_ascii_lowercase(),
                app.launch_target.to_ascii_lowercase()
            );
            if seen_set.insert(key) {
                list.push(app);
            }
        };

        // 1. Built-ins
        for (name, target, kind) in [
            ("Notepad", "notepad.exe", "builtin"),
            ("Calculator", "calc.exe", "builtin"),
            ("Paint", "mspaint.exe", "builtin"),
            ("File Explorer", "explorer.exe", "builtin"),
            ("Command Prompt", "cmd.exe", "builtin"),
            ("PowerShell", "powershell.exe", "builtin"),
        ] {
            push_item(
                &mut items,
                &mut seen,
                DiscoveredApp {
                    name: name.into(),
                    kind: kind.into(),
                    launch_target: target.into(),
                    args: None,
                    source: "Windows Built-in".into(),
                },
            );
        }

        // 2. Installed Browsers
        for (label, path) in [
            ("Microsoft Edge", r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
            ("Microsoft Edge", r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
            ("Google Chrome", r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
            ("Google Chrome", r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
        ] {
            if Path::new(path).exists() {
                push_item(
                    &mut items,
                    &mut seen,
                    DiscoveredApp {
                        name: label.into(),
                        kind: "browser".into(),
                        launch_target: path.into(),
                        args: None,
                        source: "Program Files".into(),
                    },
                );
            }
        }

        // 3. Start Menu & Desktop Shortcuts (.lnk, .url, .appref-ms)
        let mut shortcut_dirs: Vec<(PathBuf, &str)> = Vec::new();
        if let Ok(appdata) = std::env::var("APPDATA") {
            shortcut_dirs.push((
                PathBuf::from(appdata).join(r"Microsoft\Windows\Start Menu\Programs"),
                "Start Menu (User)",
            ));
        }
        if let Ok(pdata) = std::env::var("ProgramData") {
            shortcut_dirs.push((
                PathBuf::from(pdata).join(r"Microsoft\Windows\Start Menu\Programs"),
                "Start Menu (All Users)",
            ));
        }
        if let Ok(up) = std::env::var("USERPROFILE") {
            shortcut_dirs.push((PathBuf::from(&up).join("Desktop"), "Desktop"));
        }
        if let Ok(pub_dir) = std::env::var("PUBLIC") {
            shortcut_dirs.push((PathBuf::from(pub_dir).join("Desktop"), "Public Desktop"));
        }

        for (dir, source_label) in shortcut_dirs {
            if !dir.exists() {
                continue;
            }
            for entry in WalkDir::new(&dir).max_depth(4).into_iter().filter_map(|e| e.ok()) {
                if !entry.file_type().is_file() {
                    continue;
                }
                let p = entry.path();
                let ext = p
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if !matches!(ext.as_str(), "lnk" | "url" | "appref-ms" | "exe") {
                    continue;
                }
                let stem = p
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                if stem.is_empty() || stem.to_ascii_lowercase().contains("uninstall") {
                    continue;
                }
                push_item(
                    &mut items,
                    &mut seen,
                    DiscoveredApp {
                        name: stem,
                        kind: "shortcut".into(),
                        launch_target: p.to_string_lossy().to_string(),
                        args: None,
                        source: source_label.into(),
                    },
                );
            }
        }

        // 4. LocalAppData Roblox Versions & Programs
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let local_p = PathBuf::from(local);
            let roblox_vers = local_p.join("Roblox").join("Versions");
            if roblox_vers.exists() {
                for entry in WalkDir::new(&roblox_vers).max_depth(2).into_iter().filter_map(|e| e.ok()) {
                    if !entry.file_type().is_file() {
                        continue;
                    }
                    let fname = entry.file_name().to_string_lossy().to_string();
                    let lower = fname.to_ascii_lowercase();
                    if lower == "robloxplayerbeta.exe" || lower == "robloxplayerlauncher.exe" {
                        push_item(
                            &mut items,
                            &mut seen,
                            DiscoveredApp {
                                name: "Roblox Player".into(),
                                kind: "executable".into(),
                                launch_target: entry.path().to_string_lossy().to_string(),
                                args: Some("--app".into()),
                                source: "LocalAppData Roblox".into(),
                            },
                        );
                    } else if lower == "robloxstudiobeta.exe" {
                        push_item(
                            &mut items,
                            &mut seen,
                            DiscoveredApp {
                                name: "Roblox Studio".into(),
                                kind: "executable".into(),
                                launch_target: entry.path().to_string_lossy().to_string(),
                                args: None,
                                source: "LocalAppData Roblox".into(),
                            },
                        );
                    }
                }
            }
            let programs_dir = local_p.join("Programs");
            if programs_dir.exists() {
                for entry in WalkDir::new(&programs_dir).max_depth(2).into_iter().filter_map(|e| e.ok()) {
                    if !entry.file_type().is_file() {
                        continue;
                    }
                    let p = entry.path();
                    if p.extension().and_then(|s| s.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("exe")) {
                        let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                        let lower = stem.to_ascii_lowercase();
                        if !stem.is_empty() && !lower.contains("unins") && !lower.contains("update") {
                            push_item(
                                &mut items,
                                &mut seen,
                                DiscoveredApp {
                                    name: stem,
                                    kind: "executable".into(),
                                    launch_target: p.to_string_lossy().to_string(),
                                    args: None,
                                    source: "LocalAppData Programs".into(),
                                },
                            );
                        }
                    }
                }
            }
        }

        // 4.5. Explicit MS Paint and Blender Foundation discovery (newest Blender version first)
        let mut paint_candidates = Vec::new();
        if let Ok(sys_root) = std::env::var("SystemRoot") {
            paint_candidates.push(PathBuf::from(sys_root).join("System32").join("mspaint.exe"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            paint_candidates.push(
                PathBuf::from(local)
                    .join("Microsoft")
                    .join("WindowsApps")
                    .join("mspaint.exe"),
            );
        }
        for p in paint_candidates {
            if p.is_file() {
                push_item(
                    &mut items,
                    &mut seen,
                    DiscoveredApp {
                        name: "Paint".into(),
                        kind: "executable".into(),
                        launch_target: p.to_string_lossy().to_string(),
                        args: None,
                        source: "Windows Paint".into(),
                    },
                );
                break;
            }
        }
        let mut blender_found: Vec<(String, PathBuf)> = Vec::new();
        for env_key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Ok(root) = std::env::var(env_key) {
                let bf = if env_key == "LOCALAPPDATA" {
                    PathBuf::from(root).join("Programs").join("Blender Foundation")
                } else {
                    PathBuf::from(root).join("Blender Foundation")
                };
                if bf.is_dir() {
                    if let Ok(rd) = std::fs::read_dir(&bf) {
                        for e in rd.flatten() {
                            let dir = e.path();
                            let exe = dir.join("blender.exe");
                            if exe.is_file() {
                                let label = dir
                                    .file_name()
                                    .map(|s| s.to_string_lossy().to_string())
                                    .unwrap_or_else(|| "Blender".into());
                                blender_found.push((label, exe));
                            }
                        }
                    }
                }
            }
        }
        blender_found.sort_by(|a, b| b.0.cmp(&a.0));
        if let Some((newest_label, newest_exe)) = blender_found.first() {
            push_item(
                &mut items,
                &mut seen,
                DiscoveredApp {
                    name: "Blender".into(),
                    kind: "executable".into(),
                    launch_target: newest_exe.to_string_lossy().to_string(),
                    args: None,
                    source: "Blender Foundation".into(),
                },
            );
            if newest_label != "Blender" {
                push_item(
                    &mut items,
                    &mut seen,
                    DiscoveredApp {
                        name: newest_label.clone(),
                        kind: "executable".into(),
                        launch_target: newest_exe.to_string_lossy().to_string(),
                        args: None,
                        source: "Blender Foundation".into(),
                    },
                );
            }
        }

        // 5. Registry App Paths
        let mut reg_apps = Vec::new();
        read_registry_app_paths(
            HKEY_CURRENT_USER,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
            &mut reg_apps,
        );
        read_registry_app_paths(
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
            &mut reg_apps,
        );
        read_registry_app_paths(
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths",
            &mut reg_apps,
        );
        for app in reg_apps {
            push_item(&mut items, &mut seen, app);
        }

        // 6. PATH executables
        if let Ok(path_env) = std::env::var("PATH") {
            for dir in path_env.split(';').take(25) {
                let dp = Path::new(dir);
                if !dp.exists() {
                    continue;
                }
                if let Ok(rd) = std::fs::read_dir(dp) {
                    for e in rd.flatten().take(120) {
                        let p = e.path();
                        if p.extension().and_then(|s| s.to_str()).is_some_and(|ex| ex.eq_ignore_ascii_case("exe")) {
                            let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                            if !stem.is_empty() {
                                push_item(
                                    &mut items,
                                    &mut seen,
                                    DiscoveredApp {
                                        name: stem,
                                        kind: "path".into(),
                                        launch_target: p.to_string_lossy().to_string(),
                                        args: None,
                                        source: "PATH".into(),
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }

        items
    }

    pub fn discover_windows_apps_impl(query: Option<&str>) -> Vec<DiscoveredApp> {
        let cache = APP_DISCOVERY_CACHE.get_or_init(|| Mutex::new(None));
        let mut items = if let Ok(guard) = cache.lock() {
            if let Some((ts, ref cached)) = *guard {
                if ts.elapsed() < Duration::from_secs(30) {
                    cached.clone()
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        if items.is_empty() {
            items = scan_all_windows_apps();
            if let Ok(mut guard) = cache.lock() {
                *guard = Some((Instant::now(), items.clone()));
            }
        }

        if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
            let mut scored: Vec<(i32, DiscoveredApp)> = items
                .into_iter()
                .filter_map(|a| {
                    let s = score_app_match(&a.name, q)
                        .max(score_app_match(&a.launch_target, q) / 2);
                    if s > 0 {
                        Some((s, a))
                    } else {
                        None
                    }
                })
                .collect();
            scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.name.cmp(&b.1.name)));
            scored.into_iter().take(40).map(|(_, a)| a).collect()
        } else {
            let mut non_path: Vec<DiscoveredApp> = items
                .into_iter()
                .filter(|a| a.kind != "path")
                .collect();
            non_path.sort_by(|a, b| a.name.cmp(&b.name));
            non_path.truncate(80);
            non_path
        }
    }

    #[allow(dead_code)]
    pub fn resolve_allowed_app_command(app_name: &str, url_or_arg: Option<&str>) -> Result<(String, bool)> {
        resolve_allowed_app_command_with_profile(app_name, url_or_arg, None, None, None)
    }

    pub fn resolve_allowed_app_command_with_profile(
        app_name: &str,
        url_or_arg: Option<&str>,
        profile_dir: Option<&str>,
        profile_directory: Option<&str>,
        executable_path: Option<&str>,
    ) -> Result<(String, bool)> {
        resolve_allowed_app_candidates_with_profile(
            app_name,
            url_or_arg,
            profile_dir,
            profile_directory,
            executable_path,
        )?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("No launch candidate for '{app_name}'"))
    }

    pub fn resolve_allowed_app_candidates_with_profile(
        app_name: &str,
        url_or_arg: Option<&str>,
        profile_dir: Option<&str>,
        profile_directory: Option<&str>,
        executable_path: Option<&str>,
    ) -> Result<Vec<(String, bool)>> {
        resolve_allowed_app_candidates_with_profile_in_root(
            app_name,
            url_or_arg,
            profile_dir,
            profile_directory,
            executable_path,
            None,
        )
    }

    pub(super) fn resolve_allowed_app_candidates_with_profile_in_root(
        app_name: &str,
        url_or_arg: Option<&str>,
        profile_dir: Option<&str>,
        profile_directory: Option<&str>,
        executable_path: Option<&str>,
        default_chrome_user_data_override: Option<&Path>,
    ) -> Result<Vec<(String, bool)>> {
        let lower = app_name.trim().to_ascii_lowercase();
        let arg_clean = url_or_arg.unwrap_or("").trim();
        if app_name.contains('&') || app_name.contains('|') || app_name.contains(';') {
            return Err(anyhow!("Unsafe shell characters in launch_app command"));
        }

        match lower.as_str() {
            "notepad" | "notepad.exe" => {
                let cmd = if arg_clean.is_empty() {
                    "notepad.exe".to_string()
                } else {
                    format!("notepad.exe \"{}\"", arg_clean.replace('"', ""))
                };
                return Ok(vec![(cmd, false)]);
            }
            "calc" | "calculator" | "calc.exe" => return Ok(vec![("calc.exe".to_string(), false)]),
            "mspaint" | "paint" => return Ok(vec![("mspaint.exe".to_string(), false)]),
            "explorer" | "explorer.exe" => {
                let cmd = if arg_clean.is_empty() {
                    "explorer.exe".to_string()
                } else {
                    format!("explorer.exe \"{}\"", arg_clean.replace('"', ""))
                };
                return Ok(vec![(cmd, false)]);
            }
            "edge" | "msedge" | "msedge.exe" | "chrome" | "google chrome" | "chrome.exe" | "brave" | "browser" => {
                let family = if lower.contains("edge") {
                    "edge"
                } else if lower.contains("brave") {
                    "brave"
                } else {
                    "chrome"
                };
                let exe = executable_path
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && Path::new(s).exists())
                    .map(str::to_string)
                    .or_else(|| crate::browser_cdp::find_executable_for_family(family))
                    .or_else(|| {
                        find_installed_browser_path().map(|p| p.to_string_lossy().to_string())
                    })
                    .unwrap_or_else(|| r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe".to_string());

                let mut extra_flags = String::new();
                // Only pass --user-data-dir for isolated Studio clones/custom dirs, NEVER for default User Data
                // (so branded Chrome uses the signed-in user session rather than a blank "no profile" popup).
                let mut custom_user_data_dir: Option<PathBuf> = None;
                if let Some(pd) = profile_dir.map(str::trim).filter(|s| !s.is_empty()) {
                    let pd_path = Path::new(pd);
                    if !crate::browser_cdp::is_default_chromium_user_data_dir(pd_path) {
                        extra_flags.push_str(&format!(" --user-data-dir=\"{}\"", pd.replace('"', "")));
                        custom_user_data_dir = Some(pd_path.to_path_buf());
                    }
                }
                let chrome_default_user_data = if family == "chrome" {
                    default_chrome_user_data_override
                        .map(Path::to_path_buf)
                        .or_else(|| {
                            std::env::var("LOCALAPPDATA")
                                .ok()
                                .map(|l| PathBuf::from(l).join("Google").join("Chrome").join("User Data"))
                        })
                } else {
                    None
                };
                let eff_user_data_dir = custom_user_data_dir
                    .as_deref()
                    .or(chrome_default_user_data.as_deref());
                let eff_prof_dir = profile_directory
                    .map(str::trim)
                    .filter(|s| is_safe_chrome_profile_dir_name(s))
                    .and_then(|explicit| match eff_user_data_dir {
                        Some(base) if base.is_dir() && !base.join(explicit).is_dir() => None,
                        _ => Some(explicit.to_string()),
                    })
                    .or_else(|| {
                        if family == "chrome" {
                            eff_user_data_dir.and_then(resolve_chrome_default_profile_directory)
                        } else {
                            None
                        }
                    });
                if let Some(pd_name) = eff_prof_dir {
                    extra_flags.push_str(&format!(" --profile-directory=\"{}\"", pd_name.replace('"', "")));
                }

                let target_flag = if arg_clean.is_empty() {
                    String::new()
                } else if arg_clean.starts_with("http://")
                    || arg_clean.starts_with("https://")
                    || arg_clean.starts_with("chrome://")
                    || arg_clean.starts_with("edge://")
                    || arg_clean == "about:blank"
                {
                    format!(" \"{}\"", arg_clean.replace('"', ""))
                } else {
                    String::new()
                };
                return Ok(vec![(
                    format!("\"{exe}\" --new-window --no-first-run{extra_flags}{target_flag}"),
                    false,
                )]);
            }
            _ => {}
        }

        // Dynamic discovery across Start Menu, Desktop shortcuts, Roblox, Registry App Paths, and PATH.
        // Return all scored candidates so launch_app can skip stale shortcuts (e.g. old Roblox.lnk returning code 5).
        let discovered = discover_windows_apps_impl(Some(app_name));
        let mut candidates: Vec<(String, bool)> = Vec::new();
        for item in discovered {
            let tgt_lower = item.launch_target.to_ascii_lowercase();
            let use_shell_execute = tgt_lower.ends_with(".lnk")
                || tgt_lower.ends_with(".url")
                || tgt_lower.ends_with(".appref-ms")
                || tgt_lower.contains("://");
            if use_shell_execute {
                let pair = (item.launch_target, true);
                if !candidates.contains(&pair) {
                    candidates.push(pair);
                }
                continue;
            }
            let effective_arg = if !arg_clean.is_empty() {
                Some(arg_clean.to_string())
            } else {
                item.args.clone()
            };
            let cmd = match effective_arg {
                Some(a) if !a.is_empty() => format!("\"{}\" {}", item.launch_target, a),
                _ => format!("\"{}\"", item.launch_target),
            };
            let pair = (cmd, false);
            if !candidates.contains(&pair) {
                candidates.push(pair);
            }
        }
        if !candidates.is_empty() {
            return Ok(candidates);
        }

        // Fallback direct executable/path string
        if arg_clean.is_empty() {
            Ok(vec![(app_name.trim().to_string(), false)])
        } else {
            Ok(vec![(format!("{} {}", app_name.trim(), arg_clean), false)])
        }
    }

    pub(super) fn shell_execute_open(target: &str, args: Option<&str>) -> Result<()> {
        let op_w = to_wide("open");
        let tgt_w = to_wide(target);
        let args_w = args.map(to_wide);
        let hinst = unsafe {
            ShellExecuteW(
                ptr::null_mut(),
                op_w.as_ptr(),
                tgt_w.as_ptr(),
                args_w.as_ref().map(|v| v.as_ptr()).unwrap_or(ptr::null()),
                ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if (hinst as isize) <= 32 {
            return Err(anyhow!(
                "ShellExecuteW failed for '{}' (code {})",
                target,
                hinst as isize
            ));
        }
        Ok(())
    }

    unsafe fn window_class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        String::from_utf16_lossy(&buf[..len.max(0) as usize]).trim().to_string()
    }

    unsafe fn window_title_text(hwnd: HWND) -> String {
        let mut buf = [0u16; 256];
        let len = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        String::from_utf16_lossy(&buf[..len.max(0) as usize]).trim().to_string()
    }

    fn is_protected_shell_class(class_name: &str) -> bool {
        matches!(
            class_name,
            "Progman"
                | "WorkerW"
                | "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
                | "Windows.UI.Core.CoreWindow"
                | "Shell_InputSwitchTopLevelWindow"
        )
    }

    fn validate_external_target_hwnd(hwnd: isize, op: &str) -> Result<HWND> {
        if hwnd == 0 {
            return Err(anyhow!("Cannot {op} invalid window handle (hwnd=0)"));
        }
        unsafe {
            let h = hwnd as HWND;
            if IsWindow(h) == 0 {
                return Err(anyhow!("Window handle 0x{hwnd:x} is not a valid window"));
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(h, &mut pid);
            if pid != 0 && pid == std::process::id() {
                return Err(anyhow!(
                    "Refusing to {op} current process window (hwnd=0x{hwnd:x}, pid={pid})"
                ));
            }
            let class_name = window_class_name(h);
            if is_protected_shell_class(&class_name) {
                return Err(anyhow!(
                    "Refusing to {op} protected shell/desktop window class '{class_name}' (hwnd=0x{hwnd:x})"
                ));
            }
            Ok(h)
        }
    }

    pub(super) fn close_window_by_hwnd_impl(hwnd: isize) -> Result<()> {
        let h = validate_external_target_hwnd(hwnd, "close")?;
        unsafe {
            if PostMessageW(h, WM_CLOSE, 0, 0) == 0 {
                return Err(anyhow!(
                    "PostMessageW(WM_CLOSE) failed for hwnd=0x{hwnd:x}: {}",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(())
        }
    }

    pub(super) fn set_window_state_by_hwnd_impl(hwnd: isize, state: &str) -> Result<()> {
        let h = validate_external_target_hwnd(hwnd, "change state of")?;
        if state == "restore" {
            if !restore_and_activate_window_impl(h as isize) {
                return Err(anyhow!(
                    "Failed to restore window hwnd=0x{hwnd:x}: window remained minimized or hidden"
                ));
            }
            return Ok(());
        }
        let cmd = match state {
            "minimize" => SW_MINIMIZE,
            "maximize" => SW_MAXIMIZE,
            other => {
                return Err(anyhow!(
                    "Invalid window state '{other}' (expected minimize, maximize, or restore)"
                ));
            }
        };
        unsafe {
            let _ = ShowWindow(h, cmd);
        }
        Ok(())
    }

    pub(super) fn resize_window_by_hwnd_impl(hwnd: isize, width: i32, height: i32) -> Result<()> {
        let h = validate_external_target_hwnd(hwnd, "resize")?;
        let (w, h_px) = clamp_window_resize_dims(width, height);
        unsafe {
            if SetWindowPos(
                h,
                ptr::null_mut(),
                0,
                0,
                w,
                h_px,
                SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
            ) == 0
            {
                return Err(anyhow!(
                    "SetWindowPos resize failed for hwnd=0x{hwnd:x} ({w}x{h_px}): {}",
                    std::io::Error::last_os_error()
                ));
            }
        }
        Ok(())
    }

    pub(super) fn is_window_open_and_visible_impl(hwnd: isize) -> bool {
        if hwnd == 0 {
            return false;
        }
        unsafe {
            let h = hwnd as HWND;
            IsWindow(h) != 0 && IsWindowVisible(h) != 0 && IsIconic(h) == 0
        }
    }

    pub(super) fn is_window_minimized_impl(hwnd: isize) -> bool {
        if hwnd == 0 {
            return false;
        }
        unsafe {
            let h = hwnd as HWND;
            IsWindow(h) != 0 && IsIconic(h) != 0
        }
    }

    struct PopupSearchCtx {
        pid: u32,
        exclude_hwnd: isize,
        found_title: Option<String>,
    }

    unsafe extern "system" fn enum_owned_popup_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam as *mut PopupSearchCtx);
        if (hwnd as isize) == ctx.exclude_hwnd {
            return 1;
        }
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
            return 1;
        }
        let mut win_pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut win_pid);
        if win_pid != ctx.pid {
            return 1;
        }
        let class_name = window_class_name(hwnd);
        if is_protected_shell_class(&class_name) {
            return 1;
        }
        let title = window_title_text(hwnd);
        if !title.is_empty() {
            ctx.found_title = Some(title);
            return 0;
        }
        1
    }

    pub(super) fn find_owned_popup_title_for_pid_impl(
        pid: u32,
        exclude_hwnd: isize,
    ) -> Option<String> {
        if pid == 0 {
            return None;
        }
        let mut ctx = PopupSearchCtx {
            pid,
            exclude_hwnd,
            found_title: None,
        };
        unsafe {
            EnumWindows(
                Some(enum_owned_popup_cb),
                &mut ctx as *mut PopupSearchCtx as LPARAM,
            );
        }
        ctx.found_title
    }

    fn is_tiny_popup_overlay_window(class_name: &str, process_name: &str, w: i32, h: i32) -> bool {
        class_name.eq_ignore_ascii_case("PopupHost")
            && (w <= 120 || h <= 80 || process_name.eq_ignore_ascii_case("systemsettings.exe"))
    }

    unsafe extern "system" fn enum_top_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let vec = &mut *(lparam as *mut Vec<WinInfo>);
        if IsWindowVisible(hwnd) != 0 {
            let title = window_title_text(hwnd);
            let class_name = window_class_name(hwnd);
            if !title.is_empty() && !is_protected_shell_class(&class_name) {
                let is_iconic = IsIconic(hwnd) != 0;
                let mut rect: RECT = std::mem::zeroed();
                let have_rect = if is_iconic {
                    let mut wp: WINDOWPLACEMENT = std::mem::zeroed();
                    wp.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
                    if GetWindowPlacement(hwnd, &mut wp) != 0
                        && (wp.rcNormalPosition.right - wp.rcNormalPosition.left) > 80
                        && (wp.rcNormalPosition.bottom - wp.rcNormalPosition.top) > 50
                    {
                        rect = wp.rcNormalPosition;
                        true
                    } else {
                        get_accurate_window_rect(hwnd, &mut rect)
                    }
                } else {
                    get_accurate_window_rect(hwnd, &mut rect)
                };
                if have_rect {
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    if is_iconic || (w > 80 && h > 50) {
                        let mut pid = 0u32;
                        GetWindowThreadProcessId(hwnd, &mut pid);
                        let process_name = process_name_for_pid(pid);
                        if !is_tiny_popup_overlay_window(&class_name, &process_name, w, h) {
                            vec.push(WinInfo {
                                hwnd,
                                pid,
                                process_name,
                                title,
                                class_name,
                                rect,
                            });
                        }
                    }
                }
            }
        }
        1
    }

    unsafe extern "system" fn enum_child_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let vec = &mut *(lparam as *mut Vec<(HWND, String, RECT)>);
        let class_name = window_class_name(hwnd);
        let mut rect: RECT = std::mem::zeroed();
        let _ = GetWindowRect(hwnd, &mut rect);
        vec.push((hwnd, class_name, rect));
        1
    }

    pub(super) fn collect_visible_windows(isolated_hdesk: Option<HDESK>) -> Vec<WinInfo> {
        let mut wins: Vec<WinInfo> = Vec::new();
        unsafe {
            if let Some(hd) = isolated_hdesk {
                EnumDesktopWindows(hd, Some(enum_top_cb), &mut wins as *mut _ as LPARAM);
            } else {
                EnumWindows(Some(enum_top_cb), &mut wins as *mut _ as LPARAM);
            }
        }
        wins
    }

    pub(super) fn get_visible_windows_on_desktop_impl(isolated: bool) -> Vec<VisibleWindowInfo> {
        ensure_per_monitor_dpi_aware();
        let _desk = if isolated {
            unsafe { DesktopGuard::switch_isolated().ok() }
        } else {
            None
        };
        let mut raw = collect_visible_windows(_desk.as_ref().map(|g| g.owned_desk));
        if raw.is_empty() && isolated {
            drop(_desk);
            raw = collect_visible_windows(None);
        }
        raw.into_iter()
            .map(|w| {
                let (mx, my, mw, mh, mscale) = get_monitor_for_hwnd(w.hwnd);
                VisibleWindowInfo {
                    hwnd: w.hwnd as isize,
                    pid: w.pid,
                    process_name: w.process_name,
                    title: w.title,
                    class_name: w.class_name,
                    left: w.rect.left,
                    top: w.rect.top,
                    right: w.rect.right,
                    bottom: w.rect.bottom,
                    width: w.rect.right - w.rect.left,
                    height: w.rect.bottom - w.rect.top,
                    mon_x: mx,
                    mon_y: my,
                    mon_width: mw,
                    mon_height: mh,
                    mon_scale: mscale,
                }
            })
            .collect()
    }

    pub fn get_visible_windows_impl() -> Vec<VisibleWindowInfo> {
        get_visible_windows_on_desktop_impl(false)
    }

    pub fn capture_desktop_screen_impl(
        hwnd_opt: Option<isize>,
        cursor_pos: Option<(i32, i32)>,
    ) -> Result<ScreenCaptureResult> {
        ensure_per_monitor_dpi_aware();
        if let Some(raw_h) = hwnd_opt {
            let hwnd = raw_h as HWND;
            if unsafe { IsWindow(hwnd) } != 0 {
                let mut rect: RECT = unsafe { std::mem::zeroed() };
                unsafe { GetWindowRect(hwnd, &mut rect) };
                let (mx, my, mw, mh, mscale) = get_monitor_for_hwnd(hwnd);
                let src_w = (rect.right - rect.left).max(160) as u32;
                let src_h = (rect.bottom - rect.top).max(120) as u32;
                let title = unsafe { window_title_text(hwnd) };
                let (data_url, out_w, out_h, _, _, cap_scale) =
                    unsafe { capture_window_png(hwnd, &rect, src_w, src_h, -1, -1, true)? };
                return Ok(ScreenCaptureResult {
                    data_url,
                    width: out_w,
                    height: out_h,
                    mon_x: mx,
                    mon_y: my,
                    mon_width: mw,
                    mon_height: mh,
                    mon_scale: mscale,
                    capture_origin_x: rect.left,
                    capture_origin_y: rect.top,
                    capture_scale: cap_scale,
                    window_title: title,
                    hwnd: Some(raw_h),
                });
            }
        }

        let (mx, my, mw, mh, mscale) = match cursor_pos {
            Some((cx, cy)) => get_monitor_for_point(cx, cy),
            None => {
                let fg = unsafe { GetForegroundWindow() };
                if !fg.is_null() {
                    get_monitor_for_hwnd(fg)
                } else {
                    get_monitor_for_point(0, 0)
                }
            }
        };

        let (data_url, out_w, out_h, cap_scale) =
            unsafe { capture_monitor_rect_png(mx, my, mw, mh, cursor_pos)? };
        Ok(ScreenCaptureResult {
            data_url,
            width: out_w,
            height: out_h,
            mon_x: mx,
            mon_y: my,
            mon_width: mw,
            mon_height: mh,
            mon_scale: mscale,
            capture_origin_x: mx,
            capture_origin_y: my,
            capture_scale: cap_scale,
            window_title: "Windows Desktop".into(),
            hwnd: None,
        })
    }

    pub fn capture_desktop_region_impl(
        region: super::CaptureRegion,
    ) -> Result<super::ScreenCaptureResult> {
        ensure_per_monitor_dpi_aware();
        let (mx, my, mw, mh, mscale) = get_monitor_for_point(region.x, region.y);
        let w = region.width.max(1) as u32;
        let h = region.height.max(1) as u32;
        let (data_url, out_w, out_h) = unsafe {
            let hdc_screen = GetDC(ptr::null_mut());
            if hdc_screen.is_null() {
                return Err(anyhow!("GetDC failed"));
            }
            let mem_dc = CreateCompatibleDC(hdc_screen);
            let bmp = CreateCompatibleBitmap(hdc_screen, w as i32, h as i32);
            let old = SelectObject(mem_dc, bmp);

            let _ = BitBlt(
                mem_dc,
                0,
                0,
                w as i32,
                h as i32,
                hdc_screen,
                region.x,
                region.y,
                SRCCOPY | CAPTUREBLT,
            );

            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = w as i32;
            bmi.bmiHeader.biHeight = -(h as i32);
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;

            let mut rgba = vec![0u8; (w * h * 4) as usize];
            GetDIBits(
                mem_dc,
                bmp,
                0,
                h,
                rgba.as_mut_ptr() as *mut _,
                &mut bmi,
                DIB_RGB_COLORS,
            );

            for px in rgba.chunks_exact_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }

            SelectObject(mem_dc, old);
            DeleteObject(bmp);
            DeleteDC(mem_dc);
            ReleaseDC(ptr::null_mut(), hdc_screen);

            let url = super::encode_rgba_with_cursor_to_png_data_url(&mut rgba, w, h, -1, -1)?;
            (url, w, h)
        };

        Ok(super::ScreenCaptureResult {
            data_url,
            width: out_w,
            height: out_h,
            mon_x: mx,
            mon_y: my,
            mon_width: mw,
            mon_height: mh,
            mon_scale: mscale,
            capture_origin_x: region.x,
            capture_origin_y: region.y,
            capture_scale: 1.0,
            window_title: format!("Region {}x{} @ {},{}", out_w, out_h, region.x, region.y),
            hwnd: None,
        })
    }

    pub fn compute_side_by_side_halves(
        work_left: i32,
        work_top: i32,
        work_width: i32,
        work_height: i32,
    ) -> ((i32, i32, i32, i32), (i32, i32, i32, i32)) {
        let half_w = (work_width / 2).max(320);
        let right_w = (work_width - half_w).max(320);
        (
            (work_left, work_top, half_w, work_height.max(320)),
            (work_left + half_w, work_top, right_w, work_height.max(320)),
        )
    }

    pub fn tile_side_by_side_windows(
        pid_hint: u32,
        title_hint: &str,
    ) -> Result<Option<isize>> {
        ensure_per_monitor_dpi_aware();
        let wins = collect_visible_windows(None);
        let title_l = title_hint.trim().to_ascii_lowercase();
        let browser_win = wins
            .iter()
            .find(|w| pid_hint != 0 && w.pid == pid_hint)
            .or_else(|| {
                if !title_l.is_empty() {
                    wins.iter().find(|w| w.title.to_ascii_lowercase().contains(&title_l))
                } else {
                    None
                }
            })
            .or_else(|| {
                wins.iter()
                    .find(|w| {
                        let pn = w.process_name.to_ascii_lowercase();
                        (unsafe { IsIconic(w.hwnd) == 0 })
                            && (pn.contains("chrome") || pn.contains("msedge") || pn.contains("brave"))
                    })
                    .or_else(|| {
                        wins.iter().find(|w| {
                            let pn = w.process_name.to_ascii_lowercase();
                            pn.contains("chrome") || pn.contains("msedge") || pn.contains("brave")
                        })
                    })
            });

        let studio_win = wins.iter().find(|w| {
            let t = w.title.to_ascii_lowercase();
            let pn = w.process_name.to_ascii_lowercase();
            let is_browser_or_editor = pn.contains("chrome")
                || pn.contains("msedge")
                || pn.contains("brave")
                || pn.contains("firefox")
                || pn.contains("code")
                || pn.contains("cursor")
                || pn.contains("windsurf");
            !is_browser_or_editor
                && (t.contains("gemini bots") || t == "gemini bots studio")
                && !t.contains("overlay")
                && !t.contains("pet")
        });

        let ref_hwnd = studio_win
            .map(|w| w.hwnd)
            .or_else(|| browser_win.map(|w| w.hwnd));
        let (work_left, work_top, work_w, work_h) = if let Some(h) = ref_hwnd {
            unsafe {
                let hmon = MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST);
                let mut mi: MONITORINFO = std::mem::zeroed();
                mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                if !hmon.is_null() && GetMonitorInfoW(hmon, &mut mi) != 0 {
                    (
                        mi.rcWork.left,
                        mi.rcWork.top,
                        (mi.rcWork.right - mi.rcWork.left).max(640),
                        (mi.rcWork.bottom - mi.rcWork.top).max(480),
                    )
                } else {
                    (0, 0, 1920, 1040)
                }
            }
        } else {
            (0, 0, 1920, 1040)
        };

        let ((lx, ly, lw, lh), (rx, ry, rw, rh)) =
            compute_side_by_side_halves(work_left, work_top, work_w, work_h);

        if let Some(st) = studio_win {
            unsafe {
                ShowWindow(st.hwnd, SW_RESTORE);
                let _ = SetWindowPos(
                    st.hwnd,
                    ptr::null_mut(),
                    lx,
                    ly,
                    lw,
                    lh,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
        }

        if let Some(br) = browser_win {
            unsafe {
                ShowWindow(br.hwnd, SW_RESTORE);
                let _ = SetWindowPos(
                    br.hwnd,
                    ptr::null_mut(),
                    rx,
                    ry,
                    rw,
                    rh,
                    SWP_NOZORDER | SWP_SHOWWINDOW,
                );
            }
            return Ok(Some(br.hwnd as isize));
        }

        Ok(None)
    }

    pub fn attach_and_capture_browser_window(
        pid_hint: u32,
        title_hint: &str,
        hwnd_arc: &Arc<Mutex<Option<isize>>>,
        meta_arc: &Arc<Mutex<Option<(u32, String)>>>,
        skip_screenshot: bool,
    ) -> Result<Win32Outcome> {
        ensure_per_monitor_dpi_aware();
        let wins = collect_visible_windows(None);
        let title_l = title_hint.trim().to_ascii_lowercase();
        let found = wins
            .iter()
            .find(|w| pid_hint != 0 && w.pid == pid_hint)
            .or_else(|| {
                if !title_l.is_empty() {
                    wins.iter().find(|w| w.title.to_ascii_lowercase().contains(&title_l))
                } else {
                    None
                }
            })
            .or_else(|| {
                wins.iter()
                    .find(|w| {
                        let pn = w.process_name.to_ascii_lowercase();
                        (unsafe { IsIconic(w.hwnd) == 0 })
                            && (pn.contains("msedge") || pn.contains("chrome") || pn.contains("brave"))
                    })
                    .or_else(|| {
                        wins.iter().find(|w| {
                            let pn = w.process_name.to_ascii_lowercase();
                            pn.contains("msedge") || pn.contains("chrome") || pn.contains("brave")
                        })
                    })
            })
            .cloned()
            .ok_or_else(|| anyhow!("Visible browser window not found"))?;

        save_target_ref(hwnd_arc, meta_arc, &found);
        unsafe {
            if IsIconic(found.hwnd) != 0 {
                let _ = ShowWindow(found.hwnd, SW_RESTORE);
                let _ = bring_window_to_foreground_for_input_impl(found.hwnd as isize);
            }
        }

        let win_w = (found.rect.right - found.rect.left).max(160);
        let win_h = (found.rect.bottom - found.rect.top).max(120);
        let cx = win_w / 2;
        let cy = win_h / 2;
        let scx = found.rect.left + cx;
        let scy = found.rect.top + cy;
        let (mx, my, mw, mh, mscale) = get_monitor_for_hwnd(found.hwnd);
        let (png_data_url, cw, ch, sc_cx, sc_cy, cap_scale) = if skip_screenshot {
            (None, win_w as u32, win_h as u32, cx, cy, 1.0)
        } else {
            match unsafe { capture_window_png(found.hwnd, &found.rect, win_w as u32, win_h as u32, cx, cy, true) } {
                Ok((url, ow, oh, ncx, ncy, cscale)) => (Some(url), ow, oh, ncx, ncy, cscale),
                Err(_) => (None, win_w as u32, win_h as u32, cx, cy, 1.0),
            }
        };
        let list = wins
            .iter()
            .take(12)
            .map(|w| format!("- {} [{} / {}]", w.title, w.process_name, w.class_name))
            .collect::<Vec<_>>()
            .join("\n");

        Ok(Win32Outcome {
            active: true,
            hwnd: Some(found.hwnd as isize),
            desktop_name: "Windows Desktop".into(),
            window_title: found.title,
            cursor_x: sc_cx,
            cursor_y: sc_cy,
            screen_cursor_x: scx,
            screen_cursor_y: scy,
            capture_origin_x: found.rect.left,
            capture_origin_y: found.rect.top,
            capture_scale: cap_scale,
            cursor_action: "move".into(),
            width: cw,
            height: ch,
            mon_x: mx,
            mon_y: my,
            mon_width: mw,
            mon_height: mh,
            mon_scale: mscale,
            png_data_url,
            windows_summary: format!("Visible windows:\n{list}"),
            log_summary: "Attached to visible browser window".into(),
            verified_text: None,
            verification_ok: None,
        })
    }

    pub fn compute_browser_screen_coords_for_hwnd(
        hwnd_raw: isize,
        loc: &CdpLocatedSelector,
    ) -> Option<(i32, i32, i32, i32, i32, i32)> {
        let hwnd = hwnd_raw as HWND;
        if unsafe { IsWindow(hwnd) } == 0 {
            return None;
        }
        let mut wi: WINDOWINFO = unsafe { std::mem::zeroed() };
        wi.cbSize = std::mem::size_of::<WINDOWINFO>() as u32;
        let (win_left, win_top, client_left, client_top, client_right, client_bottom) = unsafe {
            if GetWindowInfo(hwnd, &mut wi) != 0 {
                (
                    wi.rcWindow.left,
                    wi.rcWindow.top,
                    wi.rcClient.left,
                    wi.rcClient.top,
                    wi.rcClient.right,
                    wi.rcClient.bottom,
                )
            } else {
                let mut r: RECT = std::mem::zeroed();
                GetWindowRect(hwnd, &mut r);
                let mut origin = POINT { x: 0, y: 0 };
                let _ = ClientToScreen(hwnd, &mut origin);
                (r.left, r.top, origin.x, origin.y, r.right, r.bottom)
            }
        };

        let (_, _, _, _, mon_scale) = get_monitor_for_hwnd(hwnd);
        Some(compute_browser_viewport_screen_coords(
            win_left,
            win_top,
            client_left,
            client_top,
            client_right,
            client_bottom,
            mon_scale,
            loc,
        ))
    }

    pub fn perform_real_window_rect_action(
        hwnd_raw: isize,
        action: &str,
        loc: &CdpLocatedSelector,
        text: &str,
        skip_screenshot: bool,
        notifier: Option<&PreActionNotifier>,
    ) -> Result<Win32Outcome> {
        ensure_per_monitor_dpi_aware();
        let hwnd = hwnd_raw as HWND;
        if unsafe { IsWindow(hwnd) } == 0 {
            return Err(anyhow!("Browser window closed"));
        }
        unsafe {
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
        }
        let _ = wait_until_foreground(hwnd, 200);

        let mut rect: RECT = unsafe { std::mem::zeroed() };
        unsafe { get_accurate_window_rect(hwnd, &mut rect) };
        let win_w = (rect.right - rect.left).max(160);
        let win_h = (rect.bottom - rect.top).max(120);

        let (screen_x, screen_y, raw_cx, raw_cy, _, _) =
            compute_browser_screen_coords_for_hwnd(hwnd_raw, loc)
                .ok_or_else(|| anyhow!("Failed to compute browser viewport coordinates"))?;
        let raw_cx = raw_cx.clamp(0, win_w - 1);
        let raw_cy = raw_cy.clamp(0, win_h - 1);

        if let Some(n) = notifier {
            n.emit_pre_action_move(
                raw_cx,
                raw_cy,
                screen_x,
                screen_y,
                rect.left,
                rect.top,
                1.0,
                None,
            );
            if action != "move_cursor" {
                std::thread::sleep(Duration::from_millis(45));
            }
        }

        let moved = send_real_mouse_move_and_action_smooth(
            screen_x,
            screen_y,
            action,
            0,
            false,
            notifier,
            Some((rect.left, rect.top, 1.0, None)),
            hwnd as isize,
            false,
        )?;
        if moved && action == "type_text" && !text.is_empty() {
            std::thread::sleep(Duration::from_millis(25));
            send_unicode_text_via_sendinput(text, false)?;
        }
        if moved && action != "move_cursor" {
            std::thread::sleep(Duration::from_millis(35));
        }

        let (mx, my, mw, mh, mscale) = get_monitor_for_hwnd(hwnd);
        let title = unsafe { window_title_text(hwnd) };
        let (png, cw, ch, cursor_x, cursor_y, cap_scale) = if skip_screenshot {
            (None, win_w as u32, win_h as u32, raw_cx, raw_cy, 1.0)
        } else {
            match unsafe { capture_window_png(hwnd, &rect, win_w as u32, win_h as u32, raw_cx, raw_cy, true) } {
                Ok((u, ow, oh, ncx, ncy, cscale)) => (Some(u), ow, oh, ncx, ncy, cscale),
                Err(_) => (None, win_w as u32, win_h as u32, raw_cx, raw_cy, 1.0),
            }
        };

        Ok(Win32Outcome {
            active: true,
            hwnd: Some(hwnd_raw),
            desktop_name: "Windows Desktop".into(),
            window_title: title,
            cursor_x,
            cursor_y,
            screen_cursor_x: screen_x,
            screen_cursor_y: screen_y,
            capture_origin_x: rect.left,
            capture_origin_y: rect.top,
            capture_scale: cap_scale,
            cursor_action: match action {
                "type_text" => "type".into(),
                "move_cursor" => "move".into(),
                _ => "click".into(),
            },
            width: cw,
            height: ch,
            mon_x: mx,
            mon_y: my,
            mon_width: mw,
            mon_height: mh,
            mon_scale: mscale,
            png_data_url: png,
            windows_summary: format!("Interacted with browser control '{}'", loc.label),
            log_summary: format!("Browser {action} on '{}' at ({screen_x}, {screen_y})", loc.label),
            verified_text: None,
            verification_ok: None,
        })
    }

    fn send_real_mouse_move_and_action(
        screen_x: i32,
        screen_y: i32,
        action: &str,
        delta_y: i32,
        allow_uipi_fallback: bool,
    ) -> Result<()> {
        let _ = send_real_mouse_move_and_action_smooth(
            screen_x,
            screen_y,
            action,
            delta_y,
            allow_uipi_fallback,
            None,
            None,
            0,
            false,
        )?;
        Ok(())
    }

    pub(super) fn send_wheel_atomic_restore_impl(
        screen_x: i32,
        screen_y: i32,
        delta_y: i32,
    ) -> Result<()> {
        let _ = send_real_mouse_move_and_action_smooth(
            screen_x,
            screen_y,
            "scroll",
            delta_y,
            true,
            None,
            None,
            0,
            true,
        )?;
        Ok(())
    }

    pub(super) fn send_mouse_action_atomic_restore_impl(
        screen_x: i32,
        screen_y: i32,
        action: &str,
    ) -> Result<()> {
        let _ = send_real_mouse_move_and_action_smooth(
            screen_x,
            screen_y,
            action,
            0,
            true,
            None,
            None,
            0,
            true,
        )?;
        Ok(())
    }

    pub(super) fn send_vk_tap_global_impl(vk: u16) -> Result<()> {
        let inputs = [make_vk_input(vk, false), make_vk_input(vk, true)];
        let sent = unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            )
        };
        if sent != inputs.len() as u32 {
            return Err(format_win32_input_error("Global VK tap SendInput"));
        }
        Ok(())
    }

    fn make_scancode_input(vk: u16, key_up: bool) -> INPUT {
        let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16 };
        let mut flags = KEYEVENTF_SCANCODE;
        if is_extended_vk(vk) {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if key_up {
            flags |= KEYEVENTF_KEYUP;
        }
        // Fall back to VK flags if MapVirtualKeyW returns 0 (e.g. non-printable synthetic VK).
        let (w_vk, w_scan, dw_flags) = if scan == 0 {
            let mut vf = if is_extended_vk(vk) {
                KEYEVENTF_EXTENDEDKEY
            } else {
                0
            };
            if key_up {
                vf |= KEYEVENTF_KEYUP;
            }
            (vk, 0u16, vf)
        } else {
            (0u16, scan, flags)
        };
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: w_vk,
                    wScan: w_scan,
                    dwFlags: dw_flags,
                    time: 0,
                    dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                },
            },
        }
    }

    pub(super) fn send_game_scancode_key_hold_impl(
        vk: u16,
        with_shift: bool,
        hold_ms: u64,
        cancel_check: impl Fn() -> Result<()>,
    ) -> Result<()> {
        struct PressedKeysGuard {
            pressed: Vec<u16>,
        }
        impl Drop for PressedKeysGuard {
            fn drop(&mut self) {
                if self.pressed.is_empty() {
                    return;
                }
                let ups: Vec<INPUT> = self
                    .pressed
                    .iter()
                    .rev()
                    .map(|&k| make_scancode_input(k, true))
                    .collect();
                unsafe {
                    let _ = SendInput(
                        ups.len() as u32,
                        ups.as_ptr(),
                        std::mem::size_of::<INPUT>() as i32,
                    );
                }
            }
        }

        let mut guard = PressedKeysGuard {
            pressed: Vec::with_capacity(2),
        };
        let mut press_one = |key_vk: u16| -> Result<()> {
            let inp = make_scancode_input(key_vk, false);
            let sent = unsafe { SendInput(1, &inp, std::mem::size_of::<INPUT>() as i32) };
            if sent != 1 {
                return Err(format_win32_input_error("Scancode key down SendInput"));
            }
            guard.pressed.push(key_vk);
            Ok(())
        };

        cancel_check()?;
        if with_shift {
            press_one(VK_SHIFT)?;
        }
        press_one(vk)?;

        let deadline = std::time::Instant::now() + Duration::from_millis(hold_ms.clamp(12, 1200));
        loop {
            cancel_check()?;
            let now = std::time::Instant::now();
            if now >= deadline {
                break;
            }
            std::thread::sleep(deadline.saturating_duration_since(now).min(Duration::from_millis(15)));
        }
        // PressedKeysGuard unconditionally emits KEYEVENTF_KEYUP in reverse order on drop.
        drop(guard);
        Ok(())
    }

    /// Moves the physical Win32 cursor smoothly via synchronous `SetCursorPos` steps (zero 0..65535 quantization),
    /// checking Stop (`abort_flag`), Escape delta, `steer_pending`, and active user drag (`GetAsyncKeyState`)
    /// on EVERY step, verifying exact final `(screen_x, screen_y)` and foreground/occlusion ownership before clicking.
    /// When `restore_cursor` is true, performs `SetCursorPos -> 8ms hover -> timed DOWN/UP -> 10ms -> restore orig`.
    /// Never pins the cursor and never sets `paused_by_user_takeover`.
    /// Returns `Ok(true)` if the action executed, `Ok(false)` if halted cleanly for `steer_pending`.
    fn send_real_mouse_move_and_action_smooth(
        screen_x: i32,
        screen_y: i32,
        action: &str,
        delta_y: i32,
        allow_uipi_fallback: bool,
        notifier: Option<&PreActionNotifier>,
        overlay_ctx: Option<(i32, i32, f64, Option<&str>)>,
        target_hwnd: isize,
        restore_cursor: bool,
    ) -> Result<bool> {
        send_real_mouse_move_and_action_smooth_opts(
            screen_x,
            screen_y,
            action,
            delta_y,
            allow_uipi_fallback,
            notifier,
            overlay_ctx,
            target_hwnd,
            restore_cursor,
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn send_real_mouse_move_and_action_smooth_opts(
        screen_x: i32,
        screen_y: i32,
        action: &str,
        delta_y: i32,
        allow_uipi_fallback: bool,
        notifier: Option<&PreActionNotifier>,
        overlay_ctx: Option<(i32, i32, f64, Option<&str>)>,
        target_hwnd: isize,
        restore_cursor: bool,
        keep_cursor_on_target: bool,
    ) -> Result<bool> {
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);

            let abort_flag = notifier.map(|n| n.abort_flag.as_ref());
            let steer_flag = notifier.map(|n| n.steer_pending.as_ref());
            let esc_start = crate::skydive_native::escape_press_count();
            let requires_focus_guard = target_hwnd != 0
                && matches!(
                    action,
                    "click" | "double_click" | "right_click" | "type_text" | "set_text"
                );

            let check_cancelled = |phase: &str| -> Result<()> {
                if abort_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
                    return Err(anyhow!("Cancelled: abort requested ({phase})"));
                }
                if crate::skydive_native::escape_press_count() != esc_start {
                    return Err(anyhow!("Cancelled: Escape pressed ({phase})"));
                }
                if crate::skydive_native::is_user_mouse_button_down() {
                    return Err(anyhow!("Cancelled: user is dragging ({phase})"));
                }
                Ok(())
            };
            let check_target_ownership = || -> Result<()> {
                if requires_focus_guard {
                    let fg_hwnd =
                        windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() as isize;
                    let fg_ok = crate::skydive_native::is_foreground_hwnd(target_hwnd)
                        || crate::skydive_native::is_owned_popup_of_hwnd(target_hwnd, fg_hwnd);
                    if !fg_ok
                        || !crate::skydive_native::verify_point_belongs_to_hwnd(
                            target_hwnd,
                            screen_x,
                            screen_y,
                        )
                    {
                        return Err(anyhow!("target changed: focus or occlusion changed"));
                    }
                }
                Ok(())
            };

            check_cancelled("before move")?;
            if steer_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
                return Ok(false);
            }
            check_target_ownership()?;

            let (ox, oy, cap_scale, win_title) = overlay_ctx.unwrap_or((vx, vy, 1.0, None));

            if restore_cursor {
                let mut orig_pt = POINT { x: 0, y: 0 };
                let got_orig = GetCursorPos(&mut orig_pt) != 0;

                if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(screen_x, screen_y) == 0 {
                    let _ = allow_uipi_fallback;
                    return Err(format_win32_input_error("Atomic SetCursorPos"));
                }
                // Also emit normalized MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE
                // so Chromium/Electron/Roblox/UWP hit-testing updates hover state reliably.
                let v_x = windows_sys::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
                    windows_sys::Win32::UI::WindowsAndMessaging::SM_XVIRTUALSCREEN,
                );
                let v_y = windows_sys::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
                    windows_sys::Win32::UI::WindowsAndMessaging::SM_YVIRTUALSCREEN,
                );
                let v_w = windows_sys::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
                    windows_sys::Win32::UI::WindowsAndMessaging::SM_CXVIRTUALSCREEN,
                )
                .max(1);
                let v_h = windows_sys::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
                    windows_sys::Win32::UI::WindowsAndMessaging::SM_CYVIRTUALSCREEN,
                )
                .max(1);
                let abs_x = (((screen_x - v_x) as f64 * 65535.0) / (v_w - 1).max(1) as f64)
                    .round()
                    .clamp(0.0, 65535.0) as i32;
                let abs_y = (((screen_y - v_y) as f64 * 65535.0) / (v_h - 1).max(1) as f64)
                    .round()
                    .clamp(0.0, 65535.0) as i32;
                let move_inp = INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: abs_x,
                            dy: abs_y,
                            mouseData: 0,
                            dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                            time: 0,
                            dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                        },
                    },
                };
                let _ = SendInput(1, &move_inp, std::mem::size_of::<INPUT>() as i32);
                // Let Chromium/WinUI settle hover hit-testing before button down.
                std::thread::sleep(Duration::from_millis(22));
                let make_btn = |flags: u32, data: u32| INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: 0,
                            dy: 0,
                            mouseData: data,
                            dwFlags: flags,
                            time: 0,
                            dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                        },
                    },
                };
                let still_at_target = || {
                    let mut actual = POINT { x: 0, y: 0 };
                    GetCursorPos(&mut actual) != 0
                        && (actual.x - screen_x).abs() <= 3
                        && (actual.y - screen_y).abs() <= 3
                };
                let restore_orig = || {
                    if got_orig && still_at_target() {
                        let _ = windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(
                            orig_pt.x, orig_pt.y,
                        );
                    }
                };
                let has_action = matches!(
                    action,
                    "click" | "type_text" | "set_text" | "double_click" | "right_click" | "scroll"
                );
                if has_action {
                    if let Err(e) = check_cancelled("before atomic button down") {
                        restore_orig();
                        return Err(e);
                    }
                    if steer_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
                        restore_orig();
                        return Ok(false);
                    }
                    if let Err(e) = check_target_ownership() {
                        restore_orig();
                        return Err(e);
                    }
                    if !still_at_target() {
                        return Err(anyhow!("Cancelled: cursor moved before button down"));
                    }
                    let send_one = |flags: u32, data: u32| -> u32 {
                        let inp = make_btn(flags, data);
                        SendInput(1, &inp, std::mem::size_of::<INPUT>() as i32)
                    };
                    let (sent_act, expected_act) = match action {
                        "click" | "type_text" | "set_text" => {
                            let s1 = send_one(MOUSEEVENTF_LEFTDOWN, 0);
                            std::thread::sleep(Duration::from_millis(26));
                            let s2 = send_one(MOUSEEVENTF_LEFTUP, 0);
                            (s1 + s2, 2u32)
                        }
                        "double_click" => {
                            let s1 = send_one(MOUSEEVENTF_LEFTDOWN, 0);
                            std::thread::sleep(Duration::from_millis(16));
                            let s2 = send_one(MOUSEEVENTF_LEFTUP, 0);
                            std::thread::sleep(Duration::from_millis(28));
                            check_cancelled("before second button down")?;
                            check_target_ownership()?;
                            if !still_at_target() {
                                return Err(anyhow!("Cancelled: cursor moved before second button down"));
                            }
                            let s3 = send_one(MOUSEEVENTF_LEFTDOWN, 0);
                            std::thread::sleep(Duration::from_millis(16));
                            let s4 = send_one(MOUSEEVENTF_LEFTUP, 0);
                            (s1 + s2 + s3 + s4, 4u32)
                        }
                        "right_click" => {
                            let s1 = send_one(MOUSEEVENTF_RIGHTDOWN, 0);
                            std::thread::sleep(Duration::from_millis(24));
                            let s2 = send_one(MOUSEEVENTF_RIGHTUP, 0);
                            (s1 + s2, 2u32)
                        }
                        "scroll" => {
                            let notches = split_wheel_delta_notches(delta_y);
                            let mut sent = 0u32;
                            for (idx, notch) in notches.iter().enumerate() {
                                if idx > 0 {
                                    std::thread::sleep(Duration::from_millis(14));
                                }
                                sent += send_one(MOUSEEVENTF_WHEEL, *notch as u32);
                            }
                            (sent, notches.len() as u32)
                        }
                        _ => (0u32, 0u32),
                    };
                    let settle_ms = if action == "scroll" { 55 } else { 28 };
                    std::thread::sleep(Duration::from_millis(settle_ms));
                    // Keep the pointer on right-click / menu targets so hover submenus do not collapse immediately.
                    if action != "right_click" && !keep_cursor_on_target {
                        restore_orig();
                    }
                    if sent_act != expected_act {
                        let _ = allow_uipi_fallback;
                        return Err(format_win32_input_error("Atomic mouse action SendInput"));
                    }
                    if let Some(n) = notifier {
                        n.record_agent_cursor_pos(screen_x, screen_y);
                        if matches!(action, "click" | "double_click" | "right_click") {
                            n.emit_cursor_step(
                                screen_x,
                                screen_y,
                                ox,
                                oy,
                                cap_scale,
                                win_title,
                                action,
                            );
                        }
                    }
                } else {
                    restore_orig();
                }
                return Ok(true);
            }

            let speed = notifier
                .map(|n| n.cursor_speed())
                .unwrap_or_else(|| "instant".into());
            let profile = cursor_motion_profile(&speed);
            let mut cur_pt = POINT { x: screen_x, y: screen_y };
            let got_cur = GetCursorPos(&mut cur_pt) != 0;
            let start = if got_cur && profile.steps > 1 {
                (cur_pt.x, cur_pt.y)
            } else {
                (screen_x, screen_y)
            };
            let path = compute_cubic_bezier_cursor_path(start, (screen_x, screen_y), profile.steps);
            let step_sleep_ms = if profile.steps <= 1 {
                0
            } else {
                (profile.duration_ms / (profile.steps as u64)).clamp(1, 15)
            };

            let outcome = run_cursor_interpolation_steps(
                &path,
                step_sleep_ms,
                abort_flag,
                steer_flag,
                |_idx, _target_step| {
                    crate::skydive_native::escape_press_count() != esc_start
                        || crate::skydive_native::is_user_mouse_button_down()
                },
                |_idx, (ix, iy)| {
                    if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(ix, iy) == 0 {
                        let _ = allow_uipi_fallback;
                        return Err(format_win32_input_error("Real OS SetCursorPos step"));
                    }
                    if let Some(n) = notifier {
                        n.record_agent_cursor_pos(ix, iy);
                        n.emit_cursor_step(ix, iy, ox, oy, cap_scale, win_title, "move");
                    }
                    Ok(())
                },
            )?;

            match outcome {
                CursorMoveOutcome::Interrupted { reason: "steer", .. } => {
                    return Ok(false);
                }
                CursorMoveOutcome::Interrupted { reason: "abort", .. } => {
                    return Err(anyhow!("Cancelled: abort requested (cursor movement)"));
                }
                CursorMoveOutcome::Interrupted { reason: "takeover", .. } => {
                    check_cancelled("during move")?;
                    return Err(anyhow!("Cancelled: user is dragging (during move)"));
                }
                _ => {}
            }

            check_cancelled("before click")?;
            if steer_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
                return Ok(false);
            }
            // Final exact physical-pixel SetCursorPos (zero 0..65535 quantization drift).
            if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(screen_x, screen_y) == 0 {
                let _ = allow_uipi_fallback;
                return Err(format_win32_input_error("Real OS SetCursorPos final"));
            }
            let mut actual = POINT { x: 0, y: 0 };
            if GetCursorPos(&mut actual) == 0
                || !is_pointer_within_tolerance((actual.x, actual.y), (screen_x, screen_y), 2)
            {
                let _ = windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(screen_x, screen_y);
                actual = POINT { x: 0, y: 0 };
                if GetCursorPos(&mut actual) == 0
                    || !is_pointer_within_tolerance((actual.x, actual.y), (screen_x, screen_y), 2)
                {
                    return Err(anyhow!(
                        "Cancelled: pointer did not reach ({screen_x}, {screen_y}), got ({}, {})",
                        actual.x,
                        actual.y
                    ));
                }
            }
            // Emit a real Win32 virtual-desk MOUSEEVENTF_MOVE event so Roblox (WINDOWSCLIENT),
            // Unity/Unreal, and Chromium register hover/MouseEnter before button-down.
            let game_move_inp = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: normalize_virtual_screen_coord(screen_x, vx, vw),
                        dy: normalize_virtual_screen_coord(screen_y, vy, vh),
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                        time: 0,
                        dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                    },
                },
            };
            let _ = SendInput(1, &game_move_inp, std::mem::size_of::<INPUT>() as i32);
            if let Some(n) = notifier {
                n.record_agent_cursor_pos(actual.x, actual.y);
                if action == "move_cursor" {
                    n.emit_cursor_step(actual.x, actual.y, ox, oy, cap_scale, win_title, "move");
                }
            }

            // Pure button-down/up inputs (no MOUSEEVENTF_ABSOLUTE) click at the exact SetCursorPos pixel.
            let make_btn = |flags: u32, data: u32| INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: data,
                        dwFlags: flags,
                        time: 0,
                        dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                    },
                },
            };

            let mut action_inputs: Vec<INPUT> = Vec::new();
            match action {
                "click" | "type_text" | "set_text" => {
                    action_inputs.push(make_btn(MOUSEEVENTF_LEFTDOWN, 0));
                    action_inputs.push(make_btn(MOUSEEVENTF_LEFTUP, 0));
                }
                "double_click" => {
                    action_inputs.push(make_btn(MOUSEEVENTF_LEFTDOWN, 0));
                    action_inputs.push(make_btn(MOUSEEVENTF_LEFTUP, 0));
                    action_inputs.push(make_btn(MOUSEEVENTF_LEFTDOWN, 0));
                    action_inputs.push(make_btn(MOUSEEVENTF_LEFTUP, 0));
                }
                "right_click" => {
                    action_inputs.push(make_btn(MOUSEEVENTF_RIGHTDOWN, 0));
                    action_inputs.push(make_btn(MOUSEEVENTF_RIGHTUP, 0));
                }
                "scroll" => {
                    let wheel = (-delta_y).clamp(-2400, 2400) as i32 as u32;
                    let norm_x = normalize_virtual_screen_coord(screen_x, vx, vw);
                    let norm_y = normalize_virtual_screen_coord(screen_y, vy, vh);
                    action_inputs.push(INPUT {
                        r#type: INPUT_MOUSE,
                        Anonymous: INPUT_0 {
                            mi: MOUSEINPUT {
                                dx: norm_x,
                                dy: norm_y,
                                mouseData: wheel,
                                dwFlags: MOUSEEVENTF_WHEEL | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                                time: 0,
                                dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                            },
                        },
                    });
                }
                _ => {}
            }

            if !action_inputs.is_empty() {
                check_cancelled("before button down")?;
                if steer_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
                    return Ok(false);
                }
                check_target_ownership()?;
                // For game/non-restore clicks, settle hover >=22ms and hold DOWN->UP >=32ms
                // with an RAII button-up guard so a cancel or abort never leaves a mouse button stuck.
                if matches!(action, "click" | "double_click" | "right_click" | "type_text" | "set_text") {
                    struct MouseReleaseGuard {
                        release_flag: Option<u32>,
                    }
                    impl Drop for MouseReleaseGuard {
                        fn drop(&mut self) {
                            if let Some(flag) = self.release_flag.take() {
                                let inp = INPUT {
                                    r#type: INPUT_MOUSE,
                                    Anonymous: INPUT_0 {
                                        mi: MOUSEINPUT {
                                            dx: 0,
                                            dy: 0,
                                            mouseData: 0,
                                            dwFlags: flag,
                                            time: 0,
                                            dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                                        },
                                    },
                                };
                                unsafe {
                                    let _ = SendInput(1, &inp, std::mem::size_of::<INPUT>() as i32);
                                }
                            }
                        }
                    }
                    std::thread::sleep(Duration::from_millis(28));
                    let send_one = |flags: u32, data: u32| -> u32 {
                        let inp = make_btn(flags, data);
                        SendInput(1, &inp, std::mem::size_of::<INPUT>() as i32)
                    };
                    let check_hold_cancelled = |phase: &str, self_lbutton_down: bool| -> Result<()> {
                        if abort_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
                            return Err(anyhow!("Cancelled: abort requested ({phase})"));
                        }
                        if crate::skydive_native::escape_press_count() != esc_start {
                            return Err(anyhow!("Cancelled: Escape pressed ({phase})"));
                        }
                        // During our own synthetic LEFTDOWN->LEFTUP hold, GetAsyncKeyState(VK_LBUTTON)
                        // reflects our injected button state, so only treat Escape/abort (or right-drag
                        // during a left hold) as cancellation until we release.
                        if !self_lbutton_down && crate::skydive_native::is_user_mouse_button_down() {
                            return Err(anyhow!("Cancelled: user is dragging ({phase})"));
                        }
                        Ok(())
                    };
                    let hold_sleep =
                        |total_ms: u64, phase: &str, self_btn_down: bool| -> Result<()> {
                            let deadline =
                                std::time::Instant::now() + Duration::from_millis(total_ms);
                            loop {
                                check_hold_cancelled(phase, self_btn_down)?;
                                let now = std::time::Instant::now();
                                if now >= deadline {
                                    return Ok(());
                                }
                                std::thread::sleep(
                                    deadline
                                        .saturating_duration_since(now)
                                        .min(Duration::from_millis(10)),
                                );
                            }
                        };
                    let (sent_act, expected_act) = match action {
                        "click" | "type_text" | "set_text" => {
                            let s1 = send_one(MOUSEEVENTF_LEFTDOWN, 0);
                            let mut rg = MouseReleaseGuard {
                                release_flag: (s1 == 1).then_some(MOUSEEVENTF_LEFTUP),
                            };
                            hold_sleep(42, "during left click hold", s1 == 1)?;
                            rg.release_flag = None;
                            let s2 = send_one(MOUSEEVENTF_LEFTUP, 0);
                            (s1 + s2, 2u32)
                        }
                        "double_click" => {
                            let s1 = send_one(MOUSEEVENTF_LEFTDOWN, 0);
                            let mut rg = MouseReleaseGuard {
                                release_flag: (s1 == 1).then_some(MOUSEEVENTF_LEFTUP),
                            };
                            hold_sleep(20, "during double click hold 1", s1 == 1)?;
                            rg.release_flag = None;
                            let s2 = send_one(MOUSEEVENTF_LEFTUP, 0);
                            hold_sleep(30, "before second click", false)?;
                            check_target_ownership()?;
                            let s3 = send_one(MOUSEEVENTF_LEFTDOWN, 0);
                            let mut rg2 = MouseReleaseGuard {
                                release_flag: (s3 == 1).then_some(MOUSEEVENTF_LEFTUP),
                            };
                            hold_sleep(20, "during double click hold 2", s3 == 1)?;
                            rg2.release_flag = None;
                            let s4 = send_one(MOUSEEVENTF_LEFTUP, 0);
                            (s1 + s2 + s3 + s4, 4u32)
                        }
                        "right_click" => {
                            let s1 = send_one(MOUSEEVENTF_RIGHTDOWN, 0);
                            let mut rg = MouseReleaseGuard {
                                release_flag: (s1 == 1).then_some(MOUSEEVENTF_RIGHTUP),
                            };
                            hold_sleep(42, "during right click hold", s1 == 1)?;
                            rg.release_flag = None;
                            let s2 = send_one(MOUSEEVENTF_RIGHTUP, 0);
                            (s1 + s2, 2u32)
                        }
                        _ => (0u32, 0u32),
                    };
                    if sent_act != expected_act {
                        let _ = allow_uipi_fallback;
                        return Err(format_win32_input_error("Real OS mouse action SendInput"));
                    }
                } else {
                    let sent_act = SendInput(
                        action_inputs.len() as u32,
                        action_inputs.as_ptr(),
                        std::mem::size_of::<INPUT>() as i32,
                    );
                    if sent_act != action_inputs.len() as u32 {
                        let _ = allow_uipi_fallback;
                        return Err(format_win32_input_error("Real OS mouse action SendInput"));
                    }
                }
                if let Some(n) = notifier {
                    if matches!(action, "click" | "double_click" | "right_click") {
                        n.emit_cursor_step(actual.x, actual.y, ox, oy, cap_scale, win_title, action);
                    }
                }
            }
            Ok(true)
        }
    }

    fn send_real_mouse_drag(
        sx1: i32,
        sy1: i32,
        sx2: i32,
        sy2: i32,
        steps: u32,
        allow_uipi_fallback: bool,
        abort_flag: Option<&AtomicBool>,
        notifier: Option<&PreActionNotifier>,
        overlay_ctx: Option<(i32, i32, f64, Option<&str>)>,
    ) -> Result<bool> {
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
            let (ox, oy, cap_scale, win_title) = overlay_ctx.unwrap_or((vx, vy, 1.0, None));
            let steer_flag = notifier.map(|n| n.steer_pending.as_ref());

            let make_mouse = |x: i32, y: i32, flags: u32| -> INPUT {
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: normalize_virtual_screen_coord(x, vx, vw),
                            dy: normalize_virtual_screen_coord(y, vy, vh),
                            mouseData: 0,
                            dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                            time: 0,
                            dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                        },
                    },
                }
            };

            let esc_start = crate::skydive_native::escape_press_count();
            if crate::skydive_native::is_user_mouse_button_down() {
                return Err(anyhow!("Cancelled: user is dragging (before drag start)"));
            }
            let start_inputs = [
                make_mouse(sx1, sy1, MOUSEEVENTF_MOVE),
                make_mouse(sx1, sy1, MOUSEEVENTF_LEFTDOWN),
            ];
            if SendInput(
                start_inputs.len() as u32,
                start_inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            ) == 0
            {
                let _ = allow_uipi_fallback;
                return Err(format_win32_input_error("Real OS mouse drag start SendInput"));
            }
            std::thread::sleep(Duration::from_millis(12));

            let n_steps = steps.clamp(1, 30);
            let path = compute_cubic_bezier_cursor_path((sx1, sy1), (sx2, sy2), n_steps);
            let outcome = run_cursor_interpolation_steps(
                &path,
                10,
                abort_flag,
                steer_flag,
                |_idx, _pos| crate::skydive_native::escape_press_count() != esc_start,
                |_idx, (ix, iy)| {
                    if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(ix, iy) == 0 {
                        return Err(format_win32_input_error("Real OS mouse drag SetCursorPos"));
                    }
                    if let Some(n) = notifier {
                        n.record_agent_cursor_pos(ix, iy);
                        n.emit_cursor_step(ix, iy, ox, oy, cap_scale, win_title, "drag");
                    }
                    Ok(())
                },
            )?;

            match outcome {
                CursorMoveOutcome::Interrupted { reason, stopped_pos: (rx, ry), .. } => {
                    let release = make_mouse(rx, ry, MOUSEEVENTF_LEFTUP);
                    let _ = SendInput(1, &release as *const INPUT, std::mem::size_of::<INPUT>() as i32);
                    if reason == "steer" {
                        return Ok(false);
                    }
                    let msg = if reason == "takeover" {
                        "Cancelled: Escape pressed during drag".to_string()
                    } else {
                        "Aborted: cancelled in-flight drag".into()
                    };
                    return Err(anyhow!("{msg}"));
                }
                CursorMoveOutcome::Completed { .. } => {}
            }

            let up = make_mouse(sx2, sy2, MOUSEEVENTF_LEFTUP);
            if SendInput(1, &up as *const INPUT, std::mem::size_of::<INPUT>() as i32) == 0 {
                return Err(format_win32_input_error("Real OS mouse drag release SendInput"));
            }
            Ok(true)
        }
    }

    pub(super) fn send_drag_atomic_restore_impl(
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
    ) -> Result<()> {
        struct CursorRestoreGuard {
            orig_x: i32,
            orig_y: i32,
            active: bool,
        }
        impl Drop for CursorRestoreGuard {
            fn drop(&mut self) {
                if self.active {
                    unsafe {
                        let _ = windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(
                            self.orig_x,
                            self.orig_y,
                        );
                    }
                }
            }
        }

        struct DragLeftUpGuard {
            last_x: i32,
            last_y: i32,
            vx: i32,
            vy: i32,
            vw: i32,
            vh: i32,
            released: bool,
        }
        impl Drop for DragLeftUpGuard {
            fn drop(&mut self) {
                if !self.released {
                    let up = INPUT {
                        r#type: INPUT_MOUSE,
                        Anonymous: INPUT_0 {
                            mi: MOUSEINPUT {
                                dx: normalize_virtual_screen_coord(self.last_x, self.vx, self.vw),
                                dy: normalize_virtual_screen_coord(self.last_y, self.vy, self.vh),
                                mouseData: 0,
                                dwFlags: MOUSEEVENTF_LEFTUP
                                    | MOUSEEVENTF_ABSOLUTE
                                    | MOUSEEVENTF_VIRTUALDESK,
                                time: 0,
                                dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                            },
                        },
                    };
                    unsafe {
                        let _ = SendInput(1, &up, std::mem::size_of::<INPUT>() as i32);
                    }
                    self.released = true;
                }
            }
        }

        unsafe {
            ensure_per_monitor_dpi_aware();
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);

            let make_mouse = |x: i32, y: i32, flags: u32| -> INPUT {
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: normalize_virtual_screen_coord(x, vx, vw),
                            dy: normalize_virtual_screen_coord(y, vy, vh),
                            mouseData: 0,
                            dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                            time: 0,
                            dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                        },
                    },
                }
            };

            let esc_start = crate::skydive_native::escape_press_count();
            if crate::skydive_native::is_user_mouse_button_down() {
                return Err(anyhow!("Cancelled: user is dragging (before atomic drag start)"));
            }

            let mut orig_pt = POINT { x: 0, y: 0 };
            let got_orig = GetCursorPos(&mut orig_pt) != 0;
            // Declare cursor guard before button guard so Rust drops button release FIRST,
            // then restores the user's cursor position.
            let _cursor_guard = CursorRestoreGuard {
                orig_x: orig_pt.x,
                orig_y: orig_pt.y,
                active: got_orig,
            };

            let start_inputs = [
                make_mouse(x1, y1, MOUSEEVENTF_MOVE),
                make_mouse(x1, y1, MOUSEEVENTF_LEFTDOWN),
            ];
            let sent_start = SendInput(
                start_inputs.len() as u32,
                start_inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            );
            if sent_start < start_inputs.len() as u32 {
                return Err(format_win32_input_error(
                    "Atomic drag start SendInput",
                ));
            }
            let mut up_guard = DragLeftUpGuard {
                last_x: x1,
                last_y: y1,
                vx,
                vy,
                vw,
                vh,
                released: false,
            };
            std::thread::sleep(Duration::from_millis(12));

            let path = compute_cubic_bezier_cursor_path((x1, y1), (x2, y2), 12);
            let outcome = run_cursor_interpolation_steps(
                &path,
                10,
                None,
                None,
                |_idx, _pos| crate::skydive_native::escape_press_count() != esc_start,
                |_idx, (ix, iy)| {
                    up_guard.last_x = ix;
                    up_guard.last_y = iy;
                    if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(ix, iy) == 0 {
                        return Err(format_win32_input_error("Atomic drag SetCursorPos"));
                    }
                    Ok(())
                },
            )?;

            match outcome {
                CursorMoveOutcome::Interrupted { stopped_pos: (rx, ry), .. } => {
                    up_guard.last_x = rx;
                    up_guard.last_y = ry;
                    return Err(anyhow!("Cancelled: Escape pressed during atomic drag"));
                }
                CursorMoveOutcome::Completed { .. } => {}
            }

            let up = make_mouse(x2, y2, MOUSEEVENTF_LEFTUP);
            if SendInput(1, &up, std::mem::size_of::<INPUT>() as i32) == 0 {
                return Err(format_win32_input_error(
                    "Atomic drag release SendInput",
                ));
            }
            up_guard.released = true;
            std::thread::sleep(Duration::from_millis(10));
            Ok(())
        }
    }

    const MOUSEEVENTF_MOVE_NOCOALESCE_ID: u32 = 0x2000;
    const MOUSEEVENTF_MIDDLEDOWN_ID: u32 = 0x0020;
    const MOUSEEVENTF_MIDDLEUP_ID: u32 = 0x0040;
    const CF_DIB_ID: u32 = 8;
    const CF_DIBV5_ID: u32 = 17;
    const CF_BITMAP_ID: u32 = 2;
    const GMEM_ZEROINIT_ID: u32 = 0x0040;
    const VK_MENU_ID: u16 = 0x12;

    struct SafeCursorRestoreGuard {
        original: Option<(i32, i32)>,
        expected: Option<(i32, i32)>,
    }
    impl SafeCursorRestoreGuard {
        fn new() -> Self {
            let original = crate::skydive_native::physical_cursor();
            Self { original, expected: original }
        }

        fn check_cursor(&self, tolerance: u32) -> Result<()> {
            if self.expected.zip(crate::skydive_native::physical_cursor())
                .is_some_and(|(expected, actual)| {
                    actual.0.abs_diff(expected.0) <= tolerance
                        && actual.1.abs_diff(expected.1) <= tolerance
                })
            {
                Ok(())
            } else {
                Err(anyhow!("Cancelled: cursor moved during foreground input"))
            }
        }

        fn check_after_absolute_move(&mut self, point: (i32, i32)) -> Result<()> {
            self.expected = Some(point);
            // An injected absolute move can be queued briefly before GetCursorPos sees it.
            for _ in 0..4 {
                if self.check_cursor(4).is_ok() {
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(2));
            }
            self.check_cursor(4)
        }
    }
    impl Drop for SafeCursorRestoreGuard {
        fn drop(&mut self) {
            if let Some((x, y)) = self.original.filter(|_| self.check_cursor(3).is_ok()) {
                unsafe {
                    let _ = windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(x, y);
                }
            }
        }
    }

    fn check_pointer_target(target_hwnd: isize, point: Option<(i32, i32)>) -> Result<()> {
        if target_hwnd == 0
            || !crate::skydive_native::is_foreground_hwnd(target_hwnd)
            || point.is_some_and(|(x, y)| {
                !crate::skydive_native::verify_point_belongs_to_hwnd(target_hwnd, x, y)
            })
        {
            return Err(anyhow!("target changed: focus or occlusion changed"));
        }
        Ok(())
    }

    struct ModifierReleaseGuard {
        vks: Vec<u16>,
        released: bool,
    }
    impl ModifierReleaseGuard {
        fn release_now(&mut self) {
            if self.released || self.vks.is_empty() {
                self.released = true;
                return;
            }
            let inputs: Vec<INPUT> = self
                .vks
                .iter()
                .rev()
                .map(|&vk| INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: vk,
                            wScan: unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16 },
                            dwFlags: KEYEVENTF_KEYUP,
                            time: 0,
                            dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                        },
                    },
                })
                .collect();
            unsafe {
                let _ = SendInput(
                    inputs.len() as u32,
                    inputs.as_ptr(),
                    std::mem::size_of::<INPUT>() as i32,
                );
            }
            self.released = true;
        }
    }
    impl Drop for ModifierReleaseGuard {
        fn drop(&mut self) {
            self.release_now();
        }
    }

    struct MouseButtonReleaseGuard {
        up_flag: u32,
        released: bool,
    }
    impl MouseButtonReleaseGuard {
        fn release_now(&mut self) -> Result<()> {
            if self.released {
                return Ok(());
            }
            let up = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: 0,
                        dwFlags: self.up_flag,
                        time: 0,
                        dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                    },
                },
            };
            let sent = unsafe { SendInput(1, &up, std::mem::size_of::<INPUT>() as i32) };
            self.released = true;
            if sent == 0 {
                return Err(format_win32_input_error("Mouse button release SendInput"));
            }
            Ok(())
        }
    }
    impl Drop for MouseButtonReleaseGuard {
        fn drop(&mut self) {
            let _ = self.release_now();
        }
    }

    pub(super) fn send_draw_strokes_paced_impl(
        strokes: &[Vec<(i32, i32)>],
        smooth: bool,
        pace_ms: u64,
        target_hwnd: isize,
        cancelled: impl Fn() -> bool,
    ) -> Result<usize> {
        use crate::skydive_native::{is_user_mouse_button_down_except, PointerButton};
        if strokes.is_empty() {
            return Err(anyhow!("No strokes provided for draw_strokes"));
        }
        unsafe {
            ensure_per_monitor_dpi_aware();
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
            let esc_start = crate::skydive_native::escape_press_count();
            if crate::skydive_native::is_user_mouse_button_down() {
                return Err(anyhow!("Cancelled: user is dragging (before draw_strokes)"));
            }

            let make_abs = |x: i32, y: i32, flags: u32| -> INPUT {
                INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx: normalize_virtual_screen_coord(x, vx, vw),
                            dy: normalize_virtual_screen_coord(y, vy, vh),
                            mouseData: 0,
                            dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                            time: 0,
                            dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                        },
                    },
                }
            };

            let mut cursor_guard = SafeCursorRestoreGuard::new();
            let check_interruption = |injected| -> Result<()> {
                if cancelled() || crate::skydive_native::escape_press_count() != esc_start
                    || is_user_mouse_button_down_except(injected)
                {
                    return Err(anyhow!("Cancelled: draw_strokes interrupted"));
                }
                check_pointer_target(target_hwnd, None)
            };

            let mut total_pts = 0usize;
            for raw_stroke in strokes {
                if raw_stroke.len() < 2 {
                    continue;
                }
                check_interruption(None)?;
                cursor_guard.check_cursor(4)?;
                let step_px = if pace_ms == 0 { 4.0 } else { 6.0 };
                let pts = if smooth {
                    catmull_rom_resample(raw_stroke, step_px)
                } else {
                    subdivide_polyline(raw_stroke, step_px)
                };
                if pts.len() < 2 {
                    continue;
                }
                // Position cursor directly onto stroke start so WinUI 3 / Paint canvas captures pointerdown cleanly.
                check_pointer_target(target_hwnd, Some(pts[0]))?;
                if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(pts[0].0, pts[0].1) == 0 {
                    return Err(format_win32_input_error("draw_strokes SetCursorPos"));
                }
                cursor_guard.expected = Some(pts[0]);
                std::thread::sleep(Duration::from_millis(8));
                check_interruption(None)?;
                cursor_guard.check_cursor(3)?;
                check_pointer_target(target_hwnd, Some(pts[0]))?;
                let down = [
                    make_abs(pts[0].0, pts[0].1, MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE_ID),
                    INPUT {
                        r#type: INPUT_MOUSE,
                        Anonymous: INPUT_0 {
                            mi: MOUSEINPUT {
                                dx: 0,
                                dy: 0,
                                mouseData: 0,
                                dwFlags: MOUSEEVENTF_LEFTDOWN,
                                time: 0,
                                dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                            },
                        },
                    },
                ];
                let sent_down = SendInput(
                    down.len() as u32,
                    down.as_ptr(),
                    std::mem::size_of::<INPUT>() as i32,
                );
                if sent_down < down.len() as u32 {
                    return Err(format_win32_input_error("draw_strokes LEFTDOWN SendInput"));
                }
                let mut up_guard = MouseButtonReleaseGuard {
                    up_flag: MOUSEEVENTF_LEFTUP,
                    released: false,
                };
                if pace_ms == 0 {
                    // Chunked NOCOALESCE packets keep strokes crisp/watertight while staying Esc-cancellable.
                    for chunk in pts[1..].chunks(32) {
                        check_interruption(Some(PointerButton::Left))?;
                        cursor_guard.check_cursor(4)?;
                        for &point in chunk {
                            check_pointer_target(target_hwnd, Some(point))?;
                        }
                        let batch: Vec<INPUT> = chunk
                            .iter()
                            .map(|&(px, py)| {
                                make_abs(px, py, MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE_ID)
                            })
                            .collect();
                        let sent = SendInput(
                            batch.len() as u32,
                            batch.as_ptr(),
                            std::mem::size_of::<INPUT>() as i32,
                        );
                        if sent != batch.len() as u32 {
                            return Err(format_win32_input_error("draw_strokes NOCOALESCE SendInput"));
                        }
                        if let Some(&end) = chunk.last() {
                            cursor_guard.check_after_absolute_move(end)?;
                        }
                    }
                    std::thread::sleep(Duration::from_millis(6));
                } else {
                    let wait = Duration::from_millis(pace_ms.clamp(1, 20));
                    for &(px, py) in &pts[1..] {
                        check_interruption(Some(PointerButton::Left))?;
                        cursor_guard.check_cursor(4)?;
                        check_pointer_target(target_hwnd, Some((px, py)))?;
                        let mv = make_abs(px, py, MOUSEEVENTF_MOVE | MOUSEEVENTF_MOVE_NOCOALESCE_ID);
                        if SendInput(1, &mv, std::mem::size_of::<INPUT>() as i32) == 0 {
                            return Err(format_win32_input_error("draw_strokes NOCOALESCE SendInput"));
                        }
                        cursor_guard.check_after_absolute_move((px, py))?;
                        std::thread::sleep(wait);
                    }
                }
                check_interruption(Some(PointerButton::Left))?;
                cursor_guard.check_cursor(4)?;
                up_guard.release_now()?;
                total_pts += pts.len();
                std::thread::sleep(Duration::from_millis(8));
            }
            if total_pts == 0 {
                return Err(anyhow!("No drawable strokes contained >= 2 points"));
            }
            Ok(total_pts)
        }
    }

    pub(super) fn send_drag_extended_impl(
        x1: i32,
        y1: i32,
        x2: i32,
        y2: i32,
        button: &str,
        modifiers: &[String],
        use_relative: bool,
        target_hwnd: isize,
        cancelled: impl Fn() -> bool,
    ) -> Result<()> {
        use crate::skydive_native::{is_user_mouse_button_down_except, PointerButton};
        let btn_low = button.trim().to_ascii_lowercase();
        let (pressed_button, down_flag, up_flag) = match btn_low.as_str() {
            "middle" | "mid" | "wheel" => (PointerButton::Middle, MOUSEEVENTF_MIDDLEDOWN_ID, MOUSEEVENTF_MIDDLEUP_ID),
            "right" => (PointerButton::Right, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            "left" => (PointerButton::Left, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
            _ => return Err(anyhow!("Unsupported drag mouse button")),
        };
        let do_relative = use_relative || pressed_button == PointerButton::Middle;

        let mut mod_vks: Vec<u16> = Vec::new();
        for m in modifiers {
            let vk = match m.trim().to_ascii_lowercase().as_str() {
                "shift" => VK_SHIFT,
                "ctrl" | "control" => VK_CONTROL,
                "alt" | "menu" => VK_MENU_ID,
                other => return Err(anyhow!("Unsupported drag modifier '{other}'")),
            };
            if !mod_vks.contains(&vk) {
                mod_vks.push(vk);
            }
        }

        unsafe {
            ensure_per_monitor_dpi_aware();
            let esc_start = crate::skydive_native::escape_press_count();
            let check_interruption = |injected, point| -> Result<()> {
                if cancelled() || crate::skydive_native::escape_press_count() != esc_start
                    || is_user_mouse_button_down_except(injected)
                {
                    return Err(anyhow!("Cancelled: drag interrupted"));
                }
                check_pointer_target(target_hwnd, point)
            };
            check_interruption(None, Some((x1, y1)))?;
            if !do_relative {
                check_pointer_target(target_hwnd, Some((x2, y2)))?;
            }
            // Drop order (LIFO): button UP -> modifier UP -> cursor restore.
            let mut cursor_guard = SafeCursorRestoreGuard::new();

            if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(x1, y1) == 0 {
                return Err(format_win32_input_error("Drag SetCursorPos"));
            }
            cursor_guard.expected = Some((x1, y1));
            std::thread::sleep(Duration::from_millis(16));
            check_interruption(None, Some((x1, y1)))?;
            cursor_guard.check_cursor(3)?;

            let mut mod_guard = ModifierReleaseGuard {
                vks: Vec::new(),
                released: false,
            };
            for &vk in &mod_vks {
                if GetAsyncKeyState(vk as i32) < 0 {
                    return Err(anyhow!("Cancelled: a drag modifier is already held"));
                }
                let down = INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: vk,
                            wScan: MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16,
                            dwFlags: 0,
                            time: 0,
                            dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                        },
                    },
                };
                if SendInput(1, &down, std::mem::size_of::<INPUT>() as i32) == 0 {
                    return Err(format_win32_input_error("Drag modifier down SendInput"));
                }
                mod_guard.vks.push(vk);
            }
            if !mod_vks.is_empty() {
                std::thread::sleep(Duration::from_millis(16));
            }

            check_interruption(None, Some((x1, y1)))?;
            cursor_guard.check_cursor(3)?;
            let btn_down = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: 0,
                        dy: 0,
                        mouseData: 0,
                        dwFlags: down_flag,
                        time: 0,
                        dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                    },
                },
            };
            if SendInput(1, &btn_down, std::mem::size_of::<INPUT>() as i32) == 0 {
                return Err(format_win32_input_error("Extended drag button-down SendInput"));
            }
            let mut up_guard = MouseButtonReleaseGuard {
                up_flag,
                released: false,
            };
            std::thread::sleep(Duration::from_millis(18));
            cursor_guard.check_cursor(4)?;

            if do_relative {
                let total_dx = x2 - x1;
                let total_dy = y2 - y1;
                let steps = 16i32;
                let mut prev_cx = 0i32;
                let mut prev_cy = 0i32;
                let mut previous_step_tolerance = 4;
                for i in 1..=steps {
                    check_interruption(Some(pressed_button), None)?;
                    cursor_guard.check_cursor(previous_step_tolerance)?;
                    cursor_guard.expected = crate::skydive_native::physical_cursor();
                    let next_cx = ((total_dx as i64 * i as i64) / steps as i64) as i32;
                    let next_cy = ((total_dy as i64 * i as i64) / steps as i64) as i32;
                    let step_dx = next_cx - prev_cx;
                    let step_dy = next_cy - prev_cy;
                    prev_cx = next_cx;
                    prev_cy = next_cy;
                    if step_dx != 0 || step_dy != 0 {
                        let mv = INPUT {
                            r#type: INPUT_MOUSE,
                            Anonymous: INPUT_0 {
                                mi: MOUSEINPUT {
                                    dx: step_dx,
                                    dy: step_dy,
                                    mouseData: 0,
                                    dwFlags: MOUSEEVENTF_MOVE,
                                    time: 0,
                                    dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                                },
                            },
                        };
                        if SendInput(1, &mv, std::mem::size_of::<INPUT>() as i32) == 0 {
                            return Err(format_win32_input_error("Relative drag move SendInput"));
                        }
                        // Relative mouse input can be accelerated by Windows or captured by an app.
                        previous_step_tolerance = step_dx.unsigned_abs().max(step_dy.unsigned_abs())
                            .saturating_mul(4).saturating_add(4);
                    } else {
                        previous_step_tolerance = 4;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                cursor_guard.check_cursor(previous_step_tolerance)?;
                cursor_guard.expected = crate::skydive_native::physical_cursor();
            } else {
                let path = compute_cubic_bezier_cursor_path((x1, y1), (x2, y2), 14);
                for (ix, iy) in path {
                    check_interruption(Some(pressed_button), Some((ix, iy)))?;
                    cursor_guard.check_cursor(4)?;
                    if windows_sys::Win32::UI::WindowsAndMessaging::SetCursorPos(ix, iy) == 0 {
                        return Err(format_win32_input_error("Extended drag SetCursorPos"));
                    }
                    cursor_guard.expected = Some((ix, iy));
                    std::thread::sleep(Duration::from_millis(8));
                }
            }

            std::thread::sleep(Duration::from_millis(12));
            check_interruption(Some(pressed_button), None)?;
            cursor_guard.check_cursor(4)?;
            up_guard.release_now()?;
            std::thread::sleep(Duration::from_millis(10));
            mod_guard.release_now();
            std::thread::sleep(Duration::from_millis(8));
            Ok(())
        }
    }

    pub(super) fn write_rgba_to_clipboard_dib_impl(
        rgba: &[u8],
        width: u32,
        height: u32,
    ) -> Result<()> {
        let dib = build_cf_dib_bytes(rgba, width, height)?;
        unsafe {
            if !open_clipboard_with_retry() {
                return Err(anyhow!("Could not open Windows clipboard for CF_DIB write"));
            }
            if EmptyClipboard() == 0 {
                let _ = CloseClipboard();
                return Err(anyhow!("EmptyClipboard failed for CF_DIB write"));
            }
            let hmem = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT_ID, dib.len());
            if hmem.is_null() {
                let _ = CloseClipboard();
                return Err(anyhow!("GlobalAlloc failed for CF_DIB"));
            }
            let ptr = GlobalLock(hmem) as *mut u8;
            if ptr.is_null() {
                let _ = GlobalFree(hmem);
                let _ = CloseClipboard();
                return Err(anyhow!("GlobalLock failed for CF_DIB"));
            }
            ptr::copy_nonoverlapping(dib.as_ptr(), ptr, dib.len());
            let _ = GlobalUnlock(hmem);
            if SetClipboardData(CF_DIB_ID, hmem).is_null() {
                let _ = GlobalFree(hmem);
                let _ = CloseClipboard();
                return Err(anyhow!("SetClipboardData(CF_DIB) failed"));
            }
            let _ = CloseClipboard();
            Ok(())
        }
    }

    pub(super) fn capture_window_or_rect_to_clipboard_impl(
        hwnd: isize,
        crop_px: Option<[i32; 4]>,
        max_width: u32,
    ) -> Result<(u32, u32)> {
        let (rgba, w, h, _, _) = capture_fast_raw_rgba_impl(
            (hwnd != 0).then_some(hwnd),
            None,
        )?;
        let img = image::RgbaImage::from_raw(w, h, rgba)
            .ok_or_else(|| anyhow!("Failed to construct RgbaImage from window capture ({w}x{h})"))?;
        let cropped = if let Some([cl, ct, cr, cb]) = crop_px {
            let x0 = cl.clamp(0, w.saturating_sub(1) as i32) as u32;
            let y0 = ct.clamp(0, h.saturating_sub(1) as i32) as u32;
            let x1 = cr.clamp(x0 as i32 + 1, w as i32) as u32;
            let y1 = cb.clamp(y0 as i32 + 1, h as i32) as u32;
            image::imageops::crop_imm(&img, x0, y0, x1 - x0, y1 - y0).to_image()
        } else {
            img
        };
        let final_img = if max_width >= 160 && cropped.width() > max_width {
            let ratio = max_width as f64 / cropped.width() as f64;
            let new_h = ((cropped.height() as f64 * ratio).round() as u32).max(1);
            image::imageops::resize(
                &cropped,
                max_width,
                new_h,
                image::imageops::FilterType::Triangle,
            )
        } else {
            cropped
        };
        let (ow, oh) = final_img.dimensions();
        write_rgba_to_clipboard_dib_impl(final_img.as_raw(), ow, oh)?;
        Ok((ow, oh))
    }

    pub(super) fn has_clipboard_image_impl() -> bool {
        unsafe {
            IsClipboardFormatAvailable(CF_DIB_ID) != 0
                || IsClipboardFormatAvailable(CF_DIBV5_ID) != 0
                || IsClipboardFormatAvailable(CF_BITMAP_ID) != 0
        }
    }

    pub(super) fn send_hotkey_combo(keys: &[String]) -> Result<()> {
        let vks = hotkey_virtual_keys(keys)?;
        // Single key: press -> brief hold -> release. Multi-key combo (e.g. Shift+A in Blender GHOST):
        // press modifiers first, wait so GetKeyState/WM_KEYDOWN latches them, then tap target key,
        // and release modifiers via RAII guard so a failure can never leave Shift/Ctrl/Alt stuck.
        if vks.len() == 1 {
            let vk = vks[0];
            let down = make_vk_input(vk, false);
            let up = make_vk_input(vk, true);
            unsafe {
                if SendInput(1, &down, std::mem::size_of::<INPUT>() as i32) == 0 {
                    return Err(format_win32_input_error("Hotkey down SendInput"));
                }
                std::thread::sleep(Duration::from_millis(14));
                if SendInput(1, &up, std::mem::size_of::<INPUT>() as i32) == 0 {
                    return Err(format_win32_input_error("Hotkey up SendInput"));
                }
            }
            return Ok(());
        }
        let (&target_vk, mod_vks) = vks.split_last().unwrap();
        let mod_vks: Vec<u16> = mod_vks
            .iter()
            .map(|&mvk| match mvk {
                0x10 => 0xA0, // VK_SHIFT -> VK_LSHIFT
                0x11 => 0xA2, // VK_CONTROL -> VK_LCONTROL
                0x12 => 0xA4, // VK_MENU -> VK_LMENU
                other => other,
            })
            .collect();
        let mut mod_guard = ModifierReleaseGuard {
            vks: Vec::with_capacity(mod_vks.len()),
            released: false,
        };
        unsafe {
            for &mvk in &mod_vks {
                let down = make_vk_input(mvk, false);
                if SendInput(1, &down, std::mem::size_of::<INPUT>() as i32) == 0 {
                    return Err(format_win32_input_error("Hotkey modifier down SendInput"));
                }
                mod_guard.vks.push(mvk);
            }
            std::thread::sleep(Duration::from_millis(20));
            let t_down = make_vk_input(target_vk, false);
            if SendInput(1, &t_down, std::mem::size_of::<INPUT>() as i32) == 0 {
                return Err(format_win32_input_error("Hotkey target down SendInput"));
            }
            std::thread::sleep(Duration::from_millis(16));
            let t_up = make_vk_input(target_vk, true);
            let _ = SendInput(1, &t_up, std::mem::size_of::<INPUT>() as i32);
            std::thread::sleep(Duration::from_millis(12));
        }
        mod_guard.release_now();
        Ok(())
    }

    fn find_best_editor_child(parent: HWND) -> (HWND, String, RECT) {
        let mut children: Vec<(HWND, String, RECT)> = Vec::new();
        unsafe {
            EnumChildWindows(parent, Some(enum_child_cb), &mut children as *mut _ as LPARAM);
        }
        let priority = [
            "RichEditD2DPT",
            "RICHEDIT50W",
            "RichEdit20W",
            "Edit",
            "Scintilla",
            "NotepadTextBox",
            "DirectUIHWND",
        ];
        for cls in priority {
            if let Some(found) = children.iter().find(|(_, c, r)| {
                c.eq_ignore_ascii_case(cls) && (r.right - r.left) > 10 && (r.bottom - r.top) > 10
            }) {
                return found.clone();
            }
        }
        for cls in priority {
            if let Some(found) = children.iter().find(|(_, c, _)| c.eq_ignore_ascii_case(cls)) {
                return found.clone();
            }
        }
        let mut rect: RECT = unsafe { std::mem::zeroed() };
        unsafe { GetWindowRect(parent, &mut rect) };
        (parent, unsafe { window_class_name(parent) }, rect)
    }

    fn is_modern_gpu_or_browser_window(w: &WinInfo) -> bool {
        let cls = w.class_name.to_ascii_lowercase();
        let proc_l = w.process_name.to_ascii_lowercase();
        cls.contains("chrome_widgetwin")
            || cls.contains("applicationframewindow")
            || cls.contains("windowsclient")
            || cls.contains("roblox")
            || proc_l.contains("roblox")
            || proc_l.contains("msedge")
            || proc_l.contains("chrome")
            || proc_l.contains("code")
            || proc_l.contains("discord")
            || proc_l.contains("telegram")
    }

    fn read_win32_wm_gettext(hwnd: HWND) -> Option<String> {
        unsafe {
            let mut len_res: usize = 0;
            let ok_len = SendMessageTimeoutW(
                hwnd,
                WM_GETTEXTLENGTH,
                0,
                0,
                SMTO_ABORTIFHUNG,
                400,
                &mut len_res,
            );
            if ok_len == 0 {
                return None;
            }
            if len_res == 0 {
                return Some(String::new());
            }
            let cap = (len_res + 2).min(262_144);
            let mut buf = vec![0u16; cap];
            let mut copied: usize = 0;
            let ok_txt = SendMessageTimeoutW(
                hwnd,
                WM_GETTEXT,
                cap as WPARAM,
                buf.as_mut_ptr() as LPARAM,
                SMTO_ABORTIFHUNG,
                600,
                &mut copied,
            );
            if ok_txt == 0 {
                return None;
            }
            let actual = copied.min(buf.len());
            Some(String::from_utf16_lossy(&buf[..actual]))
        }
    }

    pub fn write_win32_bg_text(hwnd: HWND, class_name: &str, text: &str, replace: bool) -> bool {
        if class_name.eq_ignore_ascii_case("RichEditD2DPT") {
            return false;
        }
        let wide = to_wide(text);
        let mut res: usize = 0;
        unsafe {
            let msg = if replace { WM_SETTEXT } else { EM_REPLACESEL_MSG };
            let wparam = if replace { 0 } else { 1 };
            let ok = SendMessageTimeoutW(
                hwnd,
                msg,
                wparam,
                wide.as_ptr() as LPARAM,
                SMTO_ABORTIFHUNG,
                600,
                &mut res,
            );
            win32_text_send_succeeded(replace, ok as isize, res)
        }
    }

    fn uia_element_matches_window_pid(el: &IUIAutomationElement, target_hwnd: HWND) -> bool {
        let mut target_pid = 0u32;
        unsafe { GetWindowThreadProcessId(target_hwnd, &mut target_pid) };
        if target_pid == 0 {
            return false;
        }
        unsafe { el.CurrentProcessId().ok() == Some(target_pid as i32) }
    }

    fn try_read_uia_element(elem: &IUIAutomationElement) -> Option<String> {
        if let Ok(tp) = unsafe { elem.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) } {
            if let Ok(range) = unsafe { tp.DocumentRange() } {
                if let Ok(bstr) = unsafe { range.GetText(-1) } {
                    return Some(bstr.to_string());
                }
            }
        }
        if let Ok(vp) = unsafe { elem.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
            if let Ok(bstr) = unsafe { vp.CurrentValue() } {
                return Some(bstr.to_string());
            }
        }
        None
    }

    fn walk_uia_control_elements(
        automation: &IUIAutomation,
        root: &IUIAutomationElement,
        max_nodes: usize,
        max_depth: usize,
    ) -> Vec<IUIAutomationElement> {
        let mut out = Vec::new();
        let Ok(walker) = (unsafe { automation.ControlViewWalker() }) else {
            return out;
        };
        let mut queue = std::collections::VecDeque::new();
        if let Ok(first) = unsafe { walker.GetFirstChildElement(root) } {
            queue.push_back((first, 1usize));
        }
        let mut visited = 0usize;
        while let Some((el, depth)) = queue.pop_front() {
            if visited >= max_nodes {
                break;
            }
            visited += 1;
            if let Ok(sib) = unsafe { walker.GetNextSiblingElement(&el) } {
                queue.push_back((sib, depth));
            }
            if depth < max_depth {
                if let Ok(child) = unsafe { walker.GetFirstChildElement(&el) } {
                    queue.push_back((child, depth + 1));
                }
            }
            out.push(el);
        }
        out
    }

    fn read_uia_text(automation: &IUIAutomation, target_hwnd: HWND, editor_hwnd: HWND) -> Option<String> {
        let try_elem = |h: HWND| -> Option<String> {
            let elem = unsafe { automation.ElementFromHandle(WinRsHwnd(h as _)).ok()? };
            try_read_uia_element(&elem)
        };

        if editor_hwnd != target_hwnd {
            if let Some(s) = try_elem(editor_hwnd) {
                return Some(s);
            }
        }
        if let Ok(focused) = unsafe { automation.GetFocusedElement() } {
            if uia_element_matches_window_pid(&focused, target_hwnd) {
                if let Some(s) = try_read_uia_element(&focused) {
                    return Some(s);
                }
            }
        }
        if let Some(s) = try_elem(target_hwnd) {
            return Some(s);
        }
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            for el in walk_uia_control_elements(automation, &root, 96, 6) {
                let ct = unsafe { el.CurrentControlType().ok() };
                if ct == Some(UIA_DocumentControlTypeId) || ct == Some(UIA_EditControlTypeId) {
                    if let Some(s) = try_read_uia_element(&el) {
                        return Some(s);
                    }
                }
            }
        }
        None
    }

    fn read_control_text(automation: Option<&IUIAutomation>, target_hwnd: HWND, editor_hwnd: HWND) -> String {
        if let Some(auto) = automation {
            if let Some(t) = read_uia_text(auto, target_hwnd, editor_hwnd) {
                if !t.is_empty() {
                    return t;
                }
            }
        }
        if let Some(t) = read_win32_wm_gettext(editor_hwnd) {
            if !t.is_empty() {
                return t;
            }
        }
        if editor_hwnd != target_hwnd {
            if let Some(t) = read_win32_wm_gettext(target_hwnd) {
                return t;
            }
        }
        String::new()
    }

    fn try_uia_set_value(automation: &IUIAutomation, target_hwnd: HWND, editor_hwnd: HWND, text: &str) -> bool {
        let try_set = |el: &IUIAutomationElement| -> bool {
            if let Ok(vp) = unsafe { el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
                let ro = unsafe { vp.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(true) };
                if !ro {
                    let b = BSTR::from(text);
                    if unsafe { vp.SetValue(&b) }.is_ok() {
                        return true;
                    }
                }
            }
            false
        };
        if editor_hwnd != target_hwnd {
            if let Ok(el) = unsafe { automation.ElementFromHandle(WinRsHwnd(editor_hwnd as _)) } {
                if try_set(&el) {
                    return true;
                }
            }
        }
        if let Ok(focused) = unsafe { automation.GetFocusedElement() } {
            if uia_element_matches_window_pid(&focused, target_hwnd) && try_set(&focused) {
                return true;
            }
        }
        if let Ok(el) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            if try_set(&el) {
                return true;
            }
        }
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            for el in walk_uia_control_elements(automation, &root, 96, 6) {
                let ct = unsafe { el.CurrentControlType().ok() };
                if (ct == Some(UIA_EditControlTypeId) || ct == Some(UIA_DocumentControlTypeId))
                    && try_set(&el)
                {
                    return true;
                }
            }
        }
        false
    }

    fn collect_uia_summary(automation: &IUIAutomation, target_hwnd: HWND) -> String {
        let Ok(root) = (unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) }) else {
            return String::new();
        };
        let mut lines = Vec::new();
        let mut ref_entries: HashMap<String, UiaRefEntry> = HashMap::new();
        for el in walk_uia_control_elements(automation, &root, 120, 6) {
            let name = unsafe { el.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
            let aid = unsafe { el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default() };
            let cls = unsafe { el.CurrentClassName().map(|b| b.to_string()).unwrap_or_default() };
            let ctrl = unsafe {
                el.CurrentLocalizedControlType()
                    .map(|b| b.to_string())
                    .unwrap_or_default()
            };
            let rect = unsafe { el.CurrentBoundingRectangle().ok() };
            if name.trim().is_empty() && aid.trim().is_empty() && cls.trim().is_empty() {
                continue;
            }
            let r_txt = rect
                .map(|r| format!("[{},{},{}x{}]", r.left, r.top, r.right - r.left, r.bottom - r.top))
                .unwrap_or_default();
            let ref_id = format!("@u{}", lines.len() + 1);
            if let Some(r) = rect {
                let w = r.right - r.left;
                let h = r.bottom - r.top;
                if w > 0 && h > 0 {
                    ref_entries.insert(
                        ref_id.clone(),
                        UiaRefEntry {
                            name: name.clone(),
                            aid: aid.clone(),
                            cx: (r.left + r.right) / 2,
                            cy: (r.top + r.bottom) / 2,
                            brect: UiaBoundingRect {
                                left: r.left,
                                top: r.top,
                                right: r.right,
                                bottom: r.bottom,
                            },
                        },
                    );
                }
            }
            lines.push(format!(
                "- {ref_id} [{ctrl}] class=\"{cls}\" name=\"{name}\" id=\"{aid}\" {r_txt}"
            ));
            if lines.len() >= 50 {
                break;
            }
        }
        if let Ok(mut map) = uia_ref_map().lock() {
            if map.len() > 24 {
                map.clear();
            }
            map.insert(target_hwnd as isize, ref_entries);
        }
        lines.join("\n")
    }

    fn try_uia_find_by_selector(
        automation: &IUIAutomation,
        target_hwnd: HWND,
        selector: &str,
    ) -> Option<(IUIAutomationElement, i32, i32, String, UiaBoundingRect)> {
        let trimmed = selector.trim();
        let needle = trimmed.to_ascii_lowercase();
        if needle.is_empty() {
            return None;
        }
        if needle.starts_with("@u") {
            let ref_entry = uia_ref_map()
                .lock()
                .ok()
                .and_then(|m| m.get(&(target_hwnd as isize)).and_then(|t| t.get(&needle).cloned()));
            if let Some(entry) = ref_entry {
                if let Ok(pt_el) = unsafe {
                    automation.ElementFromPoint(WinRsPoint {
                        x: entry.cx,
                        y: entry.cy,
                    })
                } {
                    if uia_element_matches_window_pid(&pt_el, target_hwnd) {
                        let matched = if !entry.name.is_empty() {
                            entry.name
                        } else if !entry.aid.is_empty() {
                            entry.aid
                        } else {
                            needle
                        };
                        return Some((pt_el, entry.cx, entry.cy, matched, entry.brect));
                    }
                }
            }
        }
        let root = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)).ok()? };
        let candidates = walk_uia_control_elements(automation, &root, 160, 6);
        let mut fallback_match: Option<(IUIAutomationElement, i32, i32, String, UiaBoundingRect)> = None;
        for el in candidates {
            let name = unsafe { el.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
            let aid = unsafe { el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default() };
            let name_l = name.trim().to_ascii_lowercase();
            let aid_l = aid.trim().to_ascii_lowercase();
            let exact = name_l == needle || (!aid_l.is_empty() && aid_l == needle);
            let partial = name_l.contains(&needle) || aid_l.contains(&needle);
            if exact || (partial && fallback_match.is_none()) {
                let rect = unsafe { el.CurrentBoundingRectangle().ok() };
                let (cx, cy, brect) = rect
                    .map(|r| {
                        (
                            (r.left + r.right) / 2,
                            (r.top + r.bottom) / 2,
                            UiaBoundingRect {
                                left: r.left,
                                top: r.top,
                                right: r.right,
                                bottom: r.bottom,
                            },
                        )
                    })
                    .unwrap_or((
                        0,
                        0,
                        UiaBoundingRect {
                            left: 0,
                            top: 0,
                            right: 0,
                            bottom: 0,
                        },
                    ));
                let matched = if name.is_empty() { aid } else { name };
                if exact {
                    return Some((el, cx, cy, matched, brect));
                }
                fallback_match = Some((el, cx, cy, matched, brect));
            }
        }
        fallback_match
    }

    fn resolve_uia_selector_with_cache(
        automation: &IUIAutomation,
        tw: &WinInfo,
        selector: &str,
        uia_cache: Option<&Arc<Mutex<UiaCoordCache>>>,
    ) -> Option<(IUIAutomationElement, i32, i32, String, bool)> {
        let hwnd_key = tw.hwnd as isize;
        let rect_sig = (tw.rect.left, tw.rect.top, tw.rect.right, tw.rect.bottom);
        let needle = UiaCoordCache::normalize_selector(selector);

        let mut had_cached = false;
        if let Some(cache_arc) = uia_cache {
            let cached_opt = cache_arc
                .lock()
                .ok()
                .and_then(|mut c| c.lookup(hwnd_key, &tw.title, rect_sig, &needle));
            if let Some(cached) = cached_opt {
                had_cached = true;
                if let Ok(pt_el) = unsafe {
                    automation.ElementFromPoint(WinRsPoint {
                        x: cached.cx,
                        y: cached.cy,
                    })
                } {
                    if uia_element_matches_window_pid(&pt_el, tw.hwnd) {
                        let pt_name = unsafe {
                            pt_el
                                .CurrentName()
                                .map(|b| b.to_string())
                                .unwrap_or_default()
                        };
                        let pt_aid = unsafe {
                            pt_el
                                .CurrentAutomationId()
                                .map(|b| b.to_string())
                                .unwrap_or_default()
                        };
                        let name_matches = pt_name.to_ascii_lowercase().contains(&needle)
                            || pt_aid.to_ascii_lowercase().contains(&needle);
                        let no_named_mismatch =
                            pt_name.trim().is_empty() && pt_aid.trim().is_empty();
                        if name_matches || no_named_mismatch {
                            return Some((pt_el, cached.cx, cached.cy, cached.matched_name, true));
                        }
                    }
                }
            }
        }

        if had_cached {
            if let Some(cache_arc) = uia_cache {
                if let Ok(mut c) = cache_arc.lock() {
                    c.invalidate_hwnd(hwnd_key);
                }
            }
        }

        let (el, cx, cy, matched, brect) =
            match try_uia_find_by_selector(automation, tw.hwnd, selector) {
                Some(found) => found,
                None => {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                    try_uia_find_by_selector(automation, tw.hwnd, selector)?
                }
            };
        if let Some(cache_arc) = uia_cache {
            if let Ok(mut c) = cache_arc.lock() {
                c.insert(
                    UiaCacheKey {
                        hwnd: hwnd_key,
                        window_title: tw.title.clone(),
                        window_rect_sig: rect_sig,
                        selector: needle,
                    },
                    UiaCachedEntry {
                        cx,
                        cy,
                        bounding_rect: brect,
                        matched_name: matched.clone(),
                        cached_at: std::time::Instant::now(),
                    },
                );
            }
        }
        Some((el, cx, cy, matched, false))
    }

    fn invoke_uia_element(el: &IUIAutomationElement) -> bool {
        if let Ok(inv) = unsafe { el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) } {
            if unsafe { inv.Invoke() }.is_ok() {
                return true;
            }
        }
        false
    }

    fn focus_uia_editor_descendant(automation: &IUIAutomation, target_hwnd: HWND, editor_hwnd: HWND) {
        if editor_hwnd != target_hwnd {
            if let Ok(el) = unsafe { automation.ElementFromHandle(WinRsHwnd(editor_hwnd as _)) } {
                let _ = unsafe { el.SetFocus() };
                return;
            }
        }
        if let Ok(focused) = unsafe { automation.GetFocusedElement() } {
            if uia_element_matches_window_pid(&focused, target_hwnd) {
                let ct = unsafe { focused.CurrentControlType().ok() };
                if ct == Some(UIA_DocumentControlTypeId) || ct == Some(UIA_EditControlTypeId) {
                    return;
                }
            }
        }
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            for el in walk_uia_control_elements(automation, &root, 96, 6) {
                let ct = unsafe { el.CurrentControlType().ok() };
                if ct == Some(UIA_DocumentControlTypeId) || ct == Some(UIA_EditControlTypeId) {
                    let _ = unsafe { el.SetFocus() };
                    break;
                }
            }
        }
    }

    fn is_extended_vk(vk: u16) -> bool {
        matches!(
            vk,
            0x21..=0x28 | 0x2D | 0x2E | 0x5B | 0x5C | 0x5D | 0x6F | 0x90 | 0xA3 | 0xA5
        )
    }

    pub(super) fn send_unicode_text_via_sendinput(text: &str, select_all_first: bool) -> Result<()> {
        let flush_batch = |batch: &mut Vec<INPUT>| -> Result<()> {
            if batch.is_empty() {
                return Ok(());
            }
            let sent = unsafe {
                SendInput(
                    batch.len() as u32,
                    batch.as_ptr(),
                    std::mem::size_of::<INPUT>() as i32,
                )
            };
            if sent == 0 {
                return Err(format_win32_input_error("Unicode text SendInput"));
            }
            batch.clear();
            Ok(())
        };

        let mut batch: Vec<INPUT> = Vec::with_capacity(44);
        if select_all_first {
            batch.push(make_vk_input(VK_CONTROL, false));
            batch.push(make_vk_input(0x41, false));
            batch.push(make_vk_input(0x41, true));
            batch.push(make_vk_input(VK_CONTROL, true));
            flush_batch(&mut batch)?;
            std::thread::sleep(Duration::from_millis(8));
            batch.push(make_vk_input(VK_BACK, false));
            batch.push(make_vk_input(VK_BACK, true));
            flush_batch(&mut batch)?;
            std::thread::sleep(Duration::from_millis(8));
        }

        let norm = text.replace("\r\n", "\n");
        let mut utf16_buf = [0u16; 2];
        for (idx, ch) in norm.chars().enumerate() {
            if idx > 0 {
                // Windows 11 RichEditD2DPT / TextInputHost can overwrite queued VK_PACKET
                // characters with the final character when multiple Unicode events arrive
                // inside one batch or without a short drain gap (e.g. "Salom 2222222222222").
                std::thread::sleep(Duration::from_millis(10));
            }
            if ch == '\n' {
                batch.push(make_vk_input(VK_RETURN, false));
                batch.push(make_vk_input(VK_RETURN, true));
            } else if ch == '\t' {
                batch.push(make_vk_input(VK_TAB, false));
                batch.push(make_vk_input(VK_TAB, true));
            } else {
                for &mut unit in ch.encode_utf16(&mut utf16_buf) {
                    batch.push(make_unicode_input(unit, false));
                    batch.push(make_unicode_input(unit, true));
                }
            }
            flush_batch(&mut batch)?;
        }
        Ok(())
    }

    pub(super) fn send_unicode_text_paced_impl(text: &str) -> Result<()> {
        if text.is_empty() {
            return Ok(());
        }
        let flush_inputs = |inputs: &mut Vec<INPUT>| -> Result<()> {
            if inputs.is_empty() {
                return Ok(());
            }
            let sent = unsafe {
                SendInput(
                    inputs.len() as u32,
                    inputs.as_ptr(),
                    std::mem::size_of::<INPUT>() as i32,
                )
            };
            if sent == 0 {
                return Err(format_win32_input_error("Paced Unicode SendInput"));
            }
            inputs.clear();
            Ok(())
        };

        let norm = text.replace("\r\n", "\n").replace('\r', "\n");
        let mut chunk: Vec<INPUT> = Vec::with_capacity(4);
        let mut utf16_buf = [0u16; 2];

        for (idx, ch) in norm.chars().enumerate() {
            if idx > 0 {
                // One Unicode scalar per SendInput + 10ms gap prevents Windows 11 RichEdit /
                // TextInputHost VK_PACKET races where buffered chars collapse to the last char.
                std::thread::sleep(Duration::from_millis(10));
            }
            if ch == '\n' || ch == '\t' {
                let vk = if ch == '\n' { VK_RETURN } else { VK_TAB };
                let mut key_pair = vec![make_vk_input(vk, false), make_vk_input(vk, true)];
                flush_inputs(&mut key_pair)?;
                continue;
            }
            for &mut unit in ch.encode_utf16(&mut utf16_buf) {
                chunk.push(make_unicode_input(unit, false));
                chunk.push(make_unicode_input(unit, true));
            }
            flush_inputs(&mut chunk)?;
        }
        Ok(())
    }

    pub(super) fn paste_text_preserving_clipboard_impl(text: &str) -> Result<()> {
        struct ClipboardRestoreGuard {
            previous: Option<String>,
        }
        impl Drop for ClipboardRestoreGuard {
            fn drop(&mut self) {
                if let Some(ref prev) = self.previous {
                    let _ = write_clipboard_unicode_impl(prev);
                }
            }
        }

        let has_unicode = unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT_ID) != 0 };
        let previous = if has_unicode {
            read_clipboard_unicode_impl().ok()
        } else {
            None
        };
        write_clipboard_unicode_impl(text)?;
        let _restore_guard = ClipboardRestoreGuard { previous };
        send_hotkey_combo(&["ctrl".into(), "v".into()])?;
        std::thread::sleep(Duration::from_millis(180));
        Ok(())
    }

    pub(super) fn restore_and_activate_window_impl(raw_hwnd: isize) -> bool {
        const WS_EX_TOPMOST_FLAG: u32 = 0x0000_0008;
        if raw_hwnd == 0 {
            return false;
        }
        let hwnd = raw_hwnd as HWND;
        unsafe {
            if IsWindow(hwnd) == 0 {
                return false;
            }
            let mut wp: WINDOWPLACEMENT = std::mem::zeroed();
            wp.length = std::mem::size_of::<WINDOWPLACEMENT>() as u32;
            let got_wp = GetWindowPlacement(hwnd, &mut wp) != 0;
            let is_iconic = IsIconic(hwnd) != 0;
            let is_visible = IsWindowVisible(hwnd) != 0;
            let plan = plan_window_restore(
                is_iconic,
                is_visible,
                if got_wp { wp.flags } else { 0 },
                if got_wp { wp.showCmd } else { 0 },
            );
            if let Some(show_cmd) = plan.show_cmd {
                let _ = ShowWindow(hwnd, show_cmd);
                let mut elapsed = 0u64;
                while elapsed < 250 {
                    if IsWindow(hwnd) == 0 {
                        return false;
                    }
                    if IsIconic(hwnd) == 0 && IsWindowVisible(hwnd) != 0 {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                    elapsed += 20;
                }
            }
            if IsWindow(hwnd) == 0 {
                return false;
            }
            if GetForegroundWindow() != hwnd {
                let mut pid = 0u32;
                GetWindowThreadProcessId(hwnd, &mut pid);
                if pid != 0 {
                    let _ = AllowSetForegroundWindow(pid);
                }
                bring_window_foreground_with_attach(hwnd);
                if !wait_until_foreground(hwnd, 40) && IsWindow(hwnd) != 0 {
                    let mut wi: WINDOWINFO = std::mem::zeroed();
                    wi.cbSize = std::mem::size_of::<WINDOWINFO>() as u32;
                    let already_topmost = GetWindowInfo(hwnd, &mut wi) != 0
                        && (wi.dwExStyle & WS_EX_TOPMOST_FLAG) != 0;
                    if !already_topmost {
                        let _ = SetWindowPos(
                            hwnd,
                            HWND_TOPMOST,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                        );
                        let _ = SetWindowPos(
                            hwnd,
                            HWND_NOTOPMOST,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
                        );
                    }
                    SwitchToThisWindow(hwnd, 1);
                    let _ = BringWindowToTop(hwnd);
                    let _ = SetForegroundWindow(hwnd);
                    let _ = wait_until_foreground(hwnd, 120);
                }
            }
            let _ = GetForegroundWindow() == hwnd;
            IsWindow(hwnd) != 0 && IsIconic(hwnd) == 0 && IsWindowVisible(hwnd) != 0
        }
    }

    pub(super) fn bring_window_to_foreground_for_input_impl(raw_hwnd: isize) -> bool {
        if raw_hwnd == 0 {
            return false;
        }
        let hwnd = raw_hwnd as HWND;
        unsafe {
            if IsWindow(hwnd) == 0 {
                return false;
            }
            let _ = restore_and_activate_window_impl(raw_hwnd);
            for attempt in 0..2 {
                if GetForegroundWindow() == hwnd {
                    return true;
                }
                bring_window_foreground_with_attach(hwnd);
                if GetForegroundWindow() == hwnd {
                    return true;
                }
                if attempt == 0 {
                    std::thread::sleep(Duration::from_millis(40));
                }
            }
            GetForegroundWindow() == hwnd
        }
    }

    pub(super) fn capture_point_patch_signature_impl(
        px: i32,
        py: i32,
        radius: i32,
    ) -> Option<Vec<u8>> {
        const GRID_W: usize = 32;
        const GRID_H: usize = 24;
        let r = radius.clamp(16, 320);
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
            let left = px.saturating_sub(r).clamp(vx, vx + vw - 1);
            let top = py.saturating_sub(r).clamp(vy, vy + vh - 1);
            let right = px.saturating_add(r).clamp(left + 1, vx + vw);
            let bottom = py.saturating_add(r).clamp(top + 1, vy + vh);
            let w = (right - left).max(1) as u32;
            let h = (bottom - top).max(1) as u32;

            let hdc_screen = GetDC(ptr::null_mut());
            if hdc_screen.is_null() {
                return None;
            }
            let mem_dc = CreateCompatibleDC(hdc_screen);
            if mem_dc.is_null() {
                ReleaseDC(ptr::null_mut(), hdc_screen);
                return None;
            }
            let bmp = CreateCompatibleBitmap(hdc_screen, w as i32, h as i32);
            if bmp.is_null() {
                DeleteDC(mem_dc);
                ReleaseDC(ptr::null_mut(), hdc_screen);
                return None;
            }
            let old = SelectObject(mem_dc, bmp);
            let blt_ok = BitBlt(
                mem_dc,
                0,
                0,
                w as i32,
                h as i32,
                hdc_screen,
                left,
                top,
                SRCCOPY,
            );
            let mut sig = None;
            if blt_ok != 0 {
                let mut bmi: BITMAPINFO = std::mem::zeroed();
                bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
                bmi.bmiHeader.biWidth = w as i32;
                bmi.bmiHeader.biHeight = -(h as i32);
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = BI_RGB;
                let mut bgrx = vec![0u8; (w as usize) * (h as usize) * 4];
                let rows = GetDIBits(
                    mem_dc,
                    bmp,
                    0,
                    h,
                    bgrx.as_mut_ptr() as *mut _,
                    &mut bmi,
                    DIB_RGB_COLORS,
                );
                if rows > 0 {
                    let wu = w as usize;
                    let hu = h as usize;
                    let mut out = vec![0u8; GRID_W * GRID_H];
                    for gy in 0..GRID_H {
                        let y0 = (gy * hu) / GRID_H;
                        let y1 = (((gy + 1) * hu) / GRID_H).max(y0 + 1).min(hu);
                        for gx in 0..GRID_W {
                            let x0 = (gx * wu) / GRID_W;
                            let x1 = (((gx + 1) * wu) / GRID_W).max(x0 + 1).min(wu);
                            let mut sum = 0u32;
                            let mut cnt = 0u32;
                            for yy in y0..y1 {
                                let row_off = yy * wu * 4;
                                for xx in x0..x1 {
                                    let idx = row_off + xx * 4;
                                    let b = bgrx[idx] as u32;
                                    let g = bgrx[idx + 1] as u32;
                                    let r_c = bgrx[idx + 2] as u32;
                                    sum += (77 * r_c + 150 * g + 29 * b) >> 8;
                                    cnt += 1;
                                }
                            }
                            out[gy * GRID_W + gx] = if cnt > 0 { (sum / cnt) as u8 } else { 0 };
                        }
                    }
                    sig = Some(out);
                }
            }
            SelectObject(mem_dc, old);
            DeleteObject(bmp);
            DeleteDC(mem_dc);
            ReleaseDC(ptr::null_mut(), hdc_screen);
            sig
        }
    }

    pub(super) fn make_vk_input(vk: u16, key_up: bool) -> INPUT {
        let mut flags = if is_extended_vk(vk) {
            KEYEVENTF_EXTENDEDKEY
        } else {
            0
        };
        if key_up {
            flags |= KEYEVENTF_KEYUP;
        }
        let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16 };
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                },
            },
        }
    }

    fn make_unicode_input(scan: u16, key_up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: 0,
                    wScan: scan,
                    dwFlags: KEYEVENTF_UNICODE | if key_up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG,
                },
            },
        }
    }

    pub fn verify_written_text(actual: &str, expected: &str, replace: bool) -> bool {
        let a_norm = actual
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .trim_end_matches('\0')
            .to_string();
        let e_norm = expected
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .trim_end_matches('\0')
            .to_string();
        if replace {
            if e_norm.is_empty() {
                return a_norm.trim().is_empty();
            }
            if a_norm == e_norm {
                return true;
            }
            if !e_norm.ends_with('\n') && a_norm.trim_end_matches('\n') == e_norm {
                return true;
            }
            false
        } else {
            text_matches_readback(&a_norm, &e_norm)
        }
    }

    fn send_vk_with_focus_restore(
        automation: Option<&IUIAutomation>,
        target_hwnd: HWND,
        editor_hwnd: HWND,
        vk: u16,
        with_shift: bool,
        keep_focus: bool,
    ) -> Result<()> {
        unsafe {
            ensure_thread_message_queue();
            let prev_fg = GetForegroundWindow();
            let cur_tid = GetCurrentThreadId();
            let prev_tid = if !prev_fg.is_null() {
                GetWindowThreadProcessId(prev_fg, ptr::null_mut())
            } else {
                0
            };
            let tgt_tid = GetWindowThreadProcessId(target_hwnd, ptr::null_mut());
            let ed_tid = GetWindowThreadProcessId(editor_hwnd, ptr::null_mut());
            if prev_tid != 0 && prev_tid != cur_tid {
                AttachThreadInput(cur_tid, prev_tid, 1);
            }
            if tgt_tid != 0 && tgt_tid != cur_tid {
                AttachThreadInput(cur_tid, tgt_tid, 1);
            }
            if ed_tid != 0 && ed_tid != cur_tid && ed_tid != tgt_tid {
                AttachThreadInput(cur_tid, ed_tid, 1);
            }
            if IsIconic(target_hwnd) != 0 {
                ShowWindow(target_hwnd, SW_RESTORE);
            }
            let _ = BringWindowToTop(target_hwnd);
            let fg_ok = SetForegroundWindow(target_hwnd);
            let fg_err = if fg_ok == 0 {
                Some(std::io::Error::last_os_error())
            } else {
                None
            };
            SetFocus(editor_hwnd);
            if let Some(auto) = automation {
                focus_uia_editor_descendant(auto, target_hwnd, editor_hwnd);
            }

            let focused_ok = wait_until_foreground(target_hwnd, 180);
            let res = if focused_ok {
                let mut inputs = Vec::with_capacity(4);
                if with_shift {
                    inputs.push(make_vk_input(VK_SHIFT, false));
                }
                inputs.push(make_vk_input(vk, false));
                inputs.push(make_vk_input(vk, true));
                if with_shift {
                    inputs.push(make_vk_input(VK_SHIFT, true));
                }
                let sent = SendInput(
                    inputs.len() as u32,
                    inputs.as_ptr(),
                    std::mem::size_of::<INPUT>() as i32,
                );
                std::thread::sleep(Duration::from_millis(20));
                if sent == 0 {
                    Err(format_win32_input_error("Key SendInput"))
                } else {
                    Ok(())
                }
            } else if fg_err
                .as_ref()
                .is_some_and(|e| e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32))
            {
                Err(anyhow!(
                    "Foreground key input blocked by Windows UIPI (ERROR_ACCESS_DENIED): target window appears elevated (Administrator) while Gemini Bots Studio is running non-elevated. Run Studio as Administrator or target a non-elevated window."
                ))
            } else {
                Err(anyhow!("Target window refused foreground activation for key input"))
            };

            if !keep_focus && !prev_fg.is_null() && prev_fg != target_hwnd && IsWindow(prev_fg) != 0 {
                let _ = SetForegroundWindow(prev_fg);
            }
            if ed_tid != 0 && ed_tid != cur_tid && ed_tid != tgt_tid {
                AttachThreadInput(cur_tid, ed_tid, 0);
            }
            if tgt_tid != 0 && tgt_tid != cur_tid {
                AttachThreadInput(cur_tid, tgt_tid, 0);
            }
            if prev_tid != 0 && prev_tid != cur_tid {
                AttachThreadInput(cur_tid, prev_tid, 0);
            }
            res
        }
    }

    fn window_matches_query(w: &WinInfo, query: &str) -> bool {
        window_matches_query_fields(&w.title, &w.class_name, &w.process_name, query)
    }

    fn bring_window_foreground_with_attach(hwnd: HWND) {
        unsafe {
            ensure_thread_message_queue();
            let prev_fg = GetForegroundWindow();
            let cur_tid = GetCurrentThreadId();
            let prev_tid = if !prev_fg.is_null() {
                GetWindowThreadProcessId(prev_fg, ptr::null_mut())
            } else {
                0
            };
            let tgt_tid = GetWindowThreadProcessId(hwnd, ptr::null_mut());
            if prev_tid != 0 && prev_tid != cur_tid {
                AttachThreadInput(cur_tid, prev_tid, 1);
            }
            if tgt_tid != 0 && tgt_tid != cur_tid && tgt_tid != prev_tid {
                AttachThreadInput(cur_tid, tgt_tid, 1);
            }
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
            if tgt_tid != 0 && tgt_tid != cur_tid && tgt_tid != prev_tid {
                AttachThreadInput(cur_tid, tgt_tid, 0);
            }
            if prev_tid != 0 && prev_tid != cur_tid {
                AttachThreadInput(cur_tid, prev_tid, 0);
            }
        }
    }

    pub fn select_matching_window_idx(
        candidates: &[(isize, bool)],
        action: &str,
        saved_hwnd: Option<isize>,
    ) -> Option<usize> {
        if candidates.is_empty() {
            return None;
        }
        if action != "attach_window" {
            if let Some(saved) = saved_hwnd {
                if let Some(idx) = candidates.iter().position(|(h, _)| *h == saved) {
                    return Some(idx);
                }
            }
        }
        candidates
            .iter()
            .position(|(_, has_editor)| *has_editor)
            .or(Some(0))
    }

    pub fn compute_launch_startup_flags(isolated: bool) -> (u32, u16, u32) {
        let (dw_flags, show_cmd) = if !isolated {
            (STARTF_USESHOWWINDOW, SW_SHOWNORMAL as u16)
        } else {
            (0, 0)
        };
        (dw_flags, show_cmd, CREATE_NEW_PROCESS_GROUP)
    }

    pub fn record_new_launched_pid(
        pids: &mut Vec<u32>,
        before_pids: &std::collections::HashSet<u32>,
        is_new_window: bool,
        pid: u32,
    ) -> bool {
        if is_new_window && pid != 0 && !before_pids.contains(&pid) && !pids.contains(&pid) {
            pids.push(pid);
            true
        } else {
            false
        }
    }

    fn save_target_ref(
        hwnd_arc: &Arc<Mutex<Option<isize>>>,
        meta_arc: &Arc<Mutex<Option<(u32, String)>>>,
        win: &WinInfo,
    ) {
        if let Ok(mut h) = hwnd_arc.lock() {
            *h = Some(win.hwnd as isize);
        }
        if let Ok(mut m) = meta_arc.lock() {
            *m = Some((win.pid, win.class_name.clone()));
        }
    }

    fn clear_target_ref(
        hwnd_arc: &Arc<Mutex<Option<isize>>>,
        meta_arc: &Arc<Mutex<Option<(u32, String)>>>,
    ) {
        if let Ok(mut h) = hwnd_arc.lock() {
            *h = None;
        }
        if let Ok(mut m) = meta_arc.lock() {
            *m = None;
        }
    }

    pub fn perform_hybrid_win32_action(
        action: &str,
        args: &Value,
        prev_state: &BotComputerState,
        pids_arc: &Arc<Mutex<Vec<u32>>>,
        hwnd_arc: &Arc<Mutex<Option<isize>>>,
        meta_arc: &Arc<Mutex<Option<(u32, String)>>>,
        uia_cache: Option<&Arc<Mutex<UiaCoordCache>>>,
        notifier: Option<&PreActionNotifier>,
        uia_fast_cache: Option<(
            &Arc<Mutex<Vec<crate::skydive_native::UiaElementRef>>>,
            &Arc<Mutex<String>>,
        )>,
        abort_flag: Option<&AtomicBool>,
    ) -> Result<Win32Outcome> {
        ensure_per_monitor_dpi_aware();
        ensure_thread_message_queue();
        let isolated = args.get("isolated").and_then(|v| v.as_bool()).unwrap_or_else(|| {
            args.get("desktop").and_then(|v| v.as_bool()) != Some(true)
                && prev_state.desktop_name == "GeminiBotsDesktop"
                && (args.get("hwnd").is_some()
                    || hwnd_arc.lock().ok().and_then(|g| *g).is_some()
                    || args.get("window_title").is_some())
        });
        let skip_screenshot = args
            .get("skip_screenshot")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let candidate_hwnd_for_desk: Option<HWND> = if action != "launch_app" {
            args.get("hwnd")
                .and_then(|v| v.as_i64())
                .or_else(|| hwnd_arc.lock().ok().and_then(|g| *g).map(|h| h as i64))
                .and_then(|raw| {
                    let h = raw as HWND;
                    if !h.is_null() && unsafe { IsWindow(h) != 0 } {
                        Some(h)
                    } else {
                        None
                    }
                })
        } else {
            None
        };
        let target_on_caller_desktop = candidate_hwnd_for_desk.is_some_and(|h| unsafe {
            let caller_desk = GetThreadDesktop(GetCurrentThreadId());
            let mut target_pid = 0u32;
            let target_tid = GetWindowThreadProcessId(h, &mut target_pid);
            target_tid != 0 && !caller_desk.is_null() && GetThreadDesktop(target_tid) == caller_desk
        });
        let _desk_guard = if isolated && !target_on_caller_desktop {
            Some(unsafe { DesktopGuard::switch_isolated()? })
        } else {
            None
        };
        let _com_guard = ComInitGuard::init();
        let automation: Option<IUIAutomation> =
            unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok() };
        let isolated_hdesk = _desk_guard.as_ref().map(|g| g.owned_desk);
        let desktop_name = if isolated {
            "GeminiBotsDesktop".to_string()
        } else {
            "Windows Desktop".to_string()
        };

        let prev_cap_scale = if prev_state.capture_scale > 0.0 {
            prev_state.capture_scale
        } else {
            1.0
        };
        let has_explicit_xy = args.get("x").is_some() || args.get("y").is_some();
        let mut cursor_x = args
            .get("x")
            .and_then(|v| v.as_i64())
            .map(|v| upscale_image_coord(v as i32, prev_cap_scale))
            .unwrap_or_else(|| upscale_image_coord(prev_state.cursor_x, prev_cap_scale));
        let mut cursor_y = args
            .get("y")
            .and_then(|v| v.as_i64())
            .map(|v| upscale_image_coord(v as i32, prev_cap_scale))
            .unwrap_or_else(|| upscale_image_coord(prev_state.cursor_y, prev_cap_scale));
        let mut screen_cursor_x = prev_state.screen_cursor_x;
        let mut screen_cursor_y = prev_state.screen_cursor_y;
        let mut cursor_action = "move".to_string();
        let mut log_summary = format!("Desktop action: {action}");
        let mut verified_text: Option<String> = None;
        let mut verification_ok: Option<bool> = None;

        // Direct full-desktop screen capture action
        if action == "capture_screen" {
            let req_hwnd = args.get("hwnd").and_then(|v| v.as_i64()).map(|h| h as isize);
            let snap = capture_desktop_screen_impl(req_hwnd, Some((screen_cursor_x, screen_cursor_y)))?;
            let wins_now = collect_visible_windows(isolated_hdesk);
            let list = wins_now
                .iter()
                .take(14)
                .map(|w| {
                    let min_tag = if unsafe { IsIconic(w.hwnd) != 0 } {
                        " [minimized]"
                    } else {
                        ""
                    };
                    format!(
                        "- {} [{} / {}] ({}x{} at {},{}){}",
                        w.title,
                        w.process_name,
                        w.class_name,
                        w.rect.right - w.rect.left,
                        w.rect.bottom - w.rect.top,
                        w.rect.left,
                        w.rect.top,
                        min_tag
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            let proj_cx = (((screen_cursor_x - snap.capture_origin_x).max(0) as f64) * snap.capture_scale)
                .round() as i32;
            let proj_cy = (((screen_cursor_y - snap.capture_origin_y).max(0) as f64) * snap.capture_scale)
                .round() as i32;
            return Ok(Win32Outcome {
                active: true,
                hwnd: snap.hwnd,
                desktop_name,
                window_title: snap.window_title,
                cursor_x: proj_cx.clamp(0, snap.width.saturating_sub(1) as i32),
                cursor_y: proj_cy.clamp(0, snap.height.saturating_sub(1) as i32),
                screen_cursor_x,
                screen_cursor_y,
                capture_origin_x: snap.capture_origin_x,
                capture_origin_y: snap.capture_origin_y,
                capture_scale: snap.capture_scale,
                cursor_action: "move".into(),
                width: snap.width,
                height: snap.height,
                mon_x: snap.mon_x,
                mon_y: snap.mon_y,
                mon_width: snap.mon_width,
                mon_height: snap.mon_height,
                mon_scale: snap.mon_scale,
                png_data_url: Some(snap.data_url),
                windows_summary: format!("Visible windows:\n{list}"),
                log_summary: "Captured live Windows desktop screen".into(),
                verified_text: None,
                verification_ok: None,
            });
        }

        // Direct hotkey support (e.g. ["ctrl", "l"], ["win"], ["alt", "tab"])
        if action == "hotkey" {
            let keys: Vec<String> = args
                .get("keys")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_else(|| {
                    args.get("key")
                        .and_then(|v| v.as_str())
                        .map(|s| s.split('+').map(|p| p.trim().to_string()).collect())
                        .unwrap_or_default()
                });
            send_hotkey_combo(&keys)?;
            if let Some(cache_arc) = uia_cache {
                if let Ok(mut c) = cache_arc.lock() {
                    c.invalidate_all();
                }
            }
            if skip_screenshot {
                let (mx, my, mw, mh, mscale) = get_monitor_for_point(screen_cursor_x, screen_cursor_y);
                return Ok(Win32Outcome {
                    active: true,
                    hwnd: None,
                    desktop_name,
                    window_title: "Windows Desktop".into(),
                    cursor_x,
                    cursor_y,
                    screen_cursor_x,
                    screen_cursor_y,
                    capture_origin_x: mx,
                    capture_origin_y: my,
                    capture_scale: prev_cap_scale,
                    cursor_action: "key".into(),
                    width: mw,
                    height: mh,
                    mon_x: mx,
                    mon_y: my,
                    mon_width: mw,
                    mon_height: mh,
                    mon_scale: mscale,
                    png_data_url: None,
                    windows_summary: String::new(),
                    log_summary: format!("Sent hotkey {}", keys.join("+")),
                    verified_text: None,
                    verification_ok: None,
                });
            }
            std::thread::sleep(Duration::from_millis(35));
            let snap = capture_desktop_screen_impl(None, Some((screen_cursor_x, screen_cursor_y)))?;
            return Ok(Win32Outcome {
                active: true,
                hwnd: None,
                desktop_name,
                window_title: snap.window_title,
                cursor_x,
                cursor_y,
                screen_cursor_x,
                screen_cursor_y,
                capture_origin_x: snap.capture_origin_x,
                capture_origin_y: snap.capture_origin_y,
                capture_scale: snap.capture_scale,
                cursor_action: "key".into(),
                width: snap.width,
                height: snap.height,
                mon_x: snap.mon_x,
                mon_y: snap.mon_y,
                mon_width: snap.mon_width,
                mon_height: snap.mon_height,
                mon_scale: snap.mon_scale,
                png_data_url: Some(snap.data_url),
                windows_summary: String::new(),
                log_summary: format!("Sent hotkey {}", keys.join("+")),
                verified_text: None,
                verification_ok: None,
            });
        }

        // Direct real-desktop coordinate mouse interaction when `desktop: true` or `screen_x`+`screen_y` or `target == "screen"`
        let is_direct_screen_target = !isolated
            && matches!(
                action,
                "click"
                    | "double_click"
                    | "right_click"
                    | "type_text"
                    | "press_key"
                    | "scroll"
                    | "drag"
                    | "move_cursor"
                    | "snapshot"
                    | "capture_screen"
            )
            && (args.get("desktop").and_then(|v| v.as_bool()) == Some(true)
                || args.get("target").and_then(|v| v.as_str()) == Some("screen")
                || (args.get("screen_x").is_some() && args.get("screen_y").is_some()))
            && args.get("window_title").is_none()
            && args.get("hwnd").is_none();

        let has_screen_drag_coords = action == "drag"
            && (args.get("screen_x1").is_some() || args.pointer("/from/screen_x").is_some())
            && (args.get("screen_y1").is_some() || args.pointer("/from/screen_y").is_some())
            && (args.get("screen_x2").is_some() || args.pointer("/to/screen_x").is_some())
            && (args.get("screen_y2").is_some() || args.pointer("/to/screen_y").is_some());

        if (is_direct_screen_target || has_screen_drag_coords) && action == "drag" {
            let from_obj = args.get("from").and_then(|v| v.as_object());
            let to_obj = args.get("to").and_then(|v| v.as_object());
            let sx1 = args
                .get("screen_x1")
                .or_else(|| from_obj.and_then(|o| o.get("screen_x")))
                .and_then(|v| v.as_i64())
                .or_else(|| {
                    args.get("x1")
                        .or_else(|| from_obj.and_then(|o| o.get("x")))
                        .and_then(|v| v.as_i64())
                        .map(|ix| (prev_state.capture_origin_x + upscale_image_coord(ix as i32, prev_cap_scale)) as i64)
                })
                .ok_or_else(|| anyhow!("drag requires start coordinates (screen_x1/y1 or x1/y1)"))? as i32;
            let sy1 = args
                .get("screen_y1")
                .or_else(|| from_obj.and_then(|o| o.get("screen_y")))
                .and_then(|v| v.as_i64())
                .or_else(|| {
                    args.get("y1")
                        .or_else(|| from_obj.and_then(|o| o.get("y")))
                        .and_then(|v| v.as_i64())
                        .map(|iy| (prev_state.capture_origin_y + upscale_image_coord(iy as i32, prev_cap_scale)) as i64)
                })
                .ok_or_else(|| anyhow!("drag requires start coordinates (screen_x1/y1 or x1/y1)"))? as i32;
            let sx2 = args
                .get("screen_x2")
                .or_else(|| to_obj.and_then(|o| o.get("screen_x")))
                .and_then(|v| v.as_i64())
                .or_else(|| {
                    args.get("x2")
                        .or_else(|| to_obj.and_then(|o| o.get("x")))
                        .and_then(|v| v.as_i64())
                        .map(|ix| (prev_state.capture_origin_x + upscale_image_coord(ix as i32, prev_cap_scale)) as i64)
                })
                .ok_or_else(|| anyhow!("drag requires end coordinates (screen_x2/y2 or x2/y2)"))? as i32;
            let sy2 = args
                .get("screen_y2")
                .or_else(|| to_obj.and_then(|o| o.get("screen_y")))
                .and_then(|v| v.as_i64())
                .or_else(|| {
                    args.get("y2")
                        .or_else(|| to_obj.and_then(|o| o.get("y")))
                        .and_then(|v| v.as_i64())
                        .map(|iy| (prev_state.capture_origin_y + upscale_image_coord(iy as i32, prev_cap_scale)) as i64)
                })
                .ok_or_else(|| anyhow!("drag requires end coordinates (screen_x2/y2 or x2/y2)"))? as i32;

            let drag_steps = args.get("steps").and_then(|v| v.as_u64()).unwrap_or(8) as u32;
            let (mx, my, mw, mh, mscale) = get_monitor_for_point(sx2, sy2);
            if let Some(n) = notifier {
                n.emit_pre_action_move(
                    (sx1 - mx).max(0),
                    (sy1 - my).max(0),
                    sx1,
                    sy1,
                    mx,
                    my,
                    prev_cap_scale,
                    None,
                );
            }
            let allow_uipi_fallback = !isolated
                && args.get("real_mouse").and_then(|v| v.as_bool()) != Some(true)
                && args.get("window_title").is_none()
                && args.get("hwnd").is_none();
            let drag_completed = send_real_mouse_drag(
                sx1,
                sy1,
                sx2,
                sy2,
                drag_steps,
                allow_uipi_fallback,
                abort_flag,
                notifier,
                Some((mx, my, prev_cap_scale, None)),
            )?;
            if !drag_completed {
                return Ok(Win32Outcome {
                    active: true,
                    hwnd: None,
                    desktop_name,
                    window_title: "Windows Desktop".into(),
                    cursor_x: prev_state.cursor_x,
                    cursor_y: prev_state.cursor_y,
                    screen_cursor_x: prev_state.screen_cursor_x,
                    screen_cursor_y: prev_state.screen_cursor_y,
                    capture_origin_x: mx,
                    capture_origin_y: my,
                    capture_scale: prev_cap_scale,
                    cursor_action: "idle".into(),
                    width: mw,
                    height: mh,
                    mon_x: mx,
                    mon_y: my,
                    mon_width: mw,
                    mon_height: mh,
                    mon_scale: mscale,
                    png_data_url: None,
                    windows_summary: String::new(),
                    log_summary: "Pivoted on steer during drag".into(),
                    verified_text: None,
                    verification_ok: Some(true),
                });
            }
            if skip_screenshot {
                return Ok(Win32Outcome {
                    active: true,
                    hwnd: None,
                    desktop_name,
                    window_title: "Windows Desktop".into(),
                    cursor_x: (((sx2 - mx).max(0) as f64) * prev_cap_scale).round() as i32,
                    cursor_y: (((sy2 - my).max(0) as f64) * prev_cap_scale).round() as i32,
                    screen_cursor_x: sx2,
                    screen_cursor_y: sy2,
                    capture_origin_x: mx,
                    capture_origin_y: my,
                    capture_scale: prev_cap_scale,
                    cursor_action: "drag".into(),
                    width: mw,
                    height: mh,
                    mon_x: mx,
                    mon_y: my,
                    mon_width: mw,
                    mon_height: mh,
                    mon_scale: mscale,
                    png_data_url: None,
                    windows_summary: String::new(),
                    log_summary: format!("Desktop drag ({sx1},{sy1}) -> ({sx2},{sy2})"),
                    verified_text: None,
                    verification_ok: None,
                });
            }
            std::thread::sleep(Duration::from_millis(35));
            let snap = capture_desktop_screen_impl(None, Some((sx2, sy2)))?;
            return Ok(Win32Outcome {
                active: true,
                hwnd: None,
                desktop_name,
                window_title: snap.window_title,
                cursor_x: (((sx2 - snap.mon_x).max(0) as f64) * snap.capture_scale).round() as i32,
                cursor_y: (((sy2 - snap.mon_y).max(0) as f64) * snap.capture_scale).round() as i32,
                screen_cursor_x: sx2,
                screen_cursor_y: sy2,
                capture_origin_x: snap.capture_origin_x,
                capture_origin_y: snap.capture_origin_y,
                capture_scale: snap.capture_scale,
                cursor_action: "drag".into(),
                width: snap.width,
                height: snap.height,
                mon_x: snap.mon_x,
                mon_y: snap.mon_y,
                mon_width: snap.mon_width,
                mon_height: snap.mon_height,
                mon_scale: snap.mon_scale,
                png_data_url: Some(snap.data_url),
                windows_summary: String::new(),
                log_summary: format!("Desktop drag ({sx1},{sy1}) -> ({sx2},{sy2})"),
                verified_text: None,
                verification_ok: None,
            });
        }

        if is_direct_screen_target
            && matches!(action, "move_cursor" | "click" | "double_click" | "right_click" | "scroll" | "type_text")
        {
            let (sx, sy) = if args.get("screen_x").is_some() || args.get("screen_y").is_some() {
                (
                    args.get("screen_x")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(screen_cursor_x as i64) as i32,
                    args.get("screen_y")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(screen_cursor_y as i64) as i32,
                )
            } else if has_explicit_xy {
                (
                    args.get("x")
                        .and_then(|v| v.as_i64())
                        .map(|ix| prev_state.capture_origin_x + upscale_image_coord(ix as i32, prev_cap_scale))
                        .unwrap_or(screen_cursor_x),
                    args.get("y")
                        .and_then(|v| v.as_i64())
                        .map(|iy| prev_state.capture_origin_y + upscale_image_coord(iy as i32, prev_cap_scale))
                        .unwrap_or(screen_cursor_y),
                )
            } else {
                (screen_cursor_x, screen_cursor_y)
            };

            let (mx, my, mw, mh, mscale) = get_monitor_for_point(sx, sy);
            let restore_cursor = args
                .get("restore_cursor")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let keep_cursor_on_target = args
                .get("keep_cursor_on_target")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if let Some(n) = notifier {
                n.emit_pre_action_move(
                    (sx - mx).max(0),
                    (sy - my).max(0),
                    sx,
                    sy,
                    mx,
                    my,
                    prev_cap_scale,
                    None,
                );
                if action != "move_cursor" && !restore_cursor {
                    std::thread::sleep(Duration::from_millis(45));
                }
            }

            let delta_y = args.get("delta_y").and_then(|v| v.as_i64()).unwrap_or(240) as i32;
            let allow_uipi_fallback = !isolated
                && args.get("real_mouse").and_then(|v| v.as_bool()) != Some(true)
                && args.get("window_title").is_none()
                && args.get("hwnd").is_none();
            let moved = send_real_mouse_move_and_action_smooth_opts(
                sx,
                sy,
                action,
                delta_y,
                allow_uipi_fallback,
                notifier,
                Some((mx, my, prev_cap_scale, None)),
                args.get("hwnd").and_then(|v| v.as_i64()).unwrap_or(0) as isize,
                restore_cursor,
                keep_cursor_on_target,
            )?;
            if moved && action == "type_text" {
                let txt = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                if !txt.is_empty() {
                    std::thread::sleep(Duration::from_millis(25));
                    send_unicode_text_via_sendinput(txt, false)?;
                }
            }
            if skip_screenshot {
                return Ok(Win32Outcome {
                    active: true,
                    hwnd: None,
                    desktop_name,
                    window_title: "Windows Desktop".into(),
                    cursor_x: (((sx - mx).max(0) as f64) * prev_cap_scale).round() as i32,
                    cursor_y: (((sy - my).max(0) as f64) * prev_cap_scale).round() as i32,
                    screen_cursor_x: sx,
                    screen_cursor_y: sy,
                    capture_origin_x: mx,
                    capture_origin_y: my,
                    capture_scale: prev_cap_scale,
                    cursor_action: match action {
                        "click" | "double_click" | "right_click" => "click".into(),
                        "type_text" => "type".into(),
                        "scroll" => "scroll".into(),
                        _ => "move".into(),
                    },
                    width: mw,
                    height: mh,
                    mon_x: mx,
                    mon_y: my,
                    mon_width: mw,
                    mon_height: mh,
                    mon_scale: mscale,
                    png_data_url: None,
                    windows_summary: String::new(),
                    log_summary: format!("Desktop {action} at ({sx}, {sy})"),
                    verified_text: None,
                    verification_ok: None,
                });
            }

            if action != "move_cursor" {
                std::thread::sleep(Duration::from_millis(35));
            }
            let snap = capture_desktop_screen_impl(None, Some((sx, sy)))?;
            return Ok(Win32Outcome {
                active: true,
                hwnd: None,
                desktop_name,
                window_title: snap.window_title,
                cursor_x: (((sx - snap.mon_x).max(0) as f64) * snap.capture_scale).round() as i32,
                cursor_y: (((sy - snap.mon_y).max(0) as f64) * snap.capture_scale).round() as i32,
                screen_cursor_x: sx,
                screen_cursor_y: sy,
                capture_origin_x: snap.capture_origin_x,
                capture_origin_y: snap.capture_origin_y,
                capture_scale: snap.capture_scale,
                cursor_action: match action {
                    "click" | "double_click" | "right_click" => "click".into(),
                    "type_text" => "type".into(),
                    "scroll" => "scroll".into(),
                    _ => "move".into(),
                },
                width: snap.width,
                height: snap.height,
                mon_x: snap.mon_x,
                mon_y: snap.mon_y,
                mon_width: snap.mon_width,
                mon_height: snap.mon_height,
                mon_scale: snap.mon_scale,
                png_data_url: Some(snap.data_url),
                windows_summary: String::new(),
                log_summary: format!("Desktop {action} at ({sx}, {sy})"),
                verified_text: None,
                verification_ok: None,
            });
        }

        if action == "launch_app" {
            if let Some(cache_arc) = uia_cache {
                if let Ok(mut c) = cache_arc.lock() {
                    c.invalidate_all();
                }
            }
            let app = args.get("app").and_then(|v| v.as_str()).unwrap_or("notepad");
            let arg = args.get("arg").and_then(|v| v.as_str());
            let prof_dir_arg = args.get("profile_dir").and_then(|v| v.as_str());
            let prof_subdir_arg = args.get("profile_directory").and_then(|v| v.as_str());
            let prof_exe_arg = args.get("executable_path").and_then(|v| v.as_str());
            let before_wins = collect_visible_windows(isolated_hdesk);
            let before_hwnds: std::collections::HashSet<isize> =
                before_wins.iter().map(|w| w.hwnd as isize).collect();
            let before_iconic_hwnds: std::collections::HashSet<isize> = before_wins
                .iter()
                .filter(|w| unsafe { IsIconic(w.hwnd) != 0 })
                .map(|w| w.hwnd as isize)
                .collect();
            let before_pids: std::collections::HashSet<u32> =
                before_wins.iter().map(|w| w.pid).collect();

            let candidates = resolve_allowed_app_candidates_with_profile(
                app,
                arg,
                prof_dir_arg,
                prof_subdir_arg,
                prof_exe_arg,
            )?;
            let mut spawned_pid = 0u32;
            let mut launched = false;
            let mut last_launch_err: Option<anyhow::Error> = None;

            for (resolved_target, use_shell_exec) in candidates {
                if use_shell_exec && !isolated {
                    match shell_execute_open(&resolved_target, arg) {
                        Ok(()) => {
                            launched = true;
                            break;
                        }
                        Err(e) => {
                            last_launch_err = Some(e);
                            continue;
                        }
                    }
                }
                let mut cmd_wide = to_wide(&resolved_target);
                let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
                si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
                let (dw_flags, show_cmd, creation_flags) = compute_launch_startup_flags(isolated);
                si.dwFlags = dw_flags;
                si.wShowWindow = show_cmd;
                let desk_path_wide = if isolated {
                    Some(to_wide("winsta0\\GeminiBotsDesktop"))
                } else {
                    None
                };
                if let Some(ref dw) = desk_path_wide {
                    si.lpDesktop = dw.as_ptr() as *mut u16;
                }
                let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
                let spawned = unsafe {
                    CreateProcessW(
                        ptr::null(),
                        cmd_wide.as_mut_ptr(),
                        ptr::null(),
                        ptr::null(),
                        0,
                        creation_flags,
                        ptr::null(),
                        ptr::null(),
                        &si,
                        &mut pi,
                    )
                };
                if spawned == 0 {
                    let err_code = std::io::Error::last_os_error();
                    last_launch_err = Some(anyhow!("Failed to launch app '{app}': {err_code}"));
                    continue;
                }
                spawned_pid = pi.dwProcessId;
                if should_register_child_job(isolated, spawned_pid) {
                    register_child_job(spawned_pid);
                }
                if let Ok(mut pids) = pids_arc.lock() {
                    if !pids.contains(&spawned_pid) {
                        pids.push(spawned_pid);
                    }
                }
                unsafe {
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                }
                launched = true;
                break;
            }
            if !launched {
                if !isolated && shell_execute_open(app, arg).is_ok() {
                    launched = true;
                }
            }
            if !launched {
                return Err(last_launch_err
                    .unwrap_or_else(|| anyhow!("Failed to launch app '{app}'")));
            }

            let app_lower = app.trim().to_ascii_lowercase();
            let is_browser_launch = is_browser_launch_query(&app_lower);
            let poll_timeout_ms = launch_poll_timeout_ms(&app_lower);
            let mut found_win: Option<WinInfo> = None;
            let mut launch_found_new_window = false;
            let mut fallback_iconic_win: Option<(WinInfo, bool)> = None;
            let mut iconic_wait_ms = 0u64;
            let mut elapsed_ms = 0u64;
            let mut step_idx = 0usize;
            let schedule = [25u64, 25, 50, 50, 50, 100];
            while elapsed_ms < poll_timeout_ms {
                let wait_ms = schedule.get(step_idx).copied().unwrap_or(100);
                step_idx += 1;
                std::thread::sleep(Duration::from_millis(wait_ms));
                elapsed_ms += wait_ms;
                let cur = collect_visible_windows(isolated_hdesk);
                let launch_cands: Vec<LaunchWindowCandidate> = cur
                    .iter()
                    .map(|w| {
                        let h = w.hwnd as isize;
                        LaunchWindowCandidate {
                            title: w.title.clone(),
                            class_name: w.class_name.clone(),
                            width: w.rect.right - w.rect.left,
                            height: w.rect.bottom - w.rect.top,
                            is_visible: unsafe { IsWindowVisible(w.hwnd) != 0 },
                            is_iconic: unsafe { IsIconic(w.hwnd) != 0 },
                            is_new: !before_hwnds.contains(&h),
                            matches_spawned_pid: spawned_pid != 0 && w.pid == spawned_pid,
                            matches_query: window_matches_query(w, &app_lower),
                            was_before_iconic: before_iconic_hwnds.contains(&h),
                        }
                    })
                    .collect();
                if let Some(best_idx) = select_best_launch_window_idx(&launch_cands, &app_lower) {
                    let picked = &cur[best_idx];
                    let picked_is_iconic = launch_cands[best_idx].is_iconic;
                    let picked_is_new = launch_cands[best_idx].is_new;
                    if !picked_is_iconic || !is_browser_launch {
                        launch_found_new_window = picked_is_new;
                        found_win = Some(picked.clone());
                        break;
                    }
                    fallback_iconic_win = Some((picked.clone(), picked_is_new));
                    iconic_wait_ms += wait_ms;
                    if iconic_wait_ms >= 600 {
                        break;
                    }
                }
            }
            if found_win.is_none() {
                if let Some((fb, fb_new)) = fallback_iconic_win {
                    found_win = Some(fb);
                    launch_found_new_window = fb_new;
                }
            }
            if found_win.is_none() {
                let cur = collect_visible_windows(isolated_hdesk);
                let area = |w: &WinInfo| -> i64 {
                    ((w.rect.right - w.rect.left).max(0) as i64)
                        * ((w.rect.bottom - w.rect.top).max(0) as i64)
                };
                let usable_fallback = |w: &WinInfo| -> bool {
                    if !is_browser_launch {
                        return true;
                    }
                    is_usable_chrome_window(&LaunchWindowCandidate {
                        title: w.title.clone(),
                        class_name: w.class_name.clone(),
                        width: w.rect.right - w.rect.left,
                        height: w.rect.bottom - w.rect.top,
                        is_visible: unsafe { IsWindowVisible(w.hwnd) != 0 },
                        is_iconic: unsafe { IsIconic(w.hwnd) != 0 },
                        is_new: !before_hwnds.contains(&(w.hwnd as isize)),
                        matches_spawned_pid: spawned_pid != 0 && w.pid == spawned_pid,
                        matches_query: true,
                        was_before_iconic: before_iconic_hwnds.contains(&(w.hwnd as isize)),
                    })
                };
                found_win = cur
                    .iter()
                    .filter(|w| {
                        (unsafe { IsIconic(w.hwnd) == 0 })
                            && window_matches_query(w, &app_lower)
                            && usable_fallback(w)
                    })
                    .max_by_key(|w| area(w))
                    .or_else(|| {
                        cur.iter()
                            .filter(|w| window_matches_query(w, &app_lower) && usable_fallback(w))
                            .max_by_key(|w| area(w))
                    })
                    .cloned();
                if let Some(ref fw) = found_win {
                    launch_found_new_window = !before_hwnds.contains(&(fw.hwnd as isize));
                }
            }
            if let Some(mut fw) = found_win {
                let mut real_pid = fw.pid;
                unsafe {
                    let mut queried_pid = 0u32;
                    GetWindowThreadProcessId(fw.hwnd, &mut queried_pid);
                    if queried_pid != 0 {
                        real_pid = queried_pid;
                    }
                }
                if let Ok(mut pids) = pids_arc.lock() {
                    if record_new_launched_pid(&mut pids, &before_pids, launch_found_new_window, real_pid) {
                        if should_register_child_job(isolated, real_pid) {
                            register_child_job(real_pid);
                        }
                    }
                }
                if app_lower.contains("notepad") {
                    let mut np_elapsed = 0u64;
                    let mut np_idx = 0usize;
                    let np_schedule = [25u64, 25, 50, 50, 100];
                    loop {
                        let cur = collect_visible_windows(isolated_hdesk);
                        if let Some(better) = cur.iter().find(|w| {
                            (w.pid == real_pid || (!before_hwnds.contains(&(w.hwnd as isize)) && window_matches_query(w, &app_lower)))
                                && {
                                    let (ed_h, ed_cls, _) = find_best_editor_child(w.hwnd);
                                    ed_h != w.hwnd || ed_cls.eq_ignore_ascii_case("RichEditD2DPT")
                                }
                        }) {
                            fw = better.clone();
                            launch_found_new_window = !before_hwnds.contains(&(fw.hwnd as isize));
                            break;
                        }
                        let (ed_h, ed_cls, _) = find_best_editor_child(fw.hwnd);
                        if ed_h != fw.hwnd || ed_cls.eq_ignore_ascii_case("RichEditD2DPT") {
                            break;
                        }
                        if np_elapsed >= 1700 {
                            break;
                        }
                        let step = np_schedule.get(np_idx).copied().unwrap_or(100);
                        np_idx += 1;
                        std::thread::sleep(Duration::from_millis(step));
                        np_elapsed += step;
                    }
                    let mut final_pid = fw.pid;
                    unsafe {
                        let mut queried_pid = 0u32;
                        GetWindowThreadProcessId(fw.hwnd, &mut queried_pid);
                        if queried_pid != 0 {
                            final_pid = queried_pid;
                        }
                    }
                    if let Ok(mut pids) = pids_arc.lock() {
                        if record_new_launched_pid(&mut pids, &before_pids, launch_found_new_window, final_pid) {
                            if should_register_child_job(isolated, final_pid) {
                                register_child_job(final_pid);
                            }
                        }
                    }
                }
                let mut visible_verified = true;
                if !isolated {
                    visible_verified = restore_and_activate_window_impl(fw.hwnd as isize);
                    if !visible_verified && is_browser_launch {
                        let cur = collect_visible_windows(isolated_hdesk);
                        let retry_cands: Vec<LaunchWindowCandidate> = cur
                            .iter()
                            .map(|w| {
                                let h = w.hwnd as isize;
                                LaunchWindowCandidate {
                                    title: w.title.clone(),
                                    class_name: w.class_name.clone(),
                                    width: w.rect.right - w.rect.left,
                                    height: w.rect.bottom - w.rect.top,
                                    is_visible: unsafe { IsWindowVisible(w.hwnd) != 0 },
                                    is_iconic: unsafe { IsIconic(w.hwnd) != 0 },
                                    is_new: !before_hwnds.contains(&h),
                                    matches_spawned_pid: spawned_pid != 0 && w.pid == spawned_pid,
                                    matches_query: window_matches_query(w, &app_lower),
                                    was_before_iconic: before_iconic_hwnds.contains(&h),
                                }
                            })
                            .collect();
                        if let Some(idx) = select_best_launch_window_idx(&retry_cands, &app_lower) {
                            if cur[idx].hwnd != fw.hwnd {
                                fw = cur[idx].clone();
                                visible_verified = restore_and_activate_window_impl(fw.hwnd as isize);
                            }
                        }
                    }
                    unsafe {
                        let mut refreshed: RECT = std::mem::zeroed();
                        if get_accurate_window_rect(fw.hwnd, &mut refreshed)
                            && (refreshed.right - refreshed.left) > 80
                            && (refreshed.bottom - refreshed.top) > 50
                        {
                            fw.rect = refreshed;
                        }
                    }
                    verification_ok = Some(visible_verified);
                }
                save_target_ref(hwnd_arc, meta_arc, &fw);
                cursor_x = ((fw.rect.right - fw.rect.left) / 2).max(10);
                cursor_y = ((fw.rect.bottom - fw.rect.top) / 2).max(10);
                screen_cursor_x = fw.rect.left + cursor_x;
                screen_cursor_y = fw.rect.top + cursor_y;
                log_summary = if visible_verified {
                    format!("Launched '{}' ({})", app, fw.title)
                } else {
                    tracing::warn!(
                        hwnd = fw.hwnd as isize,
                        app = %app,
                        "launch_app window did not verify as visible and non-iconic"
                    );
                    format!("Launched '{}' ({}) [window still minimized/hidden]", app, fw.title)
                };
            } else {
                clear_target_ref(hwnd_arc, meta_arc);
                log_summary = format!("Launched '{app}' (waiting for window)");
            }
        }

        let wins = collect_visible_windows(isolated_hdesk);
        let explicit_hwnd_opt = args
            .get("hwnd")
            .and_then(|v| {
                v.as_i64()
                    .or_else(|| v.as_str().and_then(|s| s.trim().parse::<i64>().ok()))
            })
            .map(|h| h as isize);
        let explicit_app = args
            .get("window_title")
            .or_else(|| args.get("app"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        let saved_hwnd_opt = hwnd_arc.lock().ok().and_then(|g| *g);
        let mut target_win: Option<WinInfo> = None;
        if action != "list_windows" && action != "launch_app" {
            if let Some(h_raw) = explicit_hwnd_opt {
                if let Some(found) = wins.iter().find(|w| w.hwnd as isize == h_raw) {
                    target_win = Some(found.clone());
                } else {
                    let h = h_raw as HWND;
                    if !h.is_null() && unsafe { IsWindow(h) != 0 && IsWindowVisible(h) != 0 } {
                        let mut rect: RECT = unsafe { std::mem::zeroed() };
                        unsafe { GetWindowRect(h, &mut rect) };
                        let mut pid = 0u32;
                        unsafe { GetWindowThreadProcessId(h, &mut pid) };
                        target_win = Some(WinInfo {
                            hwnd: h,
                            pid,
                            process_name: process_name_for_pid(pid),
                            title: unsafe { window_title_text(h) },
                            class_name: unsafe { window_class_name(h) },
                            rect,
                        });
                    } else {
                        return Err(anyhow!("Window handle {h_raw} was not found or is not visible"));
                    }
                }
                if let Some(ref tw) = target_win {
                    save_target_ref(hwnd_arc, meta_arc, tw);
                }
            }
        }
        if target_win.is_none() {
            if let Some(ref query) = explicit_app {
                let matching: Vec<&WinInfo> = wins.iter().filter(|w| window_matches_query(w, query)).collect();
                let candidates: Vec<(isize, bool)> = matching
                    .iter()
                    .map(|w| (w.hwnd as isize, find_best_editor_child(w.hwnd).0 != w.hwnd))
                    .collect();
                if let Some(idx) = select_matching_window_idx(&candidates, action, saved_hwnd_opt) {
                    target_win = Some(matching[idx].clone());
                }
                if let Some(ref tw) = target_win {
                    save_target_ref(hwnd_arc, meta_arc, tw);
                }
            }
        }
        if target_win.is_none() && explicit_hwnd_opt.is_none() && (explicit_app.is_none() || action == "launch_app") {
            if let Some(saved) = saved_hwnd_opt {
                let h = saved as HWND;
                if unsafe { IsWindow(h) != 0 && IsWindowVisible(h) != 0 } {
                    target_win = wins.iter().find(|w| w.hwnd == h).cloned().or_else(|| {
                        if isolated {
                            None
                        } else {
                            let mut rect: RECT = unsafe { std::mem::zeroed() };
                            unsafe { GetWindowRect(h, &mut rect) };
                            let mut pid = 0u32;
                            unsafe { GetWindowThreadProcessId(h, &mut pid) };
                            Some(WinInfo {
                                hwnd: h,
                                pid,
                                process_name: process_name_for_pid(pid),
                                title: unsafe { window_title_text(h) },
                                class_name: unsafe { window_class_name(h) },
                                rect,
                            })
                        }
                    });
                }
            }
            if target_win.is_none() {
                let saved_meta = meta_arc.lock().ok().and_then(|g| g.clone());
                if let Some((saved_pid, saved_cls)) = saved_meta {
                    if saved_pid != 0 {
                        let pid_matches: Vec<&WinInfo> = wins
                            .iter()
                            .filter(|w| w.pid == saved_pid && w.class_name.eq_ignore_ascii_case(&saved_cls))
                            .collect();
                        target_win = pid_matches
                            .iter()
                            .copied()
                            .find(|w| unsafe { IsIconic(w.hwnd) == 0 } && find_best_editor_child(w.hwnd).0 != w.hwnd)
                            .or_else(|| pid_matches.iter().copied().find(|w| unsafe { IsIconic(w.hwnd) == 0 }))
                            .or_else(|| pid_matches.iter().copied().find(|w| find_best_editor_child(w.hwnd).0 != w.hwnd))
                            .or_else(|| pid_matches.first().copied())
                            .cloned();
                        if let Some(ref tw) = target_win {
                            save_target_ref(hwnd_arc, meta_arc, tw);
                        }
                    }
                }
            }
        }
        if target_win.is_none() && explicit_hwnd_opt.is_none() && explicit_app.is_none() {
            if action != "list_windows"
                && action != "launch_app"
                && matches!(action, "snapshot" | "capture_screen")
            {
                target_win = wins
                    .iter()
                    .find(|w| unsafe { IsIconic(w.hwnd) == 0 })
                    .cloned();
            }
        }

        if let Some(ref mut tw) = target_win {
            let hwnd = tw.hwnd;
            const SW_SHOWNOACTIVATE_VAL: i32 = 4;
            unsafe {
                if IsIconic(hwnd) != 0 {
                    if !isolated && matches!(action, "launch_app" | "attach_window") {
                        let _ = restore_and_activate_window_impl(hwnd as isize);
                    } else {
                        ShowWindow(hwnd, SW_SHOWNOACTIVATE_VAL);
                    }
                    let mut refreshed: RECT = std::mem::zeroed();
                    if get_accurate_window_rect(hwnd, &mut refreshed)
                        && (refreshed.right - refreshed.left) > 80
                        && (refreshed.bottom - refreshed.top) > 50
                    {
                        tw.rect = refreshed;
                    }
                }
            }
            let (editor_hwnd, editor_cls, editor_rect) = find_best_editor_child(hwnd);
            let win_w = (tw.rect.right - tw.rect.left).max(120);
            let win_h = (tw.rect.bottom - tw.rect.top).max(100);
            let use_real_mouse = !isolated
                && args.get("real_mouse").and_then(|v| v.as_bool()) != Some(false);
            let restore_cursor = args
                .get("restore_cursor")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let keep_cursor_on_target = args
                .get("keep_cursor_on_target")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if let (Some(sx), Some(sy)) = (
                args.get("screen_x").and_then(|v| v.as_i64()),
                args.get("screen_y").and_then(|v| v.as_i64()),
            ) {
                cursor_x = ((sx as i32) - tw.rect.left).clamp(0, win_w - 1);
                cursor_y = ((sy as i32) - tw.rect.top).clamp(0, win_h - 1);
            }

            match action {
                "move_cursor" => {
                    if let Some(sel) = args.get("selector").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
                        let auto = automation
                            .as_ref()
                            .ok_or_else(|| anyhow!("UIA automation unavailable for selector '{sel}'"))?;
                        let (_el, cx, cy, matched, _hit) =
                            resolve_uia_selector_with_cache(auto, tw, sel, uia_cache)
                                .ok_or_else(|| anyhow!("Could not find UIA control matching selector '{sel}'"))?;
                        screen_cursor_x = cx;
                        screen_cursor_y = cy;
                        cursor_x = (cx - tw.rect.left).clamp(0, win_w - 1);
                        cursor_y = (cy - tw.rect.top).clamp(0, win_h - 1);
                        if !matched.trim().is_empty() {
                            verified_text = Some(matched);
                            verification_ok = Some(true);
                        }
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                        screen_cursor_x = tw.rect.left + cursor_x;
                        screen_cursor_y = tw.rect.top + cursor_y;
                    }
                    cursor_action = "move".into();
                    if let Some(n) = notifier {
                        n.emit_pre_action_move(
                            cursor_x,
                            cursor_y,
                            screen_cursor_x,
                            screen_cursor_y,
                            tw.rect.left,
                            tw.rect.top,
                            prev_cap_scale,
                            Some(&tw.title),
                        );
                    }
                    if use_real_mouse {
                        let _ = send_real_mouse_move_and_action_smooth(
                            screen_cursor_x,
                            screen_cursor_y,
                            "move_cursor",
                            0,
                            true,
                            notifier,
                            Some((tw.rect.left, tw.rect.top, prev_cap_scale, Some(&tw.title))),
                            hwnd as isize,
                            false,
                        )?;
                    } else {
                        let (cx, cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                        let lparam = pack_lparam(cx, cy);
                        if unsafe { PostMessageW(hwnd, WM_MOUSEMOVE, 0, lparam) } == 0 {
                            return Err(format_win32_input_error("PostMessageW WM_MOUSEMOVE"));
                        }
                    }
                    log_summary = format!("Moved Bot Cursor to ({screen_cursor_x}, {screen_cursor_y})");
                }
                "click" | "double_click" | "right_click" => {
                    cursor_action = "click".into();
                    if let Some(sel) = args.get("selector").and_then(|v| v.as_str()) {
                        if let Some(ref auto) = automation {
                            if let Some((el, cx, cy, matched, cache_hit)) =
                                resolve_uia_selector_with_cache(auto, tw, sel, uia_cache)
                            {
                                screen_cursor_x = cx;
                                screen_cursor_y = cy;
                                cursor_x = (cx - tw.rect.left).clamp(0, win_w - 1);
                                cursor_y = (cy - tw.rect.top).clamp(0, win_h - 1);
                                if let Some(n) = notifier {
                                    n.emit_pre_action_move(
                                        cursor_x,
                                        cursor_y,
                                        screen_cursor_x,
                                        screen_cursor_y,
                                        tw.rect.left,
                                        tw.rect.top,
                                        prev_cap_scale,
                                        Some(&tw.title),
                                    );
                                    std::thread::sleep(Duration::from_millis(45));
                                }
                                let invoked = if action == "click" {
                                    invoke_uia_element(&el)
                                } else {
                                    false
                                };
                                if !invoked {
                                    if use_real_mouse {
                                        let fg_now = unsafe { GetForegroundWindow() as isize };
                                        let fg_or_popup = crate::skydive_native::is_foreground_hwnd(hwnd as isize)
                                            || crate::skydive_native::is_owned_popup_of_hwnd(hwnd as isize, fg_now);
                                        if args.get("hwnd").is_some()
                                            && (!fg_or_popup
                                                || !crate::skydive_native::verify_point_belongs_to_hwnd(hwnd as isize, cx, cy))
                                        {
                                            return Err(anyhow!("target changed: focus or occlusion changed"));
                                        }
                                        if (!restore_cursor && !keep_cursor_on_target) || !fg_or_popup {
                                            bring_window_foreground_with_attach(hwnd);
                                            let _ = wait_until_foreground(hwnd, 180);
                                        }
                                        let _ = send_real_mouse_move_and_action_smooth_opts(
                                            cx,
                                            cy,
                                            action,
                                            0,
                                            false,
                                            notifier,
                                            Some((tw.rect.left, tw.rect.top, prev_cap_scale, Some(&tw.title))),
                                            hwnd as isize,
                                            restore_cursor,
                                            keep_cursor_on_target,
                                        )?;
                                    } else {
                                        let (hwnd_cx, hwnd_cy) = screen_to_client_point(hwnd, cx, cy);
                                        let pt = POINT { x: hwnd_cx, y: hwnd_cy };
                                        let child = unsafe { ChildWindowFromPointEx(hwnd, pt, CWP_SKIPINVISIBLE) };
                                        let target_click = if !child.is_null() { child } else { hwnd };
                                        let (tgt_cx, tgt_cy) = screen_to_client_point(target_click, cx, cy);
                                        let lparam = pack_lparam(tgt_cx, tgt_cy);
                                        unsafe {
                                            let _ = PostMessageW(target_click, WM_MOUSEMOVE, 0, lparam);
                                            let _ = match action {
                                                "double_click" => {
                                                    PostMessageW(target_click, WM_LBUTTONDBLCLK, 1, lparam) != 0
                                                        && PostMessageW(target_click, WM_LBUTTONUP, 0, lparam) != 0
                                                }
                                                "right_click" => {
                                                    PostMessageW(target_click, WM_RBUTTONDOWN, 2, lparam) != 0
                                                        && PostMessageW(target_click, WM_RBUTTONUP, 0, lparam) != 0
                                                }
                                                _ => {
                                                    PostMessageW(target_click, WM_LBUTTONDOWN, 1, lparam) != 0
                                                        && PostMessageW(target_click, WM_LBUTTONUP, 0, lparam) != 0
                                                }
                                            };
                                        }
                                    }
                                }
                                log_summary = if cache_hit {
                                    format!("Invoked cached UIA control '{matched}' (cache hit)")
                                } else {
                                    format!("Invoked UIA control '{matched}'")
                                };
                            } else {
                                return Err(anyhow!("Could not find UIA control matching selector '{sel}' in '{}'", tw.title));
                            }
                        }
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                        screen_cursor_x = tw.rect.left + cursor_x;
                        screen_cursor_y = tw.rect.top + cursor_y;
                        if let Some(n) = notifier {
                            n.emit_pre_action_move(
                                cursor_x,
                                cursor_y,
                                screen_cursor_x,
                                screen_cursor_y,
                                tw.rect.left,
                                tw.rect.top,
                                prev_cap_scale,
                                Some(&tw.title),
                            );
                            if !restore_cursor {
                                std::thread::sleep(Duration::from_millis(45));
                            }
                        }
                        let mut click_steered = false;
                        if use_real_mouse {
                            let fg_now = unsafe { GetForegroundWindow() as isize };
                            let fg_or_popup = crate::skydive_native::is_foreground_hwnd(hwnd as isize)
                                || crate::skydive_native::is_owned_popup_of_hwnd(hwnd as isize, fg_now);
                            if args.get("hwnd").is_some()
                                && (!fg_or_popup
                                    || !crate::skydive_native::verify_point_belongs_to_hwnd(hwnd as isize, screen_cursor_x, screen_cursor_y))
                            {
                                return Err(anyhow!("target changed: focus or occlusion changed"));
                            }
                            if (!restore_cursor && !keep_cursor_on_target) || !fg_or_popup {
                                bring_window_foreground_with_attach(hwnd);
                                let _ = wait_until_foreground(hwnd, 180);
                            }
                            let executed = send_real_mouse_move_and_action_smooth_opts(
                                screen_cursor_x,
                                screen_cursor_y,
                                action,
                                0,
                                false,
                                notifier,
                                Some((tw.rect.left, tw.rect.top, prev_cap_scale, Some(&tw.title))),
                                hwnd as isize,
                                restore_cursor,
                                keep_cursor_on_target,
                            )?;
                            if !executed {
                                click_steered = true;
                                cursor_action = "idle".into();
                                log_summary = "Pivoted on steer before click".into();
                                verification_ok = Some(true);
                            }
                        } else {
                            let (hwnd_cx, hwnd_cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                            let pt = POINT { x: hwnd_cx, y: hwnd_cy };
                            let child = unsafe { ChildWindowFromPointEx(hwnd, pt, CWP_SKIPINVISIBLE) };
                            let target_click = if !child.is_null() { child } else { hwnd };
                            let (tgt_cx, tgt_cy) = screen_to_client_point(target_click, screen_cursor_x, screen_cursor_y);
                            let lparam = pack_lparam(tgt_cx, tgt_cy);
                            unsafe {
                                if PostMessageW(target_click, WM_MOUSEMOVE, 0, lparam) == 0 {
                                    return Err(format_win32_input_error("PostMessageW WM_MOUSEMOVE"));
                                }
                                let ok_msg = match action {
                                    "double_click" => {
                                        PostMessageW(target_click, WM_LBUTTONDBLCLK, 1, lparam) != 0
                                            && PostMessageW(target_click, WM_LBUTTONUP, 0, lparam) != 0
                                    }
                                    "right_click" => {
                                        PostMessageW(target_click, WM_RBUTTONDOWN, 2, lparam) != 0
                                            && PostMessageW(target_click, WM_RBUTTONUP, 0, lparam) != 0
                                    }
                                    _ => {
                                        PostMessageW(target_click, WM_LBUTTONDOWN, 1, lparam) != 0
                                            && PostMessageW(target_click, WM_LBUTTONUP, 0, lparam) != 0
                                    }
                                };
                                if !ok_msg {
                                    return Err(format_win32_input_error("PostMessageW mouse click"));
                                }
                            }
                        }
                        if !click_steered {
                            log_summary = format!("Bot {action} at ({screen_cursor_x}, {screen_cursor_y}) in '{}'", tw.title);
                        }
                    }
                }
                "type_text" | "set_text" => {
                    cursor_action = "type".into();
                    let txt = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let replace = action == "set_text"
                        || args.get("replace").and_then(|v| v.as_bool()).unwrap_or(false);
                    let mut eff_editor_hwnd = editor_hwnd;
                    let mut eff_editor_cls = editor_cls.clone();
                    let mut uia_selected_el: Option<IUIAutomationElement> = None;
                    let selector_str = args
                        .get("selector")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());

                    if let Some(sel) = selector_str {
                        if let Some(ref auto) = automation {
                            if let Some((sel_el, cx, cy, matched, cache_hit)) =
                                resolve_uia_selector_with_cache(auto, tw, sel, uia_cache)
                            {
                                screen_cursor_x = cx;
                                screen_cursor_y = cy;
                                cursor_x = (cx - tw.rect.left).clamp(0, win_w - 1);
                                cursor_y = (cy - tw.rect.top).clamp(0, win_h - 1);
                                if let Ok(WinRsHwnd(raw_h)) = unsafe { sel_el.CurrentNativeWindowHandle() } {
                                    let ch = raw_h as HWND;
                                    if !ch.is_null() {
                                        eff_editor_hwnd = ch;
                                        eff_editor_cls = unsafe { window_class_name(ch) };
                                    }
                                }
                                uia_selected_el = Some(sel_el);
                                tracing::debug!(
                                    cache_hit,
                                    selector = %matched,
                                    action = %action,
                                    "Targeted UIA selector"
                                );
                            } else {
                                return Err(anyhow!(
                                    "Could not find UIA control matching selector '{sel}' in '{}'",
                                    tw.title
                                ));
                            }
                        }
                    }

                    if uia_selected_el.is_none() && has_explicit_xy {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                        screen_cursor_x = tw.rect.left + cursor_x;
                        screen_cursor_y = tw.rect.top + cursor_y;
                        let (hwnd_cx, hwnd_cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                        let pt = POINT { x: hwnd_cx, y: hwnd_cy };
                        let child_at_pt = unsafe { ChildWindowFromPointEx(hwnd, pt, CWP_SKIPINVISIBLE) };
                        if !child_at_pt.is_null() && child_at_pt != hwnd {
                            let child_cls = unsafe { window_class_name(child_at_pt) };
                            if matches!(
                                child_cls.to_ascii_lowercase().as_str(),
                                "richeditd2dpt" | "richedit50w" | "richedit20w" | "edit" | "scintilla" | "notepadtextbox"
                            ) {
                                eff_editor_hwnd = child_at_pt;
                                eff_editor_cls = child_cls;
                            }
                        }
                    } else if uia_selected_el.is_none() && editor_hwnd != hwnd {
                        let ed_cx = ((editor_rect.left + editor_rect.right) / 2).max(tw.rect.left + 20);
                        let ed_cy = ((editor_rect.top + editor_rect.bottom) / 2).max(tw.rect.top + 40);
                        screen_cursor_x = ed_cx;
                        screen_cursor_y = ed_cy;
                        cursor_x = (ed_cx - tw.rect.left).clamp(0, win_w - 1);
                        cursor_y = (ed_cy - tw.rect.top).clamp(0, win_h - 1);
                    } else if uia_selected_el.is_none()
                        && screen_cursor_x >= tw.rect.left
                        && screen_cursor_x < tw.rect.right
                        && screen_cursor_y >= tw.rect.top
                        && screen_cursor_y < tw.rect.bottom
                    {
                        cursor_x = (screen_cursor_x - tw.rect.left).clamp(0, win_w - 1);
                        cursor_y = (screen_cursor_y - tw.rect.top).clamp(0, win_h - 1);
                    } else if uia_selected_el.is_none() {
                        let ed_cx = ((editor_rect.left + editor_rect.right) / 2).max(tw.rect.left + 20);
                        let ed_cy = ((editor_rect.top + editor_rect.bottom) / 2).max(tw.rect.top + 40);
                        screen_cursor_x = ed_cx;
                        screen_cursor_y = ed_cy;
                        cursor_x = (ed_cx - tw.rect.left).clamp(0, win_w - 1);
                        cursor_y = (ed_cy - tw.rect.top).clamp(0, win_h - 1);
                    }

                    if let Some(n) = notifier {
                        n.emit_pre_action_move(
                            cursor_x,
                            cursor_y,
                            screen_cursor_x,
                            screen_cursor_y,
                            tw.rect.left,
                            tw.rect.top,
                            prev_cap_scale,
                            Some(&tw.title),
                        );
                        std::thread::sleep(Duration::from_millis(45));
                    }

                    let before_text = uia_selected_el
                        .as_ref()
                        .and_then(try_read_uia_element)
                        .unwrap_or_else(|| read_control_text(automation.as_ref(), hwnd, eff_editor_hwnd));
                    let before_norm = before_text.replace("\r\n", "\n").replace('\r', "\n");
                    let uia_target_text = if replace {
                        txt.to_string()
                    } else {
                        format!("{before_norm}{txt}")
                    };
                    let mut wrote_and_verified = false;
                    let mut after_text = String::new();

                    if let Some(ref sel_el) = uia_selected_el {
                        if let Ok(vp) = unsafe { sel_el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
                            let ro = unsafe { vp.CurrentIsReadOnly().map(|b| b.as_bool()).unwrap_or(true) };
                            if !ro {
                                let b = BSTR::from(uia_target_text.as_str());
                                if unsafe { vp.SetValue(&b) }.is_ok() {
                                    for wait_ms in [15u64, 30, 50] {
                                        std::thread::sleep(Duration::from_millis(wait_ms));
                                        after_text = try_read_uia_element(sel_el)
                                            .unwrap_or_else(|| read_control_text(automation.as_ref(), hwnd, eff_editor_hwnd));
                                        if verify_written_text(&after_text, &uia_target_text, true) {
                                            wrote_and_verified = true;
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if !wrote_and_verified && (!has_explicit_xy || eff_editor_hwnd != editor_hwnd || uia_selected_el.is_some()) {
                        if let Some(ref auto) = automation {
                            if try_uia_set_value(auto, hwnd, eff_editor_hwnd, &uia_target_text) {
                                for wait_ms in [15u64, 30, 50] {
                                    std::thread::sleep(Duration::from_millis(wait_ms));
                                    after_text = read_control_text(automation.as_ref(), hwnd, eff_editor_hwnd);
                                    if verify_written_text(&after_text, &uia_target_text, true) {
                                        wrote_and_verified = true;
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    if !wrote_and_verified
                        && (!has_explicit_xy || eff_editor_hwnd != editor_hwnd || editor_hwnd != hwnd)
                        && write_win32_bg_text(eff_editor_hwnd, &eff_editor_cls, txt, replace)
                    {
                        for wait_ms in [15u64, 30, 50] {
                            std::thread::sleep(Duration::from_millis(wait_ms));
                            after_text = read_control_text(automation.as_ref(), hwnd, eff_editor_hwnd);
                            if verify_written_text(&after_text, txt, replace) {
                                wrote_and_verified = true;
                                break;
                            }
                        }
                    }

                    if !wrote_and_verified && !isolated {
                        unsafe {
                            let prev_fg = GetForegroundWindow();
                            let cur_tid = GetCurrentThreadId();
                            let prev_tid = if !prev_fg.is_null() {
                                GetWindowThreadProcessId(prev_fg, ptr::null_mut())
                            } else {
                                0
                            };
                            let tgt_tid = GetWindowThreadProcessId(hwnd, ptr::null_mut());
                            let ed_tid = GetWindowThreadProcessId(eff_editor_hwnd, ptr::null_mut());
                            if prev_tid != 0 && prev_tid != cur_tid {
                                AttachThreadInput(cur_tid, prev_tid, 1);
                            }
                            if tgt_tid != 0 && tgt_tid != cur_tid {
                                AttachThreadInput(cur_tid, tgt_tid, 1);
                            }
                            if ed_tid != 0 && ed_tid != cur_tid && ed_tid != tgt_tid {
                                AttachThreadInput(cur_tid, ed_tid, 1);
                            }
                            if IsIconic(hwnd) != 0 {
                                ShowWindow(hwnd, SW_RESTORE);
                            }
                            let _ = BringWindowToTop(hwnd);
                            let fg_ok = SetForegroundWindow(hwnd);
                            let fg_err = if fg_ok == 0 {
                                Some(std::io::Error::last_os_error())
                            } else {
                                None
                            };
                            SetFocus(eff_editor_hwnd);
                            if !has_explicit_xy {
                                if let Some(ref auto) = automation {
                                    focus_uia_editor_descendant(auto, hwnd, eff_editor_hwnd);
                                }
                            }

                            let esc_start = crate::skydive_native::escape_press_count();
                            let has_fg = wait_until_foreground(hwnd, 180);
                            let send_res = if has_fg {
                                let clicked = if has_explicit_xy && use_real_mouse {
                                    send_real_mouse_move_and_action_smooth(
                                        screen_cursor_x,
                                        screen_cursor_y,
                                        "click",
                                        0,
                                        false,
                                        notifier,
                                        Some((tw.rect.left, tw.rect.top, prev_cap_scale, Some(&tw.title))),
                                        hwnd as isize,
                                        restore_cursor,
                                    )
                                } else {
                                    Ok(true)
                                };
                                match clicked {
                                    Err(e) => Err(e),
                                    Ok(false) => Err(anyhow!("Cancelled: steered before typing")),
                                    Ok(true) => {
                                        if abort_flag.is_some_and(|f| f.load(Ordering::Acquire)) {
                                            Err(anyhow!("Cancelled: abort requested before typing"))
                                        } else if crate::skydive_native::escape_press_count() != esc_start {
                                            Err(anyhow!("Cancelled: Escape pressed before typing"))
                                        } else if crate::skydive_native::is_user_mouse_button_down() {
                                            Err(anyhow!("Cancelled: user is dragging before typing"))
                                        } else if !crate::skydive_native::is_foreground_hwnd(hwnd as isize) {
                                            Err(anyhow!("target changed: focus or occlusion changed"))
                                        } else {
                                            let r = send_unicode_text_via_sendinput(txt, replace);
                                            if !(is_modern_gpu_or_browser_window(tw) && action == "type_text") {
                                                for wait_ms in [40u64, 45, 75, 100] {
                                                    std::thread::sleep(Duration::from_millis(wait_ms));
                                                    after_text = read_control_text(automation.as_ref(), hwnd, eff_editor_hwnd);
                                                    if after_text.is_empty() {
                                                        if let Ok(t) = crate::skydive_native::read_uia_text_at_rect(
                                                            hwnd as isize,
                                                            (
                                                                screen_cursor_x.saturating_sub(4),
                                                                screen_cursor_y.saturating_sub(4),
                                                                screen_cursor_x.saturating_add(4),
                                                                screen_cursor_y.saturating_add(4),
                                                            ),
                                                        ) {
                                                            after_text = t;
                                                        }
                                                    }
                                                    if verify_written_text(&after_text, txt, replace) {
                                                        break;
                                                    }
                                                }
                                            }
                                            r
                                        }
                                    }
                                }
                            } else if fg_err
                                .as_ref()
                                .is_some_and(|e| e.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32))
                            {
                                Err(anyhow!(
                                    "Activating target window '{}' blocked by Windows UIPI (ERROR_ACCESS_DENIED): target window appears elevated (Administrator) while Gemini Bots Studio is running non-elevated. Run Studio as Administrator or target a non-elevated window.",
                                    tw.title
                                ))
                            } else {
                                Err(anyhow!(
                                    "Could not safely activate target window '{}' without risking keystroke leakage into another app",
                                    tw.title
                                ))
                            };

                            let keep_focus = args
                                .get("keep_focus")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            if !keep_focus && !prev_fg.is_null() && prev_fg != hwnd && IsWindow(prev_fg) != 0 {
                                let _ = SetForegroundWindow(prev_fg);
                            }
                            if ed_tid != 0 && ed_tid != cur_tid && ed_tid != tgt_tid {
                                AttachThreadInput(cur_tid, ed_tid, 0);
                            }
                            if tgt_tid != 0 && tgt_tid != cur_tid {
                                AttachThreadInput(cur_tid, tgt_tid, 0);
                            }
                            if prev_tid != 0 && prev_tid != cur_tid {
                                AttachThreadInput(cur_tid, prev_tid, 0);
                            }
                            send_res?;
                        }
                        if is_modern_gpu_or_browser_window(tw) && action == "type_text" {
                            // Modern GPU/browser apps may not expose DOM text via Win32 UIA readback
                            wrote_and_verified = true;
                        } else {
                            wrote_and_verified = verify_written_text(&after_text, txt, replace);
                        }
                    }

                    verified_text = Some(after_text.chars().take(1200).collect());
                    verification_ok = Some(wrote_and_verified);
                    if !wrote_and_verified {
                        return Err(anyhow!(
                            "Text write verification failed on '{}' (control='{}'): readback remained '{}'. Will not falsely claim success.",
                            tw.title,
                            eff_editor_cls,
                            after_text.chars().take(120).collect::<String>()
                        ));
                    }
                    if selector_str.is_some() {
                        if let Some(cache_arc) = uia_cache {
                            let post_title = unsafe { window_title_text(hwnd) };
                            let rect_sig = (tw.rect.left, tw.rect.top, tw.rect.right, tw.rect.bottom);
                            if let Ok(mut c) = cache_arc.lock() {
                                c.update_title_preserving_bounds(hwnd as isize, &tw.title, &post_title, rect_sig);
                            }
                        }
                    }
                    log_summary = format!(
                        "Verified wrote {} chars into '{}' ({})",
                        txt.len(),
                        tw.title,
                        eff_editor_cls
                    );
                }
                "press_key" => {
                    cursor_action = "key".into();
                    let key_name = args.get("key").and_then(|v| v.as_str()).unwrap_or("");
                    let (vk, with_shift) = map_press_key_vk_with_shift(key_name)?;
                    if !isolated && (with_shift || editor_cls.eq_ignore_ascii_case("RichEditD2DPT") || is_modern_gpu_or_browser_window(tw)) {
                        let keep_focus = args.get("keep_focus").and_then(|v| v.as_bool()).unwrap_or(false);
                        if let Err(fg_err) = send_vk_with_focus_restore(automation.as_ref(), hwnd, editor_hwnd, vk, with_shift, keep_focus) {
                            let mut bg_applied = false;
                            if matches!(vk, 0x0D | 0x09 | 0x20 | 0x08) {
                                if let Some(ref auto) = automation {
                                    let before_norm = read_control_text(Some(auto), hwnd, editor_hwnd)
                                        .replace("\r\n", "\n")
                                        .replace('\r', "\n");
                                    let next_txt = match vk {
                                        0x0D => format!("{before_norm}\n"),
                                        0x09 => format!("{before_norm}\t"),
                                        0x20 => format!("{before_norm} "),
                                        0x08 => {
                                            let mut s = before_norm;
                                            s.pop();
                                            s
                                        }
                                        _ => before_norm,
                                    };
                                    if try_uia_set_value(auto, hwnd, editor_hwnd, &next_txt) {
                                        for wait_ms in [20u64, 40] {
                                            std::thread::sleep(Duration::from_millis(wait_ms));
                                            let after = read_control_text(Some(auto), hwnd, editor_hwnd);
                                            if verify_written_text(&after, &next_txt, true) {
                                                verified_text = Some(after.chars().take(1200).collect());
                                                verification_ok = Some(true);
                                                bg_applied = true;
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                            if !bg_applied {
                                return Err(fg_err);
                            }
                        }
                    } else {
                        unsafe {
                            if PostMessageW(editor_hwnd, WM_KEYDOWN, vk as WPARAM, 0) == 0
                                || PostMessageW(editor_hwnd, WM_KEYUP, vk as WPARAM, 0) == 0
                            {
                                return Err(format_win32_input_error("PostMessageW key press"));
                            }
                        }
                    }
                    log_summary = format!("Sent key '{key_name}' to '{}'", tw.title);
                }
                "scroll" => {
                    cursor_action = "scroll".into();
                    let delta_y = args
                        .get("delta_y")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(240)
                        .clamp(-2400, 2400);
                    if !has_explicit_xy {
                        cursor_x = (win_w / 2).max(10);
                        cursor_y = (win_h / 2).max(10);
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                    }
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    if let Some(n) = notifier {
                        n.emit_pre_action_move(
                            cursor_x,
                            cursor_y,
                            screen_cursor_x,
                            screen_cursor_y,
                            tw.rect.left,
                            tw.rect.top,
                            prev_cap_scale,
                            Some(&tw.title),
                        );
                        if !restore_cursor {
                            std::thread::sleep(Duration::from_millis(30));
                        }
                    }
                    let mut scrolled_ok = false;
                    if use_real_mouse {
                        if send_real_mouse_move_and_action_smooth(
                            screen_cursor_x,
                            screen_cursor_y,
                            "scroll",
                            delta_y as i32,
                            false,
                            notifier,
                            Some((tw.rect.left, tw.rect.top, prev_cap_scale, Some(&tw.title))),
                            hwnd as isize,
                            restore_cursor,
                        )
                        .is_ok_and(|did| did)
                        {
                            scrolled_ok = true;
                        }
                    }
                    if !scrolled_ok {
                        let target_scroll = if editor_hwnd != hwnd {
                            editor_hwnd
                        } else {
                            let (hwnd_cx, hwnd_cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                            let pt = POINT { x: hwnd_cx, y: hwnd_cy };
                            let child = unsafe { ChildWindowFromPointEx(hwnd, pt, CWP_SKIPINVISIBLE) };
                            if !child.is_null() { child } else { hwnd }
                        };
                        let wheel_delta = (-delta_y) as i16;
                        let wparam = (wheel_delta as u16 as usize) << 16;
                        let lparam = pack_lparam(screen_cursor_x, screen_cursor_y);
                        unsafe {
                            if PostMessageW(target_scroll, WM_MOUSEWHEEL_MSG, wparam, lparam) == 0 {
                                return Err(format_win32_input_error("PostMessageW WM_MOUSEWHEEL"));
                            }
                        }
                    }
                    if let Some(cache_arc) = uia_cache {
                        if let Ok(mut c) = cache_arc.lock() {
                            c.invalidate_hwnd(hwnd as isize);
                        }
                    }
                    log_summary = format!("Scrolled ({delta_y}) in '{}'", tw.title);
                }
                "drag" => {
                    cursor_action = "drag".into();
                    let from_obj = args.get("from").and_then(|v| v.as_object());
                    let to_obj = args.get("to").and_then(|v| v.as_object());
                    let from_sel = args
                        .get("from_selector")
                        .or_else(|| from_obj.and_then(|o| o.get("selector")))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let to_sel = args
                        .get("to_selector")
                        .or_else(|| to_obj.and_then(|o| o.get("selector")))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty());

                    let (sx1, sy1) = if let Some(sel) = from_sel {
                        let auto = automation
                            .as_ref()
                            .ok_or_else(|| anyhow!("UIA automation unavailable for from_selector"))?;
                        let (_, cx, cy, _, _) = resolve_uia_selector_with_cache(auto, tw, sel, uia_cache)
                            .ok_or_else(|| anyhow!("Could not find UIA control matching from_selector '{sel}'"))?;
                        (cx, cy)
                    } else if let (Some(rx), Some(ry)) = (
                        args.get("x1").or_else(|| from_obj.and_then(|o| o.get("x"))).and_then(|v| v.as_i64()),
                        args.get("y1").or_else(|| from_obj.and_then(|o| o.get("y"))).and_then(|v| v.as_i64()),
                    ) {
                        let ux = upscale_image_coord(rx as i32, prev_cap_scale).clamp(0, win_w - 1);
                        let uy = upscale_image_coord(ry as i32, prev_cap_scale).clamp(0, win_h - 1);
                        (tw.rect.left + ux, tw.rect.top + uy)
                    } else {
                        return Err(anyhow!("drag requires x1/y1, from, or from_selector"));
                    };

                    let (sx2, sy2) = if let Some(sel) = to_sel {
                        let auto = automation
                            .as_ref()
                            .ok_or_else(|| anyhow!("UIA automation unavailable for to_selector"))?;
                        let (_, cx, cy, _, _) = resolve_uia_selector_with_cache(auto, tw, sel, uia_cache)
                            .ok_or_else(|| anyhow!("Could not find UIA control matching to_selector '{sel}'"))?;
                        (cx, cy)
                    } else if let (Some(rx), Some(ry)) = (
                        args.get("x2").or_else(|| to_obj.and_then(|o| o.get("x"))).and_then(|v| v.as_i64()),
                        args.get("y2").or_else(|| to_obj.and_then(|o| o.get("y"))).and_then(|v| v.as_i64()),
                    ) {
                        let ux = upscale_image_coord(rx as i32, prev_cap_scale).clamp(0, win_w - 1);
                        let uy = upscale_image_coord(ry as i32, prev_cap_scale).clamp(0, win_h - 1);
                        (tw.rect.left + ux, tw.rect.top + uy)
                    } else {
                        return Err(anyhow!("drag requires x2/y2, to, or to_selector"));
                    };

                    cursor_x = (sx2 - tw.rect.left).clamp(0, win_w - 1);
                    cursor_y = (sy2 - tw.rect.top).clamp(0, win_h - 1);
                    screen_cursor_x = sx2;
                    screen_cursor_y = sy2;
                    let drag_steps = args.get("steps").and_then(|v| v.as_u64()).unwrap_or(8) as u32;
                    if let Some(n) = notifier {
                        n.emit_pre_action_move(
                            (sx1 - tw.rect.left).clamp(0, win_w - 1),
                            (sy1 - tw.rect.top).clamp(0, win_h - 1),
                            sx1,
                            sy1,
                            tw.rect.left,
                            tw.rect.top,
                            prev_cap_scale,
                            Some(&tw.title),
                        );
                    }
                    if use_real_mouse {
                        bring_window_foreground_with_attach(hwnd);
                        let _ = wait_until_foreground(hwnd, 180);
                        let allow_uipi_fallback = !isolated
                && args.get("real_mouse").and_then(|v| v.as_bool()) != Some(true)
                && args.get("window_title").is_none()
                && args.get("hwnd").is_none();
            let _ = send_real_mouse_drag(
                sx1,
                sy1,
                sx2,
                sy2,
                drag_steps,
                allow_uipi_fallback,
                abort_flag,
                notifier,
                Some((tw.rect.left, tw.rect.top, prev_cap_scale, Some(&tw.title))),
            )?;
                    } else {
                        let (c1x, c1y) = screen_to_client_point(hwnd, sx1, sy1);
                        let (c2x, c2y) = screen_to_client_point(hwnd, sx2, sy2);
                        let lp1 = pack_lparam(c1x, c1y);
                        let lp2 = pack_lparam(c2x, c2y);
                        unsafe {
                            let _ = PostMessageW(hwnd, WM_MOUSEMOVE, 0, lp1);
                            let _ = PostMessageW(hwnd, WM_LBUTTONDOWN, 1, lp1);
                            let _ = PostMessageW(hwnd, WM_MOUSEMOVE, 1, lp2);
                            let _ = PostMessageW(hwnd, WM_LBUTTONUP, 0, lp2);
                        }
                    }
                    if let Some(cache_arc) = uia_cache {
                        if let Ok(mut c) = cache_arc.lock() {
                            c.invalidate_hwnd(hwnd as isize);
                        }
                    }
                    log_summary = format!("Dragged ({sx1},{sy1}) -> ({sx2},{sy2}) in '{}'", tw.title);
                }
                "launch_app" | "attach_window" => {
                    if !has_explicit_xy {
                        cursor_x = (win_w / 2).max(10);
                        cursor_y = (win_h / 2).max(10);
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                    }
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    if let Some(ref auto) = automation {
                        let txt = read_control_text(Some(auto), hwnd, editor_hwnd);
                        if !txt.is_empty() {
                            verified_text = Some(txt.chars().take(1200).collect());
                        }
                    }
                    if action == "attach_window" {
                        log_summary = format!("Attached to '{}' ({})", tw.title, tw.class_name);
                    }
                }
                "snapshot" | "capture_screen" => {
                    if !has_explicit_xy {
                        cursor_x = (win_w / 2).max(10);
                        cursor_y = (win_h / 2).max(10);
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                    }
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    if let Some(ref auto) = automation {
                        let txt = read_control_text(Some(auto), hwnd, editor_hwnd);
                        if !txt.is_empty() {
                            verified_text = Some(txt.chars().take(1200).collect());
                        }
                    }
                    log_summary = format!("Captured snapshot of '{}'", tw.title);
                }
                other => {
                    return Err(anyhow!("Unsupported computer_use action: '{other}'"));
                }
            }
            if !skip_screenshot
                && matches!(
                    action,
                    "click" | "double_click" | "right_click" | "type_text" | "set_text" | "press_key" | "scroll"
                )
            {
                std::thread::sleep(Duration::from_millis(20));
            }
        } else if is_interactive_desktop_action(action) {
            return Err(anyhow!(
                "No visible desktop target window found for '{action}'. Launch or attach a window first."
            ));
        } else if !matches!(
            action,
            "launch_app" | "list_windows" | "snapshot" | "capture_screen" | "hotkey" | "wait_window"
        ) {
            return Err(anyhow!("Unsupported computer_use action: '{action}'"));
        }

        let (
            png_data_url,
            w_px,
            h_px,
            win_title,
            mx,
            my,
            mw,
            mh,
            mscale,
            cap_ox,
            cap_oy,
            cap_scale,
            tw_hwnd,
        ) = if let Some(ref tw) = target_win {
            let src_w = (tw.rect.right - tw.rect.left).max(160) as u32;
            let src_h = (tw.rect.bottom - tw.rect.top).max(120) as u32;
            cursor_x = cursor_x.clamp(0, src_w as i32 - 1);
            cursor_y = cursor_y.clamp(0, src_h as i32 - 1);
            let (mx, my, mw, mh, mscale) = get_monitor_for_hwnd(tw.hwnd);
            let (captured, out_w, out_h, sc_cx, sc_cy, cscale) =
                if skip_screenshot && action != "capture_screen" {
                    let sx = ((cursor_x as f64) * prev_cap_scale).round() as i32;
                    let sy = ((cursor_y as f64) * prev_cap_scale).round() as i32;
                    (None, src_w, src_h, sx, sy, prev_cap_scale)
                } else {
                    match unsafe { capture_window_png(tw.hwnd, &tw.rect, src_w, src_h, cursor_x, cursor_y, !isolated) } {
                        Ok((u, ow, oh, ncx, ncy, cs)) => (Some(u), ow, oh, ncx, ncy, cs),
                        Err(_) => (None, src_w, src_h, cursor_x, cursor_y, prev_cap_scale),
                    }
                };
            cursor_x = sc_cx;
            cursor_y = sc_cy;
            (
                captured,
                out_w,
                out_h,
                tw.title.clone(),
                mx,
                my,
                mw,
                mh,
                mscale,
                tw.rect.left,
                tw.rect.top,
                cscale,
                Some(tw.hwnd as isize),
            )
        } else if !isolated {
            if skip_screenshot && action != "capture_screen" {
                let (mx, my, mw, mh, mscale) = get_monitor_for_point(screen_cursor_x, screen_cursor_y);
                (
                    None,
                    mw,
                    mh,
                    "Windows Desktop (Ready)".into(),
                    mx,
                    my,
                    mw,
                    mh,
                    mscale,
                    mx,
                    my,
                    prev_cap_scale,
                    None,
                )
            } else {
                match capture_desktop_screen_impl(None, Some((screen_cursor_x, screen_cursor_y))) {
                    Ok(snap) => (
                        Some(snap.data_url),
                        snap.width,
                        snap.height,
                        snap.window_title,
                        snap.mon_x,
                        snap.mon_y,
                        snap.mon_width,
                        snap.mon_height,
                        snap.mon_scale,
                        snap.capture_origin_x,
                        snap.capture_origin_y,
                        snap.capture_scale,
                        None,
                    ),
                    Err(_) => (
                        None,
                        960,
                        540,
                        "Windows Desktop (Ready)".into(),
                        0,
                        0,
                        1920,
                        1080,
                        1.0,
                        0,
                        0,
                        1.0,
                        None,
                    ),
                }
            }
        } else {
            let (mx, my, mw, mh, mscale) = get_monitor_for_point(screen_cursor_x, screen_cursor_y);
            let w = 960u32;
            let h = 540u32;
            let img = if skip_screenshot && action != "capture_screen" {
                None
            } else {
                let mut blank = vec![0x18u8; (w * h * 4) as usize];
                for px in blank.chunks_exact_mut(4) {
                    px[0] = 0x16;
                    px[1] = 0x18;
                    px[2] = 0x1e;
                    px[3] = 0xff;
                }
                encode_rgba_with_cursor_to_png_data_url(&mut blank, w, h, cursor_x, cursor_y).ok()
            };
            (
                img,
                w,
                h,
                "Windows Desktop (Ready)".into(),
                mx,
                my,
                mw,
                mh,
                mscale,
                mx,
                my,
                1.0,
                None,
            )
        };

        let mut summary_parts = Vec::new();
        if let (Some(ref auto), Some(ref tw)) = (&automation, &target_win) {
            if !skip_screenshot
                || matches!(action, "snapshot" | "capture_screen" | "launch_app" | "attach_window")
            {
                let mut uia = String::new();
                if let Ok(fast_snap) = crate::skydive_native::snapshot_uia_tree_fast(tw.hwnd as isize, 60) {
                    if !fast_snap.markdown.trim().is_empty() {
                        uia = fast_snap.markdown.clone();
                        if let Some((refs_arc, md_arc)) = uia_fast_cache {
                            if let Ok(mut rg) = refs_arc.lock() {
                                *rg = fast_snap.elements;
                            }
                            if let Ok(mut mg) = md_arc.lock() {
                                *mg = fast_snap.markdown;
                            }
                        }
                    }
                }
                if uia.is_empty() {
                    uia = collect_uia_summary(auto, tw.hwnd);
                }
                if !uia.is_empty() {
                    summary_parts.push(format!("Controls in '{}':\n{}", tw.title, uia));
                }
            } else if let Some((_, md_arc)) = uia_fast_cache {
                if let Ok(cached_md) = md_arc.lock() {
                    if !cached_md.is_empty() {
                        summary_parts.push(format!("Cached controls in '{}':\n{}", tw.title, *cached_md));
                    }
                }
            }
        }
        if !wins.is_empty() {
            let list = wins
                .iter()
                .take(12)
                .map(|w| {
                    let min_tag = if unsafe { IsIconic(w.hwnd) != 0 } {
                        " [minimized]"
                    } else {
                        ""
                    };
                    format!(
                        "- {} [{} / {}] ({}x{}){}",
                        w.title,
                        w.process_name,
                        w.class_name,
                        w.rect.right - w.rect.left,
                        w.rect.bottom - w.rect.top,
                        min_tag
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            summary_parts.push(format!("Visible windows:\n{list}"));
        }
        let windows_summary = if summary_parts.is_empty() {
            "No visible desktop target window found. Call launch_app or attach_window.".into()
        } else {
            summary_parts.join("\n\n")
        };

        Ok(Win32Outcome {
            active: action != "close",
            hwnd: tw_hwnd,
            desktop_name,
            window_title: win_title,
            cursor_x,
            cursor_y,
            screen_cursor_x,
            screen_cursor_y,
            capture_origin_x: cap_ox,
            capture_origin_y: cap_oy,
            capture_scale: cap_scale,
            cursor_action,
            width: w_px,
            height: h_px,
            mon_x: mx,
            mon_y: my,
            mon_width: mw,
            mon_height: mh,
            mon_scale: mscale,
            png_data_url,
            windows_summary,
            log_summary,
            verified_text,
            verification_ok,
        })
    }

    unsafe fn capture_monitor_rect_png(
        mon_x: i32,
        mon_y: i32,
        mon_w: u32,
        mon_h: u32,
        cursor_pos: Option<(i32, i32)>,
    ) -> Result<(String, u32, u32, f64)> {
        let src_w = mon_w.max(1);
        let src_h = mon_h.max(1);
        let hdc_screen = GetDC(ptr::null_mut());
        if hdc_screen.is_null() {
            return Err(anyhow!("GetDC failed"));
        }
        let mem_dc = CreateCompatibleDC(hdc_screen);
        let bmp = CreateCompatibleBitmap(hdc_screen, src_w as i32, src_h as i32);
        let old = SelectObject(mem_dc, bmp);

        let _ = BitBlt(
            mem_dc,
            0,
            0,
            src_w as i32,
            src_h as i32,
            hdc_screen,
            mon_x,
            mon_y,
            SRCCOPY | CAPTUREBLT,
        );

        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = src_w as i32;
        bmi.bmiHeader.biHeight = -(src_h as i32);
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut rgba = vec![0u8; (src_w * src_h * 4) as usize];
        GetDIBits(
            mem_dc,
            bmp,
            0,
            src_h,
            rgba.as_mut_ptr() as *mut _,
            &mut bmi,
            DIB_RGB_COLORS,
        );

        for px in rgba.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }

        if is_frame_all_black_grid(&rgba, src_w, src_h) {
            let fg = GetForegroundWindow();
            if !fg.is_null() {
                let mut fg_rect: RECT = std::mem::zeroed();
                if GetWindowRect(fg, &mut fg_rect) != 0 {
                    let fg_dc = CreateCompatibleDC(hdc_screen);
                    let fg_bmp = CreateCompatibleBitmap(hdc_screen, src_w as i32, src_h as i32);
                    let fg_old = SelectObject(fg_dc, fg_bmp);
                    if PrintWindow(fg, fg_dc, PW_RENDERFULLCONTENT) != 0 {
                        let _ = BitBlt(
                            mem_dc,
                            (fg_rect.left - mon_x).max(0),
                            (fg_rect.top - mon_y).max(0),
                            (fg_rect.right - fg_rect.left).min(src_w as i32),
                            (fg_rect.bottom - fg_rect.top).min(src_h as i32),
                            fg_dc,
                            0,
                            0,
                            SRCCOPY,
                        );
                        GetDIBits(
                            mem_dc,
                            bmp,
                            0,
                            src_h,
                            rgba.as_mut_ptr() as *mut _,
                            &mut bmi,
                            DIB_RGB_COLORS,
                        );
                        for px in rgba.chunks_exact_mut(4) {
                            px.swap(0, 2);
                            px[3] = 255;
                        }
                    }
                    SelectObject(fg_dc, fg_old);
                    DeleteObject(fg_bmp);
                    DeleteDC(fg_dc);
                }
            }
        }

        SelectObject(mem_dc, old);
        DeleteObject(bmp);
        DeleteDC(mem_dc);
        ReleaseDC(ptr::null_mut(), hdc_screen);

        let (cx, cy) = match cursor_pos {
            Some((sx, sy)) => (sx - mon_x, sy - mon_y),
            None => (-1, -1),
        };

        // Smoothly downscale with Triangle filtering if wider than DEFAULT_CAPTURE_MAX_WIDTH
        let (mut out_rgba, out_w, out_h, cap_scale) =
            downscale_rgba_triangle_if_needed(rgba, src_w, src_h, DEFAULT_CAPTURE_MAX_WIDTH);
        let scx = if cx >= 0 { ((cx as f64) * cap_scale).round() as i32 } else { -1 };
        let scy = if cy >= 0 { ((cy as f64) * cap_scale).round() as i32 } else { -1 };
        let url = encode_rgba_with_cursor_to_png_data_url(&mut out_rgba, out_w, out_h, scx, scy)?;
        Ok((url, out_w, out_h, cap_scale))
    }

    unsafe fn capture_window_png(
        hwnd: HWND,
        rect: &RECT,
        src_w: u32,
        src_h: u32,
        cursor_x: i32,
        cursor_y: i32,
        allow_screen_bitblt_fallback: bool,
    ) -> Result<(String, u32, u32, i32, i32, f64)> {
        let hdc_screen = GetDC(ptr::null_mut());
        if hdc_screen.is_null() {
            return Err(anyhow!("GetDC failed"));
        }
        let mem_dc = CreateCompatibleDC(hdc_screen);
        let bmp = CreateCompatibleBitmap(hdc_screen, src_w as i32, src_h as i32);
        let old = SelectObject(mem_dc, bmp);

        let mut win_rect: RECT = std::mem::zeroed();
        let has_win_rect = GetWindowRect(hwnd, &mut win_rect) != 0;
        let full_w = if has_win_rect {
            (win_rect.right - win_rect.left).max(src_w as i32) as u32
        } else {
            src_w
        };
        let full_h = if has_win_rect {
            (win_rect.bottom - win_rect.top).max(src_h as i32) as u32
        } else {
            src_h
        };
        let crop_x = if has_win_rect { (rect.left - win_rect.left).max(0) } else { 0 };
        let crop_y = if has_win_rect { (rect.top - win_rect.top).max(0) } else { 0 };

        if (full_w != src_w || full_h != src_h) && (crop_x > 0 || crop_y > 0) {
            let pw_dc = CreateCompatibleDC(hdc_screen);
            let pw_bmp = CreateCompatibleBitmap(hdc_screen, full_w as i32, full_h as i32);
            let pw_old = SelectObject(pw_dc, pw_bmp);
            let _ = PrintWindow(hwnd, pw_dc, PW_RENDERFULLCONTENT);
            let _ = BitBlt(mem_dc, 0, 0, src_w as i32, src_h as i32, pw_dc, crop_x, crop_y, SRCCOPY);
            SelectObject(pw_dc, pw_old);
            DeleteObject(pw_bmp);
            DeleteDC(pw_dc);
        } else {
            let _ = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT);
        }

        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = src_w as i32;
        bmi.bmiHeader.biHeight = -(src_h as i32);
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut rgba = vec![0u8; (src_w * src_h * 4) as usize];
        GetDIBits(
            mem_dc,
            bmp,
            0,
            src_h,
            rgba.as_mut_ptr() as *mut _,
            &mut bmi,
            DIB_RGB_COLORS,
        );

        let all_black = is_frame_all_black_grid(&rgba, src_w, src_h);
        if all_black && allow_screen_bitblt_fallback {
            let _ = BitBlt(mem_dc, 0, 0, src_w as i32, src_h as i32, hdc_screen, rect.left, rect.top, SRCCOPY);
            GetDIBits(
                mem_dc,
                bmp,
                0,
                src_h,
                rgba.as_mut_ptr() as *mut _,
                &mut bmi,
                DIB_RGB_COLORS,
            );
        }

        for px in rgba.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }

        SelectObject(mem_dc, old);
        DeleteObject(bmp);
        DeleteDC(mem_dc);
        ReleaseDC(ptr::null_mut(), hdc_screen);

        let (mut out_rgba, out_w, out_h, cap_scale) =
            downscale_rgba_triangle_if_needed(rgba, src_w, src_h, DEFAULT_CAPTURE_MAX_WIDTH);
        let scx = if cursor_x >= 0 { ((cursor_x as f64) * cap_scale).round() as i32 } else { -1 };
        let scy = if cursor_y >= 0 { ((cursor_y as f64) * cap_scale).round() as i32 } else { -1 };
        let url = encode_rgba_with_cursor_to_png_data_url(&mut out_rgba, out_w, out_h, scx, scy)?;
        Ok((url, out_w, out_h, scx, scy, cap_scale))
    }

    pub(super) fn capture_fast_raw_rgba_impl(
        hwnd_opt: Option<isize>,
        cursor_pos: Option<(i32, i32)>,
    ) -> Result<(Vec<u8>, u32, u32, isize, String)> {
        ensure_per_monitor_dpi_aware();
        unsafe {
            let hdc_screen = GetDC(ptr::null_mut());
            if hdc_screen.is_null() {
                return Err(anyhow!("GetDC failed"));
            }

            if let Some(raw_h) = hwnd_opt {
                let hwnd = raw_h as HWND;
                if IsWindow(hwnd) != 0 && IsWindowVisible(hwnd) != 0 {
                    let mut rect: RECT = std::mem::zeroed();
                    if get_accurate_window_rect(hwnd, &mut rect) {
                        let w = (rect.right - rect.left).max(160) as u32;
                        let h = (rect.bottom - rect.top).max(120) as u32;
                        let title = window_title_text(hwnd);
                        let mem_dc = CreateCompatibleDC(hdc_screen);
                        let bmp = CreateCompatibleBitmap(hdc_screen, w as i32, h as i32);
                        let old = SelectObject(mem_dc, bmp);
                        let _ = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT);
                        let mut bmi: BITMAPINFO = std::mem::zeroed();
                        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
                        bmi.bmiHeader.biWidth = w as i32;
                        bmi.bmiHeader.biHeight = -(h as i32);
                        bmi.bmiHeader.biPlanes = 1;
                        bmi.bmiHeader.biBitCount = 32;
                        bmi.bmiHeader.biCompression = BI_RGB;
                        let mut rgba = vec![0u8; (w * h * 4) as usize];
                        GetDIBits(mem_dc, bmp, 0, h, rgba.as_mut_ptr() as *mut _, &mut bmi, DIB_RGB_COLORS);
                        if is_frame_all_black_grid(&rgba, w, h) {
                            let _ = BitBlt(mem_dc, 0, 0, w as i32, h as i32, hdc_screen, rect.left, rect.top, SRCCOPY);
                            GetDIBits(mem_dc, bmp, 0, h, rgba.as_mut_ptr() as *mut _, &mut bmi, DIB_RGB_COLORS);
                        }
                        for px in rgba.chunks_exact_mut(4) {
                            px.swap(0, 2);
                            px[3] = 255;
                        }
                        SelectObject(mem_dc, old);
                        DeleteObject(bmp);
                        DeleteDC(mem_dc);
                        ReleaseDC(ptr::null_mut(), hdc_screen);
                        return Ok((rgba, w, h, raw_h, title));
                    }
                }
            }

            let fg = GetForegroundWindow();
            let (mx, my, mw, mh, _) = match cursor_pos {
                Some((cx, cy)) => get_monitor_for_point(cx, cy),
                None => {
                    if !fg.is_null() {
                        get_monitor_for_hwnd(fg)
                    } else {
                        get_monitor_for_point(0, 0)
                    }
                }
            };
            let title = if !fg.is_null() {
                window_title_text(fg)
            } else {
                "Windows Desktop".into()
            };
            let src_w = mw.max(1);
            let src_h = mh.max(1);
            let mem_dc = CreateCompatibleDC(hdc_screen);
            let bmp = CreateCompatibleBitmap(hdc_screen, src_w as i32, src_h as i32);
            let old = SelectObject(mem_dc, bmp);
            let _ = BitBlt(
                mem_dc,
                0,
                0,
                src_w as i32,
                src_h as i32,
                hdc_screen,
                mx,
                my,
                SRCCOPY | CAPTUREBLT,
            );
            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = src_w as i32;
            bmi.bmiHeader.biHeight = -(src_h as i32);
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;
            let mut rgba = vec![0u8; (src_w * src_h * 4) as usize];
            GetDIBits(mem_dc, bmp, 0, src_h, rgba.as_mut_ptr() as *mut _, &mut bmi, DIB_RGB_COLORS);
            for px in rgba.chunks_exact_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }
            SelectObject(mem_dc, old);
            DeleteObject(bmp);
            DeleteDC(mem_dc);
            ReleaseDC(ptr::null_mut(), hdc_screen);
            Ok((rgba, src_w, src_h, fg as isize, title))
        }
    }

    pub(super) fn send_wheel_delta_at(screen_x: i32, screen_y: i32, delta_y: i32) -> Result<()> {
        send_real_mouse_move_and_action(screen_x, screen_y, "scroll", delta_y, true)
    }

    #[cfg(test)]
    pub fn test_in_proc_edit_write_and_readback(text: &str) -> Result<String> {
        use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WS_CHILD, WS_OVERLAPPEDWINDOW};
        unsafe {
            let hinst = ptr::null_mut();
            let cls = to_wide("EDIT");
            let empty = to_wide("");
            let parent_cls = to_wide("STATIC");
            let parent = CreateWindowExW(0, parent_cls.as_ptr(), empty.as_ptr(), WS_OVERLAPPEDWINDOW, 0, 0, 300, 120, ptr::null_mut(), ptr::null_mut(), hinst, ptr::null());
            if parent.is_null() {
                return Err(anyhow!("Failed to create parent test window"));
            }
            let edit = CreateWindowExW(0, cls.as_ptr(), empty.as_ptr(), WS_CHILD, 10, 10, 260, 40, parent, ptr::null_mut(), hinst, ptr::null());
            if edit.is_null() {
                DestroyWindow(parent);
                return Err(anyhow!("Failed to create EDIT control"));
            }
            let wrote = write_win32_bg_text(edit, "Edit", text, true);
            let readback = read_win32_wm_gettext(edit).unwrap_or_default();
            DestroyWindow(parent);
            if !wrote || !text_matches_readback(&readback, text) {
                return Err(anyhow!("Edit readback mismatch: '{readback}'"));
            }
            Ok(readback)
        }
    }

    #[cfg(test)]
    pub fn test_in_proc_edit_em_replacesel_readback(initial: &str, append: &str) -> Result<String> {
        use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WS_CHILD, WS_OVERLAPPEDWINDOW};
        const EM_SETSEL_MSG: u32 = 0x00B1;
        unsafe {
            let hinst = ptr::null_mut();
            let cls = to_wide("EDIT");
            let empty = to_wide("");
            let parent_cls = to_wide("STATIC");
            let parent = CreateWindowExW(0, parent_cls.as_ptr(), empty.as_ptr(), WS_OVERLAPPEDWINDOW, 0, 0, 300, 120, ptr::null_mut(), ptr::null_mut(), hinst, ptr::null());
            if parent.is_null() {
                return Err(anyhow!("Failed to create parent test window"));
            }
            let edit = CreateWindowExW(0, cls.as_ptr(), empty.as_ptr(), WS_CHILD, 10, 10, 260, 40, parent, ptr::null_mut(), hinst, ptr::null());
            if edit.is_null() {
                DestroyWindow(parent);
                return Err(anyhow!("Failed to create EDIT control"));
            }
            let wrote = write_win32_bg_text(edit, "Edit", initial, true);
            let mut sel_res = 0usize;
            let len_u16 = initial.encode_utf16().count();
            let _ = SendMessageTimeoutW(edit, EM_SETSEL_MSG, len_u16, len_u16 as isize, SMTO_ABORTIFHUNG, 400, &mut sel_res);
            let append_ok = write_win32_bg_text(edit, "Edit", append, false);
            let readback = read_win32_wm_gettext(edit).unwrap_or_default();
            DestroyWindow(parent);
            if !wrote || !append_ok {
                return Err(anyhow!("EM_REPLACESEL failed (wrote={wrote}, append_ok={append_ok}, readback='{readback}')"));
            }
            Ok(readback)
        }
    }

    #[cfg(test)]
    pub fn test_create_hidden_self_window_hwnd() -> isize {
        use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, WS_OVERLAPPEDWINDOW};
        unsafe {
            let cls = to_wide("STATIC");
            let empty = to_wide("");
            let hwnd = CreateWindowExW(
                0,
                cls.as_ptr(),
                empty.as_ptr(),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                320,
                240,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null(),
            );
            hwnd as isize
        }
    }

    #[cfg(test)]
    pub fn test_destroy_hwnd(hwnd: isize) {
        use windows_sys::Win32::UI::WindowsAndMessaging::DestroyWindow;
        if hwnd != 0 {
            unsafe {
                let _ = DestroyWindow(hwnd as HWND);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase_transitions_stay_blue_only_and_reset_active_on_idle_done_error() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        let plan_st = mgr.set_phase("planning", "blue", "Planning with Gemini 4", Some("Gemini"));
        assert!(plan_st.active);
        assert_eq!(plan_st.phase, "planning");
        assert_eq!(plan_st.glow_mode, "blue");

        // Even if caller passes "rainbow", glow_mode stays strictly "blue"
        let exec_st = mgr.set_phase("executing", "rainbow", "Executing step", Some("Gemini"));
        assert!(exec_st.active);
        assert_eq!(exec_st.phase, "executing");
        assert_eq!(exec_st.glow_mode, "blue");

        let ver_st = mgr.set_phase("verifying", "blue", "Verifying step", Some("Gemini"));
        assert!(ver_st.active);
        assert_eq!(ver_st.phase, "verifying");
        assert_eq!(ver_st.glow_mode, "blue");

        for term in ["idle", "done", "error"] {
            mgr.set_phase("executing", "blue", "Active", None);
            let term_st = mgr.set_phase(term, "blue", "Finished", None);
            assert!(!term_st.active, "active must reset to false on phase={term}");
            assert_eq!(term_st.phase, term);
            assert_eq!(term_st.glow_mode, "none");
        }

        assert!(text_matches_readback("Hello\r\nWorld", "Hello\nWorld"));
        assert!(text_matches_readback("Line 1\rLine 2", "Line 1\nLine 2"));
        assert!(!text_matches_readback("", "Expected text"));
    }

    #[cfg(windows)]
    #[test]
    fn win32_background_edit_write_verifies_exact_readback() {
        let res = win32_desktop::test_in_proc_edit_write_and_readback("Salom Gemini Bots v0.9.0!").unwrap();
        assert_eq!(res, "Salom Gemini Bots v0.9.0!");
        let em_res = win32_desktop::test_in_proc_edit_em_replacesel_readback("Hello", " World").unwrap();
        assert_eq!(em_res, "Hello World");
        assert!(win32_desktop::verify_written_text("", "", true));
        assert!(!win32_desktop::verify_written_text("leftover", "", true));
        assert!(win32_desktop::verify_written_text("Line 1\rLine 2\r", "Line 1\nLine 2", true));
        assert!(!win32_desktop::verify_written_text("Old Line\nNew Line", "New Line", true));
        assert!(!win32_desktop::verify_written_text("", "\n", true));
        assert!(win32_desktop::verify_written_text("First Line Appended", "Appended", false));
    }

    #[test]
    fn em_replacesel_and_wm_settext_return_handling_helper() {
        // WM_SETTEXT (replace=true) requires both SendMessageTimeoutW != 0 AND msg result != 0
        assert!(win32_text_send_succeeded(true, 1, 1));
        assert!(!win32_text_send_succeeded(true, 1, 0));
        assert!(!win32_text_send_succeeded(true, 0, 1));

        // EM_REPLACESEL (replace=false) returns void (0), so ok != 0 alone means success
        assert!(win32_text_send_succeeded(false, 1, 0));
        assert!(win32_text_send_succeeded(false, 1, 1));
        assert!(!win32_text_send_succeeded(false, 0, 0));
    }

    #[test]
    fn image_upscaling_roundtrip_for_displays_wider_than_1920px() {
        assert_eq!(upscale_image_coord(960, 1.0), 960);

        for src_w in [2560u32, 3440, 3840, 5120] {
            let capture_scale = 1920.0 / (src_w as f64);
            for &orig in &[120i32, 640, (src_w / 2) as i32, (src_w - 40) as i32] {
                let downscaled = ((orig as f64) * capture_scale).round() as i32;
                let upscaled = upscale_image_coord(downscaled, capture_scale);
                assert!(
                    (upscaled - orig).abs() <= 2,
                    "roundtrip drift too large for src_w={src_w}: orig={orig} down={downscaled} up={upscaled}"
                );
            }
        }

        // Exact 2x and 1.333x center checks
        assert_eq!(upscale_image_coord(960, 0.5), 1920);
        assert_eq!(upscale_image_coord(960, 1920.0 / 2560.0), 1280);

        // Rounded SendInput virtual screen normalization (including negative left monitor origin)
        assert_eq!(normalize_virtual_screen_coord(0, 0, 1920), 0);
        assert_eq!(normalize_virtual_screen_coord(1919, 0, 1920), 65535);
        assert_eq!(normalize_virtual_screen_coord(-1920, -1920, 3840), 0);
        assert_eq!(normalize_virtual_screen_coord(0, -1920, 3840), 32776);
        for width in [1366, 1920, 2560, 3840, 6016, 7680] {
            for x in 0..width {
                let absolute = normalize_virtual_screen_coord(x - 1920, -1920, width);
                assert_eq!((absolute * width) >> 16, x);
            }
        }
    }

    #[test]
    fn shortcut_case_keeps_shift_explicit_and_preserves_text_entry() {
        let resolve = |keys: &[&str]| {
            hotkey_virtual_keys(&keys.iter().map(|s| s.to_string()).collect::<Vec<_>>()).unwrap()
        };
        assert_eq!(resolve(&["Ctrl", "Z"]), vec![0x11, 0x5a]);
        assert_eq!(resolve(&["Ctrl", "Y"]), resolve(&["ctrl", "y"]));
        assert_eq!(resolve(&["Ctrl", "Shift", "Z"]), vec![0x11, 0x10, 0x5a]);
        assert_eq!(resolve(&["Shift", "A"]), vec![0x10, 0x41]);
        assert_eq!(resolve(&["A"]), vec![0x10, 0x41]);
        assert!(hotkey_virtual_keys(&[]).is_err());
    }

    #[test]
    fn press_key_full_map_and_unknown_key_error() {
        assert_eq!(map_press_key_vk("enter").unwrap(), 0x0D);
        assert_eq!(map_press_key_vk("Return").unwrap(), 0x0D);
        assert_eq!(map_press_key_vk("up").unwrap(), 0x26);
        assert_eq!(map_press_key_vk("down").unwrap(), 0x28);
        assert_eq!(map_press_key_vk("left").unwrap(), 0x25);
        assert_eq!(map_press_key_vk("right").unwrap(), 0x27);
        assert_eq!(map_press_key_vk("home").unwrap(), 0x24);
        assert_eq!(map_press_key_vk("end").unwrap(), 0x23);
        assert_eq!(map_press_key_vk("pageup").unwrap(), 0x21);
        assert_eq!(map_press_key_vk("pagedown").unwrap(), 0x22);
        assert_eq!(map_press_key_vk("insert").unwrap(), 0x2D);
        assert_eq!(map_press_key_vk("delete").unwrap(), 0x2E);
        assert_eq!(map_press_key_vk("del").unwrap(), 0x2E);
        for (i, name) in [
            "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(map_press_key_vk(name).unwrap(), 0x70 + i as u16);
        }
        assert_eq!(map_press_key_vk("a").unwrap(), b'A' as u16);
        assert_eq!(map_press_key_vk("5").unwrap(), b'5' as u16);

        #[cfg(windows)]
        {
            assert!(map_press_key_vk(".").is_ok());
            assert!(map_press_key_vk("/").is_ok());
            assert!(map_press_key_vk("-").is_ok());
        }

        // Unknown keys must return an explicit Err instead of mapping to VK_RETURN (0x0D)
        assert!(map_press_key_vk("unknown_phantom_key").is_err());
        assert!(map_press_key_vk("").is_err());
    }

    #[test]
    fn overlay_state_omits_screenshot_and_accessibility_and_notifies_listeners() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        let mut watch_rx = mgr.subscribe_overlay_watch();
        let mut bcast_rx = mgr.subscribe_overlay();

        mgr.update_state(|st| {
            st.active = true;
            st.phase = "executing".into();
            st.glow_mode = "blue".into();
            st.active_window_title = "Notepad".into();
            st.action_badge = "Clicking Save".into();
            st.active_bot_name = "Atlas".into();
            st.cursor_x = 120;
            st.cursor_y = 240;
            st.screen_cursor_x = 2040;
            st.screen_cursor_y = 240;
            st.capture_origin_x = 1920;
            st.capture_origin_y = 0;
            st.capture_scale = 0.75;
            st.cursor_action = "click".into();
            st.screenshot_data_url = Some("data:image/png;base64,HUGE_IMAGE_DATA".into());
            st.accessibility_summary = "Huge accessibility tree".into();
            st.verification_ok = Some(true);
        });

        let overlay = mgr.overlay_state();
        assert_eq!(overlay.target_window, "Notepad");
        assert_eq!(overlay.action_summary, "Clicking Save");
        assert_eq!(overlay.active_bot, "Atlas");
        assert_eq!(overlay.capture_origin_x, 1920);
        assert_eq!(overlay.capture_scale, 0.75);
        assert_eq!(overlay.cursor_action, "click");
        assert_eq!(overlay.verification_ok, Some(true));

        let serialized = serde_json::to_value(&overlay).unwrap();
        let obj = serialized.as_object().unwrap();
        assert!(!obj.contains_key("screenshot_data_url"));
        assert!(!obj.contains_key("accessibility_summary"));
        assert!(obj.contains_key("screen_cursor_x"));
        assert!(obj.contains_key("capture_origin_x"));
        assert!(obj.contains_key("capture_scale"));
        assert!(obj.contains_key("updated_at"));

        assert!(*watch_rx.borrow_and_update() >= 1);
        let bcast_msg = bcast_rx.try_recv().expect("broadcast notification");
        assert_eq!(bcast_msg.target_window, "Notepad");

        mgr.set_cursor(10, 20, 1930, 20, "move", None);
        assert!(*watch_rx.borrow_and_update() >= 2);
        let bcast_move = bcast_rx.try_recv().expect("cursor move broadcast");
        assert_eq!(bcast_move.cursor_action, "move");
        assert_eq!(bcast_move.screen_cursor_x, 1930);
    }

    #[test]
    fn black_frame_grid_check_samples_full_frame_and_browser_profile_args() {
        let w = 1920u32;
        let h = 1080u32;
        let mut pixels = vec![0u8; (w * h * 4) as usize];
        assert!(is_frame_all_black_grid(&pixels, w, h));

        // Leave the first 1,600 pixels completely black, paint a bright control at center-bottom
        let sample_y = ((11u32) * h / 16) as usize;
        let sample_x = ((9u32) * w / 16) as usize;
        let idx = (sample_y * w as usize + sample_x) * 4;
        pixels[idx] = 240;
        pixels[idx + 1] = 240;
        pixels[idx + 2] = 240;
        pixels[idx + 3] = 255;
        assert!(!is_frame_all_black_grid(&pixels, w, h));

        let cmd = build_browser_launch_args(
            Path::new(r"C:\Chrome\chrome.exe"),
            9222,
            Path::new(r"C:\Users\u\AppData\Local\Google\Chrome\User Data"),
            "https://example.com",
            Some("Profile 2"),
            Some(r"C:\Custom\chrome.exe"),
        );
        assert!(cmd.contains(r#""C:\Custom\chrome.exe""#));
        assert!(cmd.contains(r#"--profile-directory="Profile 2""#));
        assert!(cmd.contains("--remote-debugging-port=9222"));
        assert!(cmd.contains("--disable-blink-features=AutomationControlled"));
        assert!(!cmd.contains("--enable-automation"));
    }

    #[tokio::test]
    async fn close_action_resets_win32_state_preserving_visibility() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        mgr.set_visibility(false);
        mgr.set_phase("executing", "blue", "Working", Some("Atlas"));
        let closed = mgr.execute_action(&json!({ "mode": "win32_desktop", "action": "close" })).await.unwrap();
        assert!(!closed.active);
        assert_eq!(closed.phase, "idle");
        assert_eq!(closed.glow_mode, "none");
        assert!(!closed.visible_in_ui);
    }

    #[test]
    fn phase_and_glow_override_keeps_blue_only_and_honors_terminal_states() {
        let mut st = BotComputerState::default();
        assert_eq!(st.phase, "idle");
        assert_eq!(st.glow_mode, "none");
        assert!(!st.active);

        apply_phase_and_glow_override(
            &mut st,
            &json!({ "phase": "planning", "glow_mode": "blue" }),
            true,
        );
        assert!(st.active);
        assert_eq!(st.phase, "planning");
        assert_eq!(st.glow_mode, "blue");

        // Any active rainbow request is normalized to blue-only
        apply_phase_and_glow_override(
            &mut st,
            &json!({ "phase": "executing", "glow_mode": "rainbow" }),
            true,
        );
        assert!(st.active);
        assert_eq!(st.phase, "executing");
        assert_eq!(st.glow_mode, "blue");

        apply_phase_and_glow_override(&mut st, &json!({ "phase": "verifying" }), true);
        assert!(st.active);
        assert_eq!(st.phase, "verifying");
        assert_eq!(st.glow_mode, "blue");

        apply_phase_and_glow_override(&mut st, &json!({ "phase": "done" }), true);
        assert!(!st.active);
        assert_eq!(st.phase, "done");
        assert_eq!(st.glow_mode, "none");

        apply_phase_and_glow_override(&mut st, &json!({ "phase": "error" }), true);
        assert!(!st.active);
        assert_eq!(st.phase, "error");
        assert_eq!(st.glow_mode, "none");

        let mut idle_st = BotComputerState::default();
        apply_phase_and_glow_override(&mut idle_st, &json!({ "action": "list_windows" }), true);
        assert!(idle_st.active);
        assert_eq!(idle_st.phase, "executing");
        assert_eq!(idle_st.glow_mode, "blue");
    }

    #[test]
    fn app_discovery_ranking_and_browser_detection_work() {
        assert!(score_app_match("Roblox Player", "roblox") > score_app_match("Roblox Studio", "roblox"));
        assert!(score_app_match("Roblox Player", "roblox") > score_app_match("Other App", "roblox"));
        assert_eq!(score_app_match("Notepad", "notepad"), 1000);
        assert_eq!(score_app_match("Calculator", "roblox"), 0);

        #[cfg(windows)]
        {
            let apps = discover_installed_apps(Some("notepad"));
            assert!(apps.iter().any(|a| a.name.to_ascii_lowercase().contains("notepad")));
            let wins = get_visible_windows();
            assert!(wins.iter().all(|w| w.width > 0 && w.height > 0));
            let cap = capture_desktop_screen(None, Some((100, 100))).unwrap();
            assert!(cap.data_url.starts_with("data:image/png;base64,"));
            assert!(cap.mon_width > 0 && cap.mon_height > 0);
        }
    }

    #[cfg(windows)]
    #[test]
    fn win32_launch_flags_and_pid_tracking_protect_preexisting_windows() {
        let (flags, show_cmd, creation_flags) = win32_desktop::compute_launch_startup_flags(false);
        assert_eq!(flags, 0x0000_0001);
        assert_eq!(show_cmd, 1);
        assert_eq!(creation_flags, 0x0000_0200);

        let (iso_flags, iso_show, iso_creation) = win32_desktop::compute_launch_startup_flags(true);
        assert_eq!(iso_flags, 0);
        assert_eq!(iso_show, 0);
        assert_eq!(iso_creation, 0x0000_0200);

        let mut pids = vec![1001];
        let before_pids: std::collections::HashSet<u32> = [5555].into_iter().collect();
        assert!(!win32_desktop::record_new_launched_pid(&mut pids, &before_pids, false, 7777));
        assert!(!win32_desktop::record_new_launched_pid(&mut pids, &before_pids, true, 5555));
        assert!(!win32_desktop::record_new_launched_pid(&mut pids, &before_pids, true, 0));
        assert!(win32_desktop::record_new_launched_pid(&mut pids, &before_pids, true, 8888));
        assert!(!win32_desktop::record_new_launched_pid(&mut pids, &before_pids, true, 8888));
        assert_eq!(pids, vec![1001, 8888]);
    }

    #[cfg(windows)]
    #[test]
    fn win32_window_selection_prefers_saved_target_without_hijacking_preexisting() {
        let candidates = vec![(100isize, true), (200isize, true)];
        assert_eq!(
            win32_desktop::select_matching_window_idx(&candidates, "set_text", Some(200)),
            Some(1)
        );
        assert_eq!(
            win32_desktop::select_matching_window_idx(&candidates, "attach_window", Some(200)),
            Some(0)
        );
        assert_eq!(
            win32_desktop::select_matching_window_idx(&[], "attach_window", Some(200)),
            None
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn win32_input_actions_error_when_target_window_is_missing() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        for action in [
            "set_text",
            "type_text",
            "click",
            "double_click",
            "right_click",
            "press_key",
            "scroll",
            "move_cursor",
            "attach_window",
        ] {
            let err = mgr
                .execute_action(&json!({
                    "mode": "win32_desktop",
                    "action": action,
                    "window_title": "__NonExistentTargetWindow_DefectB_99999__",
                    "text": "should not silently succeed",
                    "key": "Return",
                    "x": 10,
                    "y": 10
                }))
                .await
                .unwrap_err();
            let msg = err.to_string();
            assert!(
                msg.contains("No visible desktop target window found"),
                "Unexpected error for {action}: {msg}"
            );
            assert!(msg.contains(action), "Error message must name action {action}: {msg}");

            let err_no_hwnd = mgr
                .execute_action(&json!({
                    "mode": "win32_desktop",
                    "action": action,
                    "text": "should not hijack desktop",
                    "key": "Return"
                }))
                .await
                .unwrap_err();
            assert!(
                err_no_hwnd
                    .to_string()
                    .contains("No visible desktop target window found"),
                "Unexpected no-hwnd error for {action}: {err_no_hwnd}"
            );
        }

        let listed = mgr
            .execute_action(&json!({
                "mode": "win32_desktop",
                "action": "list_windows",
                "phase": "planning",
                "glow_mode": "blue"
            }))
            .await
            .unwrap();
        assert_eq!(listed.phase, "planning");
        assert_eq!(listed.glow_mode, "blue");

        let exec_listed = mgr
            .execute_action(&json!({
                "mode": "win32_desktop",
                "action": "list_windows",
                "phase": "executing",
                "glow_mode": "rainbow"
            }))
            .await
            .unwrap();
        assert_eq!(exec_listed.phase, "executing");
        assert_eq!(exec_listed.glow_mode, "blue");
    }

    #[test]
    fn browser_viewport_coords_handle_dpi_zoom_and_scrollbars() {
        // 1) Normal 125% DPI, 100% browser zoom, WITH a 17px vertical scrollbar (css_vp_width < client_w)
        // Window at (100, 50), client area 100..1100 x 140..840 (top toolbar 90px -> viewport_top = 140, wait: client_top=140, client_bottom=840 -> client_h=700, inner_h=560 CSS @ 1.25 = 700px)
        let loc_scroll = CdpLocatedSelector {
            rel_x: 100.0,
            rel_y: 200.0,
            dpr: 1.25,
            vv_scale: 1.0,
            vv_offset_x: 0.0,
            vv_offset_y: 0.0,
            css_vp_width: 783.0, // 17px vertical scrollbar excluded
            css_vp_height: 543.0, // 17px horizontal scrollbar excluded
            inner_w: 800.0,
            inner_h: 560.0,
            label: "Submit".into(),
        };
        let (sx, sy, _, _, _, _) = compute_browser_viewport_screen_coords(
            92, 50, 100, 140, 1100, 840, 1.25, &loc_scroll,
        );
        // Must NOT shift right by 17*1.25 px or down by 17*1.25 px!
        assert_eq!(sx, 100 + 125);
        assert_eq!(sy, 140 + 250);

        // 2) 125% monitor DPI + 150% browser zoom (dpr = 1.875) + 80px Chrome top toolbar inside client rect
        // client_top=80, client_bottom=880 -> client_h=800; top chrome=80 -> viewport height=720px = 384 CSS px * 1.875
        let loc_zoom = CdpLocatedSelector {
            rel_x: 160.0,
            rel_y: 100.0,
            dpr: 1.875,
            vv_scale: 1.0,
            vv_offset_x: 0.0,
            vv_offset_y: 0.0,
            css_vp_width: 500.0,
            css_vp_height: 384.0,
            inner_w: 500.0,
            inner_h: 384.0,
            label: "Login".into(),
        };
        let (zx, zy, _, _, _, _) = compute_browser_viewport_screen_coords(
            0, 0, 8, 80, 1008, 880, 1.25, &loc_zoom,
        );
        assert_eq!(zx, 8 + (160.0 * 1.875f64).round() as i32);
        assert_eq!(zy, 160 + (100.0 * 1.875f64).round() as i32);

        // 3) 200% pinch zoom with visualViewport offset
        let loc_pinch = CdpLocatedSelector {
            rel_x: 250.0,
            rel_y: 180.0,
            dpr: 1.0,
            vv_scale: 2.0,
            vv_offset_x: 200.0,
            vv_offset_y: 150.0,
            css_vp_width: 500.0,
            css_vp_height: 350.0,
            inner_w: 1000.0,
            inner_h: 700.0,
            label: "PinchBtn".into(),
        };
        let (px, py, _, _, _, _) = compute_browser_viewport_screen_coords(
            0, 0, 0, 80, 1000, 780, 1.0, &loc_pinch,
        );
        assert_eq!(px, 100); // (250 - 200) * 2
        assert_eq!(py, 80 + 60); // (180 - 150) * 2
    }

    #[test]
    fn uia_coord_cache_hits_misses_and_invalidation_work() {
        let mut cache = UiaCoordCache::with_ttl(std::time::Duration::from_secs(30));
        let hwnd1: isize = 1001;
        let hwnd2: isize = 2002;
        let rect1 = (0, 0, 800, 600);

        // Initial miss
        assert!(cache.lookup(hwnd1, "Notepad", rect1, "Save").is_none());
        assert_eq!(cache.stats().misses, 1);

        // Degenerate 0x0 rect must not be inserted
        cache.insert(
            UiaCacheKey {
                hwnd: hwnd1,
                window_title: "Notepad".into(),
                window_rect_sig: rect1,
                selector: "Bad".into(),
            },
            UiaCachedEntry {
                cx: 0,
                cy: 0,
                bounding_rect: UiaBoundingRect {
                    left: 10,
                    top: 10,
                    right: 10,
                    bottom: 10,
                },
                matched_name: "Bad".into(),
                cached_at: std::time::Instant::now(),
            },
        );
        assert_eq!(cache.stats().entries, 0);

        // Valid insert + hit (case-insensitive trimmed selector)
        cache.insert(
            UiaCacheKey {
                hwnd: hwnd1,
                window_title: "Notepad".into(),
                window_rect_sig: rect1,
                selector: "  Save  ".into(),
            },
            UiaCachedEntry {
                cx: 150,
                cy: 220,
                bounding_rect: UiaBoundingRect {
                    left: 120,
                    top: 200,
                    right: 180,
                    bottom: 240,
                },
                matched_name: "Save".into(),
                cached_at: std::time::Instant::now(),
            },
        );
        cache.insert(
            UiaCacheKey {
                hwnd: hwnd2,
                window_title: "Calculator".into(),
                window_rect_sig: (100, 100, 500, 500),
                selector: "Equals".into(),
            },
            UiaCachedEntry {
                cx: 400,
                cy: 450,
                bounding_rect: UiaBoundingRect {
                    left: 380,
                    top: 430,
                    right: 420,
                    bottom: 470,
                },
                matched_name: "Equals".into(),
                cached_at: std::time::Instant::now(),
            },
        );

        let hit = cache.lookup(hwnd1, "Notepad", rect1, "save").unwrap();
        assert_eq!((hit.cx, hit.cy), (150, 220));
        assert_eq!(cache.stats().hits, 1);

        // Window title change on hwnd1 invalidates hwnd1 without affecting hwnd2
        assert!(cache.lookup(hwnd1, "Notepad - Edited", rect1, "save").is_none());
        assert!(cache.lookup(hwnd2, "Calculator", (100, 100, 500, 500), "equals").is_some());

        // Bounds change on hwnd2 invalidates hwnd2
        assert!(cache.lookup(hwnd2, "Calculator", (20, 100, 420, 500), "equals").is_none());

        // TTL expiry evicts stale entries
        let mut short_cache = UiaCoordCache::with_ttl(std::time::Duration::from_millis(1));
        short_cache.insert(
            UiaCacheKey {
                hwnd: hwnd1,
                window_title: "App".into(),
                window_rect_sig: rect1,
                selector: "btn".into(),
            },
            UiaCachedEntry {
                cx: 50,
                cy: 60,
                bounding_rect: UiaBoundingRect {
                    left: 30,
                    top: 40,
                    right: 70,
                    bottom: 80,
                },
                matched_name: "btn".into(),
                cached_at: std::time::Instant::now() - std::time::Duration::from_millis(20),
            },
        );
        assert!(short_cache.lookup(hwnd1, "App", rect1, "btn").is_none());
        assert_eq!(short_cache.stats().invalidations, 1);
    }

    #[tokio::test]
    async fn execute_batch_handles_stop_on_error_and_close_invalidation() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        {
            let mut c = mgr.uia_cache.lock().unwrap();
            c.insert(
                UiaCacheKey {
                    hwnd: 999,
                    window_title: "Fake".into(),
                    window_rect_sig: (0, 0, 400, 300),
                    selector: "ok".into(),
                },
                UiaCachedEntry {
                    cx: 50,
                    cy: 50,
                    bounding_rect: UiaBoundingRect {
                        left: 10,
                        top: 10,
                        right: 90,
                        bottom: 90,
                    },
                    matched_name: "OK".into(),
                    cached_at: std::time::Instant::now(),
                },
            );
        }
        assert_eq!(mgr.uia_cache_stats().entries, 1);

        // stop_on_error: true halts at wait_window timeout without running trailing step
        let stop_res = mgr
            .execute_batch(&json!({
                "stop_on_error": true,
                "actions": [
                    { "action": "discover_apps", "query": "notepad" },
                    { "action": "wait_window", "window_title": "__NonExistent_M1_Test_Window__", "timeout_ms": 80, "poll_ms": 25 },
                    { "action": "close" }
                ]
            }))
            .await
            .unwrap();
        assert!(!stop_res.ok);
        assert!(stop_res.stopped_on_error);
        assert_eq!(stop_res.total_steps, 3);
        assert_eq!(stop_res.completed_steps, 2);
        assert!(stop_res.steps[0].ok);
        assert!(!stop_res.steps[1].ok);
        // Cache should still hold entry because close did not run
        assert_eq!(mgr.uia_cache_stats().entries, 1);

        // stop_on_error: false continues to final `close` step which clears UIA cache
        let cont_res = mgr
            .execute_batch(&json!({
                "stop_on_error": false,
                "actions": [
                    { "action": "wait_window", "window_title": "__NonExistent_M1_Test_Window__", "timeout_ms": 60, "poll_ms": 25 },
                    { "action": "close" }
                ]
            }))
            .await
            .unwrap();
        assert!(!cont_res.ok);
        assert!(!cont_res.stopped_on_error);
        assert_eq!(cont_res.completed_steps, 2);
        assert!(!cont_res.steps[0].ok);
        assert!(cont_res.steps[1].ok);
        assert_eq!(mgr.uia_cache_stats().entries, 0);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn clipboard_write_and_read_roundtrip() {
        let _guard = crate::computer_use::CLIPBOARD_TEST_LOCK.lock().await;
        let sentinel = "GeminiBots_M1_Clipboard_Test_12345";
        write_windows_clipboard_text(sentinel).unwrap();
        let read_back = read_windows_clipboard_text(&[], true).unwrap();
        assert_eq!(read_back, sentinel);
    }

    #[test]
    fn region_snip_validates_bounds_and_captures_exact_dimensions() {
        assert!(validate_capture_region(&CaptureRegion {
            x: 0,
            y: 0,
            width: 0,
            height: 100
        })
        .is_err());
        assert!(validate_capture_region(&CaptureRegion {
            x: 0,
            y: 0,
            width: 16385,
            height: 100
        })
        .is_err());

        #[cfg(windows)]
        {
            let res = capture_desktop_region(CaptureRegion {
                x: 10,
                y: 10,
                width: 120,
                height: 80,
            })
            .unwrap();
            assert_eq!(res.width, 120);
            assert_eq!(res.height, 80);
            let b64 = res.data_url.strip_prefix("data:image/png;base64,").unwrap();
            let png_bytes = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
            assert_eq!(&png_bytes[0..8], b"\x89PNG\r\n\x1a\n");
            let ihdr_w = u32::from_be_bytes([png_bytes[16], png_bytes[17], png_bytes[18], png_bytes[19]]);
            let ihdr_h = u32::from_be_bytes([png_bytes[20], png_bytes[21], png_bytes[22], png_bytes[23]]);
            assert_eq!((ihdr_w, ihdr_h), (120, 80));
        }
    }

    #[cfg(windows)]
    #[test]
    fn resolve_chrome_launch_preserves_profile_and_avoids_no_profile_trap() {
        let tmp = tempfile::tempdir().unwrap();
        let fake_chrome_root = tmp.path().join("Google").join("Chrome").join("User Data");
        std::fs::create_dir_all(fake_chrome_root.join("Profile 1")).unwrap();
        std::fs::create_dir_all(fake_chrome_root.join("Default")).unwrap();
        std::fs::write(
            fake_chrome_root.join("Local State"),
            r#"{"profile":{"last_used":"Profile 1"}}"#,
        )
        .unwrap();

        // (a) Existing Profile 1 emits --profile-directory="Profile 1" and NO --user-data-dir=
        let (default_cmd, is_shell) =
            win32_desktop::resolve_allowed_app_candidates_with_profile_in_root(
                "chrome",
                Some("https://example.com"),
                Some(fake_chrome_root.to_str().unwrap()),
                Some("Profile 1"),
                None,
                Some(&fake_chrome_root),
            )
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        assert!(!is_shell);
        assert!(default_cmd.contains("--profile-directory=\"Profile 1\""));
        assert!(!default_cmd.contains("--user-data-dir="));
        assert!(default_cmd.contains("\"https://example.com\""));

        // (b) Missing Profile 99 falls back safely to Local State last_used (Profile 1)
        let (missing_last_used_cmd, _) =
            win32_desktop::resolve_allowed_app_candidates_with_profile_in_root(
                "chrome",
                Some("https://example.com"),
                Some(fake_chrome_root.to_str().unwrap()),
                Some("Profile 99"),
                None,
                Some(&fake_chrome_root),
            )
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        assert!(!missing_last_used_cmd.contains("Profile 99"));
        assert!(missing_last_used_cmd.contains("--profile-directory=\"Profile 1\""));
        assert!(!missing_last_used_cmd.contains("--user-data-dir="));

        // (b2) Missing Profile 99 with stale last_used falls back safely to Default
        let tmp_def = tempfile::tempdir().unwrap();
        let def_chrome_root = tmp_def.path().join("Google").join("Chrome").join("User Data");
        std::fs::create_dir_all(def_chrome_root.join("Default")).unwrap();
        std::fs::write(
            def_chrome_root.join("Local State"),
            r#"{"profile":{"last_used":"Profile 77"}}"#,
        )
        .unwrap();
        let (missing_def_cmd, _) =
            win32_desktop::resolve_allowed_app_candidates_with_profile_in_root(
                "chrome",
                Some("https://example.com"),
                Some(def_chrome_root.to_str().unwrap()),
                Some("Profile 99"),
                None,
                Some(&def_chrome_root),
            )
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        assert!(!missing_def_cmd.contains("Profile 99"));
        assert!(missing_def_cmd.contains("--profile-directory=\"Default\""));
        assert!(!missing_def_cmd.contains("--user-data-dir="));

        // (c) Isolated Studio clone emits --user-data-dir= + --profile-directory="Default"
        let clone_root = tmp.path().join("GeminiBots").join("browser-profiles").join("prof_clone_1");
        std::fs::create_dir_all(clone_root.join("Default")).unwrap();
        let (studio_copy_cmd, _) =
            win32_desktop::resolve_allowed_app_candidates_with_profile_in_root(
                "chrome",
                Some("https://example.com"),
                Some(clone_root.to_str().unwrap()),
                Some("Default"),
                None,
                Some(&fake_chrome_root),
            )
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        assert!(studio_copy_cmd.contains("--user-data-dir="));
        assert!(studio_copy_cmd.contains("--profile-directory=\"Default\""));

        let (plain_chrome_cmd, _) = win32_desktop::resolve_allowed_app_command(
            "chrome",
            Some("https://example.com"),
        )
        .unwrap();
        assert!(!plain_chrome_cmd.contains("--user-data-dir="));
        assert!(plain_chrome_cmd.contains("\"https://example.com\""));
    }

    #[test]
    fn restore_plan_and_cmdline_quoting_preserve_window_state() {
        // Minimized normal window -> SW_RESTORE, restores_maximized = false
        let normal_min = plan_window_restore(true, true, 0, 2);
        assert_eq!(normal_min.show_cmd, Some(9));
        assert!(!normal_min.restores_maximized);

        // Minimized maximized window (WPF_RESTORETOMAXIMIZED=2) -> SW_RESTORE, preserves maximized
        let max_min = plan_window_restore(true, true, 2, 2);
        assert_eq!(max_min.show_cmd, Some(9));
        assert!(max_min.restores_maximized);

        // Already visible maximized window -> no ShowWindow call, preserves maximized
        let max_vis = plan_window_restore(false, true, 0, 3);
        assert_eq!(max_vis.show_cmd, None);
        assert!(max_vis.restores_maximized);

        // Hidden non-iconic window -> SW_SHOW (5), never SW_MINIMIZE/SW_MAXIMIZE
        let hidden = plan_window_restore(false, false, 0, 1);
        assert_eq!(hidden.show_cmd, Some(5));
        assert!(!hidden.restores_maximized);

        // MSVC CommandLineToArgvW quoting
        assert_eq!(
            format_win32_command_line(
                r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                &["--profile-directory=Profile 1", "--no-first-run", "https://example.com"]
            ),
            r#""C:\Program Files\Google\Chrome\Application\chrome.exe" "--profile-directory=Profile 1" --no-first-run https://example.com"#
        );
        assert_eq!(quote_win32_arg(""), "\"\"");
        assert_eq!(quote_win32_arg(r"C:\dir\"), r"C:\dir\");
        assert_eq!(quote_win32_arg(r"C:\dir with space\"), r#""C:\dir with space\\""#);
        assert_eq!(quote_win32_arg(r#"a"b"#), r#""a\"b""#);
        assert!(launch_visible_executable("   ", &[]).is_err());
        assert!(restore_and_activate_window(0) == false);
    }

    #[test]
    fn chrome_launch_window_selection_prefers_non_iconic_main_over_helpers() {
        let mk = |class_name: &str, title: &str, w: i32, h: i32, vis: bool, iconic: bool, new: bool, spawned: bool| {
            LaunchWindowCandidate {
                title: title.to_string(),
                class_name: class_name.to_string(),
                width: w,
                height: h,
                is_visible: vis,
                is_iconic: iconic,
                is_new: new,
                matches_spawned_pid: spawned,
                matches_query: true,
                was_before_iconic: false,
            }
        };
        let cands = vec![
            mk("Chrome_WidgetWin_1", "Google Chrome", 0, 0, false, false, true, true),      // hidden 0x0
            mk("Chrome_WidgetWin_1", "Google Chrome", 120, 40, true, false, true, true),    // tiny helper
            mk("Chrome_WidgetWin_0", "Helper", 1280, 720, true, false, true, true),         // message/helper class
            mk("Chrome_WidgetWin_1", "Google Chrome", 160, 28, true, true, true, true),     // iconic
            mk("Chrome_WidgetWin_1", "New Tab - Google Chrome", 1280, 800, true, false, true, false), // real non-iconic
        ];
        assert_eq!(select_best_launch_window_idx(&cands, "chrome"), Some(4));

        // When only hidden/tiny helpers exist, return None so polling keeps waiting
        let only_helpers = vec![cands[0].clone(), cands[1].clone(), cands[2].clone()];
        assert_eq!(select_best_launch_window_idx(&only_helpers, "chrome"), None);

        // Iconic real window is still chosen only when no non-iconic usable window exists
        let only_iconic = vec![cands[0].clone(), cands[1].clone(), cands[3].clone()];
        assert_eq!(select_best_launch_window_idx(&only_iconic, "chrome"), Some(2));
    }

    #[test]
    fn high_dpi_cdp_viewport_coords_divide_by_device_pixel_ratio() {
        // 1920x1200 physical window on 150% DPI -> outer CSS 1280x800, inner CSS 1264x710
        // border_x = (1280 - 1264)/2 = 8, top_chrome = 800 - 710 - 8 = 82
        // Physical center (960, 600) captured at scale 0.75 => (720, 450) in image space
        // 720 / 0.75 = 960 physical px; 960 / 1.5 dpr = 640 CSS px; vx = 640 - 8 = 632
        // 450 / 0.75 = 600 physical px; 600 / 1.5 dpr = 400 CSS px; vy = 400 - 82 = 318
        let (vx, vy) = compute_cdp_viewport_coords(720, 450, 0.75, 1280.0, 1264.0, 800.0, 710.0, 1.5).unwrap();
        assert!((vx - 632.0).abs() < 1e-6);
        assert!((vy - 318.0).abs() < 1e-6);

        // Toolbar click (e.g., y_raw=15 => 20px physical / 1.5 = 13.3 CSS < top_chrome 82) returns None
        assert!(compute_cdp_viewport_coords(300, 15, 0.75, 1280.0, 1264.0, 800.0, 710.0, 1.5).is_none());

        // Direct CDP viewport coordinates do NOT subtract chrome border/toolbar offsets
        let (dvx, dvy) = compute_cdp_direct_viewport_coords(640, 360, 1.0, 1280, 720, 1280.0, 720.0, 1.0).unwrap();
        assert!((dvx - 640.0).abs() < 1e-6);
        assert!((dvy - 360.0).abs() < 1e-6);

        // HiDPI DPR without image dims falls back to / dpr without toolbar subtraction
        let (hvx, hvy) = compute_cdp_direct_viewport_coords(900, 300, 1.0, 0, 0, 1280.0, 800.0, 1.5).unwrap();
        assert!((hvx - 600.0).abs() < 1e-6);
        assert!((hvy - 200.0).abs() < 1e-6);
    }

    #[cfg(windows)]
    #[test]
    fn triangle_downscale_and_extended_vk_flags() {
        let small = vec![255u8; 800 * 600 * 4];
        let (out_s, w_s, h_s, scale_s) = win32_desktop::downscale_rgba_triangle_if_needed(small, 800, 600, 1600);
        assert_eq!((w_s, h_s), (800, 600));
        assert!((scale_s - 1.0).abs() < 1e-6);
        assert_eq!(out_s.len(), 800 * 600 * 4);

        let large = vec![128u8; 3200 * 1800 * 4];
        let (out_l, w_l, h_l, scale_l) = win32_desktop::downscale_rgba_triangle_if_needed(large, 3200, 1800, 1600);
        assert_eq!((w_l, h_l), (1600, 900));
        assert!((scale_l - 0.5).abs() < 1e-6);
        assert_eq!(out_l.len(), 1600 * 900 * 4);

        let arrow_in = win32_desktop::make_vk_input(0x28, false);
        let letter_in = win32_desktop::make_vk_input(0x41, false);
        unsafe {
            assert_ne!(arrow_in.Anonymous.ki.dwFlags & 0x0001, 0);
            assert_eq!(letter_in.Anonymous.ki.dwFlags & 0x0001, 0);
            assert_eq!(
                arrow_in.Anonymous.ki.dwExtraInfo,
                crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG
            );
            assert_eq!(
                letter_in.Anonymous.ki.dwExtraInfo,
                crate::skydive_native::SKYDIVE_INPUT_EVENT_TAG
            );
        }
    }

    #[test]
    fn skydive_luma_diff_takeover_and_annotations_work() {
        let mut img_a = vec![0u8; 64 * 64 * 4];
        for px in img_a.chunks_exact_mut(4) {
            px[0] = 40;
            px[1] = 80;
            px[2] = 120;
            px[3] = 255;
        }
        let grid_a = compute_luma_grid_16x16_rgba(&img_a, 64, 64);
        assert!(compute_frame_luma_diff(&grid_a, &grid_a) < 1e-6);

        let mut img_b = img_a.clone();
        for px in img_b.chunks_exact_mut(4) {
            px[0] = 240;
            px[1] = 240;
            px[2] = 240;
        }
        let grid_b = compute_luma_grid_16x16_rgba(&img_b, 64, 64);
        assert!(compute_frame_luma_diff(&grid_a, &grid_b) > 0.5);

        assert!(!detect_physical_mouse_takeover((500, 500), (520, 520), 48));
        assert!(detect_physical_mouse_takeover((500, 500), (620, 500), 48));

        let mgr = BotDesktopManager::new(PathBuf::from("."));
        let st = mgr.set_annotations(vec![AnnotationShape {
            kind: "circle".into(),
            x: 120,
            y: 220,
            width: 80,
            height: 80,
            x2: 0,
            y2: 0,
            label: "Click Save".into(),
            color: "#00f0ff".into(),
            ttl_ms: 3000,
            created_at_ms: 0,
            step_number: None,
        }]);
        assert_eq!(st.annotations.len(), 1);
        assert_eq!(mgr.overlay_state().annotations[0].label, "Click Save");
        let st2 = mgr.set_cursor_speed("guided");
        assert_eq!(st2.cursor_speed, "guided");
        assert_eq!(mgr.clear_annotations().annotations.len(), 0);
    }

    #[test]
    fn skydive_48x30_luma_jpeg_reflex_and_voice_onset_work() {
        let mut rgba = vec![0u8; 1600 * 900 * 4];
        for y in 0..900usize {
            for x in 0..1600usize {
                let idx = (y * 1600 + x) * 4;
                rgba[idx] = ((x * 255) / 1600) as u8;
                rgba[idx + 1] = ((y * 255) / 900) as u8;
                rgba[idx + 2] = (((x + y) * 127) / 2500) as u8;
                rgba[idx + 3] = 255;
            }
        }
        let g1 = compute_luma_grid_48x30_rgba(&rgba, 1600, 900);
        assert_eq!(g1.len(), 48 * 30);
        assert!(compute_grid_diff(&g1, &g1) < 1e-6);

        // Localized paint around center
        let mut g2 = g1.clone();
        g2[15 * 48 + 24] = 255;
        assert!(compute_localized_target_diff(&g1, &g2, 48, 30, 0.5, 0.5, 2) > 0.01);
        assert!(compute_localized_target_diff(&g1, &g2, 48, 30, 0.02, 0.02, 2) < 1e-6);

        let started = std::time::Instant::now();
        let (jpeg_url, ow, oh, jpeg_len) = encode_rgba_to_skydive_jpeg_data_url(&rgba, 1600, 900, 1280, 68).unwrap();
        let elapsed_ms = started.elapsed().as_millis();
        assert!(jpeg_url.starts_with("data:image/jpeg;base64,"));
        assert_eq!((ow, oh), (1280, 720));
        assert!(jpeg_len < 100_000, "Skydive JPEG must stay compact, got {jpeg_len}");
        let max_ms = if cfg!(debug_assertions) { 1200 } else { 150 };
        assert!(elapsed_ms < max_ms, "JPEG encode unexpectedly slow: {elapsed_ms}ms (limit {max_ms}ms)");

        assert!(parse_local_skydive_reflex_command("keep scrolling").is_some());
        assert!(parse_local_skydive_reflex_command("stop scrolling").is_some());
        assert!(parse_local_skydive_reflex_command("to'xta").is_some());
        assert!(parse_local_skydive_reflex_command("pastga tush").is_some());
        assert!(parse_local_skydive_reflex_command("вниз").is_some());
        assert!(parse_local_skydive_reflex_command("press enter").is_some());
        assert!(parse_local_skydive_reflex_command("open calculator").is_some());
        let torch = parse_local_skydive_reflex_command("fonarni yoq").unwrap();
        assert_eq!(torch["reflex_target"], "phone");
        assert_eq!(torch["action"], "torch");
        assert_eq!(torch["enabled"], true);
        let bat = parse_local_skydive_reflex_command("telefon zaryadi").unwrap();
        assert_eq!(bat["reflex_target"], "phone");
        assert_eq!(bat["op"], "status");
        assert!(parse_local_skydive_reflex_command("open chrome and search weather").is_none());

        let mgr = BotDesktopManager::new(PathBuf::from("."));
        let st_hold = mgr.notify_voice_onset(1200);
        assert!(st_hold.voice_hold_active);
        assert!(mgr.is_voice_hold_active());
        assert!(!st_hold.gliding);
    }

    #[tokio::test]
    async fn takeover_pause_lock_disabled_and_abort_still_blocks_mutating_actions() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        mgr.update_state(|s| {
            s.active = true;
            s.paused_by_user_takeover = true;
            s.phase = "paused".into();
        });
        assert!(!mgr.is_paused_by_takeover());
        assert!(mgr.check_physical_takeover().is_none());

        let resumed = mgr.resume_from_takeover();
        assert!(!resumed.paused_by_user_takeover);
        assert!(mgr.check_physical_takeover().is_none());

        // Stop/abort flag still blocks mutating desktop actions cleanly.
        mgr.set_abort_requested(true);
        for act in ["click", "type_text", "set_text", "drag", "launch_app"] {
            let err = mgr
                .execute_action(&json!({ "action": act }))
                .await
                .unwrap_err()
                .to_string();
            assert!(
                err.to_lowercase().contains("abort"),
                "Action '{act}' bypassed abort flag: {err}"
            );
        }
        let batch = mgr
            .execute_batch(&json!({ "actions": [{ "action": "click" }, { "action": "type_text", "text": "hi" }] }))
            .await
            .unwrap();
        assert!(!batch.ok);
        assert!(batch.stopped_on_error);
        assert_eq!(batch.steps[0].action, "aborted");
    }

    #[test]
    fn cursor_speed_scale_verification_and_uipi_helpers_work() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        assert_eq!(mgr.set_cursor_speed("deliberate").cursor_speed, "deliberate");
        assert_eq!(mgr.set_cursor_speed("default").cursor_speed, "guided");
        assert_eq!(mgr.set_cursor_speed("guided").cursor_speed, "guided");
        assert_eq!(mgr.set_cursor_speed("fastest").cursor_speed, "instant");
        assert_eq!(mgr.set_cursor_speed("instant").cursor_speed, "instant");

        // Scale conversion: 1600px physical captured at 1280px => 0.8
        let sc = compute_frame_capture_scale(1280, 1600);
        assert!((sc - 0.8).abs() < 1e-9);
        assert_eq!(upscale_image_coord(640, sc), 800);
        assert!((compute_frame_capture_scale(1280, 0) - 1.0).abs() < 1e-9);

        // Post-action verification classification
        assert_eq!(evaluate_post_action_verification(0.0, false, false, true), (true, "uia", "verified_uia_change"));
        assert_eq!(evaluate_post_action_verification(0.0, true, false, false), (true, "window_change", "verified_window_change"));
        assert_eq!(evaluate_post_action_verification(0.008, false, false, false), (true, "luma_diff", "verified_visual_change"));
        assert_eq!(evaluate_post_action_verification(0.0079, false, false, false), (false, "luma_diff", "no_visual_change"));

        assert!(is_uipi_error_message(UIPI_BLOCKED_MSG));
        assert!(is_uipi_error_message("ERROR_ACCESS_DENIED"));
        assert!(!is_uipi_error_message("Timeout waiting for window"));
    }

    #[tokio::test]
    async fn close_session_clears_uia_refs_and_since_seq_dedupes_and_abort_blocks() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        mgr.store_uia_refs(
            vec![crate::skydive_native::UiaElementRef {
                ref_id: "@e1".into(),
                control_type: "Button".into(),
                name: "OK".into(),
                automation_id: "ok".into(),
                value: String::new(),
                is_password: false,
                enabled: true,
                left: 10,
                top: 10,
                right: 90,
                bottom: 40,
                center_x: 50,
                center_y: 25,
            }],
            "- [@e1] Button \"OK\" (50,25)".into(),
        );
        assert_eq!(mgr.get_uia_refs().len(), 1);
        assert!(!mgr.get_uia_markdown().is_empty());

        // Seed frame ring with seq=7 and verify passive since_seq=7 returns Ok(None) without touching idle timer
        mgr.skydive.last_activity_ms.store(1234, Ordering::SeqCst);
        mgr.skydive.frame_seq.store(7, Ordering::SeqCst);
        mgr.skydive.ring.lock().unwrap().push_back(SkydiveFrameSnapshot {
            data_url: "data:image/jpeg;base64,AA==".into(),
            width: 1280,
            height: 720,
            jpeg_bytes: 2,
            luma_diff: 0.5,
            frame_changed: true,
            window_title: "Test".into(),
            hwnd: 42,
            captured_at: "2026-12-20T00:00:00Z".into(),
            frame_seq: 7,
            origin_x: 0,
            origin_y: 0,
            capture_scale: 0.8,
            source_width: 1600,
            source_height: 900,
            dhash: 0,
        });
        let unchanged = mgr
            .latest_skydive_frame_with_opts(false, false, Some(7))
            .await
            .unwrap();
        assert!(unchanged.is_none());
        assert_eq!(mgr.skydive.last_activity_ms.load(Ordering::SeqCst), 1234);

        // Abort flag stops batches immediately
        let aborted = mgr.abort_active_automation();
        assert!(aborted.abort_requested);
        assert!(!aborted.skydive_live);
        assert_eq!(aborted.notice_kind.as_deref(), Some("aborted"));
        // Verify rapid start -> abort keeps live feed false after thread observes streaming=false
        mgr.start_skydive_live_feed();
        let aborted_live = mgr.abort_active_automation();
        assert!(!aborted_live.skydive_live);
        assert!(aborted_live.abort_requested);
        tokio::time::sleep(std::time::Duration::from_millis(220)).await;
        let settled = mgr.get_state();
        assert!(!settled.skydive_live, "capture thread must not flip skydive_live back to true after abort");
        assert!(settled.abort_requested);
        let b = mgr
            .execute_batch(&json!({ "actions": [{ "action": "click" }] }))
            .await
            .unwrap();
        assert!(!b.ok);
        assert_eq!(b.steps[0].action, "aborted");

        // close_session clears UIA refs, markdown, and abort flag
        let closed = mgr.close_session().await.unwrap();
        assert!(mgr.get_uia_refs().is_empty());
        assert!(mgr.get_uia_markdown().is_empty());
        assert!(!closed.abort_requested);
        assert!(!closed.uipi_blocked);
    }

    #[test]
    fn cubic_bezier_cursor_profile_and_instant_takeover_abort_work() {
        assert_eq!(cursor_motion_profile("deliberate"), CursorMotionProfile { speed: "deliberate", duration_ms: 360, steps: 24 });
        assert_eq!(cursor_motion_profile("guided"), CursorMotionProfile { speed: "guided", duration_ms: 210, steps: 15 });
        assert_eq!(cursor_motion_profile("default"), CursorMotionProfile { speed: "guided", duration_ms: 210, steps: 15 });
        assert_eq!(cursor_motion_profile("unknown"), CursorMotionProfile { speed: "guided", duration_ms: 210, steps: 15 });
        assert_eq!(cursor_motion_profile("instant"), CursorMotionProfile { speed: "instant", duration_ms: 0, steps: 1 });

        assert!((ease_out_cubic(0.0) - 0.0).abs() < 1e-9);
        assert!((ease_out_cubic(1.0) - 1.0).abs() < 1e-9);
        assert!(ease_out_cubic(0.5) > 0.5, "ease-out must progress faster early");

        let path = compute_cubic_bezier_cursor_path((100, 100), (900, 500), 15);
        assert_eq!(path.len(), 15);
        assert_eq!(*path.last().unwrap(), (900, 500));
        // Curve must deviate from straight line midpoint (500, 300)
        let deviates = path.iter().any(|&(x, y)| {
            let line_y = 100.0 + ((x - 100) as f64) * 0.5;
            ((y as f64) - line_y).abs() >= 4.0
        });
        assert!(deviates, "cubic-Bezier path must curve off straight line");
        assert_eq!(compute_cubic_bezier_cursor_path((10, 20), (300, 400), 1), vec![(300, 400)]);

        // Drift guard tolerates lag near prev or target, triggers when user moves elsewhere
        assert!(!is_step_cursor_drift_takeover((100, 100), (200, 100), (105, 100), 48));
        assert!(!is_step_cursor_drift_takeover((100, 100), (200, 100), (195, 102), 48));
        assert!(is_step_cursor_drift_takeover((100, 100), (200, 100), (150, 240), 48));

        // Takeover halts interpolation immediately on step 3 without emitting further steps
        let mut emitted = Vec::new();
        let outcome = run_cursor_interpolation_steps(
            &path,
            0,
            None,
            None,
            |idx, _| idx == 3,
            |_idx, pos| {
                emitted.push(pos);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(emitted.len(), 3);
        assert_eq!(
            outcome,
            CursorMoveOutcome::Interrupted {
                reason: "takeover",
                steps_run: 3,
                stopped_pos: path[2],
            }
        );

        // Steer halts interpolation cleanly without returning an error
        let steer_flag = AtomicBool::new(false);
        let mut emitted2 = Vec::new();
        let steer_out = run_cursor_interpolation_steps(
            &path,
            0,
            None,
            Some(&steer_flag),
            |_, _| false,
            |idx, pos| {
                emitted2.push(pos);
                if idx == 1 {
                    steer_flag.store(true, Ordering::SeqCst);
                }
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(emitted2.len(), 2);
        assert_eq!(
            steer_out,
            CursorMoveOutcome::Interrupted {
                reason: "steer",
                steps_run: 2,
                stopped_pos: path[1],
            }
        );

        // Overlay cursor sync through PreActionNotifier
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        assert_eq!(mgr.get_state().cursor_speed, "guided");
        mgr.pre_action_notifier()
            .emit_cursor_step(520, 340, 0, 0, 0.5, Some("Notepad"), "move");
        let ov = mgr.overlay_state();
        assert_eq!((ov.screen_cursor_x, ov.screen_cursor_y), (520, 340));
        assert_eq!((ov.cursor_x, ov.cursor_y), (260, 170));
        assert_eq!(ov.target_window, "Notepad");
    }

    #[test]
    fn click_receipt_survives_telemetry_without_replay() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        let n = mgr.pre_action_notifier();
        n.emit_cursor_step(-100, 125, -1920, 0, 0.5, None, "click");
        let click = mgr.overlay_state();
        assert!(click.click_at_ms > 0);
        assert_eq!((click.screen_cursor_x, click.cursor_x), (-100, 910));
        mgr.update_state(|s| s.last_capture_ms = 14);
        assert_eq!(mgr.overlay_state().click_at_ms, click.click_at_ms);
    }

    #[tokio::test]
    async fn steer_pending_pivots_mid_batch_without_error_or_voice_hold_err() {
        let mgr = BotDesktopManager::new(PathBuf::from("."));
        mgr.update_state(|s| {
            s.active = true;
            s.phase = "executing".into();
        });
        // Enqueue voice steer while legacy voice hold is active
        mgr.notify_voice_onset(2000);
        let item = mgr.enqueue_steer("Click Cancel instead", "voice", Some("run_1".into()));
        assert!(mgr.is_steer_pending());
        assert_eq!(item.source, "voice");
        assert_eq!(mgr.overlay_state().steer_pending, true);
        assert_eq!(mgr.overlay_state().pending_steer_count, 1);
        assert_eq!(mgr.overlay_state().live_transcript.as_deref(), Some("Click Cancel instead"));

        // Single action does NOT error with legacy voice hold message
        let single = mgr.execute_action(&json!({ "action": "click", "x": 100, "y": 100 })).await.unwrap();
        assert_eq!(single.notice_kind.as_deref(), Some("steered"));

        // execute_batch stops stale queued clicks immediately without erroring
        let batch = mgr
            .execute_batch(&json!({
                "actions": [
                    { "action": "click", "x": 100, "y": 100 },
                    { "action": "type_text", "text": "stale" }
                ]
            }))
            .await
            .unwrap();
        assert!(batch.ok, "steer pivot must NOT fail or kill the batch");
        assert!(!batch.stopped_on_error);
        assert!(batch.batch_jumped);
        assert!(batch.steered);
        assert_eq!(batch.completed_steps, 1);
        assert_eq!(batch.steps[0].action, "steered");
        assert!(batch.steps[0].error.is_none());
        assert_eq!(batch.steer_instructions.len(), 1);
        assert_eq!(batch.steer_instructions[0].message, "Click Cancel instead");

        let drained = mgr.drain_pending_steers();
        assert_eq!(drained.len(), 1);
        assert!(!mgr.is_steer_pending());
        assert_eq!(mgr.overlay_state().pending_steer_count, 0);
    }

    #[test]
    fn overlay_caption_clamping_expiry_and_annotation_json_contract_work() {
        assert_eq!(compute_caption_duration_ms("hi", Some(500)), 3_000);
        assert_eq!(compute_caption_duration_ms("hi", Some(99_000)), 12_000);
        let d_short = compute_caption_duration_ms("ok", None);
        let d_long = compute_caption_duration_ms(&"x".repeat(200), None);
        assert!((5_000..=10_000).contains(&d_short));
        assert_eq!(d_long, 10_000);
        assert!(d_long > d_short);

        let mgr = BotDesktopManager::new(PathBuf::from("."));
        let (cap, _st) = mgr.show_caption("Opening Settings", Some(1_000), "action");
        assert_eq!(cap.duration_ms, 3_000);
        assert_eq!(cap.tone, "action");
        assert_eq!(mgr.overlay_state().caption.as_ref().unwrap().text, "Opening Settings");
        // Backdate created_at_ms to test automatic expiry sweep
        mgr.state.lock().unwrap().captions[0].created_at_ms = now_epoch_ms().saturating_sub(5_000);
        assert!(mgr.overlay_state().caption.is_none());
        assert!(mgr.overlay_state().captions.is_empty());

        // Canonical JSON input -> deserializes and emits BOTH canonical + alias fields
        let from_canonical: AnnotationShape = serde_json::from_value(json!({
            "kind": "spotlight",
            "x": 10,
            "y": 20,
            "w": 300,
            "h": 120,
            "x2": 400,
            "y2": 220,
            "label": "Focus",
            "color": "#10B981",
            "ttl_ms": 4000,
            "created_at_ms": 123456,
            "step_number": 2
        }))
        .unwrap();
        assert_eq!(from_canonical.kind, "spotlight");
        assert_eq!((from_canonical.width, from_canonical.height), (300, 120));
        assert_eq!((from_canonical.x2, from_canonical.y2), (400, 220));
        assert_eq!(from_canonical.step_number, Some(2));
        let wire = serde_json::to_value(&from_canonical).unwrap();
        assert_eq!(wire["kind"], "spotlight");
        assert_eq!(wire["shape"], "spotlight");
        assert_eq!(wire["w"], 300);
        assert_eq!(wire["width"], 300);
        assert_eq!(wire["h"], 120);
        assert_eq!(wire["height"], 120);
        assert_eq!(wire["x2"], 400);
        assert_eq!(wire["to_x"], 400);
        assert_eq!(wire["y2"], 220);
        assert_eq!(wire["to_y"], 220);
        assert_eq!(wire["created_at_ms"], 123456);
        assert_eq!(wire["step_number"], 2);

        // Alias JSON input (`shape`, `to_x`, `to_y`, `width`, `height`)
        let from_alias: AnnotationShape = serde_json::from_value(json!({
            "shape": "callout",
            "x": 50,
            "y": 60,
            "width": 180,
            "height": 70,
            "to_x": 250,
            "to_y": 260,
            "label": "Here"
        }))
        .unwrap();
        assert_eq!(from_alias.kind, "callout");
        assert_eq!((from_alias.width, from_alias.height), (180, 70));
        assert_eq!((from_alias.x2, from_alias.y2), (250, 260));

        // All required annotation kinds normalize cleanly
        for k in ["spotlight", "circle", "box", "arrow", "callout", "step_badge"] {
            assert_eq!(normalize_annotation_kind(k), k);
        }

        // TTL expiry sweep drops expired annotation while keeping live one
        let now = now_epoch_ms();
        mgr.set_annotations(vec![
            AnnotationShape {
                kind: "step_badge".into(),
                x: 1,
                y: 1,
                width: 24,
                height: 24,
                x2: 0,
                y2: 0,
                label: "1".into(),
                color: "#00f0ff".into(),
                ttl_ms: 500,
                created_at_ms: now.saturating_sub(2_000),
                step_number: Some(1),
            },
            AnnotationShape {
                kind: "arrow".into(),
                x: 10,
                y: 10,
                width: 0,
                height: 0,
                x2: 90,
                y2: 90,
                label: "Live".into(),
                color: "#00f0ff".into(),
                ttl_ms: 10_000,
                created_at_ms: now,
                step_number: None,
            },
        ]);
        let ov = mgr.overlay_state();
        assert_eq!(ov.annotations.len(), 1);
        assert_eq!(ov.annotations[0].label, "Live");
        assert!(is_uia_ref_token("@e2"));
        assert!(is_uia_ref_token("e2"));
        assert!(is_uia_ref_token(" E12 "));
        assert!(!is_uia_ref_token("button#ok"));
    }

    #[test]
    fn dhash_dedup_and_uia_first_skip_logic_work() {
        let make_grad = |offset: u8| {
            let mut rgba = vec![0u8; 36 * 16 * 4];
            for y in 0..16usize {
                for x in 0..36usize {
                    let i = (y * 36 + x) * 4;
                    let v = ((x * 6) as u8).wrapping_add(offset);
                    rgba[i] = v;
                    rgba[i + 1] = v;
                    rgba[i + 2] = v;
                    rgba[i + 3] = 255;
                }
            }
            rgba
        };
        let make_inv_grad = || {
            let mut rgba = vec![0u8; 36 * 16 * 4];
            for y in 0..16usize {
                for x in 0..36usize {
                    let i = (y * 36 + x) * 4;
                    let v = (255usize.saturating_sub(x * 7)) as u8;
                    rgba[i] = v;
                    rgba[i + 1] = v;
                    rgba[i + 2] = v;
                    rgba[i + 3] = 255;
                }
            }
            rgba
        };
        let h1 = compute_dhash_8x8_rgba(&make_grad(0), 36, 16);
        let h2 = compute_dhash_8x8_rgba(&make_grad(2), 36, 16);
        let h3 = compute_dhash_8x8_rgba(&make_inv_grad(), 36, 16);
        assert_eq!(dhash_hamming_distance(h1, h2), 0);
        assert!(dhash_hamming_distance(h1, h3) > 32);

        // UIA verified always skips redundant Vision API call
        assert_eq!(
            should_skip_vision_request(true, 10, 20, Some(h1), h3, DHASH_DEDUP_MAX_HAMMING),
            (true, "uia_verified")
        );
        // Same hwnd + near-identical dHash skips Vision
        assert_eq!(
            should_skip_vision_request(false, 10, 10, Some(h1), h2, DHASH_DEDUP_MAX_HAMMING),
            (true, "dhash_unchanged")
        );
        // Different hwnd or changed dHash requires Vision
        assert_eq!(
            should_skip_vision_request(false, 10, 20, Some(h1), h2, DHASH_DEDUP_MAX_HAMMING),
            (false, "frame_changed")
        );
        assert_eq!(
            should_skip_vision_request(false, 10, 10, Some(h1), h3, DHASH_DEDUP_MAX_HAMMING),
            (false, "frame_changed")
        );

        let mgr = BotDesktopManager::new(PathBuf::from("."));
        *mgr.skydive.last_dhash.lock().unwrap() = Some((42, h1));
        assert_eq!(mgr.should_skip_vision_for_frame(true, 42, h3), (true, "uia_verified"));
        assert_eq!(mgr.should_skip_vision_for_frame(false, 42, h2), (true, "dhash_unchanged"));
        let telem = mgr.skydive_telemetry_snapshot();
        assert_eq!(telem["vision_skips"], 2);
        assert_eq!(telem["uia_vision_skips"], 1);
        assert_eq!(telem["dhash_dedup_hits"], 1);
    }

    #[test]
    fn patch_diff_ratio_and_jpeg_dhash_helpers_work() {
        assert_eq!(patch_diff_ratio(&[], &[]), 0.0);
        assert_eq!(patch_diff_ratio(&[100, 100], &[100]), 0.0);
        assert_eq!(patch_diff_ratio(&[100, 100, 100, 100], &[100, 104, 96, 107]), 0.0);
        assert_eq!(patch_diff_ratio(&[100, 100, 100, 100], &[100, 100, 100, 140]), 0.25);
        assert_eq!(patch_diff_ratio(&[0, 0], &[255, 255]), 1.0);

        let mut rgba_a = vec![0u8; 32 * 16 * 4];
        let mut rgba_b = vec![0u8; 32 * 16 * 4];
        for y in 0..16usize {
            for x in 0..32usize {
                let i = (y * 32 + x) * 4;
                let va = ((x * 7) as u8).min(255);
                let vb = (255usize.saturating_sub(x * 7)) as u8;
                rgba_a[i..i + 4].copy_from_slice(&[va, va, va, 255]);
                rgba_b[i..i + 4].copy_from_slice(&[vb, vb, vb, 255]);
            }
        }
        let (url_a, _, _, _) = encode_rgba_to_skydive_jpeg_data_url(&rgba_a, 32, 16, 32, 85).unwrap();
        let (url_b, _, _, _) = encode_rgba_to_skydive_jpeg_data_url(&rgba_b, 32, 16, 32, 85).unwrap();
        let ha = compute_jpeg_dhash(&url_a).expect("valid jpeg dhash a");
        let hb = compute_jpeg_dhash(&url_b).expect("valid jpeg dhash b");
        assert_eq!(hamming_u64(ha, ha), 0);
        assert!(hamming_u64(ha, hb) > 20);
        assert_eq!(compute_jpeg_dhash("not-an-image"), None);
        assert_eq!(compute_jpeg_dhash("data:image/jpeg;base64,!!!"), None);
    }

    #[test]
    fn split_wheel_delta_notches_quantizes_and_clamps() {
        assert_eq!(split_wheel_delta_notches(500), vec![-120, -120, -120, -120]);
        assert_eq!(split_wheel_delta_notches(-240), vec![120, 120]);
        assert_eq!(split_wheel_delta_notches(60), vec![-120]);
        assert_eq!(split_wheel_delta_notches(-60), vec![120]);
        assert_eq!(split_wheel_delta_notches(0), Vec::<i32>::new());
        assert_eq!(split_wheel_delta_notches(5000), vec![-120; 8]);
        assert_eq!(split_wheel_delta_notches(i32::MIN), vec![120; 8]);
        assert_eq!(split_wheel_delta_notches(i32::MAX), vec![-120; 8]);
    }

    #[test]
    fn close_window_by_hwnd_rejects_zero_handle() {
        assert!(close_window_by_hwnd(0).is_err());
        assert!(!is_window_open_and_visible(0));
        assert!(!is_window_minimized(0));
        assert_eq!(find_owned_popup_title_for_pid(0, 0), None);
    }

    #[test]
    fn window_matches_query_normalizes_chrome_and_app_aliases() {
        for q in ["google chrome", "chrome", "chrome.exe", "  Google Chrome  "] {
            assert!(window_matches_query_fields(
                "Who's using Chrome?",
                "Chrome_WidgetWin_1",
                "chrome.exe",
                q
            ));
            assert!(window_matches_query_fields(
                "Restore pages?",
                "Chrome_WidgetWin_1",
                "chrome.exe",
                q
            ));
            assert!(window_matches_query_fields(
                "",
                "Chrome_WidgetWin_1",
                "chrome.exe",
                q
            ));
            // Must NOT match ChatGPT/Electron/Edge just because class_name is Chrome_WidgetWin_1
            assert!(!window_matches_query_fields(
                "ChatGPT",
                "Chrome_WidgetWin_1",
                "ChatGPT.exe",
                q
            ));
            assert!(!window_matches_query_fields(
                "Restore pages?",
                "Chrome_WidgetWin_1",
                "msedge.exe",
                q
            ));
        }

        assert!(window_matches_query_fields(
            "New Tab",
            "Chrome_WidgetWin_1",
            "msedge.exe",
            "microsoft edge"
        ));
        assert!(!window_matches_query_fields(
            "New Tab",
            "Chrome_WidgetWin_1",
            "chrome.exe",
            "microsoft edge"
        ));
        assert!(window_matches_query_fields(
            "Chat",
            "Qt51515QWindowIcon",
            "Telegram.exe",
            "telegram desktop"
        ));
        assert!(window_matches_query_fields(
            "Roblox",
            "WINDOWSCLIENT",
            "RobloxPlayerBeta.exe",
            "roblox player"
        ));
        assert!(window_matches_query_fields(
            "Settings",
            "ApplicationFrameWindow",
            "ApplicationFrameHost.exe",
            "system settings"
        ));
        assert!(window_matches_query_fields(
            "Settings",
            "ApplicationFrameWindow",
            "SystemSettings.exe",
            "system settings"
        ));
    }

    #[test]
    fn chrome_local_state_last_used_parsing_and_fallback() {
        let valid = r#"{"profile":{"last_used":"Profile 2","info_cache":{"Default":{"user_name":"redacted@example.com"}}}}"#;
        assert_eq!(
            parse_chrome_last_used_profile(valid).as_deref(),
            Some("Profile 2")
        );
        assert_eq!(
            parse_chrome_last_used_profile(r#"{"profile":{"last_used":"../evil"}}"#),
            None
        );
        assert_eq!(
            parse_chrome_last_used_profile(r#"{"profile":{"last_used":"Default/Sub"}}"#),
            None
        );
        assert_eq!(
            parse_chrome_last_used_profile(r#"{"profile":{"last_used":"."}}"#),
            None
        );
        assert_eq!(
            parse_chrome_last_used_profile(r#"{"profile":{"last_used":"C:foo"}}"#),
            None
        );
        assert!(!is_safe_chrome_profile_dir_name("."));
        assert!(!is_safe_chrome_profile_dir_name("C:foo"));
        assert!(!is_safe_chrome_profile_dir_name("Default:ads"));
        assert!(is_safe_chrome_profile_dir_name("Profile 2"));
        assert_eq!(parse_chrome_last_used_profile("not json"), None);
        assert_eq!(parse_chrome_last_used_profile(r#"{"profile":{}}"#), None);

        let tmp = tempfile::tempdir().unwrap();
        let ud = tmp.path();
        std::fs::create_dir_all(ud.join("Default")).unwrap();
        std::fs::create_dir_all(ud.join("Profile 2")).unwrap();
        std::fs::write(ud.join("Local State"), valid).unwrap();
        assert_eq!(
            resolve_chrome_default_profile_directory(ud).as_deref(),
            Some("Profile 2")
        );

        // Non-existent last_used falls back to existing Default
        std::fs::write(
            ud.join("Local State"),
            r#"{"profile":{"last_used":"Profile 99"}}"#,
        )
        .unwrap();
        assert_eq!(
            resolve_chrome_default_profile_directory(ud).as_deref(),
            Some("Default")
        );

        // Neither folder exists -> None (never pass a bogus --profile-directory)
        let empty = tempfile::tempdir().unwrap();
        std::fs::write(
            empty.path().join("Local State"),
            r#"{"profile":{"last_used":"Profile 99"}}"#,
        )
        .unwrap();
        assert_eq!(resolve_chrome_default_profile_directory(empty.path()), None);
    }

    #[test]
    fn window_state_resize_guards_and_job_isolation_flag() {
        assert!(set_window_state_by_hwnd(0, "minimize").is_err());
        assert!(set_window_state_by_hwnd(0, "maximize").is_err());
        assert!(set_window_state_by_hwnd(0, "restore").is_err());
        assert!(set_window_state_by_hwnd(1234, "bogus").is_err());
        assert!(resize_window_by_hwnd(0, 800, 600).is_err());
        assert_eq!(clamp_window_resize_dims(100, 100), (320, 240));
        assert_eq!(clamp_window_resize_dims(9999, 5000), (3840, 2160));
        assert_eq!(clamp_window_resize_dims(1280, 720), (1280, 720));

        #[cfg(windows)]
        {
            // Verify self-PID guard rejects a real window owned by this process.
            let self_hwnd = win32_desktop::test_create_hidden_self_window_hwnd();
            if self_hwnd != 0 {
                let s_res = set_window_state_by_hwnd(self_hwnd, "minimize");
                let r_res = resize_window_by_hwnd(self_hwnd, 800, 600);
                win32_desktop::test_destroy_hwnd(self_hwnd);
                assert!(s_res.is_err());
                assert!(r_res.is_err());
            }
        }

        // Only isolated launches may attach to a kill-on-close Job Object.
        assert!(!should_register_child_job(false, 4242));
        assert!(!should_register_child_job(true, 0));
        assert!(should_register_child_job(true, 4242));

        assert_eq!(launch_poll_timeout_ms("chrome"), 5500);
        assert_eq!(launch_poll_timeout_ms("google chrome"), 5500);
        assert_eq!(launch_poll_timeout_ms("edge"), 5500);
        assert_eq!(launch_poll_timeout_ms("roblox"), 5500);
        assert_eq!(launch_poll_timeout_ms("telegram desktop"), 5500);
        assert_eq!(launch_poll_timeout_ms("vscode"), 5500);
        assert_eq!(launch_poll_timeout_ms("discord"), 5500);
        assert_eq!(launch_poll_timeout_ms("notepad"), 3800);
    }

    #[test]
    fn game_pointer_tolerance_and_virtual_coord_normalization_work() {
        assert!(is_pointer_within_tolerance((500, 300), (500, 300), 2));
        assert!(is_pointer_within_tolerance((502, 298), (500, 300), 2));
        assert!(!is_pointer_within_tolerance((503, 300), (500, 300), 2));
        assert!(!is_pointer_within_tolerance((500, 303), (500, 300), 2));
        // Negative multi-monitor virtual desktop origin maps cleanly to [0, 65535].
        assert_eq!(normalize_virtual_screen_coord(-1920, -1920, 3840), 0);
        assert_eq!(normalize_virtual_screen_coord(1919, -1920, 3840), 65535);
        let mid = normalize_virtual_screen_coord(0, -1920, 3840);
        assert!(mid > 32700 && mid < 32850, "unexpected mid coord: {mid}");
    }

    #[test]
    fn draw_geometry_helpers_and_cf_dib_header_are_valid() {
        let lin = subdivide_polyline(&[(0, 0), (100, 0)], 25.0);
        assert_eq!(lin.first(), Some(&(0, 0)));
        assert_eq!(lin.last(), Some(&(100, 0)));
        assert!(lin.len() >= 5);

        let cr = catmull_rom_resample(&[(0, 0), (50, 40), (100, 0)], 10.0);
        assert_eq!(cr.first(), Some(&(0, 0)));
        assert_eq!(cr.last(), Some(&(100, 0)));
        assert!(cr.len() >= 6);

        let rect = expand_shape_to_stroke(&DrawShape {
            kind: "rect".into(),
            x: Some(10.0),
            y: Some(20.0),
            w: Some(100.0),
            h: Some(50.0),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(rect.len(), 5);
        assert_eq!(rect.first(), rect.last());

        let circle = expand_shape_to_stroke(&DrawShape {
            kind: "circle".into(),
            cx: Some(500.0),
            cy: Some(500.0),
            r: Some(100.0),
            segments: Some(24),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(circle.len(), 25);
        assert!((circle[0].0 - circle[24].0).abs() < 1e-6);

        let star = expand_shape_to_stroke(&DrawShape {
            kind: "star".into(),
            cx: Some(200.0),
            cy: Some(200.0),
            r: Some(60.0),
            points: Some(5),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(star.len(), 11);

        let poly = expand_shape_to_stroke(&DrawShape {
            kind: "polygon".into(),
            cx: Some(300.0),
            cy: Some(300.0),
            r: Some(80.0),
            sides: Some(3),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(poly.len(), 4);

        // 2x2 RGBA -> CF_DIB (40-byte header + 16 bytes bottom-up opaque BGRA)
        let rgba = vec![
            255, 0, 0, 128,   0, 255, 0, 0,   // top row: red, green
            0, 0, 255, 64,    255, 255, 0, 255, // bottom row: blue, yellow
        ];
        let dib = build_cf_dib_bytes(&rgba, 2, 2).unwrap();
        assert_eq!(dib.len(), 56);
        assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 40);
        assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 2);
        assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 32);
        // Bottom row comes first in bottom-up DIB, BGRA opaque: blue = [255, 0, 0, 255]
        assert_eq!(&dib[40..44], &[255, 0, 0, 255]);
        // Top-left pixel (red) lands at second row offset 48: [0, 0, 255, 255]
        assert_eq!(&dib[48..52], &[0, 0, 255, 255]);
        assert!(build_cf_dib_bytes(&[0u8; 4], 2, 2).is_err());

        #[cfg(windows)]
        {
            let paint = discover_installed_apps(Some("paint"));
            assert!(
                paint.iter().any(|a| a.launch_target.to_ascii_lowercase().contains("mspaint")),
                "expected MS Paint discovery on Windows, got {:?}",
                paint
            );
        }
    }
}
