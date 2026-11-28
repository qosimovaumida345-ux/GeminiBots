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
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
          <strong>Papka tuzilmasi (Asl JSON)</strong>
          <button type="button" className="pill-btn" onClick={() => setShowRaw(false)}>
            Daraxtga qaytish
          </button>
        </div>
        <pre className="diff-view">{JSON.stringify(tree, null, 2)}</pre>
      </div>
    );
  }

  return (
    <div className="panel-card" data-testid="folder-tree-viewer">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <strong style={{ fontSize: 13 }}>Loyiha tuzilmasi: {tree.name}</strong>
        <button type="button" className="pill-btn" onClick={() => setShowRaw(true)}>
          <Code size={13} /> Asl kodni ko&apos;rish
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {isDir ? (
            expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />
          ) : (
            <span style={{ width: 14 }} />
          )}
          {isDir ? <Folder size={14} color="var(--accent-blue)" /> : <FileText size={14} color="var(--text-muted)" />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.name}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {!isDir && node.size_bytes !== null && (
            <span style={{ fontSize: 11, color: 'var(--text-subtle)' }}>{node.size_bytes} B</span>
          )}
          <button type="button" className="pill-btn" style={{ height: 22, padding: '0 6px', fontSize: 11 }} onClick={copyPath}>
            <Copy size={11} /> {copied ? 'Nusxalandi' : 'Yo‘l'}
          </button>
          {!isDir && onOpenFile && (
            <button
              type="button"
              className="pill-btn"
              style={{ height: 22, padding: '0 6px', fontSize: 11 }}
              onClick={() => onOpenFile(node.relative_path)}
            >
              Ochish
            </button>
          )}
        </div>
      </div>
      {isDir && expanded && node.children.map((c) => <TreeNodeRow key={c.relative_path} node={c} depth={depth + 1} onOpenFile={onOpenFile} />)}
    </div>
  );
};
