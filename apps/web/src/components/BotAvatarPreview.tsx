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
      </defs>

      <path
        d={bot.path}
        fill={`url(#body-${gradId})`}
        stroke="rgba(255,255,255,0.22)"
        strokeWidth="2.2"
      />
      <path
        d={bot.path}
        fill={`url(#sheen-${gradId})`}
        opacity="0.45"
        style={{ transform: 'scale(0.9)', transformOrigin: '60px 44px' }}
      />
      <g
        transform={`translate(${gaze.x.toFixed(2)}, ${gaze.y.toFixed(2)})`}
        className="bot-specimen-eyes"
      >
        <rect x="42" y="45" width="9" height="19" rx="4.5" fill={bot.eyeColor} />
        <rect x="69" y="45" width="9" height="19" rx="4.5" fill={bot.eyeColor} />
      </g>
    </svg>
  );
};
