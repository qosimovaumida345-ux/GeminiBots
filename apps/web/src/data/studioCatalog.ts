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

export const GEMINI_MODELS: GeminiModelCard[] = [
  {
    id: 'gemini-4-ultra',
    name: 'Gemini 4 Kripton (Leaked)',
    role: '1M-Context Flagship',
    context: '1M ctx',
    summary: 'Deep full-repo architecture reasoning, multi-file synthesis, and high-stakes debugging.',
    accent: '#60A5FA',
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    role: 'Systems & Refactors',
    context: '256K ctx',
    summary: 'Precision TypeScript, Rust, and SQL refactoring tuned for zero-regression structural patches.',
    accent: '#93C5FD',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    role: 'Planning & Computer Use',
    context: '512K ctx',
    summary: 'Multi-step tool harness planner driving pure-Blue Windows desktop reasoning and verification.',
    accent: '#3B82F6',
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    role: 'Rapid Execution',
    context: '256K ctx',
    summary: 'Low-latency inline Ctrl+K diffs, terminal verification loops, and real-time cursor actions.',
    accent: '#38BDF8',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    role: 'Native Vision Bridge',
    context: '256K ctx',
    summary: 'Native screen understanding for Window Vision Snap, UI layout audits, and OS readback checks.',
    accent: '#818CF8',
  },
];

export const SLASH_MODES: SlashModeSpec[] = [
  {
    command: '/plan',
    title: 'Plan Mode',
    tag: 'Read-Only Spec',
    example: '/plan Refactor auth proxy and verify token refresh race conditions',
    description: 'Builds a structured, numbered step-by-step execution DAG without mutating workspace files.',
  },
  {
    command: '/goal',
    title: 'Goal Mode',
    tag: 'Autonomous Loop',
    example: '/goal Ship OAuth login page with passing Vitest & Playwright suites',
    description: 'Runs an autonomous multi-step objective loop with live checklist tracking and exit verification.',
  },
  {
    command: '/boost',
    title: 'Boost Mode',
    tag: 'Deep Audit',
    example: '/boost Audit release signing and edge-case failure recovery',
    description: 'Elevates reasoning depth, boundary-case probing, and post-edit verification coverage.',
  },
  {
    command: '/teamwork',
    title: 'Teamwork Mode',
    tag: '@Ping Bots',
    example: '/teamwork @Architect and @Reviewer audit the SQLite schema migration',
    description: 'Pings specialized Studio bots into the active conversation with visible joined banners and reports.',
  },
  {
    command: '/swarm',
    title: 'Swarm Mode',
    tag: 'Parallel JoinSet',
    example: '/swarm Check API routes, UI accessibility, and Windows sidecar IPC in parallel',
    description: 'Spawns parallel worker lanes simultaneously and synthesizes all findings into one actionable summary.',
  },
  {
    command: '/browser',
    title: 'Browser Mode',
    tag: 'DOM & Preview',
    example: '/browser Inspect localhost:4170 at 390px and 1440px for layout overflow',
    description: 'Drives Playwright DOM inspection, screenshot capture, and Live App Preview verification.',
  },
  {
    command: '/computer',
    title: 'Blue Computer Use',
    tag: 'Real OS Cursor',
    example: '/computer Open Notepad, type the release summary, and verify via readback',
    description: 'Controls real Windows apps directly with an independent visible Bot Cursor and calm Blue perimeter aura.',
  },
  {
    command: '/council',
    title: 'Bot Council',
    tag: 'Structured Debate',
    example: '/council Evaluate Monorepo vs Standalone CI deploy tradeoffs',
    description: 'Convenes multiple bots for adversarial multi-perspective debate before locking the final architecture.',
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
    dailyQuota: '5M tokens / day',
    multiplier: 'Starter Access',
    perks: [
      'Built-in Google OAuth 2.0 PKCE login',
      'Zero local API key setup',
      'Full local Windows workspace, diffs & Computer Use',
    ],
  },
  {
    code: 'pro',
    name: 'Pro',
    priceLabel: '20k UZS / mo',
    dailyQuota: '25M tokens / day',
    multiplier: '5x Basic',
    featured: true,
    perks: [
      'Priority Render Cloud SSE inference proxy',
      'Multi-bot @Ping, /teamwork & /swarm lanes',
      'OpenRouter Voice (16kHz WAV STT + TTS)',
    ],
  },
  {
    code: 'max',
    name: 'Max',
    priceLabel: '100k UZS / mo',
    dailyQuota: '125M tokens / day',
    multiplier: '5x Pro',
    perks: [
      'Extended 1M-context repo builds with Gemini 4 Kripton (Leaked)',
      '/council multi-bot architectural debates',
      'Full Time Machine checkpoint history & branching',
    ],
  },
  {
    code: 'ultra',
    name: 'Ultra',
    priceLabel: '200k UZS / mo',
    dailyQuota: '500M tokens / day',
    multiplier: '20x Pro',
    perks: [
      'Sustained autonomous /goal & /boost verification loops',
      'Heavy real-desktop Blue Computer Use automation',
      'Instant single-use activation code & Gmail grant support',
    ],
  },
];
