import React, { useEffect } from 'react';
import { ShieldAlert, Check, X } from 'lucide-react';
import type { ApprovalRequestPayload } from '../lib/runtime';

interface Props {
  approval: ApprovalRequestPayload;
  onDecide: (approve: boolean) => void;
}

export const ApprovalCard: React.FC<Props> = ({ approval, onDecide }) => {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.altKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        onDecide(true);
      } else if (e.altKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        onDecide(false);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onDecide]);

  return (
    <div className="approval-card" data-testid="approval-card" role="region" aria-label="Ruxsat tasdiqlash kartasi">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ShieldAlert size={18} color="var(--accent-violet)" />
          <strong>Tasdiq talab qilinadi: {approval.tool_name}</strong>
          <span className="badge violet">{approval.bot_name}</span>
        </div>
        {approval.stale && <span className="badge danger">Fayl tashqaridan o&apos;zgargan (Eskirgan)</span>}
      </div>

      <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 10, display: 'grid', gap: 4 }}>
        <div><strong>Maqsad:</strong> {approval.goal}</div>
        <div><strong>Ish papkasi:</strong> <code>{approval.workspace_root}</code></div>
        {approval.files.length > 0 && (
          <div><strong>Fayllar:</strong> {approval.files.map((f) => <code key={f} style={{ marginRight: 6 }}>{f}</code>)}</div>
        )}
        {approval.external_target && <div><strong>Tashqi manzil:</strong> {approval.external_target}</div>}
        {approval.estimated_cost_usd !== null && (
          <div><strong>Taxminiy xarajat:</strong> ${approval.estimated_cost_usd.toFixed(4)}</div>
        )}
        <div><strong>Parametr hash:</strong> <code>{approval.approval_hash.slice(0, 16)}...</code></div>
      </div>

      {approval.command_preview && (
        <pre className="diff-view" style={{ marginBottom: 10 }}>{approval.command_preview}</pre>
      )}

      {approval.diff_preview && (
        <div className="diff-view" style={{ marginBottom: 12 }}>
          {approval.diff_preview.split('\n').map((line, i) => (
            <div
              key={i}
              className={
                line.startsWith('+') && !line.startsWith('+++')
                  ? 'diff-line-add'
                  : line.startsWith('-') && !line.startsWith('---')
                    ? 'diff-line-del'
                    : ''
              }
            >
              {line}
            </div>
          ))}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" className="pill-btn" data-testid="approval-reject-btn" onClick={() => onDecide(false)}>
          <X size={14} /> Rad etish (Alt+R)
        </button>
        <button
          type="button"
          className="pill-btn primary"
          data-testid="approval-approve-btn"
          disabled={approval.stale}
          onClick={() => onDecide(true)}
        >
          <Check size={14} /> Tasdiqlash (Alt+A)
        </button>
      </div>
    </div>
  );
};
