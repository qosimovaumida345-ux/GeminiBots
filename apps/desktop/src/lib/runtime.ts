export const APP_VERSION = '0.9.0';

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
    downloadAndInstall: (onEvent?: (ev: any) => void) => Promise<void>;
  } | null;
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
    let data: any = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }
    if (!resp.ok) {
      throw new Error(data?.error || text || `HTTP ${resp.status}`);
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

  async getRun(runId: string): Promise<{ run?: any; pending_approval?: ApprovalRequestPayload | null }> {
    return this.req(`/api/runs/${encodeURIComponent(runId)}`);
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
  phase?: 'idle' | 'planning' | 'executing' | 'verifying' | 'error' | string;
  glow_mode?: 'none' | 'blue' | string;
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
  try {
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
    return;
  } catch {}
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('restart_app');
}

export async function checkForUpdateUnified(client: RuntimeApiClient): Promise<UpdateCheckInfo> {
  if (isTauriEnvironment()) {
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = await check({ timeout: 8000 });
      if (update) {
        return {
          current_version: update.currentVersion || APP_VERSION,
          latest_version: update.version,
          has_update: true,
          notes: update.body || null,
          tauri_update: {
            version: update.version,
            body: update.body,
            downloadAndInstall: (onEvent) => update.downloadAndInstall(onEvent),
          },
        };
      }
    } catch {
      // Fallback cleanly to HTTP runtime endpoint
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
