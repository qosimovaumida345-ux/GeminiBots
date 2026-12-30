use crate::db::Database;
use crate::tools::grep_text;
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use futures::{SinkExt, StreamExt};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tokio::task::JoinHandle;
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserProfileRecord {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub user_data_dir: String,
    pub last_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub is_detected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_detected_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_status: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl BrowserProfileRecord {
    pub fn to_summary(&self) -> crate::models::BrowserProfileSummary {
        crate::models::BrowserProfileSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            browser_family: self.browser_family.clone(),
            profile_directory: self.profile_directory.clone(),
            account_email: self.account_email.clone(),
            is_detected: self.is_detected,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotBrowserPermissionRecord {
    pub bot_id: String,
    pub profile_id: String,
    pub permission: String,
    pub granted_by: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConsoleErrorEntry {
    pub category: String, // "console"
    pub level: String,
    pub text: String,
    pub message: String,
    pub url: Option<String>,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NetworkFailureEntry {
    pub url: String,
    pub method: String,
    pub status: Option<i64>,
    pub category: String, // "cors" | "http_5xx" | "network"
    pub message: String,
    pub error_text: String,
    pub reason: String,
    pub timestamp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandoverChallenge {
    pub reason: String, // "login" | "2fa" | "captcha" | "manual"
    pub message: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PickedElementInfo {
    pub selector: String,
    pub tag: String,
    pub id: String,
    pub classes: Vec<String>,
    pub text: String,
    pub aria_label: String,
    pub outer_html: String,
    pub rect: Value,
    pub matched_source_hints: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserActionSafety {
    pub approved_test_origin: bool,
    pub is_local_origin: bool,
    pub is_dangerous_external: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ActiveCdpBrowserSession {
    pub profile_id: String,
    pub source_profile_id: Option<String>,
    pub profile_dir: PathBuf,
    pub port: u16,
    pub pid: u32,
    pub spawned_by_us: bool,
    pub ws_url: String,
    pub current_url: String,
    pub current_title: String,
    pub window_hwnd: Option<isize>,
    pub side_by_side: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CdpKeySpec {
    pub key: String,
    pub code: String,
    pub vk: i64,
    pub text: Option<String>,
    pub modifiers: i64,
}

fn single_char_key_spec(ch: char) -> Option<(String, String, i64, bool)> {
    match ch {
        'a'..='z' => {
            let up = ch.to_ascii_uppercase();
            Some((ch.to_string(), format!("Key{up}"), up as i64, false))
        }
        'A'..='Z' => Some((ch.to_string(), format!("Key{ch}"), ch as i64, true)),
        '0'..='9' => Some((ch.to_string(), format!("Digit{ch}"), ch as i64, false)),
        ' ' => Some((" ".into(), "Space".into(), 32, false)),
        '-' => Some(("-".into(), "Minus".into(), 189, false)),
        '_' => Some(("_".into(), "Minus".into(), 189, true)),
        '=' => Some(("=".into(), "Equal".into(), 187, false)),
        '+' => Some(("+".into(), "Equal".into(), 187, true)),
        '[' => Some(("[".into(), "BracketLeft".into(), 219, false)),
        '{' => Some(("{".into(), "BracketLeft".into(), 219, true)),
        ']' => Some(("]".into(), "BracketRight".into(), 221, false)),
        '}' => Some(("}".into(), "BracketRight".into(), 221, true)),
        '\\' => Some(("\\".into(), "Backslash".into(), 220, false)),
        '|' => Some(("|".into(), "Backslash".into(), 220, true)),
        ';' => Some((";".into(), "Semicolon".into(), 186, false)),
        ':' => Some((":".into(), "Semicolon".into(), 186, true)),
        '\'' => Some(("'".into(), "Quote".into(), 222, false)),
        '"' => Some(("\"".into(), "Quote".into(), 222, true)),
        ',' => Some((",".into(), "Comma".into(), 188, false)),
        '<' => Some(("<".into(), "Comma".into(), 188, true)),
        '.' => Some((".".into(), "Period".into(), 190, false)),
        '>' => Some((">".into(), "Period".into(), 190, true)),
        '/' => Some(("/".into(), "Slash".into(), 191, false)),
        '?' => Some(("?".into(), "Slash".into(), 191, true)),
        '`' => Some(("`".into(), "Backquote".into(), 192, false)),
        '~' => Some(("~".into(), "Backquote".into(), 192, true)),
        '!' => Some(("!".into(), "Digit1".into(), 49, true)),
        '@' => Some(("@".into(), "Digit2".into(), 50, true)),
        '#' => Some(("#".into(), "Digit3".into(), 51, true)),
        '$' => Some(("$".into(), "Digit4".into(), 52, true)),
        '%' => Some(("%".into(), "Digit5".into(), 53, true)),
        '^' => Some(("^".into(), "Digit6".into(), 54, true)),
        '&' => Some(("&".into(), "Digit7".into(), 55, true)),
        '*' => Some(("*".into(), "Digit8".into(), 56, true)),
        '(' => Some(("(".into(), "Digit9".into(), 57, true)),
        ')' => Some((")".into(), "Digit0".into(), 48, true)),
        _ => None,
    }
}

pub fn cdp_key_spec(key_input: &str) -> Result<CdpKeySpec> {
    if key_input == " " {
        return Ok(CdpKeySpec {
            key: " ".into(),
            code: "Space".into(),
            vk: 32,
            text: Some(" ".into()),
            modifiers: 0,
        });
    }
    let trimmed = key_input.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("press_key requires a non-empty key name"));
    }

    let parts: Vec<&str> = if trimmed.contains('+') && trimmed.len() > 1 {
        trimmed.split('+').map(str::trim).filter(|s| !s.is_empty()).collect()
    } else {
        vec![trimmed]
    };
    if parts.is_empty() {
        return Err(anyhow!("press_key requires a non-empty key name"));
    }

    let mut modifiers: i64 = 0;
    let main_part = if parts.len() > 1 {
        for &m in &parts[..parts.len() - 1] {
            match m.to_ascii_lowercase().as_str() {
                "alt" | "option" => modifiers |= 1,
                "ctrl" | "control" => modifiers |= 2,
                "meta" | "win" | "cmd" | "command" | "super" => modifiers |= 4,
                "shift" => modifiers |= 8,
                other => return Err(anyhow!("Unknown key modifier '{other}' in '{key_input}'")),
            }
        }
        parts[parts.len() - 1]
    } else {
        parts[0]
    };

    let lower = main_part.to_ascii_lowercase();
    let has_non_shift_mod = (modifiers & (1 | 2 | 4)) != 0;

    let (key, code, vk, printable_text, implied_shift): (String, String, i64, Option<String>, bool) =
        match lower.as_str() {
            "enter" | "return" => ("Enter".into(), "Enter".into(), 13, Some("\r".into()), false),
            "tab" => ("Tab".into(), "Tab".into(), 9, None, false),
            "escape" | "esc" => ("Escape".into(), "Escape".into(), 27, None, false),
            "backspace" => ("Backspace".into(), "Backspace".into(), 8, None, false),
            "space" | "spacebar" => (" ".into(), "Space".into(), 32, Some(" ".into()), false),
            "delete" | "del" => ("Delete".into(), "Delete".into(), 46, None, false),
            "insert" | "ins" => ("Insert".into(), "Insert".into(), 45, None, false),
            "home" => ("Home".into(), "Home".into(), 36, None, false),
            "end" => ("End".into(), "End".into(), 35, None, false),
            "pageup" | "page_up" | "pgup" => ("PageUp".into(), "PageUp".into(), 33, None, false),
            "pagedown" | "page_down" | "pgdn" => ("PageDown".into(), "PageDown".into(), 34, None, false),
            "arrowup" | "up" => ("ArrowUp".into(), "ArrowUp".into(), 38, None, false),
            "arrowdown" | "down" => ("ArrowDown".into(), "ArrowDown".into(), 40, None, false),
            "arrowleft" | "left" => ("ArrowLeft".into(), "ArrowLeft".into(), 37, None, false),
            "arrowright" | "right" => ("ArrowRight".into(), "ArrowRight".into(), 39, None, false),
            "capslock" => ("CapsLock".into(), "CapsLock".into(), 20, None, false),
            "numlock" => ("NumLock".into(), "NumLock".into(), 144, None, false),
            "scrolllock" => ("ScrollLock".into(), "ScrollLock".into(), 145, None, false),
            "pause" => ("Pause".into(), "Pause".into(), 19, None, false),
            "printscreen" | "prtsc" => ("PrintScreen".into(), "PrintScreen".into(), 44, None, false),
            "contextmenu" | "apps" => ("ContextMenu".into(), "ContextMenu".into(), 93, None, false),
            "shift" | "shiftleft" => ("Shift".into(), "ShiftLeft".into(), 16, None, false),
            "shiftright" => ("Shift".into(), "ShiftRight".into(), 16, None, false),
            "control" | "ctrl" | "controlleft" => ("Control".into(), "ControlLeft".into(), 17, None, false),
            "controlright" => ("Control".into(), "ControlRight".into(), 17, None, false),
            "alt" | "altleft" => ("Alt".into(), "AltLeft".into(), 18, None, false),
            "altright" => ("Alt".into(), "AltRight".into(), 18, None, false),
            "meta" | "win" | "cmd" | "command" | "super" | "metaleft" => ("Meta".into(), "MetaLeft".into(), 91, None, false),
            "plus" => ("+".into(), "Equal".into(), 187, Some("+".into()), true),
            "minus" => ("-".into(), "Minus".into(), 189, Some("-".into()), false),
            _ if lower.starts_with('f') && lower.len() <= 3 && lower[1..].chars().all(|c| c.is_ascii_digit()) => {
                let n: i64 = lower[1..].parse().map_err(|_| anyhow!("Unknown key '{key_input}'"))?;
                if (1..=24).contains(&n) {
                    let fname = format!("F{n}");
                    (fname.clone(), fname, 111 + n, None, false)
                } else {
                    return Err(anyhow!("Unknown function key '{key_input}'"));
                }
            }
            _ => {
                let mut chars = main_part.chars();
                if let (Some(ch), None) = (chars.next(), chars.next()) {
                    if let Some((k, c, vk, shifted)) = single_char_key_spec(ch) {
                        (k.clone(), c, vk, Some(k), shifted)
                    } else if !ch.is_control() {
                        let s = ch.to_string();
                        (s.clone(), String::new(), 0, Some(s), false)
                    } else {
                        return Err(anyhow!("Unsupported control character key '{key_input}'"));
                    }
                } else {
                    return Err(anyhow!("Unknown key '{key_input}'"));
                }
            }
        };

    if implied_shift {
        modifiers |= 8;
    }
    let text = if has_non_shift_mod {
        None
    } else {
        printable_text
    };

    Ok(CdpKeySpec {
        key,
        code,
        vk,
        text,
        modifiers,
    })
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CachedDomRef {
    pub ref_id: String,
    pub role: String,
    pub tag: String,
    pub name: String,
    pub value: String,
    pub href: Option<String>,
    pub selector: String,
    pub rect: Value,
    #[serde(default)]
    pub frame_index: Option<usize>,
    #[serde(default)]
    pub backend_node_id: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct CdpTargetMeta {
    pub target_id: String,
    pub target_type: String,
    pub url: String,
    pub title: String,
    pub attached: bool,
    pub opener_id: Option<String>,
    pub last_active_seq: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ViewportSpec {
    pub name: Option<String>,
    pub width: i64,
    pub height: i64,
    #[serde(default)]
    pub device_scale_factor: Option<f64>,
    #[serde(default)]
    pub mobile: Option<bool>,
}

pub fn parse_viewport_specs(raw: &[Value]) -> Vec<ViewportSpec> {
    let mut out = Vec::new();
    for item in raw {
        if let Some(label) = item.as_str() {
            let spec = match label.trim().to_ascii_lowercase().as_str() {
                "mobile" | "phone" => ViewportSpec {
                    name: Some("mobile".into()),
                    width: 390,
                    height: 844,
                    device_scale_factor: Some(2.0),
                    mobile: Some(true),
                },
                "tablet" => ViewportSpec {
                    name: Some("tablet".into()),
                    width: 768,
                    height: 1024,
                    device_scale_factor: Some(1.0),
                    mobile: Some(false),
                },
                _ => ViewportSpec {
                    name: Some("desktop".into()),
                    width: 1280,
                    height: 800,
                    device_scale_factor: Some(1.0),
                    mobile: Some(false),
                },
            };
            out.push(spec);
        } else if let Ok(spec) = serde_json::from_value::<ViewportSpec>(item.clone()) {
            if spec.width > 0 && spec.height > 0 {
                out.push(spec);
            }
        }
    }
    out
}

#[derive(Default)]
pub struct CdpTelemetryBuffers {
    pub connected: bool,
    pub active_url: String,
    pub current_title: String,
    pub active_target_id: Option<String>,
    pub console_errors: VecDeque<ConsoleErrorEntry>,
    pub network_failures: VecDeque<NetworkFailureEntry>,
    pub handover_required: bool,
    pub handover_challenge: Option<HandoverChallenge>,
    pub picker_active: bool,
    pub last_picked_element: Option<PickedElementInfo>,
    pub cached_refs: Vec<CachedDomRef>,
    pub last_dialog: Option<Value>,
}

pub struct PersistentCdpConn {
    pub base_ws_url: String,
    next_id: Arc<AtomicU64>,
    out_tx: tokio::sync::mpsc::UnboundedSender<String>,
    pending: Arc<tokio::sync::Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Value>>>>,
    attached_sessions: Arc<tokio::sync::Mutex<HashMap<String, String>>>,
    target_meta: Arc<tokio::sync::Mutex<HashMap<String, CdpTargetMeta>>>,
    buffers: Arc<Mutex<CdpTelemetryBuffers>>,
    telemetry_sink: Arc<Mutex<Arc<Mutex<CdpTelemetryBuffers>>>>,
    event_seq: Arc<AtomicU64>,
    dead: Arc<AtomicBool>,
    reader_task: Mutex<Option<JoinHandle<()>>>,
    writer_task: Mutex<Option<JoinHandle<()>>>,
}

static GLOBAL_CDP_POOL: OnceLock<tokio::sync::Mutex<HashMap<String, Arc<PersistentCdpConn>>>> =
    OnceLock::new();

fn global_cdp_pool() -> &'static tokio::sync::Mutex<HashMap<String, Arc<PersistentCdpConn>>> {
    GLOBAL_CDP_POOL.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}

impl PersistentCdpConn {
    pub fn is_dead(&self) -> bool {
        self.dead.load(Ordering::SeqCst)
    }

    pub async fn shutdown(&self) {
        self.dead.store(true, Ordering::SeqCst);
        if let Ok(mut g) = self.reader_task.lock() {
            if let Some(h) = g.take() {
                h.abort();
            }
        }
        if let Ok(mut g) = self.writer_task.lock() {
            if let Some(h) = g.take() {
                h.abort();
            }
        }
        let mut p = self.pending.lock().await;
        p.clear();
    }

    pub async fn connect(
        base_ws_url: &str,
        buffers: Arc<Mutex<CdpTelemetryBuffers>>,
    ) -> Result<Arc<Self>> {
        let (ws, _) = tokio::time::timeout(
            std::time::Duration::from_secs(21),
            connect_async(base_ws_url),
        )
        .await
        .map_err(|_| anyhow!("CDP WebSocket connect timeout (if Chrome consent modal appeared, click Allow and retry)"))??;

        let (mut ws_sink, mut ws_stream) = ws.split();
        let (out_tx, mut out_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let pending: Arc<tokio::sync::Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Value>>>> =
            Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let attached_sessions = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let target_meta = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let event_seq = Arc::new(AtomicU64::new(1));
        let next_id = Arc::new(AtomicU64::new(10));
        let dead = Arc::new(AtomicBool::new(false));
        let telemetry_sink = Arc::new(Mutex::new(buffers.clone()));

        let writer_dead = dead.clone();
        let writer_task = tokio::spawn(async move {
            while let Some(txt) = out_rx.recv().await {
                if ws_sink.send(Message::Text(txt)).await.is_err() {
                    writer_dead.store(true, Ordering::SeqCst);
                    break;
                }
            }
            let _ = ws_sink.close().await;
            writer_dead.store(true, Ordering::SeqCst);
        });

        let r_pending = pending.clone();
        let r_attached = attached_sessions.clone();
        let r_targets = target_meta.clone();
        let r_buffers = buffers.clone();
        let r_sink = telemetry_sink.clone();
        let r_seq = event_seq.clone();
        let r_next_id = next_id.clone();
        let r_dead = dead.clone();
        let r_tx = out_tx.clone();
        let is_browser_ws = !base_ws_url.contains("/devtools/page/");

        let reader_task = tokio::spawn(async move {
            let mut req_meta: HashMap<String, (String, String)> = HashMap::new();
            while let Some(msg_res) = ws_stream.next().await {
                let txt = match msg_res {
                    Ok(Message::Text(t)) => t,
                    Ok(Message::Close(_)) | Err(_) => break,
                    _ => continue,
                };
                let Ok(ev) = serde_json::from_str::<Value>(&txt) else {
                    continue;
                };
                if let Some(id) = ev.get("id").and_then(|v| v.as_u64()) {
                    if let Some(tx) = r_pending.lock().await.remove(&id) {
                        let _ = tx.send(ev);
                    }
                    continue;
                }
                let Some(method) = ev.get("method").and_then(|v| v.as_str()) else {
                    continue;
                };
                let ev_sid = ev
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let params = ev.get("params").cloned().unwrap_or(json!({}));

                match method {
                    "Target.attachedToTarget" => {
                        if let (Some(sid), Some(ti)) = (
                            params.get("sessionId").and_then(|v| v.as_str()),
                            params.get("targetInfo"),
                        ) {
                            let tid = ti
                                .get("targetId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let ttype = ti
                                .get("type")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let turl = ti
                                .get("url")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let ttitle = ti
                                .get("title")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if !tid.is_empty() {
                                r_attached.lock().await.insert(tid.clone(), sid.to_string());
                                let seq = r_seq.fetch_add(1, Ordering::SeqCst);
                                r_targets.lock().await.insert(
                                    tid.clone(),
                                    CdpTargetMeta {
                                        target_id: tid.clone(),
                                        target_type: ttype.clone(),
                                        url: turl.clone(),
                                        title: ttitle.clone(),
                                        attached: true,
                                        opener_id: ti
                                            .get("openerId")
                                            .and_then(|v| v.as_str())
                                            .map(String::from),
                                        last_active_seq: seq,
                                    },
                                );
                                if ttype == "page" && !turl.starts_with("devtools://") {
                                    // Enable per-target observability domains automatically over the same multiplexed WS
                                    for dom in ["Runtime.enable", "Network.enable", "Log.enable", "Page.enable"] {
                                        let id = r_next_id.fetch_add(1, Ordering::SeqCst);
                                        let _ = r_tx.send(
                                            json!({
                                                "id": id,
                                                "sessionId": sid,
                                                "method": dom,
                                                "params": {}
                                            })
                                            .to_string(),
                                        );
                                    }
                                }
                            }
                        }
                    }
                    "Target.detachedFromTarget" => {
                        if let Some(tid) = params.get("targetId").and_then(|v| v.as_str()) {
                            r_attached.lock().await.remove(tid);
                            if let Some(m) = r_targets.lock().await.get_mut(tid) {
                                m.attached = false;
                            }
                        }
                    }
                    "Target.targetCreated" | "Target.targetInfoChanged" => {
                        if let Some(ti) = params.get("targetInfo") {
                            let tid = ti
                                .get("targetId")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if !tid.is_empty() {
                                let ttype = ti
                                    .get("type")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let turl = ti
                                    .get("url")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let ttitle = ti
                                    .get("title")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let attached = ti
                                    .get("attached")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false);
                                let seq = r_seq.fetch_add(1, Ordering::SeqCst);
                                let mut map = r_targets.lock().await;
                                let entry = map.entry(tid.clone()).or_insert_with(|| CdpTargetMeta {
                                    target_id: tid.clone(),
                                    ..Default::default()
                                });
                                let url_changed = entry.url != turl && !turl.is_empty();
                                entry.target_type = ttype.clone();
                                entry.url = turl.clone();
                                entry.title = ttitle.clone();
                                entry.attached = entry.attached || attached;
                                entry.opener_id = ti
                                    .get("openerId")
                                    .and_then(|v| v.as_str())
                                    .map(String::from);
                                if url_changed || method == "Target.targetCreated" {
                                    entry.last_active_seq = seq;
                                }
                                drop(map);
                                let active_buf = r_sink
                                    .lock()
                                    .ok()
                                    .map(|g| g.clone())
                                    .unwrap_or_else(|| r_buffers.clone());
                                if ttype == "page" && !turl.starts_with("devtools://") {
                                    if let Ok(mut b) = active_buf.lock() {
                                        if b.active_target_id.as_deref() == Some(tid.as_str())
                                            || (b.active_target_id.is_none() && url_changed)
                                        {
                                            if !turl.is_empty() {
                                                b.active_url = turl;
                                            }
                                            if !ttitle.is_empty() {
                                                b.current_title = ttitle;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "Target.targetDestroyed" => {
                        if let Some(tid) = params.get("targetId").and_then(|v| v.as_str()) {
                            r_attached.lock().await.remove(tid);
                            r_targets.lock().await.remove(tid);
                            let active_buf = r_sink
                                .lock()
                                .ok()
                                .map(|g| g.clone())
                                .unwrap_or_else(|| r_buffers.clone());
                            if let Ok(mut b) = active_buf.lock() {
                                if b.active_target_id.as_deref() == Some(tid) {
                                    b.active_target_id = None;
                                }
                            };
                        }
                    }
                    "Page.javascriptDialogOpening" => {
                        let dlg_type = params
                            .get("type")
                            .and_then(|v| v.as_str())
                            .unwrap_or("alert")
                            .to_string();
                        let message = params
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let accept = matches!(dlg_type.as_str(), "alert" | "beforeunload");
                        let active_buf = r_sink
                            .lock()
                            .ok()
                            .map(|g| g.clone())
                            .unwrap_or_else(|| r_buffers.clone());
                        if let Ok(mut b) = active_buf.lock() {
                            b.last_dialog = Some(json!({
                                "type": dlg_type,
                                "message": message,
                                "url": params.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                                "accepted": accept,
                                "handled": true,
                                "timestamp": Utc::now().to_rfc3339(),
                            }));
                        }
                        if matches!(dlg_type.as_str(), "alert" | "beforeunload" | "confirm" | "prompt") {
                            let id = r_next_id.fetch_add(1, Ordering::SeqCst);
                            let mut cmd = json!({
                                "id": id,
                                "method": "Page.handleJavaScriptDialog",
                                "params": { "accept": accept }
                            });
                            if let Some(ref sid) = ev_sid {
                                cmd["sessionId"] = json!(sid);
                            }
                            let _ = r_tx.send(cmd.to_string());
                        }
                    }
                    "Page.navigatedWithinDocument" => {
                        if let Some(u) = params.get("url").and_then(|v| v.as_str()) {
                            let active_buf = r_sink
                                .lock()
                                .ok()
                                .map(|g| g.clone())
                                .unwrap_or_else(|| r_buffers.clone());
                            let matches_active = if let Some(ref sid) = ev_sid {
                                let active_tid = active_buf
                                    .lock()
                                    .ok()
                                    .and_then(|b| b.active_target_id.clone());
                                if let Some(tid) = active_tid {
                                    r_attached.lock().await.get(&tid).map(|s| s.as_str())
                                        == Some(sid.as_str())
                                } else {
                                    true
                                }
                            } else {
                                true
                            };
                            if matches_active {
                                if let Ok(mut b) = active_buf.lock() {
                                    b.active_url = u.to_string();
                                }
                            }
                        }
                    }
                    _ => {}
                }

                // Filter top-level Page.frameNavigated / console / network events into active telemetry sink
                let active_buf = r_sink
                    .lock()
                    .ok()
                    .map(|g| g.clone())
                    .unwrap_or_else(|| r_buffers.clone());
                process_cdp_event_scoped(ev_sid.as_deref(), method, &params, &active_buf, &mut req_meta);
            }
            r_dead.store(true, Ordering::SeqCst);
            let mut p = r_pending.lock().await;
            p.clear();
        });

        let conn = Arc::new(Self {
            base_ws_url: base_ws_url.to_string(),
            next_id,
            out_tx,
            pending,
            attached_sessions,
            target_meta,
            buffers,
            telemetry_sink,
            event_seq,
            dead,
            reader_task: Mutex::new(Some(reader_task)),
            writer_task: Mutex::new(Some(writer_task)),
        });

        if is_browser_ws {
            // Enable browser-wide target discovery & flatten auto-attach; gracefully ignore if unsupported
            let _ = conn
                .call_raw_timeout(
                    None,
                    "Target.setDiscoverTargets",
                    json!({ "discover": true }),
                    std::time::Duration::from_millis(1200),
                )
                .await;
            let _ = conn
                .call_raw_timeout(
                    None,
                    "Target.setAutoAttach",
                    json!({
                        "autoAttach": true,
                        "waitForDebuggerOnStart": false,
                        "flatten": true
                    }),
                    std::time::Duration::from_millis(1200),
                )
                .await;
        }

        Ok(conn)
    }

    pub async fn call_raw_timeout(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        timeout: std::time::Duration,
    ) -> Result<Value> {
        if self.is_dead() {
            return Err(anyhow!("Persistent CDP WebSocket connection is closed"));
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let mut cmd = json!({
            "id": id,
            "method": method,
            "params": params
        });
        if let Some(sid) = session_id {
            cmd["sessionId"] = json!(sid);
        }
        if self.out_tx.send(cmd.to_string()).is_err() {
            self.pending.lock().await.remove(&id);
            self.dead.store(true, Ordering::SeqCst);
            return Err(anyhow!("CDP WebSocket writer channel closed"));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(_)) => Err(anyhow!("CDP response channel dropped ({method})")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(anyhow!("Timed out waiting for CDP response ({method})"))
            }
        }
    }

    pub async fn call(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        let v = self
            .call_raw_timeout(
                session_id,
                method,
                params,
                std::time::Duration::from_secs(8),
            )
            .await?;
        if let Some(err) = v.get("error") {
            return Err(anyhow!("CDP error: {err}"));
        }
        Ok(v.get("result").cloned().unwrap_or(json!({})))
    }

    pub async fn ensure_attached_session(&self, target_id: &str) -> Result<String> {
        if let Some(sid) = self.attached_sessions.lock().await.get(target_id).cloned() {
            return Ok(sid);
        }
        let res = self
            .call(
                None,
                "Target.attachToTarget",
                json!({ "targetId": target_id, "flatten": true }),
            )
            .await?;
        let sid = res
            .get("sessionId")
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| anyhow!("CDP Target.attachToTarget did not return sessionId"))?;
        self.attached_sessions
            .lock()
            .await
            .insert(target_id.to_string(), sid.clone());
        let acked = self.enable_target_domains(&sid).await;
        tracing::debug!("CDP target {target_id} session {sid} acked {acked}/4 domains");
        Ok(sid)
    }

    /// Enables Runtime, Network, Log, and Page domains on a target session,
    /// verifying CDP response payloads contain NO `error` before incrementing acked count.
    pub async fn enable_target_domains(&self, session_id: &str) -> u8 {
        let mut acked = 0u8;
        for method in [
            "Runtime.enable",
            "Network.enable",
            "Log.enable",
            "Page.enable",
        ] {
            if let Ok(resp) = self
                .call_raw_timeout(
                    Some(session_id),
                    method,
                    json!({}),
                    std::time::Duration::from_millis(1800),
                )
                .await
            {
                if resp.get("error").is_none() && resp.get("result").is_some() {
                    acked = acked.saturating_add(1);
                }
            }
        }
        acked
    }

    pub fn bind_buffers(&self, target: Arc<Mutex<CdpTelemetryBuffers>>) {
        let already_bound = self
            .telemetry_sink
            .lock()
            .ok()
            .is_some_and(|g| Arc::ptr_eq(&*g, &target));
        if already_bound {
            return;
        }
        let current_arc = self
            .telemetry_sink
            .lock()
            .ok()
            .map(|g| g.clone())
            .unwrap_or_else(|| self.buffers.clone());
        if !Arc::ptr_eq(&current_arc, &target) {
            if let (Ok(src), Ok(mut dst)) = (current_arc.lock(), target.lock()) {
                if dst.active_url.is_empty() && !src.active_url.is_empty() {
                    dst.active_url = src.active_url.clone();
                }
                if dst.current_title.is_empty() && !src.current_title.is_empty() {
                    dst.current_title = src.current_title.clone();
                }
                if dst.active_target_id.is_none() {
                    dst.active_target_id = src.active_target_id.clone();
                }
                for e in &src.console_errors {
                    push_console_entry_locked(&mut dst, e.clone());
                }
                for n in &src.network_failures {
                    push_network_failure_locked(&mut dst, n.clone());
                }
            }
        }
        if let Ok(mut sink) = self.telemetry_sink.lock() {
            *sink = target;
        }
    }

    pub async fn bump_target_activity(&self, target_id: &str) {
        let seq = self.event_seq.fetch_add(1, Ordering::SeqCst);
        let mut map = self.target_meta.lock().await;
        if let Some(m) = map.get_mut(target_id) {
            m.last_active_seq = seq;
        }
    }
}

pub struct BrowserCdpManager {
    pub session: tokio::sync::Mutex<Option<ActiveCdpBrowserSession>>,
    pub cdp_conn: tokio::sync::Mutex<Option<Arc<PersistentCdpConn>>>,
    pub buffers: Arc<Mutex<CdpTelemetryBuffers>>,
    pub session_allowed_profiles: Mutex<HashSet<(String, String)>>,
    pub listener_task: Mutex<Option<JoinHandle<()>>>,
    #[cfg(windows)]
    pub job_guard: Mutex<Option<crate::tools::JobGuard>>,
}

pub const DEFAULT_BROWSER_BOT_ID: &str = "direct_model";

pub fn canonicalize_bot_id_with_conn(conn: &rusqlite::Connection, bot_id: &str) -> String {
    let trimmed = bot_id.trim();
    if trimmed.is_empty() {
        return DEFAULT_BROWSER_BOT_ID.to_string();
    }
    // A bot's display name or slug must never inherit a virtual actor's grant.
    if matches!(trimmed, "deepdive" | DEFAULT_BROWSER_BOT_ID) {
        return trimmed.to_string();
    }
    conn.query_row(
        "SELECT id FROM bots WHERE id = ?1 OR LOWER(slug) = LOWER(?1) OR LOWER(name) = LOWER(?1) LIMIT 1",
        params![trimmed],
        |r| r.get::<_, String>(0),
    )
    .unwrap_or_else(|_| trimmed.to_string())
}

pub fn canonicalize_bot_id(db: &Database, bot_id: &str) -> String {
    db.conn
        .lock()
        .map(|conn| canonicalize_bot_id_with_conn(&conn, bot_id))
        .unwrap_or_else(|_| {
            let t = bot_id.trim();
            if t.is_empty() {
                DEFAULT_BROWSER_BOT_ID.to_string()
            } else {
                t.to_string()
            }
        })
}

pub fn compute_permission_projection(
    desired: &str,
    connected_profile_id: Option<&str>,
    profile_id: &str,
    session_allowed: bool,
) -> (&'static str, &'static str) {
    let d = desired.trim().to_ascii_lowercase();
    if d == "deny" {
        return ("deny", "denied");
    }
    if connected_profile_id.is_some_and(|cid| cid == profile_id) {
        return ("allow", "active");
    }
    if d == "allow" || session_allowed {
        return ("allow", "disconnected");
    }
    ("ask", "pending")
}

impl Default for BrowserCdpManager {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserCdpManager {
    pub fn new() -> Self {
        Self {
            session: tokio::sync::Mutex::new(None),
            cdp_conn: tokio::sync::Mutex::new(None),
            buffers: Arc::new(Mutex::new(CdpTelemetryBuffers::default())),
            session_allowed_profiles: Mutex::new(HashSet::new()),
            listener_task: Mutex::new(None),
            #[cfg(windows)]
            job_guard: Mutex::new(None),
        }
    }

    pub fn is_profile_session_allowed_for_bot(&self, bot_id: &str, profile_id: &str) -> bool {
        let b = bot_id.trim();
        let p = profile_id.trim();
        if p.is_empty() {
            return false;
        }
        let key_bot = if b.is_empty() { DEFAULT_BROWSER_BOT_ID } else { b };
        self.session_allowed_profiles
            .lock()
            .map(|s| s.contains(&(key_bot.to_string(), p.to_string())))
            .unwrap_or(false)
    }

    pub fn allow_profile_for_bot_session(&self, bot_id: &str, profile_id: &str) {
        let b = bot_id.trim();
        let p = profile_id.trim();
        if p.is_empty() {
            return;
        }
        let key_bot = if b.is_empty() { DEFAULT_BROWSER_BOT_ID } else { b };
        if let Ok(mut s) = self.session_allowed_profiles.lock() {
            s.insert((key_bot.to_string(), p.to_string()));
        }
    }

    pub fn revoke_profile_session_allow(&self, bot_id: &str, profile_id: &str) {
        let b = bot_id.trim();
        let p = profile_id.trim();
        if p.is_empty() {
            return;
        }
        if let Ok(mut s) = self.session_allowed_profiles.lock() {
            if b.is_empty() || b == "*" {
                s.retain(|(_, pid)| pid != p);
            } else {
                s.remove(&(b.to_string(), p.to_string()));
            }
        }
    }

    pub fn revoke_all_for_bot_session(&self, bot_id: &str) {
        let b = bot_id.trim();
        if b.is_empty() {
            return;
        }
        if let Ok(mut s) = self.session_allowed_profiles.lock() {
            s.retain(|(bid, _)| bid != b);
        }
    }

    pub fn is_profile_session_allowed(&self, profile_id: &str) -> bool {
        self.is_profile_session_allowed_for_bot(DEFAULT_BROWSER_BOT_ID, profile_id)
    }

    pub fn allow_profile_for_session(&self, profile_id: &str) {
        self.allow_profile_for_bot_session(DEFAULT_BROWSER_BOT_ID, profile_id);
    }

    pub fn list_session_allowed_entries(&self) -> Vec<(String, String)> {
        self.session_allowed_profiles
            .lock()
            .map(|s| {
                let mut v: Vec<(String, String)> = s.iter().cloned().collect();
                v.sort();
                v
            })
            .unwrap_or_default()
    }

    pub fn list_session_allowed_profiles(&self) -> Vec<String> {
        self.session_allowed_profiles
            .lock()
            .map(|s| {
                let mut uniq: Vec<String> = s.iter().map(|(_, p)| p.clone()).collect();
                uniq.sort();
                uniq.dedup();
                uniq
            })
            .unwrap_or_default()
    }

    pub async fn ensure_conn(&self, base_ws_url: &str) -> Result<Arc<PersistentCdpConn>> {
        let mut guard = self.cdp_conn.lock().await;
        if let Some(existing) = guard.as_ref() {
            if existing.base_ws_url == base_ws_url && !existing.is_dead() {
                existing.bind_buffers(self.buffers.clone());
                return Ok(existing.clone());
            }
            existing.shutdown().await;
            *guard = None;
        }
        // Check global pool in case cdp_call already holds the single live WS to this Chrome instance
        {
            let mut pool = global_cdp_pool().lock().await;
            if let Some(existing) = pool.get(base_ws_url).cloned() {
                if !existing.is_dead() {
                    existing.bind_buffers(self.buffers.clone());
                    *guard = Some(existing.clone());
                    return Ok(existing);
                }
                pool.remove(base_ws_url);
            }
        }
        let conn = PersistentCdpConn::connect(base_ws_url, self.buffers.clone()).await?;
        global_cdp_pool()
            .lock()
            .await
            .insert(base_ws_url.to_string(), conn.clone());
        *guard = Some(conn.clone());
        Ok(conn)
    }

    pub async fn active_conn_and_target(&self) -> Result<(Arc<PersistentCdpConn>, Option<String>)> {
        let sess = self
            .session
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow!("No active browser CDP session. Open a browser session first."))?;
        let (base_ws, sess_tid) = split_cdp_ws_target(&sess.ws_url);
        let conn = self.ensure_conn(base_ws).await?;
        let target_hint = {
            let b_tid = self
                .buffers
                .lock()
                .ok()
                .and_then(|b| b.active_target_id.clone());
            b_tid.or_else(|| sess_tid.map(String::from))
        };
        let sid = if base_ws.contains("/devtools/page/") {
            None
        } else if let Some(tid) = target_hint {
            match conn.ensure_attached_session(&tid).await {
                Ok(s) => Some(s),
                Err(_) => {
                    // Fallback to selecting best live page target if old target closed
                    if let Ok((new_tid, new_sid, _, _)) = pick_and_attach_best_target(&conn).await {
                        if let Ok(mut b) = self.buffers.lock() {
                            b.active_target_id = Some(new_tid);
                        }
                        Some(new_sid)
                    } else {
                        None
                    }
                }
            }
        } else {
            None
        };
        Ok((conn, sid))
    }

    pub async fn cdp_call(&self, ws_url: &str, method: &str, params: Value) -> Result<Value> {
        let (base_ws, target_id_opt) = split_cdp_ws_target(ws_url);
        let conn = self.ensure_conn(base_ws).await?;
        let sid = if base_ws.contains("/devtools/page/") {
            None
        } else if let Some(tid) = target_id_opt {
            Some(conn.ensure_attached_session(tid).await?)
        } else {
            None
        };
        conn.call(sid.as_deref(), method, params).await
    }

    pub fn push_console_error(&self, entry: ConsoleErrorEntry) {
        if let Ok(mut b) = self.buffers.lock() {
            b.console_errors.push_back(entry);
            while b.console_errors.len() > 300 {
                b.console_errors.pop_front();
            }
        }
    }

    pub fn push_network_failure(&self, entry: NetworkFailureEntry) {
        if let Ok(mut b) = self.buffers.lock() {
            b.network_failures.push_back(entry);
            while b.network_failures.len() > 300 {
                b.network_failures.pop_front();
            }
        }
    }

    pub fn clear_inspect_buffers(&self) {
        if let Ok(mut b) = self.buffers.lock() {
            b.console_errors.clear();
            b.network_failures.clear();
        }
    }

    pub fn set_handover_state(&self, required: bool, challenge: Option<HandoverChallenge>) {
        if let Ok(mut b) = self.buffers.lock() {
            b.handover_required = required;
            b.handover_challenge = challenge;
        }
    }

    pub async fn inspect_snapshot(&self) -> Value {
        let sess = self.session.lock().await.clone();
        let (console_errors, network_failures, handover_required, handover_challenge, picker_active, buf_url, buf_title) =
            if let Ok(b) = self.buffers.lock() {
                (
                    b.console_errors.iter().cloned().collect::<Vec<_>>(),
                    b.network_failures.iter().cloned().collect::<Vec<_>>(),
                    b.handover_required,
                    b.handover_challenge.clone(),
                    b.picker_active,
                    b.active_url.clone(),
                    b.current_title.clone(),
                )
            } else {
                (Vec::new(), Vec::new(), false, None, false, String::new(), String::new())
            };

        let sess_url = sess
            .as_ref()
            .map(|s| s.current_url.clone())
            .unwrap_or_default();
        let active_url = if !buf_url.trim().is_empty() && (buf_url != "about:blank" || sess_url.trim().is_empty()) {
            buf_url
        } else if !sess_url.trim().is_empty() {
            sess_url
        } else {
            buf_url
        };
        let sess_title = sess
            .as_ref()
            .map(|s| s.current_title.clone())
            .unwrap_or_default();
        let active_title = if !buf_title.trim().is_empty() {
            buf_title
        } else {
            sess_title
        };

        json!({
            "connected": sess.is_some(),
            "active": sess.is_some(),
            "profile_id": sess.as_ref().map(|s| s.profile_id.clone()),
            "active_url": active_url,
            "url": active_url,
            "title": active_title,
            "port": sess.as_ref().map(|s| s.port),
            "console_errors": console_errors,
            "network_failures": network_failures,
            "handover_required": handover_required,
            "handover_challenge": handover_challenge,
            "picker_active": picker_active,
            "session_allowed_profiles": self.list_session_allowed_profiles(),
        })
    }

    pub async fn close_session(&self) -> Result<Value> {
        if let Ok(mut guard) = self.listener_task.lock() {
            if let Some(handle) = guard.take() {
                handle.abort();
            }
        }
        let old = {
            let mut guard = self.session.lock().await;
            guard.take()
        };
        if let Some(ref sess) = old {
            if sess.spawned_by_us {
                let _ = self.cdp_call(&sess.ws_url, "Browser.close", json!({})).await;
            }
            let (base_ws, _) = split_cdp_ws_target(&sess.ws_url);
            global_cdp_pool().lock().await.remove(base_ws);
        }
        if let Some(conn) = self.cdp_conn.lock().await.take() {
            global_cdp_pool().lock().await.remove(&conn.base_ws_url);
            conn.shutdown().await;
        }
        if let Ok(mut b) = self.buffers.lock() {
            b.connected = false;
            b.active_url.clear();
            b.current_title.clear();
            b.active_target_id = None;
            b.picker_active = false;
            b.handover_required = false;
            b.handover_challenge = None;
            b.cached_refs.clear();
            b.last_dialog = None;
        }
        if let Some(sess) = old {
            if sess.spawned_by_us {
                #[cfg(windows)]
                if sess.pid != 0 {
                    crate::computer_use::terminate_process_pid(sess.pid);
                }
            }
            // IMPORTANT: NEVER delete persistent sess.profile_dir!
        }
        #[cfg(windows)]
        if let Ok(mut jg) = self.job_guard.lock() {
            *jg = None;
        }
        Ok(json!({ "ok": true, "closed": true }))
    }
}

pub fn resolve_browser_profiles_dir(db: &Database) -> PathBuf {
    if let Ok(override_dir) = std::env::var("GEMINI_BOTS_BROWSER_PROFILES_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    db.path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.join("browser-profiles"))
        .unwrap_or_else(|| {
            std::env::var("LOCALAPPDATA")
                .map(|l| PathBuf::from(l).join("GeminiBots").join("browser-profiles"))
                .unwrap_or_else(|_| PathBuf::from(".gemini-bots-data").join("browser-profiles"))
        })
}

#[derive(Default)]
struct PassiveListenerCache {
    fetched_at: Option<std::time::Instant>,
    ports: HashSet<u16>,
    missed_ports: HashMap<u16, std::time::Instant>,
}

static PASSIVE_LISTENER_CACHE: OnceLock<Mutex<PassiveListenerCache>> = OnceLock::new();

#[cfg(test)]
pub(crate) fn clear_passive_listener_cache() {
    if let Some(m) = PASSIVE_LISTENER_CACHE.get() {
        if let Ok(mut g) = m.lock() {
            g.fetched_at = None;
            g.ports.clear();
            g.missed_ports.clear();
        }
    }
}

#[cfg(windows)]
fn query_listening_loopback_ports_win32() -> HashSet<u16> {
    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;
    const TCP_TABLE_OWNER_PID_LISTENER: u32 = 3;
    const MIB_TCP_STATE_LISTEN: u32 = 2;
    const NO_ERROR: u32 = 0;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetExtendedTcpTable(
            p_tcp_table: *mut std::ffi::c_void,
            pdw_size: *mut u32,
            b_order: i32,
            ul_af: u32,
            table_class: u32,
            reserved: u32,
        ) -> u32;
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct MibTcpRowOwnerPid {
        dw_state: u32,
        dw_local_addr: u32,
        dw_local_port: u32,
        dw_remote_addr: u32,
        dw_remote_port: u32,
        dw_owning_pid: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct MibTcp6RowOwnerPid {
        uc_local_addr: [u8; 16],
        dw_local_scope_id: u32,
        dw_local_port: u32,
        uc_remote_addr: [u8; 16],
        dw_remote_scope_id: u32,
        dw_remote_port: u32,
        dw_state: u32,
        dw_owning_pid: u32,
    }

    let mut ports = HashSet::new();

    // IPv4 listeners (zero TCP packets sent!)
    let mut size: u32 = 0;
    let first = unsafe {
        GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            AF_INET,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if (first == ERROR_INSUFFICIENT_BUFFER || first == NO_ERROR) && size >= 4 && size <= 16 * 1024 * 1024 {
        let mut buf = vec![0u8; size as usize + 64];
        let mut actual_size = buf.len() as u32;
        let rc = unsafe {
            GetExtendedTcpTable(
                buf.as_mut_ptr().cast(),
                &mut actual_size,
                0,
                AF_INET,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if rc == NO_ERROR && actual_size as usize >= 4 {
            let count = unsafe { std::ptr::read_unaligned(buf.as_ptr().cast::<u32>()) } as usize;
            let row_sz = std::mem::size_of::<MibTcpRowOwnerPid>();
            let max_rows = (actual_size as usize).saturating_sub(4) / row_sz;
            for i in 0..count.min(max_rows) {
                let row = unsafe {
                    std::ptr::read_unaligned(buf.as_ptr().add(4 + i * row_sz).cast::<MibTcpRowOwnerPid>())
                };
                if row.dw_state != MIB_TCP_STATE_LISTEN {
                    continue;
                }
                let ip = std::net::Ipv4Addr::from(row.dw_local_addr.to_ne_bytes());
                if ip.is_loopback() || ip.is_unspecified() {
                    let port = u16::from_be((row.dw_local_port & 0xFFFF) as u16);
                    if port > 0 {
                        ports.insert(port);
                    }
                }
            }
        }
    }

    // IPv6 listeners
    let mut size6: u32 = 0;
    let first6 = unsafe {
        GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size6,
            0,
            AF_INET6,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if (first6 == ERROR_INSUFFICIENT_BUFFER || first6 == NO_ERROR) && size6 >= 4 && size6 <= 16 * 1024 * 1024 {
        let mut buf6 = vec![0u8; size6 as usize + 64];
        let mut actual_size6 = buf6.len() as u32;
        let rc6 = unsafe {
            GetExtendedTcpTable(
                buf6.as_mut_ptr().cast(),
                &mut actual_size6,
                0,
                AF_INET6,
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        if rc6 == NO_ERROR && actual_size6 as usize >= 4 {
            let count = unsafe { std::ptr::read_unaligned(buf6.as_ptr().cast::<u32>()) } as usize;
            let row_sz = std::mem::size_of::<MibTcp6RowOwnerPid>();
            let max_rows = (actual_size6 as usize).saturating_sub(4) / row_sz;
            for i in 0..count.min(max_rows) {
                let row = unsafe {
                    std::ptr::read_unaligned(buf6.as_ptr().add(4 + i * row_sz).cast::<MibTcp6RowOwnerPid>())
                };
                if row.dw_state != MIB_TCP_STATE_LISTEN {
                    continue;
                }
                let ip = std::net::Ipv6Addr::from(row.uc_local_addr);
                if ip.is_loopback() || ip.is_unspecified() {
                    let port = u16::from_be((row.dw_local_port & 0xFFFF) as u16);
                    if port > 0 {
                        ports.insert(port);
                    }
                }
            }
        }
    }

    ports
}

#[cfg(not(windows))]
fn query_listening_loopback_ports_win32() -> HashSet<u16> {
    HashSet::new()
}

/// Zero-touch passive check: NEVER calls `TcpStream::connect` so Chrome never sees a socket dial
/// or pops repeated "Allow remote debugging?" dialogs. Uses a 5s deduplicated OS listener cache
/// with fast on-miss re-query so newly bound Chrome/ephemeral ports are detected immediately.
pub fn is_loopback_port_listening_passive(port: u16) -> bool {
    if port == 0 {
        return false;
    }
    let cache = PASSIVE_LISTENER_CACHE.get_or_init(|| Mutex::new(PassiveListenerCache::default()));
    let mut guard = match cache.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    let now = std::time::Instant::now();
    let fresh = guard
        .fetched_at
        .is_some_and(|t| now.saturating_duration_since(t) < std::time::Duration::from_secs(5));
    if !fresh {
        guard.ports = query_listening_loopback_ports_win32();
        guard.fetched_at = Some(now);
        guard.missed_ports.clear();
        if guard.ports.contains(&port) {
            return true;
        }
        guard.missed_ports.insert(port, now);
        return false;
    }
    if guard.ports.contains(&port) {
        return true;
    }
    let recently_missed = guard
        .missed_ports
        .get(&port)
        .is_some_and(|t| now.saturating_duration_since(*t) < std::time::Duration::from_millis(250));
    if recently_missed {
        return false;
    }
    guard.ports = query_listening_loopback_ports_win32();
    guard.fetched_at = Some(now);
    guard
        .missed_ports
        .retain(|_, ts| now.saturating_duration_since(*ts) < std::time::Duration::from_secs(5));
    if guard.ports.contains(&port) {
        guard.missed_ports.remove(&port);
        true
    } else {
        guard.missed_ports.insert(port, now);
        false
    }
}

pub fn check_tcp_port_alive_sync(port: u16) -> bool {
    is_loopback_port_listening_passive(port)
}

pub async fn check_tcp_port_alive_async(port: u16) -> bool {
    if port == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        is_loopback_port_listening_passive(port)
    }
    #[cfg(not(windows))]
    {
        tokio::time::timeout(
            std::time::Duration::from_millis(150),
            tokio::net::TcpStream::connect(("127.0.0.1", port)),
        )
        .await
        .is_ok_and(|res| res.is_ok())
    }
}

fn quick_lock_status_sync(user_data_dir: &Path) -> String {
    if let Some((port, _)) = read_devtools_active_port(user_data_dir) {
        if is_loopback_port_listening_passive(port) {
            return "live_devtools_available".into();
        }
    }
    if is_chromium_profile_locked(user_data_dir) {
        "locked_without_cdp".into()
    } else {
        "available".into()
    }
}

pub fn list_browser_profiles(db: &Database) -> Result<Vec<BrowserProfileRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT id, name, kind, user_data_dir, last_url, browser_family, profile_directory, executable_path, account_email, avatar_url, is_detected, last_detected_at, created_at, updated_at
         FROM browser_profiles
         ORDER BY is_detected ASC, created_at ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let user_data_dir: String = r.get(3)?;
        let lock_status = Some(quick_lock_status_sync(Path::new(&user_data_dir)));
        Ok(BrowserProfileRecord {
            id: r.get(0)?,
            name: r.get(1)?,
            kind: r.get(2)?,
            user_data_dir,
            last_url: r.get(4)?,
            browser_family: r.get(5)?,
            profile_directory: r.get(6)?,
            executable_path: r.get(7)?,
            account_email: r.get(8)?,
            avatar_url: r.get(9)?,
            is_detected: r.get::<_, i64>(10).unwrap_or(0) != 0,
            last_detected_at: r.get(11)?,
            lock_status,
            created_at: r.get(12)?,
            updated_at: r.get(13)?,
        })
    })?;
    Ok(rows.filter_map(Result::ok).collect())
}

pub fn create_browser_profile(
    db: &Database,
    name: &str,
    kind: Option<&str>,
) -> Result<BrowserProfileRecord> {
    let clean = name.trim();
    if clean.is_empty() {
        return Err(anyhow!("Profile name cannot be empty"));
    }
    let id = format!("prof_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let pkind = kind
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("custom")
        .to_string();
    let dir = resolve_browser_profiles_dir(db).join(&id);
    std::fs::create_dir_all(&dir)?;
    let dir_str = dir.to_string_lossy().to_string();
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO browser_profiles(id, name, kind, user_data_dir, last_url, is_detected, created_at, updated_at)
         VALUES (?1,?2,?3,?4,NULL,0,?5,?5)",
        params![id, clean, pkind, dir_str, now],
    )?;
    Ok(BrowserProfileRecord {
        id,
        name: clean.to_string(),
        kind: pkind,
        user_data_dir: dir_str,
        last_url: None,
        browser_family: None,
        profile_directory: None,
        executable_path: None,
        account_email: None,
        avatar_url: None,
        is_detected: false,
        last_detected_at: None,
        lock_status: Some("available".into()),
        created_at: now.clone(),
        updated_at: now,
    })
}

pub async fn delete_browser_profile(
    db: &Database,
    mgr: &BrowserCdpManager,
    id: &str,
) -> Result<bool> {
    let should_close = {
        let guard = mgr.session.lock().await;
        guard.as_ref().is_some_and(|s| s.profile_id == id)
    };
    if should_close {
        let _ = mgr.close_session().await;
    }
    let dir_opt: Option<(String, bool)> = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let d = conn
            .query_row(
                "SELECT user_data_dir, is_detected FROM browser_profiles WHERE id = ?1",
                params![id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1).unwrap_or(0) != 0)),
            )
            .ok();
        let deleted = conn.execute("DELETE FROM browser_profiles WHERE id = ?1", params![id])?;
        if deleted == 0 {
            return Ok(false);
        }
        d
    };
    if let Some((d, is_detected)) = dir_opt {
        let p = Path::new(&d);
        if !is_detected && p.exists() && d.contains("browser-profiles") {
            let _ = std::fs::remove_dir_all(p);
        }
    }
    Ok(true)
}

#[derive(Debug, Clone)]
pub struct BrowserDiscoveryRoot {
    pub family: String,
    pub user_data_dir: PathBuf,
    pub executable_path: Option<String>,
}

fn infer_browser_family_from_path(path: &Path) -> String {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.contains("chrome sxs") || lower.contains("canary") {
        "chrome_canary".into()
    } else if lower.contains("chrome beta") {
        "chrome_beta".into()
    } else if lower.contains("chrome dev") {
        "chrome_dev".into()
    } else if lower.contains("microsoft\\edge") || lower.contains("microsoft/edge") || lower.contains("\\edge\\") || lower.contains("/edge/") {
        "edge".into()
    } else if lower.contains("brave") {
        "brave".into()
    } else if lower.contains("chromium") {
        "chromium".into()
    } else {
        "chrome".into()
    }
}

pub fn find_executable_for_family(family: &str) -> Option<String> {
    let local = std::env::var("LOCALAPPDATA").ok().map(PathBuf::from);
    let mut candidates: Vec<PathBuf> = Vec::new();
    match family {
        "chrome_canary" => {
            if let Some(ref l) = local {
                candidates.push(l.join(r"Google\Chrome SxS\Application\chrome.exe"));
            }
        }
        "chrome_beta" => {
            candidates.push(PathBuf::from(r"C:\Program Files\Google\Chrome Beta\Application\chrome.exe"));
            candidates.push(PathBuf::from(r"C:\Program Files (x86)\Google\Chrome Beta\Application\chrome.exe"));
            if let Some(ref l) = local {
                candidates.push(l.join(r"Google\Chrome Beta\Application\chrome.exe"));
            }
        }
        "chrome_dev" => {
            candidates.push(PathBuf::from(r"C:\Program Files\Google\Chrome Dev\Application\chrome.exe"));
            candidates.push(PathBuf::from(r"C:\Program Files (x86)\Google\Chrome Dev\Application\chrome.exe"));
            if let Some(ref l) = local {
                candidates.push(l.join(r"Google\Chrome Dev\Application\chrome.exe"));
            }
        }
        "edge" => {
            candidates.push(PathBuf::from(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"));
            candidates.push(PathBuf::from(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"));
            if let Some(ref l) = local {
                candidates.push(l.join(r"Microsoft\Edge\Application\msedge.exe"));
            }
        }
        "brave" => {
            candidates.push(PathBuf::from(r"C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe"));
            candidates.push(PathBuf::from(r"C:\Program Files (x86)\BraveSoftware\Brave-Browser\Application\brave.exe"));
            if let Some(ref l) = local {
                candidates.push(l.join(r"BraveSoftware\Brave-Browser\Application\brave.exe"));
            }
        }
        "chromium" => {
            candidates.push(PathBuf::from(r"C:\Program Files\Chromium\Application\chrome.exe"));
            if let Some(ref l) = local {
                candidates.push(l.join(r"Chromium\Application\chrome.exe"));
            }
        }
        _ => {
            candidates.push(PathBuf::from(r"C:\Program Files\Google\Chrome\Application\chrome.exe"));
            candidates.push(PathBuf::from(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"));
            if let Some(ref l) = local {
                candidates.push(l.join(r"Google\Chrome\Application\chrome.exe"));
            }
        }
    }
    candidates
        .into_iter()
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().to_string())
}

fn parse_discovery_roots_override(raw_override: &str) -> Vec<BrowserDiscoveryRoot> {
    let trimmed = raw_override.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut roots = Vec::new();
    for part in trimmed.split([';', '\n']) {
        let entry = part.trim();
        if entry.is_empty() {
            continue;
        }
        let (family, path_str) = if let Some((fam, p)) = entry.split_once('=') {
            let fam_clean = fam.trim().to_ascii_lowercase();
            if fam_clean.len() <= 24
                && !fam_clean.contains('\\')
                && !fam_clean.contains('/')
                && !fam_clean.contains(':')
            {
                (Some(fam_clean), p.trim())
            } else {
                (None, entry)
            }
        } else {
            (None, entry)
        };
        let pb = PathBuf::from(path_str);
        let fam_resolved = family.unwrap_or_else(|| infer_browser_family_from_path(&pb));
        let exe = find_executable_for_family(&fam_resolved);
        roots.push(BrowserDiscoveryRoot {
            family: fam_resolved,
            user_data_dir: pb,
            executable_path: exe,
        });
    }
    roots
}

fn default_discovery_roots() -> Vec<BrowserDiscoveryRoot> {
    if let Ok(raw_override) = std::env::var("GEMINI_BOTS_CHROME_USER_DATA_DIRS") {
        let roots = parse_discovery_roots_override(&raw_override);
        if !roots.is_empty() {
            return roots;
        }
    }

    let mut roots = Vec::new();
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(local);
        for (family, rel) in [
            ("chrome", r"Google\Chrome\User Data"),
            ("chrome_canary", r"Google\Chrome SxS\User Data"),
            ("chrome_beta", r"Google\Chrome Beta\User Data"),
            ("chrome_dev", r"Google\Chrome Dev\User Data"),
            ("edge", r"Microsoft\Edge\User Data"),
            ("brave", r"BraveSoftware\Brave-Browser\User Data"),
            ("chromium", r"Chromium\User Data"),
        ] {
            let dir = base.join(rel);
            if dir.is_dir() {
                roots.push(BrowserDiscoveryRoot {
                    family: family.to_string(),
                    user_data_dir: dir,
                    executable_path: find_executable_for_family(family),
                });
            }
        }
    }
    roots
}

fn load_bounded_local_avatar_data_uri(
    profile_subdir: &Path,
    gaia_picture_file: Option<&str>,
    pref_picture_url: Option<&str>,
) -> Option<String> {
    use base64::Engine as _;
    const MAX_AVATAR_BYTES: u64 = 256 * 1024;

    let mut candidate_files: Vec<PathBuf> = Vec::new();
    if let Some(raw_name) = gaia_picture_file.map(str::trim).filter(|s| !s.is_empty()) {
        if !raw_name.contains("..") && !raw_name.contains('/') && !raw_name.contains('\\') {
            candidate_files.push(profile_subdir.join(raw_name));
        }
    }
    for std_name in [
        "Google Profile Picture.png",
        "Edge Profile Picture.png",
        "Avatar.png",
        "avatar.png",
    ] {
        candidate_files.push(profile_subdir.join(std_name));
    }

    for path in candidate_files {
        if !path.is_file() {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.len() == 0 || meta.len() > MAX_AVATAR_BYTES {
            continue;
        }
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if bytes.is_empty() || bytes.len() as u64 > MAX_AVATAR_BYTES {
            continue;
        }
        let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            "image/png"
        } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            "image/jpeg"
        } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
            "image/webp"
        } else {
            continue;
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Some(format!("data:{mime};base64,{b64}"));
    }

    if let Some(uri) = pref_picture_url.map(str::trim) {
        if uri.starts_with("data:image/") && uri.len() <= (MAX_AVATAR_BYTES as usize * 2) {
            return Some(uri.to_string());
        }
    }
    None
}

fn family_display_prefix(family: &str) -> &'static str {
    match family {
        "chrome" => "Chrome",
        "chrome_canary" => "Chrome Canary",
        "chrome_beta" => "Chrome Beta",
        "chrome_dev" => "Chrome Dev",
        "edge" => "Edge",
        "brave" => "Brave",
        "chromium" => "Chromium",
        _ => "Browser",
    }
}

pub fn is_default_chromium_user_data_dir(user_data_dir: &Path) -> bool {
    let norm = normalize_path_cmp(user_data_dir);
    if !norm.ends_with("/user data") {
        return false;
    }
    norm.contains("/google/chrome")
        || norm.contains("/microsoft/edge")
        || norm.contains("/bravesoftware/brave-browser")
        || norm.contains("/chromium/")
}

pub fn format_chrome_136_cdp_refusal_message(profile_name: &str) -> String {
    format!(
        "Chrome 136+ refused remote debugging (CDP) on the default User Data directory for '{profile_name}'. Click 'Clone Profile to Studio Safe Copy' to create an isolated Studio copy of this profile."
    )
}

async fn classify_lock_status_async(user_data_dir: &Path) -> String {
    // Passive check only: never open a WebSocket to DevToolsActivePort during discovery,
    // because Chrome 136-144+ pops "Allow remote debugging?" on every uncached WS open.
    if let Some((port, ws_path)) = read_devtools_active_port(user_data_dir) {
        let base_ws = format_browser_ws_url(port, Some(&ws_path));
        if let Some(existing) = global_cdp_pool().lock().await.get(&base_ws).cloned() {
            if !existing.is_dead() {
                return "live_devtools_connected".into();
            }
        }
        if is_loopback_port_listening_passive(port) {
            return "live_devtools_available".into();
        }
    }
    if is_chromium_profile_locked(user_data_dir) {
        "locked_without_cdp".into()
    } else {
        "available".into()
    }
}

/// Passive scan of Chromium `DevToolsActivePort` files on disk without opening any TCP/WebSocket connection.
/// Used by status endpoints so opening Settings never triggers Chrome's consent dialog.
pub async fn discover_native_devtools_passive_in_roots(
    roots: &[(String, PathBuf)],
) -> Option<(String, PathBuf, u16, String, bool)> {
    let pool = global_cdp_pool().lock().await;
    // Prefer an already-connected live pooled session first.
    for (family, dir) in roots {
        if !dir.is_dir() {
            continue;
        }
        if let Some((port, ws_path)) = read_devtools_active_port(dir) {
            let base_ws = format_browser_ws_url(port, Some(&ws_path));
            if let Some(existing) = pool.get(&base_ws) {
                if !existing.is_dead() {
                    return Some((family.clone(), dir.clone(), port, ws_path, true));
                }
            }
        }
    }
    drop(pool);
    for (family, dir) in roots {
        if !dir.is_dir() {
            continue;
        }
        if let Some((port, ws_path)) = read_devtools_active_port(dir) {
            if is_loopback_port_listening_passive(port) {
                return Some((family.clone(), dir.clone(), port, ws_path, false));
            }
        }
    }
    None
}

pub async fn discover_active_native_devtools() -> Option<(String, PathBuf, u16, String)> {
    for root in default_discovery_roots() {
        if !root.user_data_dir.is_dir() {
            continue;
        }
        if let Some((port, ws_path)) = read_devtools_active_port(&root.user_data_dir) {
            if probe_cdp_endpoint(port, Some(&ws_path)).await {
                return Some((root.family, root.user_data_dir, port, ws_path));
            }
        }
    }
    None
}

fn has_initialized_profile_prefs(p: &BrowserProfileRecord) -> bool {
    let base = Path::new(&p.user_data_dir);
    if !base.is_dir() {
        return false;
    }
    if let Some(ref sub) = p.profile_directory {
        if base.join(sub).join("Preferences").is_file() {
            return true;
        }
    }
    base.join("Default").join("Preferences").is_file() || base.join("Preferences").is_file()
}

pub fn resolve_preferred_default_profile(db: &Database) -> Option<BrowserProfileRecord> {
    let profiles = list_browser_profiles(db).unwrap_or_default();
    if profiles.is_empty() {
        return None;
    }
    // 1. Live DevToolsActivePort (passive listener-table check — zero TCP connects)
    if let Some(live) = profiles.iter().find(|p| {
        p.is_detected
            && read_devtools_active_port(Path::new(&p.user_data_dir))
                .is_some_and(|(port, _)| is_loopback_port_listening_passive(port))
    }) {
        return Some(live.clone());
    }
    if let Some(live) = profiles.iter().find(|p| {
        read_devtools_active_port(Path::new(&p.user_data_dir))
            .is_some_and(|(port, _)| is_loopback_port_listening_passive(port))
    }) {
        return Some(live.clone());
    }
    // 2. Cloned Studio copies or user custom profiles
    if let Some(custom_clone) = profiles
        .iter()
        .find(|p| !p.is_detected)
    {
        return Some(custom_clone.clone());
    }
    // 3. Detected real Chrome/Edge profile (prefer Default Chrome profile with Preferences)
    if let Some(det_chrome_def) = profiles.iter().find(|p| {
        p.is_detected
            && p.browser_family.as_deref() == Some("chrome")
            && p.profile_directory.as_deref() == Some("Default")
            && has_initialized_profile_prefs(p)
    }) {
        return Some(det_chrome_def.clone());
    }
    if let Some(det_any) = profiles
        .iter()
        .find(|p| p.is_detected && has_initialized_profile_prefs(p))
    {
        return Some(det_any.clone());
    }
    // 4. First available real profile
    profiles.first().cloned()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChromeProfileMetadata {
    pub directory: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gaia_name: Option<String>,
    pub display_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OpenChromeWindowInfo {
    pub hwnd: isize,
    pub pid: u32,
    pub title: String,
    pub class_name: String,
    pub is_profile_picker: bool,
}

/// Parses ONLY non-sensitive display metadata (`profile.info_cache`: directory key, `name`, `user_name`, `gaia_name`)
/// from Chrome's `Local State` JSON. Never inspects `os_crypt`, cookies, tokens, Login Data, History, or Preferences.
pub fn parse_chrome_profiles_metadata_json(raw_json: &str) -> Result<Vec<ChromeProfileMetadata>> {
    let val: Value = serde_json::from_str(raw_json).context("Invalid Chrome Local State JSON")?;
    let Some(cache) = val
        .get("profile")
        .and_then(|p| p.get("info_cache"))
        .and_then(|c| c.as_object())
    else {
        return Ok(Vec::new());
    };

    let clean_opt = |v: Option<&Value>| -> Option<String> {
        v.and_then(|x| x.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
    };

    let mut out = Vec::new();
    for (dir_key, entry) in cache {
        if entry.get("is_ephemeral").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        let directory = dir_key.trim().to_string();
        if directory.is_empty()
            || directory.contains("..")
            || directory.contains('/')
            || directory.contains('\\')
        {
            continue;
        }
        let name = clean_opt(entry.get("name")).unwrap_or_else(|| directory.clone());
        let user_name = clean_opt(entry.get("user_name"));
        let gaia_name = clean_opt(entry.get("gaia_name"));
        let display_label = gaia_name
            .clone()
            .or_else(|| Some(name.clone()).filter(|s| !s.is_empty()))
            .unwrap_or_else(|| directory.clone());
        out.push(ChromeProfileMetadata {
            directory,
            name,
            user_name,
            gaia_name,
            display_label,
        });
    }
    out.sort_by(|a, b| {
        let a_def = a.directory.eq_ignore_ascii_case("Default");
        let b_def = b.directory.eq_ignore_ascii_case("Default");
        b_def
            .cmp(&a_def)
            .then_with(|| a.directory.to_ascii_lowercase().cmp(&b.directory.to_ascii_lowercase()))
    });
    Ok(out)
}

/// Reads ONLY non-sensitive display metadata from a specific Chrome `Local State` file path.
/// Never reads Cookies, Login Data, History, Web Data, tokens, or Preferences.
pub fn discover_chrome_profiles_metadata_from_path(
    local_state_path: &Path,
) -> Result<Vec<ChromeProfileMetadata>> {
    if !local_state_path.is_file() {
        return Ok(Vec::new());
    }
    let raw = std::fs::read_to_string(local_state_path).with_context(|| {
        format!(
            "Failed to read Chrome Local State metadata: {}",
            local_state_path.display()
        )
    })?;
    parse_chrome_profiles_metadata_json(&raw)
}

/// Reads ONLY non-sensitive display metadata (`profile.info_cache`: directory key, `name`, `user_name`, `gaia_name`)
/// from `%LOCALAPPDATA%\Google\Chrome\User Data\Local State`.
/// ZERO reads of cookies, tokens, Login Data, History, or Preferences.
pub fn discover_chrome_profiles_metadata() -> Result<Vec<ChromeProfileMetadata>> {
    let local_app_data = std::env::var("LOCALAPPDATA")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let Some(base) = local_app_data else {
        return Ok(Vec::new());
    };
    let local_state_path = PathBuf::from(base)
        .join("Google")
        .join("Chrome")
        .join("User Data")
        .join("Local State");
    discover_chrome_profiles_metadata_from_path(&local_state_path)
}

pub fn match_chrome_profile_metadata<'a>(
    profiles: &'a [ChromeProfileMetadata],
    query: &str,
) -> Option<&'a ChromeProfileMetadata> {
    let q = query.trim().to_ascii_lowercase();
    if q.is_empty() {
        return profiles.first();
    }
    if let Some(exact) = profiles.iter().find(|p| {
        p.directory.eq_ignore_ascii_case(&q)
            || p.user_name
                .as_deref()
                .is_some_and(|e| e.eq_ignore_ascii_case(&q))
            || p.gaia_name
                .as_deref()
                .is_some_and(|g| g.eq_ignore_ascii_case(&q))
            || p.name.eq_ignore_ascii_case(&q)
            || p.display_label.eq_ignore_ascii_case(&q)
    }) {
        return Some(exact);
    }
    profiles.iter().find(|p| {
        p.display_label.to_ascii_lowercase().contains(&q)
            || p.name.to_ascii_lowercase().contains(&q)
            || p.gaia_name
                .as_deref()
                .is_some_and(|g| g.to_ascii_lowercase().contains(&q))
            || p.user_name
                .as_deref()
                .is_some_and(|e| e.to_ascii_lowercase().contains(&q))
    })
}

/// Detects already-open visible top-level `chrome.exe` windows via Win32 `EnumWindows`.
/// Verifies the owning process executable basename is `chrome.exe` so Edge/Electron/VS Code windows are excluded.
pub fn detect_open_chrome_windows() -> Vec<OpenChromeWindowInfo> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{BOOL, CloseHandle, HWND, LPARAM};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            EnumWindows, GetClassNameW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
        };

        unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            let mut class_buf = [0u16; 128];
            let class_len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
            if class_len <= 0 {
                return 1;
            }
            let class_name = String::from_utf16_lossy(&class_buf[..class_len as usize]);
            if class_name != "Chrome_WidgetWin_1" {
                return 1;
            }
            let mut title_buf = [0u16; 512];
            let title_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
            if title_len <= 0 {
                return 1;
            }
            let title = String::from_utf16_lossy(&title_buf[..title_len as usize]);
            if title.trim().is_empty() {
                return 1;
            }
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == 0 {
                return 1;
            }
            let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if proc_handle.is_null() {
                return 1;
            }
            let mut exe_buf = [0u16; 1024];
            let mut exe_len: u32 = exe_buf.len() as u32;
            let got_name =
                QueryFullProcessImageNameW(proc_handle, 0, exe_buf.as_mut_ptr(), &mut exe_len);
            let _ = CloseHandle(proc_handle);
            if got_name == 0 || exe_len == 0 {
                return 1;
            }
            let exe_path = String::from_utf16_lossy(&exe_buf[..exe_len as usize]);
            let basename = exe_path
                .rsplit(['\\', '/'])
                .next()
                .unwrap_or(&exe_path)
                .to_ascii_lowercase();
            if basename != "chrome.exe" {
                return 1;
            }
            let lower_title = title.to_ascii_lowercase();
            let is_profile_picker = lower_title.contains("who's using chrome")
                || lower_title.contains("chrome profile")
                || lower_title == "google chrome";
            let out = &mut *(lparam as *mut Vec<OpenChromeWindowInfo>);
            out.push(OpenChromeWindowInfo {
                hwnd: hwnd as isize,
                pid,
                title,
                class_name,
                is_profile_picker,
            });
            1
        }

        let mut windows: Vec<OpenChromeWindowInfo> = Vec::new();
        unsafe {
            EnumWindows(
                Some(enum_proc),
                (&mut windows as *mut Vec<OpenChromeWindowInfo>) as LPARAM,
            );
        }
        windows
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

/// Builds clean native `chrome.exe` arguments with NO `--user-data-dir` and NO `--remote-debugging-port`.
pub fn build_native_chrome_launch_args(profile_directory: &str, url: Option<&str>) -> Vec<String> {
    let dir = profile_directory.trim();
    let mut args = vec![format!("--profile-directory={dir}")];
    if let Some(u) = url.map(str::trim).filter(|s| !s.is_empty() && *s != "about:blank") {
        args.push(u.to_string());
    }
    args
}

/// Launches native real `chrome.exe --profile-directory="<dir>"` with NO `--user-data-dir` and NO `--remote-debugging-port`
/// so Chrome 127+ App-Bound DPAPI v20 Google cookies remain intact.
pub fn launch_native_chrome_profile(
    profile_directory: &str,
    url: Option<&str>,
    executable_override: Option<&Path>,
) -> Result<u32> {
    let dir = profile_directory.trim();
    if dir.is_empty() || dir.contains("..") || dir.contains('/') || dir.contains('\\') {
        return Err(anyhow!(
            "Invalid Chrome profile directory name: '{profile_directory}'"
        ));
    }
    let exe_path = executable_override
        .filter(|p| p.exists())
        .map(Path::to_path_buf)
        .or_else(|| find_executable_for_family("chrome").map(PathBuf::from))
        .ok_or_else(|| anyhow!("Google Chrome executable (chrome.exe) not found"))?;
    let args = build_native_chrome_launch_args(dir, url);
    #[cfg(windows)]
    {
        let exe_str = exe_path.to_string_lossy();
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        return crate::computer_use::launch_visible_executable(&exe_str, &arg_refs).with_context(
            || {
                format!(
                    "Failed to launch native Chrome '{}' with args {:?}",
                    exe_path.display(),
                    args
                )
            },
        );
    }
    #[cfg(not(windows))]
    {
        let child = std::process::Command::new(&exe_path)
            .args(&args)
            .spawn()
            .with_context(|| {
                format!(
                    "Failed to launch native Chrome '{}' with args {:?}",
                    exe_path.display(),
                    args
                )
            })?;
        Ok(child.id())
    }
}

/// Builds smooth mouse + UIA guidance payload for switching profiles in an already-open real Chrome window
/// without cloning profiles or adding `--user-data-dir` / `--remote-debugging-port`.
pub fn build_real_chrome_profile_guidance(
    target_profile: Option<&ChromeProfileMetadata>,
    windows: &[OpenChromeWindowInfo],
    url: Option<&str>,
    available_profiles: &[ChromeProfileMetadata],
) -> Value {
    let picker_win = windows.iter().find(|w| w.is_profile_picker);
    let preferred_win = picker_win.or_else(|| windows.first());
    let match_desc = target_profile
        .map(|p| match p.user_name.as_deref() {
            Some(email) => format!("{} ({email})", p.display_label),
            None => p.display_label.clone(),
        })
        .unwrap_or_else(|| "the requested Chrome profile".to_string());
    let nav_url = url
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "about:blank");

    let mut steps = Vec::new();
    if let Some(pw) = picker_win {
        steps.push(json!({
            "step": 1,
            "action": "focus_window",
            "hwnd": pw.hwnd,
            "title": pw.title,
            "instruction": "Focus the open 'Who's using Chrome?' profile picker window."
        }));
        steps.push(json!({
            "step": 2,
            "action": "uia_click_profile_card",
            "target_name": match_desc,
            "instruction": format!("Smoothly move mouse and click the profile card matching '{match_desc}'.")
        }));
    } else {
        if let Some(w) = preferred_win {
            steps.push(json!({
                "step": 1,
                "action": "focus_window",
                "hwnd": w.hwnd,
                "title": w.title,
                "instruction": "Focus the open Google Chrome window."
            }));
        }
        steps.push(json!({
            "step": 2,
            "action": "uia_click_avatar_toolbar_button",
            "automation_id": "AvatarToolbarButton",
            "instruction": "Smoothly move mouse and click Chrome's AvatarToolbarButton (top-right profile icon)."
        }));
        steps.push(json!({
            "step": 3,
            "action": "uia_click_profile_entry",
            "target_name": match_desc,
            "instruction": format!("Smoothly move mouse and click the profile entry matching '{match_desc}'.")
        }));
    }
    if let Some(u) = nav_url {
        steps.push(json!({
            "step": steps.len() + 1,
            "action": "navigate_address_bar",
            "url": u,
            "instruction": format!("Focus address bar (Ctrl+L), type '{u}', and press Enter.")
        }));
    }

    json!({
        "ok": true,
        "connected": false,
        "real_chrome_first": true,
        "chrome_running": true,
        "profile_picker_open": picker_win.is_some(),
        "needs_profile_switch": true,
        "mode": "real_chrome_open_profile_switch",
        "target_profile": target_profile,
        "profiles": available_profiles,
        "windows": windows,
        "mouse_uia_steps": steps,
        "target_url": nav_url,
        "message": format!(
            "Chrome is already open. Use smooth mouse + UIA clicks on {} to select '{}' (zero profile cloning, zero --user-data-dir / --remote-debugging-port so DPAPI v20 Google cookies stay intact).",
            if picker_win.is_some() { "\"Who's using Chrome?\"" } else { "AvatarToolbarButton" },
            match_desc
        ),
    })
}

/// Real-Chrome-first flow for Kai's real Google accounts:
/// - Reads ONLY non-sensitive `profile.info_cache` display metadata from `Local State`.
/// - If `chrome.exe` is already open (`EnumWindows`), returns smooth mouse + UIA click guidance for `AvatarToolbarButton`
///   or `"Who's using Chrome?"` profile card matching the requested profile name/email.
/// - If `chrome.exe` is closed, launches native `chrome.exe --profile-directory="<dir>"` with NO `--user-data-dir`
///   and NO `--remote-debugging-port`.
pub fn open_real_chrome_profile_flow(
    profile_hint: Option<&str>,
    fallback_profile_dir: Option<&str>,
    executable_override: Option<&Path>,
    url: Option<&str>,
) -> Result<Value> {
    let available = discover_chrome_profiles_metadata().unwrap_or_default();
    let matched = profile_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|q| match_chrome_profile_metadata(&available, q))
        .cloned()
        .or_else(|| {
            fallback_profile_dir
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .and_then(|d| match_chrome_profile_metadata(&available, d))
                .cloned()
        })
        .or_else(|| {
            let dir = fallback_profile_dir
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Default");
            Some(ChromeProfileMetadata {
                directory: dir.to_string(),
                name: profile_hint
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(dir)
                    .to_string(),
                user_name: None,
                gaia_name: None,
                display_label: profile_hint
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(dir)
                    .to_string(),
            })
        });

    let open_windows = detect_open_chrome_windows();
    if !open_windows.is_empty() {
        return Ok(build_real_chrome_profile_guidance(
            matched.as_ref(),
            &open_windows,
            url,
            &available,
        ));
    }

    let launch_dir = matched
        .as_ref()
        .map(|p| p.directory.as_str())
        .or_else(|| fallback_profile_dir.map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or("Default");
    let launch_args = build_native_chrome_launch_args(launch_dir, url);
    let pid = launch_native_chrome_profile(launch_dir, url, executable_override)?;
    Ok(json!({
        "ok": true,
        "connected": false,
        "real_chrome_first": true,
        "chrome_running": false,
        "mode": "native_chrome_launched",
        "pid": pid,
        "args": launch_args,
        "target_profile": matched,
        "profiles": available,
        "message": format!(
            "Launched native Chrome with --profile-directory=\"{launch_dir}\" (no --user-data-dir, no --remote-debugging-port) to preserve DPAPI v20 Google cookies."
        ),
    }))
}

pub async fn discover_local_browser_profiles(db: &Database) -> Result<Vec<BrowserProfileRecord>> {
    let roots = default_discovery_roots();
    discover_local_browser_profiles_in_roots(db, &roots).await
}

pub async fn discover_local_browser_profiles_in_roots(
    db: &Database,
    roots: &[BrowserDiscoveryRoot],
) -> Result<Vec<BrowserProfileRecord>> {
    let now = Utc::now().to_rfc3339();
    let mut discovered: Vec<BrowserProfileRecord> = Vec::new();

    for root in roots {
        if !root.user_data_dir.is_dir() {
            continue;
        }
        let lock_status = classify_lock_status_async(&root.user_data_dir).await;
        let user_data_str = crate::security::dunce_canonicalize(&root.user_data_dir)
            .unwrap_or_else(|_| root.user_data_dir.clone())
            .to_string_lossy()
            .to_string();

        let mut profile_entries: Vec<(String, Value)> = Vec::new();
        let local_state_path = root.user_data_dir.join("Local State");
        if local_state_path.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&local_state_path) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if let Some(cache) = val
                        .get("profile")
                        .and_then(|p| p.get("info_cache"))
                        .and_then(|c| c.as_object())
                    {
                        for (prof_dir_name, meta) in cache {
                            if meta.get("is_ephemeral").and_then(|v| v.as_bool()) == Some(true) {
                                continue;
                            }
                            if root.user_data_dir.join(prof_dir_name).is_dir() {
                                profile_entries.push((prof_dir_name.clone(), meta.clone()));
                            }
                        }
                    }
                }
            }
        }

        // Fallback if Local State is absent/empty: inspect Default if Preferences exists
        if profile_entries.is_empty() && root.user_data_dir.join("Default").join("Preferences").is_file() {
            profile_entries.push(("Default".to_string(), json!({})));
        }
        profile_entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (prof_dir_name, meta) in profile_entries {
            let prof_subdir = root.user_data_dir.join(&prof_dir_name);
            let prefs_val: Value = std::fs::read_to_string(prof_subdir.join("Preferences"))
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({}));

            let cache_gaia_name = meta
                .get("gaia_name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let cache_name = meta
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let pref_profile_name = prefs_val
                .pointer("/profile/name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let pref_full_name = prefs_val
                .pointer("/account_info/0/full_name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);

            let raw_display_name = cache_gaia_name
                .or(pref_full_name)
                .or(cache_name)
                .or(pref_profile_name)
                .unwrap_or_else(|| prof_dir_name.clone());
            let display_name = format!(
                "{} — {}",
                family_display_prefix(&root.family),
                raw_display_name
            );

            let email = prefs_val
                .pointer("/account_info/0/email")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| {
                    prefs_val
                        .pointer("/google/services/username")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                })
                .or_else(|| {
                    meta.get("user_name")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                });

            let gaia_pic = meta
                .get("gaia_picture_file_name")
                .and_then(|v| v.as_str());
            let pref_pic = prefs_val
                .pointer("/account_info/0/picture_url")
                .and_then(|v| v.as_str());
            let avatar_url = load_bounded_local_avatar_data_uri(&prof_subdir, gaia_pic, pref_pic);

            let det_key = format!(
                "{}\n{}",
                normalize_path_cmp(Path::new(&user_data_str)),
                prof_dir_name
            );
            let det_id = format!(
                "det_{}",
                &crate::security::sha256_bytes(det_key.as_bytes())[..12]
            );

            let exe_path = root
                .executable_path
                .clone()
                .or_else(|| find_executable_for_family(&root.family));

            let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            // Preserve existing row ID & bot_browser_permissions FKs by updating in-place rather than INSERT OR REPLACE!
            let existing_by_idx: Option<(String, String)> = conn
                .query_row(
                    "SELECT id, created_at FROM browser_profiles WHERE LOWER(user_data_dir) = LOWER(?1) AND COALESCE(profile_directory, '') = ?2 LIMIT 1",
                    params![user_data_str, prof_dir_name],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .ok();

            let (final_id, created_at) = if let Some((ex_id, ex_created)) = existing_by_idx {
                conn.execute(
                    "UPDATE browser_profiles
                     SET name = ?2, kind = 'detected', browser_family = ?3, executable_path = ?4, account_email = ?5, avatar_url = ?6, is_detected = 1, last_detected_at = ?7, updated_at = ?7
                     WHERE id = ?1",
                    params![
                        ex_id,
                        display_name,
                        root.family,
                        exe_path,
                        email,
                        avatar_url,
                        now
                    ],
                )?;
                (ex_id, ex_created)
            } else {
                conn.execute(
                    "INSERT INTO browser_profiles(id, name, kind, user_data_dir, last_url, browser_family, profile_directory, executable_path, account_email, avatar_url, is_detected, last_detected_at, created_at, updated_at)
                     VALUES (?1, ?2, 'detected', ?3, NULL, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?9, ?9)
                     ON CONFLICT(id) DO UPDATE SET
                        name = excluded.name,
                        user_data_dir = excluded.user_data_dir,
                        browser_family = excluded.browser_family,
                        profile_directory = excluded.profile_directory,
                        executable_path = excluded.executable_path,
                        account_email = excluded.account_email,
                        avatar_url = excluded.avatar_url,
                        is_detected = 1,
                        last_detected_at = excluded.last_detected_at,
                        updated_at = excluded.updated_at",
                    params![
                        det_id,
                        display_name,
                        user_data_str,
                        root.family,
                        prof_dir_name,
                        exe_path,
                        email,
                        avatar_url,
                        now
                    ],
                )?;
                let cr: String = conn
                    .query_row(
                        "SELECT created_at FROM browser_profiles WHERE id = ?1",
                        params![det_id],
                        |r| r.get(0),
                    )
                    .unwrap_or_else(|_| now.clone());
                (det_id, cr)
            };

            discovered.push(BrowserProfileRecord {
                id: final_id,
                name: display_name,
                kind: "detected".into(),
                user_data_dir: user_data_str.clone(),
                last_url: None,
                browser_family: Some(root.family.clone()),
                profile_directory: Some(prof_dir_name),
                executable_path: exe_path,
                account_email: email,
                avatar_url,
                is_detected: true,
                last_detected_at: Some(now.clone()),
                lock_status: Some(lock_status.clone()),
                created_at,
                updated_at: now.clone(),
            });
        }
    }

    Ok(discovered)
}

fn copy_profile_tree_safe(src: &Path, dst: &Path) -> Result<()> {
    std::fs::create_dir_all(dst)?;
    let skip_names = [
        "lockfile",
        "singletonlock",
        "singletoncookie",
        "singletonsocket",
        "devtoolsactiveport",
        "cache",
        "code cache",
        "gpucache",
        "shadercache",
        "grshadercache",
        "service worker",
        "crashpad",
        "browsermetrics",
    ];
    let Ok(rd) = std::fs::read_dir(src) else {
        return Ok(());
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if skip_names.contains(&name.to_ascii_lowercase().as_str()) {
            continue;
        }
        let s_path = entry.path();
        let d_path = dst.join(&name);
        if s_path.is_dir() {
            let _ = copy_profile_tree_safe(&s_path, &d_path);
        } else if s_path.is_file() {
            // Gracefully skip files held with exclusive sharing lock by a live browser process
            if let Err(err) = std::fs::copy(&s_path, &d_path) {
                tracing::debug!(
                    "Skipped locked/unreadable profile file '{}' during safe clone: {err}",
                    s_path.display()
                );
            }
        }
    }
    Ok(())
}

pub fn clone_browser_profile_to_safe_copy(db: &Database, profile_id: &str) -> Result<BrowserProfileRecord> {
    let source = list_browser_profiles(db)?
        .into_iter()
        .find(|p| p.id == profile_id)
        .ok_or_else(|| anyhow!("Browser profile '{profile_id}' not found"))?;

    let src_root = PathBuf::from(&source.user_data_dir);
    if !src_root.exists() {
        return Err(anyhow!(
            "Source browser profile directory does not exist: {}",
            src_root.display()
        ));
    }

    let new_id = format!("prof_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let dst_root = resolve_browser_profiles_dir(db).join(&new_id);
    std::fs::create_dir_all(&dst_root)?;

    let target_sub_dir = if let Some(ref sub) = source.profile_directory {
        let local_state = src_root.join("Local State");
        if local_state.is_file() {
            let _ = std::fs::copy(&local_state, dst_root.join("Local State"));
        }
        let src_sub = src_root.join(sub);
        let dst_sub = dst_root.join("Default");
        if src_sub.is_dir() {
            copy_profile_tree_safe(&src_sub, &dst_sub)?;
        }
        Some("Default".to_string())
    } else {
        copy_profile_tree_safe(&src_root, &dst_root)?;
        None
    };

    let dst_str = dst_root.to_string_lossy().to_string();
    let new_name = format!("{} (Studio Copy)", source.name);
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO browser_profiles(id, name, kind, user_data_dir, last_url, browser_family, profile_directory, executable_path, account_email, avatar_url, is_detected, last_detected_at, created_at, updated_at)
         VALUES (?1, ?2, 'user_chrome_clone', ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, NULL, ?10, ?10)",
        params![
            new_id,
            new_name,
            dst_str,
            source.last_url,
            source.browser_family,
            target_sub_dir,
            source.executable_path,
            source.account_email,
            source.avatar_url,
            now
        ],
    )?;

    Ok(BrowserProfileRecord {
        id: new_id,
        name: new_name,
        kind: "user_chrome_clone".into(),
        user_data_dir: dst_str,
        last_url: source.last_url,
        browser_family: source.browser_family,
        profile_directory: target_sub_dir,
        executable_path: source.executable_path,
        account_email: source.account_email,
        avatar_url: source.avatar_url,
        is_detected: false,
        last_detected_at: None,
        lock_status: Some("available".into()),
        created_at: now.clone(),
        updated_at: now,
    })
}

fn resolve_existing_profile_id(conn: &rusqlite::Connection, raw_profile_id: &str) -> Result<String> {
    let trimmed = raw_profile_id.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("profile_id is required"));
    }
    conn.query_row(
        "SELECT id FROM browser_profiles WHERE id = ?1 OR LOWER(name) = LOWER(?1) LIMIT 1",
        params![trimmed],
        |r| r.get::<_, String>(0),
    )
    .map_err(|_| {
        anyhow!(
            "Browser profile '{}' not found. Refresh detected Chrome profiles and try again.",
            trimmed
        )
    })
}

fn bot_exists_in_db(conn: &rusqlite::Connection, bot_id: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM bots WHERE id = ?1 LIMIT 1",
        params![bot_id],
        |_| Ok(true),
    )
    .unwrap_or(false)
}

pub fn evaluate_bot_browser_permission(
    db: &Database,
    bot_id: &str,
    profile_id: &str,
) -> Result<String> {
    evaluate_browser_permission(db, bot_id, profile_id, true)
        .map(|permission| permission.unwrap_or_else(|| "ask".into()))
}

pub(crate) fn evaluate_explicit_browser_permission(
    db: &Database,
    bot_id: &str,
    profile_id: &str,
) -> Result<Option<String>> {
    evaluate_browser_permission(db, bot_id, profile_id, false)
}

fn evaluate_browser_permission(
    db: &Database,
    bot_id: &str,
    profile_id: &str,
    allow_managed_default: bool,
) -> Result<Option<String>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let canon_bot = canonicalize_bot_id_with_conn(&conn, bot_id);
    let effective_pid = conn
        .query_row(
            "SELECT id FROM browser_profiles WHERE id = ?1 OR LOWER(name) = LOWER(?1) LIMIT 1",
            params![profile_id.trim()],
            |r| r.get::<_, String>(0),
        )
        .unwrap_or_else(|_| profile_id.trim().to_string());
    if let Ok(perm) = conn.query_row(
        "SELECT permission FROM bot_browser_permissions WHERE bot_id = ?1 AND profile_id = ?2 LIMIT 1",
        params![canon_bot, effective_pid],
        |r| r.get::<_, String>(0),
    ) {
        return Ok(Some(perm));
    }
    if let Ok(perm) = conn.query_row(
        "SELECT permission FROM virtual_browser_permissions WHERE actor_id = ?1 AND profile_id = ?2 LIMIT 1",
        params![canon_bot, effective_pid],
        |r| r.get::<_, String>(0),
    ) {
        return Ok(Some(perm));
    }
    if !allow_managed_default {
        return Ok(None);
    }
    let is_detected: Option<i64> = conn
        .query_row(
            "SELECT is_detected FROM browser_profiles WHERE id = ?1 LIMIT 1",
            params![effective_pid],
            |r| r.get(0),
        )
        .ok();
    match is_detected {
        Some(0) => Ok(Some("allow".into())),
        _ => Ok(None),
    }
}

pub fn set_bot_browser_permission(
    db: &Database,
    bot_id: &str,
    profile_id: &str,
    permission: &str,
    granted_by: &str,
) -> Result<BotBrowserPermissionRecord> {
    let b_raw = bot_id.trim();
    let p = profile_id.trim();
    let perm = permission.trim().to_ascii_lowercase();
    if b_raw.is_empty() || p.is_empty() {
        return Err(anyhow!("bot_id and profile_id are required"));
    }
    if !matches!(perm.as_str(), "allow" | "ask" | "deny") {
        return Err(anyhow!(
            "Invalid browser permission '{permission}' (expected allow, ask, or deny)"
        ));
    }
    let granter = if granted_by.trim().is_empty() {
        "user"
    } else {
        granted_by.trim()
    };
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let b = canonicalize_bot_id_with_conn(&conn, b_raw);
    let resolved_pid = resolve_existing_profile_id(&conn, p)?;
    let use_real_bot_table = bot_exists_in_db(&conn, &b);
    if use_real_bot_table {
        conn.execute(
            "INSERT INTO bot_browser_permissions(bot_id, profile_id, permission, granted_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT(bot_id, profile_id) DO UPDATE SET
                permission = excluded.permission,
                granted_by = excluded.granted_by,
                updated_at = excluded.updated_at",
            params![b, resolved_pid, perm, granter, now],
        )?;
    } else {
        conn.execute(
            "INSERT INTO virtual_browser_permissions(actor_id, profile_id, permission, granted_by, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)
             ON CONFLICT(actor_id, profile_id) DO UPDATE SET
                permission = excluded.permission,
                granted_by = excluded.granted_by,
                updated_at = excluded.updated_at",
            params![b, resolved_pid, perm, granter, now],
        )?;
    }
    let created_at: String = if use_real_bot_table {
        conn.query_row(
            "SELECT created_at FROM bot_browser_permissions WHERE bot_id = ?1 AND profile_id = ?2",
            params![b, resolved_pid],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| now.clone())
    } else {
        conn.query_row(
            "SELECT created_at FROM virtual_browser_permissions WHERE actor_id = ?1 AND profile_id = ?2",
            params![b, resolved_pid],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| now.clone())
    };
    Ok(BotBrowserPermissionRecord {
        bot_id: b,
        profile_id: resolved_pid,
        permission: perm,
        granted_by: granter.to_string(),
        created_at,
        updated_at: now,
    })
}

pub fn list_bot_browser_permissions(
    db: &Database,
    bot_id: Option<&str>,
) -> Result<Vec<BotBrowserPermissionRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut out = Vec::new();
    if let Some(bid_raw) = bot_id.map(str::trim).filter(|s| !s.is_empty()) {
        let bid = canonicalize_bot_id_with_conn(&conn, bid_raw);
        let mut stmt = conn.prepare(
            "SELECT bot_id, profile_id, permission, granted_by, created_at, updated_at FROM (
                SELECT bot_id, profile_id, permission, granted_by, created_at, updated_at
                FROM bot_browser_permissions
                WHERE bot_id = ?1
                UNION ALL
                SELECT actor_id AS bot_id, profile_id, permission, granted_by, created_at, updated_at
                FROM virtual_browser_permissions
                WHERE actor_id = ?1
             )
             ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map(params![bid], |r| {
            Ok(BotBrowserPermissionRecord {
                bot_id: r.get(0)?,
                profile_id: r.get(1)?,
                permission: r.get(2)?,
                granted_by: r.get(3)?,
                created_at: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })?;
        for r in rows.flatten() {
            out.push(r);
        }
    } else {
        let mut stmt = conn.prepare(
            "SELECT bot_id, profile_id, permission, granted_by, created_at, updated_at FROM (
                SELECT bot_id, profile_id, permission, granted_by, created_at, updated_at
                FROM bot_browser_permissions
                UNION ALL
                SELECT actor_id AS bot_id, profile_id, permission, granted_by, created_at, updated_at
                FROM virtual_browser_permissions
             )
             ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(BotBrowserPermissionRecord {
                bot_id: r.get(0)?,
                profile_id: r.get(1)?,
                permission: r.get(2)?,
                granted_by: r.get(3)?,
                created_at: r.get(4)?,
                updated_at: r.get(5)?,
            })
        })?;
        for r in rows.flatten() {
            out.push(r);
        }
    }
    Ok(out)
}

pub fn reset_bot_browser_permission(
    db: &Database,
    bot_id: &str,
    profile_id: Option<&str>,
) -> Result<usize> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let canon_bot = canonicalize_bot_id_with_conn(&conn, bot_id);
    let changed = if let Some(pid) = profile_id.map(str::trim).filter(|s| !s.is_empty()) {
        let c1 = conn.execute(
            "DELETE FROM bot_browser_permissions WHERE bot_id = ?1 AND profile_id = ?2",
            params![canon_bot, pid],
        )?;
        let c2 = conn.execute(
            "DELETE FROM virtual_browser_permissions WHERE actor_id = ?1 AND profile_id = ?2",
            params![canon_bot, pid],
        )?;
        c1 + c2
    } else {
        let c1 = conn.execute(
            "DELETE FROM bot_browser_permissions WHERE bot_id = ?1",
            params![canon_bot],
        )?;
        let c2 = conn.execute(
            "DELETE FROM virtual_browser_permissions WHERE actor_id = ?1",
            params![canon_bot],
        )?;
        c1 + c2
    };
    Ok(changed)
}

pub fn is_localhost_url(raw_url: &str) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed == "about:blank" {
        return true;
    }
    let Ok(parsed) = url::Url::parse(trimmed) else {
        return false;
    };
    let host = parsed
        .host_str()
        .unwrap_or_default()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    host == "127.0.0.1" || host == "localhost" || host == "::1"
}

fn is_forbidden_non_local_ip(ip: IpAddr, allow_private_lan: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_loopback() {
                return false;
            }
            if v4.is_link_local() || v4.is_unspecified() || v4.is_broadcast() || v4.is_multicast() {
                return true;
            }
            if !allow_private_lan
                && (v4.is_private()
                    || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000))
            {
                return true;
            }
            false
        }
        IpAddr::V6(v6) => {
            if let Some(mapped_v4) = v6.to_ipv4_mapped() {
                return is_forbidden_non_local_ip(IpAddr::V4(mapped_v4), allow_private_lan);
            }
            if v6.is_loopback() {
                return false;
            }
            if v6.is_unspecified() || v6.is_multicast() || ((v6.segments()[0] & 0xffc0) == 0xfe80) {
                return true;
            }
            if !allow_private_lan && ((v6.segments()[0] & 0xfe00) == 0xfc00) {
                return true;
            }
            false
        }
    }
}

/// Unified browser & computer URL safety + SSRF validator.
pub fn validate_browser_url(raw_url: &str, confirmed: bool) -> Result<url::Url> {
    let trimmed = raw_url.trim();
    let parsed = url::Url::parse(trimmed).context("Invalid URL for browser navigation")?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(anyhow!("Only http:// and https:// browser URLs are permitted"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow!("Missing hostname in browser URL"))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();

    if host == "169.254.169.254"
        || host == "metadata.google.internal"
        || host == "metadata.goog"
        || host.starts_with("169.254.")
        || host.ends_with(".internal")
    {
        return Err(anyhow!(
            "Security guard: blocked cloud metadata / internal link-local target ({host})"
        ));
    }

    let is_local = host == "127.0.0.1" || host == "localhost" || host == "::1";
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_forbidden_non_local_ip(ip, confirmed) {
            return Err(anyhow!("Security guard: blocked private/non-public IP target ({ip})"));
        }
    }

    if parsed.scheme() == "http" && !is_local && !confirmed {
        return Err(anyhow!(
            "Plain remote HTTP URL ('{trimmed}') requires explicit confirmation (confirmed: true); use HTTPS or localhost"
        ));
    }

    Ok(parsed)
}

/// Evaluates whether a browser/computer action targets localhost smoothly vs external or dangerous (payment/submit/login/delete) actions.
pub fn classify_browser_or_computer_action(
    urls: &[&str],
    action_kind: &str,
    selector_or_target: &str,
    text_or_value: &str,
    explicit_external_grant: bool,
) -> BrowserActionSafety {
    let non_empty_urls: Vec<&str> = urls
        .iter()
        .copied()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "about:blank")
        .collect();

    let is_local_origin = !non_empty_urls.is_empty()
        && non_empty_urls.iter().all(|u| is_localhost_url(u));

    if action_kind.trim().eq_ignore_ascii_case("handover") {
        return BrowserActionSafety {
            approved_test_origin: true,
            is_local_origin,
            is_dangerous_external: false,
            reason: None,
        };
    }

    let combined = format!(
        "{} {} {} {}",
        action_kind,
        selector_or_target,
        text_or_value,
        non_empty_urls.join(" ")
    )
    .to_ascii_lowercase();

    static DANGEROUS_KW_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r#"(?i)(?:\bcheckout\b|\bpayment\b|\bpay[_-]?now\b|\bpurchase\b|\bbuy[_-]?now\b|\bplace[_-]?order\b|\bconfirm[_-]?order\b|\bcomplete[_-]?purchase\b|\bcredit[_-]?card\b|\bcard[_-]?number\b|\bcvv\b|\bbilling\b|\bsend[_-]?money\b|\bwire[_-]?transfer\b|\bwire\s+(?:money|funds|payment|transfer)\b|\bbank\s+transfer\b|\btransfer\s+(?:money|funds|payment)\b|\bwithdraw\b|\bdelete[_ -]account\b|\bclose[_ -]account\b|\bdeactivate[_ -]account\b|\bdelete[_ -](?:repo|repository|project|workspace|database)\b|\bdrop[_-]?table\b|\bpublish[_ -](?:release|package|site|app|now)\b|\bdeploy[_ -](?:to[_ -]prod|production|now)\b)"#,
        )
        .expect("dangerous keyword regex")
    });
    static SUBMIT_WORD_RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(
            r"(?i)\bsubmit\s+(?:order|payment|checkout|purchase|transfer|wire|deploy|publish|delete|deletion)\b",
        )
        .expect("submit word regex")
    });
    let act_l = action_kind.trim().to_ascii_lowercase();
    let is_mutating_act = matches!(
        act_l.as_str(),
        "click" | "double_click" | "press_key" | "hotkey" | "submit" | "type" | "fill" | "batch" | "browser_eval" | "eval"
    ) || act_l.contains("click")
        || act_l.contains("submit");
    let target_and_val = format!("{selector_or_target} {text_or_value}").to_ascii_lowercase();
    let looks_dangerous = DANGEROUS_KW_RE.is_match(&combined)
        || (is_mutating_act && SUBMIT_WORD_RE.is_match(&target_and_val))
        || act_l == "upload";

    if !is_local_origin && looks_dangerous && !explicit_external_grant {
        return BrowserActionSafety {
            approved_test_origin: false,
            is_local_origin: false,
            is_dangerous_external: true,
            reason: Some(format!(
                "External sensitive/destructive action ('{action_kind}') requires explicit approval"
            )),
        };
    }

    let approved_test_origin = is_local_origin || explicit_external_grant;
    BrowserActionSafety {
        approved_test_origin,
        is_local_origin,
        is_dangerous_external: false,
        reason: if approved_test_origin {
            None
        } else {
            Some("External non-localhost interactive browser action requires approval".into())
        },
    }
}

pub fn read_devtools_active_port(profile_dir: &Path) -> Option<(u16, String)> {
    let p = profile_dir.join("DevToolsActivePort");
    let raw = std::fs::read_to_string(p).ok()?;
    let mut lines = raw.lines().map(str::trim).filter(|s| !s.is_empty());
    let port = lines.next()?.parse::<u16>().ok()?;
    let ws_path = lines.next().unwrap_or("/devtools/browser").to_string();
    Some((port, ws_path))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserRunProfileResolution {
    pub profile_id: Option<String>,
    pub profile_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    pub cdp_url: Option<String>,
    pub lock_collision_avoided: bool,
    pub strategy: String,
}

fn normalize_path_cmp(p: &Path) -> String {
    let canonical = crate::security::dunce_canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = canonical.to_string_lossy().replace('\\', "/");
    let trimmed = s.trim_end_matches('/').to_string();
    if cfg!(windows) {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed
    }
}

fn paths_match(a: &Path, b: &Path) -> bool {
    normalize_path_cmp(a) == normalize_path_cmp(b)
}

fn format_browser_ws_url(port: u16, ws_path: Option<&str>) -> String {
    let raw_path = ws_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("/devtools/browser");
    let clean_path = if raw_path.starts_with('/') {
        raw_path.to_string()
    } else {
        format!("/{raw_path}")
    };
    format!("ws://127.0.0.1:{port}{clean_path}")
}

pub async fn check_cdp_port_alive(port: u16) -> bool {
    check_tcp_port_alive_async(port).await
}

async fn check_cdp_http_alive(port: u16) -> bool {
    if port == 0 {
        return false;
    }
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(350))
        .build()
    else {
        return false;
    };
    for path in ["/json/version", "/json/list"] {
        if let Ok(resp) = client
            .get(format!("http://127.0.0.1:{port}{path}"))
            .send()
            .await
        {
            if resp.status().is_success() {
                return true;
            }
        }
    }
    false
}

async fn probe_cdp_ws_url(ws_url: &str) -> bool {
    let (base_ws, _) = split_cdp_ws_target(ws_url);
    // Reuse existing pooled connection instead of opening another Chrome WS (prevents Chrome 144+ consent dialogs)
    if let Some(existing) = global_cdp_pool().lock().await.get(base_ws).cloned() {
        if !existing.is_dead() {
            if let Ok(res) = existing
                .call_raw_timeout(
                    None,
                    "Browser.getVersion",
                    json!({}),
                    std::time::Duration::from_millis(900),
                )
                .await
            {
                if res.get("result").is_some() {
                    return true;
                }
            }
        }
    }
    match ensure_global_cdp_conn(base_ws).await {
        Ok(conn) => conn
            .call_raw_timeout(
                None,
                "Browser.getVersion",
                json!({}),
                std::time::Duration::from_millis(900),
            )
            .await
            .is_ok_and(|res| res.get("result").is_some()),
        Err(_) => false,
    }
}

pub async fn probe_cdp_endpoint(port: u16, ws_path: Option<&str>) -> bool {
    if !check_tcp_port_alive_async(port).await {
        return false;
    }
    let ws_url = format_browser_ws_url(port, ws_path);
    if probe_cdp_ws_url(&ws_url).await {
        return true;
    }
    check_cdp_http_alive(port).await
}

pub fn split_cdp_ws_target(ws_url: &str) -> (&str, Option<&str>) {
    if let Some((base, tid)) = ws_url.split_once("#cdp_target=") {
        let trimmed = tid.trim();
        if !trimmed.is_empty() {
            return (base, Some(trimmed));
        }
    }
    (ws_url, None)
}

#[cfg(windows)]
fn is_pid_alive_win(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    const STILL_ACTIVE_CODE: u32 = 259;
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(h, &mut exit_code);
        let _ = CloseHandle(h);
        ok != 0 && exit_code == STILL_ACTIVE_CODE
    }
}

fn is_chromium_profile_locked(profile_dir: &Path) -> bool {
    let lockfile = profile_dir.join("lockfile");
    if lockfile.exists() {
        #[cfg(windows)]
        {
            match std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&lockfile)
            {
                Ok(_) => {}
                Err(e) => {
                    if e.raw_os_error() == Some(32)
                        || e.kind() == std::io::ErrorKind::PermissionDenied
                    {
                        return true;
                    }
                }
            }
        }
        #[cfg(not(windows))]
        {
            let _ = &lockfile;
        }
    }
    #[cfg(unix)]
    {
        let singleton = profile_dir.join("SingletonLock");
        if let Ok(target) = std::fs::read_link(&singleton) {
            if let Some((_, pid_str)) = target.to_string_lossy().rsplit_once('-') {
                if let Ok(pid) = pid_str.parse::<u32>() {
                    if Path::new(&format!("/proc/{pid}")).exists() {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Resolves `profile_dir` vs `cdp_url` for `browser_run` while preventing Chromium profile lock collisions
/// whenever the target profile is already held open by `BrowserCdpManager` or an active DevTools port.
pub async fn resolve_browser_run_profile_target(
    db: &Database,
    mgr: &BrowserCdpManager,
    requested_profile_id: Option<&str>,
    requested_profile_dir: Option<&str>,
) -> BrowserRunProfileResolution {
    let req_pid = requested_profile_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let req_dir = requested_profile_dir
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let db_c = db.clone();
    let need_preferred = req_pid.is_none() && req_dir.is_none();
    let (profiles, preferred) = tokio::task::spawn_blocking(move || {
        let profiles = list_browser_profiles(&db_c).unwrap_or_default();
        let preferred = if need_preferred {
            resolve_preferred_default_profile(&db_c)
        } else {
            None
        };
        (profiles, preferred)
    })
    .await
    .unwrap_or_default();
    let matched_profile = if let Some(pid) = req_pid {
        profiles
            .iter()
            .find(|p| p.id == pid || p.name.eq_ignore_ascii_case(pid))
            .cloned()
    } else if let Some(dir_str) = req_dir {
        let dir_p = Path::new(dir_str);
        profiles
            .iter()
            .find(|p| paths_match(Path::new(&p.user_data_dir), dir_p))
            .cloned()
    } else {
        preferred
    };

    let target_pid = matched_profile
        .as_ref()
        .map(|p| p.id.clone())
        .or_else(|| req_pid.map(String::from));
    let target_dir = req_dir
        .map(String::from)
        .or_else(|| matched_profile.as_ref().map(|p| p.user_data_dir.clone()));
    let target_profile_directory = matched_profile
        .as_ref()
        .and_then(|p| p.profile_directory.clone());
    let target_executable_path = matched_profile
        .as_ref()
        .and_then(|p| p.executable_path.clone());

    let sess_opt = mgr.session.lock().await.clone();
    if let Some(sess) = sess_opt {
        let matches_pid = target_pid
            .as_deref()
            .is_some_and(|pid| pid == sess.profile_id || sess.source_profile_id.as_deref() == Some(pid));
        let matches_dir = target_dir
            .as_deref()
            .is_some_and(|d| paths_match(Path::new(d), &sess.profile_dir));

        if matches_pid || matches_dir {
            if let Some((dt_port, ws_path)) = read_devtools_active_port(&sess.profile_dir) {
                if check_tcp_port_alive_async(dt_port).await
                    && probe_cdp_endpoint(dt_port, Some(&ws_path)).await
                {
                    return BrowserRunProfileResolution {
                        profile_id: target_pid,
                        profile_dir: None,
                        profile_directory: None,
                        executable_path: target_executable_path,
                        cdp_url: Some(format_browser_ws_url(dt_port, Some(&ws_path))),
                        lock_collision_avoided: true,
                        strategy: "cdp_attach".into(),
                    };
                }
            }
            if check_tcp_port_alive_async(sess.port).await {
                let (base_ws, _) = split_cdp_ws_target(&sess.ws_url);
                if probe_cdp_ws_url(base_ws).await {
                    return BrowserRunProfileResolution {
                        profile_id: target_pid,
                        profile_dir: None,
                        profile_directory: None,
                        executable_path: target_executable_path,
                        cdp_url: Some(base_ws.to_string()),
                        lock_collision_avoided: true,
                        strategy: "cdp_attach".into(),
                    };
                }
                if check_cdp_http_alive(sess.port).await {
                    return BrowserRunProfileResolution {
                        profile_id: target_pid,
                        profile_dir: None,
                        profile_directory: None,
                        executable_path: target_executable_path,
                        cdp_url: Some(format!("http://127.0.0.1:{}", sess.port)),
                        lock_collision_avoided: true,
                        strategy: "cdp_attach".into(),
                    };
                }
            }
            // Profile is held open by BrowserCdpManager without a reachable CDP endpoint:
            // never launch a second persistent context against the locked user_data_dir.
            return BrowserRunProfileResolution {
                profile_id: target_pid,
                profile_dir: None,
                profile_directory: None,
                executable_path: target_executable_path,
                cdp_url: None,
                lock_collision_avoided: true,
                strategy: "ephemeral_fallback".into(),
            };
        }
    }

    if let Some(ref td) = target_dir {
        let td_path = Path::new(td);
        if let Some((dt_port, ws_path)) = read_devtools_active_port(td_path) {
            if check_tcp_port_alive_async(dt_port).await
                && probe_cdp_endpoint(dt_port, Some(&ws_path)).await
            {
                return BrowserRunProfileResolution {
                    profile_id: target_pid,
                    profile_dir: None,
                    profile_directory: None,
                    executable_path: target_executable_path,
                    cdp_url: Some(format_browser_ws_url(dt_port, Some(&ws_path))),
                    lock_collision_avoided: true,
                    strategy: "cdp_attach".into(),
                };
            }
        }
        if is_chromium_profile_locked(td_path) {
            return BrowserRunProfileResolution {
                profile_id: target_pid,
                profile_dir: None,
                profile_directory: None,
                executable_path: target_executable_path,
                cdp_url: None,
                lock_collision_avoided: true,
                strategy: "ephemeral_fallback".into(),
            };
        }
    }

    BrowserRunProfileResolution {
        profile_id: target_pid,
        profile_dir: target_dir,
        profile_directory: target_profile_directory,
        executable_path: target_executable_path,
        cdp_url: None,
        lock_collision_avoided: false,
        strategy: "persistent_dir".into(),
    }
}

fn pick_best_target_from_infos<'a>(
    target_infos: &'a [Value],
    activity_map: Option<&HashMap<String, CdpTargetMeta>>,
    preferred_target_id: Option<&str>,
) -> Option<&'a Value> {
    if let Some(pref) = preferred_target_id {
        if let Some(exact) = target_infos.iter().find(|t| {
            t.get("targetId").and_then(|v| v.as_str()) == Some(pref)
                && t.get("type").and_then(|v| v.as_str()) == Some("page")
        }) {
            return Some(exact);
        }
    }
    let pages: Vec<&Value> = target_infos
        .iter()
        .filter(|t| t.get("type").and_then(|v| v.as_str()) == Some("page"))
        .collect();
    if pages.is_empty() {
        return None;
    }
    let score = |t: &Value| -> (u8, u64) {
        let tid = t.get("targetId").and_then(|v| v.as_str()).unwrap_or("");
        let url = t.get("url").and_then(|v| v.as_str()).unwrap_or("");
        let attached = t.get("attached").and_then(|v| v.as_bool()).unwrap_or(false);
        let tier = if url.starts_with("devtools://") || url.starts_with("chrome-extension://") {
            0
        } else if (url.starts_with("http://") || url.starts_with("https://")) && attached {
            4
        } else if url.starts_with("http://") || url.starts_with("https://") {
            3
        } else if attached {
            2
        } else {
            1
        };
        let seq = activity_map
            .and_then(|m| m.get(tid))
            .map(|m| m.last_active_seq)
            .unwrap_or(0);
        (tier, seq)
    };
    pages.into_iter().max_by_key(|t| score(t))
}

async fn pick_and_attach_best_target(
    conn: &Arc<PersistentCdpConn>,
) -> Result<(String, String, String, String)> {
    let preferred = conn
        .buffers
        .lock()
        .ok()
        .and_then(|b| b.active_target_id.clone());
    let targets_res = conn.call(None, "Target.getTargets", json!({})).await?;
    let target_infos = targets_res
        .get("targetInfos")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let meta_snap = conn.target_meta.lock().await.clone();
    if let Some(item) = pick_best_target_from_infos(&target_infos, Some(&meta_snap), preferred.as_deref()) {
        if let Some(tid) = item.get("targetId").and_then(|v| v.as_str()) {
            let sid = conn.ensure_attached_session(tid).await?;
            let url = item.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            return Ok((tid.to_string(), sid, url, title));
        }
    }
    let created = conn
        .call(None, "Target.createTarget", json!({ "url": "about:blank" }))
        .await?;
    let tid = created
        .get("targetId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("No CDP page target available"))?
        .to_string();
    let sid = conn.ensure_attached_session(&tid).await?;
    Ok((tid, sid, "about:blank".to_string(), String::new()))
}

async fn ensure_global_cdp_conn(base_ws: &str) -> Result<Arc<PersistentCdpConn>> {
    {
        let mut pool = global_cdp_pool().lock().await;
        if let Some(existing) = pool.get(base_ws).cloned() {
            if !existing.is_dead() {
                return Ok(existing);
            }
            pool.remove(base_ws);
        }
    }
    let conn = PersistentCdpConn::connect(base_ws, Arc::new(Mutex::new(CdpTelemetryBuffers::default()))).await?;
    global_cdp_pool()
        .lock()
        .await
        .insert(base_ws.to_string(), conn.clone());
    Ok(conn)
}

pub async fn fetch_cdp_target_ws_with_fallback(
    port: u16,
    browser_ws_path: Option<&str>,
) -> Result<(String, String, String)> {
    if !check_tcp_port_alive_async(port).await {
        return Err(anyhow!("CDP port {port} is not reachable"));
    }
    let browser_ws = format_browser_ws_url(port, browser_ws_path);
    match ensure_global_cdp_conn(&browser_ws).await {
        Ok(conn) => {
            if let Ok((tid, _sid, url, title)) = pick_and_attach_best_target(&conn).await {
                return Ok((format!("{browser_ws}#cdp_target={tid}"), url, title));
            }
        }
        Err(_) if browser_ws_path.is_none() => {
            if let Ok(http_ok) = fetch_cdp_page_ws(port).await {
                return Ok(http_ok);
            }
        }
        Err(e) => {
            if browser_ws_path.is_some() {
                return Err(e);
            }
        }
    }
    if browser_ws_path.is_none() {
        if let Ok(http_ok) = fetch_cdp_page_ws(port).await {
            return Ok(http_ok);
        }
    }
    Err(anyhow!("No CDP page target available on port {port}"))
}

async fn fetch_cdp_page_ws(port: u16) -> Result<(String, String, String)> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(900))
        .build()?;
    let resp = client
        .get(format!("http://127.0.0.1:{port}/json/list"))
        .send()
        .await?;
    let list: Vec<Value> = resp.json().await?;
    for item in &list {
        if item.get("type").and_then(|v| v.as_str()) == Some("page") {
            if let Some(ws) = item.get("webSocketDebuggerUrl").and_then(|v| v.as_str()) {
                let url = item.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
                return Ok((ws.to_string(), url, title));
            }
        }
    }
    Err(anyhow!("No CDP page target available on port {port}"))
}

pub async fn cdp_call(ws_url: &str, method: &str, params: Value) -> Result<Value> {
    let (base_ws, target_id_opt) = split_cdp_ws_target(ws_url);
    let conn = ensure_global_cdp_conn(base_ws).await?;
    let sid = if base_ws.contains("/devtools/page/") {
        None
    } else if let Some(tid) = target_id_opt {
        Some(conn.ensure_attached_session(tid).await?)
    } else {
        None
    };
    conn.call(sid.as_deref(), method, params).await
}

pub async fn inspect_dom_via_cdp(
    ws_url: &str,
    selector: Option<&str>,
    include_html: bool,
    include_styles: bool,
) -> Result<Value> {
    let sel_json = serde_json::to_string(&selector.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let expr = format!(
        r#"(() => {{
  const selector = {sel_json};
  const includeHtml = {include_html};
  const includeStyles = {include_styles};
  const styleKeys = ['display','position','width','height','margin','padding','color','backgroundColor','fontSize','fontWeight','fontFamily','borderRadius','gap'];
  const pickStyles = (el) => {{
    if (!includeStyles) return undefined;
    const cs = getComputedStyle(el);
    const out = {{}};
    for (const k of styleKeys) {{ out[k] = cs[k]; }}
    return out;
  }};
  const rootEls = selector ? Array.from(document.querySelectorAll(selector)).slice(0, 12) : [];
  const defaultEls = selector ? rootEls : Array.from(document.querySelectorAll('a,button,input,textarea,select,[role=button],h1,h2,h3')).slice(0, 40);
  const elements = defaultEls.map((el, i) => {{
    const r = el.getBoundingClientRect();
    return {{
      index: i,
      tag: el.tagName.toLowerCase(),
      id: el.id || undefined,
      className: typeof el.className === 'string' && el.className ? el.className : undefined,
      text: (el.innerText || el.textContent || el.value || '').trim().slice(0, 140) || undefined,
      rect: {{ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }},
      styles: selector ? pickStyles(el) : undefined
    }};
  }});
  let html = undefined;
  if (includeHtml) {{
    const targetNode = rootEls[0] || document.body || document.documentElement;
    if (targetNode) {{
      html = String(targetNode.outerHTML || '').slice(0, 24000);
    }}
  }}
  return {{
    source: 'chrome_remote_debugging',
    url: location.href,
    title: document.title,
    viewport: {{
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY)
    }},
    html,
    elements
  }};
}})()"#
    );
    let res = cdp_call(
        ws_url,
        "Runtime.evaluate",
        json!({ "expression": expr, "returnByValue": true }),
    )
    .await?;
    res.pointer("/result/value")
        .cloned()
        .ok_or_else(|| anyhow!("Chrome Remote Debugging Runtime.evaluate returned empty inspection"))
}

/// Passive native Chrome Remote Debugging status check.
/// NEVER opens a new WebSocket connection — prevents repeated Chrome "Allow remote debugging?" dialogs.
pub async fn get_native_devtools_status_passive() -> Value {
    let roots: Vec<(String, PathBuf)> = default_discovery_roots()
        .into_iter()
        .map(|r| (r.family, r.user_data_dir))
        .collect();
    get_native_devtools_status_passive_in_roots(&roots).await
}

pub async fn get_native_devtools_status_passive_in_roots(roots: &[(String, PathBuf)]) -> Value {
    if let Some((family, _ud, port, ws_path, is_connected)) =
        discover_native_devtools_passive_in_roots(roots).await
    {
        return json!({
            "connected": is_connected,
            "available": true,
            "requires_connect": !is_connected,
            "browser_family": family,
            "port": port,
            "ws_path": ws_path,
            "active_url": null,
            "active_title": null,
        });
    }
    json!({
        "connected": false,
        "available": false,
        "requires_connect": false,
        "browser_family": null,
        "port": null,
        "active_url": null,
        "active_title": null,
    })
}

/// Default status check is passive so callers (e.g. Settings mount) never spam Chrome consent dialogs.
pub async fn get_native_devtools_status() -> Value {
    get_native_devtools_status_passive().await
}

/// Explicit user-initiated Chrome Remote Debugging handshake.
/// Opens and caches a pooled WebSocket connection (triggering Chrome's single prompt once).
pub async fn connect_native_devtools() -> Value {
    if let Some((family, _ud, port, ws_path)) = discover_active_native_devtools().await {
        let mut active_url: Option<String> = None;
        let mut active_title: Option<String> = None;
        if let Ok((_, u, t)) = fetch_cdp_target_ws_with_fallback(port, Some(&ws_path)).await {
            if !u.is_empty() {
                active_url = Some(u);
            }
            if !t.is_empty() {
                active_title = Some(t);
            }
        }
        return json!({
            "connected": true,
            "available": true,
            "requires_connect": false,
            "browser_family": family,
            "port": port,
            "ws_path": ws_path,
            "active_url": active_url,
            "active_title": active_title,
        });
    }
    let mut passive = get_native_devtools_status_passive().await;
    if let Some(obj) = passive.as_object_mut() {
        obj.insert("connected".into(), json!(false));
    }
    passive
}

pub async fn inspect_active_browser_via_cdp(
    mgr: &BrowserCdpManager,
    desktop_ws_opt: Option<&str>,
    selector: Option<&str>,
    include_html: bool,
    include_styles: bool,
) -> Result<Value> {
    if let Some(sess) = mgr.session.lock().await.clone() {
        if let Ok(v) = inspect_dom_via_cdp(&sess.ws_url, selector, include_html, include_styles).await {
            return Ok(v);
        }
    }
    if let Some(dws) = desktop_ws_opt {
        if let Ok(v) = inspect_dom_via_cdp(dws, selector, include_html, include_styles).await {
            return Ok(v);
        }
    }
    if let Some((_fam, _ud, port, ws_path)) = discover_active_native_devtools().await {
        if let Ok((ws_url, _, _)) = fetch_cdp_target_ws_with_fallback(port, Some(&ws_path)).await {
            return inspect_dom_via_cdp(&ws_url, selector, include_html, include_styles).await;
        }
    }
    Err(anyhow!(
        "No connected Chrome extension OR active Chrome Remote Debugging session found. Either load the unpacked extension in chrome://extensions OR enable Remote Debugging at chrome://inspect/#remote-debugging."
    ))
}

pub async fn cdp_dispatch_mouse_click(
    ws_url: &str,
    x: f64,
    y: f64,
    button: &str,
    click_count: i64,
) -> Result<()> {
    cdp_call(
        ws_url,
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": x, "y": y }),
    )
    .await?;
    cdp_call(
        ws_url,
        "Input.dispatchMouseEvent",
        json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "clickCount": click_count }),
    )
    .await?;
    cdp_call(
        ws_url,
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "clickCount": click_count }),
    )
    .await?;
    Ok(())
}

pub async fn cdp_dispatch_key_text(ws_url: &str, text: &str) -> Result<()> {
    cdp_call(ws_url, "Input.insertText", json!({ "text": text })).await?;
    Ok(())
}

pub async fn cdp_dispatch_key_press(ws_url: &str, key: &str) -> Result<()> {
    let spec = cdp_key_spec(key)?;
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
    cdp_call(ws_url, "Input.dispatchKeyEvent", down).await?;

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
    cdp_call(ws_url, "Input.dispatchKeyEvent", up).await?;
    Ok(())
}

fn push_console_entry_locked(b: &mut CdpTelemetryBuffers, entry: ConsoleErrorEntry) {
    b.console_errors.push_back(entry);
    while b.console_errors.len() > 300 {
        b.console_errors.pop_front();
    }
}

fn push_network_failure_locked(b: &mut CdpTelemetryBuffers, entry: NetworkFailureEntry) {
    if let Some(last) = b.network_failures.back_mut() {
        if last.url == entry.url && last.category == entry.category {
            if last.method == "FETCH" && entry.method != "FETCH" {
                last.method = entry.method;
            }
            if last.error_text.len() < entry.error_text.len() {
                last.error_text = entry.error_text;
                last.message = entry.message;
                last.reason = entry.reason;
            }
            return;
        }
    }
    b.network_failures.push_back(entry);
    while b.network_failures.len() > 300 {
        b.network_failures.pop_front();
    }
}

fn is_cors_indicator(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("cors")
        || lower.contains("access-control-allow-origin")
        || lower.contains("access-control-")
        || lower.contains("cross-origin")
        || lower.contains("preflight")
}

pub fn process_cdp_event(
    method: &str,
    params: &Value,
    buffers: &Mutex<CdpTelemetryBuffers>,
    req_meta: &mut std::collections::HashMap<String, (String, String)>,
) {
    process_cdp_event_scoped(None, method, params, buffers, req_meta);
}

pub fn process_cdp_event_scoped(
    session_id: Option<&str>,
    method: &str,
    params: &Value,
    buffers: &Mutex<CdpTelemetryBuffers>,
    req_meta: &mut std::collections::HashMap<String, (String, String)>,
) {
    let now = Utc::now().to_rfc3339();
    let meta_key = |rid: &str| -> String {
        match session_id {
            Some(s) if !s.is_empty() => format!("{s}::{rid}"),
            _ => rid.to_string(),
        }
    };
    match method {
        "Network.requestWillBeSent" => {
            if let (Some(rid), Some(u)) = (
                params.get("requestId").and_then(|v| v.as_str()),
                params.pointer("/request/url").and_then(|v| v.as_str()),
            ) {
                let http_method = params
                    .pointer("/request/method")
                    .and_then(|v| v.as_str())
                    .unwrap_or("GET")
                    .to_ascii_uppercase();
                if req_meta.len() > 1000 {
                    req_meta.clear();
                }
                req_meta.insert(meta_key(rid), (u.to_string(), http_method));
            }
        }
        "Page.frameNavigated" => {
            if params.pointer("/frame/parentId").is_none() {
                if let Some(u) = params.pointer("/frame/url").and_then(|v| v.as_str()) {
                    if let Ok(mut b) = buffers.lock() {
                        b.active_url = u.to_string();
                    }
                }
            }
        }
        "Runtime.consoleAPICalled" => {
            let level = params.get("type").and_then(|v| v.as_str()).unwrap_or("log");
            if level == "error" || level == "assert" {
                let format_arg = |x: &Value| -> Option<String> {
                    if let Some(v) = x.get("value") {
                        if let Some(s) = v.as_str() {
                            return Some(s.to_string());
                        }
                        return Some(v.to_string());
                    }
                    if let Some(u) = x.get("unserializableValue").and_then(|v| v.as_str()) {
                        return Some(u.to_string());
                    }
                    if let Some(d) = x.get("description").and_then(|v| v.as_str()) {
                        return Some(d.to_string());
                    }
                    if let Some(props) = x.pointer("/preview/properties").and_then(|v| v.as_array()) {
                        let parts: Vec<String> = props
                            .iter()
                            .filter_map(|p| {
                                let k = p.get("name").and_then(|v| v.as_str())?;
                                let val = p
                                    .get("value")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("...");
                                Some(format!("{k}: {val}"))
                            })
                            .collect();
                        if !parts.is_empty() {
                            return Some(format!("{{{}}}", parts.join(", ")));
                        }
                    }
                    x.get("type").and_then(|v| v.as_str()).map(String::from)
                };
                let args_txt = params
                    .get("args")
                    .and_then(|a| a.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(format_arg)
                            .collect::<Vec<_>>()
                            .join(" ")
                    })
                    .unwrap_or_default();
                let frame_url = params
                    .pointer("/stackTrace/callFrames/0/url")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty());
                let frame_line = params
                    .pointer("/stackTrace/callFrames/0/lineNumber")
                    .and_then(|v| v.as_u64());
                let url = match (frame_url, frame_line) {
                    (Some(u), Some(ln)) => Some(format!("{u}:{}", ln + 1)),
                    (Some(u), None) => Some(u.to_string()),
                    _ => None,
                };
                let msg: String = if args_txt.trim().is_empty() {
                    format!("console.{level}()")
                } else {
                    args_txt.chars().take(800).collect()
                };
                if let Ok(mut b) = buffers.lock() {
                    push_console_entry_locked(
                        &mut b,
                        ConsoleErrorEntry {
                            category: "console".to_string(),
                            level: level.to_string(),
                            text: msg.clone(),
                            message: msg,
                            url,
                            timestamp: now,
                        },
                    );
                }
            }
        }
        "Runtime.exceptionThrown" => {
            let desc = params
                .pointer("/exceptionDetails/exception/description")
                .or_else(|| params.pointer("/exceptionDetails/text"))
                .and_then(|v| v.as_str())
                .unwrap_or("Uncaught JS exception");
            let msg: String = desc.chars().take(800).collect();
            let url = params
                .pointer("/exceptionDetails/url")
                .and_then(|v| v.as_str())
                .map(String::from);
            if let Ok(mut b) = buffers.lock() {
                push_console_entry_locked(
                    &mut b,
                    ConsoleErrorEntry {
                        category: "console".to_string(),
                        level: "exception".into(),
                        text: msg.clone(),
                        message: msg,
                        url,
                        timestamp: now,
                    },
                );
            }
        }
        "Log.entryAdded" => {
            let level = params
                .pointer("/entry/level")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if level == "error" {
                let text = params
                    .pointer("/entry/text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let msg: String = text.chars().take(800).collect();
                let entry_url = params
                    .pointer("/entry/url")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                if let Ok(mut b) = buffers.lock() {
                    push_console_entry_locked(
                        &mut b,
                        ConsoleErrorEntry {
                            category: "console".to_string(),
                            level: "browser_log".into(),
                            text: msg.clone(),
                            message: msg.clone(),
                            url: entry_url.clone(),
                            timestamp: now.clone(),
                        },
                    );
                    if is_cors_indicator(text) {
                        push_network_failure_locked(
                            &mut b,
                            NetworkFailureEntry {
                                url: entry_url.unwrap_or_default(),
                                method: "FETCH".into(),
                                status: None,
                                category: "cors".into(),
                                message: msg.clone(),
                                error_text: msg,
                                reason: "CORS policy blocked request".into(),
                                timestamp: now,
                            },
                        );
                    }
                }
            }
        }
        "Network.responseReceived" => {
            let status = params
                .pointer("/response/status")
                .and_then(|v| v.as_i64())
                .unwrap_or(200);
            if status >= 400 {
                let rid = params
                    .get("requestId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let req_info = req_meta.get(&meta_key(rid)).cloned();
                let url = params
                    .pointer("/response/url")
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .or_else(|| req_info.as_ref().map(|(u, _)| u.clone()))
                    .unwrap_or_default();
                let http_method = req_info
                    .map(|(_, m)| m)
                    .unwrap_or_else(|| "GET".to_string());
                let status_txt = params
                    .pointer("/response/statusText")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let reason_str = if status_txt.is_empty() {
                    format!("HTTP {status}")
                } else {
                    format!("HTTP {status} {status_txt}")
                };
                let category = if status >= 500 { "http_5xx" } else { "network" };
                if let Ok(mut b) = buffers.lock() {
                    push_network_failure_locked(
                        &mut b,
                        NetworkFailureEntry {
                            url,
                            method: http_method,
                            status: Some(status),
                            category: category.to_string(),
                            message: reason_str.clone(),
                            error_text: reason_str.clone(),
                            reason: reason_str,
                            timestamp: now,
                        },
                    );
                }
            }
        }
        "Network.loadingFailed" => {
            let raw_error_text = params
                .get("errorText")
                .and_then(|v| v.as_str())
                .unwrap_or("loading_failed")
                .to_string();
            let rid = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let (failed_url, http_method) = req_meta.remove(&meta_key(rid)).unwrap_or_else(|| {
                (
                    rid.to_string(),
                    params
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("FETCH")
                        .to_ascii_uppercase(),
                )
            });
            if raw_error_text != "net::ERR_ABORTED" {
                let blocked_reason = params
                    .get("blockedReason")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let has_cors_status = params.get("corsErrorStatus").is_some();
                let is_cors = blocked_reason.eq_ignore_ascii_case("cors")
                    || has_cors_status
                    || is_cors_indicator(&raw_error_text);
                let category = if is_cors { "cors" } else { "network" };
                let desc = if is_cors && !is_cors_indicator(&raw_error_text) {
                    format!("CORS blocked ({raw_error_text})")
                } else {
                    raw_error_text.clone()
                };
                if let Ok(mut b) = buffers.lock() {
                    push_network_failure_locked(
                        &mut b,
                        NetworkFailureEntry {
                            url: failed_url,
                            method: http_method,
                            status: None,
                            category: category.to_string(),
                            message: desc.clone(),
                            error_text: desc.clone(),
                            reason: desc,
                            timestamp: now,
                        },
                    );
                }
            }
        }
        _ => {}
    }
}

async fn attach_listener_and_wait(mgr: &BrowserCdpManager, ws_url: &str) {
    if let Ok(mut guard) = mgr.listener_task.lock() {
        if let Some(old_h) = guard.take() {
            old_h.abort();
        }
    }
    let (base_ws, target_id_opt) = split_cdp_ws_target(ws_url);
    let Ok(conn) = mgr.ensure_conn(base_ws).await else {
        return;
    };
    if let Some(tid) = target_id_opt {
        if !base_ws.contains("/devtools/page/") {
            if let Ok(sid) = conn.ensure_attached_session(tid).await {
                if let Ok(mut b) = mgr.buffers.lock() {
                    b.active_target_id = Some(tid.to_string());
                }
                let _ = sid;
            }
        }
    } else if base_ws.contains("/devtools/page/") {
        let mut acked = 0u8;
        for method in ["Runtime.enable", "Network.enable", "Log.enable", "Page.enable"] {
            if let Ok(resp) = conn
                .call_raw_timeout(
                    None,
                    method,
                    json!({}),
                    std::time::Duration::from_millis(1200),
                )
                .await
            {
                if resp.get("error").is_none() && resp.get("result").is_some() {
                    acked = acked.saturating_add(1);
                }
            }
        }
        tracing::debug!("Direct page CDP acked {acked}/4 domains");
    } else if let Ok((tid, _sid, _, _)) = pick_and_attach_best_target(&conn).await {
        if let Ok(mut b) = mgr.buffers.lock() {
            b.active_target_id = Some(tid);
        }
    }
}

fn cdp_eval_value(res: &Value) -> Value {
    // call_raw_timeout returns the protocol envelope; call() strips one result.
    res.pointer("/result/result/value")
        .or_else(|| res.pointer("/result/value"))
        .cloned()
        .unwrap_or(Value::Null)
}

async fn mgr_eval_js(mgr: &BrowserCdpManager, expr: &str) -> Result<Value> {
    let (conn, sid) = mgr.active_conn_and_target().await?;
    let res = conn
        .call_raw_timeout(
            sid.as_deref(),
            "Runtime.evaluate",
            json!({
                "expression": expr,
                "awaitPromise": true,
                "returnByValue": true
            }),
            std::time::Duration::from_secs(12),
        )
        .await?;
    if let Some(err) = res.get("error") {
        return Err(anyhow!("CDP error: {err}"));
    }
    if let Some(exc) = res.pointer("/result/exceptionDetails") {
        let msg = exc
            .pointer("/exception/description")
            .or_else(|| exc.get("text"))
            .and_then(|v| v.as_str())
            .unwrap_or("JavaScript execution failed");
        return Err(anyhow!("Browser JS error: {msg}"));
    }
    Ok(cdp_eval_value(&res))
}

async fn wait_for_document_settled(mgr: &BrowserCdpManager, timeout_ms: u64) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    loop {
        if let Ok(v) = mgr_eval_js(
            mgr,
            "({ rs: document.readyState, url: location.href, title: document.title })",
        )
        .await
        {
            let rs = v.get("rs").and_then(|x| x.as_str()).unwrap_or("");
            if rs == "complete" || rs == "interactive" {
                if let Ok(mut b) = mgr.buffers.lock() {
                    if let Some(u) = v.get("url").and_then(|x| x.as_str()) {
                        b.active_url = u.to_string();
                    }
                    if let Some(t) = v.get("title").and_then(|x| x.as_str()) {
                        b.current_title = t.to_string();
                    }
                }
                if rs == "complete" {
                    break;
                }
            }
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    }
}

pub async fn cdp_list_tabs(mgr: &BrowserCdpManager) -> Result<Vec<Value>> {
    let sess = mgr
        .session
        .lock()
        .await
        .clone()
        .ok_or_else(|| anyhow!("No active browser CDP session. Open a browser session first."))?;
    let (base_ws, sess_tid) = split_cdp_ws_target(&sess.ws_url);
    let conn = mgr.ensure_conn(base_ws).await?;
    let res = conn.call(None, "Target.getTargets", json!({})).await?;
    let infos = res
        .get("targetInfos")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let active_tid = mgr
        .buffers
        .lock()
        .ok()
        .and_then(|b| b.active_target_id.clone())
        .or_else(|| sess_tid.map(String::from));

    let page_targets: Vec<&Value> = infos
        .iter()
        .filter(|t| {
            t.get("type").and_then(|v| v.as_str()) == Some("page")
                && !t
                    .get("url")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .starts_with("devtools://")
        })
        .collect();

    let fallback_active_tid = if active_tid.is_none() {
        let meta = conn.target_meta.lock().await;
        pick_best_target_from_infos(
            &page_targets.iter().map(|v| (*v).clone()).collect::<Vec<_>>(),
            Some(&meta),
            None,
        )
        .and_then(|t| t.get("targetId").and_then(|v| v.as_str()).map(String::from))
    } else {
        active_tid
    };

    let tabs: Vec<Value> = page_targets
        .into_iter()
        .filter_map(|t| {
            let tid = t.get("targetId").and_then(|v| v.as_str())?;
            let title = t.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let url = t.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let is_active = fallback_active_tid.as_deref() == Some(tid);
            Some(json!({
                "id": tid,
                "title": title,
                "url": url,
                "active": is_active,
            }))
        })
        .collect();
    Ok(tabs)
}

pub async fn cdp_new_tab(
    mgr: &BrowserCdpManager,
    url: Option<&str>,
    confirmed: bool,
) -> Result<Value> {
    let target_url = match url.map(str::trim).filter(|s| !s.is_empty()) {
        Some("about:blank") | None => "about:blank".to_string(),
        Some(u) => validate_browser_url(u, confirmed)?.to_string(),
    };
    let base_ws = {
        let sess = mgr
            .session
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow!("No active browser CDP session. Open a browser session first."))?;
        split_cdp_ws_target(&sess.ws_url).0.to_string()
    };
    let conn = mgr.ensure_conn(&base_ws).await?;
    let created = conn
        .call(None, "Target.createTarget", json!({ "url": target_url }))
        .await?;
    let tid = created
        .get("targetId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("Target.createTarget did not return targetId"))?
        .to_string();
    let _sid = conn.ensure_attached_session(&tid).await?;
    let _ = conn
        .call(None, "Target.activateTarget", json!({ "targetId": tid }))
        .await;
    conn.bump_target_activity(&tid).await;

    let new_ws_url = format!("{base_ws}#cdp_target={tid}");
    if let Ok(mut b) = mgr.buffers.lock() {
        b.active_target_id = Some(tid.clone());
        b.active_url = target_url.clone();
        b.current_title.clear();
        b.cached_refs.clear();
    }
    {
        let mut guard = mgr.session.lock().await;
        if let Some(ref mut s) = *guard {
            s.ws_url = new_ws_url;
            s.current_url = target_url.clone();
        }
    }
    if target_url != "about:blank" {
        wait_for_document_settled(mgr, 5000).await;
    }
    let meta = mgr_eval_js(mgr, "({ url: location.href, title: document.title })")
        .await
        .unwrap_or_else(|_| json!({ "url": target_url, "title": "" }));
    let live_url = meta
        .get("url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&target_url)
        .to_string();
    let live_title = meta
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Ok(mut b) = mgr.buffers.lock() {
        b.active_url = live_url.clone();
        b.current_title = live_title.clone();
    }
    {
        let mut guard = mgr.session.lock().await;
        if let Some(ref mut s) = *guard {
            s.current_url = live_url.clone();
            s.current_title = live_title.clone();
        }
    }
    Ok(json!({
        "id": tid,
        "title": live_title,
        "url": live_url,
        "active": true,
    }))
}

pub async fn cdp_switch_tab(mgr: &BrowserCdpManager, target_id: &str) -> Result<Value> {
    let tid = target_id.trim();
    if tid.is_empty() {
        return Err(anyhow!("target_id cannot be empty"));
    }
    let base_ws = {
        let sess = mgr
            .session
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow!("No active browser CDP session. Open a browser session first."))?;
        split_cdp_ws_target(&sess.ws_url).0.to_string()
    };
    let conn = mgr.ensure_conn(&base_ws).await?;
    conn.call(None, "Target.activateTarget", json!({ "targetId": tid }))
        .await?;
    let _sid = conn.ensure_attached_session(tid).await?;
    conn.bump_target_activity(tid).await;
    if let Ok(mut b) = mgr.buffers.lock() {
        b.active_target_id = Some(tid.to_string());
        b.cached_refs.clear();
    }
    {
        let mut guard = mgr.session.lock().await;
        if let Some(ref mut s) = *guard {
            s.ws_url = format!("{base_ws}#cdp_target={tid}");
        }
    }
    let meta = mgr_eval_js(mgr, "({ url: location.href, title: document.title })")
        .await
        .unwrap_or_else(|_| json!({}));
    let live_url = meta
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let live_title = meta
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Ok(mut b) = mgr.buffers.lock() {
        if !live_url.is_empty() {
            b.active_url = live_url.clone();
        }
        b.current_title = live_title.clone();
    }
    {
        let mut guard = mgr.session.lock().await;
        if let Some(ref mut s) = *guard {
            if !live_url.is_empty() {
                s.current_url = live_url.clone();
            }
            s.current_title = live_title.clone();
        }
    }
    Ok(json!({
        "id": tid,
        "title": live_title,
        "url": live_url,
        "active": true,
    }))
}

pub async fn cdp_close_tab(mgr: &BrowserCdpManager, target_id: &str) -> Result<()> {
    let tid = target_id.trim();
    if tid.is_empty() {
        return Err(anyhow!("target_id cannot be empty"));
    }
    let base_ws = {
        let sess = mgr
            .session
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow!("No active browser CDP session. Open a browser session first."))?;
        split_cdp_ws_target(&sess.ws_url).0.to_string()
    };
    let conn = mgr.ensure_conn(&base_ws).await?;
    conn.call(None, "Target.closeTarget", json!({ "targetId": tid }))
        .await?;
    conn.attached_sessions.lock().await.remove(tid);
    conn.target_meta.lock().await.remove(tid);
    let was_active = mgr
        .buffers
        .lock()
        .ok()
        .is_some_and(|b| b.active_target_id.as_deref() == Some(tid));
    if was_active {
        if let Ok(mut b) = mgr.buffers.lock() {
            b.active_target_id = None;
            b.cached_refs.clear();
        }
        if let Ok(tabs) = cdp_list_tabs(mgr).await {
            if let Some(next_id) = tabs.first().and_then(|t| t.get("id").and_then(|v| v.as_str())) {
                let _ = cdp_switch_tab(mgr, next_id).await;
            }
        }
    }
    Ok(())
}

pub async fn cdp_navigate(
    mgr: &BrowserCdpManager,
    url: &str,
    confirmed: bool,
) -> Result<Value> {
    let target_url = if url.trim() == "about:blank" {
        "about:blank".to_string()
    } else {
        validate_browser_url(url.trim(), confirmed)?.to_string()
    };
    let (conn, sid) = mgr.active_conn_and_target().await?;
    let nav = conn
        .call(sid.as_deref(), "Page.navigate", json!({ "url": target_url }))
        .await?;
    if let Some(err_txt) = nav.get("errorText").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        return Err(anyhow!("Navigation to '{target_url}' failed: {err_txt}"));
    }
    if target_url != "about:blank" {
        wait_for_document_settled(mgr, 6000).await;
    }
    let meta = mgr_eval_js(mgr, "({ url: location.href, title: document.title })")
        .await
        .unwrap_or_else(|_| json!({ "url": target_url, "title": "" }));
    let live_url = meta
        .get("url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&target_url)
        .to_string();
    let live_title = meta
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Ok(mut b) = mgr.buffers.lock() {
        b.active_url = live_url.clone();
        b.current_title = live_title.clone();
        b.cached_refs.clear();
        if let Some(ref tid) = b.active_target_id {
            let tid_c = tid.clone();
            let conn_c = conn.clone();
            tokio::spawn(async move {
                conn_c.bump_target_activity(&tid_c).await;
            });
        }
    }
    {
        let mut guard = mgr.session.lock().await;
        if let Some(ref mut s) = *guard {
            s.current_url = live_url.clone();
            s.current_title = live_title.clone();
        }
    }
    Ok(json!({ "ok": true, "url": live_url, "title": live_title }))
}

pub async fn cdp_go_back(mgr: &BrowserCdpManager) -> Result<Value> {
    let (conn, sid) = mgr.active_conn_and_target().await?;
    let hist = conn
        .call(sid.as_deref(), "Page.getNavigationHistory", json!({}))
        .await?;
    let idx = hist.get("currentIndex").and_then(|v| v.as_i64()).unwrap_or(0);
    if idx > 0 {
        if let Some(entry_id) = hist
            .get("entries")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.get((idx - 1) as usize))
            .and_then(|e| e.get("id"))
            .and_then(|v| v.as_i64())
        {
            conn.call(
                sid.as_deref(),
                "Page.navigateToHistoryEntry",
                json!({ "entryId": entry_id }),
            )
            .await?;
            wait_for_document_settled(mgr, 4000).await;
        }
    }
    let meta = mgr_eval_js(mgr, "({ url: location.href, title: document.title })")
        .await
        .unwrap_or_else(|_| json!({}));
    Ok(json!({ "ok": true, "url": meta.get("url").cloned().unwrap_or(Value::Null), "title": meta.get("title").cloned().unwrap_or(Value::Null) }))
}

pub async fn cdp_go_forward(mgr: &BrowserCdpManager) -> Result<Value> {
    let (conn, sid) = mgr.active_conn_and_target().await?;
    let hist = conn
        .call(sid.as_deref(), "Page.getNavigationHistory", json!({}))
        .await?;
    let idx = hist.get("currentIndex").and_then(|v| v.as_i64()).unwrap_or(0);
    if let Some(entries) = hist.get("entries").and_then(|v| v.as_array()) {
        if (idx + 1) < entries.len() as i64 {
            if let Some(entry_id) = entries[(idx + 1) as usize].get("id").and_then(|v| v.as_i64()) {
                conn.call(
                    sid.as_deref(),
                    "Page.navigateToHistoryEntry",
                    json!({ "entryId": entry_id }),
                )
                .await?;
                wait_for_document_settled(mgr, 4000).await;
            }
        }
    }
    let meta = mgr_eval_js(mgr, "({ url: location.href, title: document.title })")
        .await
        .unwrap_or_else(|_| json!({}));
    Ok(json!({ "ok": true, "url": meta.get("url").cloned().unwrap_or(Value::Null), "title": meta.get("title").cloned().unwrap_or(Value::Null) }))
}

pub async fn cdp_reload(mgr: &BrowserCdpManager) -> Result<Value> {
    let (conn, sid) = mgr.active_conn_and_target().await?;
    conn.call(sid.as_deref(), "Page.reload", json!({ "ignoreCache": false }))
        .await?;
    wait_for_document_settled(mgr, 5000).await;
    let meta = mgr_eval_js(mgr, "({ url: location.href, title: document.title })")
        .await
        .unwrap_or_else(|_| json!({}));
    if let Ok(mut b) = mgr.buffers.lock() {
        b.cached_refs.clear();
        if let Some(u) = meta.get("url").and_then(|v| v.as_str()) {
            b.active_url = u.to_string();
        }
        if let Some(t) = meta.get("title").and_then(|v| v.as_str()) {
            b.current_title = t.to_string();
        }
    }
    Ok(json!({ "ok": true, "url": meta.get("url").cloned().unwrap_or(Value::Null), "title": meta.get("title").cloned().unwrap_or(Value::Null) }))
}

pub async fn cdp_press_key(mgr: &BrowserCdpManager, key: &str) -> Result<()> {
    let spec = cdp_key_spec(key)?;
    let (conn, sid) = mgr.active_conn_and_target().await?;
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
    conn.call(sid.as_deref(), "Input.dispatchKeyEvent", down).await?;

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
    conn.call(sid.as_deref(), "Input.dispatchKeyEvent", up).await?;
    Ok(())
}

pub async fn cdp_eval_js(mgr: &BrowserCdpManager, script: &str) -> Result<Value> {
    mgr_eval_js(mgr, script).await
}

pub async fn cdp_screenshot(mgr: &BrowserCdpManager, full_page: bool) -> Result<Vec<u8>> {
    use base64::Engine;
    let (conn, sid) = mgr.active_conn_and_target().await?;
    let mut params = json!({ "format": "png" });
    if full_page {
        if let Ok(metrics) = conn.call(sid.as_deref(), "Page.getLayoutMetrics", json!({})).await {
            if let Some(cs) = metrics.get("cssContentSize").or_else(|| metrics.get("contentSize")) {
                let w = cs.get("width").and_then(|v| v.as_f64()).unwrap_or(1280.0).ceil();
                let h = cs.get("height").and_then(|v| v.as_f64()).unwrap_or(800.0).ceil().min(16384.0);
                params["captureBeyondViewport"] = json!(true);
                params["clip"] = json!({ "x": 0, "y": 0, "width": w, "height": h, "scale": 1 });
            }
        }
    }
    let res = conn.call(sid.as_deref(), "Page.captureScreenshot", params).await?;
    let b64 = res
        .get("data")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("Page.captureScreenshot returned no image data"))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .context("Failed to decode CDP screenshot base64")?;
    Ok(bytes)
}

pub async fn cdp_scroll(
    mgr: &BrowserCdpManager,
    delta_y: f64,
    selector: Option<&str>,
) -> Result<()> {
    if let Some(sel) = selector.map(str::trim).filter(|s| !s.is_empty()) {
        let sel_json = serde_json::to_string(sel)?;
        let expr = format!(
            "(() => {{ const el = document.querySelector({sel_json}); if (el) {{ el.scrollBy(0, {delta_y}); return true; }} return false; }})()"
        );
        let ok = mgr_eval_js(mgr, &expr).await?.as_bool().unwrap_or(false);
        if ok {
            return Ok(());
        }
    }
    let (conn, sid) = mgr.active_conn_and_target().await?;
    conn.call(
        sid.as_deref(),
        "Input.dispatchMouseEvent",
        json!({
            "type": "mouseWheel",
            "x": 300.0,
            "y": 300.0,
            "deltaX": 0.0,
            "deltaY": delta_y
        }),
    )
    .await?;
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    Ok(())
}

pub async fn cdp_wait_for(
    mgr: &BrowserCdpManager,
    selector: Option<&str>,
    text: Option<&str>,
    timeout_ms: u64,
) -> Result<bool> {
    let clamped_ms = timeout_ms.clamp(100, 30_000);
    let sel_json = serde_json::to_string(&selector.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let txt_json = serde_json::to_string(&text.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let expr = format!(
        r#"(() => {{
            const sel = {sel_json};
            const wantText = {txt_json};
            if (sel) {{
                const el = document.querySelector(sel);
                if (!el) return false;
                const r = el.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) return false;
            }}
            if (wantText) {{
                const bodyText = (document.body?.innerText || document.documentElement?.innerText || '');
                if (!bodyText.includes(wantText)) return false;
            }}
            return true;
        }})()"#
    );
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(clamped_ms);
    loop {
        if mgr_eval_js(mgr, &expr).await.ok().and_then(|v| v.as_bool()) == Some(true) {
            return Ok(true);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(anyhow!(
                "wait_for timed out after {clamped_ms}ms (selector={:?}, text={:?})",
                selector,
                text
            ));
        }
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    }
}

pub async fn cdp_read_markdown(mgr: &BrowserCdpManager) -> Result<Value> {
    let expr = r#"(() => {
        const title = document.title || '';
        const url = location.href || '';
        const main = document.querySelector('main, article, [role="main"]') || document.body;
        const lines = [];
        if (title) lines.push('# ' + title);
        lines.push('URL: ' + url, '');
        if (main) {
            const blocks = main.querySelectorAll('h1,h2,h3,h4,p,li,pre,blockquote,tr');
            const seen = new Set();
            for (const el of blocks) {
                const txt = (el.innerText || '').trim().replace(/\s+/g, ' ');
                if (!txt || seen.has(txt)) continue;
                seen.add(txt);
                const tag = el.tagName.toLowerCase();
                if (tag === 'h1') lines.push('# ' + txt);
                else if (tag === 'h2') lines.push('## ' + txt);
                else if (tag === 'h3') lines.push('### ' + txt);
                else if (tag === 'h4') lines.push('#### ' + txt);
                else if (tag === 'li') lines.push('- ' + txt);
                else if (tag === 'pre') lines.push('```\n' + (el.innerText || '').trim() + '\n```');
                else lines.push(txt);
                if (lines.length > 260) break;
            }
            if (lines.length <= 3) {
                lines.push((main.innerText || '').trim().slice(0, 12000));
            }
        }
        const links = Array.from(document.querySelectorAll('a[href]')).slice(0, 40).map(a => ({
            text: (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 100),
            href: a.href
        }));
        return { url, title, markdown: lines.join('\n').slice(0, 24000), links };
    })()"#;
    mgr_eval_js(mgr, expr).await
}

pub async fn cdp_snapshot_refs(
    mgr: &BrowserCdpManager,
    include_screenshot: bool,
) -> Result<Value> {
    use base64::Engine;
    let (conn, sid) = mgr.active_conn_and_target().await?;

    let ax_pairs: HashMap<(String, String), String> = match conn
        .call_raw_timeout(
            sid.as_deref(),
            "Accessibility.getFullAXTree",
            json!({ "depth": 12 }),
            std::time::Duration::from_millis(2500),
        )
        .await
    {
        Ok(ax_res) if ax_res.get("error").is_none() => {
            let mut m = HashMap::new();
            if let Some(nodes) = ax_res.pointer("/result/nodes").and_then(|v| v.as_array()) {
                for n in nodes {
                    let role = n
                        .pointer("/role/value")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    let name = n
                        .pointer("/name/value")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    if !role.is_empty() && !name.is_empty() && role != "StaticText" && role != "generic" {
                        m.insert((name.to_ascii_lowercase(), role.to_ascii_lowercase()), role.to_string());
                        m.insert((name.to_ascii_lowercase(), String::new()), role.to_string());
                    }
                }
            }
            m
        }
        _ => HashMap::new(),
    };

    let collect_js = r#"(() => {
        const reg = new Map();
        window.__geminiRefRegistry = reg;
        const out = [];
        const selectorFor = (el) => {
            if (el.id) return '#' + CSS.escape(el.id);
            const tid = el.getAttribute('data-testid');
            if (tid) return `[data-testid="${tid.replace(/"/g, '\\"')}"]`;
            const nm = el.getAttribute('name');
            const tag = el.tagName.toLowerCase();
            if (nm) return `${tag}[name="${nm.replace(/"/g, '\\"')}"]`;
            const al = el.getAttribute('aria-label');
            if (al) return `${tag}[aria-label="${al.replace(/"/g, '\\"')}"]`;
            const parts = [];
            let cur = el;
            while (cur && cur.nodeType === 1 && parts.length < 4) {
                let s = cur.tagName.toLowerCase();
                if (cur.parentElement) {
                    const sibs = Array.from(cur.parentElement.children).filter(c => c.tagName === cur.tagName);
                    if (sibs.length > 1) {
                        s += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
                    }
                }
                parts.unshift(s);
                if (cur.parentElement && cur.parentElement.id) {
                    parts.unshift('#' + CSS.escape(cur.parentElement.id));
                    break;
                }
                cur = cur.parentElement;
            }
            return parts.join(' > ');
        };
        const inferRole = (el) => {
            const explicit = (el.getAttribute('role') || '').trim();
            if (explicit) return explicit;
            const tag = el.tagName.toLowerCase();
            if (tag === 'a') return 'link';
            if (tag === 'button' || tag === 'summary') return 'button';
            if (tag === 'textarea') return 'textbox';
            if (tag === 'select') return 'combobox';
            if (tag === 'option') return 'option';
            if (tag === 'input') {
                const t = (el.getAttribute('type') || 'text').toLowerCase();
                if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
                if (t === 'checkbox') return 'checkbox';
                if (t === 'radio') return 'radio';
                if (t === 'range') return 'slider';
                if (t === 'search') return 'searchbox';
                return 'textbox';
            }
            if (el.isContentEditable) return 'textbox';
            return tag;
        };
        const getLabel = (el, doc) => {
            const al = el.getAttribute('aria-label');
            if (al && al.trim()) return al.trim();
            const labelledBy = el.getAttribute('aria-labelledby');
            if (labelledBy && doc) {
                const txt = labelledBy.split(/\s+/).map(id => doc.getElementById(id)?.innerText || '').join(' ').trim();
                if (txt) return txt;
            }
            if (el.id && doc) {
                try {
                    const lbl = doc.querySelector(`label[for="${CSS.escape(el.id)}"]`);
                    if (lbl && lbl.innerText) return lbl.innerText.trim();
                } catch {}
            }
            const tag = el.tagName.toLowerCase();
            if (tag === 'input' || tag === 'textarea' || tag === 'select') {
                if (el.placeholder) return el.placeholder.trim();
                const parentLabel = el.closest('label');
                if (parentLabel && parentLabel.innerText) return parentLabel.innerText.trim();
                if (tag === 'input' && (el.type === 'submit' || el.type === 'button') && el.value) return el.value.trim();
            }
            return (el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('alt') || '').trim().replace(/\s+/g, ' ');
        };
        const isInteractive = (el) => {
            if (!el || el.nodeType !== 1) return false;
            const tag = el.tagName.toLowerCase();
            if (tag === 'input' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') return false;
            if (['a', 'button', 'input', 'textarea', 'select', 'summary'].includes(tag)) {
                return tag !== 'a' || el.hasAttribute('href') || el.hasAttribute('onclick');
            }
            const role = (el.getAttribute('role') || '').toLowerCase();
            if (['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'tab', 'menuitem', 'switch', 'slider', 'option'].includes(role)) return true;
            if (el.isContentEditable) return true;
            const ti = el.getAttribute('tabindex');
            if (ti !== null && ti !== '-1') return true;
            return false;
        };
        const isVisible = (el, win) => {
            try {
                const cs = win.getComputedStyle(el);
                if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') === 0) return false;
                const r = el.getBoundingClientRect();
                return r.width >= 2 && r.height >= 2;
            } catch { return false; }
        };
        const visitedDocs = new Set();
        const walkRoot = (root, doc, win, ox, oy, frameDepth) => {
            if (!root || out.length >= 250 || frameDepth > 4) return;
            const walker = (node) => {
                if (!node || out.length >= 250) return;
                if (node.nodeType === 1) {
                    const el = node;
                    if (isInteractive(el) && isVisible(el, win) && !el.matches('input[type=password],input[type=hidden],input[autocomplete*=password],input[autocomplete=one-time-code]')) {
                        const r = el.getBoundingClientRect();
                        const idx = out.length + 1;
                        const ref_id = '@e' + idx;
                        const tag = el.tagName.toLowerCase();
                        const role = inferRole(el);
                        const name = getLabel(el, doc).slice(0, 140);
                        const val = (tag === 'input' || tag === 'textarea' || tag === 'select') ? String(el.value ?? '').slice(0, 160) : '';
                        const href = tag === 'a' && el.href ? String(el.href) : null;
                        const selector = selectorFor(el);
                        reg.set(ref_id, { el, doc, win, ox, oy, selector, tag, role, name });
                        out.push({
                            ref_id,
                            role,
                            tag,
                            name,
                            value: val,
                            href,
                            selector,
                            rect: {
                                x: Math.round(r.left + ox),
                                y: Math.round(r.top + oy),
                                width: Math.round(r.width),
                                height: Math.round(r.height)
                            }
                        });
                    }
                    if (el.shadowRoot) {
                        walkRoot(el.shadowRoot, doc, win, ox, oy, frameDepth);
                    }
                    if (el.tagName.toLowerCase() === 'iframe') {
                        try {
                            const fdoc = el.contentDocument;
                            const fwin = el.contentWindow;
                            if (fdoc && fwin && !visitedDocs.has(fdoc)) {
                                visitedDocs.add(fdoc);
                                const fr = el.getBoundingClientRect();
                                walkRoot(fdoc.body || fdoc.documentElement, fdoc, fwin, ox + fr.left, oy + fr.top, frameDepth + 1);
                            }
                        } catch {}
                    }
                    for (const child of el.children || []) {
                        walker(child);
                    }
                } else {
                    for (const child of node.children || []) {
                        walker(child);
                    }
                }
            };
            walker(root);
        };
        visitedDocs.add(document);
        walkRoot(document.body || document.documentElement, document, window, 0, 0, 0);
        return {
            url: location.href,
            title: document.title,
            refs: out
        };
    })()"#;

    let raw = mgr_eval_js(mgr, collect_js).await?;
    let page_url = raw
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let page_title = raw
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut cached_list: Vec<CachedDomRef> = Vec::new();
    let mut refs_json: Vec<Value> = Vec::new();

    if let Some(arr) = raw.get("refs").and_then(|v| v.as_array()) {
        for item in arr {
            let ref_id = item.get("ref_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let mut role = item.get("role").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let tag = item.get("tag").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let name = item.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let value = item.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let href = item.get("href").and_then(|v| v.as_str()).map(String::from);
            let selector = item.get("selector").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let rect = item.get("rect").cloned().unwrap_or_else(|| json!({}));

            if let Some(ax_role) = ax_pairs
                .get(&(name.to_ascii_lowercase(), role.to_ascii_lowercase()))
                .or_else(|| ax_pairs.get(&(name.to_ascii_lowercase(), String::new())))
            {
                if role == tag || role.is_empty() {
                    role = ax_role.clone();
                }
            }

            cached_list.push(CachedDomRef {
                ref_id: ref_id.clone(),
                role: role.clone(),
                tag: tag.clone(),
                name: name.clone(),
                value: value.clone(),
                href: href.clone(),
                selector,
                rect: rect.clone(),
                frame_index: None,
                backend_node_id: None,
            });
            refs_json.push(json!({
                "ref_id": ref_id,
                "role": role,
                "tag": tag,
                "name": name,
                "value": value,
                "href": href,
                "rect": rect,
            }));
        }
    }

    if let Ok(mut b) = mgr.buffers.lock() {
        b.cached_refs = cached_list;
        if !page_url.is_empty() {
            b.active_url = page_url.clone();
        }
        if !page_title.is_empty() {
            b.current_title = page_title.clone();
        }
    }

    let screenshot_base64 = if include_screenshot {
        cdp_screenshot(mgr, false)
            .await
            .ok()
            .map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes))
    } else {
        None
    };

    let mut resp = json!({
        "ok": true,
        "url": page_url,
        "title": page_title,
        "refs": refs_json,
    });
    if let Some(b64) = screenshot_base64 {
        resp["screenshot_base64"] = json!(b64);
    }
    Ok(resp)
}

fn normalize_ref_id(raw: &str) -> String {
    let t = raw.trim();
    if t.starts_with('@') {
        t.to_string()
    } else if !t.is_empty() {
        format!("@{t}")
    } else {
        String::new()
    }
}

async fn resolve_cached_or_refresh_ref(
    mgr: &BrowserCdpManager,
    ref_id: &str,
) -> Result<CachedDomRef> {
    let norm = normalize_ref_id(ref_id);
    if norm.is_empty() {
        return Err(anyhow!("ref_id cannot be empty"));
    }
    let (found_opt, count) = mgr
        .buffers
        .lock()
        .map(|b| {
            (
                b.cached_refs.iter().find(|r| r.ref_id == norm).cloned(),
                b.cached_refs.len(),
            )
        })
        .unwrap_or((None, 0));
    found_opt.ok_or_else(|| {
        anyhow!(
            "Element ref '{norm}' is stale or not present in current snapshot ({count} cached refs). Call browser_snapshot_refs to capture fresh @eN element refs before acting."
        )
    })
}

async fn prepare_ref_center_and_focus(
    mgr: &BrowserCdpManager,
    cached: &CachedDomRef,
    focus_node: bool,
) -> Result<(f64, f64, Option<String>)> {
    let ref_json = serde_json::to_string(&cached.ref_id)?;
    let sel_json = serde_json::to_string(&cached.selector)?;
    let expr = format!(
        r#"(() => {{
            const reg = window.__geminiRefRegistry;
            let entry = reg ? reg.get({ref_json}) : null;
            let el = entry?.el;
            if (!el || !el.isConnected) {{
                el = document.querySelector({sel_json});
                entry = el ? {{ el, doc: document, win: window, ox: 0, oy: 0 }} : null;
            }}
            if (!el || el.matches(':disabled,[aria-disabled=true],input[type=password],input[type=file],input[type=hidden]')) return null;
            try {{ el.scrollIntoView({{ block: 'center', inline: 'center', behavior: 'instant' }}); }} catch {{}}
            if ({focus_node}) {{
                try {{ el.focus(); }} catch {{}}
            }}
            const r = el.getBoundingClientRect();
            const hit = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!hit || !el.contains(hit) || r.width < 2 || r.height < 2) return null;
            const ox = entry?.ox || 0;
            const oy = entry?.oy || 0;
            const cx = r.left + ox + r.width / 2;
            const cy = r.top + oy + r.height / 2;
            return {{ cx, cy, tag: el.tagName.toLowerCase(), type: (el.type || '').toLowerCase() }};
        }})()"#
    );
    let info = mgr_eval_js(mgr, &expr).await?;
    let (cx, cy) = match (
        info.get("cx").and_then(|v| v.as_f64()),
        info.get("cy").and_then(|v| v.as_f64()),
    ) {
        (Some(x), Some(y)) => (x, y),
        _ => return Err(anyhow!("Element changed, hidden or unavailable. Refresh browser snapshot.")),
    };

    let mut focused_obj_id: Option<String> = None;
    if focus_node {
        if let Ok((conn, sid)) = mgr.active_conn_and_target().await {
            let obj_expr = format!(
                "(() => {{ const e = window.__geminiRefRegistry?.get({ref_json})?.el || document.querySelector({sel_json}); return e || null; }})()"
            );
            if let Ok(eval_obj) = conn
                .call_raw_timeout(
                    sid.as_deref(),
                    "Runtime.evaluate",
                    json!({ "expression": obj_expr, "returnByValue": false }),
                    std::time::Duration::from_secs(3),
                )
                .await
            {
                if let Some(oid) = eval_obj.pointer("/result/result/objectId").and_then(|v| v.as_str()) {
                    let _ = conn
                        .call_raw_timeout(
                            sid.as_deref(),
                            "DOM.focus",
                            json!({ "objectId": oid }),
                            std::time::Duration::from_secs(2),
                        )
                        .await;
                    focused_obj_id = Some(oid.to_string());
                }
            }
        }
    }

    Ok((cx, cy, focused_obj_id))
}

pub async fn cdp_hover_ref(mgr: &BrowserCdpManager, ref_id: &str) -> Result<Value> {
    let cached = resolve_cached_or_refresh_ref(mgr, ref_id).await?;
    let (cx, cy, _) = prepare_ref_center_and_focus(mgr, &cached, false).await?;
    let (conn, sid) = mgr.active_conn_and_target().await?;
    conn.call(
        sid.as_deref(),
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": cx, "y": cy }),
    )
    .await?;
    Ok(json!({ "ok": true, "ref_id": cached.ref_id, "x": cx, "y": cy }))
}

pub async fn cdp_click_ref_with_settle(
    mgr: &BrowserCdpManager,
    ref_id: &str,
    settle_ms: u64,
) -> Result<Value> {
    let cached = resolve_cached_or_refresh_ref(mgr, ref_id).await?;
    let (cx, cy, _) = prepare_ref_center_and_focus(mgr, &cached, false).await?;
    let (conn, sid) = mgr.active_conn_and_target().await?;
    conn.call(
        sid.as_deref(),
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseMoved", "x": cx, "y": cy }),
    )
    .await?;
    conn.call(
        sid.as_deref(),
        "Input.dispatchMouseEvent",
        json!({ "type": "mousePressed", "x": cx, "y": cy, "button": "left", "clickCount": 1 }),
    )
    .await?;
    conn.call(
        sid.as_deref(),
        "Input.dispatchMouseEvent",
        json!({ "type": "mouseReleased", "x": cx, "y": cy, "button": "left", "clickCount": 1 }),
    )
    .await?;
    if settle_ms > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(settle_ms)).await;
    }
    let meta = mgr_eval_js(mgr, "({ url: location.href, title: document.title })")
        .await
        .unwrap_or_else(|_| json!({}));
    Ok(json!({
        "ok": true,
        "ref_id": cached.ref_id,
        "x": cx,
        "y": cy,
        "url": meta.get("url").cloned().unwrap_or(Value::Null),
        "title": meta.get("title").cloned().unwrap_or(Value::Null),
    }))
}

pub async fn cdp_click_ref(mgr: &BrowserCdpManager, ref_id: &str) -> Result<Value> {
    cdp_click_ref_with_settle(mgr, ref_id, 180).await
}

pub async fn cdp_type_ref(
    mgr: &BrowserCdpManager,
    ref_id: &str,
    text: &str,
    clear: bool,
) -> Result<Value> {
    let cached = resolve_cached_or_refresh_ref(mgr, ref_id).await?;
    let (cx, cy, _) = prepare_ref_center_and_focus(mgr, &cached, true).await?;
    let (conn, sid) = mgr.active_conn_and_target().await?;

    let _ = conn
        .call(
            sid.as_deref(),
            "Input.dispatchMouseEvent",
            json!({ "type": "mouseMoved", "x": cx, "y": cy }),
        )
        .await;
    let _ = conn
        .call(
            sid.as_deref(),
            "Input.dispatchMouseEvent",
            json!({ "type": "mousePressed", "x": cx, "y": cy, "button": "left", "clickCount": 1 }),
        )
        .await;
    let _ = conn
        .call(
            sid.as_deref(),
            "Input.dispatchMouseEvent",
            json!({ "type": "mouseReleased", "x": cx, "y": cy, "button": "left", "clickCount": 1 }),
        )
        .await;

    let ref_json = serde_json::to_string(&cached.ref_id)?;
    let sel_json = serde_json::to_string(&cached.selector)?;
    let prep_js = if clear {
        format!(
            r#"(() => {{ const el = window.__geminiRefRegistry?.get({ref_json})?.el || document.querySelector({sel_json}); if (!el) return false; try {{ el.focus(); }} catch {{}} if ('value' in el && !el.isContentEditable) {{ const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set; if (setter) setter.call(el, ''); else el.value = ''; el.dispatchEvent(new Event('input', {{ bubbles: true }})); el.dispatchEvent(new Event('change', {{ bubbles: true }})); }} else if (el.isContentEditable) {{ el.textContent = ''; }} return true; }})()"#
        )
    } else {
        format!(
            "(() => {{ const el = window.__geminiRefRegistry?.get({ref_json})?.el || document.querySelector({sel_json}); if (!el) return false; try {{ el.focus(); }} catch {{}} return true; }})()"
        )
    };
    let _ = mgr_eval_js(mgr, &prep_js).await;

    conn.call(sid.as_deref(), "Input.insertText", json!({ "text": text }))
        .await?;

    let text_json = serde_json::to_string(text)?;
    let verify_js = format!(
        r#"(() => {{
            const el = window.__geminiRefRegistry?.get({ref_json})?.el || document.querySelector({sel_json});
            if (!el) return {{ value: null }};
            if ('value' in el && !el.isContentEditable) {{
                const curVal = String(el.value || '');
                const matches = {clear} ? (curVal === {text_json}) : curVal.includes({text_json});
                if (!matches) {{
                    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                    const nextVal = {clear} ? {text_json} : (curVal + {text_json});
                    if (setter) setter.call(el, nextVal); else el.value = nextVal;
                    el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                    el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                }}
                if (document.activeElement !== el) {{
                    try {{ el.focus(); }} catch {{}}
                }}
                return {{ value: el.value }};
            }}
            if (document.activeElement !== el) {{
                try {{ el.focus(); }} catch {{}}
            }}
            return {{ value: el.innerText || el.textContent || '' }};
        }})()"#
    );
    let after = mgr_eval_js(mgr, &verify_js).await.unwrap_or_else(|_| json!({}));
    Ok(json!({
        "ok": true,
        "ref_id": cached.ref_id,
        "value": after.get("value").cloned().unwrap_or(json!(text)),
    }))
}

pub async fn cdp_select_ref(
    mgr: &BrowserCdpManager,
    ref_id: &str,
    value: &str,
) -> Result<Value> {
    let cached = resolve_cached_or_refresh_ref(mgr, ref_id).await?;
    let ref_json = serde_json::to_string(&cached.ref_id)?;
    let sel_json = serde_json::to_string(&cached.selector)?;
    let val_json = serde_json::to_string(value)?;
    let js = format!(
        r#"(() => {{
            const el = window.__geminiRefRegistry?.get({ref_json})?.el || document.querySelector({sel_json});
            if (!el || el.tagName.toLowerCase() !== 'select') return {{ ok: false, error: 'Target element is not a <select>' }};
            const want = {val_json};
            let idx = Array.from(el.options).findIndex(o => o.value === want || (o.textContent || '').trim() === want);
            if (idx < 0) {{
                const lw = want.toLowerCase();
                idx = Array.from(el.options).findIndex(o => (o.textContent || '').trim().toLowerCase().includes(lw));
            }}
            if (idx < 0) return {{ ok: false, error: 'Option not found: ' + want }};
            el.selectedIndex = idx;
            el.dispatchEvent(new Event('input', {{ bubbles: true }}));
            el.dispatchEvent(new Event('change', {{ bubbles: true }}));
            return {{ ok: true, value: el.value, text: el.options[idx]?.textContent || '' }};
        }})()"#
    );
    let res = mgr_eval_js(mgr, &js).await?;
    if res.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        let msg = res.get("error").and_then(|v| v.as_str()).unwrap_or("select_ref failed");
        return Err(anyhow!("{msg}"));
    }
    Ok(res)
}

async fn resolve_selector_to_coords(
    mgr: &BrowserCdpManager,
    selector: Option<&str>,
    role: Option<&str>,
    label: Option<&str>,
) -> Result<Option<(f64, f64, String)>> {
    let sel_json = serde_json::to_string(&selector.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let role_json = serde_json::to_string(&role.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let label_json = serde_json::to_string(&label.unwrap_or("")).unwrap_or_else(|_| "\"\"".into());
    let expr = format!(
        r#"(() => {{
            const sel = {sel_json};
            const role = {role_json}.toLowerCase();
            const lbl = {label_json}.toLowerCase();
            let el = sel ? document.querySelector(sel) : null;
            if (!el && (lbl || role)) {{
                const cands = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role]'));
                el = cands.find(e => {{
                    const r = (e.getAttribute('role') || e.tagName).toLowerCase();
                    const t = (e.innerText || e.getAttribute('aria-label') || e.placeholder || e.value || '').trim().toLowerCase();
                    if (role && !r.includes(role)) return false;
                    if (lbl && !t.includes(lbl)) return false;
                    return true;
                }}) || null;
            }}
            if (!el) return null;
            try {{ el.scrollIntoView({{ block: 'center', inline: 'center', behavior: 'instant' }}); }} catch {{}}
            const r = el.getBoundingClientRect();
            return {{ cx: r.left + r.width / 2, cy: r.top + r.height / 2, tag: el.tagName.toLowerCase() }};
        }})()"#
    );
    let v = mgr_eval_js(mgr, &expr).await?;
    if let (Some(cx), Some(cy)) = (
        v.get("cx").and_then(|x| x.as_f64()),
        v.get("cy").and_then(|x| x.as_f64()),
    ) {
        let tag = v.get("tag").and_then(|x| x.as_str()).unwrap_or("").to_string();
        return Ok(Some((cx, cy, tag)));
    }
    Ok(None)
}

pub async fn cdp_execute_batch(
    db: &Database,
    mgr: &BrowserCdpManager,
    req: crate::browser::BrowserRunRequest,
) -> Result<crate::browser::BrowserRunReport> {
    for step in &req.steps {
        if let Some(ref u) = step.url {
            if !crate::browser::is_origin_allowed_with_confirm(u, &req.allowed_origins, req.confirmed) {
                return Err(anyhow!(
                    "Browser URL ('{u}') is blocked by safety/SSRF guard or requires explicit confirmation."
                ));
            }
        }
    }
    std::fs::create_dir_all(&req.artifact_dir)?;

    let initial_url = req
        .steps
        .first()
        .and_then(|s| {
            if matches!(s.action.as_str(), "open" | "navigate" | "goto") {
                s.url.as_deref()
            } else {
                None
            }
        });
    let has_open_session = mgr.session.lock().await.is_some();
    if !has_open_session {
        open_browser_session(
            db,
            mgr,
            req.profile_id.as_deref(),
            initial_url,
            false,
            req.confirmed,
        )
        .await?;
    }

    if let Some(ref vp) = req.viewport {
        let w = vp.get("width").and_then(|v| v.as_i64()).unwrap_or(1280);
        let h = vp.get("height").and_then(|v| v.as_i64()).unwrap_or(800);
        let dpr = vp.get("deviceScaleFactor").and_then(|v| v.as_f64()).unwrap_or(1.0);
        let mobile = vp.get("mobile").and_then(|v| v.as_bool()).unwrap_or(false);
        if let Ok((conn, sid)) = mgr.active_conn_and_target().await {
            let _ = conn
                .call(
                    sid.as_deref(),
                    "Emulation.setDeviceMetricsOverride",
                    json!({ "width": w, "height": h, "deviceScaleFactor": dpr, "mobile": mobile }),
                )
                .await;
        }
    }

    let mut step_logs = Vec::new();
    let mut screenshot_paths = Vec::new();
    let mut last_refs: Vec<Value> = Vec::new();
    let mut extracted_text: Option<String> = None;
    let mut extracted_links: Vec<Value> = Vec::new();
    let mut accessibility_snapshot: Option<Value> = None;
    let mut failed_step: Option<usize> = None;
    let mut failure_locator: Option<String> = None;
    let mut failure_reason: Option<String> = None;

    for (idx, step) in req.steps.iter().enumerate() {
        let act = step.action.trim();
        let step_res: Result<()> = match act {
            "open" | "navigate" | "goto" => {
                if let Some(ref u) = step.url {
                    cdp_navigate(mgr, u, req.confirmed).await?;
                    step_logs.push(format!("{act}: {u}"));
                }
                Ok(())
            }
            "search" => {
                let q = step.value.as_deref().unwrap_or("");
                let search_url = if let Some(ref u) = step.url {
                    u.clone()
                } else {
                    let encoded: String = url::form_urlencoded::byte_serialize(q.as_bytes()).collect();
                    format!("https://duckduckgo.com/?q={encoded}")
                };
                if !crate::browser::is_origin_allowed_with_confirm(
                    &search_url,
                    &req.allowed_origins,
                    req.confirmed,
                ) {
                    return Err(anyhow!(
                        "Search URL ('{search_url}') requires explicit confirmation or origin allowance."
                    ));
                }
                cdp_navigate(mgr, &search_url, req.confirmed).await?;
                step_logs.push(format!("search: {q}"));
                Ok(())
            }
            "snapshot_refs" => {
                let snap = cdp_snapshot_refs(mgr, false).await?;
                if let Some(arr) = snap.get("refs").and_then(|v| v.as_array()) {
                    last_refs = arr.clone();
                }
                step_logs.push(format!("snapshot_refs: {} refs", last_refs.len()));
                Ok(())
            }
            "click_ref" => {
                let rid = step
                    .ref_id
                    .as_deref()
                    .or(step.selector.as_deref())
                    .ok_or_else(|| anyhow!("click_ref requires ref_id"))?;
                cdp_click_ref(mgr, rid).await?;
                step_logs.push(format!("click_ref: {rid}"));
                Ok(())
            }
            "hover_ref" => {
                let rid = step
                    .ref_id
                    .as_deref()
                    .or(step.selector.as_deref())
                    .ok_or_else(|| anyhow!("hover_ref requires ref_id"))?;
                cdp_hover_ref(mgr, rid).await?;
                step_logs.push(format!("hover_ref: {rid}"));
                Ok(())
            }
            "type_ref" => {
                let rid = step
                    .ref_id
                    .as_deref()
                    .or(step.selector.as_deref())
                    .ok_or_else(|| anyhow!("type_ref requires ref_id"))?;
                let val = step.value.as_deref().unwrap_or("");
                cdp_type_ref(mgr, rid, val, true).await?;
                step_logs.push(format!("type_ref: {rid}"));
                Ok(())
            }
            "select_ref" => {
                let rid = step
                    .ref_id
                    .as_deref()
                    .or(step.selector.as_deref())
                    .ok_or_else(|| anyhow!("select_ref requires ref_id"))?;
                let val = step.value.as_deref().unwrap_or("");
                cdp_select_ref(mgr, rid, val).await?;
                step_logs.push(format!("select_ref: {rid}={val}"));
                Ok(())
            }
            "click" | "tap" => {
                if let Some((x, y)) = step.coords {
                    let (conn, sid) = mgr.active_conn_and_target().await?;
                    conn.call(
                        sid.as_deref(),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": x, "y": y }),
                    )
                    .await?;
                    conn.call(
                        sid.as_deref(),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1 }),
                    )
                    .await?;
                    conn.call(
                        sid.as_deref(),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1 }),
                    )
                    .await?;
                    step_logs.push(format!("{act}: ({x:.0},{y:.0})"));
                    Ok(())
                } else if let Some(ref rid) = step.ref_id {
                    cdp_click_ref(mgr, rid).await?;
                    step_logs.push(format!("{act}: {rid}"));
                    Ok(())
                } else if let Some((cx, cy, _)) = resolve_selector_to_coords(
                    mgr,
                    step.selector.as_deref(),
                    step.role.as_deref(),
                    step.label.as_deref(),
                )
                .await?
                {
                    let (conn, sid) = mgr.active_conn_and_target().await?;
                    conn.call(
                        sid.as_deref(),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseMoved", "x": cx, "y": cy }),
                    )
                    .await?;
                    conn.call(
                        sid.as_deref(),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mousePressed", "x": cx, "y": cy, "button": "left", "clickCount": 1 }),
                    )
                    .await?;
                    conn.call(
                        sid.as_deref(),
                        "Input.dispatchMouseEvent",
                        json!({ "type": "mouseReleased", "x": cx, "y": cy, "button": "left", "clickCount": 1 }),
                    )
                    .await?;
                    step_logs.push(format!("{act}: matched element"));
                    Ok(())
                } else {
                    Err(anyhow!(
                        "Could not locate clickable element (selector={:?}, role={:?}, label={:?})",
                        step.selector,
                        step.role,
                        step.label
                    ))
                }
            }
            "type" => {
                if let Some(ref rid) = step.ref_id {
                    cdp_type_ref(mgr, rid, step.value.as_deref().unwrap_or(""), true).await?;
                    step_logs.push(format!("type: {rid}"));
                    Ok(())
                } else {
                    let sel = step.selector.as_deref().unwrap_or("input,textarea");
                    let val = step.value.as_deref().unwrap_or("");
                    let (cx, cy, _) = resolve_selector_to_coords(
                        mgr,
                        Some(sel),
                        step.role.as_deref(),
                        step.label.as_deref(),
                    )
                    .await?
                    .ok_or_else(|| anyhow!("Could not locate input '{sel}'"))?;
                    let (conn, sid) = mgr.active_conn_and_target().await?;
                    let _ = conn
                        .call(
                            sid.as_deref(),
                            "Input.dispatchMouseEvent",
                            json!({ "type": "mousePressed", "x": cx, "y": cy, "button": "left", "clickCount": 1 }),
                        )
                        .await;
                    let _ = conn
                        .call(
                            sid.as_deref(),
                            "Input.dispatchMouseEvent",
                            json!({ "type": "mouseReleased", "x": cx, "y": cy, "button": "left", "clickCount": 1 }),
                        )
                        .await;
                    let sel_json = serde_json::to_string(sel)?;
                    let _ = mgr_eval_js(
                        mgr,
                        &format!(r#"(() => {{ const el = document.querySelector({sel_json}); if (el) {{ el.focus(); if ('value' in el && !el.isContentEditable) {{ const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set; if (setter) setter.call(el, ''); else el.value = ''; el.dispatchEvent(new Event('input', {{ bubbles: true }})); }} }} }})()"#),
                    )
                    .await;
                    conn.call(sid.as_deref(), "Input.insertText", json!({ "text": val }))
                        .await?;
                    step_logs.push(format!("type: {sel}"));
                    Ok(())
                }
            }
            "select" => {
                if let Some(ref rid) = step.ref_id {
                    cdp_select_ref(mgr, rid, step.value.as_deref().unwrap_or("")).await?;
                    step_logs.push(format!("select: {rid}"));
                    Ok(())
                } else {
                    let sel = step.selector.as_deref().ok_or_else(|| anyhow!("select requires selector or ref_id"))?;
                    let val = step.value.as_deref().unwrap_or("");
                    let sel_json = serde_json::to_string(sel)?;
                    let val_json = serde_json::to_string(val)?;
                    let r = mgr_eval_js(
                        mgr,
                        &format!("(() => {{ const el = document.querySelector({sel_json}); if (!el) return false; const opts = Array.from(el.options || []); const idx = opts.findIndex(o => o.value === {val_json} || (o.textContent||'').trim() === {val_json}); if (idx < 0) return false; el.selectedIndex = idx; el.dispatchEvent(new Event('change', {{ bubbles: true }})); return true; }})()"),
                    )
                    .await?;
                    if r.as_bool() == Some(true) {
                        step_logs.push(format!("select: {sel}={val}"));
                        Ok(())
                    } else {
                        Err(anyhow!("select failed on '{sel}' for '{val}'"))
                    }
                }
            }
            "press_key" => {
                let k = step
                    .value
                    .as_deref()
                    .or(step.selector.as_deref())
                    .unwrap_or("Enter");
                cdp_press_key(mgr, k).await?;
                step_logs.push(format!("press_key: {k}"));
                Ok(())
            }
            "scroll" => {
                let dy = step.delta_y.unwrap_or_else(|| {
                    step.value
                        .as_deref()
                        .and_then(|v| {
                            if v.eq_ignore_ascii_case("up") {
                                Some(-600.0)
                            } else if v.eq_ignore_ascii_case("down") {
                                Some(600.0)
                            } else {
                                v.parse::<f64>().ok()
                            }
                        })
                        .unwrap_or(600.0)
                });
                cdp_scroll(mgr, dy, step.selector.as_deref()).await?;
                step_logs.push(format!("scroll: delta_y={dy}"));
                Ok(())
            }
            "wait_for" => {
                let ms = step.timeout_ms.or(step.settle_ms).unwrap_or(5000);
                cdp_wait_for(mgr, step.selector.as_deref(), step.value.as_deref(), ms).await?;
                step_logs.push("wait_for: matched".into());
                Ok(())
            }
            "eval_js" => {
                let script = step
                    .value
                    .as_deref()
                    .or(step.selector.as_deref())
                    .ok_or_else(|| anyhow!("eval_js requires expression in value"))?;
                let v = cdp_eval_js(mgr, script).await?;
                extracted_text = Some(serde_json::to_string_pretty(&v).unwrap_or_default());
                step_logs.push("eval_js: ok".into());
                Ok(())
            }
            "extract_text" | "read_markdown" => {
                let md = cdp_read_markdown(mgr).await?;
                extracted_text = md
                    .get("markdown")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                if let Some(arr) = md.get("links").and_then(|v| v.as_array()) {
                    extracted_links = arr.clone();
                }
                step_logs.push(format!("{act}: ok"));
                Ok(())
            }
            "extract_links" => {
                let md = cdp_read_markdown(mgr).await?;
                if let Some(arr) = md.get("links").and_then(|v| v.as_array()) {
                    extracted_links = arr.clone();
                }
                step_logs.push(format!("extract_links: {} links", extracted_links.len()));
                Ok(())
            }
            "accessibility_tree" => {
                let (conn, sid) = mgr.active_conn_and_target().await?;
                let ax = conn
                    .call(sid.as_deref(), "Accessibility.getFullAXTree", json!({ "depth": 10 }))
                    .await
                    .unwrap_or_else(|_| json!({}));
                accessibility_snapshot = Some(ax);
                step_logs.push("accessibility_tree: ok".into());
                Ok(())
            }
            "list_tabs" => {
                let tabs = cdp_list_tabs(mgr).await?;
                extracted_text = Some(serde_json::to_string_pretty(&tabs)?);
                step_logs.push(format!("list_tabs: {}", tabs.len()));
                Ok(())
            }
            "new_tab" => {
                let tab = cdp_new_tab(mgr, step.url.as_deref(), req.confirmed).await?;
                extracted_text = Some(serde_json::to_string_pretty(&tab)?);
                step_logs.push("new_tab: ok".into());
                Ok(())
            }
            "switch_tab" => {
                let tid = step
                    .target_id
                    .as_deref()
                    .or(step.value.as_deref())
                    .ok_or_else(|| anyhow!("switch_tab requires target_id"))?;
                cdp_switch_tab(mgr, tid).await?;
                step_logs.push(format!("switch_tab: {tid}"));
                Ok(())
            }
            "close_tab" => {
                let tid = step
                    .target_id
                    .as_deref()
                    .or(step.value.as_deref())
                    .ok_or_else(|| anyhow!("close_tab requires target_id"))?;
                cdp_close_tab(mgr, tid).await?;
                step_logs.push(format!("close_tab: {tid}"));
                Ok(())
            }
            "go_back" => {
                cdp_go_back(mgr).await?;
                step_logs.push("go_back: ok".into());
                Ok(())
            }
            "go_forward" => {
                cdp_go_forward(mgr).await?;
                step_logs.push("go_forward: ok".into());
                Ok(())
            }
            "reload" | "reload_and_verify" => {
                cdp_reload(mgr).await?;
                if let Some(expect) = step.value.as_deref().filter(|s| !s.trim().is_empty()) {
                    cdp_wait_for(mgr, None, Some(expect), 3500).await?;
                }
                if step.role.as_deref() == Some("screenshot") {
                    let png = cdp_screenshot(mgr, step.full_page.unwrap_or(false)).await?;
                    let p = Path::new(&req.artifact_dir)
                        .join(format!("{}_shot_{idx}.png", req.context_id));
                    std::fs::write(&p, png)?;
                    screenshot_paths.push(p.to_string_lossy().to_string());
                }
                let snap = cdp_snapshot_refs(mgr, false).await?;
                if let Some(arr) = snap.get("refs").and_then(|v| v.as_array()) {
                    last_refs = arr.clone();
                }
                step_logs.push(format!("{act}: ok"));
                Ok(())
            }
            "assert_text" => {
                let want = step.value.as_deref().unwrap_or("");
                cdp_wait_for(mgr, step.selector.as_deref(), Some(want), 2500).await?;
                step_logs.push(format!("assert_text: matched '{want}'"));
                Ok(())
            }
            "assert_url" => {
                let want = step.url.as_deref().or(step.value.as_deref()).unwrap_or("");
                let cur = mgr_eval_js(mgr, "location.href")
                    .await
                    .ok()
                    .and_then(|v| v.as_str().map(String::from))
                    .unwrap_or_default();
                if !cur.contains(want) {
                    Err(anyhow!("Expected URL containing '{want}', got '{cur}'"))
                } else {
                    step_logs.push(format!("assert_url: matched '{want}'"));
                    Ok(())
                }
            }
            "screenshot" => {
                let png = cdp_screenshot(mgr, step.full_page.unwrap_or(false)).await?;
                let p = Path::new(&req.artifact_dir)
                    .join(format!("{}_shot_{idx}.png", req.context_id));
                std::fs::write(&p, png)?;
                screenshot_paths.push(p.to_string_lossy().to_string());
                step_logs.push(format!("screenshot: {}", p.display()));
                Ok(())
            }
            "trace" => {
                step_logs.push("trace: handled by persistent CDP buffers".into());
                Ok(())
            }
            other => Err(anyhow!("Unsupported browser action '{other}'")),
        };

        if let Err(e) = step_res {
            failed_step = Some(idx);
            failure_locator = step
                .ref_id
                .clone()
                .or_else(|| step.selector.clone())
                .or_else(|| step.url.clone());
            failure_reason = Some(e.to_string());
            step_logs.push(format!("step {idx} failed: {e}"));
            break;
        }
        if let Some(ms) = step.settle_ms {
            if ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(ms.min(5000))).await;
            }
        }
    }

    if req.viewport.is_some() {
        if let Ok((conn, sid)) = mgr.active_conn_and_target().await {
            let _ = conn
                .call(
                    sid.as_deref(),
                    "Emulation.clearDeviceMetricsOverride",
                    json!({}),
                )
                .await;
        }
    }

    let final_url = mgr_eval_js(mgr, "location.href")
        .await
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_else(|| {
            mgr.buffers
                .lock()
                .ok()
                .map(|b| b.active_url.clone())
                .unwrap_or_default()
        });
    let (console_errors, network_failures) = if let Ok(b) = mgr.buffers.lock() {
        (
            b.console_errors
                .iter()
                .filter_map(|e| serde_json::to_value(e).ok())
                .collect::<Vec<Value>>(),
            b.network_failures
                .iter()
                .filter_map(|e| serde_json::to_value(e).ok())
                .collect::<Vec<Value>>(),
        )
    } else {
        (Vec::new(), Vec::new())
    };

    Ok(crate::browser::BrowserRunReport {
        ok: failed_step.is_none(),
        context_id: req.context_id,
        final_url,
        failed_step,
        failure_locator,
        failure_reason,
        screenshot_path: screenshot_paths.last().cloned(),
        screenshot_paths,
        trace_path: None,
        accessibility_snapshot,
        extracted_text,
        extracted_links,
        refs: last_refs,
        console_errors,
        network_failures,
        cookies_redacted: true,
        step_logs,
    })
}

pub fn find_or_create_safe_clone_for_detected(
    db: &Database,
    profile: &BrowserProfileRecord,
) -> Result<BrowserProfileRecord> {
    let all_profiles = list_browser_profiles(db)?;
    let expected_name = format!("{} (Studio Copy)", profile.name);
    let existing_clone = all_profiles.into_iter().find(|p| {
        !p.is_detected
            && p.kind == "user_chrome_clone"
            && p.browser_family == profile.browser_family
            && Path::new(&p.user_data_dir).is_dir()
            && (p.name == expected_name
                || profile.account_email.as_deref().is_some_and(|e1| {
                    p.account_email
                        .as_deref()
                        .is_some_and(|e2| e1.trim().eq_ignore_ascii_case(e2.trim()))
                })
                || (profile.account_email.is_none()
                    && p.account_email.is_none()
                    && profile.profile_directory.as_deref().is_some_and(|pd1| {
                        p.profile_directory
                            .as_deref()
                            .is_some_and(|pd2| pd1.eq_ignore_ascii_case(pd2))
                    })))
    });
    if let Some(c) = existing_clone {
        Ok(c)
    } else {
        clone_browser_profile_to_safe_copy(db, &profile.id)
    }
}

pub fn resolve_or_create_safe_clone_for_detected(
    db: &Database,
    mgr: &BrowserCdpManager,
    profile: &BrowserProfileRecord,
) -> Result<BrowserProfileRecord> {
    let safe_prof = find_or_create_safe_clone_for_detected(db, profile)?;
    mgr.allow_profile_for_session(&safe_prof.id);
    Ok(safe_prof)
}

pub async fn open_browser_session(
    db: &Database,
    mgr: &BrowserCdpManager,
    profile_id: Option<&str>,
    url: Option<&str>,
    side_by_side: bool,
    confirmed: bool,
) -> Result<Value> {
    let explicit_pid = profile_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let need_preferred = explicit_pid.is_none();
    let db_c = db.clone();
    let (profiles, preferred_pid) = tokio::task::spawn_blocking(move || {
        let profiles = list_browser_profiles(&db_c)?;
        let pref = if need_preferred {
            resolve_preferred_default_profile(&db_c).map(|p| p.id)
        } else {
            None
        };
        Ok::<_, anyhow::Error>((profiles, pref))
    })
    .await
    .map_err(|e| anyhow!("Profile lookup join error: {e}"))??;
    let pid_key = explicit_pid
        .or(preferred_pid.as_deref())
        .ok_or_else(|| anyhow!("No Chrome profile selected or detected. Discover Chrome profiles or connect an open Chrome window first."))?;

    let target_url = if let Some(u) = url.map(str::trim).filter(|s| !s.is_empty()) {
        if u == "about:blank" {
            "about:blank".to_string()
        } else {
            validate_browser_url(u, confirmed)?.to_string()
        }
    } else {
        "about:blank".to_string()
    };

    let mut profile = profiles
        .into_iter()
        .find(|p| p.id == pid_key || p.name.eq_ignore_ascii_case(pid_key))
        .ok_or_else(|| anyhow!("Browser profile '{pid_key}' not found"))?;
    let mut profile_dir = PathBuf::from(&profile.user_data_dir);
    if profile.is_detected {
        if !profile_dir.is_dir() {
            return Err(anyhow!(
                "Detected browser profile directory no longer exists: {}",
                profile_dir.display()
            ));
        }
    } else {
        std::fs::create_dir_all(&profile_dir)?;
    }

    // If current session uses a different profile, close it cleanly without deleting its profile folder.
    let same_profile_open = {
        let guard = mgr.session.lock().await;
        guard
            .as_ref()
            .is_some_and(|s| s.profile_id == profile.id || s.source_profile_id.as_deref() == Some(profile.id.as_str()))
    };
    if !same_profile_open {
        let _ = mgr.close_session().await;
    }

    let mut mode = "managed".to_string();
    let mut active_sess = mgr.session.lock().await.clone();
    if let Some(ref mut sess) = active_sess {
        let reuse_ws_path = read_devtools_active_port(&sess.profile_dir).map(|(_, p)| p);
        if let Ok((ws_url, _cur_u, _cur_t)) =
            fetch_cdp_target_ws_with_fallback(sess.port, reuse_ws_path.as_deref()).await
        {
            attach_listener_and_wait(mgr, &ws_url).await;
            if target_url != "about:blank" {
                let _ = mgr.cdp_call(&ws_url, "Page.navigate", json!({ "url": target_url })).await;
                tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            }
            sess.ws_url = ws_url;
            if sess.source_profile_id.is_some() {
                mode = "cloned_chrome_profile".to_string();
            } else if !sess.spawned_by_us {
                mode = "attach".to_string();
            }
        } else {
            active_sess = None;
        }
    }

    if active_sess.is_none() {
        if let Some((existing_port, ws_path)) = read_devtools_active_port(&profile_dir) {
            if check_tcp_port_alive_async(existing_port).await {
                if let Ok((ws_url, cur_u, cur_t)) =
                    fetch_cdp_target_ws_with_fallback(existing_port, Some(&ws_path)).await
                {
                    attach_listener_and_wait(mgr, &ws_url).await;
                    if target_url != "about:blank" {
                        let _ = mgr
                            .cdp_call(&ws_url, "Page.navigate", json!({ "url": target_url }))
                            .await;
                        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                    }
                    mode = "attach".to_string();
                    active_sess = Some(ActiveCdpBrowserSession {
                        profile_id: profile.id.clone(),
                        source_profile_id: None,
                        profile_dir: profile_dir.clone(),
                        port: existing_port,
                        pid: 0,
                        spawned_by_us: false,
                        ws_url,
                        current_url: if target_url == "about:blank" {
                            cur_u
                        } else {
                            target_url.clone()
                        },
                        current_title: cur_t,
                        window_hwnd: None,
                        side_by_side,
                    });
                }
            }
        }
    }

    if active_sess.is_none() {
        let mut source_profile_id: Option<String> = None;
        let is_real_chrome_profile = profile
            .browser_family
            .as_deref()
            .unwrap_or("chrome")
            .starts_with("chrome")
            && (profile.is_detected || is_default_chromium_user_data_dir(&profile_dir));
        if is_real_chrome_profile {
            // Real-Chrome-first: NEVER clone real Chrome profiles or force --user-data-dir / --remote-debugging-port
            // (breaks Chrome 127+ App-Bound DPAPI v20 cookies -> "Sign in to verify it's you").
            let hint = profile
                .account_email
                .as_deref()
                .or(Some(profile.name.as_str()));
            let exe_ov = profile
                .executable_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            let url_arg = if target_url == "about:blank" {
                None
            } else {
                Some(target_url.as_str())
            };
            return open_real_chrome_profile_flow(
                hint,
                profile.profile_directory.as_deref(),
                exe_ov.as_deref(),
                url_arg,
            );
        }
        if profile.is_detected || is_default_chromium_user_data_dir(&profile_dir) {
            let db_c = db.clone();
            let prof_c = profile.clone();
            let prof_name_err = profile.name.clone();
            let safe_clone = tokio::task::spawn_blocking(move || {
                find_or_create_safe_clone_for_detected(&db_c, &prof_c)
            })
            .await
            .map_err(|e| anyhow!("Clone profile join error: {e}"))?
            .map_err(|e| {
                anyhow!(
                    "{}\nDetails: {e}",
                    format_chrome_136_cdp_refusal_message(&prof_name_err)
                )
            })?;
            mgr.allow_profile_for_session(&safe_clone.id);
            if confirmed {
                mgr.allow_profile_for_session(&profile.id);
            }
            source_profile_id = Some(profile.id.clone());
            profile = safe_clone;
            profile_dir = PathBuf::from(&profile.user_data_dir);
            std::fs::create_dir_all(&profile_dir)?;
            mode = "cloned_chrome_profile".to_string();

            if let Some((existing_port, ws_path)) = read_devtools_active_port(&profile_dir) {
                if check_tcp_port_alive_async(existing_port).await {
                    if let Ok((ws_url, cur_u, cur_t)) =
                        fetch_cdp_target_ws_with_fallback(existing_port, Some(&ws_path)).await
                    {
                        attach_listener_and_wait(mgr, &ws_url).await;
                        if target_url != "about:blank" {
                            let _ = mgr
                                .cdp_call(&ws_url, "Page.navigate", json!({ "url": target_url }))
                                .await;
                            tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                        }
                        active_sess = Some(ActiveCdpBrowserSession {
                            profile_id: profile.id.clone(),
                            source_profile_id: source_profile_id.clone(),
                            profile_dir: profile_dir.clone(),
                            port: existing_port,
                            pid: 0,
                            spawned_by_us: false,
                            ws_url,
                            current_url: if target_url == "about:blank" {
                                cur_u
                            } else {
                                target_url.clone()
                            },
                            current_title: cur_t,
                            window_hwnd: None,
                            side_by_side,
                        });
                    }
                }
            }
        }

        if active_sess.is_none() {
            #[cfg(not(windows))]
            {
                return Err(anyhow!("Launching visible desktop browser session requires Windows host"));
            }
            #[cfg(windows)]
            {
                if let Some((old_port, _)) = read_devtools_active_port(&profile_dir) {
                    if !check_tcp_port_alive_sync(old_port) {
                        let _ = std::fs::remove_file(profile_dir.join("DevToolsActivePort"));
                    }
                }
                let explicit_exe = profile
                    .executable_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let browser_exe = explicit_exe
                    .map(PathBuf::from)
                    .filter(|p| p.exists())
                    .or_else(crate::computer_use::find_installed_browser_path)
                    .ok_or_else(|| anyhow!("No Chrome, Edge, or Brave browser executable found"))?;
                let spawned_pid = crate::computer_use::launch_visible_cdp_browser_with_profile(
                    &browser_exe,
                    0,
                    &profile_dir,
                    "about:blank",
                    profile.profile_directory.as_deref(),
                    explicit_exe,
                )?;
                if spawned_pid != 0 {
                    if let Some(guard) = crate::tools::attach_to_kill_on_close_job_unlimited(spawned_pid) {
                        if let Ok(mut jg) = mgr.job_guard.lock() {
                            *jg = Some(guard);
                        }
                    }
                }

                let mut found: Option<(u16, (String, String, String))> = None;
                for step in 0..35 {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    if let Some((dt_port, ws_path)) = read_devtools_active_port(&profile_dir) {
                        if check_tcp_port_alive_async(dt_port).await {
                            if let Ok(info) =
                                fetch_cdp_target_ws_with_fallback(dt_port, Some(&ws_path)).await
                            {
                                found = Some((dt_port, info));
                                break;
                            }
                        }
                    }
                    if step >= 4 && spawned_pid != 0 && !is_pid_alive_win(spawned_pid) {
                        break;
                    }
                }
                let (chosen_port, (ws_url, cur_u, cur_t)) = match found {
                    Some(ok) => ok,
                    None => {
                        if spawned_pid != 0 && is_pid_alive_win(spawned_pid) {
                            if let Ok(mut jg) = mgr.job_guard.lock() {
                                *jg = None;
                            }
                        }
                        return Err(anyhow!(
                            "Browser launched for profile '{}' but CDP port did not become ready",
                            profile.name
                        ));
                    }
                };

                attach_listener_and_wait(mgr, &ws_url).await;
                if target_url != "about:blank" {
                    let _ = mgr
                        .cdp_call(&ws_url, "Page.navigate", json!({ "url": target_url }))
                        .await;
                    tokio::time::sleep(std::time::Duration::from_millis(650)).await;
                }

                active_sess = Some(ActiveCdpBrowserSession {
                    profile_id: profile.id.clone(),
                    source_profile_id,
                    profile_dir: profile_dir.clone(),
                    port: chosen_port,
                    pid: spawned_pid,
                    spawned_by_us: true,
                    ws_url,
                    current_url: if target_url == "about:blank" {
                        cur_u
                    } else {
                        target_url.clone()
                    },
                    current_title: cur_t,
                    window_hwnd: None,
                    side_by_side,
                });
            }
        }
    }

    let mut sess = active_sess.unwrap();
    let active_ws_path = read_devtools_active_port(&sess.profile_dir).map(|(_, p)| p);
    if let Ok((_, cur_u, cur_t)) = fetch_cdp_target_ws_with_fallback(sess.port, active_ws_path.as_deref()).await {
        if !cur_u.is_empty() && cur_u != "about:blank" {
            sess.current_url = cur_u;
        }
        if !cur_t.is_empty() {
            sess.current_title = cur_t;
        }
    }

    #[cfg(windows)]
    if side_by_side {
        let pid_hint = sess.pid;
        let title_hint = sess.current_title.clone();
        if let Ok(hwnd) = tokio::task::spawn_blocking(move || {
            crate::computer_use::tile_browser_side_by_side(pid_hint, &title_hint)
        })
        .await
        {
            if let Ok(h) = hwnd {
                sess.window_hwnd = h;
            }
        }
    }

    if let Ok(mut b) = mgr.buffers.lock() {
        b.connected = true;
        b.active_url = sess.current_url.clone();
        b.current_title = sess.current_title.clone();
    }

    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let now = Utc::now().to_rfc3339();
        let _ = conn.execute(
            "UPDATE browser_profiles SET last_url = ?2, updated_at = ?3 WHERE id = ?1",
            params![sess.profile_id, sess.current_url, now],
        );
    }

    let sess_ws_url = sess.ws_url.clone();
    let base_ws_url = split_cdp_ws_target(&sess_ws_url).0.to_string();
    let sess_id = format!("cdp_{}_{}", sess.profile_id, sess.port);
    *mgr.session.lock().await = Some(sess.clone());
    let tabs = cdp_list_tabs(mgr).await.unwrap_or_default();

    let resp = json!({
        "ok": true,
        "session": {
            "id": sess_id,
            "profile_id": sess.profile_id,
            "source_profile_id": sess.source_profile_id,
            "profile_name": profile.name,
            "user_data_dir": sess.profile_dir.to_string_lossy(),
            "port": sess.port,
            "cdp_port": sess.port,
            "cdp_ws_url": base_ws_url,
            "pid": sess.pid,
            "current_url": sess.current_url,
            "url": sess.current_url,
            "title": sess.current_title,
            "status": "connected",
            "mode": mode,
            "tabs": tabs,
            "side_by_side": side_by_side,
            "hwnd": sess.window_hwnd,
        }
    });
    Ok(resp)
}

/// Smart Chrome Remote Debugging entry point:
/// 1) Reuses/attaches immediately if real Chrome already exposes a live DevToolsActivePort.
/// 2) Otherwise auto-discovers Chrome profiles/Google accounts; asks once if multiple profiles exist,
///    asks session permission once per profile (`session_allowed_profiles`), then connects via safe-copy clone
///    whenever Chrome 136+ blocks direct User Data CDP launch.
pub async fn smart_connect_browser(
    db: &Database,
    mgr: &BrowserCdpManager,
    preferred_profile_id: Option<&str>,
    url: Option<&str>,
    side_by_side: bool,
    grant_session_allow: bool,
) -> Result<Value> {
    smart_connect_browser_for_bot(
        db,
        mgr,
        Some(DEFAULT_BROWSER_BOT_ID),
        preferred_profile_id,
        url,
        side_by_side,
        grant_session_allow,
    )
    .await
}

pub async fn smart_connect_browser_for_bot(
    db: &Database,
    mgr: &BrowserCdpManager,
    bot_id: Option<&str>,
    preferred_profile_id: Option<&str>,
    url: Option<&str>,
    side_by_side: bool,
    grant_session_allow: bool,
) -> Result<Value> {
    let active_bot_id = canonicalize_bot_id(db, bot_id.unwrap_or(DEFAULT_BROWSER_BOT_ID));
    let target_url_opt = url
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "about:blank");
    let preferred_pid_clean = preferred_profile_id.map(str::trim).filter(|s| !s.is_empty());

    let deny_response = |prof: &BrowserProfileRecord| -> Value {
        let (eff, st) = compute_permission_projection("deny", None, &prof.id, false);
        json!({
            "ok": false,
            "connected": false,
            "denied": true,
            "permission": "deny",
            "desired": "deny",
            "effective": eff,
            "status": st,
            "bot_id": active_bot_id,
            "profile": prof.to_summary(),
            "error": format!("Bot '{active_bot_id}' is explicitly blocked from using browser profile '{}' ({}).", prof.name, prof.id),
        })
    };

    // Enforce explicit `deny` BEFORE Step 1 session reuse or Step 2 live-attach.
    if let Some(pref) = preferred_pid_clean {
        if let Some(prof) = list_browser_profiles(db)
            .unwrap_or_default()
            .into_iter()
            .find(|p| p.id == pref || p.name.eq_ignore_ascii_case(pref))
        {
            let perm = evaluate_bot_browser_permission(db, &active_bot_id, &prof.id)
                .unwrap_or_else(|_| "ask".into());
            if perm == "deny" {
                mgr.revoke_profile_session_allow(&active_bot_id, &prof.id);
                return Ok(deny_response(&prof));
            }
        }
    }

    // Step 1: Check existing manager session (respecting active bot's permission!)
    if let Some(sess) = mgr.session.lock().await.clone() {
        let matches_requested = preferred_pid_clean.is_none_or(|req_pid| {
            req_pid == sess.profile_id || sess.source_profile_id.as_deref() == Some(req_pid)
        });
        if matches_requested {
            let sess_perm = evaluate_bot_browser_permission(db, &active_bot_id, &sess.profile_id)
                .unwrap_or_else(|_| "ask".into());
            if sess_perm == "deny" {
                mgr.revoke_profile_session_allow(&active_bot_id, &sess.profile_id);
                if let Some(prof) = list_browser_profiles(db)
                    .unwrap_or_default()
                    .into_iter()
                    .find(|p| p.id == sess.profile_id)
                {
                    return Ok(deny_response(&prof));
                }
                return Ok(json!({
                    "ok": false,
                    "connected": false,
                    "denied": true,
                    "permission": "deny",
                    "desired": "deny",
                    "effective": "deny",
                    "status": "denied",
                    "bot_id": active_bot_id,
                    "error": format!("Bot '{active_bot_id}' is blocked from using browser profile '{}'.", sess.profile_id),
                }));
            }
            let allowed_sess = grant_session_allow
                || sess_perm == "allow"
                || mgr.is_profile_session_allowed_for_bot(&active_bot_id, &sess.profile_id);
            if allowed_sess {
                let ws_path = read_devtools_active_port(&sess.profile_dir).map(|(_, p)| p);
                if let Ok((ws_url, _cur_u, _cur_t)) =
                    fetch_cdp_target_ws_with_fallback(sess.port, ws_path.as_deref()).await
                {
                    mgr.allow_profile_for_bot_session(&active_bot_id, &sess.profile_id);
                    attach_listener_and_wait(mgr, &ws_url).await;
                    let opened = open_browser_session(
                        db,
                        mgr,
                        Some(&sess.profile_id),
                        target_url_opt,
                        side_by_side,
                        true,
                    )
                    .await?;
                    let inspect = mgr.inspect_snapshot().await;
                    let (eff, st) = compute_permission_projection(
                        &sess_perm,
                        Some(&sess.profile_id),
                        &sess.profile_id,
                        true,
                    );
                    return Ok(json!({
                        "ok": true,
                        "connected": true,
                        "mode": "live_chrome_attached",
                        "bot_id": active_bot_id,
                        "desired": sess_perm,
                        "effective": eff,
                        "status": st,
                        "session_allowed": true,
                        "session": opened.get("session").cloned().unwrap_or(Value::Null),
                        "inspect": inspect,
                    }));
                }
            }
        }
    }

    // Step 2: Check if user already has a live Chrome window with Remote Debugging enabled (`DevToolsActivePort`)
    let profiles = discover_local_browser_profiles(db)
        .await
        .unwrap_or_else(|_| list_browser_profiles(db).unwrap_or_default());

    let live_candidate = if let Some(pref) = preferred_pid_clean {
        profiles
            .iter()
            .find(|p| p.id == pref || p.name.eq_ignore_ascii_case(pref))
    } else {
        None
    };

    if let Some(p) = live_candidate {
        let perm = evaluate_bot_browser_permission(db, &active_bot_id, &p.id)
            .unwrap_or_else(|_| "ask".into());
        if perm == "deny" {
            mgr.revoke_profile_session_allow(&active_bot_id, &p.id);
            return Ok(deny_response(p));
        }
        let allowed_now = grant_session_allow
            || perm == "allow"
            || mgr.is_profile_session_allowed_for_bot(&active_bot_id, &p.id);
        if allowed_now {
            if let Some((port, ws_path)) = read_devtools_active_port(Path::new(&p.user_data_dir)) {
                if check_tcp_port_alive_async(port).await && probe_cdp_endpoint(port, Some(&ws_path)).await {
                    mgr.allow_profile_for_bot_session(&active_bot_id, &p.id);
                    let opened = open_browser_session(
                        db,
                        mgr,
                        Some(&p.id),
                        target_url_opt,
                        side_by_side,
                        true,
                    )
                    .await?;
                    let inspect = mgr.inspect_snapshot().await;
                    let (eff, st) = compute_permission_projection(&perm, Some(&p.id), &p.id, true);
                    return Ok(json!({
                        "ok": true,
                        "connected": true,
                        "mode": "live_chrome_attached",
                        "bot_id": active_bot_id,
                        "desired": perm,
                        "effective": eff,
                        "status": st,
                        "session_allowed": true,
                        "profile": p.to_summary(),
                        "session": opened.get("session").cloned().unwrap_or(Value::Null),
                        "inspect": inspect,
                    }));
                }
            }
        }
    } else if preferred_pid_clean.is_none() {
        for p in &profiles {
            let perm = evaluate_bot_browser_permission(db, &active_bot_id, &p.id)
                .unwrap_or_else(|_| "ask".into());
            if perm == "deny" {
                continue;
            }
            let allowed_now = grant_session_allow
                || perm == "allow"
                || mgr.is_profile_session_allowed_for_bot(&active_bot_id, &p.id);
            if !allowed_now {
                continue;
            }
            if let Some((port, ws_path)) = read_devtools_active_port(Path::new(&p.user_data_dir)) {
                if check_tcp_port_alive_async(port).await && probe_cdp_endpoint(port, Some(&ws_path)).await {
                    mgr.allow_profile_for_bot_session(&active_bot_id, &p.id);
                    let opened = open_browser_session(
                        db,
                        mgr,
                        Some(&p.id),
                        target_url_opt,
                        side_by_side,
                        true,
                    )
                    .await?;
                    let inspect = mgr.inspect_snapshot().await;
                    let (eff, st) = compute_permission_projection(&perm, Some(&p.id), &p.id, true);
                    return Ok(json!({
                        "ok": true,
                        "connected": true,
                        "mode": "live_chrome_attached",
                        "bot_id": active_bot_id,
                        "desired": perm,
                        "effective": eff,
                        "status": st,
                        "session_allowed": true,
                        "profile": p.to_summary(),
                        "session": opened.get("session").cloned().unwrap_or(Value::Null),
                        "inspect": inspect,
                    }));
                }
            }
        }
        let passive_roots: Vec<(String, PathBuf)> = default_discovery_roots()
            .into_iter()
            .map(|r| (r.family, r.user_data_dir))
            .collect();
        if let Some((native_family, native_dir, port, ws_path, is_connected)) =
            discover_native_devtools_passive_in_roots(&passive_roots).await
        {
            let norm_native = normalize_path_cmp(&native_dir);
            if let Some(p) = profiles
                .iter()
                .find(|p| normalize_path_cmp(Path::new(&p.user_data_dir)) == norm_native)
                .or_else(|| {
                    profiles.iter().find(|p| {
                        p.is_detected
                            && p.browser_family.as_deref() == Some(native_family.as_str())
                    })
                })
            {
                let perm = evaluate_bot_browser_permission(db, &active_bot_id, &p.id)
                    .unwrap_or_else(|_| "ask".into());
                if perm == "deny" {
                    mgr.revoke_profile_session_allow(&active_bot_id, &p.id);
                    return Ok(deny_response(p));
                }
                let allowed_now = grant_session_allow
                    || perm == "allow"
                    || mgr.is_profile_session_allowed_for_bot(&active_bot_id, &p.id);
                if !allowed_now {
                    let (eff, st) = compute_permission_projection(&perm, None, &p.id, false);
                    return Ok(json!({
                        "ok": true,
                        "connected": false,
                        "needs_session_permission": true,
                        "bot_id": active_bot_id,
                        "desired": perm,
                        "effective": eff,
                        "status": st,
                        "profile": p.to_summary(),
                        "profiles": profiles.iter().map(|x| x.to_summary()).collect::<Vec<_>>(),
                        "message": format!("Allow '{active_bot_id}' to connect to Chrome profile '{}' once for this session?", p.name),
                    }));
                }
                let endpoint_ready = if is_connected {
                    true
                } else {
                    check_tcp_port_alive_async(port).await
                        && probe_cdp_endpoint(port, Some(&ws_path)).await
                };
                if endpoint_ready {
                    mgr.allow_profile_for_bot_session(&active_bot_id, &p.id);
                    let opened = open_browser_session(
                        db,
                        mgr,
                        Some(&p.id),
                        target_url_opt,
                        side_by_side,
                        true,
                    )
                    .await?;
                    let inspect = mgr.inspect_snapshot().await;
                    let (eff, st) = compute_permission_projection(&perm, Some(&p.id), &p.id, true);
                    return Ok(json!({
                        "ok": true,
                        "connected": true,
                        "mode": "live_chrome_attached",
                        "bot_id": active_bot_id,
                        "desired": perm,
                        "effective": eff,
                        "status": st,
                        "session_allowed": true,
                        "profile": p.to_summary(),
                        "session": opened.get("session").cloned().unwrap_or(Value::Null),
                        "inspect": inspect,
                    }));
                }
            }
        }
    }

    let db_c = db.clone();
    let all_profiles = tokio::task::spawn_blocking(move || list_browser_profiles(&db_c))
        .await
        .map_err(|e| anyhow!("List browser profiles join error: {e}"))??;
    let chosen_profile: Option<BrowserProfileRecord> =
        if let Some(pid) = preferred_pid_clean {
            all_profiles
                .iter()
                .find(|p| p.id == pid || p.name.eq_ignore_ascii_case(pid))
                .cloned()
        } else if all_profiles.len() == 1 {
            all_profiles.first().cloned()
        } else {
            None
        };

    let Some(profile) = chosen_profile else {
        return Ok(json!({
            "ok": true,
            "connected": false,
            "needs_profile_selection": true,
            "bot_id": active_bot_id,
            "profiles": all_profiles.iter().map(|p| p.to_summary()).collect::<Vec<_>>(),
            "message": "Choose which Chrome Google account profile to connect for Remote Debugging."
        }));
    };

    let active_perm = evaluate_bot_browser_permission(db, &active_bot_id, &profile.id)
        .unwrap_or_else(|_| "ask".into());
    if active_perm == "deny" {
        mgr.revoke_profile_session_allow(&active_bot_id, &profile.id);
        return Ok(deny_response(&profile));
    }

    if grant_session_allow {
        mgr.allow_profile_for_bot_session(&active_bot_id, &profile.id);
    }

    let is_session_allowed = mgr.is_profile_session_allowed_for_bot(&active_bot_id, &profile.id)
        || (!profile.is_detected && !is_default_chromium_user_data_dir(Path::new(&profile.user_data_dir)))
        || active_perm == "allow";

    if !is_session_allowed {
        let (eff, st) = compute_permission_projection(&active_perm, None, &profile.id, false);
        return Ok(json!({
            "ok": true,
            "connected": false,
            "needs_session_permission": true,
            "bot_id": active_bot_id,
            "desired": active_perm,
            "effective": eff,
            "status": st,
            "profile": profile.to_summary(),
            "profiles": all_profiles.iter().map(|p| p.to_summary()).collect::<Vec<_>>(),
            "message": format!("Allow '{active_bot_id}' to connect to Chrome profile '{}' once for this session?", profile.name),
        }));
    }

    mgr.allow_profile_for_bot_session(&active_bot_id, &profile.id);

    // Real-Chrome-first: NEVER clone real Chrome profiles or force --user-data-dir / --remote-debugging-port
    // when no live DevToolsActivePort is active (breaks Chrome 127+ DPAPI v20 cookies).
    let is_real_chrome_profile = profile
        .browser_family
        .as_deref()
        .unwrap_or("chrome")
        .starts_with("chrome")
        && (profile.is_detected || is_default_chromium_user_data_dir(Path::new(&profile.user_data_dir)));
    if is_real_chrome_profile
        && read_devtools_active_port(Path::new(&profile.user_data_dir))
            .is_none_or(|(port, _)| !check_tcp_port_alive_sync(port))
    {
        let hint = profile
            .account_email
            .as_deref()
            .or(Some(profile.name.as_str()));
        let exe_ov = profile
            .executable_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let mut payload = open_real_chrome_profile_flow(
            hint,
            profile.profile_directory.as_deref(),
            exe_ov.as_deref(),
            target_url_opt,
        )?;
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("profile".into(), serde_json::to_value(profile.to_summary())?);
            obj.insert("session_allowed".into(), json!(true));
        }
        return Ok(payload);
    }

    // If profile points to a non-Chrome default User Data dir without live DevToolsActivePort, launch via safe copy clone
    let launch_profile = if (profile.is_detected || is_default_chromium_user_data_dir(Path::new(&profile.user_data_dir)))
        && read_devtools_active_port(Path::new(&profile.user_data_dir))
            .is_none_or(|(port, _)| !check_tcp_port_alive_sync(port))
    {
        resolve_or_create_safe_clone_for_detected(db, mgr, &profile)?
    } else {
        profile.clone()
    };

    let opened = open_browser_session(
        db,
        mgr,
        Some(&launch_profile.id),
        target_url_opt,
        side_by_side,
        true,
    )
    .await?;
    if launch_profile.id != profile.id {
        let mut guard = mgr.session.lock().await;
        if let Some(ref mut s) = *guard {
            s.source_profile_id = Some(profile.id.clone());
        }
    }
    let inspect = mgr.inspect_snapshot().await;
    let is_cloned_mode =
        launch_profile.id != profile.id || launch_profile.kind == "user_chrome_clone";
    let mut payload = json!({
        "ok": true,
        "connected": true,
        "mode": if is_cloned_mode { "cloned_chrome_profile" } else { "attached_chrome" },
        "session_allowed": true,
        "profile": launch_profile.to_summary(),
        "session": opened.get("session").cloned().unwrap_or(Value::Null),
        "inspect": inspect,
    });
    if is_cloned_mode {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert(
                "cookie_encryption_note".into(),
                json!("Chrome 127+ encrypts signed-in cookies on Windows using App-Bound DPAPI (v20), so cloned copies cannot decrypt your active Google session — causing Google to show 'Sign in to verify it's you'. Sign in once in this persistent Studio Copy (AutomationControlled disabled) or attach your running real Chrome."),
            );
            obj.insert(
                "real_chrome_cdp_url".into(),
                json!("chrome://inspect/#remote-debugging"),
            );
            obj.insert(
                "real_chrome_hint".into(),
                json!("Open chrome://inspect/#remote-debugging in your real Chrome browser, enable Remote Debugging, then click Attach Real Chrome."),
            );
        }
    }
    Ok(payload)
}

pub fn detect_handover_needed(
    url: &str,
    page_text: &str,
    has_password_field: bool,
    has_captcha_or_otp: bool,
) -> Option<HandoverChallenge> {
    let url_l = url.to_ascii_lowercase();
    let txt_l = page_text.to_ascii_lowercase();

    if has_captcha_or_otp
        || txt_l.contains("captcha")
        || txt_l.contains("verify you are human")
        || txt_l.contains("one-time code")
        || txt_l.contains("two-factor")
        || txt_l.contains("2fa")
        || txt_l.contains("authenticator app")
        || url_l.contains("/2fa")
        || url_l.contains("challenge")
    {
        let reason = if txt_l.contains("captcha") || txt_l.contains("verify you are human") {
            "captcha"
        } else {
            "2fa"
        };
        return Some(HandoverChallenge {
            reason: reason.into(),
            message: format!("Human verification ({reason}) required at {url}. Complete it in the browser window and click Resume."),
            url: url.to_string(),
        });
    }

    if has_password_field
        || url_l.contains("/login")
        || url_l.contains("/signin")
        || url_l.contains("accounts.google.com")
        || url_l.contains("github.com/login")
    {
        return Some(HandoverChallenge {
            reason: "login".into(),
            message: format!("Login required at {url}. Sign in inside the visible browser window and click Resume."),
            url: url.to_string(),
        });
    }

    None
}

pub async fn cdp_check_handover_state(ws_url: &str) -> Result<Option<HandoverChallenge>> {
    let expr = r#"(() => {
        const hasPwd = Boolean(document.querySelector('input[type="password"]'));
        const hasOtp = Boolean(document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha, .cf-turnstile'));
        const txt = (document.body?.innerText || '').slice(0, 2000);
        return JSON.stringify({ url: location.href, hasPwd, hasOtp, txt });
    })()"#;
    let res = cdp_call(
        ws_url,
        "Runtime.evaluate",
        json!({ "expression": expr, "returnByValue": true }),
    )
    .await?;
    let raw = res.pointer("/result/value").and_then(|v| v.as_str()).unwrap_or("{}");
    let v: Value = serde_json::from_str(raw).unwrap_or(json!({}));
    let url = v.get("url").and_then(|x| x.as_str()).unwrap_or("");
    let has_pwd = v.get("hasPwd").and_then(|x| x.as_bool()).unwrap_or(false);
    let has_otp = v.get("hasOtp").and_then(|x| x.as_bool()).unwrap_or(false);
    let txt = v.get("txt").and_then(|x| x.as_str()).unwrap_or("");
    Ok(detect_handover_needed(url, txt, has_pwd, has_otp))
}

pub fn build_source_hints_for_element(
    workspace_root: Option<&Path>,
    id: &str,
    classes: &[String],
    text: &str,
    aria_label: &str,
) -> Vec<Value> {
    let Some(ws) = workspace_root else {
        return Vec::new();
    };
    if !ws.is_dir() {
        return Vec::new();
    }
    let mut queries: Vec<String> = Vec::new();
    if !id.trim().is_empty() {
        queries.push(id.trim().to_string());
    }
    if !aria_label.trim().is_empty() && aria_label.trim().len() >= 3 {
        queries.push(aria_label.trim().to_string());
    }
    for cls in classes {
        let c = cls.trim();
        if c.len() >= 4 && !c.starts_with("__gemini") {
            queries.push(c.to_string());
            if queries.len() >= 5 {
                break;
            }
        }
    }
    if !text.trim().is_empty() && text.trim().len() >= 3 && text.trim().len() <= 48 {
        queries.push(text.trim().to_string());
    }

    let mut hints = Vec::new();
    let mut seen = HashSet::new();
    for q in queries {
        if let Ok(matches) = grep_text(ws, &q, 6) {
            for m in matches {
                let key = format!("{}:{}", m.relative_path, m.line);
                if seen.insert(key) {
                    hints.push(json!({
                        "file": m.relative_path,
                        "line": m.line,
                        "query": q,
                        "snippet": m.snippet,
                    }));
                    if hints.len() >= 10 {
                        return hints;
                    }
                }
            }
        }
    }
    hints
}

pub async fn start_element_picker(mgr: &BrowserCdpManager) -> Result<Value> {
    let sess = mgr
        .session
        .lock()
        .await
        .clone()
        .ok_or_else(|| anyhow!("No active browser CDP session. Open a browser session first."))?;
    start_element_picker_on_ws(mgr, &sess.ws_url).await
}

pub async fn start_element_picker_with_options(
    db: &Database,
    mgr: &BrowserCdpManager,
    url: Option<&str>,
    profile_id: Option<&str>,
    confirmed: bool,
) -> Result<Value> {
    let url_clean = url.map(str::trim).filter(|s| !s.is_empty());
    let has_sess = mgr.session.lock().await.is_some();
    if !has_sess {
        open_browser_session(db, mgr, profile_id, url_clean, false, confirmed).await?;
    } else if let Some(u) = url_clean {
        cdp_navigate(mgr, u, confirmed).await?;
    }
    let sess = mgr
        .session
        .lock()
        .await
        .clone()
        .ok_or_else(|| anyhow!("No active browser CDP session. Open a browser session first."))?;
    start_element_picker_on_ws(mgr, &sess.ws_url).await
}

async fn start_element_picker_on_ws(mgr: &BrowserCdpManager, ws_url: &str) -> Result<Value> {

    let script = r#"(() => {
        if (window.__geminiPickerCleanup) { try { window.__geminiPickerCleanup(); } catch {} }
        window.__geminiPickedElement = null;
        let lastEl = null;
        let lastOutline = '';
        let badge = document.getElementById('__gemini_picker_badge');
        if (!badge) {
            badge = document.createElement('div');
            badge.id = '__gemini_picker_badge';
            badge.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;background:#1d4ed8;color:#fff;font:600 11px/1.3 system-ui,sans-serif;padding:3px 7px;border-radius:4px;box-shadow:0 2px 8px rgba(0,0,0,0.35);display:none;';
            document.documentElement.appendChild(badge);
        }
        function buildSelector(el) {
            if (el.id) return '#' + CSS.escape(el.id);
            const dt = el.getAttribute('data-testid');
            if (dt) return `[data-testid="${dt.replace(/"/g, '\\"')}"]`;
            const parts = [];
            let cur = el;
            while (cur && cur.nodeType === 1 && parts.length < 4) {
                let s = cur.tagName.toLowerCase();
                if (cur.classList && cur.classList.length) {
                    s += '.' + Array.from(cur.classList).slice(0, 2).map(c => CSS.escape(c)).join('.');
                }
                parts.unshift(s);
                if (cur.parentElement && cur.parentElement.id) {
                    parts.unshift('#' + CSS.escape(cur.parentElement.id));
                    break;
                }
                cur = cur.parentElement;
            }
            return parts.join(' > ');
        }
        function onMove(e) {
            const el = e.target;
            if (!el || el === badge) return;
            if (lastEl && lastEl !== el) { lastEl.style.outline = lastOutline; }
            if (lastEl !== el) {
                lastEl = el;
                lastOutline = el.style.outline || '';
                el.style.outline = '2px solid #3B82F6';
            }
            const r = el.getBoundingClientRect();
            badge.textContent = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '');
            badge.style.left = Math.max(4, Math.round(r.left)) + 'px';
            badge.style.top = Math.max(4, Math.round(r.top - 24)) + 'px';
            badge.style.display = 'block';
        }
        function onClick(e) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            const el = e.target;
            if (lastEl) lastEl.style.outline = lastOutline;
            badge.style.display = 'none';
            const r = el.getBoundingClientRect();
            window.__geminiPickedElement = {
                selector: buildSelector(el),
                tag: el.tagName.toLowerCase(),
                id: el.id || '',
                classes: el.classList ? Array.from(el.classList) : [],
                text: (el.innerText || el.value || '').trim().slice(0, 200),
                aria_label: el.getAttribute('aria-label') || '',
                outer_html: (el.outerHTML || '').slice(0, 600),
                rect: { x: r.left, y: r.top, width: r.width, height: r.height }
            };
            cleanup();
        }
        function cleanup() {
            document.removeEventListener('mousemove', onMove, true);
            document.removeEventListener('click', onClick, true);
            if (lastEl) { lastEl.style.outline = lastOutline; lastEl = null; }
            if (badge) badge.style.display = 'none';
            window.__geminiPickerCleanup = null;
        }
        document.addEventListener('mousemove', onMove, true);
        document.addEventListener('click', onClick, true);
        window.__geminiPickerCleanup = cleanup;
        return true;
    })()"#;

    mgr.cdp_call(
        ws_url,
        "Runtime.evaluate",
        json!({ "expression": script, "returnByValue": true }),
    )
    .await?;

    if let Ok(mut b) = mgr.buffers.lock() {
        b.picker_active = true;
        b.last_picked_element = None;
    }
    Ok(json!({ "ok": true, "active": true }))
}

pub async fn get_picker_result(
    mgr: &BrowserCdpManager,
    workspace_root: Option<&Path>,
) -> Result<Value> {
    let sess_opt = mgr.session.lock().await.clone();
    if let Some(sess) = sess_opt {
        if let Ok(res) = cdp_call(
            &sess.ws_url,
            "Runtime.evaluate",
            json!({ "expression": "JSON.stringify(window.__geminiPickedElement || null)", "returnByValue": true }),
        )
        .await
        {
            if let Some(raw) = res.pointer("/result/value").and_then(|v| v.as_str()) {
                if let Ok(Some(v)) = serde_json::from_str::<Option<Value>>(raw) {
                    let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let classes: Vec<String> = v
                        .get("classes")
                        .and_then(|x| serde_json::from_value(x.clone()).ok())
                        .unwrap_or_default();
                    let text = v.get("text").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let aria_label = v.get("aria_label").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let hints = build_source_hints_for_element(
                        workspace_root,
                        &id,
                        &classes,
                        &text,
                        &aria_label,
                    );
                    let info = PickedElementInfo {
                        selector: v.get("selector").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        tag: v.get("tag").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        id,
                        classes,
                        text,
                        aria_label,
                        outer_html: v.get("outer_html").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        rect: v.get("rect").cloned().unwrap_or(json!({})),
                        matched_source_hints: hints,
                    };
                    if let Ok(mut b) = mgr.buffers.lock() {
                        b.picker_active = false;
                        b.last_picked_element = Some(info.clone());
                    }
                    return Ok(json!({ "ok": true, "active": false, "picked": true, "element": info }));
                }
            }
        }
    }

    let (active, cached) = if let Ok(b) = mgr.buffers.lock() {
        (b.picker_active, b.last_picked_element.clone())
    } else {
        (false, None)
    };
    Ok(json!({
        "ok": true,
        "active": active,
        "picked": cached.is_some(),
        "element": cached,
    }))
}

pub async fn stop_element_picker(mgr: &BrowserCdpManager) -> Result<Value> {
    if let Some(sess) = mgr.session.lock().await.clone() {
        let _ = cdp_call(
            &sess.ws_url,
            "Runtime.evaluate",
            json!({ "expression": "if (window.__geminiPickerCleanup) { window.__geminiPickerCleanup(); } true", "returnByValue": true }),
        )
        .await;
    }
    if let Ok(mut b) = mgr.buffers.lock() {
        b.picker_active = false;
    }
    Ok(json!({ "ok": true, "active": false }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UiVerifyReport {
    pub ok: bool,
    pub url: String,
    pub desktop_overflow: bool,
    pub mobile_overflow: bool,
    pub broken_images: usize,
    pub console_error_count: usize,
    pub network_failure_count: usize,
    pub console_errors: Vec<ConsoleErrorEntry>,
    pub network_failures: Vec<NetworkFailureEntry>,
    pub screenshot_data_url: Option<String>,
    pub summary: String,
}

pub fn evaluate_ui_verify_report(
    url: String,
    desktop_overflow: bool,
    mobile_overflow: bool,
    broken_images: usize,
    console_errors: Vec<ConsoleErrorEntry>,
    network_failures: Vec<NetworkFailureEntry>,
    screenshot_data_url: Option<String>,
) -> UiVerifyReport {
    let ce_cnt = console_errors.len();
    let nf_cnt = network_failures.len();
    let ok = !desktop_overflow && !mobile_overflow && broken_images == 0 && ce_cnt == 0 && nf_cnt == 0;
    let summary = if ok {
        format!("UI verification PASSED on {url} (1280x800 & 390x844 clean, 0 console errors, 0 network failures).")
    } else {
        format!(
            "UI verification FAILED on {url}: desktop_overflow={desktop_overflow}, mobile_overflow={mobile_overflow}, broken_images={broken_images}, console_errors={ce_cnt}, network_failures={nf_cnt}"
        )
    };
    UiVerifyReport {
        ok,
        url,
        desktop_overflow,
        mobile_overflow,
        broken_images,
        console_error_count: ce_cnt,
        network_failure_count: nf_cnt,
        console_errors,
        network_failures,
        screenshot_data_url,
        summary,
    }
}

pub async fn run_verify_ui(
    db: &Database,
    mgr: &BrowserCdpManager,
    url: Option<&str>,
    profile_id: Option<&str>,
    confirmed: bool,
) -> Result<UiVerifyReport> {
    run_verify_ui_with_options(db, mgr, url, profile_id, None, confirmed).await
}

pub async fn run_verify_ui_with_options(
    db: &Database,
    mgr: &BrowserCdpManager,
    url: Option<&str>,
    profile_id: Option<&str>,
    viewports_opt: Option<Vec<ViewportSpec>>,
    confirmed: bool,
) -> Result<UiVerifyReport> {
    let has_session = mgr.session.lock().await.is_some();
    let clean_url = url.map(str::trim).filter(|u| !u.is_empty());
    if !has_session {
        open_browser_session(db, mgr, profile_id, clean_url, false, confirmed).await?;
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    } else if let Some(u) = clean_url {
        cdp_navigate(mgr, u, confirmed).await?;
    }

    let sess = mgr
        .session
        .lock()
        .await
        .clone()
        .ok_or_else(|| anyhow!("No active browser session for verify_ui"))?;

    let check_expr = r#"(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const brokenImages = Array.from(document.querySelectorAll('img')).filter(i => i.complete && i.naturalWidth === 0).length;
        return JSON.stringify({ url: location.href, overflow, brokenImages });
    })()"#;

    let specs = match viewports_opt {
        Some(v) if !v.is_empty() => v,
        _ => vec![
            ViewportSpec {
                name: Some("desktop".into()),
                width: 1280,
                height: 800,
                device_scale_factor: Some(1.0),
                mobile: Some(false),
            },
            ViewportSpec {
                name: Some("mobile".into()),
                width: 390,
                height: 844,
                device_scale_factor: Some(2.0),
                mobile: Some(true),
            },
        ],
    };

    let mut desktop_overflow = false;
    let mut mobile_overflow = false;
    let mut broken_images = 0usize;
    let mut page_url = sess.current_url.clone();
    let mut shot_b64: Option<String> = None;

    let mut loop_err: Option<anyhow::Error> = None;
    for (idx, vp) in specs.iter().enumerate() {
        let is_mobile = vp.mobile.unwrap_or(vp.width < 600);
        let dpr = vp.device_scale_factor.unwrap_or(if is_mobile { 2.0 } else { 1.0 });
        let _ = mgr
            .cdp_call(
                &sess.ws_url,
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width": vp.width.max(240),
                    "height": vp.height.max(240),
                    "deviceScaleFactor": dpr,
                    "mobile": is_mobile
                }),
            )
            .await;
        tokio::time::sleep(std::time::Duration::from_millis(180)).await;
        let eval_res = match mgr
            .cdp_call(
                &sess.ws_url,
                "Runtime.evaluate",
                json!({ "expression": check_expr, "returnByValue": true }),
            )
            .await
        {
            Ok(res) => res,
            Err(e) => {
                loop_err = Some(e);
                break;
            }
        };
        let v: Value = eval_res
            .pointer("/result/value")
            .and_then(|val| val.as_str())
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or(json!({}));
        let overflow = v.get("overflow").and_then(|x| x.as_bool()).unwrap_or(false);
        let broken = v.get("brokenImages").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
        broken_images = broken_images.max(broken);
        if let Some(u) = v.get("url").and_then(|x| x.as_str()) {
            if !u.is_empty() {
                page_url = u.to_string();
            }
        }
        if is_mobile {
            mobile_overflow |= overflow;
        } else {
            desktop_overflow |= overflow;
        }
        if idx == 0 {
            shot_b64 = mgr
                .cdp_call(&sess.ws_url, "Page.captureScreenshot", json!({ "format": "png" }))
                .await
                .ok()
                .and_then(|val| {
                    val.get("data")
                        .and_then(|x| x.as_str())
                        .map(|b| format!("data:image/png;base64,{b}"))
                });
        }
    }

    let _ = mgr
        .cdp_call(&sess.ws_url, "Emulation.clearDeviceMetricsOverride", json!({}))
        .await;
    if let Some(e) = loop_err {
        return Err(e);
    }

    let (console_errors, network_failures) = if let Ok(b) = mgr.buffers.lock() {
        (
            b.console_errors.iter().cloned().collect(),
            b.network_failures.iter().cloned().collect(),
        )
    } else {
        (Vec::new(), Vec::new())
    };

    Ok(evaluate_ui_verify_report(
        page_url,
        desktop_overflow,
        mobile_overflow,
        broken_images,
        console_errors,
        network_failures,
        shot_b64,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn does_not_seed_synthetic_work_personal_and_guards_dangerous_external_actions() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let profiles = list_browser_profiles(&db).unwrap();
        assert!(!profiles.iter().any(|p| p.id == "prof_work" || p.id == "prof_personal"));

        // Localhost allowed smoothly
        let local = classify_browser_or_computer_action(
            &["http://127.0.0.1:3000/checkout"],
            "click",
            "#pay-btn",
            "",
            false,
        );
        assert!(local.approved_test_origin);
        assert!(!local.is_dangerous_external);

        // External payment/login/submit flagged dangerous unless explicitly granted
        let ext_pay = classify_browser_or_computer_action(
            &["https://stripe.example.com/checkout"],
            "click",
            "button#pay_now",
            "",
            false,
        );
        assert!(!ext_pay.approved_test_origin);
        assert!(ext_pay.is_dangerous_external);

        let ext_del = classify_browser_or_computer_action(
            &["https://example.com/settings"],
            "click",
            "Delete Account",
            "",
            false,
        );
        assert!(!ext_del.approved_test_origin);
        assert!(ext_del.is_dangerous_external);

        // Word-boundary safety: "wireframe" and docs mentioning "submit" do not false-positive
        let wireframe = classify_browser_or_computer_action(
            &["https://docs.example.com/wireframe-guide"],
            "open_url",
            "",
            "how to wireframe and submit a PR in docs",
            false,
        );
        assert!(!wireframe.is_dangerous_external);

        let real_wire = classify_browser_or_computer_action(
            &["https://bank.example.com/wire-transfer"],
            "click",
            "Wire Transfer",
            "",
            false,
        );
        assert!(real_wire.is_dangerous_external);

        // Plain remote HTTP blocked unless confirmed
        assert!(validate_browser_url("http://example.com/app", false).is_err());
        assert!(validate_browser_url("http://example.com/app", true).is_ok());
        assert!(validate_browser_url("http://127.0.0.1:5173", false).is_ok());
        assert!(validate_browser_url("http://169.254.169.254/latest/meta-data", true).is_err());
        assert!(validate_browser_url("http://[::ffff:169.254.169.254]/latest/meta-data", true).is_err());
        assert!(validate_browser_url("https://[::ffff:10.0.0.1]/admin", false).is_err());

        // Handover detection + source hints
        let h_2fa = detect_handover_needed("https://app.example.com/auth", "Enter your 2FA code", false, true).unwrap();
        assert_eq!(h_2fa.reason, "2fa");

        let ws = dir.path().join("ws");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src/Header.tsx"), "export const h = <button id=\"save-btn\">Save</button>;\n").unwrap();
        let hints = build_source_hints_for_element(Some(&ws), "save-btn", &[], "Save", "");
        assert!(!hints.is_empty());
        assert_eq!(hints[0]["file"], "src/Header.tsx");
    }

    #[tokio::test]
    async fn browser_run_profile_lock_guard_avoids_chromium_collision_when_cdp_session_open() {
        use axum::{routing::get, Json, Router};

        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let p_alpha = create_browser_profile(&db, "Chrome Alpha", Some("user_chrome_clone")).unwrap();
        let p_beta = create_browser_profile(&db, "Chrome Beta", Some("user_chrome_clone")).unwrap();

        // Start a lightweight mock CDP /json/version endpoint
        let mock_cdp = Router::new().route(
            "/json/version",
            get(|| async { Json(json!({ "Browser": "Chrome/130.0", "webSocketDebuggerUrl": "ws://127.0.0.1/devtools/browser/1" })) }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdp_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_cdp).await;
        });

        let mgr = BrowserCdpManager::new();
        {
            let mut guard = mgr.session.lock().await;
            *guard = Some(ActiveCdpBrowserSession {
                profile_id: p_alpha.id.clone(),
                source_profile_id: None,
                profile_dir: PathBuf::from(&p_alpha.user_data_dir),
                port: cdp_port,
                pid: 4242,
                spawned_by_us: true,
                ws_url: format!("ws://127.0.0.1:{cdp_port}/devtools/page/1"),
                current_url: "http://127.0.0.1:3000".into(),
                current_title: "App".into(),
                window_hwnd: None,
                side_by_side: false,
            });
        }

        // 1. Targeting held-open profile with live CDP attaches via cdp_url & clears profile_dir
        let res_cdp = resolve_browser_run_profile_target(&db, &mgr, Some(&p_alpha.id), None).await;
        assert_eq!(res_cdp.strategy, "cdp_attach");
        assert!(res_cdp.lock_collision_avoided);
        assert!(res_cdp.profile_dir.is_none());
        assert_eq!(res_cdp.cdp_url.as_deref(), Some(format!("http://127.0.0.1:{cdp_port}").as_str()));

        // 2. Targeting a DIFFERENT profile uses persistent_dir cleanly
        let res_other = resolve_browser_run_profile_target(&db, &mgr, Some(&p_beta.id), None).await;
        assert_eq!(res_other.strategy, "persistent_dir");
        assert!(!res_other.lock_collision_avoided);
        assert_eq!(res_other.profile_dir.as_deref(), Some(p_beta.user_data_dir.as_str()));
        assert!(res_other.cdp_url.is_none());

        // 3. Held-open profile with dead/unreachable CDP port falls back to ephemeral (no profile_dir lock collision)
        {
            let mut guard = mgr.session.lock().await;
            if let Some(ref mut sess) = *guard {
                sess.port = 1; // unreachable port
            }
        }
        let res_fallback = resolve_browser_run_profile_target(&db, &mgr, None, Some(&p_alpha.user_data_dir)).await;
        assert_eq!(res_fallback.strategy, "ephemeral_fallback");
        assert!(res_fallback.lock_collision_avoided);
        assert!(res_fallback.profile_dir.is_none());
        assert!(res_fallback.cdp_url.is_none());
    }

    #[tokio::test]
    async fn discovers_synthetic_chrome_edge_profiles_preserves_permissions_and_clones_safely() {
        use axum::{routing::get, Json, Router};

        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        // Synthetic Chrome User Data with Default (live CDP), Profile 1 (avatar <= 256KB), and Guest (ephemeral -> skipped)
        let chrome_ud = dir.path().join("Google").join("Chrome").join("User Data");
        std::fs::create_dir_all(chrome_ud.join("Default")).unwrap();
        std::fs::create_dir_all(chrome_ud.join("Profile 1")).unwrap();
        std::fs::create_dir_all(chrome_ud.join("Profile 1").join("Cache")).unwrap();
        std::fs::create_dir_all(chrome_ud.join("Guest Profile")).unwrap();

        let tiny_png: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        std::fs::write(chrome_ud.join("Profile 1").join("Google Profile Picture.png"), tiny_png).unwrap();
        std::fs::write(chrome_ud.join("Profile 1").join("Cookies"), b"cookie-db-bytes").unwrap();
        std::fs::write(chrome_ud.join("Profile 1").join("Cache").join("big.bin"), b"skip-me").unwrap();

        // Oversized avatar (>256KB) in Default must be ignored
        let mut oversized = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        oversized.resize(260 * 1024, 0);
        std::fs::write(chrome_ud.join("Default").join("Google Profile Picture.png"), oversized).unwrap();

        std::fs::write(
            chrome_ud.join("Local State"),
            json!({
                "profile": {
                    "info_cache": {
                        "Default": {
                            "name": "Personal",
                            "gaia_name": "Kai Primary",
                            "user_name": "kai@example.com",
                            "gaia_picture_file_name": "Google Profile Picture.png",
                            "is_ephemeral": false
                        },
                        "Profile 1": {
                            "name": "Work Sync",
                            "gaia_picture_file_name": "Google Profile Picture.png",
                            "is_ephemeral": false
                        },
                        "Guest Profile": {
                            "name": "Guest",
                            "is_ephemeral": true
                        }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            chrome_ud.join("Default").join("Preferences"),
            json!({
                "account_info": [{ "email": "kai@example.com", "full_name": "Kai Primary" }],
                "profile": { "name": "Personal" }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(
            chrome_ud.join("Profile 1").join("Preferences"),
            json!({
                "account_info": [{ "email": "work@company.test" }],
                "profile": { "name": "Company Work" }
            })
            .to_string(),
        )
        .unwrap();

        // Mock live CDP for Chrome User Data
        let mock_cdp = Router::new().route(
            "/json/version",
            get(|| async { Json(json!({ "Browser": "Chrome/136.0" })) }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cdp_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_cdp).await;
        });
        std::fs::write(
            chrome_ud.join("DevToolsActivePort"),
            format!("{cdp_port}\n/devtools/browser/abc\n"),
        )
        .unwrap();

        // Synthetic Edge User Data (locked without CDP on Windows when lockfile exclusively held)
        let edge_ud = dir.path().join("Microsoft").join("Edge").join("User Data");
        std::fs::create_dir_all(edge_ud.join("Default")).unwrap();
        std::fs::write(
            edge_ud.join("Local State"),
            json!({
                "profile": {
                    "info_cache": {
                        "Default": { "name": "Edge Work", "user_name": "edge@company.test" }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::write(edge_ud.join("Default").join("Preferences"), "{}").unwrap();
        #[cfg(windows)]
        let _locked_edge_handle = {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .share_mode(0)
                .open(edge_ud.join("lockfile"))
                .unwrap()
        };

        let override_spec = format!(
            "chrome={};edge={}",
            chrome_ud.to_string_lossy(),
            edge_ud.to_string_lossy()
        );
        let parsed_roots = parse_discovery_roots_override(&override_spec);
        assert_eq!(parsed_roots.len(), 2);
        assert_eq!(parsed_roots[0].family, "chrome");
        assert_eq!(parsed_roots[1].family, "edge");
        let found = discover_local_browser_profiles_in_roots(&db, &parsed_roots)
            .await
            .unwrap();

        // Ephemeral Guest Profile must be skipped -> 3 detected profiles total
        assert_eq!(found.len(), 3);
        let p_def = found
            .iter()
            .find(|p| p.browser_family.as_deref() == Some("chrome") && p.profile_directory.as_deref() == Some("Default"))
            .unwrap();
        assert!(p_def.id.starts_with("det_"));
        assert_eq!(p_def.id.len(), 16);
        assert_eq!(p_def.account_email.as_deref(), Some("kai@example.com"));
        assert_eq!(p_def.lock_status.as_deref(), Some("live_devtools_available"));
        assert!(p_def.avatar_url.is_none(), "Oversized avatar >256KB must be ignored");

        let p_work_chrome = found
            .iter()
            .find(|p| p.browser_family.as_deref() == Some("chrome") && p.profile_directory.as_deref() == Some("Profile 1"))
            .unwrap();
        assert_eq!(p_work_chrome.account_email.as_deref(), Some("work@company.test"));
        assert!(
            p_work_chrome
                .avatar_url
                .as_deref()
                .is_some_and(|u| u.starts_with("data:image/png;base64,"))
        );

        let p_edge = found
            .iter()
            .find(|p| p.browser_family.as_deref() == Some("edge"))
            .unwrap();
        #[cfg(windows)]
        assert_eq!(p_edge.lock_status.as_deref(), Some("locked_without_cdp"));

        // Default permissions: Studio/cloned profiles = allow, detected profiles = ask
        let custom = create_browser_profile(&db, "Studio Custom", Some("custom")).unwrap();
        assert_eq!(
            evaluate_bot_browser_permission(&db, "bot_koordinator", &custom.id).unwrap(),
            "allow"
        );
        assert_eq!(
            evaluate_bot_browser_permission(&db, "bot_koordinator", &p_def.id).unwrap(),
            "ask"
        );

        // Set explicit permission and confirm re-running discovery does NOT wipe the FK row!
        let set_rec = set_bot_browser_permission(&db, "bot_koordinator", &p_def.id, "allow", "user").unwrap();
        assert_eq!(set_rec.permission, "allow");
        assert!(set_bot_browser_permission(&db, "bot_koordinator", &p_def.id, "bogus", "user").is_err());

        let found_again = discover_local_browser_profiles_in_roots(
            &db,
            &[BrowserDiscoveryRoot {
                family: "chrome".into(),
                user_data_dir: chrome_ud.clone(),
                executable_path: None,
            }],
        )
        .await
        .unwrap();
        assert_eq!(found_again.len(), 2);
        assert_eq!(
            evaluate_bot_browser_permission(&db, "bot_koordinator", &p_def.id).unwrap(),
            "allow",
            "Re-running discovery must preserve existing bot_browser_permissions FK!"
        );
        assert_eq!(
            list_bot_browser_permissions(&db, Some("bot_koordinator")).unwrap().len(),
            1
        );

        // Virtual direct_model permissions MUST work without FOREIGN KEY errors
        assert_eq!(
            evaluate_bot_browser_permission(&db, "direct_model", &p_def.id).unwrap(),
            "ask"
        );
        let dm_allow = set_bot_browser_permission(&db, "direct_model", &p_def.id, "allow", "user_always").unwrap();
        assert_eq!(dm_allow.bot_id, "direct_model");
        assert_eq!(dm_allow.permission, "allow");
        assert_eq!(
            evaluate_bot_browser_permission(&db, "direct_model", &p_def.id).unwrap(),
            "allow"
        );
        let all_perms = list_bot_browser_permissions(&db, None).unwrap();
        assert!(all_perms.iter().any(|r| r.bot_id == "direct_model" && r.profile_id == p_def.id));
        assert!(all_perms.iter().any(|r| r.bot_id == "bot_koordinator" && r.profile_id == p_def.id));
        assert_eq!(
            list_bot_browser_permissions(&db, Some("direct_model")).unwrap().len(),
            1
        );
        // Non-existent profile_id must return a friendly error instead of raw SQLite FOREIGN KEY error
        let missing_prof_err = set_bot_browser_permission(&db, "direct_model", "nonexistent_prof", "allow", "user")
            .unwrap_err()
            .to_string();
        assert!(missing_prof_err.contains("not found"), "unexpected error: {missing_prof_err}");
        assert_eq!(
            reset_bot_browser_permission(&db, "direct_model", Some(&p_def.id)).unwrap(),
            1
        );
        assert_eq!(
            evaluate_bot_browser_permission(&db, "direct_model", &p_def.id).unwrap(),
            "ask"
        );

        // Clone detected profile to Studio Safe Copy & ensure resolve_or_create deduplicates Profile 1 clones
        let cloned = clone_browser_profile_to_safe_copy(&db, &p_work_chrome.id).unwrap();
        assert!(!cloned.is_detected);
        assert_eq!(cloned.kind, "user_chrome_clone");
        assert_eq!(cloned.profile_directory.as_deref(), Some("Default"));
        assert!(cloned.name.contains("Studio Copy"));
        assert!(Path::new(&cloned.user_data_dir).join("Default").join("Cookies").exists());
        assert!(!Path::new(&cloned.user_data_dir).join("Default").join("Cache").exists());
        assert_eq!(
            evaluate_bot_browser_permission(&db, "bot_koordinator", &cloned.id).unwrap(),
            "allow"
        );
        let mgr_dedup = BrowserCdpManager::new();
        let reused_clone = resolve_or_create_safe_clone_for_detected(&db, &mgr_dedup, &p_work_chrome).unwrap();
        assert_eq!(reused_clone.id, cloned.id);
        let reused_clone2 = resolve_or_create_safe_clone_for_detected(&db, &mgr_dedup, &p_work_chrome).unwrap();
        assert_eq!(reused_clone2.id, cloned.id);

        // Chrome 136+ default User Data refusal helper
        assert!(is_default_chromium_user_data_dir(&chrome_ud));
        assert!(!is_default_chromium_user_data_dir(Path::new(&cloned.user_data_dir)));
        assert!(format_chrome_136_cdp_refusal_message(&p_def.name).contains("Chrome 136+"));
    }

    #[tokio::test]
    async fn cdp_events_classify_console_cors_and_http_5xx_and_snapshot_fields() {
        let mgr = BrowserCdpManager::new();
        let mut req_meta = std::collections::HashMap::new();

        // Console error
        process_cdp_event(
            "Runtime.consoleAPICalled",
            &json!({
                "type": "error",
                "args": [{ "value": "Boom console failure" }],
                "stackTrace": { "callFrames": [{ "url": "http://127.0.0.1:8080/app.js" }] }
            }),
            &mgr.buffers,
            &mut req_meta,
        );

        // HTTP 500
        process_cdp_event(
            "Network.requestWillBeSent",
            &json!({ "requestId": "req1", "request": { "url": "http://127.0.0.1:8080/api/fail", "method": "POST" } }),
            &mgr.buffers,
            &mut req_meta,
        );
        process_cdp_event(
            "Network.responseReceived",
            &json!({ "requestId": "req1", "response": { "url": "http://127.0.0.1:8080/api/fail", "status": 502, "statusText": "Bad Gateway" } }),
            &mgr.buffers,
            &mut req_meta,
        );

        // CORS failure
        process_cdp_event(
            "Network.requestWillBeSent",
            &json!({ "requestId": "req2", "request": { "url": "http://127.0.0.1:9999/cors", "method": "GET" } }),
            &mgr.buffers,
            &mut req_meta,
        );
        process_cdp_event(
            "Network.loadingFailed",
            &json!({ "requestId": "req2", "errorText": "net::ERR_FAILED", "blockedReason": "cors" }),
            &mgr.buffers,
            &mut req_meta,
        );

        let snap = mgr.inspect_snapshot().await;
        assert_eq!(snap["connected"], false);
        assert_eq!(snap["console_errors"][0]["category"], "console");
        assert_eq!(snap["console_errors"][0]["message"], "Boom console failure");

        let nfs = snap["network_failures"].as_array().unwrap();
        assert_eq!(nfs.len(), 2);
        assert_eq!(nfs[0]["category"], "http_5xx");
        assert_eq!(nfs[0]["method"], "POST");
        assert_eq!(nfs[0]["status"], 502);
        assert_eq!(nfs[1]["category"], "cors");
        assert_eq!(nfs[1]["method"], "GET");

        mgr.clear_inspect_buffers();
        let cleared = mgr.inspect_snapshot().await;
        assert_eq!(cleared["console_errors"].as_array().unwrap().len(), 0);
        assert_eq!(cleared["network_failures"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn chrome_144_websocket_only_devtools_and_preferred_default_profile() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        // Preferred default profile prefers cloned Studio copy over empty prof_work
        let cloned_dir = dir.path().join("cloned_copy");
        std::fs::create_dir_all(cloned_dir.join("Default")).unwrap();
        std::fs::write(cloned_dir.join("Default").join("Preferences"), "{}").unwrap();
        {
            let conn = db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO browser_profiles(id, name, kind, user_data_dir, browser_family, profile_directory, is_detected, created_at, updated_at)
                 VALUES ('prof_clone_1', 'Work (Studio Copy)', 'custom', ?1, 'chrome', 'Default', 0, ?2, ?2)",
                params![cloned_dir.to_string_lossy().to_string(), now],
            )
            .unwrap();
        }
        let pref = resolve_preferred_default_profile(&db).unwrap();
        assert_eq!(pref.id, "prof_clone_1");

        // Mock Chrome 144 WebSocket-only DevToolsActivePort endpoint (HTTP 404 on /json/*, valid WS on /devtools/browser/abc)
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break; };
                tokio::spawn(async move {
                    let mut peek_buf = [0u8; 512];
                    let n = stream.peek(&mut peek_buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&peek_buf[..n]);
                    if !head.to_ascii_lowercase().contains("upgrade: websocket") {
                        let mut dummy = [0u8; 512];
                        let _ = stream.read(&mut dummy).await;
                        let _ = stream
                            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                        return;
                    }
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return; };
                    while let Some(Ok(Message::Text(txt))) = ws.next().await {
                        let Ok(req) = serde_json::from_str::<Value>(&txt) else { continue; };
                        let id = req["id"].as_u64().unwrap_or(1);
                        let method = req["method"].as_str().unwrap_or("");
                        let result = match method {
                            "Browser.getVersion" => json!({ "product": "Chrome/144.0" }),
                            "Target.getTargets" => json!({
                                "targetInfos": [{
                                    "targetId": "page_1",
                                    "type": "page",
                                    "title": "Example Live",
                                    "url": "https://example.com/"
                                }]
                            }),
                            "Target.attachToTarget" => json!({ "sessionId": "sid_99" }),
                            "Runtime.evaluate" => json!({
                                "result": {
                                    "value": {
                                        "source": "chrome_remote_debugging",
                                        "url": "https://example.com/",
                                        "title": "Example Live",
                                        "elements": []
                                    }
                                }
                            }),
                            _ => json!({}),
                        };
                        let _ = ws
                            .send(Message::Text(json!({ "id": id, "result": result }).to_string()))
                            .await;
                    }
                });
            }
        });

        assert!(probe_cdp_endpoint(port, Some("/devtools/browser/abc")).await);
        let (ws_url, cur_u, cur_t) =
            fetch_cdp_target_ws_with_fallback(port, Some("/devtools/browser/abc"))
                .await
                .unwrap();
        assert_eq!(ws_url, format!("ws://127.0.0.1:{port}/devtools/browser/abc#cdp_target=page_1"));
        assert_eq!(cur_u, "https://example.com/");
        assert_eq!(cur_t, "Example Live");

        let dom = inspect_dom_via_cdp(&ws_url, None, false, false).await.unwrap();
        assert_eq!(dom["source"], "chrome_remote_debugging");
        assert_eq!(dom["title"], "Example Live");
    }

    #[tokio::test]
    async fn stale_devtools_active_port_rejected_and_does_not_bias_default_profile() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        let closed_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let dead_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        let stale_dir = dir.path().join("Google").join("Chrome").join("User Data");
        std::fs::create_dir_all(stale_dir.join("Default")).unwrap();
        std::fs::write(stale_dir.join("Default").join("Preferences"), "{}").unwrap();
        std::fs::write(
            stale_dir.join("DevToolsActivePort"),
            format!("{dead_port}\n/devtools/browser/stale-guid\n"),
        )
        .unwrap();

        assert_ne!(quick_lock_status_sync(&stale_dir), "live_devtools_available");
        assert!(!check_cdp_port_alive(dead_port).await);
        assert!(!probe_cdp_endpoint(dead_port, Some("/devtools/browser/stale-guid")).await);

        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO browser_profiles(id, name, kind, user_data_dir, browser_family, profile_directory, is_detected, created_at, updated_at)
                 VALUES ('det_stale_1', 'Stale Chrome', 'detected', ?1, 'chrome', 'Default', 1, ?2, ?2)",
                params![stale_dir.to_string_lossy().to_string(), now],
            )
            .unwrap();
            let clone_dir = dir.path().join("clones").join("prof_clone");
            std::fs::create_dir_all(clone_dir.join("Default")).unwrap();
            std::fs::write(clone_dir.join("Default").join("Preferences"), "{}").unwrap();
            conn.execute(
                "INSERT INTO browser_profiles(id, name, kind, user_data_dir, browser_family, profile_directory, is_detected, created_at, updated_at)
                 VALUES ('prof_live_clone', 'Chrome (Studio Copy)', 'user_chrome_clone', ?1, 'chrome', 'Default', 0, ?2, ?2)",
                params![clone_dir.to_string_lossy().to_string(), now],
            )
            .unwrap();
        }

        let pref = resolve_preferred_default_profile(&db).unwrap();
        assert_eq!(
            pref.id, "prof_live_clone",
            "Stale DevToolsActivePort must never win preferred default selection over real Studio profile"
        );
    }

    #[test]
    fn full_cdp_key_mapping_never_falls_back_to_enter() {
        let enter = cdp_key_spec("Enter").unwrap();
        assert_eq!(enter.vk, 13);
        assert_eq!(enter.code, "Enter");

        let down = cdp_key_spec("ArrowDown").unwrap();
        assert_eq!(down.key, "ArrowDown");
        assert_eq!(down.code, "ArrowDown");
        assert_eq!(down.vk, 40);

        let f5 = cdp_key_spec("F5").unwrap();
        assert_eq!(f5.vk, 116);
        assert_eq!(f5.code, "F5");

        let letter_a = cdp_key_spec("a").unwrap();
        assert_eq!(letter_a.vk, 65);
        assert_eq!(letter_a.code, "KeyA");
        assert_eq!(letter_a.text.as_deref(), Some("a"));

        let chord = cdp_key_spec("Ctrl+Shift+R").unwrap();
        assert_eq!(chord.modifiers, 2 | 8);
        assert_eq!(chord.vk, 82);
        assert!(chord.text.is_none());

        assert!(
            cdp_key_spec("CompletelyBogusUnknownKey").is_err(),
            "Unknown multi-character key must return an Err instead of silently dispatching Enter (vk=13)"
        );
    }

    #[tokio::test]
    async fn persistent_cdp_multiplexer_reuses_single_ws_and_checks_domain_errors() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let ws_accept_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ws_count_srv = ws_accept_count.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break; };
                let cnt = ws_count_srv.clone();
                tokio::spawn(async move {
                    let mut peek_buf = [0u8; 256];
                    let n = stream.peek(&mut peek_buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&peek_buf[..n]);
                    if !head.to_ascii_lowercase().contains("upgrade: websocket") {
                        let mut dummy = [0u8; 256];
                        let _ = stream.read(&mut dummy).await;
                        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n").await;
                        return;
                    }
                    cnt.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { return; };
                    while let Some(Ok(Message::Text(txt))) = ws.next().await {
                        let Ok(req) = serde_json::from_str::<Value>(&txt) else { continue; };
                        let id = req["id"].as_u64().unwrap_or(1);
                        let method = req["method"].as_str().unwrap_or("");
                        let sid = req.get("sessionId").cloned();
                        let reply = if method == "Network.enable" {
                            json!({ "id": id, "error": { "code": -32000, "message": "Network disabled" } })
                        } else {
                            let res = match method {
                                "Target.getTargets" => json!({
                                    "targetInfos": [
                                        { "targetId": "t_old", "type": "page", "url": "about:blank", "title": "Blank" },
                                        { "targetId": "t_app", "type": "page", "url": "http://127.0.0.1:5173/dash", "title": "Dashboard", "attached": true }
                                    ]
                                }),
                                "Target.attachToTarget" => json!({ "sessionId": "sid_mux_1" }),
                                "Runtime.evaluate" => json!({ "result": { "value": { "url": "http://127.0.0.1:5173/dash", "title": "Dashboard" } } }),
                                _ => json!({}),
                            };
                            let mut obj = json!({ "id": id, "result": res });
                            if let Some(s) = sid {
                                obj["sessionId"] = s;
                            }
                            obj
                        };
                        let _ = ws.send(Message::Text(reply.to_string())).await;
                    }
                });
            }
        });

        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let prof_dir = dir.path().join("managed_prof");
        std::fs::create_dir_all(&prof_dir).unwrap();
        std::fs::write(
            prof_dir.join("DevToolsActivePort"),
            format!("{port}\n/devtools/browser/mux\n"),
        )
        .unwrap();

        let mgr = BrowserCdpManager::new();
        {
            let mut b = mgr.buffers.lock().unwrap();
            b.active_url = "https://live-navigated.local/page".into();
        }
        {
            let mut sg = mgr.session.lock().await;
            *sg = Some(ActiveCdpBrowserSession {
                profile_id: "prof_work".into(),
                source_profile_id: None,
                profile_dir: prof_dir.clone(),
                port,
                pid: 0,
                spawned_by_us: false,
                ws_url: format!("ws://127.0.0.1:{port}/devtools/browser/mux"),
                current_url: "https://stale-initial.local/".into(),
                current_title: "Old".into(),
                window_hwnd: None,
                side_by_side: false,
            });
        }

        let snap = mgr.inspect_snapshot().await;
        assert_eq!(snap["active_url"], "https://live-navigated.local/page");
        assert_eq!(snap["url"], "https://live-navigated.local/page");

        let cloned_prof = create_browser_profile(&db, "Mux Profile", Some("user_chrome_clone")).unwrap();
        let resolved = resolve_browser_run_profile_target(&db, &mgr, Some(&cloned_prof.id), None).await;
        // fallback when session matches
        let _ = resolved;
        let ws_before = ws_accept_count.load(std::sync::atomic::Ordering::SeqCst);
        let resolved = resolve_browser_run_profile_target(&db, &mgr, Some(&cloned_prof.id), Some(&prof_dir.to_string_lossy())).await;
        assert_eq!(
            resolved.cdp_url.as_deref(),
            Some(format!("ws://127.0.0.1:{port}/devtools/browser/mux").as_str())
        );

        let tabs = cdp_list_tabs(&mgr).await.unwrap();
        assert_eq!(tabs.len(), 2);
        let targets = [
            json!({ "targetId": "t_old", "type": "page", "url": "about:blank" }),
            json!({ "targetId": "t_app", "type": "page", "url": "http://127.0.0.1:5173/dash", "attached": true }),
        ];
        let picked = pick_best_target_from_infos(&targets, None, None).unwrap();
        assert_eq!(picked["targetId"], "t_app");

        let conn = mgr.ensure_conn(&format!("ws://127.0.0.1:{port}/devtools/browser/mux")).await.unwrap();
        let acked = conn.enable_target_domains("sid_mux_1").await;
        assert_eq!(acked, 3, "Network.enable error payload must not increment acked_domains!");
        let _ = cdp_eval_js(&mgr, "1+1").await.unwrap();
        let _ = cdp_eval_js(&mgr, "2+2").await.unwrap();
        let ws_after = ws_accept_count.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            ws_after - ws_before,
            1,
            "All multiplexed commands and tab queries must share ONE persistent WebSocket"
        );

        // Verify Console API non-string/object formatting & 1-time session permission grant
        let mgr2 = BrowserCdpManager::new();
        let mut req_meta2 = std::collections::HashMap::new();
        process_cdp_event(
            "Runtime.consoleAPICalled",
            &json!({
                "type": "error",
                "args": [
                    { "type": "string", "value": "HTTP" },
                    { "type": "number", "value": 500 },
                    { "type": "object", "preview": { "properties": [{ "name": "detail", "value": "fail" }] } }
                ],
                "stackTrace": { "callFrames": [{ "url": "http://127.0.0.1:1420/src/App.tsx", "lineNumber": 41 }] }
            }),
            &mgr2.buffers,
            &mut req_meta2,
        );
        let snap2 = mgr2.inspect_snapshot().await;
        let err_msg = snap2["console_errors"][0]["message"].as_str().unwrap_or("");
        assert!(err_msg.contains("500") && err_msg.contains("detail: fail"));
        assert_eq!(snap2["console_errors"][0]["url"], "http://127.0.0.1:1420/src/App.tsx:42");

        assert!(!mgr2.is_profile_session_allowed("det_123"));
        mgr2.allow_profile_for_session("det_123");
        assert!(mgr2.is_profile_session_allowed("det_123"));
    }

    #[test]
    fn studio_clone_reuses_case_insensitive_email_and_profile_directory() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let mgr = BrowserCdpManager::new();

        let clone_dir_email = dir.path().join("clone_email");
        let clone_dir_subdir = dir.path().join("clone_subdir");
        std::fs::create_dir_all(&clone_dir_email).unwrap();
        std::fs::create_dir_all(&clone_dir_subdir).unwrap();
        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO browser_profiles (id, name, kind, user_data_dir, browser_family, profile_directory, account_email, is_detected, created_at, updated_at)
                 VALUES ('prof_clone_email', 'Renamed Studio Copy', 'user_chrome_clone', ?1, 'chrome', 'Default', 'Kai.User@Gmail.com', 0, ?2, ?2)",
                params![clone_dir_email.to_string_lossy(), now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO browser_profiles (id, name, kind, user_data_dir, browser_family, profile_directory, account_email, is_detected, created_at, updated_at)
                 VALUES ('prof_clone_sub', 'Alt Copy', 'user_chrome_clone', ?1, 'chrome', 'Profile 3', NULL, 0, ?2, ?2)",
                params![clone_dir_subdir.to_string_lossy(), now],
            )
            .unwrap();
        }

        let detected_email = BrowserProfileRecord {
            id: "det_email".into(),
            name: "Personal Chrome".into(),
            kind: "detected".into(),
            user_data_dir: dir.path().join("orig_1").to_string_lossy().into_owned(),
            browser_family: Some("chrome".into()),
            profile_directory: Some("Profile 1".into()),
            account_email: Some("kai.user@gmail.com".into()),
            avatar_url: None,
            executable_path: None,
            last_url: None,
            is_detected: true,
            lock_status: None,
            last_detected_at: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        let resolved_email = resolve_or_create_safe_clone_for_detected(&db, &mgr, &detected_email).unwrap();
        assert_eq!(resolved_email.id, "prof_clone_email");

        let detected_subdir = BrowserProfileRecord {
            id: "det_subdir".into(),
            name: "Unnamed Profile 3".into(),
            kind: "detected".into(),
            user_data_dir: dir.path().join("orig_2").to_string_lossy().into_owned(),
            browser_family: Some("chrome".into()),
            profile_directory: Some("profile 3".into()),
            account_email: None,
            avatar_url: None,
            executable_path: None,
            last_url: None,
            is_detected: true,
            lock_status: None,
            last_detected_at: None,
            created_at: now.clone(),
            updated_at: now,
        };
        let resolved_subdir = resolve_or_create_safe_clone_for_detected(&db, &mgr, &detected_subdir).unwrap();
        assert_eq!(resolved_subdir.id, "prof_clone_sub");
    }

    #[test]
    fn scoped_cdp_network_requests_do_not_collide_across_tabs() {
        let buffers = Arc::new(Mutex::new(CdpTelemetryBuffers::default()));
        let mut req_meta = HashMap::new();
        process_cdp_event_scoped(
            Some("sid_tab_1"),
            "Network.requestWillBeSent",
            &json!({ "requestId": "req_1", "request": { "url": "https://tab1.local/api", "method": "GET" } }),
            &buffers,
            &mut req_meta,
        );
        process_cdp_event_scoped(
            Some("sid_tab_2"),
            "Network.requestWillBeSent",
            &json!({ "requestId": "req_1", "request": { "url": "https://tab2.local/api", "method": "POST" } }),
            &buffers,
            &mut req_meta,
        );
        process_cdp_event_scoped(
            Some("sid_tab_1"),
            "Network.loadingFailed",
            &json!({ "requestId": "req_1", "errorText": "net::ERR_FAILED" }),
            &buffers,
            &mut req_meta,
        );
        process_cdp_event_scoped(
            Some("sid_tab_2"),
            "Network.responseReceived",
            &json!({ "requestId": "req_1", "response": { "url": "https://tab2.local/api", "status": 500, "statusText": "Err" } }),
            &buffers,
            &mut req_meta,
        );
        let b = buffers.lock().unwrap();
        assert_eq!(b.network_failures.len(), 2);
        assert_eq!(b.network_failures[0].url, "https://tab1.local/api");
        assert_eq!(b.network_failures[0].method, "GET");
        assert_eq!(b.network_failures[1].url, "https://tab2.local/api");
        assert_eq!(b.network_failures[1].method, "POST");
    }

    #[test]
    fn narrowed_browser_classifier_allows_login_oauth_and_generic_submit_but_gates_payment_and_delete() {
        // Ordinary login / oauth / generic submit must NOT false-positive
        for (url, act, sel, txt) in [
            ("https://example.com/login", "open_url", "", ""),
            ("https://accounts.google.com/o/oauth2/auth", "click", "button[type=\"submit\"]", "Sign in"),
            ("https://github.com/login/oauth/authorize", "click", "button.btn-submit", "Continue"),
            ("https://example.com/search", "click", "button[type=\"submit\"]", "Submit"),
            ("https://example.com/form", "fill", "input[type=\"password\"]", ""),
        ] {
            let s = classify_browser_or_computer_action(&[url], act, sel, txt, false);
            assert!(
                !s.is_dangerous_external,
                "Expected non-dangerous for ({url}, {act}, {sel}, {txt}), got {s:?}"
            );
        }

        // Truly irreversible / financial / account-deletion / publish-deploy actions MUST stay dangerous
        for (url, act, sel, txt) in [
            ("https://stripe.example.com/checkout", "click", "button#pay_now", "Pay now"),
            ("https://shop.example.com/cart", "click", "#place-order", "Submit Order"),
            ("https://bank.example.com/wire", "click", "button", "Wire Transfer"),
            ("https://example.com/settings", "click", "button", "Delete Account"),
            ("https://github.com/org/repo/settings", "click", "button", "Delete Repository"),
            ("https://dashboard.example.com/deploy", "click", "button", "Deploy to Prod"),
            ("https://example.com/billing", "click", "#submit-payment", "Submit Payment"),
        ] {
            let s = classify_browser_or_computer_action(&[url], act, sel, txt, false);
            assert!(
                s.is_dangerous_external,
                "Expected dangerous for ({url}, {act}, {sel}, {txt}), got {s:?}"
            );
        }
    }

    #[test]
    fn parses_chrome_local_state_metadata_only_and_builds_clean_native_launch_args() {
        let dir = tempdir().unwrap();
        let ls_path = dir.path().join("Local State");
        // Includes dummy sensitive-looking keys to verify we ignore everything except profile.info_cache display metadata
        std::fs::write(
            &ls_path,
            json!({
                "os_crypt": { "encrypted_key": "DO_NOT_EXPOSE_DUMMY" },
                "profile": {
                    "info_cache": {
                        "Profile 2": {
                            "name": "Work",
                            "user_name": "work@company.test",
                            "gaia_name": "Kai Work",
                            "is_ephemeral": false
                        },
                        "Default": {
                            "name": "Personal",
                            "user_name": "kai@gmail.com",
                            "gaia_name": "Kai Main",
                            "is_ephemeral": false
                        },
                        "Guest Profile": {
                            "name": "Guest",
                            "is_ephemeral": true
                        },
                        "../bad": {
                            "name": "Traversal",
                            "is_ephemeral": false
                        }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let profiles = discover_chrome_profiles_metadata_from_path(&ls_path).unwrap();
        assert_eq!(profiles.len(), 2);
        assert_eq!(profiles[0].directory, "Default");
        assert_eq!(profiles[0].name, "Personal");
        assert_eq!(profiles[0].user_name.as_deref(), Some("kai@gmail.com"));
        assert_eq!(profiles[0].gaia_name.as_deref(), Some("Kai Main"));
        assert_eq!(profiles[0].display_label, "Kai Main");
        assert_eq!(profiles[1].directory, "Profile 2");
        assert_eq!(profiles[1].user_name.as_deref(), Some("work@company.test"));

        let matched = match_chrome_profile_metadata(&profiles, "work@company.test").unwrap();
        assert_eq!(matched.directory, "Profile 2");

        let serialized = serde_json::to_string(&profiles).unwrap();
        assert!(!serialized.contains("DO_NOT_EXPOSE_DUMMY"));
        assert!(!serialized.contains("os_crypt"));

        // Native launch args MUST NOT include --user-data-dir or --remote-debugging-port
        let args = build_native_chrome_launch_args("Profile 2", Some("https://github.com"));
        assert_eq!(args, vec!["--profile-directory=Profile 2", "https://github.com"]);
        assert!(args.iter().all(|a| !a.contains("--user-data-dir") && !a.contains("--remote-debugging-port")));

        // Open-Chrome guidance uses AvatarToolbarButton / Who's using Chrome?
        let open_normal = vec![OpenChromeWindowInfo {
            hwnd: 1234,
            pid: 5678,
            title: "GitHub - Google Chrome".into(),
            class_name: "Chrome_WidgetWin_1".into(),
            is_profile_picker: false,
        }];
        let guide = build_real_chrome_profile_guidance(Some(matched), &open_normal, Some("https://github.com"), &profiles);
        assert_eq!(guide["mode"], "real_chrome_open_profile_switch");
        assert_eq!(guide["chrome_running"], true);
        assert_eq!(guide["mouse_uia_steps"][1]["automation_id"], "AvatarToolbarButton");

        let open_picker = vec![OpenChromeWindowInfo {
            hwnd: 9999,
            pid: 5678,
            title: "Who's using Chrome?".into(),
            class_name: "Chrome_WidgetWin_1".into(),
            is_profile_picker: true,
        }];
        let picker_guide = build_real_chrome_profile_guidance(Some(matched), &open_picker, None, &profiles);
        assert_eq!(picker_guide["profile_picker_open"], true);
        assert_eq!(picker_guide["mouse_uia_steps"][1]["action"], "uia_click_profile_card");
    }

    #[tokio::test]
    async fn passive_native_devtools_status_does_not_dial_websocket() {
        use std::io::Write;
        let dir = tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let ws_path = "/devtools/browser/test-passive";
        let mut f = std::fs::File::create(dir.path().join("DevToolsActivePort")).unwrap();
        writeln!(f, "{port}").unwrap();
        writeln!(f, "{ws_path}").unwrap();
        drop(f);

        let roots = vec![("chrome".to_string(), dir.path().to_path_buf())];
        clear_passive_listener_cache();
        let status = get_native_devtools_status_passive_in_roots(&roots).await;
        assert_eq!(status["connected"], false);
        assert_eq!(status["available"], true);
        assert_eq!(status["requires_connect"], true);
        assert_eq!(status["port"], port);
        assert_eq!(status["browser_family"], "chrome");

        let lock_status = classify_lock_status_async(dir.path()).await;
        assert_eq!(lock_status, "live_devtools_available");

        // Zero-touch invariant: passive scan must NEVER open a TCP connection at all!
        match listener.accept() {
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            other => panic!("passive status must produce zero TCP accepts (WouldBlock), got: {other:?}"),
        }
    }

    #[tokio::test]
    async fn smart_connect_blocks_explicit_deny_and_session_cache_is_bot_scoped() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let mgr = BrowserCdpManager::new();
        let fake_prof_dir = dir.path().join("chrome_prof");
        std::fs::create_dir_all(&fake_prof_dir).unwrap();
        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO browser_profiles(id, name, kind, user_data_dir, browser_family, is_detected, created_at, updated_at)
                 VALUES ('prof_deny_test', 'DenyTest', 'chrome', ?1, 'chrome', 1, ?2, ?2)",
                params![fake_prof_dir.to_string_lossy().to_string(), now],
            )
            .unwrap();
        }
        // Session cache is scoped by (bot_id, profile_id)
        mgr.allow_profile_for_bot_session("bot_a", "prof_deny_test");
        assert!(mgr.is_profile_session_allowed_for_bot("bot_a", "prof_deny_test"));
        assert!(!mgr.is_profile_session_allowed_for_bot("bot_b", "prof_deny_test"));
        mgr.revoke_profile_session_allow("bot_a", "prof_deny_test");
        assert!(!mgr.is_profile_session_allowed_for_bot("bot_a", "prof_deny_test"));

        // Explicit deny blocks smart_connect_browser_for_bot even with grant_session_allow=true
        mgr.allow_profile_for_bot_session("direct_model", "prof_deny_test");
        set_bot_browser_permission(&db, "direct_model", "prof_deny_test", "deny", "user").unwrap();
        let blocked = smart_connect_browser_for_bot(
            &db,
            &mgr,
            Some("direct_model"),
            Some("prof_deny_test"),
            None,
            false,
            true,
        )
        .await
        .unwrap();
        assert_eq!(blocked["denied"], true);
        assert_eq!(blocked["connected"], false);
        assert_eq!(blocked["desired"], "deny");
        assert_eq!(blocked["effective"], "deny");
        assert_eq!(blocked["status"], "denied");
        assert!(!mgr.is_profile_session_allowed_for_bot("direct_model", "prof_deny_test"));
    }

    #[tokio::test]
    async fn rediscovery_preserves_allow_permission_and_ask_does_not_probe_devtools() {
        use std::io::Write;
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let mgr = BrowserCdpManager::new();
        let ud = dir.path().join("ChromeUserData");
        let def_dir = ud.join("Default");
        std::fs::create_dir_all(&def_dir).unwrap();
        std::fs::write(def_dir.join("Preferences"), r#"{"profile":{"name":"Work"}}"#).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut f = std::fs::File::create(ud.join("DevToolsActivePort")).unwrap();
        writeln!(f, "{port}").unwrap();
        writeln!(f, "/devtools/browser/test-no-probe").unwrap();
        drop(f);

        let roots = vec![BrowserDiscoveryRoot {
            family: "chrome".into(),
            user_data_dir: ud.clone(),
            executable_path: None,
        }];
        clear_passive_listener_cache();
        let first = discover_local_browser_profiles_in_roots(&db, &roots).await.unwrap();
        assert_eq!(first.len(), 1);
        let pid = first[0].id.clone();

        // Persist `allow` and verify re-discovery keeps exact profile ID and permission.
        set_bot_browser_permission(&db, "direct_model", &pid, "allow", "user").unwrap();
        let second = discover_local_browser_profiles_in_roots(&db, &roots).await.unwrap();
        assert_eq!(second[0].id, pid);
        assert_eq!(
            evaluate_bot_browser_permission(&db, "direct_model", &pid).unwrap(),
            "allow"
        );

        // Switching to `ask` must stop before any TCP/WS probe.
        set_bot_browser_permission(&db, "direct_model", &pid, "ask", "user").unwrap();
        let ask_res = smart_connect_browser_for_bot(
            &db,
            &mgr,
            Some("direct_model"),
            Some(&pid),
            None,
            false,
            false,
        )
        .await
        .unwrap();
        assert_eq!(ask_res["connected"], false);
        assert_eq!(ask_res["needs_session_permission"], true);

        match listener.accept() {
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
            other => panic!("rediscovery/ask must never dial DevTools TCP/WS, got: {other:?}"),
        }
    }
}
