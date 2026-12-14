export interface WorkflowEvent<Payload = unknown> {
  payload: Payload;
  timestamp: Date;
  instanceId: string;
}

export interface WorkflowStepConfig {
  retries?: {
    limit: number;
    delay: string | number;
    backoff?: 'constant' | 'linear' | 'exponential';
  };
  timeout?: string | number;
}

export interface WorkflowStep {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
  do<T>(name: string, config: WorkflowStepConfig, callback: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
}

export interface WorkflowInstance {
  id: string;
  status(): Promise<{ status: string; output?: unknown; error?: string }>;
  terminate?: () => Promise<void>;
}

export interface Workflow<Params = unknown> {
  create(options?: { id?: string; params?: Params }): Promise<WorkflowInstance>;
  get(id: string): Promise<WorkflowInstance>;
}

export interface CloudWorkerEnv {
  CLOUD_RUN_WORKFLOW: Workflow<CloudRunDispatchPayload>;
  CLOUD_WORKER_SECRET?: string;
  CLOUD_PUBLIC_BASE_URL?: string;
  CLOUD_SANDBOX_URL?: string;
  SANDBOX_AUTH_TOKEN?: string;
  CODESANDBOX_API_KEY?: string;
  WORKER_VERSION?: string;
}

export interface CloudRunDispatchPayload {
  run_id: string;
  conversation_id: string;
  user_id: string;
  user_email?: string | null;
  device_id?: string | null;
  client_app?: string | null;
  model_id: string;
  bot_id?: string | null;
  effort: string;
  execution_mode: 'execute' | 'plan_only';
  permission_profile: string;
  temperature?: number;
  user_prompt: string;
  system_prompt?: string | null;
  goal_mode?: boolean;
  boost_mode?: boolean;
  teamwork_mode?: boolean;
  swarm_mode?: boolean;
  council_mode?: boolean;
  history?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  workspace_context?: {
    workspace_name?: string;
    tree_lines?: string[];
    files_external?: boolean;
    total_files_loaded?: number;
    files?: Array<{ path: string; content: string }>;
  } | null;
  callback_base_url?: string;
  sandbox_url?: string | null;
  sandbox_auth_token?: string | null;
  codesandbox_configured?: boolean;
}
