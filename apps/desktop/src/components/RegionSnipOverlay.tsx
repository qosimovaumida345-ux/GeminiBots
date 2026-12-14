import React, { useEffect, useRef, useState } from 'react';
import { Camera, Loader2, RotateCcw, X } from 'lucide-react';
import { isTauriEnvironment, type CaptureRegionRect, type RuntimeApiClient } from '../lib/runtime';

export interface RegionSnipOverlayProps {
  open: boolean;
  client: RuntimeApiClient;
  onClose: () => void;
  onCaptured: (result: { name: string; data_url: string; region: CaptureRegionRect }) => void;
}

const DEFAULT_REGION: CaptureRegionRect = { x: 80, y: 80, width: 320, height: 200 };

export const RegionSnipOverlay: React.FC<RegionSnipOverlayProps> = ({
  open,
  client,
  onClose,
  onCaptured,
}) => {
  const [rect, setRect] = useState<CaptureRegionRect>(DEFAULT_REGION);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const originRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    setError('');
    setDragging(false);
    const w = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const h = typeof window !== 'undefined' ? window.innerHeight : 720;
    const rw = Math.min(360, Math.max(120, Math.round(w * 0.3)));
    const rh = Math.min(240, Math.max(90, Math.round(h * 0.3)));
    setRect({
      x: Math.max(16, Math.round((w - rw) / 2)),
      y: Math.max(16, Math.round((h - rh) / 2)),
      width: rw,
      height: rh,
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('[data-snip-toolbar="true"]')) return;
    originRef.current = { x: e.clientX, y: e.clientY };
    setDragging(true);
    setError('');
    setRect({
      x: Math.round(e.clientX),
      y: Math.round(e.clientY),
      width: 1,
      height: 1,
    });
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!dragging || !originRef.current) return;
    const ox = originRef.current.x;
    const oy = originRef.current.y;
    const nx = Math.min(ox, e.clientX);
    const ny = Math.min(oy, e.clientY);
    const nw = Math.max(1, Math.abs(e.clientX - ox));
    const nh = Math.max(1, Math.abs(e.clientY - oy));
    setRect({
      x: Math.round(nx),
      y: Math.round(ny),
      width: Math.round(nw),
      height: Math.round(nh),
    });
  };

  const handleMouseUp = () => {
    if (!dragging) return;
    setDragging(false);
    setRect((prev) => ({
      ...prev,
      width: Math.max(1, prev.width),
      height: Math.max(1, prev.height),
    }));
  };

  const handleCapture = async () => {
    const dpr =
      typeof window !== 'undefined' && window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    let originX = Math.round((window.screenX || 0) * dpr);
    let originY = Math.round((window.screenY || 0) * dpr);
    if (isTauriEnvironment()) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const pos = await getCurrentWindow().innerPosition();
        originX = pos.x;
        originY = pos.y;
      } catch {}
    }
    const cleanRect: CaptureRegionRect = {
      x: Math.round(originX + rect.x * dpr),
      y: Math.round(originY + rect.y * dpr),
      width: Math.max(1, Math.round(rect.width * dpr)),
      height: Math.max(1, Math.round(rect.height * dpr)),
    };
    setBusy(true);
    setError('');
    try {
      const res = await client.captureScreenRegion(cleanRect);
      const dataUrl = res.data_url || res.capture?.data_url || '';
      if (!dataUrl) {
        throw new Error('Empty screenshot returned from capture endpoint');
      }
      onCaptured({
        name: 'region-snip.png',
        data_url: dataUrl,
        region: cleanRect,
      });
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Screen region capture failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="region-snip-overlay"
      data-testid="region-snip-overlay"
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
    >
      <div
        className="region-snip-selection"
        data-testid="region-snip-selection"
        style={{
          left: rect.x,
          top: rect.y,
          width: Math.max(1, rect.width),
          height: Math.max(1, rect.height),
        }}
      />

      <div className="region-snip-toolbar" data-snip-toolbar="true">
        <span className="num-tabular" style={{ fontSize: 12 }}>
          Region: {rect.x}, {rect.y} · {Math.max(1, rect.width)}×{Math.max(1, rect.height)}
        </span>
        {error && (
          <span className="badge danger" role="alert">
            {error}
          </span>
        )}
        <button
          type="button"
          className="pill-btn"
          onClick={() => setRect(DEFAULT_REGION)}
          disabled={busy}
        >
          <RotateCcw size={12} /> Reset
        </button>
        <button
          type="button"
          className="pill-btn primary"
          data-testid="region-snip-capture-btn"
          disabled={busy}
          onClick={() => void handleCapture()}
        >
          {busy ? <Loader2 size={13} className="studio-spin" /> : <Camera size={13} />}
          {busy ? 'Capturing...' : 'Capture & Attach'}
        </button>
        <button type="button" className="pill-btn" onClick={onClose} disabled={busy}>
          <X size={13} /> Cancel
        </button>
      </div>
    </div>
  );
};
