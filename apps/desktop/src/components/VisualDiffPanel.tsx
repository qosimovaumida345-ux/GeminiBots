import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Columns2,
  FileCode2,
  GitCompareArrows,
  GitMerge,
  RefreshCw,
  RotateCcw,
  Rows2,
  X,
} from 'lucide-react';
import type {
  RunFileDiffItem,
  RuntimeApiClient,
  UndoRunResult,
  WorkspaceConflictFile,
} from '../lib/runtime';

export type DiffFileStatus = 'created' | 'deleted' | 'modified' | 'reverted';

export interface ParsedDiffLine {
  kind: 'add' | 'del' | 'ctx' | 'meta';
  oldNum: number | null;
  newNum: number | null;
  text: string;
}

export interface ParsedDiffHunk {
  header: string;
  lines: ParsedDiffLine[];
}

export interface SplitDiffRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

export function getDiffFileStatus(diff: RunFileDiffItem): DiffFileStatus {
  if (diff.reverted) return 'reverted';
  if (!diff.existed_before) return 'created';
  if (diff.after === '' && diff.existed_before && (diff.before !== '' || diff.current === null)) {
    return 'deleted';
  }
  return 'modified';
}

export function hasPostEditModification(diff: RunFileDiffItem): boolean {
  if (diff.reverted) return false;
  if (diff.current === null || diff.current === undefined) return false;
  return diff.current !== diff.after;
}

export function parseUnifiedDiffHunks(diff: RunFileDiffItem): ParsedDiffHunk[] {
  const raw = (diff.unified_diff || '').replace(/\r\n/g, '\n');
  const hunks: ParsedDiffHunk[] = [];
  let current: ParsedDiffHunk | null = null;
  let oldLine = 1;
  let newLine = 1;

  if (raw.trim()) {
    const rawLines = raw.split('\n');
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }
    for (const line of rawLines) {
      if (
        line.startsWith('diff --git ') ||
        line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ')
      ) {
        continue;
      }
      const hunkMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(
        line,
      );
      if (hunkMatch) {
        oldLine = Number(hunkMatch[1]);
        newLine = Number(hunkMatch[2]);
        current = {
          header: line,
          lines: [],
        };
        hunks.push(current);
        continue;
      }
      if (!line) {
        continue;
      }
      if (!current) {
        current = { header: '@@ -1 +1 @@', lines: [] };
        hunks.push(current);
      }
      if (line.startsWith('+')) {
        current.lines.push({
          kind: 'add',
          oldNum: null,
          newNum: newLine++,
          text: line.slice(1),
        });
      } else if (line.startsWith('-')) {
        current.lines.push({
          kind: 'del',
          oldNum: oldLine++,
          newNum: null,
          text: line.slice(1),
        });
      } else if (line.startsWith('\\')) {
        current.lines.push({
          kind: 'meta',
          oldNum: null,
          newNum: null,
          text: line,
        });
      } else {
        current.lines.push({
          kind: 'ctx',
          oldNum: oldLine++,
          newNum: newLine++,
          text: line.startsWith(' ') ? line.slice(1) : line,
        });
      }
    }
  }

  if (hunks.length === 0) {
    if (!diff.existed_before) {
      const afterLines = diff.after ? diff.after.replace(/\r\n/g, '\n').split('\n') : [];
      if (afterLines.length === 0) {
        hunks.push({
          header: '@@ -0,0 +0,0 @@',
          lines: [
            {
              kind: 'meta',
              oldNum: null,
              newNum: null,
              text: '(Created 0-byte empty file)',
            },
          ],
        });
      } else {
        hunks.push({
          header: `@@ -0,0 +1,${afterLines.length} @@`,
          lines: afterLines.map((t, idx) => ({
            kind: 'add',
            oldNum: null,
            newNum: idx + 1,
            text: t,
          })),
        });
      }
    } else if (diff.after === '' && diff.before) {
      const beforeLines = diff.before.replace(/\r\n/g, '\n').split('\n');
      hunks.push({
        header: `@@ -1,${beforeLines.length} +0,0 @@`,
        lines: beforeLines.map((t, idx) => ({
          kind: 'del',
          oldNum: idx + 1,
          newNum: null,
          text: t,
        })),
      });
    }
  }

  return hunks;
}

export function buildSplitRows(lines: ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (cur.kind === 'ctx' || cur.kind === 'meta') {
      rows.push({ left: cur, right: cur });
      i += 1;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'del') {
      dels.push(lines[i]);
      i += 1;
    }
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'add') {
      adds.push(lines[i]);
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }
  return rows;
}

export interface VisualDiffPanelProps {
  client: RuntimeApiClient;
  workspaceRoot?: string | null;
  runId?: string | null;
  conversationId?: string | null;
  initialDiffs?: RunFileDiffItem[];
  initialScope?: 'all' | 'last_turn';
  refreshNonce?: number;
  onUndoComplete?: (result: UndoRunResult) => void;
  onSelectFile?: (path: string) => void;
  onConflictsResolved?: () => void;
}

export const VisualDiffPanel: React.FC<VisualDiffPanelProps> = ({
  client,
  workspaceRoot = null,
  runId = null,
  conversationId = null,
  initialDiffs,
  initialScope = 'all',
  refreshNonce = 0,
  onUndoComplete,
  onSelectFile,
  onConflictsResolved,
}) => {
  const [diffs, setDiffs] = useState<RunFileDiffItem[]>(initialDiffs || []);
  const [diffScope, setDiffScope] = useState<'all' | 'last_turn'>(initialScope);
  const [viewLayout, setViewLayout] = useState<'unified' | 'split'>('unified');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [undoBusyKey, setUndoBusyKey] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [conflicts, setConflicts] = useState<{ path: string; error: string }[]>([]);
  const [gitConflicts, setGitConflicts] = useState<WorkspaceConflictFile[]>([]);
  const [gitConflictBusy, setGitConflictBusy] = useState<string | null>(null);
  const [aiConflictInstructions, setAiConflictInstructions] = useState<Record<string, string>>({});

  useEffect(() => {
    setSelectedPath(null);
    setConflicts([]);
    setStatusMsg('');
    setErrorMsg('');
    if (!runId && !conversationId && !initialDiffs) {
      setDiffs([]);
    }
  }, [runId, conversationId, initialDiffs]);

  useEffect(() => {
    if (initialDiffs) {
      setDiffs(initialDiffs);
    }
  }, [initialDiffs]);

  const loadGitConflicts = useCallback(async () => {
    if (
      !workspaceRoot ||
      !workspaceRoot.trim() ||
      typeof client.getWorkspaceConflicts !== 'function'
    ) {
      setGitConflicts([]);
      return;
    }
    try {
      const res = await client.getWorkspaceConflicts(workspaceRoot);
      setGitConflicts(Array.isArray(res?.conflicts) ? res.conflicts : []);
    } catch {
      // Keep non-fatal if git conflicts endpoint returns unavailable
    }
  }, [client, workspaceRoot]);

  const loadDiffs = useCallback(async () => {
    if (!runId && !conversationId && !workspaceRoot) {
      if (!initialDiffs) {
        setDiffs([]);
      }
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      let items: RunFileDiffItem[] = [];
      if (conversationId && typeof client.getConversationDiffs === 'function') {
        const res = await client.getConversationDiffs(conversationId);
        if (Array.isArray(res?.diffs)) items = res.diffs;
      }
      if (items.length === 0 && runId && typeof client.getRunDiffs === 'function') {
        const res = await client.getRunDiffs(runId);
        if (Array.isArray(res?.diffs)) items = res.diffs;
      }
      if (items.length === 0 && workspaceRoot && typeof client.getWorkspaceDiffs === 'function') {
        const res = await client.getWorkspaceDiffs(workspaceRoot);
        if (Array.isArray(res?.diffs)) items = res.diffs;
      }
      setDiffs(items);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load run diffs');
    } finally {
      setLoading(false);
    }
  }, [client, runId, conversationId, workspaceRoot, initialDiffs]);

  useEffect(() => {
    void loadDiffs();
    void loadGitConflicts();
  }, [loadDiffs, loadGitConflicts, refreshNonce]);

  const handleResolveGitConflict = async (
    filePath: string,
    strategy: 'current' | 'incoming' | 'both' | 'ai',
    hunkIndex?: number,
  ) => {
    if (!workspaceRoot) return;
    const key = `${filePath}:${hunkIndex ?? 'all'}:${strategy}`;
    setGitConflictBusy(key);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const instruction = (aiConflictInstructions[filePath] || '').trim() || undefined;
      const res = await client.resolveWorkspaceConflict({
        workspace_root: workspaceRoot,
        path: filePath,
        ...(typeof hunkIndex === 'number' ? { hunk_index: hunkIndex } : {}),
        strategy,
        instruction,
        apply: true,
      });
      await loadGitConflicts();
      onConflictsResolved?.();
      setStatusMsg(
        `Resolved conflict in ${filePath} (${strategy === 'ai' ? 'AI Resolve' : strategy})${
          typeof res?.remaining_conflicts === 'number'
            ? ` · ${res.remaining_conflicts} conflict(s) remaining`
            : ''
        }.`,
      );
    } catch (err: any) {
      setErrorMsg(err?.message || `Failed to resolve conflict in ${filePath}`);
    } finally {
      setGitConflictBusy(null);
    }
  };

  const latestActiveRunId = useMemo(() => {
    if (runId) return runId;
    const active = [...diffs].reverse().find((d) => !d.reverted);
    if (active) return active.run_id;
    return diffs.length > 0 ? diffs[diffs.length - 1].run_id : null;
  }, [runId, diffs]);

  const scopedDiffs = useMemo(() => {
    if (diffScope === 'last_turn') {
      const targetRun =
        diffs.length > 0
          ? (runId && diffs.some((d) => d.run_id === runId)
              ? runId
              : latestActiveRunId)
          : null;
      if (targetRun) {
        return diffs.filter((d) => d.run_id === targetRun);
      }
    }
    return diffs;
  }, [diffs, diffScope, runId, latestActiveRunId]);

  const activeDiffsCount = useMemo(
    () => scopedDiffs.filter((d) => !d.reverted).length,
    [scopedDiffs],
  );

  const totalAdded = useMemo(
    () => scopedDiffs.reduce((acc, d) => acc + (d.added_lines || 0), 0),
    [scopedDiffs],
  );
  const totalRemoved = useMemo(
    () => scopedDiffs.reduce((acc, d) => acc + (d.removed_lines || 0), 0),
    [scopedDiffs],
  );

  const visibleDiffs = useMemo(() => {
    if (!selectedPath) return scopedDiffs;
    const match = scopedDiffs.filter((d) => d.path === selectedPath);
    return match.length > 0 ? match : scopedDiffs;
  }, [scopedDiffs, selectedPath]);

  const handleUndoRun = async (targetRunId: string, filePath?: string) => {
    const busyKey = filePath ? `${targetRunId}:${filePath}` : `run:${targetRunId}`;
    setUndoBusyKey(busyKey);
    setStatusMsg('');
    setErrorMsg('');
    try {
      const res = await client.undoRunChanges(targetRunId, filePath);
      setConflicts(res.conflicts || []);
      if (res.reverted && res.reverted.length > 0) {
        setStatusMsg(
          `Safely reverted ${res.reverted.length} file${res.reverted.length === 1 ? '' : 's'}.`,
        );
      } else if (res.conflicts && res.conflicts.length > 0) {
        setStatusMsg('');
      } else {
        setStatusMsg('No active changes remained to revert.');
      }
      await loadDiffs();
      onUndoComplete?.(res);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to revert bot changes');
    } finally {
      setUndoBusyKey(null);
    }
  };

  return (
    <div
      data-testid="visual-diff-panel"
      style={{
        display: 'grid',
        gap: 10,
        padding: 12,
        background: 'var(--chrome)',
        border: '1px solid var(--border)',
        borderRadius: 12,
        minWidth: 0,
      }}
    >
      {/* Top Toolbar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <GitCompareArrows size={15} color="var(--accent-blue)" />
          <strong style={{ fontSize: 13 }}>Bot File Diffs</strong>
          <span className="badge num-tabular">
            {scopedDiffs.length} file{scopedDiffs.length === 1 ? '' : 's'}
          </span>
          {scopedDiffs.length > 0 && (
            <span className="badge num-tabular">
              <span style={{ color: 'var(--ok)' }}>+{totalAdded}</span>
              <span>/</span>
              <span style={{ color: 'var(--danger)' }}>-{totalRemoved}</span>
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <div className="tab-bar" role="tablist" aria-label="Diff review scope">
            <button
              type="button"
              role="tab"
              aria-selected={diffScope === 'all'}
              data-testid="diff-scope-all"
              className={`tab-btn ${diffScope === 'all' ? 'active' : ''}`}
              onClick={() => {
                setDiffScope('all');
                setSelectedPath(null);
              }}
            >
              All Changes
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={diffScope === 'last_turn'}
              data-testid="diff-scope-last-turn"
              className={`tab-btn ${diffScope === 'last_turn' ? 'active' : ''}`}
              onClick={() => {
                setDiffScope('last_turn');
                setSelectedPath(null);
              }}
            >
              Last Turn
            </button>
          </div>

          <div className="tab-bar" role="tablist" aria-label="Diff view mode">
            <button
              type="button"
              role="tab"
              aria-selected={viewLayout === 'unified'}
              data-testid="diff-mode-unified"
              className={`tab-btn ${viewLayout === 'unified' ? 'active' : ''}`}
              onClick={() => setViewLayout('unified')}
            >
              <Rows2 size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              Unified
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewLayout === 'split'}
              data-testid="diff-mode-split"
              className={`tab-btn ${viewLayout === 'split' ? 'active' : ''}`}
              onClick={() => setViewLayout('split')}
            >
              <Columns2 size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              Split
            </button>
          </div>

          <button
            type="button"
            className="pill-btn"
            style={{ minHeight: 27, padding: '0 8px', fontSize: 11.5 }}
            data-testid="diff-refresh-btn"
            disabled={loading || (!runId && !conversationId && !workspaceRoot)}
            onClick={() => {
              void loadDiffs();
              void loadGitConflicts();
            }}
            title="Refresh diffs & conflicts"
          >
            <RefreshCw size={12} className={loading ? 'studio-spin' : ''} />
          </button>

          <button
            type="button"
            className="pill-btn primary"
            style={{ minHeight: 27, padding: '0 10px', fontSize: 11.5 }}
            data-testid="undo-last-run-btn"
            disabled={!latestActiveRunId || activeDiffsCount === 0 || undoBusyKey !== null}
            onClick={() => {
              if (latestActiveRunId) {
                void handleUndoRun(latestActiveRunId);
              }
            }}
          >
            <RotateCcw size={12} />
            {undoBusyKey === `run:${latestActiveRunId}`
              ? 'Undoing...'
              : 'Undo Last Bot Run'}
          </button>
        </div>
      </div>

      {/* File Filter Chips */}
      {scopedDiffs.length > 1 && (
        <div className="changed-file-tabs" style={{ borderRadius: 8, border: '1px solid var(--border)' }}>
          <button
            type="button"
            className={`changed-file-chip ${selectedPath === null ? 'active' : ''}`}
            onClick={() => setSelectedPath(null)}
          >
            All ({scopedDiffs.length})
          </button>
          {scopedDiffs.map((d) => {
            const base = d.path.split('/').pop() || d.path;
            return (
              <button
                key={`${d.run_id}:${d.path}`}
                type="button"
                className={`changed-file-chip ${selectedPath === d.path ? 'active' : ''}`}
                onClick={() => setSelectedPath(d.path)}
              >
                <span>{base}</span>
                <span className="num-tabular" style={{ fontSize: 10.5 }}>
                  <span style={{ color: 'var(--ok)' }}>+{d.added_lines}</span>
                  {' / '}
                  <span style={{ color: 'var(--danger)' }}>-{d.removed_lines}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Post-Edit Conflict Warning Banner */}
      {conflicts.length > 0 && (
        <div
          className="safety-warning-banner"
          data-testid="visual-diff-conflict-banner"
          role="alert"
          style={{ margin: 0 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <AlertTriangle size={14} color="var(--warn)" />
              <strong>Post-Edit Conflict Detected</strong>
            </div>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 22, padding: '0 6px' }}
              onClick={() => setConflicts([])}
              aria-label="Dismiss conflict warning"
            >
              <X size={11} />
            </button>
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            The following file(s) were modified manually after the bot edited them and were preserved instead of being overwritten:
          </div>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 11.5 }}>
            {conflicts.map((c, idx) => (
              <li key={idx}>
                <code style={{ fontFamily: 'var(--font-mono)' }}>{c.path}</code>: {c.error}
              </li>
            ))}
          </ul>
        </div>
      )}

      {statusMsg && (
        <div
          data-testid="visual-diff-status"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 10px',
            borderRadius: 8,
            background: 'var(--ok-soft)',
            color: 'var(--ok)',
            fontSize: 12,
          }}
        >
          <CheckCircle2 size={13} />
          <span>{statusMsg}</span>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          style={{
            padding: '6px 10px',
            borderRadius: 8,
            background: 'var(--danger-soft)',
            color: 'var(--danger)',
            fontSize: 12,
          }}
        >
          {errorMsg}
        </div>
      )}

      {/* F10: Git Merge Conflict Resolver */}
      {gitConflicts.length > 0 && (
        <div
          className="git-conflicts-section"
          data-testid="git-conflicts-section"
          style={{ display: 'grid', gap: 10 }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
              padding: '6px 10px',
              borderRadius: 8,
              background: 'rgba(251, 191, 36, 0.12)',
              border: '1px solid rgba(251, 191, 36, 0.35)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5 }}>
              <GitMerge size={14} color="var(--warn)" />
              <strong>Merge Conflicts ({gitConflicts.length} file{gitConflicts.length === 1 ? '' : 's'})</strong>
            </div>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 24, fontSize: 11 }}
              onClick={() => void loadGitConflicts()}
            >
              <RefreshCw size={11} /> Refresh Conflicts
            </button>
          </div>

          {gitConflicts.map((conflictFile) => {
            const hunks = Array.isArray(conflictFile.hunks) ? conflictFile.hunks : [];
            const fileInstruction = aiConflictInstructions[conflictFile.path] || '';
            const isAnyBusy = Boolean(gitConflictBusy && gitConflictBusy.startsWith(`${conflictFile.path}:`));

            return (
              <div
                key={conflictFile.path}
                className="conflict-card"
                data-testid={`conflict-card-${conflictFile.path}`}
              >
                <div className="conflict-card-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flexWrap: 'wrap' }}>
                    <AlertTriangle size={13} color="var(--warn)" />
                    <button
                      type="button"
                      onClick={() => onSelectFile?.(conflictFile.path)}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--text)',
                        fontFamily: 'var(--font-mono)',
                        fontSize: 12,
                        fontWeight: 600,
                        padding: 0,
                        cursor: onSelectFile ? 'pointer' : 'default',
                      }}
                    >
                      {conflictFile.path}
                    </button>
                    <span className="badge warn num-tabular">
                      {hunks.length || conflictFile.marker_count || 1} hunk{(hunks.length || conflictFile.marker_count || 1) === 1 ? '' : 's'}
                    </span>
                  </div>

                  {hunks.length !== 1 && (
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 24, fontSize: 11 }}
                        disabled={isAnyBusy}
                        onClick={() => void handleResolveGitConflict(conflictFile.path, 'current')}
                      >
                        Accept Current
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 24, fontSize: 11 }}
                        disabled={isAnyBusy}
                        onClick={() => void handleResolveGitConflict(conflictFile.path, 'incoming')}
                      >
                        Accept Incoming
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        style={{ minHeight: 24, fontSize: 11 }}
                        disabled={isAnyBusy}
                        onClick={() => void handleResolveGitConflict(conflictFile.path, 'both')}
                      >
                        Accept Both
                      </button>
                      <button
                        type="button"
                        className="pill-btn primary"
                        style={{ minHeight: 24, fontSize: 11 }}
                        disabled={isAnyBusy}
                        onClick={() => void handleResolveGitConflict(conflictFile.path, 'ai')}
                      >
                        <GitMerge size={11} /> AI Resolve
                      </button>
                    </div>
                  )}
                </div>

                <div style={{ padding: '6px 10px', borderBottom: '1px solid var(--border)', display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type="text"
                    className="studio-input compact"
                    style={{ flex: 1, fontSize: 11.5 }}
                    placeholder="Optional instruction for AI Resolve (e.g. preserve both helper functions)..."
                    value={fileInstruction}
                    onChange={(e) =>
                      setAiConflictInstructions((prev) => ({
                        ...prev,
                        [conflictFile.path]: e.target.value,
                      }))
                    }
                  />
                </div>

                {hunks.length === 0 ? (
                  <pre className="diff-view" style={{ margin: 0, maxHeight: 180 }}>
                    {conflictFile.raw_preview || '<<<<<<< CURRENT\n=======\n>>>>>>> INCOMING'}
                  </pre>
                ) : (
                  <div style={{ display: 'grid', gap: 8, padding: 8 }}>
                    {hunks.map((hunk, hIdx) => {
                      const anyHunk = hunk as any;
                      const hunkNum = anyHunk.index ?? hunk.hunk_index ?? hIdx;
                      const curText =
                        anyHunk.current_content ??
                        hunk.current_text ??
                        (Array.isArray(hunk.current_lines) ? hunk.current_lines.join('\n') : '');
                      const incText =
                        anyHunk.incoming_content ??
                        hunk.incoming_text ??
                        (Array.isArray(hunk.incoming_lines) ? hunk.incoming_lines.join('\n') : '');
                      return (
                        <div key={`${conflictFile.path}-hunk-${hunkNum}`} className="conflict-hunk-block">
                          <div className="conflict-hunk-toolbar">
                            <span style={{ fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                              Hunk #{hunkNum + 1}
                              {typeof hunk.start_line === 'number' ? ` · line ${hunk.start_line}` : ''}
                            </span>
                            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="pill-btn"
                                style={{ minHeight: 23, fontSize: 11 }}
                                disabled={isAnyBusy}
                                onClick={() => void handleResolveGitConflict(conflictFile.path, 'current', hunkNum)}
                              >
                                Accept Current
                              </button>
                              <button
                                type="button"
                                className="pill-btn"
                                style={{ minHeight: 23, fontSize: 11 }}
                                disabled={isAnyBusy}
                                onClick={() => void handleResolveGitConflict(conflictFile.path, 'incoming', hunkNum)}
                              >
                                Accept Incoming
                              </button>
                              <button
                                type="button"
                                className="pill-btn"
                                style={{ minHeight: 23, fontSize: 11 }}
                                disabled={isAnyBusy}
                                onClick={() => void handleResolveGitConflict(conflictFile.path, 'both', hunkNum)}
                              >
                                Accept Both
                              </button>
                              <button
                                type="button"
                                className="pill-btn primary"
                                style={{ minHeight: 23, fontSize: 11 }}
                                disabled={isAnyBusy}
                                onClick={() => void handleResolveGitConflict(conflictFile.path, 'ai', hunkNum)}
                              >
                                <GitMerge size={11} /> AI Resolve
                              </button>
                            </div>
                          </div>

                          <div className="conflict-hunk-sides">
                            <div className="conflict-side is-current">
                              <div className="conflict-side-label">
                                {'<<<<<<< '} {hunk.current_label || 'HEAD (Current)'}
                              </div>
                              <pre className="conflict-code">{curText}</pre>
                            </div>
                            <div className="conflict-side is-incoming">
                              <div className="conflict-side-label">
                                {'>>>>>>> '} {hunk.incoming_label || 'Incoming'}
                              </div>
                              <pre className="conflict-code">{incText}</pre>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Diff List */}
      {loading && diffs.length === 0 ? (
        <div style={{ padding: 14, fontSize: 12, color: 'var(--text-muted)' }}>
          Loading run file diffs...
        </div>
      ) : visibleDiffs.length === 0 && gitConflicts.length === 0 ? (
        <div
          data-testid="visual-diff-empty"
          style={{
            padding: 16,
            borderRadius: 10,
            background: 'var(--surface)',
            border: '1px dashed var(--border)',
            textAlign: 'center',
            fontSize: 12.5,
            color: 'var(--text-muted)',
          }}
        >
          No bot file modifications recorded for this run yet.
        </div>
      ) : visibleDiffs.length > 0 ? (
        <div style={{ display: 'grid', gap: 10 }}>
          {visibleDiffs.map((diff) => {
            const status = getDiffFileStatus(diff);
            const postModified = hasPostEditModification(diff);
            const hunks = parseUnifiedDiffHunks(diff);
            const isSensitive = /(?:^|[\\/])\.env(?:\.|$)|\.(?:pem|key|p12|pfx)$/i.test(
              diff.path,
            );
            const revertKey = `${diff.run_id}:${diff.path}`;

            return (
              <div
                key={revertKey}
                data-testid={`visual-diff-file-${diff.path}`}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 10,
                  background: 'var(--surface)',
                  overflow: 'hidden',
                  minWidth: 0,
                }}
              >
                {/* File Header */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                    padding: '7px 10px',
                    background: 'var(--surface-elevated)',
                    borderBottom: '1px solid var(--border)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flexWrap: 'wrap' }}>
                    <FileCode2 size={13} color="var(--accent-blue)" />
                    <button
                      type="button"
                      onClick={() => onSelectFile?.(diff.path)}
                      style={{
                        border: 'none',
                        background: 'transparent',
                        color: 'var(--text)',
                        fontFamily: 'var(--font-mono)',
                        fontSize: 12,
                        fontWeight: 500,
                        padding: 0,
                        cursor: onSelectFile ? 'pointer' : 'default',
                        textAlign: 'left',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {diff.path}
                    </button>
                    <span
                      data-testid="diff-file-status-badge"
                      className={`badge ${
                        status === 'created'
                          ? 'ok'
                          : status === 'deleted'
                            ? 'danger'
                            : status === 'modified'
                              ? 'blue'
                              : ''
                      }`}
                    >
                      {status}
                    </span>
                    <span className="badge num-tabular">
                      <span style={{ color: 'var(--ok)' }}>+{diff.added_lines}</span>
                      {' / '}
                      <span style={{ color: 'var(--danger)' }}>-{diff.removed_lines}</span>
                    </span>
                    {postModified && (
                      <span className="badge warn" title="Disk content differs from bot output">
                        Edited locally
                      </span>
                    )}
                  </div>

                  {!diff.reverted && (
                    <button
                      type="button"
                      className="pill-btn"
                      style={{ minHeight: 24, padding: '0 9px', fontSize: 11 }}
                      data-testid="revert-file-btn"
                      disabled={undoBusyKey !== null}
                      onClick={() => void handleUndoRun(diff.run_id, diff.path)}
                    >
                      <RotateCcw size={11} />
                      {undoBusyKey === revertKey ? 'Reverting...' : 'Revert File'}
                    </button>
                  )}
                </div>

                {/* Hunks */}
                <div
                  className={isSensitive ? 'privacy-sensitive' : ''}
                  style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 11.5,
                    lineHeight: 1.5,
                    background: 'var(--chrome)',
                    overflowX: 'auto',
                    maxHeight: 320,
                  }}
                >
                  {hunks.length === 0 ? (
                    <div style={{ padding: '8px 12px', color: 'var(--text-muted)' }}>
                      No textual line changes.
                    </div>
                  ) : (
                    hunks.map((hunk, hIdx) => (
                      <div key={hIdx}>
                        <div
                          style={{
                            padding: '3px 10px',
                            background: 'rgba(96, 165, 250, 0.08)',
                            color: 'var(--accent-blue)',
                            borderTop: hIdx > 0 ? '1px solid var(--border)' : 'none',
                            borderBottom: '1px solid var(--border)',
                            fontSize: 11,
                          }}
                        >
                          {hunk.header}
                        </div>

                        {viewLayout === 'unified' ? (
                          <div>
                            {hunk.lines.map((ln, lIdx) => {
                              const bg =
                                ln.kind === 'add'
                                  ? 'rgba(52, 211, 153, 0.11)'
                                  : ln.kind === 'del'
                                    ? 'rgba(248, 113, 113, 0.11)'
                                    : 'transparent';
                              const fg =
                                ln.kind === 'add'
                                  ? 'var(--ok)'
                                  : ln.kind === 'del'
                                    ? 'var(--danger)'
                                    : ln.kind === 'meta'
                                      ? 'var(--text-subtle)'
                                      : 'var(--text)';
                              const sign =
                                ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' ';
                              return (
                                <div
                                  key={lIdx}
                                  style={{
                                    display: 'flex',
                                    alignItems: 'baseline',
                                    background: bg,
                                    color: fg,
                                    padding: '0 10px 0 0',
                                    whiteSpace: 'pre',
                                  }}
                                >
                                  <span
                                    className="num-tabular"
                                    style={{
                                      width: 38,
                                      minWidth: 38,
                                      textAlign: 'right',
                                      paddingRight: 6,
                                      color: 'var(--text-subtle)',
                                      userSelect: 'none',
                                    }}
                                  >
                                    {ln.oldNum ?? ''}
                                  </span>
                                  <span
                                    className="num-tabular"
                                    style={{
                                      width: 38,
                                      minWidth: 38,
                                      textAlign: 'right',
                                      paddingRight: 8,
                                      color: 'var(--text-subtle)',
                                      borderRight: '1px solid var(--border)',
                                      userSelect: 'none',
                                    }}
                                  >
                                    {ln.newNum ?? ''}
                                  </span>
                                  <span
                                    style={{
                                      width: 18,
                                      minWidth: 18,
                                      textAlign: 'center',
                                      userSelect: 'none',
                                    }}
                                  >
                                    {sign}
                                  </span>
                                  <span>{ln.text}</span>
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <div>
                            {buildSplitRows(hunk.lines).map((row, rIdx) => (
                              <div
                                key={rIdx}
                                style={{
                                  display: 'grid',
                                  gridTemplateColumns: '1fr 1fr',
                                  borderBottom: '1px solid rgba(255,255,255,0.03)',
                                }}
                              >
                                {/* Left (Before) */}
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'baseline',
                                    background:
                                      row.left?.kind === 'del'
                                        ? 'rgba(248, 113, 113, 0.12)'
                                        : 'transparent',
                                    color:
                                      row.left?.kind === 'del'
                                        ? 'var(--danger)'
                                        : 'var(--text)',
                                    borderRight: '1px solid var(--border)',
                                    minWidth: 0,
                                    overflowX: 'auto',
                                    whiteSpace: 'pre',
                                  }}
                                >
                                  <span
                                    className="num-tabular"
                                    style={{
                                      width: 38,
                                      minWidth: 38,
                                      textAlign: 'right',
                                      paddingRight: 6,
                                      color: 'var(--text-subtle)',
                                      userSelect: 'none',
                                    }}
                                  >
                                    {row.left?.oldNum ?? ''}
                                  </span>
                                  <span style={{ padding: '0 8px' }}>
                                    {row.left ? row.left.text : ''}
                                  </span>
                                </div>

                                {/* Right (After) */}
                                <div
                                  style={{
                                    display: 'flex',
                                    alignItems: 'baseline',
                                    background:
                                      row.right?.kind === 'add'
                                        ? 'rgba(52, 211, 153, 0.12)'
                                        : 'transparent',
                                    color:
                                      row.right?.kind === 'add'
                                        ? 'var(--ok)'
                                        : 'var(--text)',
                                    minWidth: 0,
                                    overflowX: 'auto',
                                    whiteSpace: 'pre',
                                  }}
                                >
                                  <span
                                    className="num-tabular"
                                    style={{
                                      width: 38,
                                      minWidth: 38,
                                      textAlign: 'right',
                                      paddingRight: 6,
                                      color: 'var(--text-subtle)',
                                      userSelect: 'none',
                                    }}
                                  >
                                    {row.right?.newNum ?? ''}
                                  </span>
                                  <span style={{ padding: '0 8px' }}>
                                    {row.right ? row.right.text : ''}
                                  </span>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
};
