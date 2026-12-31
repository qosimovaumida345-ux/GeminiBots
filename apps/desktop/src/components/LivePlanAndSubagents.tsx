import React from 'react';
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FileSearch,
  Globe,
  Loader2,
  PencilLine,
  RefreshCw,
  Scale,
  Terminal,
  Users,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { BotProfile } from '../lib/runtime';
import { renderSafeMarkdown } from '../lib/markdown';
import { sanitizeDisplayError } from '../lib/sanitize';
import {
  GeminiBot3D,
  getDefaultAvatarForBot,
  normalizeBotFinish,
  type BotAvatarConfig,
} from './GeminiBot3D';

export interface PlanStepItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';
}

export interface SubagentActivityItem {
  id: string;
  phase: string;
  tool?: string;
  category?: string;
  detail: string;
  target?: string;
  ok?: boolean;
  exit_code?: number | null;
  output_preview?: string;
  step?: number;
}

export interface SubagentLaneItem {
  task_id: string;
  bot_id?: string | null;
  bot_slug?: string;
  bot_name?: string;
  caller_bot_id?: string | null;
  caller_bot_name?: string | null;
  delegated_goal?: string;
  goal?: string;
  joined_notice?: string | null;
  status: 'running' | 'completed' | 'needs_revision' | 'failed' | 'canceled';
  evidence_count?: number;
  report?: string;
  summary?: string;
  phase?: string;
  round?: number;
  stance?: string;
  verdict?: string;
  role?: string;
  mode?: string;
  changed_files?: string[];
  review_status?: string;
  rounds?: number;
  current_action?: string;
  current_phase?: string;
  live_preview?: string;
  activities?: SubagentActivityItem[];
}

export interface TeamMailboxFeedItem {
  id: string;
  from: string;
  to: string;
  body: string;
  review_verdict?: string | null;
  resumed?: boolean;
}

export const LivePlanAndSubagents: React.FC<{
  planSteps: PlanStepItem[];
  subagents: SubagentLaneItem[];
  mailboxMessages?: TeamMailboxFeedItem[];
  bots?: BotProfile[];
  avatarMap?: Record<string, BotAvatarConfig>;
  defaultCallerName?: string;
  councilMode?: boolean;
  councilVerdict?: string | null;
}> = ({
  planSteps,
  subagents,
  mailboxMessages = [],
  bots = [],
  avatarMap = {},
  defaultCallerName = 'Gemini',
  councilMode = false,
  councilVerdict = null,
}) => {
  if (planSteps.length === 0 && subagents.length === 0 && mailboxMessages.length === 0 && !councilVerdict) return null;
  const knownBotNames = bots.map((b) => b.name);
  const [expandedGoals, setExpandedGoals] = React.useState<Record<string, boolean>>({});
  const [expandedTraces, setExpandedTraces] = React.useState<Record<string, boolean>>({});
  const [openActOutputs, setOpenActOutputs] = React.useState<Record<string, boolean>>({});
  const isCouncil =
    councilMode ||
    Boolean(councilVerdict) ||
    subagents.some((s) => s.round !== undefined || Boolean(s.stance) || Boolean(s.verdict));

  return (
    <div style={{ display: 'grid', gap: 10, minWidth: 0, maxWidth: '100%' }}>
      {planSteps.length > 0 && (
        <div className="plan-card" data-testid="live-plan-card">
          <strong style={{ fontSize: 12.5 }}>Execution Plan</strong>
          <div style={{ display: 'grid', gap: 5, minWidth: 0 }}>
            {planSteps.map((s, idx) => (
              <div key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12.5, minWidth: 0 }}>
                <span style={{ marginTop: 2, flexShrink: 0, display: 'inline-flex' }}>
                  {s.status === 'done' ? (
                    <CheckCircle2 size={14} color="var(--ok)" />
                  ) : s.status === 'failed' ? (
                    <XCircle size={14} color="var(--danger)" />
                  ) : s.status === 'in_progress' ? (
                    <Loader2 size={14} className="studio-spin" color="var(--text)" />
                  ) : (
                    <Circle size={14} color="var(--text-subtle)" />
                  )}
                </span>
                <span
                  style={{
                    color: s.status === 'done' ? 'var(--text-muted)' : 'var(--text)',
                    minWidth: 0,
                    overflowWrap: 'anywhere',
                    wordBreak: 'break-word',
                  }}
                >
                  {s.title}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {subagents.length > 0 && (
        <div className="subagent-card" data-testid="subagent-lanes-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
            {isCouncil ? <Scale size={14} color="var(--accent-blue)" /> : <Users size={14} color="var(--text-muted)" />}
            <strong>
              {isCouncil ? `Council Debate (${subagents.length})` : `Team Bots Active (${subagents.length})`}
            </strong>
          </div>
          {subagents.map((sa) => {
            const targetSlug = (sa.bot_slug || '').trim();
            const targetName = sa.bot_name || targetSlug || 'Worker';
            const callerName = sa.caller_bot_name || defaultCallerName;
            const rawGoalText = (sa.delegated_goal || sa.goal || '').replace(/\s+/g, ' ').trim();
            const isLongGoal = rawGoalText.length > 160;
            const isGoalExpanded = Boolean(expandedGoals[sa.task_id]);
            const goalText =
              isLongGoal && !isGoalExpanded ? `${rawGoalText.slice(0, 157)}...` : rawGoalText;
            const joinText = sa.joined_notice || `${targetName} joined the conversation`;
            const matchedBot = bots.find(
              (b) =>
                (sa.bot_id && b.id === sa.bot_id) ||
                (targetSlug && b.slug.toLowerCase() === targetSlug.toLowerCase()) ||
                b.name.toLowerCase() === targetName.toLowerCase(),
            );
            const showBotRole = Boolean(
              matchedBot?.role &&
                matchedBot.role.trim().toLowerCase() !== targetName.trim().toLowerCase(),
            );
            const av = matchedBot
              ? avatarMap[matchedBot.id] || getDefaultAvatarForBot(matchedBot.id, matchedBot.role)
              : getDefaultAvatarForBot(sa.bot_id || targetSlug || targetName);
            const reportContent = sanitizeDisplayError(sa.report || sa.summary);

            return (
              <div
                key={sa.task_id}
                className="subagent-lane"
                data-status={sa.status}
                style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, minWidth: 0 }}
              >
                <div className="bot-ping-header" data-testid="live-bot-ping-header">
                  <strong>{callerName}</strong>{' '}
                  <span className="bot-ping-arrow">&rarr;</span>{' '}
                  <span className="mention-bot-blue">@{targetName}</span>
                  {goalText && <span className="bot-ping-goal">: {goalText}</span>}
                  {isLongGoal && (
                    <button
                      type="button"
                      className="goal-expand-btn"
                      onClick={() =>
                        setExpandedGoals((prev) => ({ ...prev, [sa.task_id]: !prev[sa.task_id] }))
                      }
                    >
                      {isGoalExpanded ? 'Show less' : 'More'}
                    </button>
                  )}
                </div>

                <div className="bot-join-banner" data-testid="live-bot-join-banner">
                  <Bot size={13} />
                  <span>{joinText}</span>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1, flexWrap: 'wrap' }}>
                    <GeminiBot3D
                      shape={av.shape}
                      finish={normalizeBotFinish(av.finish)}
                      mood={
                        sa.status === 'running'
                          ? 'working'
                          : sa.status === 'completed'
                            ? 'happy'
                            : sa.status === 'needs_revision'
                              ? 'thinking'
                              : 'idle'
                      }
                      size={24}
                    />
                    {sa.status === 'running' ? (
                      <span className="pulse-dot" />
                    ) : sa.status === 'completed' ? (
                      <CheckCircle2 size={14} color="var(--ok)" style={{ flexShrink: 0 }} />
                    ) : sa.status === 'needs_revision' ? (
                      <RefreshCw size={14} color="var(--warn, #f59e0b)" style={{ flexShrink: 0 }} />
                    ) : sa.status === 'failed' ? (
                      <XCircle size={14} color="var(--danger)" style={{ flexShrink: 0 }} />
                    ) : (
                      <Circle size={14} color="var(--text-subtle)" style={{ flexShrink: 0 }} />
                    )}
                    <span className="badge">{targetName}</span>
                    {(sa.role || showBotRole) && (
                      <span className="team-pill-badge">
                        {sa.role || matchedBot?.role}
                      </span>
                    )}
                    {sa.mode && (
                      <span
                        className={`team-pill-badge ${
                          sa.mode === 'implement'
                            ? 'mode-implement'
                            : sa.mode === 'review'
                              ? 'mode-review'
                              : ''
                        }`}
                      >
                        {sa.mode}
                      </span>
                    )}
                    {sa.review_status && sa.review_status !== 'pending' && (
                      <span
                        className={`team-pill-badge ${
                          sa.review_status === 'approved'
                            ? 'verdict-approved'
                            : 'verdict-changes'
                        }`}
                      >
                        {sa.review_status === 'approved' ? 'Approved' : 'Revision requested'}
                      </span>
                    )}
                    {sa.rounds !== undefined && sa.rounds > 1 && (
                      <span className="badge blue">Rev #{sa.rounds}</span>
                    )}
                    {sa.round !== undefined && (
                      <span className="badge blue">Round {sa.round}</span>
                    )}
                    {sa.stance && (
                      <span className="badge">{sa.stance}</span>
                    )}
                  </div>
                  <span
                    className={`badge ${
                      sa.status === 'completed'
                        ? 'ok'
                        : sa.status === 'failed'
                          ? 'danger'
                          : sa.status === 'needs_revision'
                            ? 'warn'
                            : ''
                    }`}
                    style={{ flexShrink: 0 }}
                  >
                    {sa.status === 'completed'
                      ? `Reported (${sa.evidence_count ?? sa.changed_files?.length ?? 0})`
                      : sa.status === 'needs_revision'
                        ? 'Revising'
                        : sa.status === 'failed'
                          ? 'Failed'
                          : sa.status === 'canceled'
                            ? 'Stopped'
                            : 'Running'}
                  </span>
                </div>

                {Array.isArray(sa.changed_files) && sa.changed_files.length > 0 && (
                  <div className="team-pill-row" data-testid="subagent-changed-files">
                    {sa.changed_files.slice(0, 6).map((cf) => (
                      <span key={cf} className="team-pill-badge">
                        {cf}
                      </span>
                    ))}
                    {sa.changed_files.length > 6 && (
                      <span className="team-pill-badge">+{sa.changed_files.length - 6} files</span>
                    )}
                  </div>
                )}

                {sa.status === 'running' && (sa.current_action || sa.current_phase) && (
                  <div
                    className={`subagent-live-action ${sa.current_phase === 'retrying' ? 'is-retrying' : ''}`}
                    data-testid="subagent-live-action"
                  >
                    {sa.current_phase === 'retrying' ? (
                      <RefreshCw size={11.5} className="studio-spin" color="var(--warn, #f59e0b)" />
                    ) : (
                      <Loader2 size={11.5} className="studio-spin" color="#38bdf8" />
                    )}
                    <span className="subagent-live-action-text">
                      {sa.current_action || sa.current_phase}
                    </span>
                  </div>
                )}

                {Array.isArray(sa.activities) && sa.activities.length > 0 && (() => {
                  const fullShow = Boolean(expandedTraces[sa.task_id]);
                  const acts = fullShow ? sa.activities : sa.activities.slice(-4);
                  return (
                    <div className="subagent-activity-log" data-testid="subagent-activity-log">
                      <div className="subagent-activity-head">
                        <span>Live Trace ({sa.activities.length})</span>
                        {sa.activities.length > 4 && (
                          <button
                            type="button"
                            className="tool-trace-toggle-btn"
                            onClick={() =>
                              setExpandedTraces((prev) => ({
                                ...prev,
                                [sa.task_id]: !prev[sa.task_id],
                              }))
                            }
                          >
                            {fullShow ? 'Show less' : `All ${sa.activities.length}`}
                          </button>
                        )}
                      </div>
                      {acts.map((act) => {
                        const isTerminal = act.category === 'terminal';
                        const hasOut = Boolean(act.output_preview);
                        const outOpen = Boolean(openActOutputs[`${sa.task_id}_${act.id}`]);
                        return (
                          <div key={act.id} className="subagent-activity-item">
                            <div
                              className="subagent-activity-row"
                              onClick={
                                hasOut
                                  ? () =>
                                      setOpenActOutputs((prev) => ({
                                        ...prev,
                                        [`${sa.task_id}_${act.id}`]: !prev[`${sa.task_id}_${act.id}`],
                                      }))
                                  : undefined
                              }
                              style={{ cursor: hasOut ? 'pointer' : 'default' }}
                            >
                              <span style={{ display: 'inline-flex', flexShrink: 0, color: 'var(--text-subtle)' }}>
                                {act.phase === 'tool_started' && sa.status === 'running' ? (
                                  <Loader2 size={11} className="studio-spin" color="#38bdf8" />
                                ) : act.category === 'terminal' ? (
                                  <Terminal size={11} />
                                ) : act.category === 'edit' ? (
                                  <PencilLine size={11} />
                                ) : act.category === 'web' ? (
                                  <Globe size={11} />
                                ) : act.category === 'read' || act.category === 'search' || act.category === 'analyze' ? (
                                  <FileSearch size={11} />
                                ) : (
                                  <Wrench size={11} />
                                )}
                              </span>
                              <span className={`tool-trace-detail ${isTerminal ? 'is-mono' : ''}`}>
                                {act.detail}
                              </span>
                              <span className="tool-trace-status">
                                {act.phase === 'tool_started' && sa.status === 'running' ? (
                                  <span className="tool-trace-chip is-running">Running</span>
                                ) : act.phase === 'tool_started' ? (
                                  <span className="tool-trace-chip">Stopped</span>
                                ) : act.ok === false ? (
                                  <span className="tool-trace-chip is-error">
                                    {typeof act.exit_code === 'number' ? `exit ${act.exit_code}` : 'Failed'}
                                  </span>
                                ) : (
                                  <span className="tool-trace-chip is-ok">
                                    {typeof act.exit_code === 'number' ? `exit ${act.exit_code}` : 'Done'}
                                  </span>
                                )}
                                {hasOut && (
                                  <span className="tool-trace-chevron" aria-hidden="true">
                                    {outOpen ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                                  </span>
                                )}
                              </span>
                            </div>
                            {hasOut && outOpen && (
                              <pre className="tool-trace-output">{act.output_preview}</pre>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}

                {!reportContent && sa.live_preview && (
                  <div className="subagent-live-preview" data-testid="subagent-live-preview">
                    {sa.live_preview}
                  </div>
                )}

                {reportContent && (
                  <div
                    className="reading-prose worker-report-markdown"
                    data-testid="live-subagent-report-markdown"
                    dangerouslySetInnerHTML={{
                      __html: renderSafeMarkdown(reportContent, sa.status === 'running', knownBotNames),
                    }}
                  />
                )}
              </div>
            );
          })}
          {mailboxMessages.length > 0 && (
            <div className="team-mailbox-feed" data-testid="team-mailbox-feed">
              <strong style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                Team Mailbox &amp; Review ({mailboxMessages.length})
              </strong>
              {mailboxMessages.slice(-6).map((mb) => (
                <div key={mb.id} className="team-mailbox-msg">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 2 }}>
                    <strong style={{ color: 'var(--text)' }}>{mb.from}</strong>
                    <span>&rarr;</span>
                    <span className="mention-bot-blue">@{mb.to}</span>
                    {mb.review_verdict && (
                      <span
                        className={`team-pill-badge ${
                          mb.review_verdict === 'approved' ? 'verdict-approved' : 'verdict-changes'
                        }`}
                      >
                        {mb.review_verdict === 'approved' ? 'Approved' : 'Changes requested'}
                      </span>
                    )}
                  </div>
                  <div>{mb.body}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {councilVerdict && (
        <div className="plan-card" data-testid="council-verdict-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
            <Scale size={14} color="var(--accent-blue)" />
            <strong>Council Final Verdict</strong>
          </div>
          <div
            className="reading-prose worker-report-markdown"
            dangerouslySetInnerHTML={{
              __html: renderSafeMarkdown(councilVerdict, false, knownBotNames),
            }}
          />
        </div>
      )}
    </div>
  );
};
