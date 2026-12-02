import React, { useEffect, useState } from 'react';
import { Check, HelpCircle } from 'lucide-react';
import type {
  SubmitUserChoicePayload,
  UserChoiceRequestPayload,
} from '../lib/runtime';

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

interface Props {
  choice: UserChoiceRequestPayload;
  busy?: boolean;
  onSubmit: (payload: SubmitUserChoicePayload) => void;
}

export const UserChoiceCard: React.FC<Props> = ({ choice, busy = false, onSubmit }) => {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [customText, setCustomText] = useState('');

  useEffect(() => {
    setSelectedIds([]);
    setCustomText('');
  }, [choice.choice_id]);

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
        <strong>{choice.title || 'Choice Required'}</strong>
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
            placeholder="Or type a custom answer..."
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
          <Check size={14} /> {busy ? 'Submitting...' : 'Submit Choice'}
        </button>
      </div>
    </div>
  );
};
