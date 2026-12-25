use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::Utc;
use quick_xml::events::Event as XmlEvent;
use quick_xml::Reader as XmlReader;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tokio::process::Command;

use crate::db::Database;

pub const COMPANION_PACKAGE: &str = "uz.geminibots.companion";
pub const COMPANION_ACCESSIBILITY_COMPONENT: &str =
    "uz.geminibots.companion/uz.geminibots.companion.GeminiMinisAccessibilityService";
pub const COMPANION_BRIDGE_PORT: u16 = 43219;
pub const DESKTOP_LAN_MESH_PORT: u16 = 43220;
pub const PLATFORM_TOOLS_WIN_URL: &str =
    "https://dl.google.com/android/repository/platform-tools-latest-windows.zip";
pub const DEFAULT_RELEASE_APK_URL: &str =
    "https://github.com/qosimovaumida345-ux/GeminiBots/releases/download/v1.4.5/Gemini.Minis.Companion_1.4.5.apk";
const USB_PAIR_REL_PATH: &str = "/sdcard/Android/data/uz.geminibots.companion/files/usb_pair.token";
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn constant_time_str_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.is_empty() || ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Enumerates local private IPv4 addresses bound to active network interfaces on this host.
pub fn list_local_lan_ipv4s() -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    for target in ["8.8.8.8:80", "192.168.1.1:80", "192.168.0.1:80", "10.0.0.1:80", "172.16.0.1:80"] {
        if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(addr) = sock.local_addr() {
                    let ip = addr.ip().to_string();
                    if !ip.starts_with("127.") && ip != "0.0.0.0" && !ips.contains(&ip) {
                        ips.push(ip);
                    }
                }
            }
        }
    }
    ips
}

#[derive(Debug, Clone)]
pub struct QrPairingSession {
    pub otk: String,
    pub qr_uri: String,
    pub qr_svg: String,
    pub desktop_id: String,
    pub desktop_name: String,
    pub ips: Vec<String>,
    pub lan_port: u16,
    pub expires_at: String,
    pub expires_epoch_s: i64,
    pub claimed_device_id: Option<String>,
    pub claimed_at_epoch_s: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PhoneTransport {
    UsbAdb,
    WifiLan,
    CloudRelay,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdbDeviceEntry {
    pub serial: String,
    pub state: String, // "device" | "unauthorized" | "offline"
    pub model: Option<String>,
    pub product: Option<String>,
    pub device_code: Option<String>,
    pub transport_id: Option<String>,
    pub is_wireless: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhoneBatteryInfo {
    pub level: Option<i32>,
    pub charging: bool,
    pub ac_powered: bool,
    pub usb_powered: bool,
    pub wireless_powered: bool,
    pub temperature_c: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhoneUiRef {
    pub ref_id: String,
    pub text: String,
    pub content_desc: String,
    pub resource_id: String,
    pub class_name: String,
    pub clickable: bool,
    pub editable: bool,
    pub scrollable: bool,
    pub checked: bool,
    pub bounds: [i32; 4], // [left, top, right, bottom]
    pub cx: i32,
    pub cy: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PhoneDeviceInfo {
    pub id: String,
    pub serial: Option<String>,
    pub name: String,
    pub model: String,
    pub android_version: Option<String>,
    pub adb_state: Option<String>,
    pub battery_pct: Option<i32>,
    pub charging: bool,
    pub torch_on: Option<bool>,
    pub local_ip: Option<String>,
    pub lan_port: u16,
    pub companion_installed: bool,
    pub companion_version: Option<String>,
    pub companion_reachable: bool,
    pub accessibility_enabled: bool,
    pub cloud_device_id: Option<String>,
    pub cloud_online: bool,
    pub preferred_transport: String,
    pub available_transports: Vec<String>,
    pub foreground_app: Option<String>,
    pub last_seen_at: String,
    #[serde(skip_serializing)]
    pub pair_token: String,
}

/// Validates that a zip entry path contains no directory traversal or Windows drive components.
pub fn validate_safe_zip_rel_path(raw: &str) -> Result<PathBuf> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.contains(':') {
        return Err(anyhow!("Unsafe zip entry path: {raw}"));
    }
    let mut clean = PathBuf::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(anyhow!("Zip path traversal blocked: {raw}"));
        }
        clean.push(seg);
    }
    if clean.as_os_str().is_empty() {
        return Err(anyhow!("Empty zip path"));
    }
    Ok(clean)
}

/// Parses `adb devices -l` stdout cleanly across USB & Wireless TCP/IP serials.
pub fn parse_adb_devices_output(stdout: &str) -> Vec<AdbDeviceEntry> {
    let mut devices = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with("List of devices")
            || trimmed.starts_with('*')
        {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(serial) = parts.next() else {
            continue;
        };
        let Some(state) = parts.next() else {
            continue;
        };
        let mut model = None;
        let mut product = None;
        let mut device_code = None;
        let mut transport_id = None;
        for token in parts {
            if let Some((k, v)) = token.split_once(':') {
                let clean_v = v.replace('_', " ");
                match k {
                    "model" => model = Some(clean_v),
                    "product" => product = Some(clean_v),
                    "device" => device_code = Some(clean_v),
                    "transport_id" => transport_id = Some(v.to_string()),
                    _ => {}
                }
            }
        }
        devices.push(AdbDeviceEntry {
            serial: serial.to_string(),
            state: state.to_ascii_lowercase(),
            model,
            product,
            device_code,
            transport_id,
            is_wireless: serial.contains(':'),
        });
    }
    devices
}

/// Parses `adb shell dumpsys battery` output for accurate battery % and charging state.
pub fn parse_dumpsys_battery(stdout: &str) -> PhoneBatteryInfo {
    let mut level = None;
    let mut scale = 100i32;
    let mut ac_powered = false;
    let mut usb_powered = false;
    let mut wireless_powered = false;
    let mut status_num = 0i32;
    let mut temp_tenths: Option<i32> = None;

    for line in stdout.lines() {
        let t = line.trim();
        if let Some((k, v)) = t.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            match key {
                "AC powered" => ac_powered = val.eq_ignore_ascii_case("true"),
                "USB powered" => usb_powered = val.eq_ignore_ascii_case("true"),
                "Wireless powered" => wireless_powered = val.eq_ignore_ascii_case("true"),
                "level" => level = val.parse::<i32>().ok(),
                "scale" => scale = val.parse::<i32>().ok().unwrap_or(100).max(1),
                "status" => status_num = val.parse::<i32>().ok().unwrap_or(0),
                "temperature" => temp_tenths = val.parse::<i32>().ok(),
                _ => {}
            }
        }
    }

    let pct = level.map(|lvl| ((lvl * 100) / scale).clamp(0, 100));
    let charging = ac_powered || usb_powered || wireless_powered || status_num == 2;
    PhoneBatteryInfo {
        level: pct,
        charging,
        ac_powered,
        usb_powered,
        wireless_powered,
        temperature_c: temp_tenths.map(|t| t as f32 / 10.0),
    }
}

/// Parses `dumpsys package uz.geminibots.companion` to inspect versionName & versionCode.
pub fn parse_companion_package_info(stdout: &str) -> (bool, Option<String>) {
    if stdout.trim().is_empty()
        || stdout.contains("Unable to find package")
        || !stdout.contains("Package [")
    {
        return (false, None);
    }
    let mut version_name = None;
    let mut version_code = None;
    for line in stdout.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("versionName=") {
            version_name = Some(rest.trim().to_string());
        } else if t.starts_with("versionCode=") {
            if let Some(code_tok) = t.strip_prefix("versionCode=").and_then(|s| s.split_whitespace().next()) {
                version_code = Some(code_tok.to_string());
            }
        }
    }
    let label = match (version_name, version_code) {
        (Some(vn), Some(vc)) => Some(format!("{vn} ({vc})")),
        (Some(vn), None) => Some(vn),
        (None, Some(vc)) => Some(vc),
        (None, None) => None,
    };
    (true, label)
}

/// Non-destructively merges Gemini Minis AccessibilityService into existing `enabled_accessibility_services`.
pub fn merge_accessibility_services(existing: &str, component: &str) -> String {
    let trimmed = existing.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("null") {
        return component.to_string();
    }
    let mut list: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for item in trimmed.split(':') {
        let s = item.trim();
        if !s.is_empty() && !s.eq_ignore_ascii_case("null") && seen.insert(s.to_string()) {
            list.push(s.to_string());
        }
    }
    if seen.insert(component.to_string()) {
        list.push(component.to_string());
    }
    list.join(":")
}

fn parse_android_bounds(raw: &str) -> Option<[i32; 4]> {
    // Format: "[left,top][right,bottom]"
    let inner = raw.trim().strip_prefix('[')?.strip_suffix(']')?;
    let (p1, p2) = inner.split_once("][")?;
    let (l_s, t_s) = p1.split_once(',')?;
    let (r_s, b_s) = p2.split_once(',')?;
    let l = l_s.trim().parse::<i32>().ok()?;
    let t = t_s.trim().parse::<i32>().ok()?;
    let r = r_s.trim().parse::<i32>().ok()?;
    let b = b_s.trim().parse::<i32>().ok()?;
    if r <= l || b <= t {
        return None;
    }
    Some([l, t, r, b])
}

/// Parses `uiautomator dump` XML into compact `@p1..@pN` interactive & labeled refs.
pub fn parse_uiautomator_xml_to_refs(xml: &str, max_refs: usize) -> Vec<PhoneUiRef> {
    let mut reader = XmlReader::from_str(xml);
    let mut refs = Vec::new();
    let mut next_idx = 1usize;

    loop {
        match reader.read_event() {
            Ok(XmlEvent::Start(e)) | Ok(XmlEvent::Empty(e)) => {
                if e.name().as_ref() != b"node" {
                    continue;
                }
                let mut text = String::new();
                let mut desc = String::new();
                let mut res_id = String::new();
                let mut class_name = String::new();
                let mut bounds_str = String::new();
                let mut clickable = false;
                let mut editable = false;
                let mut scrollable = false;
                let mut checked = false;
                let mut enabled = true;

                for attr in e.attributes().flatten() {
                    let key = attr.key.as_ref();
                    let val = attr
                        .decode_and_unescape_value(reader.decoder())
                        .map(|c| c.into_owned())
                        .unwrap_or_default();
                    match key {
                        b"text" => text = val,
                        b"content-desc" => desc = val,
                        b"resource-id" => res_id = val,
                        b"class" => class_name = val,
                        b"bounds" => bounds_str = val,
                        b"clickable" => clickable = val == "true",
                        b"scrollable" => scrollable = val == "true",
                        b"checked" => checked = val == "true",
                        b"enabled" => enabled = val == "true",
                        b"focusable" => {
                            if class_name.contains("EditText") {
                                editable = val == "true";
                            }
                        }
                        _ => {}
                    }
                }
                if class_name.contains("EditText") || class_name.contains("AutoComplete") {
                    editable = true;
                }
                if !enabled {
                    continue;
                }
                let has_label = !text.trim().is_empty() || !desc.trim().is_empty();
                if !(clickable || editable || scrollable || has_label) {
                    continue;
                }
                let Some(bounds) = parse_android_bounds(&bounds_str) else {
                    continue;
                };
                refs.push(PhoneUiRef {
                    ref_id: format!("@p{next_idx}"),
                    text: text.chars().take(120).collect(),
                    content_desc: desc.chars().take(120).collect(),
                    resource_id: res_id
                        .rsplit('/')
                        .next()
                        .unwrap_or(&res_id)
                        .to_string(),
                    class_name: class_name
                        .rsplit('.')
                        .next()
                        .unwrap_or(&class_name)
                        .to_string(),
                    clickable,
                    editable,
                    scrollable,
                    checked,
                    bounds,
                    cx: (bounds[0] + bounds[2]) / 2,
                    cy: (bounds[1] + bounds[3]) / 2,
                });
                next_idx += 1;
                if refs.len() >= max_refs.max(1) {
                    break;
                }
            }
            Ok(XmlEvent::Eof) | Err(_) => break,
            _ => {}
        }
    }
    refs
}

pub fn select_best_transport(
    usb_ready: bool,
    wifi_ready: bool,
    cloud_ready: bool,
) -> Option<PhoneTransport> {
    if usb_ready {
        Some(PhoneTransport::UsbAdb)
    } else if wifi_ready {
        Some(PhoneTransport::WifiLan)
    } else if cloud_ready {
        Some(PhoneTransport::CloudRelay)
    } else {
        None
    }
}

pub fn find_adb_binary(data_dir: &Path) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "adb.exe" } else { "adb" };
    let managed = data_dir.join("platform-tools").join(exe_name);
    if managed.is_file() {
        return Some(managed);
    }

    #[cfg(test)]
    {
        return None;
    }

    #[cfg(not(test))]
    {
        if let Ok(env_adb) = std::env::var("GEMINI_BOTS_ADB_PATH") {
            let p = PathBuf::from(env_adb.trim());
            if p.is_file() {
                return Some(p);
            }
        }

        for key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
            if let Ok(sdk) = std::env::var(key) {
                let candidate = PathBuf::from(sdk.trim()).join("platform-tools").join(exe_name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }

        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let candidate = PathBuf::from(local)
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join(exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }

        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join(exe_name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }

        #[cfg(windows)]
        {
            let fallback = PathBuf::from(r"C:\Android\Sdk\platform-tools\adb.exe");
            if fallback.is_file() {
                return Some(fallback);
            }
        }
        None
    }
}

pub fn locate_companion_apk(data_dir: &Path, runtime_dir: &Path) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(dir) = exe_path.parent() {
            candidates.push(dir.join("resources").join("gemini-minis-companion.apk"));
            candidates.push(dir.join("gemini-minis-companion.apk"));
        }
    }
    candidates.push(runtime_dir.join("resources").join("gemini-minis-companion.apk"));
    candidates.push(
        data_dir
            .join("apks")
            .join("gemini-minis-companion-1.4.5.apk"),
    );
    candidates.push(
        data_dir
            .join("apks")
            .join("gemini-minis-companion.apk"),
    );
    // Repo dev paths when running from workspace root
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(
            cwd.join("apps")
                .join("android")
                .join("app")
                .join("build")
                .join("outputs")
                .join("apk")
                .join("release")
                .join("app-release.apk"),
        );
        candidates.push(
            cwd.join("apps")
                .join("android")
                .join("app")
                .join("build")
                .join("outputs")
                .join("apk")
                .join("debug")
                .join("app-debug.apk"),
        );
    }
    candidates.into_iter().find(|p| p.is_file())
}

pub struct PhoneBridge {
    pub db: Arc<Database>,
    pub data_dir: PathBuf,
    pub runtime_dir: PathBuf,
    pub devices: Arc<Mutex<Vec<PhoneDeviceInfo>>>,
    pub http: reqwest::Client,
    lan_probe_http: reqwest::Client,
    qr_session: Arc<Mutex<Option<QrPairingSession>>>,
    install_lock: Arc<tokio::sync::Mutex<()>>,
    adb_lock: Arc<tokio::sync::Mutex<()>>,
    adb_forward_ports: Arc<Mutex<HashMap<String, u16>>>,
}

impl PhoneBridge {
    pub fn new(db: Arc<Database>, data_dir: PathBuf, runtime_dir: PathBuf) -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(4))
            .timeout(std::time::Duration::from_secs(18))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let lan_probe_http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_millis(850))
            .timeout(std::time::Duration::from_millis(1600))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            db,
            data_dir,
            runtime_dir,
            devices: Arc::new(Mutex::new(Vec::new())),
            http,
            lan_probe_http,
            qr_session: Arc::new(Mutex::new(None)),
            install_lock: Arc::new(tokio::sync::Mutex::new(())),
            adb_lock: Arc::new(tokio::sync::Mutex::new(())),
            adb_forward_ports: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn allocate_usb_forward_port(&self, serial: &str) -> u16 {
        let key = serial.trim();
        if key.is_empty() {
            return COMPANION_BRIDGE_PORT;
        }
        let Ok(mut map) = self.adb_forward_ports.lock() else {
            return COMPANION_BRIDGE_PORT;
        };
        if let Some(&port) = map.get(key) {
            return port;
        }
        let slot = (map.len() as u16) % 32;
        let port = COMPANION_BRIDGE_PORT.saturating_add(slot);
        map.insert(key.to_string(), port);
        port
    }

    pub fn get_auto_install_apk(&self) -> bool {
        self.db
            .conn
            .lock()
            .ok()
            .and_then(|conn| {
                conn.query_row(
                    "SELECT value FROM settings WHERE scope = 'global' AND key = 'phone_auto_install_apk' LIMIT 1",
                    [],
                    |r| r.get::<_, String>(0),
                )
                .ok()
            })
            .is_some_and(|v| v.trim() == "1" || v.eq_ignore_ascii_case("true"))
    }

    pub fn set_auto_install_apk(&self, enabled: bool) -> Result<bool> {
        let conn = self
            .db
            .conn
            .lock()
            .map_err(|_| anyhow!("DB lock poisoned"))?;
        conn.execute(
            "INSERT OR REPLACE INTO settings(scope, key, value, updated_at) VALUES ('global', 'phone_auto_install_apk', ?1, ?2)",
            params![if enabled { "1" } else { "0" }, Utc::now().to_rfc3339()],
        )?;
        Ok(enabled)
    }

    async fn run_adb(&self, adb: &Path, args: &[&str], timeout_secs: u64) -> Result<Vec<u8>> {
        let mut cmd = Command::new(adb);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = cmd.spawn().map_err(|e| anyhow!("Failed to run adb: {e}"))?;
        let out = tokio::time::timeout(
            std::time::Duration::from_secs(timeout_secs.max(3)),
            child.wait_with_output(),
        )
        .await
        .map_err(|_| anyhow!("adb {} timed out", args.join(" ")))??;

        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            return Err(anyhow!(
                "adb {} failed: {}",
                args.join(" "),
                if stderr.is_empty() { stdout } else { stderr }
            ));
        }
        Ok(out.stdout)
    }

    async fn run_adb_text(&self, adb: &Path, args: &[&str], timeout_secs: u64) -> Result<String> {
        let bytes = self.run_adb(adb, args, timeout_secs).await?;
        Ok(String::from_utf8_lossy(&bytes).to_string())
    }

    pub async fn install_adb_tools(&self) -> Result<Value> {
        let _guard = self.adb_lock.lock().await;
        if let Some(existing) = find_adb_binary(&self.data_dir) {
            let ver = self
                .run_adb_text(&existing, &["version"], 8)
                .await
                .unwrap_or_default();
            return Ok(json!({
                "ok": true,
                "already_installed": true,
                "adb_path": existing.to_string_lossy(),
                "version": ver.lines().next().unwrap_or("adb ready"),
            }));
        }

        let dl_client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .timeout(std::time::Duration::from_secs(180))
            .build()?;
        let resp = dl_client.get(PLATFORM_TOOLS_WIN_URL).send().await?;
        if !resp.status().is_success() {
            return Err(anyhow!(
                "Failed downloading Google platform-tools: HTTP {}",
                resp.status()
            ));
        }
        let zip_bytes = resp.bytes().await?.to_vec();
        let data_dir = self.data_dir.clone();

        tokio::task::spawn_blocking(move || -> Result<()> {
            let reader = Cursor::new(zip_bytes);
            let mut archive = zip::ZipArchive::new(reader)?;
            std::fs::create_dir_all(&data_dir)?;
            for i in 0..archive.len() {
                let mut file = archive.by_index(i)?;
                let rel = validate_safe_zip_rel_path(file.name())?;
                let dest = data_dir.join(&rel);
                if file.is_dir() {
                    std::fs::create_dir_all(&dest)?;
                } else {
                    if let Some(parent) = dest.parent() {
                        std::fs::create_dir_all(parent)?;
                    }
                    let mut buf = Vec::with_capacity(file.size().min(32 * 1024 * 1024) as usize);
                    file.read_to_end(&mut buf)?;
                    std::fs::write(&dest, buf)?;
                }
            }
            Ok(())
        })
        .await??;

        let installed = find_adb_binary(&self.data_dir)
            .ok_or_else(|| anyhow!("adb.exe was not found after extracting platform-tools"))?;
        let ver = self
            .run_adb_text(&installed, &["version"], 8)
            .await
            .unwrap_or_default();
        Ok(json!({
            "ok": true,
            "installed": true,
            "adb_path": installed.to_string_lossy(),
            "version": ver.lines().next().unwrap_or("adb ready"),
        }))
    }

    async fn ensure_or_find_adb(&self) -> Result<PathBuf> {
        if let Some(p) = find_adb_binary(&self.data_dir) {
            return Ok(p);
        }
        Err(anyhow!(
            "ADB (Android Debug Bridge) is not installed yet. Click 'Install ADB Tools' in Phone Dock first."
        ))
    }

    pub async fn pair_wireless_adb(&self, host_port: &str, code: &str) -> Result<Value> {
        let adb = self.ensure_or_find_adb().await?;
        let hp = host_port.trim();
        let c = code.trim();
        if hp.is_empty() || c.is_empty() {
            return Err(anyhow!("host:port and 6-digit pairing code are required"));
        }
        let out = self.run_adb_text(&adb, &["pair", hp, c], 20).await?;
        Ok(json!({ "ok": true, "output": out.trim(), "host_port": hp }))
    }

    pub async fn connect_wireless_adb(&self, host_port: &str) -> Result<Value> {
        let adb = self.ensure_or_find_adb().await?;
        let hp = host_port.trim();
        if hp.is_empty() {
            return Err(anyhow!("host:port is required for wireless ADB connect"));
        }
        let out = self.run_adb_text(&adb, &["connect", hp], 15).await?;
        let _ = self.refresh_status().await;
        Ok(json!({ "ok": true, "output": out.trim(), "host_port": hp }))
    }

    async fn ensure_usb_pair_and_forward(&self, adb: &Path, serial: &str, token: &str) -> bool {
        let local_port = self.allocate_usb_forward_port(serial);
        let local_spec = format!("tcp:{local_port}");
        let remote_spec = format!("tcp:{COMPANION_BRIDGE_PORT}");
        if self
            .run_adb(adb, &["-s", serial, "forward", &local_spec, &remote_spec], 8)
            .await
            .is_err()
        {
            return false;
        }
        // Write USB pair token safely into Android app's private external storage directory
        let sh_cmd = format!(
            "mkdir -p /sdcard/Android/data/{COMPANION_PACKAGE}/files && printf '%s' '{token}' > {USB_PAIR_REL_PATH}"
        );
        let _ = self
            .run_adb(adb, &["-s", serial, "shell", &sh_cmd], 8)
            .await;

        let health_url = format!("http://127.0.0.1:{local_port}/health");
        if let Ok(resp) = self.http.get(&health_url).send().await {
            return resp.status().is_success();
        }
        false
    }

    fn load_persisted_devices(&self) -> Vec<PhoneDeviceInfo> {
        let Ok(conn) = self.db.conn.lock() else {
            return Vec::new();
        };
        let mut stmt = match conn.prepare(
            "SELECT id, serial, name, model, android_version, battery_pct, charging, local_ip, lan_port, pair_token, cloud_device_id, companion_installed, companion_version, accessibility_enabled, last_seen_at
             FROM phone_devices ORDER BY last_seen_at DESC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        let rows = stmt
            .query_map([], |r| {
                let id: String = r.get(0)?;
                let serial: Option<String> = r.get(1)?;
                let name: String = r.get(2)?;
                let model: String = r.get(3)?;
                let android_version: Option<String> = r.get(4)?;
                let battery_pct: Option<i32> = r.get(5)?;
                let charging: i64 = r.get(6)?;
                let local_ip: Option<String> = r.get(7)?;
                let lan_port: i64 = r.get(8)?;
                let pair_token: String = r.get(9)?;
                let cloud_device_id: Option<String> = r.get(10)?;
                let companion_installed: i64 = r.get(11)?;
                let companion_version: Option<String> = r.get(12)?;
                let accessibility_enabled: i64 = r.get(13)?;
                let last_seen_at: String = r.get(14)?;
                Ok(PhoneDeviceInfo {
                    id,
                    serial,
                    name,
                    model,
                    android_version,
                    adb_state: None,
                    battery_pct,
                    charging: charging != 0,
                    torch_on: None,
                    local_ip,
                    lan_port: u16::try_from(lan_port).unwrap_or(COMPANION_BRIDGE_PORT),
                    companion_installed: companion_installed != 0,
                    companion_version,
                    companion_reachable: false,
                    accessibility_enabled: accessibility_enabled != 0,
                    cloud_device_id,
                    cloud_online: false,
                    preferred_transport: "offline".into(),
                    available_transports: Vec::new(),
                    foreground_app: None,
                    last_seen_at,
                    pair_token,
                })
            })
            .ok();
        let Some(iter) = rows else {
            return Vec::new();
        };
        iter.filter_map(|x| x.ok()).collect()
    }

    fn save_device(&self, dev: &PhoneDeviceInfo) {
        if let Ok(conn) = self.db.conn.lock() {
            let _ = conn.execute(
                "INSERT OR REPLACE INTO phone_devices(
                   id, serial, name, model, android_version, battery_pct, charging,
                   local_ip, lan_port, pair_token, cloud_device_id, companion_installed,
                   companion_version, accessibility_enabled, last_transport, last_seen_at
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
                params![
                    dev.id,
                    dev.serial,
                    dev.name,
                    dev.model,
                    dev.android_version,
                    dev.battery_pct,
                    if dev.charging { 1 } else { 0 },
                    dev.local_ip,
                    dev.lan_port as i64,
                    dev.pair_token,
                    dev.cloud_device_id,
                    if dev.companion_installed { 1 } else { 0 },
                    dev.companion_version,
                    if dev.accessibility_enabled { 1 } else { 0 },
                    dev.preferred_transport,
                    dev.last_seen_at,
                ],
            );
        }
    }

    pub fn cached_status_snapshot(&self) -> Value {
        let adb_path = find_adb_binary(&self.data_dir);
        let apk_path = locate_companion_apk(&self.data_dir, &self.runtime_dir);
        let auto_install = self.get_auto_install_apk();
        let live_list: Vec<PhoneDeviceInfo> = self
            .devices
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        json!({
            "adb_installed": adb_path.is_some(),
            "adb_path": adb_path.map(|p| p.to_string_lossy().to_string()),
            "apk_available": apk_path.is_some(),
            "apk_path": apk_path.map(|p| p.to_string_lossy().to_string()),
            "auto_install_apk": auto_install,
            "devices": live_list,
            "cached": true,
        })
    }

    pub async fn refresh_status(&self) -> Value {
        let adb_path = find_adb_binary(&self.data_dir);
        let apk_path = locate_companion_apk(&self.data_dir, &self.runtime_dir);
        let auto_install = self.get_auto_install_apk();

        let mut merged: HashMap<String, PhoneDeviceInfo> = HashMap::new();
        for mut saved in self.load_persisted_devices() {
            // Clear all volatile telemetry until an active live transport verifies it
            saved.adb_state = None;
            saved.battery_pct = None;
            saved.charging = false;
            saved.torch_on = None;
            saved.foreground_app = None;
            saved.companion_reachable = false;
            saved.accessibility_enabled = false;
            saved.cloud_online = false;
            saved.available_transports.clear();
            saved.preferred_transport = "offline".into();
            merged.insert(saved.id.clone(), saved);
        }

        // 1. Inspect USB & Wireless ADB devices
        if let Some(ref adb) = adb_path {
            if let Ok(raw) = self.run_adb_text(adb, &["devices", "-l"], 8).await {
                for entry in parse_adb_devices_output(&raw) {
                    let dev_id = format!(
                        "phone_{}",
                        entry
                            .serial
                            .chars()
                            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
                            .collect::<String>()
                    );
                    let existing = merged.get(&dev_id).cloned();
                    let pair_token = existing
                        .as_ref()
                        .map(|d| d.pair_token.clone())
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| format!("gmbp_{}", uuid::Uuid::new_v4().simple()));

                    let mut info = existing.unwrap_or(PhoneDeviceInfo {
                        id: dev_id.clone(),
                        serial: Some(entry.serial.clone()),
                        name: entry
                            .model
                            .clone()
                            .unwrap_or_else(|| format!("Android ({})", entry.serial)),
                        model: entry.model.clone().unwrap_or_default(),
                        android_version: None,
                        adb_state: Some(entry.state.clone()),
                        battery_pct: None,
                        charging: false,
                        torch_on: None,
                        local_ip: None,
                        lan_port: COMPANION_BRIDGE_PORT,
                        companion_installed: false,
                        companion_version: None,
                        companion_reachable: false,
                        accessibility_enabled: false,
                        cloud_device_id: None,
                        cloud_online: false,
                        preferred_transport: "offline".into(),
                        available_transports: Vec::new(),
                        foreground_app: None,
                        last_seen_at: Utc::now().to_rfc3339(),
                        pair_token,
                    });
                    info.serial = Some(entry.serial.clone());
                    info.adb_state = Some(entry.state.clone());
                    if let Some(m) = entry.model {
                        if !m.is_empty() {
                            info.model = m.clone();
                            info.name = m;
                        }
                    }

                    if entry.state == "device" {
                        info.available_transports.push("usb_adb".into());
                        info.last_seen_at = Utc::now().to_rfc3339();
                        if let Ok(rel) = self
                            .run_adb_text(
                                adb,
                                &["-s", &entry.serial, "shell", "getprop", "ro.build.version.release"],
                                6,
                            )
                            .await
                        {
                            let v = rel.trim();
                            if !v.is_empty() {
                                info.android_version = Some(v.to_string());
                            }
                        }
                        if let Ok(batt_raw) = self
                            .run_adb_text(adb, &["-s", &entry.serial, "shell", "dumpsys", "battery"], 6)
                            .await
                        {
                            let b = parse_dumpsys_battery(&batt_raw);
                            info.battery_pct = b.level;
                            info.charging = b.charging;
                        }
                        if let Ok(pkg_raw) = self
                            .run_adb_text(
                                adb,
                                &["-s", &entry.serial, "shell", "dumpsys", "package", COMPANION_PACKAGE],
                                8,
                            )
                            .await
                        {
                            let (inst, ver) = parse_companion_package_info(&pkg_raw);
                            info.companion_installed = inst;
                            info.companion_version = ver;
                        }
                        if let Ok(acc_raw) = self
                            .run_adb_text(
                                adb,
                                &[
                                    "-s",
                                    &entry.serial,
                                    "shell",
                                    "settings",
                                    "get",
                                    "secure",
                                    "enabled_accessibility_services",
                                ],
                                6,
                            )
                            .await
                        {
                            info.accessibility_enabled = acc_raw.contains(COMPANION_PACKAGE);
                        }
                        // Opt-in automatic APK install on USB connect if missing
                        if !info.companion_installed && auto_install && apk_path.is_some() {
                            if self
                                .install_companion_apk_inner(Some(&entry.serial), false, Some(&info.pair_token))
                                .await
                                .is_ok()
                            {
                                info.companion_installed = true;
                            }
                        }
                        if info.companion_installed {
                            info.companion_reachable = self
                                .ensure_usb_pair_and_forward(adb, &entry.serial, &info.pair_token)
                                .await;
                        }
                        self.save_device(&info);
                    }
                    merged.insert(info.id.clone(), info);
                }
            }
        }

        // 2. Probe paired Wi-Fi LAN endpoints
        let keys: Vec<String> = merged.keys().cloned().collect();
        for k in keys {
            if let Some(dev) = merged.get(&k).cloned() {
                if let Some(ref ip) = dev.local_ip {
                    let url = format!("http://{}:{}/health", ip, dev.lan_port);
                    if let Ok(resp) = self.lan_probe_http.get(&url).send().await {
                        if resp.status().is_success() {
                            if let Ok(v) = resp.json::<Value>().await {
                                if let Some(entry) = merged.get_mut(&k) {
                                    if !entry.available_transports.contains(&"wifi_lan".to_string()) {
                                        entry.available_transports.push("wifi_lan".into());
                                    }
                                    entry.companion_reachable = true;
                                    entry.companion_installed = true;
                                    if let Some(lvl) = v.get("battery_pct").and_then(|x| x.as_i64()) {
                                        entry.battery_pct = Some(lvl as i32);
                                    }
                                    if let Some(ch) = v.get("charging").and_then(|x| x.as_bool()) {
                                        entry.charging = ch;
                                    }
                                    if let Some(t) = v.get("torch_on").and_then(|x| x.as_bool()) {
                                        entry.torch_on = Some(t);
                                    }
                                    if let Some(acc) =
                                        v.get("accessibility_enabled").and_then(|x| x.as_bool())
                                    {
                                        entry.accessibility_enabled = acc;
                                    }
                                    entry.last_seen_at = Utc::now().to_rfc3339();
                                    self.save_device(entry);
                                }
                            }
                        }
                    }
                }
            }
        }

        // 3. Merge live Internet Cloud Relay Android devices
        if let Ok(cloud_devs) = crate::device_mesh_sync::list_cloud_devices(&self.db).await {
            for cd in cloud_devs {
                if cd.get("device_type").and_then(|v| v.as_str()) != Some("android") {
                    continue;
                }
                let Some(cid) = cd.get("id").and_then(|v| v.as_str()) else {
                    continue;
                };
                let online = cd.get("online").and_then(|v| v.as_bool()).unwrap_or(false);
                let cname = cd
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Android Phone")
                    .to_string();
                let cmodel = cd
                    .get("model")
                    .and_then(|v| v.as_str())
                    .unwrap_or(&cname)
                    .to_string();
                let telem = cd.get("telemetry").cloned().unwrap_or(json!({}));

                // Match existing entry by cloud_device_id or model name
                let match_key = merged
                    .iter()
                    .find(|(_, d)| {
                        d.cloud_device_id.as_deref() == Some(cid)
                            || (!cmodel.is_empty() && d.model.eq_ignore_ascii_case(&cmodel))
                    })
                    .map(|(id, _)| id.clone())
                    .unwrap_or_else(|| cid.to_string());

                let mut info = merged.get(&match_key).cloned().unwrap_or(PhoneDeviceInfo {
                    id: match_key.clone(),
                    serial: None,
                    name: cname.clone(),
                    model: cmodel.clone(),
                    android_version: None,
                    adb_state: None,
                    battery_pct: None,
                    charging: false,
                    torch_on: None,
                    local_ip: cd.get("local_ip").and_then(|v| v.as_str()).map(String::from),
                    lan_port: cd
                        .get("lan_port")
                        .and_then(|v| v.as_u64())
                        .and_then(|p| u16::try_from(p).ok())
                        .unwrap_or(COMPANION_BRIDGE_PORT),
                    companion_installed: true,
                    companion_version: cd
                        .get("app_version")
                        .and_then(|v| v.as_str())
                        .map(String::from),
                    companion_reachable: false,
                    accessibility_enabled: false,
                    cloud_device_id: Some(cid.to_string()),
                    cloud_online: online,
                    preferred_transport: "offline".into(),
                    available_transports: Vec::new(),
                    foreground_app: None,
                    last_seen_at: Utc::now().to_rfc3339(),
                    pair_token: String::new(),
                });
                info.cloud_device_id = Some(cid.to_string());
                info.cloud_online = online;
                if online {
                    if !info.available_transports.contains(&"cloud_relay".to_string()) {
                        info.available_transports.push("cloud_relay".into());
                    }
                    if let Some(bp) = telem.get("battery_pct").and_then(|v| v.as_i64()) {
                        info.battery_pct = Some(bp as i32);
                    }
                    if let Some(ch) = telem.get("charging").and_then(|v| v.as_bool()) {
                        info.charging = ch;
                    }
                    if let Some(t) = telem.get("torch_on").and_then(|v| v.as_bool()) {
                        info.torch_on = Some(t);
                    }
                    if let Some(fg) = telem.get("foreground_app").and_then(|v| v.as_str()) {
                        info.foreground_app = Some(fg.to_string());
                    }
                    if let Some(acc) = telem.get("accessibility_enabled").and_then(|v| v.as_bool()) {
                        info.accessibility_enabled = acc;
                    }
                    info.last_seen_at = Utc::now().to_rfc3339();
                }
                merged.insert(info.id.clone(), info);
            }
        }

        let mut all_list: Vec<PhoneDeviceInfo> = merged
            .into_values()
            .map(|mut d| {
                let best = select_best_transport(
                    d.adb_state.as_deref() == Some("device"),
                    d.available_transports.contains(&"wifi_lan".to_string()),
                    d.cloud_online,
                );
                d.preferred_transport = match best {
                    Some(PhoneTransport::UsbAdb) => "usb_adb".into(),
                    Some(PhoneTransport::WifiLan) => "wifi_lan".into(),
                    Some(PhoneTransport::CloudRelay) => "cloud_relay".into(),
                    None => d
                        .adb_state
                        .clone()
                        .unwrap_or_else(|| "offline".into()),
                };
                d
            })
            .collect();
        all_list.sort_by(|a, b| b.last_seen_at.cmp(&a.last_seen_at));

        // Only surface actively connected or plugged-in devices in `devices`; keep offline paired history cleanly separated.
        let mut live_list: Vec<PhoneDeviceInfo> = Vec::new();
        let mut saved_offline: Vec<Value> = Vec::new();
        for d in all_list {
            if d.preferred_transport == "offline" {
                saved_offline.push(json!({
                    "id": d.id,
                    "name": d.name,
                    "model": d.model,
                    "local_ip": d.local_ip,
                    "last_seen_at": d.last_seen_at,
                    "preferred_transport": "offline",
                }));
            } else {
                live_list.push(d);
            }
        }

        if let Ok(mut guard) = self.devices.lock() {
            *guard = live_list.clone();
        }

        json!({
            "adb_installed": adb_path.is_some(),
            "adb_path": adb_path.map(|p| p.to_string_lossy().to_string()),
            "apk_available": apk_path.is_some(),
            "apk_path": apk_path.map(|p| p.to_string_lossy().to_string()),
            "auto_install_apk": auto_install,
            "devices": live_list,
            "saved_offline_devices": saved_offline,
        })
    }

    pub async fn forget_device(&self, device_id: Option<&str>, all_offline: bool) -> Result<Value> {
        let mut deleted = 0usize;
        if let Some(did) = device_id.map(str::trim).filter(|s| !s.is_empty()) {
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            deleted = conn.execute("DELETE FROM phone_devices WHERE id = ?1", params![did])?;
        } else if all_offline {
            let _ = self.refresh_status().await;
            let live_ids: HashSet<String> = self
                .devices
                .lock()
                .map(|g| g.iter().map(|d| d.id.clone()).collect())
                .unwrap_or_default();
            let conn = self.db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            let all_saved = {
                let mut stmt = conn.prepare("SELECT id FROM phone_devices")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.filter_map(|x| x.ok()).collect::<Vec<_>>()
            };
            for id in all_saved {
                if !live_ids.contains(&id) {
                    deleted += conn.execute("DELETE FROM phone_devices WHERE id = ?1", params![id])?;
                }
            }
        }
        let status = self.refresh_status().await;
        Ok(json!({ "ok": true, "deleted": deleted, "status": status }))
    }

    pub fn get_or_create_desktop_lan_token(&self) -> String {
        if let Ok(conn) = self.db.conn.lock() {
            if let Ok(tok) = conn.query_row(
                "SELECT value FROM settings WHERE scope = 'global' AND key = 'mesh_desktop_lan_token' LIMIT 1",
                [],
                |r| r.get::<_, String>(0),
            ) {
                if tok.trim().len() >= 16 {
                    return tok.trim().to_string();
                }
            }
            let generated = format!(
                "gmdl_{}{}",
                uuid::Uuid::new_v4().simple(),
                &uuid::Uuid::new_v4().simple().to_string()[..8]
            );
            let _ = conn.execute(
                "INSERT OR REPLACE INTO settings(scope, key, value, updated_at) VALUES ('global', 'mesh_desktop_lan_token', ?1, ?2)",
                params![generated, Utc::now().to_rfc3339()],
            );
            return generated;
        }
        format!("gmdl_{}", uuid::Uuid::new_v4().simple())
    }

    pub fn verify_desktop_lan_bearer(&self, auth_header: Option<&str>) -> bool {
        let Some(raw) = auth_header else {
            return false;
        };
        let trimmed = raw.trim();
        let supplied = if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("Bearer ") {
            trimmed[7..].trim()
        } else {
            return false;
        };
        let expected = self.get_or_create_desktop_lan_token();
        constant_time_str_eq(supplied, &expected)
    }

    /// Creates a short-lived QR pairing session URI (`gminis://pair?...`) + crisp SVG QR matrix.
    pub fn create_qr_pairing_session(&self, lan_port: u16) -> Result<Value> {
        let otk = format!("gmotk_{}", uuid::Uuid::new_v4().simple());
        let ips = list_local_lan_ipv4s();
        let desktop_id = crate::device_mesh_sync::resolve_desktop_device_id(&self.db);
        let desktop_name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows-PC".into());
        let cloud_url = crate::providers::cloud_base_url().trim_end_matches('/').to_string();
        let enc = |s: &str| -> String { url::form_urlencoded::byte_serialize(s.as_bytes()).collect() };
        let qr_uri = format!(
            "gminis://pair?v=1&ips={}&port={}&otk={}&pc_id={}&pc_name={}&cloud={}",
            enc(&ips.join(",")),
            lan_port,
            enc(&otk),
            enc(&desktop_id),
            enc(&desktop_name),
            enc(&cloud_url),
        );
        let code = qrcode::QrCode::new(qr_uri.as_bytes())
            .map_err(|e| anyhow!("QR encode failed: {e}"))?;
        let qr_svg = code
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(220, 220)
            .dark_color(qrcode::render::svg::Color("#090A0F"))
            .light_color(qrcode::render::svg::Color("#FFFFFF"))
            .build();

        let now_epoch = Utc::now().timestamp();
        let expires_epoch = now_epoch + 300;
        let expires_at = (Utc::now() + chrono::Duration::seconds(300)).to_rfc3339();
        let sess = QrPairingSession {
            otk,
            qr_uri: qr_uri.clone(),
            qr_svg: qr_svg.clone(),
            desktop_id: desktop_id.clone(),
            desktop_name: desktop_name.clone(),
            ips: ips.clone(),
            lan_port,
            expires_at: expires_at.clone(),
            expires_epoch_s: expires_epoch,
            claimed_device_id: None,
            claimed_at_epoch_s: None,
        };
        if let Ok(mut guard) = self.qr_session.lock() {
            *guard = Some(sess);
        }
        Ok(json!({
            "ok": true,
            "qr_uri": qr_uri,
            "qr_svg": qr_svg,
            "ips": ips,
            "lan_port": lan_port,
            "desktop_id": desktop_id,
            "desktop_name": desktop_name,
            "expires_at": expires_at,
            "expires_in_secs": 300,
            "claimed_device_id": Value::Null,
        }))
    }

    pub fn validate_and_claim_qr(
        &self,
        body: &Value,
        peer_ip: Option<&str>,
    ) -> Result<(PhoneDeviceInfo, String)> {
        let supplied_otk = body
            .get("otk")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if supplied_otk.is_empty() {
            return Err(anyhow!("Missing one-time QR token (otk)"));
        }

        let phone_id_raw = body
            .get("phone_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let fallback_id = format!("phone_qr_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
        let dev_id = if !phone_id_raw.is_empty() {
            phone_id_raw.to_string()
        } else {
            fallback_id
        };

        let now_epoch = Utc::now().timestamp();
        {
            let mut guard = self.qr_session.lock().map_err(|_| anyhow!("QR lock poisoned"))?;
            let Some(ref mut sess) = *guard else {
                return Err(anyhow!("No active QR pairing session on desktop; refresh QR code and retry."));
            };
            if now_epoch > sess.expires_epoch_s {
                return Err(anyhow!("QR pairing session expired; generate a fresh QR code."));
            }
            if !constant_time_str_eq(supplied_otk, &sess.otk) {
                return Err(anyhow!("Invalid QR pairing token"));
            }
            if let Some(ref prev_dev) = sess.claimed_device_id {
                let recently_claimed = sess
                    .claimed_at_epoch_s
                    .is_some_and(|t| now_epoch.saturating_sub(t) <= 12);
                if prev_dev != &dev_id || !recently_claimed {
                    return Err(anyhow!("QR pairing code already used; generate a new QR code."));
                }
            }
            sess.claimed_device_id = Some(dev_id.clone());
            sess.claimed_at_epoch_s = Some(now_epoch);
        }

        let model = body
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("Android Phone")
            .to_string();
        let name = body
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&model)
            .to_string();
        let local_ip = body
            .get("local_ip")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                peer_ip
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != "127.0.0.1")
                    .map(String::from)
            });
        let lan_port = body
            .get("lan_port")
            .and_then(|v| v.as_u64())
            .and_then(|p| u16::try_from(p).ok())
            .unwrap_or(COMPANION_BRIDGE_PORT);
        let phone_token = body
            .get("phone_token")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        let dev = PhoneDeviceInfo {
            id: dev_id,
            serial: None,
            name,
            model,
            android_version: body
                .get("android_version")
                .and_then(|v| v.as_str())
                .map(String::from),
            adb_state: None,
            battery_pct: body.get("battery_pct").and_then(|v| v.as_i64()).map(|n| n as i32),
            charging: body.get("charging").and_then(|v| v.as_bool()).unwrap_or(false),
            torch_on: body.get("torch_on").and_then(|v| v.as_bool()),
            local_ip,
            lan_port,
            companion_installed: true,
            companion_version: body.get("app_version").and_then(|v| v.as_str()).map(String::from),
            companion_reachable: true,
            accessibility_enabled: body
                .get("accessibility_enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            cloud_device_id: body
                .get("cloud_device_id")
                .and_then(|v| v.as_str())
                .map(String::from),
            cloud_online: false,
            preferred_transport: "wifi_lan".into(),
            available_transports: vec!["wifi_lan".into()],
            foreground_app: None,
            last_seen_at: Utc::now().to_rfc3339(),
            pair_token: phone_token,
        };
        self.save_device(&dev);
        if let Ok(mut guard) = self.devices.lock() {
            if let Some(slot) = guard.iter_mut().find(|d| d.id == dev.id) {
                *slot = dev.clone();
            } else {
                guard.insert(0, dev.clone());
            }
        }
        let lan_tok = self.get_or_create_desktop_lan_token();
        Ok((dev, lan_tok))
    }

    /// Scans local /24 subnet concurrently (~900ms) for Gemini Minis Android bridges on port 43219.
    pub async fn discover_wifi_phones(&self) -> Result<Value> {
        let local_ips = list_local_lan_ipv4s();
        let saved = self.load_persisted_devices();
        let probe_client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_millis(450))
            .timeout(std::time::Duration::from_millis(750))
            .build()
            .unwrap_or_else(|_| self.lan_probe_http.clone());

        let sem = Arc::new(tokio::sync::Semaphore::new(40));
        let mut tasks = Vec::new();
        let mut probed_hosts = HashSet::new();

        for lip in &local_ips {
            let parts: Vec<&str> = lip.split('.').collect();
            if parts.len() != 4 {
                continue;
            }
            let prefix = format!("{}.{}.{}", parts[0], parts[1], parts[2]);
            for last in 1..=254u8 {
                let candidate = format!("{prefix}.{last}");
                if &candidate == lip || !probed_hosts.insert(candidate.clone()) {
                    continue;
                }
                let cl = probe_client.clone();
                let permit_sem = sem.clone();
                tasks.push(tokio::spawn(async move {
                    let _permit = permit_sem.acquire().await.ok()?;
                    let url = format!("http://{candidate}:{COMPANION_BRIDGE_PORT}/health");
                    let resp = cl.get(&url).send().await.ok()?;
                    if !resp.status().is_success() {
                        return None;
                    }
                    let val: Value = resp.json().await.ok()?;
                    if val.get("ok").and_then(|v| v.as_bool()) == Some(true)
                        && val.get("cloud_device_id").is_some()
                    {
                        Some((candidate, val))
                    } else {
                        None
                    }
                }));
            }
        }

        let results = futures::future::join_all(tasks).await;
        let mut discovered: Vec<Value> = Vec::new();
        let mut reconnected = 0usize;

        for item in results.into_iter().flatten().flatten() {
            let (ip, info) = item;
            let cid = info.get("cloud_device_id").and_then(|v| v.as_str()).unwrap_or("");
            let model = info.get("model").and_then(|v| v.as_str()).unwrap_or("Android Phone");
            let mut auto_paired = false;
            if let Some(mut matched) = saved.iter().find(|s| {
                (!cid.is_empty() && s.cloud_device_id.as_deref() == Some(cid))
                    || s.local_ip.as_deref() == Some(ip.as_str())
            }).cloned() {
                if !matched.pair_token.is_empty() {
                    matched.local_ip = Some(ip.clone());
                    matched.last_seen_at = Utc::now().to_rfc3339();
                    matched.companion_reachable = true;
                    matched.preferred_transport = "wifi_lan".into();
                    self.save_device(&matched);
                    auto_paired = true;
                    reconnected += 1;
                }
            }
            discovered.push(json!({
                "ip": ip,
                "port": COMPANION_BRIDGE_PORT,
                "model": model,
                "android_version": info.get("android_version"),
                "battery_pct": info.get("battery_pct"),
                "cloud_device_id": cid,
                "auto_reconnected": auto_paired,
            }));
        }

        let status = self.refresh_status().await;
        Ok(json!({
            "ok": true,
            "scanned_subnets": local_ips,
            "discovered": discovered,
            "reconnected": reconnected,
            "status": status,
        }))
    }

    async fn resolve_target_usb_serial(&self, explicit_serial: Option<&str>) -> Result<(PathBuf, String)> {
        let adb = self.ensure_or_find_adb().await?;
        let raw = self.run_adb_text(&adb, &["devices", "-l"], 8).await?;
        let entries = parse_adb_devices_output(&raw);
        if let Some(req) = explicit_serial.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(found) = entries.iter().find(|e| e.serial == req) {
                if found.state != "device" {
                    return Err(anyhow!(
                        "Android device {} is '{}' — unlock your phone and accept USB Debugging prompt.",
                        found.serial,
                        found.state
                    ));
                }
                return Ok((adb, found.serial.clone()));
            }
            return Err(anyhow!("USB/ADB device '{req}' is not connected"));
        }
        if let Some(ready) = entries.iter().find(|e| e.state == "device") {
            return Ok((adb, ready.serial.clone()));
        }
        if let Some(unauth) = entries.iter().find(|e| e.state == "unauthorized") {
            return Err(anyhow!(
                "Phone {} connected via USB but unauthorized — unlock phone and tap 'Allow USB debugging'.",
                unauth.serial
            ));
        }
        Err(anyhow!("No authorized Android device connected over USB/Wireless ADB"))
    }

    async fn install_companion_apk_inner(
        &self,
        serial: Option<&str>,
        allow_download: bool,
        explicit_token: Option<&str>,
    ) -> Result<(String, String, String, bool)> {
        let _guard = self.install_lock.lock().await;
        let (adb, target_serial) = self.resolve_target_usb_serial(serial).await?;
        let apk_path = if let Some(found) = locate_companion_apk(&self.data_dir, &self.runtime_dir) {
            found
        } else if allow_download {
            let url = std::env::var("GEMINI_BOTS_COMPANION_APK_URL")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| DEFAULT_RELEASE_APK_URL.to_string());
            let dl_dir = self.data_dir.join("apks");
            std::fs::create_dir_all(&dl_dir)?;
            let target = dl_dir.join("gemini-minis-companion-1.4.5.apk");
            let resp = self.http.get(&url).send().await?;
            if !resp.status().is_success() {
                return Err(anyhow!(
                    "Failed downloading Companion APK from {url}: HTTP {}",
                    resp.status()
                ));
            }
            let bytes = resp.bytes().await?;
            if bytes.len() < 10_000 {
                return Err(anyhow!("Downloaded APK looks invalid ({} bytes)", bytes.len()));
            }
            std::fs::write(&target, &bytes)?;
            target
        } else {
            return Err(anyhow!(
                "Companion APK not found locally. Build apps/android or enable release APK download."
            ));
        };

        let apk_str = apk_path.to_string_lossy().to_string();
        let install_out = self
            .run_adb_text(&adb, &["-s", &target_serial, "install", "-r", &apk_str], 90)
            .await?;
        let launch_comp = format!("{COMPANION_PACKAGE}/.MainActivity");
        let _ = self
            .run_adb(&adb, &["-s", &target_serial, "shell", "am", "start", "-n", &launch_comp], 10)
            .await;

        let pair_token = explicit_token
            .map(String::from)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("gmbp_{}", uuid::Uuid::new_v4().simple()));
        let bridged = self
            .ensure_usb_pair_and_forward(&adb, &target_serial, &pair_token)
            .await;

        Ok((target_serial, apk_str, install_out.trim().to_string(), bridged))
    }

    pub async fn install_companion_apk(
        &self,
        serial: Option<&str>,
        allow_download: bool,
    ) -> Result<Value> {
        let (target_serial, apk_str, install_out, bridged) = self
            .install_companion_apk_inner(serial, allow_download, None)
            .await?;
        let status = self.refresh_status().await;

        Ok(json!({
            "ok": true,
            "serial": target_serial,
            "apk_path": apk_str,
            "install_output": install_out,
            "companion_reachable": bridged,
            "status": status,
        }))
    }

    pub async fn setup_accessibility_via_adb(
        &self,
        serial: Option<&str>,
        grant_permissions: bool,
    ) -> Result<Value> {
        let (adb, target_serial) = self.resolve_target_usb_serial(serial).await?;
        let _ = self
            .run_adb(
                &adb,
                &[
                    "-s",
                    &target_serial,
                    "shell",
                    "appops",
                    "set",
                    COMPANION_PACKAGE,
                    "ACCESS_RESTRICTED_SETTINGS",
                    "allow",
                ],
                8,
            )
            .await;

        let existing = self
            .run_adb_text(
                &adb,
                &[
                    "-s",
                    &target_serial,
                    "shell",
                    "settings",
                    "get",
                    "secure",
                    "enabled_accessibility_services",
                ],
                8,
            )
            .await
            .unwrap_or_default();
        let merged = merge_accessibility_services(&existing, COMPANION_ACCESSIBILITY_COMPONENT);
        self.run_adb(
            &adb,
            &[
                "-s",
                &target_serial,
                "shell",
                "settings",
                "put",
                "secure",
                "enabled_accessibility_services",
                &merged,
            ],
            8,
        )
        .await?;
        self.run_adb(
            &adb,
            &[
                "-s",
                &target_serial,
                "shell",
                "settings",
                "put",
                "secure",
                "accessibility_enabled",
                "1",
            ],
            8,
        )
        .await?;

        if grant_permissions {
            for perm in [
                "android.permission.READ_CONTACTS",
                "android.permission.CALL_PHONE",
                "android.permission.SEND_SMS",
                "android.permission.READ_SMS",
                "android.permission.POST_NOTIFICATIONS",
            ] {
                let _ = self
                    .run_adb(&adb, &["-s", &target_serial, "shell", "pm", "grant", COMPANION_PACKAGE, perm], 6)
                    .await;
            }
        }
        let status = self.refresh_status().await;
        Ok(json!({
            "ok": true,
            "serial": target_serial,
            "enabled_accessibility_services": merged,
            "granted_runtime_permissions": grant_permissions,
            "status": status,
        }))
    }

    pub async fn pair_wifi_companion(
        &self,
        ip: &str,
        port: u16,
        pin: &str,
        name: Option<&str>,
    ) -> Result<Value> {
        let clean_ip = ip.trim();
        let clean_pin = pin.trim();
        if clean_ip.is_empty() || clean_pin.is_empty() {
            return Err(anyhow!("Phone Wi-Fi IP and 6-digit PIN are required"));
        }
        let url = format!("http://{clean_ip}:{port}/v1/pair/pin");
        let resp = self
            .http
            .post(&url)
            .json(&json!({ "pin": clean_pin, "client_name": "Gemini Minis Desktop" }))
            .send()
            .await?;
        if !resp.status().is_success() {
            let txt = resp.text().await.unwrap_or_default();
            return Err(anyhow!("Wi-Fi pairing failed: {txt}"));
        }
        let body: Value = resp.json().await?;
        let token = body
            .get("token")
            .and_then(|v| v.as_str())
            .ok_or_else(|| anyhow!("Missing token in phone pairing response"))?
            .to_string();
        let model = body
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("Android Phone")
            .to_string();
        let dev_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| model.clone());
        let dev = PhoneDeviceInfo {
            id: format!("phone_wifi_{}", clean_ip.replace(['.', ':'], "_")),
            serial: None,
            name: dev_name,
            model,
            android_version: body.get("android_version").and_then(|v| v.as_str()).map(String::from),
            adb_state: None,
            battery_pct: body.get("battery_pct").and_then(|v| v.as_i64()).map(|n| n as i32),
            charging: body.get("charging").and_then(|v| v.as_bool()).unwrap_or(false),
            torch_on: body.get("torch_on").and_then(|v| v.as_bool()),
            local_ip: Some(clean_ip.to_string()),
            lan_port: port,
            companion_installed: true,
            companion_version: body.get("app_version").and_then(|v| v.as_str()).map(String::from),
            companion_reachable: true,
            accessibility_enabled: body
                .get("accessibility_enabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            cloud_device_id: body.get("cloud_device_id").and_then(|v| v.as_str()).map(String::from),
            cloud_online: false,
            preferred_transport: "wifi_lan".into(),
            available_transports: vec!["wifi_lan".into()],
            foreground_app: None,
            last_seen_at: Utc::now().to_rfc3339(),
            pair_token: token,
        };
        self.save_device(&dev);
        let status = self.refresh_status().await;
        Ok(json!({ "ok": true, "device": dev, "status": status }))
    }

    fn pick_device(&self, explicit_id: Option<&str>) -> Option<PhoneDeviceInfo> {
        let guard = self.devices.lock().ok()?;
        let live_iter = || {
            guard
                .iter()
                .filter(|d| d.preferred_transport != "offline" && d.preferred_transport != "unauthorized")
        };
        if let Some(want) = explicit_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(d) = live_iter().find(|d| d.id == want || d.serial.as_deref() == Some(want)) {
                return Some(d.clone());
            }
        }
        live_iter().next().cloned()
    }

    async fn call_companion_http(
        &self,
        base_url: &str,
        token: &str,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value> {
        let mut req = self.http.request(method, format!("{base_url}{path}"));
        if !token.trim().is_empty() {
            req = req.header("Authorization", format!("Bearer {token}"));
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await?;
        let status = resp.status();
        let val: Value = resp.json().await.unwrap_or(json!({}));
        if !status.is_success() {
            let msg = val
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Phone bridge request failed");
            return Err(anyhow!("Companion HTTP {status}: {msg}"));
        }
        Ok(val)
    }

    async fn native_adb_fallback(&self, adb: &Path, serial: &str, op: &str, args: &Value) -> Result<Value> {
        match op {
            "status" => {
                let batt_raw = self
                    .run_adb_text(adb, &["-s", serial, "shell", "dumpsys", "battery"], 6)
                    .await
                    .unwrap_or_default();
                let b = parse_dumpsys_battery(&batt_raw);
                Ok(json!({
                    "ok": true,
                    "transport": "usb_adb_native",
                    "serial": serial,
                    "battery_pct": b.level,
                    "charging": b.charging,
                    "temperature_c": b.temperature_c,
                }))
            }
            "screen" => {
                let png = self
                    .run_adb(adb, &["-s", serial, "exec-out", "screencap", "-p"], 12)
                    .await?;
                let data_url = format!("data:image/png;base64,{}", B64.encode(&png));
                let xml = self
                    .run_adb_text(
                        adb,
                        &["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"],
                        10,
                    )
                    .await
                    .unwrap_or_default();
                let refs = parse_uiautomator_xml_to_refs(&xml, 60);
                Ok(json!({
                    "ok": true,
                    "transport": "usb_adb_native",
                    "serial": serial,
                    "screenshot_data_url": data_url,
                    "ui_refs": refs,
                }))
            }
            "ui_tree" => {
                let xml = self
                    .run_adb_text(
                        adb,
                        &["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"],
                        10,
                    )
                    .await?;
                let refs = parse_uiautomator_xml_to_refs(&xml, 80);
                Ok(json!({ "ok": true, "transport": "usb_adb_native", "ui_refs": refs }))
            }
            "apps" => {
                let out = self
                    .run_adb_text(adb, &["-s", serial, "shell", "pm", "list", "packages", "-3"], 10)
                    .await?;
                let apps: Vec<Value> = out
                    .lines()
                    .filter_map(|l| l.trim().strip_prefix("package:"))
                    .map(|pkg| json!({ "package": pkg, "label": pkg }))
                    .collect();
                Ok(json!({ "ok": true, "transport": "usb_adb_native", "apps": apps }))
            }
            "action" => {
                let kind = args.get("action").and_then(|v| v.as_str()).unwrap_or("tap");
                match kind {
                    "tap" | "click" => {
                        let (mut x, mut y) = (
                            args.get("x").and_then(|v| v.as_i64()).unwrap_or(-1) as i32,
                            args.get("y").and_then(|v| v.as_i64()).unwrap_or(-1) as i32,
                        );
                        if let Some(ref_id) = args.get("ref_id").and_then(|v| v.as_str()) {
                            let xml = self
                                .run_adb_text(
                                    adb,
                                    &["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"],
                                    10,
                                )
                                .await
                                .unwrap_or_default();
                            if let Some(hit) = parse_uiautomator_xml_to_refs(&xml, 80)
                                .into_iter()
                                .find(|r| r.ref_id == ref_id.trim())
                            {
                                x = hit.cx;
                                y = hit.cy;
                            }
                        }
                        if x < 0 || y < 0 {
                            return Err(anyhow!("Valid x,y coordinates or @p ref_id required"));
                        }
                        self.run_adb(
                            adb,
                            &["-s", serial, "shell", "input", "tap", &x.to_string(), &y.to_string()],
                            8,
                        )
                        .await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "action": "tap", "x": x, "y": y }))
                    }
                    "swipe" | "scroll" => {
                        let x1 = args.get("x1").and_then(|v| v.as_i64()).unwrap_or(540);
                        let y1 = args.get("y1").and_then(|v| v.as_i64()).unwrap_or(1400);
                        let x2 = args.get("x2").and_then(|v| v.as_i64()).unwrap_or(540);
                        let y2 = args.get("y2").and_then(|v| v.as_i64()).unwrap_or(500);
                        let dur = args.get("duration_ms").and_then(|v| v.as_i64()).unwrap_or(320);
                        self.run_adb(
                            adb,
                            &[
                                "-s",
                                serial,
                                "shell",
                                "input",
                                "swipe",
                                &x1.to_string(),
                                &y1.to_string(),
                                &x2.to_string(),
                                &y2.to_string(),
                                &dur.to_string(),
                            ],
                            8,
                        )
                        .await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "action": "swipe" }))
                    }
                    "type_text" => {
                        let txt = args.get("text").and_then(|v| v.as_str()).unwrap_or("");
                        let escaped = txt.replace(' ', "%s").replace('"', "\\\"");
                        self.run_adb(adb, &["-s", serial, "shell", "input", "text", &escaped], 8)
                            .await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "action": "type_text" }))
                    }
                    "back" => {
                        self.run_adb(adb, &["-s", serial, "shell", "input", "keyevent", "4"], 6).await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "action": "back" }))
                    }
                    "home" => {
                        self.run_adb(adb, &["-s", serial, "shell", "input", "keyevent", "3"], 6).await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "action": "home" }))
                    }
                    "recents" => {
                        self.run_adb(adb, &["-s", serial, "shell", "input", "keyevent", "187"], 6).await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "action": "recents" }))
                    }
                    "notifications" => {
                        self.run_adb(adb, &["-s", serial, "shell", "cmd", "statusbar", "expand-notifications"], 6).await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "action": "notifications" }))
                    }
                    "open_app" => {
                        let pkg = args
                            .get("package")
                            .or_else(|| args.get("app"))
                            .and_then(|v| v.as_str())
                            .ok_or_else(|| anyhow!("package name required"))?;
                        self.run_adb(
                            adb,
                            &["-s", serial, "shell", "monkey", "-p", pkg, "-c", "android.intent.category.LAUNCHER", "1"],
                            10,
                        )
                        .await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "opened": pkg }))
                    }
                    "open_url" => {
                        let u = args.get("url").and_then(|v| v.as_str()).ok_or_else(|| anyhow!("url required"))?;
                        self.run_adb(
                            adb,
                            &["-s", serial, "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", u],
                            10,
                        )
                        .await?;
                        Ok(json!({ "ok": true, "transport": "usb_adb_native", "opened_url": u }))
                    }
                    _ => Err(anyhow!(
                        "Install Gemini Minis Companion APK for full action '{kind}' (Contacts/SMS/Torch/Cloud)."
                    )),
                }
            }
            _ => Err(anyhow!(
                "Operation '{op}' requires Gemini Minis Companion APK installed on the Android phone. Click 'Install Companion APK' in Phone Dock."
            )),
        }
    }

    pub async fn execute_phone_tool(&self, op: &str, args: &Value) -> Result<Value> {
        let force_refresh = args
            .get("force_refresh")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        if matches!(op, "status" | "list_devices") {
            let has_cached = self.devices.lock().map(|g| !g.is_empty()).unwrap_or(false);
            if !force_refresh && has_cached {
                return Ok(self.cached_status_snapshot());
            }
            return Ok(self.refresh_status().await);
        }

        let dev_id = args.get("device_id").and_then(|v| v.as_str());
        let dev = match self.pick_device(dev_id) {
            Some(d) => d,
            None => {
                let _ = self.refresh_status().await;
                self.pick_device(dev_id).ok_or_else(|| {
                    anyhow!(
                        "No Android phone paired or connected. Connect phone via USB Debugging, Wireless ADB, Wi-Fi PIN, or sign in to Cloud Relay on the Android Companion APK."
                    )
                })?
            }
        };

        let endpoint_spec: (reqwest::Method, &str, Option<Value>) = match op {
            "screen" => (reqwest::Method::GET, "/v1/screen", None),
            "ui_tree" => (reqwest::Method::GET, "/v1/ui-tree", None),
            "action" => (reqwest::Method::POST, "/v1/action", Some(args.clone())),
            "contacts" => (reqwest::Method::POST, "/v1/contacts", Some(args.clone())),
            "call" => (reqwest::Method::POST, "/v1/call", Some(args.clone())),
            "sms_list" => (reqwest::Method::POST, "/v1/sms", Some(args.clone())),
            "sms_send" => (reqwest::Method::POST, "/v1/sms/send", Some(args.clone())),
            "device_control" => (reqwest::Method::POST, "/v1/device", Some(args.clone())),
            "apps" => (reqwest::Method::GET, "/v1/apps", None),
            "notifications" => (reqwest::Method::GET, "/v1/notifications", None),
            other => return Err(anyhow!("Unknown phone operation '{other}'")),
        };

        // 1. USB ADB (companion HTTP over adb forward first, native ADB fallback second)
        if dev.adb_state.as_deref() == Some("device") {
            if dev.companion_reachable {
                let local_port = dev
                    .serial
                    .as_deref()
                    .map(|s| self.allocate_usb_forward_port(s))
                    .unwrap_or(COMPANION_BRIDGE_PORT);
                let local_url = format!("http://127.0.0.1:{local_port}");
                if let Ok(res) = self
                    .call_companion_http(
                        &local_url,
                        &dev.pair_token,
                        endpoint_spec.0.clone(),
                        endpoint_spec.1,
                        endpoint_spec.2.clone(),
                    )
                    .await
                {
                    return Ok(res);
                }
            }
            if let (Some(adb), Some(ref serial)) = (find_adb_binary(&self.data_dir), &dev.serial) {
                if let Ok(res) = self.native_adb_fallback(&adb, serial, op, args).await {
                    return Ok(res);
                }
            }
        }

        // 2. Local Wi-Fi LAN
        if dev.available_transports.contains(&"wifi_lan".to_string()) {
            if let Some(ref ip) = dev.local_ip {
                let lan_url = format!("http://{}:{}", ip, dev.lan_port);
                if let Ok(res) = self
                    .call_companion_http(
                        &lan_url,
                        &dev.pair_token,
                        endpoint_spec.0.clone(),
                        endpoint_spec.1,
                        endpoint_spec.2.clone(),
                    )
                    .await
                {
                    return Ok(res);
                }
            }
        }

        // 3. Internet Cloud Device Mesh Relay
        if dev.cloud_online {
            if let Some(ref cloud_dev_id) = dev.cloud_device_id {
                return crate::device_mesh_sync::call_android_via_cloud(
                    &self.db,
                    Some(&crate::device_mesh_sync::resolve_desktop_device_id(&self.db)),
                    cloud_dev_id,
                    "phone_tool",
                    json!({ "op": op, "args": args }),
                    22_000,
                )
                .await;
            }
        }

        Err(anyhow!(
            "Phone '{}' is unreachable across USB ADB, Wi-Fi LAN, and Cloud Relay.",
            dev.name
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_adb_devices_and_battery_and_package() {
        let adb_out = "List of devices attached\n\
                       R5CW10ABCD            device product:dm1q model:SM_S911B device:dm1q transport_id:4\n\
                       192.168.1.44:5555     unauthorized transport_id:5\n";
        let devs = parse_adb_devices_output(adb_out);
        assert_eq!(devs.len(), 2);
        assert_eq!(devs[0].serial, "R5CW10ABCD");
        assert_eq!(devs[0].state, "device");
        assert_eq!(devs[0].model.as_deref(), Some("SM S911B"));
        assert!(!devs[0].is_wireless);
        assert_eq!(devs[1].state, "unauthorized");
        assert!(devs[1].is_wireless);

        let batt_out = "Current Battery Service state:\n  AC powered: false\n  USB powered: true\n  level: 83\n  scale: 100\n  temperature: 312\n";
        let batt = parse_dumpsys_battery(batt_out);
        assert_eq!(batt.level, Some(83));
        assert!(batt.charging);
        assert_eq!(batt.temperature_c, Some(31.2));

        let pkg_out = "  Package [uz.geminibots.companion] (1234):\n    versionCode=10404 minSdk=26 targetSdk=34\n    versionName=1.4.4\n";
        let (installed, ver) = parse_companion_package_info(pkg_out);
        assert!(installed);
        assert_eq!(ver.as_deref(), Some("1.4.4 (10404)"));
    }

    #[test]
    fn merges_accessibility_services_without_clobbering_and_validates_zip_paths() {
        let merged = merge_accessibility_services(
            "com.other/.OtherService:com.talkback/.TalkBack",
            COMPANION_ACCESSIBILITY_COMPONENT,
        );
        assert_eq!(
            merged,
            "com.other/.OtherService:com.talkback/.TalkBack:uz.geminibots.companion/uz.geminibots.companion.GeminiMinisAccessibilityService"
        );
        // Idempotent repeat merge
        assert_eq!(
            merge_accessibility_services(&merged, COMPANION_ACCESSIBILITY_COMPONENT),
            merged
        );
        assert_eq!(
            merge_accessibility_services("null", COMPANION_ACCESSIBILITY_COMPONENT),
            COMPANION_ACCESSIBILITY_COMPONENT
        );

        assert!(validate_safe_zip_rel_path("platform-tools/adb.exe").is_ok());
        assert!(validate_safe_zip_rel_path("../evil.exe").is_err());
        assert!(validate_safe_zip_rel_path("/etc/passwd").is_err());
        assert!(validate_safe_zip_rel_path("C:\\Windows\\system32\\cmd.exe").is_err());
    }

    #[test]
    fn parses_uiautomator_xml_into_compact_refs_and_picks_transport() {
        let xml = r#"<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
        <hierarchy rotation="0">
          <node index="0" text="Flashlight" resource-id="uz.test:id/btn_torch" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[100,200][500,320]" />
          <node index="1" text="" resource-id="uz.test:id/search_input" class="android.widget.EditText" content-desc="Search contacts" clickable="true" enabled="true" bounds="[40,80][1040,180]" />
        </hierarchy>"#;
        let refs = parse_uiautomator_xml_to_refs(xml, 40);
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0].ref_id, "@p1");
        assert_eq!(refs[0].text, "Flashlight");
        assert_eq!((refs[0].cx, refs[0].cy), (300, 260));
        assert_eq!(refs[1].ref_id, "@p2");
        assert!(refs[1].editable);

        assert_eq!(select_best_transport(true, true, true), Some(PhoneTransport::UsbAdb));
        assert_eq!(select_best_transport(false, true, true), Some(PhoneTransport::WifiLan));
        assert_eq!(select_best_transport(false, false, true), Some(PhoneTransport::CloudRelay));
        assert_eq!(select_best_transport(false, false, false), None);
    }

    #[tokio::test]
    async fn qr_session_claim_and_zero_ghost_offline_devices_work() {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("test.db")).unwrap());
        let bridge = PhoneBridge::new(db.clone(), dir.path().to_path_buf(), dir.path().to_path_buf());

        // Seed a stale offline device with fake cached battery in SQLite
        bridge.save_device(&PhoneDeviceInfo {
            id: "phone_ghost_1".into(),
            serial: None,
            name: "Stale Pixel".into(),
            model: "Pixel 8".into(),
            android_version: Some("14".into()),
            adb_state: None,
            battery_pct: Some(88),
            charging: true,
            torch_on: Some(true),
            local_ip: Some("10.255.255.250".into()),
            lan_port: 43219,
            companion_installed: true,
            companion_version: Some("1.4.4".into()),
            companion_reachable: true,
            accessibility_enabled: true,
            cloud_device_id: None,
            cloud_online: false,
            preferred_transport: "wifi_lan".into(),
            available_transports: vec!["wifi_lan".into()],
            foreground_app: None,
            last_seen_at: Utc::now().to_rfc3339(),
            pair_token: "gmbp_stale".into(),
        });

        let snap = bridge.refresh_status().await;
        assert_eq!(snap["devices"].as_array().unwrap().len(), 0, "Offline persisted phones must NEVER appear in active devices list");
        let off = snap["saved_offline_devices"].as_array().unwrap();
        assert_eq!(off.len(), 1);
        assert!(off[0].get("battery_pct").is_none(), "Stale offline entry must not leak old battery_pct");

        // QR creation + validation + rejection on wrong otk
        let qr = bridge.create_qr_pairing_session(43220).unwrap();
        let uri = qr["qr_uri"].as_str().unwrap();
        assert!(uri.starts_with("gminis://pair?"));
        assert!(qr["qr_svg"].as_str().unwrap().contains("<svg"));
        let otk = uri.split("otk=").nth(1).unwrap().split('&').next().unwrap();
        assert!(bridge.validate_and_claim_qr(&json!({ "otk": "gmotk_wrong", "phone_id": "android_test_1" }), None).is_err());

        let (claimed, lan_tok) = bridge
            .validate_and_claim_qr(
                &json!({
                    "otk": otk,
                    "phone_id": "android_test_1",
                    "model": "Galaxy S24",
                    "phone_token": "gmbp_phone_tok_1234",
                    "battery_pct": 91
                }),
                Some("192.168.1.99"),
            )
            .unwrap();
        assert_eq!(claimed.id, "android_test_1");
        assert!(lan_tok.starts_with("gmdl_"));

        let forget = bridge.forget_device(None, true).await.unwrap();
        assert_eq!(forget["deleted"].as_u64().unwrap(), 2);
        assert_eq!(forget["status"]["saved_offline_devices"].as_array().unwrap().len(), 0);
    }
}
