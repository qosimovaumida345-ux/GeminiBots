import React, { useState } from 'react';
import { Folder, FolderOpen, X } from 'lucide-react';

interface Props {
  currentRoot: string | null;
  recentWorkspaces: { id?: string; name?: string; root_path: string }[];
  onSelectPath: (path: string) => Promise<void>;
  onClose: () => void;
}

export const ProjectFolderModal: React.FC<Props> = ({
  currentRoot,
  recentWorkspaces,
  onSelectPath,
  onClose,
}) => {
  const [pathInput, setPathInput] = useState(currentRoot || '');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const submitPath = async (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      setErrorMsg('Please enter or browse a folder path.');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    try {
      await onSelectPath(trimmed);
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not open that folder path.');
    } finally {
      setBusy(false);
    }
  };

  const handleNativeBrowse = async () => {
    setErrorMsg('');
    if (!(window as any).__TAURI_INTERNALS__) {
      setErrorMsg('Native folder dialog runs in the desktop app; type or pick a path below.');
      return;
    }
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const dir = await open({ directory: true, multiple: false, title: 'Select Project Folder' });
      if (typeof dir === 'string' && dir.trim()) {
        setPathInput(dir);
        await submitPath(dir);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Folder picker was dismissed or unavailable.');
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Select Project Folder"
      data-testid="project-folder-modal"
    >
      <div className="modal-dialog" style={{ display: 'grid', gap: 16, maxWidth: 520 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <FolderOpen size={18} style={{ color: 'var(--text-muted)' }} />
            <h3 style={{ margin: 0 }}>Select Project Folder</h3>
          </div>
          <button type="button" className="pill-btn" aria-label="Close" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)' }}>
          Attach a local project folder for this chat so Gemini can inspect code, apply patches, and run tests.
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitPath(pathInput);
          }}
          style={{ display: 'grid', gap: 10 }}
        >
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              className="studio-input privacy-sensitive"
              data-testid="project-folder-input"
              placeholder="C:\Users\name\Projects\my-app"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              autoFocus
            />
            <button type="button" className="pill-btn" onClick={handleNativeBrowse} disabled={busy}>
              <FolderOpen size={14} /> Browse...
            </button>
          </div>

          {errorMsg && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: 9,
                background: 'var(--danger-soft)',
                border: '1px solid rgba(248, 113, 113, 0.35)',
                color: 'var(--danger)',
                fontSize: 12.5,
              }}
            >
              {errorMsg}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="pill-btn" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button
              type="submit"
              className="pill-btn primary"
              data-testid="confirm-project-folder-btn"
              disabled={busy || !pathInput.trim()}
            >
              {busy ? 'Opening...' : 'Open Folder'}
            </button>
          </div>
        </form>

        {recentWorkspaces.length > 0 && (
          <div style={{ display: 'grid', gap: 6, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <div style={{ fontSize: 11.5, color: 'var(--text-subtle)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              Recent Projects
            </div>
            <div style={{ display: 'grid', gap: 4, maxHeight: 160, overflowY: 'auto' }}>
              {recentWorkspaces.slice(0, 6).map((w) => (
                <button
                  key={w.root_path}
                  type="button"
                  className={`nav-btn ${w.root_path === currentRoot ? 'active' : ''}`}
                  style={{ justifyContent: 'space-between' }}
                  disabled={busy}
                  onClick={() => submitPath(w.root_path)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <Folder size={14} style={{ flexShrink: 0, color: 'var(--text-muted)' }} />
                    <span className="privacy-sensitive" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {w.root_path}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
