use anyhow::{anyhow, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

/// Encrypts and decrypts user secrets locally via Windows DPAPI (`CryptProtectData` / `CryptUnprotectData`).
pub struct DpapiSecretStore;

impl DpapiSecretStore {
    #[cfg(windows)]
    pub fn protect(plaintext: &str) -> Result<String> {
        use std::ptr;
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let bytes = plaintext.as_bytes();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            return Err(anyhow!("DPAPI CryptProtectData xatosi"));
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
        let encoded = B64.encode(slice);
        unsafe {
            LocalFree(out_blob.pbData as *mut core::ffi::c_void);
        }
        Ok(format!("dpapi:v1:{encoded}"))
    }

    #[cfg(not(windows))]
    pub fn protect(plaintext: &str) -> Result<String> {
        let encoded = B64.encode(plaintext.as_bytes());
        Ok(format!("plain:v1:{encoded}"))
    }

    #[cfg(windows)]
    pub fn unprotect(ciphertext: &str) -> Result<String> {
        use std::ptr;
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        let payload = ciphertext
            .strip_prefix("dpapi:v1:")
            .ok_or_else(|| anyhow!("Noto'g'ri DPAPI shifr formati"))?;
        let raw = B64.decode(payload).context("Base64 decode xatosi")?;
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: raw.len() as u32,
            pbData: raw.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            return Err(anyhow!("DPAPI CryptUnprotectData xatosi"));
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
        let result = String::from_utf8(slice.to_vec()).context("UTF-8 decode xatosi")?;
        unsafe {
            LocalFree(out_blob.pbData as *mut core::ffi::c_void);
        }
        Ok(result)
    }

    #[cfg(not(windows))]
    pub fn unprotect(ciphertext: &str) -> Result<String> {
        let payload = ciphertext
            .strip_prefix("plain:v1:")
            .ok_or_else(|| anyhow!("Noto'g'ri format"))?;
        let raw = B64.decode(payload)?;
        Ok(String::from_utf8(raw)?)
    }

    pub fn mask_secret(secret: &str) -> String {
        if secret.len() <= 8 {
            return "****".to_string();
        }
        format!("{}...{}", &secret[..4], &secret[secret.len() - 4..])
    }
}

/// Scrubs sensitive keys/tokens from diagnostic exports or text traces.
pub fn redact_sensitive_text(input: &str, known_secrets: &[String]) -> String {
    let mut out = input.to_string();
    for secret in known_secrets {
        if secret.len() >= 6 {
            out = out.replace(secret, "[REDACTED_SECRET]");
        }
    }
    let patterns = [
        r"(?i)(nvapi-[A-Za-z0-9_\-]{12,})",
        r"(?i)(sk-or-v1-[A-Za-z0-9]{16,})",
        r"(?i)(sk_live_[A-Za-z0-9]{12,})",
        r"(?i)(sk-[A-Za-z0-9_\-]{16,})",
        r"(ghp_[A-Za-z0-9]{20,})",
        r"(github_pat_[A-Za-z0-9_]{20,})",
        r"(AIza[0-9A-Za-z_\-]{20,})",
        r"(AKIA[0-9A-Z]{16})",
        r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
        r"(?i)(Bearer\s+[A-Za-z0-9._\-]{12,})",
        r"(?i)(Cookie:\s*[^\r\n]+)",
        r"(?i)(Set-Cookie:\s*[^\r\n]+)",
    ];
    for pat in patterns {
        if let Ok(re) = regex::Regex::new(pat) {
            out = re.replace_all(&out, "[REDACTED]").to_string();
        }
    }
    out
}

/// Validates and canonicalizes a path strictly inside `workspace_root`,
/// blocking junction/symlink/UNC/cross-drive escapes even if the target file does not exist yet.
pub fn resolve_within_workspace(workspace_root: &Path, requested: &str) -> Result<PathBuf> {
    if requested.trim().is_empty() {
        return Err(anyhow!("Empty file path is not permitted"));
    }
    if requested.starts_with(r"\\") || requested.starts_with("//") {
        return Err(anyhow!("UNC network paths are not permitted"));
    }

    let canonical_root = dunce_canonicalize(workspace_root)
        .with_context(|| format!("Workspace root not found: {}", workspace_root.display()))?;

    let req_path = Path::new(requested);
    let candidate = if req_path.is_absolute() {
        req_path.to_path_buf()
    } else {
        canonical_root.join(req_path)
    };

    // Walk up until an existing ancestor is found, canonicalize it, then append remaining relative segments.
    let mut existing = candidate.clone();
    let mut missing_tail: Vec<String> = Vec::new();
    while !existing.exists() {
        let name = existing
            .file_name()
            .ok_or_else(|| anyhow!("Path is outside workspace boundaries"))?
            .to_string_lossy()
            .to_string();
        if name == ".." || name == "." {
            return Err(anyhow!("Relative traversal segment is not permitted"));
        }
        missing_tail.push(name);
        existing = existing
            .parent()
            .ok_or_else(|| anyhow!("Path is outside workspace boundaries"))?
            .to_path_buf();
    }

    let canonical_existing = dunce_canonicalize(&existing)
        .with_context(|| format!("Path canonicalization failed: {}", existing.display()))?;
    let mut resolved = canonical_existing;
    for seg in missing_tail.into_iter().rev() {
        if seg == ".." || seg == "." || seg.contains('\0') {
            return Err(anyhow!("Invalid path segment"));
        }
        resolved.push(seg);
    }

    if !is_path_inside_root(&canonical_root, &resolved) {
        return Err(anyhow!(
            "Security boundary: '{}' is outside the selected workspace ('{}')",
            resolved.display(),
            canonical_root.display()
        ));
    }

    Ok(resolved)
}

fn is_path_inside_root(root: &Path, target: &Path) -> bool {
    let root_norm = normalize_for_compare(root);
    let target_norm = normalize_for_compare(target);
    target_norm == root_norm || target_norm.starts_with(&format!("{root_norm}/"))
}

fn normalize_for_compare(p: &Path) -> String {
    let mut parts = Vec::new();
    for comp in p.components() {
        match comp {
            Component::Prefix(pre) => {
                let s = pre.as_os_str().to_string_lossy().replace(r"\\?\", "");
                parts.push(s.to_ascii_lowercase());
            }
            Component::RootDir => {}
            Component::Normal(n) => {
                let s = n.to_string_lossy();
                #[cfg(windows)]
                parts.push(s.to_lowercase());
                #[cfg(not(windows))]
                parts.push(s.to_string());
            }
            _ => {}
        }
    }
    parts.join("/")
}

pub fn dunce_canonicalize(p: &Path) -> std::io::Result<PathBuf> {
    let c = std::fs::canonicalize(p)?;
    let s = c.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
        Ok(PathBuf::from(format!(r"\\{stripped}")))
    } else if let Some(stripped) = s.strip_prefix(r"\\?\") {
        Ok(PathBuf::from(stripped))
    } else {
        Ok(c)
    }
}

/// Builds a scrubbed environment variable map for subprocesses so app/provider/billing keys never leak.
pub fn scrub_child_env(extra_allowed: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let safe_keys = [
        "PATH",
        "Path",
        "SYSTEMROOT",
        "SystemRoot",
        "COMSPEC",
        "ComSpec",
        "WINDIR",
        "windir",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOME",
        "HOMEDRIVE",
        "HOMEPATH",
        "PATHEXT",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "CommonProgramFiles",
        "LOCALAPPDATA",
        "APPDATA",
        "SYSTEMDRIVE",
        "SystemDrive",
        "ProgramData",
        "PSModulePath",
        "NUMBER_OF_PROCESSORS",
        "OS",
        "PROCESSOR_ARCHITECTURE",
        "LANG",
        "LC_ALL",
    ];
    let mut out = BTreeMap::new();
    for key in safe_keys {
        if out.keys().any(|existing: &String| existing.eq_ignore_ascii_case(key)) {
            continue;
        }
        if let Ok(val) = std::env::var(key) {
            out.insert(key.to_string(), val);
        }
    }
    for (k, v) in extra_allowed {
        let upper = k.to_ascii_uppercase();
        if upper.contains("GEMINI_BOTS_")
            || upper.contains("STRIPE_")
            || upper.contains("OPENROUTER_")
            || upper.contains("NVIDIA_")
            || upper.contains("NVAPI_")
            || upper.contains("DATABASE_URL")
        {
            continue;
        }
        let existing_keys: Vec<String> = out
            .keys()
            .filter(|existing| existing.eq_ignore_ascii_case(k))
            .cloned()
            .collect();
        for existing in existing_keys {
            out.remove(&existing);
        }
        out.insert(k.clone(), v.clone());
    }
    out
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn sha256_file(path: &Path) -> Result<Option<String>> {
    if !path.exists() {
        return Ok(None);
    }
    let data = std::fs::read(path)?;
    Ok(Some(sha256_bytes(&data)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn dpapi_roundtrip_and_masking() {
        let sample = "sk-test-1234567890abcdef";
        let enc = DpapiSecretStore::protect(sample).expect("protect");
        assert_ne!(enc, sample);
        let dec = DpapiSecretStore::unprotect(&enc).expect("unprotect");
        assert_eq!(dec, sample);
        assert_eq!(DpapiSecretStore::mask_secret(sample), "sk-t...cdef");
    }

    #[test]
    fn workspace_path_guard_blocks_escapes_and_allows_unicode() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("O‘zbek loyiha space");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src").join("main.ts"), "console.log(1);").unwrap();

        let ok = resolve_within_workspace(&ws, "src/main.ts").unwrap();
        assert!(ok.ends_with("main.ts"));

        let new_file = resolve_within_workspace(&ws, "src/nested/new.ts").unwrap();
        assert!(new_file.ends_with("new.ts"));

        assert!(resolve_within_workspace(&ws, "../outside.txt").is_err());
        assert!(resolve_within_workspace(&ws, r"\\server\share\secret.txt").is_err());
        assert!(resolve_within_workspace(&ws, r"C:\Windows\System32\drivers\etc\hosts").is_err());
    }

    #[test]
    fn child_env_scrubs_app_secrets() {
        // scrub_child_env only copies explicit safe_keys from process env —
        // GEMINI_BOTS_* is never in safe_keys, so no need to set_var (which is
        // UB when other tests read env concurrently).  We verify the extra_allowed
        // filter rejects STRIPE_SECRET_KEY and passes NODE_ENV through.
        let mut extra = BTreeMap::new();
        extra.insert("NODE_ENV".to_string(), "test".to_string());
        extra.insert("STRIPE_SECRET_KEY".to_string(), "sk_test_123".to_string());
        extra.insert("GEMINI_BOTS_RUNTIME_TOKEN".to_string(), "secret-token-xyz".to_string());
        let env = scrub_child_env(&extra);
        assert!(!env.contains_key("GEMINI_BOTS_RUNTIME_TOKEN"));
        assert!(!env.contains_key("STRIPE_SECRET_KEY"));
        assert_eq!(env.get("NODE_ENV").map(String::as_str), Some("test"));
    }
}
