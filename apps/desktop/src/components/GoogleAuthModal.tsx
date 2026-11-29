import React, { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, LogOut, ShieldCheck, X } from 'lucide-react';
import type { RuntimeApiClient } from '../lib/runtime';

export interface GoogleAuthStatus {
  configured: boolean;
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
  <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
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

  useEffect(() => {
    if (!status?.pending) return;
    const timer = window.setInterval(async () => {
      try {
        const res = await client.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status');
        onStatusChange(res.auth);
        if (res.auth.signed_in || !res.auth.pending) {
          window.clearInterval(timer);
          if (res.auth.signed_in) {
            setMessage('Google akkaunt muvaffaqiyatli ulandi.');
            setFallbackAuthUrl('');
          } else if (res.auth.last_error) {
            setMessage(res.auth.last_error);
          }
        }
      } catch {}
    }, 1200);
    return () => window.clearInterval(timer);
  }, [client, status?.pending, onStatusChange]);

  const handleSaveConfig = async (e: React.FormEvent) => {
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
      setMessage('Desktop OAuth kalitlari Windows DPAPI bilan lokal shifrlab saqlandi.');
    } catch (err: any) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleStartLogin = async () => {
    setBusy(true);
    setMessage('');
    try {
      if (clientId.trim()) {
        const saved = await client.req<{ auth: GoogleAuthStatus }>('/api/auth/google/config', {
          method: 'POST',
          body: JSON.stringify({
            client_id: clientId.trim(),
            client_secret: clientSecret.trim() || undefined,
          }),
        });
        onStatusChange(saved.auth);
        setClientSecret('');
      }
      const res = await client.req<{
        started: { auth_url: string; redirect_uri: string; state: string };
      }>('/api/auth/google/start', { method: 'POST', body: JSON.stringify({}) });
      setFallbackAuthUrl(res.started.auth_url);
      const st = await client.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status');
      onStatusChange(st.auth);
      setMessage('Brauzeringizda Google kirish oynasi ochildi. Tasdiqlangandan keyin bu oyna avtomatik yangilanadi.');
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
      setMessage('Google sessiyasi lokal bazadan o‘chirildi.');
    } catch (err: any) {
      setMessage(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Google Desktop OAuth kirish">
      <div className="modal-dialog" style={{ display: 'grid', gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <GoogleMark />
            <h3 style={{ margin: 0 }}>Google bilan kirish (Serversiz Desktop OAuth)</h3>
          </div>
          <button type="button" className="pill-btn" aria-label="Yopish" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
          <ShieldCheck size={14} style={{ verticalAlign: 'middle', marginRight: 6, color: 'var(--ok)' }} />
          Hech qanday tashqi server kerak emas: OAuth 2.0 PKCE to‘g‘ridan-to‘g‘ri kompyuteringizdagi{' '}
          <code>http://127.0.0.1</code> loopback portida ishlaydi va tokenlar Windows DPAPI bilan shifrlanadi.
        </div>

        {status?.signed_in && status.user ? (
          <div className="panel-card" style={{ display: 'grid', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              {status.user.picture ? (
                <img
                  src={status.user.picture}
                  alt={status.user.name}
                  style={{ width: 42, height: 42, borderRadius: '50%' }}
                />
              ) : (
                <div className="avatar-fallback">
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
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="pill-btn" onClick={handleLogout} disabled={busy}>
                <LogOut size={14} /> Akkauntdan chiqish
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSaveConfig} style={{ display: 'grid', gap: 12 }}>
            <div className="panel-card" style={{ fontSize: 12.5, color: 'var(--text-muted)', display: 'grid', gap: 4 }}>
              <strong style={{ color: 'var(--text)' }}>Google Cloud Console&apos;da 3 qadamli sozlash:</strong>
              <div>1. Google Cloud Console &rarr; APIs &amp; Services &rarr; Credentials &rarr; Create OAuth client ID</div>
              <div>2. Application type: <strong>Desktop app</strong> ni tanlang (Redirect URI kiritish shart emas!)</div>
              <div>3. Olingan Client ID (va ixtiyoriy Client Secret) ni shu yerga kiriting:</div>
            </div>

            {status?.configured && (
              <div style={{ fontSize: 12, color: 'var(--ok)' }}>
                Saqlangan Client ID: <code>{status.client_id_masked}</code>
                {status.has_client_secret ? ' | Client Secret: shifrlangan' : ''}
              </div>
            )}

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Google Desktop Client ID</span>
              <input
                data-testid="google-client-id-input"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                placeholder="1234567890-xxxx.apps.googleusercontent.com"
                className="studio-input"
              />
            </label>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Google Desktop Client Secret (ixtiyoriy, DPAPI shifrlanadi)
              </span>
              <input
                type="password"
                data-testid="google-client-secret-input"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                placeholder="GOCSPX-..."
                className="studio-input"
              />
            </label>

            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <button type="submit" className="pill-btn" disabled={busy || !clientId.trim()}>
                Kalitlarni saqlash
              </button>
              <button
                type="button"
                className="pill-btn primary"
                data-testid="start-google-login-btn"
                disabled={busy || (!status?.configured && !clientId.trim())}
                onClick={handleStartLogin}
              >
                <GoogleMark /> {status?.pending ? 'Brauzerda tasdiqlanmoqda...' : 'Google bilan kirish'}
              </button>
            </div>
          </form>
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
            <ExternalLink size={12} /> Agar brauzer ochilmagan bo‘lsa, shu havolani bosing
          </a>
        )}
      </div>
    </div>
  );
};
