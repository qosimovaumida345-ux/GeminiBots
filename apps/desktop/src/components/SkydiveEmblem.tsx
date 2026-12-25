import React, { useId } from 'react';

export interface DeepDiveEmblemProps {
  size?: number;
  active?: boolean;
  animated?: boolean;
  state?: 'idle' | 'listening' | 'model' | 'action';
  className?: string;
}

export type SkydiveEmblemProps = DeepDiveEmblemProps;

/**
 * Original DeepDive emblem — abyssal-glass diamond-octagon depth-lens / sonar prism:
 * - Multi-stop deep sapphire -> electric azure -> radiant aqua volumetric glass core
 * - Crisp pearl beveled outer rim & recessed optical inner ring
 * - Specular glass refraction highlight arc + subtle depth vignette
 * - Rotating dual-arc sonar telemetry ring (.deepdive-sonar-rotor / .skydive-petal-rotor)
 * - Illuminated double-chevron dive prism + focus diamond (.deepdive-core-glyph / .skydive-cursor-glyph)
 * - Distinct state palettes for idle, listening, model, and action
 */
const PRISM_OCTAGON_PATH =
  'M 50.8 14.5 L 69.2 14.5 Q 77.5 14.5 83.4 20.4 L 99.6 36.6 Q 105.5 42.5 105.5 50.8 L 105.5 69.2 Q 105.5 77.5 99.6 83.4 L 83.4 99.6 Q 77.5 105.5 69.2 105.5 L 50.8 105.5 Q 42.5 105.5 36.6 99.6 L 20.4 83.4 Q 14.5 77.5 14.5 69.2 L 14.5 50.8 Q 14.5 42.5 20.4 36.6 L 36.6 20.4 Q 42.5 14.5 50.8 14.5 Z';

const INNER_BEVEL_PATH =
  'M 52.8 21.5 L 67.2 21.5 Q 74.2 21.5 79.1 26.4 L 93.6 40.9 Q 98.5 45.8 98.5 52.8 L 98.5 67.2 Q 98.5 74.2 93.6 79.1 L 79.1 93.6 Q 74.2 98.5 67.2 98.5 L 52.8 98.5 Q 45.8 98.5 40.9 93.6 L 26.4 79.1 Q 21.5 74.2 21.5 67.2 L 21.5 52.8 Q 21.5 45.8 26.4 40.9 L 40.9 26.4 Q 45.8 21.5 52.8 21.5 Z';

const GLASS_SPECULAR_ARC =
  'M 25.5 44.5 Q 34.5 23.0 60.0 21.0 Q 75.5 20.0 87.0 29.0 Q 70.0 26.8 53.5 31.8 Q 36.5 36.8 25.5 44.5 Z';

const GLASS_CAUSTIC_ARC =
  'M 34.5 89.5 Q 60.0 101.0 86.5 86.5';

const FOCUS_DIAMOND_PATH = 'M 60 35.5 L 66.2 41.7 L 60 47.9 L 53.8 41.7 Z';
const DEPTH_CHEVRON_TOP = 'M 42.0 51.0 L 60 69.0 L 78.0 51.0';
const DEPTH_CHEVRON_BOTTOM = 'M 48.0 64.5 L 60 76.5 L 72.0 64.5';

const STATE_PALETTES = {
  idle: {
    haloInner: '#0284C7',
    haloOuter: '#22D3EE',
    haloOpacity: 0.4,
    coreTop: '#07142E',
    coreMid: '#0284C7',
    coreBottom: '#22D3EE',
    rimTop: '#E0F2FE',
    rimBottom: '#22D3EE',
    sonarLead: '#E0F2FE',
    sonarMid: '#22D3EE',
    sonarTail: '#0284C7',
    nodeFill: '#E0F2FE',
    coreGlow: '#67E8F9',
    glyphBottom: '#67E8F9',
  },
  listening: {
    haloInner: '#0D9488',
    haloOuter: '#34D399',
    haloOpacity: 0.56,
    coreTop: '#041B2D',
    coreMid: '#0284C7',
    coreBottom: '#2DD4BF',
    rimTop: '#ECFDF5',
    rimBottom: '#34D399',
    sonarLead: '#CCFBF1',
    sonarMid: '#2DD4BF',
    sonarTail: '#0284C7',
    nodeFill: '#6EE7B7',
    coreGlow: '#5EEAD4',
    glyphBottom: '#99F6E4',
  },
  model: {
    haloInner: '#0284C7',
    haloOuter: '#38BDF8',
    haloOpacity: 0.52,
    coreTop: '#07142E',
    coreMid: '#0369A1',
    coreBottom: '#38BDF8',
    rimTop: '#E0F2FE',
    rimBottom: '#38BDF8',
    sonarLead: '#FFFFFF',
    sonarMid: '#38BDF8',
    sonarTail: '#0284C7',
    nodeFill: '#E0F2FE',
    coreGlow: '#7DD3FC',
    glyphBottom: '#BAE6FD',
  },
  action: {
    haloInner: '#06B6D4',
    haloOuter: '#22D3EE',
    haloOpacity: 0.62,
    coreTop: '#061126',
    coreMid: '#0284C7',
    coreBottom: '#22D3EE',
    rimTop: '#FFFFFF',
    rimBottom: '#22D3EE',
    sonarLead: '#FFFFFF',
    sonarMid: '#22D3EE',
    sonarTail: '#0284C7',
    nodeFill: '#FFFFFF',
    coreGlow: '#A5F3FC',
    glyphBottom: '#67E8F9',
  },
} as const;

export const DeepDiveEmblem: React.FC<DeepDiveEmblemProps> = ({
  size = 24,
  active = false,
  animated = false,
  state = 'idle',
  className = '',
}) => {
  const uid = useId().replace(/:/g, '');
  const clipId = `deepdive-clip-${uid}`;
  const haloGlowId = `deepdive-halo-${uid}`;
  const prismGradId = `deepdive-prism-${uid}`;
  const vignetteId = `deepdive-vignette-${uid}`;
  const rimGradId = `deepdive-rim-${uid}`;
  const specGradId = `deepdive-spec-${uid}`;
  const sonarGradAId = `deepdive-sonar-a-${uid}`;
  const sonarGradBId = `deepdive-sonar-b-${uid}`;
  const coreSheenId = `deepdive-core-${uid}`;
  const glyphGradId = `deepdive-glyph-${uid}`;
  const glyphShadowId = `deepdive-glyph-shadow-${uid}`;

  const pal = STATE_PALETTES[state];
  const coreTop = active ? pal.coreTop : '#0B162C';
  const coreMid = active ? pal.coreMid : '#1D4E89';
  const coreBottom = active ? pal.coreBottom : '#38BDF8';
  const haloOpacity = active ? pal.haloOpacity : 0.22;
  const rimOpacity = active ? 0.92 : 0.62;
  const isBeacon = state === 'action';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      fill="none"
      aria-hidden="true"
      data-brand="deepdive"
      data-active={active ? 'true' : 'false'}
      data-orb-state={state}
      className={`deepdive-emblem skydive-emblem state-${state} ${active ? 'is-active' : 'is-resting'} ${animated ? 'is-animated' : ''} ${className}`.trim()}
    >
      <defs>
        <clipPath id={clipId}>
          <path d={PRISM_OCTAGON_PATH} />
        </clipPath>

        {/* Soft ambient depth halo */}
        <radialGradient id={haloGlowId} cx="50%" cy="50%" r="50%">
          <stop offset="38%" stopColor={pal.haloInner} stopOpacity={haloOpacity.toFixed(2)} />
          <stop offset="72%" stopColor={pal.haloOuter} stopOpacity={(haloOpacity * 0.45).toFixed(2)} />
          <stop offset="100%" stopColor={pal.haloOuter} stopOpacity="0" />
        </radialGradient>

        {/* Abyssal-glass volumetric gradient */}
        <linearGradient id={prismGradId} x1="22" y1="14" x2="98" y2="106" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={coreTop} />
          <stop offset="48%" stopColor={coreMid} />
          <stop offset="100%" stopColor={coreBottom} />
        </linearGradient>

        {/* Optical depth vignette inside prism */}
        <radialGradient id={vignetteId} cx="50%" cy="46%" r="56%">
          <stop offset="0%" stopColor={pal.coreGlow} stopOpacity={active ? '0.26' : '0.14'} />
          <stop offset="62%" stopColor="#07142E" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#040B1A" stopOpacity="0.56" />
        </radialGradient>

        {/* Crisp pearl-to-aqua outer bevel rim */}
        <linearGradient id={rimGradId} x1="18" y1="14" x2="102" y2="106" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={pal.rimTop} stopOpacity={rimOpacity.toFixed(2)} />
          <stop offset="45%" stopColor={pal.sonarMid} stopOpacity={(rimOpacity * 0.78).toFixed(2)} />
          <stop offset="100%" stopColor={pal.rimBottom} stopOpacity={(rimOpacity * 0.9).toFixed(2)} />
        </linearGradient>

        {/* Specular curved glass refraction catchlight */}
        <linearGradient id={specGradId} x1="30" y1="20" x2="72" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity={active ? '0.52' : '0.32'} />
          <stop offset="55%" stopColor="#E0F2FE" stopOpacity={active ? '0.18' : '0.10'} />
          <stop offset="100%" stopColor="#22D3EE" stopOpacity="0" />
        </linearGradient>

        {/* Dual-arc sonar ring gradients */}
        <linearGradient id={sonarGradAId} x1="60" y1="26" x2="94" y2="66" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={pal.sonarLead} stopOpacity="0.98" />
          <stop offset="55%" stopColor={pal.sonarMid} stopOpacity="0.9" />
          <stop offset="100%" stopColor={pal.sonarTail} stopOpacity="0.16" />
        </linearGradient>

        <linearGradient id={sonarGradBId} x1="60" y1="94" x2="26" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={pal.sonarMid} stopOpacity="0.92" />
          <stop offset="60%" stopColor={pal.sonarTail} stopOpacity="0.58" />
          <stop offset="100%" stopColor={pal.sonarLead} stopOpacity="0.14" />
        </linearGradient>

        {/* Breathing depth core sheen */}
        <radialGradient id={coreSheenId} cx="50%" cy="54%" r="50%">
          <stop offset="0%" stopColor={pal.coreGlow} stopOpacity={isBeacon ? '0.72' : '0.52'} />
          <stop offset="52%" stopColor={pal.haloInner} stopOpacity="0.22" />
          <stop offset="100%" stopColor="#07142E" stopOpacity="0" />
        </radialGradient>

        {/* High-contrast illuminated dive prism core */}
        <linearGradient id={glyphGradId} x1="60" y1="35" x2="60" y2="78" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="62%" stopColor="#E0F2FE" />
          <stop offset="100%" stopColor={pal.glyphBottom} />
        </linearGradient>

        <filter id={glyphShadowId} x="-25%" y="-25%" width="150%" height="150%">
          <feDropShadow dx="0" dy="2.2" stdDeviation="2.4" floodColor="#030A18" floodOpacity="0.65" />
        </filter>
      </defs>

      {/* Ambient luminous depth halo */}
      <circle cx="60" cy="60" r="58" fill={`url(#${haloGlowId})`} />

      {/* Sculpted diamond-octagon abyssal-glass lens body */}
      <g clipPath={`url(#${clipId})`}>
        <path d={PRISM_OCTAGON_PATH} fill={`url(#${prismGradId})`} />
        <rect x="0" y="0" width="120" height="120" fill={`url(#${vignetteId})`} />

        {/* Subtle recessed concentric lens guide */}
        <circle
          cx="60"
          cy="60"
          r="39.5"
          fill="none"
          stroke="#E0F2FE"
          strokeOpacity={active ? '0.18' : '0.12'}
          strokeWidth="1"
        />

        {/* Specular upper glass refraction highlight + soft lower caustic bounce */}
        <path d={GLASS_SPECULAR_ARC} fill={`url(#${specGradId})`} />
        <path
          d={GLASS_CAUSTIC_ARC}
          fill="none"
          stroke={pal.sonarMid}
          strokeOpacity={active ? '0.32' : '0.18'}
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </g>

      {/* Crisp pearl outer bevel rim & inner optical ring */}
      <path
        d={PRISM_OCTAGON_PATH}
        fill="none"
        stroke={`url(#${rimGradId})`}
        strokeWidth="2.4"
        strokeLinejoin="round"
      />
      <path
        d={INNER_BEVEL_PATH}
        fill="none"
        stroke="#E0F2FE"
        strokeOpacity={active ? '0.28' : '0.18'}
        strokeWidth="1"
        strokeLinejoin="round"
      />

      {/* Cardinal precision ticks (fixed frame) */}
      <g stroke="#E0F2FE" strokeOpacity={active ? '0.52' : '0.3'} strokeWidth="1.6" strokeLinecap="round">
        <line x1="60" y1="18.2" x2="60" y2="21.2" />
        <line x1="60" y1="98.8" x2="60" y2="101.8" />
        <line x1="18.2" y1="60" x2="21.2" y2="60" />
        <line x1="98.8" y1="60" x2="101.8" y2="60" />
      </g>

      {/* Rotating dual-arc sonar telemetry ring */}
      <g
        className="deepdive-sonar-rotor skydive-petal-rotor"
        style={{ transformOrigin: '60px 60px' }}
      >
        <path
          d="M 60 27 A 33 33 0 0 1 91.9 68.5"
          fill="none"
          stroke={`url(#${sonarGradAId})`}
          strokeWidth="2.7"
          strokeLinecap="round"
        />
        <path
          d="M 60 93 A 33 33 0 0 1 28.1 51.5"
          fill="none"
          stroke={`url(#${sonarGradBId})`}
          strokeWidth="2.7"
          strokeLinecap="round"
        />
        <circle cx="60" cy="27" r={isBeacon ? '2.8' : '2.2'} fill={pal.nodeFill} />
        <circle cx="60" cy="93" r="1.9" fill={pal.sonarMid} fillOpacity="0.92" />
      </g>

      {/* Inner acoustic/depth breathing core */}
      <circle
        className="deepdive-core-sheen skydive-core-sheen"
        cx="60"
        cy="60"
        r="26"
        fill={`url(#${coreSheenId})`}
        style={{ transformOrigin: '60px 60px' }}
      />

      {/* Illuminated focus diamond + descending double-chevron dive prism core */}
      <g
        className="deepdive-core-glyph skydive-cursor-glyph"
        filter={`url(#${glyphShadowId})`}
        style={{ transformOrigin: '60px 58px' }}
      >
        <path d={FOCUS_DIAMOND_PATH} fill={`url(#${glyphGradId})`} />
        <path
          d={DEPTH_CHEVRON_TOP}
          fill="none"
          stroke={`url(#${glyphGradId})`}
          strokeWidth="5.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d={DEPTH_CHEVRON_BOTTOM}
          fill="none"
          stroke={`url(#${glyphGradId})`}
          strokeWidth="4.3"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeOpacity="0.88"
        />
      </g>
    </svg>
  );
};

export const SkydiveEmblem = DeepDiveEmblem;
