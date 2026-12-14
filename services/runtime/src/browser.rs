use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use tokio::process::Command;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BrowserStepAction {
    pub action: String, // open | navigate | search | accessibility_tree | extract_links | extract_text | read_markdown | snapshot_refs | click_ref | type_ref | select_ref | hover_ref | click | tap | type | select | upload | press_key | scroll | wait_for | eval_js | reload_and_verify | list_tabs | new_tab | switch_tab | close_tab | go_back | go_forward | assert_text | assert_url | screenshot | trace
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub selector: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub screenshot_version: Option<String>,
    #[serde(default)]
    pub coords: Option<(f64, f64)>,
    #[serde(default)]
    pub ref_id: Option<String>,
    #[serde(default)]
    pub settle_ms: Option<u64>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub full_page: Option<bool>,
    #[serde(default)]
    pub target_id: Option<String>,
    #[serde(default)]
    pub delta_y: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserRunRequest {
    pub context_id: String,
    pub allowed_origins: Vec<String>,
    pub steps: Vec<BrowserStepAction>,
    pub artifact_dir: String,
    #[serde(default)]
    pub headless: Option<bool>,
    #[serde(default)]
    pub profile_dir: Option<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub profile_directory: Option<String>,
    #[serde(default)]
    pub executable_path: Option<String>,
    #[serde(default)]
    pub cdp_url: Option<String>,
    #[serde(default)]
    pub viewport: Option<Value>,
    #[serde(default)]
    pub confirmed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserRunReport {
    pub ok: bool,
    pub context_id: String,
    pub final_url: String,
    pub failed_step: Option<usize>,
    pub failure_locator: Option<String>,
    pub failure_reason: Option<String>,
    pub screenshot_path: Option<String>,
    #[serde(default)]
    pub screenshot_paths: Vec<String>,
    pub trace_path: Option<String>,
    pub accessibility_snapshot: Option<Value>,
    #[serde(default)]
    pub extracted_text: Option<String>,
    #[serde(default)]
    pub extracted_links: Vec<Value>,
    #[serde(default)]
    pub refs: Vec<Value>,
    #[serde(default)]
    pub console_errors: Vec<Value>,
    #[serde(default)]
    pub network_failures: Vec<Value>,
    pub cookies_redacted: bool,
    pub step_logs: Vec<String>,
}

pub fn is_origin_allowed(url_str: &str, allowed_origins: &[String]) -> bool {
    is_origin_allowed_with_confirm(url_str, allowed_origins, false)
}

pub fn is_origin_allowed_with_confirm(
    url_str: &str,
    allowed_origins: &[String],
    confirmed: bool,
) -> bool {
    let Ok(parsed) = crate::browser_cdp::validate_browser_url(url_str, confirmed) else {
        return false;
    };
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let origin = format!(
        "{}://{}{}",
        parsed.scheme(),
        host,
        parsed.port().map(|p| format!(":{p}")).unwrap_or_default()
    );
    if !allowed_origins.is_empty() {
        return allowed_origins.iter().any(|o| {
            let clean = o.trim().trim_end_matches('/');
            clean == "*" || clean.eq_ignore_ascii_case(&origin)
        });
    }
    true
}

pub async fn run_isolated_browser_session(
    worker_script_path: &Path,
    req: BrowserRunRequest,
) -> Result<BrowserRunReport> {
    for step in &req.steps {
        if let Some(u) = &step.url {
            if !is_origin_allowed_with_confirm(u, &req.allowed_origins, req.confirmed) {
                return Err(anyhow!(
                    "Browser URL ('{u}') is blocked by safety/SSRF guard or requires explicit confirmation."
                ));
            }
        }
    }

    std::fs::create_dir_all(&req.artifact_dir)?;
    let input_json = serde_json::to_string(&req)?;

    let mut cmd = Command::new("node");
    cmd.arg(worker_script_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);

    let mut child = cmd
        .spawn()
        .context("Failed to start browser worker (node + playwright)")?;
    #[cfg(windows)]
    let _job_guard = child.id().and_then(crate::tools::attach_to_kill_on_close_job_unlimited);
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        stdin.write_all(input_json.as_bytes()).await?;
    }
    let output = match tokio::time::timeout(
        std::time::Duration::from_secs(90),
        child.wait_with_output(),
    )
    .await
    {
        Ok(res) => res?,
        Err(_) => {
            #[cfg(windows)]
            drop(_job_guard);
            return Err(anyhow!("Browser worker timed out after 90s"));
        }
    };
    #[cfg(windows)]
    drop(_job_guard);
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("Browser worker error: {err}"));
    }
    let report: BrowserRunReport = serde_json::from_slice(&output.stdout)
        .with_context(|| format!("Invalid browser report: {}", String::from_utf8_lossy(&output.stdout)))?;
    Ok(report)
}

const EMBEDDED_BROWSER_WORKER_INDEX: &str = include_str!("../browser-worker/index.mjs");

pub fn custom_worker_override(base_dir: &Path) -> Option<std::path::PathBuf> {
    let direct = base_dir.join("browser-worker").join("index.mjs");
    if direct.is_file() {
        if let Ok(content) = std::fs::read_to_string(&direct) {
            if content != EMBEDDED_BROWSER_WORKER_INDEX {
                return Some(direct);
            }
        }
    }
    None
}

pub fn default_worker_script(base_dir: &Path) -> std::path::PathBuf {
    let direct = base_dir.join("browser-worker").join("index.mjs");
    if direct.exists() {
        return direct;
    }
    if let Ok(cwd) = std::env::current_dir() {
        let cand = cwd.join("services").join("runtime").join("browser-worker").join("index.mjs");
        if cand.exists() {
            return cand;
        }
        let cand2 = cwd.join("browser-worker").join("index.mjs");
        if cand2.exists() {
            return cand2;
        }
    }
    let materialized_dir = std::env::temp_dir().join("geminibots-worker");
    let _ = std::fs::create_dir_all(&materialized_dir);
    let materialized = materialized_dir.join("index.mjs");
    let needs_write = std::fs::read_to_string(&materialized)
        .map(|existing| existing != EMBEDDED_BROWSER_WORKER_INDEX)
        .unwrap_or(true);
    if needs_write {
        let _ = std::fs::write(&materialized, EMBEDDED_BROWSER_WORKER_INDEX);
    }
    materialized
}

#[allow(dead_code)]
fn _redaction_marker() -> Value {
    json!({ "cookies_redacted": true, "payment_fields_masked": true })
}
