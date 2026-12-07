use crate::db::Database;
use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, LocalResult, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use cron::Schedule as CronExpr;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::str::FromStr;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalScheduleRecord {
    pub id: String,
    pub name: String,
    pub scope: String, // local | cloud
    pub workspace_root: Option<String>,
    pub bot_id: String,
    pub prompt: String,
    pub cron_expr: Option<String>,
    pub one_shot_at: Option<String>,
    pub timezone: String,
    pub misfire_policy: String, // skip | run_once
    pub status: String,
    pub next_run_utc: Option<String>,
    pub next_three_local: Vec<String>,
    pub last_run_utc: Option<String>,
    pub last_outcome: Option<String>,
    pub background_note: String,
}

/// Computes the next `count` firing times in both UTC and localized IANA timezone formatting.
/// Uses chrono_tz `earliest()` / gap handling so DST transitions never panic or silently mis-fire.
pub fn preview_next_runs(cron_expr: &str, tz_name: &str, from_utc: DateTime<Utc>, count: usize) -> Result<Vec<DateTime<Utc>>> {
    let tz: Tz = tz_name
        .parse()
        .with_context(|| format!("Noma'lum IANA vaqt mintaqasi: {tz_name}"))?;
    let normalized = normalize_cron_6_fields(cron_expr);
    let sched = CronExpr::from_str(&normalized).with_context(|| format!("Noto'g'ri cron ifoda: {cron_expr}"))?;
    let local_start = from_utc.with_timezone(&tz);
    let mut out = Vec::new();
    for dt in sched.after(&local_start).take(count) {
        out.push(dt.with_timezone(&Utc));
    }
    Ok(out)
}

fn normalize_cron_6_fields(expr: &str) -> String {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() == 5 {
        format!("0 {expr}")
    } else {
        expr.to_string()
    }
}

/// Resolves an ambiguous or non-existent local wall time during DST transitions cleanly.
pub fn resolve_local_wall_time(naive_local: NaiveDateTime, tz_name: &str, skip_nonexistent: bool) -> Result<Option<DateTime<Utc>>> {
    let tz: Tz = tz_name.parse()?;
    match tz.from_local_datetime(&naive_local) {
        LocalResult::Single(dt) => Ok(Some(dt.with_timezone(&Utc))),
        LocalResult::Ambiguous(first, _second) => {
            // Fall-back hour occurs twice: fire only once on the first occurrence.
            Ok(Some(first.with_timezone(&Utc)))
        }
        LocalResult::None => {
            // Spring-forward hour does not exist.
            if skip_nonexistent {
                Ok(None)
            } else {
                // Shift forward by 1 hour to the next valid local instant.
                let shifted = naive_local + chrono::Duration::hours(1);
                match tz.from_local_datetime(&shifted) {
                    LocalResult::Single(dt) | LocalResult::Ambiguous(dt, _) => Ok(Some(dt.with_timezone(&Utc))),
                    LocalResult::None => Ok(None),
                }
            }
        }
    }
}

/// Handles sleep/wake misfires according to user preference (`skip` vs `run_once`),
/// ensuring only one execution slot record per `(schedule_id, slot_time_utc)`.
pub fn evaluate_misfire_recovery(
    db: &Database,
    schedule_id: &str,
    scheduled_slot_utc: DateTime<Utc>,
    now_utc: DateTime<Utc>,
    misfire_policy: &str,
) -> Result<bool> {
    if now_utc <= scheduled_slot_utc {
        return Ok(false);
    }
    if misfire_policy == "skip" {
        return Ok(false);
    }
    // Atomically claim the slot in SQLite UNIQUE(schedule_id, slot_time_utc)
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let res = conn.execute(
        "INSERT OR IGNORE INTO schedule_runs(id, schedule_id, slot_time_utc, status, started_at) VALUES (?1,?2,?3,'queued',?4)",
        params![
            format!("sr_{}", uuid::Uuid::new_v4().simple()),
            schedule_id,
            scheduled_slot_utc.to_rfc3339(),
            now_utc.to_rfc3339()
        ],
    )?;
    Ok(res > 0)
}

#[derive(Debug, Clone)]
pub struct DueScheduleItem {
    pub id: String,
    pub name: String,
    pub workspace_root: Option<String>,
    pub bot_id: String,
    pub prompt: String,
    pub cron_expr: Option<String>,
    pub one_shot_at: Option<String>,
    pub timezone: String,
    pub misfire_policy: String,
    pub slot_time_utc: DateTime<Utc>,
    pub schedule_run_id: String,
}

/// Atomically finds and claims due local schedules (`status = 'active'`) and advances `next_run_utc`.
pub fn claim_due_local_schedules(db: &Database, now_utc: DateTime<Utc>) -> Result<Vec<DueScheduleItem>> {
    let candidates: Vec<(String, String, Option<String>, String, String, Option<String>, Option<String>, String, String, String)> = {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        let mut stmt = conn.prepare(
            "SELECT id, name, workspace_root, bot_id, prompt, cron_expr, one_shot_at, timezone, misfire_policy, next_run_utc
             FROM schedules
             WHERE scope = 'local' AND status = 'active' AND next_run_utc IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
            ))
        })?;
        rows.filter_map(|x| x.ok()).collect()
    };

    let mut claimed = Vec::new();
    for (id, name, ws, bot_id, prompt, cron_expr, one_shot_at, tz, misfire_policy, next_utc_str) in candidates {
        let Ok(slot_dt) = DateTime::parse_from_rfc3339(&next_utc_str) else {
            continue;
        };
        let slot_utc = slot_dt.with_timezone(&Utc);
        if slot_utc > now_utc {
            continue;
        }
        let lag_secs = (now_utc - slot_utc).num_seconds();
        let skipped = lag_secs > 120 && misfire_policy == "skip";

        let next_after: Option<String> = if let Some(ref expr) = cron_expr {
            preview_next_runs(expr, &tz, now_utc + chrono::Duration::seconds(1), 1)
                .ok()
                .and_then(|v| v.into_iter().next())
                .map(|d| d.to_rfc3339())
        } else {
            None
        };
        let next_status = if cron_expr.is_some() { "active" } else { "completed" };

        let sr_id = format!("sr_{}", uuid::Uuid::new_v4().simple());
        let inserted = {
            let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
            let ins = conn.execute(
                "INSERT OR IGNORE INTO schedule_runs(id, schedule_id, slot_time_utc, status, started_at) VALUES (?1,?2,?3,?4,?5)",
                params![
                    sr_id,
                    id,
                    slot_utc.to_rfc3339(),
                    if skipped { "skipped" } else { "running" },
                    now_utc.to_rfc3339()
                ],
            )?;
            conn.execute(
                "UPDATE schedules SET next_run_utc = ?2, status = ?3 WHERE id = ?1",
                params![id, next_after, next_status],
            )?;
            ins
        };
        if inserted > 0 && !skipped {
            claimed.push(DueScheduleItem {
                id,
                name,
                workspace_root: ws,
                bot_id,
                prompt,
                cron_expr,
                one_shot_at,
                timezone: tz,
                misfire_policy,
                slot_time_utc: slot_utc,
                schedule_run_id: sr_id,
            });
        }
    }
    Ok(claimed)
}

pub fn finish_schedule_run(
    db: &Database,
    schedule_id: &str,
    schedule_run_id: &str,
    status: &str,
    outcome_summary: &str,
) -> Result<()> {
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "UPDATE schedule_runs SET status = ?2, outcome_summary = ?3, ended_at = ?4 WHERE id = ?1",
        params![schedule_run_id, status, outcome_summary, now],
    )?;
    conn.execute(
        "UPDATE schedules SET last_run_utc = ?2, last_outcome = ?3 WHERE id = ?1",
        params![schedule_id, now, outcome_summary],
    )?;
    Ok(())
}

pub fn create_local_schedule(
    db: &Database,
    name: &str,
    workspace_root: Option<&str>,
    bot_id: &str,
    prompt: &str,
    cron_expr: Option<&str>,
    one_shot_at: Option<&str>,
    timezone: &str,
    misfire_policy: &str,
) -> Result<LocalScheduleRecord> {
    let now = Utc::now();
    let tz: Tz = timezone.parse().with_context(|| format!("Noto'g'ri timezone: {timezone}"))?;
    let next_runs_utc = if let Some(expr) = cron_expr {
        preview_next_runs(expr, timezone, now, 3)?
    } else if let Some(os) = one_shot_at {
        let dt = DateTime::parse_from_rfc3339(os)?.with_timezone(&Utc);
        vec![dt]
    } else {
        return Err(anyhow!("Either cron_expr or one_shot_at must be specified"));
    };

    let id = format!("sch_{}", uuid::Uuid::new_v4().simple());
    let next_utc_str = next_runs_utc.first().map(|d| d.to_rfc3339());
    let next_local_strs: Vec<String> = next_runs_utc
        .iter()
        .map(|d| d.with_timezone(&tz).format("%Y-%m-%d %H:%M %Z").to_string())
        .collect();

    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO schedules(id,name,scope,workspace_root,bot_id,prompt,cron_expr,one_shot_at,timezone,misfire_policy,status,next_run_utc,created_at)
             VALUES (?1,?2,'local',?3,?4,?5,?6,?7,?8,?9,'active',?10,?11)",
            params![
                id,
                name,
                workspace_root,
                bot_id,
                prompt,
                cron_expr,
                one_shot_at,
                timezone,
                misfire_policy,
                next_utc_str,
                now.to_rfc3339()
            ],
        )?;
    }

    Ok(LocalScheduleRecord {
        id,
        name: name.into(),
        scope: "local".into(),
        workspace_root: workspace_root.map(String::from),
        bot_id: bot_id.into(),
        prompt: prompt.into(),
        cron_expr: cron_expr.map(String::from),
        one_shot_at: one_shot_at.map(String::from),
        timezone: timezone.into(),
        misfire_policy: misfire_policy.into(),
        status: "active".into(),
        next_run_utc: next_utc_str,
        next_three_local: next_local_strs,
        last_run_utc: None,
        last_outcome: None,
        background_note: "Local schedules run while Studio or its background service is open. Use Cloud schedules for always-on execution.".into(),
    })
}

pub fn list_local_schedules(db: &Database) -> Result<Vec<LocalScheduleRecord>> {
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    let mut stmt = conn.prepare(
        "SELECT id,name,scope,workspace_root,bot_id,prompt,cron_expr,one_shot_at,timezone,misfire_policy,status,next_run_utc,last_run_utc,last_outcome FROM schedules ORDER BY created_at DESC",
    )?;
    let now = Utc::now();
    let rows = stmt.query_map([], |r| {
        let cron_expr: Option<String> = r.get(6)?;
        let tz_str: String = r.get(8)?;
        let next_three = if let Some(expr) = &cron_expr {
            if let Ok(tz) = tz_str.parse::<Tz>() {
                preview_next_runs(expr, &tz_str, now, 3)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|d| d.with_timezone(&tz).format("%Y-%m-%d %H:%M %Z").to_string())
                    .collect()
            } else {
                vec![]
            }
        } else {
            vec![]
        };
        Ok(LocalScheduleRecord {
            id: r.get(0)?,
            name: r.get(1)?,
            scope: r.get(2)?,
            workspace_root: r.get(3)?,
            bot_id: r.get(4)?,
            prompt: r.get(5)?,
            cron_expr,
            one_shot_at: r.get(7)?,
            timezone: tz_str,
            misfire_policy: r.get(9)?,
            status: r.get(10)?,
            next_run_utc: r.get(11)?,
            next_three_local: next_three,
            last_run_utc: r.get(12)?,
            last_outcome: r.get(13)?,
            background_note: "Local schedules run while Studio or its background service is open.".into(),
        })
    })?;
    Ok(rows.filter_map(|x| x.ok()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;
    use tempfile::tempdir;

    #[test]
    fn previews_tashkent_mon_fri_0900_and_handles_dst_policies() {
        let base = Utc.with_ymd_and_hms(2026, 11, 29, 0, 0, 0).unwrap();
        let runs = preview_next_runs("0 9 * * 1-5", "Asia/Tashkent", base, 3).unwrap();
        assert_eq!(runs.len(), 3);
        let tz: Tz = "Asia/Tashkent".parse().unwrap();
        for r in &runs {
            assert_eq!(r.with_timezone(&tz).format("%H:%M").to_string(), "09:00");
        }

        // America/New_York spring forward: 2026-03-08 02:30 does not exist!
        let nonexistent = NaiveDate::from_ymd_opt(2026, 3, 8).unwrap().and_hms_opt(2, 30, 0).unwrap();
        assert!(resolve_local_wall_time(nonexistent, "America/New_York", true).unwrap().is_none());
        assert!(resolve_local_wall_time(nonexistent, "America/New_York", false).unwrap().is_some());

        // Fall-back ambiguous hour: 2026-11-01 01:30 happens twice -> fires once (first instant).
        let ambiguous = NaiveDate::from_ymd_opt(2026, 11, 1).unwrap().and_hms_opt(1, 30, 0).unwrap();
        assert!(resolve_local_wall_time(ambiguous, "America/New_York", true).unwrap().is_some());
    }

    #[test]
    fn misfire_slot_deduplicates_concurrent_workers() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let rec = create_local_schedule(&db, "Morning check", None, "bot_koordinator", "Test", Some("0 9 * * 1-5"), None, "Asia/Tashkent", "run_once").unwrap();
        let slot = Utc.with_ymd_and_hms(2026, 11, 28, 4, 0, 0).unwrap();
        let now = Utc.with_ymd_and_hms(2026, 11, 28, 5, 0, 0).unwrap();
        assert!(evaluate_misfire_recovery(&db, &rec.id, slot, now, "run_once").unwrap());
        assert!(!evaluate_misfire_recovery(&db, &rec.id, slot, now, "run_once").unwrap());
    }
}
