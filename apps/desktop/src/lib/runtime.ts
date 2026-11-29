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
  input_modalities: string[];
  output_modalities: string[];
  context_length: number | null;
  max_output_tokens: number | null;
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

export interface BotProfile {
  id: string;
  slug: string;
  name: string;
  role: string;
  system_prompt: string;
  model_policy: string;
  preferred_provider_id: string | null;
  preferred_model_id: string | null;
  enabled_skills: string[];
  version: number;
}

export interface FolderTreeNode {
  name: string;
  kind: 'dir' | 'file';
  relative_path: string;
  size_bytes: number | null;
  children: FolderTreeNode[];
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
}

export interface RunEvent {
  run_id: string;
  seq: number;
  timestamp: string;
  kind: string;
  agent_id: string | null;
  tool_call_id: string | null;
  summary: string;
  artifact_id: string | null;
  payload: Record<string, unknown>;
}

export interface ContextBreakdown {
  model_id: string;
  context_limit: number | null;
  reserved_output_tokens: number;
  available_input_budget: number | null;
  system_prompt_tokens: number;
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
  task_id: string;
  bot_id?: string | null;
  bot_slug: string;
  bot_name?: string;
  caller_bot_id?: string | null;
  caller_bot_name?: string | null;
  delegated_goal?: string;
  goal: string;
  joined_notice?: string | null;
  status: string;
  report?: string;
  evidence_count?: number;
}

export interface CloudPlanTier {
  code: string;
  name: string;
  price_label: string;
  price_uzs: number;
  daily_token_limit: number;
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

const MODEL_DISPLAY_FALLBACKS: Record<string, string> = {
  'gemini-4-ultra': 'Gemini 4 Kripton (Leaked)',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
};

export function formatModelDisplayName(modelId: string, meta?: ModelMetadata | null): string {
  if (meta?.name) {
    const lowerName = meta.name.trim().toLowerCase();
    if (meta.id === 'gemini-4-ultra' && lowerName.startsWith('gemini 4 ultra')) {
      return 'Gemini 4 Kripton (Leaked)';
    }
    return meta.name;
  }
  return MODEL_DISPLAY_FALLBACKS[modelId] || modelId;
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
  return {
    baseUrl: (import.meta as any).env?.VITE_RUNTIME_URL || 'http://127.0.0.1:43111',
    token: (import.meta as any).env?.VITE_RUNTIME_TOKEN || '',
  };
}

export class RuntimeApiClient {
  constructor(private conn: RuntimeConnection) {}

  async req<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    };
    if (this.conn.token) {
      headers['Authorization'] = `Bearer ${this.conn.token}`;
    }
    const resp = await fetch(`${this.conn.baseUrl}${path}`, { ...init, headers });
    const text = await resp.text();
    const data = text ? JSON.parse(text) : {};
    if (!resp.ok) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data as T;
  }

  subscribeRunEvents(runId: string, lastSeq: number, onEvent: (ev: RunEvent) => void): () => void {
    const seenSeqs = new Set<number>();
    const tokParam = this.conn.token ? `&token=${encodeURIComponent(this.conn.token)}` : '';
    const url = `${this.conn.baseUrl}/api/runs/${encodeURIComponent(runId)}/events?last_seq=${lastSeq}${tokParam}`;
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

export interface BotComputerState {
  active: boolean;
  mode: 'browser' | 'win32_desktop' | string;
  phase?: 'idle' | 'planning' | 'executing' | string;
  glow_mode?: 'none' | 'blue' | 'rainbow' | string;
  desktop_name: string;
  visible_in_ui: boolean;
  active_window_title: string;
  active_url: string;
  cursor_x: number;
  cursor_y: number;
  screen_cursor_x?: number;
  screen_cursor_y?: number;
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

export async function restartDesktopApp(): Promise<void> {
  if (!isTauriEnvironment()) {
    window.location.reload();
    return;
  }
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('restart_app');
}
