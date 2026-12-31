use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{
        sse::{Event, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use gemini_bots_runtime::db::Database;
use gemini_bots_runtime::engine::RunManager;
use gemini_bots_runtime::google_auth::{save_stored_tokens, GoogleAuthManager, GoogleTokenBundle};
use gemini_bots_runtime::models::{ExecutionMode, PermissionProfile};
use gemini_bots_runtime::providers::upsert_custom_provider;
use gemini_bots_runtime::server::{build_router, AppState};
use serde_json::{json, Value};
use std::convert::Infallible;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};
use tempfile::tempdir;

/// Serializes tests that call `std::env::set_var` / `remove_var` to avoid
/// undefined behavior from concurrent env mutation across parallel tests.
static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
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
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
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
    assert_eq!(hz["version"], env!("CARGO_PKG_VERSION"));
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
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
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

#[tokio::test]
async fn sync_user_message_persistence_and_worker_caller_metadata() {
    #[derive(Clone)]
    struct DelayedMockState {
        turn: Arc<AtomicUsize>,
        requested_models: Arc<Mutex<Vec<String>>>,
    }

    async fn mock_delayed_completions(
        State(st): State<DelayedMockState>,
        Json(body): Json<Value>,
    ) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
        let model = body["model"].as_str().unwrap_or("").to_string();
        st.requested_models.lock().unwrap().push(model.clone());
        let body_str = body.to_string();
        let is_worker = body_str.contains("working collaboratively as a teammate bot");
        let chunks: Vec<String> = if is_worker {
            vec![
                json!({"choices":[{"delta":{"content":"[WorkerBot] Checked with preferred model."}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
            ]
        } else {
            let idx = st.turn.fetch_add(1, Ordering::SeqCst);
            if idx == 0 {
                // Delay 350ms so async caller checks DB immediately before LLM completes
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
                vec![
                    json!({"choices":[{"delta":{"tool_calls":[
                        {"index":0,"id":"d_1","function":{"name":"delegate_subagents","arguments":"{\"tasks\":[{\"bot_slug\":\"atlas\",\"goal\":\"Audit config\",\"target_files\":[\"cfg.json\"]}]}"}}
                    ]}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                ]
            } else {
                vec![
                    json!({"choices":[{"delta":{"content":"Done delegating to Atlas."}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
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

    let mock_state = DelayedMockState {
        turn: Arc::new(AtomicUsize::new(0)),
        requested_models: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_delayed_completions))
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
    std::fs::write(ws.join("cfg.json"), "{\"ok\":true}\n").unwrap();

    upsert_custom_provider(
        &db,
        Some("mock_oai".into()),
        "Mock OpenAI".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        Some("mock-coordinator".into()),
        None,
        None,
        Some("sk-mock-local".into()),
    )
    .unwrap();

    // Create Atlas bot with explicit preferred_model_id = "gemini-4-argon"
    let worker_bot = gemini_bots_runtime::orchestrator::create_bot_profile(
        &db,
        "Atlas",
        "reviewer",
        "Inspect config files carefully.",
        "fast",
        &[],
    )
    .unwrap();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "UPDATE bots SET preferred_model_id = 'gemini-4-argon' WHERE id = ?1",
            rusqlite::params![worker_bot.id],
        )
        .unwrap();
    }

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
        scope_nonce: Arc::new(Mutex::new("nonce-sync".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    // 1. Create an empty "New Chat"
    let conv: Value = client
        .post(format!("{base}/api/conversations"))
        .json(&json!({ "title": "New Chat", "workspace_root": ws.to_string_lossy() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conv_id = conv["id"].as_str().unwrap().to_string();

    // 2. Start async run -> response immediately returns conversation + user_message synchronously!
    let start_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": conv_id,
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-coordinator",
            "user_prompt": "Salom @Atlas cfg.json ni tekshir",
            "teamwork_mode": true,
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let run_id = start_res["run_id"].as_str().unwrap().to_string();
    assert_eq!(start_res["conversation_id"], conv_id);
    assert_eq!(start_res["conversation"]["title"], "Salom @Atlas cfg.json ni tekshir");
    assert_eq!(start_res["conversation"]["message_count"], 1);
    assert_eq!(start_res["user_message"]["role"], "user");
    assert_eq!(start_res["user_message"]["content"], "Salom @Atlas cfg.json ni tekshir");
    assert!(start_res["user_message"]["id"].as_str().unwrap().starts_with("msg_"));

    // 3. Immediately query messages (before delayed LLM finishes) -> user message is already persisted!
    let immediate_msgs: Value = client
        .get(format!("{base}/api/conversations/{conv_id}/messages"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let msg_arr = immediate_msgs["messages"].as_array().unwrap();
    assert_eq!(msg_arr.len(), 1);
    assert_eq!(msg_arr[0]["role"], "user");
    assert_eq!(msg_arr[0]["content"], "Salom @Atlas cfg.json ni tekshir");

    // 4. Immediately clicking "New Chat" must NOT reuse or collide with the just-sent chat!
    let next_conv: Value = client
        .post(format!("{base}/api/conversations"))
        .json(&json!({ "title": "New Chat", "workspace_root": ws.to_string_lossy() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(next_conv["id"], conv_id);
    assert_eq!(next_conv["reused"], false);

    // 5. Wait for async run completion
    let mut status = String::new();
    for _ in 0..60 {
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        let r: Value = client
            .get(format!("{base}/api/runs/{run_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        status = r["run"]["status"].as_str().unwrap_or("").to_string();
        if status == "completed" {
            break;
        }
    }
    assert_eq!(status, "completed");

    // 6. Verify NO duplicate user message was inserted, and assistant worker_reports carry caller metadata + joined_notice
    let final_msgs: Value = client
        .get(format!("{base}/api/conversations/{conv_id}/messages"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let final_arr = final_msgs["messages"].as_array().unwrap();
    let user_count = final_arr.iter().filter(|m| m["role"] == "user").count();
    assert_eq!(user_count, 1, "User message must not be duplicated");
    let assistant = final_arr.iter().find(|m| m["role"] == "assistant").unwrap();
    let rep = &assistant["worker_reports"][0];
    assert_eq!(rep["bot_name"], "Atlas");
    assert_eq!(rep["caller_bot_id"], "bot_koordinator");
    assert_eq!(rep["caller_bot_name"], "Gemini");
    assert_eq!(rep["delegated_goal"], rep["goal"]);
    assert!(!rep["delegated_goal"].as_str().unwrap_or("").is_empty());
    assert!(rep["joined_notice"].as_str().unwrap().contains("Atlas"));
    assert!(rep["joined_notice"].as_str().unwrap().contains("Gemini"));

    let conv_runs: Value = client
        .get(format!("{base}/api/conversations/{conv_id}/runs"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let runs_arr = conv_runs["runs"].as_array().unwrap();
    assert_eq!(runs_arr[0]["id"], run_id);
    assert_eq!(runs_arr[0]["status"], "completed");

    // Verify subagent_started and subagent_completed events also record caller metadata
    let (started_payload, completed_payload): (Value, Value) = {
        let conn = db.conn.lock().unwrap();
        let s: String = conn
            .query_row(
                "SELECT payload_json FROM run_events WHERE run_id = ?1 AND kind = 'subagent_started' LIMIT 1",
                rusqlite::params![run_id],
                |r| r.get(0),
            )
            .unwrap();
        let c: String = conn
            .query_row(
                "SELECT payload_json FROM run_events WHERE run_id = ?1 AND kind = 'subagent_completed' LIMIT 1",
                rusqlite::params![run_id],
                |r| r.get(0),
            )
            .unwrap();
        (serde_json::from_str(&s).unwrap(), serde_json::from_str(&c).unwrap())
    };
    assert_eq!(started_payload["caller_bot_id"], "bot_koordinator");
    assert_eq!(started_payload["caller_bot_name"], "Gemini");
    assert_eq!(started_payload["delegated_goal"], started_payload["goal"]);
    assert_eq!(completed_payload["caller_bot_id"], "bot_koordinator");
    assert_eq!(completed_payload["caller_bot_name"], "Gemini");
    assert_eq!(completed_payload["delegated_goal"], completed_payload["goal"]);

    // Verify Atlas respected its preferred_model_id ("gemini-4-argon") instead of coordinator's "mock-coordinator"
    let models_seen = mock_state.requested_models.lock().unwrap().clone();
    assert!(
        models_seen.iter().any(|m| m == "mock-coordinator"),
        "Coordinator must use its model; got {models_seen:?}"
    );
    assert!(
        models_seen.iter().any(|m| m == "gemini-4-argon"),
        "Worker bot must respect preferred_model_id='gemini-4-argon'; got {models_seen:?}"
    );
}

#[tokio::test]
async fn cloud_proxy_auth_retry_quota_voice_account_admin_and_zero_keys() {
    let _env_guard = ENV_LOCK.lock().await;

    struct EnvRestore {
        prev_cloud: Option<String>,
    }
    impl Drop for EnvRestore {
        fn drop(&mut self) {
            if let Some(v) = &self.prev_cloud {
                std::env::set_var("GEMINI_BOTS_CLOUD_URL", v);
            } else {
                std::env::remove_var("GEMINI_BOTS_CLOUD_URL");
            }
        }
    }
    let _restore = EnvRestore {
        prev_cloud: std::env::var("GEMINI_BOTS_CLOUD_URL").ok(),
    };

    #[derive(Clone)]
    struct MockCloudState {
        warmup_hits: Arc<AtomicUsize>,
        cloud_logout_hits: Arc<AtomicUsize>,
        force_401_once: Arc<AtomicBool>,
        force_429_quota: Arc<AtomicBool>,
        force_voice_401_once: Arc<AtomicBool>,
        force_voice_429: Arc<AtomicBool>,
        force_account_503: Arc<AtomicBool>,
        seen_ai_models: Arc<Mutex<Vec<String>>>,
        seen_tts_auth: Arc<Mutex<Vec<String>>>,
        seen_stt_auth: Arc<Mutex<Vec<String>>>,
    }

    async fn mock_cloud_healthz(State(st): State<MockCloudState>) -> Json<Value> {
        st.warmup_hits.fetch_add(1, Ordering::SeqCst);
        Json(json!({ "ok": true, "service": "mock-cloud" }))
    }

    async fn mock_cloud_google_auth(Json(body): Json<Value>) -> Response {
        if body["id_token"].is_null() && body["access_token"].is_null() {
            return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Missing Google token" }))).into_response();
        }
        Json(json!({
            "access_token": "cloud_jwt_initial",
            "refresh_token": "cloud_rt_initial",
            "expires_in": 900
        }))
        .into_response()
    }

    async fn mock_cloud_pkce_token(Json(body): Json<Value>) -> Response {
        if body["refresh_token"].as_str() == Some("cloud_rt_initial") {
            return Json(json!({
                "access_token": "cloud_jwt_refreshed",
                "refresh_token": "cloud_rt_rotated",
                "expires_in": 900
            }))
            .into_response();
        }
        if body["refresh_token"].as_str() == Some("cloud_rt_rotated") {
            return Json(json!({
                "access_token": "cloud_jwt_refreshed_2",
                "refresh_token": "cloud_rt_rotated_2",
                "expires_in": 900
            }))
            .into_response();
        }
        (StatusCode::UNAUTHORIZED, Json(json!({ "error": "Invalid refresh token" }))).into_response()
    }

    async fn mock_cloud_logout(State(st): State<MockCloudState>) -> Json<Value> {
        st.cloud_logout_hits.fetch_add(1, Ordering::SeqCst);
        Json(json!({ "ok": true }))
    }

    async fn mock_cloud_models() -> Json<Value> {
        Json(json!({ "plan": "pro", "models": [{ "id": "gemini-4-kripton" }] }))
    }

    async fn mock_cloud_ai_completions(
        State(st): State<MockCloudState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Response {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if st.force_401_once.swap(false, Ordering::SeqCst) {
            return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "JWT expired" }))).into_response();
        }
        if st.force_429_quota.load(Ordering::SeqCst) {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({
                    "error": "Daily token quota reached (5,000,000 / 5,000,000). Upgrade plan in Settings.",
                    "code": "quota_exceeded"
                })),
            )
                .into_response();
        }
        assert!(
            auth.starts_with("Bearer cloud_jwt_"),
            "Expected Cloud Bearer JWT, got: {auth}"
        );
        st.seen_ai_models
            .lock()
            .unwrap()
            .push(body["model"].as_str().unwrap_or("").to_string());

        let chunks = vec![
            json!({"choices":[{"delta":{"content":"Cloud response OK via Kripton."}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":8,"total_tokens":18}}).to_string(),
        ];
        let s = async_stream::stream! {
            for c in chunks {
                yield Ok::<Event, Infallible>(Event::default().data(c));
            }
            yield Ok(Event::default().data("[DONE]"));
        };
        Sse::new(s).into_response()
    }

    async fn mock_cloud_voice_tts(
        State(st): State<MockCloudState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Response {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        st.seen_tts_auth.lock().unwrap().push(auth);
        if st.force_voice_401_once.swap(false, Ordering::SeqCst) {
            return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "JWT expired" }))).into_response();
        }
        if st.force_voice_429.load(Ordering::SeqCst) {
            return (
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({ "error": "Daily token quota exceeded", "code": "quota_exceeded" })),
            )
                .into_response();
        }
        assert_eq!(body["input"], "Salom dunyo");
        let pcm = vec![0u8; 440];
        ([(axum::http::header::CONTENT_TYPE, "audio/pcm")], pcm).into_response()
    }

    async fn mock_cloud_voice_stt(
        State(st): State<MockCloudState>,
        headers: HeaderMap,
        Json(body): Json<Value>,
    ) -> Json<Value> {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        st.seen_stt_auth.lock().unwrap().push(auth);
        assert!(!body["audio_base64"].as_str().unwrap_or("").is_empty());
        assert_eq!(body["format_hint"], "wav");
        assert_eq!(body["mime_format"], "wav");
        Json(json!({ "text": "Transcribed via Cloud", "model": "gemini-4-voice-stt" }))
    }

    async fn mock_cloud_account(State(st): State<MockCloudState>) -> Response {
        if st.force_account_503.load(Ordering::SeqCst) {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "NVIDIA_NIM_API_KEY is not configured on cloud proxy" })),
            )
                .into_response();
        }
        Json(json!({
            "email": "kai@geminibots.local",
            "is_admin": true,
            "is_unlimited": false,
            "plan_code": "pro",
            "plan_name": "Pro",
            "price_label": "20k UZS / mo",
            "price_uzs": 20000,
            "tokens_used_today": 1200,
            "daily_token_limit": 25000000,
            "multiplier_label": "25M tokens/day (1x)",
            "percent_used": 0.01
        }))
        .into_response()
    }

    async fn mock_cloud_redeem(Json(body): Json<Value>) -> Json<Value> {
        Json(json!({ "ok": true, "redeemed_code": body["code"], "plan_code": "ultra" }))
    }

    async fn mock_cloud_admin_grant(Json(body): Json<Value>) -> Json<Value> {
        Json(json!({ "ok": true, "email": body["email"], "plan_code": body["plan_code"] }))
    }

    async fn mock_cloud_admin_create_code(Json(body): Json<Value>) -> Json<Value> {
        Json(json!({ "ok": true, "code": "GB-ULTRA-999", "plan_code": body["plan_code"] }))
    }

    async fn mock_cloud_admin_list_codes() -> Json<Value> {
        Json(json!({ "codes": [{ "code": "GB-ULTRA-999", "plan_code": "ultra" }] }))
    }

    let cloud_state = MockCloudState {
        warmup_hits: Arc::new(AtomicUsize::new(0)),
        cloud_logout_hits: Arc::new(AtomicUsize::new(0)),
        force_401_once: Arc::new(AtomicBool::new(true)),
        force_429_quota: Arc::new(AtomicBool::new(false)),
        force_voice_401_once: Arc::new(AtomicBool::new(false)),
        force_voice_429: Arc::new(AtomicBool::new(false)),
        force_account_503: Arc::new(AtomicBool::new(false)),
        seen_ai_models: Arc::new(Mutex::new(Vec::new())),
        seen_tts_auth: Arc::new(Mutex::new(Vec::new())),
        seen_stt_auth: Arc::new(Mutex::new(Vec::new())),
    };
    let cloud_app = Router::new()
        .route("/healthz", get(mock_cloud_healthz))
        .route("/v1/auth/google", post(mock_cloud_google_auth))
        .route("/v1/auth/pkce/token", post(mock_cloud_pkce_token))
        .route("/v1/auth/logout", post(mock_cloud_logout))
        .route("/v1/models", get(mock_cloud_models))
        .route("/v1/ai/chat/completions", post(mock_cloud_ai_completions))
        .route("/v1/voice/tts", post(mock_cloud_voice_tts))
        .route("/v1/voice/transcribe", post(mock_cloud_voice_stt))
        .route("/v1/account/quota", get(mock_cloud_account))
        .route("/v1/billing/redeem", post(mock_cloud_redeem))
        .route("/v1/admin/grant-plan", post(mock_cloud_admin_grant))
        .route("/v1/admin/codes", get(mock_cloud_admin_list_codes).post(mock_cloud_admin_create_code))
        .with_state(cloud_state.clone());
    let cloud_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cloud_addr = cloud_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(cloud_listener, cloud_app).await;
    });

    let cloud_url = format!("http://{cloud_addr}");
    std::env::set_var("GEMINI_BOTS_CLOUD_URL", &cloud_url);
    assert_eq!(gemini_bots_runtime::providers::cloud_base_url(), cloud_url);

    let dir = tempdir().unwrap();
    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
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
        scope_nonce: Arc::new(Mutex::new("nonce-cloud".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    // Wait briefly for non-blocking startup warm-up /healthz ping
    for _ in 0..20 {
        if cloud_state.warmup_hits.load(Ordering::SeqCst) > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
    assert!(
        cloud_state.warmup_hits.load(Ordering::SeqCst) >= 1,
        "Startup must spawn non-blocking GET <cloud_base_url>/healthz warm-up ping"
    );

    // 1. Verify Gemini 4 Kripton canonical name + zero built-in keys when signed out
    let models_res: Value = client
        .get(format!("{base}/api/models?provider_id=gemini_studio"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let kripton = models_res["models"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == "gemini-4-kripton")
        .unwrap();
    assert_eq!(kripton["name"], "Gemini 4 Kripton");

    let prov_out: Value = client
        .get(format!("{base}/api/providers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let studio_out = prov_out["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "gemini_studio")
        .unwrap();
    assert_eq!(studio_out["has_key"], false);

    let voice_out: Value = client
        .get(format!("{base}/api/voice/models"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(voice_out["has_openrouter_key"], false);

    let settings_out: Value = client
        .get(format!("{base}/api/settings?scope=global"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(settings_out["settings"]["voice_auto_speak"]["value"], "false");

    // Signed-out GET /api/cloud/account returns safe defaults
    let acct_out: Value = client
        .get(format!("{base}/api/cloud/account"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(acct_out["signed_in"], false);
    assert_eq!(acct_out["plan_code"], "basic");
    assert_eq!(acct_out["price_label"], "Free");
    assert_eq!(acct_out["daily_token_limit"], 5_000_000);
    assert_eq!(acct_out["plans"].as_array().unwrap().len(), 4);
    assert_eq!(acct_out["cloud_url"], cloud_url);

    // 2. Simulate Google sign-in stored via DPAPI
    save_stored_tokens(
        &db,
        &GoogleTokenBundle {
            access_token: "ya29.cloud_test_access".into(),
            refresh_token: Some("1//cloud_test_refresh".into()),
            expires_at: Some((chrono::Utc::now() + chrono::Duration::seconds(3600)).to_rfc3339()),
            scope: Some("openid email profile".into()),
            id_token: Some("eyJ.cloud_test_id".into()),
            cloud_access_token: None,
            cloud_refresh_token: None,
            cloud_expires_at: None,
            ..Default::default()
        },
    )
    .unwrap();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT OR REPLACE INTO settings(scope, key, value, updated_at) VALUES ('global', 'google_oauth_profile', ?1, ?2)",
            rusqlite::params![
                json!({ "sub": "u1", "email": "kai@geminibots.local", "name": "Kai" }).to_string(),
                chrono::Utc::now().to_rfc3339()
            ],
        )
        .unwrap();
    }

    // Signed in -> gemini_studio reports Ready & voice reports has_openrouter_key == true
    let prov_in: Value = client
        .get(format!("{base}/api/providers"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let studio_in = prov_in["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "gemini_studio")
        .unwrap();
    assert_eq!(studio_in["has_key"], true);
    assert_eq!(studio_in["status"], "Ready");

    let voice_in: Value = client
        .get(format!("{base}/api/voice/models"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(voice_in["has_openrouter_key"], true);

    // 3. Cloud Account + Redeem + Admin bridge endpoints
    let acct_in: Value = client
        .get(format!("{base}/api/cloud/account"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(acct_in["signed_in"], true);
    assert_eq!(acct_in["plan_code"], "pro");
    assert_eq!(acct_in["is_admin"], true);

    // 3b. Cloud Account fallback when Cloud returns 503 scrubs upstream env vars
    cloud_state.force_account_503.store(true, Ordering::SeqCst);
    let acct_503 = client
        .get(format!("{base}/api/cloud/account"))
        .send()
        .await
        .unwrap();
    assert_eq!(acct_503.status(), StatusCode::OK);
    let acct_503_json: Value = acct_503.json().await.unwrap();
    assert_eq!(acct_503_json["signed_in"], true);
    assert_eq!(acct_503_json["display_name"], "Kai");
    assert_eq!(acct_503_json["plan_code"], "basic");
    let cloud_err = acct_503_json["cloud_error"].as_str().unwrap_or("");
    assert!(!cloud_err.is_empty());
    assert!(!cloud_err.contains("NVIDIA_NIM"), "Leaked upstream env key: {cloud_err}");
    cloud_state.force_account_503.store(false, Ordering::SeqCst);

    let redeem_res: Value = client
        .post(format!("{base}/api/cloud/redeem"))
        .json(&json!({ "code": "GB-ULTRA-999" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(redeem_res["ok"], true);
    assert_eq!(redeem_res["plan_code"], "ultra");

    let grant_res: Value = client
        .post(format!("{base}/api/cloud/admin/grant-plan"))
        .json(&json!({ "email": "dev@example.com", "plan_code": "pro", "duration_days": 30 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(grant_res["ok"], true);

    let create_code_res: Value = client
        .post(format!("{base}/api/cloud/admin/codes"))
        .json(&json!({ "plan_code": "ultra", "duration_days": 30 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_code_res["code"], "GB-ULTRA-999");

    let list_codes_res: Value = client
        .get(format!("{base}/api/cloud/admin/codes"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_codes_res["codes"][0]["code"], "GB-ULTRA-999");

    // 4. Diagnostics export redacts Google & Cloud tokens
    let diag: Value = client
        .get(format!("{base}/api/diagnostics/export"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let diag_str = diag["diagnostics_json"].as_str().unwrap();
    assert!(!diag_str.contains("ya29.cloud_test_access"));
    assert!(!diag_str.contains("cloud_jwt_initial"));
    assert!(!diag_str.contains("cloud_rt_initial"));

    // 5. Cloud AI completion with 401 JWT refresh retry!
    let run_ok: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_cloud_1",
            "workspace_root": null,
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "gemini_studio",
            "model_id": "gemini-4-ultra",
            "user_prompt": "Salom",
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_ok["status"], "completed");
    assert_eq!(run_ok["content"], "Cloud response OK via Kripton.");
    assert_eq!(
        cloud_state.seen_ai_models.lock().unwrap().as_slice(),
        &["gemini-4-kripton".to_string()]
    );

    // 6. Cloud 429 quota exceeded returns clean user-facing error without NIM branding
    cloud_state.force_429_quota.store(true, Ordering::SeqCst);
    let run_quota = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_cloud_1",
            "workspace_root": null,
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "gemini_studio",
            "model_id": "gemini-4-ultra",
            "user_prompt": "Quota check",
            "async_mode": false
        }))
        .send()
        .await
        .unwrap();
    assert!(!run_quota.status().is_success());
    let quota_json: Value = run_quota.json().await.unwrap();
    let err_msg = quota_json["error"].as_str().unwrap();
    assert!(err_msg.contains("Daily token quota reached"));
    assert!(err_msg.contains("Upgrade plan in Settings"));
    assert!(!err_msg.to_ascii_lowercase().contains("nim"));

    // 7. Cloud Voice TTS (401 refresh retry + 429 quota formatting) & STT proxy
    cloud_state.force_voice_401_once.store(true, Ordering::SeqCst);
    let tts_res: Value = client
        .post(format!("{base}/api/voice/tts"))
        .json(&json!({ "text": "Salom dunyo", "model": "heygen/heygen-voice-1-turbo", "voice": "noelle" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tts_res["tts"]["upstream"], "gemini_cloud");
    assert!(tts_res["tts"]["data_url"].as_str().unwrap().starts_with("data:audio/wav;base64,"));
    assert_eq!(
        cloud_state.seen_tts_auth.lock().unwrap().as_slice(),
        &[
            "Bearer cloud_jwt_refreshed".to_string(),
            "Bearer cloud_jwt_refreshed_2".to_string()
        ]
    );

    cloud_state.force_voice_429.store(true, Ordering::SeqCst);
    let tts_quota = client
        .post(format!("{base}/api/voice/tts"))
        .json(&json!({ "text": "Salom dunyo", "model": "heygen/heygen-voice-1-turbo", "voice": "noelle" }))
        .send()
        .await
        .unwrap();
    assert!(!tts_quota.status().is_success());
    let tts_quota_json: Value = tts_quota.json().await.unwrap();
    let tts_err = tts_quota_json["error"].as_str().unwrap();
    assert!(tts_err.contains("Daily token quota exceeded. Upgrade plan in Settings."), "Unexpected TTS 429 msg: {tts_err}");
    assert!(!tts_err.to_ascii_lowercase().contains("nim"));
    assert!(!tts_err.to_ascii_lowercase().contains("openrouter"));
    cloud_state.force_voice_429.store(false, Ordering::SeqCst);

    let sample_wav_b64 = {
        use base64::Engine as _;
        let wav = gemini_bots_runtime::voice::wrap_pcm16_as_wav(&[0u8; 32], 16_000, 1);
        base64::engine::general_purpose::STANDARD.encode(&wav)
    };
    let stt_res: Value = client
        .post(format!("{base}/api/voice/transcribe"))
        .json(&json!({ "audio_base64": sample_wav_b64, "format": "wav", "hint_lang": "en" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stt_res["transcript"]["text"], "Transcribed via Cloud");
    assert_eq!(stt_res["transcript"]["upstream"], "gemini_cloud");
    assert_eq!(cloud_state.seen_stt_auth.lock().unwrap()[0], "Bearer cloud_jwt_refreshed_2");

    // 8. Logout clears Google & Cloud tokens cleanly
    client
        .post(format!("{base}/api/auth/google/logout"))
        .send()
        .await
        .unwrap();
    for _ in 0..30 {
        if cloud_state.cloud_logout_hits.load(Ordering::SeqCst) >= 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(
        cloud_state.cloud_logout_hits.load(Ordering::SeqCst) >= 1,
        "Logout must call Cloud /v1/auth/logout"
    );
    let voice_after: Value = client
        .get(format!("{base}/api/voice/models"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(voice_after["has_openrouter_key"], false);
}

async fn mock_council_and_inline_sse(
    State(st): State<MockLlmState>,
    Json(body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let idx = st.turn.fetch_add(1, Ordering::SeqCst);
    let body_str = serde_json::to_string(&body).unwrap_or_default();
    st.seen_prompts.lock().unwrap().push(body_str.clone());

    let chunks: Vec<String> = if body_str.contains("inline code editor (Ctrl+K)") {
        vec![
            json!({ "choices": [{ "delta": { "content": "```ts\n  return a + b;\n```" } }] }).to_string(),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string(),
        ]
    } else if body_str.contains("Round 3 (Consensus Synthesis)") {
        vec![
            json!({ "choices": [{ "delta": { "content": "Round 3 Consensus Verdict: Enable WAL mode with periodic passive checkpoints." } }] }).to_string(),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string(),
        ]
    } else if body_str.contains("Round 2 (Peer Critique)") {
        vec![
            json!({ "choices": [{ "delta": { "content": format!("Round 2 peer critique #{idx}: Agree on WAL, watch out for long-lived readers blocking checkpoints.") } }] }).to_string(),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string(),
        ]
    } else if body_str.contains("Round 1 of a multi-bot Council") {
        vec![
            json!({ "choices": [{ "delta": { "content": format!("Round 1 independent draft #{idx}: SQLite WAL improves concurrent reads while keeping crash durability.") } }] }).to_string(),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string(),
        ]
    } else if body_str.contains("start_council_debate") && !body_str.contains("Studio Council Deliberation Transcript") {
        vec![
            json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": "call_council_1", "function": { "name": "start_council_debate", "arguments": "{\"topic\":\"Compare SQLite WAL vs rollback journal\"}" } }] } }] }).to_string(),
            json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }] }).to_string(),
        ]
    } else {
        vec![
            json!({ "choices": [{ "delta": { "content": "Consensus Verdict: Enable WAL mode with periodic passive checkpoints (Blue edge glow)." } }] }).to_string(),
            json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }).to_string(),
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
async fn v090_council_three_round_debate_and_ctrl_k_inline_patch() {
    let mock_state = MockLlmState {
        turn: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_council_and_inline_sse))
        .with_state(mock_state.clone());
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::write(ws.join("math.ts"), "export function add(a: number, b: number) {\n  return a - b;\n}\n").unwrap();

    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    upsert_custom_provider(
        &db,
        Some("mock_oai".into()),
        "Mock OpenAI".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        Some("mock-user-model".into()),
        None,
        None,
        Some("sk-mock-local-123".into()),
    )
    .unwrap();

    let skills_dir = dir.path().join("skills");
    std::fs::create_dir_all(&skills_dir).unwrap();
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
        scope_nonce: Arc::new(Mutex::new("nonce-v090".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });

    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    // 1. Seed a squad so Council runs across real distinct Studio bots
    let sq: Value = client
        .post(format!("{base}/api/bots/squad"))
        .json(&json!({ "preset": "bug_hunter" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sq["bots"].as_array().unwrap().len(), 3);

    // 2. Run /council end-to-end (Round 1 drafts -> Round 2 critiques -> Round 3 verdict)
    let council_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_council_090",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-user-model",
            "user_prompt": "/council Compare SQLite WAL vs rollback journal",
            "council_mode": true,
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(council_res["status"], "completed");
    assert!(council_res["content"].as_str().unwrap().contains("Consensus Verdict"));
    let reports = council_res["worker_reports"].as_array().unwrap();
    assert!(reports.len() >= 4, "Expected both Round 1 drafts and Round 2 critiques, got {}", reports.len());
    assert!(reports.iter().any(|r| r["phase"] == "round_1_draft"));
    assert!(reports.iter().any(|r| r["phase"] == "round_2_critique"));
    assert!(reports.iter().all(|r| r["task_id"].is_string() && r["bot_slug"].is_string() && r["report"].is_string()));

    let run_id = council_res["run_id"].as_str().unwrap();
    let (council_rounds_count, council_verdict_count): (i64, i64) = {
        let conn = db.conn.lock().unwrap();
        let rc: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM run_events WHERE run_id = ?1 AND kind = 'council_round'",
                rusqlite::params![run_id],
                |r| r.get(0),
            )
            .unwrap();
        let vc: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM run_events WHERE run_id = ?1 AND kind = 'council_verdict' AND payload_json LIKE '%Consensus Verdict%'",
                rusqlite::params![run_id],
                |r| r.get(0),
            )
            .unwrap();
        (rc, vc)
    };
    assert_eq!(council_rounds_count, 3);
    assert_eq!(council_verdict_count, 1);

    // 3. Ctrl+K Inline AI Patch returns diff & updated_content without mutating disk directly, including empty files!
    let patch_res: Value = client
        .post(format!("{base}/api/patch/inline-ai"))
        .json(&json!({
            "workspace_root": ws.to_string_lossy(),
            "path": "math.ts",
            "start_line": 2,
            "end_line": 2,
            "instruction": "Fix bug to add instead of subtract",
            "provider_id": "mock_oai",
            "model_id": "mock-user-model"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patch_res["ok"], true);
    assert_eq!(patch_res["original_snippet"], "  return a - b;");
    assert_eq!(patch_res["replacement_snippet"], "  return a + b;");
    assert!(patch_res["diff"].as_str().unwrap().contains("+  return a + b;"));

    std::fs::write(ws.join("empty.ts"), "").unwrap();
    let empty_patch: Value = client
        .post(format!("{base}/api/patch/inline-ai"))
        .json(&json!({
            "workspace_root": ws.to_string_lossy(),
            "path": "empty.ts",
            "start_line": 1,
            "end_line": 1,
            "instruction": "Add export const x = 1",
            "current_content": "",
            "provider_id": "mock_oai",
            "model_id": "mock-user-model"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(empty_patch["ok"], true);
    assert!(!empty_patch["updated_content"].as_str().unwrap().is_empty());

    // 4. Computer mode preserves model_id, resets active=false on completion, and NEVER emits rainbow glow
    let comp_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_comp_090",
            "bot_id": "bot_koordinator",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-user-model",
            "user_prompt": "/computer check status",
            "computer_mode": true,
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(comp_res["status"], "completed");
    let comp_st: Value = client
        .get(format!("{base}/api/computer/state"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(comp_st["state"]["active"], false);
    assert_eq!(comp_st["state"]["glow_mode"], "none");
    assert_eq!(comp_st["state"]["phase"], "idle");

    let comp_run_id = comp_res["run_id"].as_str().unwrap();
    let rainbow_count: i64 = {
        let conn = db.conn.lock().unwrap();
        conn.query_row(
            "SELECT COUNT(*) FROM run_events WHERE run_id = ?1 AND kind = 'computer_updated' AND LOWER(payload_json) LIKE '%rainbow%'",
            rusqlite::params![comp_run_id],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert_eq!(rainbow_count, 0, "Rainbow glow must NEVER be emitted");
    assert!(mock_state.seen_prompts.lock().unwrap().iter().all(|p| p.contains("mock-user-model")));
}

async fn mock_subagent_dedup_chat_completions(
    State(st): State<MockLlmState>,
    Json(body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let body_str = body.to_string();
    st.seen_prompts.lock().unwrap().push(body_str.clone());

    let chunks: Vec<String> = if body_str.contains("working collaboratively as a teammate bot") {
        vec![
            json!({"choices":[{"delta":{"content":"[Worker Concise] Audited layout cleanly."}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ]
    } else {
        let turn_idx = st.turn.fetch_add(1, Ordering::SeqCst);
        if turn_idx == 0 {
            // Turn 0: self-ping to Planner + two duplicate pings to Researcher in same wave
            vec![
                json!({"choices":[{"delta":{"tool_calls":[{
                    "index":0,
                    "id":"tc_dup_1",
                    "function":{
                        "name":"delegate_subagents",
                        "arguments":json!({
                            "tasks": [
                                { "bot_slug": "planner", "goal": "Self ping that must be skipped" },
                                { "bot_slug": "researcher", "goal": "Research single-file todo glassmorphism and accessible empty states with keyboard shortcuts" },
                                { "bot_slug": "researcher", "goal": "Research   single-file   todo glassmorphism and accessible empty states with keyboard shortcuts" }
                            ]
                        }).to_string()
                    }
                }]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            ]
        } else if turn_idx == 1 {
            // Turn 1: coordinator attempts exact same Researcher goal again -> must reuse cached report cleanly
            vec![
                json!({"choices":[{"delta":{"tool_calls":[{
                    "index":0,
                    "id":"tc_dup_2",
                    "function":{
                        "name":"delegate_subagents",
                        "arguments":json!({
                            "tasks": [
                                { "bot_slug": "researcher", "goal": "Research single-file todo glassmorphism and accessible empty states with keyboard shortcuts" }
                            ]
                        }).to_string()
                    }
                }]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            ]
        } else {
            vec![
                json!({"choices":[{"delta":{"content":"Completed cleanly with single deduped Researcher report."}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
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
async fn test_delegate_subagents_dedup_self_ping_and_concise_status() {
    let mock_state = MockLlmState {
        turn: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_subagent_dedup_chat_completions))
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
        Some("mock-coordinator".into()),
        None,
        None,
        Some("sk-mock-local".into()),
    )
    .unwrap();

    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        dir.path().join("skills"),
    ));
    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token: None,
        runtime_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir: dir.path().join("skills"),
        scope_nonce: Arc::new(Mutex::new("nonce-dedup".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    let bots_res: Value = client
        .get(format!("{base}/api/bots"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let bots_arr = bots_res["bots"].as_array().cloned().unwrap_or_default();
    let mut planner_id = bots_arr
        .iter()
        .find(|b| b["slug"] == "planner" || b["name"] == "Planner")
        .and_then(|b| b["id"].as_str())
        .map(String::from);
    if planner_id.is_none() {
        let created: Value = client
            .post(format!("{base}/api/bots"))
            .json(&json!({
                "name": "Planner",
                "slug": "planner",
                "role": "coordinator",
                "system_prompt": "Coordinate tasks cleanly.",
                "model_policy": "balanced"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        planner_id = created["bot"]["id"].as_str().map(String::from);
    }
    let planner_id = planner_id.expect("Expected Planner bot id");

    if !bots_arr
        .iter()
        .any(|b| b["slug"] == "researcher" || b["name"] == "Researcher")
    {
        let _ = client
            .post(format!("{base}/api/bots"))
            .json(&json!({
                "name": "Researcher",
                "slug": "researcher",
                "role": "researcher",
                "system_prompt": "Research patterns concisely.",
                "model_policy": "fast"
            }))
            .send()
            .await
            .unwrap();
    }

    let conv: Value = client
        .post(format!("{base}/api/conversations"))
        .json(&json!({ "title": "Dedup Ping Test", "bot_id": planner_id, "workspace_root": ws.to_string_lossy() }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conv_id = conv["id"].as_str().unwrap().to_string();

    let run_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": conv_id,
            "workspace_root": ws.to_string_lossy(),
            "bot_id": planner_id,
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-coordinator",
            "user_prompt": "Ask @Researcher to analyze patterns",
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_res["status"], "completed");
    let run_id = run_res["run_id"].as_str().unwrap();

    let (started_summaries, completed_count): (Vec<String>, i64) = {
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT summary FROM run_events WHERE run_id = ?1 AND kind = 'subagent_started'")
            .unwrap();
        let rows: Vec<String> = stmt
            .query_map(rusqlite::params![run_id], |r| r.get(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        let done_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM run_events WHERE run_id = ?1 AND kind = 'subagent_completed'",
                rusqlite::params![run_id],
                |r| r.get(0),
            )
            .unwrap();
        (rows, done_cnt)
    };

    assert_eq!(
        started_summaries.len(),
        1,
        "Self-ping & duplicate Researcher pings must coalesce to 1 subagent_started; got {started_summaries:?}"
    );
    assert_eq!(completed_count, 1, "Every started subagent must complete cleanly 1-for-1");
    assert!(
        started_summaries[0].starts_with("Running @") && started_summaries[0].len() <= 60,
        "subagent_started summary must stay concise instead of echoing long goals; got {:?}",
        started_summaries[0]
    );
}

#[derive(Clone)]
struct Wave1SlowLlmState {
    calls: Arc<Mutex<Vec<(String, String)>>>,
    delay_ms: u64,
}

async fn mock_wave1_slow_chat(
    State(st): State<Wave1SlowLlmState>,
    Json(body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let msgs_str = body.to_string();
    let tag = if let Some(u) = body
        .get("messages")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.iter().rev().find(|m| m["role"] == "user"))
        .and_then(|m| m["content"].as_str())
    {
        u.to_string()
    } else {
        "empty".into()
    };
    st.calls
        .lock()
        .unwrap()
        .push((tag.clone(), msgs_str));
    if st.delay_ms > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(st.delay_ms)).await;
    }
    let reply = format!("Done:{tag}");
    let chunks = vec![
        json!({"choices":[{"delta":{"content": reply}}]}).to_string(),
        json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
    ];
    let s = async_stream::stream! {
        for c in chunks {
            yield Ok(Event::default().data(c));
        }
        yield Ok(Event::default().data("[DONE]"));
    };
    Sse::new(s)
}

#[tokio::test]
async fn test_wave1_parallel_chats_fifo_queue_nonces_and_sse_lag_catchup() {
    let llm_st = Wave1SlowLlmState {
        calls: Arc::new(Mutex::new(Vec::new())),
        delay_ms: 220,
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_wave1_slow_chat))
        .with_state(llm_st.clone());
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    let ws1 = dir.path().join("ws1");
    let ws2 = dir.path().join("ws2");
    std::fs::create_dir_all(&ws1).unwrap();
    std::fs::create_dir_all(&ws2).unwrap();

    upsert_custom_provider(
        &db,
        Some("mock_oai".into()),
        "Mock OpenAI".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        Some("mock-fast".into()),
        None,
        None,
        Some("sk-mock-local".into()),
    )
    .unwrap();

    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        dir.path().join("skills"),
    ));
    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token: None,
        runtime_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir: dir.path().join("skills"),
        scope_nonce: Arc::new(Mutex::new("global-nonce".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    // Launch conv_A run 1 + conv_B run 1 concurrently
    let (r_a1, r_b1) = tokio::join!(
        async {
            client
                .post(format!("{base}/api/runs"))
                .json(&json!({
                    "conversation_id": "conv_A",
                    "workspace_root": ws1.to_string_lossy(),
                    "bot_id": "bot_builder",
                    "execution_mode": ExecutionMode::Execute,
                    "permission_profile": PermissionProfile::AutoApprove,
                    "provider_id": "mock_oai",
                    "model_id": "mock-fast",
                    "user_prompt": "TASK_A1",
                    "async_mode": true
                }))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        },
        async {
            client
                .post(format!("{base}/api/runs"))
                .json(&json!({
                    "conversation_id": "conv_B",
                    "workspace_root": ws2.to_string_lossy(),
                    "bot_id": "bot_builder",
                    "execution_mode": ExecutionMode::Execute,
                    "permission_profile": PermissionProfile::AutoApprove,
                    "provider_id": "mock_oai",
                    "model_id": "mock-fast",
                    "user_prompt": "TASK_B1",
                    "async_mode": true
                }))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    );
    assert_eq!(r_a1["status"], "running");
    assert_eq!(r_b1["status"], "running");
    let id_a1 = r_a1["run_id"].as_str().unwrap().to_string();
    let id_b1 = r_b1["run_id"].as_str().unwrap().to_string();

    // Enqueue A2 & A3 behind active A1
    let r_a2: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_A",
            "workspace_root": ws1.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-fast",
            "user_prompt": "TASK_A2",
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_a2["status"], "queued");
    assert_eq!(r_a2["queued"], true);
    assert_eq!(r_a2["queue_position"], 1);
    let id_a2 = r_a2["run_id"].as_str().unwrap().to_string();

    let r_a3: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_A",
            "workspace_root": ws1.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-fast",
            "user_prompt": "TASK_A3",
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_a3["status"], "queued");
    assert_eq!(r_a3["queue_position"], 2);
    let id_a3 = r_a3["run_id"].as_str().unwrap().to_string();

    let q_res: Value = client
        .get(format!("{base}/api/runs/queue?conversation_id=conv_A"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_res["queue"].as_array().unwrap().len(), 2);

    // Cancel queued run A3 before it starts
    let del_a3: Value = client
        .delete(format!("{base}/api/runs/{id_a3}/queue"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_a3["removed"], true);

    // Per-conversation nonce isolation: changing workspace on conv_B preserves conv_A's nonce
    let conv_a_nonce_before = runs.scope_nonce_for_conv("conv_A", "global-nonce");
    let _ws_sel: Value = client
        .post(format!("{base}/api/workspaces"))
        .json(&json!({ "root_path": ws2.to_string_lossy(), "conversation_id": "conv_B" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let conv_a_nonce_after = runs.scope_nonce_for_conv("conv_A", "global-nonce");
    assert_eq!(conv_a_nonce_before, conv_a_nonce_after);

    // Wait for A1, B1, and dequeued A2 to finish
    for target_id in [&id_a1, &id_b1, &id_a2] {
        let mut completed = false;
        for _ in 0..80 {
            let st: Value = client
                .get(format!("{base}/api/runs/{target_id}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if st["run"]["status"] == "completed" {
                completed = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(completed, "Run {target_id} did not reach completed status");
    }

    // Verify FIFO order for conv_A: TASK_A1 appeared before TASK_A2, and TASK_A3 never ran
    let recorded: Vec<String> = llm_st
        .calls
        .lock()
        .unwrap()
        .iter()
        .map(|(u, _)| u.clone())
        .collect();
    let pos_a1 = recorded.iter().position(|x| x == "TASK_A1").unwrap();
    let pos_a2 = recorded.iter().position(|x| x == "TASK_A2").unwrap();
    assert!(pos_a1 < pos_a2, "FIFO order violated: {recorded:?}");
    assert!(!recorded.iter().any(|x| x == "TASK_A3"));

    // Verify SSE RecvError::Lagged DB-backed catch-up!
    let lag_run = "run_lag_test";
    {
        let conn = db.conn.lock().unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        conn.execute(
            "INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_steps, status, started_at)
             VALUES (?1,'conv_A',?2,'bot_builder',1,'execute','auto_approve','mock_oai','mock-fast','lag','ok',5,'running',?3)",
            rusqlite::params![lag_run, ws1.to_string_lossy().to_string(), now],
        )
        .unwrap();
    }
    let _ = runs.emit_event(lag_run, "step_init", Some("Gemini"), None, "ev1", None, json!({}));
    let mut sse_resp = client
        .get(format!("{base}/api/runs/{lag_run}/events?last_seq=0"))
        .send()
        .await
        .unwrap();
    let first_chunk = sse_resp.chunk().await.unwrap().unwrap();
    assert!(String::from_utf8_lossy(&first_chunk).contains("ev1"));
    // Insert a target DB event directly AFTER overflowing broadcast channel with 4200 dummy events
    for i in 0..4200 {
        let _ = runs.event_bus.send(gemini_bots_runtime::models::RunEvent {
            run_id: "other_noise".into(),
            seq: i,
            timestamp: String::new(),
            kind: "noise".into(),
            agent_id: None,
            tool_call_id: None,
            summary: String::new(),
            artifact_id: None,
            payload: json!({}),
        });
    }
    let _ = runs.emit_event(lag_run, "after_lag", Some("Gemini"), None, "MISSED_RECOVERED", None, json!({}));
    let mut saw_recovered = false;
    for _ in 0..10 {
        if let Ok(Ok(Some(ch))) = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            sse_resp.chunk(),
        )
        .await
        {
            let txt = String::from_utf8_lossy(&ch);
            if txt.contains("MISSED_RECOVERED") {
                saw_recovered = true;
                break;
            }
        }
    }
    assert!(saw_recovered, "SSE RecvError::Lagged must catch up missed DB events cleanly");
}

#[derive(Clone)]
struct Wave1PatchMockState {
    step: Arc<AtomicUsize>,
    seen_prompts: Arc<Mutex<Vec<String>>>,
}

async fn mock_wave1_rules_and_patch_llm(
    State(st): State<Wave1PatchMockState>,
    Json(body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let raw = body.to_string();
    st.seen_prompts.lock().unwrap().push(raw.clone());
    let turn = st.step.fetch_add(1, Ordering::SeqCst);
    let last_user = body
        .get("messages")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.iter().rev().find(|m| m["role"] == "user"))
        .and_then(|m| m["content"].as_str())
        .unwrap_or("");
    let chunks = if last_user.contains("/plan") {
        vec![
            json!({"choices":[{"delta":{"content":"Plan only mode acknowledged."}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ]
    } else if turn == 1 {
        // Modify src/app.ts line 2 and create src/bot_created.ts
        let new_app = "line1\nBOT_EDITED_LINE2\nline3\nline4\n";
        vec![
            json!({"choices":[{"delta":{"tool_calls":[
                {"index":0,"id":"p_1","function":{"name":"apply_patch","arguments":json!({"path":"src/app.ts","new_content":new_app}).to_string()}},
                {"index":1,"id":"p_2","function":{"name":"apply_patch","arguments":json!({"path":"src/bot_created.ts","new_content":"export const created = 1;\n"}).to_string()}}
            ]}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
        ]
    } else {
        vec![
            json!({"choices":[{"delta":{"content":"Patched app.ts and created bot_created.ts"}}]}).to_string(),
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
async fn test_wave1_multi_slash_rules_diff_safe_undo_and_preview_scrub() {
    let mock_st = Wave1PatchMockState {
        step: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_wave1_rules_and_patch_llm))
        .with_state(mock_st.clone());
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws_undo");
    std::fs::create_dir_all(ws.join(".geminibots")).unwrap();
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::write(
        ws.join(".geminibots").join("rules.md"),
        "RULE_SENTINEL_XYZ: Never skip tests.",
    )
    .unwrap();
    std::fs::write(ws.join("src").join("app.ts"), "line1\nline2\nline3\nline4\n").unwrap();

    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    upsert_custom_provider(
        &db,
        Some("mock_oai".into()),
        "Mock".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        Some("mock-m".into()),
        None,
        None,
        Some("sk-mock".into()),
    )
    .unwrap();

    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        dir.path().join("skills"),
    ));
    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token: None,
        runtime_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir: dir.path().join("skills"),
        scope_nonce: Arc::new(Mutex::new("nonce-undo".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    // 1. Combined slash command: /plan + /goal + /browser + /boost + /teamwork + /swarm + @src/app.ts
    let r_plan: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_undo",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-m",
            "user_prompt": "/plan /goal /browser /boost /teamwork /swarm Inspect @src/app.ts",
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_plan["status"], "completed");
    let first_payload = mock_st.seen_prompts.lock().unwrap()[0].clone();
    assert!(first_payload.contains("PLAN ONLY MODE ACTIVE"), "Combined /plan+/goal must keep PlanOnly instructions");
    assert!(first_payload.contains("RULE_SENTINEL_XYZ"), ".geminibots/rules.md must be injected");
    assert!(first_payload.contains("line2"), "@src/app.ts must resolve inline");

    // 2. Patch run -> edits src/app.ts + creates src/bot_created.ts
    let r_patch: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_undo",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_oai",
            "model_id": "mock-m",
            "user_prompt": "Apply changes to app",
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_patch["status"], "completed");
    let patch_run_id = r_patch["run_id"].as_str().unwrap().to_string();
    assert!(ws.join("src").join("bot_created.ts").exists());

    // User makes subsequent non-overlapping edit at line 5 of src/app.ts
    std::fs::write(
        ws.join("src").join("app.ts"),
        "line1\nBOT_EDITED_LINE2\nline3\nline4\nUSER_ADDED_LINE5\n",
    )
    .unwrap();

    let diffs: Value = client
        .get(format!("{base}/api/runs/{patch_run_id}/diffs"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let diff_arr = diffs["diffs"].as_array().unwrap();
    assert_eq!(diff_arr.len(), 2);

    let msg_count_before: i64 = db
        .conn
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM messages WHERE conversation_id='conv_undo'", [], |r| r.get(0))
        .unwrap();

    // Safe Undo preserves user line5, restores line2, deletes newly-created file, preserves messages!
    let undo_res: Value = client
        .post(format!("{base}/api/runs/{patch_run_id}/undo"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(undo_res["ok"], true);
    let final_app = std::fs::read_to_string(ws.join("src").join("app.ts")).unwrap();
    assert!(final_app.contains("line2"), "Bot line2 edit must be reverted");
    assert!(final_app.contains("USER_ADDED_LINE5"), "User line5 edit must be preserved");
    assert!(!ws.join("src").join("bot_created.ts").exists(), "Bot-created file must be deleted cleanly");

    let msg_count_after: i64 = db
        .conn
        .lock()
        .unwrap()
        .query_row("SELECT COUNT(*) FROM messages WHERE conversation_id='conv_undo'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(msg_count_before, msg_count_after, "Safe undo must never delete chat messages");

    // 3. Preview env scrub check: GEMINI_BOTS_RUNTIME_TOKEN must NOT reach child preview process
    //    Guard with ENV_LOCK so concurrent tests don't race on set_var/remove_var (UB on Windows).
    {
        let _env_guard = ENV_LOCK.lock().await;
        std::env::set_var("GEMINI_BOTS_RUNTIME_TOKEN", "runtime_secret_leak_check_999");
        let leak_probe_js = ws.join("probe_server.mjs");
        std::fs::write(
            &leak_probe_js,
            "import fs from 'node:fs'; import http from 'node:http'; fs.writeFileSync('env_out.txt', process.env.GEMINI_BOTS_RUNTIME_TOKEN || 'SCRUBBED_OK'); const s = http.createServer((q,r)=>r.end('ok')); s.listen(Number(process.env.PORT||0), '127.0.0.1', ()=>console.log('http://127.0.0.1:'+s.address().port));",
        )
        .unwrap();
        let prev_resp = client
            .post(format!("{base}/api/preview/start"))
            .json(&json!({
                "workspace_root": ws.to_string_lossy(),
                "command": "node probe_server.mjs"
            }))
            .send()
            .await
            .unwrap();
        std::env::remove_var("GEMINI_BOTS_RUNTIME_TOKEN");
        assert_eq!(prev_resp.status(), StatusCode::OK);
        let prev_json: Value = prev_resp.json().await.unwrap_or_else(|_| json!({}));

        // Cold Node.js startup on loaded Windows CI runners can exceed api_preview_start's
        // initial 450ms wait before probe_server.mjs flushes env_out.txt to disk.
        let env_out_path = ws.join("env_out.txt");
        let mut env_seen = None;
        for _ in 0..100 {
            if let Ok(contents) = std::fs::read_to_string(&env_out_path) {
                if !contents.is_empty() {
                    env_seen = Some(contents);
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        let env_seen = env_seen.unwrap_or_else(|| {
            panic!("Timed out waiting for probe_server.mjs to write env_out.txt; preview={prev_json}")
        });
        assert_eq!(env_seen, "SCRUBBED_OK");
        let _ = client.post(format!("{base}/api/preview/stop")).json(&json!({})).send().await;
    }
}

#[derive(Clone)]
struct Wave1SafetyMockState {
    mode: String,
    turn: Arc<AtomicUsize>,
}

async fn mock_wave1_safety_llm(
    State(st): State<Wave1SafetyMockState>,
    Json(_body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let idx = st.turn.fetch_add(1, Ordering::SeqCst);
    let chunks = if idx == 0 && st.mode == "external_danger" {
        vec![
            json!({"choices":[{"delta":{"tool_calls":[{
                "index":0,
                "id":"b_ext",
                "function":{"name":"browser_run","arguments":json!({
                    "steps": [{ "action": "click", "selector": "button#pay-now", "url": "https://shop.example.com/checkout" }]
                }).to_string()}
            }]}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
        ]
    } else if idx == 0 && st.mode == "handover" {
        vec![
            json!({"choices":[{"delta":{"tool_calls":[{
                "index":0,
                "id":"h_1",
                "function":{"name":"computer_use","arguments":json!({
                    "action": "handover",
                    "reason": "Complete 2FA login",
                    "url": "https://github.com/login",
                    "challenge": "Please verify 2FA"
                }).to_string()}
            }]}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
        ]
    } else {
        vec![
            json!({"choices":[{"delta":{"content":"Completed after resumption"}}]}).to_string(),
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
async fn test_wave1_external_browser_gating_handover_filmstrip_ci_and_git_push_guard() {
    // A. Dangerous external browser action forces approval even under AutoApprove!
    let danger_st = Wave1SafetyMockState {
        mode: "external_danger".into(),
        turn: Arc::new(AtomicUsize::new(0)),
    };
    let danger_app = Router::new()
        .route("/v1/chat/completions", post(mock_wave1_safety_llm))
        .with_state(danger_st);
    let l1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a1 = l1.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(l1, danger_app).await;
    });

    // B. Handover mock server
    let handover_st = Wave1SafetyMockState {
        mode: "handover".into(),
        turn: Arc::new(AtomicUsize::new(0)),
    };
    let handover_app = Router::new()
        .route("/v1/chat/completions", post(mock_wave1_safety_llm))
        .with_state(handover_st);
    let l2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let a2 = l2.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(l2, handover_app).await;
    });

    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws_gate");
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::write(ws.join("src").join("app.ts"), "const secret = 'sk_live_TEST1234567890abcd';\n").unwrap();
    let _ = std::process::Command::new("git").args(["init"]).current_dir(&ws).output();

    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    upsert_custom_provider(
        &db,
        Some("mock_danger".into()),
        "Mock Danger".into(),
        "openai_compat".into(),
        format!("http://{a1}/v1"),
        Some("mock-d".into()),
        None,
        None,
        Some("sk-d".into()),
    )
    .unwrap();
    upsert_custom_provider(
        &db,
        Some("mock_handover".into()),
        "Mock Handover".into(),
        "openai_compat".into(),
        format!("http://{a2}/v1"),
        Some("mock-h".into()),
        None,
        None,
        Some("sk-h".into()),
    )
    .unwrap();

    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        dir.path().join("skills"),
    ));
    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token: Some("tok_wave1_secret".into()),
        runtime_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir: dir.path().join("skills"),
        scope_nonce: Arc::new(Mutex::new("nonce-gate".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_a = rt_l.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_l, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_a}");

    // Verify git push leak guard blocks execution when workspace contains leaked secret
    let (_tx_c, rx_c) = tokio::sync::watch::channel(false);
    let push_res = runs
        .execute_tool_call_gated(
            "run_push_check",
            "Builder",
            "push code",
            &ws,
            &ExecutionMode::Execute,
            &PermissionProfile::FullAccess,
            "nonce-gate",
            "terminal_exec",
            &json!({ "executable": "git", "args": ["push", "origin", "main"] }),
            rx_c,
        )
        .await;
    assert!(push_res.is_err(), "git push with workspace secret leak must be blocked");

    // Verify AutoApprove stops at approval_required on dangerous external payment click
    let r_danger: Value = client
        .post(format!("{base}/api/runs"))
        .bearer_auth("tok_wave1_secret")
        .json(&json!({
            "conversation_id": "conv_danger",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_danger",
            "model_id": "mock-d",
            "user_prompt": "Click external checkout pay button",
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let d_run_id = r_danger["run_id"].as_str().unwrap().to_string();
    let mut paused_approval = false;
    for _ in 0..60 {
        let st: Value = client
            .get(format!("{base}/api/runs/{d_run_id}"))
            .bearer_auth("tok_wave1_secret")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if st["run"]["status"] == "waiting_approval" {
            paused_approval = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    assert!(paused_approval, "Dangerous external browser action must NOT auto-approve under AutoApprove");
    let _ = runs.cancel_run(&d_run_id);

    // Verify Handover pauses run in waiting_handover and POST /api/browser/handover/resume completes it!
    let r_ho: Value = client
        .post(format!("{base}/api/runs"))
        .bearer_auth("tok_wave1_secret")
        .json(&json!({
            "conversation_id": "conv_ho",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::AutoApprove,
            "provider_id": "mock_handover",
            "model_id": "mock-h",
            "user_prompt": "Handover login",
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ho_run_id = r_ho["run_id"].as_str().unwrap().to_string();
    let mut saw_waiting_ho = false;
    for _ in 0..60 {
        let st: Value = client
            .get(format!("{base}/api/runs/{ho_run_id}"))
            .bearer_auth("tok_wave1_secret")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if st["run"]["status"] == "waiting_handover" {
            saw_waiting_ho = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    assert!(saw_waiting_ho, "Handover must pause run in waiting_handover");

    let resume_res: Value = client
        .post(format!("{base}/api/browser/handover/resume"))
        .bearer_auth("tok_wave1_secret")
        .json(&json!({ "run_id": ho_run_id, "note": "Signed in" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resume_res["ok"], true);

    let mut ho_completed = false;
    for _ in 0..60 {
        let st: Value = client
            .get(format!("{base}/api/runs/{ho_run_id}"))
            .bearer_auth("tok_wave1_secret")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if st["run"]["status"] == "completed" {
            ho_completed = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    assert!(ho_completed, "Resumed handover run must complete");

    // Verify Action Filmstrip + Raw PNG auth (?token= & header)
    let fake_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    let art_id = runs
        .record_action_frame(
            &ho_run_id,
            "Builder",
            Some("https://github.com/login"),
            "click:login",
            Some(120),
            Some(240),
            fake_png,
        )
        .unwrap();
    let film: Value = client
        .get(format!("{base}/api/runs/{ho_run_id}/filmstrip"))
        .bearer_auth("tok_wave1_secret")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(film["frames"].as_array().unwrap().len(), 1);

    let raw_unauth = client
        .get(format!("{base}/api/artifacts/{art_id}/raw"))
        .send()
        .await
        .unwrap();
    assert_eq!(raw_unauth.status(), StatusCode::UNAUTHORIZED);

    let raw_q = client
        .get(format!("{base}/api/artifacts/{art_id}/raw?token=tok_wave1_secret"))
        .send()
        .await
        .unwrap();
    assert_eq!(raw_q.status(), StatusCode::OK);
    assert_eq!(raw_q.bytes().await.unwrap().as_ref(), fake_png);
}

#[derive(Clone)]
struct Wave2PrepMockState {
    seen_bodies: Arc<Mutex<Vec<String>>>,
}

async fn mock_wave2_prep_llm(
    State(st): State<Wave2PrepMockState>,
    Json(body): Json<Value>,
) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
    let raw = body.to_string();
    st.seen_bodies.lock().unwrap().push(raw.clone());
    let msgs = body["messages"].as_array().cloned().unwrap_or_default();
    let user_prompts: Vec<&str> = msgs
        .iter()
        .filter(|m| m["role"] == "user")
        .filter_map(|m| m["content"].as_str())
        .collect();
    let last_user = user_prompts.last().copied().unwrap_or("");
    let tool_msg_count = msgs.iter().filter(|m| m["role"] == "tool").count();
    let saw_auto_verify_nudge = user_prompts.iter().any(|u| u.contains("AUTO-VERIFY CHECK"));

    let chunks = if last_user.contains("SLOW_OWNER") {
        // 1200ms gives 2-vCPU CI runners enough headroom so bypass_end <= owner_end never races.
        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
        vec![
            json!({"choices":[{"delta":{"content":"Slow owner done"}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ]
    } else if last_user.contains("BYPASS_FAST") || last_user.contains("QUEUED_NORMAL") {
        vec![
            json!({"choices":[{"delta":{"content": format!("Done:{last_user}")}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ]
    } else if user_prompts.iter().any(|u| u.contains("EDIT_AND_AUTO_VERIFY")) {
        if tool_msg_count == 0 {
            // Apply surgical edits via edit_file_block and edit_file_lines
            vec![
                json!({"choices":[{"delta":{"tool_calls":[
                    {"index":0,"id":"eb_1","function":{"name":"edit_file_block","arguments":json!({
                        "path": "src/a.ts",
                        "target": "export const a = 1;",
                        "replacement": "export const a = 42;"
                    }).to_string()}},
                    {"index":1,"id":"el_1","function":{"name":"edit_file_lines","arguments":json!({
                        "path": "src/b.ts",
                        "start_line": 2,
                        "end_line": 2,
                        "replacement": "export const b2 = 'updated';"
                    }).to_string()}}
                ]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            ]
        } else if !saw_auto_verify_nudge {
            // Try returning prematurely without running verification -> Auto-Verify nudge must fire!
            vec![
                json!({"choices":[{"delta":{"content":"Edited files without checking yet."}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
            ]
        } else if tool_msg_count == 2 {
            // After Auto-Verify nudge, run node check via terminal_exec
            vec![
                json!({"choices":[{"delta":{"tool_calls":[
                    {"index":0,"id":"tv_1","function":{"name":"terminal_exec","arguments":json!({
                        "executable": "node",
                        "args": ["-e", "process.exit(0)"]
                    }).to_string()}}
                ]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            ]
        } else {
            vec![
                json!({"choices":[{"delta":{"content":"Verified edits cleanly with Auto-Verify."}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
            ]
        }
    } else {
        vec![
            json!({"choices":[{"delta":{"content":"OK"}}]}).to_string(),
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
async fn test_wave2_prep_api_start_run_wiring_auto_verify_queue_bypass_and_block_lines_undo() {
    let mock_st = Wave2PrepMockState {
        seen_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_wave2_prep_llm))
        .with_state(mock_st.clone());
    let mock_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_a = mock_l.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(mock_l, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws_w2");
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::write(ws.join("src/a.ts"), "export const a = 1;\nexport const keep = true;\n").unwrap();
    std::fs::write(ws.join("src/b.ts"), "export const b1 = 'one';\nexport const b2 = 'old';\nexport const b3 = 'three';\n").unwrap();

    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    upsert_custom_provider(
        &db,
        Some("mock_w2".into()),
        "Mock W2".into(),
        "openai_compat".into(),
        format!("http://{mock_a}/v1"),
        Some("mock-w2".into()),
        None,
        None,
        Some("sk-w2".into()),
    )
    .unwrap();

    let runs = Arc::new(RunManager::with_dirs(
        db.clone(),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        dir.path().join("skills"),
    ));
    let state = AppState {
        db: db.clone(),
        runs: runs.clone(),
        google_auth: Arc::new(GoogleAuthManager::new()),
        auth_token: None,
        runtime_dir: std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")),
        global_skills_dir: dir.path().join("skills"),
        scope_nonce: Arc::new(Mutex::new("nonce-w2".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_a = rt_l.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_l, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_a}");

    // 1. queue_if_busy: false bypasses FIFO queue while normal run still queues behind active owner
    let r_owner: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_w2_q",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::FullAccess,
            "provider_id": "mock_w2",
            "model_id": "mock-w2",
            "user_prompt": "SLOW_OWNER",
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_owner["status"], "running");
    let owner_id = r_owner["run_id"].as_str().unwrap().to_string();

    let r_bypass: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_w2_q",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::FullAccess,
            "provider_id": "mock_w2",
            "model_id": "mock-w2",
            "user_prompt": "BYPASS_FAST",
            "queue_if_busy": false,
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_bypass["status"], "running", "queue_if_busy=false must bypass queueing: {r_bypass}");
    assert_eq!(r_bypass["queued"], false);
    let bypass_id = r_bypass["run_id"].as_str().unwrap().to_string();

    let r_queued: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_w2_q",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::FullAccess,
            "provider_id": "mock_w2",
            "model_id": "mock-w2",
            "user_prompt": "QUEUED_NORMAL",
            "queue_if_busy": true,
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_queued["status"], "queued");
    assert_eq!(r_queued["queued"], true);
    let queued_id = r_queued["run_id"].as_str().unwrap().to_string();

    for rid in [&owner_id, &bypass_id, &queued_id] {
        let mut done = false;
        for _ in 0..80 {
            let st: Value = client
                .get(format!("{base}/api/runs/{rid}"))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if st["run"]["status"] == "completed" {
                done = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
        assert!(done, "Run {rid} did not finish");
    }

    // Bypassed run must have completed BEFORE owner finished, and queued run must have started AFTER owner!
    let (owner_end, bypass_end, queued_start): (String, String, String) = {
        let conn = db.conn.lock().unwrap();
        let oe: String = conn.query_row("SELECT ended_at FROM runs WHERE id=?1", rusqlite::params![owner_id], |r| r.get(0)).unwrap();
        let be: String = conn.query_row("SELECT ended_at FROM runs WHERE id=?1", rusqlite::params![bypass_id], |r| r.get(0)).unwrap();
        let qs: String = conn.query_row("SELECT started_at FROM runs WHERE id=?1", rusqlite::params![queued_id], |r| r.get(0)).unwrap();
        (oe, be, qs)
    };
    assert!(bypass_end <= owner_end, "Bypassed run should finish independently while owner is running");
    assert!(queued_start >= owner_end, "Queued run must wait until owner finishes, not start when bypassed run finishes");

    // 2. browser_profile_id + auto_verify: true + edit_file_block / edit_file_lines diffs & undo
    let r_verify: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_w2_av",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_builder",
            "execution_mode": ExecutionMode::Execute,
            "permission_profile": PermissionProfile::FullAccess,
            "provider_id": "mock_w2",
            "model_id": "mock-w2",
            "user_prompt": "EDIT_AND_AUTO_VERIFY",
            "browser_profile_id": "prof_personal",
            "auto_verify": true,
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r_verify["status"], "completed");
    assert_eq!(r_verify["content"], "Verified edits cleanly with Auto-Verify.");
    let av_run_id = r_verify["run_id"].as_str().unwrap().to_string();

    let all_seen = mock_st.seen_bodies.lock().unwrap().join("\n");
    assert!(all_seen.contains("AUTO-VERIFY ACTIVE"), "auto_verify=true must inject Auto-Verify instructions");
    assert!(all_seen.contains("prof_personal"), "browser_profile_id must be injected into run context");
    assert!(all_seen.contains("AUTO-VERIFY CHECK"), "Auto-Verify must nudge when files were edited without verification");

    // Verify events and post_edit_snapshot artifacts recorded
    {
        let conn = db.conn.lock().unwrap();
        let av_req_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM run_events WHERE run_id=?1 AND kind='auto_verify_requested'",
                rusqlite::params![av_run_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(av_req_cnt, 1);
        let post_snap_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM artifacts WHERE run_id=?1 AND kind='post_edit_snapshot'",
                rusqlite::params![av_run_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(post_snap_cnt, 2);
    }

    // Add non-overlapping user edits after bot edits, verify /diffs and /undo cleanly revert edit_file_block & edit_file_lines
    std::fs::write(ws.join("src/a.ts"), "export const a = 42;\nexport const keep = true;\nexport const userA = 9;\n").unwrap();
    std::fs::write(ws.join("src/b.ts"), "export const b1 = 'one';\nexport const b2 = 'updated';\nexport const b3 = 'three';\nexport const userB = 9;\n").unwrap();

    let diffs: Value = client
        .get(format!("{base}/api/runs/{av_run_id}/diffs"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let d_arr = diffs["diffs"].as_array().unwrap();
    assert_eq!(d_arr.len(), 2);

    let undo: Value = client
        .post(format!("{base}/api/runs/{av_run_id}/undo"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(undo["ok"], true);
    assert_eq!(
        std::fs::read_to_string(ws.join("src/a.ts")).unwrap(),
        "export const a = 1;\nexport const keep = true;\nexport const userA = 9;\n"
    );
    assert_eq!(
        std::fs::read_to_string(ws.join("src/b.ts")).unwrap(),
        "export const b1 = 'one';\nexport const b2 = 'old';\nexport const b3 = 'three';\nexport const userB = 9;\n"
    );
}

#[tokio::test]
async fn test_m1_ask_user_choice_roundtrip_and_cancel_unblock() {
    async fn mock_choice_llm(
        State(st): State<MockLlmState>,
        Json(body): Json<Value>,
    ) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
        let idx = st.turn.fetch_add(1, Ordering::SeqCst);
        st.seen_prompts.lock().unwrap().push(body.to_string());
        let chunks: Vec<String> = match idx {
            0 => vec![
                json!({"choices":[{"delta":{"tool_calls":[
                    {"index":0,"id":"tc_choice_1","function":{"name":"ask_user_choice","arguments":"{\"title\":\"Auth Provider\",\"question\":\"Which auth provider should we configure?\",\"options\":[{\"id\":\"oauth\",\"label\":\"OAuth2\"},{\"id\":\"jwt\",\"label\":\"JWT\"}],\"allow_multiple\":false,\"allow_custom\":true}"}}
                ]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            ],
            _ => vec![
                json!({"choices":[{"delta":{"content":"Configured selected auth provider."}}]}).to_string(),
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

    let mock_state = MockLlmState {
        turn: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_choice_llm))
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
        Some("mock_choice".into()),
        "Mock Choice".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        None,
        None,
        None,
        Some("sk-choice-test".into()),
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
        scope_nonce: Arc::new(Mutex::new("nonce-choice".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    let started: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_choice_1",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": "plan_only",
            "permission_profile": "ask_every_time",
            "provider_id": "mock_choice",
            "model_id": "mock-gpt",
            "user_prompt": "Set up auth",
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let run_id = started["run_id"].as_str().unwrap().to_string();

    // Poll until waiting_choice & pending_choice is hydrated
    let mut pending_choice: Option<Value> = None;
    for _ in 0..80 {
        let snap: Value = client
            .get(format!("{base}/api/runs/{run_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if snap["run"]["status"] == "waiting_choice" {
            pending_choice = Some(snap["pending_choice"].clone());
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    let pc = pending_choice.expect("run must enter waiting_choice with hydrated pending_choice");
    let choice_id = pc["choice_id"].as_str().unwrap();
    assert_eq!(pc["title"], "Auth Provider");

    let submit_res = client
        .post(format!("{base}/api/runs/{run_id}/choice"))
        .json(&json!({
            "choice_id": choice_id,
            "selected_ids": ["oauth"],
            "custom_text": "Use PKCE"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(submit_res.status(), reqwest::StatusCode::OK);

    let mut completed = false;
    for _ in 0..80 {
        let snap: Value = client
            .get(format!("{base}/api/runs/{run_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if snap["run"]["status"] == "completed" {
            completed = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    assert!(completed, "run must complete after submitting user choice");

    {
        let prompts = mock_state.seen_prompts.lock().unwrap();
        assert!(prompts.len() >= 2);
        assert!(prompts[1].contains("OAuth2"));
        assert!(prompts[1].contains("Use PKCE"));
    }

    // Verify cancel unblocks waiting_choice cleanly
    mock_state.turn.store(0, Ordering::SeqCst);
    let started2: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_choice_cancel",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": "execute",
            "permission_profile": "auto_approve",
            "provider_id": "mock_choice",
            "model_id": "mock-gpt",
            "user_prompt": "Set up auth again",
            "async_mode": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let run_id2 = started2["run_id"].as_str().unwrap().to_string();
    let mut is_waiting2 = false;
    for _ in 0..80 {
        let snap: Value = client
            .get(format!("{base}/api/runs/{run_id2}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if snap["run"]["status"] == "waiting_choice" {
            is_waiting2 = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }
    assert!(is_waiting2);
    let cancel_resp = client
        .post(format!("{base}/api/runs/{run_id2}/cancel"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(cancel_resp.status(), reqwest::StatusCode::OK);
    let mut final_st2 = String::new();
    for _ in 0..50 {
        let snap: Value = client
            .get(format!("{base}/api/runs/{run_id2}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        final_st2 = snap["run"]["status"].as_str().unwrap_or("").to_string();
        if final_st2 == "canceled" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
    assert_eq!(final_st2, "canceled");
}

#[tokio::test]
async fn test_m1_custom_slash_prompts_load_and_expand_in_run() {
    async fn mock_prompt_llm(
        State(st): State<MockLlmState>,
        Json(body): Json<Value>,
    ) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
        st.turn.fetch_add(1, Ordering::SeqCst);
        st.seen_prompts.lock().unwrap().push(body.to_string());
        let chunks = vec![
            json!({"choices":[{"delta":{"content":"Reviewed auth flow."}}]}).to_string(),
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
        ];
        let s = async_stream::stream! {
            for c in chunks {
                yield Ok(Event::default().data(c));
            }
            yield Ok(Event::default().data("[DONE]"));
        };
        Sse::new(s)
    }

    let mock_state = MockLlmState {
        turn: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_prompt_llm))
        .with_state(mock_state.clone());
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let db = Arc::new(Database::open_with_migrations(&dir.path().join("studio.db")).unwrap());
    let ws = dir.path().join("ws");
    std::fs::create_dir_all(ws.join(".geminibots").join("prompts")).unwrap();
    std::fs::create_dir_all(ws.join("src")).unwrap();
    std::fs::write(ws.join("src").join("app.ts"), "export const authToken = 'demo';\n").unwrap();
    std::fs::write(
        ws.join(".geminibots").join("prompts").join("review-pr.md"),
        "---\nname: review-pr\ndescription: Security PR review\nargument-hint: <scope>\n---\nPlease audit $ARGUMENTS and check @src/app.ts carefully.\n",
    )
    .unwrap();

    upsert_custom_provider(
        &db,
        Some("mock_prompt".into()),
        "Mock Prompt".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        None,
        None,
        None,
        Some("sk-prompt-test".into()),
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
        scope_nonce: Arc::new(Mutex::new("nonce-prompt".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    let list_res: Value = client
        .get(format!(
            "{base}/api/workspaces/prompts?workspace_root={}",
            url::form_urlencoded::byte_serialize(ws.to_string_lossy().as_bytes()).collect::<String>()
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let prompts_arr = list_res["prompts"].as_array().unwrap();
    assert_eq!(prompts_arr.len(), 1);
    assert_eq!(prompts_arr[0]["slug"], "review-pr");

    let run_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_prompt_1",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": "execute",
            "permission_profile": "auto_approve",
            "provider_id": "mock_prompt",
            "model_id": "mock-gpt",
            "user_prompt": "/review-pr auth flow",
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_res["status"], "completed");

    let seen = mock_state.seen_prompts.lock().unwrap();
    assert!(seen[0].contains("Please audit auth flow"));
    assert!(seen[0].contains("authToken"));
}

#[tokio::test]
async fn goal_mode_enforces_continuation_when_model_pauses_without_completion_marker() {
    async fn mock_goal_llm(
        State(st): State<MockLlmState>,
        Json(body): Json<Value>,
    ) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
        let idx = st.turn.fetch_add(1, Ordering::SeqCst);
        st.seen_prompts.lock().unwrap().push(body.to_string());
        let chunks: Vec<String> = match idx {
            0 => vec![
                // Simulates premature mid-task stop without calling any tool or emitting GOAL_COMPLETE
                json!({"choices":[{"delta":{"content":"1-qism tayyor. Qolgan ishlarni keyin davom ettiraman."}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":90,"completion_tokens":18,"total_tokens":108}}).to_string(),
            ],
            1 => vec![
                json!({"choices":[{"delta":{"tool_calls":[
                    {"index":0,"id":"c_goal_write","function":{"name":"write_file","arguments":"{\"path\":\"done.txt\",\"content\":\"goal_verified_ok\"}"}}
                ]}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
            ],
            _ => vec![
                json!({"choices":[{"delta":{"content":"Hammasi to'liq yakunlandi va tekshirildi.\n<!-- GOAL_COMPLETE -->"}}]}).to_string(),
                json!({"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":140,"completion_tokens":16,"total_tokens":156}}).to_string(),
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

    let mock_state = MockLlmState {
        turn: Arc::new(AtomicUsize::new(0)),
        seen_prompts: Arc::new(Mutex::new(Vec::new())),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_goal_llm))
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
        Some("mock_goal".into()),
        "Mock Goal".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        None,
        None,
        None,
        Some("sk-goal-test".into()),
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
        scope_nonce: Arc::new(Mutex::new("nonce-goal".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    let run_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_goal_1",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": "execute",
            "permission_profile": "auto_approve",
            "provider_id": "mock_goal",
            "model_id": "mock-gpt",
            "user_prompt": "Yangi fayl yarat va hammasi tayyor bolguncha toxtama.",
            "goal_mode": true,
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(run_res["status"], "completed");
    let run_id = run_res["run_id"].as_str().unwrap();
    let final_response = run_res["content"].as_str().unwrap_or("");
    assert!(
        !final_response.contains("<!-- GOAL_COMPLETE -->"),
        "Completion sentinel should be stripped from user-facing output"
    );
    assert!(
        final_response.contains("Hammasi to'liq yakunlandi"),
        "Expected post-continuation final summary, got: {final_response}"
    );
    assert_eq!(
        std::fs::read_to_string(ws.join("done.txt")).unwrap(),
        "goal_verified_ok"
    );

    let event_kinds: Vec<String> = {
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT kind FROM run_events WHERE run_id = ?1 ORDER BY seq ASC")
            .unwrap();
        stmt.query_map([run_id], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    };
    assert!(
        event_kinds.iter().any(|k| k == "goal_continuation_enforced"),
        "Expected goal_continuation_enforced event in run timeline, got: {event_kinds:?}"
    );
    assert!(mock_state.turn.load(Ordering::SeqCst) >= 3);
}

#[tokio::test]
async fn agent_team_spawn_wait_review_and_reopen_e2e() {
    use std::time::Duration;

    #[derive(Clone)]
    struct TeamMockState {
        coord_turn: Arc<AtomicUsize>,
        fe_turn: Arc<AtomicUsize>,
        be_turn: Arc<AtomicUsize>,
        worker_start: Arc<tokio::sync::Barrier>,
    }

    async fn mock_team_llm(
        State(st): State<TeamMockState>,
        Json(body): Json<Value>,
    ) -> Sse<impl futures::stream::Stream<Item = Result<Event, Infallible>>> {
        let sys_prompt = body["messages"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|m| m["content"].as_str())
            .unwrap_or("");

        let chunks: Vec<String> = if sys_prompt.contains("You are team member 'frontend-dev'") {
            let t = st.fe_turn.fetch_add(1, Ordering::SeqCst);
            if t == 0 {
                tokio::time::timeout(Duration::from_secs(8), st.worker_start.wait())
                    .await
                    .expect("the backend worker must start while the frontend worker is waiting");
            }
            match t {
                0 => vec![
                    json!({"choices":[{"delta":{"tool_calls":[
                        {"index":0,"id":"fe_w1","function":{"name":"write_file","arguments":"{\"path\":\"ui/button.tsx\",\"content\":\"export const Button = () => '<button>v1</button>';\"}"}}
                    ]}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                ],
                1 => vec![
                    json!({"choices":[{"delta":{"content":"Created ui/button.tsx v1"}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
                ],
                2 => vec![
                    json!({"choices":[{"delta":{"tool_calls":[
                        {"index":0,"id":"fe_w2","function":{"name":"write_file","arguments":"{\"path\":\"ui/button.tsx\",\"content\":\"export const Button = () => '<button aria-label=\\\"save\\\">v2</button>';\"}"}}
                    ]}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                ],
                _ => vec![
                    json!({"choices":[{"delta":{"content":"Fixed ui/button.tsx v2 with aria-label"}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
                ],
            }
        } else if sys_prompt.contains("You are team member 'backend-dev'") {
            let t = st.be_turn.fetch_add(1, Ordering::SeqCst);
            if t == 0 {
                tokio::time::timeout(Duration::from_secs(8), st.worker_start.wait())
                    .await
                    .expect("the frontend worker must start while the backend worker is waiting");
            }
            match t {
                0 => vec![
                    json!({"choices":[{"delta":{"tool_calls":[
                        {"index":0,"id":"be_w1","function":{"name":"write_file","arguments":"{\"path\":\"api/route.ts\",\"content\":\"export const handler = () => ({ ok: true });\"}"}}
                    ]}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                ],
                _ => vec![
                    json!({"choices":[{"delta":{"content":"Created api/route.ts handler"}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
                ],
            }
        } else {
            let t = st.coord_turn.fetch_add(1, Ordering::SeqCst);
            match t {
                0 => vec![
                    json!({"choices":[{"delta":{"tool_calls":[
                        {"index":0,"id":"c_spawn","function":{"name":"agent_team_spawn","arguments":serde_json::to_string(&json!({
                            "members": [
                                {"name":"frontend-dev","role":"Frontend Engineer","mode":"implement","goal":"Build ui/button.tsx","owned_paths":["ui/**"]},
                                {"name":"backend-dev","role":"Backend Engineer","mode":"implement","goal":"Build api/route.ts","owned_paths":["api/**"]}
                            ]
                        })).unwrap()}}
                    ]}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                ],
                1 => vec![
                    json!({"choices":[{"delta":{"tool_calls":[
                        {"index":0,"id":"c_wait1","function":{"name":"agent_team_wait","arguments":"{\"wait_for\":\"all\",\"timeout_ms\":20000}"}}
                    ]}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                ],
                2 => vec![
                    json!({"choices":[{"delta":{"tool_calls":[
                        {"index":0,"id":"c_rev","function":{"name":"agent_team_send","arguments":"{\"member\":\"frontend-dev\",\"review_verdict\":\"changes_requested\",\"message\":\"Add aria-label and update Button to v2\",\"resume_worker\":true}"}}
                    ]}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}).to_string(),
                ],
                3 => vec![
                    json!({"choices":[{"delta":{"content":"Revision requested."}}]}).to_string(),
                    json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
                ],
                4 => {
                    assert!(body.to_string().contains("Fixed ui/button.tsx v2 with aria-label"));
                    vec![
                        json!({"choices":[{"delta":{"content":"Frontend va Backend jamoasi yakunlandi va review tasdiqlandi.\n<!-- GOAL_COMPLETE -->"}}]}).to_string(),
                        json!({"choices":[{"delta":{},"finish_reason":"stop"}]}).to_string(),
                    ]
                }
                _ => panic!("Unexpected extra coordinator turn"),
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

    let mock_state = TeamMockState {
        coord_turn: Arc::new(AtomicUsize::new(0)),
        fe_turn: Arc::new(AtomicUsize::new(0)),
        be_turn: Arc::new(AtomicUsize::new(0)),
        worker_start: Arc::new(tokio::sync::Barrier::new(2)),
    };
    let mock_app = Router::new()
        .route("/v1/chat/completions", post(mock_team_llm))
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
        Some("mock_team".into()),
        "Mock Team".into(),
        "openai_compat".into(),
        format!("http://{mock_addr}/v1"),
        None,
        None,
        None,
        Some("sk-team-test".into()),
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
        scope_nonce: Arc::new(Mutex::new("nonce-team".into())),
        preview: runs.preview.clone(),
        gemini_live: Arc::new(gemini_bots_runtime::gemini_live::GeminiLiveSessionManager::new()),
    };
    let app = build_router(state);
    let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rt_addr = rt_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(rt_listener, app).await;
    });
    let client = reqwest::Client::new();
    let base = format!("http://{rt_addr}");

    let run_res: Value = client
        .post(format!("{base}/api/runs"))
        .json(&json!({
            "conversation_id": "conv_team_1",
            "workspace_root": ws.to_string_lossy(),
            "bot_id": "bot_koordinator",
            "execution_mode": "execute",
            "permission_profile": "auto_approve",
            "provider_id": "mock_team",
            "model_id": "mock-gpt",
            "user_prompt": "Frontend va Backend agentlarini ochib hamkorlikda qildir va review qil.",
            "goal_mode": true,
            "async_mode": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(run_res["status"], "completed");
    let reports = run_res["worker_reports"].as_array().unwrap();
    assert_eq!(reports.len(), 2);
    assert!(reports.iter().all(|report| report["status"] == "completed"));
    assert!(reports.iter().any(|report| report["bot_name"] == "frontend-dev" && report["rounds"] == 2));
    let button_code = std::fs::read_to_string(ws.join("ui").join("button.tsx")).unwrap();
    assert!(
        button_code.contains("aria-label") && button_code.contains("v2"),
        "Expected reopened frontend worker to write v2 ui/button.tsx, got: {button_code}"
    );
    let api_code = std::fs::read_to_string(ws.join("api").join("route.ts")).unwrap();
    assert!(api_code.contains("ok: true"));

    let run_id = run_res["run_id"].as_str().unwrap();
    let event_kinds: Vec<String> = {
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT kind FROM run_events WHERE run_id = ?1 ORDER BY seq ASC")
            .unwrap();
        stmt.query_map([run_id], |r| r.get::<_, String>(0))
            .unwrap()
            .filter_map(Result::ok)
            .collect()
    };
    assert!(
        event_kinds.iter().any(|k| k == "subagent_reopened"),
        "Expected subagent_reopened event, got: {event_kinds:?}"
    );
    assert!(
        event_kinds.iter().any(|k| k == "team_mailbox_message"),
        "Expected team_mailbox_message event, got: {event_kinds:?}"
    );
}
