import type { FolderTreeNode } from './runtime';

export interface SafetyRiskItem {
  kind: 'secret' | 'unverified_path' | 'placeholder';
  label: string;
  snippet: string;
}

const SECRET_RULES: { regex: RegExp; label: string }[] = [
  { regex: /\bsk-(?:proj-|live-|test-|or-v1-)?[A-Za-z0-9_-]{16,}\b/g, label: 'Potential API key (sk-...)' },
  { regex: /\bsk_live_[0-9A-Za-z]{12,}\b/g, label: 'Potential Stripe secret key (sk_live_...)' },
  { regex: /\bwhsec_[0-9A-Za-z_-]{12,}\b/g, label: 'Potential Stripe webhook secret (whsec_...)' },
  { regex: /\bnvapi-[A-Za-z0-9_-]{12,}\b/g, label: 'Potential NVIDIA API key (nvapi-...)' },
  { regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g, label: 'Potential Google API key (AIza...)' },
  { regex: /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/g, label: 'Potential GitHub token (gh*_...)' },
  { regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, label: 'Potential Slack token (xox*)' },
  { regex: /\bAKIA[0-9A-Z]{16}\b/g, label: 'Potential AWS access key (AKIA...)' },
  {
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^:\s'"`/]+:[^@\s'"`]{2,}@[^\s'"`]+/gi,
    label: 'Database connection string with credentials',
  },
  {
    regex: /\bBearer\s+(?:(?=[A-Za-z0-9._~+/=-]*[0-9._+/=-])[A-Za-z0-9._~+/=-]{12,}|[A-Za-z0-9_-]{20,})\b/g,
    label: 'Hardcoded Bearer authorization token',
  },
  {
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
    label: 'Private key block',
  },
  {
    regex: /\b(?:api_key|apikey|secret_key|access_token|private_key|password)\s*[:=]\s*['"][^'"\r\n]{12,}['"]/gi,
    label: 'Hardcoded secret assignment',
  },
  {
    regex: /^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:API_KEY|APIKEY|SECRET_KEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|SIGNING_KEY|WEBHOOK_SECRET|CLIENT_SECRET|PASSWORD|PASSWD|TOKEN)[ \t]*=[ \t]*(?!$|#|""|''|(?:["']?(?:your_|replace_|changeme|example|placeholder|todo_|<|\$\{?|\{\{|process\.env\.|import\.meta\.env\.|os\.environ|null\b|undefined\b|true\b|false\b)))(?!\d+[ \t]*(?:#|$))[^\s#][^\r\n#]{7,}/gim,
    label: 'Sensitive .env assignment',
  },
];

function isPlaceholderSecretMatch(raw: string): boolean {
  const lower = raw.toLowerCase();
  return (
    lower.includes('example') ||
    lower.includes('placeholder') ||
    lower.includes('your_') ||
    lower.includes('changeme') ||
    lower.includes('***') ||
    lower.includes('<password>') ||
    lower.includes('<token>') ||
    lower.includes('postgres:postgres@localhost') ||
    lower.includes('user:pass@localhost')
  );
}

const PLACEHOLDER_RULES: { regex: RegExp; label: string }[] = [
  { regex: /\b(?:YOUR_API_KEY(?:_HERE)?|REPLACE_WITH_YOUR_[A-Z0-9_]+|TODO_REPLACE_ME)\b/g, label: 'Unfilled placeholder token' },
  { regex: /(?:['"`])\/(?:Users|home)\/[A-Za-z0-9_.-]+\/[^\s'"`]+/g, label: 'Hardcoded POSIX user path' },
  { regex: /\bpath\/to\/your\/[A-Za-z0-9_.-]+/gi, label: 'Unverified placeholder file path' },
];

export function collectWorkspacePaths(node: FolderTreeNode | null, out = new Set<string>()): Set<string> {
  if (!node) return out;
  if (node.kind === 'file' && node.relative_path) {
    out.add(node.relative_path.replace(/\\/g, '/').replace(/^\.\//, ''));
  }
  for (const ch of node.children || []) {
    collectWorkspacePaths(ch, out);
  }
  return out;
}

function resolveRelativeImport(fromFile: string, relImport: string): string {
  const baseParts = fromFile.replace(/\\/g, '/').split('/').slice(0, -1);
  for (const part of relImport.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      baseParts.pop();
    } else {
      baseParts.push(part);
    }
  }
  return baseParts.join('/');
}

export function scanContentForRisks(
  content: string,
  options?: {
    activeFilePath?: string | null;
    knownWorkspacePaths?: Set<string> | null;
    checkWorkspaceImports?: boolean;
  },
): SafetyRiskItem[] {
  if (!content) return [];
  const items: SafetyRiskItem[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: SafetyRiskItem) => {
    const key = `${item.kind}:${item.label}:${item.snippet}`;
    if (!seen.has(key)) {
      seen.add(key);
      items.push(item);
    }
  };

  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = rule.regex.exec(content)) !== null && count < 10) {
      count += 1;
      const raw = match[0];
      if (!raw) {
        rule.regex.lastIndex += 1;
        continue;
      }
      if (isPlaceholderSecretMatch(raw)) {
        continue;
      }
      const redacted = raw.length > 14 ? `${raw.slice(0, 6)}...${raw.slice(-4)}` : '***';
      pushUnique({ kind: 'secret', label: rule.label, snippet: redacted });
    }
  }

  for (const rule of PLACEHOLDER_RULES) {
    rule.regex.lastIndex = 0;
    const match = rule.regex.exec(content);
    if (match) {
      pushUnique({ kind: 'placeholder', label: rule.label, snippet: match[0].slice(0, 64) });
    }
  }

  const isJsTsFile = /\.(?:[cm]?[jt]sx?)$/i.test(options?.activeFilePath || '');
  if (
    options?.checkWorkspaceImports &&
    isJsTsFile &&
    options.activeFilePath &&
    options.knownWorkspacePaths &&
    options.knownWorkspacePaths.size > 0
  ) {
    const importRegex = /(?:from\s+|require\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = importRegex.exec(content)) !== null) {
      const targetRel = resolveRelativeImport(options.activeFilePath, m[1]);
      const tsFromJs = targetRel.endsWith('.js')
        ? [targetRel.replace(/\.js$/, '.ts'), targetRel.replace(/\.js$/, '.tsx')]
        : targetRel.endsWith('.mjs')
          ? [targetRel.replace(/\.mjs$/, '.mts')]
          : [];
      const candidates = [
        targetRel,
        ...tsFromJs,
        `${targetRel}.ts`,
        `${targetRel}.tsx`,
        `${targetRel}.js`,
        `${targetRel}.jsx`,
        `${targetRel}.mjs`,
        `${targetRel}.json`,
        `${targetRel}/index.ts`,
        `${targetRel}/index.tsx`,
        `${targetRel}/index.js`,
      ];
      if (!candidates.some((c) => options.knownWorkspacePaths!.has(c))) {
        pushUnique({
          kind: 'unverified_path',
          label: 'Relative import not found in workspace tree',
          snippet: m[1],
        });
      }
    }
  }

  return items;
}
