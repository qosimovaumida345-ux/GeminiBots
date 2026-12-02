import React from 'react';
import { Database, Folder, Globe, Network, Plug } from 'lucide-react';

export type ConnectorBrandKey =
  | 'github'
  | 'render'
  | 'vercel'
  | 'supabase'
  | 'neon'
  | 'cloudflare'
  | 'linear'
  | 'slack'
  | 'discord'
  | 'playwright'
  | 'context7'
  | 'roblox'
  | 'postgres'
  | 'filesystem'
  | 'memory'
  | 'fetch'
  | 'generic';

export function resolveConnectorBrand(input: {
  id?: string | null;
  name?: string | null;
  url?: string | null;
}): ConnectorBrandKey {
  const hay = `${input.id || ''} ${input.name || ''} ${input.url || ''}`.toLowerCase();
  if (hay.includes('github')) return 'github';
  if (hay.includes('render')) return 'render';
  if (hay.includes('vercel')) return 'vercel';
  if (hay.includes('supabase')) return 'supabase';
  if (hay.includes('neon')) return 'neon';
  if (hay.includes('cloudflare')) return 'cloudflare';
  if (hay.includes('linear')) return 'linear';
  if (hay.includes('slack')) return 'slack';
  if (hay.includes('discord')) return 'discord';
  if (hay.includes('playwright')) return 'playwright';
  if (hay.includes('context7') || hay.includes('upstash')) return 'context7';
  if (hay.includes('roblox') || hay.includes('studio')) return 'roblox';
  if (hay.includes('postgres') || hay.includes('sqlite') || hay.includes('mysql')) return 'postgres';
  if (hay.includes('filesystem') || hay.includes('server-filesystem')) return 'filesystem';
  if (hay.includes('memory') || hay.includes('knowledge graph')) return 'memory';
  if (hay.includes('fetch') || hay.includes('web fetch')) return 'fetch';
  return 'generic';
}

const BADGE_BG: Record<ConnectorBrandKey, string> = {
  github: '#18181f',
  render: '#121820',
  vercel: '#0d0d10',
  supabase: 'rgba(62, 207, 142, 0.14)',
  neon: 'rgba(0, 229, 153, 0.14)',
  cloudflare: 'rgba(243, 128, 32, 0.15)',
  linear: 'rgba(94, 106, 210, 0.16)',
  slack: 'rgba(255, 255, 255, 0.06)',
  discord: 'rgba(88, 101, 242, 0.18)',
  playwright: 'rgba(46, 173, 51, 0.14)',
  context7: 'rgba(56, 189, 248, 0.14)',
  roblox: 'rgba(0, 162, 255, 0.15)',
  postgres: 'rgba(51, 103, 145, 0.18)',
  filesystem: 'rgba(251, 191, 36, 0.14)',
  memory: 'rgba(167, 139, 250, 0.16)',
  fetch: 'rgba(52, 211, 153, 0.14)',
  generic: 'rgba(255, 255, 255, 0.06)',
};

export const ConnectorLogo: React.FC<{
  id?: string | null;
  name?: string | null;
  url?: string | null;
  size?: number;
}> = ({ id, name, url, size = 22 }) => {
  const brand = resolveConnectorBrand({ id, name, url });
  const iconSize = Math.max(12, Math.round(size * 0.64));

  const renderGlyph = () => {
    switch (brand) {
      case 'github':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="#f4f4f5" aria-hidden="true">
            <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.11.79-.25.79-.56v-2.17c-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.68-1.28-1.68-1.04-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.02 1.76 2.69 1.25 3.35.95.1-.74.4-1.25.72-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.19-3.08-.12-.29-.52-1.46.11-3.04 0 0 .97-.31 3.16 1.18a10.9 10.9 0 0 1 5.76 0c2.19-1.49 3.16-1.18 3.16-1.18.63 1.58.23 2.75.11 3.04.74.8 1.19 1.83 1.19 3.08 0 4.41-2.69 5.39-5.26 5.67.42.36.78 1.07.78 2.16v3.2c0 .31.21.68.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
          </svg>
        );
      case 'vercel':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="#ffffff" aria-hidden="true">
            <path d="M12 3.5L22 20.5H2L12 3.5Z" />
          </svg>
        );
      case 'render':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <path
              d="M17.5 3.5C13.9 3.5 11.1 6.1 10.6 9.5C10.2 12 7.9 13.7 5.3 13.7C4.8 13.7 4.2 13.6 3.7 13.4V20.5H10.5V15.4C10.5 13.7 11.9 12.4 13.6 12.4H17.5C20 12.4 22 10.4 22 7.95C22 5.5 20 3.5 17.5 3.5Z"
              fill="#46E3B7"
            />
          </svg>
        );
      case 'supabase':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <path
              d="M13.6 21.3C13 22 11.8 21.6 11.8 20.7V13.4H20.3C21.3 13.4 21.8 14.6 21.1 15.3L13.6 21.3Z"
              fill="#3ECF8E"
            />
            <path
              d="M10.4 2.7C11 2 12.2 2.4 12.2 3.3V10.6H3.7C2.7 10.6 2.2 9.4 2.9 8.7L10.4 2.7Z"
              fill="#3ECF8E"
              opacity="0.82"
            />
          </svg>
        );
      case 'neon':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="4" stroke="#00E599" strokeWidth="2.1" />
            <path d="M8.5 16.5V7.5L15.5 16.5V7.5" stroke="#00E599" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        );
      case 'cloudflare':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <path
              d="M16.8 18.2H6.5C4.5 18.2 2.9 16.6 2.9 14.6C2.9 12.8 4.2 11.3 6 11.1C6.8 8.3 9.4 6.4 12.4 6.4C15.9 6.4 18.8 9.1 19 12.6C20.3 12.9 21.2 14.1 21.2 15.4C21.2 17 19.9 18.2 18.3 18.2H16.8Z"
              fill="#F38020"
            />
          </svg>
        );
      case 'linear':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="9.2" stroke="#5E6AD2" strokeWidth="1.9" />
            <path d="M4.2 13.8L10.2 19.8M3.3 10.4L13.6 20.7M6 7L17 18" stroke="#8C96EA" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        );
      case 'slack':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <path d="M6.2 14.8A1.8 1.8 0 1 1 4.4 13H6.2V14.8ZM7.1 14.8A1.8 1.8 0 1 1 10.7 14.8V19.4A1.8 1.8 0 1 1 7.1 19.4V14.8Z" fill="#E01E5A" />
            <path d="M9.2 6.2A1.8 1.8 0 1 1 11 4.4V6.2H9.2ZM9.2 7.1A1.8 1.8 0 1 1 9.2 10.7H4.6A1.8 1.8 0 1 1 4.6 7.1H9.2Z" fill="#36C5F0" />
            <path d="M17.8 9.2A1.8 1.8 0 1 1 19.6 11H17.8V9.2ZM16.9 9.2A1.8 1.8 0 1 1 13.3 9.2V4.6A1.8 1.8 0 1 1 16.9 4.6V9.2Z" fill="#2EB67D" />
            <path d="M14.8 17.8A1.8 1.8 0 1 1 13 19.6V17.8H14.8ZM14.8 16.9A1.8 1.8 0 1 1 14.8 13.3H19.4A1.8 1.8 0 1 1 19.4 16.9H14.8Z" fill="#ECB22E" />
          </svg>
        );
      case 'discord':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="#5865F2" aria-hidden="true">
            <path d="M19.5 5.4A16.5 16.5 0 0 0 15.4 4.1L15 5a15.3 15.3 0 0 0-6 0l-.4-.9A16.5 16.5 0 0 0 4.5 5.4C1.9 9.3 1.2 13.1 1.5 16.8a16.7 16.7 0 0 0 5 2.5l1-1.6a10.6 10.6 0 0 1-1.7-.8l.4-.3a11.7 11.7 0 0 0 11.6 0l.4.3a10.6 10.6 0 0 1-1.7.8l1 1.6a16.7 16.7 0 0 0 5-2.5c.4-4.3-.7-8.1-3-11.4ZM8.8 14.5c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2Zm6.4 0c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2Z" />
          </svg>
        );
      case 'playwright':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <path d="M3.5 5.5L11.5 3.5V11.5C11.5 14.5 9 16.5 7 16.5C5 16.5 3.5 14.3 3.5 11.5V5.5Z" fill="#E2574C" />
            <path d="M12.5 8.5L20.5 6.5V13.5C20.5 16.8 18 19.5 15.5 19.5C13.5 19.5 12.5 17 12.5 14V8.5Z" fill="#2EAD33" />
          </svg>
        );
      case 'context7':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="4" stroke="#38BDF8" strokeWidth="1.9" />
            <path d="M8 8.5H16L11.5 16.5" stroke="#38BDF8" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        );
      case 'roblox':
        return (
          <svg viewBox="0 0 24 24" width={iconSize} height={iconSize} fill="none" aria-hidden="true">
            <path
              d="M6.4 2.9L21.1 6.4L17.6 21.1L2.9 17.6L6.4 2.9ZM10.4 10.4L9.7 13.6L12.9 14.3L13.6 11.1L10.4 10.4Z"
              fill="#38BDF8"
            />
          </svg>
        );
      case 'postgres':
        return <Database size={iconSize} color="#60A5FA" />;
      case 'filesystem':
        return <Folder size={iconSize} color="#FBBF24" />;
      case 'memory':
        return <Network size={iconSize} color="#A78BFA" />;
      case 'fetch':
        return <Globe size={iconSize} color="#34D399" />;
      default:
        return <Plug size={iconSize} color="var(--accent-blue)" />;
    }
  };

  return (
    <span
      data-testid={`connector-logo-${brand}`}
      data-brand={brand}
      aria-hidden="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        borderRadius: 6,
        background: BADGE_BG[brand],
        border: '1px solid var(--border)',
        flexShrink: 0,
      }}
    >
      {renderGlyph()}
    </span>
  );
};
