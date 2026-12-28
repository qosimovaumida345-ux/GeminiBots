import React, {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ComposerInput } from './ComposerInput';

export interface ChatComposerPaletteItem {
  kind: 'slash' | 'skill' | 'bot' | 'file' | 'prompt' | 'context';
  key: string;
  label: string;
  subtitle?: string;
}

export interface ChatComposerHandle {
  focus: () => void;
  getDraft: () => string;
  setDraft: (next: string) => void;
  clear: () => void;
}

export interface ChatComposerProps {
  convId: string;
  initialDraft: string;
  draftStoreRef?: React.MutableRefObject<Record<string, string>>;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  computePalette?: (draft: string) => { token: string; items: ChatComposerPaletteItem[] };
  onSelectPaletteItem?: (item: ChatComposerPaletteItem, token: string, currentDraft: string) => string | void;
  onDraftPresenceChange?: (hasText: boolean) => void;
  onSubmitDraft: (draft: string) => void;
  onPaste?: React.ClipboardEventHandler<HTMLTextAreaElement>;
}

function stripTrailingToken(draft: string, token: string): string {
  if (token && draft.endsWith(token)) return draft.slice(0, draft.length - token.length);
  return draft;
}

/**
 * Isolated memoized composer owning draft state, synchronous IME composition ref,
 * and @ / / palette state so keystrokes and IME events never re-render App.
 */
const ChatComposerInner = forwardRef<ChatComposerHandle, ChatComposerProps>(function ChatComposerInner(
  {
    convId,
    initialDraft,
    draftStoreRef,
    placeholder,
    className = 'composer-textarea',
    disabled = false,
    computePalette,
    onSelectPaletteItem,
    onDraftPresenceChange,
    onSubmitDraft,
    onPaste,
  },
  ref,
) {
  const [draft, setDraftState] = useState<string>(initialDraft);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const isComposingRef = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef(draft);
  const lastHasTextRef = useRef(Boolean(initialDraft.trim()));

  draftRef.current = draft;

  useLayoutEffect(() => {
    setDraftState(initialDraft);
    draftRef.current = initialDraft;
    lastHasTextRef.current = Boolean(initialDraft.trim());
    setPaletteIndex(0);
  }, [convId, initialDraft]);

  const applyDraft = (next: string) => {
    draftRef.current = next;
    if (draftStoreRef) {
      draftStoreRef.current[convId] = next;
    }
    setDraftState(next);
    const hasText = Boolean(next.trim());
    if (hasText !== lastHasTextRef.current) {
      lastHasTextRef.current = hasText;
      onDraftPresenceChange?.(hasText);
    }
  };

  useImperativeHandle(
    ref,
    () => ({
      focus: () => inputRef.current?.focus(),
      getDraft: () => draftRef.current,
      setDraft: (next: string) => {
        applyDraft(next);
        setPaletteIndex(0);
      },
      clear: () => {
        applyDraft('');
        setPaletteIndex(0);
      },
    }),
    [convId],
  );

  const paletteState = useMemo(() => {
    if (!computePalette) return { token: '', items: [] as ChatComposerPaletteItem[] };
    return computePalette(draft);
  }, [computePalette, draft]);

  const activeIdx =
    paletteState.items.length > 0
      ? Math.min(paletteIndex, paletteState.items.length - 1)
      : 0;

  const choosePaletteItem = (item: ChatComposerPaletteItem) => {
    if (onSelectPaletteItem) {
      const result = onSelectPaletteItem(item, paletteState.token, draftRef.current);
      if (typeof result === 'string') {
        applyDraft(result);
      }
    } else {
      const base = stripTrailingToken(draftRef.current, paletteState.token);
      applyDraft(`${base}${item.label} `);
    }
    setPaletteIndex(0);
    inputRef.current?.focus();
  };

  return (
    <>
      {paletteState.items.length > 0 && (
        <div className="slash-menu" role="listbox" data-testid="slash-command-menu">
          {paletteState.items.map((item, idx) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={idx === activeIdx}
              className={`slash-menu-item ${idx === activeIdx ? 'active' : ''}`}
              onClick={() => choosePaletteItem(item)}
            >
              <strong>{item.label}</strong>
              {item.subtitle && <span className="slash-menu-desc">{item.subtitle}</span>}
            </button>
          ))}
        </div>
      )}
      <ComposerInput
        ref={inputRef}
        data-testid="composer-input"
        className={className}
        placeholder={placeholder}
        disabled={disabled}
        value={draft}
        onChange={(e) => {
          applyDraft(e.target.value);
          setPaletteIndex(0);
        }}
        onPaste={onPaste}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isComposingRef.current = false;
        }}
        onKeyDown={(e) => {
          if (isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (paletteState.items.length > 0) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setPaletteIndex((prev) => (prev + 1) % paletteState.items.length);
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setPaletteIndex((prev) => (prev - 1 + paletteState.items.length) % paletteState.items.length);
              return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
              e.preventDefault();
              choosePaletteItem(paletteState.items[activeIdx] || paletteState.items[0]);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              applyDraft(stripTrailingToken(draftRef.current, paletteState.token));
              return;
            }
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            onSubmitDraft(draftRef.current);
          }
        }}
      />
    </>
  );
});

export const ChatComposer = React.memo(ChatComposerInner);
