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
 * Approved DeepDive identity — sculpted mint/seafoam glass cloud with a crisp
 * dark inward chevron. Built with an original symmetric scalloped cloud path,
 * soft volumetric radial sheen, subtle specular rim, and distinct state palettes.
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

const INWARD_CHEVRON_PATH = 'M 42.5 51.5 L 60 69.5 L 77.5 51.5';

const STATE_PALETTES = {
  idle: {
    haloInner: '#5CE1BF',
    haloOuter: '#A9F5DE',
    haloOpacity: 0.36,
    cloudTop: '#DCFFF3',
    cloudMid: '#86E8CD',
    cloudBottom: '#42C7A4',
    rimStroke: '#F0FFF9',
    chevron: '#0F2A28',
    coreGlow: '#FFFFFF',
    accentDot: '#10B981',
  },
  listening: {
    haloInner: '#2DD4BF',
    haloOuter: '#6EE7B7',
    haloOpacity: 0.56,
    cloudTop: '#E4FFF6',
    cloudMid: '#6EE7C7',
    cloudBottom: '#29B695',
    rimStroke: '#FFFFFF',
    chevron: '#0C2523',
    coreGlow: '#E6FFF8',
    accentDot: '#34D399',
  },
  model: {
    haloInner: '#34D399',
    haloOuter: '#5EEAD4',
    haloOpacity: 0.48,
    cloudTop: '#DEFFF8',
    cloudMid: '#7AE6CF',
    cloudBottom: '#31B8A6',
    rimStroke: '#F2FFFB',
    chevron: '#0D2927',
    coreGlow: '#ECFFF9',
    accentDot: '#2DD4BF',
  },
  action: {
    haloInner: '#10B981',
    haloOuter: '#6EE7B7',
    haloOpacity: 0.60,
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
  const glyphShadowId = `deepdive-glyph-shadow-${uid}`;

  const pal = STATE_PALETTES[state];
  const cloudTop = active ? pal.cloudTop : '#E1FBF2';
  const cloudMid = active ? pal.cloudMid : '#9BEAD5';
  const cloudBottom = active ? pal.cloudBottom : '#57CFAF';
  const haloOpacity = active ? pal.haloOpacity : 0.20;
  const rimOpacity = active ? 0.9 : 0.65;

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
          <stop offset="74%" stopColor={pal.haloOuter} stopOpacity={(haloOpacity * 0.42).toFixed(2)} />
          <stop offset="100%" stopColor={pal.haloOuter} stopOpacity="0" />
        </radialGradient>

        <linearGradient id={bodyGradId} x1="28" y1="18" x2="94" y2="100" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={cloudTop} />
          <stop offset="52%" stopColor={cloudMid} />
          <stop offset="100%" stopColor={cloudBottom} />
        </linearGradient>

        <radialGradient id={depthGradId} cx="50%" cy="62%" r="52%">
          <stop offset="0%" stopColor={pal.coreGlow} stopOpacity="0.34" />
          <stop offset="68%" stopColor="#28A988" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#0E4F42" stopOpacity="0.24" />
        </radialGradient>

        <linearGradient id={specGradId} x1="36" y1="20" x2="72" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity={active ? '0.66' : '0.48'} />
          <stop offset="65%" stopColor="#F0FFF9" stopOpacity="0.18" />
          <stop offset="100%" stopColor="#86E8CD" stopOpacity="0" />
        </linearGradient>

        <radialGradient id={coreSheenId} cx="50%" cy="56%" r="50%">
          <stop offset="0%" stopColor={pal.coreGlow} stopOpacity={active ? '0.42' : '0.24'} />
          <stop offset="65%" stopColor={pal.haloInner} stopOpacity="0.12" />
          <stop offset="100%" stopColor={pal.cloudBottom} stopOpacity="0" />
        </radialGradient>

        <filter id={glyphShadowId} x="-25%" y="-25%" width="150%" height="150%">
          <feDropShadow dx="0" dy="1.8" stdDeviation="1.4" floodColor="#FFFFFF" floodOpacity="0.32" />
        </filter>
      </defs>

      {/* Soft mint atmospheric halo */}
      <circle cx="60" cy="60" r="56" fill={`url(#${haloGlowId})`} />

      {/* Mint/seafoam scalloped cloud body */}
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
            strokeOpacity="0.6"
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
        r="24"
        fill={`url(#${coreSheenId})`}
        style={{ transformOrigin: '60px 59px' }}
      />

      {/* Crisp dark inward chevron */}
      <g
        className="deepdive-core-glyph skydive-cursor-glyph"
        filter={`url(#${glyphShadowId})`}
        style={{ transformOrigin: '60px 60px' }}
      >
        <path
          d={INWARD_CHEVRON_PATH}
          fill="none"
          stroke={pal.chevron}
          strokeWidth="8.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
};

export const SkydiveEmblem = DeepDiveEmblem;
