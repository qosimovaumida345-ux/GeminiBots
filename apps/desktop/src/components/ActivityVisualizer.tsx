import React from 'react';
import {
  FileSearch,
  PencilLine,
  Terminal,
  Globe,
  MonitorCheck,
  Users,
  ShieldAlert,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';
import type { RunEvent } from '../lib/runtime';

export const GeminiPrismIcon: React.FC<{ active?: boolean; size?: number }> = ({ active = false, size = 18 }) => (
  <span className={active ? 'gemini-prism-icon' : ''} style={{ display: 'inline-flex' }} aria-hidden="true">
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <defs>
        <linearGradient id="gemPrismGrad" x1="0" y1="0" x2="24" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="35%" stopColor="#8B5CF6" />
          <stop offset="70%" stopColor="#EC4899" />
          <stop offset="100%" stopColor="#06B6D4" />
        </linearGradient>
      </defs>
      <path
        d="M12 2L14.8 9.2L22 12L14.8 14.8L12 22L9.2 14.8L2 12L9.2 9.2L12 2Z"
        fill="url(#gemPrismGrad)"
      />
    </svg>
  </span>
);

function classifyToolPhase(toolName?: string): {
  label: string;
  badgeClass: string;
  Icon: React.FC<{ size?: number }>;
} {
  switch (toolName) {
    case 'folder_tree':
    case 'glob_files':
    case 'grep_text':
    case 'read_file_range':
    case 'git_inspect':
      return { label: 'Kodni tahlil qilmoqda', badgeClass: 'blue', Icon: FileSearch };
    case 'edit_file_block':
    case 'apply_patch':
    case 'revert_patch':
      return { label: 'Patch tayyorlamoqda', badgeClass: 'violet', Icon: PencilLine };
    case 'terminal_exec':
      return { label: 'Terminal / Test bajarilmoqda', badgeClass: 'blue', Icon: Terminal };
    case 'web_search':
      return { label: 'Internetdan manba izlamoqda', badgeClass: 'blue', Icon: Globe };
    case 'browser_run':
      return { label: 'Ajratilgan brauzerda sinamoqda', badgeClass: 'violet', Icon: MonitorCheck };
    case 'delegate_subagents':
      return { label: 'Subagentlar ishlamoqda', badgeClass: 'violet', Icon: Users };
    default:
      return { label: 'Fikrlamoqda', badgeClass: 'blue', Icon: Sparkles };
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
  const PhaseIcon = state === 'error' ? AlertTriangle : state === 'waiting' ? ShieldAlert : state === 'idle' ? CheckCircle2 : phase.Icon;

  return (
    <div className="activity-strip" data-testid="runtime-status-strip">
      {state === 'running' && <div className="gemini-shimmer-bar" />}
      <div className="activity-row">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          {state === 'running' ? <GeminiPrismIcon active size={16} /> : <PhaseIcon size={15} />}
          <span
            className={`badge ${
              state === 'error' ? 'danger' : state === 'waiting' ? 'warn' : state === 'idle' ? 'ok' : phase.badgeClass
            }`}
          >
            {state === 'error' ? 'Xato' : state === 'waiting' ? 'Tasdiq kutmoqda' : state === 'idle' ? 'Tayyor' : phase.label}
          </span>
          <span style={{ color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {statusText}
          </span>
        </div>
        {recentEvents.length > 0 && (
          <span style={{ fontSize: 11.5, color: 'var(--text-subtle)', flexShrink: 0 }}>
            {recentEvents.length} hodisa
          </span>
        )}
      </div>

      {recentEvents.length > 1 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {recentEvents
            .filter((e) => !['token_delta', 'reasoning_delta'].includes(e.kind))
            .slice(-4)
            .map((e) => (
              <span key={e.seq} className="badge" style={{ fontSize: 11 }}>
                {e.summary}
              </span>
            ))}
        </div>
      )}
    </div>
  );
};
