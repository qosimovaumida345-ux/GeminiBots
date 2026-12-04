import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  ArrowUpRight,
  Circle,
  Eraser,
  Pencil,
  Send,
  Square,
  Undo2,
  X,
} from 'lucide-react';
import { detectRuntimeConnection, isTauriEnvironment, RuntimeApiClient } from '../lib/runtime';
import { useI18n } from '../lib/i18n';

type DrawTool = 'pen' | 'circle' | 'arrow' | 'rect';

interface StrokeShape {
  tool: DrawTool;
  color: string;
  width: number;
  points: { x: number; y: number }[];
}

interface CapturePayload {
  data_url?: string;
  width?: number;
  height?: number;
  title?: string;
  capture?: { window_title?: string; width?: number; height?: number };
}

interface Props {
  onCloseInApp?: () => void;
  onSubmitInApp?: (payload: {
    imageDataUrl: string;
    question: string;
    activeWindow: string;
    width: number;
    height: number;
  }) => void;
}

const COLORS = ['#ef4444', '#ffffff', '#3b82f6', '#f59e0b'];

async function decodeImageUrl(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode screenshot image'));
    img.src = url;
  });
}

export const ScreenAnnotateOverlay: React.FC<Props> = ({ onCloseInApp, onSubmitInApp }) => {
  const { t } = useI18n();
  const [screenshotUrl, setScreenshotUrl] = useState<string>('');
  const [screenDims, setScreenDims] = useState<{ w: number; h: number }>({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 720,
  });
  const [activeWindowTitle, setActiveWindowTitle] = useState<string>('');
  const [captureError, setCaptureError] = useState<string>('');
  const [tool, setTool] = useState<DrawTool>('pen');
  const [color, setColor] = useState<string>(COLORS[0]);
  const [shapes, setShapes] = useState<StrokeShape[]>([]);
  const [activeShape, setActiveShape] = useState<StrokeShape | null>(null);
  const [question, setQuestion] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgImgRef = useRef<HTMLImageElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const applyCapturedPayload = useCallback((res: CapturePayload | null | undefined) => {
    if (!res?.data_url) return false;
    setScreenshotUrl(res.data_url);
    setScreenDims({
      w: Number(res.width || res.capture?.width || window.innerWidth || 1280),
      h: Number(res.height || res.capture?.height || window.innerHeight || 720),
    });
    setActiveWindowTitle(res.title || res.capture?.window_title || '');
    setCaptureError('');
    return true;
  }, []);

  const captureScreen = useCallback(async (preCaptured?: CapturePayload | null) => {
    setCaptureError('');
    setShapes([]);
    setActiveShape(null);
    window.setTimeout(() => inputRef.current?.focus(), 60);

    if (applyCapturedPayload(preCaptured)) {
      return;
    }

    if (isTauriEnvironment()) {
      try {
        const cached = await invoke<CapturePayload | null>('get_screen_annotate_capture');
        if (applyCapturedPayload(cached)) {
          return;
        }
      } catch {}
    }

    try {
      const conn = await detectRuntimeConnection();
      const api = new RuntimeApiClient(conn);
      const res = await api.req<CapturePayload>('/api/screen/capture', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (!applyCapturedPayload(res)) {
        setCaptureError('Screen capture returned empty image. Retry Alt+X.');
      }
    } catch (err: any) {
      setCaptureError(err?.message || 'Screen capture unavailable');
    }
  }, [applyCapturedPayload]);

  useEffect(() => {
    void captureScreen();
    if (!isTauriEnvironment()) return;
    let unsub: (() => void) | null = null;
    listen<CapturePayload>('screen-annotate-open', (ev) => {
      void captureScreen(ev.payload);
    })
      .then((u) => {
        unsub = u;
      })
      .catch(() => {});
    return () => {
      if (unsub) unsub();
    };
  }, [captureScreen]);

  const handleClose = useCallback(async () => {
    if (onCloseInApp) {
      onCloseInApp();
      return;
    }
    if (isTauriEnvironment()) {
      await invoke('close_screen_annotate').catch(() => {});
    }
  }, [onCloseInApp]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void handleClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        setShapes((prev) => prev.slice(0, -1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleClose]);

  const drawAllShapes = useCallback(
    (ctx: CanvasRenderingContext2D, w: number, h: number, list: StrokeShape[], draftShape: StrokeShape | null) => {
      ctx.clearRect(0, 0, w, h);
      const drawOne = (s: StrokeShape) => {
        if (s.points.length === 0) return;
        ctx.strokeStyle = s.color;
        ctx.fillStyle = s.color;
        ctx.lineWidth = s.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        const p0 = s.points[0];
        const p1 = s.points[s.points.length - 1];

        if (s.tool === 'pen') {
          ctx.beginPath();
          ctx.moveTo(p0.x * w, p0.y * h);
          for (let i = 1; i < s.points.length; i++) {
            ctx.lineTo(s.points[i].x * w, s.points[i].y * h);
          }
          ctx.stroke();
        } else if (s.tool === 'rect') {
          const x = Math.min(p0.x, p1.x) * w;
          const y = Math.min(p0.y, p1.y) * h;
          const rw = Math.abs(p1.x - p0.x) * w;
          const rh = Math.abs(p1.y - p0.y) * h;
          ctx.strokeRect(x, y, rw, rh);
        } else if (s.tool === 'circle') {
          const cx = ((p0.x + p1.x) / 2) * w;
          const cy = ((p0.y + p1.y) / 2) * h;
          const rx = Math.max(4, (Math.abs(p1.x - p0.x) / 2) * w);
          const ry = Math.max(4, (Math.abs(p1.y - p0.y) / 2) * h);
          ctx.beginPath();
          ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
          ctx.stroke();
        } else if (s.tool === 'arrow') {
          const x0 = p0.x * w;
          const y0 = p0.y * h;
          const x1 = p1.x * w;
          const y1 = p1.y * h;
          const angle = Math.atan2(y1 - y0, x1 - x0);
          const headLen = 16;
          ctx.beginPath();
          ctx.moveTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x1 - headLen * Math.cos(angle - Math.PI / 6), y1 - headLen * Math.sin(angle - Math.PI / 6));
          ctx.lineTo(x1 - headLen * Math.cos(angle + Math.PI / 6), y1 - headLen * Math.sin(angle + Math.PI / 6));
          ctx.closePath();
          ctx.fill();
        }
      };
      for (const s of list) drawOne(s);
      if (draftShape) drawOne(draftShape);
    },
    [],
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const w = window.innerWidth || screenDims.w;
    const h = window.innerHeight || screenDims.h;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawAllShapes(ctx, w, h, shapes, activeShape);
  }, [shapes, activeShape, screenDims, drawAllShapes]);

  const toNormPoint = (ev: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = ev.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (ev.clientY - rect.top) / Math.max(1, rect.height))),
    };
  };

  const handlePointerDown = (ev: React.PointerEvent<HTMLCanvasElement>) => {
    if (ev.button !== 0) return;
    ev.currentTarget.setPointerCapture(ev.pointerId);
    const pt = toNormPoint(ev);
    setActiveShape({ tool, color, width: 3.5, points: [pt, pt] });
  };

  const handlePointerMove = (ev: React.PointerEvent<HTMLCanvasElement>) => {
    if (!activeShape) return;
    const pt = toNormPoint(ev);
    setActiveShape((prev) => {
      if (!prev) return null;
      if (prev.tool === 'pen') {
        return { ...prev, points: [...prev.points, pt] };
      }
      return { ...prev, points: [prev.points[0], pt] };
    });
  };

  const handlePointerUp = () => {
    if (!activeShape) return;
    setShapes((prev) => [...prev, activeShape]);
    setActiveShape(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!screenshotUrl) {
      setCaptureError('No screen capture available — press Alt+X again or check runtime connection.');
      return;
    }
    setSubmitting(true);
    try {
      let bgImg: HTMLImageElement | null = null;
      if (bgImgRef.current && bgImgRef.current.complete && bgImgRef.current.naturalWidth > 0) {
        bgImg = bgImgRef.current;
      } else {
        bgImg = await decodeImageUrl(screenshotUrl).catch(() => null);
      }

      const natW = bgImg?.naturalWidth || screenDims.w || 1280;
      const natH = bgImg?.naturalHeight || screenDims.h || 720;
      const outW = Math.min(1920, natW);
      const outH = Math.round((outW / Math.max(1, natW)) * natH);
      const outCanvas = document.createElement('canvas');
      outCanvas.width = outW;
      outCanvas.height = outH;
      const outCtx = outCanvas.getContext('2d');
      let imageDataUrl = screenshotUrl;
      if (outCtx && bgImg) {
        outCtx.drawImage(bgImg, 0, 0, outW, outH);
        drawAllShapes(outCtx, outW, outH, shapes, null);
        imageDataUrl = outCanvas.toDataURL('image/png');
      }

      const payload = {
        imageDataUrl,
        question:
          question.trim() ||
          'Explain step-by-step what to do on the highlighted part of this screen using show_screen_guide.',
        activeWindow: activeWindowTitle || 'Desktop',
        width: outW,
        height: outH,
      };

      if (onSubmitInApp) {
        onSubmitInApp(payload);
      } else if (isTauriEnvironment()) {
        await invoke('submit_screen_annotate', { payload });
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="screen-annotate-root"
      style={{ background: screenshotUrl ? 'transparent' : undefined }}
      data-testid="screen-annotate-overlay"
    >
      {screenshotUrl && (
        <img
          ref={bgImgRef}
          src={screenshotUrl}
          alt="Captured screen"
          className="screen-annotate-bg"
          draggable={false}
        />
      )}
      {!screenshotUrl && <div className="screen-annotate-fallback-dim" />}

      <canvas
        ref={canvasRef}
        className="screen-annotate-canvas"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      />

      <div className="screen-annotate-toolbar" role="toolbar" aria-label="Annotation tools">
        <span className="screen-annotate-badge">{t('guide.annotateBadge')}</span>
        {(
          [
            ['pen', Pencil, t('guide.draw')],
            ['circle', Circle, t('guide.circle')],
            ['arrow', ArrowUpRight, t('guide.arrow')],
            ['rect', Square, t('guide.box')],
          ] as const
        ).map(([id, Icon, label]) => (
          <button
            key={id}
            type="button"
            className={`pill-btn ${tool === id ? 'primary' : ''}`}
            style={{ minHeight: 28, padding: '0 9px', fontSize: 12 }}
            onClick={() => setTool(id)}
            title={label}
          >
            <Icon size={13} /> {label}
          </button>
        ))}

        <div className="screen-annotate-colors">
          {COLORS.map((c) => (
            <button
              key={c}
              type="button"
              aria-label={`Color ${c}`}
              className={`screen-annotate-color-dot ${color === c ? 'active' : ''}`}
              style={{ background: c }}
              onClick={() => setColor(c)}
            />
          ))}
        </div>

        <button
          type="button"
          className="icon-btn"
          title="Undo stroke (Ctrl+Z)"
          onClick={() => setShapes((p) => p.slice(0, -1))}
        >
          <Undo2 size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title="Clear drawings"
          onClick={() => setShapes([])}
        >
          <Eraser size={14} />
        </button>
        <button
          type="button"
          className="icon-btn"
          title="Cancel (Esc)"
          onClick={() => void handleClose()}
        >
          <X size={15} />
        </button>
      </div>

      <form className="screen-annotate-dock" onSubmit={handleSubmit}>
        {captureError && (
          <div style={{ fontSize: 11.5, color: 'var(--warn)', marginBottom: 4 }}>{captureError}</div>
        )}
        <div className="screen-annotate-dock-row">
          {activeWindowTitle && (
            <span className="badge" style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {activeWindowTitle}
            </span>
          )}
          <input
            ref={inputRef}
            className="studio-input"
            style={{ flex: 1, minHeight: 36 }}
            data-testid="screen-annotate-question-input"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={t('guide.placeholder')}
          />
          <button
            type="submit"
            className="pill-btn primary"
            data-testid="screen-annotate-send-btn"
            disabled={submitting}
            style={{ minHeight: 36 }}
          >
            <Send size={13} /> {submitting ? t('guide.sending') : t('guide.guideMe')}
          </button>
        </div>
      </form>
    </div>
  );
};
