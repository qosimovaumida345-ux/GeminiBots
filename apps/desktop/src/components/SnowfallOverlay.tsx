import React, { useEffect, useRef } from 'react';

export interface SnowfallOverlayProps {
  enabled?: boolean;
  subtle?: boolean;
  className?: string;
}

interface SnowflakeParticle {
  x: number;
  y: number;
  size: number;
  speedY: number;
  speedX: number;
  driftAmp: number;
  phase: number;
  rot: number;
  rotSpeed: number;
  opacity: number;
  depth: 0 | 1 | 2;
  spriteIdx: number;
}

interface FrostSparkle {
  x: number;
  y: number;
  life: number;
  maxLife: number;
  size: number;
}

const DRIFT_BUCKETS = 96;

function snowDome(
  t: number,
  center: number,
  radius: number,
  height: number,
  roundness = 0.72,
): number {
  const u = Math.abs(t - center) / radius;
  if (u >= 1) return 0;
  const c = 0.5 * (1 + Math.cos(Math.PI * u));
  return height * Math.pow(c, roundness);
}

function getBaseDriftHeight(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  // Plump, softly rounded New Year snowbanks with smooth pillow lobes & natural gaps
  const leftMain = snowDome(clamped, 0.125, 0.115, 16.5, 0.68);
  const leftInner = snowDome(clamped, 0.255, 0.08, 9.0, 0.78);
  const leftBank = leftMain > 0 || leftInner > 0 ? Math.hypot(leftMain, leftInner) : 0;

  const midPuff = snowDome(clamped, 0.615, 0.068, 8.2, 0.72);

  const rightCap = snowDome(clamped, 0.89, 0.095, 12.8, 0.66);
  const rightInner = snowDome(clamped, 0.805, 0.055, 5.8, 0.8);
  const rightBank = rightCap > 0 || rightInner > 0 ? Math.hypot(rightCap, rightInner) : 0;

  const baseSum = leftBank + midPuff + rightBank;
  if (baseSum < 0.55) return 0;
  const microWave = 1 + 0.045 * Math.sin(clamped * 32) + 0.03 * Math.cos(clamped * 50);
  return Math.max(0, baseSum * microWave);
}

function isReducedMotionActive(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (document.documentElement.getAttribute('data-reduced-motion') === 'true') return true;
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function drawDendriticCrystal(
  ctx: CanvasRenderingContext2D,
  halfSize: number,
  variant: number,
) {
  ctx.save();
  ctx.translate(halfSize, halfSize);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const r = halfSize * 0.78;

  // Soft icy halo glow
  const halo = ctx.createRadialGradient(0, 0, 0, 0, 0, halfSize * 0.95);
  halo.addColorStop(0, 'rgba(224, 242, 254, 0.36)');
  halo.addColorStop(0.55, 'rgba(186, 230, 253, 0.12)');
  halo.addColorStop(1, 'rgba(186, 230, 253, 0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(0, 0, halfSize * 0.95, 0, Math.PI * 2);
  ctx.fill();

  const armColor = variant === 2 ? 'rgba(224, 244, 255, 0.96)' : 'rgba(248, 252, 255, 0.98)';
  ctx.strokeStyle = armColor;
  ctx.fillStyle = armColor;

  if (variant >= 3) {
    // Crisp diamond + double-branch star crystal (variants 3 & 4)
    ctx.lineWidth = Math.max(1.2, r * 0.14);
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3;
      const rad = variant === 4 ? r * 0.44 : r * 0.62;
      const px = Math.cos(a) * rad;
      const py = Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.stroke();

    for (let i = 0; i < 6; i++) {
      ctx.save();
      ctx.rotate((i * Math.PI) / 3);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(r * 0.96, 0);
      if (variant === 4) {
        ctx.moveTo(r * 0.48, 0);
        ctx.lineTo(r * 0.64, -r * 0.22);
        ctx.moveTo(r * 0.48, 0);
        ctx.lineTo(r * 0.64, r * 0.22);
      }
      ctx.moveTo(r * 0.7, 0);
      ctx.lineTo(r * 0.88, -r * 0.19);
      ctx.moveTo(r * 0.7, 0);
      ctx.lineTo(r * 0.88, r * 0.19);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
    return;
  }

  // 6 symmetric dendritic fern arms
  for (let i = 0; i < 6; i++) {
    ctx.save();
    ctx.rotate((i * Math.PI) / 3);

    // Main central spine
    ctx.lineWidth = Math.max(1.3, r * 0.12);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(r, 0);
    ctx.stroke();

    // Inner + outer 60-degree side crystal branches
    ctx.lineWidth = Math.max(1.0, r * 0.085);
    const branchPairs: Array<[number, number]> =
      variant === 1
        ? [
            [0.36, 0.24],
            [0.64, 0.32],
            [0.83, 0.18],
          ]
        : [
            [0.34, 0.22],
            [0.62, 0.3],
          ];
    for (const [posFrac, lenFrac] of branchPairs) {
      const bx = r * posFrac;
      const bl = r * lenFrac;
      const dx = bl * 0.56;
      const dy = bl * 0.78;
      ctx.beginPath();
      ctx.moveTo(bx, 0);
      ctx.lineTo(bx + dx, -dy);
      ctx.moveTo(bx, 0);
      ctx.lineTo(bx + dx, dy);
      ctx.stroke();
    }

    // Fine diamond tip node on rich dendrite
    if (variant === 0) {
      ctx.beginPath();
      ctx.arc(r * 0.96, 0, Math.max(0.9, r * 0.075), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Central frost hex jewel
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3;
    const cx = Math.cos(a) * r * 0.18;
    const cy = Math.sin(a) * r * 0.18;
    if (i === 0) ctx.moveTo(cx, cy);
    else ctx.lineTo(cx, cy);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function createSnowflakeSprites(): HTMLCanvasElement[] {
  if (typeof document === 'undefined') return [];
  const sprites: HTMLCanvasElement[] = [];
  const spritePx = 48;
  for (let v = 0; v < 5; v++) {
    try {
      const off = document.createElement('canvas');
      off.width = spritePx;
      off.height = spritePx;
      const octx = off.getContext('2d');
      if (octx) {
        drawDendriticCrystal(octx, spritePx / 2, v);
      }
      sprites.push(off);
    } catch {
      // Safe fallback in headless tests
    }
  }
  return sprites;
}

function createFlakes(width: number, height: number, subtle: boolean): SnowflakeParticle[] {
  const count = subtle ? 44 : 92;
  const flakes: SnowflakeParticle[] = [];
  for (let i = 0; i < count; i++) {
    const depth = (i % 3) as 0 | 1 | 2;
    const size =
      depth === 2 ? 16 + (i % 5) * 2.1 : depth === 1 ? 11 + (i % 4) * 1.6 : 7.5 + (i % 3) * 1.2;
    const opacity = subtle
      ? depth === 2
        ? 0.48
        : depth === 1
          ? 0.34
          : 0.22
      : depth === 2
        ? 0.82
        : depth === 1
          ? 0.58
          : 0.38;
    flakes.push({
      x: (i * 197.3) % Math.max(width, 320),
      y: (i * 113.7) % Math.max(height, 240),
      size,
      speedY: depth === 2 ? 34 + (i % 6) * 3 : depth === 1 ? 22 + (i % 5) * 2 : 14 + (i % 4) * 1.5,
      speedX: ((i % 5) - 2) * 3.4,
      driftAmp: depth === 2 ? 19 : depth === 1 ? 13 : 8,
      phase: i * 0.85,
      rot: (i * 0.65) % (Math.PI * 2),
      rotSpeed: (i % 2 === 0 ? 1 : -1) * (0.28 + (i % 4) * 0.14),
      opacity,
      depth,
      spriteIdx: i % 5,
    });
  }
  return flakes;
}

function createInitialDrift(): Float32Array {
  const arr = new Float32Array(DRIFT_BUCKETS);
  for (let i = 0; i < DRIFT_BUCKETS; i++) {
    arr[i] = getBaseDriftHeight(i / (DRIFT_BUCKETS - 1));
  }
  return arr;
}

function drawIcicle(
  ctx: CanvasRenderingContext2D,
  x: number,
  topY: number,
  len: number,
  halfWidth: number,
  glintAlpha: number,
) {
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x - halfWidth * 1.45, topY - 1.2);
  ctx.quadraticCurveTo(x - halfWidth * 0.7, topY + len * 0.28, x, topY + len);
  ctx.quadraticCurveTo(x + halfWidth * 0.7, topY + len * 0.28, x + halfWidth * 1.45, topY - 1.2);
  ctx.closePath();

  const iceGrad = ctx.createLinearGradient(x - halfWidth, topY, x + halfWidth, topY + len);
  iceGrad.addColorStop(0, 'rgba(240, 249, 255, 0.94)');
  iceGrad.addColorStop(0.5, 'rgba(186, 230, 253, 0.72)');
  iceGrad.addColorStop(1, 'rgba(125, 211, 252, 0.24)');
  ctx.fillStyle = iceGrad;
  ctx.fill();

  // Crisp left specular highlight edge
  ctx.beginPath();
  ctx.moveTo(x - halfWidth * 0.55, topY);
  ctx.lineTo(x - 0.25, topY + len * 0.84);
  ctx.strokeStyle = `rgba(255, 255, 255, ${(0.55 + glintAlpha * 0.35).toFixed(2)})`;
  ctx.lineWidth = 0.85;
  ctx.stroke();
  ctx.restore();
}

function drawSnowbankSegment(
  ctx: CanvasRenderingContext2D,
  startX: number,
  usableW: number,
  topY: number,
  drift: Float32Array,
  fromIdx: number,
  toIdx: number,
  tSec: number,
) {
  const segLen = toIdx - fromIdx + 1;
  if (segLen < 3) return;
  const pts: Array<{ x: number; yTop: number; yBot: number; h: number }> = [];
  for (let i = fromIdx; i <= toIdx; i++) {
    const t = i / (DRIFT_BUCKETS - 1);
    const px = startX + t * usableW;
    const h = drift[i];
    const overhang = h > 2.2 ? Math.min(4.2, (h - 1.5) * 0.25 + 0.65 * Math.sin(t * 42)) : 0.4;
    pts.push({
      x: px,
      yTop: topY - h,
      yBot: topY + Math.max(0.2, overhang),
      h,
    });
  }

  // Soft cast shadow beneath thick overhanging belly
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].yBot);
  for (let i = 1; i < pts.length; i++) {
    const p0 = pts[i - 1];
    const p1 = pts[i];
    ctx.quadraticCurveTo(p0.x, p0.yBot + 2.8, (p0.x + p1.x) * 0.5, (p0.yBot + p1.yBot) * 0.5 + 2.6);
  }
  ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].yBot);
  for (let i = pts.length - 1; i >= 0; i--) {
    ctx.lineTo(pts[i].x, topY);
  }
  ctx.closePath();
  ctx.fillStyle = 'rgba(2, 8, 22, 0.42)';
  ctx.fill();

  // Main fluffy sculpted snow mound body
  ctx.beginPath();
  ctx.moveTo(pts[0].x, topY + 0.5);
  for (let i = 0; i < pts.length; i++) {
    if (i === 0) {
      ctx.lineTo(pts[i].x, pts[i].yTop);
    } else {
      const prev = pts[i - 1];
      const cur = pts[i];
      ctx.quadraticCurveTo(prev.x, prev.yTop, (prev.x + cur.x) * 0.5, (prev.yTop + cur.yTop) * 0.5);
    }
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x, last.yTop);
  ctx.lineTo(last.x, topY + 0.5);
  for (let i = pts.length - 1; i >= 0; i--) {
    if (i === pts.length - 1) {
      ctx.lineTo(pts[i].x, pts[i].yBot);
    } else {
      const next = pts[i + 1];
      const cur = pts[i];
      ctx.quadraticCurveTo(next.x, next.yBot, (next.x + cur.x) * 0.5, (next.yBot + cur.yBot) * 0.5);
    }
  }
  ctx.closePath();

  const snowGrad = ctx.createLinearGradient(0, topY - 19, 0, topY + 5);
  snowGrad.addColorStop(0, 'rgba(255, 255, 255, 0.99)');
  snowGrad.addColorStop(0.52, 'rgba(239, 248, 255, 0.96)');
  snowGrad.addColorStop(0.84, 'rgba(204, 234, 253, 0.92)');
  snowGrad.addColorStop(1, 'rgba(147, 197, 253, 0.78)');
  ctx.fillStyle = snowGrad;
  ctx.fill();

  // Soft powder top crest rim only (no bottom outline)
  ctx.beginPath();
  for (let i = 0; i < pts.length; i++) {
    if (i === 0) {
      ctx.moveTo(pts[i].x, pts[i].yTop);
    } else {
      const prev = pts[i - 1];
      const cur = pts[i];
      ctx.quadraticCurveTo(prev.x, prev.yTop, (prev.x + cur.x) * 0.5, (prev.yTop + cur.yTop) * 0.5);
    }
  }
  ctx.lineTo(last.x, last.yTop);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
  ctx.lineWidth = 0.9;
  ctx.stroke();

  // Subtle crystalline & champagne-gold New Year glints inside tall drifts
  const step = Math.max(4, Math.floor(pts.length / 4));
  for (let k = 2; k < pts.length - 2; k += step) {
    const p = pts[k];
    if (p.h < 4.5) continue;
    const phase = tSec * 2.2 + fromIdx + k * 1.3;
    const tw = 0.25 + 0.7 * Math.max(0, Math.sin(phase));
    const goldTint = (k + fromIdx) % 3 === 0;
    ctx.fillStyle = goldTint
      ? `rgba(253, 230, 138, ${(tw * 0.85).toFixed(2)})`
      : `rgba(255, 255, 255, ${tw.toFixed(2)})`;
    ctx.beginPath();
    ctx.arc(p.x, topY - p.h * 0.48, goldTint ? 1.25 : 1.05, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawComposerSnowDrift(
  ctx: CanvasRenderingContext2D,
  rect: DOMRect,
  drift: Float32Array,
  tSec: number,
) {
  if (rect.width < 120 || rect.height < 20) return;
  const startX = rect.left + 15;
  const usableW = Math.max(40, rect.width - 30);
  const topY = rect.top + 1;

  // Render separate contiguous snowbank mounds wherever snow >= 0.45px so gaps show natural dark bezel
  let segStart = -1;
  for (let i = 0; i < DRIFT_BUCKETS; i++) {
    const hasSnow = drift[i] >= 0.45;
    if (hasSnow && segStart === -1) {
      segStart = i;
    } else if ((!hasSnow || i === DRIFT_BUCKETS - 1) && segStart !== -1) {
      const segEnd = hasSnow && i === DRIFT_BUCKETS - 1 ? i : i - 1;
      drawSnowbankSegment(ctx, startX, usableW, topY, drift, segStart, segEnd, tSec);
      segStart = -1;
    }
  }

  // Delicate translucent mini-icicles along the thick outer left & right mounds (above textarea padding)
  const icicleSpecs: Array<{ norm: number; len: number; halfW: number }> = [
    { norm: 0.085, len: 7.5, halfW: 1.7 },
    { norm: 0.145, len: 10.5, halfW: 2.1 },
    { norm: 0.215, len: 6.5, halfW: 1.5 },
    { norm: 0.855, len: 7.2, halfW: 1.65 },
    { norm: 0.915, len: 9.2, halfW: 1.9 },
  ];
  for (let idx = 0; idx < icicleSpecs.length; idx++) {
    const sp = icicleSpecs[idx];
    const bucket = Math.min(DRIFT_BUCKETS - 1, Math.max(0, Math.round(sp.norm * (DRIFT_BUCKETS - 1))));
    if (drift[bucket] < 7.0) continue;
    const ix = startX + sp.norm * usableW;
    const anchorY = topY + Math.min(3.5, (drift[bucket] - 1.5) * 0.2);
    const glint = 0.35 + 0.65 * Math.max(0, Math.sin(tSec * 1.9 + idx * 1.4));
    drawIcicle(ctx, ix, anchorY, sp.len, sp.halfW, glint);
  }
}

function drawChatViewportFrostRim(
  ctx: CanvasRenderingContext2D,
  rect: DOMRect,
  tSec: number,
) {
  if (rect.width < 180 || rect.height < 80) return;
  const x0 = rect.left + 12;
  const w = Math.max(80, rect.width - 24);
  const topY = rect.top + 1;

  // Delicate frost glaze along the top chat border
  ctx.save();
  const topRim = ctx.createLinearGradient(0, topY, 0, topY + 14);
  topRim.addColorStop(0, 'rgba(224, 242, 254, 0.26)');
  topRim.addColorStop(1, 'rgba(186, 230, 253, 0)');
  ctx.fillStyle = topRim;
  ctx.fillRect(x0, topY, w, 14);

  // Subtle corner hanging crystal icicles framing the chat pane without blocking content
  const spacing = 38;
  const count = Math.floor(w / spacing);
  for (let i = 0; i <= count; i++) {
    const norm = i / Math.max(1, count);
    const edgeWeight = Math.max(1 - norm * 3.1, (norm - 0.68) * 3.1);
    if (edgeWeight <= 0) continue;
    const ix = x0 + (i * spacing) % w;
    const len = 5 + ((i * 7) % 6) * edgeWeight + Math.min(4, edgeWeight * 4);
    const halfW = 1.2 + ((i % 3) * 0.35);
    const glint = 0.35 + 0.65 * Math.max(0, Math.sin(tSec * 1.6 + i * 1.1));
    drawIcicle(ctx, ix, topY, len, halfW, glint);
  }
  ctx.restore();
}

export const SnowfallOverlay: React.FC<SnowfallOverlayProps> = ({
  enabled = true,
  subtle = false,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) return;

    let width = Math.max(window.innerWidth || 1280, 320);
    let height = Math.max(window.innerHeight || 720, 240);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const resize = () => {
      width = Math.max(window.innerWidth || 1280, 320);
      height = Math.max(window.innerHeight || 720, 240);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();

    const sprites = createSnowflakeSprites();
    const flakes = createFlakes(width, height, subtle);
    const drift = createInitialDrift();
    const sparkles: FrostSparkle[] = [];
    let cachedComposerRect: DOMRect | null = null;
    let cachedChatRect: DOMRect | null = null;
    let lastRectQueryMs = 0;

    const refreshOverlayRects = (nowMs: number) => {
      if (nowMs - lastRectQueryMs < 240) {
        return { compRect: cachedComposerRect, chatRect: cachedChatRect };
      }
      lastRectQueryMs = nowMs;
      const el = document.querySelector('.composer-shell');
      if (!el) {
        cachedComposerRect = null;
      } else {
        const r = el.getBoundingClientRect();
        cachedComposerRect =
          r.width > 80 && r.bottom > 0 && r.top < height ? r : null;
      }
      const chatEl = document.querySelector('.messages-viewport-wrap');
      if (!chatEl) {
        cachedChatRect = null;
      } else {
        const cr = chatEl.getBoundingClientRect();
        cachedChatRect =
          cr.width > 120 && cr.bottom > 0 && cr.top < height ? cr : null;
      }
      return { compRect: cachedComposerRect, chatRect: cachedChatRect };
    };

    const drawParticle = (
      targetCtx: CanvasRenderingContext2D,
      f: SnowflakeParticle,
      renderX: number,
    ) => {
      const sprite = sprites[f.spriteIdx];
      targetCtx.save();
      targetCtx.globalAlpha = f.opacity;
      targetCtx.translate(renderX, f.y);
      targetCtx.rotate(f.rot);
      if (sprite) {
        targetCtx.drawImage(sprite, -f.size * 0.5, -f.size * 0.5, f.size, f.size);
      } else {
        targetCtx.fillStyle = '#f8fcff';
        targetCtx.beginPath();
        targetCtx.arc(0, 0, f.size * 0.25, 0, Math.PI * 2);
        targetCtx.fill();
      }
      targetCtx.restore();
    };

    const renderStatic = () => {
      if (!ctx) return;
      ctx.clearRect(0, 0, width, height);
      const { compRect, chatRect } = refreshOverlayRects(performance.now());
      if (chatRect && !subtle) {
        drawChatViewportFrostRim(ctx, chatRect, 0);
      }
      if (compRect && !subtle) {
        drawComposerSnowDrift(ctx, compRect, drift, 0);
      }
      for (const f of flakes) {
        drawParticle(ctx, f, f.x);
      }
    };

    if (isReducedMotionActive()) {
      renderStatic();
      return;
    }

    let rafId = 0;
    let prevMs = performance.now();

    const tick = (nowMs: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.004, (nowMs - prevMs) / 1000));
      prevMs = nowMs;
      const tSec = nowMs / 1000;
      const { compRect, chatRect } = !subtle
        ? refreshOverlayRects(nowMs)
        : { compRect: null, chatRect: null };
      const windGust = Math.sin(tSec * 0.32) * 14 + Math.cos(tSec * 0.71) * 6;

      // Gentle equilibrium settle/sublimate preserving asymmetrical multi-mound silhouette
      for (let i = 0; i < DRIFT_BUCKETS; i++) {
        const base = getBaseDriftHeight(i / (DRIFT_BUCKETS - 1));
        drift[i] += (base - drift[i]) * dt * 0.06;
      }

      if (ctx) {
        ctx.clearRect(0, 0, width, height);

        if (chatRect) {
          drawChatViewportFrostRim(ctx, chatRect, tSec);
          if (sparkles.length < 28 && Math.random() < dt * 9) {
            const onLeft = Math.random() < 0.5;
            const sx = onLeft
              ? chatRect.left + 8 + Math.random() * 64
              : chatRect.right - 8 - Math.random() * 64;
            const sy = chatRect.top + 10 + Math.random() * Math.max(40, chatRect.height - 20);
            sparkles.push({
              x: sx,
              y: sy,
              life: 0,
              maxLife: 0.75,
              size: 1.9,
            });
          }
        }

        if (compRect) {
          drawComposerSnowDrift(ctx, compRect, drift, tSec);
        }

        for (const f of flakes) {
          f.y += f.speedY * dt;
          f.x += (f.speedX + windGust * (0.25 + f.depth * 0.25)) * dt;
          f.rot += f.rotSpeed * dt;

          const sway = Math.sin(tSec * (0.7 + f.depth * 0.22) + f.phase) * f.driftAmp;
          const renderX = f.x + sway;

          // Deposit flake onto chat composer snowdrift if it lands on a snowbank crest
          if (
            compRect &&
            f.depth >= 1 &&
            renderX >= compRect.left + 15 &&
            renderX <= compRect.right - 15 &&
            f.y >= compRect.top - 10 &&
            f.y <= compRect.top + 5
          ) {
            const norm = (renderX - (compRect.left + 15)) / Math.max(40, compRect.width - 30);
            const centerIdx = Math.min(
              DRIFT_BUCKETS - 1,
              Math.max(0, Math.round(norm * (DRIFT_BUCKETS - 1))),
            );
            for (let k = -2; k <= 2; k++) {
              const idx = centerIdx + k;
              if (idx >= 0 && idx < DRIFT_BUCKETS) {
                const base = getBaseDriftHeight(idx / (DRIFT_BUCKETS - 1));
                const weight = Math.exp(-(k * k) * 0.55) * (f.depth === 2 ? 0.55 : 0.35);
                drift[idx] = Math.min(base + 5.0, drift[idx] + weight);
              }
            }
            if (sparkles.length < 24) {
              sparkles.push({
                x: renderX,
                y: compRect.top - drift[centerIdx] * 0.7,
                life: 0,
                maxLife: 0.45,
                size: 2.2,
              });
            }
            f.y = -14;
            f.x = ((f.x + 137) % width + width) % width;
            continue;
          }

          if (f.y > height + 16) {
            f.y = -14;
            f.x = ((f.x + 97) % width + width) % width;
          }
          if (f.x < -22) f.x = width + 18;
          if (f.x > width + 22) f.x = -18;

          drawParticle(ctx, f, renderX);
        }

        // Brief icy settle sparkles along composer drift
        for (let s = sparkles.length - 1; s >= 0; s--) {
          const sp = sparkles[s];
          sp.life += dt;
          if (sp.life >= sp.maxLife) {
            sparkles.splice(s, 1);
            continue;
          }
          const alpha = (1 - sp.life / sp.maxLife) * 0.85;
          ctx.fillStyle = `rgba(224, 242, 254, ${alpha.toFixed(2)})`;
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, sp.size * (1 - sp.life / sp.maxLife), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const startIfVisible = () => {
      if (document.hidden || rafId) return;
      prevMs = performance.now();
      rafId = window.requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      if (document.hidden && rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      } else if (!document.hidden && !isReducedMotionActive()) {
        startIfVisible();
      }
    };

    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', onVisibility);
    startIfVisible();

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, subtle]);

  if (!enabled) return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid="snowfall-overlay-canvas"
      aria-hidden="true"
      className={`snowfall-overlay-canvas ${className}`.trim()}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        zIndex: 45,
      }}
    />
  );
};
