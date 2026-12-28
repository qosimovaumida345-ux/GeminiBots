use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DeepDiveMemoryTurn {
    pub id: String,
    pub turn_index: i64,
    pub user_text: String,
    pub assistant_text: String,
    pub actions_summary: String,
    pub active_app: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RequestTraceInput {
    pub trace_id: String,
    pub component: String,
    pub requested_model: Option<String>,
    pub effective_model_id: Option<String>,
    pub resolved_provider: Option<String>,
    pub resolved_model: Option<String>,
    pub context_build_ms: u64,
    pub ipc_ms: u64,
    pub routing_ms: u64,
    pub provider_ttft_ms: u64,
    pub total_ms: u64,
    pub failover_count: u32,
    pub retry_count: u32,
    pub prompt_chars: u64,
    pub active_tool_count: u64,
    pub status: String,
    pub error_code: Option<String>,
    pub spans_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequestTraceRow {
    pub id: String,
    pub trace_id: String,
    pub component: String,
    pub requested_model: Option<String>,
    pub effective_model_id: Option<String>,
    pub resolved_provider: Option<String>,
    pub resolved_model: Option<String>,
    pub context_build_ms: u64,
    pub ipc_ms: u64,
    pub routing_ms: u64,
    pub provider_ttft_ms: u64,
    pub total_ms: u64,
    pub failover_count: u32,
    pub retry_count: u32,
    pub prompt_chars: u64,
    pub active_tool_count: u64,
    pub status: String,
    pub error_code: Option<String>,
    pub spans: serde_json::Value,
    pub created_at: String,
}

#[derive(Clone)]
pub struct Database {
    pub path: PathBuf,
    pub conn: Arc<Mutex<Connection>>,
    pub degraded_readonly: bool,
    pub backup_path: Option<PathBuf>,
    pub migration_error: Option<String>,
}

const MIGRATION_V1: &str = r#"
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_version (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    scope TEXT NOT NULL,           -- 'global' | 'workspace:<id>'
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS secrets (
    id TEXT PRIMARY KEY,
    provider_id TEXT NOT NULL,
    encrypted_value TEXT NOT NULL,
    masked_preview TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL UNIQUE,
    has_git INTEGER NOT NULL DEFAULT 0,
    last_opened_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    base_url TEXT NOT NULL,
    status TEXT NOT NULL,
    is_custom INTEGER NOT NULL DEFAULT 0,
    requires_key INTEGER NOT NULL DEFAULT 1,
    default_model TEXT,
    azure_deployment TEXT,
    azure_api_version TEXT,
    privacy_note TEXT NOT NULL,
    last_checked_at TEXT
);

CREATE TABLE IF NOT EXISTS model_catalog_cache (
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    is_coding_candidate INTEGER NOT NULL DEFAULT 1,
    historical_only INTEGER NOT NULL DEFAULT 0,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (provider_id, model_id)
);

CREATE TABLE IF NOT EXISTS coding_benchmarks (
    model_id TEXT NOT NULL,
    tier TEXT NOT NULL,
    model_version TEXT NOT NULL,
    eval_date TEXT NOT NULL,
    sample_count INTEGER NOT NULL,
    pass_rate REAL NOT NULL,
    median_ms INTEGER NOT NULL,
    cost_per_solved_usd REAL,
    external_benchmark_note TEXT,
    PRIMARY KEY (model_id, tier)
);

CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    system_prompt TEXT NOT NULL,
    model_policy TEXT NOT NULL,
    preferred_provider_id TEXT,
    preferred_model_id TEXT,
    enabled_skills_json TEXT NOT NULL DEFAULT '[]',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_versions (
    bot_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    system_prompt TEXT NOT NULL,
    model_policy TEXT NOT NULL,
    enabled_skills_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, version),
    FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_id TEXT,
    bot_id TEXT,
    bot_version INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    reasoning_summary TEXT,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    token_estimate INTEGER NOT NULL DEFAULT 0,
    usage_json TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    workspace_root TEXT,
    bot_id TEXT NOT NULL,
    bot_version INTEGER NOT NULL,
    execution_mode TEXT NOT NULL,      -- 'plan_only' | 'execute'
    permission_profile TEXT NOT NULL,  -- 'ask_every_time' | 'auto_approve' | 'full_access'
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    goal TEXT NOT NULL,
    success_criteria TEXT NOT NULL,
    max_cost_usd REAL,
    max_steps INTEGER NOT NULL,
    status TEXT NOT NULL,
    parent_run_id TEXT,
    last_seq INTEGER NOT NULL DEFAULT 0,
    partial_response TEXT NOT NULL DEFAULT '',
    error_message TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT
);

CREATE TABLE IF NOT EXISTS run_events (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    kind TEXT NOT NULL,
    agent_id TEXT,
    tool_call_id TEXT,
    summary TEXT NOT NULL,
    artifact_id TEXT,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (run_id, seq),
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tool_calls (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    args_json TEXT NOT NULL,
    approval_hash TEXT,
    pre_hashes_json TEXT,
    post_hashes_json TEXT,
    external_id TEXT,
    side_effect_state TEXT NOT NULL, -- 'planned' | 'approved' | 'executing' | 'applied' | 'uncertain' | 'reverted' | 'rejected'
    result_summary TEXT,
    artifact_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    approval_hash TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    decision TEXT NOT NULL,          -- 'pending' | 'approved' | 'rejected' | 'stale'
    scope_nonce TEXT NOT NULL,
    decided_at TEXT,
    FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS denied_actions (
    run_id TEXT NOT NULL,
    action_signature TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (run_id, action_signature)
);

CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    run_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    file_path TEXT,
    content_text TEXT,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS compaction_checkpoints (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    checkpoint_json TEXT NOT NULL,
    offloaded_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skills_state (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    source_scope TEXT NOT NULL,      -- 'workspace' | 'global' | 'plugin'
    source_path TEXT NOT NULL,
    version TEXT NOT NULL,
    enabled_for_bots_json TEXT NOT NULL DEFAULT '[]',
    active_winner INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    transport TEXT NOT NULL,         -- 'stdio' | 'streamable_http'
    command_or_url TEXT NOT NULL,
    args_json TEXT NOT NULL DEFAULT '[]',
    env_allowlist_json TEXT NOT NULL DEFAULT '[]',
    secret_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_status TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugins (
    id TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    previous_version TEXT,
    manifest_json TEXT NOT NULL,
    approved_permissions_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    installed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scope TEXT NOT NULL,             -- 'local' | 'cloud'
    workspace_root TEXT,
    bot_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    cron_expr TEXT,
    one_shot_at TEXT,
    timezone TEXT NOT NULL,
    misfire_policy TEXT NOT NULL,    -- 'skip' | 'run_once'
    status TEXT NOT NULL,            -- 'active' | 'paused' | 'completed' | 'canceled'
    next_run_utc TEXT,
    last_run_utc TEXT,
    last_outcome TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_memory (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS run_plans (
    run_id TEXT PRIMARY KEY,
    steps_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_runs (
    id TEXT PRIMARY KEY,
    schedule_id TEXT NOT NULL,
    slot_time_utc TEXT NOT NULL,
    status TEXT NOT NULL,
    outcome_summary TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    UNIQUE (schedule_id, slot_time_utc)
);

CREATE TABLE IF NOT EXISTS browser_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL, -- 'work' | 'personal' | 'custom'
    user_data_dir TEXT NOT NULL,
    last_url TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS http_request_history (
    id TEXT PRIMARY KEY,
    workspace_root TEXT,
    method TEXT NOT NULL,
    url TEXT NOT NULL,
    headers_json TEXT NOT NULL DEFAULT '{}',
    query_json TEXT NOT NULL DEFAULT '{}',
    body_text TEXT,
    status INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    response_headers_json TEXT NOT NULL DEFAULT '{}',
    response_preview TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS db_connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL, -- 'sqlite' | 'postgres'
    workspace_root TEXT,
    encrypted_url TEXT NOT NULL,
    masked_url TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_secrets (
    id TEXT PRIMARY KEY,
    workspace_root TEXT NOT NULL DEFAULT '',
    key_name TEXT NOT NULL,
    encrypted_value TEXT NOT NULL,
    masked_preview TEXT NOT NULL,
    notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_root, key_name)
);

CREATE TABLE IF NOT EXISTS bot_browser_permissions (
    bot_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    permission TEXT NOT NULL CHECK (permission IN ('allow', 'ask', 'deny')),
    granted_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (bot_id, profile_id),
    FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE,
    FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS virtual_browser_permissions (
    actor_id TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    permission TEXT NOT NULL CHECK (permission IN ('allow', 'ask', 'deny')),
    granted_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (actor_id, profile_id),
    FOREIGN KEY (profile_id) REFERENCES browser_profiles(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS service_connectors (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    display_name TEXT NOT NULL,
    auth_mode TEXT NOT NULL,
    status TEXT NOT NULL,
    account_label TEXT,
    account_meta_json TEXT NOT NULL DEFAULT '{}',
    scopes_json TEXT NOT NULL DEFAULT '[]',
    api_base_url TEXT,
    encrypted_credentials TEXT NOT NULL,
    masked_preview TEXT NOT NULL,
    last_checked_at TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connector_workspace_bindings (
    workspace_root TEXT NOT NULL,
    connector_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    target_name TEXT NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_root, connector_id)
);

CREATE TABLE IF NOT EXISTS run_metrics (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    conversation_id TEXT,
    workspace_root TEXT,
    provider_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    reasoning_effort TEXT NOT NULL DEFAULT 'adaptive',
    status TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0.0,
    tokens_per_sec REAL NOT NULL DEFAULT 0.0,
    ttft_ms INTEGER NOT NULL DEFAULT 0,
    thinking_ms INTEGER NOT NULL DEFAULT 0,
    llm_ms INTEGER NOT NULL DEFAULT 0,
    tool_ms INTEGER NOT NULL DEFAULT 0,
    total_ms INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_metrics_created_at ON run_metrics(created_at);
CREATE INDEX IF NOT EXISTS idx_run_metrics_workspace ON run_metrics(workspace_root);
CREATE INDEX IF NOT EXISTS idx_runs_conv_started ON runs(conversation_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at ASC);

CREATE TABLE IF NOT EXISTS workspace_worktrees (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    run_id TEXT,
    workspace_root TEXT NOT NULL,
    worktree_path TEXT NOT NULL UNIQUE,
    branch_name TEXT NOT NULL,
    base_branch TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worktrees_ws_conv ON workspace_worktrees(workspace_root, conversation_id);

CREATE TABLE IF NOT EXISTS workspace_checkpoints (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    workspace_root TEXT NOT NULL,
    storage_dir TEXT NOT NULL,
    file_count INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    manifest_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_workspace ON workspace_checkpoints(workspace_root, created_at);

CREATE TABLE IF NOT EXISTS arena_sessions (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    workspace_root TEXT,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    results_json TEXT NOT NULL DEFAULT '[]',
    winner TEXT,
    applied_at TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_run_links (
    local_run_id TEXT PRIMARY KEY,
    cloud_run_id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL,
    cloud_conversation_id TEXT,
    workspace_root TEXT,
    bot_id TEXT,
    bot_name TEXT,
    last_synced_seq INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'running',
    permission_profile TEXT NOT NULL DEFAULT 'ask_before_write',
    pending_patches_json TEXT NOT NULL DEFAULT '[]',
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cloud_run_links_conv ON cloud_run_links(conversation_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_cloud_run_links_status ON cloud_run_links(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS harness_instincts (
    id TEXT PRIMARY KEY,
    workspace_scope TEXT NOT NULL DEFAULT 'global',
    bot_id TEXT,
    trigger_pattern TEXT NOT NULL,
    lesson TEXT NOT NULL,
    source_kind TEXT NOT NULL DEFAULT 'auto_reflection',
    confidence REAL NOT NULL DEFAULT 0.55,
    evidence_count INTEGER NOT NULL DEFAULT 1,
    positive_count INTEGER NOT NULL DEFAULT 0,
    negative_count INTEGER NOT NULL DEFAULT 0,
    last_run_id TEXT,
    promoted_skill_path TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_harness_instincts_scope ON harness_instincts(workspace_scope, active, confidence DESC);

CREATE TABLE IF NOT EXISTS run_ledgers (
    run_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    workspace_root TEXT,
    goal TEXT NOT NULL DEFAULT '',
    completed_json TEXT NOT NULL DEFAULT '[]',
    in_progress_json TEXT NOT NULL DEFAULT '[]',
    blocked_json TEXT NOT NULL DEFAULT '[]',
    failed_approaches_json TEXT NOT NULL DEFAULT '[]',
    decisions_json TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_ledgers_conv ON run_ledgers(conversation_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS harness_hooks (
    id TEXT PRIMARY KEY,
    workspace_scope TEXT NOT NULL DEFAULT 'global',
    stage TEXT NOT NULL,
    name TEXT NOT NULL,
    tool_pattern TEXT NOT NULL DEFAULT '*',
    command TEXT,
    action TEXT NOT NULL DEFAULT 'warn',
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_harness_hooks_scope ON harness_hooks(workspace_scope, stage, enabled);

CREATE TABLE IF NOT EXISTS message_feedback (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL,
    run_id TEXT,
    bot_id TEXT,
    vote TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_feedback_conv ON message_feedback(conversation_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS code_search_index (
    workspace_scope TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    chunk_id TEXT NOT NULL,
    symbol_name TEXT,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    file_hash TEXT NOT NULL,
    content TEXT NOT NULL,
    tokens_json TEXT NOT NULL,
    vec_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_scope, rel_path, chunk_id)
);
CREATE INDEX IF NOT EXISTS idx_code_search_scope ON code_search_index(workspace_scope, rel_path);

CREATE TABLE IF NOT EXISTS harness_replay_traces (
    run_id TEXT PRIMARY KEY,
    workspace_scope TEXT NOT NULL,
    model_id TEXT NOT NULL,
    status TEXT NOT NULL,
    trace_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_harness_replay_scope ON harness_replay_traces(workspace_scope, created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_artifacts (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    run_id TEXT,
    workspace_scope TEXT NOT NULL DEFAULT 'global',
    artifact_type TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    content_md TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    request_feedback INTEGER NOT NULL DEFAULT 0,
    feedback_note TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ws_artifacts_scope ON workspace_artifacts(workspace_scope, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ws_artifacts_conv ON workspace_artifacts(conversation_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS workspace_knowledge (
    id TEXT PRIMARY KEY,
    workspace_scope TEXT NOT NULL DEFAULT 'global',
    category TEXT NOT NULL DEFAULT 'convention',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    source_run_id TEXT,
    confidence REAL NOT NULL DEFAULT 0.85,
    usage_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(workspace_scope, title)
);
CREATE INDEX IF NOT EXISTS idx_ws_knowledge_scope ON workspace_knowledge(workspace_scope, confidence DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY,
    run_id TEXT,
    workspace_scope TEXT NOT NULL DEFAULT 'global',
    name TEXT NOT NULL,
    language TEXT NOT NULL DEFAULT 'stages',
    status TEXT NOT NULL DEFAULT 'running',
    steps_json TEXT NOT NULL DEFAULT '[]',
    result_json TEXT NOT NULL DEFAULT '{}',
    stdout TEXT NOT NULL DEFAULT '',
    stderr TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_scope ON workflow_runs(workspace_scope, created_at DESC);

CREATE TABLE IF NOT EXISTS ci_watch_sessions (
    id TEXT PRIMARY KEY,
    workspace_scope TEXT NOT NULL DEFAULT 'global',
    repo TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    gh_run_id INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    diagnosis_json TEXT NOT NULL DEFAULT '{}',
    fix_plan_md TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ci_watch_scope ON ci_watch_sessions(workspace_scope, updated_at DESC);

CREATE TABLE IF NOT EXISTS phone_devices (
    id TEXT PRIMARY KEY,
    serial TEXT,
    name TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    android_version TEXT,
    battery_pct INTEGER,
    charging INTEGER NOT NULL DEFAULT 0,
    local_ip TEXT,
    lan_port INTEGER NOT NULL DEFAULT 43219,
    pair_token TEXT NOT NULL DEFAULT '',
    cloud_device_id TEXT,
    companion_installed INTEGER NOT NULL DEFAULT 0,
    companion_version TEXT,
    accessibility_enabled INTEGER NOT NULL DEFAULT 0,
    last_transport TEXT NOT NULL DEFAULT 'usb_adb',
    last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_phone_devices_seen ON phone_devices(last_seen_at DESC);

CREATE TABLE IF NOT EXISTS deepdive_memory (
    id TEXT PRIMARY KEY,
    turn_index INTEGER NOT NULL,
    user_text TEXT NOT NULL,
    assistant_text TEXT NOT NULL DEFAULT '',
    actions_summary TEXT NOT NULL DEFAULT '',
    active_app TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deepdive_memory_created ON deepdive_memory(created_at DESC, turn_index DESC);

CREATE TABLE IF NOT EXISTS request_traces (
    id TEXT PRIMARY KEY,
    trace_id TEXT NOT NULL,
    component TEXT NOT NULL,
    requested_model TEXT,
    effective_model_id TEXT,
    resolved_provider TEXT,
    resolved_model TEXT,
    context_build_ms INTEGER NOT NULL DEFAULT 0,
    ipc_ms INTEGER NOT NULL DEFAULT 0,
    routing_ms INTEGER NOT NULL DEFAULT 0,
    provider_ttft_ms INTEGER NOT NULL DEFAULT 0,
    total_ms INTEGER NOT NULL DEFAULT 0,
    failover_count INTEGER NOT NULL DEFAULT 0,
    retry_count INTEGER NOT NULL DEFAULT 0,
    prompt_chars INTEGER NOT NULL DEFAULT 0,
    active_tool_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    error_code TEXT,
    spans_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_request_traces_created_at ON request_traces(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_traces_trace_id ON request_traces(trace_id);
CREATE INDEX IF NOT EXISTS idx_request_traces_component ON request_traces(component, created_at DESC);
"#;

impl Database {
    pub fn open_with_migrations(db_path: &Path) -> Result<Self> {
        Self::open_internal(db_path, false)
    }

    pub fn open_internal(db_path: &Path, simulate_migration_failure: bool) -> Result<Self> {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let mut backup_path: Option<PathBuf> = None;
        if db_path.exists() {
            let stamp = Utc::now().format("%Y%m%d%H%M%S");
            let bak = db_path.with_file_name(format!(
                "{}.bak.{stamp}",
                db_path
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("studio.db")
            ));
            std::fs::copy(db_path, &bak).context("Failed to create pre-migration database backup")?;
            backup_path = Some(bak);
        }

        let conn = Connection::open(db_path)?;
        conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA journal_size_limit = 16777216;")?;

        if let Err(err) = Self::apply_migrations(&conn, simulate_migration_failure) {
            drop(conn);
            if let Some(bak) = &backup_path {
                let ro_conn = Connection::open_with_flags(
                    bak,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                )?;
                return Ok(Self {
                    path: db_path.to_path_buf(),
                    conn: Arc::new(Mutex::new(ro_conn)),
                    degraded_readonly: true,
                    backup_path: Some(bak.clone()),
                    migration_error: Some(err.to_string()),
                });
            }
            return Err(err);
        }

        let db = Self {
            path: db_path.to_path_buf(),
            conn: Arc::new(Mutex::new(conn)),
            degraded_readonly: false,
            backup_path: backup_path.clone(),
            migration_error: None,
        };
        db.seed_defaults()?;
        Self::prune_old_backups(db_path, 5, backup_path.as_deref());
        if let Ok(conn_guard) = db.conn.lock() {
            Self::prune_old_artifacts(&conn_guard, 400);
        }
        Ok(db)
    }

    /// Prunes ancient artifact payloads while keeping the newest entries and returning free WAL pages.
    fn prune_old_artifacts(conn: &Connection, keep_latest: usize) {
        let keep = i64::try_from(keep_latest).unwrap_or(400);
        let _ = conn.execute(
            "DELETE FROM artifacts
             WHERE id NOT IN (
                 SELECT id FROM artifacts
                 ORDER BY created_at DESC
                 LIMIT ?1
             )",
            rusqlite::params![keep],
        );
        let _ = conn.execute_batch("PRAGMA incremental_vacuum(64);");
    }

    fn prune_old_backups(db_path: &Path, keep_latest: usize, protected: Option<&Path>) {
        let Some(parent) = db_path.parent() else {
            return;
        };
        let db_name = db_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("studio.db");
        let prefix = format!("{db_name}.bak.");
        let Ok(entries) = std::fs::read_dir(parent) else {
            return;
        };
        let mut baks: Vec<(String, PathBuf)> = entries
            .filter_map(|e| e.ok())
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().to_string();
                if name.starts_with(&prefix) && e.path().is_file() {
                    Some((name, e.path()))
                } else {
                    None
                }
            })
            .collect();
        if baks.len() <= keep_latest {
            return;
        }
        baks.sort_by(|a, b| b.0.cmp(&a.0));
        let mut kept = 0usize;
        for (_name, path) in baks {
            let is_protected = protected.is_some_and(|p| p == path.as_path());
            if is_protected || kept < keep_latest {
                kept += 1;
            } else {
                let _ = std::fs::remove_file(&path);
            }
        }
    }

    fn apply_migrations(conn: &Connection, simulate_failure: bool) -> Result<()> {
        conn.execute_batch(MIGRATION_V1)?;
        // Idempotent column upgrades for per-conversation workspace & model scoping
        let conv_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(conversations)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        for col in ["workspace_root", "provider_id", "model_id", "archived_at"] {
            if !conv_cols.iter().any(|c| c == col) {
                let sql = format!("ALTER TABLE conversations ADD COLUMN {col} TEXT");
                conn.execute_batch(&sql)?;
            }
        }
        let msg_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(messages)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        for col in [
            "bot_id",
            "bot_name",
            "worker_reports_json",
            "citations_json",
            "generated_images_json",
        ] {
            if !msg_cols.iter().any(|c| c == col) {
                let sql = format!("ALTER TABLE messages ADD COLUMN {col} TEXT");
                conn.execute_batch(&sql)?;
            }
        }
        let art_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(artifacts)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        for col in ["conversation_id", "message_id"] {
            if !art_cols.iter().any(|c| c == col) {
                let sql = format!("ALTER TABLE artifacts ADD COLUMN {col} TEXT");
                conn.execute_batch(&sql)?;
            }
        }
        let mem_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(project_memory)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        if !mem_cols.iter().any(|c| c == "id") {
            conn.execute_batch("ALTER TABLE project_memory ADD COLUMN id TEXT")?;
        }
        if !mem_cols.iter().any(|c| c == "title") {
            conn.execute_batch("ALTER TABLE project_memory ADD COLUMN title TEXT")?;
        }
        if !mem_cols.iter().any(|c| c == "created_at") {
            conn.execute_batch("ALTER TABLE project_memory ADD COLUMN created_at TEXT")?;
        }
        {
            let mut stmt = conn.prepare("SELECT rowid FROM project_memory WHERE id IS NULL OR id = ''")?;
            let rowids: Vec<i64> = stmt
                .query_map([], |r| r.get::<_, i64>(0))?
                .filter_map(|x| x.ok())
                .collect();
            for rid in rowids {
                let new_id = format!("mem_{}", uuid::Uuid::new_v4().simple());
                conn.execute(
                    "UPDATE project_memory SET id = ?2 WHERE rowid = ?1",
                    params![rid, new_id],
                )?;
            }
        }
        // Idempotent browser_profiles upgrades (R4)
        let bp_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(browser_profiles)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        for (col, def) in [
            ("browser_family", "TEXT"),
            ("profile_directory", "TEXT"),
            ("executable_path", "TEXT"),
            ("account_email", "TEXT"),
            ("avatar_url", "TEXT"),
            ("is_detected", "INTEGER NOT NULL DEFAULT 0"),
            ("last_detected_at", "TEXT"),
        ] {
            if !bp_cols.iter().any(|c| c == col) {
                let sql = format!("ALTER TABLE browser_profiles ADD COLUMN {col} {def}");
                conn.execute_batch(&sql)?;
            }
        }
        conn.execute_batch(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_profiles_dir_sub ON browser_profiles(LOWER(user_data_dir), COALESCE(profile_directory, ''));",
        )?;

        // Idempotent bots.reasoning_effort upgrade (F13)
        let bot_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(bots)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        if !bot_cols.iter().any(|c| c == "reasoning_effort") {
            let _ = conn.execute_batch(
                "ALTER TABLE bots ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'adaptive';",
            );
        }
        if !bot_cols.iter().any(|c| c == "mini_scope") {
            let _ = conn.execute_batch(
                "ALTER TABLE bots ADD COLUMN mini_scope TEXT NOT NULL DEFAULT 'personal';",
            );
        }
        if !bot_cols.iter().any(|c| c == "mini_handle") {
            let _ = conn.execute_batch(
                "ALTER TABLE bots ADD COLUMN mini_handle TEXT NOT NULL DEFAULT '';",
            );
        }
        if !bot_cols.iter().any(|c| c == "standing_responsibilities") {
            let _ = conn.execute_batch(
                "ALTER TABLE bots ADD COLUMN standing_responsibilities TEXT NOT NULL DEFAULT '';",
            );
        }
        if !bot_cols.iter().any(|c| c == "allowed_paths_json") {
            let _ = conn.execute_batch(
                "ALTER TABLE bots ADD COLUMN allowed_paths_json TEXT NOT NULL DEFAULT '[]';",
            );
        }
        let wt_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(workspace_worktrees)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        if !wt_cols.is_empty() && !wt_cols.iter().any(|c| c == "run_id") {
            let _ = conn.execute_batch("ALTER TABLE workspace_worktrees ADD COLUMN run_id TEXT;");
        }
        let crl_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(cloud_run_links)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        if !crl_cols.is_empty() && !crl_cols.iter().any(|c| c == "permission_profile") {
            let _ = conn.execute_batch(
                "ALTER TABLE cloud_run_links ADD COLUMN permission_profile TEXT NOT NULL DEFAULT 'ask_before_write';",
            );
        }
        // Idempotent v1.7.0 run_metrics, runs, and BYOK provider kind upgrades
        let rm_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(run_metrics)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        for (col, def) in [
            ("effective_model_id", "TEXT"),
            ("resolved_provider", "TEXT"),
            ("resolved_model", "TEXT"),
            ("context_build_ms", "INTEGER NOT NULL DEFAULT 0"),
            ("routing_ms", "INTEGER NOT NULL DEFAULT 0"),
            ("failover_count", "INTEGER NOT NULL DEFAULT 0"),
            ("retry_count", "INTEGER NOT NULL DEFAULT 0"),
            ("prompt_chars", "INTEGER NOT NULL DEFAULT 0"),
            ("active_tool_count", "INTEGER NOT NULL DEFAULT 0"),
            ("error_code", "TEXT"),
            ("trace_id", "TEXT"),
        ] {
            if !rm_cols.is_empty() && !rm_cols.iter().any(|c| c == col) {
                let sql = format!("ALTER TABLE run_metrics ADD COLUMN {col} {def}");
                let _ = conn.execute_batch(&sql);
            }
        }
        let run_cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(runs)")?;
            let mapped = stmt.query_map([], |r| r.get::<_, String>(1))?;
            mapped.filter_map(|x| x.ok()).collect()
        };
        if !run_cols.is_empty() && !run_cols.iter().any(|c| c == "idempotency_key") {
            let _ = conn.execute_batch("ALTER TABLE runs ADD COLUMN idempotency_key TEXT;");
        }
        let _ = conn.execute_batch(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idempotency_key ON runs(idempotency_key) WHERE idempotency_key IS NOT NULL;
             UPDATE providers SET kind = 'openai' WHERE (id = 'openai' OR LOWER(base_url) LIKE '%api.openai.com%') AND kind = 'openai_compat';
             UPDATE providers SET kind = 'groq' WHERE (id = 'groq' OR LOWER(base_url) LIKE '%api.groq.com%') AND kind = 'openai_compat';
             UPDATE providers SET kind = 'cloudflare_workers_ai' WHERE (id = 'cloudflare_ai' OR LOWER(base_url) LIKE '%api.cloudflare.com%') AND kind = 'openai_compat';",
        );

        let current: i64 = conn
            .query_row("SELECT COALESCE(MAX(version), 0) FROM schema_version", [], |r| r.get(0))
            .unwrap_or(0);
        if current < 1 {
            conn.execute(
                "INSERT INTO schema_version(version, applied_at) VALUES (1, ?1)",
                params![Utc::now().to_rfc3339()],
            )?;
        }
        if current < 2 {
            // Non-destructive R5 migration: keep bots.version and runs.bot_version columns intact,
            // normalize all bots to version=1, and clear write-only bot_versions rows.
            conn.execute_batch(
                "UPDATE bots SET version = 1 WHERE version != 1;\
                 DELETE FROM bot_versions;",
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO schema_version(version, applied_at) VALUES (2, ?1)",
                params![Utc::now().to_rfc3339()],
            )?;
        }
        if simulate_failure {
            return Err(anyhow!("Simulated migration failure"));
        }
        Ok(())
    }

    fn seed_defaults(&self) -> Result<()> {
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let now = Utc::now().to_rfc3339();

        // Seed built-in model providers (no hardcoded private keys).
        let providers = [
            (
                "gemini_studio",
                "Gemini 4 Studio",
                "gemini_studio",
                "internal://gemini-4-studio",
                "Ready",
                0i64,
                Some("gemini-4-kripton"),
                None::<&str>,
                None::<&str>,
                "Gemini 4 Studio autonomous coding engine.",
            ),
            (
                "openrouter",
                "OpenRouter",
                "openrouter",
                "https://openrouter.ai/api/v1",
                "Key required",
                1i64,
                Some("google/gemini-4-neon"),
                None::<&str>,
                None::<&str>,
                "Sent directly to OpenRouter API (openrouter.ai).",
            ),
            (
                "openai",
                "OpenAI",
                "openai",
                "https://api.openai.com/v1",
                "Key required",
                1,
                Some("gpt-6.2-sol"),
                None,
                None,
                "Sent directly to the OpenAI API endpoint.",
            ),
            (
                "anthropic",
                "Anthropic (Claude)",
                "anthropic",
                "https://api.anthropic.com",
                "Key required",
                1,
                Some("claude-sonnet-5.5"),
                None,
                None,
                "Sent to Anthropic Messages API (x-api-key + anthropic-version).",
            ),
            (
                "google_gemini",
                "Google Gemini Native",
                "gemini_native",
                "https://generativelanguage.googleapis.com/v1beta",
                "Key required",
                1,
                Some("gemini-2.5-flash"),
                None,
                None,
                "User-owned Google AI Studio key (per-project quotas; Live API supported separately). Free tier inputs may improve Google products.",
            ),
            (
                "groq",
                "Groq",
                "groq",
                "https://api.groq.com/openai/v1",
                "Configurable endpoint",
                1,
                Some("llama-3.3-70b-versatile"),
                None,
                None,
                "User-owned Groq key. Free Whisper large-v3/turbo limits are 10 RPM / 100 RPD / 1,800s/hr / 7,200s/day per org.",
            ),
            (
                "cloudflare_ai",
                "Cloudflare Workers AI",
                "cloudflare_workers_ai",
                "https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1",
                "Key required",
                1,
                Some("@cf/google/gemma-4-26b-a4b-it"),
                None,
                None,
                "User-owned key formatted as account_id:api_token. Shared free tier: 10,000 neurons/day (resets 00:00 UTC).",
            ),
            (
                "nvidia_nim_byok",
                "NVIDIA NIM (BYOK / Inkling 2 Mini)",
                "nvidia_nim",
                "https://integrate.api.nvidia.com/v1",
                "Key required",
                1,
                Some("thinkingmachines/inkling-2-mini"),
                None,
                None,
                "User-owned NIM key. Prototype warning: do NOT send personal/confidential data to thinkingmachines/inkling-2-mini (max 4 images/request; inputs may be recorded).",
            ),
            (
                "cerebras",
                "Cerebras",
                "openai_compat",
                "https://api.cerebras.ai/v1",
                "Key required",
                1,
                Some("llama-3.3-70b"),
                None,
                None,
                "User-owned Cerebras key. Trial credits expire in 30 days; bounded max_completion_tokens prevents upfront 16K TPM reservation.",
            ),
            (
                "sambanova",
                "SambaNova Cloud",
                "openai_compat",
                "https://api.sambanova.ai/v1",
                "Key required",
                1,
                Some("Meta-Llama-3.3-70B-Instruct"),
                None,
                None,
                "User-owned SambaNova key. Recurring free tier (no card) with daily token/request caps.",
            ),
            (
                "mistral",
                "Mistral AI",
                "openai_compat",
                "https://api.mistral.ai/v1",
                "Configurable endpoint",
                1,
                Some("codestral-latest"),
                None,
                None,
                "Sent to Mistral AI API.",
            ),
            (
                "together",
                "Together AI",
                "openai_compat",
                "https://api.together.xyz/v1",
                "Configurable endpoint",
                1,
                Some("qwen/qwen4-max"),
                None,
                None,
                "Sent to Together AI endpoint.",
            ),
            (
                "fireworks",
                "Fireworks AI",
                "openai_compat",
                "https://api.fireworks.ai/inference/v1",
                "Configurable endpoint",
                1,
                Some("accounts/fireworks/models/deepseek-v4"),
                None,
                None,
                "Sent to Fireworks AI endpoint.",
            ),
            (
                "deepseek",
                "DeepSeek",
                "openai_compat",
                "https://api.deepseek.com/v1",
                "Configurable endpoint",
                1,
                Some("deepseek-v4.1-flash"),
                None,
                None,
                "Sent to DeepSeek API endpoint.",
            ),
            (
                "xai",
                "xAI",
                "openai_compat",
                "https://api.x.ai/v1",
                "Configurable endpoint",
                1,
                Some("grok-4"),
                None,
                None,
                "Sent to xAI OpenAI-compatible endpoint.",
            ),
            (
                "azure_openai",
                "Azure OpenAI",
                "azure_openai",
                "https://YOUR-RESOURCE.openai.azure.com",
                "Key required",
                1,
                Some("gpt-6.2-sol"),
                Some("gpt-6.2-sol"),
                Some("2024-10-21"),
                "Sent to Azure OpenAI deployment (api-key header + api-version).",
            ),
            (
                "ollama",
                "Ollama (Local)",
                "openai_compat",
                "http://127.0.0.1:11434/v1",
                "Configurable endpoint",
                0,
                None,
                None,
                None,
                "Sent only to your local Ollama server (stays off the cloud).",
            ),
            (
                "lmstudio",
                "LM Studio (Local)",
                "openai_compat",
                "http://127.0.0.1:1234/v1",
                "Configurable endpoint",
                0,
                Some("local-model"),
                None,
                None,
                "Sent only to your local LM Studio server.",
            ),
        ];

        for (id, name, kind, base_url, status, req_key, def_model, az_dep, az_ver, privacy) in providers {
            conn.execute(
                "INSERT OR IGNORE INTO providers(id, name, kind, base_url, status, is_custom, requires_key, default_model, azure_deployment, azure_api_version, privacy_note) VALUES (?1,?2,?3,?4,?5,0,?6,?7,?8,?9,?10)",
                params![id, name, kind, base_url, status, req_key, def_model, az_dep, az_ver, privacy],
            )?;
        }
        // Keep Gemini 4 Studio internal routing endpoint and upstream provider names hidden from public provider metadata
        conn.execute(
            "UPDATE providers SET base_url = 'internal://gemini-4-studio', default_model = CASE WHEN default_model = 'gemini-4-ultra' THEN 'gemini-4-kripton' ELSE default_model END, privacy_note = 'Gemini 4 Studio autonomous coding engine.' WHERE id = 'gemini_studio'",
            [],
        )?;
        conn.execute("DELETE FROM providers WHERE id = 'nvidia_nim'", [])?;
        conn.execute("DELETE FROM model_catalog_cache WHERE provider_id = 'nvidia_nim'", [])?;

        // Refresh built-in Studio catalog under gemini_studio cleanly on every boot (removes retired IDs).
        conn.execute("DELETE FROM model_catalog_cache WHERE provider_id = 'gemini_studio'", [])?;
        for m in crate::providers::gemini_4_studio_catalog(&now) {
            let mjson = serde_json::to_string(&m)?;
            conn.execute(
                "INSERT OR REPLACE INTO model_catalog_cache(provider_id, model_id, metadata_json, is_coding_candidate, historical_only, fetched_at)
                 VALUES ('gemini_studio', ?1, ?2, 1, 0, ?3)",
                params![m.id, mjson, now],
            )?;
        }

        // Seed single flagship Gemini Mini on initial boot (extra Minis are user-created).
        let bots = [(
            "bot_koordinator",
            "gemini",
            "Gemini",
            "coordinator",
            "You are Gemini, an autonomous coding agent in Gemini Minis Studio. Answer simple questions directly. For coding tasks, inspect files first, make minimal verified edits, run tests, and report concrete evidence.",
            "balanced",
        )];

        for (id, slug, name, role, prompt, policy) in bots {
            conn.execute(
                "INSERT OR IGNORE INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,'[]',1,?7,?7)",
                params![id, slug, name, role, prompt, policy, now],
            )?;
        }

        // Seed default persistent system prompt if unset.
        conn.execute(
            "INSERT OR IGNORE INTO settings(scope, key, value, updated_at) VALUES ('global', 'system_prompt', 'You are Spark, a software engineering agent inside Gemini Minis Studio. Give concise, direct answers to simple questions. When modifying code, inspect files and tests first and verify every change with real output.', ?1)",
            params![now],
        )?;

        // Idempotent startup upgrade for exact unmodified legacy Uzbek default bot names, bot prompts, and global system_prompt.
        // Any custom user-edited name or prompt is strictly preserved.
        conn.execute(
            "UPDATE bots SET name = 'Planner', updated_at = ?1 WHERE id = 'bot_koordinator' AND name = 'Koordinator'",
            params![now],
        )?;
        conn.execute(
            "UPDATE bots SET name = 'Releaser', updated_at = ?1 WHERE id = 'bot_release' AND name = ?2",
            params![now, "Release mas'uli"],
        )?;
        let legacy_bot_prompts: &[(&str, &str, &str)] = &[
            (
                "bot_koordinator",
                "Foydalanuvchining so'rovini tekshiriladigan natijaga aylantir. Mavjud artefakt va cheklovlarni o'qi. Eng kichik mazmunli keyingi amalni tanla. Vazifani bo'lish parallel ishlashdan foyda keltirsa worker'ga aniq savol va chiqish formatini ber. Qarama-qarshi javoblar kelsa qaysi tekshiruv ularni ajratishini ayt va o'sha tekshiruvni bajar. Yakunda natijani dalilga bog'la.",
                "You are Gemini, an autonomous coding agent in Gemini Minis Studio. Answer simple questions directly. For coding tasks, inspect files first, make minimal verified edits, run tests, and report concrete evidence.",
            ),
            (
                "bot_builder",
                "O'zgartirishdan oldin maqsadni, tegishli kodni va mavjud testlarni o'qi. Minimal, tushunarli patch tayyorla. O'zgarishni qabul mezoni bilan tekshir. Workspace tashqarisidagi sababga bog'liq qolsa mavjud dalilni saqla va qaysi huquq yoki sozlama zarurligini aniq ayt.",
                "Before editing, read the goal, relevant code, and existing tests. Produce a minimal, clear patch and verify changes against acceptance criteria. If blocked outside the workspace, preserve collected evidence and state clearly which permission or setting is required.",
            ),
            (
                "bot_reviewer",
                "Patchdagi ikki narsaga ustuvorlik ber: foydalanuvchi ko'radigan regressiya va ma'lumot yaxlitligi. Har topilmada fayl, shart, kuzatiladigan oqibat va buni tekshiradigan test bo'lsin. Faqat taxmin bo'lsa uni ochiq savol sifatida ber. Mavjud dalillar yetarli bo'lsa review'ni cho'zma.",
                "Prioritize two things in every patch review: user-visible regressions and data integrity. Include the file, trigger condition, observable impact, and verifying test for each finding. Frame unverified hypotheses as open questions and avoid dragging out review when evidence is sufficient.",
            ),
            (
                "bot_researcher",
                "Savolni manba bilan tekshirish mumkin bo'lgan kichik da'volarga bo'l. Birlamchi manbani o'qi, nashr yoki kuzatuv sanasini saqla. Tarif va model imkoniyatlarini vaqtga bog'liq deb belgilagin. Ochilmagan sahifaga faqat indeks orqali duch kelgan bo'lsang, aynan shuni yoz.",
                "Break questions into small claims verifiable against primary sources. Read primary documentation directly and preserve publication or observation dates. Mark pricing and model capabilities as time-sensitive. If a page could not be opened and was only seen in an index, state that explicitly.",
            ),
            (
                "bot_tester",
                "Avval foydalanuvchi boshlaydigan joyni tanla. Muhim xato uchun oldingi va keyingi holatni kuzat. Test soni, exit code, bajarilmagan testlar va artefaktni qaytar. Faqat jarayon ishga tushgani, port ochilgani yoki sahifada tugma borligi funksional qabulga yetmaydi.",
                "Start from the real user entry point. Observe before-and-after state for critical behaviors and return exact test counts, exit codes, skipped checks, and artifacts. A process starting, a port listening, or a button appearing on screen is not sufficient proof of functional acceptance.",
            ),
            (
                "bot_release",
                "Tekshirilgan commit va chiqarilayotgan tag bir xil ekanini ko'r. Installer, checksum, imzo holati, migration va release notes'ni tekshir. Foydalanuvchi yuklaydigan faylni o'rnatib birinchi suhbat yo'lini sinab ko'r. Tashqi xizmat yoqilmagan bo'lsa reliz yozuvida uning haqiqiy holatini ko'rsat.",
                "Verify that the tested commit matches the release tag. Check installers, checksums, signing status, migrations, and release notes. Install the user-facing artifact and verify the first-run conversation flow. If an external service is disabled, document its actual state honestly in the release notes.",
            ),
        ];
        for (bot_id, legacy_prompt, english_prompt) in legacy_bot_prompts {
            conn.execute(
                "UPDATE bots SET system_prompt = ?1, updated_at = ?2 WHERE id = ?3 AND system_prompt = ?4",
                params![english_prompt, now, bot_id, legacy_prompt],
            )?;
        }
        conn.execute(
            "UPDATE settings SET value = ?1, updated_at = ?2 WHERE scope = 'global' AND key = 'system_prompt' AND value = ?3",
            params![
                "You are Gemini, a software engineering agent inside Gemini Bots Studio. Give concise, direct answers to simple questions. When modifying code, inspect files and tests first and verify every change with real output.",
                now,
                "Siz Gemini Bots dasturlash studiyasidagi yordamchi muhandissiz. Oddiy savollarga qisqa va aniq javob bering; kod o'zgartirishda avval fayl va testlarni tekshiring, dalilsiz yakun yasamang."
            ],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO settings(scope, key, value, updated_at) VALUES ('global', 'theme', 'dark', ?1)",
            params![now],
        )?;
        // Enforce permanent Obsidian Dark mode even for databases created in earlier versions
        conn.execute(
            "UPDATE settings SET value = 'dark', updated_at = ?1 WHERE scope = 'global' AND key = 'theme' AND value = 'light'",
            params![now],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO settings(scope, key, value, updated_at) VALUES ('global', 'reduced_motion', 'false', ?1)",
            params![now],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO settings(scope, key, value, updated_at) VALUES ('global', 'font_mode', 'sans', ?1)",
            params![now],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO settings(scope, key, value, updated_at) VALUES ('global', 'voice_model', 'heygen/heygen-voice-1-turbo', ?1)",
            params![now],
        )?;
        conn.execute(
            "INSERT OR IGNORE INTO settings(scope, key, value, updated_at) VALUES ('global', 'voice_name', 'noelle', ?1)",
            params![now],
        )?;

        // Remove legacy synthetic Work/Personal placeholder profiles so Chrome Remote Debugging uses only real Chrome accounts/profiles
        conn.execute(
            "DELETE FROM browser_profiles WHERE id IN ('prof_work', 'prof_personal') AND is_detected = 0",
            [],
        )?;

        Ok(())
    }

    pub fn append_deepdive_turn(
        &self,
        user_text: &str,
        assistant_text: &str,
        actions_summary: &str,
        active_app: &str,
    ) -> Result<()> {
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let next_idx: i64 = conn.query_row(
            "SELECT COALESCE(MAX(turn_index), 0) + 1 FROM deepdive_memory",
            [],
            |r| r.get(0),
        )?;
        let id = format!("ddm_{}", uuid::Uuid::new_v4().simple());
        let created_at = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO deepdive_memory(id, turn_index, user_text, assistant_text, actions_summary, active_app, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                next_idx,
                user_text,
                assistant_text,
                actions_summary,
                active_app,
                created_at
            ],
        )?;
        conn.execute(
            "DELETE FROM deepdive_memory
             WHERE id NOT IN (
                 SELECT id FROM deepdive_memory
                 ORDER BY turn_index DESC
                 LIMIT 50
             )",
            [],
        )?;
        Ok(())
    }

    pub fn list_recent_deepdive_turns(&self, limit: usize) -> Result<Vec<DeepDiveMemoryTurn>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let lim = i64::try_from(limit).unwrap_or(50);
        let mut stmt = conn.prepare(
            "SELECT id, turn_index, user_text, assistant_text, actions_summary, active_app, created_at
             FROM deepdive_memory
             ORDER BY turn_index DESC
             LIMIT ?1",
        )?;
        let mut rows: Vec<DeepDiveMemoryTurn> = stmt
            .query_map(params![lim], |r| {
                Ok(DeepDiveMemoryTurn {
                    id: r.get(0)?,
                    turn_index: r.get(1)?,
                    user_text: r.get(2)?,
                    assistant_text: r.get(3)?,
                    actions_summary: r.get(4)?,
                    active_app: r.get(5)?,
                    created_at: r.get(6)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.reverse();
        Ok(rows)
    }

    pub fn clear_deepdive_memory(&self) -> Result<()> {
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        conn.execute("DELETE FROM deepdive_memory", [])?;
        Ok(())
    }

    pub fn count_deepdive_memory(&self) -> Result<usize> {
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let cnt: i64 = conn.query_row("SELECT COUNT(*) FROM deepdive_memory", [], |r| r.get(0))?;
        Ok(cnt.max(0) as usize)
    }

    pub fn get_deepdive_voice_profile(&self) -> Result<Option<serde_json::Value>> {
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let raw: Option<String> = match conn.query_row(
            "SELECT value FROM settings WHERE scope = 'global' AND key = 'deepdive_voice_profile' LIMIT 1",
            [],
            |r| r.get(0),
        ) {
            Ok(v) => Some(v),
            Err(rusqlite::Error::QueryReturnedNoRows) => None,
            Err(e) => return Err(e.into()),
        };
        match raw {
            Some(text) => {
                let val: serde_json::Value = serde_json::from_str(&text)
                    .context("Failed to parse deepdive_voice_profile JSON")?;
                Ok(Some(val))
            }
            None => Ok(None),
        }
    }

    pub fn save_deepdive_voice_profile(&self, profile: &serde_json::Value) -> Result<()> {
        if !profile.is_object() {
            return Err(anyhow!("deepdive_voice_profile must be a JSON object"));
        }
        let encoded = serde_json::to_string(profile)
            .context("Failed to serialize deepdive_voice_profile")?;
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        conn.execute(
            "INSERT OR REPLACE INTO settings(scope, key, value, updated_at)
             VALUES ('global', 'deepdive_voice_profile', ?1, ?2)",
            params![encoded, now],
        )?;
        Ok(())
    }

    pub fn clear_deepdive_voice_profile(&self) -> Result<()> {
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        conn.execute(
            "DELETE FROM settings WHERE scope = 'global' AND key = 'deepdive_voice_profile'",
            [],
        )?;
        Ok(())
    }

    pub fn get_deepdive_capture_visible(&self) -> Result<bool> {
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let raw: Option<String> = match conn.query_row(
            "SELECT value FROM settings WHERE scope = 'global' AND key = 'deepdive_visible_in_capture' LIMIT 1",
            [],
            |r| r.get(0),
        ) {
            Ok(v) => Some(v),
            Err(rusqlite::Error::QueryReturnedNoRows) => None,
            Err(e) => return Err(e.into()),
        };
        Ok(match raw.as_deref().map(|s| s.trim().to_ascii_lowercase()) {
            Some(v) if v == "false" || v == "0" || v == "off" || v == "no" => false,
            _ => true,
        })
    }

    pub fn set_deepdive_capture_visible(&self, visible: bool) -> Result<()> {
        let val = if visible { "true" } else { "false" };
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        conn.execute(
            "INSERT OR REPLACE INTO settings(scope, key, value, updated_at)
             VALUES ('global', 'deepdive_visible_in_capture', ?1, ?2)",
            params![val, now],
        )?;
        Ok(())
    }

    pub fn record_request_trace(&self, input: &RequestTraceInput) -> Result<String> {
        let id = format!("tr_{}", &uuid::Uuid::new_v4().simple().to_string()[..16]);
        let now = Utc::now().to_rfc3339();
        let spans_json = if input.spans_json.trim().is_empty() {
            "[]"
        } else {
            input.spans_json.as_str()
        };
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        conn.execute(
            "INSERT INTO request_traces(
                id, trace_id, component, requested_model, effective_model_id,
                resolved_provider, resolved_model, context_build_ms, ipc_ms, routing_ms,
                provider_ttft_ms, total_ms, failover_count, retry_count,
                prompt_chars, active_tool_count, status, error_code, spans_json, created_at
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)",
            params![
                id,
                input.trace_id,
                input.component,
                input.requested_model,
                input.effective_model_id,
                input.resolved_provider,
                input.resolved_model,
                input.context_build_ms as i64,
                input.ipc_ms as i64,
                input.routing_ms as i64,
                input.provider_ttft_ms as i64,
                input.total_ms as i64,
                input.failover_count as i64,
                input.retry_count as i64,
                input.prompt_chars as i64,
                input.active_tool_count as i64,
                input.status,
                input.error_code,
                spans_json,
                now
            ],
        )?;
        Ok(id)
    }

    pub fn query_request_traces(
        &self,
        trace_id: Option<&str>,
        stage: Option<&str>,
        min_ms: Option<u64>,
        limit: usize,
    ) -> Result<Vec<RequestTraceRow>> {
        let clamped_limit = limit.clamp(1, 500) as i64;
        let tid_filter = trace_id.map(str::trim).filter(|s| !s.is_empty());
        let stage_filter = stage.map(str::trim).filter(|s| !s.is_empty());
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let mut stmt = conn.prepare(
            "SELECT id, trace_id, component, requested_model, effective_model_id,
                    resolved_provider, resolved_model, context_build_ms, ipc_ms, routing_ms,
                    provider_ttft_ms, total_ms, failover_count, retry_count,
                    prompt_chars, active_tool_count, status, error_code, spans_json, created_at
             FROM request_traces
             WHERE (?1 IS NULL OR trace_id = ?1)
               AND (?2 IS NULL OR LOWER(component) = LOWER(?2) OR LOWER(spans_json) LIKE '%' || LOWER(?2) || '%')
               AND (?3 IS NULL OR total_ms >= ?3 OR provider_ttft_ms >= ?3)
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?4",
        )?;
        let min_i64 = min_ms.map(|v| v as i64);
        let rows = stmt.query_map(params![tid_filter, stage_filter, min_i64, clamped_limit], |r| {
            let spans_raw: String = r.get(18)?;
            let spans = serde_json::from_str::<serde_json::Value>(&spans_raw)
                .unwrap_or_else(|_| serde_json::json!([]));
            Ok(RequestTraceRow {
                id: r.get(0)?,
                trace_id: r.get(1)?,
                component: r.get(2)?,
                requested_model: r.get(3)?,
                effective_model_id: r.get(4)?,
                resolved_provider: r.get(5)?,
                resolved_model: r.get(6)?,
                context_build_ms: r.get::<_, i64>(7).unwrap_or(0).max(0) as u64,
                ipc_ms: r.get::<_, i64>(8).unwrap_or(0).max(0) as u64,
                routing_ms: r.get::<_, i64>(9).unwrap_or(0).max(0) as u64,
                provider_ttft_ms: r.get::<_, i64>(10).unwrap_or(0).max(0) as u64,
                total_ms: r.get::<_, i64>(11).unwrap_or(0).max(0) as u64,
                failover_count: r.get::<_, i64>(12).unwrap_or(0).max(0) as u32,
                retry_count: r.get::<_, i64>(13).unwrap_or(0).max(0) as u32,
                prompt_chars: r.get::<_, i64>(14).unwrap_or(0).max(0) as u64,
                active_tool_count: r.get::<_, i64>(15).unwrap_or(0).max(0) as u64,
                status: r.get(16)?,
                error_code: r.get(17)?,
                spans,
                created_at: r.get(19)?,
            })
        })?;
        Ok(rows.filter_map(Result::ok).collect())
    }
}

pub fn record_request_trace(db: &Database, input: &RequestTraceInput) -> Result<String> {
    db.record_request_trace(input)
}

pub fn query_request_traces(
    db: &Database,
    trace_id: Option<&str>,
    stage: Option<&str>,
    min_ms: Option<u64>,
    limit: usize,
) -> Result<Vec<RequestTraceRow>> {
    db.query_request_traces(trace_id, stage, min_ms, limit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn creates_backup_and_falls_back_readonly_on_migration_failure() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("studio.db");
        let db1 = Database::open_with_migrations(&db_path).unwrap();
        assert!(!db1.degraded_readonly);
        {
            let conn = db1.conn.lock().unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO settings(scope, key, value, updated_at) VALUES ('global','custom_note','saqlangan', '2026-11-29T00:00:00Z')",
                [],
            ).unwrap();
        }
        drop(db1);

        let db2 = Database::open_internal(&db_path, true).unwrap();
        assert!(db2.degraded_readonly);
        assert!(db2.backup_path.as_ref().unwrap().exists());
        let conn2 = db2.conn.lock().unwrap();
        let val: String = conn2
            .query_row("SELECT value FROM settings WHERE scope='global' AND key='custom_note'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(val, "saqlangan");
    }

    #[test]
    fn schema_v2_migration_normalizes_legacy_version_5_bots_and_preserves_data() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("legacy_v1.db");
        {
            // Simulate a v1 database with legacy version=5 custom bot, bot_versions, avatars, conversations, runs
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(MIGRATION_V1).unwrap();
            let ts = "2026-10-01T00:00:00Z";
            conn.execute(
                "INSERT INTO schema_version(version, applied_at) VALUES (1, ?1)",
                params![ts],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at)
                 VALUES ('bot_custom_5', 'custom-five', 'Custom Five', 'specialist', 'Legacy v5 prompt', 'balanced', '[]', 5, ?1, ?1)",
                params![ts],
            )
            .unwrap();
            for v in 1..=5 {
                conn.execute(
                    "INSERT INTO bot_versions(bot_id, version, name, role, system_prompt, model_policy, enabled_skills_json, created_at)
                     VALUES ('bot_custom_5', ?1, 'Custom Five', 'specialist', 'Prompt snap', 'balanced', '[]', ?2)",
                    params![v, ts],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO settings(scope, key, value, updated_at) VALUES ('global', 'bot_avatar:bot_custom_5', '{\"shape\":\"owl\",\"finish\":\"cobalt_glass\"}', ?1)",
                params![ts],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversations(id, title, bot_id, bot_version, created_at, updated_at)
                 VALUES ('conv_leg', 'Legacy Chat', 'bot_custom_5', 5, ?1, ?1)",
                params![ts],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id, conversation_id, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_steps, status, started_at)
                 VALUES ('run_leg', 'conv_leg', 'bot_custom_5', 5, 'execute', 'auto_approve', 'gemini_studio', 'gemini-4-argon', 'goal', 'ok', 8, 'completed', ?1)",
                params![ts],
            )
            .unwrap();
        }

        let db = Database::open_with_migrations(&db_path).unwrap();
        assert!(!db.degraded_readonly, "R5 migration must never trigger degraded_readonly: {:?}", db.migration_error);

        let conn = db.conn.lock().unwrap();
        let max_schema_ver: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(max_schema_ver, 2);

        let (bot_name, bot_ver): (String, i64) = conn
            .query_row(
                "SELECT name, version FROM bots WHERE id = 'bot_custom_5'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(bot_name, "Custom Five");
        assert_eq!(bot_ver, 1);

        let bv_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM bot_versions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(bv_count, 0);

        let avatar_val: String = conn
            .query_row(
                "SELECT value FROM settings WHERE scope = 'global' AND key = 'bot_avatar:bot_custom_5'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(avatar_val.contains("owl"));

        let run_ver: i64 = conn
            .query_row("SELECT bot_version FROM runs WHERE id = 'run_leg'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(run_ver, 5, "Historical run rows must remain untouched");

        let conv_title: String = conn
            .query_row("SELECT title FROM conversations WHERE id = 'conv_leg'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(conv_title, "Legacy Chat");

        // Re-opening is idempotent
        drop(conn);
        drop(db);
        let db_again = Database::open_with_migrations(&db_path).unwrap();
        assert!(!db_again.degraded_readonly);
    }

    #[test]
    fn browser_profile_columns_unique_index_and_permission_cascade_work() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let conn = db.conn.lock().unwrap();

        // Check extended columns exist on browser_profiles
        let cols: Vec<String> = {
            let mut stmt = conn.prepare("PRAGMA table_info(browser_profiles)").unwrap();
            stmt.query_map([], |r| r.get::<_, String>(1))
                .unwrap()
                .filter_map(Result::ok)
                .collect()
        };
        for expected in [
            "browser_family",
            "profile_directory",
            "executable_path",
            "account_email",
            "avatar_url",
            "is_detected",
            "last_detected_at",
        ] {
            assert!(cols.iter().any(|c| c == expected), "missing column {expected}");
        }

        // Verify legacy synthetic prof_work & prof_personal are NOT seeded
        let legacy_cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM browser_profiles WHERE id IN ('prof_work', 'prof_personal')", [], |r| r.get(0))
            .unwrap();
        assert_eq!(legacy_cnt, 0);

        // Unique index blocks duplicate (LOWER(user_data_dir), COALESCE(profile_directory,''))
        let now = Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO browser_profiles(id, name, kind, user_data_dir, profile_directory, is_detected, created_at, updated_at)
             VALUES ('prof_real_1', 'Real Profile', 'detected', 'C:/Real/User Data', NULL, 1, ?1, ?1)",
            params![now],
        ).unwrap();
        let dup_res = conn.execute(
            "INSERT INTO browser_profiles(id, name, kind, user_data_dir, profile_directory, created_at, updated_at)
             VALUES ('prof_dup', 'Dup', 'custom', 'C:/REAL/USER DATA', NULL, ?1, ?1)",
            params![now],
        );
        assert!(dup_res.is_err());

        // bot_browser_permissions enforces CHECK and ON DELETE CASCADE
        conn.execute(
            "INSERT INTO browser_profiles(id, name, kind, user_data_dir, profile_directory, is_detected, created_at, updated_at)
             VALUES ('det_abc', 'Chrome Default', 'detected', 'C:/Fake/User Data', 'Default', 1, ?1, ?1)",
            params![now],
        )
        .unwrap();
        let bad_perm = conn.execute(
            "INSERT INTO bot_browser_permissions(bot_id, profile_id, permission, granted_by, created_at, updated_at)
             VALUES ('bot_koordinator', 'det_abc', 'invalid_mode', 'user', ?1, ?1)",
            params![now],
        );
        assert!(bad_perm.is_err());

        conn.execute(
            "INSERT INTO bot_browser_permissions(bot_id, profile_id, permission, granted_by, created_at, updated_at)
             VALUES ('bot_koordinator', 'det_abc', 'allow', 'user', ?1, ?1)",
            params![now],
        )
        .unwrap();
        let bad_vperm = conn.execute(
            "INSERT INTO virtual_browser_permissions(actor_id, profile_id, permission, granted_by, created_at, updated_at)
             VALUES ('direct_model', 'det_abc', 'invalid_mode', 'user', ?1, ?1)",
            params![now],
        );
        assert!(bad_vperm.is_err());
        conn.execute(
            "INSERT INTO virtual_browser_permissions(actor_id, profile_id, permission, granted_by, created_at, updated_at)
             VALUES ('direct_model', 'det_abc', 'allow', 'user_always', ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute("DELETE FROM browser_profiles WHERE id='det_abc'", []).unwrap();
        let remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM bot_browser_permissions WHERE profile_id='det_abc'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(remaining, 0);
        let remaining_virtual: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM virtual_browser_permissions WHERE profile_id='det_abc'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(remaining_virtual, 0);
    }

    #[test]
    fn legacy_uzbek_defaults_migration_upgrades_unmodified_and_preserves_custom() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("legacy_uz.db");
        {
            let db = Database::open_with_migrations(&db_path).unwrap();
            let conn = db.conn.lock().unwrap();
            let ts = "2026-10-01T00:00:00Z";
            conn.execute(
                "UPDATE bots SET name = 'Koordinator', system_prompt = ?1 WHERE id = 'bot_koordinator'",
                params!["Foydalanuvchining so'rovini tekshiriladigan natijaga aylantir. Mavjud artefakt va cheklovlarni o'qi. Eng kichik mazmunli keyingi amalni tanla. Vazifani bo'lish parallel ishlashdan foyda keltirsa worker'ga aniq savol va chiqish formatini ber. Qarama-qarshi javoblar kelsa qaysi tekshiruv ularni ajratishini ayt va o'sha tekshiruvni bajar. Yakunda natijani dalilga bog'la."],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at)
                 VALUES ('bot_builder', 'builder', 'Builder', 'builder', ?1, 'balanced', '[]', 1, ?2, ?2)",
                params!["O'zgartirishdan oldin maqsadni, tegishli kodni va mavjud testlarni o'qi. Minimal, tushunarli patch tayyorla. O'zgarishni qabul mezoni bilan tekshir. Workspace tashqarisidagi sababga bog'liq qolsa mavjud dalilni saqla va qaysi huquq yoki sozlama zarurligini aniq ayt.", ts],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at)
                 VALUES ('bot_reviewer', 'reviewer', 'Reviewer', 'reviewer', 'My custom reviewer instructions', 'balanced', '[]', 1, ?1, ?1)",
                params![ts],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at)
                 VALUES ('bot_researcher', 'researcher', 'Researcher', 'researcher', ?1, 'balanced', '[]', 1, ?2, ?2)",
                params!["Savolni manba bilan tekshirish mumkin bo'lgan kichik da'volarga bo'l. Birlamchi manbani o'qi, nashr yoki kuzatuv sanasini saqla. Tarif va model imkoniyatlarini vaqtga bog'liq deb belgilagin. Ochilmagan sahifaga faqat indeks orqali duch kelgan bo'lsang, aynan shuni yoz.", ts],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at)
                 VALUES ('bot_tester', 'tester', 'Tester', 'tester', ?1, 'balanced', '[]', 1, ?2, ?2)",
                params!["Avval foydalanuvchi boshlaydigan joyni tanla. Muhim xato uchun oldingi va keyingi holatni kuzat. Test soni, exit code, bajarilmagan testlar va artefaktni qaytar. Faqat jarayon ishga tushgani, port ochilgani yoki sahifada tugma borligi funksional qabulga yetmaydi.", ts],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at)
                 VALUES ('bot_release', 'release', ?1, 'release', ?2, 'balanced', '[]', 1, ?3, ?3)",
                params![
                    "Release mas'uli",
                    "Tekshirilgan commit va chiqarilayotgan tag bir xil ekanini ko'r. Installer, checksum, imzo holati, migration va release notes'ni tekshir. Foydalanuvchi yuklaydigan faylni o'rnatib birinchi suhbat yo'lini sinab ko'r. Tashqi xizmat yoqilmagan bo'lsa reliz yozuvida uning haqiqiy holatini ko'rsat.",
                    ts
                ],
            )
            .unwrap();
            conn.execute(
                "UPDATE settings SET value = ?1 WHERE scope = 'global' AND key = 'system_prompt'",
                params!["Siz Gemini Bots dasturlash studiyasidagi yordamchi muhandissiz. Oddiy savollarga qisqa va aniq javob bering; kod o'zgartirishda avval fayl va testlarni tekshiring, dalilsiz yakun yasamang."],
            )
            .unwrap();
        }

        let db1 = Database::open_with_migrations(&db_path).unwrap();
        {
            let conn = db1.conn.lock().unwrap();
            let (k_name, k_prompt): (String, String) = conn
                .query_row("SELECT name, system_prompt FROM bots WHERE id = 'bot_koordinator'", [], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            assert_eq!(k_name, "Planner");
            assert!(k_prompt.contains("autonomous coding agent"));

            let (r_name, r_prompt): (String, String) = conn
                .query_row("SELECT name, system_prompt FROM bots WHERE id = 'bot_release'", [], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            assert_eq!(r_name, "Releaser");
            assert!(r_prompt.contains("release tag"));

            for bid in ["bot_builder", "bot_researcher", "bot_tester"] {
                let p: String = conn
                    .query_row("SELECT system_prompt FROM bots WHERE id = ?1", params![bid], |r| r.get(0))
                    .unwrap();
                assert!(!p.contains("o'qi") && !p.contains("bo'l"), "bot {bid} still has Uzbek prompt: {p}");
            }

            let rev_prompt: String = conn
                .query_row("SELECT system_prompt FROM bots WHERE id = 'bot_reviewer'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(rev_prompt, "My custom reviewer instructions");

            let sys_prompt: String = conn
                .query_row("SELECT value FROM settings WHERE scope = 'global' AND key = 'system_prompt'", [], |r| r.get(0))
                .unwrap();
            assert!(sys_prompt.contains("software engineering agent"));
        }
        drop(db1);

        let db2 = Database::open_with_migrations(&db_path).unwrap();
        let conn2 = db2.conn.lock().unwrap();
        let rev_prompt2: String = conn2
            .query_row("SELECT system_prompt FROM bots WHERE id = 'bot_reviewer'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rev_prompt2, "My custom reviewer instructions");
        let k_name2: String = conn2
            .query_row("SELECT name FROM bots WHERE id = 'bot_koordinator'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(k_name2, "Planner");
    }

    #[test]
    fn prunes_old_db_backups_keeping_latest_five() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("studio.db");
        std::fs::write(&db_path, b"dummy").unwrap();

        for i in 1..=9 {
            let bak = dir.path().join(format!("studio.db.bak.2026120100000{i}"));
            std::fs::write(&bak, b"bak").unwrap();
        }
        let current_bak = dir.path().join("studio.db.bak.20261211173000");
        std::fs::write(&current_bak, b"current").unwrap();

        Database::prune_old_backups(&db_path, 5, Some(&current_bak));

        let mut remaining: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("studio.db.bak."))
            .collect();
        remaining.sort();
        assert_eq!(remaining.len(), 5);
        assert!(remaining.contains(&"studio.db.bak.20261211173000".to_string()));
        assert!(remaining.contains(&"studio.db.bak.20261201000009".to_string()));
        assert!(!remaining.contains(&"studio.db.bak.20261201000001".to_string()));
        assert!(db_path.exists());
    }

    #[test]
    fn deepdive_voice_profile_crud_works() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        assert_eq!(db.get_deepdive_voice_profile().unwrap(), None);

        let err = db
            .save_deepdive_voice_profile(&serde_json::json!(["not", "object"]))
            .unwrap_err();
        assert!(err.to_string().contains("object"));

        let profile = serde_json::json!({
            "speaker": "Kai",
            "threshold": 0.42,
            "enrolled_at": "2026-12-21T00:00:00Z"
        });
        db.save_deepdive_voice_profile(&profile).unwrap();
        assert_eq!(db.get_deepdive_voice_profile().unwrap(), Some(profile));

        let updated = serde_json::json!({
            "speaker": "Kai",
            "threshold": 0.55
        });
        db.save_deepdive_voice_profile(&updated).unwrap();
        assert_eq!(db.get_deepdive_voice_profile().unwrap(), Some(updated));

        db.clear_deepdive_voice_profile().unwrap();
        assert_eq!(db.get_deepdive_voice_profile().unwrap(), None);
    }

    #[test]
    fn deepdive_capture_visible_defaults_true_and_persists() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("studio.db");
        let db = Database::open_with_migrations(&db_path).unwrap();
        assert!(db.get_deepdive_capture_visible().unwrap());

        db.set_deepdive_capture_visible(false).unwrap();
        assert!(!db.get_deepdive_capture_visible().unwrap());
        drop(db);

        let reopened = Database::open_with_migrations(&db_path).unwrap();
        assert!(!reopened.get_deepdive_capture_visible().unwrap());

        reopened.set_deepdive_capture_visible(true).unwrap();
        assert!(reopened.get_deepdive_capture_visible().unwrap());
    }

    #[test]
    fn request_traces_and_provider_kind_normalization_work() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        let openai_kind: String = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT kind FROM providers WHERE id = 'openai'", [], |r| r.get(0))
            .unwrap();
        let groq_kind: String = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT kind FROM providers WHERE id = 'groq'", [], |r| r.get(0))
            .unwrap();
        let cf_kind: String = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT kind FROM providers WHERE id = 'cloudflare_ai'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(openai_kind, "openai");
        assert_eq!(groq_kind, "groq");
        assert_eq!(cf_kind, "cloudflare_workers_ai");

        record_request_trace(
            &db,
            &RequestTraceInput {
                trace_id: "run_trace_1".into(),
                component: "chat".into(),
                requested_model: Some("gemini-4-neon".into()),
                effective_model_id: Some("gemini-4-neon".into()),
                resolved_provider: Some("gemini_cloud".into()),
                resolved_model: Some("gemini-4-neon".into()),
                context_build_ms: 12,
                provider_ttft_ms: 340,
                total_ms: 820,
                status: "completed".into(),
                spans_json: serde_json::json!([{ "stage": "context_build", "ms": 12 }]).to_string(),
                ..Default::default()
            },
        )
        .unwrap();

        let rows = query_request_traces(&db, Some("run_trace_1"), None, Some(500), 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].resolved_provider.as_deref(), Some("gemini_cloud"));
        assert_eq!(rows[0].provider_ttft_ms, 340);
        let filtered_empty = query_request_traces(&db, Some("missing"), None, None, 10).unwrap();
        assert!(filtered_empty.is_empty());
    }
}
