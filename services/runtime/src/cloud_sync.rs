use anyhow::{anyhow, Context, Result};
use base64::Engine as _;
use chrono::Utc;
use futures::StreamExt;
use regex::Regex;
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use walkdir::WalkDir;

use crate::db::Database;
use crate::engine::RunManager;
use crate::google_auth::{
    build_cloud_proof_headers, ensure_cloud_access_token, force_refresh_cloud_access_token,
};
use crate::image_gen::{generated_images_dir, sniff_image_format_and_dims};
use crate::providers::cloud_base_url;

static ACTIVE_SSE_BRIDGES: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

static SECRET_REDACT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(nvapi-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|gh[ps]_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{16,})\b")
        .expect("valid secret regex")
});

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudPendingPatch {
    pub id: String,
    pub path: String,
    #[serde(default = "default_upsert")]
    pub action: String,
    pub content: Option<String>,
    #[serde(default)]
    pub before_content: Option<String>,
    #[serde(default)]
    pub unified_diff: String,
    #[serde(default)]
    pub added_lines: Option<i64>,
    #[serde(default)]
    pub removed_lines: Option<i64>,
    #[serde(default)]
    pub summary: String,
    #[serde(default = "default_pending")]
    pub status: String,
    #[serde(default)]
    pub created_at: String,
}

fn default_upsert() -> String {
    "upsert".to_string()
}

fn default_pending() -> String {
    "pending".to_string()
}

fn default_ask_before_write() -> String {
    "ask_before_write".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudRunLinkRecord {
    pub local_run_id: String,
    pub cloud_run_id: String,
    pub conversation_id: String,
    pub cloud_conversation_id: Option<String>,
    pub workspace_root: Option<String>,
    pub bot_id: Option<String>,
    pub bot_name: Option<String>,
    pub last_synced_seq: i64,
    pub status: String,
    #[serde(default = "default_ask_before_write")]
    pub permission_profile: String,
    pub pending_patches: Vec<CloudPendingPatch>,
    pub error_message: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSyncReport {
    pub synced_runs: usize,
    pub synced_events: usize,
    pub completed_runs: Vec<String>,
    pub offline_errors: Vec<String>,
}

fn build_cloud_http_client(timeout_secs: u64) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| anyhow!("HTTP client init failed: {e}"))
}

fn build_cloud_sse_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| anyhow!("SSE HTTP client init failed: {e}"))
}

fn is_skipped_dir_or_secret_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        ".git"
            | "node_modules"
            | "bower_components"
            | "jspm_packages"
            | "target"
            | "dist"
            | "build"
            | "out"
            | ".next"
            | ".nuxt"
            | ".output"
            | ".svelte-kit"
            | ".parcel-cache"
            | ".turbo"
            | ".vite"
            | ".cache"
            | ".venv"
            | "venv"
            | "env"
            | "__pycache__"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | ".tox"
            | "site-packages"
            | "vendor"
            | "pods"
            | "carthage"
            | ".gradle"
            | ".mvn"
            | "obj"
            | "coverage"
            | ".nyc_output"
            | "playwright-report"
            | "test-results"
            | ".geminibots"
            | ".gemini-bots"
            | ".idea"
            | "third_party"
            | "extern"
            | "external"
            | "submodules"
            | ".cargo"
            | ".rustup"
            | "pkg"
    ) || lower.starts_with(".env")
        || lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower.ends_with(".p12")
        || lower.ends_with(".pfx")
        || lower.ends_with(".jks")
        || lower.ends_with(".keystore")
        || lower.contains("id_rsa")
        || lower.contains("id_ed25519")
}

fn is_skipped_library_or_binary_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "package-lock.json"
            | "yarn.lock"
            | "pnpm-lock.yaml"
            | "bun.lock"
            | "bun.lockb"
            | "cargo.lock"
            | "poetry.lock"
            | "pipfile.lock"
            | "composer.lock"
            | "gemfile.lock"
            | "go.sum"
            | ".ds_store"
            | "thumbs.db"
    ) {
        return true;
    }
    if lower.ends_with(".min.js")
        || lower.ends_with(".min.css")
        || lower.ends_with(".bundle.js")
        || lower.ends_with(".chunk.js")
        || lower.ends_with(".map")
    {
        return true;
    }
    let ext = lower.rsplit('.').next().unwrap_or("");
    if ext != lower {
        return matches!(
            ext,
            "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "ico"
                | "bmp"
                | "tiff"
                | "tif"
                | "mp4"
                | "mov"
                | "avi"
                | "mkv"
                | "webm"
                | "mp3"
                | "wav"
                | "ogg"
                | "flac"
                | "woff"
                | "woff2"
                | "ttf"
                | "otf"
                | "eot"
                | "pdf"
                | "zip"
                | "tar"
                | "gz"
                | "tgz"
                | "7z"
                | "rar"
                | "exe"
                | "dll"
                | "so"
                | "dylib"
                | "wasm"
                | "a"
                | "o"
                | "obj"
                | "lib"
                | "pdb"
                | "pyc"
                | "pyo"
                | "class"
                | "jar"
                | "war"
                | "sqlite"
                | "sqlite3"
                | "db"
                | "db-shm"
                | "db-wal"
                | "msi"
                | "dmg"
                | "deb"
                | "rpm"
                | "glb"
                | "gltf"
                | "fbx"
                | "blend"
                | "psd"
                | "ai"
                | "xlsx"
                | "xls"
                | "docx"
                | "doc"
                | "pptx"
                | "ppt"
        );
    }
    false
}

fn code_file_priority(rel_posix: &str, file_name_lower: &str, lower_prompt: &str) -> u8 {
    let prompt_hit = (!lower_prompt.is_empty() && lower_prompt.contains(&rel_posix.to_ascii_lowercase()))
        || (!file_name_lower.is_empty() && !lower_prompt.is_empty() && lower_prompt.contains(file_name_lower));
    if prompt_hit
        || matches!(
            file_name_lower,
            "package.json"
                | "cargo.toml"
                | "tsconfig.json"
                | "pyproject.toml"
                | "go.mod"
                | "readme.md"
                | "agents.md"
        )
    {
        return 0;
    }
    let ext = file_name_lower.rsplit('.').next().unwrap_or("");
    if matches!(
        ext,
        "rs" | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "py"
            | "go"
            | "java"
            | "kt"
            | "cs"
            | "cpp"
            | "cc"
            | "c"
            | "h"
            | "hpp"
            | "swift"
            | "rb"
            | "php"
            | "vue"
            | "svelte"
            | "lua"
            | "luau"
            | "dart"
            | "zig"
            | "ex"
            | "exs"
            | "scala"
            | "sql"
            | "graphql"
    ) {
        return 1;
    }
    if matches!(
        ext,
        "css"
            | "scss"
            | "sass"
            | "less"
            | "html"
            | "htm"
            | "xml"
            | "json"
            | "toml"
            | "yaml"
            | "yml"
            | "md"
            | "sh"
            | "ps1"
            | "bat"
            | "cmd"
    ) || matches!(file_name_lower, "dockerfile" | "makefile")
    {
        return 2;
    }
    3
}

fn is_image_file_ext(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    ext != lower && matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tif" | "tiff")
}

pub fn compress_image_bytes_to_data_url(raw_bytes: &[u8]) -> Option<(String, String)> {
    use image::codecs::jpeg::JpegEncoder;
    use image::imageops::FilterType;

    if raw_bytes.is_empty() || raw_bytes.len() > 12 * 1024 * 1024 {
        return None;
    }
    let decoded = image::load_from_memory(raw_bytes).ok()?;
    let (w, h) = (decoded.width(), decoded.height());
    let resized = if w > 1280 || h > 1280 {
        decoded.resize(1280, 1280, FilterType::Triangle)
    } else {
        decoded
    };
    let rgba = resized.to_rgba8();
    let (rw, rh) = rgba.dimensions();
    let mut rgb = image::RgbImage::new(rw, rh);
    for (x, y, px) in rgba.enumerate_pixels() {
        let a = f32::from(px[3]) / 255.0;
        let inv = 1.0 - a;
        let r = (f32::from(px[0]) * a + 18.0 * inv).round().clamp(0.0, 255.0) as u8;
        let g = (f32::from(px[1]) * a + 24.0 * inv).round().clamp(0.0, 255.0) as u8;
        let b = (f32::from(px[2]) * a + 38.0 * inv).round().clamp(0.0, 255.0) as u8;
        rgb.put_pixel(x, y, image::Rgb([r, g, b]));
    }
    let mut out_buf: Vec<u8> = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut out_buf, 78);
    enc.encode(rgb.as_raw(), rw, rh, image::ExtendedColorType::Rgb8)
        .ok()?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&out_buf);
    Some(("image/jpeg".to_string(), format!("data:image/jpeg;base64,{b64}")))
}

pub fn compress_data_url_for_cloud(raw_data_url: &str) -> Option<(String, String)> {
    let trimmed = raw_data_url.trim();
    if !trimmed.starts_with("data:image/") {
        return None;
    }
    let (meta, b64) = trimmed.split_once(";base64,")?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim()).ok()?;
    if bytes.len() <= 90_000 {
        let mime = meta.strip_prefix("data:").unwrap_or("image/jpeg").to_string();
        return Some((mime, trimmed.to_string()));
    }
    compress_image_bytes_to_data_url(&bytes)
}

fn image_file_priority(rel_posix: &str, file_name_lower: &str, lower_prompt: &str) -> u8 {
    if (!lower_prompt.is_empty() && lower_prompt.contains(&rel_posix.to_ascii_lowercase()))
        || (!file_name_lower.is_empty() && !lower_prompt.is_empty() && lower_prompt.contains(file_name_lower))
    {
        return 0;
    }
    if rel_posix.to_ascii_lowercase().contains("screenshot")
        || file_name_lower.contains("mock")
        || file_name_lower.contains("ui")
        || file_name_lower.contains("design")
    {
        return 1;
    }
    2
}

fn scrub_secrets(raw: &str) -> String {
    SECRET_REDACT_RE.replace_all(raw, "[REDACTED]").to_string()
}

pub fn collect_workspace_context(workspace_root: Option<&str>, user_prompt: &str) -> Option<Value> {
    const MAX_TREE_LINES: usize = 3000;
    const MAX_FILES: usize = 500;
    const MAX_FILE_BYTES: u64 = 256 * 1024;
    const MAX_FILE_CHARS: usize = 180_000;
    const MAX_TOTAL_BYTES: usize = 12 * 1024 * 1024;
    const MAX_IMAGES: usize = 6;
    const MAX_IMAGE_RAW_BYTES: u64 = 8 * 1024 * 1024;

    let root_str = workspace_root?.trim();
    if root_str.is_empty() {
        return None;
    }
    let root = Path::new(root_str);
    if !root.is_dir() {
        return None;
    }
    let ws_name = root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace")
        .to_string();

    let mut tree_lines: Vec<String> = Vec::new();
    let mut candidate_files: Vec<(u8, usize, String, PathBuf)> = Vec::new();
    let mut candidate_images: Vec<(u8, usize, String, PathBuf)> = Vec::new();
    let lower_prompt = user_prompt.to_ascii_lowercase();
    let mut total_files_scanned: usize = 0;

    for entry in WalkDir::new(root)
        .max_depth(12)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !is_skipped_dir_or_secret_file(&name)
        })
        .flatten()
    {
        if entry.depth() == 0 {
            continue;
        }
        let name = entry.file_name().to_string_lossy();
        let is_img = entry.file_type().is_file() && is_image_file_ext(&name);
        if entry.file_type().is_file() && !is_img && is_skipped_library_or_binary_file(&name) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let rel_posix = rel.to_string_lossy().replace('\\', "/");
        if rel_posix.is_empty() {
            continue;
        }
        if tree_lines.len() < MAX_TREE_LINES {
            tree_lines.push(rel_posix.clone());
        }
        if entry.file_type().is_file() {
            total_files_scanned += 1;
            let file_name_lower = name.to_ascii_lowercase();
            if is_img {
                let prio = image_file_priority(&rel_posix, &file_name_lower, &lower_prompt);
                candidate_images.push((prio, rel_posix.len(), rel_posix, entry.path().to_path_buf()));
            } else {
                let prio = code_file_priority(&rel_posix, &file_name_lower, &lower_prompt);
                candidate_files.push((prio, rel_posix.len(), rel_posix, entry.path().to_path_buf()));
            }
        }
    }

    candidate_files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));
    candidate_images.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));

    let mut attached_files: Vec<Value> = Vec::new();
    let mut total_bytes_loaded: usize = 0;
    let mut truncated = false;

    for (_, _, rel, path) in candidate_files {
        if attached_files.len() >= MAX_FILES || total_bytes_loaded >= MAX_TOTAL_BYTES {
            truncated = true;
            break;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(raw_bytes) = std::fs::read(&path) else {
            continue;
        };
        if raw_bytes.iter().take(4096).any(|&b| b == 0) {
            continue;
        }
        let Ok(raw_text) = String::from_utf8(raw_bytes) else {
            continue;
        };
        let scrubbed = scrub_secrets(&raw_text);
        let content: String = if scrubbed.chars().count() > MAX_FILE_CHARS {
            truncated = true;
            scrubbed.chars().take(MAX_FILE_CHARS).collect()
        } else {
            scrubbed
        };
        if total_bytes_loaded + content.len() > MAX_TOTAL_BYTES {
            truncated = true;
            continue;
        }
        total_bytes_loaded += content.len();
        attached_files.push(json!({
            "path": rel,
            "content": content,
        }));
    }

    let mut attached_images: Vec<Value> = Vec::new();
    for (_, _, rel, path) in candidate_images {
        if attached_images.len() >= MAX_IMAGES {
            break;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if meta.len() == 0 || meta.len() > MAX_IMAGE_RAW_BYTES {
            continue;
        }
        let Ok(raw_bytes) = std::fs::read(&path) else {
            continue;
        };
        if let Some((mime, data_url)) = compress_image_bytes_to_data_url(&raw_bytes) {
            if data_url.len() <= 1_600_000 {
                attached_images.push(json!({
                    "path": rel,
                    "mime_type": mime,
                    "data_url": data_url,
                }));
            }
        }
    }

    let total_files_loaded = attached_files.len();
    let total_images_compressed = attached_images.len();
    Some(json!({
        "workspace_name": ws_name,
        "tree_lines": tree_lines,
        "files": attached_files,
        "images": attached_images,
        "total_files_scanned": total_files_scanned,
        "total_files_loaded": total_files_loaded,
        "total_images_compressed": total_images_compressed,
        "total_bytes_loaded": total_bytes_loaded,
        "truncated": truncated,
    }))
}

pub fn materialize_cloud_images(app_data_dir: &Path, raw_images: &[Value]) -> Vec<Value> {
    let dir = generated_images_dir(app_data_dir);
    let _ = std::fs::create_dir_all(&dir);
    let mut out = Vec::with_capacity(raw_images.len());

    for (idx, item) in raw_images.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let id = obj
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("cimg_{}", uuid::Uuid::new_v4().simple()));
        let prompt = obj
            .get("prompt")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let model = obj
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("gemini-web-image")
            .to_string();

        if let Some(existing_url) = obj.get("url").and_then(|v| v.as_str()) {
            if existing_url.starts_with("/api/images/files/") {
                out.push(item.clone());
                continue;
            }
        }

        if let Some(b64_raw) = obj.get("b64_json").and_then(|v| v.as_str()) {
            let clean_b64 = b64_raw
                .split_once("base64,")
                .map(|(_, rest)| rest)
                .unwrap_or(b64_raw)
                .trim();
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(clean_b64) {
                if !bytes.is_empty() {
                    let (ext, mime, width, height) = sniff_image_format_and_dims(&bytes);
                    let safe_id: String = id
                        .chars()
                        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
                        .collect();
                    let filename = format!("{safe_id}_{}.{}", idx + 1, ext);
                    let dest = dir.join(&filename);
                    if std::fs::write(&dest, &bytes).is_ok() {
                        out.push(json!({
                            "id": id,
                            "filename": filename,
                            "url": format!("/api/images/files/{filename}"),
                            "local_path": dest.to_string_lossy().to_string(),
                            "mime_type": mime,
                            "width": width,
                            "height": height,
                            "size_bytes": bytes.len(),
                            "prompt": prompt,
                            "model": model,
                        }));
                        continue;
                    }
                }
            }
        }
        out.push(item.clone());
    }

    out
}

pub fn load_cloud_run_links(db: &Database, conversation_id: Option<&str>) -> Result<Vec<CloudRunLinkRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut sql = "SELECT local_run_id, cloud_run_id, conversation_id, cloud_conversation_id, workspace_root, bot_id, bot_name, last_synced_seq, status, permission_profile, pending_patches_json, error_message, created_at, updated_at FROM cloud_run_links".to_string();
    if conversation_id.is_some() {
        sql.push_str(" WHERE conversation_id = ?1");
    }
    sql.push_str(" ORDER BY created_at DESC LIMIT 50");

    let map_row = |r: &rusqlite::Row<'_>| -> rusqlite::Result<CloudRunLinkRecord> {
        let patches_raw: String = r.get(10)?;
        let pending_patches: Vec<CloudPendingPatch> =
            serde_json::from_str(&patches_raw).unwrap_or_default();
        Ok(CloudRunLinkRecord {
            local_run_id: r.get(0)?,
            cloud_run_id: r.get(1)?,
            conversation_id: r.get(2)?,
            cloud_conversation_id: r.get(3)?,
            workspace_root: r.get(4)?,
            bot_id: r.get(5)?,
            bot_name: r.get(6)?,
            last_synced_seq: r.get(7)?,
            status: r.get(8)?,
            permission_profile: r.get::<_, Option<String>>(9)?.unwrap_or_else(default_ask_before_write),
            pending_patches,
            error_message: r.get(11)?,
            created_at: r.get(12)?,
            updated_at: r.get(13)?,
        })
    };

    let mut stmt = conn.prepare(&sql)?;
    let collected: Vec<CloudRunLinkRecord> = if let Some(cid) = conversation_id {
        stmt.query_map(params![cid], map_row)?
            .filter_map(|x| x.ok())
            .collect()
    } else {
        stmt.query_map([], map_row)?
            .filter_map(|x| x.ok())
            .collect()
    };
    Ok(collected)
}

pub fn load_pending_sync_links(db: &Database) -> Result<Vec<CloudRunLinkRecord>> {
    let all = load_cloud_run_links(db, None)?;
    Ok(all
        .into_iter()
        .filter(|l| matches!(l.status.as_str(), "running" | "reconnecting"))
        .collect())
}

pub fn sanitize_workspace_rel_path(workspace_root: &Path, raw_rel: &str) -> Result<PathBuf> {
    let normalized = raw_rel.trim().replace('\\', "/");
    if normalized.is_empty() || normalized.contains('\0') {
        return Err(anyhow!("Empty or invalid relative path"));
    }
    let rel_path = Path::new(&normalized);
    if rel_path.is_absolute() {
        return Err(anyhow!("Absolute paths are not permitted"));
    }
    let mut clean_rel = PathBuf::new();
    for comp in rel_path.components() {
        match comp {
            Component::Normal(p) => clean_rel.push(p),
            Component::CurDir => {}
            _ => return Err(anyhow!("Path traversal segment is not permitted")),
        }
    }
    if clean_rel.as_os_str().is_empty() {
        return Err(anyhow!("Empty relative path"));
    }
    let ws_canon = std::fs::canonicalize(workspace_root)
        .with_context(|| format!("Invalid workspace_root {}", workspace_root.display()))?;
    let target = ws_canon.join(&clean_rel);
    if let Ok(canon_target) = std::fs::canonicalize(&target) {
        if !canon_target.starts_with(&ws_canon) {
            return Err(anyhow!("Resolved path escapes workspace root"));
        }
    } else if let Some(parent) = target.parent() {
        if let Ok(canon_parent) = std::fs::canonicalize(parent) {
            if !canon_parent.starts_with(&ws_canon) {
                return Err(anyhow!("Parent path escapes workspace root"));
            }
        }
    }
    Ok(target)
}

pub fn start_cloud_run_from_local(
    db: Arc<Database>,
    runs: Arc<RunManager>,
    args: StartCloudRunArgs,
) -> tokio::task::JoinHandle<()> {
    let cloud_base = cloud_base_url();
    tokio::spawn(async move {
        let local_run_id = args.local_run_id.clone();
        let conv_id = args.conversation_id.clone();
        let bot_name = args.bot_name.clone();

        let token = match ensure_cloud_access_token(&db).await {
            Ok(t) => t,
            Err(err) => {
                let msg = format!("Cloud sign-in required for Cloud Mode: {err}");
                mark_local_run_failed(&db, &runs, &local_run_id, &bot_name, &msg);
                return;
            }
        };

        let history: Vec<Value> = {
            let conn = match db.conn.lock() {
                Ok(c) => c,
                Err(_) => {
                    mark_local_run_failed(&db, &runs, &local_run_id, &bot_name, "Database lock failed");
                    return;
                }
            };
            let mut list = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT role, content FROM messages WHERE conversation_id = ?1 ORDER BY created_at DESC LIMIT 12",
            ) {
                if let Ok(rows) = stmt.query_map(params![conv_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    let mut collected: Vec<(String, String)> = rows.filter_map(|x| x.ok()).collect();
                    collected.reverse();
                    for (role, content) in collected {
                        if matches!(role.as_str(), "user" | "assistant") {
                            list.push(json!({ "role": role, "content": content }));
                        }
                    }
                }
            }
            list
        };

        let workspace_context = collect_workspace_context(args.workspace_root.as_deref(), &args.user_prompt);
        let loaded_files_count = workspace_context
            .as_ref()
            .and_then(|v| v.get("total_files_loaded"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let payload = build_cloud_run_start_payload(&args, &history, workspace_context.as_ref());

        let client = match build_cloud_http_client(120) {
            Ok(c) => c,
            Err(e) => {
                mark_local_run_failed(&db, &runs, &local_run_id, &bot_name, &e.to_string());
                return;
            }
        };

        let start_url = format!("{}/v1/ai/runs", cloud_base.trim_end_matches('/'));
        let payload_bytes = serde_json::to_vec(&payload).unwrap_or_default();
        let mut active_token = token;
        let mut resp_opt = None;
        for attempt in 0..3 {
            let proof_headers =
                build_cloud_proof_headers(&db, "POST", "/v1/ai/runs", &payload_bytes);
            let res = client
                .post(&start_url)
                .headers(proof_headers)
                .header(AUTHORIZATION, format!("Bearer {active_token}"))
                .header(CONTENT_TYPE, "application/json")
                .body(payload_bytes.clone())
                .send()
                .await;
            match res {
                Ok(resp) if matches!(resp.status().as_u16(), 401 | 403) && attempt == 0 => {
                    if let Ok(refreshed) = force_refresh_cloud_access_token(&db).await {
                        active_token = refreshed;
                        continue;
                    }
                    resp_opt = Some(Ok(resp));
                    break;
                }
                Ok(resp) if resp.status().as_u16() == 429 && attempt < 2 => {
                    tokio::time::sleep(std::time::Duration::from_millis(800 * (attempt as u64 + 1))).await;
                    continue;
                }
                other => {
                    resp_opt = Some(other);
                    break;
                }
            }
        }

        let resp = match resp_opt {
            Some(Ok(r)) => r,
            Some(Err(err)) => {
                let msg = format!("Could not reach Gemini Bots Cloud ({start_url}): {err}");
                mark_local_run_failed(&db, &runs, &local_run_id, &bot_name, &msg);
                return;
            }
            None => {
                mark_local_run_failed(&db, &runs, &local_run_id, &bot_name, "Cloud run start failed");
                return;
            }
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let err_txt = resp.text().await.unwrap_or_default();
            let clean_err = crate::providers::summarize_html_or_http_error(Some(status.as_u16()), &err_txt);
            let msg = format!("Cloud run error ({status}): {clean_err}");
            mark_local_run_failed(&db, &runs, &local_run_id, &bot_name, &msg);
            return;
        }

        let start_json: Value = match resp.json().await {
            Ok(v) => v,
            Err(err) => {
                mark_local_run_failed(&db, &runs, &local_run_id, &bot_name, &format!("Invalid Cloud response: {err}"));
                return;
            }
        };

        let cloud_run_id = start_json
            .get("run_id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if cloud_run_id.is_empty() {
            mark_local_run_failed(&db, &runs, &local_run_id, &bot_name, "Cloud response missing run_id");
            return;
        }
        let cloud_conv_id = start_json
            .get("conversation_id")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        let now = Utc::now().to_rfc3339();
        let persisted = db.conn.lock().ok().and_then(|conn| {
            conn.execute(
                "INSERT INTO cloud_run_links(
                    local_run_id, cloud_run_id, conversation_id, cloud_conversation_id,
                    workspace_root, bot_id, bot_name, last_synced_seq, status,
                    permission_profile, pending_patches_json, created_at, updated_at
                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,0,'running',?8,'[]',?9,?9)
                 ON CONFLICT(local_run_id) DO NOTHING",
                params![
                    local_run_id,
                    cloud_run_id,
                    conv_id,
                    cloud_conv_id,
                    args.workspace_root,
                    args.bot_id,
                    bot_name,
                    args.permission_profile,
                    now
                ],
            ).ok()?;
            conn.query_row(
                "SELECT r.status FROM runs r JOIN cloud_run_links c ON c.local_run_id = r.id
                 WHERE r.id = ?1 AND c.cloud_run_id = ?2",
                params![local_run_id, cloud_run_id], |r| r.get::<_, String>(0),
            ).ok()
        });
        let Some(local_status) = persisted else {
            mark_local_run_failed(&db, &runs, &local_run_id, &bot_name,
                "Cloud accepted the task but the local link could not be saved. Check Cloud Runs before retrying.");
            return;
        };
        if local_status == "canceled" {
            // The user may have stopped the task while the initial POST was in flight.
            let _ = cancel_linked_cloud_run(&db, &local_run_id).await;
            return;
        }

        let _ = runs.emit_event(
            &local_run_id,
            "cloud_run_linked",
            Some(&bot_name),
            None,
            &format!(
                "Cloud accepted this task with {loaded_files_count} source files. Results sync on reconnect."
            ),
            None,
            json!({
                "cloud_run_id": cloud_run_id,
                "cloud_conversation_id": cloud_conv_id,
                "cloud_mode": true,
                "boost_mode": args.boost_mode,
                "teamwork_mode": args.teamwork_mode,
                "swarm_mode": args.swarm_mode,
                "council_mode": args.council_mode,
                "workspace_files_loaded": loaded_files_count,
            }),
        );

        let _ = bridge_cloud_sse_until_disconnect(
            &db,
            &runs,
            &cloud_base,
            &active_token,
            &local_run_id,
            &cloud_run_id,
            &conv_id,
            args.bot_id.as_deref(),
            &bot_name,
            0,
        )
        .await;
    })
}

pub struct StartCloudRunArgs {
    pub local_run_id: String,
    pub conversation_id: String,
    pub workspace_root: Option<String>,
    pub bot_id: Option<String>,
    pub bot_name: String,
    pub execution_mode: String,
    pub permission_profile: String,
    pub model_id: String,
    pub reasoning_effort: Option<String>,
    pub temperature: Option<f32>,
    pub user_prompt: String,
    pub image_mode: bool,
    pub goal_mode: bool,
    pub boost_mode: bool,
    pub teamwork_mode: bool,
    pub swarm_mode: bool,
    pub council_mode: bool,
    pub handoff_from_local: bool,
    pub partial_assistant_text: Option<String>,
    pub attached_images: Vec<Value>,
}

fn build_cloud_run_start_payload(
    args: &StartCloudRunArgs,
    history: &[Value],
    workspace_context: Option<&Value>,
) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("idempotency_key".into(), json!(format!("idem_{}", args.local_run_id)));
    map.insert("title".into(), json!(args.user_prompt.chars().take(60).collect::<String>()));
    map.insert("model_id".into(), json!(args.model_id));
    if let Some(bid) = args.bot_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("bot_id".into(), json!(bid));
    }
    map.insert("execution_mode".into(), json!(args.execution_mode));
    map.insert("permission_profile".into(), json!(args.permission_profile));
    map.insert(
        "reasoning_effort".into(),
        json!(args.reasoning_effort.clone().unwrap_or_else(|| "medium".to_string())),
    );
    map.insert("temperature".into(), json!(args.temperature.unwrap_or(0.92)));
    map.insert("user_prompt".into(), json!(args.user_prompt));
    map.insert("image_mode".into(), json!(args.image_mode));
    map.insert("goal_mode".into(), json!(args.goal_mode));
    map.insert("boost_mode".into(), json!(args.boost_mode));
    map.insert("teamwork_mode".into(), json!(args.teamwork_mode));
    map.insert("swarm_mode".into(), json!(args.swarm_mode));
    map.insert("council_mode".into(), json!(args.council_mode));
    map.insert("history".into(), json!(history));
    if args.handoff_from_local {
        map.insert("handoff_from_local".into(), json!(true));
    }
    if let Some(partial) = args.partial_assistant_text.as_deref().filter(|s| !s.trim().is_empty()) {
        map.insert("partial_assistant_text".into(), json!(partial));
    }
    if !args.attached_images.is_empty() {
        map.insert("images".into(), json!(args.attached_images));
    }
    if let Some(ws) = workspace_context {
        map.insert("workspace_context".into(), ws.clone());
    }
    Value::Object(map)
}

fn mark_local_run_failed(
    db: &Database,
    runs: &RunManager,
    local_run_id: &str,
    bot_name: &str,
    message: &str,
) {
    let now = Utc::now().to_rfc3339();
    if let Ok(conn) = db.conn.lock() {
        let _ = conn.execute(
            "UPDATE runs SET status = 'failed', error_message = ?2, ended_at = ?3 WHERE id = ?1",
            params![local_run_id, message, now],
        );
    }
    let _ = runs.emit_event(
        local_run_id,
        "run_failed",
        Some(bot_name),
        None,
        message,
        None,
        json!({ "error": message, "cloud_run": true }),
    );
}

#[allow(clippy::too_many_arguments)]
async fn bridge_cloud_sse_until_disconnect(
    db: &Database,
    runs: &RunManager,
    cloud_base: &str,
    token: &str,
    local_run_id: &str,
    cloud_run_id: &str,
    conv_id: &str,
    bot_id: Option<&str>,
    bot_name: &str,
    after_seq: i64,
) -> Result<bool> {
    {
        let mut active = ACTIVE_SSE_BRIDGES.lock().unwrap();
        if !active.insert(cloud_run_id.to_string()) {
            return Ok(false);
        }
    }
    struct Guard(String);
    impl Drop for Guard {
        fn drop(&mut self) {
            if let Ok(mut active) = ACTIVE_SSE_BRIDGES.lock() {
                active.remove(&self.0);
            }
        }
    }
    let _guard = Guard(cloud_run_id.to_string());

    let client = build_cloud_sse_client()?;
    let sse_path = format!(
        "/v1/ai/runs/{}/events?after_seq={}",
        url::form_urlencoded::byte_serialize(cloud_run_id.as_bytes()).collect::<String>(),
        after_seq
    );
    let sse_url = format!("{}{}", cloud_base.trim_end_matches('/'), sse_path);
    let proof_headers = build_cloud_proof_headers(db, "GET", &sse_path, b"");

    let mut req_builder = client
        .get(&sse_url)
        .headers(proof_headers)
        .header(AUTHORIZATION, format!("Bearer {token}"));
    if after_seq > 0 {
        req_builder = req_builder.header("Last-Event-ID", after_seq.to_string());
    }
    let resp = match req_builder.send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            mark_link_reconnecting(db, runs, local_run_id, cloud_run_id, bot_name, &format!("Cloud SSE status {}", r.status()));
            return Ok(false);
        }
        Err(err) => {
            mark_link_reconnecting(db, runs, local_run_id, cloud_run_id, bot_name, &format!("Offline ({err})"));
            return Ok(false);
        }
    };

    let mut byte_stream = resp.bytes_stream();
    let mut line_buf = String::new();
    let mut high_seq = after_seq;
    let mut saw_terminal = false;

    loop {
        let next_chunk = match tokio::time::timeout(
            std::time::Duration::from_secs(90),
            byte_stream.next(),
        )
        .await
        {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(_) => {
                mark_link_reconnecting(
                    db,
                    runs,
                    local_run_id,
                    cloud_run_id,
                    bot_name,
                    "Cloud stream idle timeout (90s) — task continues in Cloud & auto-syncs",
                );
                return Ok(false);
            }
        };
        match next_chunk {
            Ok(bytes) => {
                line_buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(nl_pos) = line_buf.find('\n') {
                    let line = line_buf[..nl_pos].to_string();
                    line_buf = line_buf[nl_pos + 1..].to_string();
                    if let Some(ev) = parse_cloud_sse_data_line(&line) {
                        let seq = ev.get("seq").and_then(|v| v.as_i64()).unwrap_or(0);
                        if seq > high_seq {
                            let is_term = process_cloud_event(
                                db,
                                Some(runs),
                                local_run_id,
                                cloud_run_id,
                                conv_id,
                                bot_id,
                                bot_name,
                                &ev,
                            )?;
                            high_seq = seq;
                            if is_term {
                                saw_terminal = true;
                            }
                        }
                    }
                }
                if saw_terminal {
                    break;
                }
            }
            Err(err) => {
                mark_link_reconnecting(db, runs, local_run_id, cloud_run_id, bot_name, &format!("Stream interrupted ({err})"));
                return Ok(false);
            }
        }
    }

    if !saw_terminal {
        mark_link_reconnecting(
            db,
            runs,
            local_run_id,
            cloud_run_id,
            bot_name,
            "Cloud connection dropped. Status will sync on reconnect.",
        );
    }

    Ok(saw_terminal)
}

fn mark_link_reconnecting(
    db: &Database,
    runs: &RunManager,
    local_run_id: &str,
    cloud_run_id: &str,
    bot_name: &str,
    reason: &str,
) {
    let now = Utc::now().to_rfc3339();
    if let Ok(conn) = db.conn.lock() {
        let updated = conn.execute(
            "UPDATE cloud_run_links SET status = 'reconnecting', error_message = ?2, updated_at = ?3
             WHERE cloud_run_id = ?1 AND status NOT IN ('completed','failed','canceled')",
            params![cloud_run_id, reason, now],
        );
        if !matches!(updated, Ok(1)) {
            return;
        }
    }
    let _ = runs.emit_event(
        local_run_id,
        "cloud_reconnecting",
        Some(bot_name),
        None,
        reason,
        None,
        json!({ "cloud_run_id": cloud_run_id, "reason": reason }),
    );
}

fn parse_cloud_sse_data_line(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    let data = trimmed.strip_prefix("data:")?.trim();
    if data.is_empty() || data == "[DONE]" {
        return None;
    }
    serde_json::from_str::<Value>(data).ok()
}

fn upsert_coalesced_patch(patches: &mut Vec<CloudPendingPatch>, incoming: CloudPendingPatch) {
    if let Some(pos) = patches.iter().position(|p| p.id == incoming.id) {
        patches[pos] = incoming;
        return;
    }
    if let Some(pos) = patches
        .iter()
        .position(|p| p.path == incoming.path && p.status == "pending")
    {
        patches[pos] = incoming;
        return;
    }
    patches.push(incoming);
}

fn compute_line_delta_counts(before_opt: Option<&str>, after: &str) -> (i64, i64) {
    let before_lines: Vec<&str> = before_opt.map(|s| s.lines().collect()).unwrap_or_default();
    let after_lines: Vec<&str> = after.lines().collect();
    let mut prefix = 0usize;
    while prefix < before_lines.len()
        && prefix < after_lines.len()
        && before_lines[prefix] == after_lines[prefix]
    {
        prefix += 1;
    }
    let mut b_suf = before_lines.len();
    let mut a_suf = after_lines.len();
    while b_suf > prefix && a_suf > prefix && before_lines[b_suf - 1] == after_lines[a_suf - 1] {
        b_suf -= 1;
        a_suf -= 1;
    }
    ((a_suf - prefix) as i64, (b_suf - prefix) as i64)
}

fn try_auto_apply_cloud_patch(
    db: &Database,
    runs_opt: Option<&RunManager>,
    local_run_id: &str,
    cloud_run_id: &str,
    bot_name: &str,
    patch: &mut CloudPendingPatch,
) -> Option<String> {
    if patch.status != "pending" {
        return None;
    }
    let link_meta: Option<(Option<String>, String)> = {
        let Ok(conn) = db.conn.lock() else {
            return None;
        };
        conn.query_row(
            "SELECT workspace_root, permission_profile FROM cloud_run_links WHERE cloud_run_id = ?1 LIMIT 1",
            params![cloud_run_id],
            |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_else(default_ask_before_write))),
        )
        .ok()
    };
    let Some((Some(ws_root_str), perm_profile)) = link_meta else {
        return None;
    };
    if !matches!(perm_profile.as_str(), "full_access" | "auto_approve") {
        return None;
    }
    let ws_root = Path::new(ws_root_str.trim());
    if ws_root_str.trim().is_empty() || !ws_root.is_dir() {
        return None;
    }
    let Ok(dest) = sanitize_workspace_rel_path(ws_root, &patch.path) else {
        return None;
    };

    let before_disk = std::fs::read_to_string(&dest).ok();
    let before_payload = patch.before_content.clone().or_else(|| before_disk.clone());

    if patch.action == "delete" {
        if dest.exists() {
            if std::fs::remove_file(&dest).is_err() {
                return None;
            }
        }
        if let Some(runs) = runs_opt {
            let _ = runs.emit_event(
                local_run_id,
                "file_deleted",
                Some(bot_name),
                None,
                &format!("Auto-applied Cloud delete: {}", patch.path),
                None,
                json!({
                    "path": patch.path,
                    "before_content": before_payload,
                    "cloud_patch_id": patch.id,
                    "auto_applied": true,
                }),
            );
        }
    } else {
        if let Some(parent) = dest.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                return None;
            }
        }
        let next_content = patch.content.as_deref().unwrap_or("");
        if std::fs::write(&dest, next_content).is_err() {
            return None;
        }
        let (calc_added, calc_removed) =
            compute_line_delta_counts(before_payload.as_deref(), next_content);
        let added = patch.added_lines.unwrap_or(calc_added);
        let removed = patch.removed_lines.unwrap_or(calc_removed);
        if let Some(runs) = runs_opt {
            let _ = runs.emit_event(
                local_run_id,
                "file_changed",
                Some(bot_name),
                None,
                &format!("Auto-applied Cloud edit: {}", patch.path),
                None,
                json!({
                    "path": patch.path,
                    "unified_diff": patch.unified_diff,
                    "content": next_content,
                    "before_content": before_payload,
                    "added_lines": added,
                    "removed_lines": removed,
                    "cloud_patch_id": patch.id,
                    "auto_applied": true,
                }),
            );
        }
    }

    patch.status = "applied".to_string();
    Some(patch.id.clone())
}

fn spawn_ack_cloud_patch_best_effort(
    db: &Database,
    cloud_run_id: &str,
    patch_id: &str,
    status: &str,
) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let db_clone = Database {
        path: db.path.clone(),
        conn: db.conn.clone(),
        degraded_readonly: db.degraded_readonly,
        backup_path: db.backup_path.clone(),
        migration_error: db.migration_error.clone(),
    };
    let crid = cloud_run_id.to_string();
    let pid = patch_id.to_string();
    let status_owned = status.to_string();
    handle.spawn(async move {
        let Ok(token) = ensure_cloud_access_token(&db_clone).await else {
            return;
        };
        let Ok(client) = build_cloud_http_client(8) else {
            return;
        };
        let ack_path = format!("/v1/ai/runs/{}/patches/{}/ack", crid, pid);
        let url = format!("{}{}", cloud_base_url().trim_end_matches('/'), ack_path);
        let ack_bytes =
            serde_json::to_vec(&json!({ "status": status_owned })).unwrap_or_default();
        let proof_headers = build_cloud_proof_headers(&db_clone, "POST", &ack_path, &ack_bytes);
        let _ = client
            .post(&url)
            .headers(proof_headers)
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header(CONTENT_TYPE, "application/json")
            .body(ack_bytes)
            .send()
            .await;
    });
}

pub async fn steer_cloud_run_with_base(
    db: &Database,
    runs_opt: Option<&RunManager>,
    cloud_base: &str,
    explicit_token: Option<&str>,
    local_run_id: &str,
    message: &str,
) -> Result<bool> {
    let link: Option<(String, String, String)> = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.query_row(
            "SELECT cloud_run_id, COALESCE(bot_name, 'Gemini'), status FROM cloud_run_links WHERE local_run_id = ?1 LIMIT 1",
            params![local_run_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()
    };
    let Some((cloud_run_id, bot_name, status)) = link else {
        return Ok(false);
    };
    if !matches!(status.as_str(), "running" | "reconnecting") {
        return Ok(false);
    }

    let mut active_token = match explicit_token {
        Some(t) => t.to_string(),
        None => ensure_cloud_access_token(db).await?,
    };
    let client = build_cloud_http_client(15)?;
    let steer_path = format!(
        "/v1/ai/runs/{}/steer",
        url::form_urlencoded::byte_serialize(cloud_run_id.as_bytes()).collect::<String>()
    );
    let url = format!("{}{}", cloud_base.trim_end_matches('/'), steer_path);
    let body_bytes = serde_json::to_vec(&json!({ "message": message })).unwrap_or_default();

    let mut resp_opt = None;
    for attempt in 0..3 {
        let proof_headers = build_cloud_proof_headers(db, "POST", &steer_path, &body_bytes);
        let res = client
            .post(&url)
            .headers(proof_headers)
            .header(AUTHORIZATION, format!("Bearer {active_token}"))
            .header(CONTENT_TYPE, "application/json")
            .body(body_bytes.clone())
            .send()
            .await?;
        if matches!(res.status().as_u16(), 401 | 403)
            && attempt == 0
            && explicit_token.is_none()
        {
            if let Ok(refreshed) = force_refresh_cloud_access_token(db).await {
                active_token = refreshed;
                continue;
            }
        }
        if res.status().as_u16() == 429 && attempt < 2 {
            tokio::time::sleep(std::time::Duration::from_millis(800 * (attempt as u64 + 1))).await;
            continue;
        }
        resp_opt = Some(res);
        break;
    }

    let resp = resp_opt.ok_or_else(|| anyhow!("Cloud steer failed"))?;
    if !resp.status().is_success() {
        let st = resp.status();
        let err_txt = resp.text().await.unwrap_or_default();
        let clean_err = crate::providers::summarize_html_or_http_error(Some(st.as_u16()), &err_txt);
        return Err(anyhow!("HTTP {st}: {clean_err}"));
    }

    if let Some(runs) = runs_opt {
        let _ = runs.emit_event(
            local_run_id,
            "run_steered",
            Some(&bot_name),
            None,
            &format!("Cloud steering queued: {}", message.trim()),
            None,
            json!({ "message": message.trim(), "cloud_run": true, "cloud_run_id": cloud_run_id }),
        );
    }
    Ok(true)
}

pub async fn steer_cloud_run(
    db: &Database,
    runs_opt: Option<&RunManager>,
    local_run_id: &str,
    message: &str,
) -> Result<bool> {
    let base = cloud_base_url();
    steer_cloud_run_with_base(db, runs_opt, &base, None, local_run_id, message).await
}

fn normalize_cloud_event_kind(raw: &str) -> &str {
    match raw {
        "tool_call_started" => "tool_started",
        "tool_call_completed" => "tool_completed",
        "tool_call_failed" => "tool_failed",
        other => other,
    }
}

pub fn process_cloud_event(
    db: &Database,
    runs_opt: Option<&RunManager>,
    local_run_id: &str,
    cloud_run_id: &str,
    conv_id: &str,
    bot_id: Option<&str>,
    bot_name: &str,
    ev: &Value,
) -> Result<bool> {
    let seq = ev.get("seq").and_then(|v| v.as_i64()).unwrap_or(0);
    let raw_kind = ev.get("kind").and_then(|v| v.as_str()).unwrap_or("info");
    let kind = normalize_cloud_event_kind(raw_kind);
    let summary = ev.get("summary").and_then(|v| v.as_str()).unwrap_or("");
    let payload_raw = ev
        .get("payload")
        .or_else(|| ev.get("payload_json"))
        .cloned()
        .unwrap_or_else(|| json!({}));

    let app_data_dir = db
        .path
        .parent()
        .unwrap_or_else(|| Path::new("."));

    let mut payload = payload_raw.clone();
    let tool_call_id_opt = payload
        .get("tool_call_id")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let mut is_terminal = false;
    let now = Utc::now().to_rfc3339();

    // Polling and SSE can overlap during reconnect. A late frame must never
    // re-open a finished run, reapply its patches or duplicate a completed turn.
    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let link = conn.query_row(
            "SELECT status, last_synced_seq FROM cloud_run_links WHERE local_run_id = ?1 AND cloud_run_id = ?2",
            params![local_run_id, cloud_run_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        ).optional()?;
        if let Some((status, cursor)) = link {
            if matches!(status.as_str(), "completed" | "failed" | "canceled") {
                return Ok(true);
            }
            if seq > 0 && seq <= cursor {
                return Ok(false);
            }
        }
    }
    if !matches!(kind, "run_completed" | "run_failed" | "run_canceled") {
        if let Ok(conn) = db.conn.lock() {
            let _ = conn.execute(
                "UPDATE runs SET status = 'running', ended_at = NULL, error_message = NULL WHERE id = ?1 AND status = 'interrupted'",
                params![local_run_id],
            );
            let _ = conn.execute(
                "UPDATE cloud_run_links SET status = 'running', error_message = NULL, updated_at = ?2 WHERE cloud_run_id = ?1 AND status = 'reconnecting'",
                params![cloud_run_id, now],
            );
        }
    }

    match kind {
        "image_generation_completed" => {
            if let Some(arr) = payload.get("images").and_then(|v| v.as_array()) {
                let materialized = materialize_cloud_images(app_data_dir, arr);
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("images".to_string(), Value::Array(materialized));
                }
            }
        }
        "file_patch" => {
            if let Some(patch_val) = payload.get("patch").cloned() {
                if let Ok(mut patch) = serde_json::from_value::<CloudPendingPatch>(patch_val) {
                    let ack_pid = try_auto_apply_cloud_patch(
                        db,
                        runs_opt,
                        local_run_id,
                        cloud_run_id,
                        bot_name,
                        &mut patch,
                    );
                    {
                        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                        let cur_json: String = conn
                            .query_row(
                                "SELECT pending_patches_json FROM cloud_run_links WHERE cloud_run_id = ?1",
                                params![cloud_run_id],
                                |r| r.get(0),
                            )
                            .unwrap_or_else(|_| "[]".to_string());
                        let mut patches: Vec<CloudPendingPatch> =
                            serde_json::from_str(&cur_json).unwrap_or_default();
                        upsert_coalesced_patch(&mut patches, patch.clone());
                        let _ = conn.execute(
                            "UPDATE cloud_run_links SET pending_patches_json = ?2, updated_at = ?3 WHERE cloud_run_id = ?1",
                            params![cloud_run_id, serde_json::to_string(&patches)?, now],
                        );
                    }
                    if let Some(pid) = ack_pid {
                        spawn_ack_cloud_patch_best_effort(db, cloud_run_id, &pid, "applied");
                    }
                }
            }
        }
        "token_delta" => {
            if let Some(delta) = payload.get("delta").and_then(|v| v.as_str()) {
                if !delta.is_empty() {
                    if let Ok(conn) = db.conn.lock() {
                        let _ = conn.execute(
                            "UPDATE runs SET partial_response = partial_response || ?2 WHERE id = ?1",
                            params![local_run_id, delta],
                        );
                    }
                }
            }
        }
        "run_completed" => {
            is_terminal = true;
            if let Some(arr) = payload.get("generated_images").and_then(|v| v.as_array()) {
                let materialized = materialize_cloud_images(app_data_dir, arr);
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("generated_images".to_string(), Value::Array(materialized));
                }
            }
            let raw_content = payload
                .get("content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let reason = payload
                .get("reasoning_summary")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let citations_json = payload
                .get("citations")
                .and_then(|v| serde_json::to_string(v).ok());
            let images_json = payload
                .get("generated_images")
                .and_then(|v| serde_json::to_string(v).ok());
            let usage_json = payload
                .get("usage")
                .and_then(|v| serde_json::to_string(v).ok());

            let msg_id = format!("cloud_msg_{}", cloud_run_id);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("message_id".to_string(), json!(msg_id));
            }

            let mut ack_pids: Vec<String> = Vec::new();
            let merged_patches: Option<Vec<CloudPendingPatch>> = {
                let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                let content = if !raw_content.trim().is_empty() {
                    raw_content
                } else {
                    conn.query_row(
                        "SELECT partial_response FROM runs WHERE id = ?1 LIMIT 1",
                        params![local_run_id],
                        |r| r.get::<_, String>(0),
                    )
                    .unwrap_or_default()
                };
                if let Some(obj) = payload.as_object_mut() {
                    if obj.get("content").and_then(|v| v.as_str()).unwrap_or("").trim().is_empty() && !content.trim().is_empty() {
                        obj.insert("content".to_string(), json!(content));
                    }
                }
                conn.execute(
                    "UPDATE runs SET status = 'completed', partial_response = ?2, error_message = NULL, ended_at = ?3 WHERE id = ?1",
                    params![local_run_id, content, now],
                )?;
                conn.execute(
                    "INSERT INTO messages(
                        id, conversation_id, role, content, reasoning_summary, usage_json,
                        bot_id, bot_name, citations_json, generated_images_json, created_at
                     ) VALUES (?1,?2,'assistant',?3,?4,?5,?6,?7,?8,?9,?10)
                     ON CONFLICT(id) DO UPDATE SET
                        content = CASE WHEN LENGTH(TRIM(excluded.content)) > 0 THEN excluded.content ELSE messages.content END,
                        reasoning_summary = COALESCE(excluded.reasoning_summary, messages.reasoning_summary),
                        citations_json = COALESCE(excluded.citations_json, messages.citations_json),
                        generated_images_json = COALESCE(excluded.generated_images_json, messages.generated_images_json)",
                    params![
                        msg_id,
                        conv_id,
                        content,
                        reason,
                        usage_json,
                        bot_id,
                        bot_name,
                        citations_json,
                        images_json,
                        now
                    ],
                )?;
                let cur_raw: String = conn
                    .query_row(
                        "SELECT pending_patches_json FROM cloud_run_links WHERE cloud_run_id = ?1",
                        params![cloud_run_id],
                        |r| r.get(0),
                    )
                    .unwrap_or_else(|_| "[]".to_string());
                let mut existing: Vec<CloudPendingPatch> =
                    serde_json::from_str(&cur_raw).unwrap_or_default();
                if let Some(patches_arr) = payload.get("pending_patches") {
                    if let Ok(patches) = serde_json::from_value::<Vec<CloudPendingPatch>>(patches_arr.clone()) {
                        for p in patches {
                            upsert_coalesced_patch(&mut existing, p);
                        }
                    }
                }
                Some(existing)
            };

            if let Some(mut patches) = merged_patches {
                for p in &mut patches {
                    if let Some(pid) = try_auto_apply_cloud_patch(
                        db,
                        runs_opt,
                        local_run_id,
                        cloud_run_id,
                        bot_name,
                        p,
                    ) {
                        ack_pids.push(pid);
                    }
                }
                let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
                let _ = conn.execute(
                    "UPDATE cloud_run_links SET status = 'completed', pending_patches_json = ?2, updated_at = ?3 WHERE cloud_run_id = ?1",
                    params![cloud_run_id, serde_json::to_string(&patches)?, now],
                );
                let _ = conn.execute(
                    "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
                    params![conv_id, now],
                );
            }
            for pid in ack_pids {
                spawn_ack_cloud_patch_best_effort(db, cloud_run_id, &pid, "applied");
            }
        }
        "run_failed" | "run_canceled" => {
            is_terminal = true;
            let status_str = if kind == "run_canceled" { "canceled" } else { "failed" };
            let raw_err = payload
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or(summary);
            let err_str = crate::providers::summarize_html_or_http_error(None, raw_err);
            if let Some(obj) = payload.as_object_mut() {
                obj.insert("error".into(), json!(err_str));
            }
            let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            conn.execute(
                "UPDATE runs SET status = ?2, error_message = ?3, ended_at = ?4 WHERE id = ?1",
                params![local_run_id, status_str, err_str, now],
            )?;
            conn.execute(
                "UPDATE cloud_run_links SET status = ?2, error_message = ?3, updated_at = ?4 WHERE cloud_run_id = ?1",
                params![cloud_run_id, status_str, err_str, now],
            )?;
        }
        _ => {}
    }

    if seq > 0 {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "UPDATE cloud_run_links SET last_synced_seq = MAX(last_synced_seq, ?2), updated_at = ?3 WHERE cloud_run_id = ?1",
            params![cloud_run_id, seq, now],
        )?;
    }

    if let Some(runs) = runs_opt {
        let _ = runs.emit_event(
            local_run_id,
            kind,
            Some(bot_name),
            tool_call_id_opt.as_deref(),
            summary,
            None,
            payload,
        );
    } else {
        let _ = emit_cloud_event_direct_db(db, local_run_id, kind, bot_name, tool_call_id_opt.as_deref(), summary, payload);
    }

    Ok(is_terminal)
}

fn emit_cloud_event_direct_db(
    db: &Database,
    local_run_id: &str,
    kind: &str,
    bot_name: &str,
    tool_call_id: Option<&str>,
    summary: &str,
    payload: Value,
) -> Result<()> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let next_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM run_events WHERE run_id = ?1",
            params![local_run_id],
            |r| r.get(0),
        )
        .unwrap_or(1);
    let now = Utc::now().to_rfc3339();
    conn.execute(
        "INSERT OR IGNORE INTO run_events(run_id, seq, timestamp, kind, agent_id, tool_call_id, summary, artifact_id, payload_json)
         VALUES (?1,?2,?3,?4,?5,?6,?7,NULL,?8)",
        params![
            local_run_id,
            next_seq,
            now,
            kind,
            bot_name,
            tool_call_id,
            summary,
            serde_json::to_string(&payload)?
        ],
    )?;
    conn.execute(
        "UPDATE runs SET last_seq = MAX(last_seq, ?2) WHERE id = ?1",
        params![local_run_id, next_seq],
    )?;
    Ok(())
}

pub async fn sync_pending_cloud_runs_with_base(
    db: &Arc<Database>,
    runs_opt: Option<&Arc<RunManager>>,
    cloud_base: &str,
    explicit_token: Option<&str>,
) -> Result<CloudSyncReport> {
    let pending = load_pending_sync_links(db)?;
    if pending.is_empty() {
        return Ok(CloudSyncReport {
            synced_runs: 0,
            synced_events: 0,
            completed_runs: Vec::new(),
            offline_errors: Vec::new(),
        });
    }

    let token = match explicit_token {
        Some(t) => t.to_string(),
        None => match ensure_cloud_access_token(db).await {
            Ok(t) => t,
            Err(e) => {
                return Ok(CloudSyncReport {
                    synced_runs: 0,
                    synced_events: 0,
                    completed_runs: Vec::new(),
                    offline_errors: vec![format!("Not signed in for Cloud sync: {e}")],
                });
            }
        },
    };

    let client = build_cloud_http_client(20)?;
    let mut report = CloudSyncReport {
        synced_runs: 0,
        synced_events: 0,
        completed_runs: Vec::new(),
        offline_errors: Vec::new(),
    };

    for link in pending {
        {
            let active = ACTIVE_SSE_BRIDGES.lock().unwrap();
            if active.contains(&link.cloud_run_id) {
                continue;
            }
        }

        let sync_path = format!(
            "/v1/ai/runs/sync?run_id={}&after_seq={}",
            url::form_urlencoded::byte_serialize(link.cloud_run_id.as_bytes()).collect::<String>(),
            link.last_synced_seq
        );
        let sync_url = format!("{}{}", cloud_base.trim_end_matches('/'), sync_path);

        let mut active_token = token.clone();
        let mut resp_res = Err(anyhow!("Cloud sync skipped"));
        for attempt in 0..3 {
            let proof_headers = build_cloud_proof_headers(db, "GET", &sync_path, b"");
            let attempt_res = client
                .get(&sync_url)
                .headers(proof_headers)
                .header(AUTHORIZATION, format!("Bearer {active_token}"))
                .send()
                .await;
            match attempt_res {
                Ok(r) if matches!(r.status().as_u16(), 401 | 403) && attempt == 0 && explicit_token.is_none() => {
                    if let Ok(refreshed) = force_refresh_cloud_access_token(db).await {
                        active_token = refreshed;
                        continue;
                    }
                    resp_res = Ok(r);
                    break;
                }
                Ok(r) if r.status().as_u16() == 429 && attempt < 2 => {
                    tokio::time::sleep(std::time::Duration::from_millis(800 * (attempt as u64 + 1))).await;
                    continue;
                }
                other => {
                    resp_res = other.map_err(Into::into);
                    break;
                }
            }
        }

        let resp = match resp_res {
            Ok(r) => r,
            Err(err) => {
                report.offline_errors.push(format!("{}: {err}", link.cloud_run_id));
                continue;
            }
        };

        if !resp.status().is_success() {
            report
                .offline_errors
                .push(format!("{}: HTTP {}", link.cloud_run_id, resp.status()));
            continue;
        }

        let body: Value = match resp.json().await {
            Ok(v) => v,
            Err(err) => {
                report.offline_errors.push(format!("{}: {err}", link.cloud_run_id));
                continue;
            }
        };

        if body.get("found").and_then(|v| v.as_bool()) == Some(false) {
            process_cloud_event(
                db, runs_opt.map(|r| r.as_ref()), &link.local_run_id, &link.cloud_run_id,
                &link.conversation_id, link.bot_id.as_deref(), link.bot_name.as_deref().unwrap_or("Gemini"),
                &json!({"kind": "run_failed", "seq": link.last_synced_seq + 1,
                    "summary": "Cloud run not found on server", "payload": {"cloud_run": true}}),
            )?;
            report.completed_runs.push(link.local_run_id.clone());
            continue;
        }

        let bot_name = link.bot_name.as_deref().unwrap_or("Gemini");
        let events = body
            .get("events")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        report.synced_runs += 1;
        let mut saw_term = false;
        let mut high_seq = link.last_synced_seq;

        for ev in &events {
            let seq = ev.get("seq").and_then(|v| v.as_i64()).unwrap_or(0);
            if seq <= high_seq {
                continue;
            }
            let is_term = process_cloud_event(
                db,
                runs_opt.map(|r| r.as_ref()),
                &link.local_run_id,
                &link.cloud_run_id,
                &link.conversation_id,
                link.bot_id.as_deref(),
                bot_name,
                ev,
            )?;
            report.synced_events += 1;
            high_seq = seq;
            if is_term {
                saw_term = true;
                report.completed_runs.push(link.local_run_id.clone());
            }
        }

        if let Some(run_obj) = body.get("run") {
            let remote_status = run_obj
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if !saw_term && remote_status == "completed" {
                let synth = json!({
                    "seq": high_seq + 1,
                    "kind": "run_completed",
                    "summary": "Synced completed Cloud run",
                    "payload": {
                        "content": run_obj.get("final_text").and_then(|v| v.as_str()).unwrap_or(""),
                        "reasoning_summary": run_obj.get("reasoning_summary"),
                        "citations": run_obj.get("citations").cloned().unwrap_or_else(|| json!([])),
                        "generated_images": run_obj.get("generated_images").cloned().unwrap_or_else(|| json!([])),
                        "pending_patches": run_obj.get("pending_patches").cloned().unwrap_or_else(|| json!([])),
                        "cloud_run": true,
                    }
                });
                process_cloud_event(
                    db,
                    runs_opt.map(|r| r.as_ref()),
                    &link.local_run_id,
                    &link.cloud_run_id,
                    &link.conversation_id,
                    link.bot_id.as_deref(),
                    bot_name,
                    &synth,
                )?;
                report.completed_runs.push(link.local_run_id.clone());
            } else if !saw_term && (remote_status == "failed" || remote_status == "canceled") {
                let kind = if remote_status == "canceled" { "run_canceled" } else { "run_failed" };
                let err_msg = run_obj
                    .get("error_message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Cloud run ended");
                let synth = json!({
                    "seq": high_seq + 1,
                    "kind": kind,
                    "summary": err_msg,
                    "payload": { "error": err_msg, "cloud_run": true }
                });
                process_cloud_event(
                    db,
                    runs_opt.map(|r| r.as_ref()),
                    &link.local_run_id,
                    &link.cloud_run_id,
                    &link.conversation_id,
                    link.bot_id.as_deref(),
                    bot_name,
                    &synth,
                )?;
                report.completed_runs.push(link.local_run_id.clone());
            } else if !saw_term && remote_status == "running" {
                if let Ok(conn) = db.conn.lock() {
                    let now_ok = Utc::now().to_rfc3339();
                    let _ = conn.execute(
                        "UPDATE cloud_run_links SET status = 'running', error_message = NULL, updated_at = ?2 WHERE cloud_run_id = ?1 AND status = 'reconnecting'",
                        params![link.cloud_run_id, now_ok],
                    );
                    let _ = conn.execute(
                        "UPDATE runs SET status = 'running', ended_at = NULL, error_message = NULL WHERE id = ?1 AND status = 'interrupted'",
                        params![link.local_run_id],
                    );
                }
                if let Some(runs_arc) = runs_opt {
                    let db_bg = db.clone();
                    let runs_bg = runs_arc.clone();
                    let base_bg = cloud_base.to_string();
                    let tok_bg = active_token.clone();
                    let l_id = link.local_run_id.clone();
                    let c_id = link.cloud_run_id.clone();
                    let conv_bg = link.conversation_id.clone();
                    let bid_bg = link.bot_id.clone();
                    let bname_bg = bot_name.to_string();
                    tokio::spawn(async move {
                        let _ = bridge_cloud_sse_until_disconnect(
                            &db_bg,
                            &runs_bg,
                            &base_bg,
                            &tok_bg,
                            &l_id,
                            &c_id,
                            &conv_bg,
                            bid_bg.as_deref(),
                            &bname_bg,
                            high_seq,
                        )
                        .await;
                    });
                }
            }
        }
    }

    Ok(report)
}

/// Automatically hands off any still-running local runs (that do not already have a Cloud link)
/// to durable Cloud execution when the desktop app is closed or backgrounded.
pub async fn handoff_active_local_runs_to_cloud(db: &Arc<Database>, runs: &Arc<RunManager>) -> Result<Value> {
    let candidates: Vec<(
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        String,
        String,
        String,
    )> = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let mut stmt = conn.prepare(
            "SELECT r.id, r.conversation_id, r.workspace_root, r.bot_id, r.execution_mode, r.permission_profile, r.model_id, r.goal
             FROM runs r
             WHERE r.status IN ('running', 'waiting_approval')
               AND NOT EXISTS (SELECT 1 FROM cloud_run_links c WHERE c.local_run_id = r.id)
             ORDER BY r.started_at DESC
             LIMIT 6",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
            ))
        })?;
        rows.filter_map(|x| x.ok()).collect()
    };

    if candidates.is_empty() {
        return Ok(json!({ "ok": true, "handed_off": 0, "runs": [] }));
    }

    let token = match ensure_cloud_access_token(db).await {
        Ok(t) => t,
        Err(err) => {
            return Ok(json!({
                "ok": false,
                "handed_off": 0,
                "reason": format!("Cloud sign-in unavailable for automatic handoff: {err}")
            }));
        }
    };

    let cloud_base = cloud_base_url();
    let client = build_cloud_http_client(12)?;
    let start_url = format!("{}/v1/ai/runs", cloud_base.trim_end_matches('/'));
    let mut handed_off: Vec<Value> = Vec::new();

    for (local_run_id, conv_id, ws_root, bot_id, exec_mode, perm_profile, model_id, user_prompt) in candidates {
        let (bot_name, history, partial_text) = {
            let Ok(conn) = db.conn.lock() else {
                continue;
            };
            let bname = bot_id
                .as_deref()
                .and_then(|bid| {
                    conn.query_row("SELECT name FROM bots WHERE id = ?1 LIMIT 1", params![bid], |r| r.get::<_, String>(0))
                        .ok()
                })
                .unwrap_or_else(|| "Gemini".to_string());
            let mut hist = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT role, content FROM messages WHERE conversation_id = ?1 ORDER BY created_at DESC LIMIT 12",
            ) {
                if let Ok(rows) = stmt.query_map(params![conv_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    let mut collected: Vec<(String, String)> = rows.filter_map(|x| x.ok()).collect();
                    collected.reverse();
                    for (role, content) in collected {
                        if matches!(role.as_str(), "user" | "assistant") {
                            hist.push(json!({ "role": role, "content": content }));
                        }
                    }
                }
            }
            let mut partial = runs.get_live_partial_text(&local_run_id).unwrap_or_default();
            if partial.is_empty() {
                if let Ok(mut estmt) = conn.prepare(
                    "SELECT payload_json FROM run_events WHERE run_id = ?1 AND kind = 'token_delta' ORDER BY seq ASC",
                ) {
                    if let Ok(erows) = estmt.query_map(params![local_run_id], |r| r.get::<_, String>(0)) {
                        for pstr in erows.flatten() {
                            if let Ok(v) = serde_json::from_str::<Value>(&pstr) {
                                if let Some(d) = v.get("delta").and_then(|x| x.as_str()) {
                                    partial.push_str(d);
                                }
                            }
                        }
                    }
                }
            }
            (bname, hist, partial)
        };

        let lower_p = user_prompt.to_ascii_lowercase();
        let workspace_context = collect_workspace_context(ws_root.as_deref(), &user_prompt);
        let args = StartCloudRunArgs {
            local_run_id: local_run_id.clone(),
            conversation_id: conv_id.clone(),
            workspace_root: ws_root.clone(),
            bot_id: bot_id.clone(),
            bot_name: bot_name.clone(),
            execution_mode: exec_mode.clone(),
            permission_profile: perm_profile.clone(),
            model_id: if model_id.trim().is_empty() { "gemini-4-neon".to_string() } else { model_id.clone() },
            reasoning_effort: None,
            temperature: Some(0.92),
            user_prompt,
            image_mode: false,
            goal_mode: lower_p.contains("/goal"),
            boost_mode: lower_p.contains("/boost"),
            teamwork_mode: lower_p.contains("/teamwork"),
            swarm_mode: lower_p.contains("/swarm"),
            council_mode: lower_p.contains("/council"),
            handoff_from_local: true,
            partial_assistant_text: if partial_text.trim().is_empty() { None } else { Some(partial_text) },
            attached_images: Vec::new(),
        };
        let payload = build_cloud_run_start_payload(&args, &history, workspace_context.as_ref());
        let payload_bytes = serde_json::to_vec(&payload).unwrap_or_default();
        let proof_headers = build_cloud_proof_headers(db, "POST", "/v1/ai/runs", &payload_bytes);
        if let Ok(resp) = client
            .post(&start_url)
            .headers(proof_headers)
            .header(AUTHORIZATION, format!("Bearer {token}"))
            .header(CONTENT_TYPE, "application/json")
            .body(payload_bytes)
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<Value>().await {
                    if let Some(cloud_run_id) = v.get("run_id").and_then(|x| x.as_str()).filter(|s| !s.is_empty()) {
                        let cloud_conv_id = v.get("conversation_id").and_then(|x| x.as_str()).map(|s| s.to_string());
                        let now = Utc::now().to_rfc3339();
                        if let Ok(conn) = db.conn.lock() {
                            let _ = conn.execute(
                                "INSERT OR REPLACE INTO cloud_run_links(
                                    local_run_id, cloud_run_id, conversation_id, cloud_conversation_id,
                                    workspace_root, bot_id, bot_name, last_synced_seq, status,
                                    permission_profile, pending_patches_json, created_at, updated_at
                                 ) VALUES (?1,?2,?3,?4,?5,?6,?7,0,'running',?8,'[]',?9,?9)",
                                params![
                                    local_run_id,
                                    cloud_run_id,
                                    conv_id,
                                    cloud_conv_id,
                                    ws_root,
                                    bot_id,
                                    bot_name,
                                    perm_profile,
                                    now
                                ],
                            );
                            let _ = conn.execute(
                                "UPDATE runs SET status = 'running', ended_at = NULL, error_message = NULL WHERE id = ?1",
                                params![local_run_id],
                            );
                        }
                        let _ = runs.stop_local_loop_for_cloud_handoff(&local_run_id);
                        let _ = runs.emit_event(
                            &local_run_id,
                            "cloud_run_linked",
                            Some(&bot_name),
                            None,
                            &format!("Automatically handed off to Cloud ({cloud_run_id})"),
                            None,
                            json!({ "cloud_run_id": cloud_run_id, "handoff": true, "cloud_mode": true }),
                        );
                        handed_off.push(json!({ "local_run_id": local_run_id, "cloud_run_id": cloud_run_id }));
                    }
                }
            }
        }
    }

    Ok(json!({
        "ok": true,
        "handed_off": handed_off.len(),
        "runs": handed_off,
    }))
}

pub fn spawn_cloud_sync_loop(db: Arc<Database>, runs: Arc<RunManager>) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            let shutdown = runs.shutdown_notify.clone();
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(8));
            loop {
                tokio::select! {
                    _ = shutdown.notified() => break,
                    _ = interval.tick() => {
                        let base = cloud_base_url();
                        let _ = sync_pending_cloud_runs_with_base(&db, Some(&runs), &base, None).await;
                    }
                }
            }
        });
    }
}

fn check_cloud_cancel_response(body: &Value) -> Result<()> {
    if body["ok"] != true || body["status"] != "canceled" {
        return Err(anyhow!("Cloud did not confirm cancellation. Sync to check the final status."));
    }
    Ok(())
}

/// Cancel on the owning server first. A failed HTTP request must leave the link
/// eligible for reconciliation rather than falsely claiming the remote job stopped.
pub async fn cancel_linked_cloud_run(db: &Database, local_run_id: &str) -> Result<()> {
    let cloud_run_id: Option<String> = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.query_row(
            "SELECT cloud_run_id FROM cloud_run_links WHERE local_run_id = ?1 AND status IN ('running','reconnecting')",
            params![local_run_id], |r| r.get(0),
        ).optional()?
    };
    let Some(cloud_run_id) = cloud_run_id else {
        return Ok(());
    };
    let token = ensure_cloud_access_token(db).await?;
    let client = build_cloud_http_client(10)?;
    let cancel_path = format!("/v1/ai/runs/{}/cancel", cloud_run_id);
    let url = format!("{}{}", cloud_base_url().trim_end_matches('/'), cancel_path);
    let proof_headers = build_cloud_proof_headers(db, "POST", &cancel_path, b"");
    let resp = client.post(&url)
        .headers(proof_headers)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send().await.map_err(|_| anyhow!("Cloud stop request could not be delivered"))?;
    if !resp.status().is_success() {
        return Err(anyhow!("Cloud stop not confirmed (HTTP {})", resp.status().as_u16()));
    }
    check_cloud_cancel_response(&resp.json::<Value>().await?)?;
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "UPDATE cloud_run_links SET status = 'canceled', updated_at = ?2
         WHERE cloud_run_id = ?1 AND status IN ('running','reconnecting')",
        params![cloud_run_id, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

pub async fn apply_cloud_patches(
    db: &Database,
    runs_opt: Option<&RunManager>,
    cloud_run_id_or_local: &str,
    patch_ids: Option<Vec<String>>,
    reject: bool,
) -> Result<Value> {
    let link = load_cloud_run_links(db, None)?
        .into_iter()
        .find(|l| l.cloud_run_id == cloud_run_id_or_local || l.local_run_id == cloud_run_id_or_local)
        .ok_or_else(|| anyhow!("Cloud run link not found"))?;

    let ws_root_str = link
        .workspace_root
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("No workspace_root associated with this cloud run"))?;
    let ws_root = Path::new(ws_root_str);
    if !reject && !ws_root.is_dir() {
        return Err(anyhow!("Workspace directory does not exist: {ws_root_str}"));
    }

    let mut applied_paths = Vec::new();
    let mut acked_ids = Vec::new();
    let next_status = if reject { "rejected" } else { "applied" };

    let mut updated_patches = link.pending_patches.clone();
    for patch in &mut updated_patches {
        if patch.status != "pending" {
            continue;
        }
        if let Some(ref filter) = patch_ids {
            if !filter.is_empty() && !filter.contains(&patch.id) {
                continue;
            }
        }
        if !reject {
            let dest = sanitize_workspace_rel_path(ws_root, &patch.path)?;
            if patch.action == "delete" {
                if dest.exists() {
                    std::fs::remove_file(&dest)?;
                }
            } else {
                if let Some(parent) = dest.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let content = patch.content.as_deref().unwrap_or("");
                std::fs::write(&dest, content)?;
            }
            applied_paths.push(patch.path.clone());
            if let Some(runs) = runs_opt {
                let _ = runs.emit_event(
                    &link.local_run_id,
                    "file_changed",
                    Some(link.bot_name.as_deref().unwrap_or("Gemini")),
                    None,
                    &format!("Applied Cloud patch: {}", patch.path),
                    None,
                    json!({ "path": patch.path, "cloud_patch_id": patch.id }),
                );
            }
        }
        patch.status = next_status.to_string();
        acked_ids.push(patch.id.clone());
    }

    let now = Utc::now().to_rfc3339();
    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "UPDATE cloud_run_links SET pending_patches_json = ?2, updated_at = ?3 WHERE cloud_run_id = ?1",
            params![link.cloud_run_id, serde_json::to_string(&updated_patches)?, now],
        )?;
    }

    if let Ok(token) = ensure_cloud_access_token(db).await {
        if let Ok(client) = build_cloud_http_client(8) {
            let base = cloud_base_url();
            for pid in &acked_ids {
                let ack_path = format!("/v1/ai/runs/{}/patches/{}/ack", link.cloud_run_id, pid);
                let url = format!("{}{}", base.trim_end_matches('/'), ack_path);
                let ack_bytes = serde_json::to_vec(&json!({ "status": next_status })).unwrap_or_default();
                let proof_headers =
                    build_cloud_proof_headers(db, "POST", &ack_path, &ack_bytes);
                let _ = client
                    .post(&url)
                    .headers(proof_headers)
                    .header(AUTHORIZATION, format!("Bearer {token}"))
                    .header(CONTENT_TYPE, "application/json")
                    .body(ack_bytes)
                    .send()
                    .await;
            }
        }
    }

    Ok(json!({
        "ok": true,
        "cloud_run_id": link.cloud_run_id,
        "applied_paths": applied_paths,
        "pending_patches": updated_patches,
    }))
}

pub async fn fetch_cloud_runs_health_with_base(
    db: &Database,
    cloud_base_url: &str,
) -> Result<Value> {
    let links = load_cloud_run_links(db, None).unwrap_or_default();
    let running_links = links.iter().filter(|l| l.status == "running").count();
    let completed_links = links.iter().filter(|l| l.status == "completed").count();
    let failed_links = links
        .iter()
        .filter(|l| matches!(l.status.as_str(), "failed" | "canceled"))
        .count();
    let pending_patches_total: usize = links
        .iter()
        .map(|l| {
            l.pending_patches
                .iter()
                .filter(|p| p.status == "pending")
                .count()
        })
        .sum();
    let recent_links: Vec<Value> = links
        .iter()
        .take(5)
        .map(|l| {
            json!({
                "local_run_id": l.local_run_id,
                "cloud_run_id": l.cloud_run_id,
                "conversation_id": l.conversation_id,
                "status": l.status,
                "last_synced_seq": l.last_synced_seq,
                "pending_patches": l.pending_patches.len(),
                "error_message": l.error_message,
            })
        })
        .collect();

    let base = cloud_base_url.trim().trim_end_matches('/');
    let client = build_cloud_http_client(20)?;
    let started = std::time::Instant::now();
    let mut api_reachable = false;
    let mut ready = false;
    let mut service_health: Value = Value::Null;
    let mut cloud_health: Value = Value::Null;
    let mut authenticated = false;
    let mut err_msg: Option<String> = None;

    match client.get(format!("{base}/healthz")).send().await {
        Ok(resp) => {
            api_reachable = resp.status().is_success();
            if let Ok(v) = resp.json::<Value>().await {
                service_health = v;
            }
        }
        Err(e) => {
            err_msg = Some(format!("Cloud /healthz unreachable: {e}"));
        }
    }
    let api_latency_ms = started.elapsed().as_millis() as u64;

    if api_reachable {
        if let Ok(r) = client.get(format!("{base}/readyz")).send().await {
            ready = r.status().is_success();
        }
        if let Ok(tok) = ensure_cloud_access_token(db).await {
            authenticated = true;
            let health_path = "/v1/cloud-runs/health";
            let proof = build_cloud_proof_headers(db, "GET", health_path, b"");
            if let Ok(hr) = client
                .get(format!("{base}{health_path}"))
                .headers(proof)
                .header(AUTHORIZATION, format!("Bearer {tok}"))
                .send()
                .await
            {
                if hr.status().is_success() {
                    if let Ok(v) = hr.json::<Value>().await {
                        cloud_health = v;
                    }
                } else {
                    err_msg = Some(format!("Cloud diagnostics HTTP {}", hr.status().as_u16()));
                }
            }
        }
    }

    Ok(json!({
        "ok": true,
        "cloud_base_url": base,
        "api_reachable": api_reachable,
        "api_latency_ms": api_latency_ms,
        "ready": ready,
        "authenticated": authenticated,
        "service_health": service_health,
        "cloud_health": cloud_health,
        "local_runs": {
            "total": links.len(),
            "running": running_links,
            "completed": completed_links,
            "failed": failed_links,
            "pending_patches_total": pending_patches_total,
            "recent": recent_links,
        },
        "error": err_msg,
    }))
}

pub async fn inspect_cloud_run_with_base(
    db: &Database,
    cloud_base_url: &str,
    cloud_run_id: &str,
) -> Result<Value> {
    let cid = cloud_run_id.trim();
    if cid.is_empty() {
        return Err(anyhow!("cloud_run_id is required"));
    }
    let links = load_cloud_run_links(db, None).unwrap_or_default();
    let local_link = links
        .into_iter()
        .find(|l| l.cloud_run_id == cid || l.local_run_id == cid);
    let target_cloud_id = local_link
        .as_ref()
        .map(|l| l.cloud_run_id.clone())
        .unwrap_or_else(|| cid.to_string());

    let base = cloud_base_url.trim().trim_end_matches('/');
    let mut remote_run: Value = Value::Null;
    let mut remote_events: Value = Value::Null;
    let mut err_msg: Option<String> = None;

    match ensure_cloud_access_token(db).await {
        Ok(tok) => {
            let client = build_cloud_http_client(20)?;
            let run_path = format!("/v1/ai/runs/{target_cloud_id}");
            let proof = build_cloud_proof_headers(db, "GET", &run_path, b"");
            match client
                .get(format!("{base}{run_path}"))
                .headers(proof)
                .header(AUTHORIZATION, format!("Bearer {tok}"))
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(v) = resp.json::<Value>().await {
                        remote_run = v.get("run").cloned().unwrap_or(v);
                    }
                }
                Ok(resp) => {
                    err_msg = Some(format!("Cloud inspect HTTP {}", resp.status().as_u16()));
                }
                Err(e) => {
                    err_msg = Some(format!("Cloud inspect network error: {e}"));
                }
            }

            let sync_path = format!("/v1/ai/runs/sync?run_id={target_cloud_id}&after_seq=0");
            let sync_proof = build_cloud_proof_headers(db, "GET", &sync_path, b"");
            if let Ok(sr) = client
                .get(format!("{base}{sync_path}"))
                .headers(sync_proof)
                .header(AUTHORIZATION, format!("Bearer {tok}"))
                .send()
                .await
            {
                if sr.status().is_success() {
                    if let Ok(sv) = sr.json::<Value>().await {
                        let evs = sv
                            .get("events")
                            .and_then(|e| e.as_array())
                            .map(|arr| {
                                let start = arr.len().saturating_sub(10);
                                Value::Array(arr[start..].to_vec())
                            })
                            .unwrap_or(Value::Null);
                        remote_events = evs;
                    }
                }
            }
        }
        Err(e) => {
            err_msg = Some(format!("Cloud auth unavailable: {e}"));
        }
    }

    Ok(json!({
        "ok": true,
        "cloud_run_id": target_cloud_id,
        "local_link": local_link,
        "remote_run": remote_run,
        "recent_events": remote_events,
        "error": err_msg,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        extract::Query,
        routing::{get, post},
        Json, Router,
    };
    use std::collections::HashMap;
    use tempfile::tempdir;

    #[test]
    fn cancellation_requires_server_confirmation() {
        assert!(check_cloud_cancel_response(&json!({"ok":true,"status":"canceled"})).is_ok());
        for reply in [json!({"ok":true,"status":"completed"}), json!({"ok":true}), json!({"ok":false,"status":"canceled"})] {
            assert!(check_cloud_cancel_response(&reply).is_err());
        }
    }

    #[test]
    fn sanitize_workspace_rel_path_rejects_traversal_and_absolute() {
        let dir = tempdir().unwrap();
        assert!(sanitize_workspace_rel_path(dir.path(), "../secret.txt").is_err());
        assert!(sanitize_workspace_rel_path(dir.path(), "/etc/passwd").is_err());
        let ok = sanitize_workspace_rel_path(dir.path(), "src/./app.ts").unwrap();
        assert!(ok.ends_with(Path::new("src").join("app.ts")));
    }

    #[tokio::test]
    async fn offline_reconnect_sync_backfills_missed_messages_images_and_applies_patches() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let ws_dir = dir.path().join("repo");
        std::fs::create_dir_all(&ws_dir).unwrap();

        let tiny_png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=";
        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT OR IGNORE INTO bots(id, slug, name, role, system_prompt, model_policy, preferred_model_id, created_at, updated_at) VALUES ('bot_cloud_test','cloud-test-bot','Gemini','Coder','','{}','gemini-4-neon',?1,?1)",
                params![now],
            ).unwrap();
            conn.execute(
                "INSERT INTO conversations(id, title, bot_id, workspace_root, created_at, updated_at) VALUES ('conv_1','Cloud Chat','bot_cloud_test',?2,?1,?1)",
                params![now, ws_dir.to_string_lossy().to_string()],
            ).unwrap();
            conn.execute(
                "INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_steps, status, started_at)
                 VALUES ('run_local_1','conv_1',?2,'bot_cloud_test',1,'execute','auto_approve','gemini_studio','gemini-4-neon','Build cloud test','Done',24,'running',?1)",
                params![now, ws_dir.to_string_lossy().to_string()],
            ).unwrap();
            conn.execute(
                "INSERT INTO cloud_run_links(local_run_id, cloud_run_id, conversation_id, workspace_root, bot_id, bot_name, last_synced_seq, status, created_at, updated_at)
                 VALUES ('run_local_1','crun_mock_99','conv_1',?2,'bot_cloud_test','Gemini',1,'reconnecting',?1,?1)",
                params![now, ws_dir.to_string_lossy().to_string()],
            ).unwrap();
        }

        let app = Router::new()
            .route(
                "/v1/ai/runs/sync",
                get(move |Query(q): Query<HashMap<String, String>>| async move {
                    let after_seq: i64 = q.get("after_seq").and_then(|s| s.parse().ok()).unwrap_or(0);
                    let mut events = vec![
                        json!({
                            "run_id": "crun_mock_99",
                            "seq": 2,
                            "kind": "file_patch",
                            "summary": "Proposed hello.txt",
                            "payload": {
                                "patch": {
                                    "id": "patch_1",
                                    "path": "src/hello.txt",
                                    "action": "upsert",
                                    "content": "hello cloud v1.0.7\n",
                                    "unified_diff": "+hello cloud v1.0.7",
                                    "summary": "Add hello.txt",
                                    "status": "pending",
                                    "created_at": "2026-12-04T12:00:00Z"
                                }
                            }
                        }),
                        json!({
                            "run_id": "crun_mock_99",
                            "seq": 3,
                            "kind": "image_generation_completed",
                            "summary": "Generated image",
                            "payload": {
                                "id": "img_cloud_1",
                                "prompt": "Cloud icon",
                                "model": "@cf/black-forest-labs/flux-1-schnell",
                                "images": [{
                                    "id": "img_cloud_1_1",
                                    "prompt": "Cloud icon",
                                    "model": "@cf/black-forest-labs/flux-1-schnell",
                                    "b64_json": tiny_png_b64
                                }]
                            }
                        }),
                        json!({
                            "run_id": "crun_mock_99",
                            "seq": 4,
                            "kind": "run_completed",
                            "summary": "Done offline",
                            "payload": {
                                "content": "Finished offline in Cloud Mode!",
                                "reasoning_summary": "Thought through it cleanly.",
                                "generated_images": [{
                                    "id": "img_cloud_1_1",
                                    "prompt": "Cloud icon",
                                    "model": "@cf/black-forest-labs/flux-1-schnell",
                                    "b64_json": tiny_png_b64
                                }],
                                "pending_patches": [{
                                    "id": "patch_1",
                                    "path": "src/hello.txt",
                                    "action": "upsert",
                                    "content": "hello cloud v1.0.7\n",
                                    "unified_diff": "+hello cloud v1.0.7",
                                    "summary": "Add hello.txt",
                                    "status": "pending",
                                    "created_at": "2026-12-04T12:00:00Z"
                                }]
                            }
                        }),
                    ];
                    events.retain(|e| e.get("seq").and_then(|v| v.as_i64()).unwrap_or(0) > after_seq);
                    Json(json!({
                        "ok": true,
                        "found": true,
                        "run": { "id": "crun_mock_99", "status": "completed" },
                        "events": events
                    }))
                }),
            )
            .route(
                "/v1/ai/runs/crun_mock_99/patches/patch_1/ack",
                post(|| async { Json(json!({ "ok": true })) }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://{addr}");

        let report = sync_pending_cloud_runs_with_base(&db, None, &base, Some("test-jwt"))
            .await
            .unwrap();
        assert_eq!(report.synced_runs, 1);
        assert_eq!(report.synced_events, 3);
        assert_eq!(report.completed_runs, vec!["run_local_1".to_string()]);

        let late = json!({"kind":"run_failed","seq":99,"summary":"Late duplicate"});
        assert!(process_cloud_event(&db, None, "run_local_1", "crun_mock_99", "conv_1",
            None, "Gemini", &late).unwrap());
        assert_eq!(load_cloud_run_links(&db, None).unwrap()[0].status, "completed");

        // Verify local SQLite received the assistant message + local materialized image
        let (msg_content, imgs_json): (String, String) = {
            let conn = db.conn.lock().unwrap();
            conn.query_row(
                "SELECT content, generated_images_json FROM messages WHERE id = 'cloud_msg_crun_mock_99'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(msg_content, "Finished offline in Cloud Mode!");
        assert!(imgs_json.contains("/api/images/files/"));

        // Verify local scratch PNG exists on disk
        let scratch_dir = generated_images_dir(dir.path());
        let png_count = std::fs::read_dir(&scratch_dir).unwrap().count();
        assert!(png_count >= 1);

        // Apply queued patch safely to local workspace
        let apply_res = apply_cloud_patches(&db, None, "crun_mock_99", None, false)
            .await
            .unwrap();
        assert_eq!(apply_res["applied_paths"], json!(["src/hello.txt"]));
        let written = std::fs::read_to_string(ws_dir.join("src/hello.txt")).unwrap();
        assert_eq!(written, "hello cloud v1.0.7\n");

        // A canceled job and a late SSE frame racing with a poll must stay terminal.
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("UPDATE runs SET status='canceled' WHERE id='run_local_1'", []).unwrap();
            conn.execute("UPDATE cloud_run_links SET status='canceled' WHERE local_run_id='run_local_1'", []).unwrap();
        }
        let late_progress = json!({"kind":"subagent_started","seq":101,"payload":{"status":"running"}});
        assert!(process_cloud_event(&db, None, "run_local_1", "crun_mock_99", "conv_1",
            None, "Gemini", &late_progress).unwrap());
        assert!(load_pending_sync_links(&db).unwrap().is_empty());
        let status: String = db.conn.lock().unwrap().query_row(
            "SELECT status FROM runs WHERE id='run_local_1'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(status, "canceled");
    }

    #[test]
    fn collect_workspace_context_loads_source_and_excludes_libraries_secrets() {
        let dir = tempdir().unwrap();
        let ws = dir.path();
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::create_dir_all(ws.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(ws.join("target/debug")).unwrap();
        std::fs::create_dir_all(ws.join(".git/objects")).unwrap();

        std::fs::write(ws.join("src/main.ts"), "export const ok = true;\n").unwrap();
        std::fs::write(ws.join("package.json"), "{\"name\":\"demo\"}\n").unwrap();
        std::fs::write(ws.join("package-lock.json"), "{\"lockfileVersion\":3}\n").unwrap();
        std::fs::write(ws.join(".env"), "API_KEY=secret\n").unwrap();
        std::fs::write(ws.join("node_modules/pkg/index.js"), "module.exports = 1;\n").unwrap();
        std::fs::write(ws.join("target/debug/out.rs"), "fn dead() {}\n").unwrap();
        std::fs::write(ws.join(".git/objects/blob"), "raw").unwrap();
        std::fs::write(ws.join("demo_video.mp4"), "fake-mp4-video-bytes").unwrap();
        // Tiny valid 2x2 PNG image in workspace should be compressed & included for Cloud
        let mut png_buf: Vec<u8> = Vec::new();
        {
            let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([0, 240, 255, 255]));
            img.write_to(&mut std::io::Cursor::new(&mut png_buf), image::ImageFormat::Png).unwrap();
        }
        std::fs::write(ws.join("ui_preview.png"), &png_buf).unwrap();

        let ctx = collect_workspace_context(Some(ws.to_string_lossy().as_ref()), "inspect repo and ui_preview.png").unwrap();
        let files = ctx["files"].as_array().unwrap();
        let paths: Vec<String> = files
            .iter()
            .filter_map(|f| f["path"].as_str().map(String::from))
            .collect();
        let images = ctx["images"].as_array().unwrap();
        let image_paths: Vec<String> = images
            .iter()
            .filter_map(|i| i["path"].as_str().map(String::from))
            .collect();

        assert!(paths.contains(&"src/main.ts".to_string()));
        assert!(paths.contains(&"package.json".to_string()));
        assert!(image_paths.contains(&"ui_preview.png".to_string()));
        assert!(images[0]["data_url"].as_str().unwrap_or("").starts_with("data:image/jpeg;base64,"));
        assert!(!paths.iter().any(|p| p.contains("node_modules")));
        assert!(!paths.iter().any(|p| p.contains("target/")));
        assert!(!paths.iter().any(|p| p.contains(".git")));
        assert!(!paths.contains(&"demo_video.mp4".to_string()));
        assert!(!image_paths.contains(&"demo_video.mp4".to_string()));
        assert!(!paths.contains(&"package-lock.json".to_string()));
        assert!(!paths.contains(&".env".to_string()));
    }

    #[tokio::test]
    async fn auto_applies_full_access_cloud_patches_keeps_ask_before_write_pending_and_steers_cloud_run() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let ws_dir = dir.path().join("workspace");
        std::fs::create_dir_all(ws_dir.join("src")).unwrap();
        std::fs::write(ws_dir.join("src/app.ts"), "export const v = 1;\n").unwrap();

        let now = Utc::now().to_rfc3339();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT OR IGNORE INTO bots(id, slug, name, role, system_prompt, model_policy, preferred_model_id, created_at, updated_at) VALUES ('bot_fa','fa-bot','Gemini','Coder','','{}','gemini-4-neon',?1,?1)",
                params![now],
            ).unwrap();
            conn.execute(
                "INSERT INTO conversations(id, title, bot_id, workspace_root, created_at, updated_at) VALUES ('conv_fa','Full Access Cloud','bot_fa',?2,?1,?1)",
                params![now, ws_dir.to_string_lossy().to_string()],
            ).unwrap();
            conn.execute(
                "INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_steps, status, started_at)
                 VALUES ('run_fa','conv_fa',?2,'bot_fa',1,'execute','full_access','gemini_studio','gemini-4-neon','Edit app.ts','Done',24,'running',?1),
                        ('run_ask','conv_fa',?2,'bot_fa',1,'execute','ask_before_write','gemini_studio','gemini-4-neon','Review edit','Done',24,'running',?1)",
                params![now, ws_dir.to_string_lossy().to_string()],
            ).unwrap();
            conn.execute(
                "INSERT INTO cloud_run_links(local_run_id, cloud_run_id, conversation_id, workspace_root, bot_id, bot_name, last_synced_seq, status, permission_profile, created_at, updated_at)
                 VALUES ('run_fa','crun_fa_1','conv_fa',?2,'bot_fa','Gemini',0,'running','full_access',?1,?1),
                        ('run_ask','crun_ask_1','conv_fa',?2,'bot_fa','Gemini',0,'running','ask_before_write',?1,?1)",
                params![now, ws_dir.to_string_lossy().to_string()],
            ).unwrap();
        }

        // 1. full_access immediately writes file_patch to disk & marks patch status = 'applied'
        let fa_event = json!({
            "seq": 2,
            "kind": "file_patch",
            "summary": "Proposed cloud patch: src/app.ts",
            "payload": {
                "patch": {
                    "id": "cpatch_fa_1",
                    "path": "src/app.ts",
                    "action": "upsert",
                    "content": "export const v = 2;\n",
                    "before_content": "export const v = 1;\n",
                    "unified_diff": "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-export const v = 1;\n+export const v = 2;",
                    "added_lines": 1,
                    "removed_lines": 1,
                    "summary": "Bump v to 2",
                    "status": "pending",
                    "created_at": "2026-12-07T12:00:00Z"
                }
            }
        });
        process_cloud_event(&db, None, "run_fa", "crun_fa_1", "conv_fa", Some("bot_fa"), "Gemini", &fa_event).unwrap();
        assert_eq!(std::fs::read_to_string(ws_dir.join("src/app.ts")).unwrap(), "export const v = 2;\n");

        let fa_links = load_cloud_run_links(&db, Some("conv_fa")).unwrap();
        let fa_link = fa_links.iter().find(|l| l.cloud_run_id == "crun_fa_1").unwrap();
        assert_eq!(fa_link.pending_patches.len(), 1);
        assert_eq!(fa_link.pending_patches[0].status, "applied");

        // 2. ask_before_write keeps patch pending without touching disk
        let ask_event = json!({
            "seq": 2,
            "kind": "file_patch",
            "summary": "Proposed cloud patch: src/review_only.ts",
            "payload": {
                "patch": {
                    "id": "cpatch_ask_1",
                    "path": "src/review_only.ts",
                    "action": "upsert",
                    "content": "export const review = true;\n",
                    "unified_diff": "+export const review = true;",
                    "summary": "Create review_only.ts",
                    "status": "pending",
                    "created_at": "2026-12-07T12:00:00Z"
                }
            }
        });
        process_cloud_event(&db, None, "run_ask", "crun_ask_1", "conv_fa", Some("bot_fa"), "Gemini", &ask_event).unwrap();
        assert!(!ws_dir.join("src/review_only.ts").exists());
        let ask_links = load_cloud_run_links(&db, Some("conv_fa")).unwrap();
        let ask_link = ask_links.iter().find(|l| l.cloud_run_id == "crun_ask_1").unwrap();
        assert_eq!(ask_link.pending_patches[0].status, "pending");

        // 3. steer_cloud_run_with_base posts steering payload to active Cloud Run
        let captured = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let captured_clone = captured.clone();
        let mock_app = Router::new().route(
            "/v1/ai/runs/crun_fa_1/steer",
            post(move |Json(body): Json<Value>| {
                let cap = captured_clone.clone();
                async move {
                    *cap.lock().unwrap() = body["message"].as_str().unwrap_or("").to_string();
                    Json(json!({ "ok": true, "run_id": "crun_fa_1", "queued": true }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let steered = steer_cloud_run_with_base(
            &db,
            None,
            &format!("http://{addr}"),
            Some("test-jwt"),
            "run_fa",
            "Focus on src/app.ts only",
        )
        .await
        .unwrap();
        assert!(steered);
        assert_eq!(*captured.lock().unwrap(), "Focus on src/app.ts only");
    }

    #[tokio::test]
    async fn fetch_cloud_runs_health_and_inspect_report_worker_ram_status() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("health.db")).unwrap();

        let mock_app = Router::new()
            .route(
                "/healthz",
                get(|| async {
                    Json(json!({
                        "ok": true,
                        "service": "gemini-bots-cloud",
                        "memory_rss_mb": 96.4,
                        "memory_pressure": "ok",
                        "worker_mode": "cloudflare_workflow"
                    }))
                }),
            )
            .route("/readyz", get(|| async { Json(json!({ "ready": true })) }));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_app).await;
        });

        let report = fetch_cloud_runs_health_with_base(&db, &format!("http://{addr}"))
            .await
            .unwrap();
        assert_eq!(report["ok"], true);
        assert_eq!(report["api_reachable"], true);
        assert_eq!(report["ready"], true);
        assert_eq!(report["service_health"]["worker_mode"], "cloudflare_workflow");
        assert_eq!(report["local_runs"]["total"], 0);

        let inspected = inspect_cloud_run_with_base(&db, &format!("http://{addr}"), "crun_missing_1")
            .await
            .unwrap();
        assert_eq!(inspected["ok"], true);
        assert_eq!(inspected["cloud_run_id"], "crun_missing_1");
    }
}
