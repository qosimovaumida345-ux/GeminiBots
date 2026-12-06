import React, { useEffect, useRef } from 'react';

export interface WinterSnowCanvasProps {
  enabled?: boolean;
}

interface CrystalFlake {
  x: number;
  y: number;
  size: number;
  vy: number;
  vx: number;
  phase: number;
  rot: number;
  rotSpeed: number;
  alpha: number;
  spriteIdx: number;
}

function drawCrystalSprite(ctx: CanvasRenderingContext2D, half: number, variant: number) {
  ctx.save();
  ctx.translate(half, half);
  ctx.lineCap = 'round';
  const r = half * 0.78;
  ctx.strokeStyle = variant % 2 === 0 ? 'rgba(96, 165, 250, 0.92)' : 'rgba(147, 197, 253, 0.96)';
  ctx.fillStyle = 'rgba(219, 234, 254, 0.96)';

  for (let i = 0; i < 6; i++) {
    ctx.save();
    ctx.rotate((i * Math.PI) / 3);
    ctx.lineWidth = Math.max(1.2, r * 0.13);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(r, 0);
    ctx.stroke();

    ctx.lineWidth = Math.max(0.95, r * 0.085);
    const branchPositions = variant === 0 ? [0.38, 0.68] : [0.48, 0.76];
    for (const pos of branchPositions) {
      const bx = r * pos;
      const bl = r * 0.25;
      ctx.beginPath();
      ctx.moveTo(bx, 0);
      ctx.lineTo(bx + bl * 0.56, -bl * 0.78);
      ctx.moveTo(bx, 0);
      ctx.lineTo(bx + bl * 0.56, bl * 0.78);
      ctx.stroke();
    }
    ctx.restore();
  }
  ctx.beginPath();
  ctx.arc(0, 0, Math.max(1.3, r * 0.16), 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export const WinterSnowCanvas: React.FC<WinterSnowCanvasProps> = ({ enabled = true }) => {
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

    const sprites: HTMLCanvasElement[] = [];
    for (let v = 0; v < 2; v++) {
      try {
        const off = document.createElement('canvas');
        off.width = 40;
        off.height = 40;
        const octx = off.getContext('2d');
        if (octx) drawCrystalSprite(octx, 20, v);
        sprites.push(off);
      } catch {}
    }

    const flakes: CrystalFlake[] = Array.from({ length: 34 }, (_, i) => ({
      x: (i * 181.7) % width,
      y: (i * 97.3) % height,
      size: 9 + (i % 4) * 2.6,
      vy: 16 + (i % 6) * 2.8,
      vx: ((i % 5) - 2) * 2.4,
      phase: i * 0.7,
      rot: (i * 0.8) % (Math.PI * 2),
      rotSpeed: (i % 2 === 0 ? 1 : -1) * (0.25 + (i % 3) * 0.12),
      alpha: 0.24 + (i % 3) * 0.09,
      spriteIdx: i % 2,
    }));

    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const drawAll = (tSec: number) => {
      if (!ctx) return;
      ctx.clearRect(0, 0, width, height);
      for (const f of flakes) {
        const sway = reduced ? 0 : Math.sin(tSec * 0.75 + f.phase) * 11;
        const sp = sprites[f.spriteIdx];
        ctx.save();
        ctx.globalAlpha = f.alpha;
        ctx.translate(f.x + sway, f.y);
        ctx.rotate(f.rot);
        if (sp) {
          ctx.drawImage(sp, -f.size * 0.5, -f.size * 0.5, f.size, f.size);
        }
        ctx.restore();
      }
    };

    if (reduced) {
      drawAll(0);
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
      for (const f of flakes) {
        f.y += f.vy * dt;
        f.x += f.vx * dt;
        f.rot += f.rotSpeed * dt;
        if (f.y > height + 12) f.y = -10;
        if (f.x < -16) f.x = width + 14;
        if (f.x > width + 16) f.x = -14;
      }
      drawAll(nowMs / 1000);
      rafId = window.requestAnimationFrame(tick);
    };

    const startIfVisible = () => {
      if (!document.hidden && !rafId) {
        prevMs = performance.now();
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const onVisibility = () => {
      if (document.hidden && rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      } else {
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
  }, [enabled]);

  if (!enabled) return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid="web-snowfall-canvas"
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        zIndex: 40,
      }}
    />
  );
};
