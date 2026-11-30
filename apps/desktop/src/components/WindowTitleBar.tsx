import React, { useEffect, useState } from 'react';
import { Bot, Copy, Minus, Square, X } from 'lucide-react';

export const WindowTitleBar: React.FC<{
  subtitle?: string;
  petVisible?: boolean;
  onTogglePet?: () => void;
}> = ({ subtitle, petVisible, onTogglePet }) => {
  const isTauri = typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isTauri) return;
    let disposed = false;
    (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        const isMax = await win.isMaximized();
        if (!disposed) setMaximized(isMax);
        const unlisten = await win.onResized(async () => {
          try {
            const m = await win.isMaximized();
            if (!disposed) setMaximized(m);
          } catch {}
        });
        return () => unlisten();
      } catch {}
    })();
    return () => {
      disposed = true;
    };
  }, [isTauri]);

  const handleMin = async () => {
    if (!isTauri) return;
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().minimize();
    } catch {}
  };

  const handleToggleMax = async () => {
    if (!isTauri) return;
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();
      await win.toggleMaximize();
      setMaximized(await win.isMaximized());
    } catch {}
  };

  const handleClose = async () => {
    if (!isTauri) return;
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().close();
    } catch {}
  };

  if (!isTauri) return null;

  return (
    <div className="window-titlebar" data-tauri-drag-region>
      <div className="window-titlebar-left" data-tauri-drag-region>
        <img src="/brand/gemini-bots-logo.png" alt="" style={{ width: 16, height: 16, borderRadius: 4 }} />
        <span style={{ fontWeight: 600, fontSize: 12, color: 'var(--text)' }} data-tauri-drag-region>
          Gemini Bots
        </span>
        {subtitle && (
          <span className="privacy-sensitive" style={{ fontSize: 11.5, color: 'var(--text-subtle)' }} data-tauri-drag-region>
            &middot; {subtitle}
          </span>
        )}
      </div>
      <div className="window-titlebar-controls">
        {onTogglePet && (
          <button
            type="button"
            className={`win-btn ${petVisible ? 'active' : ''}`}
            aria-label="Toggle Desktop Pet Companion"
            title="Pop out / hide animated Desktop Pet"
            onClick={onTogglePet}
            data-testid="titlebar-pet-btn"
          >
            <Bot size={13} />
          </button>
        )}
        <button type="button" className="win-btn" aria-label="Minimize" onClick={handleMin}>
          <Minus size={13} />
        </button>
        <button type="button" className="win-btn" aria-label="Maximize or restore" onClick={handleToggleMax}>
          {maximized ? <Copy size={11} /> : <Square size={11} />}
        </button>
        <button type="button" className="win-btn win-close" aria-label="Close" onClick={handleClose}>
          <X size={13} />
        </button>
      </div>
    </div>
  );
};
