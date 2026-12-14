import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Check, ChevronLeft, ChevronRight, Clock, X } from 'lucide-react';
import {
  detectRuntimeConnection,
  isTauriEnvironment,
  RuntimeApiClient,
  type ScreenGuideSession,
} from '../lib/runtime';
import { useI18n } from '../lib/i18n';

interface Props {
  mode: 'highlight' | 'hud' | 'combined';
  initialGuide?: ScreenGuideSession | null;
  onCloseInApp?: () => void;
}

export const ScreenGuideOverlay: React.FC<Props> = ({
  mode,
  initialGuide = null,
  onCloseInApp,
}) => {
  const { t } = useI18n();
  const [guide, setGuide] = useState<ScreenGuideSession | null>(initialGuide);
  const [autoTimerSec, setAutoTimerSec] = useState<number>(initialGuide?.auto_advance_sec || 0);
  const [overlayOrigin, setOverlayOrigin] = useState<{ x: number; y: number }>({ x: 0, y: 0 });

  useEffect(() => {
    if (!isTauriEnvironment() || mode === 'hud') return;
    let active = true;
    import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().innerPosition())
      .then((pos) => {
        if (active) {
          setOverlayOrigin({ x: pos.x, y: pos.y });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [guide, mode]);

  useEffect(() => {
    if (initialGuide) {
      setGuide(initialGuide);
      if (initialGuide.auto_advance_sec !== undefined) {
        setAutoTimerSec(initialGuide.auto_advance_sec || 0);
      }
    }
  }, [initialGuide]);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    invoke<ScreenGuideSession | null>('get_active_screen_guide')
      .then((g) => {
        if (g) {
          setGuide(g);
          setAutoTimerSec(g.auto_advance_sec || 0);
        }
      })
      .catch(() => {});

    let unsubUpdate: (() => void) | null = null;
    let unsubClosed: (() => void) | null = null;
    listen<ScreenGuideSession>('screen-guide-update', (ev) => {
      if (ev.payload) {
        setGuide(ev.payload);
        if (ev.payload.auto_advance_sec !== undefined) {
          setAutoTimerSec(ev.payload.auto_advance_sec || 0);
        }
      }
    })
      .then((u) => {
        unsubUpdate = u;
      })
      .catch(() => {});
    listen('screen-guide-closed', () => {
      setGuide(null);
    })
      .then((u) => {
        unsubClosed = u;
      })
      .catch(() => {});

    return () => {
      if (unsubUpdate) unsubUpdate();
      if (unsubClosed) unsubClosed();
    };
  }, []);

  const syncGuideUpdate = useCallback(async (nextGuide: ScreenGuideSession) => {
    setGuide(nextGuide);
    if (isTauriEnvironment()) {
      await invoke('update_screen_guide', { guide: nextGuide }).catch(() => {});
    }
    try {
      const conn = await detectRuntimeConnection();
      const api = new RuntimeApiClient(conn);
      await api.req('/api/screen/guide', {
        method: 'POST',
        body: JSON.stringify(nextGuide),
      });
    } catch {}
  }, []);

  const handleClose = useCallback(async () => {
    setGuide(null);
    if (isTauriEnvironment()) {
      await invoke('close_screen_guide').catch(() => {});
    }
    try {
      const conn = await detectRuntimeConnection();
      const api = new RuntimeApiClient(conn);
      await api.req('/api/screen/guide', { method: 'DELETE' });
    } catch {}
    onCloseInApp?.();
  }, [onCloseInApp]);

  const steps = guide?.steps || [];
  const stepCount = steps.length;
  const currentIdx = Math.max(0, Math.min(Math.max(0, stepCount - 1), guide?.current_step || 0));
  const currentStep = steps[currentIdx];

  const handleNext = useCallback(() => {
    if (!guide || stepCount === 0) return;
    if (currentIdx + 1 >= stepCount) {
      void handleClose();
      return;
    }
    void syncGuideUpdate({ ...guide, current_step: currentIdx + 1 });
  }, [guide, stepCount, currentIdx, handleClose, syncGuideUpdate]);

  const handlePrev = useCallback(() => {
    if (!guide || currentIdx <= 0) return;
    void syncGuideUpdate({ ...guide, current_step: currentIdx - 1 });
  }, [guide, currentIdx, syncGuideUpdate]);

  useEffect(() => {
    if (mode === 'highlight') return;
    if (!guide || !autoTimerSec || autoTimerSec <= 0 || stepCount === 0) return;
    const id = window.setTimeout(() => {
      handleNext();
    }, autoTimerSec * 1000);
    return () => window.clearTimeout(id);
  }, [mode, guide, autoTimerSec, currentIdx, stepCount, handleNext]);

  if (!guide || !currentStep) {
    return null;
  }

  const hasTarget =
    typeof currentStep.target_x === 'number' &&
    Number.isFinite(currentStep.target_x) &&
    typeof currentStep.target_y === 'number' &&
    Number.isFinite(currentStep.target_y);

  const dpr =
    typeof window !== 'undefined' && window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;
  const tx = Number(currentStep.target_x ?? 0);
  const ty = Number(currentStep.target_y ?? 0);
  const tw = Math.max(48, Number(currentStep.target_width ?? 160));
  const th = Math.max(36, Number(currentStep.target_height ?? 64));
  const cssLeft = Math.round((tx - overlayOrigin.x) / dpr);
  const cssTop = Math.round((ty - overlayOrigin.y) / dpr);
  const cssWidth = Math.max(32, Math.round(tw / dpr));
  const cssHeight = Math.max(24, Math.round(th / dpr));

  const renderHighlight = (
    <div className="screen-guide-highlight-root" data-testid="screen-guide-highlight">
      {hasTarget && (
        <div
          className="screen-guide-spotlight-box"
          style={{
            left: `${Math.max(8, cssLeft)}px`,
            top: `${Math.max(8, cssTop)}px`,
            width: `${cssWidth}px`,
            height: `${cssHeight}px`,
          }}
        >
          <span className="screen-guide-step-flag">
            {t('guide.step')} {currentIdx + 1}/{stepCount}: {currentStep.title}
          </span>
        </div>
      )}
    </div>
  );

  if (mode === 'highlight') {
    return renderHighlight;
  }

  const cycleAutoTimer = () => {
    const next = autoTimerSec === 0 ? 6 : autoTimerSec === 6 ? 10 : 0;
    setAutoTimerSec(next);
    if (guide) {
      void syncGuideUpdate({ ...guide, auto_advance_sec: next });
    }
  };

  return (
    <>
      {mode === 'combined' && renderHighlight}
      <div
        className={`screen-guide-hud-card ${mode === 'combined' ? 'in-app' : ''}`}
        data-testid="screen-guide-hud"
        role="region"
        aria-label="Step-by-step on-screen guide"
      >
        <div className="screen-guide-hud-header" data-tauri-drag-region>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span className="badge blue num-tabular">
              {t('guide.step')} {currentIdx + 1}/{stepCount}
            </span>
            {guide.app_name && <span className="badge">{guide.app_name}</span>}
            <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {guide.title}
            </strong>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <button
              type="button"
              className={`pill-btn ${autoTimerSec > 0 ? 'primary' : ''}`}
              style={{ minHeight: 24, padding: '0 7px', fontSize: 11 }}
              title="Toggle step auto-advance timer"
              onClick={cycleAutoTimer}
            >
              <Clock size={11} /> {autoTimerSec > 0 ? `${autoTimerSec}s` : t('guide.manual')}
            </button>
            <button
              type="button"
              className="icon-btn"
              style={{ width: 24, height: 24 }}
              aria-label="Close guide"
              onClick={() => void handleClose()}
            >
              <X size={13} />
            </button>
          </div>
        </div>

        <div className="screen-guide-hud-body">
          <div className="screen-guide-hud-step-title">{currentStep.title}</div>
          <div className="screen-guide-hud-step-desc">{currentStep.instruction}</div>
        </div>

        <div className="screen-guide-hud-footer">
          <div className="screen-guide-dots" aria-hidden="true">
            {steps.map((_, i) => (
              <span
                key={i}
                className={`screen-guide-dot ${i === currentIdx ? 'active' : i < currentIdx ? 'done' : ''}`}
              />
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 28, padding: '0 10px', fontSize: 12 }}
              disabled={currentIdx === 0}
              data-testid="screen-guide-prev-btn"
              onClick={handlePrev}
            >
              <ChevronLeft size={13} /> {t('guide.prev')}
            </button>
            <button
              type="button"
              className="pill-btn primary"
              style={{ minHeight: 28, padding: '0 12px', fontSize: 12 }}
              data-testid="screen-guide-next-btn"
              onClick={handleNext}
            >
              {currentIdx + 1 >= stepCount ? (
                <>
                  <Check size={13} /> {t('guide.done')}
                </>
              ) : (
                <>
                  {t('guide.next')} <ChevronRight size={13} />
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </>
  );
};
