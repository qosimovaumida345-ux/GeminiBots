import React, { useEffect, useState } from 'react';
import { Check, HelpCircle } from 'lucide-react';
import type {
  BatchQuestionAnswer,
  BatchQuestionItem,
  SubmitUserChoicePayload,
  UserChoiceRequestPayload,
} from '../lib/runtime';
import { useI18n } from '../lib/i18n';

export function toggleChoiceSelection(
  current: string[],
  optionId: string,
  allowMultiple: boolean,
): string[] {
  if (!optionId) return current;
  if (!allowMultiple) {
    return current.includes(optionId) ? [] : [optionId];
  }
  return current.includes(optionId)
    ? current.filter((id) => id !== optionId)
    : [...current, optionId];
}

export function canSubmitUserChoice(
  choice: UserChoiceRequestPayload,
  selectedIds: string[],
  customText: string,
): boolean {
  if (selectedIds.length > 0) return true;
  if (choice.allow_custom && customText.trim().length > 0) return true;
  return false;
}

export function isQuestionAnswered(
  q: BatchQuestionItem,
  selected: string[],
  custom: string,
): boolean {
  if (selected.length > 0) return true;
  if (q.allow_custom && custom.trim().length > 0) return true;
  return false;
}

interface Props {
  choice: UserChoiceRequestPayload;
  busy?: boolean;
  onSubmit: (payload: SubmitUserChoicePayload) => void;
}

export const UserChoiceCard: React.FC<Props> = ({ choice, busy = false, onSubmit }) => {
  const { t } = useI18n();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [customText, setCustomText] = useState('');
  const [batchSelections, setBatchSelections] = useState<Record<string, string[]>>({});
  const [batchCustom, setBatchCustom] = useState<Record<string, string>>({});

  useEffect(() => {
    setSelectedIds([]);
    setCustomText('');
    setBatchSelections({});
    setBatchCustom({});
  }, [choice.choice_id]);

  const batchQuestions = Array.isArray(choice.questions) ? choice.questions : [];
  const isBatchMode = batchQuestions.length > 0;

  if (isBatchMode) {
    const answeredCount = batchQuestions.filter((q) =>
      isQuestionAnswered(q, batchSelections[q.id] ?? [], batchCustom[q.id] ?? ''),
    ).length;
    const allAnswered = answeredCount === batchQuestions.length;

    const handleBatchSubmit = () => {
      if (!allAnswered || busy) return;
      const answers: BatchQuestionAnswer[] = batchQuestions.map((q) => {
        const sIds = batchSelections[q.id] ?? [];
        const cTxt = (batchCustom[q.id] ?? '').trim();
        return {
          question_id: q.id,
          selected_ids: sIds,
          ...(q.allow_custom && cTxt ? { custom_text: cTxt } : {}),
        };
      });
      onSubmit({
        choice_id: choice.choice_id,
        selected_ids: [],
        answers,
      });
    };

    return (
      <div
        className="approval-card"
        data-testid="user-choice-batch-card"
        role="region"
        aria-label="Multi-Question Clarification"
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
          <HelpCircle size={16} color="var(--accent)" />
          <strong>{choice.title || 'Clarification Required'}</strong>
          <span className="badge" style={{ marginLeft: 'auto' }}>
            {answeredCount}/{batchQuestions.length} answered
          </span>
        </div>

        <div style={{ display: 'grid', gap: 12, marginBottom: 12 }}>
          {batchQuestions.map((q, qIdx) => {
            const qSelected = batchSelections[q.id] ?? [];
            const qCustom = batchCustom[q.id] ?? '';
            const qMulti = Boolean(q.allow_multiple);
            return (
              <div key={q.id} className="batch-choice-question">
                <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6, color: 'var(--text)' }}>
                  {qIdx + 1}. {q.question}
                </div>
                <div style={{ display: 'grid', gap: 5 }}>
                  {q.options.map((opt) => {
                    const isSel = qSelected.includes(opt.id);
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`batch-q-${q.id}-opt-${opt.id}`}
                        aria-pressed={isSel}
                        className={`pill-btn ${isSel ? 'primary' : ''}`}
                        disabled={busy}
                        onClick={() =>
                          setBatchSelections((prev) => ({
                            ...prev,
                            [q.id]: toggleChoiceSelection(prev[q.id] ?? [], opt.id, qMulti),
                          }))
                        }
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          textAlign: 'left',
                          padding: '7px 10px',
                          height: 'auto',
                          gap: 8,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 12 }}>{opt.label}</div>
                          {opt.description && (
                            <div style={{ fontSize: 11, opacity: 0.78, marginTop: 1 }}>
                              {opt.description}
                            </div>
                          )}
                        </div>
                        {isSel && <Check size={13} style={{ flexShrink: 0 }} />}
                      </button>
                    );
                  })}
                </div>
                {q.allow_custom && (
                  <input
                    type="text"
                    className="studio-input"
                    data-testid={`batch-q-${q.id}-custom`}
                    placeholder="Or enter a custom answer..."
                    value={qCustom}
                    disabled={busy}
                    onChange={(e) =>
                      setBatchCustom((prev) => ({ ...prev, [q.id]: e.target.value }))
                    }
                    style={{ width: '100%', marginTop: 6 }}
                  />
                )}
              </div>
            );
          })}
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            className="pill-btn primary"
            data-testid="user-choice-submit-btn"
            disabled={busy || !allAnswered}
            onClick={handleBatchSubmit}
          >
            <Check size={14} /> {busy ? 'Submitting...' : 'Submit All Answers'}
          </button>
        </div>
      </div>
    );
  }

  const allowMultiple = Boolean(choice.allow_multiple);
  const canSubmit = canSubmitUserChoice(choice, selectedIds, customText);

  const handleOptionClick = (optId: string) => {
    setSelectedIds((prev) => toggleChoiceSelection(prev, optId, allowMultiple));
  };

  const handleSubmit = () => {
    if (!canSubmit || busy) return;
    const trimmedCustom = customText.trim();
    onSubmit({
      choice_id: choice.choice_id,
      selected_ids: selectedIds,
      ...(choice.allow_custom && trimmedCustom ? { custom_text: trimmedCustom } : {}),
    });
  };

  return (
    <div
      className="approval-card"
      data-testid="user-choice-card"
      role="region"
      aria-label="User Choice Request"
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <HelpCircle size={16} color="var(--accent)" />
        <strong>{choice.title || t('choice.title')}</strong>
        <span className="badge" style={{ marginLeft: 'auto' }}>
          {allowMultiple ? 'Multi-select' : 'Single choice'}
        </span>
      </div>

      <div style={{ fontSize: 13, marginBottom: 10, color: 'var(--text-primary)' }}>
        {choice.question}
      </div>

      <div
        role={allowMultiple ? 'group' : 'radiogroup'}
        aria-label={choice.title || 'Choice options'}
        style={{ display: 'grid', gap: 6, marginBottom: 10 }}
      >
        {choice.options.map((opt) => {
          const isSelected = selectedIds.includes(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              data-testid={`user-choice-option-${opt.id}`}
              aria-pressed={isSelected}
              className={`pill-btn ${isSelected ? 'primary' : ''}`}
              disabled={busy}
              onClick={() => handleOptionClick(opt.id)}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                textAlign: 'left',
                padding: '8px 12px',
                height: 'auto',
                gap: 10,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>{opt.label}</div>
                {opt.description && (
                  <div style={{ fontSize: 11.5, opacity: 0.8, marginTop: 2 }}>
                    {opt.description}
                  </div>
                )}
              </div>
              {isSelected && <Check size={14} style={{ flexShrink: 0 }} />}
            </button>
          );
        })}
      </div>

      {choice.allow_custom && (
        <div style={{ marginBottom: 10 }}>
          <input
            type="text"
            className="studio-input"
            data-testid="user-choice-custom-input"
            placeholder={t('choice.customPlaceholder')}
            value={customText}
            disabled={busy}
            onChange={(e) => setCustomText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleSubmit();
              }
            }}
            style={{ width: '100%' }}
          />
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <button
          type="button"
          className="pill-btn primary"
          data-testid="user-choice-submit-btn"
          disabled={busy || !canSubmit}
          onClick={handleSubmit}
        >
          <Check size={14} /> {busy ? t('common.saving') : t('choice.submit')}
        </button>
      </div>
    </div>
  );
};
