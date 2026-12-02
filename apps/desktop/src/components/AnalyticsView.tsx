import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  BarChart3,
  Clock,
  Cpu,
  FolderGit2,
  Gauge,
  RefreshCw,
} from 'lucide-react';
import type { AnalyticsResponse, RuntimeApiClient } from '../lib/runtime';

export interface AnalyticsViewProps {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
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

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({ client, workspaceRoot }) => {
  const [days, setDays] = useState<7 | 30>(7);
  const [scope, setScope] = useState<'all' | 'workspace'>('all');
  const [data, setData] = useState<AnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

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

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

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
              <h2 style={{ margin: 0, fontSize: 18 }}>Workspace &amp; Model Analytics</h2>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Token usage, speed (tok/s), latency, and error rates across runs.
              </span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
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

            <button
              type="button"
              className="pill-btn"
              onClick={() => void loadAnalytics()}
              disabled={loading}
              aria-label="Refresh analytics"
            >
              <RefreshCw size={13} className={loading ? 'studio-spin' : ''} />
            </button>
          </div>
        </div>

        {error && (
          <div className="badge danger" role="alert" style={{ justifySelf: 'start' }}>
            {error}
          </div>
        )}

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
        </div>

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
      </div>
    </div>
  );
};
