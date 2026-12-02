use anyhow::{anyhow, Result};
use chrono::{Duration, Utc};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

use crate::db::Database;
use crate::security::dunce_canonicalize;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunMetricInput {
    pub run_id: String,
    pub conversation_id: Option<String>,
    pub workspace_root: Option<String>,
    pub provider_id: String,
    pub model_id: String,
    pub reasoning_effort: String,
    pub status: String, // "completed" | "failed" | "canceled"
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub cost_usd: f64,
    pub tokens_per_sec: f64,
    pub ttft_ms: u64,
    pub thinking_ms: u64,
    pub llm_ms: u64,
    pub tool_ms: u64,
    pub total_ms: u64,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalyticsSummary {
    pub total_runs: u64,
    pub completed_runs: u64,
    pub success_runs: u64,
    pub failed_runs: u64,
    pub error_runs: u64,
    pub error_count: u64,
    pub total_tokens: u64,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub avg_tokens_per_sec: f64,
    pub error_rate: f64,
    pub avg_latency_ms: f64,
    pub total_cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelAnalyticsRow {
    pub provider_id: String,
    pub model_id: String,
    pub runs: u64,
    pub failed_runs: u64,
    pub error_count: u64,
    pub total_tokens: u64,
    pub avg_tokens_per_sec: f64,
    pub avg_latency_ms: f64,
    pub error_rate: f64,
    pub total_cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectAnalyticsRow {
    pub workspace_root: String,
    pub runs: u64,
    pub failed_runs: u64,
    pub total_tokens: u64,
    pub error_rate: f64,
    pub total_cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyAnalyticsPoint {
    pub date: String,
    pub runs: u64,
    pub completed_runs: u64,
    pub failed_runs: u64,
    pub errors: u64,
    pub total_tokens: u64,
    pub avg_tokens_per_sec: f64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnalyticsReport {
    pub days: i64,
    pub workspace_root: Option<String>,
    pub summary: AnalyticsSummary,
    pub by_model: Vec<ModelAnalyticsRow>,
    pub by_project: Vec<ProjectAnalyticsRow>,
    pub daily_series: Vec<DailyAnalyticsPoint>,
}

fn normalize_ws_cmp(raw: &str) -> String {
    let p = Path::new(raw);
    let canon = dunce_canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = canon.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    {
        s.trim_end_matches('/').to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        s.trim_end_matches('/').to_string()
    }
}

pub fn record_run_metric(db: &Database, input: &RunMetricInput) -> Result<()> {
    let id = format!("rm_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let now = Utc::now().to_rfc3339();
    let total_tokens = if input.total_tokens > 0 {
        input.total_tokens
    } else {
        input.prompt_tokens.saturating_add(input.completion_tokens)
    };
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
    conn.execute(
        "INSERT INTO run_metrics(
            id, run_id, conversation_id, workspace_root, provider_id, model_id,
            reasoning_effort, status, prompt_tokens, completion_tokens, total_tokens,
            cost_usd, tokens_per_sec, ttft_ms, thinking_ms, llm_ms, tool_ms, total_ms,
            error_message, created_at
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)",
        params![
            id,
            input.run_id,
            input.conversation_id,
            input.workspace_root,
            input.provider_id,
            input.model_id,
            input.reasoning_effort,
            input.status,
            input.prompt_tokens as i64,
            input.completion_tokens as i64,
            total_tokens as i64,
            input.cost_usd,
            input.tokens_per_sec,
            input.ttft_ms as i64,
            input.thinking_ms as i64,
            input.llm_ms as i64,
            input.tool_ms as i64,
            input.total_ms as i64,
            input.error_message,
            now
        ],
    )?;
    Ok(())
}

struct RawMetricRow {
    workspace_root: Option<String>,
    provider_id: String,
    model_id: String,
    status: String,
    prompt_tokens: u64,
    completion_tokens: u64,
    total_tokens: u64,
    cost_usd: f64,
    tokens_per_sec: f64,
    total_ms: u64,
    created_at: String,
}

#[derive(Default)]
struct ModelAcc {
    provider_id: String,
    model_id: String,
    runs: u64,
    failed_runs: u64,
    total_tokens: u64,
    tps_sum: f64,
    latency_sum: u64,
    cost_sum: f64,
}

#[derive(Default)]
struct ProjectAcc {
    workspace_root: String,
    runs: u64,
    failed_runs: u64,
    total_tokens: u64,
    cost_sum: f64,
}

#[derive(Default)]
struct DayAcc {
    runs: u64,
    completed_runs: u64,
    failed_runs: u64,
    total_tokens: u64,
    tps_sum: f64,
    cost_sum: f64,
}

pub fn query_analytics(
    db: &Database,
    days: i64,
    workspace_root: Option<&str>,
) -> Result<AnalyticsReport> {
    let clamped_days = days.clamp(1, 365);
    let cutoff = (Utc::now() - Duration::days(clamped_days)).to_rfc3339();
    let ws_filter = workspace_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(normalize_ws_cmp);

    let rows: Vec<RawMetricRow> = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock poison"))?;
        let mut stmt = conn.prepare(
            "SELECT workspace_root, provider_id, model_id, status,
                    prompt_tokens, completion_tokens, total_tokens,
                    cost_usd, tokens_per_sec, total_ms, created_at
             FROM run_metrics
             WHERE created_at >= ?1
             ORDER BY created_at ASC",
        )?;
        let collected: Vec<RawMetricRow> = stmt
            .query_map(params![cutoff], |r| {
                Ok(RawMetricRow {
                    workspace_root: r.get(0)?,
                    provider_id: r.get(1)?,
                    model_id: r.get(2)?,
                    status: r.get(3)?,
                    prompt_tokens: r.get::<_, i64>(4).unwrap_or(0).max(0) as u64,
                    completion_tokens: r.get::<_, i64>(5).unwrap_or(0).max(0) as u64,
                    total_tokens: r.get::<_, i64>(6).unwrap_or(0).max(0) as u64,
                    cost_usd: r.get::<_, f64>(7).unwrap_or(0.0),
                    tokens_per_sec: r.get::<_, f64>(8).unwrap_or(0.0),
                    total_ms: r.get::<_, i64>(9).unwrap_or(0).max(0) as u64,
                    created_at: r.get(10)?,
                })
            })?
            .filter_map(|x| x.ok())
            .filter(|row| match &ws_filter {
                Some(target) => row
                    .workspace_root
                    .as_deref()
                    .map(normalize_ws_cmp)
                    .as_deref()
                    == Some(target.as_str()),
                None => true,
            })
            .collect();
        collected
    };

    let mut total_runs = 0u64;
    let mut completed_runs = 0u64;
    let mut failed_runs = 0u64;
    let mut total_tokens = 0u64;
    let mut prompt_tokens = 0u64;
    let mut completion_tokens = 0u64;
    let mut tps_sum = 0.0f64;
    let mut latency_sum = 0u64;
    let mut total_cost_usd = 0.0f64;

    let mut by_model_map: BTreeMap<(String, String), ModelAcc> = BTreeMap::new();
    let mut by_proj_map: BTreeMap<String, ProjectAcc> = BTreeMap::new();
    let mut daily_map: BTreeMap<String, DayAcc> = BTreeMap::new();

    for r in rows {
        total_runs += 1;
        let is_failed = r.status.eq_ignore_ascii_case("failed") || r.status.eq_ignore_ascii_case("error");
        let is_completed = r.status.eq_ignore_ascii_case("completed") || r.status.eq_ignore_ascii_case("done");
        if is_failed {
            failed_runs += 1;
        } else if is_completed {
            completed_runs += 1;
        }

        total_tokens = total_tokens.saturating_add(r.total_tokens);
        prompt_tokens = prompt_tokens.saturating_add(r.prompt_tokens);
        completion_tokens = completion_tokens.saturating_add(r.completion_tokens);
        tps_sum += r.tokens_per_sec.max(0.0);
        latency_sum = latency_sum.saturating_add(r.total_ms);
        total_cost_usd += r.cost_usd.max(0.0);

        let m_acc = by_model_map
            .entry((r.provider_id.clone(), r.model_id.clone()))
            .or_insert_with(|| ModelAcc {
                provider_id: r.provider_id.clone(),
                model_id: r.model_id.clone(),
                ..Default::default()
            });
        m_acc.runs += 1;
        if is_failed {
            m_acc.failed_runs += 1;
        }
        m_acc.total_tokens += r.total_tokens;
        m_acc.tps_sum += r.tokens_per_sec.max(0.0);
        m_acc.latency_sum += r.total_ms;
        m_acc.cost_sum += r.cost_usd.max(0.0);

        let proj_label = r
            .workspace_root
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "(global)".to_string());
        let proj_key = normalize_ws_cmp(&proj_label);
        let p_acc = by_proj_map
            .entry(proj_key)
            .or_insert_with(|| ProjectAcc {
                workspace_root: proj_label,
                ..Default::default()
            });
        p_acc.runs += 1;
        if is_failed {
            p_acc.failed_runs += 1;
        }
        p_acc.total_tokens += r.total_tokens;
        p_acc.cost_sum += r.cost_usd.max(0.0);

        let date_str = r.created_at.get(..10).unwrap_or("1970-01-01").to_string();
        let d_acc = daily_map.entry(date_str).or_default();
        d_acc.runs += 1;
        if is_failed {
            d_acc.failed_runs += 1;
        } else if is_completed {
            d_acc.completed_runs += 1;
        }
        d_acc.total_tokens += r.total_tokens;
        d_acc.tps_sum += r.tokens_per_sec.max(0.0);
        d_acc.cost_sum += r.cost_usd.max(0.0);
    }

    let summary = AnalyticsSummary {
        total_runs,
        completed_runs,
        success_runs: completed_runs,
        failed_runs,
        error_runs: failed_runs,
        error_count: failed_runs,
        total_tokens,
        prompt_tokens,
        completion_tokens,
        avg_tokens_per_sec: if total_runs > 0 {
            tps_sum / total_runs as f64
        } else {
            0.0
        },
        error_rate: if total_runs > 0 {
            failed_runs as f64 / total_runs as f64
        } else {
            0.0
        },
        avg_latency_ms: if total_runs > 0 {
            latency_sum as f64 / total_runs as f64
        } else {
            0.0
        },
        total_cost_usd,
    };

    let mut by_model: Vec<ModelAnalyticsRow> = by_model_map
        .into_values()
        .map(|m| ModelAnalyticsRow {
            provider_id: m.provider_id,
            model_id: m.model_id,
            runs: m.runs,
            failed_runs: m.failed_runs,
            error_count: m.failed_runs,
            total_tokens: m.total_tokens,
            avg_tokens_per_sec: if m.runs > 0 {
                m.tps_sum / m.runs as f64
            } else {
                0.0
            },
            avg_latency_ms: if m.runs > 0 {
                m.latency_sum as f64 / m.runs as f64
            } else {
                0.0
            },
            error_rate: if m.runs > 0 {
                m.failed_runs as f64 / m.runs as f64
            } else {
                0.0
            },
            total_cost_usd: m.cost_sum,
        })
        .collect();
    by_model.sort_by(|a, b| b.total_tokens.cmp(&a.total_tokens).then_with(|| b.runs.cmp(&a.runs)));

    let mut by_project: Vec<ProjectAnalyticsRow> = by_proj_map
        .into_values()
        .map(|p| ProjectAnalyticsRow {
            workspace_root: p.workspace_root,
            runs: p.runs,
            failed_runs: p.failed_runs,
            total_tokens: p.total_tokens,
            error_rate: if p.runs > 0 {
                p.failed_runs as f64 / p.runs as f64
            } else {
                0.0
            },
            total_cost_usd: p.cost_sum,
        })
        .collect();
    by_project.sort_by(|a, b| b.runs.cmp(&a.runs));

    let daily_series: Vec<DailyAnalyticsPoint> = daily_map
        .into_iter()
        .map(|(date, d)| DailyAnalyticsPoint {
            date,
            runs: d.runs,
            completed_runs: d.completed_runs,
            failed_runs: d.failed_runs,
            errors: d.failed_runs,
            total_tokens: d.total_tokens,
            avg_tokens_per_sec: if d.runs > 0 {
                d.tps_sum / d.runs as f64
            } else {
                0.0
            },
            cost_usd: d.cost_sum,
        })
        .collect();

    Ok(AnalyticsReport {
        days: clamped_days,
        workspace_root: workspace_root.map(String::from),
        summary,
        by_model,
        by_project,
        daily_series,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn analytics_records_and_aggregates_runs_accurately() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();

        record_run_metric(
            &db,
            &RunMetricInput {
                run_id: "run_1".into(),
                conversation_id: Some("c1".into()),
                workspace_root: Some(dir.path().to_string_lossy().to_string()),
                provider_id: "openai".into(),
                model_id: "gpt-4o".into(),
                reasoning_effort: "adaptive".into(),
                status: "completed".into(),
                prompt_tokens: 100,
                completion_tokens: 50,
                total_tokens: 150,
                cost_usd: 0.01,
                tokens_per_sec: 40.0,
                ttft_ms: 120,
                thinking_ms: 80,
                llm_ms: 500,
                tool_ms: 50,
                total_ms: 600,
                error_message: None,
            },
        )
        .unwrap();

        record_run_metric(
            &db,
            &RunMetricInput {
                run_id: "run_2".into(),
                conversation_id: Some("c1".into()),
                workspace_root: Some(dir.path().to_string_lossy().to_string()),
                provider_id: "openai".into(),
                model_id: "gpt-4o".into(),
                reasoning_effort: "high".into(),
                status: "failed".into(),
                prompt_tokens: 20,
                completion_tokens: 0,
                total_tokens: 20,
                cost_usd: 0.0,
                tokens_per_sec: 0.0,
                ttft_ms: 0,
                thinking_ms: 0,
                llm_ms: 200,
                tool_ms: 0,
                total_ms: 200,
                error_message: Some("timeout".into()),
            },
        )
        .unwrap();

        let report = query_analytics(&db, 7, None).unwrap();
        assert_eq!(report.summary.total_runs, 2);
        assert_eq!(report.summary.completed_runs, 1);
        assert_eq!(report.summary.failed_runs, 1);
        assert_eq!(report.summary.total_tokens, 170);
        assert!((report.summary.error_rate - 0.5).abs() < 1e-6);
        assert_eq!(report.by_model.len(), 1);
        assert_eq!(report.by_model[0].model_id, "gpt-4o");
        assert_eq!(report.daily_series.len(), 1);
    }
}
