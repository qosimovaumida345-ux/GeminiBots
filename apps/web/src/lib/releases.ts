export const GITHUB_REPO_SLUG = 'qosimovaumida345-ux/GeminiBots';
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO_SLUG}`;
export const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases/latest`;
export const RELEASES_FALLBACK_URL = `https://github.com/${GITHUB_REPO_SLUG}/releases/latest`;
export const RELEASES_ALL_URL = `https://github.com/${GITHUB_REPO_SLUG}/releases`;

export interface GitHubReleaseAsset {
  id?: number;
  name: string;
  size: number;
  download_count?: number;
  browser_download_url: string;
  content_type?: string;
}

export interface GitHubReleasePayload {
  tag_name: string;
  name?: string | null;
  html_url?: string;
  published_at?: string | null;
  body?: string | null;
  prerelease?: boolean;
  draft?: boolean;
  assets?: GitHubReleaseAsset[];
}

export interface ResolvedReleaseInfo {
  status: 'loading' | 'ready' | 'fallback';
  tagName: string;
  releaseName: string;
  releaseUrl: string;
  publishedAt: string | null;
  installer: GitHubReleaseAsset | null;
  androidApk: GitHubReleaseAsset | null;
  checksumAsset: GitHubReleaseAsset | null;
  updaterManifest: GitHubReleaseAsset | null;
  signatureAsset: GitHubReleaseAsset | null;
  highlights: string[];
  errorMessage: string | null;
}

export function assetUrl(fileName: string): string {
  const clean = fileName.replace(/^\/+/, '');
  const base =
    typeof import.meta !== 'undefined' && import.meta.env && typeof import.meta.env.BASE_URL === 'string'
      ? import.meta.env.BASE_URL
      : './';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;
  return `${normalizedBase}${clean}`;
}

function isSafeHttpsUrl(raw: string | undefined | null): raw is string {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function selectWindowsInstallerAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const valid = assets.filter(
    (a) => Boolean(a && typeof a.name === 'string' && isSafeHttpsUrl(a.browser_download_url)),
  );
  const setupExe = valid.find((a) => /-setup\.exe$/i.test(a.name.trim()));
  if (setupExe) return setupExe;
  const fallbackExe = valid.find((a) => /\.exe$/i.test(a.name.trim()));
  return fallbackExe ?? null;
}

export function selectAndroidApkAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const valid = assets.filter(
    (a) => Boolean(a && typeof a.name === 'string' && isSafeHttpsUrl(a.browser_download_url)),
  );
  return valid.find((a) => /\.apk$/i.test(a.name.trim())) ?? null;
}

export function selectChecksumAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets)) return null;
  return (
    assets.find(
      (a) =>
        a &&
        /^sha256sums\.txt$/i.test(a.name.trim()) &&
        isSafeHttpsUrl(a.browser_download_url),
    ) ?? null
  );
}

export function selectUpdaterManifestAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets)) return null;
  return (
    assets.find(
      (a) =>
        a &&
        /^latest\.json$/i.test(a.name.trim()) &&
        isSafeHttpsUrl(a.browser_download_url),
    ) ?? null
  );
}

export function selectSignatureAsset(
  assets: readonly GitHubReleaseAsset[] | undefined | null,
): GitHubReleaseAsset | null {
  if (!Array.isArray(assets)) return null;
  return (
    assets.find(
      (a) =>
        a &&
        (/-setup\.exe\.sig$/i.test(a.name.trim()) || /\.sig$/i.test(a.name.trim())) &&
        isSafeHttpsUrl(a.browser_download_url),
    ) ?? null
  );
}

export function formatBytes(bytes: number | undefined | null): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return 'Windows x64';
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    return `${mb.toFixed(1)} MB`;
  }
  const kb = bytes / 1024;
  return `${Math.max(1, Math.round(kb))} KB`;
}

export function formatReleaseDate(iso: string | null | undefined): string {
  if (!iso) return 'Latest Build';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return 'Latest Build';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}

export function extractReleaseHighlights(body: string | null | undefined, maxItems = 6): string[] {
  if (!body || typeof body !== 'string') return [];
  const lines = body.split(/\r?\n/);
  const items: string[] = [];
  let seenVersionSection = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^##\s+/.test(trimmed)) {
      if (seenVersionSection || items.length > 0) {
        break;
      }
      seenVersionSection = true;
      continue;
    }
    const bulletMatch = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (!bulletMatch) continue;
    const cleaned = bulletMatch[1]
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
    if (cleaned.length >= 8) {
      items.push(cleaned);
    }
    if (items.length >= maxItems) break;
  }
  return items;
}

export function parseReleasePayload(payload: GitHubReleasePayload): ResolvedReleaseInfo {
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const installer = selectWindowsInstallerAsset(assets);
  const androidApk = selectAndroidApkAsset(assets);
  const checksumAsset = selectChecksumAsset(assets);
  const updaterManifest = selectUpdaterManifestAsset(assets);
  const signatureAsset = selectSignatureAsset(assets);
  const releaseUrl = isSafeHttpsUrl(payload.html_url) ? payload.html_url : RELEASES_FALLBACK_URL;
  const tagName = (payload.tag_name || '').trim() || 'Latest';
  const releaseName = (payload.name || '').trim() || `Gemini Minis ${tagName}`;
  const highlights = extractReleaseHighlights(payload.body);

  return {
    status: installer ? 'ready' : 'fallback',
    tagName,
    releaseName,
    releaseUrl,
    publishedAt: payload.published_at ?? null,
    installer,
    androidApk,
    checksumAsset,
    updaterManifest,
    signatureAsset,
    highlights,
    errorMessage: installer ? null : 'Installer asset not listed in release JSON; using GitHub Releases page.',
  };
}

export const DEFAULT_RELEASE_HIGHLIGHTS: string[] = [
  'v1.7.5 BUADive-Class DeepDive, Win32 Drawing, Blender 5.2 GUI Control, CF_DIB Clipboard Snippet, Safety-Gated Steps Batching, Adaptive Cloud Chat Routing & CI Stability: Adds `draw_strokes` (`MOUSEEVENTF_MOVE_NOCOALESCE`, Catmull-Rom smoothing, parametric shapes: circle/ellipse/arc/rect/line/polygon/star, paced Excalidraw mode), relative middle-button/modifier drags (`send_drag_extended`) + hardware scan-code/left-modifier `send_hotkey_combo` fix for Blender 5.2 GUI-only control (zero Python/bpy), native `CF_DIB` `snippet_clipboard` & `clipboard_write`, 16-substep safety-gated `steps[]` batching, zero-bloat `lazy_app_addendum`, Paint & Blender Foundation auto-discovery, normal-chat EWMA adaptive latency routing (`5.5s` cap + `504` fast-failover) + Groq Maverick vision fallback, `voiceProfile` CI jitter fix, `THIRD_PARTY_NOTICES.md` (Opensky + BUADive MIT), and `ROADMAP_AND_ARCHITECTURE.md`.',
  'v1.7.4 Silent Multi-Agent Colored Cursors, Tactile Click SFX & Spotlight Animations, Roblox Click Hit-Test Fix, Strict Click-Noise VAD Rejection, Chat Skills/MCP Tools & 3 New Free Cloud Providers: Adds color-coded multi-agent Skydive cursors with distinct agent badges, subtle Web Audio tactile click SFX (`gm_overlay_sfx=off` mute + reduced-motion safe), zooming target spotlight lens & press-bounce animations, fixes Roblox/game `!restore_cursor` clicks to emit virtual-desktop `MOUSEEVENTF_MOVE` with `<=2px` DPI tolerance (`28ms` hover settle, `42ms` RAII hold), tightens mouse-click/keyboard-tap noise rejection in both frontend VAD and Rust WAV gate, adds chat-driven `create_skill` & `manage_connections` tools with secret redaction, integrates `cerebras_free`, `sambanova_free`, and `mistral_free` with multi-key failover & redaction, and ships AUTO B1 16-pose procedural animation upgrades.',
  'v1.7.3 DeepDive Reliability, WAF/429 Resilience, Teamwork Fixes, Chrome Visible Launch, Mint Text HUD, Opal Light Theme & Strict CI Gates: Structured 15-code Cloud->Runtime error contract with real Retry-After/reset headers, per-key 429 cooldown isolation, X-Studio-Trace-Id correlation, bounded checkpoint retries without duplicate side effects, HTML WAF 403 non-poisoning + clean User-Agent/Accept headers + non-sticky wafBlocked, teamwork/council status propagation + self-ping guard + 250ms stagger + bounded transient retries, visible Chrome launch/restore skipping tiny helper windows, isolated tempdir CI profile test, 7.3x faster 256-pt packed real FFT voice DSP (<25ms gate intact), spacious mint-emerald multiline DeepDive text mode with waiting countdown/Cancel/Retry and Light showcase fixes, Light-mode Model Selector fix, removed dashed orbital rings behind bots, synced Opal 3-pebble icons (Windows ICO, web logo, Android adaptive), and fail-fast CI/release workflows.',
  'v1.7.2 DeepDive Real-World Autonomy, Chrome Launch, Mint Overlay Drawing & Speed: Fixes minimized/background Chrome discovery & single-instance handoff (never kills user apps on exit), keeps active Last State Chrome profile, skips tiny PopupHost overlays, adds zero-probe passive CDP permission check in smart_connect, adds drag and window_action (minimize/maximize/restore/resize), deterministic local app fast paths (Uzbek/EN/RU) with strict fallthrough guards, mid-turn checkpoint retry, cloudflare_ai 2-model rapid vision failover (18s/6.5s budgets), and mint-emerald prism emblem with curved quadratic arrow and circle wash overlays.',
  'v1.7.1 DeepDive Autonomous Windows Control: Adds safe WM_CLOSE close_window action with dialog detection and self-kill protection on hotkeys, Z-order topmost allowed window fallback, unified 0..1000 normalized UIA/window coordinates, Explorer-shadowing immunity + website navigate redirect, 120-notch wheel scroll centered on the active window, Notepad/Calculator direct typing fixes, repeat-action anti-loop guards, and explicit-request reversible account-switch policy.',
  'v1.7.0 Opal UI Overhaul, DeepDive Live Freeze/Reply Fixes, Local-First Uzbek STT, Borderless AUTO B1 Pet, Chrome Permissions & End-to-End Observability: Full Light/Dark/System Opal design system with pastel three-Mini app icons and approved mint/seafoam DeepDive cloud HUD, Trace Explorer & redacted rolling diagnostics logs, Cloud retry nonce-replay and latency fixes, DeepDive rotated-ID polling/optimistic-thinking freeze fix plus empty-done plain-text fallback and object tool-arguments parsing, local-first Uzbek ONNX STT, borderless AUTO B1 desktop pet tracking, zero-touch Chrome listener checks, and dynamic package.json APP_VERSION.',
  'v1.6.3 DeepDive Original Prism Identity, Fast Mixed Uzbek/EN/RU Local STT, Alt+X Removal & Game/UIPI Hardening: Sculpted DeepDive abyssal-glass depth-lens & sonar prism emblem, zero-download SpokenLanguageIdentification + 100-frame Whisper tail padding (3.5-5.1x faster mixed UZ+EN local STT) with phonetic Uzbek wake-phrase matching, complete OS-wide removal of the Alt+X shortcut, fast UIPI elevation detection (Task Manager), hardware scan-code game key holds with RAII release and non-snapping game clicks, implicit Gemini prompt-cache token telemetry, and ADB test pipe-EOF hang fix.',
  'v1.6.2 fixes AUTO desktop dragging and includes an offline Uzbek introduction. Open Pet to get started. The installer includes all character assets.',
  'v1.5.12 Real-Audio Verified DeepDive STT, Stale Shortcut Launch Fix, Accurate Click Verification & Instant Auth Hydration: Hedged 900ms parallel Gemini 3.5 Flash Lite STT failover prevents slow-key fallback to garbled Whisper on Uzbek (adds DeepDive/ochvor/ochib ber/o\'yinga kir lexicon), Cloud STT primary with automatic offline sherpa-onnx fallback (fixes Whisper tail_paddings=16000 looping & exact phrase loop collapse), skips broken Start Menu .lnk shortcuts (e.g. stale Roblox.lnk code 5) across all launch candidates with win_search fallback, prioritizes exact process match in focus_window (so Telegram call titles never shadow RobloxPlayerBeta.exe), allows Ey/Hey greetings in addressed_follow_up, hides overlay pointer during click/type pixel verification, blocks premature finish:true on click/type, enforces 10s {hwnd, title} follow-up expiry & anti-duplicate-paste guard, adds 12s rapid SSE idle timeout, stops stuck Listening orb masking errors, fixes Uzbek->English setup switching & 44.1kHz anti-aliased resampling, and makes startup cloud account hydration non-blocking so signed-in sessions appear immediately',
  'v1.5.11 Real-Time 1s DeepDive Speed, Offline Local Uzbek/EN/RU STT, Non-Interrupting Follow-Ups & Cloud Thinking Fixes: Cuts live DeepDive Q&A and vision latency from 5-21s down to ~1.0-1.4s (and pure scroll commands from 14-31s timeouts to 20-22ms via strict negation-proof local scroll reflex), disables hidden Gemma 4 thinking on Cloudflare Workers AI, promotes groq_free (qwen3.8-27b) -> cloudflare_ai (gemma-4 non-thinking) -> gemini_free (gemini-3.5-flash-lite MINIMAL / gemini-3.8-flash LOW), ignores reasoning-only SSE deltas in rapid/off mode, logs 404 health cleanly, adds single-step finish:true actions, shrinks capture frames to 1024px q=56 with compact UIA/history/POLICY, integrates offline sherpa-onnx 2.0.4 STT (Uzbek FastConformer + Whisper Base INT8), adds non-interrupting DeepDiveFollowUps FIFO queue, and keeps the 0.85x rounded Skydive pointer persistent across turns',
  'v1.5.10 DeepDive Setup & Consent Screen, Physical-Hotspot Agent Cursor, Verified Clicks & 4-Key Multilingual STT: Adds session-only DeepDiveSetup (neutral dark UI, zero native <select> using accessible radiogroup buttons for uz/ru/en primary + mixed languages, explicit screen & optional mic permissions), replaces shifted orb during clicks with a crisp black/white-outlined dd-agent-pointer pinned to the physical pixel hotspot (edge-flipping cleanly), verifies clicks against live target ownership/PID (supporting dynamic window titles & titleless popups + post-activation settle + StillAtTarget button-down guard), unifies VAD_CUT_IN_MS=420 barge-in with parallel local gate+Opus encoding (prepare_ms), restores 4-key Gemini STT failover inside balanced 11s/9.5s/5.5s budgets with spoken_languages priority hints, and drops redundant 250ms settle after verified clicks',
  'v1.5.9 DeepDive Multilingual Auto-STT, Gemini 3.8 Flash Vision, Reliable Clicks & Skydive Waveform: Removes forced Uzbek lock so Uzbek/English/Russian auto-detect accurately with full Gemini/Groq key failover, prioritizes gemini-3.8-flash with MINIMAL thinking on both AI Studio AIza and Vertex AQ. keys, fixes WASAPI idle-session false voice rejections and self-cancelling barge-in/drop bugs, adds DeepDive 401 JWT auto-refresh, upgrades screen capture to 1280px q=68 in parallel with STT, fixes RecentClickTracker post-click dhash and inactive-window click activation, adds focus_window + smart launch settle + general desktop policy, and adds a live 5-bar GPU mic waveform with visible transcribing/error states',
  'v1.5.8 Uzbek gemini-3.8-flash Anti-Drift STT, WASAPI Loopback Echo Cross-Correlation, Phone-Speaker Forensics, Voiceprint v2 & Screen Share Visibility: Upgrades DeepDive STT to gemini-3.8-flash with MINIMAL thinking and strict Uzbek Latin anti-drift lock (Turkish diacritic normalization + extended hallucination guard), adds Windows WASAPI multi-device (eConsole + eCommunications + all active render endpoints) 10s loopback 5-band echo cross-correlation to deterministically block PC/VoIP call audio before STT, adds telephony-band phone-speaker forensics and 16-dim MFCC+Mahalanobis Voiceprint v2 with 3-phrase Uzbek calibration, and sets DeepDive/Skydive overlays visible by default (WDA_NONE) in screen share, screenshots, and recordings with a 1-click Eye/EyeOff privacy toggle',
  'v1.5.7 DeepDive Uzbek Gemini Audio-First STT, Ogg Opus Compression, Vision-First Routing, Streaming Answers & Barge-In: Prioritizes Gemini Flash Audio (uz hint, 404 model cache, prompt-echo rejection) over Whisper fallback, compresses voice clips with Ogg Opus (~82.8% smaller base64), merges local upload into single-hop voice_turn, prioritizes Gemini Flash vision before NIM 120B, runs parallel 960px screen capture + 150ms UIA budget, streams safe incremental answer prefixes without raw JSON, adds voice barge-in interrupt, quiet-room anti-spoof tuning + collapsed orb rejection badge, and non-PII [deepdive-timing] telemetry',
  'v1.5.6 Fast Calibrated Conversational Voice, Speaker Voiceprint Anti-Spoof, WASAPI Peak Meter, Post-Click Verification, Anti-Repeat Click Guard & Verified Typing: WebRTC AEC/NS + hysteresis VAD + silence trimming, 12-dim MFCC/F0 voiceprint with 3-step first-launch calibration wizard, Windows WASAPI speaker peak detection, 12s Groq STT failover & hallucination guard, before/after click verification, duplicate click blocker, and paced/clipboard-safe verified typing',
  'v1.5.5 Auto-Screen & Always-On Voice DeepDive, Skydive Multi-Mark Drawing, Silent web_search, Persistent Memory, Accurate Chromium Clicking & Bot Eye Fix: Removes manual screen/language pickers, keeps warm live mic auto-armed with Uzbek/RU/EN auto-detection, renders simultaneous box/circle/arrow/line/pointer/label/answer overlays, searches web in background without opening a browser, persists SQLite memory across restarts, fixes Chromium/Profile Picker clicks, and contains all 41 bot avatar eyes cleanly inside their silhouettes',
  'v1.5.4 Hybrid Gemini (AIza + AQ Vertex Express) Pool, Free 10 Min/Day DeepDive Quota & Fluid Orb Animations: Automatic AIza -> AI Studio and AQ. -> Vertex AI Express routing (Chat, Vision, Tools, SSE, Audio STT) with 404 model fallback & redaction, 10 min/day Free DeepDive limit (Pro 60m, Max 240m, Ultra 600m, Admin Unlimited), and state-driven orbital sheen, listening wave rings, dual click pulse & frosted glass pill',
  'v1.5.3 Multi-Key Groq & Gemini Uzbek STT/Vision Pool, Voice-First DeepDive Orb & Autonomous Full-Screen Agent: Automatic N-key round-robin failover for Groq Whisper-large-v3 (Uzbek bias) + Gemini Flash Audio/Vision + NIM, voice auto-minimize & auto-send with Listening/Thinking/Working orb pill, zero raw JSON leakage, removed old computer-overlay-hud, 10-step Win-Search loop with selective destructive/paid/security approval, and 3-tier independent AI pointer (orb decoupled from OS cursor)',
  'v1.5.2 DeepDive Single Blue Orb, OpenSky MIT Overlay Port & Native Input Fixes: Single non-activating blue DeepDive orb at top-center with OpenSky (4a9ef71, MIT) HTML/CSS on-screen Uzbek/long-text annotations, removed takeover/resume locks and blue screen border frame, fixed Windows synchronous SetCursorPos + IUIAutomationTextPattern Notepad readback + focus/occlusion/drag guards, enforced Win32 WS_EX_NOACTIVATE after click-through and SW_SHOWNA open, and updated Cloud free-pool routing',
  'v1.5.1 Unified Real-Time Computer Use & Auto-Vision Fix: Unified topbar Computer Use control powered by the Skydive DXGI+WIC GPU engine & scalloped cloud-cursor emblem, fixed non-vision Studio models (Argon, Kripton, Carbon, Neon) + Cloud SSE multimodal failover routing automatically to fast native VL vision, and prevented capability questions from triggering screenshot loops',
  'v1.5.0 True Real-Time Skydive/Freefall Computer Use, Identical 1:1 Android Studio APK & Always-On Phone Mesh: Tier-0 <15ms local reflex router, DXGI+WIC GPU capture, single-RPC STA UIA + WH_MOUSE_LL takeover guard, Gemini Live API WebSocket mode, fixed Cloud zero-thinking & Step-0 auto-vision, Skydive Cloud-Cursor Emblem + Co-Pilot HUD + Live PiP, and 100% shared Desktop Studio React UI running inside Android APK on 127.0.0.1:43111',
  'v1.4.5 Real-Time Skydive Computer Use, Full Android Studio APK & Instant QR Pairing: 10 FPS RAM JPEG LiveFeed with 48x30 perceptual diff & still-frame suppression, zero-thinking fast action gear, blind-batch jump safety, CameraX QR Wi-Fi+Cloud pairing, zero ghost offline devices, and full Gemini Minis Android Studio app',
  'v1.4.4 Skydive Computer Use, Live Voice & Android Companion APK: Ephemeral perceptual frame-diff + physical mouse takeover detection + Double-Escape abort, hands-free VAD voice with barge-in, official Android Companion APK (Contacts, Calling, SMS, Flashlight, Accessibility UI automation), auto USB ADB installer, and bidirectional Phone <-> Windows PC Cloud Device Mesh',
  'v1.4.3 Cloud Run & Computer Use Overhaul: Durable Cloud Run disconnect/reconnect recovery with Last-Event-ID SSE resume, explicit error surfacing in Mission Control & Chat, Windows 11 DPI/DWM multi-monitor Computer Use precision, bounded UIA ControlViewWalker, CDP direct viewport targeting, and SSE-driven streaming UI performance',
  'v1.4.2 Stability, Performance & Reliability Release: Condenses HTML/WAF block pages into 1-line errors, stops premature fake bot/council launches before real AI tool calls, restores disconnected Cloud run state seamlessly, trims winter UI compositor blur & SQLite artifact bloat, and adds Chrome AutomationControlled stealth flags + one-click Real Chrome Remote Debugging attach guidance',
  'Seamless Windows Auto-Update Migration & Chrome Direct AI Fix: Cleanly replaces legacy pre-rename Gemini Bots shortcuts & executables without losing data, fixes Direct AI (direct_model) Chrome FOREIGN KEY permission errors + Chrome 136+ safe-copy auto-clone, and prunes old SQLite backups',
  'Cloudflare Workflows Offload & RAM Guardrail: Heavy Cloud Runs execute durably on Cloudflare Workflows keeping Render API lightweight with cloud_run_check diagnostics & Mission Control telemetry',
  'Default Spark Companion: Unassigned auto chat now renders the crisp 4-point Gemini Spark instead of a dark squircle',
  'Gemini Minis Rebrand & Glossy Forms: 41 shapes & 30 pastel glossy Mini palettes with Personal vs Team governance',
  'Zero-Access Default & Standing Responsibilities: Scoped Team Mini folders, @mini_handle routing, Teach a Skill & Mini Routines',
  'Chat vs Task Composer Toggle: Switch between quick conversational Spark turns and structured Goal tasks',
];

export const INITIAL_RELEASE_INFO: ResolvedReleaseInfo = {
  status: 'loading',
  tagName: 'v1.7.5',
  releaseName: 'Gemini Minis v1.7.5',
  releaseUrl: RELEASES_FALLBACK_URL,
  publishedAt: null,
  installer: null,
  androidApk: null,
  checksumAsset: null,
  updaterManifest: null,
  signatureAsset: null,
  highlights: DEFAULT_RELEASE_HIGHLIGHTS,
  errorMessage: null,
};

export async function fetchLatestRelease(
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedReleaseInfo> {
  try {
    const response = await fetchImpl(RELEASES_API_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
      },
      signal,
    });
    if (!response.ok) {
      return {
        ...INITIAL_RELEASE_INFO,
        status: 'fallback',
        errorMessage: `GitHub API returned HTTP ${response.status}`,
      };
    }
    const payload = (await response.json()) as GitHubReleasePayload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        ...INITIAL_RELEASE_INFO,
        status: 'fallback',
        errorMessage: 'Unexpected release payload format',
      };
    }
    return parseReleasePayload(payload);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    return {
      ...INITIAL_RELEASE_INFO,
      status: 'fallback',
      errorMessage: error instanceof Error ? error.message : 'Unable to reach GitHub Releases API',
    };
  }
}
