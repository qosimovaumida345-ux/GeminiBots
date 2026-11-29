import React from 'react';
import { CheckCircle2, Circle, Loader2, XCircle, Users } from 'lucide-react';

export interface PlanStepItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';
}

export interface SubagentLaneItem {
  task_id: string;
  bot_id?: string | null;
  bot_slug: string;
  bot_name?: string;
  goal: string;
  status: 'running' | 'completed';
  evidence_count?: number;
  report?: string;
}

export const LivePlanAndSubagents: React.FC<{
  planSteps: PlanStepItem[];
  subagents: SubagentLaneItem[];
}> = ({ planSteps, subagents }) => {
  if (planSteps.length === 0 && subagents.length === 0) return null;

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {planSteps.length > 0 && (
        <div className="plan-card" data-testid="live-plan-card">
          <strong style={{ fontSize: 12.5 }}>Execution Plan</strong>
          <div style={{ display: 'grid', gap: 5 }}>
            {planSteps.map((s, idx) => (
              <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
                {s.status === 'done' ? (
                  <CheckCircle2 size={14} color="var(--ok)" />
                ) : s.status === 'failed' ? (
                  <XCircle size={14} color="var(--danger)" />
                ) : s.status === 'in_progress' ? (
                  <Loader2 size={14} className="studio-spin" color="var(--text)" />
                ) : (
                  <Circle size={14} color="var(--text-subtle)" />
                )}
                <span style={{ color: s.status === 'done' ? 'var(--text-muted)' : 'var(--text)' }}>{s.title}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {subagents.length > 0 && (
        <div className="subagent-card" data-testid="subagent-lanes-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
            <Users size={14} color="var(--text-muted)" />
            <strong>Team Bots Active ({subagents.length})</strong>
          </div>
          {subagents.map((sa) => (
            <div key={sa.task_id} className="subagent-lane" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  {sa.status === 'running' ? <span className="pulse-dot" /> : <CheckCircle2 size={14} color="var(--ok)" />}
                  <span className="badge">{sa.bot_name || sa.bot_slug}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sa.goal}</span>
                </div>
                <span className={`badge ${sa.status === 'completed' ? 'ok' : ''}`}>
                  {sa.status === 'completed' ? `Reported (${sa.evidence_count ?? 0})` : 'Running'}
                </span>
              </div>
              {sa.report && (
                <div className="subagent-report-preview">
                  {sa.report.slice(0, 260)}
                  {sa.report.length > 260 ? '…' : ''}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
