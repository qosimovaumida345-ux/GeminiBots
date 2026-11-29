import React, { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, LogOut, ShieldCheck, X } from 'lucide-react';
import type { RuntimeApiClient } from '../lib/runtime';

export interface GoogleAuthStatus {
  configured: boolean;
  builtin?: boolean;
  client_id_masked: string | null;
  has_client_secret: boolean;
  signed_in: boolean;
  user: {
    sub: string;
    email: string;
    name: string;
    picture?: string | null;
    email_verified?: boolean | null;
  } | null;
  pending: boolean;
  last_error: string | null;
}

interface Props {
  client: RuntimeApiClient;
  status: GoogleAuthStatus | null;
  onStatusChange: (next: GoogleAuthStatus) => void;
  onClose: () => void;
}

const GoogleMark: React.FC = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
    <path
      fill="#4285F4"
      d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
    />
    <path
      fill="#34A853"
      d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"
    />
    <path
      fill="#FBBC05"
      d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"
    />
    <path
      fill="#EA4335"
      d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
    />
  </svg>
);

export const GoogleAuthModal: React.FC<Props> = ({
  client,
  status,
  onStatusChange,
  onClose,
}) => {
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [fallbackAuthUrl, setFallbackAuthUrl] = useState('');
  const [avatarFailed, setAvatarFailed] = useState(false);

  useEffect(() => {
    setAvatarFailed(false);
  }, [status?.user?.picture]);

  useEffect(() => {
    if (!status?.pending) return;
    const timer = window.setInterval(async () => {
      try {
        const res = await client.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status');
        onStatusChange(res.auth);
        if (res.auth.signed_in || !res.auth.pending) {
          window.clearInterval(timer);
          if (res.auth.signed_in) {
            setMessage('Google account connected successfully.');
            setFallbackAuthUrl('');
          } else if (res.auth.last_error) {
            setMessage(res.auth.last_error);
          }
        }
      } catch {}
    }, 1200);
    return () => window.clearInterval(timer);
  }, [client, status?.pending, onStatusChange]);

  const handleSaveCustomConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clientId.trim()) return;
    setBusy(true);
    setMessage('');
    try {
      const res = await client.req<{ auth: GoogleAuthStatus }>('/api/auth/google/config', {
        method: 'POST',
        body: JSON.stringify({
          client_id: clientId.trim(),
          client_secret: clientSecret.trim() || undefined,
        }),
      });
      onStatusChange(res.auth);
      setClientSecret('');
      setMessage('Desktop OAuth credentials saved.');
    } catch (err: any) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleOneClickSignIn = async () => {
    setBusy(true);
    setMessage('');
    try {
      const res = await client.req<{
        started: { auth_url: string; redirect_uri: string; state: string };
      }>('/api/auth/google/start', { method: 'POST', body: JSON.stringify({}) });
      setFallbackAuthUrl(res.started.auth_url);
      const st = await client.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status');
      onStatusChange(st.auth);
      setMessage('Google sign-in opened in your browser. This window will update automatically once approved.');
    } catch (err: any) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    try {
      const res = await client.req<{ auth: GoogleAuthStatus }>('/api/auth/google/logout', {
        method: 'POST',
      });
      onStatusChange(res.auth);
      setMessage('Signed out and local session cleared.');
    } catch (err: any) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Sign in with Google">
      <div className="modal-dialog" style={{ display: 'grid', gap: 16, maxWidth: 460 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <GoogleMark />
            <h3 style={{ margin: 0 }}>Gemini Bots Account</h3>
          </div>
          <button type="button" className="pill-btn" aria-label="Close" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        {status?.signed_in && status.user ? (
          <div className="panel-card" style={{ display: 'grid', gap: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              {status.user.picture && !avatarFailed ? (
                <img
                  src={status.user.picture}
                  alt={status.user.name}
                  referrerPolicy="no-referrer"
                  onError={() => setAvatarFailed(true)}
                  style={{ width: 44, height: 44, borderRadius: '50%', objectFit: 'cover' }}
                />
              ) : (
                <div className="avatar-fallback" style={{ width: 44, height: 44, fontSize: 16 }}>
                  {status.user.name.slice(0, 1).toUpperCase()}
                </div>
              )}
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <strong>{status.user.name}</strong>
                  <CheckCircle2 size={14} color="var(--ok)" />
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{status.user.email}</div>
              </div>
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              <ShieldCheck size={13} style={{ verticalAlign: 'middle', marginRight: 5, color: 'var(--ok)' }} />
              Session tokens are encrypted on your machine via Windows DPAPI.
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="pill-btn" onClick={handleLogout} disabled={busy}>
                <LogOut size={14} /> Sign Out
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 14 }}>
            <p style={{ margin: 0, fontSize: 13.5, color: 'var(--text-muted)' }}>
              Sign in with one click using your Google account. Credentials and tokens stay encrypted locally via Windows DPAPI.
            </p>

            <button
              type="button"
              className="pill-btn primary"
              data-testid="start-google-login-btn"
              style={{ justifyContent: 'center', minHeight: 42, fontSize: 14, fontWeight: 500 }}
              disabled={busy || !status?.configured}
              onClick={handleOneClickSignIn}
            >
              <GoogleMark />
              <span>{status?.pending ? 'Waiting for browser confirmation...' : 'Sign in with Google'}</span>
            </button>

            {!status?.configured && (
              <details style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                <summary style={{ cursor: 'pointer' }}>Developer build: configure OAuth client</summary>
                <form onSubmit={handleSaveCustomConfig} style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                  <input
                    data-testid="google-client-id-input"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                    placeholder="Google Desktop Client ID"
                    className="studio-input"
                  />
                  <input
                    type="password"
                    data-testid="google-client-secret-input"
                    value={clientSecret}
                    onChange={(e) => setClientSecret(e.target.value)}
                    placeholder="Client Secret (optional)"
                    className="studio-input"
                  />
                  <button type="submit" className="pill-btn" disabled={busy || !clientId.trim()}>
                    Save
                  </button>
                </form>
              </details>
            )}
          </div>
        )}

        {(message || status?.last_error) && (
          <div style={{ fontSize: 12.5, color: status?.last_error ? 'var(--danger)' : 'var(--accent-blue)' }}>
            {message || status?.last_error}
          </div>
        )}

        {fallbackAuthUrl && (
          <a
            href={fallbackAuthUrl}
            target="_blank"
            rel="noreferrer"
            style={{ fontSize: 12, color: 'var(--accent-blue)', display: 'inline-flex', alignItems: 'center', gap: 4 }}
          >
            <ExternalLink size={12} /> Click here if browser did not open automatically
          </a>
        )}
      </div>
    </div>
  );
};
