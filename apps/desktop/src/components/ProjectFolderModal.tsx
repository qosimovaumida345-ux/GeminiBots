import React, { useEffect, useState } from 'react';
import { Folder, FolderOpen, Trash2, X } from 'lucide-react';
import { useI18n } from '../lib/i18n';

interface Props {
  currentRoot: string | null;
  recentWorkspaces: { id?: string; name?: string; root_path: string }[];
  onSelectPath: (path: string) => Promise<void>;
  onDeleteWorkspace?: (workspace: { id?: string; name?: string; root_path: string }) => Promise<void> | void;
  onClose: () => void;
}

export const ProjectFolderModal: React.FC<Props> = ({
  currentRoot,
  recentWorkspaces,
  onSelectPath,
  onDeleteWorkspace,
  onClose,
}) => {
  const { t } = useI18n();
  const [pathInput, setPathInput] = useState(currentRoot || '');
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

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
      aria-label={t('project.modalTitle')}
      data-testid="project-folder-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal-dialog" style={{ display: 'grid', gap: 16, maxWidth: 520 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <FolderOpen size={18} style={{ color: 'var(--text-muted)' }} />
            <h3 style={{ margin: 0 }}>{t('project.modalTitle')}</h3>
          </div>
          <button type="button" className="pill-btn" aria-label={t('modal.close')} onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <p style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)' }}>
          {t('project.modalSubtitle')}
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
              <FolderOpen size={14} /> {t('project.browse')}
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
              {t('project.cancel')}
            </button>
            <button
              type="submit"
              className="pill-btn primary"
              data-testid="confirm-project-folder-btn"
              disabled={busy || !pathInput.trim()}
            >
              {busy ? t('project.opening') : t('project.open')}
            </button>
          </div>
        </form>

        {recentWorkspaces.length > 0 && (
          <div style={{ display: 'grid', gap: 6, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
            <div style={{ fontSize: 11.5, color: 'var(--text-subtle)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
              {t('project.recent')}
            </div>
            <div style={{ display: 'grid', gap: 4, maxHeight: 160, overflowY: 'auto' }}>
              {recentWorkspaces.slice(0, 8).map((w, idx) => (
                <div
                  key={w.id || w.root_path}
                  className="project-recent-row"
                  data-testid={`project-recent-row-${idx}`}
                  style={{ display: 'flex', alignItems: 'center', gap: 4 }}
                >
                  <button
                    type="button"
                    className={`nav-btn ${w.root_path === currentRoot ? 'active' : ''}`}
                    style={{ flex: 1, minWidth: 0, justifyContent: 'space-between' }}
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
                  {onDeleteWorkspace && (
                    <button
                      type="button"
                      className="icon-btn project-delete-btn"
                      style={{ width: 28, height: 28, flexShrink: 0 }}
                      data-testid={`delete-project-btn-${idx}`}
                      title={t('project.remove')}
                      aria-label={`${t('project.remove')}: ${w.name || w.root_path}`}
                      disabled={busy}
                      onClick={async (e) => {
                        e.stopPropagation();
                        setBusy(true);
                        setErrorMsg('');
                        try {
                          await onDeleteWorkspace(w);
                        } catch (err: any) {
                          setErrorMsg(err?.message || 'Failed to remove project from list');
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
