use std::collections::HashMap;
use std::path::PathBuf;

const DEFAULT_CLOUD_URL: &str = "https://gemini-bots-api.onrender.com";

const BUILD_SECRET_KEYS: &[&str] = &[
    "GEMINI_BOTS_GOOGLE_CLIENT_ID",
    "GEMINI_BOTS_GOOGLE_CLIENT_SECRET",
    "GEMINI_BOTS_CLOUD_URL",
];

fn load_local_env_file() -> HashMap<String, String> {
    let mut map = HashMap::new();
    let manifest_dir = match std::env::var("CARGO_MANIFEST_DIR") {
        Ok(d) => PathBuf::from(d),
        Err(_) => return map,
    };
    let env_path = manifest_dir.join("..").join("..").join(".env.build.local");
    println!("cargo:rerun-if-changed={}", env_path.display());

    let Ok(raw) = std::fs::read_to_string(&env_path) else {
        return map;
    };
    for line in raw.lines() {
        let trimmed = line.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            let key = k.trim().to_string();
            let val = v.trim().trim_matches('"').trim_matches('\'').to_string();
            if !key.is_empty() && !val.is_empty() {
                map.insert(key, val);
            }
        }
    }
    map
}

fn main() {
    println!("cargo:rerun-if-env-changed=GEMINI_BOTS_CLEAN_BUILD");
    if std::env::var_os("GEMINI_BOTS_CLEAN_BUILD").is_some() {
        println!("cargo:rustc-env=GEMINI_BOTS_CLOUD_URL={DEFAULT_CLOUD_URL}");
        return;
    }
    let local_env = load_local_env_file();
    for &key in BUILD_SECRET_KEYS {
        println!("cargo:rerun-if-env-changed={key}");
        let existing = std::env::var(key).ok().filter(|v| !v.trim().is_empty());
        if existing.is_none() {
            if let Some(local_val) = local_env.get(key) {
                println!("cargo:rustc-env={key}={local_val}");
            } else if key == "GEMINI_BOTS_CLOUD_URL" {
                println!("cargo:rustc-env={key}={DEFAULT_CLOUD_URL}");
            }
        }
    }
}
