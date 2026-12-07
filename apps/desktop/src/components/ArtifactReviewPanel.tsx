import React, { useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  GitPullRequestDraft,
  MessageSquare,
  RotateCcw,
} from 'lucide-react';
import type { WorkspaceArtifactRecord } from '../lib/runtime';
import { renderSafeMarkdown } from '../lib/markdown';
import { useI18n } from '../lib/i18n';

interface Props {
  artifact: WorkspaceArtifactRecord;
  busy?: boolean;
  defaultExpanded?: boolean;
  onReview?: (artifactId: string, decision: 'approve' | 'request_changes', note?: string) => void;
}

export const ArtifactReviewPanel: React.FC<Props> = ({
  artifact,
  busy = false,
  defaultExpanded,
  onReview,
}) => {
  const { t } = useI18n();
  const isPending = artifact.status === 'pending_review' || artifact.request_feedback;
  const [expanded, setExpanded] = useState<boolean>(
    defaultExpanded !== undefined ? defaultExpanded : isPending,
  );
  const [note, setNote] = useState('');

  const statusTone =
    artifact.status === 'approved'
      ? 'ok'
      : artifact.status === 'changes_requested'
        ? 'danger'
        : isPending
          ? 'warn'
          : '';

  const statusLabel =
    artifact.status === 'approved'
      ? 'Approved'
      : artifact.status === 'changes_requested'
        ? 'Changes Requested'
        : isPending
          ? 'Pending Approval'
          : 'Draft';

  return (
    <div
      className="artifact-review-card"
      data-testid={`artifact-review-card-${artifact.id}`}
      role="region"
      aria-label={`${t('artifact.title')}: ${artifact.title}`}
    >
      <div className="artifact-review-header">
        <button
          type="button"
          className="artifact-review-toggle"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          {artifact.artifact_type === 'plan' ? (
            <GitPullRequestDraft size={15} color="var(--accent-blue)" />
          ) : (
            <FileText size={15} color="var(--text-muted)" />
          )}
          <span className="artifact-review-title">{artifact.title}</span>
        </button>

        <div className="artifact-review-badges">
          <span className="badge">{artifact.artifact_type}</span>
          <span className="badge">v{artifact.version}</span>
          <span className={`badge ${statusTone}`} data-testid={`artifact-status-${artifact.id}`}>
            {statusLabel}
          </span>
        </div>
      </div>

      {artifact.summary && (
        <div className="artifact-review-summary">{artifact.summary}</div>
      )}

      {artifact.feedback_note && (
        <div className="artifact-review-feedback-note">
          <MessageSquare size={12} />
          <span>{artifact.feedback_note}</span>
        </div>
      )}

      {expanded && (
        <div
          className="artifact-review-body markdown-body"
          dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(artifact.content_md) }}
        />
      )}

      {isPending && onReview && (
        <div className="artifact-review-actions">
          <input
            type="text"
            className="studio-input"
            placeholder="Optional review note (e.g. skip migration or keep tests separate)..."
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
            data-testid={`artifact-note-${artifact.id}`}
          />
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="pill-btn"
              disabled={busy}
              data-testid={`artifact-request-changes-${artifact.id}`}
              onClick={() => onReview(artifact.id, 'request_changes', note)}
            >
              <RotateCcw size={13} /> Request Changes
            </button>
            <button
              type="button"
              className="pill-btn primary"
              disabled={busy}
              data-testid={`artifact-approve-${artifact.id}`}
              onClick={() => onReview(artifact.id, 'approve', note)}
            >
              <CheckCircle2 size={13} /> {busy ? 'Applying...' : 'Approve & Proceed'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
