use crate::db::Database;
use crate::security::DpapiSecretStore;
use anyhow::{anyhow, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tokio::sync::oneshot;

const EXT_MANIFEST_JSON: &str = include_str!("../../../extensions/chrome-inspector/manifest.json");
const EXT_BACKGROUND_JS: &str = include_str!("../../../extensions/chrome-inspector/background.js");
const EXT_CONTENT_JS: &str = include_str!("../../../extensions/chrome-inspector/content.js");
const EXT_POPUP_HTML: &str = include_str!("../../../extensions/chrome-inspector/popup.html");
const EXT_POPUP_JS: &str = include_str!("../../../extensions/chrome-inspector/popup.js");

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingInspectCommand {
    pub request_id: String,
    pub selector: Option<String>,
    pub include_html: bool,
    pub include_styles: bool,
    pub requested_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtensionHeartbeatStatus {
    pub connected: bool,
    pub last_seen_at: Option<String>,
    pub active_url: Option<String>,
    pub active_title: Option<String>,
    pub extension_version: Option<String>,
}

pub struct ChromeExtensionBridge {
    pub extension_token: String,
    queue: Mutex<VecDeque<PendingInspectCommand>>,
    waiters: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    heartbeat: Mutex<(Option<chrono::DateTime<Utc>>, ExtensionHeartbeatStatus)>,
}

impl Default for ChromeExtensionBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl ChromeExtensionBridge {
    pub fn new() -> Self {
        Self::with_token(format!("ext_{}", uuid::Uuid::new_v4().simple()))
    }

    pub fn with_token(extension_token: String) -> Self {
        Self {
            extension_token,
            queue: Mutex::new(VecDeque::new()),
            waiters: Mutex::new(HashMap::new()),
            heartbeat: Mutex::new((
                None,
                ExtensionHeartbeatStatus {
                    connected: false,
                    last_seen_at: None,
                    active_url: None,
                    active_title: None,
                    extension_version: None,
                },
            )),
        }
    }

    /// Loads the DPAPI-protected extension bridge token from SQLite `settings`,
    /// or creates and persists a new stable token on first run (or if corrupted).
    pub fn load_or_create_persisted_token(db: &Database) -> String {
        const KEY: &str = "chrome_extension_token";
        if let Ok(Some(raw)) = crate::google_auth::read_global_setting(db, KEY) {
            if let Ok(plain) = DpapiSecretStore::unprotect(raw.trim()) {
                let clean = plain.trim().to_string();
                if !clean.is_empty() && clean.starts_with("ext_") {
                    return clean;
                }
            }
        }
        let fresh = format!("ext_{}", uuid::Uuid::new_v4().simple());
        if let Ok(enc) = DpapiSecretStore::protect(&fresh) {
            let _ = crate::google_auth::write_global_setting(db, KEY, &enc);
        }
        fresh
    }

    pub fn from_db(db: &Database) -> Self {
        Self::with_token(Self::load_or_create_persisted_token(db))
    }

    pub fn verify_token(&self, token: Option<&str>) -> bool {
        token
            .map(|t| t.trim() == self.extension_token)
            .unwrap_or(false)
    }

    pub fn record_poll(
        &self,
        active_url: Option<String>,
        active_title: Option<String>,
        extension_version: Option<String>,
    ) -> Option<PendingInspectCommand> {
        let now = Utc::now();
        if let Ok(mut hb) = self.heartbeat.lock() {
            hb.0 = Some(now);
            hb.1 = ExtensionHeartbeatStatus {
                connected: true,
                last_seen_at: Some(now.to_rfc3339()),
                active_url,
                active_title,
                extension_version,
            };
        }
        self.queue.lock().ok().and_then(|mut q| q.pop_front())
    }

    pub fn submit_result(&self, request_id: &str, ok: bool, data: Value, error: Option<String>) -> bool {
        let tx = self.waiters.lock().ok().and_then(|mut w| w.remove(request_id));
        if let Some(sender) = tx {
            if ok {
                let _ = sender.send(Ok(data));
            } else {
                let _ = sender.send(Err(error.unwrap_or_else(|| "Extension inspection failed".into())));
            }
            return true;
        }
        false
    }

    pub fn status(&self) -> ExtensionHeartbeatStatus {
        let now = Utc::now();
        if let Ok(hb) = self.heartbeat.lock() {
            let mut st = hb.1.clone();
            let alive = hb
                .0
                .map(|dt| (now - dt).num_seconds() <= 70)
                .unwrap_or(false);
            st.connected = alive;
            return st;
        }
        ExtensionHeartbeatStatus {
            connected: false,
            last_seen_at: None,
            active_url: None,
            active_title: None,
            extension_version: None,
        }
    }

    pub async fn request_inspection(
        &self,
        selector: Option<String>,
        include_html: bool,
        include_styles: bool,
        timeout_ms: u64,
    ) -> Result<Value> {
        let request_id = format!("insp_{}", uuid::Uuid::new_v4().simple());
        let (tx, rx) = oneshot::channel();
        {
            let mut waiters = self.waiters.lock().map_err(|_| anyhow!("Waiter lock failed"))?;
            waiters.insert(request_id.clone(), tx);
        }
        {
            let mut q = self.queue.lock().map_err(|_| anyhow!("Queue lock failed"))?;
            q.push_back(PendingInspectCommand {
                request_id: request_id.clone(),
                selector,
                include_html,
                include_styles,
                requested_at: Utc::now().to_rfc3339(),
            });
        }

        let dur = std::time::Duration::from_millis(timeout_ms.clamp(1000, 30000));
        match tokio::time::timeout(dur, rx).await {
            Ok(Ok(Ok(data))) => Ok(data),
            Ok(Ok(Err(e))) => Err(anyhow!(e)),
            Ok(Err(_)) => Err(anyhow!("Extension waiter canceled")),
            Err(_) => {
                if let Ok(mut w) = self.waiters.lock() {
                    w.remove(&request_id);
                }
                if let Ok(mut q) = self.queue.lock() {
                    q.retain(|c| c.request_id != request_id);
                }
                Err(anyhow!(
                    "Chrome Inspector extension did not respond within {}ms. Make sure the extension is loaded and enabled in Chrome (Settings -> Chrome Inspector Extension).",
                    dur.as_millis()
                ))
            }
        }
    }
}

pub fn extension_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("chrome-inspector-extension")
}

pub fn extract_extension_to_dir(
    app_data_dir: &Path,
    runtime_port: u16,
    extension_token: &str,
) -> Result<PathBuf> {
    let dir = extension_dir(app_data_dir);
    std::fs::create_dir_all(&dir)?;

    std::fs::write(dir.join("manifest.json"), EXT_MANIFEST_JSON)?;
    std::fs::write(dir.join("background.js"), EXT_BACKGROUND_JS)?;
    std::fs::write(dir.join("content.js"), EXT_CONTENT_JS)?;
    std::fs::write(dir.join("popup.html"), EXT_POPUP_HTML)?;
    std::fs::write(dir.join("popup.js"), EXT_POPUP_JS)?;

    let cfg = json!({
        "runtime_url": format!("http://127.0.0.1:{}", runtime_port),
        "extension_token": extension_token,
        "updated_at": Utc::now().to_rfc3339()
    });
    std::fs::write(
        dir.join("bridge_config.json"),
        serde_json::to_string_pretty(&cfg)?,
    )?;

    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn extracts_manifest_v3_and_completes_inspection_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let bridge = ChromeExtensionBridge::new();
        let out_dir = extract_extension_to_dir(tmp.path(), 43111, &bridge.extension_token).unwrap();

        assert!(out_dir.join("manifest.json").exists());
        assert!(out_dir.join("background.js").exists());
        assert!(out_dir.join("content.js").exists());
        assert!(out_dir.join("popup.html").exists());
        assert!(out_dir.join("popup.js").exists());
        let cfg: Value =
            serde_json::from_str(&std::fs::read_to_string(out_dir.join("bridge_config.json")).unwrap())
                .unwrap();
        assert_eq!(cfg["runtime_url"], "http://127.0.0.1:43111");
        assert_eq!(cfg["extension_token"], bridge.extension_token);

        let bridge_arc = std::sync::Arc::new(bridge);
        let worker_bridge = bridge_arc.clone();
        let req_fut = tokio::spawn(async move {
            worker_bridge
                .request_inspection(Some(".hero-title".into()), true, true, 5000)
                .await
        });

        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        let cmd = bridge_arc
            .record_poll(
                Some("https://example.com".into()),
                Some("Example".into()),
                Some("1.0.5".into()),
            )
            .expect("queued inspection command");
        assert_eq!(cmd.selector.as_deref(), Some(".hero-title"));
        assert!(bridge_arc.status().connected);

        assert!(bridge_arc.submit_result(
            &cmd.request_id,
            true,
            json!({ "title": "Example", "matched_count": 1 }),
            None
        ));

        let res = req_fut.await.unwrap().unwrap();
        assert_eq!(res["title"], "Example");
        assert_eq!(res["matched_count"], 1);
    }

    #[test]
    fn persists_dpapi_extension_token_across_restarts() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("studio.db");
        let db1 = Database::open_with_migrations(&db_path).unwrap();
        let tok1 = ChromeExtensionBridge::from_db(&db1).extension_token;
        assert!(tok1.starts_with("ext_"));
        // Verify token stored encrypted (not plaintext) in settings
        let raw_stored = crate::google_auth::read_global_setting(&db1, "chrome_extension_token")
            .unwrap()
            .expect("persisted setting");
        assert_ne!(raw_stored, tok1);
        drop(db1);

        let db2 = Database::open_with_migrations(&db_path).unwrap();
        let tok2 = ChromeExtensionBridge::from_db(&db2).extension_token;
        assert_eq!(tok1, tok2);
    }
}
