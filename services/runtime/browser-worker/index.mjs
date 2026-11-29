import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';

function loadPlaywright() {
  const roots = [
    import.meta.url,
    join(process.cwd(), 'package.json'),
    join(process.env.APPDATA || '', 'npm', 'package.json'),
    join(process.env.LOCALAPPDATA || '', 'npm', 'package.json'),
    join(dirname(process.execPath), 'package.json'),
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

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function findInstalledBrowser() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

function redactTraceString(raw) {
  return raw
    .replace(/("cookie"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED_COOKIE]"')
    .replace(/("set-cookie"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED_COOKIE]"')
    .replace(/("value"\s*:\s*)"(sk-|nvapi-|4[0-9]{12,18}|5[1-5][0-9]{14})[^"]*"/gi, '$1"[REDACTED_SECRET]"');
}

async function run() {
  const inputRaw = await readStdin();
  const req = JSON.parse(inputRaw);
  const exe = findInstalledBrowser();
  const browser = await chromium.launch({
    headless: true,
    executablePath: exe,
    args: ['--disable-gpu', '--no-first-run'],
  });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  await context.tracing.start({ screenshots: true, snapshots: true });
  const page = await context.newPage();

  const stepLogs = [];
  let failedStep = null;
  let failureLocator = null;
  let failureReason = null;
  let screenshotPath = null;
  let accessibilitySnapshot = null;
  let extractedText = null;
  let extractedLinks = [];

  try {
    for (let i = 0; i < req.steps.length; i++) {
      const s = req.steps[i];
      try {
        if (s.action === 'open') {
          await page.goto(s.url, { waitUntil: 'domcontentloaded', timeout: 20000 });
          stepLogs.push(`Opened: ${s.url}`);
        } else if (s.action === 'search') {
          const q = encodeURIComponent(String(s.value || ''));
          await page.goto(`https://duckduckgo.com/?q=${q}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
          await page.waitForTimeout(1000);
          extractedLinks = await page
            .evaluate(() =>
              Array.from(document.querySelectorAll('a[data-testid="result-title-a"], a.result__a'))
                .slice(0, 8)
                .map((a) => ({ title: a.textContent?.trim() || '', url: a.getAttribute('href') || '' })),
            )
            .catch(() => []);
          extractedText = await page.locator('body').innerText().catch(() => '');
          stepLogs.push(`Browser search completed for "${s.value || ''}"`);
        } else if (s.action === 'accessibility_tree') {
          accessibilitySnapshot = await page.locator('body').ariaSnapshot();
          stepLogs.push('Captured accessibility tree');
        } else if (s.action === 'extract_text') {
          const loc = s.selector ? page.locator(s.selector).first() : page.locator('body');
          extractedText = String(await loc.innerText({ timeout: 5000 })).slice(0, 12000);
          stepLogs.push(`Extracted page text (${extractedText.length} chars)`);
        } else if (s.action === 'extract_links') {
          extractedLinks = await page
            .evaluate(() =>
              Array.from(document.querySelectorAll('a[href]'))
                .map((a) => ({ title: (a.textContent || '').trim().slice(0, 120), url: a.href }))
                .filter((x) => x.url.startsWith('http'))
                .slice(0, 30),
            )
            .catch(() => []);
          stepLogs.push(`Extracted ${extractedLinks.length} links`);
        } else if (s.action === 'click' || s.action === 'tap') {
          if (s.role && s.label) {
            await page.getByRole(s.role, { name: s.label }).first().click({ timeout: 5000 });
            stepLogs.push(`Clicked (role=${s.role}, label=${s.label})`);
          } else if (s.selector) {
            await page.locator(s.selector).first().click({ timeout: 5000 });
            stepLogs.push(`Clicked (${s.selector})`);
          } else if (s.coords) {
            if (!s.screenshot_version) {
              throw new Error('Coordinate clicks must include screenshot_version');
            }
            await page.mouse.click(s.coords[0], s.coords[1]);
            stepLogs.push(`Virtual cursor clicked (${s.coords[0]}, ${s.coords[1]})`);
          }
        } else if (s.action === 'type') {
          const target = s.label
            ? page.getByLabel(s.label).first()
            : page.locator(s.selector).first();
          await target.fill(s.value || '', { timeout: 5000 });
          stepLogs.push(`Typed into (${s.label || s.selector})`);
        } else if (s.action === 'press_key') {
          await page.keyboard.press(s.value || 'Enter');
          stepLogs.push(`Pressed key (${s.value || 'Enter'})`);
        } else if (s.action === 'scroll') {
          const delta = Number(s.value || 480);
          await page.mouse.wheel(0, delta);
          stepLogs.push(`Scrolled (${delta}px)`);
        } else if (s.action === 'select') {
          const target = s.label
            ? page.getByLabel(s.label).first()
            : page.locator(s.selector).first();
          await target.selectOption(s.value || '', { timeout: 5000 });
          stepLogs.push(`Selected (${s.label || s.selector} = ${s.value})`);
        } else if (s.action === 'upload') {
          await page.locator(s.selector || 'input[type="file"]').first().setInputFiles(s.value);
          stepLogs.push(`Uploaded file (${path.basename(s.value || '')})`);
        } else if (s.action === 'assert_text') {
          const loc = s.selector ? page.locator(s.selector).first() : page.locator('body');
          const txt = await loc.innerText({ timeout: 4000 });
          if (!txt.includes(s.value || '')) {
            throw new Error(`Expected text not found: "${s.value}" (actual: "${txt.slice(0, 120)}")`);
          }
          stepLogs.push(`Verified text: "${s.value}"`);
        } else if (s.action === 'assert_url') {
          const current = page.url();
          if (!current.includes(s.value || '')) {
            throw new Error(`Unexpected URL: expected="${s.value}", actual="${current}"`);
          }
          stepLogs.push(`Verified URL: ${current}`);
        } else if (s.action === 'screenshot') {
          screenshotPath = path.join(req.artifact_dir, `${req.context_id}_shot_${i}.png`);
          await page.screenshot({ path: screenshotPath, fullPage: true });
          stepLogs.push(`Saved screenshot: ${screenshotPath}`);
        }
      } catch (err) {
        failedStep = i;
        failureLocator = s.selector || (s.role ? `${s.role}:${s.label}` : s.action);
        failureReason = err.message;
        screenshotPath = path.join(req.artifact_dir, `${req.context_id}_fail_${i}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
        break;
      }
    }
  } finally {
    const rawTracePath = path.join(req.artifact_dir, `${req.context_id}_trace.zip`);
    await context.tracing.stop({ path: rawTracePath }).catch(() => {});
    const metaRedactedPath = path.join(req.artifact_dir, `${req.context_id}_audit.json`);
    fs.writeFileSync(
      metaRedactedPath,
      redactTraceString(
        JSON.stringify(
          {
            context_id: req.context_id,
            final_url: page.url(),
            failed_step: failedStep,
            failure_locator: failureLocator,
            failure_reason: failureReason,
            step_logs: stepLogs,
          },
          null,
          2,
        ),
      ),
    );
    await context.close();
    await browser.close();

    process.stdout.write(
      JSON.stringify({
        ok: failedStep === null,
        context_id: req.context_id,
        final_url: page.url(),
        failed_step: failedStep,
        failure_locator: failureLocator,
        failure_reason: failureReason,
        screenshot_path: screenshotPath,
        trace_path: rawTracePath,
        accessibility_snapshot: accessibilitySnapshot,
        extracted_text: extractedText,
        extracted_links: extractedLinks,
        cookies_redacted: true,
        step_logs: stepLogs,
      }),
    );
  }
}

run().catch((err) => {
  process.stderr.write(String(err?.stack || err));
  process.exit(1);
});
