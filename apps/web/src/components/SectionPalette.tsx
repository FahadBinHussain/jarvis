import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import { cx } from '../cx';
import { renderSectionIcon } from './icons';

/**
 * The section palette (ctrl+k / cmd+k).
 *
 * A strip with thirteen tabs is still a strip with thirteen tabs: scrolling it
 * fixes the truncated labels, it does not fix "find the github tab in a hurry".
 * The searchable palette is the power answer -- one key, type a few letters,
 * land on the section.
 */
export default function SectionPalette({
  sections,
  activeId,
  onSelect,
  onClose,
}: {
  sections: SectionDescriptor[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}): ReactNode {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sections;
    return sections.filter(
      (s) => s.label.toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
    );
  }, [sections, query]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => (items.length === 0 ? 0 : Math.min(c + 1, items.length - 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = items[cursor];
      if (item) {
        onSelect(item.id);
        onClose();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="palette-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label="jump to a section"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          className="palette-input"
          placeholder="jump to a section -- type a few letters"
          value={query}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="palette-list" role="listbox">
          {items.length === 0 && <div className="palette-empty">nothing matches “{query}”</div>}
          {items.map((section, i) => {
            const up = section.health?.up ?? true;
            return (
              <button
                key={section.id}
                type="button"
                role="option"
                aria-selected={i === cursor}
                className={cx('palette-item', i === cursor && 'is-cursor', section.id === activeId && 'is-active')}
                onMouseEnter={() => setCursor(i)}
                onClick={() => {
                  onSelect(section.id);
                  onClose();
                }}
              >
                <span className="view-ico">{renderSectionIcon(section.id)}</span>
                <span className="palette-name">{section.label}</span>
                <span className="palette-id">{section.id}</span>
                <span className={cx('dot', up ? 'is-up' : 'is-down')} aria-hidden="true" />
              </button>
            );
          })}
        </div>
        <div className="palette-foot">
          ↑ ↓ move · enter open · esc close · ctrl+k toggles
        </div>
      </div>
    </div>
  );
}
