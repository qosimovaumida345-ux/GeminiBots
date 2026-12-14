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

function findInstalledBrowser(preferredExecutable) {
  const requested = preferredExecutable && String(preferredExecutable).trim();
  if (requested && fs.existsSync(requested)) {
    return requested;
  }
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

function redactAuditString(raw) {
  return raw
    .replace(/("cookie"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED_COOKIE]"')
    .replace(/("set-cookie"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED_COOKIE]"')
    .replace(/("value"\s*:\s*)"(sk-|nvapi-|whsec_|sk_live_|4[0-9]{12,18}|5[1-5][0-9]{14})[^"]*"/gi, '$1"[REDACTED_SECRET]"');
}

function normalizeRefAttr(raw) {
  return String(raw || '').trim().replace(/^@/, '');
}

async function captureSnapshotRefs(page) {
  return await page
    .evaluate(() => {
      const selector = [
        'a[href]',
        'button',
        'input',
        'textarea',
        'select',
        '[role="button"]',
        '[role="link"]',
        '[role="tab"]',
        '[role="textbox"]',
        '[role="checkbox"]',
        '[role="combobox"]',
        '[data-testid]',
        'h1',
        'h2',
        'h3',
      ].join(',');
      const seen = new Set();
      const out = [];
      let idx = 1;
      for (const el of document.querySelectorAll(selector)) {
        if (seen.has(el)) continue;
        seen.add(el);
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const idStr = `e${idx}`;
        idx += 1;
        el.setAttribute('data-gb-ref', idStr);
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : '');
        const ariaLabel = el.getAttribute('aria-label') || '';
        const testId = el.getAttribute('data-testid') || '';
        const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90);
        const placeholder = el.getAttribute('placeholder') || '';
        const href = el.getAttribute('href') || '';
        const name = (ariaLabel || text || placeholder || testId).slice(0, 80);
        out.push({
          ref: `@${idStr}`,
          tag,
          role,
          name,
          text,
          test_id: testId || undefined,
          placeholder: placeholder || undefined,
          href: href ? href.slice(0, 140) : undefined,
          disabled: Boolean(el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'),
          rect: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          },
        });
        if (out.length >= 120) break;
      }
      return out;
    })
    .catch(() => []);
}

async function run() {
  const inputRaw = await readStdin();
  const req = JSON.parse(inputRaw);
  const exe = findInstalledBrowser(req.executable_path);
  const baseArgs = [
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
  ];
  const profileDirName = req.profile_directory && String(req.profile_directory).trim();
  const persistentArgs = profileDirName
    ? [...baseArgs, `--profile-directory=${profileDirName}`]
    : baseArgs;

  const hasDisplay = process.platform === 'win32' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
  const envHeadless =
    process.env.GEMINI_BOTS_BROWSER_HEADLESS === '1' ||
    process.env.GEMINI_BOTS_BROWSER_HEADLESS === 'true';
  const wantsHeadless = req.headless === true || envHeadless || !hasDisplay;
  const viewport = req.viewport && req.viewport.width && req.viewport.height
    ? { width: Number(req.viewport.width), height: Number(req.viewport.height) }
    : { width: 1280, height: 800 };

  let browser = null;
  let context = null;
  let page = null;
  let attachedOverCdp = false;
  const stepLogs = [];

  if (req.cdp_url && String(req.cdp_url).trim()) {
    try {
      browser = await chromium.connectOverCDP(String(req.cdp_url).trim());
      attachedOverCdp = true;
      context = browser.contexts()[0] || (await browser.newContext({ viewport }));
      page = await context.newPage();
      await page.setViewportSize(viewport).catch(() => {});
      stepLogs.push(`Attached via CDP to active profile browser (${req.cdp_url})`);
    } catch (cdpErr) {
      stepLogs.push(`CDP attach unavailable (${cdpErr?.message || cdpErr}); falling back to ephemeral browser context`);
      browser = await chromium.launch({
        headless: wantsHeadless,
        executablePath: exe,
        ignoreDefaultArgs: ['--enable-automation'],
        args: baseArgs,
      });
      context = await browser.newContext({ viewport });
      page = await context.newPage();
    }
  } else if (req.profile_dir && String(req.profile_dir).trim()) {
    fs.mkdirSync(String(req.profile_dir), { recursive: true });
    context = await chromium.launchPersistentContext(String(req.profile_dir), {
      headless: wantsHeadless,
      executablePath: exe,
      ignoreDefaultArgs: ['--enable-automation'],
      viewport,
      args: persistentArgs,
    });
    page = context.pages()[0] || (await context.newPage());
  } else {
    browser = await chromium.launch({
      headless: wantsHeadless,
      executablePath: exe,
      ignoreDefaultArgs: ['--enable-automation'],
      args: baseArgs,
    });
    context = await browser.newContext({ viewport });
    page = await context.newPage();
  }

  const consoleErrors = [];
  const networkFailures = [];
  let consoleEventSeq = 0;
  let networkFailureSeq = 0;

  page.on('console', (msg) => {
    const type = msg.type();
    if (type === 'error' || type === 'warning') {
      consoleEventSeq += 1;
      consoleErrors.push({
        seq: consoleEventSeq,
        level: type,
        text: String(msg.text() || '').slice(0, 800),
        timestamp: new Date().toISOString(),
      });
      if (consoleErrors.length > 200) consoleErrors.shift();
    }
  });
  page.on('pageerror', (err) => {
    consoleEventSeq += 1;
    consoleErrors.push({
      seq: consoleEventSeq,
      level: 'pageerror',
      text: String(err?.message || err).slice(0, 800),
      timestamp: new Date().toISOString(),
    });
    if (consoleErrors.length > 200) consoleErrors.shift();
  });
  page.on('requestfailed', (failedReq) => {
    networkFailureSeq += 1;
    networkFailures.push({
      seq: networkFailureSeq,
      url: failedReq.url(),
      method: failedReq.method(),
      status: null,
      reason: failedReq.failure()?.errorText || 'request_failed',
      timestamp: new Date().toISOString(),
    });
    if (networkFailures.length > 200) networkFailures.shift();
  });
  page.on('response', (resp) => {
    if (resp.status() >= 400) {
      networkFailureSeq += 1;
      networkFailures.push({
        seq: networkFailureSeq,
        url: resp.url(),
        method: resp.request().method(),
        status: resp.status(),
        reason: resp.statusText() || `HTTP ${resp.status()}`,
        timestamp: new Date().toISOString(),
      });
      if (networkFailures.length > 200) networkFailures.shift();
    }
  });

  let failedStep = null;
  let failureLocator = null;
  let failureReason = null;
  let screenshotPath = null;
  const screenshotPaths = [];
  let accessibilitySnapshot = null;
  let extractedText = null;
  let extractedLinks = [];
  let latestRefs = [];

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
        } else if (s.action === 'wait_for') {
          const rawVal = s.value !== undefined && s.value !== null ? String(s.value).trim() : '';
          const timeoutMs = /^\d+$/.test(rawVal) ? Math.min(30000, Math.max(50, Number(rawVal))) : 10000;
          if (s.selector) {
            await page.locator(s.selector).first().waitFor({ state: 'visible', timeout: timeoutMs });
            stepLogs.push(`Waited for selector (${s.selector})`);
          } else if (/^\d+$/.test(rawVal)) {
            await page.waitForTimeout(timeoutMs);
            stepLogs.push(`Waited ${timeoutMs}ms`);
          } else if (rawVal) {
            await page.getByText(rawVal).first().waitFor({ state: 'visible', timeout: 10000 });
            stepLogs.push(`Waited for text "${rawVal}"`);
          } else {
            await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
            stepLogs.push('Waited for page load');
          }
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
        } else if (s.action === 'snapshot_refs') {
          latestRefs = await captureSnapshotRefs(page);
          stepLogs.push(`Captured ${latestRefs.length} element refs`);
        } else if (s.action === 'click_ref') {
          const rid = normalizeRefAttr(s.ref_id || s.selector || s.value);
          if (!rid) throw new Error('click_ref requires ref_id (e.g. "@e1")');
          await page.locator(`[data-gb-ref="${rid}"]`).first().click({ timeout: 5000 });
          if (s.settle_ms) await page.waitForTimeout(Math.min(10000, Number(s.settle_ms)));
          latestRefs = await captureSnapshotRefs(page);
          stepLogs.push(`Clicked @${rid}`);
        } else if (s.action === 'type_ref') {
          const rid = normalizeRefAttr(s.ref_id || s.selector);
          if (!rid) throw new Error('type_ref requires ref_id (e.g. "@e2")');
          const loc = page.locator(`[data-gb-ref="${rid}"]`).first();
          await loc.fill(s.value || '', { timeout: 5000 });
          if (s.role === 'submit') {
            await loc.press('Enter');
          }
          if (s.settle_ms) await page.waitForTimeout(Math.min(10000, Number(s.settle_ms)));
          latestRefs = await captureSnapshotRefs(page);
          stepLogs.push(`Typed into @${rid}`);
        } else if (s.action === 'reload_and_verify') {
          const consoleStartSeq = consoleEventSeq;
          const netStartSeq = networkFailureSeq;
          try {
            await page.reload({ waitUntil: 'networkidle', timeout: 15000 });
          } catch {
            await page.reload({ waitUntil: 'load', timeout: 15000 });
          }
          await page.waitForTimeout(Math.min(8000, Math.max(100, Number(s.settle_ms || 400))));
          latestRefs = await captureSnapshotRefs(page);
          if (s.value && String(s.value).trim()) {
            const bodyTxt = await page.locator('body').innerText({ timeout: 4000 }).catch(() => '');
            if (!bodyTxt.includes(String(s.value))) {
              throw new Error(`Expected text after reload not found: "${s.value}"`);
            }
          }
          if (s.role === 'screenshot') {
            screenshotPath = path.join(req.artifact_dir, `${req.context_id}_reload_${i}.png`);
            await page.screenshot({ path: screenshotPath, fullPage: true });
            screenshotPaths.push(screenshotPath);
          }
          const newErrs = consoleErrors.filter(
            (e) => e.seq > consoleStartSeq && (e.level === 'error' || e.level === 'pageerror'),
          );
          const newNet = networkFailures.filter((e) => e.seq > netStartSeq);
          if (newErrs.length > 0 || newNet.length > 0) {
            throw new Error(
              `Post-reload QA detected ${newErrs.length} console/page error(s) and ${newNet.length} network failure(s)`,
            );
          }
          stepLogs.push(`Reloaded & verified cleanly (${latestRefs.length} refs, 0 console/network errors)`);
        } else if (s.action === 'screenshot') {
          screenshotPath = path.join(req.artifact_dir, `${req.context_id}_shot_${i}.png`);
          await page.screenshot({ path: screenshotPath, fullPage: true });
          screenshotPaths.push(screenshotPath);
          stepLogs.push(`Saved screenshot: ${screenshotPath}`);
        } else {
          throw new Error(`Unsupported browser action: ${s.action}`);
        }
      } catch (err) {
        failedStep = i;
        failureLocator = s.selector || (s.role ? `${s.role}:${s.label}` : s.action);
        failureReason = err.message;
        const failShot = path.join(req.artifact_dir, `${req.context_id}_fail_${i}.png`);
        await page
          .screenshot({ path: failShot, fullPage: true })
          .then(() => {
            screenshotPath = failShot;
            screenshotPaths.push(failShot);
          })
          .catch(() => {});
        break;
      }
    }
  } finally {
    const finalUrl = page ? page.url() : '';
    const metaRedactedPath = path.join(req.artifact_dir, `${req.context_id}_audit.json`);
    fs.writeFileSync(
      metaRedactedPath,
      redactAuditString(
        JSON.stringify(
          {
            context_id: req.context_id,
            final_url: finalUrl,
            failed_step: failedStep,
            failure_locator: failureLocator,
            failure_reason: failureReason,
            step_logs: stepLogs,
            console_errors: consoleErrors,
            network_failures: networkFailures,
          },
          null,
          2,
        ),
      ),
    );
    if (attachedOverCdp) {
      if (page) await page.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
    } else {
      if (context) await context.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
    }

    process.stdout.write(
      JSON.stringify({
        ok: failedStep === null,
        context_id: req.context_id,
        final_url: finalUrl,
        failed_step: failedStep,
        failure_locator: failureLocator,
        failure_reason: failureReason,
        screenshot_path: screenshotPath,
        screenshot_paths: screenshotPaths,
        trace_path: null,
        accessibility_snapshot: accessibilitySnapshot,
        extracted_text: extractedText,
        extracted_links: extractedLinks,
        refs: latestRefs,
        console_errors: consoleErrors,
        network_failures: networkFailures,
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
