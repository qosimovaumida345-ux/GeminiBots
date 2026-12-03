import React, { useId } from 'react';

export type ModelBrand = 'gemini' | 'claude';

export function inferModelBrand(modelId?: string | null, explicitBrand?: string | null): ModelBrand {
  const b = (explicitBrand || '').trim().toLowerCase();
  if (b === 'claude' || b === 'anthropic') return 'claude';
  if (b === 'gemini' || b === 'google') return 'gemini';
  const id = (modelId || '').trim().toLowerCase();
  if (
    id.includes('claude') ||
    id.includes('opus') ||
    id.includes('fable') ||
    id === 'gemini-4-apex' ||
    id === 'gemini-4-vision'
  ) {
    return 'claude';
  }
  return 'gemini';
}

interface Props {
  brand?: string | null;
  modelId?: string | null;
  size?: number;
  className?: string;
}

export const ModelBrandLogo: React.FC<Props> = ({
  brand,
  modelId,
  size = 15,
  className = '',
}) => {
  const gradId = `gemGrad-${useId().replace(/:/g, '')}`;
  const resolved = inferModelBrand(modelId, brand);

  if (resolved === 'claude') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={`model-brand-logo model-brand-claude ${className}`.trim()}
        style={{ flexShrink: 0, display: 'inline-block' }}
      >
        <g stroke="#D97757" strokeWidth="2.1" strokeLinecap="round">
          <line x1="12" y1="2.4" x2="12" y2="21.6" />
          <line x1="2.4" y1="12" x2="21.6" y2="12" />
          <line x1="5.2" y1="5.2" x2="18.8" y2="18.8" />
          <line x1="18.8" y1="5.2" x2="5.2" y2="18.8" />
          <line x1="7.4" y1="3.3" x2="16.6" y2="20.7" />
          <line x1="20.7" y1="7.4" x2="3.3" y2="16.6" />
        </g>
        <circle cx="12" cy="12" r="2.2" fill="#D97757" />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`model-brand-logo model-brand-gemini ${className}`.trim()}
      style={{ flexShrink: 0, display: 'inline-block' }}
    >
      <defs>
        <linearGradient id={gradId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="52%" stopColor="#9B72CB" />
          <stop offset="100%" stopColor="#D96570" />
        </linearGradient>
      </defs>
      <path
        d="M12 2C12.7 7.6 16.4 11.3 22 12C16.4 12.7 12.7 16.4 12 22C11.3 16.4 7.6 12.7 2 12C7.6 11.3 11.3 7.6 12 2Z"
        fill={`url(#${gradId})`}
      />
    </svg>
  );
};
