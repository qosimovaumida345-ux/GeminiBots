import http from 'node:http';

export interface BrowserErrorTarget {
  server: http.Server;
  corsServer: http.Server;
  port: number;
  corsPort: number;
  url: string;
  okUrl: string;
  fail500Url: string;
  corsBlockedUrl: string;
  close: () => Promise<void>;
}

/**
 * Starts a pair of local HTTP servers on 127.0.0.1:0:
 * - Main page (`/`) emits deterministic `console.error`, an HTTP 500 fetch (`/api/fail-500`),
 *   and a cross-origin CORS-blocked fetch against `corsServer` (`/cors-blocked`).
 * - Clean route (`/ok`) serves a valid 200 HTML page with zero errors.
 */
export async function startBrowserErrorTarget(): Promise<BrowserErrorTarget> {
  const corsServer = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0];
    if (cleanPath === '/cors-blocked') {
      // Intentionally omit Access-Control-Allow-Origin so browser blocks cross-origin read
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, cors: 'missing-allow-origin' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found on CORS origin' }));
  });

  await new Promise<void>((resolve) => {
    corsServer.listen(0, '127.0.0.1', () => resolve());
  });
  const corsAddr = corsServer.address();
  if (!corsAddr || typeof corsAddr === 'string') {
    throw new Error('Failed to bind CORS origin server');
  }
  const corsPort = corsAddr.port;
  const corsBlockedUrl = `http://127.0.0.1:${corsPort}/cors-blocked`;

  let baseUrl = '';
  const server = http.createServer((req, res) => {
    const cleanPath = (req.url || '/').split('?')[0];

    if (cleanPath === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (cleanPath === '/api/fail-500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'E2E_HTTP_500_FAILURE', status: 500 }));
      return;
    }

    if (cleanPath === '/ok') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><title>E2E Clean Page</title></head><body><h1 id="status">OK</h1></body></html>',
      );
      return;
    }

    if (cleanPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html>
<head><title>E2E Browser Error Target</title></head>
<body>
  <h1>E2E Browser Error Target</h1>
  <div id="status">running</div>
  <script>
    (async function () {
      console.error('E2E_BROWSER_CONSOLE_ERROR: deterministic runtime error');
      try {
        await fetch('${baseUrl}/api/fail-500');
      } catch (_) {}
      try {
        await fetch('${corsBlockedUrl}');
      } catch (_) {}
      document.getElementById('status').textContent = 'errors-triggered';
    })();
  </script>
</body>
</html>`);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const mainAddr = server.address();
  if (!mainAddr || typeof mainAddr === 'string') {
    throw new Error('Failed to bind Browser Error Target server');
  }
  baseUrl = `http://127.0.0.1:${mainAddr.port}`;

  return {
    server,
    corsServer,
    port: mainAddr.port,
    corsPort,
    url: baseUrl,
    okUrl: `${baseUrl}/ok`,
    fail500Url: `${baseUrl}/api/fail-500`,
    corsBlockedUrl,
    async close() {
      await Promise.all([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => corsServer.close(() => resolve())),
      ]);
    },
  };
}
