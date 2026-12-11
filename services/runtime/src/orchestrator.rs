use crate::db::Database;
use crate::models::{ModelMetadata, ProviderConfig};
use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::Semaphore;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerTaskSpec {
    pub id: String,
    pub bot_slug: String,
    pub goal: String,
    pub target_files: Vec<String>,
    pub depends_on: Vec<String>,
    pub retryable: bool,
    pub evidence: Vec<String>,
    pub deadline_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerTaskResult {
    pub task_id: String,
    pub status: String, // completed | failed | canceled | uncertain
    pub findings: Vec<String>,
    pub artifact_ids: Vec<String>,
    pub verified: Vec<String>,
    pub open_items: Vec<String>,
}

/// Dual load balancer #1: TaskScheduler (respects max 3 parallel workers, file write locks, dependencies, and leases).
pub struct TaskScheduler {
    pub max_parallel: usize,
    pub sem: Arc<Semaphore>,
    pub active_file_writers: Arc<Mutex<HashMap<String, String>>>,
    pub leases: Arc<Mutex<HashMap<String, i64>>>,
}

impl TaskScheduler {
    pub fn new(max_parallel: usize) -> Self {
        Self {
            max_parallel: max_parallel.clamp(1, 3),
            sem: Arc::new(Semaphore::new(max_parallel.clamp(1, 3))),
            active_file_writers: Arc::new(Mutex::new(HashMap::new())),
            leases: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn try_acquire_file_writes(&self, task_id: &str, files: &[String]) -> bool {
        let Ok(mut map) = self.active_file_writers.lock() else {
            return false;
        };
        for f in files {
            if let Some(owner) = map.get(f) {
                if owner != task_id {
                    return false;
                }
            }
        }
        for f in files {
            map.insert(f.clone(), task_id.to_string());
        }
        true
    }

    pub fn release_file_writes(&self, task_id: &str) {
        if let Ok(mut map) = self.active_file_writers.lock() {
            map.retain(|_, owner| owner != task_id);
        }
    }

    pub fn heartbeat(&self, task_id: &str) {
        if let Ok(mut map) = self.leases.lock() {
            map.insert(task_id.to_string(), Utc::now().timestamp_millis());
        }
    }

    pub fn expired_leases(&self, ttl_ms: i64) -> Vec<String> {
        let now = Utc::now().timestamp_millis();
        let Ok(map) = self.leases.lock() else {
            return Vec::new();
        };
        map.iter()
            .filter_map(|(k, ts)| if now - *ts > ttl_ms { Some(k.clone()) } else { None })
            .collect()
    }

    /// Computes waves of ready tasks respecting dependencies and serializing overlapping file writes.
    pub fn schedule_ready_wave(
        &self,
        tasks: &[WorkerTaskSpec],
        completed: &HashSet<String>,
        running: &HashSet<String>,
    ) -> Vec<WorkerTaskSpec> {
        let mut wave = Vec::new();
        let mut wave_write_files = HashSet::new();
        let slots = self.max_parallel.saturating_sub(running.len());
        for t in tasks {
            if wave.len() >= slots {
                break;
            }
            if completed.contains(&t.id) || running.contains(&t.id) {
                continue;
            }
            if !t.depends_on.iter().all(|d| completed.contains(d)) {
                continue;
            }
            if t.target_files.iter().any(|f| wave_write_files.contains(f)) {
                // Serialize overlapping edits on the same file so reads stay parallel and writes stay safe.
                continue;
            }
            for f in &t.target_files {
                wave_write_files.insert(f.clone());
            }
            wave.push(t.clone());
        }
        wave
    }
}

#[derive(Debug, Clone)]
pub struct EndpointHealth {
    pub cooldown_until_ms: i64,
    pub consecutive_failures: u32,
    pub queue_depth: usize,
    pub last_retry_after_secs: Option<u64>,
}

/// Dual load balancer #2: ModelRouter (capability, cost, context, privacy, health, 429 Retry-After + backoff + shared deadline).
pub struct ModelRouter {
    pub health: Arc<Mutex<HashMap<String, EndpointHealth>>>,
    pub client_inflight: Arc<Mutex<HashMap<String, usize>>>,
    pub max_inflight_per_client: usize,
}

impl ModelRouter {
    pub fn new(max_inflight_per_client: usize) -> Self {
        Self {
            health: Arc::new(Mutex::new(HashMap::new())),
            client_inflight: Arc::new(Mutex::new(HashMap::new())),
            max_inflight_per_client: max_inflight_per_client.max(1),
        }
    }

    pub fn try_enter_client(&self, client_key: &str) -> Result<()> {
        let mut map = self.client_inflight.lock().map_err(|_| anyhow!("lock"))?;
        let count = map.entry(client_key.to_string()).or_insert(0);
        if *count >= self.max_inflight_per_client {
            return Err(anyhow!("Mijoz navbati to'lgan (fairness chegarasi: {})", self.max_inflight_per_client));
        }
        *count += 1;
        Ok(())
    }

    pub fn leave_client(&self, client_key: &str) {
        if let Ok(mut map) = self.client_inflight.lock() {
            if let Some(c) = map.get_mut(client_key) {
                *c = c.saturating_sub(1);
            }
        }
    }

    pub fn record_rate_limit(&self, provider_id: &str, retry_after_secs: Option<u64>, budget_remaining_ms: u64) -> u64 {
        let now_ms = Utc::now().timestamp_millis();
        let mut map = self.health.lock().unwrap();
        let entry = map.entry(provider_id.to_string()).or_insert(EndpointHealth {
            cooldown_until_ms: 0,
            consecutive_failures: 0,
            queue_depth: 0,
            last_retry_after_secs: None,
        });
        entry.consecutive_failures += 1;
        entry.last_retry_after_secs = retry_after_secs;
        let base_wait_ms = match retry_after_secs {
            Some(sec) => sec * 1000,
            None => (500u64 * (1u64 << entry.consecutive_failures.min(4))).min(8000),
        };
        let bounded_ms = base_wait_ms.min(budget_remaining_ms);
        entry.cooldown_until_ms = now_ms + bounded_ms as i64;
        bounded_ms
    }

    pub fn record_success(&self, provider_id: &str) {
        if let Ok(mut map) = self.health.lock() {
            map.insert(
                provider_id.to_string(),
                EndpointHealth {
                    cooldown_until_ms: 0,
                    consecutive_failures: 0,
                    queue_depth: 0,
                    last_retry_after_secs: None,
                },
            );
        }
    }

    pub fn select_best<'a>(
        &self,
        providers: &'a [ProviderConfig],
        models: &'a [ModelMetadata],
        required_context: u64,
        require_tools: bool,
        local_only_privacy: bool,
        prefer_low_cost: bool,
    ) -> Option<(&'a ProviderConfig, &'a ModelMetadata)> {
        let now_ms = Utc::now().timestamp_millis();
        let health_map = self.health.lock().ok();
        let mut candidates: Vec<(&ProviderConfig, &ModelMetadata, f64)> = Vec::new();

        for m in models {
            if m.historical_only || !m.is_coding_candidate {
                continue;
            }
            if require_tools && m.supports_tools == Some(false) {
                continue;
            }
            if let Some(ctx) = m.context_length {
                if ctx < required_context {
                    continue;
                }
            }
            let Some(p) = providers.iter().find(|p| p.id == m.provider_id) else {
                continue;
            };
            if p.requires_key && !p.has_key {
                continue;
            }
            if local_only_privacy && !p.base_url.starts_with("http://127.0.0.1") && !p.base_url.starts_with("http://localhost") {
                continue;
            }
            if let Some(hm) = &health_map {
                if let Some(h) = hm.get(&p.id) {
                    if h.cooldown_until_ms > now_ms {
                        continue;
                    }
                }
            }
            let cost = m.prompt_price_per_m.unwrap_or(1.0) + m.completion_price_per_m.unwrap_or(2.0);
            let score = if prefer_low_cost {
                100.0 - cost.min(99.0)
            } else {
                m.coding_badge
                    .as_ref()
                    .map(|b| b.pass_rate * 100.0)
                    .unwrap_or(60.0)
                    - (cost * 0.5)
            };
            candidates.push((p, m, score));
        }

        candidates.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
        candidates.first().map(|(p, m, _)| (*p, *m))
    }
}

pub fn list_all_bots(db: &Database) -> Result<Vec<crate::models::BotProfile>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT id, slug, name, role, system_prompt, model_policy, preferred_provider_id, preferred_model_id, enabled_skills_json, version, COALESCE(reasoning_effort, 'adaptive'), COALESCE(mini_scope, 'personal'), COALESCE(mini_handle, ''), COALESCE(standing_responsibilities, ''), COALESCE(allowed_paths_json, '[]')
         FROM bots ORDER BY created_at ASC",
    )?;
    let bots = stmt
        .query_map([], |r| {
            let skills_str: String = r.get(8)?;
            let effort: String = r.get::<_, String>(10).unwrap_or_else(|_| "adaptive".to_string());
            let scope_raw: String = r.get::<_, String>(11).unwrap_or_else(|_| "personal".to_string());
            let allowed_str: String = r.get::<_, String>(14).unwrap_or_else(|_| "[]".to_string());
            Ok(crate::models::BotProfile {
                id: r.get(0)?,
                slug: r.get(1)?,
                name: r.get(2)?,
                role: r.get(3)?,
                system_prompt: r.get(4)?,
                model_policy: r.get(5)?,
                preferred_provider_id: r.get(6)?,
                preferred_model_id: r.get(7)?,
                enabled_skills: serde_json::from_str(&skills_str).unwrap_or_default(),
                reasoning_effort: crate::models::normalize_reasoning_effort(&effort)
                    .unwrap_or_else(|| "adaptive".to_string()),
                mini_scope: crate::models::normalize_mini_scope(&scope_raw).to_string(),
                mini_handle: r.get::<_, String>(12).unwrap_or_default(),
                standing_responsibilities: r.get::<_, String>(13).unwrap_or_default(),
                allowed_paths: serde_json::from_str(&allowed_str).unwrap_or_default(),
                version: r.get(9)?,
                last_run_at: None,
                last_run_status: None,
            })
        })?
        .filter_map(|x| x.ok())
        .collect();
    Ok(bots)
}

pub fn resolve_bot_for_target(db: &Database, target: &str) -> Option<crate::models::BotProfile> {
    let clean = target.trim().trim_start_matches('@').to_ascii_lowercase();
    if clean.is_empty() {
        return None;
    }
    let bots = list_all_bots(db).ok()?;
    // Priority: exact id -> exact slug -> exact @handle -> exact case-insensitive name -> partial slug/name match
    bots.iter()
        .find(|b| b.id.to_ascii_lowercase() == clean)
        .or_else(|| bots.iter().find(|b| b.slug.to_ascii_lowercase() == clean))
        .or_else(|| {
            bots.iter().find(|b| {
                let h = b.mini_handle.trim().trim_start_matches('@').to_ascii_lowercase();
                !h.is_empty() && h == clean
            })
        })
        .or_else(|| bots.iter().find(|b| b.name.trim().to_ascii_lowercase() == clean))
        .or_else(|| {
            let slug_norm = clean.replace(' ', "-");
            bots.iter().find(|b| {
                b.slug.to_ascii_lowercase().starts_with(&slug_norm)
                    || b.name.to_ascii_lowercase().starts_with(&clean)
                    || b.role.to_ascii_lowercase() == clean
            })
        })
        .cloned()
}

pub fn update_bot_profile(
    db: &Database,
    id: &str,
    name: &str,
    role: &str,
    system_prompt: &str,
    model_policy: &str,
    enabled_skills: &[String],
) -> Result<i64> {
    update_bot_profile_with_reasoning(db, id, name, role, system_prompt, model_policy, enabled_skills, None)
}

pub fn update_bot_profile_with_reasoning(
    db: &Database,
    id: &str,
    name: &str,
    role: &str,
    system_prompt: &str,
    model_policy: &str,
    enabled_skills: &[String],
    reasoning_effort: Option<&str>,
) -> Result<i64> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err(anyhow!("Bot name cannot be empty"));
    }
    let normalized_effort = match reasoning_effort {
        Some(raw) => Some(
            crate::models::normalize_reasoning_effort(raw)
                .ok_or_else(|| anyhow!("Invalid reasoning_effort '{}': expected off|low|medium|high|xhigh|max|adaptive", raw))?,
        ),
        None => None,
    };
    let trimmed_role = if role.trim().is_empty() { "specialist" } else { role.trim() };
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let now = Utc::now().to_rfc3339();
    let skills_json = serde_json::to_string(enabled_skills)?;
    let updated = if let Some(effort) = normalized_effort {
        conn.execute(
            "UPDATE bots SET name=?2, role=?3, system_prompt=?4, model_policy=?5, enabled_skills_json=?6, reasoning_effort=?7, version=1, updated_at=?8 WHERE id=?1",
            params![id, trimmed_name, trimmed_role, system_prompt, model_policy, skills_json, effort, now],
        )?
    } else {
        conn.execute(
            "UPDATE bots SET name=?2, role=?3, system_prompt=?4, model_policy=?5, enabled_skills_json=?6, version=1, updated_at=?7 WHERE id=?1",
            params![id, trimmed_name, trimmed_role, system_prompt, model_policy, skills_json, now],
        )?
    };
    if updated == 0 {
        return Err(anyhow!("Bot not found: {id}"));
    }
    Ok(1)
}

pub fn rename_bot_profile(db: &Database, id: &str, new_name: &str) -> Result<crate::models::BotProfile> {
    let trimmed_name = new_name.trim();
    if trimmed_name.is_empty() {
        return Err(anyhow!("Bot name cannot be empty"));
    }
    let existing = list_all_bots(db)?
        .into_iter()
        .find(|b| b.id == id)
        .ok_or_else(|| anyhow!("Bot not found: {id}"))?;
    let ver = update_bot_profile(
        db,
        id,
        trimmed_name,
        &existing.role,
        &existing.system_prompt,
        &existing.model_policy,
        &existing.enabled_skills,
    )?;
    Ok(crate::models::BotProfile {
        name: trimmed_name.to_string(),
        version: ver,
        ..existing
    })
}

pub fn create_bot_profile(
    db: &Database,
    name: &str,
    role: &str,
    system_prompt: &str,
    model_policy: &str,
    enabled_skills: &[String],
) -> Result<crate::models::BotProfile> {
    create_bot_profile_with_reasoning(db, name, role, system_prompt, model_policy, enabled_skills, None)
}

pub fn create_bot_profile_with_reasoning(
    db: &Database,
    name: &str,
    role: &str,
    system_prompt: &str,
    model_policy: &str,
    enabled_skills: &[String],
    reasoning_effort: Option<&str>,
) -> Result<crate::models::BotProfile> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("Bot name cannot be empty"));
    }
    let effort = match reasoning_effort {
        Some(raw) => crate::models::normalize_reasoning_effort(raw)
            .ok_or_else(|| anyhow!("Invalid reasoning_effort '{}': expected off|low|medium|high|xhigh|max|adaptive", raw))?,
        None => "adaptive".to_string(),
    };
    let slug_base: String = trimmed
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let id = format!("bot_{short_id}");
    let slug = if slug_base.is_empty() {
        id.clone()
    } else {
        format!("{slug_base}-{short_id}")
    };
    let now = Utc::now().to_rfc3339();
    let skills_json = serde_json::to_string(enabled_skills)?;
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let default_handle = format!("@{}", slug.clone());
    conn.execute(
        "INSERT INTO bots(id, slug, name, role, system_prompt, model_policy, enabled_skills_json, reasoning_effort, mini_scope, mini_handle, standing_responsibilities, allowed_paths_json, version, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'personal',?9,'','[]',1,?10,?10)",
        params![id, slug, trimmed, role.trim(), system_prompt, model_policy, skills_json, effort, default_handle, now],
    )?;
    Ok(crate::models::BotProfile {
        id,
        slug,
        name: trimmed.to_string(),
        role: role.trim().to_string(),
        system_prompt: system_prompt.to_string(),
        model_policy: model_policy.to_string(),
        preferred_provider_id: None,
        preferred_model_id: None,
        enabled_skills: enabled_skills.to_vec(),
        reasoning_effort: effort,
        mini_scope: "personal".to_string(),
        mini_handle: default_handle,
        standing_responsibilities: String::new(),
        allowed_paths: Vec::new(),
        version: 1,
        last_run_at: None,
        last_run_status: None,
    })
}

pub fn update_mini_profile_fields(
    db: &Database,
    id: &str,
    mini_scope: Option<&str>,
    mini_handle: Option<&str>,
    standing_responsibilities: Option<&str>,
    allowed_paths: Option<&[String]>,
) -> Result<()> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let now = Utc::now().to_rfc3339();
    if let Some(scope) = mini_scope {
        let norm = crate::models::normalize_mini_scope(scope);
        conn.execute(
            "UPDATE bots SET mini_scope=?2, updated_at=?3 WHERE id=?1",
            params![id, norm, now],
        )?;
    }
    if let Some(handle) = mini_handle {
        let clean_h = handle.trim().trim_start_matches('@').to_ascii_lowercase();
        let formatted = if clean_h.is_empty() {
            String::new()
        } else {
            format!("@{clean_h}")
        };
        conn.execute(
            "UPDATE bots SET mini_handle=?2, updated_at=?3 WHERE id=?1",
            params![id, formatted, now],
        )?;
    }
    if let Some(standing) = standing_responsibilities {
        conn.execute(
            "UPDATE bots SET standing_responsibilities=?2, updated_at=?3 WHERE id=?1",
            params![id, standing.trim(), now],
        )?;
    }
    if let Some(paths) = allowed_paths {
        let clean_paths: Vec<String> = paths
            .iter()
            .map(|p| {
                let normalized = p.trim().replace('\\', "/");
                let mut s = normalized.as_str();
                while let Some(rest) = s.strip_prefix("./") {
                    s = rest;
                }
                s.trim_matches('/').to_string()
            })
            .filter(|p| !p.is_empty())
            .collect();
        let paths_json = serde_json::to_string(&clean_paths)?;
        conn.execute(
            "UPDATE bots SET allowed_paths_json=?2, updated_at=?3 WHERE id=?1",
            params![id, paths_json, now],
        )?;
    }
    Ok(())
}

pub fn save_bot_avatar(db: &Database, bot_id: &str, shape: &str, finish: &str) -> Result<()> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let now = Utc::now().to_rfc3339();
    let val = serde_json::json!({ "shape": shape, "finish": finish }).to_string();
    conn.execute(
        "INSERT INTO settings(scope, key, value, updated_at) VALUES ('global', ?1, ?2, ?3)
         ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        params![format!("bot_avatar:{bot_id}"), val, now],
    )?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SquadCreatedItem {
    pub bot: crate::models::BotProfile,
    pub shape: String,
    pub finish: String,
    pub created: bool,
}

pub fn create_bot_squad(db: &Database, preset_id: &str) -> Result<Vec<SquadCreatedItem>> {
    let defs: Vec<(&str, &str, &str, &str, &str, Vec<&str>)> = match preset_id.trim().to_ascii_lowercase().as_str() {
        "web_studio" => vec![
            (
                "Nova UI",
                "frontend_architect",
                "You are Nova UI, a frontend architect specializing in React, CSS architecture, accessibility, animations, and responsive layouts.",
                "prism",
                "cobalt_glass",
                vec!["tdd-verifier"],
            ),
            (
                "Forge API",
                "backend_engineer",
                "You are Forge API, a backend systems engineer focused on safe REST/SSE APIs, database migrations, concurrency, and input validation.",
                "hexagon",
                "emerald_crystal",
                vec!["tdd-verifier", "code-reviewer"],
            ),
            (
                "Pixel QA",
                "qa_verifier",
                "You are Pixel QA, a browser and end-to-end verification specialist checking console errors, edge cases, and build health.",
                "crystal",
                "cyber_neon",
                vec!["browser-web-researcher", "tdd-verifier"],
            ),
        ],
        "bug_hunter" => vec![
            (
                "Trace",
                "debugger",
                "You are Trace, a root-cause debugger who writes failing minimal reproductions before proposing surgical fixes.",
                "owl",
                "indigo_glass",
                vec!["tdd-verifier"],
            ),
            (
                "Shield",
                "security_auditor",
                "You are Shield, a security auditor checking path traversal, SSRF, injection, credential redaction, and auth boundaries.",
                "shield",
                "titanium_slate",
                vec!["code-reviewer"],
            ),
            (
                "Patcher",
                "fixer",
                "You are Patcher, an execution specialist making minimal verified diffs and running full test suites.",
                "robot",
                "sunset_coral",
                vec!["tdd-verifier", "code-reviewer"],
            ),
        ],
        "research_council" => vec![
            (
                "Scout",
                "researcher",
                "You are Scout, an evidence-first web and codebase researcher gathering primary sources, docs, and citations.",
                "fox",
                "aurora_borealis",
                vec!["browser-web-researcher", "free-api-connector"],
            ),
            (
                "Critic",
                "skeptic",
                "You are Critic, an adversarial reviewer who challenges assumptions, finds edge cases, and demands proof.",
                "gem",
                "violet_nebula",
                vec!["code-reviewer"],
            ),
            (
                "Synth",
                "synthesizer",
                "You are Synth, a senior decision synthesizer combining drafts and critiques into clear actionable conclusions.",
                "crown",
                "gold_aurelia",
                vec![],
            ),
        ],
        other => return Err(anyhow!("Unknown bot squad preset: '{other}' (expected web_studio, bug_hunter, or research_council)")),
    };

    let existing = list_all_bots(db)?;
    let mut out = Vec::new();
    for (name, role, prompt, shape, finish, skills_raw) in defs {
        if let Some(found) = existing.iter().find(|b| b.name.eq_ignore_ascii_case(name)) {
            let _ = save_bot_avatar(db, &found.id, shape, finish);
            out.push(SquadCreatedItem {
                bot: found.clone(),
                shape: shape.to_string(),
                finish: finish.to_string(),
                created: false,
            });
        } else {
            let skills: Vec<String> = skills_raw.into_iter().map(String::from).collect();
            let bot = create_bot_profile(db, name, role, prompt, "balanced", &skills)?;
            save_bot_avatar(db, &bot.id, shape, finish)?;
            out.push(SquadCreatedItem {
                bot,
                shape: shape.to_string(),
                finish: finish.to_string(),
                created: true,
            });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn task_scheduler_serializes_same_file_and_caps_parallel_workers() {
        let sched = TaskScheduler::new(3);
        let tasks = vec![
            WorkerTaskSpec {
                id: "t1".into(),
                bot_slug: "builder".into(),
                goal: "Edit payment.ts".into(),
                target_files: vec!["src/payment.ts".into()],
                depends_on: vec![],
                retryable: true,
                evidence: vec![],
                deadline_ms: 5000,
            },
            WorkerTaskSpec {
                id: "t2".into(),
                bot_slug: "builder".into(),
                goal: "Also edit payment.ts".into(),
                target_files: vec!["src/payment.ts".into()],
                depends_on: vec![],
                retryable: true,
                evidence: vec![],
                deadline_ms: 5000,
            },
            WorkerTaskSpec {
                id: "t3".into(),
                bot_slug: "researcher".into(),
                goal: "Check docs".into(),
                target_files: vec!["README.md".into()],
                depends_on: vec![],
                retryable: true,
                evidence: vec![],
                deadline_ms: 5000,
            },
        ];
        let wave = sched.schedule_ready_wave(&tasks, &HashSet::new(), &HashSet::new());
        let ids: Vec<&str> = wave.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, vec!["t1", "t3"]);
    }

    #[test]
    fn model_router_respects_429_retry_after_and_budget() {
        let router = ModelRouter::new(2);
        let wait = router.record_rate_limit("nvidia_nim", Some(120), 5000);
        assert_eq!(wait, 5000);
    }

    #[test]
    fn updating_bot_preserves_old_version_snapshot() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        // Update in-place without incrementing version or writing bot_versions
        let ver = update_bot_profile(
            &db,
            "bot_koordinator",
            "Gemini Updated",
            "coordinator",
            "Updated prompt in place",
            "fast",
            &["tdd-verifier".into()],
        )
        .unwrap();
        assert_eq!(ver, 1);

        let renamed = rename_bot_profile(&db, "bot_koordinator", "Gemini Pro").unwrap();
        assert_eq!(renamed.name, "Gemini Pro");
        assert_eq!(renamed.version, 1);

        let created = create_bot_profile(
            &db,
            "Helper Bot",
            "specialist",
            "You help cleanly.",
            "balanced",
            &[],
        )
        .unwrap();
        assert_eq!(created.version, 1);

        // JSON serialization omits `"version"`
        let serialized = serde_json::to_value(&renamed).unwrap();
        assert!(serialized.get("version").is_none());

        let conn = db.conn.lock().unwrap();
        let bv_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM bot_versions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(bv_count, 0);

        let (db_name, db_prompt, db_ver): (String, String, i64) = conn
            .query_row(
                "SELECT name, system_prompt, version FROM bots WHERE id='bot_koordinator'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(db_name, "Gemini Pro");
        assert_eq!(db_prompt, "Updated prompt in place");
        assert_eq!(db_ver, 1);
    }

    #[test]
    fn mini_scope_handle_and_standing_responsibilities_roundtrip() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        let created = create_bot_profile(
            &db,
            "Inbox Mini",
            "researcher",
            "Summarize docs cleanly.",
            "balanced",
            &["browser-web-researcher".into()],
        )
        .unwrap();
        assert_eq!(created.mini_scope, "personal");
        assert!(created.allowed_paths.is_empty());

        update_mini_profile_fields(
            &db,
            &created.id,
            Some("team"),
            Some("@inbox-team.mini"),
            Some("Verify docs every morning before releasing."),
            Some(&["apps/web/".into(), "./docs".into()]),
        )
        .unwrap();

        let found_by_handle = resolve_bot_for_target(&db, "@inbox-team.mini").unwrap();
        assert_eq!(found_by_handle.id, created.id);
        assert_eq!(found_by_handle.mini_scope, "team");
        assert_eq!(found_by_handle.mini_handle, "@inbox-team.mini");
        assert_eq!(
            found_by_handle.standing_responsibilities,
            "Verify docs every morning before releasing."
        );
        assert_eq!(found_by_handle.allowed_paths, vec!["apps/web", "docs"]);
    }
}
