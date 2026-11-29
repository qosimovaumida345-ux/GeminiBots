import React, { useState } from 'react';
import { Save, Download, ShieldCheck, UserCheck, Moon } from 'lucide-react';
import type { RuntimeApiClient } from '../lib/runtime';
import type { GoogleAuthStatus } from './GoogleAuthModal';
import { StudioSelect } from './StudioSelect';

interface Props {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  globalSystemPrompt: string;
  workspaceSystemPrompt: string;
  fontMode: 'sans' | 'serif' | 'mono';
  fontSize: string;
  reducedMotion: boolean;
  googleAuthStatus: GoogleAuthStatus | null;
  onOpenGoogleAuth: () => void;
  onSavePrompt: (scope: string, text: string) => Promise<void>;
  onChangeAppearance: (key: string, val: string) => Promise<void>;
}

export const SettingsView: React.FC<Props> = ({
  client,
  workspaceRoot,
  globalSystemPrompt,
  workspaceSystemPrompt,
  fontMode,
  fontSize,
  reducedMotion,
  googleAuthStatus,
  onOpenGoogleAuth,
  onSavePrompt,
  onChangeAppearance,
}) => {
  const [scopeTab, setScopeTab] = useState<'global' | 'workspace'>('global');
  const [globalText, setGlobalText] = useState(globalSystemPrompt);
  const [wsText, setWsText] = useState(workspaceSystemPrompt);
  const [savedNotice, setSavedNotice] = useState('');
  const [diagExport, setDiagExport] = useState('');

  const handleSave = async () => {
    const scope = scopeTab === 'global' ? 'global' : `workspace:${workspaceRoot}`;
    const val = scopeTab === 'global' ? globalText : wsText;
    await onSavePrompt(scope, val);
    setSavedNotice(
      `${scopeTab === 'global' ? 'Global' : 'Workspace'} system prompt saved to local SQLite storage (persists across restarts).`,
    );
  };

  const handleExportDiag = async () => {
    const res = await client.req<{ diagnostics_json: string }>('/api/diagnostics/export');
    setDiagExport(res.diagnostics_json);
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <h2 style={{ margin: 0 }}>Settings &amp; Privacy</h2>

        <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <strong>Persistent System Prompt</strong>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`pill-btn ${scopeTab === 'global' ? 'primary' : ''}`}
                onClick={() => setScopeTab('global')}
              >
                Global
              </button>
              <button
                type="button"
                className={`pill-btn ${scopeTab === 'workspace' ? 'primary' : ''}`}
                disabled={!workspaceRoot}
                onClick={() => setScopeTab('workspace')}
              >
                Workspace
              </button>
            </div>
          </div>

          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Active scope:{' '}
            <code>{scopeTab === 'global' ? 'global' : workspaceRoot || 'No workspace selected'}</code>
          </div>

          <textarea
            data-testid="settings-system-prompt-input"
            rows={5}
            value={scopeTab === 'global' ? globalText : wsText}
            onChange={(e) => (scopeTab === 'global' ? setGlobalText(e.target.value) : setWsText(e.target.value))}
            style={{ width: '100%', padding: 10, borderRadius: 10, border: '1px solid var(--border)', fontFamily: 'inherit' }}
          />

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: 12, color: 'var(--ok)' }} data-testid="settings-saved-notice">{savedNotice}</span>
            <button type="button" className="pill-btn primary" data-testid="settings-save-prompt-btn" onClick={handleSave}>
              <Save size={14} /> Save
            </button>
          </div>
        </div>

        <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
          <strong>Appearance &amp; Typography</strong>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="badge" data-testid="permanent-dark-badge">
              <Moon size={12} /> Obsidian Dark (Always On)
            </span>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>Font Family:</span>
              <StudioSelect
                compact
                ariaLabel="Font Family"
                value={fontMode}
                onChange={(val) => onChangeAppearance('font_mode', val)}
                options={[
                  { value: 'sans', label: 'Inter (UI Sans)' },
                  { value: 'serif', label: 'Source Serif 4 (Long Docs)' },
                  { value: 'mono', label: 'JetBrains Mono (Code)' },
                ]}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>Font Size:</span>
              <StudioSelect
                compact
                ariaLabel="Font Size"
                value={fontSize}
                onChange={(val) => onChangeAppearance('font_size', val)}
                options={[
                  { value: '13px', label: '13 px' },
                  { value: '14px', label: '14 px (Default)' },
                  { value: '15px', label: '15 px' },
                  { value: '16px', label: '16 px' },
                ]}
              />
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={reducedMotion}
                onChange={(e) => onChangeAppearance('reduced_motion', String(e.target.checked))}
              />
              <span>Reduced motion</span>
            </label>
          </div>
        </div>

        <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <UserCheck size={16} color="var(--text-muted)" />
              <strong>Google Account</strong>
            </div>
            <button
              type="button"
              className="pill-btn primary"
              data-testid="settings-google-auth-btn"
              onClick={onOpenGoogleAuth}
            >
              {googleAuthStatus?.signed_in ? 'Manage Account' : 'Sign in with Google'}
            </button>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            {googleAuthStatus?.signed_in && googleAuthStatus.user
              ? `Connected: ${googleAuthStatus.user.name} (${googleAuthStatus.user.email})`
              : 'Built-in Google OAuth is ready. Connect your account with one click.'}
          </div>
        </div>

        <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ShieldCheck size={16} color="var(--text-muted)" />
            <strong>Local Security &amp; Diagnostics Export</strong>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            All credentials and OAuth tokens are encrypted via Windows DPAPI and automatically redacted from exported diagnostics.
          </div>
          <div>
            <button type="button" className="pill-btn" data-testid="export-diagnostics-btn" onClick={handleExportDiag}>
              <Download size={14} /> Export Diagnostics (Redacted)
            </button>
          </div>
          {diagExport && (
            <pre className="diff-view" data-testid="diagnostics-output">{diagExport}</pre>
          )}
        </div>
      </div>
    </div>
  );
};
