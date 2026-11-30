import React, { useRef, useState } from 'react';

interface BaseProps {
  className?: string;
  children: React.ReactNode;
}

type LinkProps = BaseProps &
  React.AnchorHTMLAttributes<HTMLAnchorElement> & {
    as?: 'a';
  };

type ButtonProps = BaseProps &
  React.ButtonHTMLAttributes<HTMLButtonElement> & {
    as: 'button';
  };

export type MagneticButtonProps = LinkProps | ButtonProps;

export const MagneticButton: React.FC<MagneticButtonProps> = (props) => {
  const ref = useRef<HTMLElement | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    if (typeof window !== 'undefined') {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (reduced || e.pointerType === 'touch') return;
    }
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const relX = (e.clientX - (rect.left + rect.width / 2)) / (rect.width / 2);
    const relY = (e.clientY - (rect.top + rect.height / 2)) / (rect.height / 2);
    setOffset({
      x: Math.max(-5, Math.min(5, relX * 5)),
      y: Math.max(-4, Math.min(4, relY * 4)),
    });
  };

  const resetOffset = () => {
    if (offset.x !== 0 || offset.y !== 0) {
      setOffset({ x: 0, y: 0 });
    }
  };

  const styleTransform = {
    transform: `translate3d(${offset.x.toFixed(2)}px, ${offset.y.toFixed(2)}px, 0)`,
  };

  if (props.as === 'button') {
    const { as: _as, className = '', children, style, ...rest } = props;
    return (
      <button
        ref={ref as React.RefObject<HTMLButtonElement>}
        type={rest.type || 'button'}
        className={`magnetic-cta ${className}`.trim()}
        onPointerMove={handlePointerMove}
        onPointerLeave={resetOffset}
        style={{ ...styleTransform, ...style }}
        {...rest}
      >
        {children}
      </button>
    );
  }

  const { as: _as, className = '', children, style, ...rest } = props;
  return (
    <a
      ref={ref as React.RefObject<HTMLAnchorElement>}
      className={`magnetic-cta ${className}`.trim()}
      onPointerMove={handlePointerMove}
      onPointerLeave={resetOffset}
      style={{ ...styleTransform, ...style }}
      {...rest}
    >
      {children}
    </a>
  );
};
