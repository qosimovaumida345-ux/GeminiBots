import React, { useCallback, useEffect, useState } from 'react';
import {
  Camera,
  GitCompareArrows,
  Loader2,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type { CheckpointInfo, RuntimeApiClient } from '../lib/runtime';

export interface CheckpointsDrawerProps {
  open: boolean;
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  onClose: () => void;
  onRestored: () => void;
}

export const CheckpointsDrawer: React.FC<CheckpointsDrawerProps> = ({
  open,
  client,
  workspaceRoot,
  onClose,
  onRestored,
}) => {
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [nameInput, setNameInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [activeDiffId, setActiveDiffId] = useState<string | null>(null);
  const [diffText, setDiffText] = useState<string>('');
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const loadCheckpoints = useCallback(async () => {
    if (!workspaceRoot || !workspaceRoot.trim()) {
      setCheckpoints([]);
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await client.listCheckpoints(workspaceRoot);
      setCheckpoints(Array.isArray(res?.checkpoints) ? res.checkpoints : []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load checkpoints');
    } finally {
      setLoading(false);
    }
  }, [client, workspaceRoot]);

  useEffect(() => {
    if (open) {
      void loadCheckpoints();
    }
  }, [open, loadCheckpoints]);

  if (!open) return null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceRoot || !nameInput.trim()) return;
    setBusyId('create');
    setErrorMsg('');
    setStatusMsg('');
    try {
      const res = await client.createCheckpoint({
        workspace_root: workspaceRoot,
        name: nameInput.trim(),
      });
      setNameInput('');
      setStatusMsg(`Saved checkpoint "${res.checkpoint?.name || nameInput.trim()}".`);
      await loadCheckpoints();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create checkpoint');
    } finally {
      setBusyId(null);
    }
  };

  const handleViewDiff = async (id: string) => {
    if (!workspaceRoot) return;
    if (activeDiffId === id) {
      setActiveDiffId(null);
      setDiffText('');
      return;
    }
    setBusyId(`diff:${id}`);
    setErrorMsg('');
    try {
      const res = await client.diffCheckpoint(id, workspaceRoot);
      setActiveDiffId(id);
      setDiffText(res?.diff || '(no changes vs current working tree)');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to diff checkpoint');
    } finally {
      setBusyId(null);
    }
  };

  const handleRestore = async (cp: CheckpointInfo) => {
    if (!workspaceRoot) return;
    setBusyId(`restore:${cp.id}`);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await client.restoreCheckpoint(cp.id, workspaceRoot);
      setStatusMsg(`Restored workspace to checkpoint "${cp.name}".`);
      setActiveDiffId(null);
      setDiffText('');
      onRestored();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to restore checkpoint');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (cp: CheckpointInfo) => {
    if (!workspaceRoot) return;
    setBusyId(`delete:${cp.id}`);
    setErrorMsg('');
    try {
      await client.deleteCheckpoint(cp.id, workspaceRoot);
      if (activeDiffId === cp.id) {
        setActiveDiffId(null);
        setDiffText('');
      }
      await loadCheckpoints();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to delete checkpoint');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      className="checkpoints-drawer"
      data-testid="checkpoints-drawer"
      aria-label="Workspace Checkpoints"
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <Camera size={15} color="var(--accent-blue)" />
          <strong style={{ fontSize: 13 }}>Named Snapshot Checkpoints</strong>
          <span className="badge num-tabular">{checkpoints.length}</span>
        </div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 26, padding: '0 8px' }}
            disabled={!workspaceRoot || loading}
            onClick={() => void loadCheckpoints()}
            aria-label="Refresh checkpoints"
          >
            <RefreshCw size={12} className={loading ? 'studio-spin' : ''} />
          </button>
          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 26, padding: '0 8px' }}
            onClick={onClose}
            aria-label="Close checkpoints"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {!workspaceRoot ? (
        <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0' }}>
          Open a workspace folder first to save and restore named checkpoints.
        </div>
      ) : (
        <>
          <form onSubmit={handleCreate} style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input
              type="text"
              className="studio-input compact"
              style={{ flex: 1, minWidth: 180 }}
              data-testid="checkpoint-name-input"
              placeholder="Checkpoint name (e.g. Before Auth Refactor)..."
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
            />
            <button
              type="submit"
              className="pill-btn primary"
              style={{ minHeight: 30, fontSize: 12 }}
              data-testid="checkpoint-create-btn"
              disabled={busyId !== null || !nameInput.trim()}
            >
              {busyId === 'create' ? <Loader2 size={12} className="studio-spin" /> : <Camera size={12} />}
              Save Checkpoint
            </button>
          </form>

          {statusMsg && <div className="badge ok">{statusMsg}</div>}
          {errorMsg && (
            <div className="badge danger" role="alert">
              {errorMsg}
            </div>
          )}

          {checkpoints.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              No checkpoints saved for this workspace yet.
            </div>
          ) : (
            <div style={{ display: 'grid', gap: 8, maxHeight: 260, overflowY: 'auto' }}>
              {checkpoints.map((cp) => (
                <div
                  key={cp.id}
                  className="checkpoint-row"
                  data-testid={`checkpoint-item-${cp.id}`}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ minWidth: 0 }}>
                      <strong style={{ fontSize: 12.5 }}>{cp.name}</strong>
                      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {cp.created_at}
                        {typeof cp.file_count === 'number' ? ` · ${cp.file_count} files` : ''}
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 24, fontSize: 11 }}
                        data-testid={`checkpoint-diff-btn-${cp.id}`}
                        disabled={busyId !== null}
                        onClick={() => void handleViewDiff(cp.id)}
                      >
                        <GitCompareArrows size={11} /> Diff
                      </button>
                      <button
                        type="button"
                        className="pill-btn primary"
                        style={{ minHeight: 24, fontSize: 11 }}
                        data-testid={`checkpoint-restore-btn-${cp.id}`}
                        disabled={busyId !== null}
                        onClick={() => void handleRestore(cp)}
                      >
                        <RotateCcw size={11} /> Restore
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 24, fontSize: 11 }}
                        data-testid={`checkpoint-delete-btn-${cp.id}`}
                        disabled={busyId !== null}
                        onClick={() => void handleDelete(cp)}
                        aria-label={`Delete checkpoint ${cp.name}`}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </div>

                  {activeDiffId === cp.id && (
                    <pre
                      className="diff-view"
                      data-testid={`checkpoint-diff-preview-${cp.id}`}
                      style={{ maxHeight: 140, margin: '6px 0 0' }}
                    >
                      {diffText}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
};
