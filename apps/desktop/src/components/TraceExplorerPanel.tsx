import React, { useCallback, useEffect, useState } from 'react';
import { Activity, ChevronDown, ChevronRight, RefreshCw, Search } from 'lucide-react';
import type { DiagnosticTraceItem, RuntimeApiClient } from '../lib/runtime';
import { StudioSelect } from './StudioSelect';

export interface TraceExplorerPanelProps {
  client: RuntimeApiClient;
  compact?: boolean;
  initialTraces?: DiagnosticTraceItem[];
  initialLoaded?: boolean;
}

const STAGE_OPTIONS = [
  { value: '', label: 'All stages' },
  { value: 'routing', label: 'Routing' },
  { value: 'context', label: 'Context build' },
  { value: 'ttft', label: 'Provider TTFT' },
  { value: 'stream', label: 'Stream' },
  { value: 'deepdive', label: 'DeepDive' },
  { value: 'error', label: 'Errors only' },
];

const MIN_MS_OPTIONS = [
  { value: '0', label: 'All durations' },
  { value: '500', label: '> 500ms' },
  { value: '1500', label: '> 1.5s' },
  { value: '5000', label: '> 5s' },
];

function fmtMs(val?: number | null): string {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return '—';
  if (val >= 1000) return `${(val / 1000).toFixed(2)}s`;
  return `${Math.round(val)}ms`;
}

export const TraceExplorerPanel: React.FC<TraceExplorerPanelProps> = ({
  client,
  compact = false,
  initialTraces,
  initialLoaded,
}) => {
  const [traces, setTraces] = useState<DiagnosticTraceItem[]>(initialTraces ?? []);
  const [traceIdFilter, setTraceIdFilter] = useState('');
  const [stageFilter, setStageFilter] = useState('');
  const [minMsFilter, setMinMsFilter] = useState('0');
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(initialLoaded ?? initialTraces !== undefined);
  const [error, setError] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const loadTraces = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const minMs = Number(minMsFilter);
      const res = await client.getDiagnosticsTraces({
        trace_id: traceIdFilter.trim() || undefined,
        stage: stageFilter || undefined,
        min_ms: Number.isFinite(minMs) && minMs > 0 ? minMs : undefined,
        limit: compact ? 25 : 50,
      });
      setTraces(Array.isArray(res?.traces) ? res.traces : []);
      setLoaded(true);
    } catch (err: any) {
      setError(err?.message || 'Unable to load traces');
      setLoaded(true);
    } finally {
      setLoading(false);
    }
  }, [client, traceIdFilter, stageFilter, minMsFilter, compact]);

  useEffect(() => {
    if (initialTraces !== undefined) return;
    void loadTraces();
  }, [loadTraces, initialTraces]);

  return (
    <section
      className={`panel-card trace-explorer-panel ${compact ? 'is-compact' : ''}`}
      data-testid="trace-explorer-panel"
    >
      <div className="trace-explorer-head">
        <div className="trace-explorer-title">
          <Activity size={15} />
          <strong>Trace explorer</strong>
          <span className="badge num-tabular">{traces.length}</span>
        </div>
        <button
          type="button"
          className="pill-btn"
          data-testid="trace-explorer-refresh"
          style={{ minHeight: 28, fontSize: 12 }}
          disabled={loading}
          onClick={() => void loadTraces()}
        >
          <RefreshCw size={12} className={loading ? 'studio-spin' : ''} />
          <span>Refresh</span>
        </button>
      </div>

      <p className="trace-explorer-sub">
        Real per-request routing, TTFT, and DeepDive latency records from local diagnostics.
      </p>

      <div className="trace-explorer-filters">
        <label className="trace-filter-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="text"
            className="studio-input compact"
            data-testid="trace-explorer-filter-id"
            placeholder="Filter by Trace ID..."
            aria-label="Filter by Trace ID"
            value={traceIdFilter}
            onChange={(e) => setTraceIdFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void loadTraces();
            }}
          />
        </label>
        <StudioSelect
          compact
          ariaLabel="Trace stage filter"
          testId="trace-explorer-stage-select"
          value={stageFilter}
          onChange={setStageFilter}
          options={STAGE_OPTIONS}
        />
        <StudioSelect
          compact
          ariaLabel="Minimum elapsed filter"
          testId="trace-explorer-minms-select"
          value={minMsFilter}
          onChange={setMinMsFilter}
          options={MIN_MS_OPTIONS}
        />
      </div>

      {error && (
        <div className="trace-explorer-error" data-testid="trace-explorer-error" role="alert">
          {error}
        </div>
      )}

      {loaded && traces.length === 0 && !error ? (
        <div className="trace-explorer-empty" data-testid="trace-explorer-empty">
          No traces recorded yet
        </div>
      ) : (
        <div className="trace-explorer-list" data-testid="trace-explorer-list">
          {traces.map((tr) => {
            const rowKey = tr.trace_id || `${tr.component || 'req'}-${tr.created_at || ''}`;
            const isExpanded = expandedId === rowKey;
            const statusLower = String(tr.status || '').toLowerCase();
            const badgeClass =
              statusLower === 'failed' || statusLower === 'error'
                ? 'danger'
                : statusLower === 'canceled' || statusLower === 'interrupted'
                  ? 'warn'
                  : 'ok';
            return (
              <div key={rowKey} className="trace-row-card" data-testid={`trace-row-${tr.trace_id}`}>
                <button
                  type="button"
                  className="trace-row-summary"
                  aria-expanded={isExpanded}
                  onClick={() => setExpandedId(isExpanded ? null : rowKey)}
                >
                  <div className="trace-row-main">
                    {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <code className="trace-row-id">{tr.trace_id || 'unknown'}</code>
                    {tr.component && <span className="badge">{tr.component}</span>}
                    {tr.status && <span className={`badge ${badgeClass}`}>{tr.status}</span>}
                  </div>
                  <div className="trace-row-metrics num-tabular">
                    <span>TTFT {fmtMs(tr.provider_ttft_ms)}</span>
                    <span>Total {fmtMs(tr.total_ms)}</span>
                  </div>
                </button>
                {isExpanded && (
                  <div className="trace-row-detail">
                    <div className="trace-detail-grid">
                      <div>
                        <span>Requested model</span>
                        <code>{tr.requested_model || '—'}</code>
                      </div>
                      <div>
                        <span>Effective model</span>
                        <code>{tr.effective_model_id || tr.resolved_model || '—'}</code>
                      </div>
                      <div>
                        <span>Provider</span>
                        <code>{tr.resolved_provider || '—'}</code>
                      </div>
                      <div>
                        <span>Context build</span>
                        <code className="num-tabular">{fmtMs(tr.context_build_ms)}</code>
                      </div>
                      <div>
                        <span>IPC / Routing</span>
                        <code className="num-tabular">
                          {fmtMs(tr.ipc_ms)} / {fmtMs(tr.routing_ms)}
                        </code>
                      </div>
                      <div>
                        <span>Failovers / Retries</span>
                        <code className="num-tabular">
                          {tr.failover_count ?? 0} / {tr.retry_count ?? 0}
                        </code>
                      </div>
                      <div>
                        <span>Prompt chars</span>
                        <code className="num-tabular">{tr.prompt_chars ?? '—'}</code>
                      </div>
                      <div>
                        <span>Active tools</span>
                        <code className="num-tabular">{tr.active_tool_count ?? '—'}</code>
                      </div>
                      {tr.error_code && (
                        <div>
                          <span>Error code</span>
                          <code style={{ color: 'var(--danger)' }}>{tr.error_code}</code>
                        </div>
                      )}
                    </div>
                    {tr.spans && tr.spans.length > 0 && (
                      <div className="trace-spans-strip">
                        {tr.spans.map((sp, i) => (
                          <span key={`${sp.stage || i}`} className="trace-span-chip num-tabular">
                            {sp.stage || 'step'}: {fmtMs(sp.duration_ms ?? sp.ms)}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
