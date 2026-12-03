const statusPill = document.getElementById('statusPill');
const infoBox = document.getElementById('infoBox');
const inspectBtn = document.getElementById('inspectBtn');
const outPre = document.getElementById('outPre');

chrome.runtime.sendMessage({ type: 'GET_BRIDGE_STATUS' }, async (res) => {
  const cfg = res && res.config ? res.config : null;
  const runtimeUrl = (cfg && cfg.runtime_url) || 'http://127.0.0.1:43111';
  try {
    const r = await fetch(`${runtimeUrl}/healthz`);
    if (r.ok) {
      statusPill.textContent = 'Connected';
      infoBox.textContent = `Desktop bridge active at ${runtimeUrl}. Bots can inspect DOM/HTML/CSS on your open tabs.`;
    } else {
      statusPill.textContent = 'Offline';
      infoBox.textContent = `Runtime not responding at ${runtimeUrl}.`;
    }
  } catch {
    statusPill.textContent = 'Offline';
    infoBox.textContent = `Open Gemini Bots Desktop so the local bridge starts at ${runtimeUrl}.`;
  }
});

inspectBtn.addEventListener('click', () => {
  inspectBtn.disabled = true;
  outPre.textContent = 'Inspecting active tab DOM...';
  chrome.runtime.sendMessage({ type: 'INSPECT_NOW' }, (res) => {
    inspectBtn.disabled = false;
    if (!res || !res.ok) {
      outPre.textContent = `Error: ${(res && res.error) || 'Failed'}`;
      return;
    }
    const d = res.data || {};
    outPre.textContent = JSON.stringify(
      {
        title: d.title,
        url: d.url,
        elements: (d.elements || []).length,
        html_bytes: d.html ? d.html.length : 0,
      },
      null,
      2,
    );
  });
});
