import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  AUTO_EXTRA_POSES,
  AUTO_POSE_CATALOG,
  applyCharSpaceBoneDelta,
  buildProceduralAutoClips,
  clampJointAngles,
} from '../src/lib/autoPoses';
import { ALL_CHARACTER_CLIPS, CHARACTER_CLIPS } from '../src/components/CharacterStudio';

interface GlbNodeDef {
  name?: string;
  children?: number[];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
}

interface GlbDoc {
  scenes?: Array<{ nodes?: number[] }>;
  scene?: number;
  nodes: GlbNodeDef[];
  skins?: Array<{ joints: number[] }>;
  animations?: Array<{ name: string }>;
}

function loadRealAutoRig(sanitizeNames = false): { doc: GlbDoc; root: InstanceType<typeof THREE.Group>; nodesByName: Map<string, InstanceType<typeof THREE.Object3D>> } {
  const glbPath = path.resolve(process.cwd(), 'public/companions/B1-AUTO.glb');
  const buf = fs.readFileSync(glbPath);
  expect(buf.readUInt32LE(0)).toBe(0x46546c67); // 'glTF'
  expect(buf.readUInt32LE(4)).toBe(2);
  expect(buf.readUInt32LE(16)).toBe(0x4e4f534a); // 'JSON'

  const jsonLen = buf.readUInt32LE(12);
  const doc = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8')) as GlbDoc;

  const jointIndices = new Set<number>(doc.skins?.flatMap((s) => s.joints) ?? []);
  const nodes = doc.nodes.map((def, idx) => {
    const obj = jointIndices.has(idx) ? new THREE.Bone() : new THREE.Group();
    if (def.name) obj.name = sanitizeNames ? THREE.PropertyBinding.sanitizeNodeName(def.name) : def.name;
    if (def.translation) obj.position.set(def.translation[0], def.translation[1], def.translation[2]);
    if (def.rotation) obj.quaternion.set(def.rotation[0], def.rotation[1], def.rotation[2], def.rotation[3]);
    if (def.scale) obj.scale.set(def.scale[0], def.scale[1], def.scale[2]);
    return obj;
  });

  doc.nodes.forEach((def, idx) => {
    for (const childIdx of def.children ?? []) {
      nodes[idx].add(nodes[childIdx]);
    }
  });

  const root = new THREE.Group();
  root.name = 'GLBSceneRoot';
  const sceneIdx = doc.scene ?? 0;
  for (const nodeIdx of doc.scenes?.[sceneIdx]?.nodes ?? []) {
    root.add(nodes[nodeIdx]);
  }
  root.updateMatrixWorld(true);

  const nodesByName = new Map<string, InstanceType<typeof THREE.Object3D>>();
  root.traverse((obj: InstanceType<typeof THREE.Object3D>) => {
    if (obj.name && !nodesByName.has(obj.name)) nodesByName.set(obj.name, obj);
  });

  return { doc, root, nodesByName };
}

function quatAngleFromIdentity(q: InstanceType<typeof THREE.Quaternion>): number {
  const n = q.clone().normalize();
  return 2 * Math.acos(Math.min(1, Math.abs(n.w)));
}

function quatAngularDistance(a: InstanceType<typeof THREE.Quaternion>, b: InstanceType<typeof THREE.Quaternion>): number {
  const dot = Math.min(1, Math.abs(a.clone().normalize().dot(b.clone().normalize())));
  return 2 * Math.acos(dot);
}

describe('AUTO procedural poses on real B1-AUTO.glb hierarchy', () => {
  it('builds all 16 clips cleanly with finite values and unit quaternions', () => {
    const { doc, root } = loadRealAutoRig();
    expect(doc.nodes.length).toBe(60);
    expect(doc.skins?.[0]?.joints.length).toBe(58);

    const clips = buildProceduralAutoClips(root);
    expect(clips.size).toBe(16);
    expect(AUTO_EXTRA_POSES.length).toBe(16);

    for (const meta of AUTO_POSE_CATALOG) {
      const clip = clips.get(meta.id);
      expect(clip, `missing clip ${meta.id}`).toBeDefined();
      expect(clip!.duration).toBeCloseTo(meta.durationSec, 6);
      expect(clip!.tracks.length).toBeGreaterThan(0);

      let hasRootPos = false;
      let hasRootQuat = false;
      for (const track of clip!.tracks) {
        if (track.name === 'Root.position') hasRootPos = true;
        if (track.name === 'Root.quaternion') hasRootQuat = true;

        expect(track.times.length).toBeGreaterThan(1);
        for (let i = 0; i < track.times.length; i++) {
          expect(Number.isFinite(track.times[i]), `${meta.id}:${track.name} time[${i}]`).toBe(true);
        }
        for (let i = 0; i < track.values.length; i++) {
          expect(Number.isFinite(track.values[i]), `${meta.id}:${track.name} value[${i}]`).toBe(true);
        }
        if (track.name.endsWith('.quaternion')) {
          expect(track.values.length % 4).toBe(0);
          for (let i = 0; i < track.values.length; i += 4) {
            const x = track.values[i];
            const y = track.values[i + 1];
            const z = track.values[i + 2];
            const w = track.values[i + 3];
            const len = Math.hypot(x, y, z, w);
            expect(Math.abs(len - 1), `${meta.id}:${track.name} frame ${i / 4} len=${len}`).toBeLessThan(1e-3);
          }
        }
      }
      expect(hasRootPos, `${meta.id} missing Root.position`).toBe(true);
      expect(hasRootQuat, `${meta.id} missing Root.quaternion`).toBe(true);
    }
  });

  it('ends every one-shot clip upright facing forward (including VictorySpin at 0 mod 2π)', () => {
    const { root } = loadRealAutoRig();
    const clips = buildProceduralAutoClips(root);
    const up = new THREE.Vector3(0, 1, 0);
    const fwd = new THREE.Vector3(0, 0, 1);

    const oneShots = AUTO_POSE_CATALOG.filter((m) => m.oneShot);
    expect(oneShots.length).toBe(14);

    for (const meta of oneShots) {
      const clip = clips.get(meta.id)!;
      const rootQuatTrack = clip.tracks.find((t: { name: string }) => t.name === 'Root.quaternion')!;
      expect(rootQuatTrack).toBeDefined();

      const last = rootQuatTrack.values.length - 4;
      const endQ = new THREE.Quaternion(
        rootQuatTrack.values[last],
        rootQuatTrack.values[last + 1],
        rootQuatTrack.values[last + 2],
        rootQuatTrack.values[last + 3],
      ).normalize();

      const angle = quatAngleFromIdentity(endQ);
      expect(angle, `${meta.id} end Root angle=${angle}`).toBeLessThan(1e-3);

      const endUp = up.clone().applyQuaternion(endQ);
      const endFwd = fwd.clone().applyQuaternion(endQ);
      expect(endUp.distanceTo(up), `${meta.id} end up vector`).toBeLessThan(1e-3);
      expect(endFwd.distanceTo(fwd), `${meta.id} end forward vector`).toBeLessThan(1e-3);

      if (meta.id === 'VictorySpin') {
        let maxAngleFromStart = 0;
        let sawPosY = false;
        let sawNegY = false;
        for (let i = 0; i < rootQuatTrack.values.length; i += 4) {
          const q = new THREE.Quaternion(
            rootQuatTrack.values[i],
            rootQuatTrack.values[i + 1],
            rootQuatTrack.values[i + 2],
            rootQuatTrack.values[i + 3],
          ).normalize();
          maxAngleFromStart = Math.max(maxAngleFromStart, quatAngleFromIdentity(q));
          // With quaternion hemisphere continuity from q.w >= 0 at start, q.y * q.w
          // flips sign once yaw crosses π (sin(yaw/2)*cos(yaw/2) = 0.5*sin(yaw)).
          const halfYawProd = q.y * q.w;
          if (halfYawProd > 0.25) sawPosY = true;
          if (halfYawProd < -0.25) sawNegY = true;
        }
        // 53 discrete 24fps keyframes straddle p=0.5 (2.93 rad at frames 26 & 27).
        expect(maxAngleFromStart).toBeGreaterThan(Math.PI * 0.9);
        expect(sawPosY && sawNegY, 'VictorySpin must sweep continuously through a full 360° yaw').toBe(true);
      }
    }
  });

  it('applyCharSpaceBoneDelta matches exact R_char * Q_bind_world on flipped bones', () => {
    const flippedBones = ['Thigh.L', 'Braid.L', 'Hem.L'] as const;
    const testAngles: Array<[number, number, number]> = [
      [0.35, -0.22, 0.18],
      [-0.45, 0.15, -0.28],
      [0.2, 0.0, -0.35],
    ];

    for (const boneName of flippedBones) {
      for (const [pitchX, yawY, rollZ] of testAngles) {
        const { root, nodesByName } = loadRealAutoRig();
        const bone = nodesByName.get(boneName)!;
        expect(bone, `missing bone ${boneName}`).toBeDefined();

        const bindLocalQuat = bone.quaternion.clone();
        const bindWorldQuat = new THREE.Quaternion();
        bone.getWorldQuaternion(bindWorldQuat);

        const rChar = new THREE.Quaternion().setFromEuler(new THREE.Euler(pitchX, yawY, rollZ, 'YXZ'));
        const expectedWorldQuat = rChar.clone().multiply(bindWorldQuat).normalize();

        // Non-mutating outQuat check first (exact component equality avoids acos float64 noise floor ~3e-8).
        const outQuat = new THREE.Quaternion();
        applyCharSpaceBoneDelta(bone, bindWorldQuat, pitchX, yawY, rollZ, outQuat);
        expect(bone.quaternion.x).toBe(bindLocalQuat.x);
        expect(bone.quaternion.y).toBe(bindLocalQuat.y);
        expect(bone.quaternion.z).toBe(bindLocalQuat.z);
        expect(bone.quaternion.w).toBe(bindLocalQuat.w);

        // Apply returned local quaternion and verify resulting world quaternion.
        bone.quaternion.copy(outQuat);
        root.updateMatrixWorld(true);
        const actualWorldQuat = new THREE.Quaternion();
        bone.getWorldQuaternion(actualWorldQuat);
        expect(quatAngularDistance(actualWorldQuat, expectedWorldQuat), `${boneName} [${pitchX},${yawY},${rollZ}]`).toBeLessThan(1e-5);

        // In-place application must match identical target.
        bone.quaternion.copy(bindLocalQuat);
        applyCharSpaceBoneDelta(bone, bindWorldQuat, pitchX, yawY, rollZ);
        root.updateMatrixWorld(true);
        bone.getWorldQuaternion(actualWorldQuat);
        expect(quatAngularDistance(actualWorldQuat, expectedWorldQuat), `${boneName} in-place`).toBeLessThan(1e-5);
      }
    }
  });

  it('clampJointAngles clamps out-of-bounds angles and sanitizes non-finite inputs', () => {
    expect(clampJointAngles('Head', [2.0, -2.0, 1.5])).toEqual([0.35, -0.48, 0.26]);
    expect(clampJointAngles('Head', [-2.0, 2.0, -1.5])).toEqual([-0.35, 0.48, -0.26]);

    expect(clampJointAngles('Shin.L', [-0.7, 0.9, -0.5])).toEqual([0, 0.12, -0.08]);
    expect(clampJointAngles('Shin.R', [3.2, -0.9, 0.5])).toEqual([1.85, -0.12, 0.08]);

    expect(clampJointAngles('Root', [0.8, 1.2, -0.6])).toEqual([0, 1.2, 0]);
    expect(clampJointAngles('Root', [-0.4, -1.0, 0.9])).toEqual([0, -1.0, 0]);

    expect(clampJointAngles('Head', [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])).toEqual([0, 0, 0]);
  });

  it('keeps all 23 CHARACTER_CLIPS intact and exports 39 ALL_CHARACTER_CLIPS', () => {
    const { doc } = loadRealAutoRig();
    const glbClips = new Set((doc.animations ?? []).map((a) => a.name));

    expect(CHARACTER_CLIPS.length).toBe(23);
    expect(glbClips.size).toBe(23);
    for (const clip of CHARACTER_CLIPS) {
      expect(glbClips.has(clip), `CHARACTER_CLIPS entry missing from GLB: ${clip}`).toBe(true);
    }

    expect(ALL_CHARACTER_CLIPS.length).toBe(39);
    expect(ALL_CHARACTER_CLIPS.slice(0, 16)).toEqual([...AUTO_EXTRA_POSES]);
    expect(ALL_CHARACTER_CLIPS.slice(16)).toEqual([...CHARACTER_CLIPS]);
  });

  it('binds all procedural tracks and poses arms out of T-pose when GLTFLoader sanitizes dotted bone names', () => {
    const { root, nodesByName } = loadRealAutoRig(true);
    expect(nodesByName.has('ArmL')).toBe(true);
    expect(nodesByName.has('HandR')).toBe(true);
    expect(nodesByName.has('Arm.L')).toBe(false);

    const clips = buildProceduralAutoClips(root);
    expect(clips.size).toBe(16);

    for (const meta of AUTO_POSE_CATALOG) {
      const clip = clips.get(meta.id);
      expect(clip, `missing sanitized clip ${meta.id}`).toBeDefined();
      expect(clip!.tracks.length, `${meta.id} track count`).toBe(59);

      for (const track of clip!.tracks) {
        if (track.name.endsWith('.quaternion')) {
          const targetName = track.name.slice(0, -'.quaternion'.length);
          expect(nodesByName.has(targetName), `${meta.id}: unmatched track target ${targetName}`).toBe(true);
        }
      }
    }

    const worldPos = (name: string) => nodesByName.get(name)!.getWorldPosition(new THREE.Vector3());
    root.updateMatrixWorld(true);
    const bindHandL = worldPos('HandL');
    const bindHandR = worldPos('HandR');

    const posesToSample = ['RelaxedIdle', 'PeaceSign', 'HandsOnHips', 'Salute', 'Bow', 'CatPaws'] as const;
    for (const poseName of posesToSample) {
      const rig = loadRealAutoRig(true);
      const rigClips = buildProceduralAutoClips(rig.root);
      const clip = rigClips.get(poseName)!;
      const mixer = new THREE.AnimationMixer(rig.root);
      const action = mixer.clipAction(clip);
      action.play();
      mixer.setTime(clip.duration * 0.5);
      rig.root.updateMatrixWorld(true);

      const getPos = (name: string) => rig.nodesByName.get(name)!.getWorldPosition(new THREE.Vector3());
      const handL = getPos('HandL');
      const handR = getPos('HandR');
      const armL = getPos('ArmL');
      const armR = getPos('ArmR');
      const hips = getPos('Hips');

      expect(handL.distanceTo(bindHandL), `${poseName} HandL moved from T-pose`).toBeGreaterThan(0.12);
      expect(handR.distanceTo(bindHandR), `${poseName} HandR moved from T-pose`).toBeGreaterThan(0.12);

      if (poseName === 'RelaxedIdle') {
        expect(handL.y, 'RelaxedIdle HandL below ArmL').toBeLessThan(armL.y - 0.15);
        expect(handR.y, 'RelaxedIdle HandR below ArmR').toBeLessThan(armR.y - 0.15);
      }
      if (poseName === 'PeaceSign' || poseName === 'Salute') {
        expect(handR.y, `${poseName} HandR above HandL`).toBeGreaterThan(handL.y + 0.12);
      }
      if (poseName === 'CatPaws') {
        expect(handL.z, 'CatPaws HandL forward of Hips').toBeGreaterThan(hips.z + 0.08);
        expect(handR.z, 'CatPaws HandR forward of Hips').toBeGreaterThan(hips.z + 0.08);
      }

      mixer.stopAllAction();
      mixer.uncacheRoot(rig.root);
    }

    expect(clampJointAngles('ShinL', [-0.7, 0.9, -0.5])).toEqual([0, 0.12, -0.08]);
    expect(clampJointAngles('ArmR', [-3, 3, -3])).toEqual([-2.35, 1.55, -1.65]);
  });
});
