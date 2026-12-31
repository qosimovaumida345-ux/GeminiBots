import { ChatComposer, type ChatComposerHandle, type ChatComposerPaletteItem } from './components/ChatComposer';
import {
  applyThemeToDocument,
  persistTheme,
  readStoredTheme,
  subscribeThemeChanges,
  type StudioThemePref,
} from './lib/theme';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  BarChart3,
  BookmarkPlus,
  Bot,
  Brain,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Cloud,
  Code2,
  Cpu,
  Crop,
  Download,
  ExternalLink,
  FileDown,
  Film,
  FolderGit2,
  FolderOpen,
  Gauge,
  GitBranch,
  GitMerge,
  Globe,
  History,
  Image as ImageIcon,
  Layers,
  Lock,
  MessageSquarePlus,
  Mic,
  MicOff,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  Plus,
  Puzzle,
  Radar,
  RefreshCw,
  RotateCw,
  Scale,
  Search,
  Settings,
  Shield,
  ShieldOff,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Square,
  Target,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Users,
  Volume2,
  VolumeX,
  Waves,
  X,
  Zap,
} from 'lucide-react';
import {
  APP_VERSION,
  REASONING_EFFORT_LABELS,
  checkForUpdateUnified,
  detectRuntimeConnection,
  formatModelDisplayName,
  formatUpdateNotesSummary,
  getDefaultMaxOutputForModel,
  getDefaultReasoningEffortForModel,
  getPetWindowVisible,
  getSupportedReasoningEfforts,
  isTauriEnvironment,
  openExternalUrl,
  openSkydiveWindow,
  pickBotCursorColor,
  prepareSidecarForRestartOrUpdate,
  recoverSidecarAfterFailedUpdate,
  relaunchAfterUpdate,
  RuntimeApiClient,
  setPetWindowVisible,
  shouldRelaunchAfterTauriInstall,
  type ActionFrameItem,
  type ActiveImageGenerationJob,
  type AgentCodeCursor,
  type ApprovalDecisionScope,
  type ApprovalRequestPayload,
  type BotComputerState,
  type BotProfile,
  type ChatMessage,
  type CloudAccountInfo,
  type CloudRunLink,
  type CompareCandidateSpec,
  type CompareRunsResponse,
  type ContextBreakdown,
  type DesktopWindowInfo,
  type ExecutionMode,
  type ExternalEditItem,
  type FolderTreeNode,
  type GeneratedImageItem,
  type ModelMetadata,
  type PermissionProfile,
  type PhoneStatusSnapshot,
  type ProviderConfig,
  type QueuedRunInfo,
  type RunEvent,
  type RunUsageMetrics,
  type SaveSkillPayload,
  type ScreenGuideSession,
  type SearchCitation,
  type SubmitUserChoicePayload,
  type UndoRunResult,
  type UpdateCheckInfo,
  type UserChoiceRequestPayload,
  type WorkerReportItem,
  type WorkspaceArtifactRecord,
  type WorkspacePromptCommand,
  type WorktreeInfo,
} from './lib/runtime';
import { buildSafeResearchExportHtml } from './lib/exportHtml';
import { collectWorkspacePaths, scanContentForRisks } from './lib/safetyGuard';
import {
  playVoiceDataUrl,
  startVoiceCapture,
  stopActiveAudio,
  type ActiveVoiceCapture,
} from './lib/voiceRecorder';
import { type PendingBrowserHandover } from './components/BrowserDockBar';
import { PhoneDockBar } from './components/PhoneDockBar';
import { DeepDiveWindow } from './components/DeepDiveWindow';
import { SkydiveEmblem } from './components/SkydiveEmblem';
import { VoiceLivePanel } from './components/VoiceLivePanel';
import { ActionFilmstripDrawer, mergeFilmstripFrames } from './components/ActionFilmstripDrawer';
import { ChatMinimapRail } from './components/ChatMinimapRail';
import { renderSafeMarkdown, splitContextAndBotMentions } from './lib/markdown';
import { sanitizeDisplayError } from './lib/sanitize';
import { isAndroidWebView } from './lib/platform';
import { ApprovalCard } from './components/ApprovalCard';
import { UserChoiceCard } from './components/UserChoiceCard';
import { FolderTreeViewer } from './components/FolderTreeViewer';
import { ImageGenerationCard } from './components/ImageGenerationCard';
import { ActivityVisualizer } from './components/ActivityVisualizer';
import { ThinkingDrawer, type ThinkingStepTelemetry } from './components/ThinkingDrawer';
import { SnowfallOverlay } from './components/SnowfallOverlay';
import { LivePlanAndSubagents, type PlanStepItem, type SubagentActivityItem, type SubagentLaneItem, type TeamMailboxFeedItem } from './components/LivePlanAndSubagents';
import { AnalyticsView } from './components/AnalyticsView';
import { CheckpointsDrawer } from './components/CheckpointsDrawer';
import { CompareArenaView } from './components/CompareArenaView';
import { RegionSnipOverlay } from './components/RegionSnipOverlay';
import { ScreenAnnotateOverlay } from './components/ScreenAnnotateOverlay';
import { ScreenGuideOverlay } from './components/ScreenGuideOverlay';
import { SaveSkillModal } from './components/SaveSkillModal';
import {
  GeminiBot3D,
  SPARK_DEFAULT_AVATAR,
  getDefaultAvatarForBot,
  normalizeBotFinish,
  type BotAvatarConfig,
  type BotMood,
} from './components/GeminiBot3D';
import { BotStudioView } from './components/BotStudioView';
import { GoogleAuthModal, type GoogleAuthStatus } from './components/GoogleAuthModal';
import { ModelBrandLogo, inferModelBrand } from './components/ModelBrandLogo';
import { ModelsStudioView, type ModelPreference, type ReasoningEffort } from './components/ModelsStudioView';
import { LOCALE_STORAGE_KEY, normalizeLocale, useI18n } from './lib/i18n';
import { WorkspaceCodePanel, type ChangedFileEntry } from './components/WorkspaceCodePanel';
import type { WorkbenchTabId } from './components/WorkbenchToolsDrawer';
import { ExtensionsView, SchedulesView } from './components/SecondaryViews';
import { SettingsView } from './components/SettingsView';
import { StudioSelect } from './components/StudioSelect';
import { ProjectFolderModal } from './components/ProjectFolderModal';
import { WindowTitleBar } from './components/WindowTitleBar';
import { ArtifactReviewPanel } from './components/ArtifactReviewPanel';
import { MissionControlView } from './components/MissionControlView';

const EMPTY_WS_ARTIFACTS: WorkspaceArtifactRecord[] = [];

type ActiveView =
  | 'chat'
  | 'bots'
  | 'models'
  | 'extensions'
  | 'schedules'
  | 'analytics'
  | 'mission'
  | 'compare'
  | 'settings';

export type ConvRunStatusState =
  | 'idle'
  | 'running'
  | 'waiting'
  | 'waiting_handover'
  | 'waiting_choice'
  | 'queued'
  | 'error';

export interface ConvRunStatusEntry {
  state: ConvRunStatusState;
  text: string;
}

interface DraftAttachment {
  name: string;
  size: number;
  content: string;
  kind: 'image' | 'file';
  mime_type: string;
}

const EMPTY_ATTACHMENTS: DraftAttachment[] = [];
const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_EVENTS: RunEvent[] = [];
const EMPTY_PLANS: PlanStepItem[] = [];
const EMPTY_SUBAGENTS: SubagentLaneItem[] = [];
const EMPTY_TEAM_MAILBOX: TeamMailboxFeedItem[] = [];
const EMPTY_CHANGED_FILES: Record<string, ChangedFileEntry> = {};
const EMPTY_AGENT_CURSORS: Record<string, AgentCodeCursor> = {};
const EMPTY_QUEUE: QueuedRunInfo[] = [];
const EMPTY_FILMSTRIP: ActionFrameItem[] = [];
const EMPTY_LOADED_SKILLS: { skills: string[]; bytes: number } = { skills: [], bytes: 0 };

const QUICK_MODEL_META: Record<
  string,
  { brand: 'gemini' | 'claude'; badges: string[]; subtitle: string; context: string }
> = {
  'gemini-4-kripton': {
    brand: 'gemini',
    badges: ['Flagship'],
    subtitle: 'Frontier architecture, deep reasoning & full-repo engineering',
    context: '1M',
  },
  'gemini-4-carbon': {
    brand: 'gemini',
    badges: ['Coding'],
    subtitle: 'High-precision coding specialist for refactors & debugging',
    context: '1M',
  },
  'gemini-4-neon': {
    brand: 'gemini',
    badges: ['Fast'],
    subtitle: 'Fast balanced workhorse for rapid iteration & daily coding',
    context: '1M',
  },
  'gemini-4-argon': {
    brand: 'gemini',
    badges: ['Fast', 'Coding'],
    subtitle: 'Compact coding specialist for targeted patches & test suites',
    context: '256K',
  },
  'gemini-4-hydrogen': {
    brand: 'gemini',
    badges: ['Vision', 'Coding'],
    subtitle: 'Ultra-fast multimodal model with native Vision for quick tasks',
    context: '1M',
  },
  'claude-opus-5-5': {
    brand: 'claude',
    badges: ['Flagship', 'Vision'],
    subtitle: 'Deep-reasoning autonomous systems model for multi-agent engineering',
    context: '1M',
  },
  'claude-fable-5-2': {
    brand: 'claude',
    badges: ['Vision'],
    subtitle: 'Precision multimodal model for screenshots, UI audits & craft',
    context: '128K',
  },
};

const SLASH_COMMANDS = [
  { cmd: '/plan', title: 'Plan Mode', desc: 'Switch to Plan Only (no edits, structured step plan)' },
  { cmd: '/cloud', title: 'Cloud Mode', desc: 'Run persistently in Cloud & auto-sync missed results on reconnect' },
  { cmd: '/image', title: 'Generate Image', desc: 'Generate image(s) with Nano Banana (gemini-web-image)' },
  { cmd: '/goal', title: 'Goal Mode', desc: 'Autonomous multi-step goal loop with live checklist & verification' },
  { cmd: '/boost', title: 'Boost Mode', desc: 'Extended deep reasoning, edge-case audit, and full verification' },
  { cmd: '/teamwork', title: 'Teamwork Mode', desc: 'Ping & assign specialized Studio bots and collect their reports' },
  { cmd: '/swarm', title: 'Swarm Mode', desc: 'Launch parallel worker lanes simultaneously and synthesize findings' },
  { cmd: '/verify', title: 'Auto-Verify', desc: 'Automatically verify layout, console/network errors, and tests after edits' },
  { cmd: '/council', title: 'Council Debate', desc: 'Multi-bot peer debate rounds with synthesized final verdict' },
  { cmd: '/nightshift', title: 'Nightshift Mode', desc: 'Extended autonomous unattended verification sweep' },
  { cmd: '/compare', title: 'Compare Models A/B', desc: 'Run prompt side-by-side across two models in A/B Arena' },
  { cmd: '/learn', title: 'Learn Memory', desc: 'Save a persistent rule to Memory Brain (e.g. /learn Always run tests)' },
  { cmd: '/execute', title: 'Execute Mode', desc: 'Switch execution mode back to Execute' },
  { cmd: '/full', title: 'Full Access', desc: 'Grant Full Access permission profile immediately' },
  { cmd: '/auto', title: 'Auto Approve', desc: 'Grant Auto Approve permission profile immediately' },
  { cmd: '/ask', title: 'Ask Every Time', desc: 'Require explicit approval before tool mutations' },
];

const OFFICE_ARCHIVE_EXT_RE = /\.(xlsx|xls|ods|pdf|docx|zip)$/i;
const OFFICE_ARCHIVE_MIMES = new Set([
  'application/pdf',
  'application/zip',
  'application/x-zip-compressed',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

export function isOfficeOrArchiveFile(file: { name: string; type?: string }): boolean {
  if (OFFICE_ARCHIVE_EXT_RE.test(file.name || '')) return true;
  const mime = (file.type || '').toLowerCase().trim();
  return Boolean(mime && OFFICE_ARCHIVE_MIMES.has(mime));
}

const KNOWN_SLASH_SET = new Set([
  '/plan',
  '/cloud',
  '/image',
  '/goal',
  '/browser',
  '/boost',
  '/teamwork',
  '/swarm',
  '/verify',
  '/council',
  '/nightshift',
  '/computer',
  '/execute',
  '/full',
  '/auto',
  '/ask',
]);

export interface SlashParseDefaults {
  executionMode: ExecutionMode;
  permissionProfile: PermissionProfile;
  goalMode: boolean;
  boostMode: boolean;
  teamworkMode: boolean;
  swarmMode: boolean;
  councilMode: boolean;
  nightshiftMode: boolean;
  browserMode: boolean;
  computerMode: boolean;
  imageMode?: boolean;
  cloudMode?: boolean;
  autoVerify: boolean;
}

export interface ParsedSlashModesResult extends SlashParseDefaults {
  imageMode: boolean;
  cloudMode: boolean;
  matchedTokens: string[];
  cleanedPrompt: string;
}

export function parseComposerSlashModes(
  rawText: string,
  defaults: SlashParseDefaults,
): ParsedSlashModesResult {
  const out: ParsedSlashModesResult = {
    ...defaults,
    imageMode: Boolean(defaults.imageMode),
    cloudMode: Boolean(defaults.cloudMode),
    matchedTokens: [],
    cleanedPrompt: rawText.trim(),
  };
  let sawPlan = false;
  let sawExecuteFlag = false;

  // Pasted documentation can mention /cloud or /full. Only leading commands change scope.
  let inCommandPrefix = true;
  const keptLines: string[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const keptWords: string[] = [];
    for (const tok of line.split(/\s+/)) {
      if (!tok) continue;
      const lower = tok.toLowerCase();
      if (inCommandPrefix && KNOWN_SLASH_SET.has(lower)) {
        out.matchedTokens.push(lower);
        if (lower === '/plan') {
          sawPlan = true;
          out.executionMode = 'plan_only';
          out.goalMode = false;
        } else if (lower === '/execute') {
          sawExecuteFlag = true;
          out.executionMode = 'execute';
        } else if (lower === '/cloud') {
          sawExecuteFlag = true;
          out.cloudMode = true;
        } else if (lower === '/image') {
          sawExecuteFlag = true;
          out.imageMode = true;
        } else if (lower === '/goal') {
          sawExecuteFlag = true;
          out.goalMode = true;
        } else if (lower === '/boost') {
          sawExecuteFlag = true;
          out.boostMode = true;
        } else if (lower === '/teamwork') {
          sawExecuteFlag = true;
          out.teamworkMode = true;
        } else if (lower === '/swarm') {
          sawExecuteFlag = true;
          out.swarmMode = true;
        } else if (lower === '/council') {
          sawExecuteFlag = true;
          out.councilMode = true;
        } else if (lower === '/nightshift') {
          sawExecuteFlag = true;
          out.nightshiftMode = true;
        } else if (lower === '/browser') {
          sawExecuteFlag = true;
          out.browserMode = true;
        } else if (lower === '/computer') {
          sawExecuteFlag = true;
          out.computerMode = true;
        } else if (lower === '/verify') {
          out.autoVerify = true;
        } else if (lower === '/full') {
          out.permissionProfile = 'full_access';
        } else if (lower === '/auto') {
          out.permissionProfile = 'auto_approve';
        } else if (lower === '/ask') {
          out.permissionProfile = 'ask_every_time';
        }
      } else {
        inCommandPrefix = false;
        keptWords.push(tok);
      }
    }
    if (keptWords.length > 0) {
      keptLines.push(keptWords.join(' '));
    }
  }

  if (sawPlan) {
    out.executionMode = 'plan_only';
    out.goalMode = false;
  } else if (sawExecuteFlag) {
    out.executionMode = 'execute';
  }
  out.cleanedPrompt = keptLines.join('\n').trim();
  return out;
}

export type PaletteItemKind = 'slash' | 'skill' | 'bot' | 'context' | 'file';

export interface ComposerPaletteItem {
  kind: PaletteItemKind;
  key: string;
  label: string;
  subtitle: string;
}

const CONTEXT_SHORTCUTS: { token: string; subtitle: string }[] = [
  { token: '@errors', subtitle: 'Attach latest terminal/runtime/browser errors' },
  { token: '@git', subtitle: 'Attach current git branch, status & diff summary' },
  { token: '@port', subtitle: 'Attach listening OS TCP ports & preview servers' },
  { token: '@file', subtitle: 'Attach a workspace file path (@file path/to/file)' },
  { token: '@browser', subtitle: 'Attach live browser console/network errors & active URL' },
];

export function buildSlashPaletteItems(params: {
  draft: string;
  workspacePrompts: WorkspacePromptCommand[];
}): { token: string; items: ComposerPaletteItem[] } | null {
  const slashMatch = params.draft.match(/(?:^|\s)(\/[a-z0-9_:-]*)$/i);
  if (!slashMatch) return null;
  const q = slashMatch[1].toLowerCase();
  const builtinItems: ComposerPaletteItem[] = SLASH_COMMANDS
    .filter((c) => c.cmd.startsWith(q))
    .map((c) => ({
      kind: 'slash',
      key: c.cmd,
      label: c.cmd,
      subtitle: c.desc,
    }));
  const seen = new Set(builtinItems.map((i) => i.label.toLowerCase()));
  const customItems: ComposerPaletteItem[] = params.workspacePrompts
    .map((p) => ({
      cmd: `/${p.slug}`,
      desc: p.argument_hint ? `${p.description} — ${p.argument_hint}` : p.description,
      slug: p.slug,
    }))
    .filter((p) => !seen.has(p.cmd.toLowerCase()) && p.cmd.toLowerCase().startsWith(q))
    .map((p) => ({
      kind: 'slash',
      key: `prompt:${p.slug}`,
      label: p.cmd,
      subtitle: p.desc,
    }));
  return { token: slashMatch[1], items: [...builtinItems, ...customItems] };
}

export function buildMentionPaletteItems(params: {
  draft: string;
  bots: Pick<BotProfile, 'id' | 'name' | 'role'>[];
  installedSkills: { name: string; description: string; source_scope: string }[];
  workspaceTree: FolderTreeNode | null;
}): { token: string; items: ComposerPaletteItem[] } {
  const { draft, bots, installedSkills, workspaceTree } = params;

  const fileArgMatch = draft.match(/(?:^|\s)(@file\s+([^\s@]*))$/i);
  if (fileArgMatch) {
    const q = (fileArgMatch[2] || '').toLowerCase();
    const allPaths = Array.from(collectWorkspacePaths(workspaceTree)).sort();
    const fileItems: ComposerPaletteItem[] = allPaths
      .filter((p) => !q || p.toLowerCase().includes(q))
      .slice(0, 20)
      .map((p) => ({
        kind: 'file',
        key: `file:${p}`,
        label: `@file ${p}`,
        subtitle: 'Workspace file reference',
      }));
    return { token: fileArgMatch[1], items: fileItems };
  }

  const mentionMatch = draft.match(/(?:^|\s)(@[a-z0-9_./\\-]*)$/i);
  if (!mentionMatch) {
    return { token: '', items: [] };
  }

  const q = mentionMatch[1].slice(1).toLowerCase();
  const botItems: ComposerPaletteItem[] = bots
    .filter((b) => b.name.toLowerCase().includes(q))
    .map((b) => ({
      kind: 'bot',
      key: `bot:${b.id}`,
      label: `@${b.name}`,
      subtitle: `Bot (${b.role})`,
    }));
  const skillItems: ComposerPaletteItem[] = installedSkills
    .filter((s) => s.name.toLowerCase().includes(q))
    .map((s) => ({
      kind: 'skill',
      key: `skill:${s.name}`,
      label: `@${s.name}`,
      subtitle: `Installed skill (${s.source_scope}): ${s.description}`,
    }));
  const contextItems: ComposerPaletteItem[] = CONTEXT_SHORTCUTS.filter((c) =>
    c.token.slice(1).toLowerCase().includes(q),
  ).map((c) => ({
    kind: 'context',
    key: `ctx:${c.token}`,
    label: c.token,
    subtitle: c.subtitle,
  }));

  const fileItems: ComposerPaletteItem[] =
    q.length > 0
      ? Array.from(collectWorkspacePaths(workspaceTree))
          .filter((p) => p.toLowerCase().includes(q))
          .slice(0, 10)
          .map((p) => ({
            kind: 'file',
            key: `file:${p}`,
            label: `@file ${p}`,
            subtitle: 'Workspace file reference',
          }))
      : [];

  // Bare `@`: keep Studio bots & active @skills FIRST inside top 20 ahead of @errors/@git/@port/@file
  if (q === '') {
    const maxPrimary = contextItems.length > 0 ? Math.max(12, 20 - contextItems.length) : 20;
    const primary = [...botItems, ...skillItems].slice(0, maxPrimary);
    return {
      token: mentionMatch[1],
      items: [...primary, ...contextItems].slice(0, 20),
    };
  }

  return {
    token: mentionMatch[1],
    items: [...botItems, ...skillItems, ...contextItems, ...fileItems].slice(0, 20),
  };
}

export function computeReplayCutoffSeq(params: {
  lastLoadedMsg?: ChatMessage;
  runObj?: { partial_response?: string; last_seq?: number } | null;
  knownSeq?: number;
}): { reuseTrailingAssistant: boolean; replayCutoffSeq: number } {
  const { lastLoadedMsg, runObj, knownSeq = 0 } = params;
  const partial = String(runObj?.partial_response || '');
  const reuseTrailingAssistant = Boolean(
    lastLoadedMsg &&
      lastLoadedMsg.role === 'assistant' &&
      partial.length > 0 &&
      lastLoadedMsg.content === partial,
  );
  if (!reuseTrailingAssistant) {
    return { reuseTrailingAssistant: false, replayCutoffSeq: 0 };
  }
  const serverSeq = Number(runObj?.last_seq ?? knownSeq ?? 0);
  return {
    reuseTrailingAssistant: true,
    replayCutoffSeq: Number.isFinite(serverSeq) && serverSeq > 0 ? serverSeq : 0,
  };
}

export function clampSplitDimension(
  rawPx: number,
  containerPx: number,
  minPanelPx = 320,
  minChatPx = 340,
): number {
  if (!Number.isFinite(containerPx) || containerPx <= 0) {
    return Math.max(minPanelPx, Math.round(rawPx));
  }
  const maxAllowed = Math.max(minPanelPx, containerPx - minChatPx);
  return Math.round(Math.min(maxAllowed, Math.max(minPanelPx, rawPx)));
}

export function resolveBackgroundRunStatus(opts: {
  hasPendingHandover: boolean;
  hasPendingChoice: boolean;
  hasPendingApproval: boolean;
}): 'waiting_handover' | 'waiting_choice' | 'waiting_approval' | 'running' {
  if (opts.hasPendingHandover) return 'waiting_handover';
  if (opts.hasPendingChoice) return 'waiting_choice';
  if (opts.hasPendingApproval) return 'waiting_approval';
  return 'running';
}

const FROST_CORNER_SVG = (
  <svg viewBox="0 0 96 96" fill="none" aria-hidden="true">
    {/* Layered translucent crystalline ice prism bevels — zero web lines */}
    <path
      d="M0 0 L66 0 C48 11 35 20 26 32 C17 44 10 56 0 66 Z"
      fill="rgba(224, 242, 254, 0.24)"
    />
    <path
      d="M0 0 L42 0 C31 9 22 18 16 26 C10 34 5 40 0 44 Z"
      fill="rgba(248, 252, 255, 0.32)"
    />
    <polygon points="0,0 24,0 14,14 0,24" fill="rgba(255, 255, 255, 0.42)" />
    <polygon points="24,0 44,0 26,12 14,14" fill="rgba(186, 230, 253, 0.3)" />
    <polygon points="0,24 14,14 12,26 0,44" fill="rgba(186, 230, 253, 0.28)" />
    {/* Crisp scalloped glaze edge highlight + crystal diamond glints */}
    <path
      d="M1 42 C11 32 16 22 24 15 C32 8 42 5 54 1"
      stroke="rgba(240, 249, 255, 0.66)"
      strokeWidth="1.15"
      strokeLinecap="round"
    />
    <polygon points="10,10 12,7 14,10 12,13" fill="rgba(255, 255, 255, 0.9)" />
    <polygon points="26,5 27.5,3 29,5 27.5,7" fill="rgba(240, 249, 255, 0.8)" />
    <polygon points="5,26 6.5,24 8,26 6.5,28" fill="rgba(240, 249, 255, 0.8)" />
  </svg>
);

function ChatFreezeOverlay() {
  return (
    <div className="chat-freeze-overlay" data-testid="chat-freeze-overlay" aria-hidden="true">
      <div className="chat-freeze-edge-top" />
      <div className="chat-freeze-edge-bottom" />
      <div className="chat-freeze-corner tl">{FROST_CORNER_SVG}</div>
      <div className="chat-freeze-corner tr">{FROST_CORNER_SVG}</div>
      <div className="chat-freeze-corner bl">{FROST_CORNER_SVG}</div>
      <div className="chat-freeze-corner br">{FROST_CORNER_SVG}</div>
    </div>
  );
}

const MemoizedMarkdownContent = React.memo(function MemoizedMarkdownContent({
  content,
  streaming,
  botNames,
  className = 'reading-prose',
  testId,
}: {
  content: string;
  streaming: boolean;
  botNames: string[];
  className?: string;
  testId?: string;
}) {
  const html = useMemo(() => renderSafeMarkdown(content, streaming, botNames), [content, streaming, botNames]);
  return <div className={className} data-testid={testId} dangerouslySetInnerHTML={{ __html: html }} />;
});

export const PERMISSION_PROFILE_STORAGE_KEY = 'gemini_bots_permission_profile';

export function readStoredPermissionProfile(): PermissionProfile {
  try {
    if (typeof localStorage === 'undefined') return 'ask_every_time';
    const saved = localStorage.getItem(PERMISSION_PROFILE_STORAGE_KEY);
    if (saved === 'auto_approve' || saved === 'full_access' || saved === 'ask_every_time') {
      return saved;
    }
  } catch {}
  return 'ask_every_time';
}

export function persistPermissionProfile(next: PermissionProfile): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(PERMISSION_PROFILE_STORAGE_KEY, next);
    }
  } catch {}
}

const RosterRow = React.memo(function RosterRow({ id, name, role, shape, finish, selected, expanded, mood, choose }: {
  id: string; name: string; role: string; shape: BotAvatarConfig['shape']; finish: BotAvatarConfig['finish'];
  selected: boolean; expanded: boolean; mood: BotMood; choose: (id:string)=>void;
}) {
  return <div className="bot-roster-row">
    <button type="button" className={`bot-roster-item ${selected ? 'active' : ''}`}
      style={{flex:1,minWidth:0}} title={`${name} (${role})`} onClick={() => choose(id)}>
      <GeminiBot3D shape={shape} finish={normalizeBotFinish(finish)} mood={mood} animateSmall={false} size={26}/>
      {expanded && <><span style={{flex:1,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{name}</span>
      {selected && <span className="bot-dot"/>}</>}
    </button>
  </div>;
});

export function App() {
  const { t, locale, setLocale } = useI18n();
  const [client, setClient] = useState<RuntimeApiClient | null>(null);
  const [view, setView] = useState<ActiveView>('chat');
  const [requestedAdminTab, setRequestedAdminTab] = useState<'plan' | 'users' | 'providers'>('providers');
  const [adminFocusNonce, setAdminFocusNonce] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 900 : true,
  );
  const closeSidebarOnMobile = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 900) {
      setSidebarOpen(false);
    }
  };
  const [rightToolsOpen, setRightToolsOpen] = useState(false);
  const [fontMode, setFontMode] = useState<'sans' | 'serif' | 'mono'>('sans');
  const [fontSize, setFontSize] = useState<string>('14px');
  const [reducedMotion, setReducedMotion] = useState(false);
  const [themePref, setThemePref] = useState<StudioThemePref>(() => readStoredTheme());
  const [winter, setWinter] = useState(() => typeof localStorage !== 'undefined' && localStorage.getItem('minis.winter') === 'on');
  const policyTail = useRef(Promise.resolve());
  const policySequence = useRef(0);
  type PolicyEdit = { execution_mode?: ExecutionMode; permission_profile?: PermissionProfile };
  const [policyRequest, setPolicyRequest] = useState<{ run: string; conv: string; patch: PolicyEdit; failed: boolean } | null>(null);
  const metadataTail = useRef(Promise.resolve());
  const avatarTail = useRef(Promise.resolve());

  const [providers, setProviders] = useState<ProviderConfig[]>([]);
  const [models, setModels] = useState<ModelMetadata[]>([]);
  const [modelPrefs, setModelPrefs] = useState<Record<string, ModelPreference>>({});
  const [showModelPopover, setShowModelPopover] = useState(false);
  const modelPopoverRef = useRef<HTMLDivElement | null>(null);

  const [bots, setBots] = useState<BotProfile[]>([]);
  const [avatarMap, setAvatarMap] = useState<Record<string, BotAvatarConfig>>({});
  const [googleAuthStatus, setGoogleAuthStatus] = useState<GoogleAuthStatus | null>(null);
  const [cloudAccount, setCloudAccount] = useState<CloudAccountInfo | null>(null);
  const [showGoogleAuthModal, setShowGoogleAuthModal] = useState(false);
  const [sidebarAvatarFailed, setSidebarAvatarFailed] = useState(false);

  const [conversations, setConversations] = useState<any[]>([]);
  const [activeConvId, setActiveConvId] = useState<string>('conv_default');
  const [messagesByConv, setMessagesByConv] = useState<Record<string, ChatMessage[]>>({});
  const drafts = useRef<Record<string, string>>({});
  const [, refreshDraft] = React.useReducer((v: number) => v + 1, 0);
  const draftByConv = drafts.current;
  const setDraftByConv = (next: React.SetStateAction<Record<string,string>>) => {
    drafts.current = typeof next === 'function' ? next(drafts.current) : next;
    refreshDraft();
  };
  const [attachmentsByConv, setAttachmentsByConv] = useState<Record<string, DraftAttachment[]>>({});

  const [workspaceRoot, setWorkspaceRoot] = useState<string | null>(null);
  const [recentWorkspaces, setRecentWorkspaces] = useState<{ id?: string; name?: string; root_path: string }[]>([]);
  const [showProjectModal, setShowProjectModal] = useState(false);
  const [workspaceTree, setWorkspaceTree] = useState<FolderTreeNode | null>(null);
  const [codePanelOpen, setCodePanelOpen] = useState(false);
  const [activeCodeFile, setActiveCodeFile] = useState<string | null>(null);
  const [changedFilesByConv, setChangedFilesByConv] = useState<
    Record<string, Record<string, ChangedFileEntry>>
  >({});
  const [agentCodeCursorsByConv, setAgentCodeCursorsByConv] = useState<
    Record<string, Record<string, AgentCodeCursor>>
  >({});
  const [aiHighlightRange, setAiHighlightRange] = useState<{ start: number; end: number } | null>(null);

  const [selectedBotId, setSelectedBotId] = useState<string>('direct_model');
  const [botsExpanded, setBotsExpanded] = useState<boolean>(false);
  const [selectedProviderId, setSelectedProviderId] = useState<string>('gemini_studio');
  const [selectedModelId, setSelectedModelId] = useState<string>('gemini-4-kripton');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() => {
    const saved = localStorage.getItem('gemini_bots_reasoning_effort');
    return saved === 'off' ||
      saved === 'low' ||
      saved === 'medium' ||
      saved === 'high' ||
      saved === 'xhigh' ||
      saved === 'max' ||
      saved === 'adaptive'
      ? saved
      : 'high';
  });
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('execute');
  const [permissionProfile, setPermissionProfile] = useState<PermissionProfile>(() =>
    readStoredPermissionProfile(),
  );

  const [globalSystemPrompt, setGlobalSystemPrompt] = useState('');
  const [workspaceSystemPrompt, setWorkspaceSystemPrompt] = useState('');
  const [workspaceRulesText, setWorkspaceRulesText] = useState('');
  const [workspaceRulesLoaded, setWorkspaceRulesLoaded] = useState(false);
  const [workspacePrompts, setWorkspacePrompts] = useState<WorkspacePromptCommand[]>([]);
  const [rulesRefreshNonce, setRulesRefreshNonce] = useState(0);

  const [activeRunIdByConv, setActiveRunIdByConv] = useState<Record<string, string | null>>({});
  const [lastRunIdByConv, setLastRunIdByConv] = useState<Record<string, string | null>>({});
  const [lastEditRunIdByConv, setLastEditRunIdByConv] = useState<Record<string, string | null>>({});
  const [runStatusByConv, setRunStatusByConv] = useState<Record<string, ConvRunStatusEntry>>({});
  const [eventsByConv, setEventsByConv] = useState<Record<string, RunEvent[]>>({});
  const [plansByConv, setPlansByConv] = useState<Record<string, PlanStepItem[]>>({});
  const [liveFocusByConv, setLiveFocusByConv] = useState<Record<string, string | null>>({});
  const [workspaceArtifactsByConv, setWorkspaceArtifactsByConv] = useState<
    Record<string, WorkspaceArtifactRecord[]>
  >({});
  const [artifactBusy, setArtifactBusy] = useState(false);
  const [subagentsByConv, setSubagentsByConv] = useState<Record<string, SubagentLaneItem[]>>({});
  const [teamMailboxByConv, setTeamMailboxByConv] = useState<Record<string, TeamMailboxFeedItem[]>>({});
  const [pendingApprovalByConv, setPendingApprovalByConv] = useState<
    Record<string, ApprovalRequestPayload | null>
  >({});
  const [pendingHandoverByConv, setPendingHandoverByConv] = useState<
    Record<string, PendingBrowserHandover | null>
  >({});
  const [pendingChoiceByConv, setPendingChoiceByConv] = useState<
    Record<string, UserChoiceRequestPayload | null>
  >({});
  const [choiceBusy, setChoiceBusy] = useState(false);
  const [queuedRunsByConv, setQueuedRunsByConv] = useState<Record<string, QueuedRunInfo[]>>({});
  const [filmstripByConv, setFilmstripByConv] = useState<Record<string, ActionFrameItem[]>>({});
  const [loadedSkillsByConv, setLoadedSkillsByConv] = useState<
    Record<string, { skills: string[]; bytes: number }>
  >({});
  const [verdictsByConv, setVerdictsByConv] = useState<Record<string, string | null>>({});
  const [councilModeByConv, setCouncilModeByConv] = useState<Record<string, boolean>>({});
  const [justFinishedHappy, setJustFinishedHappy] = useState(false);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showContextModal, setShowContextModal] = useState(false);
  const [contextBreakdown, setContextBreakdown] = useState<ContextBreakdown | null>(null);
  const [isComposingIme, setIsComposingIme] = useState(false);
  const [dragOverComposer, setDragOverComposer] = useState(false);

  const [chatFilter, setChatFilter] = useState<'active' | 'attention' | 'archived'>('active');
  const [confirmDeleteConv, setConfirmDeleteConv] = useState<{ id: string; title: string } | null>(null);
  const [botComputerState, setBotComputerState] = useState<BotComputerState | null>(null);
  const [botDesktopBusy, setBotDesktopBusy] = useState(false);
  const [petVisible, setPetVisible] = useState(false);
  const [goalMode, setGoalMode] = useState(false);
  const [boostMode, setBoostMode] = useState(false);
  const [teamworkMode, setTeamworkMode] = useState(false);
  const [swarmMode, setSwarmMode] = useState(false);
  const [councilMode, setCouncilMode] = useState(false);
  const [nightshiftMode, setNightshiftMode] = useState(false);
  const [browserMode, setBrowserMode] = useState(false);
  const [computerMode, setComputerMode] = useState(false);
  const [imageMode, setImageMode] = useState(false);
  const [skydiveStandaloneOpen, setSkydiveStandaloneOpen] = useState(false);
  const [skydiveWindowOpen, setSkydiveWindowOpen] = useState(false);
  const [cloudMode, setCloudMode] = useState(false);
  const [cloudRunsList, setCloudRunsList] = useState<CloudRunLink[]>([]);
  const cloudRunsListRef = useRef<CloudRunLink[]>([]);
  cloudRunsListRef.current = cloudRunsList;
  // An SSE terminal frame may arrive before POST resolution or the next Cloud sync.
  const finishedRunIdsRef = useRef(new Set<string>());
  const cloudLinkedRunIdsRef = useRef<Set<string>>(new Set());
  const cloudAttachInFlightRef = useRef<Set<string>>(new Set());
  const [cloudSyncing, setCloudSyncing] = useState(false);
  const [cloudSyncNotice, setCloudSyncNotice] = useState<string | null>(null);
  const [dismissedFailedCloudIds, setDismissedFailedCloudIds] = useState<string[]>([]);
  const [browserOffline, setBrowserOffline] = useState<boolean>(
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  const [festiveHatEnabled, setFestiveHatEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem('gemini_bots_festive_hat') !== 'false';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    document.documentElement.setAttribute('data-festive-hat', festiveHatEnabled ? 'true' : 'false');
    try {
      localStorage.setItem('gemini_bots_festive_hat', festiveHatEnabled ? 'true' : 'false');
    } catch {}
  }, [festiveHatEnabled]);
  const [activeImageGenByConv, setActiveImageGenByConv] = useState<
    Record<string, Record<string, ActiveImageGenerationJob>>
  >({});

  // Wave 2: Browser Dock, Auto-Verify, Action Filmstrip, Resizable Split Workbench
  const [browserDockOpen, setBrowserDockOpen] = useState(false);
  const [phoneDockOpen, setPhoneDockOpen] = useState(false);
  const [phoneStatus, setPhoneStatus] = useState<PhoneStatusSnapshot | null>(null);
  const [voiceLiveOpen, setVoiceLiveOpen] = useState(false);
  const [selectedBrowserProfileId, setSelectedBrowserProfileId] = useState<string>('');
  const [autoVerify, setAutoVerify] = useState<boolean>(false);
  const [filmstripOpen, setFilmstripOpen] = useState<boolean>(false);
  const [previewDefaultUrl, setPreviewDefaultUrl] = useState<string | null>(null);

  const [codePanelWidth, setCodePanelWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('gemini_bots_code_panel_width') || 0);
      return Number.isFinite(saved) && saved >= 360 ? Math.min(saved, 640) : 520;
    } catch {
      return 520;
    }
  });
  const [codePanelHeight, setCodePanelHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('gemini_bots_code_panel_height') || 0);
      return Number.isFinite(saved) && saved >= 180 ? saved : 300;
    } catch {
      return 300;
    }
  });
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const workspaceSplitRef = useRef<HTMLDivElement | null>(null);

  // v0.9.0 Auto-Updater, Privacy Blur, Command Palette, Window Snap, Context Trim, Export & Background Run Sync
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckInfo | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [privacyBlur, setPrivacyBlur] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandPaletteQuery, setCommandPaletteQuery] = useState('');
  const [commandPaletteIdx, setCommandPaletteIdx] = useState(0);
  const commandPaletteInputRef = useRef<HTMLInputElement | null>(null);
  const lastFocusedBeforeModalRef = useRef<HTMLElement | null>(null);
  const [requestedCodeTab, setRequestedCodeTab] = useState<'code' | 'diff' | 'preview' | 'tools' | null>(null);
  const [requestedToolsTab, setRequestedToolsTab] = useState<WorkbenchTabId | null>(null);
  const [codeTabNonce, setCodeTabNonce] = useState(0);
  const [codeRefreshNonce, setCodeRefreshNonce] = useState(0);
  const handleRequestedCodeTabConsumed = useMemo(
    () => () => {
      setRequestedCodeTab(null);
      setRequestedToolsTab(null);
    },
    [],
  );
  const [windowSnapOpen, setWindowSnapOpen] = useState(false);
  const [windowSnapLoading, setWindowSnapLoading] = useState(false);
  const [desktopWindows, setDesktopWindows] = useState<DesktopWindowInfo[]>([]);
  const windowSnapRef = useRef<HTMLDivElement | null>(null);
  const [exportStatusMsg, setExportStatusMsg] = useState('');
  const [trimBusy, setTrimBusy] = useState(false);
  const [bgNotifications, setBgNotifications] = useState<
    {
      convId: string;
      title: string;
      status: 'completed' | 'failed' | 'waiting_approval' | 'waiting_handover' | 'waiting_choice';
      preview?: string;
    }[]
  >([]);
  const [convBadgeMap, setConvBadgeMap] = useState<
    Record<
      string,
      'running' | 'waiting_approval' | 'waiting_handover' | 'waiting_choice' | 'queued' | 'completed' | 'failed'
    >
  >({});
  const backgroundRunsRef = useRef<
    Map<string, { runId: string; convId: string; title: string; status: string }>
  >(new Map());
  const activeRunIdRef = useRef<string | null>(null);
  const activeRunIdByConvRef = useRef<Record<string, string | null>>({});
  const pendingStreamDeltasRef = useRef<
    Map<string, { convId: string; msgId: string; content: string; reasoning: string }>
  >(new Map());
  const streamDeltaRafRef = useRef<number | null>(null);
  const messagesByConvRef = useRef<Record<string, ChatMessage[]>>({});
  const changedFilesByConvRef = useRef<Record<string, Record<string, ChangedFileEntry>>>({});
  const workspaceRootRef = useRef<string | null>(workspaceRoot);
  workspaceRootRef.current = workspaceRoot;
  const queuedRunsByConvRef = useRef<Record<string, QueuedRunInfo[]>>({});
  const pendingApprovalByConvRef = useRef<Record<string, ApprovalRequestPayload | null>>({});
  const pendingHandoverByConvRef = useRef<Record<string, PendingBrowserHandover | null>>({});
  const pendingChoiceByConvRef = useRef<Record<string, UserChoiceRequestPayload | null>>({});
  const [installedSkills, setInstalledSkills] = useState<
    { id: string; name: string; description: string; source_scope: string; active_winner: boolean }[]
  >([]);
  const [paletteIndex, setPaletteIndex] = useState(0);
  const composerInputRef = useRef<ChatComposerHandle | null>(null);
  const newChatInFlightRef = useRef(false);

  const [voiceModel, setVoiceModel] = useState('heygen/heygen-voice-1-turbo');
  const [voiceName, setVoiceName] = useState('noelle');
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [speakingError, setSpeakingError] = useState<{ msgId: string; error: string } | null>(null);
  const [messageFeedback, setMessageFeedback] = useState<Record<string, { vote: 'up' | 'down'; note?: string | null }>>({});
  const [feedbackNoteMsgId, setFeedbackNoteMsgId] = useState<string | null>(null);
  const [feedbackNoteDraft, setFeedbackNoteDraft] = useState('');

  // M2-M4 Feature States (Telemetry, Compare Arena, Save Skill, Worktrees, Region Snip, Checkpoints, External Edits)
  const [runTelemetryByMsgId, setRunTelemetryByMsgId] = useState<
    Record<
      string,
      {
        startedAtMs?: number;
        modelId?: string | null;
        reasoningEffort?: string | null;
        adaptiveMode?: boolean;
        tokensPerSec?: number | null;
        ttftMs?: number | null;
        thinkingMs?: number | null;
        llmMs?: number | null;
        toolMs?: number | null;
        totalMs?: number | null;
        providerTier?: string | null;
        failoverCount?: number | null;
        cachedTokens?: number | null;
        upstreamLatencyMs?: number | null;
        effortStatus?: 'applied' | 'mapped' | 'unsupported' | string | null;
        effortApplied?: string | null;
        contextBuildMs?: number | null;
        routingMs?: number | null;
        usage?: RunUsageMetrics | null;
        steps: ThinkingStepTelemetry[];
      }
    >
  >({});

  const [comparePrompt, setComparePrompt] = useState('');
  const [compareArena, setCompareArena] = useState<CompareRunsResponse | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState('');
  const [compareApplyingWinner, setCompareApplyingWinner] = useState<'a' | 'b' | null>(null);
  const [compareAppliedNotice, setCompareAppliedNotice] = useState('');
  const [compareCandidateA, setCompareCandidateA] = useState<CompareCandidateSpec>({
    provider_id: 'gemini_studio',
    model_id: 'gemini-4-kripton',
    reasoning_effort: 'low',
  });
  const [compareCandidateB, setCompareCandidateB] = useState<CompareCandidateSpec>({
    provider_id: 'gemini_studio',
    model_id: 'gemini-4-neon',
    reasoning_effort: 'high',
  });

  const [saveSkillModalOpen, setSaveSkillModalOpen] = useState(false);
  const [isolateWorktreeByConv, setIsolateWorktreeByConv] = useState<Record<string, boolean>>({});
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [worktreeBusy, setWorktreeBusy] = useState<string | null>(null);
  const [worktreeNotice, setWorktreeNotice] = useState('');

  const [regionSnipOpen, setRegionSnipOpen] = useState(false);
  const [screenAnnotateOpen, setScreenAnnotateOpen] = useState(false);
  const [activeScreenGuide, setActiveScreenGuide] = useState<ScreenGuideSession | null>(null);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const [externalEdits, setExternalEdits] = useState<ExternalEditItem[]>([]);
  const externalEditsReqSeqRef = useRef(0);
  const externalEditsDismissedWsRef = useRef<Record<string, boolean>>({});

  const sseUnsubsByConvRef = useRef<Map<string, () => void>>(new Map());
  const sseRunIdByConvRef = useRef<Map<string, string>>(new Map());
  const lastSeqByRunRef = useRef<Map<string, number>>(new Map());
  const streamMsgIdByRunRef = useRef<Map<string, string>>(new Map());
  const queuedUserMsgByRunRef = useRef<Map<string, ChatMessage>>(new Map());
  const clientRef = useRef<RuntimeApiClient | null>(null);
  const activeConvIdRef = useRef<string>('conv_default');
  const convSelectionSeqRef = useRef<number>(0);
  const speakReqIdRef = useRef<number>(0);
  const conversationsRef = useRef<any[]>([]);
  const selectConversationRef = useRef<(conv: any) => Promise<void>>(async () => {});
  const handleSendRef = useRef<
    (_ev?: unknown, overridePrompt?: string, overrideAttachments?: any[]) => Promise<void>
  >(async () => {});
  const unpersistedConvsRef = useRef<Map<string, any>>(new Map());
  const pendingSendConvIdsRef = useRef<Set<string>>(new Set());
  const inFlightCreateRunRef = useRef<Record<string, Promise<void>>>({});
  const [sendingConvIdState, setSendingConvIdState] = useState<string | null>(null);
  const happyTimerRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef<boolean>(true);
  const programmaticScrollRef = useRef<boolean>(false);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const activeCaptureRef = useRef<ActiveVoiceCapture | null>(null);
  const voiceModelRef = useRef('heygen/heygen-voice-1-turbo');
  const voiceNameRef = useRef('noelle');

  const messages = useMemo(
    () => messagesByConv[activeConvId] ?? EMPTY_MESSAGES,
    [messagesByConv, activeConvId],
  );
  const activeRunId = activeRunIdByConv[activeConvId] ?? null;
  const lastRunId = lastRunIdByConv[activeConvId] ?? null;
  const lastEditRunId = lastEditRunIdByConv[activeConvId] ?? null;
  const runEvents = useMemo(
    () => eventsByConv[activeConvId] ?? EMPTY_EVENTS,
    [eventsByConv, activeConvId],
  );
  const livePlanSteps = useMemo(
    () => plansByConv[activeConvId] ?? EMPTY_PLANS,
    [plansByConv, activeConvId],
  );
  const liveFocus = liveFocusByConv[activeConvId] ?? null;
  const activeWorkspaceArtifacts = useMemo(
    () => workspaceArtifactsByConv[activeConvId] ?? EMPTY_WS_ARTIFACTS,
    [workspaceArtifactsByConv, activeConvId],
  );
  const liveSubagents = useMemo(
    () => subagentsByConv[activeConvId] ?? EMPTY_SUBAGENTS,
    [subagentsByConv, activeConvId],
  );
  const liveTeamMailbox = useMemo(
    () => teamMailboxByConv[activeConvId] ?? EMPTY_TEAM_MAILBOX,
    [teamMailboxByConv, activeConvId],
  );
  const changedFiles = useMemo(
    () => changedFilesByConv[activeConvId] ?? EMPTY_CHANGED_FILES,
    [changedFilesByConv, activeConvId],
  );
  const activeAgentCursors = useMemo(
    () => Object.values(agentCodeCursorsByConv[activeConvId] ?? EMPTY_AGENT_CURSORS),
    [agentCodeCursorsByConv, activeConvId],
  );
  const pendingApproval = pendingApprovalByConv[activeConvId] ?? null;
  const pendingHandover = pendingHandoverByConv[activeConvId] ?? null;
  const pendingChoice = pendingChoiceByConv[activeConvId] ?? null;
  const queuedRuns = useMemo(
    () => queuedRunsByConv[activeConvId] ?? EMPTY_QUEUE,
    [queuedRunsByConv, activeConvId],
  );
  const filmstripFrames = useMemo(
    () => filmstripByConv[activeConvId] ?? EMPTY_FILMSTRIP,
    [filmstripByConv, activeConvId],
  );
  const loadedSkillsInfo = loadedSkillsByConv[activeConvId] ?? EMPTY_LOADED_SKILLS;
  const activeLoadedSkills = loadedSkillsInfo.skills;
  const activeLoadedSkillsBytes = loadedSkillsInfo.bytes;
  const councilVerdict = verdictsByConv[activeConvId] ?? null;
  const effectiveCouncilMode = councilMode || Boolean(councilModeByConv[activeConvId]);
  const activeRunStatus = runStatusByConv[activeConvId] ?? { state: 'idle' as const, text: '' };
  const runStatusState = activeRunStatus.state;
  const runStatusText = activeRunStatus.text;
  const visualizerStatusState: 'idle' | 'running' | 'waiting' | 'error' =
    runStatusState === 'waiting_handover' || runStatusState === 'waiting_choice'
      ? 'waiting'
      : runStatusState === 'queued'
        ? 'running'
        : runStatusState;
  const showBrowserDock = browserDockOpen || browserMode || Boolean(pendingHandover);
  const mergedFilmstripCount = useMemo(
    () => mergeFilmstripFrames(filmstripFrames, runEvents).length,
    [filmstripFrames, runEvents],
  );

  const setMessagesForConv = (
    convId: string,
    updater: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[]),
  ) => {
    setMessagesByConv((prev) => {
      const cur = prev[convId] ?? [];
      const next = typeof updater === 'function' ? updater(cur) : updater;
      const out = { ...prev, [convId]: next };
      messagesByConvRef.current = out;
      return out;
    });
  };
  const setMessages = (updater: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => {
    setMessagesForConv(activeConvIdRef.current, updater);
  };

  const flushPendingStreamDeltas = (onlyConvId?: string) => {
    const pending = pendingStreamDeltasRef.current;
    if (pending.size === 0) return;
    const byConv = new Map<string, Map<string, { content: string; reasoning: string }>>();
    for (const [k, entry] of pending.entries()) {
      if (onlyConvId && entry.convId !== onlyConvId) continue;
      if (!entry.content && !entry.reasoning) {
        pending.delete(k);
        continue;
      }
      let msgMap = byConv.get(entry.convId);
      if (!msgMap) {
        msgMap = new Map();
        byConv.set(entry.convId, msgMap);
      }
      const prevChunk = msgMap.get(entry.msgId);
      msgMap.set(entry.msgId, {
        content: (prevChunk?.content || '') + entry.content,
        reasoning: (prevChunk?.reasoning || '') + entry.reasoning,
      });
      pending.delete(k);
    }
    for (const [cid, msgMap] of byConv.entries()) {
      setMessagesForConv(cid, (prev) =>
        prev.map((m) => {
          const patch = msgMap.get(m.id);
          if (!patch) return m;
          return {
            ...m,
            content: patch.content ? m.content + patch.content : m.content,
            reasoning_summary: patch.reasoning
              ? (m.reasoning_summary || '') + patch.reasoning
              : m.reasoning_summary,
            streaming: true,
          };
        }),
      );
    }
  };

  useEffect(() => {
    const handleBeforeUnload = () => {
      const api = clientRef.current;
      const hasActive =
        Boolean(activeRunIdRef.current) || Object.values(activeRunIdByConvRef.current).some(Boolean);
      if (api && hasActive) {
        void api.handoffActiveRunsToCloud(true).catch(() => {});
      }
    };
    window.addEventListener('pagehide', handleBeforeUnload);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('pagehide', handleBeforeUnload);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      if (streamDeltaRafRef.current !== null) {
        window.clearTimeout(streamDeltaRafRef.current);
        streamDeltaRafRef.current = null;
      }
    };
  }, []);

  const setActiveRunIdForConv = (convId: string, runId: string | null) => {
    setActiveRunIdByConv((prev) => {
      const out = { ...prev, [convId]: runId };
      activeRunIdByConvRef.current = out;
      return out;
    });
    if (convId === activeConvIdRef.current) {
      activeRunIdRef.current = runId;
    }
  };
  const setLastRunIdForConv = (convId: string, runId: string | null) => {
    setLastRunIdByConv((prev) => ({ ...prev, [convId]: runId }));
  };
  const setLastEditRunIdForConv = (convId: string, runId: string | null) => {
    setLastEditRunIdByConv((prev) => ({ ...prev, [convId]: runId }));
  };
  const setRunStatusForConv = (
    convId: string,
    updater: ConvRunStatusEntry | ((prev: ConvRunStatusEntry) => ConvRunStatusEntry),
  ) => {
    setRunStatusByConv((prev) => {
      const cur = prev[convId] ?? { state: 'idle' as const, text: '' };
      const next = typeof updater === 'function' ? updater(cur) : updater;
      return { ...prev, [convId]: next };
    });
  };
  const setRunStatusText = (text: string) => {
    setRunStatusForConv(activeConvIdRef.current, (cur) => ({ ...cur, text }));
  };
  const setRunStatusState = (state: ConvRunStatusState) => {
    setRunStatusForConv(activeConvIdRef.current, (cur) => ({ ...cur, state }));
  };
  const setEventsForConv = (
    convId: string,
    updater: RunEvent[] | ((prev: RunEvent[]) => RunEvent[]),
  ) => {
    setEventsByConv((prev) => {
      const cur = prev[convId] ?? [];
      const nextRaw = typeof updater === 'function' ? updater(cur) : updater;
      const next = nextRaw.length > 250 ? nextRaw.slice(-250) : nextRaw;
      if (next === cur) return prev;
      return { ...prev, [convId]: next };
    });
  };
  const setPlansForConv = (
    convId: string,
    updater: PlanStepItem[] | ((prev: PlanStepItem[]) => PlanStepItem[]),
  ) => {
    setPlansByConv((prev) => {
      const cur = prev[convId] ?? [];
      const next = typeof updater === 'function' ? updater(cur) : updater;
      return { ...prev, [convId]: next };
    });
  };
  const setSubagentsForConv = (
    convId: string,
    updater: SubagentLaneItem[] | ((prev: SubagentLaneItem[]) => SubagentLaneItem[]),
  ) => {
    setSubagentsByConv((prev) => {
      const cur = prev[convId] ?? [];
      const next = typeof updater === 'function' ? updater(cur) : updater;
      return { ...prev, [convId]: next };
    });
  };
  const setTeamMailboxForConv = (
    convId: string,
    updater: TeamMailboxFeedItem[] | ((prev: TeamMailboxFeedItem[]) => TeamMailboxFeedItem[]),
  ) => {
    setTeamMailboxByConv((prev) => {
      const cur = prev[convId] ?? [];
      const next = typeof updater === 'function' ? updater(cur) : updater;
      return { ...prev, [convId]: next };
    });
  };
  const setChangedFilesForConv = (
    convId: string,
    updater:
      | Record<string, ChangedFileEntry>
      | ((prev: Record<string, ChangedFileEntry>) => Record<string, ChangedFileEntry>),
  ) => {
    setChangedFilesByConv((prev) => {
      const cur = prev[convId] ?? {};
      const next = typeof updater === 'function' ? updater(cur) : updater;
      const out = { ...prev, [convId]: next };
      changedFilesByConvRef.current = out;
      return out;
    });
  };
  const setPendingApprovalForConv = (convId: string, val: ApprovalRequestPayload | null) => {
    setPendingApprovalByConv((prev) => {
      const out = { ...prev, [convId]: val };
      pendingApprovalByConvRef.current = out;
      return out;
    });
  };
  const setPendingHandoverForConv = (convId: string, val: PendingBrowserHandover | null) => {
    setPendingHandoverByConv((prev) => {
      const out = { ...prev, [convId]: val };
      pendingHandoverByConvRef.current = out;
      return out;
    });
  };
  const setPendingChoiceForConv = (convId: string, val: UserChoiceRequestPayload | null) => {
    pendingChoiceByConvRef.current = { ...pendingChoiceByConvRef.current, [convId]: val };
    setPendingChoiceByConv((prev) => {
      const out = { ...prev, [convId]: val };
      pendingChoiceByConvRef.current = out;
      return out;
    });
  };
  const setQueuedRunsForConv = (
    convId: string,
    updater: QueuedRunInfo[] | ((prev: QueuedRunInfo[]) => QueuedRunInfo[]),
  ) => {
    setQueuedRunsByConv((prev) => {
      const cur = prev[convId] ?? [];
      const next = typeof updater === 'function' ? updater(cur) : updater;
      const out = { ...prev, [convId]: next };
      queuedRunsByConvRef.current = out;
      return out;
    });
  };
  const setFilmstripForConv = (
    convId: string,
    updater: ActionFrameItem[] | ((prev: ActionFrameItem[]) => ActionFrameItem[]),
  ) => {
    setFilmstripByConv((prev) => {
      const cur = prev[convId] ?? [];
      const nextRaw = typeof updater === 'function' ? updater(cur) : updater;
      const next = nextRaw.length > 40 ? nextRaw.slice(-40) : nextRaw;
      if (next === cur) return prev;
      return { ...prev, [convId]: next };
    });
  };
  const setLoadedSkillsForConv = (
    convId: string,
    updater:
      | { skills: string[]; bytes: number }
      | ((prev: { skills: string[]; bytes: number }) => { skills: string[]; bytes: number }),
  ) => {
    setLoadedSkillsByConv((prev) => {
      const cur = prev[convId] ?? EMPTY_LOADED_SKILLS;
      const next = typeof updater === 'function' ? updater(cur) : updater;
      return { ...prev, [convId]: next };
    });
  };
  const setVerdictsForConv = (convId: string, val: string | null) => {
    setVerdictsByConv((prev) => ({ ...prev, [convId]: val }));
  };
  const setCouncilModeForConv = (convId: string, val: boolean) => {
    setCouncilModeByConv((prev) => ({ ...prev, [convId]: val }));
  };
  const setImageJobsForConv = (
    convId: string,
    updater:
      | Record<string, ActiveImageGenerationJob>
      | ((prev: Record<string, ActiveImageGenerationJob>) => Record<string, ActiveImageGenerationJob>),
  ) => {
    setActiveImageGenByConv((prev) => {
      const cur = prev[convId] ?? {};
      const next = typeof updater === 'function' ? updater(cur) : updater;
      return { ...prev, [convId]: next };
    });
  };
  const resolveRuntimeImageUrl = (u: string) => (client ? client.resolveImageUrl(u) : u);
  const closeStreamForConv = (convId: string) => {
    const fn = sseUnsubsByConvRef.current.get(convId);
    if (fn) {
      fn();
      sseUnsubsByConvRef.current.delete(convId);
    }
    sseRunIdByConvRef.current.delete(convId);
  };

  useEffect(() => {
    activeConvIdRef.current = activeConvId;
    activeRunIdRef.current = activeRunIdByConvRef.current[activeConvId] ?? null;
  }, [activeConvId]);

  useEffect(() => {
    activeRunIdRef.current = activeRunId;
  }, [activeRunId]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    if (browserMode) {
      setBrowserDockOpen(true);
    }
  }, [browserMode]);

  const attachments = useMemo(
    () => attachmentsByConv[activeConvId] ?? EMPTY_ATTACHMENTS,
    [attachmentsByConv, activeConvId],
  );
  const setCurrentAttachments = (
    updater: DraftAttachment[] | ((prev: DraftAttachment[]) => DraftAttachment[]),
    convIdOverride?: string,
  ) => {
    const targetId = convIdOverride || activeConvIdRef.current;
    setAttachmentsByConv((prev) => {
      const current = prev[targetId] ?? [];
      const next = typeof updater === 'function' ? updater(current) : updater;
      return { ...prev, [targetId]: next };
    });
  };

  const currentDraft = draftByConv[activeConvId] ?? '';
  const setCurrentDraft = (val: string) => {
    const cid = activeConvIdRef.current;
    drafts.current[cid] = val;
    setDraftByConv((prev) => ({ ...prev, [cid]: val }));
    composerInputRef.current?.setDraft(val);
  };

  const refreshConversations = async (apiClient = clientRef.current) => {
    if (!apiClient) return;
    try {
      const convRes = await apiClient.listConversations();
      const serverList = Array.isArray(convRes.conversations) ? convRes.conversations : [];
      const serverIds = new Set(serverList.map((c: any) => c.id));
      const extras: any[] = [];
      unpersistedConvsRef.current.forEach((optConv, cid) => {
        if (!serverIds.has(cid)) {
          extras.push(optConv);
        } else {
          unpersistedConvsRef.current.delete(cid);
        }
      });
      setConversations([...extras, ...serverList]);
    } catch {}
  };

  const refreshCloudAccount = async (apiClient = clientRef.current) => {
    if (!apiClient) return;
    const [accRes, authRes] = await Promise.allSettled([
      apiClient.getCloudAccount(),
      apiClient.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status'),
    ]);
    if (accRes.status === 'fulfilled' && accRes.value) {
      setCloudAccount(accRes.value);
    }
    if (authRes.status === 'fulfilled' && authRes.value?.auth) {
      setGoogleAuthStatus(authRes.value.auth);
    }
  };

  const refreshWorkspaceTree = async (apiClient: RuntimeApiClient, wsRoot: string) => {
    try {
      const r = await apiClient.req<{ tree: FolderTreeNode }>('/api/workspaces/tree', {
        method: 'POST',
        body: JSON.stringify({ workspace_root: wsRoot, max_depth: 5 }),
      });
      setWorkspaceTree(r.tree);
    } catch {}
  };

  const refreshWorktrees = async (apiClient = clientRef.current, wsRoot = workspaceRootRef.current) => {
    if (!apiClient || !wsRoot || !wsRoot.trim()) {
      setWorktrees([]);
      return;
    }
    try {
      const res = await apiClient.listWorktrees(wsRoot);
      setWorktrees(Array.isArray(res?.worktrees) ? res.worktrees : []);
    } catch {
      // Optional runtime route
    }
  };

  const normalizeWsWatchKey = (wsRoot: string | null | undefined) =>
    String(wsRoot || '').trim().replace(/\\/g, '/').toLowerCase();

  const refreshExternalEdits = async (apiClient = clientRef.current, wsRoot = workspaceRootRef.current) => {
    if (!apiClient || !wsRoot || !wsRoot.trim()) {
      setExternalEdits([]);
      return;
    }
    const wsKey = normalizeWsWatchKey(wsRoot);
    if (externalEditsDismissedWsRef.current[wsKey]) {
      setExternalEdits([]);
      return;
    }
    const hasRunning =
      Boolean(activeRunIdRef.current) || Object.values(activeRunIdByConvRef.current).some(Boolean);
    if (hasRunning) {
      return;
    }
    const reqSeq = ++externalEditsReqSeqRef.current;
    try {
      const res = await apiClient.getExternalEdits(wsRoot);
      if (reqSeq !== externalEditsReqSeqRef.current || externalEditsDismissedWsRef.current[wsKey]) {
        return;
      }
      const list = Array.isArray(res?.external_edits)
        ? res.external_edits
        : Array.isArray(res?.edits)
          ? res.edits
          : [];
      setExternalEdits(list);
    } catch {
      // Optional runtime route
    }
  };

  const runUpdateCheck = async (apiClient = clientRef.current) => {
    if (!apiClient) return;
    setCheckingUpdates(true);
    try {
      const info = await checkForUpdateUnified(apiClient);
      setUpdateInfo(info);
      if (info.has_update) {
        setUpdateBannerDismissed(false);
      }
    } catch {
      // Non-blocking
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleInstallUpdate = async () => {
    if (!updateInfo?.has_update) return;
    setInstallingUpdate(true);
    try {
      if (updateInfo.tauri_update) {
        if (updateInfo.tauri_update.download && updateInfo.tauri_update.install) {
          await updateInfo.tauri_update.download();
          await prepareSidecarForRestartOrUpdate();
          await updateInfo.tauri_update.install();
        } else {
          await prepareSidecarForRestartOrUpdate();
          await updateInfo.tauri_update.downloadAndInstall();
        }
        if (shouldRelaunchAfterTauriInstall()) {
          await relaunchAfterUpdate();
        } else {
          setRunStatusState('running');
          setRunStatusText(`Installing update v${updateInfo.latest_version} and restarting Gemini Minis...`);
        }
        return;
      }
      const targetUrl = updateInfo.download_url || updateInfo.release_url;
      if (targetUrl) {
        await openExternalUrl(targetUrl);
        setRunStatusText(`Opened update download: v${updateInfo.latest_version}`);
      } else {
        await relaunchAfterUpdate();
      }
    } catch (err: any) {
      if (updateInfo?.tauri_update) {
        await recoverSidecarAfterFailedUpdate();
      }
      setRunStatusState('error');
      setRunStatusText(`Update error: ${err?.message || 'Failed to apply update'}`);
    } finally {
      setInstallingUpdate(false);
    }
  };

  const bootStudio = async () => {
    const conn = await detectRuntimeConnection();
    const api = new RuntimeApiClient(conn);
    // Expose client immediately so non-chat views (Settings, Models, Minis, Skills, etc.)
    // never render blank while the local runtime /healthz poll is still retrying or offline.
    clientRef.current = api;
    setClient(api);
    let healthy = false;
    for (let i = 0; i < 30; i++) {
      try {
        const h = await fetch(`${conn.baseUrl}/healthz`);
        if (h.ok) {
          healthy = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    if (healthy) {
      await loadInitialData(api);
    }
  };

  const loadInitialData = async (api: RuntimeApiClient, syncActiveBotEffort = false) => {
    const [provRes, modRes, botRes, convRes, setRes, authRes, wsRes, compRes, skRes] = await Promise.all([
      api.req<{ providers: ProviderConfig[] }>('/api/providers'),
      api.req<{ models: ModelMetadata[] }>('/api/models'),
      api.req<{ bots: BotProfile[] }>('/api/bots'),
      api.req<{ conversations: any[] }>('/api/conversations'),
      api.req<{ settings: Record<string, { value: string }> }>('/api/settings?scope=global'),
      api.req<{ auth: GoogleAuthStatus }>('/api/auth/google/status').catch(() => ({ auth: null })),
      api.req<{ workspaces: { id?: string; name?: string; root_path: string }[] }>('/api/workspaces').catch(() => ({ workspaces: [] })),
      api.getComputerState().catch(() => ({ state: null })),
      api.req<{ skills: any[] }>('/api/skills').catch(() => ({ skills: [] })),
    ]);
    // Do not block local auth/sidebar hydration (~10ms) behind the remote Render account fetch (~3.4s).
    void api.getCloudAccount().then((cloudRes) => {
      if (cloudRes) setCloudAccount(cloudRes);
    }).catch(() => {});

    setProviders(provRes.providers);
    setModels(modRes.models);
    setBots(botRes.bots);
    if (syncActiveBotEffort || !localStorage.getItem('gemini_bots_reasoning_effort')) {
      const curBot = botRes.bots.find((b) => b.id === selectedBotId);
      if (curBot?.reasoning_effort) {
        handleChangeReasoningEffort(curBot.reasoning_effort as ReasoningEffort);
      }
    }
    setConversations(convRes.conversations);
    setRecentWorkspaces(wsRes.workspaces || []);
    setInstalledSkills((skRes.skills || []).filter((s) => s.active_winner));
    if (compRes?.state) {
      setBotComputerState(compRes.state);
    }
    void runUpdateCheck(api);
    if (authRes?.auth) {
      setGoogleAuthStatus(authRes.auth);
      setSidebarAvatarFailed(false);
    }

    const parsedAvatars: Record<string, BotAvatarConfig> = {};
    const parsedModelPrefs: Record<string, ModelPreference> = {};
    for (const [k, entry] of Object.entries(setRes.settings || {})) {
      if (k.startsWith('bot_avatar:') && entry?.value) {
        try {
          const raw = JSON.parse(entry.value);
          parsedAvatars[k.slice('bot_avatar:'.length)] = {
            shape: raw.shape,
            finish: normalizeBotFinish(raw.finish),
          };
        } catch {}
      } else if (k.startsWith('model_prefs:') && entry?.value) {
        try {
          parsedModelPrefs[k.slice('model_prefs:'.length)] = JSON.parse(entry.value);
        } catch {}
      }
    }
    setAvatarMap(parsedAvatars);
    setModelPrefs(parsedModelPrefs);

    const gSys = setRes.settings?.system_prompt?.value || '';
    const fm = (setRes.settings?.font_mode?.value as 'sans' | 'serif' | 'mono') || 'sans';
    const fs = setRes.settings?.font_size?.value || '14px';
    const rm = setRes.settings?.reduced_motion?.value === 'true';
    const vm = setRes.settings?.voice_model?.value || 'heygen/heygen-voice-1-turbo';
    const vn = setRes.settings?.voice_name?.value || 'noelle';
    const savedDbLocale = setRes.settings?.ui_locale?.value;
    try {
      if (!window.localStorage.getItem(LOCALE_STORAGE_KEY) && savedDbLocale) {
        setLocale(normalizeLocale(savedDbLocale));
      }
    } catch {}
    setGlobalSystemPrompt(gSys);
    setFontMode(fm);
    setFontSize(fs);
    setReducedMotion(rm);
    setVoiceModel(vm);
    setVoiceName(vn);
    voiceModelRef.current = vm;
    voiceNameRef.current = vn;

    const currentStillExists = modRes.models.some(
      (m) => m.provider_id === selectedProviderId && m.id === selectedModelId,
    );
    if (!currentStillExists) {
      const studioDefault =
        modRes.models.find((m) => m.provider_id === 'gemini_studio' && m.id === 'gemini-4-kripton') ||
        modRes.models.find((m) => m.provider_id === 'gemini_studio') ||
        modRes.models[0];
      if (studioDefault) {
        setSelectedProviderId(studioDefault.provider_id);
        setSelectedModelId(studioDefault.id);
      }
    }
    if (modRes.models.length > 0) {
      const pickPair = () => {
        const customOrKeyed = new Set(
          (provRes.providers || [])
            .filter((p) => (p.has_key || p.is_custom) && p.id !== 'gemini_studio')
            .map((p) => p.id),
        );
        const keyedModels = modRes.models.filter((m) => customOrKeyed.has(m.provider_id));
        const readyProviders = new Set(
          (provRes.providers || [])
            .filter((p) => p.has_key || String(p.status || '').toLowerCase() === 'ready')
            .map((p) => p.id),
        );
        const readyModels = modRes.models.filter((m) => readyProviders.has(m.provider_id));
        const pool =
          keyedModels.length > 0
            ? keyedModels
            : readyModels.length > 0
              ? readyModels
              : modRes.models;
        const fastMock = pool.find((m) => m.id === 'mock-fast');
        const thoroughMock = pool.find((m) => m.id === 'mock-thorough');
        const mA =
          fastMock ||
          pool.find((m) => m.provider_id === selectedProviderId && m.id === selectedModelId) ||
          pool[0];
        const mB =
          (thoroughMock && thoroughMock.id !== mA.id ? thoroughMock : undefined) ||
          pool.find((m) => m.id !== mA.id || m.provider_id !== mA.provider_id) ||
          modRes.models.find((m) => m.id !== mA.id || m.provider_id !== mA.provider_id) ||
          mA;
        setCompareCandidateA({
          provider_id: mA.provider_id,
          model_id: mA.id,
          reasoning_effort: 'low',
        });
        setCompareCandidateB({
          provider_id: mB.provider_id,
          model_id: mB.id,
          reasoning_effort: 'high',
        });
      };
      pickPair();
    }

    const isGoogleSignedIn = Boolean(authRes?.auth?.signed_in);
    if (!isGoogleSignedIn && !localStorage.getItem('gemini_bots_onboarding_dismissed')) {
      setShowOnboarding(true);
    }
    void triggerCloudSync(api, true);
  };

  const refreshCloudRuns = async (api: RuntimeApiClient) => {
    try {
      const res = await api.listCloudRuns();
      if (Array.isArray(res?.cloud_runs)) {
        setCloudRunsList(res.cloud_runs);
      }
    } catch {
      // Ignore offline/mock failures
    }
  };

  const triggerCloudSync = async (api: RuntimeApiClient, silentIfEmpty = true) => {
    setCloudSyncing(true);
    try {
      const res = await api.syncCloudRuns();
      if (Array.isArray(res?.cloud_runs)) {
        setCloudRunsList(res.cloud_runs);
      }
      const eventsSynced = Number(res?.report?.synced_events ?? 0);
      const completedRunIds: string[] = Array.isArray(res?.report?.completed_runs)
        ? res.report.completed_runs.map(String)
        : [];
      const completedCount = completedRunIds.length;
      // A background bridge may already have consumed the final event.
      const terminalLink = res?.cloud_runs?.some(
        (r) => r.local_run_id === activeRunIdByConvRef.current[activeConvIdRef.current] &&
          ['completed', 'failed', 'canceled'].includes(r.status),
      );
      if (eventsSynced > 0 || completedCount > 0 || terminalLink) {
        const cid = activeConvIdRef.current;
        if (cid) {
          const activeId = activeRunIdByConvRef.current[cid];
          const syncedLinks = Array.isArray(res?.cloud_runs) ? res.cloud_runs : [];
          const termCloud = activeId
            ? syncedLinks.find(
                (r) =>
                  r.local_run_id === activeId &&
                  (r.status === 'completed' || r.status === 'failed' || r.status === 'canceled'),
              )
            : undefined;
          const activeCompleted = Boolean(
            activeId && (completedRunIds.includes(activeId) || termCloud),
          );
          const msgRes = await api
            .req<{ messages: ChatMessage[] }>(`/api/conversations/${cid}/messages`)
            .catch(() => null);
          if (msgRes?.messages && activeConvIdRef.current === cid) {
            if (!activeCompleted && activeId) {
              setMessagesForConv(cid, (prev) => {
                const liveStreamMsgs = prev.filter((m) => m.streaming);
                const dbIds = new Set(msgRes.messages.map((m) => m.id));
                const keptLive = liveStreamMsgs.filter((m) => !dbIds.has(m.id));
                return [...msgRes.messages, ...keptLive];
              });
            } else {
              setMessagesForConv(cid, msgRes.messages);
            }
          }
          if (activeId) {
            const snap = await api.getRunEventsSnapshot(activeId).catch(() => null);
            if (snap && activeConvIdRef.current === cid) {
              if (Array.isArray(snap.events) && snap.events.length > 0) {
                setEventsForConv(cid, snap.events.slice(-250));
              }
              if (snap.accumulated_text || snap.accumulated_reasoning || activeCompleted) {
                const sMsgId = streamMsgIdByRunRef.current.get(activeId) || `a_stream_${cid}_${activeId}`;
                setMessagesForConv(cid, (prev) =>
                  prev.map((m) =>
                    m.id === sMsgId
                      ? {
                          ...m,
                          streaming: activeCompleted ? false : m.streaming,
                          content:
                            snap.accumulated_text && snap.accumulated_text.length > m.content.length
                              ? snap.accumulated_text
                              : m.content,
                          reasoning_summary:
                            snap.accumulated_reasoning &&
                            snap.accumulated_reasoning.length > (m.reasoning_summary?.length ?? 0)
                              ? snap.accumulated_reasoning
                              : m.reasoning_summary,
                        }
                      : m,
                  ),
                );
              }
            }
            if (activeCompleted) {
              const termStatus: 'completed' | 'failed' | 'canceled' =
                termCloud?.status === 'failed'
                  ? 'failed'
                  : termCloud?.status === 'canceled'
                    ? 'canceled'
                    : 'completed';
              const previewErr = termCloud?.error_message
                ? sanitizeDisplayError(termCloud.error_message)
                : undefined;
              handleTerminalRunOutcome(
                api,
                activeId,
                cid,
                termStatus,
                workspaceRootRef.current,
                previewErr || (termStatus === 'failed' ? 'Cloud task failed' : undefined),
              );
            }
          }
        }
        void refreshConversations(api);
        if (workspaceRootRef.current) {
          void refreshWorkspaceTree(api, workspaceRootRef.current);
        }
        setCloudSyncNotice(
          `Synced ${eventsSynced || completedCount} missed update(s) from Cloud`,
        );
        window.setTimeout(() => {
          setCloudSyncNotice((cur) =>
            cur && cur.startsWith('Synced ') ? null : cur,
          );
        }, 6500);
      } else if (!silentIfEmpty) {
        setCloudSyncNotice('Cloud workspace is up to date');
        window.setTimeout(() => {
          setCloudSyncNotice((cur) =>
            cur === 'Cloud workspace is up to date' ? null : cur,
          );
        }, 3500);
      }
    } catch {
      // Offline sync failures remain recoverable on next online tick
    } finally {
      setCloudSyncing(false);
    }
  };

  const handleApplyCloudPatches = async (cloudRunId: string, reject = false) => {
    if (!client) return;
    setCloudSyncing(true);
    try {
      const res = await client.applyCloudPatches(cloudRunId, { reject });
      await refreshCloudRuns(client);
      if (!reject && Array.isArray(res?.applied_paths) && res.applied_paths.length > 0) {
        if (workspaceRootRef.current) {
          void refreshWorkspaceTree(client, workspaceRootRef.current);
        }
        setActiveCodeFile(res.applied_paths[0]);
        setCodePanelOpen(true);
        setCodeRefreshNonce((n) => n + 1);
        setCloudSyncNotice(`Applied ${res.applied_paths.length} Cloud edit(s)`);
        window.setTimeout(() => {
          setCloudSyncNotice((cur) =>
            cur && cur.startsWith('Applied ') ? null : cur,
          );
        }, 5000);
      }
    } catch (err: any) {
      setCloudSyncNotice(`Cloud patch error: ${err?.message || 'Failed'}`);
    } finally {
      setCloudSyncing(false);
    }
  };

  useEffect(() => {
    const onOffline = () => setBrowserOffline(true);
    const onOnline = () => {
      setBrowserOffline(false);
      if (clientRef.current) {
        void triggerCloudSync(clientRef.current, false);
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  useEffect(() => {
    if (!client) return;
    const hasPendingCloud = cloudRunsList.some(
      (r) => r.status === 'running' || r.status === 'reconnecting',
    );
    if (!hasPendingCloud) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        void triggerCloudSync(client, true);
      }
    }, 12000);
    return () => window.clearInterval(timer);
  }, [client, cloudRunsList]);

  useEffect(() => {
    if (!client || !activeConvId) return;
    const activeCloudLink = cloudRunsList.find(
      (r) =>
        r.conversation_id === activeConvId &&
        (r.status === 'running' || r.status === 'reconnecting'),
    );
    if (!activeCloudLink || finishedRunIdsRef.current.has(activeCloudLink.local_run_id)) return;
    const currentRun = activeRunIdByConvRef.current[activeConvId];
    if (currentRun && currentRun !== activeCloudLink.local_run_id) return;
    cloudLinkedRunIdsRef.current.add(activeCloudLink.local_run_id);
    if (!activeRunIdByConvRef.current[activeConvId]) {
      setActiveRunIdForConv(activeConvId, activeCloudLink.local_run_id);
      setRunStatusForConv(activeConvId, {
        state: 'running',
        text:
          activeCloudLink.status === 'reconnecting'
            ? 'Reconnecting to Cloud task — auto-syncing...'
            : 'Cloud accepted this task. Results sync when you reconnect.',
      });
    }
    const attachKey = `${activeConvId}:${activeCloudLink.local_run_id}`;
    if (
      sseRunIdByConvRef.current.get(activeConvId) !== activeCloudLink.local_run_id &&
      !cloudAttachInFlightRef.current.has(attachKey)
    ) {
      cloudAttachInFlightRef.current.add(attachKey);
      let cancelled = false;
      void client
        .getRunEventsSnapshot(activeCloudLink.local_run_id)
        .then((snap) => {
          if (cancelled || activeConvIdRef.current !== activeConvId) return;
          if (sseRunIdByConvRef.current.get(activeConvId) === activeCloudLink.local_run_id) return;
          const streamMsgId =
            streamMsgIdByRunRef.current.get(activeCloudLink.local_run_id) ||
            `a_stream_${activeConvId}_${activeCloudLink.local_run_id}`;
          if (Array.isArray(snap?.events) && snap.events.length > 0) {
            setEventsForConv(activeConvId, snap.events.slice(-250));
          }
          setMessagesForConv(activeConvId, (prev) => {
            const exists = prev.some((m) => m.id === streamMsgId);
            if (exists) {
              return prev.map((m) =>
                m.id === streamMsgId
                  ? {
                      ...m,
                      content:
                        snap?.accumulated_text && snap.accumulated_text.length > m.content.length
                          ? snap.accumulated_text
                          : m.content,
                      reasoning_summary:
                        snap?.accumulated_reasoning &&
                        snap.accumulated_reasoning.length > (m.reasoning_summary?.length ?? 0)
                          ? snap.accumulated_reasoning
                          : m.reasoning_summary,
                      streaming: true,
                    }
                  : m,
              );
            }
            return [
              ...prev,
              {
                id: streamMsgId,
                role: 'assistant',
                content: snap?.accumulated_text || '',
                reasoning_summary: snap?.accumulated_reasoning || '',
                streaming: true,
                bot_id: activeCloudLink.bot_id || selectedBotId || 'direct_model',
                bot_name: activeCloudLink.bot_name || 'Gemini',
                worker_reports: [],
                citations: [],
              },
            ];
          });
          attachRunStream(
            client,
            activeCloudLink.local_run_id,
            activeConvId,
            streamMsgId,
            Math.max(0, Number(snap?.max_local_seq || 0)),
            workspaceRootRef.current,
            0,
          );
        })
        .catch(() => {})
        .finally(() => {
          cloudAttachInFlightRef.current.delete(attachKey);
        });
      return () => {
        cancelled = true;
      };
    }
  }, [client, activeConvId, cloudRunsList]);

  useEffect(() => {
    setSidebarAvatarFailed(false);
  }, [googleAuthStatus?.user?.picture]);

  useEffect(() => {
    if (!client) return;
    if (view === 'chat') {
      const q = workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : '';
      client
        .req<{ skills: any[] }>(`/api/skills${q}`)
        .then((skRes) => {
          setInstalledSkills((skRes.skills || []).filter((s) => s.active_winner));
        })
        .catch(() => {});
    } else if (view === 'settings') {
      void refreshCloudAccount(client);
    }
  }, [client, view, workspaceRoot]);

  // F17 Worktrees & F21 External Edit Watcher polling
  useEffect(() => {
    if (!client || !workspaceRoot || !workspaceRoot.trim()) {
      setWorktrees([]);
      setExternalEdits([]);
      return;
    }
    void refreshWorktrees(client, workspaceRoot);
    void refreshExternalEdits(client, workspaceRoot);
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void refreshExternalEdits(client, workspaceRoot);
      }
    }, 12000);
    const onFocus = () => {
      void refreshExternalEdits(client, workspaceRoot);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [client, workspaceRoot, activeConvId]);

  useEffect(() => {
    if (!showModelPopover) return;
    const onDown = (e: MouseEvent) => {
      if (modelPopoverRef.current && !modelPopoverRef.current.contains(e.target as Node)) {
        setShowModelPopover(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowModelPopover(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [showModelPopover]);

  useEffect(() => {
    if (!windowSnapOpen) return;
    const onDown = (e: MouseEvent) => {
      if (windowSnapRef.current && !windowSnapRef.current.contains(e.target as Node)) {
        setWindowSnapOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [windowSnapOpen]);

  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        const hadOverlay =
          windowSnapOpen || showContextModal || Boolean(confirmDeleteConv) || showOnboarding || commandPaletteOpen;
        setWindowSnapOpen(false);
        setShowContextModal(false);
        setConfirmDeleteConv(null);
        setShowOnboarding(false);
        setCommandPaletteOpen(false);
        if (hadOverlay) {
          window.setTimeout(() => {
            lastFocusedBeforeModalRef.current?.focus();
            lastFocusedBeforeModalRef.current = null;
          }, 0);
        }
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((prev) => !prev);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setCommandPaletteOpen((prev) => {
          const next = !prev;
          if (next) {
            if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
              lastFocusedBeforeModalRef.current = document.activeElement;
            }
            setCommandPaletteQuery('');
            setCommandPaletteIdx(0);
          } else {
            window.setTimeout(() => {
              lastFocusedBeforeModalRef.current?.focus();
              lastFocusedBeforeModalRef.current = null;
            }, 0);
          }
          return next;
        });
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [windowSnapOpen, showContextModal, confirmDeleteConv, showOnboarding, commandPaletteOpen]);

  useEffect(() => {
    if (commandPaletteOpen) {
      window.setTimeout(() => commandPaletteInputRef.current?.focus(), 20);
    }
  }, [commandPaletteOpen]);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    const syncPhone = () => {
      void client
        .getPhoneStatus()
        .then((snap) => {
          if (!cancelled) setPhoneStatus(snap);
        })
        .catch(() => {});
    };
    syncPhone();
    if (!phoneDockOpen) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(syncPhone, 12_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [client, phoneDockOpen]);

  const hasAnyActiveRun = useMemo(
    () => Boolean(activeRunId) || Object.values(activeRunIdByConv).some(Boolean),
    [activeRunId, activeRunIdByConv],
  );

  const lastEscAbortRef = useRef<number>(0);
  useEffect(() => {
    if (!client || (!hasAnyActiveRun && !botComputerState?.active)) return;
    const onDoubleEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const now = Date.now();
      if (now - lastEscAbortRef.current <= 450) {
        lastEscAbortRef.current = 0;
        stopActiveAudio();
        setVoiceLiveOpen(false);
        void client.abortActiveRuns('double_escape').catch(() => {});
        setRunStatusText('Emergency aborted (Esc × 2)');
      } else {
        lastEscAbortRef.current = now;
      }
    };
    window.addEventListener('keydown', onDoubleEsc);
    return () => window.removeEventListener('keydown', onDoubleEsc);
  }, [client, hasAnyActiveRun, botComputerState?.active]);

  useEffect(() => {
    if (!client || (!botComputerState?.active && !hasAnyActiveRun)) return;
    let cancelled = false;
    const mergeIfChanged = (
      prev: BotComputerState | null,
      incoming: Partial<BotComputerState>,
    ): BotComputerState | null => {
      if (!prev) return incoming as BotComputerState;
      const merged = { ...prev, ...incoming };
      if (
        prev.active === merged.active &&
        prev.mode === merged.mode &&
        prev.phase === merged.phase &&
        prev.glow_mode === merged.glow_mode &&
        prev.visible_in_ui === merged.visible_in_ui &&
        prev.active_window_title === merged.active_window_title &&
        prev.active_url === merged.active_url &&
        prev.cursor_x === merged.cursor_x &&
        prev.cursor_y === merged.cursor_y &&
        prev.cursor_action === merged.cursor_action &&
        prev.action_badge === merged.action_badge &&
        prev.cursor_speed === merged.cursor_speed &&
        prev.paused_by_user_takeover === merged.paused_by_user_takeover &&
        prev.uipi_blocked === merged.uipi_blocked &&
        prev.notice_kind === merged.notice_kind &&
        prev.notice_message === merged.notice_message &&
        prev.verification_mode === merged.verification_mode &&
        prev.verification_ok === merged.verification_ok &&
        prev.changed === merged.changed &&
        prev.frame_seq === merged.frame_seq &&
        prev.abort_requested === merged.abort_requested &&
        prev.screenshot_data_url === merged.screenshot_data_url &&
        prev.updated_at === merged.updated_at
      ) {
        return prev;
      }
      return merged;
    };
    let sseHealthy = typeof EventSource !== 'undefined';
    let inFlightFull = false;
    let inFlightOverlay = false;

    const unsubComputerStream = sseHealthy
      ? client.subscribeComputerStream(
          (incoming) => {
            if (!cancelled) {
              sseHealthy = true;
              setBotComputerState((prev) => mergeIfChanged(prev, incoming));
            }
          },
          () => {
            sseHealthy = false;
          },
          () => {
            sseHealthy = true;
          },
        )
      : () => {};

    const pollFallbackOverlay = async () => {
      if (document.hidden || sseHealthy || inFlightOverlay) return;
      inFlightOverlay = true;
      try {
        const res = await client.getComputerOverlayState();
        if (!cancelled && res?.state) {
          setBotComputerState((prev) => mergeIfChanged(prev, res.state));
        }
      } catch {
        // Retry on next tick
      } finally {
        inFlightOverlay = false;
      }
    };

    const pollFullState = async () => {
      // Only fall back to 2000ms full-state polling when SSE /api/computer/stream is disconnected
      if (document.hidden || sseHealthy || inFlightFull) return;
      inFlightFull = true;
      try {
        const r = await client.getComputerState();
        if (!cancelled && r?.state) {
          setBotComputerState((prev) => mergeIfChanged(prev, r.state));
        }
      } catch {
        // Non-fatal
      } finally {
        inFlightFull = false;
      }
    };

    let fallbackTick = 0;
    const fallbackTimer = window.setInterval(() => {
      fallbackTick += 1;
      void pollFallbackOverlay();
      if (botComputerState?.active && fallbackTick % 3 === 0) {
        void pollFullState();
      }
    }, botComputerState?.active ? 650 : 3500);

    return () => {
      cancelled = true;
      unsubComputerStream();
      window.clearInterval(fallbackTimer);
    };
  }, [client, botComputerState?.active, hasAnyActiveRun]);

  // Listen to Android native SpeechRecognizer transcripts & device status events (supports 1-arg and 2-arg bridge forms)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const win = window as any;
    const prevHandler = win.__onNativeEvent;
    const onNativeEvent = (evOrType: any, maybePayload?: any) => {
      const normalized =
        typeof evOrType === 'string'
          ? { type: evOrType, ...(maybePayload && typeof maybePayload === 'object' ? maybePayload : {}) }
          : evOrType && typeof evOrType === 'object'
            ? evOrType
            : {};
      const evType = String(normalized.type || '').toLowerCase();
      if (evType === 'voice_transcript') {
        const text = String(normalized.text || '').trim();
        const isFinal = normalized.isFinal !== false;
        if (text) {
          if (isFinal) {
            const rid = activeRunIdRef.current;
            if (rid && client) {
              void client.steerRun(rid, text).catch(() => {});
              setRunStatusText(`Steered via voice · "${text}"`);
            } else {
              const targetCid = activeConvIdRef.current;
              setDraftByConv((prev) => ({
                ...prev,
                [targetCid]: prev[targetCid] ? `${prev[targetCid].trimEnd()} ${text}` : text,
              }));
              setRunStatusText('Voice transcribed');
            }
          } else {
            setRunStatusText(`Listening · "${text}"`);
          }
        }
      } else if (evType === 'voice_state') {
        setIsRecordingVoice(Boolean(normalized.active));
      } else if (
        evType === 'phone_status_updated' ||
        evType === 'device_status' ||
        evType === 'phone_status' ||
        evType === 'status'
      ) {
        if (normalized.status && typeof normalized.status === 'object' && Array.isArray(normalized.status.devices)) {
          setPhoneStatus(normalized.status as PhoneStatusSnapshot);
        } else if (typeof normalized.battery_pct === 'number' || typeof normalized.connected === 'boolean') {
          setPhoneStatus((prev) => {
            if (!prev) return prev;
            const devices = prev.devices.map((d, idx) =>
              idx === 0
                ? {
                    ...d,
                    ...(typeof normalized.battery_pct === 'number' ? { battery_pct: normalized.battery_pct } : {}),
                    ...(typeof normalized.charging === 'boolean' ? { charging: normalized.charging } : {}),
                  }
                : d,
            );
            return { ...prev, devices };
          });
        }
      }
      if (typeof prevHandler === 'function') {
        try {
          prevHandler(evOrType, maybePayload);
        } catch {}
      }
    };
    win.__onNativeEvent = onNativeEvent;
    return () => {
      if (win.__onNativeEvent === onNativeEvent) {
        win.__onNativeEvent = prevHandler;
      }
    };
  }, [client]);

  useEffect(() => {
    if (!client) return;
    let busy = false, disposed = false;
    const timer = window.setInterval(async () => {
      if (busy || disposed || document.hidden) return;
      busy = true;
      try {
      const tracked = Array.from(backgroundRunsRef.current.entries());
      if (tracked.length === 0) return;
      for (const [convId, entry] of tracked) {
        if (disposed || document.hidden) break;
        if (backgroundRunsRef.current.get(convId) !== entry) continue;
        if (activeConvIdRef.current === convId) {
          backgroundRunsRef.current.delete(convId);
          continue;
        }
        try {
          const snap = await client.getRun(entry.runId);
          if (disposed || document.hidden || activeConvIdRef.current === convId ||
              backgroundRunsRef.current.get(convId) !== entry) continue;
          const runObj = snap?.run || snap;
          const st = String(runObj?.status || '').toLowerCase();
          if (!st) continue;
          if (st === 'waiting_handover') {
            if (entry.status !== 'waiting_handover') {
              backgroundRunsRef.current.set(convId, { ...entry, status: 'waiting_handover' });
              setConvBadgeMap((prev) => ({ ...prev, [convId]: 'waiting_handover' }));
              setRunStatusForConv(convId, (cur) => ({
                state: 'waiting_handover',
                text: cur.text || 'Waiting for browser handover (login / CAPTCHA)',
              }));
              setBgNotifications((prev) => [
                ...prev.filter((n) => n.convId !== convId),
                {
                  convId,
                  title: entry.title,
                  status: 'waiting_handover',
                  preview: 'Browser handover required (login / CAPTCHA / 2FA)',
                },
              ]);
            }
          } else if (st === 'waiting_choice') {
            const snapChoice =
              (snap as any)?.pending_choice || (runObj as any)?.pending_choice || null;
            if (
              snapChoice &&
              pendingChoiceByConvRef.current[convId]?.choice_id !== snapChoice.choice_id
            ) {
              setPendingChoiceForConv(convId, snapChoice);
            }
            if (entry.status !== 'waiting_choice') {
              backgroundRunsRef.current.set(convId, { ...entry, status: 'waiting_choice' });
              setConvBadgeMap((prev) => ({ ...prev, [convId]: 'waiting_choice' }));
              setRunStatusForConv(convId, (cur) => ({
                state: 'waiting_choice',
                text: cur.text || 'Waiting for your choice',
              }));
              setBgNotifications((prev) => [
                ...prev.filter((n) => n.convId !== convId),
                {
                  convId,
                  title: entry.title,
                  status: 'waiting_choice',
                  preview: 'Bot is waiting for your selection',
                },
              ]);
            }
          } else if (st === 'waiting_approval' || st === 'waiting') {
            if (entry.status !== 'waiting_approval') {
              backgroundRunsRef.current.set(convId, { ...entry, status: 'waiting_approval' });
              setConvBadgeMap((prev) => ({ ...prev, [convId]: 'waiting_approval' }));
              setBgNotifications((prev) => [
                ...prev.filter((n) => n.convId !== convId),
                {
                  convId,
                  title: entry.title,
                  status: 'waiting_approval',
                  preview: 'Action waiting for your approval',
                },
              ]);
            }
          } else if (st === 'queued') {
            if (entry.status !== 'queued') {
              backgroundRunsRef.current.set(convId, { ...entry, status: 'queued' });
              setConvBadgeMap((prev) => ({ ...prev, [convId]: 'queued' }));
            }
          } else if (st === 'completed' || st === 'failed' || st === 'canceled') {
            // Check if a queued run took over before declaring the conversation idle
            const qRes = await client.getRunQueue(convId).catch(() => ({ queue: [] }));
            const nextQueue = Array.isArray(qRes.queue) ? qRes.queue : [];
            setQueuedRunsForConv(convId, nextQueue);
            const attachedRunId = sseRunIdByConvRef.current.get(convId);
            if (!attachedRunId || attachedRunId === entry.runId) {
              setMessagesForConv(convId, (prev) =>
                prev.map((m) =>
                  m.streaming
                    ? {
                        ...m,
                        streaming: false,
                        content:
                          m.content ||
                          (st === 'completed' ? String(runObj?.partial_response || '') : m.content),
                      }
                    : m,
                ),
              );
              const previewMsg =
                st === 'completed'
                  ? String(runObj?.partial_response || '').slice(0, 120) || 'Background task completed'
                  : st === 'failed'
                    ? String(runObj?.error_message || 'Background task failed')
                    : 'Task stopped';
              handleTerminalRunOutcome(
                client,
                entry.runId,
                convId,
                st,
                runObj?.workspace_root || workspaceRootRef.current || null,
                previewMsg,
              );
            } else {
              backgroundRunsRef.current.delete(convId);
            }
          }
        } catch {
          // Run may not exist on mocked tests or network hiccup
        }
      }
      } finally { busy = false; }
    }, 2000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [client]);

  useEffect(() => {
    applyThemeToDocument(readStoredTheme());
    const unsubTheme = subscribeThemeChanges((pref) => {
      setThemePref(pref);
    });
    bootStudio().catch((e) => setRunStatusText(`Runtime connection error: ${e.message}`));
    getPetWindowVisible().then(setPetVisible).catch(() => {});
    let unlistenPet: (() => void) | null = null;
    let unlistenAnnotate: (() => void) | null = null;
    let unlistenGuideUpdate: (() => void) | null = null;
    let unlistenGuideClosed: (() => void) | null = null;
    let unmounted = false;
    if (isTauriEnvironment()) {
      import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          const uPet = await listen<string | { conversation_id?: string | null } | null>(
            'pet-open-conversation',
            async (ev) => {
              setView('chat');
              const raw = ev.payload;
              const convId = typeof raw === 'string' ? raw : raw?.conversation_id ?? null;
              if (!convId) return;
              let targetConv = conversationsRef.current.find((c) => c.id === convId);
              const api = clientRef.current;
              if (!targetConv && api) {
                try {
                  const convRes = await api.listConversations();
                  const list = Array.isArray(convRes.conversations) ? convRes.conversations : [];
                  targetConv = list.find((c: any) => c.id === convId);
                } catch {}
              }
              await selectConversationRef.current(targetConv || { id: convId });
            },
          );
          const uAnnotate = await listen<{
            imageDataUrl?: string;
            question?: string;
            activeWindow?: string;
            width?: number;
            height?: number;
          }>('screen-annotate-submitted', (ev) => {
            const p = ev.payload || {};
            if (!p.imageDataUrl) return;
            setView('chat');
            const winName = p.activeWindow || 'Desktop';
            const dims = `${p.width || 1280}x${p.height || 720}`;
            const userQuestion =
              p.question?.trim() ||
              'Explain step-by-step what to do on the annotated area using show_screen_guide.';
            const att = {
              name: `screen-annotate-${Date.now()}.png`,
              size: Math.max(1024, Math.round(p.imageDataUrl.length * 0.75)),
              kind: 'image' as const,
              mime_type: 'image/png',
              content: p.imageDataUrl,
            };
            const prompt = `[Screen Annotate — Window: ${winName} (${dims})]\n${userQuestion}`;
            void handleSendRef.current(undefined, prompt, [att]);
          });
          const uGuideUp = await listen<ScreenGuideSession>('screen-guide-update', (ev) => {
            if (ev.payload) setActiveScreenGuide(ev.payload);
          });
          const uGuideClosed = await listen('screen-guide-closed', () => {
            setActiveScreenGuide(null);
          });
          const uGlobalAbort = await listen('global-computer-abort', () => {
            stopActiveAudio();
            setVoiceLiveOpen(false);
          });
          const uSkydiveVis = await listen<{ visible?: boolean }>('skydive-window-visibility', (ev) => {
            setSkydiveWindowOpen(Boolean(ev.payload?.visible));
          });
          if (unmounted) {
            uPet();
            uAnnotate();
            uGuideUp();
            uGuideClosed();
            uGlobalAbort();
            uSkydiveVis();
          } else {
            unlistenPet = uPet;
            unlistenAnnotate = uAnnotate;
            unlistenGuideUpdate = uGuideUp;
            unlistenGuideClosed = uGuideClosed;
            const prevCleanup = unlistenGuideClosed;
            unlistenGuideClosed = () => {
              prevCleanup();
              uGlobalAbort();
              uSkydiveVis();
            };
          }
        })
        .catch(() => {});
    }
    return () => {
      unmounted = true;
      unsubTheme();
      sseUnsubsByConvRef.current.forEach((fn) => fn());
      sseUnsubsByConvRef.current.clear();
      sseRunIdByConvRef.current.clear();
      unlistenPet?.();
      unlistenAnnotate?.();
      unlistenGuideUpdate?.();
      unlistenGuideClosed?.();
      stopActiveAudio();
      if (activeCaptureRef.current) {
        void activeCaptureRef.current.stop().catch(() => {});
        activeCaptureRef.current = null;
      }
      if (happyTimerRef.current) window.clearTimeout(happyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    applyThemeToDocument(themePref);
    document.documentElement.setAttribute('data-winter-theme', String(winter));
    document.documentElement.setAttribute('data-font', fontMode);
    document.documentElement.setAttribute('data-reduced-motion', String(reducedMotion));
    localStorage.setItem('minis.reducedMotion',String(reducedMotion));
    document.documentElement.style.setProperty('--prose-size', fontSize);
  }, [themePref, fontMode, fontSize, reducedMotion, winter]);

  const scrollTimer = useRef<number | undefined>(undefined);
  const finishScroll = () => {
    window.clearTimeout(scrollTimer.current);
    if (!programmaticScrollRef.current) return;
    programmaticScrollRef.current = false;
    const el = messagesScrollRef.current;
    if (el && shouldAutoScrollRef.current) el.scrollTop = el.scrollHeight;
  };
  const deferScrollEnd = (delay: number) => {
    window.clearTimeout(scrollTimer.current);
    scrollTimer.current = window.setTimeout(finishScroll, delay);
  };
  const releaseScroll = () => {
    if (!programmaticScrollRef.current) return;
    programmaticScrollRef.current = false;
    window.clearTimeout(scrollTimer.current);
    const el = messagesScrollRef.current;
    if (el) el.scrollTo({ top: el.scrollTop, behavior: 'instant' });
    shouldAutoScrollRef.current = false;
    setShowJumpToBottom(true);
  };
  const scrollMessagesToBottom = (smooth = true) => {
    shouldAutoScrollRef.current = true;
    setShowJumpToBottom(false);
    const el = messagesScrollRef.current;
    const animate = smooth && !reducedMotion;
    if (!el) return messagesEndRef.current?.scrollIntoView({ behavior: animate ? 'smooth' : 'auto' });
    programmaticScrollRef.current = animate;
    el.scrollTo({ top: el.scrollHeight, behavior: animate ? 'smooth' : 'instant' });
    if (animate) deferScrollEnd(800);
  };
  const handleMessagesScroll = () => {
    if (programmaticScrollRef.current) return deferScrollEnd(160);
    const el = messagesScrollRef.current;
    if (!el) return;
    const anchored = el.scrollHeight - el.scrollTop - el.clientHeight <= 52;
    shouldAutoScrollRef.current = anchored;
    setShowJumpToBottom(!anchored);
  };
  const handleMessagesWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    releaseScroll();
    if (e.deltaY < 0) {
      shouldAutoScrollRef.current = false;
      setShowJumpToBottom(true);
    }
  };
  useEffect(() => {
    shouldAutoScrollRef.current = true;
    setShowJumpToBottom(false);
    const el = messagesScrollRef.current;
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
      ) {
        return;
      }
      if (['PageUp','PageDown','Home','End','ArrowUp','ArrowDown'].includes(e.key)) releaseScroll();
    };
    el?.addEventListener('pointerdown', releaseScroll);
    el?.addEventListener('scrollend', finishScroll);
    window.addEventListener('keydown', key);
    return () => {
      programmaticScrollRef.current = false;
      window.clearTimeout(scrollTimer.current);
      el?.removeEventListener('pointerdown', releaseScroll);
      el?.removeEventListener('scrollend', finishScroll);
      window.removeEventListener('keydown', key);
    };
  }, [activeConvId, view]);
  useEffect(() => {
    if (!shouldAutoScrollRef.current || programmaticScrollRef.current) return;
    const el = messagesScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    else messagesEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [messages, runEvents, pendingApproval, reducedMotion]);

  const activeModelMeta = useMemo(
    () => models.find((m) => m.id === selectedModelId && m.provider_id === selectedProviderId) || null,
    [models, selectedModelId, selectedProviderId],
  );

  const gemini4Models = useMemo(
    () => models.filter((m) => m.provider_id === 'gemini_studio'),
    [models],
  );

  const activeBot = useMemo(
    () =>
      selectedBotId === 'direct_model'
        ? null
        : bots.find((b) => b.id === selectedBotId) || bots[0] || null,
    [bots, selectedBotId],
  );

  const supportedEfforts = useMemo(
    () => getSupportedReasoningEfforts(selectedModelId, activeModelMeta),
    [selectedModelId, activeModelMeta],
  );

  const activeBotAvatar = useMemo(
    () =>
      activeBot
        ? avatarMap[activeBot.id] || getDefaultAvatarForBot(activeBot.id, activeBot.role)
        : avatarMap.direct_model || SPARK_DEFAULT_AVATAR,
    [activeBot, avatarMap],
  );

  const activeBotMood: BotMood = useMemo(() => {
    if (runStatusState === 'error') return 'error';
    if (pendingApproval || pendingHandover || pendingChoice) return 'waiting';
    if (activeRunId) {
      const last = runEvents[runEvents.length - 1];
      if (last && (last.kind === 'tool_started' || last.kind === 'subagent_started' || last.kind === 'vision_analyzing')) {
        return 'working';
      }
      return 'thinking';
    }
    if (justFinishedHappy) return 'happy';
    if (currentDraft.trim().length > 0) return 'listening';
    return 'idle';
  }, [runStatusState, pendingApproval, pendingHandover, pendingChoice, activeRunId, runEvents, justFinishedHappy, currentDraft]);

  useEffect(() => {
    if (!client || !workspaceRoot) {
      setWorkspaceRulesText('');
      setWorkspaceRulesLoaded(false);
      setWorkspacePrompts([]);
      return;
    }
    let cancelled = false;
    setWorkspaceRulesLoaded(false);
    client
      .getWorkspaceRules(workspaceRoot)
      .then((res) => {
        if (!cancelled) {
          setWorkspaceRulesText(res?.exists ? String(res.content || '') : '');
          setWorkspaceRulesLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setWorkspaceRulesText('');
          setWorkspaceRulesLoaded(false);
        }
      });
    client
      .getWorkspacePrompts(workspaceRoot)
      .then((res) => {
        if (!cancelled) {
          setWorkspacePrompts(Array.isArray(res?.prompts) ? res.prompts : []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setWorkspacePrompts([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceRoot, rulesRefreshNonce, codeRefreshNonce]);

  useEffect(() => {
    if (!client || Boolean(activeRunId)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const convText = messages.map((m) => m.content).join('\n');
      const attText = attachments
        .map((a) => (a.kind === 'image' ? `[Image: ${a.name}]` : a.content.slice(0, 6000)))
        .join('\n');
      const skillsPlaceholderLen = Math.max(
        activeLoadedSkillsBytes,
        activeLoadedSkills.length * 160,
      );
      client
        .req<{ breakdown: ContextBreakdown }>('/api/context/breakdown', {
          method: 'POST',
          signal: controller.signal,
          body: JSON.stringify({
            model_id: selectedModelId,
            context_limit: activeModelMeta?.context_length ?? 1048576,
            reserved_output_tokens: 8000,
            system_prompt: `${globalSystemPrompt}\n${workspaceSystemPrompt}`,
            workspace_root: workspaceRoot || undefined,
            rules_text: workspaceRulesLoaded ? workspaceRulesText : undefined,
            conversation_text: convText,
            skill_metadata_text: 'x'.repeat(skillsPlaceholderLen),
            tool_schemas_text: '20 agent tools',
            attachments_text: attText,
            tool_results_text: '',
          }),
        })
        .then((r) => {
          if (!controller.signal.aborted) setContextBreakdown(r.breakdown);
        })
        .catch(() => {});
    }, 1000);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [client, activeRunId, messages, attachments, selectedModelId, activeModelMeta, globalSystemPrompt, workspaceSystemPrompt, workspaceRoot, workspaceRulesText, workspaceRulesLoaded, activeLoadedSkills, activeLoadedSkillsBytes]);

  const syncConvMeta = async (
    api: RuntimeApiClient,
    convId: string,
    patch: { workspace_root?: string | null; provider_id?: string; model_id?: string; bot_id?: string },
  ) => {
    metadataTail.current = metadataTail.current.then(async () => {
      try {
        await api.req(`/api/conversations/${convId}`, { method: 'PATCH', body: JSON.stringify(patch) });
        setConversations(prev => prev.map(c => c.id === convId ? { ...c, ...patch } : c));
      } catch {
        setRunStatusForConv(convId, cur => ({ ...cur, text: 'Conversation settings were not saved. Select again to retry.' }));
      }
    });
    await metadataTail.current;
  };

  const handleAvatarChange = (botId: string, next: BotAvatarConfig) => {
    const write = avatarTail.current.then(async () => {
      if (!client) throw new Error('Runtime unavailable');
      await client.req('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ scope: 'global', key: `bot_avatar:${botId}`, value: JSON.stringify(next) }),
      });
      setAvatarMap(prev => ({ ...prev, [botId]: next }));
    });
    avatarTail.current = write.catch(() => undefined); // Caller handles the individual failed write.
    return write;
  };

  const handleSaveModelPref = async (modelId: string, pref: ModelPreference) => {
    setModelPrefs((prev) => ({ ...prev, [modelId]: pref }));
    if (modelId === selectedModelId && pref.reasoning_effort) {
      setReasoningEffort(pref.reasoning_effort);
      localStorage.setItem('gemini_bots_reasoning_effort', pref.reasoning_effort);
    }
    if (!client) return;
    await client.req('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        scope: 'global',
        key: `model_prefs:${modelId}`,
        value: JSON.stringify(pref),
      }),
    });
  };

  const applyWorkspacePath = async (chosenPath: string) => {
    if (!client) return;
    const res = await client.req<{ root_path: string; name: string }>('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ root_path: chosenPath }),
    });
    setWorkspaceRoot(res.root_path);
    setRecentWorkspaces((prev) => [
      { name: res.name, root_path: res.root_path },
      ...prev.filter((w) => w.root_path !== res.root_path),
    ]);
    const [wsSet] = await Promise.all([
      client.req<{ settings: Record<string, { value: string }> }>(
        `/api/settings?scope=${encodeURIComponent(`workspace:${res.root_path}`)}`,
      ),
      refreshWorkspaceTree(client, res.root_path),
      syncConvMeta(client, activeConvId, { workspace_root: res.root_path }),
    ]);
    setWorkspaceSystemPrompt(wsSet.settings?.system_prompt?.value || '');
    setCodePanelOpen(true);
    setView('chat');
  };

  const handleDeleteWorkspace = async (workspace: { id?: string; name?: string; root_path: string }) => {
    if (!client) return;
    await client.removeWorkspace({
      ...(workspace.id ? { id: workspace.id } : {}),
      root_path: workspace.root_path,
    });
    setRecentWorkspaces((prev) =>
      prev.filter((w) => w.root_path !== workspace.root_path && (!workspace.id || w.id !== workspace.id)),
    );
    if (workspaceRoot === workspace.root_path) {
      setWorkspaceRoot(null);
      setWorkspaceTree(null);
      setActiveCodeFile(null);
      setWorkspaceSystemPrompt('');
      setCodePanelOpen(false);
      await syncConvMeta(client, activeConvId, { workspace_root: '' }).catch(() => {});
    }
  };

  const handlePickWorkspace = () => {
    if (!client) return;
    setShowProjectModal(true);
  };

  const processAttachedFiles = (files: FileList | File[]) => {
    const targetConvId = activeConvIdRef.current;
    const wsSnapshot = workspaceRoot;
    Array.from(files).forEach((f) => {
      const isImage =
        f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name);
      if (!isImage && isOfficeOrArchiveFile(f)) {
        void (async () => {
          const api = clientRef.current;
          if (!api) {
            setCurrentAttachments(
              (prev) => [
                ...prev,
                {
                  name: f.name || 'document',
                  size: f.size,
                  kind: 'file',
                  mime_type: f.type || 'application/octet-stream',
                  content: `[Document "${f.name}" (${f.size} bytes) waiting for runtime connection]`,
                },
              ],
              targetConvId,
            );
            return;
          }
          try {
            const res = await api.extractDocumentFile(f, {
              workspace_root: wsSnapshot || undefined,
            });
            const doc = res?.document;
            const headerParts = [
              `[Extracted ${String(doc?.format || 'document').toUpperCase()}: ${doc?.filename || f.name} (${doc?.size_bytes ?? f.size} bytes)]`,
            ];
            if (doc?.sheets?.length) {
              headerParts.push(
                `Sheets: ${doc.sheets.map((s) => `${s.name} (${s.row_count} rows)`).join(', ')}`,
              );
            }
            if (doc?.pages?.length) {
              headerParts.push(`Pages: ${doc.pages.length}`);
            }
            if (doc?.entries?.length) {
              headerParts.push(`Archive entries: ${doc.entries.length}`);
            }
            const formatted = `${headerParts.join(' | ')}\n\n${doc?.text || ''}`.trim();
            setCurrentAttachments(
              (prev) => [
                ...prev,
                {
                  name: doc?.filename || f.name || 'document',
                  size: doc?.size_bytes ?? f.size,
                  kind: 'file',
                  mime_type: f.type || 'text/plain',
                  content: formatted,
                },
              ],
              targetConvId,
            );
          } catch (err: any) {
            setCurrentAttachments(
              (prev) => [
                ...prev,
                {
                  name: f.name || 'document',
                  size: f.size,
                  kind: 'file',
                  mime_type: f.type || 'application/octet-stream',
                  content: `[Binary document "${f.name}" (${f.size} bytes): extraction failed — ${err?.message || 'unsupported or unreadable file'}]`,
                },
              ],
              targetConvId,
            );
          }
        })();
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        setCurrentAttachments(
          (prev) => [
            ...prev,
            {
              name: f.name || `image-${Date.now()}.png`,
              size: f.size,
              kind: isImage ? 'image' : 'file',
              mime_type: f.type || (isImage ? 'image/png' : 'text/plain'),
              content: String(reader.result || ''),
            },
          ],
          targetConvId,
        );
      };
      if (isImage) {
        reader.readAsDataURL(f);
      } else {
        reader.readAsText(f);
      }
    });
  };

  const handleAttachFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files) processAttachedFiles(e.target.files);
    e.target.value = '';
  };

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedImages: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      processAttachedFiles(pastedImages);
    }
  };

  const handleTerminalRunOutcome = (
    apiClient: RuntimeApiClient,
    runId: string,
    targetConvId: string,
    statusKind: 'completed' | 'failed' | 'canceled',
    wsRootSnapshot: string | null,
    previewText?: string,
  ) => {
    const finished = finishedRunIdsRef.current;
    if (finished.has(runId)) return;
    finished.add(runId);
    if (finished.size > 256) finished.delete(finished.values().next().value!);
    cloudLinkedRunIdsRef.current.delete(runId);
    const currentStream = sseRunIdByConvRef.current.get(targetConvId);
    if (currentStream && currentStream !== runId) return;
    backgroundRunsRef.current.delete(targetConvId);
    setPendingApprovalForConv(targetConvId, null);
    setPendingHandoverForConv(targetConvId, null);
    setPendingChoiceForConv(targetConvId, null);
    setSubagentsForConv(targetConvId, []);

    const queuedList = queuedRunsByConvRef.current[targetConvId] ?? [];
    if (queuedList.length > 0) {
      const [nextQueued, ...restQueued] = queuedList;
      setQueuedRunsForConv(targetConvId, restQueued);

      const qStreamMsgId = `m_stream_${nextQueued.run_id}`;
      const stashedUserMsg = queuedUserMsgByRunRef.current.get(nextQueued.run_id);
      queuedUserMsgByRunRef.current.delete(nextQueued.run_id);
      const qUserMsg: ChatMessage = stashedUserMsg || {
        id: `u_q_${nextQueued.run_id}`,
        role: 'user',
        content: nextQueued.goal || '',
        attachments: [],
      };

      setMessagesForConv(targetConvId, (prev) => {
        const nextList = [...prev];
        if (!nextList.some((m) => m.id === qUserMsg.id) && (qUserMsg.content || qUserMsg.attachments?.length)) {
          nextList.push(qUserMsg);
        }
        if (!nextList.some((m) => m.id === qStreamMsgId)) {
          nextList.push({
            id: qStreamMsgId,
            role: 'assistant',
            content: '',
            reasoning_summary: null,
            citations: [],
            worker_reports: [],
            streaming: true,
          });
        }
        return nextList;
      });

      setActiveRunIdForConv(targetConvId, nextQueued.run_id);
      setLastRunIdForConv(targetConvId, nextQueued.run_id);
      setRunStatusForConv(targetConvId, {
        state: 'running',
        text: `Starting queued task: ${(nextQueued.goal || '').slice(0, 60)}`,
      });
      if (activeConvIdRef.current !== targetConvId) {
        const convTitle =
          conversationsRef.current.find((c) => c.id === targetConvId)?.title || 'Chat';
        backgroundRunsRef.current.set(targetConvId, {
          runId: nextQueued.run_id,
          convId: targetConvId,
          title: convTitle,
          status: 'running',
        });
        setConvBadgeMap((prev) => ({ ...prev, [targetConvId]: 'running' }));
      }
      attachRunStream(
        apiClient,
        nextQueued.run_id,
        targetConvId,
        qStreamMsgId,
        0,
        wsRootSnapshot,
        0,
      );
      void refreshConversations(apiClient);
      return;
    }

    closeStreamForConv(targetConvId);
    setActiveRunIdForConv(targetConvId, null);
    setRunStatusForConv(targetConvId, {
      state: statusKind === 'failed' ? 'error' : 'idle',
      text:
        statusKind === 'completed'
          ? 'Task completed'
          : statusKind === 'failed'
            ? sanitizeDisplayError(previewText) || 'Task failed'
            : 'Task stopped',
    });

    // Guard against races where a queued run landed on the backend right before completion
    void apiClient
      .getRunQueue(targetConvId)
      .then((qRes) => {
        const serverQueue = Array.isArray(qRes?.queue) ? qRes.queue : [];
        if (serverQueue.length > 0 && !activeRunIdByConvRef.current[targetConvId]) {
          setQueuedRunsForConv(targetConvId, serverQueue);
        }
      })
      .catch(() => {});

    const isForeground = activeConvIdRef.current === targetConvId;
    if (isForeground) {
      setConvBadgeMap((prev) => {
        if (!prev[targetConvId]) return prev;
        const next = { ...prev };
        delete next[targetConvId];
        return next;
      });
      if (statusKind === 'completed') {
        setJustFinishedHappy(true);
        if (happyTimerRef.current) window.clearTimeout(happyTimerRef.current);
        happyTimerRef.current = window.setTimeout(() => setJustFinishedHappy(false), 3200);
      }
    } else if (statusKind === 'completed' || statusKind === 'failed') {
      const convTitle =
        conversationsRef.current.find((c) => c.id === targetConvId)?.title || 'Background Chat';
      setConvBadgeMap((prev) => ({ ...prev, [targetConvId]: statusKind }));
      setBgNotifications((prev) => [
        ...prev.filter((n) => n.convId !== targetConvId),
        {
          convId: targetConvId,
          title: convTitle,
          status: statusKind,
          preview:
            previewText?.slice(0, 140) ||
            (statusKind === 'completed' ? 'Background task completed' : 'Background task failed'),
        },
      ]);
      if (typeof document !== 'undefined' && document.hidden && 'Notification' in window) {
        if (Notification.permission === 'granted') {
          new Notification('Gemini Minis', {
            body: `${convTitle}: ${statusKind === 'completed' ? 'Completed' : 'Failed'}`,
          });
        }
      }
    } else {
      setConvBadgeMap((prev) => {
        const copy = { ...prev };
        delete copy[targetConvId];
        return copy;
      });
    }

    void apiClient.getComputerState().then((r) => setBotComputerState(r.state)).catch(() => {});
    void refreshConversations(apiClient);
    void refreshCloudAccount(apiClient);
    void refreshCloudRuns(apiClient);
    if (wsRootSnapshot) {
      void refreshWorktrees(apiClient, wsRootSnapshot);
      void refreshExternalEdits(apiClient, wsRootSnapshot);
    }
  };

  const attachRunStream = (
    apiClient: RuntimeApiClient,
    runId: string,
    targetConvId: string,
    streamMsgId: string,
    lastSeq = 0,
    wsRootSnapshot: string | null = workspaceRoot,
    replayCutoffSeq = 0,
  ) => {
    closeStreamForConv(targetConvId);
    sseRunIdByConvRef.current.set(targetConvId, runId);
    streamMsgIdByRunRef.current.set(runId, streamMsgId);
    lastSeqByRunRef.current.set(runId, lastSeq);
    setLastRunIdForConv(targetConvId, runId);

    const unsub = apiClient.subscribeRunEvents(runId, lastSeq, (ev: RunEvent) => {
      if (sseRunIdByConvRef.current.get(targetConvId) !== runId || finishedRunIdsRef.current.has(runId)) return;
      const evSeq = Number(ev.seq || 0);
      const prevSeq = lastSeqByRunRef.current.get(runId) ?? 0;
      if (evSeq > prevSeq) {
        lastSeqByRunRef.current.set(runId, evSeq);
      }

      const isForeground = activeConvIdRef.current === targetConvId;
      const isReplayedText = replayCutoffSeq > 0 && evSeq > 0 && evSeq <= replayCutoffSeq;

      if (ev.kind !== 'token_delta' && ev.kind !== 'reasoning_delta') {
        setEventsForConv(targetConvId, (prev) =>
          prev.some((x) => x.seq === ev.seq && x.run_id === ev.run_id) ? prev : [...prev, ev],
        );
      }

      if (!['token_delta', 'reasoning_delta', 'action_frame', 'tool_output_delta'].includes(ev.kind)) {
        if (ev.kind === 'subagent_started') {
          const activeTarget = String(
            ev.payload?.bot_name || ev.payload?.member || ev.agent_id || 'Bot',
          ).trim();
          setRunStatusForConv(targetConvId, (cur) => ({
            ...cur,
            text: `Working with @${activeTarget}...`,
          }));
        } else {
          const singleLine = sanitizeDisplayError(ev.summary || '').replace(/\s+/g, ' ').trim();
          if (singleLine) {
            setRunStatusForConv(targetConvId, (cur) => ({
              ...cur,
              text: singleLine.length > 140 ? `${singleLine.slice(0, 137)}...` : singleLine,
            }));
          }
        }
      }

      if (ev.kind === 'run_started') {
        setRunTelemetryByMsgId((prev) => ({
          ...prev,
          [streamMsgId]: {
            ...(prev[streamMsgId] || { steps: [] }),
            startedAtMs: prev[streamMsgId]?.startedAtMs ?? Date.now(),
            modelId: (ev.payload?.model_id || ev.payload?.model || selectedModelId) as string,
            reasoningEffort: (ev.payload?.reasoning_effort || reasoningEffort) as string,
            adaptiveMode: Boolean(ev.payload?.adaptive_mode || reasoningEffort === 'adaptive'),
          },
        }));
        setRunStatusForConv(targetConvId, (cur) =>
          cur.state === 'waiting' || cur.state === 'waiting_handover' || cur.state === 'waiting_choice'
            ? cur
            : { ...cur, state: 'running' },
        );
        if ((queuedRunsByConvRef.current[targetConvId] ?? []).some((q) => q.run_id === runId)) {
          setQueuedRunsForConv(targetConvId, (prev) => prev.filter((q) => q.run_id !== runId));
        }
      } else if (ev.kind === 'external_edit') {
        const wsKey = normalizeWsWatchKey(wsRootSnapshot || workspaceRootRef.current);
        if (externalEditsDismissedWsRef.current[wsKey]) return;
        if (wsRootSnapshot) {
          void refreshExternalEdits(apiClient, wsRootSnapshot);
        } else if (Array.isArray(ev.payload?.external_edits)) {
          setExternalEdits(ev.payload.external_edits);
        }
      } else if (ev.kind === 'token_delta') {
        if (isReplayedText) return;
        const delta = String(ev.payload?.delta || '');
        if (!delta) return;
        const bufKey = `${targetConvId}:${streamMsgId}`;
        const existingBuf = pendingStreamDeltasRef.current.get(bufKey) || {
          convId: targetConvId,
          msgId: streamMsgId,
          content: '',
          reasoning: '',
        };
        existingBuf.content += delta;
        pendingStreamDeltasRef.current.set(bufKey, existingBuf);
        if (streamDeltaRafRef.current === null) {
          streamDeltaRafRef.current = window.setTimeout(() => {
            streamDeltaRafRef.current = null;
            flushPendingStreamDeltas();
          }, 48);
        }
      } else if (ev.kind === 'reasoning_delta') {
        if (isReplayedText) return;
        const delta = String(ev.payload?.delta || '');
        if (!delta) return;
        const bufKey = `${targetConvId}:${streamMsgId}`;
        const existingBuf = pendingStreamDeltasRef.current.get(bufKey) || {
          convId: targetConvId,
          msgId: streamMsgId,
          content: '',
          reasoning: '',
        };
        existingBuf.reasoning += delta;
        pendingStreamDeltasRef.current.set(bufKey, existingBuf);
        if (streamDeltaRafRef.current === null) {
          streamDeltaRafRef.current = window.setTimeout(() => {
            streamDeltaRafRef.current = null;
            flushPendingStreamDeltas();
          }, 48);
        }
      } else if (ev.kind === 'folder_tree_artifact' && ev.payload?.tree) {
        if (isForeground) {
          setWorkspaceTree(ev.payload.tree as FolderTreeNode);
        }
        setMessagesForConv(targetConvId, (prev) =>
          prev.map((m) => (m.id === streamMsgId ? { ...m, folder_tree: ev.payload.tree as any } : m)),
        );
      } else if (ev.kind === 'web_search_results' && Array.isArray(ev.payload?.citations)) {
        const incoming = ev.payload.citations as SearchCitation[];
        setMessagesForConv(targetConvId, (prev) =>
          prev.map((m) => {
            if (m.id !== streamMsgId) return m;
            const existing = m.citations || [];
            const seen = new Set(existing.map((c) => c.canonical_url));
            const merged = [...existing];
            for (const cit of incoming) {
              if (!seen.has(cit.canonical_url)) {
                seen.add(cit.canonical_url);
                merged.push(cit);
              }
            }
            return { ...m, citations: merged };
          }),
        );
      } else if (ev.kind === 'image_generation_started') {
        const jobId = String(ev.payload?.id || ev.tool_call_id || `img_${ev.seq}`);
        const prompt = String(ev.payload?.prompt || '');
        const n = Math.max(1, Number(ev.payload?.n || 1));
        const model = String(ev.payload?.model || 'gemini-web-image');
        setImageJobsForConv(targetConvId, (prev) => ({
          ...prev,
          [jobId]: {
            id: jobId,
            prompt,
            n,
            model,
            status: 'generating',
            startedAtMs: Date.now(),
          },
        }));
      } else if (ev.kind === 'image_generation_completed') {
        const jobId = String(ev.payload?.id || ev.tool_call_id || `img_${ev.seq}`);
        const imgs = Array.isArray(ev.payload?.images)
          ? (ev.payload.images as GeneratedImageItem[])
          : [];
        const durationMs = Number(ev.payload?.duration_ms || 0) || undefined;
        let attachedToMessage = false;
        setMessagesForConv(targetConvId, (prev) =>
          prev.map((m) => {
            if (m.id !== streamMsgId) return m;
            attachedToMessage = true;
            const existing = m.generated_images || [];
            const seen = new Set(existing.map((img) => img.id || img.url));
            const merged = [...existing];
            for (const img of imgs) {
              const key = img.id || img.url;
              if (!seen.has(key)) {
                seen.add(key);
                merged.push(img);
              }
            }
            return { ...m, generated_images: merged, streaming: true };
          }),
        );
        setImageJobsForConv(targetConvId, (prev) => {
          const next = { ...prev };
          if (attachedToMessage && imgs.length > 0) {
            delete next[jobId];
          } else {
            next[jobId] = {
              id: jobId,
              prompt: String(ev.payload?.prompt || prev[jobId]?.prompt || ''),
              n: imgs.length || prev[jobId]?.n || 1,
              model: String(ev.payload?.model || prev[jobId]?.model || 'gemini-web-image'),
              status: 'completed',
              startedAtMs: prev[jobId]?.startedAtMs ?? Date.now(),
              durationMs,
              images: imgs,
            };
          }
          return next;
        });
        if (isForeground) {
          void refreshCloudAccount(apiClient);
        }
      } else if (ev.kind === 'image_generation_failed') {
        const jobId = String(ev.payload?.id || ev.tool_call_id || `img_${ev.seq}`);
        const errText = String(ev.payload?.error || ev.summary || 'Image generation failed');
        setImageJobsForConv(targetConvId, (prev) => ({
          ...prev,
          [jobId]: {
            id: jobId,
            prompt: String(ev.payload?.prompt || prev[jobId]?.prompt || ''),
            n: Number(ev.payload?.n || prev[jobId]?.n || 1),
            model: String(ev.payload?.model || prev[jobId]?.model || 'gemini-web-image'),
            status: 'failed',
            startedAtMs: prev[jobId]?.startedAtMs ?? Date.now(),
            error: errText,
          },
        }));
      } else if (ev.kind === 'agent_code_cursor' && ev.payload) {
        const botName = String(ev.payload.bot_name || ev.agent_id || 'Gemini');
        const botId = String(ev.payload.bot_id || botName);
        const action = String(ev.payload.action || 'editing');
        const fp = String(ev.payload.path || '');
        if (action === 'idle' || !fp) {
          setAgentCodeCursorsByConv((prev) => {
            const cur = prev[targetConvId];
            if (!cur || !(botId in cur)) return prev;
            const copy = { ...cur };
            delete copy[botId];
            return { ...prev, [targetConvId]: copy };
          });
        } else {
          const sLine = Math.max(1, Number(ev.payload.start_line || 1));
          const eLine = Math.max(sLine, Number(ev.payload.end_line || sLine));
          const aLine = Math.max(sLine, Math.min(eLine, Number(ev.payload.active_line || sLine)));
          const liveContentVal =
            typeof ev.payload.live_content === 'string' ? ev.payload.live_content : undefined;
          const activeColVal =
            typeof ev.payload.active_col === 'number' ? ev.payload.active_col : undefined;
          setAgentCodeCursorsByConv((prev) => ({
            ...prev,
            [targetConvId]: {
              ...(prev[targetConvId] || {}),
              [botId]: {
                botId,
                botName,
                action,
                path: fp,
                startLine: sLine,
                endLine: eLine,
                activeLine: aLine,
                activeCol: activeColVal,
                totalLines:
                  typeof ev.payload.total_lines === 'number' ? ev.payload.total_lines : undefined,
                liveContent: liveContentVal,
                color: pickBotCursorColor(botName),
                updatedAtMs: Date.now(),
              },
            },
          }));
          if (isForeground && (!activeCodeFile || action === 'writing' || action === 'editing')) {
            setActiveCodeFile(fp);
            setAiHighlightRange({ start: sLine, end: eLine });
          }
        }
      } else if (ev.kind === 'file_opened' && ev.payload?.path) {
        if (isForeground) {
          const fp = String(ev.payload.path);
          setActiveCodeFile(fp);
          setAiHighlightRange({
            start: Number(ev.payload.start_line || 1),
            end: Number(ev.payload.end_line || 1),
          });
        }
      } else if (ev.kind === 'cloud_run_linked') {
        cloudLinkedRunIdsRef.current.add(runId);
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          state: 'running',
          text: String(ev.summary || 'Cloud accepted this task. Results sync when you reconnect.'),
        }));
        void refreshCloudRuns(apiClient);
      } else if (ev.kind === 'step_heartbeat') {
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          state: 'running',
          text: String(ev.summary || cur.text || 'Working in Cloud...'),
        }));
      } else if (ev.kind === 'model_switched') {
        const effModel = String(ev.payload?.effective_model || ev.payload?.to_model || '').trim();
        const reqModel = String(ev.payload?.requested_model || '').trim();
        const reason = String(ev.payload?.reason || 'vision fallback').trim();
        const notice = effModel
          ? `Model switched${reqModel ? ` from ${reqModel}` : ''} to ${effModel} (${reason})`
          : String(ev.summary || 'Model switched for this turn');
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          text: notice,
        }));
      } else if (ev.kind === 'run_resumed') {
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          state: 'running',
          text: String(ev.summary || 'Auto-resumed Cloud Run from durable checkpoint'),
        }));
        void refreshCloudRuns(apiClient);
      } else if (ev.kind === 'cloud_workspace_verified') {
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          text: String(ev.summary || cur.text),
        }));
      } else if (ev.kind === 'cloud_reconnecting') {
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          state: 'running',
          text: String(ev.summary || 'Cloud connection interrupted. Checking status on reconnect.'),
        }));
        void refreshCloudRuns(apiClient);
      } else if (ev.kind === 'file_patch') {
        void refreshCloudRuns(apiClient);
      } else if (ev.kind === 'file_changed' && ev.payload?.path) {
        const fp = String(ev.payload.path);
        setLastEditRunIdForConv(targetConvId, runId);
        setChangedFilesForConv(targetConvId, (prev) => ({
          ...prev,
          [fp]: {
            unifiedDiff: ev.payload.unified_diff ? String(ev.payload.unified_diff) : undefined,
            addedLines: Number(ev.payload.added_lines ?? 0),
            removedLines: Number(ev.payload.removed_lines ?? 0),
            content: ev.payload.content !== undefined ? String(ev.payload.content) : undefined,
            beforeContent:
              typeof ev.payload.before_content === 'string' ? ev.payload.before_content : undefined,
            changedAtMs: Date.now(),
          },
        }));
        if (isForeground) {
          setActiveCodeFile(fp);
          setCodePanelOpen(true);
          setCodeRefreshNonce((n) => n + 1);
          if (wsRootSnapshot) void refreshWorkspaceTree(apiClient, wsRootSnapshot);
        }
      } else if (ev.kind === 'file_deleted' && ev.payload?.path) {
        const fp = String(ev.payload.path);
        setLastEditRunIdForConv(targetConvId, runId);
        setChangedFilesForConv(targetConvId, (prev) => {
          const copy = { ...prev };
          delete copy[fp];
          return copy;
        });
        if (isForeground) {
          setCodeRefreshNonce((n) => n + 1);
          if (wsRootSnapshot) void refreshWorkspaceTree(apiClient, wsRootSnapshot);
        }
      } else if (ev.kind === 'plan_updated' && Array.isArray(ev.payload?.steps)) {
        setPlansForConv(targetConvId, ev.payload.steps as PlanStepItem[]);
      } else if (ev.kind === 'focus_updated') {
        const nextFocus = String(ev.payload?.focus || ev.summary || '').trim();
        if (nextFocus) {
          setLiveFocusByConv((prev) => ({ ...prev, [targetConvId]: nextFocus }));
        }
      } else if (ev.kind === 'artifact_updated' || ev.kind === 'artifact_reviewed') {
        const art = ev.payload as unknown as WorkspaceArtifactRecord;
        if (art && art.id) {
          setWorkspaceArtifactsByConv((prev) => {
            const list = prev[targetConvId] ?? [];
            const without = list.filter((a) => a.id !== art.id);
            return { ...prev, [targetConvId]: [art, ...without].slice(0, 12) };
          });
        }
      } else if (ev.kind === 'council_round') {
        const roundNum = typeof ev.payload?.round === 'number' ? ev.payload.round : undefined;
        const phaseStr = ev.payload?.phase ? String(ev.payload.phase) : '';
        setCouncilModeForConv(targetConvId, true);
        if (phaseStr) {
          setRunStatusForConv(targetConvId, (cur) => ({
            ...cur,
            text: `Council Round ${roundNum ?? ''}: ${phaseStr}`.trim(),
          }));
        }
      } else if (ev.kind === 'council_verdict') {
        const verdictText = String(ev.payload?.verdict || ev.payload?.content || ev.summary || '');
        setCouncilModeForConv(targetConvId, true);
        if (verdictText) setVerdictsForConv(targetConvId, verdictText);
      } else if (ev.kind === 'subagent_started') {
        const roundVal = typeof ev.payload?.round === 'number' ? ev.payload.round : undefined;
        const roleVal = ev.payload?.role ? String(ev.payload.role) : undefined;
        const modeVal = ev.payload?.mode ? String(ev.payload.mode) : undefined;
        const filesVal = Array.isArray(ev.payload?.files)
          ? (ev.payload.files as unknown[]).map((f) => String(f))
          : Array.isArray(ev.payload?.changed_files)
            ? (ev.payload.changed_files as unknown[]).map((f) => String(f))
            : undefined;
        const reviewStatusVal = ev.payload?.review_status ? String(ev.payload.review_status) : undefined;
        const rawName =
          ev.payload?.bot_name || ev.payload?.member
            ? String(ev.payload?.bot_name || ev.payload?.member)
            : undefined;
        const bSlug = String(
          ev.payload?.bot_slug ||
            (rawName ? rawName.toLowerCase().replace(/\s+/g, '_') : 'worker'),
        );
        const bName = rawName || bSlug;
        const tid = String(
          ev.payload?.task_id ||
            (ev.payload?.bot_id
              ? `council_${ev.payload.bot_id}_r${roundVal ?? 1}`
              : rawName
                ? `council_${bSlug}_r${roundVal ?? 1}`
                : ev.seq),
        );
        const goalStr = String(ev.payload?.delegated_goal || ev.payload?.goal || ev.summary || '');
        const normGoal = goalStr.trim().toLowerCase().slice(0, 120);
        setSubagentsForConv(targetConvId, (prev) => [
          ...prev.filter(
            (s) =>
              s.task_id !== tid &&
              !(
                s.bot_slug?.toLowerCase() === bSlug.toLowerCase() &&
                (s.delegated_goal || s.goal || '').trim().toLowerCase().slice(0, 120) === normGoal &&
                s.round === roundVal
              ),
          ),
          {
            task_id: tid,
            bot_id: ev.payload?.bot_id ? String(ev.payload.bot_id) : null,
            bot_slug: bSlug,
            bot_name: bName,
            caller_bot_id: ev.payload?.caller_bot_id ? String(ev.payload.caller_bot_id) : null,
            caller_bot_name: ev.payload?.caller_bot_name
              ? String(ev.payload.caller_bot_name)
              : roundVal !== undefined
                ? 'Council'
                : null,
            delegated_goal: goalStr,
            goal: goalStr,
            joined_notice: ev.payload?.joined_notice
              ? String(ev.payload.joined_notice)
              : `${bName} joined the conversation`,
            status: 'running',
            round: roundVal,
            stance: ev.payload?.stance ? String(ev.payload.stance) : undefined,
            role: roleVal,
            mode: modeVal,
            changed_files: filesVal,
            review_status: reviewStatusVal,
          },
        ]);
      } else if (ev.kind === 'subagent_progress') {
        const tid = String(ev.payload?.task_id || '');
        const bName = String(ev.payload?.bot_name || ev.agent_id || 'Worker');
        const phase = String(ev.payload?.phase || 'working');
        const detail = String(ev.payload?.detail || ev.summary || '').trim();
        const callId = ev.payload?.tool_call_id ? String(ev.payload.tool_call_id) : '';
        const toolName = ev.payload?.tool ? String(ev.payload.tool) : undefined;
        const category = ev.payload?.category ? String(ev.payload.category) : undefined;
        const target = ev.payload?.target ? String(ev.payload.target) : undefined;
        const exitCode = typeof ev.payload?.exit_code === 'number' ? ev.payload.exit_code : null;
        const okFlag = typeof ev.payload?.ok === 'boolean' ? ev.payload.ok : undefined;
        const outPreview = ev.payload?.output_preview ? String(ev.payload.output_preview) : undefined;
        const livePrev = ev.payload?.live_preview ? String(ev.payload.live_preview) : undefined;
        const changedArr = Array.isArray(ev.payload?.changed_files)
          ? (ev.payload.changed_files as unknown[]).map((f) => String(f))
          : undefined;
        const stepNum = typeof ev.payload?.step === 'number' ? ev.payload.step : undefined;

        setSubagentsForConv(targetConvId, (prev) => {
          const idx = prev.findIndex(
            (s) =>
              (tid && s.task_id === tid) ||
              (bName && s.bot_name?.toLowerCase() === bName.toLowerCase() && s.status === 'running'),
          );
          if (idx < 0) return prev;
          return prev.map((s, i) => {
            if (i !== idx) return s;
            let nextActivities: SubagentActivityItem[] = Array.isArray(s.activities) ? [...s.activities] : [];
            if (phase === 'tool_started' && detail) {
              const actId = callId || `act_${ev.seq}`;
              if (!nextActivities.some((a) => a.id === actId)) {
                nextActivities.push({
                  id: actId,
                  phase,
                  tool: toolName,
                  category,
                  detail,
                  target,
                  step: stepNum,
                });
              }
            } else if (phase === 'tool_completed') {
              const matchIdx = nextActivities.findIndex(
                (a) => (callId && a.id === callId) || (a.phase === 'tool_started' && a.tool === toolName),
              );
              const updatedItem: SubagentActivityItem = {
                id: callId || `act_${ev.seq}`,
                phase,
                tool: toolName,
                category,
                detail: detail || (matchIdx >= 0 ? nextActivities[matchIdx].detail : toolName || 'Completed'),
                target,
                ok: okFlag ?? true,
                exit_code: exitCode,
                output_preview: outPreview,
                step: stepNum,
              };
              if (matchIdx >= 0) {
                nextActivities[matchIdx] = { ...nextActivities[matchIdx], ...updatedItem };
              } else {
                nextActivities.push(updatedItem);
              }
            }
            if (nextActivities.length > 14) {
              nextActivities = nextActivities.slice(-14);
            }
            return {
              ...s,
              current_phase: phase,
              current_action: detail || s.current_action,
              live_preview: livePrev ?? s.live_preview,
              changed_files: changedArr && changedArr.length > 0 ? changedArr : s.changed_files,
              activities: nextActivities,
            };
          });
        });
      } else if (ev.kind === 'subagent_reopened') {
        const tid = String(ev.payload?.task_id || '');
        const memberName = String(ev.payload?.bot_name || ev.payload?.member || 'Teammate');
        const verdict = ev.payload?.review_verdict ? String(ev.payload.review_verdict) : 'changes_requested';
        setSubagentsForConv(targetConvId, (prev) =>
          prev.map((s) =>
            (tid && s.task_id === tid) || s.bot_name?.toLowerCase() === memberName.toLowerCase()
              ? { ...s, status: 'needs_revision', review_status: verdict }
              : s,
          ),
        );
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          text: `Reopened @${memberName} for revision...`,
        }));
      } else if (ev.kind === 'team_mailbox_message') {
        const fromName = String(ev.payload?.from || 'coordinator');
        const toName = String(ev.payload?.to || 'teammate');
        const body = String(ev.payload?.body || ev.summary || '');
        const verdict = ev.payload?.review_verdict ? String(ev.payload.review_verdict) : null;
        const msgId = `mb_${ev.seq}_${toName}`;
        setTeamMailboxForConv(targetConvId, (prev) => [
          ...prev.filter((m) => m.id !== msgId),
          {
            id: msgId,
            from: fromName,
            to: toName,
            body,
            review_verdict: verdict,
            resumed: Boolean(ev.payload?.resumed),
          },
        ]);
        if (verdict) {
          setSubagentsForConv(targetConvId, (prev) =>
            prev.map((s) =>
              s.bot_name?.toLowerCase() === toName.toLowerCase() || s.bot_name?.toLowerCase() === fromName.toLowerCase()
                ? { ...s, review_status: verdict }
                : s,
            ),
          );
        }
      } else if (ev.kind === 'goal_continuation_enforced') {
        const n = Number(ev.payload?.nudge_count ?? 1);
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          state: 'running',
          text: `Goal Mode: enforcing completion continuation (#${n})...`,
        }));
      } else if (ev.kind === 'run_retrying') {
        const waitSecs = Number(ev.payload?.wait_secs ?? 2);
        const attempt = Number(ev.payload?.attempt ?? 1);
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          state: 'running',
          text: `Transient network/stream issue — retrying in ${waitSecs}s (attempt ${attempt})...`,
        }));
      } else if (ev.kind === 'subagent_completed') {
        const roundVal = typeof ev.payload?.round === 'number' ? ev.payload.round : undefined;
        const roleVal = ev.payload?.role ? String(ev.payload.role) : undefined;
        const modeVal = ev.payload?.mode ? String(ev.payload.mode) : undefined;
        const changedFilesVal = Array.isArray(ev.payload?.changed_files)
          ? (ev.payload.changed_files as unknown[]).map((f) => String(f))
          : undefined;
        const reviewStatusVal = ev.payload?.review_status ? String(ev.payload.review_status) : undefined;
        const roundsVal = typeof ev.payload?.rounds === 'number' ? ev.payload.rounds : undefined;
        const laneStatus: SubagentLaneItem['status'] =
          ev.payload?.status === 'failed'
            ? 'failed'
            : ev.payload?.status === 'canceled'
              ? 'canceled'
              : 'completed';
        const rawName =
          ev.payload?.bot_name || ev.payload?.member
            ? String(ev.payload?.bot_name || ev.payload?.member)
            : undefined;
        const rawBotId = ev.payload?.bot_id ? String(ev.payload.bot_id) : null;
        const bSlug = String(
          ev.payload?.bot_slug ||
            (rawName ? rawName.toLowerCase().replace(/\s+/g, '_') : 'worker'),
        );
        const bName = rawName || undefined;
        const tid = String(
          ev.payload?.task_id ||
            (rawBotId
              ? `council_${rawBotId}_r${roundVal ?? 1}`
              : rawName
                ? `council_${bSlug}_r${roundVal ?? 1}`
                : `subagent_${ev.seq}`),
        );
        const repText =
          ev.payload?.report || ev.payload?.summary || ev.payload?.preview
            ? String(ev.payload?.report || ev.payload?.summary || ev.payload?.preview)
            : undefined;
        const goalStr = String(ev.payload?.delegated_goal || ev.payload?.goal || '');
        const callerId = ev.payload?.caller_bot_id ? String(ev.payload.caller_bot_id) : null;
        const callerName = ev.payload?.caller_bot_name
          ? String(ev.payload.caller_bot_name)
          : roundVal !== undefined
            ? 'Council'
            : null;
        const joinedNotice = ev.payload?.joined_notice
          ? String(ev.payload.joined_notice)
          : `${bName || bSlug} joined the conversation`;
        const stanceVal = ev.payload?.stance ? String(ev.payload.stance) : undefined;
        setSubagentsForConv(targetConvId, (prev) => {
          const exactIdx = prev.findIndex((s) => s.task_id === tid);
          const fallbackIdx =
            exactIdx >= 0
              ? exactIdx
              : prev.findIndex(
                  (s) =>
                    s.status === 'running' &&
                    s.bot_slug?.toLowerCase() === bSlug.toLowerCase() &&
                    s.round === roundVal,
                );
          if (fallbackIdx >= 0) {
            return prev.map((s, idx) =>
              idx === fallbackIdx
                ? {
                    ...s,
                    status: laneStatus,
                    bot_name: bName || s.bot_name,
                    caller_bot_id: callerId ?? s.caller_bot_id,
                    caller_bot_name: callerName ?? s.caller_bot_name,
                    delegated_goal: goalStr || s.delegated_goal,
                    goal: goalStr || s.goal,
                    joined_notice: joinedNotice || s.joined_notice,
                    evidence_count: Number(ev.payload?.evidence_count ?? 0),
                    report: repText ?? s.report,
                    round: roundVal ?? s.round,
                    stance: stanceVal ?? s.stance,
                    role: roleVal ?? s.role,
                    mode: modeVal ?? s.mode,
                    changed_files: changedFilesVal ?? s.changed_files,
                    review_status: reviewStatusVal ?? s.review_status,
                    rounds: roundsVal ?? s.rounds,
                    current_action: undefined,
                    current_phase: undefined,
                    live_preview: undefined,
                    activities: s.activities,
                  }
                : s,
            );
          }
          return [
            ...prev,
            {
              task_id: tid,
              bot_id: rawBotId,
              bot_slug: bSlug,
              bot_name: bName || bSlug,
              caller_bot_id: callerId,
              caller_bot_name: callerName,
              delegated_goal: goalStr,
              goal: goalStr,
              joined_notice: joinedNotice,
              status: laneStatus,
              evidence_count: Number(ev.payload?.evidence_count ?? 0),
              report: repText,
              round: roundVal,
              stance: stanceVal,
              role: roleVal,
              mode: modeVal,
              changed_files: changedFilesVal,
              review_status: reviewStatusVal,
              rounds: roundsVal,
            },
          ];
        });
        const wReport: WorkerReportItem = {
          task_id: tid,
          bot_id: rawBotId,
          bot_slug: bSlug,
          bot_name: bName || bSlug,
          caller_bot_id: callerId,
          caller_bot_name: callerName,
          delegated_goal: goalStr,
          goal: goalStr,
          joined_notice: joinedNotice,
          status: laneStatus,
          report: repText,
          summary: repText,
          evidence_count: Number(ev.payload?.evidence_count ?? 0),
          round: roundVal,
          stance: stanceVal,
          role: roleVal,
          mode: modeVal,
          changed_files: changedFilesVal,
          review_status: reviewStatusVal,
          rounds: roundsVal,
        };
        setMessagesForConv(targetConvId, (prev) =>
          prev.map((m) =>
            m.id === streamMsgId
              ? {
                  ...m,
                  worker_reports: [
                    ...(m.worker_reports || []).filter((r) => r.task_id !== tid),
                    wReport,
                  ],
                }
              : m,
          ),
        );
      } else if (ev.kind === 'turn_thinking' || ev.kind === 'turn_started') {
        const p = ev.payload || {};
        if (p.model || p.model_id || p.reasoning_effort || p.adaptive_mode !== undefined || typeof p.tokens_per_sec === 'number') {
          setRunTelemetryByMsgId((prev) => {
            const cur = prev[streamMsgId] || { startedAtMs: Date.now(), steps: [] };
            return {
              ...prev,
              [streamMsgId]: {
                ...cur,
                startedAtMs: cur.startedAtMs ?? Date.now(),
                modelId: (p.model_id || p.model || cur.modelId) as string | null,
                reasoningEffort: (p.reasoning_effort || cur.reasoningEffort) as string | null,
                adaptiveMode: p.adaptive_mode !== undefined ? Boolean(p.adaptive_mode) : cur.adaptiveMode,
                tokensPerSec: typeof p.tokens_per_sec === 'number' ? p.tokens_per_sec : cur.tokensPerSec,
                ttftMs: typeof p.ttft_ms === 'number' ? p.ttft_ms : cur.ttftMs,
              },
            };
          });
        }
        // Never overwrite 'waiting' or 'waiting_handover' or 'waiting_choice' on turn_thinking/turn_started
        setRunStatusForConv(targetConvId, (cur) =>
          cur.state === 'waiting' || cur.state === 'waiting_handover' || cur.state === 'waiting_choice'
            ? cur
            : { ...cur, state: 'running' },
        );
      } else if (ev.kind === 'step_completed' || ev.kind === 'run_telemetry') {
        const p = ev.payload || {};
        setRunTelemetryByMsgId((prev) => {
          const cur = prev[streamMsgId] || { startedAtMs: Date.now(), steps: [] };
          const stepIdx = typeof p.step_index === 'number' ? p.step_index : cur.steps.length;
          const nextStep: ThinkingStepTelemetry = {
            step_index: stepIdx,
            model: (p.model || p.model_id || cur.modelId || null) as string | null,
            reasoning_effort: (p.reasoning_effort || cur.reasoningEffort || null) as string | null,
            adaptive_mode: p.adaptive_mode !== undefined ? Boolean(p.adaptive_mode) : cur.adaptiveMode,
            tokens_per_sec: typeof p.tokens_per_sec === 'number' ? p.tokens_per_sec : null,
            ttft_ms: typeof p.ttft_ms === 'number' ? p.ttft_ms : null,
            thinking_ms: typeof p.thinking_ms === 'number' ? p.thinking_ms : null,
            llm_ms: typeof p.llm_ms === 'number' ? p.llm_ms : null,
            tool_ms: typeof p.tool_ms === 'number' ? p.tool_ms : null,
            total_ms: typeof p.total_ms === 'number' ? p.total_ms : null,
            provider_tier: (p.provider_tier ?? p.usage?.provider_tier ?? cur.providerTier ?? null) as string | null,
            failover_count:
              typeof p.failover_count === 'number'
                ? p.failover_count
                : typeof p.usage?.failover_count === 'number'
                  ? p.usage.failover_count
                  : cur.failoverCount ?? null,
            cached_tokens:
              typeof p.cached_tokens === 'number'
                ? p.cached_tokens
                : typeof p.usage?.cached_tokens === 'number'
                  ? p.usage.cached_tokens
                  : cur.cachedTokens ?? null,
            upstream_latency_ms:
              typeof p.upstream_latency_ms === 'number'
                ? p.upstream_latency_ms
                : typeof p.usage?.upstream_latency_ms === 'number'
                  ? p.usage.upstream_latency_ms
                  : cur.upstreamLatencyMs ?? null,
            usage: p.usage || null,
          };
          const filtered = cur.steps.filter((s) => s.step_index !== stepIdx);
          return {
            ...prev,
            [streamMsgId]: {
              ...cur,
              modelId: nextStep.model ?? cur.modelId,
              reasoningEffort: nextStep.reasoning_effort ?? cur.reasoningEffort,
              adaptiveMode: nextStep.adaptive_mode ?? cur.adaptiveMode,
              tokensPerSec: nextStep.tokens_per_sec ?? cur.tokensPerSec,
              ttftMs: nextStep.ttft_ms ?? cur.ttftMs,
              thinkingMs: nextStep.thinking_ms ?? cur.thinkingMs,
              llmMs: nextStep.llm_ms ?? cur.llmMs,
              toolMs: nextStep.tool_ms ?? cur.toolMs,
              totalMs: nextStep.total_ms ?? cur.totalMs,
              providerTier: nextStep.provider_tier ?? cur.providerTier,
              failoverCount: nextStep.failover_count ?? cur.failoverCount,
              cachedTokens: nextStep.cached_tokens ?? cur.cachedTokens,
              upstreamLatencyMs: nextStep.upstream_latency_ms ?? cur.upstreamLatencyMs,
              usage: nextStep.usage ?? cur.usage,
              steps: [...filtered, nextStep],
            },
          };
        });
      } else if (
        ev.kind === 'tool_started' ||
        ev.kind === 'tool_completed' ||
        ev.kind === 'tool_failed' ||
        ev.kind === 'terminal_result' ||
        ev.kind === 'approval_resolved' ||
        ev.kind === 'approval_decided'
      ) {
        if (
          ev.kind === 'tool_started' ||
          ev.kind === 'tool_completed' ||
          ev.kind === 'approval_resolved' ||
          ev.kind === 'approval_decided'
        ) {
          const currAppr = pendingApprovalByConvRef.current[targetConvId] ?? null;
          if (currAppr && (!ev.tool_call_id || currAppr.tool_call_id === ev.tool_call_id)) {
            setPendingApprovalForConv(targetConvId, null);
            setRunStatusForConv(targetConvId, (cur) =>
              cur.state === 'waiting' ? { ...cur, state: 'running' } : cur,
            );
          }
        }
      } else if (ev.kind === 'run_steered') {
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          state: 'running',
          text: String(ev.summary || 'Live operator steering injected'),
        }));
      } else if (ev.kind === 'budget_warning' || ev.kind === 'budget_limit_reached') {
        setRunStatusForConv(targetConvId, (cur) => ({
          ...cur,
          text: String(ev.summary || (ev.kind === 'budget_limit_reached' ? 'Budget cap reached — wrapping up' : 'Budget >=80% — wrapping up')),
        }));
      } else if (ev.kind === 'browser_handover_required') {
        const handover: PendingBrowserHandover = {
          run_id: String(ev.payload?.run_id || ev.run_id || runId),
          url: ev.payload?.url ? String(ev.payload.url) : undefined,
          reason: String(
            ev.payload?.reason || ev.summary || 'Interactive browser login / CAPTCHA / 2FA required',
          ),
          challenge: ev.payload?.challenge ? String(ev.payload.challenge) : undefined,
          message: ev.payload?.message ? String(ev.payload.message) : undefined,
        };
        if (ev.payload?.profile_id) {
          setSelectedBrowserProfileId(String(ev.payload.profile_id));
        }
        setPendingHandoverForConv(targetConvId, handover);
        setRunStatusForConv(targetConvId, {
          state: 'waiting_handover',
          text: handover.reason || 'Waiting for browser handover',
        });
        if (isForeground) {
          setBrowserDockOpen(true);
        } else {
          const convTitle =
            conversationsRef.current.find((c) => c.id === targetConvId)?.title || 'Background Chat';
          setConvBadgeMap((prev) => ({ ...prev, [targetConvId]: 'waiting_handover' }));
          setBgNotifications((prev) => [
            ...prev.filter((n) => n.convId !== targetConvId),
            {
              convId: targetConvId,
              title: convTitle,
              status: 'waiting_handover',
              preview: handover.reason,
            },
          ]);
        }
      } else if (ev.kind === 'browser_handover_resumed') {
        setPendingHandoverForConv(targetConvId, null);
        setRunStatusForConv(targetConvId, (cur) => ({
          state: cur.state === 'waiting_handover' ? 'running' : cur.state,
          text: String(ev.summary || 'Browser handover resumed'),
        }));
        if (!isForeground) {
          setConvBadgeMap((prev) => ({ ...prev, [targetConvId]: 'running' }));
        }
      } else if (ev.kind === 'action_frame') {
        const rawFrame = (ev.payload?.frame || ev.payload || {}) as Record<string, any>;
        const aid = String(
          rawFrame.artifact_id ||
            ev.artifact_id ||
            rawFrame.id ||
            `frame_${ev.run_id}_${ev.seq}`,
        );
        const frame: ActionFrameItem = {
          artifact_id: aid,
          label: String(rawFrame.label || rawFrame.summary || ev.summary || 'action_frame'),
          mime_type: String(rawFrame.mime_type || 'image/png'),
          size_bytes: Number(rawFrame.size_bytes ?? 0),
          timestamp: String(rawFrame.timestamp || ev.timestamp || new Date().toISOString()),
          raw_url: String(
            rawFrame.raw_url ||
              rawFrame.screenshot_url ||
              `/api/artifacts/${encodeURIComponent(aid)}/raw`,
          ),
        };
        setFilmstripForConv(targetConvId, (prev) =>
          prev.some((f) => f.artifact_id === frame.artifact_id)
            ? prev
            : [...prev, frame],
        );
      } else if (ev.kind === 'run_queued') {
        void apiClient
          .getRunQueue(targetConvId)
          .then((res) => {
            if (Array.isArray(res?.queue)) {
              setQueuedRunsForConv(targetConvId, res.queue);
            }
          })
          .catch(() => {});
      } else if (ev.kind === 'run_undone') {
        const revertedRaw = Array.isArray(ev.payload?.reverted)
          ? (ev.payload.reverted as unknown[])
          : [];
        if (revertedRaw.length > 0) {
          setChangedFilesForConv(targetConvId, (prev) => {
            const copy = { ...prev };
            for (const item of revertedRaw) {
              const p = typeof item === 'string' ? item : String((item as any)?.path || '');
              if (p) delete copy[p];
            }
            return copy;
          });
        }
        if (isForeground) {
          setCodeRefreshNonce((n) => n + 1);
          if (wsRootSnapshot) void refreshWorkspaceTree(apiClient, wsRootSnapshot);
        }
      } else if (ev.kind === 'computer_updated') {
        void apiClient.getComputerState().then((r) => setBotComputerState(r.state)).catch(() => {});
      } else if (ev.kind === 'screen_guide_updated') {
        const nextGuide = (ev.payload?.guide || ev.payload) as ScreenGuideSession | undefined;
        if (nextGuide && nextGuide.active !== false && Array.isArray(nextGuide.steps) && nextGuide.steps.length > 0) {
          setActiveScreenGuide(nextGuide);
          if (isTauriEnvironment()) {
            import('@tauri-apps/api/core')
              .then(({ invoke }) => invoke('open_screen_guide', { guide: nextGuide }))
              .catch(() => {});
          }
        } else {
          setActiveScreenGuide(null);
          if (isTauriEnvironment()) {
            import('@tauri-apps/api/core')
              .then(({ invoke }) => invoke('close_screen_guide'))
              .catch(() => {});
          }
        }
      } else if (ev.kind === 'policy_updated') {
        setRunStatusForConv(targetConvId, (cur) => ({ ...cur, text: ev.summary }));
        const nextPerm = String(ev.payload?.permission_profile || '');
        if (nextPerm === 'auto_approve' || nextPerm === 'full_access') {
          setPendingApprovalForConv(targetConvId, null);
          setRunStatusForConv(targetConvId, (cur) => ({ ...cur, state: 'running' }));
        }
      } else if (ev.kind === 'skills_loaded') {
        setRunStatusForConv(targetConvId, (cur) => ({ ...cur, text: ev.summary }));
        const loaded = Array.isArray(ev.payload?.skills)
          ? (ev.payload.skills as string[]).map((x) => String(x))
          : [];
        const skillBytes = Number(ev.payload?.skills_bytes ?? ev.payload?.bytes ?? 0);
        setLoadedSkillsForConv(targetConvId, (prev) => ({
          skills: loaded.length > 0 ? Array.from(new Set([...prev.skills, ...loaded])) : prev.skills,
          bytes:
            Number.isFinite(skillBytes) && skillBytes > 0 ? prev.bytes + skillBytes : prev.bytes,
        }));
      } else if (ev.kind === 'skills_updated') {
        setRunStatusForConv(targetConvId, (cur) => ({ ...cur, text: ev.summary }));
        if (clientRef.current) {
          const ws = workspaceRootRef.current?.trim();
          const q = ws ? `?workspace_root=${encodeURIComponent(ws)}` : '';
          void clientRef.current
            .req<{ skills: any[] }>(`/api/skills${q}`)
            .then((skRes) => {
              setInstalledSkills((skRes.skills || []).filter((s) => s.active_winner));
            })
            .catch(() => {});
        }
      } else if (ev.kind === 'connections_updated') {
        setRunStatusForConv(targetConvId, (cur) => ({ ...cur, text: ev.summary }));
      } else if (ev.kind === 'approval_required') {
        const appr = ev.payload as unknown as ApprovalRequestPayload;
        if (!appr?.status || appr.status === 'pending') {
          setPendingApprovalForConv(targetConvId, appr);
          setRunStatusForConv(targetConvId, (cur) => ({ ...cur, state: 'waiting' }));
          if (!isForeground) {
            const convTitle =
              conversationsRef.current.find((c) => c.id === targetConvId)?.title ||
              'Background Chat';
            setConvBadgeMap((prev) => ({ ...prev, [targetConvId]: 'waiting_approval' }));
            setBgNotifications((prev) => [
              ...prev.filter((n) => n.convId !== targetConvId),
              {
                convId: targetConvId,
                title: convTitle,
                status: 'waiting_approval',
                preview: 'Action waiting for your approval',
              },
            ]);
          }
        }
      } else if (ev.kind === 'user_choice_requested') {
        const choicePayload = ev.payload as unknown as UserChoiceRequestPayload;
        if (choicePayload?.choice_id) {
          setPendingChoiceForConv(targetConvId, choicePayload);
          setRunStatusForConv(targetConvId, {
            state: 'waiting_choice',
            text: choicePayload.title || 'Waiting for your choice',
          });
          if (!isForeground) {
            const convTitle =
              conversationsRef.current.find((c) => c.id === targetConvId)?.title ||
              'Background Chat';
            setConvBadgeMap((prev) => ({ ...prev, [targetConvId]: 'waiting_choice' }));
            setBgNotifications((prev) => [
              ...prev.filter((n) => n.convId !== targetConvId),
              {
                convId: targetConvId,
                title: convTitle,
                status: 'waiting_choice',
                preview: choicePayload.question || 'Bot is waiting for your choice',
              },
            ]);
          }
        }
      } else if (ev.kind === 'user_choice_resolved') {
        setPendingChoiceForConv(targetConvId, null);
        setRunStatusForConv(targetConvId, (cur) => ({
          state: cur.state === 'waiting_choice' ? 'running' : cur.state,
          text: String(ev.summary || 'Choice submitted — continuing...'),
        }));
        if (!isForeground) {
          setConvBadgeMap((prev) => ({ ...prev, [targetConvId]: 'running' }));
        }
      } else if (ev.kind === 'run_completed') {
        flushPendingStreamDeltas(targetConvId);
        setAgentCodeCursorsByConv((prev) => {
          if (!prev[targetConvId] || Object.keys(prev[targetConvId]).length === 0) return prev;
          return { ...prev, [targetConvId]: {} };
        });
        const finalContent = String(ev.payload?.content || '');
        const finalReason = ev.payload?.reasoning_summary ? String(ev.payload.reasoning_summary) : null;
        const finalCitations = Array.isArray(ev.payload?.citations)
          ? (ev.payload.citations as SearchCitation[])
          : undefined;
        const finalReports = Array.isArray(ev.payload?.worker_reports)
          ? (ev.payload.worker_reports as WorkerReportItem[])
          : undefined;
        const finalImages = Array.isArray(ev.payload?.generated_images)
          ? (ev.payload.generated_images as GeneratedImageItem[])
          : undefined;
        const p = ev.payload || {};
        const finalMsgId = ev.payload?.message_id ? String(ev.payload.message_id) : streamMsgId;
        setImageJobsForConv(targetConvId, (prev) => {
          const next: Record<string, ActiveImageGenerationJob> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (v.status === 'failed') next[k] = v;
          }
          return next;
        });
        setRunTelemetryByMsgId((prev) => {
          const cur = prev[streamMsgId] || { steps: [] };
          const elapsedFallback =
            typeof cur.startedAtMs === 'number' ? Math.max(0, Date.now() - cur.startedAtMs) : null;
          const merged = {
            ...cur,
            modelId: (p.model_id || p.model || cur.modelId || null) as string | null,
            reasoningEffort: (p.reasoning_effort || cur.reasoningEffort || null) as string | null,
            adaptiveMode: p.adaptive_mode !== undefined ? Boolean(p.adaptive_mode) : cur.adaptiveMode,
            tokensPerSec:
              typeof p.tokens_per_sec === 'number' ? p.tokens_per_sec : cur.tokensPerSec ?? null,
            ttftMs: typeof p.ttft_ms === 'number' ? p.ttft_ms : cur.ttftMs ?? null,
            thinkingMs: typeof p.thinking_ms === 'number' ? p.thinking_ms : cur.thinkingMs ?? null,
            llmMs: typeof p.llm_ms === 'number' ? p.llm_ms : cur.llmMs ?? null,
            toolMs: typeof p.tool_ms === 'number' ? p.tool_ms : cur.toolMs ?? null,
            totalMs:
              typeof p.total_ms === 'number'
                ? p.total_ms
                : cur.totalMs ?? elapsedFallback,
            providerTier: (p.provider_tier ?? p.usage?.provider_tier ?? cur.providerTier ?? null) as string | null,
            failoverCount:
              typeof p.failover_count === 'number'
                ? p.failover_count
                : typeof p.usage?.failover_count === 'number'
                  ? p.usage.failover_count
                  : cur.failoverCount ?? null,
            cachedTokens:
              typeof p.cached_tokens === 'number'
                ? p.cached_tokens
                : typeof p.usage?.cached_tokens === 'number'
                  ? p.usage.cached_tokens
                  : cur.cachedTokens ?? null,
            upstreamLatencyMs:
              typeof p.upstream_latency_ms === 'number'
                ? p.upstream_latency_ms
                : typeof p.usage?.upstream_latency_ms === 'number'
                  ? p.usage.upstream_latency_ms
                  : cur.upstreamLatencyMs ?? null,
            effortStatus: (p.effort_status || cur.effortStatus || null) as string | null,
            effortApplied: (p.effort_applied || cur.effortApplied || null) as string | null,
            contextBuildMs: typeof p.context_build_ms === 'number' ? p.context_build_ms : cur.contextBuildMs ?? null,
            routingMs: typeof p.routing_ms === 'number' ? p.routing_ms : cur.routingMs ?? null,
            usage: p.usage || cur.usage || null,
          };
          return {
            ...prev,
            [streamMsgId]: merged,
            [finalMsgId]: merged,
          };
        });
        setMessagesForConv(targetConvId, (prev) =>
          prev.map((m) =>
            m.id === streamMsgId
              ? {
                  ...m,
                  id: ev.payload?.message_id ? String(ev.payload.message_id) : m.id,
                  content: finalContent || m.content,
                  reasoning_summary:
                    finalReason && finalReason.trim().length >= (m.reasoning_summary?.trim().length ?? 0)
                      ? finalReason
                      : m.reasoning_summary || finalReason || null,
                  citations: finalCitations && finalCitations.length > 0 ? finalCitations : m.citations,
                  worker_reports: finalReports && finalReports.length > 0 ? finalReports : m.worker_reports,
                  generated_images:
                    finalImages && finalImages.length > 0 ? finalImages : m.generated_images,
                  model_id: (p.model_id || p.model || m.model_id || null) as string | null,
                  reasoning_effort: (p.reasoning_effort || m.reasoning_effort || null) as string | null,
                  adaptive_mode: p.adaptive_mode !== undefined ? Boolean(p.adaptive_mode) : m.adaptive_mode,
                  tokens_per_sec: typeof p.tokens_per_sec === 'number' ? p.tokens_per_sec : m.tokens_per_sec,
                  ttft_ms: typeof p.ttft_ms === 'number' ? p.ttft_ms : m.ttft_ms,
                  thinking_ms: typeof p.thinking_ms === 'number' ? p.thinking_ms : m.thinking_ms,
                  llm_ms: typeof p.llm_ms === 'number' ? p.llm_ms : m.llm_ms,
                  tool_ms: typeof p.tool_ms === 'number' ? p.tool_ms : m.tool_ms,
                  total_ms: typeof p.total_ms === 'number' ? p.total_ms : m.total_ms,
                  usage: p.usage || m.usage || null,
                  streaming: false,
                }
              : m,
          ),
        );
        if (!ev.payload?.message_id) {
          void apiClient
            .req<{ messages: ChatMessage[] }>(`/api/conversations/${targetConvId}/messages`)
            .then((msgRes) => {
              const fetched = msgRes?.messages || [];
              const lastAsstIdx = (() => {
                for (let i = fetched.length - 1; i >= 0; i--) {
                  if (fetched[i].role === 'assistant') return i;
                }
                return -1;
              })();
              const lastAsst = lastAsstIdx >= 0 ? fetched[lastAsstIdx] : undefined;
              const prevUser =
                lastAsstIdx > 0 && fetched[lastAsstIdx - 1]?.role === 'user'
                  ? fetched[lastAsstIdx - 1]
                  : undefined;
              if (lastAsst?.id) {
                setRunTelemetryByMsgId((prev) => {
                  const cur = prev[streamMsgId] || prev[lastAsst.id];
                  if (!cur) return prev;
                  return {
                    ...prev,
                    [lastAsst.id]: {
                      ...cur,
                      modelId: cur.modelId || lastAsst.model_id || null,
                      reasoningEffort: cur.reasoningEffort || lastAsst.reasoning_effort || null,
                    },
                  };
                });
                setMessagesForConv(targetConvId, (prev) => {
                  const alreadyHasAsstId = prev.some((x) => x.id === lastAsst.id);
                  const alreadyHasUserId = prevUser?.id ? prev.some((x) => x.id === prevUser.id) : true;
                  const streamIdx = prev.findIndex((m) => m.id === streamMsgId);
                  return prev.map((m, idx) => {
                    if (m.id === streamMsgId) {
                      return {
                        ...m,
                        id: alreadyHasAsstId ? m.id : lastAsst.id,
                        model_id: m.model_id || lastAsst.model_id || null,
                        reasoning_effort: m.reasoning_effort || lastAsst.reasoning_effort || null,
                        worker_reports:
                          lastAsst.worker_reports && lastAsst.worker_reports.length > 0
                            ? lastAsst.worker_reports
                            : m.worker_reports,
                        generated_images:
                          lastAsst.generated_images && lastAsst.generated_images.length > 0
                            ? lastAsst.generated_images
                            : m.generated_images,
                      };
                    }
                    if (
                      prevUser?.id &&
                      !alreadyHasUserId &&
                      streamIdx > 0 &&
                      idx === streamIdx - 1 &&
                      m.role === 'user' &&
                      m.id.startsWith('u_')
                    ) {
                      return { ...m, id: prevUser.id };
                    }
                    return m;
                  });
                });
              }
            })
            .catch(() => {});
        }
        setLiveFocusByConv((prev) => ({ ...prev, [targetConvId]: null }));
        handleTerminalRunOutcome(
          apiClient,
          runId,
          targetConvId,
          'completed',
          wsRootSnapshot,
          finalContent || 'Task completed',
        );
      } else if (ev.kind === 'run_failed' || ev.kind === 'run_canceled') {
        const activeCloudForRun =
          ev.kind === 'run_canceled' &&
          !ev.payload?.cloud_run &&
          (cloudLinkedRunIdsRef.current.has(runId) ||
            cloudRunsListRef.current.some(
              (r) => r.local_run_id === runId && (r.status === 'running' || r.status === 'reconnecting'),
            ));
        if (activeCloudForRun) {
          setRunStatusForConv(targetConvId, (cur) => ({
            ...cur,
            state: 'running',
            text: cur.text || 'Continuing persistently in Cloud...',
          }));
          return;
        }
        flushPendingStreamDeltas(targetConvId);
        setAgentCodeCursorsByConv((prev) => {
          if (!prev[targetConvId] || Object.keys(prev[targetConvId]).length === 0) return prev;
          return { ...prev, [targetConvId]: {} };
        });
        const errMsg =
          sanitizeDisplayError(ev.payload?.error || ev.summary || '') ||
          (ev.kind === 'run_failed' ? 'Task failed' : 'Task stopped');
        setImageJobsForConv(targetConvId, (prev) => {
          const next: Record<string, ActiveImageGenerationJob> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (v.status === 'failed') next[k] = v;
          }
          return next;
        });
        setMessagesForConv(targetConvId, (prev) =>
          prev
            .map((m) => (m.id === streamMsgId ? { ...m, streaming: false } : m))
            .filter(
              (m) =>
                m.id !== streamMsgId ||
                Boolean(
                  m.content.trim() ||
                    m.reasoning_summary?.trim() ||
                    m.worker_reports?.length ||
                    m.citations?.length ||
                    m.generated_images?.length ||
                    m.folder_tree,
                ),
            ),
        );
        setLiveFocusByConv((prev) => ({ ...prev, [targetConvId]: null }));
        handleTerminalRunOutcome(
          apiClient,
          runId,
          targetConvId,
          ev.kind === 'run_failed' ? 'failed' : 'canceled',
          wsRootSnapshot,
          errMsg,
        );
      }
    });
    if (sseRunIdByConvRef.current.get(targetConvId) === runId) {
      sseUnsubsByConvRef.current.set(targetConvId, unsub);
    } else {
      unsub();
    }
  };

  const handleCancelQueuedRun = async (runId: string, targetConvId = activeConvIdRef.current) => {
    if (!client || !runId) return;
    try {
      await client.cancelQueuedRun(runId);
      queuedUserMsgByRunRef.current.delete(runId);
      setQueuedRunsForConv(targetConvId, (prev) => prev.filter((q) => q.run_id !== runId));
      setRunStatusForConv(targetConvId, (cur) => ({
        ...cur,
        text: 'Queued task canceled',
      }));
    } catch (err: any) {
      setRunStatusForConv(targetConvId, (cur) => ({
        ...cur,
        text: `Cancel queue error: ${err?.message || 'Failed'}`,
      }));
    }
  };

  const handleSend = async (
    _ev?: unknown,
    overridePrompt?: string,
    overrideAttachments?: {
      name: string;
      size: number;
      kind: 'text' | 'image' | 'pdf' | 'binary';
      mime_type: string;
      content: string;
    }[],
  ) => {
    const sendingConvId = activeConvIdRef.current;
    const convAttachments =
      overrideAttachments !== undefined
        ? overrideAttachments
        : (attachmentsByConv[sendingConvId] ?? []);
    const rawDraft = typeof overridePrompt === 'string' ? overridePrompt : drafts.current[activeConvId] ?? '';
    if (
      !client ||
      (!rawDraft.trim() && convAttachments.length === 0) ||
      Boolean(inFlightCreateRunRef.current[sendingConvId])
    ) {
      return;
    }
    const trimmedDraft = rawDraft.trim();
    if (/^\/compare(?:\s+|$)/i.test(trimmedDraft)) {
      const arenaPrompt = trimmedDraft.replace(/^\/compare\s*/i, '').trim();
      if (!arenaPrompt) {
        setCurrentDraft('/compare ');
        setComparePrompt('');
        setView('compare');
        setRunStatusText('Enter a prompt after /compare or click Run Compare in the Arena');
        return;
      }
      setCurrentDraft('');
      setComparePrompt(arenaPrompt);
      setView('compare');
      void runCompareArena(arenaPrompt);
      return;
    }
    if (/^\/learn(?:\s+|$)/i.test(trimmedDraft)) {
      const rawRule = trimmedDraft.replace(/^\/learn\s*/i, '').trim();
      if (!rawRule) {
        setCurrentDraft('/learn ');
        setRunStatusText('Type a persistent rule after /learn to save to Memory Brain');
        return;
      }
      const globalMatch = /^global\s*:\s*([\s\S]+)$/i.exec(rawRule);
      const workspaceMatch = /^workspace\s*:\s*([\s\S]+)$/i.exec(rawRule);
      const useGlobal = Boolean(globalMatch) || (!workspaceMatch && !workspaceRoot);
      const ruleText = (globalMatch?.[1] || workspaceMatch?.[1] || rawRule).trim();
      if (!ruleText) {
        setCurrentDraft('/learn ');
        setRunStatusText('Type a persistent rule after /learn to save to Memory Brain');
        return;
      }
      const risks = scanContentForRisks(ruleText);
      if (risks.length > 0) {
        setRunStatusState('error');
        setRunStatusText(`Blocked saving secret to Memory Brain (${risks[0].label}).`);
        return;
      }
      try {
        await client.saveMemory({
          scope: useGlobal ? 'global' : 'workspace',
          workspace_root: !useGlobal && workspaceRoot ? workspaceRoot : undefined,
          key: ruleText.slice(0, 48),
          title: ruleText.slice(0, 48),
          value: ruleText,
          content: ruleText,
        });
        setCurrentDraft('');
        setRunStatusState('idle');
        setRunStatusText(`Saved rule to Memory Brain: "${ruleText.slice(0, 60)}"`);
      } catch (err: any) {
        setRunStatusState('error');
        setRunStatusText(`Memory save error: ${err?.message || 'Failed'}`);
      }
      return;
    }
    if (!isAndroidMobile && /^\/(?:computer|browser)(?:\s|$)/i.test(trimmedDraft)) {
      if (cloudMode || /^(?:\/\S+\s+)+\/cloud(?:\s|$)/i.test(trimmedDraft)) {
        setRunStatusState('error');
        setRunStatusText(t('composer.cloudDesktopConflict'));
        return;
      }
      const prompt = trimmedDraft.replace(/^\/(?:computer|browser)\s*/i, '');
      setCurrentDraft('');
      await handleOpenSkydiveApp(prompt);
      return;
    }
    if (selectedProviderId === 'gemini_studio' && !googleAuthStatus?.signed_in) {
      setRunStatusState('error');
      setRunStatusText('Sign in with Google before running Gemini 4 models.');
      setShowGoogleAuthModal(true);
      return;
    }

    const lowerTrim = trimmedDraft.toLowerCase();
    if (lowerTrim === '/cloud') {
      setCurrentDraft('');
      setCloudMode((v) => !v);
      setExecutionMode('execute');
      setRunStatusText(
        !cloudMode
          ? 'Cloud selected. Wait for the server to accept the task before disconnecting.'
          : 'Cloud Mode turned off — running locally',
      );
      window.setTimeout(() => composerInputRef.current?.focus(), 20);
      return;
    }
    if (lowerTrim === '/image') {
      setCurrentDraft('');
      setImageMode(true);
      setExecutionMode('execute');
      setRunStatusText('Image Mode active — describe the image you want to create');
      window.setTimeout(() => composerInputRef.current?.focus(), 20);
      return;
    }
    if (lowerTrim === '/full') {
      setCurrentDraft('');
      handleChangePermissionProfile('full_access');
      return;
    }
    if (lowerTrim === '/auto') {
      setCurrentDraft('');
      handleChangePermissionProfile('auto_approve');
      return;
    }
    if (lowerTrim === '/ask') {
      setCurrentDraft('');
      handleChangePermissionProfile('ask_every_time');
      return;
    }

    const parsed = parseComposerSlashModes(trimmedDraft, {
      executionMode,
      permissionProfile,
      goalMode,
      boostMode,
      teamworkMode,
      swarmMode,
      councilMode,
      nightshiftMode,
      browserMode,
      computerMode,
      imageMode,
      cloudMode,
      autoVerify,
    });

    if (parsed.cloudMode && (parsed.browserMode || parsed.computerMode)) {
      setRunStatusState('error');
      setRunStatusText(t('composer.cloudDesktopConflict'));
      return;
    }
    if (!isAndroidMobile && (parsed.browserMode || parsed.computerMode)) {
      setCurrentDraft('');
      await handleOpenSkydiveApp(parsed.cleanedPrompt);
      return;
    }
    const stickyCloudMode = cloudMode;
    if (parsed.matchedTokens.length > 0) {
      setExecutionMode(parsed.executionMode);
      if (parsed.permissionProfile !== permissionProfile) {
        handleChangePermissionProfile(parsed.permissionProfile);
      }
      setGoalMode(parsed.goalMode);
      setBoostMode(parsed.boostMode);
      setTeamworkMode(parsed.teamworkMode);
      setSwarmMode(parsed.swarmMode);
      setCouncilMode(parsed.councilMode);
      setNightshiftMode(parsed.nightshiftMode);
      setBrowserMode(parsed.browserMode);
      if (parsed.browserMode) {
        setBrowserDockOpen(true);
      }
      setComputerMode(parsed.computerMode);
      setImageMode(parsed.imageMode);
      setCloudMode(parsed.cloudMode);
      setAutoVerify(parsed.autoVerify);

      if (!parsed.cleanedPrompt && convAttachments.length === 0) {
        setCurrentDraft('');
        setRunStatusForConv(sendingConvId, (cur) => ({
          ...cur,
          text: `Activated ${parsed.matchedTokens.join(' ')}`,
        }));
        return;
      }
    }

    if (parsed.cloudMode && !googleAuthStatus?.signed_in) {
      setRunStatusState('error');
      setRunStatusText('Sign in with Google before running durable Cloud jobs.');
      setShowGoogleAuthModal(true);
      return;
    }

    const promptText =
      parsed.cleanedPrompt || 'Explain the attached image(s) and help me with them.';
    const isQueueSend = Boolean(activeRunIdByConvRef.current[sendingConvId]);

    if (typeof overridePrompt !== 'string') {
      setDraftByConv((prev) => ({ ...prev, [sendingConvId]: '' }));
    }
    const sentAtts = convAttachments.map((a) => ({
      name: a.name,
      size: a.size,
      kind: a.kind,
      mime_type: a.mime_type,
      content: a.content,
    }));
    if (overrideAttachments === undefined) {
      setCurrentAttachments([], sendingConvId);
    }

    const streamMsgId = `a_stream_${Date.now()}`;
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: promptText,
      attachments: sentAtts.map((a) => ({
        name: a.name,
        size: a.size,
        kind: a.kind === 'image' ? 'image' : 'file',
        mime_type: a.mime_type,
        preview_url: a.kind === 'image' ? a.content : undefined,
      })),
    };
    const isDirectModel = selectedBotId === 'direct_model';
    const activeBotObj = isDirectModel
      ? null
      : bots.find((b) => b.id === selectedBotId) || bots[0];
    const placeholderAssistant: ChatMessage = {
      id: streamMsgId,
      role: 'assistant',
      content: '',
      reasoning_summary: '',
      streaming: true,
      bot_id: isDirectModel ? 'direct_model' : activeBotObj?.id || selectedBotId,
      bot_name: isDirectModel
        ? formatModelDisplayName(selectedModelId, activeModelMeta)
        : activeBotObj?.name || 'Gemini',
      worker_reports: [],
      citations: [],
      generated_images: [],
    };

    const immediateTitle = promptText.replace(/\s+/g, ' ').trim().slice(0, 40) || 'New Chat';
    const optimisticConv = {
      id: sendingConvId,
      title: immediateTitle,
      bot_id: selectedBotId,
      workspace_root: workspaceRoot,
      provider_id: selectedProviderId,
      model_id: selectedModelId,
      message_count: 2,
      updated_at: new Date().toISOString(),
    };
    unpersistedConvsRef.current.set(sendingConvId, optimisticConv);
    pendingSendConvIdsRef.current.add(sendingConvId);

    if (!isQueueSend) {
      setMessagesForConv(sendingConvId, (prev) => [...prev, userMsg, placeholderAssistant]);
      setConversations((prev) => {
        const existing = prev.find((c) => c.id === sendingConvId);
        if (!existing) {
          return [optimisticConv, ...prev];
        }
        const updated = {
          ...existing,
          title:
            String(existing.title || '').trim().toLowerCase() === 'new chat'
              ? immediateTitle
              : existing.title,
          message_count: Number(existing.message_count ?? 0) + 2,
          updated_at: optimisticConv.updated_at,
        };
        return [updated, ...prev.filter((c) => c.id !== sendingConvId)];
      });
      setEventsForConv(sendingConvId, []);
      setPlansForConv(sendingConvId, []);
      setLiveFocusByConv((prev) => ({ ...prev, [sendingConvId]: null }));
      setSubagentsForConv(sendingConvId, []);
      setTeamMailboxForConv(sendingConvId, []);
      setVerdictsForConv(sendingConvId, null);
      setImageJobsForConv(sendingConvId, {});
      shouldAutoScrollRef.current = true;
      setShowJumpToBottom(false);
      setPendingApprovalForConv(sendingConvId, null);
      setPendingHandoverForConv(sendingConvId, null);
      setPendingChoiceForConv(sendingConvId, null);
      const cloudModeLabels = [
        parsed.goalMode && 'Goal',
        parsed.boostMode && 'Boost',
        parsed.teamworkMode && 'Teamwork',
        parsed.swarmMode && 'Swarm',
        parsed.councilMode && 'Council',
      ]
        .filter(Boolean)
        .join(' + ');
      setRunStatusForConv(sendingConvId, {
        state: 'running',
        text: parsed.cloudMode
          ? cloudModeLabels
            ? `Starting persistent Cloud run (${cloudModeLabels})...`
            : 'Starting persistent Cloud run...'
          : parsed.imageMode
            ? 'Generating image with Nano Banana...'
            : parsed.goalMode
              ? 'Goal Mode started...'
              : 'Sending request...',
      });
    } else {
      setRunStatusForConv(sendingConvId, (cur) => ({
        ...cur,
        text: 'Queueing follow-up task...',
      }));
    }

    const pref = modelPrefs[selectedModelId];
    const wsRootSnapshot = workspaceRoot;
    const sendSeq = convSelectionSeqRef.current;
    setSendingConvIdState(sendingConvId);

    const createRunPromise = (async () => {
      try {
        const res = await client.req<{
          run_id: string;
          status?: string;
          queued?: boolean;
          queue_position?: number;
          conversation_id?: string;
          conversation?: any;
          user_message?: ChatMessage;
        }>('/api/runs', {
          method: 'POST',
          body: JSON.stringify({
            conversation_id: sendingConvId,
            workspace_root: wsRootSnapshot,
            bot_id: selectedBotId,
            execution_mode: parsed.executionMode,
            permission_profile: parsed.permissionProfile,
            provider_id: selectedProviderId,
            model_id: selectedModelId,
            user_prompt: promptText,
            attachments: sentAtts,
            async_mode: true,
            idempotency_key: `idem_${sendingConvId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            temperature: pref?.temperature ?? null,
            max_tokens: pref?.max_tokens ?? getDefaultMaxOutputForModel(selectedModelId, activeModelMeta),
            reasoning_effort:
              supportedEfforts.length > 0
                ? supportedEfforts.includes(reasoningEffort)
                  ? reasoningEffort
                  : getDefaultReasoningEffortForModel(selectedModelId, activeModelMeta)
                : null,
            goal_mode: parsed.goalMode,
            boost_mode: parsed.boostMode,
            teamwork_mode: parsed.teamworkMode,
            swarm_mode: parsed.swarmMode,
            council_mode: parsed.councilMode,
            nightshift_mode: parsed.nightshiftMode,
            browser_mode: parsed.browserMode,
            computer_mode: parsed.computerMode,
            image_mode: Boolean(parsed.imageMode),
            cloud_mode: Boolean(parsed.cloudMode),
            browser_profile_id: selectedBrowserProfileId || null,
            auto_verify: parsed.autoVerify,
            queue_if_busy: true,
            isolate_worktree: Boolean(isolateWorktreeByConv[sendingConvId]),
            worktree_path:
              worktrees.find((w) => w.conversation_id === sendingConvId)?.worktree_path || undefined,
          }),
        });

        const resolvedConvId = res.conversation_id || sendingConvId;
        pendingSendConvIdsRef.current.delete(sendingConvId);
        if (parsed.imageMode) {
          setImageMode(false);
        }
        if (parsed.cloudMode && !stickyCloudMode) {
          setCloudMode(false);
        }
        if (parsed.cloudMode) {
          void refreshCloudRuns(client);
        }

        if (res.conversation) {
          unpersistedConvsRef.current.set(resolvedConvId, res.conversation);
          setConversations((prev) => {
            const filtered = prev.filter((c) => c.id !== sendingConvId && c.id !== resolvedConvId);
            return [res.conversation, ...filtered];
          });
        }
        // Attach stream immediately before awaiting conversation list refresh so early deltas never drop.
        if (!res.queued && String(res.status || '').toLowerCase() !== 'queued' && res.run_id) {
          attachRunStream(client, res.run_id, resolvedConvId, streamMsgId, 0, wsRootSnapshot, 0);
        }
        await refreshConversations(client);

        const persistedUserMsg: ChatMessage = res.user_message?.id
          ? res.user_message
          : userMsg;

        if (res.queued || String(res.status || '').toLowerCase() === 'queued') {
          if (!isQueueSend) {
            const cleanMsgs = (prev: ChatMessage[]) =>
              prev.filter((m) => m.id !== streamMsgId && m.id !== userMsg.id);
            setMessagesForConv(sendingConvId, cleanMsgs);
            if (resolvedConvId !== sendingConvId) {
              setMessagesForConv(resolvedConvId, cleanMsgs);
            }
          }
          queuedUserMsgByRunRef.current.set(res.run_id, persistedUserMsg);
          setQueuedRunsForConv(resolvedConvId, (prev) => {
            if (prev.some((q) => q.run_id === res.run_id)) return prev;
            return [
              ...prev,
              {
                run_id: res.run_id,
                conversation_id: resolvedConvId,
                bot_id: selectedBotId,
                goal: promptText,
                position: res.queue_position ?? prev.length + 1,
                queued_at: new Date().toISOString(),
                status: 'queued',
              },
            ];
          });
          setRunStatusForConv(resolvedConvId, (cur) => ({
            ...cur,
            text: `Queued task (#${res.queue_position ?? 1}) behind active run`,
          }));
          if (!activeRunIdByConvRef.current[resolvedConvId]) {
            const runsRes = await client.listConversationRuns(resolvedConvId).catch(() => ({ runs: [] as any[] }));
            const activeServerRun = (runsRes.runs || []).find((r: any) =>
              ['running', 'waiting', 'waiting_approval', 'waiting_handover', 'waiting_choice', 'retrying'].includes(
                String(r.status || '').toLowerCase(),
              ),
            );
            if (activeServerRun?.id) {
              setActiveRunIdForConv(resolvedConvId, activeServerRun.id);
              attachRunStream(
                client,
                activeServerRun.id,
                resolvedConvId,
                `a_stream_${resolvedConvId}_${activeServerRun.id}`,
                0,
                wsRootSnapshot,
                0,
              );
            }
          }
          return;
        }

        if (isQueueSend) {
          // Active run finished while POST was in flight, so backend started this one right away
          setMessagesForConv(resolvedConvId, (prev) => [
            ...prev,
            persistedUserMsg,
            placeholderAssistant,
          ]);
        } else if (res.user_message?.id) {
          setMessagesForConv(sendingConvId, (prev) =>
            prev.map((m) => (m.id === userMsg.id ? { ...m, id: res.user_message!.id } : m)),
          );
        }

        if (resolvedConvId !== sendingConvId) {
          unpersistedConvsRef.current.delete(sendingConvId);
          setDraftByConv((prev) => {
            if (!(sendingConvId in prev)) return prev;
            const next = { ...prev };
            if (!next[resolvedConvId]) next[resolvedConvId] = next[sendingConvId];
            delete next[sendingConvId];
            return next;
          });
          setAttachmentsByConv((prev) => {
            if (!(sendingConvId in prev)) return prev;
            const next = { ...prev };
            if (!next[resolvedConvId]?.length) next[resolvedConvId] = next[sendingConvId];
            delete next[sendingConvId];
            return next;
          });
          setMessagesByConv((prev) => {
            if (!(sendingConvId in prev)) return prev;
            const next = { ...prev };
            next[resolvedConvId] = next[sendingConvId];
            delete next[sendingConvId];
            messagesByConvRef.current = next;
            return next;
          });
          if (activeConvIdRef.current === sendingConvId) {
            activeConvIdRef.current = resolvedConvId;
            setActiveConvId(resolvedConvId);
          }
        }

        if (finishedRunIdsRef.current.has(res.run_id)) return;
        setActiveRunIdForConv(resolvedConvId, res.run_id);
        setLastRunIdForConv(resolvedConvId, res.run_id);
        if (!sseRunIdByConvRef.current.has(resolvedConvId) || sseRunIdByConvRef.current.get(resolvedConvId) !== res.run_id) {
          attachRunStream(client, res.run_id, resolvedConvId, streamMsgId, 0, wsRootSnapshot, 0);
        }

        if (convSelectionSeqRef.current !== sendSeq || activeConvIdRef.current !== resolvedConvId) {
          backgroundRunsRef.current.set(resolvedConvId, {
            runId: res.run_id,
            convId: resolvedConvId,
            title: res.conversation?.title || immediateTitle,
            status: 'running',
          });
          setConvBadgeMap((prev) => ({ ...prev, [resolvedConvId]: 'running' }));
        }
      } catch (err: any) {
        pendingSendConvIdsRef.current.delete(sendingConvId);
        unpersistedConvsRef.current.delete(sendingConvId);
        if (!isQueueSend) {
          setMessagesForConv(sendingConvId, (prev) => prev.filter((m) => m.id !== streamMsgId));
          setRunStatusForConv(sendingConvId, {
            state: 'error',
            text: `Error: ${err.message}`,
          });
          setActiveRunIdForConv(sendingConvId, null);
        } else {
          setRunStatusForConv(sendingConvId, (cur) => ({
            ...cur,
            text: `Queue error: ${err.message}`,
          }));
        }
        void refreshConversations(client);
      } finally {
        delete inFlightCreateRunRef.current[sendingConvId];
        setSendingConvIdState((curr) => (curr === sendingConvId ? null : curr));
      }
    })();

    inFlightCreateRunRef.current[sendingConvId] = createRunPromise;
    await createRunPromise;
  };
  handleSendRef.current = handleSend;

  const handleStop = async () => {
    const convId = activeConvIdRef.current;
    const stoppingRunId = activeRunIdByConvRef.current[convId] || activeRunId;
    if (!client || !stoppingRunId) return;
    try {
      await client.req(`/api/runs/${stoppingRunId}/cancel`, { method: 'POST' });
    } catch {
      if (!finishedRunIdsRef.current.has(stoppingRunId)) {
        setRunStatusForConv(convId, (cur) => ({ ...cur, text: 'Stop not confirmed. Reconnecting to check task status…' }));
        void triggerCloudSync(client, true);
      }
      return;
    }
    if (finishedRunIdsRef.current.has(stoppingRunId)) return;
    cloudLinkedRunIdsRef.current.delete(stoppingRunId);
    setImageJobsForConv(convId, (prev) => {
      const next: Record<string, ActiveImageGenerationJob> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (v.status === 'failed') next[k] = v;
      }
      return next;
    });
    setMessagesForConv(convId, (prev) =>
      prev
        .map((m) => (m.streaming ? { ...m, streaming: false } : m))
        .filter(
          (m) =>
            m.role !== 'assistant' ||
            Boolean(
              m.content.trim() ||
                m.reasoning_summary?.trim() ||
                m.worker_reports?.length ||
                m.citations?.length ||
                m.generated_images?.length ||
                m.folder_tree,
            ),
        ),
    );
    handleTerminalRunOutcome(client, stoppingRunId, convId, 'canceled', workspaceRoot, 'Canceled');
  };

  const handleSteer = async () => {
    const convId = activeConvIdRef.current;
    const steeringRunId = activeRunIdByConvRef.current[convId] || activeRunId;
    const note = (drafts.current[convId] ?? currentDraft ?? '').trim();
    if (!client || !steeringRunId || !note) return;
    try {
      await client.steerRun(steeringRunId, note);
      setDraftByConv((prev) => ({ ...prev, [convId]: '' }));
      setRunStatusForConv(convId, (cur) => ({
        ...cur,
        state: 'running',
        text: 'Steering note queued for next agent step',
      }));
    } catch (err: any) {
      setRunStatusForConv(convId, (cur) => ({
        ...cur,
        text: `Steer error: ${err?.message || 'Run not active'}`,
      }));
    }
  };

  const handleApprovalDecision = async (approve: boolean, decisionScope?: ApprovalDecisionScope) => {
    const convId = activeConvIdRef.current;
    const current = pendingApprovalByConvRef.current[convId] || pendingApproval;
    if (!client || !current) return;
    setPendingApprovalForConv(convId, null);
    setRunStatusForConv(convId, {
      state: 'running',
      text: approve ? 'Approved — executing...' : 'Rejected — notified agent...',
    });
    try {
      const res = await client.decideApproval(current.id, {
        approve,
        approval_hash: current.approval_hash,
        workspace_root: current.workspace_root,
        ...(decisionScope ? { decision_scope: decisionScope } : {}),
      });
      if (!res.resumed_loop) {
        setMessagesForConv(convId, (prev) => [
          ...prev,
          {
            id: `appr_${Date.now()}`,
            role: 'assistant',
            content: approve
              ? `Approved and executed:\n\`\`\`\n${res.execution_output || 'Completed'}\n\`\`\``
              : 'Rejected by user. No files were modified on disk.',
          },
        ]);
        handleTerminalRunOutcome(
          client,
          current.run_id || activeRunIdByConvRef.current[convId] || '',
          convId,
          approve ? 'completed' : 'canceled',
          current.workspace_root || workspaceRootRef.current || null,
          approve ? 'Approved and executed' : 'Rejected by user',
        );
      }
    } catch (err: any) {
      setPendingApprovalForConv(convId, current);
      setRunStatusForConv(convId, { state: 'error', text: err.message });
    }
  };

  const handleUserChoiceSubmit = async (payload: SubmitUserChoicePayload) => {
    const convId = activeConvIdRef.current;
    const current = pendingChoiceByConvRef.current[convId] || pendingChoice;
    const targetRunId = current?.run_id || activeRunIdByConvRef.current[convId];
    if (!client || !targetRunId) return;
    setChoiceBusy(true);
    try {
      await client.submitUserChoice(targetRunId, payload);
      setPendingChoiceForConv(convId, null);
      setRunStatusForConv(convId, {
        state: 'running',
        text: 'Choice submitted — continuing...',
      });
    } catch (err: any) {
      setRunStatusForConv(convId, { state: 'error', text: err.message });
    } finally {
      setChoiceBusy(false);
    }
  };

  const handleReviewWorkspaceArtifact = async (
    artifactId: string,
    decision: 'approve' | 'request_changes',
    note?: string,
  ) => {
    const convId = activeConvIdRef.current;
    if (!client) return;
    setArtifactBusy(true);
    try {
      const res = await client.reviewWorkspaceArtifact(artifactId, decision, note);
      setWorkspaceArtifactsByConv((prev) => {
        const list = prev[convId] ?? [];
        return {
          ...prev,
          [convId]: list.map((a) => (a.id === res.artifact.id ? res.artifact : a)),
        };
      });
      setRunStatusForConv(convId, {
        state: 'running',
        text: decision === 'approve' ? 'Artifact approved — continuing...' : 'Requested changes on artifact...',
      });
    } catch (err: any) {
      setRunStatusForConv(convId, { state: 'error', text: err?.message || 'Artifact review failed' });
    } finally {
      setArtifactBusy(false);
    }
  };

  const resetRunModeToggles = () => {
    setExecutionMode('execute');
    setGoalMode(false);
    setBoostMode(false);
    setTeamworkMode(false);
    setSwarmMode(false);
    setCouncilMode(false);
    setNightshiftMode(false);
    setBrowserMode(false);
    setComputerMode(false);
    setImageMode(false);
    setCloudMode(false);
    setAutoVerify(false);
  };

  const moveActiveRunToBackground = (convId: string) => {
    const runningId = activeRunIdByConvRef.current[convId];
    if (!runningId || !convId) return;
    const convObj = conversationsRef.current.find((c) => c.id === convId);
    const title = convObj?.title || 'Background Task';
    const nextStatus = resolveBackgroundRunStatus({
      hasPendingHandover: Boolean(pendingHandoverByConvRef.current[convId]),
      hasPendingChoice: Boolean(pendingChoiceByConvRef.current[convId]),
      hasPendingApproval: Boolean(pendingApprovalByConvRef.current[convId]),
    });
    backgroundRunsRef.current.set(convId, {
      runId: runningId,
      convId,
      title,
      status: nextStatus,
    });
    setConvBadgeMap((prev) => ({
      ...prev,
      [convId]: nextStatus,
    }));
  };

  const handleNewChat = async () => {
    if (!client || newChatInFlightRef.current) return;
    closeSidebarOnMobile();
    convSelectionSeqRef.current += 1;
    const prevConvId = activeConvIdRef.current;
    moveActiveRunToBackground(prevConvId);
    speakReqIdRef.current += 1;
    stopActiveAudio();
    setSpeakingMessageId(null);
    const prevMsgs = messagesByConvRef.current[prevConvId] ?? [];
    const hadActiveRun = Boolean(activeRunIdByConvRef.current[prevConvId]);
    const hasUnpersistedMessages =
      prevMsgs.length > 0 ||
      hadActiveRun ||
      pendingSendConvIdsRef.current.has(prevConvId) ||
      unpersistedConvsRef.current.has(prevConvId);

    resetRunModeToggles();
    setSelectedBotId('direct_model');
    setSpeakingError(null);
    setActiveCodeFile(null);
    setAiHighlightRange(null);
    setView('chat');

    // Avoid duplicating empty "New Chat" entries if current chat or another unarchived chat is already empty
    const currentConv = conversations.find((c) => c.id === prevConvId);
    if (
      !hasUnpersistedMessages &&
      currentConv &&
      !currentConv.archived_at &&
      String(currentConv.title || '').trim().toLowerCase() === 'new chat' &&
      Number(currentConv.message_count ?? 0) === 0
    ) {
      void refreshConversations(client);
      return;
    }

    const existingEmpty = !hasUnpersistedMessages
      ? conversations.find(
          (c) =>
            c.id !== prevConvId &&
            !c.archived_at &&
            !pendingSendConvIdsRef.current.has(c.id) &&
            !unpersistedConvsRef.current.has(c.id) &&
            String(c.title || '').trim().toLowerCase() === 'new chat' &&
            Number(c.message_count ?? 1) === 0,
        )
      : undefined;
    if (existingEmpty) {
      activeConvIdRef.current = existingEmpty.id;
      setActiveConvId(existingEmpty.id);
      setMessagesForConv(existingEmpty.id, (prev) => prev);
      void refreshConversations(client);
      return;
    }

    newChatInFlightRef.current = true;
    try {
      const pendingCreate = inFlightCreateRunRef.current[prevConvId];
      if (pendingCreate) {
        await Promise.race([pendingCreate.catch(() => {}), new Promise((r) => setTimeout(r, 250))]);
      }

      const conv = await client.req<{ id: string; reused?: boolean; workspace_root?: string | null }>(
        '/api/conversations',
        {
          method: 'POST',
          body: JSON.stringify({
            title: 'New Chat',
            bot_id: selectedBotId,
            workspace_root: workspaceRoot,
            provider_id: selectedProviderId,
            model_id: selectedModelId,
          }),
        },
      );
      activeConvIdRef.current = conv.id;
      setActiveConvId(conv.id);
      setMessagesForConv(conv.id, []);
      if (!conv.reused) {
        setCurrentAttachments([], conv.id);
        setDraftByConv((prev) => ({ ...prev, [conv.id]: '' }));
      }
      setConversations((prev) => {
        const withoutDup = prev.filter((c) => c.id !== conv.id);
        return [
          {
            id: conv.id,
            title: 'New Chat',
            bot_id: selectedBotId,
            workspace_root: conv.workspace_root ?? workspaceRoot,
            provider_id: selectedProviderId,
            model_id: selectedModelId,
            message_count: 0,
          },
          ...withoutDup,
        ];
      });
      await refreshConversations(client);
    } finally {
      newChatInFlightRef.current = false;
    }
  };

  const handleSelectConversation = async (c: any) => {
    closeSidebarOnMobile();
    const selectSeq = ++convSelectionSeqRef.current;
    const prevConvId = activeConvIdRef.current;
    if (prevConvId && prevConvId !== c.id) {
      moveActiveRunToBackground(prevConvId);
    }
    backgroundRunsRef.current.delete(c.id);
    setConvBadgeMap((prev) => {
      if (!(c.id in prev)) return prev;
      const copy = { ...prev };
      delete copy[c.id];
      return copy;
    });
    setBgNotifications((prev) => prev.filter((n) => n.convId !== c.id));

    speakReqIdRef.current += 1;
    stopActiveAudio();
    setSpeakingMessageId(null);
    activeConvIdRef.current = c.id;
    setActiveConvId(c.id);
    setView('chat');
    resetRunModeToggles();
    setSpeakingError(null);
    setFeedbackNoteMsgId(null);
    setFeedbackNoteDraft('');
    client?.listConversationFeedback(c.id).then((res) => {
      if (res?.feedback) setMessageFeedback(res.feedback);
    }).catch(() => {});
    const nextWs = c.workspace_root || workspaceRoot || null;
    setWorkspaceRoot(nextWs);
    setActiveCodeFile(null);
    setAiHighlightRange(null);
    if (c.provider_id) setSelectedProviderId(c.provider_id);
    if (c.model_id) setSelectedModelId(c.model_id);
    if (c.bot_id) setSelectedBotId(c.bot_id);
    if (c.provider_id && models.length > 0) {
      const provPool = models.filter((m) => m.provider_id === c.provider_id);
      if (provPool.length > 0) {
        const fastMock = provPool.find((m) => m.id === 'mock-fast');
        const thoroughMock = provPool.find((m) => m.id === 'mock-thorough');
        const mA =
          fastMock ||
          (c.model_id ? provPool.find((m) => m.id === c.model_id) : undefined) ||
          provPool[0];
        const mB =
          (thoroughMock && thoroughMock.id !== mA.id ? thoroughMock : undefined) ||
          provPool.find((m) => m.id !== mA.id) ||
          models.find((m) => m.id !== mA.id || m.provider_id !== mA.provider_id) ||
          mA;
        setCompareCandidateA({
          provider_id: mA.provider_id,
          model_id: mA.id,
          reasoning_effort: 'low',
        });
        setCompareCandidateB({
          provider_id: mB.provider_id,
          model_id: mB.id,
          reasoning_effort: 'high',
        });
      }
    }

    if (client) {
      const pendingCreate = inFlightCreateRunRef.current[c.id];
      if (pendingCreate) {
        await Promise.race([pendingCreate.catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
        if (convSelectionSeqRef.current !== selectSeq || activeConvIdRef.current !== c.id) return;
      }

      const liveRunId = activeRunIdByConvRef.current[c.id];
      const hasLiveBgStream = Boolean(liveRunId && sseUnsubsByConvRef.current.has(c.id));
      if (hasLiveBgStream && liveRunId) {
        const policyVersion = policySequence.current;
      const liveSnap = await client.getRun(liveRunId).catch(() => null);
        if (convSelectionSeqRef.current !== selectSeq || activeConvIdRef.current !== c.id) return;
        if (policyVersion === policySequence.current && activeRunIdByConvRef.current[c.id] === liveRunId) adoptRunPolicy(liveSnap?.run);
      const liveSt = String(liveSnap?.run?.status || '').toLowerCase();
        if (liveSt === 'completed' || liveSt === 'failed' || liveSt === 'canceled') {
          closeStreamForConv(c.id);
          backgroundRunsRef.current.delete(c.id);
          setActiveRunIdForConv(c.id, null);
          setPendingApprovalForConv(c.id, null);
          setPendingHandoverForConv(c.id, null);
          setPendingChoiceForConv(c.id, null);
          setRunStatusForConv(c.id, {
            state: liveSt === 'failed' ? 'error' : 'idle',
            text:
              liveSt === 'completed'
                ? 'Task completed'
                : liveSt === 'failed'
                  ? sanitizeDisplayError(liveSnap?.run?.error_message || '') || 'Task failed'
                  : 'Task stopped',
          });
        } else {
          if (liveSt === 'waiting' || liveSt === 'waiting_approval') {
            const snapAppr = liveSnap?.pending_approval || liveSnap?.run?.pending_approval || null;
            if (snapAppr) setPendingApprovalForConv(c.id, snapAppr);
            setRunStatusForConv(c.id, { state: 'waiting', text: 'Waiting for approval...' });
          } else if (liveSt === 'waiting_choice') {
            const snapChoice =
              (liveSnap as any)?.pending_choice || (liveSnap?.run as any)?.pending_choice || null;
            if (snapChoice) setPendingChoiceForConv(c.id, snapChoice);
            setRunStatusForConv(c.id, {
              state: 'waiting_choice',
              text: snapChoice?.title || 'Waiting for your choice',
            });
          } else if (liveSt === 'waiting_handover') {
            const snapHo =
              (liveSnap as any)?.pending_handover ||
              (liveSnap?.run as any)?.pending_handover || {
                run_id: liveRunId,
                url: liveSnap?.run?.handover_url ? String(liveSnap.run.handover_url) : undefined,
                reason: 'Browser handover waiting for login / CAPTCHA / 2FA completion',
              };
            setPendingHandoverForConv(c.id, snapHo);
            setRunStatusForConv(c.id, {
              state: 'waiting_handover',
              text: snapHo.reason || 'Waiting for browser handover',
            });
            setBrowserDockOpen(true);
          }
          const qRes = await client.getRunQueue(c.id).catch(() => ({ queue: [] as QueuedRunInfo[] }));
          if (convSelectionSeqRef.current !== selectSeq || activeConvIdRef.current !== c.id) return;
          if (Array.isArray(qRes?.queue)) {
            setQueuedRunsForConv(c.id, qRes.queue);
          }
          const curFiles = changedFilesByConvRef.current[c.id] || {};
          const curFileKeys = Object.keys(curFiles);
          if (curFileKeys.length > 0) {
            setActiveCodeFile(curFileKeys[curFileKeys.length - 1]);
          }
          if (nextWs) {
            await refreshWorkspaceTree(client, nextWs);
          }
          return;
        }
      }

      const [msgRes, runsRes, qRes] = await Promise.all([
        client.req<{ messages: ChatMessage[] }>(`/api/conversations/${c.id}/messages`).catch(() => ({ messages: [] as ChatMessage[] })),
        client.listConversationRuns(c.id).catch(() => ({ runs: [] as any[] })),
        client.getRunQueue(c.id).catch(() => ({ queue: [] as QueuedRunInfo[] })),
      ]);
      if (convSelectionSeqRef.current !== selectSeq || activeConvIdRef.current !== c.id) return;

      if (Array.isArray(qRes?.queue)) {
        setQueuedRunsForConv(c.id, qRes.queue);
      }

      const loadedMessages = msgRes.messages || [];
      const allRuns = Array.isArray(runsRes.runs) ? runsRes.runs : [];
      const sortedRuns = [...allRuns].sort((a, b) =>
        String(b.started_at || '').localeCompare(String(a.started_at || '')),
      );
      if (sortedRuns[0]?.id) {
        setLastRunIdForConv(c.id, sortedRuns[0].id);
      }

      const activeCloudForConv = cloudRunsListRef.current.find(
        (r) =>
          r.conversation_id === c.id &&
          (r.status === 'running' || r.status === 'reconnecting'),
      );
      const runningRun =
        allRuns.find((r: any) => {
          const st = String(r.status || '').toLowerCase();
          const cst = String(r.cloud_status || '').toLowerCase();
          return (
            ['running', 'waiting', 'waiting_approval', 'waiting_handover', 'waiting_choice', 'retrying'].includes(st) ||
            cst === 'running' ||
            cst === 'reconnecting' ||
            (activeCloudForConv && r.id === activeCloudForConv.local_run_id)
          );
        }) ||
        allRuns.find((r: any) => String(r.status || '').toLowerCase() === 'queued');

      const lastLoadedMsg = loadedMessages[loadedMessages.length - 1];
      if (runningRun) {
        const isCloudActive =
          String(runningRun.cloud_status || '').toLowerCase() === 'running' ||
          String(runningRun.cloud_status || '').toLowerCase() === 'reconnecting' ||
          Boolean(activeCloudForConv && activeCloudForConv.local_run_id === runningRun.id);
        const [runSnap, evSnap] = await Promise.all([
          client.getRun(runningRun.id).catch(() => null),
          client.getRunEventsSnapshot(runningRun.id).catch(() => null),
        ]);
        if (convSelectionSeqRef.current !== selectSeq || activeConvIdRef.current !== c.id) return;

        if (Array.isArray(evSnap?.events) && evSnap.events.length > 0) {
          setEventsForConv(c.id, evSnap.events.slice(-250));
        }
        const runObj = runSnap?.run || runningRun;
        if (runSnap?.run && !policyRequest) adoptRunPolicy(runSnap.run);
        const runSt = isCloudActive
          ? 'running'
          : String(runObj?.status || runningRun.status || '').toLowerCase();
        const snapApproval =
          runSnap?.pending_approval ||
          runObj?.pending_approval ||
          runningRun?.pending_approval ||
          null;
        if (snapApproval && (runSt === 'waiting' || runSt === 'waiting_approval')) {
          setPendingApprovalForConv(c.id, snapApproval);
        }
        const snapChoice =
          (runSnap as any)?.pending_choice ||
          (runObj as any)?.pending_choice ||
          (runningRun as any)?.pending_choice ||
          null;
        if (snapChoice && runSt === 'waiting_choice') {
          setPendingChoiceForConv(c.id, snapChoice);
        }

        const { reuseTrailingAssistant, replayCutoffSeq } = computeReplayCutoffSeq({
          lastLoadedMsg,
          runObj,
          knownSeq: lastSeqByRunRef.current.get(runningRun.id) ?? 0,
        });
        const streamMsgId = reuseTrailingAssistant
          ? lastLoadedMsg!.id
          : `a_stream_${c.id}_${runningRun.id}`;
        const effectiveBotId = runningRun.bot_id || selectedBotId;
        const isDirectRun = effectiveBotId === 'direct_model';
        const activeBotObj = isDirectRun
          ? null
          : bots.find((b) => b.id === effectiveBotId) || bots[0];
        const hydratedPartial = evSnap?.accumulated_text || String(runObj?.partial_response || '');
        const hydratedReasoning = evSnap?.accumulated_reasoning || '';
        const hasStreamingAlready = loadedMessages.some((m) => m.id === streamMsgId);
        const withPlaceholder: ChatMessage[] =
          reuseTrailingAssistant || hasStreamingAlready
            ? loadedMessages.map((m) =>
                m.id === streamMsgId
                  ? {
                      ...m,
                      content: hydratedPartial.length > m.content.length ? hydratedPartial : m.content,
                      reasoning_summary:
                        hydratedReasoning.length > (m.reasoning_summary?.length ?? 0)
                          ? hydratedReasoning
                          : m.reasoning_summary,
                      streaming: true,
                    }
                  : m,
              )
            : [
                ...loadedMessages,
                {
                  id: streamMsgId,
                  role: 'assistant',
                  content: hydratedPartial,
                  reasoning_summary: hydratedReasoning,
                  streaming: true,
                  bot_id: isDirectRun ? 'direct_model' : activeBotObj?.id || selectedBotId,
                  bot_name: isDirectRun
                    ? formatModelDisplayName(runningRun.model_id || selectedModelId, activeModelMeta)
                    : activeBotObj?.name || 'Gemini',
                  worker_reports: [],
                  citations: [],
                },
              ];
        setMessagesForConv(c.id, withPlaceholder);
        setActiveRunIdForConv(c.id, runningRun.id);

        if (runSt === 'waiting_handover') {
          const snapHandover = (runSnap as any)?.pending_handover || (runObj as any)?.pending_handover;
          const handover: PendingBrowserHandover = snapHandover || {
            run_id: runningRun.id,
            url: runObj?.handover_url ? String(runObj.handover_url) : undefined,
            reason: 'Browser handover waiting for login / CAPTCHA / 2FA completion',
          };
          if (runObj?.browser_profile_id) {
            setSelectedBrowserProfileId(String(runObj.browser_profile_id));
          }
          setPendingHandoverForConv(c.id, handover);
          setRunStatusForConv(c.id, {
            state: 'waiting_handover',
            text: handover.reason || 'Waiting for browser handover',
          });
          setBrowserDockOpen(true);
        } else if (runSt === 'waiting_choice') {
          setRunStatusForConv(c.id, {
            state: 'waiting_choice',
            text: snapChoice?.title || 'Waiting for your choice...',
          });
        } else if (runSt === 'waiting' || runSt === 'waiting_approval') {
          setRunStatusForConv(c.id, { state: 'waiting', text: 'Waiting for approval...' });
        } else if (runSt === 'queued') {
          setRunStatusForConv(c.id, { state: 'queued', text: 'Queued behind active run...' });
        } else {
          setRunStatusForConv(c.id, {
            state: 'running',
            text: isCloudActive
              ? 'Running persistently in Cloud — synced live activity'
              : 'Reattached to running task...',
          });
        }

        const startAfterSeq = isCloudActive
          ? Math.max(0, Number(evSnap?.max_local_seq || 0))
          : 0;
        const effectiveReplayCutoff = isCloudActive ? 0 : replayCutoffSeq;
        attachRunStream(
          client,
          runningRun.id,
          c.id,
          streamMsgId,
          startAfterSeq,
          nextWs,
          effectiveReplayCutoff,
        );
      } else {
        if (
          pendingSendConvIdsRef.current.has(c.id) ||
          Boolean(inFlightCreateRunRef.current[c.id]) ||
          Boolean(activeRunIdByConvRef.current[c.id])
        ) {
          return;
        }
        setActiveRunIdForConv(c.id, null);
        setPendingApprovalForConv(c.id, null);
        setPendingHandoverForConv(c.id, null);
        setPendingChoiceForConv(c.id, null);
        if (sortedRuns[0]?.id) {
          const evSnap = await client.getRunEventsSnapshot(sortedRuns[0].id).catch(() => null);
          if (convSelectionSeqRef.current !== selectSeq || activeConvIdRef.current !== c.id) return;
          if (Array.isArray(evSnap?.events) && evSnap.events.length > 0) {
            setEventsForConv(c.id, evSnap.events.slice(-250));
          }
          const latestRun = sortedRuns[0];
          const latestSt = String(latestRun.status || '').toLowerCase();
          if (latestSt === 'failed' || (evSnap?.status && evSnap.status === 'failed')) {
            setRunStatusForConv(c.id, {
              state: 'error',
              text:
                sanitizeDisplayError(evSnap?.error_message || latestRun.error_message || '') ||
                'Task failed',
            });
          } else {
            setRunStatusForConv(c.id, { state: 'idle', text: '' });
          }
        } else {
          setRunStatusForConv(c.id, { state: 'idle', text: '' });
        }
        setMessagesForConv(c.id, loadedMessages);
      }
      const filmTargetRunId = runningRun?.id || sortedRuns[0]?.id;
      if (filmTargetRunId) {
        void client
          .getRunFilmstrip(filmTargetRunId)
          .then((res) => {
            if (Array.isArray(res?.frames) && res.frames.length > 0) {
              setFilmstripForConv(c.id, res.frames);
            }
          })
          .catch(() => {});
      }
      if (nextWs) {
        await refreshWorkspaceTree(client, nextWs);
      }
    }
  };
  selectConversationRef.current = handleSelectConversation;

  const handleArchiveConversation = async (conv: any, archive: boolean) => {
    if (!client) return;
    await client.archiveConversation(conv.id, archive);
    const nextStamp = archive ? new Date().toISOString() : null;
    const updated = conversations.map((c) => (c.id === conv.id ? { ...c, archived_at: nextStamp } : c));
    setConversations(updated);
    if (archive && conv.id === activeConvId) {
      const nextActive = updated.find((c) => !c.archived_at);
      if (nextActive) {
        await handleSelectConversation(nextActive);
      } else {
        await handleNewChat();
      }
    }
  };

  const handleConfirmDeleteConversation = async () => {
    if (!client || !confirmDeleteConv) return;
    const targetId = confirmDeleteConv.id;
    setConfirmDeleteConv(null);
    closeStreamForConv(targetId);
    backgroundRunsRef.current.delete(targetId);
    unpersistedConvsRef.current.delete(targetId);
    pendingSendConvIdsRef.current.delete(targetId);
    setDraftByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      return next;
    });
    setAttachmentsByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      return next;
    });
    setMessagesByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      messagesByConvRef.current = next;
      return next;
    });
    setActiveRunIdByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      activeRunIdByConvRef.current = next;
      return next;
    });
    setQueuedRunsByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      queuedRunsByConvRef.current = next;
      return next;
    });
    setPendingApprovalByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      pendingApprovalByConvRef.current = next;
      return next;
    });
    setPendingHandoverByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      pendingHandoverByConvRef.current = next;
      return next;
    });
    setPendingChoiceByConv((prev) => {
      const next = { ...prev };
      delete next[targetId];
      pendingChoiceByConvRef.current = next;
      return next;
    });
    await client.deleteConversation(targetId);
    const remaining = conversations.filter((c) => c.id !== targetId);
    setConversations(remaining);
    if (targetId === activeConvId) {
      const nextConv = remaining.find((c) => !c.archived_at) || remaining[0];
      if (nextConv) {
        await handleSelectConversation(nextConv);
      } else {
        await handleNewChat();
      }
    }
  };

  const handleChangeVoice = (nextModel: string, nextVoice: string) => {
    setVoiceModel(nextModel);
    setVoiceName(nextVoice);
    voiceModelRef.current = nextModel;
    voiceNameRef.current = nextVoice;
    if (client) {
      void client.req('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ scope: 'global', key: 'voice_model', value: nextModel }),
      });
      void client.req('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ scope: 'global', key: 'voice_name', value: nextVoice }),
      });
    }
  };

  const speakAssistantText = async (msgId: string, rawText: string) => {
    if (!client) return;
    setSpeakingError(null);
    const reqId = ++speakReqIdRef.current;
    const targetConvId = activeConvIdRef.current;
    if (speakingMessageId === msgId) {
      stopActiveAudio();
      setSpeakingMessageId(null);
      return;
    }
    const clean = rawText
      .replace(/```[\s\S]*?```/g, ' code snippet omitted ')
      .replace(/[#>*_`]/g, ' ')
      .trim()
      .slice(0, 2200);
    if (!clean) return;
    setSpeakingMessageId(msgId);
    try {
      const res = await client.synthesizeVoice({
        text: clean,
        model: voiceModelRef.current,
        voice: voiceNameRef.current,
      });
      if (speakReqIdRef.current !== reqId || activeConvIdRef.current !== targetConvId) {
        return;
      }
      if (!res?.tts?.data_url) {
        throw new Error('OpenRouter voice synthesis returned no audio.');
      }
      await playVoiceDataUrl(res.tts.data_url, () => {
        setSpeakingMessageId((curr) => (curr === msgId ? null : curr));
      });
    } catch (err: any) {
      if (speakReqIdRef.current !== reqId || activeConvIdRef.current !== targetConvId) {
        return;
      }
      setSpeakingMessageId((curr) => (curr === msgId ? null : curr));
      const errMsg = err?.message || 'OpenRouter TTS failed';
      setSpeakingError({ msgId, error: errMsg });
      setRunStatusState('error');
      setRunStatusText(`Voice error: ${errMsg}`);
    }
  };

  const handleVoteMessageFeedback = async (msgId: string, vote: 'up' | 'down') => {
    if (!client) return;
    setMessageFeedback((prev) => ({ ...prev, [msgId]: { ...prev[msgId], vote } }));
    if (vote === 'down') {
      setFeedbackNoteMsgId(msgId);
      setFeedbackNoteDraft('');
    } else if (feedbackNoteMsgId === msgId) {
      setFeedbackNoteMsgId(null);
    }
    try {
      await client.recordMessageFeedback(msgId, {
        vote,
        workspace_root: workspaceRoot,
      });
    } catch {
      // Non-blocking
    }
  };

  const handleSubmitFeedbackNote = async (msgId: string) => {
    if (!client) return;
    const note = feedbackNoteDraft.trim();
    setFeedbackNoteMsgId(null);
    if (!note) return;
    setMessageFeedback((prev) => ({
      ...prev,
      [msgId]: { vote: prev[msgId]?.vote || 'down', note },
    }));
    try {
      await client.recordMessageFeedback(msgId, {
        vote: messageFeedback[msgId]?.vote || 'down',
        note,
        workspace_root: workspaceRoot,
      });
    } catch {
      // Non-blocking
    }
  };

  const handleToggleRecordingVoice = async () => {
    if (isRecordingVoice) {
      setIsRecordingVoice(false);
      const capture = activeCaptureRef.current;
      activeCaptureRef.current = null;
      if (!capture) return;
      const targetConvId = activeConvIdRef.current;
      setVoiceBusy(true);
      setRunStatusText('Transcribing voice...');
      try {
        const clip = await capture.stop();
        const audioPayload = clip.audioBase64 || clip.wavBase64;
        if (!client || !audioPayload) {
          throw new Error('No recorded audio available for transcription');
        }
        const res = await client.transcribeVoice({
          audio_base64: audioPayload,
          format: clip.format || 'wav',
          hint_lang: '',
        });
        const upstream = String((res.transcript as any)?.upstream || '');
        if (upstream === 'offline_local') {
          setRunStatusState('error');
          setRunStatusText('Voice needs Google sign-in (for Cloudflare Whisper) or an API key in Settings.');
          return;
        }
        const transcript = (res.transcript?.text || '').trim();
        if (transcript) {
          const rid = activeRunIdRef.current;
          if (rid && client) {
            await client.steerRun(rid, transcript).catch(() => {});
            setRunStatusText('Steered active run via voice');
          } else {
            setDraftByConv((prev) => ({
              ...prev,
              [targetConvId]: prev[targetConvId]
                ? `${prev[targetConvId].trimEnd()} ${transcript}`
                : transcript,
            }));
            setRunStatusText('Voice transcribed');
          }
        } else {
          setRunStatusText('No speech detected');
        }
      } catch (err: any) {
        setRunStatusState('error');
        setRunStatusText(`Voice error: ${err?.message || 'Transcription failed'}`);
      } finally {
        setVoiceBusy(false);
      }
      return;
    }

    try {
      const capture = await startVoiceCapture();
      activeCaptureRef.current = capture;
      setIsRecordingVoice(true);
      setRunStatusText('Listening... Speak now (click Mic again when done)');
      const meterTimer = window.setInterval(() => {
        if (activeCaptureRef.current !== capture) {
          window.clearInterval(meterTimer);
          return;
        }
        const lvl = capture.getLevel ? capture.getLevel() : 0;
        if (lvl > 0.004) {
          setRunStatusText('Listening — hearing voice ✓ (click Mic to transcribe)');
        }
      }, 220);
    } catch (err: any) {
      setRunStatusState('error');
      setRunStatusText(`Mic unavailable: ${err?.message || 'Permission denied'}`);
    }
  };

  const handleOpenSkydiveApp = async (prompt = '') => {
    setRightToolsOpen(false);
    if (isTauriEnvironment()) {
      const opened = await openSkydiveWindow();
      if (opened) {
        setSkydiveWindowOpen(true);
        if (prompt) {
          const { emitTo } = await import('@tauri-apps/api/event');
          await emitTo('skydive', 'deepdive-draft', prompt);
        }
      } else {
        // A late Tauri response must never mount a second session over chat.
        setRunStatusState('error');
        setRunStatusText(locale === 'uz' ? 'DeepDive oynasi javob bermadi.' :
          locale === 'ru' ? 'Окно DeepDive не отвечает.' : 'DeepDive window did not respond.');
      }
      // Only the visible composer may start capture after permission onboarding.
      return;
    }
    setSkydiveStandaloneOpen(true);
  };

  const handleCloseBotComputer = async () => {
    setComputerMode(false);
    if (!client) return;
    setBotDesktopBusy(true);
    try {
      await client.stopSkydiveLive().catch(() => {});
      const res = await client.closeComputer();
      setBotComputerState(res.state);
    } finally {
      setBotDesktopBusy(false);
    }
  };

  const handleContextTrim = async () => {
    if (!client || trimBusy) return;
    const targetConvId = activeConvId;
    const targetMessages = messages;
    setTrimBusy(true);
    try {
      const res = await client.req<{
        compaction?: {
          summary?: string;
          summary_markdown?: string;
          kept_count?: number;
          tokens_before?: number;
          tokens_after?: number;
          checkpoint?: {
            goal?: string;
            hard_constraints?: string[];
            decisions?: string[];
            open_questions?: string[];
            changed_files?: string[];
            last_test?: string | null;
            next_step?: string;
          };
        };
      }>('/api/context/compact', {
        method: 'POST',
        body: JSON.stringify({
          conversation_id: targetConvId,
          turns: targetMessages.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content,
            tool_call_id: null,
            has_pending_tool_call: false,
          })),
          changed_files: Object.keys(changedFiles),
          last_test: null,
        }),
      });
      const cp = res.compaction?.checkpoint;
      const checkpointLines = cp
        ? [
            cp.goal ? `- **Goal:** ${cp.goal}` : '',
            cp.decisions?.length ? `- **Decisions:** ${cp.decisions.join('; ')}` : '',
            cp.changed_files?.length ? `- **Changed files:** ${cp.changed_files.join(', ')}` : '',
            cp.last_test ? `- **Last test:** ${cp.last_test}` : '',
            cp.next_step ? `- **Next step:** ${cp.next_step}` : '',
          ].filter(Boolean)
        : [];
      const summaryText =
        res.compaction?.summary_markdown ||
        res.compaction?.summary ||
        (checkpointLines.length > 0 ? checkpointLines.join('\n') : `Compacted ${targetMessages.length} turns cleanly.`);
      if (targetMessages.length > 3) {
        const tail = targetMessages.slice(-2);
        setMessagesForConv(targetConvId, () => [
          {
            id: `compact_${Date.now()}`,
            role: 'assistant',
            content: `**Compacted Context Summary**\n\n${summaryText}`,
            bot_id: selectedBotId,
            bot_name: activeBot?.name || 'Gemini',
          },
          ...tail,
        ]);
      }
      setRunStatusForConv(targetConvId, (cur) => ({
        ...cur,
        state: 'idle',
        text:
          res.compaction?.tokens_before !== undefined && res.compaction?.tokens_after !== undefined
            ? `Context compacted cleanly (${res.compaction.tokens_before} -> ${res.compaction.tokens_after} tok)`
            : 'Context compacted cleanly',
      }));
    } catch (err: any) {
      setRunStatusForConv(targetConvId, (cur) => ({
        ...cur,
        state: 'error',
        text: `Context trim error: ${err?.message || 'Failed'}`,
      }));
    } finally {
      setTrimBusy(false);
    }
  };

  const handleExportMessageHtml = async (m: ChatMessage) => {
    if (!client) return;
    setExportStatusMsg('');
    const convObj = conversations.find((c) => c.id === activeConvId);
    const title = convObj?.title && convObj.title !== 'New Chat' ? convObj.title : 'Gemini Minis Research Report';
    const htmlContent = buildSafeResearchExportHtml(title, m.content, m.citations || [], botNamesList);
    const filename = `gemini-bots-report-${Date.now()}.html`;
    const triggerBrowserDownload = (rawHtml: string, outName: string) => {
      const blob = new Blob([rawHtml], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = outName;
      a.click();
      URL.revokeObjectURL(url);
    };
    try {
      const res = await client.exportHtmlReport({
        conversation_id: activeConvId,
        workspace_root: workspaceRoot || undefined,
        save_to_workspace: false,
        title,
        html_content: htmlContent,
        filename,
      });
      if (!res.saved_path && !res.path) {
        triggerBrowserDownload(res.html || htmlContent, filename);
      }
      setExportStatusMsg(`Exported HTML report: ${res.saved_path || res.path || filename}`);
    } catch {
      triggerBrowserDownload(htmlContent, filename);
      setExportStatusMsg(`Downloaded HTML report: ${filename}`);
    }
  };

  const handleOpenWindowSnap = async () => {
    if (!client) return;
    const nextOpen = !windowSnapOpen;
    setWindowSnapOpen(nextOpen);
    if (!nextOpen) return;
    setWindowSnapLoading(true);
    try {
      const res = await client.listComputerWindows();
      setDesktopWindows(res.windows || []);
    } catch {
      setDesktopWindows([]);
    } finally {
      setWindowSnapLoading(false);
    }
  };

  const handleCaptureWindowSnap = async (winInfo?: DesktopWindowInfo) => {
    if (!client) return;
    setWindowSnapOpen(false);
    setRunStatusText(`Capturing ${winInfo ? winInfo.title : 'active screen'}...`);
    try {
      const res = await client.captureComputerWindow(
        winInfo ? { hwnd: winInfo.hwnd } : {},
      );
      const cleanTitle = (res.title || winInfo?.title || 'window-snap')
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .slice(0, 36);
      setCurrentAttachments(
        (prev) => [
          ...prev,
          {
            name: `${cleanTitle || 'window'}.png`,
            size: Math.max(1024, Math.round((res.data_url?.length || 1024) * 0.75)),
            kind: 'image',
            mime_type: 'image/png',
            content: res.data_url,
          },
        ],
        activeConvIdRef.current,
      );
      setRunStatusText(`Attached window snap: ${res.title || winInfo?.title || 'Screen'}`);
      composerInputRef.current?.focus();
    } catch (err: any) {
      setRunStatusState('error');
      setRunStatusText(`Window capture error: ${err?.message || 'Failed'}`);
    }
  };

  const handleTogglePet = async () => {
    const next = await setPetWindowVisible(!petVisible);
    setPetVisible(next);
  };

  const handleChangeReasoningEffort = (nextEffort: ReasoningEffort) => {
    setReasoningEffort(nextEffort);
    localStorage.setItem('gemini_bots_reasoning_effort', nextEffort);
  };

  const handleSelectBot = (botId: string) => {
    setSelectedBotId(botId);
    closeSidebarOnMobile();
    const bot = bots.find((b) => b.id === botId);
    if (bot?.reasoning_effort) {
      handleChangeReasoningEffort(bot.reasoning_effort as ReasoningEffort);
    }
  };
  const selectBotRef = useRef(handleSelectBot);
  selectBotRef.current = handleSelectBot;
  const chooseRoster = React.useCallback((id:string) => {
    selectBotRef.current(id);
    setView('chat');
  }, []);
  const runCompareArena = async (
    promptStr: string,
    overrideA = compareCandidateA,
    overrideB = compareCandidateB,
  ) => {
    if (!client || !promptStr.trim()) return;
    setComparePrompt(promptStr.trim());
    setCompareLoading(true);
    setCompareError('');
    setCompareAppliedNotice('');
    try {
      const res = await client.compareRuns({
        conversation_id: activeConvIdRef.current || undefined,
        workspace_root: workspaceRoot || undefined,
        prompt: promptStr.trim(),
        candidate_a: overrideA,
        candidate_b: overrideB,
      });
      setCompareArena(res);
    } catch (err: any) {
      setCompareError(err?.message || 'Failed to compare models');
    } finally {
      setCompareLoading(false);
    }
  };

  const handleApplyCompareWinner = async (arenaId: string, winner: 'a' | 'b') => {
    if (!client || !arenaId) return;
    setCompareApplyingWinner(winner);
    setCompareError('');
    setCompareAppliedNotice('');
    try {
      const res = await client.applyCompareWinner(arenaId, {
        winner,
        conversation_id: activeConvIdRef.current || undefined,
        workspace_root: workspaceRoot || undefined,
      });
      setCompareArena((prev) => (prev ? { ...prev, winner } : prev));
      const touched = res.applied_files || res.changed_files || [];
      const winnerDiffs = Array.isArray((res as any)?.diffs) ? ((res as any).diffs as any[]) : [];
      if (touched.length > 0 || winnerDiffs.length > 0) {
        const targetCid = activeConvIdRef.current;
        if (res.run_id) {
          setLastEditRunIdForConv(targetCid, res.run_id);
        }
        if (winnerDiffs.length > 0) {
          setChangedFilesForConv(targetCid, (prev) => {
            const next = { ...prev };
            for (const d of winnerDiffs) {
              const dp = String(d?.path || '').trim();
              if (!dp) continue;
              next[dp] = {
                unifiedDiff: d?.diff || d?.unified_diff || next[dp]?.unifiedDiff,
                content: d?.new_content !== undefined ? String(d.new_content) : next[dp]?.content,
              };
            }
            return next;
          });
        }
        const firstPath = touched[0] || String(winnerDiffs[0]?.path || '');
        if (firstPath) {
          setActiveCodeFile(firstPath);
          setRequestedCodeTab('code');
          setCodeTabNonce((n) => n + 1);
          setCodePanelOpen(true);
          setView('chat');
        }
      }
      setCodeRefreshNonce((n) => n + 1);
      if (workspaceRoot) {
        void refreshWorkspaceTree(client, workspaceRoot);
      }
      setCompareAppliedNotice(
        `Applied Candidate ${winner.toUpperCase()} as winner${touched.length > 0 ? ` (${touched.join(', ')})` : ''}.`,
      );
    } catch (err: any) {
      setCompareError(err?.message || 'Failed to apply compare winner');
    } finally {
      setCompareApplyingWinner(null);
    }
  };

  const handleSaveWorkflowAsSkill = async (payload: SaveSkillPayload) => {
    if (!client) return;
    await client.saveWorkflowAsSkill(payload);
    const q = workspaceRoot ? `?workspace_root=${encodeURIComponent(workspaceRoot)}` : '';
    try {
      const skRes = await client.req<{ skills: any[] }>(`/api/skills${q}`);
      setInstalledSkills((skRes.skills || []).filter((s) => s.active_winner));
    } catch {}
    setRunStatusText(`Saved reusable skill "${payload.name}"`);
  };

  const handleMergeWorktree = async (wt: WorktreeInfo) => {
    if (!client || !workspaceRoot) return;
    setWorktreeBusy(`merge:${wt.id}`);
    setWorktreeNotice('');
    try {
      const res = await client.mergeWorktree({
        workspace_root: workspaceRoot,
        worktree_id: wt.id,
      });
      await refreshWorktrees(client, workspaceRoot);
      await refreshWorkspaceTree(client, workspaceRoot);
      setCodeRefreshNonce((n) => n + 1);
      const hasConflicts =
        (Array.isArray(res.conflicts) && res.conflicts.length > 0) ||
        (Array.isArray(res.conflict_files) && res.conflict_files.length > 0) ||
        res.merged === false;
      if (hasConflicts) {
        setWorktreeNotice(`Merge conflict detected while merging ${wt.branch} — resolve in Visual Diff.`);
        setRequestedCodeTab('diff');
        setCodeTabNonce((n) => n + 1);
        setCodePanelOpen(true);
      } else {
        setWorktreeNotice(`Merged worktree branch ${wt.branch} into main workspace.`);
      }
    } catch (err: any) {
      setWorktreeNotice(`Worktree merge issue: ${err?.message || 'Conflict or error'}`);
      setRequestedCodeTab('diff');
      setCodeTabNonce((n) => n + 1);
      setCodePanelOpen(true);
    } finally {
      setWorktreeBusy(null);
    }
  };

  const handleDiscardWorktree = async (wt: WorktreeInfo) => {
    if (!client || !workspaceRoot) return;
    setWorktreeBusy(`discard:${wt.id}`);
    setWorktreeNotice('');
    try {
      await client.deleteWorktree(wt.id, workspaceRoot);
      await refreshWorktrees(client, workspaceRoot);
      setWorktreeNotice(`Discarded isolated worktree ${wt.branch}.`);
    } catch (err: any) {
      setWorktreeNotice(`Discard worktree failed: ${err?.message || 'Error'}`);
    } finally {
      setWorktreeBusy(null);
    }
  };

  const handleIncludeExternalEdits = async () => {
    if (!client || !workspaceRoot || externalEdits.length === 0) return;
    const targetConvId = activeConvIdRef.current;
    const paths = externalEdits.map((e) => e.path);
    const blocks: string[] = [];
    const includedFiles: { path: string; text: string }[] = [];
    for (const item of externalEdits.slice(0, 4)) {
      let snippet = item.preview || '';
      try {
        const rd = await client.req<{ content?: string }>('/api/workspaces/file/read', {
          method: 'POST',
          body: JSON.stringify({ workspace_root: workspaceRoot, path: item.path }),
        });
        if (typeof rd?.content === 'string') {
          snippet = rd.content;
        }
      } catch {}
      includedFiles.push({ path: item.path, text: snippet || item.path });
      blocks.push(
        `@file ${item.path}${snippet ? `\n\`\`\`\n${snippet.slice(0, 2000)}\n\`\`\`` : ''}`,
      );
    }
    const attDrafts = includedFiles.map(({ path, text }) => ({
      name: path,
      size: Math.max(1, text.length),
      kind: 'file' as const,
      mime_type: 'text/plain',
      content: text.slice(0, 4000),
    }));
    setCurrentAttachments((prev) => [...prev, ...attDrafts], targetConvId);
    const insertion = `Updated external file(s):\n${blocks.join('\n')}`;
    setDraftByConv((prev) => {
      const existing = (prev[targetConvId] ?? '').trim();
      return { ...prev, [targetConvId]: existing ? `${existing}\n\n${insertion}` : insertion };
    });
    setView('chat');
    window.setTimeout(() => composerInputRef.current?.focus(), 20);
    externalEditsReqSeqRef.current += 1;
    setExternalEdits([]);
    await client.ackExternalEdits(workspaceRoot, paths).catch(() => {});
  };

  const handleDismissExternalEdits = async () => {
    externalEditsReqSeqRef.current += 1;
    if (workspaceRoot) {
      externalEditsDismissedWsRef.current[normalizeWsWatchKey(workspaceRoot)] = true;
    }
    setExternalEdits([]);
    if (!client || !workspaceRoot) return;
    await client.ackExternalEdits(workspaceRoot).catch(() => {});
  };

  function adoptRunPolicy(run: {execution_mode?:ExecutionMode; permission_profile?:PermissionProfile} | undefined) {
    if (run?.execution_mode === 'plan_only' || run?.execution_mode === 'execute') {
      setExecutionMode(run.execution_mode);
      if (run.execution_mode === 'plan_only') setGoalMode(false);
    }
    const permission = run?.permission_profile;
    if (permission === 'ask_every_time' || permission === 'auto_approve' || permission === 'full_access') {
      setPermissionProfile(permission);
    }
  }
  const requestPolicy = (patch: PolicyEdit) => {
    const conv = activeConvId;
    const run = activeRunId;
    const commit = (effective: PolicyEdit) => {
      if (effective.execution_mode) {
        setExecutionMode(effective.execution_mode);
        if (effective.execution_mode === 'plan_only') setGoalMode(false);
      }
      if (effective.permission_profile) {
        setPermissionProfile(effective.permission_profile);
        persistPermissionProfile(effective.permission_profile);
      }
    };
    const seq = ++policySequence.current;
    if (!run) {
      setPolicyRequest(null);
      commit(patch);
      return;
    }
    const current = () => activeConvIdRef.current === conv && activeRunIdRef.current === run;
    setPolicyRequest({ run, conv, patch, failed: false });
    policyTail.current = policyTail.current.then(async () => {
      if (!current()) {
        if (seq === policySequence.current) setPolicyRequest(null);
        return;
      }
      try {
        if (!client) throw new Error('Runtime unavailable');
        const ack = await client.updateRunPolicy(run, patch);
        if (!ack.ok) throw new Error('Policy rejected');
        if (current()) commit(ack);
        if (seq === policySequence.current) setPolicyRequest(null);
        // Some providers resolve a pending request as part of a live policy edit.
        const pending = pendingApprovalByConvRef.current[conv];
        if (pending && current()) {
          void client.getRun(run).then(snap => {
            if (!current() || seq !== policySequence.current || pendingApprovalByConvRef.current[conv] !== pending) return;
            if (snap?.pending_approval === null && snap?.run?.status === 'running') {
              setPendingApprovalForConv(conv,null);
              setRunStatusForConv(conv,{state:'running',text:'Running'});
            }
          }).catch(() => {
            if (current() && seq === policySequence.current) setRunStatusText('Access saved. Approval status is awaiting confirmation.');
          });
        }
      } catch {
        if (seq === policySequence.current) setPolicyRequest(current() ? { run, conv, patch, failed: true } : null);
      }
    });
  };
  const handleChangeExecutionMode = (execution_mode: ExecutionMode) => requestPolicy({ execution_mode });
  const handleChangePermissionProfile = (permission_profile: PermissionProfile) => requestPolicy({ permission_profile });

  const tileStudioWindowLeftHalf = async () => {
    if (!isTauriEnvironment()) return;
    try {
      const [{ getCurrentWindow, currentMonitor }, { PhysicalPosition, PhysicalSize }] =
        await Promise.all([
          import('@tauri-apps/api/window'),
          import('@tauri-apps/api/dpi'),
        ]);
      const win = getCurrentWindow();
      try {
        await win.unmaximize();
      } catch {}
      const mon = await currentMonitor();
      if (!mon) return;
      const workPos = mon.workArea?.position ?? mon.position;
      const workSize = mon.workArea?.size ?? mon.size;
      const halfW = Math.min(workSize.width, Math.max(480, Math.floor(workSize.width / 2)));
      await win.setSize(new PhysicalSize(halfW, workSize.height));
      await win.setPosition(new PhysicalPosition(workPos.x, workPos.y));
    } catch {
      // Safe fallback when window tiling is unavailable in headless/browser runs
    }
  };

  useEffect(() => {
    if (!client || !workspaceRoot || !showBrowserDock || previewDefaultUrl) return;
    let cancelled = false;
    client
      .getPreviewStatus(workspaceRoot)
      .then((res) => {
        if (!cancelled && res?.active && res?.url) {
          setPreviewDefaultUrl(res.url);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, workspaceRoot, showBrowserDock, previewDefaultUrl]);

  const browserDockClient = useMemo<RuntimeApiClient | null>(() => {
    if (!client) return null;
    return new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'openBrowserSession') {
          return async (body: Parameters<RuntimeApiClient['openBrowserSession']>[0]) => {
            if (body?.side_by_side) {
              await tileStudioWindowLeftHalf();
            }
            return target.openBrowserSession(body);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
  }, [client]);

  useEffect(() => {
    if (!isResizingSplit) return;
    let latestWidth = codePanelWidth;
    let latestHeight = codePanelHeight;
    const isStacked = () =>
      typeof window !== 'undefined' && window.matchMedia('(max-width: 1080px)').matches;
    const onMove = (e: PointerEvent) => {
      const container = workspaceSplitRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (isStacked()) {
        const isNarrow =
          typeof window !== 'undefined' && window.matchMedia('(max-width: 680px)').matches;
        const minPad = isNarrow ? 160 : 180;
        const maxChatPad = isNarrow ? 160 : 220;
        const rawH = rect.bottom - e.clientY;
        const clampedH = clampSplitDimension(rawH, rect.height, minPad, maxChatPad);
        latestHeight = clampedH;
        setCodePanelHeight(clampedH);
      } else {
        const rawW = rect.right - e.clientX;
        const clampedW = clampSplitDimension(rawW, rect.width, 360, 420);
        latestWidth = clampedW;
        setCodePanelWidth(clampedW);
      }
    };
    const onStop = () => {
      setIsResizingSplit(false);
      try {
        localStorage.setItem('gemini_bots_code_panel_width', String(latestWidth));
        localStorage.setItem('gemini_bots_code_panel_height', String(latestHeight));
      } catch {}
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onStop);
    window.addEventListener('pointercancel', onStop);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onStop);
      window.removeEventListener('pointercancel', onStop);
    };
  }, [isResizingSplit]);

  const paletteState = useMemo(() => {
    const slashRes = buildSlashPaletteItems({
      draft: currentDraft,
      workspacePrompts,
    });
    if (slashRes) return slashRes;
    return buildMentionPaletteItems({
      draft: currentDraft,
      bots,
      installedSkills,
      workspaceTree,
    });
  }, [currentDraft, installedSkills, bots, workspaceTree, workspacePrompts]);

  const computeComposerPalette = useCallback(
    (draft: string) => {
      const slashRes = buildSlashPaletteItems({
        draft,
        workspacePrompts,
      });
      if (slashRes) return slashRes;
      return buildMentionPaletteItems({
        draft,
        bots,
        installedSkills,
        workspaceTree,
      });
    },
    [bots, installedSkills, workspaceTree, workspacePrompts],
  );

  const handleSelectComposerPaletteItem = useCallback(
    (item: ChatComposerPaletteItem, token: string, draftNow: string) => {
      const suffixStrip = (d: string, tk: string) =>
        tk && d.endsWith(tk) ? d.slice(0, d.length - tk.length) : d;
      if (item.kind === 'slash') {
        const cleaned = suffixStrip(draftNow, token).trimStart();
        if (item.label === '/plan') {
          handleChangeExecutionMode('plan_only');
          setRunStatusText('Plan Mode active — describe what to plan');
          return cleaned;
        }
        if (item.label === '/goal') {
          setGoalMode(true);
          handleChangeExecutionMode('execute');
          setRunStatusText('Goal Mode active — autonomous checklist & verification');
          return cleaned;
        }
        if (item.label === '/boost') {
          setBoostMode(true);
          handleChangeExecutionMode('execute');
          setRunStatusText('Boost Mode active — deep reasoning & verification');
          return cleaned;
        }
        if (item.label === '/teamwork') {
          setTeamworkMode(true);
          handleChangeExecutionMode('execute');
          setRunStatusText('Teamwork Mode active — Studio bots collaborate & report');
          return cleaned;
        }
        if (item.label === '/swarm') {
          setSwarmMode(true);
          handleChangeExecutionMode('execute');
          setRunStatusText('Swarm Mode active — parallel worker lanes');
          return cleaned;
        }
        if (item.label === '/verify') {
          setAutoVerify(true);
          setRunStatusText('Auto-Verify active — Playwright/test self-verification enabled');
          return cleaned;
        }
        if (item.label === '/council') {
          setCouncilMode(true);
          handleChangeExecutionMode('execute');
          setRunStatusText('Council Mode active — peer bot debate & final verdict');
          return cleaned;
        }
        if (item.label === '/nightshift') {
          setNightshiftMode(true);
          handleChangeExecutionMode('execute');
          setRunStatusText('Nightshift Mode active — unattended verification sweep');
          return cleaned;
        }
        if (item.label === '/browser' || item.label === '/computer') {
          void handleOpenSkydiveApp(cleaned);
          return '';
        }
        if (item.label === '/learn') {
          setRunStatusText('Enter a persistent rule after /learn to save to Memory Brain');
          return '/learn ';
        }
        if (item.label === '/execute') {
          handleChangeExecutionMode('execute');
          return cleaned;
        }
        if (item.label === '/full') {
          handleChangePermissionProfile('full_access');
          return cleaned;
        }
        if (item.label === '/auto') {
          handleChangePermissionProfile('auto_approve');
          return cleaned;
        }
        if (item.label === '/ask') {
          handleChangePermissionProfile('ask_every_time');
          return cleaned;
        }
        if (item.label === '/cloud') {
          setCloudMode(true);
          handleChangeExecutionMode('execute');
          setRunStatusText('Cloud Mode active — combines cleanly with Goal, Boost, Teamwork, Swarm & Council');
          return cleaned;
        }
        if (item.label === '/image') {
          setImageMode(true);
          handleChangeExecutionMode('execute');
          setRunStatusText('Image Mode active — describe the image you want to create');
          return cleaned;
        }
        const matchedPrompt = workspacePrompts.find((p) => `/${p.slug}` === item.label);
        if (matchedPrompt?.argument_hint) {
          setRunStatusText(`${item.label} ${matchedPrompt.argument_hint}`);
        }
        return `${suffixStrip(draftNow, token)}${item.label} `;
      }
      if (item.kind === 'context' && item.label === '@file') {
        return `${suffixStrip(draftNow, token)}@file `;
      }
      return `${suffixStrip(draftNow, token)}${item.label} `;
    },
    [workspacePrompts],
  );

  const handleComposerSubmit = useCallback((draftNow: string) => {
    void handleSendRef.current(undefined, draftNow);
  }, []);

  const botNamesList = useMemo(() => bots.map((b) => b.name), [bots]);

  useEffect(() => {
    setPaletteIndex(0);
  }, [paletteState.token]);

  const applyPaletteSelection = (item: { kind: PaletteItemKind; key: string; label: string }) => {
    const suffixStrip = (draft: string, token: string) =>
      token ? draft.slice(0, draft.length - token.length) : draft;

    if (item.kind === 'slash') {
      const cleaned = suffixStrip(currentDraft, paletteState.token).trimStart();
      if (item.label === '/plan') {
        handleChangeExecutionMode('plan_only');
        setCurrentDraft(cleaned);
        setRunStatusText('Plan Mode active — describe what to plan');
      } else if (item.label === '/goal') {
        setGoalMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Goal Mode active — autonomous checklist & verification');
      } else if (item.label === '/boost') {
        setBoostMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Boost Mode active — deep reasoning & verification');
      } else if (item.label === '/teamwork') {
        setTeamworkMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Teamwork Mode active — Studio bots collaborate & report');
      } else if (item.label === '/swarm') {
        setSwarmMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Swarm Mode active — parallel worker lanes');
      } else if (item.label === '/verify') {
        setAutoVerify(true);
        setCurrentDraft(cleaned);
        setRunStatusText('Auto-Verify active — Playwright/test self-verification enabled');
      } else if (item.label === '/council') {
        setCouncilMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Council Mode active — peer bot debate & final verdict');
      } else if (item.label === '/nightshift') {
        setNightshiftMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Nightshift Mode active — unattended verification sweep');
      } else if (item.label === '/browser' || item.label === '/computer') {
        setCurrentDraft('');
        void handleOpenSkydiveApp(cleaned);
      } else if (item.label === '/learn') {
        setCurrentDraft('/learn ');
        setRunStatusText('Enter a persistent rule after /learn to save to Memory Brain');
      } else if (item.label === '/execute') {
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
      } else if (item.label === '/full') {
        handleChangePermissionProfile('full_access');
        setCurrentDraft(cleaned);
      } else if (item.label === '/auto') {
        handleChangePermissionProfile('auto_approve');
        setCurrentDraft(cleaned);
      } else if (item.label === '/ask') {
        handleChangePermissionProfile('ask_every_time');
        setCurrentDraft(cleaned);
      } else if (item.label === '/cloud') {
        setCloudMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Cloud Mode active — combines cleanly with Goal, Boost, Teamwork, Swarm & Council');
      } else if (item.label === '/image') {
        setImageMode(true);
        handleChangeExecutionMode('execute');
        setCurrentDraft(cleaned);
        setRunStatusText('Image Mode active — describe the image you want to create');
      } else {
        const base = suffixStrip(currentDraft, paletteState.token);
        setCurrentDraft(`${base}${item.label} `);
        const matchedPrompt = workspacePrompts.find((p) => `/${p.slug}` === item.label);
        if (matchedPrompt?.argument_hint) {
          setRunStatusText(`${item.label} ${matchedPrompt.argument_hint}`);
        }
      }
    } else if (item.kind === 'context' && item.label === '@file') {
      const base = suffixStrip(currentDraft, paletteState.token);
      setCurrentDraft(`${base}@file `);
    } else {
      const base = suffixStrip(currentDraft, paletteState.token);
      setCurrentDraft(`${base}${item.label} `);
    }
    composerInputRef.current?.focus();
  };

  const globalCommandItems = useMemo(() => {
    if (!commandPaletteOpen) return [];
    const items: {
      id: string;
      group: string;
      label: string;
      desc: string;
      keywords: string;
      action: () => void;
    }[] = [];

    for (const s of SLASH_COMMANDS) {
      items.push({
        id: `slash:${s.cmd}`,
        group: 'Modes & Commands',
        label: `${s.cmd} — ${s.title}`,
        desc: s.desc,
        keywords: `${s.cmd} ${s.title} ${s.desc}`,
        action: () => {
          setView('chat');
          applyPaletteSelection({ kind: 'slash', key: s.cmd, label: s.cmd });
        },
      });
    }

    for (const p of workspacePrompts) {
      items.push({
        id: `prompt:${p.slug}`,
        group: 'Workspace Prompts',
        label: `/${p.slug} — ${p.name}`,
        desc: p.argument_hint ? `${p.description} (${p.argument_hint})` : p.description,
        keywords: `/${p.slug} ${p.name} ${p.description} ${p.argument_hint || ''} prompt`,
        action: () => {
          setView('chat');
          setCurrentDraft(
            currentDraft.trim() ? `${currentDraft.trimEnd()} /${p.slug} ` : `/${p.slug} `,
          );
          if (p.argument_hint) {
            setRunStatusText(`/${p.slug} ${p.argument_hint}`);
          }
          composerInputRef.current?.focus();
        },
      });
    }

    items.push(
      {
        id: 'action:privacy-blur',
        group: 'Workspace Actions',
        label: privacyBlur ? 'Disable Privacy Blur (Streamer Safe Mode)' : 'Enable Privacy Blur (Streamer Safe Mode)',
        desc: 'Blur emails, workspace paths, quota numbers, and secrets across the UI',
        keywords: 'privacy blur streamer shield hide redact email path secret',
        action: () => setPrivacyBlur((prev) => !prev),
      },
      {
        id: 'action:live-preview',
        group: 'Workspace Actions',
        label: 'Open Live App Preview Canvas',
        desc: 'Open WorkspaceCodePanel on the Live Preview tab',
        keywords: 'preview live app dev server iframe',
        action: () => {
          setView('chat');
          setCodePanelOpen(true);
          setRequestedCodeTab('preview');
          setCodeTabNonce((n) => n + 1);
          if (client && workspaceRoot) {
            void refreshWorkspaceTree(client, workspaceRoot);
          }
        },
      },
      {
        id: 'action:context-trim',
        group: 'Workspace Actions',
        label: 'Trim & Compact Context',
        desc: 'Compress older turns into a dense context summary now',
        keywords: 'trim compact context tokens summarize',
        action: () => {
          void handleContextTrim();
        },
      },
      {
        id: 'action:check-updates',
        group: 'Workspace Actions',
        label: 'Check for App Updates',
        desc: `Current version v${updateInfo?.latest_version || updateInfo?.current_version || APP_VERSION}`,
        keywords: 'update upgrade version release',
        action: () => {
          if (client) void runUpdateCheck(client);
          setView('settings');
        },
      },
      {
        id: 'action:snap-window',
        group: 'Workspace Actions',
        label: 'Snap Desktop Window to Prompt',
        desc: 'Capture an open Windows desktop window into your next prompt',
        keywords: 'snap screenshot window vision capture',
        action: () => {
          setView('chat');
          void handleOpenWindowSnap();
        },
      },
      {
        id: 'action:pick-workspace',
        group: 'Workspace Actions',
        label: 'Select Project Workspace Folder',
        desc: workspaceRoot || 'No folder selected',
        keywords: 'project folder open workspace',
        action: () => handlePickWorkspace(),
      },
      {
        id: 'action:new-chat',
        group: 'Workspace Actions',
        label: 'Start New Chat',
        desc: 'Create a fresh conversation thread',
        keywords: 'new chat conversation reset',
        action: () => {
          void handleNewChat();
        },
      },
      {
        id: 'action:toggle-pet',
        group: 'Workspace Actions',
        label: petVisible ? 'Hide Desktop Pet' : 'Show Desktop Pet',
        desc: 'Toggle animated floating Desktop Pet companion',
        keywords: 'pet companion clipboard floating',
        action: () => {
          void handleTogglePet();
        },
      },
    );

    const viewEntries: { id: ActiveView; label: string; desc: string }[] = [
      { id: 'chat', label: 'Go to Chat Workspace', desc: 'Main agent conversation & canvas' },
      { id: 'compare', label: 'Go to A/B Compare Arena', desc: 'Compare two models side-by-side and apply winner' },
      { id: 'analytics', label: 'Go to Analytics', desc: 'Token usage, tok/s throughput, latency & model metrics' },
      { id: 'bots', label: 'Go to Bot Studio & Squads', desc: 'Customize bots and deploy 1-click Squad presets' },
      { id: 'models', label: 'Go to Models', desc: 'Configure Gemini 4 and cloud models' },
      { id: 'extensions', label: 'Go to Skills & MCP', desc: 'Manage workspace/global skills and connectors' },
      { id: 'schedules', label: 'Go to Schedules', desc: 'Scheduled autonomous jobs' },
      { id: 'settings', label: 'Go to Settings & Memory Brain', desc: 'Memory Brain, updates, voice & cloud account' },
    ];
    for (const v of viewEntries) {
      items.push({
        id: `view:${v.id}`,
        group: 'Navigation',
        label: v.label,
        desc: v.desc,
        keywords: `view navigate ${v.id} ${v.label} ${v.desc}`,
        action: () => setView(v.id),
      });
    }

    for (const b of bots) {
      items.push({
        id: `bot:${b.id}`,
        group: 'Studio Bots',
        label: `Switch Bot: @${b.name}`,
        desc: b.role,
        keywords: `bot switch ${b.name} ${b.role}`,
        action: () => {
          handleSelectBot(b.id);
          setView('chat');
        },
      });
    }

    const modelList = gemini4Models.length > 0 ? gemini4Models : models.slice(0, 12);
    for (const m of modelList) {
      const mLabel = formatModelDisplayName(m.id, m);
      items.push({
        id: `model:${m.provider_id}:${m.id}`,
        group: 'Models',
        label: `Switch Model: ${mLabel}`,
        desc: m.provider_id,
        keywords: `model ${mLabel} ${m.id} ${m.provider_id}`,
        action: () => {
          setSelectedProviderId(m.provider_id);
          setSelectedModelId(m.id);
          if (client) {
            syncConvMeta(client, activeConvId, {
              provider_id: m.provider_id,
              model_id: m.id,
            });
          }
        },
      });
    }

    return items;
  }, [
    commandPaletteOpen,
    updateInfo,
    bots,
    models,
    gemini4Models,
    privacyBlur,
    petVisible,
    workspaceRoot,
    client,
    activeConvId,
    currentDraft,
    paletteState.token,
    messages,
    changedFiles,
    trimBusy,
    windowSnapOpen,
    workspacePrompts,
  ]);

  const filteredCommandItems = useMemo(() => {
    const q = commandPaletteQuery.trim().toLowerCase();
    if (!q) return globalCommandItems;
    return globalCommandItems.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.desc.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q),
    );
  }, [globalCommandItems, commandPaletteQuery]);

  const isConversationNeedingAttention = (c: any): boolean => {
    if (c.archived_at) return false;
    const badge = convBadgeMap[c.id];
    const runSt = runStatusByConv[c.id]?.state;
    if (queuedRunsByConv[c.id]?.length) return true;
    return (
      badge === 'running' ||
      badge === 'queued' ||
      badge === 'waiting_approval' ||
      badge === 'waiting_choice' ||
      badge === 'waiting_handover' ||
      runSt === 'running' ||
      runSt === 'queued' ||
      runSt === 'waiting' ||
      runSt === 'waiting_choice' ||
      runSt === 'waiting_handover' ||
      Boolean(pendingApprovalByConv[c.id]) ||
      Boolean(pendingChoiceByConv[c.id]) ||
      Boolean(pendingHandoverByConv[c.id])
    );
  };

  const attentionConvCount = useMemo(
    () => conversations.filter(isConversationNeedingAttention).length,
    [conversations, convBadgeMap, runStatusByConv, queuedRunsByConv, pendingApprovalByConv, pendingChoiceByConv, pendingHandoverByConv],
  );

  const filteredConversations = useMemo(() => {
    if (chatFilter === 'archived') {
      return conversations.filter((c) => Boolean(c.archived_at));
    }
    if (chatFilter === 'attention') {
      return conversations.filter(isConversationNeedingAttention);
    }
    return conversations.filter((c) => !c.archived_at);
  }, [conversations, chatFilter, convBadgeMap, runStatusByConv, queuedRunsByConv, pendingApprovalByConv, pendingChoiceByConv, pendingHandoverByConv]);

  const isHomeEmpty = view === 'chat' && messages.length === 0 && !pendingApproval && !pendingChoice;
  const changedCount = Object.keys(changedFiles).length;
  const isSignedIn = Boolean(googleAuthStatus?.signed_in);

  const isAndroidMobile = isAndroidWebView();
  const hasWindowTitlebar = isTauriEnvironment() && !isAndroidMobile;

  return (
    <div
      className={`studio-root${hasWindowTitlebar ? ' has-window-titlebar' : ''}${isAndroidMobile ? ' is-android-mobile' : ''}`}
      data-platform={isAndroidMobile ? 'android' : hasWindowTitlebar ? 'desktop' : 'web'}
      data-privacy-blur={privacyBlur ? 'true' : 'false'}
      data-winter-theme={String(winter)}
    >
      {winter && <div className="winter-frost-vignette" aria-hidden="true" />}
      {winter && !isAndroidMobile && !reducedMotion && <SnowfallOverlay />}
      <WindowTitleBar
        subtitle={
          view === 'chat'
            ? workspaceRoot
              ? workspaceRoot.split(/[/\\]/).pop()
              : undefined
            : view === 'mission'
              ? t('titlebar.mission')
              : view === 'bots'
                ? t('titlebar.bots')
                : view === 'models'
                  ? t('titlebar.models')
                  : view === 'extensions'
                    ? t('titlebar.extensions')
                    : view === 'schedules'
                      ? t('titlebar.schedules')
                      : view === 'analytics'
                        ? t('titlebar.analytics')
                        : view === 'compare'
                          ? t('titlebar.compare')
                          : view === 'settings' && requestedAdminTab === 'providers' && adminFocusNonce > 0
                            ? t('titlebar.admin')
                            : t('titlebar.settings')
        }
      />
      <div className="studio-shell">
      {sidebarOpen && (
        <div
          className="sidebar-mobile-backdrop"
          data-testid="sidebar-mobile-backdrop"
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <aside className={`sidebar ${sidebarOpen ? '' : 'collapsed'}`} aria-label="Main Navigation">
        <div className="brand-row">
          {sidebarOpen && (
            <div className="brand-id">
              <img src="/brand/gemini-bots-logo.png" alt="Gemini Minis" className="brand-logo" />
              <span>Gemini Minis</span>
            </div>
          )}
          <button
            type="button"
            className="pill-btn"
            style={{ padding: '0 8px' }}
            aria-label="Toggle sidebar"
            onClick={() => setSidebarOpen(!sidebarOpen)}
          >
            {sidebarOpen ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}
          </button>
        </div>

        <button type="button" className={`nav-btn ${view === 'chat' ? 'active' : ''}`} onClick={handleNewChat}>
          <MessageSquarePlus size={16} />
          {sidebarOpen && <span>{t('nav.newChat')}</span>}
        </button>

        {sidebarOpen && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: 4 }}>
            <div className="sidebar-section-label">{t('nav.myBots')}</div>
            <button
              type="button"
              className="pill-btn"
              style={{ minHeight: 22, padding: '0 6px', fontSize: 11, border: 'none', background: 'transparent' }}
              title="Open Minis Studio"
              aria-label="Open Minis Studio"
              onClick={() => setView('bots')}
            >
              <Plus size={13} />
            </button>
          </div>
        )}
        <div className="bot-roster">
          <div className="bot-roster-row">
            <button
              type="button"
              data-testid="sidebar-direct-ai-btn"
              className={`bot-roster-item direct-ai-pill ${selectedBotId === 'direct_model' && view === 'chat' ? 'active' : ''}`}
              style={{ flex: 1, minWidth: 0 }}
              title={t('composer.directAiHint')}
              onClick={() => {
                setSelectedBotId('direct_model');
                setView('chat');
                closeSidebarOnMobile();
              }}
            >
              <GeminiBot3D shape="spark" finish="gemini_spark" mood="idle" size={26} animateSmall={false} />
              {sidebarOpen && (
                <>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t('nav.directAi')}
                  </span>
                  {selectedBotId === 'direct_model' && <span className="bot-dot" />}
                </>
              )}
            </button>
          </div>
          {(botsExpanded || !sidebarOpen ? bots : bots.slice(0, 2)).map((b) => {
            const av = avatarMap[b.id] || getDefaultAvatarForBot(b.id, b.role);
            const isSel = b.id === selectedBotId && view === 'chat';
                return <RosterRow key={b.id} id={b.id} name={b.name} role={b.role} shape={av.shape}
                  finish={av.finish} selected={isSel} expanded={sidebarOpen} choose={chooseRoster}
                  mood={b.id===selectedBotId ? activeBotMood : 'idle'}/>;
          })}
          {sidebarOpen && bots.length > 2 && (
            <button
              type="button"
              className="bot-roster-toggle"
              data-testid="sidebar-bots-toggle"
              aria-expanded={botsExpanded}
              onClick={() => setBotsExpanded((v) => !v)}
            >
              {botsExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              <span>
                {botsExpanded
                  ? t('nav.showLessBots')
                  : `${t('nav.showMoreBots')} (+${bots.length - 2})`}
              </span>
            </button>
          )}
        </div>

        <div className={sidebarOpen ? 'sidebar-nav-grid' : 'sidebar-nav-collapsed'}>
          <button type="button" className={`nav-btn ${view === 'bots' ? 'active' : ''}`} onClick={() => { setView('bots'); closeSidebarOnMobile(); }}>
            <SlidersHorizontal size={15} />
            {sidebarOpen && <span>{t('nav.botStudio')}</span>}
          </button>
          <button type="button" className={`nav-btn ${view === 'models' ? 'active' : ''}`} onClick={() => { setView('models'); closeSidebarOnMobile(); }}>
            <Cpu size={15} />
            {sidebarOpen && <span>{t('nav.models')}</span>}
          </button>
          <button type="button" className={`nav-btn ${view === 'extensions' ? 'active' : ''}`} onClick={() => { setView('extensions'); closeSidebarOnMobile(); }}>
            <Puzzle size={15} />
            {sidebarOpen && <span>{t('nav.skillsMcp')}</span>}
          </button>
          <button type="button" className={`nav-btn ${view === 'schedules' ? 'active' : ''}`} onClick={() => { setView('schedules'); closeSidebarOnMobile(); }}>
            <CalendarClock size={15} />
            {sidebarOpen && <span>{t('nav.schedules')}</span>}
          </button>
          <button
            type="button"
            className={`nav-btn ${view === 'analytics' ? 'active' : ''}`}
            data-testid="nav-analytics-btn"
            onClick={() => { setView('analytics'); closeSidebarOnMobile(); }}
          >
            <BarChart3 size={15} />
            {sidebarOpen && <span>{t('nav.analytics')}</span>}
          </button>
          <button
            type="button"
            className={`nav-btn ${view === 'mission' ? 'active' : ''}`}
            data-testid="nav-mission-control-btn"
            onClick={() => { setView('mission'); closeSidebarOnMobile(); }}
          >
            <Radar size={15} />
            {sidebarOpen && <span>{t('nav.missionControl')}</span>}
          </button>
        </div>

        {sidebarOpen && (
          <div style={{ flex: 1, minHeight: 160, overflowY: 'auto', marginTop: 4, borderTop: '1px solid var(--border)', paddingTop: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 8px 6px', gap: 6 }}>
              <div style={{ fontSize: 11, color: 'var(--text-subtle)' }}>{t('nav.chats')}</div>
              <div className="chat-filter-pills">
                <button
                  type="button"
                  className={`chat-filter-pill ${chatFilter === 'active' ? 'active' : ''}`}
                  data-testid="chats-filter-active"
                  onClick={() => setChatFilter('active')}
                >
                  {t('nav.active')}
                </button>
                <button
                  type="button"
                  className={`chat-filter-pill ${chatFilter === 'attention' ? 'active' : ''} ${attentionConvCount > 0 ? 'has-attention' : ''}`}
                  data-testid="chats-filter-attention"
                  onClick={() => setChatFilter('attention')}
                >
                  <span title="Task Center">{t('nav.attention')}</span>
                  {attentionConvCount > 0 && (
                    <span className="chat-filter-count num-tabular">{attentionConvCount}</span>
                  )}
                </button>
                <button
                  type="button"
                  className={`chat-filter-pill ${chatFilter === 'archived' ? 'active' : ''}`}
                  data-testid="chats-filter-archived"
                  onClick={() => setChatFilter('archived')}
                >
                  {t('nav.archived')}
                </button>
              </div>
            </div>
            {filteredConversations.length === 0 && (
              <div style={{ padding: '10px 8px', fontSize: 11.5, color: 'var(--text-subtle)' }}>
                {chatFilter === 'archived' ? t('nav.emptyArchivedChats') : t('nav.emptyActiveChats')}
              </div>
            )}
            {filteredConversations.slice(0, 50).map((c) => {
                const bgBadge = convBadgeMap[c.id] ?? (queuedRunsByConv[c.id]?.length ? 'queued' : undefined);
                const taskState = pendingApprovalByConv[c.id] ? 'Needs approval' : runStatusByConv[c.id]?.state;
              return (
              <div
                key={c.id}
                className={`conv-row-wrap ${c.id === activeConvId ? 'active' : ''}`}
                data-testid={`conv-row-${c.id}`}
              >
                <button
                  type="button"
                  className={`nav-btn ${c.id === activeConvId ? 'active' : ''}`}
                  style={{ flex: 1, minWidth: 0 }}
                  onClick={() => void handleSelectConversation(c)}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.title}</span>
                      {chatFilter === 'attention' && !bgBadge && taskState && <span className="conv-bg-badge">{taskState}</span>}
                      {bgBadge && (
                    <span
                      className={`conv-bg-badge ${bgBadge}`}
                      data-testid={`conv-badge-${c.id}`}
                      title={`Background status: ${bgBadge}`}
                    >
                      {bgBadge === 'waiting_approval'
                        ? 'Needs Approval'
                        : bgBadge === 'waiting_handover'
                          ? 'Handover'
                          : bgBadge === 'waiting_choice'
                            ? 'Choice Needed'
                            : bgBadge === 'queued'
                              ? 'Queued'
                              : bgBadge === 'running'
                                ? 'Running'
                                : bgBadge === 'completed'
                                  ? 'Done'
                                  : 'Failed'}
                    </span>
                  )}
                </button>
                <div className="conv-row-actions">
                  <button
                    type="button"
                    className="conv-action-btn"
                    title={c.archived_at ? 'Unarchive chat' : 'Archive chat'}
                    aria-label={c.archived_at ? 'Unarchive chat' : 'Archive chat'}
                    data-testid={`archive-conv-${c.id}`}
                    onClick={() => void handleArchiveConversation(c, !c.archived_at)}
                  >
                    {c.archived_at ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                  </button>
                  <button
                    type="button"
                    className="conv-action-btn danger"
                    title="Delete chat permanently"
                    aria-label="Delete chat permanently"
                    data-testid={`delete-conv-${c.id}`}
                    onClick={() => setConfirmDeleteConv({ id: c.id, title: c.title || 'Chat' })}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
              );
            })}
          </div>
        )}

        <div style={{ marginTop: 'auto', display: 'grid', gap: 6, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
          <div className={`sidebar-profile-row ${sidebarOpen ? '' : 'collapsed'}`}>
            <button
              type="button"
              className="account-dock"
              style={{ flex: 1, minWidth: 0 }}
              data-testid="google-auth-btn"
              onClick={() => setShowGoogleAuthModal(true)}
              title="Sign in with Google"
            >
              {googleAuthStatus?.signed_in && googleAuthStatus.user ? (
                googleAuthStatus.user.picture && !sidebarAvatarFailed ? (
                  <img
                    src={googleAuthStatus.user.picture}
                    alt={googleAuthStatus.user.name}
                    referrerPolicy="no-referrer"
                    onError={() => setSidebarAvatarFailed(true)}
                    style={{ width: 26, height: 26, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }}
                  />
                ) : (
                  <span className="avatar-fallback">
                    {googleAuthStatus.user.name.slice(0, 1).toUpperCase()}
                  </span>
                )
              ) : (
                <span className="avatar-fallback">G</span>
              )}
              {sidebarOpen && (
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    className={googleAuthStatus?.signed_in && googleAuthStatus.user ? 'privacy-sensitive' : ''}
                    style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {googleAuthStatus?.signed_in && googleAuthStatus.user
                      ? googleAuthStatus.user.name
                      : t('auth.signInGoogle')}
                  </div>
                  <div
                    className={googleAuthStatus?.signed_in && googleAuthStatus.user ? 'privacy-sensitive' : ''}
                    style={{ fontSize: 11, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {googleAuthStatus?.signed_in && googleAuthStatus.user
                      ? googleAuthStatus.user.email
                      : t('auth.desktopSignInDesc')}
                  </div>
                </div>
              )}
            </button>

            {!isAndroidMobile && (
            <button
              type="button"
              className={`profile-skydive-btn ${skydiveStandaloneOpen || skydiveWindowOpen || botComputerState?.skydive_live || botComputerState?.active ? 'is-active' : ''}`}
              data-testid="profile-computer-use-btn"
              aria-pressed={Boolean(skydiveStandaloneOpen || skydiveWindowOpen || botComputerState?.skydive_live || botComputerState?.active)}
              title="DeepDive"
              aria-label="DeepDive"
              onClick={() => void handleOpenSkydiveApp()}
            >
              <SkydiveEmblem
                size={18}
                active={Boolean(skydiveStandaloneOpen || skydiveWindowOpen || botComputerState?.skydive_live || botComputerState?.active)}
                animated={Boolean(botComputerState?.skydive_live || botComputerState?.active)}
              />
              {(skydiveStandaloneOpen || skydiveWindowOpen || botComputerState?.skydive_live || botComputerState?.active) && (
                <span className="profile-skydive-dot" aria-hidden="true" />
              )}
            </button>
            )}
          </div>

          <button
            type="button"
            className={`nav-btn ${view === 'settings' ? 'active' : ''}`}
            data-testid="nav-settings-btn"
            onClick={() => setView('settings')}
          >
            <Settings size={16} />
            {sidebarOpen && <span>{t('nav.settings')}</span>}
          </button>
        </div>
      </aside>

      <main className="main-area">
        <header className="global-workspace-bar" data-testid="global-workspace-bar">
          <div className="topbar-group">
            <button
              type="button"
              className="pill-btn mobile-sidebar-toggle-btn"
              data-testid="mobile-sidebar-toggle-btn"
              aria-label={sidebarOpen ? t('nav.hideSidebar') : t('nav.showSidebar')}
              title={sidebarOpen ? t('nav.hideSidebar') : t('nav.showSidebar')}
              onClick={() => setSidebarOpen((prev) => !prev)}
            >
              {sidebarOpen ? <PanelLeftClose size={14} /> : <PanelLeftOpen size={14} />}
            </button>

            {!isAndroidMobile && (
            <>
            <button type="button" className="pill-btn" data-testid="pick-workspace-btn" onClick={handlePickWorkspace}>
              <FolderOpen size={14} />
              <span className={workspaceRoot ? 'privacy-sensitive' : ''}>
                {workspaceRoot ? workspaceRoot.split(/[/\\]/).pop() : t('topbar.selectProject')}
              </span>
            </button>

            <button
              type="button"
              className={`pill-btn ${codePanelOpen ? 'primary' : ''}`}
              data-testid="toggle-code-panel-btn"
              onClick={async () => {
                const next = !codePanelOpen;
                setCodePanelOpen(next);
                if (next) setRightToolsOpen(false);
                if (next && client && workspaceRoot) {
                  await refreshWorkspaceTree(client, workspaceRoot);
                }
              }}
            >
              <Code2 size={14} />
              <span>{t('topbar.codeFiles')}</span>
              {changedCount > 0 && (
                <span className="badge ok" style={{ marginLeft: 2 }}>
                  {changedCount}
                </span>
              )}
            </button>


            </>
            )}

            <button
              type="button"
              className={`pill-btn ${phoneDockOpen ? 'primary' : ''}`}
              data-testid="toggle-phone-dock-btn"
              aria-pressed={phoneDockOpen}
              title={isAndroidMobile ? t('mobile.meshRemote') : 'Android Phone Bridge (USB ADB Auto-Install, Wi-Fi PIN, Cloud Relay)'}
              onClick={() => {
                setView('chat');
                setPhoneDockOpen((prev) => {
                  const next = !prev;
                  if (next && client) {
                    void client.getPhoneStatus().then(setPhoneStatus).catch(() => {});
                  }
                  return next;
                });
              }}
            >
              <Smartphone size={14} />
              <span>{isAndroidMobile ? t('mobile.meshRemote') : t('topbar.phone')}</span>
              {phoneStatus && phoneStatus.devices.some((d) => d.preferred_transport !== 'offline') && (
                <span className="badge ok num-tabular" style={{ marginLeft: 2 }}>
                  {phoneStatus.devices.find((d) => typeof d.battery_pct === 'number')?.battery_pct != null
                    ? `${phoneStatus.devices.find((d) => typeof d.battery_pct === 'number')?.battery_pct}%`
                    : phoneStatus.devices.length}
                </span>
              )}
            </button>
          </div>

          <div className="topbar-group">
            <button
              type="button"
              className={`pill-btn ${privacyBlur ? 'primary' : ''}`}
              data-testid="privacy-blur-toggle-btn"
              aria-pressed={privacyBlur}
              onClick={() => setPrivacyBlur((prev) => !prev)}
              title="Streamer Safe Screen Mode — blur emails, paths, quota numbers & secrets"
            >
              {privacyBlur ? <ShieldOff size={14} /> : <Shield size={14} />}
              <span>{privacyBlur ? t('topbar.privacyOn') : t('topbar.privacy')}</span>
            </button>

            {!isAndroidMobile && (
            <>
            <button
              type="button"
              className={`pill-btn ${petVisible ? 'primary' : ''}`}
              data-testid="topbar-pet-btn"
              onClick={() => void handleTogglePet()}
              title="Show or hide AUTO, the built-in desktop companion"
            >
              <Bot size={14} />
              <span>{t('topbar.pet')}</span>
            </button>

            <button
              type="button"
              className="pill-btn num-tabular"
              data-testid="context-meter-btn"
              onClick={() => setShowContextModal(true)}
            >
              <Gauge size={14} />
              <span>
                {contextBreakdown?.context_limit
                  ? `${contextBreakdown.usage_percent}% context`
                  : `${contextBreakdown?.next_request_total || 0} tok (Est.)`}
              </span>
            </button>

            <button
              type="button"
              className={`pill-btn ${rightToolsOpen ? 'primary' : ''}`}
              data-testid="right-tools-toggle-btn"
              aria-expanded={rightToolsOpen}
              aria-label={rightToolsOpen ? 'Hide Tools Sidebar' : 'Open Tools Sidebar'}
              title="Toggle Tools Sidebar (Commands, Filmstrip, Checkpoints, Region Snip)"
              onClick={() => setRightToolsOpen((v) => !v)}
            >
              {rightToolsOpen ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
              <span>{t('topbar.tools')}</span>
              {(filmstripOpen ||
                checkpointsOpen ||
                computerMode ||
                botComputerState?.active ||
                Boolean(isolateWorktreeByConv[activeConvId])) && <span className="bot-dot" />}
            </button>
            </>
            )}
          </div>
        </header>

        {updateInfo?.has_update && !updateBannerDismissed && (
          <div className="update-banner" data-testid="update-available-banner">
            <Download size={15} />
            <span>
              <strong>Update v{updateInfo.latest_version} ready</strong>
              {(() => {
                const summary = formatUpdateNotesSummary(updateInfo.notes, 130);
                return summary ? ` — ${summary}` : ' — Restart & apply seamlessly';
              })()}
            </span>
            <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
              <button
                type="button"
                className="pill-btn primary"
                data-testid="update-restart-btn"
                disabled={installingUpdate}
                onClick={() => void handleInstallUpdate()}
              >
                {installingUpdate ? 'Updating...' : 'Restart & Update'}
              </button>
              <button
                type="button"
                className="pill-btn"
                data-testid="update-dismiss-btn"
                aria-label="Dismiss update notification"
                onClick={() => setUpdateBannerDismissed(true)}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        {bgNotifications.map((notif) => (
          <div
            key={notif.convId}
            className={`bg-run-toast ${notif.status}`}
            data-testid="bg-run-notification"
          >
            <span className="badge">
              {notif.status === 'waiting_approval'
                ? 'Approval Needed'
                : notif.status === 'waiting_handover'
                  ? 'Handover Needed'
                  : notif.status === 'waiting_choice'
                    ? 'Choice Needed'
                    : notif.status === 'completed'
                      ? 'Completed'
                      : 'Failed'}
            </span>
            <span style={{ fontWeight: 600 }}>{notif.title}</span>
            {notif.preview && <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{notif.preview}</span>}
            <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
              <button
                type="button"
                className="pill-btn primary"
                data-testid={`bg-notif-open-${notif.convId}`}
                onClick={() => {
                  const targetConv = conversations.find((c) => c.id === notif.convId) || {
                    id: notif.convId,
                    title: notif.title,
                  };
                  setBgNotifications((prev) => prev.filter((n) => n.convId !== notif.convId));
                  void handleSelectConversation(targetConv);
                }}
              >
                Open Chat
              </button>
              <button
                type="button"
                className="pill-btn"
                aria-label="Dismiss background notification"
                onClick={() => setBgNotifications((prev) => prev.filter((n) => n.convId !== notif.convId))}
              >
                <X size={12} />
              </button>
            </div>
          </div>
        ))}

        {exportStatusMsg && (
          <div className="bg-run-toast completed" data-testid="export-html-status">
            <FileDown size={14} />
            <span className="privacy-sensitive">{exportStatusMsg}</span>
            <button
              type="button"
              className="pill-btn"
              style={{ marginLeft: 'auto' }}
              aria-label="Close export notice"
              onClick={() => setExportStatusMsg('')}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {worktreeNotice && (
          <div className="bg-run-toast completed" data-testid="worktree-notice-banner">
            <GitBranch size={14} />
            <span>{worktreeNotice}</span>
            <button
              type="button"
              className="pill-btn"
              style={{ marginLeft: 'auto' }}
              aria-label="Close worktree notice"
              onClick={() => setWorktreeNotice('')}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {(() => {
          const activeWt =
            worktrees.find((w) => w.conversation_id === activeConvId) ||
            (worktrees.length > 0 && isolateWorktreeByConv[activeConvId] ? worktrees[0] : null);
          if (!activeWt || !workspaceRoot) return null;
          return (
            <div className="worktree-active-bar" data-testid="worktree-active-badge">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                <GitBranch size={14} color="var(--accent-blue)" />
                <strong style={{ fontSize: 12 }}>Worktree: {activeWt.branch}</strong>
                <span style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'var(--font-mono)' }}>
                  {activeWt.worktree_path}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                <button
                  type="button"
                  className="pill-btn primary"
                  style={{ minHeight: 24, fontSize: 11.5 }}
                  data-testid="worktree-merge-btn"
                  disabled={worktreeBusy !== null}
                  onClick={() => void handleMergeWorktree(activeWt)}
                >
                  <GitMerge size={12} /> Merge
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ minHeight: 24, fontSize: 11.5 }}
                  data-testid="worktree-discard-btn"
                  disabled={worktreeBusy !== null}
                  onClick={() => void handleDiscardWorktree(activeWt)}
                >
                  <Trash2 size={12} /> Discard
                </button>
              </div>
            </div>
          );
        })()}

        {client && checkpointsOpen && (
          <CheckpointsDrawer
            open={checkpointsOpen}
            client={client}
            workspaceRoot={workspaceRoot}
            onClose={() => setCheckpointsOpen(false)}
            onRestored={() => {
              setCodeRefreshNonce((n) => n + 1);
              if (workspaceRoot) void refreshWorkspaceTree(client, workspaceRoot);
            }}
          />
        )}

        {externalEdits.length > 0 && (
          <div className="external-edits-banner" data-testid="external-edits-banner" role="status">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
              <span className="badge blue">External Edits ({externalEdits.length})</span>
              <span style={{ fontSize: 12 }}>
                Modified on disk:{' '}
                <code style={{ fontFamily: 'var(--font-mono)' }}>
                  {externalEdits.map((e) => e.path).join(', ')}
                </code>
              </span>
            </div>
            <div style={{ display: 'flex', gap: 6, marginLeft: 'auto', flexShrink: 0 }}>
              <button
                type="button"
                className="pill-btn primary"
                style={{ minHeight: 25, fontSize: 11.5 }}
                data-testid="external-edit-include-btn"
                onClick={() => void handleIncludeExternalEdits()}
              >
                Include in Context
              </button>
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 25, fontSize: 11.5 }}
                data-testid="external-edit-dismiss-btn"
                onClick={() => void handleDismissExternalEdits()}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        <div
          ref={workspaceSplitRef}
          className={`workspace-split ${isResizingSplit ? 'split-resizing' : ''}`}
          style={
            {
              '--code-panel-width': `${codePanelWidth}px`,
              '--code-panel-height': `${codePanelHeight}px`,
            } as React.CSSProperties
          }
        >
          <div className="chat-column">
            {view === 'chat' && (
              <>
                {client && phoneDockOpen && !isAndroidMobile && (
                  <div className="browser-dock-wrap" data-testid="phone-dock-host">
                    <PhoneDockBar
                      client={client}
                      status={phoneStatus}
                      onStatusChange={setPhoneStatus}
                      onScreenCaptured={(dataUrl, summary) => {
                        setCurrentAttachments((prev) => [
                          ...prev,
                          {
                            name: 'phone-screen.jpg',
                            size: dataUrl.length,
                            kind: 'image' as const,
                            mime_type: 'image/jpeg',
                            content: dataUrl,
                          },
                        ]);
                        setRunStatusText(summary);
                      }}
                      onClose={() => setPhoneDockOpen(false)}
                    />
                  </div>
                )}
                {isAndroidMobile && phoneDockOpen && (
                  <div className="mobile-mesh-remote-bar" data-testid="mobile-mesh-remote-bar">
                    <span>
                      {phoneStatus && phoneStatus.devices.some((d) => d.preferred_transport !== 'offline')
                        ? t('mobile.pcConnected')
                        : t('mobile.pcDisconnected')}
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {typeof (window as any)?.GeminiMinisAndroid?.openQrScanner === 'function' && (
                        <button
                          type="button"
                          className="pill-btn primary"
                          style={{ minHeight: 26, fontSize: 11.5 }}
                          data-testid="mobile-scan-qr-btn"
                          onClick={() => (window as any).GeminiMinisAndroid.openQrScanner()}
                        >
                          {t('mobile.scanQr')}
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 24, height: 24 }}
                        aria-label="Close PC Remote"
                        onClick={() => setPhoneDockOpen(false)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  </div>
                )}
                {isAndroidMobile && voiceLiveOpen && (
                  <div className="browser-dock-wrap" data-testid="voice-live-host">
                    <VoiceLivePanel
                      open={voiceLiveOpen}
                      client={client}
                      activeRunId={activeRunId}
                      disableTts={Boolean(
                        computerMode ||
                          botComputerState?.active ||
                          botComputerState?.skydive_live ||
                          skydiveStandaloneOpen,
                      )}
                      latestAssistantId={
                        [...messages].reverse().find((m) => m.role === 'assistant')?.id || null
                      }
                      latestAssistantText={
                        [...messages].reverse().find((m) => m.role === 'assistant')?.content || null
                      }
                      voiceModel={voiceModelRef.current}
                      voiceName={voiceNameRef.current}
                      onTranscriptSend={async (spokenText) => {
                        await handleSendRef.current(undefined, spokenText);
                      }}
                      onBargeInStop={() => {
                        const rid = activeRunIdRef.current || activeRunId;
                        if (rid && client) {
                          void client
                            .steerRun(rid, 'Pause current action and listen for updated instruction.')
                            .catch(() => {});
                        }
                      }}
                      onClose={() => setVoiceLiveOpen(false)}
                    />
                  </div>
                )}
                {client && filmstripOpen && (
                  <div className="filmstrip-drawer-wrap" data-testid="action-filmstrip-host">
                    <ActionFilmstripDrawer
                      client={client}
                      runId={activeRunId || lastRunId || null}
                      open={filmstripOpen}
                      onClose={() => setFilmstripOpen(false)}
                      liveEvents={runEvents}
                    />
                  </div>
                )}
                <div className={`chat-stage ${isHomeEmpty ? 'empty-stage' : ''}`}>
                  <div className="reading-column">
                    {isHomeEmpty ? (
                      <div className="hero-bot-stage">
                        <div className="hero-bot-backdrop">
                          <GeminiBot3D
                            shape={activeBotAvatar.shape}
                            finish={normalizeBotFinish(activeBotAvatar.finish)}
                            mood={activeBotMood}
                            size={128}
                            interactive
                            label={
                              selectedBotId === 'direct_model'
                                ? `${t('composer.directAi')} — ${formatModelDisplayName(selectedModelId, activeModelMeta)}`
                                : `${activeBot?.name || 'Gemini'}`
                            }
                          />
                        </div>
                        <span className="badge" data-testid="hero-bot-name" style={{ marginTop: 6 }}>
                          {selectedBotId === 'direct_model'
                            ? `${t('composer.directAi')} · ${formatModelDisplayName(selectedModelId, activeModelMeta)}`
                            : activeBot?.name || 'Gemini'}
                        </span>
                        <h1>{t('chat.heroTitle')}</h1>
                        <p>{t('chat.heroSubtitle')}</p>
                        {runStatusText && (
                          <div
                            className={`hero-status-pill ${runStatusState === 'error' ? 'error' : ''}`}
                            data-testid="hero-status-notice"
                            style={{
                              marginTop: 10,
                              fontSize: 12.5,
                              padding: '6px 12px',
                              borderRadius: 999,
                              border: '1px solid var(--border)',
                              background: 'var(--chrome)',
                              color: runStatusState === 'error' ? 'var(--danger)' : 'var(--accent-blue)',
                            }}
                          >
                            {runStatusText}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="messages-viewport-wrap">
                        <div
                          className="messages-scroll"
                          ref={messagesScrollRef}
                          onScroll={handleMessagesScroll}
                          onWheel={handleMessagesWheel}
                        >
                          {messages.map((m) =>
                            m.role === 'user' ? (
                              <div key={m.id} className="msg-user" data-msg-id={m.id}>
                                <div className="msg-user-text">
                                  {splitContextAndBotMentions(m.content, botNamesList).map((part, pIdx) =>
                                    part.kind === 'bot_mention' ? (
                                      <span key={pIdx} className="mention-bot-blue">
                                        {part.text}
                                      </span>
                                    ) : part.kind === 'context_tag' ? (
                                      <span key={pIdx} className="mention-context-chip">
                                        {part.text}
                                      </span>
                                    ) : (
                                      <React.Fragment key={pIdx}>{part.text}</React.Fragment>
                                    ),
                                  )}
                                </div>
                                {m.attachments && m.attachments.length > 0 && (
                                  <>
                                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 6 }}>
                                      Attached: {m.attachments.map((a) => `${a.name} (${Math.max(1, Math.ceil(a.size / 1024))} KB)`).join(', ')}
                                    </div>
                                    {m.attachments.some((a) => a.preview_url) && (
                                      <div className="msg-image-grid">
                                        {m.attachments.map(
                                          (a, idx) =>
                                            a.preview_url && (
                                              <img
                                                key={idx}
                                                src={a.preview_url}
                                                alt={a.name}
                                                className="msg-image-preview"
                                              />
                                            ),
                                        )}
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>
                            ) : (() => {
                              const msgTelemetry = runTelemetryByMsgId[m.id];
                              const showThinkingDrawer = Boolean(
                                m.streaming ||
                                  m.reasoning_summary?.trim() ||
                                  msgTelemetry ||
                                  m.tokens_per_sec ||
                                  m.ttft_ms ||
                                  m.total_ms ||
                                  m.usage,
                              );
                              return (
                              <div key={m.id} className="msg-assistant">
                                {showThinkingDrawer && (
                                  <ThinkingDrawer
                                    reasoning={m.reasoning_summary}
                                    isStreaming={Boolean(m.streaming)}
                                    activeStepText={m.streaming ? runStatusText : ''}
                                    modelId={msgTelemetry?.modelId ?? m.model_id ?? null}
                                    reasoningEffort={msgTelemetry?.reasoningEffort ?? m.reasoning_effort ?? null}
                                    effortStatus={msgTelemetry?.effortStatus ?? null}
                                    effortApplied={msgTelemetry?.effortApplied ?? null}
                                    contextBuildMs={msgTelemetry?.contextBuildMs ?? null}
                                    routingMs={msgTelemetry?.routingMs ?? null}
                                    adaptiveMode={Boolean(msgTelemetry?.adaptiveMode ?? m.adaptive_mode)}
                                    tokensPerSec={msgTelemetry?.tokensPerSec ?? m.tokens_per_sec ?? null}
                                    ttftMs={msgTelemetry?.ttftMs ?? m.ttft_ms ?? null}
                                    thinkingMs={msgTelemetry?.thinkingMs ?? m.thinking_ms ?? null}
                                    llmMs={msgTelemetry?.llmMs ?? m.llm_ms ?? null}
                                    toolMs={msgTelemetry?.toolMs ?? m.tool_ms ?? null}
                                    totalMs={msgTelemetry?.totalMs ?? m.total_ms ?? null}
                                    providerTier={msgTelemetry?.providerTier ?? m.usage?.provider_tier ?? null}
                                    failoverCount={msgTelemetry?.failoverCount ?? m.usage?.failover_count ?? null}
                                    cachedTokens={msgTelemetry?.cachedTokens ?? m.usage?.cached_tokens ?? null}
                                    upstreamLatencyMs={
                                      msgTelemetry?.upstreamLatencyMs ?? m.usage?.upstream_latency_ms ?? null
                                    }
                                    usage={msgTelemetry?.usage ?? m.usage ?? null}
                                    steps={msgTelemetry?.steps || []}
                                    startedAtMs={msgTelemetry?.startedAtMs ?? null}
                                  />
                                )}
                                {m.content && (
                                  <MemoizedMarkdownContent
                                    content={m.content}
                                    streaming={Boolean(m.streaming)}
                                    botNames={botNamesList}
                                  />
                                )}
                                {m.folder_tree && (
                                  <FolderTreeViewer
                                    tree={m.folder_tree}
                                    onOpenFile={(rel) => {
                                      setActiveCodeFile(rel);
                                      setCodePanelOpen(true);
                                    }}
                                  />
                                )}
                                {m.generated_images && m.generated_images.length > 0 && (
                                  <ImageGenerationCard
                                    images={m.generated_images}
                                    resolveUrl={resolveRuntimeImageUrl}
                                    workspaceRoot={workspaceRoot}
                                    onRegenerate={(prompt) => void handleSend(undefined, `/image ${prompt}`)}
                                    onSaveToProject={async (img) => {
                                      if (!client) return;
                                      const res = await client.saveGeneratedImage({
                                        filename: img.filename,
                                        workspace_root: workspaceRoot,
                                      });
                                      if (workspaceRoot) {
                                        void refreshWorkspaceTree(client, workspaceRoot);
                                      }
                                      return res.saved_path;
                                    }}
                                  />
                                )}
                                {!m.streaming && m.worker_reports && m.worker_reports.length > 0 && (
                                  <details className="worker-reports-panel" data-testid="worker-reports-panel" open>
                                    <summary className="panel-details-summary">
                                      <Users size={13} />
                                      <span>Team Bot Reports ({m.worker_reports.length})</span>
                                    </summary>
                                    <div className="worker-reports-list">
                                      {m.worker_reports.map((rep, rIdx) => {
                                        const targetName = rep.bot_name || rep.bot_slug || rep.bot_id || 'Worker';
                                        const repSlugLower = (rep.bot_slug || '').toLowerCase();
                                        const callerName = rep.caller_bot_name || m.bot_name || activeBot?.name || 'Gemini';
                                        const rawAskedGoal = (rep.delegated_goal || rep.goal || '').replace(/\s+/g, ' ').trim();
                                        const askedGoal =
                                          rawAskedGoal.length > 160 ? `${rawAskedGoal.slice(0, 157)}...` : rawAskedGoal;
                                        const joinText = rep.joined_notice || `${targetName} joined the conversation`;
                                        const stopped = ['running', 'canceled', 'cancelled', 'stopped'].includes(rep.status || '');
                                        const failed = rep.status === 'failed';
                                        const reportBody = sanitizeDisplayError(rep.report || rep.summary || '');
                                        const matchedBot = bots.find(
                                          (b) =>
                                            (rep.bot_id && b.id === rep.bot_id) ||
                                            (repSlugLower && b.slug.toLowerCase() === repSlugLower) ||
                                            b.name.toLowerCase() === targetName.toLowerCase(),
                                        );
                                        const repAvatar = matchedBot
                                          ? avatarMap[matchedBot.id] || getDefaultAvatarForBot(matchedBot.id, matchedBot.role)
                                          : getDefaultAvatarForBot(rep.bot_id || rep.bot_slug || targetName);

                                        return (
                                          <div key={rep.task_id || rIdx} className="worker-report-card">
                                            <div className="bot-ping-header" data-testid="bot-ping-header">
                                              <strong>{callerName}</strong>{' '}
                                              <span className="bot-ping-arrow">&rarr;</span>{' '}
                                              <span className="mention-bot-blue">@{targetName}</span>
                                              {rep.phase && <span className="badge blue" style={{ marginLeft: 6 }}>{rep.phase}</span>}
                                              {askedGoal && <span className="bot-ping-goal">: {askedGoal}</span>}
                                            </div>
                                            <div className="bot-join-banner" data-testid="bot-join-banner">
                                              <Bot size={13} />
                                              <span>{joinText}</span>
                                            </div>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', flexWrap: 'wrap', minWidth: 0 }}>
                                              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                                                <GeminiBot3D
                                                  shape={repAvatar.shape}
                                                  finish={normalizeBotFinish(repAvatar.finish)}
                                                  mood="happy"
                                                  size={26}
                                                />
                                                <span className="badge">{targetName}</span>
                                                {rep.role && <span className="team-pill-badge">{rep.role}</span>}
                                                {rep.mode && (
                                                  <span className={`team-pill-badge ${rep.mode === 'implement' ? 'mode-implement' : rep.mode === 'review' ? 'mode-review' : ''}`}>
                                                    {rep.mode}
                                                  </span>
                                                )}
                                                {rep.review_status && rep.review_status !== 'pending' && (
                                                  <span className={`team-pill-badge ${rep.review_status === 'approved' ? 'verdict-approved' : 'verdict-changes'}`}>
                                                    {rep.review_status === 'approved' ? 'Approved' : 'Revision requested'}
                                                  </span>
                                                )}
                                              </div>
                                              <span className={stopped || failed ? 'badge' : 'badge ok'} style={{ flexShrink: 0 }}>
                                                {stopped ? 'Stopped' : failed ? 'Failed' : rep.rounds && rep.rounds > 1 ? `Reported (Rev #${rep.rounds})` : 'Reported'}
                                              </span>
                                            </div>
                                            {Array.isArray(rep.changed_files) && rep.changed_files.length > 0 && (
                                              <div className="team-pill-row">
                                                {rep.changed_files.slice(0, 6).map((cf) => (
                                                  <span key={cf} className="team-pill-badge">{cf}</span>
                                                ))}
                                              </div>
                                            )}
                                            {reportBody && (
                                              <MemoizedMarkdownContent
                                                content={reportBody}
                                                streaming={false}
                                                botNames={botNamesList}
                                                className="reading-prose worker-report-markdown"
                                                testId="worker-report-markdown"
                                              />
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </details>
                                )}
                                {m.citations && m.citations.length > 0 && (
                                  <details className="citations-panel" data-testid="citations-panel" open>
                                    <summary className="panel-details-summary">
                                      <Globe size={13} />
                                      <span>Searched Sites &amp; Results ({m.citations.length})</span>
                                    </summary>
                                    <div className="citations-list">
                                      {m.citations.map((cit, cIdx) => {
                                        let fallbackDomain = 'web';
                                        try {
                                          fallbackDomain = new URL(cit.canonical_url).hostname.replace(/^www\./, '') || 'web';
                                        } catch {
                                          fallbackDomain = 'web';
                                        }
                                        const citDomain = cit.domain || fallbackDomain;
                                        const citExcerpt = cit.excerpt || cit.verified_excerpt || cit.snippet;
                                        return (
                                          <div key={`${cit.canonical_url}:${cIdx}`} className="citation-card">
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                                              <span className="badge">{citDomain}</span>
                                              {cit.provider && <span className="badge">{cit.provider}</span>}
                                              <a
                                                href={cit.canonical_url}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="citation-title-link"
                                              >
                                                <span>{cit.title || cit.canonical_url}</span>
                                                <ExternalLink size={11} />
                                              </a>
                                            </div>
                                            {citExcerpt && (
                                              <div className="citation-excerpt">
                                                {citExcerpt}
                                              </div>
                                            )}
                                            {cit.access_note && (
                                              <div className="citation-url" style={{ opacity: 0.78 }}>
                                                {cit.access_note}
                                              </div>
                                            )}
                                            <div className="citation-url">{cit.canonical_url}</div>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </details>
                                )}
                                {m.content && !m.streaming && (
                                  <div className="msg-assistant-tools">
                                    {speakingError?.msgId === m.id && (
                                      <span
                                        className="voice-error-text"
                                        data-testid={`voice-error-${m.id}`}
                                        style={{ fontSize: 11.5, color: 'var(--danger)', marginRight: 'auto' }}
                                      >
                                        {speakingError.error}
                                      </span>
                                    )}
                                    <button
                                      type="button"
                                      className={`msg-speak-btn ${messageFeedback[m.id]?.vote === 'up' ? 'speaking' : ''}`}
                                      data-testid={`feedback-up-${m.id}`}
                                      title="Helpful response (reinforces learned instincts)"
                                      onClick={() => void handleVoteMessageFeedback(m.id, 'up')}
                                    >
                                      <ThumbsUp size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className={`msg-speak-btn ${messageFeedback[m.id]?.vote === 'down' ? 'speaking' : ''}`}
                                      data-testid={`feedback-down-${m.id}`}
                                      title="Needs improvement (creates learned lesson)"
                                      onClick={() => void handleVoteMessageFeedback(m.id, 'down')}
                                    >
                                      <ThumbsDown size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      className="msg-speak-btn"
                                      data-testid={`export-html-msg-${m.id}`}
                                      onClick={() => void handleExportMessageHtml(m)}
                                      title="Export response as XSS-safe HTML Slides / Report"
                                    >
                                      <FileDown size={12} /> Export Slides / HTML
                                    </button>
                                    <button
                                      type="button"
                                      className={`msg-speak-btn ${speakingMessageId === m.id ? 'speaking' : ''}`}
                                      data-testid={`speak-msg-${m.id}`}
                                      onClick={() => void speakAssistantText(m.id, m.content)}
                                    >
                                      {speakingMessageId === m.id ? (
                                        <>
                                          <VolumeX size={12} /> Stop Voice
                                        </>
                                      ) : (
                                        <>
                                          <Volume2 size={12} /> Listen
                                        </>
                                      )}
                                    </button>
                                  </div>
                                )}
                                  {feedbackNoteMsgId === m.id && (
                                    <div className="feedback-note-bar" data-testid={`feedback-note-bar-${m.id}`}>
                                      <input
                                        type="text"
                                        className="studio-input compact"
                                        style={{ flex: 1 }}
                                        placeholder="Optional: what should the agent learn for next time?"
                                        value={feedbackNoteDraft}
                                        onChange={(e) => setFeedbackNoteDraft(e.target.value)}
                                        onKeyDown={(e) => {
                                          if (e.key === 'Enter') {
                                            e.preventDefault();
                                            void handleSubmitFeedbackNote(m.id);
                                          } else if (e.key === 'Escape') {
                                            setFeedbackNoteMsgId(null);
                                          }
                                        }}
                                      />
                                      <button
                                        type="button"
                                        className="pill-btn primary"
                                        onClick={() => void handleSubmitFeedbackNote(m.id)}
                                      >
                                        Save Lesson
                                      </button>
                                    </div>
                                  )}
                              </div>
                              );
                            })(),
                          )}

                          {Object.values(activeImageGenByConv[activeConvId] ?? {}).map((imgJob) => (
                            <ImageGenerationCard
                              key={imgJob.id}
                              job={imgJob}
                              resolveUrl={resolveRuntimeImageUrl}
                              workspaceRoot={workspaceRoot}
                              onRegenerate={(prompt) => void handleSend(undefined, `/image ${prompt}`)}
                              onSaveToProject={async (img) => {
                                if (!client) return;
                                const res = await client.saveGeneratedImage({
                                  filename: img.filename,
                                  workspace_root: workspaceRoot,
                                });
                                if (workspaceRoot) {
                                  void refreshWorkspaceTree(client, workspaceRoot);
                                }
                                return res.saved_path;
                              }}
                            />
                          ))}

                          <LivePlanAndSubagents
                            planSteps={livePlanSteps}
                            subagents={liveSubagents}
                            mailboxMessages={liveTeamMailbox}
                            bots={bots}
                            avatarMap={avatarMap}
                            defaultCallerName={activeBot?.name || 'Gemini'}
                            councilMode={effectiveCouncilMode}
                            councilVerdict={councilVerdict}
                          />

                          {activeWorkspaceArtifacts.map((art) => (
                            <ArtifactReviewPanel
                              key={art.id}
                              artifact={art}
                              busy={artifactBusy}
                              onReview={(id, dec, note) => void handleReviewWorkspaceArtifact(id, dec, note)}
                            />
                          ))}

                          {pendingApproval && (
                            <ApprovalCard approval={pendingApproval} onDecide={handleApprovalDecision} />
                          )}
                          {pendingChoice && (
                            <UserChoiceCard
                              choice={pendingChoice}
                              busy={choiceBusy}
                              onSubmit={(p) => void handleUserChoiceSubmit(p)}
                            />
                          )}

                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, maxWidth: '100%' }}>
                            {(runStatusState !== 'idle' || runStatusText) && (
                              <GeminiBot3D
                                shape={activeBotAvatar.shape}
                                finish={normalizeBotFinish(activeBotAvatar.finish)}
                                mood={activeBotMood}
                                size={36}
                              />
                            )}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <ActivityVisualizer
                                state={visualizerStatusState}
                                statusText={runStatusText}
                                recentEvents={runEvents}
                                focusText={liveFocus}
                                planSteps={livePlanSteps}
                              />
                            </div>
                          </div>
                          <div ref={messagesEndRef} />
                        </div>
                        {showJumpToBottom && (
                          <button
                            type="button"
                            className="jump-to-bottom-btn"
                            data-testid="jump-to-bottom-btn"
                            onClick={() => scrollMessagesToBottom(true)}
                          >
                            <ChevronDown size={14} /> Jump to latest
                          </button>
                        )}
                      </div>
                    )}

                    <div
                      className={`composer-shell ${dragOverComposer ? 'drag-active' : ''}`}
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOverComposer(true);
                      }}
                      onDragLeave={() => setDragOverComposer(false)}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDragOverComposer(false);
                        if (e.dataTransfer?.files?.length) {
                          processAttachedFiles(e.dataTransfer.files);
                        }
                      }}
                    >
                      <ChatFreezeOverlay />
                      {queuedRuns.length > 0 && (
                        <div className="chat-queue-bar" data-testid="chat-queue-bar">
                          <span className="badge" style={{ flexShrink: 0 }}>
                            Queued ({queuedRuns.length})
                          </span>
                          <div className="chat-queue-items">
                            {queuedRuns.map((qItem, qIdx) => (
                              <span
                                key={qItem.run_id}
                                className="chat-queue-chip"
                                data-testid={`queued-run-${qItem.run_id}`}
                              >
                                <span className="chat-queue-pos">#{qItem.position ?? qIdx + 1}</span>
                                <span className="chat-queue-text" title={qItem.goal}>
                                  {qItem.goal}
                                </span>
                                <button
                                  type="button"
                                  className="attachment-remove-btn"
                                  data-testid={`cancel-queued-run-${qItem.run_id}`}
                                  aria-label={`Cancel queued task ${qItem.goal}`}
                                  onClick={() => void handleCancelQueuedRun(qItem.run_id, activeConvId)}
                                >
                                  <X size={11} />
                                </button>
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      {(() => {
                        const convCloudRuns = cloudRunsList.filter(
                          (r) => !activeConvId || r.conversation_id === activeConvId,
                        );
                        const reconnectingRun = convCloudRuns.find((r) => !finishedRunIdsRef.current.has(r.local_run_id) && r.status === 'reconnecting');
                        const runningCloudRun = convCloudRuns.find((r) => !finishedRunIdsRef.current.has(r.local_run_id) && r.status === 'running');
                        const failedCloudRun = convCloudRuns.find(
                          (r) =>
                            r.status === 'failed' &&
                            Boolean(r.error_message) &&
                            !dismissedFailedCloudIds.includes(r.cloud_run_id),
                        );
                        const patchRun = convCloudRuns.find((r) =>
                          r.pending_patches.some((p) => p.status === 'pending'),
                        );
                        const latestRunWithEdits = convCloudRuns.find(
                          (r) => r.pending_patches && r.pending_patches.length > 0,
                        );
                        const pendingPatchCount = patchRun
                          ? patchRun.pending_patches.filter((p) => p.status === 'pending').length
                          : 0;
                        const appliedPatchList = latestRunWithEdits
                          ? latestRunWithEdits.pending_patches.filter((p) => p.status === 'applied')
                          : [];
                        const activePatchFiles = patchRun
                          ? patchRun.pending_patches
                              .filter((p) => p.status === 'pending')
                              .map((p) => p.path)
                          : appliedPatchList.map((p) => p.path);
                        const shouldShow = Boolean(
                          browserOffline ||
                            reconnectingRun ||
                            runningCloudRun ||
                            failedCloudRun ||
                            pendingPatchCount > 0 ||
                            cloudSyncNotice,
                        );
                        if (!shouldShow) return null;
                        const bannerText = cloudSyncNotice
                          ? cloudSyncNotice
                          : pendingPatchCount > 0 && patchRun
                            ? `${pendingPatchCount} Cloud code edit(s) ready to apply`
                            : failedCloudRun && !runningCloudRun && !reconnectingRun
                              ? `Cloud Run failed: ${sanitizeDisplayError(failedCloudRun.error_message || 'Unknown error')}`
                              : browserOffline || reconnectingRun
                                ? runningCloudRun || reconnectingRun
                                  ? 'Connection interrupted. Cloud status will sync on reconnect.'
                                  : 'Offline. Local tasks require this PC to stay on.'
                                : appliedPatchList.length > 0
                                  ? `Running in Cloud (${appliedPatchList.length} edit(s) auto-applied)`
                                  : 'Cloud accepted this task. Results sync when you reconnect.';
                        return (
                          <div
                            className={`cloud-sync-banner ${browserOffline || reconnectingRun || (failedCloudRun && !runningCloudRun) ? 'offline' : ''}`}
                            data-testid="cloud-sync-banner"
                          >
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0, flexWrap: 'wrap' }}>
                              <Cloud size={14} style={{ flexShrink: 0 }} />
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {bannerText}
                              </span>
                              {activePatchFiles.slice(0, 3).map((fp) => (
                                <button
                                  key={fp}
                                  type="button"
                                  className="pill-btn"
                                  style={{ minHeight: 20, fontSize: 10.5, padding: '0 6px' }}
                                  title={fp}
                                  onClick={() => {
                                    setActiveCodeFile(fp);
                                    setCodePanelOpen(true);
                                  }}
                                >
                                  {fp.split('/').pop() || fp}
                                </button>
                              ))}
                            </span>
                            <div className="cloud-sync-banner-actions">
                              {client && (
                                <button
                                  type="button"
                                  className="pill-btn"
                                  style={{ minHeight: 24, fontSize: 11.5, padding: '0 8px' }}
                                  data-testid="cloud-sync-now-btn"
                                  disabled={cloudSyncing}
                                  onClick={() => void triggerCloudSync(client, false)}
                                >
                                  <RefreshCw size={12} /> {t('composer.cloudSync')}
                                </button>
                              )}
                              {failedCloudRun && !runningCloudRun && (
                                <button
                                  type="button"
                                  className="pill-btn"
                                  style={{ minHeight: 24, fontSize: 11.5, padding: '0 8px' }}
                                  data-testid="cloud-dismiss-failed-btn"
                                  onClick={() =>
                                    setDismissedFailedCloudIds((prev) =>
                                      prev.includes(failedCloudRun.cloud_run_id)
                                        ? prev
                                        : [...prev, failedCloudRun.cloud_run_id],
                                    )
                                  }
                                >
                                  Dismiss
                                </button>
                              )}
                              {patchRun && pendingPatchCount > 0 && (
                                <>
                                  <button
                                    type="button"
                                    className="pill-btn primary"
                                    style={{ minHeight: 24, fontSize: 11.5, padding: '0 9px' }}
                                    data-testid="cloud-apply-patches-btn"
                                    disabled={cloudSyncing}
                                    onClick={() => void handleApplyCloudPatches(patchRun.cloud_run_id, false)}
                                  >
                                    Apply ({pendingPatchCount})
                                  </button>
                                  <button
                                    type="button"
                                    className="pill-btn"
                                    style={{ minHeight: 24, fontSize: 11.5, padding: '0 8px' }}
                                    data-testid="cloud-reject-patches-btn"
                                    disabled={cloudSyncing}
                                    onClick={() => void handleApplyCloudPatches(patchRun.cloud_run_id, true)}
                                  >
                                    Dismiss
                                  </button>
                                </>
                              )}
                            </div>
                          </div>
                        );
                      })()}

                      {!isSignedIn && selectedProviderId === 'gemini_studio' && (
                        <div className="auth-gate-bar" data-testid="auth-required-banner">
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                            <Lock size={13} />
                            <span>{t('composer.signInRequired')}</span>
                          </span>
                          <button
                            type="button"
                            className="pill-btn primary"
                            style={{ minHeight: 26, fontSize: 11.5, padding: '0 10px' }}
                            onClick={() => setShowGoogleAuthModal(true)}
                          >
                            {t('nav.signIn')}
                          </button>
                        </div>
                      )}

                      {attachments.length > 0 && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                          {attachments.map((a, idx) => (
                            <span key={idx} className="attachment-pill">
                              {a.kind === 'image' ? (
                                <img src={a.content} alt={a.name} className="attachment-thumb" />
                              ) : (
                                <ImageIcon size={12} style={{ color: 'var(--text-muted)', display: 'none' }} />
                              )}
                              <span>
                                {a.name} ({Math.max(1, Math.ceil(a.size / 1024))} KB)
                              </span>
                              <button
                                type="button"
                                className="attachment-remove-btn"
                                aria-label={`Remove ${a.name}`}
                                onClick={() => setCurrentAttachments((prev) => prev.filter((_, i) => i !== idx))}
                              >
                                <X size={12} />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}

                      {(nightshiftMode || imageMode || autoVerify) && (
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                          {nightshiftMode && (
                            <span className="composer-mode-chip" data-testid="nightshift-mode-active-chip">
                              <Moon size={11} /> {t('composer.nightshift')}
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Nightshift" onClick={() => setNightshiftMode(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                          {imageMode && (
                            <span className="composer-mode-chip" data-testid="image-mode-active-chip">
                              <ImageIcon size={11} /> {t('composer.image')}
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Image Mode" onClick={() => setImageMode(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                          {autoVerify && (
                            <span className="composer-mode-chip" data-testid="verify-mode-active-chip">
                              {t('composer.verify')}
                              <button type="button" className="attachment-remove-btn" aria-label="Exit Auto-Verify" onClick={() => setAutoVerify(false)}>
                                <X size={11} />
                              </button>
                            </span>
                          )}
                        </div>
                      )}

                      <div className="composer-mode-switches" data-testid="composer-mode-switches" role="group" aria-label="Execution Mode Switches">
                        <div className="composer-chat-task-toggle" data-testid="composer-chat-task-toggle" role="group" aria-label="Chat or Task Mode">
                          <button
                            type="button"
                            className={`composer-work-mode-btn ${!goalMode ? 'active' : ''}`}
                            aria-pressed={!goalMode}
                            data-testid="composer-mode-chat"
                            onClick={() => {
                              setGoalMode(false);
                              window.setTimeout(() => composerInputRef.current?.focus(), 20);
                            }}
                          >
                            {t('composer.chatMode')}
                          </button>
                          <button
                            type="button"
                            className={`composer-work-mode-btn ${goalMode ? 'active' : ''}`}
                            aria-pressed={goalMode}
                            data-testid="composer-mode-task"
                            onClick={() => {
                              setGoalMode(true);
                              setExecutionMode('execute');
                              window.setTimeout(() => composerInputRef.current?.focus(), 20);
                            }}
                          >
                            {t('composer.taskMode')}
                          </button>
                        </div>
                        <button
                          type="button"
                          className={`mode-switch-pill ${goalMode ? 'active' : ''}`}
                          aria-pressed={goalMode}
                          data-testid="mode-switch-goal"
                          title="Autonomous completion loop with checklists & verification (/goal)"
                          onClick={() => {
                            const next = !goalMode;
                            setGoalMode(next);
                            if (next) setExecutionMode('execute');
                            window.setTimeout(() => composerInputRef.current?.focus(), 20);
                          }}
                        >
                          <Target size={11} />
                          <span>{t('composer.goal')}</span>
                        </button>
                        <button
                          type="button"
                          className={`mode-switch-pill ${boostMode ? 'active' : ''}`}
                          aria-pressed={boostMode}
                          data-testid="mode-switch-boost"
                          title="Single-agent deep reasoning (upgrades Low/Medium to High) & edge-case verification (/boost)"
                          onClick={() => {
                            setBoostMode((v) => !v);
                            window.setTimeout(() => composerInputRef.current?.focus(), 20);
                          }}
                        >
                          <Zap size={11} />
                          <span>{t('composer.boost')}</span>
                        </button>
                        <button
                          type="button"
                          className={`mode-switch-pill ${teamworkMode ? 'active' : ''}`}
                          aria-pressed={teamworkMode}
                          data-testid="mode-switch-teamwork"
                          title="Live multi-bot delegation & peer review via agent_team_spawn / delegate_subagents (/teamwork)"
                          onClick={() => {
                            setTeamworkMode((v) => !v);
                            window.setTimeout(() => composerInputRef.current?.focus(), 20);
                          }}
                        >
                          <Users size={11} />
                          <span>{t('composer.teamwork')}</span>
                        </button>
                        <button
                          type="button"
                          className={`mode-switch-pill ${swarmMode ? 'active' : ''}`}
                          aria-pressed={swarmMode}
                          data-testid="mode-switch-swarm"
                          title="Parallel multi-lane execution & synthesis (/swarm)"
                          onClick={() => {
                            setSwarmMode((v) => !v);
                            window.setTimeout(() => composerInputRef.current?.focus(), 20);
                          }}
                        >
                          <Layers size={11} />
                          <span>{t('composer.swarm')}</span>
                        </button>
                        <button
                          type="button"
                          className={`mode-switch-pill ${councilMode ? 'active' : ''}`}
                          aria-pressed={councilMode}
                          data-testid="mode-switch-council"
                          title="Multi-perspective architectural debate & verdict (/council)"
                          onClick={() => {
                            setCouncilMode((v) => !v);
                            window.setTimeout(() => composerInputRef.current?.focus(), 20);
                          }}
                        >
                          <Scale size={11} />
                          <span>{t('composer.council')}</span>
                        </button>
                        <button
                          type="button"
                          className={`mode-switch-pill ${cloudMode ? 'active' : ''}`}
                          aria-pressed={cloudMode}
                          data-testid="mode-switch-cloud"
                          title={t('composer.cloudHelp')}
                          onClick={() => {
                            setCloudMode((enabled) => !enabled);
                            window.setTimeout(() => composerInputRef.current?.focus(), 20);
                          }}
                        >
                          <Cloud size={12} />
                          <span>{t('composer.cloud')}</span>
                        </button>
                      </div>
                      {cloudMode && (
                        <small className="composer-cloud-note" data-testid="composer-cloud-note">
                          {t('composer.cloudHelp')}
                        </small>
                      )}

                      <ChatComposer
                        key={activeConvId}
                        ref={composerInputRef}
                        convId={activeConvId}
                        initialDraft={currentDraft}
                        draftStoreRef={drafts}
                        className="composer-textarea"
                        placeholder={goalMode ? t('composer.taskPlaceholder') : t('composer.placeholder')}
                        computePalette={computeComposerPalette}
                        onSelectPaletteItem={handleSelectComposerPaletteItem}
                        onDraftPresenceChange={refreshDraft}
                        onSubmitDraft={handleComposerSubmit}
                        onPaste={handleComposerPaste}
                      />

                      <div className="composer-footer">
                        <div className="composer-controls">
                          <input
                            ref={fileInputRef}
                            type="file"
                            multiple
                            accept="image/*,.xlsx,.xls,.ods,.pdf,.docx,.zip,.txt,.md,.json,.ts,.tsx,.js,.jsx,.py,.rs,.html,.css,.scss,.yml,.yaml,.toml,.xml,.csv,.sql,.sh,.ps1,.log,.env,.c,.cpp,.h,.go,.java"
                            style={{ display: 'none' }}
                            onChange={handleAttachFile}
                          />
                          <button
                            type="button"
                            className="pill-btn"
                            style={{ minHeight: 29, fontSize: 12 }}
                            aria-label="Attach files or images"
                            data-testid="attach-file-btn"
                            onClick={() => fileInputRef.current?.click()}
                          >
                            <Paperclip size={13} /> {t('composer.attach')}
                          </button>

                          <button
                            type="button"
                            className={`pill-btn composer-image-btn ${imageMode ? 'active' : ''}`}
                            style={{ minHeight: 29, fontSize: 12 }}
                            aria-pressed={imageMode}
                            aria-label="Toggle Image Generation Mode"
                            data-testid="composer-image-btn"
                            title="Generate images (/image)"
                            onClick={() => {
                              setImageMode((v) => !v);
                              setExecutionMode('execute');
                              window.setTimeout(() => composerInputRef.current?.focus(), 20);
                            }}
                          >
                            <ImageIcon size={13} /> {t('composer.image')}
                          </button>

                          <StudioSelect
                            compact
                            placement="up"
                            ariaLabel="Execution Mode"
                            testId="execution-mode-select"
                            value={executionMode}
                            onChange={(val) => handleChangeExecutionMode(val as ExecutionMode)}
                            options={[
                              { value: 'execute', label: t('composer.execute') },
                              { value: 'plan_only', label: t('composer.planOnly') },
                            ]}
                          />

                          <StudioSelect
                            compact
                            placement="up"
                            ariaLabel="Permission Profile"
                      description={permissionProfile === 'full_access' ? 'Non-destructive actions run without prompting. Destructive OS and secret protections remain enforced.' : undefined}
                            testId="permission-profile-select"
                            value={permissionProfile}
                            onChange={(val) => handleChangePermissionProfile(val as PermissionProfile)}
                            options={[
                              { value: 'ask_every_time', label: t('composer.askEveryTime') },
                              { value: 'auto_approve', label: t('composer.autoApprove') },
                              { value: 'full_access', label: t('composer.fullAccess') },
                            ]}
                          />
                    {policyRequest && policyRequest.run === activeRunId && policyRequest.conv === activeConvId && (
                      <span role="status">
                        {policyRequest.failed ? 'Update failed' : 'Applying'} {policyRequest.patch.permission_profile ?? policyRequest.patch.execution_mode}
                        {policyRequest.failed && <button type="button" onClick={() => requestPolicy(policyRequest.patch)}>Retry</button>}
                      </span>
                    )}

                          <div ref={modelPopoverRef} style={{ position: 'relative' }}>
                            <button
                              type="button"
                              className="pill-btn"
                              style={{ minHeight: 29, fontSize: 12 }}
                              data-testid="composer-model-btn"
                              onClick={() => setShowModelPopover(!showModelPopover)}
                              title="Switch Studio model"
                            >
                              <ModelBrandLogo brand={activeModelMeta?.brand} modelId={selectedModelId} size={14} />
                              <span>{formatModelDisplayName(selectedModelId, activeModelMeta)}</span>
                              <ChevronDown size={11} />
                            </button>

                            {showModelPopover && (
                              <div className="model-popover model-popover-up" data-testid="model-quick-popover">
                                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', padding: '2px 6px' }}>
                                  Gemini &amp; Claude Models
                                </div>
                                {activeModelMeta &&
                                  !gemini4Models.some(
                                    (gm) =>
                                      gm.id === activeModelMeta.id &&
                                      gm.provider_id === activeModelMeta.provider_id,
                                  ) &&
                                  !(activeModelMeta.id in QUICK_MODEL_META) && (
                                    <button
                                      type="button"
                                      className="model-popover-item active"
                                      onClick={() => setShowModelPopover(false)}
                                    >
                                      <div className="model-popover-row-top">
                                        <span className="model-popover-name" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                          <ModelBrandLogo brand={activeModelMeta.brand} modelId={activeModelMeta.id} size={14} />
                                          {formatModelDisplayName(activeModelMeta.id, activeModelMeta)}
                                        </span>
                                        <span className="badge">Active</span>
                                      </div>
                                      <span className="model-popover-sub">{activeModelMeta.id}</span>
                                    </button>
                                  )}
                                {(gemini4Models.length > 0
                                  ? gemini4Models
                                  : Object.keys(QUICK_MODEL_META).map((id) => ({
                                      id,
                                      provider_id: 'gemini_studio',
                                      name: formatModelDisplayName(id),
                                      brand: QUICK_MODEL_META[id]?.brand || inferModelBrand(id),
                                      input_modalities: QUICK_MODEL_META[id]?.badges.includes('Vision') ? ['text', 'image'] : ['text'],
                                      output_modalities: ['text'],
                                      context_length: null,
                                      max_output_tokens: getDefaultMaxOutputForModel(id),
                                      supports_vision: QUICK_MODEL_META[id]?.badges.includes('Vision') ?? false,
                                      supports_reasoning: true,
                                      supported_reasoning_efforts: getSupportedReasoningEfforts(id),
                                      default_reasoning_effort: getDefaultReasoningEffortForModel(id),
                                      supports_tools: true,
                                      supports_streaming: true,
                                      supports_structured_output: true,
                                      prompt_price_per_m: null,
                                      completion_price_per_m: null,
                                      source_note: '',
                                      last_checked_at: '',
                                      is_coding_candidate: true,
                                      historical_only: false,
                                    }))
                                ).map((m) => {
                                  const isSel = m.id === selectedModelId && m.provider_id === selectedProviderId;
                                  const quick = QUICK_MODEL_META[m.id];
                                  const brand = inferModelBrand(m.id, m.brand);
                                  const badgeList = [...(quick?.badges || [])];
                                  if (badgeList.length === 0) {
                                    badgeList.push(brand === 'claude' ? 'Claude' : 'Gemini 4');
                                    if (m.supports_vision || m.input_modalities?.includes('image')) {
                                      badgeList.push('Vision');
                                    }
                                  }
                                  return (
                                    <button
                                      key={`${m.provider_id}:${m.id}`}
                                      type="button"
                                      className={`model-popover-item ${isSel ? 'active' : ''}`}
                                      data-testid={`model-option-${m.id}`}
                                      onClick={() => {
                                        setSelectedProviderId(m.provider_id);
                                        setSelectedModelId(m.id);
                                        const prefEffort = modelPrefs[m.id]?.reasoning_effort;
                                        const supported = getSupportedReasoningEfforts(m.id, m);
                                        if (prefEffort && supported.includes(prefEffort)) {
                                          handleChangeReasoningEffort(prefEffort);
                                        } else if (!supported.includes(reasoningEffort)) {
                                          handleChangeReasoningEffort(getDefaultReasoningEffortForModel(m.id, m));
                                        }
                                        setShowModelPopover(false);
                                        if (client) {
                                          syncConvMeta(client, activeConvId, {
                                            provider_id: m.provider_id,
                                            model_id: m.id,
                                          });
                                        }
                                      }}
                                    >
                                      <div className="model-popover-row-top">
                                        <span className="model-popover-name" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                          <ModelBrandLogo brand={brand} modelId={m.id} size={14} />
                                          {formatModelDisplayName(m.id, m)}
                                        </span>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                                          {badgeList.map((b) => (
                                            <span
                                              key={b}
                                              className={`badge ${b === 'Vision' || b === 'Flagship' ? 'blue' : ''}`}
                                              style={{ fontSize: 10 }}
                                            >
                                              {b}
                                            </span>
                                          ))}
                                          {quick?.context && (
                                            <span className="badge" style={{ fontSize: 10 }}>
                                              {quick.context}
                                            </span>
                                          )}
                                        </div>
                                      </div>
                                      {quick?.subtitle && (
                                        <span className="model-popover-sub">{quick.subtitle}</span>
                                      )}
                                    </button>
                                  );
                                })}
                                <button
                                  type="button"
                                  className="pill-btn"
                                  style={{ justifyContent: 'center', marginTop: 4 }}
                                  onClick={() => {
                                    setShowModelPopover(false);
                                    setView('models');
                                  }}
                                >
                                  Configure models...
                                </button>
                              </div>
                            )}
                          </div>

                          {supportedEfforts.length > 0 && (
                            <StudioSelect
                              compact
                              placement="up"
                              ariaLabel="Reasoning Level"
                              testId="reasoning-effort-select"
                              value={
                                supportedEfforts.includes(reasoningEffort)
                                  ? reasoningEffort
                                  : getDefaultReasoningEffortForModel(selectedModelId, activeModelMeta)
                              }
                              onChange={(val) => handleChangeReasoningEffort(val as ReasoningEffort)}
                              options={supportedEfforts.map((eff) => ({
                                value: eff,
                                label:
                                  eff === 'off'
                                    ? t('effort.offInstant')
                                    : eff === 'low'
                                      ? t('effort.lowFast')
                                      : eff === 'medium'
                                        ? t('effort.medium')
                                        : eff === 'high'
                                          ? t('effort.high')
                                          : eff === 'xhigh'
                                            ? t('effort.xhigh')
                                            : eff === 'max'
                                              ? t('effort.max')
                                              : eff === 'adaptive'
                                                ? t('effort.adaptive')
                                                : REASONING_EFFORT_LABELS[eff],
                              }))}
                            />
                          )}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          {isAndroidMobile && (<button
                            type="button"
                            className={`pill-btn ${voiceLiveOpen ? 'primary' : ''}`}
                            style={{ minHeight: 28, padding: '0 9px', fontSize: 11.5 }}
                            data-testid="voice-live-toggle-btn"
                            title="Full-Duplex Live Voice Conversation (Auto VAD & Barge-in)"
                            onClick={() => setVoiceLiveOpen((v) => !v)}
                          >
                            <Waves size={13} />
                            <span>{t('composer.liveVoice')}</span>
                          </button>)}

                          <button
                            type="button"
                            className={`mic-btn ${isRecordingVoice ? 'recording' : ''}`}
                            data-testid="voice-mic-btn"
                            disabled={voiceBusy || sendingConvIdState === activeConvId}
                            title={
                              isRecordingVoice
                                ? 'Click to stop & transcribe voice'
                                : activeRunId
                                  ? 'Steer active run with voice'
                                  : 'Speak prompt (Voice STT)'
                            }
                            onClick={() => void handleToggleRecordingVoice()}
                          >
                            {isRecordingVoice ? <MicOff size={14} /> : <Mic size={14} />}
                            {isRecordingVoice && <span>Stop</span>}
                          </button>

                          {activeRunId ? (
                            <>
                              <button
                                type="button"
                                className="pill-btn"
                                data-testid="steer-run-btn"
                                disabled={!currentDraft.trim() || sendingConvIdState === activeConvId}
                                onClick={() => void handleSteer()}
                                title="Steer the active run immediately at the next step without stopping"
                              >
                                Steer
                              </button>
                              <button
                                type="button"
                                className="pill-btn primary"
                                data-testid="queue-prompt-btn"
                                disabled={(!currentDraft.trim() && attachments.length === 0) || sendingConvIdState === activeConvId}
                                onClick={handleSend}
                                title="Queue follow-up prompt to run right after the current task finishes"
                              >
                                Queue
                              </button>
                              <button type="button" className="pill-btn" data-testid="stop-run-btn" onClick={handleStop}>
                                <Square size={12} /> {t('composer.stop')}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="send-circle-btn"
                              data-testid="send-prompt-btn"
                              aria-label={t('composer.send')}
                              title={t('composer.send')}
                              disabled={(!currentDraft.trim() && attachments.length === 0) || sendingConvIdState === activeConvId}
                              onClick={handleSend}
                            >
                              <ArrowUp size={16} strokeWidth={2.2} />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                  {!isHomeEmpty && (
                    <ChatMinimapRail
                      messages={messages}
                      scrollContainerRef={messagesScrollRef}
                      reducedMotion={reducedMotion}
                      isStreaming={Boolean(activeRunId)}
                    />
                  )}
                </div>
              </>
            )}

        {view !== 'chat' && !client && (
          <div className="view-scroll" data-testid="view-connecting-fallback">
            <div className="view-container">
              <div className="panel-card" style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13.5 }}>
                <RefreshCw size={15} className="studio-spin" />
                <span>Connecting to local runtime…</span>
              </div>
            </div>
          </div>
        )}

        {view === 'models' && client && (
          <ModelsStudioView
            client={client}
            providers={providers}
            models={models}
            selectedProviderId={selectedProviderId}
            selectedModelId={selectedModelId}
            modelPrefs={modelPrefs}
            cloudAccount={cloudAccount}
            onSaveModelPref={handleSaveModelPref}
            onSelectModel={(pid, mid) => {
              setSelectedProviderId(pid);
              setSelectedModelId(mid);
              syncConvMeta(client, activeConvId, { provider_id: pid, model_id: mid });
              setView('chat');
            }}
            onReload={() => loadInitialData(client, true)}
          />
        )}

        {view === 'bots' && client && (
          <BotStudioView
            client={client}
            bots={bots}
            workspaceRoot={workspaceRoot}
            selectedBotId={selectedBotId}
            avatarMap={avatarMap}
            festiveHatEnabled={festiveHatEnabled}
            onToggleFestiveHat={() => setFestiveHatEnabled((v) => !v)}
            onAvatarChange={handleAvatarChange}
            onSelectForChat={(botId) => {
              handleSelectBot(botId);
              setView('chat');
            }}
            onReload={() => loadInitialData(client, true)}
          />
        )}

        {view === 'analytics' && client && (
          <AnalyticsView
            client={client}
            workspaceRoot={workspaceRoot}
            bots={bots}
            activeBotId={activeBot?.id ?? null}
            onBotUpdated={() => {
              void loadInitialData(client, true);
            }}
          />
        )}

        {view === 'mission' && client && (
          <MissionControlView
            client={client}
            workspaceRoot={workspaceRoot}
            onJumpToConversation={(cid) => {
              const target = conversations.find((c) => c.id === cid);
              if (target) void handleSelectConversation(target);
              setView('chat');
            }}
          />
        )}

        {view === 'compare' && client && (
          <CompareArenaView
            prompt={comparePrompt}
            arena={compareArena}
            loading={compareLoading}
            error={compareError}
            models={models}
            candidateA={compareCandidateA}
            candidateB={compareCandidateB}
            applyingWinner={compareApplyingWinner}
            appliedNotice={compareAppliedNotice}
            onChangeCandidateA={setCompareCandidateA}
            onChangeCandidateB={setCompareCandidateB}
            onRerunCompare={(p) => void runCompareArena(p)}
            onApplyWinner={(arenaId, winner) => void handleApplyCompareWinner(arenaId, winner)}
            onBackToChat={() => setView('chat')}
          />
        )}

        {view === 'extensions' && client && (
          <ExtensionsView client={client} workspaceRoot={workspaceRoot} />
        )}

        {view === 'schedules' && client && (
          <SchedulesView client={client} workspaceRoot={workspaceRoot} />
        )}

        {view === 'settings' && client && (
          <SettingsView
            client={client}
            workspaceRoot={workspaceRoot}
            globalSystemPrompt={globalSystemPrompt}
            workspaceSystemPrompt={workspaceSystemPrompt}
            fontMode={fontMode}
            fontSize={fontSize}
            reducedMotion={reducedMotion}
            themePref={themePref}
            onChangeTheme={(next) => {
              persistTheme(next);
              setThemePref(next);
            }}
            winter={winter}
                onWinter={enabled => { localStorage.setItem('minis.winter', enabled ? 'on' : 'off'); setWinter(enabled); }}
            googleAuthStatus={googleAuthStatus}
            cloudAccount={cloudAccount}
            initialAdminTab={requestedAdminTab}
            adminFocusNonce={adminFocusNonce}
            voiceModel={voiceModel}
            voiceName={voiceName}
            petVisible={petVisible}
            onTogglePet={() => void handleTogglePet()}
            onChangeVoice={handleChangeVoice}
            onOpenGoogleAuth={() => setShowGoogleAuthModal(true)}
            onRefreshCloudAccount={() => refreshCloudAccount(client)}
            onCloudAccountUpdated={(next) => setCloudAccount(next)}
            updateInfo={updateInfo}
            checkingUpdates={checkingUpdates}
            installingUpdate={installingUpdate}
            onCheckUpdates={() => runUpdateCheck(client)}
            onInstallUpdate={handleInstallUpdate}
            onSavePrompt={async (scope, val) => {
              await client.req('/api/settings', {
                method: 'PUT',
                body: JSON.stringify({ scope, key: 'system_prompt', value: val }),
              });
              if (scope === 'global') setGlobalSystemPrompt(val);
              else setWorkspaceSystemPrompt(val);
            }}
            onChangeAppearance={async (key, val) => {
              if (key === 'font_mode') {
                document.documentElement.setAttribute('data-font', val);
                setFontMode(val as 'sans' | 'serif' | 'mono');
              }
              if (key === 'font_size') {
                document.documentElement.style.setProperty('--prose-size', val);
                setFontSize(val);
              }
              if (key === 'reduced_motion') {
                document.documentElement.setAttribute('data-reduced-motion', val);
                setReducedMotion(val === 'true');
              }
              await client.req('/api/settings', {
                method: 'PUT',
                body: JSON.stringify({ scope: 'global', key, value: val }),
              });
            }}
          />
        )}
          </div>

          {codePanelOpen && client && !isAndroidMobile && (
            <>
              <div
                role="separator"
                tabIndex={0}
                aria-label="Resize workspace code panel"
                aria-orientation={typeof window !== 'undefined' && window.innerWidth <= 1080 ? 'horizontal' : 'vertical'}
                aria-valuenow={typeof window !== 'undefined' && window.innerWidth <= 1080 ? codePanelHeight : codePanelWidth}
                data-testid="split-resizer-code"
                className={`split-resizer-code ${isResizingSplit ? 'active' : ''}`}
                onPointerDown={(e) => {
                  e.preventDefault();
                  setIsResizingSplit(true);
                }}
                onKeyDown={(e) => {
                  const container = workspaceSplitRef.current;
                  if (!container) return;
                  const rect = container.getBoundingClientRect();
                  const isStacked =
                    typeof window !== 'undefined' && window.matchMedia('(max-width: 1080px)').matches;
                  if (isStacked && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                    e.preventDefault();
                    const isNarrow =
                      typeof window !== 'undefined' && window.matchMedia('(max-width: 680px)').matches;
                    const delta = e.key === 'ArrowUp' ? 24 : -24;
                    setCodePanelHeight((prev) => {
                      const nextH = clampSplitDimension(
                        prev + delta,
                        rect.height,
                        isNarrow ? 160 : 180,
                        isNarrow ? 160 : 220,
                      );
                      try {
                        localStorage.setItem('gemini_bots_code_panel_height', String(nextH));
                      } catch {}
                      return nextH;
                    });
                  } else if (!isStacked && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                    e.preventDefault();
                    const delta = e.key === 'ArrowLeft' ? 24 : -24;
                    setCodePanelWidth((prev) => {
                      const nextW = clampSplitDimension(prev + delta, rect.width, 360, 420);
                      try {
                        localStorage.setItem('gemini_bots_code_panel_width', String(nextW));
                      } catch {}
                      return nextW;
                    });
                  }
                }}
              />
              <WorkspaceCodePanel
                client={client}
                workspaceRoot={workspaceRoot}
                permissionProfile={permissionProfile}
                tree={workspaceTree}
                activeFilePath={activeCodeFile}
                changedFiles={changedFiles}
                highlightRange={aiHighlightRange}
                agentCursors={activeAgentCursors}
                selectedModelId={selectedModelId}
                selectedProviderId={selectedProviderId}
                conversationId={activeConvId}
                activeRunId={activeRunId}
                latestRunId={lastEditRunId}
                requestedTab={requestedCodeTab}
                requestedToolsTab={requestedToolsTab}
                tabNonce={codeTabNonce}
                codeRefreshNonce={codeRefreshNonce}
                onTabConsumed={handleRequestedCodeTabConsumed}
                onSelectFile={(p) => {
                  setActiveCodeFile(p);
                  setAiHighlightRange(null);
                }}
                onRefreshTree={async () => {
                  if (workspaceRoot) await refreshWorkspaceTree(client, workspaceRoot);
                }}
                onUndoComplete={async (result: UndoRunResult) => {
                  const targetCid = activeConvIdRef.current;
                  if (Array.isArray(result?.reverted) && result.reverted.length > 0) {
                    setChangedFilesForConv(targetCid, (prev) => {
                      const copy = { ...prev };
                      for (const item of result.reverted) {
                        const p = typeof item === 'string' ? item : item?.path;
                        if (p) delete copy[p];
                      }
                      return copy;
                    });
                  }
                  setCodeRefreshNonce((n) => n + 1);
                  if (workspaceRoot) await refreshWorkspaceTree(client, workspaceRoot);
                }}
                onRulesMutated={() => setRulesRefreshNonce((n) => n + 1)}
                onConflictsResolved={() => {
                  setCodeRefreshNonce((n) => n + 1);
                  if (workspaceRoot) void refreshWorkspaceTree(client, workspaceRoot);
                }}
                onPreviewUrlChange={setPreviewDefaultUrl}
                onSendSnippetToChat={(snippetPrompt) => {
                  setCurrentDraft(snippetPrompt);
                  setView('chat');
                  window.setTimeout(() => composerInputRef.current?.focus(), 20);
                }}
                onPickWorkspace={handlePickWorkspace}
                onClose={() => setCodePanelOpen(false)}
              />
            </>
          )}
        </div>
      </main>

      {rightToolsOpen && !isAndroidMobile && (
        <aside className="right-tools-sidebar" data-testid="right-tools-sidebar" aria-label="Workspace & Desktop Tools">
          <div className="right-tools-header">
            <span>Tools</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Close Tools Sidebar"
              onClick={() => setRightToolsOpen(false)}
            >
              <X size={14} />
            </button>
          </div>

          <div className="right-tools-section-label">Workspace Tools</div>
          <button
            type="button"
            className="nav-btn"
            data-testid="command-palette-trigger-btn"
            title="Open Command Palette (Ctrl+P)"
            onClick={() => {
              setCommandPaletteQuery('');
              setCommandPaletteIdx(0);
              setCommandPaletteOpen(true);
              setRightToolsOpen(false);
            }}
          >
            <Search size={14} />
            <span style={{ flex: 1 }}>Commands</span>
            <kbd className="kbd-hint">Ctrl+P</kbd>
          </button>

          <button
            type="button"
            className={`nav-btn ${filmstripOpen ? 'active' : ''}`}
            data-testid="toggle-filmstrip-btn"
            aria-pressed={filmstripOpen}
            title="Toggle live Action Filmstrip Replay"
            onClick={() => {
              setView('chat');
              setFilmstripOpen((prev) => {
                if (!prev) setRightToolsOpen(false);
                return !prev;
              });
            }}
          >
            <Film size={14} />
            <span style={{ flex: 1 }}>Filmstrip</span>
            {mergedFilmstripCount > 0 && <span className="badge">{mergedFilmstripCount}</span>}
          </button>

          <button
            type="button"
            className={`nav-btn ${checkpointsOpen ? 'active' : ''}`}
            data-testid="checkpoints-drawer-toggle-btn"
            aria-pressed={checkpointsOpen}
            onClick={() =>
              setCheckpointsOpen((v) => {
                if (!v) setRightToolsOpen(false);
                return !v;
              })
            }
            title="Manage named workspace checkpoints"
          >
            <History size={14} />
            <span>Checkpoints</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${imageMode ? 'active' : ''}`}
            data-testid="right-tools-image-btn"
            aria-pressed={imageMode}
            title="Activate Image Generation mode (/image)"
            onClick={() => {
              setView('chat');
              setImageMode(true);
              setExecutionMode('execute');
              setRightToolsOpen(false);
              setRunStatusText('Image Mode active — describe the image you want to create');
              window.setTimeout(() => composerInputRef.current?.focus(), 40);
            }}
          >
            <ImageIcon size={14} />
            <span style={{ flex: 1 }}>Generate Image</span>
            <span className="badge blue">Nano</span>
          </button>

          <button
            type="button"
            className={`nav-btn ${view === 'compare' ? 'active' : ''}`}
            data-testid="right-tools-compare-btn"
            onClick={() => {
              setView('compare');
              setRightToolsOpen(false);
            }}
            title="Open A/B Model Compare Arena"
          >
            <Scale size={14} />
            <span>Compare Arena</span>
          </button>

          {workspaceRoot && (
            <button
              type="button"
              className={`nav-btn ${isolateWorktreeByConv[activeConvId] ? 'active' : ''}`}
              data-testid="worktree-isolate-toggle-btn"
              aria-pressed={Boolean(isolateWorktreeByConv[activeConvId])}
              onClick={() =>
                setIsolateWorktreeByConv((prev) => ({
                  ...prev,
                  [activeConvId]: !prev[activeConvId],
                }))
              }
              title="Isolate this conversation's edits in a separate git worktree branch"
            >
              <FolderGit2 size={14} />
              <span>Isolate Worktree</span>
            </button>
          )}

          {view === 'chat' && messages.length > 0 && (
            <button
              type="button"
              className="nav-btn"
              data-testid="save-workflow-skill-btn"
              onClick={() => {
                setSaveSkillModalOpen(true);
                setRightToolsOpen(false);
              }}
              title="Save this workflow as a reusable SKILL.md"
            >
              <BookmarkPlus size={14} />
              <span>Save Workflow as Skill</span>
            </button>
          )}

          <div className="right-tools-section-label">Desktop &amp; Capture</div>


          <button
            type="button"
            className={`nav-btn ${regionSnipOpen ? 'active' : ''}`}
            data-testid="region-snip-btn"
            onClick={() => {
              setRegionSnipOpen(true);
              setRightToolsOpen(false);
            }}
            title="Snip screen region and attach to prompt"
          >
            <Crop size={14} />
            <span>Region Snip</span>
          </button>
        </aside>
      )}

      {windowSnapOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Capture Open Desktop Window"
          onClick={(e) => {
            if (e.target === e.currentTarget) setWindowSnapOpen(false);
          }}
        >
          <div className="modal-dialog" ref={windowSnapRef} data-testid="window-snap-picker" style={{ width: 'min(420px, 100%)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
              <strong style={{ fontSize: 13 }}>Capture Open Desktop Window</strong>
              <button type="button" className="icon-btn" onClick={() => setWindowSnapOpen(false)} aria-label="Close">
                <X size={14} />
              </button>
            </div>
            <div style={{ display: 'grid', gap: 6, maxHeight: 320, overflowY: 'auto' }}>
              <button
                type="button"
                className="nav-btn"
                style={{ minHeight: 32, padding: '4px 8px', fontSize: 12.5 }}
                data-testid="snap-full-screen-btn"
                onClick={() => void handleCaptureWindowSnap()}
              >
                <Monitor size={13} />
                <span>Full Desktop Screen</span>
              </button>
              {windowSnapLoading ? (
                <div style={{ fontSize: 12, padding: '6px 8px', color: 'var(--text-muted)' }}>
                  Scanning open windows...
                </div>
              ) : desktopWindows.length === 0 ? (
                <div style={{ fontSize: 12, padding: '6px 8px', color: 'var(--text-muted)' }}>
                  No open desktop windows reported
                </div>
              ) : (
                desktopWindows.map((winItem) => (
                  <button
                    key={winItem.hwnd}
                    type="button"
                    className="nav-btn"
                    style={{ minHeight: 32, padding: '4px 8px', fontSize: 12.5 }}
                    data-testid={`snap-win-${winItem.hwnd}`}
                    onClick={() => void handleCaptureWindowSnap(winItem)}
                  >
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {winItem.title || winItem.process_name}
                    </span>
                    <span className="badge" style={{ fontSize: 10 }}>
                      {winItem.process_name}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {showProjectModal && client && (
        <ProjectFolderModal
          currentRoot={workspaceRoot}
          recentWorkspaces={recentWorkspaces}
          onSelectPath={applyWorkspacePath}
          onDeleteWorkspace={handleDeleteWorkspace}
          onClose={() => setShowProjectModal(false)}
        />
      )}

      {saveSkillModalOpen && (
        <SaveSkillModal
          open={saveSkillModalOpen}
          workspaceRoot={workspaceRoot}
          conversationId={activeConvId}
          runId={lastRunId || activeRunId || null}
          defaultDescription={
            messages.find((m) => m.role === 'user')?.content.slice(0, 120) ||
            'Reusable Studio workflow skill'
          }
          defaultInstructions={(() => {
            const toolNames = Array.from(
              new Set(
                runEvents
                  .map((ev) =>
                    String(
                      (ev.payload as any)?.tool ||
                        (ev.payload as any)?.tool_name ||
                        (ev.payload as any)?.name ||
                        '',
                    ).trim(),
                  )
                  .filter(Boolean),
              ),
            );
            const turns = messages
              .slice(-8)
              .map((m) => `### ${m.role === 'user' ? 'Goal' : 'Steps'}\n${m.content}`)
              .join('\n\n');
            return [
              toolNames.length > 0 ? `Detected tools: ${toolNames.join(', ')}` : '',
              turns || 'Follow the captured workspace steps cleanly and verify outputs.',
            ]
              .filter(Boolean)
              .join('\n\n');
          })()}
          onClose={() => setSaveSkillModalOpen(false)}
          onSave={handleSaveWorkflowAsSkill}
        />
      )}

      {client && (
        <RegionSnipOverlay
          open={regionSnipOpen}
          client={client}
          onClose={() => setRegionSnipOpen(false)}
          onCaptured={({ name, data_url }) => {
            setCurrentAttachments(
              (prev) => [
                ...prev,
                {
                  name,
                  size: Math.max(1024, Math.round((data_url.length || 1024) * 0.75)),
                  kind: 'image',
                  mime_type: 'image/png',
                  content: data_url,
                },
              ],
              activeConvIdRef.current,
            );
            setRunStatusText('Attached screen region snip');
            composerInputRef.current?.focus();
          }}
        />
      )}

      {!isAndroidMobile && screenAnnotateOpen && (
        <ScreenAnnotateOverlay
          onCloseInApp={() => setScreenAnnotateOpen(false)}
          onSubmitInApp={(p) => {
            setScreenAnnotateOpen(false);
            setView('chat');
            const winName = p.activeWindow || 'Desktop';
            const dims = `${p.width || 1280}x${p.height || 720}`;
            const userQuestion =
              p.question?.trim() ||
              'Explain step-by-step what to do on the annotated area using show_screen_guide.';
            const att = {
              name: `screen-annotate-${Date.now()}.png`,
              size: Math.max(1024, Math.round(p.imageDataUrl.length * 0.75)),
              kind: 'image' as const,
              mime_type: 'image/png',
              content: p.imageDataUrl,
            };
            const prompt = `[Screen Annotate — Window: ${winName} (${dims})]\n${userQuestion}`;
            void handleSendRef.current(undefined, prompt, [att]);
          }}
        />
      )}

      {!isAndroidMobile && !isTauriEnvironment() && activeScreenGuide && activeScreenGuide.active !== false && (
        <ScreenGuideOverlay
          mode="combined"
          initialGuide={activeScreenGuide}
          onCloseInApp={() => setActiveScreenGuide(null)}
        />
      )}

      {showGoogleAuthModal && client && (
        <GoogleAuthModal
          client={client}
          status={googleAuthStatus}
          onStatusChange={(next) => {
            setGoogleAuthStatus(next);
            void refreshCloudAccount(client);
          }}
          onClose={() => setShowGoogleAuthModal(false)}
        />
      )}

      {showOnboarding && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('modal.onboardingTitle')}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
              setShowOnboarding(false);
            }
          }}
        >
          <div className="modal-dialog" style={{ maxWidth: 460 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
              <img src="/brand/gemini-bots-logo.png" alt="Gemini Minis" className="brand-logo" />
              <h2 style={{ margin: 0 }}>{t('modal.onboardingTitle')}</h2>
            </div>
            <p style={{ color: 'var(--text-muted)' }}>
              {t('modal.onboardingSubtitle')}
            </p>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginTop: 18, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="pill-btn primary"
                onClick={() => {
                  localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
                  setShowOnboarding(false);
                  setShowGoogleAuthModal(true);
                }}
              >
                {t('auth.signInGoogle')}
              </button>
              <button
                type="button"
                className="pill-btn"
                onClick={() => {
                  localStorage.setItem('gemini_bots_onboarding_dismissed', '1');
                  setShowOnboarding(false);
                }}
              >
                {t('modal.skip')}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDeleteConv && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('modal.deleteTitle')}
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmDeleteConv(null);
          }}
        >
          <div className="modal-dialog" style={{ maxWidth: 420 }}>
            <h3 style={{ marginTop: 0 }}>{t('modal.deleteTitle')}</h3>
            <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>
              {t('modal.deleteWarning')} (<strong>{confirmDeleteConv.title}</strong>)
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button type="button" className="pill-btn" onClick={() => setConfirmDeleteConv(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="pill-btn primary"
                style={{ background: '#dc2626', borderColor: '#dc2626' }}
                data-testid="confirm-delete-conv-btn"
                onClick={() => void handleConfirmDeleteConversation()}
              >
                {t('modal.deleteConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {showContextModal && contextBreakdown && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t('modal.contextTitle')}
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowContextModal(false);
          }}
        >
          <div className="modal-dialog">
            <h3 style={{ marginTop: 0 }}>{t('modal.contextTitle')}</h3>
            <p style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{contextBreakdown.note}</p>
            <div className="num-tabular" style={{ display: 'grid', gap: 6, fontSize: 13 }}>
              <div>System prompt: <strong>{contextBreakdown.system_prompt_tokens}</strong></div>
              <div>Workspace rules (.geminibots/rules.md): <strong>{contextBreakdown.rules_tokens ?? 0}</strong></div>
              <div>Conversation: <strong>{contextBreakdown.conversation_tokens}</strong></div>
              <div>Skill metadata: <strong>{contextBreakdown.skill_metadata_tokens}</strong></div>
              <div>Tool schemas: <strong>{contextBreakdown.tool_schema_tokens}</strong></div>
              <div>Attachments: <strong>{contextBreakdown.attachment_tokens}</strong></div>
              <div>Next request total: <strong>{contextBreakdown.next_request_total}</strong></div>
              {contextBreakdown.remaining_tokens !== null && (
                <div>Remaining budget: <strong>{contextBreakdown.remaining_tokens.toLocaleString()}</strong></div>
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
              <button
                type="button"
                className="pill-btn"
                data-testid="modal-compact-context-btn"
                disabled={trimBusy}
                onClick={async () => {
                  await handleContextTrim();
                  setShowContextModal(false);
                }}
              >
                {trimBusy ? 'Compacting...' : 'Compact Context'}
              </button>
              <button type="button" className="pill-btn primary" onClick={() => setShowContextModal(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {commandPaletteOpen && (
        <div
          className="modal-backdrop command-palette-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Command Palette"
          data-testid="global-command-palette"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCommandPaletteOpen(false);
          }}
        >
          <div className="command-palette-dialog">
            <div className="command-palette-header">
              <Search size={16} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
              <input
                ref={commandPaletteInputRef}
                type="text"
                className="command-palette-input"
                data-testid="command-palette-input"
                placeholder={t('palette.placeholder')}
                value={commandPaletteQuery}
                onChange={(e) => {
                  setCommandPaletteQuery(e.target.value);
                  setCommandPaletteIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.defaultPrevented) return;
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setCommandPaletteOpen(false);
                    window.setTimeout(() => {
                      lastFocusedBeforeModalRef.current?.focus();
                      lastFocusedBeforeModalRef.current = null;
                    }, 0);
                    return;
                  }
                  if (filteredCommandItems.length === 0) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setCommandPaletteIdx((prev) => (prev + 1) % filteredCommandItems.length);
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setCommandPaletteIdx((prev) => (prev - 1 + filteredCommandItems.length) % filteredCommandItems.length);
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const picked = filteredCommandItems[commandPaletteIdx] || filteredCommandItems[0];
                    if (picked) {
                      setCommandPaletteOpen(false);
                      picked.action();
                    }
                  }
                }}
              />
              <button
                type="button"
                className="pill-btn"
                style={{ minHeight: 26, padding: '0 8px', fontSize: 11.5 }}
                onClick={() => setCommandPaletteOpen(false)}
              >
                Esc
              </button>
            </div>
            <div className="command-palette-list" data-testid="command-palette-list">
              {filteredCommandItems.length === 0 ? (
                <div style={{ padding: 18, textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>
                  {t('palette.empty')}
                </div>
              ) : (
                filteredCommandItems.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`command-palette-item ${idx === commandPaletteIdx ? 'active' : ''}`}
                    data-testid={`cmd-item-${item.id}`}
                    onMouseEnter={() => setCommandPaletteIdx(idx)}
                    onClick={() => {
                      setCommandPaletteOpen(false);
                      item.action();
                    }}
                  >
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', minWidth: 0 }}>
                      <span className="command-palette-label">{item.label}</span>
                      <span className="command-palette-desc">{item.desc}</span>
                    </div>
                    <span className="badge" style={{ flexShrink: 0 }}>{item.group}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
      {!isAndroidMobile && skydiveStandaloneOpen && (
        <DeepDiveWindow client={client}
          onClose={() => setSkydiveStandaloneOpen(false)}
        />
      )}
      </div>
    </div>
  );
}
