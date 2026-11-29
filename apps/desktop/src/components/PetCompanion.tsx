import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, EyeOff, ExternalLink, GripHorizontal, Sparkles, X } from 'lucide-react';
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

export const PetCompanion: React.FC = () => {
  const clientRef = useRef<RuntimeApiClient | null>(null);
  const [pet, setPet] = useState<PetStatusInfo | null>(null);
  const [dismissedStamp, setDismissedStamp] = useState<string>('');
  const [hovering, setHovering] = useState(false);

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
    [pet?.bot_id, pet?.avatar]
  );

  const mood = useMemo(() => mapPetMood(pet), [pet]);
  const replyStamp = pet?.latest_reply
    ? `${pet.latest_reply.conversation_id}:${pet.latest_reply.created_at}`
    : '';

  const showWorking = Boolean(pet?.run && ['running', 'queued', 'paused'].includes(pet.run.status));
  const showReplyBubble = Boolean(
    pet?.latest_reply?.preview && replyStamp && replyStamp !== dismissedStamp
  );

  const renderedReplyHtml = useMemo(() => {
    const preview = pet?.latest_reply?.preview?.trim();
    if (!preview) return '';
    return renderSafeMarkdown(preview, false);
  }, [pet?.latest_reply?.preview]);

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
              {pet?.computer_active ? 'Using isolated bot desktop...' : 'Executing current task...'}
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
