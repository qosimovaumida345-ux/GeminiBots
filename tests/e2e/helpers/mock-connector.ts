import http from 'node:http';

export interface CapturedConnectorRequest {
  timestamp: number;
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export interface MockConnectorOptions {
  validTokens?: Partial<Record<'github' | 'linear' | 'supabase' | 'cloudflare', string>>;
  defaultToken?: string;
}

export interface MockConnectorServer {
  server: http.Server;
  port: number;
  url: string;
  seenRequests: CapturedConnectorRequest[];
  close: () => Promise<void>;
}

function extractAuthToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith('bearer ')) {
    return trimmed.slice(7).trim();
  }
  return trimmed;
}

export async function startMockConnectorServer(
  options: MockConnectorOptions = {},
): Promise<MockConnectorServer> {
  const defaultToken = options.defaultToken ?? 'e2e-connector-valid-token';
  const validTokens = {
    github: options.validTokens?.github ?? defaultToken,
    linear: options.validTokens?.linear ?? defaultToken,
    supabase: options.validTokens?.supabase ?? defaultToken,
    cloudflare: options.validTokens?.cloudflare ?? defaultToken,
  };
  const seenRequests: CapturedConnectorRequest[] = [];

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const rawUrl = req.url || '/';
    const cleanPath = rawUrl.split('?')[0];

    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const rawText = Buffer.concat(chunks).toString('utf8');
    let parsedBody: unknown = undefined;
    if (rawText) {
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        parsedBody = rawText;
      }
    }

    seenRequests.push({
      timestamp: Date.now(),
      method,
      path: cleanPath,
      headers: req.headers,
      body: parsedBody,
    });

    const token = extractAuthToken(
      typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
    );

    const sendJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(body));
    };

    // GitHub endpoints (/user, /user/repos, /repos/:owner/:repo, /repos/:owner/:repo/pulls)
    if (method === 'GET' && cleanPath === '/user') {
      if (token !== validTokens.github) {
        sendJson(401, { message: 'Bad credentials' });
        return;
      }
      sendJson(
        200,
        {
          id: 1001,
          login: 'e2e-octocat',
          name: 'E2E Octocat',
          email: 'octocat@e2e.local',
        },
        { 'x-oauth-scopes': 'repo, read:user, workflow' },
      );
      return;
    }

    if (method === 'GET' && (cleanPath === '/user/repos' || cleanPath.startsWith('/repos/'))) {
      if (token !== validTokens.github) {
        sendJson(401, { message: 'Bad credentials' });
        return;
      }
      sendJson(200, [
        {
          id: 2001,
          name: 'gemini-bots-demo',
          full_name: 'e2e-octocat/gemini-bots-demo',
          private: false,
          default_branch: 'main',
          html_url: 'https://github.com/e2e-octocat/gemini-bots-demo',
        },
      ]);
      return;
    }

    if (method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/pulls$/.test(cleanPath)) {
      if (token !== validTokens.github) {
        sendJson(401, { message: 'Bad credentials' });
        return;
      }
      sendJson(201, {
        id: 3001,
        number: 42,
        title: (parsedBody as Record<string, unknown> | undefined)?.title ?? 'E2E PR',
        html_url: 'https://github.com/e2e-octocat/gemini-bots-demo/pull/42',
      });
      return;
    }

    // Linear GraphQL endpoint (/graphql)
    if (method === 'POST' && (cleanPath === '/' || cleanPath === '/graphql' || cleanPath === '/linear/graphql')) {
      if (token !== validTokens.linear) {
        sendJson(401, { errors: [{ message: 'Authentication required' }] });
        return;
      }
      sendJson(200, {
        data: {
          viewer: {
            id: 'lin_user_1',
            name: 'E2E Linear User',
            email: 'linear@e2e.local',
            assignedIssues: {
              nodes: [
                {
                  id: 'issue_1',
                  identifier: 'ENG-101',
                  title: 'Verify connector auto-linking',
                  url: 'https://linear.app/e2e/issue/ENG-101',
                  state: { id: 'st_1', name: 'In Progress' },
                },
              ],
            },
          },
        },
      });
      return;
    }

    // Supabase endpoints (/projects, /projects/:ref/api-keys, /projects/:ref/database/migrations)
    if (method === 'GET' && cleanPath === '/projects') {
      if (token !== validTokens.supabase) {
        sendJson(401, { message: 'Unauthorized' });
        return;
      }
      sendJson(200, [
        { id: 'proj_e2e_1', name: 'e2e-supabase-app', region: 'us-east-1', status: 'ACTIVE_HEALTHY' },
      ]);
      return;
    }

    if (method === 'GET' && /^\/projects\/[^/]+\/api-keys$/.test(cleanPath)) {
      if (token !== validTokens.supabase) {
        sendJson(401, { message: 'Unauthorized' });
        return;
      }
      sendJson(200, [{ name: 'anon', api_key: 'sb_anon_e2e_placeholder_key' }]);
      return;
    }

    if (method === 'GET' && /^\/projects\/[^/]+\/database\/migrations$/.test(cleanPath)) {
      if (token !== validTokens.supabase) {
        sendJson(401, { message: 'Unauthorized' });
        return;
      }
      sendJson(200, [{ version: '20261201000001', name: 'init_e2e' }]);
      return;
    }

    // Cloudflare endpoints (/user/tokens/verify, /accounts, /accounts/:id/pages/projects, /accounts/:id/workers/scripts)
    if (method === 'GET' && cleanPath === '/user/tokens/verify') {
      if (token !== validTokens.cloudflare) {
        sendJson(401, { success: false, errors: [{ code: 1000, message: 'Invalid access token' }] });
        return;
      }
      sendJson(200, {
        success: true,
        errors: [],
        messages: [],
        result: { id: 'cf_tok_1', status: 'active' },
      });
      return;
    }

    if (method === 'GET' && cleanPath === '/accounts') {
      if (token !== validTokens.cloudflare) {
        sendJson(401, { success: false, errors: [{ message: 'Invalid access token' }] });
        return;
      }
      sendJson(200, {
        success: true,
        result: [{ id: 'cf_acc_e2e', name: 'E2E Cloudflare Account' }],
      });
      return;
    }

    if (
      method === 'GET' &&
      (/^\/accounts\/[^/]+\/pages\/projects$/.test(cleanPath) ||
        /^\/accounts\/[^/]+\/workers\/scripts$/.test(cleanPath))
    ) {
      if (token !== validTokens.cloudflare) {
        sendJson(401, { success: false, errors: [{ message: 'Invalid access token' }] });
        return;
      }
      sendJson(200, { success: true, result: [] });
      return;
    }

    sendJson(404, { error: `Unknown Mock Connector endpoint: ${method} ${cleanPath}` });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind Mock Connector server');
  }

  return {
    server,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    seenRequests,
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
