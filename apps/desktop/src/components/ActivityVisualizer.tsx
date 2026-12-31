import React, { useMemo, useState } from 'react';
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
  ChevronDown,
  ChevronRight,
  Crosshair,
  Wrench,
} from 'lucide-react';
import type { RunEvent } from '../lib/runtime';
import { sanitizeDisplayError } from '../lib/sanitize';
import type { PlanStepItem } from './LivePlanAndSubagents';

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

export interface ToolTraceStep {
  id: string;
  tool: string;
  category: string;
  detail: string;
  command?: string;
  target?: string;
  status: 'running' | 'ok' | 'error' | 'stopped';
  exit_code?: number | null;
  output_preview?: string;
}

export function extractLiveToolTrace(recentEvents: RunEvent[], inactive = false): ToolTraceStep[] {
  const ended = new Set<string>();
  const stepRuns: string[] = [];
  const steps: ToolTraceStep[] = [];
  const byCallId = new Map<string, number>();

  for (const ev of recentEvents) {
    if (ended.has(ev.run_id)) continue;
    if (ev.kind === 'run_completed' || ev.kind === 'run_canceled' || ev.kind === 'run_failed') {
      ended.add(ev.run_id);
      continue;
    }
    if (ev.kind === 'tool_output_delta') {
      const p = (ev.payload || {}) as Record<string, any>;
      const callId = String(p.tool_call_id || ev.tool_call_id || '').trim();
      const tool = String(p.tool || 'terminal_exec');
      const deltaLine = String(p.line || ev.summary || '').trimEnd();
      if (!deltaLine) continue;
      let matchIdx = callId && byCallId.has(ev.run_id + ':' + callId) ? (byCallId.get(ev.run_id + ':' + callId) as number) : -1;
      if (matchIdx < 0 && !callId) {
        for (let i = steps.length - 1; i >= 0; i--) {
          if (stepRuns[i] === ev.run_id && steps[i].status === 'running' && steps[i].tool === tool) {
            matchIdx = i;
            break;
          }
        }
      }
      if (matchIdx >= 0) {
        const prev = steps[matchIdx].output_preview || '';
        const merged = prev ? `${prev}\n${deltaLine}` : deltaLine;
        steps[matchIdx] = {
          ...steps[matchIdx],
          output_preview: merged.length > 360 ? merged.slice(-360) : merged,
        };
      }
      continue;
    }
    const isToolStart = ev.kind === 'tool_started' || ev.kind === 'tool_call_started';
    const isToolDone = ev.kind === 'tool_completed' || ev.kind === 'tool_call_completed';
    const isToolFail = ev.kind === 'tool_failed' || ev.kind === 'tool_call_failed';
    if (!isToolStart && !isToolDone && !isToolFail) {
      continue;
    }
    const p = (ev.payload || {}) as Record<string, any>;
    const tool = String(p.tool || 'tool');
    const callId = String(p.tool_call_id || ev.tool_call_id || '').trim();
    const category = String(p.category || classifyToolCategory(tool));
    const command = p.command ? String(p.command) : undefined;
    const target = p.target ? String(p.target) : undefined;
    const detail = sanitizeDisplayError(
      p.detail ||
        (command ? `$ ${command}` : '') ||
        target ||
        ev.summary ||
        tool,
    )
      .replace(/\s+/g, ' ')
      .trim();

    if (isToolStart) {
      const idx = steps.length;
      const key = ev.run_id + ':' + callId;
      if (callId && byCallId.has(key)) continue;
      if (callId) byCallId.set(key, idx);
      stepRuns.push(ev.run_id);
      steps.push({
        id: callId || `trace_${ev.seq}_${idx}`,
        tool,
        category,
        detail,
        command,
        target,
        status: 'running',
      });
    } else {
      const exitCode = typeof p.exit_code === 'number' ? p.exit_code : null;
      const okFlag = isToolFail
        ? false
        : typeof p.ok === 'boolean'
          ? p.ok
          : exitCode !== null
            ? exitCode === 0
            : true;
      const outputPreview = sanitizeDisplayError(
        p.output_preview || (typeof p.output === 'string' ? p.output : '') || p.error || '',
      )
        .trim()
        .slice(0, 360);

      let matchIdx = callId && byCallId.has(ev.run_id + ':' + callId) ? (byCallId.get(ev.run_id + ':' + callId) as number) : -1;
      if (matchIdx < 0 && !callId) {
        for (let i = steps.length - 1; i >= 0; i--) {
          if (stepRuns[i] === ev.run_id && steps[i].status === 'running' && steps[i].tool === tool) {
            matchIdx = i;
            break;
          }
        }
      }

      if (matchIdx >= 0) {
        steps[matchIdx] = {
          ...steps[matchIdx],
          category: category || steps[matchIdx].category,
          detail: p.detail ? String(p.detail) : steps[matchIdx].detail || detail,
          command: command || steps[matchIdx].command,
          target: target || steps[matchIdx].target,
          status: okFlag ? 'ok' : 'error',
          exit_code: exitCode,
          output_preview: outputPreview || steps[matchIdx].output_preview,
        };
      } else {
        stepRuns.push(ev.run_id);
        steps.push({
          id: callId || `trace_${ev.seq}_${steps.length}`,
          tool,
          category,
          detail,
          command,
          target,
          status: okFlag ? 'ok' : 'error',
          exit_code: exitCode,
          output_preview: outputPreview || undefined,
        });
      }
    }
  }
  for (const [i, step] of steps.entries()) {
    if (step.status === 'running' && (inactive || ended.has(stepRuns[i]))) step.status = 'stopped';
  }
  return steps;
}

function classifyToolCategory(toolName?: string): string {
  switch (toolName) {
    case 'terminal_exec':
    case 'bg_shell_start':
    case 'bg_shell_read':
    case 'bg_shell_stop':
      return 'terminal';
    case 'read_file_range':
    case 'read_file':
      return 'read';
    case 'grep_text':
    case 'symbol_search':
    case 'semantic_code_search':
    case 'mcp_resource':
      return 'search';
    case 'folder_tree':
    case 'glob_files':
    case 'repo_map':
    case 'code_outline':
    case 'git_inspect':
    case 'workspace_diagnostics':
    case 'affected_tests':
    case 'audit_packages':
      return 'analyze';
    case 'edit_file_block':
    case 'edit_file_hashed':
    case 'edit_file_lines':
    case 'ast_edit_symbol':
    case 'apply_patch':
    case 'write_file':
    case 'revert_patch':
    case 'delete_file':
      return 'edit';
    case 'web_search':
    case 'browser_run':
    case 'verify_ui':
      return 'web';
    case 'computer_use':
      return 'computer';
    case 'delegate_subagents':
    case 'agent_team_spawn':
    case 'agent_team_wait':
    case 'agent_team_send':
    case 'agent_team_status':
    case 'agent_team_verify':
      return 'team';
    default:
      return 'tool';
  }
}

function CategoryIcon({ category, size = 12 }: { category: string; size?: number }) {
  switch (category) {
    case 'terminal':
      return <Terminal size={size} />;
    case 'read':
    case 'search':
    case 'analyze':
      return <FileSearch size={size} />;
    case 'edit':
      return <PencilLine size={size} />;
    case 'web':
      return <Globe size={size} />;
    case 'computer':
      return <MonitorCheck size={size} />;
    case 'team':
      return <Users size={size} />;
    default:
      return <Wrench size={size} />;
  }
}

function classifyToolPhase(toolName?: string): {
  label: string;
  Icon: React.FC<{ size?: number }>;
} {
  switch (toolName) {
    case 'folder_tree':
    case 'glob_files':
    case 'grep_text':
    case 'symbol_search':
    case 'semantic_code_search':
    case 'repo_map':
    case 'code_outline':
    case 'read_file_range':
    case 'read_file':
    case 'git_inspect':
    case 'workspace_diagnostics':
    case 'affected_tests':
    case 'mcp_resource':
      return { label: 'Analyzing code', Icon: FileSearch };
    case 'edit_file_block':
    case 'edit_file_hashed':
    case 'edit_file_lines':
    case 'ast_edit_symbol':
    case 'apply_patch':
    case 'write_file':
    case 'revert_patch':
    case 'delete_file':
      return { label: 'Editing files', Icon: PencilLine };
    case 'terminal_exec':
    case 'bg_shell_start':
      return { label: 'Running command', Icon: Terminal };
    case 'web_search':
      return { label: 'Searching web', Icon: Globe };
    case 'browser_run':
    case 'verify_ui':
      return { label: 'Testing in browser', Icon: MonitorCheck };
    case 'computer_use':
      return { label: 'Controlling desktop', Icon: MonitorCheck };
    case 'delegate_subagents':
    case 'agent_team_spawn':
      return { label: 'Spawning agent team', Icon: Users };
    case 'agent_team_wait':
      return { label: 'Awaiting teammate report', Icon: Users };
    case 'agent_team_send':
      return { label: 'Reviewing & messaging team', Icon: Users };
    case 'agent_team_status':
    case 'agent_team_verify':
      return { label: 'Verifying team changes', Icon: Users };
    default:
      return { label: 'Working', Icon: Loader2 };
  }
}

export const ActivityVisualizer: React.FC<{
  state: 'idle' | 'running' | 'waiting' | 'error';
  statusText: string;
  recentEvents: RunEvent[];
  focusText?: string | null;
  planSteps?: PlanStepItem[];
}> = ({ state, statusText, recentEvents, focusText = null, planSteps = [] }) => {
  const [traceExpanded, setTraceExpanded] = useState(false);
  const [openOutputs, setOpenOutputs] = useState<Record<string, boolean>>({});

  const traceSteps = useMemo(() => extractLiveToolTrace(recentEvents, state === 'idle' || state === 'error'), [recentEvents, state]);
  const doneSteps = planSteps.filter((s) => s.status === 'done').length;
  const activeStep = planSteps.find((s) => s.status === 'in_progress');
  const resolvedFocus = (focusText && focusText.trim()) || (activeStep?.title ?? '');
  const hasFocusPill = Boolean(resolvedFocus || planSteps.length > 0);
  const harnessNotices = useMemo(() => {
    const out: Array<{ key: string; label: string; tone: string }> = [];
    for (const ev of recentEvents.slice(-12)) {
      if (ev.kind === 'run_steered') {
        out.push({ key: `steer_${ev.seq}`, label: 'Steered live', tone: 'ok' });
      } else if (ev.kind === 'budget_warning') {
        out.push({ key: `bwarn_${ev.seq}`, label: 'Budget >=80%', tone: 'warn' });
      } else if (ev.kind === 'budget_limit_reached') {
        out.push({ key: `bstop_${ev.seq}`, label: 'Budget cap reached', tone: 'danger' });
      }
    }
    return out.slice(-3);
  }, [recentEvents]);

  if (!statusText && state === 'idle' && traceSteps.length === 0 && harnessNotices.length === 0 && !hasFocusPill) return null;

  const latestToolEvent = [...recentEvents]
    .reverse()
    .find((e) => e.kind === 'tool_started' || e.kind === 'tool_completed' || e.kind === 'tool_failed');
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

  const compactStatus = sanitizeDisplayError(statusText || '').replace(/\s+/g, ' ').trim();
  const displayStatus =
    compactStatus.length > 140 ? `${compactStatus.slice(0, 137)}...` : compactStatus;

  const visibleSteps = traceExpanded ? traceSteps : traceSteps.slice(-5);
  const hiddenCount = traceSteps.length - visibleSteps.length;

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
            {state === 'error' ? 'Error' : state === 'waiting' ? 'Approval Required' : state === 'idle' ? 'Done' : phase.label}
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
          {harnessNotices.map((n) => (
            <span key={n.key} className={`badge ${n.tone}`} style={{ fontSize: 10 }}>
              {n.label}
            </span>
          ))}
          {hasFocusPill && (
            <span className="live-focus-pill" data-testid="live-focus-pill">
              <Crosshair size={11} />
              <span>{resolvedFocus || 'Executing steps'}</span>
              {planSteps.length > 0 && (
                <span className="live-focus-counter">
                  {doneSteps}/{planSteps.length}
                </span>
              )}
            </span>
          )}
        </div>
        {traceSteps.length > 5 && (
          <button
            type="button"
            className="tool-trace-toggle-btn"
            onClick={() => setTraceExpanded((v) => !v)}
          >
            {traceExpanded ? 'Compact' : `All ${traceSteps.length} actions`}
          </button>
        )}
      </div>

      {visibleSteps.length > 0 && (
        <div className="live-tool-trace" data-testid="live-tool-trace">
          {hiddenCount > 0 && (
            <div style={{ fontSize: 10.5, color: 'var(--text-subtle)', paddingLeft: 2 }}>
              +{hiddenCount} earlier step{hiddenCount === 1 ? '' : 's'}
            </div>
          )}
          {visibleSteps.map((step) => {
            const hasOut = Boolean(step.output_preview);
            const isOutOpen = Boolean(openOutputs[step.id]);
            return (
              <div key={step.id} className={`tool-trace-item is-${step.status}`}>
                <div
                  className="tool-trace-row"
                  onClick={
                    hasOut
                      ? () => setOpenOutputs((prev) => ({ ...prev, [step.id]: !prev[step.id] }))
                      : undefined
                  }
                  style={{ cursor: hasOut ? 'pointer' : 'default' }}
                >
                  <span className="tool-trace-icon" aria-hidden="true">
                    {step.status === 'running' ? (
                      <Loader2 size={11.5} className="studio-spin" color="#38bdf8" />
                    ) : (
                      <CategoryIcon category={step.category} size={11.5} />
                    )}
                  </span>
                  <span
                    className={`tool-trace-detail ${step.category === 'terminal' ? 'is-mono' : ''}`}
                    title={step.detail}
                  >
                    {step.detail}
                  </span>
                  <span className="tool-trace-status">
                    {step.status === 'running' ? (
                      <span className="tool-trace-chip is-running">Running</span>
                    ) : step.status === 'stopped' ? (
                      <span className="tool-trace-chip">Stopped</span>
                    ) : step.status === 'error' ? (
                      <span className="tool-trace-chip is-error">
                        {typeof step.exit_code === 'number' ? `exit ${step.exit_code}` : 'Failed'}
                      </span>
                    ) : (
                      <span className="tool-trace-chip is-ok">
                        {typeof step.exit_code === 'number' ? `exit ${step.exit_code}` : 'Done'}
                      </span>
                    )}
                    {hasOut && (
                      <span className="tool-trace-chevron" aria-hidden="true">
                        {isOutOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      </span>
                    )}
                  </span>
                </div>
                {hasOut && isOutOpen && (
                  <pre className="tool-trace-output">{step.output_preview}</pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
