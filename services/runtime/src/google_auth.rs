use crate::db::Database;
use crate::providers::cloud_base_url;
use crate::security::DpapiSecretStore;
use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

const DEFAULT_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const DEFAULT_USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const BUILTIN_GOOGLE_CLIENT_ID: Option<&str> = option_env!("GEMINI_BOTS_GOOGLE_CLIENT_ID");
const BUILTIN_GOOGLE_CLIENT_SECRET: Option<&str> = option_env!("GEMINI_BOTS_GOOGLE_CLIENT_SECRET");

static CLOUD_TOKEN_REFRESH_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleUserProfile {
    pub sub: String,
    pub email: String,
    pub name: String,
    pub picture: Option<String>,
    pub email_verified: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct GoogleTokenBundle {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
    #[serde(default)]
    pub id_token: Option<String>,
    #[serde(default)]
    pub cloud_access_token: Option<String>,
    #[serde(default)]
    pub cloud_refresh_token: Option<String>,
    #[serde(default)]
    pub cloud_expires_at: Option<i64>,
    #[serde(default)]
    pub cloud_device_id: Option<String>,
    #[serde(default)]
    pub cloud_client_secret: Option<String>,
}

pub fn studio_client_header() -> String {
    format!("gemini-bots-desktop/{}", env!("CARGO_PKG_VERSION"))
}

pub fn device_fingerprint_hash() -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "desktop-host".to_string());
    let user = std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "desktop-user".to_string());
    hex::encode(Sha256::digest(
        format!("gemini-bots-desktop|{host}|{user}").as_bytes(),
    ))
}

pub fn hmac_sha256_hex(key: &[u8], data: &[u8]) -> String {
    const BLOCK_LEN: usize = 64;
    let mut key_block = [0u8; BLOCK_LEN];
    if key.len() > BLOCK_LEN {
        let hashed = Sha256::digest(key);
        key_block[..hashed.len()].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut i_pad = [0x36u8; BLOCK_LEN];
    let mut o_pad = [0x5cu8; BLOCK_LEN];
    for i in 0..BLOCK_LEN {
        i_pad[i] ^= key_block[i];
        o_pad[i] ^= key_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(i_pad);
    inner.update(data);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(o_pad);
    outer.update(inner_digest);
    hex::encode(outer.finalize())
}

pub fn build_cloud_proof_headers(
    db: &Database,
    method: &str,
    path_and_query: &str,
    body_bytes: &[u8],
) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    let client_header = studio_client_header();
    if let Ok(hv) = reqwest::header::HeaderValue::from_str(&client_header) {
        headers.insert(reqwest::header::HeaderName::from_static("x-studio-client"), hv);
    }
    let Ok(Some(tokens)) = load_stored_tokens(db) else {
        return headers;
    };
    let (Some(device_id), Some(secret)) = (
        tokens.cloud_device_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        tokens.cloud_client_secret.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) else {
        return headers;
    };
    let ts = Utc::now().timestamp().to_string();
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let body_sha = hex::encode(Sha256::digest(body_bytes));
    let canonical = format!(
        "{}\n{}\n{}\n{}\n{}\n{}\n{}",
        method.to_ascii_uppercase(),
        path_and_query,
        ts,
        nonce,
        body_sha,
        client_header,
        device_id
    );
    let proof_hex = hmac_sha256_hex(secret.as_bytes(), canonical.as_bytes());
    if let Ok(v) = reqwest::header::HeaderValue::from_str(device_id) {
        headers.insert(reqwest::header::HeaderName::from_static("x-studio-device"), v);
    }
    if let Ok(v) = reqwest::header::HeaderValue::from_str(&ts) {
        headers.insert(reqwest::header::HeaderName::from_static("x-studio-timestamp"), v);
    }
    if let Ok(v) = reqwest::header::HeaderValue::from_str(&nonce) {
        headers.insert(reqwest::header::HeaderName::from_static("x-studio-nonce"), v);
    }
    if let Ok(v) = reqwest::header::HeaderValue::from_str(&proof_hex) {
        headers.insert(reqwest::header::HeaderName::from_static("x-studio-proof"), v);
    }
    headers
}

pub fn is_retryable_cloud_proof_error(status: u16, raw_body: &str) -> bool {
    status == 403
        && (raw_body.contains("client_proof_missing")
            || raw_body.contains("client_proof_unknown_device")
            || raw_body.contains("client_proof_device_mismatch")
            || raw_body.contains("client_proof_invalid"))
}

pub type GoogleTokenPayload = GoogleTokenBundle;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleAuthStatus {
    pub configured: bool,
    pub builtin: bool,
    pub client_id_masked: Option<String>,
    pub has_client_secret: bool,
    pub signed_in: bool,
    pub user: Option<GoogleUserProfile>,
    pub pending: bool,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct StartLoopbackOptions {
    pub open_browser: bool,
    pub auth_base_url: Option<String>,
    pub token_url: Option<String>,
    pub userinfo_url: Option<String>,
    pub cloud_base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StartLoopbackResult {
    pub auth_url: String,
    pub redirect_uri: String,
    pub state: String,
}

#[derive(Default)]
struct GoogleAuthRuntimeState {
    pending: bool,
    last_error: Option<String>,
}

#[derive(Default)]
pub struct GoogleAuthManager {
    state: Arc<Mutex<GoogleAuthRuntimeState>>,
}

impl GoogleAuthManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get_status(&self, db: &Database) -> Result<GoogleAuthStatus> {
        let client_id = resolve_client_id(db)?;
        let client_secret = resolve_client_secret(db)?;
        let profile_raw = read_global_setting(db, "google_oauth_profile")?;

        let user: Option<GoogleUserProfile> = profile_raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        let signed_in = user.is_some() && has_cloud_or_google_auth(db);

        let (pending, last_error) = {
            let st = self.state.lock().map_err(|_| anyhow!("GoogleAuth lock"))?;
            (st.pending, st.last_error.clone())
        };

        let env_builtin = std::env::var("GEMINI_BOTS_GOOGLE_CLIENT_ID")
            .ok()
            .is_some_and(|s| !s.trim().is_empty())
            || BUILTIN_GOOGLE_CLIENT_ID.is_some_and(|s| !s.trim().is_empty());

        Ok(GoogleAuthStatus {
            configured: client_id.as_ref().is_some_and(|s| !s.trim().is_empty()),
            builtin: env_builtin,
            client_id_masked: client_id.as_deref().map(mask_client_id),
            has_client_secret: client_secret.as_ref().is_some_and(|s| !s.trim().is_empty()),
            signed_in,
            user,
            pending,
            last_error,
        })
    }

    pub fn save_config(
        &self,
        db: &Database,
        client_id: &str,
        client_secret: Option<&str>,
    ) -> Result<GoogleAuthStatus> {
        let trimmed_id = client_id.trim();
        if trimmed_id.is_empty() {
            return Err(anyhow!("Google Client ID cannot be empty"));
        }
        write_global_setting(db, "google_oauth_client_id", trimmed_id)?;
        if let Some(sec) = client_secret {
            let s = sec.trim();
            if !s.is_empty() {
                let enc = DpapiSecretStore::protect(s)?;
                write_global_setting(db, "google_oauth_client_secret", &enc)?;
            }
        }
        if let Ok(mut st) = self.state.lock() {
            st.last_error = None;
        }
        self.get_status(db)
    }

    pub async fn start_loopback_login(
        &self,
        db: Arc<Database>,
        opts: StartLoopbackOptions,
    ) -> Result<StartLoopbackResult> {
        let client_id = resolve_client_id(&db)?
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                anyhow!("Please enter a Google Client ID first (Desktop app OAuth 2.0)")
            })?;
        let client_secret = resolve_client_secret(&db)?;

        let verifier = generate_pkce_verifier();
        let challenge = compute_pkce_challenge(&verifier);
        let oauth_state = format!("gb_{}", uuid::Uuid::new_v4().simple());

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .context("Failed to open local OAuth callback port")?;
        let port = listener.local_addr()?.port();
        let redirect_uri = format!("http://127.0.0.1:{port}/callback");

        let auth_base = opts
            .auth_base_url
            .unwrap_or_else(|| DEFAULT_AUTH_URL.to_string());
        let token_url = opts
            .token_url
            .unwrap_or_else(|| DEFAULT_TOKEN_URL.to_string());
        let userinfo_url = opts
            .userinfo_url
            .unwrap_or_else(|| DEFAULT_USERINFO_URL.to_string());
        let resolved_cloud_url = opts.cloud_base_url.unwrap_or_else(cloud_base_url);

        let mut url = Url::parse(&auth_base).context("Invalid Google auth URL")?;
        url.query_pairs_mut()
            .append_pair("client_id", &client_id)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", "openid email profile")
            .append_pair("access_type", "offline")
            .append_pair("prompt", "consent")
            .append_pair("state", &oauth_state)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256");
        let auth_url = url.to_string();

        if let Ok(mut st) = self.state.lock() {
            st.pending = true;
            st.last_error = None;
        }

        if opts.open_browser {
            if let Err(err) = open_system_browser(&auth_url) {
                if let Ok(mut st) = self.state.lock() {
                    st.last_error = Some(format!("Browser launch warning: {err}"));
                }
            }
        }

        let mgr_state = self.state.clone();
        let expected_state = oauth_state.clone();
        let redirect_clone = redirect_uri.clone();
        tokio::spawn(async move {
            let outcome = handle_loopback_callback(
                listener,
                db,
                client_id,
                client_secret,
                verifier,
                expected_state,
                redirect_clone,
                token_url,
                userinfo_url,
                resolved_cloud_url,
            )
            .await;

            if let Ok(mut st) = mgr_state.lock() {
                st.pending = false;
                if let Err(err) = outcome {
                    st.last_error = Some(err.to_string());
                }
            }
        });

        Ok(StartLoopbackResult {
            auth_url,
            redirect_uri,
            state: oauth_state,
        })
    }

    pub async fn refresh_cached_avatar_if_remote(&self, db: &Database) {
        let Ok(Some(raw)) = read_global_setting(db, "google_oauth_profile") else {
            return;
        };
        let Ok(mut profile) = serde_json::from_str::<GoogleUserProfile>(&raw) else {
            return;
        };
        if let Some(ref url) = profile.picture {
            if url.starts_with("http://") || url.starts_with("https://") {
                if let Some(data_uri) = inline_google_avatar_data_uri(url).await {
                    profile.picture = Some(data_uri);
                    if let Ok(json_str) = serde_json::to_string(&profile) {
                        let _ = write_global_setting(db, "google_oauth_profile", &json_str);
                    }
                }
            }
        }
    }

    pub fn logout(&self, db: &Database) -> Result<GoogleAuthStatus> {
        let prev_tokens = load_stored_tokens(db).ok().flatten();
        delete_global_setting(db, "google_oauth_tokens")?;
        delete_global_setting(db, "google_oauth_profile")?;
        delete_global_setting(db, "cloud_auth_tokens")?;
        if let Ok(mut st) = self.state.lock() {
            st.pending = false;
            st.last_error = None;
        }
        if let Some(tokens) = prev_tokens {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let base_url = cloud_base_url();
                handle.spawn(async move {
                    let _ = revoke_tokens_best_effort(&base_url, &tokens).await;
                });
            }
        }
        self.get_status(db)
    }
}

async fn revoke_tokens_best_effort(cloud_url: &str, tokens: &GoogleTokenBundle) {
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .build()
    else {
        return;
    };

    if tokens.cloud_refresh_token.as_deref().is_some_and(|s| !s.trim().is_empty())
        || tokens.cloud_access_token.as_deref().is_some_and(|s| !s.trim().is_empty())
    {
        let mut req = client.post(format!("{}/v1/auth/logout", cloud_url.trim_end_matches('/')));
        if let Some(jwt) = tokens.cloud_access_token.as_deref().filter(|s| !s.trim().is_empty()) {
            req = req.bearer_auth(jwt);
        }
        let _ = req
            .json(&json!({
                "refresh_token": tokens.cloud_refresh_token,
            }))
            .send()
            .await;
    }

    let is_local_cloud = cloud_url.contains("127.0.0.1") || cloud_url.contains("localhost");
    let google_tok = tokens
        .refresh_token
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            let at = tokens.access_token.trim();
            if at.is_empty() { None } else { Some(at) }
        });
    if let Some(tok) = google_tok {
        if !is_local_cloud && !tok.contains("mock") && !tok.contains("test") {
            let _ = client
                .post("https://oauth2.googleapis.com/revoke")
                .form(&[("token", tok)])
                .send()
                .await;
        }
    }
}

async fn handle_loopback_callback(
    listener: TcpListener,
    db: Arc<Database>,
    client_id: String,
    client_secret: Option<String>,
    code_verifier: String,
    expected_state: String,
    redirect_uri: String,
    token_url: String,
    userinfo_url: String,
    cloud_url: String,
) -> Result<()> {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(300);
    loop {
        let accept_res = tokio::time::timeout_at(deadline, listener.accept()).await;
        let (mut socket, _) = match accept_res {
            Ok(Ok(conn)) => conn,
            Ok(Err(e)) => return Err(anyhow!("Callback socket error: {e}")),
            Err(_) => return Err(anyhow!("Google sign-in timed out (300 seconds)")),
        };

        let mut buf = vec![0u8; 8192];
        let n = socket.read(&mut buf).await.unwrap_or(0);
        let req_text = String::from_utf8_lossy(&buf[..n]);
        let req_line = req_text.lines().next().unwrap_or("");
        let target_path = req_line.split_whitespace().nth(1).unwrap_or("/");

        if target_path.starts_with("/favicon.ico") {
            let _ = socket
                .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .await;
            continue;
        }

        let parsed = Url::parse(&format!("http://127.0.0.1{target_path}"))
            .context("Failed to parse callback URL")?;
        let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();

        if let Some(err_code) = params.get("error") {
            let msg = params
                .get("error_description")
                .cloned()
                .unwrap_or_else(|| err_code.clone());
            write_html_response(
                &mut socket,
                "400 Bad Request",
                "Sign-in Canceled",
                &format!("Google OAuth error: {msg}"),
            )
            .await;
            return Err(anyhow!("Google OAuth canceled: {msg}"));
        }

        let got_state = params.get("state").map(|s| s.as_str()).unwrap_or("");
        if got_state != expected_state {
            write_html_response(
                &mut socket,
                "400 Bad Request",
                "Security Check Failed",
                "OAuth state parameter mismatch.",
            )
            .await;
            return Err(anyhow!("Google OAuth state mismatch"));
        }

        let Some(code) = params.get("code").filter(|c| !c.is_empty()) else {
            write_html_response(
                &mut socket,
                "400 Bad Request",
                "Authorization Code Missing",
                "No authorization code found in Google callback request.",
            )
            .await;
            return Err(anyhow!("Empty Google callback authorization code"));
        };

        let exchange = exchange_code_and_fetch_profile(
            &client_id,
            client_secret.as_deref(),
            code,
            &code_verifier,
            &redirect_uri,
            &token_url,
            &userinfo_url,
        )
        .await;

        match exchange {
            Ok((tokens, profile)) => {
                save_stored_tokens(&db, &tokens)?;
                write_global_setting(
                    &db,
                    "google_oauth_profile",
                    &serde_json::to_string(&profile)?,
                )?;
                let db_cloud = db.clone();
                let cloud_url_bg = cloud_url.clone();
                let token_url_bg = token_url.clone();
                tokio::spawn(async move {
                    let _ = ensure_cloud_access_token_with_urls(
                        &db_cloud,
                        &cloud_url_bg,
                        &token_url_bg,
                        false,
                    )
                    .await;
                });
                write_html_response(
                    &mut socket,
                    "200 OK",
                    "Gemini Bots — Google Account Connected",
                    &format!(
                        "Signed in successfully as {} ({}). You may now close this browser tab and return to Gemini Bots.",
                        escape_html(&profile.name),
                        escape_html(&profile.email)
                    ),
                )
                .await;
                return Ok(());
            }
            Err(err) => {
                write_html_response(
                    &mut socket,
                    "500 Internal Server Error",
                    "Token Exchange Error",
                    &escape_html(&err.to_string()),
                )
                .await;
                return Err(err);
            }
        }
    }
}

async fn exchange_code_and_fetch_profile(
    client_id: &str,
    client_secret: Option<&str>,
    code: &str,
    code_verifier: &str,
    redirect_uri: &str,
    token_url: &str,
    userinfo_url: &str,
) -> Result<(GoogleTokenBundle, GoogleUserProfile)> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()?;

    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("code_verifier", code_verifier),
        ("redirect_uri", redirect_uri),
        ("client_id", client_id),
    ];
    if let Some(sec) = client_secret {
        if !sec.is_empty() {
            form.push(("client_secret", sec));
        }
    }

    let tok_resp = client.post(token_url).form(&form).send().await?;
    let status = tok_resp.status();
    let tok_json: serde_json::Value = tok_resp.json().await.unwrap_or_default();
    if !status.is_success() {
        let desc = tok_json["error_description"]
            .as_str()
            .or_else(|| tok_json["error"].as_str())
            .unwrap_or("Token endpoint error");
        return Err(anyhow!("Google token error ({status}): {desc}"));
    }

    let access_token = tok_json["access_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow!("Missing access_token in Google response"))?
        .to_string();
    let refresh_token = tok_json["refresh_token"].as_str().map(str::to_string);
    let id_token = tok_json["id_token"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let expires_in = tok_json["expires_in"].as_i64().unwrap_or(3600);
    let expires_at = (Utc::now() + ChronoDuration::seconds(expires_in)).to_rfc3339();
    let scope = tok_json["scope"].as_str().map(str::to_string);

    let info_resp = client
        .get(userinfo_url)
        .bearer_auth(&access_token)
        .send()
        .await?;
    let info_status = info_resp.status();
    let info_json: serde_json::Value = info_resp.json().await.unwrap_or_default();
    if !info_status.is_success() {
        return Err(anyhow!("Google userinfo error ({info_status})"));
    }

    let sub = info_json["sub"]
        .as_str()
        .unwrap_or("google_user")
        .to_string();
    let email = info_json["email"].as_str().unwrap_or("").to_string();
    if email.is_empty() {
        return Err(anyhow!("No email address returned in Google profile"));
    }
    let name = info_json["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(&email)
        .to_string();
    let raw_picture = info_json["picture"].as_str().map(str::to_string);
    let picture = match raw_picture {
        Some(ref url) if url.starts_with("http://") || url.starts_with("https://") => {
            Some(inline_google_avatar_data_uri(url).await.unwrap_or_else(|| url.clone()))
        }
        other => other,
    };
    let email_verified = info_json["email_verified"].as_bool();

    Ok((
        GoogleTokenBundle {
            access_token,
            refresh_token,
            expires_at: Some(expires_at),
            scope,
            id_token,
            cloud_access_token: None,
            cloud_refresh_token: None,
            cloud_expires_at: None,
            cloud_device_id: None,
            cloud_client_secret: None,
        },
        GoogleUserProfile {
            sub,
            email,
            name,
            picture,
            email_verified,
        },
    ))
}

pub async fn inline_google_avatar_data_uri(url: &str) -> Option<String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return None;
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .build()
        .ok()?;
    let resp = client
        .get(url)
        .header("User-Agent", "Gemini-Bots-Desktop/0.5")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/png")
        .split(';')
        .next()
        .unwrap_or("image/png")
        .trim()
        .to_string();
    if !content_type.starts_with("image/") {
        return None;
    }
    let bytes = resp.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > 512 * 1024 {
        return None;
    }
    use base64::engine::general_purpose::STANDARD;
    let encoded = STANDARD.encode(&bytes);
    Some(format!("data:{content_type};base64,{encoded}"))
}

fn generate_pkce_verifier() -> String {
    let mut raw = Vec::with_capacity(32);
    raw.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    raw.extend_from_slice(uuid::Uuid::new_v4().as_bytes());
    URL_SAFE_NO_PAD.encode(raw)
}

fn compute_pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

fn mask_client_id(id: &str) -> String {
    let trimmed = id.trim();
    if trimmed.len() <= 14 {
        return trimmed.to_string();
    }
    format!("{}...{}", &trimmed[..8], &trimmed[trimmed.len() - 6..])
}

fn open_system_browser(url: &str) -> Result<()> {
    if !(url.starts_with("https://") || url.starts_with("http://127.0.0.1")) {
        return Err(anyhow!("Blocked unsafe URL scheme"));
    }
    #[cfg(windows)]
    {
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", url])
            .spawn()
            .context("Failed to open browser via rundll32")?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(url).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open").arg(url).spawn()?;
    }
    Ok(())
}

async fn write_html_response(
    socket: &mut tokio::net::TcpStream,
    status_line: &str,
    title: &str,
    body_text: &str,
) {
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"/><title>{title}</title>\
         <style>body{{margin:0;background:#141414;color:#f5f5f5;font-family:'Segoe UI',sans-serif;\
         display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px}}\
         .card{{max-width:440px;background:#1d1d21;border:1px solid rgba(255,255,255,0.1);\
         border-radius:18px;padding:28px;text-align:center}}\
         h1{{font-size:19px;margin:0 0 10px}}p{{color:#9a9aa4;font-size:14px;line-height:1.5;margin:0}}</style></head>\
         <body><div class=\"card\"><h1>{title}</h1><p>{body_text}</p></div></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 {status_line}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
        html.len()
    );
    let _ = socket.write_all(resp.as_bytes()).await;
}

fn escape_html(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn read_global_setting(db: &Database, key: &str) -> Result<Option<String>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.query_row(
        "SELECT value FROM settings WHERE scope = 'global' AND key = ?1",
        params![key],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .map_err(Into::into)
}

pub fn write_global_setting(db: &Database, key: &str, value: &str) -> Result<()> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO settings(scope, key, value, updated_at) VALUES ('global', ?1, ?2, ?3)
         ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        params![key, value, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

fn delete_global_setting(db: &Database, key: &str) -> Result<()> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "DELETE FROM settings WHERE scope = 'global' AND key = ?1",
        params![key],
    )?;
    Ok(())
}

fn resolve_client_id(db: &Database) -> Result<Option<String>> {
    if let Ok(val) = std::env::var("GEMINI_BOTS_GOOGLE_CLIENT_ID") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
    }
    if let Some(builtin) = BUILTIN_GOOGLE_CLIENT_ID.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(Some(builtin.to_string()));
    }
    if let Some(val) = read_global_setting(db, "google_oauth_client_id")? {
        if !val.trim().is_empty() {
            return Ok(Some(val));
        }
    }
    Ok(None)
}

fn resolve_client_secret(db: &Database) -> Result<Option<String>> {
    if let Ok(val) = std::env::var("GEMINI_BOTS_GOOGLE_CLIENT_SECRET") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return Ok(Some(trimmed.to_string()));
        }
    }
    if let Some(builtin) = BUILTIN_GOOGLE_CLIENT_SECRET.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(Some(builtin.to_string()));
    }
    if let Some(enc) = read_global_setting(db, "google_oauth_client_secret")? {
        if !enc.trim().is_empty() {
            if let Ok(plain) = DpapiSecretStore::unprotect(&enc) {
                return Ok(Some(plain));
            }
        }
    }
    Ok(None)
}

pub fn load_stored_tokens(db: &Database) -> Result<Option<GoogleTokenBundle>> {
    let Some(enc) = read_global_setting(db, "google_oauth_tokens")? else {
        return Ok(None);
    };
    if enc.trim().is_empty() {
        return Ok(None);
    }
    let plain = DpapiSecretStore::unprotect(&enc)?;
    let bundle: GoogleTokenBundle =
        serde_json::from_str(&plain).context("Invalid stored Google token bundle")?;
    Ok(Some(bundle))
}

pub fn save_stored_tokens(db: &Database, tokens: &GoogleTokenBundle) -> Result<()> {
    let enc = DpapiSecretStore::protect(&serde_json::to_string(tokens)?)?;
    write_global_setting(db, "google_oauth_tokens", &enc)
}

pub fn has_cloud_or_google_auth(db: &Database) -> bool {
    match load_stored_tokens(db) {
        Ok(Some(t)) => {
            !t.access_token.trim().is_empty()
                || t.id_token.as_deref().is_some_and(|s| !s.trim().is_empty())
                || t.refresh_token.as_deref().is_some_and(|s| !s.trim().is_empty())
                || t.cloud_access_token.as_deref().is_some_and(|s| !s.trim().is_empty())
                || t.cloud_refresh_token.as_deref().is_some_and(|s| !s.trim().is_empty())
        }
        _ => false,
    }
}

fn is_google_token_expiring(tokens: &GoogleTokenBundle) -> bool {
    let Some(raw_exp) = tokens.expires_at.as_deref().filter(|s| !s.trim().is_empty()) else {
        return false;
    };
    let Ok(parsed) = DateTime::parse_from_rfc3339(raw_exp) else {
        return false;
    };
    parsed.with_timezone(&Utc) - Utc::now() <= ChronoDuration::seconds(60)
}

fn extract_auth_error(json_val: &Value, raw_text: &str) -> String {
    json_val["error_description"]
        .as_str()
        .or_else(|| json_val["error"].as_str())
        .or_else(|| json_val["error"]["message"].as_str())
        .or_else(|| json_val["message"].as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            let trimmed = raw_text.trim();
            if trimmed.is_empty() {
                "Authentication endpoint error".to_string()
            } else {
                trimmed.chars().take(240).collect()
            }
        })
}

fn save_tokens_if_session_unchanged(
    db: &Database,
    expected_access: &str,
    expected_refresh: Option<&str>,
    updated: &GoogleTokenBundle,
) -> Result<bool> {
    let Some(cur) = load_stored_tokens(db)? else {
        return Ok(false);
    };
    if cur.access_token != expected_access || cur.refresh_token.as_deref() != expected_refresh {
        return Ok(false);
    }
    save_stored_tokens(db, updated)?;
    Ok(true)
}

pub async fn refresh_google_tokens(db: &Database) -> Result<GoogleTokenBundle> {
    refresh_google_tokens_with_url(db, DEFAULT_TOKEN_URL).await
}

pub async fn refresh_google_tokens_with_url(
    db: &Database,
    token_url: &str,
) -> Result<GoogleTokenBundle> {
    let mut tokens = load_stored_tokens(db)?.ok_or_else(|| {
        anyhow!("Sign in with Google to use Gemini Bots Cloud models and voice.")
    })?;
    let expected_access = tokens.access_token.clone();
    let expected_refresh = tokens.refresh_token.clone();
    let refresh_tok = tokens
        .refresh_token
        .clone()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("Google refresh token missing; please sign in with Google again."))?;
    let client_id = resolve_client_id(db)?
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow!("Google Client ID is not configured."))?;
    let client_secret = resolve_client_secret(db)?;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .build()?;

    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", &refresh_tok),
        ("client_id", &client_id),
    ];
    if let Some(ref sec) = client_secret {
        if !sec.trim().is_empty() {
            form.push(("client_secret", sec.trim()));
        }
    }

    let resp = client.post(token_url).form(&form).send().await?;
    let status = resp.status();
    let raw = resp.text().await.unwrap_or_default();
    let tok_json: Value = serde_json::from_str(&raw).unwrap_or_default();
    if !status.is_success() {
        let msg = extract_auth_error(&tok_json, &raw);
        return Err(anyhow!("Google token refresh failed ({status}): {msg}"));
    }

    if let Some(new_at) = tok_json["access_token"].as_str().filter(|s| !s.trim().is_empty()) {
        tokens.access_token = new_at.to_string();
    }
    if let Some(new_id) = tok_json["id_token"].as_str().filter(|s| !s.trim().is_empty()) {
        tokens.id_token = Some(new_id.to_string());
    } else {
        // Never leave a stale/expired id_token attached to a newly refreshed access_token.
        tokens.id_token = None;
    }
    if let Some(new_rt) = tok_json["refresh_token"].as_str().filter(|s| !s.trim().is_empty()) {
        tokens.refresh_token = Some(new_rt.to_string());
    }
    if let Some(new_scope) = tok_json["scope"].as_str().filter(|s| !s.trim().is_empty()) {
        tokens.scope = Some(new_scope.to_string());
    }
    let expires_in = tok_json["expires_in"].as_i64().unwrap_or(3600);
    tokens.expires_at = Some((Utc::now() + ChronoDuration::seconds(expires_in)).to_rfc3339());

    if !save_tokens_if_session_unchanged(db, &expected_access, expected_refresh.as_deref(), &tokens)? {
        return Err(anyhow!(
            "Sign in with Google to use Gemini Bots Cloud models and voice."
        ));
    }
    Ok(tokens)
}

pub async fn ensure_cloud_access_token(db: &Database) -> Result<String> {
    ensure_cloud_access_token_with_urls(db, &cloud_base_url(), DEFAULT_TOKEN_URL, false).await
}

pub async fn force_refresh_cloud_access_token(db: &Database) -> Result<String> {
    ensure_cloud_access_token_with_urls(db, &cloud_base_url(), DEFAULT_TOKEN_URL, true).await
}

async fn ensure_cloud_access_token_with_urls(
    db: &Database,
    cloud_url: &str,
    google_token_url: &str,
    force_refresh: bool,
) -> Result<String> {
    let Some(initial_tokens) = load_stored_tokens(db)? else {
        return Err(anyhow!(
            "Sign in with Google to use Gemini Bots Cloud models and voice."
        ));
    };

    let has_any_token = !initial_tokens.access_token.trim().is_empty()
        || initial_tokens.id_token.as_deref().is_some_and(|s| !s.trim().is_empty())
        || initial_tokens.refresh_token.as_deref().is_some_and(|s| !s.trim().is_empty())
        || initial_tokens.cloud_access_token.as_deref().is_some_and(|s| !s.trim().is_empty())
        || initial_tokens.cloud_refresh_token.as_deref().is_some_and(|s| !s.trim().is_empty());
    if !has_any_token {
        return Err(anyhow!(
            "Sign in with Google to use Gemini Bots Cloud models and voice."
        ));
    }

    let now_ts = Utc::now().timestamp();
    if !force_refresh {
        if let (Some(tok), Some(exp)) = (
            initial_tokens.cloud_access_token.as_deref().filter(|s| !s.trim().is_empty()),
            initial_tokens.cloud_expires_at,
        ) {
            if exp - now_ts > 60 {
                return Ok(tok.to_string());
            }
        }
    }

    let prev_cloud_tok = initial_tokens.cloud_access_token.clone();
    let lock = CLOUD_TOKEN_REFRESH_LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = lock.lock().await;

    let Some(mut tokens) = load_stored_tokens(db)? else {
        return Err(anyhow!(
            "Sign in with Google to use Gemini Bots Cloud models and voice."
        ));
    };
    let mut session_access = tokens.access_token.clone();
    let mut session_refresh = tokens.refresh_token.clone();
    let now_ts2 = Utc::now().timestamp();
    if let (Some(tok), Some(exp)) = (
        tokens.cloud_access_token.as_deref().filter(|s| !s.trim().is_empty()),
        tokens.cloud_expires_at,
    ) {
        if exp - now_ts2 > 60 && (!force_refresh || prev_cloud_tok.as_deref() != Some(tok)) {
            return Ok(tok.to_string());
        }
    }

    let cloud_base = cloud_url.trim_end_matches('/');
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(95))
        .build()?;

    let has_google_creds = !tokens.access_token.trim().is_empty()
        || tokens.id_token.as_deref().is_some_and(|s| !s.trim().is_empty())
        || tokens.refresh_token.as_deref().is_some_and(|s| !s.trim().is_empty());

    // 1. Try Cloud refresh_token rotation via /v1/auth/pkce/token
    if let Some(cloud_rt) = tokens
        .cloud_refresh_token
        .clone()
        .filter(|s| !s.trim().is_empty())
    {
        let resp = client
            .post(format!("{cloud_base}/v1/auth/pkce/token"))
            .header("x-studio-client", studio_client_header())
            .json(&json!({
                "refresh_token": cloud_rt,
                "device_name": "Gemini Bots Desktop"
            }))
            .send()
            .await
            .context("Failed to connect to Gemini Bots Cloud auth refresh endpoint")?;
        let st = resp.status();
        let raw = resp.text().await.unwrap_or_default();
        let val: Value = serde_json::from_str(&raw).unwrap_or_default();
        if st.is_success() {
            if let Some(access_tok) = val["access_token"].as_str().filter(|s| !s.trim().is_empty()) {
                let next_rt = val["refresh_token"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
                    .or(tokens.cloud_refresh_token.clone());
                let expires_in = val["expires_in"].as_i64().unwrap_or(900);
                tokens.cloud_access_token = Some(access_tok.to_string());
                tokens.cloud_refresh_token = next_rt;
                tokens.cloud_expires_at = Some(Utc::now().timestamp() + expires_in);
                if let Some(did) = val["device_id"].as_str().filter(|s| !s.trim().is_empty()) {
                    tokens.cloud_device_id = Some(did.to_string());
                }
                if let Some(cbs) = val["client_binding_secret"].as_str().filter(|s| !s.trim().is_empty()) {
                    tokens.cloud_client_secret = Some(cbs.to_string());
                }
                if !save_tokens_if_session_unchanged(
                    db,
                    &session_access,
                    session_refresh.as_deref(),
                    &tokens,
                )? {
                    return Err(anyhow!(
                        "Sign in with Google to use Gemini Bots Cloud models and voice."
                    ));
                }
                return Ok(access_tok.to_string());
            }
        }
        let code_u16 = st.as_u16();
        if !(has_google_creds && matches!(code_u16, 400 | 401 | 403)) {
            let msg = extract_auth_error(&val, &raw);
            return Err(anyhow!("Cloud token refresh failed ({st}): {msg}"));
        }
        // Cloud refresh token was rejected/expired; clear stale Cloud tokens and fall back to Google token exchange.
        tokens.cloud_access_token = None;
        tokens.cloud_refresh_token = None;
        tokens.cloud_expires_at = None;
    }

    // 2. Exchange Google id_token / access_token with Cloud /v1/auth/google
    if !has_google_creds {
        return Err(anyhow!(
            "Sign in with Google to use Gemini Bots Cloud models and voice."
        ));
    }

    let mut google_refreshed = false;
    if is_google_token_expiring(&tokens)
        && tokens.refresh_token.as_deref().is_some_and(|s| !s.trim().is_empty())
    {
        if let Ok(updated) = refresh_google_tokens_with_url(db, google_token_url).await {
            session_access = updated.access_token.clone();
            session_refresh = updated.refresh_token.clone();
            tokens = updated;
            google_refreshed = true;
        }
    }

    for attempt in 0..2 {
        let id_tok_opt = tokens.id_token.as_deref().filter(|s| !s.trim().is_empty());
        let acc_tok_opt = {
            let t = tokens.access_token.trim();
            if t.is_empty() { None } else { Some(t) }
        };
        let resp = client
            .post(format!("{cloud_base}/v1/auth/google"))
            .header("x-studio-client", studio_client_header())
            .json(&json!({
                "id_token": id_tok_opt,
                "access_token": acc_tok_opt,
                "device_name": "Gemini Bots Desktop",
                "client_app": "gemini-bots-desktop",
                "client_version": env!("CARGO_PKG_VERSION"),
                "device_fingerprint": device_fingerprint_hash(),
            }))
            .send()
            .await
            .context("Failed to connect to Gemini Bots Cloud Google auth endpoint")?;
        let st = resp.status();
        let raw = resp.text().await.unwrap_or_default();
        let val: Value = serde_json::from_str(&raw).unwrap_or_default();

        if st.is_success() {
            let access_tok = val["access_token"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| anyhow!("Cloud auth response missing access_token"))?
                .to_string();
            let cloud_rt = val["refresh_token"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string);
            let expires_in = val["expires_in"].as_i64().unwrap_or(900);
            tokens.cloud_access_token = Some(access_tok.clone());
            if cloud_rt.is_some() {
                tokens.cloud_refresh_token = cloud_rt;
            }
            tokens.cloud_expires_at = Some(Utc::now().timestamp() + expires_in);
            if let Some(did) = val["device_id"].as_str().filter(|s| !s.trim().is_empty()) {
                tokens.cloud_device_id = Some(did.to_string());
            }
            if let Some(cbs) = val["client_binding_secret"].as_str().filter(|s| !s.trim().is_empty()) {
                tokens.cloud_client_secret = Some(cbs.to_string());
            }
            if !save_tokens_if_session_unchanged(
                db,
                &session_access,
                session_refresh.as_deref(),
                &tokens,
            )? {
                return Err(anyhow!(
                    "Sign in with Google to use Gemini Bots Cloud models and voice."
                ));
            }
            return Ok(access_tok);
        }

        if attempt == 0
            && st.as_u16() == 401
            && !google_refreshed
            && tokens.refresh_token.as_deref().is_some_and(|s| !s.trim().is_empty())
        {
            google_refreshed = true;
            if let Ok(updated) = refresh_google_tokens_with_url(db, google_token_url).await {
                session_access = updated.access_token.clone();
                session_refresh = updated.refresh_token.clone();
                tokens = updated;
                continue;
            }
        }

        let msg = extract_auth_error(&val, &raw);
        return Err(anyhow!("Cloud Google authentication failed ({st}): {msg}"));
    }

    Err(anyhow!("Cloud Google authentication failed after retry"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::{get, post}, Json, Router};
    use serde_json::json;
    use tempfile::tempdir;

    #[tokio::test]
    async fn desktop_google_oauth_pkce_loopback_flow() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let mgr = GoogleAuthManager::new();

        // Mock Google OAuth token + userinfo + Cloud /v1/auth/google endpoints on localhost
        let cloud_warmup_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cloud_warmup_c = cloud_warmup_hits.clone();
        let app = Router::new()
            .route(
                "/token",
                post(|| async {
                    Json(json!({
                        "access_token": "ya29.mock_access_token_xyz",
                        "refresh_token": "1//0g_mock_refresh_xyz",
                        "id_token": "eyJ.mock_loopback_id_token",
                        "expires_in": 3600,
                        "scope": "openid email profile"
                    }))
                }),
            )
            .route(
                "/userinfo",
                get(|| async {
                    Json(json!({
                        "sub": "10987654321",
                        "email": "kai@geminibots.local",
                        "name": "Kai Operator",
                        "picture": "https://example.invalid/avatar.png",
                        "email_verified": true
                    }))
                }),
            )
            .route(
                "/v1/auth/google",
                post(move |Json(body): Json<Value>| {
                    let hits = cloud_warmup_c.clone();
                    async move {
                        hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        assert_eq!(body["id_token"], "eyJ.mock_loopback_id_token");
                        Json(json!({
                            "access_token": "cloud.jwt.eager",
                            "refresh_token": "rt_cloud_eager",
                            "expires_in": 900
                        }))
                    }
                }),
            );
        let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(mock_listener, app).await;
        });

        let saved = mgr
            .save_config(
                &db,
                "1234567890-abc.apps.googleusercontent.com",
                Some("GOCSPX-mock_secret_value"),
            )
            .unwrap();
        assert!(saved.configured);
        assert!(saved.has_client_secret);
        assert!(!saved.signed_in);
        assert!(!saved.client_id_masked.as_deref().unwrap().contains("abc.apps"));

        let started = mgr
            .start_loopback_login(
                db.clone(),
                StartLoopbackOptions {
                    open_browser: false,
                    auth_base_url: Some(format!("http://{mock_addr}/auth")),
                    token_url: Some(format!("http://{mock_addr}/token")),
                    userinfo_url: Some(format!("http://{mock_addr}/userinfo")),
                    cloud_base_url: Some(format!("http://{mock_addr}")),
                },
            )
            .await
            .unwrap();

        assert!(started.redirect_uri.starts_with("http://127.0.0.1:"));
        assert!(started.auth_url.contains("code_challenge_method=S256"));

        let http = reqwest::Client::new();
        let cb_url = format!(
            "{}?code=mock_auth_code_123&state={}",
            started.redirect_uri, started.state
        );
        let cb_res = http.get(&cb_url).send().await.unwrap();
        assert_eq!(cb_res.status().as_u16(), 200);
        let html = cb_res.text().await.unwrap();
        assert!(html.contains("Gemini Bots"));

        let mut signed_status = mgr.get_status(&db).unwrap();
        for _ in 0..20 {
            if signed_status.signed_in {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            signed_status = mgr.get_status(&db).unwrap();
        }
        assert!(signed_status.signed_in);
        assert!(!signed_status.pending);
        assert_eq!(
            signed_status.user.as_ref().unwrap().email,
            "kai@geminibots.local"
        );

        // Wait briefly for eager background Cloud exchange to persist Cloud JWT
        for _ in 0..30 {
            if load_stored_tokens(&db)
                .ok()
                .flatten()
                .and_then(|t| t.cloud_access_token)
                .as_deref()
                == Some("cloud.jwt.eager")
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
        assert_eq!(
            cloud_warmup_hits.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "Loopback callback must eagerly warm Cloud session via POST /v1/auth/google"
        );
        let warmed = load_stored_tokens(&db).unwrap().unwrap();
        assert_eq!(warmed.id_token.as_deref(), Some("eyJ.mock_loopback_id_token"));
        assert_eq!(warmed.cloud_access_token.as_deref(), Some("cloud.jwt.eager"));

        // Verify stored token blob is encrypted (not plaintext ya29.)
        let raw_tok = read_global_setting(&db, "google_oauth_tokens").unwrap().unwrap();
        assert!(!raw_tok.contains("ya29.mock_access_token_xyz"));

        let after_logout = mgr.logout(&db).unwrap();
        assert!(!after_logout.signed_in);
        assert!(after_logout.user.is_none());
        assert!(after_logout.configured);
    }

    #[tokio::test]
    async fn inlines_avatar_png_as_data_uri() {
        let png_bytes = base64::engine::general_purpose::STANDARD
            .decode("iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC")
            .unwrap();
        let app = Router::new().route(
            "/avatar.png",
            get(move || {
                let bytes = png_bytes.clone();
                async move {
                    (
                        [(axum::http::header::CONTENT_TYPE, "image/png")],
                        bytes,
                    )
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let data_uri = inline_google_avatar_data_uri(&format!("http://{addr}/avatar.png"))
            .await
            .expect("Expected inlined avatar data URI");
        assert!(data_uri.starts_with("data:image/png;base64,"));
    }

    #[tokio::test]
    async fn cloud_token_acquisition_refresh_and_logout() {
        let dir = tempdir().unwrap();
        let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
        let mgr = GoogleAuthManager::new();
        mgr.save_config(&db, "1234567890-abc.apps.googleusercontent.com", Some("sec-123"))
            .unwrap();

        // Signed out error message
        let err = ensure_cloud_access_token(&db).await.unwrap_err().to_string();
        assert_eq!(
            err,
            "Sign in with Google to use Gemini Bots Cloud models and voice."
        );

        let google_refresh_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let google_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let pkce_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let gr_calls_c = google_refresh_calls.clone();
        let g_calls_c = google_calls.clone();
        let p_calls_c = pkce_calls.clone();

        let app = Router::new()
            .route(
                "/google/token",
                post(move || {
                    let c = gr_calls_c.clone();
                    async move {
                        let n = c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        if n == 0 {
                            Json(json!({
                                "access_token": "ya29.refreshed_google",
                                "id_token": "eyJ.refreshed_id_token",
                                "expires_in": 3600
                            }))
                        } else {
                            // Refresh response without id_token must clear stale id_token
                            Json(json!({
                                "access_token": "ya29.refreshed_no_id",
                                "expires_in": 3600
                            }))
                        }
                    }
                }),
            )
            .route(
                "/v1/auth/google",
                post(move |Json(body): Json<Value>| {
                    let c = g_calls_c.clone();
                    async move {
                        c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        assert_eq!(body["device_name"], "Gemini Bots Desktop");
                        Json(json!({
                            "access_token": "cloud.jwt.v1",
                            "refresh_token": "rt_cloud_v1",
                            "expires_in": 900
                        }))
                    }
                }),
            )
            .route(
                "/v1/auth/pkce/token",
                post(move |Json(body): Json<Value>| {
                    let c = p_calls_c.clone();
                    async move {
                        c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        assert_eq!(body["refresh_token"], "rt_cloud_v1");
                        Json(json!({
                            "access_token": "cloud.jwt.v2",
                            "refresh_token": "rt_cloud_v2",
                            "expires_in": 900
                        }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let cloud_url = format!("http://{addr}");
        let google_tok_url = format!("http://{addr}/google/token");

        // Save initial Google tokens (with id_token, no Cloud tokens yet)
        save_stored_tokens(
            &db,
            &GoogleTokenBundle {
                access_token: "ya29.initial".into(),
                refresh_token: Some("1//google_rt".into()),
                expires_at: Some((Utc::now() + ChronoDuration::seconds(3600)).to_rfc3339()),
                scope: Some("openid email profile".into()),
                id_token: Some("eyJ.initial_id_token".into()),
                cloud_access_token: None,
                cloud_refresh_token: None,
                cloud_expires_at: None,
                ..Default::default()
            },
        )
        .unwrap();

        // 1. Exchanges Google tokens for Cloud JWT
        let t1 = ensure_cloud_access_token_with_urls(&db, &cloud_url, &google_tok_url, false)
            .await
            .unwrap();
        assert_eq!(t1, "cloud.jwt.v1");
        assert_eq!(google_calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 2. Cached Cloud JWT (>60s left) returns without network call
        let t1_cached =
            ensure_cloud_access_token_with_urls(&db, &cloud_url, &google_tok_url, false)
                .await
                .unwrap();
        assert_eq!(t1_cached, "cloud.jwt.v1");
        assert_eq!(google_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(pkce_calls.load(std::sync::atomic::Ordering::SeqCst), 0);

        // 3. Expired Cloud JWT uses /v1/auth/pkce/token refresh rotation
        let mut stored = load_stored_tokens(&db).unwrap().unwrap();
        stored.cloud_expires_at = Some(Utc::now().timestamp() + 10);
        save_stored_tokens(&db, &stored).unwrap();

        let t2 = ensure_cloud_access_token_with_urls(&db, &cloud_url, &google_tok_url, false)
            .await
            .unwrap();
        assert_eq!(t2, "cloud.jwt.v2");
        assert_eq!(pkce_calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        // 4. Refresh Google tokens directly (with and without id_token in response)
        let refreshed_g = refresh_google_tokens_with_url(&db, &google_tok_url)
            .await
            .unwrap();
        assert_eq!(refreshed_g.access_token, "ya29.refreshed_google");
        assert_eq!(refreshed_g.id_token.as_deref(), Some("eyJ.refreshed_id_token"));

        let refreshed_no_id = refresh_google_tokens_with_url(&db, &google_tok_url)
            .await
            .unwrap();
        assert_eq!(refreshed_no_id.access_token, "ya29.refreshed_no_id");
        assert!(
            refreshed_no_id.id_token.is_none(),
            "Stale id_token must be cleared when refresh endpoint omits id_token"
        );

        // 5. Logout clears both Google and Cloud tokens cleanly
        mgr.logout(&db).unwrap();
        assert!(load_stored_tokens(&db).unwrap().is_none());
    }

    #[test]
    fn builds_rfc2104_hmac_and_signed_cloud_proof_headers() {
        // Known RFC 4231 test vector 2: key = "Jefe", data = "what do ya want for nothing?"
        let mac = hmac_sha256_hex(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            mac,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("proof.db")).unwrap();
        save_stored_tokens(
            &db,
            &GoogleTokenBundle {
                access_token: "ya29.ok".into(),
                cloud_access_token: Some("cloud.jwt".into()),
                cloud_device_id: Some("dev_test_123".into()),
                cloud_client_secret: Some("cbs_secret_abc".into()),
                ..Default::default()
            },
        )
        .unwrap();

        let headers = build_cloud_proof_headers(&db, "post", "/v1/ai/chat/completions", br#"{"ok":true}"#);
        assert!(headers
            .get("x-studio-client")
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("gemini-bots-desktop/"));
        assert_eq!(headers.get("x-studio-device").unwrap().to_str().unwrap(), "dev_test_123");
        let ts = headers.get("x-studio-timestamp").unwrap().to_str().unwrap();
        let nonce = headers.get("x-studio-nonce").unwrap().to_str().unwrap();
        let proof = headers.get("x-studio-proof").unwrap().to_str().unwrap();
        assert_eq!(proof.len(), 64);

        let body_sha = hex::encode(Sha256::digest(br#"{"ok":true}"#));
        let canonical = format!(
            "POST\n/v1/ai/chat/completions\n{ts}\n{nonce}\n{body_sha}\n{}\ndev_test_123",
            studio_client_header()
        );
        assert_eq!(proof, hmac_sha256_hex(b"cbs_secret_abc", canonical.as_bytes()));
    }
}
