use crate::db::Database;
use crate::security::DpapiSecretStore;
use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{Duration as ChronoDuration, Utc};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

const DEFAULT_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const DEFAULT_USERINFO_URL: &str = "https://openidconnect.googleapis.com/v1/userinfo";
const BUILTIN_GOOGLE_CLIENT_ID: Option<&str> = option_env!("GEMINI_BOTS_GOOGLE_CLIENT_ID");
const BUILTIN_GOOGLE_CLIENT_SECRET: Option<&str> = option_env!("GEMINI_BOTS_GOOGLE_CLIENT_SECRET");

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleUserProfile {
    pub sub: String,
    pub email: String,
    pub name: String,
    pub picture: Option<String>,
    pub email_verified: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoogleTokenBundle {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<String>,
    pub scope: Option<String>,
}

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
        let tokens_raw = read_global_setting(db, "google_oauth_tokens")?;
        let profile_raw = read_global_setting(db, "google_oauth_profile")?;

        let user: Option<GoogleUserProfile> = profile_raw
            .as_deref()
            .and_then(|s| serde_json::from_str(s).ok());
        let signed_in = user.is_some() && tokens_raw.is_some();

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
        delete_global_setting(db, "google_oauth_tokens")?;
        delete_global_setting(db, "google_oauth_profile")?;
        if let Ok(mut st) = self.state.lock() {
            st.pending = false;
            st.last_error = None;
        }
        self.get_status(db)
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
                let enc_tokens = DpapiSecretStore::protect(&serde_json::to_string(&tokens)?)?;
                write_global_setting(&db, "google_oauth_tokens", &enc_tokens)?;
                write_global_setting(
                    &db,
                    "google_oauth_profile",
                    &serde_json::to_string(&profile)?,
                )?;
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

fn write_global_setting(db: &Database, key: &str, value: &str) -> Result<()> {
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

        // Mock Google OAuth token + userinfo endpoints on localhost
        let app = Router::new()
            .route(
                "/token",
                post(|| async {
                    Json(json!({
                        "access_token": "ya29.mock_access_token_xyz",
                        "refresh_token": "1//0g_mock_refresh_xyz",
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
}
