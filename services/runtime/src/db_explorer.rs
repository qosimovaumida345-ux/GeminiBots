use crate::db::Database;
use crate::security::{dunce_canonicalize, resolve_within_workspace, DpapiSecretStore};
use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use rusqlite::{params, types::ValueRef, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_postgres::NoTls;
use tokio_postgres_rustls::MakeRustlsConnect;
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedDbConnection {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub workspace_root: Option<String>,
    pub masked_url: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredDbCandidate {
    pub name: String,
    pub kind: String,
    pub source: String,
    pub path_or_masked_url: String,
    pub raw_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DbColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DbTableInfo {
    pub name: String,
    pub schema: String,
    pub row_count: Option<i64>,
    pub columns: Vec<DbColumnInfo>,
}

pub fn mask_db_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(mut u) = url::Url::parse(trimmed) {
        if u.password().is_some() {
            let _ = u.set_password(Some("***"));
        }
        return u.to_string();
    }
    if let Ok(re) = regex::Regex::new(r"(?i)(\bpassword\s*=\s*)([^\s']+|\'[^\']*\')") {
        return re.replace_all(trimmed, "${1}***").into_owned();
    }
    trimmed.to_string()
}

pub fn infer_db_kind(url_or_path: &str, explicit: Option<&str>) -> String {
    if let Some(k) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return k.to_ascii_lowercase();
    }
    let l = url_or_path.trim().to_ascii_lowercase();
    if l.starts_with("postgres://") || l.starts_with("postgresql://") {
        "postgres".to_string()
    } else {
        "sqlite".to_string()
    }
}

pub fn list_db_connections(
    db: &Database,
    workspace_root: Option<&str>,
) -> Result<(Vec<SavedDbConnection>, Vec<DiscoveredDbCandidate>)> {
    let saved = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let mut stmt = conn.prepare(
            "SELECT id, name, kind, workspace_root, masked_url, created_at, updated_at
             FROM db_connections
             ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(SavedDbConnection {
                id: r.get(0)?,
                name: r.get(1)?,
                kind: r.get(2)?,
                workspace_root: r.get(3)?,
                masked_url: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        })?;
        rows.filter_map(Result::ok).collect::<Vec<_>>()
    };

    let discovered = workspace_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|ws| discover_workspace_databases(Path::new(ws)))
        .unwrap_or_default();

    Ok((saved, discovered))
}

pub fn discover_workspace_databases(workspace_root: &Path) -> Vec<DiscoveredDbCandidate> {
    let mut out = Vec::new();
    let Ok(can_ws) = dunce_canonicalize(workspace_root) else {
        return out;
    };

    for entry in WalkDir::new(&can_ws)
        .max_depth(4)
        .into_iter()
        .filter_entry(|e| {
            let n = e.file_name().to_string_lossy();
            !matches!(
                n.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | ".next"
            )
        })
        .filter_map(Result::ok)
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let p = entry.path();
        let ext = p
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(ext.as_str(), "db" | "sqlite" | "sqlite3") {
            let rel = p
                .strip_prefix(&can_ws)
                .unwrap_or(p)
                .to_string_lossy()
                .replace('\\', "/");
            let name = p
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| rel.clone());
            out.push(DiscoveredDbCandidate {
                name,
                kind: "sqlite".into(),
                source: "workspace_file".into(),
                path_or_masked_url: rel.clone(),
                raw_ref: Some(p.to_string_lossy().to_string()),
            });
        }
    }

    for env_name in [".env", ".env.local", ".env.development"] {
        let ep = can_ws.join(env_name);
        if !ep.is_file() {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(&ep) {
            for line in raw.lines() {
                let t = line.trim();
                if t.is_empty() || t.starts_with('#') {
                    continue;
                }
                if let Some((k, v)) = t.split_once('=') {
                    let key = k.trim().to_ascii_uppercase();
                    if key == "DATABASE_URL" || key.ends_with("_DATABASE_URL") {
                        let val = v.trim().trim_matches('"').trim_matches('\'');
                        if !val.is_empty() {
                            let kind = infer_db_kind(val, None);
                            out.push(DiscoveredDbCandidate {
                                name: format!("{env_name}:{key}"),
                                kind,
                                source: env_name.into(),
                                path_or_masked_url: mask_db_url(val),
                                raw_ref: None, // Keep password out of unrequested discovery payloads
                            });
                        }
                    }
                }
            }
        }
    }

    out
}

pub fn create_db_connection(
    db: &Database,
    name: &str,
    kind: Option<&str>,
    url: &str,
    workspace_root: Option<&str>,
) -> Result<SavedDbConnection> {
    let clean_name = name.trim();
    let clean_url = url.trim();
    if clean_name.is_empty() || clean_url.is_empty() {
        return Err(anyhow!("Connection name and url are required"));
    }
    let resolved_kind = infer_db_kind(clean_url, kind);
    if !matches!(resolved_kind.as_str(), "sqlite" | "postgres") {
        return Err(anyhow!("Unsupported db kind '{resolved_kind}' (expected sqlite or postgres)"));
    }
    let enc = DpapiSecretStore::protect(clean_url)?;
    let masked = mask_db_url(clean_url);
    let now = Utc::now().to_rfc3339();
    let id = format!("dbc_{}", uuid::Uuid::new_v4().simple());
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO db_connections(id, name, kind, workspace_root, encrypted_url, masked_url, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?7)",
        params![id, clean_name, resolved_kind, workspace_root, enc, masked, now],
    )?;
    Ok(SavedDbConnection {
        id,
        name: clean_name.to_string(),
        kind: resolved_kind,
        workspace_root: workspace_root.map(String::from),
        masked_url: masked,
        created_at: now.clone(),
        updated_at: now,
    })
}

pub fn delete_db_connection(db: &Database, id: &str) -> Result<bool> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let changed = conn.execute("DELETE FROM db_connections WHERE id = ?1", params![id])?;
    Ok(changed > 0)
}

fn resolve_connection_target(
    db: &Database,
    connection_id: Option<&str>,
    url: Option<&str>,
    kind: Option<&str>,
    workspace_root: Option<&str>,
) -> Result<(String, String)> {
    if let Some(cid) = connection_id.map(str::trim).filter(|s| !s.is_empty()) {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let (db_kind, enc_url, saved_ws): (String, String, Option<String>) = conn
            .query_row(
                "SELECT kind, encrypted_url, workspace_root FROM db_connections WHERE id = ?1",
                params![cid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .context("Saved DB connection not found")?;
        let raw_url = DpapiSecretStore::unprotect(&enc_url)?;
        let ws = workspace_root.or(saved_ws.as_deref());
        if db_kind == "sqlite" {
            return Ok((db_kind, resolve_sqlite_target(&raw_url, ws)?));
        }
        return Ok((db_kind, raw_url));
    }

    if let Some(raw_u) = url.map(str::trim).filter(|s| !s.is_empty()) {
        let inferred = infer_db_kind(raw_u, kind);
        if inferred == "sqlite" {
            return Ok((inferred, resolve_sqlite_target(raw_u, workspace_root)?));
        }
        return Ok((inferred, raw_u.to_string()));
    }

    // Try auto-reading DATABASE_URL from .env if workspace_root is given
    if let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        let env_p = Path::new(ws).join(".env");
        if env_p.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&env_p) {
                for line in raw.lines() {
                    if let Some((k, v)) = line.trim().split_once('=') {
                        if k.trim().eq_ignore_ascii_case("DATABASE_URL") {
                            let val = v.trim().trim_matches('"').trim_matches('\'');
                            let inferred = infer_db_kind(val, kind);
                            if inferred == "sqlite" {
                                return Ok((inferred, resolve_sqlite_target(val, Some(ws))?));
                            }
                            return Ok((inferred, val.to_string()));
                        }
                    }
                }
            }
        }
    }

    Err(anyhow!("Either connection_id or url is required"))
}

fn resolve_sqlite_target(raw: &str, workspace_root: Option<&str>) -> Result<String> {
    let cleaned = raw
        .trim()
        .strip_prefix("sqlite:///")
        .or_else(|| raw.trim().strip_prefix("sqlite://"))
        .or_else(|| raw.trim().strip_prefix("file:"))
        .unwrap_or(raw.trim());
    let p = Path::new(cleaned);
    let abs: PathBuf = if p.is_absolute() {
        p.to_path_buf()
    } else if let Some(ws) = workspace_root.map(str::trim).filter(|s| !s.is_empty()) {
        resolve_within_workspace(Path::new(ws), cleaned)?
    } else {
        return Err(anyhow!("Relative SQLite path requires workspace_root"));
    };
    if !abs.exists() {
        return Err(anyhow!("SQLite database file not found: {}", abs.display()));
    }
    Ok(abs.to_string_lossy().to_string())
}

pub fn validate_sql_identifier(ident: &str) -> Result<String> {
    let trimmed = ident.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(anyhow!("Invalid table identifier"));
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    if parts.len() > 2 {
        return Err(anyhow!("Invalid table identifier '{trimmed}'"));
    }
    for p in &parts {
        if p.is_empty()
            || !p
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
            || p.chars().next().is_some_and(|c| c.is_ascii_digit())
        {
            return Err(anyhow!("Unsafe SQL identifier '{trimmed}'"));
        }
    }
    Ok(parts
        .into_iter()
        .map(|p| format!("\"{p}\""))
        .collect::<Vec<_>>()
        .join("."))
}

pub fn is_readonly_sql(sql: &str) -> bool {
    // Strip -- comments, /* */ comments, and single-quoted strings
    let mut cleaned = String::with_capacity(sql.len());
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            cleaned.push(' ');
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            cleaned.push(' ');
            continue;
        }
        if bytes[i] == b'\'' {
            cleaned.push(' ');
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\'' {
                    if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        cleaned.push(bytes[i] as char);
        i += 1;
    }

    let trimmed = cleaned.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() || trimmed.contains(';') {
        return false; // Empty or multi-statement SQL is never treated as read-only
    }
    let upper = trimmed.to_ascii_uppercase();
    let first_word = upper.split_whitespace().next().unwrap_or("");
    if matches!(first_word, "SELECT" | "SHOW") {
        return true;
    }
    if first_word == "EXPLAIN" {
        for forbidden in [
            "ANALYZE", "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "TRUNCATE",
            "REPLACE", "MERGE", "GRANT", "REVOKE", "CALL", "DO", "COPY",
        ] {
            if upper
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|w| w == forbidden)
            {
                return false;
            }
        }
        return true;
    }
    if first_word == "PRAGMA" {
        if upper.contains('=') {
            return false;
        }
        let rest = upper["PRAGMA".len()..].trim();
        let head = rest
            .split(|c: char| c == '(' || c.is_whitespace())
            .next()
            .unwrap_or("");
        let pragma_name = head.rsplit('.').next().unwrap_or("");
        if matches!(
            pragma_name,
            "TABLE_INFO"
                | "TABLE_XINFO"
                | "TABLE_LIST"
                | "INDEX_LIST"
                | "INDEX_INFO"
                | "INDEX_XINFO"
                | "FOREIGN_KEY_LIST"
                | "INTEGRITY_CHECK"
                | "QUICK_CHECK"
                | "FOREIGN_KEY_CHECK"
        ) {
            return true;
        }
        let has_args_or_parens = rest.len() > head.len();
        return !has_args_or_parens
            && matches!(
                pragma_name,
                "DATABASE_LIST"
                    | "COMPILE_OPTIONS"
                    | "COLLATION_LIST"
                    | "FUNCTION_LIST"
                    | "MODULE_LIST"
                    | "PRAGMA_LIST"
                    | "ENCODING"
                    | "PAGE_SIZE"
                    | "PAGE_COUNT"
                    | "FREELIST_COUNT"
                    | "SCHEMA_VERSION"
                    | "USER_VERSION"
                    | "DATA_VERSION"
            );
    }
    if first_word == "WITH" {
        for forbidden in ["INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "TRUNCATE", "REPLACE", "MERGE", "CALL", "DO"] {
            if upper.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').any(|w| w == forbidden) {
                return false;
            }
        }
        return true;
    }
    false
}

fn sqlite_val_to_json(val: ValueRef<'_>) -> Value {
    match val {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(b) => json!(String::from_utf8_lossy(b).into_owned()),
        ValueRef::Blob(b) => json!(format!("<blob {} bytes>", b.len())),
    }
}

fn build_rustls_connector() -> Result<MakeRustlsConnect> {
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .context("Failed to configure TLS versions")?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(MakeRustlsConnect::new(config))
}

async fn connect_postgres(url: &str) -> Result<tokio_postgres::Client> {
    let lower = url.to_ascii_lowercase();
    let wants_no_tls = lower.contains("sslmode=disable")
        || lower.contains("@127.0.0.1")
        || lower.contains("@localhost");
    if wants_no_tls && !lower.contains("sslmode=require") {
        let (client, connection) = tokio_postgres::connect(url, NoTls)
            .await
            .context("Postgres connection failed")?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(client)
    } else {
        let connector = build_rustls_connector()?;
        let (client, connection) = tokio_postgres::connect(url, connector)
            .await
            .context("Postgres TLS connection failed")?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(client)
    }
}

pub async fn list_tables(
    db: &Database,
    connection_id: Option<&str>,
    url: Option<&str>,
    kind: Option<&str>,
    workspace_root: Option<&str>,
) -> Result<Vec<DbTableInfo>> {
    let (db_kind, target) = resolve_connection_target(db, connection_id, url, kind, workspace_root)?;
    if db_kind == "sqlite" {
        return tokio::task::spawn_blocking(move || sqlite_list_tables(&target))
            .await
            .map_err(|e| anyhow!("SQLite task error: {e}"))?;
    }

    let client = connect_postgres(&target).await?;
    let rows = client
        .query(
            "SELECT table_schema, table_name
             FROM information_schema.tables
             WHERE table_type = 'BASE TABLE'
               AND table_schema NOT IN ('pg_catalog', 'information_schema')
             ORDER BY table_schema, table_name
             LIMIT 200",
            &[],
        )
        .await?;

    let mut tables = Vec::new();
    for r in rows {
        let schema: String = r.get(0);
        let name: String = r.get(1);
        let col_rows = client
            .query(
                "SELECT column_name, data_type, is_nullable
                 FROM information_schema.columns
                 WHERE table_schema = $1 AND table_name = $2
                 ORDER BY ordinal_position",
                &[&schema, &name],
            )
            .await
            .unwrap_or_default();
        let columns = col_rows
            .into_iter()
            .map(|c| DbColumnInfo {
                name: c.get(0),
                data_type: c.get(1),
                nullable: c.get::<_, String>(2).eq_ignore_ascii_case("YES"),
                primary_key: false,
            })
            .collect();
        tables.push(DbTableInfo {
            name,
            schema,
            row_count: None,
            columns,
        });
    }
    Ok(tables)
}

fn sqlite_list_tables(path: &str) -> Result<Vec<DbTableInfo>> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )?;
    let names: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .filter_map(Result::ok)
        .collect();

    let mut tables = Vec::new();
    for name in names {
        let quoted = validate_sql_identifier(&name)?;
        let row_count = conn
            .query_row(&format!("SELECT COUNT(*) FROM {quoted}"), [], |r| r.get::<_, i64>(0))
            .ok();
        let mut cstmt = conn.prepare(&format!("PRAGMA table_info({quoted})"))?;
        let columns: Vec<DbColumnInfo> = cstmt
            .query_map([], |r| {
                Ok(DbColumnInfo {
                    name: r.get(1)?,
                    data_type: r.get::<_, String>(2).unwrap_or_default(),
                    nullable: r.get::<_, i64>(3).unwrap_or(0) == 0,
                    primary_key: r.get::<_, i64>(5).unwrap_or(0) > 0,
                })
            })?
            .filter_map(Result::ok)
            .collect();
        tables.push(DbTableInfo {
            name,
            schema: "main".into(),
            row_count,
            columns,
        });
    }
    Ok(tables)
}

pub async fn fetch_table_rows(
    db: &Database,
    connection_id: Option<&str>,
    url: Option<&str>,
    kind: Option<&str>,
    workspace_root: Option<&str>,
    table: &str,
    limit: usize,
    offset: usize,
) -> Result<Value> {
    let quoted_table = validate_sql_identifier(table)?;
    let cap = limit.clamp(1, 500) as i64;
    let off = offset as i64;
    let (db_kind, target) = resolve_connection_target(db, connection_id, url, kind, workspace_root)?;

    if db_kind == "sqlite" {
        let table_owned = table.to_string();
        return tokio::task::spawn_blocking(move || {
            let conn = Connection::open_with_flags(&target, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            let total_count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {quoted_table}"), [], |r| r.get(0))
                .unwrap_or(0);
            let mut stmt =
                conn.prepare(&format!("SELECT * FROM {quoted_table} LIMIT ?1 OFFSET ?2"))?;
            let col_names: Vec<String> = stmt.column_names().iter().map(|s| (*s).to_string()).collect();
            let col_count = col_names.len();
            let mapped = stmt.query_map(params![cap, off], |row| {
                let mut obj = serde_json::Map::new();
                for idx in 0..col_count {
                    let v = row
                        .get_ref(idx)
                        .map(sqlite_val_to_json)
                        .unwrap_or(Value::Null);
                    obj.insert(col_names[idx].clone(), v);
                }
                Ok(Value::Object(obj))
            })?;
            let rows: Vec<Value> = mapped.filter_map(Result::ok).collect();
            Ok(json!({
                "table": table_owned,
                "columns": col_names,
                "rows": rows,
                "total_count": total_count,
                "limit": cap,
                "offset": off,
            }))
        })
        .await
        .map_err(|e| anyhow!("SQLite task error: {e}"))?;
    }

    let client = connect_postgres(&target).await?;
    let cnt_row = client
        .query_one(&format!("SELECT COUNT(*) FROM {quoted_table}"), &[])
        .await?;
    let total_count: i64 = cnt_row.get(0);
    let pg_rows = client
        .query(
            &format!("SELECT row_to_json(t)::text FROM (SELECT * FROM {quoted_table} LIMIT $1 OFFSET $2) t"),
            &[&cap, &off],
        )
        .await?;
    let mut rows = Vec::new();
    let mut columns: Vec<String> = Vec::new();
    for r in pg_rows {
        let raw_json: String = r.get(0);
        if let Ok(v) = serde_json::from_str::<Value>(&raw_json) {
            if columns.is_empty() {
                if let Some(obj) = v.as_object() {
                    columns = obj.keys().cloned().collect();
                }
            }
            rows.push(v);
        }
    }
    Ok(json!({
        "table": table,
        "columns": columns,
        "rows": rows,
        "total_count": total_count,
        "limit": cap,
        "offset": off,
    }))
}

pub async fn execute_sql_query(
    db: &Database,
    connection_id: Option<&str>,
    url: Option<&str>,
    kind: Option<&str>,
    workspace_root: Option<&str>,
    sql: &str,
    confirmed: bool,
) -> Result<Value> {
    let read_only = is_readonly_sql(sql);
    if !read_only && !confirmed {
        return Err(anyhow!(
            "CONFIRMATION_REQUIRED: Mutating or multi-statement SQL queries require confirmed: true"
        ));
    }

    let (db_kind, target) = resolve_connection_target(db, connection_id, url, kind, workspace_root)?;
    let sql_owned = sql.trim().to_string();

    if db_kind == "sqlite" {
        return tokio::task::spawn_blocking(move || {
            let flags = if read_only {
                OpenFlags::SQLITE_OPEN_READ_ONLY
            } else {
                OpenFlags::SQLITE_OPEN_READ_WRITE
            };
            let conn = Connection::open_with_flags(&target, flags)?;
            if read_only {
                let mut stmt = conn.prepare(&sql_owned)?;
                let col_names: Vec<String> =
                    stmt.column_names().iter().map(|s| (*s).to_string()).collect();
                let col_count = col_names.len();
                let mapped = stmt.query_map([], |row| {
                    let mut obj = serde_json::Map::new();
                    for idx in 0..col_count {
                        let v = row
                            .get_ref(idx)
                            .map(sqlite_val_to_json)
                            .unwrap_or(Value::Null);
                        obj.insert(col_names[idx].clone(), v);
                    }
                    Ok(Value::Object(obj))
                })?;
                let rows: Vec<Value> = mapped.filter_map(Result::ok).take(500).collect();
                Ok(json!({
                    "read_only": true,
                    "columns": col_names,
                    "rows": rows,
                    "rows_affected": 0,
                }))
            } else if sql_owned.trim_end_matches(';').contains(';') {
                let before_changes = conn.total_changes();
                conn.execute_batch(&sql_owned)?;
                let affected = conn.total_changes().saturating_sub(before_changes);
                Ok(json!({
                    "read_only": false,
                    "columns": [],
                    "rows": [],
                    "rows_affected": affected,
                }))
            } else {
                let affected = conn.execute(&sql_owned, [])?;
                Ok(json!({
                    "read_only": false,
                    "columns": [],
                    "rows": [],
                    "rows_affected": affected,
                }))
            }
        })
        .await
        .map_err(|e| anyhow!("SQLite query error: {e}"))?;
    }

    let client = connect_postgres(&target).await?;
    if read_only {
        let first_word = sql_owned
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_uppercase();
        let _ = client.batch_execute("BEGIN READ ONLY").await;
        let query_res = if matches!(first_word.as_str(), "SHOW" | "EXPLAIN") {
            let msgs = client.simple_query(sql_owned.trim_end_matches(';')).await;
            let _ = client.batch_execute("ROLLBACK").await;
            let msgs = msgs?;
            let mut columns: Vec<String> = Vec::new();
            let mut rows: Vec<Value> = Vec::new();
            for m in msgs {
                if let tokio_postgres::SimpleQueryMessage::Row(r) = m {
                    if columns.is_empty() {
                        columns = r.columns().iter().map(|c| c.name().to_string()).collect();
                    }
                    let mut obj = serde_json::Map::new();
                    for (idx, cname) in columns.iter().enumerate() {
                        let val = r.get(idx).map(|s| json!(s)).unwrap_or(Value::Null);
                        obj.insert(cname.clone(), val);
                    }
                    rows.push(Value::Object(obj));
                    if rows.len() >= 500 {
                        break;
                    }
                }
            }
            json!({
                "read_only": true,
                "columns": columns,
                "rows": rows,
                "rows_affected": 0,
            })
        } else {
            let wrapped = format!(
                "SELECT row_to_json(q)::text FROM ({}) q LIMIT 500",
                sql_owned.trim_end_matches(';')
            );
            let pg_rows_res = client.query(&wrapped, &[]).await;
            let _ = client.batch_execute("ROLLBACK").await;
            let pg_rows = pg_rows_res?;
            let mut rows = Vec::new();
            let mut columns = Vec::new();
            for r in pg_rows {
                let raw_json: String = r.get(0);
                if let Ok(v) = serde_json::from_str::<Value>(&raw_json) {
                    if columns.is_empty() {
                        if let Some(obj) = v.as_object() {
                            columns = obj.keys().cloned().collect();
                        }
                    }
                    rows.push(v);
                }
            }
            json!({
                "read_only": true,
                "columns": columns,
                "rows": rows,
                "rows_affected": 0,
            })
        };
        Ok(query_res)
    } else {
        let affected = if sql_owned.trim_end_matches(';').contains(';') {
            client.batch_execute(&sql_owned).await?;
            0
        } else {
            client.execute(&sql_owned, &[]).await?
        };
        Ok(json!({
            "read_only": false,
            "columns": [],
            "rows": [],
            "rows_affected": affected,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn sqlite_discovery_dpapi_connections_and_write_guard_work() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let ws = dir.path().join("app");
        std::fs::create_dir_all(&ws).unwrap();

        let sample_db = ws.join("sample.sqlite");
        {
            let conn = Connection::open(&sample_db).unwrap();
            conn.execute("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)", [])
                .unwrap();
            conn.execute("INSERT INTO users(id, name) VALUES (1, 'Kai')", [])
                .unwrap();
        }
        std::fs::write(
            ws.join(".env"),
            "DATABASE_URL=postgres://admin:TopSecret123@db.local:5432/prod\n",
        )
        .unwrap();

        let (saved_0, discovered) = list_db_connections(&db, Some(&ws.to_string_lossy())).unwrap();
        assert!(saved_0.is_empty());
        assert!(discovered.iter().any(|d| d.name == "sample.sqlite" && d.kind == "sqlite"));
        let env_cand = discovered.iter().find(|d| d.source == ".env").unwrap();
        assert!(!env_cand.path_or_masked_url.contains("TopSecret123"));

        let created = create_db_connection(
            &db,
            "Sample SQLite",
            Some("sqlite"),
            "sample.sqlite",
            Some(&ws.to_string_lossy()),
        )
        .unwrap();

        let tables = list_tables(&db, Some(&created.id), None, None, Some(&ws.to_string_lossy()))
            .await
            .unwrap();
        assert_eq!(tables[0].name, "users");
        assert_eq!(tables[0].row_count, Some(1));

        let rows = fetch_table_rows(
            &db,
            Some(&created.id),
            None,
            None,
            Some(&ws.to_string_lossy()),
            "users",
            20,
            0,
        )
        .await
        .unwrap();
        assert_eq!(rows["rows"][0]["name"], "Kai");

        assert!(is_readonly_sql("SELECT * FROM users"));
        assert!(is_readonly_sql("EXPLAIN SELECT * FROM users"));
        assert!(!is_readonly_sql("EXPLAIN ANALYZE DELETE FROM users"));
        assert!(!is_readonly_sql("SELECT 1; DROP TABLE users;"));
        assert!(!is_readonly_sql("DELETE FROM users WHERE id = 1"));
        assert!(!is_readonly_sql("PRAGMA writable_schema = ON"));
        assert!(!is_readonly_sql("PRAGMA wal_checkpoint(TRUNCATE)"));
        assert!(!is_readonly_sql("PRAGMA optimize"));
        assert!(!is_readonly_sql("PRAGMA shrink_memory"));
        assert!(!is_readonly_sql("PRAGMA user_version = 99"));
        assert!(!is_readonly_sql("PRAGMA user_version(99)"));
        assert!(!is_readonly_sql("PRAGMA user_version (99)"));
        assert!(!is_readonly_sql("PRAGMA schema_version(99)"));
        assert!(!is_readonly_sql("PRAGMA page_size(8192)"));
        assert!(!is_readonly_sql("PRAGMA main.user_version(99)"));
        assert!(is_readonly_sql("PRAGMA user_version"));
        assert!(is_readonly_sql("PRAGMA table_info(users)"));
        assert!(is_readonly_sql("PRAGMA table_info(items)"));
        assert!(is_readonly_sql("PRAGMA main.table_info(items)"));
        assert!(is_readonly_sql("PRAGMA main.table_info('users')"));
        assert!(is_readonly_sql("PRAGMA database_list"));
        assert!(!mask_db_url("host=localhost dbname=prod password=MySecret99").contains("MySecret99"));

        let blocked = execute_sql_query(
            &db,
            Some(&created.id),
            None,
            None,
            Some(&ws.to_string_lossy()),
            "INSERT INTO users(id, name) VALUES (2, 'Smith')",
            false,
        )
        .await;
        assert!(blocked.is_err());

        let allowed = execute_sql_query(
            &db,
            Some(&created.id),
            None,
            None,
            Some(&ws.to_string_lossy()),
            "INSERT INTO users(id, name) VALUES (2, 'Smith')",
            true,
        )
        .await
        .unwrap();
        assert_eq!(allowed["rows_affected"], 1);
    }
}
