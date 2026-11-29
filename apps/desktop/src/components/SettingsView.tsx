import React, { useState } from 'react';
import { Save, Download, ShieldCheck, UserCheck } from 'lucide-react';
import type { RuntimeApiClient } from '../lib/runtime';
import type { GoogleAuthStatus } from './GoogleAuthModal';

interface Props {
  client: RuntimeApiClient;
  workspaceRoot: string | null;
  globalSystemPrompt: string;
  workspaceSystemPrompt: string;
  theme: 'light' | 'dark';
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
  theme,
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
    setSavedNotice(`${scopeTab === 'global' ? 'Global' : 'Workspace'} system prompt SQLite bazasiga saqlandi (restartda tiklanadi).`);
  };

  const handleExportDiag = async () => {
    const res = await client.req<{ diagnostics_json: string }>('/api/diagnostics/export');
    setDiagExport(res.diagnostics_json);
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <h2 style={{ margin: 0 }}>Sozlamalar va Maxfiylik</h2>

        <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <strong>Doimiy System Prompt (Persistent)</strong>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`pill-btn ${scopeTab === 'global' ? 'primary' : ''}`}
                onClick={() => setScopeTab('global')}
              >
                Global doira
              </button>
              <button
                type="button"
                className={`pill-btn ${scopeTab === 'workspace' ? 'primary' : ''}`}
                disabled={!workspaceRoot}
                onClick={() => setScopeTab('workspace')}
              >
                Workspace doirasi
              </button>
            </div>
          </div>

          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Tahrirlanayotgan doira:{' '}
            <code>{scopeTab === 'global' ? 'global' : workspaceRoot || 'Workspace tanlanmagan'}</code>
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
              <Save size={14} /> Saqlash
            </button>
          </div>
        </div>

        <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
          <strong>Ko&apos;rinish va Shriftlar (OFL paketlangan)</strong>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>Tema:</span>
              <select
                className="compact-select"
                data-testid="theme-select"
                value={theme}
                onChange={(e) => onChangeAppearance('theme', e.target.value)}
              >
                <option value="dark">Qorong&apos;i (Gemini Dark — Standart)</option>
                <option value="light">Yorug&apos; (Sokin Light)</option>
              </select>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>Matn shrifti:</span>
              <select
                className="compact-select"
                value={fontMode}
                onChange={(e) => onChangeAppearance('font_mode', e.target.value)}
              >
                <option value="sans">Inter (O&apos;qilishi qulay Sans)</option>
                <option value="serif">Source Serif 4 (Uzun hujjatlar)</option>
                <option value="mono">JetBrains Mono (Texnik kod uslubi)</option>
              </select>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>O&apos;lcham:</span>
              <select
                className="compact-select"
                value={fontSize}
                onChange={(e) => onChangeAppearance('font_size', e.target.value)}
              >
                <option value="13px">13 px</option>
                <option value="14px">14 px (Standart)</option>
                <option value="15px">15 px</option>
                <option value="16px">16 px</option>
              </select>
            </label>

            <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={reducedMotion}
                onChange={(e) => onChangeAppearance('reduced_motion', String(e.target.checked))}
              />
              <span>Harakatni kamaytirish (Reduced motion)</span>
            </label>
          </div>
        </div>

        <div className="panel-card" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <UserCheck size={16} color="var(--accent-blue)" />
              <strong>Google Akkaunt (Serversiz Desktop OAuth 2.0)</strong>
            </div>
            <button
              type="button"
              className="pill-btn primary"
              data-testid="settings-google-auth-btn"
              onClick={onOpenGoogleAuth}
            >
              {googleAuthStatus?.signed_in ? 'Akkauntni boshqarish' : 'Google OAuth sozlash'}
            </button>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            {googleAuthStatus?.signed_in && googleAuthStatus.user
              ? `Ulangan: ${googleAuthStatus.user.name} (${googleAuthStatus.user.email})`
              : 'Hozircha ulanmagan. O‘zingizning Google Cloud Desktop OAuth Client ID orqali serversiz ulashingiz mumkin.'}
          </div>
        </div>

        <div className="panel-card" style={{ display: 'grid', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ShieldCheck size={16} color="var(--accent-blue)" />
            <strong>Mahalliy Xavfsizlik va Diagnostika Eksporti</strong>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
            Barcha API kalitlari va Google OAuth tokenlari Windows DPAPI bilan shifrlanadi va diagnostika eksportida avtomatik yashiriladi.
          </div>
          <div>
            <button type="button" className="pill-btn" data-testid="export-diagnostics-btn" onClick={handleExportDiag}>
              <Download size={14} /> Diagnostikani eksport qilish (kalitlarsiz)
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
