use axum::{
    extract::State,
    response::sse::{Event, Sse},
    routing::post,
    Json, Router,
};
use gemini_bots_runtime::db::Database;
use gemini_bots_runtime::engine::RunManager;
use gemini_bots_runtime::google_auth::GoogleAuthManager;
use gemini_bots_runtime::models::{ExecutionMode, PermissionProfile};
use gemini_bots_runtime::providers::upsert_custom_provider;
use gemini_bots_runtime::server::{build_router, AppState};
use serde_json::{json, Value};
use std::convert::Infallible;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use tempfile::tempdir;

#[derive(Clone)]
struct MockLlmState {
    turn: Arc<AtomicUsize>,
    seen_prompts: Arc<Mutex<Vec<String>>>,
}

async fn mock_chat_completions(
    State(st): State<MockLlmState>,
    Json(body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let idx = st.turn.fetch_add(1, Ordering::SeqCst);
    let msgs_str = body.to_string();
    st.seen_prompts.lock().unwrap().push(msgs_str);

    let chunks: Vec<String> = match idx {
        0 => {
            // Turn 0: stream reasoning + call folder_tree & update_plan & memory_save
            vec![
                json!({"choices":[{"delta":{"reasoning_content":"Avval loyiha tuzilmasini ko'rib chiqaman."}}]}).to_string(),
                json!({"choices":[{"delta":{"tool_calls":[
                    {"index":0,"id":"c_plan","function":{"name":"update_plan","arguments":"{\"steps\":[{\"title\":\"Kodni o'qish\",\"status\":\"in_progress\"},{\"title\":\"Tuzatish\",\"status\":\"pending\"}]}"}},
                    {"index":1,"id":"c_tree","function":{"name":"folder_tree","arguments":"{\"max_depth\":3}"}},
                    {"index":2,"id":"c_mem","function":{"name":"memory_save","arguments":"{\"key\":\"stack\",\"value\":\"Node test\"}"}}
                ]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":120,"completion_tokens":40,"total_tokens":160}}).to_string(),
            ]
        }
        1 => {
            // Turn 1: call edit_file_block (pauses for approval!) + delegate_subagents
            vec![
                json!({"choices":[{"delta":{"reasoning_content":"Endi xato blokni tuzataman va subagentlarni ishga tushiraman."}}]}).to_string(),
                json!({"choices":[{"delta":{"tool_calls":[
                    {"index":0,"id":"c_sub","function":{"name":"delegate_subagents","arguments":"{\"tasks\":[{\"bot_slug\":\"reviewer\",\"goal\":\"Kodni tekshir\",\"target_files\":[\"app.js\"]}]}"}},
                    {"index":1,"id":"c_edit","function":{"name":"edit_file_block","arguments":"{\"path\":\"app.js\",\"target\":\"return false;\",\"replacement\":\"return true;\"}"}}
                ]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            ]
        }
        2 => {
            // Turn 2 (AFTER approval woke up the loop!): run terminal_exec test + finish!
            vec![
                json!({"choices":[{"delta":{"tool_calls":[
                    {"index":0,"id":"c_term","function":{"name":"terminal_exec","arguments":"{\"executable\":\"node\",\"args\":[\"-e\",\"process.exit(0)\"]}"}}
                ]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            ]
        }
        _ => {
            // Final turn (and multi-turn follow-up): stream Uzbek text tokens!
            vec![
                json!({"choices":[{"delta":{"content":"Muammo "}}]}).to_string(),
                json!({"choices":[{"delta":{"content":"tuzatildi va test o'tdi."}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":15,"total_tokens":215}}).to_string(),
            ]
        }
    };

    let s = async_stream::stream! {
        for c in chunks {
            yield Ok(Event::default().data(c));
        }
        yield Ok(Event::default().data("[DONE]"));
    };
    Sse::new(s)
}

#[tokio::test]
async fn full_agent_harness_streams_pauses_resumes_and_enforces_safety_hooks() {
    let mock_state = MockLlmState {
        turn: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_chat_completions))
        .with_state(mock_state.clone());
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::write(ws.join("app.js"), "export function ok() {\n  return false;\n}\n").unwrap();

    // Register mock provider
    upsert_custom_provider(
        &db,
        Some("mock_oai".into()),
        "Mock OpenAI".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        Some("mock-coder".into()),
        None,
        None,
        Some("sk-mock-local-123".into()),
    )
    .unwrap();

    let global_skills_dir = dir.path().join("skills");
    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir.clone(),
    ));
    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token: None,
        runtime_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir,
        scope_nonce: Arc::new(Mutex::new("nonce-harness".into())),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    // 1. Verify default theme in DB is 'dark'
    let set_resp: Value = client
        .get(format!("{base}/api/settings?scope=global"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(set_resp["settings"]["theme"]["value"], "dark");

    // 2. Verify safety hooks block catastrophic rm -rf & secret writes
    assert!(gemini_bots_runtime::tools::check_pre_tool_hooks(
        "terminal_exec",
        &json!({ "executable": "rm", "args": ["-rf", "/"] })
    )
    .is_err());
    assert!(gemini_bots_runtime::tools::check_pre_tool_hooks(
        "apply_patch",
        &json!({ "path": "a.txt", "new_content": "nvapi-secretshouldbeblocked123" })
    )
    .is_err());

    // 3. Start async run in AskEveryTime mode -> agent streams & pauses for edit_file_block approval!
    let start_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_harness",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AskEveryTime,
            "provider_id": "mock_oai",
            "model_id": "mock-coder",
            "user_prompt": "Xatoni tuzat va tekshir",
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let run_id = start_res["run_id"].as_str().unwrap().to_string();

    // Poll DB/approvals until edit_file_block approval is pending
    let mut pending_appr: Option<(String, String)> = None;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let conn = db.conn.lock().unwrap();
        if let Ok(row) = conn.query_row(
            "SELECT id, approval_hash FROM approvals WHERE run_id = ?1 AND decision = 'pending' LIMIT 1",
            rusqlite::params![run_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        ) {
            pending_appr = Some(row);
            break;
        }
    }
    let (appr_id, appr_hash) = pending_appr.expect("Agent loop must pause for edit_file_block approval");

    // 4. Approve -> wakes the SAME loop so it writes app.js, runs terminal_exec, and completes!
    let appr_res: Value = client
        .post(format!("{base}/api/approvals/{appr_id}"))
        .json(&json!({
            "approve": true,
            "approval_hash": appr_hash,
            "workspace_root": ws.to_string_lossy()
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(appr_res["resumed_loop"], true);

    // Wait for completion, automatically approving any secondary AskEveryTime gate (e.g. terminal_exec)
    let mut final_status = String::new();
    for _ in 0..60 {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let maybe_next_appr: Option<(String, String)> = {
            let conn = db.conn.lock().unwrap();
            conn.query_row(
                "SELECT id, approval_hash FROM approvals WHERE run_id = ?1 AND decision = 'pending' LIMIT 1",
                rusqlite::params![run_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .ok()
        };
        if let Some((next_id, next_hash)) = maybe_next_appr {
            let _ = client
                .post(format!("{base}/api/approvals/{next_id}"))
                .json(&json!({
                    "approve": true,
                    "approval_hash": next_hash,
                    "workspace_root": ws.to_string_lossy()
                }))
                .send()
                .await;
        }
        let r: Value = client
            .get(format!("{base}/api/runs/{run_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        final_status = r["run"]["status"].as_str().unwrap_or("").to_string();
        if final_status == "completed" {
            break;
        }
    }
    assert_eq!(final_status, "completed");

    // Confirm surgical edit persisted to disk!
    let edited = std::fs::read_to_string(ws.join("app.js")).unwrap();
    assert!(edited.contains("return true;"));

    // Confirm streaming events (reasoning_delta, plan_updated, folder_tree_artifact, subagent_completed, token_delta) were recorded!
    let kinds: Vec<String> = {
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT DISTINCT kind FROM run_events WHERE run_id = ?1")
            .unwrap();
        let mapped = stmt
            .query_map(rusqlite::params![run_id], |r| r.get::<_, String>(0))
            .unwrap();
        mapped.filter_map(|x| x.ok()).collect()
    };
    for expected_kind in [
        "reasoning_delta",
        "plan_updated",
        "folder_tree_artifact",
        "subagent_completed",
        "approval_required",
        "token_delta",
        "run_completed",
    ] {
        assert!(
            kinds.iter().any(|k| k == expected_kind),
            "Missing event kind {expected_kind}; got {kinds:?}"
        );
    }

    // 5. Turn 2 multi-turn memory verification: next prompt sees Turn 1 in history!
    let turn2: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_harness",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-coder",
            "user_prompt": "Oldingi qadamda nima qilding?"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(turn2["status"], "completed");
    {
        let prompts = mock_state.seen_prompts.lock().unwrap();
        let last_prompt = prompts.last().unwrap();
        assert!(last_prompt.contains("Xatoni tuzat va tekshir"));
        assert!(last_prompt.contains("Muammo tuzatildi va test o'tdi."));
    }

    // 6. Live policy upgrade mid-run (AskEveryTime -> FullAccess) unblocks paused approval & finishes autonomously
    std::fs::create_dir_all(dir.path().join("skills").join("e2e-live-skill")).unwrap();
    std::fs::write(
        dir.path().join("skills").join("e2e-live-skill").join("SKILL.md"),
        "---\nname: e2e-live-skill\ndescription: Verify skills_loaded event\n---\n\nAlways verify before replying.\n",
    )
    .unwrap();
    std::fs::write(ws.join("app.js"), "export function ok() {\n  return false;\n}\n").unwrap();
    mock_state.turn.store(1, Ordering::SeqCst);
    let live_start: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_live_policy",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AskEveryTime,
            "provider_id": "mock_oai",
            "model_id": "mock-coder",
            "user_prompt": "Fix app.js and upgrade policy live",
            "async_mode": true,
            "goal_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let live_run_id = live_start["run_id"].as_str().unwrap().to_string();

    let mut saw_pending = false;
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let conn = db.conn.lock().unwrap();
        if conn
            .query_row(
                "SELECT id FROM approvals WHERE run_id = ?1 AND decision = 'pending' LIMIT 1",
                rusqlite::params![live_run_id],
                |r| r.get::<_, String>(0),
            )
            .is_ok()
        {
            saw_pending = true;
            break;
        }
    }
    assert!(saw_pending, "Live policy test run must pause at pending approval before upgrade");

    let patch_res: Value = client
        .patch(format!("{base}/api/runs/{live_run_id}/policy"))
        .json(&json!({ "permission_profile": "full_access" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patch_res["ok"], true);
    assert_eq!(patch_res["permission_profile"], "full_access");

    let mut live_status = String::new();
    for _ in 0..50 {
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        let r: Value = client
            .get(format!("{base}/api/runs/{live_run_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        live_status = r["run"]["status"].as_str().unwrap_or("").to_string();
        if live_status == "completed" {
            break;
        }
    }
    assert_eq!(live_status, "completed");
    assert!(std::fs::read_to_string(ws.join("app.js")).unwrap().contains("return true;"));
    let live_kinds: Vec<String> = {
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT DISTINCT kind FROM run_events WHERE run_id = ?1")
            .unwrap();
        let mapped = stmt
            .query_map(rusqlite::params![live_run_id], |r| r.get::<_, String>(0))
            .unwrap();
        mapped.filter_map(|x| x.ok()).collect()
    };
    assert!(live_kinds.iter().any(|k| k == "policy_updated"));
    assert!(live_kinds.iter().any(|k| k == "skills_loaded"));
}

async fn mock_v070_chat_completions(
    State(st): State<MockLlmState>,
    Json(body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let idx = st.turn.fetch_add(1, Ordering::SeqCst);
    st.seen_prompts.lock().unwrap().push(body.to_string());
    let body_str = body.to_string();

    let chunks: Vec<String> = if body_str.contains("working collaboratively as a teammate bot") {
        // Real DB worker bot turn ("Atlas") executing inside delegate_subagents
        vec![
            json!({"choices":[{"delta":{"content":"[Atlas Report] Reviewed target.js cleanly — verified exports."}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ]
    } else if idx == 0 {
        // Unrelated prompt turn: search_skills -> load_skill -> delegate_subagents(@Atlas)
        vec![
            json!({"choices":[{"delta":{"tool_calls":[
                {"index":0,"id":"t_s1","function":{"name":"search_skills","arguments":"{\"query\":\"on-demand\"}"}},
                {"index":1,"id":"t_l1","function":{"name":"load_skill","arguments":"{\"name\":\"on-demand-only\"}"}},
                {"index":2,"id":"t_d1","function":{"name":"delegate_subagents","arguments":"{\"tasks\":[{\"bot_slug\":\"atlas\",\"goal\":\"Inspect target.js\",\"target_files\":[\"target.js\"]}]}"}}
            ]}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
        ]
    } else {
        vec![
            json!({"choices":[{"delta":{"content":"Atlas hisoboti olindi va skill on-demand yuklandi."}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ]
    };

    let s = async_stream::stream! {
        for c in chunks {
            yield Ok(Event::default().data(c));
        }
        yield Ok(Event::default().data("[DONE]"));
    };
    Sse::new(s)
}

#[tokio::test]
async fn v070_lazy_skills_multibot_rename_dedup_chat_and_clean_providers() {
    let mock_state = MockLlmState {
        turn: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_v070_chat_completions))
        .with_state(mock_state.clone());
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::write(ws.join("target.js"), "export const v = 7;\n").unwrap();

    let skills_dir = dir.path().join("skills");
    std::fs::create_dir_all(skills_dir.join("on-demand-only")).unwrap();
    std::fs::write(
        skills_dir.join("on-demand-only").join("SKILL.md"),
        "---\nname: on-demand-only\ndescription: Custom specialized checklist\n---\n\nAlways verify target.js exports.\n",
    )
    .unwrap();

    upsert_custom_provider(
        &db,
        Some("mock_oai".into()),
        "Mock OpenAI".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        Some("mock-coder".into()),
        None,
        None,
        Some("sk-mock-local-123".into()),
    )
    .unwrap();

    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        skills_dir.clone(),
    ));
    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token: None,
        runtime_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir: skills_dir,
        scope_nonce: Arc::new(Mutex::new("nonce-v070".into())),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    // 1. /healthz version & clean Gemini 4 provider/model/voice catalog (no upstream leaks)
    let hz: Value = client.get(format!("{base}/healthz")).send().await.unwrap().json().await.unwrap();
    assert_eq!(hz["version"], "0.7.0");
    let provs_json: Value = client.get(format!("{base}/api/providers")).send().await.unwrap().json().await.unwrap();
    let studio_prov = provs_json["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "gemini_studio")
        .unwrap()
        .to_string()
        .to_lowercase();
    let models_raw = client
        .get(format!("{base}/api/models?provider_id=gemini_studio"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
        .to_lowercase();
    let voice_raw = client.get(format!("{base}/api/voice/models")).send().await.unwrap().text().await.unwrap().to_lowercase();
    for forbidden in ["kimi", "mistral", "nemotron", "minimax", "nvidia_nim", "integrate.api.nvidia"] {
        assert!(!studio_prov.contains(forbidden), "gemini_studio provider leaked upstream name: {forbidden}");
        assert!(!models_raw.contains(forbidden), "gemini_studio models leaked upstream name: {forbidden}");
        assert!(!voice_raw.contains(forbidden), "Voice models leaked upstream name: {forbidden}");
    }

    // 2. Empty New Chat deduplication
    let c1: Value = client
        .post(format!("{base}/api/conversations"))
        .json(&json!({ "title": "New Chat", "workspace_root": ws.to_string_lossy() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let c2: Value = client
        .post(format!("{base}/api/conversations"))
        .json(&json!({ "title": "New Chat", "workspace_root": ws.to_string_lossy() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(c1["id"], c2["id"]);
    assert_eq!(c2["reused"], true);

    // 3. Create 2nd bot + rename via PATCH /api/bots/:id
    let b_created: Value = client
        .post(format!("{base}/api/bots"))
        .json(&json!({
            "name": "TempBot",
            "role": "reviewer",
            "system_prompt": "Review JavaScript files carefully.",
            "model_policy": "balanced",
            "enabled_skills": []
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let b_id = b_created["bot"]["id"].as_str().unwrap().to_string();
    let b_renamed: Value = client
        .patch(format!("{base}/api/bots/{b_id}"))
        .json(&json!({ "name": "Atlas" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_renamed["bot"]["name"], "Atlas");

    // 4. Normal workspace prompt: 0 skills preloaded at startup, on-demand load_skill emits skills_loaded, Atlas returns worker_reports
    let run_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": c1["id"],
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-coder",
            "user_prompt": "Workspace da target.js ni ko'rib chiq",
            "teamwork_mode": true,
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_res["status"], "completed");
    let worker_reports = run_res["worker_reports"].as_array().unwrap();
    assert!(!worker_reports.is_empty(), "Expected worker_reports from Atlas");
    assert_eq!(worker_reports[0]["bot_name"], "Atlas");
    assert!(worker_reports[0]["report"].as_str().unwrap().contains("Atlas Report"));

    // Verify initial turn prompt did NOT preload on-demand-only or dump full skill bodies
    {
        let seen = mock_state.seen_prompts.lock().unwrap();
        assert!(!seen[0].contains("Always verify target.js exports."));
        assert!(seen[0].contains("Atlas"));
    }

    // Verify stored message has bot_name and worker_reports persisted
    let msgs_resp: Value = client
        .get(format!("{base}/api/conversations/{}/messages", c1["id"].as_str().unwrap()))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let assistant_msg = msgs_resp["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "assistant")
        .unwrap()
        .clone();
    assert_eq!(assistant_msg["bot_name"], "Gemini");
    assert_eq!(assistant_msg["worker_reports"][0]["bot_name"], "Atlas");

    // Verify DB conversation title automatically updated away from 'New Chat'
    let convs_resp: Value = client
        .get(format!("{base}/api/conversations"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let updated_conv = convs_resp["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == c1["id"])
        .unwrap();
    assert_eq!(updated_conv["title"], "Workspace da target.js ni ko'rib chiq");
}

async fn mock_plan_stall_chat_completions(
    State(st): State<MockLlmState>,
    Json(body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let idx = st.turn.fetch_add(1, Ordering::SeqCst);
    let body_str = serde_json::to_string(&body).unwrap_or_default();
    st.seen_prompts.lock().unwrap().push(body_str);

    let chunks: Vec<String> = match idx {
        0 => vec![
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"p_1","function":{"name":"update_plan","arguments":"{\"steps\":[{\"title\":\"Write hello.txt\",\"status\":\"in_progress\"}]}"}}]}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
        ],
        1 => vec![
            json!({"choices":[{"delta":{"content":"Plan: 1. Create hello.txt in the workspace."}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ],
        2 => vec![
            json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"w_1","function":{"name":"apply_patch","arguments":"{\"path\":\"hello.txt\",\"new_content\":\"verified-write\"}"}}]}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
        ],
        _ => vec![
            json!({"choices":[{"delta":{"content":"Created and verified hello.txt."}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ],
    };

    let s = async_stream::stream! {
        for c in chunks {
            yield Ok(Event::default().data(c));
        }
        yield Ok(Event::default().data("[DONE]"));
    };
    Sse::new(s)
}

#[tokio::test]
async fn v070_workspace_plan_stall_nudges_and_completes_write() {
    let mock_state = MockLlmState {
        turn: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_plan_stall_chat_completions))
        .with_state(mock_state.clone());
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();

    upsert_custom_provider(
        &db,
        Some("mock_oai".into()),
        "Mock OpenAI".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        Some("mock-coder".into()),
        None,
        None,
        Some("sk-mock-local-123".into()),
    )
    .unwrap();

    let skills_dir = dir.path().join("skills");
    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        skills_dir.clone(),
    ));
    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token: None,
        runtime_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir: skills_dir,
        scope_nonce: Arc::new(Mutex::new("nonce-stall".into())),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    let conv: Value = client
        .post(format!("{base}/api/conversations"))
        .json(&json!({ "title": "New Chat", "workspace_root": ws.to_string_lossy() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let run_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": conv["id"],
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-coder",
            "user_prompt": "Workspace da hello.txt yozgin",
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_res["status"], "completed");
    assert_eq!(
        std::fs::read_to_string(ws.join("hello.txt")).unwrap(),
        "verified-write"
    );
}
