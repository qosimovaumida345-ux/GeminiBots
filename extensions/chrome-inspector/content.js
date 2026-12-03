// Helper injected or executed in page context for DOM inspection & optional spotlight pulse
window.__geminiBotsInspectorHighlight = (selector) => {
  try {
    const el = selector ? document.querySelector(selector) : null;
    if (!el) return false;
    const prevOutline = el.style.outline;
    el.style.outline = '2px solid #ffffff';
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => {
      el.style.outline = prevOutline;
    }, 1500);
    return true;
  } catch {
    return false;
  }
};
