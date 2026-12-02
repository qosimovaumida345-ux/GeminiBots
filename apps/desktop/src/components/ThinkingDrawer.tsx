import React, { useEffect, useRef, useState } from 'react';
import { Activity, Brain, ChevronDown, ChevronRight, Clock, Cpu, Gauge, Loader2 } from 'lucide-react';
import type { RunUsageMetrics } from '../lib/runtime';

export interface ThinkingStepTelemetry {
  step_index?: number;
  model?: string | null;
  reasoning_effort?: string | null;
  adaptive_mode?: boolean;
  tokens_per_sec?: number | null;
  ttft_ms?: number | null;
  thinking_ms?: number | null;
  llm_ms?: number | null;
  tool_ms?: number | null;
  total_ms?: number | null;
  usage?: RunUsageMetrics | null;
}

export interface ThinkingDrawerProps {
  reasoning?: string | null;
  isStreaming?: boolean;
  activeStepText?: string;
  modelId?: string | null;
  reasoningEffort?: string | null;
  adaptiveMode?: boolean;
  tokensPerSec?: number | null;
  ttftMs?: number | null;
  thinkingMs?: number | null;
  llmMs?: number | null;
  toolMs?: number | null;
  totalMs?: number | null;
  usage?: RunUsageMetrics | null;
  steps?: ThinkingStepTelemetry[];
  startedAtMs?: number | null;
}

function formatMs(ms?: number | null): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export const ThinkingDrawer: React.FC<ThinkingDrawerProps> = ({
  reasoning = '',
  isStreaming = false,
  activeStepText = '',
  modelId = null,
  reasoningEffort = null,
  adaptiveMode = false,
  tokensPerSec = null,
  ttftMs = null,
  thinkingMs = null,
  llmMs = null,
  toolMs = null,
  totalMs = null,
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
        setElapsedMs(Math.max(0, Date.now() - startRef.current));
      }, 100);
      return () => window.clearInterval(timer);
    }
    return undefined;
  }, [isStreaming, startedAtMs]);

  const hasTimingBreakdown =
    typeof ttftMs === 'number' ||
    typeof thinkingMs === 'number' ||
    typeof llmMs === 'number' ||
    typeof toolMs === 'number' ||
    typeof totalMs === 'number';
  const hasUsage =
    Boolean(usage) &&
    (typeof usage?.total_tokens === 'number' ||
      typeof usage?.prompt_tokens === 'number' ||
      typeof usage?.completion_tokens === 'number');
  const hasTelemetry =
    Boolean(modelId) ||
    Boolean(reasoningEffort) ||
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

  const durationLabel = isStreaming
    ? `Thinking ${(elapsedMs / 1000).toFixed(1)}s...`
    : typeof thinkingMs === 'number' && Number.isFinite(thinkingMs)
      ? `Thinking process · ${(thinkingMs / 1000).toFixed(1)}s`
      : elapsedMs > 0
        ? `Thinking process · ${(elapsedMs / 1000).toFixed(1)}s`
        : 'Thinking process';

  const latestStep = steps.length > 0 ? steps[steps.length - 1] : null;
  const effectiveModel = modelId || latestStep?.model || null;
  const effectiveEffort = reasoningEffort || latestStep?.reasoning_effort || null;
  const effectiveAdaptive = Boolean(adaptiveMode || latestStep?.adaptive_mode || effectiveEffort === 'adaptive');
  const effectiveTps =
    typeof tokensPerSec === 'number' && Number.isFinite(tokensPerSec) && tokensPerSec > 0
      ? tokensPerSec
      : typeof latestStep?.tokens_per_sec === 'number' && latestStep.tokens_per_sec > 0
        ? latestStep.tokens_per_sec
        : null;

  return (
    <div
      className={`thinking-drawer ${isStreaming ? 'is-streaming' : ''}`}
      data-testid="thinking-drawer"
      style={{ maxWidth: '100%', boxSizing: 'border-box', overflow: 'hidden' }}
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          width: '100%',
          background: 'transparent',
          border: 'none',
          color: 'var(--text)',
          cursor: 'pointer',
          padding: 0,
          fontFamily: 'inherit',
          fontSize: 12.5,
          fontWeight: 500,
          flexWrap: 'wrap',
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
          {isStreaming ? (
            <Loader2 size={13} className="studio-spin" style={{ color: 'var(--accent-blue)' }} />
          ) : (
            <Brain size={13} style={{ color: 'var(--accent-blue)' }} />
          )}
          <span data-testid="thinking-elapsed-label">{durationLabel}</span>
          {effectiveModel && (
            <span className="thinking-telemetry-badge" data-testid="thinking-model-badge">
              <Cpu size={11} />
              {effectiveModel}
            </span>
          )}
          {(effectiveEffort || effectiveAdaptive) && (
            <span
              className={`thinking-telemetry-badge ${effectiveAdaptive ? 'is-adaptive' : ''}`}
              data-testid="thinking-effort-badge"
            >
              {effectiveAdaptive && effectiveEffort && effectiveEffort !== 'adaptive'
                ? `adaptive -> ${effectiveEffort}`
                : effectiveEffort || 'adaptive'}
            </span>
          )}
          {effectiveTps !== null && (
            <span className="thinking-telemetry-badge is-speed" data-testid="thinking-tps-badge">
              <Gauge size={11} />
              {effectiveTps.toFixed(1)} tok/s
            </span>
          )}
        </span>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      </button>

      {open && (
        <>
          {steps.length > 0 && (
            <div className="thinking-step-badges" data-testid="thinking-step-badges">
              {steps.map((st, idx) => (
                <span key={`${st.step_index ?? idx}-${idx}`} className="thinking-step-pill">
                  <span>Step {(st.step_index ?? idx) + 1}</span>
                  {st.model && <span>· {st.model}</span>}
                  {st.reasoning_effort && <span>· {st.reasoning_effort}</span>}
                  {typeof st.tokens_per_sec === 'number' && st.tokens_per_sec > 0 && (
                    <span>· {st.tokens_per_sec.toFixed(1)} tok/s</span>
                  )}
                </span>
              ))}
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
            <div className="thinking-telemetry-breakdown" data-testid="thinking-latency-breakdown">
              {formatMs(ttftMs) && (
                <span className="thinking-metric-chip">
                  <Clock size={11} /> TTFT: {formatMs(ttftMs)}
                </span>
              )}
              {formatMs(thinkingMs) && (
                <span className="thinking-metric-chip">
                  Thinking: {formatMs(thinkingMs)}
                </span>
              )}
              {formatMs(llmMs) && (
                <span className="thinking-metric-chip">
                  LLM: {formatMs(llmMs)}
                </span>
              )}
              {formatMs(toolMs) && (
                <span className="thinking-metric-chip">
                  Tools: {formatMs(toolMs)}
                </span>
              )}
              {formatMs(totalMs) && (
                <span className="thinking-metric-chip is-strong">
                  Total: {formatMs(totalMs)}
                </span>
              )}
              {totalTokens !== null && (
                <span className="thinking-metric-chip">
                  <Activity size={11} /> Tokens: {totalTokens.toLocaleString()}
                  {typeof usage?.prompt_tokens === 'number' && typeof usage?.completion_tokens === 'number'
                    ? ` (${usage.prompt_tokens} in / ${usage.completion_tokens} out)`
                    : ''}
                </span>
              )}
              {typeof usage?.estimated_cost_usd === 'number' && Number.isFinite(usage.estimated_cost_usd) && (
                <span className="thinking-metric-chip">
                  Est: ${usage.estimated_cost_usd.toFixed(4)}
                </span>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};
