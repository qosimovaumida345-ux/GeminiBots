import React, { useId } from 'react';

interface SkydiveEmblemProps {
  size?: number;
  active?: boolean;
  animated?: boolean;
  state?: 'idle' | 'listening' | 'model' | 'action';
  className?: string;
}

/**
 * 1:1 OpenAI Skydive 7-lobe puffy cumulus cloud emblem:
 * - True 7-arc scalloped cumulus silhouette with distinct inward creases
 * - Volumetric backlit cloud shading: electric cyan upper-right glow + royal cobalt lower core
 * - Thick frosted pure-white inner rim (feGaussianBlur inside cloud clipPath)
 * - Plump rounded deep-navy cursor pointing up-left (~10:30) with zero outline stroke
 * - No circular spinner ring slicing across the scalloped lobes
 */
const CLOUD_7LOBE_PATH =
  'M 47.95 22.91 A 18 18 0 0 1 80.93 28.29 A 17.2 17.2 0 0 1 98.35 56.55 A 17.8 17.8 0 0 1 86.95 88.19 A 18.2 18.2 0 0 1 54.93 97.46 A 17.4 17.4 0 0 1 26.86 79.8 A 17.6 17.6 0 0 1 24.24 46.58 A 17.8 17.8 0 0 1 47.95 22.91 Z';

const DOCKED_CURSOR_PATH =
  'M 41.5 46.8 C 39.2 41.2 44.2 37.2 49.8 39.2 L 74.8 48.2 C 80.5 50.2 80.6 58.2 75.0 60.5 C 70.6 62.3 66.8 63.4 64.5 65.8 C 62.2 68.2 60.8 72.0 59.0 76.4 C 56.6 82.0 48.8 81.8 46.7 76.2 L 41.5 46.8 Z';

export const SkydiveEmblem: React.FC<SkydiveEmblemProps> = ({
  size = 24,
  active = false,
  animated = false,
  state = 'idle',
  className = '',
}) => {
  const uid = useId().replace(/:/g, '');
  const clipId = `skydive-clip-${uid}`;
  const rimBlurId = `skydive-rim-blur-${uid}`;
  const rimSoftId = `skydive-rim-soft-${uid}`;
  const haloGlowId = `skydive-glow-${uid}`;
  const baseFillId = `skydive-base-${uid}`;
  const aquaGlowId = `skydive-aqua-${uid}`;
  const cobaltGlowId = `skydive-cobalt-${uid}`;
  const coreSheenId = `skydive-core-${uid}`;
  const cursorGradId = `skydive-cursor-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 120"
      fill="none"
      aria-hidden="true"
      data-active={active ? 'true' : 'false'}
      data-orb-state={state}
      className={`skydive-emblem state-${state} ${active ? 'is-active' : 'is-resting'} ${animated ? 'is-animated' : ''} ${className}`.trim()}
    >
      <defs>
        <clipPath id={clipId}>
          <path d={CLOUD_7LOBE_PATH} />
        </clipPath>

        <filter id={rimBlurId} x="-25%" y="-25%" width="150%" height="150%">
          <feGaussianBlur stdDeviation="5.2" />
        </filter>
        <filter id={rimSoftId} x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="2.1" />
        </filter>

        {/* Soft atmospheric blue aura behind cloud (no circular border stroke) */}
        <radialGradient id={haloGlowId} cx="50%" cy="50%" r="50%">
          <stop
            offset="48%"
            stopColor={active ? '#38B6FF' : '#94C8F5'}
            stopOpacity={active ? '0.42' : '0.22'}
          />
          <stop
            offset="78%"
            stopColor={active ? '#7FE8FF' : '#C7E3FA'}
            stopOpacity={active ? '0.16' : '0.08'}
          />
          <stop
            offset="100%"
            stopColor={active ? '#2E8BFF' : '#94C8F5'}
            stopOpacity="0"
          />
        </radialGradient>

        {/* Cloud interior base sky fill */}
        <radialGradient id={baseFillId} cx="52%" cy="46%" r="58%">
          <stop offset="0%" stopColor={active ? '#58D6FF' : '#A6DCF7'} />
          <stop offset="56%" stopColor={active ? '#2F9EFF' : '#7CB6E6'} />
          <stop offset="100%" stopColor={active ? '#3D78FF' : '#8AAFE0'} />
        </radialGradient>

        {/* Upper-right electric cyan/aqua bloom */}
        <radialGradient id={aquaGlowId} cx="64%" cy="30%" r="52%">
          <stop offset="0%" stopColor={active ? '#C6FCFF' : '#E8FAFF'} stopOpacity={active ? '0.96' : '0.88'} />
          <stop offset="42%" stopColor={active ? '#5CE4FF' : '#9EE2FA'} stopOpacity={active ? '0.78' : '0.58'} />
          <stop offset="100%" stopColor="#32C8FF" stopOpacity="0" />
        </radialGradient>

        {/* Lower-center royal cobalt / periwinkle glow behind cursor */}
        <radialGradient id={cobaltGlowId} cx="48%" cy="68%" r="44%">
          <stop offset="0%" stopColor={active ? '#244FF2' : '#587BE0'} stopOpacity={active ? '0.88' : '0.62'} />
          <stop offset="52%" stopColor={active ? '#3E6CFF' : '#7A9BE8'} stopOpacity={active ? '0.56' : '0.35'} />
          <stop offset="100%" stopColor="#3A64FF" stopOpacity="0" />
        </radialGradient>

        {/* Fluid breathing core shimmer */}
        <radialGradient id={coreSheenId} cx="56%" cy="38%" r="46%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.58" />
          <stop offset="58%" stopColor="#89F0FF" stopOpacity="0.24" />
          <stop offset="100%" stopColor="#38B6FF" stopOpacity="0" />
        </radialGradient>

        {/* Deep-navy pillowy cursor gradient (zero stroke) */}
        <linearGradient id={cursorGradId} x1="74" y1="42" x2="46" y2="80" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0C4476" />
          <stop offset="52%" stopColor="#041C5E" />
          <stop offset="100%" stopColor="#010A3A" />
        </linearGradient>
      </defs>

      <circle cx="60" cy="60" r="58" fill={`url(#${haloGlowId})`} />

      {/* Gently rotating 7-lobe puffy Skydive cloud */}
      <g className="skydive-petal-rotor" style={{ transformOrigin: '60px 60px' }}>
        <g clipPath={`url(#${clipId})`}>
          <rect x="0" y="0" width="120" height="120" fill={`url(#${baseFillId})`} />
          <circle cx="60" cy="60" r="56" fill={`url(#${aquaGlowId})`} />
          <circle cx="60" cy="60" r="56" fill={`url(#${cobaltGlowId})`} />

          {/* Thick luminous pure-white frosted backlit inner rim */}
          <path
            d={CLOUD_7LOBE_PATH}
            fill="none"
            stroke="#FFFFFF"
            strokeWidth="15"
            strokeLinejoin="round"
            opacity="0.92"
            filter={`url(#${rimBlurId})`}
          />
          <path
            d={CLOUD_7LOBE_PATH}
            fill="none"
            stroke="#FFFFFF"
            strokeWidth="6.5"
            strokeLinejoin="round"
            opacity="0.88"
            filter={`url(#${rimSoftId})`}
          />
        </g>

        {/* Crisp delicate outer sky-blue edge contour */}
        <path
          d={CLOUD_7LOBE_PATH}
          fill="none"
          stroke={active ? 'rgba(166, 218, 255, 0.9)' : 'rgba(186, 218, 248, 0.82)'}
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </g>

      {/* Luminous fluid core shimmer */}
      <circle
        className="skydive-core-sheen"
        cx="60"
        cy="60"
        r="28"
        fill={`url(#${coreSheenId})`}
        style={{ transformOrigin: '60px 60px' }}
      />

      {/* Steady plump up-left deep-navy cursor (zero outline stroke) */}
      <g className="skydive-cursor-glyph" style={{ transformOrigin: '59px 60px' }}>
        <path
          d={DOCKED_CURSOR_PATH}
          fill={`url(#${cursorGradId})`}
          stroke="none"
        />
      </g>
    </svg>
  );
};
