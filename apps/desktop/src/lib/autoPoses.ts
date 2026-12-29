import * as THREE from 'three';

export const AUTO_EXTRA_POSES = [
  'RelaxedIdle',
  'PeaceSign',
  'HandsOnHips',
  'Salute',
  'Bow',
  'HeartCheer',
  'CatPaws',
  'ShyFidget',
  'DeepThink',
  'LookAround',
  'CozyStretch',
  'HappyBounce',
  'VictorySpin',
  'DanceSway',
  'GreetingWave',
  'SleepyYawn',
] as const;

export type AutoExtraPoseName = (typeof AUTO_EXTRA_POSES)[number];

export interface AutoPoseMeta {
  id: AutoExtraPoseName;
  label: string;
  expression: string;
  oneShot: boolean;
  durationSec: number;
  category: 'calm' | 'playful' | 'cute' | 'action';
}

export const AUTO_POSE_CATALOG: readonly AutoPoseMeta[] = [
  { id: 'RelaxedIdle', label: 'Relaxed Idle', expression: 'Calm', oneShot: false, durationSec: 4.2, category: 'calm' },
  { id: 'PeaceSign', label: 'Peace Sign', expression: 'Delighted', oneShot: true, durationSec: 2.6, category: 'cute' },
  { id: 'HandsOnHips', label: 'Hands on Hips', expression: 'Determined', oneShot: true, durationSec: 3.0, category: 'action' },
  { id: 'Salute', label: 'Salute', expression: 'Determined', oneShot: true, durationSec: 2.4, category: 'action' },
  { id: 'Bow', label: 'Bow', expression: 'Calm', oneShot: true, durationSec: 2.6, category: 'calm' },
  { id: 'HeartCheer', label: 'Heart Cheer', expression: 'Delighted', oneShot: true, durationSec: 2.6, category: 'cute' },
  { id: 'CatPaws', label: 'Cat Paws', expression: 'Happy', oneShot: true, durationSec: 2.8, category: 'cute' },
  { id: 'ShyFidget', label: 'Shy Fidget', expression: 'Shy', oneShot: true, durationSec: 3.0, category: 'cute' },
  { id: 'DeepThink', label: 'Deep Think', expression: 'Thinking', oneShot: true, durationSec: 3.2, category: 'calm' },
  { id: 'LookAround', label: 'Look Around', expression: 'Curious', oneShot: true, durationSec: 3.2, category: 'calm' },
  { id: 'CozyStretch', label: 'Cozy Stretch', expression: 'Relaxed', oneShot: true, durationSec: 3.2, category: 'calm' },
  { id: 'HappyBounce', label: 'Happy Bounce', expression: 'Delighted', oneShot: true, durationSec: 2.2, category: 'playful' },
  { id: 'VictorySpin', label: 'Victory Spin', expression: 'Delighted', oneShot: true, durationSec: 2.2, category: 'action' },
  { id: 'DanceSway', label: 'Dance Sway', expression: 'Happy', oneShot: false, durationSec: 3.2, category: 'playful' },
  { id: 'GreetingWave', label: 'Greeting Wave', expression: 'Happy', oneShot: true, durationSec: 2.4, category: 'playful' },
  { id: 'SleepyYawn', label: 'Sleepy Yawn', expression: 'Relaxed', oneShot: true, durationSec: 3.2, category: 'calm' },
] as const;

export const AUTO_POSE_META_BY_ID: Record<string, AutoPoseMeta> = Object.fromEntries(
  AUTO_POSE_CATALOG.map((meta) => [meta.id, meta]),
);

export const AUTO_CALM_IDLE_POOL: readonly AutoExtraPoseName[] = [
  'LookAround',
  'CozyStretch',
  'DeepThink',
  'HandsOnHips',
  'SleepyYawn',
  'GreetingWave',
  'Bow',
];

export const AUTO_PLAYFUL_IDLE_POOL: readonly AutoExtraPoseName[] = [
  'PeaceSign',
  'CatPaws',
  'HeartCheer',
  'HappyBounce',
  'VictorySpin',
  'Salute',
  'GreetingWave',
  'ShyFidget',
  'LookAround',
  'DanceSway',
];

export const AUTO_RESERVED_IDLE_POOL: readonly AutoExtraPoseName[] = [
  'LookAround',
  'DeepThink',
  'CozyStretch',
  'ShyFidget',
  'Bow',
];

type Vec3Tuple = [number, number, number];
type JointLimits = readonly [
  readonly [number, number],
  readonly [number, number],
  readonly [number, number],
];

const TAU = Math.PI * 2;
const FPS = 24;

const JOINT_LIMITS: Record<string, JointLimits> = {
  Root: [[0, 0], [-TAU, TAU], [0, 0]],
  Hips: [[-0.35, 0.45], [-0.45, 0.45], [-0.22, 0.22]],
  Spine: [[-0.22, 0.45], [-0.26, 0.26], [-0.16, 0.16]],
  Chest: [[-0.22, 0.45], [-0.26, 0.26], [-0.16, 0.16]],
  Neck: [[-0.25, 0.28], [-0.32, 0.32], [-0.18, 0.18]],
  Head: [[-0.35, 0.35], [-0.48, 0.48], [-0.26, 0.26]],
  Shoulder: [[-0.35, 0.35], [-0.35, 0.35], [-0.35, 0.35]],
  Arm: [[-2.35, 1.35], [-1.55, 1.55], [-1.65, 1.65]],
  Forearm: [[-2.25, 2.25], [-2.25, 2.25], [-2.25, 2.25]],
  Hand: [[-1.15, 1.15], [-1.15, 1.15], [-1.35, 1.35]],
  Thigh: [[-1.75, 0.65], [-0.55, 0.55], [-0.45, 0.45]],
  Shin: [[0, 1.85], [-0.12, 0.12], [-0.08, 0.08]],
  Foot: [[-0.75, 0.85], [-0.32, 0.32], [-0.22, 0.22]],
  Toes: [[-0.55, 0.65], [-0.12, 0.12], [-0.12, 0.12]],
  Braid: [[-0.35, 0.35], [-0.28, 0.28], [-0.32, 0.32]],
  BraidTip: [[-0.35, 0.35], [-0.28, 0.28], [-0.32, 0.32]],
  Hem: [[-0.65, 0.35], [-0.25, 0.25], [-0.30, 0.30]],
  Digit: [[-0.45, 0.45], [-0.45, 0.45], [-1.55, 1.55]],
};

function sanitize(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

function clamp(v: number, min: number, max: number): number {
  const n = sanitize(v);
  return n < min ? min : n > max ? max : n;
}

function boneFamily(boneName: string): string {
  const base = boneName.replace(/\.?[LR]$/, '');
  if (/^(Thumb|Index|Middle|Ring|Little)[1-3]$/.test(base)) return 'Digit';
  return base;
}

export function clampJointAngles(
  boneName: string,
  angles: [number, number, number],
): [number, number, number] {
  const limits = JOINT_LIMITS[boneFamily(boneName)];
  if (!limits) {
    return [clamp(angles[0], -Math.PI, Math.PI), clamp(angles[1], -Math.PI, Math.PI), clamp(angles[2], -Math.PI, Math.PI)];
  }
  return [
    clamp(angles[0], limits[0][0], limits[0][1]),
    clamp(angles[1], limits[1][0], limits[1][1]),
    clamp(angles[2], limits[2][0], limits[2][1]),
  ];
}

// Reusable scratch objects to keep per-frame character-space deltas allocation-free.
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _rChar = new THREE.Quaternion();
const _invBindW = new THREE.Quaternion();
const _deltaLocal = new THREE.Quaternion();

/**
 * Applies a character-space Euler delta (glTF Y-up, +Z forward, +X left, -X right)
 * onto a bone whose current quaternion is expressed in its parent's local frame:
 *   q_local_delta = bindWorldQuat^-1 * R_char * bindWorldQuat
 *   out = normalize(bone.quaternion * q_local_delta)
 * If outQuat is omitted, bone.quaternion is updated in place.
 */
type ThreeObject3D = InstanceType<typeof THREE.Object3D>;
type ThreeQuaternion = InstanceType<typeof THREE.Quaternion>;
type ThreeVector3 = InstanceType<typeof THREE.Vector3>;
type ThreeKeyframeTrack = InstanceType<typeof THREE.KeyframeTrack>;
type ThreeAnimationClip = InstanceType<typeof THREE.AnimationClip>;

export function applyCharSpaceBoneDelta(
  bone: ThreeObject3D,
  bindWorldQuat: ThreeQuaternion,
  pitchX: number,
  yawY: number,
  rollZ: number,
  outQuat?: ThreeQuaternion,
): ThreeQuaternion {
  _euler.set(sanitize(pitchX), sanitize(yawY), sanitize(rollZ), 'YXZ');
  _rChar.setFromEuler(_euler);
  _invBindW.copy(bindWorldQuat).invert();
  _deltaLocal.copy(_invBindW).multiply(_rChar).multiply(bindWorldQuat);
  const target = outQuat ?? bone.quaternion;
  return target.copy(bone.quaternion).multiply(_deltaLocal).normalize();
}

const DIGITS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'] as const;
type DigitName = (typeof DIGITS)[number];
type Side = 'L' | 'R';

const FINGER_BONES: readonly string[] = (() => {
  const out: string[] = [];
  for (const s of ['L', 'R'] as const) {
    for (const d of DIGITS) {
      for (let i = 1; i <= 3; i++) out.push(`${d}${i}.${s}`);
    }
  }
  return out;
})();

const TRACKED_BONES: readonly string[] = [
  'Root',
  'Hips',
  'Spine',
  'Chest',
  'Neck',
  'Head',
  'Shoulder.L',
  'Arm.L',
  'Forearm.L',
  'Hand.L',
  'Shoulder.R',
  'Arm.R',
  'Forearm.R',
  'Hand.R',
  'Thigh.L',
  'Shin.L',
  'Foot.L',
  'Toes.L',
  'Thigh.R',
  'Shin.R',
  'Foot.R',
  'Toes.R',
  'Braid.L',
  'BraidTip.L',
  'Braid.R',
  'BraidTip.R',
  'Hem.L',
  'Hem.R',
  ...FINGER_BONES,
];

interface BindSnap {
  node: ThreeObject3D;
  parentName: string | null;
  localPos: ThreeVector3;
  localQuat: ThreeQuaternion;
  localScale: ThreeVector3;
  worldPos: ThreeVector3;
  worldQuat: ThreeQuaternion;
}

interface FingerCurlSpec {
  Thumb: number;
  Index: number;
  Middle: number;
  Ring: number;
  Little: number;
  indexSplay?: number;
  middleSplay?: number;
  thumbYaw?: number;
}

interface ArmTargetSpec {
  target: ThreeVector3;
  elbowHint: ThreeVector3;
  /** Desired world direction for the fingers (+Y axis of Hand bone). */
  handDir: ThreeVector3;
  /** Desired world direction for the back of the hand (+Z axis of Hand bone; palm is -handBack). */
  handBack: ThreeVector3;
  /** Optional relative-to-torso space (true = rotate with Hips+Spine+Chest). */
  relativeToChest?: boolean;
  fingers: FingerCurlSpec;
}

interface PoseSpec {
  rootYaw: number;
  extraRootY: number;
  hips: Vec3Tuple;
  spine: Vec3Tuple;
  chest: Vec3Tuple;
  neck: Vec3Tuple;
  head: Vec3Tuple;
  shoulderL: Vec3Tuple;
  shoulderR: Vec3Tuple;
  thighL: Vec3Tuple;
  shinL: Vec3Tuple;
  footL: Vec3Tuple;
  toesL: Vec3Tuple;
  thighR: Vec3Tuple;
  shinR: Vec3Tuple;
  footR: Vec3Tuple;
  toesR: Vec3Tuple;
  braidL: Vec3Tuple;
  braidTipL: Vec3Tuple;
  braidR: Vec3Tuple;
  braidTipR: Vec3Tuple;
  hemL: Vec3Tuple;
  hemR: Vec3Tuple;
  armL: ArmTargetSpec;
  armR: ArmTargetSpec;
  /** Smooth blend [0..1] for anchoring left wrist under solved right elbow (DeepThink). */
  leftSupportBlend?: number;
  /** If false, disable automatic ground contact correction (e.g. jump apex still uses base foot offset). */
  autoGround?: boolean;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function smootherstep(x: number): number {
  const t = clamp(x, 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

function envelope(p: number, fadeIn: number, fadeOut: number): number {
  const up = fadeIn > 0 ? smoothstep(0, fadeIn, p) : 1;
  const down = fadeOut > 0 ? 1 - smoothstep(1 - fadeOut, 1, p) : 1;
  return up * down;
}

function v3(x: number, y: number, z: number): ThreeVector3 {
  return new THREE.Vector3(x, y, z);
}

function lerpV3(a: ThreeVector3, b: ThreeVector3, t: number): ThreeVector3 {
  return new THREE.Vector3().lerpVectors(a, b, t);
}

function lerpTuple(a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function lerpFingers(a: FingerCurlSpec, b: FingerCurlSpec, t: number): FingerCurlSpec {
  return {
    Thumb: a.Thumb + (b.Thumb - a.Thumb) * t,
    Index: a.Index + (b.Index - a.Index) * t,
    Middle: a.Middle + (b.Middle - a.Middle) * t,
    Ring: a.Ring + (b.Ring - a.Ring) * t,
    Little: a.Little + (b.Little - a.Little) * t,
    indexSplay: (a.indexSplay ?? 0) + ((b.indexSplay ?? 0) - (a.indexSplay ?? 0)) * t,
    middleSplay: (a.middleSplay ?? 0) + ((b.middleSplay ?? 0) - (a.middleSplay ?? 0)) * t,
    thumbYaw: (a.thumbYaw ?? 0) + ((b.thumbYaw ?? 0) - (a.thumbYaw ?? 0)) * t,
  };
}

function slerpDir(a: ThreeVector3, b: ThreeVector3, t: number, midHint: ThreeVector3): ThreeVector3 {
  const k = clamp(t, 0, 1);
  const ua = a.clone().normalize();
  const ub = b.clone().normalize();
  if (k <= 0) return ua;
  if (k >= 1) return ub;
  const dot = clamp(ua.dot(ub), -1, 1);
  // Smooth C1 quadratic Bezier arc on the sphere when swinging past 125deg (no corner at k=0.5).
  if (dot < -0.55) {
    const oneMinus = 1 - k;
    return ua.multiplyScalar(oneMinus * oneMinus)
      .addScaledVector(midHint, 2 * oneMinus * k)
      .addScaledVector(ub, k * k)
      .normalize();
  }
  const omega = Math.acos(dot);
  if (omega < 1e-4) return ua.lerp(ub, k).normalize();
  const sinO = Math.sin(omega);
  return ua.multiplyScalar(Math.sin((1 - k) * omega) / sinO)
    .addScaledVector(ub, Math.sin(k * omega) / sinO)
    .normalize();
}

function blendArm(base: ArmTargetSpec, target: ArmTargetSpec, t: number): ArmTargetSpec {
  const k = clamp(t, 0, 1);
  const sideSign = target.target.x >= 0 ? 1 : -1;
  // Arc the wrist gently outward and forward during big vertical raises so it never crosses the shoulder pivot.
  const arc = Math.sin(k * Math.PI);
  const heightSpan = Math.abs(target.target.y - base.target.y);
  const wristPos = lerpV3(base.target, target.target, k);
  if (heightSpan > 0.25) {
    wristPos.x += sideSign * 0.065 * arc * Math.min(1, heightSpan / 0.45);
    wristPos.z += 0.095 * arc * Math.min(1, heightSpan / 0.45);
  }
  const dirMid = v3(sideSign * 0.46, 0.08, 0.88).normalize();
  const backMid = v3(sideSign * 0.82, 0.16, -0.55).normalize();
  const handDir = slerpDir(base.handDir, target.handDir, k, dirMid);
  const rawBack = slerpDir(base.handBack, target.handBack, k, backMid);
  // Keep handBack strictly orthogonal to handDir during the entire transition arc.
  const handBack = rawBack.addScaledVector(handDir, -rawBack.dot(handDir));
  if (handBack.lengthSq() < 1e-6) handBack.copy(backMid).addScaledVector(handDir, -backMid.dot(handDir));
  handBack.normalize();
  return {
    target: wristPos,
    elbowHint: slerpDir(base.elbowHint, target.elbowHint, k, v3(sideSign, -0.1, 0.2).normalize()),
    handDir,
    handBack,
    relativeToChest: target.relativeToChest && k > 0.001 ? target.relativeToChest : false,
    fingers: lerpFingers(base.fingers, target.fingers, k),
  };
}

const RELAXED_FINGERS: FingerCurlSpec = {
  Thumb: 0.16,
  Index: 0.20,
  Middle: 0.27,
  Ring: 0.34,
  Little: 0.40,
};

const OPEN_FINGERS: FingerCurlSpec = {
  Thumb: 0.04,
  Index: 0.04,
  Middle: 0.05,
  Ring: 0.06,
  Little: 0.07,
};

const FIST_SOFT_FINGERS: FingerCurlSpec = {
  Thumb: 0.56,
  Index: 0.78,
  Middle: 0.82,
  Ring: 0.86,
  Little: 0.90,
};

const PEACE_FINGERS: FingerCurlSpec = {
  Thumb: 0.64,
  Index: 0.02,
  Middle: 0.02,
  Ring: 0.88,
  Little: 0.92,
  indexSplay: -0.15,
  middleSplay: 0.15,
  thumbYaw: 0.18,
};

const CAT_PAW_FINGERS: FingerCurlSpec = {
  Thumb: 0.44,
  Index: 0.68,
  Middle: 0.72,
  Ring: 0.75,
  Little: 0.78,
};

const HIP_FINGERS: FingerCurlSpec = {
  Thumb: 0.24,
  Index: 0.36,
  Middle: 0.42,
  Ring: 0.46,
  Little: 0.50,
};

function neutralArm(side: Side): ArmTargetSpec {
  const s = side === 'L' ? 1 : -1;
  return {
    // Skirt flares to x=±0.238 around y=0.90..0.95; wrist at ±0.264 clears cleanly.
    target: v3(s * 0.264, 0.992, 0.024),
    elbowHint: v3(s * 0.90, -0.26, -0.34),
    handDir: v3(s * 0.04, -0.99, 0.13),
    handBack: v3(s * 0.99, 0.04, 0.08),
    fingers: { ...RELAXED_FINGERS },
  };
}

function hipArm(side: Side): ArmTargetSpec {
  const s = side === 'L' ? 1 : -1;
  return {
    target: v3(s * 0.194, 1.052, 0.048),
    elbowHint: v3(s * 0.98, -0.05, -0.16),
    handDir: v3(s * -0.36, -0.78, 0.51),
    handBack: v3(s * 0.90, 0.28, 0.34),
    fingers: { ...HIP_FINGERS },
  };
}

function neutralPose(): PoseSpec {
  return {
    rootYaw: 0,
    extraRootY: 0,
    hips: [0, 0, 0],
    spine: [0, 0, 0],
    chest: [0, 0, 0],
    neck: [0, 0, 0],
    head: [0, 0, 0],
    shoulderL: [0, 0, -0.075],
    shoulderR: [0, 0, 0.075],
    thighL: [0, 0, 0],
    shinL: [0, 0, 0],
    footL: [0, 0, 0],
    toesL: [0, 0, 0],
    thighR: [0, 0, 0],
    shinR: [0, 0, 0],
    footR: [0, 0, 0],
    toesR: [0, 0, 0],
    braidL: [0, 0, 0],
    braidTipL: [0, 0, 0],
    braidR: [0, 0, 0],
    braidTipR: [0, 0, 0],
    hemL: [0, 0, 0],
    hemR: [0, 0, 0],
    armL: neutralArm('L'),
    armR: neutralArm('R'),
    autoGround: true,
  };
}

function orthonormalBasisQuat(yDir: ThreeVector3, zHint: ThreeVector3, bindWorldQuat: ThreeQuaternion): ThreeQuaternion {
  const yAxis = yDir.clone();
  if (yAxis.lengthSq() < 1e-8) yAxis.set(0, 1, 0);
  yAxis.normalize();

  const zAxis = zHint.clone().addScaledVector(yAxis, -zHint.dot(yAxis));
  if (zAxis.lengthSq() < 1e-6) {
    const fallback = Math.abs(yAxis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1);
    zAxis.copy(fallback).addScaledVector(yAxis, -fallback.dot(yAxis));
  }
  zAxis.normalize();

  const xAxis = new THREE.Vector3().crossVectors(yAxis, zAxis).normalize();
  // Re-orthogonalize Z for numerical cleanliness.
  zAxis.crossVectors(xAxis, yAxis).normalize();

  const targetMat = new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis);
  const targetQ = new THREE.Quaternion().setFromRotationMatrix(targetMat).normalize();
  // Guard unused parameter contract: caller compares with bindWorldQuat only for frame convention.
  void bindWorldQuat;
  return targetQ;
}

function solveTwoBoneArm(
  shoulderPos: ThreeVector3,
  targetPos: ThreeVector3,
  lenUpper: number,
  lenFore: number,
  elbowHint: ThreeVector3,
): { elbow: ThreeVector3; wrist: ThreeVector3; upperDir: ThreeVector3; foreDir: ThreeVector3 } {
  const toTarget = new THREE.Vector3().subVectors(targetPos, shoulderPos);
  const maxReach = Math.max(0.05, (lenUpper + lenFore) * 0.992);
  const minReach = Math.max(0.04, Math.abs(lenUpper - lenFore) + 0.025);
  let dist = toTarget.length();
  const dir = dist > 1e-6 ? toTarget.clone().divideScalar(dist) : new THREE.Vector3(0, -1, 0);
  dist = clamp(dist, minReach, maxReach);
  const wrist = shoulderPos.clone().addScaledVector(dir, dist);

  const pole = elbowHint.clone().addScaledVector(dir, -elbowHint.dot(dir));
  if (pole.lengthSq() < 1e-6) {
    const fallback = new THREE.Vector3(0, -1, 0);
    pole.copy(fallback).addScaledVector(dir, -fallback.dot(dir));
    if (pole.lengthSq() < 1e-6) pole.set(0, 0, -1);
  }
  pole.normalize();

  const cosA = clamp((lenUpper * lenUpper + dist * dist - lenFore * lenFore) / (2 * lenUpper * dist), -1, 1);
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  const elbow = shoulderPos.clone()
    .addScaledVector(dir, lenUpper * cosA)
    .addScaledVector(pole, lenUpper * sinA);

  const upperDir = elbow.clone().sub(shoulderPos).normalize();
  const foreDir = wrist.clone().sub(elbow).normalize();
  return { elbow, wrist, upperDir, foreDir };
}

function buildRigSnapshot(root: ThreeObject3D): {
  snaps: Map<string, BindSnap>;
  upperLenL: number;
  foreLenL: number;
  upperLenR: number;
  foreLenR: number;
  bindFootMinY: number;
  bindRootPos: ThreeVector3;
} {
  root.updateMatrixWorld(true);

  const byName = new Map<string, any>();
  root.traverse((obj: any) => {
    if (!obj.name) return;
    if (!byName.has(obj.name)) byName.set(obj.name, obj);
  });

  // GLTFLoader sanitizes dotted Blender bone names (e.g. "Arm.L" -> "ArmL").
  // Build a canonical-name -> actual-node lookup so procedural tracks always bind in WebGL.
  const resolveNode = (canonical: string): any | undefined => {
    const direct = byName.get(canonical);
    if (direct) return direct;
    const sanitized = THREE.PropertyBinding.sanitizeNodeName(canonical);
    if (sanitized !== canonical) return byName.get(sanitized);
    return undefined;
  };
  const actualToCanonical = new Map<string, string>();
  const canonicalToActual = new Map<string, string>();
  for (const canonical of TRACKED_BONES) {
    const node = resolveNode(canonical);
    if (node?.name) {
      actualToCanonical.set(node.name, canonical);
      canonicalToActual.set(canonical, node.name);
    }
  }

  const snaps = new Map<string, BindSnap>();

  const computeRelSnap = (name: string): BindSnap | null => {
    const existing = snaps.get(name);
    if (existing) return existing;
    const node = resolveNode(name);
    if (!node) return null;

    // Walk up to root so character-space bind pose stays immune to root's scene placement.
    const chain: ThreeObject3D[] = [];
    let cur: ThreeObject3D | null = node;
    while (cur && cur !== root) {
      chain.push(cur);
      cur = cur.parent;
    }
    const worldPos = new THREE.Vector3(0, 0, 0);
    const worldQuat = new THREE.Quaternion();
    const worldScale = new THREE.Vector3(1, 1, 1);
    for (let i = chain.length - 1; i >= 0; i--) {
      const part = chain[i];
      const scaledPos = part.position.clone().multiply(worldScale).applyQuaternion(worldQuat);
      worldPos.add(scaledPos);
      worldQuat.multiply(part.quaternion).normalize();
      worldScale.multiply(part.scale);
    }

    const rawParentName = node.parent?.name;
    const parentName =
      node.parent && node.parent !== root && rawParentName
        ? (actualToCanonical.get(rawParentName) ?? (byName.has(rawParentName) ? rawParentName : null))
        : null;
    const snap: BindSnap = {
      node,
      parentName,
      localPos: node.position.clone(),
      localQuat: node.quaternion.clone().normalize(),
      localScale: node.scale.clone(),
      worldPos,
      worldQuat,
    };
    snaps.set(name, snap);
    return snap;
  };

  for (const name of TRACKED_BONES) computeRelSnap(name);

  const dist = (a: string, b: string, fallback: number): number => {
    const sa = snaps.get(a);
    const sb = snaps.get(b);
    return sa && sb ? Math.max(0.05, sa.worldPos.distanceTo(sb.worldPos)) : fallback;
  };

  const footL = snaps.get('Foot.L');
  const footR = snaps.get('Foot.R');
  const bindFootMinY = Math.min(footL?.worldPos.y ?? 0.106, footR?.worldPos.y ?? 0.106);
  const bindRootPos = snaps.get('Root')?.localPos.clone() ?? new THREE.Vector3(0, 0, 0);

  return {
    snaps,
    upperLenL: dist('Arm.L', 'Forearm.L', 0.2005),
    foreLenL: dist('Forearm.L', 'Hand.L', 0.1860),
    upperLenR: dist('Arm.R', 'Forearm.R', 0.2005),
    foreLenR: dist('Forearm.R', 'Hand.R', 0.1860),
    bindFootMinY,
    bindRootPos,
  };
}

interface FramePoseResult {
  quats: Map<string, ThreeQuaternion>;
  rootPos: ThreeVector3;
}

function evaluatePose(
  spec: PoseSpec,
  rig: ReturnType<typeof buildRigSnapshot>,
  prevFrameWorldQuat?: Map<string, ThreeQuaternion>,
): FramePoseResult {
  const { snaps } = rig;
  const quats = new Map<string, ThreeQuaternion>();
  const worldPos = new Map<string, ThreeVector3>();
  const worldQuat = new Map<string, ThreeQuaternion>();
  const charRot = new Map<string, ThreeQuaternion>();

  const setCharBone = (name: string, rawAngles: Vec3Tuple) => {
    const snap = snaps.get(name);
    if (!snap) return;
    const clamped = clampJointAngles(name, rawAngles);
    const qEuler = new THREE.Euler(clamped[0], clamped[1], clamped[2], 'YXZ');
    const rRel = new THREE.Quaternion().setFromEuler(qEuler);

    const pName = snap.parentName;
    const pWorldPos = pName ? (worldPos.get(pName) ?? new THREE.Vector3()) : new THREE.Vector3();
    const pWorldQuat = pName ? (worldQuat.get(pName) ?? new THREE.Quaternion()) : new THREE.Quaternion();
    const pCharRot = pName ? (charRot.get(pName) ?? new THREE.Quaternion()) : new THREE.Quaternion();

    const invBindW = snap.worldQuat.clone().invert();
    const qLocal = snap.localQuat.clone().multiply(invBindW).multiply(rRel).multiply(snap.worldQuat).normalize();
    const curCharRot = pCharRot.clone().multiply(rRel).normalize();
    const curWorldQuat = pWorldQuat.clone().multiply(qLocal).normalize();
    const curWorldPos = pWorldPos.clone().add(snap.localPos.clone().applyQuaternion(pWorldQuat));

    quats.set(name, qLocal);
    worldPos.set(name, curWorldPos);
    worldQuat.set(name, curWorldQuat);
    charRot.set(name, curCharRot);
  };

  const setWorldQuatBone = (name: string, targetWorldQ: ThreeQuaternion) => {
    const snap = snaps.get(name);
    if (!snap) return;
    const pName = snap.parentName;
    const pWorldPos = pName ? (worldPos.get(pName) ?? new THREE.Vector3()) : new THREE.Vector3();
    const pWorldQuat = pName ? (worldQuat.get(pName) ?? new THREE.Quaternion()) : new THREE.Quaternion();
    const qLocal = pWorldQuat.clone().invert().multiply(targetWorldQ).normalize();
    const curWorldQuat = pWorldQuat.clone().multiply(qLocal).normalize();
    const curWorldPos = pWorldPos.clone().add(snap.localPos.clone().applyQuaternion(pWorldQuat));
    const curCharRot = curWorldQuat.clone().multiply(snap.worldQuat.clone().invert()).normalize();

    quats.set(name, qLocal);
    worldPos.set(name, curWorldPos);
    worldQuat.set(name, curWorldQuat);
    charRot.set(name, curCharRot);
  };

  // 1. Axial spine & head chain (Root always keeps pitch=0, roll=0).
  setCharBone('Root', [0, spec.rootYaw, 0]);
  setCharBone('Hips', spec.hips);
  setCharBone('Spine', spec.spine);
  setCharBone('Chest', spec.chest);
  setCharBone('Neck', spec.neck);
  setCharBone('Head', spec.head);

  // 2. Legs (for grounding calculation and posture).
  setCharBone('Thigh.L', spec.thighL);
  setCharBone('Shin.L', spec.shinL);
  setCharBone('Foot.L', spec.footL);
  setCharBone('Toes.L', spec.toesL);
  setCharBone('Thigh.R', spec.thighR);
  setCharBone('Shin.R', spec.shinR);
  setCharBone('Foot.R', spec.footR);
  setCharBone('Toes.R', spec.toesR);

  // Ground lower foot cleanly on y = 0 when autoGround is enabled.
  const footLY = worldPos.get('Foot.L')?.y ?? rig.bindFootMinY;
  const footRY = worldPos.get('Foot.R')?.y ?? rig.bindFootMinY;
  const curMinFootY = Math.min(footLY, footRY);
  const groundOffset = spec.autoGround === false ? 0 : (rig.bindFootMinY - curMinFootY);
  const rootY = rig.bindRootPos.y + groundOffset + sanitize(spec.extraRootY);
  const rootPos = new THREE.Vector3(rig.bindRootPos.x, rootY, rig.bindRootPos.z);

  // 3. Secondary hair & hem bones.
  setCharBone('Braid.L', spec.braidL);
  setCharBone('BraidTip.L', spec.braidTipL);
  setCharBone('Braid.R', spec.braidR);
  setCharBone('BraidTip.R', spec.braidTipR);
  setCharBone('Hem.L', spec.hemL);
  setCharBone('Hem.R', spec.hemR);

  // 4. Shoulders & two-bone analytical IK arms.
  setCharBone('Shoulder.L', spec.shoulderL);
  setCharBone('Shoulder.R', spec.shoulderR);

  const rootYawQ = charRot.get('Root') ?? new THREE.Quaternion();
  const rootOrigin = worldPos.get('Root') ?? new THREE.Vector3();
  const chestOrigin = worldPos.get('Chest') ?? new THREE.Vector3(0, 1.18, 0);
  const chestRot = charRot.get('Chest') ?? new THREE.Quaternion();
  const chestBindPos = snaps.get('Chest')?.worldPos ?? new THREE.Vector3(0, 1.18, 0);

  const solveSide = (side: Side, armSpec: ArmTargetSpec, overrideTargetCharSpace?: ThreeVector3): ThreeVector3 | null => {
    const sSign = side === 'L' ? 1 : -1;
    const armName = `Arm.${side}`;
    const foreName = `Forearm.${side}`;
    const handName = `Hand.${side}`;
    const armSnap = snaps.get(armName);
    const foreSnap = snaps.get(foreName);
    const handSnap = snaps.get(handName);
    if (!armSnap || !foreSnap || !handSnap) return null;

    const shoulderName = `Shoulder.${side}`;
    const shPos = worldPos.get(shoulderName) ?? new THREE.Vector3();
    const shQuat = worldQuat.get(shoulderName) ?? new THREE.Quaternion();
    const armSocket = shPos.clone().add(armSnap.localPos.clone().applyQuaternion(shQuat));

    const toWorldSpace = (localPt: ThreeVector3, isDir: boolean): ThreeVector3 => {
      if (armSpec.relativeToChest) {
        if (isDir) return localPt.clone().applyQuaternion(chestRot);
        return localPt.clone().sub(chestBindPos).applyQuaternion(chestRot).add(chestOrigin);
      }
      if (isDir) return localPt.clone().applyQuaternion(rootYawQ);
      return localPt.clone().applyQuaternion(rootYawQ).add(rootOrigin);
    };

    const targetPos = overrideTargetCharSpace ?? toWorldSpace(armSpec.target, false);
    const elbowHint = toWorldSpace(armSpec.elbowHint, true);
    const upperLen = side === 'L' ? rig.upperLenL : rig.upperLenR;
    const foreLen = side === 'L' ? rig.foreLenL : rig.foreLenR;

    const solved = solveTwoBoneArm(armSocket, targetPos, upperLen, foreLen, elbowHint);
    const targetHandDir = toWorldSpace(armSpec.handDir, true).normalize();
    const targetHandBack = toWorldSpace(armSpec.handBack, true).normalize();

    const stabilizedBasis = (boneName: string, yDir: ThreeVector3, rawZHint: ThreeVector3, bindWQ: ThreeQuaternion): ThreeQuaternion => {
      const yAxis = yDir.clone().normalize();
      const proj = rawZHint.clone().addScaledVector(yAxis, -rawZHint.dot(yAxis));
      const sinAngle = proj.length();
      const prevWQ = prevFrameWorldQuat?.get(boneName);
      if (prevWQ) {
        const prevY = v3(0, 1, 0).applyQuaternion(prevWQ).normalize();
        const prevZ = v3(0, 0, 1).applyQuaternion(prevWQ).normalize();
        const swing = new THREE.Quaternion().setFromUnitVectors(prevY, yAxis);
        const transportedZ = prevZ.applyQuaternion(swing);
        transportedZ.addScaledVector(yAxis, -transportedZ.dot(yAxis));
        if (transportedZ.lengthSq() > 1e-6) {
          transportedZ.normalize();
          // Smoothly pull toward rawZHint only when far from collinearity to prevent 180deg twist flips.
          const pull = smoothstep(0.20, 0.72, sinAngle) * 0.45;
          const zChosen = sinAngle > 1e-4 && pull > 0
            ? transportedZ.lerp(proj.divideScalar(sinAngle), pull).normalize()
            : transportedZ;
          return orthonormalBasisQuat(yAxis, zChosen, bindWQ);
        }
      }
      return orthonormalBasisQuat(yAxis, rawZHint, bindWQ);
    };

    // Align upper arm & forearm +Z reference cleanly so elbow crease tracks back of hand smoothly.
    const armUpHint = targetHandBack.clone().multiplyScalar(0.55)
      .addScaledVector(elbowHint.clone().normalize(), -0.12)
      .addScaledVector(new THREE.Vector3(0, 1, 0).applyQuaternion(rootYawQ), 0.35);
    const foreUpHint = targetHandBack.clone().multiplyScalar(0.85)
      .addScaledVector(new THREE.Vector3(0, 1, 0).applyQuaternion(rootYawQ), 0.15);

    const armWQ = stabilizedBasis(armName, solved.upperDir, armUpHint, armSnap.worldQuat);
    setWorldQuatBone(armName, armWQ);

    const foreWQ = stabilizedBasis(foreName, solved.foreDir, foreUpHint, foreSnap.worldQuat);
    setWorldQuatBone(foreName, foreWQ);

    const handWQ = orthonormalBasisQuat(targetHandDir, targetHandBack, handSnap.worldQuat);
    setWorldQuatBone(handName, handWQ);

    // Curl fingers toward the palm (-Z is palm normal, so around character-local hand +X curls +Y -> -Z? Check sign!).
    // Verified on B1-AUTO.glb: in T-pose Hand.L fingers=+X, palm=-Y, back=+Y (+Z bone).
    // Rotating around hand's local +X: +pitchX curls +Y (fingers) toward +Z (back) -> WRONG!
    // NEGATIVE pitchX curls +Y (fingers) toward -Z (palm)!
    // Wait: let's verify right-hand rule around local +X: thumb +X, +Y curls -> +Z, -pitchX curls +Y -> -Z (palm!).
    // For Hand.L & Hand.R BOTH have +Y along fingers and +Z out of back of hand!
    // So in HAND-local space, curling ANY finger toward palm (-Z) is ALWAYS negative X rotation (pitch < 0)!
    // Wait: double-check Thumb1.L/R: Thumb1 has non-identity rest rotation relative to Hand, so
    // curling via character-space conjugated around Thumb's bindWorldQuat uses rollZ = -sSign * curl!
    for (const d of DIGITS) {
      const curl = armSpec.fingers[d];
      const segScales = d === 'Thumb' ? [0.55, 0.55, 0.40] : [0.95, 1.15, 0.85];
      for (let i = 1; i <= 3; i++) {
        const fname = `${d}${i}.${side}`;
        const fsnap = snaps.get(fname);
        if (!fsnap) continue;
        if (d === 'Thumb') {
          const thumbYaw = i === 1 ? (armSpec.fingers.thumbYaw ?? 0) * sSign : 0;
          // Thumb curl via character-space Z-roll (-sSign * curl) folds thumb inward across palm.
          setCharBone(fname, [0, thumbYaw, -sSign * curl * segScales[i - 1]]);
        } else {
          // Finger bones share Hand's local axes: negative X curls +Y toward -Z (palm side) on BOTH sides!
          const splay =
            i === 1 && d === 'Index'
              ? (armSpec.fingers.indexSplay ?? 0) * -sSign
              : i === 1 && d === 'Middle'
                ? (armSpec.fingers.middleSplay ?? 0) * -sSign
                : 0;
          const localCurl = clamp(curl * segScales[i - 1], 0, 1.45);
          // Around local +Z spreads fingers laterally (Index vs Middle V sign!).
          const e = new THREE.Euler(-localCurl, 0, splay, 'ZXY');
          const qDelta = new THREE.Quaternion().setFromEuler(e);
          const qLocal = fsnap.localQuat.clone().multiply(qDelta).normalize();
          const pName = fsnap.parentName;
          const pWQ = pName ? (worldQuat.get(pName) ?? new THREE.Quaternion()) : new THREE.Quaternion();
          const pWP = pName ? (worldPos.get(pName) ?? new THREE.Vector3()) : new THREE.Vector3();
          quats.set(fname, qLocal);
          worldQuat.set(fname, pWQ.clone().multiply(qLocal).normalize());
          worldPos.set(fname, pWP.clone().add(fsnap.localPos.clone().applyQuaternion(pWQ)));
        }
      }
    }

    return solved.elbow;
  };

  // Solve right arm first so DeepThink can smoothly anchor left hand under the right elbow.
  const rightElbow = solveSide('R', spec.armR);
  let leftOverride: ThreeVector3 | undefined;
  const supportBlend = clamp(spec.leftSupportBlend ?? 0, 0, 1);
  if (supportBlend > 0 && rightElbow) {
    const baseTarget = spec.armL.target.clone().applyQuaternion(rootYawQ).add(rootOrigin);
    const elbowTarget = rightElbow.clone().add(v3(0.055, -0.032, 0.005).applyQuaternion(rootYawQ));
    leftOverride = lerpV3(baseTarget, elbowTarget, supportBlend);
  }
  solveSide('L', spec.armL, leftOverride);

  return { quats, rootPos };
}

function bakeClip(
  name: AutoExtraPoseName,
  durationSec: number,
  rig: ReturnType<typeof buildRigSnapshot>,
  sampleFn: (p: number) => PoseSpec,
): ThreeAnimationClip {
  const frames = Math.max(2, Math.round(durationSec * FPS));
  const times = new Float32Array(frames + 1);
  const quatBuffers = new Map<string, Float32Array>();
  const prevQuats = new Map<string, ThreeQuaternion>();
  const rootPosBuf = new Float32Array((frames + 1) * 3);

  for (const bName of TRACKED_BONES) {
    if (rig.snaps.has(bName)) {
      quatBuffers.set(bName, new Float32Array((frames + 1) * 4));
    }
  }

  const prevFrameWorldQuat = new Map<string, ThreeQuaternion>();
  for (let i = 0; i <= frames; i++) {
    const p = i / frames;
    times[i] = Number((p * durationSec).toFixed(6));
    const res = evaluatePose(sampleFn(p), rig, prevFrameWorldQuat);
    // Track world quaternions of IK arm joints across frames for singularity-free parallel transport.
    for (const armBone of ['Arm.L', 'Forearm.L', 'Arm.R', 'Forearm.R']) {
      const snap = rig.snaps.get(armBone);
      if (!snap) continue;
      let cur = res.quats.get(armBone) ?? snap.localQuat;
      const chain: ThreeQuaternion[] = [cur.clone()];
      let pName = snap.parentName;
      while (pName) {
        const ps = rig.snaps.get(pName);
        if (!ps) break;
        chain.push((res.quats.get(pName) ?? ps.localQuat).clone());
        pName = ps.parentName;
      }
      const wq = new THREE.Quaternion();
      for (let k = chain.length - 1; k >= 0; k--) wq.multiply(chain[k]).normalize();
      prevFrameWorldQuat.set(armBone, wq);
    }

    rootPosBuf[i * 3] = sanitize(res.rootPos.x);
    rootPosBuf[i * 3 + 1] = sanitize(res.rootPos.y);
    rootPosBuf[i * 3 + 2] = sanitize(res.rootPos.z);

    for (const [bName, buf] of quatBuffers) {
      const q = (res.quats.get(bName) ?? rig.snaps.get(bName)!.localQuat).clone().normalize();
      if (!Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z) || !Number.isFinite(q.w)) {
        q.set(0, 0, 0, 1);
      }
      const prev = prevQuats.get(bName);
      if (prev && prev.dot(q) < 0) {
        q.set(-q.x, -q.y, -q.z, -q.w);
      }
      prevQuats.set(bName, q);
      buf[i * 4] = q.x;
      buf[i * 4 + 1] = q.y;
      buf[i * 4 + 2] = q.z;
      buf[i * 4 + 3] = q.w;
    }
  }

  const tracks: ThreeKeyframeTrack[] = [
    new THREE.VectorKeyframeTrack('Root.position', times, rootPosBuf),
  ];
  for (const [bName, buf] of quatBuffers) {
    const targetName = rig.snaps.get(bName)?.node?.name || bName;
    tracks.push(new THREE.QuaternionKeyframeTrack(`${targetName}.quaternion`, times, buf));
  }
  return new THREE.AnimationClip(name, durationSec, tracks);
}

// ---------- Individual Pose Samplers ----------

function sampleRelaxedIdle(p: number): PoseSpec {
  const s = neutralPose();
  const breath = Math.sin(TAU * p);
  const breath2 = Math.cos(TAU * p);
  const drift = Math.sin(TAU * p + 0.55);

  s.hips = [0.008 * breath, 0.018 * drift, 0.024 * breath];
  s.spine = [0.014 * breath, -0.012 * drift, -0.020 * breath];
  s.chest = [0.018 * breath, 0.010 * breath2, -0.008 * breath];
  s.neck = [-0.008 * breath, 0.018 * drift, 0.012 * breath2];
  s.head = [-0.012 * breath, 0.048 * drift, 0.032 * breath2];

  s.shoulderL = [0, 0, -0.075 + 0.016 * breath];
  s.shoulderR = [0, 0, 0.075 - 0.016 * breath];

  s.armL.target = v3(0.264 + 0.006 * breath, 0.992 + 0.012 * breath, 0.024 + 0.008 * drift);
  s.armR.target = v3(-0.264 - 0.006 * breath, 0.992 + 0.012 * breath, 0.024 - 0.008 * drift);

  // Subtle living knee softness keeps hips floating organically while soles stay flush at y=0.
  const knee = 0.025 + 0.018 * (0.5 + 0.5 * breath);
  s.thighL = [-knee * 0.5, 0, 0.012 * breath];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, 0.012 * breath];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, 0, 0];

  s.braidL = [0.022 * breath, 0, 0.026 * breath2];
  s.braidTipL = [0.032 * Math.sin(TAU * p - 0.5), 0, 0.034 * Math.cos(TAU * p - 0.5)];
  s.braidR = [0.022 * breath, 0, 0.026 * breath2];
  s.braidTipR = [0.032 * Math.sin(TAU * p - 0.5), 0, 0.034 * Math.cos(TAU * p - 0.5)];
  s.hemL = [-0.018 * breath, 0, 0.018 * breath2];
  s.hemR = [-0.018 * breath, 0, 0.018 * breath2];
  return s;
}

function samplePeaceSign(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.24, 0.22);
  const pulse = env * Math.sin(smoothstep(0.24, 0.78, p) * Math.PI * 2) * 0.5;

  s.hips = [0.01 * env, -0.06 * env, -0.05 * env];
  s.spine = [-0.02 * env, 0.04 * env, 0.05 * env];
  s.chest = [-0.05 * env, 0.06 * env, 0.04 * env];
  s.neck = [0.01 * env, -0.03 * env, -0.05 * env];
  s.head = [-0.05 * env + 0.025 * pulse, -0.06 * env, -0.17 * env];
  s.shoulderL = [0, 0, -0.075];
  s.shoulderR = [-0.04 * env, 0, 0.075 + 0.08 * env];

  const peaceRight: ArmTargetSpec = {
    target: v3(-0.155, 1.505 + 0.015 * pulse, 0.162),
    elbowHint: v3(-0.88, -0.34, 0.24),
    handDir: v3(-0.18, 0.98, 0.06),
    // Back of hand away from camera (-Z) so palm + V fingers face viewer cleanly.
    handBack: v3(0.08, -0.06, -0.99),
    fingers: { ...PEACE_FINGERS },
  };
  s.armR = blendArm(s.armR, peaceRight, env);
  s.armL = blendArm(s.armL, hipArm('L'), env);

  const knee = 0.08 * env;
  s.thighL = [-knee * 0.5, 0, 0.03 * env];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.35, 0, -0.02 * env];
  s.shinR = [knee * 0.7, 0, 0];
  s.footR = [-knee * 0.35, 0, 0];

  s.braidL = [0.03 * env, 0, -0.05 * env];
  s.braidTipL = [0.04 * env, 0, -0.07 * env];
  s.braidR = [0.02 * env, 0, -0.06 * env];
  s.braidTipR = [0.03 * env, 0, -0.08 * env];
  s.hemL = [-0.04 * env, 0, 0.03 * env];
  s.hemR = [-0.03 * env, 0, -0.03 * env];
  return s;
}

function sampleHandsOnHips(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.22, 0.22);
  const sway = env * Math.sin(smoothstep(0.22, 0.78, p) * TAU);

  s.hips = [0, 0.05 * sway, 0.03 * sway];
  s.spine = [-0.04 * env, 0, -0.025 * sway];
  s.chest = [-0.085 * env, 0.04 * sway, -0.02 * sway];
  s.neck = [0.02 * env, 0, 0.015 * sway];
  s.head = [-0.05 * env, 0.07 * sway, 0.045 * sway];
  s.shoulderL = [-0.04 * env, -0.06 * env, -0.075 - 0.03 * env];
  s.shoulderR = [-0.04 * env, 0.06 * env, 0.075 + 0.03 * env];

  s.armL = blendArm(s.armL, hipArm('L'), env);
  s.armR = blendArm(s.armR, hipArm('R'), env);

  const knee = 0.05 * env;
  s.thighL = [-knee * 0.5, 0, 0.02 * env];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, -0.02 * env];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, 0, 0];

  s.braidL = [0.02 * env, 0, 0.035 * sway];
  s.braidTipL = [0.03 * env, 0, 0.05 * sway];
  s.braidR = [0.02 * env, 0, 0.035 * sway];
  s.braidTipR = [0.03 * env, 0, 0.05 * sway];
  s.hemL = [-0.03 * env, 0, 0.025 * sway];
  s.hemR = [-0.03 * env, 0, 0.025 * sway];
  return s;
}

function sampleSalute(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.20, 0.22);

  s.hips = [0, 0, 0];
  s.spine = [-0.025 * env, 0, 0];
  s.chest = [-0.065 * env, 0.03 * env, 0];
  s.neck = [0.01 * env, 0, 0];
  s.head = [-0.04 * env, -0.03 * env, -0.03 * env];
  s.shoulderR = [-0.05 * env, 0, 0.075 + 0.09 * env];

  const saluteArm: ArmTargetSpec = {
    target: v3(-0.128, 1.585, 0.118),
    elbowHint: v3(-0.96, -0.06, 0.30),
    handDir: v3(0.46, 0.87, -0.18),
    handBack: v3(-0.36, 0.42, -0.83),
    fingers: { ...OPEN_FINGERS },
  };
  s.armR = blendArm(s.armR, saluteArm, env);
  s.armL = blendArm(s.armL, hipArm('L'), env);

  s.braidL = [0.02 * env, 0, -0.02 * env];
  s.braidR = [0.02 * env, 0, 0.02 * env];
  return s;
}

function sampleBow(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.30, 0.30);

  s.hips = [0.06 * env, 0, 0];
  s.spine = [0.25 * env, 0, 0];
  s.chest = [0.26 * env, 0, 0];
  s.neck = [0.10 * env, 0, 0];
  s.head = [0.16 * env, 0, 0];
  s.shoulderL = [0.06 * env, 0, -0.075];
  s.shoulderR = [0.06 * env, 0, 0.075];

  // Hands rest gently folded in front of waist/hips relative to chest during bow.
  const bowL: ArmTargetSpec = {
    target: v3(0.052, 1.075, 0.215),
    elbowHint: v3(0.86, -0.22, 0.20),
    handDir: v3(-0.55, -0.78, 0.30),
    handBack: v3(0.32, 0.25, 0.91),
    relativeToChest: true,
    fingers: { ...RELAXED_FINGERS },
  };
  const bowR: ArmTargetSpec = {
    target: v3(-0.052, 1.075, 0.215),
    elbowHint: v3(-0.86, -0.22, 0.20),
    handDir: v3(0.55, -0.78, 0.30),
    handBack: v3(-0.32, 0.25, 0.91),
    relativeToChest: true,
    fingers: { ...RELAXED_FINGERS },
  };
  s.armL = blendArm(s.armL, bowL, env);
  s.armR = blendArm(s.armR, bowR, env);

  const knee = 0.28 * env;
  s.thighL = [-knee * 0.5, 0, 0];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, 0];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, 0, 0];

  s.braidL = [-0.22 * env, 0, 0.04 * env];
  s.braidTipL = [-0.26 * env, 0, 0.05 * env];
  s.braidR = [-0.22 * env, 0, -0.04 * env];
  s.braidTipR = [-0.26 * env, 0, -0.05 * env];
  s.hemL = [-0.14 * env, 0, 0];
  s.hemR = [-0.14 * env, 0, 0];
  return s;
}

function sampleHeartCheer(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.20, 0.22);
  const cheer = Math.sin(smoothstep(0.18, 0.82, p) * Math.PI * 2);
  const bounce = env * Math.abs(cheer);

  s.hips = [0.02 * bounce, 0, 0.03 * cheer * env];
  s.spine = [-0.04 * env, 0, -0.02 * cheer * env];
  s.chest = [-0.08 * env - 0.03 * bounce, 0, 0];
  s.neck = [0.02 * env, 0, 0];
  s.head = [-0.06 * env - 0.02 * bounce, 0.05 * cheer * env, 0.09 * cheer * env];
  s.shoulderL = [-0.05 * env, 0, -0.075 - 0.10 * env];
  s.shoulderR = [-0.05 * env, 0, 0.075 + 0.10 * env];

  const cheerL: ArmTargetSpec = {
    target: v3(0.155, 1.435 + 0.032 * bounce, 0.165),
    elbowHint: v3(0.86, -0.46, 0.18),
    handDir: v3(0.24, 0.94, 0.24),
    handBack: v3(0.32, -0.18, -0.93),
    fingers: { ...FIST_SOFT_FINGERS },
  };
  const cheerR: ArmTargetSpec = {
    target: v3(-0.155, 1.435 + 0.032 * bounce, 0.165),
    elbowHint: v3(-0.86, -0.46, 0.18),
    handDir: v3(-0.24, 0.94, 0.24),
    handBack: v3(-0.32, -0.18, -0.93),
    fingers: { ...FIST_SOFT_FINGERS },
  };
  s.armL = blendArm(s.armL, cheerL, env);
  s.armR = blendArm(s.armR, cheerR, env);

  const knee = 0.24 * env * (1 - bounce * 0.72);
  s.thighL = [-knee * 0.5, 0, 0];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, 0];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, 0, 0];

  s.braidL = [0.05 * env, 0, 0.08 * bounce + 0.04 * env];
  s.braidTipL = [0.06 * bounce, 0, 0.12 * bounce];
  s.braidR = [0.05 * env, 0, -0.08 * bounce - 0.04 * env];
  s.braidTipR = [0.06 * bounce, 0, -0.12 * bounce];
  s.hemL = [-0.08 * bounce, 0, 0.06 * bounce];
  s.hemR = [-0.08 * bounce, 0, -0.06 * bounce];
  return s;
}

function sampleCatPaws(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.20, 0.22);
  const bob = Math.sin(smoothstep(0.18, 0.82, p) * TAU * 1.5);

  s.hips = [0.02 * env, 0, 0.04 * bob * env];
  s.spine = [0.03 * env, 0, -0.03 * bob * env];
  s.chest = [0.03 * env, 0.05 * bob * env, -0.02 * bob * env];
  s.head = [0.02 * env, 0.06 * bob * env, 0.15 * bob * env];
  s.shoulderL = [0.05 * env, 0, -0.075 - 0.05 * env];
  s.shoulderR = [0.05 * env, 0, 0.075 + 0.05 * env];

  const pawL: ArmTargetSpec = {
    target: v3(0.132, 1.325 + 0.035 * bob, 0.185),
    elbowHint: v3(0.68, -0.72, 0.20),
    handDir: v3(-0.18, -0.78, 0.60),
    handBack: v3(0.05, 0.60, 0.80),
    fingers: { ...CAT_PAW_FINGERS },
  };
  const pawR: ArmTargetSpec = {
    target: v3(-0.132, 1.325 - 0.035 * bob, 0.185),
    elbowHint: v3(-0.68, -0.72, 0.20),
    handDir: v3(0.18, -0.78, 0.60),
    handBack: v3(-0.05, 0.60, 0.80),
    fingers: { ...CAT_PAW_FINGERS },
  };
  s.armL = blendArm(s.armL, pawL, env);
  s.armR = blendArm(s.armR, pawR, env);

  const knee = 0.10 * env * (0.65 + 0.35 * Math.abs(bob));
  s.thighL = [-knee * 0.5, 0, 0.02 * env];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, -0.02 * env];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, 0, 0];

  s.braidL = [0.02 * env, 0, 0.06 * bob * env];
  s.braidTipL = [0.04 * env, 0, 0.09 * bob * env];
  s.braidR = [0.02 * env, 0, 0.06 * bob * env];
  s.braidTipR = [0.04 * env, 0, 0.09 * bob * env];
  return s;
}

function sampleShyFidget(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.22, 0.24);
  const sway = env * Math.sin(smoothstep(0.16, 0.84, p) * TAU);
  const tap = env * Math.sin(p * TAU * 3);

  s.hips = [0.03 * env, 0.06 * sway, 0.05 * sway];
  s.spine = [0.05 * env, -0.04 * sway, -0.04 * sway];
  s.chest = [0.06 * env, -0.05 * sway, -0.02 * sway];
  s.neck = [0.05 * env, -0.06 * sway, 0.04 * env];
  s.head = [0.14 * env, -0.14 * sway, 0.14 * env + 0.04 * sway];
  s.shoulderL = [0.10 * env, 0, -0.075 - 0.05 * env];
  s.shoulderR = [0.10 * env, 0, 0.075 + 0.05 * env];

  const claspL: ArmTargetSpec = {
    target: v3(0.036, 1.092 + 0.012 * tap, 0.148),
    elbowHint: v3(0.80, -0.34, 0.16),
    handDir: v3(-0.62, -0.68, 0.39),
    handBack: v3(0.28, 0.24, 0.93),
    fingers: { Thumb: 0.35, Index: 0.56, Middle: 0.64, Ring: 0.72, Little: 0.78 },
  };
  const claspR: ArmTargetSpec = {
    target: v3(-0.036, 1.092 - 0.012 * tap, 0.148),
    elbowHint: v3(-0.80, -0.34, 0.16),
    handDir: v3(0.62, -0.68, 0.39),
    handBack: v3(-0.28, 0.24, 0.93),
    fingers: { Thumb: 0.35, Index: 0.56, Middle: 0.64, Ring: 0.72, Little: 0.78 },
  };
  s.armL = blendArm(s.armL, claspL, env);
  s.armR = blendArm(s.armR, claspR, env);

  const knee = 0.12 * env;
  s.thighL = [-knee * 0.5, -0.08 * env, -0.05 * env];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0.06 * env, 0];
  s.thighR = [-knee * 0.5, 0.08 * env, 0.05 * env];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, -0.06 * env, 0];

  s.braidL = [-0.04 * env, 0, 0.05 * sway];
  s.braidTipL = [-0.06 * env, 0, 0.08 * sway];
  s.braidR = [-0.04 * env, 0, 0.05 * sway];
  s.braidTipR = [-0.06 * env, 0, 0.08 * sway];
  return s;
}

function sampleDeepThink(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.26, 0.26);
  const ponder = env * Math.sin(smoothstep(0.24, 0.76, p) * TAU);

  s.hips = [0, 0.04 * env, 0.02 * env];
  s.spine = [0.04 * env, 0.04 * env, -0.02 * env];
  s.chest = [0.04 * env, 0.08 * env, -0.02 * env];
  s.neck = [0.02 * env, 0.05 * env, -0.03 * env];
  s.head = [-0.05 * env + 0.03 * ponder, 0.15 * env + 0.07 * ponder, -0.11 * env];
  s.shoulderR = [0.04 * env, 0, 0.075 + 0.03 * env];

  const chinHand: ArmTargetSpec = {
    target: v3(-0.042, 1.435, 0.132),
    elbowHint: v3(-0.56, -0.78, 0.36),
    handDir: v3(0.45, 0.80, -0.39),
    handBack: v3(-0.76, 0.18, -0.62),
    fingers: { Thumb: 0.42, Index: 0.12, Middle: 0.76, Ring: 0.90, Little: 0.96 },
  };
  const supportArm: ArmTargetSpec = {
    target: v3(-0.09, 1.21, 0.10),
    elbowHint: v3(0.88, -0.42, 0.18),
    handDir: v3(-0.92, 0.22, -0.32),
    handBack: v3(0.18, -0.68, -0.71),
    fingers: { ...RELAXED_FINGERS },
  };
  s.armR = blendArm(s.armR, chinHand, env);
  s.armL = blendArm(s.armL, supportArm, env);
  s.leftSupportBlend = smoothstep(0.50, 0.96, env);

  s.braidL = [0.02 * env, 0, -0.03 * env];
  s.braidR = [0.02 * env, 0, -0.03 * env];
  return s;
}

function sampleLookAround(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.16, 0.18);
  // Smooth scan left (+1) -> pause -> sweep right (-1) -> return center (0).
  const lookLeft = smoothstep(0.10, 0.28, p) * (1 - smoothstep(0.42, 0.56, p));
  const lookRight = smoothstep(0.50, 0.68, p) * (1 - smoothstep(0.82, 0.96, p));
  const scan = lookLeft - lookRight;

  s.hips = [0, 0.06 * scan, 0.025 * scan];
  s.spine = [0.02 * env, 0.11 * scan, -0.02 * scan];
  s.chest = [0.02 * env, 0.16 * scan, -0.015 * scan];
  s.neck = [0, 0.12 * scan, 0.03 * scan];
  s.head = [-0.04 * Math.abs(scan), 0.42 * scan, 0.085 * scan];

  s.armL.target = v3(0.264 + 0.015 * Math.abs(scan), 0.996 + 0.02 * env, 0.024 + 0.04 * lookLeft);
  s.armR.target = v3(-0.264 - 0.015 * Math.abs(scan), 0.996 + 0.02 * env, 0.024 + 0.04 * lookRight);

  s.braidL = [0.02 * env, 0, -0.07 * scan];
  s.braidTipL = [0.03 * env, 0, -0.09 * scan];
  s.braidR = [0.02 * env, 0, -0.07 * scan];
  s.braidTipR = [0.03 * env, 0, -0.09 * scan];
  return s;
}

function sampleCozyStretch(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.26, 0.28);
  const sideSway = env * Math.sin(smoothstep(0.28, 0.72, p) * TAU);

  s.hips = [0, 0, 0.03 * sideSway];
  s.spine = [-0.11 * env, 0, -0.045 * sideSway];
  s.chest = [-0.13 * env, 0, -0.045 * sideSway];
  s.neck = [-0.06 * env, 0, -0.02 * sideSway];
  s.head = [-0.10 * env, 0, -0.04 * sideSway];
  s.shoulderL = [0, 0, -0.075 - 0.20 * env];
  s.shoulderR = [0, 0, 0.075 + 0.20 * env];

  const stretchL: ArmTargetSpec = {
    target: v3(0.165 + 0.035 * sideSway, 1.725, 0.135),
    elbowHint: v3(0.95, 0.20, -0.10),
    handDir: v3(-0.18, 0.98, 0.08),
    handBack: v3(0.12, 0.08, -0.99),
    relativeToChest: true,
    fingers: { ...OPEN_FINGERS },
  };
  const stretchR: ArmTargetSpec = {
    target: v3(-0.165 + 0.035 * sideSway, 1.725, 0.135),
    elbowHint: v3(-0.95, 0.20, -0.10),
    handDir: v3(0.18, 0.98, 0.08),
    handBack: v3(-0.12, 0.08, -0.99),
    relativeToChest: true,
    fingers: { ...OPEN_FINGERS },
  };
  s.armL = blendArm(s.armL, stretchL, env);
  s.armR = blendArm(s.armR, stretchR, env);

  s.braidL = [0.10 * env, 0, 0.07 * env + 0.05 * sideSway];
  s.braidTipL = [0.12 * env, 0, 0.08 * env + 0.07 * sideSway];
  s.braidR = [0.10 * env, 0, -0.07 * env + 0.05 * sideSway];
  s.braidTipR = [0.12 * env, 0, -0.08 * env + 0.07 * sideSway];
  return s;
}

function sampleHappyBounce(p: number): PoseSpec {
  const s = neutralPose();
  // Two crisp hops with anticipation crouch, airborne lift, and soft cushioned landing.
  let crouch = 0;
  let air = 0;
  let height = 0;

  if (p < 0.16) {
    crouch = Math.sin((p / 0.16) * (Math.PI / 2));
  } else if (p < 0.44) {
    const t = (p - 0.16) / 0.28;
    air = Math.sin(t * Math.PI);
    height = 0.155 * air;
    crouch = 0;
  } else if (p < 0.56) {
    const t = (p - 0.44) / 0.12;
    crouch = Math.sin(t * Math.PI) * 0.9;
  } else if (p < 0.84) {
    const t = (p - 0.56) / 0.28;
    air = Math.sin(t * Math.PI);
    height = 0.125 * air;
    crouch = 0;
  } else {
    const t = (p - 0.84) / 0.16;
    crouch = Math.sin(t * Math.PI) * 0.65 * (1 - t);
  }

  const env = envelope(p, 0.08, 0.12);
  s.extraRootY = height;
  s.hips = [0.06 * crouch, 0, 0];
  s.spine = [0.10 * crouch - 0.06 * air, 0, 0];
  s.chest = [0.08 * crouch - 0.08 * air, 0, 0];
  s.head = [-0.08 * air + 0.04 * crouch, 0, 0.06 * Math.sin(p * TAU * 2) * env];
  s.shoulderL = [0, 0, -0.075 - 0.10 * air];
  s.shoulderR = [0, 0, 0.075 + 0.10 * air];

  const knee = 0.58 * crouch + 0.22 * air;
  s.thighL = [-knee * 0.5, 0, 0.04 * air];
  s.shinL = [knee, 0, 0];
  s.footL = air > 0.05 ? [0.28 * air - knee * 0.5, 0, 0] : [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, -0.04 * air];
  s.shinR = [knee, 0, 0];
  s.footR = air > 0.05 ? [0.28 * air - knee * 0.5, 0, 0] : [-knee * 0.5, 0, 0];

  const jumpArmL: ArmTargetSpec = {
    target: v3(0.32, 1.48, 0.10),
    elbowHint: v3(0.88, -0.45, -0.10),
    handDir: v3(0.45, 0.87, 0.18),
    handBack: v3(0.30, -0.12, -0.95),
    fingers: { ...OPEN_FINGERS },
  };
  const jumpArmR: ArmTargetSpec = {
    target: v3(-0.32, 1.48, 0.10),
    elbowHint: v3(-0.88, -0.45, -0.10),
    handDir: v3(-0.45, 0.87, 0.18),
    handBack: v3(-0.30, -0.12, -0.95),
    fingers: { ...OPEN_FINGERS },
  };
  s.armL = blendArm(s.armL, jumpArmL, smoothstep(0, 1, air) * 0.85);
  s.armR = blendArm(s.armR, jumpArmR, smoothstep(0, 1, air) * 0.85);

  s.braidL = [0.10 * crouch - 0.06 * air, 0, 0.22 * air];
  s.braidTipL = [0.12 * crouch - 0.08 * air, 0, 0.26 * air];
  s.braidR = [0.10 * crouch - 0.06 * air, 0, -0.22 * air];
  s.braidTipR = [0.12 * crouch - 0.08 * air, 0, -0.26 * air];
  s.hemL = [-0.20 * crouch - 0.10 * air, 0, 0.18 * air];
  s.hemR = [-0.20 * crouch - 0.10 * air, 0, -0.18 * air];
  return s;
}

function sampleVictorySpin(p: number): PoseSpec {
  const s = neutralPose();
  const spinT = smoothstep(0.10, 0.90, p);
  const spinAngle = smootherstep(spinT) * TAU;
  const env = envelope(p, 0.18, 0.18);
  const spinSpeed = Math.sin(spinT * Math.PI);

  s.rootYaw = spinAngle;
  s.chest = [-0.07 * env, 0, 0];
  s.spine = [-0.03 * env, 0, 0];
  s.head = [-0.06 * env, 0, 0.06 * spinSpeed];
  s.shoulderL = [0, 0, -0.075 - 0.06 * env];
  s.shoulderR = [0, 0, 0.075 + 0.06 * env];

  const twirlL: ArmTargetSpec = {
    target: v3(0.36, 1.30 + 0.14 * spinSpeed, 0.08),
    elbowHint: v3(0.92, -0.35, -0.18),
    handDir: v3(0.75, 0.62, 0.22),
    handBack: v3(0.20, 0.24, -0.95),
    fingers: { ...OPEN_FINGERS },
  };
  const twirlR: ArmTargetSpec = {
    target: v3(-0.36, 1.30 + 0.14 * spinSpeed, 0.08),
    elbowHint: v3(-0.92, -0.35, -0.18),
    handDir: v3(-0.75, 0.62, 0.22),
    handBack: v3(-0.20, 0.24, -0.95),
    fingers: { ...OPEN_FINGERS },
  };
  s.armL = blendArm(s.armL, twirlL, env);
  s.armR = blendArm(s.armR, twirlR, env);

  const knee = 0.08 * Math.sin(spinT * Math.PI);
  s.thighL = [-knee * 0.5, 0, 0.04 * spinSpeed];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, -0.04 * spinSpeed];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, 0, 0];

  // Centrifugal flare on braids and skirt hem during peak spin.
  s.braidL = [0.06 * spinSpeed, 0, 0.24 * spinSpeed];
  s.braidTipL = [0.08 * spinSpeed, 0, 0.30 * spinSpeed];
  s.braidR = [0.06 * spinSpeed, 0, -0.24 * spinSpeed];
  s.braidTipR = [0.08 * spinSpeed, 0, -0.30 * spinSpeed];
  s.hemL = [-0.08 * spinSpeed, 0, 0.20 * spinSpeed];
  s.hemR = [-0.08 * spinSpeed, 0, -0.20 * spinSpeed];
  return s;
}

function sampleDanceSway(p: number): PoseSpec {
  const s = neutralPose();
  const sway = Math.sin(TAU * p);
  const beat = 0.5 + 0.5 * Math.cos(TAU * 2 * p);

  s.hips = [0.02 * beat, 0.11 * sway, 0.095 * sway];
  s.spine = [0.015 * beat, -0.09 * sway, -0.075 * sway];
  s.chest = [-0.025 * beat, 0.14 * sway, -0.055 * sway];
  s.neck = [0.01 * beat, -0.04 * sway, -0.05 * sway];
  s.head = [-0.035 * beat, -0.10 * sway, -0.13 * sway];

  s.shoulderL = [0, 0, -0.075 - 0.04 * (0.5 + 0.5 * sway)];
  s.shoulderR = [0, 0, 0.075 + 0.04 * (0.5 - 0.5 * sway)];

  const grooveL: ArmTargetSpec = {
    target: v3(0.22 + 0.05 * sway, 1.24 + 0.10 * Math.max(0, sway) + 0.03 * beat, 0.16),
    elbowHint: v3(0.86, -0.45, 0.10),
    handDir: v3(0.18 + 0.20 * sway, 0.94, 0.24),
    handBack: v3(0.28, -0.18, -0.94),
    fingers: { Thumb: 0.18, Index: 0.24, Middle: 0.30, Ring: 0.36, Little: 0.42 },
  };
  const grooveR: ArmTargetSpec = {
    target: v3(-0.22 + 0.05 * sway, 1.24 + 0.10 * Math.max(0, -sway) + 0.03 * beat, 0.16),
    elbowHint: v3(-0.86, -0.45, 0.10),
    handDir: v3(-0.18 + 0.20 * sway, 0.94, 0.24),
    handBack: v3(-0.28, -0.18, -0.94),
    fingers: { Thumb: 0.18, Index: 0.24, Middle: 0.30, Ring: 0.36, Little: 0.42 },
  };
  s.armL = grooveL;
  s.armR = grooveR;

  const knee = 0.22 * beat;
  s.thighL = [-knee * 0.5, 0, 0.05 * sway];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, 0.05 * sway];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, 0, 0];

  s.braidL = [0.04 * beat, 0, 0.12 * Math.sin(TAU * p - 0.5)];
  s.braidTipL = [0.05 * beat, 0, 0.16 * Math.sin(TAU * p - 0.8)];
  s.braidR = [0.04 * beat, 0, 0.12 * Math.sin(TAU * p - 0.5)];
  s.braidTipR = [0.05 * beat, 0, 0.16 * Math.sin(TAU * p - 0.8)];
  s.hemL = [-0.06 * beat, 0, 0.10 * Math.sin(TAU * p - 0.4)];
  s.hemR = [-0.06 * beat, 0, 0.10 * Math.sin(TAU * p - 0.4)];
  return s;
}

function sampleGreetingWave(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.18, 0.20);
  // Three crisp friendly waves across hold section [0.16..0.84].
  const wPhase = clamp((p - 0.16) / 0.68, 0, 1);
  const wave = env * Math.sin(wPhase * TAU * 3);

  s.hips = [0, 0.03 * env, -0.025 * env];
  s.spine = [-0.02 * env, -0.02 * env, 0.025 * env];
  s.chest = [-0.04 * env, 0.04 * env, 0.02 * env];
  s.head = [-0.03 * env, -0.04 * env, -0.10 * env + 0.03 * wave];
  s.shoulderR = [-0.04 * env, 0, 0.075 + 0.08 * env];

  const waveArm: ArmTargetSpec = {
    target: v3(-0.295 + 0.062 * wave, 1.565 + 0.015 * Math.abs(wave), 0.125),
    elbowHint: v3(-0.95, -0.25, 0.10),
    handDir: v3(-0.22 + 0.34 * wave, 0.94, 0.08),
    handBack: v3(0.06, -0.06, -0.99),
    fingers: { ...OPEN_FINGERS },
  };
  s.armR = blendArm(s.armR, waveArm, env);
  s.armL.target = v3(0.258, 1.002 + 0.01 * Math.abs(wave), 0.032);

  s.braidL = [0.02 * env, 0, 0.03 * wave];
  s.braidR = [0.02 * env, 0, 0.04 * wave];
  s.braidTipR = [0.03 * env, 0, 0.06 * wave];
  return s;
}

function sampleSleepyYawn(p: number): PoseSpec {
  const s = neutralPose();
  const env = envelope(p, 0.24, 0.26);
  const yawnPeak = smoothstep(0.22, 0.42, p) * (1 - smoothstep(0.60, 0.80, p));
  const drowsyNod = smoothstep(0.70, 0.84, p) * (1 - smoothstep(0.86, 1.0, p));

  s.hips = [0.02 * env, 0, 0.025 * env];
  s.spine = [-0.06 * yawnPeak + 0.04 * drowsyNod, 0, -0.02 * env];
  s.chest = [-0.09 * yawnPeak + 0.04 * drowsyNod, 0, -0.02 * env];
  s.neck = [-0.05 * yawnPeak + 0.06 * drowsyNod, 0, 0.03 * env];
  s.head = [-0.13 * yawnPeak + 0.16 * drowsyNod, 0.04 * env, 0.09 * env];
  s.shoulderL = [0, 0, -0.075 - 0.11 * yawnPeak];
  s.shoulderR = [0.04 * env, 0, 0.075 + 0.05 * env];

  // Right hand covers mouth gently while left arm does a small drowsy side stretch.
  const mouthHand: ArmTargetSpec = {
    target: v3(-0.042, 1.495, 0.132),
    elbowHint: v3(-0.68, -0.68, 0.34),
    handDir: v3(0.40, 0.89, -0.22),
    // Back of hand faces camera (+Z) so palm faces mouth (-Z).
    handBack: v3(-0.20, 0.14, 0.97),
    fingers: { Thumb: 0.20, Index: 0.26, Middle: 0.28, Ring: 0.32, Little: 0.38 },
  };
  const sleepyStretchL: ArmTargetSpec = {
    target: v3(0.32, 1.42, 0.05),
    elbowHint: v3(0.92, -0.35, -0.10),
    handDir: v3(0.48, 0.86, 0.16),
    handBack: v3(0.24, -0.10, -0.96),
    fingers: { ...OPEN_FINGERS },
  };
  s.armR = blendArm(s.armR, mouthHand, env * (0.35 + 0.65 * yawnPeak));
  s.armL = blendArm(s.armL, sleepyStretchL, yawnPeak * 0.72);

  const knee = 0.06 * env;
  s.thighL = [-knee * 0.5, 0, 0];
  s.shinL = [knee, 0, 0];
  s.footL = [-knee * 0.5, 0, 0];
  s.thighR = [-knee * 0.5, 0, 0];
  s.shinR = [knee, 0, 0];
  s.footR = [-knee * 0.5, 0, 0];

  s.braidL = [0.06 * yawnPeak, 0, 0.05 * yawnPeak];
  s.braidR = [0.06 * yawnPeak, 0, -0.05 * yawnPeak];
  return s;
}

const SAMPLERS: Record<AutoExtraPoseName, (p: number) => PoseSpec> = {
  RelaxedIdle: sampleRelaxedIdle,
  PeaceSign: samplePeaceSign,
  HandsOnHips: sampleHandsOnHips,
  Salute: sampleSalute,
  Bow: sampleBow,
  HeartCheer: sampleHeartCheer,
  CatPaws: sampleCatPaws,
  ShyFidget: sampleShyFidget,
  DeepThink: sampleDeepThink,
  LookAround: sampleLookAround,
  CozyStretch: sampleCozyStretch,
  HappyBounce: sampleHappyBounce,
  VictorySpin: sampleVictorySpin,
  DanceSway: sampleDanceSway,
  GreetingWave: sampleGreetingWave,
  SleepyYawn: sampleSleepyYawn,
};

export function buildProceduralAutoClips(root: ThreeObject3D): Map<string, ThreeAnimationClip> {
  const rig = buildRigSnapshot(root);
  const clips = new Map<string, ThreeAnimationClip>();
  for (const meta of AUTO_POSE_CATALOG) {
    clips.set(meta.id, bakeClip(meta.id, meta.durationSec, rig, SAMPLERS[meta.id]));
  }
  return clips;
}
