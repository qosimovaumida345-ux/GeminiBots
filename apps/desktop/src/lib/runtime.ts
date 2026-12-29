declare const __APP_VERSION__: string | undefined;

export const APP_VERSION =
  typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__ ? __APP_VERSION__ : '1.7.4';

export type ExecutionMode = 'plan_only' | 'execute';
export type PermissionProfile = 'ask_every_time' | 'auto_approve' | 'full_access';

export interface ProviderConfig {
  id: string;
  name: string;
  kind: string;
  base_url: string;
  status: string;
  is_custom: boolean;
  requires_key: boolean;
  has_key: boolean;
  default_model: string | null;
  privacy_note: string;
  last_checked_at: string | null;
}

export interface ModelMetadata {
  id: string;
  provider_id: string;
  name: string;
  brand?: string | null;
  input_modalities: string[];
  output_modalities: string[];
  context_length: number | null;
  max_output_tokens: number | null;
  supports_vision?: boolean | null;
  supports_reasoning?: boolean | null;
  supported_reasoning_efforts?: string[];
  default_reasoning_effort?: string | null;
  supports_tools: boolean | null;
  supports_streaming: boolean | null;
  supports_structured_output: boolean | null;
  prompt_price_per_m: number | null;
  completion_price_per_m: number | null;
  source_note: string;
  last_checked_at: string;
  is_coding_candidate: boolean;
  historical_only: boolean;
  coding_badge?: {
    tier: string;
    model_version: string;
    eval_date: string;
    sample_count: number;
    pass_rate: number;
    median_ms: number;
    cost_per_solved_usd: number | null;
    external_benchmark_note: string | null;
  } | null;
}

export type ReasoningEffortLevel =
  | 'off'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'adaptive';

export const ALL_REASONING_EFFORTS: ReasoningEffortLevel[] = [
  'off',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'adaptive',
];

export const REASONING_EFFORT_LABELS: Record<ReasoningEffortLevel, string> = {
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  adaptive: 'Adaptive',
};

export const DEFAULT_CREATIVE_TEMPERATURE = 0.92;

const MODEL_DEFAULT_EFFORTS: Record<string, ReasoningEffortLevel[]> = {
  'gemini-4-kripton': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gemini-4-carbon': ['off', 'low', 'medium', 'high', 'max'],
  'gemini-4-neon': ['off', 'low', 'medium', 'high'],
  'gemini-4-argon': ['low', 'medium', 'high'],
  'gemini-4-hydrogen': ['off', 'low', 'medium', 'high'],
  'claude-opus-5-5': ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
  'claude-fable-5-2': ['off', 'medium', 'high', 'xhigh'],
};

const MODEL_DEFAULT_EFFORT_VALUE: Record<string, ReasoningEffortLevel> = {
  'gemini-4-kripton': 'high',
  'gemini-4-carbon': 'high',
  'gemini-4-neon': 'medium',
  'gemini-4-argon': 'medium',
  'gemini-4-hydrogen': 'low',
  'claude-opus-5-5': 'high',
  'claude-fable-5-2': 'medium',
};

const MODEL_DEFAULT_MAX_OUTPUT: Record<string, number> = {
  'gemini-4-kripton': 65536,
  'gemini-4-carbon': 65536,
  'gemini-4-neon': 32768,
  'gemini-4-argon': 32768,
  'gemini-4-hydrogen': 16384,
  'claude-opus-5-5': 65536,
  'claude-fable-5-2': 32768,
};

function canonicalStudioModelId(modelId: string): string {
  if (modelId === 'gemini-4-ultra') return 'gemini-4-kripton';
  if (modelId === 'gemini-4-apex') return 'claude-opus-5-5';
  if (modelId === 'gemini-4-vision') return 'claude-fable-5-2';
  return modelId;
}

export function getSupportedReasoningEfforts(
  modelId: string,
  meta?: ModelMetadata | null,
): ReasoningEffortLevel[] {
  const fromMeta = Array.isArray(meta?.supported_reasoning_efforts)
    ? meta!.supported_reasoning_efforts.filter((e): e is ReasoningEffortLevel =>
        ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'adaptive'].includes(e),
      )
    : [];
  if (fromMeta.length > 0) {
    return fromMeta;
  }
  if (meta?.supports_reasoning === false) {
    return [];
  }
  const canonicalId = canonicalStudioModelId(modelId);
  if (MODEL_DEFAULT_EFFORTS[canonicalId]) {
    return MODEL_DEFAULT_EFFORTS[canonicalId];
  }
  const lower = modelId.toLowerCase();
  if (/(?:o1|o3|o4|deepseek-r1|deepseek-reasoner|qwq)/i.test(lower)) {
    return ['low', 'medium', 'high'];
  }
  if (
    /(?:gpt-5|claude-sonnet-4|claude-opus-4|claude-4|claude-5|gemini-2\.5|gemini-3|qwen3|glm-4\.[56]|glm-5|kimi-k2\.5|kimi-k3|minimax-m|grok-4|grok-3-mini)/i.test(
      lower,
    )
  ) {
    return ['off', 'low', 'medium', 'high'];
  }
  return [];
}

export function getDefaultReasoningEffortForModel(
  modelId: string,
  meta?: ModelMetadata | null,
): ReasoningEffortLevel {
  const supported = getSupportedReasoningEfforts(modelId, meta);
  const candidate = (meta?.default_reasoning_effort || '').trim().toLowerCase() as ReasoningEffortLevel;
  if (
    candidate &&
    ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'adaptive'].includes(candidate) &&
    (supported.length === 0 || supported.includes(candidate))
  ) {
    return candidate;
  }
  const canonicalId = canonicalStudioModelId(modelId);
  const preset = MODEL_DEFAULT_EFFORT_VALUE[canonicalId];
  if (preset && (supported.length === 0 || supported.includes(preset))) {
    return preset;
  }
  return supported[0] || 'medium';
}

export function getDefaultMaxOutputForModel(
  modelId: string,
  meta?: ModelMetadata | null,
): number {
  if (meta?.max_output_tokens && meta.max_output_tokens > 0) {
    return meta.max_output_tokens;
  }
  const canonicalId = canonicalStudioModelId(modelId);
  return MODEL_DEFAULT_MAX_OUTPUT[canonicalId] || 65536;
}

export interface BotProfile {
  id: string;
  slug: string;
  name: string;
  role: string;
  system_prompt: string;
  model_policy: string;
  preferred_provider_id: string | null;
  preferred_model_id: string | null;
  reasoning_effort?: ReasoningEffortLevel;
  mini_scope?: 'personal' | 'team' | string;
  mini_handle?: string;
  standing_responsibilities?: string;
  allowed_paths?: string[];
  enabled_skills: string[];
  version?: number;
}

export interface FolderTreeNode {
  name: string;
  kind: 'dir' | 'file';
  relative_path: string;
  size_bytes: number | null;
  children: FolderTreeNode[];
}

export type ApprovalDecisionScope = 'allow_once' | 'always_allow' | 'deny' | 'deny_always';

export interface ApprovalBrowserProfileSummary {
  id: string;
  name: string;
  browser_family?: string | null;
  profile_directory?: string | null;
  account_email?: string | null;
  is_detected?: boolean;
}

export interface ApprovalRequestPayload {
  id: string;
  run_id: string;
  tool_call_id: string;
  bot_name: string;
  goal: string;
  workspace_root: string;
  tool_name: string;
  files: string[];
  diff_preview: string | null;
  command_preview: string | null;
  external_target: string | null;
  estimated_cost_usd: number | null;
  approval_hash: string;
  stale: boolean;
  status: string;
  approval_kind?: 'tool_approval' | 'browser_profile_access' | string | null;
  bot_id?: string | null;
  browser_profile?: ApprovalBrowserProfileSummary | null;
}

export type RunEventKind =
  | 'run_started'
  | 'run_queued'
  | 'run_completed'
  | 'run_failed'
  | 'run_canceled'
  | 'run_undone'
  | 'policy_updated'
  | 'turn_thinking'
  | 'token_delta'
  | 'reasoning_delta'
  | 'tool_started'
  | 'tool_completed'
  | 'approval_required'
  | 'user_choice_requested'
  | 'user_choice_resolved'
  | 'plan_preview'
  | 'plan_updated'
  | 'folder_tree_artifact'
  | 'file_opened'
  | 'file_changed'
  | 'file_deleted'
  | 'agent_code_cursor'
  | 'screen_guide_updated'
  | 'web_search_results'
  | 'computer_updated'
  | 'browser_handover_required'
  | 'browser_handover_resumed'
  | 'browser_verify_result'
  | 'action_frame'
  | 'skills_loaded'
  | 'memory_saved'
  | 'subagent_started'
  | 'subagent_reopened'
  | 'subagent_completed'
  | 'team_mailbox_message'
  | 'goal_continuation_enforced'
  | 'run_retrying'
  | 'council_round'
  | 'council_verdict'
  | 'hallucination_check'
  | 'context_compacted'
  | 'vision_analyzing'
  | 'image_generation_started'
  | 'image_generation_completed'
  | 'image_generation_failed'
  | 'step_completed'
  | 'external_edit'
  | 'run_telemetry'
  | (string & {});

export interface RunUsageMetrics {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  thinking_tokens?: number;
  cached_tokens?: number;
  estimated_cost_usd?: number | null;
  provider_tier?: string | null;
  failover_count?: number | null;
  upstream_latency_ms?: number | null;
}

export interface RunEventPayload {
  step_index?: number;
  model?: string;
  model_id?: string;
  reasoning_effort?: ReasoningEffortLevel | string;
  adaptive_mode?: boolean;
  adaptive_reason?: string;
  tokens_per_sec?: number | null;
  ttft_ms?: number | null;
  thinking_ms?: number | null;
  llm_ms?: number | null;
  tool_ms?: number | null;
  total_ms?: number | null;
  provider_tier?: string | null;
  failover_count?: number | null;
  cached_tokens?: number | null;
  upstream_latency_ms?: number | null;
  usage?: RunUsageMetrics | null;
  external_edits?: ExternalEditItem[];
  inline_diff?: string | null;
  [key: string]: unknown;
}

export type RunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'waiting_handover'
  | 'waiting_choice'
  | 'retrying'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'interrupted'
  | (string & {});

export interface RunStartAttachment {
  name: string;
  size: number;
  content?: string;
  mime_type?: string | null;
  kind?: string | null;
}

export interface RunStartPayload {
  conversation_id: string;
  workspace_root?: string | null;
  bot_id: string;
  execution_mode: ExecutionMode;
  permission_profile: PermissionProfile;
  provider_id: string;
  model_id: string;
  user_prompt: string;
  max_cost_usd?: number | null;
  max_steps?: number | null;
  attachments?: RunStartAttachment[];
  async_mode?: boolean;
  temperature?: number | null;
  max_tokens?: number | null;
  goal_mode?: boolean;
  boost_mode?: boolean;
  teamwork_mode?: boolean;
  swarm_mode?: boolean;
  browser_mode?: boolean;
  computer_mode?: boolean;
  image_mode?: boolean;
  council_mode?: boolean;
  nightshift_mode?: boolean;
  browser_profile_id?: string | null;
  auto_verify?: boolean;
  queue_if_busy?: boolean;
  reasoning_effort?: ReasoningEffortLevel | string;
  isolate_worktree?: boolean;
  worktree_path?: string | null;
}

export interface RunStartResponse {
  run_id: string;
  status?: RunStatus;
  queued?: boolean;
  queue_position?: number;
  conversation_id?: string;
  conversation?: any;
  user_message?: ChatMessage;
}

export interface RunEvent {
  run_id: string;
  seq: number;
  timestamp: string;
  kind: RunEventKind;
  agent_id: string | null;
  tool_call_id: string | null;
  summary: string;
  artifact_id: string | null;
  payload: RunEventPayload;
}

export interface ContextBreakdown {
  model_id: string;
  context_limit: number | null;
  reserved_output_tokens: number;
  available_input_budget: number | null;
  system_prompt_tokens: number;
  rules_tokens?: number;
  conversation_tokens: number;
  skill_metadata_tokens: number;
  tool_schema_tokens: number;
  attachment_tokens: number;
  tool_result_tokens: number;
  next_request_total: number;
  remaining_tokens: number | null;
  is_estimate: boolean;
  soft_warn_75: boolean;
  usage_percent: number | null;
  note: string;
}

export interface ChatAttachmentMeta {
  name: string;
  size: number;
  kind?: 'image' | 'file';
  mime_type?: string;
  preview_url?: string;
}

export interface SearchCitation {
  query?: string;
  canonical_url: string;
  domain?: string;
  title?: string;
  snippet?: string;
  excerpt?: string;
  verified_excerpt?: string | null;
  verified_via_fetch?: boolean;
  provider?: string;
  accessed_at?: string;
  published_at?: string | null;
  evidence_type?: string;
  access_note?: string | null;
}

export interface WorkerReportItem {
  task_id?: string;
  bot_id?: string | null;
  bot_slug?: string;
  bot_name?: string;
  caller_bot_id?: string | null;
  caller_bot_name?: string | null;
  delegated_goal?: string;
  goal?: string;
  joined_notice?: string | null;
  status?: string;
  phase?: string;
  role?: string;
  mode?: string;
  changed_files?: string[];
  review_status?: string;
  rounds?: number;
  report?: string;
  summary?: string;
  evidence_count?: number;
  round?: number;
  stance?: string;
  verdict?: string;
}

export interface UpdateCheckInfo {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  download_url?: string | null;
  release_url?: string | null;
  notes?: string | null;
  error?: string | null;
  tauri_update?: {
    version: string;
    body?: string;
    download?: (onEvent?: (ev: any) => void) => Promise<void>;
    install?: () => Promise<void>;
    downloadAndInstall: (onEvent?: (ev: any) => void) => Promise<void>;
  } | null;
}

export interface WorkspacePromptCommand {
  name: string;
  slug: string;
  description: string;
  argument_hint?: string | null;
  body: string;
  path: string;
}

export interface UserChoiceOption {
  id: string;
  label: string;
  description?: string | null;
}

export interface BatchQuestionItem {
  id: string;
  question: string;
  options: UserChoiceOption[];
  allow_multiple?: boolean;
  allow_custom?: boolean;
}

export interface BatchQuestionAnswer {
  question_id: string;
  selected_ids: string[];
  custom_text?: string;
}

export interface UserChoiceRequestPayload {
  choice_id: string;
  run_id: string;
  tool_call_id?: string | null;
  title: string;
  question: string;
  options: UserChoiceOption[];
  allow_multiple?: boolean;
  allow_custom?: boolean;
  questions?: BatchQuestionItem[];
}

export interface SubmitUserChoicePayload {
  choice_id: string;
  selected_ids: string[];
  custom_text?: string;
  answers?: BatchQuestionAnswer[];
}

export interface PreviewStatus {
  active: boolean;
  id?: string | null;
  workspace_root?: string | null;
  url?: string | null;
  port?: number | null;
  command?: string | null;
  status?: string | null;
  logs: string[];
}

export interface InlineAiPatchResult {
  ok: boolean;
  original_snippet: string;
  replacement_snippet: string;
  updated_content: string;
  diff: string;
}

export interface DesktopWindowInfo {
  hwnd: string | number;
  title: string;
  process_name: string;
  width: number;
  height: number;
}

export interface MemoryEntry {
  id: string;
  scope: string;
  key?: string;
  title?: string;
  value?: string;
  content?: string;
  created_at?: string;
  updated_at?: string;
}

export type SquadPresetId = 'web_studio' | 'bug_hunter' | 'research_council';

export interface TerminalExecResult {
  exit_code: number | null;
  stdout?: string;
  stderr?: string;
  stdout_preview?: string;
  stderr_preview?: string;
  full_log?: string;
  timed_out?: boolean;
  canceled?: boolean;
  duration_ms?: number;
}

export interface CloudPlanTier {
  code: string;
  name: string;
  price_label: string;
  price_uzs: number;
  daily_token_limit: number;
  daily_image_limit?: number;
  daily_deepdive_minutes_limit?: number;
  multiplier_label: string;
}

export interface CloudAccountInfo {
  signed_in: boolean;
  email?: string | null;
  display_name?: string | null;
  name?: string | null;
  is_admin: boolean;
  is_unlimited: boolean;
  plan_code: string;
  plan_name: string;
  price_uzs: number;
  tokens_used_today: number;
  daily_token_limit: number | null;
  percent_used: number;
  images_used_today?: number;
  daily_image_limit?: number | null;
  image_percent_used?: number;
  daily_deepdive_minutes_limit?: number | null;
  daily_deepdive_seconds_limit?: number | null;
  deepdive_seconds_used_today?: number;
  deepdive_seconds_remaining_today?: number | null;
  deepdive_percent_used?: number;
  plan_expires_at?: string | null;
  cloud_url?: string | null;
  cloud_error?: string | null;
  plans: CloudPlanTier[];
}

export interface CloudAdminCodeItem {
  id: string;
  code_preview: string;
  plan_code: string;
  duration_days: number;
  target_email?: string | null;
  redeemed_by_email?: string | null;
  redeemed_at?: string | null;
  created_at: string;
}

export interface CloudAdminUserItem {
  id: string;
  email: string;
  display_name: string;
  is_admin: boolean;
  plan_code: string;
  plan_expires_at: string | null;
  tokens_used_today: number;
  requests_today: number;
  total_chats: number;
  last_chat_at: string | null;
  last_model_id: string | null;
  last_provider_tier: string | null;
  active_devices: number;
  total_devices: number;
  last_client_app: string | null;
  last_seen_at: string | null;
  created_at: string;
}

export interface CloudAdminDeviceItem {
  device_id: string;
  client_app: string;
  client_version: string;
  revoked_at: string | null;
  last_seen_at: string;
  created_at: string;
}

export interface CloudAdminChatItem {
  id: string;
  user_id: string;
  user_email: string;
  conversation_id: string | null;
  device_id: string | null;
  client_app: string | null;
  model_id: string;
  provider_tier: string;
  user_message: string;
  assistant_response: string;
  reasoning_summary: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  latency_ms: number;
  status: string;
  created_at: string;
}

export interface CloudAdminUserChatsResponse {
  ok: boolean;
  user: {
    id: string;
    email: string;
    display_name: string;
    plan_code: string;
    is_admin: boolean;
    created_at: string;
  };
  devices: CloudAdminDeviceItem[];
  total_chats: number;
  chats: CloudAdminChatItem[];
}

export interface CloudAdminProviderHealthItem {
  provider: 'nvidia_nim' | 'opencode' | string;
  tier: string;
  configured: boolean;
  state: 'open' | 'closed' | string;
  opened_until: string | null;
  last_status: number | null;
  last_error: string | null;
  fail_count: number;
  success_count: number;
  last_latency_ms: number | null;
}

export type UpstreamProviderId =
  | 'nvidia_nim'
  | 'gemini_free'
  | 'cloudflare_ai'
  | 'zai_free'
  | 'groq_free'
  | 'cerebras_free'
  | 'sambanova_free'
  | 'mistral_free'
  | 'opencode';

export interface CloudAdminRoutingConfig {
  mode: 'auto' | 'pinned';
  pinned_provider: UpstreamProviderId | null;
  provider_order: UpstreamProviderId[];
  disabled_providers: UpstreamProviderId[];
  global_model_override: string | null;
  model_overrides: Record<string, string>;
  updated_by?: string | null;
  updated_at?: string | null;
}

export interface CloudAdminRoutingUpdatePayload {
  mode?: 'auto' | 'pinned';
  pinned_provider?: UpstreamProviderId | null;
  provider_order?: UpstreamProviderId[];
  disabled_providers?: UpstreamProviderId[];
  global_model_override?: string | null;
  model_overrides?: Record<string, string>;
  reset_breakers?: boolean;
}

export interface CloudAdminProviderHealthResponse {
  ok: boolean;
  providers: CloudAdminProviderHealthItem[];
  client_proof_required: boolean;
  routing?: CloudAdminRoutingConfig;
  catalog?: Record<string, string[]>;
  studio_models?: Array<{ id: string; name: string }>;
}

export interface WorkspaceBootstrapAgentsResponse {
  ok?: boolean;
  dry_run: boolean;
  already_exists: boolean;
  written: boolean;
  path: string;
  markdown: string;
  [key: string]: unknown;
}

const MODEL_DISPLAY_FALLBACKS: Record<string, string> = {
  'gemini-4-kripton': 'Gemini 4 Kripton',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-fable-5-2': 'Claude Fable 5.2',
  'gemini-4-ultra': 'Gemini 4 Kripton',
  'gemini-4-apex': 'Claude Opus 5.5',
  'gemini-4-vision': 'Claude Fable 5.2',
};

export function formatModelDisplayName(modelId: string, meta?: ModelMetadata | null): string {
  if (MODEL_DISPLAY_FALLBACKS[modelId]) {
    if (modelId === 'gemini-4-ultra' || modelId === 'gemini-4-apex' || modelId === 'gemini-4-vision') {
      return MODEL_DISPLAY_FALLBACKS[modelId];
    }
    return meta?.name || MODEL_DISPLAY_FALLBACKS[modelId];
  }
  if (meta?.name) {
    return meta.name;
  }
  return modelId;
}

export interface GeneratedImageItem {
  id: string;
  filename: string;
  mime_type: string;
  url: string;
  local_path: string;
  workspace_saved_path?: string | null;
  prompt: string;
  revised_prompt?: string | null;
  model: string;
  width?: number | null;
  height?: number | null;
  size_bytes: number;
  created_at: string;
}

export interface ImageGenHealthInfo {
  ok: boolean;
  ready: boolean;
  cloud_ready: boolean;
  direct_configured: boolean;
  cloudflare_configured?: boolean;
  cloudflare_source?: string | null;
  cloudflare_account_hint?: string | null;
  cloudflare_model?: string;
  default_model: string;
  quota_note?: string;
}

export interface ActiveImageGenerationJob {
  id: string;
  prompt: string;
  n: number;
  model: string;
  status: 'generating' | 'completed' | 'failed';
  startedAtMs: number;
  durationMs?: number;
  images?: GeneratedImageItem[];
  error?: string;
}

export interface AgentCodeCursor {
  botId: string;
  botName: string;
  action: 'reading' | 'writing' | 'editing' | 'idle' | string;
  path: string;
  startLine: number;
  endLine: number;
  activeLine: number;
  activeCol?: number;
  totalLines?: number;
  liveContent?: string;
  color: string;
  updatedAtMs: number;
}

const BOT_CURSOR_PALETTE = [
  '#3b82f6',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#06b6d4',
  '#a855f7',
];

export function pickBotCursorColor(botName: string): string {
  const clean = (botName || 'Gemini').trim().toLowerCase();
  if (clean === 'gemini' || clean === 'planner') return '#3b82f6';
  if (clean === 'executor' || clean === 'builder') return '#10b981';
  if (clean === 'reviewer') return '#f59e0b';
  if (clean === 'researcher') return '#06b6d4';
  if (clean === 'releaser') return '#ec4899';
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  }
  return BOT_CURSOR_PALETTE[hash % BOT_CURSOR_PALETTE.length];
}

export interface ScreenGuideStep {
  index?: number;
  title: string;
  instruction: string;
  target_x?: number | null;
  target_y?: number | null;
  target_width?: number;
  target_height?: number;
  duration_sec?: number | null;
}

export interface ScreenGuideSession {
  id: string;
  active: boolean;
  title: string;
  app_name?: string | null;
  auto_advance_sec?: number;
  current_step: number;
  steps: ScreenGuideStep[];
  updated_at?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning_summary?: string | null;
  attachments?: ChatAttachmentMeta[];
  streaming?: boolean;
  diff_preview?: string | null;
  folder_tree?: FolderTreeNode | null;
  events?: RunEvent[];
  bot_id?: string | null;
  bot_name?: string | null;
  worker_reports?: WorkerReportItem[];
  citations?: SearchCitation[];
  generated_images?: GeneratedImageItem[];
  model_id?: string | null;
  reasoning_effort?: ReasoningEffortLevel | string | null;
  adaptive_mode?: boolean;
  tokens_per_sec?: number | null;
  ttft_ms?: number | null;
  thinking_ms?: number | null;
  llm_ms?: number | null;
  tool_ms?: number | null;
  total_ms?: number | null;
  usage?: RunUsageMetrics | null;
}

export interface RuntimeConnection {
  baseUrl: string;
  token: string;
}

export async function detectRuntimeConnection(): Promise<RuntimeConnection> {
  const win = window as any;
  if (win.__TAURI_INTERNALS__) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const info = await invoke<{ baseUrl: string; token: string }>('get_runtime_connection');
      return info;
    } catch {}
  }
  const runtimeOverride = win.__GEMINI_BOTS_RUNTIME__ as Partial<RuntimeConnection> | undefined;
  return {
    baseUrl:
      (typeof runtimeOverride?.baseUrl === 'string' && runtimeOverride.baseUrl) ||
      (import.meta as any).env?.VITE_RUNTIME_URL ||
      'http://127.0.0.1:43111',
    token:
      (typeof runtimeOverride?.token === 'string' && runtimeOverride.token) ||
      (import.meta as any).env?.VITE_RUNTIME_TOKEN ||
      '',
  };
}

export class RuntimeApiError extends Error {
  status: number;
  code?: string;
  requires_confirmation?: boolean;
  data?: any;

  constructor(message: string, status: number, data?: any) {
    super(message);
    this.name = 'RuntimeApiError';
    this.status = status;
    this.code = data?.code;
    this.requires_confirmation = Boolean(data?.requires_confirmation);
    this.data = data;
  }
}

export class RuntimeApiClient {
  constructor(private conn: RuntimeConnection) {}

  get baseUrl(): string {
    const raw = typeof this.conn === 'string' ? this.conn : this.conn?.baseUrl || '';
    return raw.replace(/\/+$/, '');
  }

  async req<T>(path: string, init: RequestInit = {}): Promise<T> {
    const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;
    const headers: Record<string, string> = {
      ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
      ...(init.headers as Record<string, string> | undefined),
    };
    if (this.conn.token) {
      headers['Authorization'] = `Bearer ${this.conn.token}`;
    }
    const resp = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    const text = await resp.text();
    let data: any = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }
    if (!resp.ok) {
      throw new RuntimeApiError(data?.error || text || `HTTP ${resp.status}`, resp.status, data);
    }
    return data as T;
  }

  subscribeRunEvents(runId: string, lastSeq: number, onEvent: (ev: RunEvent) => void): () => void {
    const seenSeqs = new Set<number>();
    const tokParam = this.conn.token ? `&token=${encodeURIComponent(this.conn.token)}` : '';
    const url = `${this.baseUrl}/api/runs/${encodeURIComponent(runId)}/events?last_seq=${lastSeq}${tokParam}`;
    const es = new EventSource(url);
    es.onmessage = (e) => {
      try {
        const ev: RunEvent = JSON.parse(e.data);
        if (seenSeqs.has(ev.seq)) return; // UI dedup guarantee
        seenSeqs.add(ev.seq);
        onEvent(ev);
      } catch {}
    };
    return () => es.close();
  }

  subscribeComputerStream(
    onState: (st: Partial<BotComputerState>) => void,
    onError?: () => void,
    onOpen?: () => void,
  ): () => void {
    const tokParam = this.conn.token ? `?token=${encodeURIComponent(this.conn.token)}` : '';
    const url = `${this.baseUrl}/api/computer/stream${tokParam}`;
    const es = new EventSource(url);
    es.onopen = () => {
      onOpen?.();
    };
    es.addEventListener('overlay', (e: MessageEvent) => {
      try {
        const st = JSON.parse(e.data);
        if (st && typeof st === 'object') {
          onOpen?.();
          onState(st as Partial<BotComputerState>);
        }
      } catch {}
    });
    es.onerror = () => {
      onError?.();
    };
    return () => es.close();
  }

  async archiveConversation(id: string, archived: boolean): Promise<{ ok: boolean }> {
    return this.req(`/api/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived }),
    });
  }

  async deleteConversation(id: string): Promise<{ ok: boolean }> {
    return this.req(`/api/conversations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async installSkill(payload: SkillInstallPayload): Promise<{ skill: any; ok: boolean }> {
    return this.req('/api/skills/install', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deleteSkill(sourcePath: string): Promise<{ ok: boolean }> {
    return this.req('/api/skills/delete', {
      method: 'POST',
      body: JSON.stringify({ source_path: sourcePath }),
    });
  }

  async getConnectorPresets(): Promise<{ presets: ConnectorPreset[] }> {
    return this.req('/api/connectors/presets');
  }

  async installMcpPreset(
    id: string,
    body?: {
      secret_id?: string | null;
      auto_link_connector?: boolean;
      args?: string[];
      env?: Record<string, string>;
    },
  ): Promise<{ ok: boolean; server: any }> {
    return this.req(`/api/mcp/presets/${encodeURIComponent(id)}/install`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    });
  }

  async importMcpJson(rawJson: string): Promise<{
    ok: boolean;
    imported: {
      id: string;
      name: string;
      transport: string;
      connected: boolean;
      tools_count: number;
      status: string;
      error?: string;
    }[];
  }> {
    return this.req('/api/mcp/import-json', {
      method: 'POST',
      body: JSON.stringify({ raw_json: rawJson }),
    });
  }

  async reconnectMcpServer(id: string): Promise<{
    ok: boolean;
    id: string;
    name: string;
    connected: boolean;
    tools_count: number;
    tools: { name: string; description?: string }[];
    last_status?: string;
    error?: string;
  }> {
    return this.req(`/api/mcp/servers/${encodeURIComponent(id)}/reconnect`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async toggleMcpServer(id: string, enabled: boolean): Promise<{ ok: boolean }> {
    return this.req(`/api/mcp/servers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    });
  }

  async deleteMcpServer(id: string): Promise<{ ok: boolean }> {
    return this.req(`/api/mcp/servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async searchFreeApis(
    q = '',
    category = 'All',
    limit = 40
  ): Promise<{
    total_catalog: number;
    matched_total: number;
    categories: { name: string; count: number }[];
    apis: FreePublicApiEntry[];
  }> {
    const params = new URLSearchParams({
      q,
      category,
      limit: String(limit),
    });
    return this.req(`/api/free-apis?${params.toString()}`);
  }

  async testFreeApi(payload: {
    url: string;
    method?: string;
    query_params?: Record<string, string>;
    headers?: Record<string, string>;
    json_body?: any;
  }): Promise<{ result: FreeApiCallResult }> {
    return this.req('/api/free-apis/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getVoiceModels(): Promise<{
    models: VoiceModelOption[];
    has_openrouter_key: boolean;
    stt_model: string;
  }> {
    return this.req('/api/voice/models');
  }

  async synthesizeVoice(payload: {
    text: string;
    model?: string;
    voice?: string;
    speed?: number;
  }): Promise<{ tts: VoiceTtsResult }> {
    return this.req('/api/voice/tts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async transcribeVoice(payload: {
    audio_base64: string;
    format?: string;
    hint_lang?: string;
  }): Promise<{ transcript: VoiceTranscriptResult }> {
    return this.req('/api/voice/transcribe', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deepDive(op: string, payload: Record<string, unknown> = {}, signal?: AbortSignal): Promise<import('./deepDive').DiveState> {
    const timeoutMs =
      op === 'start' || op === 'voice_turn'
        ? 25_000
        : op === 'audio'
          ? 15_000
          : op === 'prepare_stt'
            ? 12_000
            : op === 'audio_meter'
              ? 2_000
              : 8_000;
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort(new DOMException(`DeepDive ${op} timed out after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
    const onOuterAbort = () => {
      ctrl.abort(signal?.reason);
    };
    if (signal) {
      if (signal.aborted) {
        onOuterAbort();
      } else {
        signal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }
    try {
      return await this.req('/api/deepdive', {
        method: 'POST',
        body: JSON.stringify({ ...payload, op }),
        signal: ctrl.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new DOMException(`DeepDive ${op} timed out after ${timeoutMs}ms`, 'TimeoutError');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  async getComputerState(): Promise<{ state: BotComputerState }> {
    return this.req('/api/computer/state');
  }

  async computerAction(payload: {
    mode?: 'browser' | 'win32_desktop';
    action: string;
    url?: string;
    query?: string;
    app?: string;
    arg?: string;
    x?: number;
    y?: number;
    text?: string;
    key?: string;
    delta_y?: number;
  }): Promise<{ state: BotComputerState }> {
    return this.req('/api/computer/action', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async setComputerVisibility(visible: boolean): Promise<{ state: BotComputerState }> {
    return this.req('/api/computer/visibility', {
      method: 'POST',
      body: JSON.stringify({ visible }),
    });
  }

  async closeComputer(): Promise<{ state: BotComputerState }> {
    return this.req('/api/computer/close', { method: 'POST' });
  }

  async abortActiveRuns(reason = 'double_escape'): Promise<{ aborted_runs: number }> {
    return this.req('/api/runs/abort-active', {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async setComputerCursorSpeed(
    cursorSpeed: 'deliberate' | 'instant' | 'guided',
  ): Promise<{ ok: boolean; state: BotComputerState }> {
    return this.req('/api/computer/cursor-speed', {
      method: 'POST',
      body: JSON.stringify({ cursor_speed: cursorSpeed }),
    });
  }

  async resumeComputerTakeover(): Promise<{ ok: boolean; state: BotComputerState }> {
    return this.req('/api/computer/resume-takeover', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async setComputerAnnotations(
    annotations: ComputerAnnotation[],
  ): Promise<{ ok: boolean; state: BotComputerState }> {
    return this.sendComputerAnnotations(annotations);
  }

  async sendComputerAnnotations(
    annotations: ComputerAnnotation[],
  ): Promise<{ ok: boolean; state: BotComputerState }> {
    return this.req('/api/computer/annotations', {
      method: 'POST',
      body: JSON.stringify({ annotations }),
    });
  }

  async clearComputerAnnotations(): Promise<{ ok: boolean; state: BotComputerState }> {
    return this.req('/api/computer/annotations', { method: 'DELETE' });
  }

  async getComputerPermissions(): Promise<ComputerPermissionsInfo> {
    return this.req('/api/computer/permissions');
  }

  async sendComputerCaption(payload: {
    text: string;
    duration_ms?: number;
    tone?: string;
    id?: string;
  }): Promise<{ ok: boolean; caption?: OverlayCaption; state?: BotComputerState }> {
    return this.req('/api/computer/caption', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async steerComputer(
    message: string,
    source: 'voice' | 'text' = 'text',
  ): Promise<{ ok: boolean; queued?: boolean; state?: BotComputerState }> {
    return this.req('/api/computer/steer', {
      method: 'POST',
      body: JSON.stringify({ message, source }),
    });
  }

  async startSkydiveLive(): Promise<{ ok: boolean; state: BotComputerState; skydive: any }> {
    return this.req('/api/computer/skydive/start', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async stopSkydiveLive(): Promise<{ ok: boolean; state: BotComputerState; skydive: any }> {
    return this.req('/api/computer/skydive/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async getComputerLiveFrame(includeImage?: boolean, sinceSeq?: number): Promise<any> {
    const params: string[] = [];
    if (includeImage === true) {
      params.push('include_image=1');
    } else if (includeImage === false) {
      params.push('include_image=0');
    }
    if (typeof sinceSeq === 'number' && Number.isFinite(sinceSeq) && sinceSeq >= 0) {
      params.push(`since_seq=${Math.floor(sinceSeq)}`);
    }
    const qs = params.length > 0 ? `?${params.join('&')}` : '';
    return this.req(`/api/computer/live-frame${qs}`);
  }

  async sendComputerReflex(command: string): Promise<any> {
    return this.req('/api/computer/reflex', {
      method: 'POST',
      body: JSON.stringify({ command }),
    });
  }

  async getSkydiveLiveCapabilities(): Promise<{
    supported: boolean;
    active: boolean;
    models: string[];
    has_gemini_key: boolean;
    transport: string;
  }> {
    return this.req('/api/skydive/live-capabilities');
  }

  async startSkydiveLiveSession(systemInstruction?: string): Promise<any> {
    return this.req('/api/skydive/live-session/start', {
      method: 'POST',
      body: JSON.stringify(
        systemInstruction ? { system_instruction: systemInstruction } : {},
      ),
    });
  }

  async stopSkydiveLiveSession(): Promise<any> {
    return this.req('/api/skydive/live-session/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async notifyComputerVoiceOnset(holdMs = 1500): Promise<any> {
    return this.req('/api/computer/voice-onset', {
      method: 'POST',
      body: JSON.stringify({ hold_ms: holdMs }),
    });
  }

  async getPhoneStatus(): Promise<PhoneStatusSnapshot> {
    return this.req('/api/phone/status');
  }

  async getPhoneQrSession(): Promise<PhoneQrSession> {
    return this.req('/api/phone/qr-session');
  }

  async forgetPhoneDevices(payload: { device_id?: string; all_offline?: boolean }): Promise<{
    ok: boolean;
    deleted: number;
    status: PhoneStatusSnapshot;
  }> {
    return this.req('/api/phone/devices/forget', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async discoverWifiPhones(): Promise<{
    ok: boolean;
    discovered: Array<Record<string, any>>;
    reconnected: number;
    status: PhoneStatusSnapshot;
  }> {
    return this.req('/api/phone/wifi/discover', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async updatePhoneSettings(
    autoInstallApk: boolean,
  ): Promise<{ ok: boolean; auto_install_apk: boolean; status: PhoneStatusSnapshot }> {
    return this.req('/api/phone/settings', {
      method: 'POST',
      body: JSON.stringify({ auto_install_apk: autoInstallApk }),
    });
  }

  async installAdb(): Promise<{ ok: boolean; adb_path: string; status: PhoneStatusSnapshot }> {
    return this.req('/api/phone/adb/install', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async pairWirelessAdb(hostPort: string, code: string): Promise<any> {
    return this.req('/api/phone/adb/pair-wireless', {
      method: 'POST',
      body: JSON.stringify({ host_port: hostPort, code }),
    });
  }

  async connectWirelessAdb(hostPort: string): Promise<any> {
    return this.req('/api/phone/adb/connect-wireless', {
      method: 'POST',
      body: JSON.stringify({ host_port: hostPort }),
    });
  }

  async installPhoneApk(serial?: string, allowDownload = true): Promise<any> {
    return this.req('/api/phone/apk/install', {
      method: 'POST',
      body: JSON.stringify({ serial: serial || undefined, allow_download: allowDownload }),
    });
  }

  async setupPhoneAccessibility(serial?: string, grantPermissions = true): Promise<any> {
    return this.req('/api/phone/adb/setup-accessibility', {
      method: 'POST',
      body: JSON.stringify({
        serial: serial || undefined,
        grant_permissions: grantPermissions,
      }),
    });
  }

  async pairWifiPhone(ip: string, pin: string, port = 43219, name?: string): Promise<any> {
    return this.req('/api/phone/wifi/pair', {
      method: 'POST',
      body: JSON.stringify({ ip, port, pin, name: name || undefined }),
    });
  }

  async runPhoneAction(payload: Record<string, any>): Promise<any> {
    return this.req('/api/phone/action', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getPetStatus(): Promise<PetStatusInfo> {
    return this.req('/api/pet/status');
  }

  async updateRunPolicy(
    runId: string,
    payload: { execution_mode?: ExecutionMode; permission_profile?: PermissionProfile }
  ): Promise<{ ok: boolean; execution_mode: ExecutionMode; permission_profile: PermissionProfile }> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}/policy`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async listConversations(): Promise<{ conversations: any[] }> {
    return this.req('/api/conversations');
  }

  async listConversationRuns(conversationId: string): Promise<{ runs: any[] }> {
    return this.req(`/api/conversations/${encodeURIComponent(conversationId)}/runs`);
  }

  async getRun(runId: string): Promise<{ run?: any; pending_approval?: ApprovalRequestPayload | null }> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}`);
  }

  async getRunEventsSnapshot(runId: string): Promise<RunEventsSnapshot> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}/events/snapshot`);
  }

  async checkUpdates(): Promise<UpdateCheckInfo> {
    return this.req('/api/updates/check');
  }

  async startPreview(payload: {
    workspace_root: string;
    command?: string;
    port?: number;
  }): Promise<PreviewStatus> {
    const raw = await this.req<any>('/api/preview/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return normalizePreviewResponse(raw);
  }

  async stopPreview(payload?: { id?: string }): Promise<PreviewStatus> {
    const raw = await this.req<any>('/api/preview/stop', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
    if (typeof raw?.active === 'boolean') {
      return normalizePreviewResponse(raw);
    }
    return { active: false, url: null, port: null, command: null, logs: [] };
  }

  async getPreviewStatus(workspaceRoot?: string | null): Promise<PreviewStatus> {
    const raw = await this.req<any>('/api/preview/status');
    return normalizePreviewResponse(raw, workspaceRoot);
  }

  async inlineAiPatch(payload: {
    workspace_root: string;
    path: string;
    start_line: number;
    end_line: number;
    instruction: string;
    current_content?: string;
    model_id?: string;
    provider_id?: string;
  }): Promise<InlineAiPatchResult> {
    return this.req('/api/patch/inline-ai', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async rewindConversation(
    conversationId: string,
    messageId: string,
  ): Promise<{ ok: boolean; restored_files?: string[]; deleted_files?: string[]; messages?: ChatMessage[] }> {
    return this.req(`/api/conversations/${encodeURIComponent(conversationId)}/rewind`, {
      method: 'POST',
      body: JSON.stringify({ message_id: messageId }),
    });
  }

  async forkConversation(
    conversationId: string,
    messageId: string,
  ): Promise<{ conversation: any; messages?: ChatMessage[] }> {
    return this.req(`/api/conversations/${encodeURIComponent(conversationId)}/fork`, {
      method: 'POST',
      body: JSON.stringify({ message_id: messageId }),
    });
  }

  async listComputerWindows(): Promise<{ windows: DesktopWindowInfo[] }> {
    return this.req('/api/computer/windows');
  }

  async captureComputerWindow(payload?: {
    hwnd?: string | number;
    title?: string;
  }): Promise<{ data_url: string; title: string }> {
    const reqBody: Record<string, unknown> = {};
    if (payload?.hwnd !== undefined && payload?.hwnd !== null) {
      const numHwnd = typeof payload.hwnd === 'number' ? payload.hwnd : Number(payload.hwnd);
      if (Number.isFinite(numHwnd)) {
        reqBody.hwnd = numHwnd;
      }
    }
    if (payload?.title) {
      reqBody.title = payload.title;
    }
    const raw = await this.req<any>('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify(reqBody),
    });
    const cap = raw?.capture || raw || {};
    return {
      data_url: String(cap.data_url || raw?.data_url || ''),
      title: String(cap.window_title || cap.title || raw?.title || 'Desktop Capture'),
    };
  }

  async captureScreenRegion(region: CaptureRegionRect): Promise<{
    ok?: boolean;
    data_url: string;
    capture?: { data_url: string; width?: number; height?: number; region?: CaptureRegionRect };
  }> {
    const raw = await this.req<any>('/api/computer/capture', {
      method: 'POST',
      body: JSON.stringify({
        region: {
          x: Math.round(region.x),
          y: Math.round(region.y),
          width: Math.max(1, Math.round(region.width)),
          height: Math.max(1, Math.round(region.height)),
        },
      }),
    });
    const cap = raw?.capture || raw || {};
    const dataUrl = String(cap.data_url || raw?.data_url || '');
    return {
      ok: raw?.ok ?? Boolean(dataUrl),
      data_url: dataUrl,
      capture: raw?.capture || (dataUrl ? { data_url: dataUrl, width: region.width, height: region.height, region } : undefined),
    };
  }

  async readClipboard(redact = true): Promise<{ text: string }> {
    return this.req('/api/clipboard/read', {
      method: 'POST',
      body: JSON.stringify({ redact }),
    });
  }

  async createBotSquad(presetId: SquadPresetId): Promise<{
    ok?: boolean;
    bots?: BotProfile[];
    items?: { bot: BotProfile; shape?: string; finish?: string; created?: boolean }[];
    created_count?: number;
  }> {
    const raw = await this.req<any>('/api/bots/squad', {
      method: 'POST',
      body: JSON.stringify({ preset: presetId }),
    });
    const rawList: any[] = Array.isArray(raw?.bots) ? raw.bots : Array.isArray(raw?.items) ? raw.items : [];
    const normalizedBots: BotProfile[] = rawList
      .map((entry) => (entry && entry.bot ? entry.bot : entry))
      .filter((b) => Boolean(b && b.id));
    return {
      ...raw,
      bots: normalizedBots,
    };
  }

  async listMemories(workspaceRoot?: string | null): Promise<{ memories: MemoryEntry[] }> {
    const qs = workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : '';
    const raw = await this.req<{ memories: any[] }>(`/api/memory${qs}`);
    return {
      memories: (raw.memories || []).map(normalizeMemoryEntry),
    };
  }

  async saveMemory(payload: {
    scope?: string;
    workspace_root?: string;
    key?: string;
    title?: string;
    value?: string;
    content?: string;
  }): Promise<{ memory?: MemoryEntry; ok?: boolean }> {
    const body: Record<string, unknown> = {
      scope: payload.scope,
      workspace_root: payload.workspace_root,
      value: (payload.value ?? payload.content ?? '').trim(),
    };
    const keyOrTitle = (payload.key ?? payload.title ?? '').trim();
    if (keyOrTitle) {
      body.key = keyOrTitle;
    }
    const raw = await this.req<any>('/api/memory', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return {
      ...raw,
      memory: raw?.memory ? normalizeMemoryEntry(raw.memory) : undefined,
    };
  }

  async deleteMemory(id: string): Promise<{ ok: boolean }> {
    return this.req(`/api/memory/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async exportHtmlReport(payload: {
    conversation_id?: string;
    workspace_root?: string | null;
    save_to_workspace?: boolean;
    title: string;
    html_content: string;
    filename: string;
  }): Promise<{ ok?: boolean; path?: string; saved_path?: string; html?: string }> {
    return this.req('/api/exports/html', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async runTerminal(payload: {
    workspace_root: string;
    executable: string;
    args: string[];
    cwd_relative?: string;
    timeout_ms?: number;
  }): Promise<{ result: TerminalExecResult }> {
    return this.req('/api/tools/terminal', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getCloudAccount(): Promise<CloudAccountInfo> {
    return this.req('/api/cloud/account');
  }

  async redeemActivationCode(code: string): Promise<{ ok: boolean; account: CloudAccountInfo }> {
    return this.req('/api/cloud/redeem', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
  }

  async adminGrantPlan(payload: {
    email: string;
    plan_code: string;
    duration_days?: number;
  }): Promise<{ ok: boolean; email: string; plan_code: string; status: string }> {
    return this.req('/api/cloud/admin/grant-plan', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async adminGenerateCode(payload: {
    plan_code: string;
    duration_days?: number;
    target_email?: string;
  }): Promise<{
    ok: boolean;
    code: string;
    code_preview: string;
    plan_code: string;
    duration_days: number;
    target_email?: string | null;
  }> {
    return this.req('/api/cloud/admin/codes', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async adminListCodes(): Promise<{ codes: CloudAdminCodeItem[] }> {
    return this.req('/api/cloud/admin/codes');
  }

  async adminListUsers(opts?: {
    q?: string;
    sort?: string;
    limit?: number;
  }): Promise<{ ok: boolean; users: CloudAdminUserItem[] }> {
    const params = new URLSearchParams();
    if (opts?.q && opts.q.trim()) params.set('q', opts.q.trim());
    if (opts?.sort && opts.sort.trim()) params.set('sort', opts.sort.trim());
    if (typeof opts?.limit === 'number' && Number.isFinite(opts.limit)) {
      params.set('limit', String(Math.round(opts.limit)));
    }
    const qs = params.toString();
    return this.req(`/api/cloud/admin/users${qs ? `?${qs}` : ''}`);
  }

  async adminGetUserChats(
    userId: string,
    opts?: { q?: string; limit?: number; offset?: number },
  ): Promise<CloudAdminUserChatsResponse> {
    const params = new URLSearchParams();
    if (opts?.q && opts.q.trim()) params.set('q', opts.q.trim());
    if (typeof opts?.limit === 'number' && Number.isFinite(opts.limit)) {
      params.set('limit', String(Math.round(opts.limit)));
    }
    if (typeof opts?.offset === 'number' && Number.isFinite(opts.offset)) {
      params.set('offset', String(Math.round(opts.offset)));
    }
    const qs = params.toString();
    return this.req(
      `/api/cloud/admin/users/${encodeURIComponent(userId)}/chats${qs ? `?${qs}` : ''}`,
    );
  }

  async adminListAllChats(opts?: {
    q?: string;
    limit?: number;
  }): Promise<{ ok: boolean; chats: CloudAdminChatItem[] }> {
    const params = new URLSearchParams();
    if (opts?.q && opts.q.trim()) params.set('q', opts.q.trim());
    if (typeof opts?.limit === 'number' && Number.isFinite(opts.limit)) {
      params.set('limit', String(Math.round(opts.limit)));
    }
    const qs = params.toString();
    return this.req(`/api/cloud/admin/chats${qs ? `?${qs}` : ''}`);
  }

  async adminRevokeDevice(
    deviceId: string,
  ): Promise<{ ok: boolean; device_id: string; revoked: boolean }> {
    return this.req(`/api/cloud/admin/devices/${encodeURIComponent(deviceId)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async adminGetProviderHealth(): Promise<CloudAdminProviderHealthResponse> {
    return this.req('/api/cloud/admin/providers/health');
  }

  async adminGetProviderRouting(): Promise<{
    ok: boolean;
    routing: CloudAdminRoutingConfig;
    catalog?: Record<string, string[]>;
    studio_models?: Array<{ id: string; name: string }>;
  }> {
    return this.req('/api/cloud/admin/providers/routing');
  }

  async adminUpdateProviderRouting(
    payload: CloudAdminRoutingUpdatePayload,
  ): Promise<{
    ok: boolean;
    routing: CloudAdminRoutingConfig;
    providers?: CloudAdminProviderHealthItem[];
    catalog?: Record<string, string[]>;
    studio_models?: Array<{ id: string; name: string }>;
  }> {
    return this.req('/api/cloud/admin/providers/routing', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  async bootstrapAgentsMd(
    workspaceRoot: string,
    opts?: { dry_run?: boolean; overwrite?: boolean },
  ): Promise<WorkspaceBootstrapAgentsResponse> {
    return this.req('/api/workspace/bootstrap-agents-md', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: workspaceRoot,
        dry_run: opts?.dry_run ?? false,
        overwrite: opts?.overwrite ?? false,
      }),
    });
  }

  async startRun(payload: RunStartPayload): Promise<RunStartResponse> {
    return this.req('/api/runs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // --- Browser Profiles, Visible CDP, Handover, Inspect, Picker, Auto-Verify, Filmstrip ---

  async listBrowserProfiles(): Promise<{ profiles: BrowserProfileRecord[] }> {
    return this.req('/api/browser/profiles');
  }

  async createBrowserProfile(payload: {
    name: string;
    kind?: string;
    browser_kind?: string;
  }): Promise<{ profile: BrowserProfileRecord }> {
    return this.req('/api/browser/profiles', {
      method: 'POST',
      body: JSON.stringify({
        name: payload.name,
        kind: payload.kind ?? payload.browser_kind,
      }),
    });
  }

  async deleteBrowserProfile(id: string): Promise<{ ok: boolean; id: string }> {
    return this.req(`/api/browser/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async getComputerOverlayState(): Promise<{ state: BotComputerState }> {
    return this.req('/api/computer/overlay-state');
  }

  async discoverBrowserProfiles(): Promise<{ ok: boolean; profiles: BrowserProfileRecord[] }> {
    try {
      return await this.req('/api/browser/profiles/discover', { method: 'POST', body: '{}' });
    } catch (err) {
      if (err instanceof RuntimeApiError && (err.status === 404 || err.status === 405)) {
        return this.req('/api/browser/profiles/detect', { method: 'POST', body: '{}' });
      }
      throw err;
    }
  }

  async detectChromeProfiles(): Promise<{ ok: boolean; profiles: BrowserProfileRecord[] }> {
    try {
      return await this.req('/api/browser/profiles/detect', { method: 'POST', body: '{}' });
    } catch (err) {
      if (err instanceof RuntimeApiError && (err.status === 404 || err.status === 405)) {
        return this.req('/api/browser/profiles/discover', { method: 'POST', body: '{}' });
      }
      throw err;
    }
  }

  async cloneBrowserProfile(id: string): Promise<{ ok: boolean; profile: BrowserProfileRecord }> {
    try {
      return await this.req(`/api/browser/profiles/${encodeURIComponent(id)}/clone`, {
        method: 'POST',
        body: '{}',
      });
    } catch (err) {
      if (err instanceof RuntimeApiError && (err.status === 404 || err.status === 405)) {
        return this.req('/api/browser/profiles/clone', {
          method: 'POST',
          body: JSON.stringify({ id, profile_id: id }),
        });
      }
      throw err;
    }
  }

  async listAllBrowserPermissions(): Promise<{ permissions: BotBrowserPermissionRecord[] }> {
    return this.req('/api/browser/permissions');
  }

  async listBotBrowserPermissions(botId: string): Promise<{ permissions: BotBrowserPermissionRecord[] }> {
    return this.req(`/api/bots/${encodeURIComponent(botId)}/browser-permissions`);
  }

  async setBotBrowserPermission(
    botId: string,
    payload: { profile_id: string; permission: BotBrowserPermissionValue; granted_by?: string },
  ): Promise<{ ok: boolean; permission: BotBrowserPermissionRecord }> {
    return this.req(`/api/bots/${encodeURIComponent(botId)}/browser-permissions`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  async resetBotBrowserPermission(botId: string, profileId?: string): Promise<{ ok: boolean; removed: number }> {
    const qs = profileId ? `?profile_id=${encodeURIComponent(profileId)}` : '';
    return this.req(`/api/bots/${encodeURIComponent(botId)}/browser-permissions${qs}`, {
      method: 'DELETE',
    });
  }

  async decideApproval(
    approvalId: string,
    payload: {
      approve: boolean;
      approval_hash: string;
      workspace_root: string;
      decision_scope?: ApprovalDecisionScope;
    },
  ): Promise<{ approval?: any; resumed_loop?: boolean; execution_output?: string; decision_scope?: string }> {
    return this.req(`/api/approvals/${encodeURIComponent(approvalId)}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async submitUserChoice(
    runId: string,
    payload: SubmitUserChoicePayload,
  ): Promise<{ ok: boolean }> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}/choice`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // --- External Service Connectors (GitHub, Render, Vercel, Supabase, Neon, Cloudflare, Linear, Slack/Discord) ---

  async listConnectors(): Promise<{ connectors: ServiceConnectorRecord[] }> {
    return this.req('/api/connectors');
  }

  async getConnectors(): Promise<{ connectors: ServiceConnectorRecord[] }> {
    return this.req('/api/connectors');
  }

  async listConnectorBindings(workspaceRoot: string): Promise<{
    bindings: ConnectorWorkspaceBinding[];
    detected: Record<string, any>;
  }> {
    return this.req(`/api/connectors/bindings?workspace_root=${encodeURIComponent(workspaceRoot)}`);
  }

  async upsertConnectorBinding(payload: {
    workspace_root: string;
    connector_id: string;
    target_id: string;
    target_name: string;
    config?: Record<string, any>;
  }): Promise<{ ok: boolean; binding: ConnectorWorkspaceBinding }> {
    return this.req('/api/connectors/bindings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  async deleteConnectorBinding(connectorId: string, workspaceRoot: string): Promise<{ ok: boolean; id: string }> {
    return this.req(
      `/api/connectors/bindings/${encodeURIComponent(connectorId)}?workspace_root=${encodeURIComponent(workspaceRoot)}`,
      { method: 'DELETE' },
    );
  }

  async startGitHubDeviceFlow(payload: {
    client_id: string;
    scopes?: string[];
  }): Promise<GitHubDeviceFlowStartResponse> {
    return this.req('/api/connectors/github/device/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async pollGitHubDeviceFlow(payload: {
    client_id: string;
    device_code: string;
  }): Promise<GitHubDeviceFlowPollResponse> {
    return this.req('/api/connectors/github/device/poll', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async connectGitHubPat(token: string): Promise<{ ok: boolean; connector: ServiceConnectorRecord }> {
    return this.req('/api/connectors/github/pat', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
  }

  async listGitHubRepos(page = 1, perPage = 30): Promise<{ repos: any[] }> {
    return this.req(`/api/connectors/github/repos?page=${page}&per_page=${perPage}`);
  }

  async getGitHubWorkspaceStatus(workspaceRoot: string): Promise<GitHubWorkspaceStatus> {
    return this.req(`/api/connectors/github/status?workspace_root=${encodeURIComponent(workspaceRoot)}`);
  }

  async githubCommit(payload: {
    workspace_root: string;
    message: string;
    files?: string[];
    stage_all?: boolean;
  }): Promise<{ ok: boolean; pushed?: boolean; output?: string }> {
    return this.req('/api/connectors/github/commit', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async githubPush(payload: {
    workspace_root: string;
    remote?: string;
    branch?: string;
    set_upstream?: boolean;
    confirmed: boolean;
  }): Promise<{ ok: boolean; remote?: string; branch?: string; remote_url?: string; stdout?: string; stderr?: string }> {
    return this.req('/api/connectors/github/push', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async githubCreatePr(payload: {
    workspace_root: string;
    owner?: string;
    repo?: string;
    title: string;
    head?: string;
    base?: string;
    body?: string;
    draft?: boolean;
  }): Promise<any> {
    return this.req('/api/connectors/github/pr', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async connectRender(token: string): Promise<{ ok: boolean; connector: ServiceConnectorRecord }> {
    return this.req('/api/connectors/render/connect', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
  }

  async listRenderServices(): Promise<{ services: any[] }> {
    return this.req('/api/connectors/render/services');
  }

  async listRenderDeploys(serviceId: string): Promise<{ deploys: any[] }> {
    return this.req(`/api/connectors/render/deploys?service_id=${encodeURIComponent(serviceId)}`);
  }

  async getRenderLogs(serviceId: string, deployId?: string): Promise<{ logs: any }> {
    const d = deployId ? `&deploy_id=${encodeURIComponent(deployId)}` : '';
    return this.req(`/api/connectors/render/logs?service_id=${encodeURIComponent(serviceId)}${d}`);
  }

  async listRenderEnvVars(serviceId: string): Promise<{ env_vars: { key: string; masked_value: string; is_empty: boolean }[] }> {
    return this.req(`/api/connectors/render/env?service_id=${encodeURIComponent(serviceId)}`);
  }

  async triggerRenderDeploy(payload: { service_id: string; clear_cache?: boolean }): Promise<{ ok: boolean; deploy: any }> {
    return this.req('/api/connectors/render/deploy', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async syncRenderEnvVars(payload: {
    service_id: string;
    entries?: { key: string; value?: string }[];
    secret_keys?: string[];
    workspace_root?: string;
  }): Promise<{ ok: boolean; service_id: string; synced_keys: string[] }> {
    return this.req('/api/connectors/render/env/sync', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async connectVercel(payload: { token: string; team_id?: string }): Promise<{ ok: boolean; connector: ServiceConnectorRecord }> {
    return this.req('/api/connectors/vercel/connect', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async listVercelProjects(teamId?: string): Promise<{ projects: any[] }> {
    const q = teamId ? `?team_id=${encodeURIComponent(teamId)}` : '';
    return this.req(`/api/connectors/vercel/projects${q}`);
  }

  async listVercelDeployments(projectId?: string, teamId?: string): Promise<{ deployments: any[] }> {
    const qs = new URLSearchParams();
    if (projectId) qs.set('project_id', projectId);
    if (teamId) qs.set('team_id', teamId);
    const s = qs.toString();
    return this.req(`/api/connectors/vercel/deployments${s ? `?${s}` : ''}`);
  }

  async getVercelDeploymentEvents(deploymentId: string, teamId?: string): Promise<{ events: any }> {
    const qs = new URLSearchParams({ deployment_id: deploymentId });
    if (teamId) qs.set('team_id', teamId);
    return this.req(`/api/connectors/vercel/logs?${qs.toString()}`);
  }

  async triggerVercelDeploy(payload: {
    project_name: string;
    target?: string;
    team_id?: string;
  }): Promise<{ ok: boolean; deployment: any }> {
    return this.req('/api/connectors/vercel/deploy', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async syncVercelEnvVars(payload: {
    project_id: string;
    entries?: { key: string; value?: string }[];
    secret_keys?: string[];
    targets?: string[];
    workspace_root?: string;
    team_id?: string;
  }): Promise<{ ok: boolean; project_id: string; synced_keys: string[] }> {
    return this.req('/api/connectors/vercel/env/sync', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async connectServiceConnector(
    provider: ConnectorProviderId,
    payload: {
      token: string;
      team_id?: string;
      account_id?: string;
      webhook_url?: string;
      channel_id?: string;
    },
  ): Promise<{ ok: boolean; connector: ServiceConnectorRecord }> {
    return this.req(`/api/connectors/${encodeURIComponent(provider)}/connect`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async testServiceConnector(provider: ConnectorProviderId): Promise<{ ok: boolean; connector: ServiceConnectorRecord }> {
    return this.req(`/api/connectors/${encodeURIComponent(provider)}/test`, {
      method: 'POST',
      body: '{}',
    });
  }

  async disconnectServiceConnector(provider: ConnectorProviderId): Promise<{ ok: boolean; provider: string }> {
    return this.req(`/api/connectors/${encodeURIComponent(provider)}`, {
      method: 'DELETE',
    });
  }

  async listSupabaseProjects(): Promise<{ projects: any[] }> {
    return this.req('/api/connectors/supabase/projects');
  }

  async importSupabaseToVault(workspaceRoot: string, projectRef: string): Promise<{ ok: boolean; imported: any[] }> {
    return this.req('/api/connectors/supabase/import-vault', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: workspaceRoot, project_ref: projectRef }),
    });
  }

  async listNeonProjects(): Promise<{ projects: any[] }> {
    return this.req('/api/connectors/neon/projects');
  }

  async createNeonBranch(payload: { project_id: string; branch_name: string }): Promise<{ ok: boolean; branch: any }> {
    return this.req('/api/connectors/neon/branches', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async listCloudflareResources(accountId?: string): Promise<{ account_id: string; pages_projects: any[]; workers_scripts: any[] }> {
    const q = accountId ? `?account_id=${encodeURIComponent(accountId)}` : '';
    return this.req(`/api/connectors/cloudflare/resources${q}`);
  }

  async purgeCloudflareCache(zoneId: string): Promise<{ ok: boolean; result: any }> {
    return this.req('/api/connectors/cloudflare/purge-cache', {
      method: 'POST',
      body: JSON.stringify({ zone_id: zoneId, purge_everything: true }),
    });
  }

  async listLinearIssues(): Promise<{ issues: any[] }> {
    return this.req('/api/connectors/linear/issues');
  }

  async addLinearComment(issueId: string, body: string): Promise<{ ok: boolean; comment: any }> {
    return this.req('/api/connectors/linear/comment', {
      method: 'POST',
      body: JSON.stringify({ issue_id: issueId, body }),
    });
  }

  async sendConnectorNotification(payload: {
    provider: 'slack' | 'discord';
    text: string;
    channel_id?: string;
  }): Promise<{ ok: boolean; provider: string; mode: string }> {
    return this.req('/api/connectors/notify', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async openBrowserSession(payload?: {
    profile_id?: string;
    bot_id?: string;
    url?: string;
    side_by_side?: boolean;
    confirmed?: boolean;
  }): Promise<{ ok: boolean; session: BrowserCdpSession }> {
    return this.req('/api/browser/session/open', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
  }

  async smartConnectBrowser(payload?: {
    profile_id?: string;
    bot_id?: string;
    url?: string;
    side_by_side?: boolean;
    grant_session_allow?: boolean;
  }): Promise<{
    ok: boolean;
    connected: boolean;
    mode?: string;
    session_allowed?: boolean;
    needs_profile_selection?: boolean;
    needs_session_permission?: boolean;
    profile?: BrowserProfileRecord;
    profiles?: BrowserProfileRecord[];
    session?: BrowserCdpSession | null;
    inspect?: BrowserInspectSnapshot;
    message?: string;
    cookie_encryption_note?: string;
    real_chrome_cdp_url?: string;
    real_chrome_hint?: string;
  }> {
    return this.req('/api/browser/smart-connect', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
  }

  async allowBrowserSession(payload: {
    profile_id: string;
    bot_id?: string;
    persist?: boolean;
  }): Promise<{ ok: boolean; profile_id: string; session_allowed: boolean; session_allowed_profiles: string[] }> {
    return this.req('/api/browser/session-allow', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async handoffActiveRunsToCloud(keepalive = false): Promise<{ ok: boolean; handed_off: number }> {
    return this.req('/api/cloud-runs/handoff', {
      method: 'POST',
      body: '{}',
      keepalive,
    } as RequestInit);
  }

  async closeBrowserSession(): Promise<{ ok: boolean; closed?: boolean }> {
    return this.req('/api/browser/session/close', { method: 'POST' });
  }

  async resumeBrowserHandover(payload?: {
    run_id?: string;
    note?: string;
    notes?: string;
  }): Promise<{ ok: boolean; resumed_run_ids: string[] }> {
    return this.req('/api/browser/handover/resume', {
      method: 'POST',
      body: JSON.stringify({
        run_id: payload?.run_id,
        note: payload?.note ?? payload?.notes,
      }),
    });
  }

  async inspectBrowserSession(): Promise<{ inspect: BrowserInspectSnapshot }> {
    return this.req('/api/browser/inspect');
  }

  async clearBrowserInspect(): Promise<{ ok: boolean }> {
    return this.req('/api/browser/inspect/clear', { method: 'POST' });
  }

  async startElementPicker(payload?: {
    target?: string;
    url?: string;
  }): Promise<{ ok: boolean; active: boolean }> {
    const body: Record<string, string> = {};
    if (payload?.url) body.url = payload.url;
    if (payload?.target) body.target = payload.target;
    return this.req('/api/browser/picker/start', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async getElementPickerResult(
    workspaceRoot?: string | null,
  ): Promise<{ picked: PickerPollResult }> {
    const qs = workspaceRoot
      ? `?workspace_root=${encodeURIComponent(workspaceRoot)}`
      : '';
    return this.req(`/api/browser/picker/result${qs}`);
  }

  async stopElementPicker(): Promise<{ ok: boolean; active: boolean }> {
    return this.req('/api/browser/picker/stop', { method: 'POST' });
  }

  async listBrowserTabs(): Promise<{ ok: boolean; tabs: BrowserTabInfo[] }> {
    return this.req('/api/browser/tabs');
  }

  async switchBrowserTab(targetId: string): Promise<{ ok: boolean; active_tab?: BrowserTabInfo }> {
    return this.req('/api/browser/tabs/switch', {
      method: 'POST',
      body: JSON.stringify({ target_id: targetId }),
    });
  }

  async newBrowserTab(url?: string): Promise<{ ok: boolean; tab?: BrowserTabInfo }> {
    return this.req('/api/browser/tabs/new', {
      method: 'POST',
      body: JSON.stringify(url ? { url } : {}),
    });
  }

  async closeBrowserTab(targetId: string): Promise<{ ok: boolean }> {
    return this.req('/api/browser/tabs/close', {
      method: 'POST',
      body: JSON.stringify({ target_id: targetId }),
    });
  }

  async browserSnapshotRefs(payload?: {
    profile_id?: string;
    url?: string;
  }): Promise<BrowserSnapshotRefsResponse> {
    return this.req('/api/browser/snapshot-refs', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    });
  }

  async verifyBrowserUi(payload?: {
    url?: string;
    profile_id?: string;
    confirmed?: boolean;
    workspace_root?: string;
    viewports?: unknown;
  }): Promise<{ verify: UiVerifyReport }> {
    const body = JSON.stringify({
      url: payload?.url,
      profile_id: payload?.profile_id,
      confirmed: payload?.confirmed,
      workspace_root: payload?.workspace_root,
      viewports: payload?.viewports,
    });
    try {
      return await this.req('/api/browser/verify-ui', {
        method: 'POST',
        body,
      });
    } catch (err) {
      if (err instanceof RuntimeApiError && (err.status === 404 || err.status === 405)) {
        return this.req('/api/browser/verify', {
          method: 'POST',
          body,
        });
      }
      throw err;
    }
  }

  async getRunFilmstrip(
    runId: string,
  ): Promise<{ run_id: string; frames: ActionFrameItem[] }> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}/filmstrip`);
  }

  getArtifactRawUrl(artifactIdOrPath: string): string {
    const trimmed = String(artifactIdOrPath || '').trim();
    if (!trimmed) return '';
    const base = this.conn.baseUrl.replace(/\/+$/, '');
    const rawPath = trimmed.startsWith('/api/')
      ? `${base}${trimmed}`
      : /^https?:\/\//i.test(trimmed)
        ? trimmed
        : `${base}/api/artifacts/${encodeURIComponent(trimmed)}/raw`;
    if (!this.conn.token) return rawPath;
    if (!rawPath.startsWith(base) || /[?&]token=/.test(rawPath)) {
      return rawPath;
    }
    const sep = rawPath.includes('?') ? '&' : '?';
    return `${rawPath}${sep}token=${encodeURIComponent(this.conn.token)}`;
  }

  // --- Parallel Runs Queue & Workspace Rules ---

  async getRunQueue(convId?: string | null): Promise<{ queue: QueuedRunInfo[] }> {
    const qs = convId ? `?conversation_id=${encodeURIComponent(convId)}` : '';
    return this.req(`/api/runs/queue${qs}`);
  }

  async cancelQueuedRun(
    runId: string,
  ): Promise<{ ok: boolean; removed: boolean; run_id: string }> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}/queue`, {
      method: 'DELETE',
    });
  }

  async cancelRun(runId: string): Promise<{ ok: boolean }> {
    return this.req('/api/runs/' + encodeURIComponent(runId) + '/cancel', { method: 'POST' });
  }

  async steerRun(
    runId: string,
    message: string,
    source?: "voice" | "text",
  ): Promise<{ ok: boolean; run_id: string; queued: boolean }> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ message, source }),
    });
  }

  async getWorkspaceRules(workspaceRoot: string): Promise<WorkspaceRulesResponse> {
    return this.req(
      `/api/workspaces/rules?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async getWorkspacePrompts(
    workspaceRoot: string,
  ): Promise<{ prompts: WorkspacePromptCommand[] }> {
    if (!workspaceRoot.trim()) return { prompts: [] };
    return this.req(
      `/api/workspaces/prompts?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async saveWorkspaceRules(
    workspaceRoot: string,
    content: string,
  ): Promise<{ ok: boolean; path: string; bytes: number }> {
    return this.req('/api/workspaces/rules', {
      method: 'PUT',
      body: JSON.stringify({ workspace_root: workspaceRoot, content }),
    });
  }

  // --- Safe Undo, Visual Diffs, @Context, Ports ---

  async getRunDiffs(runId: string): Promise<{ diffs: RunFileDiffItem[] }> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}/diffs`);
  }

  async getConversationDiffs(convId: string): Promise<{ diffs: RunFileDiffItem[] }> {
    return this.req(`/api/conversations/${encodeURIComponent(convId)}/diffs`);
  }

  async getWorkspaceDiffs(
    workspaceRoot: string,
  ): Promise<{ diffs: RunFileDiffItem[]; latest_run_id?: string | null }> {
    if (!workspaceRoot.trim()) return { diffs: [], latest_run_id: null };
    return this.req(`/api/workspaces/diffs?workspace_root=${encodeURIComponent(workspaceRoot)}`);
  }

  async undoRunChanges(runId: string, path?: string): Promise<UndoRunResult> {
    try {
      return await this.req<UndoRunResult>(
        `/api/runs/${encodeURIComponent(runId)}/undo`,
        {
          method: 'POST',
          body: JSON.stringify(path ? { path } : {}),
        },
      );
    } catch (err: any) {
      if (
        err instanceof RuntimeApiError &&
        err.status === 409 &&
        err.data &&
        Array.isArray(err.data.conflicts)
      ) {
        return err.data as UndoRunResult;
      }
      throw err;
    }
  }

  async getWorkspaceErrors(
    workspaceRoot?: string | null,
  ): Promise<{ errors: WorkspaceErrorEntry[] }> {
    const qs = workspaceRoot
      ? `?workspace_root=${encodeURIComponent(workspaceRoot)}`
      : '';
    return this.req(`/api/workspaces/errors${qs}`);
  }

  async getWorkspaceGit(workspaceRoot: string): Promise<WorkspaceGitInfo> {
    return this.req(
      `/api/workspaces/git?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async listPorts(): Promise<{ ports: ListeningPortInfo[] }> {
    return this.req('/api/ports');
  }

  async killPort(
    payload: number | { pid?: number; port?: number },
  ): Promise<{ ok: boolean; pid: number; process_name: string }> {
    let pid = typeof payload === 'number' ? payload : payload.pid;
    const port = typeof payload === 'number' ? undefined : payload.port;
    if (pid === undefined && port !== undefined) {
      const listed = await this.listPorts();
      const match = (listed.ports || []).find((p) => p.port === port);
      if (!match) {
        throw new Error(`No listening process found on port ${port}`);
      }
      pid = match.pid;
    }
    if (pid === undefined) {
      throw new Error('Either pid or port is required to kill a listening process');
    }
    return this.req('/api/ports/kill', {
      method: 'POST',
      body: JSON.stringify({ pid }),
    });
  }

  async probePort(
    portOrPayload: number | { port: number; host?: string },
  ): Promise<PortProbeResult> {
    const body =
      typeof portOrPayload === 'number'
        ? { port: portOrPayload }
        : { port: portOrPayload.port, host: portOrPayload.host };
    return this.req('/api/ports/probe', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // --- Documents (.xlsx / .pdf / .docx / .zip) ---

  async extractDocumentFile(
    file:
      | File
      | {
          path?: string;
          base64?: string;
          filename?: string;
          workspace_root?: string;
          extract_zip_to?: string;
        },
    options?: { workspace_root?: string; extract_zip_to?: string },
  ): Promise<{ document: DocumentExtractResult }> {
    const isDomFile = (v: unknown): v is File =>
      typeof File !== 'undefined' && v instanceof File;
    if (isDomFile(file)) {
      const form = new FormData();
      if (options?.workspace_root) {
        form.append('workspace_root', options.workspace_root);
      }
      if (options?.extract_zip_to) {
        form.append('extract_zip_to', options.extract_zip_to);
      }
      form.append('file', file, file.name);
      return this.req('/api/files/extract', {
        method: 'POST',
        body: form,
      });
    }
    return this.req('/api/files/extract', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: file.workspace_root ?? options?.workspace_root,
        extract_zip_to: file.extract_zip_to ?? options?.extract_zip_to,
        path: file.path,
        base64: file.base64,
        filename: file.filename,
      }),
    });
  }

  async batchProcessDocuments(
    payload:
      | File[]
      | {
          workspace_root?: string;
          paths?: string[];
          files?: { filename: string; base64: string }[];
          extract_zip_to?: string;
        },
    options?: { workspace_root?: string; extract_zip_to?: string },
  ): Promise<{ results: BatchDocumentResultItem[] }> {
    if (Array.isArray(payload)) {
      const form = new FormData();
      if (options?.workspace_root) {
        form.append('workspace_root', options.workspace_root);
      }
      for (const f of payload) {
        form.append('file', f, f.name);
      }
      return this.req('/api/files/batch', {
        method: 'POST',
        body: form,
      });
    }
    return this.req('/api/files/batch', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: payload.workspace_root ?? options?.workspace_root,
        extract_zip_to: payload.extract_zip_to ?? options?.extract_zip_to,
        paths: payload.paths ?? [],
        files: payload.files ?? [],
      }),
    });
  }

  // --- CI Diagnostics ---

  async listCiRuns(
    workspaceRoot: string,
    apiBase?: string,
  ): Promise<CiRunsResponse> {
    const params = new URLSearchParams({ workspace_root: workspaceRoot });
    if (apiBase) params.set('api_base', apiBase);
    return this.req(`/api/ci/runs?${params.toString()}`);
  }

  async diagnoseCiRun(
    runId: number | string,
    workspaceRoot: string,
    apiBase?: string,
  ): Promise<{ diagnosis: CiDiagnosisReport }> {
    const params = new URLSearchParams({ workspace_root: workspaceRoot });
    if (apiBase) params.set('api_base', apiBase);
    return this.req(
      `/api/ci/runs/${encodeURIComponent(String(runId))}/diagnose?${params.toString()}`,
    );
  }

  // --- HTTP API Tester ---

  async discoverHttpEndpoints(
    workspaceRoot: string,
  ): Promise<{ endpoints: DiscoveredHttpEndpoint[] }> {
    return this.req(
      `/api/http/endpoints?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async sendHttpRequest(reqInput: HttpRequestInput): Promise<HttpRequestResult> {
    return this.req('/api/http/request', {
      method: 'POST',
      body: JSON.stringify(reqInput),
    });
  }

  async getHttpHistory(
    workspaceRoot?: string | null,
    limit?: number,
  ): Promise<{ history: HttpHistoryItem[] }> {
    const params = new URLSearchParams();
    if (workspaceRoot) params.set('workspace_root', workspaceRoot);
    if (limit !== undefined) params.set('limit', String(limit));
    const qs = params.toString();
    return this.req(`/api/http/history${qs ? `?${qs}` : ''}`);
  }

  async deleteHttpHistory(id: string): Promise<{ ok: boolean; id: string }> {
    return this.req(`/api/http/history/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // --- DB Explorer ---

  async listDbConnections(
    workspaceRoot?: string | null,
  ): Promise<{
    connections: SavedDbConnection[];
    discovered: DiscoveredDbCandidate[];
  }> {
    const qs = workspaceRoot
      ? `?workspace_root=${encodeURIComponent(workspaceRoot)}`
      : '';
    return this.req(`/api/db/connections${qs}`);
  }

  async createDbConnection(payload: {
    name: string;
    kind?: string;
    url: string;
    workspace_root?: string | null;
  }): Promise<{ connection: SavedDbConnection }> {
    return this.req('/api/db/connections', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deleteDbConnection(id: string): Promise<{ ok: boolean; id: string }> {
    return this.req(`/api/db/connections/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async listDbTables(
    target: string | DbTargetRef,
  ): Promise<{ tables: DbTableInfo[] }> {
    const body =
      typeof target === 'string' ? { connection_id: target } : target;
    return this.req('/api/db/tables', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async getDbRows(
    targetOrReq: string | DbRowsRequest,
    table?: string,
    limit = 50,
    offset = 0,
  ): Promise<DbRowsResponse> {
    const body: DbRowsRequest =
      typeof targetOrReq === 'string'
        ? { connection_id: targetOrReq, table: table || '', limit, offset }
        : targetOrReq;
    return this.req('/api/db/rows', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async runDbQuery(
    target: string | DbTargetRef,
    sql: string,
    confirmed = false,
  ): Promise<DbQueryResult> {
    const base =
      typeof target === 'string' ? { connection_id: target } : target;
    return this.req('/api/db/query', {
      method: 'POST',
      body: JSON.stringify({ ...base, sql, confirmed }),
    });
  }

  // --- .env Vault & Secret Leak Guard ---

  async getVaultEnv(
    workspaceRoot: string,
  ): Promise<{ overview: VaultEnvOverview }> {
    return this.req(
      `/api/vault/env?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async saveVaultEnv(
    workspaceRoot: string,
    entries: EnvWriteEntry[],
    file?: string,
    options?: {
      sync_example?: boolean;
      ensure_gitignore?: boolean;
      store_in_vault?: boolean;
    },
  ): Promise<{ overview: VaultEnvOverview }> {
    return this.req('/api/vault/env', {
      method: 'PUT',
      body: JSON.stringify({
        workspace_root: workspaceRoot,
        file,
        entries,
        sync_example: options?.sync_example ?? true,
        ensure_gitignore: options?.ensure_gitignore ?? true,
        store_in_vault: options?.store_in_vault ?? true,
      }),
    });
  }

  async revealVaultEnvKey(
    workspaceRoot: string,
    key: string,
    file?: string,
    vaultId?: string,
  ): Promise<{ key: string; value: string }> {
    return this.req('/api/vault/env/reveal', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: workspaceRoot,
        file,
        key,
        vault_id: vaultId,
      }),
    });
  }

  async scanSecretLeaks(
    workspaceRoot: string,
  ): Promise<{ report: LeakScanReport }> {
    return this.req('/api/vault/leak-scan', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: workspaceRoot }),
    });
  }

  async togglePrePushHook(
    workspaceRoot: string,
    install = true,
  ): Promise<{ ok: boolean; hook_path: string; installed?: boolean }> {
    return this.req('/api/vault/pre-push-hook', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: workspaceRoot, install }),
    });
  }

  // --- M2-M4: Merge Conflicts, Interactive Terminal, Compare Arena, Save Skill, Analytics, Worktrees, Checkpoints, External Edits ---

  async getWorkspaceConflicts(
    workspaceRoot: string,
  ): Promise<{ ok?: boolean; workspace_root?: string; conflicts: WorkspaceConflictFile[] }> {
    if (!workspaceRoot.trim()) return { conflicts: [] };
    return this.req(
      `/api/workspaces/git/conflicts?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async resolveWorkspaceConflict(
    payload: ResolveConflictPayload,
  ): Promise<{
    ok: boolean;
    applied?: boolean;
    path?: string;
    remaining_conflicts?: number;
    resolved_content?: string;
    resolved_text?: string;
    resolution?: string;
  }> {
    return this.req('/api/workspaces/git/resolve-conflict', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getTerminalWsUrl(
    workspaceRoot: string,
    shell: 'powershell' | 'cmd' = 'powershell',
  ): string {
    const base = this.conn.baseUrl.replace(/\/+$/, '').replace(/^http/i, 'ws');
    const qs = new URLSearchParams();
    if (this.conn.token) {
      qs.set('token', this.conn.token);
    }
    if (workspaceRoot.trim()) {
      qs.set('workspace_root', workspaceRoot);
    }
    qs.set('shell', shell);
    return `${base}/api/terminal/ws?${qs.toString()}`;
  }

  async compareRuns(payload: {
    conversation_id?: string | null;
    workspace_root?: string | null;
    prompt: string;
    candidate_a: CompareCandidateSpec;
    candidate_b: CompareCandidateSpec;
  }): Promise<CompareRunsResponse> {
    return this.req('/api/runs/compare', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async applyCompareWinner(
    arenaId: string,
    payload: {
      winner: 'a' | 'b';
      conversation_id?: string | null;
      workspace_root?: string | null;
    },
  ): Promise<{
    ok: boolean;
    winner: 'a' | 'b';
    applied_files?: string[];
    changed_files?: string[];
    run_id?: string | null;
    assistant_message?: ChatMessage | null;
  }> {
    return this.req(`/api/runs/compare/${encodeURIComponent(arenaId)}/apply-winner`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async saveWorkflowAsSkill(
    payload: SaveSkillPayload,
  ): Promise<{ ok: boolean; skill?: any; schedule?: any; path?: string; skill_path?: string }> {
    return this.req('/api/workflows/save-skill', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getAnalytics(params: {
    days: 7 | 30;
    workspace_root?: string | null;
  }): Promise<AnalyticsResponse> {
    const qs = new URLSearchParams({ days: String(params.days) });
    if (params.workspace_root && params.workspace_root.trim()) {
      qs.set('workspace_root', params.workspace_root);
    }
    return this.req(`/api/analytics?${qs.toString()}`);
  }

  async getDiagnosticsTraces(params?: {
    trace_id?: string;
    stage?: string;
    min_ms?: number;
    limit?: number;
  }): Promise<{ traces: DiagnosticTraceItem[]; total?: number }> {
    const qs = new URLSearchParams();
    if (params?.trace_id && params.trace_id.trim()) qs.set('trace_id', params.trace_id.trim());
    if (params?.stage && params.stage.trim()) qs.set('stage', params.stage.trim());
    if (typeof params?.min_ms === 'number' && Number.isFinite(params.min_ms) && params.min_ms > 0) {
      qs.set('min_ms', String(Math.round(params.min_ms)));
    }
    if (typeof params?.limit === 'number' && Number.isFinite(params.limit) && params.limit > 0) {
      qs.set('limit', String(Math.round(params.limit)));
    }
    const query = qs.toString();
    return this.req(`/api/diagnostics/traces${query ? `?${query}` : ''}`);
  }

  async listWorktrees(
    workspaceRoot: string,
  ): Promise<{ ok?: boolean; worktrees: WorktreeInfo[] }> {
    if (!workspaceRoot.trim()) return { worktrees: [] };
    return this.req(
      `/api/workspaces/worktrees?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async mergeWorktree(payload: {
    workspace_root: string;
    worktree_id: string;
  }): Promise<{
    ok: boolean;
    merged?: boolean;
    branch?: string;
    conflicts?: WorkspaceConflictFile[] | string[];
    conflict_files?: string[];
    error?: string;
    message?: string;
  }> {
    return this.req('/api/workspaces/worktrees/merge', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deleteWorktree(
    id: string,
    workspaceRoot: string,
  ): Promise<{ ok: boolean; removed?: boolean }> {
    const qs = workspaceRoot.trim()
      ? `?workspace_root=${encodeURIComponent(workspaceRoot)}`
      : '';
    return this.req(`/api/workspaces/worktrees/${encodeURIComponent(id)}${qs}`, {
      method: 'DELETE',
    });
  }

  async listCheckpoints(
    workspaceRoot: string,
  ): Promise<{ ok?: boolean; checkpoints: CheckpointInfo[] }> {
    if (!workspaceRoot.trim()) return { checkpoints: [] };
    return this.req(
      `/api/workspaces/checkpoints?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async createCheckpoint(payload: {
    workspace_root: string;
    name: string;
  }): Promise<{ ok: boolean; checkpoint: CheckpointInfo }> {
    return this.req('/api/workspaces/checkpoints', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async diffCheckpoint(
    id: string,
    workspaceRoot: string,
  ): Promise<{
    ok?: boolean;
    checkpoint_id?: string;
    diff: string;
    files?: { path: string; status: string }[];
  }> {
    const qs = workspaceRoot.trim()
      ? `?workspace_root=${encodeURIComponent(workspaceRoot)}`
      : '';
    return this.req(
      `/api/workspaces/checkpoints/${encodeURIComponent(id)}/diff${qs}`,
    );
  }

  async restoreCheckpoint(
    id: string,
    workspaceRoot: string,
  ): Promise<{ ok: boolean; restored_files?: string[]; message?: string }> {
    return this.req(
      `/api/workspaces/checkpoints/${encodeURIComponent(id)}/restore`,
      {
        method: 'POST',
        body: JSON.stringify({ workspace_root: workspaceRoot }),
      },
    );
  }

  async deleteCheckpoint(
    id: string,
    workspaceRoot: string,
  ): Promise<{ ok: boolean; deleted?: boolean }> {
    const qs = workspaceRoot.trim()
      ? `?workspace_root=${encodeURIComponent(workspaceRoot)}`
      : '';
    return this.req(
      `/api/workspaces/checkpoints/${encodeURIComponent(id)}${qs}`,
      { method: 'DELETE' },
    );
  }

  async getExternalEdits(
    workspaceRoot: string,
  ): Promise<{ ok?: boolean; external_edits: ExternalEditItem[]; edits?: ExternalEditItem[] }> {
    if (!workspaceRoot.trim()) return { external_edits: [] };
    return this.req(
      `/api/workspaces/external-edits?workspace_root=${encodeURIComponent(workspaceRoot)}`,
    );
  }

  async ackExternalEdits(
    workspaceRoot: string,
    paths?: string[],
  ): Promise<{ ok: boolean; remaining?: number }> {
    return this.req('/api/workspaces/external-edits/ack', {
      method: 'POST',
      body: JSON.stringify({
        workspace_root: workspaceRoot,
        ...(paths && paths.length > 0 ? { paths } : {}),
      }),
    });
  }

  async removeWorkspace(opts: {
    id?: string;
    root_path?: string;
  }): Promise<{ ok: boolean; removed: boolean; id?: string; root_path?: string | null; disk_deleted?: boolean }> {
    if (opts.id && !opts.root_path) {
      return this.req(`/api/workspaces/${encodeURIComponent(opts.id)}`, { method: 'DELETE' });
    }
    return this.req('/api/workspaces/remove', {
      method: 'POST',
      body: JSON.stringify(opts),
    });
  }

  async getChromeExtensionStatus(): Promise<{
    ok: boolean;
    installed: boolean;
    effective_connected?: boolean;
    extension_dir: string;
    runtime_port: number;
    bridge: {
      connected: boolean;
      last_seen_at?: string | null;
      active_url?: string | null;
      active_title?: string | null;
      extension_version?: string | null;
    };
    remote_debugging?: {
      connected: boolean;
      available?: boolean;
      requires_connect?: boolean;
      browser_family?: string | null;
      port?: number | null;
      active_url?: string | null;
      active_title?: string | null;
    };
  }> {
    return this.req('/api/chrome-extension/status');
  }

  async connectChromeRemoteDebugging(): Promise<{
    ok: boolean;
    installed: boolean;
    effective_connected?: boolean;
    extension_dir: string;
    runtime_port: number;
    bridge: {
      connected: boolean;
      last_seen_at?: string | null;
      active_url?: string | null;
      active_title?: string | null;
      extension_version?: string | null;
    };
    remote_debugging?: {
      connected: boolean;
      available?: boolean;
      requires_connect?: boolean;
      browser_family?: string | null;
      port?: number | null;
      active_url?: string | null;
      active_title?: string | null;
    };
  }> {
    return this.req('/api/chrome-extension/connect', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async extractChromeExtension(opts?: {
    profile_id?: string;
    launch_chrome?: boolean;
    mode?: 'extension' | 'remote_debugging';
  }): Promise<{
    ok: boolean;
    extension_dir: string;
    launched_chrome: boolean;
    executable_path?: string | null;
    message?: string;
    remote_debugging?: {
      connected: boolean;
      browser_family?: string | null;
      port?: number | null;
      active_url?: string | null;
      active_title?: string | null;
    };
  }> {
    return this.req('/api/chrome-extension/extract', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    });
  }

  resolveImageUrl(urlPath: string): string {
    const raw = (urlPath || '').trim();
    if (!raw) return '';
    if (
      raw.startsWith('data:') ||
      raw.startsWith('blob:') ||
      raw.startsWith('http://') ||
      raw.startsWith('https://')
    ) {
      return raw;
    }
    const cleanPath = raw.startsWith('/') ? raw : `/${raw}`;
    const full = `${this.conn.baseUrl.replace(/\/+$/, '')}${cleanPath}`;
    if (!this.conn.token) return full;
    const sep = full.includes('?') ? '&' : '?';
    return `${full}${sep}token=${encodeURIComponent(this.conn.token)}`;
  }

  async getImagesHealth(): Promise<ImageGenHealthInfo> {
    return this.req('/api/images/health');
  }

  async generateImages(payload: {
    prompt: string;
    n?: number;
    model?: string;
    provider?: string;
    save_to?: string;
    workspace_root?: string | null;
  }): Promise<{
    ok: boolean;
    id: string;
    prompt: string;
    model: string;
    provider: string;
    duration_ms: number;
    images: GeneratedImageItem[];
    quota?: any;
  }> {
    return this.req('/api/images/generate', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async saveGeneratedImage(payload: {
    filename: string;
    workspace_root?: string | null;
    relative_path?: string | null;
  }): Promise<{ ok: boolean; filename: string; saved_path: string }> {
    return this.req('/api/images/save', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async listCloudRuns(convId?: string | null): Promise<{ ok: boolean; cloud_runs: CloudRunLink[] }> {
    const qs = convId ? `?conversation_id=${encodeURIComponent(convId)}` : '';
    return this.req(`/api/cloud-runs${qs}`);
  }

  async syncCloudRuns(): Promise<{
    ok: boolean;
    report: CloudSyncReport;
    cloud_runs: CloudRunLink[];
  }> {
    return this.req('/api/cloud-runs/sync', { method: 'POST', body: '{}' });
  }

  async applyCloudPatches(
    runId: string,
    opts?: { patchIds?: string[]; reject?: boolean },
  ): Promise<{
    ok: boolean;
    cloud_run_id: string;
    applied_paths: string[];
    pending_patches: CloudPendingPatch[];
  }> {
    return this.req(`/api/cloud-runs/${encodeURIComponent(runId)}/apply-patches`, {
      method: 'POST',
      body: JSON.stringify({
        patch_ids: opts?.patchIds,
        reject: Boolean(opts?.reject),
      }),
    });
  }

  async getHarnessSummary(workspaceRoot?: string | null): Promise<HarnessSummaryResponse> {
    const qs =
      workspaceRoot && workspaceRoot.trim()
        ? `?workspace_root=${encodeURIComponent(workspaceRoot)}`
        : '';
    return this.req(`/api/harness/summary${qs}`);
  }

  async addHarnessInstinct(payload: {
    workspace_root?: string | null;
    bot_id?: string | null;
    trigger_pattern: string;
    lesson: string;
    confidence?: number;
  }): Promise<{ ok: boolean; instinct: HarnessInstinct }> {
    return this.req('/api/harness/instincts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deleteHarnessInstinct(id: string): Promise<{ ok: boolean; deleted: boolean }> {
    return this.req(`/api/harness/instincts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async promoteInstinctToSkill(
    id: string,
    workspaceRoot?: string | null,
  ): Promise<{ ok: boolean; instinct_id: string; skill_name: string; skill_path: string }> {
    return this.req(`/api/harness/instincts/${encodeURIComponent(id)}/promote`, {
      method: 'POST',
      body: JSON.stringify({ workspace_root: workspaceRoot || undefined }),
    });
  }

  async runHarnessSelfAudit(
    workspaceRoot?: string | null,
  ): Promise<{ ok: boolean; audit: HarnessAuditReport }> {
    return this.req('/api/harness/self-audit', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: workspaceRoot || undefined }),
    });
  }

  async upsertHarnessHook(payload: {
    id?: string;
    workspace_root?: string | null;
    stage: 'pre_tool' | 'post_edit' | 'pre_done' | 'config';
    name: string;
    tool_pattern?: string;
    command?: string | null;
    action?: string;
    enabled?: boolean;
  }): Promise<{ ok: boolean; id: string; hooks: HarnessHookRule[] }> {
    return this.req('/api/harness/hooks', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deleteHarnessHook(id: string): Promise<{ ok: boolean; deleted: boolean }> {
    return this.req(`/api/harness/hooks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async stopBackgroundShell(shellId: string): Promise<{ ok: boolean; shell_id: string; status: string }> {
    return this.req(`/api/harness/bg-shells/${encodeURIComponent(shellId)}/stop`, {
      method: 'POST',
      body: '{}',
    });
  }

  async listConversationFeedback(
    conversationId: string,
  ): Promise<{ ok: boolean; feedback: Record<string, MessageFeedbackRecord> }> {
    return this.req(
      `/api/harness/feedback?conversation_id=${encodeURIComponent(conversationId)}`,
    );
  }

  async recordMessageFeedback(
    messageId: string,
    payload: { vote: 'up' | 'down'; note?: string; workspace_root?: string | null },
  ): Promise<{ ok: boolean; message_id: string; vote: 'up' | 'down'; instinct?: HarnessInstinct | null }> {
    return this.req(`/api/messages/${encodeURIComponent(messageId)}/feedback`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getBotEvolutionProposal(
    botId: string,
    workspaceRoot?: string | null,
  ): Promise<BotEvolutionProposal> {
    const qs =
      workspaceRoot && workspaceRoot.trim()
        ? `?workspace_root=${encodeURIComponent(workspaceRoot)}`
        : '';
    return this.req(`/api/bots/${encodeURIComponent(botId)}/evolution-proposal${qs}`);
  }

  async applyBotEvolutionProposal(
    botId: string,
    proposedPrompt: string,
  ): Promise<{ ok: boolean; bot_id: string; prompt_chars: number }> {
    return this.req(`/api/bots/${encodeURIComponent(botId)}/evolution-apply`, {
      method: 'POST',
      body: JSON.stringify({ proposed_prompt: proposedPrompt }),
    });
  }

  async listWorkspaceArtifacts(opts?: {
    workspaceRoot?: string | null;
    conversationId?: string | null;
    limit?: number;
  }): Promise<{ ok: boolean; artifacts: WorkspaceArtifactRecord[] }> {
    const qs = new URLSearchParams();
    if (opts?.workspaceRoot?.trim()) qs.set('workspace_root', opts.workspaceRoot.trim());
    if (opts?.conversationId?.trim()) qs.set('conversation_id', opts.conversationId.trim());
    if (opts?.limit) qs.set('limit', String(opts.limit));
    const q = qs.toString();
    return this.req(`/api/workspace-artifacts${q ? `?${q}` : ''}`);
  }

  async createWorkspaceArtifact(payload: {
    workspace_root?: string | null;
    conversation_id?: string | null;
    run_id?: string | null;
    artifact_type?: string;
    title: string;
    summary?: string;
    content_md: string;
    request_feedback?: boolean;
    mirror_to_workspace?: boolean;
  }): Promise<{ ok: boolean; artifact: WorkspaceArtifactRecord }> {
    return this.req('/api/workspace-artifacts', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getWorkspaceArtifact(id: string): Promise<{ ok: boolean; artifact: WorkspaceArtifactRecord }> {
    return this.req(`/api/workspace-artifacts/${encodeURIComponent(id)}`);
  }

  async reviewWorkspaceArtifact(
    id: string,
    decision: 'approve' | 'request_changes',
    note?: string,
  ): Promise<{ ok: boolean; artifact: WorkspaceArtifactRecord }> {
    return this.req(`/api/workspace-artifacts/${encodeURIComponent(id)}/review`, {
      method: 'POST',
      body: JSON.stringify({ decision, ...(note?.trim() ? { note: note.trim() } : {}) }),
    });
  }

  async getMissionControl(workspaceRoot?: string | null): Promise<MissionControlSnapshot> {
    const qs =
      workspaceRoot && workspaceRoot.trim()
        ? `?workspace_root=${encodeURIComponent(workspaceRoot.trim())}`
        : '';
    return this.req(`/api/mission-control${qs}`);
  }

  async getCloudRunsHealth(): Promise<CloudRunsHealthSnapshot> {
    return this.req('/api/cloud-runs/health');
  }

  async stopMissionBgShell(shellId: string): Promise<{ ok: boolean; shell_id: string; status: string }> {
    return this.req('/api/mission-control/bg-shell/stop', {
      method: 'POST',
      body: JSON.stringify({ shell_id: shellId }),
    });
  }

  async listKnowledge(
    workspaceRoot?: string | null,
    query?: string,
  ): Promise<{ ok: boolean; items: WorkspaceKnowledgeRecord[] }> {
    const qs = new URLSearchParams();
    if (workspaceRoot?.trim()) qs.set('workspace_root', workspaceRoot.trim());
    if (query?.trim()) qs.set('query', query.trim());
    const q = qs.toString();
    return this.req(`/api/knowledge${q ? `?${q}` : ''}`);
  }

  async saveKnowledge(payload: {
    workspace_root?: string | null;
    category?: string;
    title: string;
    content: string;
    tags?: string[];
    confidence?: number;
  }): Promise<{ ok: boolean; item: WorkspaceKnowledgeRecord }> {
    return this.req('/api/knowledge', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async deleteKnowledge(id: string): Promise<{ ok: boolean; deleted: boolean }> {
    return this.req(`/api/knowledge/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }

  async distillAgentsMd(workspaceRoot: string): Promise<{ ok: boolean; path: string; entries_written: number; bytes: number }> {
    return this.req('/api/knowledge/distill', {
      method: 'POST',
      body: JSON.stringify({ workspace_root: workspaceRoot }),
    });
  }

  async listWorkflows(workspaceRoot?: string | null): Promise<{ ok: boolean; workflows: WorkflowRunRecord[] }> {
    const qs =
      workspaceRoot && workspaceRoot.trim()
        ? `?workspace_root=${encodeURIComponent(workspaceRoot.trim())}`
        : '';
    return this.req(`/api/workflows${qs}`);
  }

  async runWorkflow(payload: {
    workspace_root: string;
    name?: string;
    language?: string;
    script?: string;
    inputs?: Record<string, unknown>;
    stages?: Array<{ name: string; command: string; args?: string[]; parallel?: boolean }>;
  }): Promise<{ ok: boolean; workflow: WorkflowRunRecord }> {
    return this.req('/api/workflows/run', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async inspectMedia(payload: {
    workspace_root: string;
    path: string;
    mode?: 'metadata' | 'extract_frames';
    max_frames?: number;
    include_preview?: boolean;
  }): Promise<MediaInspectResult> {
    return this.req('/api/media/inspect', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async listCiWatches(workspaceRoot?: string | null): Promise<{ ok: boolean; sessions: CiWatchSessionRecord[] }> {
    const qs =
      workspaceRoot && workspaceRoot.trim()
        ? `?workspace_root=${encodeURIComponent(workspaceRoot.trim())}`
        : '';
    return this.req(`/api/ci/watch${qs}`);
  }

  async triggerCiWatch(payload: {
    workspace_root: string;
    action?: string;
    branch?: string;
    gh_run_id?: number;
    raw_log?: string;
  }): Promise<{ ok: boolean; session: CiWatchSessionRecord }> {
    return this.req('/api/ci/watch', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
}

export interface SkillInstallPayload {
  scope?: 'global' | 'workspace';
  workspace_root?: string | null;
  name: string;
  description: string;
  instructions: string;
}

export interface ConnectorPreset {
  id: string;
  name: string;
  description: string;
  transport: string;
  command_or_url: string;
  args: string[];
  category: string;
  provider_id?: string | null;
  connected?: boolean;
  suggested_secret_id?: string | null;
}

export interface FreePublicApiEntry {
  id: string;
  category: string;
  name: string;
  url: string;
  description: string;
  cors: string;
}

export interface FreeApiCallResult {
  ok: boolean;
  url: string;
  status: number;
  content_type: string;
  body: any;
  raw_preview: string;
}

export interface VoiceModelOption {
  id: string;
  label: string;
  provider: string;
  voices: string[];
  default_voice: string;
  pricing_note: string;
  response_format: string;
}

export interface VoiceTtsResult {
  model: string;
  voice: string;
  mime_type: string;
  audio_base64: string;
  data_url: string;
  byte_len: number;
  upstream: string;
}

export interface VoiceTranscriptResult {
  text: string;
  model_used: string;
  upstream: string;
}

export interface OverlayCaption {
  id?: string;
  text: string;
  duration_ms?: number;
  created_at_ms?: number;
  tone?: 'info' | 'action' | 'success' | 'warn' | string;
}

export interface ComputerPermissionsInfo {
  ok?: boolean;
  screen_capture_ready?: boolean;
  capture_backend?: string;
  dxgi_ready?: boolean;
  gdi_fallback_ready?: boolean;
  is_elevated?: boolean;
  uipi_restricted?: boolean;
  microphone_settings_uri?: string;
  message?: string;
}

export interface ComputerAnnotation {
  id?: string;
  kind?: 'spotlight' | 'circle' | 'box' | 'arrow' | 'callout' | 'step_badge' | 'caption' | string;
  shape?: 'spotlight' | 'circle' | 'box' | 'arrow' | 'callout' | 'step_badge' | 'caption' | string;
  x: number;
  y: number;
  w?: number;
  h?: number;
  width?: number;
  height?: number;
  x2?: number;
  y2?: number;
  to_x?: number;
  to_y?: number;
  label?: string;
  color?: string;
  ttl_ms?: number;
  created_at_ms?: number;
  step_number?: number;
}

export interface PhoneDeviceInfo {
  id: string;
  serial?: string | null;
  name: string;
  model: string;
  android_version?: string | null;
  adb_state?: string | null;
  battery_pct?: number | null;
  charging: boolean;
  torch_on?: boolean | null;
  local_ip?: string | null;
  lan_port: number;
  companion_installed: boolean;
  companion_version?: string | null;
  companion_reachable: boolean;
  accessibility_enabled: boolean;
  cloud_device_id?: string | null;
  cloud_online: boolean;
  preferred_transport: 'usb_adb' | 'wifi_lan' | 'cloud_relay' | 'offline' | string;
  available_transports: string[];
  foreground_app?: string | null;
  last_seen_at: string;
}

export interface PhoneSavedOfflineDevice {
  id: string;
  name: string;
  model: string;
  local_ip?: string | null;
  last_seen_at: string;
  preferred_transport: string;
}

export interface PhoneQrSession {
  ok: boolean;
  qr_uri: string;
  qr_svg: string;
  ips: string[];
  lan_port: number;
  desktop_id: string;
  desktop_name: string;
  expires_at: string;
  expires_in_secs: number;
  claimed_device_id?: string | null;
}

export interface PhoneStatusSnapshot {
  adb_installed: boolean;
  adb_path?: string | null;
  apk_available: boolean;
  apk_path?: string | null;
  auto_install_apk: boolean;
  devices: PhoneDeviceInfo[];
  saved_offline_devices?: PhoneSavedOfflineDevice[];
}

export interface BotComputerState {
  active: boolean;
  mode: 'browser' | 'win32_desktop' | string;
  phase?: 'idle' | 'planning' | 'executing' | 'verifying' | 'error' | string;
  glow_mode?: 'none' | 'blue' | string;
  cursor_speed?: 'deliberate' | 'instant' | 'guided' | string;
  paused_by_user_takeover?: boolean;
  frame_seq?: number;
  uipi_blocked?: boolean;
  notice_kind?: 'uipi' | 'takeover' | 'degraded_fallback' | 'verification' | string | null;
  notice_message?: string | null;
  verification_mode?: 'uia' | 'vision' | 'cdp' | string | null;
  changed?: boolean;
  abort_requested?: boolean;
  caption?: OverlayCaption | null;
  annotations?: ComputerAnnotation[];
  skydive_live?: boolean;
  stream_fps?: number;
  last_frame_kb?: number;
  last_capture_ms?: number;
  last_action_ms?: number;
  active_gear?: 'reflex' | 'fast' | 'live' | string;
  speculative_target_x?: number | null;
  speculative_target_y?: number | null;
  live_transcript?: string | null;
  frames_suppressed?: number;
  voice_hold_active?: boolean;
  gliding?: boolean;
  desktop_name: string;
  visible_in_ui: boolean;
  active_window_title: string;
  active_url: string;
  cursor_x: number;
  cursor_y: number;
  screen_cursor_x?: number;
  screen_cursor_y?: number;
  relative_cursor_x?: number;
  relative_cursor_y?: number;
  mon_x?: number;
  mon_y?: number;
  mon_width?: number;
  mon_height?: number;
  mon_scale?: number;
  monitor_origin_x?: number;
  monitor_origin_y?: number;
  origin_x?: number;
  origin_y?: number;
  cursor_action?: string;
  action_badge?: string;
  active_bot_name?: string;
  width: number;
  height: number;
  screenshot_data_url: string | null;
  accessibility_summary: string;
  verified_text?: string | null;
  verification_ok?: boolean | null;
  recent_actions: string[];
  updated_at: string;
}

export interface PetStatusInfo {
  bot_id: string;
  bot_name: string;
  avatar: { shape: string; finish: string } | string | null;
  mood: string;
  run: {
    id: string;
    conversation_id: string;
    status: string;
    goal?: string;
    ended_at?: string | null;
  } | null;
  latest_reply: {
    conversation_id: string;
    preview: string;
    created_at: string;
  } | null;
  computer_active: boolean;
  computer_visible: boolean;
}

export const isTauriEnvironment = (): boolean =>
  typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);

export async function openMainWindowFromPet(conversationId?: string | null): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('open_main_window', { conversationId: conversationId ?? null });
  } catch {}
}

export async function openSkydiveWindow(): Promise<boolean> {
  if (!isTauriEnvironment()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('open_skydive_window timed out after 3500ms')), 3500);
    });
    try {
      await Promise.race([invoke('open_skydive_window'), timeout]);
      return true;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } catch (err) {
    console.warn('[Skydive] open_skydive_window failed:', err);
    return false;
  }
}

export async function closeSkydiveWindow(): Promise<boolean> {
  if (!isTauriEnvironment()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('close_skydive_window');
    return true;
  } catch {
    return false;
  }
}

export async function toggleSkydiveWindow(): Promise<boolean> {
  if (!isTauriEnvironment()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const visible = await invoke<boolean>('toggle_skydive_window');
    return Boolean(visible);
  } catch {
    return false;
  }
}

export async function setPetWindowVisible(visible: boolean): Promise<boolean> {
  if (!isTauriEnvironment()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('set_pet_visible', { visible });
  } catch {
    return false;
  }
}

export async function getPetWindowVisible(): Promise<boolean> {
  if (!isTauriEnvironment()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('is_pet_visible');
  } catch {
    return false;
  }
}

export async function setComputerOverlayVisible(visible: boolean): Promise<boolean> {
  if (!isTauriEnvironment()) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('set_computer_overlay_visible', { visible });
  } catch {
    return false;
  }
}

export async function prepareSidecarForRestartOrUpdate(): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('prepare_for_update');
  } catch {}
}

export async function recoverSidecarAfterFailedUpdate(): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('recover_sidecar_after_failed_update');
  } catch {}
}

export async function restartDesktopApp(client?: RuntimeApiClient | null): Promise<void> {
  if (!isTauriEnvironment()) {
    window.location.reload();
    return;
  }
  if (client) {
    await client.req('/api/system/shutdown', { method: 'POST' }).catch(() => {});
  }
  await prepareSidecarForRestartOrUpdate();
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('restart_app');
    return;
  } catch {}
  const { relaunch } = await import('@tauri-apps/plugin-process');
  await relaunch();
}

export async function relaunchAfterUpdate(): Promise<void> {
  if (!isTauriEnvironment()) {
    window.location.reload();
    return;
  }
  await prepareSidecarForRestartOrUpdate();
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('restart_app');
    return;
  } catch {}
  const { relaunch } = await import('@tauri-apps/plugin-process');
  await relaunch();
}

export function formatUpdateNotesSummary(notes?: string | null, maxLen = 130): string {
  const raw = String(notes || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return '';
  const cleanedLines = raw
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !/^#\s*Changelog\b/i.test(line) &&
        !/^##\s*\[\d+\.\d+\.\d+[^\]]*\]/.test(line),
    )
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*]\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim(),
    )
    .filter(Boolean);
  const joined = cleanedLines.join(' · ').replace(/\s+/g, ' ').trim();
  if (!joined) return '';
  if (joined.length <= maxLen) return joined;
  return `${joined.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function shouldRelaunchAfterTauriInstall(userAgent?: string): boolean {
  const ua =
    userAgent !== undefined
      ? userAgent
      : typeof navigator !== 'undefined'
        ? navigator.userAgent || ''
        : '';
  return !/\bWindows\b/i.test(ua);
}

export async function checkForUpdateUnified(client: RuntimeApiClient): Promise<UpdateCheckInfo> {
  if (isTauriEnvironment()) {
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = await check({ timeout: 8000 });
      if (update) {
        const rawUpdate = update as any;
        return {
          current_version: update.currentVersion || APP_VERSION,
          latest_version: update.version,
          has_update: true,
          notes: update.body || null,
          tauri_update: {
            version: update.version,
            body: update.body,
            download:
              typeof rawUpdate.download === 'function'
                ? (onEvent) => rawUpdate.download(onEvent)
                : undefined,
            install:
              typeof rawUpdate.install === 'function'
                ? () => rawUpdate.install()
                : undefined,
            downloadAndInstall: async (onEvent) => {
              if (typeof rawUpdate.download === 'function' && typeof rawUpdate.install === 'function') {
                await rawUpdate.download(onEvent);
                await prepareSidecarForRestartOrUpdate();
                await rawUpdate.install();
              } else {
                await prepareSidecarForRestartOrUpdate();
                await update.downloadAndInstall(onEvent);
              }
            },
          },
        };
      }
      // Tauri updater returned null: already up-to-date. Do NOT fall through to unauthenticated GitHub API rate limits.
      let installedVersion = APP_VERSION;
      try {
        const { getVersion } = await import('@tauri-apps/api/app');
        const v = await getVersion();
        if (v && typeof v === 'string') {
          installedVersion = v.replace(/^[vV]+/, '') || APP_VERSION;
        }
      } catch {
        // Fallback cleanly to compile-time APP_VERSION.
      }
      return {
        current_version: installedVersion,
        latest_version: installedVersion,
        has_update: false,
      };
    } catch {
      // Fallback cleanly to HTTP runtime endpoint only when Tauri updater check throws.
    }
  }
  try {
    const httpInfo = await client.checkUpdates();
    return {
      ...httpInfo,
      current_version: httpInfo.current_version || APP_VERSION,
      latest_version: httpInfo.latest_version || APP_VERSION,
    };
  } catch (err: any) {
    return {
      current_version: APP_VERSION,
      latest_version: APP_VERSION,
      has_update: false,
      error: err?.message ? String(err.message) : 'Failed to check updates',
    };
  }
}

export function normalizePreviewResponse(raw: any, workspaceRoot?: string | null): PreviewStatus {
  if (!raw) {
    return { active: false, url: null, port: null, command: null, logs: [] };
  }
  let session = raw.preview || null;
  if (!session && Array.isArray(raw.sessions)) {
    const normWs = (workspaceRoot || '').replace(/[\\/]+$/, '').toLowerCase();
    session =
      (normWs
        ? raw.sessions.find(
            (s: any) =>
              String(s?.workspace_root || '').replace(/[\\/]+$/, '').toLowerCase() === normWs &&
              String(s?.status || '').toLowerCase() === 'running',
          ) ||
          raw.sessions.find(
            (s: any) => String(s?.workspace_root || '').replace(/[\\/]+$/, '').toLowerCase() === normWs,
          )
        : null) ||
      raw.sessions.find((s: any) => String(s?.status || '').toLowerCase() === 'running') ||
      raw.sessions[0] ||
      null;
  }
  if (session) {
    const st = String(session.status || '').toLowerCase();
    const isActive = typeof session.active === 'boolean' ? session.active : st === 'running';
    return {
      active: isActive,
      id: session.id ?? null,
      workspace_root: session.workspace_root ?? null,
      url: session.url ?? null,
      port: session.port ?? null,
      command: session.command ?? null,
      status: session.status ?? null,
      logs: Array.isArray(session.logs) ? session.logs.map(String) : [],
    };
  }
  if (Array.isArray(raw.sessions)) {
    return { active: false, url: null, port: null, command: null, logs: [] };
  }
  return {
    active: Boolean(raw.active),
    id: raw.id ?? null,
    workspace_root: raw.workspace_root ?? null,
    url: raw.url ?? null,
    port: raw.port ?? null,
    command: raw.command ?? null,
    status: raw.status ?? null,
    logs: Array.isArray(raw.logs) ? raw.logs.map(String) : [],
  };
}

export function normalizeMemoryEntry(raw: any): MemoryEntry {
  return {
    id: String(raw?.id || ''),
    scope: String(raw?.scope || 'global'),
    key: raw?.key ? String(raw.key) : undefined,
    title: String(raw?.title || raw?.key || 'Rule'),
    value: raw?.value !== undefined ? String(raw.value) : undefined,
    content: String(raw?.content ?? raw?.value ?? ''),
    created_at: raw?.created_at ? String(raw.created_at) : undefined,
    updated_at: raw?.updated_at ? String(raw.updated_at) : undefined,
  };
}

export async function openExternalUrl(url: string): Promise<void> {
  const safe = /^https?:\/\//i.test(url.trim()) ? url.trim() : '';
  if (!safe) return;
  if (isTauriEnvironment()) {
    try {
      const { open } = await import('@tauri-apps/plugin-shell');
      await open(safe);
      return;
    } catch {}
  }
  window.open(safe, '_blank', 'noopener,noreferrer');
}

export interface BrowserProfileRecord {
  id: string;
  name: string;
  kind: string;
  user_data_dir: string;
  last_url: string | null;
  browser_family?: string | null;
  profile_directory?: string | null;
  executable_path?: string | null;
  account_email?: string | null;
  avatar_url?: string | null;
  is_detected?: boolean;
  last_detected_at?: string | null;
  created_at: string;
  updated_at: string;
}

export type BotBrowserPermissionValue = 'allow' | 'ask' | 'deny';

export interface BotBrowserPermissionRecord {
  bot_id: string;
  profile_id: string;
  permission: BotBrowserPermissionValue | string;
  desired?: BotBrowserPermissionValue | string;
  effective?: BotBrowserPermissionValue | string;
  status?: 'active' | 'pending' | 'denied' | 'disconnected' | string;
  granted_by: string;
  created_at: string;
  updated_at: string;
}

export type ConnectorProviderId =
  | 'github'
  | 'render'
  | 'vercel'
  | 'supabase'
  | 'neon'
  | 'cloudflare'
  | 'linear'
  | 'slack'
  | 'discord';

export interface ServiceConnectorRecord {
  id: string;
  provider: ConnectorProviderId | string;
  auth_mode: string;
  status: string;
  account_label?: string | null;
  account_meta?: Record<string, any>;
  scopes?: string[];
  masked_preview: string;
  api_base_url?: string | null;
  linked_mcp_preset?: string | null;
  last_checked_at?: string | null;
  last_error?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConnectorWorkspaceBinding {
  workspace_root: string;
  connector_id: string;
  target_id: string;
  target_name: string;
  config: Record<string, any>;
  updated_at: string;
}

export interface GitHubDeviceFlowStartResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface GitHubDeviceFlowPollResponse {
  status: 'connected' | 'authorization_pending' | 'slow_down' | 'error' | string;
  error?: string | null;
  connector?: ServiceConnectorRecord | null;
}

export interface GitHubWorkspaceStatus {
  is_git: boolean;
  branch?: string | null;
  remote_url?: string | null;
  github_repo?: { owner: string; repo: string; remote_url: string } | null;
  status_lines: string[];
  dirty_count: number;
  clean: boolean;
}

export interface BrowserTabInfo {
  id: string;
  title?: string;
  url?: string;
  active?: boolean;
}

export interface BrowserSnapshotRef {
  ref_id: string;
  role?: string;
  tag?: string;
  name?: string;
  value?: string;
  href?: string;
  rect?: { x?: number; y?: number; width?: number; height?: number };
}

export interface BrowserSnapshotRefsResponse {
  ok: boolean;
  url?: string;
  title?: string;
  refs: BrowserSnapshotRef[];
  screenshot_base64?: string | null;
}

export function mergeBrowserProfilesById(
  existing: BrowserProfileRecord[],
  incoming: BrowserProfileRecord[],
): BrowserProfileRecord[] {
  const byId = new Map<string, BrowserProfileRecord>();
  const order: string[] = [];
  for (const prof of existing) {
    if (!prof?.id) continue;
    byId.set(prof.id, prof);
    order.push(prof.id);
  }
  for (const prof of incoming) {
    if (!prof?.id) continue;
    const prev = byId.get(prof.id);
    if (prev) {
      byId.set(prof.id, { ...prev, ...prof });
    } else {
      byId.set(prof.id, prof);
      order.push(prof.id);
    }
  }
  return order.map((id) => byId.get(id)!).filter(Boolean);
}

export interface BrowserCdpSession {
  id?: string;
  profile_id: string;
  profile_name?: string;
  user_data_dir?: string;
  port?: number;
  cdp_port?: number;
  cdp_ws_url?: string;
  pid?: number;
  url?: string;
  current_url?: string;
  title?: string;
  status?: string;
  mode?: string;
  tabs?: BrowserTabInfo[];
  side_by_side?: boolean;
  hwnd?: number | null;
}

export interface BrowserConsoleError {
  level: string;
  text: string;
  url: string | null;
  timestamp: string;
}

export interface BrowserNetworkFailure {
  url: string;
  method: string;
  status: number | null;
  reason: string;
  timestamp: string;
}

export interface HandoverChallenge {
  reason: 'login' | '2fa' | 'captcha' | 'manual' | string;
  message: string;
  url: string;
}

export interface BrowserInspectSnapshot {
  active: boolean;
  profile_id: string | null;
  url: string;
  active_url?: string | null;
  title: string;
  port: number | null;
  console_errors: BrowserConsoleError[];
  network_failures: BrowserNetworkFailure[];
  handover_required: boolean;
  handover_challenge: HandoverChallenge | null;
  picker_active: boolean;
}

export interface PickedElementSourceHint {
  file: string;
  line: number;
  query: string;
  snippet: string;
}

export interface PickedElementInfo {
  selector: string;
  tag: string;
  id: string;
  classes: string[];
  text: string;
  aria_label: string;
  outer_html: string;
  rect: { x?: number; y?: number; width?: number; height?: number };
  matched_source_hints: PickedElementSourceHint[];
}

export interface PickerPollResult {
  ok: boolean;
  active: boolean;
  picked: boolean;
  element: PickedElementInfo | null;
}

export interface UiVerifyReport {
  ok: boolean;
  url: string;
  desktop_overflow: boolean;
  mobile_overflow: boolean;
  broken_images: number;
  console_error_count: number;
  network_failure_count: number;
  console_errors: BrowserConsoleError[];
  network_failures: BrowserNetworkFailure[];
  screenshot_data_url: string | null;
  summary: string;
}

export interface ActionFrameItem {
  artifact_id: string;
  label: string;
  mime_type: string;
  size_bytes: number;
  timestamp: string;
  raw_url: string;
}

export interface QueuedRunInfo {
  run_id: string;
  conversation_id: string;
  bot_id: string;
  goal: string;
  position: number;
  queued_at: string;
  status: string;
}

export interface WorkspaceRulesResponse {
  exists: boolean;
  path: string;
  primary_path: string;
  content: string;
}

export interface RunFileDiffItem {
  run_id: string;
  workspace_root: string;
  path: string;
  existed_before: boolean;
  before: string;
  after: string;
  current: string | null;
  unified_diff: string;
  added_lines: number;
  removed_lines: number;
  reverted: boolean;
  tool_call_ids: string[];
  updated_at: string;
}

export interface UndoRunResult {
  ok: boolean;
  run_id: string;
  reverted: { path: string; sha256: string; existed_before: boolean }[];
  conflicts: { path: string; error: string }[];
}

export interface WorkspaceErrorEntry {
  source: string;
  command: string;
  message: string;
  timestamp: string;
}

export interface WorkspaceGitInfo {
  has_git: boolean;
  branch: string | null;
  status: string;
  diff_stat: string;
  commits: string[];
}

export interface ListeningPortInfo {
  port: number;
  pid: number;
  local_address: string;
  process_name: string;
  is_preview: boolean;
}

export interface PortProbeResult {
  host: string;
  port: number;
  open: boolean;
  latency_ms: number;
}

export interface DocumentSheet {
  name: string;
  row_count: number;
  col_count: number;
  rows: string[][];
}

export interface DocumentPdfPage {
  page: number;
  text: string;
}

export interface DocumentZipEntry {
  name: string;
  is_dir: boolean;
  size_bytes: number;
  compressed_bytes: number;
  preview?: string;
}

export interface DocumentExtractResult {
  filename: string;
  format: string;
  size_bytes: number;
  text: string;
  sheets?: DocumentSheet[];
  pages?: DocumentPdfPage[];
  paragraphs?: string[];
  entries?: DocumentZipEntry[];
  extracted_files?: string[];
}

export interface BatchDocumentResultItem {
  ok: boolean;
  document?: DocumentExtractResult;
  filename?: string;
  path?: string;
  error?: string;
}

export interface CiRepoRef {
  owner: string;
  repo: string;
  remote_url: string;
}

export interface CiLocalWorkflow {
  file: string;
  name: string;
  jobs: string[];
}

export interface CiWorkflowRun {
  id: number;
  name?: string;
  display_title?: string;
  head_branch?: string;
  head_sha?: string;
  event?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
  run_number?: number;
  [key: string]: unknown;
}

export interface CiRunsResponse {
  repo: CiRepoRef;
  workflows: CiLocalWorkflow[];
  auth_configured: boolean;
  runs: CiWorkflowRun[];
}

export interface CiFailedJob {
  id?: number;
  name?: string;
  conclusion?: string;
  html_url?: string;
}

export interface CiFailedStep {
  job?: string;
  number?: number;
  name?: string;
  conclusion?: string;
}

export interface CiWorkspaceHint {
  path: string;
  line: number | null;
  message: string;
}

export interface CiDiagnosisReport {
  run_id: number;
  repo: CiRepoRef;
  status: string;
  conclusion: string | null;
  failed_jobs: CiFailedJob[];
  failed_steps: CiFailedStep[];
  error_lines: string[];
  workspace_hints: CiWorkspaceHint[];
  log_excerpt: string;
}

export interface DiscoveredHttpEndpoint {
  method: string;
  path: string;
  framework: string;
  file: string;
  line: number;
}

export interface HttpRequestInput {
  workspace_root?: string | null;
  method?: string;
  url: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
  json_body?: unknown;
  body_text?: string;
  confirmed?: boolean;
  timeout_ms?: number;
}

export interface HttpRequestResult {
  id: string;
  ok: boolean;
  method: string;
  url: string;
  status: number;
  duration_ms: number;
  headers: Record<string, string>;
  body_json: unknown | null;
  body_text: string;
  created_at: string;
}

export interface HttpHistoryItem {
  id: string;
  workspace_root: string | null;
  method: string;
  url: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  body_text: string | null;
  status: number | null;
  duration_ms: number;
  response_headers: Record<string, string>;
  response_preview: string | null;
  created_at: string;
}

export interface SavedDbConnection {
  id: string;
  name: string;
  kind: 'sqlite' | 'postgres' | string;
  workspace_root: string | null;
  masked_url: string;
  created_at: string;
  updated_at: string;
}

export interface DiscoveredDbCandidate {
  name: string;
  kind: 'sqlite' | 'postgres' | string;
  source: string;
  path_or_masked_url: string;
  raw_ref: string | null;
}

export interface DbColumnInfo {
  name: string;
  data_type: string;
  nullable: boolean;
  primary_key: boolean;
}

export interface DbTableInfo {
  name: string;
  schema: string;
  row_count: number | null;
  columns: DbColumnInfo[];
}

export interface DbTargetRef {
  connection_id?: string;
  url?: string;
  kind?: string;
  workspace_root?: string;
}

export interface DbRowsRequest extends DbTargetRef {
  table: string;
  limit?: number;
  offset?: number;
}

export interface DbRowsResponse {
  table: string;
  columns: string[];
  rows: Record<string, unknown>[];
  total_count: number;
  limit: number;
  offset: number;
}

export interface DbQueryResult {
  read_only: boolean;
  columns: string[];
  rows: Record<string, unknown>[];
  rows_affected: number;
}

export interface EnvEntryMasked {
  key: string;
  masked_value: string;
  is_empty: boolean;
  line: number;
}

export interface EnvFileSummary {
  file: string;
  entries: EnvEntryMasked[];
}

export interface VaultSecretMeta {
  id: string;
  workspace_root: string;
  key_name: string;
  masked_preview: string;
  notes: string | null;
  updated_at: string;
}

export interface EnvExampleDiff {
  has_example: boolean;
  missing_in_example: string[];
  missing_in_env: string[];
}

export interface GitignoreEnvStatus {
  exists: boolean;
  protected: boolean;
  missing_rules: string[];
}

export interface VaultEnvOverview {
  workspace_root: string;
  files: EnvFileSummary[];
  vault_secrets: VaultSecretMeta[];
  example_diff: EnvExampleDiff;
  gitignore: GitignoreEnvStatus;
}

export interface EnvWriteEntry {
  key: string;
  value: string;
}

export interface LeakFinding {
  file: string;
  line: number;
  rule: string;
  preview_masked: string;
}

export interface LeakScanReport {
  ok: boolean;
  findings: LeakFinding[];
  tracked_env_files: string[];
  gitignore_protected: boolean;
}

// --- M2-M4 Feature Types ---

export interface WorkspaceConflictHunk {
  hunk_index?: number;
  start_line?: number;
  end_line?: number;
  current_label?: string;
  incoming_label?: string;
  index?: number;
  current_lines?: string[];
  incoming_lines?: string[];
  current_text?: string;
  incoming_text?: string;
  current_content?: string;
  incoming_content?: string;
  raw_block?: string;
}

export interface WorkspaceConflictFile {
  path: string;
  marker_count?: number;
  hunks: WorkspaceConflictHunk[];
  raw_preview?: string;
}

export interface ResolveConflictPayload {
  workspace_root: string;
  path: string;
  hunk_index?: number;
  strategy: 'current' | 'incoming' | 'both' | 'ai';
  instruction?: string;
  apply?: boolean;
}

export interface CompareCandidateSpec {
  provider_id: string;
  model_id: string;
  reasoning_effort?: ReasoningEffortLevel | string;
  label?: string;
}

export interface CompareCandidateResult {
  candidate_id?: 'a' | 'b';
  variant?: 'a' | 'b' | string;
  run_id?: string | null;
  provider_id: string;
  model_id: string;
  reasoning_effort?: string;
  status?: string;
  output?: string;
  content?: string;
  tokens_per_sec?: number | null;
  ttft_ms?: number | null;
  thinking_ms?: number | null;
  llm_ms?: number | null;
  total_ms?: number | null;
  usage?: RunUsageMetrics | null;
  diffs?: RunFileDiffItem[];
  changed_files?: string[];
  diff_preview?: string | null;
  error?: string | null;
}

export interface CompareRunsResponse {
  ok?: boolean;
  arena_id: string;
  prompt?: string;
  results?: CompareCandidateResult[];
  candidate_a?: CompareCandidateResult;
  candidate_b?: CompareCandidateResult;
  a?: CompareCandidateResult;
  b?: CompareCandidateResult;
  winner?: 'a' | 'b' | null;
}

export interface SaveSkillPayload {
  conversation_id?: string | null;
  run_id?: string | null;
  name: string;
  description?: string;
  scope: 'workspace' | 'global';
  workspace_root?: string | null;
  instructions?: string;
  create_schedule?: boolean;
  cron_expr?: string;
  timezone?: string;
}

export interface AnalyticsDailyPoint {
  date: string;
  runs: number;
  completed_runs?: number;
  failed_runs?: number;
  total_tokens?: number;
  tokens?: number;
  errors?: number;
  avg_tokens_per_sec?: number;
  avg_tok_per_sec?: number;
  avg_latency_ms?: number;
  cost_usd?: number;
}

export interface AnalyticsByModelRow {
  model_id: string;
  provider_id?: string | null;
  runs: number;
  failed_runs?: number;
  total_tokens?: number;
  tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  avg_tokens_per_sec?: number;
  avg_tok_per_sec?: number;
  avg_latency_ms?: number;
  errors?: number;
  error_rate?: number;
  total_cost_usd?: number;
}

export interface AnalyticsByProjectRow {
  workspace_root: string;
  project_name?: string;
  runs: number;
  failed_runs?: number;
  total_tokens?: number;
  tokens?: number;
  errors?: number;
  error_rate?: number;
  total_cost_usd?: number;
}

export interface AnalyticsSummary {
  total_runs: number;
  completed_runs?: number;
  failed_runs?: number;
  total_tokens: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  avg_tokens_per_sec?: number;
  avg_tok_per_sec?: number;
  avg_latency_ms?: number;
  error_rate?: number;
  success_rate?: number;
  total_cost_usd?: number;
  estimated_cost_usd?: number;
}

export interface DiagnosticTraceSpan {
  stage?: string;
  duration_ms?: number | null;
  ms?: number | null;
}

export interface DiagnosticTraceItem {
  trace_id: string;
  component?: string | null;
  requested_model?: string | null;
  effective_model_id?: string | null;
  resolved_provider?: string | null;
  resolved_model?: string | null;
  context_build_ms?: number | null;
  ipc_ms?: number | null;
  routing_ms?: number | null;
  provider_ttft_ms?: number | null;
  total_ms?: number | null;
  failover_count?: number | null;
  retry_count?: number | null;
  prompt_chars?: number | null;
  active_tool_count?: number | null;
  status?: string | null;
  error_code?: string | null;
  spans?: DiagnosticTraceSpan[];
  created_at?: string | null;
}

export interface AnalyticsResponse {
  days: number;
  workspace_root?: string | null;
  summary?: AnalyticsSummary;
  totals?: AnalyticsSummary;
  total_runs?: number;
  total_tokens?: number;
  avg_tok_per_sec?: number;
  avg_tokens_per_sec?: number;
  avg_latency_ms?: number;
  p50_ttft_ms?: number | null;
  p95_ttft_ms?: number | null;
  p50_latency_ms?: number | null;
  p95_latency_ms?: number | null;
  avg_ttft_ms?: number | null;
  avg_llm_ms?: number | null;
  avg_tool_ms?: number | null;
  error_rate?: number;
  error_breakdown?: Record<string, number>;
  daily_series: AnalyticsDailyPoint[];
  by_model: AnalyticsByModelRow[];
  by_project: AnalyticsByProjectRow[];
}

export interface WorktreeInfo {
  id: string;
  conversation_id?: string | null;
  workspace_root: string;
  worktree_path: string;
  branch: string;
  status?: string;
  created_at?: string;
}

export interface CheckpointInfo {
  id: string;
  name: string;
  workspace_root: string;
  created_at: string;
  file_count?: number;
  summary?: string | null;
}

export interface ExternalEditItem {
  path: string;
  kind?: 'modified' | 'created' | 'deleted' | string;
  detected_at?: string;
  preview?: string | null;
}

export interface CaptureRegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CloudPendingPatch {
  id: string;
  path: string;
  action: 'upsert' | 'delete' | string;
  content?: string;
  before_content?: string;
  unified_diff: string;
  added_lines?: number;
  removed_lines?: number;
  summary: string;
  status: 'pending' | 'applied' | 'rejected' | string;
  created_at: string;
}

export interface CloudRunLink {
  local_run_id: string;
  cloud_run_id: string;
  conversation_id: string;
  cloud_conversation_id?: string | null;
  workspace_root?: string | null;
  bot_id?: string | null;
  bot_name?: string | null;
  last_synced_seq: number;
  status: 'running' | 'reconnecting' | 'completed' | 'failed' | 'canceled' | string;
  permission_profile?: string;
  pending_patches: CloudPendingPatch[];
  error_message?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CloudSyncReport {
  synced_runs: number;
  synced_events: number;
  completed_runs: string[];
  offline_errors: string[];
}

export interface RunEventsSnapshot {
  run_id: string;
  status: string;
  bot_id?: string | null;
  model_id?: string | null;
  error_message?: string | null;
  cloud_link?: {
    cloud_run_id: string;
    status: string;
    last_synced_seq: number;
    error_message?: string | null;
    pending_patches: CloudPendingPatch[];
  } | null;
  max_local_seq: number;
  events: RunEvent[];
  accumulated_text: string;
  accumulated_reasoning: string;
}

export interface HarnessHookRule {
  id: string;
  workspace_scope: string;
  stage: 'pre_tool' | 'post_edit' | 'pre_done' | 'config' | string;
  name: string;
  tool_pattern: string;
  command?: string | null;
  action: 'warn' | 'block' | 'auto_check' | string;
  enabled: boolean;
  source: string;
}

export interface HarnessInstinct {
  id: string;
  workspace_scope: string;
  bot_id?: string | null;
  trigger_pattern: string;
  lesson: string;
  source_kind: string;
  confidence: number;
  evidence_count: number;
  positive_count: number;
  negative_count: number;
  last_run_id?: string | null;
  promoted_skill_path?: string | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface BackgroundShellSummary {
  id: string;
  workspace_root: string;
  command: string;
  pid?: number | null;
  status: string;
  exit_code?: number | null;
  buffered_lines: number;
  started_at: string;
}

export interface HarnessAuditReport {
  audited_at: string;
  runs: {
    total: number;
    completed: number;
    failed: number;
    success_rate_pct: number;
  };
  feedback: { up: number; down: number };
  top_failing_tools: Array<{ tool: string; failures: number }>;
  instinct_count: number;
  promotion_candidates: Array<{ id: string; trigger: string; confidence: number }>;
  low_confidence_count: number;
}

export interface HarnessSummaryResponse {
  ok: boolean;
  hooks: HarnessHookRule[];
  instincts: HarnessInstinct[];
  bg_shells: BackgroundShellSummary[];
  self_audit: HarnessAuditReport;
  repo_map?: {
    scanned_source_files: number;
    mapped_files: number;
    repo_map_text: string;
  } | null;
}

export interface BotEvolutionProposal {
  bot_id: string;
  bot_name: string;
  has_changes: boolean;
  current_prompt: string;
  proposed_prompt: string;
  added_rules: string[];
  instinct_ids: string[];
  rationale: string;
}

export interface MessageFeedbackRecord {
  vote: 'up' | 'down';
  note?: string | null;
  updated_at: string;
}

export interface WorkspaceArtifactRecord {
  id: string;
  conversation_id?: string | null;
  run_id?: string | null;
  workspace_scope: string;
  artifact_type: 'plan' | 'walkthrough' | 'task' | 'spec' | 'report' | string;
  title: string;
  summary: string;
  content_md: string;
  status: 'draft' | 'pending_review' | 'approved' | 'changes_requested' | string;
  request_feedback: boolean;
  feedback_note?: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceKnowledgeRecord {
  id: string;
  workspace_scope: string;
  category: string;
  title: string;
  content: string;
  tags: string[];
  source_run_id?: string | null;
  confidence: number;
  usage_count: number;
  created_at: string;
  updated_at: string;
}

export interface WorkflowRunRecord {
  id: string;
  run_id?: string | null;
  workspace_scope: string;
  name: string;
  language: string;
  status: string;
  steps_json: Array<Record<string, any>>;
  result_json: Record<string, any>;
  stdout: string;
  stderr: string;
  duration_ms: number;
  created_at: string;
  updated_at: string;
}

export interface CiWatchSessionRecord {
  id: string;
  workspace_scope: string;
  repo: string;
  branch: string;
  gh_run_id?: number | null;
  status: string;
  diagnosis_json: Record<string, any>;
  fix_plan_md: string;
  created_at: string;
  updated_at: string;
}

export interface MediaInspectResult {
  ok: boolean;
  kind: 'image' | 'pdf' | 'video' | 'binary' | string;
  path: string;
  format?: string;
  size_bytes: number;
  sha256: string;
  width?: number | null;
  height?: number | null;
  aspect_ratio?: number | null;
  pages?: number;
  text_excerpt?: string;
  duration_sec?: number | null;
  codec?: string | null;
  frames?: Array<{ path: string; timestamp_sec: number }>;
  note?: string | null;
  preview_data_url?: string | null;
}

export interface MissionControlSnapshot {
  generated_at: string;
  workspace_root?: string | null;
  counts: {
    local_runs: number;
    active_local_runs: number;
    cloud_runs: number;
    active_cloud_runs: number;
    swarm_tasks: number;
    bg_shells: number;
    ports: number;
    pending_approvals: number;
    pending_cloud_diffs: number;
    artifacts: number;
    pending_artifacts: number;
    workflows: number;
    knowledge: number;
    ci_watches: number;
  };
  local_runs: Array<{
    id: string;
    conversation_id: string;
    bot_id: string;
    bot_name: string;
    model_id: string;
    status: string;
    execution_mode: string;
    started_at: string;
    ended_at?: string | null;
    error_message?: string | null;
    conversation_title?: string | null;
  }>;
  cloud_runs: CloudRunLink[];
  swarm_tasks: Array<{
    id: string;
    run_id: string;
    bot_name: string;
    role: string;
    status: string;
    summary?: string | null;
    created_at: string;
  }>;
  pending_approvals: Array<{
    id: string;
    run_id: string;
    tool_name: string;
    title: string;
    summary: string;
    created_at: string;
  }>;
  pending_cloud_diffs: Array<{
    cloud_run_id: string;
    conversation_id: string;
    count: number;
    patches: CloudPendingPatch[];
  }>;
  bg_shells: BackgroundShellSummary[];
  ports: ListeningPortInfo[];
  artifacts: WorkspaceArtifactRecord[];
  workflows: WorkflowRunRecord[];
  knowledge: WorkspaceKnowledgeRecord[];
  ci_watches: CiWatchSessionRecord[];
}

export interface CloudRunsHealthSnapshot {
  ok: boolean;
  cloud_base_url: string;
  api_reachable: boolean;
  api_latency_ms: number;
  ready: boolean;
  authenticated: boolean;
  service_health?: {
    ok?: boolean;
    memory_rss_mb?: number;
    memory_pressure?: 'ok' | 'warn' | 'critical';
    worker_mode?: 'cloudflare_workflow' | 'local_inline';
  } | null;
  cloud_health?: {
    api_ok?: boolean;
    db_ok?: boolean;
    db_latency_ms?: number;
    memory?: {
      rss_mb: number;
      limit_mb: number;
      pressure: 'ok' | 'warn' | 'critical';
    };
    worker_mode?: 'cloudflare_workflow' | 'local_inline';
    worker_configured?: boolean;
    worker_probe?: { reachable: boolean; latency_ms: number; error?: string } | null;
    last_worker_heartbeat_at?: string | null;
    sandbox_mode?: string;
    sandbox_probe?: { reachable: boolean; latency_ms: number; error?: string } | null;
    active_runs_db?: number;
    active_local_runs?: number;
    active_external_runs?: number;
  } | null;
  local_runs?: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    pending_patches_total: number;
  };
  error?: string | null;
}
