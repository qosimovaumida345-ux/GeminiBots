import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApprovalCard } from '../src/components/ApprovalCard';
import { BotStudioView } from '../src/components/BotStudioView';
import { BrowserDockBar } from '../src/components/BrowserDockBar';
import { ConnectorLogo, resolveConnectorBrand } from '../src/components/ConnectorLogo';
import { ExtensionsView } from '../src/components/SecondaryViews';
import { ThinkingDrawer } from '../src/components/ThinkingDrawer';
import { RuntimeApiClient } from '../src/lib/runtime';

function makeRecorderClient() {
  const calls: { url: string; method?: string; body?: string }[] = [];
  const client = new RuntimeApiClient({ baseUrl: 'http://127.0.0.1:43111', token: 'tok' });
  client.req = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return { ok: true };
  }) as RuntimeApiClient['req'];
  return { client, calls };
}

describe('Wave 3 R1-R6 Desktop UI & Client Wiring', () => {
  it('renders 4-choice Chrome profile consent buttons in ApprovalCard without <select>', () => {
    const html = renderToStaticMarkup(
      React.createElement(ApprovalCard, {
        approval: {
          id: 'appr_1',
          run_id: 'r_1',
          tool_call_id: 'tc_1',
          bot_name: 'Builder',
          goal: 'Open local app',
          workspace_root: 'C:/repo',
          tool_name: 'browser_run',
          files: [],
          diff_preview: null,
          command_preview: null,
          external_target: 'Chrome Profile: Personal (Default) — kai@example.com',
          estimated_cost_usd: null,
          approval_hash: 'abc1234567890abcdef',
          stale: false,
          status: 'pending',
          approval_kind: 'browser_profile_access',
          bot_id: 'bot_builder',
          browser_profile: {
            id: 'prof_chrome_1',
            name: 'Kai Personal',
            browser_family: 'chrome',
            profile_directory: 'Default',
            account_email: 'kai@example.com',
            is_detected: true,
          },
        },
        onDecide: () => {},
      }),
    );

    expect(html).toContain('Browser Profile Permission Required');
    expect(html).toContain('data-testid="approval-browser-profile-box"');
    expect(html).toContain('data-testid="approval-deny-always-btn"');
    expect(html).toContain('data-testid="approval-reject-btn"');
    expect(html).toContain('data-testid="approval-approve-btn"');
    expect(html).toContain('data-testid="approval-always-allow-btn"');
    expect(html.toLowerCase()).not.toContain('<select');
  });

  it('removes bot "V" versioning badges in BotStudioView and shows Chrome profile permissions', () => {
    const { client } = makeRecorderClient();
    const html = renderToStaticMarkup(
      React.createElement(BotStudioView, {
        client,
        bots: [
          {
            id: 'bot_koordinator',
            slug: 'koordinator',
            name: 'Koordinator',
            role: 'orchestrator',
            system_prompt: 'Be concise.',
            model_policy: 'balanced',
            preferred_provider_id: null,
            preferred_model_id: null,
            enabled_skills: [],
            version: 5,
          },
        ],
        selectedBotId: 'bot_koordinator',
        avatarMap: {},
        onAvatarChange: async () => {},
        onSelectForChat: () => {},
        onReload: async () => {},
      }),
    );

    expect(html).not.toContain('>v5<');
    expect(html).not.toContain('versioned on save');
    expect(html).not.toContain('versioned instructions');
    expect(html).toContain('data-testid="bot-browser-permissions-section"');
    expect(html).toContain('data-testid="bot-studio-detect-chrome-btn"');
    expect(html.toLowerCase()).not.toContain('<select');
  });

  it('renders Detect Chrome button on BrowserDockBar and Service Connectors on ExtensionsView', () => {
    const { client } = makeRecorderClient();
    const dockHtml = renderToStaticMarkup(
      React.createElement(BrowserDockBar, {
        client,
        workspaceRoot: 'C:/repo',
      }),
    );
    expect(dockHtml).toContain('data-testid="browser-detect-chrome-btn"');
    expect(dockHtml.toLowerCase()).not.toContain('<select');

    const extHtml = renderToStaticMarkup(
      React.createElement(ExtensionsView, {
        client,
        workspaceRoot: 'C:/repo',
        initialTab: 'mcp',
      }),
    );
    expect(extHtml).toContain('data-testid="service-connectors-card"');
    expect(extHtml).toContain('data-testid="service-connector-github"');
    expect(extHtml).toContain('data-testid="service-connector-render"');
    expect(extHtml).toContain('data-testid="service-connector-vercel"');
    expect(extHtml).toContain('data-testid="service-connector-supabase"');
    expect(extHtml).toContain('data-testid="service-connector-neon"');
    expect(extHtml).toContain('data-testid="service-connector-cloudflare"');
    expect(extHtml).toContain('data-testid="service-connector-linear"');
    expect(extHtml).toContain('data-testid="service-connector-slack"');
    expect(extHtml).toContain('data-testid="service-connector-discord"');
    expect(extHtml).toContain('data-testid="connector-logo-github"');
    expect(extHtml).toContain('data-testid="connector-logo-render"');
    expect(extHtml).toContain('data-testid="connector-logo-vercel"');
    expect(extHtml).toContain('data-testid="connector-logo-supabase"');
    expect(extHtml).toContain('data-testid="connector-logo-neon"');
    expect(extHtml).toContain('data-testid="connector-logo-cloudflare"');
    expect(extHtml).toContain('data-testid="connector-logo-linear"');
    expect(extHtml).toContain('data-testid="connector-logo-slack"');
    expect(extHtml).toContain('data-testid="connector-logo-discord"');
    expect(extHtml.toLowerCase()).not.toContain('<select');
  });

  it('keeps ThinkingDrawer always visible and expanded and resolves MCP ConnectorLogo brands', () => {
    const liveEmptyHtml = renderToStaticMarkup(
      React.createElement(ThinkingDrawer, {
        reasoning: '',
        isStreaming: true,
        activeStepText: 'Opening browser window...',
      }),
    );
    expect(liveEmptyHtml).toContain('data-testid="thinking-drawer"');
    expect(liveEmptyHtml).toContain('data-testid="thinking-drawer-body"');
    expect(liveEmptyHtml).toContain('Opening browser window...');

    const completedHtml = renderToStaticMarkup(
      React.createElement(ThinkingDrawer, {
        reasoning: '[Step 1 · gemini-4-hydrogen · low] Executing computer_use(launch_app: notepad)',
        isStreaming: false,
      }),
    );
    expect(completedHtml).toContain('data-testid="thinking-drawer"');
    expect(completedHtml).toContain('aria-expanded="true"');
    expect(completedHtml).toContain('data-testid="thinking-drawer-body"');
    expect(completedHtml).toContain('launch_app: notepad');

    expect(resolveConnectorBrand({ id: 'github-mcp', name: 'GitHub MCP', url: 'https://api.githubcopilot.com/mcp/' })).toBe('github');
    expect(resolveConnectorBrand({ id: 'playwright-mcp', name: 'Playwright Browser MCP' })).toBe('playwright');
    expect(resolveConnectorBrand({ name: 'Roblox_Studio', url: 'http://localhost:13469/mcp' })).toBe('roblox');
    const logoSvgHtml = renderToStaticMarkup(
      React.createElement(ConnectorLogo, { id: 'github-mcp', name: 'GitHub MCP' }),
    );
    expect(logoSvgHtml).toContain('<svg');
    expect(logoSvgHtml).not.toContain('http://');
    expect(logoSvgHtml).not.toContain('https://');
  });

  it('wires RuntimeApiClient routes for overlay-state, Chrome discovery/permissions, decision_scope, and R6 connectors', async () => {
    const { client, calls } = makeRecorderClient();
    await client.getComputerOverlayState();
    await client.discoverBrowserProfiles();
    await client.cloneBrowserProfile('prof_chrome_1');
    await client.setBotBrowserPermission('bot_1', { profile_id: 'prof_chrome_1', permission: 'allow' });
    await client.setBotBrowserPermission('direct_model', {
      profile_id: 'prof_chrome_1',
      permission: 'allow',
      granted_by: 'settings_matrix',
    });
    await client.allowBrowserSession({
      profile_id: 'prof_chrome_1',
      bot_id: 'direct_model',
      persist: true,
    });
    await client.decideApproval('appr_1', {
      approve: true,
      approval_hash: 'h1',
      workspace_root: 'C:/repo',
      decision_scope: 'always_allow',
    });
    await client.listConnectors();
    await client.githubCommit({ workspace_root: 'C:/repo', message: 'chore: save', stage_all: true });
    await client.githubPush({ workspace_root: 'C:/repo', confirmed: true });
    await client.syncRenderEnvVars({
      service_id: 'srv_1',
      secret_keys: ['API_KEY'],
      workspace_root: 'C:/repo',
    });

    expect(calls.map((c) => c.url)).toEqual([
      '/api/computer/overlay-state',
      '/api/browser/profiles/discover',
      '/api/browser/profiles/prof_chrome_1/clone',
      '/api/bots/bot_1/browser-permissions',
      '/api/bots/direct_model/browser-permissions',
      '/api/browser/session-allow',
      '/api/approvals/appr_1',
      '/api/connectors',
      '/api/connectors/github/commit',
      '/api/connectors/github/push',
      '/api/connectors/render/env/sync',
    ]);
    expect(JSON.parse(calls[4].body || '{}').permission).toBe('allow');
    expect(JSON.parse(calls[5].body || '{}').bot_id).toBe('direct_model');
    expect(JSON.parse(calls[5].body || '{}').persist).toBe(true);
    expect(JSON.parse(calls[6].body || '{}').decision_scope).toBe('always_allow');
    expect(JSON.parse(calls[9].body || '{}').confirmed).toBe(true);
  });
});
