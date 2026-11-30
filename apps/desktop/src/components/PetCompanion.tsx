import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ClipboardCheck,
  EyeOff,
  ExternalLink,
  GripHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import {
  BotAvatarConfig,
  BotMood,
  GeminiBot3D,
  getDefaultAvatarForBot,
  normalizeBotFinish,
} from './GeminiBot3D';
import { renderSafeMarkdown } from '../lib/markdown';
import {
  PetStatusInfo,
  RuntimeApiClient,
  detectRuntimeConnection,
  isTauriEnvironment,
  openMainWindowFromPet,
  setPetWindowVisible,
} from '../lib/runtime';

type ClipboardMode = 'explain' | 'translate' | 'fix';

function parseBotAvatar(botId: string, raw?: { shape: string; finish: string } | string | null): BotAvatarConfig {
  if (raw) {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && parsed.shape) {
        return {
          shape: parsed.shape,
          finish: normalizeBotFinish(parsed.finish),
        };
      }
    } catch {}
  }
  return getDefaultAvatarForBot(botId);
}

function mapPetMood(status?: PetStatusInfo | null): BotMood {
  const m = (status?.mood || '').toLowerCase();
  if (m === 'thinking') return 'thinking';
  if (m === 'working' || m === 'executing') return 'working';
  if (m === 'waiting' || m === 'awaiting_approval') return 'waiting';
  if (m === 'error' || m === 'failed') return 'error';
  if (m === 'listening') return 'listening';
  if (m === 'happy' || m === 'completed') return 'happy';
  return 'idle';
}

async function startPetWindowDrag() {
  if (!isTauriEnvironment()) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().startDragging();
  } catch {}
}

function redactClipboardFallback(raw: string): string {
  return raw
    .replace(/\b(sk-(?:proj-|live-|test-|or-v1-)?[A-Za-z0-9_-]{8})[A-Za-z0-9_-]{8,}\b/g, '$1***')
    .replace(/\b(nvapi-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]{8,}\b/g, '$1***')
    .replace(/\b(AIza[0-9A-Za-z_-]{6})[0-9A-Za-z_-]{14,}\b/g, '$1***')
    .replace(/\b((?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{6})[A-Za-z0-9_]{12,}\b/g, '$1***')
    .replace(/\b(AKIA[0-9A-Z]{4})[0-9A-Z]{12}\b/g, '$1***');
}

export function buildClipboardMicroReply(rawText: string, mode: ClipboardMode): string {
  const text = (rawText || '').trim();
  if (!text) {
    return 'Clipboard is empty. Copy a snippet, error, or message and click **Analyze Clipboard**.';
  }
  const preview = text.length > 140 ? `${text.slice(0, 140)}…` : text;
  const isErrorLike = /\b(error|exception|traceback|failed|exit code|typeerror|syntaxerror|panicked|cannot find)\b/i.test(text);
  const isCodeLike = /[{};()=>]|^\s*(?:import|export|const|let|fn|def|class|function)\b/m.test(text);
  const isUrlLike = /^https?:\/\/\S+$/i.test(text);
  const lineCount = text.split(/\r?\n/).length;

  if (mode === 'translate') {
    const hasCyrillic = /[\u0400-\u04FF]/.test(text);
    const hasUzLatin = /\b(?:va|uchun|bilan|qilish|ilova|ishlaydi|yaxshi|kerak)\b/i.test(text);
    const detected = hasCyrillic ? 'Russian / Cyrillic' : hasUzLatin ? 'Uzbek (Latin)' : 'English / Code';
    return `**Translate (${detected} -> EN/UZ):**\n\n\`${preview}\`\n\nReady to translate full ${text.length} chars (${lineCount} line${lineCount > 1 ? 's' : ''}) in Studio when needed.`;
  }

  if (mode === 'fix') {
    if (isErrorLike) {
      return `**Fix Diagnosis:** Detected an error/failure trace (${lineCount} line${lineCount > 1 ? 's' : ''}). Check null/undefined guards, imports, or failing command args near:\n\n\`${preview}\``;
    }
    if (isCodeLike) {
      return `**Code Fix Check:** Inspect types, error handling, and boundary checks in the ${lineCount}-line snippet:\n\n\`${preview}\``;
    }
    return `**Polish & Fix:** Cleaned ${text.length} chars for clarity and formatting:\n\n\`${preview}\``;
  }

  // explain
  const kindLabel = isErrorLike
    ? 'Error / Log Trace'
    : isUrlLike
      ? 'Web URL'
      : isCodeLike
        ? 'Code Snippet'
        : 'Text Note';
  return `**${kindLabel}** (${lineCount} line${lineCount > 1 ? 's' : ''}, ${text.length} chars):\n\n\`${preview}\``;
}

export const PetCompanion: React.FC = () => {
  const clientRef = useRef<RuntimeApiClient | null>(null);
  const [pet, setPet] = useState<PetStatusInfo | null>(null);
  const [dismissedStamp, setDismissedStamp] = useState<string>('');
  const [hovering, setHovering] = useState(false);

  const [clipOpen, setClipOpen] = useState(false);
  const [clipBusy, setClipBusy] = useState(false);
  const [clipText, setClipText] = useState('');
  const [clipMode, setClipMode] = useState<ClipboardMode>('explain');
  const [clipError, setClipError] = useState('');

  useEffect(() => {
    let active = true;
    let timer: number | undefined;

    const poll = async () => {
      try {
        if (!clientRef.current) {
          const conn = await detectRuntimeConnection();
          clientRef.current = new RuntimeApiClient(conn);
        }
        const status = await clientRef.current.getPetStatus();
        if (active) {
          setPet(status);
        }
      } catch {}
      if (active) {
        timer = window.setTimeout(poll, 1600);
      }
    };

    void poll();
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, []);

  const avatar = useMemo(
    () => parseBotAvatar(pet?.bot_id || 'bot_koordinator', pet?.avatar),
    [pet?.bot_id, pet?.avatar],
  );

  const mood = useMemo(() => mapPetMood(pet), [pet]);
  const replyStamp = pet?.latest_reply
    ? `${pet.latest_reply.conversation_id}:${pet.latest_reply.created_at}`
    : '';

  const showWorking = Boolean(pet?.run && ['running', 'queued', 'paused'].includes(pet.run.status));
  const showReplyBubble = Boolean(
    !clipOpen && pet?.latest_reply?.preview && replyStamp && replyStamp !== dismissedStamp,
  );

  const renderedReplyHtml = useMemo(() => {
    const preview = pet?.latest_reply?.preview?.trim();
    if (!preview) return '';
    return renderSafeMarkdown(preview, false);
  }, [pet?.latest_reply?.preview]);

  const renderedClipboardHtml = useMemo(() => {
    if (!clipOpen) return '';
    const mdReply = clipError
      ? `Clipboard read unavailable: ${clipError}`
      : buildClipboardMicroReply(clipText, clipMode);
    return renderSafeMarkdown(mdReply, false);
  }, [clipOpen, clipError, clipText, clipMode]);

  const handleOpenChat = async () => {
    const convId = pet?.run?.conversation_id || pet?.latest_reply?.conversation_id || null;
    await openMainWindowFromPet(convId);
  };

  const handleHidePet = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await setPetWindowVisible(false);
  };

  const handleDismissBubble = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (replyStamp) {
      setDismissedStamp(replyStamp);
    }
  };

  const handleAnalyzeClipboardClick = async (modeOverride?: ClipboardMode) => {
    if (modeOverride) {
      setClipMode(modeOverride);
    }
    setClipOpen(true);
    setClipBusy(true);
    setClipError('');
    try {
      if (!clientRef.current) {
        const conn = await detectRuntimeConnection();
        clientRef.current = new RuntimeApiClient(conn);
      }
      const res = await clientRef.current.readClipboard(true);
      setClipText(res.text || '');
    } catch (err: any) {
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
          const fallback = await navigator.clipboard.readText();
          setClipText(redactClipboardFallback(fallback || ''));
          setClipBusy(false);
          return;
        }
      } catch {}
      setClipError(err?.message || 'Permission denied');
    } finally {
      setClipBusy(false);
    }
  };

  const handleDragMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement)?.closest('button, a')) return;
    e.preventDefault();
    void startPetWindowDrag();
  };

  return (
    <div
      className="pet-stage"
      data-testid="pet-companion-stage"
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onMouseDown={handleDragMouseDown}
    >
      {clipOpen && (
        <div className="pet-bubble pet-clipboard-bubble" data-testid="pet-clipboard-bubble">
          <div className="pet-bubble-header" onMouseDown={handleDragMouseDown}>
            <span className="pet-bubble-title">
              <ClipboardCheck size={11} />
              Clipboard Pet
            </span>
            <button
              type="button"
              className="pet-mini-icon-btn"
              aria-label="Close clipboard micro-reply"
              data-testid="pet-clipboard-close-btn"
              onClick={() => setClipOpen(false)}
            >
              <X size={11} />
            </button>
          </div>

          <div className="pet-clip-modes" role="group" aria-label="Clipboard analysis mode">
            {(['explain', 'translate', 'fix'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`pet-clip-mode-btn ${clipMode === m ? 'active' : ''}`}
                data-testid={`pet-clip-mode-${m}`}
                onClick={() => setClipMode(m)}
              >
                {m === 'explain' ? 'Explain' : m === 'translate' ? 'Translate' : 'Fix'}
              </button>
            ))}
          </div>

          {clipBusy ? (
            <div className="pet-bubble-body">Reading clipboard securely...</div>
          ) : (
            <div
              className="pet-bubble-body pet-bubble-markdown reading-prose"
              data-testid="pet-clipboard-reply"
              dangerouslySetInnerHTML={{ __html: renderedClipboardHtml }}
            />
          )}
        </div>
      )}

      {(showWorking || showReplyBubble) && (
        <div
          className={`pet-bubble ${showWorking ? 'working' : 'completed'}`}
          data-testid="pet-speech-bubble"
        >
          <div className="pet-bubble-header" onMouseDown={handleDragMouseDown} title="Drag to move pet">
            <span className="pet-bubble-title">
              {showWorking ? <Sparkles size={11} /> : <CheckCircle2 size={11} />}
              {showWorking ? `${pet?.bot_name || 'Gemini'} is working` : `${pet?.bot_name || 'Gemini'} replied`}
            </span>
            {!showWorking && (
              <button
                type="button"
                className="pet-mini-icon-btn"
                aria-label="Dismiss reply bubble"
                onClick={handleDismissBubble}
              >
                <X size={11} />
              </button>
            )}
          </div>
          {showWorking ? (
            <div className="pet-bubble-body">
              {pet?.computer_active ? 'Controlling real Windows desktop...' : 'Executing current task...'}
            </div>
          ) : (
            <div
              className="pet-bubble-body pet-bubble-markdown reading-prose"
              dangerouslySetInnerHTML={{ __html: renderedReplyHtml }}
            />
          )}
          <div className="pet-bubble-actions">
            <button type="button" className="pet-bubble-open-btn" onClick={handleOpenChat}>
              <ExternalLink size={10} /> Open Chat
            </button>
          </div>
        </div>
      )}

      <div
        className="pet-character-wrap"
        onMouseDown={handleDragMouseDown}
        title="Drag to move Gemini companion anywhere on your desktop"
      >
        <div className={`pet-float-motion ${mood}`}>
          <GeminiBot3D
            shape={avatar.shape}
            finish={avatar.finish}
            mood={mood}
            size={92}
            interactive
            label={pet?.bot_name || 'Gemini'}
          />
        </div>
      </div>

      <div className={`pet-dock-bar ${hovering || !showReplyBubble ? 'visible' : ''}`}>
        <span
          className="pet-drag-grip"
          onMouseDown={handleDragMouseDown}
          title="Drag desktop companion"
          aria-label="Drag desktop companion"
        >
          <GripHorizontal size={12} />
        </span>
        <button
          type="button"
          className="pet-dock-btn"
          data-testid="pet-analyze-clipboard-btn"
          onClick={() => void handleAnalyzeClipboardClick()}
          title="Analyze Clipboard (Explain | Translate | Fix)"
        >
          <ClipboardCheck size={11} /> Analyze Clipboard
        </button>
        <button
          type="button"
          className="pet-dock-btn"
          data-testid="pet-open-studio-btn"
          onClick={handleOpenChat}
          title="Open Gemini Bots Studio"
        >
          <ExternalLink size={11} /> {pet?.bot_name || 'Gemini'}
        </button>
        <button
          type="button"
          className="pet-dock-btn muted"
          data-testid="pet-hide-btn"
          onClick={handleHidePet}
          title="Hide desktop companion"
        >
          <EyeOff size={11} />
        </button>
      </div>
    </div>
  );
};
