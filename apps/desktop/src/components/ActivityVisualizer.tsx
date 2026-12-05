import React from 'react';
import {
  FileSearch,
  PencilLine,
  Terminal,
  Globe,
  MonitorCheck,
  Users,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  Loader2,
} from 'lucide-react';
import type { RunEvent } from '../lib/runtime';

export const StudioStatusIcon: React.FC<{ active?: boolean; size?: number }> = ({
  active = false,
  size = 16,
}) => (
  <span
    style={{ display: 'inline-flex', color: active ? 'var(--text)' : 'var(--text-muted)' }}
    aria-hidden="true"
  >
    {active ? <Loader2 size={size} className="studio-spin" /> : <CheckCircle2 size={size} />}
  </span>
);

export const GeminiPrismIcon = StudioStatusIcon;

function classifyToolPhase(toolName?: string): {
  label: string;
  Icon: React.FC<{ size?: number }>;
} {
  switch (toolName) {
    case 'folder_tree':
    case 'glob_files':
    case 'grep_text':
    case 'read_file_range':
    case 'git_inspect':
      return { label: 'Analyzing code', Icon: FileSearch };
    case 'edit_file_block':
    case 'edit_file_lines':
    case 'apply_patch':
    case 'revert_patch':
    case 'delete_file':
      return { label: 'Preparing patch', Icon: PencilLine };
    case 'terminal_exec':
      return { label: 'Running terminal / tests', Icon: Terminal };
    case 'web_search':
      return { label: 'Searching web', Icon: Globe };
    case 'browser_run':
      return { label: 'Testing in browser', Icon: MonitorCheck };
    case 'delegate_subagents':
    case 'agent_team_spawn':
      return { label: 'Spawning agent team', Icon: Users };
    case 'agent_team_wait':
      return { label: 'Awaiting teammate report', Icon: Users };
    case 'agent_team_send':
      return { label: 'Reviewing & messaging team', Icon: Users };
    case 'agent_team_status':
      return { label: 'Inspecting team status', Icon: Users };
    default:
      return { label: 'Thinking', Icon: Loader2 };
  }
}

export const ActivityVisualizer: React.FC<{
  state: 'idle' | 'running' | 'waiting' | 'error';
  statusText: string;
  recentEvents: RunEvent[];
}> = ({ state, statusText, recentEvents }) => {
  if (!statusText && state === 'idle') return null;

  const latestToolEvent = [...recentEvents]
    .reverse()
    .find((e) => e.kind === 'tool_started' || e.kind === 'tool_completed');
  const activeTool = (latestToolEvent?.payload?.tool as string | undefined) || undefined;
  const phase = classifyToolPhase(activeTool);
  const PhaseIcon =
    state === 'error'
      ? AlertTriangle
      : state === 'waiting'
        ? ShieldAlert
        : state === 'idle'
          ? CheckCircle2
          : phase.Icon;

  const compactStatus = String(statusText || '').replace(/\s+/g, ' ').trim();
  const displayStatus =
    compactStatus.length > 140 ? `${compactStatus.slice(0, 137)}...` : compactStatus;

  return (
    <div className="activity-strip compact-activity" data-testid="runtime-status-strip">
      {state === 'running' && <div className="studio-progress-bar" />}
      <div className="activity-row">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap', flex: 1 }}>
          <span style={{ flexShrink: 0, display: 'inline-flex' }}>
            {state === 'running' ? <Loader2 size={14} className="studio-spin" /> : <PhaseIcon size={14} />}
          </span>
          <span
            style={{ flexShrink: 0 }}
            className={`badge ${
              state === 'error' ? 'danger' : state === 'waiting' ? 'warn' : state === 'idle' ? 'ok' : ''
            }`}
          >
            {state === 'error' ? 'Error' : state === 'waiting' ? 'Approval Required' : state === 'idle' ? 'Ready' : phase.label}
          </span>
          <span
            style={{
              color: 'var(--text)',
              minWidth: 0,
              maxWidth: '100%',
              whiteSpace: 'normal',
              overflowWrap: 'anywhere',
              wordBreak: 'break-word',
            }}
          >
            {displayStatus}
          </span>
        </div>
      </div>
    </div>
  );
};
