use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserStepAction {
    pub action: String, // open | accessibility_tree | click | tap | type | select | upload | assert_text | assert_url | screenshot | trace
    pub role: Option<String>,
    pub label: Option<String>,
    pub selector: Option<String>,
    pub value: Option<String>,
    pub url: Option<String>,
    pub screenshot_version: Option<String>,
    pub coords: Option<(f64, f64)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserRunRequest {
    pub context_id: String,
    pub allowed_origins: Vec<String>,
    pub steps: Vec<BrowserStepAction>,
    pub artifact_dir: String,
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
    pub trace_path: Option<String>,
    pub accessibility_snapshot: Option<Value>,
    pub cookies_redacted: bool,
    pub step_logs: Vec<String>,
}

pub fn is_origin_allowed(url_str: &str, allowed_origins: &[String]) -> bool {
    let Ok(parsed) = url::Url::parse(url_str) else {
        return false;
    };
    let host = parsed.host_str().unwrap_or_default();
    let is_localhost = host == "127.0.0.1" || host == "localhost";
    let origin = format!("{}://{}{}", parsed.scheme(), host, parsed.port().map(|p| format!(":{p}")).unwrap_or_default());
    if is_localhost && allowed_origins.is_empty() {
        return true;
    }
    allowed_origins.iter().any(|o| o.trim_end_matches('/') == origin)
}

pub async fn run_isolated_browser_session(
    worker_script_path: &Path,
    req: BrowserRunRequest,
) -> Result<BrowserRunReport> {
    for step in &req.steps {
        if let Some(u) = &step.url {
            if !is_origin_allowed(u, &req.allowed_origins) {
                return Err(anyhow!(
                    "Brauzer manzili ('{u}') sessiya doirasida ruxsat etilmagan. Avval test origin'ga ruxsat bering."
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
        .context("Brauzer worker (node + playwright) ishga tushmadi")?;
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        stdin.write_all(input_json.as_bytes()).await?;
    }
    let output = child.wait_with_output().await?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(anyhow!("Brauzer worker xatosi: {err}"));
    }
    let report: BrowserRunReport = serde_json::from_slice(&output.stdout)
        .with_context(|| format!("Noto'g'ri brauzer hisoboti: {}", String::from_utf8_lossy(&output.stdout)))?;
    Ok(report)
}

pub fn default_worker_script(base_dir: &Path) -> std::path::PathBuf {
    base_dir.join("browser-worker").join("index.mjs")
}

#[allow(dead_code)]
fn _redaction_marker() -> Value {
    json!({ "cookies_redacted": true, "payment_fields_masked": true })
}
