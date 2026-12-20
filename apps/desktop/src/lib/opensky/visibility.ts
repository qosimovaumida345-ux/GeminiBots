// Adapted from Opensky (https://github.com/saadkamal/opensky) @ 4a9ef71015c045ef5daf0ff4c9d138876aac53f6
// Copyright (c) 2026 Saad Kamal and Opensky contributors — MIT License

import type { PxPoint } from './overlayGeometry';

export type WindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type OverlayWindowLike = {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  getBounds(): WindowBounds;
  hide(): void;
  showInactive(): void;
  blur?: () => void;
  setOpacity?: (opacity: number) => void;
  setAlwaysOnTop?: (flag: boolean, level: string) => void;
};

/**
 * Only restore a window we parked ourselves. User-initiated hides/closes
 * always take priority.
 */
export class Visibility {
  readonly win: OverlayWindowLike;
  parked = false;

  constructor(win: OverlayWindowLike) {
    this.win = win;
  }

  /**
   * Automatic listening can hand focus back before first paint on Windows.
   * Keep non-focus-stealing behavior when listening on win32 unless parked.
   */
  showOnReady(
    activate: () => void,
    listening: boolean,
    platform = 'win32',
  ): void {
    if (platform !== 'win32' || !listening) {
      activate();
      return;
    }
    if (!this.parked && !this.win.isDestroyed() && !this.win.isVisible()) {
      this.win.showInactive();
    }
  }

  park(point?: PxPoint): boolean {
    if (
      this.win.isDestroyed() ||
      !this.win.isVisible() ||
      this.win.isFocused()
    ) {
      return false;
    }
    if (point) {
      const b = this.win.getBounds();
      if (
        point.x < b.x ||
        point.y < b.y ||
        point.x >= b.x + b.width ||
        point.y >= b.y + b.height
      ) {
        return false;
      }
    }
    this.parked = true;
    this.win.hide();
    return true;
  }

  /**
   * Temporarily reveal a bar parked for capture. Hide it again before
   * rechecking the target, unless the user has taken focus.
   */
  review(visible: boolean): void {
    if (!this.parked || this.win.isDestroyed()) return;
    if (visible) this.win.showInactive();
    else if (!this.win.isFocused()) this.win.hide();
  }

  restore(): void {
    if (!this.parked) return;
    this.parked = false;
    if (!this.win.isDestroyed() && !this.win.isVisible()) {
      this.win.showInactive();
    }
  }
}

/**
 * Keep a display-sized mark overlay hidden during screen captures or hit-tests
 * until the last concurrent scan completes, while respecting any intervening
 * `hide()` so dismissed marks are never revived.
 */
export class MarkVisibility {
  private readonly getWindow: () => OverlayWindowLike | null | undefined;
  private reading = 0;
  private deferred = false;

  constructor(getWindow: () => OverlayWindowLike | null | undefined) {
    this.getWindow = getWindow;
  }

  show(): void {
    if (this.reading > 0) {
      this.deferred = true;
      return;
    }
    const win = this.getWindow();
    if (win && !win.isDestroyed()) win.showInactive();
  }

  hide(): void {
    this.deferred = false;
    const win = this.getWindow();
    if (win && !win.isDestroyed()) win.hide();
  }

  async behind<T>(read: () => T | Promise<T>): Promise<T> {
    this.reading++;
    try {
      const win = this.getWindow();
      if (win && !win.isDestroyed() && win.isVisible()) {
        this.deferred = true;
        win.hide();
      }
      return await read();
    } finally {
      this.reading--;
      if (this.reading === 0 && this.deferred) {
        this.deferred = false;
        const win = this.getWindow();
        if (win && !win.isDestroyed()) win.showInactive();
      }
    }
  }
}

/**
 * Fallback opacity guard for capture paths where OS-level capture exclusion
 * (`WDA_EXCLUDEFROMCAPTURE`) is unavailable. Adapted from Opensky `Unseen`.
 */
export class CaptureOpacityGuard {
  private readonly win: Pick<OverlayWindowLike, 'isDestroyed' | 'setOpacity'>;
  private readonly needed: boolean;
  private readonly showing: () => boolean;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly settleMs: number;
  private reading = 0;

  constructor(options: {
    win: Pick<OverlayWindowLike, 'isDestroyed' | 'setOpacity'>;
    needed: boolean;
    showing: () => boolean;
    delay?: (ms: number) => Promise<void>;
    settleMs?: number;
  }) {
    this.win = options.win;
    this.needed = options.needed;
    this.showing = options.showing;
    this.delay =
      options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.settleMs = options.settleMs ?? 120;
  }

  async read<T>(capture: () => T | Promise<T>): Promise<T> {
    if (!this.needed || !this.showing() || this.win.isDestroyed()) {
      return capture();
    }
    if (this.reading++ === 0) this.win.setOpacity?.(0);
    try {
      await this.delay(this.settleMs);
      return await capture();
    } finally {
      if (--this.reading === 0 && !this.win.isDestroyed()) {
        this.win.setOpacity?.(1);
      }
    }
  }
}

/**
 * Non-focus-stealing release contract matching Rust `WS_EX_NOACTIVATE`
 * behavior on Windows.
 */
export interface LetGoController<TTarget = string> {
  releaseFocus(target: TTarget | null): boolean;
}

/**
 * Return keyboard focus to the window the user came from without hiding a
 * parked bar or flickering on platforms where `blur()` suffices.
 */
export function letGo<TTarget>(
  win: OverlayWindowLike,
  target: TTarget | null,
  focus?: (target: TTarget) => void,
  platform = 'win32',
): boolean {
  win.blur?.();
  if (target !== null) focus?.(target);
  if (platform !== 'win32' || !win.isVisible() || !win.isFocused()) {
    return false;
  }
  win.hide();
  win.showInactive();
  if (target !== null) focus?.(target);
  return true;
}

export function onTopLevel(platform = 'win32'): 'pop-up-menu' | 'floating' {
  return platform === 'win32' ? 'pop-up-menu' : 'floating';
}

export function applyOnTop(win: OverlayWindowLike, platform = 'win32'): void {
  win.setAlwaysOnTop?.(true, onTopLevel(platform));
}

export function watchActiveWindow(
  win: OverlayWindowLike,
  onActive: () => void,
  intervalMs = 200,
): () => void {
  const timer = setInterval(() => {
    if (win.isDestroyed()) {
      clearInterval(timer);
      return;
    }
    if (!win.isFocused()) onActive();
  }, intervalMs);
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  return () => clearInterval(timer);
}

export type MailQueue<T> = {
  send(message: T): void;
  flush(): T[];
  attach(deliver: (message: T) => void): void;
  isReady(): boolean;
  pendingCount(): number;
};

/**
 * Queue messages emitted before a WebView finishes loading and flush them
 * strictly in FIFO order once ready.
 */
export function createMailQueue<T>(
  initialDeliver?: (message: T) => void,
): MailQueue<T> {
  let waiting: T[] | null = [];
  let deliverFn: ((message: T) => void) | null = initialDeliver ?? null;

  const flush = (): T[] => {
    if (waiting === null) return [];
    const early = waiting;
    waiting = null;
    if (deliverFn) {
      for (const message of early) deliverFn(message);
    }
    return early;
  };

  return {
    send(message: T): void {
      if (waiting !== null) {
        waiting.push(message);
        return;
      }
      deliverFn?.(message);
    },
    flush,
    attach(deliver: (message: T) => void): void {
      deliverFn = deliver;
      flush();
    },
    isReady(): boolean {
      return waiting === null;
    },
    pendingCount(): number {
      return waiting ? waiting.length : 0;
    },
  };
}

/**
 * Drag-guard helper adapted from Opensky `Pointer.free()`. Waits until a user
 * mouse drag ends before allowing callers to proceed, aborting immediately if
 * `check()` throws (e.g. cancellation) or giving up if the drag persists.
 */
export async function waitForDragEnd(
  pressing: () => boolean,
  check: () => void | Promise<void>,
  options: {
    maxAttempts?: number;
    intervalMs?: number;
    delay?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? 100;
  const intervalMs = options.intervalMs ?? 50;
  const delay =
    options.delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  for (let i = 0; i < maxAttempts; i++) {
    await check();
    if (!pressing()) return;
    await delay(intervalMs);
  }
  throw new Error('Pointer busy: user drag in progress');
}
