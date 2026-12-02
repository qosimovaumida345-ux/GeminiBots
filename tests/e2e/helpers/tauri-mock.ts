import type { Page } from 'playwright';

export interface TauriAudioMockOptions {
  runtimeUrl: string;
  runtimeToken: string;
  customCaptureDataUrl?: string;
}

export interface SpokenLogEntry {
  type: 'speechSynthesis' | 'audioPlay';
  text?: string;
  src?: string;
  timestamp: number;
}

export interface TauriInvokeLogEntry {
  cmd: string;
  args: unknown;
  timestamp: number;
}

/**
 * Installs deterministic Tauri v2 IPC/Event bridge (`window.__TAURI_INTERNALS__`),
 * `window.__e2eEmitTauriEvent(event, payload)`, fake non-silent `getUserMedia` + `AudioContext`
 * (`ScriptProcessorNode`), and `speechSynthesis.speak` / `HTMLAudioElement.prototype.play` spies
 * via `page.addInitScript`.
 */
export async function installTauriAndAudioMock(
  page: Page,
  opts: TauriAudioMockOptions,
): Promise<void> {
  await page.addInitScript(
    (cfg: TauriAudioMockOptions) => {
      const w = window as any;
      w.isTauri = true;

      const params = new URLSearchParams(window.location.search || '');
      const winParam = params.get('window');
      const windowLabel =
        winParam === 'pet'
          ? 'pet'
          : winParam === 'computer-overlay'
            ? 'computer-overlay'
            : 'main';

      let nextCallbackId = 1;
      let nextEventId = 1;
      let petVisible = windowLabel === 'pet';
      const callbacks = new Map<number, { fn: (data: any) => void; once: boolean }>();
      const eventListeners = new Map<
        number,
        { id: number; event: string; handlerId: number; target?: unknown }
      >();
      const pendingEvents = new Map<string, unknown[]>();

      w.__e2eTauriInvokes = [] as Array<{ cmd: string; args: unknown; timestamp: number }>;
      w.__e2eEmittedEvents = [] as Array<{ event: string; payload: unknown; timestamp: number }>;
      w.__e2eSpokenLog = [] as Array<{
        type: 'speechSynthesis' | 'audioPlay';
        text?: string;
        src?: string;
        timestamp: number;
      }>;
      if (cfg.customCaptureDataUrl) {
        w.__e2eCustomCaptureDataUrl = cfg.customCaptureDataUrl;
      }

      const runCallback = (id: number, data: unknown) => {
        const entry = callbacks.get(id);
        if (!entry) return;
        if (entry.once) {
          callbacks.delete(id);
        }
        try {
          entry.fn(data);
        } catch (err) {
          console.error('Mock Tauri callback error:', err);
        }
      };

      const dispatchEvent = (event: string, payload: unknown) => {
        w.__e2eEmittedEvents.push({ event, payload, timestamp: Date.now() });
        let delivered = 0;
        for (const listener of Array.from(eventListeners.values())) {
          if (listener.event === event) {
            delivered++;
            runCallback(listener.handlerId, {
              event,
              id: listener.id,
              payload,
            });
          }
        }
        if (delivered === 0) {
          const queue = pendingEvents.get(event) ?? [];
          queue.push(payload);
          pendingEvents.set(event, queue);
        }
      };

      w.__e2eEmitTauriEvent = (event: string, payload: unknown = null) => {
        dispatchEvent(event, payload);
      };

      w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
        unregisterListener(event: string, eventId: number) {
          for (const [id, entry] of eventListeners.entries()) {
            if (id === eventId && entry.event === event) {
              eventListeners.delete(id);
            }
          }
        },
      };

      w.__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: windowLabel },
          currentWebview: { label: windowLabel },
        },
        convertFileSrc(filePath: string, protocol = 'asset') {
          return `${protocol}://localhost/${encodeURIComponent(filePath)}`;
        },
        transformCallback(callback?: (data: any) => void, once = false) {
          const id = nextCallbackId++;
          if (typeof callback === 'function') {
            callbacks.set(id, { fn: callback, once: Boolean(once) });
          }
          return id;
        },
        runCallback,
        async invoke(cmd: string, args: Record<string, any> = {}) {
          w.__e2eTauriInvokes.push({ cmd, args, timestamp: Date.now() });
          switch (cmd) {
            case 'get_runtime_connection':
              return {
                baseUrl: cfg.runtimeUrl,
                token: cfg.runtimeToken,
                mode: 'tauri_sidecar',
              };
            case 'open_main_window':
              if (args?.conversationId) {
                dispatchEvent('pet-open-conversation', {
                  conversation_id: args.conversationId,
                });
              }
              return null;
            case 'set_pet_visible':
              petVisible = Boolean(args?.visible);
              return petVisible;
            case 'is_pet_visible':
              return petVisible;
            case 'set_computer_overlay_visible':
              return Boolean(args?.visible);
            case 'prepare_for_update':
            case 'restart_app':
              return null;
            case 'plugin:event|listen': {
              const eventName = String(args?.event ?? '');
              const handlerId = Number(args?.handler ?? 0);
              const eventId = nextEventId++;
              eventListeners.set(eventId, {
                id: eventId,
                event: eventName,
                handlerId,
                target: args?.target,
              });
              const queued = pendingEvents.get(eventName);
              if (queued && queued.length > 0) {
                pendingEvents.delete(eventName);
                for (const payload of queued) {
                  window.setTimeout(() => {
                    runCallback(handlerId, {
                      event: eventName,
                      id: eventId,
                      payload,
                    });
                  }, 0);
                }
              }
              return eventId;
            }
            case 'plugin:event|unlisten': {
              const eventId = Number(args?.eventId ?? 0);
              eventListeners.delete(eventId);
              return null;
            }
            case 'plugin:event|emit':
            case 'plugin:event|emit_to':
              dispatchEvent(String(args?.event ?? ''), args?.payload ?? null);
              return null;
            default:
              return null;
          }
        },
      };

      // Deterministic non-silent AudioContext + getUserMedia mock
      const createSyntheticTrack = () => ({
        kind: 'audio',
        id: 'e2e-mock-audio-track',
        label: 'E2E Synthetic Microphone',
        enabled: true,
        readyState: 'live',
        stop() {
          this.readyState = 'ended';
        },
      });

      const createSyntheticStream = () => {
        const track = createSyntheticTrack();
        return {
          id: 'e2e-mock-stream',
          active: true,
          getTracks: () => [track],
          getAudioTracks: () => [track],
          getVideoTracks: () => [],
        };
      };

      if (!navigator.mediaDevices) {
        Object.defineProperty(navigator, 'mediaDevices', {
          configurable: true,
          value: {},
        });
      }
      navigator.mediaDevices.getUserMedia = async () => createSyntheticStream() as any;

      class MockAudioContext {
        sampleRate = 16000;
        destination = {};
        state: AudioContextState = 'running';
        private timers = new Set<number>();

        createMediaStreamSource(_stream: MediaStream) {
          return {
            connect: (_dest: unknown) => {},
            disconnect: () => {},
          };
        }

        createScriptProcessor(bufferSize = 4096) {
          const ctx = this;
          let timerId: number | null = null;
          let sampleOffset = 0;

          const makeFrame = () => {
            const data = new Float32Array(bufferSize);
            for (let i = 0; i < bufferSize; i++) {
              const t = (sampleOffset + i) / ctx.sampleRate;
              data[i] = Math.sin(2 * Math.PI * 440 * t) * 0.25;
            }
            sampleOffset += bufferSize;
            return data;
          };

          const node: any = {
            onaudioprocess: null as ((ev: any) => void) | null,
            connect: () => {
              const emit = () => {
                if (typeof node.onaudioprocess === 'function') {
                  const frame = makeFrame();
                  node.onaudioprocess({
                    inputBuffer: {
                      numberOfChannels: 1,
                      length: frame.length,
                      sampleRate: ctx.sampleRate,
                      getChannelData: () => frame,
                    },
                  });
                }
              };
              // Emit an immediate tick + steady frames so even short recordings capture non-silent PCM16
              window.setTimeout(emit, 10);
              timerId = window.setInterval(emit, 40);
              ctx.timers.add(timerId);
            },
            disconnect: () => {
              if (timerId !== null) {
                window.clearInterval(timerId);
                ctx.timers.delete(timerId);
                timerId = null;
              }
            },
          };
          return node;
        }

        async close() {
          for (const id of this.timers) {
            window.clearInterval(id);
          }
          this.timers.clear();
          this.state = 'closed';
        }
      }

      w.AudioContext = MockAudioContext;
      w.webkitAudioContext = MockAudioContext;

      // Speech synthesis spy
      const fakeSpeechSynthesis = {
        speaking: false,
        pending: false,
        paused: false,
        speak(utterance: any) {
          w.__e2eSpokenLog.push({
            type: 'speechSynthesis',
            text: String(utterance?.text ?? ''),
            timestamp: Date.now(),
          });
          if (typeof utterance?.onend === 'function') {
            window.setTimeout(() => utterance.onend(new Event('end')), 5);
          }
        },
        cancel() {},
        pause() {},
        resume() {},
        getVoices() {
          return [];
        },
      };
      try {
        Object.defineProperty(window, 'speechSynthesis', {
          configurable: true,
          value: fakeSpeechSynthesis,
        });
      } catch {
        if (w.speechSynthesis) {
          w.speechSynthesis.speak = fakeSpeechSynthesis.speak;
        }
      }

      if (typeof w.SpeechSynthesisUtterance !== 'function') {
        w.SpeechSynthesisUtterance = class {
          text: string;
          constructor(text = '') {
            this.text = text;
          }
        };
      }

      // HTMLAudioElement.play spy (prevents autoplay rejection in headless Chromium & logs playback)
      HTMLAudioElement.prototype.play = function () {
        w.__e2eSpokenLog.push({
          type: 'audioPlay',
          src: String((this as HTMLAudioElement).src || (this as HTMLAudioElement).currentSrc || ''),
          timestamp: Date.now(),
        });
        window.setTimeout(() => {
          this.dispatchEvent(new Event('ended'));
        }, 15);
        return Promise.resolve();
      };
    },
    opts,
  );
}

export async function emitTauriEvent(
  page: Page,
  event: string,
  payload: unknown = null,
): Promise<void> {
  await page.evaluate(
    ({ ev, data }) => {
      const fn = (window as any).__e2eEmitTauriEvent;
      if (typeof fn !== 'function') {
        throw new Error('__e2eEmitTauriEvent is not installed on window');
      }
      fn(ev, data);
    },
    { ev: event, data: payload },
  );
}

export async function getSpokenLog(page: Page): Promise<SpokenLogEntry[]> {
  return page.evaluate(() => ((window as any).__e2eSpokenLog ?? []) as SpokenLogEntry[]);
}

export async function getTauriInvokeLog(page: Page): Promise<TauriInvokeLogEntry[]> {
  return page.evaluate(() => ((window as any).__e2eTauriInvokes ?? []) as TauriInvokeLogEntry[]);
}
