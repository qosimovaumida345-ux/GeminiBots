import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bot,
  Clock,
  Cpu,
  FolderGit2,
  Gauge,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Wrench,
} from 'lucide-react';
import type {
  AnalyticsResponse,
  BotEvolutionProposal,
  BotProfile,
  HarnessAuditReport,
  HarnessSummaryResponse,
  RuntimeApiClient,
} from '../lib/runtime';
import { StudioSelect } from './StudioSelect';
import { TraceExplorerPanel } from './TraceExplorerPanel';
import { useI18n } from '../lib/i18n';

export interface AnalyticsViewProps {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  bots?: BotProfile[];
  activeBotId?: string | null;
  onBotUpdated?: () => void;
}

function safeNum(val: unknown, fallback = 0): number {
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({
  client,
  workspaceRoot,
  bots = [],
  activeBotId = null,
  onBotUpdated,
}) => {
  const { t } = useI18n();
  const [subTab, setSubTab] = useState<'overview' | 'harness'>('overview');
  const [days, setDays] = useState<7 | 30>(7);
  const [scope, setScope] = useState<'all' | 'workspace'>('all');
  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Harness 2.0 & Self-Improvement State
  const [harness, setHarness] = useState<HarnessSummaryResponse | null>(null);
  const [harnessLoading, setHarnessLoading] = useState(false);
  const [harnessStatus, setHarnessStatus] = useState('');
  const [auditReport, setAuditReport] = useState<HarnessAuditReport | null>(null);
  const [newTrigger, setNewTrigger] = useState('');
  const [newLesson, setNewLesson] = useState('');
  const [hookName, setHookName] = useState('');
  const [hookStage, setHookStage] = useState<'pre_tool' | 'post_edit' | 'pre_done'>('post_edit');
  const [hookPattern, setHookPattern] = useState('*');
  const [hookCommand, setHookCommand] = useState('');
  const [hookAction, setHookAction] = useState<'warn' | 'block'>('warn');
  const [selectedEvoBotId, setSelectedEvoBotId] = useState<string>(activeBotId || bots[0]?.id || '');
  const [evoProposal, setEvoProposal] = useState<BotEvolutionProposal | null>(null);

  useEffect(() => {
    if (!selectedEvoBotId && (activeBotId || bots[0]?.id)) {
      setSelectedEvoBotId(activeBotId || bots[0]?.id || '');
    }
  }, [activeBotId, bots, selectedEvoBotId]);

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await client.getAnalytics({
        days,
        workspace_root: scope === 'workspace' && workspaceRoot ? workspaceRoot : undefined,
      });
      setData(res);
    } catch (err: any) {
      setError(err?.message || 'Failed to load analytics');
    } finally {
      setLoading(false);
    }
  }, [client, days, scope, workspaceRoot]);

  const loadHarness = useCallback(async () => {
    setHarnessLoading(true);
    try {
      const sum = await client.getHarnessSummary(workspaceRoot);
      setHarness(sum);
      if (sum?.self_audit) {
        setAuditReport(sum.self_audit);
      }
    } catch (err: any) {
      setHarnessStatus(err?.message || 'Failed to load Harness summary');
    } finally {
      setHarnessLoading(false);
    }
  }, [client, workspaceRoot]);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  useEffect(() => {
    if (subTab === 'harness') {
      void loadHarness();
    }
  }, [subTab, loadHarness]);

  const summary = data?.summary ?? data?.totals;
  const totalRuns = safeNum(summary?.total_runs ?? data?.total_runs);
  const totalTokens = safeNum(summary?.total_tokens ?? data?.total_tokens);
  const avgTps = safeNum(
    summary?.avg_tokens_per_sec ??
      summary?.avg_tok_per_sec ??
      data?.avg_tokens_per_sec ??
      data?.avg_tok_per_sec,
  );
  const avgLatency = safeNum(summary?.avg_latency_ms ?? data?.avg_latency_ms);
  const rawErrRate = safeNum(summary?.error_rate ?? data?.error_rate);
  const errorRatePct = rawErrRate > 0 && rawErrRate <= 1 ? rawErrRate * 100 : rawErrRate;

  const dailySeries = Array.isArray(data?.daily_series) ? data.daily_series : [];
  const byModel = Array.isArray(data?.by_model) ? data.by_model : [];
  const byProject = Array.isArray(data?.by_project) ? data.by_project : [];
  const maxDailyRuns = Math.max(1, ...dailySeries.map((d) => safeNum(d.runs)));
  const maxDailyTokens = Math.max(1, ...dailySeries.map((d) => safeNum(d.total_tokens ?? d.tokens)));

  return (
    <div className="view-scroll" data-testid="analytics-view">
      <div className="view-container" style={{ display: 'grid', gap: 14 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <BarChart3 size={20} color="var(--accent-blue)" />
            <div>
              <h2 style={{ margin: 0, fontSize: 18 }}>{t('analytics.title')}</h2>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {t('analytics.subtitle')}
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <div style={{ display: 'inline-flex', gap: 4 }} role="tablist" aria-label="Analytics sections">
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'overview'}
                className={`pill-btn ${subTab === 'overview' ? 'primary' : ''}`}
                data-testid="analytics-tab-overview"
                onClick={() => setSubTab('overview')}
              >
                <Gauge size={12} /> {t('analytics.metricsTab')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'harness'}
                className={`pill-btn ${subTab === 'harness' ? 'primary' : ''}`}
                data-testid="analytics-tab-harness"
                onClick={() => setSubTab('harness')}
              >
                <Sparkles size={12} /> {t('harness.tabHarness')}
              </button>
            </div>

            {subTab === 'overview' && (
              <>
                <div style={{ display: 'inline-flex', gap: 4 }} role="group" aria-label="Time window">
                  <button
                    type="button"
                    aria-pressed={days === 7}
                    className={`pill-btn ${days === 7 ? 'primary' : ''}`}
                    data-testid="analytics-window-7d"
                    onClick={() => setDays(7)}
                  >
                    7d
                  </button>
                  <button
                    type="button"
                    aria-pressed={days === 30}
                    className={`pill-btn ${days === 30 ? 'primary' : ''}`}
                    data-testid="analytics-window-30d"
                    onClick={() => setDays(30)}
                  >
                    30d
                  </button>
                </div>

                <div style={{ display: 'inline-flex', gap: 4 }} role="group" aria-label="Project scope">
                  <button
                    type="button"
                    aria-pressed={scope === 'all'}
                    className={`pill-btn ${scope === 'all' ? 'primary' : ''}`}
                    data-testid="analytics-scope-all"
                    onClick={() => setScope('all')}
                  >
                    All Projects
                  </button>
                  {workspaceRoot && (
                    <button
                      type="button"
                      aria-pressed={scope === 'workspace'}
                      className={`pill-btn ${scope === 'workspace' ? 'primary' : ''}`}
                      data-testid="analytics-scope-workspace"
                      onClick={() => setScope('workspace')}
                    >
                      Current Workspace
                    </button>
                  )}
                </div>
              </>
            )}

            <button
              type="button"
              className="pill-btn"
              onClick={() => void (subTab === 'harness' ? loadHarness() : loadAnalytics())}
              disabled={loading || harnessLoading}
              aria-label="Refresh analytics"
            >
              <RefreshCw size={13} className={loading || harnessLoading ? 'studio-spin' : ''} />
            </button>
          </div>
        </div>

        {error && (
          <div className="badge danger" role="alert" style={{ justifySelf: 'start' }}>
            {error}
          </div>
        )}

        {subTab === 'harness' ? (
          <div style={{ display: 'grid', gap: 14 }} data-testid="harness-panel">
            {harnessStatus && (
              <div className="badge ok" style={{ justifySelf: 'start' }}>
                {harnessStatus}
              </div>
            )}

            {/* 1. Self-Audit Health Summary */}
            <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                  <ShieldCheck size={15} color="var(--accent-green, #10B981)" /> Self-Improvement &amp; Run Health Audit
                </strong>
                <button
                  type="button"
                  className="pill-btn primary"
                  data-testid="harness-run-audit-btn"
                  disabled={harnessLoading}
                  onClick={async () => {
                    try {
                      const r = await client.runHarnessSelfAudit(workspaceRoot);
                      setAuditReport(r.audit);
                      setHarnessStatus('Self-audit completed cleanly.');
                    } catch (e: any) {
                      setHarnessStatus(e?.message || 'Audit failed');
                    }
                  }}
                >
                  <Activity size={12} /> Run Self-Audit
                </button>
              </div>
              {auditReport && (
                <div className="analytics-kpi-grid">
                  <div className="analytics-kpi-card">
                    <span className="analytics-kpi-label">Run Success Rate</span>
                    <strong className="analytics-kpi-value num-tabular">
                      {auditReport.runs.success_rate_pct.toFixed(1)}%
                    </strong>
                  </div>
                  <div className="analytics-kpi-card">
                    <span className="analytics-kpi-label">
                      <ThumbsUp size={12} /> / <ThumbsDown size={12} /> Feedback
                    </span>
                    <strong className="analytics-kpi-value num-tabular">
                      {auditReport.feedback.up} / {auditReport.feedback.down}
                    </strong>
                  </div>
                  <div className="analytics-kpi-card">
                    <span className="analytics-kpi-label">Active Instincts</span>
                    <strong className="analytics-kpi-value num-tabular">{auditReport.instinct_count}</strong>
                  </div>
                  <div className="analytics-kpi-card">
                    <span className="analytics-kpi-label">Skill Promotion Ready</span>
                    <strong className="analytics-kpi-value num-tabular">
                      {auditReport.promotion_candidates.length}
                    </strong>
                  </div>
                </div>
              )}
              {auditReport && auditReport.top_failing_tools.length > 0 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
                  <span style={{ color: 'var(--text-muted)' }}>Top failing tools:</span>
                  {auditReport.top_failing_tools.map((ft) => (
                    <span key={ft.tool} className="badge warn">
                      {ft.tool} ({ft.failures})
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* 2. Bot Prompt Evolution Proposal */}
            <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                  <Bot size={15} color="var(--accent-blue)" /> Bot Prompt Evolution (Instincts -&gt; System Prompt Diff)
                </strong>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  {bots.length > 0 && (
                    <StudioSelect
                      compact
                      ariaLabel="Select bot for evolution proposal"
                      value={selectedEvoBotId}
                      options={bots.map((b) => ({ value: b.id, label: b.name }))}
                      onChange={(v) => {
                        setSelectedEvoBotId(v);
                        setEvoProposal(null);
                      }}
                    />
                  )}
                  <button
                    type="button"
                    className="pill-btn"
                    data-testid="harness-check-evolution-btn"
                    disabled={!selectedEvoBotId}
                    onClick={async () => {
                      if (!selectedEvoBotId) return;
                      try {
                        const prop = await client.getBotEvolutionProposal(selectedEvoBotId, workspaceRoot);
                        setEvoProposal(prop);
                      } catch (e: any) {
                        setHarnessStatus(e?.message || 'Evolution check failed');
                      }
                    }}
                  >
                    <Sparkles size={12} /> Check Proposal
                  </button>
                </div>
              </div>
              {evoProposal && (
                <div style={{ display: 'grid', gap: 8 }}>
                  <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{evoProposal.rationale}</div>
                  {evoProposal.has_changes && (
                    <>
                      <pre className="harness-diff-pre">
                        {evoProposal.added_rules.map((r) => `+ ${r}`).join('\n')}
                      </pre>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          type="button"
                          className="pill-btn primary"
                          data-testid="harness-apply-evolution-btn"
                          onClick={async () => {
                            await client.applyBotEvolutionProposal(
                              evoProposal.bot_id,
                              evoProposal.proposed_prompt,
                            );
                            setHarnessStatus(`Updated prompt for ${evoProposal.bot_name}`);
                            setEvoProposal(null);
                            onBotUpdated?.();
                          }}
                        >
                          Apply Prompt Upgrade
                        </button>
                        <button type="button" className="pill-btn" onClick={() => setEvoProposal(null)}>
                          Dismiss
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* 3. Learned Instincts & Skill Promotion */}
            <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                <Sparkles size={15} /> Learned Instincts ({harness?.instincts?.length ?? 0})
              </strong>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  className="studio-input compact"
                  style={{ flex: '1 1 180px' }}
                  placeholder="Trigger pattern (e.g. rust_build_check)"
                  value={newTrigger}
                  onChange={(e) => setNewTrigger(e.target.value)}
                />
                <input
                  className="studio-input compact"
                  style={{ flex: '2 1 280px' }}
                  placeholder="Verified lesson / rule to remember..."
                  value={newLesson}
                  onChange={(e) => setNewLesson(e.target.value)}
                />
                <button
                  type="button"
                  className="pill-btn"
                  onClick={async () => {
                    if (!newTrigger.trim() || !newLesson.trim()) return;
                    await client.addHarnessInstinct({
                      workspace_root: workspaceRoot,
                      trigger_pattern: newTrigger.trim(),
                      lesson: newLesson.trim(),
                      confidence: 0.78,
                    });
                    setNewTrigger('');
                    setNewLesson('');
                    await loadHarness();
                  }}
                >
                  <Plus size={12} /> Add Rule
                </button>
              </div>
              {(harness?.instincts ?? []).length === 0 ? (
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  No learned instincts yet. Click thumbs-down on a response or run tasks to build automatic lessons.
                </div>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {(harness?.instincts ?? []).map((inst) => (
                    <div key={inst.id} className="harness-item-row">
                      <div style={{ minWidth: 0, display: 'grid', gap: 3 }}>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <strong>{inst.trigger_pattern}</strong>
                          <span className="badge ok">{Math.round(inst.confidence * 100)}% conf</span>
                          <span className="badge">{inst.source_kind}</span>
                          {inst.promoted_skill_path && <span className="badge">SKILL.md promoted</span>}
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{inst.lesson}</div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        {!inst.promoted_skill_path && (
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={async () => {
                              const res = await client.promoteInstinctToSkill(inst.id, workspaceRoot);
                              setHarnessStatus(`Promoted instinct to skill: ${res.skill_name}`);
                              await loadHarness();
                            }}
                          >
                            Promote to SKILL.md
                          </button>
                        )}
                        <button
                          type="button"
                          className="pill-btn"
                          title="Delete instinct"
                          onClick={async () => {
                            await client.deleteHarnessInstinct(inst.id);
                            await loadHarness();
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* 4. Lifecycle Hooks & Token Saver Config */}
            <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                <Wrench size={15} /> Harness Lifecycle Hooks &amp; Controls ({harness?.hooks?.length ?? 0})
              </strong>
              <div style={{ display: 'grid', gap: 6 }}>
                {(harness?.hooks ?? []).map((h) => (
                  <div key={h.id} className="harness-item-row">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <strong>{h.name}</strong>
                        <span className="badge">{h.stage}</span>
                        <span className="badge">{h.tool_pattern}</span>
                        <span className="badge">{h.action}</span>
                      </div>
                      {h.command && (
                        <code style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{h.command}</code>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      {h.source !== 'workspace_file' && (
                        <button
                          type="button"
                          className={`pill-btn ${h.enabled ? 'primary' : ''}`}
                          onClick={async () => {
                            await client.upsertHarnessHook({
                              id: h.id,
                              workspace_root: h.workspace_scope === 'global' ? undefined : workspaceRoot,
                              stage: h.stage as 'pre_tool' | 'post_edit' | 'pre_done' | 'config',
                              name: h.name,
                              tool_pattern: h.tool_pattern,
                              command: h.command,
                              action: h.action,
                              enabled: !h.enabled,
                            });
                            await loadHarness();
                          }}
                        >
                          {h.enabled ? 'Enabled' : 'Disabled'}
                        </button>
                      )}
                      {!h.id.startsWith('hook_') && h.source === 'sqlite' && (
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={async () => {
                            await client.deleteHarnessHook(h.id);
                            await loadHarness();
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', paddingTop: 4, alignItems: 'center' }}>
                <StudioSelect
                  compact
                  ariaLabel="Hook lifecycle stage"
                  value={hookStage}
                  options={[
                    { value: 'pre_tool', label: 'PreTool' },
                    { value: 'post_edit', label: 'PostEdit' },
                    { value: 'pre_done', label: 'PreDone Gate' },
                  ]}
                  onChange={(v) => setHookStage(v as 'pre_tool' | 'post_edit' | 'pre_done')}
                />
                <input
                  className="studio-input compact"
                  placeholder="Hook name"
                  value={hookName}
                  onChange={(e) => setHookName(e.target.value)}
                />
                <input
                  className="studio-input compact"
                  style={{ width: 110 }}
                  placeholder="Tool pattern (*)"
                  value={hookPattern}
                  onChange={(e) => setHookPattern(e.target.value)}
                />
                <input
                  className="studio-input compact"
                  style={{ flex: '1 1 200px' }}
                  placeholder="Command (e.g. npm run typecheck)"
                  value={hookCommand}
                  onChange={(e) => setHookCommand(e.target.value)}
                />
                <StudioSelect
                  compact
                  ariaLabel="Hook action mode"
                  value={hookAction}
                  options={[
                    { value: 'warn', label: 'Warn' },
                    { value: 'block', label: 'Block' },
                  ]}
                  onChange={(v) => setHookAction(v as 'warn' | 'block')}
                />
                <button
                  type="button"
                  className="pill-btn"
                  onClick={async () => {
                    if (!hookName.trim() || !hookCommand.trim()) return;
                    await client.upsertHarnessHook({
                      workspace_root: workspaceRoot,
                      stage: hookStage,
                      name: hookName.trim(),
                      tool_pattern: hookPattern.trim() || '*',
                      command: hookCommand.trim(),
                      action: hookAction,
                      enabled: true,
                    });
                    setHookName('');
                    setHookCommand('');
                    await loadHarness();
                  }}
                >
                  <Plus size={12} /> Add Hook
                </button>
              </div>
            </div>

            {/* 5. Background Shells & AST Repo Map */}
            <div className="grid-2" style={{ alignItems: 'start' }}>
              <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                  <Terminal size={15} /> Background Async Shells ({harness?.bg_shells?.length ?? 0})
                </strong>
                {(harness?.bg_shells ?? []).length === 0 ? (
                  <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>No background shells running.</div>
                ) : (
                  (harness?.bg_shells ?? []).map((sh) => (
                    <div key={sh.id} className="harness-item-row">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 600 }}>{sh.command}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {sh.status} · pid={sh.pid ?? '—'} · {sh.buffered_lines} lines
                        </div>
                      </div>
                      {sh.status === 'running' && (
                        <button
                          type="button"
                          className="pill-btn"
                          onClick={async () => {
                            await client.stopBackgroundShell(sh.id);
                            await loadHarness();
                          }}
                        >
                          <Square size={11} /> Stop
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>

              <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
                <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13.5 }}>
                  <FolderGit2 size={15} /> Workspace AST Repo Map
                </strong>
                {!harness?.repo_map ? (
                  <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                    Select a workspace folder to inspect its indexed AST symbol map.
                  </div>
                ) : (
                  <>
                    <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      Scanned {harness.repo_map.scanned_source_files} source files · Mapped{' '}
                      {harness.repo_map.mapped_files} key files
                    </div>
                    <pre className="harness-diff-pre" style={{ maxHeight: 210 }}>
                      {harness.repo_map.repo_map_text}
                    </pre>
                  </>
                )}
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="analytics-kpi-grid" data-testid="analytics-kpis">
          <div className="analytics-kpi-card">
            <span className="analytics-kpi-label">
              <Activity size={13} /> Total Runs
            </span>
            <strong className="analytics-kpi-value num-tabular" data-testid="analytics-total-runs">
              {totalRuns.toLocaleString()}
            </strong>
          </div>
          <div className="analytics-kpi-card">
            <span className="analytics-kpi-label">
              <Cpu size={13} /> Total Tokens
            </span>
            <strong className="analytics-kpi-value num-tabular" data-testid="analytics-total-tokens">
              {totalTokens.toLocaleString()}
            </strong>
          </div>
          <div className="analytics-kpi-card">
            <span className="analytics-kpi-label">
              <Gauge size={13} /> Avg Speed
            </span>
            <strong className="analytics-kpi-value num-tabular" data-testid="analytics-avg-tps">
              {avgTps.toFixed(1)} tok/s
            </strong>
          </div>
          <div className="analytics-kpi-card">
            <span className="analytics-kpi-label">
              <Clock size={13} /> Avg Latency
            </span>
            <strong className="analytics-kpi-value num-tabular" data-testid="analytics-avg-latency">
              {formatDurationMs(avgLatency)}
            </strong>
          </div>
          <div className="analytics-kpi-card">
            <span className="analytics-kpi-label">Error Rate</span>
            <strong className="analytics-kpi-value num-tabular" data-testid="analytics-error-rate">
              {errorRatePct.toFixed(1)}%
            </strong>
          </div>
          {(data?.p50_ttft_ms != null || data?.p95_ttft_ms != null) && (
            <div className="analytics-kpi-card" data-testid="analytics-ttft-card">
              <span className="analytics-kpi-label">
                <Clock size={13} /> TTFT (p50 / p95)
              </span>
              <strong className="analytics-kpi-value num-tabular">
                {formatDurationMs(safeNum(data?.p50_ttft_ms))} / {formatDurationMs(safeNum(data?.p95_ttft_ms))}
              </strong>
            </div>
          )}
          {(data?.avg_llm_ms != null || data?.avg_tool_ms != null) && (
            <div className="analytics-kpi-card" data-testid="analytics-llm-tool-card">
              <span className="analytics-kpi-label">
                <Wrench size={13} /> Avg LLM / Tool
              </span>
              <strong className="analytics-kpi-value num-tabular">
                {formatDurationMs(safeNum(data?.avg_llm_ms))} / {formatDurationMs(safeNum(data?.avg_tool_ms))}
              </strong>
            </div>
          )}
        </div>

        {data?.error_breakdown && Object.keys(data.error_breakdown).length > 0 && (
          <div className="panel-card" data-testid="analytics-error-breakdown" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <strong style={{ fontSize: 12.5, marginRight: 4 }}>Error breakdown:</strong>
            {Object.entries(data.error_breakdown).map(([code, count]) => (
              <span key={code} className="badge danger num-tabular">
                {code}: {count}
              </span>
            ))}
          </div>
        )}

        <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong style={{ fontSize: 13.5 }}>Daily Activity ({days}d)</strong>
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {dailySeries.length} day bucket(s)
            </span>
          </div>

          {dailySeries.length === 0 ? (
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)', padding: '12px 0' }}>
              No daily run activity recorded in this period yet.
            </div>
          ) : (
            <div className="analytics-bar-chart" data-testid="analytics-daily-chart">
              {dailySeries.map((pt) => {
                const runsVal = safeNum(pt.runs);
                const tokVal = safeNum(pt.total_tokens ?? pt.tokens);
                const heightPct = runsVal > 0 ? Math.max(8, Math.round((runsVal / maxDailyRuns) * 100)) : 4;
                const tokenHeightPct =
                  tokVal > 0 ? Math.max(8, Math.round((tokVal / maxDailyTokens) * 100)) : 4;
                return (
                  <div
                    key={pt.date}
                    className="analytics-bar-col"
                    title={`${pt.date}: ${runsVal} run(s), ${tokVal.toLocaleString()} tokens`}
                  >
                    <div className="analytics-bar-track">
                      <div
                        className="analytics-bar-fill"
                        style={{ height: `${Math.max(heightPct, tokenHeightPct)}%` }}
                      />
                    </div>
                    <span className="analytics-bar-count num-tabular">{runsVal}</span>
                    <span className="analytics-bar-label">{pt.date.slice(5)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="grid-2" style={{ alignItems: 'start' }}>
          <div className="panel-card" style={{ display: 'grid', gap: 10, overflowX: 'auto' }}>
            <strong style={{ fontSize: 13.5 }}>By Model ({byModel.length})</strong>
            {byModel.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>No model metrics yet.</div>
            ) : (
              <table className="analytics-table" data-testid="analytics-by-model-table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Runs</th>
                    <th>Tokens</th>
                    <th>tok/s</th>
                    <th>Errors</th>
                  </tr>
                </thead>
                <tbody>
                  {byModel.map((row) => (
                    <tr key={`${row.provider_id || ''}:${row.model_id}`}>
                      <td style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>{row.model_id}</td>
                      <td className="num-tabular">{safeNum(row.runs)}</td>
                      <td className="num-tabular">{safeNum(row.total_tokens ?? row.tokens).toLocaleString()}</td>
                      <td className="num-tabular">
                        {safeNum(row.avg_tokens_per_sec ?? row.avg_tok_per_sec).toFixed(1)}
                      </td>
                      <td className="num-tabular">{safeNum(row.failed_runs ?? row.errors)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="panel-card" style={{ display: 'grid', gap: 10, overflowX: 'auto' }}>
            <strong style={{ fontSize: 13.5 }}>
              <FolderGit2 size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              By Project ({byProject.length})
            </strong>
            {byProject.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>No project metrics yet.</div>
            ) : (
              <table className="analytics-table" data-testid="analytics-by-project-table">
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>Runs</th>
                    <th>Tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {byProject.map((row) => (
                    <tr key={row.workspace_root || row.project_name || 'default'}>
                      <td
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: 11.5,
                          maxWidth: 260,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={row.workspace_root}
                      >
                        {row.project_name || row.workspace_root || 'Scratch'}
                      </td>
                      <td className="num-tabular">{safeNum(row.runs)}</td>
                      <td className="num-tabular">{safeNum(row.total_tokens ?? row.tokens).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>

        <TraceExplorerPanel client={client} compact />
          </>
        )}
      </div>
    </div>
  );
};
