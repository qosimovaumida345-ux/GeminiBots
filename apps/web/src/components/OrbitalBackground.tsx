import React, { useEffect, useRef } from 'react';

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  alpha: number;
}

export const OrbitalBackground: React.FC = () => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const root = document.documentElement;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const handlePointerMove = (e: PointerEvent) => {
      root.style.setProperty('--spot-x', `${Math.round(e.clientX)}px`);
      root.style.setProperty('--spot-y', `${Math.round(e.clientY)}px`);
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: true });

    const canvas = canvasRef.current;
    if (!canvas || reducedMotion) {
      return () => {
        window.removeEventListener('pointermove', handlePointerMove);
      };
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return () => {
        window.removeEventListener('pointermove', handlePointerMove);
      };
    }

    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener('resize', resize, { passive: true });

    const count = width < 768 ? 20 : 38;
    const particles: Particle[] = Array.from({ length: count }, (_, idx) => ({
      x: ((idx * 197) % 100) * 0.01 * width,
      y: ((idx * 313) % 100) * 0.01 * height,
      vx: ((idx % 2 === 0 ? 1 : -1) * (0.12 + (idx % 5) * 0.04)),
      vy: ((idx % 3 === 0 ? -1 : 1) * (0.08 + (idx % 4) * 0.03)),
      radius: 1 + (idx % 3) * 0.55,
      alpha: 0.16 + (idx % 4) * 0.07,
    }));

    let rafId = 0;
    const draw = () => {
      ctx.clearRect(0, 0, width, height);
      for (const p of particles) {
        p.x += p.vx;
        p.y += p.vy;
        if (p.x < -10) p.x = width + 10;
        if (p.x > width + 10) p.x = -10;
        if (p.y < -10) p.y = height + 10;
        if (p.y > height + 10) p.y = -10;

        ctx.beginPath();
        ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(96, 165, 250, ${p.alpha})`;
        ctx.fill();
      }
      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('resize', resize);
    };
  }, []);

  return (
    <div className="orbital-backdrop" aria-hidden="true">
      <div className="orbital-spotlight" />
      <div className="orbital-grid" />
      <canvas ref={canvasRef} className="orbital-canvas" />
    </div>
  );
};
