import React, { useEffect, useRef } from 'react';

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  alpha: number;
  color: string;
}

const LIGHT_SPECTRUM = [
  '50, 121, 249',  // Blue
  '26, 115, 232',  // Deep Blue
  '52, 168, 83',   // Emerald
  '251, 188, 5',   // Amber
  '234, 67, 53',   // Coral
  '18, 19, 23',    // Graphite ink
];

const DARK_STARFIELD = [
  '255, 255, 255',
  '210, 227, 252',
  '138, 180, 248',
  '232, 240, 254',
];

/**
 * Antigravity-style morphing particle field rendered inside the light hero or dark CTA card.
 */
export const OrbitalBackground: React.FC<{ variant?: 'light' | 'starfield' }> = ({
  variant = 'light',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const host = canvas.parentElement;
    let width = host?.clientWidth || window.innerWidth;
    let height = host?.clientHeight || 620;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      width = host?.clientWidth || window.innerWidth;
      height = host?.clientHeight || 620;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener('resize', resize, { passive: true });

    const palette = variant === 'starfield' ? DARK_STARFIELD : LIGHT_SPECTRUM;
    const count = width < 768 ? 28 : variant === 'starfield' ? 54 : 46;
    const pointer = { x: -9999, y: -9999 };

    const handlePointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointer.x = e.clientX - rect.left;
      pointer.y = e.clientY - rect.top;
    };
    const handlePointerLeave = () => {
      pointer.x = -9999;
      pointer.y = -9999;
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('pointerleave', handlePointerLeave, { passive: true });

    const particles: Particle[] = Array.from({ length: count }, (_, idx) => ({
      x: ((idx * 197 + 31) % 100) * 0.01 * width,
      y: ((idx * 313 + 17) % 100) * 0.01 * height,
      vx: (idx % 2 === 0 ? 1 : -1) * (0.14 + (idx % 5) * 0.05),
      vy: (idx % 3 === 0 ? -1 : 1) * (0.1 + (idx % 4) * 0.04),
      radius: variant === 'starfield' ? 0.9 + (idx % 3) * 0.55 : 1.2 + (idx % 4) * 0.55,
      alpha: variant === 'starfield' ? 0.24 + (idx % 4) * 0.14 : 0.16 + (idx % 4) * 0.08,
      color: palette[idx % palette.length],
    }));

    const renderFrame = (animate: boolean) => {
      ctx.clearRect(0, 0, width, height);
      for (const p of particles) {
        if (animate) {
          const dx = p.x - pointer.x;
          const dy = p.y - pointer.y;
          const distSq = dx * dx + dy * dy;
          if (distSq > 1 && distSq < 18000) {
            const dist = Math.sqrt(distSq);
            const push = ((134 - dist) / 134) * 0.45;
            p.x += (dx / dist) * push;
            p.y += (dy / dist) * push;
          }
          p.x += p.vx;
          p.y += p.vy;
          if (p.x < -12) p.x = width + 12;
          if (p.x > width + 12) p.x = -12;
          if (p.y < -12) p.y = height + 12;
          if (p.y > height + 12) p.y = -12;
        }

        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${p.color}, ${p.alpha})`;
        ctx.fill();
      }
    };

    if (reducedMotion) {
      renderFrame(false);
      return () => {
        window.removeEventListener('resize', resize);
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerleave', handlePointerLeave);
      };
    }

    let rafId = 0;
    const loop = () => {
      renderFrame(true);
      rafId = window.requestAnimationFrame(loop);
    };
    rafId = window.requestAnimationFrame(loop);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerleave', handlePointerLeave);
    };
  }, [variant]);

  return (
    <canvas
      ref={canvasRef}
      className={variant === 'starfield' ? 'starfield-canvas' : 'morphing-particles-canvas'}
      aria-hidden="true"
    />
  );
};
