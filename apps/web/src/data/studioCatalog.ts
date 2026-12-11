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
    badge: 'Live Chrome Profiles',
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
      'Launches real visible Chrome/Edge profiles with 2FA Live Handover, Element Picker, Active DevTools inspection, and Desktop + Mobile auto-verify — zero blind headless mode.',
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
    id: 'spark',
    name: 'Spark',
    role: 'Default Auto Companion',
    shapeLabel: '4-Point Spark',
    path: 'M60 15 C64 41 72 49 98 53 C72 57 64 65 60 91 C56 65 48 57 22 53 C48 49 56 41 60 15 Z',
    primary: '#4285F4',
    secondary: '#10B981',
    eyeColor: '#FFFFFF',
  },
  {
    id: 'mini_star',
    name: 'Sparkle Star',
    role: 'Researcher Mini',
    shapeLabel: 'Star Gloss',
    path: 'M60 14 L71 39 L98 42 L77 61 L83 89 L60 75 L37 89 L43 61 L22 42 L49 39 Z',
    primary: '#FEF08A',
    secondary: '#F59E0B',
    eyeColor: '#1E293B',
  },
  {
    id: 'mini_bubble',
    name: 'Bubble',
    role: 'Daily Briefer Mini',
    shapeLabel: 'Chat Bubble',
    path: 'M60 22 C82 22 97 34 97 52 C97 70 82 82 60 82 C54 82 47 81 42 79 L25 89 L30 72 C24 67 23 59 23 52 C23 34 38 22 60 22 Z',
    primary: '#DDD6FE',
    secondary: '#8B5CF6',
    eyeColor: '#1E1B4B',
  },
  {
    id: 'mini_bloom',
    name: 'Bloom',
    role: 'Team QA Guardian',
    shapeLabel: 'Mint Bloom',
    path: 'M60 17 L69 29 L84 24 L83 39 L97 46 L87 58 L95 72 L79 75 L76 90 L61 82 L47 90 L43 75 L27 72 L34 58 L25 46 L39 39 L38 24 L52 29 Z',
    primary: '#A7F3D0',
    secondary: '#10B981',
    eyeColor: '#0F172A',
  },
  {
    id: 'mini_kitty',
    name: 'Kitty',
    role: 'Docs & Notes Mini',
    shapeLabel: 'Pastel Kitty',
    path: 'M34 34 L39 17 L52 28 C57 27 63 27 68 28 L81 17 L86 34 C94 42 98 52 96 64 C93 80 79 90 60 90 C41 90 27 80 24 64 C22 52 26 42 34 34 Z',
    primary: '#FBCFE8',
    secondary: '#F472B6',
    eyeColor: '#1E293B',
  },
  {
    id: 'mini_heart',
    name: 'Heart',
    role: 'Team Ops Mini',
    shapeLabel: 'Tangerine Heart',
    path: 'M60 90 C58 88 23 67 23 43 C23 30 33 21 44 21 C52 21 57 25 60 31 C63 25 68 21 76 21 C87 21 97 30 97 43 C97 67 62 88 60 90 Z',
    primary: '#FDBA74',
    secondary: '#F97316',
    eyeColor: '#1E293B',
  },
];

export const CLOUD_TIERS: CloudTierSpec[] = [
  {
    code: 'basic',
    name: 'Basic',
    priceLabel: 'Free',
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
