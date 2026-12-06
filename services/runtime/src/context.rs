use crate::db::Database;
use crate::models::{ContextBreakdown, ProviderUsageRecord};
use anyhow::{anyhow, Result};
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactableTurn {
    pub id: String,
    pub role: String,
    pub content: String,
    pub tool_call_id: Option<String>,
    pub has_pending_tool_call: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionCheckpoint {
    pub goal: String,
    pub hard_constraints: Vec<String>,
    pub decisions: Vec<String>,
    pub open_questions: Vec<String>,
    pub changed_files: Vec<String>,
    pub last_test: Option<String>,
    pub next_step: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionResult {
    pub checkpoint: CompactionCheckpoint,
    pub offloaded_artifact_ids: Vec<String>,
    pub preserved_pending_pairs: usize,
    pub tokens_before: u64,
    pub tokens_after: u64,
}

pub fn estimate_tokens(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    // Conservative token estimate (~3.5 chars/token for mixed Uzbek + code)
    ((text.chars().count() as f64) / 3.5).ceil() as u64
}

pub fn compute_context_breakdown(
    model_id: &str,
    context_limit: Option<u64>,
    reserved_output_tokens: u64,
    system_prompt: &str,
    conversation_text: &str,
    skill_metadata_text: &str,
    tool_schemas_text: &str,
    attachments_text: &str,
    tool_results_text: &str,
    last_provider_usage: Option<ProviderUsageRecord>,
) -> ContextBreakdown {
    compute_context_breakdown_with_rules(
        model_id,
        context_limit,
        reserved_output_tokens,
        system_prompt,
        "",
        conversation_text,
        skill_metadata_text,
        tool_schemas_text,
        attachments_text,
        tool_results_text,
        last_provider_usage,
    )
}

pub fn compute_context_breakdown_with_rules(
    model_id: &str,
    context_limit: Option<u64>,
    reserved_output_tokens: u64,
    system_prompt: &str,
    rules_text: &str,
    conversation_text: &str,
    skill_metadata_text: &str,
    tool_schemas_text: &str,
    attachments_text: &str,
    tool_results_text: &str,
    last_provider_usage: Option<ProviderUsageRecord>,
) -> ContextBreakdown {
    let sys_t = estimate_tokens(system_prompt);
    let rules_t = estimate_tokens(rules_text);
    let conv_t = estimate_tokens(conversation_text);
    let skill_t = estimate_tokens(skill_metadata_text);
    let schema_t = estimate_tokens(tool_schemas_text);
    let att_t = estimate_tokens(attachments_text);
    let res_t = estimate_tokens(tool_results_text);
    let next_total = sys_t + rules_t + conv_t + skill_t + schema_t + att_t + res_t;

    let (avail_budget, remaining, pct, soft_warn) = match context_limit {
        Some(limit) if limit > reserved_output_tokens => {
            let budget = limit - reserved_output_tokens;
            let rem = budget.saturating_sub(next_total);
            let p = ((next_total as f64) / (budget as f64)) * 100.0;
            (Some(budget), Some(rem), Some((p * 10.0).round() / 10.0), p >= 75.0)
        }
        _ => (None, None, None, false),
    };

    let note = if context_limit.is_none() {
        "Model context limit unknown; showing estimated token count only. Separate from billing credits."
            .to_string()
    } else {
        "Estimated next request budget (paired with prior provider usage). Separate from billing credits."
            .to_string()
    };

    ContextBreakdown {
        model_id: model_id.to_string(),
        context_limit,
        reserved_output_tokens,
        available_input_budget: avail_budget,
        system_prompt_tokens: sys_t,
        rules_tokens: rules_t,
        conversation_tokens: conv_t,
        skill_metadata_tokens: skill_t,
        tool_schema_tokens: schema_t,
        attachment_tokens: att_t,
        tool_result_tokens: res_t,
        next_request_total: next_total,
        remaining_tokens: remaining,
        is_estimate: true,
        last_provider_usage,
        soft_warn_75: soft_warn,
        usage_percent: pct,
        note,
    }
}

/// Offloads redundant/large tool outputs to SQLite artifacts and constructs a structured checkpoint
/// while keeping original history intact in `messages` and preserving pending tool_call/tool_result pairs.
pub fn compact_conversation(
    db: &Database,
    conversation_id: &str,
    turns: &[CompactableTurn],
    changed_files: Vec<String>,
    last_test: Option<String>,
) -> Result<CompactionResult> {
    compact_conversation_for_run(db, None, conversation_id, turns, changed_files, last_test)
}

pub fn compact_conversation_for_run(
    db: &Database,
    run_id: Option<&str>,
    conversation_id: &str,
    turns: &[CompactableTurn],
    changed_files: Vec<String>,
    last_test: Option<String>,
) -> Result<CompactionResult> {
    let tokens_before: u64 = turns.iter().map(|t| estimate_tokens(&t.content)).sum();
    let now = Utc::now().to_rfc3339();
    let mut offloaded_ids = Vec::new();
    let mut condensed_turns = Vec::new();
    let mut preserved_pairs = 0usize;

    let first_user = turns
        .iter()
        .find(|t| t.role == "user")
        .map(|t| t.content.clone())
        .unwrap_or_else(|| "Maqsad belgilanmagan".to_string());

    let mut constraints = Vec::new();
    let mut decisions = Vec::new();
    let mut open_questions = Vec::new();
    let mut seen_tool_hashes = std::collections::HashSet::new();

    for t in turns {
        if t.has_pending_tool_call || t.tool_call_id.is_some() {
            // Preserve pending tool call + response pairing verbatim unless oversized.
            if t.tool_call_id.is_some() && t.content.len() > 1200 {
                let art_id = store_text_artifact(db, run_id, "tool_log", "Tool output", &t.content)?;
                offloaded_ids.push(art_id.clone());
                condensed_turns.push(format!("[Tool output offloaded to artifact://{art_id}]"));
            } else {
                condensed_turns.push(t.content.clone());
            }
            if t.has_pending_tool_call {
                preserved_pairs += 1;
            }
            continue;
        }

        if t.role == "tool" && t.content.len() > 500 {
            let mut h = Sha256::new();
            h.update(t.content.as_bytes());
            let sig = hex::encode(h.finalize());
            if !seen_tool_hashes.insert(sig) {
                continue; // deduplicate repeated identical tool logs
            }
            let art_id = store_text_artifact(db, run_id, "tool_log", "Condensed log", &t.content)?;
            offloaded_ids.push(art_id.clone());
            condensed_turns.push(format!("artifact://{art_id}"));
            continue;
        }

        let lower = t.content.to_lowercase();
        if lower.contains("majburiy") || lower.contains("kerak") || lower.contains("shart") || lower.contains("must") || lower.contains("required") {
            constraints.push(t.content.chars().take(240).collect::<String>());
        }
        if lower.contains("qaror") || lower.contains("tanlandi") || lower.contains("patch") || lower.contains("decided") {
            decisions.push(t.content.chars().take(240).collect::<String>());
        }
        if t.content.contains('?') {
            open_questions.push(t.content.chars().take(200).collect::<String>());
        }
    }

    if constraints.is_empty() {
        constraints.push(first_user.chars().take(240).collect());
    }
    if decisions.is_empty() {
        decisions.push("Original message history is preserved in full in local storage".to_string());
    }

    let checkpoint = CompactionCheckpoint {
        goal: first_user.chars().take(400).collect(),
        hard_constraints: constraints.into_iter().take(6).collect(),
        decisions: decisions.into_iter().take(6).collect(),
        open_questions: open_questions.into_iter().take(4).collect(),
        changed_files,
        last_test,
        next_step: "Continue according to the approved plan and latest verification result".to_string(),
    };

    let cp_json = serde_json::to_string(&checkpoint)?;
    let cp_id = format!("cp_{}", uuid::Uuid::new_v4().simple());
    {
        let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
        conn.execute(
            "INSERT INTO compaction_checkpoints(id, conversation_id, checkpoint_json, offloaded_artifact_ids_json, created_at) VALUES (?1,?2,?3,?4,?5)",
            params![cp_id, conversation_id, cp_json, serde_json::to_string(&offloaded_ids)?, now],
        )?;
    }

    let tokens_after = estimate_tokens(&cp_json)
        + condensed_turns
            .iter()
            .map(|s| estimate_tokens(s))
            .sum::<u64>();

    Ok(CompactionResult {
        checkpoint,
        offloaded_artifact_ids: offloaded_ids,
        preserved_pending_pairs: preserved_pairs,
        tokens_before,
        tokens_after,
    })
}

pub fn store_text_artifact(
    db: &Database,
    run_id: Option<&str>,
    kind: &str,
    title: &str,
    text: &str,
) -> Result<String> {
    let id = format!("art_{}", uuid::Uuid::new_v4().simple());
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    let sha = hex::encode(h.finalize());
    let now = Utc::now().to_rfc3339();
    let conn = db.conn.lock().map_err(|_| anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO artifacts(id, run_id, kind, title, mime_type, file_path, content_text, sha256, size_bytes, created_at) VALUES (?1,?2,?3,?4,'text/plain',NULL,?5,?6,?7,?8)",
        params![id, run_id, kind, title, text, sha, text.len() as i64, now],
    )?;
    Ok(id)
}

/// H3.3 Deterministic age-based tool-output pruner preserving KV cache prefix & valid tool_call pairs.
pub fn prune_aged_tool_outputs(
    msgs: &mut [crate::providers::ChatMessagePayload],
    max_context_tokens: Option<u64>,
    min_age_turns: usize,
    trigger_ratio: f64,
) -> usize {
    if msgs.len() <= min_age_turns.saturating_mul(2) + 2 {
        return 0;
    }
    let total_chars: usize = msgs
        .iter()
        .map(|m| {
            m.content.len()
                + m.reasoning_content.as_ref().map(|r| r.len()).unwrap_or(0)
        })
        .sum();
    let est_tokens = ((total_chars as f64) / 3.5).ceil() as u64;
    if let Some(limit) = max_context_tokens {
        if limit == 0 || (est_tokens as f64) / (limit as f64) < trigger_ratio {
            return 0;
        }
    } else if total_chars < 160_000 {
        return 0;
    }

    // Keep the most recent `min_age_turns` user/assistant cycles untouched.
    let mut recent_cycles = 0usize;
    let mut cutoff_idx = 1usize;
    for idx in (1..msgs.len()).rev() {
        if matches!(msgs[idx].role.as_str(), "user" | "assistant") {
            recent_cycles += 1;
            if recent_cycles >= min_age_turns.saturating_mul(2) {
                cutoff_idx = idx;
                break;
            }
        }
    }
    if cutoff_idx <= 1 {
        return 0;
    }

    let mut pruned = 0usize;
    for m in msgs[1..cutoff_idx].iter_mut() {
        if m.role != "tool" || m.content.len() <= 600 || m.content.starts_with("[Pruned aged tool output") {
            continue;
        }
        let orig_len = m.content.len();
        let line_count = m.content.lines().count().max(1);
        let mut h = Sha256::new();
        h.update(m.content.as_bytes());
        let short_sha = &hex::encode(h.finalize())[..12];
        let preview: String = m
            .content
            .replace(['\r', '\n'], " ")
            .chars()
            .take(90)
            .collect();
        m.content = format!(
            "[Pruned aged tool output ({orig_len} chars, {line_count} lines, sha256={short_sha}). Preview: {preview}]"
        );
        pruned += 1;
    }
    pruned
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn context_breakdown_separates_budget_and_warns_at_75_pct() {
        let b = compute_context_breakdown(
            "nvidia/nemotron-3-ultra-550b-a55b",
            Some(128_000),
            8_000,
            &"s".repeat(14_000),
            &"c".repeat(280_000),
            &"k".repeat(7_000),
            &"t".repeat(14_000),
            "",
            &"r".repeat(28_000),
            None,
        );
        assert_eq!(b.available_input_budget, Some(120_000));
        assert!(b.soft_warn_75);
        assert!(b.usage_percent.unwrap() >= 75.0);
    }

    #[test]
    fn compact_3x_overflow_recovers_initial_requirement_and_test_error() {
        let dir = tempdir().unwrap();
        let db = Database::open_with_migrations(&dir.path().join("studio.db")).unwrap();
        let mut turns = vec![CompactableTurn {
            id: "m1".into(),
            role: "user".into(),
            content: "Majburiy talab: To'lov formasida bekor qilish tugmasi xatosini tuzat va eski test xatosini saqla.".into(),
            tool_call_id: None,
            has_pending_tool_call: false,
        }];
        for i in 0..40 {
            turns.push(CompactableTurn {
                id: format!("t_{i}"),
                role: "tool".into(),
                content: format!("BIG_LOG_{i}: {}", "x".repeat(4000)),
                tool_call_id: Some(format!("call_{i}")),
                has_pending_tool_call: i == 39,
            });
        }
        let res = compact_conversation(
            &db,
            "conv_overflow",
            &turns,
            vec!["src/payment.js".into()],
            Some("FAIL: Cancel button submitted order #102".into()),
        )
        .unwrap();

        assert!(res.tokens_after < res.tokens_before);
        assert!(res.checkpoint.goal.contains("bekor qilish tugmasi"));
        assert_eq!(
            res.checkpoint.last_test.as_deref(),
            Some("FAIL: Cancel button submitted order #102")
        );
        assert_eq!(res.preserved_pending_pairs, 1);
        assert!(!res.offloaded_artifact_ids.is_empty());
    }

    #[test]
    fn prunes_only_aged_large_tool_outputs_preserving_prefix_and_recent_turns() {
        let mut msgs = vec![
            crate::providers::ChatMessagePayload {
                role: "system".into(),
                content: "STATIC SYSTEM PREFIX".into(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            },
            crate::providers::ChatMessagePayload {
                role: "assistant".into(),
                content: String::new(),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            },
            crate::providers::ChatMessagePayload {
                role: "tool".into(),
                content: "OLD_BIG_LOG ".repeat(120),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: Some("call_old".into()),
                tool_calls: None,
            },
        ];
        for i in 0..8 {
            msgs.push(crate::providers::ChatMessagePayload {
                role: "user".into(),
                content: format!("step {i}"),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            });
            msgs.push(crate::providers::ChatMessagePayload {
                role: "assistant".into(),
                content: format!("ack {i}"),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: None,
                tool_calls: None,
            });
            msgs.push(crate::providers::ChatMessagePayload {
                role: "tool".into(),
                content: format!("RECENT_KEEP_{i} ").repeat(60),
                reasoning_content: None,
                content_parts: None,
                tool_call_id: Some(format!("call_{i}")),
                tool_calls: None,
            });
        }
        let pruned = prune_aged_tool_outputs(&mut msgs, Some(2000), 6, 0.45);
        assert!(pruned >= 1);
        assert_eq!(msgs[0].content, "STATIC SYSTEM PREFIX");
        assert!(msgs[2].content.starts_with("[Pruned aged tool output"));
        assert_eq!(msgs[2].tool_call_id.as_deref(), Some("call_old"));
        assert!(msgs.last().unwrap().content.starts_with("RECENT_KEEP_7"));
    }
}
