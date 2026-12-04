use crate::db::Database;
use crate::tools::grep_text;
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use futures::{SinkExt, StreamExt};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashSet, VecDeque};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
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

#[derive(Default)]
pub struct CdpTelemetryBuffers {
    pub connected: bool,
    pub active_url: String,
    pub current_title: String,
    pub console_errors: VecDeque<ConsoleErrorEntry>,
    pub network_failures: VecDeque<NetworkFailureEntry>,
    pub handover_required: bool,
    pub handover_challenge: Option<HandoverChallenge>,
    pub picker_active: bool,
    pub last_picked_element: Option<PickedElementInfo>,
}

pub struct BrowserCdpManager {
    pub session: tokio::sync::Mutex<Option<ActiveCdpBrowserSession>>,
    pub buffers: Arc<Mutex<CdpTelemetryBuffers>>,
    pub listener_task: Mutex<Option<JoinHandle<()>>>,
    #[cfg(windows)]
    pub job_guard: Mutex<Option<crate::tools::JobGuard>>,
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
            buffers: Arc::new(Mutex::new(CdpTelemetryBuffers::default())),
            listener_task: Mutex::new(None),
            #[cfg(windows)]
            job_guard: Mutex::new(None),
        }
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

        let active_url = sess
            .as_ref()
            .map(|s| s.current_url.clone())
            .filter(|u| !u.is_empty())
            .unwrap_or(buf_url);
        let active_title = sess
            .as_ref()
            .map(|s| s.current_title.clone())
            .filter(|t| !t.is_empty())
            .unwrap_or(buf_title);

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
        if let Ok(mut b) = self.buffers.lock() {
            b.connected = false;
            b.active_url.clear();
            b.current_title.clear();
            b.picker_active = false;
            b.handover_required = false;
            b.handover_challenge = None;
        }
        if let Some(sess) = old {
            if sess.spawned_by_us {
                let _ = cdp_call(&sess.ws_url, "Browser.close", json!({})).await;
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

fn quick_lock_status_sync(user_data_dir: &Path) -> String {
    if read_devtools_active_port(user_data_dir).is_some() {
        "cdp_attachable".into()
    } else if is_chromium_profile_locked(user_data_dir) {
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
         ORDER BY CASE id WHEN 'prof_work' THEN 0 WHEN 'prof_personal' THEN 1 ELSE 2 END, is_detected ASC, created_at ASC",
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
    if id == "prof_work" || id == "prof_personal" {
        return Err(anyhow!("Built-in Work and Personal browser profiles cannot be deleted"));
    }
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
    if let Some((port, ws_path)) = read_devtools_active_port(user_data_dir) {
        if probe_cdp_endpoint(port, Some(&ws_path)).await {
            return "cdp_attachable".into();
        }
    }
    if is_chromium_profile_locked(user_data_dir) {
        "locked_without_cdp".into()
    } else {
        "available".into()
    }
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
    // 1. Live DevToolsActivePort (Chrome 144 native Remote Debugging or running CDP browser)
    if let Some(live) = profiles.iter().find(|p| {
        p.is_detected && read_devtools_active_port(Path::new(&p.user_data_dir)).is_some()
    }) {
        return Some(live.clone());
    }
    if let Some(live) = profiles
        .iter()
        .find(|p| read_devtools_active_port(Path::new(&p.user_data_dir)).is_some())
    {
        return Some(live.clone());
    }
    // 2. Cloned Studio copies or user custom profiles
    if let Some(custom_clone) = profiles
        .iter()
        .find(|p| !p.is_detected && p.id != "prof_work" && p.id != "prof_personal")
    {
        return Some(custom_clone.clone());
    }
    // 3. Initialized Studio prof_work / prof_personal if it already contains cookies/Preferences
    if let Some(inited_work) = profiles
        .iter()
        .find(|p| (p.id == "prof_work" || p.id == "prof_personal") && has_initialized_profile_prefs(p))
    {
        return Some(inited_work.clone());
    }
    // 4. Detected real Chrome/Edge profile (prefer Default Chrome profile with Preferences)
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
    // 5. Fallback to prof_work
    profiles
        .iter()
        .find(|p| p.id == "prof_work")
        .or_else(|| profiles.first())
        .cloned()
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
         VALUES (?1, ?2, 'custom', ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, NULL, ?10, ?10)",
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
        kind: "custom".into(),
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

pub fn evaluate_bot_browser_permission(
    db: &Database,
    bot_id: &str,
    profile_id: &str,
) -> Result<String> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    if let Ok(perm) = conn.query_row(
        "SELECT permission FROM bot_browser_permissions WHERE bot_id = ?1 AND profile_id = ?2 LIMIT 1",
        params![bot_id, profile_id],
        |r| r.get::<_, String>(0),
    ) {
        return Ok(perm);
    }
    let is_detected: Option<i64> = conn
        .query_row(
            "SELECT is_detected FROM browser_profiles WHERE id = ?1 LIMIT 1",
            params![profile_id],
            |r| r.get(0),
        )
        .ok();
    match is_detected {
        Some(0) => Ok("allow".into()),
        Some(_) => Ok("ask".into()),
        None => Ok("ask".into()),
    }
}

pub fn set_bot_browser_permission(
    db: &Database,
    bot_id: &str,
    profile_id: &str,
    permission: &str,
    granted_by: &str,
) -> Result<BotBrowserPermissionRecord> {
    let b = bot_id.trim();
    let p = profile_id.trim();
    let perm = permission.trim().to_ascii_lowercase();
    if b.is_empty() || p.is_empty() {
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
    conn.execute(
        "INSERT INTO bot_browser_permissions(bot_id, profile_id, permission, granted_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT(bot_id, profile_id) DO UPDATE SET
            permission = excluded.permission,
            granted_by = excluded.granted_by,
            updated_at = excluded.updated_at",
        params![b, p, perm, granter, now],
    )?;
    let created_at: String = conn
        .query_row(
            "SELECT created_at FROM bot_browser_permissions WHERE bot_id = ?1 AND profile_id = ?2",
            params![b, p],
            |r| r.get(0),
        )
        .unwrap_or_else(|_| now.clone());
    Ok(BotBrowserPermissionRecord {
        bot_id: b.to_string(),
        profile_id: p.to_string(),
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
    if let Some(bid) = bot_id.map(str::trim).filter(|s| !s.is_empty()) {
        let mut stmt = conn.prepare(
            "SELECT bot_id, profile_id, permission, granted_by, created_at, updated_at
             FROM bot_browser_permissions
             WHERE bot_id = ?1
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
            "SELECT bot_id, profile_id, permission, granted_by, created_at, updated_at
             FROM bot_browser_permissions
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
    let changed = if let Some(pid) = profile_id.map(str::trim).filter(|s| !s.is_empty()) {
        conn.execute(
            "DELETE FROM bot_browser_permissions WHERE bot_id = ?1 AND profile_id = ?2",
            params![bot_id.trim(), pid],
        )?
    } else {
        conn.execute(
            "DELETE FROM bot_browser_permissions WHERE bot_id = ?1",
            params![bot_id.trim()],
        )?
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

    let dangerous_keywords = [
        "checkout",
        "payment",
        "pay_now",
        "pay-now",
        "purchase",
        "buy_now",
        "place_order",
        "credit_card",
        "cardnumber",
        "cvv",
        "billing",
        "transfer",
        "send_money",
        "wire",
        "withdraw",
        "type=\"password\"",
        "type='password'",
        "password",
        "signin",
        "sign-in",
        "sign_in",
        "login",
        "authenticate",
        "authorize",
        "oauth",
        "delete_account",
        "delete account",
        "delete-account",
        "drop_table",
        "btn-submit",
        "button[type=\"submit\"]",
        "submit",
    ];
    let looks_dangerous = dangerous_keywords.iter().any(|kw| combined.contains(kw))
        || matches!(action_kind.trim().to_ascii_lowercase().as_str(), "upload");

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

pub async fn check_cdp_port_alive(port: u16) -> bool {
    if port == 0 {
        return false;
    }
    let Ok(client) = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(450))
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

pub async fn probe_cdp_endpoint(port: u16, ws_path: Option<&str>) -> bool {
    if check_cdp_port_alive(port).await {
        return true;
    }
    let raw_path = ws_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("/devtools/browser");
    let clean_path = if raw_path.starts_with('/') {
        raw_path.to_string()
    } else {
        format!("/{raw_path}")
    };
    let ws_url = format!("ws://127.0.0.1:{port}{clean_path}");
    let Ok(Ok((mut ws, _))) = tokio::time::timeout(
        std::time::Duration::from_millis(900),
        connect_async(&ws_url),
    )
    .await
    else {
        return false;
    };
    let ping_cmd = json!({
        "id": 1,
        "method": "Browser.getVersion",
        "params": {}
    });
    if ws.send(Message::Text(ping_cmd.to_string())).await.is_err() {
        let _ = ws.close(None).await;
        return false;
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(900);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(std::time::Duration::from_millis(650), ws.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    if v.get("id").and_then(|x| x.as_u64()) == Some(1) {
                        let _ = ws.close(None).await;
                        return v.get("result").is_some();
                    }
                }
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => break,
            _ => {}
        }
    }
    let _ = ws.close(None).await;
    false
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

    let profiles = list_browser_profiles(db).unwrap_or_default();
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
        resolve_preferred_default_profile(db)
            .or_else(|| profiles.iter().find(|p| p.id == "prof_work").cloned())
    };

    let target_pid = matched_profile
        .as_ref()
        .map(|p| p.id.clone())
        .or_else(|| req_pid.map(String::from))
        .or_else(|| if req_dir.is_none() { Some("prof_work".to_string()) } else { None });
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
            .is_some_and(|pid| pid == sess.profile_id);
        let matches_dir = target_dir
            .as_deref()
            .is_some_and(|d| paths_match(Path::new(d), &sess.profile_dir));

        if matches_pid || matches_dir {
            if check_cdp_port_alive(sess.port).await {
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
            if let Some((dt_port, ws_path)) = read_devtools_active_port(&sess.profile_dir) {
                if probe_cdp_endpoint(dt_port, Some(&ws_path)).await {
                    return BrowserRunProfileResolution {
                        profile_id: target_pid,
                        profile_dir: None,
                        profile_directory: None,
                        executable_path: target_executable_path,
                        cdp_url: Some(format!("http://127.0.0.1:{dt_port}")),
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
            if probe_cdp_endpoint(dt_port, Some(&ws_path)).await {
                return BrowserRunProfileResolution {
                    profile_id: target_pid,
                    profile_dir: None,
                    profile_directory: None,
                    executable_path: target_executable_path,
                    cdp_url: Some(format!("http://127.0.0.1:{dt_port}")),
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

pub async fn fetch_cdp_target_ws_with_fallback(
    port: u16,
    browser_ws_path: Option<&str>,
) -> Result<(String, String, String)> {
    if let Ok(http_ok) = fetch_cdp_page_ws(port).await {
        return Ok(http_ok);
    }
    let raw_path = browser_ws_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("/devtools/browser");
    let clean_path = if raw_path.starts_with('/') {
        raw_path.to_string()
    } else {
        format!("/{raw_path}")
    };
    let browser_ws = format!("ws://127.0.0.1:{port}{clean_path}");
    let (mut ws, _) = tokio::time::timeout(
        std::time::Duration::from_millis(1800),
        connect_async(&browser_ws),
    )
    .await
    .map_err(|_| anyhow!("CDP browser WebSocket connect timeout"))??;

    ws.send(Message::Text(
        json!({ "id": 1, "method": "Target.getTargets", "params": {} }).to_string(),
    ))
    .await?;

    let mut target_infos: Vec<Value> = Vec::new();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(1800);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(std::time::Duration::from_millis(900), ws.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    if v.get("id").and_then(|x| x.as_u64()) == Some(1) {
                        if let Some(arr) = v.pointer("/result/targetInfos").and_then(|x| x.as_array()) {
                            target_infos = arr.clone();
                        }
                        break;
                    }
                }
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => break,
            _ => {}
        }
    }

    let picked = target_infos
        .iter()
        .find(|t| {
            t.get("type").and_then(|v| v.as_str()) == Some("page")
                && t.get("url")
                    .and_then(|v| v.as_str())
                    .is_some_and(|u| u.starts_with("http://") || u.starts_with("https://"))
        })
        .or_else(|| {
            target_infos.iter().find(|t| {
                t.get("type").and_then(|v| v.as_str()) == Some("page")
                    && !t
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .starts_with("devtools://")
            })
        })
        .or_else(|| {
            target_infos
                .iter()
                .find(|t| t.get("type").and_then(|v| v.as_str()) == Some("page"))
        });

    if let Some(item) = picked {
        if let Some(tid) = item.get("targetId").and_then(|v| v.as_str()) {
            let url = item.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let _ = ws.close(None).await;
            return Ok((format!("{browser_ws}#cdp_target={tid}"), url, title));
        }
    }

    ws.send(Message::Text(
        json!({ "id": 2, "method": "Target.createTarget", "params": { "url": "about:blank" } })
            .to_string(),
    ))
    .await?;
    let create_deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(1800);
    while tokio::time::Instant::now() < create_deadline {
        match tokio::time::timeout(std::time::Duration::from_millis(900), ws.next()).await {
            Ok(Some(Ok(Message::Text(txt)))) => {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    if v.get("id").and_then(|x| x.as_u64()) == Some(2) {
                        if let Some(tid) = v.pointer("/result/targetId").and_then(|x| x.as_str()) {
                            let _ = ws.close(None).await;
                            return Ok((
                                format!("{browser_ws}#cdp_target={tid}"),
                                "about:blank".to_string(),
                                String::new(),
                            ));
                        }
                        break;
                    }
                }
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => break,
            _ => {}
        }
    }
    let _ = ws.close(None).await;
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
    let (mut ws, _) = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        connect_async(base_ws),
    )
    .await
    .map_err(|_| anyhow!("CDP WebSocket connect timeout"))??;

    let session_id: Option<String> = if let Some(tid) = target_id_opt {
        let attach_cmd = json!({
            "id": 1000,
            "method": "Target.attachToTarget",
            "params": { "targetId": tid, "flatten": true }
        });
        ws.send(Message::Text(attach_cmd.to_string())).await?;
        let mut resolved_sid: Option<String> = None;
        let attach_deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
        while tokio::time::Instant::now() < attach_deadline {
            match tokio::time::timeout(std::time::Duration::from_secs(3), ws.next()).await {
                Ok(Some(Ok(Message::Text(txt)))) => {
                    if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                        if v.get("id").and_then(|x| x.as_u64()) == Some(1000) {
                            if let Some(err) = v.get("error") {
                                let _ = ws.close(None).await;
                                return Err(anyhow!("CDP attach error: {err}"));
                            }
                            resolved_sid = v
                                .pointer("/result/sessionId")
                                .and_then(|s| s.as_str())
                                .map(String::from);
                            break;
                        }
                    }
                }
                Ok(Some(Ok(Message::Close(_)))) | Ok(None) => break,
                Ok(Some(Err(e))) => return Err(anyhow!("CDP socket error: {e}")),
                _ => {}
            }
        }
        let sid = resolved_sid.ok_or_else(|| anyhow!("CDP Target.attachToTarget did not return sessionId"))?;
        Some(sid)
    } else {
        None
    };

    let mut cmd = json!({
        "id": 1,
        "method": method,
        "params": params
    });
    if let Some(ref sid) = session_id {
        cmd["sessionId"] = json!(sid);
    }
    ws.send(Message::Text(cmd.to_string())).await?;

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(6);
    while tokio::time::Instant::now() < deadline {
        let next = tokio::time::timeout(std::time::Duration::from_secs(5), ws.next()).await;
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

pub async fn get_native_devtools_status() -> Value {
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
            "browser_family": family,
            "port": port,
            "ws_path": ws_path,
            "active_url": active_url,
            "active_title": active_title,
        });
    }
    json!({
        "connected": false,
        "browser_family": null,
        "port": null,
        "active_url": null,
        "active_title": null,
    })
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
    let vk = match key.to_ascii_lowercase().as_str() {
        "enter" | "return" => 13,
        "tab" => 9,
        "escape" | "esc" => 27,
        "backspace" => 8,
        "space" => 32,
        _ => 13,
    };
    cdp_call(
        ws_url,
        "Input.dispatchKeyEvent",
        json!({ "type": "keyDown", "key": key, "windowsVirtualKeyCode": vk }),
    )
    .await?;
    cdp_call(
        ws_url,
        "Input.dispatchKeyEvent",
        json!({ "type": "keyUp", "key": key, "windowsVirtualKeyCode": vk }),
    )
    .await?;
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
    let now = Utc::now().to_rfc3339();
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
                req_meta.insert(rid.to_string(), (u.to_string(), http_method));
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
                let args_txt = params
                    .get("args")
                    .and_then(|a| a.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| {
                                x.get("value")
                                    .and_then(|v| v.as_str())
                                    .or_else(|| x.get("description").and_then(|v| v.as_str()))
                                    .map(String::from)
                            })
                            .collect::<Vec<_>>()
                            .join(" ")
                    })
                    .unwrap_or_default();
                let url = params
                    .pointer("/stackTrace/callFrames/0/url")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let msg: String = args_txt.chars().take(800).collect();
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
                let req_info = req_meta.get(rid).cloned();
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
            let (failed_url, http_method) = req_meta.remove(rid).unwrap_or_else(|| {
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

fn spawn_cdp_event_listener(
    ws_url: String,
    buffers: Arc<Mutex<CdpTelemetryBuffers>>,
    ready_tx: Option<tokio::sync::oneshot::Sender<()>>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut ready_opt = ready_tx;
        let (base_ws_owned, tid_owned) = {
            let (b, t) = split_cdp_ws_target(&ws_url);
            (b.to_string(), t.map(String::from))
        };
        let Ok((mut ws, _)) = connect_async(&base_ws_owned).await else {
            if let Some(tx) = ready_opt.take() {
                let _ = tx.send(());
            }
            return;
        };
        let mut session_id: Option<String> = None;
        if let Some(tid) = tid_owned {
            let _ = ws
                .send(Message::Text(
                    json!({
                        "id": 1000,
                        "method": "Target.attachToTarget",
                        "params": { "targetId": tid, "flatten": true }
                    })
                    .to_string(),
                ))
                .await;
            let dl = tokio::time::Instant::now() + std::time::Duration::from_millis(1200);
            while tokio::time::Instant::now() < dl {
                if let Ok(Some(Ok(Message::Text(txt)))) =
                    tokio::time::timeout(std::time::Duration::from_millis(800), ws.next()).await
                {
                    if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                        if v.get("id").and_then(|x| x.as_u64()) == Some(1000) {
                            session_id = v
                                .pointer("/result/sessionId")
                                .and_then(|s| s.as_str())
                                .map(String::from);
                            break;
                        }
                    }
                } else {
                    break;
                }
            }
        }
        for (id, method) in [
            (101, "Runtime.enable"),
            (102, "Network.enable"),
            (103, "Log.enable"),
            (104, "Page.enable"),
        ] {
            let mut cmd = json!({ "id": id, "method": method, "params": {} });
            if let Some(ref sid) = session_id {
                cmd["sessionId"] = json!(sid);
            }
            let _ = ws.send(Message::Text(cmd.to_string())).await;
        }
        let mut acked_domains = 0u8;
        let mut req_meta: std::collections::HashMap<String, (String, String)> =
            std::collections::HashMap::new();
        while let Some(msg_res) = ws.next().await {
            let Ok(Message::Text(txt)) = msg_res else {
                continue;
            };
            let Ok(ev) = serde_json::from_str::<Value>(&txt) else {
                continue;
            };
            if let Some(id) = ev.get("id").and_then(|v| v.as_i64()) {
                if (101..=104).contains(&id) {
                    acked_domains = acked_domains.saturating_add(1);
                    if acked_domains >= 3 {
                        if let Some(tx) = ready_opt.take() {
                            let _ = tx.send(());
                        }
                    }
                }
                continue;
            }
            let Some(method) = ev.get("method").and_then(|v| v.as_str()) else {
                continue;
            };
            let params = ev.get("params").cloned().unwrap_or(json!({}));
            process_cdp_event(method, &params, &buffers, &mut req_meta);
        }
    })
}

async fn attach_listener_and_wait(mgr: &BrowserCdpManager, ws_url: &str) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    if let Ok(mut guard) = mgr.listener_task.lock() {
        if let Some(old_h) = guard.take() {
            old_h.abort();
        }
        *guard = Some(spawn_cdp_event_listener(
            ws_url.to_string(),
            mgr.buffers.clone(),
            Some(tx),
        ));
    }
    let _ = tokio::time::timeout(std::time::Duration::from_millis(1000), rx).await;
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
    let preferred_pid = if explicit_pid.is_none() {
        resolve_preferred_default_profile(db).map(|p| p.id)
    } else {
        None
    };
    let pid_key = explicit_pid
        .or(preferred_pid.as_deref())
        .unwrap_or("prof_work");

    let target_url = if let Some(u) = url.map(str::trim).filter(|s| !s.is_empty()) {
        if u == "about:blank" {
            "about:blank".to_string()
        } else {
            validate_browser_url(u, confirmed)?.to_string()
        }
    } else {
        "about:blank".to_string()
    };

    let profiles = list_browser_profiles(db)?;
    let profile = profiles
        .into_iter()
        .find(|p| p.id == pid_key || p.name.eq_ignore_ascii_case(pid_key))
        .ok_or_else(|| anyhow!("Browser profile '{pid_key}' not found"))?;
    let profile_dir = PathBuf::from(&profile.user_data_dir);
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
        guard.as_ref().is_some_and(|s| s.profile_id == profile.id)
    };
    if !same_profile_open {
        let _ = mgr.close_session().await;
    }

    let mut active_sess = mgr.session.lock().await.clone();
    if let Some(ref mut sess) = active_sess {
        let reuse_ws_path = read_devtools_active_port(&sess.profile_dir).map(|(_, p)| p);
        if let Ok((ws_url, _cur_u, _cur_t)) =
            fetch_cdp_target_ws_with_fallback(sess.port, reuse_ws_path.as_deref()).await
        {
            attach_listener_and_wait(mgr, &ws_url).await;
            if target_url != "about:blank" {
                let _ = cdp_call(&ws_url, "Page.navigate", json!({ "url": target_url })).await;
                tokio::time::sleep(std::time::Duration::from_millis(600)).await;
            }
            sess.ws_url = ws_url;
        } else {
            active_sess = None;
        }
    }

    if active_sess.is_none() {
        // Check if browser is already running with this persistent profile via DevToolsActivePort
        if let Some((existing_port, ws_path)) = read_devtools_active_port(&profile_dir) {
            if let Ok((ws_url, cur_u, cur_t)) = fetch_cdp_target_ws_with_fallback(existing_port, Some(&ws_path)).await {
                attach_listener_and_wait(mgr, &ws_url).await;
                if target_url != "about:blank" {
                    let _ = cdp_call(&ws_url, "Page.navigate", json!({ "url": target_url })).await;
                    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                }
                active_sess = Some(ActiveCdpBrowserSession {
                    profile_id: profile.id.clone(),
                    profile_dir: profile_dir.clone(),
                    port: existing_port,
                    pid: 0,
                    spawned_by_us: false,
                    ws_url,
                    current_url: if target_url == "about:blank" { cur_u } else { target_url.clone() },
                    current_title: cur_t,
                    window_hwnd: None,
                    side_by_side,
                });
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
            let cdp_port = std::net::TcpListener::bind("127.0.0.1:0")
                .and_then(|l| l.local_addr())
                .map(|a| a.port())
                .unwrap_or(9233);
            // Launch on about:blank first so CDP Runtime/Network/Log listeners subscribe before target URL loads
            let spawned_pid = crate::computer_use::launch_visible_cdp_browser_with_profile(
                &browser_exe,
                cdp_port,
                &profile_dir,
                "about:blank",
                profile.profile_directory.as_deref(),
                explicit_exe,
            )?;
            if spawned_pid != 0 {
                if let Some(guard) = crate::tools::attach_to_kill_on_close_job(spawned_pid) {
                    if let Ok(mut jg) = mgr.job_guard.lock() {
                        *jg = Some(guard);
                    }
                }
            }

            let mut found: Option<(u16, (String, String, String))> = None;
            for step in 0..25 {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                if let Ok(info) = fetch_cdp_page_ws(cdp_port).await {
                    found = Some((cdp_port, info));
                    break;
                }
                if let Some((dt_port, ws_path)) = read_devtools_active_port(&profile_dir) {
                    if let Ok(info) = fetch_cdp_target_ws_with_fallback(dt_port, Some(&ws_path)).await {
                        found = Some((dt_port, info));
                        break;
                    }
                }
                if step >= 2 && spawned_pid != 0 && !is_pid_alive_win(spawned_pid) {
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
                    if profile.is_detected || is_default_chromium_user_data_dir(&profile_dir) {
                        return Err(anyhow!(
                            "{}",
                            format_chrome_136_cdp_refusal_message(&profile.name)
                        ));
                    }
                    return Err(anyhow!(
                        "Browser launched for profile '{}' but CDP port did not become ready",
                        profile.name
                    ));
                }
            };

            attach_listener_and_wait(mgr, &ws_url).await;
            if target_url != "about:blank" {
                let _ = cdp_call(&ws_url, "Page.navigate", json!({ "url": target_url })).await;
                tokio::time::sleep(std::time::Duration::from_millis(650)).await;
            }

            active_sess = Some(ActiveCdpBrowserSession {
                profile_id: profile.id.clone(),
                profile_dir: profile_dir.clone(),
                port: chosen_port,
                pid: spawned_pid,
                spawned_by_us: true,
                ws_url,
                current_url: if target_url == "about:blank" { cur_u } else { target_url.clone() },
                current_title: cur_t,
                window_hwnd: None,
                side_by_side,
            });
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

    let resp = json!({
        "ok": true,
        "session": {
            "profile_id": sess.profile_id,
            "profile_name": profile.name,
            "user_data_dir": sess.profile_dir.to_string_lossy(),
            "port": sess.port,
            "pid": sess.pid,
            "url": sess.current_url,
            "title": sess.current_title,
            "side_by_side": side_by_side,
            "hwnd": sess.window_hwnd,
        }
    });
    *mgr.session.lock().await = Some(sess);
    Ok(resp)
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

    cdp_call(
        &sess.ws_url,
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
    let has_session = mgr.session.lock().await.is_some();
    if !has_session || url.is_some_and(|u| !u.trim().is_empty()) {
        open_browser_session(db, mgr, profile_id, url, false, confirmed).await?;
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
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

    // 1. Desktop 1280x800
    let _ = cdp_call(
        &sess.ws_url,
        "Emulation.setDeviceMetricsOverride",
        json!({ "width": 1280, "height": 800, "deviceScaleFactor": 1, "mobile": false }),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(180)).await;
    let desk_res = cdp_call(
        &sess.ws_url,
        "Runtime.evaluate",
        json!({ "expression": check_expr, "returnByValue": true }),
    )
    .await?;
    let desk_v: Value = desk_res
        .pointer("/result/value")
        .and_then(|v| v.as_str())
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(json!({}));
    let desktop_overflow = desk_v.get("overflow").and_then(|v| v.as_bool()).unwrap_or(false);
    let broken_images = desk_v.get("brokenImages").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let page_url = desk_v
        .get("url")
        .and_then(|v| v.as_str())
        .unwrap_or(&sess.current_url)
        .to_string();

    let shot_b64 = cdp_call(&sess.ws_url, "Page.captureScreenshot", json!({ "format": "png" }))
        .await
        .ok()
        .and_then(|v| v.get("data").and_then(|x| x.as_str()).map(|b| format!("data:image/png;base64,{b}")));

    // 2. Mobile 390x844
    let _ = cdp_call(
        &sess.ws_url,
        "Emulation.setDeviceMetricsOverride",
        json!({ "width": 390, "height": 844, "deviceScaleFactor": 2, "mobile": true }),
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_millis(180)).await;
    let mob_res = cdp_call(
        &sess.ws_url,
        "Runtime.evaluate",
        json!({ "expression": check_expr, "returnByValue": true }),
    )
    .await?;
    let mob_v: Value = mob_res
        .pointer("/result/value")
        .and_then(|v| v.as_str())
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(json!({}));
    let mobile_overflow = mob_v.get("overflow").and_then(|v| v.as_bool()).unwrap_or(false);

    let _ = cdp_call(&sess.ws_url, "Emulation.clearDeviceMetricsOverride", json!({})).await;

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
    fn seeds_work_and_personal_profiles_and_guards_dangerous_external_actions() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let profiles = list_browser_profiles(&db).unwrap();
        assert!(profiles.iter().any(|p| p.id == "prof_work" && p.name == "Work"));
        assert!(profiles.iter().any(|p| p.id == "prof_personal" && p.name == "Personal"));
        assert!(profiles[0].user_data_dir.contains("browser-profiles"));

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
        let profiles = list_browser_profiles(&db).unwrap();
        let work = profiles.iter().find(|p| p.id == "prof_work").unwrap().clone();
        let personal = profiles.iter().find(|p| p.id == "prof_personal").unwrap().clone();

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
                profile_id: "prof_work".into(),
                profile_dir: PathBuf::from(&work.user_data_dir),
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
        let res_cdp = resolve_browser_run_profile_target(&db, &mgr, Some("prof_work"), None).await;
        assert_eq!(res_cdp.strategy, "cdp_attach");
        assert!(res_cdp.lock_collision_avoided);
        assert!(res_cdp.profile_dir.is_none());
        assert_eq!(res_cdp.cdp_url.as_deref(), Some(format!("http://127.0.0.1:{cdp_port}").as_str()));

        // 2. Targeting a DIFFERENT profile uses persistent_dir cleanly
        let res_other = resolve_browser_run_profile_target(&db, &mgr, Some("prof_personal"), None).await;
        assert_eq!(res_other.strategy, "persistent_dir");
        assert!(!res_other.lock_collision_avoided);
        assert_eq!(res_other.profile_dir.as_deref(), Some(personal.user_data_dir.as_str()));
        assert!(res_other.cdp_url.is_none());

        // 3. Held-open profile with dead/unreachable CDP port falls back to ephemeral (no profile_dir lock collision)
        {
            let mut guard = mgr.session.lock().await;
            if let Some(ref mut sess) = *guard {
                sess.port = 1; // unreachable port
            }
        }
        let res_fallback = resolve_browser_run_profile_target(&db, &mgr, None, Some(&work.user_data_dir)).await;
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
        assert_eq!(p_def.lock_status.as_deref(), Some("cdp_attachable"));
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

        // Default permissions: Studio profiles = allow, detected profiles = ask
        assert_eq!(
            evaluate_bot_browser_permission(&db, "bot_koordinator", "prof_work").unwrap(),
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

        // Clone detected profile to Studio Safe Copy
        let cloned = clone_browser_profile_to_safe_copy(&db, &p_work_chrome.id).unwrap();
        assert!(!cloned.is_detected);
        assert_eq!(cloned.kind, "custom");
        assert_eq!(cloned.profile_directory.as_deref(), Some("Default"));
        assert!(cloned.name.contains("Studio Copy"));
        assert!(Path::new(&cloned.user_data_dir).join("Default").join("Cookies").exists());
        assert!(!Path::new(&cloned.user_data_dir).join("Default").join("Cache").exists());
        assert_eq!(
            evaluate_bot_browser_permission(&db, "bot_koordinator", &cloned.id).unwrap(),
            "allow"
        );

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
}
