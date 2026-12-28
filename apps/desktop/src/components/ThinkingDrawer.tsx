import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  Brain,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  DatabaseZap,
  Gauge,
  Loader2,
  Route,
} from 'lucide-react';
import type { RunUsageMetrics } from '../lib/runtime';

export interface ThinkingStepTelemetry {
  step_index?: number;
  model?: string | null;
  reasoning_effort?: string | null;
  effort_status?: 'applied' | 'mapped' | 'unsupported' | string | null;
  effort_applied?: string | null;
  adaptive_mode?: boolean;
  tokens_per_sec?: number | null;
  ttft_ms?: number | null;
  thinking_ms?: number | null;
  llm_ms?: number | null;
  tool_ms?: number | null;
  context_build_ms?: number | null;
  routing_ms?: number | null;
  total_ms?: number | null;
  provider_tier?: string | null;
  failover_count?: number | null;
  cached_tokens?: number | null;
  upstream_latency_ms?: number | null;
  usage?: RunUsageMetrics | null;
}

export interface ThinkingDrawerProps {
  reasoning?: string | null;
  isStreaming?: boolean;
  activeStepText?: string;
  modelId?: string | null;
  reasoningEffort?: string | null;
  effortStatus?: 'applied' | 'mapped' | 'unsupported' | string | null;
  effortApplied?: string | null;
  adaptiveMode?: boolean;
  tokensPerSec?: number | null;
  ttftMs?: number | null;
  thinkingMs?: number | null;
  llmMs?: number | null;
  toolMs?: number | null;
  contextBuildMs?: number | null;
  routingMs?: number | null;
  totalMs?: number | null;
  providerTier?: string | null;
  failoverCount?: number | null;
  cachedTokens?: number | null;
  upstreamLatencyMs?: number | null;
  usage?: RunUsageMetrics | null;
  steps?: ThinkingStepTelemetry[];
  startedAtMs?: number | null;
}

function formatMs(ms?: number | null): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export function formatStudioRouteLabel(tier?: string | null): string | null {
  const raw = String(tier || '').trim().toLowerCase();
  if (!raw || raw === 'none') return null;
  if (raw.includes('tier1') || raw.includes('primary') || raw.includes('fast')) {
    return 'Fast Route';
  }
  if (raw.includes('tier2') || raw.includes('secondary') || raw.includes('relay')) {
    return 'Relay Route';
  }
  if (raw.includes('tier3') || raw.includes('fallback') || raw.includes('core')) {
    return 'Core Route';
  }
  return 'Studio Route';
}

export const ThinkingDrawer: React.FC<ThinkingDrawerProps> = React.memo(({
  reasoning = '',
  isStreaming = false,
  activeStepText = '',
  modelId = null,
  reasoningEffort = null,
  effortStatus = null,
  effortApplied = null,
  adaptiveMode = false,
  tokensPerSec = null,
  ttftMs = null,
  thinkingMs = null,
  llmMs = null,
  toolMs = null,
  contextBuildMs = null,
  routingMs = null,
  totalMs = null,
  providerTier = null,
  failoverCount = null,
  cachedTokens = null,
  upstreamLatencyMs = null,
  usage = null,
  steps = [],
  startedAtMs = null,
}) => {
  const [open, setOpen] = useState(true);
  const startRef = useRef<number>(startedAtMs ?? Date.now());
  const [elapsedMs, setElapsedMs] = useState<number>(0);

  const cleaned = String(reasoning || '').trim();
  const fallbackStep = String(activeStepText || '').trim();

  useEffect(() => {
    if (typeof startedAtMs === 'number' && startedAtMs > 0) {
      startRef.current = startedAtMs;
    }
  }, [startedAtMs]);

  useEffect(() => {
    if (isStreaming) {
      setOpen(true);
      if (!startedAtMs) {
        startRef.current = Date.now();
      }
      setElapsedMs(Math.max(0, Date.now() - startRef.current));
      const timer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        setElapsedMs(Math.max(0, Date.now() - startRef.current));
      }, 250);
      return () => window.clearInterval(timer);
    }
    return undefined;
  }, [isStreaming, startedAtMs]);

  const latestStep = steps.length > 0 ? steps[steps.length - 1] : null;
  const effectiveProviderTier =
    providerTier ?? latestStep?.provider_tier ?? usage?.provider_tier ?? null;
  const effectiveRouteLabel = formatStudioRouteLabel(effectiveProviderTier);
  const effectiveFailoverCount =
    typeof failoverCount === 'number' && Number.isFinite(failoverCount)
      ? failoverCount
      : typeof latestStep?.failover_count === 'number'
        ? latestStep.failover_count
        : typeof usage?.failover_count === 'number'
          ? usage.failover_count
          : 0;
  const effectiveCachedTokens =
    typeof cachedTokens === 'number' && Number.isFinite(cachedTokens) && cachedTokens > 0
      ? cachedTokens
      : typeof latestStep?.cached_tokens === 'number' && latestStep.cached_tokens > 0
        ? latestStep.cached_tokens
        : typeof usage?.cached_tokens === 'number' && usage.cached_tokens > 0
          ? usage.cached_tokens
          : null;
  const effectiveUpstreamMs =
    typeof upstreamLatencyMs === 'number' && Number.isFinite(upstreamLatencyMs)
      ? upstreamLatencyMs
      : latestStep?.upstream_latency_ms ?? usage?.upstream_latency_ms ?? null;

  const hasTimingBreakdown =
    typeof ttftMs === 'number' ||
    typeof thinkingMs === 'number' ||
    typeof llmMs === 'number' ||
    typeof toolMs === 'number' ||
    typeof totalMs === 'number' ||
    typeof effectiveUpstreamMs === 'number';
  const hasUsage =
    Boolean(usage) &&
    (typeof usage?.total_tokens === 'number' ||
      typeof usage?.prompt_tokens === 'number' ||
      typeof usage?.completion_tokens === 'number' ||
      effectiveCachedTokens !== null);
  const hasTelemetry =
    Boolean(modelId) ||
    Boolean(reasoningEffort) ||
    Boolean(effectiveRouteLabel) ||
    effectiveCachedTokens !== null ||
    adaptiveMode ||
    (typeof tokensPerSec === 'number' && Number.isFinite(tokensPerSec) && tokensPerSec > 0) ||
    hasTimingBreakdown ||
    hasUsage ||
    steps.length > 0;

  if (!cleaned && !isStreaming && !fallbackStep && !hasTelemetry) return null;

  const displayBody =
    cleaned ||
    fallbackStep ||
    (isStreaming ? 'Planning step and preparing the next action...' : 'Telemetry recorded for this turn.');

  const totalTokens =
    typeof usage?.total_tokens === 'number'
      ? usage.total_tokens
      : typeof usage?.prompt_tokens === 'number' || typeof usage?.completion_tokens === 'number'
        ? (usage?.prompt_tokens || 0) + (usage?.completion_tokens || 0)
        : null;

  const cacheHitLabel =
    effectiveCachedTokens !== null
      ? typeof usage?.prompt_tokens === 'number' && usage.prompt_tokens > 0
        ? `Cache ${Math.min(100, Math.max(1, Math.round((effectiveCachedTokens / usage.prompt_tokens) * 100)))}%`
        : `Cached ${effectiveCachedTokens.toLocaleString()}`
      : null;

  const durationLabel = isStreaming
    ? `Thinking ${(elapsedMs / 1000).toFixed(1)}s...`
    : typeof thinkingMs === 'number' && Number.isFinite(thinkingMs)
      ? `Thought for ${(thinkingMs / 1000).toFixed(1)}s`
      : elapsedMs > 0
        ? `Thought for ${(elapsedMs / 1000).toFixed(1)}s`
        : 'Thinking process';

  const effectiveModel = modelId || latestStep?.model || null;
  const effectiveEffort = reasoningEffort || latestStep?.reasoning_effort || null;
  const effectiveEffortStatus = effortStatus || latestStep?.effort_status || null;
  const effectiveEffortApplied = effortApplied || latestStep?.effort_applied || null;
  const effectiveCtxMs = contextBuildMs ?? latestStep?.context_build_ms ?? null;
  const effectiveRouteMs = routingMs ?? latestStep?.routing_ms ?? null;
  const effectiveAdaptive = Boolean(adaptiveMode || latestStep?.adaptive_mode || effectiveEffort === 'adaptive');
  const effectiveTps =
    typeof tokensPerSec === 'number' && Number.isFinite(tokensPerSec) && tokensPerSec > 0
      ? tokensPerSec
      : typeof latestStep?.tokens_per_sec === 'number' && latestStep.tokens_per_sec > 0
        ? latestStep.tokens_per_sec
        : null;

  return (
    <div
      className={`thinking-drawer neural-reasoning-card ${isStreaming ? 'is-streaming' : ''}`}
      data-testid="thinking-drawer"
      style={{ maxWidth: '100%', boxSizing: 'border-box', overflow: 'hidden', position: 'relative' }}
    >
      {isStreaming && <div className="thinking-shimmer-rail" aria-hidden="true" />}

      <button
        type="button"
        className="thinking-header-btn"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
      >
        <span className="thinking-header-left">
          <span className={`thinking-icon-wrap ${isStreaming ? 'is-streaming' : ''}`} aria-hidden="true">
            {isStreaming ? (
              <Loader2 size={13} className="studio-spin" />
            ) : (
              <Brain size={13} />
            )}
          </span>
          <span className="thinking-elapsed-title" data-testid="thinking-elapsed-label">
            {durationLabel}
          </span>
          <span className="thinking-meta-strip">
            {effectiveModel && (
              <span className="thinking-telemetry-badge" data-testid="thinking-model-badge">
                <Cpu size={10} />
                {effectiveModel}
              </span>
            )}
            {(effectiveEffort || effectiveAdaptive) && (
              <span
                className={`thinking-telemetry-badge ${effectiveAdaptive ? 'is-adaptive' : ''} ${effectiveEffortStatus === 'unsupported' ? 'is-warn' : ''}`}
                data-testid={
                  effectiveEffortStatus === 'unsupported'
                    ? 'thinking-effort-unsupported-badge'
                    : 'thinking-effort-badge'
                }
                title={
                  effectiveEffortStatus === 'unsupported'
                    ? 'The upstream provider/model did not support this reasoning effort parameter.'
                    : effectiveEffortStatus === 'mapped' && effectiveEffortApplied
                      ? `Requested ${effectiveEffort}; mapped to ${effectiveEffortApplied} for this provider.`
                      : undefined
                }
              >
                {effectiveEffortStatus === 'unsupported'
                  ? `${effectiveEffort || 'effort'} (unsupported)`
                  : effectiveEffortStatus === 'mapped' && effectiveEffortApplied && effectiveEffortApplied !== effectiveEffort
                    ? `${effectiveEffort} → ${effectiveEffortApplied}`
                    : effectiveAdaptive && effectiveEffort && effectiveEffort !== 'adaptive'
                      ? `adaptive · ${effectiveEffort}`
                      : effectiveEffort || 'adaptive'}
              </span>
            )}
            {effectiveRouteLabel && (
              <span className="thinking-telemetry-badge is-route" data-testid="thinking-route-badge">
                <Route size={10} />
                {effectiveRouteLabel}
                {effectiveFailoverCount > 0 ? ` · +${effectiveFailoverCount}` : ''}
              </span>
            )}
            {cacheHitLabel && (
              <span className="thinking-telemetry-badge is-cache" data-testid="thinking-cache-badge">
                <DatabaseZap size={10} />
                {cacheHitLabel}
              </span>
            )}
            {effectiveTps !== null && (
              <span className="thinking-telemetry-badge is-speed" data-testid="thinking-tps-badge">
                <Gauge size={10} />
                {effectiveTps.toFixed(1)} tok/s
              </span>
            )}
          </span>
        </span>
        <span className="thinking-chevron" aria-hidden="true">
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>

      {open && (
        <div className="thinking-drawer-content">
          {steps.length > 0 && (
            <div className="thinking-step-badges" data-testid="thinking-step-badges">
              {steps.map((st, idx) => {
                const isActiveStep = isStreaming && idx === steps.length - 1;
                return (
                  <span
                    key={`${st.step_index ?? idx}-${idx}`}
                    className={`thinking-step-pill ${isActiveStep ? 'is-live' : ''}`}
                  >
                    <span className={`thinking-step-dot ${isActiveStep ? 'is-live' : ''}`} aria-hidden="true" />
                    <span>Step {(st.step_index ?? idx) + 1}</span>
                    {st.model && <span>· {st.model}</span>}
                    {st.reasoning_effort && <span>· {st.reasoning_effort}</span>}
                    {typeof st.tokens_per_sec === 'number' && st.tokens_per_sec > 0 && (
                      <span>· {st.tokens_per_sec.toFixed(1)} tok/s</span>
                    )}
                  </span>
                );
              })}
            </div>
          )}

          <div
            className="thinking-body"
            data-testid="thinking-drawer-body"
            style={{ overflowWrap: 'anywhere', wordBreak: 'break-word', maxWidth: '100%' }}
          >
            {displayBody}
          </div>

          {(hasTimingBreakdown || hasUsage) && (
            <div className="thinking-telemetry-breakdown num-tabular" data-testid="thinking-latency-breakdown">
              {formatMs(effectiveCtxMs) && (
                <span className="thinking-metric-chip">
                  Ctx {formatMs(effectiveCtxMs)}
                </span>
              )}
              {formatMs(effectiveRouteMs) && (
                <span className="thinking-metric-chip">
                  Relay {formatMs(effectiveRouteMs)}
                </span>
              )}
              {formatMs(ttftMs) && (
                <span className="thinking-metric-chip">
                  <Clock size={10} /> TTFT {formatMs(ttftMs)}
                </span>
              )}
              {formatMs(thinkingMs) && (
                <span className="thinking-metric-chip">
                  Think {formatMs(thinkingMs)}
                </span>
              )}
              {formatMs(llmMs) && (
                <span className="thinking-metric-chip">
                  LLM {formatMs(llmMs)}
                </span>
              )}
              {formatMs(toolMs) && (
                <span className="thinking-metric-chip">
                  Tools {formatMs(toolMs)}
                </span>
              )}
              {formatMs(effectiveUpstreamMs) && (
                <span className="thinking-metric-chip">
                  Route {formatMs(effectiveUpstreamMs)}
                </span>
              )}
              {formatMs(totalMs) && (
                <span className="thinking-metric-chip is-strong">
                  Total {formatMs(totalMs)}
                </span>
              )}
              {totalTokens !== null && (
                <span className="thinking-metric-chip">
                  <Activity size={10} /> {totalTokens.toLocaleString()} tok
                  {typeof usage?.prompt_tokens === 'number' && typeof usage?.completion_tokens === 'number'
                    ? ` (${usage.prompt_tokens}↑ / ${usage.completion_tokens}↓)`
                    : ''}
                </span>
              )}
              {typeof usage?.estimated_cost_usd === 'number' && Number.isFinite(usage.estimated_cost_usd) && (
                <span className="thinking-metric-chip">
                  Est ${usage.estimated_cost_usd.toFixed(4)}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
