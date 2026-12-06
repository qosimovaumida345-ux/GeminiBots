import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';

export interface StudioSelectOption {
  value: string;
  label: string;
}

interface Props {
  value: string;
  options: StudioSelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  placement?: 'up' | 'down';
  compact?: boolean;
  testId?: string;
}

export const StudioSelect: React.FC<Props> = ({
  value,
  options,
  onChange,
  ariaLabel,
  placement = 'down',
  compact = false,
  testId,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const selected = options.find((o) => o.value === value) || options[0];

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`studio-select ${compact ? 'compact' : ''}`}>
      <button
        type="button"
        className={`studio-select-trigger ${compact ? 'compact' : ''} ${open ? 'open' : ''}`}
        aria-label={ariaLabel}
        title={selected?.label ?? value}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={testId}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="studio-select-value">{selected?.label ?? value}</span>
        <ChevronDown
          size={13}
          style={{
            flexShrink: 0,
            color: 'var(--text-muted)',
            transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 150ms cubic-bezier(0.16, 1, 0.3, 1)',
          }}
        />
      </button>

      {open && (
        <div
          className={`studio-select-menu ${placement === 'up' ? 'up' : 'down'}`}
          role="listbox"
          aria-label={ariaLabel}
        >
          {options.map((opt) => {
            const isActive = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`studio-select-option ${isActive ? 'active' : ''}`}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {opt.label}
                </span>
                {isActive && <Check size={13} style={{ flexShrink: 0, color: 'var(--text)' }} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
