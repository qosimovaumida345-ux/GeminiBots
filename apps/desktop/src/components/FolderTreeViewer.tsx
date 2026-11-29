import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Folder, FileText, Code } from 'lucide-react';
import type { FolderTreeNode } from '../lib/runtime';

interface Props {
  tree: FolderTreeNode;
  onOpenFile?: (relativePath: string) => void;
}

export const FolderTreeViewer: React.FC<Props> = ({ tree, onOpenFile }) => {
  const [showRaw, setShowRaw] = useState(false);

  if (showRaw) {
    return (
      <div className="panel-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
          <strong>Project Structure (Raw JSON)</strong>
          <button type="button" className="pill-btn" onClick={() => setShowRaw(false)}>
            Tree View
          </button>
        </div>
        <pre className="diff-view">{JSON.stringify(tree, null, 2)}</pre>
      </div>
    );
  }

  return (
    <div className="panel-card" data-testid="folder-tree-viewer">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
        <strong style={{ fontSize: 13, minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>Project Structure: {tree.name}</strong>
        <button type="button" className="pill-btn" onClick={() => setShowRaw(true)}>
          <Code size={13} /> Raw JSON
        </button>
      </div>
      <TreeNodeRow node={tree} depth={0} onOpenFile={onOpenFile} />
    </div>
  );
};

const TreeNodeRow: React.FC<{ node: FolderTreeNode; depth: number; onOpenFile?: (p: string) => void }> = ({
  node,
  depth,
  onOpenFile,
}) => {
  const [expanded, setExpanded] = useState(depth < 2);
  const [copied, setCopied] = useState(false);
  const isDir = node.kind === 'dir';

  const copyPath = (e: React.MouseEvent) => {
    e.stopPropagation();
    navigator.clipboard?.writeText(node.relative_path).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };

  return (
    <div>
      <div
        className="tree-node-row"
        style={{ paddingLeft: depth * 14 + 6, cursor: isDir ? 'pointer' : 'default' }}
        onClick={() => isDir && setExpanded(!expanded)}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flex: 1 }}>
          {isDir ? (
            expanded ? <ChevronDown size={14} style={{ flexShrink: 0 }} /> : <ChevronRight size={14} style={{ flexShrink: 0 }} />
          ) : (
            <span style={{ width: 14, flexShrink: 0 }} />
          )}
          {isDir ? (
            <Folder size={14} color="var(--accent-blue)" style={{ flexShrink: 0 }} />
          ) : (
            <FileText size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          )}
          <span style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{node.name}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {!isDir && node.size_bytes !== null && (
            <span style={{ fontSize: 11, color: 'var(--text-subtle)' }}>{node.size_bytes} B</span>
          )}
          <button type="button" className="pill-btn" style={{ height: 22, padding: '0 6px', fontSize: 11 }} onClick={copyPath}>
            <Copy size={11} /> {copied ? 'Copied' : 'Copy Path'}
          </button>
          {!isDir && onOpenFile && (
            <button
              type="button"
              className="pill-btn"
              style={{ height: 22, padding: '0 6px', fontSize: 11 }}
              onClick={() => onOpenFile(node.relative_path)}
            >
              Open
            </button>
          )}
        </div>
      </div>
      {isDir && expanded && node.children.map((c) => <TreeNodeRow key={c.relative_path} node={c} depth={depth + 1} onOpenFile={onOpenFile} />)}
    </div>
  );
};
