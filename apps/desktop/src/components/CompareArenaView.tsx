import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  Clock,
  Columns2,
  Cpu,
  Gauge,
  Loader2,
  Play,
  Trophy,
} from 'lucide-react';
import {
  formatModelDisplayName,
  type CompareCandidateResult,
  type CompareCandidateSpec,
  type CompareRunsResponse,
  type ModelMetadata,
  type ReasoningEffortLevel,
} from '../lib/runtime';
import { StudioSelect } from './StudioSelect';
import { useI18n } from '../lib/i18n';

export interface CompareArenaViewProps {
  prompt: string;
  arena: CompareRunsResponse | null;
  loading: boolean;
  error: string;
  models: ModelMetadata[];
  candidateA: CompareCandidateSpec;
  candidateB: CompareCandidateSpec;
  applyingWinner: 'a' | 'b' | null;
  appliedNotice: string;
  onChangeCandidateA: (spec: CompareCandidateSpec) => void;
  onChangeCandidateB: (spec: CompareCandidateSpec) => void;
  onRerunCompare: (promptText: string) => void;
  onApplyWinner: (arenaId: string, winner: 'a' | 'b') => void;
  onBackToChat: () => void;
}

const EFFORT_OPTIONS: { value: ReasoningEffortLevel; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'XHigh' },
  { value: 'max', label: 'Max' },
  { value: 'adaptive', label: 'Adaptive' },
];

function formatDuration(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

export const CompareArenaView: React.FC<CompareArenaViewProps> = ({
  prompt,
  arena,
  loading,
  error,
  models,
  candidateA,
  candidateB,
  applyingWinner,
  appliedNotice,
  onChangeCandidateA,
  onChangeCandidateB,
  onRerunCompare,
  onApplyWinner,
  onBackToChat,
}) => {
  const { t } = useI18n();
  const [promptDraft, setPromptDraft] = useState(prompt);

  React.useEffect(() => {
    setPromptDraft(prompt);
  }, [prompt]);

  const modelOptions = useMemo(() => {
    const opts = models.map((m) => ({
      value: `${m.provider_id}::${m.id}`,
      label: `${formatModelDisplayName(m.id, m)} (${m.provider_id})`,
    }));
    const ensureSpec = (spec: CompareCandidateSpec) => {
      const key = `${spec.provider_id}::${spec.model_id}`;
      if (spec.model_id && !opts.some((o) => o.value === key)) {
        opts.push({
          value: key,
          label: `${spec.model_id} (${spec.provider_id || 'runtime'})`,
        });
      }
    };
    ensureSpec(candidateA);
    ensureSpec(candidateB);
    return opts;
  }, [models, candidateA, candidateB]);

  const { leftResult, rightResult } = useMemo(() => {
    if (!arena) return { leftResult: null, rightResult: null };
    const results = Array.isArray(arena.results) ? arena.results : [];
    const byA =
      arena.candidate_a ||
      arena.a ||
      results.find((r) => (r.variant || r.candidate_id)?.toLowerCase() === 'a') ||
      results[0] ||
      null;
    const byB =
      arena.candidate_b ||
      arena.b ||
      results.find((r) => (r.variant || r.candidate_id)?.toLowerCase() === 'b') ||
      results[1] ||
      null;
    return { leftResult: byA, rightResult: byB };
  }, [arena]);

  const identicalSpecs =
    candidateA.provider_id === candidateB.provider_id &&
    candidateA.model_id === candidateB.model_id &&
    (candidateA.reasoning_effort || 'low') === (candidateB.reasoning_effort || 'low');

  const renderCandidateCard = (
    variant: 'a' | 'b',
    label: string,
    spec: CompareCandidateSpec,
    result: CompareCandidateResult | null,
  ) => {
    const isWinner = arena?.winner === variant;
    const bodyText = result?.content || result?.output || '';
    const totalTokens =
      typeof result?.usage?.total_tokens === 'number'
        ? result.usage.total_tokens
        : (result?.usage?.prompt_tokens || 0) + (result?.usage?.completion_tokens || 0);
    const diffPreview =
      result?.diff_preview ||
      (Array.isArray(result?.diffs)
        ? result.diffs
            .map((d) => `${d.path} (+${d.added_lines}/-${d.removed_lines})\n${d.unified_diff || ''}`)
            .join('\n')
        : '');

    return (
      <article
        key={variant}
        className={`compare-candidate-card ${isWinner ? 'is-winner' : ''}`}
        data-testid={`compare-candidate-${variant}`}
      >
        <div className="compare-candidate-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className="badge blue">{label}</span>
            <strong>{result?.model_id || spec.model_id}</strong>
            <span className="badge">
              {result?.reasoning_effort || spec.reasoning_effort || 'low'}
            </span>
            {isWinner && (
              <span className="badge ok" data-testid={`compare-winner-badge-${variant}`}>
                <Trophy size={11} /> Winner
              </span>
            )}
          </div>

          {arena?.arena_id && result && (
            <button
              type="button"
              className={`pill-btn ${isWinner ? '' : 'primary'}`}
              style={{ minHeight: 28, fontSize: 12 }}
              data-testid={`compare-apply-winner-${variant}`}
              disabled={applyingWinner !== null}
              onClick={() => onApplyWinner(arena.arena_id, variant)}
            >
              {applyingWinner === variant ? (
                <>
                  <Loader2 size={12} className="studio-spin" /> Applying...
                </>
              ) : isWinner ? (
                <>
                  <CheckCircle2 size={12} /> Applied Winner
                </>
              ) : (
                <>
                  <Trophy size={12} /> Apply Winner
                </>
              )}
            </button>
          )}
        </div>

        <div className="compare-metrics-row">
          <span className="thinking-metric-chip is-speed">
            <Gauge size={11} />{' '}
            {typeof result?.tokens_per_sec === 'number' && Number.isFinite(result.tokens_per_sec)
              ? `${result.tokens_per_sec.toFixed(1)} tok/s`
              : '— tok/s'}
          </span>
          <span className="thinking-metric-chip">
            <Clock size={11} /> Think: {formatDuration(result?.thinking_ms)}
          </span>
          <span className="thinking-metric-chip">
            Total: {formatDuration(result?.total_ms)}
          </span>
          <span className="thinking-metric-chip">
            <Cpu size={11} /> {totalTokens > 0 ? `${totalTokens.toLocaleString()} tok` : '0 tok'}
          </span>
        </div>

        {result?.error && (
          <div className="badge danger" style={{ justifySelf: 'start' }}>
            {result.error}
          </div>
        )}

        <div className="compare-output-body" data-testid={`compare-output-${variant}`}>
          {loading && !result ? (
            <span style={{ color: 'var(--text-muted)' }}>Running candidate {label}...</span>
          ) : bodyText ? (
            <pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontFamily: 'inherit' }}>{bodyText}</pre>
          ) : (
            <span style={{ color: 'var(--text-muted)' }}>(No output yet)</span>
          )}
        </div>

        {diffPreview && (
          <div style={{ display: 'grid', gap: 4 }}>
            <span style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600 }}>
              Workspace Diffs
            </span>
            <pre className="diff-view" style={{ maxHeight: 160, margin: 0 }}>
              {diffPreview}
            </pre>
          </div>
        )}
      </article>
    );
  };

  return (
    <div className="view-scroll" data-testid="compare-arena-view">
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
            <Columns2 size={20} color="var(--accent-blue)" />
            <div>
              <h2 style={{ margin: 0, fontSize: 18 }}>{t('compare.title')}</h2>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {t('compare.subtitle')}
              </span>
            </div>
          </div>

          <button type="button" className="pill-btn" onClick={onBackToChat}>
            <ArrowLeft size={14} /> Back to Chat
          </button>
        </div>

        <form
          className="panel-card"
          style={{ display: 'grid', gap: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!promptDraft.trim() || loading || identicalSpecs) return;
            onRerunCompare(promptDraft.trim());
          }}
        >
          <div className="compare-config-grid">
            <div className="compare-config-box">
              <strong style={{ fontSize: 12.5 }}>Candidate A</strong>
              <StudioSelect
                ariaLabel="Candidate A Model"
                testId="compare-select-a"
                value={`${candidateA.provider_id}::${candidateA.model_id}`}
                onChange={(val) => {
                  const [provider_id, model_id] = val.split('::');
                  onChangeCandidateA({ ...candidateA, provider_id, model_id });
                }}
                options={modelOptions}
              />
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                {EFFORT_OPTIONS.map((eff) => (
                  <button
                    key={eff.value}
                    type="button"
                    aria-pressed={(candidateA.reasoning_effort || 'low') === eff.value}
                    className={`pill-btn ${(candidateA.reasoning_effort || 'low') === eff.value ? 'primary' : ''}`}
                    style={{ minHeight: 24, fontSize: 11, padding: '0 8px' }}
                    onClick={() => onChangeCandidateA({ ...candidateA, reasoning_effort: eff.value })}
                  >
                    {eff.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="compare-config-box">
              <strong style={{ fontSize: 12.5 }}>Candidate B</strong>
              <StudioSelect
                ariaLabel="Candidate B Model"
                testId="compare-select-b"
                value={`${candidateB.provider_id}::${candidateB.model_id}`}
                onChange={(val) => {
                  const [provider_id, model_id] = val.split('::');
                  onChangeCandidateB({ ...candidateB, provider_id, model_id });
                }}
                options={modelOptions}
              />
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                {EFFORT_OPTIONS.map((eff) => (
                  <button
                    key={eff.value}
                    type="button"
                    aria-pressed={(candidateB.reasoning_effort || 'high') === eff.value}
                    className={`pill-btn ${(candidateB.reasoning_effort || 'high') === eff.value ? 'primary' : ''}`}
                    style={{ minHeight: 24, fontSize: 11, padding: '0 8px' }}
                    onClick={() => onChangeCandidateB({ ...candidateB, reasoning_effort: eff.value })}
                  >
                    {eff.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {identicalSpecs && (
            <div className="badge warn" style={{ justifySelf: 'start' }}>
              Select different models or reasoning levels for Candidate A and Candidate B.
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              type="text"
              className="studio-input"
              style={{ flex: 1, minWidth: 220 }}
              data-testid="compare-prompt-input"
              placeholder="Enter prompt to compare Candidate A vs Candidate B..."
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
            />
            <button
              type="submit"
              className="pill-btn primary"
              data-testid="compare-run-btn"
              disabled={loading || !promptDraft.trim() || identicalSpecs}
            >
              {loading ? <Loader2 size={14} className="studio-spin" /> : <Play size={14} />}
              {loading ? t('compare.running') : t('compare.runCompare')}
            </button>
          </div>
        </form>

        {appliedNotice && (
          <div className="badge ok" data-testid="compare-applied-notice" style={{ padding: '8px 12px' }}>
            <CheckCircle2 size={13} /> {appliedNotice}
          </div>
        )}

        {error && (
          <div className="badge danger" role="alert" style={{ padding: '8px 12px' }}>
            {error}
          </div>
        )}

        <div className="compare-cards-grid">
          {renderCandidateCard('a', 'Candidate A', candidateA, leftResult)}
          {renderCandidateCard('b', 'Candidate B', candidateB, rightResult)}
        </div>
      </div>
    </div>
  );
};
