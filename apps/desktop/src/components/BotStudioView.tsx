import React, { useEffect, useState } from 'react';
import { Plus, Save, RotateCcw, MessageSquare, Users, Globe, Search } from 'lucide-react';
import {
  mergeBrowserProfilesById,
  type BotBrowserPermissionRecord,
  type BotBrowserPermissionValue,
  type BotProfile,
  type BrowserProfileRecord,
  type ReasoningEffortLevel,
  type RuntimeApiClient,
  type SquadPresetId,
} from '../lib/runtime';
import { StudioSelect } from './StudioSelect';
import { useI18n } from '../lib/i18n';
import {
  BOT_FINISHES,
  BOT_SHAPES,
  GeminiBot3D,
  getDefaultAvatarForBot,
  normalizeBotFinish,
  type BotAvatarConfig,
  type BotFinish,
  type BotMood,
  type BotShape,
} from './GeminiBot3D';

const MOOD_LIST: { id: BotMood; label: string }[] = [
  { id: 'idle', label: 'Ready' },
  { id: 'listening', label: 'Listening' },
  { id: 'thinking', label: 'Thinking' },
  { id: 'working', label: 'Working' },
  { id: 'happy', label: 'Success' },
  { id: 'waiting', label: 'Waiting' },
  { id: 'error', label: 'Error' },
  { id: 'sleeping', label: 'Sleeping' },
];

const SQUAD_PRESETS: {
  id: SquadPresetId;
  name: string;
  roles: string;
  desc: string;
}[] = [
  {
    id: 'web_studio',
    name: 'Web Studio Squad',
    roles: 'Frontend Architect · UI Designer · QA Verifier',
    desc: 'Deploys a coordinated web engineering team for UI, styling, and Playwright checks.',
  },
  {
    id: 'bug_hunter',
    name: 'Bug Hunter Squad',
    roles: 'Reproducer · Root-Cause Tracer · Regression Guard',
    desc: 'Deploys specialists that reproduce failures first, trace root causes, and verify fixes.',
  },
  {
    id: 'research_council',
    name: 'Research Council',
    roles: 'Primary Researcher · Skeptic Critic · Synthesizer',
    desc: 'Deploys multi-round peer debate bots for deep /council analysis and verified verdicts.',
  },
];

interface Props {
  client: RuntimeApiClient;
  bots: BotProfile[];
  selectedBotId: string;
  avatarMap: Record<string, BotAvatarConfig>;
  festiveHatEnabled?: boolean;
  onToggleFestiveHat?: () => void;
  onAvatarChange: (botId: string, next: BotAvatarConfig) => Promise<void>;
  onSelectForChat: (botId: string) => void;
  onReload: () => Promise<void>;
}

export const BotStudioView: React.FC<Props> = ({
  client,
  bots,
  selectedBotId,
  avatarMap,
  festiveHatEnabled = true,
  onToggleFestiveHat,
  onAvatarChange,
  onSelectForChat,
  onReload,
}) => {
  const { t } = useI18n();
  const [focusedId, setFocusedId] = useState<string>(selectedBotId || bots[0]?.id || 'bot_koordinator');
  const [creating, setCreating] = useState(false);
  const [previewMood, setPreviewMood] = useState<BotMood>('idle');
  const [previewCelebrate, setPreviewCelebrate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [squadBusyId, setSquadBusyId] = useState<SquadPresetId | null>(null);
  const [squadNotice, setSquadNotice] = useState('');
  const [notice, setNotice] = useState('');

  const [nameInput, setNameInput] = useState('');
  const [roleInput, setRoleInput] = useState('coordinator');
  const [policyInput, setPolicyInput] = useState('balanced');
  const [reasoningEffortInput, setReasoningEffortInput] = useState<ReasoningEffortLevel>('low');
  const [promptInput, setPromptInput] = useState('');
  const [shapeInput, setShapeInput] = useState<BotShape>('squircle');
  const [finishInput, setFinishInput] = useState<BotFinish>('studio_obsidian');
  const [browserProfiles, setBrowserProfiles] = useState<BrowserProfileRecord[]>([]);
  const [permByProfile, setPermByProfile] = useState<Record<string, BotBrowserPermissionRecord>>({});
  const [detectingProfiles, setDetectingProfiles] = useState(false);

  const focusedBot = bots.find((b) => b.id === focusedId) || bots[0] || null;

  useEffect(() => {
    if (creating) return;
    if (!focusedBot) return;
    setNameInput(focusedBot.name);
    setRoleInput(focusedBot.role);
    setPolicyInput(focusedBot.model_policy);
    setReasoningEffortInput((focusedBot.reasoning_effort as ReasoningEffortLevel) || 'low');
    setPromptInput(focusedBot.system_prompt);
    const av = avatarMap[focusedBot.id] || getDefaultAvatarForBot(focusedBot.id, focusedBot.role);
    setShapeInput(av.shape);
    setFinishInput(normalizeBotFinish(av.finish));
  }, [focusedBot, creating, avatarMap]);

  const loadBrowserPermissions = async (botId: string) => {
    try {
      const [profRes, permRes] = await Promise.all([
        client.listBrowserProfiles(),
        client.listBotBrowserPermissions(botId),
      ]);
      setBrowserProfiles(profRes.profiles || []);
      const map: Record<string, BotBrowserPermissionRecord> = {};
      for (const p of permRes.permissions || []) {
        map[p.profile_id] = p;
      }
      setPermByProfile(map);
    } catch {
      // Offline / optional runtime routes
    }
  };

  useEffect(() => {
    if (!creating && focusedBot?.id) {
      void loadBrowserPermissions(focusedBot.id);
    }
  }, [creating, focusedBot?.id]);

  const handleDetectProfilesInBotStudio = async () => {
    setDetectingProfiles(true);
    try {
      const res = await client.discoverBrowserProfiles();
      const detected = res.profiles || [];
      setBrowserProfiles((prev) => mergeBrowserProfilesById(prev, detected));
      setNotice(`Detected ${detected.length} browser profile(s).`);
    } catch (err: any) {
      setNotice(`Error detecting profiles: ${err?.message || 'Failed'}`);
    } finally {
      setDetectingProfiles(false);
    }
  };

  const handleSetProfilePermission = async (profileId: string, permission: BotBrowserPermissionValue) => {
    if (!focusedBot) return;
    try {
      const res = await client.setBotBrowserPermission(focusedBot.id, {
        profile_id: profileId,
        permission,
        granted_by: 'user_bot_studio',
      });
      setPermByProfile((prev) => ({ ...prev, [profileId]: res.permission }));
      setNotice(`Updated browser access for ${focusedBot.name}: ${permission}.`);
    } catch (err: any) {
      setNotice(`Error updating permission: ${err?.message || 'Failed'}`);
    }
  };

  const startNewBot = () => {
    setCreating(true);
    setNotice('');
    setNameInput('');
    setRoleInput('specialist');
    setPolicyInput('coding_strong');
    setReasoningEffortInput('low');
    setPromptInput(
      'You are a specialized coding bot inside Gemini Bots Studio. Inspect files first, make minimal verified patches, and prove results with tests.',
    );
    setShapeInput('gem');
    setFinishInput('cobalt_glass');
  };

  const handleSaveAvatarImmediate = async (shape: BotShape, finish: BotFinish) => {
    setShapeInput(shape);
    setFinishInput(finish);
    if (!creating && focusedBot) {
      await onAvatarChange(focusedBot.id, { shape, finish });
      setNotice('Bot appearance saved locally.');
    }
  };

  const handleDeploySquad = async (preset: (typeof SQUAD_PRESETS)[number]) => {
    setSquadBusyId(preset.id);
    setSquadNotice('');
    try {
      const res = await client.createBotSquad(preset.id);
      const count = res.bots?.length ?? res.items?.length ?? res.created_count ?? 3;
      setSquadNotice(`Deployed ${preset.name} (${count} bots ready for chat & /council).`);
      await onReload();
    } catch (err: any) {
      setSquadNotice(`Error deploying squad: ${err?.message || 'Request failed'}`);
    } finally {
      setSquadBusyId(null);
    }
  };

  const handleSubmitBot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nameInput.trim()) return;
    setSaving(true);
    setNotice('');
    try {
      if (creating) {
        const res = await client.req<{ bot: BotProfile }>('/api/bots', {
          method: 'POST',
          body: JSON.stringify({
            name: nameInput.trim(),
            role: roleInput.trim() || 'specialist',
            model_policy: policyInput,
            reasoning_effort: reasoningEffortInput,
            system_prompt: promptInput,
            enabled_skills: [],
          }),
        });
        await onAvatarChange(res.bot.id, { shape: shapeInput, finish: finishInput });
        setCreating(false);
        setFocusedId(res.bot.id);
        setNotice(`Created new bot: ${res.bot.name}`);
      } else if (focusedBot) {
        await client.req(`/api/bots/${focusedBot.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            name: nameInput.trim(),
            role: roleInput.trim(),
            model_policy: policyInput,
            reasoning_effort: reasoningEffortInput,
            system_prompt: promptInput,
            enabled_skills: focusedBot.enabled_skills || [],
          }),
        });
        await onAvatarChange(focusedBot.id, { shape: shapeInput, finish: finishInput });
        setNotice('Bot saved.');
      }
      await onReload();
    } catch (err: any) {
      setNotice(`Error: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="view-scroll">
      <div className="view-container">
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <div>
            <h2 style={{ margin: 0, textWrap: 'balance' }}>{t('bots.title')}</h2>
            <p style={{ margin: '4px 0 0', color: 'var(--text-muted)' }}>
              {t('bots.subtitle')}
            </p>
          </div>
          <button
            type="button"
            className="pill-btn primary"
            data-testid="create-bot-btn"
            onClick={startNewBot}
          >
            <Plus size={14} /> {t('bots.newBot')}
          </button>
        </div>

        <div className="panel-card" data-testid="bot-squads-section" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Users size={15} color="var(--accent-blue)" />
              <strong>1-Click Bot Squad Presets</strong>
            </div>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Spawn specialized teams instantly for /teamwork, /swarm, and /council
            </span>
          </div>
          <div className="squad-presets-grid">
            {SQUAD_PRESETS.map((preset) => (
              <div key={preset.id} className="preset-card" data-testid={`squad-preset-${preset.id}`}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <strong>{preset.name}</strong>
                    <span className="badge blue">{preset.roles}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>{preset.desc}</div>
                </div>
                <button
                  type="button"
                  className="pill-btn primary"
                  data-testid={`deploy-squad-${preset.id}`}
                  disabled={squadBusyId !== null}
                  onClick={() => void handleDeploySquad(preset)}
                >
                  {squadBusyId === preset.id ? 'Deploying...' : 'Deploy Squad'}
                </button>
              </div>
            ))}
          </div>
          {squadNotice && (
            <div data-testid="squad-deploy-notice" style={{ fontSize: 12.5, color: squadNotice.startsWith('Error') ? 'var(--danger)' : 'var(--ok)' }}>
              {squadNotice}
            </div>
          )}
        </div>

        <div className="bot-studio-grid">
          <div className="panel-card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <strong style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              Your Bots ({bots.length})
            </strong>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {bots.map((b) => {
                const av = avatarMap[b.id] || getDefaultAvatarForBot(b.id, b.role);
                const active = !creating && focusedBot?.id === b.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    className={`bot-studio-list-item ${active ? 'active' : ''}`}
                    onClick={() => {
                      setCreating(false);
                      setFocusedId(b.id);
                      setNotice('');
                    }}
                  >
                    <GeminiBot3D shape={av.shape} finish={normalizeBotFinish(av.finish)} mood="idle" size={40} />
                    <div style={{ minWidth: 0, flex: 1, textAlign: 'left' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13.5 }}>{b.name}</strong>
                        <span
                          aria-hidden="true"
                          className={`badge ${b.reasoning_effort === 'adaptive' ? 'blue' : ''}`}
                          style={{ fontSize: 10 }}
                        >
                          {b.reasoning_effort || 'low'}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {b.role} | {b.model_policy}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <form className="panel-card" onSubmit={handleSubmitBot} style={{ display: 'grid', gap: 14 }}>
            <div className="turntable-stage">
              <GeminiBot3D
                shape={shapeInput}
                finish={finishInput}
                mood={previewCelebrate ? 'happy' : previewMood}
                size={136}
                interactive
                celebrating={previewCelebrate}
                showFestiveHat={festiveHatEnabled}
                label="Bot appearance preview"
              />
              <div style={{ fontSize: 11.5, color: 'var(--text-subtle)' }}>
                Click bot to test spring bounce, gaze &amp; expressions
              </div>

              <div className="mood-strip" role="group" aria-label="Bot mood preview">
                {MOOD_LIST.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={`mood-pill-${m.id}`}
                    className={`mood-pill ${!previewCelebrate && previewMood === m.id ? 'active' : ''}`}
                    onClick={() => {
                      setPreviewCelebrate(false);
                      setPreviewMood(m.id);
                    }}
                  >
                    {m.label}
                  </button>
                ))}
                <button
                  type="button"
                  data-testid="bot-celebrate-preview-btn"
                  className={`mood-pill ${previewCelebrate ? 'active' : ''}`}
                  onClick={() => {
                    setPreviewCelebrate(true);
                    window.setTimeout(() => setPreviewCelebrate(false), 2200);
                  }}
                >
                  Celebrate
                </button>
                {onToggleFestiveHat && (
                  <button
                    type="button"
                    data-testid="bot-festive-hat-toggle-btn"
                    className={`mood-pill ${festiveHatEnabled ? 'active' : ''}`}
                    aria-pressed={festiveHatEnabled}
                    onClick={onToggleFestiveHat}
                  >
                    Festive Hat: {festiveHatEnabled ? 'On' : 'Off'}
                  </button>
                )}
              </div>
            </div>

            <div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
                Shape ({BOT_SHAPES.length})
              </div>
              <div className="shape-grid">
                {BOT_SHAPES.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    data-testid={`shape-option-${s.id}`}
                    className={`shape-chip ${shapeInput === s.id ? 'active' : ''}`}
                    onClick={() => handleSaveAvatarImmediate(s.id, finishInput)}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 6 }}>
                Surface Palette ({BOT_FINISHES.length})
              </div>
              <div className="finish-row">
                {BOT_FINISHES.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    data-testid={`finish-option-${f.id}`}
                    className={`finish-chip ${finishInput === f.id ? 'active' : ''}`}
                    onClick={() => handleSaveAvatarImmediate(shapeInput, f.id)}
                  >
                    <span className="finish-swatch" style={{ background: f.swatch }} />
                    <span>{f.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid-2">
              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Bot Name</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    required
                    data-testid="bot-studio-name-input"
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    placeholder="e.g. Atlas Architect"
                    className="studio-input"
                    style={{ flex: 1 }}
                  />
                  {!creating && focusedBot && nameInput.trim() && nameInput.trim() !== focusedBot.name && (
                    <button
                      type="button"
                      className="pill-btn"
                      data-testid="bot-quick-rename-btn"
                      onClick={async () => {
                        setSaving(true);
                        try {
                          await client.req(`/api/bots/${focusedBot.id}`, {
                            method: 'PATCH',
                            body: JSON.stringify({ name: nameInput.trim() }),
                          });
                          setNotice(`Renamed bot to ${nameInput.trim()}`);
                          await onReload();
                        } catch (err: any) {
                          setNotice(`Error: ${err.message}`);
                        } finally {
                          setSaving(false);
                        }
                      }}
                    >
                      Rename
                    </button>
                  )}
                </div>
              </label>

              <div style={{ display: 'grid', gap: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Role / Specialty</span>
                <StudioSelect
                  ariaLabel="Role / Specialty"
                  value={roleInput}
                  onChange={setRoleInput}
                  options={[
                    { value: 'coordinator', label: 'coordinator (Plan & orchestrate)' },
                    { value: 'builder', label: 'builder (Code & patch)' },
                    { value: 'reviewer', label: 'reviewer (Audit & quality)' },
                    { value: 'researcher', label: 'researcher (Docs & web search)' },
                    { value: 'release', label: 'release (Build & verification)' },
                    { value: 'specialist', label: 'specialist (Custom bot)' },
                  ]}
                />
              </div>
            </div>

            <div style={{ display: 'grid', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Model Policy</span>
              <StudioSelect
                ariaLabel="Model Policy"
                value={policyInput}
                onChange={setPolicyInput}
                options={[
                  { value: 'balanced', label: 'balanced' },
                  { value: 'coding_strong', label: 'coding_strong' },
                  { value: 'fast_low_cost', label: 'fast_low_cost' },
                  { value: 'reasoning', label: 'reasoning' },
                ]}
              />
            </div>

            <div style={{ display: 'grid', gap: 6 }} data-testid="bot-reasoning-effort-group">
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                Thinking Mode / Reasoning Effort
              </span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="group" aria-label="Thinking Mode">
                {(
                  [
                    { value: 'off', label: 'Off' },
                    { value: 'low', label: 'Low' },
                    { value: 'medium', label: 'Medium' },
                    { value: 'high', label: 'High' },
                    { value: 'xhigh', label: 'XHigh' },
                    { value: 'max', label: 'Max' },
                    { value: 'adaptive', label: 'Adaptive' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={reasoningEffortInput === opt.value}
                    className={`pill-btn ${reasoningEffortInput === opt.value ? 'primary' : ''}`}
                    data-testid={`bot-thinking-pill-${opt.value}`}
                    onClick={() => setReasoningEffortInput(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <span style={{ fontSize: 11, color: 'var(--text-subtle)' }}>
                Adaptive automatically routes fast tool turns at low effort and final synthesis at medium/deep effort.
              </span>
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                System Prompt
              </span>
              <textarea
                rows={4}
                value={promptInput}
                onChange={(e) => setPromptInput(e.target.value)}
                className="studio-input"
              />
            </label>

            {!creating && focusedBot && (
              <div
                data-testid="bot-browser-permissions-section"
                style={{
                  display: 'grid',
                  gap: 8,
                  padding: 10,
                  borderRadius: 10,
                  background: 'var(--chrome)',
                  border: '1px solid var(--border)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Globe size={14} color="var(--accent-blue)" />
                    <strong style={{ fontSize: 12.5 }}>Chrome &amp; Browser Profile Access</strong>
                  </div>
                  <button
                    type="button"
                    className="pill-btn"
                    style={{ minHeight: 26, fontSize: 11.5 }}
                    data-testid="bot-studio-detect-chrome-btn"
                    disabled={detectingProfiles}
                    onClick={() => void handleDetectProfilesInBotStudio()}
                  >
                    <Search size={12} /> {detectingProfiles ? t('common.loading') : t('bots.detectProfiles')}
                  </button>
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  Control which browser profiles <strong>{focusedBot.name}</strong> can access automatically, prompt on use, or block.
                </div>
                <div style={{ display: 'grid', gap: 6 }}>
                  {browserProfiles.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--text-subtle)' }}>
                      Click Detect Local Chrome to list installed Chrome, Edge, or Brave profiles.
                    </div>
                  ) : (
                    browserProfiles.map((prof) => {
                      const saved = permByProfile[prof.id]?.permission as BotBrowserPermissionValue | undefined;
                      const effectivePerm: BotBrowserPermissionValue =
                        saved || (prof.is_detected ? 'ask' : 'allow');
                      return (
                        <div
                          key={prof.id}
                          data-testid={`bot-browser-perm-row-${prof.id}`}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                            padding: '6px 8px',
                            borderRadius: 8,
                            background: 'var(--surface)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <strong style={{ fontSize: 12.5 }}>{prof.name}</strong>
                              {prof.browser_family && (
                                <span className="badge">{prof.browser_family}</span>
                              )}
                              {prof.is_detected && <span className="badge blue">Detected</span>}
                              {prof.kind === 'user_chrome_clone' && <span className="badge ok">Safe Copy</span>}
                            </div>
                            {prof.account_email && (
                              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{prof.account_email}</div>
                            )}
                          </div>
                          <div className="tab-bar" role="group" aria-label={`Permission for ${prof.name}`}>
                            {(['allow', 'ask', 'deny'] as BotBrowserPermissionValue[]).map((pVal) => (
                              <button
                                key={pVal}
                                type="button"
                                className={`tab-btn ${effectivePerm === pVal ? 'active' : ''}`}
                                data-testid={`bot-browser-perm-${prof.id}-${pVal}`}
                                onClick={() => void handleSetProfilePermission(prof.id, pVal)}
                              >
                                {pVal === 'allow' ? 'Allow' : pVal === 'ask' ? 'Ask' : 'Deny'}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {notice && (
              <div style={{ fontSize: 12.5, color: 'var(--ok)' }}>
                {notice}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', gap: 8 }}>
                {!creating && focusedBot && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => onSelectForChat(focusedBot.id)}
                  >
                    <MessageSquare size={14} /> Use in Chat
                  </button>
                )}
                {creating && (
                  <button
                    type="button"
                    className="pill-btn"
                    onClick={() => setCreating(false)}
                  >
                    <RotateCcw size={14} /> Cancel
                  </button>
                )}
              </div>

              <button
                type="submit"
                className="pill-btn primary"
                data-testid="bot-studio-submit-btn"
                disabled={saving || !nameInput.trim()}
              >
                <Save size={14} /> {creating ? 'Create Bot' : 'Save Bot'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
