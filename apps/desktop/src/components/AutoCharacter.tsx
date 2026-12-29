import { updateMask } from './companionSurface';
import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { inspectCharacter, type CharacterSettings } from './CharacterStudio';
import { watchMotion, motionFrame, cancelMotion } from '../lib/motionClock';
import {
  buildProceduralAutoClips,
  applyCharSpaceBoneDelta,
  AUTO_POSE_META_BY_ID,
  AUTO_CALM_IDLE_POOL,
  AUTO_PLAYFUL_IDLE_POOL,
  AUTO_RESERVED_IDLE_POOL,
} from '../lib/autoPoses';

const gestures = ['Wave','Nod','Shake','Reach','Point','Stretch','Crouch','Jump','Turn','CrossLegs','Celebrate','Run','Laugh','Shy','Confused','Sad','Surprised','Worried','Frustrated','Determined','Delighted','Relaxed'] as const;
const ONE_SHOT_CLIPS = new Set([
  'Wave','Nod','Shake','Reach','Point','Stretch','Crouch','Jump','Turn','Celebrate','Land','Wake','Stand',
]);
// Exact baked eyelid weights matching tools/companion/author_b1.py shape keys.
const EXPRESSION_LID_WEIGHT: Record<string, number> = {
  Happy: 0.16,
  Laugh: 0.79,
  Shy: 0.27,
  Calm: 0.12,
  Confused: 0.16,
  Thinking: 0.20,
  Sad: 0.30,
  Worried: 0.10,
  Frustrated: 0.24,
  Determined: 0.14,
  Delighted: 0.32,
  Relaxed: 0.20,
  Sleep: 1.0,
};

type Props = {
  config: CharacterSettings; mood: string; celebrating: boolean; dragging: boolean;
  speaking: boolean; viseme: string; mouthLevel: React.MutableRefObject<number | null>;
  seated: boolean; walking: boolean; walkDir?: -1 | 0 | 1; hidden?: boolean; reply: string;
  fallback: React.ReactNode;
  forcedClip?: string; forcedTimeSec?: number; resetViewNonce?: number;
};

function pickIdlePool(personality: string) {
  if (personality === 'playful') return AUTO_PLAYFUL_IDLE_POOL;
  if (personality === 'reserved') return AUTO_RESERVED_IDLE_POOL;
  return AUTO_CALM_IDLE_POOL;
}

function pickIdleDelay(personality: string) {
  if (personality === 'playful') return 8000 + Math.random() * 5000;
  if (personality === 'reserved') return 26000 + Math.random() * 12000;
  return 13000 + Math.random() * 7000;
}

function isOneShotClip(name: string) {
  return ONE_SHOT_CLIPS.has(name) || Boolean(AUTO_POSE_META_BY_ID[name]?.oneShot);
}

function dispose(root: any) {
  root?.traverse((node: any) => {
    node.geometry?.dispose();
    node.skeleton?.dispose();
    for (const mat of [node.material].flat()) {
      if (!mat) continue;
      for (const item of Object.values(mat) as any[]) {
        if (item?.isTexture) { item.image?.close?.(); item.dispose(); }
      }
      mat.dispose();
    }
  });
}

// Dilate opaque RGB into transparent UV gutter texels and disable mipmap bleed
// so B1_diffuse never exhibits black seams without altering B1-AUTO.glb.
function fixDiffuseSeamBleed(tex: any, maxAnisotropy: number) {
  if (!tex?.image) return;
  try {
    const img = tex.image as HTMLImageElement | ImageBitmap | HTMLCanvasElement;
    const w = (img as any).width | 0;
    const h = (img as any).height | 0;
    if (w > 0 && h > 0 && w * h <= 4096 * 4096) {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
        const id = ctx.getImageData(0, 0, w, h);
        const d = id.data;
        const u32 = new Uint32Array(d.buffer);
        let changed = false;
        const offsets = [-1, 1, -w, w];
        // Fast single-pass 4-neighbor RGB dilation over transparent gutter pixels only.
        for (let y = 0; y < h; y++) {
          const row = y * w;
          for (let x = 0; x < w; x++) {
            const p = row + x;
            if ((u32[p] >>> 24) >= 16) continue;
            let r = 0, g = 0, b = 0, count = 0;
            for (let k = 0; k < 4; k++) {
              if (k === 0 && x === 0) continue;
              if (k === 1 && x === w - 1) continue;
              if (k === 2 && y === 0) continue;
              if (k === 3 && y === h - 1) continue;
              const n = p + offsets[k];
              if ((u32[n] >>> 24) >= 16) {
                const ni = n * 4;
                r += d[ni];
                g += d[ni + 1];
                b += d[ni + 2];
                count++;
              }
            }
            if (count > 0) {
              const pi = p * 4;
              d[pi] = (r / count) | 0;
              d[pi + 1] = (g / count) | 0;
              d[pi + 2] = (b / count) | 0;
              changed = true;
            }
          }
        }
        if (changed) {
          ctx.putImageData(id, 0, 0);
          tex.image = c;
        }
      }
    }
  } catch {
    // Keep original image safely and still disable mipmap down-bleed below.
  }
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.min(4, Math.max(1, maxAnisotropy || 1));
  tex.needsUpdate = true;
}

// Assistant gestures are presentation-only, never executable tool requests.
function gesture(text: string) {
  if (!text.startsWith('{') || text.length > 4096) return '';
  try {
    const p = JSON.parse(text);
    return typeof p.answer === 'string' && gestures.some(v => v === p.gesture) ? String(p.gesture) : '';
  } catch { return ''; }
}

export default function AutoCharacter(props: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const syncLoopRef = useRef<(() => void) | null>(null);
  const [failed, fail] = useState(false);
  const { model, size, economy, movement } = props.config;
  const orbit = useRef({ angle: 0, target: 0, pointer: -1, x: 0 });
  const resetViewRef = useRef(props.resetViewNonce);

  useEffect(() => {
    if (props.resetViewNonce !== resetViewRef.current) {
      resetViewRef.current = props.resetViewNonce;
      orbit.current.target = 0;
    }
    syncLoopRef.current?.();
  }, [
    props.hidden,
    props.config.previewNonce,
    props.config.size,
    props.seated,
    props.forcedClip,
    props.forcedTimeSec,
    props.resetViewNonce,
  ]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const abort = new AbortController();
    let disposed = false;
    let scene: any, renderer: any, mixer: any, current: any;
    let frame = 0, last = 0, started = 0, blink = 0, transition = '', until = 0;
    let previewClip = '', previewUntil = 0;
    let lastReply = latest.current.reply, wasHeld = false, wasSleeping = false, wasSeated = false;
    let impulse = 0, walkYaw = 0;
    let x = 0, y = 0, lookX = 0, lookY = 0, lastMove = 0;
    let unwatch: (() => void) | undefined;
    let redraw: (() => void) | undefined;
    let resizeObserver: ResizeObserver | undefined;
    let cleanupDpr: (() => void) | undefined;
    const dragView = orbit.current;

    const down = (e: PointerEvent) => {
      if (e.button !== 2 && e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.button === 1) { dragView.target = 0; redraw?.(); return; }
      dragView.pointer = e.pointerId;
      dragView.x = e.clientX;
      canvas.dataset.orbiting = 'true';
      canvas.setPointerCapture(e.pointerId);
    };
    const endView = (e: PointerEvent) => {
      if (dragView.pointer !== e.pointerId) return;
      dragView.pointer = -1;
      delete canvas.dataset.orbiting;
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      if (Math.abs(dragView.target) < 0.18) {
        dragView.target = 0;
        redraw?.();
      }
    };
    const noMenu = (e: Event) => e.preventDefault();
    const point = (e: PointerEvent) => {
      if (latest.current.hidden) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      x = Math.max(-1, Math.min(1, (e.clientX - rect.left) / rect.width * 2 - 1));
      y = Math.max(-1, Math.min(1, (e.clientY - rect.top) / rect.height * 2 - 1));
      if (latest.current.dragging) impulse = THREE.MathUtils.clamp(impulse + e.movementX * 0.014, -1, 1);
      lastMove = performance.now();
      if (dragView.pointer === e.pointerId) {
        if (!(e.buttons & 2)) { endView(e); return; }
        dragView.target += (e.clientX - dragView.x) * 0.018;
        if (Math.abs(dragView.target) > Math.PI * 4) {
          const turns = Math.trunc(dragView.target / (Math.PI * 2)) * Math.PI * 2;
          dragView.target -= turns;
          dragView.angle -= turns;
        }
        dragView.x = e.clientX;
        redraw?.();
      }
    };
    const clear = () => { x = y = 0; };

    const start = async () => {
      const asset = await fetch('/companions/B1-AUTO.glb', { signal: abort.signal });
      if (!asset.ok) throw Error('Built-in AUTO asset unavailable');
      const bytes = await asset.arrayBuffer();
      if (abort.signal.aborted || disposed) return;
      inspectCharacter(bytes);
      const manager = new THREE.LoadingManager();
      manager.setURLModifier((url: string) => {
        if (!url.startsWith('blob:')) throw Error('External asset blocked');
        return url;
      });
      // The embedded PNG is a blob image. WebView2's fetch-based ImageBitmapLoader
      // uses connect-src, while TextureLoader uses the existing img-src policy.
      const loader = new GLTFLoader(manager);
      loader.register((parser: any) => {
        parser.textureLoader = new THREE.TextureLoader(manager);
        return { name: 'MinisEmbeddedImage' };
      });
      const gltf = await loader.parseAsync(bytes, '');
      if (abort.signal.aborted || disposed) { dispose(gltf.scene); return; }
      const character = gltf.scene;
      scene = new THREE.Scene();
      scene.add(character);

      renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
      const applyDpr = () => {
        if (!renderer) return;
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, economy ? 1.5 : 2));
      };
      applyDpr();
      const maxAniso = renderer.capabilities?.getMaxAnisotropy?.() || 1;
      let renderedSize = latest.current.config.size;
      renderer.setSize(Math.round(renderedSize * 0.83), renderedSize, false);

      const seenTex = new Set<any>();
      scene.traverse((n: any) => {
        if (n.isSkinnedMesh) {
          n.frustumCulled = false;
        }
        for (const mat of [n.material].flat()) {
          if (mat?.map && !seenTex.has(mat.map)) {
            seenTex.add(mat.map);
            fixDiffuseSeamBleed(mat.map, maxAniso);
          }
        }
      });

      if (model === 'B1') {
        const body = scene.getObjectByProperty('isSkinnedMesh', true);
        if (!body?.material?.map?.image) throw Error('Missing B1 diffuse texture');
      }

      const box = new THREE.Box3().setFromObject(character);
      const height = box.max.y - box.min.y;
      if (!Number.isFinite(height) || height < 0.001) throw Error('Invalid model bounds');
      const center = box.getCenter(new THREE.Vector3());
      const half = height * 0.56;
      const camera = new THREE.OrthographicCamera(-half * 0.83, half * 0.83, half, -half, 0.01, height * 10);
      // Leave jump clearance above the head and keep the soles on the work area.
      camera.position.set(center.x, model === 'B1' ? box.min.y + half - height * 0.006 : center.y, center.z + height * 3);
      scene.add(new THREE.HemisphereLight(0xffffff, 0xdde5ff, 2.3));
      const light = new THREE.DirectionalLight(0xfff4ee, 1.5);
      light.position.set(1, 3, 4);
      scene.add(light);

      character.updateMatrixWorld(true);
      mixer = new THREE.AnimationMixer(scene);
      const clips = new Map<string, any>(gltf.animations.map((a: any) => [a.name, a]));
      for (const [name, clip] of buildProceduralAutoClips(character)) {
        clips.set(name, clip);
      }
      const defaultIdle = clips.has('RelaxedIdle') ? 'RelaxedIdle' : 'Idle';
      const faces: any[] = [];
      scene.traverse((n: any) => { if (n.morphTargetDictionary) faces.push(n); });
      const head = scene.getObjectByName('Head');
      const headBindLocal = head?.isBone ? head.quaternion.clone() : null;
      const headBindWorld = head?.isBone ? head.getWorldQuaternion(new THREE.Quaternion()) : null;

      // Layer bounded angular springs over keyed braid and hem motion.
      const springs: { bone: any; base: any; bindWorld: any; angle: number; speed: number; weight: number; side: number }[] = [];
      // Track leg bones for natural symmetric PickedUp knee-bend & gentle Sit sway.
      const legBones: { bone: any; base: any; bindWorld: any; kind: 'thigh' | 'shin' | 'foot'; side: number }[] = [];
      if (model === 'B1') scene.traverse((bone: any) => {
        if (!bone.isBone) return;
        if (/^(Braid(Tip)?|Hem)\.?[LR]$/.test(bone.name)) {
          springs.push({
            bone,
            base: bone.quaternion.clone(),
            bindWorld: bone.getWorldQuaternion(new THREE.Quaternion()),
            angle: 0,
            speed: 0,
            weight: bone.name.includes('Tip') ? 1 : bone.name.startsWith('Hem') ? 0.35 : 0.55,
            side: bone.name.endsWith('L') ? 1 : -1,
          });
        } else if (/^(Thigh|Shin|Foot)\.?[LR]$/.test(bone.name)) {
          legBones.push({
            bone,
            base: bone.quaternion.clone(),
            bindWorld: bone.getWorldQuaternion(new THREE.Quaternion()),
            kind: bone.name.startsWith('Thigh') ? 'thigh' : bone.name.startsWith('Shin') ? 'shin' : 'foot',
            side: bone.name.endsWith('L') ? 1 : -1,
          });
        }
      });

      const restore = new THREE.Quaternion();
      let tracked = false, previous = '', previewNonce = 0;
      let idlePose = '', idlePoseUntil = 0, idleNextAt = 0, lastIdlePose = '';
      let lastPersonality = latest.current.config.personality;
      let lastForcedKey = '';
      const thumb = document.createElement('canvas');
      thumb.width = 32;
      thumb.height = 44;
      const mask = thumb.getContext('2d', { willReadFrequently: true });
      let nextMask = 0;

      const render = (now: number, freezeArg = false) => {
        const p = latest.current;
        if (p.hidden) return;
        const isForced = Boolean(p.forcedClip && clips.has(p.forcedClip));
        const freeze = freezeArg || isForced;
        const dt = Math.min(0.08, Math.max(0.001, (now - last) / 1000));
        last = now;
        if (!started) {
          started = now;
          blink = now + 2300;
          idleNextAt = now + pickIdleDelay(p.config.personality);
        }
        if (p.config.personality !== lastPersonality) {
          lastPersonality = p.config.personality;
          idlePose = '';
          idlePoseUntil = 0;
          idleNextAt = now + pickIdleDelay(lastPersonality);
        }
        if (now - lastMove > 1500 || freeze) clear();
        const ease = freeze ? 1 : 1 - Math.exp(-10 * dt);
        const blinkEase = freeze ? 1 : 1 - Math.exp(-26 * dt);
        lookX += (x - lookX) * ease;
        lookY += (y - lookY) * ease;
        const sleep = p.mood === 'sleeping';
        const cmd = lastReply !== p.reply ? gesture(p.reply) : '';
        lastReply = p.reply;

        if (!isForced && p.config.previewNonce !== previewNonce) {
          previewNonce = p.config.previewNonce;
          const reqPreview = p.config.previewClip;
          if (Date.now() - previewNonce < 3000 && clips.has(reqPreview)) {
            previewClip = reqPreview;
            const metaDur = AUTO_POSE_META_BY_ID[reqPreview]?.durationSec;
            const clipDur = metaDur ?? clips.get(reqPreview)?.duration ?? 2;
            previewUntil = now + Math.min(6000, Math.max(1500, clipDur * 1000));
            idlePose = '';
            idlePoseUntil = 0;
          }
        }
        if (previewClip && now >= previewUntil) {
          previewClip = '';
          idleNextAt = now + pickIdleDelay(p.config.personality);
        }
        if (!isForced && ((wasHeld && !p.dragging) || (wasSleeping && !sleep) || (wasSeated && !p.seated) || cmd)) {
          transition = wasHeld ? 'Land' : wasSleeping ? 'Wake' : wasSeated ? 'Stand' : cmd;
          const trClip = clips.get(transition);
          const trMs = transition === 'Turn' && trClip?.duration
            ? Math.max(1950, trClip.duration * 1000 - 160)
            : 1950;
          until = now + trMs;
          idlePose = '';
          idlePoseUntil = 0;
        }
        wasHeld = p.dragging;
        wasSleeping = sleep;
        wasSeated = p.seated;

        const canIdleCycle = !freeze && !p.dragging && !p.seated && !sleep && !p.walking &&
          !p.speaking && !p.celebrating && p.mood === 'idle' &&
          now >= until && now >= previewUntil && !p.forcedClip &&
          (now - started >= 2100 || p.config.personality === 'reserved');

        if (!canIdleCycle) {
          if (idlePose) {
            idlePose = '';
            idlePoseUntil = 0;
          }
        } else if (idlePose && now >= idlePoseUntil) {
          idlePose = '';
          idlePoseUntil = 0;
          idleNextAt = now + pickIdleDelay(p.config.personality);
        } else if (!idlePose && now >= idleNextAt) {
          const pool = pickIdlePool(p.config.personality).filter((id) => clips.has(id));
          const choices = pool.length > 1 ? pool.filter((id) => id !== lastIdlePose) : pool;
          if (choices.length > 0) {
            const chosen = choices[Math.floor(Math.random() * choices.length)];
            idlePose = chosen;
            lastIdlePose = chosen;
            const durSec = AUTO_POSE_META_BY_ID[chosen]?.durationSec ?? clips.get(chosen)?.duration ?? 2.6;
            idlePoseUntil = now + durSec * 1000;
          } else {
            idleNextAt = now + pickIdleDelay(p.config.personality);
          }
        }

        // Prioritize forced QA showcase clip, then previewNonce, seated/mood/idle cycling.
        const requested = isForced
          ? p.forcedClip!
          : freeze
            ? (p.seated ? 'Sit' : defaultIdle)
            : p.dragging
              ? 'PickedUp'
              : (now < previewUntil && previewClip)
                ? previewClip
                : p.seated
                  ? (p.config.seat === 'crossed' ? 'CrossLegs' : 'Sit')
                  : sleep
                    ? 'Sleep'
                    : p.mood === 'listening'
                      ? 'Listen'
                      : p.speaking
                        ? 'Speak'
                        : p.celebrating
                          ? 'Celebrate'
                          : p.mood === 'working' || p.mood === 'thinking'
                            ? 'Think'
                            : now < until
                              ? transition
                              : p.walking
                                ? 'Walk'
                                : now - started < 1900 && p.config.personality !== 'reserved'
                                  ? 'Wave'
                                  : idlePose
                                    ? idlePose
                                    : defaultIdle;
        const next = clips.has(requested) ? requested : defaultIdle;
        const activeClip = clips.get(next);
        const forcedKey = isForced ? `${next}@${p.forcedTimeSec ?? 1.0}` : '';

        if (previous !== next || (isForced && forcedKey !== lastForcedKey) || (freeze && !isForced)) {
          const prevName = previous;
          previous = next;
          lastForcedKey = forcedKey;
          const fadeSec = (prevName === 'Turn' || AUTO_POSE_META_BY_ID[prevName]?.oneShot || AUTO_POSE_META_BY_ID[next]?.oneShot) ? 0.32 : 0.22;
          const action = mixer.clipAction(activeClip);
          if (freeze) mixer.stopAllAction();
          else current?.fadeOut(fadeSec);
          if (isForced) {
            action.setLoop(THREE.LoopOnce, 1);
            action.clampWhenFinished = true;
            current = action.reset().play();
            current.paused = true;
            const dur = activeClip?.duration ?? 1;
            current.time = Math.max(0, Math.min(dur, p.forcedTimeSec ?? 1.0));
          } else {
            if (isOneShotClip(next)) {
              action.setLoop(THREE.LoopOnce, 1);
              // Keep Turn from staying frozen 180deg backwards when it finishes.
              action.clampWhenFinished = next !== 'Turn';
            } else {
              action.setLoop(THREE.LoopRepeat, Infinity);
              action.clampWhenFinished = false;
            }
            current = action.reset().play();
            current.paused = false;
            current.setEffectiveTimeScale(next === 'Walk' ? 1.6 : next === 'Run' ? 2 : 1);
            if (!freeze && started !== now) current.fadeIn(fadeSec);
          }
        }

        if (tracked) head.quaternion.copy(restore);
        for (const joint of springs) joint.bone.quaternion.copy(joint.base);
        for (const leg of legBones) leg.bone.quaternion.copy(leg.base);

        mixer.update(freeze ? 0 : dt);

        // Save fresh keyed pose before applying character-space secondary offsets.
        for (const leg of legBones) {
          leg.base.copy(leg.bone.quaternion);
          if (freeze) continue;
          if (next === 'PickedUp') {
            const phase = now * 0.0046 + (leg.side > 0 ? 0 : Math.PI * 0.45);
            const sway = Math.sin(phase);
            if (leg.kind === 'thigh') {
              // Negative character-space X lifts thigh forward (+Z) symmetrically with soft sway.
              applyCharSpaceBoneDelta(leg.bone, leg.bindWorld, -0.26 - 0.06 * sway, 0, -impulse * 0.10);
            } else if (leg.kind === 'shin') {
              // Positive character-space X bends knee backward (-Z) naturally against gravity.
              applyCharSpaceBoneDelta(leg.bone, leg.bindWorld, 0.52 + 0.14 * Math.sin(phase - 0.55), 0, 0);
            } else if (leg.kind === 'foot') {
              applyCharSpaceBoneDelta(leg.bone, leg.bindWorld, 0.18 + 0.05 * sway, 0, 0);
            }
          } else if (next === 'Sit' && leg.kind === 'shin') {
            applyCharSpaceBoneDelta(leg.bone, leg.bindWorld, 0.055 * Math.sin(now * 0.0024 + (leg.side > 0 ? 0 : Math.PI)), 0, 0);
          }
        }

        const moving = next === 'Walk' || next === 'Run';
        for (const j of springs) {
          j.base.copy(j.bone.quaternion);
          const target = j.weight * (0.06 * lookX - 0.14 * impulse + (moving ? 0.065 * Math.sin(now * 0.006) * j.side : 0));
          const steps = Math.ceil(dt * 90);
          for (let i = 0; i < steps; i++) {
            j.speed += (95 * (target - j.angle) - 15 * j.speed) * dt / steps;
            j.angle = THREE.MathUtils.clamp(j.angle + j.speed * dt / steps, -0.18, 0.18);
          }
          if (freeze) j.speed = j.angle = 0;
          else if (j.angle !== 0) applyCharSpaceBoneDelta(j.bone, j.bindWorld, 0, 0, j.angle);
        }
        impulse *= Math.exp(-7 * dt);

        if (head?.isBone && headBindWorld) {
          tracked = true;
          restore.copy(head.quaternion);
          if (next === 'Listen' && headBindLocal) {
            // Keep Listen head upright with a gentle attentive nod instead of baked sideways tilt.
            head.quaternion.copy(headBindLocal);
            const nod = freeze ? 0.04 : 0.055 * Math.sin(now * 0.0024) + 0.07 * lookY;
            applyCharSpaceBoneDelta(head, headBindWorld, nod, freeze ? 0 : 0.12 * lookX, 0);
          } else if (!freeze) {
            applyCharSpaceBoneDelta(head, headBindWorld, 0.07 * lookY, 0.12 * lookX, 0);
          }
        }

        if (now > blink + 160) blink = now + 2200 + Math.random() * 3000;
        const lid = freeze || sleep ? 0 : Math.max(0, 1 - Math.abs(now - blink - 80) / 80);
        const faceGesture = now < until && !clips.has(transition) && !freeze ? transition : '';
        const activePoseMeta = AUTO_POSE_META_BY_ID[next];
        const expression = isForced
          ? (activePoseMeta?.expression || (next === 'Sleep' ? 'Sleep' : next === 'Listen' ? 'Listening' : next === 'Think' ? 'Thinking' : 'Calm'))
          : sleep
            ? 'Sleep'
            : p.celebrating
              ? 'Delighted'
              : p.mood === 'happy'
                ? 'Happy'
                : p.mood === 'error'
                  ? 'Worried'
                  : (next !== defaultIdle && activePoseMeta?.expression)
                    ? activePoseMeta.expression
                    : next === 'Listen'
                      ? 'Listening'
                      : next === 'Think'
                        ? 'Thinking'
                        : p.mood === 'waiting'
                          ? 'Curious'
                          : faceGesture || 'Calm';
        const exprTarget = sleep ? 1 : (isForced ? 0.84 : 0.76 * (1 - lid * 0.65));
        const weights: Record<string, number> = { [expression]: exprTarget };
        if (next === 'SleepyYawn') {
          const clipDur = Math.max(0.001, activeClip?.duration || 3.2);
          const curT = isForced ? Math.max(0, Math.min(clipDur, p.forcedTimeSec ?? 1.0)) : (current?.time || 0);
          const yawnT = Math.max(0, Math.min(1, (curT / clipDur - 0.18) / 0.56));
          const yawnOpen = Math.sin(yawnT * Math.PI);
          weights.O = Math.max(weights.O || 0, yawnOpen * 0.78);
        }
        for (const side of ['.L', '.R']) {
          weights[(lookX > 0 ? 'LookLeft' : 'LookRight') + side] = sleep || isForced ? 0 : Math.abs(lookX) * (1 - lid);
          weights[(lookY > 0 ? 'LookDown' : 'LookUp') + side] = sleep || isForced ? 0 : Math.abs(lookY) * (1 - lid);
        }
        if (p.speaking && !freeze) {
          const level = p.mouthLevel.current;
          if (level !== null) weights.A = Math.max(0, Math.min(1, level)) * 0.90;
          else if (/^[AIUEO]$/.test(p.viseme)) weights[p.viseme] = 0.82;
        }

        for (const f of faces) {
          const dict = f.morphTargetDictionary as Record<string, number>;
          const inf = f.morphTargetInfluences as number[];
          let bakedLid = 0;
          for (const [key, index] of Object.entries(dict)) {
            if (key.startsWith('Blink')) continue;
            const i = Number(index);
            const targetVal = weights[key] || 0;
            inf[i] += (targetVal - inf[i]) * ease;
            const lidWeight = EXPRESSION_LID_WEIGHT[key];
            if (lidWeight) bakedLid += inf[i] * lidWeight;
          }
          // Clamp Blink.L / Blink.R against active baked expression lids so sum never exceeds 1.0.
          const maxBlink = Math.max(0, 1 - bakedLid);
          const blinkTarget = sleep || isForced ? 0 : Math.min(lid, maxBlink);
          for (const side of ['.L', '.R']) {
            const idx = dict['Blink' + side];
            if (idx === undefined) continue;
            const nextVal = inf[idx] + (blinkTarget - inf[idx]) * blinkEase;
            inf[idx] = Math.max(0, Math.min(maxBlink, nextVal));
          }
        }

        if (renderedSize !== p.config.size) {
          renderedSize = p.config.size;
          renderer.setSize(Math.round(renderedSize * 0.83), renderedSize, false);
          nextMask = 0;
        }

        // Smoothly turn character facing yaw toward horizontal walk direction.
        const targetYaw = isForced ? 0 : (moving && p.walkDir ? p.walkDir * 0.92 : 0);
        walkYaw += (targetYaw - walkYaw) * (freeze ? 1 : 1 - Math.exp(-7 * dt));
        character.rotation.y = walkYaw;

        // Orbit the camera around the model without rotating the rig lights or anchor.
        if (isForced) {
          dragView.angle = 0;
          dragView.target = 0;
        } else {
          dragView.angle += (dragView.target - dragView.angle) * (freeze ? 1 : 1 - Math.exp(-13 * dt));
        }
        const radius = height * 3;
        camera.position.x = center.x + radius * Math.sin(dragView.angle);
        camera.position.z = center.z + radius * Math.cos(dragView.angle);
        camera.lookAt(center.x, camera.position.y, center.z);
        renderer.render(scene, camera);

        if (mask && (freeze || now >= nextMask)) {
          updateMask(canvas, mask);
          nextMask = now + 145;
        }
      };

      const tick = (now: number) => {
        if (latest.current.hidden) {
          frame = 0;
          return;
        }
        if (latest.current.forcedClip && clips.has(latest.current.forcedClip)) {
          render(now, true);
          frame = 0;
          return;
        }
        const previewActive = now < previewUntil && Boolean(previewClip);
        if (previewActive || now - last >= (economy || (!latest.current.speaking && !latest.current.dragging) ? 32 : 15)) {
          render(now);
        }
        frame = motionFrame(tick);
      };

      let manualOnly = false, visible = true;
      const updatePlayback = () => {
        cancelMotion(frame);
        frame = 0;
        if (disposed || !visible || latest.current.hidden) {
          clear();
          return;
        }
        last = performance.now();
        const hasForced = Boolean(latest.current.forcedClip && clips.has(latest.current.forcedClip));
        if (hasForced || (manualOnly && last >= previewUntil)) {
          render(last, true);
        } else {
          frame = motionFrame(tick);
        }
      };
      redraw = () => {
        if (disposed || !visible || latest.current.hidden) return;
        const hasForced = Boolean(latest.current.forcedClip && clips.has(latest.current.forcedClip));
        if (manualOnly || hasForced) render(performance.now(), true);
      };
      syncLoopRef.current = updatePlayback;

      let dprMedia: MediaQueryList | undefined;
      const onDprChange = () => {
        applyDpr();
        nextMask = 0;
        if (renderer) renderer.setSize(Math.round(renderedSize * 0.83), renderedSize, false);
        redraw?.();
        watchDpr();
      };
      const watchDpr = () => {
        dprMedia?.removeEventListener?.('change', onDprChange);
        if (typeof window.matchMedia !== 'function') return;
        dprMedia = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        dprMedia.addEventListener?.('change', onDprChange);
      };
      watchDpr();
      cleanupDpr = () => {
        dprMedia?.removeEventListener?.('change', onDprChange);
        dprMedia = undefined;
      };

      resizeObserver = new ResizeObserver(() => { redraw?.(); });
      resizeObserver.observe(canvas);
      canvas.addEventListener('pointerdown', down);
      canvas.addEventListener('pointerup', endView);
      canvas.addEventListener('pointercancel', endView);
      canvas.addEventListener('lostpointercapture', endView);
      canvas.addEventListener('contextmenu', noMenu);
      window.addEventListener('pointermove', point, { passive: true });
      document.addEventListener('pointerleave', clear);
      unwatch = watchMotion(canvas, (isVisible, reduced) => {
        visible = isVisible;
        manualOnly = reduced || !movement;
        updatePlayback();
      });
    };

    void start().catch(() => { if (!abort.signal.aborted && !disposed) fail(true); });
    return () => {
      disposed = true;
      syncLoopRef.current = null;
      abort.abort();
      unwatch?.();
      resizeObserver?.disconnect();
      cleanupDpr?.();
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointerup', endView);
      canvas.removeEventListener('pointercancel', endView);
      canvas.removeEventListener('lostpointercapture', endView);
      canvas.removeEventListener('contextmenu', noMenu);
      dragView.pointer = -1;
      delete canvas.dataset.orbiting;
      cancelMotion(frame);
      window.removeEventListener('pointermove', point);
      document.removeEventListener('pointerleave', clear);
      mixer?.stopAllAction();
      dispose(scene);
      try { renderer?.forceContextLoss?.(); } catch {}
      renderer?.dispose();
    };
  }, [model, economy, movement, failed]);

  if (failed) return <div role="alert" style={{ textAlign: 'center' }}>
    {props.fallback}
    <button type="button" className="pet-macro-btn" onClick={() => fail(false)}>Retry AUTO 3D</button>
  </div>;
  return <canvas title="Left drag: move · Right drag: rotate · Wheel: resize · Middle click: reset view" aria-label="AUTO" ref={ref} style={{ height: size, width: Math.round(size * 0.83), touchAction: 'none' }} />;
}
