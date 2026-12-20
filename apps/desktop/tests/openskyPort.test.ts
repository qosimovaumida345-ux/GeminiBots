// Adapted from Opensky (https://github.com/saadkamal/opensky) @ 4a9ef71015c045ef5daf0ff4c9d138876aac53f6
// Copyright (c) 2026 Saad Kamal and Opensky contributors — MIT License

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CaptureOpacityGuard,
  LabelPool,
  MarkVisibility,
  Visibility,
  applyOnTop,
  clampNorm,
  computeBoxRect,
  computeCaptionLayout,
  computeLabelLayout,
  computeLineRect,
  computeTargetlessRegion,
  createMailQueue,
  detailRect,
  detailSample,
  fitDimensions,
  inside,
  letGo,
  matchLabel,
  normToPxX,
  normToPxY,
  onTopLevel,
  physicalToMonitorNorm,
  pxToNormX,
  pxToNormY,
  readLabel,
  toLogicalViewport,
  waitForDragEnd,
  watchActiveWindow,
  type DecodedFrame,
  type LabelWorkerJob,
  type LabelWorkerLike,
  type OcrWord,
  type OverlayWindowLike,
} from '../src/lib/opensky';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeWorker extends EventEmitter implements LabelWorkerLike {
  jobs: LabelWorkerJob[] = [];
  terminated = false;
  refs = 0;
  unrefs = 0;

  postMessage(job: LabelWorkerJob): void {
    this.jobs.push(job);
  }
  ref(): void {
    this.refs++;
  }
  unref(): void {
    this.unrefs++;
  }
  terminate(): Promise<void> {
    this.terminated = true;
    return Promise.resolve();
  }
}

const defaultDecode = (): DecodedFrame => ({
  width: 100,
  height: 100,
  data: new Uint8Array(4),
});

function poolWith(
  worker: FakeWorker,
  options: Partial<{ timeout: number; idleMs: number }> = {},
) {
  return new LabelPool<string>({
    decode: defaultDecode,
    createWorker: () => worker,
    ...options,
  });
}

function makeWord(
  text: string,
  left: number,
  right: number,
  top = 30,
  bottom = 50,
  confidence = 0.9,
  flags = 3,
): OcrWord {
  return {
    text,
    confidence,
    flags,
    rect: { left, right, top, bottom },
  };
}

function fakeWindow(): OverlayWindowLike & {
  setFocused: (v: boolean) => void;
  destroy: () => void;
} {
  let destroyed = false;
  let visible = true;
  let focused = false;
  const assertAlive = () => {
    if (destroyed) throw new TypeError('Object has been destroyed');
  };
  return {
    isDestroyed: () => destroyed,
    isVisible: () => {
      assertAlive();
      return visible;
    },
    isFocused: () => {
      assertAlive();
      return focused;
    },
    getBounds: () => {
      assertAlive();
      return { x: 0, y: 0, width: 480, height: 94 };
    },
    hide: () => {
      assertAlive();
      visible = false;
    },
    showInactive: () => {
      assertAlive();
      visible = true;
    },
    setFocused: (value: boolean) => {
      focused = value;
    },
    destroy: () => {
      destroyed = true;
    },
  };
}

describe('pointing: matchLabel', () => {
  it('accepts only a complete, unambiguous match >= 0.78 confidence inside bounds', () => {
    const find = (words: OcrWord[], name: string) =>
      matchLabel(words, name, 100, 200);
    const ok = makeWord('OK', 20, 40);
    expect(find([ok], 'the OK button')).toEqual({ x: 300, y: 200 });
    expect(find([ok, ok], 'OK')).toBeNull();
    expect(find([makeWord('OK', 20, 40, 30, 50, 0.77)], 'OK')).toBeNull();
    expect(find([makeWord('OK', 20, 40, 30, 50, 0.78)], 'OK')).toEqual({
      x: 300,
      y: 200,
    });

    for (const label of ['X', 'café', '保存']) {
      expect(find([makeWord(label, 20, 40)], label)).toBeNull();
    }
    for (const outside of [
      makeWord('OK', -30, -10),
      makeWord('OK', 110, 130),
      makeWord('OK', 20, 40, -30, -10),
      makeWord('OK', 20, 40, 210, 230),
    ]) {
      expect(find([outside], 'OK')).toBeNull();
    }

    expect(matchLabel([ok], 'OK', 0, 200)).toBeNull();
    expect(matchLabel([ok], 'OK', 100, -10)).toBeNull();

    // Empty punctuation token should not widen the box; tall middle word should.
    const line: OcrWord[] = [
      makeWord('---', 0, 5, 0, 2, 0.9, 1),
      makeWord('Save', 10, 20, 30, 50, 0.9, 1),
      makeWord('all', 22, 35, 10, 110, 0.9, 1),
      makeWord('changes', 37, 50, 30, 50, 0.9, 3),
    ];
    expect(find(line, 'Save all changes')).toEqual({ x: 300, y: 300 });
  });

  it('drops only a low-confidence leading bullet token', () => {
    const find = (text: string, confidence: number) =>
      matchLabel(
        [
          makeWord(text, 0, 10, 30, 50, confidence, 1),
          makeWord('Save', 20, 40, 30, 50, 0.9, 3),
        ],
        'Save',
        100,
        200,
      );
    for (const bullet of ['ii', 'll', 'il', 'li', '1']) {
      expect(find(bullet, 0.4)).toEqual({ x: 300, y: 200 });
    }
    expect(find('ii', 0.65)).toBeNull();
    expect(find('xx', 0.4)).toBeNull();
  });

  it('readLabel stays strictly read-only and forwards abort signal', async () => {
    const ac = new AbortController();
    const read = vi.fn(async () => ({
      words: [makeWord('Apply', 25, 75, 40, 60)],
      width: 100,
      height: 100,
    }));
    expect(await readLabel('frame', 'Apply button', read, ac.signal)).toEqual({
      x: 500,
      y: 500,
    });
    expect(read).toHaveBeenCalledTimes(1);
    ac.abort();
    expect(await readLabel('frame', 'Apply button', read, ac.signal)).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('pointing: LabelPool', () => {
  it('skips empty, unreadable, aborted, and >4MP frames without spawning a worker', async () => {
    let created = 0;
    const pool = new LabelPool<unknown>({
      decode(frame) {
        if (frame === 'broken') throw new Error('Bad image');
        if (frame === 'huge') {
          return { width: 3000, height: 3000, data: new Uint8Array(4) };
        }
        return frame as DecodedFrame | null;
      },
      createWorker: () => {
        created++;
        return new FakeWorker();
      },
    });
    const aborted = AbortSignal.abort();
    for (const frame of [
      null,
      undefined,
      '',
      'broken',
      'huge',
      { width: 0, height: 1, data: new Uint8Array(4) },
      { width: 1, height: 0, data: new Uint8Array(4) },
    ]) {
      expect(await pool.read(frame)).toBeNull();
    }
    expect(await pool.read(defaultDecode(), aborted)).toBeNull();
    expect(created).toBe(0);
    expect(pool.worker).toBeNull();
    pool.close();
  });

  it('reuses one worker sequentially with one job in flight at a time', async () => {
    const worker = new FakeWorker();
    let created = 0;
    const pool = new LabelPool<string>({
      decode: defaultDecode,
      createWorker: () => {
        created++;
        return worker;
      },
    });
    const first = pool.read('frame-one');
    const second = pool.read('frame-two');
    expect(created).toBe(1);
    expect(worker.jobs.map((j) => j.id)).toEqual([1]);

    worker.emit('message', {
      id: 1,
      words: [makeWord('First', 0, 10)],
    });
    expect(await first).toEqual({
      words: [makeWord('First', 0, 10)],
      width: 100,
      height: 100,
    });
    expect(worker.jobs.map((j) => j.id)).toEqual([1, 2]);

    worker.emit('message', {
      id: 2,
      words: [makeWord('Second', 0, 10)],
    });
    expect(await second).toEqual({
      words: [makeWord('Second', 0, 10)],
      width: 100,
      height: 100,
    });
    expect(created).toBe(1);
    expect(worker.unrefs).toBeGreaterThanOrEqual(1);
    expect(worker.refs).toBeGreaterThanOrEqual(2);
    pool.close();
  });

  it('drops stale responses after timeout and replaces stalled workers', async () => {
    const workers: FakeWorker[] = [];
    const pool = new LabelPool<string>({
      decode: defaultDecode,
      timeout: 25,
      idleMs: 10_000,
      createWorker: () => {
        const w = new FakeWorker();
        workers.push(w);
        return w;
      },
    });
    const first = pool.read('frame-one');
    expect(workers.length).toBe(1);
    expect(await first).toBeNull();
    expect(workers[0].terminated).toBe(true);

    const second = pool.read('frame-two');
    expect(workers.length).toBe(2);
    expect(workers[1].jobs.map((j) => j.id)).toEqual([2]);

    // Late message on dead worker or wrong id must never resolve job 2.
    workers[0].emit('message', { id: 1, words: [makeWord('Late', 0, 10)] });
    workers[1].emit('message', { id: 1, words: [makeWord('Stale', 0, 10)] });
    let settled = false;
    void second.then(() => {
      settled = true;
    });
    await wait(0);
    expect(settled).toBe(false);

    workers[1].emit('message', { id: 2, words: [makeWord('Fresh', 0, 10)] });
    expect(await second).toEqual({
      words: [makeWord('Fresh', 0, 10)],
      width: 100,
      height: 100,
    });
    pool.close();
  });

  it('supports cancel(id?), abort(), AbortSignal, and drops queued jobs cleanly', async () => {
    const workers: FakeWorker[] = [];
    const pool = new LabelPool<string>({
      decode: defaultDecode,
      timeout: 1000,
      idleMs: 10_000,
      createWorker: () => {
        const w = new FakeWorker();
        workers.push(w);
        return w;
      },
    });
    const ac = new AbortController();
    const active = pool.read('one');
    const aborted = pool.read('two', ac.signal);
    const queued = pool.read('three');
    expect(workers[0].jobs.map((j) => j.id)).toEqual([1]);

    ac.abort();
    expect(await aborted).toBeNull();

    // Cancel active job with omitted id -> drops worker and advances queue to id 3.
    pool.cancel();
    expect(await active).toBeNull();
    expect(workers[0].terminated).toBe(true);
    expect(workers.length).toBe(2);
    expect(workers[1].jobs.map((j) => j.id)).toEqual([3]);

    // abort() clears everything pending.
    pool.abort();
    expect(await queued).toBeNull();
    expect(workers[1].terminated).toBe(true);
    expect(await pool.read('four', ac.signal)).toBeNull();
  });

  it('rebuilds worker after crash, exit, idle timeout, and postMessage failure', async () => {
    for (const event of ['error', 'exit'] as const) {
      const workers: FakeWorker[] = [];
      const pool = new LabelPool<string>({
        decode: defaultDecode,
        createWorker: () => {
          const w = new FakeWorker();
          workers.push(w);
          return w;
        },
      });
      const pending = pool.read('one');
      workers[0].emit(event, new Error('boom'));
      expect(await pending).toBeNull();
      const next = pool.read('two');
      expect(workers.length).toBe(2);
      workers[1].emit('message', { id: 2, words: [makeWord('Rebuilt', 0, 10)] });
      expect((await next)?.words[0].text).toBe('Rebuilt');
      pool.close();
    }

    // Idle termination
    const idleWorkers: FakeWorker[] = [];
    const idlePool = new LabelPool<string>({
      decode: defaultDecode,
      idleMs: 20,
      createWorker: () => {
        const w = new FakeWorker();
        idleWorkers.push(w);
        return w;
      },
    });
    const r1 = idlePool.read('idle-1');
    idleWorkers[0].emit('message', { id: 1, words: [] });
    expect(await r1).toEqual({ words: [], width: 100, height: 100 });
    expect(idleWorkers[0].terminated).toBe(false);
    await wait(60);
    expect(idleWorkers[0].terminated).toBe(true);
    const r2 = idlePool.read('idle-2');
    expect(idleWorkers.length).toBe(2);
    idleWorkers[1].emit('message', { id: 2, words: [] });
    expect(await r2).toEqual({ words: [], width: 100, height: 100 });
    idlePool.close();

    // postMessage throw
    const throwWorkers: FakeWorker[] = [];
    const throwPool = new LabelPool<string>({
      decode: defaultDecode,
      createWorker: () => {
        const w = new FakeWorker();
        if (throwWorkers.length === 0) {
          w.postMessage = () => {
            throw new Error('postMessage failed');
          };
        }
        throwWorkers.push(w);
        return w;
      },
    });
    expect(await throwPool.read('fail')).toBeNull();
    expect(throwWorkers[0].terminated).toBe(true);
    const ok = throwPool.read('ok');
    expect(throwWorkers.length).toBe(2);
    throwWorkers[1].emit('message', { id: 2, words: [makeWord('Ok', 0, 10)] });
    expect((await ok)?.words[0].text).toBe('Ok');
    throwPool.close();

    // Stale queued cancel via id
    const single = new FakeWorker();
    const singlePool = poolWith(single, { timeout: 200, idleMs: 10_000 });
    const p1 = singlePool.read('a');
    const p2 = singlePool.read('b');
    singlePool.cancel(2);
    expect(await p2).toBeNull();
    single.emit('message', { id: 1, words: [] });
    expect(await p1).toEqual({ words: [], width: 100, height: 100 });
    expect(single.jobs.map((j) => j.id)).toEqual([1]);
    singlePool.close();
  });
});

describe('screenSample', () => {
  it('computes exact inner pixel bounds and normalized region via detailRect', () => {
    const res = detailRect(1920, 1080, { x: 100, y: 200, w: 250, h: 300 });
    expect(res.rect).toEqual({ x: 192, y: 216, width: 480, height: 324 });
    expect(res.region).toEqual({ x: 100, y: 200, w: 250, h: 300 });

    // Non-integer edges round strictly inward (ceil left/top, floor right/bottom).
    const inward = detailRect(1001, 777, { x: 10.2, y: 20.3, w: 50.4, h: 40.5 });
    expect(inward.rect.x).toBe(Math.ceil((1001 * 10.2) / 1000));
    expect(inward.rect.y).toBe(Math.ceil((777 * 20.3) / 1000));
    expect(inward.rect.x + inward.rect.width).toBeLessThanOrEqual(
      Math.floor((1001 * 60.6) / 1000),
    );
    expect(inward.rect.y + inward.rect.height).toBeLessThanOrEqual(
      Math.floor((777 * 60.8) / 1000),
    );
    expect(inward.region.x).toBeCloseTo((inward.rect.x * 1000) / 1001, 6);
    expect(inward.region.w).toBeCloseTo((inward.rect.width * 1000) / 1001, 6);

    expect(() =>
      detailRect(1920, 1080, { x: 500, y: 500, w: 0, h: 100 }),
    ).toThrow('Invalid region');
    expect(() =>
      detailRect(1920, 1080, { x: -10, y: 0, w: 100, h: 100 }),
    ).toThrow('Invalid region');
    expect(() =>
      detailRect(1920, 1080, { x: 950, y: 0, w: 100, h: 100 }),
    ).toThrow('Invalid region');
    expect(() =>
      detailRect(0, 1080, { x: 0, y: 0, w: 100, h: 100 }),
    ).toThrow('Invalid region');
  });

  it('fits dimensions proportionally and samples overview + detail via callback', () => {
    expect(fitDimensions(2880, 1620, 1440)).toEqual({ width: 1440, height: 810 });
    expect(fitDimensions(800, 600, 1440)).toEqual({ width: 800, height: 600 });
    expect(fitDimensions(0, 0, 1440)).toEqual({ width: 1, height: 1 });

    const calls: Array<{ x: number; y: number; w: number; h: number; detail: boolean }> = [];
    const result = detailSample(
      2880,
      1620,
      { x: 250, y: 250, w: 500, h: 500 },
      (rect, size, detail) => {
        calls.push({ x: rect.x, y: rect.y, w: size.width, h: size.height, detail });
        return `${detail ? 'detail' : 'overview'}:${size.width}x${size.height}`;
      },
    );
    expect(result.overview).toBe('overview:1440x810');
    expect(result.detail).toBe('detail:1440x810');
    expect(calls).toEqual([
      { x: 0, y: 0, w: 1440, h: 810, detail: false },
      { x: 720, y: 405, w: 1440, h: 810, detail: true },
    ]);
  });
});

describe('visibility & lifecycle', () => {
  it('Visibility handles win32 showOnReady, park/restore, and never fights user hide', () => {
    const win = fakeWindow();
    const visibility = new Visibility(win);
    win.hide();
    visibility.showOnReady(() => {
      throw new Error('should not activate');
    }, true, 'win32');
    expect(win.isVisible()).toBe(true);
    expect(win.isFocused()).toBe(false);

    expect(visibility.park()).toBe(true);
    visibility.showOnReady(() => {
      throw new Error('should not reveal parked bar');
    }, true, 'win32');
    expect(win.isVisible()).toBe(false);
    visibility.restore();
    expect(win.isVisible()).toBe(true);

    // User manually hides -> restore() must NOT reopen.
    win.hide();
    visibility.restore();
    expect(win.isVisible()).toBe(false);

    // Focused or out-of-bounds park returns false.
    win.showInactive();
    win.setFocused(true);
    expect(visibility.park()).toBe(false);
    win.setFocused(false);
    expect(visibility.park({ x: 999, y: 999 })).toBe(false);
    expect(visibility.park({ x: 100, y: 40 })).toBe(true);

    // Non-win32 or non-listening still calls activate().
    for (const [platform, listening] of [
      ['win32', false],
      ['darwin', true],
      ['linux', true],
    ] as const) {
      const other = fakeWindow();
      const vis = new Visibility(other);
      vis.showOnReady(() => other.setFocused(true), listening, platform);
      expect(other.isFocused()).toBe(true);
    }

    // review() only affects parked bar and respects focus takeover.
    win.hide();
    visibility.review(true);
    expect(win.isVisible()).toBe(true);
    expect(win.isFocused()).toBe(false);
    visibility.review(false);
    expect(win.isVisible()).toBe(false);
    visibility.review(true);
    win.setFocused(true);
    visibility.review(false);
    expect(win.isVisible()).toBe(true);

    win.destroy();
    expect(visibility.park()).toBe(false);
    expect(() => visibility.review(false)).not.toThrow();
    expect(() => visibility.restore()).not.toThrow();
  });

  it('MarkVisibility.behind hides during concurrent reads without reviving dismissed marks', async () => {
    const win = fakeWindow();
    const marks = new MarkVisibility(() => win);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const first = marks.behind(async () => {
      expect(win.isVisible()).toBe(false);
      await firstGate;
      return 8;
    });
    await marks.behind(async () => {
      marks.show();
      expect(win.isVisible()).toBe(false);
    });
    expect(win.isVisible()).toBe(false);

    marks.hide();
    releaseFirst();
    expect(await first).toBe(8);
    expect(win.isVisible()).toBe(false);

    await marks.behind(() => marks.show());
    expect(win.isVisible()).toBe(true);
    expect(win.isFocused()).toBe(false);

    await expect(
      marks.behind(async () => {
        throw new Error('cancelled');
      }),
    ).rejects.toThrow('cancelled');
    expect(win.isVisible()).toBe(true);

    await marks.behind(() => win.destroy());
    expect(win.isDestroyed()).toBe(true);
  });

  it('letGo releases focus cleanly on Windows without flickering hidden or blurred windows', () => {
    const calls: string[] = [];
    const win = fakeWindow();
    win.blur = () => {};
    win.setFocused(true);
    const origHide = win.hide;
    win.hide = () => {
      origHide();
      win.setFocused(false);
    };
    expect(letGo(win, 'notes', (t) => calls.push(t), 'win32')).toBe(true);
    expect(win.isFocused()).toBe(false);
    expect(win.isVisible()).toBe(true);
    expect(calls).toEqual(['notes', 'notes']);

    for (const platform of ['win32', 'darwin']) {
      const other = fakeWindow();
      other.setFocused(true);
      other.blur = () => {
        if (platform === 'win32') other.setFocused(false);
      };
      other.hide = () => {
        throw new Error('Should not flicker');
      };
      expect(letGo(other, null, undefined, platform)).toBe(false);
    }

    const parked = fakeWindow();
    parked.blur = () => {};
    parked.hide();
    parked.setFocused(true);
    expect(letGo(parked, null, undefined, 'win32')).toBe(false);
    expect(parked.isVisible()).toBe(false);
  });

  it('onTopLevel and watchActiveWindow match platform rules and stop cleanly', async () => {
    expect(onTopLevel('win32')).toBe('pop-up-menu');
    expect(onTopLevel('darwin')).toBe('floating');
    expect(onTopLevel('linux')).toBe('floating');
    const calls: Array<[boolean, string]> = [];
    const win = fakeWindow();
    win.setAlwaysOnTop = (flag, level) => calls.push([flag, level]);
    applyOnTop(win, 'win32');
    expect(calls).toEqual([[true, 'pop-up-menu']]);

    let reads = 0;
    const stop = watchActiveWindow(win, () => reads++, 10);
    await wait(35);
    expect(reads).toBeGreaterThanOrEqual(1);
    win.setFocused(true);
    const whileFocused = reads;
    await wait(30);
    expect(reads).toBe(whileFocused);
    win.setFocused(false);
    win.destroy();
    await wait(30);
    expect(reads).toBe(whileFocused);
    stop();

    const win2 = fakeWindow();
    let reads2 = 0;
    const stop2 = watchActiveWindow(win2, () => reads2++, 10);
    stop2();
    await wait(30);
    expect(reads2).toBe(0);
  });

  it('createMailQueue buffers pre-load messages and flushes strictly in FIFO order', () => {
    const received: string[] = [];
    const queue = createMailQueue<string>();
    queue.send('first');
    queue.send('second');
    expect(queue.isReady()).toBe(false);
    expect(queue.pendingCount()).toBe(2);
    expect(received).toEqual([]);

    queue.attach((msg) => received.push(msg));
    expect(queue.isReady()).toBe(true);
    expect(queue.pendingCount()).toBe(0);
    queue.send('third');
    expect(received).toEqual(['first', 'second', 'third']);
  });

  it('waitForDragEnd waits for drag release, respects cancellation, and fails when stuck', async () => {
    let waits = 0;
    await waitForDragEnd(
      () => waits < 3,
      async () => {},
      {
        delay: async () => {
          waits++;
        },
      },
    );
    expect(waits).toBe(3);

    let checks = 0;
    await expect(
      waitForDragEnd(
        () => true,
        async () => {
          if (++checks === 2) throw new Error('Cancelled');
        },
        { delay: async () => {} },
      ),
    ).rejects.toThrow('Cancelled');

    await expect(
      waitForDragEnd(
        () => true,
        async () => {},
        { maxAttempts: 4, delay: async () => {} },
      ),
    ).rejects.toThrow(/drag in progress/i);
  });

  it('CaptureOpacityGuard fades only when needed and restores after concurrent reads or errors', async () => {
    const log: Array<number | string> = [];
    const win = {
      isDestroyed: () => false,
      setOpacity: (v: number) => log.push(v),
    };
    const delay = async () => {
      log.push('wait');
    };
    const capture = async () => {
      log.push('read');
      return 'frame';
    };

    const skipped = new CaptureOpacityGuard({
      win,
      needed: false,
      showing: () => true,
      delay,
    });
    expect(await skipped.read(capture)).toBe('frame');
    expect(log.splice(0)).toEqual(['read']);

    const guard = new CaptureOpacityGuard({
      win,
      needed: true,
      showing: () => true,
      delay,
    });
    expect(await guard.read(capture)).toBe('frame');
    expect(log.splice(0)).toEqual([0, 'wait', 'read', 1]);

    const failed = guard.read(() => Promise.reject(new Error('no screen')));
    const other = guard.read(capture);
    await expect(failed).rejects.toThrow('no screen');
    await other;
    expect(log.filter((e) => typeof e === 'number')).toEqual([0, 1]);
  });
});

describe('overlayGeometry', () => {
  it('converts and clamps normalized 0..1000 coordinates cleanly', () => {
    expect(clampNorm(-50)).toBe(0);
    expect(clampNorm(1500)).toBe(1000);
    expect(clampNorm(Number.NaN)).toBe(0);
    expect(inside(-20, 500, 8)).toBe(8);
    expect(inside(999, 500, 8)).toBe(492);
    expect(normToPxX(500, 1920)).toBe(960);
    expect(normToPxY(250, 1080)).toBe(270);
    expect(pxToNormX(960, 1920)).toBe(500);
    expect(pxToNormY(270, 1080)).toBe(250);
  });

  it('computes padded clamped boxes and exact lines', () => {
    const mid = computeBoxRect({ x: 100, y: 200, w: 200, h: 100 }, 1000, 500);
    expect(mid).toEqual({ left: 90, top: 90, width: 220, height: 70 });

    const edge = computeBoxRect({ x: 0, y: 0, w: 1000, h: 1000 }, 1000, 500);
    expect(edge).toEqual({ left: 4, top: 4, width: 992, height: 492 });

    expect(computeLineRect({ x: 100, y: 200, w: 300, h: 400 }, 1000, 500)).toEqual({
      left: 100,
      top: 100,
      width: 300,
      height: 200,
    });
  });

  it('lays out labels across top/middle/bottom/edges with dir=auto and long Uzbek text', () => {
    const uzbekText =
      'O‘zbekiston Respublikasi g‘alaba qildi — Ўзбекистон бўйича қидирув натижаси тайёр.';
    const top = computeLabelLayout(
      { x: 500, y: 20 },
      uzbekText,
      1920,
      1080,
      { width: 420, height: 64 },
    );
    expect(top.below).toBe(true);
    expect(top.dir).toBe('auto');
    expect(top.top).toBeGreaterThan(top.anchorY);
    expect(top.left).toBeGreaterThanOrEqual(8);
    expect(top.left + 420).toBeLessThanOrEqual(1912);

    const middle = computeLabelLayout(
      { x: 500, y: 500 },
      uzbekText,
      1920,
      1080,
      { width: 420, height: 64 },
    );
    expect(middle.below).toBe(false);
    expect(middle.top).toBeLessThan(middle.anchorY);
    expect(middle.dir).toBe('auto');

    const bottomRight = computeLabelLayout(
      { x: 995, y: 990 },
      uzbekText,
      1920,
      1080,
      { width: 460, height: 80 },
    );
    expect(bottomRight.left + 460).toBeLessThanOrEqual(1912);
    expect(bottomRight.top + 80).toBeLessThanOrEqual(1072);
    expect(bottomRight.dir).toBe('auto');
  });

  it('handles DPI 100%/125% and secondary monitor offsets accurately', () => {
    const mon100 = { x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 };
    const mon125 = { x: 1920, y: 120, width: 1920, height: 1080, scaleFactor: 1.25 };

    expect(toLogicalViewport(mon100.width, mon100.height, mon100.scaleFactor)).toEqual({
      width: 1920,
      height: 1080,
    });
    const logical125 = toLogicalViewport(mon125.width, mon125.height, mon125.scaleFactor);
    expect(logical125).toEqual({ width: 1536, height: 864 });

    // Physical point centered on secondary monitor (1920 + 960, 120 + 540).
    const norm = physicalToMonitorNorm({ x: 2880, y: 660 }, mon125);
    expect(norm).toEqual({ x: 500, y: 500 });

    const layout = computeLabelLayout(
      { x: 2880, y: 660 },
      'O‘zgartirish',
      logical125.width,
      logical125.height,
      { width: 180, height: 40 },
      { monitor: mon125, coordSpace: 'physical' },
    );
    expect(layout.anchorX).toBe(768);
    expect(layout.anchorY).toBe(432);
    expect(layout.below).toBe(false);
    expect(layout.left).toBe(678);
    expect(layout.top).toBe(354);
  });

  it('positions captions under anchors and flips above near the bottom edge', () => {
    const upper = computeCaptionLayout(
      { left: 400, top: 200, width: 200, height: 60 },
      { width: 240, height: 36 },
      1280,
      720,
    );
    expect(upper.top).toBe(272);
    expect(upper.left).toBe(380);
    expect(upper.dir).toBe('auto');

    const nearBottom = computeCaptionLayout(
      { left: 10, top: 680, width: 100, height: 30 },
      { width: 240, height: 40 },
      1280,
      720,
    );
    expect(nearBottom.top).toBe(628);
    expect(nearBottom.left).toBe(8);
  });

  it('places targetless answers cleanly in top/middle/bottom/left/right without clipping', () => {
    const vw = 1280;
    const vh = 720;
    const box = { width: 520, height: 90 };

    const top = computeTargetlessRegion('top', vw, vh, box);
    expect(top.maxWidth).toBe(460);
    expect(top.top).toBe(84); // clears 64px top orb
    expect(top.left).toBe((vw - 460) / 2);
    expect(top.dir).toBe('auto');

    const middle = computeTargetlessRegion('middle', vw, vh, box);
    expect(middle.top).toBe((vh - 90) / 2);

    const bottom = computeTargetlessRegion('bottom', vw, vh, box);
    expect(bottom.top + 90).toBeLessThanOrEqual(vh - 16);

    const left = computeTargetlessRegion('left', vw, vh, box);
    expect(left.left).toBe(16);

    const right = computeTargetlessRegion('right', vw, vh, box);
    expect(right.left + 460).toBeLessThanOrEqual(vw - 16);
  });
});

describe('openskyOverlay.css contract', () => {
  it('keeps DeepDive branding, MIT header, reduced-motion, and pointer-events:none', () => {
    const css = readFileSync(
      resolve(__dirname, '../src/styles/openskyOverlay.css'),
      'utf8',
    );
    expect(css).toContain('Copyright (c) 2026 Saad Kamal and Opensky contributors');
    const bodyWithoutHeader = css.replace(/^\/\*[\s\S]*?\*\//, '');
    expect(bodyWithoutHeader.toLowerCase()).not.toContain('opensky');
    expect(css).toContain('#38BDF8');
    expect(css).toContain('#2681F5');
    expect(css).toContain('#F2FBFF');
    expect(css).toContain('overflow-wrap: anywhere');
    expect(css).toContain('max-width: min(460px, calc(100vw - 32px))');
    expect(css).toContain('pointer-events: none');
    expect(css).toContain('@keyframes dd-orb-tap');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });
});
