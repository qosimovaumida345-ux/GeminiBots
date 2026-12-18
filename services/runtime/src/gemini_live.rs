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
use tokio::sync::{broadcast, Mutex};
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
    active: AtomicBool,
    active_task_cancel: Mutex<Option<tokio::sync::watch::Sender<bool>>>,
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
            active: AtomicBool::new(false),
            active_task_cancel: Mutex::new(None),
            events_tx,
        }
    }

    pub fn is_active(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<LiveBridgeServerMsg> {
        self.events_tx.subscribe()
    }

    pub async fn stop(&self) {
        self.active.store(false, Ordering::SeqCst);
        if let Some(tx) = self.active_task_cancel.lock().await.take() {
            let _ = tx.send(true);
        }
    }

    pub async fn start_with_key(
        &self,
        gemini_api_key: String,
        desktop: Arc<BotDesktopManager>,
        phone_bridge: Arc<PhoneBridge>,
        system_instruction: String,
    ) -> Result<(tokio::sync::mpsc::Sender<LiveBridgeClientMsg>, String)> {
        self.stop().await;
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
            if let Ok((ws, _)) = tokio_tungstenite::connect_async(req).await {
                used_model = model.to_string();
                connected_ws = Some(ws);
                break;
            }
        }
        let ws = connected_ws.ok_or_else(|| anyhow!("Failed connecting to Gemini Live BidiGenerateContent WebSocket"))?;
        let (mut sink, mut stream) = ws.split();
        let setup_msg = build_gemini_live_setup_payload(&used_model, &system_instruction);
        sink.send(Message::Text(setup_msg.to_string())).await?;

        let (client_tx, mut client_rx) = tokio::sync::mpsc::channel::<LiveBridgeClientMsg>(64);
        let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
        *self.active_task_cancel.lock().await = Some(cancel_tx);
        self.active.store(true, Ordering::SeqCst);
        desktop.start_skydive_live_feed();
        let events_tx = self.events_tx.clone();
        let _ = events_tx.send(LiveBridgeServerMsg::Ready {
            model: used_model.clone(),
        });

        let active_flag = Arc::new(AtomicBool::new(true));
        let active_flag_inner = Arc::clone(&active_flag);

        tokio::spawn(async move {
            let sink = Arc::new(tokio::sync::Mutex::new(sink));
            let mut frame_tick = tokio::time::interval(std::time::Duration::from_millis(950));
            frame_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut last_seq_hash = String::new();
            let mut pending_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();

            loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            break;
                        }
                    }
                    _ = frame_tick.tick() => {
                        if let Ok(snap) = desktop.latest_skydive_frame(false).await {
                            if snap.captured_at != last_seq_hash {
                                last_seq_hash = snap.captured_at.clone();
                                if let Some((_, b64)) = snap.data_url.split_once(";base64,") {
                                    let msg = build_gemini_live_video_frame_msg(b64);
                                    let _ = sink.lock().await.send(Message::Text(msg.to_string())).await;
                                }
                            }
                        }
                    }
                    Some(cmsg) = client_rx.recv() => {
                        match cmsg {
                            LiveBridgeClientMsg::AudioPcm16 { base64_pcm } => {
                                let msg = build_gemini_live_audio_msg(&base64_pcm);
                                let _ = sink.lock().await.send(Message::Text(msg.to_string())).await;
                            }
                            LiveBridgeClientMsg::TextTurn { text } => {
                                let payload = json!({
                                    "clientContent": {
                                        "turns": [{ "role": "user", "parts": [{ "text": text }] }],
                                        "turnComplete": true
                                    }
                                });
                                let _ = sink.lock().await.send(Message::Text(payload.to_string())).await;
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
                    Some(ws_res) = stream.next() => {
                        let Ok(msg) = ws_res else { break; };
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
                                let name = fc.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                                let d_clone = Arc::clone(&desktop);
                                let p_clone = Arc::clone(&phone_bridge);
                                let sink_clone = Arc::clone(&sink);
                                let ev_clone = events_tx.clone();
                                let h = tokio::spawn(async move {
                                    let res = dispatch_gemini_live_tool(&d_clone, &p_clone, &name, &args).await;
                                    let (ok, resp_val, summary) = match res {
                                        Ok(v) => (true, v.clone(), v.to_string().chars().take(120).collect()),
                                        Err(e) => (false, json!({ "ok": false, "error": e.to_string() }), e.to_string()),
                                    };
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
            active_flag_inner.store(false, Ordering::SeqCst);
        });

        Ok((client_tx, used_model))
    }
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
            if merged.get("desktop").is_none() && merged.get("x").is_some() {
                merged["desktop"] = json!(true);
                merged["screen_x"] = merged["x"].clone();
                merged["screen_y"] = merged["y"].clone();
            }
            let st = desktop.execute_action(&merged).await?;
            Ok(json!({
                "ok": true,
                "active_window": st.active_window_title,
                "action": st.cursor_action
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
}
