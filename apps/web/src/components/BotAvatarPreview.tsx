import React, { useId, useState } from 'react';
import type { BotSpecimenSpec } from '../data/studioCatalog';

interface Props {
  bot: BotSpecimenSpec;
  size?: number;
  active?: boolean;
}

export const BotAvatarPreview: React.FC<Props> = ({ bot, size = 56, active = false }) => {
  const gradId = useId().replace(/:/g, '');
  const [gaze, setGaze] = useState({ x: 0, y: 0 });

  const handleMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / rect.width - 0.5) * 6;
    const ny = ((e.clientY - rect.top) / rect.height - 0.5) * 4;
    setGaze({
      x: Math.max(-3.5, Math.min(3.5, nx)),
      y: Math.max(-2.5, Math.min(2.5, ny)),
    });
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 120 112"
      className={`bot-specimen-svg ${active ? 'is-active' : ''}`}
      style={{ overflow: 'visible' }}
      onPointerMove={handleMove}
      onPointerLeave={() => setGaze({ x: 0, y: 0 })}
      role="img"
      aria-label={`${bot.name} (${bot.shapeLabel}) avatar`}
    >
      <defs>
        <linearGradient id={`body-${gradId}`} x1="15%" y1="10%" x2="85%" y2="90%">
          <stop offset="0%" stopColor={bot.primary} />
          <stop offset="100%" stopColor={bot.secondary} />
        </linearGradient>
        <linearGradient id={`sheen-${gradId}`} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="rgba(255,255,255,0.34)" />
          <stop offset="100%" stopColor="rgba(255,255,255,0)" />
        </linearGradient>
        <linearGradient id={`santa-red-${gradId}`} x1="10%" y1="8%" x2="90%" y2="92%">
          <stop offset="0%" stopColor="#F87171" />
          <stop offset="48%" stopColor="#DC2626" />
          <stop offset="100%" stopColor="#991B1B" />
        </linearGradient>
        <linearGradient id={`santa-trim-${gradId}`} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#CBD5E1" />
        </linearGradient>
      </defs>

      <path
        d={bot.path}
        fill={`url(#body-${gradId})`}
        stroke={bot.id === 'spark' || bot.id.startsWith('mini_') ? 'rgba(255,255,255,0.65)' : 'rgba(255,255,255,0.22)'}
        strokeWidth="2.2"
      />
      <path
        d={bot.path}
        fill={`url(#sheen-${gradId})`}
        opacity="0.52"
        style={{ transform: 'scale(0.9)', transformOrigin: '60px 44px' }}
      />
      {bot.id === 'mini_bloom' && (
        <circle cx="60" cy="60" r="8" fill="#FFFFFF" opacity="0.92" />
      )}
      {bot.id !== 'spark' && (
        <g
          transform={`translate(${gaze.x.toFixed(2)}, ${gaze.y.toFixed(2)})`}
          className="bot-specimen-eyes"
        >
          {bot.id.startsWith('mini_') ? (
            <>
              <rect x="51" y="45" width="5.5" height="13" rx="2.75" fill={bot.eyeColor} />
              <rect x="63.5" y="45" width="5.5" height="13" rx="2.75" fill={bot.eyeColor} />
            </>
          ) : (
            <>
              <rect x="42" y="45" width="9" height="19" rx="4.5" fill={bot.eyeColor} />
              <rect x="69" y="45" width="9" height="19" rx="4.5" fill={bot.eyeColor} />
            </>
          )}
        </g>
      )}
      <g className="bot-santa-hat" data-testid="bot-santa-hat" pointerEvents="none" transform="translate(0, -1) rotate(-5 60 22)">
        <path
          d="M 39 20 C 42 5 57 -4 74 -1 C 83 1 89 8 88 15 C 83 11 77 10 73 14 C 75 16 77 18 79 20 Z"
          fill={`url(#santa-red-${gradId})`}
          stroke="rgba(127, 29, 29, 0.72)"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
        <path
          d="M 36 20 C 35 16 40 13 45 15 C 49 12 56 12 60 15 C 65 12 72 12 76 15 C 81 13 85 16 84 20 C 85 24 80 26 75 24.5 C 70 26 64 26 60 24.5 C 55 26 49 26 45 24.5 C 40 26 35 24 36 20 Z"
          fill={`url(#santa-trim-${gradId})`}
          stroke="rgba(186, 230, 253, 0.7)"
          strokeWidth="1.05"
          strokeLinejoin="round"
        />
        <circle cx="89.5" cy="14.5" r="5.5" fill={`url(#santa-trim-${gradId})`} />
      </g>
    </svg>
  );
};
