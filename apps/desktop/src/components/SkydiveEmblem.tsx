import React, { useId } from 'react';

interface SkydiveEmblemProps {
  size?: number;
  active?: boolean;
  animated?: boolean;
  className?: string;
}

/**
 * Crisp scalable OpenAI-Skydive-inspired emblem:
 * glowing translucent white/sky-blue scalloped cloud halo cradling a rounded dark-navy cursor arrow.
 */
export const SkydiveEmblem: React.FC<SkydiveEmblemProps> = ({
  size = 24,
  active = false,
  animated = false,
  className = '',
}) => {
  const uid = useId().replace(/:/g, '');
  const cloudFillId = `skydive-cloud-${uid}`;
  const cloudInnerId = `skydive-inner-${uid}`;
  const rimId = `skydive-rim-${uid}`;
  const arrowId = `skydive-arrow-${uid}`;
  const haloGlowId = `skydive-glow-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={`skydive-emblem ${active ? 'is-active' : ''} ${animated ? 'is-animated' : ''} ${className}`.trim()}
    >
      <defs>
        <radialGradient id={haloGlowId} cx="50%" cy="48%" r="54%">
          <stop offset="45%" stopColor="#38BDF8" stopOpacity="0.65" />
          <stop offset="78%" stopColor="#2563EB" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#1D4ED8" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={cloudFillId} x1="12" y1="8" x2="54" y2="56" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.96" />
          <stop offset="38%" stopColor="#BCEBFF" stopOpacity="0.92" />
          <stop offset="76%" stopColor="#5BB9FF" stopOpacity="0.94" />
          <stop offset="100%" stopColor="#3B82F6" stopOpacity="0.96" />
        </linearGradient>
        <radialGradient id={cloudInnerId} cx="52%" cy="54%" r="44%">
          <stop offset="0%" stopColor="#2B63EB" stopOpacity="0.82" />
          <stop offset="55%" stopColor="#60B6FF" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.1" />
        </radialGradient>
        <linearGradient id={rimId} x1="10" y1="10" x2="54" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.95" />
          <stop offset="50%" stopColor="#BAE6FD" stopOpacity="0.85" />
          <stop offset="100%" stopColor="#38BDF8" stopOpacity="0.95" />
        </linearGradient>
        <linearGradient id={arrowId} x1="20" y1="19" x2="43" y2="45" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#071B44" />
          <stop offset="55%" stopColor="#0A2356" />
          <stop offset="100%" stopColor="#05122E" />
        </linearGradient>
      </defs>

      {/* Outer atmospheric halo */}
      <circle cx="32" cy="32" r="30" fill={`url(#${haloGlowId})`} />

      {/* 7-lobe puffy scalloped cloud silhouette */}
      <path
        d="M32 7.2
           C37.2 7.2 41.4 10.6 42.6 15.1
           C47.1 15.2 51.3 18.2 52.3 22.8
           C55.9 25.9 56.6 31.3 54.0 35.4
           C55.4 40.1 52.8 45.3 48.2 47.0
           C46.5 51.9 41.6 54.9 36.5 54.0
           C33.4 57.3 28.1 57.5 24.6 54.5
           C19.5 55.2 14.7 51.9 13.7 46.8
           C9.2 44.8 7.0 39.5 8.8 34.9
           C6.4 30.5 7.7 25.0 11.7 22.1
           C12.7 17.3 17.0 14.2 21.8 14.7
           C23.4 10.1 27.5 7.2 32 7.2Z"
        fill={`url(#${cloudFillId})`}
        stroke={`url(#${rimId})`}
        strokeWidth="1.35"
      />

      {/* Luminous sky-blue center whirl inside cloud */}
      <circle cx="32" cy="32.5" r="16.5" fill={`url(#${cloudInnerId})`} />

      {/* Rounded dark-navy Skydive cursor arrow pointing toward upper-left */}
      <path
        d="M20.4 22.8
           C19.7 20.4 21.9 18.3 24.3 19.2
           L43.0 26.1
           C45.7 27.1 45.9 30.9 43.3 32.1
           L35.9 35.5
           L32.8 43.2
           C31.7 45.9 27.9 45.7 27.0 42.9
           Z"
        fill={`url(#${arrowId})`}
        stroke="rgba(186, 230, 253, 0.35)"
        strokeWidth="0.7"
        strokeLinejoin="round"
      />
    </svg>
  );
};
