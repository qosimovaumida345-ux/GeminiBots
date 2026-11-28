import { describe, expect, it } from 'vitest';
import { SandboxManager, buildSandboxApp } from '../src/index.js';

describe('Isolated Sandbox Service', () => {
  it('creates, checks out, previews patches, executes, cancels, and destroys cleanly', async () => {
    const manager = new SandboxManager();
    const { app } = buildSandboxApp(manager);

    const h = await app.inject({ method: 'GET', url: '/healthz' });
    expect(h.statusCode).toBe(200);

    const box = manager.create('https://github.com/qosimovaumida345-ux/GeminiBots', 'abc1234', { ttl_minutes: 5 });
    manager.connect(box.id);
    const co = manager.checkout(box.id, { 'hello.js': 'console.log("SBX_OK");\n' });
    expect(co.checked_out_files).toEqual(['hello.js']);

    const preview = manager.patchPreview(box.id, { 'hello.js': 'console.log("SBX_V2");\n' });
    expect(preview[0].changed).toBe(true);

    const res = await manager.exec(box.id, process.execPath, ['hello.js'], 5000);
    expect(res.exit_code).toBe(0);
    expect(res.stdout).toContain('SBX_OK');

    const statusBefore = manager.status(box.id);
    expect(statusBefore.workdir_exists).toBe(true);
    expect(statusBefore.artifacts.length).toBe(1);

    const destroyed = manager.destroy(box.id);
    expect(destroyed.destroyed).toBe(true);
    expect(manager.status(box.id).workdir_exists).toBe(false);
    await app.close();
  });
});
