use crate::db::Database;
use crate::security::resolve_within_workspace;
use crate::vault::get_vault_secret_by_key;
use anyhow::{anyhow, Context, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{Cursor, Read};
use std::path::Path;
use zip::ZipArchive;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitHubRepoRef {
    pub owner: String,
    pub repo: String,
    pub remote_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalWorkflowSummary {
    pub file: String,
    pub name: String,
    pub jobs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceErrorHint {
    pub path: String,
    pub line: Option<usize>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CiDiagnosisReport {
    pub run_id: u64,
    pub repo: GitHubRepoRef,
    pub status: String,
    pub conclusion: Option<String>,
    pub failed_jobs: Vec<Value>,
    pub failed_steps: Vec<Value>,
    pub error_lines: Vec<String>,
    pub workspace_hints: Vec<WorkspaceErrorHint>,
    pub log_excerpt: String,
}

pub fn parse_github_owner_repo(remote_url: &str) -> Option<(String, String)> {
    let trimmed = remote_url.trim().trim_end_matches('/');
    let rest = if let Some(r) = trimmed.strip_prefix("git@github.com:") {
        r
    } else if let Some(idx) = trimmed.find("github.com/") {
        &trimmed[idx + "github.com/".len()..]
    } else {
        return None;
    };
    let clean = rest.strip_suffix(".git").unwrap_or(rest);
    let mut parts = clean.split('/').filter(|s| !s.is_empty());
    let owner = parts.next()?.to_string();
    let repo = parts.next()?.to_string();
    Some((owner, repo))
}

pub fn detect_github_repo(workspace_root: &Path) -> Result<GitHubRepoRef> {
    let git_config = workspace_root.join(".git").join("config");
    if git_config.exists() {
        if let Ok(raw) = std::fs::read_to_string(&git_config) {
            let mut in_origin = false;
            for line in raw.lines() {
                let t = line.trim();
                if t.starts_with('[') {
                    in_origin = t.eq_ignore_ascii_case("[remote \"origin\"]");
                    continue;
                }
                if in_origin {
                    if let Some((k, v)) = t.split_once('=') {
                        if k.trim().eq_ignore_ascii_case("url") {
                            let url = v.trim().to_string();
                            if let Some((owner, repo)) = parse_github_owner_repo(&url) {
                                return Ok(GitHubRepoRef {
                                    owner,
                                    repo,
                                    remote_url: url,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    let mut cmd = std::process::Command::new("git");
    cmd.args(["remote", "get-url", "origin"]).current_dir(workspace_root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    if let Ok(out) = cmd.output() {
        if out.status.success() {
            let url = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if let Some((owner, repo)) = parse_github_owner_repo(&url) {
                return Ok(GitHubRepoRef {
                    owner,
                    repo,
                    remote_url: url,
                });
            }
        }
    }

    Err(anyhow!(
        "Could not detect a GitHub origin remote in '{}'",
        workspace_root.display()
    ))
}

pub fn scan_local_workflows(workspace_root: &Path) -> Vec<LocalWorkflowSummary> {
    let wf_dir = workspace_root.join(".github").join("workflows");
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(&wf_dir) else {
        return out;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let ext = p
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ext != "yml" && ext != "yaml" {
            continue;
        }
        let fname = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let raw = std::fs::read_to_string(&p).unwrap_or_default();
        let parsed: Value = serde_yaml::from_str::<serde_yaml::Value>(&raw)
            .ok()
            .and_then(|y| serde_json::to_value(y).ok())
            .unwrap_or(json!({}));
        let wf_name = parsed
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(&fname)
            .to_string();
        let jobs = parsed
            .get("jobs")
            .and_then(|j| j.as_object())
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        out.push(LocalWorkflowSummary {
            file: format!(".github/workflows/{fname}"),
            name: wf_name,
            jobs,
        });
    }
    out.sort_by(|a, b| a.file.cmp(&b.file));
    out
}

fn resolve_github_pat(db: &Database, workspace_root: &Path) -> Option<String> {
    crate::connectors::load_connector_secret(db, "github")
        .or_else(|| {
            get_vault_secret_by_key(
                db,
                Some(&workspace_root.to_string_lossy()),
                &["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_PAT"],
            )
        })
        .or_else(|| std::env::var("GITHUB_TOKEN").ok().filter(|s| !s.trim().is_empty()))
        .or_else(|| std::env::var("GH_TOKEN").ok().filter(|s| !s.trim().is_empty()))
}

fn github_api_base(override_base: Option<&str>) -> Result<String> {
    if let Some(raw) = override_base.map(str::trim).filter(|s| !s.is_empty()) {
        let parsed = url::Url::parse(raw).context("Invalid api_base URL")?;
        let host = parsed
            .host_str()
            .unwrap_or("")
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_ascii_lowercase();
        let is_local = host == "127.0.0.1" || host == "localhost" || host == "::1";
        let is_official_github = parsed.scheme() == "https" && host == "api.github.com";
        if !is_local && !is_official_github {
            return Err(anyhow!(
                "Security guard: api_base override only permits https://api.github.com or localhost"
            ));
        }
        return Ok(raw.trim_end_matches('/').to_string());
    }
    if let Ok(env_base) = std::env::var("GEMINI_BOTS_GITHUB_API_BASE") {
        let trimmed = env_base.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.trim_end_matches('/').to_string());
        }
    }
    Ok("https://api.github.com".to_string())
}

pub async fn fetch_ci_runs(
    db: &Database,
    workspace_root: &Path,
    api_base_override: Option<&str>,
) -> Result<Value> {
    let workflows = scan_local_workflows(workspace_root);
    let repo = detect_github_repo(workspace_root)?;
    let pat = resolve_github_pat(db, workspace_root);
    let base = github_api_base(api_base_override)?;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .user_agent("GeminiBotsStudio/0.9")
        .build()?;
    let url = format!("{base}/repos/{}/{}/actions/runs?per_page=15", repo.owner, repo.repo);
    let mut req = client
        .get(&url)
        .header("Accept", "application/vnd.github+json");
    if let Some(ref tok) = pat {
        req = req.bearer_auth(tok);
    }

    let resp = req.send().await.context("Failed to query GitHub Actions runs")?;
    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!(
            "GitHub API returned HTTP {}: {}",
            status.as_u16(),
            body_text.chars().take(300).collect::<String>()
        ));
    }
    let parsed: Value = serde_json::from_str(&body_text).unwrap_or(json!({}));
    let runs = parsed
        .get("workflow_runs")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    Ok(json!({
        "repo": repo,
        "workflows": workflows,
        "auth_configured": pat.is_some(),
        "runs": runs,
    }))
}

pub async fn diagnose_ci_run(
    db: &Database,
    workspace_root: &Path,
    run_id: u64,
    api_base_override: Option<&str>,
) -> Result<CiDiagnosisReport> {
    let repo = detect_github_repo(workspace_root)?;
    let pat = resolve_github_pat(db, workspace_root);
    let base = github_api_base(api_base_override)?;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(25))
        .user_agent("GeminiBotsStudio/0.9")
        .build()?;

    let run_url = format!("{base}/repos/{}/{}/actions/runs/{run_id}", repo.owner, repo.repo);
    let mut run_req = client.get(&run_url).header("Accept", "application/vnd.github+json");
    if let Some(ref tok) = pat {
        run_req = run_req.bearer_auth(tok);
    }
    let run_val: Value = run_req
        .send()
        .await?
        .json()
        .await
        .unwrap_or_else(|_| json!({}));

    let jobs_url = format!("{base}/repos/{}/{}/actions/runs/{run_id}/jobs", repo.owner, repo.repo);
    let mut jobs_req = client.get(&jobs_url).header("Accept", "application/vnd.github+json");
    if let Some(ref tok) = pat {
        jobs_req = jobs_req.bearer_auth(tok);
    }
    let jobs_val: Value = jobs_req
        .send()
        .await?
        .json()
        .await
        .unwrap_or_else(|_| json!({}));

    let mut failed_jobs = Vec::new();
    let mut failed_steps = Vec::new();
    if let Some(jobs) = jobs_val.get("jobs").and_then(|v| v.as_array()) {
        for job in jobs {
            let concl = job.get("conclusion").and_then(|v| v.as_str()).unwrap_or("");
            if matches!(concl, "failure" | "timed_out" | "cancelled" | "action_required") {
                failed_jobs.push(json!({
                    "id": job.get("id"),
                    "name": job.get("name"),
                    "conclusion": concl,
                    "html_url": job.get("html_url"),
                }));
                if let Some(steps) = job.get("steps").and_then(|v| v.as_array()) {
                    for st in steps {
                        let st_concl = st.get("conclusion").and_then(|v| v.as_str()).unwrap_or("");
                        if matches!(st_concl, "failure" | "timed_out") {
                            failed_steps.push(json!({
                                "job": job.get("name"),
                                "number": st.get("number"),
                                "name": st.get("name"),
                                "conclusion": st_concl,
                            }));
                        }
                    }
                }
            }
        }
    }

    let logs_url = format!("{base}/repos/{}/{}/actions/runs/{run_id}/logs", repo.owner, repo.repo);
    let mut logs_req = client.get(&logs_url).header("Accept", "application/vnd.github+json");
    if let Some(ref tok) = pat {
        logs_req = logs_req.bearer_auth(tok);
    }
    let mut combined_log = String::new();
    if let Ok(resp) = logs_req.send().await {
        if resp.status().is_success() {
            if let Ok(bytes) = resp.bytes().await {
                if bytes.len() <= 32 * 1024 * 1024 {
                    if let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes.as_ref())) {
                        for i in 0..archive.len().min(40) {
                            if let Ok(entry) = archive.by_index(i) {
                                let name = entry.name().to_string();
                                if name.contains("..") || entry.is_dir() || entry.size() > 2 * 1024 * 1024 {
                                    continue;
                                }
                                let mut s = String::new();
                                let mut limited = entry.take(512 * 1024);
                                if limited.read_to_string(&mut s).is_ok() {
                                    combined_log.push_str(&format!("\n=== {name} ===\n{s}"));
                                }
                            }
                        }
                    } else {
                        combined_log = String::from_utf8_lossy(&bytes).chars().take(64_000).collect();
                    }
                }
            }
        }
    }

    let (error_lines, workspace_hints) = extract_ci_error_lines_and_hints(workspace_root, &combined_log);

    Ok(CiDiagnosisReport {
        run_id,
        repo,
        status: run_val
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string(),
        conclusion: run_val
            .get("conclusion")
            .and_then(|v| v.as_str())
            .map(String::from),
        failed_jobs,
        failed_steps,
        error_lines,
        workspace_hints,
        log_excerpt: combined_log.chars().take(8000).collect(),
    })
}

pub fn extract_ci_error_lines_and_hints(
    workspace_root: &Path,
    log_text: &str,
) -> (Vec<String>, Vec<WorkspaceErrorHint>) {
    let mut error_lines = Vec::new();
    let mut hints = Vec::new();
    let mut seen_hints = HashSet::new();

    let re_rust_loc = Regex::new(r"-->\s*([A-Za-z0-9_.\-/\\]+):(\d+)").ok();
    let re_generic_loc = Regex::new(r"([A-Za-z0-9_.\-/\\]+\.(?:rs|ts|tsx|js|jsx|py|go|java)):(\d+)(?::\d+)?").ok();
    let re_ts_paren = Regex::new(r"([A-Za-z0-9_.\-/\\]+\.(?:ts|tsx|js|jsx))\((\d+),\d+\)").ok();

    for raw_line in log_text.lines() {
        let line = raw_line.trim();
        let lower = line.to_ascii_lowercase();
        let is_err = lower.contains("error[")
            || lower.contains("error:")
            || lower.contains("error ts")
            || lower.contains("failed")
            || lower.contains("panicked at")
            || lower.contains("##[error]")
            || lower.contains("process completed with exit code");

        if is_err && error_lines.len() < 40 {
            error_lines.push(line.chars().take(280).collect());
        }

        let mut candidate: Option<(String, Option<usize>)> = None;
        if let Some(ref re) = re_rust_loc {
            if let Some(c) = re.captures(line) {
                candidate = Some((
                    c[1].replace('\\', "/"),
                    c[2].parse::<usize>().ok(),
                ));
            }
        }
        if candidate.is_none() {
            if let Some(ref re) = re_ts_paren {
                if let Some(c) = re.captures(line) {
                    candidate = Some((
                        c[1].replace('\\', "/"),
                        c[2].parse::<usize>().ok(),
                    ));
                }
            }
        }
        if candidate.is_none() {
            if let Some(ref re) = re_generic_loc {
                if let Some(c) = re.captures(line) {
                    candidate = Some((
                        c[1].replace('\\', "/"),
                        c[2].parse::<usize>().ok(),
                    ));
                }
            }
        }

        if let Some((path_raw, line_no)) = candidate {
            let trimmed_rel = path_raw.trim_start_matches("./");
            if let Ok(abs) = resolve_within_workspace(workspace_root, trimmed_rel) {
                if abs.is_file() {
                    let key = format!("{trimmed_rel}:{}", line_no.unwrap_or(0));
                    if seen_hints.insert(key) && hints.len() < 20 {
                        hints.push(WorkspaceErrorHint {
                            path: trimmed_rel.to_string(),
                            line: line_no,
                            message: line.chars().take(220).collect(),
                        });
                    }
                }
            }
        }
    }

    (error_lines, hints)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::get, Router};
    use std::io::Write;
    use tempfile::tempdir;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    #[test]
    fn parses_github_remotes_and_maps_error_hints() {
        assert_eq!(
            parse_github_owner_repo("https://github.com/acme/demo-app.git"),
            Some(("acme".into(), "demo-app".into()))
        );
        assert_eq!(
            parse_github_owner_repo("git@github.com:acme/demo-app.git"),
            Some(("acme".into(), "demo-app".into()))
        );

        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src/app.ts"), "export const x = 1;").unwrap();
        let log = "src/app.ts(1,14): error TS2322: Type 'number' is not assignable to type 'string'.\n##[error]Process completed with exit code 1.";
        let (errs, hints) = extract_ci_error_lines_and_hints(ws, log);
        assert_eq!(errs.len(), 2);
        assert_eq!(hints.len(), 1);
        assert_eq!(hints[0].path, "src/app.ts");
        assert_eq!(hints[0].line, Some(1));
    }

    #[tokio::test]
    async fn ci_runs_and_diagnose_fetch_from_github_api_zip() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("repo");
        std::fs::create_dir_all(ws.join(".git")).unwrap();
        std::fs::create_dir_all(ws.join(".github/workflows")).unwrap();
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(
            ws.join(".git/config"),
            "[remote \"origin\"]\n\turl = https://github.com/acme/widgets.git\n",
        )
        .unwrap();
        std::fs::write(
            ws.join(".github/workflows/ci.yml"),
            "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
        )
        .unwrap();
        std::fs::write(ws.join("src/lib.rs"), "pub fn broken() {}\n").unwrap();

        let mut zip_buf = Cursor::new(Vec::new());
        {
            let mut zw = ZipWriter::new(&mut zip_buf);
            zw.start_file("test/1_Run cargo test.txt", SimpleFileOptions::default())
                .unwrap();
            zw.write_all(b"error[E0308]: mismatched types\n  --> src/lib.rs:1:1\n##[error]Process completed with exit code 101.\n")
                .unwrap();
            zw.finish().unwrap();
        }
        let zip_bytes = zip_buf.into_inner();

        let app = Router::new()
            .route(
                "/repos/acme/widgets/actions/runs",
                get(|| async {
                    axum::Json(json!({
                        "workflow_runs": [{ "id": 4242, "name": "CI", "status": "completed", "conclusion": "failure" }]
                    }))
                }),
            )
            .route(
                "/repos/acme/widgets/actions/runs/4242",
                get(|| async {
                    axum::Json(json!({ "id": 4242, "status": "completed", "conclusion": "failure" }))
                }),
            )
            .route(
                "/repos/acme/widgets/actions/runs/4242/jobs",
                get(|| async {
                    axum::Json(json!({
                        "jobs": [{
                            "id": 99,
                            "name": "test",
                            "conclusion": "failure",
                            "steps": [{ "number": 3, "name": "Run cargo test", "conclusion": "failure" }]
                        }]
                    }))
                }),
            )
            .route(
                "/repos/acme/widgets/actions/runs/4242/logs",
                get(move || {
                    let b = zip_bytes.clone();
                    async move { ([(axum::http::header::CONTENT_TYPE, "application/zip")], b) }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let base = format!("http://{addr}");
        let runs = fetch_ci_runs(&db, &ws, Some(&base)).await.unwrap();
        assert_eq!(runs["runs"][0]["id"], 4242);
        assert_eq!(runs["workflows"][0]["name"], "CI");

        let diag = diagnose_ci_run(&db, &ws, 4242, Some(&base)).await.unwrap();
        assert_eq!(diag.conclusion.as_deref(), Some("failure"));
        assert_eq!(diag.failed_steps.len(), 1);
        assert_eq!(diag.workspace_hints[0].path, "src/lib.rs");
        assert_eq!(diag.workspace_hints[0].line, Some(1));
    }
}
