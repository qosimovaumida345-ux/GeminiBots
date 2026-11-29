import React, { useEffect, useId, useRef, useState } from 'react';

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
  | 'shield'
  | 'hexagon'
  | 'prism'
  | 'cat'
  | 'fox'
  | 'bunny'
  | 'owl'
  | 'alien'
  | 'robot'
  | 'crown'
  | 'spiral';

export type BotFinish =
  | 'studio_obsidian'
  | 'titanium_slate'
  | 'ceramic_pearl'
  | 'cobalt_glass'
  | 'indigo_glass'
  | 'emerald_crystal'
  | 'bronze_satin'
  | 'gemini_rainbow'
  | 'aurora_borealis'
  | 'cyber_neon'
  | 'sunset_coral'
  | 'violet_nebula'
  | 'obsidian_prism'
  | 'sakura_rose'
  | 'gold_aurelia';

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

export const BOT_SHAPES: { id: BotShape; label: string; path: string }[] = [
  {
    id: 'orb',
    label: 'Orb',
    path: 'M60 17 A39 39 0 1 0 60 95 A39 39 0 1 0 60 17 Z',
  },
  {
    id: 'squircle',
    label: 'Squircle',
    path: 'M60 17 C86 17 99 30 99 56 C99 82 86 95 60 95 C34 95 21 82 21 56 C21 30 34 17 60 17 Z',
  },
  {
    id: 'pebble',
    label: 'Pebble',
    path: 'M60 21 C85 21 102 35 101 56 C100 78 84 91 60 91 C36 91 19 78 19 56 C19 35 35 21 60 21 Z',
  },
  {
    id: 'capsule',
    label: 'Capsule',
    path: 'M60 13 C79 13 94 28 94 47 L94 65 C94 84 79 99 60 99 C41 99 26 84 26 65 L26 47 C26 28 41 13 60 13 Z',
  },
  {
    id: 'gem',
    label: 'Gem',
    path: 'M56 15 Q60 13 64 15 L94 31 Q99 34 99 40 L99 69 Q99 75 94 78 L64 96 Q60 99 56 96 L26 78 Q21 75 21 69 L21 40 Q21 34 26 31 Z',
  },
  {
    id: 'crystal',
    label: 'Crystal',
    path: 'M60 13 L95 33 L95 78 L60 99 L25 78 L25 33 Z',
  },
  {
    id: 'dome',
    label: 'Dome',
    path: 'M21 65 C21 33 36 16 60 16 C84 16 99 33 99 65 L99 77 C99 88 90 95 78 95 L42 95 C30 95 21 88 21 77 Z',
  },
  {
    id: 'cloud',
    label: 'Cloud',
    path: 'M42 26 C52 15 70 15 80 26 C94 26 104 37 104 51 C104 61 98 69 98 72 C100 84 90 92 78 92 L42 92 C30 92 20 84 22 72 C22 69 16 61 16 51 C16 37 26 26 42 26 Z',
  },
  {
    id: 'clover',
    label: 'Clover',
    path: 'M60 22 C73 11 91 17 91 34 C106 38 108 58 95 66 C100 82 86 97 70 90 C65 99 55 99 50 90 C34 97 20 82 25 66 C12 58 14 38 29 34 C29 17 47 11 60 22 Z',
  },
  {
    id: 'star',
    label: 'Spark',
    path: 'M60 13 C68 33 78 44 103 56 C78 68 68 79 60 99 C52 79 42 68 17 56 C42 44 52 33 60 13 Z',
  },
  {
    id: 'teardrop',
    label: 'Droplet',
    path: 'M60 14 C75 31 98 48 98 68 C98 86 81 97 60 97 C39 97 22 86 22 68 C22 48 45 31 60 14 Z',
  },
  {
    id: 'shield',
    label: 'Shield',
    path: 'M24 28 C24 22 29 18 36 18 L84 18 C91 18 96 22 96 28 L96 54 C96 76 79 91 60 98 C41 91 24 76 24 54 Z',
  },
  {
    id: 'hexagon',
    label: 'Hexagon',
    path: 'M36 19 L84 19 L104 56 L84 93 L36 93 L16 56 Z',
  },
  {
    id: 'prism',
    label: 'Prism',
    path: 'M60 14 L98 45 L84 95 L36 95 L22 45 Z',
  },
  {
    id: 'cat',
    label: 'Cat',
    path: 'M28 20 Q32 14 40 24 C46 21 74 21 80 24 Q88 14 92 20 L95 45 C101 58 98 83 84 91 C71 97 49 97 36 91 C22 83 19 58 25 45 Z',
  },
  {
    id: 'fox',
    label: 'Fox',
    path: 'M24 17 Q31 15 44 26 L76 26 Q89 15 96 17 L99 49 C100 71 81 89 60 98 C39 89 20 71 21 49 Z',
  },
  {
    id: 'bunny',
    label: 'Bunny',
    path: 'M42 10 C50 10 53 22 53 28 L67 28 C67 22 70 10 78 10 C86 10 88 26 84 36 C96 44 100 62 96 77 C91 91 77 97 60 97 C43 97 29 91 24 77 C20 62 24 44 36 36 C32 26 34 10 42 10 Z',
  },
  {
    id: 'owl',
    label: 'Owl',
    path: 'M26 24 Q33 17 44 25 C51 22 69 22 76 25 Q87 17 94 24 C101 39 102 68 92 84 C82 95 70 97 60 97 C50 97 38 95 28 84 C18 68 19 39 26 24 Z',
  },
  {
    id: 'alien',
    label: 'Cosmic',
    path: 'M60 15 C84 15 101 31 101 52 C101 74 80 97 60 97 C40 97 19 74 19 52 C19 31 36 15 60 15 Z',
  },
  {
    id: 'robot',
    label: 'Mecha',
    path: 'M34 22 L86 22 Q98 22 98 34 L98 78 Q98 92 84 92 L36 92 Q22 92 22 78 L22 34 Q22 22 34 22 Z',
  },
  {
    id: 'crown',
    label: 'Crown',
    path: 'M22 32 L38 45 L60 19 L82 45 L98 32 L98 76 Q98 93 80 93 L40 93 Q22 93 22 76 Z',
  },
  {
    id: 'spiral',
    label: 'Orbit',
    path: 'M60 16 C83 14 100 32 100 54 C100 78 82 96 58 96 C34 96 18 80 18 57 C18 35 37 18 60 16 Z',
  },
];

interface FinishPalette {
  id: BotFinish;
  label: string;
  swatch: string;
  top: string;
  mid?: string;
  bottom: string;
  rim: string;
  visorFill: string;
  visorStroke: string;
  eyeColor: string;
  catchlight: string;
  animated?: boolean;
  cycleHues?: [string, string, string];
}

export const BOT_FINISHES: FinishPalette[] = [
  {
    id: 'gemini_rainbow',
    label: 'Rainbow',
    swatch: 'linear-gradient(135deg, #3B82F6, #A855F7 48%, #EC4899 78%, #10B981)',
    top: '#3B82F6',
    mid: '#A855F7',
    bottom: '#EC4899',
    rim: 'rgba(255, 255, 255, 0.55)',
    visorFill: 'rgba(11, 13, 22, 0.44)',
    visorStroke: 'rgba(255, 255, 255, 0.28)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(186, 230, 253, 0.85)',
    animated: true,
    cycleHues: ['#3B82F6', '#A855F7', '#EC4899'],
  },
  {
    id: 'aurora_borealis',
    label: 'Aurora',
    swatch: 'linear-gradient(135deg, #06B6D4, #10B981 52%, #6366F1)',
    top: '#06B6D4',
    mid: '#10B981',
    bottom: '#4F46E5',
    rim: 'rgba(167, 243, 208, 0.5)',
    visorFill: 'rgba(6, 22, 28, 0.44)',
    visorStroke: 'rgba(103, 232, 249, 0.25)',
    eyeColor: '#ECFDF5',
    catchlight: 'rgba(103, 232, 249, 0.8)',
    animated: true,
    cycleHues: ['#06B6D4', '#10B981', '#6366F1'],
  },
  {
    id: 'cyber_neon',
    label: 'Cyber Neon',
    swatch: 'linear-gradient(135deg, #00F0FF, #7C3AED 55%, #F43F5E)',
    top: '#00D9F5',
    mid: '#6D28D9',
    bottom: '#E11D48',
    rim: 'rgba(0, 240, 255, 0.55)',
    visorFill: 'rgba(8, 10, 20, 0.56)',
    visorStroke: 'rgba(0, 240, 255, 0.35)',
    eyeColor: '#67E8F9',
    catchlight: '#FFFFFF',
    animated: true,
    cycleHues: ['#00F0FF', '#8B5CF6', '#F43F5E'],
  },
  {
    id: 'sunset_coral',
    label: 'Sunset',
    swatch: 'linear-gradient(135deg, #F97316, #EC4899 55%, #7C3AED)',
    top: '#FB923C',
    mid: '#F43F5E',
    bottom: '#9333EA',
    rim: 'rgba(255, 228, 210, 0.48)',
    visorFill: 'rgba(28, 11, 20, 0.42)',
    visorStroke: 'rgba(255, 255, 255, 0.2)',
    eyeColor: '#FFF7ED',
    catchlight: 'rgba(254, 215, 170, 0.8)',
    animated: true,
    cycleHues: ['#F97316', '#EC4899', '#8B5CF6'],
  },
  {
    id: 'violet_nebula',
    label: 'Nebula',
    swatch: 'linear-gradient(135deg, #8B5CF6, #D946EF 55%, #3B82F6)',
    top: '#8B5CF6',
    mid: '#D946EF',
    bottom: '#3B82F6',
    rim: 'rgba(233, 213, 255, 0.48)',
    visorFill: 'rgba(18, 9, 34, 0.45)',
    visorStroke: 'rgba(216, 180, 254, 0.26)',
    eyeColor: '#FAF5FF',
    catchlight: 'rgba(240, 171, 252, 0.85)',
    animated: true,
    cycleHues: ['#8B5CF6', '#EC4899', '#38BDF8'],
  },
  {
    id: 'sakura_rose',
    label: 'Sakura',
    swatch: 'linear-gradient(135deg, #FDA4AF, #EC4899)',
    top: '#FBCFE8',
    mid: '#F472B6',
    bottom: '#DB2777',
    rim: 'rgba(255, 255, 255, 0.56)',
    visorFill: 'rgba(46, 12, 28, 0.36)',
    visorStroke: 'rgba(255, 255, 255, 0.25)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 241, 242, 0.85)',
  },
  {
    id: 'gold_aurelia',
    label: 'Solar Gold',
    swatch: 'linear-gradient(135deg, #FDE047, #F59E0B 55%, #B45309)',
    top: '#FDE047',
    mid: '#F59E0B',
    bottom: '#B45309',
    rim: 'rgba(254, 249, 195, 0.6)',
    visorFill: 'rgba(30, 20, 6, 0.46)',
    visorStroke: 'rgba(254, 240, 138, 0.28)',
    eyeColor: '#FEFCE8',
    catchlight: 'rgba(255, 255, 255, 0.8)',
  },
  {
    id: 'obsidian_prism',
    label: 'Prism',
    swatch: 'linear-gradient(135deg, #1E293B, #0F172A 55%, #38BDF8)',
    top: '#334155',
    mid: '#1E293B',
    bottom: '#0F172A',
    rim: 'rgba(56, 189, 248, 0.58)',
    visorFill: 'rgba(4, 8, 18, 0.62)',
    visorStroke: 'rgba(125, 211, 252, 0.32)',
    eyeColor: '#38BDF8',
    catchlight: '#FFFFFF',
    animated: true,
    cycleHues: ['#38BDF8', '#A78BFA', '#34D399'],
  },
  {
    id: 'cobalt_glass',
    label: 'Cobalt',
    swatch: 'linear-gradient(135deg, #3A72EB, #1B429E)',
    top: '#3B73EC',
    bottom: '#1A429D',
    rim: 'rgba(255, 255, 255, 0.28)',
    visorFill: 'rgba(10, 22, 54, 0.38)',
    visorStroke: 'rgba(255, 255, 255, 0.16)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 255, 255, 0.55)',
  },
  {
    id: 'indigo_glass',
    label: 'Indigo',
    swatch: 'linear-gradient(135deg, #625AE2, #38309A)',
    top: '#635BE3',
    bottom: '#372F98',
    rim: 'rgba(255, 255, 255, 0.26)',
    visorFill: 'rgba(17, 14, 48, 0.38)',
    visorStroke: 'rgba(255, 255, 255, 0.14)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 255, 255, 0.5)',
  },
  {
    id: 'emerald_crystal',
    label: 'Emerald',
    swatch: 'linear-gradient(135deg, #34D399, #065F46)',
    top: '#34D399',
    bottom: '#065F46',
    rim: 'rgba(255, 255, 255, 0.3)',
    visorFill: 'rgba(7, 30, 22, 0.38)',
    visorStroke: 'rgba(255, 255, 255, 0.15)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 255, 255, 0.55)',
  },
  {
    id: 'bronze_satin',
    label: 'Bronze',
    swatch: 'linear-gradient(135deg, #C07A4E, #7A4426)',
    top: '#C07A4E',
    bottom: '#794326',
    rim: 'rgba(255, 255, 255, 0.24)',
    visorFill: 'rgba(34, 18, 10, 0.38)',
    visorStroke: 'rgba(255, 255, 255, 0.13)',
    eyeColor: '#FFFFFF',
    catchlight: 'rgba(255, 255, 255, 0.48)',
  },
  {
    id: 'titanium_slate',
    label: 'Titanium',
    swatch: 'linear-gradient(135deg, #525969, #303542)',
    top: '#535B6B',
    bottom: '#2E3340',
    rim: 'rgba(255, 255, 255, 0.24)',
    visorFill: 'rgba(13, 15, 20, 0.42)',
    visorStroke: 'rgba(255, 255, 255, 0.1)',
    eyeColor: '#F5F5F7',
    catchlight: 'rgba(255, 255, 255, 0.48)',
  },
  {
    id: 'ceramic_pearl',
    label: 'Porcelain',
    swatch: 'linear-gradient(135deg, #F2F4F8, #D1D6E0)',
    top: '#F3F5F9',
    bottom: '#CFD5E0',
    rim: 'rgba(255, 255, 255, 0.72)',
    visorFill: 'rgba(22, 24, 30, 0.10)',
    visorStroke: 'rgba(22, 24, 30, 0.12)',
    eyeColor: '#15161A',
    catchlight: 'rgba(255, 255, 255, 0.65)',
  },
  {
    id: 'studio_obsidian',
    label: 'Graphite',
    swatch: 'linear-gradient(135deg, #2B2E38, #16181F)',
    top: '#2D303B',
    bottom: '#171920',
    rim: 'rgba(255, 255, 255, 0.18)',
    visorFill: 'rgba(8, 9, 13, 0.48)',
    visorStroke: 'rgba(255, 255, 255, 0.08)',
    eyeColor: '#F5F5F7',
    catchlight: 'rgba(255, 255, 255, 0.45)',
  },
];

export function normalizeBotFinish(raw?: string): BotFinish {
  if (!raw) return 'gemini_rainbow';
  if (BOT_FINISHES.some((f) => f.id === raw)) return raw as BotFinish;
  return 'studio_obsidian';
}

export function getDefaultAvatarForBot(botId: string, role?: string): BotAvatarConfig {
  if (botId === 'bot_koordinator' || role === 'coordinator') {
    return { shape: 'squircle', finish: 'studio_obsidian' };
  }
  if (botId === 'bot_builder' || role === 'builder') {
    return { shape: 'gem', finish: 'titanium_slate' };
  }
  if (botId === 'bot_reviewer' || role === 'reviewer') {
    return { shape: 'shield', finish: 'cobalt_glass' };
  }
  if (botId === 'bot_researcher' || role === 'researcher') {
    return { shape: 'crystal', finish: 'indigo_glass' };
  }
  if (botId === 'bot_tester' || role === 'tester') {
    return { shape: 'capsule', finish: 'emerald_crystal' };
  }
  if (botId === 'bot_release' || role === 'release') {
    return { shape: 'star', finish: 'ceramic_pearl' };
  }
  const safeId = String(botId || 'bot');
  let hash = 0;
  for (let i = 0; i < safeId.length; i++) {
    hash = (Math.imul(hash, 31) + safeId.charCodeAt(i)) >>> 0;
  }
  return {
    shape: BOT_SHAPES[hash % BOT_SHAPES.length].id,
    finish: BOT_FINISHES[(hash >>> 3) % BOT_FINISHES.length].id,
  };
}

export interface GeminiBot3DProps {
  shape?: BotShape;
  finish?: BotFinish | string;
  mood?: BotMood;
  size?: number;
  interactive?: boolean;
  turntable?: boolean;
  className?: string;
  label?: string;
  onClick?: () => void;
}

export const GeminiBot3D: React.FC<GeminiBot3DProps> = ({
  shape = 'squircle',
  finish = 'studio_obsidian',
  mood = 'idle',
  size = 128,
  interactive = false,
  className = '',
  label,
  onClick,
}) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const gradId = `botGrad_${uid}`;
  const specId = `botSpec_${uid}`;
  const clipId = `botClip_${uid}`;
  const glowGradId = `botGlow_${uid}`;

  const svgRef = useRef<SVGSVGElement | null>(null);
  const bodyGroupRef = useRef<SVGGElement | null>(null);
  const auraRingRef = useRef<SVGCircleElement | null>(null);
  const sparklesGroupRef = useRef<SVGGElement | null>(null);
  const shadowRef = useRef<SVGEllipseElement | null>(null);
  const visorGroupRef = useRef<SVGGElement | null>(null);
  const leftEyeGroupRef = useRef<SVGGElement | null>(null);
  const rightEyeGroupRef = useRef<SVGGElement | null>(null);
  const gradStop1Ref = useRef<SVGStopElement | null>(null);
  const gradStop2Ref = useRef<SVGStopElement | null>(null);
  const gradStop3Ref = useRef<SVGStopElement | null>(null);

  const [tapHappy, setTapHappy] = useState(false);
  const tapTimerRef = useRef<number | null>(null);

  const effectiveMood: BotMood = tapHappy ? 'happy' : mood;
  const moodRef = useRef<BotMood>(effectiveMood);
  moodRef.current = effectiveMood;

  const animRef = useRef({
    targetX: 0,
    targetY: 0,
    gazeX: 0,
    gazeY: 0,
    tiltDeg: 0,
    hovering: false,
    hoverScale: 1,
    squashY: 1,
    squashVel: 0,
    jumpY: 0,
    jumpVel: 0,
    blinkTimer: 1.9,
    blinkProgress: 0,
    doubleBlinkPending: false,
    visible: true,
    reducedMotion: false,
  });

  const resolvedFinish = normalizeBotFinish(finish);
  const palette = BOT_FINISHES.find((f) => f.id === resolvedFinish) || BOT_FINISHES[0];
  const paletteRef = useRef(palette);
  paletteRef.current = palette;
  const shapeEntry = BOT_SHAPES.find((s) => s.id === shape) || BOT_SHAPES[1];
  const shapePath = shapeEntry.path;

  useEffect(() => {
    gradStop1Ref.current?.setAttribute('stop-color', palette.top);
    if (palette.mid) {
      gradStop2Ref.current?.setAttribute('stop-color', palette.mid);
    }
    gradStop3Ref.current?.setAttribute('stop-color', palette.bottom);
  }, [palette]);

  const eyeBaseY = shape === 'teardrop' ? 61 : 55;
  const leftEyeX = 48;
  const rightEyeX = 72;

  useEffect(() => {
    const syncMotion = () => {
      const domReduced =
        document.documentElement.getAttribute('data-reduced-motion') === 'true';
      const mqReduced =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      animRef.current.reducedMotion = domReduced || mqReduced;
    };
    syncMotion();
    const obs = new MutationObserver(syncMotion);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-reduced-motion'],
    });
    return () => {
      obs.disconnect();
      if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!interactive) return;
    const onMove = (e: PointerEvent) => {
      const svg = svgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      const dx = Math.max(-1, Math.min(1, (e.clientX - cx) / 260));
      const dy = Math.max(-1, Math.min(1, (e.clientY - cy) / 220));
      animRef.current.targetX = dx * 4.2;
      animRef.current.targetY = dy * 2.8;
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => window.removeEventListener('pointermove', onMove);
  }, [interactive]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;

    const io = new IntersectionObserver(
      (entries) => {
        animRef.current.visible = entries[0]?.isIntersecting ?? true;
      },
      { threshold: 0.05 },
    );
    io.observe(svg);

    let rafId = 0;
    let prevMs = performance.now();
    const startMs = prevMs;

    const tick = (nowMs: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowMs - prevMs) / 1000));
      prevMs = nowMs;
      const t = (nowMs - startMs) / 1000;
      const st = animRef.current;
      const m = moodRef.current;

      if (!st.visible) {
        rafId = requestAnimationFrame(tick);
        return;
      }

      const curPalette = paletteRef.current;

      if (st.reducedMotion) {
        bodyGroupRef.current?.setAttribute('transform', 'translate(0, 0)');
        visorGroupRef.current?.setAttribute('transform', 'translate(0, 0)');
        shadowRef.current?.setAttribute('rx', '27');
        leftEyeGroupRef.current?.setAttribute('transform', `translate(${leftEyeX}, ${eyeBaseY})`);
        rightEyeGroupRef.current?.setAttribute('transform', `translate(${rightEyeX}, ${eyeBaseY})`);
        sparklesGroupRef.current?.setAttribute('opacity', '0');
        auraRingRef.current?.setAttribute('opacity', '0');
        gradStop1Ref.current?.setAttribute('stop-color', curPalette.top);
        if (curPalette.mid) gradStop2Ref.current?.setAttribute('stop-color', curPalette.mid);
        gradStop3Ref.current?.setAttribute('stop-color', curPalette.bottom);
        rafId = requestAnimationFrame(tick);
        return;
      }

      if (curPalette.animated) {
        const hueShift = (t * 46) % 360;
        if (curPalette.id === 'gemini_rainbow') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(hueShift + 210) % 360}, 90%, 60%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(hueShift + 275) % 360}, 85%, 62%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(hueShift + 335) % 360}, 88%, 58%)`);
        } else if (curPalette.id === 'aurora_borealis') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(172 + Math.sin(t * 1.4) * 26).toFixed(0)}, 86%, 48%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(152 + Math.cos(t * 1.2) * 22).toFixed(0)}, 78%, 42%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(238 + Math.sin(t * 0.9) * 25).toFixed(0)}, 76%, 56%)`);
        } else if (curPalette.id === 'cyber_neon') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(188 + Math.sin(t * 2.1) * 18).toFixed(0)}, 98%, 52%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(264 + Math.sin(t * 1.5) * 14).toFixed(0)}, 82%, 52%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(335 + Math.cos(t * 1.8) * 20).toFixed(0)}, 90%, 56%)`);
        } else if (curPalette.id === 'sunset_coral') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(26 + Math.sin(t * 1.3) * 12).toFixed(0)}, 95%, 60%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(344 + Math.cos(t * 1.1) * 14).toFixed(0)}, 88%, 58%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(276 + Math.sin(t * 0.9) * 16).toFixed(0)}, 76%, 54%)`);
        } else if (curPalette.id === 'violet_nebula') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(262 + Math.sin(t * 1.2) * 16).toFixed(0)}, 88%, 62%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(296 + Math.cos(t * 1.4) * 18).toFixed(0)}, 86%, 60%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(218 + Math.sin(t * 1.0) * 14).toFixed(0)}, 90%, 58%)`);
        } else if (curPalette.id === 'obsidian_prism') {
          gradStop1Ref.current?.setAttribute('stop-color', `hsl(${(214 + Math.sin(t * 1.1) * 14).toFixed(0)}, 28%, 26%)`);
          gradStop2Ref.current?.setAttribute('stop-color', `hsl(${(222 + Math.cos(t * 1.3) * 16).toFixed(0)}, 36%, 18%)`);
          gradStop3Ref.current?.setAttribute('stop-color', `hsl(${(hueShift + 195) % 360}, 78%, 28%)`);
        }
      }

      let desiredX = st.targetX;
      let desiredY = st.targetY;
      if (m === 'thinking') {
        desiredX = Math.sin(t * 2.4) * 3.8;
        desiredY = -1.8 + Math.cos(t * 1.6) * 0.9;
      } else if (m === 'working') {
        desiredX = Math.sin(t * 4.4) * 2.8;
        desiredY = 0.8;
      } else if (m === 'waiting') {
        desiredX = 2.2;
        desiredY = -0.6;
      }

      const lerp = 1 - Math.exp(-dt * 12);
      st.gazeX += (desiredX - st.gazeX) * lerp;
      st.gazeY += (desiredY - st.gazeY) * lerp;

      const desiredTilt =
        m === 'error'
          ? Math.sin(t * 18) * 3.2
          : m === 'waiting'
            ? -5.5
            : st.gazeX * 1.35;
      st.tiltDeg += (desiredTilt - st.tiltDeg) * lerp;

      const desiredHover = st.hovering ? 1.04 : 1.0;
      st.hoverScale += (desiredHover - st.hoverScale) * lerp;

      // Critically-damped spring for interactive squash-and-bounce
      const kSquash = 190;
      const dSquash = 17;
      const sqAccel = (1 - st.squashY) * kSquash - st.squashVel * dSquash;
      st.squashVel += sqAccel * dt;
      st.squashY += st.squashVel * dt;

      const kJump = 160;
      const dJump = 15;
      const jAccel = (0 - st.jumpY) * kJump - st.jumpVel * dJump;
      st.jumpVel += jAccel * dt;
      st.jumpY += st.jumpVel * dt;

      // Natural single + occasional double blink
      st.blinkTimer -= dt;
      if (st.blinkTimer <= 0) {
        st.blinkProgress = 1;
        if (!st.doubleBlinkPending && Math.random() < 0.26) {
          st.doubleBlinkPending = true;
          st.blinkTimer = 0.22;
        } else {
          st.doubleBlinkPending = false;
          st.blinkTimer = 2.4 + Math.random() * 2.9;
        }
      }
      if (st.blinkProgress > 0) {
        st.blinkProgress = Math.max(0, st.blinkProgress - dt * 8.2);
      }
      const blinkWave = Math.sin(st.blinkProgress * Math.PI);
      const blinkScale = Math.max(0.08, 1 - blinkWave * 0.92);

      const bobAmp = m === 'happy' ? 3.4 : m === 'working' ? 2.2 : 2.1;
      const bobSpeed = m === 'happy' ? 5.2 : m === 'working' ? 3.8 : 2.05;
      const bobY = Math.sin(t * bobSpeed) * bobAmp + st.jumpY;

      const sy = st.squashY * st.hoverScale;
      const sx = (2 - st.squashY) * st.hoverScale;

      bodyGroupRef.current?.setAttribute(
        'transform',
        `translate(60, ${(57 + bobY).toFixed(2)}) rotate(${st.tiltDeg.toFixed(2)}) scale(${sx.toFixed(4)}, ${sy.toFixed(4)}) translate(-60, -57)`,
      );
      visorGroupRef.current?.setAttribute(
        'transform',
        `translate(${(st.gazeX * 0.38).toFixed(2)}, ${(st.gazeY * 0.35).toFixed(2)})`,
      );

      if (auraRingRef.current) {
        if (m === 'thinking') {
          auraRingRef.current.setAttribute(
            'transform',
            `rotate(${((t * 88) % 360).toFixed(1)}, 60, 56)`,
          );
          auraRingRef.current.setAttribute('opacity', '0.72');
        } else if (m === 'working' || m === 'listening') {
          auraRingRef.current.setAttribute(
            'transform',
            `rotate(${((t * 48) % 360).toFixed(1)}, 60, 56)`,
          );
          const pulseOp = (0.42 + 0.34 * Math.sin(t * 5.2)).toFixed(2);
          auraRingRef.current.setAttribute('opacity', pulseOp);
        } else if (curPalette.animated) {
          auraRingRef.current.setAttribute(
            'transform',
            `rotate(${((t * 18) % 360).toFixed(1)}, 60, 56)`,
          );
          auraRingRef.current.setAttribute('opacity', '0.28');
        } else {
          auraRingRef.current.setAttribute('opacity', '0');
        }
      }

      if (sparklesGroupRef.current) {
        const showSparkles = m === 'happy' || m === 'working' || m === 'thinking' || curPalette.animated;
        if (showSparkles) {
          sparklesGroupRef.current.setAttribute(
            'transform',
            `translate(0, ${(Math.sin(t * 3.1) * 2.5).toFixed(2)})`,
          );
          sparklesGroupRef.current.setAttribute(
            'opacity',
            m === 'happy' ? '0.95' : m === 'working' || m === 'thinking' ? '0.8' : '0.45',
          );
        } else {
          sparklesGroupRef.current.setAttribute('opacity', '0');
        }
      }

      if (shadowRef.current) {
        const srx = Math.max(18, 27 - bobY * 0.65).toFixed(2);
        const sOp = Math.max(0.18, Math.min(0.42, 0.34 - bobY * 0.012)).toFixed(2);
        shadowRef.current.setAttribute('rx', srx);
        shadowRef.current.setAttribute('fill-opacity', sOp);
      }

      const lx = (leftEyeX + st.gazeX).toFixed(2);
      const rx = (rightEyeX + st.gazeX).toFixed(2);
      const ly = (eyeBaseY + st.gazeY).toFixed(2);

      const rightScale = m === 'waiting' ? Math.min(blinkScale, 0.45) : blinkScale;
      leftEyeGroupRef.current?.setAttribute(
        'transform',
        `translate(${lx}, ${ly}) scale(1, ${blinkScale.toFixed(3)})`,
      );
      rightEyeGroupRef.current?.setAttribute(
        'transform',
        `translate(${rx}, ${ly}) scale(1, ${rightScale.toFixed(3)})`,
      );

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      io.disconnect();
    };
  }, [eyeBaseY, leftEyeX, rightEyeX]);

  const triggerBounce = () => {
    const st = animRef.current;
    if (!st.reducedMotion) {
      st.squashY = 0.84;
      st.squashVel = 0.6;
      st.jumpVel = -24;
      st.blinkProgress = 1;
      st.doubleBlinkPending = true;
      st.blinkTimer = 0.24;
    }
    if (interactive && !onClick) {
      setTapHappy(true);
      if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = window.setTimeout(() => setTapHappy(false), 750);
    }
    onClick?.();
  };

  const renderEyes = () => {
    if (effectiveMood === 'happy') {
      return (
        <>
          <g ref={leftEyeGroupRef} transform={`translate(${leftEyeX}, ${eyeBaseY})`}>
            <path
              d="M -5.5 2 Q 0 -5 5.5 2"
              fill="none"
              stroke={palette.eyeColor}
              strokeWidth="3.6"
              strokeLinecap="round"
            />
          </g>
          <g ref={rightEyeGroupRef} transform={`translate(${rightEyeX}, ${eyeBaseY})`}>
            <path
              d="M -5.5 2 Q 0 -5 5.5 2"
              fill="none"
              stroke={palette.eyeColor}
              strokeWidth="3.6"
              strokeLinecap="round"
            />
          </g>
        </>
      );
    }

    const eyeH =
      effectiveMood === 'listening'
        ? 14.5
        : effectiveMood === 'thinking' || effectiveMood === 'working'
          ? 9.5
          : 13;
    const eyeW = effectiveMood === 'working' ? 8.2 : 7.2;
    const leftRot = effectiveMood === 'error' ? -16 : effectiveMood === 'working' ? -3 : -4;
    const rightRot = effectiveMood === 'error' ? 16 : effectiveMood === 'working' ? 3 : -4;
    const showCatchlight = size >= 48 && effectiveMood !== 'error';

    return (
      <>
        <g ref={leftEyeGroupRef} transform={`translate(${leftEyeX}, ${eyeBaseY})`}>
          <rect
            x={-eyeW / 2}
            y={-eyeH / 2}
            width={eyeW}
            height={eyeH}
            rx={eyeW / 2}
            fill={palette.eyeColor}
            transform={`rotate(${leftRot})`}
          />
          {showCatchlight && (
            <circle cx={-1.4} cy={-eyeH * 0.22} r={1.4} fill={palette.catchlight} />
          )}
        </g>
        <g ref={rightEyeGroupRef} transform={`translate(${rightEyeX}, ${eyeBaseY})`}>
          <rect
            x={-eyeW / 2}
            y={-eyeH / 2}
            width={eyeW}
            height={eyeH}
            rx={eyeW / 2}
            fill={palette.eyeColor}
            transform={`rotate(${rightRot})`}
          />
          {showCatchlight && (
            <circle cx={-1.4} cy={-eyeH * 0.22} r={1.4} fill={palette.catchlight} />
          )}
        </g>
      </>
    );
  };

  const showVisor = size >= 44 && shape !== 'star';

  const svgElement = (
    <svg
      ref={svgRef}
      data-testid="gemini-bot-3d"
      data-engine="svg-2d"
      data-shape={shape}
      data-finish={resolvedFinish}
      data-mood={effectiveMood}
      width={size}
      height={size}
      viewBox="0 0 120 120"
      className={className}
      role={onClick ? undefined : 'img'}
      aria-label={onClick ? undefined : label || `Gemini bot (${shapeEntry.label})`}
      onPointerEnter={() => {
        animRef.current.hovering = interactive || Boolean(onClick);
      }}
      onPointerLeave={() => {
        animRef.current.hovering = false;
      }}
      onClick={interactive && !onClick ? triggerBounce : undefined}
      style={{
        display: 'block',
        flexShrink: 0,
        overflow: 'visible',
        userSelect: 'none',
        cursor: interactive || onClick ? 'pointer' : 'default',
      }}
    >
      <defs>
        <linearGradient id={gradId} x1="12%" y1="8%" x2="88%" y2="95%">
          <stop ref={gradStop1Ref} offset="0%" stopColor={palette.top} />
          {palette.mid && <stop ref={gradStop2Ref} offset="52%" stopColor={palette.mid} />}
          <stop ref={gradStop3Ref} offset="100%" stopColor={palette.bottom} />
        </linearGradient>
        <linearGradient id={glowGradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={palette.cycleHues?.[0] || '#38BDF8'} />
          <stop offset="50%" stopColor={palette.cycleHues?.[1] || '#A855F7'} />
          <stop offset="100%" stopColor={palette.cycleHues?.[2] || '#EC4899'} />
        </linearGradient>
        <linearGradient id={specId} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="rgba(255,255,255,0.28)" />
          <stop offset="40%" stopColor="rgba(255,255,255,0.04)" />
          <stop offset="100%" stopColor="rgba(0,0,0,0.14)" />
        </linearGradient>
        <clipPath id={clipId}>
          <path d={shapePath} />
        </clipPath>
      </defs>

      <ellipse
        ref={shadowRef}
        cx="60"
        cy="108"
        rx="27"
        ry="4.2"
        fill="#000000"
        fillOpacity="0.34"
      />

      <circle
        ref={auraRingRef}
        cx="60"
        cy="56"
        r="51"
        fill="none"
        stroke={palette.animated ? `url(#${glowGradId})` : 'rgba(242, 242, 244, 0.55)'}
        strokeWidth="1.6"
        strokeDasharray={effectiveMood === 'thinking' ? '8 6' : '12 5'}
        opacity="0"
        pointerEvents="none"
      />

      <g ref={sparklesGroupRef} opacity="0" pointerEvents="none">
        <circle cx="15" cy="24" r="2.2" fill={palette.cycleHues?.[0] || '#60A5FA'} />
        <circle cx="105" cy="28" r="1.9" fill={palette.cycleHues?.[1] || '#C084FC'} />
        <path d="M101 82 L103 77 L105 82 L110 84 L105 86 L103 91 L101 86 L96 84 Z" fill={palette.cycleHues?.[2] || '#F472B6'} />
      </g>

      <g ref={bodyGroupRef}>
        <path
          d={shapePath}
          fill={`url(#${gradId})`}
          stroke={effectiveMood === 'error' ? 'rgba(248, 113, 113, 0.9)' : palette.rim}
          strokeWidth={effectiveMood === 'error' ? 2.4 : 1.6}
          strokeLinejoin="round"
        />

        <g clipPath={`url(#${clipId})`} pointerEvents="none">
          <path d={shapePath} fill={`url(#${specId})`} />
          <ellipse cx="48" cy="22" rx="26" ry="8" fill="rgba(255, 255, 255, 0.12)" />
        </g>

        {showVisor && (
          <g ref={visorGroupRef} pointerEvents="none">
            <rect
              x="34"
              y={eyeBaseY - 12}
              width="52"
              height="24"
              rx="12"
              fill={palette.visorFill}
              stroke={palette.visorStroke}
              strokeWidth="1.1"
            />
          </g>
        )}

        {renderEyes()}

        {size >= 40 && (
          <g pointerEvents="none">
            {effectiveMood === 'happy' && (
              <path
                d={`M 54 ${eyeBaseY + 15} Q 60 ${eyeBaseY + 21} 66 ${eyeBaseY + 15}`}
                fill="none"
                stroke={palette.eyeColor}
                strokeWidth="2.1"
                strokeLinecap="round"
              />
            )}
            {effectiveMood === 'listening' && (
              <circle cx="60" cy={eyeBaseY + 17} r="2.4" fill={palette.eyeColor} opacity="0.88" />
            )}
            {effectiveMood === 'error' && (
              <path
                d={`M 54 ${eyeBaseY + 19} Q 60 ${eyeBaseY + 14} 66 ${eyeBaseY + 19}`}
                fill="none"
                stroke="#FCA5A5"
                strokeWidth="2.1"
                strokeLinecap="round"
              />
            )}
          </g>
        )}
      </g>
    </svg>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={triggerBounce}
        aria-label={label || 'Gemini bot'}
        style={{
          background: 'transparent',
          border: 'none',
          padding: 0,
          cursor: 'pointer',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        {svgElement}
      </button>
    );
  }

  return svgElement;
};

export const GeminiBotAvatar = GeminiBot3D;
