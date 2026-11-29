import React, { useEffect, useMemo, useState } from 'react';
import type { ChatMessage } from '../lib/runtime';

export interface MinimapGroupItem {
  index: number;
  msgId: string;
  turnLabel: string;
  snippet: string;
  barWidth: number;
  startUserIndex: number;
  endUserIndex: number;
}

export function buildMinimapGroups(messages: ChatMessage[]): MinimapGroupItem[] {
  const userMessages = messages.filter((m) => m.role === 'user');
  const groups: MinimapGroupItem[] = [];
  for (let idx = 0; idx < userMessages.length; idx += 2) {
    const m = userMessages[idx];
    const hasSecond = idx + 1 < userMessages.length;
    const clean = (m.content || '').replace(/\s+/g, ' ').trim();
    const words = clean.split(' ').filter(Boolean);
    const snippet =
      words.length > 0
        ? words.slice(0, 5).join(' ') + (words.length > 5 ? '…' : '')
        : 'Attachment prompt';
    const len = clean.length;
    const barWidth = Math.min(34, Math.max(12, Math.round(12 + (len / 220) * 22)));
    groups.push({
      index: groups.length,
      msgId: m.id,
      turnLabel: hasSecond ? `${idx + 1}-${idx + 2}` : `${idx + 1}`,
      snippet,
      barWidth,
      startUserIndex: idx,
      endUserIndex: hasSecond ? idx + 1 : idx,
    });
  }
  return groups;
}

interface Props {
  messages: ChatMessage[];
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  reducedMotion: boolean;
}

export const ChatMinimapRail: React.FC<Props> = ({
  messages,
  scrollContainerRef,
  reducedMotion,
}) => {
  const userMessages = useMemo(
    () => messages.filter((m) => m.role === 'user'),
    [messages],
  );
  const groups = useMemo(() => buildMinimapGroups(messages), [messages]);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [focusedIdx, setFocusedIdx] = useState<number | null>(null);
  const [activeGroupIdx, setActiveGroupIdx] = useState<number>(0);

  useEffect(() => {
    if (groups.length === 0) return;
    setActiveGroupIdx((prev) => Math.min(prev, groups.length - 1));
  }, [groups.length]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || userMessages.length === 0) return;

    const computeActive = () => {
      if (
        container.scrollTop > 0 &&
        container.scrollHeight > container.clientHeight + 24 &&
        container.scrollTop + container.clientHeight >= container.scrollHeight - 28
      ) {
        setActiveGroupIdx(Math.max(0, Math.floor((userMessages.length - 1) / 2)));
        return;
      }
      const cTop = container.getBoundingClientRect().top;
      const threshold = container.clientHeight * 0.42;
      let activeUserIdx = 0;
      const nodes = container.querySelectorAll<HTMLElement>('.msg-user[data-msg-id]');
      nodes.forEach((el, i) => {
        const relTop = el.getBoundingClientRect().top - cTop;
        if (relTop <= threshold) {
          activeUserIdx = i;
        }
      });
      setActiveGroupIdx(Math.floor(activeUserIdx / 2));
    };

    computeActive();
    container.addEventListener('scroll', computeActive, { passive: true });
    return () => container.removeEventListener('scroll', computeActive);
  }, [scrollContainerRef, userMessages]);

  if (groups.length === 0) return null;

  const activeHover = hoveredIdx ?? focusedIdx;

  const handleJump = (item: MinimapGroupItem) => {
    setActiveGroupIdx(item.index);
    const container = scrollContainerRef.current;
    if (!container) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(item.msgId)
        : item.msgId.replace(/"/g, '\\"');
    const target = container.querySelector<HTMLElement>(`.msg-user[data-msg-id="${escaped}"]`);
    if (target) {
      target.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'start',
      });
    }
  };

  const isDense = groups.length > 16;

  return (
    <nav
      className={`chat-minimap-rail ${isDense ? 'dense' : ''}`}
      data-testid="chat-minimap-rail"
      aria-label="Conversation prompt minimap"
      onMouseLeave={() => setHoveredIdx(null)}
    >
      {groups.map((item) => {
        const dist = activeHover === null ? 99 : Math.abs(item.index - activeHover);
        const scale = reducedMotion
          ? 1
          : dist === 0
            ? 1.32
            : dist === 1
              ? 1.16
              : dist === 2
                ? 1.06
                : 1;
        const isActive = item.index === activeGroupIdx;
        const showPreview = activeHover === item.index;

        return (
          <div
            key={item.msgId}
            className="minimap-item-wrap"
            style={{
              gap: groups.length > 14 ? 3 : undefined,
            }}
          >
            {showPreview && (
              <div
                className="minimap-preview-card"
                data-testid={`minimap-preview-${item.turnLabel}`}
                role="status"
              >
                <span className="minimap-preview-turn">
                  {item.turnLabel.includes('-') ? `Turns ${item.turnLabel}` : `Turn ${item.turnLabel}`}
                </span>
                <span className="minimap-preview-text">{item.snippet}</span>
              </div>
            )}
            <button
              type="button"
              className={`minimap-rail-item ${isActive ? 'active' : ''} ${showPreview ? 'hovered' : ''}`}
              data-testid={`minimap-item-${item.turnLabel}`}
              aria-label={`Jump to turn ${item.turnLabel}: ${item.snippet}`}
              title={`Turn ${item.turnLabel}: ${item.snippet}`}
              onMouseEnter={() => setHoveredIdx(item.index)}
              onFocus={() => setFocusedIdx(item.index)}
              onBlur={() => setFocusedIdx((curr) => (curr === item.index ? null : curr))}
              onClick={() => handleJump(item)}
              style={{
                transform: `scale(${scale})`,
              }}
            >
              <span
                className="minimap-tick-bar"
                style={{ width: `${item.barWidth}px` }}
              />
            </button>
          </div>
        );
      })}
    </nav>
  );
};
