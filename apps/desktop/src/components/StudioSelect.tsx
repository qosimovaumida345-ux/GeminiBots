import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
  description?: string;
}

export const StudioSelect: React.FC<Props> = ({
  value,
  options,
  onChange,
  ariaLabel,
  placement = 'down',
  compact = false,
  testId, description,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const trigger = useRef<HTMLButtonElement>(null);
  const destination = useRef<number | null>(null);
  const selected = options.find((o) => o.value === value) || options[0];
  const [direction, setDirection] = useState(placement);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      if (!trigger.current || !menu.current) return;
      const rect = trigger.current.getBoundingClientRect();
      const clip = trigger.current.closest('.view-scroll')?.getBoundingClientRect();
      const above = rect.top - Math.max(0, clip?.top ?? 0) - 10;
      const below = Math.min(innerHeight, clip?.bottom ?? innerHeight) - rect.bottom - 10;
      const height = Math.min(250, menu.current.scrollHeight + 2);
      const preferred = placement === 'up' ? above : below;
      const side = preferred >= height ? placement : above > below ? 'up' : 'down';
      setDirection(side);
      menu.current.style.maxHeight = Math.min(250, Math.max(48, side === 'up' ? above : below)) + 'px';
    };
    position();
    window.addEventListener('resize', position);
    return () => window.removeEventListener('resize', position);
  }, [open, placement, options.length]);

  useEffect(() => {
    if (!open) return;
    const items = rootRef.current?.querySelectorAll<HTMLButtonElement>('[role=option]');
    const index = destination.current ?? Math.max(0, options.findIndex(o => o.value === value));
    items?.[index]?.focus();
    destination.current = null;
    const onDocDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setOpen(false); trigger.current?.focus(); }
    };
    window.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || !options.length) return;
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
          return;
        }
        if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
        e.preventDefault();
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=option]'));
        const i = open ? items.indexOf(document.activeElement as HTMLButtonElement) : options.findIndex(o => o.value === value);
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 :
          (i + options.length + (e.key === 'ArrowDown' ? 1 : -1)) % options.length;
        if (open) items[next]?.focus();
        else { destination.current = next; setOpen(true); }
      }} className={`studio-select ${compact ? 'compact' : ''}`}>
      <button
        type="button"
        className={`studio-select-trigger ${compact ? 'compact' : ''} ${open ? 'open' : ''}`}
        aria-label={ariaLabel}
        ref={trigger}
        aria-description={description}
        title={description ?? selected?.label ?? value}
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
          ref={menu}
          className={`studio-select-menu ${direction}`}
          role="listbox"
          aria-label={ariaLabel}
        >
          {options.map((opt) => {
            const isActive = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option" tabIndex={-1}
                aria-selected={isActive}
                className={`studio-select-option ${isActive ? 'active' : ''}`}
                onClick={() => {
                  trigger.current?.focus();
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
