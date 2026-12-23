//! Gemini Live API (BidiGenerateContent WebSocket) full-duplex bridge
//! modeled directly on open-source `walidboulanouar/freefall` (`gemini-live-1` / `gemini-4-live`).

use crate::computer_use::BotDesktopManager;
use crate::phone_bridge::PhoneBridge;
use anyhow::{anyhow, Result};
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

pub const GEMINI_LIVE_WS_URL: &str =
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
pub const DEFAULT_GEMINI_LIVE_MODEL: &str = "models/gemini-live-1";
pub const FALLBACK_GEMINI_LIVE_MODEL: &str = "models/gemini-4-live";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GeminiLiveCapabilities {
    pub available: bool,
    pub endpoint: String,
    pub default_model: String,
    pub fallback_model: String,
    pub supports_barge_in: bool,
    pub supports_video_diff: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LiveBridgeClientMsg {
    AudioPcm16 { base64_pcm: String },
    TextTurn { text: String },
    CancelAll,
    Stop,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LiveBridgeServerMsg {
    Ready { model: String },
    AudioOut { base64_pcm: String },
    Transcript { source: String, text: String },
    ToolExecuted { name: String, ok: bool, summary: String },
    Interrupted,
    Error { message: String },
}

pub fn build_gemini_live_setup_payload(model: &str, system_instruction: &str) -> Value {
    json!({
        "setup": {
            "model": model,
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {
                    "voiceConfig": {
                        "prebuiltVoiceConfig": {
                            "voiceName": "Aoede"
                        }
                    }
                }
            },
            "realtimeInputConfig": {
                "automaticActivityDetection": {
                    "disabled": false,
                    "silenceDurationMs": 300
                },
                "activityHandling": "START_OF_ACTIVITY_INTERRUPTS"
            },
            "mediaResolution": "MEDIA_RESOLUTION_LOW",
            "contextWindowCompression": {
                "slidingWindow": {}
            },
            "systemInstruction": {
                "parts": [{ "text": system_instruction }]
            },
            "tools": [{
                "functionDeclarations": [
                    {
                        "name": "computer_act",
                        "description": "Execute instant Windows desktop/browser action or sequence (click, double_click, type_text, press_key, hotkey, scroll, glide_scroll, stop_glide, launch_app).",
                        "parameters": {
                            "type": "OBJECT",
                            "properties": {
                                "action": { "type": "STRING" },
                                "x": { "type": "INTEGER" },
                                "y": { "type": "INTEGER" },
                                "ref_id": { "type": "STRING" },
                                "text": { "type": "STRING" },
                                "key": { "type": "STRING" },
                                "app": { "type": "STRING" },
                                "direction": { "type": "STRING" },
                                "delta_y": { "type": "INTEGER" }
                            },
                            "required": ["action"]
                        }
                    },
                    {
                        "name": "phone_act",
                        "description": "Inspect or control paired Android phone (status, notifications, torch, volume, open_app, tap, call, sms).",
                        "parameters": {
                            "type": "OBJECT",
                            "properties": {
                                "op": { "type": "STRING" },
                                "action": { "type": "STRING" },
                                "enabled": { "type": "BOOLEAN" },
                                "level": { "type": "INTEGER" },
                                "app": { "type": "STRING" },
                                "text": { "type": "STRING" },
                                "x": { "type": "INTEGER" },
                                "y": { "type": "INTEGER" }
                            },
                            "required": ["op"]
                        }
                    },
                    {
                        "name": "annotate_screen",
                        "description": "Draw live Skydive HUD annotation (circle, box, arrow, caption) on the user's Windows screen.",
                        "parameters": {
                            "type": "OBJECT",
                            "properties": {
                                "kind": { "type": "STRING" },
                                "x": { "type": "INTEGER" },
                                "y": { "type": "INTEGER" },
                                "width": { "type": "INTEGER" },
                                "height": { "type": "INTEGER" },
                                "label": { "type": "STRING" }
                            },
                            "required": ["kind", "x", "y"]
                        }
                    }
                ]
            }]
        }
    })
}

pub fn build_gemini_live_video_frame_msg(raw_jpeg_base64: &str) -> Value {
    json!({
        "realtimeInput": {
            "mediaChunks": [{
                "mimeType": "image/jpeg",
                "data": raw_jpeg_base64
            }]
        }
    })
}

pub fn build_gemini_live_audio_msg(raw_pcm16_base64: &str) -> Value {
    json!({
        "realtimeInput": {
            "mediaChunks": [{
                "mimeType": "audio/pcm;rate=16000",
                "data": raw_pcm16_base64
            }]
        }
    })
}

pub struct GeminiLiveSessionManager {
    active: Arc<AtomicBool>,
    generation: Arc<std::sync::atomic::AtomicU64>,
    active_task_cancel: std::sync::Mutex<Option<tokio::sync::watch::Sender<bool>>>,
    events_tx: broadcast::Sender<LiveBridgeServerMsg>,
}

impl Default for GeminiLiveSessionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl GeminiLiveSessionManager {
    pub fn new() -> Self {
        let (events_tx, _) = broadcast::channel(128);
        Self {
            active: Arc::new(AtomicBool::new(false)),
            generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            active_task_cancel: std::sync::Mutex::new(None),
            events_tx,
        }
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<LiveBridgeServerMsg> {
        self.events_tx.subscribe()
    }

    /// Synchronous, non-blocking abort handle safe to invoke from `abort_active_runs` / `cancel_run`.
    pub fn request_abort(&self) {
        if let Ok(mut guard) = self.active_task_cancel.lock() {
            self.generation.fetch_add(1, Ordering::SeqCst);
            self.active.store(false, Ordering::SeqCst);
            if let Some(tx) = guard.take() {
                let _ = tx.send(true);
            }
        }
    }

    pub async fn stop(&self) {
        self.request_abort();
    }

    pub async fn start_with_key(
        &self,
        gemini_api_key: String,
        desktop: Arc<BotDesktopManager>,
        phone_bridge: Arc<PhoneBridge>,
        system_instruction: String,
    ) -> Result<(tokio::sync::mpsc::Sender<LiveBridgeClientMsg>, String)> {
        let generation = Arc::clone(&self.generation);
        let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
        let session = {
            let mut lock = self.active_task_cancel.lock().map_err(|_| anyhow!("Live unavailable"))?;
            let n = generation.fetch_add(1, Ordering::SeqCst) + 1;
            self.active.store(false, Ordering::SeqCst);
            if let Some(old) = lock.replace(cancel_tx) { let _ = old.send(true); }
            n
        };
        if gemini_api_key.trim().is_empty() {
            return Err(anyhow!("Google Gemini API key missing for Gemini Live WebSocket"));
        }

        let mut connected_ws = None;
        let mut used_model = DEFAULT_GEMINI_LIVE_MODEL.to_string();
        for model in [DEFAULT_GEMINI_LIVE_MODEL, FALLBACK_GEMINI_LIVE_MODEL] {
            let mut req = GEMINI_LIVE_WS_URL.into_client_request()?;
            req.headers_mut().insert(
                "x-goog-api-key",
                gemini_api_key
                    .trim()
                    .parse()
                    .map_err(|_| anyhow!("Invalid Gemini API key header"))?,
            );
            let setup = build_gemini_live_setup_payload(model, &system_instruction);
            let handshake = async {
                let (mut ws, _) = tokio_tungstenite::connect_async(req).await
                    .map_err(|_| anyhow!("Live connection unavailable"))?;
                ws.send(Message::Text(setup.to_string())).await
                    .map_err(|_| anyhow!("Live setup unavailable"))?;
                while let Some(Ok(frame)) = ws.next().await {
                    let bytes = match frame {
                        Message::Text(text) => text.into_bytes(),
                        Message::Binary(data) => data,
                        Message::Ping(_) => { ws.flush().await?; continue; }
                        Message::Close(Some(c)) if c.reason.to_ascii_lowercase().contains("model")
                            && c.reason.to_ascii_lowercase().contains("not found") => return Ok(None),
                        Message::Close(_) => break,
                        _ => continue,
                    };
                    let msg: serde_json::Value = serde_json::from_slice(&bytes)
                        .map_err(|_| anyhow!("Invalid Live setup response"))?;
                    if msg.get("setupComplete").is_some_and(|v| v.is_object()) {
                        return Ok(Some(ws));
                    }
                    if let Some(err) = msg.get("error") {
                        let message = err["message"].as_str().unwrap_or_default().to_ascii_lowercase();
                        if err["code"].as_u64() == Some(404) ||
                            (err["code"].as_u64() == Some(400) && message.contains("model") &&
                             (message.contains("not supported") || message.contains("not found"))) {
                            return Ok(None);
                        }
                        return Err(anyhow!("Live setup rejected"));
                    }
                }
                Err(anyhow!("Live closed before setup"))
            };
            let accepted = tokio::select! {
                _ = cancel_rx.changed() => return Err(anyhow!("Live cancelled")),
                result = tokio::time::timeout(std::time::Duration::from_secs(5), handshake) =>
                    result.map_err(|_| anyhow!("Live setup timed out"))??,
            };
            if let Some(ws) = accepted {
                used_model = model.to_string();
                connected_ws = Some(ws);
                break;
            }
        }
        let ws = connected_ws.ok_or_else(|| anyhow!("No compatible Live model"))?;
        let (sink, mut stream) = ws.split();

        let (client_tx, mut client_rx) = tokio::sync::mpsc::channel::<LiveBridgeClientMsg>(64);
        {
            let _lock = self.active_task_cancel.lock().map_err(|_| anyhow!("Live unavailable"))?;
            if session != generation.load(Ordering::SeqCst) { return Err(anyhow!("Live cancelled")); }
            self.active.store(true, Ordering::SeqCst);
        }
        desktop.start_skydive_live_feed();
        let events_tx = self.events_tx.clone();
        let _ = events_tx.send(LiveBridgeServerMsg::Ready {
            model: used_model.clone(),
        });

        let active_flag_inner = Arc::clone(&self.active);

        tokio::spawn(async move {
            let sink = Arc::new(tokio::sync::Mutex::new(sink));
            let mut frame_tick = tokio::time::interval(std::time::Duration::from_millis(950));
            frame_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut last_frame_seq: Option<u64> = None;
            let mut pending_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();
            let mut seen = std::collections::HashSet::new();
            let serial = Arc::new(tokio::sync::Mutex::new(()));

            loop {
                if generation.load(Ordering::SeqCst)!=session {break;}
                pending_handles.retain(|h| !h.is_finished());
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            break;
                        }
                    }
                    _ = frame_tick.tick() => {
                        if let Ok(Some(snap)) = desktop.latest_skydive_frame_with_opts(false, false, last_frame_seq).await {
                            last_frame_seq = Some(snap.frame_seq);
                            if let Some((_, b64)) = snap.data_url.split_once(";base64,") {
                                let msg = build_gemini_live_video_frame_msg(b64);
                                if !matches!(tokio::time::timeout(std::time::Duration::from_secs(2), async {
                                sink.lock().await.send(Message::Text(msg.to_string())).await
                            }).await, Ok(Ok(()))) {break;}
                            }
                        }
                    }
                    incoming = client_rx.recv() => {
                        let Some(cmsg) = incoming else {break};
                        match cmsg {
                            LiveBridgeClientMsg::AudioPcm16 { base64_pcm } => {
                                desktop.touch_skydive_activity();
                                let msg = build_gemini_live_audio_msg(&base64_pcm);
                                if !matches!(tokio::time::timeout(std::time::Duration::from_secs(2), async {
                                sink.lock().await.send(Message::Text(msg.to_string())).await
                            }).await, Ok(Ok(()))) {break;}
                            }
                            LiveBridgeClientMsg::TextTurn { text } => {
                                desktop.touch_skydive_activity();
                                let payload = json!({
                                    "clientContent": {
                                        "turns": [{ "role": "user", "parts": [{ "text": text }] }],
                                        "turnComplete": true
                                    }
                                });
                                if !matches!(tokio::time::timeout(std::time::Duration::from_secs(2), async {
                                sink.lock().await.send(Message::Text(payload.to_string())).await
                            }).await, Ok(Ok(()))) {break;}
                            }
                            LiveBridgeClientMsg::CancelAll => {
                                for h in pending_handles.drain(..) {
                                    h.abort();
                                }
                                desktop.stop_glide();
                            }
                            LiveBridgeClientMsg::Stop => break,
                        }
                    }
                    incoming = stream.next() => {
                        let Some(Ok(msg)) = incoming else { break; };
                        let txt = match msg {
                            Message::Text(t) => t.to_string(),
                            Message::Binary(b) => String::from_utf8_lossy(&b).to_string(),
                            Message::Close(_) => break,
                            _ => continue,
                        };
                        let Ok(val) = serde_json::from_str::<Value>(&txt) else { continue; };

                        if let Some(sc) = val.get("serverContent") {
                            if sc.get("interrupted").and_then(|v| v.as_bool()) == Some(true) {
                                for h in pending_handles.drain(..) {
                                    h.abort();
                                }
                                desktop.notify_voice_onset(900);
                                let _ = events_tx.send(LiveBridgeServerMsg::Interrupted);
                            }
                            if let Some(parts) = sc.get("modelTurn").and_then(|m| m.get("parts")).and_then(|p| p.as_array()) {
                                for p in parts {
                                    if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                                        let _ = events_tx.send(LiveBridgeServerMsg::Transcript { source: "model".into(), text: t.to_string() });
                                    }
                                    if let Some(inline) = p.get("inlineData") {
                                        if let Some(data) = inline.get("data").and_then(|v| v.as_str()) {
                                            let _ = events_tx.send(LiveBridgeServerMsg::AudioOut { base64_pcm: data.to_string() });
                                        }
                                    }
                                }
                            }
                        }
                        if val.get("toolCallCancellation").is_some() {
                            for h in pending_handles.drain(..) {
                                h.abort();
                            }
                            let _ = events_tx.send(LiveBridgeServerMsg::Interrupted);
                        }
                        if let Some(fcalls) = val.get("toolCall").and_then(|t| t.get("functionCalls")).and_then(|a| a.as_array()) {
                            for fc in fcalls {
                                let id = fc.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                    if id.is_empty() || seen.len() >= 512 || !seen.insert(id.clone()) { continue; }
                                    if pending_handles.len() >= 4 { continue; }
                                    let name = fc.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                                let d_clone = Arc::clone(&desktop);
                                let p_clone = Arc::clone(&phone_bridge);
                                let sink_clone = Arc::clone(&sink);
                                let ev_clone = events_tx.clone();
                                    let sequence = Arc::clone(&serial);
                                    let current = Arc::clone(&generation);
                                    let h = tokio::spawn(async move {
                                        let _permit = sequence.lock().await;
                                        if current.load(Ordering::SeqCst)!=session {return;}
                                    let res = dispatch_gemini_live_tool(&d_clone, &p_clone, &name, &args).await;
                                    let (ok, resp_val, summary) = match res {
                                        Ok(v) => (true, v.clone(), v.to_string().chars().take(120).collect()),
                                        Err(e) => (false, json!({ "ok": false, "error": e.to_string() }), e.to_string()),
                                    };
                                        if current.load(Ordering::SeqCst)!=session {return;}
                                        let _ = ev_clone.send(LiveBridgeServerMsg::ToolExecuted { name: name.clone(), ok, summary });
                                    let tool_resp = json!({
                                        "toolResponse": {
                                            "functionResponses": [{
                                                "id": id,
                                                "name": name,
                                                "response": resp_val
                                            }]
                                        }
                                    });
                                    let _ = sink_clone.lock().await.send(Message::Text(tool_resp.to_string())).await;
                                });
                                pending_handles.push(h);
                            }
                        }
                    }
                }
            }
            for h in pending_handles.drain(..) {
                h.abort();
            }
            if generation.load(Ordering::SeqCst)==session { active_flag_inner.store(false, Ordering::SeqCst); }
        });

        Ok((client_tx, used_model))
    }
}

/// Converts coordinates predicted in the downscaled live-feed JPEG space back into virtual-desktop physical coordinates.
pub fn scale_live_frame_coords_to_screen(
    x: i32,
    y: i32,
    capture_origin_x: i32,
    capture_origin_y: i32,
    capture_scale: f64,
) -> (i32, i32) {
    let sc = if capture_scale > 0.0 { capture_scale } else { 1.0 };
    let sx = capture_origin_x + crate::computer_use::upscale_image_coord(x, sc);
    let sy = capture_origin_y + crate::computer_use::upscale_image_coord(y, sc);
    (sx, sy)
}

async fn dispatch_gemini_live_tool(
    desktop: &BotDesktopManager,
    phone_bridge: &PhoneBridge,
    name: &str,
    args: &Value,
) -> Result<Value> {
    match name {
        "computer_act" => {
            let mut merged = args.clone();
            if merged.get("mode").is_none() {
                merged["mode"] = json!("win32_desktop");
            }
            if merged.get("desktop").is_none() && merged.get("x").is_some() && merged.get("y").is_some() {
                let st_now = desktop.get_state();
                let rx = merged.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                let ry = merged.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                let (sx, sy) = scale_live_frame_coords_to_screen(
                    rx,
                    ry,
                    st_now.capture_origin_x,
                    st_now.capture_origin_y,
                    st_now.capture_scale,
                );
                merged["desktop"] = json!(true);
                merged["screen_x"] = json!(sx);
                merged["screen_y"] = json!(sy);
            }
            let st = desktop.execute_action(&merged).await?;
            Ok(json!({
                "ok": true,
                "active_window": st.active_window_title,
                "action": st.cursor_action,
                "verification_ok": st.verification_ok,
                "uipi_blocked": st.uipi_blocked,
            }))
        }
        "phone_act" => {
            let op = args.get("op").and_then(|v| v.as_str()).unwrap_or("status");
            phone_bridge.execute_phone_tool(op, args).await
        }
        "annotate_screen" => {
            let st = desktop.set_annotations(vec![crate::computer_use::AnnotationShape {
                kind: args.get("kind").and_then(|v| v.as_str()).unwrap_or("circle").into(),
                x: args.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                y: args.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                width: args.get("width").and_then(|v| v.as_i64()).unwrap_or(80) as i32,
                height: args.get("height").and_then(|v| v.as_i64()).unwrap_or(80) as i32,
                x2: args.get("x2").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                y2: args.get("y2").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
                label: args.get("label").and_then(|v| v.as_str()).unwrap_or("").into(),
                color: "#38BDF8".into(),
                ttl_ms: 3500,
                created_at_ms: 0,
                step_number: None,
            }]);
            Ok(json!({ "ok": true, "annotations": st.annotations.len() }))
        }
        other => Err(anyhow!("Unknown Gemini Live tool '{other}'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gemini_live_setup_and_barge_in_payloads_match_spec() {
        let setup = build_gemini_live_setup_payload(DEFAULT_GEMINI_LIVE_MODEL, "You are Skydive.");
        let s = &setup["setup"];
        assert_eq!(s["model"], DEFAULT_GEMINI_LIVE_MODEL);
        assert_eq!(s["realtimeInputConfig"]["activityHandling"], "START_OF_ACTIVITY_INTERRUPTS");
        assert_eq!(s["realtimeInputConfig"]["automaticActivityDetection"]["silenceDurationMs"], 300);
        assert_eq!(s["mediaResolution"], "MEDIA_RESOLUTION_LOW");
        let fns = s["tools"][0]["functionDeclarations"].as_array().unwrap();
        assert_eq!(fns.len(), 3);
        assert_eq!(fns[0]["name"], "computer_act");
        assert_eq!(fns[1]["name"], "phone_act");

        let vf = build_gemini_live_video_frame_msg("AQID");
        assert_eq!(vf["realtimeInput"]["mediaChunks"][0]["mimeType"], "image/jpeg");
    }

    #[test]
    fn live_frame_coords_scale_back_to_physical_virtual_desktop() {
        // 1600x900 captured at 1280x720 (scale = 0.8) on secondary monitor at x=1920, y=-100
        let (sx, sy) = scale_live_frame_coords_to_screen(640, 360, 1920, -100, 0.8);
        assert_eq!((sx, sy), (1920 + 800, -100 + 450));

        // Invalid scale falls back safely to 1.0
        assert_eq!(scale_live_frame_coords_to_screen(100, 200, 0, 0, 0.0), (100, 200));

        // Sync abort handle clears active flag without blocking
        let mgr = GeminiLiveSessionManager::new();
        mgr.active.store(true, Ordering::SeqCst);
        assert!(mgr.is_active());
        mgr.request_abort();
        assert!(!mgr.is_active());
    }
}
