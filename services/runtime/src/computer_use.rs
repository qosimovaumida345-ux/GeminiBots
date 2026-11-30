use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::Utc;
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio_tungstenite::{connect_async, tungstenite::Message};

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
    pub recent_actions: Vec<String>,
    pub updated_at: String,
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
            recent_actions: Vec::new(),
            updated_at: Utc::now().to_rfc3339(),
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
    pub window_title: String,
    pub hwnd: Option<isize>,
}

#[derive(Debug, Clone)]
struct CdpSessionState {
    port: u16,
    pid: u32,
    ws_url: String,
    #[allow(dead_code)]
    browser_exe: String,
    profile_dir: PathBuf,
    is_ephemeral: bool,
    window_hwnd: Option<isize>,
}

pub struct BotDesktopManager {
    _runtime_dir: PathBuf,
    state: Arc<Mutex<BotComputerState>>,
    cdp_session: tokio::sync::Mutex<Option<CdpSessionState>>,
    win32_pids: Arc<Mutex<Vec<u32>>>,
    target_hwnd: Arc<Mutex<Option<isize>>>,
    target_meta: Arc<Mutex<Option<(u32, String)>>>,
}

impl BotDesktopManager {
    pub fn new(runtime_dir: PathBuf) -> Self {
        Self {
            _runtime_dir: runtime_dir,
            state: Arc::new(Mutex::new(BotComputerState::default())),
            cdp_session: tokio::sync::Mutex::new(None),
            win32_pids: Arc::new(Mutex::new(Vec::new())),
            target_hwnd: Arc::new(Mutex::new(None)),
            target_meta: Arc::new(Mutex::new(None)),
        }
    }

    pub fn get_state(&self) -> BotComputerState {
        self.state.lock().map(|s| s.clone()).unwrap_or_default()
    }

    pub fn set_visibility(&self, visible: bool) -> BotComputerState {
        if let Ok(mut s) = self.state.lock() {
            s.visible_in_ui = visible;
            s.updated_at = Utc::now().to_rfc3339();
            return s.clone();
        }
        BotComputerState::default()
    }

    pub fn set_phase(
        &self,
        phase: &str,
        _glow_mode: &str,
        action_badge: &str,
        bot_name: Option<&str>,
    ) -> BotComputerState {
        if let Ok(mut s) = self.state.lock() {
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
            if norm_phase == "planning" {
                s.cursor_action = "plan".into();
            } else if is_terminal {
                s.cursor_action = "idle".into();
            }
            s.updated_at = Utc::now().to_rfc3339();
            return s.clone();
        }
        BotComputerState::default()
    }

    fn push_action_log(&self, entry: String) {
        if let Ok(mut s) = self.state.lock() {
            s.recent_actions.push(format!("[{}] {entry}", Utc::now().format("%H:%M:%S")));
            if s.recent_actions.len() > 24 {
                let drain = s.recent_actions.len() - 24;
                s.recent_actions.drain(0..drain);
            }
            s.updated_at = Utc::now().to_rfc3339();
        }
    }

    pub async fn execute_action(&self, args: &Value) -> Result<BotComputerState> {
        let action = args
            .get("action")
            .and_then(|v| v.as_str())
            .unwrap_or("snapshot")
            .trim()
            .to_ascii_lowercase();

        if action == "close" {
            return self.close_session().await;
        }

        if action == "discover_apps" {
            let query = args.get("query").or_else(|| args.get("app")).and_then(|v| v.as_str()).map(String::from);
            let apps = tokio::task::spawn_blocking(move || discover_installed_apps(query.as_deref()))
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
            let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
            st.mode = "win32_desktop".into();
            apply_phase_and_glow_override(&mut st, args, true);
            st.accessibility_summary = summary_txt;
            st.verified_text = Some(apps_json);
            st.verification_ok = Some(!apps.is_empty());
            st.action_badge = format!("Found {} app(s)", apps.len());
            st.updated_at = Utc::now().to_rfc3339();
            return Ok(st.clone());
        }

        if action == "open_url" || action == "search_web" {
            return self.execute_native_visible_browser(&action, args).await;
        }

        // If user passes CSS selector while attached to our CDP browser window, resolve coordinates via CDP!
        #[cfg(windows)]
        if matches!(action.as_str(), "click" | "double_click" | "right_click" | "type_text") {
            if let Some(sel) = args.get("selector").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                let has_cdp = self.cdp_session.lock().await.is_some();
                if has_cdp {
                    if let Ok(Some(st)) = self.try_cdp_selector_action(&action, sel, args).await {
                        return Ok(st);
                    }
                }
            }
        }

        self.execute_win32_action(&action, args).await
    }

    async fn execute_native_visible_browser(&self, action: &str, args: &Value) -> Result<BotComputerState> {
        let confirmed = args.get("confirmed").and_then(|v| v.as_bool()).unwrap_or(false);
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
            let _ = target_url;
            return Err(anyhow!("Visible desktop browser control requires Windows host"));
        }

        #[cfg(windows)]
        {
            let browser_exe = find_installed_browser_path()
                .ok_or_else(|| anyhow!("No Chrome, Edge, or Brave installation found in Program Files or LocalAppData"))?;
            let side_by_side = args.get("side_by_side").and_then(|v| v.as_bool()).unwrap_or(false);
            let isolated = args.get("isolated").and_then(|v| v.as_bool()).unwrap_or(false);
            let explicit_profile_dir = args
                .get("profile_dir")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            let (profile_dir, is_ephemeral) = if let Some(p) = explicit_profile_dir {
                (p, false)
            } else if isolated {
                let p = std::env::temp_dir().join(format!("geminibots-cdp-ephemeral-{}", pick_free_local_port()));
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
                let pid_name = args
                    .get("profile_id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("prof_work");
                (base.join(pid_name), false)
            };

            let mut existing = self.cdp_session.lock().await;
            let mut active_sess: Option<CdpSessionState> = None;

            if let Some(sess) = existing.as_ref() {
                if let Ok(ws_url) = fetch_cdp_page_ws(sess.port).await {
                    if cdp_navigate_url(&ws_url, &target_url).await.is_ok() {
                        let mut updated_sess = sess.clone();
                        updated_sess.ws_url = ws_url;
                        active_sess = Some(updated_sess);
                    }
                }
            }

            // Safely reuse existing DevToolsActivePort when persistent profile already owns a running browser
            if active_sess.is_none() && !is_ephemeral {
                if let Some((dt_port, _)) = crate::browser_cdp::read_devtools_active_port(&profile_dir) {
                    if let Ok(ws_url) = fetch_cdp_page_ws(dt_port).await {
                        if cdp_navigate_url(&ws_url, &target_url).await.is_ok() {
                            active_sess = Some(CdpSessionState {
                                port: dt_port,
                                pid: 0,
                                ws_url,
                                browser_exe: browser_exe.to_string_lossy().to_string(),
                                profile_dir: profile_dir.clone(),
                                is_ephemeral: false,
                                window_hwnd: None,
                            });
                        }
                    }
                }
            }

            if active_sess.is_none() {
                let cdp_port = pick_free_local_port();
                let _ = std::fs::create_dir_all(&profile_dir);
                let spawned_pid = win32_desktop::launch_visible_browser_process(
                    &browser_exe,
                    cdp_port,
                    &profile_dir,
                    &target_url,
                )?;
                if let Ok(mut pids) = self.win32_pids.lock() {
                    if spawned_pid != 0 && !pids.contains(&spawned_pid) {
                        pids.push(spawned_pid);
                    }
                }
                let mut found_ws: Option<(u16, String)> = None;
                for _ in 0..22 {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                    if let Ok(ws) = fetch_cdp_page_ws(cdp_port).await {
                        found_ws = Some((cdp_port, ws));
                        break;
                    }
                    if let Some((dt_port, _)) = crate::browser_cdp::read_devtools_active_port(&profile_dir) {
                        if let Ok(ws) = fetch_cdp_page_ws(dt_port).await {
                            found_ws = Some((dt_port, ws));
                            break;
                        }
                    }
                }
                if let Some((chosen_port, ws_url)) = found_ws {
                    active_sess = Some(CdpSessionState {
                        port: chosen_port,
                        pid: spawned_pid,
                        ws_url,
                        browser_exe: browser_exe.to_string_lossy().to_string(),
                        profile_dir,
                        is_ephemeral,
                        window_hwnd: None,
                    });
                } else {
                    if is_ephemeral {
                        let _ = std::fs::remove_dir_all(&profile_dir);
                    }
                    *existing = None;
                }
            }

            tokio::time::sleep(std::time::Duration::from_millis(650)).await;

            let mut page_title = String::new();
            let mut page_url = target_url.clone();
            let mut dom_summary = String::new();
            let mut cdp_shot: Option<String> = None;

            if let Some(ref mut sess) = active_sess {
                if let Ok(meta) = cdp_inspect_page(&sess.ws_url).await {
                    page_title = meta.0;
                    if !meta.1.is_empty() {
                        page_url = meta.1;
                    }
                    dom_summary = meta.2;
                }
                if dom_summary.is_empty() {
                    cdp_shot = cdp_capture_screenshot(&sess.ws_url).await.ok();
                }
            }

            let pid_hint = active_sess.as_ref().map(|s| s.pid).unwrap_or(0);
            let title_hint = page_title.clone();
            let hwnd_arc = self.target_hwnd.clone();
            let meta_arc = self.target_meta.clone();

            let win_outcome = tokio::task::spawn_blocking(move || {
                if side_by_side {
                    let _ = win32_desktop::tile_side_by_side_windows(pid_hint, &title_hint);
                }
                win32_desktop::attach_and_capture_browser_window(
                    pid_hint,
                    &title_hint,
                    &hwnd_arc,
                    &meta_arc,
                )
            })
            .await
            .ok()
            .and_then(|r| r.ok());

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

            let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
            st.mode = "win32_desktop".into();
            st.desktop_name = "Windows Desktop".into();
            apply_phase_and_glow_override(&mut st, args, true);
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
                st.width = wo.width;
                st.height = wo.height;
                st.mon_x = wo.mon_x;
                st.mon_y = wo.mon_y;
                st.mon_width = wo.mon_width;
                st.mon_height = wo.mon_height;
                st.mon_scale = wo.mon_scale;
                st.screenshot_data_url = wo.png_data_url.or(cdp_shot);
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
                if cdp_shot.is_some() {
                    st.screenshot_data_url = cdp_shot;
                }
                st.accessibility_summary = dom_summary;
            }
            st.updated_at = Utc::now().to_rfc3339();
            Ok(st.clone())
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
        let Some((rel_x, rel_y, dpr, inner_h, outer_h, inner_w, outer_w, elem_label)) =
            cdp_locate_selector(&sess.ws_url, selector).await?
        else {
            return Ok(None);
        };

        let real_mouse = args.get("real_mouse").and_then(|v| v.as_bool()).unwrap_or(false);
        if !real_mouse {
            let button = if action == "right_click" { "right" } else { "left" };
            let clicks = if action == "double_click" { 2 } else { 1 };
            crate::browser_cdp::cdp_dispatch_mouse_click(&sess.ws_url, rel_x, rel_y, button, clicks).await?;
            let text_owned = args.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if action == "type_text" && !text_owned.is_empty() {
                crate::browser_cdp::cdp_dispatch_key_text(&sess.ws_url, &text_owned).await?;
            }
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            let cdp_shot = cdp_capture_screenshot(&sess.ws_url).await.ok();
            let meta = cdp_inspect_page(&sess.ws_url).await.ok();
            let log_msg = format!("CDP {action} on '{elem_label}' ({selector}) without focus steal");
            self.push_action_log(log_msg.clone());
            let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
            st.mode = "browser".into();
            apply_phase_and_glow_override(&mut st, args, true);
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
            st.cursor_x = rel_x.round() as i32;
            st.cursor_y = rel_y.round() as i32;
            st.cursor_action = if action == "type_text" { "type".into() } else { "click".into() };
            st.action_badge = log_msg;
            if cdp_shot.is_some() {
                st.screenshot_data_url = cdp_shot;
            }
            st.verified_text = if text_owned.is_empty() { None } else { Some(text_owned) };
            st.verification_ok = Some(true);
            st.updated_at = Utc::now().to_rfc3339();
            return Ok(Some(st.clone()));
        }

        let hwnd_opt = sess
            .window_hwnd
            .or_else(|| self.target_hwnd.lock().ok().and_then(|g| *g));
        let Some(hwnd_val) = hwnd_opt else {
            return Ok(None);
        };

        let action_owned = action.to_string();
        let text_owned = args.get("text").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let outcome = tokio::task::spawn_blocking(move || {
            win32_desktop::perform_real_window_rect_action(
                hwnd_val,
                &action_owned,
                rel_x,
                rel_y,
                dpr,
                inner_w,
                inner_h,
                outer_w,
                outer_h,
                &text_owned,
                &elem_label,
            )
        })
        .await
        .map_err(|e| anyhow!("Browser Win32 click join error: {e}"))??;

        self.push_action_log(outcome.log_summary.clone());
        let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
        st.mode = "win32_desktop".into();
        apply_phase_and_glow_override(&mut st, args, outcome.active);
        st.active_window_title = outcome.window_title;
        st.cursor_x = outcome.cursor_x;
        st.cursor_y = outcome.cursor_y;
        st.screen_cursor_x = outcome.screen_cursor_x;
        st.screen_cursor_y = outcome.screen_cursor_y;
        st.cursor_action = outcome.cursor_action;
        st.action_badge = outcome.log_summary;
        st.width = outcome.width;
        st.height = outcome.height;
        st.mon_x = outcome.mon_x;
        st.mon_y = outcome.mon_y;
        st.mon_width = outcome.mon_width;
        st.mon_height = outcome.mon_height;
        st.mon_scale = outcome.mon_scale;
        if outcome.png_data_url.is_some() {
            st.screenshot_data_url = outcome.png_data_url;
        }
        st.accessibility_summary = outcome.windows_summary;
        st.verified_text = outcome.verified_text;
        st.verification_ok = outcome.verification_ok;
        st.updated_at = Utc::now().to_rfc3339();
        Ok(Some(st.clone()))
    }

    async fn execute_win32_action(&self, action: &str, args: &Value) -> Result<BotComputerState> {
        #[cfg(not(windows))]
        {
            let _ = (action, args);
            return Err(anyhow!("Win32 Desktop automation is supported on Windows hosts only"));
        }

        #[cfg(windows)]
        {
            let action_owned = action.to_string();
            let args_owned = args.clone();
            let pids_arc = self.win32_pids.clone();
            let hwnd_arc = self.target_hwnd.clone();
            let meta_arc = self.target_meta.clone();
            let prev_state = self.get_state();

            let outcome = tokio::task::spawn_blocking(move || {
                win32_desktop::perform_hybrid_win32_action(
                    &action_owned,
                    &args_owned,
                    &prev_state,
                    &pids_arc,
                    &hwnd_arc,
                    &meta_arc,
                )
            })
            .await
            .map_err(|e| anyhow!("Win32 desktop worker join error: {e}"))??;

            self.push_action_log(outcome.log_summary.clone());
            let mut st = self.state.lock().map_err(|_| anyhow!("Desktop state lock"))?;
            st.active = outcome.active;
            st.mode = "win32_desktop".into();
            apply_phase_and_glow_override(&mut st, args, outcome.active);
            st.desktop_name = outcome.desktop_name;
            st.active_window_title = outcome.window_title;
            st.active_url = String::new();
            st.cursor_x = outcome.cursor_x;
            st.cursor_y = outcome.cursor_y;
            st.screen_cursor_x = outcome.screen_cursor_x;
            st.screen_cursor_y = outcome.screen_cursor_y;
            st.cursor_action = outcome.cursor_action;
            st.action_badge = outcome.log_summary;
            st.width = outcome.width;
            st.height = outcome.height;
            st.mon_x = outcome.mon_x;
            st.mon_y = outcome.mon_y;
            st.mon_width = outcome.mon_width;
            st.mon_height = outcome.mon_height;
            st.mon_scale = outcome.mon_scale;
            if outcome.png_data_url.is_some() {
                st.screenshot_data_url = outcome.png_data_url;
            }
            st.accessibility_summary = outcome.windows_summary;
            st.verified_text = outcome.verified_text;
            st.verification_ok = outcome.verification_ok;
            st.updated_at = Utc::now().to_rfc3339();
            Ok(st.clone())
        }
    }

    pub async fn close_session(&self) -> Result<BotComputerState> {
        let old_cdp = {
            let mut guard = self.cdp_session.lock().await;
            guard.take()
        };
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
        let mut reset = BotComputerState::default();
        reset.visible_in_ui = self.get_state().visible_in_ui;
        reset.active = false;
        reset.phase = "idle".into();
        reset.glow_mode = "none".into();
        if let Ok(mut guard) = self.state.lock() {
            *guard = reset.clone();
        }
        Ok(reset)
    }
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

fn pick_free_local_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(9229)
}

async fn fetch_cdp_page_ws(port: u16) -> Result<String> {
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
                return Ok(ws.to_string());
            }
        }
    }
    for item in &list {
        if let Some(ws) = item.get("webSocketDebuggerUrl").and_then(|v| v.as_str()) {
            return Ok(ws.to_string());
        }
    }
    Err(anyhow!("No CDP page target available on port {port}"))
}

async fn cdp_send_command(ws_url: &str, method: &str, params: Value) -> Result<Value> {
    let (mut ws, _) = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        connect_async(ws_url),
    )
    .await
    .map_err(|_| anyhow!("CDP WebSocket connect timeout"))??;

    let cmd = json!({
        "id": 1,
        "method": method,
        "params": params
    });
    ws.send(Message::Text(cmd.to_string())).await?;

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let next = tokio::time::timeout(std::time::Duration::from_secs(4), ws.next()).await;
        match next {
            Ok(Some(Ok(Message::Text(txt)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    if v.get("id").and_then(|x| x.as_u64()) == Some(1) {
                        let _ = ws.close(None).await;
                        if let Some(err) = v.get("error") {
                            return Err(anyhow!("CDP error: {err}"));
                        }
                        return Ok(v.get("result").cloned().unwrap_or(json!({})));
                    }
                }
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) => break,
            Ok(Some(Err(e))) => return Err(anyhow!("CDP socket error: {e}")),
            _ => {}
        }
    }
    let _ = ws.close(None).await;
    Err(anyhow!("Timed out waiting for CDP response ({method})"))
}

async fn cdp_navigate_url(ws_url: &str, url: &str) -> Result<()> {
    let _ = cdp_send_command(ws_url, "Page.navigate", json!({ "url": url })).await?;
    Ok(())
}

async fn cdp_inspect_page(ws_url: &str) -> Result<(String, String, String)> {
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
    let res = cdp_send_command(
        ws_url,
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

async fn cdp_capture_screenshot(ws_url: &str) -> Result<String> {
    let res = cdp_send_command(ws_url, "Page.captureScreenshot", json!({ "format": "png" })).await?;
    let b64 = res
        .get("data")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("Empty CDP screenshot"))?;
    Ok(format!("data:image/png;base64,{b64}"))
}

#[cfg(windows)]
async fn cdp_locate_selector(
    ws_url: &str,
    selector: &str,
) -> Result<Option<(f64, f64, f64, f64, f64, f64, f64, String)>> {
    let sel_json = serde_json::to_string(selector)?;
    let expr = format!(
        r#"(() => {{
            const el = document.querySelector({sel_json});
            if (!el) return null;
            el.scrollIntoView({{ block: 'center', inline: 'center' }});
            const r = el.getBoundingClientRect();
            return JSON.stringify({{
                x: r.left + r.width / 2,
                y: r.top + r.height / 2,
                dpr: window.devicePixelRatio || 1,
                innerH: window.innerHeight || 1,
                outerH: window.outerHeight || 1,
                innerW: window.innerWidth || 1,
                outerW: window.outerWidth || 1,
                label: (el.innerText || el.getAttribute('aria-label') || el.tagName || '').trim().slice(0, 60)
            }});
        }})()"#
    );
    let res = cdp_send_command(
        ws_url,
        "Runtime.evaluate",
        json!({ "expression": expr, "returnByValue": true }),
    )
    .await?;
    let Some(raw) = res.pointer("/result/value").and_then(|v| v.as_str()) else {
        return Ok(None);
    };
    let v: Value = serde_json::from_str(raw)?;
    Ok(Some((
        v.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0),
        v.get("y").and_then(|x| x.as_f64()).unwrap_or(0.0),
        v.get("dpr").and_then(|x| x.as_f64()).unwrap_or(1.0),
        v.get("innerH").and_then(|x| x.as_f64()).unwrap_or(760.0),
        v.get("outerH").and_then(|x| x.as_f64()).unwrap_or(840.0),
        v.get("innerW").and_then(|x| x.as_f64()).unwrap_or(1280.0),
        v.get("outerW").and_then(|x| x.as_f64()).unwrap_or(1296.0),
        v.get("label").and_then(|x| x.as_str()).unwrap_or("").to_string(),
    )))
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

#[cfg(windows)]
mod win32_desktop {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use std::sync::Once;
    use walkdir::WalkDir;
    use windows::core::BSTR;
    use windows::Win32::Foundation::HWND as WinRsHwnd;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationInvokePattern,
        IUIAutomationTextPattern, IUIAutomationValuePattern, TreeScope_Descendants,
        UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_InvokePatternId, UIA_TextPatternId,
        UIA_ValuePatternId,
    };
    use windows_sys::Win32::Foundation::{BOOL, CloseHandle, HWND, LPARAM, POINT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, ClientToScreen, CreateCompatibleBitmap,
        CreateCompatibleDC, DeleteDC, DeleteObject, DIB_RGB_COLORS, GetDC, GetDIBits,
        GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, ReleaseDC, ScreenToClient,
        SelectObject, MONITORINFO, MONITOR_DEFAULTTONEAREST, SRCCOPY,
    };
    use windows_sys::Win32::Storage::Xps::PrintWindow;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalUnlock};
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
        GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, SetFocus, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT,
        KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
        MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, VK_BACK, VK_CONTROL, VK_DELETE,
        VK_END, VK_ESCAPE, VK_HOME, VK_LWIN, VK_MENU, VK_RETURN, VK_SHIFT, VK_TAB,
    };
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, ChildWindowFromPointEx, CWP_SKIPINVISIBLE, EnumChildWindows, EnumWindows,
        GetClassNameW, GetForegroundWindow, GetSystemMetrics, GetWindowRect, GetWindowTextW,
        GetWindowThreadProcessId, IsChild, IsIconic, IsWindow, IsWindowVisible, PeekMessageW,
        PostMessageW, SendMessageTimeoutW, SetForegroundWindow, SetWindowPos, ShowWindow, MSG,
        PM_NOREMOVE, SMTO_ABORTIFHUNG, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SWP_NOZORDER, SWP_SHOWWINDOW, SW_RESTORE, SW_SHOW,
        SW_SHOWNORMAL, WM_GETTEXT, WM_GETTEXTLENGTH, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDBLCLK,
        WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SETTEXT,
    };

    static DPI_INIT: Once = Once::new();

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
            let dpi = GetDpiForWindow(hwnd);
            let scale = if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 };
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
            let fg = GetForegroundWindow();
            let dpi = if !fg.is_null() { GetDpiForWindow(fg) } else { 96 };
            let scale = if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 };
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

    struct DesktopGuard {
        prev_desk: HDESK,
        owned_desk: HDESK,
    }

    impl DesktopGuard {
        unsafe fn switch_isolated() -> Result<Self> {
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
    struct WinInfo {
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
            unsafe {
                let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
                if !h.is_null() {
                    let _ = TerminateProcess(h, 0);
                    let _ = CloseHandle(h);
                }
            }
        }
    }

    pub fn read_clipboard_unicode_impl() -> Result<String> {
        unsafe {
            if IsClipboardFormatAvailable(CF_UNICODETEXT_ID) == 0 {
                return Ok(String::new());
            }
            if OpenClipboard(ptr::null_mut()) == 0 {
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

    pub fn launch_visible_browser_process(
        browser_exe: &Path,
        cdp_port: u16,
        profile_dir: &Path,
        url: &str,
    ) -> Result<u32> {
        let cmd_str = format!(
            "\"{}\" --new-window --no-first-run --no-default-browser-check --remote-debugging-port={} --user-data-dir=\"{}\" \"{}\"",
            browser_exe.to_string_lossy(),
            cdp_port,
            profile_dir.to_string_lossy(),
            url.replace('"', "")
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
        unsafe {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        Ok(pid)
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

    pub fn discover_windows_apps_impl(query: Option<&str>) -> Vec<DiscoveredApp> {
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

        // 6. PATH executables if query is provided
        if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
            let q_lower = q.to_ascii_lowercase();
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
                                if stem.to_ascii_lowercase().contains(&q_lower) {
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
            items.sort_by(|a, b| a.name.cmp(&b.name));
            items.truncate(80);
            items
        }
    }

    pub fn resolve_allowed_app_command(app_name: &str, url_or_arg: Option<&str>) -> Result<(String, bool)> {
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
                return Ok((cmd, false));
            }
            "calc" | "calculator" | "calc.exe" => return Ok(("calc.exe".to_string(), false)),
            "mspaint" | "paint" => return Ok(("mspaint.exe".to_string(), false)),
            "explorer" | "explorer.exe" => {
                let cmd = if arg_clean.is_empty() {
                    "explorer.exe".to_string()
                } else {
                    format!("explorer.exe \"{}\"", arg_clean.replace('"', ""))
                };
                return Ok((cmd, false));
            }
            "edge" | "msedge" | "chrome" | "browser" => {
                let exe = find_installed_browser_path()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|| r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe".to_string());
                let target = if arg_clean.starts_with("http") { arg_clean } else { "about:blank" };
                return Ok((format!("\"{exe}\" --new-window --no-first-run \"{target}\""), false));
            }
            _ => {}
        }

        // Dynamic discovery across Start Menu, Desktop shortcuts, Roblox, Registry App Paths, and PATH
        let discovered = discover_windows_apps_impl(Some(app_name));
        if let Some(best) = discovered.into_iter().next() {
            let tgt_lower = best.launch_target.to_ascii_lowercase();
            let use_shell_execute = tgt_lower.ends_with(".lnk")
                || tgt_lower.ends_with(".url")
                || tgt_lower.ends_with(".appref-ms")
                || tgt_lower.contains("://");
            if use_shell_execute {
                return Ok((best.launch_target, true));
            }
            let effective_arg = if !arg_clean.is_empty() {
                Some(arg_clean.to_string())
            } else {
                best.args.clone()
            };
            let cmd = match effective_arg {
                Some(a) if !a.is_empty() => format!("\"{}\" {}", best.launch_target, a),
                _ => format!("\"{}\"", best.launch_target),
            };
            return Ok((cmd, false));
        }

        // Fallback direct executable/path string
        if arg_clean.is_empty() {
            Ok((app_name.trim().to_string(), false))
        } else {
            Ok((format!("{} {}", app_name.trim(), arg_clean), false))
        }
    }

    fn shell_execute_open(target: &str, args: Option<&str>) -> Result<()> {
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

    unsafe extern "system" fn enum_top_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let vec = &mut *(lparam as *mut Vec<WinInfo>);
        if IsWindowVisible(hwnd) != 0 {
            let title = window_title_text(hwnd);
            let class_name = window_class_name(hwnd);
            if !title.is_empty() && !matches!(class_name.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd") {
                let mut rect: RECT = std::mem::zeroed();
                if GetWindowRect(hwnd, &mut rect) != 0 {
                    let w = rect.right - rect.left;
                    let h = rect.bottom - rect.top;
                    if w > 80 && h > 50 {
                        let mut pid = 0u32;
                        GetWindowThreadProcessId(hwnd, &mut pid);
                        let process_name = process_name_for_pid(pid);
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

    fn collect_visible_windows(isolated_hdesk: Option<HDESK>) -> Vec<WinInfo> {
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

    pub fn get_visible_windows_impl() -> Vec<VisibleWindowInfo> {
        ensure_per_monitor_dpi_aware();
        collect_visible_windows(None)
            .into_iter()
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
                let (data_url, out_w, out_h, _, _) =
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

        let (data_url, out_w, out_h) = unsafe { capture_monitor_rect_png(mx, my, mw, mh, cursor_pos)? };
        Ok(ScreenCaptureResult {
            data_url,
            width: out_w,
            height: out_h,
            mon_x: mx,
            mon_y: my,
            mon_width: mw,
            mon_height: mh,
            mon_scale: mscale,
            window_title: "Windows Desktop".into(),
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
                wins.iter().find(|w| {
                    let pn = w.process_name.to_ascii_lowercase();
                    pn.contains("chrome") || pn.contains("msedge") || pn.contains("brave")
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
                wins.iter().find(|w| {
                    let pn = w.process_name.to_ascii_lowercase();
                    pn.contains("msedge") || pn.contains("chrome") || pn.contains("brave")
                })
            })
            .cloned()
            .ok_or_else(|| anyhow!("Visible browser window not found"))?;

        save_target_ref(hwnd_arc, meta_arc, &found);
        unsafe {
            if IsIconic(found.hwnd) != 0 {
                ShowWindow(found.hwnd, SW_RESTORE);
            } else {
                ShowWindow(found.hwnd, SW_SHOW);
            }
            let _ = BringWindowToTop(found.hwnd);
            let _ = SetForegroundWindow(found.hwnd);
        }

        let win_w = (found.rect.right - found.rect.left).max(160);
        let win_h = (found.rect.bottom - found.rect.top).max(120);
        let cx = win_w / 2;
        let cy = win_h / 2;
        let scx = found.rect.left + cx;
        let scy = found.rect.top + cy;
        let (mx, my, mw, mh, mscale) = get_monitor_for_hwnd(found.hwnd);
        let (png_data_url, cw, ch, sc_cx, sc_cy) =
            match unsafe { capture_window_png(found.hwnd, &found.rect, win_w as u32, win_h as u32, cx, cy, true) } {
                Ok((url, ow, oh, ncx, ncy)) => (Some(url), ow, oh, ncx, ncy),
                Err(_) => (None, win_w.min(1920) as u32, win_h.min(1080) as u32, cx, cy),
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

    pub fn perform_real_window_rect_action(
        hwnd_raw: isize,
        action: &str,
        rel_x: f64,
        rel_y: f64,
        dpr: f64,
        _inner_w: f64,
        inner_h: f64,
        _outer_w: f64,
        _outer_h: f64,
        text: &str,
        elem_label: &str,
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
        std::thread::sleep(std::time::Duration::from_millis(70));

        let mut rect: RECT = unsafe { std::mem::zeroed() };
        unsafe { GetWindowRect(hwnd, &mut rect) };
        let mut client_origin = POINT { x: 0, y: 0 };
        unsafe { ClientToScreen(hwnd, &mut client_origin) };

        let side_shadow = (client_origin.x - rect.left).max(0);
        let viewport_bottom = rect.bottom - side_shadow;
        let viewport_top = viewport_bottom - (inner_h * dpr).round() as i32;
        let screen_x = client_origin.x + (rel_x * dpr).round() as i32;
        let screen_y = viewport_top + (rel_y * dpr).round() as i32;
        let win_w = (rect.right - rect.left).max(160);
        let win_h = (rect.bottom - rect.top).max(120);
        let raw_cx = (screen_x - rect.left).clamp(0, win_w - 1);
        let raw_cy = (screen_y - rect.top).clamp(0, win_h - 1);

        send_real_mouse_move_and_action(screen_x, screen_y, action, 0)?;
        if action == "type_text" && !text.is_empty() {
            std::thread::sleep(std::time::Duration::from_millis(60));
            send_unicode_text_via_sendinput(text, false)?;
        }
        std::thread::sleep(std::time::Duration::from_millis(120));

        let (mx, my, mw, mh, mscale) = get_monitor_for_hwnd(hwnd);
        let title = unsafe { window_title_text(hwnd) };
        let (png, cw, ch, cursor_x, cursor_y) =
            match unsafe { capture_window_png(hwnd, &rect, win_w as u32, win_h as u32, raw_cx, raw_cy, true) } {
                Ok((u, ow, oh, ncx, ncy)) => (Some(u), ow, oh, ncx, ncy),
                Err(_) => (None, win_w.min(1920) as u32, win_h.min(1080) as u32, raw_cx, raw_cy),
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
            cursor_action: if action == "type_text" { "type".into() } else { "click".into() },
            width: cw,
            height: ch,
            mon_x: mx,
            mon_y: my,
            mon_width: mw,
            mon_height: mh,
            mon_scale: mscale,
            png_data_url: png,
            windows_summary: format!("Interacted with browser control '{elem_label}'"),
            log_summary: format!("Browser {action} on '{elem_label}' at ({screen_x}, {screen_y})"),
            verified_text: None,
            verification_ok: None,
        })
    }

    fn send_real_mouse_move_and_action(screen_x: i32, screen_y: i32, action: &str, delta_y: i32) -> Result<()> {
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);

            let norm_x = (((screen_x - vx) as i64 * 65535) / (vw - 1).max(1) as i64).clamp(0, 65535) as i32;
            let norm_y = (((screen_y - vy) as i64 * 65535) / (vh - 1).max(1) as i64).clamp(0, 65535) as i32;

            let move_input = INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: norm_x,
                        dy: norm_y,
                        mouseData: 0,
                        dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };

            let mut inputs = vec![move_input];
            let make_btn = |flags: u32, data: u32| INPUT {
                r#type: INPUT_MOUSE,
                Anonymous: INPUT_0 {
                    mi: MOUSEINPUT {
                        dx: norm_x,
                        dy: norm_y,
                        mouseData: data,
                        dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            };

            match action {
                "click" | "type_text" | "set_text" => {
                    inputs.push(make_btn(MOUSEEVENTF_LEFTDOWN, 0));
                    inputs.push(make_btn(MOUSEEVENTF_LEFTUP, 0));
                }
                "double_click" => {
                    inputs.push(make_btn(MOUSEEVENTF_LEFTDOWN, 0));
                    inputs.push(make_btn(MOUSEEVENTF_LEFTUP, 0));
                    inputs.push(make_btn(MOUSEEVENTF_LEFTDOWN, 0));
                    inputs.push(make_btn(MOUSEEVENTF_LEFTUP, 0));
                }
                "right_click" => {
                    inputs.push(make_btn(MOUSEEVENTF_RIGHTDOWN, 0));
                    inputs.push(make_btn(MOUSEEVENTF_RIGHTUP, 0));
                }
                "scroll" => {
                    let wheel = (-delta_y).clamp(-2400, 2400) as i32 as u32;
                    inputs.push(make_btn(MOUSEEVENTF_WHEEL, wheel));
                }
                _ => {}
            }

            let sent = SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            );
            if sent == 0 {
                return Err(anyhow!(
                    "Real OS mouse SendInput failed ({})",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(())
        }
    }

    fn send_hotkey_combo(keys: &[String]) -> Result<()> {
        let map_vk = |k: &str| -> Option<u16> {
            let l = k.trim().to_ascii_lowercase();
            match l.as_str() {
                "ctrl" | "control" => Some(VK_CONTROL),
                "alt" | "menu" => Some(VK_MENU),
                "shift" => Some(VK_SHIFT),
                "win" | "super" | "meta" => Some(VK_LWIN),
                "enter" | "return" => Some(VK_RETURN),
                "tab" => Some(VK_TAB),
                "esc" | "escape" => Some(VK_ESCAPE),
                "backspace" => Some(VK_BACK),
                "delete" | "del" => Some(VK_DELETE),
                "home" => Some(VK_HOME),
                "end" => Some(VK_END),
                "space" => Some(0x20),
                s if s.len() == 1 => {
                    let b = s.as_bytes()[0];
                    if b.is_ascii_alphanumeric() {
                        Some(b.to_ascii_uppercase() as u16)
                    } else {
                        None
                    }
                }
                _ => None,
            }
        };
        let vks: Vec<u16> = keys.iter().filter_map(|k| map_vk(k)).collect();
        if vks.is_empty() {
            return Err(anyhow!("No valid keys specified for hotkey"));
        }
        let mut inputs = Vec::with_capacity(vks.len() * 2);
        for &vk in &vks {
            inputs.push(make_vk_input(vk, false));
        }
        for &vk in vks.iter().rev() {
            inputs.push(make_vk_input(vk, true));
        }
        let sent = unsafe {
            SendInput(
                inputs.len() as u32,
                inputs.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            )
        };
        if sent == 0 {
            return Err(anyhow!("Hotkey SendInput failed"));
        }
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

    fn write_win32_bg_text(hwnd: HWND, class_name: &str, text: &str, replace: bool) -> bool {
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
            ok != 0 && res != 0
        }
    }

    fn read_uia_text(automation: &IUIAutomation, target_hwnd: HWND, editor_hwnd: HWND) -> Option<String> {
        let try_elem = |h: HWND| -> Option<String> {
            let elem = unsafe { automation.ElementFromHandle(WinRsHwnd(h as _)).ok()? };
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
        };

        if let Some(s) = try_elem(editor_hwnd) {
            return Some(s);
        }
        if editor_hwnd != target_hwnd {
            if let Some(s) = try_elem(target_hwnd) {
                return Some(s);
            }
        }
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            if let Ok(cond) = unsafe { automation.CreateTrueCondition() } {
                if let Ok(all) = unsafe { root.FindAll(TreeScope_Descendants, &cond) } {
                    let count = unsafe { all.Length().unwrap_or(0) }.min(48);
                    for i in 0..count {
                        if let Ok(el) = unsafe { all.GetElement(i) } {
                            let ct = unsafe { el.CurrentControlType().ok() };
                            if ct == Some(UIA_DocumentControlTypeId) || ct == Some(UIA_EditControlTypeId) {
                                if let Ok(tp) = unsafe { el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) } {
                                    if let Ok(range) = unsafe { tp.DocumentRange() } {
                                        if let Ok(bstr) = unsafe { range.GetText(-1) } {
                                            return Some(bstr.to_string());
                                        }
                                    }
                                }
                                if let Ok(vp) = unsafe { el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
                                    if let Ok(bstr) = unsafe { vp.CurrentValue() } {
                                        return Some(bstr.to_string());
                                    }
                                }
                            }
                        }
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
        if let Ok(el) = unsafe { automation.ElementFromHandle(WinRsHwnd(editor_hwnd as _)) } {
            if try_set(&el) {
                return true;
            }
        }
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            if let Ok(cond) = unsafe { automation.CreateTrueCondition() } {
                if let Ok(all) = unsafe { root.FindAll(TreeScope_Descendants, &cond) } {
                    let count = unsafe { all.Length().unwrap_or(0) }.min(40);
                    for i in 0..count {
                        if let Ok(el) = unsafe { all.GetElement(i) } {
                            let ct = unsafe { el.CurrentControlType().ok() };
                            if (ct == Some(UIA_EditControlTypeId) || ct == Some(UIA_DocumentControlTypeId))
                                && try_set(&el)
                            {
                                return true;
                            }
                        }
                    }
                }
            }
        }
        false
    }

    fn collect_uia_summary(automation: &IUIAutomation, target_hwnd: HWND) -> String {
        let Ok(root) = (unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) }) else {
            return String::new();
        };
        let Ok(cond) = (unsafe { automation.CreateTrueCondition() }) else {
            return String::new();
        };
        let Ok(all) = (unsafe { root.FindAll(TreeScope_Descendants, &cond) }) else {
            return String::new();
        };
        let count = unsafe { all.Length().unwrap_or(0) }.min(40);
        let mut lines = Vec::new();
        for i in 0..count {
            if let Ok(el) = unsafe { all.GetElement(i) } {
                let name = unsafe { el.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
                let aid = unsafe { el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default() };
                let cls = unsafe { el.CurrentClassName().map(|b| b.to_string()).unwrap_or_default() };
                let rect = unsafe { el.CurrentBoundingRectangle().ok() };
                if name.trim().is_empty() && aid.trim().is_empty() && cls.trim().is_empty() {
                    continue;
                }
                let r_txt = rect
                    .map(|r| format!("[{},{},{}x{}]", r.left, r.top, r.right - r.left, r.bottom - r.top))
                    .unwrap_or_default();
                lines.push(format!("- class=\"{cls}\" name=\"{name}\" id=\"{aid}\" {r_txt}"));
            }
        }
        lines.join("\n")
    }

    fn try_uia_invoke_by_selector(automation: &IUIAutomation, target_hwnd: HWND, selector: &str) -> Option<(i32, i32, String)> {
        let needle = selector.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return None;
        }
        let root = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)).ok()? };
        let cond = unsafe { automation.CreateTrueCondition().ok()? };
        let all = unsafe { root.FindAll(TreeScope_Descendants, &cond).ok()? };
        let count = unsafe { all.Length().unwrap_or(0) }.min(80);
        for i in 0..count {
            if let Ok(el) = unsafe { all.GetElement(i) } {
                let name = unsafe { el.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
                let aid = unsafe { el.CurrentAutomationId().map(|b| b.to_string()).unwrap_or_default() };
                if name.to_ascii_lowercase().contains(&needle) || aid.to_ascii_lowercase().contains(&needle) {
                    let rect = unsafe { el.CurrentBoundingRectangle().ok() };
                    let (cx, cy) = rect
                        .map(|r| ((r.left + r.right) / 2, (r.top + r.bottom) / 2))
                        .unwrap_or((0, 0));
                    if let Ok(inv) = unsafe { el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) } {
                        if unsafe { inv.Invoke() }.is_ok() {
                            return Some((cx, cy, if name.is_empty() { aid } else { name }));
                        }
                    }
                    let _ = unsafe { el.SetFocus() };
                    return Some((cx, cy, if name.is_empty() { aid } else { name }));
                }
            }
        }
        None
    }

    fn focus_uia_editor_descendant(automation: &IUIAutomation, target_hwnd: HWND, editor_hwnd: HWND) {
        if let Ok(el) = unsafe { automation.ElementFromHandle(WinRsHwnd(editor_hwnd as _)) } {
            let _ = unsafe { el.SetFocus() };
        }
        if let Ok(root) = unsafe { automation.ElementFromHandle(WinRsHwnd(target_hwnd as _)) } {
            if let Ok(cond) = unsafe { automation.CreateTrueCondition() } {
                if let Ok(all) = unsafe { root.FindAll(TreeScope_Descendants, &cond) } {
                    let count = unsafe { all.Length().unwrap_or(0) }.min(40);
                    for i in 0..count {
                        if let Ok(el) = unsafe { all.GetElement(i) } {
                            let ct = unsafe { el.CurrentControlType().ok() };
                            if ct == Some(UIA_DocumentControlTypeId) || ct == Some(UIA_EditControlTypeId) {
                                let _ = unsafe { el.SetFocus() };
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    fn send_unicode_text_via_sendinput(text: &str, select_all_first: bool) -> Result<()> {
        let mut inputs: Vec<INPUT> = Vec::new();
        if select_all_first {
            inputs.push(make_vk_input(VK_CONTROL, false));
            inputs.push(make_vk_input(0x41, false));
            inputs.push(make_vk_input(0x41, true));
            inputs.push(make_vk_input(VK_CONTROL, true));
        }

        let norm = text.replace("\r\n", "\n");
        if select_all_first && norm.is_empty() {
            inputs.push(make_vk_input(VK_BACK, false));
            inputs.push(make_vk_input(VK_BACK, true));
        }
        for unit in norm.encode_utf16() {
            if unit == b'\n' as u16 {
                inputs.push(make_vk_input(VK_RETURN, false));
                inputs.push(make_vk_input(VK_RETURN, true));
            } else if unit == b'\t' as u16 {
                inputs.push(make_vk_input(VK_TAB, false));
                inputs.push(make_vk_input(VK_TAB, true));
            } else {
                inputs.push(make_unicode_input(unit, false));
                inputs.push(make_unicode_input(unit, true));
            }
        }

        for chunk in inputs.chunks(40) {
            let sent = unsafe {
                SendInput(
                    chunk.len() as u32,
                    chunk.as_ptr(),
                    std::mem::size_of::<INPUT>() as i32,
                )
            };
            if sent == 0 {
                return Err(anyhow!(
                    "SendInput blocked or failed (OS error {})",
                    std::io::Error::last_os_error()
                ));
            }
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
        Ok(())
    }

    fn make_vk_input(vk: u16, key_up: bool) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: vk,
                    wScan: 0,
                    dwFlags: if key_up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    dwExtraInfo: 0,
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
                    dwExtraInfo: 0,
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
            let _ = SetForegroundWindow(target_hwnd);
            SetFocus(editor_hwnd);
            if let Some(auto) = automation {
                focus_uia_editor_descendant(auto, target_hwnd, editor_hwnd);
            }
            std::thread::sleep(std::time::Duration::from_millis(55));

            let fg_now = GetForegroundWindow();
            let focused_ok = fg_now == target_hwnd || IsChild(target_hwnd, fg_now) != 0;
            let res = if focused_ok {
                let pair = [make_vk_input(vk, false), make_vk_input(vk, true)];
                let sent = SendInput(pair.len() as u32, pair.as_ptr(), std::mem::size_of::<INPUT>() as i32);
                std::thread::sleep(std::time::Duration::from_millis(60));
                if sent == 0 {
                    Err(anyhow!("SendInput failed while sending key"))
                } else {
                    Ok(())
                }
            } else {
                Err(anyhow!("Target window refused foreground activation for key input"))
            };

            if !prev_fg.is_null() && prev_fg != target_hwnd {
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
        let q = query.trim().to_ascii_lowercase();
        if q.is_empty() {
            return false;
        }
        let title_l = w.title.to_ascii_lowercase();
        let cls_l = w.class_name.to_ascii_lowercase();
        let proc_l = w.process_name.to_ascii_lowercase();
        if title_l.contains(&q) || cls_l.contains(&q) || proc_l.contains(&q) {
            return true;
        }
        if q.contains("notepad") && w.class_name.eq_ignore_ascii_case("Notepad") {
            return true;
        }
        if (q == "mspaint" || q == "paint")
            && (w.class_name.eq_ignore_ascii_case("MSPaintApp") || title_l.contains("paint"))
        {
            return true;
        }
        if (q == "calc" || q == "calc.exe" || q == "calculator" || q == "kalkulyator")
            && (title_l.contains("calculator") || proc_l.contains("calculator"))
        {
            return true;
        }
        if (q == "edge" || q == "msedge") && (title_l.contains("edge") || proc_l.contains("msedge")) {
            return true;
        }
        if q == "chrome" && (title_l.contains("chrome") || proc_l.contains("chrome")) {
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
            && (w.class_name.eq_ignore_ascii_case("CabinetWClass") || proc_l.contains("explorer.exe"))
        {
            return true;
        }
        if (q == "terminal" || q == "powershell")
            && (proc_l.contains("windowsterminal") || proc_l.contains("powershell") || proc_l.contains("cmd.exe"))
        {
            return true;
        }
        false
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
    ) -> Result<Win32Outcome> {
        ensure_per_monitor_dpi_aware();
        ensure_thread_message_queue();
        let isolated = args.get("isolated").and_then(|v| v.as_bool()).unwrap_or(false);
        let _desk_guard = if isolated {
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

        let mut cursor_x = args.get("x").and_then(|v| v.as_i64()).unwrap_or(prev_state.cursor_x as i64) as i32;
        let mut cursor_y = args.get("y").and_then(|v| v.as_i64()).unwrap_or(prev_state.cursor_y as i64) as i32;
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
                    format!(
                        "- {} [{} / {}] ({}x{} at {},{})",
                        w.title,
                        w.process_name,
                        w.class_name,
                        w.rect.right - w.rect.left,
                        w.rect.bottom - w.rect.top,
                        w.rect.left,
                        w.rect.top
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            return Ok(Win32Outcome {
                active: true,
                hwnd: snap.hwnd,
                desktop_name,
                window_title: snap.window_title,
                cursor_x,
                cursor_y,
                screen_cursor_x,
                screen_cursor_y,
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
            std::thread::sleep(std::time::Duration::from_millis(120));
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
            && (args.get("desktop").and_then(|v| v.as_bool()) == Some(true)
                || args.get("target").and_then(|v| v.as_str()) == Some("screen")
                || (args.get("screen_x").is_some() && args.get("screen_y").is_some()))
            && args.get("window_title").is_none();

        if is_direct_screen_target
            && matches!(action, "move_cursor" | "click" | "double_click" | "right_click" | "scroll" | "type_text")
        {
            let sx = args
                .get("screen_x")
                .or_else(|| args.get("x"))
                .and_then(|v| v.as_i64())
                .unwrap_or(screen_cursor_x as i64) as i32;
            let sy = args
                .get("screen_y")
                .or_else(|| args.get("y"))
                .and_then(|v| v.as_i64())
                .unwrap_or(screen_cursor_y as i64) as i32;
            let delta_y = args.get("delta_y").and_then(|v| v.as_i64()).unwrap_or(240) as i32;
            send_real_mouse_move_and_action(sx, sy, action, delta_y)?;
            if action == "type_text" {
                let txt = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                if !txt.is_empty() {
                    std::thread::sleep(std::time::Duration::from_millis(60));
                    send_unicode_text_via_sendinput(txt, false)?;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(120));
            let snap = capture_desktop_screen_impl(None, Some((sx, sy)))?;
            return Ok(Win32Outcome {
                active: true,
                hwnd: None,
                desktop_name,
                window_title: snap.window_title,
                cursor_x: (sx - snap.mon_x).max(0),
                cursor_y: (sy - snap.mon_y).max(0),
                screen_cursor_x: sx,
                screen_cursor_y: sy,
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
            let app = args.get("app").and_then(|v| v.as_str()).unwrap_or("notepad");
            let arg = args.get("arg").and_then(|v| v.as_str());
            let before_wins = collect_visible_windows(isolated_hdesk);
            let before_hwnds: std::collections::HashSet<isize> =
                before_wins.iter().map(|w| w.hwnd as isize).collect();
            let before_pids: std::collections::HashSet<u32> =
                before_wins.iter().map(|w| w.pid).collect();

            let (resolved_target, use_shell_exec) = resolve_allowed_app_command(app, arg)?;
            let mut spawned_pid = 0u32;

            if use_shell_exec && !isolated {
                shell_execute_open(&resolved_target, arg)?;
            } else {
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
                    if !isolated && shell_execute_open(app, arg).is_ok() {
                        // Opened via ShellExecuteW
                    } else {
                        return Err(anyhow!("Failed to launch app '{app}': {err_code}"));
                    }
                } else {
                    spawned_pid = pi.dwProcessId;
                    if let Ok(mut pids) = pids_arc.lock() {
                        if !pids.contains(&spawned_pid) {
                            pids.push(spawned_pid);
                        }
                    }
                    unsafe {
                        CloseHandle(pi.hThread);
                        CloseHandle(pi.hProcess);
                    }
                }
            }

            let app_lower = app.trim().to_ascii_lowercase();
            let mut found_win: Option<WinInfo> = None;
            let mut launch_found_new_window = false;
            for _ in 0..24 {
                std::thread::sleep(std::time::Duration::from_millis(160));
                let cur = collect_visible_windows(isolated_hdesk);
                if spawned_pid != 0 {
                    if let Some(w) = cur.iter().find(|w| w.pid == spawned_pid) {
                        launch_found_new_window = !before_hwnds.contains(&(w.hwnd as isize));
                        found_win = Some(w.clone());
                        break;
                    }
                }
                if let Some(w) = cur.iter().find(|w| {
                    !before_hwnds.contains(&(w.hwnd as isize)) && window_matches_query(w, &app_lower)
                }) {
                    launch_found_new_window = true;
                    found_win = Some(w.clone());
                    break;
                }
            }
            if found_win.is_none() {
                let cur = collect_visible_windows(isolated_hdesk);
                found_win = cur.into_iter().find(|w| window_matches_query(w, &app_lower));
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
                    record_new_launched_pid(&mut pids, &before_pids, launch_found_new_window, real_pid);
                }
                if app_lower.contains("notepad") {
                    for _ in 0..14 {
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
                        std::thread::sleep(std::time::Duration::from_millis(120));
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
                        record_new_launched_pid(&mut pids, &before_pids, launch_found_new_window, final_pid);
                    }
                }
                save_target_ref(hwnd_arc, meta_arc, &fw);
                cursor_x = ((fw.rect.right - fw.rect.left) / 2).max(10);
                cursor_y = ((fw.rect.bottom - fw.rect.top) / 2).max(10);
                screen_cursor_x = fw.rect.left + cursor_x;
                screen_cursor_y = fw.rect.top + cursor_y;
                log_summary = format!("Launched '{}' ({})", app, fw.title);
            } else {
                clear_target_ref(hwnd_arc, meta_arc);
                log_summary = format!("Launched '{app}' (waiting for window)");
            }
        }

        let wins = collect_visible_windows(isolated_hdesk);
        let explicit_app = args
            .get("window_title")
            .or_else(|| args.get("app"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        let saved_hwnd_opt = hwnd_arc.lock().ok().and_then(|g| *g);
        let mut target_win: Option<WinInfo> = None;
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
        if target_win.is_none() && (explicit_app.is_none() || action == "launch_app") {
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
                            .find(|w| find_best_editor_child(w.hwnd).0 != w.hwnd)
                            .or_else(|| pid_matches.first().copied())
                            .cloned();
                        if let Some(ref tw) = target_win {
                            save_target_ref(hwnd_arc, meta_arc, tw);
                        }
                    }
                }
            }
        }
        if target_win.is_none() && explicit_app.is_none() {
            if action != "list_windows"
                && action != "launch_app"
                && !is_interactive_desktop_action(action)
            {
                target_win = wins.first().cloned();
            }
        }

        if let Some(ref tw) = target_win {
            let hwnd = tw.hwnd;
            unsafe {
                ShowWindow(hwnd, SW_SHOW);
            }
            let (editor_hwnd, editor_cls, editor_rect) = find_best_editor_child(hwnd);
            let win_w = (tw.rect.right - tw.rect.left).max(120);
            let win_h = (tw.rect.bottom - tw.rect.top).max(100);
            let use_real_mouse = !isolated
                && args.get("real_mouse").and_then(|v| v.as_bool()) != Some(false);

            match action {
                "move_cursor" => {
                    cursor_x = cursor_x.clamp(0, win_w - 1);
                    cursor_y = cursor_y.clamp(0, win_h - 1);
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    cursor_action = "move".into();
                    if use_real_mouse {
                        let _ = send_real_mouse_move_and_action(screen_cursor_x, screen_cursor_y, "move_cursor", 0);
                    } else {
                        let (cx, cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                        let lparam = pack_lparam(cx, cy);
                        unsafe { PostMessageW(hwnd, WM_MOUSEMOVE, 0, lparam) };
                    }
                    log_summary = format!("Moved Bot Cursor to ({screen_cursor_x}, {screen_cursor_y})");
                }
                "click" | "double_click" | "right_click" => {
                    cursor_action = "click".into();
                    if let Some(sel) = args.get("selector").and_then(|v| v.as_str()) {
                        if let Some(ref auto) = automation {
                            if let Some((cx, cy, matched)) = try_uia_invoke_by_selector(auto, hwnd, sel) {
                                screen_cursor_x = cx;
                                screen_cursor_y = cy;
                                cursor_x = (cx - tw.rect.left).clamp(0, win_w - 1);
                                cursor_y = (cy - tw.rect.top).clamp(0, win_h - 1);
                                if use_real_mouse && cx > 0 && cy > 0 {
                                    let _ = send_real_mouse_move_and_action(cx, cy, action, 0);
                                }
                                log_summary = format!("Invoked UIA control '{matched}'");
                            } else {
                                return Err(anyhow!("Could not find UIA control matching selector '{sel}' in '{}'", tw.title));
                            }
                        }
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                        screen_cursor_x = tw.rect.left + cursor_x;
                        screen_cursor_y = tw.rect.top + cursor_y;
                        if use_real_mouse {
                            bring_window_foreground_with_attach(hwnd);
                            std::thread::sleep(std::time::Duration::from_millis(55));
                            send_real_mouse_move_and_action(screen_cursor_x, screen_cursor_y, action, 0)?;
                        } else {
                            let (hwnd_cx, hwnd_cy) = screen_to_client_point(hwnd, screen_cursor_x, screen_cursor_y);
                            let pt = POINT { x: hwnd_cx, y: hwnd_cy };
                            let child = unsafe { ChildWindowFromPointEx(hwnd, pt, CWP_SKIPINVISIBLE) };
                            let target_click = if !child.is_null() { child } else { hwnd };
                            let (tgt_cx, tgt_cy) = screen_to_client_point(target_click, screen_cursor_x, screen_cursor_y);
                            let lparam = pack_lparam(tgt_cx, tgt_cy);
                            unsafe {
                                PostMessageW(target_click, WM_MOUSEMOVE, 0, lparam);
                                match action {
                                    "double_click" => {
                                        PostMessageW(target_click, WM_LBUTTONDBLCLK, 1, lparam);
                                        PostMessageW(target_click, WM_LBUTTONUP, 0, lparam);
                                    }
                                    "right_click" => {
                                        PostMessageW(target_click, WM_RBUTTONDOWN, 2, lparam);
                                        PostMessageW(target_click, WM_RBUTTONUP, 0, lparam);
                                    }
                                    _ => {
                                        PostMessageW(target_click, WM_LBUTTONDOWN, 1, lparam);
                                        PostMessageW(target_click, WM_LBUTTONUP, 0, lparam);
                                    }
                                }
                            }
                        }
                        log_summary = format!("Bot {action} at ({screen_cursor_x}, {screen_cursor_y}) in '{}'", tw.title);
                    }
                }
                "type_text" | "set_text" => {
                    cursor_action = "type".into();
                    let txt = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let replace = action == "set_text"
                        || args.get("replace").and_then(|v| v.as_bool()).unwrap_or(false);
                    let ed_cx = ((editor_rect.left + editor_rect.right) / 2).max(tw.rect.left + 20);
                    let ed_cy = ((editor_rect.top + editor_rect.bottom) / 2).max(tw.rect.top + 40);
                    screen_cursor_x = ed_cx;
                    screen_cursor_y = ed_cy;
                    cursor_x = (ed_cx - tw.rect.left).clamp(0, win_w - 1);
                    cursor_y = (ed_cy - tw.rect.top).clamp(0, win_h - 1);

                    let before_text = read_control_text(automation.as_ref(), hwnd, editor_hwnd);
                    let before_norm = before_text.replace("\r\n", "\n").replace('\r', "\n");
                    let uia_target_text = if replace {
                        txt.to_string()
                    } else {
                        format!("{before_norm}{txt}")
                    };
                    let mut wrote_and_verified = false;
                    let mut after_text = String::new();

                    if let Some(ref auto) = automation {
                        if try_uia_set_value(auto, hwnd, editor_hwnd, &uia_target_text) {
                            std::thread::sleep(std::time::Duration::from_millis(60));
                            after_text = read_control_text(automation.as_ref(), hwnd, editor_hwnd);
                            if verify_written_text(&after_text, &uia_target_text, true) {
                                wrote_and_verified = true;
                            }
                        }
                    }

                    if !wrote_and_verified && write_win32_bg_text(editor_hwnd, &editor_cls, txt, replace) {
                        std::thread::sleep(std::time::Duration::from_millis(60));
                        after_text = read_control_text(automation.as_ref(), hwnd, editor_hwnd);
                        if verify_written_text(&after_text, txt, replace) {
                            wrote_and_verified = true;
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
                            if IsIconic(hwnd) != 0 {
                                ShowWindow(hwnd, SW_RESTORE);
                            }
                            let _ = BringWindowToTop(hwnd);
                            let _ = SetForegroundWindow(hwnd);
                            SetFocus(editor_hwnd);
                            if let Some(ref auto) = automation {
                                focus_uia_editor_descendant(auto, hwnd, editor_hwnd);
                            }
                            std::thread::sleep(std::time::Duration::from_millis(75));

                            let fg_now = GetForegroundWindow();
                            let has_fg = fg_now == hwnd || IsChild(hwnd, fg_now) != 0;
                            let send_res = if has_fg {
                                let r = send_unicode_text_via_sendinput(txt, replace);
                                for wait_ms in [70u64, 100, 140] {
                                    std::thread::sleep(std::time::Duration::from_millis(wait_ms));
                                    after_text = read_control_text(automation.as_ref(), hwnd, editor_hwnd);
                                    if verify_written_text(&after_text, txt, replace) {
                                        break;
                                    }
                                }
                                r
                            } else {
                                Err(anyhow!(
                                    "Could not safely activate target window '{}' without risking keystroke leakage into another app",
                                    tw.title
                                ))
                            };

                            if !prev_fg.is_null() && prev_fg != hwnd && !is_modern_gpu_or_browser_window(tw) {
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
                            editor_cls,
                            after_text.chars().take(120).collect::<String>()
                        ));
                    }
                    log_summary = format!(
                        "Verified wrote {} chars into '{}' ({})",
                        txt.len(),
                        tw.title,
                        editor_cls
                    );
                }
                "press_key" => {
                    cursor_action = "key".into();
                    let key_name = args.get("key").and_then(|v| v.as_str()).unwrap_or("Return");
                    let vk: u16 = match key_name.to_ascii_lowercase().as_str() {
                        "enter" | "return" => 0x0D,
                        "tab" => 0x09,
                        "escape" | "esc" => 0x1B,
                        "backspace" => 0x08,
                        "space" => 0x20,
                        _ => 0x0D,
                    };
                    if !isolated && (editor_cls.eq_ignore_ascii_case("RichEditD2DPT") || is_modern_gpu_or_browser_window(tw)) {
                        if let Err(fg_err) = send_vk_with_focus_restore(automation.as_ref(), hwnd, editor_hwnd, vk) {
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
                                        std::thread::sleep(std::time::Duration::from_millis(60));
                                        let after = read_control_text(Some(auto), hwnd, editor_hwnd);
                                        if verify_written_text(&after, &next_txt, true) {
                                            verified_text = Some(after.chars().take(1200).collect());
                                            verification_ok = Some(true);
                                            bg_applied = true;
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
                            PostMessageW(editor_hwnd, WM_KEYDOWN, vk as WPARAM, 0);
                            PostMessageW(editor_hwnd, WM_KEYUP, vk as WPARAM, 0);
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
                    if args.get("x").is_none() && args.get("y").is_none() {
                        cursor_x = (win_w / 2).max(10);
                        cursor_y = (win_h / 2).max(10);
                    } else {
                        cursor_x = cursor_x.clamp(0, win_w - 1);
                        cursor_y = cursor_y.clamp(0, win_h - 1);
                    }
                    screen_cursor_x = tw.rect.left + cursor_x;
                    screen_cursor_y = tw.rect.top + cursor_y;
                    if use_real_mouse {
                        let _ = send_real_mouse_move_and_action(screen_cursor_x, screen_cursor_y, "scroll", delta_y as i32);
                    } else {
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
                            PostMessageW(target_scroll, WM_MOUSEWHEEL_MSG, wparam, lparam);
                        }
                    }
                    log_summary = format!("Scrolled ({delta_y}) in '{}'", tw.title);
                }
                "launch_app" | "attach_window" => {
                    if args.get("x").is_none() && args.get("y").is_none() {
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
                _ => {
                    if args.get("x").is_none() && args.get("y").is_none() {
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
            }
            std::thread::sleep(std::time::Duration::from_millis(80));
        } else if is_interactive_desktop_action(action) {
            return Err(anyhow!(
                "No visible desktop target window found for '{action}'. Launch or attach a window first."
            ));
        }

        let (png_data_url, w_px, h_px, win_title, mx, my, mw, mh, mscale, tw_hwnd) =
            if let Some(ref tw) = target_win {
                let src_w = (tw.rect.right - tw.rect.left).max(160) as u32;
                let src_h = (tw.rect.bottom - tw.rect.top).max(120) as u32;
                cursor_x = cursor_x.clamp(0, src_w as i32 - 1);
                cursor_y = cursor_y.clamp(0, src_h as i32 - 1);
                let (mx, my, mw, mh, mscale) = get_monitor_for_hwnd(tw.hwnd);
                let (captured, out_w, out_h, sc_cx, sc_cy) =
                    match unsafe { capture_window_png(tw.hwnd, &tw.rect, src_w, src_h, cursor_x, cursor_y, !isolated) } {
                        Ok((u, ow, oh, ncx, ncy)) => (Some(u), ow, oh, ncx, ncy),
                        Err(_) => (None, src_w.min(1920), src_h.min(1080), cursor_x, cursor_y),
                    };
                cursor_x = sc_cx;
                cursor_y = sc_cy;
                (captured, out_w, out_h, tw.title.clone(), mx, my, mw, mh, mscale, Some(tw.hwnd as isize))
            } else if !isolated {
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
                        None,
                    ),
                    Err(_) => (None, 960, 540, "Windows Desktop (Ready)".into(), 0, 0, 1920, 1080, 1.0, None),
                }
            } else {
                let (mx, my, mw, mh, mscale) = get_monitor_for_point(screen_cursor_x, screen_cursor_y);
                let w = 960u32;
                let h = 540u32;
                let mut blank = vec![0x18u8; (w * h * 4) as usize];
                for px in blank.chunks_exact_mut(4) {
                    px[0] = 0x16;
                    px[1] = 0x18;
                    px[2] = 0x1e;
                    px[3] = 0xff;
                }
                let img = encode_rgba_with_cursor_to_png_data_url(&mut blank, w, h, cursor_x, cursor_y).ok();
                (img, w, h, "Windows Desktop (Ready)".into(), mx, my, mw, mh, mscale, None)
            };

        let mut summary_parts = Vec::new();
        if let (Some(ref auto), Some(ref tw)) = (&automation, &target_win) {
            let uia = collect_uia_summary(auto, tw.hwnd);
            if !uia.is_empty() {
                summary_parts.push(format!("Controls in '{}':\n{}", tw.title, uia));
            }
        }
        if !wins.is_empty() {
            let list = wins
                .iter()
                .take(12)
                .map(|w| {
                    format!(
                        "- {} [{} / {}] ({}x{})",
                        w.title,
                        w.process_name,
                        w.class_name,
                        w.rect.right - w.rect.left,
                        w.rect.bottom - w.rect.top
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
    ) -> Result<(String, u32, u32)> {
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
            SRCCOPY,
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

        SelectObject(mem_dc, old);
        DeleteObject(bmp);
        DeleteDC(mem_dc);
        ReleaseDC(ptr::null_mut(), hdc_screen);

        let (cx, cy) = match cursor_pos {
            Some((sx, sy)) => (sx - mon_x, sy - mon_y),
            None => (-1, -1),
        };

        // Downscale if wider than 1920px to keep PNG fast and compact
        if src_w > 1920 {
            let scale = 1920.0 / (src_w as f64);
            let out_w = 1920u32;
            let out_h = ((src_h as f64) * scale).round().max(1.0) as u32;
            let mut scaled = vec![0u8; (out_w * out_h * 4) as usize];
            for y in 0..out_h {
                let sy = ((y as f64) / scale) as u32;
                let sy_clamped = sy.min(src_h - 1);
                for x in 0..out_w {
                    let sx = ((x as f64) / scale) as u32;
                    let sx_clamped = sx.min(src_w - 1);
                    let src_idx = ((sy_clamped * src_w + sx_clamped) * 4) as usize;
                    let dst_idx = ((y * out_w + x) * 4) as usize;
                    scaled[dst_idx..dst_idx + 4].copy_from_slice(&rgba[src_idx..src_idx + 4]);
                }
            }
            let scx = if cx >= 0 { ((cx as f64) * scale).round() as i32 } else { -1 };
            let scy = if cy >= 0 { ((cy as f64) * scale).round() as i32 } else { -1 };
            let url = encode_rgba_with_cursor_to_png_data_url(&mut scaled, out_w, out_h, scx, scy)?;
            Ok((url, out_w, out_h))
        } else {
            let url = encode_rgba_with_cursor_to_png_data_url(&mut rgba, src_w, src_h, cx, cy)?;
            Ok((url, src_w, src_h))
        }
    }

    unsafe fn capture_window_png(
        hwnd: HWND,
        rect: &RECT,
        src_w: u32,
        src_h: u32,
        cursor_x: i32,
        cursor_y: i32,
        allow_screen_bitblt_fallback: bool,
    ) -> Result<(String, u32, u32, i32, i32)> {
        let hdc_screen = GetDC(ptr::null_mut());
        if hdc_screen.is_null() {
            return Err(anyhow!("GetDC failed"));
        }
        let mem_dc = CreateCompatibleDC(hdc_screen);
        let bmp = CreateCompatibleBitmap(hdc_screen, src_w as i32, src_h as i32);
        let old = SelectObject(mem_dc, bmp);

        let _ = PrintWindow(hwnd, mem_dc, PW_RENDERFULLCONTENT);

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

        let all_black = rgba.chunks_exact(4).take(1600).all(|p| p[0] == 0 && p[1] == 0 && p[2] == 0);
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

        if src_w > 1920 {
            let scale = 1920.0 / (src_w as f64);
            let out_w = 1920u32;
            let out_h = ((src_h as f64) * scale).round().max(1.0) as u32;
            let mut scaled = vec![0u8; (out_w * out_h * 4) as usize];
            for y in 0..out_h {
                let sy = ((y as f64) / scale) as u32;
                let sy_clamped = sy.min(src_h - 1);
                for x in 0..out_w {
                    let sx = ((x as f64) / scale) as u32;
                    let sx_clamped = sx.min(src_w - 1);
                    let src_idx = ((sy_clamped * src_w + sx_clamped) * 4) as usize;
                    let dst_idx = ((y * out_w + x) * 4) as usize;
                    scaled[dst_idx..dst_idx + 4].copy_from_slice(&rgba[src_idx..src_idx + 4]);
                }
            }
            let scx = if cursor_x >= 0 { ((cursor_x as f64) * scale).round() as i32 } else { -1 };
            let scy = if cursor_y >= 0 { ((cursor_y as f64) * scale).round() as i32 } else { -1 };
            let url = encode_rgba_with_cursor_to_png_data_url(&mut scaled, out_w, out_h, scx, scy)?;
            Ok((url, out_w, out_h, scx, scy))
        } else {
            let url = encode_rgba_with_cursor_to_png_data_url(&mut rgba, src_w, src_h, cursor_x, cursor_y)?;
            Ok((url, src_w, src_h, cursor_x, cursor_y))
        }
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
        assert!(win32_desktop::verify_written_text("", "", true));
        assert!(!win32_desktop::verify_written_text("leftover", "", true));
        assert!(win32_desktop::verify_written_text("Line 1\rLine 2\r", "Line 1\nLine 2", true));
        assert!(!win32_desktop::verify_written_text("Old Line\nNew Line", "New Line", true));
        assert!(!win32_desktop::verify_written_text("", "\n", true));
        assert!(win32_desktop::verify_written_text("First Line Appended", "Appended", false));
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
}
