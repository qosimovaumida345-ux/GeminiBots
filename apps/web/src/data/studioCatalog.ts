export interface GeminiModelCard {
  id: string;
  name: string;
  role: string;
  context: string;
  summary: string;
  accent: string;
}

export interface SlashModeSpec {
  command: string;
  title: string;
  tag: string;
  example: string;
  description: string;
}

export interface CloudTierSpec {
  code: 'basic' | 'pro' | 'max' | 'ultra';
  name: string;
  priceLabel: string;
  dailyQuota: string;
  multiplier: string;
  featured?: boolean;
  perks: string[];
}

export interface BotSpecimenSpec {
  id: string;
  name: string;
  role: string;
  shapeLabel: string;
  path: string;
  primary: string;
  secondary: string;
  eyeColor: string;
}

export interface PowerSuitePillar {
  id: string;
  badge: string;
  title: string;
  summary: string;
  highlights: string[];
}

export interface WorkbenchToolSpec {
  id: string;
  tag: string;
  title: string;
  summary: string;
}

export const POWER_SUITE_PILLARS: PowerSuitePillar[] = [
  {
    id: 'visible-browser',
    badge: 'Work / Personal Profiles',
    title: 'Visible Persistent Browser & Live Handover',
    summary:
      'Drive real visible Chrome and Edge profiles with zero blind headless forced mode and zero macro recording. Pause cleanly for 2FA or manual login, then resume the bot run from the exact page.',
    highlights: ['Chrome & Edge profiles', '2FA Pause & Resume', 'Zero headless traps'],
  },
  {
    id: 'element-devtools',
    badge: 'Click-to-Source & QA',
    title: 'Element Picker, Active DevTools Inspect & Auto-Verify',
    summary:
      'Click any live UI element to jump straight to its source code, inspect Console and Network failures in real time, and verify Desktop + Mobile layouts automatically after edits.',
    highlights: ['Element-to-source jump', 'Live Console & Network', 'Desktop + Mobile Auto-Verify'],
  },
  {
    id: 'safe-undo',
    badge: 'Conflict-Safe Rollback',
    title: 'Safe Undo & Visual Diff',
    summary:
      'Inspect line-by-line diffs right alongside clean, clutter-free chat bubbles and roll back with one-click conflict-safe Undo Last Bot Run whenever you want a clean slate.',
    highlights: ['Line-by-line visual diff', 'Undo Last Bot Run', 'Clean chat bubbles'],
  },
  {
    id: 'parallel-chats',
    badge: 'Concurrent Workflows',
    title: 'Parallel Chats & Task Queue',
    summary:
      'Run multiple independent bot chats simultaneously across branches or services, and queue follow-up tasks per chat without interrupting active streaming runs.',
    highlights: ['Multi-chat execution', 'Per-chat Task Queue', 'Isolated run streams'],
  },
];

export const WORKBENCH_PRO_TOOLS: WorkbenchToolSpec[] = [
  {
    id: 'split-workbench',
    tag: 'Layout',
    title: 'Resizable Split Workbench',
    summary:
      'Drag-resize code, diff, preview, terminal, and database panes cleanly beside your chat thread.',
  },
  {
    id: 'smart-context',
    tag: '@file @errors @git @port',
    title: 'Smart Context Mentions',
    summary:
      'Inject exact workspace state inline with @file, @errors, @git, and @port before sending any prompt.',
  },
  {
    id: 'port-manager',
    tag: 'Localhost',
    title: 'Port Manager',
    summary:
      'Inspect live listening ports, verify dev servers, and free stuck processes without leaving Studio.',
  },
  {
    id: 'document-engine',
    tag: '.xlsx · .pdf · .docx · .zip',
    title: 'Document Engine',
    summary:
      'Read, extract, transform, and generate spreadsheets, PDFs, Word documents, and ZIP archives natively.',
  },
  {
    id: 'ci-diagnostics',
    tag: 'GitHub Actions',
    title: 'CI Auto-Diagnostics',
    summary:
      'Inspect failing GitHub Actions workflow runs, pinpoint broken steps, and propose verified fixes automatically.',
  },
  {
    id: 'api-tester',
    tag: 'REST / JSON',
    title: 'Built-in API Tester',
    summary:
      'Compose HTTP requests, inspect status/latency/headers, and verify local or Render Cloud endpoints inline.',
  },
  {
    id: 'db-explorer',
    tag: 'SQLite & Postgres',
    title: 'SQLite & Postgres Visual Explorer',
    summary:
      'Browse schemas, inspect tables, and audit live query results visually across local SQLite and PostgreSQL.',
  },
  {
    id: 'dpapi-vault',
    tag: 'Windows DPAPI',
    title: 'DPAPI .env Secrets Vault + Pre-Push Leak Guard',
    summary:
      'Encrypt .env secrets locally with hardware-backed Windows DPAPI and block accidental token leaks before git push.',
  },
  {
    id: 'project-rules',
    tag: '.geminibots/rules.md',
    title: 'Workspace Rules Contract',
    summary:
      'Commit .geminibots/rules.md to enforce architecture, coding style, and safety checks across every bot run.',
  },
];

export const GEMINI_MODELS: GeminiModelCard[] = [
  {
    id: 'gemini-4-kripton',
    name: 'Gemini 4 Kripton',
    role: 'Frontier Flagship · Reasoning (Off..Max)',
    context: '1M ctx · 64K Out',
    summary: 'Flagship frontier model for complex architecture, deep reasoning, and full-repo engineering.',
    accent: '#3279F9',
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    role: 'Systems Coding · Reasoning (Off..Max)',
    context: '1M ctx · 64K Out',
    summary: 'High-precision coding specialist built for multi-file refactors and hard debugging.',
    accent: '#174EA6',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    role: 'Fast Workhorse · Reasoning (Off..High)',
    context: '1M ctx · 64K Out',
    summary: 'Fast, balanced workhorse for rapid iteration, UI builds, and daily coding.',
    accent: '#1A73E8',
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    role: 'Compact Coding · Reasoning (Off..High)',
    context: '256K ctx · 32K Out',
    summary: 'Compact software-engineering specialist tuned for targeted patches and test suites.',
    accent: '#0B57D0',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    role: 'Multimodal Vision · Reasoning (Off..High)',
    context: '1M ctx · 32K Out',
    summary: 'Ultra-fast multimodal model with native vision for quick visual tasks and instant edits.',
    accent: '#4285F4',
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    role: 'Claude Flagship · Reasoning (Off..Max)',
    context: '1M ctx · 64K Out',
    summary: 'Flagship deep-reasoning and autonomous systems model for multi-agent engineering.',
    accent: '#D97757',
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    role: 'Claude Vision · Reasoning (Off..XHigh)',
    context: '128K ctx · 32K Out',
    summary: 'Precision multimodal model for screenshot analysis, UI verification, and creative craft.',
    accent: '#C96442',
  },
];

export const SLASH_MODES: SlashModeSpec[] = [
  {
    command: '/image',
    title: 'Nano Banana Image Gen',
    tag: 'gemini-web-image',
    example: '/image Minimal studio photograph of a ceramic cup on warm oak wood',
    description:
      'Generates high-resolution images with obsidian cobalt dot-matrix progress animation, Lightbox preview, PNG export & Save to Project.',
  },
  {
    command: '/plan',
    title: 'Plan Mode',
    tag: 'Read-Only Spec',
    example: '/plan Refactor auth proxy and verify token refresh race conditions',
    description:
      'Builds a structured, numbered step-by-step execution DAG without mutating workspace files, honoring .geminibots/rules.md.',
  },
  {
    command: '/goal',
    title: 'Goal Mode',
    tag: 'Autonomous Loop',
    example: '/goal Ship OAuth login page with passing Vitest & Desktop + Mobile auto-verify',
    description:
      'Runs an autonomous multi-step objective loop with live checklist tracking, per-chat queued follow-ups, and exit verification.',
  },
  {
    command: '/boost',
    title: 'Boost Mode',
    tag: 'Deep Audit',
    example: '/boost Audit release signing, Pre-Push Leak Guard, and edge-case recovery',
    description:
      'Elevates reasoning depth, boundary-case probing, DPAPI/leak guardrails, and post-edit verification coverage.',
  },
  {
    command: '/teamwork',
    title: 'Teamwork Mode',
    tag: '@Ping Bots',
    example: '/teamwork @Architect and @Sentinel audit the SQLite & Postgres schema migration',
    description:
      'Pings specialized Studio bots into clean, clutter-free chat threads with joined banners, visual diffs, and structured reports.',
  },
  {
    command: '/swarm',
    title: 'Swarm Mode',
    tag: 'Parallel JoinSet',
    example: '/swarm Check API routes, Element Picker QA, and Windows sidecar IPC in parallel',
    description:
      'Spawns parallel worker lanes simultaneously across concurrent tasks and synthesizes all findings into one actionable summary.',
  },
  {
    command: '/browser',
    title: 'Browser Mode',
    tag: 'Visible Profile & Inspect',
    example: '/browser Open Work Chrome profile, inspect DevTools errors, and auto-verify 1440px & 390px',
    description:
      'Launches real visible Chrome/Edge profiles (Work / Personal) with 2FA Live Handover, Element Picker, Active DevTools inspection, and Desktop + Mobile auto-verify — zero blind headless mode.',
  },
  {
    command: '/computer',
    title: 'Blue Computer Use',
    tag: 'Real OS Cursor',
    example: '/computer Open Notepad, type the release summary, and verify via readback',
    description:
      'Controls real Windows apps directly with an independent visible Bot Cursor and calm Blue perimeter aura.',
  },
  {
    command: '/council',
    title: 'Bot Council',
    tag: 'Structured Debate',
    example: '/council Evaluate Monorepo vs Standalone CI deploy tradeoffs',
    description:
      'Convenes multiple bots for adversarial multi-perspective debate before locking the final architecture.',
  },
];

export const BOT_SPECIMENS: BotSpecimenSpec[] = [
  {
    id: 'coordinator',
    name: 'Gemini',
    role: 'Lead Coordinator',
    shapeLabel: 'Orb',
    path: 'M60 17 A39 39 0 1 0 60 95 A39 39 0 1 0 60 17 Z',
    primary: '#3B82F6',
    secondary: '#1D4ED8',
    eyeColor: '#EFF6FF',
  },
  {
    id: 'architect',
    name: 'Architect',
    role: 'Systems Design',
    shapeLabel: 'Gem',
    path: 'M56 15 Q60 13 64 15 L94 31 Q99 34 99 40 L99 69 Q99 75 94 78 L64 96 Q60 99 56 96 L26 78 Q21 75 21 69 L21 40 Q21 34 26 31 Z',
    primary: '#60A5FA',
    secondary: '#1E3A8A',
    eyeColor: '#FFFFFF',
  },
  {
    id: 'reviewer',
    name: 'Sentinel',
    role: 'Security & Diff Audit',
    shapeLabel: 'Shield',
    path: 'M24 28 C24 22 29 18 36 18 L84 18 C91 18 96 22 96 28 L96 54 C96 76 79 91 60 98 C41 91 24 76 24 54 Z',
    primary: '#38BDF8',
    secondary: '#0F172A',
    eyeColor: '#E0F2FE',
  },
  {
    id: 'runner',
    name: 'Argon',
    role: 'Computer & Terminal',
    shapeLabel: 'Mecha',
    path: 'M34 22 L86 22 Q98 22 98 34 L98 78 Q98 92 84 92 L36 92 Q22 92 22 78 L22 34 Q22 22 34 22 Z',
    primary: '#2563EB',
    secondary: '#0B1120',
    eyeColor: '#DBEAFE',
  },
  {
    id: 'vision',
    name: 'Hydrogen',
    role: 'Vision Snap & Pet',
    shapeLabel: 'Squircle',
    path: 'M60 17 C86 17 99 30 99 56 C99 82 86 95 60 95 C34 95 21 82 21 56 C21 30 34 17 60 17 Z',
    primary: '#818CF8',
    secondary: '#1E1B4B',
    eyeColor: '#EEF2FF',
  },
];

export const CLOUD_TIERS: CloudTierSpec[] = [
  {
    code: 'basic',
    name: 'Basic',
    priceLabel: 'Free (Tekin)',
    dailyQuota: '5M tokens · 3 images / day',
    multiplier: 'Starter Access',
    perks: [
      'Built-in Google OAuth 2.0 PKCE login',
      'Zero local API key setup',
      '3 daily Nano Banana images + full local workspace',
    ],
  },
  {
    code: 'pro',
    name: 'Pro',
    priceLabel: '20k UZS / mo',
    dailyQuota: '25M tokens · 20 images / day',
    multiplier: '5x Basic',
    featured: true,
    perks: [
      'Priority Render Cloud SSE proxy across 7 Gemini 4 models',
      'Multi-bot @Ping, /teamwork & /swarm lanes + 20 images/day',
      'OpenRouter Voice (16kHz WAV STT + TTS)',
    ],
  },
  {
    code: 'max',
    name: 'Max',
    priceLabel: '100k UZS / mo',
    dailyQuota: '125M tokens · 60 images / day',
    multiplier: '5x Pro',
    perks: [
      'Extended 1M-context repo builds & Gemini 4 Apex',
      '60 daily Nano Banana images + /council multi-bot debates',
      'Safe Undo & Visual Diff review + Parallel Chats queue',
    ],
  },
  {
    code: 'ultra',
    name: 'Ultra',
    priceLabel: '200k UZS / mo',
    dailyQuota: '500M tokens · 200 images / day',
    multiplier: '20x Pro',
    perks: [
      'Sustained autonomous /goal & /boost verification loops',
      '200 daily Nano Banana images + Blue Computer Use automation',
      'Instant single-use activation code & Gmail grant support',
    ],
  },
];
