use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExecutionMode {
    PlanOnly,
    Execute,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PermissionProfile {
    AskEveryTime,
    AutoApprove,
    FullAccess,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Queued,
    Running,
    WaitingApproval,
    WaitingHandover,
    WaitingChoice,
    Retrying,
    Completed,
    Failed,
    Canceled,
    Interrupted,
}

impl RunStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            RunStatus::Queued => "queued",
            RunStatus::Running => "running",
            RunStatus::WaitingApproval => "waiting_approval",
            RunStatus::WaitingHandover => "waiting_handover",
            RunStatus::WaitingChoice => "waiting_choice",
            RunStatus::Retrying => "retrying",
            RunStatus::Completed => "completed",
            RunStatus::Failed => "failed",
            RunStatus::Canceled => "canceled",
            RunStatus::Interrupted => "interrupted",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserChoiceOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchQuestionItem {
    pub id: String,
    pub question: String,
    pub options: Vec<UserChoiceOption>,
    #[serde(default)]
    pub allow_multiple: bool,
    #[serde(default)]
    pub allow_custom: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchQuestionAnswer {
    pub question_id: String,
    #[serde(default)]
    pub selected_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserChoiceRequestPayload {
    pub choice_id: String,
    pub run_id: String,
    pub tool_call_id: String,
    pub title: String,
    pub question: String,
    pub options: Vec<UserChoiceOption>,
    pub allow_multiple: bool,
    pub allow_custom: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<BatchQuestionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderConfig {
    pub id: String,
    pub name: String,
    pub kind: String, // openrouter, nvidia_nim, openai_compat, anthropic, gemini_native, azure_openai
    pub base_url: String,
    pub status: String, // "Ready" | "Verified" | "Configurable endpoint" | "Key required"
    pub is_custom: bool,
    pub requires_key: bool,
    pub has_key: bool,
    pub default_model: Option<String>,
    pub azure_deployment: Option<String>,
    pub azure_api_version: Option<String>,
    pub privacy_note: String,
    pub last_checked_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelMetadata {
    pub id: String,
    pub provider_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brand: Option<String>,
    pub input_modalities: Vec<String>,
    pub output_modalities: Vec<String>,
    pub context_length: Option<u64>,
    pub max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_vision: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_reasoning_efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
    pub supports_tools: Option<bool>,
    pub supports_streaming: Option<bool>,
    pub supports_structured_output: Option<bool>,
    pub prompt_price_per_m: Option<f64>,
    pub completion_price_per_m: Option<f64>,
    pub source_note: String,
    pub last_checked_at: String,
    pub is_coding_candidate: bool,
    pub historical_only: bool,
    pub coding_badge: Option<CodingBadge>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CodingBadge {
    pub tier: String, // "Tez" | "Murakkab tuzatish" | "Arzon" | "Hujjat bo'yicha"
    pub model_version: String,
    pub eval_date: String,
    pub sample_count: u32,
    pub pass_rate: f64,
    pub median_ms: u64,
    pub cost_per_solved_usd: Option<f64>,
    pub external_benchmark_note: Option<String>,
}

fn default_bot_version() -> i64 {
    1
}

pub fn default_reasoning_effort() -> String {
    "adaptive".to_string()
}

pub fn default_mini_scope() -> String {
    "personal".to_string()
}

pub fn normalize_mini_scope(value: &str) -> &'static str {
    if value.trim().eq_ignore_ascii_case("team") {
        "team"
    } else {
        "personal"
    }
}

pub fn is_valid_reasoning_effort(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "off" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive"
    )
}

pub fn normalize_reasoning_effort(value: &str) -> Option<String> {
    let norm = value.trim().to_ascii_lowercase();
    if matches!(
        norm.as_str(),
        "off" | "low" | "medium" | "high" | "xhigh" | "max" | "adaptive"
    ) {
        Some(norm)
    } else {
        None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BotProfile {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub role: String,
    pub system_prompt: String,
    pub model_policy: String,
    pub preferred_provider_id: Option<String>,
    pub preferred_model_id: Option<String>,
    pub enabled_skills: Vec<String>,
    #[serde(default = "default_reasoning_effort")]
    pub reasoning_effort: String,
    #[serde(default = "default_mini_scope")]
    pub mini_scope: String,
    #[serde(default)]
    pub mini_handle: String,
    #[serde(default)]
    pub standing_responsibilities: String,
    #[serde(default)]
    pub allowed_paths: Vec<String>,
    #[serde(default = "default_bot_version", skip_serializing)]
    pub version: i64,
    pub last_run_at: Option<String>,
    pub last_run_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderTreeNode {
    pub name: String,
    pub kind: String, // "dir" | "file"
    pub relative_path: String,
    pub size_bytes: Option<u64>,
    pub children: Vec<FolderTreeNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BrowserProfileSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_directory: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_email: Option<String>,
    #[serde(default)]
    pub is_detected: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalRequestPayload {
    pub id: String,
    pub run_id: String,
    pub tool_call_id: String,
    pub bot_name: String,
    pub goal: String,
    pub workspace_root: String,
    pub tool_name: String,
    pub files: Vec<String>,
    pub diff_preview: Option<String>,
    pub command_preview: Option<String>,
    pub external_target: Option<String>,
    pub estimated_cost_usd: Option<f64>,
    pub approval_hash: String,
    pub stale: bool,
    pub status: String, // "pending" | "approved" | "rejected" | "stale"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_profile: Option<BrowserProfileSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunEvent {
    pub run_id: String,
    pub seq: i64,
    pub timestamp: String,
    pub kind: String,
    pub agent_id: Option<String>,
    pub tool_call_id: Option<String>,
    pub summary: String,
    pub artifact_id: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContextBreakdown {
    pub model_id: String,
    pub context_limit: Option<u64>,
    pub reserved_output_tokens: u64,
    pub available_input_budget: Option<u64>,
    pub system_prompt_tokens: u64,
    #[serde(default)]
    pub rules_tokens: u64,
    pub conversation_tokens: u64,
    pub skill_metadata_tokens: u64,
    pub tool_schema_tokens: u64,
    pub attachment_tokens: u64,
    pub tool_result_tokens: u64,
    pub next_request_total: u64,
    pub remaining_tokens: Option<u64>,
    pub is_estimate: bool,
    pub last_provider_usage: Option<ProviderUsageRecord>,
    pub soft_warn_75: bool,
    pub usage_percent: Option<f64>,
    pub note: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProviderUsageRecord {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub cost_usd: Option<f64>,
    pub measured_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failover_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_latency_ms: Option<u64>,
}
