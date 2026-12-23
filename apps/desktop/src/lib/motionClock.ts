type Watch = { shown: boolean; activate: (active: boolean, reduced: boolean) => void };
const watches = new Map<Element, Watch>();
const jobs = new Map<number, FrameRequestCallback>();
let nextId = 0, raf = 0, resume = 0;
let observer: IntersectionObserver | undefined;
let policy: MutationObserver | undefined;
let media: MediaQueryList | undefined;

function frame(now: number) {
  raf = 0;
  const callbacks = [...jobs.values()];
  jobs.clear();
  for (const cb of callbacks) cb(now);
}
export function motionFrame(cb: FrameRequestCallback) {
  jobs.set(++nextId, cb);
  if (!raf) raf = requestAnimationFrame(frame);
  return nextId;
}
export function cancelMotion(id: number) {
  jobs.delete(id);
  if (!jobs.size && raf) { cancelAnimationFrame(raf); raf = 0; }
}
function update(watch: Watch) {
  const reduced = !!media?.matches || document.documentElement.dataset.reducedMotion === 'true';
  watch.activate(watch.shown && !document.hidden && !resume, reduced);
}
function sync() { watches.forEach(update); }
function scrolling() {
  const first = !resume;
  clearTimeout(resume);
  resume = window.setTimeout(() => { resume = 0; sync(); }, 135);
  if (first) sync();
}
export function watchMotion(el: Element, activate: Watch['activate']) {
  if (!watches.size) {
    media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    media?.addEventListener?.('change', sync);
    policy = new MutationObserver(sync);
    policy.observe(document.documentElement, { attributes: true, attributeFilter: ['data-reduced-motion'] });
    document.addEventListener('visibilitychange', sync);
    document.addEventListener('scroll', scrolling, { passive: true, capture: true });
    if (typeof IntersectionObserver !== 'undefined') observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const watch = watches.get(entry.target);
        if (watch) { watch.shown = entry.isIntersecting; update(watch); }
      }
    });
  }
  const watch = { activate, shown: !observer };
  watches.set(el, watch);
  observer?.observe(el);
  update(watch);
  return () => {
    observer?.unobserve(el);
    watches.delete(el);
    if (watches.size) return;
    observer?.disconnect();
    policy?.disconnect();
    media?.removeEventListener?.('change', sync);
    document.removeEventListener('visibilitychange', sync);
    document.removeEventListener('scroll', scrolling, true);
    clearTimeout(resume);
    resume = 0;
  };
}
