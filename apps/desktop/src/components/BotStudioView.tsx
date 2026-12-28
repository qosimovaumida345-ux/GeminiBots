import React, { useEffect, useState } from 'react';
import { Plus, Save, RotateCcw, MessageSquare, Users, Globe, Search, Lock, Sparkles, CalendarClock } from 'lucide-react';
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

const STARTER_MINI_TEMPLATES: Array<{
  id: string;
  name: string;
  role: string;
  model_policy: string;
  reasoning_effort: ReasoningEffortLevel;
  mini_scope: 'personal' | 'team';
  mini_handle: string;
  shape: BotShape;
  finish: BotFinish;
  standing_responsibilities: string;
  system_prompt: string;
}> = [
  {
    id: 'spark_researcher',
    name: 'Spark Researcher',
    role: 'researcher',
    model_policy: 'balanced',
    reasoning_effort: 'adaptive',
    mini_scope: 'personal',
    mini_handle: '@spark-research',
    shape: 'mini_star',
    finish: 'mini_sunshine',
    standing_responsibilities: 'Verify live docs and return cited answers before edits.',
    system_prompt:
      'You are Spark Researcher inside Gemini Minis. Check primary documentation, inspect sources carefully, and deliver crisp cited answers.',
  },
  {
    id: 'daily_briefer',
    name: 'Daily Briefer',
    role: 'coordinator',
    model_policy: 'balanced',
    reasoning_effort: 'low',
    mini_scope: 'personal',
    mini_handle: '@daily-brief',
    shape: 'mini_bubble',
    finish: 'mini_lavender',
    standing_responsibilities: 'Prepare a clean morning digest of open tasks and schedules.',
    system_prompt:
      'You are Daily Briefer, a personal Gemini Mini organizing morning agendas, checkpoints, and prioritized checklists.',
  },
  {
    id: 'qa_guardian',
    name: 'QA Guardian',
    role: 'reviewer',
    model_policy: 'coding_strong',
    reasoning_effort: 'medium',
    mini_scope: 'team',
    mini_handle: '@qa-guard',
    shape: 'mini_bloom',
    finish: 'mini_mint',
    standing_responsibilities: 'Audit diffs, run test suites, and check console errors before shipping.',
    system_prompt:
      'You are QA Guardian, a Team Mini inside Gemini Minis. Respect Zero-Access Default folder scope and prove every change with tests.',
  },
  {
    id: 'docs_notes',
    name: 'Docs & Notes',
    role: 'specialist',
    model_policy: 'balanced',
    reasoning_effort: 'low',
    mini_scope: 'team',
    mini_handle: '@docs-mini',
    shape: 'mini_kitty',
    finish: 'mini_bubblegum',
    standing_responsibilities: 'Keep README, CHANGELOG, and technical guides synced with releases.',
    system_prompt:
      'You are Docs & Notes, a collaborative Team Mini keeping release notes, architecture docs, and user guides current.',
  },
];

interface Props {
  client: RuntimeApiClient;
  bots: BotProfile[];
  workspaceRoot?: string | null;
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
  workspaceRoot = null,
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
  const [shapeInput, setShapeInput] = useState<BotShape>('mini_star');
  const [finishInput, setFinishInput] = useState<BotFinish>('mini_sunshine');
  const [miniScopeInput, setMiniScopeInput] = useState<'personal' | 'team'>('personal');
  const [miniHandleInput, setMiniHandleInput] = useState('');
  const [standingInput, setStandingInput] = useState('');
  const [allowedPathsInput, setAllowedPathsInput] = useState('');
  const [starterBusyId, setStarterBusyId] = useState<string | null>(null);
  const [teachSkillName, setTeachSkillName] = useState('');
  const [teachSkillInstructions, setTeachSkillInstructions] = useState('');
  const [teachSkillBusy, setTeachSkillBusy] = useState(false);
  const [miniSchedules, setMiniSchedules] = useState<any[]>([]);
  const [routineBusy, setRoutineBusy] = useState(false);
  const [browserProfiles, setBrowserProfiles] = useState<BrowserProfileRecord[]>([]);
  const [permByProfile, setPermByProfile] = useState<Record<string, BotBrowserPermissionRecord>>({});
  const [detectingProfiles, setDetectingProfiles] = useState(false);

  const focusedBot = bots.find((b) => b.id === focusedId) || bots[0] || null;
  const epoch = React.useRef(0);
  const schedulesRequest = React.useRef(0);
  const permissionsRequest = React.useRef(0);
  const writing = React.useRef(new Set<string>());
  const appearance = React.useRef(0);
  const appearanceDirty = React.useRef(false);
  const celebrateTimer = React.useRef<number | undefined>(undefined);
  React.useLayoutEffect(() => {
    setPreviewCelebrate(false);
    setMiniSchedules([]);
    setBrowserProfiles([]);
    setPermByProfile({});
    setRoutineBusy(false);
    setDetectingProfiles(false);
    writing.current = new Set();
    return () => {
      epoch.current++;
      permissionsRequest.current++;
      schedulesRequest.current++;
      appearance.current++;
      appearanceDirty.current = false;
      window.clearTimeout(celebrateTimer.current);
    };
  }, [creating, focusedBot?.id, client]);

  useEffect(() => {
    if (creating) return;
    if (!focusedBot) return;
    setNameInput(focusedBot.name);
    setRoleInput(focusedBot.role);
    setPolicyInput(focusedBot.model_policy);
    setReasoningEffortInput((focusedBot.reasoning_effort as ReasoningEffortLevel) || 'low');
    setPromptInput(focusedBot.system_prompt);
    setMiniScopeInput(focusedBot.mini_scope === 'team' ? 'team' : 'personal');
    setMiniHandleInput(focusedBot.mini_handle || '');
    setStandingInput(focusedBot.standing_responsibilities || '');
    setAllowedPathsInput((focusedBot.allowed_paths || []).join(', '));
  }, [creating, focusedBot?.id]);

  useEffect(() => {
    if (creating || !focusedBot) return;
    if (appearanceDirty.current) return;
    const av = avatarMap[focusedBot.id] || getDefaultAvatarForBot(focusedBot.id, focusedBot.role);
    setShapeInput(av.shape);
    setFinishInput(normalizeBotFinish(av.finish));
  }, [focusedBot?.id, creating, avatarMap]);

  const loadMiniSchedules = async (botId: string) => {
    const request = ++schedulesRequest.current;
    try {
      const r = await client.req<{ schedules: any[] }>('/api/schedules');
      if (request !== schedulesRequest.current) return;
      setMiniSchedules((r.schedules || []).filter((s) => s.bot_id === botId));
    } catch {
      if (request !== schedulesRequest.current) return;
      setNotice('Could not load routines.');
      setMiniSchedules([]);
    }
  };

  useEffect(() => {
    if (creating || !focusedBot) {
      setMiniSchedules([]);
      return;
    }
    void loadMiniSchedules(focusedBot.id);
  }, [creating, focusedBot?.id]);

  const loadBrowserPermissions = async (botId: string) => {
    const request = ++permissionsRequest.current;
    try {
      const [profRes, permRes] = await Promise.all([
        client.listBrowserProfiles(),
        client.listBotBrowserPermissions(botId),
      ]);
      if (request !== permissionsRequest.current) return;
      setBrowserProfiles(profRes.profiles || []);
      const map: Record<string, BotBrowserPermissionRecord> = {};
      for (const p of permRes.permissions || []) {
        map[p.profile_id] = p;
      }
      setPermByProfile(map);
    } catch {
      if (request === permissionsRequest.current) setNotice('Could not load browser permissions.');
    }
  };

  useEffect(() => {
    if (!creating && focusedBot?.id) {
      void loadBrowserPermissions(focusedBot.id);
    }
  }, [creating, focusedBot?.id]);

  const handleDetectProfilesInBotStudio = async () => {
    const id = epoch.current;
    setDetectingProfiles(true);
    try {
      const res = await client.discoverBrowserProfiles();
      if (epoch.current !== id) return;
      const detected = res.profiles || [];
      setBrowserProfiles((prev) => mergeBrowserProfilesById(prev, detected));
      setNotice(`Detected ${detected.length} browser profile(s).`);
    } catch (err: any) {
      if (epoch.current === id) setNotice('Could not detect profiles.');
    } finally {
      if (epoch.current === id) setDetectingProfiles(false);
    }
  };

  const handleSetProfilePermission = async (profileId: string, permission: BotBrowserPermissionValue) => {
    if (!focusedBot || creating || writing.current.has(profileId)) return;
    const id = epoch.current;
    const pending = writing.current;
    pending.add(profileId);
    permissionsRequest.current++;
    try {
      const res = await client.setBotBrowserPermission(focusedBot.id, {
        profile_id: profileId,
        permission,
        granted_by: 'user_bot_studio',
      });
      if (id !== epoch.current) return;
      setPermByProfile(prev => ({ ...prev, [profileId]: res.permission }));
      setNotice(`Updated browser access for ${focusedBot.name}: ${permission}.`);
    } catch (err: any) {
      if (id === epoch.current) setNotice('Could not update permission. Try again.');
    } finally {
      pending.delete(profileId);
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
      'You are a specialized Mini inside Gemini Minis Studio. Inspect files first, make minimal verified patches, and prove results with tests.',
    );
    setShapeInput('mini_star');
    setFinishInput('mini_sunshine');
    setMiniScopeInput('personal');
    setMiniHandleInput('');
    setStandingInput('');
    setAllowedPathsInput('');
  };

  const handleSaveAvatarImmediate = async (shape: BotShape, finish: BotFinish) => {
    appearanceDirty.current = true;
    setShapeInput(shape);
    setFinishInput(finish);
    if (!creating && focusedBot) {
      const request = ++appearance.current;
      try {
        await onAvatarChange(focusedBot.id, { shape, finish });
        if (request === appearance.current) {
          appearanceDirty.current = false;
          setNotice('Mini appearance saved locally.');
        }
      } catch {
        if (request === appearance.current) setNotice('Appearance preview only. Save to retry.');
      }
    }
  };

  const handleCreateStarterMini = async (tpl: (typeof STARTER_MINI_TEMPLATES)[number]) => {
    setStarterBusyId(tpl.id);
    setNotice('');
    try {
      const res = await client.req<{ bot: BotProfile }>('/api/bots', {
        method: 'POST',
        body: JSON.stringify({
          name: tpl.name,
          role: tpl.role,
          model_policy: tpl.model_policy,
          reasoning_effort: tpl.reasoning_effort,
          system_prompt: tpl.system_prompt,
          enabled_skills: [],
          mini_scope: tpl.mini_scope,
          mini_handle: tpl.mini_handle,
          standing_responsibilities: tpl.standing_responsibilities,
          allowed_paths: [],
        }),
      });
      await onAvatarChange(res.bot.id, { shape: tpl.shape, finish: tpl.finish });
      setCreating(false);
      setFocusedId(res.bot.id);
      setNotice(`Added Starter Mini: ${res.bot.name}`);
      await onReload();
    } catch (err: any) {
      setNotice(`Error adding starter Mini: ${err?.message || 'Request failed'}`);
    } finally {
      setStarterBusyId(null);
    }
  };

  const handleTeachSkill = async () => {
    if (!focusedBot || !teachSkillName.trim() || !teachSkillInstructions.trim()) return;
    setTeachSkillBusy(true);
    setNotice('');
    try {
      await client.installSkill({
        scope: workspaceRoot ? 'workspace' : 'global',
        workspace_root: workspaceRoot,
        name: teachSkillName.trim(),
        description: `Skill taught to ${focusedBot.name} in Minis Studio`,
        instructions: teachSkillInstructions.trim(),
      });
      setTeachSkillName('');
      setTeachSkillInstructions('');
      setNotice(t('minis.teachSkillSaved'));
    } catch (err: any) {
      setNotice(`Error teaching skill: ${err?.message || 'Request failed'}`);
    } finally {
      setTeachSkillBusy(false);
    }
  };

  const handleAddDailyRoutine = async () => {
    if (!focusedBot) return;
    const id = epoch.current;
    setRoutineBusy(true);
    setNotice('');
    try {
      await client.req('/api/schedules', {
        method: 'POST',
        body: JSON.stringify({
          name: `${focusedBot.name} Daily Routine`,
          workspace_root: workspaceRoot || null,
          bot_id: focusedBot.id,
          prompt:
            standingInput.trim() ||
            `Run daily check for ${focusedBot.name} and summarize findings clearly.`,
          cron_expr: '0 9 * * 1-5',
          timezone: 'UTC',
          misfire_policy: 'skip',
        }),
      });
      if (epoch.current !== id) return;
      await loadMiniSchedules(focusedBot.id);
      if (epoch.current !== id) return;
      setNotice(`Scheduled daily 09:00 routine for ${focusedBot.name}.`);
    } catch (err: any) {
      if (epoch.current === id) setNotice('Could not add routine.');
    } finally {
      if (epoch.current === id) setRoutineBusy(false);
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
    const parsedPaths = allowedPathsInput
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (saving) return;
    const id = epoch.current;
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
            mini_scope: miniScopeInput,
            mini_handle: miniHandleInput.trim(),
            standing_responsibilities: standingInput.trim(),
            allowed_paths: miniScopeInput === 'team' ? parsedPaths : [],
          }),
        });
        await onAvatarChange(res.bot.id, { shape: shapeInput, finish: finishInput });
        if (id !== epoch.current) return void await onReload();
        setCreating(false);
        setFocusedId(res.bot.id);
        setNotice(`Created new Mini: ${res.bot.name}`);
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
            mini_scope: miniScopeInput,
            mini_handle: miniHandleInput.trim(),
            standing_responsibilities: standingInput.trim(),
            allowed_paths: miniScopeInput === 'team' ? parsedPaths : [],
          }),
        });
        await onAvatarChange(focusedBot.id, { shape: shapeInput, finish: finishInput });
        if (id === epoch.current) setNotice('Mini saved.');
      }
      await onReload();
    } catch (err: any) {
      if (id === epoch.current) setNotice(`Error: ${err.message}`);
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

        <div className="panel-card" data-testid="mini-starter-templates" style={{ display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Sparkles size={15} color="var(--accent-blue)" />
              <strong>{t('minis.starterTemplates')}</strong>
            </div>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Glossy Personal &amp; Team Minis inspired by Gemini Minis
            </span>
          </div>
          <div className="mini-starters-grid">
            {STARTER_MINI_TEMPLATES.map((tpl) => (
              <div key={tpl.id} className="mini-starter-card" data-testid={`starter-mini-${tpl.id}`}>
                <div className="mini-starter-head">
                  <GeminiBot3D shape={tpl.shape} finish={tpl.finish} mood="happy" size={40} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 13 }}>{tpl.name}</strong>
                      <span className={`mini-scope-badge ${tpl.mini_scope === 'team' ? 'team' : ''}`}>
                        {tpl.mini_scope === 'team' ? t('minis.team') : t('minis.personal')}
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-subtle)', marginTop: 1 }}>
                      {tpl.mini_handle}
                    </div>
                  </div>
                </div>
                <div className="mini-starter-desc">
                  {tpl.standing_responsibilities}
                </div>
                <div className="mini-starter-footer">
                  <button
                    type="button"
                    className="pill-btn"
                    style={{ minHeight: 28, fontSize: 12 }}
                    data-testid={`create-starter-mini-${tpl.id}`}
                    disabled={starterBusyId !== null}
                    onClick={() => void handleCreateStarterMini(tpl)}
                  >
                    {starterBusyId === tpl.id ? '...' : '+ Add'}
                  </button>
                </div>
              </div>
            ))}
          </div>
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
              <div key={preset.id} className="preset-card squad-preset-card" data-testid={`squad-preset-${preset.id}`}>
                <div style={{ minWidth: 0, flex: 1, display: 'grid', gap: 6 }}>
                  <strong style={{ fontSize: 13.5 }}>{preset.name}</strong>
                  <div className="squad-roles-row">
                    {preset.roles.split('·').map((role) => (
                      <span key={role.trim()} className="badge blue squad-role-pill">
                        {role.trim()}
                      </span>
                    ))}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.4 }}>{preset.desc}</div>
                </div>
                <button
                  type="button"
                  className="pill-btn primary"
                  style={{ alignSelf: 'flex-start' }}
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
              Your Minis ({bots.length})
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
                    <GeminiBot3D shape={av.shape} finish={normalizeBotFinish(av.finish)} mood="idle" size={40} animateSmall={active} />
                    <div style={{ minWidth: 0, flex: 1, textAlign: 'left' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13.5 }}>{b.name}</strong>
                        <span
                          className={`mini-scope-badge ${b.mini_scope === 'team' ? 'team' : ''}`}
                        >
                          {b.mini_scope === 'team' ? t('minis.team') : t('minis.personal')}
                        </span>
                        <span
                          aria-hidden="true"
                          className={`badge ${b.reasoning_effort === 'adaptive' ? 'blue' : ''}`}
                          style={{ fontSize: 10 }}
                        >
                          {b.reasoning_effort || 'low'}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {b.mini_handle ? `${b.mini_handle} · ` : ''}{b.role} | {b.model_policy}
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
                label="Mini appearance preview"
              />
              <div style={{ fontSize: 11.5, color: 'var(--text-subtle)' }}>
                Click Mini to test spring bounce, gaze &amp; expressions
              </div>

              <div className="mood-strip" role="group" aria-label="Mini mood preview">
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
                      window.clearTimeout(celebrateTimer.current);
                      setPreviewCelebrate(true);
                      celebrateTimer.current = window.setTimeout(() => setPreviewCelebrate(false), 2200);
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
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Mini Name</span>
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
                        const id = epoch.current;
                        setSaving(true);
                        try {
                          await client.req(`/api/bots/${focusedBot.id}`, {
                            method: 'PATCH',
                            body: JSON.stringify({ name: nameInput.trim() }),
                          });
                          if (epoch.current === id) setNotice(`Renamed bot to ${nameInput.trim()}`);
                          await onReload();
                        } catch (err: any) {
                          if (epoch.current === id) setNotice(`Error: ${err.message}`);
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

            <div className="grid-2">
              <div style={{ display: 'grid', gap: 6 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('minis.scopeLabel')}</span>
                <div className="mini-scope-row" role="group" aria-label={t('minis.scopeLabel')}>
                  <button
                    type="button"
                    data-testid="mini-scope-personal"
                    aria-pressed={miniScopeInput === 'personal'}
                    className={`pill-btn ${miniScopeInput === 'personal' ? 'primary' : ''}`}
                    onClick={() => setMiniScopeInput('personal')}
                  >
                    {t('minis.personal')}
                  </button>
                  <button
                    type="button"
                    data-testid="mini-scope-team"
                    aria-pressed={miniScopeInput === 'team'}
                    className={`pill-btn ${miniScopeInput === 'team' ? 'primary' : ''}`}
                    onClick={() => setMiniScopeInput('team')}
                  >
                    <Lock size={12} /> {t('minis.team')}
                  </button>
                </div>
              </div>
              <label style={{ display: 'grid', gap: 4 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('minis.handleLabel')}</span>
                <input
                  data-testid="mini-handle-input"
                  value={miniHandleInput}
                  onChange={(e) => setMiniHandleInput(e.target.value)}
                  placeholder="@research-mini"
                  className="studio-input"
                />
              </label>
            </div>

            <label style={{ display: 'grid', gap: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{t('minis.standingLabel')}</span>
              <textarea
                rows={2}
                data-testid="mini-standing-input"
                value={standingInput}
                onChange={(e) => setStandingInput(e.target.value)}
                placeholder={t('minis.standingPlaceholder')}
                className="studio-input"
              />
            </label>

            {miniScopeInput === 'team' && (
              <label style={{ display: 'grid', gap: 4 }} data-testid="mini-shared-folders-group">
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {t('minis.sharedFoldersLabel')}
                </span>
                <textarea
                  rows={2}
                  data-testid="mini-shared-folders-input"
                  value={allowedPathsInput}
                  onChange={(e) => setAllowedPathsInput(e.target.value)}
                  placeholder="src/, apps/web/, docs/"
                  className="studio-input"
                />
                <span style={{ fontSize: 11, color: 'var(--text-subtle)' }}>
                  {t('minis.zeroAccessHint')}
                </span>
              </label>
            )}

            {!creating && focusedBot && (
              <div style={{ display: 'grid', gap: 10 }}>
                <div className="mini-teach-box" data-testid="mini-teach-skill-box">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Sparkles size={14} color="var(--accent-blue)" />
                    <strong style={{ fontSize: 12.5 }}>{t('minis.teachSkill')}</strong>
                  </div>
                  <div style={{ display: 'grid', gap: 6 }}>
                    <input
                      data-testid="mini-teach-skill-name"
                      value={teachSkillName}
                      onChange={(e) => setTeachSkillName(e.target.value)}
                      placeholder="Skill slug, e.g. daily-pr-triage"
                      className="studio-input"
                    />
                    <textarea
                      rows={2}
                      data-testid="mini-teach-skill-instructions"
                      value={teachSkillInstructions}
                      onChange={(e) => setTeachSkillInstructions(e.target.value)}
                      placeholder="Write repeatable steps for this Mini..."
                      className="studio-input"
                    />
                    <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="pill-btn"
                        data-testid="mini-teach-skill-save-btn"
                        disabled={teachSkillBusy || !teachSkillName.trim() || !teachSkillInstructions.trim()}
                        onClick={() => void handleTeachSkill()}
                      >
                        {teachSkillBusy ? t('common.loading') : t('minis.teachSkill')}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="mini-routines-box" data-testid="mini-routines-box">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CalendarClock size={14} color="var(--accent-blue)" />
                      <strong style={{ fontSize: 12.5 }}>
                        {t('minis.routinesTitle')} ({miniSchedules.length})
                      </strong>
                    </div>
                    <button
                      type="button"
                      className="pill-btn"
                      data-testid="mini-add-routine-btn"
                      disabled={routineBusy}
                      onClick={() => void handleAddDailyRoutine()}
                    >
                      <CalendarClock size={12} /> {routineBusy ? t('common.loading') : t('minis.addDailyRoutine')}
                    </button>
                  </div>
                  {miniSchedules.length > 0 && (
                    <div style={{ display: 'grid', gap: 4 }}>
                      {miniSchedules.map((sch) => (
                        <div key={sch.id} style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          <strong>{sch.name}</strong> · <code>{sch.cron_expr || 'one-shot'}</code> ({sch.status})
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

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
                        saved || 'ask';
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
                <Save size={14} /> {creating ? t('bots.createBot') : t('bots.saveBot')}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};
