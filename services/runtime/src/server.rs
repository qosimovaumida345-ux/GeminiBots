use crate::approvals::resolve_approval;
use crate::browser::{run_isolated_browser_session, BrowserRunRequest};
use crate::browser_cdp;
use crate::computer_use::{
    capture_desktop_region, capture_desktop_screen, discover_installed_apps, get_visible_windows,
    read_windows_clipboard_text, CaptureRegion,
};
use crate::context::{compact_conversation, compute_context_breakdown_with_rules, CompactableTurn};
use crate::db::Database;
use crate::engine::{
    build_attachments_meta, has_slash_cmd, is_safe_pid_to_kill, list_listening_ports_os,
    load_workspace_rules_markdown, normalize_memory_scope, record_pre_edit_snapshot,
    save_learn_rule_with_title, workspace_rules_candidates, AttachmentInput, CompareRunsInput,
    QueuedRunItem, RunManager, StartRunRequest,
};
use crate::extensions::{
    delete_skill_file, ensure_starter_skills, find_mcp_record, infer_connector_provider_for_mcp,
    install_mcp_preset, install_or_upgrade_plugin, install_skill_markdown, list_connector_presets,
    list_plugins, load_mcp_records, load_skill_detail, normalize_mcp_lookup_key,
    parse_mcp_json_config, scan_skills, suggested_secret_id_for_provider,
    linked_connector_provider_for_preset, linked_mcp_preset_for_connector, McpClient,
    McpServerRecord, PluginManifest,
};
use crate::free_apis::{call_public_api, search_free_apis};
use crate::google_auth::{
    ensure_cloud_access_token, force_refresh_cloud_access_token, has_cloud_or_google_auth,
    GoogleAuthManager, StartLoopbackOptions,
};
use crate::models::{BotProfile, ExecutionMode, PermissionProfile, RunEvent};
use crate::orchestrator::{
    create_bot_profile_with_reasoning, create_bot_squad, rename_bot_profile, save_bot_avatar,
    update_bot_profile_with_reasoning,
};
use crate::providers::{
    chat_completion_stream, cloud_base_url, explain_images_with_vision_model,
    extract_cloud_error_message, list_cached_models, list_providers, load_provider_key,
    refresh_provider_models, save_provider_key, test_provider_connection, upsert_custom_provider,
    ChatMessagePayload,
};
use crate::scheduler::{
    claim_due_local_schedules, create_local_schedule, finish_schedule_run, list_local_schedules,
};
use crate::search::search_and_verify;
use crate::security::{
    dunce_canonicalize, redact_sensitive_text, resolve_within_workspace, sha256_bytes,
    DpapiSecretStore,
};
use crate::tools::{
    apply_patch, build_folder_tree, check_secret_write_payload, delete_workspace_file,
    detect_workspace_tasks, prepare_line_range_edit, prepare_patch, read_workspace_file_full,
    resolve_git_conflict_async, revert_patch_preserving_user_edits,
    revert_patch_preserving_user_edits_with_existence, run_terminal_command, scan_git_conflicts,
    TerminalRunSpec,
};
use crate::voice::{list_voice_catalog, synthesize_speech, transcribe_audio};
use axum::{
    extract::{DefaultBodyLimit, Multipart, Path as AxPath, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use chrono::Utc;
use futures::stream::Stream;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::watch;
use tower_http::cors::{Any, CorsLayer};

pub use crate::devtools::{PreviewManager, PreviewSessionInfo};

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Database>,
    pub runs: Arc<RunManager>,
    pub google_auth: Arc<GoogleAuthManager>,
    pub auth_token: Option<String>,
    pub runtime_dir: PathBuf,
    pub global_skills_dir: PathBuf,
    pub scope_nonce: Arc<std::sync::Mutex<String>>,
    pub preview: Arc<tokio::sync::Mutex<PreviewManager>>,
    pub gemini_live: Arc<crate::gemini_live::GeminiLiveSessionManager>,
}

#[path = "deepdive.rs"]
mod deepdive;

fn check_auth(state: &AppState, headers: &HeaderMap) -> Result<(), (StatusCode, Json<Value>)> {
    let Some(expected) = &state.auth_token else {
        return Ok(());
    };
    let provided = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    if provided != expected {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized request (runtime token mismatch)" })),
        ));
    }
    Ok(())
}

fn err_resp(err: anyhow::Error) -> (StatusCode, Json<Value>) {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": err.to_string() })))
}

pub fn spawn_cloud_warmup() {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let base = cloud_base_url();
        handle.spawn(async move {
            if let Ok(client) = reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(15))
                .timeout(std::time::Duration::from_secs(45))
                .build()
            {
                let _ = client.get(format!("{base}/healthz")).send().await;
            }
        });
    }
}

pub fn build_router(state: AppState) -> Router {
    state.runs.attach_gemini_live(state.gemini_live.clone());
    spawn_cloud_warmup();

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        .route("/healthz", get(healthz))
        .route("/readyz", get(readyz))
        .route("/api/recovery", get(get_recovery))
        .route("/api/settings", get(get_settings).put(put_setting))
        .route("/api/diagnostics/export", get(export_diagnostics))
        .route("/api/diagnostics/traces", get(get_diagnostics_traces))
        .route("/api/system/shutdown", post(api_system_shutdown))
        .route("/api/cloud-runs/handoff", post(api_cloud_runs_handoff))
        .route("/api/auth/google/status", get(api_google_auth_status))
        .route("/api/auth/google/config", post(api_google_auth_config))
        .route("/api/auth/google/start", post(api_google_auth_start))
        .route("/api/auth/google/logout", post(api_google_auth_logout))
        .route("/api/cloud/account", get(api_cloud_account))
        .route("/api/cloud/redeem", post(api_cloud_redeem))
        .route("/api/cloud/admin/grant-plan", post(api_cloud_admin_grant_plan))
        .route(
            "/api/cloud/admin/codes",
            get(api_cloud_admin_list_codes).post(api_cloud_admin_create_code),
        )
        .route("/api/cloud/admin/users", get(api_cloud_admin_users))
        .route("/api/cloud/admin/users/:user_id/chats", get(api_cloud_admin_user_chats))
        .route("/api/cloud/admin/chats", get(api_cloud_admin_chats))
        .route(
            "/api/cloud/admin/devices/:device_id/revoke",
            post(api_cloud_admin_revoke_device),
        )
        .route(
            "/api/cloud/admin/providers/health",
            get(api_cloud_admin_providers_health),
        )
        .route(
            "/api/cloud/admin/providers/routing",
            get(api_cloud_admin_providers_routing_get).put(api_cloud_admin_providers_routing_put),
        )
        .route("/api/workspaces", get(list_workspaces).post(select_workspace))
        .route("/api/workspaces/remove", post(remove_workspace))
        .route("/api/workspaces/:id", delete(delete_workspace))
        .route("/api/workspaces/tree", post(workspace_tree))
        .route("/api/workspaces/tasks", post(workspace_tasks))
        .route("/api/workspaces/rules", get(api_get_workspace_rules).put(api_put_workspace_rules))
        .route("/api/workspace/bootstrap-agents-md", post(api_bootstrap_agents_md))
        .route("/api/workspaces/prompts", get(api_get_workspace_prompts))
        .route("/api/workspaces/errors", get(api_get_workspace_errors))
        .route("/api/workspaces/git", get(api_get_workspace_git))
        .route("/api/workspaces/git/conflicts", get(api_list_git_conflicts))
        .route("/api/workspaces/git/resolve-conflict", post(api_resolve_git_conflict))
        .route("/api/workspaces/worktrees", get(api_list_worktrees))
        .route("/api/workspaces/worktrees/merge", post(api_merge_worktree))
        .route("/api/workspaces/worktrees/:id", delete(api_delete_worktree))
        .route("/api/workspaces/checkpoints", get(api_list_checkpoints).post(api_create_checkpoint))
        .route("/api/workspaces/checkpoints/:id", delete(api_delete_checkpoint))
        .route("/api/workspaces/checkpoints/:id/diff", get(api_diff_checkpoint))
        .route("/api/workspaces/checkpoints/:id/restore", post(api_restore_checkpoint))
        .route("/api/workspaces/external-edits", get(api_list_external_edits))
        .route("/api/workspaces/external-edits/ack", post(api_ack_external_edits))
        .route("/api/workspaces/file/read", post(api_workspace_file_read))
        .route("/api/workspaces/file/write", post(api_workspace_file_write))
        .route("/api/workspaces/file/delete", post(api_workspace_file_delete))
        .route("/api/terminal/ws", get(crate::terminal_ws::ws_terminal_handler))
        .route("/api/providers", get(get_providers).post(create_custom_provider))
        .route("/api/providers/:id/key", post(set_provider_key))
        .route("/api/providers/:id/test", post(probe_provider))
        .route("/api/models", get(get_models))
        .route("/api/models/refresh", post(refresh_models))
        .route("/api/bots", get(get_bots).post(create_bot))
        .route("/api/bots/squad", post(api_create_bot_squad))
        .route("/api/bots/:id", put(edit_bot).patch(rename_bot_route))
        .route("/api/bots/:id/avatar", put(api_save_bot_avatar))
        .route("/api/conversations", get(list_conversations).post(create_conversation))
        .route("/api/conversations/:id", patch(update_conversation_meta).delete(delete_conversation))
        .route("/api/conversations/:id/messages", get(list_messages))
        .route("/api/conversations/:id/runs", get(list_conversation_runs))
        .route("/api/conversations/:id/diffs", get(api_get_conversation_diffs))
        .route("/api/workspaces/diffs", get(api_get_workspace_diffs))
        .route("/api/conversations/:id/rewind", post(api_rewind_conversation))
        .route("/api/conversations/:id/fork", post(api_fork_conversation))
        .route("/api/context/breakdown", post(context_breakdown))
        .route("/api/context/compact", post(compact_conv))
        .route("/api/patch/inline-ai", post(api_inline_ai_patch))
        .route("/api/preview/start", post(api_preview_start))
        .route("/api/preview/stop", post(api_preview_stop))
        .route("/api/preview/status", get(api_preview_status))
        .route("/api/memory", get(api_list_memory).post(api_upsert_memory))
        .route("/api/memory/:id", delete(api_delete_memory))
        .route("/api/exports/html", post(api_export_conversation_html))
        .route("/api/updates/check", get(api_check_updates))
        .route("/api/runs", post(start_run))
        .route("/api/runs/abort-active", post(api_abort_active_runs))
        .route("/api/runs/compare", post(api_runs_compare))
        .route("/api/runs/compare/:id/apply-winner", post(api_runs_compare_apply_winner))
        .route("/api/runs/queue", get(api_list_runs_queue))
        .route("/api/workflows/save-skill", post(api_save_workflow_skill))
        .route("/api/analytics", get(api_get_analytics))
        .route("/api/runs/:id", get(get_run))
        .route("/api/runs/:id/queue", delete(api_cancel_queued_run))
        .route("/api/runs/:id/events", get(stream_run_events))
        .route("/api/runs/:id/events/snapshot", get(get_run_events_snapshot))
        .route("/api/runs/:id/policy", patch(update_run_policy))
        .route("/api/runs/:id/cancel", post(cancel_run))
        .route("/api/runs/:id/steer", post(api_steer_run))
        .route("/api/runs/:id/choice", post(api_submit_run_choice))
        .route("/api/runs/:id/tool", post(run_direct_tool))
        .route("/api/runs/:id/diffs", get(api_get_run_diffs))
        .route("/api/runs/:id/undo", post(api_undo_run_changes))
        .route("/api/runs/:id/filmstrip", get(api_get_run_filmstrip))
        .route("/api/cloud-runs", get(api_list_cloud_runs))
        .route("/api/cloud-runs/health", get(api_cloud_runs_health))
        .route("/api/cloud-runs/sync", post(api_sync_cloud_runs))
        .route("/api/cloud-runs/:id/apply-patches", post(api_apply_cloud_run_patches))
        .route("/api/harness/summary", get(api_harness_summary))
        .route("/api/harness/instincts", get(api_list_instincts).post(api_upsert_instinct))
        .route("/api/harness/instincts/:id", delete(api_delete_instinct))
        .route("/api/harness/instincts/:id/promote", post(api_promote_instinct))
        .route("/api/harness/self-audit", post(api_run_self_audit))
        .route("/api/harness/semantic-search", post(api_harness_semantic_search))
        .route("/api/harness/affected-tests", post(api_harness_affected_tests))
        .route("/api/harness/replay-eval", post(api_harness_replay_eval))
        .route("/api/harness/hooks", post(api_upsert_harness_hook))
        .route("/api/harness/hooks/:id", delete(api_delete_harness_hook))
        .route("/api/harness/bg-shells/:id/stop", post(api_stop_bg_shell))
        .route("/api/harness/feedback", get(api_list_message_feedback))
        .route("/api/messages/:id/feedback", post(api_record_message_feedback))
        .route("/api/bots/:id/evolution-proposal", get(api_get_bot_evolution_proposal))
        .route("/api/bots/:id/evolution-apply", post(api_apply_bot_evolution_proposal))
        .route("/api/approvals/:id", post(decide_approval))
        .route("/api/tools/patch/prepare", post(api_prepare_patch))
        .route("/api/tools/patch/apply", post(api_apply_patch))
        .route("/api/tools/patch/revert", post(api_revert_patch))
        .route("/api/tools/terminal", post(api_terminal_exec))
        .route("/api/skills", get(api_list_skills))
        .route("/api/skills/detail", post(api_skill_detail))
        .route("/api/skills/install", post(api_install_skill))
        .route("/api/skills/delete", post(api_delete_skill))
        .route("/api/connectors/presets", get(api_connector_presets))
        .route("/api/connectors", get(api_list_connectors))
        .route("/api/connectors/bindings", get(api_list_connector_bindings).put(api_upsert_connector_binding))
        .route("/api/connectors/bindings/:id", delete(api_delete_connector_binding))
        .route("/api/connectors/github/device/start", post(api_github_device_start))
        .route("/api/connectors/github/device/poll", post(api_github_device_poll))
        .route("/api/connectors/github/pat", post(api_github_connect_pat))
        .route("/api/connectors/github/repos", get(api_github_repos))
        .route("/api/connectors/github/repos/create", post(api_github_create_repo))
        .route("/api/connectors/github/init-push", post(api_github_init_push))
        .route("/api/connectors/github/status", get(api_github_status))
        .route("/api/connectors/github/commit", post(api_github_commit))
        .route("/api/connectors/github/push", post(api_github_push))
        .route("/api/connectors/github/pr", post(api_github_create_pr))
        .route("/api/connectors/render/connect", post(api_render_connect))
        .route("/api/connectors/render/owners", get(api_render_owners))
        .route("/api/connectors/render/services", get(api_render_services))
        .route("/api/connectors/render/services/create", post(api_render_create_service))
        .route("/api/connectors/render/deploys", get(api_render_deploys))
        .route("/api/connectors/render/logs", get(api_render_logs))
        .route("/api/connectors/render/env", get(api_render_env))
        .route("/api/connectors/render/deploy", post(api_render_deploy))
        .route("/api/connectors/render/env/sync", post(api_render_env_sync))
        .route("/api/connectors/render/env/upsert", put(api_render_env_upsert))
        .route("/api/connectors/render/postgres", get(api_render_postgres).post(api_render_create_postgres))
        .route("/api/connectors/render/key-value", get(api_render_key_value).post(api_render_create_key_value))
        .route("/api/connectors/vercel/connect", post(api_vercel_connect))
        .route("/api/connectors/vercel/projects", get(api_vercel_projects))
        .route("/api/connectors/vercel/projects/create", post(api_vercel_create_project))
        .route("/api/connectors/vercel/deployments", get(api_vercel_deployments))
        .route("/api/connectors/vercel/logs", get(api_vercel_logs))
        .route("/api/connectors/vercel/domains", get(api_vercel_domains))
        .route("/api/connectors/vercel/deploy", post(api_vercel_deploy))
        .route("/api/connectors/vercel/env/sync", post(api_vercel_env_sync))
        .route("/api/connectors/supabase/projects", get(api_supabase_projects))
        .route("/api/connectors/supabase/migrations", get(api_supabase_migrations))
        .route("/api/connectors/supabase/import-vault", post(api_supabase_import_vault))
        .route("/api/connectors/neon/projects", get(api_neon_projects))
        .route("/api/connectors/neon/projects/create", post(api_neon_create_project))
        .route("/api/connectors/neon/branches", get(api_neon_branches).post(api_neon_create_branch))
        .route("/api/connectors/cloudflare/resources", get(api_cloudflare_resources))
        .route("/api/connectors/cloudflare/purge-cache", post(api_cloudflare_purge_cache))
        .route("/api/connectors/linear/issues", get(api_linear_issues))
        .route("/api/connectors/linear/comment", post(api_linear_comment))
        .route("/api/connectors/notify", post(api_connectors_notify))
        .route("/api/connectors/:provider/connect", post(api_connector_connect))
        .route("/api/connectors/:provider/test", post(api_connector_test))
        .route("/api/connectors/:provider", delete(api_connector_disconnect))
        .route("/api/mcp/servers", get(api_list_mcp).post(api_add_mcp))
        .route("/api/mcp/presets/:id/install", post(api_install_mcp_preset))
        .route("/api/mcp/import-json", post(api_import_mcp_json))
        .route("/api/mcp/servers/:id", patch(api_toggle_mcp).delete(api_delete_mcp))
        .route("/api/mcp/servers/:id/reconnect", post(api_reconnect_mcp))
        .route("/api/mcp/servers/:id/resources", get(api_mcp_list_resources))
        .route("/api/mcp/servers/:id/resources/read", post(api_mcp_read_resource))
        .route("/api/mcp/servers/:id/resources/subscribe", post(api_mcp_subscribe_resource))
        .route("/api/mcp/:id/resources", get(api_mcp_list_resources))
        .route("/api/mcp/:id/resources/read", post(api_mcp_read_resource))
        .route("/api/mcp/:id/resources/subscribe", post(api_mcp_subscribe_resource))
        .route("/api/mcp/notifications", get(api_mcp_notifications))
        .route("/api/mcp/probe", post(api_probe_mcp))
        .route("/api/plugins", get(api_list_plugins).post(api_install_plugin))
        .route("/api/free-apis", get(api_list_free_apis))
        .route("/api/free-apis/test", post(api_test_free_api))
        .route("/api/voice/models", get(api_voice_models))
        .route("/api/voice/tts", post(api_voice_tts))
        .route("/api/voice/transcribe", post(api_voice_transcribe))
        .route("/api/images/health", get(api_images_health))
        .route("/api/images/generate", post(api_generate_images))
        .route("/api/images/save", post(api_save_generated_image))
        .route("/api/images/:filename", get(api_serve_generated_image))
        .route("/api/computer/state", get(api_computer_state))
        .route("/api/computer/overlay-state", get(api_computer_overlay_state))
        .route("/api/computer/active-status", get(api_computer_active_status))
        .route("/api/computer/stream", get(api_computer_stream))
        .route("/api/deepdive", post(deepdive::command))
        .route("/api/computer/action", post(api_computer_action))
        .route("/api/computer/visibility", post(api_computer_visibility))
        .route("/api/computer/close", post(api_computer_close))
        .route("/api/computer/annotations", post(api_computer_set_annotations).delete(api_computer_clear_annotations))
        .route("/api/computer/caption", post(api_computer_show_caption).delete(api_computer_clear_caption))
        .route("/api/computer/steer", post(api_computer_steer))
        .route("/api/computer/permissions", get(api_computer_permissions))
        .route("/api/computer/cursor-speed", post(api_computer_set_cursor_speed))
        .route("/api/computer/resume-takeover", post(api_computer_state_noop))
        .route("/api/computer/skydive/start", post(api_computer_skydive_start))
        .route("/api/computer/skydive/stop", post(api_computer_skydive_stop))
        .route("/api/computer/live-frame", get(api_computer_live_frame))
        .route("/api/computer/reflex", post(api_computer_reflex))
        .route("/api/computer/voice-onset", post(api_computer_voice_onset))
        .route("/api/skydive/live-capabilities", get(api_skydive_live_capabilities))
        .route("/api/skydive/live-session/start", post(api_skydive_live_start))
        .route("/api/skydive/live-session/stop", post(api_skydive_live_stop))
        .route("/api/skydive/live-ws", get(api_skydive_live_ws))
        .route("/api/computer/windows", get(api_computer_windows))
        .route("/api/computer/apps", get(api_computer_apps))
        .route("/api/computer/capture", post(api_computer_capture))
        .route("/api/screen/capture", post(api_computer_capture))
        .route(
            "/api/screen/guide",
            get(api_get_screen_guide)
                .post(api_set_screen_guide)
                .delete(api_clear_screen_guide),
        )
        .route("/api/clipboard/read", post(api_clipboard_read))
        .route("/api/pet/status", get(api_pet_status))
        .route("/api/search", post(api_web_search))
        .route("/api/browser/run", post(api_browser_run))
        .route("/api/browser/profiles", get(api_browser_list_profiles).post(api_browser_create_profile))
        .route("/api/browser/profiles/discover", post(api_browser_discover_profiles))
        .route("/api/browser/profiles/detect", post(api_browser_discover_profiles))
        .route("/api/browser/profiles/:id", delete(api_browser_delete_profile))
        .route("/api/browser/profiles/:id/clone", post(api_browser_clone_profile))
        .route("/api/browser/profiles/clone", post(api_browser_clone_profile_body))
        .route("/api/browser/permissions", get(api_list_all_browser_permissions))
        .route(
            "/api/bots/:id/browser-permissions",
            get(api_bot_list_browser_permissions)
                .put(api_bot_set_browser_permission)
                .delete(api_bot_delete_browser_permission),
        )
        .route(
            "/api/bots/:id/browser-permissions/:profile_id",
            delete(api_bot_delete_browser_permission_by_id),
        )
        .route("/api/browser/session/open", post(api_browser_session_open))
        .route("/api/browser/session/close", post(api_browser_session_close))
        .route("/api/browser/smart-connect", post(api_browser_smart_connect))
        .route("/api/browser/session-allow", post(api_browser_session_allow))
        .route("/api/browser/tabs", get(api_browser_tabs_list))
        .route("/api/browser/tabs/switch", post(api_browser_tabs_switch))
        .route("/api/browser/tabs/new", post(api_browser_tabs_new))
        .route("/api/browser/tabs/close", post(api_browser_tabs_close))
        .route("/api/browser/snapshot-refs", post(api_browser_snapshot_refs))
        .route("/api/browser/inspect", get(api_browser_inspect))
        .route("/api/browser/inspect/clear", post(api_browser_inspect_clear))
        .route("/api/browser/handover/resume", post(api_browser_handover_resume))
        .route("/api/browser/picker/start", post(api_browser_picker_start))
        .route("/api/browser/picker/result", get(api_browser_picker_result))
        .route("/api/browser/picker/stop", post(api_browser_picker_stop))
        .route("/api/browser/verify", post(api_browser_verify))
        .route("/api/browser/verify-ui", post(api_browser_verify))
        .route("/api/chrome-extension/status", get(api_chrome_ext_status))
        .route("/api/chrome-extension/connect", post(api_chrome_ext_connect))
        .route("/api/chrome-extension/extract", post(api_chrome_ext_extract))
        .route("/api/chrome-extension/inspect", post(api_chrome_ext_inspect))
        .route("/api/chrome-extension/poll", post(api_chrome_ext_poll))
        .route("/api/chrome-extension/result", post(api_chrome_ext_result))
        .route("/api/ports", get(api_list_ports))
        .route("/api/ports/kill", post(api_kill_port))
        .route("/api/ports/probe", post(api_probe_port))
        .route(
            "/api/files/extract",
            post(api_files_extract).layer(DefaultBodyLimit::max(50 * 1024 * 1024)),
        )
        .route(
            "/api/files/batch",
            post(api_files_batch).layer(DefaultBodyLimit::max(50 * 1024 * 1024)),
        )
        .route("/api/ci/runs", get(api_ci_runs))
        .route("/api/ci/runs/:run_id/diagnose", get(api_ci_diagnose))
        .route("/api/http/endpoints", get(api_http_endpoints))
        .route("/api/http/request", post(api_http_request))
        .route("/api/http/history", get(api_http_history))
        .route("/api/http/history/:id", delete(api_http_history_delete))
        .route("/api/db/connections", get(api_db_list_connections).post(api_db_create_connection))
        .route("/api/db/connections/:id", delete(api_db_delete_connection))
        .route("/api/db/tables", post(api_db_tables))
        .route("/api/db/rows", post(api_db_rows))
        .route("/api/db/query", post(api_db_query))
        .route("/api/vault/env", get(api_vault_get_env).put(api_vault_put_env))
        .route("/api/vault/env/reveal", post(api_vault_reveal))
        .route("/api/vault/leak-scan", post(api_vault_leak_scan))
        .route("/api/vault/pre-push-hook", post(api_vault_install_hook))
        .route("/api/schedules", get(api_list_schedules).post(api_create_schedule))
        .route("/api/schedules/:id/pause", post(api_pause_schedule))
        .route("/api/artifacts/:id", get(api_get_artifact))
        .route("/api/artifacts/:id/raw", get(api_get_artifact_raw))
        .route("/api/workspace-artifacts", get(api_list_workspace_artifacts).post(api_create_workspace_artifact))
        .route("/api/workspace-artifacts/:id", get(api_get_workspace_artifact))
        .route("/api/workspace-artifacts/:id/review", post(api_review_workspace_artifact))
        .route("/api/mission-control", get(api_get_mission_control))
        .route("/api/mission-control/bg-shell/stop", post(api_stop_mission_bg_shell))
        .route("/api/knowledge", get(api_list_knowledge).post(api_save_knowledge))
        .route("/api/knowledge/:id", delete(api_delete_knowledge))
        .route("/api/knowledge/distill", post(api_distill_knowledge_agents))
        .route("/api/workflows", get(api_list_workflows))
        .route("/api/workflows/run", post(api_run_workflow))
        .route("/api/media/inspect", post(api_inspect_media))
        .route("/api/ci/watch", get(api_list_ci_watch).post(api_run_ci_watch))
        .route("/api/phone/status", get(api_phone_status))
        .route("/api/phone/settings", post(api_phone_settings))
        .route("/api/phone/adb/install", post(api_phone_install_adb))
        .route("/api/phone/adb/pair-wireless", post(api_phone_pair_wireless))
        .route("/api/phone/adb/connect-wireless", post(api_phone_connect_wireless))
        .route("/api/phone/apk/install", post(api_phone_install_apk))
        .route("/api/phone/adb/setup-accessibility", post(api_phone_setup_accessibility))
        .route("/api/phone/wifi/pair", post(api_phone_wifi_pair))
        .route("/api/phone/wifi/discover", post(api_phone_wifi_discover))
        .route("/api/phone/qr-session", get(api_phone_qr_session))
        .route("/api/phone/devices/forget", post(api_phone_devices_forget))
        .route("/api/phone/action", post(api_phone_action))
        .layer(cors)
        .with_state(state)
}

async fn healthz() -> Json<Value> {
    Json(json!({ "ok": true, "service": "gemini-bots-runtime", "version": env!("CARGO_PKG_VERSION") }))
}

async fn readyz(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let db_ok = state.db.conn.lock().is_ok();
    let status = if !db_ok {
        StatusCode::SERVICE_UNAVAILABLE
    } else {
        StatusCode::OK
    };
    (
        status,
        Json(json!({
            "ready": db_ok,
            "degraded_readonly": state.db.degraded_readonly,
            "migration_error": state.db.migration_error,
            "backup_path": state.db.backup_path,
        })),
    )
}

async fn get_recovery(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = state.runs.reconcile_interrupted_runs().map_err(err_resp)?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize)]
struct SettingsQuery {
    scope: Option<String>,
}

async fn get_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<SettingsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let scope = q.scope.unwrap_or_else(|| "global".into());
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT key, value, updated_at FROM settings WHERE scope = ?1")
        .map_err(|e| err_resp(e.into()))?;
    let mut map = serde_json::Map::new();
    let rows = stmt
        .query_map(params![scope], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })
        .map_err(|e| err_resp(e.into()))?;
    for r in rows.flatten() {
        map.insert(r.0, json!({ "value": r.1, "updated_at": r.2 }));
    }
    if scope == "global" {
        map.entry("voice_auto_speak".to_string())
            .or_insert_with(|| json!({ "value": "false", "updated_at": "" }));
    }
    Ok(Json(json!({ "scope": scope, "settings": map })))
}

#[derive(Deserialize)]
struct PutSettingBody {
    #[serde(default)]
    scope: Option<String>,
    key: String,
    value: String,
}

async fn put_setting(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PutSettingBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if state.db.degraded_readonly {
        return Err((
            StatusCode::CONFLICT,
            Json(json!({ "error": "Database is in read-only recovery mode; writes are disabled" })),
        ));
    }
    let scope_val = body
        .scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("global");
    let now = Utc::now().to_rfc3339();
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute(
        "INSERT INTO settings(scope, key, value, updated_at) VALUES (?1,?2,?3,?4)
         ON CONFLICT(scope, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        params![scope_val, body.key, body.value, now],
    )
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "updated_at": now })))
}

fn collect_known_secrets_for_redaction(db: &Database) -> Vec<String> {
    let mut known_secrets = Vec::new();
    if let Ok(conn) = db.conn.lock() {
        if let Ok(mut stmt) = conn.prepare("SELECT encrypted_value FROM secrets") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for enc in rows.flatten() {
                    if let Ok(plain) = crate::security::DpapiSecretStore::unprotect(&enc) {
                        known_secrets.push(plain);
                    }
                }
            }
        }
    }
    for key in [
        "google_oauth_client_secret",
        "google_oauth_tokens",
        "chrome_extension_token",
    ] {
        if let Ok(Some(enc)) = crate::google_auth::read_global_setting(db, key) {
            if let Ok(plain) = crate::security::DpapiSecretStore::unprotect(&enc) {
                if let Ok(val) = serde_json::from_str::<Value>(&plain) {
                    for field in [
                        "access_token",
                        "refresh_token",
                        "id_token",
                        "cloud_access_token",
                        "cloud_refresh_token",
                    ] {
                        if let Some(tok) = val.get(field).and_then(|v| v.as_str()) {
                            if !tok.is_empty() {
                                known_secrets.push(tok.to_string());
                            }
                        }
                    }
                }
                known_secrets.push(plain);
            }
        }
    }
    known_secrets.extend(crate::connectors::collect_all_connector_secrets(db));
    known_secrets
}

fn read_jsonl_tail_values(
    path: &Path,
    max_lines: usize,
    known_secrets: &[String],
) -> Vec<Value> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
    let start = lines.len().saturating_sub(max_lines);
    lines[start..]
        .iter()
        .map(|line| {
            let safe = redact_sensitive_text(line, known_secrets);
            serde_json::from_str::<Value>(&safe).unwrap_or_else(|_| json!({ "raw": safe }))
        })
        .collect()
}

#[derive(Deserialize, Default)]
struct DiagnosticsTracesQuery {
    trace_id: Option<String>,
    stage: Option<String>,
    min_ms: Option<u64>,
    limit: Option<usize>,
}

async fn get_diagnostics_traces(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DiagnosticsTracesQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let limit = q.limit.unwrap_or(100).clamp(1, 500);
    let known_secrets = collect_known_secrets_for_redaction(&state.db);
    let raw_rows = crate::db::query_request_traces(
        &state.db,
        q.trace_id.as_deref(),
        q.stage.as_deref(),
        q.min_ms,
        limit,
    )
    .map_err(err_resp)?;
    let traces_redacted_str = redact_sensitive_text(
        &serde_json::to_string(&raw_rows).unwrap_or_else(|_| "[]".into()),
        &known_secrets,
    );
    let traces: Value =
        serde_json::from_str(&traces_redacted_str).unwrap_or_else(|_| json!([]));

    let dd_log_path = app_data_dir(&state).join("logs").join("deepdive.jsonl");
    let mut deepdive_events = read_jsonl_tail_values(&dd_log_path, limit * 2, &known_secrets);
    if let Some(tid) = q.trace_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        deepdive_events.retain(|ev| {
            ev.get("trace_id").and_then(|v| v.as_str()) == Some(tid)
                || ev.get("turn_id").and_then(|v| v.as_str()) == Some(tid)
        });
    }
    if let Some(stage) = q.stage.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let stage_l = stage.to_ascii_lowercase();
        deepdive_events.retain(|ev| {
            ev.get("stage")
                .or_else(|| ev.get("component"))
                .and_then(|v| v.as_str())
                .is_some_and(|s| s.to_ascii_lowercase().contains(&stage_l))
        });
    }
    if let Some(min_ms) = q.min_ms {
        deepdive_events.retain(|ev| {
            ev.get("duration_ms")
                .or_else(|| ev.get("total_ms"))
                .or_else(|| ev.get("ms"))
                .and_then(|v| v.as_u64())
                .is_some_and(|ms| ms >= min_ms)
        });
    }
    if deepdive_events.len() > limit {
        let start = deepdive_events.len() - limit;
        deepdive_events = deepdive_events.split_off(start);
    }

    Ok(Json(json!({
        "traces": traces,
        "deepdive_events": deepdive_events,
        "secrets_redacted": true,
    })))
}

async fn export_diagnostics(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let known_secrets = collect_known_secrets_for_redaction(&state.db);
    let providers = list_providers(&state.db).map_err(err_resp)?;

    let (recent_metrics, recent_errors): (Vec<Value>, Vec<Value>) = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let metrics = conn
            .prepare(
                "SELECT run_id, provider_id, model_id, COALESCE(effective_model_id, model_id),
                        resolved_provider, resolved_model, status, ttft_ms, llm_ms, tool_ms,
                        total_ms, context_build_ms, routing_ms, failover_count, retry_count,
                        error_code, error_message, created_at
                 FROM run_metrics ORDER BY created_at DESC, rowid DESC LIMIT 50",
            )
            .ok()
            .and_then(|mut stmt| {
                stmt.query_map([], |r| {
                    Ok(json!({
                        "run_id": r.get::<_, String>(0)?,
                        "provider_id": r.get::<_, String>(1)?,
                        "model_id": r.get::<_, String>(2)?,
                        "effective_model_id": r.get::<_, String>(3)?,
                        "resolved_provider": r.get::<_, Option<String>>(4)?,
                        "resolved_model": r.get::<_, Option<String>>(5)?,
                        "status": r.get::<_, String>(6)?,
                        "ttft_ms": r.get::<_, i64>(7).unwrap_or(0),
                        "llm_ms": r.get::<_, i64>(8).unwrap_or(0),
                        "tool_ms": r.get::<_, i64>(9).unwrap_or(0),
                        "total_ms": r.get::<_, i64>(10).unwrap_or(0),
                        "context_build_ms": r.get::<_, i64>(11).unwrap_or(0),
                        "routing_ms": r.get::<_, i64>(12).unwrap_or(0),
                        "failover_count": r.get::<_, i64>(13).unwrap_or(0),
                        "retry_count": r.get::<_, i64>(14).unwrap_or(0),
                        "error_code": r.get::<_, Option<String>>(15)?,
                        "error_message": r.get::<_, Option<String>>(16)?,
                        "created_at": r.get::<_, String>(17)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(Result::ok).collect::<Vec<_>>())
            })
            .unwrap_or_default();
        let errors = conn
            .prepare(
                "SELECT id, provider_id, model_id, status, error_message, started_at, ended_at
                 FROM runs WHERE status = 'failed' ORDER BY started_at DESC, rowid DESC LIMIT 50",
            )
            .ok()
            .and_then(|mut stmt| {
                stmt.query_map([], |r| {
                    Ok(json!({
                        "run_id": r.get::<_, String>(0)?,
                        "provider_id": r.get::<_, String>(1)?,
                        "model_id": r.get::<_, String>(2)?,
                        "status": r.get::<_, String>(3)?,
                        "error_message": r.get::<_, Option<String>>(4)?,
                        "started_at": r.get::<_, String>(5)?,
                        "ended_at": r.get::<_, Option<String>>(6)?,
                    }))
                })
                .ok()
                .map(|rows| rows.filter_map(Result::ok).collect::<Vec<_>>())
            })
            .unwrap_or_default();
        (metrics, errors)
    };

    let recent_traces = crate::db::query_request_traces(&state.db, None, None, None, 100)
        .unwrap_or_default();
    let logs_dir = app_data_dir(&state).join("logs");
    let deepdive_timings = read_jsonl_tail_values(&logs_dir.join("deepdive.jsonl"), 100, &known_secrets);
    let runtime_log_tail = read_jsonl_tail_values(&logs_dir.join("runtime.jsonl"), 120, &known_secrets);
    let remote_debugging = crate::browser_cdp::get_native_devtools_status_passive().await;
    let chrome_state = json!({
        "bridge": state.runs.chrome_bridge.status(),
        "remote_debugging": remote_debugging,
        "session_allowed_entries": state.runs.browser_cdp.list_session_allowed_entries(),
    });
    let voice_state = json!({
        "audio_window": crate::wasapi_meter::query_window_audio_state(500),
    });

    let raw_dump = serde_json::to_string_pretty(&json!({
        "generated_at": Utc::now().to_rfc3339(),
        "version": env!("CARGO_PKG_VERSION"),
        "degraded_readonly": state.db.degraded_readonly,
        "providers": providers,
        "recent_metrics": recent_metrics,
        "recent_traces": recent_traces,
        "recent_errors": recent_errors,
        "deepdive_timings": deepdive_timings,
        "chrome_state": chrome_state,
        "voice_state": voice_state,
        "runtime_log_tail": runtime_log_tail,
    }))
    .map_err(|e| err_resp(e.into()))?;
    let redacted = redact_sensitive_text(&raw_dump, &known_secrets);
    Ok(Json(json!({ "diagnostics_json": redacted, "secrets_redacted": true })))
}

async fn list_workspaces(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT id, name, root_path, has_git, last_opened_at FROM workspaces ORDER BY last_opened_at DESC")
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "name": r.get::<_, String>(1)?,
                "root_path": r.get::<_, String>(2)?,
                "has_git": r.get::<_, i64>(3)? != 0,
                "last_opened_at": r.get::<_, String>(4)?,
            }))
        })
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "workspaces": rows.filter_map(|x| x.ok()).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct SelectWorkspaceBody {
    root_path: String,
    conversation_id: Option<String>,
}

async fn select_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SelectWorkspaceBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let p = Path::new(&body.root_path);
    if !p.exists() || !p.is_dir() {
        return Err(err_resp(anyhow::anyhow!("Selected folder does not exist: {}", body.root_path)));
    }
    let canonical = crate::security::dunce_canonicalize(p).map_err(|e| err_resp(e.into()))?;
    let name = canonical
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| canonical.to_string_lossy().to_string());
    let has_git = canonical.join(".git").exists();
    let now = Utc::now().to_rfc3339();
    let id = format!("ws_{}", uuid::Uuid::new_v4().simple());
    let norm_path = canonical.to_string_lossy().to_string();

    {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        conn.execute(
            "INSERT INTO workspaces(id,name,root_path,has_git,last_opened_at) VALUES (?1,?2,?3,?4,?5)
             ON CONFLICT(root_path) DO UPDATE SET has_git=excluded.has_git, last_opened_at=excluded.last_opened_at",
            params![id, name, norm_path, if has_git { 1 } else { 0 }, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    crate::checkpoints::ensure_baseline(&canonical);
    // Rotate only the target conversation's nonce when supplied (so parallel chats never break each other).
    let new_nonce = if let Some(ref cid) = body.conversation_id {
        state.runs.rotate_conv_scope_nonce(cid)
    } else {
        let next = uuid::Uuid::new_v4().to_string();
        *state.scope_nonce.lock().unwrap() = next.clone();
        next
    };

    Ok(Json(json!({
        "name": name,
        "root_path": norm_path,
        "has_git": has_git,
        "scope_nonce": new_nonce
    })))
}

#[derive(Deserialize, Default)]
struct RemoveWorkspaceBody {
    id: Option<String>,
    root_path: Option<String>,
}

fn normalize_workspace_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    crate::security::dunce_canonicalize(Path::new(trimmed))
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| trimmed.to_string())
}

fn remove_workspace_record(
    state: &AppState,
    id: Option<&str>,
    root_path: Option<&str>,
) -> Result<(usize, Option<String>), (StatusCode, Json<Value>)> {
    let id_clean = id.map(str::trim).filter(|s| !s.is_empty());
    let path_clean = root_path.map(str::trim).filter(|s| !s.is_empty());
    if id_clean.is_none() && path_clean.is_none() {
        return Err(err_resp(anyhow::anyhow!(
            "Workspace id or root_path is required"
        )));
    }
    let conn = state
        .db
        .conn
        .lock()
        .map_err(|_| err_resp(anyhow::anyhow!("DB lock failed")))?;

    let matched_path: Option<String> = if let Some(wid) = id_clean {
        conn.query_row(
            "SELECT root_path FROM workspaces WHERE id = ?1",
            rusqlite::params![wid],
            |r| r.get::<_, String>(0),
        )
        .ok()
    } else {
        path_clean.map(|p| normalize_workspace_path(p))
    };

    let deleted_rows = if let Some(wid) = id_clean {
        conn.execute("DELETE FROM workspaces WHERE id = ?1", rusqlite::params![wid])
            .map_err(|e| err_resp(e.into()))?
    } else {
        let p = path_clean.unwrap_or_default();
        let norm = normalize_workspace_path(p);
        conn.execute(
            "DELETE FROM workspaces WHERE root_path = ?1 OR root_path = ?2",
            rusqlite::params![p, norm],
        )
        .map_err(|e| err_resp(e.into()))?
    };

    if let Some(ref mp) = matched_path {
        let norm_mp = normalize_workspace_path(mp);
        let _ = conn.execute(
            "DELETE FROM settings WHERE key = 'last_workspace' AND (value = ?1 OR value = ?2)",
            rusqlite::params![mp, norm_mp],
        );
        let _ = conn.execute(
            "UPDATE conversations SET workspace_root = NULL WHERE workspace_root = ?1 OR workspace_root = ?2",
            rusqlite::params![mp, norm_mp],
        );
    }

    Ok((deleted_rows, matched_path))
}

async fn delete_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (removed_count, removed_path) = remove_workspace_record(&state, Some(&id), None)?;
    Ok(Json(json!({
        "ok": true,
        "removed": removed_count > 0,
        "id": id,
        "root_path": removed_path,
        "disk_deleted": false
    })))
}

async fn remove_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RemoveWorkspaceBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (removed_count, removed_path) =
        remove_workspace_record(&state, body.id.as_deref(), body.root_path.as_deref())?;
    Ok(Json(json!({
        "ok": true,
        "removed": removed_count > 0,
        "id": body.id,
        "root_path": removed_path,
        "disk_deleted": false
    })))
}

#[derive(Deserialize)]
struct WorkspacePathBody {
    workspace_root: String,
    max_depth: Option<usize>,
}

async fn workspace_tree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspacePathBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let tree = build_folder_tree(Path::new(&body.workspace_root), body.max_depth.unwrap_or(4), 400)
        .map_err(err_resp)?;
    Ok(Json(json!({ "tree": tree })))
}

async fn workspace_tasks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspacePathBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let tasks = detect_workspace_tasks(Path::new(&body.workspace_root));
    Ok(Json(json!({ "tasks": tasks })))
}

async fn get_providers(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let providers = list_providers(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "providers": providers })))
}

#[derive(Deserialize)]
struct CustomProviderBody {
    id: Option<String>,
    name: String,
    kind: String,
    base_url: String,
    default_model: Option<String>,
    azure_deployment: Option<String>,
    azure_api_version: Option<String>,
    api_key: Option<String>,
}

async fn create_custom_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CustomProviderBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let p = upsert_custom_provider(
        &state.db,
        body.id,
        body.name,
        body.kind,
        body.base_url,
        body.default_model,
        body.azure_deployment,
        body.azure_api_version,
        body.api_key,
    )
    .map_err(err_resp)?;
    if p.has_key || !p.requires_key {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            refresh_provider_models(&state.db, &p.id),
        )
        .await;
    }
    Ok(Json(json!({ "provider": p })))
}

#[derive(Deserialize)]
struct KeyBody {
    api_key: String,
}

async fn set_provider_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<KeyBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let masked = save_provider_key(&state.db, &id, body.api_key.trim()).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "provider_id": id, "masked_preview": masked })))
}

async fn probe_provider(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let report = test_provider_connection(&state.db, &id).await.map_err(err_resp)?;
    Ok(Json(json!({ "report": report })))
}

#[derive(Deserialize)]
struct ModelsQuery {
    provider_id: Option<String>,
    include_non_coding: Option<bool>,
}

async fn get_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ModelsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let models = list_cached_models(
        &state.db,
        q.provider_id.as_deref(),
        q.include_non_coding.unwrap_or(false),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "models": models })))
}

#[derive(Deserialize)]
struct RefreshModelsBody {
    provider_id: String,
}

async fn refresh_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<RefreshModelsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let models = refresh_provider_models(&state.db, &body.provider_id)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "models": models, "refreshed_at": Utc::now().to_rfc3339() })))
}

async fn get_bots(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT id, slug, name, role, system_prompt, model_policy, preferred_provider_id, preferred_model_id, enabled_skills_json, version, COALESCE(reasoning_effort, 'adaptive'), COALESCE(mini_scope, 'personal'), COALESCE(mini_handle, ''), COALESCE(standing_responsibilities, ''), COALESCE(allowed_paths_json, '[]') FROM bots ORDER BY created_at ASC")
        .map_err(|e| err_resp(e.into()))?;
    let bots: Vec<BotProfile> = stmt
        .query_map([], |r| {
            let skills_str: String = r.get(8)?;
            let effort: String = r.get::<_, String>(10).unwrap_or_else(|_| "adaptive".to_string());
            let scope_raw: String = r.get::<_, String>(11).unwrap_or_else(|_| "personal".to_string());
            let allowed_str: String = r.get::<_, String>(14).unwrap_or_else(|_| "[]".to_string());
            Ok(BotProfile {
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
        })
        .map_err(|e| err_resp(e.into()))?
        .filter_map(|x| x.ok())
        .collect();
    Ok(Json(json!({ "bots": bots })))
}

#[derive(Deserialize)]
struct EditBotBody {
    name: String,
    role: String,
    system_prompt: String,
    model_policy: String,
    enabled_skills: Vec<String>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    mini_scope: Option<String>,
    #[serde(default)]
    mini_handle: Option<String>,
    #[serde(default)]
    standing_responsibilities: Option<String>,
    #[serde(default)]
    allowed_paths: Option<Vec<String>>,
}

async fn edit_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<EditBotBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let _ = update_bot_profile_with_reasoning(
        &state.db,
        &id,
        &body.name,
        &body.role,
        &body.system_prompt,
        &body.model_policy,
        &body.enabled_skills,
        body.reasoning_effort.as_deref(),
    )
    .map_err(err_resp)?;
    crate::orchestrator::update_mini_profile_fields(
        &state.db,
        &id,
        body.mini_scope.as_deref(),
        body.mini_handle.as_deref(),
        body.standing_responsibilities.as_deref(),
        body.allowed_paths.as_deref(),
    )
    .map_err(err_resp)?;
    let bot = crate::orchestrator::list_all_bots(&state.db)
        .map_err(err_resp)?
        .into_iter()
        .find(|b| b.id == id);
    Ok(Json(json!({ "ok": true, "bot": bot })))
}

#[derive(Deserialize)]
struct RenameBotBody {
    name: String,
}

async fn rename_bot_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<RenameBotBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let bot = rename_bot_profile(&state.db, &id, &body.name).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "bot": bot })))
}

async fn list_conversations(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, title, workspace_id, bot_id, bot_version, workspace_root, provider_id, model_id, archived_at, created_at, updated_at,
                    (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = conversations.id) AS message_count
             FROM conversations ORDER BY updated_at DESC",
        )
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "workspace_id": r.get::<_, Option<String>>(2)?,
                "bot_id": r.get::<_, Option<String>>(3)?,
                "bot_version": r.get::<_, Option<i64>>(4)?,
                "workspace_root": r.get::<_, Option<String>>(5)?,
                "provider_id": r.get::<_, Option<String>>(6)?,
                "model_id": r.get::<_, Option<String>>(7)?,
                "archived_at": r.get::<_, Option<String>>(8)?,
                "created_at": r.get::<_, String>(9)?,
                "updated_at": r.get::<_, String>(10)?,
                "message_count": r.get::<_, i64>(11)?,
            }))
        })
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "conversations": rows.filter_map(|x| x.ok()).collect::<Vec<_>>() })))
}

#[derive(Deserialize)]
struct NewConvBody {
    title: Option<String>,
    workspace_id: Option<String>,
    bot_id: Option<String>,
    workspace_root: Option<String>,
    provider_id: Option<String>,
    model_id: Option<String>,
}

async fn create_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<NewConvBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let now = Utc::now().to_rfc3339();
    let title = body.title.unwrap_or_else(|| "New Chat".into());
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;

    if title.trim().eq_ignore_ascii_case("New Chat") {
        let existing_empty: Option<(String, Option<String>, Option<String>, Option<String>, String)> = conn
            .query_row(
                "SELECT id, workspace_root, provider_id, model_id, created_at
                 FROM conversations
                 WHERE archived_at IS NULL
                   AND LOWER(TRIM(title)) = 'new chat'
                   AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)
                   AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = conversations.id)
                 ORDER BY updated_at DESC
                 LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .ok();
        if let Some((eid, ews, eprov, emod, ecreated)) = existing_empty {
            let final_ws = body.workspace_root.clone().or(ews);
            let final_prov = body.provider_id.clone().or(eprov);
            let final_mod = body.model_id.clone().or(emod);
            let _ = conn.execute(
                "UPDATE conversations SET workspace_root = COALESCE(?2, workspace_root), bot_id = COALESCE(?3, bot_id), provider_id = COALESCE(?4, provider_id), model_id = COALESCE(?5, model_id), updated_at = ?6 WHERE id = ?1",
                params![eid, final_ws, body.bot_id, final_prov, final_mod, now],
            );
            return Ok(Json(json!({
                "id": eid,
                "title": "New Chat",
                "workspace_root": final_ws,
                "provider_id": final_prov,
                "model_id": final_mod,
                "created_at": ecreated,
                "message_count": 0,
                "reused": true,
            })));
        }
    }

    let id = format!("conv_{}", uuid::Uuid::new_v4().simple());
    conn.execute(
        "INSERT INTO conversations(id,title,workspace_id,bot_id,bot_version,workspace_root,provider_id,model_id,created_at,updated_at) VALUES (?1,?2,?3,?4,1,?5,?6,?7,?8,?8)",
        params![id, title, body.workspace_id, body.bot_id, body.workspace_root, body.provider_id, body.model_id, now],
    )
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({
        "id": id,
        "title": title,
        "workspace_root": body.workspace_root,
        "provider_id": body.provider_id,
        "model_id": body.model_id,
        "created_at": now,
        "message_count": 0,
        "reused": false,
    })))
}

#[derive(Deserialize)]
struct UpdateConvMetaBody {
    workspace_root: Option<Option<String>>,
    provider_id: Option<String>,
    model_id: Option<String>,
    bot_id: Option<String>,
    title: Option<String>,
    archived: Option<bool>,
}

async fn update_conversation_meta(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<UpdateConvMetaBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let now = Utc::now().to_rfc3339();
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute(
        "INSERT OR IGNORE INTO conversations(id,title,bot_version,created_at,updated_at) VALUES (?1,'New Chat',1,?2,?2)",
        params![id, now],
    )
    .map_err(|e| err_resp(e.into()))?;
    if let Some(ws) = body.workspace_root {
        let ws_param = ws.as_deref().map(str::trim).filter(|s| !s.is_empty());
        conn.execute(
            "UPDATE conversations SET workspace_root = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, ws_param, now],
        )
        .map_err(|e| err_resp(e.into()))?;
        state.runs.rotate_conv_scope_nonce(&id);
    }
    if let Some(pid) = body.provider_id {
        conn.execute(
            "UPDATE conversations SET provider_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, pid, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(mid) = body.model_id {
        conn.execute(
            "UPDATE conversations SET model_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, mid, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(bid) = body.bot_id {
        conn.execute(
            "UPDATE conversations SET bot_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, bid, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(t) = body.title {
        conn.execute(
            "UPDATE conversations SET title = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, t.trim(), now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if let Some(archived) = body.archived {
        let arch_val: Option<&str> = if archived { Some(&now) } else { None };
        conn.execute(
            "UPDATE conversations SET archived_at = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, arch_val, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn delete_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let _ = conn.execute("DELETE FROM runs WHERE conversation_id = ?1", params![id]);
    let _ = conn.execute("DELETE FROM compaction_checkpoints WHERE conversation_id = ?1", params![id]);
    conn.execute("DELETE FROM conversations WHERE id = ?1", params![id])
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "deleted_id": id })))
}

fn load_conversation_messages_vec(conn: &rusqlite::Connection, conv_id: &str) -> Result<Vec<Value>, rusqlite::Error> {
    let mut stmt = conn.prepare(
        "SELECT id, role, content, reasoning_summary, attachments_json, usage_json, bot_id, bot_name, worker_reports_json, citations_json, generated_images_json, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC",
    )?;
    let rows = stmt.query_map(params![conv_id], |r| {
        Ok(json!({
            "id": r.get::<_, String>(0)?,
            "role": r.get::<_, String>(1)?,
            "content": r.get::<_, String>(2)?,
            "reasoning_summary": r.get::<_, Option<String>>(3)?,
            "attachments": serde_json::from_str::<Value>(&r.get::<_, String>(4)?).unwrap_or(json!([])),
            "usage": r.get::<_, Option<String>>(5)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
            "bot_id": r.get::<_, Option<String>>(6)?,
            "bot_name": r.get::<_, Option<String>>(7)?,
            "worker_reports": r.get::<_, Option<String>>(8)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(json!([])),
            "citations": r.get::<_, Option<String>>(9)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(json!([])),
            "generated_images": r.get::<_, Option<String>>(10)?.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(json!([])),
            "created_at": r.get::<_, String>(11)?,
        }))
    })?;
    Ok(rows.filter_map(|x| x.ok()).collect())
}

fn query_pending_approval_for_run(conn: &rusqlite::Connection, run_id: &str) -> Option<Value> {
    let payload_str: String = conn
        .query_row(
            "SELECT payload_json FROM approvals WHERE run_id = ?1 AND decision = 'pending' ORDER BY rowid DESC LIMIT 1",
            params![run_id],
            |r| r.get(0),
        )
        .ok()?;
    serde_json::from_str::<Value>(&payload_str).ok()
}

async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let msgs = load_conversation_messages_vec(&conn, &id).map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "messages": msgs })))
}

async fn list_conversation_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, status, last_seq, partial_response, error_message, started_at, ended_at FROM runs WHERE conversation_id = ?1 ORDER BY started_at DESC, rowid DESC LIMIT 50",
        )
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map(params![id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, String>(9)?,
                r.get::<_, i64>(10)?,
                r.get::<_, String>(11)?,
                r.get::<_, Option<String>>(12)?,
                r.get::<_, String>(13)?,
                r.get::<_, Option<String>>(14)?,
            ))
        })
        .map_err(|e| err_resp(e.into()))?;
    let collected: Vec<_> = rows.filter_map(|x| x.ok()).collect();
    let runs: Vec<Value> = collected
        .into_iter()
        .map(|(rid, cid, ws, bid, bver, emode, pprof, pid, mid, st, lseq, presp, emsg, sat, eat)| {
            let pending_approval = query_pending_approval_for_run(&conn, &rid);
            let pending_choice = state.runs.pending_choice_for_run(&rid);
            let cloud_info: Option<(String, String, Option<String>, i64)> = conn
                .query_row(
                    "SELECT cloud_run_id, status, error_message, last_synced_seq FROM cloud_run_links WHERE local_run_id = ?1 LIMIT 1",
                    params![rid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .ok();
            let sanitized_err = emsg.as_deref().map(|s| crate::providers::summarize_html_or_http_error(None, s));
            json!({
                "id": rid,
                "conversation_id": cid,
                "workspace_root": ws,
                "bot_id": bid,
                "bot_version": bver,
                "execution_mode": emode,
                "permission_profile": pprof,
                "provider_id": pid,
                "model_id": mid,
                "status": st,
                "last_seq": lseq,
                "partial_response": presp,
                "error_message": sanitized_err,
                "started_at": sat,
                "ended_at": eat,
                "pending_approval": pending_approval,
                "pending_choice": pending_choice,
                "cloud_run_id": cloud_info.as_ref().map(|c| c.0.clone()),
                "cloud_status": cloud_info.as_ref().map(|c| c.1.clone()),
                "cloud_error": cloud_info.as_ref().and_then(|c| c.2.clone()),
                "cloud_synced_seq": cloud_info.as_ref().map(|c| c.3),
            })
        })
        .collect();
    Ok(Json(json!({ "runs": runs })))
}

#[derive(Deserialize)]
struct ContextBreakdownBody {
    model_id: String,
    context_limit: Option<u64>,
    reserved_output_tokens: Option<u64>,
    system_prompt: String,
    conversation_text: String,
    skill_metadata_text: String,
    tool_schemas_text: String,
    attachments_text: String,
    tool_results_text: String,
    workspace_root: Option<String>,
    rules_text: Option<String>,
}

async fn context_breakdown(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ContextBreakdownBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let loaded_rules = if let Some(rt) = b.rules_text {
        rt
    } else {
        load_workspace_rules_markdown(b.workspace_root.as_deref())
            .map(|(_, content)| content)
            .unwrap_or_default()
    };
    let breakdown = compute_context_breakdown_with_rules(
        &b.model_id,
        b.context_limit,
        b.reserved_output_tokens.unwrap_or(8000),
        &b.system_prompt,
        &loaded_rules,
        &b.conversation_text,
        &b.skill_metadata_text,
        &b.tool_schemas_text,
        &b.attachments_text,
        &b.tool_results_text,
        None,
    );
    Ok(Json(json!({ "breakdown": breakdown })))
}

#[derive(Deserialize)]
struct CompactBody {
    conversation_id: String,
    #[serde(default)]
    turns: Vec<CompactableTurn>,
    #[serde(default)]
    changed_files: Vec<String>,
    last_test: Option<String>,
}

async fn compact_conv(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut b): Json<CompactBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if b.turns.is_empty() {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let mut stmt = conn
            .prepare("SELECT id, role, content FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")
            .map_err(|e| err_resp(e.into()))?;
        b.turns = stmt
            .query_map(params![b.conversation_id], |r| {
                Ok(CompactableTurn {
                    id: r.get(0)?,
                    role: r.get(1)?,
                    content: r.get(2)?,
                    tool_call_id: None,
                    has_pending_tool_call: false,
                })
            })
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .collect();
        if b.changed_files.is_empty() {
            if let Ok(mut art_stmt) = conn.prepare(
                "SELECT DISTINCT file_path FROM artifacts WHERE conversation_id = ?1 AND file_path IS NOT NULL ORDER BY created_at DESC LIMIT 20",
            ) {
                if let Ok(rows) = art_stmt.query_map(params![b.conversation_id], |r| r.get::<_, String>(0)) {
                    b.changed_files = rows.filter_map(|x| x.ok()).collect();
                }
            }
        }
    }
    let res = compact_conversation(&state.db, &b.conversation_id, &b.turns, b.changed_files, b.last_test)
        .map_err(err_resp)?;
    Ok(Json(json!({ "compaction": res })))
}

#[derive(Deserialize)]
struct ApiStartRunBody {
    conversation_id: String,
    workspace_root: Option<String>,
    bot_id: String,
    execution_mode: ExecutionMode,
    permission_profile: PermissionProfile,
    provider_id: String,
    model_id: String,
    user_prompt: String,
    max_cost_usd: Option<f64>,
    max_steps: Option<usize>,
    #[serde(default)]
    attachments: Vec<AttachmentInput>,
    async_mode: Option<bool>,
    temperature: Option<f32>,
    max_tokens: Option<u32>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    goal_mode: bool,
    #[serde(default)]
    boost_mode: bool,
    #[serde(default)]
    teamwork_mode: bool,
    #[serde(default)]
    swarm_mode: bool,
    #[serde(default)]
    browser_mode: bool,
    #[serde(default)]
    computer_mode: bool,
    #[serde(default)]
    council_mode: bool,
    #[serde(default)]
    nightshift_mode: bool,
    #[serde(default)]
    image_mode: bool,
    #[serde(default)]
    browser_profile_id: Option<String>,
    #[serde(default)]
    auto_verify: Option<bool>,
    #[serde(default)]
    queue_if_busy: Option<bool>,
    #[serde(default)]
    isolate_worktree: bool,
    #[serde(default)]
    worktree_path: Option<String>,
    #[serde(default)]
    cloud_mode: bool,
    #[serde(default)]
    idempotency_key: Option<String>,
}

fn query_conversation_summary(conn: &rusqlite::Connection, conv_id: &str) -> anyhow::Result<Value> {
    conn.query_row(
        "SELECT id, title, workspace_id, bot_id, bot_version, workspace_root, provider_id, model_id, archived_at, created_at, updated_at,
                (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = conversations.id) AS message_count
         FROM conversations WHERE id = ?1 LIMIT 1",
        params![conv_id],
        |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "title": r.get::<_, String>(1)?,
                "workspace_id": r.get::<_, Option<String>>(2)?,
                "bot_id": r.get::<_, Option<String>>(3)?,
                "bot_version": r.get::<_, Option<i64>>(4)?,
                "workspace_root": r.get::<_, Option<String>>(5)?,
                "provider_id": r.get::<_, Option<String>>(6)?,
                "model_id": r.get::<_, Option<String>>(7)?,
                "archived_at": r.get::<_, Option<String>>(8)?,
                "created_at": r.get::<_, String>(9)?,
                "updated_at": r.get::<_, String>(10)?,
                "message_count": r.get::<_, i64>(11)?,
            }))
        },
    )
    .map_err(Into::into)
}

struct ActiveConvGuard {
    runs: Arc<RunManager>,
    conv_id: String,
    run_id: String,
    armed: bool,
}

impl ActiveConvGuard {
    fn new(runs: Arc<RunManager>, conv_id: String, run_id: String) -> Self {
        Self {
            runs,
            conv_id,
            run_id,
            armed: true,
        }
    }

    fn update_run_id(&mut self, next_id: String) {
        self.run_id = next_id;
    }

    fn disarm(mut self) {
        self.armed = false;
    }

    fn finish(mut self) {
        self.armed = false;
        if let Some(next_item) = self.runs.pop_next_queued(&self.conv_id, &self.run_id) {
            let runs_bg = self.runs.clone();
            let cid_bg = self.conv_id.clone();
            tokio::spawn(pump_conversation_queue(
                runs_bg,
                cid_bg,
                next_item.run_id,
                next_item.req,
            ));
        }
    }
}

impl Drop for ActiveConvGuard {
    fn drop(&mut self) {
        if self.armed {
            self.armed = false;
            if let Some(next_item) = self.runs.pop_next_queued(&self.conv_id, &self.run_id) {
                let runs_bg = self.runs.clone();
                let cid_bg = self.conv_id.clone();
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(pump_conversation_queue(
                        runs_bg,
                        cid_bg,
                        next_item.run_id,
                        next_item.req,
                    ));
                }
            }
        }
    }
}

async fn pump_conversation_queue(
    runs: Arc<RunManager>,
    conv_id: String,
    initial_run_id: String,
    initial_req: StartRunRequest,
) {
    let mut claim_guard = ActiveConvGuard::new(runs.clone(), conv_id.clone(), initial_run_id.clone());
    let mut current = Some((initial_run_id, initial_req));
    while let Some((cur_id, cur_req)) = current {
        claim_guard.update_run_id(cur_id.clone());
        let pre_canceled = runs
            .db
            .conn
            .lock()
            .ok()
            .and_then(|c| {
                c.query_row(
                    "SELECT status FROM runs WHERE id = ?1 LIMIT 1",
                    params![cur_id],
                    |r| r.get::<_, String>(0),
                )
                .ok()
            })
            .as_deref()
            == Some("canceled");
        if !pre_canceled {
            let permit = runs.run_semaphore.clone().acquire_owned().await.ok();
            let still_canceled = runs
                .db
                .conn
                .lock()
                .ok()
                .and_then(|c| {
                    c.query_row(
                        "SELECT status FROM runs WHERE id = ?1 LIMIT 1",
                        params![cur_id],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                })
                .as_deref()
                == Some("canceled");
            if !still_canceled {
                let runs_inner = runs.clone();
                let id_inner = cur_id.clone();
                let join_res = tokio::spawn(async move {
                    runs_inner.run_prompt_with_id(id_inner, cur_req).await
                })
                .await;
                match join_res {
                    Ok(Ok(_)) => {}
                    Ok(Err(err)) => {
                        let err_str = err.to_string();
                        let mut should_emit = false;
                        if let Ok(conn) = runs.db.conn.lock() {
                            let end = Utc::now().to_rfc3339();
                            if let Ok(changed) = conn.execute(
                                "UPDATE runs SET status='failed', error_message=?2, ended_at=?3 WHERE id=?1 AND status IN ('running', 'queued', 'retrying', 'waiting_approval', 'waiting_handover', 'waiting_choice')",
                                params![cur_id, err_str, end],
                            ) {
                                should_emit = changed > 0;
                            }
                        }
                        if should_emit {
                            let _ = runs.emit_event(&cur_id, "run_failed", None, None, &err_str, None, json!({}));
                        }
                    }
                    Err(join_err) => {
                        let err_str = format!("Run execution panicked or aborted: {join_err}");
                        if let Ok(conn) = runs.db.conn.lock() {
                            let end = Utc::now().to_rfc3339();
                            let _ = conn.execute(
                                "UPDATE runs SET status='failed', error_message=?2, ended_at=?3 WHERE id=?1 AND status IN ('running', 'queued', 'retrying', 'waiting_approval', 'waiting_handover', 'waiting_choice')",
                                params![cur_id, err_str, end],
                            );
                        }
                        let _ = runs.emit_event(&cur_id, "run_failed", None, None, &err_str, None, json!({}));
                    }
                }
            }
            drop(permit);
        }
        current = runs
            .pop_next_queued(&conv_id, &cur_id)
            .map(|item: QueuedRunItem| (item.run_id, item.req));
    }
    claim_guard.disarm();
}

async fn run_bypassed_async(
    runs: Arc<RunManager>,
    run_id: String,
    req: StartRunRequest,
) {
    let permit = runs.run_semaphore.clone().acquire_owned().await.ok();
    let runs_inner = runs.clone();
    let id_inner = run_id.clone();
    let join_res = tokio::spawn(async move {
        runs_inner.run_prompt_with_id(id_inner, req).await
    })
    .await;
    match join_res {
        Ok(Ok(_)) => {}
        Ok(Err(err)) => {
            let err_str = err.to_string();
            let mut should_emit = false;
            if let Ok(conn) = runs.db.conn.lock() {
                let end = Utc::now().to_rfc3339();
                if let Ok(changed) = conn.execute(
                    "UPDATE runs SET status='failed', error_message=?2, ended_at=?3 WHERE id=?1 AND status IN ('running', 'queued', 'retrying', 'waiting_approval', 'waiting_handover', 'waiting_choice')",
                    params![run_id, err_str, end],
                ) {
                    should_emit = changed > 0;
                }
            }
            if should_emit {
                let _ = runs.emit_event(&run_id, "run_failed", None, None, &err_str, None, json!({}));
            }
        }
        Err(join_err) => {
            let err_str = format!("Run execution panicked or aborted: {join_err}");
            if let Ok(conn) = runs.db.conn.lock() {
                let end = Utc::now().to_rfc3339();
                let _ = conn.execute(
                    "UPDATE runs SET status='failed', error_message=?2, ended_at=?3 WHERE id=?1 AND status IN ('running', 'queued', 'retrying', 'waiting_approval', 'waiting_handover', 'waiting_choice')",
                    params![run_id, err_str, end],
                );
            }
            let _ = runs.emit_event(&run_id, "run_failed", None, None, &err_str, None, json!({}));
        }
    }
    drop(permit);
}

async fn start_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ApiStartRunBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let idempotency_key = body
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 160)
        .map(String::from);
    if let Some(ref idem_key) = idempotency_key {
        let existing: Option<(String, String, String)> = state.db.conn.lock().ok().and_then(|conn| {
            conn.query_row(
                "SELECT id, conversation_id, status FROM runs WHERE idempotency_key = ?1 LIMIT 1",
                params![idem_key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok()
        });
        if let Some((existing_run_id, existing_conv_id, existing_status)) = existing {
            let conv_summary = state
                .db
                .conn
                .lock()
                .ok()
                .and_then(|conn| query_conversation_summary(&conn, &existing_conv_id).ok())
                .unwrap_or(Value::Null);
            return Ok(Json(json!({
                "run_id": existing_run_id,
                "conversation_id": existing_conv_id,
                "status": existing_status,
                "deduplicated": true,
                "queued": existing_status == "queued",
                "conversation": conv_summary,
            })));
        }
    }

    let is_slash_learn = has_slash_cmd(&body.user_prompt, "/learn");
    if body.provider_id == "gemini_studio" && !is_slash_learn {
        let auth_st = state.google_auth.get_status(&state.db).map_err(err_resp)?;
        let has_tokens = has_cloud_or_google_auth(&state.db);
        let has_local_override = load_provider_key(&state.db, "gemini_studio")
            .ok()
            .flatten()
            .is_some();
        if !auth_st.signed_in && !has_tokens && !has_local_override {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({
                    "error": "Please sign in with Google before using Gemini 4 models.",
                    "code": "google_auth_required"
                })),
            ));
        }
    }
    if let Some(ref eff) = body.reasoning_effort {
        if !eff.trim().is_empty() && !crate::models::is_valid_reasoning_effort(eff) {
            return Err(err_resp(anyhow::anyhow!(
                "Invalid reasoning_effort '{}': expected off|low|medium|high|xhigh|max|adaptive",
                eff
            )));
        }
    }

    let mut created_worktree = if body.isolate_worktree {
        let ws_raw = body
            .workspace_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                err_resp(anyhow::anyhow!(
                    "workspace_root is required when isolate_worktree is true"
                ))
            })?;
        let wt = crate::worktree::ensure_worktree_for_conversation(
            &state.db,
            Path::new(ws_raw),
            Some(&body.conversation_id),
        )
        .map_err(|e| match e {
            crate::worktree::WorktreeError::NotFound(m) => (StatusCode::NOT_FOUND, Json(json!({ "error": m }))),
            crate::worktree::WorktreeError::Conflict(m) => (StatusCode::CONFLICT, Json(json!({ "error": m }))),
            crate::worktree::WorktreeError::BadRequest(m) => (StatusCode::BAD_REQUEST, Json(json!({ "error": m }))),
            crate::worktree::WorktreeError::Internal(m) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": m }))),
        })?;
        Some(wt)
    } else {
        None
    };
    let effective_worktree_path = created_worktree
        .as_ref()
        .map(|w| w.worktree_path.clone())
        .or_else(|| {
            body.worktree_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        });

    let fallback_nonce = state.scope_nonce.lock().unwrap().clone();
    let nonce = state
        .runs
        .scope_nonce_for_conv(&body.conversation_id, &fallback_nonce);
    let default_steps = if body.goal_mode {
        96
    } else if body.swarm_mode || body.teamwork_mode || body.nightshift_mode {
        48
    } else if body.boost_mode || body.computer_mode || body.council_mode {
        28
    } else {
        24
    };
    let cloud_mode = body.cloud_mode;
    let is_async = body.async_mode.unwrap_or(false) || cloud_mode;
    let run_id = format!("run_{}", uuid::Uuid::new_v4().simple());
    let user_msg_id = format!("msg_{}", uuid::Uuid::new_v4().simple());
    let att_meta = build_attachments_meta(&body.attachments);

    let mut req = StartRunRequest {
        conversation_id: body.conversation_id,
        workspace_root: body.workspace_root,
        bot_id: body.bot_id,
        execution_mode: body.execution_mode,
        permission_profile: body.permission_profile,
        provider_id: body.provider_id,
        model_id: body.model_id,
        user_prompt: body.user_prompt,
        max_cost_usd: body.max_cost_usd,
        max_steps: Some(body.max_steps.unwrap_or(default_steps)),
        scope_nonce: nonce,
        explicit_external_grant: None,
        attachments: body.attachments,
        temperature: body.temperature,
        max_tokens: body.max_tokens,
        reasoning_effort: body.reasoning_effort,
        goal_mode: body.goal_mode,
        boost_mode: body.boost_mode,
        teamwork_mode: body.teamwork_mode,
        swarm_mode: body.swarm_mode,
        browser_mode: body.browser_mode,
        computer_mode: body.computer_mode,
        council_mode: body.council_mode,
        nightshift_mode: body.nightshift_mode,
        image_mode: body.image_mode,
        existing_user_msg_id: Some(user_msg_id.clone()),
        browser_profile_id: body.browser_profile_id,
        auto_verify: body.auto_verify,
        queue_if_busy: body.queue_if_busy,
        isolate_worktree: body.isolate_worktree,
        worktree_path: effective_worktree_path,
        cloud_mode,
    };

    let queue_if_busy = req.queue_if_busy.unwrap_or(true);
    let (queue_pos_opt, owns_conv_slot) = if cloud_mode {
        (None, false)
    } else {
        state
            .runs
            .try_claim_or_enqueue_with_policy(&req.conversation_id, &run_id, req.clone(), queue_if_busy)
    };
    let mut claim_guard = if queue_pos_opt.is_none() && owns_conv_slot {
        Some(ActiveConvGuard::new(
            state.runs.clone(),
            req.conversation_id.clone(),
            run_id.clone(),
        ))
    } else {
        None
    };

    let now = Utc::now().to_rfc3339();
    let (conv_summary, user_msg_json) = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let resolved_bot_id: String = conn
            .query_row(
                "SELECT id FROM bots WHERE id = ?1 OR slug = ?1 OR LOWER(name) = LOWER(?1) LIMIT 1",
                params![req.bot_id],
                |r| r.get(0),
            )
            .unwrap_or_else(|_| req.bot_id.clone());

        let auto_title_raw: String = req
            .user_prompt
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(60)
            .collect();
        let auto_title = if !auto_title_raw.is_empty() {
            auto_title_raw
        } else if let Some(first_att) = req.attachments.first() {
            format!("File: {}", first_att.name).chars().take(60).collect()
        } else {
            String::new()
        };
        let initial_title = if auto_title.is_empty() {
            "New Chat".to_string()
        } else {
            auto_title.clone()
        };

        conn.execute(
            "INSERT OR IGNORE INTO conversations(id, title, bot_id, bot_version, workspace_root, provider_id, model_id, created_at, updated_at) VALUES (?1,?2,?3,1,?4,?5,?6,?7,?7)",
            params![
                req.conversation_id,
                initial_title,
                resolved_bot_id,
                req.workspace_root,
                req.provider_id,
                req.model_id,
                now
            ],
        )
        .map_err(|e| err_resp(e.into()))?;

        conn.execute(
            "UPDATE conversations
             SET title = CASE WHEN (LOWER(TRIM(title)) = 'new chat' OR TRIM(title) = '') AND ?6 != '' THEN ?6 ELSE title END,
                 workspace_root = COALESCE(?2, workspace_root),
                 bot_id = ?7,
                 provider_id = ?3,
                 model_id = ?4,
                 updated_at = ?5
             WHERE id = ?1",
            params![
                req.conversation_id,
                req.workspace_root,
                req.provider_id,
                req.model_id,
                now,
                auto_title,
                resolved_bot_id
            ],
        )
        .map_err(|e| err_resp(e.into()))?;

        let att_json_str = serde_json::to_string(&att_meta).map_err(|e| err_resp(e.into()))?;
        conn.execute(
            "INSERT INTO messages(id, conversation_id, role, content, attachments_json, created_at) VALUES (?1,?2,'user',?3,?4,?5)",
            params![
                user_msg_id,
                req.conversation_id,
                req.user_prompt,
                att_json_str,
                now
            ],
        )
        .map_err(|e| err_resp(e.into()))?;

        if is_async || queue_pos_opt.is_some() {
            let init_status = if queue_pos_opt.is_some() { "queued" } else { "running" };
            conn.execute(
                "INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, idempotency_key, started_at)
                 VALUES (?1,?2,?3,?4,1,?5,?6,?7,?8,?9,'Verify with evidence',?10,?11,?12,?13,?14)",
                params![
                    run_id,
                    req.conversation_id,
                    req.workspace_root,
                    resolved_bot_id,
                    serde_json::to_string(&req.execution_mode).unwrap().trim_matches('"'),
                    serde_json::to_string(&req.permission_profile).unwrap().trim_matches('"'),
                    req.provider_id,
                    req.model_id,
                    req.user_prompt,
                    req.max_cost_usd,
                    req.max_steps.unwrap_or(10) as i64,
                    init_status,
                    idempotency_key,
                    now
                ],
            )
            .map_err(|e| err_resp(e.into()))?;
        } else if let Some(ref idem_key) = idempotency_key {
            conn.execute(
                "INSERT OR IGNORE INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, idempotency_key, started_at)
                 VALUES (?1,?2,?3,?4,1,?5,?6,?7,?8,?9,'Verify with evidence',?10,?11,'running',?12,?13)",
                params![
                    run_id,
                    req.conversation_id,
                    req.workspace_root,
                    resolved_bot_id,
                    serde_json::to_string(&req.execution_mode).unwrap().trim_matches('"'),
                    serde_json::to_string(&req.permission_profile).unwrap().trim_matches('"'),
                    req.provider_id,
                    req.model_id,
                    req.user_prompt,
                    req.max_cost_usd,
                    req.max_steps.unwrap_or(10) as i64,
                    idem_key,
                    now
                ],
            )
            .map_err(|e| err_resp(e.into()))?;
        }

        let conv_summary = query_conversation_summary(&conn, &req.conversation_id).map_err(err_resp)?;
        let msg_json = json!({
            "id": user_msg_id,
            "conversation_id": req.conversation_id,
            "role": "user",
            "content": req.user_prompt,
            "attachments": att_meta,
            "created_at": now,
        });
        (conv_summary, msg_json)
    };
    if let Some(ref mut wt) = created_worktree {
        crate::worktree::set_worktree_run_id(&state.db, &wt.id, &run_id);
        wt.run_id = Some(run_id.clone());
    }

    if let Some(pos) = queue_pos_opt {
        let conv_id = req.conversation_id.clone();
        let _ = state.runs.emit_event(
            &run_id,
            "run_queued",
            Some("Gemini"),
            None,
            &format!("Queued behind active conversation run (position {pos})"),
            None,
            json!({ "position": pos, "conversation_id": conv_id }),
        );
        return Ok(Json(json!({
            "run_id": run_id,
            "status": "queued",
            "queued": true,
            "queue_position": pos,
            "conversation_id": conv_id,
            "conversation": conv_summary,
            "user_message": user_msg_json,
            "worktree": created_worktree,
        })));
    }

    if cloud_mode {
        let conv_id = req.conversation_id.clone();
        let (resolved_bot_id, resolved_bot_name) = {
            let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
            let pair: (String, String) = conn
                .query_row(
                    "SELECT id, name FROM bots WHERE id = ?1 OR slug = ?1 OR LOWER(name) = LOWER(?1) LIMIT 1",
                    params![req.bot_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap_or_else(|_| (req.bot_id.clone(), "Gemini".to_string()));
            pair
        };
        let exec_mode_str = serde_json::to_string(&req.execution_mode)
            .unwrap_or_else(|_| "\"execute\"".to_string())
            .trim_matches('"')
            .to_string();
        let perm_profile_str = serde_json::to_string(&req.permission_profile)
            .unwrap_or_else(|_| "\"auto_approve\"".to_string())
            .trim_matches('"')
            .to_string();
        let compressed_images: Vec<Value> = req
            .attachments
            .iter()
            .filter_map(|att| {
                let (mime, url) = crate::cloud_sync::compress_data_url_for_cloud(&att.content)?;
                Some(json!({ "path": att.name, "mime_type": mime, "data_url": url }))
            })
            .collect();
        let _ = crate::cloud_sync::start_cloud_run_from_local(
            state.db.clone(),
            state.runs.clone(),
            crate::cloud_sync::StartCloudRunArgs {
                local_run_id: run_id.clone(),
                conversation_id: conv_id.clone(),
                workspace_root: req.workspace_root.clone(),
                bot_id: Some(resolved_bot_id),
                bot_name: resolved_bot_name,
                execution_mode: exec_mode_str,
                permission_profile: perm_profile_str,
                model_id: req.model_id.clone(),
                reasoning_effort: req.reasoning_effort.clone(),
                temperature: req.temperature,
                user_prompt: req.user_prompt.clone(),
                image_mode: req.image_mode,
                goal_mode: req.goal_mode,
                boost_mode: req.boost_mode,
                teamwork_mode: req.teamwork_mode,
                swarm_mode: req.swarm_mode,
                council_mode: req.council_mode,
                handoff_from_local: false,
                partial_assistant_text: None,
                attached_images: compressed_images,
            },
        );
        return Ok(Json(json!({
            "run_id": run_id,
            "status": "running",
            "cloud_mode": true,
            "queued": false,
            "conversation_id": conv_id,
            "conversation": conv_summary,
            "user_message": user_msg_json,
            "worktree": created_worktree,
        })));
    }

    if is_async {
        let conv_id = req.conversation_id.clone();
        let runs = state.runs.clone();
        let spawn_id = run_id.clone();
        if let Some(g) = claim_guard.take() {
            g.disarm();
        }
        if owns_conv_slot {
            tokio::spawn(pump_conversation_queue(runs, conv_id.clone(), spawn_id, req));
        } else {
            tokio::spawn(run_bypassed_async(runs, spawn_id, req));
        }
        return Ok(Json(json!({
            "run_id": run_id,
            "status": "running",
            "queued": false,
            "conversation_id": conv_id,
            "conversation": conv_summary,
            "user_message": user_msg_json,
            "worktree": created_worktree,
        })));
    }

    let conv_id = req.conversation_id.clone();
    req.existing_user_msg_id = Some(user_msg_id);
    let permit = state
        .runs
        .run_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|e| err_resp(e.into()))?;
    let sync_res = state.runs.run_prompt_with_id(run_id.clone(), req).await;
    drop(permit);
    if let Some(g) = claim_guard.take() {
        g.finish();
    }
    let mut out = sync_res.map_err(err_resp)?;
    let latest_conv = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        query_conversation_summary(&conn, &conv_id).unwrap_or(conv_summary)
    };
    if let Some(obj) = out.as_object_mut() {
        obj.insert("conversation_id".into(), json!(conv_id));
        obj.insert("conversation".into(), latest_conv);
        obj.insert("user_message".into(), user_msg_json);
        if let Some(ref wt) = created_worktree {
            obj.insert("worktree".into(), json!(wt));
        }
    }
    Ok(Json(out))
}

#[derive(Deserialize)]
struct UpdateRunPolicyBody {
    execution_mode: Option<ExecutionMode>,
    permission_profile: Option<PermissionProfile>,
}

async fn update_run_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<UpdateRunPolicyBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (next_mode, next_perm) = state
        .runs
        .update_run_policy(&id, body.execution_mode, body.permission_profile)
        .map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "execution_mode": next_mode,
        "permission_profile": next_perm,
    })))
}

async fn get_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let pending_choice = state.runs.pending_choice_for_run(&id);
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let pending_approval = query_pending_approval_for_run(&conn, &id);
    let run = conn
        .query_row(
            "SELECT id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, status, last_seq, partial_response, error_message, started_at, ended_at FROM runs WHERE id = ?1",
            params![id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "conversation_id": r.get::<_, String>(1)?,
                    "workspace_root": r.get::<_, Option<String>>(2)?,
                    "bot_id": r.get::<_, String>(3)?,
                    "bot_version": r.get::<_, i64>(4)?,
                    "execution_mode": r.get::<_, String>(5)?,
                    "permission_profile": r.get::<_, String>(6)?,
                    "provider_id": r.get::<_, String>(7)?,
                    "model_id": r.get::<_, String>(8)?,
                    "status": r.get::<_, String>(9)?,
                    "last_seq": r.get::<_, i64>(10)?,
                    "partial_response": r.get::<_, String>(11)?,
                    "error_message": r.get::<_, Option<String>>(12)?,
                    "started_at": r.get::<_, String>(13)?,
                    "ended_at": r.get::<_, Option<String>>(14)?,
                    "pending_approval": pending_approval,
                    "pending_choice": pending_choice,
                }))
            },
        )
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({
        "run": run,
        "pending_approval": pending_approval,
        "pending_choice": pending_choice,
    })))
}

async fn get_run_events_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;

    let (mut partial_response, status_str, bot_id, model_id, last_seq, error_message): (
        String,
        String,
        String,
        String,
        i64,
        Option<String>,
    ) = conn
        .query_row(
            "SELECT COALESCE(partial_response, ''), status, bot_id, model_id, last_seq, error_message FROM runs WHERE id = ?1 LIMIT 1",
            params![run_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .map_err(|e| err_resp(e.into()))?;

    let cloud_link: Option<Value> = conn
        .query_row(
            "SELECT cloud_run_id, status, last_synced_seq, error_message, pending_patches_json FROM cloud_run_links WHERE local_run_id = ?1 LIMIT 1",
            params![run_id],
            |r| {
                let pjson: String = r.get(4)?;
                let patches: Value = serde_json::from_str(&pjson).unwrap_or_else(|_| json!([]));
                Ok(json!({
                    "cloud_run_id": r.get::<_, String>(0)?,
                    "status": r.get::<_, String>(1)?,
                    "last_synced_seq": r.get::<_, i64>(2)?,
                    "error_message": r.get::<_, Option<String>>(3)?,
                    "pending_patches": patches,
                }))
            },
        )
        .ok();

    let max_event_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) FROM run_events WHERE run_id = ?1",
            params![run_id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let max_local_seq = max_event_seq.max(last_seq);

    let mut stmt = conn
        .prepare(
            "SELECT run_id, seq, timestamp, kind, agent_id, tool_call_id, summary, artifact_id, payload_json
             FROM run_events
             WHERE run_id = ?1
               AND kind NOT IN ('token_delta', 'reasoning_delta', 'action_frame', 'tool_output_delta')
             ORDER BY seq DESC
             LIMIT 250",
        )
        .map_err(|e| err_resp(e.into()))?;
    let rows = stmt
        .query_map(params![run_id], |r| {
            let raw_kind: String = r.get(3)?;
            let norm_kind = match raw_kind.as_str() {
                "tool_call_started" => "tool_started".to_string(),
                "tool_call_completed" => "tool_completed".to_string(),
                "tool_call_failed" => "tool_failed".to_string(),
                _ => raw_kind,
            };
            let raw_summary: String = r.get(6)?;
            let clean_summary = if crate::providers::looks_like_html_document(&raw_summary) {
                crate::providers::summarize_html_or_http_error(None, &raw_summary)
            } else {
                raw_summary
            };
            let raw_payload: String = r.get(8)?;
            let mut payload: Value = serde_json::from_str(&raw_payload).unwrap_or_else(|_| json!({}));
            if let Some(obj) = payload.as_object_mut() {
                for field in ["error", "report", "output_preview"] {
                    if let Some(s) = obj.get(field).and_then(|v| v.as_str()).map(str::to_string) {
                        if crate::providers::looks_like_html_document(&s) {
                            obj.insert(
                                field.to_string(),
                                json!(crate::providers::summarize_html_or_http_error(None, &s)),
                            );
                        }
                    }
                }
            }
            Ok(RunEvent {
                run_id: r.get(0)?,
                seq: r.get(1)?,
                timestamp: r.get(2)?,
                kind: norm_kind,
                agent_id: r.get(4)?,
                tool_call_id: r.get(5)?,
                summary: clean_summary,
                artifact_id: r.get(7)?,
                payload,
            })
        })
        .map_err(|e| err_resp(e.into()))?;
    let mut events: Vec<RunEvent> = rows.filter_map(|x| x.ok()).collect();
    events.reverse();

    if let Some(live_partial) = state.runs.get_live_partial_text(&run_id) {
        if live_partial.len() > partial_response.len() {
            partial_response = live_partial;
        }
    }
    if partial_response.trim().is_empty() {
        if let Ok(mut tstmt) = conn.prepare(
            "SELECT payload_json FROM run_events WHERE run_id = ?1 AND kind = 'token_delta' ORDER BY seq ASC",
        ) {
            if let Ok(trows) = tstmt.query_map(params![run_id], |r| r.get::<_, String>(0)) {
                let mut acc = String::new();
                for ps in trows.flatten() {
                    if let Ok(v) = serde_json::from_str::<Value>(&ps) {
                        if let Some(d) = v.get("delta").and_then(|x| x.as_str()) {
                            acc.push_str(d);
                        }
                    }
                }
                if !acc.is_empty() {
                    partial_response = acc;
                }
            }
        }
    }

    let mut accumulated_reasoning = String::new();
    if let Ok(mut rstmt) = conn.prepare(
        "SELECT payload_json FROM run_events WHERE run_id = ?1 AND kind = 'reasoning_delta' ORDER BY seq ASC",
    ) {
        if let Ok(rrows) = rstmt.query_map(params![run_id], |r| r.get::<_, String>(0)) {
            for ps in rrows.flatten() {
                if let Ok(v) = serde_json::from_str::<Value>(&ps) {
                    if let Some(d) = v.get("delta").and_then(|x| x.as_str()) {
                        accumulated_reasoning.push_str(d);
                    }
                }
            }
        }
    }
    if accumulated_reasoning.chars().count() > 24_000 {
        accumulated_reasoning = accumulated_reasoning
            .chars()
            .rev()
            .take(24_000)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
    }

    Ok(Json(json!({
        "run_id": run_id,
        "status": status_str,
        "bot_id": bot_id,
        "model_id": model_id,
        "error_message": error_message.as_deref().map(|s| crate::providers::summarize_html_or_http_error(None, s)),
        "cloud_link": cloud_link,
        "max_local_seq": max_local_seq,
        "events": events,
        "accumulated_text": partial_response,
        "accumulated_reasoning": accumulated_reasoning,
    })))
}

#[derive(Deserialize)]
struct SubmitRunChoiceBody {
    choice_id: String,
    #[serde(default)]
    selected_ids: Vec<String>,
    #[serde(default)]
    custom_text: Option<String>,
    #[serde(default)]
    answers: Option<Vec<crate::models::BatchQuestionAnswer>>,
}

async fn api_submit_run_choice(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<SubmitRunChoiceBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let resolved = state
        .runs
        .resolve_user_choice_with_answers(
            &id,
            body.choice_id.trim(),
            body.selected_ids,
            body.custom_text,
            body.answers.unwrap_or_default(),
        )
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))))?;
    if !resolved {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Pending choice not found or already resolved" })),
        ));
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct EventsQuery {
    last_seq: Option<i64>,
    token: Option<String>,
}

async fn stream_run_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
    Query(q): Query<EventsQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, (StatusCode, Json<Value>)> {
    if let Some(expected) = &state.auth_token {
        let header_tok = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "));
        let query_tok = q.token.as_deref();
        if header_tok != Some(expected.as_str()) && query_tok != Some(expected.as_str()) {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Unauthorized SSE request (runtime token mismatch)" })),
            ));
        }
    }
    let after_seq = q.last_seq.unwrap_or(0);
    let mut rx = state.runs.event_bus.subscribe();
    let historical: Vec<RunEvent> = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let mut stmt = conn
            .prepare("SELECT run_id, seq, timestamp, kind, agent_id, tool_call_id, summary, artifact_id, payload_json FROM run_events WHERE run_id = ?1 AND seq > ?2 ORDER BY seq ASC")
            .map_err(|e| err_resp(e.into()))?;
        let mapped = stmt
            .query_map(params![run_id, after_seq], |r| {
                Ok(RunEvent {
                    run_id: r.get(0)?,
                    seq: r.get(1)?,
                    timestamp: r.get(2)?,
                    kind: r.get(3)?,
                    agent_id: r.get(4)?,
                    tool_call_id: r.get(5)?,
                    summary: r.get(6)?,
                    artifact_id: r.get(7)?,
                    payload: serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or(json!({})),
                })
            })
            .map_err(|e| err_resp(e.into()))?;
        let collected: Vec<RunEvent> = mapped.filter_map(|x| x.ok()).collect();
        collected
    };

    let db_catchup = state.db.clone();
    let run_id_stream = run_id.clone();
    let shutdown = state.runs.shutdown_notify.clone();
    let stream = async_stream::stream! {
        let mut high_seq = after_seq;
        for ev in historical {
            if ev.seq > high_seq {
                high_seq = ev.seq;
                if let Ok(data) = serde_json::to_string(&ev) {
                    yield Ok(Event::default().id(ev.seq.to_string()).data(data));
                }
            }
        }
        loop {
            let recv_res = tokio::select! {
                _ = shutdown.notified() => break,
                res = rx.recv() => res,
            };
            match recv_res {
                Ok(ev) if ev.run_id == run_id_stream && ev.seq > high_seq => {
                    high_seq = ev.seq;
                    if let Ok(data) = serde_json::to_string(&ev) {
                        yield Ok(Event::default().id(ev.seq.to_string()).data(data));
                    }
                }
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    let missed: Vec<RunEvent> = {
                        if let Ok(conn) = db_catchup.conn.lock() {
                            if let Ok(mut stmt) = conn.prepare(
                                "SELECT run_id, seq, timestamp, kind, agent_id, tool_call_id, summary, artifact_id, payload_json FROM run_events WHERE run_id = ?1 AND seq > ?2 ORDER BY seq ASC",
                            ) {
                                stmt.query_map(params![run_id_stream, high_seq], |r| {
                                    Ok(RunEvent {
                                        run_id: r.get(0)?,
                                        seq: r.get(1)?,
                                        timestamp: r.get(2)?,
                                        kind: r.get(3)?,
                                        agent_id: r.get(4)?,
                                        tool_call_id: r.get(5)?,
                                        summary: r.get(6)?,
                                        artifact_id: r.get(7)?,
                                        payload: serde_json::from_str(&r.get::<_, String>(8)?).unwrap_or(json!({})),
                                    })
                                })
                                .map(|rows| rows.filter_map(|x| x.ok()).collect())
                                .unwrap_or_default()
                            } else {
                                Vec::new()
                            }
                        } else {
                            Vec::new()
                        }
                    };
                    for ev in missed {
                        if ev.seq > high_seq {
                            high_seq = ev.seq;
                            if let Ok(data) = serde_json::to_string(&ev) {
                                yield Ok(Event::default().id(ev.seq.to_string()).data(data));
                            }
                        }
                    }
                }
            }
        }
    };

    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

async fn cancel_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let canceled = state.runs.cancel_run(&run_id).map_err(err_resp)?;
    let db_cancel = state.db.clone();
    let rid_cancel = run_id.clone();
    tokio::spawn(async move {
        crate::cloud_sync::cancel_cloud_run_best_effort(&db_cancel, &rid_cancel).await;
    });
    Ok(Json(json!({ "ok": true, "canceled_run_ids": canceled })))
}

#[derive(Deserialize)]
struct SteerRunBody {
    message: String,
    #[serde(default)]
    source: Option<String>,
}

async fn api_steer_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
    Json(body): Json<SteerRunBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let msg = body.message.trim().to_string();
    if msg.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Steering message cannot be empty" })),
        ));
    }
    let source = body.source.as_deref().unwrap_or("text");
    if state.runs.desktop.controls_desktop(&run_id) {
        let redirect = state.runs.desktop.enqueue_steer(msg, source, Some(run_id.clone()));
        return Ok(Json(json!({
            "ok": true, "run_id": run_id, "queued": true, "steer_pending": true,
            "steer_id": redirect.id
        })));
    }
    if !state.runs.push_steering_note(&run_id, msg.clone()) {
        match crate::cloud_sync::steer_cloud_run(
            &state.db,
            Some(&state.runs),
            &run_id,
            &msg,
        )
        .await
        {
            Ok(true) => {
                return Ok(Json(json!({
                    "ok": true,
                    "run_id": run_id,
                    "queued": true,
                    "steer_pending": true,
                    "steer_id": uuid::Uuid::new_v4().to_string(),
                    "cloud_run": true
                })));
            }
            Ok(false) => {
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "Run is not active for live steering" })),
                ));
            }
            Err(err) => {
                return Err((
                    StatusCode::BAD_GATEWAY,
                    Json(json!({ "error": format!("Cloud steering failed: {err}") })),
                ));
            }
        }
    }
    Ok(Json(json!({
        "ok": true,
        "run_id": run_id,
        "queued": true,
        "steer_pending": true,
        "steer_id": uuid::Uuid::new_v4().to_string(),
    })))
}

#[derive(Deserialize)]
struct DirectToolBody {
    bot_name: Option<String>,
    goal: Option<String>,
    workspace_root: String,
    execution_mode: ExecutionMode,
    permission_profile: PermissionProfile,
    tool_name: String,
    args: Value,
}

async fn run_direct_tool(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
    Json(body): Json<DirectToolBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let fallback_nonce = state.scope_nonce.lock().unwrap().clone();
    let conv_id_opt: Option<String> = state
        .db
        .conn
        .lock()
        .ok()
        .and_then(|conn| {
            conn.query_row(
                "SELECT conversation_id FROM runs WHERE id = ?1",
                params![run_id],
                |r| r.get(0),
            )
            .ok()
        });
    let nonce = match conv_id_opt {
        Some(ref cid) => state.runs.scope_nonce_for_conv(cid, &fallback_nonce),
        None => fallback_nonce,
    };
    if conv_id_opt.is_none() {
        if let Ok(conn) = state.db.conn.lock() {
            let now = Utc::now().to_rfc3339();
            let bot_id: String = conn
                .query_row("SELECT id FROM bots ORDER BY created_at ASC LIMIT 1", [], |r| r.get(0))
                .unwrap_or_else(|_| "bot_koordinator".to_string());
            let _ = conn.execute(
                "INSERT OR IGNORE INTO conversations(id, title, bot_id, bot_version, workspace_root, provider_id, model_id, created_at, updated_at)
                 VALUES ('conv_direct_tool', 'Direct Tool', ?1, 1, ?2, 'mock_oai', 'mock-coder', ?3, ?3)",
                params![bot_id, body.workspace_root, now],
            );
            let _ = conn.execute(
                "INSERT OR IGNORE INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_cost_usd, max_steps, status, started_at)
                 VALUES (?1, 'conv_direct_tool', ?2, ?3, 1, 'execute', 'full_access', 'mock_oai', 'mock-coder', ?4, 'Direct tool call', NULL, 1, 'running', ?5)",
                params![
                    run_id,
                    body.workspace_root,
                    bot_id,
                    body.goal.as_deref().unwrap_or("Direct workspace tool"),
                    now
                ],
            );
        }
    }
    let (_tx, rx) = watch::channel(false);
    let (res, pending) = state
        .runs
        .execute_tool_call_gated(
            &run_id,
            body.bot_name.as_deref().unwrap_or("Builder"),
            body.goal.as_deref().unwrap_or("Direct workspace tool"),
            Path::new(&body.workspace_root),
            &body.execution_mode,
            &body.permission_profile,
            &nonce,
            &body.tool_name,
            &body.args,
            rx,
        )
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "output": res, "pending_approval": pending })))
}

#[derive(Deserialize)]
struct DecideApprovalBody {
    approve: bool,
    approval_hash: String,
    workspace_root: String,
    #[serde(default)]
    decision_scope: Option<String>,
}

async fn decide_approval(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(approval_id): AxPath<String>,
    Json(body): Json<DecideApprovalBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let scope_norm = body
        .decision_scope
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let effective_approve = match scope_norm.as_str() {
        "allow_once" | "always_allow" => true,
        "deny" | "deny_always" => false,
        _ => body.approve,
    };
    let fallback_nonce = state.scope_nonce.lock().unwrap().clone();
    let conv_id_opt: Option<String> = state.db.conn.lock().ok().and_then(|conn| {
        conn.query_row(
            "SELECT r.conversation_id FROM approvals a JOIN runs r ON r.id = a.run_id WHERE a.id = ?1",
            params![approval_id],
            |r| r.get(0),
        )
        .ok()
    });
    let nonce = match conv_id_opt {
        Some(ref cid) => state.runs.scope_nonce_for_conv(cid, &fallback_nonce),
        None => fallback_nonce,
    };
    let resolved = resolve_approval(
        &state.db,
        &approval_id,
        effective_approve,
        &body.approval_hash,
        Path::new(&body.workspace_root),
        &nonce,
    )
    .map_err(err_resp)?;

    if resolved.approval_kind.as_deref() == Some("browser_profile_access") {
        if let Some(ref prof) = resolved.browser_profile {
            let canon_bot = browser_cdp::canonicalize_bot_id(
                &state.db,
                resolved
                    .bot_id
                    .as_deref()
                    .unwrap_or(browser_cdp::DEFAULT_BROWSER_BOT_ID),
            );
            if effective_approve {
                state
                    .runs
                    .browser_cdp
                    .allow_profile_for_bot_session(&canon_bot, &prof.id);
            } else {
                state
                    .runs
                    .browser_cdp
                    .revoke_profile_session_allow(&canon_bot, &prof.id);
            }
            if resolved.bot_id.is_some() {
                if scope_norm == "always_allow" {
                    browser_cdp::set_bot_browser_permission(&state.db, &canon_bot, &prof.id, "allow", "user_always")
                        .map_err(err_resp)?;
                } else if scope_norm == "deny_always" {
                    state
                        .runs
                        .browser_cdp
                        .revoke_profile_session_allow(&canon_bot, &prof.id);
                    browser_cdp::set_bot_browser_permission(&state.db, &canon_bot, &prof.id, "deny", "user_deny")
                        .map_err(err_resp)?;
                }
            }
        }
    } else if scope_norm == "always_allow"
        && effective_approve
        && resolved.approval_kind.as_deref() != Some("secret_file_access")
    {
        let tc_meta: Option<(String, String)> = state.db.conn.lock().ok().and_then(|conn| {
            conn.query_row(
                "SELECT tool_name, args_json FROM tool_calls WHERE id = ?1 LIMIT 1",
                params![resolved.tool_call_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok()
        });
        if let Some((tn, args_j)) = tc_meta {
            let args_val: Value = serde_json::from_str(&args_j).unwrap_or(json!({}));
            let is_critical = match tn.as_str() {
                "browser_run" | "browser_step" | "browser_snapshot_refs" | "verify_ui" | "computer_use" => {
                    let mut urls = Vec::new();
                    if let Some(u) = args_val.get("url").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                        urls.push(u.trim());
                    }
                    if let Some(steps) = args_val.get("steps").and_then(|v| v.as_array()) {
                        for st in steps {
                            if let Some(u) = st.get("url").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                                urls.push(u.trim());
                            }
                        }
                    }
                    let act = args_val.get("action").and_then(|v| v.as_str()).unwrap_or("");
                    let sel = args_val.get("selector").or_else(|| args_val.get("target")).and_then(|v| v.as_str()).unwrap_or("");
                    let txt = args_val.get("text").or_else(|| args_val.get("value")).and_then(|v| v.as_str()).unwrap_or("");
                    browser_cdp::classify_browser_or_computer_action(&urls, act, sel, txt, false).is_dangerous_external
                }
                "terminal_exec" => {
                    let exe = args_val.get("executable").and_then(|v| v.as_str()).unwrap_or("");
                    let joined = args_val
                        .get("args")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" "))
                        .unwrap_or_default();
                    crate::tools::is_irreversible_release_or_destructive_cmd(exe, &joined)
                        || crate::tools::check_dangerous_shell_command(&format!("{exe} {joined}"), None).is_err()
                }
                "github_push" | "github_create_pr" | "github_create_repo" | "github_init_and_push"
                | "connector_action" | "phone_sms" | "phone_call" | "phone_install_apk"
                | "db_inspect_query" => true,
                _ => false,
            };
            if let Some(allow_key) = crate::approvals::session_allowlist_key(&tn, &args_val, is_critical) {
                state.runs.grant_session_allowlist(&nonce, allow_key);
            }
        }
    }

    // If an active async agent loop is paused waiting for this approval, wake it up so it executes & continues!
    if state.runs.notify_approval_waiter(&approval_id, effective_approve) {
        return Ok(Json(json!({ "approval": resolved, "resumed_loop": true, "decision_scope": scope_norm })));
    }

    if effective_approve {
        // Execute the approved tool_call now
        let (tc_id, run_id, tool_name, args_json): (String, String, String, String) = {
            let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
            conn.query_row(
                "SELECT id, run_id, tool_name, args_json FROM tool_calls WHERE id = ?1",
                params![resolved.tool_call_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(|e| err_resp(e.into()))?
        };
        let mut args_val: Value = serde_json::from_str(&args_json).unwrap_or(json!({}));
        if matches!(
            tool_name.as_str(),
            "browser_run" | "browser_step" | "browser_snapshot_refs" | "verify_ui"
        ) {
            if let Some(obj) = args_val.as_object_mut() {
                obj.insert("confirmed".into(), json!(true));
            }
        }
        let (_tx, rx) = watch::channel(false);
        let out = state
            .runs
            .run_approved_tool_call_inner(
                &run_id,
                &tc_id,
                &resolved.bot_name,
                Path::new(&body.workspace_root),
                &tool_name,
                &args_val,
                None,
                rx,
            )
            .await
            .map_err(err_resp)?;
        return Ok(Json(json!({ "approval": resolved, "execution_output": out })));
    }

    Ok(Json(json!({ "approval": resolved })))
}

#[derive(Deserialize)]
struct PreparePatchBody {
    workspace_root: String,
    path: String,
    new_content: String,
}

async fn api_prepare_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<PreparePatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let prop = prepare_patch(Path::new(&b.workspace_root), &b.path, &b.new_content).map_err(err_resp)?;
    Ok(Json(json!({ "proposal": prop })))
}

#[derive(Deserialize)]
struct ApplyPatchBody {
    workspace_root: String,
    path: String,
    expected_base_sha256: Option<String>,
    new_content: String,
}

async fn api_apply_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ApplyPatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    check_secret_write_payload(&b.new_content).map_err(err_resp)?;
    let sha = apply_patch(
        Path::new(&b.workspace_root),
        &b.path,
        b.expected_base_sha256.as_deref(),
        &b.new_content,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "sha256": sha })))
}

#[derive(Deserialize)]
struct RevertPatchBody {
    workspace_root: String,
    path: String,
    agent_before: String,
    agent_after: String,
}

async fn api_revert_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RevertPatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let sha = revert_patch_preserving_user_edits(
        Path::new(&b.workspace_root),
        &b.path,
        &b.agent_before,
        &b.agent_after,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "sha256": sha })))
}

#[derive(Deserialize)]
struct TerminalExecBody {
    workspace_root: String,
    executable: String,
    args: Vec<String>,
    cwd_relative: Option<String>,
    timeout_ms: Option<u64>,
    env: Option<BTreeMap<String, String>>,
}

async fn api_terminal_exec(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<TerminalExecBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (_tx, rx) = watch::channel(false);
    let res = run_terminal_command(
        Path::new(&b.workspace_root),
        TerminalRunSpec {
            executable: b.executable,
            args: b.args,
            cwd_relative: b.cwd_relative,
            timeout_ms: b.timeout_ms.unwrap_or(30_000),
            env: b.env.unwrap_or_default(),
        },
        rx,
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "result": res })))
}

#[derive(Deserialize)]
struct SkillsQuery {
    workspace_root: Option<String>,
}

async fn api_list_skills(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<SkillsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    ensure_starter_skills(&state.global_skills_dir);
    let ws_path = q.workspace_root.as_deref().map(Path::new);
    let skills = scan_skills(&state.db, ws_path, &state.global_skills_dir).map_err(err_resp)?;
    Ok(Json(json!({ "skills": skills })))
}

#[derive(Deserialize)]
struct InstallSkillBody {
    scope: Option<String>,
    workspace_root: Option<String>,
    name: String,
    description: String,
    instructions: String,
}

async fn api_install_skill(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<InstallSkillBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let scope = b.scope.as_deref().unwrap_or("global");
    let ws_path = b.workspace_root.as_deref().map(Path::new);
    let skill = install_skill_markdown(
        &state.global_skills_dir,
        ws_path,
        scope,
        &b.name,
        &b.description,
        &b.instructions,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "skill": skill, "ok": true })))
}

#[derive(Deserialize)]
struct DeleteSkillBody {
    source_path: String,
}

async fn api_delete_skill(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<DeleteSkillBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    delete_skill_file(Path::new(&b.source_path)).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_connector_presets(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let connectors = crate::connectors::list_connectors(&state.db).unwrap_or_default();
    let presets: Vec<Value> = list_connector_presets()
        .into_iter()
        .map(|p| {
            let provider_id = linked_connector_provider_for_preset(&p.id);
            let connected = provider_id.is_some_and(|prov| {
                connectors.iter().any(|c| {
                    c.provider.eq_ignore_ascii_case(prov) && c.status == "connected"
                })
            });
            let suggested_secret_id = if connected {
                provider_id.map(suggested_secret_id_for_provider)
            } else {
                None
            };
            let mut val = serde_json::to_value(&p).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("provider_id".into(), json!(provider_id));
                obj.insert("connected".into(), json!(connected));
                obj.insert("suggested_secret_id".into(), json!(suggested_secret_id));
            }
            val
        })
        .collect();
    Ok(Json(json!({ "presets": presets })))
}

#[derive(Deserialize)]
struct SkillDetailBody {
    source_path: String,
}

async fn api_skill_detail(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<SkillDetailBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let detail = load_skill_detail(Path::new(&b.source_path)).map_err(err_resp)?;
    Ok(Json(json!({ "skill": detail })))
}

async fn api_list_mcp(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let records = load_mcp_records(&state.db, false).map_err(err_resp)?;
    let snapshots = state.runs.mcp.list_snapshots();
    let servers: Vec<Value> = records
        .into_iter()
        .map(|rec| {
            let snap = snapshots.get(&rec.id);
            let connected = snap.map(|s| s.connected).unwrap_or(false);
            let tools_count = snap.map(|s| s.tools_count).unwrap_or(0);
            let tools_preview: Vec<Value> = snap
                .map(|s| {
                    s.tools
                        .iter()
                        .map(|t| json!({ "name": t.name, "description": t.description }))
                        .collect()
                })
                .unwrap_or_default();
            let last_error = snap.and_then(|s| s.last_error.clone());
            let last_status = snap
                .map(|s| s.status.clone())
                .or(rec.last_status.clone());
            json!({
                "id": rec.id,
                "name": rec.name,
                "transport": rec.transport,
                "command_or_url": rec.command_or_url,
                "args": rec.args,
                "env_allowlist": rec.env.keys().cloned().collect::<Vec<_>>(),
                "enabled": rec.enabled,
                "connected": connected,
                "tools_count": tools_count,
                "tools": tools_preview,
                "last_error": last_error,
                "last_status": last_status,
                "secret_id": rec.secret_id,
            })
        })
        .collect();
    Ok(Json(json!({ "servers": servers })))
}

#[derive(Deserialize)]
struct AddMcpBody {
    name: String,
    transport: String,
    command_or_url: String,
    args: Option<Vec<String>>,
    env_allowlist: Option<Vec<String>>,
    env: Option<BTreeMap<String, String>>,
    secret_id: Option<String>,
    #[serde(default)]
    auto_link_connector: Option<bool>,
}

pub(crate) fn upsert_mcp_record_db(
    db: &Database,
    name: &str,
    transport: &str,
    command_or_url: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    enabled: bool,
    secret_id: Option<&str>,
) -> anyhow::Result<McpServerRecord> {
    let existing = load_mcp_records(db, false)?;
    let target_norm = normalize_mcp_lookup_key(name);
    let existing_id = existing
        .iter()
        .find(|r| r.name == name || (!target_norm.is_empty() && normalize_mcp_lookup_key(&r.name) == target_norm))
        .map(|r| r.id.clone());

    let id = existing_id.unwrap_or_else(|| format!("mcp_{}", uuid::Uuid::new_v4().simple()));
    let now = Utc::now().to_rfc3339();
    let args_json = serde_json::to_string(args)?;
    let env_json = serde_json::to_string(env)?;
    let clean_secret_id = secret_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let conn = db.conn.lock().map_err(|_| anyhow::anyhow!("DB lock"))?;
    conn.execute(
        "INSERT INTO mcp_servers(id,name,transport,command_or_url,args_json,env_allowlist_json,secret_id,enabled,updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,
           transport=excluded.transport,
           command_or_url=excluded.command_or_url,
           args_json=excluded.args_json,
           env_allowlist_json=excluded.env_allowlist_json,
           secret_id=COALESCE(excluded.secret_id, mcp_servers.secret_id),
           enabled=excluded.enabled,
           updated_at=excluded.updated_at",
        params![
            id,
            name,
            transport,
            command_or_url,
            args_json,
            env_json,
            clean_secret_id,
            if enabled { 1 } else { 0 },
            now
        ],
    )?;
    Ok(McpServerRecord {
        id,
        name: name.to_string(),
        transport: transport.to_string(),
        command_or_url: command_or_url.to_string(),
        args: args.to_vec(),
        env: env.clone(),
        enabled,
        last_status: None,
        secret_id: clean_secret_id,
    })
}

async fn api_add_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<AddMcpBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let args = b.args.unwrap_or_default();
    let mut env_map = b.env.unwrap_or_default();
    if let Some(allow) = b.env_allowlist {
        for item in allow {
            if let Some((k, v)) = item.split_once('=') {
                if !k.trim().is_empty() {
                    env_map.insert(k.trim().to_string(), v.to_string());
                }
            } else if let Ok(v) = std::env::var(item.trim()) {
                env_map.insert(item.trim().to_string(), v);
            }
        }
    }
    let explicit_secret_id = b
        .secret_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let effective_secret_id = if explicit_secret_id.is_some() {
        explicit_secret_id
    } else if b.auto_link_connector != Some(false) {
        infer_connector_provider_for_mcp(b.name.trim(), b.command_or_url.trim()).and_then(|prov| {
            crate::connectors::load_connector_secret(&state.db, prov)
                .filter(|t| !t.trim().is_empty())
                .map(|_| suggested_secret_id_for_provider(prov))
        })
    } else {
        None
    };

    let rec = upsert_mcp_record_db(
        &state.db,
        b.name.trim(),
        b.transport.trim(),
        b.command_or_url.trim(),
        &args,
        &env_map,
        true,
        effective_secret_id.as_deref(),
    )
    .map_err(err_resp)?;

    match state.runs.mcp.reconnect_server(Some(&state.db), &rec, 12_000).await {
        Ok(snap) => Ok(Json(json!({
            "id": rec.id,
            "ok": true,
            "connected": snap.connected,
            "tools_count": snap.tools_count,
            "last_status": snap.status,
            "secret_id": rec.secret_id,
        }))),
        Err(err) => Ok(Json(json!({
            "id": rec.id,
            "ok": true,
            "connected": false,
            "tools_count": 0,
            "last_status": format!("Error: {err}"),
            "error": err.to_string(),
            "secret_id": rec.secret_id,
        }))),
    }
}

#[derive(Deserialize)]
struct ImportMcpJsonBody {
    raw_json: Option<String>,
    json: Option<String>,
    config: Option<Value>,
}

async fn api_import_mcp_json(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ImportMcpJsonBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let raw = if let Some(s) = b.raw_json.or(b.json) {
        s
    } else if let Some(v) = b.config {
        v.to_string()
    } else {
        return Err(err_resp(anyhow::anyhow!("Missing JSON config payload")));
    };

    let parsed = parse_mcp_json_config(&raw).map_err(err_resp)?;
    let mut imported = Vec::new();
    for item in parsed {
        let rec = upsert_mcp_record_db(
            &state.db,
            &item.name,
            &item.transport,
            &item.command_or_url,
            &item.args,
            &item.env,
            item.enabled,
            None,
        )
        .map_err(err_resp)?;
        if rec.enabled {
            match state.runs.mcp.reconnect_server(Some(&state.db), &rec, 12_000).await {
                Ok(snap) => imported.push(json!({
                    "id": rec.id,
                    "name": rec.name,
                    "transport": rec.transport,
                    "connected": snap.connected,
                    "tools_count": snap.tools_count,
                    "status": snap.status,
                })),
                Err(err) => imported.push(json!({
                    "id": rec.id,
                    "name": rec.name,
                    "transport": rec.transport,
                    "connected": false,
                    "tools_count": 0,
                    "status": format!("Error: {err}"),
                    "error": err.to_string(),
                })),
            }
        } else {
            state.runs.mcp.disconnect_server(&rec.id, Some(&state.db), Some("Disabled")).await;
            imported.push(json!({
                "id": rec.id,
                "name": rec.name,
                "transport": rec.transport,
                "connected": false,
                "tools_count": 0,
                "status": "Disabled",
            }));
        }
    }
    Ok(Json(json!({ "ok": true, "imported": imported })))
}

#[derive(Deserialize)]
struct ProbeMcpBody {
    transport: String,
    command_or_url: String,
    args: Option<Vec<String>>,
    call_tool_name: Option<String>,
    call_tool_args: Option<Value>,
}

async fn api_probe_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ProbeMcpBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let call_tuple = b
        .call_tool_name
        .as_deref()
        .map(|n| (n, b.call_tool_args.clone().unwrap_or(json!({}))));
    let (tools, call_res) = if b.transport == "stdio" {
        McpClient::stdio_list_and_call(
            &b.command_or_url,
            &b.args.unwrap_or_default(),
            &BTreeMap::new(),
            call_tuple,
            10_000,
        )
        .await
        .map_err(err_resp)?
    } else {
        McpClient::streamable_http_list_and_call(&b.command_or_url, None, call_tuple, 10_000)
            .await
            .map_err(err_resp)?
    };
    Ok(Json(json!({ "tools": tools, "call_result": call_res })))
}

#[derive(Deserialize)]
struct McpResourceUriBody {
    uri: String,
}

#[derive(Deserialize)]
struct McpNotificationsQuery {
    server_id: Option<String>,
}

async fn api_mcp_list_resources(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(server_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = find_mcp_record(&state.db, &server_id)
        .map_err(err_resp)?
        .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({ "error": "MCP server not found" }))))?;
    let res = state
        .runs
        .mcp
        .list_resources(Some(&state.db), &rec, 20_000)
        .await
        .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_mcp_read_resource(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(server_id): AxPath<String>,
    Json(body): Json<McpResourceUriBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = find_mcp_record(&state.db, &server_id)
        .map_err(err_resp)?
        .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({ "error": "MCP server not found" }))))?;
    let res = state
        .runs
        .mcp
        .read_resource(Some(&state.db), &rec, body.uri.trim(), 20_000)
        .await
        .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_mcp_subscribe_resource(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(server_id): AxPath<String>,
    Json(body): Json<McpResourceUriBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = find_mcp_record(&state.db, &server_id)
        .map_err(err_resp)?
        .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({ "error": "MCP server not found" }))))?;
    let res = state
        .runs
        .mcp
        .subscribe_resource(Some(&state.db), &rec, body.uri.trim(), 20_000)
        .await
        .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_mcp_notifications(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<McpNotificationsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let sid = q.server_id.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let events = state.runs.mcp.recent_notifications(sid).await;
    Ok(Json(json!({ "ok": true, "notifications": events })))
}

async fn api_list_plugins(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let plugins = list_plugins(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "plugins": plugins })))
}

#[derive(Deserialize)]
struct InstallPluginBody {
    manifest: PluginManifest,
    consent_granted: bool,
}

async fn api_install_plugin(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<InstallPluginBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = install_or_upgrade_plugin(&state.db, &b.manifest, b.consent_granted).map_err(err_resp)?;
    Ok(Json(json!({ "plugin": rec })))
}

#[derive(Deserialize)]
struct SearchBody {
    query: String,
    tavily_key: Option<String>,
    verify_pages: Option<bool>,
}

async fn api_web_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<SearchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = search_and_verify(&b.query, b.tavily_key.as_deref(), b.verify_pages.unwrap_or(true))
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "search": res })))
}

#[derive(Deserialize)]
struct BrowserRunApiBody {
    #[serde(flatten)]
    req: BrowserRunRequest,
    #[serde(default)]
    bot_id: Option<String>,
}

fn enforce_bot_browser_profile_access(
    db: &Database,
    mgr: &browser_cdp::BrowserCdpManager,
    bot_id_opt: Option<&str>,
    profile_id_opt: Option<&str>,
    confirmed: bool,
) -> Result<(), (StatusCode, Json<Value>)> {
    let Some(bot_raw) = bot_id_opt.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let bot_id = browser_cdp::canonicalize_bot_id(db, bot_raw);
    let fallback_pid = browser_cdp::resolve_preferred_default_profile(db).map(|p| p.id);
    let Some(target_pid) = profile_id_opt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or(fallback_pid)
    else {
        return Ok(());
    };
    let profiles = browser_cdp::list_browser_profiles(db).map_err(err_resp)?;
    if let Some(prof) = profiles
        .into_iter()
        .find(|p| p.id == target_pid || p.name.eq_ignore_ascii_case(&target_pid))
    {
        let perm = browser_cdp::evaluate_bot_browser_permission(db, &bot_id, &prof.id).map_err(err_resp)?;
        if perm == "deny" {
            mgr.revoke_profile_session_allow(&bot_id, &prof.id);
            return Err((
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": format!("Bot '{bot_id}' is blocked from using browser profile '{}' ({}).", prof.name, prof.id),
                    "permission": "deny",
                    "desired": "deny",
                    "effective": "deny",
                    "status": "denied",
                    "bot_id": bot_id,
                    "browser_profile": prof.to_summary(),
                })),
            ));
        }
        if confirmed {
            mgr.allow_profile_for_bot_session(&bot_id, &prof.id);
        }
        if mgr.is_profile_session_allowed_for_bot(&bot_id, &prof.id) {
            return Ok(());
        }
        if perm == "ask" && !confirmed {
            return Err((
                StatusCode::FORBIDDEN,
                Json(json!({
                    "error": format!("Bot '{bot_id}' needs permission to use browser profile '{}'.", prof.name),
                    "requires_confirmation": true,
                    "approval_kind": "browser_profile_access",
                    "permission": "ask",
                    "desired": "ask",
                    "effective": "ask",
                    "status": "pending",
                    "bot_id": bot_id,
                    "browser_profile": prof.to_summary(),
                })),
            ));
        }
    } else if confirmed {
        mgr.allow_profile_for_bot_session(&bot_id, &target_pid);
    }
    Ok(())
}

async fn api_browser_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(wrapper): Json<BrowserRunApiBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut b = wrapper.req;
    enforce_bot_browser_profile_access(
        &state.db,
        &state.runs.browser_cdp,
        wrapper.bot_id.as_deref(),
        b.profile_id.as_deref(),
        b.confirmed,
    )?;
    let mut urls: Vec<String> = Vec::new();
    let mut actions = String::new();
    let mut selectors = String::new();
    let mut values = String::new();
    for o in &b.allowed_origins {
        let trimmed = o.trim();
        if !trimmed.is_empty() && trimmed != "*" {
            urls.push(trimmed.to_string());
        }
    }
    for st in &b.steps {
        if let Some(ref u) = st.url {
            if !u.trim().is_empty() {
                urls.push(u.trim().to_string());
            }
        }
        actions.push(' ');
        actions.push_str(&st.action);
        if let Some(ref s) = st.selector {
            selectors.push(' ');
            selectors.push_str(s);
        }
        if let Some(ref l) = st.label {
            selectors.push(' ');
            selectors.push_str(l);
        }
        if let Some(ref v) = st.value {
            values.push(' ');
            values.push_str(v);
        }
    }
    for u in &urls {
        browser_cdp::validate_browser_url(u, b.confirmed).map_err(|e| {
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": e.to_string(), "requires_confirmation": true })),
            )
        })?;
    }
    let url_refs: Vec<&str> = urls.iter().map(|s| s.as_str()).collect();
    let safety = browser_cdp::classify_browser_or_computer_action(
        &url_refs,
        &actions,
        &selectors,
        &values,
        b.confirmed,
    );
    if safety.is_dangerous_external {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": safety.reason.unwrap_or_else(|| "Dangerous external browser action requires confirmed=true".into()),
                "requires_confirmation": true,
            })),
        ));
    }
    if b.cdp_url.as_deref().is_none_or(|s| s.trim().is_empty()) {
        let resolved = browser_cdp::resolve_browser_run_profile_target(
            &state.db,
            &state.runs.browser_cdp,
            b.profile_id.as_deref(),
            b.profile_dir.as_deref(),
        )
        .await;
        b.profile_id = resolved.profile_id;
        b.profile_dir = resolved.profile_dir;
        b.profile_directory = resolved.profile_directory;
        b.executable_path = resolved.executable_path;
        b.cdp_url = resolved.cdp_url;
    }
    let report = if let Some(custom_worker) = crate::browser::custom_worker_override(&state.runtime_dir) {
        run_isolated_browser_session(&custom_worker, b).await.map_err(err_resp)?
    } else {
        browser_cdp::cdp_execute_batch(&state.db, &state.runs.browser_cdp, b)
            .await
            .map_err(err_resp)?
    };
    Ok(Json(json!({ "report": report })))
}

async fn api_list_schedules(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = list_local_schedules(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "schedules": items })))
}

#[derive(Deserialize)]
struct CreateScheduleBody {
    name: String,
    workspace_root: Option<String>,
    bot_id: String,
    prompt: String,
    cron_expr: Option<String>,
    one_shot_at: Option<String>,
    timezone: String,
    misfire_policy: String,
}

async fn api_create_schedule(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CreateScheduleBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = create_local_schedule(
        &state.db,
        &b.name,
        b.workspace_root.as_deref(),
        &b.bot_id,
        &b.prompt,
        b.cron_expr.as_deref(),
        b.one_shot_at.as_deref(),
        &b.timezone,
        &b.misfire_policy,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "schedule": rec })))
}

async fn api_pause_schedule(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute(
        "UPDATE schedules SET status = CASE WHEN status='active' THEN 'paused' ELSE 'active' END WHERE id = ?1",
        params![id],
    )
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true })))
}

async fn api_get_artifact(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let art = conn
        .query_row(
            "SELECT id, run_id, kind, title, mime_type, content_text, sha256, size_bytes, created_at FROM artifacts WHERE id = ?1",
            params![id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "run_id": r.get::<_, Option<String>>(1)?,
                    "kind": r.get::<_, String>(2)?,
                    "title": r.get::<_, String>(3)?,
                    "mime_type": r.get::<_, String>(4)?,
                    "content_text": r.get::<_, Option<String>>(5)?,
                    "sha256": r.get::<_, String>(6)?,
                    "size_bytes": r.get::<_, i64>(7)?,
                    "created_at": r.get::<_, String>(8)?,
                }))
            },
        )
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "artifact": art })))
}

#[derive(Deserialize)]
struct CreateBotBody {
    name: String,
    role: Option<String>,
    system_prompt: Option<String>,
    model_policy: Option<String>,
    enabled_skills: Option<Vec<String>>,
    #[serde(default)]
    reasoning_effort: Option<String>,
    #[serde(default)]
    mini_scope: Option<String>,
    #[serde(default)]
    mini_handle: Option<String>,
    #[serde(default)]
    standing_responsibilities: Option<String>,
    #[serde(default)]
    allowed_paths: Option<Vec<String>>,
}

async fn create_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CreateBotBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let role = body.role.unwrap_or_else(|| "specialist".into());
    let prompt = body.system_prompt.unwrap_or_else(|| {
        "You are a specialized Gemini Mini in Gemini Minis Studio. Complete tasks accurately with concrete verification.".into()
    });
    let policy = body.model_policy.unwrap_or_else(|| "balanced".into());
    let skills = body.enabled_skills.unwrap_or_default();
    let created = create_bot_profile_with_reasoning(
        &state.db,
        &body.name,
        &role,
        &prompt,
        &policy,
        &skills,
        body.reasoning_effort.as_deref(),
    )
    .map_err(err_resp)?;
    crate::orchestrator::update_mini_profile_fields(
        &state.db,
        &created.id,
        body.mini_scope.as_deref(),
        body.mini_handle.as_deref(),
        body.standing_responsibilities.as_deref(),
        body.allowed_paths.as_deref(),
    )
    .map_err(err_resp)?;
    let bot = crate::orchestrator::list_all_bots(&state.db)
        .map_err(err_resp)?
        .into_iter()
        .find(|b| b.id == created.id)
        .unwrap_or(created);
    Ok(Json(json!({ "ok": true, "bot": bot })))
}

async fn api_google_auth_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    state.google_auth.refresh_cached_avatar_if_remote(&state.db).await;
    let status = state.google_auth.get_status(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "auth": status })))
}

#[derive(Deserialize)]
struct GoogleAuthConfigBody {
    client_id: String,
    client_secret: Option<String>,
}

async fn api_google_auth_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GoogleAuthConfigBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let status = state
        .google_auth
        .save_config(&state.db, &body.client_id, body.client_secret.as_deref())
        .map_err(err_resp)?;
    Ok(Json(json!({ "auth": status })))
}

async fn api_google_auth_start(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = state
        .google_auth
        .start_loopback_login(
            state.db.clone(),
            StartLoopbackOptions {
                open_browser: true,
                ..Default::default()
            },
        )
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "started": res })))
}

async fn api_google_auth_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let status = state.google_auth.logout(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "auth": status })))
}

#[derive(Deserialize)]
struct WorkspaceFileReadBody {
    workspace_root: String,
    path: String,
    conversation_id: Option<String>,
    message_id: Option<String>,
}

async fn api_workspace_file_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspaceFileReadBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    match read_workspace_file_full(Path::new(&body.workspace_root), &body.path) {
        Ok((content, total_lines, size_bytes)) => Ok(Json(json!({
            "path": body.path,
            "content": content,
            "total_lines": total_lines,
            "size_bytes": size_bytes,
        }))),
        Err(orig_err) => {
            let target_norm = dunce_canonicalize(Path::new(&body.workspace_root))
                .unwrap_or_else(|_| std::path::PathBuf::from(&body.workspace_root))
                .to_string_lossy()
                .replace('\\', "/")
                .to_ascii_lowercase();
            let wt_paths: Vec<String> = state
                .db
                .conn
                .lock()
                .ok()
                .and_then(|conn| {
                    let mut stmt = conn
                        .prepare(
                            "SELECT workspace_root, worktree_path
                             FROM workspace_worktrees
                             WHERE status = 'active'
                             ORDER BY updated_at DESC",
                        )
                        .ok()?;
                    let rows = stmt
                        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                        .ok()?
                        .filter_map(|x| x.ok())
                        .filter(|(ws_r, wt_p)| {
                            let ws_norm = dunce_canonicalize(Path::new(ws_r))
                                .unwrap_or_else(|_| std::path::PathBuf::from(ws_r))
                                .to_string_lossy()
                                .replace('\\', "/")
                                .to_ascii_lowercase();
                            ws_norm == target_norm && Path::new(wt_p).is_dir()
                        })
                        .map(|(_, wt_p)| wt_p)
                        .collect::<Vec<_>>();
                    Some(rows)
                })
                .unwrap_or_default();
            for wt_p in wt_paths {
                if let Ok((content, total_lines, size_bytes)) =
                    read_workspace_file_full(Path::new(&wt_p), &body.path)
                {
                    return Ok(Json(json!({
                        "path": body.path,
                        "content": content,
                        "total_lines": total_lines,
                        "size_bytes": size_bytes,
                    })));
                }
            }
            Err(err_resp(orig_err))
        }
    }
}

#[derive(Deserialize)]
struct WorkspaceFileWriteBody {
    workspace_root: String,
    path: String,
    content: String,
    conversation_id: Option<String>,
    message_id: Option<String>,
}

async fn api_workspace_file_write(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspaceFileWriteBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    check_secret_write_payload(&body.content).map_err(err_resp)?;
    let ws = Path::new(&body.workspace_root);
    let abs = resolve_within_workspace(ws, &body.path).map_err(err_resp)?;
    if body.conversation_id.is_some() || body.message_id.is_some() {
        let _ = record_pre_edit_snapshot(
            &state.db,
            None,
            body.conversation_id.as_deref(),
            body.message_id.as_deref(),
            ws,
            &body.path,
        );
    }
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).map_err(|e| err_resp(e.into()))?;
    }
    let tmp = abs.with_extension("tmp.geminibots");
    std::fs::write(&tmp, body.content.as_bytes()).map_err(|e| err_resp(e.into()))?;
    std::fs::rename(&tmp, &abs).map_err(|e| err_resp(e.into()))?;
    crate::checkpoints::record_runtime_write(ws, &abs);
    let hash = sha256_bytes(body.content.as_bytes());
    let total_lines = body.content.lines().count().max(1);
    Ok(Json(json!({
        "ok": true,
        "path": body.path,
        "sha256": hash,
        "total_lines": total_lines,
    })))
}

async fn api_workspace_file_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<WorkspaceFileReadBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = Path::new(&body.workspace_root);
    if body.conversation_id.is_some() || body.message_id.is_some() {
        let _ = record_pre_edit_snapshot(
            &state.db,
            None,
            body.conversation_id.as_deref(),
            body.message_id.as_deref(),
            ws,
            &body.path,
        );
    }
    let rel = delete_workspace_file(ws, &body.path).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "path": rel })))
}

#[derive(Deserialize)]
struct ToggleMcpBody {
    enabled: bool,
}

async fn api_toggle_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<ToggleMcpBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let now = Utc::now().to_rfc3339();
    {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        conn.execute(
            "UPDATE mcp_servers SET enabled = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, if body.enabled { 1 } else { 0 }, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    if body.enabled {
        if let Ok(Some(rec)) = find_mcp_record(&state.db, &id) {
            let _ = state.runs.mcp.reconnect_server(Some(&state.db), &rec, 12_000).await;
        }
    } else {
        state
            .runs
            .mcp
            .disconnect_server(&id, Some(&state.db), Some("Disabled"))
            .await;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn api_reconnect_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut rec = find_mcp_record(&state.db, &id)
        .map_err(err_resp)?
        .ok_or_else(|| err_resp(anyhow::anyhow!("MCP server not found: {id}")))?;
    if rec.secret_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none() {
        if let Some(prov) = infer_connector_provider_for_mcp(&rec.name, &rec.command_or_url) {
            if crate::connectors::load_connector_secret(&state.db, prov)
                .filter(|t| !t.trim().is_empty())
                .is_some()
            {
                let linked_sid = suggested_secret_id_for_provider(prov);
                let now = Utc::now().to_rfc3339();
                if let Ok(conn) = state.db.conn.lock() {
                    let _ = conn.execute(
                        "UPDATE mcp_servers SET secret_id = ?2, updated_at = ?3 WHERE id = ?1",
                        params![rec.id, linked_sid, now],
                    );
                }
                rec.secret_id = Some(linked_sid);
            }
        }
    }
    match state.runs.mcp.reconnect_server(Some(&state.db), &rec, 15_000).await {
        Ok(snap) => Ok(Json(json!({
            "ok": true,
            "id": rec.id,
            "name": rec.name,
            "connected": snap.connected,
            "tools_count": snap.tools_count,
            "tools": snap.tools.iter().map(|t| json!({ "name": t.name, "description": t.description })).collect::<Vec<_>>(),
            "last_status": snap.status,
            "secret_id": rec.secret_id,
        }))),
        Err(err) => Ok(Json(json!({
            "ok": false,
            "id": rec.id,
            "name": rec.name,
            "connected": false,
            "tools_count": 0,
            "tools": [],
            "last_status": format!("Error: {err}"),
            "error": err.to_string(),
            "secret_id": rec.secret_id,
        }))),
    }
}

async fn api_delete_mcp(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    state.runs.mcp.disconnect_server(&id, None, None).await;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    conn.execute("DELETE FROM mcp_servers WHERE id = ?1", params![id])
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct FreeApisQuery {
    q: Option<String>,
    category: Option<String>,
    limit: Option<usize>,
}

async fn api_list_free_apis(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FreeApisQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (matched_total, categories, apis) = search_free_apis(
        q.q.as_deref(),
        q.category.as_deref(),
        q.limit.unwrap_or(60),
    );
    Ok(Json(json!({
        "total_catalog": crate::free_apis::all_free_public_apis().len(),
        "matched_total": matched_total,
        "categories": categories.into_iter().map(|(name, count)| json!({ "name": name, "count": count })).collect::<Vec<_>>(),
        "apis": apis,
    })))
}

#[derive(Deserialize)]
struct TestFreeApiBody {
    url: String,
    method: Option<String>,
    query_params: Option<BTreeMap<String, String>>,
    headers: Option<BTreeMap<String, String>>,
    json_body: Option<Value>,
}

async fn api_test_free_api(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<TestFreeApiBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = call_public_api(
        &body.url,
        body.method.as_deref(),
        body.query_params.as_ref(),
        body.headers.as_ref(),
        body.json_body.as_ref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "result": res })))
}

async fn api_voice_models(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let cloud_ready = has_cloud_or_google_auth(&state.db);
    let custom_or = crate::providers::load_provider_key(&state.db, "openrouter")
        .ok()
        .flatten()
        .is_some();
    Ok(Json(json!({
        "models": list_voice_catalog(),
        "has_openrouter_key": cloud_ready || custom_or,
        "cloud_voice_ready": cloud_ready,
        "stt_model": "gemini-4-voice-stt"
    })))
}

#[derive(Deserialize)]
struct VoiceTtsBody {
    text: String,
    model: Option<String>,
    voice: Option<String>,
    speed: Option<f32>,
}

async fn api_voice_tts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<VoiceTtsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = synthesize_speech(
        &state.db,
        body.model.as_deref(),
        body.voice.as_deref(),
        &body.text,
        body.speed,
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "tts": res,
        "data_url": res.data_url,
        "audio_base64": res.audio_base64,
        "mime_type": res.mime_type,
        "upstream": res.upstream,
    })))
}

#[derive(Deserialize)]
struct VoiceTranscribeBody {
    audio_base64: String,
    format: Option<String>,
    hint_lang: Option<String>,
}

async fn api_voice_transcribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<VoiceTranscribeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = transcribe_audio(
        &state.db,
        &body.audio_base64,
        body.format.as_deref(),
        body.hint_lang.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "transcript": res,
        "text": res.text,
        "upstream": res.upstream,
    })))
}

#[derive(Deserialize)]
struct GenerateImagesApiBody {
    prompt: String,
    #[serde(default = "default_img_n")]
    n: u8,
    model: Option<String>,
    provider: Option<String>,
    save_to: Option<String>,
    workspace_root: Option<String>,
}

fn default_img_n() -> u8 {
    1
}

#[derive(Deserialize)]
struct SaveGeneratedImageBody {
    filename: String,
    workspace_root: Option<String>,
    relative_path: Option<String>,
}

#[derive(Deserialize)]
struct ImageServeQuery {
    token: Option<String>,
}

fn check_auth_or_query_token(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> Result<(), (StatusCode, Json<Value>)> {
    let Some(expected) = &state.auth_token else {
        return Ok(());
    };
    let header_tok = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    let qt = query_token.unwrap_or("").trim();
    if header_tok == expected || (!qt.is_empty() && qt == expected) {
        return Ok(());
    }
    Err((
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "Unauthorized request (runtime token mismatch)" })),
    ))
}

async fn api_images_health(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    Ok(Json(crate::image_gen::check_image_gen_health(&state.db)))
}

async fn api_generate_images(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<GenerateImagesApiBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let _ = (&body.workspace_root, &body.save_to);
    let data_dir = app_data_dir(&state);
    let out = crate::image_gen::generate_images(
        &state.db,
        &data_dir,
        crate::image_gen::ImageGenRequest {
            prompt: body.prompt,
            n: body.n,
            model: body.model,
            provider: body.provider,
            save_to: None,
            workspace_root: None,
        },
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "id": out.id,
        "prompt": out.prompt,
        "model": out.model,
        "provider": out.provider,
        "duration_ms": out.duration_ms,
        "images": out.images,
        "quota": out.quota,
    })))
}

#[derive(Deserialize)]
struct CloudRunsQuery {
    conversation_id: Option<String>,
}

async fn api_list_cloud_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CloudRunsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let runs = crate::cloud_sync::load_cloud_run_links(&state.db, q.conversation_id.as_deref())
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "cloud_runs": runs })))
}

async fn api_cloud_runs_health(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let base = crate::providers::cloud_base_url();
    let health = crate::cloud_sync::fetch_cloud_runs_health_with_base(&state.db, &base)
        .await
        .map_err(err_resp)?;
    Ok(Json(health))
}

async fn api_sync_cloud_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let base = crate::providers::cloud_base_url();
    let report = crate::cloud_sync::sync_pending_cloud_runs_with_base(
        &state.db,
        Some(&state.runs),
        &base,
        None,
    )
    .await
    .map_err(err_resp)?;
    let runs = crate::cloud_sync::load_cloud_run_links(&state.db, None).map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "report": report,
        "cloud_runs": runs,
    })))
}

#[derive(Deserialize)]
struct HarnessWsQuery {
    workspace_root: Option<String>,
}

async fn api_harness_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HarnessWsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_opt = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let ws_path = ws_opt.map(Path::new).filter(|p| p.is_dir());
    let hooks = crate::harness::list_hooks_for_workspace(&state.db, ws_path);
    let instincts = crate::harness::list_instincts(&state.db, ws_opt);
    let bg_shells = state.runs.harness.bg_shells.list();
    let self_audit = crate::harness::run_self_audit(&state.db, ws_opt).map_err(err_resp)?;
    let repo_map = if let Some(p) = ws_path {
        crate::harness::build_repo_map(p, None, 20).ok()
    } else {
        None
    };
    Ok(Json(json!({
        "ok": true,
        "hooks": hooks,
        "instincts": instincts,
        "bg_shells": bg_shells,
        "self_audit": self_audit,
        "repo_map": repo_map,
    })))
}

async fn api_list_instincts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HarnessWsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_opt = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let instincts = crate::harness::list_instincts(&state.db, ws_opt);
    Ok(Json(json!({ "ok": true, "instincts": instincts })))
}

#[derive(Deserialize)]
struct UpsertInstinctBody {
    workspace_root: Option<String>,
    bot_id: Option<String>,
    trigger_pattern: String,
    lesson: String,
    confidence: Option<f64>,
}

async fn api_upsert_instinct(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpsertInstinctBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let inst = crate::harness::upsert_instinct(
        &state.db,
        body.workspace_root.as_deref(),
        body.bot_id.as_deref(),
        &body.trigger_pattern,
        &body.lesson,
        "manual",
        body.confidence.unwrap_or(0.75),
        None,
    )
    .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(json!({ "ok": true, "instinct": inst })))
}

async fn api_delete_instinct(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let deleted = conn
        .execute("DELETE FROM harness_instincts WHERE id = ?1", params![id])
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "deleted": deleted > 0 })))
}

#[derive(Deserialize, Default)]
struct PromoteInstinctBody {
    workspace_root: Option<String>,
}

async fn api_promote_instinct(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    body: Option<Json<PromoteInstinctBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = body
        .and_then(|Json(b)| b.workspace_root)
        .filter(|s| !s.trim().is_empty());
    let ws_path = ws.as_deref().map(Path::new).filter(|p| p.is_dir());
    let res = crate::harness::promote_instinct_to_skill(
        &state.db,
        &id,
        &state.global_skills_dir,
        ws_path,
    )
    .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(res))
}

#[derive(Deserialize, Default)]
struct SelfAuditBody {
    workspace_root: Option<String>,
}

async fn api_run_self_audit(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<SelfAuditBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = body.and_then(|Json(b)| b.workspace_root);
    let report = crate::harness::run_self_audit(&state.db, ws.as_deref()).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "audit": report })))
}

#[derive(Deserialize)]
struct HarnessSemanticSearchBody {
    workspace_root: String,
    query: String,
    limit: Option<usize>,
}

async fn api_harness_semantic_search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<HarnessSemanticSearchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = dunce_canonicalize(Path::new(body.workspace_root.trim())).map_err(|e| err_resp(e.into()))?;
    let limit = body.limit.unwrap_or(10).clamp(1, 50);
    let res = crate::harness_v4::hybrid_semantic_search(&state.db, &ws, &body.query, limit)
        .map_err(err_resp)?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct HarnessAffectedTestsBody {
    workspace_root: String,
    #[serde(default)]
    changed_files: Vec<String>,
}

async fn api_harness_affected_tests(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<HarnessAffectedTestsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = dunce_canonicalize(Path::new(body.workspace_root.trim())).map_err(|e| err_resp(e.into()))?;
    let res = crate::harness_v4::select_affected_tests(&ws, &body.changed_files);
    Ok(Json(res))
}

#[derive(Deserialize)]
struct HarnessReplayEvalBody {
    run_id: String,
    #[serde(default)]
    expectations: crate::harness_v4::ReplayExpectations,
}

async fn api_harness_replay_eval(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<HarnessReplayEvalBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    use rusqlite::OptionalExtension;
    check_auth(&state, &headers)?;
    let trace_json: Option<String> = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        conn.query_row(
            "SELECT trace_json FROM harness_replay_traces WHERE run_id = ?1 LIMIT 1",
            params![body.run_id.trim()],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| err_resp(e.into()))?
    };
    let Some(raw_json) = trace_json else {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "Replay trace not found for run_id" })),
        ));
    };
    let trace: crate::harness_v4::ReplayTraceRecord =
        serde_json::from_str(&raw_json).map_err(|e| err_resp(e.into()))?;
    let report = crate::harness_v4::evaluate_replay_trace(&trace, &body.expectations);
    Ok(Json(json!({ "ok": true, "trace": trace, "eval": report })))
}

#[derive(Deserialize)]
struct UpsertHarnessHookBody {
    id: Option<String>,
    workspace_root: Option<String>,
    stage: String,
    name: String,
    tool_pattern: Option<String>,
    command: Option<String>,
    action: Option<String>,
    enabled: Option<bool>,
}

async fn api_upsert_harness_hook(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpsertHarnessHookBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let stage = body.stage.trim().to_ascii_lowercase();
    if !matches!(stage.as_str(), "pre_tool" | "post_edit" | "pre_done" | "config") {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "stage must be one of pre_tool, post_edit, pre_done, config" })),
        ));
    }
    let scope = if body.workspace_root.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        crate::harness::normalize_workspace_scope(body.workspace_root.as_deref())
    } else {
        "global".to_string()
    };
    let id = body
        .id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("hook_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
    let tool_pattern = body.tool_pattern.unwrap_or_else(|| "*".to_string());
    let action = body.action.unwrap_or_else(|| "warn".to_string());
    let enabled = body.enabled.unwrap_or(true);
    let cmd = body.command.filter(|s| !s.trim().is_empty());
    let now = Utc::now().to_rfc3339();
    {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        conn.execute(
            "INSERT INTO harness_hooks(id, workspace_scope, stage, name, tool_pattern, command, action, enabled, config_json, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'{}',?9,?9)
             ON CONFLICT(id) DO UPDATE SET
               stage=excluded.stage,
               name=excluded.name,
               tool_pattern=excluded.tool_pattern,
               command=excluded.command,
               action=excluded.action,
               enabled=excluded.enabled,
               updated_at=excluded.updated_at",
            params![id, scope, stage, body.name.trim(), tool_pattern, cmd, action, if enabled { 1 } else { 0 }, now],
        )
        .map_err(|e| err_resp(e.into()))?;
    }
    let ws_path = body
        .workspace_root
        .as_deref()
        .map(Path::new)
        .filter(|p| p.is_dir());
    let hooks = crate::harness::list_hooks_for_workspace(&state.db, ws_path);
    Ok(Json(json!({ "ok": true, "id": id, "hooks": hooks })))
}

async fn api_delete_harness_hook(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let deleted = conn
        .execute("DELETE FROM harness_hooks WHERE id = ?1", params![id])
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "deleted": deleted > 0 })))
}

async fn api_stop_bg_shell(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    state
        .runs
        .harness
        .bg_shells
        .stop_shell(&id)
        .map_err(|e| (StatusCode::NOT_FOUND, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(json!({ "ok": true, "shell_id": id, "status": "stopped" })))
}

#[derive(Deserialize)]
struct FeedbackConvQuery {
    conversation_id: String,
}

async fn api_list_message_feedback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FeedbackConvQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare("SELECT message_id, vote, note, updated_at FROM message_feedback WHERE conversation_id = ?1")
        .map_err(|e| err_resp(e.into()))?;
    let mut map = serde_json::Map::new();
    let rows = stmt
        .query_map(params![q.conversation_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(|e| err_resp(e.into()))?;
    for row in rows.flatten() {
        map.insert(
            row.0,
            json!({ "vote": row.1, "note": row.2, "updated_at": row.3 }),
        );
    }
    Ok(Json(json!({ "ok": true, "feedback": Value::Object(map) })))
}

#[derive(Deserialize)]
struct RecordFeedbackBody {
    vote: String,
    note: Option<String>,
    workspace_root: Option<String>,
}

async fn api_record_message_feedback(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<RecordFeedbackBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let out = crate::harness::record_message_feedback(
        &state.db,
        &id,
        &body.vote,
        body.note.as_deref(),
        body.workspace_root.as_deref(),
    )
    .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(out))
}

async fn api_get_bot_evolution_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Query(q): Query<HarnessWsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let prop = crate::harness::build_bot_evolution_proposal(
        &state.db,
        &id,
        q.workspace_root.as_deref(),
    )
    .map_err(|e| (StatusCode::NOT_FOUND, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(prop))
}

#[derive(Deserialize)]
struct ApplyEvolutionBody {
    proposed_prompt: String,
}

async fn api_apply_bot_evolution_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<ApplyEvolutionBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let out = crate::harness::apply_bot_evolution_proposal(&state.db, &id, &body.proposed_prompt)
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(out))
}

#[derive(Deserialize)]
struct ApplyCloudPatchesBody {
    #[serde(default)]
    patch_ids: Option<Vec<String>>,
    #[serde(default)]
    reject: bool,
}

async fn api_apply_cloud_run_patches(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<ApplyCloudPatchesBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let out = crate::cloud_sync::apply_cloud_patches(
        &state.db,
        Some(&state.runs),
        &id,
        body.patch_ids,
        body.reject,
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_save_generated_image(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SaveGeneratedImageBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_root = body
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let data_dir = app_data_dir(&state);
    let saved_path = crate::image_gen::save_generated_image_to_target(
        &data_dir,
        &body.filename,
        ws_root.as_deref(),
        body.relative_path.as_deref(),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "filename": body.filename,
        "saved_path": saved_path,
    })))
}

async fn api_serve_generated_image(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ImageServeQuery>,
    AxPath(filename): AxPath<String>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    check_auth_or_query_token(&state, &headers, query.token.as_deref())?;
    let data_dir = app_data_dir(&state);
    let (bytes, mime) =
        crate::image_gen::read_generated_image_file(&data_dir, &filename).map_err(err_resp)?;
    let resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "private, max-age=86400")
        .body(axum::body::Body::from(bytes))
        .map_err(|e| err_resp(anyhow::anyhow!(e)))?;
    Ok(resp)
}

async fn api_system_shutdown(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    // Automatically hand off any active in-flight local runs to durable Cloud execution before teardown
    let _ = tokio::time::timeout(
        std::time::Duration::from_millis(2400),
        crate::cloud_sync::handoff_active_local_runs_to_cloud(&state.db, &state.runs),
    )
    .await;
    let _ = tokio::time::timeout(
        std::time::Duration::from_millis(800),
        state.runs.desktop.close_session(),
    )
    .await;
    let _ = tokio::time::timeout(
        std::time::Duration::from_millis(800),
        state.runs.browser_cdp.close_session(),
    )
    .await;
    let _ = tokio::time::timeout(
        std::time::Duration::from_millis(600),
        state.runs.mcp.disconnect_all(),
    )
    .await;
    {
        let mut p = state.preview.lock().await;
        p.stop_all();
    }
    if let Ok(conn) = state.db.conn.lock() {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    state.runs.shutdown_notify.notify_waiters();
    Ok(Json(json!({ "ok": true, "shutting_down": true })))
}

async fn api_cloud_runs_handoff(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::cloud_sync::handoff_active_local_runs_to_cloud(&state.db, &state.runs)
        .await
        .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_computer_state(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    Ok(Json(json!({ "state": state.runs.desktop.get_state() })))
}

async fn api_computer_overlay_state(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    Ok(Json(json!({
        "state": state.runs.desktop.overlay_state(),
        "any_active_run": state.runs.has_any_active_run(),
    })))
}

async fn api_computer_active_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.get_state();
    Ok(Json(json!({
        "ok": true,
        "any_active_run": state.runs.has_any_active_run(),
        "active_run_count": state.runs.active_run_count(),
        "computer_active": st.active,
        "skydive_live": st.skydive_live,
    })))
}

async fn api_computer_stream(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<EventsQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, (StatusCode, Json<Value>)> {
    if let Some(expected) = &state.auth_token {
        let header_tok = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "));
        let query_tok = q.token.as_deref();
        if header_tok != Some(expected.as_str()) && query_tok != Some(expected.as_str()) {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Unauthorized SSE request (runtime token mismatch)" })),
            ));
        }
    }

    let mut rx = state.runs.desktop.subscribe_overlay();
    let initial = state.runs.desktop.overlay_state();
    let desktop = state.runs.desktop.clone();
    let shutdown = state.runs.shutdown_notify.clone();
    let stream = async_stream::stream! {
        if let Ok(ev) = Event::default().event("overlay").json_data(&initial) {
            yield Ok(ev);
        }
        loop {
            tokio::select! {
                _ = shutdown.notified() => break,
                res = rx.recv() => {
                    match res {
                        Ok(ov) => {
                            if let Ok(ev) = Event::default().event("overlay").json_data(&ov) {
                                yield Ok(ev);
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            let ov = desktop.overlay_state();
                            if let Ok(ev) = Event::default().event("overlay").json_data(&ov) {
                                yield Ok(ev);
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

async fn api_computer_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let confirmed = body.get("confirmed").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut urls: Vec<String> = Vec::new();
    if let Some(u) = body.get("url").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        urls.push(u.trim().to_string());
    } else if body
        .get("action")
        .and_then(|v| v.as_str())
        .is_some_and(|a| a.trim().eq_ignore_ascii_case("search_web"))
    {
        urls.push("https://duckduckgo.com/".to_string());
    }
    if let Some(actions) = body.get("actions").and_then(|v| v.as_array()) {
        for st in actions {
            if let Some(u) = st.get("url").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
                urls.push(u.trim().to_string());
            } else if st
                .get("action")
                .and_then(|v| v.as_str())
                .is_some_and(|a| a.trim().eq_ignore_ascii_case("search_web"))
            {
                urls.push("https://duckduckgo.com/".to_string());
            }
        }
    }
    let has_browser_url_action = body
        .get("mode")
        .and_then(|v| v.as_str())
        .is_some_and(|m| m.trim().eq_ignore_ascii_case("browser"))
        || body
            .get("action")
            .and_then(|v| v.as_str())
            .is_some_and(|a| {
                matches!(
                    a.trim().to_ascii_lowercase().as_str(),
                    "open_url" | "search_web"
                )
            })
        || body
            .get("actions")
            .and_then(|v| v.as_array())
            .is_some_and(|arr| {
                arr.iter().any(|st| {
                    st.get("mode")
                        .and_then(|v| v.as_str())
                        .is_some_and(|m| m.trim().eq_ignore_ascii_case("browser"))
                        || st.get("action").and_then(|v| v.as_str()).is_some_and(|a| {
                            matches!(
                                a.trim().to_ascii_lowercase().as_str(),
                                "open_url" | "search_web"
                            )
                        })
                })
            });
    if urls.is_empty() {
        let cur = state.runs.desktop.get_state().active_url;
        let cur_trimmed = cur.trim();
        let cur_lower = cur_trimmed.to_ascii_lowercase();
        let cur_is_http = cur_lower.starts_with("http://") || cur_lower.starts_with("https://");
        if !cur_trimmed.is_empty()
            && !cur_trimmed.eq_ignore_ascii_case("about:blank")
            && (has_browser_url_action || cur_is_http)
        {
            urls.push(cur);
        }
    }
    for u in &urls {
        browser_cdp::validate_browser_url(u, confirmed).map_err(|e| {
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": e.to_string(), "requires_confirmation": true })),
            )
        })?;
    }
    let url_refs: Vec<&str> = urls.iter().map(|s| s.as_str()).collect();
    let mut joined_action = String::new();
    let mut joined_selector = String::new();
    let mut joined_text = String::new();
    crate::engine::collect_computer_step_safety_fields(
        &body,
        &mut joined_action,
        &mut joined_selector,
        &mut joined_text,
    );
    if let Some(actions) = body.get("actions").and_then(|v| v.as_array()) {
        for st in actions {
            crate::engine::collect_computer_step_safety_fields(
                st,
                &mut joined_action,
                &mut joined_selector,
                &mut joined_text,
            );
        }
    }
    let safety = browser_cdp::classify_browser_or_computer_action(
        &url_refs,
        &joined_action,
        &joined_selector,
        &joined_text,
        confirmed,
    );
    if safety.is_dangerous_external {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": safety.reason.unwrap_or_else(|| "Dangerous external computer action requires confirmed=true".into()),
                "requires_confirmation": true,
            })),
        ));
    }
    if body.get("actions").and_then(|v| v.as_array()).is_some() {
        let batch = state.runs.desktop.execute_batch(&body).await.map_err(err_resp)?;
        return Ok(Json(json!({
            "ok": batch.ok,
            "total_steps": batch.total_steps,
            "completed_steps": batch.completed_steps,
            "stopped_on_error": batch.stopped_on_error,
            "batch_jumped": batch.batch_jumped,
            "jump_reason": batch.jump_reason,
            "steered": batch.steered,
            "steer_instructions": batch.steer_instructions,
            "steps": batch.steps,
            "uia_cache": batch.uia_cache,
            "batch_cache_hits": batch.batch_cache_hits,
            "batch_cache_misses": batch.batch_cache_misses,
            "batch_cache_invalidations": batch.batch_cache_invalidations,
            "skydive": state.runs.desktop.skydive_telemetry_snapshot(),
            "state": batch.final_state,
        })));
    }
    let st = state.runs.desktop.execute_action(&body).await.map_err(err_resp)?;
    Ok(Json(json!({ "state": st })))
}

#[derive(Deserialize)]
struct ComputerVisibilityBody {
    visible: bool,
}

async fn api_computer_visibility(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ComputerVisibilityBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.set_visibility(body.visible);
    Ok(Json(json!({ "state": st })))
}

async fn api_computer_close(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.close_session().await.map_err(err_resp)?;
    Ok(Json(json!({ "state": st })))
}

async fn api_abort_active_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let reason = body
        .as_ref()
        .and_then(|Json(v)| v.get("reason").and_then(|r| r.as_str()))
        .unwrap_or("operator_abort")
        .to_string();
    let canceled = state.runs.abort_active_runs(&reason).await;
    Ok(Json(json!({ "ok": true, "reason": reason, "canceled_run_ids": canceled })))
}

async fn api_computer_set_annotations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let shapes: Vec<crate::computer_use::AnnotationShape> = if let Some(arr) = body.get("annotations") {
        serde_json::from_value(arr.clone()).map_err(|e| err_resp(anyhow::anyhow!("Invalid annotations payload: {e}")))?
    } else if body.is_object() && (body.get("kind").is_some() || body.get("shape").is_some()) {
        vec![serde_json::from_value(body).map_err(|e| err_resp(anyhow::anyhow!("Invalid annotation payload: {e}")))?]
    } else {
        Vec::new()
    };
    let st = state.runs.desktop.set_annotations(shapes);
    Ok(Json(json!({
        "ok": true,
        "annotations": st.annotations,
        "state": st,
    })))
}

async fn api_computer_clear_annotations(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.clear_annotations();
    Ok(Json(json!({ "ok": true, "cleared": true, "state": st })))
}

async fn api_computer_show_caption(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let text = body
        .get("text")
        .or_else(|| body.get("message"))
        .or_else(|| body.get("caption"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if text.is_empty() {
        return Err(err_resp(anyhow::anyhow!("caption text cannot be empty")));
    }
    let duration_ms = body.get("duration_ms").and_then(|v| v.as_u64());
    let tone = body.get("tone").and_then(|v| v.as_str()).unwrap_or("info");
    let (caption, st) = state.runs.desktop.show_caption(text, duration_ms, tone);
    Ok(Json(json!({
        "ok": true,
        "caption": caption,
        "state": st,
    })))
}

async fn api_computer_clear_caption(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.clear_caption();
    Ok(Json(json!({ "ok": true, "cleared": true, "state": st })))
}

async fn api_computer_steer(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let msg = body
        .get("message")
        .or_else(|| body.get("instruction"))
        .or_else(|| body.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if msg.is_empty() {
        return Err(err_resp(anyhow::anyhow!("steer message cannot be empty")));
    }
    let source = body.get("source").and_then(|v| v.as_str()).unwrap_or("text");
    let run_id = body
        .get("run_id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    if let Some(ref rid) = run_id {
        if !state.runs.desktop.controls_desktop(rid) {
            return Err((StatusCode::CONFLICT, Json(json!({"error": "Desktop run is no longer active"}))));
        }
    }
    let instruction = state.runs.desktop.enqueue_steer(msg, source, run_id);
    let drain = body.get("drain").and_then(|v| v.as_bool()).unwrap_or(false);
    let drained = if drain {
        Some(state.runs.desktop.drain_pending_steers())
    } else {
        None
    };
    let st = state.runs.desktop.get_state();
    Ok(Json(json!({
        "ok": true,
        "steered": true,
        "steer_pending": state.runs.desktop.is_steer_pending(),
        "pending_count": st.pending_steer_count,
        "instruction": instruction,
        "drained": drained,
        "state": st,
    })))
}

async fn api_computer_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let report = state.runs.desktop.probe_permissions();
    Ok(Json(json!({
        "ok": true,
        "platform": report.platform,
        "screen_capture_ready": report.screen_capture.ready,
        "capture_backend": report.screen_capture.preferred_backend,
        "dxgi_ready": report.screen_capture.dxgi_available,
        "gdi_fallback_ready": report.screen_capture.gdi_available,
        "is_elevated": report.elevation.is_elevated,
        "uipi_restricted": report.elevation.uipi_restricted,
        "microphone_settings_uri": report.microphone.settings_uri,
        "screen_capture": report.screen_capture,
        "elevation": report.elevation,
        "microphone": report.microphone,
        "settings_uri": report.microphone.settings_uri,
    })))
}

async fn api_computer_set_cursor_speed(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let speed = body.get("cursor_speed").and_then(|v| v.as_str()).unwrap_or("guided");
    let st = state.runs.desktop.set_cursor_speed(speed);
    Ok(Json(json!({ "state": st })))
}

async fn api_computer_state_noop(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.get_state();
    Ok(Json(json!({ "state": st })))
}

async fn api_computer_skydive_start(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.start_skydive_live_feed();
    Ok(Json(json!({
        "ok": true,
        "state": st,
        "skydive": state.runs.desktop.skydive_telemetry_snapshot(),
    })))
}

async fn api_computer_skydive_stop(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let st = state.runs.desktop.stop_skydive_live_feed();
    Ok(Json(json!({
        "ok": true,
        "state": st,
        "skydive": state.runs.desktop.skydive_telemetry_snapshot(),
    })))
}

async fn api_computer_live_frame(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<BTreeMap<String, String>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let include_image = q
        .get("include_image")
        .map(|s| s != "0" && s != "false")
        .unwrap_or(true);
    let since_seq: Option<u64> = q
        .get("since_seq")
        .and_then(|s| s.trim().parse::<u64>().ok());
    let snap_opt = state
        .runs
        .desktop
        .latest_skydive_frame_with_opts(false, false, since_seq)
        .await
        .map_err(err_resp)?;
    let telem = state.runs.desktop.skydive_telemetry_snapshot();
    let st = state.runs.desktop.get_state();
    let Some(snap) = snap_opt else {
        let cur_seq = state.runs.desktop.current_frame_seq();
        return Ok(Json(json!({
            "ok": true,
            "changed": false,
            "frame_changed": false,
            "frame_seq": cur_seq,
            "active": st.active,
            "skydive_live": st.skydive_live,
            "fps": st.stream_fps,
            "window_title": st.active_window_title,
            "cursor_x": st.screen_cursor_x,
            "cursor_y": st.screen_cursor_y,
            "data_url": Value::Null,
            "skydive": telem,
        })));
    };
    let mut payload = json!({
        "ok": true,
        "changed": snap.frame_changed,
        "frame_seq": snap.frame_seq,
        "active": st.active,
        "skydive_live": st.skydive_live,
        "fps": st.stream_fps,
        "width": snap.width,
        "height": snap.height,
        "jpeg_bytes": snap.jpeg_bytes,
        "jpeg_kb": (snap.jpeg_bytes + 1023) / 1024,
        "luma_diff": snap.luma_diff,
        "dhash": format!("{:016x}", snap.dhash),
        "frame_changed": snap.frame_changed,
        "window_title": snap.window_title,
        "cursor_x": st.screen_cursor_x,
        "cursor_y": st.screen_cursor_y,
        "captured_at": snap.captured_at,
        "skydive": telem,
    });
    if include_image {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("data_url".into(), json!(snap.data_url));
        }
    }
    Ok(Json(payload))
}

async fn api_computer_reflex(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let cmd = body
        .get("command")
        .or_else(|| body.get("prompt"))
        .or_else(|| body.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if cmd.is_empty() {
        return Err(err_resp(anyhow::anyhow!("command is required")));
    }
    match state
        .runs
        .desktop
        .execute_local_reflex(&state.runs.phone_bridge, cmd)
        .await
    {
        None => Ok(Json(json!({
            "ok": true,
            "matched": false,
            "gear": "fast",
        }))),
        Some(Ok(mut val)) => {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("matched".into(), json!(true));
            }
            Ok(Json(val))
        }
        Some(Err(e)) => Err(err_resp(e)),
    }
}

async fn api_skydive_live_capabilities(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let has_gemini_key = load_provider_key(&state.db, "gemini")
        .ok()
        .flatten()
        .is_some_and(|k| !k.trim().is_empty())
        || std::env::var("GEMINI_API_KEY").is_ok_and(|k| !k.trim().is_empty());
    Ok(Json(json!({
        "supported": true,
        "active": state.gemini_live.is_active(),
        "models": ["gemini-live-1", "gemini-4-live"],
        "has_gemini_key": has_gemini_key,
        "transport": "bidi_ws",
    })))
}

async fn api_skydive_live_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let key_opt = load_provider_key(&state.db, "gemini")
        .ok()
        .flatten()
        .filter(|k| !k.trim().is_empty())
        .or_else(|| {
            std::env::var("GEMINI_API_KEY")
                .ok()
                .filter(|k| !k.trim().is_empty())
        });
    let Some(api_key) = key_opt else {
        return Ok(Json(json!({
            "ok": false,
            "active": false,
            "reason": "gemini_api_key_missing",
        })));
    };
    let sys_inst = body
        .as_ref()
        .and_then(|Json(v)| v.get("system_instruction").and_then(|s| s.as_str()))
        .unwrap_or("You are Gemini Minis Skydive live desktop & phone co-pilot. Act crisply via tools without filler.")
        .to_string();
    match state
        .gemini_live
        .start_with_key(
            api_key,
            state.runs.desktop.clone(),
            state.runs.phone_bridge.clone(),
            sys_inst,
        )
        .await
    {
        Ok((_tx, model)) => {
            state.runs.desktop.start_skydive_live_feed();
            Ok(Json(json!({
                "ok": true,
                "active": true,
                "model": model,
            })))
        }
        Err(e) => Ok(Json(json!({
            "ok": false,
            "active": false,
            "error": e.to_string(),
        }))),
    }
}

async fn api_skydive_live_stop(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    state.gemini_live.stop().await;
    Ok(Json(json!({
        "ok": true,
        "active": false,
    })))
}

async fn api_skydive_live_ws(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<BTreeMap<String, String>>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, (StatusCode, Json<Value>)> {
    if let Some(expected) = &state.auth_token {
        let q_tok = q.get("token").map(String::as_str).unwrap_or("");
        let h_tok = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .unwrap_or("");
        if q_tok != expected && h_tok != expected {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Unauthorized request (runtime token mismatch)" })),
            ));
        }
    }
    let mut rx = state.gemini_live.subscribe();
    let active_now = state.gemini_live.is_active();
    let shutdown = state.runs.shutdown_notify.clone();
    let stream = async_stream::stream! {
        if let Ok(ev) = Event::default().event("live_status").json_data(json!({ "active": active_now })) {
            yield Ok(ev);
        }
        loop {
            tokio::select! {
                _ = shutdown.notified() => break,
                res = rx.recv() => {
                    match res {
                        Ok(msg) => {
                            if let Ok(ev) = Event::default().event("live_event").json_data(&msg) {
                                yield Ok(ev);
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    };
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

async fn api_computer_voice_onset(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let hold_ms = body
        .as_ref()
        .and_then(|Json(v)| v.get("hold_ms").and_then(|m| m.as_u64()))
        .unwrap_or(1500);
    let st = state.runs.desktop.notify_voice_onset(hold_ms);
    Ok(Json(json!({
        "ok": true,
        "state": st,
        "skydive": state.runs.desktop.skydive_telemetry_snapshot(),
    })))
}

async fn api_phone_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    Ok(Json(state.runs.phone_bridge.refresh_status().await))
}

async fn api_phone_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if let Some(auto) = body.get("auto_install_apk").and_then(|v| v.as_bool()) {
        state.runs.phone_bridge.set_auto_install_apk(auto).map_err(err_resp)?;
    }
    Ok(Json(state.runs.phone_bridge.refresh_status().await))
}

async fn api_phone_install_adb(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let out = state.runs.phone_bridge.install_adb_tools().await.map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_pair_wireless(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let host_port = body.get("host_port").and_then(|v| v.as_str()).unwrap_or("");
    let code = body.get("code").and_then(|v| v.as_str()).unwrap_or("");
    let out = state
        .runs
        .phone_bridge
        .pair_wireless_adb(host_port, code)
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_connect_wireless(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let host_port = body.get("host_port").and_then(|v| v.as_str()).unwrap_or("");
    let out = state
        .runs
        .phone_bridge
        .connect_wireless_adb(host_port)
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_install_apk(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let val = body.map(|Json(v)| v).unwrap_or(json!({}));
    let serial = val.get("serial").and_then(|v| v.as_str());
    let allow_dl = val.get("allow_download").and_then(|v| v.as_bool()).unwrap_or(true);
    let out = state
        .runs
        .phone_bridge
        .install_companion_apk(serial, allow_dl)
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_setup_accessibility(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let val = body.map(|Json(v)| v).unwrap_or(json!({}));
    let serial = val.get("serial").and_then(|v| v.as_str());
    let grant = val
        .get("grant_permissions")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let out = state
        .runs
        .phone_bridge
        .setup_accessibility_via_adb(serial, grant)
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_wifi_pair(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ip = body.get("ip").and_then(|v| v.as_str()).unwrap_or("");
    let port = body
        .get("port")
        .and_then(|v| v.as_u64())
        .and_then(|n| u16::try_from(n).ok())
        .unwrap_or(crate::phone_bridge::COMPANION_BRIDGE_PORT);
    let pin = body.get("pin").and_then(|v| v.as_str()).unwrap_or("");
    let name = body.get("name").and_then(|v| v.as_str());
    let out = state
        .runs
        .phone_bridge
        .pair_wifi_companion(ip, port, pin, name)
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let op = body.get("op").and_then(|v| v.as_str()).unwrap_or("action");
    let out = state
        .runs
        .phone_bridge
        .execute_phone_tool(op, &body)
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_qr_session(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let out = state
        .runs
        .phone_bridge
        .create_qr_pairing_session(crate::phone_bridge::DESKTOP_LAN_MESH_PORT)
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_devices_forget(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let device_id = body
        .as_ref()
        .and_then(|Json(v)| v.get("device_id").and_then(|s| s.as_str()))
        .map(String::from);
    let all_offline = body
        .as_ref()
        .and_then(|Json(v)| v.get("all_offline").and_then(|b| b.as_bool()))
        .unwrap_or(false);
    let out = state
        .runs
        .phone_bridge
        .forget_device(device_id.as_deref(), all_offline)
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_phone_wifi_discover(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let out = state
        .runs
        .phone_bridge
        .discover_wifi_phones()
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_pet_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;

    let latest_run: Option<(String, String, String, String, String, Option<String>)> = conn
        .query_row(
            "SELECT r.id, r.conversation_id, r.bot_id, r.status, r.goal, r.ended_at
             FROM runs r ORDER BY r.started_at DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .ok();

    let last_msg: Option<(String, String, String)> = conn
        .query_row(
            "SELECT m.conversation_id, m.content, m.created_at FROM messages m
             WHERE m.role = 'assistant' ORDER BY m.created_at DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok();

    let bot_id = match latest_run.as_ref().map(|r| r.2.as_str()) {
        Some(raw) if !raw.trim().is_empty() => raw.to_string(),
        _ => {
            let has_coord_avatar: bool = conn
                .query_row(
                    "SELECT 1 FROM settings WHERE scope = 'global' AND key = 'bot_avatar:bot_koordinator' LIMIT 1",
                    [],
                    |_| Ok(true),
                )
                .unwrap_or(false);
            if has_coord_avatar {
                "bot_koordinator".to_string()
            } else {
                "direct_model".to_string()
            }
        }
    };

    let (bot_name, avatar_raw): (String, Option<String>) = if bot_id == "direct_model" {
        let av: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE scope = 'global' AND key = 'bot_avatar:direct_model' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .ok();
        let default_spark = serde_json::json!({ "shape": "spark", "finish": "gemini_spark" }).to_string();
        ("Spark".into(), Some(av.unwrap_or(default_spark)))
    } else {
        let bname: String = conn
            .query_row("SELECT name FROM bots WHERE id = ?1 LIMIT 1", params![bot_id], |r| r.get(0))
            .unwrap_or_else(|_| "Spark".into());
        let av: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE scope = 'global' AND key = ?1 LIMIT 1",
                params![format!("bot_avatar:{bot_id}")],
                |r| r.get(0),
            )
            .ok();
        (bname, av)
    };

    let run_status = latest_run.as_ref().map(|r| r.3.as_str()).unwrap_or("idle");
    let mood = match run_status {
        "queued" | "retrying" | "planning" => "thinking",
        "running" => "working",
        "waiting_approval" | "waiting_handover" | "waiting_choice" => "waiting",
        "failed" | "interrupted" | "error" => "error",
        "completed" => "happy",
        _ => "idle",
    };

    let desktop_st = state.runs.desktop.get_state();

    Ok(Json(json!({
        "bot_id": bot_id,
        "bot_name": bot_name,
        "avatar": avatar_raw.and_then(|s| serde_json::from_str::<Value>(&s).ok()),
        "mood": mood,
        "run": latest_run.map(|r| json!({
            "id": r.0,
            "conversation_id": r.1,
            "status": r.3,
            "goal": r.4,
            "ended_at": r.5,
        })),
        "latest_reply": last_msg.map(|m| json!({
            "conversation_id": m.0,
            "preview": m.1.chars().take(180).collect::<String>(),
            "created_at": m.2,
        })),
        "computer_active": desktop_st.active,
        "computer_visible": desktop_st.visible_in_ui,
    })))
}

async fn proxy_cloud_json(
    db: &Database,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let mut jwt = ensure_cloud_access_token(db).await.map_err(|e| {
        let msg = e.to_string();
        let code = if msg.to_ascii_lowercase().contains("sign in with google") {
            StatusCode::UNAUTHORIZED
        } else {
            StatusCode::BAD_GATEWAY
        };
        (code, Json(json!({ "error": msg })))
    })?;

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(95))
        .build()
        .map_err(|e| err_resp(e.into()))?;

    let url = format!("{}{}", cloud_base_url(), path);
    let body_bytes = match body {
        Some(ref b) => serde_json::to_vec(b).unwrap_or_default(),
        None => Vec::new(),
    };
    let mut refreshed = false;
    loop {
        let proof_headers = crate::google_auth::build_cloud_proof_headers(
            db,
            method.as_str(),
            path,
            &body_bytes,
        );
        let mut req = client
            .request(method.clone(), &url)
            .headers(proof_headers)
            .bearer_auth(&jwt);
        if body.is_some() {
            req = req
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body_bytes.clone());
        }
        let resp = req.send().await.map_err(|e| {
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": format!("Cloud connection error: {e}") })),
            )
        })?;

        let st = resp.status();
        let raw = resp.text().await.unwrap_or_default();
        if (st.as_u16() == 401
            || crate::google_auth::is_retryable_cloud_proof_error(st.as_u16(), &raw))
            && !refreshed
        {
            refreshed = true;
            jwt = force_refresh_cloud_access_token(db)
                .await
                .map_err(|e| (StatusCode::UNAUTHORIZED, Json(json!({ "error": e.to_string() }))))?;
            continue;
        }
        let parsed_val: Option<Value> = serde_json::from_str(&raw).ok();

        if !st.is_success() {
            let msg = extract_cloud_error_message(&raw);
            let final_msg = if msg.is_empty() {
                format!("Cloud request failed ({})", st.as_u16())
            } else {
                msg
            };
            let err_json = match parsed_val {
                Some(Value::Object(mut obj)) => {
                    obj.insert("error".to_string(), json!(final_msg));
                    Value::Object(obj)
                }
                _ => json!({ "error": final_msg }),
            };
            let ax_status = StatusCode::from_u16(st.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            return Err((ax_status, Json(err_json)));
        }

        let val = parsed_val.unwrap_or_else(|| json!({ "ok": true }));
        return Ok(Json(val));
    }
}

fn cloud_default_plans() -> Value {
    json!([
        {
            "code": "basic",
            "name": "Basic",
            "price_label": "Free",
            "price_uzs": 0,
            "daily_token_limit": 5_000_000u64,
            "daily_image_limit": 3u64,
            "daily_deepdive_minutes_limit": 10u64,
            "multiplier_label": "5M tokens/day"
        },
        {
            "code": "pro",
            "name": "Pro",
            "price_label": "20k UZS / mo",
            "price_uzs": 20_000,
            "daily_token_limit": 25_000_000u64,
            "daily_image_limit": 20u64,
            "daily_deepdive_minutes_limit": 60u64,
            "multiplier_label": "25M tokens/day (1x)"
        },
        {
            "code": "max",
            "name": "Max",
            "price_label": "100k UZS / mo",
            "price_uzs": 100_000,
            "daily_token_limit": 125_000_000u64,
            "daily_image_limit": 60u64,
            "daily_deepdive_minutes_limit": 240u64,
            "multiplier_label": "125M tokens/day (5x Pro)"
        },
        {
            "code": "ultra",
            "name": "Ultra",
            "price_label": "200k UZS / mo",
            "price_uzs": 200_000,
            "daily_token_limit": 500_000_000u64,
            "daily_image_limit": 200u64,
            "daily_deepdive_minutes_limit": 600u64,
            "multiplier_label": "500M tokens/day (20x Pro)"
        }
    ])
}

async fn api_cloud_account(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let cloud_url = cloud_base_url();
    if !has_cloud_or_google_auth(&state.db) {
        return Ok(Json(json!({
            "signed_in": false,
            "is_admin": false,
            "is_unlimited": false,
            "plan_code": "basic",
            "plan_name": "Basic",
            "price_label": "Free",
            "price_uzs": 0,
            "tokens_used_today": 0,
            "daily_token_limit": 5_000_000u64,
            "daily_deepdive_minutes_limit": 10u64,
            "daily_deepdive_seconds_limit": 600u64,
            "deepdive_seconds_used_today": 0u64,
            "deepdive_seconds_remaining_today": 600u64,
            "deepdive_percent_used": 0,
            "multiplier_label": "5M tokens/day",
            "percent_used": 0,
            "cloud_url": cloud_url,
            "cloud_error": Value::Null,
            "plans": cloud_default_plans(),
        })));
    }

    let fetched = match proxy_cloud_json(&state.db, reqwest::Method::GET, "/v1/account/quota", None).await {
        Ok(Json(v)) => Ok(v),
        Err((StatusCode::NOT_FOUND, _)) => {
            proxy_cloud_json(&state.db, reqwest::Method::GET, "/v1/account", None)
                .await
                .map(|Json(v)| v)
        }
        Err(e) => Err(e),
    };

    let mut res = match fetched {
        Ok(v) => v,
        Err((_, Json(err_val))) => {
            let err_msg = err_val["error"]
                .as_str()
                .unwrap_or("Cloud server is currently unreachable.")
                .to_string();
            let (local_email, local_name) = {
                let conn = state.db.conn.lock().ok();
                conn.and_then(|c| {
                    c.query_row(
                        "SELECT value FROM settings WHERE scope = 'global' AND key = 'google_oauth_profile' LIMIT 1",
                        [],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                })
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .map(|p| {
                    (
                        p["email"].as_str().map(|s| s.to_string()),
                        p["name"].as_str().map(|s| s.to_string()),
                    )
                })
                .unwrap_or((None, None))
            };
            return Ok(Json(json!({
                "signed_in": true,
                "email": local_email,
                "name": local_name,
                "display_name": local_name,
                "is_admin": false,
                "is_unlimited": false,
                "plan_code": "basic",
                "plan_name": "Basic",
                "price_label": "Free",
                "price_uzs": 0,
                "tokens_used_today": 0,
                "daily_token_limit": 5_000_000u64,
                "daily_deepdive_minutes_limit": 10u64,
                "daily_deepdive_seconds_limit": 600u64,
                "deepdive_seconds_used_today": 0u64,
                "deepdive_seconds_remaining_today": 600u64,
                "deepdive_percent_used": 0,
                "multiplier_label": "5M tokens/day",
                "percent_used": 0,
                "cloud_url": cloud_url,
                "cloud_error": err_msg,
                "plans": cloud_default_plans(),
            })));
        }
    };

    if let Some(obj) = res.as_object_mut() {
        obj.entry("signed_in".to_string()).or_insert_with(|| json!(true));
        obj.entry("cloud_url".to_string()).or_insert_with(|| json!(cloud_url));
        obj.entry("cloud_error".to_string()).or_insert_with(|| Value::Null);
        obj.entry("plans".to_string()).or_insert_with(cloud_default_plans);
    }
    Ok(Json(res))
}

#[derive(Deserialize)]
struct CloudRedeemBody {
    code: String,
}

async fn api_cloud_redeem(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloudRedeemBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let trimmed = body.code.trim();
    if trimmed.is_empty() {
        return Err(err_resp(anyhow::anyhow!("Redeem code cannot be empty")));
    }
    proxy_cloud_json(
        &state.db,
        reqwest::Method::POST,
        "/v1/billing/redeem",
        Some(json!({ "code": trimmed })),
    )
    .await
}

#[derive(Deserialize)]
struct CloudAdminGrantPlanBody {
    email: String,
    plan_code: String,
    duration_days: Option<i64>,
}

async fn api_cloud_admin_grant_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloudAdminGrantPlanBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut payload = json!({
        "email": body.email.trim(),
        "plan_code": body.plan_code.trim(),
    });
    if let Some(days) = body.duration_days {
        payload["duration_days"] = json!(days);
    }
    proxy_cloud_json(
        &state.db,
        reqwest::Method::POST,
        "/v1/admin/grant-plan",
        Some(payload),
    )
    .await
}

#[derive(Deserialize)]
struct CloudAdminCreateCodeBody {
    plan_code: String,
    duration_days: Option<i64>,
    target_email: Option<String>,
}

async fn api_cloud_admin_create_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CloudAdminCreateCodeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut payload = json!({
        "plan_code": body.plan_code.trim(),
    });
    if let Some(days) = body.duration_days {
        payload["duration_days"] = json!(days);
    }
    if let Some(email) = body.target_email.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        payload["target_email"] = json!(email);
    }
    proxy_cloud_json(
        &state.db,
        reqwest::Method::POST,
        "/v1/admin/codes",
        Some(payload),
    )
    .await
}

async fn api_cloud_admin_list_codes(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    proxy_cloud_json(&state.db, reqwest::Method::GET, "/v1/admin/codes", None).await
}

async fn api_cloud_admin_users(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let path = match raw_query {
        Some(q) if !q.is_empty() => format!("/v1/admin/users?{q}"),
        _ => "/v1/admin/users".to_string(),
    };
    proxy_cloud_json(&state.db, reqwest::Method::GET, &path, None).await
}

async fn api_cloud_admin_user_chats(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(user_id): AxPath<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let encoded_uid: String =
        url::form_urlencoded::byte_serialize(user_id.as_bytes()).collect();
    let path = match raw_query {
        Some(q) if !q.is_empty() => format!("/v1/admin/users/{encoded_uid}/chats?{q}"),
        _ => format!("/v1/admin/users/{encoded_uid}/chats"),
    };
    proxy_cloud_json(&state.db, reqwest::Method::GET, &path, None).await
}

async fn api_cloud_admin_chats(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let path = match raw_query {
        Some(q) if !q.is_empty() => format!("/v1/admin/chats?{q}"),
        _ => "/v1/admin/chats".to_string(),
    };
    proxy_cloud_json(&state.db, reqwest::Method::GET, &path, None).await
}

async fn api_cloud_admin_revoke_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(device_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let encoded_did: String =
        url::form_urlencoded::byte_serialize(device_id.as_bytes()).collect();
    let path = format!("/v1/admin/devices/{encoded_did}/revoke");
    proxy_cloud_json(&state.db, reqwest::Method::POST, &path, Some(json!({}))).await
}

async fn api_cloud_admin_providers_health(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    proxy_cloud_json(&state.db, reqwest::Method::GET, "/v1/admin/providers/health", None).await
}

async fn api_cloud_admin_providers_routing_get(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    proxy_cloud_json(&state.db, reqwest::Method::GET, "/v1/admin/providers/routing", None).await
}

async fn api_cloud_admin_providers_routing_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    proxy_cloud_json(&state.db, reqwest::Method::PUT, "/v1/admin/providers/routing", Some(body)).await
}

#[derive(Deserialize)]
struct SquadBody {
    #[serde(alias = "preset")]
    preset_id: String,
}

async fn api_create_bot_squad(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<SquadBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = create_bot_squad(&state.db, &body.preset_id).map_err(err_resp)?;
    let bots: Vec<_> = items.iter().map(|i| i.bot.clone()).collect();
    let created_count = items.iter().filter(|i| i.created).count();
    Ok(Json(json!({
        "ok": true,
        "bots": bots,
        "items": items,
        "created_count": created_count,
    })))
}

#[derive(Deserialize)]
struct SaveAvatarBody {
    shape: String,
    finish: String,
}

async fn api_save_bot_avatar(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(body): Json<SaveAvatarBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    save_bot_avatar(&state.db, &id, &body.shape, &body.finish).map_err(err_resp)?;
    Ok(Json(json!({
        "ok": true,
        "bot_id": id,
        "avatar": { "shape": body.shape, "finish": body.finish }
    })))
}

#[derive(Deserialize)]
struct RewindForkBody {
    message_id: String,
}

fn rfc3339_gt(a: &str, b: &str) -> bool {
    match (
        chrono::DateTime::parse_from_rfc3339(a),
        chrono::DateTime::parse_from_rfc3339(b),
    ) {
        (Ok(da), Ok(db)) => da > db,
        _ => a > b,
    }
}

fn rfc3339_eq(a: &str, b: &str) -> bool {
    match (
        chrono::DateTime::parse_from_rfc3339(a),
        chrono::DateTime::parse_from_rfc3339(b),
    ) {
        (Ok(da), Ok(db)) => da == db,
        _ => a == b,
    }
}

async fn api_rewind_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(conv_id): AxPath<String>,
    Json(body): Json<RewindForkBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (target_created_at, target_role, trimmed_ids, snapshot_rows): (
        String,
        String,
        Vec<String>,
        Vec<(String, Option<String>, String, String)>,
    ) = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let (rowid, created_at, role): (i64, String, String) = conn
            .query_row(
                "SELECT rowid, created_at, role FROM messages WHERE id = ?1 AND conversation_id = ?2 LIMIT 1",
                params![body.message_id, conv_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|_| {
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "Target message not found in conversation" })),
                )
            })?;

        let mut all_msgs_stmt = conn
            .prepare("SELECT id, rowid, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC")
            .map_err(|e| err_resp(e.into()))?;
        let trimmed_ids: Vec<String> = all_msgs_stmt
            .query_map(params![conv_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))
            })
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .filter(|(_, r_id, c_at)| {
                rfc3339_gt(c_at, &created_at) || (rfc3339_eq(c_at, &created_at) && *r_id > rowid)
            })
            .map(|(id, _, _)| id)
            .collect();

        let mut snap_stmt = conn
            .prepare(
                "SELECT id, message_id, content_text, created_at FROM artifacts WHERE conversation_id = ?1 AND kind = 'pre_edit_snapshot' ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| err_resp(e.into()))?;
        let snaps: Vec<(String, Option<String>, String, String)> = snap_stmt
            .query_map(params![conv_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .collect();
        (created_at, role, trimmed_ids, snaps)
    };

    let trimmed_set: std::collections::HashSet<&str> = trimmed_ids.iter().map(String::as_str).collect();
    let mut earliest_per_file: std::collections::BTreeMap<(String, String), (bool, String)> =
        std::collections::BTreeMap::new();
    let mut consumed_artifact_ids: Vec<String> = Vec::new();

    for (art_id, msg_id_opt, content_json, art_created_at) in &snapshot_rows {
        let matches_trimmed = msg_id_opt
            .as_deref()
            .is_some_and(|mid| trimmed_set.contains(mid));
        let matches_user_turn =
            target_role == "user" && msg_id_opt.as_deref() == Some(body.message_id.as_str());
        let matches_newer_time = rfc3339_gt(art_created_at, &target_created_at);
        if !(matches_trimmed || matches_user_turn || matches_newer_time) {
            continue;
        }
        consumed_artifact_ids.push(art_id.clone());
        if let Ok(v) = serde_json::from_str::<Value>(content_json) {
            let Some(ws_root) = v.get("workspace_root").and_then(|x| x.as_str()) else {
                continue;
            };
            let Some(rel_path) = v.get("relative_path").and_then(|x| x.as_str()) else {
                continue;
            };
            let existed = v.get("existed").and_then(|x| x.as_bool()).unwrap_or(true);
            let old_content = v.get("content").and_then(|x| x.as_str()).unwrap_or("").to_string();
            earliest_per_file
                .entry((ws_root.to_string(), rel_path.to_string()))
                .or_insert((existed, old_content));
        }
    }

    let mut restored_files: Vec<String> = Vec::new();
    let mut deleted_files: Vec<String> = Vec::new();
    for ((ws_root, rel_path), (existed, old_content)) in earliest_per_file {
        let ws = Path::new(&ws_root);
        let Ok(abs) = resolve_within_workspace(ws, &rel_path) else {
            continue;
        };
        if existed {
            if let Some(parent) = abs.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            std::fs::write(&abs, old_content.as_bytes()).map_err(|e| err_resp(e.into()))?;
            crate::checkpoints::record_runtime_write(ws, &abs);
            restored_files.push(rel_path);
        } else if abs.exists() && abs.is_file() {
            std::fs::remove_file(&abs).map_err(|e| err_resp(e.into()))?;
            crate::checkpoints::record_runtime_write(ws, &abs);
            deleted_files.push(rel_path);
        }
    }

    let now = Utc::now().to_rfc3339();
    let remaining_messages = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        for mid in &trimmed_ids {
            conn.execute("DELETE FROM messages WHERE id = ?1", params![mid])
                .map_err(|e| err_resp(e.into()))?;
        }
        let mut run_stmt = conn
            .prepare("SELECT id, started_at FROM runs WHERE conversation_id = ?1")
            .map_err(|e| err_resp(e.into()))?;
        let newer_runs: Vec<String> = run_stmt
            .query_map(params![conv_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .filter(|(_, s_at)| rfc3339_gt(s_at, &target_created_at))
            .map(|(rid, _)| rid)
            .collect();
        for rid in newer_runs {
            let _ = conn.execute("DELETE FROM runs WHERE id = ?1", params![rid]);
        }
        for art_id in &consumed_artifact_ids {
            let _ = conn.execute("DELETE FROM artifacts WHERE id = ?1", params![art_id]);
        }
        let mut cp_stmt = conn
            .prepare("SELECT id, created_at FROM compaction_checkpoints WHERE conversation_id = ?1")
            .ok();
        if let Some(ref mut stmt) = cp_stmt {
            if let Ok(rows) = stmt.query_map(params![conv_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
                let cp_ids: Vec<String> = rows
                    .filter_map(|x| x.ok())
                    .filter(|(_, c_at)| rfc3339_gt(c_at, &target_created_at))
                    .map(|(cid, _)| cid)
                    .collect();
                for cid in cp_ids {
                    let _ = conn.execute("DELETE FROM compaction_checkpoints WHERE id = ?1", params![cid]);
                }
            }
        }
        let _ = conn.execute(
            "UPDATE conversations SET updated_at = ?2 WHERE id = ?1",
            params![conv_id, now],
        );
        load_conversation_messages_vec(&conn, &conv_id).unwrap_or_default()
    };

    Ok(Json(json!({
        "ok": true,
        "conversation_id": conv_id,
        "target_message_id": body.message_id,
        "restored_files": restored_files,
        "deleted_files": deleted_files,
        "removed_messages": trimmed_ids.len(),
        "messages": remaining_messages,
    })))
}

async fn api_fork_conversation(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(conv_id): AxPath<String>,
    Json(body): Json<RewindForkBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let (target_rowid, target_created_at): (i64, String) = conn
        .query_row(
            "SELECT rowid, created_at FROM messages WHERE id = ?1 AND conversation_id = ?2 LIMIT 1",
            params![body.message_id, conv_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| {
            (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "Target message not found in conversation" })),
            )
        })?;

    let (title, ws_id, bot_id, bot_ver, ws_root, prov_id, model_id): (
        String,
        Option<String>,
        Option<String>,
        Option<i64>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = conn
        .query_row(
            "SELECT title, workspace_id, bot_id, bot_version, workspace_root, provider_id, model_id FROM conversations WHERE id = ?1 LIMIT 1",
            params![conv_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)),
        )
        .map_err(|e| err_resp(e.into()))?;

    let fork_id = format!("conv_{}", uuid::Uuid::new_v4().simple());
    let now = Utc::now().to_rfc3339();
    let base_title: String = title.trim().chars().take(48).collect();
    let fork_title = if base_title.is_empty() {
        "Forked Chat".to_string()
    } else {
        format!("{base_title} (Fork)")
    };

    conn.execute(
        "INSERT INTO conversations(id, title, workspace_id, bot_id, bot_version, workspace_root, provider_id, model_id, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)",
        params![fork_id, fork_title, ws_id, bot_id, bot_ver, ws_root, prov_id, model_id, now],
    )
    .map_err(|e| err_resp(e.into()))?;

    let mut stmt = conn
        .prepare(
            "SELECT role, content, reasoning_summary, attachments_json, usage_json, bot_id, bot_name, worker_reports_json, citations_json, generated_images_json, created_at
             FROM messages
             WHERE conversation_id = ?1 AND (created_at < ?2 OR (created_at = ?2 AND rowid <= ?3))
             ORDER BY created_at ASC, rowid ASC",
        )
        .map_err(|e| err_resp(e.into()))?;
    let rows: Vec<(
        String,
        String,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
    )> = stmt
        .query_map(params![conv_id, target_created_at, target_rowid], |r| {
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
                r.get(10)?,
            ))
        })
        .map_err(|e| err_resp(e.into()))?
        .filter_map(|x| x.ok())
        .collect();
    drop(stmt);

    let copied_messages = rows.len();
    for (role, content, reasoning, att_json, usage_json, b_id, b_name, wr_json, cit_json, gi_json, c_at) in rows {
        let new_msg_id = format!("msg_{}", uuid::Uuid::new_v4().simple());
        conn.execute(
            "INSERT INTO messages(id, conversation_id, role, content, reasoning_summary, attachments_json, usage_json, bot_id, bot_name, worker_reports_json, citations_json, generated_images_json, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![
                new_msg_id,
                fork_id,
                role,
                content,
                reasoning,
                att_json,
                usage_json,
                b_id,
                b_name,
                wr_json,
                cit_json,
                gi_json,
                c_at
            ],
        )
        .map_err(|e| err_resp(e.into()))?;
    }

    let summary = query_conversation_summary(&conn, &fork_id).map_err(err_resp)?;
    let forked_messages = load_conversation_messages_vec(&conn, &fork_id).unwrap_or_default();
    Ok(Json(json!({
        "ok": true,
        "conversation": summary,
        "copied_messages": copied_messages,
        "messages": forked_messages,
    })))
}

#[derive(Deserialize)]
struct InlineAiPatchBody {
    workspace_root: String,
    path: String,
    start_line: usize,
    end_line: usize,
    instruction: String,
    current_content: Option<String>,
    model_id: Option<String>,
    provider_id: Option<String>,
}

fn strip_markdown_code_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("```") {
        let mut lines: Vec<&str> = trimmed.lines().collect();
        if lines.len() >= 2 && lines.first().is_some_and(|l| l.trim_start().starts_with("```")) {
            lines.remove(0);
            if lines.last().is_some_and(|l| l.trim() == "```") {
                lines.pop();
            }
            return lines.join("\n");
        }
    }
    trimmed.to_string()
}

async fn api_inline_ai_patch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<InlineAiPatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let instr = body.instruction.trim();
    if instr.is_empty() {
        return Err(err_resp(anyhow::anyhow!("instruction cannot be empty")));
    }
    if body.start_line == 0 || body.end_line < body.start_line {
        return Err(err_resp(anyhow::anyhow!("Invalid line range ({}..{})", body.start_line, body.end_line)));
    }
    check_secret_write_payload(instr).map_err(err_resp)?;

    let ws = Path::new(&body.workspace_root);
    let abs = resolve_within_workspace(ws, &body.path).map_err(err_resp)?;
    let full_text = if let Some(ref cc) = body.current_content {
        cc.replace("\r\n", "\n")
    } else {
        std::fs::read_to_string(&abs)
            .map_err(|e| err_resp(e.into()))?
            .replace("\r\n", "\n")
    };

    let mut all_lines: Vec<&str> = full_text.lines().collect();
    if all_lines.is_empty() && body.start_line == 1 {
        all_lines.push("");
    }
    let max_line = if full_text.ends_with('\n') {
        all_lines.len() + 1
    } else {
        all_lines.len()
    };
    if body.start_line == 0 || body.start_line > body.end_line || body.start_line > max_line || body.end_line > max_line {
        return Err(err_resp(anyhow::anyhow!(
            "Line range {}..{} out of bounds (file has {} lines)",
            body.start_line,
            body.end_line,
            all_lines.len()
        )));
    }

    let effective_start_line = body.start_line.min(all_lines.len()).max(1);
    let effective_end_line = body.end_line.min(all_lines.len()).max(effective_start_line);
    let s_idx = effective_start_line - 1;
    let e_idx = effective_end_line;
    let original_snippet = all_lines[s_idx..e_idx].join("\n");
    let before_start = s_idx.saturating_sub(30);
    let after_end = (e_idx + 30).min(all_lines.len());
    let before_ctx = all_lines[before_start..s_idx].join("\n");
    let after_ctx = all_lines[e_idx..after_end].join("\n");

    let provider_id = body
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini_studio");
    let model_id = body
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("gemini-4-argon");

    let sys = "You are a precision inline code editor (Ctrl+K). Return ONLY the exact replacement code for the target line selection. Do NOT include markdown prose, explanations, line numbers, or surrounding unchanged context.";
    let user_msg = format!(
        "File: {}\nTarget lines: {}..{}\nInstruction: {}\n\n--- Context Before ---\n{}\n\n--- Selected Snippet (REPLACE THIS) ---\n{}\n\n--- Context After ---\n{}",
        body.path, body.start_line, body.end_line, instr, before_ctx, original_snippet, after_ctx
    );
    let payload = vec![
        ChatMessagePayload {
            role: "system".into(),
            content: sys.into(),
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        },
        ChatMessagePayload {
            role: "user".into(),
            content: user_msg,
            reasoning_content: None,
            content_parts: None,
            tool_call_id: None,
            tool_calls: None,
        },
    ];

    let comp = chat_completion_stream(&state.db, provider_id, model_id, &payload, &[], 4096, Some(0.15), |_| {})
        .await
        .map_err(err_resp)?;
    let replacement_snippet = strip_markdown_code_fence(&comp.content);
    check_secret_write_payload(&replacement_snippet).map_err(err_resp)?;

    let (updated_content, diff) = if body.current_content.is_none() {
        let prop = prepare_line_range_edit(ws, &body.path, effective_start_line, effective_end_line, &replacement_snippet)
            .map_err(err_resp)?;
        (prop.proposed_content, prop.unified_diff)
    } else {
        let mut rebuilt: Vec<String> = all_lines[..s_idx].iter().map(|s| (*s).to_string()).collect();
        rebuilt.extend(replacement_snippet.lines().map(String::from));
        rebuilt.extend(all_lines[e_idx..].iter().map(|s| (*s).to_string()));
        let trail = if full_text.ends_with('\n') || rebuilt.is_empty() { "\n" } else { "" };
        let updated = format!("{}{}", rebuilt.join("\n"), trail);
        let diff = similar::TextDiff::from_lines(&full_text, &updated)
            .unified_diff()
            .context_radius(3)
            .header(&format!("a/{}", body.path), &format!("b/{}", body.path))
            .to_string();
        (updated, diff)
    };

    Ok(Json(json!({
        "ok": true,
        "path": body.path,
        "start_line": body.start_line,
        "end_line": body.end_line,
        "original_snippet": original_snippet,
        "replacement_snippet": replacement_snippet,
        "updated_content": updated_content,
        "diff": diff,
    })))
}

#[derive(Deserialize)]
struct PreviewStartBody {
    workspace_root: String,
    command: Option<String>,
    port: Option<u16>,
}

#[derive(Deserialize)]
struct PreviewStopBody {
    id: Option<String>,
}

async fn api_preview_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<PreviewStartBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let runs_err = state.runs.clone();
    let error_cb: crate::devtools::PreviewErrorCallback =
        Arc::new(move |ws: &str, cmd: &str, line: &str| {
            runs_err.record_workspace_error(Some(ws), "preview", cmd, line);
        });
    let res = crate::devtools::start_preview_session(
        &state.preview,
        &body.workspace_root,
        body.command.as_deref(),
        body.port,
        Some(error_cb),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_preview_stop(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<PreviewStopBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let id_opt = body.and_then(|Json(b)| b.id);
    let res = crate::devtools::stop_preview_session(&state.preview, id_opt.as_deref()).await;
    Ok(Json(res))
}

async fn api_preview_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::devtools::preview_status_json(&state.preview).await;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct MemoryQuery {
    workspace_root: Option<String>,
}

async fn api_list_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<MemoryQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let mut out = Vec::new();
    let mut seen_keys = std::collections::HashSet::new();
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;

    if let Some(ws) = q.workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let mut scopes = vec![
            "global".to_string(),
            normalize_memory_scope(&format!("workspace:{ws}")),
            format!("workspace:{ws}"),
        ];
        if let Ok(can) = dunce_canonicalize(Path::new(ws)) {
            let can_scope = format!("workspace:{}", can.to_string_lossy());
            if !scopes.contains(&can_scope) {
                scopes.push(can_scope);
            }
        }
        for sc in scopes {
            let sql = if cfg!(windows) {
                "SELECT COALESCE(id, scope || ':' || key), scope, COALESCE(NULLIF(title, ''), key), key, value, COALESCE(created_at, updated_at), updated_at FROM project_memory WHERE LOWER(scope) = LOWER(?1) ORDER BY updated_at DESC"
            } else {
                "SELECT COALESCE(id, scope || ':' || key), scope, COALESCE(NULLIF(title, ''), key), key, value, COALESCE(created_at, updated_at), updated_at FROM project_memory WHERE scope = ?1 ORDER BY updated_at DESC"
            };
            let mut stmt = conn.prepare(sql).map_err(|e| err_resp(e.into()))?;
            let rows = stmt
                .query_map(params![sc], |r| {
                    let val: String = r.get(4)?;
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "scope": r.get::<_, String>(1)?,
                        "title": r.get::<_, String>(2)?,
                        "key": r.get::<_, String>(3)?,
                        "content": val,
                        "value": val,
                        "created_at": r.get::<_, String>(5)?,
                        "updated_at": r.get::<_, String>(6)?,
                    }))
                })
                .map_err(|e| err_resp(e.into()))?;
            for item in rows.filter_map(|x| x.ok()) {
                let dedup = format!(
                    "{}::{}",
                    item.get("scope").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("key").and_then(|v| v.as_str()).unwrap_or("")
                );
                if seen_keys.insert(dedup) {
                    out.push(item);
                }
            }
        }
    } else {
        let mut stmt = conn
            .prepare("SELECT COALESCE(id, scope || ':' || key), scope, COALESCE(NULLIF(title, ''), key), key, value, COALESCE(created_at, updated_at), updated_at FROM project_memory ORDER BY updated_at DESC LIMIT 200")
            .map_err(|e| err_resp(e.into()))?;
        let rows = stmt
            .query_map([], |r| {
                let val: String = r.get(4)?;
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "scope": r.get::<_, String>(1)?,
                    "title": r.get::<_, String>(2)?,
                    "key": r.get::<_, String>(3)?,
                    "content": val,
                    "value": val,
                    "created_at": r.get::<_, String>(5)?,
                    "updated_at": r.get::<_, String>(6)?,
                }))
            })
            .map_err(|e| err_resp(e.into()))?;
        for item in rows.filter_map(|x| x.ok()) {
            out.push(item);
        }
    }
    Ok(Json(json!({ "memories": out })))
}

#[derive(Deserialize)]
struct UpsertMemoryBody {
    scope: Option<String>,
    workspace_root: Option<String>,
    title: Option<String>,
    key: Option<String>,
    content: Option<String>,
    value: Option<String>,
}

async fn api_upsert_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<UpsertMemoryBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let val = body
        .content
        .as_deref()
        .or(body.value.as_deref())
        .unwrap_or("")
        .trim();
    if val.is_empty() {
        return Err(err_resp(anyhow::anyhow!("Memory content/value cannot be empty")));
    }
    let scope = match body.scope.as_deref().map(str::trim) {
        Some("global") => "global".to_string(),
        Some(s) if s.starts_with("workspace:") => normalize_memory_scope(s),
        _ => {
            if let Some(ws) = body.workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                normalize_memory_scope(&format!("workspace:{ws}"))
            } else {
                "global".to_string()
            }
        }
    };
    let title_opt = body
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(explicit_key) = body.key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let title_str = title_opt.unwrap_or(explicit_key);
        let mem_id = format!("mem_{}", uuid::Uuid::new_v4().simple());
        let now = Utc::now().to_rfc3339();
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        conn.execute(
            "INSERT INTO project_memory(id, scope, key, title, value, created_at, updated_at) VALUES (?1,?2,?3,?4,?5,?6,?6)
             ON CONFLICT(scope, key) DO UPDATE SET title=excluded.title, value=excluded.value, updated_at=excluded.updated_at, id=COALESCE(project_memory.id, excluded.id), created_at=COALESCE(project_memory.created_at, excluded.created_at)",
            params![mem_id, scope, explicit_key, title_str, val, now],
        )
        .map_err(|e| err_resp(e.into()))?;
        let actual_id: String = conn
            .query_row(
                "SELECT id FROM project_memory WHERE scope=?1 AND key=?2 LIMIT 1",
                params![scope, explicit_key],
                |r| r.get(0),
            )
            .unwrap_or(mem_id);
        Ok(Json(json!({
            "ok": true,
            "memory": {
                "id": actual_id,
                "scope": scope,
                "title": title_str,
                "key": explicit_key,
                "content": val,
                "value": val,
                "created_at": now,
                "updated_at": now,
            }
        })))
    } else {
        let (mem_id, key) = save_learn_rule_with_title(&state.db, &scope, title_opt, val).map_err(err_resp)?;
        let title_str = title_opt
            .map(String::from)
            .unwrap_or_else(|| val.lines().next().unwrap_or(val).chars().take(52).collect());
        let now = Utc::now().to_rfc3339();
        Ok(Json(json!({
            "ok": true,
            "memory": {
                "id": mem_id,
                "scope": scope,
                "title": title_str,
                "key": key,
                "content": val,
                "value": val,
                "created_at": now,
                "updated_at": now,
            }
        })))
    }
}

async fn api_delete_memory(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let deleted = conn
        .execute("DELETE FROM project_memory WHERE id = ?1", params![id])
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "deleted": deleted })))
}

#[derive(Deserialize)]
struct ExportHtmlBody {
    conversation_id: Option<String>,
    workspace_root: Option<String>,
    save_to_workspace: Option<bool>,
    title: Option<String>,
    html_content: Option<String>,
    filename: Option<String>,
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

fn sanitize_export_html_filename(raw: Option<&str>, fallback: &str) -> String {
    let base = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| Path::new(s).file_name().and_then(|n| n.to_str()))
        .unwrap_or(fallback);
    let mut cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    cleaned = cleaned.trim_matches('.').to_string();
    if cleaned.is_empty() {
        cleaned = fallback.to_string();
    }
    if !cleaned.to_ascii_lowercase().ends_with(".html") {
        cleaned.push_str(".html");
    }
    cleaned
}

async fn api_export_conversation_html(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<ExportHtmlBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;

    if let Some(raw_html) = body.html_content.as_deref().filter(|s| !s.trim().is_empty()) {
        let title_str = body
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Gemini Bots Studio Export")
            .to_string();
        let safe_name = sanitize_export_html_filename(body.filename.as_deref(), "gemini-bots-export.html");
        let saved_path_buf = if let Some(ws) = body.workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            resolve_within_workspace(Path::new(ws), &safe_name).map_err(err_resp)?
        } else {
            let export_dir = state
                .db
                .path
                .parent()
                .unwrap_or(&state.runtime_dir)
                .join("exports");
            std::fs::create_dir_all(&export_dir).map_err(|e| err_resp(e.into()))?;
            export_dir.join(&safe_name)
        };
        std::fs::write(&saved_path_buf, raw_html.as_bytes()).map_err(|e| err_resp(e.into()))?;
        let saved_str = saved_path_buf.to_string_lossy().to_string();
        return Ok(Json(json!({
            "ok": true,
            "title": title_str,
            "filename": safe_name,
            "path": saved_str,
            "saved_path": saved_str,
            "html": raw_html,
        })));
    }

    let conv_id = body
        .conversation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err_resp(anyhow::anyhow!("conversation_id or html_content is required")))?
        .to_string();

    let (title, created_at, ws_opt, messages) = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let (t, c_at, ws): (String, String, Option<String>) = conn
            .query_row(
                "SELECT title, created_at, workspace_root FROM conversations WHERE id = ?1 LIMIT 1",
                params![conv_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(|_| {
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": "Conversation not found" })),
                )
            })?;
        let mut stmt = conn
            .prepare(
                "SELECT role, content, reasoning_summary, bot_name, created_at FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(|e| err_resp(e.into()))?;
        let msgs: Vec<(String, String, Option<String>, Option<String>, String)> = stmt
            .query_map(params![conv_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .collect();
        (t, c_at, ws, msgs)
    };

    let mut cards = String::new();
    for (role, content, reasoning, bot_name, m_at) in messages {
        let role_label = if role == "user" {
            "Operator".to_string()
        } else {
            bot_name.unwrap_or_else(|| "Gemini".to_string())
        };
        let role_cls = if role == "user" { "msg-user" } else { "msg-assistant" };
        let reason_block = reasoning
            .as_deref()
            .filter(|r| !r.trim().is_empty())
            .map(|r| {
                format!(
                    "<details class=\"reasoning\"><summary>Reasoning Trace</summary><pre>{}</pre></details>",
                    html_escape(r)
                )
            })
            .unwrap_or_default();
        cards.push_str(&format!(
            "<article class=\"msg {role_cls}\"><header><span class=\"badge\">{}</span><time>{}</time></header>{reason_block}<pre class=\"body\">{}</pre></article>\n",
            html_escape(&role_label),
            html_escape(&m_at),
            html_escape(&content)
        ));
    }

    let safe_title = html_escape(&title);
    let safe_ws = html_escape(ws_opt.as_deref().unwrap_or("No workspace attached"));
    let html = format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>{safe_title} — Gemini Bots Studio Session</title>
<style>
  :root {{ color-scheme: dark; }}
  body {{ margin: 0; font-family: Inter, Segoe UI, system-ui, sans-serif; background: #090A0F; color: #E6EDF3; line-height: 1.55; }}
  .wrap {{ max-width: 920px; margin: 0 auto; padding: 32px 20px 64px; }}
  .hero {{ border: 1px solid rgba(255,255,255,0.09); background: #0E1117; border-radius: 14px; padding: 20px 24px; margin-bottom: 24px; }}
  .hero h1 {{ margin: 0 0 8px; font-size: 20px; }}
  .meta {{ font-size: 12px; color: #8B949E; display: flex; flex-wrap: wrap; gap: 16px; }}
  .print-btn {{ float: right; background: #1D4ED8; color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; cursor: pointer; font-size: 12px; }}
  .msg {{ border: 1px solid rgba(255,255,255,0.08); background: #0E1117; border-radius: 12px; padding: 16px 18px; margin-bottom: 14px; }}
  .msg-user {{ border-left: 3px solid #3B82F6; }}
  .msg-assistant {{ border-left: 3px solid #10B981; }}
  .msg header {{ display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; font-size: 12px; }}
  .badge {{ font-weight: 600; color: #F0F6FC; }}
  time {{ color: #8B949E; }}
  pre.body {{ margin: 0; white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, Consolas, monospace; font-size: 13px; }}
  details.reasoning {{ margin-bottom: 10px; background: rgba(255,255,255,0.03); border-radius: 8px; padding: 8px 12px; font-size: 12px; color: #9CA3AF; }}
  details.reasoning pre {{ white-space: pre-wrap; margin: 8px 0 0; }}
  @media print {{ .print-btn {{ display: none; }} body {{ background: #fff; color: #111; }} .hero, .msg {{ background: #fff; border-color: #ddd; }} }}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <button class="print-btn" onclick="window.print()">Print / Save PDF</button>
    <h1>{safe_title}</h1>
    <div class="meta"><span>Gemini Bots Studio Export</span><span>Workspace: {safe_ws}</span><span>Created: {}</span></div>
  </div>
  {cards}
</div>
</body>
</html>"#,
        html_escape(&created_at)
    );

    let short_id: String = conv_id.chars().take(12).collect();
    let filename = sanitize_export_html_filename(body.filename.as_deref(), &format!("gemini-bots-export-{short_id}.html"));
    let mut saved_path: Option<String> = None;
    if body.save_to_workspace.unwrap_or(false) {
        if let Some(ws) = body.workspace_root.as_deref().or(ws_opt.as_deref()) {
            if let Ok(abs) = resolve_within_workspace(Path::new(ws), &filename) {
                std::fs::write(&abs, html.as_bytes()).map_err(|e| err_resp(e.into()))?;
                saved_path = Some(abs.to_string_lossy().to_string());
            }
        }
    }

    Ok(Json(json!({
        "ok": true,
        "title": title,
        "filename": filename,
        "path": saved_path,
        "saved_path": saved_path,
        "html": html,
    })))
}

fn parse_semver_tuple(raw: &str) -> (u64, u64, u64) {
    let cleaned = raw
        .trim()
        .trim_start_matches(['v', 'V'])
        .split(['-', '+'])
        .next()
        .unwrap_or("0.0.0");
    let mut parts = cleaned.split('.').map(|p| p.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

async fn api_check_updates(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let current = env!("CARGO_PKG_VERSION").to_string();
    let endpoint = std::env::var("GEMINI_BOTS_UPDATES_URL")
        .unwrap_or_else(|_| "https://api.github.com/repos/qosimovaumida345-ux/GeminiBots/releases/latest".to_string());

    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .user_agent(format!("GeminiBotsRuntime/{current}"))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return Ok(Json(json!({
                "ok": true,
                "current_version": current,
                "latest_version": current,
                "has_update": false,
                "download_url": Value::Null,
                "release_url": Value::Null,
                "notes": Value::Null,
                "error": e.to_string(),
            })));
        }
    };

    match client.get(&endpoint).send().await {
        Ok(resp) if resp.status().is_success() => {
            let v: Value = resp.json().await.unwrap_or_else(|_| json!({}));
            let tag = v
                .get("tag_name")
                .and_then(|x| x.as_str())
                .unwrap_or(&current)
                .trim_start_matches(['v', 'V'])
                .to_string();
            let has_update = parse_semver_tuple(&tag) > parse_semver_tuple(&current);
            let release_url = v.get("html_url").cloned().unwrap_or(Value::Null);
            let notes = v.get("body").cloned().unwrap_or(Value::Null);
            let download_url = v
                .get("assets")
                .and_then(|a| a.as_array())
                .and_then(|arr| {
                    arr.iter().find_map(|item| {
                        let name = item.get("name").and_then(|n| n.as_str()).unwrap_or("");
                        let lower = name.to_ascii_lowercase();
                        if lower.ends_with(".exe") || lower.ends_with(".msi") {
                            item.get("browser_download_url").cloned()
                        } else {
                            None
                        }
                    })
                })
                .unwrap_or_else(|| release_url.clone());

            Ok(Json(json!({
                "ok": true,
                "current_version": current,
                "latest_version": tag,
                "has_update": has_update,
                "download_url": download_url,
                "release_url": release_url,
                "notes": notes,
            })))
        }
        Ok(resp) => Ok(Json(json!({
            "ok": true,
            "current_version": current,
            "latest_version": current,
            "has_update": false,
            "download_url": Value::Null,
            "release_url": Value::Null,
            "notes": Value::Null,
            "error": format!("Release check returned HTTP {}", resp.status().as_u16()),
        }))),
        Err(e) => Ok(Json(json!({
            "ok": true,
            "current_version": current,
            "latest_version": current,
            "has_update": false,
            "download_url": Value::Null,
            "release_url": Value::Null,
            "notes": Value::Null,
            "error": e.to_string(),
        }))),
    }
}

async fn api_computer_windows(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let use_iso = state.runs.desktop.get_state().desktop_name == "GeminiBotsDesktop";
    let windows = tokio::task::spawn_blocking(move || {
        let mut windows = get_visible_windows();
        if use_iso {
            let mut seen: std::collections::HashSet<isize> =
                windows.iter().map(|w| w.hwnd).collect();
            for w in crate::computer_use::get_visible_windows_for_desktop(true) {
                if seen.insert(w.hwnd) {
                    windows.push(w);
                }
            }
        }
        windows
    })
    .await
    .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "windows": windows })))
}

#[derive(Deserialize)]
struct AppsQuery {
    q: Option<String>,
}

async fn api_computer_apps(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AppsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let q_str = q.q;
    let apps = tokio::task::spawn_blocking(move || discover_installed_apps(q_str.as_deref()))
        .await
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "apps": apps })))
}

#[derive(Deserialize)]
struct CaptureBody {
    hwnd: Option<Value>,
    title: Option<String>,
    analyze: Option<bool>,
    prompt: Option<String>,
    #[serde(default)]
    region: Option<CaptureRegion>,
}

fn parse_opt_hwnd_val(val: &Option<Value>) -> Option<isize> {
    match val {
        Some(Value::Number(n)) => n.as_i64().map(|x| x as isize),
        Some(Value::String(s)) => s.trim().parse::<isize>().ok(),
        _ => None,
    }
}

async fn api_computer_capture(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<CaptureBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let body = body.map(|Json(b)| b).unwrap_or(CaptureBody {
        hwnd: None,
        title: None,
        analyze: None,
        prompt: None,
        region: None,
    });
    let capture = tokio::task::spawn_blocking(move || {
        if let Some(reg) = body.region {
            capture_desktop_region(reg)
        } else {
            let target_hwnd = if let Some(h) = parse_opt_hwnd_val(&body.hwnd) {
                Some(h)
            } else if let Some(ref title_q) = body.title {
                let lower = title_q.trim().to_ascii_lowercase();
                get_visible_windows()
                    .into_iter()
                    .find(|w| w.title.to_ascii_lowercase().contains(&lower))
                    .map(|w| w.hwnd)
            } else {
                None
            };
            capture_desktop_screen(target_hwnd, None)
        }
    })
    .await
    .map_err(|e| err_resp(e.into()))?
    .map_err(err_resp)?;
    let analysis = if body.analyze.unwrap_or(false) {
        let prompt = body
            .prompt
            .as_deref()
            .unwrap_or("Describe what is shown on this screen/window concisely.");
        explain_images_with_vision_model(
            &state.db,
            &[("screen_capture.png".to_string(), capture.data_url.clone())],
            prompt,
        )
        .await
        .ok()
    } else {
        None
    };
    Ok(Json(json!({
        "ok": true,
        "data_url": capture.data_url,
        "title": capture.window_title,
        "width": capture.width,
        "height": capture.height,
        "capture": capture,
        "analysis": analysis,
    })))
}

async fn api_get_screen_guide(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let guide = state
        .runs
        .screen_guide
        .lock()
        .ok()
        .and_then(|g| g.clone());
    Ok(Json(json!({ "ok": true, "guide": guide })))
}

async fn api_set_screen_guide(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if let Ok(mut g) = state.runs.screen_guide.lock() {
        *g = Some(body.clone());
    }
    Ok(Json(json!({ "ok": true, "guide": body })))
}

async fn api_clear_screen_guide(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if let Ok(mut g) = state.runs.screen_guide.lock() {
        *g = None;
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
struct ClipboardReadBody {
    redact: Option<bool>,
}

async fn api_clipboard_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<ClipboardReadBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let redact = body.and_then(|Json(b)| b.redact).unwrap_or(true);
    let known_secrets: Vec<String> = if redact {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let mut out = Vec::new();
        if let Ok(mut stmt) = conn.prepare("SELECT encrypted_value FROM secrets") {
            if let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                for enc in rows.filter_map(|x| x.ok()) {
                    if let Ok(plain) = DpapiSecretStore::unprotect(&enc) {
                        if plain.trim().len() >= 6 {
                            out.push(plain);
                        }
                    }
                }
            }
        }
        out
    } else {
        Vec::new()
    };
    let text = tokio::task::spawn_blocking(move || read_windows_clipboard_text(&known_secrets, redact))
        .await
        .map_err(|e| err_resp(e.into()))?
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "text": text })))
}

fn select_scheduler_provider_and_model(db: &Database) -> anyhow::Result<(String, String)> {
    let auth_ok = has_cloud_or_google_auth(db)
        || load_provider_key(db, "gemini_studio").ok().flatten().is_some();
    if auth_ok {
        return Ok(("gemini_studio".to_string(), "gemini-4-argon".to_string()));
    }
    let providers = list_providers(db)?;
    for p in providers {
        if p.has_key || !p.requires_key {
            let model = p.default_model.unwrap_or_else(|| "gpt-4o-mini".to_string());
            return Ok((p.id, model));
        }
    }
    Err(anyhow::anyhow!("No authenticated AI provider configured for Nightshift"))
}

pub async fn run_due_schedules_once(state: &AppState) -> usize {
    let due = match claim_due_local_schedules(&state.db, Utc::now()) {
        Ok(list) => list,
        Err(e) => {
            tracing::warn!("Nightshift claim_due_local_schedules failed: {e}");
            return 0;
        }
    };
    let mut processed = 0usize;
    for item in due {
        processed += 1;
        let (provider_id, model_id) = match select_scheduler_provider_and_model(&state.db) {
            Ok(pair) => pair,
            Err(e) => {
                let _ = finish_schedule_run(&state.db, &item.id, &item.schedule_run_id, "failed", &e.to_string());
                continue;
            }
        };
        let conv_id = format!("conv_sched_{}", item.id);
        let nonce = state.scope_nonce.lock().unwrap().clone();
        let req = StartRunRequest {
            conversation_id: conv_id,
            workspace_root: item.workspace_root.clone(),
            bot_id: item.bot_id.clone(),
            execution_mode: ExecutionMode::Execute,
            permission_profile: PermissionProfile::AutoApprove,
            provider_id,
            model_id,
            user_prompt: format!("/nightshift {}", item.prompt),
            max_cost_usd: None,
            max_steps: Some(24),
            scope_nonce: nonce,
            explicit_external_grant: None,
            attachments: Vec::new(),
            temperature: Some(0.2),
            max_tokens: None,
            reasoning_effort: None,
            goal_mode: false,
            boost_mode: false,
            teamwork_mode: false,
            swarm_mode: false,
            browser_mode: false,
            computer_mode: false,
            council_mode: false,
            nightshift_mode: true,
            image_mode: false,
            existing_user_msg_id: None,
            browser_profile_id: None,
            auto_verify: None,
            queue_if_busy: None,
            isolate_worktree: false,
            worktree_path: None,
            cloud_mode: false,
        };
        match state.runs.run_prompt(req).await {
            Ok(val) => {
                let summary = val
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Completed")
                    .chars()
                    .take(240)
                    .collect::<String>();
                let _ = finish_schedule_run(&state.db, &item.id, &item.schedule_run_id, "completed", &summary);
            }
            Err(e) => {
                let _ = finish_schedule_run(&state.db, &item.id, &item.schedule_run_id, "failed", &e.to_string());
            }
        }
    }
    processed
}

pub fn spawn_background_scheduler(state: AppState) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(20));
            loop {
                interval.tick().await;
                let _ = run_due_schedules_once(&state).await;
            }
        });
    }
}

// ---------- Wave 1 New Route Handlers ----------

#[derive(Deserialize)]
struct QueueQuery {
    conversation_id: Option<String>,
}

async fn api_list_runs_queue(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<QueueQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = state.runs.list_queued_runs(q.conversation_id.as_deref());
    Ok(Json(json!({ "queue": items })))
}

async fn api_cancel_queued_run(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let removed = state.runs.cancel_queued_run(&id).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "removed": removed, "run_id": id })))
}

#[derive(Deserialize)]
struct WorkspaceOptQuery {
    workspace_root: String,
}

async fn api_get_workspace_rules(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let found = load_workspace_rules_markdown(Some(&q.workspace_root));
    Ok(Json(match found {
        Some((rel, content)) => json!({
            "exists": true,
            "path": rel,
            "primary_path": ".geminibots/rules.md",
            "content": content,
        }),
        None => json!({
            "exists": false,
            "path": ".geminibots/rules.md",
            "primary_path": ".geminibots/rules.md",
            "content": "",
        }),
    }))
}

#[derive(Deserialize)]
struct PutWorkspaceRulesBody {
    workspace_root: String,
    content: String,
}

async fn api_put_workspace_rules(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<PutWorkspaceRulesBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = dunce_canonicalize(Path::new(&b.workspace_root)).map_err(|e| err_resp(e.into()))?;
    let (primary, _fallback) = workspace_rules_candidates(&ws);
    if let Some(parent) = primary.parent() {
        std::fs::create_dir_all(parent).map_err(|e| err_resp(e.into()))?;
    }
    std::fs::write(&primary, b.content.as_bytes()).map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({
        "ok": true,
        "path": ".geminibots/rules.md",
        "bytes": b.content.len(),
    })))
}

#[derive(Deserialize)]
struct BootstrapAgentsBody {
    workspace_root: String,
    #[serde(default)]
    dry_run: bool,
    #[serde(default)]
    overwrite: bool,
}

async fn api_bootstrap_agents_md(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<BootstrapAgentsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = dunce_canonicalize(Path::new(&b.workspace_root)).map_err(|e| err_resp(e.into()))?;
    let mut info = crate::harness::detect_workspace_commands(&ws);
    let target = ws.join("AGENTS.md");
    let already_exists = target.is_file();
    let md = info["markdown"].as_str().unwrap_or("").to_string();
    let mut written = false;
    if !b.dry_run && (!already_exists || b.overwrite) {
        std::fs::write(&target, md.as_bytes()).map_err(|e| err_resp(e.into()))?;
        written = true;
    }
    if let Some(obj) = info.as_object_mut() {
        obj.insert("dry_run".to_string(), json!(b.dry_run));
        obj.insert("already_exists".to_string(), json!(already_exists));
        obj.insert("written".to_string(), json!(written));
        obj.insert("path".to_string(), json!("AGENTS.md"));
    }
    Ok(Json(info))
}

#[derive(Deserialize)]
struct WorkspaceOptionalQuery {
    workspace_root: Option<String>,
}

async fn api_get_workspace_prompts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let prompts = crate::prompts::load_workspace_prompts(q.workspace_root.as_deref())
        .map_err(err_resp)?;
    Ok(Json(json!({ "prompts": prompts })))
}

async fn api_get_workspace_errors(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let errors = state.runs.get_workspace_errors(q.workspace_root.as_deref());
    Ok(Json(json!({ "errors": errors })))
}

async fn api_get_workspace_git(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = Path::new(&q.workspace_root);
    if !ws.is_dir() {
        return Err(err_resp(anyhow::anyhow!("Workspace folder not found")));
    }
    let has_git = ws.join(".git").exists()
        || std::process::Command::new("git")
            .args(["rev-parse", "--is-inside-work-tree"])
            .current_dir(ws)
            .output()
            .is_ok_and(|o| o.status.success());
    if !has_git {
        return Ok(Json(json!({
            "has_git": false,
            "branch": null,
            "status": "",
            "diff_stat": "",
            "commits": [],
        })));
    }
    let branch = std::process::Command::new("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(ws)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let status = std::process::Command::new("git")
        .args(["status", "--short"])
        .current_dir(ws)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let diff_stat = std::process::Command::new("git")
        .args(["diff", "--stat"])
        .current_dir(ws)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let log_raw = std::process::Command::new("git")
        .args(["log", "-n", "8", "--oneline"])
        .current_dir(ws)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let commits: Vec<String> = log_raw
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    Ok(Json(json!({
        "has_git": true,
        "branch": branch,
        "status": status,
        "diff_stat": diff_stat,
        "commits": commits,
    })))
}

fn collect_run_file_diffs_internal(db: &Database, run_ids: &[String]) -> anyhow::Result<Vec<Value>> {
    if run_ids.is_empty() {
        return Ok(Vec::new());
    }
    let conn = db.conn.lock().map_err(|_| anyhow::anyhow!("DB lock"))?;
    let mut diffs = Vec::new();
    for rid in run_ids {
        let mut tc_stmt = conn.prepare(
            "SELECT id, tool_name, args_json, side_effect_state, artifact_id, updated_at, post_hashes_json
             FROM tool_calls
             WHERE run_id = ?1
               AND tool_name IN ('apply_patch', 'edit_file_block', 'edit_file_lines', 'delete_file')
               AND side_effect_state IN ('applied', 'reverted', 'uncertain')
             ORDER BY rowid ASC",
        )?;
        let tc_rows: Vec<(String, String, String, String, Option<String>, String, Option<String>)> = tc_stmt
            .query_map(params![rid], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            })?
            .filter_map(|x| x.ok())
            .collect();

        // Preload post_edit_snapshot artifacts for this run so lookups stay fast & deterministic.
        let mut post_snap_by_tc: std::collections::HashMap<String, String> = std::collections::HashMap::new();
        let mut post_snap_by_path: std::collections::HashMap<String, String> = std::collections::HashMap::new();
        if let Ok(mut ps_stmt) = conn.prepare(
            "SELECT file_path, content_text FROM artifacts WHERE run_id = ?1 AND kind = 'post_edit_snapshot' ORDER BY rowid ASC",
        ) {
            if let Ok(rows) = ps_stmt.query_map(params![rid], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?))) {
                for (fp_opt, txt_opt) in rows.filter_map(Result::ok) {
                    let Some(payload) = txt_opt.and_then(|s| serde_json::from_str::<Value>(&s).ok()) else {
                        continue;
                    };
                    let Some(content) = payload.get("content").and_then(|v| v.as_str()).map(String::from) else {
                        continue;
                    };
                    if let Some(tcid) = payload.get("tool_call_id").and_then(|v| v.as_str()) {
                        post_snap_by_tc.insert(tcid.to_string(), content.clone());
                    }
                    let rel = payload
                        .get("relative_path")
                        .and_then(|v| v.as_str())
                        .or(fp_opt.as_deref())
                        .unwrap_or("")
                        .replace('\\', "/")
                        .trim_start_matches("./")
                        .to_string();
                    if !rel.is_empty() {
                        post_snap_by_path.insert(rel, content);
                    }
                }
            }
        }

        // Group by workspace_root + relative_path keeping earliest snapshot (`before`) & latest (`after`).
        struct FileRunAgg {
            run_id: String,
            workspace_root: String,
            rel_path: String,
            existed_before: bool,
            is_deleted: bool,
            agent_before: String,
            agent_after: String,
            tool_call_ids: Vec<String>,
            all_reverted: bool,
            updated_at: String,
        }
        let mut by_path: std::collections::BTreeMap<String, FileRunAgg> = std::collections::BTreeMap::new();

        for (tc_id, tool_name, args_json, se_state, art_id_opt, updated_at, post_hashes_opt) in &tc_rows {
            let args_v: Value = serde_json::from_str(args_json).unwrap_or(json!({}));
            let Some(req_path) = args_v.get("path").and_then(|v| v.as_str()) else {
                continue;
            };
            let norm_req_path = req_path
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            let snap_payload: Option<Value> = art_id_opt
                .as_deref()
                .and_then(|aid| {
                    conn.query_row(
                        "SELECT content_text FROM artifacts WHERE id = ?1",
                        params![aid],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .ok()
                    .flatten()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                })
                .or_else(|| {
                    conn.query_row(
                        "SELECT content_text FROM artifacts WHERE run_id = ?1 AND kind = 'pre_edit_snapshot' AND (file_path = ?2 OR file_path = ?3) ORDER BY rowid ASC LIMIT 1",
                        params![rid, norm_req_path, req_path.replace('\\', "/")],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .ok()
                    .flatten()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                });

            let snap_ws = snap_payload
                .as_ref()
                .and_then(|v| v.get("workspace_root").and_then(|x| x.as_str()))
                .map(String::from)
                .unwrap_or_else(|| {
                    conn.query_row(
                        "SELECT workspace_root FROM runs WHERE id = ?1",
                        params![rid],
                        |r| r.get::<_, Option<String>>(0),
                    )
                    .ok()
                    .flatten()
                    .unwrap_or_default()
                });
            let rel_path = snap_payload
                .as_ref()
                .and_then(|v| v.get("relative_path").and_then(|x| x.as_str()))
                .unwrap_or(&norm_req_path)
                .replace('\\', "/")
                .trim_start_matches("./")
                .to_string();
            let existed_before = snap_payload
                .as_ref()
                .and_then(|v| v.get("existed").and_then(|x| x.as_bool()))
                .unwrap_or(true);
            let snap_before = snap_payload
                .as_ref()
                .and_then(|v| v.get("content").and_then(|x| x.as_str()))
                .unwrap_or("")
                .to_string();

            let is_deleted = tool_name == "delete_file";
            let after_content = if is_deleted {
                String::new()
            } else if let Some(nc) = args_v.get("new_content").and_then(|v| v.as_str()) {
                nc.to_string()
            } else if let Some(ps) = post_snap_by_tc.get(tc_id) {
                ps.clone()
            } else if let Some(ev_content) = conn
                .query_row(
                    "SELECT payload_json FROM run_events WHERE run_id = ?1 AND kind = 'file_changed' AND tool_call_id = ?2 ORDER BY seq DESC LIMIT 1",
                    params![rid, tc_id],
                    |r| r.get::<_, String>(0),
                )
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v.get("content").and_then(|c| c.as_str()).map(String::from))
            {
                ev_content
            } else {
                let prior_opt = by_path
                    .get(&rel_path)
                    .map(|e| e.agent_after.as_str())
                    .or_else(|| snap_payload.as_ref().map(|_| snap_before.as_str()));
                let reconstructed = match (tool_name.as_str(), prior_opt) {
                    ("edit_file_block", Some(base_txt)) => {
                        let target = args_v.get("target").and_then(|v| v.as_str()).unwrap_or("");
                        let repl = args_v.get("replacement").and_then(|v| v.as_str()).unwrap_or("");
                        crate::tools::apply_block_edit_to_text(base_txt, target, repl).ok()
                    }
                    ("edit_file_lines", Some(base_txt)) => {
                        let s = args_v.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                        let e = args_v.get("end_line").and_then(|v| v.as_u64()).unwrap_or(s as u64) as usize;
                        let repl = args_v.get("replacement").and_then(|v| v.as_str()).unwrap_or("");
                        crate::tools::apply_line_range_edit_to_text(base_txt, s, e, repl).ok()
                    }
                    _ => None,
                };
                if let Some(txt) = reconstructed {
                    txt
                } else if let Some(ps_path) = post_snap_by_path.get(&rel_path) {
                    ps_path.clone()
                } else {
                    let disk_match = post_hashes_opt
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<std::collections::BTreeMap<String, Option<String>>>(s).ok())
                        .and_then(|pm| {
                            let expected_sha = pm
                                .get(&rel_path)
                                .or_else(|| pm.get(req_path))
                                .or_else(|| pm.get(&norm_req_path))
                                .and_then(|o| o.as_ref())
                                .cloned()?;
                            if snap_ws.is_empty() {
                                return None;
                            }
                            let abs = resolve_within_workspace(Path::new(&snap_ws), &rel_path).ok()?;
                            let bytes = std::fs::read(&abs).ok()?;
                            if sha256_bytes(&bytes) == expected_sha {
                                Some(String::from_utf8_lossy(&bytes).into_owned())
                            } else {
                                None
                            }
                        });
                    disk_match.unwrap_or_default()
                }
            };
            let is_reverted = se_state == "reverted";

            let entry = by_path.entry(rel_path.clone()).or_insert_with(|| FileRunAgg {
                run_id: rid.clone(),
                workspace_root: snap_ws.clone(),
                rel_path: rel_path.clone(),
                existed_before,
                is_deleted,
                agent_before: snap_before,
                agent_after: after_content.clone(),
                tool_call_ids: Vec::new(),
                all_reverted: true,
                updated_at: updated_at.clone(),
            });
            entry.is_deleted = is_deleted;
            entry.agent_after = after_content;
            entry.tool_call_ids.push(tc_id.clone());
            if !is_reverted {
                entry.all_reverted = false;
            }
            entry.updated_at = updated_at.clone();
        }

        // Also include standalone pre_edit_snapshot rows tied to `run_id` when no tool_call row existed.
        let mut snap_stmt = conn.prepare(
            "SELECT id, file_path, content_text, created_at FROM artifacts WHERE run_id = ?1 AND kind = 'pre_edit_snapshot' ORDER BY rowid ASC",
        )?;
        let snap_rows: Vec<(String, Option<String>, Option<String>, String)> = snap_stmt
            .query_map(params![rid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
            .filter_map(|x| x.ok())
            .collect();
        for (_sid, _fp, txt_opt, ts) in snap_rows {
            let Some(payload) = txt_opt.and_then(|s| serde_json::from_str::<Value>(&s).ok()) else {
                continue;
            };
            let rel = payload
                .get("relative_path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .replace('\\', "/");
            if rel.is_empty() || by_path.contains_key(&rel) {
                continue;
            }
            let ws_r = payload
                .get("workspace_root")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let existed = payload.get("existed").and_then(|v| v.as_bool()).unwrap_or(false);
            let before = payload.get("content").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let current = if !ws_r.is_empty() {
                resolve_within_workspace(Path::new(&ws_r), &rel)
                    .ok()
                    .and_then(|p| std::fs::read(&p).ok())
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
                    .unwrap_or_default()
            } else {
                String::new()
            };
            by_path.insert(
                rel.clone(),
                FileRunAgg {
                    run_id: rid.clone(),
                    workspace_root: ws_r,
                    rel_path: rel,
                    existed_before: existed,
                    is_deleted: false,
                    agent_before: before,
                    agent_after: current,
                    tool_call_ids: Vec::new(),
                    all_reverted: false,
                    updated_at: ts,
                },
            );
        }

        for (_rel, agg) in by_path {
            let current_disk = if !agg.workspace_root.is_empty() {
                resolve_within_workspace(Path::new(&agg.workspace_root), &agg.rel_path)
                    .ok()
                    .and_then(|p| std::fs::read(&p).ok())
                    .map(|b| String::from_utf8_lossy(&b).into_owned())
            } else {
                None
            };
            let diff_obj = similar::TextDiff::from_lines(&agg.agent_before, &agg.agent_after);
            let unified_diff = diff_obj
                .unified_diff()
                .context_radius(3)
                .header(
                    &format!("a/{}", agg.rel_path),
                    &format!("b/{}", agg.rel_path),
                )
                .to_string();
            let mut added = 0usize;
            let mut removed = 0usize;
            for ch in diff_obj.iter_all_changes() {
                match ch.tag() {
                    similar::ChangeTag::Insert => added += 1,
                    similar::ChangeTag::Delete => removed += 1,
                    similar::ChangeTag::Equal => {}
                }
            }
            diffs.push(json!({
                "run_id": agg.run_id,
                "workspace_root": agg.workspace_root,
                "path": agg.rel_path,
                "existed_before": agg.existed_before,
                "is_deleted": agg.is_deleted,
                "before": agg.agent_before,
                "after": agg.agent_after,
                "current": current_disk,
                "unified_diff": unified_diff,
                "added_lines": added,
                "removed_lines": removed,
                "reverted": agg.all_reverted,
                "tool_call_ids": agg.tool_call_ids,
                "updated_at": agg.updated_at,
            }));
        }
    }
    Ok(diffs)
}

async fn api_get_run_diffs(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let diffs = collect_run_file_diffs_internal(&state.db, &[run_id]).map_err(err_resp)?;
    Ok(Json(json!({ "diffs": diffs })))
}

async fn api_get_conversation_diffs(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(conv_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let run_ids: Vec<String> = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let mut stmt = conn
            .prepare("SELECT id FROM runs WHERE conversation_id = ?1 ORDER BY started_at ASC, rowid ASC")
            .map_err(|e| err_resp(e.into()))?;
        let ids: Vec<String> = stmt
            .query_map(params![conv_id], |r| r.get(0))
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .collect();
        ids
    };
    let diffs = collect_run_file_diffs_internal(&state.db, &run_ids).map_err(err_resp)?;
    Ok(Json(json!({ "diffs": diffs })))
}

async fn api_get_workspace_diffs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_raw = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err_resp(anyhow::anyhow!("workspace_root query parameter is required")))?;
    let norm_path = |raw: &str| -> String {
        dunce_canonicalize(Path::new(raw))
            .unwrap_or_else(|_| PathBuf::from(raw))
            .to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_ascii_lowercase()
    };
    let target_norm = norm_path(ws_raw);
    let all_runs: Vec<(String, String)> = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let mut stmt = conn
            .prepare("SELECT id, COALESCE(workspace_root, '') FROM runs ORDER BY started_at ASC, rowid ASC")
            .map_err(|e| err_resp(e.into()))?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| err_resp(e.into()))?
            .filter_map(|x| x.ok())
            .collect();
        rows
    };
    let mut run_ids = Vec::new();
    for (id, ws) in all_runs {
        if ws.trim().is_empty() {
            continue;
        }
        let direct_match = norm_path(&ws) == target_norm;
        let worktree_match = !direct_match
            && crate::worktree::resolve_main_repo_for_worktree_path(&state.db, Path::new(&ws))
                .map(|mr| norm_path(&mr.to_string_lossy()) == target_norm)
                .unwrap_or(false);
        if direct_match || worktree_match {
            run_ids.push(id);
        }
    }
    let diffs = collect_run_file_diffs_internal(&state.db, &run_ids).map_err(err_resp)?;
    let latest_run_id = run_ids.last().cloned();
    Ok(Json(json!({ "diffs": diffs, "latest_run_id": latest_run_id })))
}

#[derive(Deserialize, Default)]
struct UndoRunBody {
    path: Option<String>,
}

async fn api_undo_run_changes(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
    body: Option<Json<UndoRunBody>>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let filter_path = body.and_then(|Json(b)| b.path).map(|s| s.replace('\\', "/"));
    let diffs = collect_run_file_diffs_internal(&state.db, &[run_id.clone()]).map_err(err_resp)?;
    let mut reverted_files = Vec::new();
    let mut conflicts = Vec::new();

    for d in diffs {
        if d.get("reverted").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        let path = d.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if let Some(ref fp) = filter_path {
            if &path != fp {
                continue;
            }
        }
        let ws_root = d.get("workspace_root").and_then(|v| v.as_str()).unwrap_or("");
        if ws_root.is_empty() || path.is_empty() {
            continue;
        }
        let existed_before = d.get("existed_before").and_then(|v| v.as_bool()).unwrap_or(true);
        let before = d.get("before").and_then(|v| v.as_str()).unwrap_or("");
        let after = d.get("after").and_then(|v| v.as_str()).unwrap_or("");
        let is_deleted = d
            .get("is_deleted")
            .and_then(|v| v.as_bool())
            .unwrap_or(after.is_empty() && existed_before);
        let ws_p = Path::new(ws_root);

        let res = if is_deleted && existed_before {
            // File was deleted by the agent (`delete_file`): restore only if absent on disk.
            match resolve_within_workspace(ws_p, &path) {
                Ok(abs) => {
                    if abs.exists() {
                        Err(anyhow::anyhow!(
                            "Conflict undoing delete of '{}': file already exists on disk",
                            path
                        ))
                    } else {
                        if let Some(parent) = abs.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        std::fs::write(&abs, before.as_bytes())
                            .map(|_| {
                                crate::checkpoints::record_runtime_write(ws_p, &abs);
                                sha256_bytes(before.as_bytes())
                            })
                            .map_err(|e| anyhow::anyhow!(e))
                    }
                }
                Err(e) => Err(e),
            }
        } else {
            revert_patch_preserving_user_edits_with_existence(
                ws_p,
                &path,
                before,
                after,
                existed_before,
            )
        };

        match res {
            Ok(sha) => {
                reverted_files.push(json!({ "path": path, "sha256": sha, "existed_before": existed_before }));
                if let Some(tc_ids) = d.get("tool_call_ids").and_then(|v| v.as_array()) {
                    if let Ok(conn) = state.db.conn.lock() {
                        let now = Utc::now().to_rfc3339();
                        for tc in tc_ids {
                            if let Some(tc_id) = tc.as_str() {
                                let _ = conn.execute(
                                    "UPDATE tool_calls SET side_effect_state = 'reverted', updated_at = ?2 WHERE id = ?1",
                                    params![tc_id, now],
                                );
                            }
                        }
                    }
                }
            }
            Err(err) => {
                conflicts.push(json!({ "path": path, "error": err.to_string() }));
            }
        }
    }

    if !reverted_files.is_empty() {
        crate::harness::on_run_undone(&state.db, &run_id);
        let _ = state.runs.emit_event(
            &run_id,
            "run_undone",
            Some("Studio"),
            None,
            &format!("Safely reverted {} file(s) from run {}", reverted_files.len(), run_id),
            None,
            json!({ "reverted": reverted_files, "conflicts": conflicts }),
        );
    }

    let status = if !conflicts.is_empty() && reverted_files.is_empty() {
        StatusCode::CONFLICT
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        Json(json!({
            "ok": conflicts.is_empty(),
            "run_id": run_id,
            "reverted": reverted_files,
            "conflicts": conflicts,
        })),
    )
        .into_response())
}

async fn api_get_run_filmstrip(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, title, mime_type, size_bytes, created_at FROM artifacts WHERE run_id = ?1 AND kind = 'action_frame' ORDER BY rowid ASC",
        )
        .map_err(|e| err_resp(e.into()))?;
    let frames: Vec<Value> = stmt
        .query_map(params![run_id], |r| {
            let aid: String = r.get(0)?;
            let raw_url = format!("/api/artifacts/{}/raw", aid);
            Ok(json!({
                "artifact_id": aid,
                "label": r.get::<_, String>(1)?,
                "mime_type": r.get::<_, String>(2)?,
                "size_bytes": r.get::<_, i64>(3)?,
                "timestamp": r.get::<_, String>(4)?,
                "raw_url": raw_url,
                "url": raw_url,
            }))
        })
        .map_err(|e| err_resp(e.into()))?
        .filter_map(|x| x.ok())
        .collect();
    Ok(Json(json!({ "run_id": run_id, "frames": frames })))
}

#[derive(Deserialize)]
struct RawArtifactQuery {
    token: Option<String>,
}

async fn api_get_artifact_raw(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Query(q): Query<RawArtifactQuery>,
) -> Result<Response, (StatusCode, Json<Value>)> {
    if let Some(expected) = &state.auth_token {
        let header_tok = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "));
        if header_tok != Some(expected.as_str()) && q.token.as_deref() != Some(expected.as_str()) {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Unauthorized raw artifact request" })),
            ));
        }
    }
    let (mime_type, file_path, content_text): (String, Option<String>, Option<String>) = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        conn.query_row(
            "SELECT mime_type, file_path, content_text FROM artifacts WHERE id = ?1",
            params![id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|_| (StatusCode::NOT_FOUND, Json(json!({ "error": "Artifact not found" }))))?
    };
    let bytes = if let Some(fp) = file_path.filter(|s| Path::new(s).is_file()) {
        std::fs::read(&fp).map_err(|e| err_resp(e.into()))?
    } else if let Some(txt) = content_text {
        txt.into_bytes()
    } else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "Artifact payload missing on disk" }))));
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime_type)
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .body(axum::body::Body::from(bytes))
        .map_err(|e| err_resp(e.into()))
}

// --- OS Port Manager ---

async fn api_list_ports(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let preview_pids: std::collections::HashSet<u32> = {
        let mgr = state.preview.lock().await;
        mgr.sessions.values().filter_map(|s| s.info.pid).collect()
    };
    let ports = tokio::task::spawn_blocking(move || list_listening_ports_os(&preview_pids))
        .await
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ports": ports })))
}

#[derive(Deserialize)]
struct KillPortBody {
    pid: u32,
}

async fn api_kill_port(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<KillPortBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let pid = b.pid;
    let runtime_pid = std::process::id();
    if let Err(msg) = is_safe_pid_to_kill(pid, runtime_pid, "") {
        return Err((StatusCode::FORBIDDEN, Json(json!({ "error": msg }))));
    }
    let list = tokio::task::spawn_blocking(move || list_listening_ports_os(&Default::default()))
        .await
        .map_err(|e| err_resp(e.into()))?;
    let Some(entry) = list.iter().find(|p| p.pid == pid) else {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("PID {pid} is not an active listening port process") })),
        ));
    };
    let pname = entry.process_name.clone();
    if let Err(msg) = is_safe_pid_to_kill(pid, runtime_pid, &pname) {
        return Err((StatusCode::FORBIDDEN, Json(json!({ "error": msg }))));
    }
    tokio::task::spawn_blocking(move || crate::computer_use::terminate_process_pid(pid))
        .await
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "ok": true, "pid": pid, "process_name": pname })))
}

#[derive(Deserialize)]
struct ProbePortBody {
    host: Option<String>,
    port: u16,
}

async fn api_probe_port(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ProbePortBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let host = b
        .host
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("127.0.0.1")
        .to_string();
    let addr = format!("{host}:{}", b.port);
    let started = std::time::Instant::now();
    let open = tokio::time::timeout(
        std::time::Duration::from_millis(1500),
        tokio::net::TcpStream::connect(&addr),
    )
    .await
    .is_ok_and(|res| res.is_ok());
    Ok(Json(json!({
        "host": host,
        "port": b.port,
        "open": open,
        "latency_ms": started.elapsed().as_millis() as u64,
    })))
}

// --- Persistent Browser Profiles, CDP Inspect, Handover, Element Picker & Auto-Verify ---

async fn api_browser_list_profiles(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let profiles = browser_cdp::list_browser_profiles(&state.db).map_err(err_resp)?;
    Ok(Json(json!({ "profiles": profiles })))
}

#[derive(Deserialize)]
struct CreateBrowserProfileBody {
    name: String,
    kind: Option<String>,
}

async fn api_browser_create_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CreateBrowserProfileBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let profile = browser_cdp::create_browser_profile(&state.db, &b.name, b.kind.as_deref())
        .map_err(err_resp)?;
    Ok(Json(json!({ "profile": profile })))
}

async fn api_browser_delete_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deleted = browser_cdp::delete_browser_profile(&state.db, &state.runs.browser_cdp, &id)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": deleted, "id": id })))
}

async fn api_browser_discover_profiles(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let profiles = browser_cdp::discover_local_browser_profiles(&state.db)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "profiles": profiles })))
}

async fn api_browser_clone_profile(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let profile = browser_cdp::clone_browser_profile_to_safe_copy(&state.db, &id).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "profile": profile })))
}

#[derive(Deserialize, Default)]
struct CloneBrowserProfileBody {
    id: Option<String>,
    profile_id: Option<String>,
}

async fn api_browser_clone_profile_body(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CloneBrowserProfileBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let target = b
        .id
        .as_deref()
        .or(b.profile_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "id or profile_id is required" })),
            )
        })?;
    let profile = browser_cdp::clone_browser_profile_to_safe_copy(&state.db, target).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "profile": profile })))
}

#[derive(Deserialize, Default)]
struct BotPermissionQuery {
    profile_id: Option<String>,
}

async fn enrich_permission_json(
    state: &AppState,
    rec: browser_cdp::BotBrowserPermissionRecord,
) -> Value {
    let connected_pid = state
        .runs
        .browser_cdp
        .session
        .lock()
        .await
        .as_ref()
        .map(|s| s.profile_id.clone());
    let sess_ok = state
        .runs
        .browser_cdp
        .is_profile_session_allowed_for_bot(&rec.bot_id, &rec.profile_id);
    let (effective, status) = browser_cdp::compute_permission_projection(
        &rec.permission,
        connected_pid.as_deref(),
        &rec.profile_id,
        sess_ok,
    );
    let mut val = serde_json::to_value(&rec).unwrap_or_else(|_| json!({}));
    if let Some(obj) = val.as_object_mut() {
        obj.insert("desired".into(), json!(rec.permission));
        obj.insert("effective".into(), json!(effective));
        obj.insert("status".into(), json!(status));
    }
    val
}

async fn api_list_all_browser_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let raw = browser_cdp::list_bot_browser_permissions(&state.db, None).map_err(err_resp)?;
    let mut permissions = Vec::with_capacity(raw.len());
    for rec in raw {
        permissions.push(enrich_permission_json(&state, rec).await);
    }
    Ok(Json(json!({ "permissions": permissions })))
}

async fn api_bot_list_browser_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(bot_id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let raw = browser_cdp::list_bot_browser_permissions(&state.db, Some(&bot_id)).map_err(err_resp)?;
    let mut permissions = Vec::with_capacity(raw.len());
    for rec in raw {
        permissions.push(enrich_permission_json(&state, rec).await);
    }
    Ok(Json(json!({ "permissions": permissions })))
}

#[derive(Deserialize)]
struct SetBotBrowserPermBody {
    profile_id: String,
    permission: String,
    #[serde(default)]
    granted_by: Option<String>,
}

async fn api_bot_set_browser_permission(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(bot_id): AxPath<String>,
    Json(b): Json<SetBotBrowserPermBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let record = browser_cdp::set_bot_browser_permission(
        &state.db,
        &bot_id,
        &b.profile_id,
        &b.permission,
        b.granted_by.as_deref().unwrap_or("user"),
    )
    .map_err(err_resp)?;
    if matches!(record.permission.as_str(), "ask" | "deny") {
        state
            .runs
            .browser_cdp
            .revoke_profile_session_allow(&record.bot_id, &record.profile_id);
    }
    let enriched = enrich_permission_json(&state, record).await;
    Ok(Json(json!({
        "ok": true,
        "permission": enriched,
        "desired": enriched["desired"],
        "effective": enriched["effective"],
        "status": enriched["status"],
    })))
}

async fn api_bot_delete_browser_permission(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(bot_id): AxPath<String>,
    Query(q): Query<BotPermissionQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let canon_bot = browser_cdp::canonicalize_bot_id(&state.db, &bot_id);
    if let Some(pid) = q.profile_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        state
            .runs
            .browser_cdp
            .revoke_profile_session_allow(&canon_bot, pid);
    } else {
        state.runs.browser_cdp.revoke_all_for_bot_session(&canon_bot);
    }
    let removed = browser_cdp::reset_bot_browser_permission(
        &state.db,
        &canon_bot,
        q.profile_id.as_deref(),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

async fn api_bot_delete_browser_permission_by_id(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath((bot_id, profile_id)): AxPath<(String, String)>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let canon_bot = browser_cdp::canonicalize_bot_id(&state.db, &bot_id);
    state
        .runs
        .browser_cdp
        .revoke_profile_session_allow(&canon_bot, &profile_id);
    let removed = browser_cdp::reset_bot_browser_permission(&state.db, &canon_bot, Some(&profile_id))
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

#[derive(Deserialize, Default)]
struct OpenBrowserSessionBody {
    profile_id: Option<String>,
    url: Option<String>,
    side_by_side: Option<bool>,
    confirmed: Option<bool>,
    bot_id: Option<String>,
}

async fn api_browser_session_open(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<OpenBrowserSessionBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let confirmed = b.confirmed.unwrap_or(false);
    enforce_bot_browser_profile_access(
        &state.db,
        &state.runs.browser_cdp,
        b.bot_id.as_deref(),
        b.profile_id.as_deref(),
        confirmed,
    )?;
    if confirmed {
        if let Some(pid) = b.profile_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let canon_bot = browser_cdp::canonicalize_bot_id(
                &state.db,
                b.bot_id
                    .as_deref()
                    .unwrap_or(browser_cdp::DEFAULT_BROWSER_BOT_ID),
            );
            state
                .runs
                .browser_cdp
                .allow_profile_for_bot_session(&canon_bot, pid);
        }
    }
    let sess = browser_cdp::open_browser_session(
        &state.db,
        &state.runs.browser_cdp,
        b.profile_id.as_deref(),
        b.url.as_deref(),
        b.side_by_side.unwrap_or(false),
        confirmed,
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(sess))
}

#[derive(Deserialize, Default)]
struct SmartConnectBrowserBody {
    profile_id: Option<String>,
    url: Option<String>,
    side_by_side: Option<bool>,
    grant_session_allow: Option<bool>,
    bot_id: Option<String>,
}

async fn api_browser_smart_connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<SmartConnectBrowserBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let res = browser_cdp::smart_connect_browser_for_bot(
        &state.db,
        &state.runs.browser_cdp,
        b.bot_id.as_deref(),
        b.profile_id.as_deref(),
        b.url.as_deref(),
        b.side_by_side.unwrap_or(false),
        b.grant_session_allow.unwrap_or(false),
    )
    .await
    .map_err(err_resp)?;
    if res.get("denied").and_then(|v| v.as_bool()) == Some(true) {
        return Err((StatusCode::FORBIDDEN, Json(res)));
    }
    Ok(Json(res))
}

#[derive(Deserialize)]
struct SessionAllowBrowserBody {
    profile_id: String,
    bot_id: Option<String>,
    persist: Option<bool>,
}

async fn api_browser_session_allow(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<SessionAllowBrowserBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let pid = b.profile_id.trim();
    if pid.is_empty() {
        return Err((StatusCode::BAD_REQUEST, Json(json!({ "error": "profile_id is required" }))));
    }
    let target_bot = browser_cdp::canonicalize_bot_id(
        &state.db,
        b.bot_id
            .as_deref()
            .unwrap_or(browser_cdp::DEFAULT_BROWSER_BOT_ID),
    );
    if !b.persist.unwrap_or(false)
        && browser_cdp::evaluate_bot_browser_permission(&state.db, &target_bot, pid)
            .ok()
            .as_deref()
            == Some("deny")
    {
        state
            .runs
            .browser_cdp
            .revoke_profile_session_allow(&target_bot, pid);
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "ok": false,
                "denied": true,
                "desired": "deny",
                "effective": "deny",
                "status": "denied",
                "bot_id": target_bot,
                "profile_id": pid,
                "error": format!("Bot '{target_bot}' is explicitly denied access to profile '{pid}'."),
            })),
        ));
    }
    state
        .runs
        .browser_cdp
        .allow_profile_for_bot_session(&target_bot, pid);
    if b.persist.unwrap_or(false) {
        browser_cdp::set_bot_browser_permission(&state.db, &target_bot, pid, "allow", "user")
            .map_err(err_resp)?;
    }
    let connected_pid = state
        .runs
        .browser_cdp
        .session
        .lock()
        .await
        .as_ref()
        .map(|s| s.profile_id.clone());
    let desired = if b.persist.unwrap_or(false) {
        "allow".to_string()
    } else {
        browser_cdp::evaluate_bot_browser_permission(&state.db, &target_bot, pid)
            .unwrap_or_else(|_| "ask".into())
    };
    let (effective, status) = browser_cdp::compute_permission_projection(
        &desired,
        connected_pid.as_deref(),
        pid,
        true,
    );
    Ok(Json(json!({
        "ok": true,
        "bot_id": target_bot,
        "profile_id": pid,
        "desired": desired,
        "effective": effective,
        "status": status,
        "session_allowed": true,
        "session_allowed_profiles": state.runs.browser_cdp.list_session_allowed_profiles(),
    })))
}

// --- R6: External Service Connectors (GitHub, Render, Vercel, Supabase, Neon, Cloudflare, Linear, Slack/Discord) ---

#[derive(Deserialize, Default)]
struct ConnectorBindingsQuery {
    workspace_root: String,
}

#[derive(Deserialize)]
struct UpsertBindingBody {
    workspace_root: String,
    connector_id: String,
    target_id: String,
    target_name: String,
    #[serde(default)]
    config: Option<Value>,
}

#[derive(Deserialize, Default)]
struct DeleteBindingQuery {
    workspace_root: String,
}

#[derive(Deserialize)]
struct GitHubDeviceStartBody {
    client_id: String,
    #[serde(default)]
    scopes: Vec<String>,
    oauth_base: Option<String>,
}

#[derive(Deserialize)]
struct GitHubDevicePollBody {
    client_id: String,
    device_code: String,
    oauth_base: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct TokenConnectBody {
    #[serde(default)]
    token: String,
    team_id: Option<String>,
    account_id: Option<String>,
    webhook_url: Option<String>,
    channel_id: Option<String>,
    #[serde(alias = "api_base_url")]
    api_base: Option<String>,
}

#[derive(Deserialize, Default)]
struct PaginationApiQuery {
    page: Option<u32>,
    per_page: Option<u32>,
    api_base: Option<String>,
}

#[derive(Deserialize, Default)]
struct GitHubStatusQuery {
    workspace_root: String,
}

#[derive(Deserialize)]
struct GitHubCommitBody {
    workspace_root: String,
    message: String,
    files: Option<Vec<String>>,
    stage_all: Option<bool>,
}

#[derive(Deserialize)]
struct GitHubPushBody {
    workspace_root: String,
    remote: Option<String>,
    branch: Option<String>,
    set_upstream: Option<bool>,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Deserialize)]
struct GitHubCreatePrBody {
    workspace_root: String,
    owner: Option<String>,
    repo: Option<String>,
    title: String,
    head: Option<String>,
    base: Option<String>,
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    api_base: Option<String>,
}

#[derive(Deserialize, Default)]
struct RenderServiceQuery {
    service_id: String,
    deploy_id: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct RenderDeployBody {
    service_id: String,
    #[serde(default)]
    clear_cache: bool,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct EnvSyncEntry {
    key: String,
    value: Option<String>,
}

#[derive(Deserialize)]
struct RenderEnvSyncBody {
    service_id: String,
    #[serde(default)]
    entries: Vec<EnvSyncEntry>,
    #[serde(default)]
    secret_keys: Vec<String>,
    workspace_root: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize, Default)]
struct VercelQuery {
    project_id: Option<String>,
    deployment_id: Option<String>,
    team_id: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct VercelDeployBody {
    project_name: String,
    target: Option<String>,
    git_source: Option<Value>,
    team_id: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct VercelEnvSyncBody {
    project_id: String,
    #[serde(default)]
    entries: Vec<EnvSyncEntry>,
    #[serde(default)]
    secret_keys: Vec<String>,
    #[serde(default)]
    targets: Vec<String>,
    workspace_root: Option<String>,
    team_id: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize, Default)]
struct ProjectRefQuery {
    project_ref: Option<String>,
    project_id: Option<String>,
    account_id: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct SupabaseImportBody {
    workspace_root: String,
    project_ref: String,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct NeonCreateBranchBody {
    project_id: String,
    branch_name: String,
    parent_id: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct CloudflarePurgeBody {
    zone_id: String,
    #[serde(default)]
    purge_everything: bool,
    #[serde(default)]
    files: Vec<String>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct LinearCommentBody {
    issue_id: String,
    body: String,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct ConnectorNotifyBody {
    provider: String,
    text: String,
    channel_id: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize, Default)]
struct GenericTestQuery {
    api_base: Option<String>,
}

fn resolve_env_sync_pairs(
    db: &Database,
    entries: &[EnvSyncEntry],
    secret_keys: &[String],
    workspace_root: Option<&str>,
) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for e in entries {
        if let Some(ref val) = e.value {
            if !e.key.trim().is_empty() {
                pairs.push((e.key.trim().to_string(), val.clone()));
            }
        }
    }
    for k in secret_keys {
        let trimmed = k.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(plain) = crate::vault::get_vault_secret_by_key(db, workspace_root, &[trimmed]) {
            pairs.push((trimmed.to_string(), plain));
        }
    }
    pairs
}

async fn api_list_connectors(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let connectors = crate::connectors::list_connectors(&state.db).map_err(err_resp)?;
    let enriched: Vec<Value> = connectors
        .into_iter()
        .map(|c| {
            let linked_mcp_preset = linked_mcp_preset_for_connector(&c.provider);
            let suggested_secret_id = suggested_secret_id_for_provider(&c.provider);
            let mut val = serde_json::to_value(&c).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("linked_mcp_preset".into(), json!(linked_mcp_preset));
                obj.insert("suggested_secret_id".into(), json!(suggested_secret_id));
            }
            val
        })
        .collect();
    Ok(Json(json!({ "connectors": enriched })))
}

async fn api_list_connector_bindings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ConnectorBindingsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let bindings = crate::connectors::list_workspace_bindings(&state.db, &q.workspace_root).map_err(err_resp)?;
    let detected = crate::connectors::auto_detect_workspace_bindings(Path::new(&q.workspace_root));
    Ok(Json(json!({ "bindings": bindings, "detected": detected })))
}

async fn api_upsert_connector_binding(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<UpsertBindingBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = crate::connectors::upsert_workspace_binding(
        &state.db,
        &b.workspace_root,
        &b.connector_id,
        &b.target_id,
        &b.target_name,
        b.config.unwrap_or_else(|| json!({})),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "binding": rec })))
}

async fn api_delete_connector_binding(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Query(q): Query<DeleteBindingQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deleted = crate::connectors::delete_workspace_binding(&state.db, &q.workspace_root, &id).map_err(err_resp)?;
    Ok(Json(json!({ "ok": deleted, "id": id })))
}

async fn api_github_device_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<GitHubDeviceStartBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::github_device_flow_start(&b.client_id, &b.scopes, b.oauth_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(serde_json::to_value(res).map_err(|e| err_resp(e.into()))?))
}

async fn api_github_device_poll(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<GitHubDevicePollBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::github_device_flow_poll(
        &state.db,
        &b.client_id,
        &b.device_code,
        b.oauth_base.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(serde_json::to_value(res).map_err(|e| err_resp(e.into()))?))
}

async fn api_github_connect_pat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<TokenConnectBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = crate::connectors::connect_github_pat(&state.db, &b.token, b.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "connector": rec })))
}

async fn api_github_repos(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PaginationApiQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let repos = crate::connectors::github_list_repos(
        &state.db,
        q.page.unwrap_or(1),
        q.per_page.unwrap_or(30),
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "repos": repos })))
}

#[derive(Deserialize)]
struct GitHubCreateRepoBody {
    name: String,
    description: Option<String>,
    #[serde(default = "default_true_flag")]
    private: bool,
    #[serde(default)]
    auto_init: bool,
    api_base: Option<String>,
}

fn default_true_flag() -> bool {
    true
}

#[derive(Deserialize)]
struct GitHubInitPushBody {
    workspace_root: String,
    repo_name: Option<String>,
    description: Option<String>,
    #[serde(default = "default_true_flag")]
    private: bool,
    branch: Option<String>,
    commit_message: Option<String>,
    remote_url: Option<String>,
    #[serde(default)]
    confirmed: bool,
    api_base: Option<String>,
}

async fn api_github_create_repo(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<GitHubCreateRepoBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::github_create_repo(
        &state.db,
        crate::connectors::GitHubCreateRepoSpec {
            name: b.name,
            description: b.description,
            private: b.private,
            auto_init: b.auto_init,
        },
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "repository": res })))
}

async fn api_github_init_push(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<GitHubInitPushBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if !b.confirmed {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "Direct git init & push requires explicit confirmed=true confirmation.",
                "requires_confirmation": true,
            })),
        ));
    }
    let res = crate::connectors::github_init_and_push(
        &state.db,
        Path::new(&b.workspace_root),
        b.repo_name.as_deref(),
        b.description.as_deref(),
        b.private,
        b.branch.as_deref(),
        b.commit_message.as_deref(),
        b.remote_url.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_github_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GitHubStatusQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let status = crate::connectors::github_workspace_status(Path::new(&q.workspace_root)).map_err(err_resp)?;
    Ok(Json(status))
}

async fn api_github_commit(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<GitHubCommitBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::github_commit(
        Path::new(&b.workspace_root),
        &b.message,
        b.files.as_deref(),
        b.stage_all.unwrap_or(true),
    )
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_github_push(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<GitHubPushBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    if !b.confirmed {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "Direct git push requires explicit confirmed=true confirmation.",
                "requires_confirmation": true,
            })),
        ));
    }
    let res = crate::connectors::github_push(
        &state.db,
        Path::new(&b.workspace_root),
        b.remote.as_deref(),
        b.branch.as_deref(),
        b.set_upstream.unwrap_or(false),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_github_create_pr(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<GitHubCreatePrBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = Path::new(&b.workspace_root);
    let head = if let Some(ref h) = b.head.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        (*h).to_string()
    } else {
        crate::connectors::github_workspace_status(ws)
            .ok()
            .and_then(|v| v.get("branch").and_then(|x| x.as_str()).map(String::from))
            .unwrap_or_else(|| "main".to_string())
    };
    let res = crate::connectors::github_create_pr(
        &state.db,
        ws,
        b.owner.as_deref(),
        b.repo.as_deref(),
        &b.title,
        &head,
        b.base.as_deref().unwrap_or("main"),
        b.body.as_deref(),
        b.draft,
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_render_connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<TokenConnectBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = crate::connectors::connect_render(&state.db, &b.token, b.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "connector": rec })))
}

async fn api_render_services(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GenericTestQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let services = crate::connectors::render_list_services(&state.db, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "services": services })))
}

async fn api_render_deploys(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RenderServiceQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deploys = crate::connectors::render_list_deploys(&state.db, &q.service_id, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "deploys": deploys })))
}

async fn api_render_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RenderServiceQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let logs = crate::connectors::render_get_logs(
        &state.db,
        &q.service_id,
        q.deploy_id.as_deref(),
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "logs": logs })))
}

async fn api_render_env(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<RenderServiceQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let env_vars = crate::connectors::render_list_env_vars_masked(&state.db, &q.service_id, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "env_vars": env_vars })))
}

async fn api_render_deploy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RenderDeployBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deploy = crate::connectors::trigger_render_deploy(
        &state.db,
        &b.service_id,
        b.clear_cache,
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "deploy": deploy })))
}

async fn api_render_env_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RenderEnvSyncBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let pairs = resolve_env_sync_pairs(&state.db, &b.entries, &b.secret_keys, b.workspace_root.as_deref());
    let res = crate::connectors::sync_render_env_vars(
        &state.db,
        &b.service_id,
        &pairs,
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct RenderEnvVarInput {
    key: String,
    #[serde(default)]
    value: String,
}

#[derive(Deserialize)]
struct RenderCreateServiceBody {
    service_type: Option<String>,
    name: String,
    owner_id: Option<String>,
    repo: String,
    branch: Option<String>,
    root_dir: Option<String>,
    runtime: Option<String>,
    plan: Option<String>,
    region: Option<String>,
    build_command: Option<String>,
    start_command: Option<String>,
    publish_path: Option<String>,
    health_check_path: Option<String>,
    dockerfile_path: Option<String>,
    docker_context: Option<String>,
    schedule: Option<String>,
    auto_deploy: Option<bool>,
    #[serde(default)]
    env_vars: Vec<RenderEnvVarInput>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct RenderEnvUpsertBody {
    service_id: String,
    key: String,
    value: String,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct RenderCreatePostgresBody {
    name: String,
    owner_id: Option<String>,
    database_name: Option<String>,
    database_user: Option<String>,
    plan: Option<String>,
    region: Option<String>,
    version: Option<String>,
    api_base: Option<String>,
}

#[derive(Deserialize)]
struct RenderCreateKeyValueBody {
    name: String,
    owner_id: Option<String>,
    plan: Option<String>,
    region: Option<String>,
    maxmemory_policy: Option<String>,
    api_base: Option<String>,
}

async fn api_render_owners(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GenericTestQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let owners = crate::connectors::render_list_owners(&state.db, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "owners": owners })))
}

async fn api_render_create_service(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RenderCreateServiceBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let env_pairs = b
        .env_vars
        .into_iter()
        .map(|e| (e.key, e.value))
        .collect();
    let res = crate::connectors::render_create_service(
        &state.db,
        crate::connectors::RenderCreateServiceSpec {
            service_type: b.service_type,
            name: b.name,
            owner_id: b.owner_id,
            repo: b.repo,
            branch: b.branch,
            root_dir: b.root_dir,
            runtime: b.runtime,
            plan: b.plan,
            region: b.region,
            build_command: b.build_command,
            start_command: b.start_command,
            publish_path: b.publish_path,
            health_check_path: b.health_check_path,
            dockerfile_path: b.dockerfile_path,
            docker_context: b.docker_context,
            schedule: b.schedule,
            auto_deploy: b.auto_deploy,
            env_vars: env_pairs,
        },
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "service": res })))
}

async fn api_render_env_upsert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RenderEnvUpsertBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::render_upsert_env_var(
        &state.db,
        &b.service_id,
        &b.key,
        &b.value,
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_render_postgres(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GenericTestQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let postgres = crate::connectors::render_list_postgres(&state.db, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "postgres": postgres })))
}

async fn api_render_create_postgres(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RenderCreatePostgresBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::render_create_postgres(
        &state.db,
        &b.name,
        b.owner_id.as_deref(),
        b.database_name.as_deref(),
        b.database_user.as_deref(),
        b.plan.as_deref(),
        b.region.as_deref(),
        b.version.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "postgres": res })))
}

async fn api_render_key_value(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GenericTestQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let key_value = crate::connectors::render_list_key_value(&state.db, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "key_value": key_value })))
}

async fn api_render_create_key_value(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RenderCreateKeyValueBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::render_create_key_value(
        &state.db,
        &b.name,
        b.owner_id.as_deref(),
        b.plan.as_deref(),
        b.region.as_deref(),
        b.maxmemory_policy.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "key_value": res })))
}

async fn api_vercel_connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<TokenConnectBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = crate::connectors::connect_vercel(
        &state.db,
        &b.token,
        b.team_id.as_deref(),
        None,
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "connector": rec })))
}

async fn api_vercel_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<VercelQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let projects = crate::connectors::vercel_list_projects(
        &state.db,
        q.team_id.as_deref(),
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "projects": projects })))
}

#[derive(Deserialize)]
struct VercelCreateProjectBody {
    name: String,
    framework: Option<String>,
    git_repo: Option<String>,
    root_dir: Option<String>,
    build_command: Option<String>,
    output_dir: Option<String>,
    team_id: Option<String>,
    api_base: Option<String>,
}

async fn api_vercel_create_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<VercelCreateProjectBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let project = crate::connectors::vercel_create_project(
        &state.db,
        &b.name,
        b.framework.as_deref(),
        b.git_repo.as_deref(),
        b.root_dir.as_deref(),
        b.build_command.as_deref(),
        b.output_dir.as_deref(),
        b.team_id.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "project": project })))
}

async fn api_vercel_deployments(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<VercelQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deployments = crate::connectors::vercel_list_deployments(
        &state.db,
        q.project_id.as_deref(),
        q.team_id.as_deref(),
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "deployments": deployments })))
}

async fn api_vercel_logs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<VercelQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let did = q
        .deployment_id
        .as_deref()
        .ok_or_else(|| err_resp(anyhow::anyhow!("deployment_id is required")))?;
    let events = crate::connectors::vercel_get_deployment_events(
        &state.db,
        did,
        q.team_id.as_deref(),
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "events": events })))
}

async fn api_vercel_domains(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<VercelQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let pid = q
        .project_id
        .as_deref()
        .ok_or_else(|| err_resp(anyhow::anyhow!("project_id is required")))?;
    let domains = crate::connectors::vercel_list_domains(
        &state.db,
        pid,
        q.team_id.as_deref(),
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "domains": domains })))
}

async fn api_vercel_deploy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<VercelDeployBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deploy = crate::connectors::trigger_vercel_deploy(
        &state.db,
        &b.project_name,
        b.target.as_deref(),
        b.git_source,
        b.team_id.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "deployment": deploy })))
}

async fn api_vercel_env_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<VercelEnvSyncBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let pairs = resolve_env_sync_pairs(&state.db, &b.entries, &b.secret_keys, b.workspace_root.as_deref());
    let res = crate::connectors::sync_vercel_env_vars(
        &state.db,
        &b.project_id,
        &pairs,
        &b.targets,
        b.team_id.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_supabase_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ProjectRefQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let projects = crate::connectors::supabase_list_projects(&state.db, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "projects": projects })))
}

async fn api_supabase_migrations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ProjectRefQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let pref = q
        .project_ref
        .as_deref()
        .or(q.project_id.as_deref())
        .ok_or_else(|| err_resp(anyhow::anyhow!("project_ref is required")))?;
    let migrations = crate::connectors::supabase_list_migrations(&state.db, pref, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "migrations": migrations })))
}

async fn api_supabase_import_vault(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<SupabaseImportBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::supabase_import_keys_to_vault(
        &state.db,
        &b.workspace_root,
        &b.project_ref,
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_neon_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ProjectRefQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let projects = crate::connectors::neon_list_projects(&state.db, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "projects": projects })))
}

#[derive(Deserialize)]
struct NeonCreateProjectBody {
    name: Option<String>,
    region_id: Option<String>,
    pg_version: Option<u64>,
    api_base: Option<String>,
}

async fn api_neon_create_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<NeonCreateProjectBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let project = crate::connectors::neon_create_project(
        &state.db,
        b.name.as_deref(),
        b.region_id.as_deref(),
        b.pg_version,
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "project": project })))
}

async fn api_neon_branches(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ProjectRefQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let pid = q
        .project_id
        .as_deref()
        .ok_or_else(|| err_resp(anyhow::anyhow!("project_id is required")))?;
    let branches = crate::connectors::neon_list_branches(&state.db, pid, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "branches": branches })))
}

async fn api_neon_create_branch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<NeonCreateBranchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::neon_create_branch(
        &state.db,
        &b.project_id,
        &b.branch_name,
        b.parent_id.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "branch": res })))
}

async fn api_cloudflare_resources(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ProjectRefQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::cloudflare_list_pages_and_workers(
        &state.db,
        q.account_id.as_deref(),
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_cloudflare_purge_cache(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CloudflarePurgeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::cloudflare_purge_cache(
        &state.db,
        &b.zone_id,
        b.purge_everything,
        &b.files,
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "result": res })))
}

async fn api_linear_issues(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<GenericTestQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let issues = crate::connectors::linear_list_assigned_issues(&state.db, q.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "issues": issues })))
}

async fn api_linear_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<LinearCommentBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::linear_add_comment(&state.db, &b.issue_id, &b.body, b.api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "comment": res })))
}

async fn api_connectors_notify(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ConnectorNotifyBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::connectors::send_notification_message(
        &state.db,
        &b.provider,
        &b.text,
        b.channel_id.as_deref(),
        b.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_connector_connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(provider): AxPath<String>,
    Json(b): Json<TokenConnectBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let norm = crate::connectors::normalize_provider_id(&provider).map_err(err_resp)?;
    let rec = match norm.as_str() {
        "github" => crate::connectors::connect_github_pat(&state.db, &b.token, b.api_base.as_deref())
            .await
            .map_err(err_resp)?,
        "render" => crate::connectors::connect_render(&state.db, &b.token, b.api_base.as_deref())
            .await
            .map_err(err_resp)?,
        "vercel" => crate::connectors::connect_vercel(
            &state.db,
            &b.token,
            b.team_id.as_deref(),
            None,
            b.api_base.as_deref(),
        )
        .await
        .map_err(err_resp)?,
        "supabase" => crate::connectors::connect_supabase(&state.db, &b.token, b.api_base.as_deref())
            .await
            .map_err(err_resp)?,
        "neon" => crate::connectors::connect_neon(&state.db, &b.token, b.api_base.as_deref())
            .await
            .map_err(err_resp)?,
        "cloudflare" => crate::connectors::connect_cloudflare(
            &state.db,
            &b.token,
            b.account_id.as_deref(),
            b.api_base.as_deref(),
        )
        .await
        .map_err(err_resp)?,
        "linear" => crate::connectors::connect_linear(&state.db, &b.token, b.api_base.as_deref())
            .await
            .map_err(err_resp)?,
        "slack" | "discord" => crate::connectors::connect_webhook_or_bot(
            &state.db,
            &norm,
            b.webhook_url.as_deref(),
            if b.token.trim().is_empty() { None } else { Some(b.token.as_str()) },
            b.channel_id.as_deref(),
            b.api_base.as_deref(),
        )
        .await
        .map_err(err_resp)?,
        _ => return Err(err_resp(anyhow::anyhow!("Unsupported connector: {norm}"))),
    };
    Ok(Json(json!({ "ok": true, "connector": rec })))
}

async fn api_connector_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(provider): AxPath<String>,
    body: Option<Json<GenericTestQuery>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let api_base = body.and_then(|Json(q)| q.api_base);
    let rec = crate::connectors::test_connector(&state.db, &provider, api_base.as_deref())
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "connector": rec })))
}

async fn api_connector_disconnect(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(provider): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let removed = crate::connectors::disconnect_connector(&state.db, &provider).map_err(err_resp)?;
    Ok(Json(json!({ "ok": removed, "provider": provider })))
}

async fn api_browser_session_close(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let out = state
        .runs
        .browser_cdp
        .close_session()
        .await
        .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_browser_tabs_list(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let has_session = state.runs.browser_cdp.session.lock().await.is_some();
    if !has_session {
        return Ok(Json(json!({ "ok": true, "tabs": [] })));
    }
    let tabs = browser_cdp::cdp_list_tabs(&state.runs.browser_cdp)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "tabs": tabs })))
}

#[derive(Deserialize)]
struct BrowserTabTargetBody {
    target_id: String,
}

async fn api_browser_tabs_switch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<BrowserTabTargetBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let tab = browser_cdp::cdp_switch_tab(&state.runs.browser_cdp, &b.target_id)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "active_tab": tab })))
}

#[derive(Deserialize, Default)]
struct BrowserNewTabBody {
    url: Option<String>,
    profile_id: Option<String>,
    confirmed: Option<bool>,
}

async fn api_browser_tabs_new(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<BrowserNewTabBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let confirmed = b.confirmed.unwrap_or(false);
    let url_clean = b
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(u) = url_clean {
        if u != "about:blank" {
            browser_cdp::validate_browser_url(u, confirmed).map_err(|e| {
                (
                    StatusCode::FORBIDDEN,
                    Json(json!({ "error": e.to_string(), "requires_confirmation": true })),
                )
            })?;
        }
    }
    let has_session = state.runs.browser_cdp.session.lock().await.is_some();
    if !has_session {
        let opened = browser_cdp::open_browser_session(
            &state.db,
            &state.runs.browser_cdp,
            b.profile_id.as_deref(),
            url_clean,
            false,
            confirmed,
        )
        .await
        .map_err(err_resp)?;
        let tab = opened
            .pointer("/session/tabs/0")
            .cloned()
            .unwrap_or_else(|| {
                json!({
                    "id": opened.pointer("/session/id").and_then(|v| v.as_str()).unwrap_or("tab_1"),
                    "title": opened.pointer("/session/title").and_then(|v| v.as_str()).unwrap_or(""),
                    "url": opened.pointer("/session/current_url").and_then(|v| v.as_str()).unwrap_or("about:blank"),
                    "active": true,
                })
            });
        return Ok(Json(json!({ "ok": true, "tab": tab })));
    }
    let tab = browser_cdp::cdp_new_tab(&state.runs.browser_cdp, url_clean, confirmed)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "tab": tab })))
}

async fn api_browser_tabs_close(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<BrowserTabTargetBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    browser_cdp::cdp_close_tab(&state.runs.browser_cdp, &b.target_id)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
struct BrowserSnapshotRefsBody {
    profile_id: Option<String>,
    url: Option<String>,
    include_screenshot: Option<bool>,
    confirmed: Option<bool>,
    bot_id: Option<String>,
}

async fn api_browser_snapshot_refs(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<BrowserSnapshotRefsBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let confirmed = b.confirmed.unwrap_or(false);
    enforce_bot_browser_profile_access(
        &state.db,
        &state.runs.browser_cdp,
        b.bot_id.as_deref(),
        b.profile_id.as_deref(),
        confirmed,
    )?;
    let url_clean = b
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(u) = url_clean {
        browser_cdp::validate_browser_url(u, confirmed).map_err(|e| {
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": e.to_string(), "requires_confirmation": true })),
            )
        })?;
    }
    let req_pid = b
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let active_matches = {
        let guard = state.runs.browser_cdp.session.lock().await;
        match (&*guard, req_pid.as_deref()) {
            (Some(s), Some(pid)) => s.profile_id == pid || s.source_profile_id.as_deref() == Some(pid),
            (Some(_), None) => true,
            (None, _) => false,
        }
    };
    if !active_matches {
        browser_cdp::open_browser_session(
            &state.db,
            &state.runs.browser_cdp,
            req_pid.as_deref(),
            url_clean,
            false,
            confirmed,
        )
        .await
        .map_err(err_resp)?;
    } else if let Some(u) = url_clean {
        browser_cdp::cdp_navigate(&state.runs.browser_cdp, u, confirmed)
            .await
            .map_err(err_resp)?;
    }
    let snap = browser_cdp::cdp_snapshot_refs(
        &state.runs.browser_cdp,
        b.include_screenshot.unwrap_or(false),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(snap))
}

async fn api_browser_inspect(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let snap = state.runs.browser_cdp.inspect_snapshot().await;
    let mut obj = snap.as_object().cloned().unwrap_or_default();
    obj.insert("inspect".to_string(), snap);
    Ok(Json(Value::Object(obj)))
}

async fn api_browser_inspect_clear(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    state.runs.browser_cdp.clear_inspect_buffers();
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
struct HandoverResumeBody {
    run_id: Option<String>,
    note: Option<String>,
}

async fn api_browser_handover_resume(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<HandoverResumeBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let mut resumed_ids = Vec::new();
    if let Some(ref rid) = b.run_id {
        if state
            .runs
            .resolve_handover(rid, b.note.as_deref())
            .map_err(err_resp)?
        {
            resumed_ids.push(rid.clone());
        }
    } else {
        let waiting_ids: Vec<String> = state
            .runs
            .handover_waiters
            .lock()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        for rid in waiting_ids {
            if state
                .runs
                .resolve_handover(&rid, b.note.as_deref())
                .unwrap_or(false)
            {
                resumed_ids.push(rid);
            }
        }
    }
    Ok(Json(json!({ "ok": true, "resumed_run_ids": resumed_ids })))
}

#[derive(Deserialize, Default)]
struct PickerStartBody {
    url: Option<String>,
    target: Option<String>,
    profile_id: Option<String>,
    confirmed: Option<bool>,
}

async fn api_browser_picker_start(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<PickerStartBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let confirmed = b.confirmed.unwrap_or(false);
    let url_clean = b
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(u) = url_clean {
        browser_cdp::validate_browser_url(u, confirmed).map_err(|e| {
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": e.to_string(), "requires_confirmation": true })),
            )
        })?;
    }
    let _ = b.target.as_deref();
    let has_session = state.runs.browser_cdp.session.lock().await.is_some();
    if url_clean.is_some() || !has_session {
        browser_cdp::start_element_picker_with_options(
            &state.db,
            &state.runs.browser_cdp,
            url_clean,
            b.profile_id.as_deref(),
            confirmed,
        )
        .await
        .map_err(err_resp)?;
    } else {
        browser_cdp::start_element_picker(&state.runs.browser_cdp)
            .await
            .map_err(err_resp)?;
    }
    Ok(Json(json!({ "ok": true, "active": true })))
}

async fn api_browser_picker_result(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_opt = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let picked = browser_cdp::get_picker_result(&state.runs.browser_cdp, ws_opt)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "picked": picked })))
}

async fn api_browser_picker_stop(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    browser_cdp::stop_element_picker(&state.runs.browser_cdp)
        .await
        .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "active": false })))
}

#[derive(Deserialize, Default)]
struct VerifyUiBody {
    url: Option<String>,
    profile_id: Option<String>,
    workspace_root: Option<String>,
    viewports: Option<Vec<Value>>,
    confirmed: Option<bool>,
}

async fn api_browser_verify(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<VerifyUiBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let _ = b.workspace_root.as_deref();
    let parsed_viewports = b
        .viewports
        .as_deref()
        .map(browser_cdp::parse_viewport_specs)
        .filter(|v| !v.is_empty());
    let res = browser_cdp::run_verify_ui_with_options(
        &state.db,
        &state.runs.browser_cdp,
        b.url.as_deref(),
        b.profile_id.as_deref(),
        parsed_viewports,
        b.confirmed.unwrap_or(false),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "verify": res })))
}

// --- Files Engine (.xlsx / .pdf / .docx / .zip) ---

#[derive(Deserialize, Default)]
struct FilesExtractJsonBody {
    workspace_root: Option<String>,
    path: Option<String>,
    filename: Option<String>,
    base64: Option<String>,
    extract_zip_to: Option<String>,
}

#[derive(Deserialize, Default)]
struct FilesBatchJsonBody {
    workspace_root: Option<String>,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    files: Vec<FilesBatchBase64Item>,
    extract_zip_to: Option<String>,
}

#[derive(Deserialize)]
struct FilesBatchBase64Item {
    filename: String,
    base64: String,
}

async fn api_files_extract(
    State(state): State<AppState>,
    req: axum::extract::Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    use axum::extract::FromRequest;
    check_auth(&state, req.headers())?;
    let is_multipart = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("multipart/form-data"));

    if is_multipart {
        let mut mp = Multipart::from_request(req, &state)
            .await
            .map_err(|e| err_resp(anyhow::anyhow!("Multipart error: {e}")))?;
        let mut ws_root: Option<String> = None;
        let mut extract_zip_to: Option<String> = None;
        let mut filename = String::new();
        let mut file_bytes: Vec<u8> = Vec::new();
        while let Some(field) = mp
            .next_field()
            .await
            .map_err(|e| err_resp(anyhow::anyhow!("Multipart field error: {e}")))?
        {
            let name = field.name().unwrap_or("").to_string();
            if name == "workspace_root" {
                ws_root = Some(field.text().await.map_err(|e| err_resp(e.into()))?);
            } else if name == "extract_zip_to" {
                extract_zip_to = Some(field.text().await.map_err(|e| err_resp(e.into()))?);
            } else if name == "file" || file_bytes.is_empty() {
                if let Some(fn_name) = field.file_name() {
                    filename = fn_name.to_string();
                }
                file_bytes = field.bytes().await.map_err(|e| err_resp(e.into()))?.to_vec();
            }
        }
        if file_bytes.is_empty() {
            return Err(err_resp(anyhow::anyhow!("No uploaded file bytes provided")));
        }
        if filename.is_empty() {
            filename = "upload.bin".to_string();
        }
        let ws_p = ws_root.as_deref().map(Path::new);
        let parsed = crate::files_engine::extract_document_bytes(
            &filename,
            &file_bytes,
            ws_p,
            extract_zip_to.as_deref(),
        )
        .map_err(err_resp)?;
        return Ok(Json(json!({ "document": parsed })));
    }

    let raw_bytes = axum::body::Bytes::from_request(req, &state)
        .await
        .map_err(|e| err_resp(anyhow::anyhow!("JSON body read error: {e}")))?;
    let body: FilesExtractJsonBody =
        serde_json::from_slice(&raw_bytes).map_err(|e| err_resp(anyhow::anyhow!("Invalid JSON: {e}")))?;
    let ws_p = body.workspace_root.as_deref().map(Path::new);

    let (fname, bytes) = if let (Some(b64), Some(fn_str)) = (&body.base64, &body.filename) {
        use base64::Engine as _;
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|e| err_resp(anyhow::anyhow!("Invalid base64 payload: {e}")))?;
        (fn_str.clone(), decoded)
    } else if let (Some(ws), Some(rel)) = (ws_p, &body.path) {
        let abs = resolve_within_workspace(ws, rel).map_err(err_resp)?;
        let data = std::fs::read(&abs).map_err(|e| err_resp(e.into()))?;
        (rel.clone(), data)
    } else {
        return Err(err_resp(anyhow::anyhow!(
            "Provide either multipart file, (workspace_root + path), or (filename + base64)"
        )));
    };

    let parsed = crate::files_engine::extract_document_bytes(
        &fname,
        &bytes,
        ws_p,
        body.extract_zip_to.as_deref(),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "document": parsed })))
}

async fn api_files_batch(
    State(state): State<AppState>,
    req: axum::extract::Request,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    use axum::extract::FromRequest;
    check_auth(&state, req.headers())?;
    let is_multipart = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("multipart/form-data"));

    let mut results = Vec::new();
    if is_multipart {
        let mut mp = Multipart::from_request(req, &state)
            .await
            .map_err(|e| err_resp(anyhow::anyhow!("Multipart error: {e}")))?;
        let mut ws_root: Option<String> = None;
        let mut items: Vec<(String, Vec<u8>)> = Vec::new();
        while let Some(field) = mp
            .next_field()
            .await
            .map_err(|e| err_resp(anyhow::anyhow!("Multipart field error: {e}")))?
        {
            let name = field.name().unwrap_or("").to_string();
            if name == "workspace_root" {
                ws_root = Some(field.text().await.map_err(|e| err_resp(e.into()))?);
            } else {
                let fname = field.file_name().unwrap_or("upload.bin").to_string();
                let data = field.bytes().await.map_err(|e| err_resp(e.into()))?.to_vec();
                if !data.is_empty() {
                    items.push((fname, data));
                }
            }
        }
        let ws_p = ws_root.as_deref().map(Path::new);
        for (fname, bytes) in items {
            match crate::files_engine::extract_document_bytes(&fname, &bytes, ws_p, None) {
                Ok(doc) => results.push(json!({ "ok": true, "document": doc })),
                Err(err) => results.push(json!({ "ok": false, "filename": fname, "error": err.to_string() })),
            }
        }
        return Ok(Json(json!({ "results": results })));
    }

    let raw_bytes = axum::body::Bytes::from_request(req, &state)
        .await
        .map_err(|e| err_resp(anyhow::anyhow!("JSON body read error: {e}")))?;
    let body: FilesBatchJsonBody =
        serde_json::from_slice(&raw_bytes).map_err(|e| err_resp(anyhow::anyhow!("Invalid JSON: {e}")))?;
    let ws_p = body.workspace_root.as_deref().map(Path::new);

    if let Some(ws) = ws_p {
        for rel in &body.paths {
            match resolve_within_workspace(ws, rel).and_then(|abs| {
                let data = std::fs::read(&abs)?;
                crate::files_engine::extract_document_bytes(
                    rel,
                    &data,
                    Some(ws),
                    body.extract_zip_to.as_deref(),
                )
            }) {
                Ok(doc) => results.push(json!({ "ok": true, "document": doc })),
                Err(err) => results.push(json!({ "ok": false, "path": rel, "error": err.to_string() })),
            }
        }
    }
    for f in &body.files {
        use base64::Engine as _;
        match base64::engine::general_purpose::STANDARD
            .decode(f.base64.trim())
            .map_err(|e| anyhow::anyhow!(e))
            .and_then(|bytes| {
                crate::files_engine::extract_document_bytes(
                    &f.filename,
                    &bytes,
                    ws_p,
                    body.extract_zip_to.as_deref(),
                )
            }) {
            Ok(doc) => results.push(json!({ "ok": true, "document": doc })),
            Err(err) => results.push(json!({ "ok": false, "filename": f.filename, "error": err.to_string() })),
        }
    }
    Ok(Json(json!({ "results": results })))
}

// --- CI Diagnostics ---

#[derive(Deserialize)]
struct CiRunsQuery {
    workspace_root: String,
    api_base: Option<String>,
}

async fn api_ci_runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<CiRunsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let out = crate::ci_diagnostics::fetch_ci_runs(
        &state.db,
        Path::new(&q.workspace_root),
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(out))
}

async fn api_ci_diagnose(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(run_id): AxPath<u64>,
    Query(q): Query<CiRunsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rep = crate::ci_diagnostics::diagnose_ci_run(
        &state.db,
        Path::new(&q.workspace_root),
        run_id,
        q.api_base.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "diagnosis": rep })))
}

// --- API Tester ---

async fn api_http_endpoints(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = Path::new(&q.workspace_root).to_path_buf();
    let endpoints = tokio::task::spawn_blocking(move || crate::api_tester::scan_workspace_endpoints(&ws))
        .await
        .map_err(|e| err_resp(e.into()))?;
    Ok(Json(json!({ "endpoints": endpoints })))
}

async fn api_http_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<crate::api_tester::HttpRequestInput>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::api_tester::execute_http_request(&state.db, input)
        .await
        .map_err(err_resp)?;
    Ok(Json(res))
}

#[derive(Deserialize, Default)]
struct HttpHistoryQuery {
    workspace_root: Option<String>,
    limit: Option<usize>,
}

async fn api_http_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<HttpHistoryQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = crate::api_tester::list_http_history(
        &state.db,
        q.workspace_root.as_deref(),
        q.limit.unwrap_or(50),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "history": items })))
}

async fn api_http_history_delete(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deleted = crate::api_tester::delete_http_history_item(&state.db, &id).map_err(err_resp)?;
    Ok(Json(json!({ "ok": deleted, "id": id })))
}

// --- DB Explorer ---

async fn api_db_list_connections(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let (connections, discovered) = crate::db_explorer::list_db_connections(&state.db, q.workspace_root.as_deref())
        .map_err(err_resp)?;
    Ok(Json(json!({ "connections": connections, "discovered": discovered })))
}

#[derive(Deserialize)]
struct CreateDbConnBody {
    name: String,
    kind: Option<String>,
    url: String,
    workspace_root: Option<String>,
}

async fn api_db_create_connection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CreateDbConnBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let conn = crate::db_explorer::create_db_connection(
        &state.db,
        &b.name,
        b.kind.as_deref(),
        &b.url,
        b.workspace_root.as_deref(),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "connection": conn })))
}

async fn api_db_delete_connection(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deleted = crate::db_explorer::delete_db_connection(&state.db, &id).map_err(err_resp)?;
    Ok(Json(json!({ "ok": deleted, "id": id })))
}

#[derive(Deserialize, Default)]
struct DbTablesBody {
    connection_id: Option<String>,
    url: Option<String>,
    kind: Option<String>,
    workspace_root: Option<String>,
}

async fn api_db_tables(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<DbTablesBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let tables = crate::db_explorer::list_tables(
        &state.db,
        b.connection_id.as_deref(),
        b.url.as_deref(),
        b.kind.as_deref(),
        b.workspace_root.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "tables": tables })))
}

#[derive(Deserialize)]
struct DbRowsBody {
    connection_id: Option<String>,
    url: Option<String>,
    kind: Option<String>,
    workspace_root: Option<String>,
    table: String,
    limit: Option<usize>,
    offset: Option<usize>,
}

async fn api_db_rows(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<DbRowsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::db_explorer::fetch_table_rows(
        &state.db,
        b.connection_id.as_deref(),
        b.url.as_deref(),
        b.kind.as_deref(),
        b.workspace_root.as_deref(),
        &b.table,
        b.limit.unwrap_or(50),
        b.offset.unwrap_or(0),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct DbQueryBody {
    connection_id: Option<String>,
    url: Option<String>,
    kind: Option<String>,
    workspace_root: Option<String>,
    sql: String,
    confirmed: Option<bool>,
}

async fn api_db_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<DbQueryBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let confirmed = b.confirmed.unwrap_or(false);
    match crate::db_explorer::execute_sql_query(
        &state.db,
        b.connection_id.as_deref(),
        b.url.as_deref(),
        b.kind.as_deref(),
        b.workspace_root.as_deref(),
        &b.sql,
        confirmed,
    )
    .await
    {
        Ok(val) => Ok(Json(val)),
        Err(err) => {
            let msg = err.to_string();
            if msg.contains("CONFIRMATION_REQUIRED") || msg.contains("confirmed: true") || msg.contains("confirmed=true") || msg.contains("requires confirmation") {
                Err((
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": msg, "requires_confirmation": true })),
                ))
            } else {
                Err(err_resp(err))
            }
        }
    }
}

// --- .env Vault & Secret Leak Guard ---

async fn api_vault_get_env(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let overview = crate::vault::list_env_overview(&state.db, Path::new(&q.workspace_root))
        .map_err(err_resp)?;
    Ok(Json(json!({ "overview": overview })))
}

#[derive(Deserialize)]
struct PutVaultEnvBody {
    workspace_root: String,
    file: Option<String>,
    entries: Vec<crate::vault::EnvWriteEntry>,
    sync_example: Option<bool>,
    ensure_gitignore: Option<bool>,
    store_in_vault: Option<bool>,
}

async fn api_vault_put_env(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<PutVaultEnvBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let overview = crate::vault::upsert_env_entries(
        &state.db,
        Path::new(&b.workspace_root),
        b.file.as_deref(),
        &b.entries,
        b.sync_example.unwrap_or(true),
        b.ensure_gitignore.unwrap_or(true),
        b.store_in_vault.unwrap_or(true),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "overview": overview })))
}

#[derive(Deserialize)]
struct RevealVaultBody {
    workspace_root: Option<String>,
    file: Option<String>,
    key: String,
    vault_id: Option<String>,
}

async fn api_vault_reveal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RevealVaultBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let val = crate::vault::reveal_env_or_vault_secret(
        &state.db,
        b.workspace_root.as_deref(),
        b.file.as_deref(),
        &b.key,
        b.vault_id.as_deref(),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "key": b.key, "value": val })))
}

#[derive(Deserialize)]
struct WorkspaceActionBody {
    workspace_root: String,
}

async fn api_vault_leak_scan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<WorkspaceActionBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws = Path::new(&b.workspace_root).to_path_buf();
    let report = tokio::task::spawn_blocking(move || crate::vault::scan_workspace_for_leaks(&ws))
        .await
        .map_err(|e| err_resp(e.into()))?
        .map_err(err_resp)?;
    Ok(Json(json!({ "report": report })))
}

#[derive(Deserialize)]
struct VaultHookBody {
    workspace_root: String,
    #[serde(default)]
    install: Option<bool>,
}

async fn api_vault_install_hook(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<VaultHookBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let install = b.install.unwrap_or(true);
    let hook_path = if install {
        crate::vault::install_pre_push_hook(Path::new(&b.workspace_root)).map_err(err_resp)?
    } else {
        crate::vault::uninstall_pre_push_hook(Path::new(&b.workspace_root)).map_err(err_resp)?
    };
    Ok(Json(json!({ "ok": true, "installed": install, "hook_path": hook_path })))
}

fn status_err(code: u16, msg: String) -> (StatusCode, Json<Value>) {
    let status = StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(json!({ "error": msg })))
}

fn app_data_dir(state: &AppState) -> PathBuf {
    state
        .db
        .path
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| state.runtime_dir.clone())
}

// ---------- F10: AI Merge-Conflict Resolver ----------

fn dir_is_git_worktree(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    if dir.join(".git").exists() {
        return true;
    }
    let mut cmd = std::process::Command::new("git");
    cmd.current_dir(dir).args(["rev-parse", "--is-inside-work-tree"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.output()
        .ok()
        .is_some_and(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "true")
}

async fn api_list_git_conflicts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_raw = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err_resp(anyhow::anyhow!("workspace_root query parameter is required")))?;
    let ws_path = Path::new(ws_raw);
    let main_repo_opt =
        crate::worktree::resolve_main_repo_for_worktree_path(&state.db, ws_path);
    let mut conflicts = scan_git_conflicts(ws_path).map_err(err_resp)?;
    if conflicts.is_empty() {
        if let Some(ref main_repo) = main_repo_opt {
            if let Ok(main_conflicts) = scan_git_conflicts(main_repo) {
                if !main_conflicts.is_empty() {
                    conflicts = main_conflicts;
                }
            }
        }
    }
    if conflicts.is_empty()
        && !dir_is_git_worktree(ws_path)
        && !main_repo_opt.as_deref().is_some_and(dir_is_git_worktree)
    {
        return Err(err_resp(anyhow::anyhow!(
            "Workspace is not a git repository: {ws_raw}"
        )));
    }
    Ok(Json(json!({ "ok": true, "conflicts": conflicts })))
}

#[derive(Deserialize)]
struct ResolveGitConflictBody {
    workspace_root: String,
    path: String,
    hunk_index: Option<usize>,
    strategy: String,
    instruction: Option<String>,
    apply: Option<bool>,
}

async fn api_resolve_git_conflict(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ResolveGitConflictBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let apply = b.apply.unwrap_or(true);
    let res = match resolve_git_conflict_async(
        Some(&state.db),
        Path::new(&b.workspace_root),
        &b.path,
        b.hunk_index,
        &b.strategy,
        b.instruction.as_deref(),
        apply,
    )
    .await
    {
        Ok(v) => v,
        Err(first_err) => {
            if let Some(main_repo) = crate::worktree::resolve_main_repo_for_worktree_path(
                &state.db,
                Path::new(&b.workspace_root),
            ) {
                resolve_git_conflict_async(
                    Some(&state.db),
                    &main_repo,
                    &b.path,
                    b.hunk_index,
                    &b.strategy,
                    b.instruction.as_deref(),
                    apply,
                )
                .await
                .map_err(|(c, m)| status_err(c, m))?
            } else {
                return Err(status_err(first_err.0, first_err.1));
            }
        }
    };
    Ok(Json(res))
}

// ---------- F14: /compare A/B Model Arena ----------

async fn api_runs_compare(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<CompareRunsInput>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = state
        .runs
        .compare_models(body)
        .await
        .map_err(|(c, m)| status_err(c, m))?;
    Ok(Json(res))
}

#[derive(Deserialize)]
struct ApplyArenaWinnerBody {
    winner: String,
    #[serde(default)]
    conversation_id: Option<String>,
}

async fn api_runs_compare_apply_winner(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(b): Json<ApplyArenaWinnerBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = state
        .runs
        .apply_arena_winner(&id, &b.winner, b.conversation_id.as_deref())
        .map_err(|(c, m)| status_err(c, m))?;
    Ok(Json(res))
}

// ---------- F15: Save Workflow as Skill ----------

#[derive(Deserialize)]
struct SaveWorkflowSkillBody {
    #[serde(default)]
    conversation_id: Option<String>,
    #[serde(default)]
    run_id: Option<String>,
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    workspace_root: Option<String>,
    #[serde(default)]
    instructions: Option<String>,
    #[serde(default)]
    create_schedule: Option<bool>,
    #[serde(default)]
    cron_expr: Option<String>,
    #[serde(default)]
    timezone: Option<String>,
}

fn slugify_skill_name(raw: &str) -> String {
    let mapped: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    mapped
        .split('-')
        .filter(|seg| !seg.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

async fn api_save_workflow_skill(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<SaveWorkflowSkillBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let raw_name = b.name.trim();
    if raw_name.contains("..")
        || raw_name.contains('/')
        || raw_name.contains('\\')
        || raw_name.contains('\0')
    {
        return Err(status_err(
            400,
            "Invalid skill name: path traversal or path separators are not allowed".to_string(),
        ));
    }
    let slug = slugify_skill_name(raw_name);
    if slug.is_empty() {
        return Err(err_resp(anyhow::anyhow!(
            "Skill name cannot be empty and must include alphanumeric characters"
        )));
    }
    let scope = b
        .scope
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("workspace")
        .to_ascii_lowercase();
    if scope != "workspace" && scope != "global" {
        return Err(err_resp(anyhow::anyhow!(
            "Invalid scope '{scope}': expected 'workspace' or 'global'"
        )));
    }

    let ws_canon: Option<PathBuf> = if scope == "workspace" {
        let raw_ws = b
            .workspace_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                err_resp(anyhow::anyhow!(
                    "workspace_root is required when scope is 'workspace'"
                ))
            })?;
        let canon = dunce_canonicalize(Path::new(raw_ws))
            .map_err(|_| err_resp(anyhow::anyhow!("Workspace root not found: {raw_ws}")))?;
        if !canon.is_dir() {
            return Err(err_resp(anyhow::anyhow!(
                "workspace_root must be a directory: {raw_ws}"
            )));
        }
        Some(canon)
    } else {
        b.workspace_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|raw| dunce_canonicalize(Path::new(raw)).ok())
    };

    let derived_instructions = {
        let conn = state.db.conn.lock().map_err(|_| err_resp(anyhow::anyhow!("DB lock")))?;
        let conv_id_clean = b
            .conversation_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(cid) = conv_id_clean {
            let exists: bool = conn
                .query_row(
                    "SELECT 1 FROM conversations WHERE id = ?1",
                    params![cid],
                    |_| Ok(true),
                )
                .unwrap_or(false);
            if !exists {
                return Err(status_err(404, format!("Conversation '{cid}' not found")));
            }
        }
        let target_run_id: Option<String> = b
            .run_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| {
                conv_id_clean.and_then(|cid| {
                    conn.query_row(
                        "SELECT id FROM runs WHERE conversation_id = ?1 ORDER BY started_at DESC LIMIT 1",
                        params![cid],
                        |r| r.get::<_, String>(0),
                    )
                    .ok()
                })
            });
        let mut tool_names: Vec<String> = Vec::new();
        let mut tools_used: Vec<String> = Vec::new();
        if let Some(ref rid) = target_run_id {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT tool_name, args_json FROM tool_calls WHERE run_id = ?1 ORDER BY created_at ASC LIMIT 25",
            ) {
                if let Ok(rows) = stmt.query_map(params![rid], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                }) {
                    for item in rows.flatten() {
                        tool_names.push(item.0.clone());
                        tools_used.push(format!(
                            "- Call `{}` with `{}`",
                            item.0,
                            item.1.chars().take(160).collect::<String>()
                        ));
                    }
                }
            }
        }
        if let Some(explicit) = b
            .instructions
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let missing_tools = !tools_used.is_empty()
                && tool_names.iter().any(|t| !explicit.contains(t.as_str()));
            if missing_tools {
                format!("{explicit}\n\n## Workflow Steps\n{}", tools_used.join("\n"))
            } else {
                explicit.to_string()
            }
        } else {
            let mut lines = Vec::new();
            if !tools_used.is_empty() {
                lines.push("## Workflow Steps".to_string());
                lines.extend(tools_used);
            }
            if let Some(cid) = conv_id_clean {
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT role, content FROM messages WHERE conversation_id = ?1 ORDER BY created_at ASC LIMIT 12",
                ) {
                    let trace: Vec<String> = stmt
                        .query_map(params![cid], |r| {
                            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                        })
                        .ok()
                        .into_iter()
                        .flatten()
                        .filter_map(|x| x.ok())
                        .filter(|(_, c)| !c.trim().is_empty())
                        .map(|(role, content)| {
                            format!(
                                "- **{}**: {}",
                                role,
                                content.trim().chars().take(240).collect::<String>().replace('\n', " ")
                            )
                        })
                        .collect();
                    if !trace.is_empty() {
                        lines.push("## Source Context".to_string());
                        lines.extend(trace);
                    }
                }
            }
            if lines.is_empty() {
                format!(
                    "## Workflow\n\nExecute `{}` carefully inside the active workspace and verify all outputs before finishing.",
                    b.name.trim()
                )
            } else {
                lines.join("\n")
            }
        }
    };

    let desc = b
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\n', " "))
        .unwrap_or_else(|| format!("Saved workflow skill for {}", b.name.trim()));

    let target_dir = if scope == "workspace" {
        ws_canon
            .as_ref()
            .unwrap()
            .join(".geminibots")
            .join("skills")
            .join(&slug)
    } else {
        state.global_skills_dir.join(&slug)
    };
    std::fs::create_dir_all(&target_dir).map_err(|e| err_resp(e.into()))?;
    let skill_md = target_dir.join("SKILL.md");
    let yaml_content = format!(
        "---\nname: {slug}\ndescription: {desc}\nsource_scope: {scope}\nmetadata:\n  version: \"1.0.0\"\n---\n\n{}\n",
        derived_instructions.trim()
    );
    std::fs::write(&skill_md, &yaml_content).map_err(|e| err_resp(e.into()))?;
    if let Some(ref ws) = ws_canon {
        if scope == "workspace" {
            crate::checkpoints::record_runtime_write(ws, &skill_md);
        }
    }

    let wants_schedule = b.create_schedule.unwrap_or(false)
        || b.cron_expr.as_deref().is_some_and(|s| !s.trim().is_empty());
    let schedule_created = if wants_schedule {
        let cron_raw = b
            .cron_expr
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                err_resp(anyhow::anyhow!(
                    "cron_expr is required when create_schedule is true"
                ))
            })?;
        let tz = b
            .timezone
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("UTC");
        let ws_str = ws_canon.as_ref().map(|p| p.to_string_lossy().to_string());
        let sched = create_local_schedule(
            &state.db,
            &format!("Workflow: {slug}"),
            ws_str.as_deref(),
            "bot_koordinator",
            &format!("Run saved workflow skill `{slug}`: {desc}"),
            Some(cron_raw),
            None,
            tz,
            "skip",
        )
        .map_err(err_resp)?;
        Some(sched)
    } else {
        None
    };

    let skill_path_str = skill_md.to_string_lossy().to_string();
    Ok(Json(json!({
        "ok": true,
        "name": slug,
        "slug": slug,
        "description": desc,
        "scope": scope,
        "path": skill_path_str,
        "skill_path": skill_path_str,
        "skill": {
            "id": format!("{scope}:{slug}"),
            "name": slug,
            "description": desc,
            "source_scope": scope,
            "source_path": skill_path_str,
        },
        "schedule": schedule_created,
    })))
}

// ---------- F16: Token, Speed & Error Analytics Dashboard ----------

#[derive(Deserialize, Default)]
struct AnalyticsQuery {
    days: Option<i64>,
    workspace_root: Option<String>,
}

async fn api_get_analytics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<AnalyticsQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let days = q.days.unwrap_or(30);
    if days <= 0 {
        return Err(err_resp(anyhow::anyhow!("days must be a positive integer")));
    }
    let report = crate::analytics::query_analytics(
        &state.db,
        days,
        q.workspace_root.as_deref(),
    )
    .map_err(err_resp)?;
    let mut val = serde_json::to_value(&report).map_err(|e| err_resp(e.into()))?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("ok".into(), json!(true));
    }
    Ok(Json(val))
}

// ---------- F17: Git Worktree Parallel Chat Isolation ----------

async fn api_list_worktrees(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_opt = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let list = crate::worktree::list_worktrees(&state.db, ws_opt).map_err(|e| match e {
        crate::worktree::WorktreeError::BadRequest(m) => status_err(400, m),
        crate::worktree::WorktreeError::NotFound(m) => status_err(404, m),
        crate::worktree::WorktreeError::Conflict(m) => status_err(409, m),
        crate::worktree::WorktreeError::Internal(m) => status_err(500, m),
    })?;
    Ok(Json(json!({ "ok": true, "worktrees": list })))
}

#[derive(Deserialize)]
struct MergeWorktreeBody {
    #[serde(default)]
    worktree_id: Option<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    workspace_root: Option<String>,
    #[serde(default)]
    commit_message: Option<String>,
}

async fn api_merge_worktree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<MergeWorktreeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let wt_id = b
        .worktree_id
        .as_deref()
        .or(b.id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err_resp(anyhow::anyhow!("worktree_id is required")))?;
    let ws_from_db: Option<String> = b
        .workspace_root
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            state.db.conn.lock().ok().and_then(|conn| {
                conn.query_row(
                    "SELECT workspace_root FROM workspace_worktrees WHERE id = ?1",
                    rusqlite::params![wt_id],
                    |r| r.get::<_, String>(0),
                )
                .ok()
            })
        });
    let res = crate::worktree::merge_worktree(&state.db, wt_id, b.commit_message.as_deref())
        .map_err(|e| match e {
            crate::worktree::WorktreeError::BadRequest(m) => status_err(400, m),
            crate::worktree::WorktreeError::NotFound(m) => status_err(404, m),
            crate::worktree::WorktreeError::Conflict(m) => {
                let conflicts = ws_from_db
                    .as_deref()
                    .and_then(|ws| scan_git_conflicts(Path::new(ws)).ok())
                    .unwrap_or_default();
                let conflict_files: Vec<String> =
                    conflicts.iter().map(|c| c.path.clone()).collect();
                (
                    StatusCode::CONFLICT,
                    Json(json!({
                        "ok": false,
                        "has_conflicts": true,
                        "worktree_id": wt_id,
                        "error": m,
                        "message": m,
                        "conflicts": conflicts,
                        "conflict_files": conflict_files,
                    })),
                )
            }
            crate::worktree::WorktreeError::Internal(m) => status_err(500, m),
        })?;
    Ok(Json(res))
}

async fn api_delete_worktree(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::worktree::delete_worktree(&state.db, &id).map_err(|e| match e {
        crate::worktree::WorktreeError::BadRequest(m) => status_err(400, m),
        crate::worktree::WorktreeError::NotFound(m) => status_err(404, m),
        crate::worktree::WorktreeError::Conflict(m) => status_err(409, m),
        crate::worktree::WorktreeError::Internal(m) => status_err(500, m),
    })?;
    Ok(Json(res))
}

// ---------- F18: MCP Preset One-Click Install ----------

#[derive(Deserialize, Default)]
struct InstallMcpPresetBody {
    #[serde(default)]
    secret_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    command_or_url: Option<String>,
}

async fn api_install_mcp_preset(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    body: Option<Json<InstallMcpPresetBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let (rec, snap) = install_mcp_preset(
        &state.db,
        &state.runs.mcp,
        &id,
        b.secret_id.as_deref(),
        b.name.as_deref(),
        b.command_or_url.as_deref(),
    )
    .await
    .map_err(|(c, m)| status_err(c, m))?;

    Ok(Json(json!({
        "ok": true,
        "id": rec.id,
        "secret_id": rec.secret_id,
        "connected": snap.connected,
        "tools_count": snap.tools_count,
        "last_status": snap.status,
        "last_error": snap.last_error,
        "server": {
            "id": rec.id,
            "name": rec.name,
            "transport": rec.transport,
            "command_or_url": rec.command_or_url,
            "args": rec.args,
            "enabled": rec.enabled,
            "secret_id": rec.secret_id,
            "connected": snap.connected,
            "tools_count": snap.tools_count,
            "last_status": snap.status,
            "last_error": snap.last_error,
        }
    })))
}

// ---------- F21: Named Snapshot Checkpoints & External Edit Watcher ----------

fn map_checkpoint_err(e: crate::checkpoints::CheckpointError) -> (StatusCode, Json<Value>) {
    match e {
        crate::checkpoints::CheckpointError::BadRequest(m) => status_err(400, m),
        crate::checkpoints::CheckpointError::NotFound(m) => status_err(404, m),
        crate::checkpoints::CheckpointError::Internal(m) => status_err(500, m),
    }
}

async fn api_list_checkpoints(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_opt = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let list = crate::checkpoints::list_checkpoints(&state.db, ws_opt).map_err(map_checkpoint_err)?;
    Ok(Json(json!({ "ok": true, "checkpoints": list })))
}

#[derive(Deserialize)]
struct CreateCheckpointBody {
    workspace_root: String,
    name: String,
    #[serde(default)]
    description: Option<String>,
}

async fn api_create_checkpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CreateCheckpointBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let data_dir = app_data_dir(&state);
    let cp = crate::checkpoints::create_checkpoint(
        &state.db,
        &data_dir,
        Path::new(&b.workspace_root),
        &b.name,
        b.description.as_deref(),
    )
    .map_err(map_checkpoint_err)?;
    Ok(Json(json!({ "ok": true, "checkpoint": cp })))
}

async fn api_diff_checkpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_override = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let report =
        crate::checkpoints::diff_checkpoint(&state.db, &id, ws_override).map_err(map_checkpoint_err)?;
    let mut val = serde_json::to_value(&report).map_err(|e| err_resp(e.into()))?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("ok".into(), json!(true));
        obj.insert("diff".into(), serde_json::to_value(&report).unwrap_or(json!({})));
    }
    Ok(Json(val))
}

#[derive(Deserialize, Default)]
struct RestoreCheckpointBody {
    #[serde(default)]
    workspace_root: Option<String>,
}

async fn api_restore_checkpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    body: Option<Json<RestoreCheckpointBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let ws_override = b
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(Path::new);
    let res = crate::checkpoints::restore_checkpoint(&state.db, &id, ws_override)
        .map_err(map_checkpoint_err)?;
    Ok(Json(res))
}

async fn api_delete_checkpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    crate::checkpoints::delete_checkpoint(&state.db, &id).map_err(map_checkpoint_err)?;
    Ok(Json(json!({ "ok": true, "deleted": true, "id": id })))
}

async fn api_list_external_edits(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceOptionalQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_raw = q
        .workspace_root
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err_resp(anyhow::anyhow!("workspace_root query parameter is required")))?;
    let edits = crate::checkpoints::scan_external_edits(Path::new(ws_raw)).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "edits": edits })))
}

#[derive(Deserialize)]
struct AckExternalEditsBody {
    workspace_root: String,
    #[serde(default)]
    paths: Option<Vec<String>>,
}

async fn api_ack_external_edits(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<AckExternalEditsBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let acked = crate::checkpoints::ack_external_edits(
        Path::new(&b.workspace_root),
        b.paths.as_deref(),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "acknowledged": acked })))
}

fn resolve_runtime_port_from_headers(headers: &HeaderMap) -> u16 {
    if let Some(port) = headers
        .get("host")
        .and_then(|v| v.to_str().ok())
        .and_then(|h| h.rsplit(':').next())
        .and_then(|p| p.parse::<u16>().ok())
    {
        return port;
    }
    std::env::var("GEMINI_BOTS_RUNTIME_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(43111)
}

fn check_chrome_extension_auth(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<(), (StatusCode, Json<Value>)> {
    let ext_tok = headers
        .get("x-extension-token")
        .and_then(|v| v.to_str().ok());
    if state.runs.chrome_bridge.verify_token(ext_tok) {
        return Ok(());
    }
    check_auth(state, headers)
}

async fn api_chrome_ext_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let port = resolve_runtime_port_from_headers(&headers);
    let data_dir = app_data_dir(&state);
    let dir = crate::chrome_ext::extension_dir(&data_dir);
    if !dir.join("manifest.json").exists() || !dir.join("bridge_config.json").exists() {
        let _ = crate::chrome_ext::extract_extension_to_dir(
            &data_dir,
            port,
            &state.runs.chrome_bridge.extension_token,
        )
        .map_err(err_resp)?;
    }
    let installed = dir.join("manifest.json").exists();
    let bridge = state.runs.chrome_bridge.status();
    let remote_debugging = crate::browser_cdp::get_native_devtools_status_passive().await;
    let rd_connected = remote_debugging
        .get("connected")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Ok(Json(json!({
        "ok": true,
        "installed": installed,
        "effective_connected": bridge.connected || rd_connected,
        "extension_dir": dir.to_string_lossy().to_string(),
        "runtime_port": port,
        "bridge": bridge,
        "remote_debugging": remote_debugging,
    })))
}

async fn api_chrome_ext_connect(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let port = resolve_runtime_port_from_headers(&headers);
    let data_dir = app_data_dir(&state);
    let dir = crate::chrome_ext::extension_dir(&data_dir);
    let installed = dir.join("manifest.json").exists();
    let bridge = state.runs.chrome_bridge.status();
    let remote_debugging = crate::browser_cdp::connect_native_devtools().await;
    let rd_connected = remote_debugging
        .get("connected")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    Ok(Json(json!({
        "ok": true,
        "installed": installed,
        "effective_connected": bridge.connected || rd_connected,
        "extension_dir": dir.to_string_lossy().to_string(),
        "runtime_port": port,
        "bridge": bridge,
        "remote_debugging": remote_debugging,
    })))
}

#[derive(Deserialize, Default)]
struct ExtractChromeExtBody {
    profile_id: Option<String>,
    launch_chrome: Option<bool>,
    mode: Option<String>,
}

async fn api_chrome_ext_extract(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<ExtractChromeExtBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let port = resolve_runtime_port_from_headers(&headers);
    let data_dir = app_data_dir(&state);
    let dir = crate::chrome_ext::extract_extension_to_dir(
        &data_dir,
        port,
        &state.runs.chrome_bridge.extension_token,
    )
    .map_err(err_resp)?;
    let dir_str = dir.to_string_lossy().to_string();
    let _ = crate::computer_use::write_windows_clipboard_text(&dir_str);

    let mut launched_chrome = false;
    let mut executable_used: Option<String> = None;
    let mut launch_note = String::new();
    let launch_mode = b.mode.as_deref().map(str::trim).unwrap_or("extension");

    if b.launch_chrome.unwrap_or(false) {
        let profiles = crate::browser_cdp::list_browser_profiles(&state.db).unwrap_or_default();
        let chosen = b
            .profile_id
            .as_deref()
            .and_then(|pid| profiles.iter().find(|p| p.id == pid))
            .cloned()
            .or_else(|| crate::browser_cdp::resolve_preferred_default_profile(&state.db));

        let exe_path = chosen
            .as_ref()
            .and_then(|p| p.executable_path.clone())
            .or_else(|| {
                chosen
                    .as_ref()
                    .and_then(|p| p.browser_family.as_deref())
                    .and_then(crate::browser_cdp::find_executable_for_family)
            })
            .or_else(|| crate::browser_cdp::find_executable_for_family("chrome"))
            .or_else(|| crate::browser_cdp::find_executable_for_family("edge"))
            .or_else(|| crate::browser_cdp::find_executable_for_family("brave"));

        if let Some(exe) = exe_path {
            let mut cmd = std::process::Command::new(&exe);
            let is_edge_or_brave = {
                let low = exe.to_ascii_lowercase();
                low.contains("msedge") || low.contains("brave")
            };
            if launch_mode == "remote_debugging" {
                if let Some(ref prof) = chosen {
                    if let Some(ref pdir) = prof.profile_directory {
                        if !pdir.trim().is_empty() {
                            cmd.arg(format!("--profile-directory={}", pdir.trim()));
                        }
                    }
                }
                cmd.arg("chrome://inspect/#remote-debugging");
                match cmd.spawn() {
                    Ok(_) => {
                        launched_chrome = true;
                        executable_used = Some(exe);
                        launch_note = "Opened Chrome at chrome://inspect/#remote-debugging. Enable Remote Debugging (Allow remote debugging), then bots connect directly to your signed-in Chrome without needing an extension.".to_string();
                    }
                    Err(e) => {
                        launch_note = format!("Failed to open Chrome Remote Debugging page: {e}");
                    }
                }
            } else {
                // Modern Chrome 137+ and already-running Chrome ignore --load-extension silently,
                // so open the selected Chrome profile on chrome://extensions, copy the unpacked path,
                // and open Explorer on the extension folder ready for one-paste Load unpacked.
                if is_edge_or_brave {
                    cmd.arg(format!("--load-extension={dir_str}"));
                }
                if let Some(ref prof) = chosen {
                    if !crate::browser_cdp::is_default_chromium_user_data_dir(Path::new(&prof.user_data_dir)) {
                        cmd.arg(format!("--user-data-dir={}", prof.user_data_dir));
                    }
                    if let Some(ref pdir) = prof.profile_directory {
                        if !pdir.trim().is_empty() {
                            cmd.arg(format!("--profile-directory={}", pdir.trim()));
                        }
                    }
                }
                cmd.arg("chrome://extensions");
                let chrome_res = cmd.spawn();
                #[cfg(windows)]
                {
                    let _ = std::process::Command::new("explorer.exe")
                        .arg(&dir_str)
                        .spawn();
                }
                match chrome_res {
                    Ok(_) => {
                        launched_chrome = true;
                        executable_used = Some(exe);
                        launch_note = "Extension path copied to clipboard & folder opened. On chrome://extensions turn on Developer mode -> Load unpacked -> Ctrl+V (or click Chrome Remote Debugging for zero-extension inspection).".to_string();
                    }
                    Err(e) => {
                        launch_note = format!("Extension extracted & copied to clipboard, but browser launch failed: {e}");
                    }
                }
            }
        } else {
            launch_note = "Extension folder extracted & copied to clipboard. Open chrome://extensions -> Developer mode -> Load unpacked.".to_string();
        }
    }

    Ok(Json(json!({
        "ok": true,
        "extension_dir": dir_str,
        "launched_chrome": launched_chrome,
        "executable_path": executable_used,
        "message": launch_note,
        "bridge": state.runs.chrome_bridge.status(),
        "remote_debugging": crate::browser_cdp::get_native_devtools_status().await,
    })))
}

#[derive(Deserialize, Default)]
struct InspectChromeExtBody {
    selector: Option<String>,
    include_html: Option<bool>,
    include_styles: Option<bool>,
    timeout_ms: Option<u64>,
}

async fn api_chrome_ext_inspect(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<InspectChromeExtBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let include_html = b.include_html.unwrap_or(true);
    let include_styles = b.include_styles.unwrap_or(true);
    let bridge_status = state.runs.chrome_bridge.status();
    let data = if bridge_status.connected {
        match state
            .runs
            .chrome_bridge
            .request_inspection(
                b.selector.clone(),
                include_html,
                include_styles,
                b.timeout_ms.unwrap_or(6000),
            )
            .await
        {
            Ok(v) => v,
            Err(_) => {
                let dws = state.runs.desktop.active_cdp_ws_url().await;
                crate::browser_cdp::inspect_active_browser_via_cdp(
                    &state.runs.browser_cdp,
                    dws.as_deref(),
                    b.selector.as_deref(),
                    include_html,
                    include_styles,
                )
                .await
                .map_err(err_resp)?
            }
        }
    } else {
        let dws = state.runs.desktop.active_cdp_ws_url().await;
        crate::browser_cdp::inspect_active_browser_via_cdp(
            &state.runs.browser_cdp,
            dws.as_deref(),
            b.selector.as_deref(),
            include_html,
            include_styles,
        )
        .await
        .map_err(err_resp)?
    };
    Ok(Json(json!({ "ok": true, "inspection": data })))
}

#[derive(Deserialize, Default)]
struct PollChromeExtBody {
    active_url: Option<String>,
    active_title: Option<String>,
    extension_version: Option<String>,
}

async fn api_chrome_ext_poll(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<PollChromeExtBody>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_chrome_extension_auth(&state, &headers)?;
    let b = body.map(|Json(v)| v).unwrap_or_default();
    let command = state.runs.chrome_bridge.record_poll(
        b.active_url,
        b.active_title,
        b.extension_version,
    );
    Ok(Json(json!({ "ok": true, "command": command })))
}

#[derive(Deserialize)]
struct ResultChromeExtBody {
    request_id: String,
    ok: bool,
    #[serde(default)]
    data: Value,
    error: Option<String>,
}

async fn api_chrome_ext_result(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<ResultChromeExtBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_chrome_extension_auth(&state, &headers)?;
    let accepted = state
        .runs
        .chrome_bridge
        .submit_result(&b.request_id, b.ok, b.data, b.error);
    Ok(Json(json!({ "ok": true, "accepted": accepted })))
}

#[derive(Deserialize)]
struct WorkspaceScopeQuery {
    workspace_root: Option<String>,
    conversation_id: Option<String>,
    query: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct CreateWorkspaceArtifactBody {
    workspace_root: Option<String>,
    conversation_id: Option<String>,
    run_id: Option<String>,
    artifact_type: Option<String>,
    title: String,
    summary: Option<String>,
    content_md: String,
    #[serde(default)]
    request_feedback: bool,
    #[serde(default = "default_mirror_true_flag")]
    mirror_to_workspace: bool,
}

fn default_mirror_true_flag() -> bool {
    true
}

#[derive(Deserialize)]
struct ReviewWorkspaceArtifactBody {
    decision: String,
    note: Option<String>,
}

#[derive(Deserialize)]
struct SaveKnowledgeBody {
    workspace_root: Option<String>,
    category: Option<String>,
    title: String,
    content: String,
    #[serde(default)]
    tags: Vec<String>,
    source_run_id: Option<String>,
    confidence: Option<f64>,
}

#[derive(Deserialize)]
struct DistillKnowledgeBody {
    workspace_root: String,
}

#[derive(Deserialize)]
struct StopBgShellBody {
    shell_id: String,
}

#[derive(Deserialize)]
struct RunWorkflowBody {
    workspace_root: String,
    name: Option<String>,
    language: Option<String>,
    script: Option<String>,
    inputs: Option<Value>,
    stages: Option<Value>,
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
struct InspectMediaBody {
    workspace_root: String,
    path: String,
    mode: Option<String>,
    max_frames: Option<u64>,
    include_preview: Option<bool>,
}

#[derive(Deserialize)]
struct CiWatchBody {
    workspace_root: String,
    action: Option<String>,
    branch: Option<String>,
    gh_run_id: Option<i64>,
    raw_log: Option<String>,
}

async fn api_list_workspace_artifacts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceScopeQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let list = crate::agent_ide::list_workspace_artifacts(
        &state.db,
        q.workspace_root.as_deref(),
        q.conversation_id.as_deref(),
        q.limit.unwrap_or(40),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "artifacts": list })))
}

async fn api_create_workspace_artifact(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CreateWorkspaceArtifactBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let ws_path = b.workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(PathBuf::from);
    let art = crate::agent_ide::create_workspace_artifact(
        &state.db,
        ws_path.as_deref(),
        b.conversation_id.as_deref(),
        b.run_id.as_deref(),
        b.artifact_type.as_deref().unwrap_or("plan"),
        &b.title,
        b.summary.as_deref().unwrap_or(""),
        &b.content_md,
        b.request_feedback,
        b.mirror_to_workspace,
    )
    .map_err(err_resp)?;
    if let Some(ref rid) = art.run_id {
        let _ = state.runs.emit_event(
            rid,
            "artifact_updated",
            Some("Studio"),
            None,
            &format!("Artifact created: {}", art.title),
            Some(&art.id),
            serde_json::to_value(&art).unwrap_or_else(|_| json!({})),
        );
    }
    Ok(Json(json!({ "ok": true, "artifact": art })))
}

async fn api_get_workspace_artifact(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let art = crate::agent_ide::get_workspace_artifact(&state.db, &id)
        .map_err(err_resp)?
        .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({ "error": "Artifact not found" }))))?;
    Ok(Json(json!({ "ok": true, "artifact": art })))
}

async fn api_review_workspace_artifact(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
    Json(b): Json<ReviewWorkspaceArtifactBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let updated = state
        .runs
        .resolve_artifact_review(&id, &b.decision, b.note.as_deref())
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(json!({ "ok": true, "artifact": updated })))
}

async fn api_get_mission_control(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceScopeQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let snap = crate::agent_ide::build_mission_control_snapshot(
        &state.db,
        &state.runs,
        q.workspace_root.as_deref(),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(snap))
}

async fn api_stop_mission_bg_shell(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<StopBgShellBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    state
        .runs
        .harness
        .bg_shells
        .stop_shell(b.shell_id.trim())
        .map_err(|e| (StatusCode::NOT_FOUND, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(json!({ "ok": true, "shell_id": b.shell_id.trim(), "status": "stopped" })))
}

async fn api_list_knowledge(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceScopeQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = if let Some(ref qry) = q.query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        crate::agent_ide::search_knowledge(&state.db, q.workspace_root.as_deref(), qry, q.limit.unwrap_or(20))
    } else {
        crate::agent_ide::list_knowledge(&state.db, q.workspace_root.as_deref(), q.limit.unwrap_or(50))
    }
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "items": items })))
}

async fn api_save_knowledge(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<SaveKnowledgeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = crate::agent_ide::save_knowledge(
        &state.db,
        b.workspace_root.as_deref(),
        b.category.as_deref().unwrap_or("convention"),
        &b.title,
        &b.content,
        &b.tags,
        b.source_run_id.as_deref(),
        b.confidence,
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "item": rec })))
}

async fn api_delete_knowledge(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxPath(id): AxPath<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let deleted = crate::agent_ide::delete_knowledge(&state.db, &id).map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "deleted": deleted })))
}

async fn api_distill_knowledge_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<DistillKnowledgeBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::agent_ide::distill_agents_md(&state.db, Path::new(b.workspace_root.trim()))
        .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_list_workflows(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceScopeQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let items = crate::agent_ide::list_workflow_runs(
        &state.db,
        q.workspace_root.as_deref(),
        q.limit.unwrap_or(20),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "workflows": items })))
}

async fn api_run_workflow(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<RunWorkflowBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let args = json!({
        "name": b.name,
        "language": b.language,
        "script": b.script,
        "inputs": b.inputs,
        "stages": b.stages,
        "timeout_ms": b.timeout_ms,
    });
    let rec = crate::agent_ide::execute_codebase_workflow(
        &state.db,
        Path::new(b.workspace_root.trim()),
        None,
        &args,
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "workflow": rec })))
}

async fn api_inspect_media(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<InspectMediaBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let res = crate::agent_ide::inspect_media_file(
        Path::new(b.workspace_root.trim()),
        &json!({
            "path": b.path,
            "mode": b.mode.unwrap_or_else(|| "metadata".into()),
            "max_frames": b.max_frames.unwrap_or(4),
            "include_preview": b.include_preview.unwrap_or(false),
        }),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(res))
}

async fn api_list_ci_watch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<WorkspaceScopeQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let sessions = crate::agent_ide::list_ci_watch_sessions(
        &state.db,
        q.workspace_root.as_deref(),
        q.limit.unwrap_or(15),
    )
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "sessions": sessions })))
}

async fn api_run_ci_watch(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(b): Json<CiWatchBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    check_auth(&state, &headers)?;
    let rec = crate::agent_ide::run_ci_watch_and_fix(
        &state.db,
        Path::new(b.workspace_root.trim()),
        &json!({
            "action": b.action.unwrap_or_else(|| "watch".into()),
            "branch": b.branch.unwrap_or_else(|| "main".into()),
            "gh_run_id": b.gh_run_id,
            "raw_log": b.raw_log,
        }),
    )
    .await
    .map_err(err_resp)?;
    Ok(Json(json!({ "ok": true, "session": rec })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tempfile::tempdir;
    use tower::ServiceExt;

    pub(super) fn test_app_state(dir: &Path) -> AppState {
        let db = Arc::new(Database::open_with_migrations(&dir.join("studio.db")).unwrap());
        let skills_dir = dir.join("skills");
        std::fs::create_dir_all(&skills_dir).unwrap();
        let runs = Arc::new(RunManager::with_dirs(db.clone(), dir.to_path_buf(), skills_dir.clone()));
        let preview = runs.preview.clone();
        AppState {
            db,
            runs,
            google_auth: Arc::new(GoogleAuthManager::new()),
            auth_token: None,
            runtime_dir: dir.to_path_buf(),
            global_skills_dir: skills_dir,
            scope_nonce: Arc::new(std::sync::Mutex::new("test_nonce".into())),
            preview,
            gemini_live: Arc::new(crate::gemini_live::GeminiLiveSessionManager::new()),
        }
    }

    async fn json_req(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let req_builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json");
        let req = match body {
            Some(v) => req_builder.body(Body::from(v.to_string())).unwrap(),
            None => req_builder.body(Body::empty()).unwrap(),
        };
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json_val = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
        (status, json_val)
    }

    #[tokio::test]
    async fn healthz_reports_0_9_0_and_squad_memory_export_compact_work() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        let (st, hz) = json_req(&app, "GET", "/healthz", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(hz["version"], env!("CARGO_PKG_VERSION"));

        // Squad creation
        let (st_sq, sq) = json_req(&app, "POST", "/api/bots/squad", Some(json!({ "preset": "web_studio" }))).await;
        assert_eq!(st_sq, StatusCode::OK);
        assert_eq!(sq["bots"].as_array().unwrap().len(), 3);

        // /api/memory CRUD + /learn via /api/runs offline
        let (st_m1, m1) = json_req(
            &app,
            "POST",
            "/api/memory",
            Some(json!({ "scope": "global", "value": "Always validate inputs before saving" })),
        )
        .await;
        assert_eq!(st_m1, StatusCode::OK);
        let mem_id = m1["memory"]["id"].as_str().unwrap().to_string();

        let (st_learn, learn_res) = json_req(
            &app,
            "POST",
            "/api/runs",
            Some(json!({
                "conversation_id": "conv_learn_test",
                "bot_id": "bot_koordinator",
                "execution_mode": "execute",
                "permission_profile": "auto_approve",
                "provider_id": "gemini_studio",
                "model_id": "gemini-4-argon",
                "user_prompt": "/learn global: Prefer Rust unit tests for backend handlers"
            })),
        )
        .await;
        assert_eq!(st_learn, StatusCode::OK);
        assert_eq!(learn_res["status"], "completed");

        let (st_list, list_res) = json_req(&app, "GET", "/api/memory", None).await;
        assert_eq!(st_list, StatusCode::OK);
        assert!(list_res["memories"].as_array().unwrap().len() >= 2);

        let (st_del, _) = json_req(&app, "DELETE", &format!("/api/memory/{mem_id}"), None).await;
        assert_eq!(st_del, StatusCode::OK);

        // Save 3D avatar & verify /api/pet/status returns it, plus windows/apps endpoints
        let (st_av, av) = json_req(
            &app,
            "PUT",
            "/api/bots/bot_koordinator/avatar",
            Some(json!({ "shape": "owl", "finish": "cobalt_glass" })),
        )
        .await;
        assert_eq!(st_av, StatusCode::OK);
        assert_eq!(av["avatar"]["shape"], "owl");
        let (st_pet, pet) = json_req(&app, "GET", "/api/pet/status", None).await;
        assert_eq!(st_pet, StatusCode::OK);
        assert_eq!(pet["avatar"]["finish"], "cobalt_glass");

        let (st_win, win_res) = json_req(&app, "GET", "/api/computer/windows", None).await;
        assert_eq!(st_win, StatusCode::OK);
        assert!(win_res["windows"].is_array());

        let (st_apps, apps_res) = json_req(&app, "GET", "/api/computer/apps?q=edge", None).await;
        assert_eq!(st_apps, StatusCode::OK);
        assert!(apps_res["apps"].is_array());

        // Compact conversation without supplying turns explicitly + HTML export
        let (st_cmp, cmp) = json_req(
            &app,
            "POST",
            "/api/context/compact",
            Some(json!({ "conversation_id": "conv_learn_test" })),
        )
        .await;
        assert_eq!(st_cmp, StatusCode::OK);
        assert!(cmp["compaction"]["checkpoint"]["goal"].is_string());
        assert!(!cmp["compaction"]["checkpoint"]["goal"].as_str().unwrap().is_empty());

        let (st_exp, exp) = json_req(
            &app,
            "POST",
            "/api/exports/html",
            Some(json!({ "conversation_id": "conv_learn_test" })),
        )
        .await;
        assert_eq!(st_exp, StatusCode::OK);
        let html = exp["html"].as_str().unwrap();
        assert!(html.contains("<!doctype html>"));
        assert!(html.contains("Prefer Rust unit tests"));
    }

    #[tokio::test]
    async fn time_machine_rewind_and_fork_restore_files_and_branch_messages() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("main.ts"), "export const v = 1;\n").unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        {
            let conn = state.db.conn.lock().unwrap();
            let t1 = "2026-11-30T00:00:01Z";
            let t2 = "2026-11-30T00:00:02Z";
            let t3 = "2026-11-30T00:00:03Z";
            let t4 = "2026-11-30T00:00:04Z";
            conn.execute(
                "INSERT INTO conversations(id,title,workspace_root,created_at,updated_at) VALUES ('c_tm','TM Test',?1,?2,?2)",
                params![ws.to_string_lossy().to_string(), t1],
            )
            .unwrap();
            conn.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m1','c_tm','user','init',?1)", params![t1]).unwrap();
            conn.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m2','c_tm','assistant','kept v1',?1)", params![t2]).unwrap();
            conn.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m3','c_tm','user','break v2',?1)", params![t3]).unwrap();
            conn.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES ('m4','c_tm','assistant','wrote v2',?1)", params![t4]).unwrap();
        }

        // Write via workspace API tagged to m3 so pre_edit_snapshot captures v1 -> v2 AND new.ts creation
        let (st_w1, _) = json_req(
            &app,
            "POST",
            "/api/workspaces/file/write",
            Some(json!({
                "workspace_root": ws.to_string_lossy().to_string(),
                "path": "main.ts",
                "content": "export const v = 2;\n",
                "conversation_id": "c_tm",
                "message_id": "m3"
            })),
        )
        .await;
        assert_eq!(st_w1, StatusCode::OK);

        let (st_w2, _) = json_req(
            &app,
            "POST",
            "/api/workspaces/file/write",
            Some(json!({
                "workspace_root": ws.to_string_lossy().to_string(),
                "path": "added.ts",
                "content": "export const extra = true;\n",
                "conversation_id": "c_tm",
                "message_id": "m3"
            })),
        )
        .await;
        assert_eq!(st_w2, StatusCode::OK);
        assert!(ws.join("added.ts").exists());

        // Fork at m2 first
        let (st_fk, fk) = json_req(
            &app,
            "POST",
            "/api/conversations/c_tm/fork",
            Some(json!({ "message_id": "m2" })),
        )
        .await;
        assert_eq!(st_fk, StatusCode::OK);
        assert_eq!(fk["copied_messages"], 2);
        let fork_id = fk["conversation"]["id"].as_str().unwrap().to_string();
        assert_ne!(fork_id, "c_tm");

        // Rewind original conversation back to m2
        let (st_rw, rw) = json_req(
            &app,
            "POST",
            "/api/conversations/c_tm/rewind",
            Some(json!({ "message_id": "m2" })),
        )
        .await;
        assert_eq!(st_rw, StatusCode::OK);
        assert_eq!(rw["removed_messages"], 2);
        assert_eq!(std::fs::read_to_string(ws.join("main.ts")).unwrap(), "export const v = 1;\n");
        assert!(!ws.join("added.ts").exists());
    }

    #[tokio::test]
    async fn static_preview_server_starts_serves_html_and_stops() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("web_ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("index.html"), "<h1>Live Preview OK</h1>").unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        let (st, started) = json_req(
            &app,
            "POST",
            "/api/preview/start",
            Some(json!({ "workspace_root": ws.to_string_lossy().to_string() })),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        let url = started["preview"]["url"].as_str().unwrap().to_string();
        let body = reqwest::get(&url).await.unwrap().text().await.unwrap();
        assert!(body.contains("Live Preview OK"));

        let (st_stat, stat) = json_req(&app, "GET", "/api/preview/status", None).await;
        assert_eq!(st_stat, StatusCode::OK);
        assert_eq!(stat["sessions"].as_array().unwrap().len(), 1);

        let (st_stop, _) = json_req(&app, "POST", "/api/preview/stop", Some(json!({}))).await;
        assert_eq!(st_stop, StatusCode::OK);
    }

    #[tokio::test]
    async fn updates_check_and_scheduler_due_runner_handle_gracefully() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        let (st_up, up) = json_req(&app, "GET", "/api/updates/check", None).await;
        assert_eq!(st_up, StatusCode::OK);
        assert_eq!(up["current_version"], env!("CARGO_PKG_VERSION"));

        // Verify due schedule claims & finishes gracefully even when offline
        let past = (Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
        {
            let conn = state.db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO schedules(id,name,scope,workspace_root,bot_id,prompt,cron_expr,one_shot_at,timezone,misfire_policy,status,next_run_utc,created_at)
                 VALUES ('sched_1','Nightshift Check','local',NULL,'bot_koordinator','check status',NULL,?1,'UTC','run_once','active',?1,?1)",
                params![past],
            )
            .unwrap();
        }
        let processed = run_due_schedules_once(&state).await;
        assert_eq!(processed, 1);
    }

    #[tokio::test]
    async fn v090_frontend_contract_fields_and_hydration_work_end_to_end() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("web_contract_ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("index.html"), "<h1>Contract OK</h1>").unwrap();
        std::fs::write(ws.join("empty.ts"), "").unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        // 1. Squad preset_id contract returns BotProfile[] in `bots`, plus `items` & `created_count`
        let (st_sq, sq) = json_req(
            &app,
            "POST",
            "/api/bots/squad",
            Some(json!({ "preset_id": "research_council" })),
        )
        .await;
        assert_eq!(st_sq, StatusCode::OK);
        assert_eq!(sq["created_count"], 3);
        let bots = sq["bots"].as_array().unwrap();
        assert_eq!(bots.len(), 3);
        assert!(bots[0]["id"].is_string() && bots[0]["name"].is_string() && bots[0]["slug"].is_string());
        assert_eq!(sq["items"].as_array().unwrap().len(), 3);

        // 2. Memory { scope, title, content } roundtrip
        let (st_mem, mem_res) = json_req(
            &app,
            "POST",
            "/api/memory",
            Some(json!({
                "scope": "global",
                "title": "Code Discipline",
                "content": "Never ignore failing Rust unit tests"
            })),
        )
        .await;
        assert_eq!(st_mem, StatusCode::OK);
        assert_eq!(mem_res["memory"]["title"], "Code Discipline");
        assert_eq!(mem_res["memory"]["content"], "Never ignore failing Rust unit tests");
        let (st_mlist, mlist) = json_req(&app, "GET", "/api/memory", None).await;
        assert_eq!(st_mlist, StatusCode::OK);
        assert!(mlist["memories"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["title"] == "Code Discipline" && m["content"] == "Never ignore failing Rust unit tests"));

        // 3. Direct HTML export { title, html_content, filename } without conversation_id + path sanitization
        let (st_exp, exp_res) = json_req(
            &app,
            "POST",
            "/api/exports/html",
            Some(json!({
                "title": "Session Snapshot",
                "html_content": "<!doctype html><h1>Snapshot</h1>",
                "filename": "../../evil/my-export.html"
            })),
        )
        .await;
        assert_eq!(st_exp, StatusCode::OK);
        assert_eq!(exp_res["filename"], "my-export.html");
        let saved_p = exp_res["saved_path"].as_str().unwrap();
        assert_eq!(exp_res["path"], saved_p);
        assert!(Path::new(saved_p).exists());
        assert!(std::fs::read_to_string(saved_p).unwrap().contains("Snapshot"));

        // 4. Preview start/status/stop top-level PreviewStatus fields + empty stop body
        let (st_ps, ps) = json_req(
            &app,
            "POST",
            "/api/preview/start",
            Some(json!({ "workspace_root": ws.to_string_lossy().to_string() })),
        )
        .await;
        assert_eq!(st_ps, StatusCode::OK);
        assert_eq!(ps["active"], true);
        assert!(ps["url"].as_str().unwrap().starts_with("http://127.0.0.1:"));
        assert!(ps["id"].is_string());

        let (st_stat, pstat) = json_req(&app, "GET", "/api/preview/status", None).await;
        assert_eq!(st_stat, StatusCode::OK);
        assert_eq!(pstat["active"], true);
        assert_eq!(pstat["url"], ps["url"]);

        let req_empty_stop = Request::builder()
            .method("POST")
            .uri("/api/preview/stop")
            .body(Body::empty())
            .unwrap();
        let resp_stop = app.clone().oneshot(req_empty_stop).await.unwrap();
        assert_eq!(resp_stop.status(), StatusCode::OK);
        let stop_bytes = resp_stop.into_body().collect().await.unwrap().to_bytes();
        let stop_json: Value = serde_json::from_slice(&stop_bytes).unwrap();
        assert_eq!(stop_json["active"], false);

        // 5. Pending approval hydration in get_run & list_conversation_runs
        {
            let conn = state.db.conn.lock().unwrap();
            let now = Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,created_at,updated_at) VALUES ('c_appr','Appr',?1,?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                 VALUES ('run_appr_1','c_appr',NULL,'bot_koordinator',1,'execute','ask_every_time','gemini_studio','gemini-4-argon','test','ok',5,'waiting_approval',?1)",
                params![now],
            )
            .unwrap();
            let appr_payload = json!({
                "id": "appr_1",
                "run_id": "run_appr_1",
                "tool_call_id": "tc_appr_1",
                "bot_name": "Gemini",
                "goal": "Write file",
                "workspace_root": ws.to_string_lossy().to_string(),
                "tool_name": "write_file_full",
                "files": ["index.html"],
                "approval_hash": "hash123",
                "stale": false,
                "status": "pending"
            });
            conn.execute(
                "INSERT INTO approvals(id,run_id,tool_call_id,approval_hash,payload_json,decision,scope_nonce)
                 VALUES ('appr_1','run_appr_1','tc_appr_1','hash123',?1,'pending','test_nonce')",
                params![appr_payload.to_string()],
            )
            .unwrap();
        }
        let (st_run, run_res) = json_req(&app, "GET", "/api/runs/run_appr_1", None).await;
        assert_eq!(st_run, StatusCode::OK);
        assert_eq!(run_res["pending_approval"]["id"], "appr_1");
        assert_eq!(run_res["run"]["pending_approval"]["id"], "appr_1");

        let (st_cruns, cruns) = json_req(&app, "GET", "/api/conversations/c_appr/runs", None).await;
        assert_eq!(st_cruns, StatusCode::OK);
        assert_eq!(cruns["runs"][0]["pending_approval"]["id"], "appr_1");

        // 6. Capture desktop endpoint returns top-level data_url & title cleanly and accepts string hwnd
        #[cfg(windows)]
        {
            let (st_cap, cap) = json_req(
                &app,
                "POST",
                "/api/computer/capture",
                Some(json!({ "hwnd": "0" })),
            )
            .await;
            assert_eq!(st_cap, StatusCode::OK);
            assert!(cap["data_url"].as_str().unwrap().starts_with("data:image/png;base64,"));
            assert!(cap["title"].is_string());

            let (st_clip, clip) = json_req(
                &app,
                "POST",
                "/api/clipboard/read",
                Some(json!({ "redact": true })),
            )
            .await;
            assert_eq!(st_clip, StatusCode::OK);
            assert!(clip["text"].is_string());
        }
    }

    #[test]
    fn ports_netstat_parser_and_pid_guard() {
        let mut names = HashMap::new();
        names.insert(4, "System".to_string());
        names.insert(1200, "lsass.exe".to_string());
        names.insert(9001, "node.exe".to_string());
        let sample = "\
Active Connections\n\
  Proto  Local Address          Foreign Address        State           PID\n\
  TCP    0.0.0.0:43111          0.0.0.0:0              LISTENING       9001\n\
  TCP    [::]:3000              [::]:0                 LISTENING       9001\n\
  TCP    127.0.0.1:43111        127.0.0.1:50000        ESTABLISHED     9001\n\
  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4\n";
        let ports = crate::engine::parse_netstat_listening_ports(sample, &names);
        assert_eq!(ports.len(), 2 + 1);
        assert!(ports.iter().any(|p| p.port == 43111 && p.pid == 9001 && p.process_name == "node.exe"));
        assert!(ports.iter().any(|p| p.port == 3000 && p.pid == 9001));
        assert!(is_safe_pid_to_kill(4, 9999, "System").is_err());
        assert!(is_safe_pid_to_kill(9999, 9999, "gemini-bots-runtime.exe").is_err());
        assert!(is_safe_pid_to_kill(1200, 9999, "lsass.exe").is_err());
        assert!(is_safe_pid_to_kill(9001, 9999, "node.exe").is_ok());
    }

    #[tokio::test]
    async fn wave1_http_routes_rules_vault_files_db_api_tester() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws_wave1");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(
            ws.join("src").join("routes.ts"),
            "app.get('/api/ping', ok);\napp.post('/api/items', add);\n",
        )
        .unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());
        let ws_str = ws.to_string_lossy().to_string();
        let ws_enc: String = url::form_urlencoded::byte_serialize(ws_str.as_bytes()).collect();

        // 1. Rules & Context Breakdown rules_tokens
        let (st_pr, pr) = json_req(
            &app,
            "PUT",
            "/api/workspaces/rules",
            Some(json!({ "workspace_root": ws_str, "content": "Always verify tests cleanly before claiming done." })),
        )
        .await;
        assert_eq!(st_pr, StatusCode::OK);
        assert_eq!(pr["path"], ".geminibots/rules.md");

        let (st_gr, gr) = json_req(
            &app,
            "GET",
            &format!("/api/workspaces/rules?workspace_root={ws_enc}"),
            None,
        )
        .await;
        assert_eq!(st_gr, StatusCode::OK);
        assert_eq!(gr["exists"], true);

        let (st_bd, bd) = json_req(
            &app,
            "POST",
            "/api/context/breakdown",
            Some(json!({
                "model_id": "gemini-4-argon",
                "context_limit": 128000,
                "system_prompt": "sys",
                "conversation_text": "hello world",
                "skill_metadata_text": "skill metadata description text here with more tokens than hello world to verify positional mapping",
                "tool_schemas_text": "",
                "attachments_text": "",
                "tool_results_text": "",
                "workspace_root": ws_str,
            })),
        )
        .await;
        assert_eq!(st_bd, StatusCode::OK);
        let rules_toks = bd["breakdown"]["rules_tokens"].as_u64().unwrap();
        let conv_toks = bd["breakdown"]["conversation_tokens"].as_u64().unwrap();
        let skill_toks = bd["breakdown"]["skill_metadata_tokens"].as_u64().unwrap();
        assert!(rules_toks > conv_toks, "rules_tokens ({rules_toks}) must reflect rules.md rather than conversation/tools");
        assert!(skill_toks > conv_toks, "skill_metadata_tokens ({skill_toks}) must not swap with conversation_tokens ({conv_toks})");

        // 2. Ports kill self guard
        let (st_kill_self, _) = json_req(
            &app,
            "POST",
            "/api/ports/kill",
            Some(json!({ "pid": std::process::id() })),
        )
        .await;
        assert_eq!(st_kill_self, StatusCode::FORBIDDEN);

        // 3. Vault .env, reveal, leak-scan, pre-push hook & secret write block
        let (st_vp, vp) = json_req(
            &app,
            "PUT",
            "/api/vault/env",
            Some(json!({
                "workspace_root": ws_str,
                "file": ".env",
                "entries": [{ "key": "STRIPE_SECRET_KEY", "value": "sk_live_TEST1234567890abcd" }],
                "sync_example": true,
                "ensure_gitignore": true,
                "store_in_vault": true,
            })),
        )
        .await;
        assert_eq!(st_vp, StatusCode::OK);
        assert_eq!(vp["overview"]["gitignore"]["protected"], true);

        let (st_vr, vr) = json_req(
            &app,
            "POST",
            "/api/vault/env/reveal",
            Some(json!({ "workspace_root": ws_str, "key": "STRIPE_SECRET_KEY" })),
        )
        .await;
        assert_eq!(st_vr, StatusCode::OK);
        assert_eq!(vr["value"], "sk_live_TEST1234567890abcd");

        let (st_bad_w, _) = json_req(
            &app,
            "POST",
            "/api/workspaces/file/write",
            Some(json!({
                "workspace_root": ws_str,
                "path": "src/leak.ts",
                "content": "export const k = 'sk_live_TEST1234567890abcd';"
            })),
        )
        .await;
        assert_eq!(st_bad_w, StatusCode::BAD_REQUEST);

        // 4. Multipart file extract (.xlsx + zip-slip check)
        let (_, _) = crate::files_engine::write_generated_document(
            &ws,
            "sample.xlsx",
            "xlsx",
            &json!({ "sheets": [{ "name": "Sales", "rows": [["Item", "Qty"], ["Key", 7]] }] }),
        )
        .unwrap();
        let xlsx_bytes = std::fs::read(ws.join("sample.xlsx")).unwrap();
        let boundary = "----GeminiBoundary9876";
        let mut mp_body = Vec::new();
        mp_body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"sample.xlsx\"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n").as_bytes(),
        );
        mp_body.extend_from_slice(&xlsx_bytes);
        mp_body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        let mp_req = Request::builder()
            .method("POST")
            .uri("/api/files/extract")
            .header("content-type", format!("multipart/form-data; boundary={boundary}"))
            .body(Body::from(mp_body))
            .unwrap();
        let mp_resp = app.clone().oneshot(mp_req).await.unwrap();
        assert_eq!(mp_resp.status(), StatusCode::OK);
        let mp_json: Value = serde_json::from_slice(&mp_resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert!(mp_json["document"]["text"].as_str().unwrap().contains("Sales"));

        // 5. HTTP Endpoints + DB Explorer SQLite CRUD + Write Gate
        let (st_ep, ep) = json_req(
            &app,
            "GET",
            &format!("/api/http/endpoints?workspace_root={ws_enc}"),
            None,
        )
        .await;
        assert_eq!(st_ep, StatusCode::OK);
        assert!(ep["endpoints"].as_array().unwrap().len() >= 2);

        let db_file = ws.join("app.sqlite");
        {
            let c = rusqlite::Connection::open(&db_file).unwrap();
            c.execute("CREATE TABLE users(id INTEGER PRIMARY KEY, email TEXT)", []).unwrap();
            c.execute("INSERT INTO users(id, email) VALUES (1, 'a@b.test')", []).unwrap();
        }
        let (st_dc, dc) = json_req(
            &app,
            "GET",
            &format!("/api/db/connections?workspace_root={ws_enc}"),
            None,
        )
        .await;
        assert_eq!(st_dc, StatusCode::OK);
        assert!(dc["discovered"].as_array().unwrap().iter().any(|d| d["name"] == "app.sqlite"));

        let (st_dq_ro, dq_ro) = json_req(
            &app,
            "POST",
            "/api/db/query",
            Some(json!({ "workspace_root": ws_str, "url": "app.sqlite", "sql": "SELECT * FROM users" })),
        )
        .await;
        assert_eq!(st_dq_ro, StatusCode::OK);
        assert_eq!(dq_ro["rows"][0]["email"], "a@b.test");

        let (st_dq_wr_block, dq_wr_block) = json_req(
            &app,
            "POST",
            "/api/db/query",
            Some(json!({ "workspace_root": ws_str, "url": "app.sqlite", "sql": "DELETE FROM users WHERE id=1", "confirmed": false })),
        )
        .await;
        assert_eq!(st_dq_wr_block, StatusCode::BAD_REQUEST);
        assert_eq!(dq_wr_block["requires_confirmation"], true);

        let (st_dq_wr_ok, _) = json_req(
            &app,
            "POST",
            "/api/db/query",
            Some(json!({ "workspace_root": ws_str, "url": "app.sqlite", "sql": "DELETE FROM users WHERE id=1", "confirmed": true })),
        )
        .await;
        assert_eq!(st_dq_wr_ok, StatusCode::OK);

        // 6. Browser profiles (no synthetic prof_work/prof_personal) + dangerous external action safety check
        let (st_bp, bp) = json_req(&app, "GET", "/api/browser/profiles", None).await;
        assert_eq!(st_bp, StatusCode::OK);
        let profs = bp["profiles"].as_array().unwrap();
        assert!(!profs.iter().any(|p| p["id"] == "prof_work"));
        assert!(!profs.iter().any(|p| p["id"] == "prof_personal"));

        let (st_br_danger, br_danger) = json_req(
            &app,
            "POST",
            "/api/browser/run",
            Some(json!({
                "context_id": "t1",
                "allowed_origins": ["https://paypal.com"],
                "artifact_dir": ws_str,
                "steps": [{ "action": "click", "selector": "button#pay-now", "url": "https://paypal.com/checkout" }],
                "confirmed": false
            })),
        )
        .await;
        assert_eq!(st_br_danger, StatusCode::FORBIDDEN);
        assert_eq!(br_danger["requires_confirmation"], true);
    }

    #[tokio::test]
    async fn diffs_and_undo_handle_zero_byte_idempotent_and_skip_planned() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws_undo");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("keep_empty.txt"), "agent wrote\n").unwrap();
        std::fs::write(ws.join("new_empty.txt"), "").unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());
        {
            let conn = state.db.conn.lock().unwrap();
            let now = chrono::Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,workspace_root,created_at,updated_at) VALUES ('conv_u','u',?1,?2,?2)",
                params![ws.to_string_lossy().to_string(), now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                 VALUES ('run_u','conv_u',?1,'bot_gemini',1,'execute','auto_approve','openrouter','m','g','s',5,'completed',?2)",
                params![ws.to_string_lossy().to_string(), now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO artifacts(id,run_id,kind,title,mime_type,file_path,content_text,sha256,size_bytes,created_at)
                 VALUES ('snap_keep','run_u','pre_edit_snapshot','keep_empty.txt','application/json','keep_empty.txt',?1,'abc',10,?2)",
                params![
                    json!({"workspace_root": ws.to_string_lossy(), "relative_path": "keep_empty.txt", "existed": true, "content": ""}).to_string(),
                    now
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO artifacts(id,run_id,kind,title,mime_type,file_path,content_text,sha256,size_bytes,created_at)
                 VALUES ('snap_new','run_u','pre_edit_snapshot','new_empty.txt','application/json','new_empty.txt',?1,'def',10,?2)",
                params![
                    json!({"workspace_root": ws.to_string_lossy(), "relative_path": "new_empty.txt", "existed": false, "content": ""}).to_string(),
                    now
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,side_effect_state,artifact_id,created_at,updated_at)
                 VALUES ('tc_keep','run_u','Gemini','apply_patch',?1,'applied','snap_keep',?2,?2)",
                params![
                    json!({"path": "keep_empty.txt", "new_content": "agent wrote\n"}).to_string(),
                    now
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,side_effect_state,artifact_id,created_at,updated_at)
                 VALUES ('tc_new','run_u','Gemini','apply_patch',?1,'applied','snap_new',?2,?2)",
                params![
                    json!({"path": "new_empty.txt", "new_content": ""}).to_string(),
                    now
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,side_effect_state,artifact_id,created_at,updated_at)
                 VALUES ('tc_planned','run_u','Gemini','apply_patch',?1,'planned',NULL,?2,?2)",
                params![
                    json!({"path": "never_applied.txt", "new_content": "nope"}).to_string(),
                    now
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,side_effect_state,artifact_id,created_at,updated_at)
                 VALUES ('tc_rejected','run_u','Gemini','apply_patch',?1,'rejected',NULL,?2,?2)",
                params![
                    json!({"path": "also_rejected.txt", "new_content": "nope"}).to_string(),
                    now
                ],
            )
            .unwrap();
        }

        let (st_d, diffs_res) = json_req(&app, "GET", "/api/runs/run_u/diffs", None).await;
        assert_eq!(st_d, StatusCode::OK);
        let diffs_arr = diffs_res["diffs"].as_array().unwrap();
        assert_eq!(diffs_arr.len(), 2, "planned/rejected tool_calls must be excluded: {diffs_res}");

        let (st_u1, u1) = json_req(&app, "POST", "/api/runs/run_u/undo", Some(json!({}))).await;
        assert_eq!(st_u1, StatusCode::OK, "first undo failed: {u1}");
        assert_eq!(u1["reverted"].as_array().unwrap().len(), 2);
        assert!(ws.join("keep_empty.txt").exists(), "pre-existing 0-byte file must NOT be deleted");
        assert_eq!(std::fs::read_to_string(ws.join("keep_empty.txt")).unwrap(), "");
        assert!(!ws.join("new_empty.txt").exists(), "newly-created 0-byte file must be deleted");

        // Second undo call must be idempotent (200 OK, not 409 Conflict)
        let (st_u2, u2) = json_req(&app, "POST", "/api/runs/run_u/undo", Some(json!({}))).await;
        assert_eq!(st_u2, StatusCode::OK, "idempotent second undo failed: {u2}");
        assert_eq!(u2["reverted"].as_array().unwrap().len(), 0);
        assert_eq!(u2["conflicts"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn diffs_and_undo_support_edit_file_block_and_edit_file_lines_without_new_content() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("ws_block_lines");
        std::fs::create_dir_all(ws.join("src")).unwrap();

        let orig_block = "const a = 1;\nconst targetVal = 'old';\nconst b = 2;\n";
        let after_block_with_user = "const a = 1;\nconst targetVal = 'new';\nconst b = 2;\nconst userAdded = true;\n";
        std::fs::write(ws.join("src/block.ts"), after_block_with_user).unwrap();

        let orig_lines = "l1\nl2_old\nl3_old\nl4\n";
        let after_lines = "l1\nl2_new\nl3_new\nl4\n";
        std::fs::write(ws.join("src/lines.ts"), after_lines).unwrap();

        let orig_chain = "alpha\nbeta\ngamma\ndelta\n";
        let after_chain_with_user = "alpha\nBETA_BLOCK\nGAMMA_LINE\ndelta\nUSER_TAIL\n";
        std::fs::write(ws.join("src/chain.ts"), after_chain_with_user).unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());
        {
            let conn = state.db.conn.lock().unwrap();
            let now = chrono::Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,workspace_root,created_at,updated_at) VALUES ('conv_bl','bl',?1,?2,?2)",
                params![ws.to_string_lossy().to_string(), now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                 VALUES ('run_bl','conv_bl',?1,'bot_gemini',1,'execute','auto_approve','openrouter','m','g','s',5,'completed',?2)",
                params![ws.to_string_lossy().to_string(), now],
            )
            .unwrap();
            for (sid, rel, content) in [
                ("snap_b", "src/block.ts", orig_block),
                ("snap_l", "src/lines.ts", orig_lines),
                ("snap_c", "src/chain.ts", orig_chain),
            ] {
                conn.execute(
                    "INSERT INTO artifacts(id,run_id,kind,title,mime_type,file_path,content_text,sha256,size_bytes,created_at)
                     VALUES (?1,'run_bl','pre_edit_snapshot',?2,'application/json',?2,?3,'sha',10,?4)",
                    params![
                        sid,
                        rel,
                        json!({"workspace_root": ws.to_string_lossy(), "relative_path": rel, "existed": true, "content": content}).to_string(),
                        now
                    ],
                )
                .unwrap();
            }

            // Note: NONE of these tool_calls rows carry `new_content` in `args_json`!
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,side_effect_state,artifact_id,created_at,updated_at)
                 VALUES ('tc_b','run_bl','Gemini','edit_file_block',?1,'applied','snap_b',?2,?2)",
                params![
                    json!({"path": "src/block.ts", "target": "const targetVal = 'old';", "replacement": "const targetVal = 'new';"}).to_string(),
                    now
                ],
            )
            .unwrap();

            let mut lines_post = std::collections::BTreeMap::new();
            lines_post.insert("src/lines.ts".to_string(), Some(sha256_bytes(after_lines.as_bytes())));
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,post_hashes_json,side_effect_state,artifact_id,created_at,updated_at)
                 VALUES ('tc_l','run_bl','Gemini','edit_file_lines',?1,?2,'applied','snap_l',?3,?3)",
                params![
                    json!({"path": "src/lines.ts", "start_line": 2, "end_line": 3, "replacement": "l2_new\nl3_new"}).to_string(),
                    serde_json::to_string(&lines_post).unwrap(),
                    now
                ],
            )
            .unwrap();

            // Chained edit_file_block then edit_file_lines on the same file, also without `new_content`
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,side_effect_state,artifact_id,created_at,updated_at)
                 VALUES ('tc_c1','run_bl','Gemini','edit_file_block',?1,'applied','snap_c',?2,?2)",
                params![
                    json!({"path": "src/chain.ts", "target": "beta", "replacement": "BETA_BLOCK"}).to_string(),
                    now
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO tool_calls(id,run_id,agent_id,tool_name,args_json,side_effect_state,artifact_id,created_at,updated_at)
                 VALUES ('tc_c2','run_bl','Gemini','edit_file_lines',?1,'applied','snap_c',?2,?2)",
                params![
                    json!({"path": "src/chain.ts", "start_line": 3, "end_line": 3, "replacement": "GAMMA_LINE"}).to_string(),
                    now
                ],
            )
            .unwrap();
        }

        let (st_d, diffs_res) = json_req(&app, "GET", "/api/runs/run_bl/diffs", None).await;
        assert_eq!(st_d, StatusCode::OK);
        let arr = diffs_res["diffs"].as_array().unwrap();
        assert_eq!(arr.len(), 3, "Expected diffs for all 3 files: {diffs_res}");

        let d_block = arr.iter().find(|d| d["path"] == "src/block.ts").unwrap();
        assert_eq!(d_block["before"], orig_block);
        assert_eq!(
            d_block["after"],
            "const a = 1;\nconst targetVal = 'new';\nconst b = 2;\n"
        );
        assert!(d_block["unified_diff"].as_str().unwrap().contains("+const targetVal = 'new';"));
        assert_eq!(d_block["is_deleted"], false);

        let d_lines = arr.iter().find(|d| d["path"] == "src/lines.ts").unwrap();
        assert_eq!(d_lines["before"], orig_lines);
        assert_eq!(d_lines["after"], after_lines);
        assert!(d_lines["unified_diff"].as_str().unwrap().contains("+l2_new"));

        let d_chain = arr.iter().find(|d| d["path"] == "src/chain.ts").unwrap();
        assert_eq!(d_chain["before"], orig_chain);
        assert_eq!(d_chain["after"], "alpha\nBETA_BLOCK\nGAMMA_LINE\ndelta\n");

        let (st_u, undo_res) = json_req(&app, "POST", "/api/runs/run_bl/undo", Some(json!({}))).await;
        assert_eq!(st_u, StatusCode::OK, "undo failed: {undo_res}");
        assert_eq!(undo_res["ok"], true);
        assert_eq!(undo_res["reverted"].as_array().unwrap().len(), 3);

        assert_eq!(
            std::fs::read_to_string(ws.join("src/block.ts")).unwrap(),
            "const a = 1;\nconst targetVal = 'old';\nconst b = 2;\nconst userAdded = true;\n"
        );
        assert_eq!(
            std::fs::read_to_string(ws.join("src/lines.ts")).unwrap(),
            orig_lines
        );
        assert_eq!(
            std::fs::read_to_string(ws.join("src/chain.ts")).unwrap(),
            "alpha\nbeta\ngamma\ndelta\nUSER_TAIL\n"
        );
    }

    #[tokio::test]
    async fn vault_pre_push_hook_install_and_uninstall_route() {
        let dir = tempdir().unwrap();
        let ws = dir.path().join("repo");
        std::fs::create_dir_all(ws.join(".git").join("hooks")).unwrap();
        let ws_str = ws.to_string_lossy().to_string();
        let hook_path = ws.join(".git").join("hooks").join("pre-push");

        let state = test_app_state(dir.path());
        let app = build_router(state);

        // 1. Install standalone guard
        let (st_on, r_on) = json_req(
            &app,
            "POST",
            "/api/vault/pre-push-hook",
            Some(json!({ "workspace_root": ws_str, "install": true })),
        )
        .await;
        assert_eq!(st_on, StatusCode::OK);
        assert_eq!(r_on["ok"], true);
        assert_eq!(r_on["installed"], true);
        assert!(hook_path.exists());
        assert!(std::fs::read_to_string(&hook_path)
            .unwrap()
            .contains("# Gemini Bots Pre-Push Leak Guard"));

        // 2. Uninstall deletes standalone file cleanly
        let (st_off, r_off) = json_req(
            &app,
            "POST",
            "/api/vault/pre-push-hook",
            Some(json!({ "workspace_root": ws_str, "install": false })),
        )
        .await;
        assert_eq!(st_off, StatusCode::OK);
        assert_eq!(r_off["ok"], true);
        assert_eq!(r_off["installed"], false);
        assert!(!hook_path.exists());

        // 3. Install over pre-existing user hook -> uninstall preserves user hook cleanly
        std::fs::write(&hook_path, "#!/usr/bin/env sh\nnpm run lint\n").unwrap();
        let (st_on2, _) = json_req(
            &app,
            "POST",
            "/api/vault/pre-push-hook",
            Some(json!({ "workspace_root": ws_str, "install": true })),
        )
        .await;
        assert_eq!(st_on2, StatusCode::OK);
        let combined = std::fs::read_to_string(&hook_path).unwrap();
        assert!(combined.contains("# Gemini Bots Pre-Push Leak Guard"));
        assert!(combined.contains("npm run lint"));

        let (st_off2, r_off2) = json_req(
            &app,
            "POST",
            "/api/vault/pre-push-hook",
            Some(json!({ "workspace_root": ws_str, "install": false })),
        )
        .await;
        assert_eq!(st_off2, StatusCode::OK);
        assert_eq!(r_off2["installed"], false);
        assert!(hook_path.exists());
        let cleaned = std::fs::read_to_string(&hook_path).unwrap();
        assert!(!cleaned.contains("Gemini Bots Pre-Push Leak Guard"));
        assert!(cleaned.contains("npm run lint"));
    }

    #[tokio::test]
    async fn mcp_json_import_keeps_persistent_stdio_session_and_engine_calls_tools() {
        let dir = tempdir().unwrap();
        let mcp_script = dir.path().join("mock_mcp.mjs");
        std::fs::write(
            &mcp_script,
            r#"import readline from 'node:readline';
let calls = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'MockRoblox', version: '1.0' } }
    }) + '\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'get_studio_state', description: 'Check studio state', inputSchema: { type: 'object', properties: {} } },
          { name: 'execute_luau', description: 'Run Luau', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } }
        ]
      }
    }) + '\n');
  } else if (msg.method === 'tools/call') {
    calls += 1;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, calls, tool: msg.params.name }) }] }
    }) + '\n');
  }
});
"#,
        )
        .unwrap();

        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        let raw_json = serde_json::json!({
            "mcpServers": {
                "Roblox_Studio": {
                    "command": "node",
                    "args": [mcp_script.to_string_lossy().to_string()]
                }
            }
        })
        .to_string();

        let (st, res) = json_req(
            &app,
            "POST",
            "/api/mcp/import-json",
            Some(json!({ "raw_json": raw_json })),
        )
        .await;
        assert_eq!(st, StatusCode::OK, "import-json failed: {res}");
        assert_eq!(res["ok"], true);
        let imp = &res["imported"][0];
        assert_eq!(imp["name"], "Roblox_Studio");
        assert_eq!(imp["connected"], true);
        assert_eq!(imp["tools_count"], 2);
        let srv_id = imp["id"].as_str().unwrap().to_string();

        let (st_l, list_res) = json_req(&app, "GET", "/api/mcp/servers", None).await;
        assert_eq!(st_l, StatusCode::OK);
        assert_eq!(list_res["servers"][0]["connected"], true);
        assert_eq!(list_res["servers"][0]["tools_count"], 2);

        {
            let conn = state.db.conn.lock().unwrap();
            let now = chrono::Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,bot_id,bot_version,provider_id,model_id,created_at,updated_at) VALUES ('c_mcp','MCP Test','bot_koordinator',1,'gemini_studio','gemini-4-neon',?1,?1)",
                params![now],
            ).unwrap();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at) VALUES ('r_mcp','c_mcp',?1,'bot_koordinator',1,'execute','auto_approve','gemini_studio','gemini-4-neon','Check Roblox MCP','ok',5,'running',?2)",
                params![dir.path().to_string_lossy().to_string(), now],
            ).unwrap();
        }

        // Execute mcp_list_tools and two mcp_call invocations via RunManager (using normalized 'Roblox Studio' name!)
        let (_tx, cancel_rx) = tokio::sync::watch::channel(false);
        let (list_out, appr0) = state
            .runs
            .execute_tool_call_gated(
                "r_mcp",
                "Planner",
                "Check Roblox MCP",
                dir.path(),
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AskEveryTime,
                "n1",
                "mcp_list_tools",
                &json!({ "server_name": "Roblox Studio" }),
                cancel_rx.clone(),
            )
            .await
            .unwrap();
        assert!(appr0.is_none());
        assert!(list_out.contains("get_studio_state"));
        assert!(list_out.contains("execute_luau"));

        let (c1, a1) = state
            .runs
            .execute_tool_call_gated(
                "r_mcp",
                "Planner",
                "Check Roblox MCP",
                dir.path(),
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AutoApprove,
                "n1",
                "mcp_call",
                &json!({ "server_name": "Roblox Studio", "tool_name": "get_studio_state", "arguments": {} }),
                cancel_rx.clone(),
            )
            .await
            .unwrap();
        assert!(a1.is_none());
        let (c2, a2) = state
            .runs
            .execute_tool_call_gated(
                "r_mcp",
                "Planner",
                "Check Roblox MCP",
                dir.path(),
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AutoApprove,
                "n1",
                "mcp_call",
                &json!({ "server_name": "Roblox_Studio", "tool_name": "get_studio_state", "arguments": {} }),
                cancel_rx,
            )
            .await
            .unwrap();
        assert!(a2.is_none());

        // Same persistent PID and incrementing calls=1 -> calls=2 proves process was NOT killed between calls!
        let p1_val: Value = serde_json::from_str(&c1).unwrap();
        let p2_val: Value = serde_json::from_str(&c2).unwrap();
        let t1: Value = serde_json::from_str(p1_val["content"][0]["text"].as_str().unwrap()).unwrap();
        let t2: Value = serde_json::from_str(p2_val["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(t1["pid"], t2["pid"]);
        assert_eq!(t1["calls"], 1);
        assert_eq!(t2["calls"], 2);

        // Cleanup via DELETE shuts down persistent process cleanly
        let (st_del, _) = json_req(&app, "DELETE", &format!("/api/mcp/servers/{srv_id}"), None).await;
        assert_eq!(st_del, StatusCode::OK);
    }

    #[tokio::test]
    async fn wave2b_shutdown_overlay_pet_browser_permissions_bot_in_place_and_connectors_work() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        // 1. R1: Lightweight overlay state omits heavy screenshot payloads
        state.runs.desktop.set_phase("executing", "blue", "Clicking Submit", Some("Builder"));
        let (st_ov, ov) = json_req(&app, "GET", "/api/computer/overlay-state", None).await;
        assert_eq!(st_ov, StatusCode::OK);
        assert_eq!(ov["state"]["phase"], "executing");
        assert_eq!(ov["state"]["glow_mode"], "blue");
        assert!(ov["state"].as_object().unwrap().get("screenshot_data_url").is_none());

        // 2. R3: Expanded pet mood statuses (queued -> thinking, waiting_handover -> waiting, interrupted -> error)
        {
            let conn = state.db.conn.lock().unwrap();
            let now = chrono::Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO conversations(id,title,bot_id,bot_version,provider_id,model_id,created_at,updated_at) VALUES ('c_pet','Pet','bot_koordinator',1,'gemini_studio','gemini-4-neon',?1,?1)",
                params![now],
            )
            .unwrap();
            for (rid, st_name, sec_offset) in [
                ("r_p1", "queued", "2026-12-01T10:00:01Z"),
                ("r_p2", "waiting_handover", "2026-12-01T10:00:02Z"),
                ("r_p3", "interrupted", "2026-12-01T10:00:03Z"),
            ] {
                conn.execute(
                    "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                     VALUES (?1,'c_pet',?2,'bot_koordinator',1,'execute','auto_approve','gemini_studio','gemini-4-neon','pet mood','ok',5,?3,?4)",
                    params![rid, dir.path().to_string_lossy().to_string(), st_name, sec_offset],
                )
                .unwrap();
            }
        }
        let (_, pet_err) = json_req(&app, "GET", "/api/pet/status", None).await;
        assert_eq!(pet_err["mood"], "error");
        {
            let conn = state.db.conn.lock().unwrap();
            conn.execute("UPDATE runs SET started_at = '2026-12-01T10:00:05Z' WHERE id = 'r_p2'", []).unwrap();
        }
        let (_, pet_wait) = json_req(&app, "GET", "/api/pet/status", None).await;
        assert_eq!(pet_wait["mood"], "waiting");
        {
            let conn = state.db.conn.lock().unwrap();
            conn.execute("UPDATE runs SET started_at = '2026-12-01T10:00:06Z' WHERE id = 'r_p1'", []).unwrap();
        }
        let (_, pet_think) = json_req(&app, "GET", "/api/pet/status", None).await;
        assert_eq!(pet_think["mood"], "thinking");

        // 3. R5: In-place bot edit updates fields cleanly without bumping version
        let (st_edit, edit_res) = json_req(
            &app,
            "PUT",
            "/api/bots/bot_koordinator",
            Some(json!({
                "name": "Koordinator Pro",
                "role": "orchestrator",
                "system_prompt": "Be concise",
                "model_policy": "balanced",
                "enabled_skills": ["debug"]
            })),
        )
        .await;
        assert_eq!(st_edit, StatusCode::OK, "edit bot failed: {edit_res}");
        assert_eq!(edit_res["ok"], true);
        assert!(edit_res.as_object().unwrap().get("version").is_none());
        assert_eq!(edit_res["bot"]["name"], "Koordinator Pro");

        // 4. R4: Detected browser profile permissions + engine gate + decide_approval decision_scope
        {
            let prof_dir = dir.path().join("FakeChrome").join("User Data");
            std::fs::create_dir_all(prof_dir.join("Default")).unwrap();
            let conn = state.db.conn.lock().unwrap();
            let now = chrono::Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO browser_profiles(id,name,kind,user_data_dir,browser_family,profile_directory,account_email,is_detected,created_at,updated_at)
                 VALUES ('prof_det_chrome','Chrome (Kai)','detected',?1,'chrome','Default','kai@example.com',1,?2,?2)",
                params![prof_dir.to_string_lossy().to_string(), now],
            )
            .unwrap();
        }

        // Direct API run blocked with 403 requires_confirmation when permission defaults to 'ask'
        let (st_br_ask, br_ask) = json_req(
            &app,
            "POST",
            "/api/browser/run",
            Some(json!({
                "context_id": "ctx_perm",
                "allowed_origins": ["http://127.0.0.1:3000"],
                "steps": [{ "action": "screenshot" }],
                "artifact_dir": dir.path().join("art").to_string_lossy(),
                "profile_id": "prof_det_chrome",
                "bot_id": "bot_koordinator"
            })),
        )
        .await;
        assert_eq!(st_br_ask, StatusCode::FORBIDDEN);
        assert_eq!(br_ask["requires_confirmation"], true);
        assert_eq!(br_ask["approval_kind"], "browser_profile_access");

        // Engine gate forces browser_profile_access approval even under AutoApprove!
        let (_tx, cancel_rx) = tokio::sync::watch::channel(false);
        let (_, pending_opt) = state
            .runs
            .execute_tool_call_gated(
                "r_p1",
                "Koordinator Pro",
                "Check profile gate",
                dir.path(),
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AutoApprove,
                "test_nonce",
                "browser_run",
                &json!({
                    "profile_id": "prof_det_chrome",
                    "allowed_origins": ["http://127.0.0.1:3000"],
                    "steps": [{ "action": "open", "url": "http://127.0.0.1:3000" }]
                }),
                cancel_rx.clone(),
            )
            .await
            .unwrap();
        let pending = pending_opt.expect("detected Chrome profile must force consent approval");
        assert_eq!(pending.approval_kind.as_deref(), Some("browser_profile_access"));
        assert_eq!(pending.bot_id.as_deref(), Some("bot_koordinator"));

        // Persist 'deny' via decision_scope=deny_always on /api/approvals/:id
        let (st_dec, dec_res) = json_req(
            &app,
            "POST",
            &format!("/api/approvals/{}", pending.id),
            Some(json!({
                "approve": false,
                "approval_hash": pending.approval_hash,
                "workspace_root": dir.path().to_string_lossy(),
                "decision_scope": "deny_always"
            })),
        )
        .await;
        assert_eq!(st_dec, StatusCode::OK, "decide failed: {dec_res}");
        assert_eq!(
            browser_cdp::evaluate_bot_browser_permission(&state.db, "bot_koordinator", "prof_det_chrome").unwrap(),
            "deny"
        );

        // Update permission to 'allow' via PUT /api/bots/:id/browser-permissions and clone profile
        let (st_setp, setp) = json_req(
            &app,
            "PUT",
            "/api/bots/bot_koordinator/browser-permissions",
            Some(json!({ "profile_id": "prof_det_chrome", "permission": "allow" })),
        )
        .await;
        assert_eq!(st_setp, StatusCode::OK);
        assert_eq!(setp["permission"]["permission"], "allow");
        let (st_clone, clone_res) = json_req(&app, "POST", "/api/browser/profiles/prof_det_chrome/clone", None).await;
        assert_eq!(st_clone, StatusCode::OK);
        assert_eq!(clone_res["profile"]["is_detected"], false);

        // 4b. Direct AI (virtual bot_id="direct_model") Chrome permissions MUST NOT fail with SQLite FOREIGN KEY error!
        {
            let dm_prof_dir = dir.path().join("FakeChromeDM").join("User Data");
            std::fs::create_dir_all(dm_prof_dir.join("Default")).unwrap();
            let conn = state.db.conn.lock().unwrap();
            let now = chrono::Utc::now().to_rfc3339();
            conn.execute(
                "INSERT INTO browser_profiles(id,name,kind,user_data_dir,browser_family,profile_directory,account_email,is_detected,created_at,updated_at)
                 VALUES ('prof_det_dm','Chrome (DirectAI)','detected',?1,'chrome','Default','kai-dm@example.com',1,?2,?2)",
                params![dm_prof_dir.to_string_lossy().to_string(), now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id,conversation_id,workspace_root,bot_id,bot_version,execution_mode,permission_profile,provider_id,model_id,goal,success_criteria,max_steps,status,started_at)
                 VALUES ('r_dm_br','conv_dm_br',?1,'direct_model',1,'execute','auto_approve','gemini','gemini-3.8-flash','Check direct_model chrome gate','ok',8,'running',?2)",
                params![dir.path().to_string_lossy().to_string(), now],
            )
            .unwrap();
        }
        let (_dm_out, dm_pending_opt) = state
            .runs
            .execute_tool_call_gated(
                "r_dm_br",
                "Gemini",
                "Check direct_model chrome gate",
                dir.path(),
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AutoApprove,
                "test_nonce",
                "browser_run",
                &json!({
                    "profile_id": "prof_det_dm",
                    "allowed_origins": ["http://127.0.0.1:3000"],
                    "steps": [{ "action": "open", "url": "http://127.0.0.1:3000" }]
                }),
                cancel_rx.clone(),
            )
            .await
            .unwrap();
        let dm_pending = dm_pending_opt.expect("direct_model detected profile should trigger consent approval");
        assert_eq!(dm_pending.approval_kind.as_deref(), Some("browser_profile_access"));
        assert_eq!(dm_pending.bot_id.as_deref(), Some("direct_model"));

        let (dm_wtx, _dm_wrx) = tokio::sync::oneshot::channel::<bool>();
        state.runs.approval_waiters.lock().unwrap().insert(
            dm_pending.id.clone(),
            crate::engine::ApprovalWaiter {
                run_id: "r_dm_br".into(),
                tool_call_id: dm_pending.tool_call_id.clone(),
                tx: dm_wtx,
            },
        );
        let (st_dm_allow, dec_dm_res) = json_req(
            &app,
            "POST",
            &format!("/api/approvals/{}", dm_pending.id),
            Some(json!({
                "approve": true,
                "approval_hash": dm_pending.approval_hash,
                "workspace_root": dir.path().to_string_lossy(),
                "decision_scope": "always_allow"
            })),
        )
        .await;
        assert_eq!(st_dm_allow, StatusCode::OK, "direct_model always_allow must succeed: {dec_dm_res}");
        assert_eq!(dec_dm_res["resumed_loop"], true);
        assert_eq!(
            browser_cdp::evaluate_bot_browser_permission(&state.db, "direct_model", "prof_det_dm").unwrap(),
            "allow"
        );
        assert!(state.runs.browser_cdp.is_profile_session_allowed("prof_det_dm"));

        let (st_dm_put, set_dm_put) = json_req(
            &app,
            "PUT",
            "/api/bots/direct_model/browser-permissions",
            Some(json!({ "profile_id": "prof_det_dm", "permission": "deny" })),
        )
        .await;
        assert_eq!(st_dm_put, StatusCode::OK, "PUT direct_model permission failed: {set_dm_put}");
        assert_eq!(set_dm_put["permission"]["permission"], "deny");
        let deny_dm_exec = state
            .runs
            .execute_tool_call_gated(
                "r_dm_br",
                "Gemini",
                "Blocked direct_model gate",
                dir.path(),
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AutoApprove,
                "test_nonce",
                "browser_snapshot_refs",
                &json!({ "profile_id": "prof_det_dm", "mode": "snapshot" }),
                cancel_rx.clone(),
            )
            .await;
        // Explicit 'deny' overrides session allow immediately
        assert!(deny_dm_exec.is_err(), "denied direct_model profile must block browser_snapshot_refs");

        let (st_dm_sess, sess_dm_res) = json_req(
            &app,
            "POST",
            "/api/browser/session-allow",
            Some(json!({ "profile_id": "prof_det_dm", "bot_id": "direct_model", "persist": true })),
        )
        .await;
        assert_eq!(st_dm_sess, StatusCode::OK, "session-allow persist failed: {sess_dm_res}");
        assert_eq!(
            browser_cdp::evaluate_bot_browser_permission(&state.db, "direct_model", "prof_det_dm").unwrap(),
            "allow"
        );
        let (st_perms_all, perms_all) = json_req(&app, "GET", "/api/browser/permissions", None).await;
        assert_eq!(st_perms_all, StatusCode::OK);
        assert!(perms_all["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["bot_id"] == "direct_model" && p["profile_id"] == "prof_det_dm" && p["permission"] == "allow"));

        // 5. R6: Connectors HTTP routes (GitHub mock + Render mock + git status/commit/push gate + diagnostics scrub)
        let bare_dir = dir.path().join("origin.git");
        let ws_dir = dir.path().join("repo");
        std::fs::create_dir_all(&bare_dir).unwrap();
        std::fs::create_dir_all(&ws_dir).unwrap();
        assert!(std::process::Command::new("git").args(["init", "--bare"]).current_dir(&bare_dir).status().unwrap().success());
        assert!(std::process::Command::new("git").args(["init", "-b", "main"]).current_dir(&ws_dir).status().unwrap().success());
        assert!(std::process::Command::new("git").args(["config", "user.email", "kai@example.com"]).current_dir(&ws_dir).status().unwrap().success());
        assert!(std::process::Command::new("git").args(["config", "user.name", "Kai"]).current_dir(&ws_dir).status().unwrap().success());
        assert!(std::process::Command::new("git").args(["remote", "add", "origin", &bare_dir.to_string_lossy()]).current_dir(&ws_dir).status().unwrap().success());
        std::fs::write(ws_dir.join("README.md"), "# Studio App\n").unwrap();

        let mock_srv = axum::Router::new()
            .route(
                "/user",
                axum::routing::get(|| async {
                    (
                        StatusCode::OK,
                        [("x-oauth-scopes", "repo, read:user")],
                        Json(json!({ "login": "kai-dev", "id": 7 })),
                    )
                }),
            )
            .route(
                "/owners",
                axum::routing::get(|| async { Json(json!([{ "owner": { "id": "own_1", "email": "ops@studio.test" } }])) }),
            )
            .route(
                "/services",
                axum::routing::get(|| async { Json(json!([{ "service": { "id": "srv_1", "name": "studio-api" } }])) }),
            )
            .route(
                "/services/srv_1/env-vars",
                axum::routing::put(|| async { Json(json!([])) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, mock_srv).await;
        });
        let mock_base = format!("http://{addr}");

        let (st_gh, gh_conn) = json_req(
            &app,
            "POST",
            "/api/connectors/github/pat",
            Some(json!({ "token": "ghp_supersecret_wave2b_token", "api_base": mock_base })),
        )
        .await;
        assert_eq!(st_gh, StatusCode::OK, "gh pat failed: {gh_conn}");
        assert_eq!(gh_conn["connector"]["account_label"], "kai-dev");

        let (st_rnd, _) = json_req(
            &app,
            "POST",
            "/api/connectors/render/connect",
            Some(json!({ "token": "rnd_secret_wave2b_key", "api_base": mock_base })),
        )
        .await;
        assert_eq!(st_rnd, StatusCode::OK);

        let (st_svcs, svcs) = json_req(
            &app,
            "GET",
            &format!("/api/connectors/render/services?api_base={}", url::form_urlencoded::byte_serialize(mock_base.as_bytes()).collect::<String>()),
            None,
        )
        .await;
        assert_eq!(st_svcs, StatusCode::OK);
        assert_eq!(svcs["services"][0]["service"]["id"], "srv_1");

        let (st_cmt, cmt_res) = json_req(
            &app,
            "POST",
            "/api/connectors/github/commit",
            Some(json!({ "workspace_root": ws_dir.to_string_lossy(), "message": "init repo", "stage_all": true })),
        )
        .await;
        assert_eq!(st_cmt, StatusCode::OK, "github/commit failed: {cmt_res}");

        // Push without confirmed=true must fail 403; with confirmed=true pushes to bare repo
        let (st_push_gate, push_gate) = json_req(
            &app,
            "POST",
            "/api/connectors/github/push",
            Some(json!({ "workspace_root": ws_dir.to_string_lossy(), "remote": "origin", "branch": "main" })),
        )
        .await;
        assert_eq!(st_push_gate, StatusCode::FORBIDDEN);
        assert_eq!(push_gate["requires_confirmation"], true);

        let (st_push_ok, push_ok) = json_req(
            &app,
            "POST",
            "/api/connectors/github/push",
            Some(json!({
                "workspace_root": ws_dir.to_string_lossy(),
                "remote": "origin",
                "branch": "main",
                "confirmed": true
            })),
        )
        .await;
        assert_eq!(st_push_ok, StatusCode::OK, "github/push failed: {push_ok}");
        assert_eq!(push_ok["ok"], true);

        // Diagnostics export must scrub connector tokens if ever embedded
        let (st_diag, diag) = json_req(&app, "GET", "/api/diagnostics/export", None).await;
        assert_eq!(st_diag, StatusCode::OK);
        assert!(!diag["diagnostics_json"].as_str().unwrap().contains("ghp_supersecret_wave2b_token"));

        // 6. R2: /api/system/shutdown triggers shutdown_notify cleanly
        let notified = state.runs.shutdown_notify.notified();
        let (st_sd, sd) = json_req(&app, "POST", "/api/system/shutdown", Some(json!({}))).await;
        assert_eq!(st_sd, StatusCode::OK);
        assert_eq!(sd["shutting_down"], true);
        tokio::time::timeout(std::time::Duration::from_secs(2), notified)
            .await
            .expect("shutdown_notify must trigger after /api/system/shutdown");
    }

    #[tokio::test]
    async fn api_computer_action_supports_actions_batch_and_nested_drag_guard() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state);

        let (st_batch, batch_body) = json_req(
            &app,
            "POST",
            "/api/computer/action",
            Some(json!({ "actions": [{ "action": "list_windows" }] })),
        )
        .await;
        assert_eq!(st_batch, StatusCode::OK, "batch action failed: {batch_body}");
        assert_eq!(batch_body["ok"], true);
        assert_eq!(batch_body["completed_steps"], 1);
        assert_eq!(batch_body["steps"][0]["action"], "list_windows");
        assert!(batch_body["state"].is_object());

        let (st_blocked, blocked_body) = json_req(
            &app,
            "POST",
            "/api/computer/action",
            Some(json!({
                "actions": [
                    { "action": "open_url", "url": "https://example.com/checkout" },
                    { "action": "drag", "from": { "selector": "#pay_now" }, "to": { "selector": "#confirm" } }
                ]
            })),
        )
        .await;
        assert_eq!(st_blocked, StatusCode::FORBIDDEN);
        assert_eq!(blocked_body["requires_confirmation"], true);
    }

    #[tokio::test]
    async fn api_computer_action_desktop_only_batch_ignores_stale_non_http_active_url() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        for stale_url in ["chrome-error://chromewebdata/", "edge://settings/"] {
            state.runs.desktop.update_state(|st| {
                st.active_url = stale_url.into();
            });
            let (st_ok, ok_body) = json_req(
                &app,
                "POST",
                "/api/computer/action",
                Some(json!({
                    "actions": [
                        { "action": "list_windows" },
                        { "action": "snapshot" }
                    ]
                })),
            )
            .await;
            assert_eq!(
                st_ok, StatusCode::OK,
                "desktop-only batch should succeed with stale active_url '{stale_url}': {ok_body}"
            );
            assert_eq!(ok_body["ok"], true);
            assert_eq!(ok_body["completed_steps"], 2);
        }

        // Explicit invalid schemes must still be rejected
        for bad_url in ["file:///C:/Windows/win.ini", "javascript:alert(1)"] {
            let (st_bad, bad_body) = json_req(
                &app,
                "POST",
                "/api/computer/action",
                Some(json!({
                    "actions": [{ "action": "open_url", "url": bad_url }]
                })),
            )
            .await;
            assert!(
                st_bad == StatusCode::BAD_REQUEST || st_bad == StatusCode::FORBIDDEN,
                "invalid scheme '{bad_url}' must be rejected, got {st_bad}: {bad_body}"
            );
        }

        // Dangerous nested drag selectors must still be blocked
        let (st_drag, drag_body) = json_req(
            &app,
            "POST",
            "/api/computer/action",
            Some(json!({
                "actions": [
                    { "action": "open_url", "url": "https://example.com/checkout" },
                    { "action": "drag", "from": { "selector": "#pay_now" }, "to": { "selector": "#confirm" } }
                ]
            })),
        )
        .await;
        assert_eq!(st_drag, StatusCode::FORBIDDEN);
        assert_eq!(drag_body["requires_confirmation"], true);

        // Active http/https URL is still checked for non-URL interactive actions
        state.runs.desktop.update_state(|st| {
            st.active_url = "https://example.com/account".into();
        });
        let (st_click, click_body) = json_req(
            &app,
            "POST",
            "/api/computer/action",
            Some(json!({ "action": "click", "selector": "#pay_now" })),
        )
        .await;
        assert_eq!(st_click, StatusCode::FORBIDDEN);
        assert_eq!(st_click, StatusCode::FORBIDDEN);
        assert_eq!(click_body["requires_confirmation"], true);
    }

    fn url_enc(raw: &str) -> String {
        let mut out = String::new();
        for b in raw.as_bytes() {
            match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    out.push(*b as char);
                }
                _ => out.push_str(&format!("%{:02X}", b)),
            }
        }
        out
    }

    #[tokio::test]
    async fn m2_m4_endpoints_end_to_end_contracts_and_edge_cases() {
        use axum::routing::{get as ax_get, post as ax_post};
        use futures::{SinkExt, StreamExt};

        let dir = tempdir().unwrap();
        let mut state = test_app_state(dir.path());
        state.auth_token = Some("test_m2_m4_secret_token".to_string());
        let app = build_router(state.clone());

        let authed = |method: &str, uri: &str, body: Option<Value>| {
            let app_c = app.clone();
            let method_s = method.to_string();
            let uri_s = uri.to_string();
            async move {
                let b = Request::builder()
                    .method(method_s.as_str())
                    .uri(uri_s.as_str())
                    .header("authorization", "Bearer test_m2_m4_secret_token")
                    .header("content-type", "application/json");
                let req = match body {
                    Some(v) => b.body(Body::from(v.to_string())).unwrap(),
                    None => b.body(Body::empty()).unwrap(),
                };
                let resp = app_c.oneshot(req).await.unwrap();
                let st = resp.status();
                let bytes = resp.into_body().collect().await.unwrap().to_bytes();
                let val = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
                (st, val)
            }
        };

        // F8: /api/browser/inspect & clear
        state.runs.browser_cdp.push_network_failure(crate::browser_cdp::NetworkFailureEntry {
            url: "http://127.0.0.1:9999/500".into(),
            method: "GET".into(),
            status: Some(500),
            category: "http_5xx".into(),
            message: "HTTP 500".into(),
            error_text: "HTTP 500".into(),
            reason: "HTTP 500".into(),
            timestamp: Utc::now().to_rfc3339(),
        });
        let (st_bi, bi) = authed("GET", "/api/browser/inspect", None).await;
        assert_eq!(st_bi, StatusCode::OK);
        assert_eq!(bi["inspect"]["network_failures"][0]["category"], "http_5xx");
        assert_eq!(bi["network_failures"][0]["category"], "http_5xx");
        let (st_bic, _) = authed("POST", "/api/browser/inspect/clear", Some(json!({}))).await;
        assert_eq!(st_bic, StatusCode::OK);
        let (_, bi2) = authed("GET", "/api/browser/inspect", None).await;
        assert!(bi2["inspect"]["network_failures"].as_array().unwrap().is_empty());

        // Default Spark pet before any run or bot_koordinator override
        let (st_spark, spark_pet) = authed("GET", "/api/pet/status", None).await;
        assert_eq!(st_spark, StatusCode::OK);
        assert_eq!(spark_pet["bot_id"], "direct_model");
        assert_eq!(spark_pet["bot_name"], "Spark");
        assert_eq!(spark_pet["avatar"]["shape"], "spark");
        assert_eq!(spark_pet["avatar"]["finish"], "gemini_spark");

        // F13 + Gemini Minis governance: Per-bot reasoning_effort, mini_scope, handle, standing_responsibilities & allowed_paths CRUD
        let (st_bots, bots_res) = authed("GET", "/api/bots", None).await;
        assert_eq!(st_bots, StatusCode::OK);
        assert!(bots_res["bots"].as_array().unwrap().iter().all(|b| b["reasoning_effort"] == "adaptive"));
        assert!(bots_res["bots"].as_array().unwrap().iter().all(|b| b["mini_scope"] == "personal"));

        let (st_bad_bot, _) = authed(
            "POST",
            "/api/bots",
            Some(json!({ "name": "BadBot", "reasoning_effort": "ultra" })),
        )
        .await;
        assert_eq!(st_bad_bot, StatusCode::BAD_REQUEST);

        let (st_new_bot, new_bot) = authed(
            "POST",
            "/api/bots",
            Some(json!({
                "name": "DeepThinker",
                "reasoning_effort": "high",
                "mini_scope": "team",
                "mini_handle": "deep-team",
                "standing_responsibilities": "Always check tests first",
                "allowed_paths": ["apps/desktop/src"]
            })),
        )
        .await;
        assert_eq!(st_new_bot, StatusCode::OK);
        let nb_id = new_bot["bot"]["id"].as_str().unwrap().to_string();
        assert_eq!(new_bot["bot"]["reasoning_effort"], "high");
        assert_eq!(new_bot["bot"]["mini_scope"], "team");
        assert_eq!(new_bot["bot"]["mini_handle"], "@deep-team");
        assert_eq!(new_bot["bot"]["standing_responsibilities"], "Always check tests first");
        assert_eq!(new_bot["bot"]["allowed_paths"], json!(["apps/desktop/src"]));

        let (st_upd_bot, upd_bot) = authed(
            "PUT",
            &format!("/api/bots/{nb_id}"),
            Some(json!({
                "name": "DeepThinker",
                "role": "architect",
                "system_prompt": "Think carefully",
                "model_policy": "balanced",
                "enabled_skills": [],
                "reasoning_effort": "low",
                "mini_scope": "personal",
                "standing_responsibilities": "Verify all edge cases",
                "allowed_paths": []
            })),
        )
        .await;
        assert_eq!(st_upd_bot, StatusCode::OK);
        assert_eq!(upd_bot["bot"]["reasoning_effort"], "low");
        assert_eq!(upd_bot["bot"]["mini_scope"], "personal");
        assert_eq!(upd_bot["bot"]["standing_responsibilities"], "Verify all edge cases");

        // F21 + F10 + F15 + F17 workspace setup
        let ws = dir.path().join("ws_project");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join("app.txt"), "v1\n").unwrap();
        let ws_str = ws.to_string_lossy().to_string();
        let ws_enc = url_enc(&ws_str);

        // Select workspace initializes External Edit Watcher baseline
        let (st_sel, _) = authed("POST", "/api/workspaces", Some(json!({ "root_path": ws_str }))).await;
        assert_eq!(st_sel, StatusCode::OK);

        // Runtime file write must NOT trigger external edits
        let (st_fw, _) = authed(
            "POST",
            "/api/workspaces/file/write",
            Some(json!({
                "workspace_root": ws_str,
                "path": "app.txt",
                "content": "v2-runtime\n"
            })),
        )
        .await;
        assert_eq!(st_fw, StatusCode::OK);
        let (st_ee0, ee0) = authed("GET", &format!("/api/workspaces/external-edits?workspace_root={ws_enc}"), None).await;
        assert_eq!(st_ee0, StatusCode::OK);
        assert!(ee0["edits"].as_array().unwrap().is_empty());

        // Checkpoint create -> external edit -> diff -> restore -> clean external edits
        let (st_cp, cp_res) = authed(
            "POST",
            "/api/workspaces/checkpoints",
            Some(json!({ "workspace_root": ws_str, "name": "baseline-v2" })),
        )
        .await;
        assert_eq!(st_cp, StatusCode::OK);
        let cp_id = cp_res["checkpoint"]["id"].as_str().unwrap().to_string();

        std::fs::write(ws.join("app.txt"), "external-overwrite\n").unwrap();
        let (st_ee1, ee1) = authed("GET", &format!("/api/workspaces/external-edits?workspace_root={ws_enc}"), None).await;
        assert_eq!(st_ee1, StatusCode::OK);
        assert_eq!(ee1["edits"].as_array().unwrap().len(), 1);
        assert_eq!(ee1["edits"][0]["path"], "app.txt");

        let (st_ack, ack_res) = authed(
            "POST",
            "/api/workspaces/external-edits/ack",
            Some(json!({ "workspace_root": ws_str })),
        )
        .await;
        assert_eq!(st_ack, StatusCode::OK);
        assert_eq!(ack_res["acknowledged"], 1);

        let (st_diff, diff_res) = authed("GET", &format!("/api/workspaces/checkpoints/{cp_id}/diff"), None).await;
        assert_eq!(st_diff, StatusCode::OK);
        assert_eq!(diff_res["modified"], 1);

        let (st_rest, _) = authed(
            "POST",
            &format!("/api/workspaces/checkpoints/{cp_id}/restore"),
            Some(json!({})),
        )
        .await;
        assert_eq!(st_rest, StatusCode::OK);
        assert_eq!(std::fs::read_to_string(ws.join("app.txt")).unwrap(), "v2-runtime\n");
        let (_, ee_after_restore) = authed("GET", &format!("/api/workspaces/external-edits?workspace_root={ws_enc}"), None).await;
        assert!(ee_after_restore["edits"].as_array().unwrap().is_empty());

        let (st_cp_404, _) = authed("DELETE", "/api/workspaces/checkpoints/chk_missing", None).await;
        assert_eq!(st_cp_404, StatusCode::NOT_FOUND);
        let (st_cp_del, _) = authed("DELETE", &format!("/api/workspaces/checkpoints/{cp_id}"), None).await;
        assert_eq!(st_cp_del, StatusCode::OK);

        // F10: Git conflict scan & resolution
        std::fs::write(
            ws.join("merge_target.rs"),
            "fn a() {}\n<<<<<<< HEAD\nlet x = 1;\n=======\nlet x = 2;\n>>>>>>> feat\n",
        )
        .unwrap();
        let (st_gc, gc) = authed("GET", &format!("/api/workspaces/git/conflicts?workspace_root={ws_enc}"), None).await;
        assert_eq!(st_gc, StatusCode::OK);
        assert_eq!(gc["conflicts"].as_array().unwrap().len(), 1);
        let (st_trav, _) = authed(
            "POST",
            "/api/workspaces/git/resolve-conflict",
            Some(json!({ "workspace_root": ws_str, "path": "../escape.txt", "strategy": "current" })),
        )
        .await;
        assert_eq!(st_trav, StatusCode::BAD_REQUEST);
        let (st_res_c, res_c) = authed(
            "POST",
            "/api/workspaces/git/resolve-conflict",
            Some(json!({ "workspace_root": ws_str, "path": "merge_target.rs", "strategy": "incoming", "apply": true })),
        )
        .await;
        assert_eq!(st_res_c, StatusCode::OK);
        assert_eq!(res_c["remaining_conflicts"], 0);
        assert!(std::fs::read_to_string(ws.join("merge_target.rs")).unwrap().contains("let x = 2;"));

        // F15: Save workflow as skill + optional schedule + invalid cron rejection
        let (st_bad_sk, _) = authed(
            "POST",
            "/api/workflows/save-skill",
            Some(json!({ "name": "Bad Cron", "scope": "workspace", "workspace_root": ws_str, "create_schedule": true, "cron_expr": "bad cron" })),
        )
        .await;
        assert_eq!(st_bad_sk, StatusCode::BAD_REQUEST);

        let (st_sk, sk) = authed(
            "POST",
            "/api/workflows/save-skill",
            Some(json!({
                "name": "Nightly Audit",
                "description": "Audit repo cleanly",
                "scope": "workspace",
                "workspace_root": ws_str,
                "instructions": "Run diagnostics.",
                "create_schedule": true,
                "cron_expr": "0 * * * *"
            })),
        )
        .await;
        assert_eq!(st_sk, StatusCode::OK);
        assert!(Path::new(sk["path"].as_str().unwrap()).exists());
        let (st_list_sk, list_sk) = authed("GET", &format!("/api/skills?workspace_root={ws_enc}"), None).await;
        assert_eq!(st_list_sk, StatusCode::OK);
        assert!(list_sk["skills"].as_array().unwrap().iter().any(|s| s["name"] == "nightly-audit"));

        // F17: Non-git workspace worktree fail 400 + delete unknown worktree 404
        let (st_wt_bad, _) = authed(
            "POST",
            "/api/runs",
            Some(json!({
                "conversation_id": "conv_non_git",
                "workspace_root": ws_str,
                "bot_id": "bot_koordinator",
                "execution_mode": "execute",
                "permission_profile": "auto_approve",
                "provider_id": "openrouter",
                "model_id": "bad",
                "user_prompt": "hi",
                "isolate_worktree": true
            })),
        )
        .await;
        assert_eq!(st_wt_bad, StatusCode::BAD_REQUEST);
        let (st_wt_404, _) = authed("DELETE", "/api/workspaces/worktrees/wt_nope", None).await;
        assert_eq!(st_wt_404, StatusCode::NOT_FOUND);

        // F14: Unknown arena 404 & invalid winner 400
        let (st_ar_404, _) = authed(
            "POST",
            "/api/runs/compare/arena_missing/apply-winner",
            Some(json!({ "winner": "a" })),
        )
        .await;
        assert_eq!(st_ar_404, StatusCode::NOT_FOUND);
        let (st_ar_400, _) = authed(
            "POST",
            "/api/runs/compare/arena_missing/apply-winner",
            Some(json!({ "winner": "z" })),
        )
        .await;
        assert_eq!(st_ar_400, StatusCode::BAD_REQUEST);

        // F16: Analytics endpoint
        let (st_an_bad, _) = authed("GET", "/api/analytics?days=0", None).await;
        assert_eq!(st_an_bad, StatusCode::BAD_REQUEST);
        let (st_an, an) = authed("GET", "/api/analytics?days=7", None).await;
        assert_eq!(st_an, StatusCode::OK);
        assert!(an["summary"].is_object());

        // Harness 2.0 & Self-Improvement endpoints
        let (st_hsum, hsum) = authed("GET", "/api/harness/summary", None).await;
        assert_eq!(st_hsum, StatusCode::OK);
        assert!(hsum["hooks"].as_array().is_some_and(|a| a.len() >= 3));
        assert!(hsum["self_audit"].is_object());

        let (st_inst, inst_res) = authed(
            "POST",
            "/api/harness/instincts",
            Some(json!({
                "trigger_pattern": "cargo_check_rule",
                "lesson": "Run cargo check after modifying Rust structs",
                "confidence": 0.85
            })),
        )
        .await;
        assert_eq!(st_inst, StatusCode::OK);
        let inst_id = inst_res["instinct"]["id"].as_str().unwrap().to_string();

        let (st_prom, prom_res) = authed(
            "POST",
            &format!("/api/harness/instincts/{inst_id}/promote"),
            Some(json!({})),
        )
        .await;
        assert_eq!(st_prom, StatusCode::OK);
        assert!(std::path::Path::new(prom_res["skill_path"].as_str().unwrap()).is_file());

        let (st_aud, aud_res) = authed("POST", "/api/harness/self-audit", Some(json!({}))).await;
        assert_eq!(st_aud, StatusCode::OK);
        assert!(aud_res["audit"]["instinct_count"].as_u64().unwrap_or(0) >= 1);

        let (st_hook, hook_res) = authed(
            "POST",
            "/api/harness/hooks",
            Some(json!({
                "id": "hook_tool_search_deferred",
                "stage": "config",
                "name": "Deferred Tool Loading (Token Saver)",
                "tool_pattern": "tool_search",
                "action": "auto_check",
                "enabled": false
            })),
        )
        .await;
        assert_eq!(st_hook, StatusCode::OK);
        assert!(hook_res["hooks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|h| h["id"] == "hook_tool_search_deferred" && h["enabled"] == false));

        // Bot evolution proposal + apply
        let (st_bots, bots_res) = authed("GET", "/api/bots", None).await;
        assert_eq!(st_bots, StatusCode::OK);
        if let Some(first_bot_id) = bots_res["bots"][0]["id"].as_str() {
            let (st_ev, ev_res) = authed(
                "GET",
                &format!("/api/bots/{first_bot_id}/evolution-proposal"),
                None,
            )
            .await;
            assert_eq!(st_ev, StatusCode::OK);
            assert_eq!(ev_res["has_changes"], true);
            let (st_ev_app, _) = authed(
                "POST",
                &format!("/api/bots/{first_bot_id}/evolution-apply"),
                Some(json!({ "proposed_prompt": ev_res["proposed_prompt"] })),
            )
            .await;
            assert_eq!(st_ev_app, StatusCode::OK);
        }

        let (st_del_i, _) = authed("DELETE", &format!("/api/harness/instincts/{inst_id}"), None).await;
        assert_eq!(st_del_i, StatusCode::OK);

        // F18: Mock GitHub connector -> auto-linked MCP server forwarding Bearer auth
        let mock_app = Router::new()
            .route(
                "/user",
                ax_get(|h: HeaderMap| async move {
                    let ok = h
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|s| s.contains("ghp_auto_link_test"));
                    if ok {
                        (StatusCode::OK, Json(json!({ "login": "mock_octocat", "id": 1 })))
                    } else {
                        (StatusCode::UNAUTHORIZED, Json(json!({ "message": "bad" })))
                    }
                }),
            )
            .route(
                "/mcp",
                ax_post(|h: HeaderMap, Json(rpc): Json<Value>| async move {
                    let ok = h
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        == Some("Bearer ghp_auto_link_test");
                    if !ok {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "missing connector token" })));
                    }
                    let id = rpc.get("id").cloned().unwrap_or(json!(1));
                    let method = rpc["method"].as_str().unwrap_or("");
                    let res = match method {
                        "initialize" => json!({ "protocolVersion": "2024-11-05", "capabilities": {} }),
                        "tools/list" => json!({ "tools": [{ "name": "gh_ping", "description": "ping", "inputSchema": { "type": "object" } }] }),
                        _ => json!({}),
                    };
                    (StatusCode::OK, Json(json!({ "jsonrpc": "2.0", "id": id, "result": res })))
                }),
            );
        let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_addr = mock_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(mock_listener, mock_app).await;
        });

        let (st_gh, _) = authed(
            "POST",
            "/api/connectors/github/connect",
            Some(json!({ "token": "ghp_auto_link_test", "api_base": format!("http://{mock_addr}") })),
        )
        .await;
        assert_eq!(st_gh, StatusCode::OK);

        let (st_conns, conns) = authed("GET", "/api/connectors", None).await;
        assert_eq!(st_conns, StatusCode::OK);
        assert_eq!(conns["connectors"][0]["linked_mcp_preset"], "github-mcp");

        let (st_presets, presets) = authed("GET", "/api/connectors/presets", None).await;
        assert_eq!(st_presets, StatusCode::OK);
        let gh_preset = presets["presets"].as_array().unwrap().iter().find(|p| p["id"] == "github-mcp").unwrap();
        assert_eq!(gh_preset["provider_id"], "github");
        assert_eq!(gh_preset["connected"], true);
        assert_eq!(gh_preset["suggested_secret_id"], "conn_github");

        let (st_mcp_404, _) = authed("POST", "/api/mcp/presets/does-not-exist/install", Some(json!({}))).await;
        assert_eq!(st_mcp_404, StatusCode::NOT_FOUND);

        let (st_mcp_add, mcp_add) = authed(
            "POST",
            "/api/mcp/servers",
            Some(json!({
                "name": "GitHub Custom MCP",
                "transport": "streamable_http",
                "command_or_url": format!("http://{mock_addr}/mcp"),
                "auto_link_connector": true
            })),
        )
        .await;
        assert_eq!(st_mcp_add, StatusCode::OK);
        assert_eq!(mcp_add["secret_id"], "conn_github");
        assert_eq!(mcp_add["connected"], true);
        assert_eq!(mcp_add["tools_count"], 1);

        // F19: Region snip capture bounds + Windows dimensions
        let (st_cap_bad, _) = authed(
            "POST",
            "/api/computer/capture",
            Some(json!({ "region": { "x": 0, "y": 0, "width": 0, "height": 50 } })),
        )
        .await;
        assert_eq!(st_cap_bad, StatusCode::BAD_REQUEST);
        #[cfg(windows)]
        {
            let (st_cap_ok, cap_ok) = authed(
                "POST",
                "/api/computer/capture",
                Some(json!({ "region": { "x": 0, "y": 0, "width": 64, "height": 48 } })),
            )
            .await;
            assert_eq!(st_cap_ok, StatusCode::OK);
            assert_eq!(cap_ok["width"], 64);
            assert_eq!(cap_ok["height"], 48);
        }

        // F20: Offline voice TTS + STT over HTTP
        let (st_tts, tts_res) = authed("POST", "/api/voice/tts", Some(json!({ "text": "Testing hands free" }))).await;
        assert_eq!(st_tts, StatusCode::OK);
        assert_eq!(tts_res["ok"], true);
        let data_url = tts_res["data_url"].as_str().unwrap().to_string();
        let (st_stt, stt_res) = authed(
            "POST",
            "/api/voice/transcribe",
            Some(json!({ "audio_base64": data_url, "format": "wav" })),
        )
        .await;
        assert_eq!(st_stt, StatusCode::OK);
        assert_eq!(stt_res["ok"], true);
        assert!(!stt_res["text"].as_str().unwrap().is_empty());

        // F9: Real WS /api/terminal/ws over ephemeral TCP server (401 on bad token, cmd echo, no token leak)
        let rt_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let rt_addr = rt_listener.local_addr().unwrap();
        let app_srv = app.clone();
        tokio::spawn(async move {
            let _ = axum::serve(rt_listener, app_srv).await;
        });

        let unauth_resp = reqwest::get(format!("http://{rt_addr}/api/terminal/ws?token=wrong")).await.unwrap();
        assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);
        let unauth_ws = tokio_tungstenite::connect_async(format!("ws://{rt_addr}/api/terminal/ws?token=wrong"))
            .await
            .unwrap_err();
        match unauth_ws {
            tokio_tungstenite::tungstenite::Error::Http(resp) => {
                assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
            }
            other => panic!("Expected HTTP 401 rejection on bad WS auth, got: {other:?}"),
        }

        let ws_url = format!(
            "ws://{rt_addr}/api/terminal/ws?token=test_m2_m4_secret_token&shell=cmd&workspace_root={ws_enc}"
        );
        let (mut ws, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "input", "data": "echo TERMINAL_WS_OK\r\n" }).to_string(),
        ))
        .await
        .unwrap();
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "input", "data": "echo %GEMINI_BOTS_RUNTIME_TOKEN%\r\n" }).to_string(),
        ))
        .await
        .unwrap();
        ws.send(tokio_tungstenite::tungstenite::Message::Text(
            json!({ "type": "input", "data": "exit\r\n" }).to_string(),
        ))
        .await
        .unwrap();

        let mut combined_out = String::new();
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while let Some(Ok(msg)) = ws.next().await {
                if let tokio_tungstenite::tungstenite::Message::Text(txt) = msg {
                    if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                        if v["type"] == "output" {
                            combined_out.push_str(v["data"].as_str().unwrap_or(""));
                        } else if v["type"] == "exit" {
                            break;
                        }
                    }
                }
            }
        })
        .await;
        assert!(combined_out.contains("TERMINAL_WS_OK"), "got output: {combined_out}");
        assert!(!combined_out.contains("test_m2_m4_secret_token"), "child shell leaked runtime token!");
    }

    #[tokio::test]
    async fn v105_workspace_removal_chrome_ext_and_screen_guide_roundtrip() {
        let _clip_guard = crate::computer_use::CLIPBOARD_TEST_LOCK.lock().await;
        let dir = tempdir().unwrap();
        let mut st = test_app_state(dir.path());
        st.auth_token = Some("tok_v105".into());
        let app = build_router(st);

        let authed = |method: &str, uri: &str, body: Option<Value>| {
            let app = app.clone();
            let method = method.to_string();
            let uri = uri.to_string();
            async move {
                let builder = Request::builder()
                    .method(method.as_str())
                    .uri(&uri)
                    .header("authorization", "Bearer tok_v105")
                    .header("content-type", "application/json");
                let req = if let Some(b) = body {
                    builder.body(Body::from(b.to_string())).unwrap()
                } else {
                    builder.body(Body::empty()).unwrap()
                };
                let resp = app.oneshot(req).await.unwrap();
                let status = resp.status();
                let bytes = resp.into_body().collect().await.unwrap().to_bytes();
                let parsed: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                (status, parsed)
            }
        };

        // 1. Workspace selection + delete removes ONLY SQLite record, never touching disk folder
        let ws_folder = dir.path().join("sample_project");
        std::fs::create_dir_all(&ws_folder).unwrap();
        std::fs::write(ws_folder.join("README.md"), "# keep me safe").unwrap();
        let (st_add, _) = authed(
            "POST",
            "/api/workspaces",
            Some(json!({ "root_path": ws_folder.to_string_lossy().to_string() })),
        )
        .await;
        assert_eq!(st_add, StatusCode::OK);
        let (st_list, list_res) = authed("GET", "/api/workspaces", None).await;
        assert_eq!(st_list, StatusCode::OK);
        let ws_id = list_res["workspaces"][0]["id"].as_str().unwrap().to_string();

        let (st_del, del_res) =
            authed("DELETE", &format!("/api/workspaces/{ws_id}"), None).await;
        assert_eq!(st_del, StatusCode::OK);
        assert_eq!(del_res["removed"], true);
        assert_eq!(del_res["disk_deleted"], false);
        assert!(ws_folder.join("README.md").exists());

        let (_, after_list) = authed("GET", "/api/workspaces", None).await;
        assert_eq!(after_list["workspaces"].as_array().unwrap().len(), 0);

        // 2. Chrome Inspector Extension status, extraction & unauthenticated poll rejection
        let (st_ext, ext_res) = authed("GET", "/api/chrome-extension/status", None).await;
        assert_eq!(st_ext, StatusCode::OK);
        assert_eq!(ext_res["installed"], true);
        let ext_dir = PathBuf::from(ext_res["extension_dir"].as_str().unwrap());
        assert!(ext_dir.join("manifest.json").exists());
        assert!(ext_dir.join("background.js").exists());
        assert!(ext_dir.join("bridge_config.json").exists());

        let unauth_poll = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/api/chrome-extension/poll")
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth_poll.status(), StatusCode::UNAUTHORIZED);

        // 3. Screen Guide POST / GET / DELETE roundtrip
        let (st_gset, _) = authed(
            "POST",
            "/api/screen/guide",
            Some(json!({
                "id": "g_test",
                "active": true,
                "title": "Test Guide",
                "current_step": 0,
                "steps": [{ "title": "Click A", "instruction": "Click the A button" }]
            })),
        )
        .await;
        assert_eq!(st_gset, StatusCode::OK);
        let (st_gget, gget_res) = authed("GET", "/api/screen/guide", None).await;
        assert_eq!(st_gget, StatusCode::OK);
        assert_eq!(gget_res["guide"]["title"], "Test Guide");
        let (st_gdel, _) = authed("DELETE", "/api/screen/guide", None).await;
        assert_eq!(st_gdel, StatusCode::OK);

        // 4. Phase 2 Agent IDE routes: Workspace Artifacts, Knowledge + AGENTS.md Distill, Workflow, Media Inspect, CI Watch, Mission Control
        let (st_art_c, art_c) = authed(
            "POST",
            "/api/workspace-artifacts",
            Some(json!({
                "workspace_root": ws_folder.to_string_lossy().to_string(),
                "conversation_id": "conv_p2",
                "artifact_type": "plan",
                "title": "Phase 2 Plan",
                "summary": "Verify all endpoints",
                "content_md": "# Plan\n- Step 1",
                "request_feedback": true
            })),
        )
        .await;
        assert_eq!(st_art_c, StatusCode::OK);
        let art_id = art_c["artifact"]["id"].as_str().unwrap().to_string();

        let (st_art_r, art_r) = authed(
            "POST",
            &format!("/api/workspace-artifacts/{art_id}/review"),
            Some(json!({ "decision": "approve", "note": "Looks great" })),
        )
        .await;
        assert_eq!(st_art_r, StatusCode::OK);
        assert_eq!(art_r["artifact"]["status"], "approved");

        let (st_kn_s, kn_s) = authed(
            "POST",
            "/api/knowledge",
            Some(json!({
                "workspace_root": ws_folder.to_string_lossy().to_string(),
                "category": "convention",
                "title": "Use Strict Types",
                "content": "Always keep TypeScript strict mode enabled.",
                "tags": ["ts"]
            })),
        )
        .await;
        assert_eq!(st_kn_s, StatusCode::OK);
        assert!(kn_s["item"]["id"].as_str().is_some());

        let (st_dist, dist_res) = authed(
            "POST",
            "/api/knowledge/distill",
            Some(json!({ "workspace_root": ws_folder.to_string_lossy().to_string() })),
        )
        .await;
        assert_eq!(st_dist, StatusCode::OK);
        assert_eq!(dist_res["entries_written"], 1);
        assert!(ws_folder.join("AGENTS.md").exists());

        let (st_ciw, ciw_res) = authed(
            "POST",
            "/api/ci/watch",
            Some(json!({
                "workspace_root": ws_folder.to_string_lossy().to_string(),
                "action": "diagnose_and_plan_fix",
                "raw_log": "error: build failed\nREADME.md:1"
            })),
        )
        .await;
        assert_eq!(st_ciw, StatusCode::OK);
        assert_eq!(ciw_res["session"]["status"], "needs_fix");

        let (st_mc, mc_res) = authed(
            "GET",
            &format!(
                "/api/mission-control?workspace_root={}",
                ws_folder.to_string_lossy().to_string().replace('\\', "/")
            ),
            None,
        )
        .await;
        assert_eq!(st_mc, StatusCode::OK);
        assert!(mc_res["counts"]["artifacts"].as_u64().unwrap() >= 1);
        assert!(mc_res["counts"]["knowledge"].as_u64().unwrap() >= 1);
        assert!(mc_res["counts"]["ci_watches"].as_u64().unwrap() >= 1);
    }

    #[tokio::test]
    async fn browser_contract_tabs_wildcard_ext_status_and_cloud_price_label() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());
        let nonce = { state.scope_nonce.lock().unwrap().clone() };

        let authed = |method: &str, uri: &str, body_opt: Option<Value>| {
            let app = app.clone();
            let nonce = nonce.clone();
            let m = method.to_string();
            let u = uri.to_string();
            async move {
                let mut builder = Request::builder()
                    .method(m.as_str())
                    .uri(u.as_str())
                    .header("x-gemini-bots-nonce", &nonce);
                let body = if let Some(v) = body_opt {
                    builder = builder.header("content-type", "application/json");
                    Body::from(v.to_string())
                } else {
                    Body::empty()
                };
                let resp = app.oneshot(builder.body(body).unwrap()).await.unwrap();
                let st = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                    .await
                    .unwrap();
                let json_val: Value = serde_json::from_slice(&bytes).unwrap_or(json!({}));
                (st, json_val)
            }
        };

        // (a) GET /api/browser/tabs returns empty array when no session is open
        let (st_tabs, tabs_res) = authed("GET", "/api/browser/tabs", None).await;
        assert_eq!(st_tabs, StatusCode::OK);
        assert_eq!(tabs_res["ok"], true);
        assert_eq!(tabs_res["tabs"], json!([]));

        // (b) POST /api/browser/run with allowed_origins: ["*"] must not fail URL validation on "*"
        let (st_wild, wild_res) = authed(
            "POST",
            "/api/browser/run",
            Some(json!({
                "context_id": "ctx_wild",
                "allowed_origins": ["*"],
                "steps": [{ "action": "click", "selector": "button#pay-now", "url": "https://paypal.com/checkout" }],
                "artifact_dir": dir.path().join("art_wild").to_string_lossy(),
                "confirmed": false
            })),
        )
        .await;
        // Blocked by dangerous external click classifier (not URL parser error on "*")
        assert_eq!(st_wild, StatusCode::FORBIDDEN);
        assert!(
            !wild_res["error"]
                .as_str()
                .unwrap_or("")
                .to_ascii_lowercase()
                .contains("wildcard")
                && !wild_res["error"]
                    .as_str()
                    .unwrap_or("")
                    .contains("'*'")
        );

        // (c) Consecutive GET /api/chrome-extension/status calls must NOT rewrite bridge_config.json
        let (st_ext1, ext1) = authed("GET", "/api/chrome-extension/status", None).await;
        assert_eq!(st_ext1, StatusCode::OK);
        let cfg_path = PathBuf::from(ext1["extension_dir"].as_str().unwrap()).join("bridge_config.json");
        let cfg1: Value = serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        let (st_ext2, _) = authed("GET", "/api/chrome-extension/status", None).await;
        assert_eq!(st_ext2, StatusCode::OK);
        let cfg2: Value = serde_json::from_str(&std::fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(cfg1["updated_at"], cfg2["updated_at"]);

        // (d) GET /api/cloud/account returns "Free", never "Tekin"
        let (st_acc, acc_res) = authed("GET", "/api/cloud/account", None).await;
        assert_eq!(st_acc, StatusCode::OK);
        assert_eq!(acc_res["price_label"], "Free");
        let acc_raw = acc_res.to_string();
        assert!(!acc_raw.contains("Tekin"), "Cloud account response leaked Uzbek 'Tekin': {acc_raw}");
    }

    #[tokio::test]
    async fn skydive_live_frame_voice_onset_and_qr_lan_claim_endpoints_work() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        // 1. Skydive live start / stop / voice onset / live-frame
        let (st_start, start_res) = json_req(&app, "POST", "/api/computer/skydive/start", None).await;
        assert_eq!(st_start, StatusCode::OK);
        assert_eq!(start_res["ok"], true);
        assert_eq!(start_res["skydive"]["skydive_live"], true);

        let (st_voice, voice_res) = json_req(&app, "POST", "/api/computer/voice-onset", Some(json!({ "hold_ms": 1100 }))).await;
        assert_eq!(st_voice, StatusCode::OK);
        assert_eq!(voice_res["skydive"]["voice_hold_active"], true);

        let (st_lf, lf_res) = json_req(&app, "GET", "/api/computer/live-frame", None).await;
        if cfg!(windows) {
            assert_eq!(st_lf, StatusCode::OK);
            assert_eq!(lf_res["ok"], true);
            assert!(lf_res["data_url"].as_str().unwrap_or("").starts_with("data:image/jpeg;base64,"));
            if let Some(seq) = lf_res["frame_seq"].as_u64() {
                let (st_dedupe, dedupe_res) = json_req(
                    &app,
                    "GET",
                    &format!("/api/computer/live-frame?include_image=1&since_seq={seq}"),
                    None,
                )
                .await;
                assert_eq!(st_dedupe, StatusCode::OK);
                assert_eq!(dedupe_res["changed"], false);
                assert!(dedupe_res["data_url"].is_null());
            }
        }
        let (st_act, act_res) = json_req(&app, "GET", "/api/computer/active-status", None).await;
        assert_eq!(st_act, StatusCode::OK);
        assert_eq!(act_res["ok"], true);

        let (st_stop, stop_res) = json_req(&app, "POST", "/api/computer/skydive/stop", None).await;
        assert_eq!(st_stop, StatusCode::OK);
        assert_eq!(stop_res["skydive"]["skydive_live"], false);

        // 1b. New caption, annotations (canonical + alias), steer, and permissions endpoints
        let (st_cap, cap_res) = json_req(
            &app,
            "POST",
            "/api/computer/caption",
            Some(json!({ "text": "Checking window", "duration_ms": 1500, "tone": "action" })),
        )
        .await;
        assert_eq!(st_cap, StatusCode::OK);
        assert_eq!(cap_res["caption"]["duration_ms"], 3000);
        assert_eq!(cap_res["caption"]["tone"], "action");

        let (st_ann, ann_res) = json_req(
            &app,
            "POST",
            "/api/computer/annotations",
            Some(json!({
                "annotations": [
                    { "shape": "arrow", "x": 10, "y": 20, "to_x": 100, "to_y": 80, "width": 10, "height": 10, "label": "Look" }
                ]
            })),
        )
        .await;
        assert_eq!(st_ann, StatusCode::OK);
        assert_eq!(ann_res["annotations"][0]["kind"], "arrow");
        assert_eq!(ann_res["annotations"][0]["shape"], "arrow");
        assert_eq!(ann_res["annotations"][0]["x2"], 100);
        assert_eq!(ann_res["annotations"][0]["to_x"], 100);

        let (st_del_ann, _) = json_req(&app, "DELETE", "/api/computer/annotations", None).await;
        assert_eq!(st_del_ann, StatusCode::OK);
        assert_eq!(state.runs.desktop.overlay_state().annotations.len(), 0);

        let (st_steer, steer_res) = json_req(
            &app,
            "POST",
            "/api/computer/steer",
            Some(json!({ "message": "Switch to Chrome", "source": "voice" })),
        )
        .await;
        assert_eq!(st_steer, StatusCode::OK);
        assert_eq!(steer_res["steer_pending"], true);
        assert_eq!(steer_res["instruction"]["source"], "voice");
        assert_eq!(state.runs.desktop.drain_pending_steers().len(), 1);

        let (st_perm, perm_res) = json_req(&app, "GET", "/api/computer/permissions", None).await;
        assert_eq!(st_perm, StatusCode::OK);
        assert_eq!(perm_res["ok"], true);
        assert_eq!(perm_res["microphone"]["settings_uri"], "ms-settings:privacy-microphone");
        assert!(perm_res["elevation"].is_object());
        assert!(perm_res["screen_capture"].is_object());

        // 2. QR Session + real TCP LAN Mesh server /v1/lan/qr-claim + /v1/lan/desktop-command
        let (st_qr, qr_res) = json_req(&app, "GET", "/api/phone/qr-session", None).await;
        assert_eq!(st_qr, StatusCode::OK);
        let uri = qr_res["qr_uri"].as_str().unwrap();
        assert!(uri.starts_with("gminis://pair?"));
        let otk = uri.split("otk=").nth(1).unwrap().split('&').next().unwrap();

        let lan_router = crate::device_mesh_sync::build_desktop_lan_router(
            state.db.clone(),
            state.runs.clone(),
            state.runs.phone_bridge.clone(),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let lan_addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                lan_router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .await;
        });

        let client = reqwest::Client::new();
        let base = format!("http://{lan_addr}");
        let ping_res: Value = client.get(format!("{base}/v1/lan/ping")).send().await.unwrap().json().await.unwrap();
        assert_eq!(ping_res["ok"], true);

        let bad_claim = client
            .post(format!("{base}/v1/lan/qr-claim"))
            .json(&json!({ "otk": "bad_token", "phone_id": "android_1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_claim.status(), reqwest::StatusCode::FORBIDDEN);

        let claim_resp = client
            .post(format!("{base}/v1/lan/qr-claim"))
            .json(&json!({
                "otk": otk,
                "phone_id": "android_lan_1",
                "model": "Pixel 9",
                "phone_token": "gmbp_test_tok",
                "battery_pct": 85
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(claim_resp.status(), reqwest::StatusCode::OK);
        let claim_json: Value = claim_resp.json().await.unwrap();
        let lan_tok = claim_json["desktop_lan_token"].as_str().unwrap().to_string();

        // Unauthorized command rejected
        let unauth_cmd = client
            .post(format!("{base}/v1/lan/desktop-command"))
            .json(&json!({ "command_type": "desktop_status" }))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_cmd.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Authorized status & live screenshot command succeeds
        let ok_status: Value = client
            .post(format!("{base}/v1/lan/desktop-command"))
            .bearer_auth(&lan_tok)
            .json(&json!({ "command_type": "desktop_status" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ok_status["ok"], true);

        let (st_forget, forget_res) = json_req(&app, "POST", "/api/phone/devices/forget", Some(json!({ "device_id": "android_lan_1" }))).await;
        assert_eq!(st_forget, StatusCode::OK);
        assert_eq!(forget_res["deleted"], 1);
        server_task.abort();
    }

    #[tokio::test]
    async fn skydive_reflex_live_capabilities_engine_schema_and_proxy_security_work() {
        let dir = tempdir().unwrap();
        let st = test_app_state(dir.path());
        let db = st.db.clone();
        let runs = st.runs.clone();
        let app = build_router(st);

        // 1. /api/computer/reflex: deterministic match & non-match
        let (st_hit, hit_res) = json_req(
            &app,
            "POST",
            "/api/computer/reflex",
            Some(json!({ "command": "stop scrolling" })),
        )
        .await;
        assert_eq!(st_hit, StatusCode::OK);
        assert_eq!(hit_res["ok"], true);
        assert_eq!(hit_res["matched"], true);
        assert_eq!(hit_res["gear"], "reflex");

        let (st_miss, miss_res) = json_req(
            &app,
            "POST",
            "/api/computer/reflex",
            Some(json!({ "command": "open chrome and search weather" })),
        )
        .await;
        assert_eq!(st_miss, StatusCode::OK);
        assert_eq!(miss_res["matched"], false);

        // 2. /api/skydive/live-capabilities
        let (st_cap, cap_res) = json_req(&app, "GET", "/api/skydive/live-capabilities", None).await;
        assert_eq!(st_cap, StatusCode::OK);
        assert_eq!(cap_res["supported"], true);
        assert_eq!(cap_res["transport"], "bidi_ws");

        // 3. coding_tool_definitions_full exposes batch, glide props, ref_id & phone_notifications/list_devices
        let tools = RunManager::coding_tool_definitions_full(true);
        let cu = tools.iter().find(|t| t.name == "computer_use").unwrap();
        let cu_enums = cu.parameters["properties"]["action"]["enum"].as_array().unwrap();
        assert!(cu_enums.iter().any(|v| v == "batch"));
        assert!(cu.parameters["properties"].get("direction").is_some());
        assert!(cu.parameters["properties"].get("ref_id").is_some());
        assert!(tools.iter().any(|t| t.name == "phone_notifications"));
        assert!(tools.iter().any(|t| t.name == "phone_list_devices"));

        // 4. phone_list_devices classified as WorkspaceRead (no approval block under AskEveryTime)
        {
            let now = Utc::now().to_rfc3339();
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO conversations(id, title, created_at, updated_at) VALUES ('conv_phone_test', 'Phone Test', ?1, ?1)",
                params![now],
            ).unwrap();
            conn.execute(
                "INSERT INTO runs(id, conversation_id, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_steps, status, started_at)
                 VALUES ('run_phone_read_test', 'conv_phone_test', 'none', 1, 'execute', 'ask_every_time', 'gemini_studio', 'gemini-4-kripton', 'list connected phones', 'ok', 10, 'running', ?1)",
                params![now],
            ).unwrap();
        }
        let (_tx, rx) = tokio::sync::watch::channel(false);
        let (_out, appr) = runs
            .execute_tool_call_gated(
                "run_phone_read_test",
                "Gemini",
                "list connected phones",
                dir.path(),
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AskEveryTime,
                "nonce-phone",
                "phone_list_devices",
                &json!({}),
                rx,
            )
            .await
            .unwrap();
        assert!(appr.is_none());

        // 5. LAN proxy path allowlist & rejection
        assert!(crate::device_mesh_sync::is_allowed_lan_proxy_path("/api/computer/state"));
        assert!(crate::device_mesh_sync::is_allowed_lan_proxy_path("/api/workspaces?q=1"));
        assert!(!crate::device_mesh_sync::is_allowed_lan_proxy_path("/api/providers"));
        assert!(!crate::device_mesh_sync::is_allowed_lan_proxy_path("/api/computer/../providers"));
        assert!(!crate::device_mesh_sync::is_allowed_lan_proxy_path("https://evil.test/api/computer/state"));
    }

    #[tokio::test]
    async fn decide_approval_always_allow_caches_ordinary_tools_but_never_release_or_secret() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::write(ws.join(".env"), "KEY=placeholder\n").unwrap();

        {
            let now = Utc::now().to_rfc3339();
            let conn = state.db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO conversations(id, title, created_at, updated_at) VALUES ('conv_aa', 'AA', ?1, ?1)",
                params![now],
            ).unwrap();
            conn.execute(
                "INSERT INTO runs(id, conversation_id, workspace_root, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_steps, status, started_at)
                 VALUES ('r_aa', 'conv_aa', ?1, 'bot_builder', 1, 'execute', 'ask_every_time', 'gemini_studio', 'gemini-4-neon', 'g', 's', 5, 'running', ?2)",
                params![ws.to_string_lossy().to_string(), now],
            ).unwrap();
        }
        let nonce = state.runs.scope_nonce_for_conv("conv_aa", "test_nonce");
        let (_tx, rx) = tokio::sync::watch::channel(false);

        // Ordinary command -> always_allow caches terminal_exec:git:status
        let (_o1, appr1) = state
            .runs
            .execute_tool_call_gated(
                "r_aa",
                "Builder",
                "status",
                &ws,
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AskEveryTime,
                &nonce,
                "terminal_exec",
                &json!({ "executable": "git", "args": ["status"] }),
                rx.clone(),
            )
            .await
            .unwrap();
        let appr1 = appr1.unwrap();
        let (wtx1, _wrx1) = tokio::sync::oneshot::channel::<bool>();
        state.runs.approval_waiters.lock().unwrap().insert(
            appr1.id.clone(),
            crate::engine::ApprovalWaiter {
                run_id: "r_aa".into(),
                tool_call_id: appr1.tool_call_id.clone(),
                tx: wtx1,
            },
        );
        let (st1, _) = json_req(
            &app,
            "POST",
            &format!("/api/approvals/{}", appr1.id),
            Some(json!({
                "approve": true,
                "approval_hash": appr1.approval_hash,
                "workspace_root": ws.to_string_lossy(),
                "decision_scope": "always_allow"
            })),
        )
        .await;
        assert_eq!(st1, StatusCode::OK);
        assert!(state.runs.is_session_allowlisted(&nonce, "terminal_exec:git:status"));

        // External release command -> always_allow MUST NOT cache
        let (_o2, appr2) = state
            .runs
            .execute_tool_call_gated(
                "r_aa",
                "Builder",
                "publish",
                &ws,
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AskEveryTime,
                &nonce,
                "terminal_exec",
                &json!({ "executable": "npm", "args": ["publish"] }),
                rx.clone(),
            )
            .await
            .unwrap();
        let appr2 = appr2.unwrap();
        let (wtx2, _wrx2) = tokio::sync::oneshot::channel::<bool>();
        state.runs.approval_waiters.lock().unwrap().insert(
            appr2.id.clone(),
            crate::engine::ApprovalWaiter {
                run_id: "r_aa".into(),
                tool_call_id: appr2.tool_call_id.clone(),
                tx: wtx2,
            },
        );
        let (st2, _) = json_req(
            &app,
            "POST",
            &format!("/api/approvals/{}", appr2.id),
            Some(json!({
                "approve": true,
                "approval_hash": appr2.approval_hash,
                "workspace_root": ws.to_string_lossy(),
                "decision_scope": "always_allow"
            })),
        )
        .await;
        assert_eq!(st2, StatusCode::OK);
        assert!(!state.runs.is_session_allowlisted(&nonce, "terminal_exec:npm:publish"));

        // Secret file read -> always_allow MUST NOT cache
        let (_o3, appr3) = state
            .runs
            .execute_tool_call_gated(
                "r_aa",
                "Builder",
                "read env",
                &ws,
                &crate::models::ExecutionMode::Execute,
                &crate::models::PermissionProfile::AskEveryTime,
                &nonce,
                "read_file",
                &json!({ "path": ".env" }),
                rx,
            )
            .await
            .unwrap();
        let appr3 = appr3.unwrap();
        let (wtx3, _wrx3) = tokio::sync::oneshot::channel::<bool>();
        state.runs.approval_waiters.lock().unwrap().insert(
            appr3.id.clone(),
            crate::engine::ApprovalWaiter {
                run_id: "r_aa".into(),
                tool_call_id: appr3.tool_call_id.clone(),
                tx: wtx3,
            },
        );
        let (st3, _) = json_req(
            &app,
            "POST",
            &format!("/api/approvals/{}", appr3.id),
            Some(json!({
                "approve": true,
                "approval_hash": appr3.approval_hash,
                "workspace_root": ws.to_string_lossy(),
                "decision_scope": "always_allow"
            })),
        )
        .await;
        assert_eq!(st3, StatusCode::OK);
        assert!(!state.runs.is_session_allowlisted(&nonce, "read_file:.env"));
    }

    #[tokio::test]
    async fn v17_diagnostics_traces_idempotency_semver_and_bot_scoped_chrome_eviction() {
        let dir = tempdir().unwrap();
        let state = test_app_state(dir.path());
        let app = build_router(state.clone());

        // 1. Semver trim handles both v and V
        assert_eq!(parse_semver_tuple("V1.7.0"), (1, 7, 0));
        assert_eq!(parse_semver_tuple("v1.7.0-beta.1"), (1, 7, 0));

        // 2. Record real trace + optional deepdive.jsonl tail + verify GET /api/diagnostics/traces & export
        crate::db::record_request_trace(
            &state.db,
            &crate::db::RequestTraceInput {
                trace_id: "trace_v17_1".into(),
                component: "chat".into(),
                requested_model: Some("gemini-4-neon".into()),
                effective_model_id: Some("gemini-4-neon".into()),
                resolved_provider: Some("gemini_cloud".into()),
                resolved_model: Some("gemini-4-neon".into()),
                context_build_ms: 8,
                provider_ttft_ms: 210,
                total_ms: 640,
                status: "completed".into(),
                spans_json: json!([{ "stage": "provider_ttft", "ms": 210 }]).to_string(),
                ..Default::default()
            },
        )
        .unwrap();
        let logs_dir = dir.path().join("logs");
        std::fs::create_dir_all(&logs_dir).unwrap();
        std::fs::write(
            logs_dir.join("deepdive.jsonl"),
            "{\"trace_id\":\"dd_1\",\"stage\":\"stt\",\"duration_ms\":244,\"token\":\"sk-secret-1234567890abcdef\"}\n",
        )
        .unwrap();

        let (st_tr, tr_body) = json_req(
            &app,
            "GET",
            "/api/diagnostics/traces?trace_id=trace_v17_1&min_ms=500&limit=10",
            None,
        )
        .await;
        assert_eq!(st_tr, StatusCode::OK);
        assert_eq!(tr_body["traces"].as_array().unwrap().len(), 1);
        assert_eq!(tr_body["traces"][0]["trace_id"], "trace_v17_1");

        let (st_tr_all, tr_all) = json_req(&app, "GET", "/api/diagnostics/traces?limit=10", None).await;
        assert_eq!(st_tr_all, StatusCode::OK);
        assert_eq!(tr_all["deepdive_events"].as_array().unwrap().len(), 1);

        let (st_exp, exp_body) = json_req(&app, "GET", "/api/diagnostics/export", None).await;
        assert_eq!(st_exp, StatusCode::OK);
        let exp_json: Value = serde_json::from_str(exp_body["diagnostics_json"].as_str().unwrap()).unwrap();
        assert!(exp_json.get("recent_metrics").is_some());
        assert!(exp_json.get("recent_traces").is_some());
        assert!(exp_json.get("recent_errors").is_some());
        assert!(exp_json.get("deepdive_timings").is_some());
        assert!(exp_json.get("chrome_state").is_some());
        assert!(exp_json.get("voice_state").is_some());
        assert!(exp_json.get("runtime_log_tail").is_some());

        // 3. Per-(bot_id, profile_id) session cache eviction on PUT ask/deny + desired/effective/status
        let prof_dir = dir.path().join("det_chrome_v17");
        std::fs::create_dir_all(&prof_dir).unwrap();
        let now = Utc::now().to_rfc3339();
        {
            let conn = state.db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO browser_profiles(id, name, kind, user_data_dir, browser_family, is_detected, created_at, updated_at)
                 VALUES ('prof_v17_evict', 'ChromeV17', 'chrome', ?1, 'chrome', 1, ?2, ?2)",
                params![prof_dir.to_string_lossy().to_string(), now],
            )
            .unwrap();
        }
        state
            .runs
            .browser_cdp
            .allow_profile_for_bot_session("bot_koordinator", "prof_v17_evict");
        state
            .runs
            .browser_cdp
            .allow_profile_for_bot_session("direct_model", "prof_v17_evict");
        // PUT via slug 'gemini' must canonicalize to 'bot_koordinator' and immediately evict it without touching direct_model
        let (st_ask, ask_body) = json_req(
            &app,
            "PUT",
            "/api/bots/gemini/browser-permissions",
            Some(json!({ "profile_id": "prof_v17_evict", "permission": "ask" })),
        )
        .await;
        assert_eq!(st_ask, StatusCode::OK, "PUT permission failed: {ask_body}");
        assert_eq!(ask_body["permission"]["bot_id"], "bot_koordinator");
        assert_eq!(ask_body["desired"], "ask");
        assert_eq!(ask_body["effective"], "ask");
        assert_eq!(ask_body["status"], "pending");
        assert!(!state
            .runs
            .browser_cdp
            .is_profile_session_allowed_for_bot("bot_koordinator", "prof_v17_evict"));
        assert!(state
            .runs
            .browser_cdp
            .is_profile_session_allowed_for_bot("direct_model", "prof_v17_evict"));

        // 4. POST /api/runs deduplication via idempotency_key
        {
            let conn = state.db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO conversations(id, title, bot_id, bot_version, created_at, updated_at)
                 VALUES ('conv_idem_1', 'Idem', 'direct_model', 1, ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO runs(id, conversation_id, bot_id, bot_version, execution_mode, permission_profile, provider_id, model_id, goal, success_criteria, max_steps, status, idempotency_key, started_at)
                 VALUES ('run_idem_existing', 'conv_idem_1', 'direct_model', 1, 'execute', 'auto_approve', 'openai', 'gpt-4o', 'hi', 'ok', 4, 'running', 'idem_key_abc123', ?1)",
                params![now],
            )
            .unwrap();
        }
        let (st_idem, idem_body) = json_req(
            &app,
            "POST",
            "/api/runs",
            Some(json!({
                "conversation_id": "conv_idem_1",
                "bot_id": "direct_model",
                "execution_mode": "execute",
                "permission_profile": "auto_approve",
                "provider_id": "openai",
                "model_id": "gpt-4o",
                "user_prompt": "hi",
                "idempotency_key": "idem_key_abc123"
            })),
        )
        .await;
        assert_eq!(st_idem, StatusCode::OK);
        assert_eq!(idem_body["run_id"], "run_idem_existing");
        assert_eq!(idem_body["deduplicated"], true);
    }
}
