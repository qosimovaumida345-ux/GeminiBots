import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  Monitor,
  Send,
  ShieldAlert,
  Square,
  Zap,
} from 'lucide-react';
import type { BotComputerState, RuntimeApiClient } from '../lib/runtime';
import { useI18n } from '../lib/i18n';

export type SkydiveCursorSpeed = 'deliberate' | 'guided' | 'instant';

interface Props {
  client?: RuntimeApiClient | null;
  state: BotComputerState | null;
  busy?: boolean;
  fallbackBotName?: string;
  onToggleSpeed?: (next: SkydiveCursorSpeed) => Promise<void>;
  onToggleSkydiveLive?: (next: boolean) => Promise<void>;
  onLiveSteer?: (note: string) => Promise<void>;
  onClose: () => Promise<void>;
}

export function normalizeCursorSpeed(raw?: string | null): SkydiveCursorSpeed {
  const s = (raw || 'instant').toLowerCase();
  if (s === 'deliberate') return 'deliberate';
  if (s === 'guided' || s === 'default') return 'guided';
  return 'instant';
}

export function getNextCursorSpeed(current: SkydiveCursorSpeed): SkydiveCursorSpeed {
  if (current === 'deliberate') return 'guided';
  if (current === 'guided') return 'instant';
  return 'deliberate';
}

interface SkydiveNotice {
  kind: 'uipi' | 'degraded' | 'verified' | 'no_change';
  title: string;
  detail?: string;
  tone: 'is-uipi' | 'is-degraded' | 'is-verified' | 'is-neutral';
}

export function resolveSkydiveNotice(
  state: BotComputerState,
  t: (key: any, fallback?: string) => string,
): SkydiveNotice | null {
  const kind = (state.notice_kind || '').toLowerCase();
  const detail = state.notice_message?.trim() || undefined;

  if (state.uipi_blocked || kind === 'uipi' || kind === 'uipi_blocked') {
    return {
      kind: 'uipi',
      title: t('skydive.noticeUipi', 'Elevated window blocked input (UIPI)'),
      detail: detail || 'Focus a non-elevated window or retry via UIA.',
      tone: 'is-uipi',
    };
  }
  if (
    kind === 'degraded_fallback' ||
    kind === 'vision_degraded' ||
    kind === 'uia_fallback'
  ) {
    return {
      kind: 'degraded',
      title: t('skydive.noticeDegraded', 'Vision unavailable — UIA fallback active'),
      detail,
      tone: 'is-degraded',
    };
  }
  if (state.verification_ok === true) {
    return {
      kind: 'verified',
      title: t('skydive.noticeVerified', 'Verified'),
      detail:
        detail ||
        (state.verification_mode ? state.verification_mode.toUpperCase() : undefined),
      tone: 'is-verified',
    };
  }
  if (
    state.verification_ok === false ||
    state.changed === false ||
    kind === 'verification'
  ) {
    return {
      kind: 'no_change',
      title: t('skydive.noticeNoChange', 'No visual change'),
      detail,
      tone: 'is-neutral',
    };
  }
  return null;
}

export const BotDesktopPanel: React.FC<Props> = ({
  client,
  state,
  busy = false,
  fallbackBotName = 'Gemini',
  onToggleSpeed,
  onToggleSkydiveLive,
  onLiveSteer,
  onClose,
}) => {
  const { t } = useI18n();
  const [steerNote, setSteerNote] = useState('');
  const [showPip, setShowPip] = useState(true);
  const [pipFrameUrl, setPipFrameUrl] = useState<string | null>(null);
  const [reflexNotice, setReflexNotice] = useState<string | null>(null);

  const lastSeqRef = useRef<number | undefined>(
    typeof state?.frame_seq === 'number' ? state.frame_seq : undefined,
  );
  const inFlightRef = useRef(false);

  const isSkydiveLive = Boolean(state?.skydive_live);

  useEffect(() => {
    if (typeof state?.frame_seq === 'number' && Number.isFinite(state.frame_seq)) {
      lastSeqRef.current = state.frame_seq;
    }
  }, [state?.frame_seq]);

  useEffect(() => {
    if (!client || !isSkydiveLive || !showPip) {
      return;
    }
    let alive = true;
    const pullFrame = async () => {
      if (
        !alive ||
        inFlightRef.current ||
        (typeof document !== 'undefined' && document.hidden)
      ) {
        return;
      }
      inFlightRef.current = true;
      try {
        const res = await client.getComputerLiveFrame(true, lastSeqRef.current);
        if (!alive) return;
        if (typeof res?.frame_seq === 'number' && Number.isFinite(res.frame_seq)) {
          lastSeqRef.current = res.frame_seq;
        }
        if (
          res?.changed !== false &&
          typeof res?.data_url === 'string' &&
          res.data_url.startsWith('data:image/')
        ) {
          setPipFrameUrl(res.data_url);
        }
      } catch {
        // Ignore transient frame poll errors
      } finally {
        inFlightRef.current = false;
      }
    };
    void pullFrame();
    const timer = window.setInterval(() => void pullFrame(), 650);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void pullFrame();
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      alive = false;
      inFlightRef.current = false;
      window.clearInterval(timer);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [client, isSkydiveLive, showPip]);

  if (!state || (!state.active && !state.skydive_live)) return null;

  const botName = state.active_bot_name || fallbackBotName;
  const windowTitle = state.active_window_title || 'Windows Desktop';
  const cursorAction =
    state.cursor_action && state.cursor_action !== 'idle' ? state.cursor_action : '';
  const phase = (state.phase || 'executing').toLowerCase();
  const cursorSpeed = normalizeCursorSpeed(state.cursor_speed);
  const nextSpeed = getNextCursorSpeed(cursorSpeed);
  const speedLabel =
    cursorSpeed === 'deliberate'
      ? t('skydive.speedDeliberate', 'Deliberate')
      : cursorSpeed === 'guided'
        ? t('skydive.speedGuided', 'Guided')
        : t('skydive.speedInstant', 'Instant');
  const rawFps = typeof state.stream_fps === 'number' && state.stream_fps > 0 ? state.stream_fps : 10;
  const fps = Number.isInteger(rawFps) ? String(rawFps) : rawFps.toFixed(1);
  const latencyMs =
    typeof state.last_action_ms === 'number' && state.last_action_ms > 0
      ? state.last_action_ms
      : typeof state.last_capture_ms === 'number' && state.last_capture_ms > 0
        ? state.last_capture_ms
        : 0;
  const activeGear = (state.active_gear || 'fast').toUpperCase();
  const phaseLabel =
    phase === 'planning'
      ? 'Reasoning Plan'
      : phase === 'verifying'
        ? 'Verifying'
        : phase === 'error'
          ? 'Error'
          : state.active
            ? 'Executing'
            : 'Watching';
  const isShimmering =
    phase !== 'error' &&
    (state.active || isSkydiveLive || phase === 'executing' || phase === 'planning' || phase === 'verifying');
  const notice = resolveSkydiveNotice(state, t);

  const submitSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = steerNote.trim();
    if (!cleaned) return;
    setSteerNote('');
    if (client) {
      try {
        const res = await client.sendComputerReflex(cleaned);
        if (res?.matched) {
          setReflexNotice(`Reflex · ${res.elapsed_ms ?? 0}ms`);
          window.setTimeout(() => setReflexNotice(null), 2600);
          return;
        }
      } catch {
        // Fall through to live steer note
      }
    }
    if (onLiveSteer) {
      await onLiveSteer(cleaned);
    }
  };

  const previewSrc = pipFrameUrl || state.screenshot_data_url || null;

  return (
    <div
      className={`live-os-status-bar ${isShimmering ? 'is-active' : ''}`}
      data-testid="live-os-status-pill"
      role="status"
    >
      <div className="live-os-status-main">
        <Monitor size={13} color="var(--accent-blue)" />
        <span className="live-os-status-text">
          <strong>{botName}</strong> controlling real Windows desktop:{' '}
          <span className="live-os-window-title">{windowTitle}</span>
          {cursorAction && (
            <>
              {' '}
              &middot; <span className="live-os-cursor-action">{cursorAction}</span>
            </>
          )}
        </span>
        <span className="badge blue">{phaseLabel}</span>
        {isSkydiveLive && (
          <span
            className="badge ok num-tabular"
            data-testid="skydive-live-badge"
            title="Real-time DXGI/WIC JPEG feed + Zero-Thinking Computer Use"
          >
            <Activity size={10} /> Computer Use &middot; {fps} FPS &middot; {activeGear}
            {latencyMs > 0 ? ` · ${latencyMs}ms` : ''}
          </span>
        )}
        {reflexNotice && (
          <span className="badge blue num-tabular" data-testid="skydive-reflex-badge">
            {reflexNotice}
          </span>
        )}
        {state.gliding && (
          <span className="badge blue" data-testid="skydive-gliding-badge">
            Gliding
          </span>
        )}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {(onLiveSteer || client) && (state.active || isSkydiveLive) && (
          <form className="live-os-steer-form" onSubmit={(e) => void submitSteer(e)}>
            <input
              type="text"
              className="live-os-steer-input"
              placeholder="Redirect or reflex (e.g. stop scrolling)..."
              data-testid="skydive-live-steer-input"
              value={steerNote}
              onChange={(e) => setSteerNote(e.target.value)}
            />
            <button
              type="submit"
              className="pill-btn"
              style={{ minHeight: 22, padding: '0 7px', fontSize: 10.5 }}
              disabled={busy || !steerNote.trim()}
              aria-label="Send live redirect"
            >
              <Send size={10} />
            </button>
          </form>
        )}
        {isSkydiveLive && (
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            data-testid="skydive-pip-toggle-btn"
            onClick={() => setShowPip((v) => !v)}
          >
            {showPip ? <EyeOff size={11} /> : <Eye size={11} />} {showPip ? 'Hide PiP' : 'Live PiP'}
          </button>
        )}
        {onToggleSkydiveLive && (
          <button
            type="button"
            className={`pill-btn ${isSkydiveLive ? 'primary' : ''}`}
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            disabled={busy}
            data-testid="skydive-live-toggle-btn"
            onClick={() => void onToggleSkydiveLive(!isSkydiveLive)}
          >
            <Activity size={11} /> {isSkydiveLive ? 'Live On' : 'Live Feed'}
          </button>
        )}
        {onToggleSpeed && (
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 24, padding: '0 8px', fontSize: 11 }}
            disabled={busy}
            data-testid="live-os-speed-btn"
            data-speed={cursorSpeed}
            title="Cycle Skydive Cursor Speed (Deliberate / Guided / Instant)"
            onClick={() => void onToggleSpeed(nextSpeed)}
          >
            <Zap size={11} /> {speedLabel}
          </button>
        )}
        <button
          type="button"
          className="pill-btn"
          style={{ minHeight: 24, padding: '0 10px', fontSize: 11.5 }}
          disabled={busy}
          data-testid="live-os-stop-btn"
          title="Stop Computer Use (or press Esc twice anywhere)"
          onClick={() => void onClose()}
        >
          <Square size={11} /> Stop · Esc×2
        </button>
      </div>

      {notice && (
        <div
          className={`skydive-notice-pill ${notice.tone}`}
          data-testid="skydive-notice-pill"
          data-notice-kind={notice.kind}
          role={notice.kind === 'uipi' ? 'alert' : 'status'}
        >
          {notice.kind === 'uipi' ? (
            <ShieldAlert size={13} />
          ) : notice.kind === 'verified' ? (
            <CheckCircle2 size={13} />
          ) : (
            <AlertTriangle size={13} />
          )}
          <span className="skydive-notice-title">{notice.title}</span>
          {notice.detail && <span className="skydive-notice-detail">{notice.detail}</span>}
        </div>
      )}

      {isSkydiveLive && showPip && previewSrc && (
        <div className="skydive-pip-wrap" data-testid="skydive-live-pip">
          <img
            src={previewSrc}
            alt="Skydive live desktop preview"
            className="skydive-pip-img"
          />
        </div>
      )}

      {isShimmering && <div className="skydive-submission-glow" aria-hidden="true" />}
    </div>
  );
};
