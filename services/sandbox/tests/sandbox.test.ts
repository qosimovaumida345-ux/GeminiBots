import { describe, expect, it } from 'vitest';
import { buildSandboxApp, SandboxManager } from '../src/index.js';

describe('SandboxManager & HTTP Sandbox Service', () => {
  it('creates sandbox, checks out workspace files, runs allowlisted command, captures artifact, and destroys clean', async () => {
    const { app, manager } = buildSandboxApp(new SandboxManager(), 'sbx_secret_token');

    const unauth = await app.inject({
      method: 'POST',
      url: '/v1/sandboxes',
      payload: { repo_url: 'local://demo', commit_sha: 'HEAD' },
    });
    expect(unauth.statusCode).toBe(401);

    const createdRes = await app.inject({
      method: 'POST',
      url: '/v1/sandboxes',
      headers: { authorization: 'Bearer sbx_secret_token' },
      payload: { repo_url: 'local://demo', commit_sha: 'HEAD', ttl_minutes: 5 },
    });
    expect(createdRes.statusCode).toBe(201);
    const box = createdRes.json();

    const coRes = await app.inject({
      method: 'POST',
      url: `/v1/sandboxes/${box.id}/checkout`,
      headers: { authorization: 'Bearer sbx_secret_token' },
      payload: {
        files: {
          'calc.js': 'module.exports = (a, b) => a * b;\n',
        },
      },
    });
    expect(coRes.statusCode).toBe(200);
    expect(coRes.json().checked_out_files).toEqual(['calc.js']);

    const badPathRes = await app.inject({
      method: 'POST',
      url: `/v1/sandboxes/${box.id}/checkout`,
      headers: { authorization: 'Bearer sbx_secret_token' },
      payload: { files: { '../escape.js': 'bad' } },
    });
    expect(badPathRes.statusCode).toBe(500);

    const execRes = await app.inject({
      method: 'POST',
      url: `/v1/sandboxes/${box.id}/exec`,
      headers: { authorization: 'Bearer sbx_secret_token' },
      payload: {
        executable: 'node',
        args: ['-e', "const mul = require('./calc.js'); console.log('MUL=' + mul(6, 7));"],
      },
    });
    expect(execRes.statusCode).toBe(200);
    expect(execRes.json().exit_code).toBe(0);
    expect(execRes.json().stdout).toContain('MUL=42');

    const artRes = await app.inject({
      method: 'GET',
      url: `/v1/sandboxes/${box.id}/artifacts`,
      headers: { authorization: 'Bearer sbx_secret_token' },
    });
    expect(artRes.json().artifacts.length).toBeGreaterThanOrEqual(1);

    const delRes = await app.inject({
      method: 'DELETE',
      url: `/v1/sandboxes/${box.id}`,
      headers: { authorization: 'Bearer sbx_secret_token' },
    });
    expect(delRes.json().destroyed).toBe(true);
    await app.close();
  });

  it('rejects non-allowlisted executables safely', async () => {
    const manager = new SandboxManager();
    const rec = manager.create('local://demo', 'HEAD');
    await expect(manager.exec(rec.id, 'powershell', ['-Command', 'whoami'])).rejects.toThrow(/allowlist/i);
    manager.destroy(rec.id);
  });

  it('exposes /healthz telemetry and reaps expired sandboxes automatically', async () => {
    const manager = new SandboxManager();
    const { app } = buildSandboxApp(manager);
    const activeBox = manager.create('local://active', 'HEAD', { ttl_minutes: 10 });
    const expiredBox = manager.create('local://expired', 'HEAD', { ttl_minutes: 1 });
    expiredBox.expires_at = Date.now() - 5000;

    const healthBefore = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthBefore.statusCode).toBe(200);
    expect(healthBefore.json().active_sandboxes).toBe(2);
    expect(typeof healthBefore.json().memory_rss_mb).toBe('number');

    const reaped = manager.reapExpired(Date.now());
    expect(reaped).toBe(1);
    expect(manager.status(expiredBox.id).status).toBe('destroyed');
    expect(manager.status(activeBox.id).status).toBe('created');

    manager.destroy(activeBox.id);
    await app.close();
  });

  it('rejects path-based executables, enforces path containment on patchPreview, and fails closed when auth token is unset', async () => {
    const manager = new SandboxManager();
    const rec = manager.create('local://sec', 'HEAD');
    await expect(manager.exec(rec.id, './node', ['-v'])).rejects.toThrow(/bare allowlisted/i);
    await expect(manager.exec(rec.id, 'C:\\Windows\\System32\\cmd.exe', [])).rejects.toThrow(/bare allowlisted/i);
    expect(() => manager.patchPreview(rec.id, { '../escape.txt': 'evil' })).toThrow(/boundary/i);
    manager.destroy(rec.id);

    const { app } = buildSandboxApp(new SandboxManager(), '');
    const failClosed = await app.inject({
      method: 'POST',
      url: '/v1/sandboxes',
      payload: { repo_url: 'local://sec', commit_sha: 'HEAD' },
    });
    expect(failClosed.statusCode).toBe(503);
    await app.close();
  });
});
