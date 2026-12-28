const POLL_INTERVAL_MS = 1200;
const MAX_BACKOFF_MS = 15000;
const KEEPALIVE_ALARM = 'gemini_bots_inspector_keepalive';

let cachedConfig = null;
let pollingActive = false;
let consecutiveFailures = 0;

async function loadBridgeConfig(opts) {
  const forceReload = Boolean(opts && opts.forceReload);
  if (!forceReload && cachedConfig && cachedConfig.runtime_url) {
    return cachedConfig;
  }
  try {
    const res = await fetch(chrome.runtime.getURL('bridge_config.json'), {
      cache: 'no-store',
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.runtime_url) {
        cachedConfig = data;
        return cachedConfig;
      }
    }
  } catch {}
  return cachedConfig || { runtime_url: 'http://127.0.0.1:43111', extension_token: '' };
}

function runDomInspectionInPage(opts) {
  const selector = opts && opts.selector ? String(opts.selector).trim() : '';
  const includeHtml = opts ? opts.include_html !== false : true;
  const includeStyles = opts ? opts.include_styles !== false : true;
  const maxHtmlLen = 48000;

  const sanitizeHtml = (node) => {
    if (!node) return '';
    const clone = node.cloneNode(true);
    if (clone.querySelectorAll) {
      for (const pw of clone.querySelectorAll('input[type="password"]')) {
        pw.setAttribute('value', '[REDACTED]');
      }
      for (const s of clone.querySelectorAll('script[src^="chrome-extension://"]')) {
        s.remove();
      }
    }
    const raw = clone.outerHTML || '';
    return raw.length > maxHtmlLen ? raw.slice(0, maxHtmlLen) + '\n<!-- truncated -->' : raw;
  };

  const inspectEl = (el) => {
    const rect = el.getBoundingClientRect();
    const cs = includeStyles ? window.getComputedStyle(el) : null;
    const attrs = {};
    for (const attr of Array.from(el.attributes || []).slice(0, 20)) {
      if (attr.name.toLowerCase() === 'value' && el.getAttribute('type') === 'password') {
        attrs[attr.name] = '[REDACTED]';
      } else {
        attrs[attr.name] = String(attr.value || '').slice(0, 200);
      }
    }
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || null,
      classes: el.className && typeof el.className === 'string' ? el.className.trim() : '',
      text: String(el.innerText || el.textContent || '').trim().slice(0, 300),
      attributes: attrs,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      styles: cs
        ? {
            display: cs.display,
            position: cs.position,
            color: cs.color,
            backgroundColor: cs.backgroundColor,
            fontSize: cs.fontSize,
            fontFamily: cs.fontFamily,
            padding: cs.padding,
            margin: cs.margin,
            borderRadius: cs.borderRadius,
            zIndex: cs.zIndex,
          }
        : undefined,
    };
  };

  const targetRoot = selector ? document.querySelector(selector) : document.body || document.documentElement;
  const matchedElements = selector
    ? Array.from(document.querySelectorAll(selector)).slice(0, 25).map(inspectEl)
    : Array.from(document.querySelectorAll('h1, h2, h3, button, a, input, form, [role="button"], [data-testid]'))
        .slice(0, 40)
        .map(inspectEl);

  return {
    url: window.location.href,
    title: document.title,
    viewport: {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
    },
    selector: selector || null,
    matched_count: selector ? document.querySelectorAll(selector).length : matchedElements.length,
    elements: matchedElements,
    html: includeHtml && targetRoot ? sanitizeHtml(targetRoot) : undefined,
    captured_at: new Date().toISOString(),
  };
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tabs && tabs.length > 0) return tabs[0];
  const all = await chrome.tabs.query({ active: true });
  return all[0] || null;
}

async function inspectTabNow(cmd) {
  const tab = await getActiveTab();
  if (!tab || !tab.id) {
    throw new Error('No active browser tab found to inspect');
  }
  const url = String(tab.url || '');
  if (/^(chrome|edge|brave|about|devtools):\/\//i.test(url)) {
    return {
      url,
      title: tab.title || 'Browser Internal Page',
      viewport: null,
      elements: [],
      html: '<!-- Browser internal page cannot be scripted by extensions -->',
      captured_at: new Date().toISOString(),
    };
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: runDomInspectionInPage,
    args: [cmd || {}],
  });
  if (!results || !results[0] || !results[0].result) {
    throw new Error('Page inspection script returned empty result');
  }
  return results[0].result;
}

async function postJsonWithConfigRetry(path, body) {
  let cfg = await loadBridgeConfig();
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const baseUrl = String(cfg.runtime_url || 'http://127.0.0.1:43111').replace(/\/+$/, '');
    const token = String(cfg.extension_token || '');
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Extension-Token': token } : {}),
        },
        body: JSON.stringify(body),
      });
      if ((res.status === 401 || res.status === 403) && attempt === 0) {
        cfg = await loadBridgeConfig({ forceReload: true });
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        cfg = await loadBridgeConfig({ forceReload: true });
        continue;
      }
    }
  }
  throw lastErr || new Error('Bridge request failed');
}

async function pollOnce() {
  const tab = await getActiveTab().catch(() => null);
  const pollRes = await postJsonWithConfigRetry('/api/chrome-extension/poll', {
    active_url: tab?.url || null,
    active_title: tab?.title || null,
    extension_version: chrome.runtime.getManifest().version,
  });

  if (!pollRes.ok) {
    if (pollRes.status === 401 || pollRes.status === 403) {
      await loadBridgeConfig({ forceReload: true });
    }
    consecutiveFailures = Math.min(consecutiveFailures + 1, 8);
    return;
  }
  consecutiveFailures = 0;
  const payload = await pollRes.json();
  const cmd = payload && payload.command;
  if (!cmd || !cmd.request_id) return;

  try {
    const data = await inspectTabNow(cmd);
    await postJsonWithConfigRetry('/api/chrome-extension/result', {
      request_id: cmd.request_id,
      ok: true,
      data,
    });
  } catch (err) {
    await postJsonWithConfigRetry('/api/chrome-extension/result', {
      request_id: cmd.request_id,
      ok: false,
      error: String(err && err.message ? err.message : err),
    });
  }
}

async function startPollingLoop() {
  if (pollingActive) return;
  pollingActive = true;
  while (pollingActive) {
    try {
      await pollOnce();
    } catch {
      consecutiveFailures = Math.min(consecutiveFailures + 1, 8);
      await loadBridgeConfig({ forceReload: true });
    }
    const delay = consecutiveFailures === 0
      ? POLL_INTERVAL_MS
      : Math.min(MAX_BACKOFF_MS, POLL_INTERVAL_MS * Math.pow(1.5, consecutiveFailures));
    await new Promise((r) => setTimeout(r, delay));
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  void startPollingLoop();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  void startPollingLoop();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    void pollOnce();
    void startPollingLoop();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'INSPECT_NOW') {
    inspectTabNow({ include_html: true, include_styles: true })
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  if (msg && msg.type === 'GET_BRIDGE_STATUS') {
    loadBridgeConfig()
      .then((cfg) => sendResponse({ ok: true, config: cfg }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  return false;
});

void startPollingLoop();
