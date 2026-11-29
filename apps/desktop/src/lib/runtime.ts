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
}
