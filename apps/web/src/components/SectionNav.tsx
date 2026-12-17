import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import { cx } from '../cx';
import { MoreIcon, renderSectionIcon } from './icons';

/**
 * The section strip.
 *
 * It used to squeeze every tab until the labels read "bird's-…", "youtu…" --
 * thirteen tabs in one 52px header row, and the tail of the row was simply
 * gone. The industry answer (chrome's overflow chevron, firefox's scrollable
 * strip, vs code's scroll + command palette) is three things, and this is all
 * three:
 *
 *   - a tab label is NEVER truncated: the strip scrolls (wheel, trackpad,
 *     arrow keys), and the active tab scrolls itself into view;
 *   - whatever does not fit is one click away in the overflow menu;
 *   - ctrl+k opens a searchable palette over every section.
 */
export default function SectionNav({
  sections,
  activeId,
  onSelect,
}: {
  sections: SectionDescriptor[];
  activeId: string;
  onSelect: (id: string) => void;
}): ReactNode {
  const navRef = useRef<HTMLElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // left/right: is there more of the strip on that side. over: does the strip
  // overflow at all (which is what puts the overflow button on screen).
  const [scroll, setScroll] = useState({ over: false, left: false, right: false });

  const measure = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const max = nav.scrollWidth - nav.clientWidth;
    setScroll({
      over: max > 1,
      left: nav.scrollLeft > 1,
      right: nav.scrollLeft < max - 1,
    });
  }, []);

  // measure after the tabs are in the DOM, and again whenever the list changes.
  useLayoutEffect(() => {
    measure();
  }, [measure, sections]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const ro = new ResizeObserver(measure);
    ro.observe(nav);
    nav.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      nav.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  // a vertical wheel over the strip moves it sideways, like every browser's
  // tab strip. without this the wheel does nothing and the hidden tabs look
  // unreachable.
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (nav.scrollWidth <= nav.clientWidth + 1) return;
      const before = nav.scrollLeft;
      nav.scrollLeft += e.deltaY;
      if (nav.scrollLeft !== before) e.preventDefault();
    };
    nav.addEventListener('wheel', onWheel, { passive: false });
    return () => nav.removeEventListener('wheel', onWheel);
  }, []);

  // the active tab must be visible, wherever it is in the order.
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const el = nav.querySelector<HTMLElement>(`[data-view-id="${CSS.escape(activeId)}"]`);
    el?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [activeId, sections]);

  // a click outside the menu closes it.
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      const wrap = wrapRef.current;
      if (wrap && !wrap.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [menuOpen]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape' && menuOpen) {
      e.stopPropagation();
      setMenuOpen(false);
      return;
    }
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
    const nav = navRef.current;
    if (!nav) return;
    const items = Array.from(nav.querySelectorAll<HTMLButtonElement>('button.view'));
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    let next = idx;
    if (e.key === 'ArrowRight') next = (idx + 1) % items.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else next = items.length - 1;
    items[next]?.focus();
    items[next]?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  };

  return (
    <div className="views-wrap" ref={wrapRef}>
      <nav
        className={cx('views', scroll.left && 'can-scroll-left', scroll.right && 'can-scroll-right')}
        aria-label="sections"
        ref={navRef}
        onKeyDown={onKeyDown}
      >
        {sections.map((section) => {
          const up = section.health?.up ?? true;
          const active = section.id === activeId;
          return (
            <button
              key={section.id}
              type="button"
              data-view-id={section.id}
              className={cx('view', active && 'is-active', !up && 'is-down')}
              aria-current={active ? 'page' : undefined}
              onClick={() => onSelect(section.id)}
              title={[section.label, section.health?.detail].filter(Boolean).join('\n')}
            >
              <span className="view-ico">{renderSectionIcon(section.id)}</span>
              <span className="view-label">{section.short ?? section.label}</span>
              <span className={cx('dot', up ? 'is-up' : 'is-down')} aria-hidden="true" />
              <span className="sr-only">{up ? 'up' : 'down'}</span>
            </button>
          );
        })}
      </nav>

      {scroll.over && (
        <button
          type="button"
          className="nav-more"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          title="all sections -- the ones that do not fit the strip"
          onClick={() => setMenuOpen((v) => !v)}
        >
          <MoreIcon />
          <span className="sr-only">all sections</span>
        </button>
      )}

      {scroll.over && menuOpen && (
        <div className="nav-menu" role="menu">
          {sections.map((section) => {
            const up = section.health?.up ?? true;
            const active = section.id === activeId;
            return (
              <button
                key={section.id}
                type="button"
                role="menuitem"
                className={cx('nav-menu-item', active && 'is-active', !up && 'is-down')}
                onClick={() => {
                  onSelect(section.id);
                  setMenuOpen(false);
                }}
              >
                <span className="view-ico">{renderSectionIcon(section.id)}</span>
                <span className="nav-menu-label">{section.label}</span>
                <span className="nav-menu-id">{section.id}</span>
                <span className={cx('dot', up ? 'is-up' : 'is-down')} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
