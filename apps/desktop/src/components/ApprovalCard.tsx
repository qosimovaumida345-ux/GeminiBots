import React, { useEffect } from 'react';
import { ShieldAlert, Check, Globe, ShieldCheck, Ban, X, Image as ImageIcon } from 'lucide-react';
import type { ApprovalDecisionScope, ApprovalRequestPayload } from '../lib/runtime';
import { useI18n } from '../lib/i18n';

interface Props {
  approval: ApprovalRequestPayload;
  onDecide: (approve: boolean, decisionScope?: ApprovalDecisionScope) => void;
}

export const ApprovalCard: React.FC<Props> = ({ approval, onDecide }) => {
  const { t } = useI18n();
  const isBrowserProfilePrompt =
    approval.approval_kind === 'browser_profile_access' || Boolean(approval.browser_profile);
  const isImageGenPrompt =
    approval.approval_kind === 'image_generation' || approval.tool_name === 'generate_image';

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.altKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        onDecide(true, isBrowserProfilePrompt ? 'allow_once' : undefined);
      } else if (e.altKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        onDecide(false, isBrowserProfilePrompt ? 'deny' : undefined);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onDecide, isBrowserProfilePrompt]);

  const prof = approval.browser_profile;
  const familyLabel = prof?.browser_family
    ? prof.browser_family.charAt(0).toUpperCase() + prof.browser_family.slice(1)
    : 'Browser';

  return (
    <div className="approval-card" data-testid="approval-card" role="region" aria-label="Approval Request Card">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          {isBrowserProfilePrompt ? (
            <Globe size={18} color="var(--accent-blue)" style={{ flexShrink: 0 }} />
          ) : isImageGenPrompt ? (
            <ImageIcon size={18} color="#f4f4f5" style={{ flexShrink: 0 }} />
          ) : (
            <ShieldAlert size={18} color="var(--text)" style={{ flexShrink: 0 }} />
          )}
          <strong>
            {isBrowserProfilePrompt
              ? 'Browser Profile Permission Required'
              : isImageGenPrompt
                ? 'Confirm Image Generation'
                : `${t('approval.title')}: ${approval.tool_name}`}
          </strong>
          <span className="badge">{approval.bot_name}</span>
          {isImageGenPrompt && <span className="badge">Nano Banana</span>}
        </div>
        {approval.stale && <span className="badge danger">Stale (File modified externally)</span>}
      </div>

      {isImageGenPrompt && (
        <div
          data-testid="approval-image-gen-box"
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            background: 'rgba(255, 255, 255, 0.04)',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            marginBottom: 10,
            fontSize: 12.5,
            display: 'grid',
            gap: 4,
          }}
        >
          <div style={{ color: 'var(--text)', fontWeight: 500 }}>
            Image generation request via <code>gemini-web-image</code>
          </div>
          {approval.external_target && (
            <div style={{ color: 'var(--text-muted)' }}>
              Target: <code>{approval.external_target}</code>
            </div>
          )}
        </div>
      )}

      {isBrowserProfilePrompt && prof && (
        <div
          data-testid="approval-browser-profile-box"
          style={{
            padding: '8px 10px',
            borderRadius: 9,
            background: 'var(--chrome)',
            border: '1px solid var(--border)',
            marginBottom: 10,
            fontSize: 12.5,
            display: 'grid',
            gap: 3,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="badge blue">{familyLabel}</span>
            <strong>{prof.name}</strong>
            {prof.profile_directory && (
              <span className="badge" style={{ fontFamily: 'var(--font-mono)' }}>
                {prof.profile_directory}
              </span>
            )}
          </div>
          {prof.account_email && (
            <div style={{ color: 'var(--text-muted)' }}>
              Signed-in profile email: <code>{prof.account_email}</code>
            </div>
          )}
          <div style={{ color: 'var(--text-subtle)', fontSize: 11.5 }}>
            Choose whether <strong>{approval.bot_name}</strong> can use this browser profile once or every time.
          </div>
        </div>
      )}

      <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginBottom: 10, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 }}>
        <div style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}><strong>Goal:</strong> {approval.goal}</div>
        <div style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}><strong>Workspace:</strong> <code className="privacy-sensitive">{approval.workspace_root}</code></div>
        {approval.files.length > 0 && (
          <div style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}><strong>Files:</strong> {approval.files.map((f) => <code key={f} style={{ marginRight: 6 }}>{f}</code>)}</div>
        )}
        {approval.external_target && <div style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}><strong>External target:</strong> {approval.external_target}</div>}
        {approval.estimated_cost_usd !== null && (
          <div><strong>Estimated cost:</strong> ${approval.estimated_cost_usd.toFixed(4)}</div>
        )}
        <div style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}><strong>Parameter hash:</strong> <code>{approval.approval_hash.slice(0, 16)}...</code></div>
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

      {isBrowserProfilePrompt ? (
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="pill-btn"
            data-testid="approval-deny-always-btn"
            onClick={() => onDecide(false, 'deny_always')}
          >
            <Ban size={14} /> Deny Always
          </button>
          <button
            type="button"
            className="pill-btn"
            data-testid="approval-reject-btn"
            onClick={() => onDecide(false, 'deny')}
          >
            <X size={14} /> Deny Once (Alt+R)
          </button>
          <button
            type="button"
            className="pill-btn"
            data-testid="approval-approve-btn"
            disabled={approval.stale}
            onClick={() => onDecide(true, 'allow_once')}
          >
            <Check size={14} /> Allow Once (Alt+A)
          </button>
          <button
            type="button"
            className="pill-btn primary"
            data-testid="approval-always-allow-btn"
            disabled={approval.stale}
            onClick={() => onDecide(true, 'always_allow')}
          >
            <ShieldCheck size={14} /> {t('approval.alwaysAllow')}
          </button>
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <button type="button" className="pill-btn" data-testid="approval-reject-btn" onClick={() => onDecide(false)}>
            <X size={14} /> {t('approval.deny')} (Alt+R)
          </button>
          <button
            type="button"
            className="pill-btn"
            data-testid="approval-allow-session-btn"
            disabled={approval.stale}
            onClick={() => onDecide(true, 'always_allow')}
          >
            <ShieldCheck size={14} /> {t('approval.allowSession')}
          </button>
          <button
            type="button"
            className="pill-btn primary"
            data-testid="approval-approve-btn"
            disabled={approval.stale}
            onClick={() => onDecide(true)}
          >
            <Check size={14} /> {t('approval.approve')} (Alt+A)
          </button>
        </div>
      )}
    </div>
  );
};
