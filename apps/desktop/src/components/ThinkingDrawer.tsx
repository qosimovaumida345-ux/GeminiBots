import React, { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { GeminiPrismIcon } from './ActivityVisualizer';

export const ThinkingDrawer: React.FC<{
  reasoning: string;
  isStreaming?: boolean;
}> = ({ reasoning, isStreaming = false }) => {
  const [open, setOpen] = useState(isStreaming);

  if (!reasoning.trim()) return null;

  return (
    <div className="thinking-drawer" data-testid="thinking-drawer">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          width: '100%',
          background: 'transparent',
          border: 'none',
          color: 'var(--text)',
          cursor: 'pointer',
          padding: 0,
          fontFamily: 'inherit',
          fontSize: 12.5,
          fontWeight: 500,
        }}
      >
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <GeminiPrismIcon active={isStreaming} size={15} />
          <span>{isStreaming ? 'Model fikrlash jarayoni (jonli oqim)...' : 'Model fikrlash xulosasi'}</span>
        </span>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      </button>
      {open && <div className="thinking-body">{reasoning}</div>}
    </div>
  );
};
