import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  Crosshair,
  Film,
  RefreshCw,
  X,
  ZoomIn,
} from 'lucide-react';
import type { ActionFrameItem, RunEvent, RuntimeApiClient } from '../lib/runtime';

export interface FilmstripFrameView {
  artifact_id: string;
  index: number;
  label: string;
  timestamp: string;
  x?: number | null;
  y?: number | null;
  url?: string | null;
  size_bytes?: number;
}

export interface ActionFilmstripDrawerProps {
  client: RuntimeApiClient;
  runId: string | null;
  open: boolean;
  onClose: () => void;
  liveEvents?: RunEvent[];
}

function formatTimeShort(ts?: string): string {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  return d.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function mergeFilmstripFrames(
  apiFrames: ActionFrameItem[],
  liveEvents: RunEvent[] = [],
): FilmstripFrameView[] {
  const byId = new Map<string, FilmstripFrameView>();
  const orderedIds: string[] = [];

  for (const f of apiFrames) {
    if (!f.artifact_id) continue;
    byId.set(f.artifact_id, {
      artifact_id: f.artifact_id,
      index: orderedIds.length + 1,
      label: f.label || 'action_frame',
      timestamp: f.timestamp || '',
      size_bytes: f.size_bytes,
    });
    orderedIds.push(f.artifact_id);
  }

  for (const ev of liveEvents) {
    const rawPayload = (ev.payload || {}) as Record<string, any>;
    const nested =
      rawPayload.frame && typeof rawPayload.frame === 'object'
        ? (rawPayload.frame as Record<string, any>)
        : null;
    const payload: Record<string, any> = nested ? { ...rawPayload, ...nested } : rawPayload;
    const aid =
      ev.kind === 'action_frame'
        ? ev.artifact_id || (typeof payload.artifact_id === 'string' ? payload.artifact_id : null)
        : ev.kind === 'computer_updated'
          ? (typeof payload.frame_artifact_id === 'string' ? payload.frame_artifact_id : ev.artifact_id)
          : null;
    if (!aid) continue;

    const x =
      typeof payload.x === 'number'
        ? payload.x
        : typeof payload.screen_cursor_x === 'number'
          ? payload.screen_cursor_x
          : null;
    const y =
      typeof payload.y === 'number'
        ? payload.y
        : typeof payload.screen_cursor_y === 'number'
          ? payload.screen_cursor_y
          : null;
    const url = typeof payload.url === 'string' && payload.url.trim() ? payload.url : null;
    const label =
      typeof payload.label === 'string' && payload.label.trim()
        ? payload.label
        : ev.summary || 'action_frame';
    const timestamp =
      typeof payload.timestamp === 'string' && payload.timestamp.trim()
        ? payload.timestamp
        : ev.timestamp;

    const existing = byId.get(aid);
    if (existing) {
      if (x !== null) existing.x = x;
      if (y !== null) existing.y = y;
      if (url) existing.url = url;
      if (!existing.label && label) existing.label = label;
    } else {
      byId.set(aid, {
        artifact_id: aid,
        index: orderedIds.length + 1,
        label,
        timestamp,
        x,
        y,
        url,
      });
      orderedIds.push(aid);
    }
  }

  return orderedIds.map((id, idx) => ({
    ...byId.get(id)!,
    index: idx + 1,
  }));
}

export const ActionFilmstripDrawer: React.FC<ActionFilmstripDrawerProps> = ({
  client,
  runId,
  open,
  onClose,
  liveEvents = [],
}) => {
  const [apiFrames, setApiFrames] = useState<ActionFrameItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [zoomedIdx, setZoomedIdx] = useState<number | null>(null);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});

  const loadFilmstrip = useCallback(async () => {
    if (!runId) {
      setApiFrames([]);
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await client.getRunFilmstrip(runId);
      setApiFrames(res.frames || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load action filmstrip');
    } finally {
      setLoading(false);
    }
  }, [client, runId]);

  useEffect(() => {
    setZoomedIdx(null);
    setFailedImages({});
    setErrorMsg('');
    if (!runId) {
      setApiFrames([]);
    }
  }, [runId]);

  useEffect(() => {
    if (!open) return;
    void loadFilmstrip();
  }, [open, loadFilmstrip]);

  const frames = useMemo(
    () => mergeFilmstripFrames(apiFrames, liveEvents),
    [apiFrames, liveEvents],
  );

  useEffect(() => {
    if (zoomedIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setZoomedIdx(null);
      } else if (e.key === 'ArrowLeft') {
        setZoomedIdx((cur) => (cur !== null && cur > 0 ? cur - 1 : cur));
      } else if (e.key === 'ArrowRight') {
        setZoomedIdx((cur) =>
          cur !== null && cur < frames.length - 1 ? cur + 1 : cur,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoomedIdx, frames.length]);

  if (!open) return null;

  const zoomedFrame =
    zoomedIdx !== null && zoomedIdx >= 0 && zoomedIdx < frames.length
      ? frames[zoomedIdx]
      : null;

  return (
    <section
      data-testid="action-filmstrip-drawer"
      aria-label="Action Filmstrip"
      style={{
        display: 'grid',
        gap: 8,
        padding: '10px 12px',
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 12,
        minWidth: 0,
      }}
    >
      {/* Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Film size={14} color="var(--accent-blue)" />
          <strong style={{ fontSize: 12.5 }}>Action Filmstrip</strong>
          <span className="badge num-tabular" data-testid="filmstrip-count-badge">
            {frames.length} frame{frames.length === 1 ? '' : 's'}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 25, padding: '0 8px', fontSize: 11.5 }}
            data-testid="filmstrip-refresh-btn"
            disabled={loading || !runId}
            onClick={() => void loadFilmstrip()}
            title="Refresh filmstrip frames"
          >
            <RefreshCw size={11} className={loading ? 'studio-spin' : ''} /> Refresh
          </button>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 25, padding: '0 7px' }}
            data-testid="filmstrip-close-btn"
            aria-label="Close action filmstrip"
            onClick={onClose}
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {errorMsg && (
        <div style={{ fontSize: 12, color: 'var(--danger)' }}>{errorMsg}</div>
      )}

      {/* Bounded Scrollable Filmstrip */}
      {frames.length === 0 ? (
        <div
          data-testid="filmstrip-empty"
          style={{
            padding: '14px 12px',
            borderRadius: 9,
            background: 'var(--chrome)',
            border: '1px dashed var(--border)',
            color: 'var(--text-muted)',
            fontSize: 12,
            textAlign: 'center',
          }}
        >
          {loading
            ? 'Loading action frames...'
            : 'No step screenshots captured for this run yet. Browser & computer-use steps appear here.'}
        </div>
      ) : (
        <div
          data-testid="filmstrip-scroll-strip"
          style={{
            display: 'flex',
            gap: 10,
            overflowX: 'auto',
            overflowY: 'hidden',
            maxHeight: 220,
            paddingBottom: 4,
          }}
        >
          {frames.map((frame, idx) => {
            const imgUrl = client.getArtifactRawUrl(frame.artifact_id);
            const broken = Boolean(failedImages[frame.artifact_id]);
            return (
              <button
                key={frame.artifact_id}
                type="button"
                data-testid={`filmstrip-frame-${frame.index}`}
                onClick={() => setZoomedIdx(idx)}
                style={{
                  flex: '0 0 184px',
                  display: 'grid',
                  gap: 5,
                  padding: 6,
                  borderRadius: 10,
                  border: '1px solid var(--border)',
                  background: 'var(--chrome)',
                  color: 'var(--text)',
                  textAlign: 'left',
                  cursor: 'pointer',
                }}
              >
                <div
                  style={{
                    position: 'relative',
                    width: '100%',
                    height: 100,
                    borderRadius: 7,
                    overflow: 'hidden',
                    background: 'var(--surface-elevated)',
                    border: '1px solid var(--border)',
                    display: 'grid',
                    placeItems: 'center',
                  }}
                >
                  {!broken ? (
                    <img
                      src={imgUrl}
                      alt={`Step ${frame.index}: ${frame.label}`}
                      loading="lazy"
                      onError={() =>
                        setFailedImages((prev) => ({
                          ...prev,
                          [frame.artifact_id]: true,
                        }))
                      }
                      style={{
                        width: '100%',
                        height: '100%',
                        objectFit: 'cover',
                        display: 'block',
                      }}
                    />
                  ) : (
                    <span style={{ fontSize: 11, color: 'var(--text-subtle)' }}>
                      Preview unavailable
                    </span>
                  )}
                  <span
                    className="badge num-tabular"
                    style={{
                      position: 'absolute',
                      top: 4,
                      left: 4,
                      background: 'rgba(17, 17, 18, 0.85)',
                      color: '#f2f2f4',
                      fontSize: 10.5,
                      padding: '1px 6px',
                    }}
                  >
                    #{frame.index}
                  </span>
                  <span
                    style={{
                      position: 'absolute',
                      bottom: 4,
                      right: 4,
                      background: 'rgba(17, 17, 18, 0.78)',
                      borderRadius: 5,
                      padding: 3,
                      display: 'inline-flex',
                    }}
                  >
                    <ZoomIn size={11} color="#f2f2f4" />
                  </span>
                </div>

                <div
                  style={{
                    fontSize: 11.5,
                    fontWeight: 500,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={frame.label}
                >
                  {frame.label}
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 4,
                    fontSize: 10.5,
                    color: 'var(--text-muted)',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                    <Clock size={10} />
                    <span className="num-tabular">{formatTimeShort(frame.timestamp)}</span>
                  </span>
                  {frame.x != null && frame.y != null && (
                    <span
                      className="num-tabular"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 2,
                        fontFamily: 'var(--font-mono)',
                        color: 'var(--accent-blue)',
                      }}
                    >
                      <Crosshair size={10} />
                      {Math.round(frame.x)},{Math.round(frame.y)}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Click-to-Zoom Modal */}
      {zoomedFrame && (
        <div
          className="modal-backdrop"
          data-testid="filmstrip-zoom-modal"
          role="dialog"
          aria-modal="true"
          aria-label={`Step ${zoomedFrame.index} Screenshot`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setZoomedIdx(null);
          }}
        >
          <div
            className="modal-dialog"
            style={{ maxWidth: 880, display: 'grid', gap: 12 }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className="badge blue num-tabular">Step #{zoomedFrame.index}</span>
                <strong style={{ fontSize: 13.5 }}>{zoomedFrame.label}</strong>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 28, padding: '0 8px' }}
                  data-testid="filmstrip-zoom-prev"
                  disabled={zoomedIdx === 0}
                  onClick={() => setZoomedIdx((i) => (i !== null && i > 0 ? i - 1 : i))}
                  aria-label="Previous step"
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 28, padding: '0 8px' }}
                  data-testid="filmstrip-zoom-next"
                  disabled={zoomedIdx === frames.length - 1}
                  onClick={() =>
                    setZoomedIdx((i) =>
                      i !== null && i < frames.length - 1 ? i + 1 : i,
                    )
                  }
                  aria-label="Next step"
                >
                  <ChevronRight size={14} />
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 28, padding: '0 8px' }}
                  data-testid="filmstrip-zoom-close"
                  onClick={() => setZoomedIdx(null)}
                  aria-label="Close zoom viewer"
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            <div
              style={{
                borderRadius: 10,
                border: '1px solid var(--border)',
                background: 'var(--chrome)',
                overflow: 'hidden',
                display: 'grid',
                placeItems: 'center',
                maxHeight: '64vh',
              }}
            >
              {!failedImages[zoomedFrame.artifact_id] ? (
                <img
                  src={client.getArtifactRawUrl(zoomedFrame.artifact_id)}
                  alt={`Step ${zoomedFrame.index}: ${zoomedFrame.label}`}
                  onError={() =>
                    setFailedImages((prev) => ({
                      ...prev,
                      [zoomedFrame.artifact_id]: true,
                    }))
                  }
                  style={{
                    maxWidth: '100%',
                    maxHeight: '64vh',
                    objectFit: 'contain',
                    display: 'block',
                  }}
                />
              ) : (
                <div style={{ padding: 28, fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Screenshot preview unavailable for step #{zoomedFrame.index}.
                </div>
              )}
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
                fontSize: 12,
                color: 'var(--text-muted)',
              }}
            >
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <span className="num-tabular">{zoomedFrame.timestamp}</span>
                {zoomedFrame.x != null && zoomedFrame.y != null && (
                  <span className="badge num-tabular">
                    Coords: ({Math.round(zoomedFrame.x)}, {Math.round(zoomedFrame.y)})
                  </span>
                )}
              </div>
              {zoomedFrame.url && (
                <span
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 11.5,
                    maxWidth: 420,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {zoomedFrame.url}
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
