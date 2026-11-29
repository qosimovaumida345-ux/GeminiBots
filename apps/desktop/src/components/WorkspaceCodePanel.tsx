import React, { useEffect, useMemo, useState } from 'react';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js';
import {
  ChevronDown,
  ChevronRight,
  Code2,
  Edit3,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  GitCompareArrows,
  RefreshCw,
  Save,
  Sparkles,
  X,
} from 'lucide-react';
import type { FolderTreeNode, RuntimeApiClient } from '../lib/runtime';

export interface ChangedFileEntry {
  unifiedDiff?: string;
  addedLines?: number;
  removedLines?: number;
  content?: string;
}

interface Props {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  tree: FolderTreeNode | null;
  activeFilePath: string | null;
  changedFiles: Record<string, ChangedFileEntry>;
  highlightRange: { start: number; end: number } | null;
  onSelectFile: (path: string) => void;
  onRefreshTree: () => Promise<void>;
  onSendSnippetToChat: (snippetPrompt: string) => void;
  onPickWorkspace: () => void;
  onClose: () => void;
}

function detectLang(path: string | null): string | null {
  if (!path) return null;
  const ext = path.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    rs: 'rust',
    py: 'python',
    json: 'json',
    css: 'css',
    scss: 'scss',
    html: 'xml',
    xml: 'xml',
    svg: 'xml',
    md: 'markdown',
    sql: 'sql',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'ini',
    sh: 'bash',
    ps1: 'powershell',
  };
  const cand = map[ext];
  return cand && hljs.getLanguage(cand) ? cand : null;
}

function renderHighlightedLine(line: string, lang: string | null): string {
  if (!line) return '&nbsp;';
  if (!lang) {
    return line
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
  try {
    const html = hljs.highlight(line, { language: lang, ignoreIllegals: true }).value;
    return DOMPurify.sanitize(html, {
      ALLOWED_TAGS: ['span'],
      ALLOWED_ATTR: ['class'],
    });
  } catch {
    return line
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}

export const WorkspaceCodePanel: React.FC<Props> = ({
  client,
  workspaceRoot,
  tree,
  activeFilePath,
  changedFiles,
  highlightRange,
  onSelectFile,
  onRefreshTree,
  onSendSnippetToChat,
  onPickWorkspace,
  onClose,
}) => {
  const [viewMode, setViewMode] = useState<'code' | 'diff'>('code');
  const [editing, setEditing] = useState(false);
  const [content, setContent] = useState('');
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [selStart, setSelStart] = useState<number | null>(null);
  const [selEnd, setSelEnd] = useState<number | null>(null);
  const [showNewFile, setShowNewFile] = useState(false);
  const [newFilePath, setNewFilePath] = useState('');

  const activeChanged = activeFilePath ? changedFiles[activeFilePath] : undefined;
  const changedPaths = useMemo(() => Object.keys(changedFiles), [changedFiles]);
  const lang = useMemo(() => detectLang(activeFilePath), [activeFilePath]);

  useEffect(() => {
    setEditing(false);
    setSelStart(null);
    setSelEnd(null);
    setStatusMsg('');
    setErrMsg('');
    if (!workspaceRoot || !activeFilePath) {
      setContent('');
      setDraft('');
      return;
    }
    if (activeChanged?.content !== undefined) {
      setContent(activeChanged.content);
      setDraft(activeChanged.content);
    }
    let cancelled = false;
    setLoading(true);
    client
      .req<{ content: string; total_lines: number; size_bytes: number }>('/api/workspaces/file/read', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: workspaceRoot, path: activeFilePath }),
      })
      .then((res) => {
        if (cancelled) return;
        setContent(res.content);
        setDraft(res.content);
        setErrMsg('');
      })
      .catch((e: any) => {
        if (cancelled) return;
        setErrMsg(e.message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceRoot, activeFilePath, activeChanged?.content]);

  const lines = useMemo(() => content.split(/\r?\n/), [content]);

  const handleSave = async () => {
    if (!workspaceRoot || !activeFilePath) return;
    setSaving(true);
    setErrMsg('');
    setStatusMsg('');
    try {
      await client.req('/api/workspaces/file/write', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: workspaceRoot,
          path: activeFilePath,
          content: draft,
        }),
      });
      setContent(draft);
      setEditing(false);
      setStatusMsg('Fayl diskga saqlandi.');
      await onRefreshTree();
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanPath = newFilePath.trim().replace(/^[/\\]+/, '');
    if (!workspaceRoot || !cleanPath) return;
    setSaving(true);
    try {
      await client.req('/api/workspaces/file/write', {
        method: 'POST',
        body: JSON.stringify({
          workspace_root: workspaceRoot,
          path: cleanPath,
          content: '',
        }),
      });
      setShowNewFile(false);
      setNewFilePath('');
      await onRefreshTree();
      onSelectFile(cleanPath);
      setEditing(true);
    } catch (err: any) {
      setErrMsg(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleLineClick = (ln: number, shift: boolean) => {
    if (shift && selStart !== null) {
      const a = Math.min(selStart, ln);
      const b = Math.max(selStart, ln);
      setSelStart(a);
      setSelEnd(b);
    } else {
      setSelStart(ln);
      setSelEnd(ln);
    }
  };

  const sendRangeToAi = () => {
    if (!activeFilePath) return;
    const s = selStart ?? 1;
    const e = selEnd ?? Math.min(lines.length, s + 25);
    const snippet = lines.slice(Math.max(0, s - 1), e).join('\n');
    onSendSnippetToChat(
      `\`${activeFilePath}\` (${s}–${e}-qatorlar) bo'yicha o'zgartirish kiriting:\n\`\`\`\n${snippet}\n\`\`\`\n`,
    );
  };

  return (
    <aside className="code-panel-drawer" data-testid="workspace-code-panel" aria-label="Kod va Fayl oynasi">
      <div className="code-panel-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <FileCode2 size={15} color="var(--accent-blue)" />
          <strong style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {activeFilePath || 'Kod / Fayllar'}
          </strong>
          {lang && <span className="badge">{lang}</span>}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {workspaceRoot && (
            <>
              {activeChanged?.unifiedDiff && (
                <button
                  type="button"
                  className={`pill-btn ${viewMode === 'diff' ? 'primary' : ''}`}
                  style={{ minHeight: 26, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => setViewMode(viewMode === 'diff' ? 'code' : 'diff')}
                >
                  <GitCompareArrows size={12} /> {viewMode === 'diff' ? 'Kod' : 'Diff'}
                </button>
              )}

              {activeFilePath && !editing && (
                <button
                  type="button"
                  data-testid="code-edit-toggle-btn"
                  className="pill-btn"
                  style={{ minHeight: 26, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => {
                    setViewMode('code');
                    setEditing(true);
                  }}
                >
                  <Edit3 size={12} /> Tahrirlash
                </button>
              )}

              {editing && (
                <button
                  type="button"
                  data-testid="code-save-btn"
                  className="pill-btn primary"
                  style={{ minHeight: 26, padding: '0 9px', fontSize: 11.5 }}
                  disabled={saving}
                  onClick={handleSave}
                >
                  <Save size={12} /> Saqlash
                </button>
              )}

              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 26, padding: '0 8px', fontSize: 11.5 }}
                title="Yangi fayl yaratish"
                onClick={() => setShowNewFile(!showNewFile)}
              >
                <FilePlus2 size={12} />
              </button>

              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 26, padding: '0 8px', fontSize: 11.5 }}
                title="Fayl daraxtini yangilash"
                onClick={onRefreshTree}
              >
                <RefreshCw size={12} />
              </button>
            </>
          )}

          <button type="button" className="pill-btn" style={{ minHeight: 26, padding: '0 8px' }} aria-label="Kod panelini yopish" onClick={onClose}>
            <X size={13} />
          </button>
        </div>
      </div>

      {changedPaths.length > 0 && (
        <div className="changed-file-tabs">
          {changedPaths.map((p) => {
            const info = changedFiles[p];
            const base = p.split('/').pop() || p;
            return (
              <button
                key={p}
                type="button"
                className={`changed-file-chip ${p === activeFilePath ? 'active' : ''}`}
                onClick={() => {
                  onSelectFile(p);
                  if (info?.unifiedDiff) setViewMode('diff');
                }}
              >
                <span>{base}</span>
                {(info?.addedLines || info?.removedLines) ? (
                  <span className="num-tabular" style={{ fontSize: 11, color: 'var(--ok)' }}>
                    +{info.addedLines ?? 0}/-{info.removedLines ?? 0}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      {showNewFile && workspaceRoot && (
        <form onSubmit={handleCreateFile} style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', display: 'flex', gap: 6 }}>
          <input
            className="studio-input"
            value={newFilePath}
            onChange={(e) => setNewFilePath(e.target.value)}
            placeholder="Nisbiy yo'l (masalan: src/helper.ts)"
          />
          <button type="submit" className="pill-btn primary" style={{ minHeight: 30 }} disabled={!newFilePath.trim()}>
            Yaratish
          </button>
        </form>
      )}

      {!workspaceRoot ? (
        <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>
          <div style={{ display: 'grid', gap: 10, justifyItems: 'center' }}>
            <FolderOpen size={28} color="var(--accent-blue)" />
            <div>Loyiha papkasi tanlanganda AI yozayotgan fayllar, qatorlar va diff shu yerda jonli ko&apos;rinadi.</div>
            <button type="button" className="pill-btn primary" onClick={onPickWorkspace}>
              Loyiha papkasini tanlash
            </button>
          </div>
        </div>
      ) : (
        <div className="code-panel-body">
          <div className="code-mini-tree">
            {tree ? (
              <MiniTreeNode node={tree} depth={0} activePath={activeFilePath} onSelect={onSelectFile} />
            ) : (
              <div style={{ padding: 10, fontSize: 12, color: 'var(--text-muted)' }}>Fayllar yuklanmoqda...</div>
            )}
          </div>

          <div className="code-viewport">
            {errMsg && <div style={{ padding: '8px 12px', color: 'var(--danger)', fontSize: 12 }}>{errMsg}</div>}
            {statusMsg && <div style={{ padding: '6px 12px', color: 'var(--ok)', fontSize: 12 }}>{statusMsg}</div>}

            {!activeFilePath ? (
              <div style={{ padding: 24, color: 'var(--text-muted)', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
                <Code2 size={16} /> Chap daraxtdan faylni tanlang yoki agent kod yozishini kuting.
              </div>
            ) : loading ? (
              <div style={{ padding: 16, color: 'var(--text-muted)', fontSize: 12.5 }}>Fayl o&apos;qilmoqda...</div>
            ) : viewMode === 'diff' && activeChanged?.unifiedDiff ? (
              <pre className="diff-view" style={{ border: 'none', maxHeight: 'none', margin: 0, height: '100%' }}>
                {activeChanged.unifiedDiff.split('\n').map((l, i) => (
                  <div
                    key={i}
                    className={l.startsWith('+') && !l.startsWith('+++') ? 'diff-line-add' : l.startsWith('-') && !l.startsWith('---') ? 'diff-line-del' : ''}
                  >
                    {l}
                  </div>
                ))}
              </pre>
            ) : editing ? (
              <textarea
                data-testid="code-editor-textarea"
                className="code-editor-textarea"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    handleSave();
                  }
                }}
                spellCheck={false}
              />
            ) : (
              <>
                {selStart !== null && (
                  <div className="line-action-bar">
                    <span className="num-tabular" style={{ fontSize: 12 }}>
                      Tanlangan: {selStart}{selEnd && selEnd !== selStart ? `–${selEnd}` : ''}-qator
                    </span>
                    <button
                      type="button"
                      className="pill-btn primary"
                      style={{ minHeight: 24, padding: '0 10px', fontSize: 11.5 }}
                      onClick={sendRangeToAi}
                    >
                      <Sparkles size={12} /> AI ga yuborish
                    </button>
                  </div>
                )}
                <div className="code-viewer-lines" data-testid="code-viewer-lines">
                  {lines.map((lnText, idx) => {
                    const lineNo = idx + 1;
                    const isSel = selStart !== null && selEnd !== null && lineNo >= selStart && lineNo <= selEnd;
                    const isAi =
                      highlightRange !== null &&
                      lineNo >= highlightRange.start &&
                      lineNo <= highlightRange.end;
                    return (
                      <div
                        key={lineNo}
                        className={`code-line-row ${isSel ? 'selected' : ''} ${isAi ? 'ai-highlight' : ''}`}
                        onClick={(ev) => handleLineClick(lineNo, ev.shiftKey)}
                      >
                        <span className="code-line-num">{lineNo}</span>
                        <span
                          className="code-line-text hljs"
                          dangerouslySetInnerHTML={{ __html: renderHighlightedLine(lnText, lang) }}
                        />
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </aside>
  );
};

const MiniTreeNode: React.FC<{
  node: FolderTreeNode;
  depth: number;
  activePath: string | null;
  onSelect: (rel: string) => void;
}> = ({ node, depth, activePath, onSelect }) => {
  const [open, setOpen] = useState(depth < 2);
  const isDir = node.kind === 'dir';
  const active = !isDir && activePath === node.relative_path;

  return (
    <div>
      <button
        type="button"
        className={`mini-tree-item ${active ? 'active' : ''}`}
        style={{ paddingLeft: depth * 10 + 8 }}
        onClick={() => (isDir ? setOpen(!open) : onSelect(node.relative_path))}
      >
        {isDir ? (
          open ? <ChevronDown size={12} /> : <ChevronRight size={12} />
        ) : (
          <span style={{ width: 12 }} />
        )}
        {isDir ? (
          <Folder size={13} color="var(--accent-blue)" />
        ) : (
          <FileCode2 size={13} color={active ? 'var(--accent-blue)' : 'var(--text-muted)'} />
        )}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.name}</span>
      </button>
      {isDir &&
        open &&
        node.children.map((c) => (
          <MiniTreeNode key={c.relative_path} node={c} depth={depth + 1} activePath={activePath} onSelect={onSelect} />
        ))}
    </div>
  );
};
