import React from 'react';
import { Bot, CheckCircle2, Circle, Loader2, Scale, Users, XCircle } from 'lucide-react';
import type { BotProfile } from '../lib/runtime';
import { renderSafeMarkdown } from '../lib/markdown';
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
  status: 'running' | 'completed';
  evidence_count?: number;
  report?: string;
  summary?: string;
  phase?: string;
  round?: number;
  stance?: string;
  verdict?: string;
}

export const LivePlanAndSubagents: React.FC<{
  planSteps: PlanStepItem[];
  subagents: SubagentLaneItem[];
  bots?: BotProfile[];
  avatarMap?: Record<string, BotAvatarConfig>;
  defaultCallerName?: string;
  councilMode?: boolean;
  councilVerdict?: string | null;
}> = ({
  planSteps,
  subagents,
  bots = [],
  avatarMap = {},
  defaultCallerName = 'Gemini',
  councilMode = false,
  councilVerdict = null,
}) => {
  if (planSteps.length === 0 && subagents.length === 0 && !councilVerdict) return null;
  const knownBotNames = bots.map((b) => b.name);
  const [expandedGoals, setExpandedGoals] = React.useState<Record<string, boolean>>({});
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
            const reportContent = sa.report || sa.summary;

            return (
              <div
                key={sa.task_id}
                className="subagent-lane"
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
                      mood={sa.status === 'running' ? 'working' : 'happy'}
                      size={24}
                    />
                    {sa.status === 'running' ? (
                      <span className="pulse-dot" />
                    ) : (
                      <CheckCircle2 size={14} color="var(--ok)" style={{ flexShrink: 0 }} />
                    )}
                    <span className="badge">{targetName}</span>
                    {sa.round !== undefined && (
                      <span className="badge blue">Round {sa.round}</span>
                    )}
                    {sa.stance && (
                      <span className="badge">{sa.stance}</span>
                    )}
                    {showBotRole && (
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {matchedBot?.role}
                      </span>
                    )}
                  </div>
                  <span className={`badge ${sa.status === 'completed' ? 'ok' : ''}`} style={{ flexShrink: 0 }}>
                    {sa.status === 'completed' ? `Reported (${sa.evidence_count ?? 0})` : 'Running'}
                  </span>
                </div>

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
