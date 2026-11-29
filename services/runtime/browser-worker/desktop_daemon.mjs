import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';

function loadPlaywright() {
  const roots = [
    import.meta.url,
    path.join(process.cwd(), 'package.json'),
    path.join(process.env.APPDATA || '', 'npm', 'package.json'),
    path.join(process.env.LOCALAPPDATA || '', 'npm', 'package.json'),
    path.join(path.dirname(process.execPath), 'package.json'),
  ];
  for (const base of roots) {
    try {
      const req = createRequire(base);
      return req('playwright');
    } catch {}
    try {
      const req = createRequire(base);
      return req('playwright-core');
    } catch {}
  }
  throw new Error('Playwright package not found in workspace or global npm node_modules');
}

const { chromium } = loadPlaywright();

function findInstalledBrowser() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

const VIEWPORT = { width: 1280, height: 760 };

let browser = null;
let context = null;
let page = null;
let cursorX = 640;
let cursorY = 380;

async function ensurePage() {
  if (page && !page.isClosed()) return page;
  const exe = findInstalledBrowser();
  browser = await chromium.launch({
    headless: true,
    executablePath: exe,
    args: ['--disable-gpu', '--no-first-run', '--disable-blink-features=AutomationControlled'],
  });
  context = await browser.newContext({ viewport: VIEWPORT });
  page = await context.newPage();
  await page.setContent(`
    <html>
      <body style="margin:0;background:#111318;color:#e5e7eb;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;">
        <div style="text-align:center;max-width:520px;padding:24px;border:1px solid #2b2f3a;border-radius:16px;background:#181b22;">
          <h2 style="margin:0 0 8px 0;font-weight:600;color:#fff;">Gemini Bots Isolated Browser Screen</h2>
          <p style="margin:0;font-size:14px;color:#9ca3af;">Ready for virtual pointer navigation, web search, visual inspection, and GUI interaction.</p>
        </div>
      </body>
    </html>
  `);
  return page;
}

async function captureFrameWithOverlay(p, clickPulse = false) {
  // Inject a temporary lightweight pointer visual overlay solely in the isolated page for crisp recording
  await p
    .evaluate(
      ({ x, y, pulse }) => {
        let el = document.getElementById('__gemini_bot_cursor');
        if (!el) {
          el = document.createElement('div');
          el.id = '__gemini_bot_cursor';
          el.style.position = 'fixed';
          el.style.zIndex = '2147483647';
          el.style.pointerEvents = 'none';
          el.style.width = '22px';
          el.style.height = '22px';
          el.style.transform = 'translate(-2px, -2px)';
          el.innerHTML =
            '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2 L19 12 L12 13.5 L15 20 L12.5 21.2 L9.4 14.5 L4 18 Z" fill="#818cf8" stroke="#ffffff" stroke-width="1.6"/></svg>';
          document.documentElement.appendChild(el);
        }
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
        if (pulse) {
          el.style.filter = 'drop-shadow(0 0 8px #a5b4fc)';
        } else {
          el.style.filter = 'drop-shadow(0 2px 4px rgba(0,0,0,0.6))';
        }
      },
      { x: cursorX, y: cursorY, pulse: clickPulse },
    )
    .catch(() => {});

  const buf = await p.screenshot({ type: 'png' });
  const title = await p.title().catch(() => '');
  const aria = await p.locator('body').ariaSnapshot().catch(() => '');
  return {
    png_base64: buf.toString('base64'),
    url: p.url(),
    title,
    cursor_x: cursorX,
    cursor_y: cursorY,
    viewport_width: VIEWPORT.width,
    viewport_height: VIEWPORT.height,
    accessibility_summary: String(aria).slice(0, 6000),
  };
}

async function handleCommand(cmd) {
  const action = String(cmd.action || 'snapshot');
  if (action === 'close') {
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    browser = null;
    context = null;
    page = null;
    return { ok: true, closed: true };
  }
  const p = await ensurePage();
  let clickPulse = false;

  if (action === 'open_url' && cmd.url) {
    await p.goto(String(cmd.url), { waitUntil: 'domcontentloaded', timeout: 25000 });
  } else if (action === 'search_web' && cmd.query) {
    const q = encodeURIComponent(String(cmd.query));
    await p.goto(`https://duckduckgo.com/?q=${q}`, { waitUntil: 'domcontentloaded', timeout: 25000 });
  } else if (action === 'move_cursor') {
    cursorX = Math.max(0, Math.min(VIEWPORT.width - 1, Number(cmd.x ?? cursorX)));
    cursorY = Math.max(0, Math.min(VIEWPORT.height - 1, Number(cmd.y ?? cursorY)));
    await p.mouse.move(cursorX, cursorY);
  } else if (action === 'click' || action === 'double_click' || action === 'right_click') {
    if (cmd.selector) {
      const loc = p.locator(String(cmd.selector)).first();
      const box = await loc.boundingBox({ timeout: 6000 });
      if (box) {
        cursorX = Math.round(box.x + box.width / 2);
        cursorY = Math.round(box.y + box.height / 2);
      }
      if (action === 'double_click') await loc.dblclick({ timeout: 6000 });
      else if (action === 'right_click') await loc.click({ button: 'right', timeout: 6000 });
      else await loc.click({ timeout: 6000 });
    } else {
      cursorX = Math.max(0, Math.min(VIEWPORT.width - 1, Number(cmd.x ?? cursorX)));
      cursorY = Math.max(0, Math.min(VIEWPORT.height - 1, Number(cmd.y ?? cursorY)));
      await p.mouse.move(cursorX, cursorY);
      if (action === 'double_click') await p.mouse.dblclick(cursorX, cursorY);
      else if (action === 'right_click') await p.mouse.click(cursorX, cursorY, { button: 'right' });
      else await p.mouse.click(cursorX, cursorY);
    }
    clickPulse = true;
    await p.waitForTimeout(250);
  } else if (action === 'type_text') {
    let verifiedText = null;
    let verificationOk = null;
    const expected = String(cmd.text || '');
    if (cmd.selector) {
      const loc = p.locator(String(cmd.selector)).first();
      const box = await loc.boundingBox({ timeout: 6000 }).catch(() => null);
      if (box) {
        cursorX = Math.round(box.x + box.width / 2);
        cursorY = Math.round(box.y + box.height / 2);
      }
      await loc.fill(expected, { timeout: 6000 });
      verifiedText = await loc.inputValue({ timeout: 2000 }).catch(async () => (await loc.textContent().catch(() => null)));
      if (verifiedText !== null) {
        verificationOk = verifiedText.includes(expected) || (expected === '' && verifiedText === '');
      }
    } else {
      await p.keyboard.type(expected, { delay: 18 });
      const activeVal = await p.evaluate(() => {
        const el = document.activeElement;
        if (!el) return null;
        if ('value' in el && typeof el.value === 'string') return el.value;
        if (el.isContentEditable) return el.textContent || '';
        return null;
      }).catch(() => null);
      if (activeVal !== null) {
        verifiedText = String(activeVal);
        verificationOk = verifiedText.includes(expected);
      }
    }
    const snap = await captureFrameWithOverlay(p, false);
    return {
      ok: true,
      ...snap,
      verified_text: verifiedText,
      verification_ok: verificationOk,
    };
  } else if (action === 'press_key') {
    await p.keyboard.press(String(cmd.key || 'Enter'));
    await p.waitForTimeout(200);
  } else if (action === 'scroll') {
    const dy = Number(cmd.delta_y ?? 480);
    const dx = Number(cmd.delta_x ?? 0);
    await p.mouse.wheel(dx, dy);
    await p.waitForTimeout(220);
  }

  const snap = await captureFrameWithOverlay(p, clickPulse);
  return { ok: true, ...snap };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let id = null;
  try {
    const req = JSON.parse(trimmed);
    id = req.id ?? null;
    const result = await handleCommand(req);
    process.stdout.write(JSON.stringify({ id, ok: true, result }) + '\n');
  } catch (err) {
    process.stdout.write(JSON.stringify({ id, ok: false, error: String(err?.message || err) }) + '\n');
  }
});

process.on('SIGTERM', async () => {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  process.exit(0);
});
