import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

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

  // Always create a clean isolated BrowserContext per run (separate cookies/storage & virtual pointer).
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

  try {
    for (let i = 0; i < req.steps.length; i++) {
      const s = req.steps[i];
      try {
        if (s.action === 'open') {
          await page.goto(s.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
          stepLogs.push(`Ochildi: ${s.url}`);
        } else if (s.action === 'accessibility_tree') {
          accessibilitySnapshot = await page.locator('body').ariaSnapshot();
          stepLogs.push('Accessibility daraxti olindi');
        } else if (s.action === 'click' || s.action === 'tap') {
          if (s.role && s.label) {
            await page.getByRole(s.role, { name: s.label }).first().click({ timeout: 5000 });
            stepLogs.push(`Bosildi (role=${s.role}, label=${s.label})`);
          } else if (s.selector) {
            await page.locator(s.selector).first().click({ timeout: 5000 });
            stepLogs.push(`Bosildi (${s.selector})`);
          } else if (s.coords) {
            if (!s.screenshot_version) {
              throw new Error('Koordinata bilan bosish screenshot_version ga boglanishi shart');
            }
            await page.mouse.click(s.coords[0], s.coords[1]);
            stepLogs.push(`Virtual sichqoncha bosdi (${s.coords[0]}, ${s.coords[1]})`);
          }
        } else if (s.action === 'type') {
          const target = s.label
            ? page.getByLabel(s.label).first()
            : page.locator(s.selector).first();
          await target.fill(s.value || '', { timeout: 5000 });
          stepLogs.push(`Kiritildi (${s.label || s.selector})`);
        } else if (s.action === 'select') {
          const target = s.label
            ? page.getByLabel(s.label).first()
            : page.locator(s.selector).first();
          await target.selectOption(s.value || '', { timeout: 5000 });
          stepLogs.push(`Tanlandi (${s.label || s.selector} = ${s.value})`);
        } else if (s.action === 'upload') {
          await page.locator(s.selector || 'input[type="file"]').first().setInputFiles(s.value);
          stepLogs.push(`Test fayl biriktirildi (${path.basename(s.value || '')})`);
        } else if (s.action === 'assert_text') {
          const loc = s.selector ? page.locator(s.selector).first() : page.locator('body');
          const txt = await loc.innerText({ timeout: 4000 });
          if (!txt.includes(s.value || '')) {
            throw new Error(`Kutilgan matn topilmadi: "${s.value}" (asl matn: "${txt.slice(0, 120)}")`);
          }
          stepLogs.push(`Tekshirildi: "${s.value}" topildi`);
        } else if (s.action === 'assert_url') {
          const current = page.url();
          if (!current.includes(s.value || '')) {
            throw new Error(`URL kutilganicha emas: kutilgan="${s.value}", joriy="${current}"`);
          }
          stepLogs.push(`URL tekshirildi: ${current}`);
        } else if (s.action === 'screenshot') {
          screenshotPath = path.join(req.artifact_dir, `${req.context_id}_shot_${i}.png`);
          await page.screenshot({ path: screenshotPath, fullPage: true });
          stepLogs.push(`Skrinshot saqlandi: ${screenshotPath}`);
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
