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
 * Approved DeepDive identity — luminous mint-emerald scalloped glass cloud with
 * a crisp bold rounded play-triangle/pointer prism facing right-down. Built with
 * an original symmetric scalloped cloud path, soft volumetric radial sheen,
 * frosted emerald rim, and distinct state palettes.
 */
const MINT_CLOUD_PATH =
  'M 60 18 ' +
  'C 72.5 18 81.8 25.2 84.8 35.6 ' +
  'C 95.8 38.2 103.5 47.4 103.5 58.6 ' +
  'C 103.5 70.6 94.8 80.2 83.2 82.0 ' +
  'C 79.4 93.0 70.6 100.5 60 100.5 ' +
  'C 49.4 100.5 40.6 93.0 36.8 82.0 ' +
  'C 25.2 80.2 16.5 70.6 16.5 58.6 ' +
  'C 16.5 47.4 24.2 38.2 35.2 35.6 ' +
  'C 38.2 25.2 47.5 18 60 18 Z';

const CLOUD_SPECULAR_HIGHLIGHT =
  'M 31 44 C 34.5 29.5 46 22.5 60 22.5 C 72 22.5 82 28.2 86.5 39 C 76.5 33.8 66 32.8 54 35.2 C 44 37.2 36.5 40.2 31 44 Z';

// Bold rounded play-triangle / pointer prism rotated +20° clockwise (facing right-down).
const PRISM_POINTER_PATH =
  'M 62.0 46.0 L 74.1 60.5 Q 79.7 67.2 71.1 68.7 L 52.5 72.0 Q 43.9 73.5 46.9 65.3 L 53.4 47.5 Q 56.4 39.3 62.0 46.0 Z';

// Subtle inner top facet sheen to give the dark prism tactile glass depth.
const PRISM_INNER_BEVEL_PATH =
  'M 57.6 46.2 Q 59.2 44.6 61.1 46.8 L 71.5 59.2 Q 72.4 60.4 70.8 60.5 L 55.2 58.8 Q 53.3 58.6 54.0 56.8 Z';

const STATE_PALETTES = {
  idle: {
    haloInner: '#34D399',
    haloOuter: '#6EE7B7',
    haloOpacity: 0.42,
    cloudTop: '#DCFFF3',
    cloudMid: '#86E8CD',
    cloudBottom: '#42C7A4',
    rimStroke: '#D1FAE5',
    chevron: '#0F2A28',
    coreGlow: '#D1FAE5',
    accentDot: '#10B981',
  },
  listening: {
    haloInner: '#34D399',
    haloOuter: '#6EE7B7',
    haloOpacity: 0.58,
    cloudTop: '#E4FFF6',
    cloudMid: '#6EE7C7',
    cloudBottom: '#29B695',
    rimStroke: '#FFFFFF',
    chevron: '#0C2523',
    coreGlow: '#D1FAE5',
    accentDot: '#34D399',
  },
  model: {
    haloInner: '#34D399',
    haloOuter: '#6EE7B7',
    haloOpacity: 0.50,
    cloudTop: '#DEFFF8',
    cloudMid: '#7AE6CF',
    cloudBottom: '#31B8A6',
    rimStroke: '#D1FAE5',
    chevron: '#0D2927',
    coreGlow: '#ECFFF9',
    accentDot: '#2DD4BF',
  },
  action: {
    haloInner: '#10B981',
    haloOuter: '#6EE7B7',
    haloOpacity: 0.62,
    cloudTop: '#E7FFF5',
    cloudMid: '#6BE5C0',
    cloudBottom: '#1FA982',
    rimStroke: '#FFFFFF',
    chevron: '#0A2220',
    coreGlow: '#FFFFFF',
    accentDot: '#10B981',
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
  const bodyGradId = `deepdive-body-${uid}`;
  const specGradId = `deepdive-spec-${uid}`;
  const depthGradId = `deepdive-depth-${uid}`;
  const coreSheenId = `deepdive-core-${uid}`;
  const glyphGradId = `deepdive-glyph-${uid}`;
  const glyphShadowId = `deepdive-glyph-shadow-${uid}`;

  const pal = STATE_PALETTES[state];
  const cloudTop = active ? pal.cloudTop : '#E1FBF2';
  const cloudMid = active ? pal.cloudMid : '#9BEAD5';
  const cloudBottom = active ? pal.cloudBottom : '#57CFAF';
  const haloOpacity = active ? pal.haloOpacity : 0.24;
  const rimOpacity = active ? 0.92 : 0.68;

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
          <path d={MINT_CLOUD_PATH} />
        </clipPath>

        <radialGradient id={haloGlowId} cx="50%" cy="52%" r="50%">
          <stop offset="40%" stopColor={pal.haloInner} stopOpacity={haloOpacity.toFixed(2)} />
          <stop offset="74%" stopColor={pal.haloOuter} stopOpacity={(haloOpacity * 0.45).toFixed(2)} />
          <stop offset="100%" stopColor={pal.haloOuter} stopOpacity="0" />
        </radialGradient>

        <linearGradient id={bodyGradId} x1="28" y1="18" x2="94" y2="100" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={cloudTop} />
          <stop offset="48%" stopColor={cloudMid} />
          <stop offset="100%" stopColor={cloudBottom} />
        </linearGradient>

        <radialGradient id={depthGradId} cx="50%" cy="58%" r="50%">
          <stop offset="0%" stopColor="#D1FAE5" stopOpacity={active ? '0.46' : '0.32'} />
          <stop offset="56%" stopColor="#34D399" stopOpacity={active ? '0.26' : '0.14'} />
          <stop offset="100%" stopColor="#059669" stopOpacity="0.28" />
        </radialGradient>

        <linearGradient id={specGradId} x1="36" y1="20" x2="72" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity={active ? '0.72' : '0.52'} />
          <stop offset="65%" stopColor="#D1FAE5" stopOpacity="0.22" />
          <stop offset="100%" stopColor="#6EE7B7" stopOpacity="0" />
        </linearGradient>

        <radialGradient id={coreSheenId} cx="50%" cy="58%" r="50%">
          <stop offset="0%" stopColor={pal.coreGlow} stopOpacity={active ? '0.52' : '0.28'} />
          <stop offset="60%" stopColor="#6EE7B7" stopOpacity={active ? '0.22' : '0.12'} />
          <stop offset="100%" stopColor={pal.cloudBottom} stopOpacity="0" />
        </radialGradient>

        <linearGradient id={glyphGradId} x1="46" y1="40" x2="76" y2="74" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1B433E" />
          <stop offset="48%" stopColor={pal.chevron} />
          <stop offset="100%" stopColor="#061412" />
        </linearGradient>

        <filter id={glyphShadowId} x="-30%" y="-30%" width="160%" height="160%">
          <feDropShadow dx="0" dy="2.2" stdDeviation="2.1" floodColor="#064E3B" floodOpacity="0.34" />
        </filter>
      </defs>

      {/* Soft luminous mint-emerald atmospheric halo */}
      <circle cx="60" cy="60" r="56" fill={`url(#${haloGlowId})`} />

      {/* Mint-emerald scalloped glass cloud body */}
      <g clipPath={`url(#${clipId})`}>
        <path d={MINT_CLOUD_PATH} fill={`url(#${bodyGradId})`} />
        <rect x="0" y="0" width="120" height="120" fill={`url(#${depthGradId})`} />
        <path d={CLOUD_SPECULAR_HIGHLIGHT} fill={`url(#${specGradId})`} />
      </g>

      {/* Soft frosted glass outer rim */}
      <path
        d={MINT_CLOUD_PATH}
        fill="none"
        stroke={pal.rimStroke}
        strokeOpacity={rimOpacity.toFixed(2)}
        strokeWidth="2.4"
        strokeLinejoin="round"
      />

      {/* Subtle rotating shimmer arc hook kept for active state motion */}
      <g
        className="deepdive-sonar-rotor skydive-petal-rotor"
        style={{ transformOrigin: '60px 60px' }}
      >
        {active && state !== 'idle' && (
          <path
            d="M 38 30 A 38 38 0 0 1 82 30"
            fill="none"
            stroke="#FFFFFF"
            strokeOpacity="0.65"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        )}
      </g>

      {/* Breathing inner glass sheen */}
      <circle
        className="deepdive-core-sheen skydive-core-sheen"
        cx="60"
        cy="59"
        r="26"
        fill={`url(#${coreSheenId})`}
        style={{ transformOrigin: '60px 59px' }}
      />

      {/* Crisp bold rounded play-triangle/pointer prism facing right-down */}
      <g
        className="deepdive-core-glyph skydive-cursor-glyph"
        data-glyph="prism"
        filter={`url(#${glyphShadowId})`}
        style={{ transformOrigin: '60px 60px' }}
      >
        <path
          d={PRISM_POINTER_PATH}
          fill={`url(#${glyphGradId})`}
          stroke={pal.chevron}
          strokeWidth="2.4"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <path
          d={PRISM_INNER_BEVEL_PATH}
          fill="#FFFFFF"
          fillOpacity="0.14"
        />
      </g>
    </svg>
  );
};

export const SkydiveEmblem = DeepDiveEmblem;
