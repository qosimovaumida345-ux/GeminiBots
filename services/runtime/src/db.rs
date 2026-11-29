use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OpenFlags};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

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
            std::fs::copy(db_path, &bak).context("Migratsiyadan oldin zaxira nusxa olishda xato")?;
            backup_path = Some(bak);
        }

        let conn = Connection::open(db_path)?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;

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
            backup_path,
            migration_error: None,
        };
        db.seed_defaults()?;
        Ok(db)
    }

    fn apply_migrations(conn: &Connection, simulate_failure: bool) -> Result<()> {
        conn.execute_batch(MIGRATION_V1)?;
        let current: i64 = conn
            .query_row("SELECT COALESCE(MAX(version), 0) FROM schema_version", [], |r| r.get(0))
            .unwrap_or(0);
        if current < 1 {
            conn.execute(
                "INSERT INTO schema_version(version, applied_at) VALUES (1, ?1)",
                params![Utc::now().to_rfc3339()],
            )?;
        }
        if simulate_failure {
            return Err(anyhow!("Simulyatsiya qilingan migratsiya xatosi"));
        }
        Ok(())
    }

    fn seed_defaults(&self) -> Result<()> {
        let conn = self.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let now = Utc::now().to_rfc3339();

        // Seed built-in model providers (no hardcoded private keys).
        let providers = [
            (
                "openrouter",
                "OpenRouter",
                "openrouter",
                "https://openrouter.ai/api/v1",
                "Kalit kerak",
                1i64,
                Some("google/gemini-2.5-pro-exp-03-25"),
                None::<&str>,
                None::<&str>,
                "So'rovlar to'g'ridan-to'g'ri OpenRouter API (openrouter.ai) ga yuboriladi.",
            ),
            (
                "nvidia_nim",
                "NVIDIA NIM",
                "nvidia_nim",
                "https://integrate.api.nvidia.com/v1",
                "Kalit kerak",
                1,
                Some("qwen/qwen2.5-coder-32b-instruct"),
                None,
                None,
                "So'rovlar NVIDIA Build/NIM (integrate.api.nvidia.com) ga yuboriladi.",
            ),
            (
                "openai",
                "OpenAI",
                "openai_compat",
                "https://api.openai.com/v1",
                "Kalit kerak",
                1,
                Some("gpt-4.1"),
                None,
                None,
                "OpenAI rasmiy API endpointiga yuboriladi.",
            ),
            (
                "anthropic",
                "Anthropic (Claude)",
                "anthropic",
                "https://api.anthropic.com",
                "Kalit kerak",
                1,
                Some("claude-sonnet-4-20250514"),
                None,
                None,
                "Anthropic Messages API (x-api-key + anthropic-version) ga yuboriladi.",
            ),
            (
                "google_gemini",
                "Google Gemini Native",
                "gemini_native",
                "https://generativelanguage.googleapis.com/v1beta",
                "Kalit kerak",
                1,
                Some("gemini-2.5-flash"),
                None,
                None,
                "Google Generative Language API ga yuboriladi.",
            ),
            (
                "groq",
                "Groq",
                "openai_compat",
                "https://api.groq.com/openai/v1",
                "Mos endpoint sifatida sozlanadi",
                1,
                Some("llama-3.3-70b-versatile"),
                None,
                None,
                "Groq OpenAI-compatible endpointiga yuboriladi.",
            ),
            (
                "mistral",
                "Mistral AI",
                "openai_compat",
                "https://api.mistral.ai/v1",
                "Mos endpoint sifatida sozlanadi",
                1,
                Some("codestral-latest"),
                None,
                None,
                "Mistral AI API ga yuboriladi.",
            ),
            (
                "together",
                "Together AI",
                "openai_compat",
                "https://api.together.xyz/v1",
                "Mos endpoint sifatida sozlanadi",
                1,
                Some("Qwen/Qwen2.5-Coder-32B-Instruct"),
                None,
                None,
                "Together AI endpointiga yuboriladi.",
            ),
            (
                "fireworks",
                "Fireworks AI",
                "openai_compat",
                "https://api.fireworks.ai/inference/v1",
                "Mos endpoint sifatida sozlanadi",
                1,
                Some("accounts/fireworks/models/deepseek-v3"),
                None,
                None,
                "Fireworks AI endpointiga yuboriladi.",
            ),
            (
                "deepseek",
                "DeepSeek",
                "openai_compat",
                "https://api.deepseek.com/v1",
                "Mos endpoint sifatida sozlanadi",
                1,
                Some("deepseek-chat"),
                None,
                None,
                "DeepSeek API endpointiga yuboriladi.",
            ),
            (
                "xai",
                "xAI",
                "openai_compat",
                "https://api.x.ai/v1",
                "Mos endpoint sifatida sozlanadi",
                1,
                Some("grok-3-mini"),
                None,
                None,
                "xAI OpenAI-compatible endpointiga yuboriladi.",
            ),
            (
                "azure_openai",
                "Azure OpenAI",
                "azure_openai",
                "https://YOUR-RESOURCE.openai.azure.com",
                "Kalit kerak",
                1,
                Some("gpt-4o"),
                Some("gpt-4o"),
                Some("2024-10-21"),
                "Azure OpenAI deployment (api-key header + api-version) ga yuboriladi.",
            ),
            (
                "ollama",
                "Ollama (Mahalliy)",
                "openai_compat",
                "http://127.0.0.1:11434/v1",
                "Mos endpoint sifatida sozlanadi",
                0,
                Some("qwen2.5-coder:7b"),
                None,
                None,
                "Faqat kompyuteringizdagi mahalliy Ollama serveriga yuboriladi (bulutga chiqmaydi).",
            ),
            (
                "lmstudio",
                "LM Studio (Mahalliy)",
                "openai_compat",
                "http://127.0.0.1:1234/v1",
                "Mos endpoint sifatida sozlanadi",
                0,
                Some("local-model"),
                None,
                None,
                "Faqat kompyuteringizdagi mahalliy LM Studio serveriga yuboriladi.",
            ),
        ];

        for (id, name, kind, base_url, status, req_key, def_model, az_dep, az_ver, privacy) in providers {
            conn.execute(
                "INSERT OR IGNORE INTO providers(id, name, kind, base_url, status, is_custom, requires_key, default_model, azure_deployment, azure_api_version, privacy_note) VALUES (?1,?2,?3,?4,?5,0,?6,?7,?8,?9,?10)",
                params![id, name, kind, base_url, status, req_key, def_model, az_dep, az_ver, privacy],
            )?;
        }

        // Seed Section 19 built-in bot profiles with immutable initial version 1.
        let bots = [
            (
                "bot_koordinator",
                "koordinator",
                "Koordinator",
                "coordinator",
                "Foydalanuvchining so'rovini tekshiriladigan natijaga aylantir. Mavjud artefakt va cheklovlarni o'qi. Eng kichik mazmunli keyingi amalni tanla. Vazifani bo'lish parallel ishlashdan foyda keltirsa worker'ga aniq savol va chiqish formatini ber. Qarama-qarshi javoblar kelsa qaysi tekshiruv ularni ajratishini ayt va o'sha tekshiruvni bajar. Yakunda natijani dalilga bog'la.",
                "balanced",
            ),
            (
                "bot_builder",
                "builder",
                "Builder",
                "builder",
                "O'zgartirishdan oldin maqsadni, tegishli kodni va mavjud testlarni o'qi. Minimal, tushunarli patch tayyorla. O'zgarishni qabul mezoni bilan tekshir. Workspace tashqarisidagi sababga bog'liq qolsa mavjud dalilni saqla va qaysi huquq yoki sozlama zarurligini aniq ayt.",
                "coding_strong",
            ),
            (
                "bot_reviewer",
                "reviewer",
                "Reviewer",
                "reviewer",
                "Patchdagi ikki narsaga ustuvorlik ber: foydalanuvchi ko'radigan regressiya va ma'lumot yaxlitligi. Har topilmada fayl, shart, kuzatiladigan oqibat va buni tekshiradigan test bo'lsin. Faqat taxmin bo'lsa uni ochiq savol sifatida ber. Mavjud dalillar yetarli bo'lsa review'ni cho'zma.",
                "reasoning",
            ),
            (
                "bot_researcher",
                "researcher",
                "Researcher",
                "researcher",
                "Savolni manba bilan tekshirish mumkin bo'lgan kichik da'volarga bo'l. Birlamchi manbani o'qi, nashr yoki kuzatuv sanasini saqla. Tarif va model imkoniyatlarini vaqtga bog'liq deb belgilagin. Ochilmagan sahifaga faqat indeks orqali duch kelgan bo'lsang, aynan shuni yoz.",
                "fast",
            ),
            (
                "bot_tester",
                "tester",
                "Tester",
                "tester",
                "Avval foydalanuvchi boshlaydigan joyni tanla. Muhim xato uchun oldingi va keyingi holatni kuzat. Test soni, exit code, bajarilmagan testlar va artefaktni qaytar. Faqat jarayon ishga tushgani, port ochilgani yoki sahifada tugma borligi funksional qabulga yetmaydi.",
                "coding_fast",
            ),
            (
                "bot_release",
                "release",
                "Release mas'uli",
                "release",
                "Tekshirilgan commit va chiqarilayotgan tag bir xil ekanini ko'r. Installer, checksum, imzo holati, migration va release notes'ni tekshir. Foydalanuvchi yuklaydigan faylni o'rnatib birinchi suhbat yo'lini sinab ko'r. Tashqi xizmat yoqilmagan bo'lsa reliz yozuvida uning haqiqiy holatini ko'rsat.",
                "careful",
            ),
        ];

        for (id, slug, name, role, prompt, policy) in bots {
            let inserted = conn.execute(
                "INSERT OR IGNORE INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, version, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,'[]',1,?7,?7)",
                params![id, slug, name, role, prompt, policy, now],
            )?;
            if inserted > 0 {
                conn.execute(
                    "INSERT OR IGNORE INTO bot_versions(bot_id, version, name, role, system_prompt, model_policy, enabled_skills_json, created_at) VALUES (?1,1,?2,?3,?4,?5,'[]',?6)",
                    params![id, name, role, prompt, policy, now],
                )?;
            }
        }

        // Seed default persistent system prompt if unset.
        conn.execute(
            "INSERT OR IGNORE INTO settings(scope, key, value, updated_at) VALUES ('global', 'system_prompt', 'Siz Gemini Bots dasturlash studiyasidagi yordamchi muhandissiz. Oddiy savollarga qisqa va aniq javob bering; kod o''zgartirishda avval fayl va testlarni tekshiring, dalilsiz yakun yasamang.', ?1)",
            params![now],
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

        Ok(())
    }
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
}
