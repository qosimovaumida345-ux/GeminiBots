import React, { useEffect, useRef, useState } from 'react';

export type BotShape =
  | 'orb'
  | 'squircle'
  | 'pebble'
  | 'capsule'
  | 'gem'
  | 'crystal'
  | 'dome'
  | 'cloud'
  | 'clover'
  | 'star'
  | 'teardrop'
  | 'shield';

export type BotFinish =
  | 'gemini_rainbow'
  | 'obsidian_prism'
  | 'cobalt_glass'
  | 'violet_nebula'
  | 'emerald_crystal'
  | 'sunset_coral'
  | 'ceramic_pearl';

export type BotMood =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'working'
  | 'happy'
  | 'waiting'
  | 'error';

export interface BotAvatarConfig {
  shape: BotShape;
  finish: BotFinish;
}

export const BOT_SHAPES: { id: BotShape; label: string; index: number }[] = [
  { id: 'orb', label: 'Orb (Sfera)', index: 0 },
  { id: 'squircle', label: 'Squircle', index: 1 },
  { id: 'pebble', label: 'Pebble (Tosh)', index: 2 },
  { id: 'capsule', label: 'Kapsula', index: 3 },
  { id: 'gem', label: 'Gem (Qirrali)', index: 4 },
  { id: 'crystal', label: 'Kristall', index: 5 },
  { id: 'dome', label: 'Gumbaz', index: 6 },
  { id: 'cloud', label: 'Bulut', index: 7 },
  { id: 'clover', label: 'Beda', index: 8 },
  { id: 'star', label: 'Yulduz', index: 9 },
  { id: 'teardrop', label: 'Tomchi', index: 10 },
  { id: 'shield', label: 'Qalqon', index: 11 },
];

export const BOT_FINISHES: {
  id: BotFinish;
  label: string;
  swatch: string;
  index: number;
}[] = [
  {
    id: 'gemini_rainbow',
    label: 'Gemini Rainbow',
    swatch: 'conic-gradient(from 45deg, #4285f4, #06b6d4, #34a853, #fbbc05, #ec4899, #8b5cf6, #4285f4)',
    index: 0,
  },
  {
    id: 'obsidian_prism',
    label: 'Obsidian Prizma',
    swatch: 'linear-gradient(135deg, #161820 45%, #4285f4 78%, #ec4899 100%)',
    index: 1,
  },
  {
    id: 'cobalt_glass',
    label: 'Kobalt Shisha',
    swatch: 'linear-gradient(135deg, #2563eb, #38bdf8)',
    index: 2,
  },
  {
    id: 'violet_nebula',
    label: 'Binafsha Nebula',
    swatch: 'linear-gradient(135deg, #7c3aed, #ec4899)',
    index: 3,
  },
  {
    id: 'emerald_crystal',
    label: 'Zumrad Kristall',
    swatch: 'linear-gradient(135deg, #059669, #22d3ee)',
    index: 4,
  },
  {
    id: 'sunset_coral',
    label: 'Koral Quyosh',
    swatch: 'linear-gradient(135deg, #f97316, #ec4899)',
    index: 5,
  },
  {
    id: 'ceramic_pearl',
    label: 'Pearl Keramika',
    swatch: 'linear-gradient(135deg, #e2e8f0, #93c5fd, #d8b4fe)',
    index: 6,
  },
];

const MOOD_INDEX: Record<BotMood, number> = {
  idle: 0,
  listening: 1,
  thinking: 2,
  working: 3,
  happy: 4,
  waiting: 5,
  error: 6,
};

export function getDefaultAvatarForBot(botId: string, role?: string): BotAvatarConfig {
  if (botId === 'bot_koordinator' || role === 'coordinator') {
    return { shape: 'orb', finish: 'gemini_rainbow' };
  }
  if (botId === 'bot_builder' || role === 'builder') {
    return { shape: 'squircle', finish: 'obsidian_prism' };
  }
  if (botId === 'bot_reviewer' || role === 'reviewer') {
    return { shape: 'gem', finish: 'cobalt_glass' };
  }
  if (botId === 'bot_researcher' || role === 'researcher') {
    return { shape: 'crystal', finish: 'violet_nebula' };
  }
  if (botId === 'bot_release' || role === 'release') {
    return { shape: 'shield', finish: 'emerald_crystal' };
  }
  let hash = 0;
  for (let i = 0; i < botId.length; i++) {
    hash = (hash * 31 + botId.charCodeAt(i)) >>> 0;
  }
  return {
    shape: BOT_SHAPES[hash % BOT_SHAPES.length].id,
    finish: BOT_FINISHES[(hash >> 3) % BOT_FINISHES.length].id,
  };
}

const VERT_SRC = `#version 300 es
void main() {
  vec2 pos[4] = vec2[](
    vec2(-1.0, -1.0),
    vec2( 1.0, -1.0),
    vec2(-1.0,  1.0),
    vec2( 1.0,  1.0)
  );
  gl_Position = vec4(pos[gl_VertexID], 0.0, 1.0);
}`;

const FRAG_SRC = `#version 300 es
precision highp float;

uniform vec2 uRes;
uniform float uTime;
uniform int uShape;
uniform int uFinish;
uniform int uMood;
uniform vec2 uRot;
uniform vec2 uLook;
uniform float uBlink;
uniform float uSquash;

out vec4 fragColor;

const float PI = 3.14159265;

mat2 rot2(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

float smax(float a, float b, float k) {
  return -smin(-a, -b, k);
}

float sdRoundBox(vec3 p, vec3 b, float r) {
  vec3 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}

float sdCapsule(vec3 p, vec3 a, vec3 b, float r) {
  vec3 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) - r;
}

float sdEllipsoid(vec3 p, vec3 r) {
  float k0 = length(p / r);
  float k1 = length(p / (r * r));
  return k0 * (k0 - 1.0) / max(k1, 1e-4);
}

float sdOctahedron(vec3 p, float s) {
  vec3 q = abs(p);
  return (q.x + q.y + q.z - s) * 0.57735027;
}

float sdHexPrism(vec3 p, vec2 h) {
  const vec3 k = vec3(-0.8660254, 0.5, 0.57735);
  vec3 q = abs(p);
  q.xy -= 2.0 * min(dot(k.xy, q.xy), 0.0) * k.xy;
  vec2 d = vec2(
    length(q.xy - vec2(clamp(q.x, -k.z * h.x, k.z * h.x), h.x)) * sign(q.y - h.x),
    q.z - h.y
  );
  return min(max(d.x, d.y), 0.0) + length(max(d, 0.0));
}

float sdSegment2(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);
  return length(pa - ba * h);
}

vec3 toLocal(vec3 wp) {
  vec3 p = wp;
  p.xz *= rot2(-uRot.x);
  p.yz *= rot2(-uRot.y);
  float sy = 1.0 + uSquash * 0.24;
  float sxz = 1.0 - uSquash * 0.12;
  p.y /= sy;
  p.xz /= sxz;
  return p;
}

float mapShape(vec3 p) {
  if (uShape == 0) {
    // Signature Gemini Orb
    return length(p) - 0.62;
  } else if (uShape == 1) {
    // Tactile rounded Squircle
    return sdRoundBox(p, vec3(0.39, 0.39, 0.32), 0.20);
  } else if (uShape == 2) {
    // River Pebble
    float d = sdEllipsoid(p, vec3(0.64, 0.54, 0.50));
    return d + 0.025 * sin(p.x * 3.2) * cos(p.y * 2.4);
  } else if (uShape == 3) {
    // Pill Capsule
    return sdCapsule(p, vec3(0.0, -0.17, 0.0), vec3(0.0, 0.17, 0.0), 0.48);
  } else if (uShape == 4) {
    // Cut Gem (filleted octahedron)
    vec3 q = p;
    q.z *= 1.18;
    return smax(sdOctahedron(q, 0.78) - 0.07, abs(p.z) - 0.44, 0.14);
  } else if (uShape == 5) {
    // Hex Crystal
    vec3 q = p;
    q.xy *= rot2(0.18);
    return sdHexPrism(q, vec2(0.50, 0.34)) - 0.09;
  } else if (uShape == 6) {
    // Soft Dome
    float sp = length(p + vec3(0.0, 0.05, 0.0)) - 0.63;
    float cut = -p.y - 0.46;
    return smax(sp, cut, 0.12);
  } else if (uShape == 7) {
    // Cloud silhouette
    float d1 = length(p - vec3(0.0, 0.13, 0.0)) - 0.40;
    float d2 = length(p - vec3(-0.29, -0.06, 0.0)) - 0.34;
    float d3 = length(p - vec3(0.29, -0.06, 0.0)) - 0.34;
    float d4 = sdRoundBox(p - vec3(0.0, -0.14, 0.0), vec3(0.30, 0.16, 0.24), 0.16);
    return smin(smin(d1, d2, 0.16), smin(d3, d4, 0.16), 0.16);
  } else if (uShape == 8) {
    // Four-leaf Clover
    float k = 0.16;
    float a = length(p - vec3( 0.23,  0.23, 0.0)) - 0.36;
    float b = length(p - vec3(-0.23,  0.23, 0.0)) - 0.36;
    float c = length(p - vec3( 0.23, -0.23, 0.0)) - 0.36;
    float d = length(p - vec3(-0.23, -0.23, 0.0)) - 0.36;
    float z = length(p) - 0.50;
    return smax(smin(smin(a, b, k), smin(c, d, k), k), abs(p.z) - 0.42, 0.12) * 0.85 + z * 0.15;
  } else if (uShape == 9) {
    // Four-point Gemini Sparkle Star
    float h = sdEllipsoid(p, vec3(0.68, 0.27, 0.36));
    float v = sdEllipsoid(p, vec3(0.27, 0.68, 0.36));
    float c = length(p) - 0.45;
    return smin(smin(h, v, 0.16), c, 0.14);
  } else if (uShape == 10) {
    // Sculptural Teardrop
    vec3 q = p - vec3(0.0, -0.04, 0.0);
    float taper = clamp(1.0 + q.y * 0.58, 0.42, 1.32);
    q.xz *= taper;
    return sdEllipsoid(q, vec3(0.55, 0.63, 0.52)) * 0.72;
  } else {
    // Shield
    vec3 q = p;
    float w = 0.44 - smoothstep(0.05, -0.60, q.y) * 0.24;
    q.x *= 0.44 / max(w, 0.18);
    return sdRoundBox(q, vec3(0.32, 0.43, 0.26), 0.15) * 0.78;
  }
}

float sceneDist(vec3 wp) {
  return mapShape(toLocal(wp)) * 0.86;
}

vec3 calcNormal(vec3 wp) {
  const float e = 0.0022;
  vec2 h = vec2(e, -e);
  return normalize(
    h.xyy * sceneDist(wp + h.xyy) +
    h.yyx * sceneDist(wp + h.yyx) +
    h.yxy * sceneDist(wp + h.yxy) +
    h.xxx * sceneDist(wp + h.xxx)
  );
}

vec3 rainbowSpectrum(float ang) {
  // Smooth Gemini Bots rainbow: Gold -> Orange -> Magenta -> Royal Blue -> Cyan -> Emerald -> Gold
  vec3 c0 = vec3(0.98, 0.79, 0.08); // amber
  vec3 c1 = vec3(0.96, 0.34, 0.22); // coral orange
  vec3 c2 = vec3(0.92, 0.28, 0.62); // magenta pink
  vec3 c3 = vec3(0.36, 0.40, 0.98); // royal violet-blue
  vec3 c4 = vec3(0.05, 0.65, 0.96); // bright sky blue
  vec3 c5 = vec3(0.10, 0.80, 0.58); // mint emerald
  float t = fract(ang / (2.0 * PI)) * 6.0;
  float i = floor(t);
  float f = smoothstep(0.0, 1.0, fract(t));
  if (i < 1.0) return mix(c0, c1, f);
  if (i < 2.0) return mix(c1, c2, f);
  if (i < 3.0) return mix(c2, c3, f);
  if (i < 4.0) return mix(c3, c4, f);
  if (i < 5.0) return mix(c4, c5, f);
  return mix(c5, c0, f);
}

vec3 finishColor(vec3 lp, vec3 ln, float fresnel) {
  float sw = uTime * (uMood == 2 ? 0.65 : 0.22);
  float ang = atan(lp.y * 0.9 + ln.y * 0.4, -lp.x * 0.9 - ln.x * 0.4) + 2.35 + sw * 0.35;
  vec3 rainbow = rainbowSpectrum(ang);

  if (uFinish == 0) {
    // Gemini Rainbow iridescent glossy
    vec3 rim = rainbowSpectrum(ang + 1.1) * 0.35;
    return mix(rainbow, clamp(rainbow + rim, 0.0, 1.0), fresnel * 0.75);
  } else if (uFinish == 1) {
    // Obsidian Prism: deep carbon core with iridescent Gemini Fresnel rim
    vec3 base = vec3(0.09, 0.10, 0.14);
    vec3 edge = rainbow * (0.55 + 0.75 * pow(fresnel, 1.3));
    return mix(base, edge, pow(fresnel, 1.55) * 0.92);
  } else if (uFinish == 2) {
    // Cobalt Glass
    vec3 deep = vec3(0.08, 0.26, 0.78);
    vec3 bright = vec3(0.24, 0.74, 0.98);
    return mix(deep, bright, 0.35 + 0.55 * fresnel + 0.2 * ln.y);
  } else if (uFinish == 3) {
    // Violet Nebula
    vec3 deep = vec3(0.28, 0.12, 0.62);
    vec3 rose = vec3(0.92, 0.32, 0.66);
    return mix(deep, rose, 0.35 + 0.45 * sin(lp.x * 2.2 + lp.y * 2.0 + sw) * 0.5 + 0.35 * fresnel);
  } else if (uFinish == 4) {
    // Emerald Crystal
    vec3 deep = vec3(0.04, 0.48, 0.36);
    vec3 aqua = vec3(0.20, 0.88, 0.76);
    return mix(deep, aqua, 0.30 + 0.60 * fresnel + 0.18 * ln.y);
  } else if (uFinish == 5) {
    // Sunset Coral
    vec3 warm = vec3(0.95, 0.44, 0.16);
    vec3 pink = vec3(0.92, 0.25, 0.56);
    return mix(warm, pink, clamp(0.5 - lp.y * 0.7 + fresnel * 0.4, 0.0, 1.0));
  } else {
    // Ceramic Pearl
    vec3 ivory = vec3(0.86, 0.88, 0.93);
    vec3 tint = rainbow * 0.22 + vec3(0.75, 0.82, 0.96);
    return mix(ivory, tint, 0.25 + 0.45 * fresnel);
  }
}

float eyeShapeDist(vec2 q, int isRight) {
  if (uMood == 4 && uBlink < 0.55) {
    // Happy crescent arch ^ ^
    float archY = -0.055 * cos(clamp(q.x / 0.085, -1.0, 1.0) * PI * 0.5);
    vec2 qp = vec2(q.x, q.y - archY);
    return sdSegment2(qp, vec2(-0.062, -0.032), vec2(0.062, -0.032)) - 0.022;
  }

  float w = 0.050;
  float h = 0.098;
  float tilt = -0.22;

  if (uMood == 1) {
    // Listening: slightly wider awake eyes
    w = 0.056;
    h = 0.112;
    tilt = -0.18;
  } else if (uMood == 2) {
    // Thinking: contemplative squint + slight upward glance
    w = 0.056;
    h = 0.062;
    tilt = -0.12;
  } else if (uMood == 3) {
    // Working: focused sleek bars
    w = 0.060;
    h = 0.055;
    tilt = 0.0;
  } else if (uMood == 5) {
    // Waiting / curious: asymmetric right squint
    if (isRight == 1) {
      h = 0.062;
      w = 0.055;
    } else {
      h = 0.112;
    }
    tilt = -0.16;
  } else if (uMood == 6) {
    // Error: inward determined/concerned brows
    tilt = isRight == 1 ? 0.34 : -0.34;
    w = 0.058;
    h = 0.068;
  }

  h = mix(h, 0.006, clamp(uBlink, 0.0, 1.0));
  vec2 qr = q * rot2(tilt);
  float halfExt = max(0.0, h - w);
  return sdSegment2(qr, vec2(0.0, -halfExt), vec2(0.0, halfExt)) - w;
}

void main() {
  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / min(uRes.x, uRes.y);

  float bob = sin(uTime * 2.1) * 0.036;
  vec3 ro = vec3(0.0, 0.06 - bob, 3.05);
  vec3 rd = normalize(vec3(uv, -1.78));

  float t = 0.0;
  float d = 0.0;
  bool hit = false;
  for (int i = 0; i < 64; i++) {
    vec3 wp = ro + rd * t;
    d = sceneDist(wp);
    if (d < 0.0016) {
      hit = true;
      break;
    }
    t += d;
    if (t > 5.5) break;
  }

  if (!hit) {
    // Grounded contact shadow on invisible studio floor
    if (rd.y < -0.02) {
      float tp = (-0.82 - ro.y) / rd.y;
      if (tp > 0.0 && tp < 6.0) {
        vec3 sp = ro + rd * tp;
        float r2 = dot(sp.xz, sp.xz);
        float sh = exp(-r2 * 4.2) * (1.0 - smoothstep(0.65, 1.15, sqrt(r2)));
        float a = sh * 0.32;
        fragColor = vec4(0.0, 0.0, 0.0, a);
        return;
      }
    }
    fragColor = vec4(0.0);
    return;
  }

  vec3 wp = ro + rd * t;
  vec3 n = calcNormal(wp);
  vec3 v = -rd;
  vec3 lp = toLocal(wp);
  vec3 ln = normalize(toLocal(wp + n * 0.02) - lp);

  // Subtle multi-sample AO along normal
  float ao = clamp(
    0.58 + 0.42 * (sceneDist(wp + n * 0.14) / 0.14),
    0.35,
    1.0
  );

  float fresnel = pow(1.0 - max(dot(n, v), 0.0), 2.4);
  vec3 baseCol = finishColor(lp, ln, fresnel);

  // Studio 3-point lighting
  vec3 keyDir = normalize(vec3(-0.48, 0.78, 0.66));
  vec3 fillDir = normalize(vec3(0.70, -0.15, 0.45));
  vec3 rimDir = normalize(vec3(0.0, 0.65, -0.75));

  float keyDiff = max(dot(n, keyDir), 0.0);
  float fillDiff = max(dot(n, fillDir), 0.0);
  float wrapDiff = max((dot(n, keyDir) + 0.45) / 1.45, 0.0);

  vec3 hKey = normalize(keyDir + v);
  float specKey = pow(max(dot(n, hKey), 0.0), 42.0) * 0.58;
  float rimLight = pow(max(dot(n, rimDir), 0.0), 2.5) * 0.25 + fresnel * 0.42;

  vec3 lit = baseCol * (0.42 * ao + 0.68 * wrapDiff + 0.18 * fillDiff)
           + vec3(1.0, 0.99, 0.97) * (specKey + keyDiff * 0.08)
           + mix(baseCol, vec3(0.85, 0.93, 1.0), 0.45) * rimLight;

  if (uMood == 6) {
    // Error mood subtle warm coral rim pulse
    lit += vec3(0.95, 0.25, 0.25) * fresnel * 0.35;
  } else if (uMood == 2 || uMood == 3) {
    // Thinking/working subtle cyan-violet iridescent rim shimmer
    lit += vec3(0.42, 0.72, 1.0) * fresnel * (0.18 + 0.12 * sin(uTime * 4.0));
  }

  // Expressive white pill eyes projected onto front 3D surface
  if (lp.z > 0.06 && ln.z > 0.08) {
    vec2 gaze = uLook * 0.10;
    vec2 faceP = lp.xy - gaze;
    vec2 leftCenter = vec2(-0.145, 0.05);
    vec2 rightCenter = vec2(0.145, 0.05);
    float dL = eyeShapeDist(faceP - leftCenter, 0);
    float dR = eyeShapeDist(faceP - rightCenter, 1);
    float eyeDist = min(dL, dR);

    float frontFade = smoothstep(0.06, 0.26, lp.z) * smoothstep(0.08, 0.30, ln.z);
    // Soft socket shadow around the eye pill for 3D depth on light finishes
    float socket = smoothstep(0.036, 0.0, eyeDist) * 0.24 * frontFade;
    lit *= (1.0 - socket);

    float eyeAlpha = (1.0 - smoothstep(-0.008, 0.008, eyeDist)) * frontFade;
    // Slight studio reflection inside the white eye pill
    vec3 eyeWhite = vec3(0.97, 0.98, 1.0) + vec3(0.03) * specKey;
    lit = mix(lit, eyeWhite, eyeAlpha);
  }

  // Soft edge AA by view angle fade on grazing boundary
  float aa = smoothstep(0.0, 0.04, max(dot(n, v), 0.001));
  lit = pow(clamp(lit, 0.0, 1.0), vec3(0.95));
  fragColor = vec4(lit * aa, aa);
}`;

function drawFallback2D(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  finish: BotFinish,
  mood: BotMood,
  blink: number,
  lookX: number,
  lookY: number,
  time: number,
) {
  ctx.clearRect(0, 0, w, h);
  const cx = w * 0.5;
  const cy = h * 0.48 + Math.sin(time * 2.1) * h * 0.025;
  const r = Math.min(w, h) * 0.36;

  // Contact shadow
  ctx.save();
  ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
  ctx.beginPath();
  ctx.ellipse(cx, h * 0.88, r * 0.72, r * 0.14, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Body gradient
  const grad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
  if (finish === 'gemini_rainbow') {
    grad.addColorStop(0.0, '#facc15');
    grad.addColorStop(0.28, '#f97316');
    grad.addColorStop(0.54, '#ec4899');
    grad.addColorStop(0.78, '#4285f4');
    grad.addColorStop(1.0, '#06b6d4');
  } else if (finish === 'obsidian_prism') {
    grad.addColorStop(0.0, '#2a2f3d');
    grad.addColorStop(0.65, '#161820');
    grad.addColorStop(1.0, '#4285f4');
  } else if (finish === 'cobalt_glass') {
    grad.addColorStop(0, '#38bdf8');
    grad.addColorStop(1, '#1d4ed8');
  } else if (finish === 'violet_nebula') {
    grad.addColorStop(0, '#ec4899');
    grad.addColorStop(1, '#6d28d9');
  } else if (finish === 'emerald_crystal') {
    grad.addColorStop(0, '#22d3ee');
    grad.addColorStop(1, '#047857');
  } else if (finish === 'sunset_coral') {
    grad.addColorStop(0, '#fb923c');
    grad.addColorStop(1, '#db2777');
  } else {
    grad.addColorStop(0, '#f1f5f9');
    grad.addColorStop(1, '#a5b4fc');
  }

  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = grad;
  ctx.fill();

  // Studio specular highlight
  const spec = ctx.createRadialGradient(
    cx - r * 0.35,
    cy - r * 0.38,
    r * 0.04,
    cx - r * 0.25,
    cy - r * 0.25,
    r * 0.8,
  );
  spec.addColorStop(0, 'rgba(255,255,255,0.42)');
  spec.addColorStop(1, 'rgba(255,255,255,0.0)');
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = spec;
  ctx.fill();

  // Two pill eyes
  const gx = lookX * r * 0.16;
  const gy = -lookY * r * 0.16;
  const eyeOffset = r * 0.26;
  const eyeW = r * 0.16;
  const eyeHBase = mood === 'working' || mood === 'thinking' ? r * 0.20 : r * 0.32;
  const eyeH = Math.max(r * 0.04, eyeHBase * (1 - blink * 0.88));

  ctx.fillStyle = '#ffffff';
  for (const sign of [-1, 1]) {
    ctx.save();
    ctx.translate(cx + sign * eyeOffset + gx, cy - r * 0.08 + gy);
    ctx.rotate(-0.18);
    ctx.beginPath();
    ctx.roundRect(-eyeW / 2, -eyeH / 2, eyeW, eyeH, eyeW / 2);
    ctx.fill();
    ctx.restore();
  }
}

export interface GeminiBot3DProps {
  shape?: BotShape;
  finish?: BotFinish;
  mood?: BotMood;
  size?: number;
  interactive?: boolean;
  turntable?: boolean;
  className?: string;
  label?: string;
  onClick?: () => void;
}

export const GeminiBot3D: React.FC<GeminiBot3DProps> = ({
  shape = 'orb',
  finish = 'gemini_rainbow',
  mood = 'idle',
  size = 128,
  interactive = false,
  turntable = false,
  className = '',
  label,
  onClick,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const propsRef = useRef({ shape, finish, mood, interactive, turntable });
  propsRef.current = { shape, finish, mood, interactive, turntable };

  const stateRef = useRef({
    targetYaw: 0.16,
    targetPitch: 0.08,
    yaw: 0.16,
    pitch: 0.08,
    lookX: 0.1,
    lookY: 0.04,
    blinkTimer: 1.8,
    blinkProgress: 0,
    squash: 0,
    squashVel: 0,
    dragging: false,
    lastPtrX: 0,
    lastPtrY: 0,
    visible: true,
    reducedMotion: false,
  });

  const [fallback2d, setFallback2d] = useState(false);

  // Track reduced-motion setting dynamically
  useEffect(() => {
    const syncMotion = () => {
      const domReduced =
        document.documentElement.getAttribute('data-reduced-motion') === 'true';
      const mqReduced =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      stateRef.current.reducedMotion = domReduced || mqReduced;
    };
    syncMotion();
    const obs = new MutationObserver(syncMotion);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-reduced-motion'],
    });
    return () => obs.disconnect();
  }, []);

  // Mouse gaze tracking for hero / interactive mascots
  useEffect(() => {
    if (!interactive || turntable) return;
    const onMove = (e: PointerEvent) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const dx = Math.max(-1, Math.min(1, (e.clientX - cx) / 280));
      const dy = Math.max(-1, Math.min(1, -(e.clientY - cy) / 240));
      stateRef.current.targetYaw = dx * 0.42;
      stateRef.current.targetPitch = dy * 0.26;
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => window.removeEventListener('pointermove', onMove);
  }, [interactive, turntable]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const io = new IntersectionObserver(
      (entries) => {
        stateRef.current.visible = entries[0]?.isIntersecting ?? true;
      },
      { threshold: 0.05 },
    );
    io.observe(canvas);

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pxW = Math.round(size * dpr);
    const pxH = Math.round(size * dpr);
    canvas.width = pxW;
    canvas.height = pxH;

    let gl: WebGL2RenderingContext | null = null;
    let prog: WebGLProgram | null = null;
    let vao: WebGLVertexArrayObject | null = null;
    let ctx2d: CanvasRenderingContext2D | null = null;

    try {
      gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        powerPreference: 'default',
      });
    } catch {
      gl = null;
    }

    if (gl) {
      const compile = (type: number, src: string) => {
        const s = gl!.createShader(type);
        if (!s) return null;
        gl!.shaderSource(s, src);
        gl!.compileShader(s);
        if (!gl!.getShaderParameter(s, gl!.COMPILE_STATUS)) {
          gl!.deleteShader(s);
          return null;
        }
        return s;
      };
      const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
      const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
      if (vs && fs) {
        const p = gl.createProgram();
        if (p) {
          gl.attachShader(p, vs);
          gl.attachShader(p, fs);
          gl.linkProgram(p);
          if (gl.getProgramParameter(p, gl.LINK_STATUS)) {
            prog = p;
            vao = gl.createVertexArray();
          } else {
            gl.deleteProgram(p);
          }
        }
      }
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
    }

    if (!gl || !prog || !vao) {
      gl = null;
      ctx2d = canvas.getContext('2d');
      setFallback2d(true);
    } else {
      setFallback2d(false);
    }

    const uRes = gl && prog ? gl.getUniformLocation(prog, 'uRes') : null;
    const uTime = gl && prog ? gl.getUniformLocation(prog, 'uTime') : null;
    const uShape = gl && prog ? gl.getUniformLocation(prog, 'uShape') : null;
    const uFinish = gl && prog ? gl.getUniformLocation(prog, 'uFinish') : null;
    const uMood = gl && prog ? gl.getUniformLocation(prog, 'uMood') : null;
    const uRot = gl && prog ? gl.getUniformLocation(prog, 'uRot') : null;
    const uLook = gl && prog ? gl.getUniformLocation(prog, 'uLook') : null;
    const uBlink = gl && prog ? gl.getUniformLocation(prog, 'uBlink') : null;
    const uSquash = gl && prog ? gl.getUniformLocation(prog, 'uSquash') : null;

    let rafId = 0;
    let prevMs = performance.now();
    const startMs = prevMs;

    const renderFrame = (nowMs: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - prevMs) / 1000));
      prevMs = nowMs;
      const elapsed = (nowMs - startMs) / 1000;
      const st = stateRef.current;
      const { shape: curShape, finish: curFinish, mood: curMood } = propsRef.current;

      // Natural blinking cadence
      st.blinkTimer -= dt;
      if (st.blinkTimer <= 0) {
        st.blinkProgress += dt * 7.5;
        if (st.blinkProgress >= Math.PI) {
          st.blinkProgress = 0;
          st.blinkTimer = 2.4 + (Math.sin(elapsed * 3.7) * 0.5 + 0.5) * 2.8;
        }
      }
      const blinkAmt = st.blinkProgress > 0 ? Math.sin(st.blinkProgress) : 0;

      // Elastic squash spring
      st.squashVel += (-st.squash * 28.0 - st.squashVel * 7.5) * dt;
      st.squash += st.squashVel * dt;

      // Target rotation + mood gaze
      let aimX = st.targetYaw;
      let aimY = st.targetPitch;
      if (curMood === 'thinking') {
        aimX += 0.24 * Math.sin(elapsed * 1.1);
        aimY = 0.22;
      } else if (curMood === 'waiting') {
        aimX = Math.sin(elapsed * 1.5) * 0.14;
        aimY = 0.1;
      } else if (curMood === 'working') {
        aimX = Math.sin(elapsed * 3.0) * 0.08;
        aimY = -0.05;
      }

      if (!st.dragging && propsRef.current.turntable && !st.reducedMotion) {
        st.targetYaw += dt * 0.48;
      }

      const damp = st.reducedMotion ? 1.0 : Math.min(1, dt * 8.5);
      st.yaw += (aimX - st.yaw) * damp;
      st.pitch += (aimY - st.pitch) * damp;
      st.lookX += (Math.max(-0.8, Math.min(0.8, aimX * 1.4)) - st.lookX) * damp;
      st.lookY += (Math.max(-0.8, Math.min(0.8, aimY * 1.4)) - st.lookY) * damp;

      const shapeIdx = BOT_SHAPES.find((s) => s.id === curShape)?.index ?? 0;
      const finishIdx = BOT_FINISHES.find((f) => f.id === curFinish)?.index ?? 0;
      const moodIdx = MOOD_INDEX[curMood] ?? 0;

      if (gl && prog && vao) {
        gl.viewport(0, 0, pxW, pxH);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(prog);
        gl.bindVertexArray(vao);
        gl.uniform2f(uRes, pxW, pxH);
        gl.uniform1f(uTime, st.reducedMotion ? 0.5 : elapsed);
        gl.uniform1i(uShape, shapeIdx);
        gl.uniform1i(uFinish, finishIdx);
        gl.uniform1i(uMood, moodIdx);
        gl.uniform2f(uRot, st.yaw, st.pitch);
        gl.uniform2f(uLook, st.lookX, st.lookY);
        gl.uniform1f(uBlink, blinkAmt);
        gl.uniform1f(uSquash, st.squash);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else if (ctx2d) {
        drawFallback2D(
          ctx2d,
          pxW,
          pxH,
          curFinish,
          curMood,
          blinkAmt,
          st.lookX,
          st.lookY,
          st.reducedMotion ? 0.5 : elapsed,
        );
      }
    };

    const tick = (nowMs: number) => {
      if (stateRef.current.visible) {
        renderFrame(nowMs);
      }
      if (!stateRef.current.reducedMotion) {
        rafId = requestAnimationFrame(tick);
      }
    };

    renderFrame(performance.now());
    if (!stateRef.current.reducedMotion) {
      rafId = requestAnimationFrame(tick);
    }

    return () => {
      io.disconnect();
      if (rafId) cancelAnimationFrame(rafId);
      if (gl && vao) gl.deleteVertexArray(vao);
      if (gl && prog) gl.deleteProgram(prog);
    };
  }, [size, shape, finish, mood]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (turntable) {
      stateRef.current.dragging = true;
      stateRef.current.lastPtrX = e.clientX;
      stateRef.current.lastPtrY = e.clientY;
      e.currentTarget.setPointerCapture(e.pointerId);
    } else if (interactive) {
      stateRef.current.squashVel = 4.2;
      stateRef.current.blinkProgress = 0.2;
      stateRef.current.blinkTimer = 0;
    }
    onClick?.();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!turntable || !stateRef.current.dragging) return;
    const dx = e.clientX - stateRef.current.lastPtrX;
    const dy = e.clientY - stateRef.current.lastPtrY;
    stateRef.current.lastPtrX = e.clientX;
    stateRef.current.lastPtrY = e.clientY;
    stateRef.current.targetYaw += dx * 0.014;
    stateRef.current.targetPitch = Math.max(
      -0.8,
      Math.min(0.8, stateRef.current.targetPitch - dy * 0.012),
    );
  };

  const handlePointerUp = () => {
    stateRef.current.dragging = false;
  };

  return (
    <canvas
      ref={canvasRef}
      width={size}
      height={size}
      data-testid="gemini-bot-3d"
      data-fallback-2d={String(fallback2d)}
      data-shape={shape}
      data-finish={finish}
      data-mood={mood}
      aria-label={label || 'Gemini Bot 3D'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      className={className}
      style={{
        width: size,
        height: size,
        display: 'block',
        cursor: turntable ? 'grab' : interactive ? 'pointer' : 'default',
        touchAction: turntable ? 'none' : 'auto',
        flexShrink: 0,
      }}
    />
  );
};
