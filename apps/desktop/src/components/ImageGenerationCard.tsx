import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FolderPlus,
  Image as ImageIcon,
  Maximize2,
  RotateCw,
  X,
} from 'lucide-react';
import type { ActiveImageGenerationJob, GeneratedImageItem } from '../lib/runtime';
import { useI18n } from '../lib/i18n';

interface Props {
  job?: ActiveImageGenerationJob | null;
  images?: GeneratedImageItem[];
  resolveUrl: (url: string) => string;
  onRegenerate?: (prompt: string) => void;
  onSaveToProject?: (img: GeneratedImageItem) => Promise<string | void>;
  workspaceRoot?: string | null;
}

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const drawDotMatrixFrame = (
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  timeSec: number,
  progressRatio: number,
) => {
  ctx.clearRect(0, 0, width, height);

  // Matte obsidian monochrome background + soft pure white ambient bloom
  const bg = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    12,
    width * 0.5,
    height * 0.5,
    Math.max(width, height) * 0.68,
  );
  bg.addColorStop(0, '#141416');
  bg.addColorStop(0.55, '#09090B');
  bg.addColorStop(1, '#030304');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Soft center ambient silver-white glow (strictly black & white)
  const glow = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    0,
    width * 0.5,
    height * 0.5,
    Math.min(width, height) * (0.34 + 0.08 * Math.sin(timeSec * 1.4)),
  );
  glow.addColorStop(0, 'rgba(255, 255, 255, 0.14)');
  glow.addColorStop(0.5, 'rgba(220, 220, 224, 0.05)');
  glow.addColorStop(1, 'rgba(5, 5, 7, 0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  const pitch = width < 320 ? 13 : 15;
  const cols = Math.floor((width - 28) / pitch);
  const rows = Math.floor((height - 28) / pitch);
  const startX = (width - (cols - 1) * pitch) / 2;
  const startY = (height - (rows - 1) * pitch) / 2;
  const cx = width / 2;
  const cy = height / 2;
  const maxDist = Math.hypot(width * 0.5, height * 0.5) || 1;

  for (let r = 0; r < rows; r++) {
    const y = startY + r * pitch;
    for (let c = 0; c < cols; c++) {
      const x = startX + c * pitch;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const normDist = dist / maxDist;

      // Vignette falloff at outer edges
      const edgeMask = Math.max(0, 1 - Math.pow(normDist * 1.08, 1.85));
      if (edgeMask <= 0.03) continue;

      // Interference radial waves + gentle sweep synchronized with progress
      const waveA = Math.sin(dist * 0.048 - timeSec * 2.9);
      const waveB = Math.cos(dx * 0.032 + dy * 0.028 - timeSec * 1.9);
      const pulse = 0.5 + 0.32 * waveA + 0.18 * waveB;
      const revealBoost = progressRatio > 0 ? 0.12 + 0.18 * Math.min(1, progressRatio) : 0.12;
      const intensity = Math.max(0.08, Math.min(1, pulse * edgeMask + revealBoost * edgeMask));

      const radius = 1.2 + intensity * 2.1;

      // Pure Monochrome Zinc -> Silver -> Crisp White
      const shade = Math.round(145 + intensity * 110);
      const alpha = (0.18 + intensity * 0.76).toFixed(3);

      ctx.beginPath();
      ctx.fillStyle = `rgba(${shade}, ${shade}, ${shade}, ${alpha})`;
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }
};

export const ImageGenerationCard: React.FC<Props> = ({
  job,
  images,
  resolveUrl,
  onRegenerate,
  onSaveToProject,
  workspaceRoot,
}) => {
  const { t } = useI18n();
  const effectiveImages = images && images.length > 0 ? images : job?.images || [];
  const isGenerating = job?.status === 'generating' && effectiveImages.length === 0;
  const isFailed = job?.status === 'failed' && effectiveImages.length === 0;

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [percent, setPercent] = useState<number>(job?.status === 'completed' ? 100 : 8);
  const percentRef = useRef<number>(percent);
  percentRef.current = percent;
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savedPathById, setSavedPathById] = useState<Record<string, string>>({});
  const [actionNote, setActionNote] = useState<string | null>(null);

  // Smoothly ease progress % from 6% toward 94% while generating
  useEffect(() => {
    if (!isGenerating) {
      if (effectiveImages.length > 0) setPercent(100);
      return;
    }
    const startMs = job?.startedAtMs || Date.now();
    const updatePct = () => {
      const elapsedSec = Math.max(0, (Date.now() - startMs) / 1000);
      // Natural asymptotic curve approaching 94% over ~18-25 seconds
      const next = Math.min(94, Math.max(6, Math.round(6 + 88 * (1 - Math.exp(-elapsedSec / 9.5)))));
      setPercent(next);
    };
    updatePct();
    const id = window.setInterval(updatePct, 250);
    return () => window.clearInterval(id);
  }, [isGenerating, job?.startedAtMs, effectiveImages.length]);

  // Animate HiDPI cobalt dot-matrix lattice continuously during generation
  useEffect(() => {
    if (!isGenerating) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    const dpr = Math.min(2, typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1);
    const width = 420;
    const height = 280;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (prefersReducedMotion()) {
      drawDotMatrixFrame(ctx, width, height, 1.2, percentRef.current / 100);
      return;
    }

    let rafId = 0;
    const t0 = performance.now();
    const render = (now: number) => {
      const sec = (now - t0) / 1000;
      if (ctx) {
        drawDotMatrixFrame(ctx, width, height, sec, percentRef.current / 100);
      }
      rafId = window.requestAnimationFrame(render);
    };
    rafId = window.requestAnimationFrame(render);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [isGenerating]);

  // Close Lightbox on Escape
  useEffect(() => {
    if (lightboxIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxIdx(null);
      } else if (e.key === 'ArrowRight' && effectiveImages.length > 1) {
        setLightboxIdx((idx) => (idx === null ? 0 : (idx + 1) % effectiveImages.length));
      } else if (e.key === 'ArrowLeft' && effectiveImages.length > 1) {
        setLightboxIdx((idx) =>
          idx === null ? 0 : (idx - 1 + effectiveImages.length) % effectiveImages.length,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxIdx, effectiveImages.length]);

  const handleDownload = async (img: GeneratedImageItem) => {
    try {
      const fullUrl = resolveUrl(img.url);
      const resp = await fetch(fullUrl);
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = img.filename || `gemini-image-${img.id}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 1000);
      setActionNote(`Downloaded ${img.filename}`);
    } catch {
      const a = document.createElement('a');
      a.href = resolveUrl(img.url);
      a.download = img.filename || 'generated.png';
      a.click();
    }
  };

  const handleCopy = async (img: GeneratedImageItem) => {
    try {
      const fullUrl = resolveUrl(img.url);
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        const resp = await fetch(fullUrl);
        const blob = await resp.blob();
        const item = new ClipboardItem({ [blob.type || 'image/png']: blob });
        await navigator.clipboard.write([item]);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(img.local_path || fullUrl);
      }
      setCopiedId(img.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === img.id ? null : cur)), 1800);
    } catch {
      try {
        await navigator.clipboard?.writeText(img.local_path || resolveUrl(img.url));
        setCopiedId(img.id);
        window.setTimeout(() => setCopiedId((cur) => (cur === img.id ? null : cur)), 1800);
      } catch {}
    }
  };

  const handleSave = async (img: GeneratedImageItem) => {
    if (!onSaveToProject) return;
    setSavingId(img.id);
    try {
      const saved = await onSaveToProject(img);
      const label = typeof saved === 'string' && saved ? saved : 'Saved';
      setSavedPathById((prev) => ({ ...prev, [img.id]: label }));
      setActionNote(`Saved to ${label}`);
    } catch (err: any) {
      setActionNote(err?.message ? `Save failed: ${err.message}` : 'Save failed');
    } finally {
      setSavingId(null);
    }
  };

  if (isGenerating && job) {
    const labelCount = job.n > 1 ? `Creating ${job.n} images` : t('image.generating');
    const stageLabel =
      percent < 30 ? 'Composing prompt' : percent < 72 ? 'Rendering details' : 'Polishing output';
    return (
      <div className="image-gen-card" data-testid="image-gen-card" role="status" aria-live="polite">
        <div className="image-gen-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <span className="image-gen-mono-dot" aria-hidden="true" />
            <span className="image-gen-title">{labelCount}</span>
            <span className="badge" style={{ fontSize: 10.5 }}>
              {job.model || 'gemini-web-image'}
            </span>
          </div>
          {job.prompt && (
            <span className="image-gen-prompt-hint" title={job.prompt}>
              {job.prompt}
            </span>
          )}
        </div>
        <div className="image-gen-stage">
          <canvas
            ref={canvasRef}
            className="image-gen-canvas"
            data-testid="image-gen-canvas"
            aria-label={labelCount}
          />
          <span className="image-gen-stage-label" data-testid="image-gen-stage-label">
            {stageLabel}
          </span>
          <div className="image-gen-pill" data-testid="image-gen-percent">
            <span className="image-gen-pill-dot" aria-hidden="true" />
            <span>{percent}%</span>
          </div>
          <div className="image-gen-progress-track" aria-hidden="true">
            <div className="image-gen-progress-fill" style={{ width: `${percent}%` }} />
          </div>
        </div>
      </div>
    );
  }

  if (isFailed && job) {
    return (
      <div className="image-gen-card image-gen-card-error" data-testid="image-gen-card">
        <div className="image-gen-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <ImageIcon size={14} color="var(--danger)" />
            <span className="image-gen-title">Image generation failed</span>
          </div>
          {onRegenerate && job.prompt && (
            <button
              type="button"
              className="pill-btn primary"
              data-testid="image-gen-retry-btn"
              onClick={() => onRegenerate(job.prompt)}
            >
              <RotateCw size={12} /> Retry
            </button>
          )}
        </div>
        <div className="image-gen-error-body">
          <div style={{ color: 'var(--danger)', fontSize: 12.5 }}>{job.error || 'Unknown error'}</div>
          {job.prompt && (
            <div style={{ color: 'var(--text-muted)', fontSize: 12, marginTop: 4 }}>
              Prompt: {job.prompt}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (effectiveImages.length === 0) return null;

  const primaryPrompt = effectiveImages[0]?.prompt || job?.prompt || '';
  const modelLabel = effectiveImages[0]?.model || job?.model || 'gemini-web-image';
  const durationLabel =
    typeof job?.durationMs === 'number' && job.durationMs > 0
      ? `${(job.durationMs / 1000).toFixed(1)}s`
      : null;

  return (
    <div className="image-gen-card image-gen-reveal" data-testid="image-gen-card">
      <div className="image-gen-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flexWrap: 'wrap' }}>
          <ImageIcon size={14} color="#f4f4f5" style={{ flexShrink: 0 }} />
          <span className="image-gen-title">
            {effectiveImages.length === 1 ? t('image.generated') : `Generated ${effectiveImages.length} images`}
          </span>
          <span className="badge" style={{ fontSize: 10.5 }}>
            {modelLabel}
          </span>
          {durationLabel && <span className="badge num-tabular">{durationLabel}</span>}
        </div>
        {onRegenerate && primaryPrompt && (
          <button
            type="button"
            className="pill-btn"
            style={{ padding: '2px 9px', fontSize: 11.5 }}
            data-testid="image-gen-regenerate-btn"
            onClick={() => onRegenerate(primaryPrompt)}
            title="Generate another variation with the same prompt"
          >
            <RotateCw size={12} /> Regenerate
          </button>
        )}
      </div>

      <div
        className={`image-gen-grid ${effectiveImages.length === 1 ? 'single' : 'multi'}`}
        data-testid="image-gen-gallery"
      >
        {effectiveImages.map((img, idx) => {
          const src = resolveUrl(img.url);
          const savedLocation = savedPathById[img.id] || img.workspace_saved_path;
          return (
            <div key={img.id || `${img.filename}_${idx}`} className="image-gen-item">
              <button
                type="button"
                className="image-gen-thumb-btn"
                onClick={() => setLightboxIdx(idx)}
                title="Click to inspect full resolution"
                data-testid={`image-gen-thumb-${idx}`}
              >
                <img
                  src={src}
                  alt={img.prompt || 'Generated image'}
                  className="image-gen-img"
                  loading="lazy"
                />
                <span className="image-gen-zoom-hint" aria-hidden="true">
                  <Maximize2 size={13} />
                </span>
              </button>
              <div className="image-gen-actions">
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => void handleDownload(img)}
                  title="Download PNG/image"
                  data-testid={`image-gen-download-${idx}`}
                >
                  <Download size={12} /> Download
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  onClick={() => void handleCopy(img)}
                  title="Copy image to clipboard"
                  data-testid={`image-gen-copy-${idx}`}
                >
                  {copiedId === img.id ? <Check size={12} /> : <Copy size={12} />}
                  {copiedId === img.id ? 'Copied' : 'Copy'}
                </button>
                {onSaveToProject && (
                  <button
                    type="button"
                    className="pill-btn"
                    disabled={savingId === img.id}
                    onClick={() => void handleSave(img)}
                    title={
                      workspaceRoot
                        ? 'Save into active project assets/'
                        : 'Save into Downloads folder'
                    }
                    data-testid={`image-gen-save-${idx}`}
                  >
                    {savedLocation ? <Check size={12} /> : <FolderPlus size={12} />}
                    {savingId === img.id
                      ? 'Saving...'
                      : savedLocation
                        ? 'Saved'
                        : workspaceRoot
                          ? 'Save to Project'
                          : 'Save to Downloads'}
                  </button>
                )}
              </div>
              {savedLocation && (
                <div className="image-gen-saved-note" title={savedLocation}>
                  Saved: <code>{savedLocation}</code>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {(primaryPrompt || actionNote) && (
        <div className="image-gen-footer">
          {primaryPrompt && <span className="image-gen-caption">{primaryPrompt}</span>}
          {actionNote && <span className="badge ok">{actionNote}</span>}
        </div>
      )}

      {lightboxIdx !== null && effectiveImages[lightboxIdx] && (
        <div
          className="image-gen-lightbox"
          data-testid="image-gen-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="Generated Image Preview"
          onClick={() => setLightboxIdx(null)}
        >
          <div className="image-gen-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <div className="image-gen-lightbox-bar">
              <span className="image-gen-caption" style={{ color: '#e5e7eb', flex: 1, minWidth: 0 }}>
                {effectiveImages[lightboxIdx].prompt}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="pill-btn"
                  data-testid="image-gen-lightbox-download"
                  onClick={() => void handleDownload(effectiveImages[lightboxIdx])}
                >
                  <Download size={13} /> Download
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  data-testid="image-gen-lightbox-copy"
                  onClick={() => void handleCopy(effectiveImages[lightboxIdx])}
                >
                  {copiedId === effectiveImages[lightboxIdx].id ? (
                    <Check size={13} />
                  ) : (
                    <Copy size={13} />
                  )}
                  {copiedId === effectiveImages[lightboxIdx].id ? 'Copied' : 'Copy'}
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Close image preview"
                  onClick={() => setLightboxIdx(null)}
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <img
              src={resolveUrl(effectiveImages[lightboxIdx].url)}
              alt={effectiveImages[lightboxIdx].prompt || 'Generated preview'}
              className="image-gen-lightbox-img"
            />
          </div>
        </div>
      )}
    </div>
  );
};
