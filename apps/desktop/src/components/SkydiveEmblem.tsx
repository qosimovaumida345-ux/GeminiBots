import React, { useId } from 'react';

interface SkydiveEmblemProps {
  size?: number;
  active?: boolean;
  animated?: boolean;
  state?: 'idle' | 'listening' | 'model' | 'action';
  className?: string;
}

/**
 * 1:1 OpenAI Skydive 8-lobe scalloped Blossom/Cloud mark matching Skydive.xaml:150-245:
 * - Base #DDE4EE under resting silver-blue PigmentFill (#C8DEF1 -> #7A96C2 -> #B4C6DE)
 * - Active sky-blue EnergyFill (#9BE3FB -> #37A7FB -> #2681F5 -> #81BCF8)
 * - Double inner white sheen (#30FFFFFF 0.9x + #34FFFFFF 0.95x) + radial EdgeLight
 * - Steady centered deep-navy rounded DockedCursor (#1B4EA8 -> #0D2C74 -> #06143A)
 */
const BLOSSOM_OUTER_PATH =
  'M60 11 C71 11 79 18 82 26 C92 27 99 35 98 46 C106 52 108 64 102 74 C103 84 95 93 84 94 C78 103 68 108 58 106 C48 109 36 105 31 96 C20 96 12 87 13 76 C6 68 7 55 15 48 C14 37 22 27 33 27 C39 17 49 11 60 11 Z';

const DOCKED_CURSOR_PATH =
  'M46.5 41.5 C46.5 36.8 51.6 33.9 55.7 36.2 L79.2 49.4 C83.4 51.8 83.4 57.9 79.2 60.2 L66.1 67.6 C64.2 68.7 62.7 70.3 61.8 72.3 L56.8 83.4 C54.7 88.0 47.9 86.7 47.6 81.6 Z';

export const SkydiveEmblem: React.FC<SkydiveEmblemProps> = ({
  size = 24,
  active = false,
  animated = false,
  state = 'idle',
  className = '',
}) => {
  const uid = useId().replace(/:/g, '');
  const pigmentId = `skydive-pigment-${uid}`;
  const energyId = `skydive-energy-${uid}`;
  const edgeLightId = `skydive-edge-${uid}`;
  const arrowId = `skydive-arrow-${uid}`;
  const haloGlowId = `skydive-glow-${uid}`;
  const orbitArcId = `skydive-orbit-${uid}`;
  const coreSheenId = `skydive-core-${uid}`;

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
        <radialGradient id={haloGlowId} cx="50%" cy="50%" r="52%">
          <stop offset="40%" stopColor={active ? '#2681F5' : '#7A96C2'} stopOpacity={active ? '0.46' : '0.2'} />
          <stop offset="76%" stopColor={active ? '#9BE3FB' : '#B4C6DE'} stopOpacity={active ? '0.2' : '0.08'} />
          <stop offset="100%" stopColor={active ? '#2681F5' : '#7A96C2'} stopOpacity="0" />
        </radialGradient>
        <linearGradient id={pigmentId} x1="60" y1="10" x2="60" y2="110" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#C8DEF1" />
          <stop offset="18%" stopColor="#A9CBE1" />
          <stop offset="32%" stopColor="#98BBD4" />
          <stop offset="50%" stopColor="#88A7CB" />
          <stop offset="68%" stopColor="#7A96C2" />
          <stop offset="85%" stopColor="#93ADD3" />
          <stop offset="100%" stopColor="#B4C6DE" />
        </linearGradient>
        <linearGradient id={energyId} x1="60" y1="10" x2="60" y2="110" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#9BE3FB" />
          <stop offset="18%" stopColor="#63D3FB" />
          <stop offset="32%" stopColor="#4ECAFB" />
          <stop offset="50%" stopColor="#37A7FB" />
          <stop offset="68%" stopColor="#2681F5" />
          <stop offset="85%" stopColor="#4B9EF8" />
          <stop offset="100%" stopColor="#81BCF8" />
        </linearGradient>
        <radialGradient id={edgeLightId} cx="50%" cy="50%" r="50%">
          <stop offset="54%" stopColor="#FFFFFF" stopOpacity="0" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.345" />
        </radialGradient>
        <radialGradient id={coreSheenId} cx="50%" cy="42%" r="50%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.52" />
          <stop offset="62%" stopColor="#9BE3FB" stopOpacity="0.18" />
          <stop offset="100%" stopColor="#37A7FB" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={orbitArcId} x1="10" y1="10" x2="110" y2="110" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E0F7FF" stopOpacity="0.95" />
          <stop offset="55%" stopColor="#38BDF8" stopOpacity="0.65" />
          <stop offset="100%" stopColor="#2681F5" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={arrowId} x1="42" y1="36" x2="82" y2="86" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1B4EA8" />
          <stop offset="55%" stopColor="#0D2C74" />
          <stop offset="100%" stopColor="#06143A" />
        </linearGradient>
      </defs>

      <circle cx="60" cy="60" r="56" fill={`url(#${haloGlowId})`} />

      {/* Rotating 8-lobe Skydive blossom body */}
      <g className="skydive-petal-rotor" style={{ transformOrigin: '60px 60px' }}>
        <path d={BLOSSOM_OUTER_PATH} fill="#DDE4EE" />
        <path
          d={BLOSSOM_OUTER_PATH}
          fill={`url(#${active ? energyId : pigmentId})`}
        />
        {/* Double inner sheen matching Skydive.xaml lines 198-203 */}
        <path
          d={BLOSSOM_OUTER_PATH}
          fill="none"
          stroke="rgba(255, 255, 255, 0.24)"
          strokeWidth="9"
          strokeLinejoin="round"
          transform="translate(60 60) scale(0.9) translate(-60 -60)"
        />
        <path
          d={BLOSSOM_OUTER_PATH}
          fill="none"
          stroke="rgba(255, 255, 255, 0.34)"
          strokeWidth="4.8"
          strokeLinejoin="round"
          transform="translate(60 60) scale(0.95) translate(-60 -60)"
        />
        {/* Radial EdgeLight + crisp outer rim */}
        <path
          d={BLOSSOM_OUTER_PATH}
          fill={`url(#${edgeLightId})`}
          stroke="rgba(255, 255, 255, 0.88)"
          strokeWidth="2.4"
          strokeLinejoin="round"
        />
      </g>

      {/* Luminous inner core pulse */}
      <circle
        className="skydive-core-sheen"
        cx="60"
        cy="60"
        r="26"
        fill={`url(#${coreSheenId})`}
        style={{ transformOrigin: '60px 60px' }}
      />

      {/* Orbital specular highlight arc */}
      <circle
        className="skydive-orbit-arc"
        cx="60"
        cy="60"
        r="50"
        stroke={`url(#${orbitArcId})`}
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeDasharray="52 264"
        fill="none"
        style={{ transformOrigin: '60px 60px' }}
      />

      {/* Steady centered deep-navy DockedCursor */}
      <g className="skydive-cursor-glyph" style={{ transformOrigin: '61px 60px' }}>
        <path
          d={DOCKED_CURSOR_PATH}
          transform="rotate(-12 61 60)"
          fill={`url(#${arrowId})`}
          stroke={active ? 'rgba(155, 227, 251, 0.52)' : 'rgba(200, 222, 241, 0.42)'}
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
};
