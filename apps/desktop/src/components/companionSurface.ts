import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen as tauriListen } from '@tauri-apps/api/event';
import { isTauriEnvironment } from '../lib/runtime';
import type { CharacterSettings } from './CharacterStudio';

type Rect = [number, number, number, number];
const masks = new WeakMap<HTMLCanvasElement, Rect[]>();

// Read just a thumbnail of our own transparent canvas after drawing it.
// No desktop or other window pixels are captured.
export function updateMask(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const w = ctx.canvas.width, h = ctx.canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(canvas, 0, 0, w, h);
  const pixels = ctx.getImageData(0, 0, w, h).data;
  const rows: Rect[] = [];
  for (let y = 0; y < h; y++) {
    let left = w, right = -1;
    for (let x = 0; x < w; x++) if (pixels[(y * w + x) * 4 + 3] > 20) {
      left = Math.min(left, x);
      right = x;
    }
    if (right >= left) rows.push([(left - 1) / w, (y - 1) / h, (right + 2) / w, (y + 2) / h]);
  }
  if (rows.length) masks.set(canvas, rows);
}

export function computeSeatMetrics(
  canvas: HTMLCanvasElement | null,
  seatRatio: number,
  dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1,
): { anchor: number; headroom: number } {
  if (!canvas) {
    return { anchor: 0, headroom: 0 };
  }
  const r = canvas.getBoundingClientRect();
  const ratio = Math.max(0.4, Math.min(0.95, seatRatio));
  const anchor = Math.round(dpr * (r.y + r.height * ratio));
  const mask = masks.get(canvas);
  const rawHeadTop = mask && mask.length > 0
    ? mask.reduce((min, row) => Math.min(min, row[1]), 0.102)
    : 0.102;
  // Clamp to visible head zone so headroom excludes the invisible speech-bubble pad.
  const headTopFrac = Math.max(0.06, Math.min(0.28, rawHeadTop));
  const headroom = Math.max(24, Math.round(dpr * (r.height * (ratio - headTopFrac))));
  return { anchor, headroom };
}

export function useCompanionSurface(
  active: boolean,
  config: CharacterSettings,
  dragging: boolean,
  idle: boolean,
  visible = true,
  seatRatio = 0.758,
) {
  const [state, set] = useState<{
    hidden: boolean;
    seated: boolean;
    walking: boolean;
    walkDir: -1 | 0 | 1;
  }>({ hidden: false, seated: false, walking: false, walkDir: 0 });

  // Store changing inputs in refs so effect cleanup never wipes hit rects mid-drag or on hover.
  const configRef = useRef(config);
  configRef.current = config;
  const draggingRef = useRef(dragging);
  draggingRef.current = dragging;
  const idleRef = useRef(idle);
  idleRef.current = idle;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const seatRatioRef = useRef(seatRatio);
  seatRatioRef.current = seatRatio;
  const lastWalkRef = useRef(680);

  useEffect(() => {
    if (!active || !visible || !isTauriEnvironment()) {
      set(old => (!old.hidden && !old.seated && !old.walking && old.walkDir === 0
        ? old
        : { hidden: false, seated: false, walking: false, walkDir: 0 }));
      return;
    }

    let disposed = false;
    let timer = 0;
    let signature = '';
    let hidden = false;
    let seated = false;
    let last = performance.now();
    let unlisten: (() => void) | undefined;

    void tauriListen<{ seated?: boolean; hidden?: boolean }>('pet-surface-event', ({ payload }) => {
      if (disposed || !payload) return;
      const nextSeated = Boolean(payload.seated);
      const nextHidden = Boolean(payload.hidden);
      seated = nextSeated;
      hidden = nextHidden;
      set(old => old.seated === nextSeated && old.hidden === nextHidden
        ? old
        : { ...old, seated: nextSeated, hidden: nextHidden });
    }).then(fn => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => undefined);

    const loop = async () => {
      if (disposed || !visibleRef.current) return;
      const stage = document.querySelector<HTMLElement>('.pet-stage');
      if (!stage) {
        timer = window.setTimeout(loop, 180);
        return;
      }
      const cfg = configRef.current;
      const isDragging = draggingRef.current;
      const isIdle = idleRef.current;
      const d = devicePixelRatio;
      const regions: Rect[] = [];
      const canvas = stage.querySelector('canvas');
      const mask = canvas && masks.get(canvas);
      const add = (r: DOMRect, [x, y, x2, y2]: Rect = [0, 0, 1, 1]) => {
        regions.push([
          Math.floor((r.x + x * r.width) * d),
          Math.floor((r.y + y * r.height) * d),
          Math.ceil((r.x + x2 * r.width) * d),
          Math.ceil((r.y + y2 * r.height) * d),
        ]);
      };

      const { anchor, headroom } = computeSeatMetrics(canvas, seatRatioRef.current, d);
      if (canvas && mask) {
        const r = canvas.getBoundingClientRect();
        if (canvas.dataset.orbiting === 'true') add(r);
        else mask.forEach(row => add(r, row));
      } else {
        const body = stage.querySelector('.pet-character-wrap');
        if (body) add(body.getBoundingClientRect());
      }
      stage.querySelectorAll<HTMLElement>(':scope > :not(.pet-character-wrap)').forEach(el => {
        const style = getComputedStyle(el);
        if (
          el.offsetWidth &&
          style.visibility !== 'hidden' &&
          style.pointerEvents !== 'none' &&
          style.opacity !== '0'
        ) {
          add(el.getBoundingClientRect());
        }
      });
      if (hidden) regions.splice(0, regions.length, [0, 0, 0, 0]);
      const key = isDragging ? signature : JSON.stringify(regions);

      const now = performance.now();
      const walking = cfg.position === 'taskbar' && isIdle && cfg.movement && !isDragging && !hidden &&
        !matchMedia('(prefers-reduced-motion: reduce)').matches &&
        document.documentElement.dataset.reducedMotion !== 'true';
      const prevPhase = Number(stage.dataset.walk || Math.PI / 2);
      const phase = prevPhase + (walking ? Math.min(now - last, 250) / 11500 : 0);
      stage.dataset.walk = String(phase);
      last = now;
      const walkPos = cfg.position === 'window'
        ? lastWalkRef.current
        : Math.round(500 + 410 * Math.cos(phase));
      const walkDir: -1 | 0 | 1 = !walking
        ? 0
        : Math.sin(phase) < 0 ? 1 : -1;

      try {
        const [winVisible, full, sit] = await invoke<[boolean, boolean, boolean]>('companion_surface', {
          placement: isDragging ? 'free' : cfg.position,
          anchor,
          headroom,
          hideFull: cfg.fullscreen,
          walk: walkPos,
          // Never send empty/stale regions while dragging.
          regions: isDragging || key === signature ? null : regions,
        });
        if (disposed) return;
        if (!isDragging) signature = key;
        hidden = full || !winVisible;
        seated = sit;
        if (sit) lastWalkRef.current = walkPos;
        set(old =>
          old.hidden === hidden && old.seated === seated && old.walking === walking && old.walkDir === walkDir
            ? old
            : { hidden, seated, walking, walkDir },
        );
      } catch {
        if (disposed) return;
        signature = '';
      }
      timer = window.setTimeout(loop, hidden ? 500 : walking ? 65 : seated ? 180 : 200);
    };

    void loop();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      unlisten?.();
      // Only clear hit rects when switching away from AUTO mode / unmounting, never when hidden.
      if (!visibleRef.current) return;
      void invoke('companion_surface', {
        placement: 'free',
        walk: 0,
        anchor: 0,
        headroom: 0,
        regions: [],
        hideFull: false,
      }).catch(() => undefined);
    };
  }, [active, visible]);

  return state;
}
