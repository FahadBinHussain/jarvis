import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import { cx } from '../cx';
import { renderSectionIcon } from './icons';

/**
 * The section strip.
 *
 * Every section shows in the top bar with smooth browser-tab-style pointer
 * drag-to-reorder (FLIP transform transitions, persisted by the parent).
 */
export default function SectionNav({
  sections,
  activeId,
  onSelect,
  onReorder,
}: {
  sections: SectionDescriptor[];
  activeId: string;
  onSelect: (id: string) => void;
  onReorder?: (orderedIds: string[]) => void;
}): ReactNode {
  const navRef = useRef<HTMLElement | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const flipRectsRef = useRef<Map<string, DOMRect> | null>(null);
  const suppressClickRef = useRef(false);
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;

  useLayoutEffect(() => {
    const prev = flipRectsRef.current;
    const nav = navRef.current;
    if (!prev || !nav) return;
    flipRectsRef.current = null;
    const buttons = Array.from(nav.querySelectorAll<HTMLButtonElement>('button.view'));
    for (const btn of buttons) {
      const id = btn.dataset.viewId;
      if (!id || id === draggingId) continue;
      const oldRect = prev.get(id);
      if (!oldRect) continue;
      const newRect = btn.getBoundingClientRect();
      const dx = oldRect.left - newRect.left;
      const dy = oldRect.top - newRect.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      btn.style.transition = 'none';
      btn.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      void btn.offsetWidth;
      btn.style.transition = 'transform 170ms cubic-bezier(0.2, 0.8, 0.2, 1)';
      btn.style.transform = '';
    }
  }, [sections, draggingId]);

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>, id: string) => {
    if (!onReorder || e.button !== 0) return;
    const nav = navRef.current;
    const btn = e.currentTarget;
    if (!nav) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const startRect = btn.getBoundingClientRect();
    let activeDrag = false;
    let tx = 0;
    let ty = 0;
    let lastSwapAt = 0;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!activeDrag) {
        if (Math.hypot(dx, dy) < 6) return;
        activeDrag = true;
        suppressClickRef.current = true;
        setDraggingId(id);
      }
      ev.preventDefault();

      // Re-anchor against current untransformed layout position so swaps across
      // slots or wrapped rows never drift.
      const curRect = btn.getBoundingClientRect();
      const naturalLeft = curRect.left - tx;
      const naturalTop = curRect.top - ty;
      tx = startRect.left + dx - naturalLeft;
      ty = startRect.top + dy - naturalTop;
      btn.style.transition = 'none';
      btn.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;

      const now = performance.now();
      if (now - lastSwapAt < 180) return;

      const buttons = Array.from(nav.querySelectorAll<HTMLButtonElement>('button.view'));
      let overId: string | null = null;
      for (const b of buttons) {
        const bid = b.dataset.viewId;
        if (!bid || bid === id) continue;
        const r = b.getBoundingClientRect();
        // Use inner 75% hit box to prevent ping-pong swaps on edges during FLIP.
        const padX = r.width * 0.125;
        const padY = r.height * 0.125;
        if (
          ev.clientX >= r.left + padX &&
          ev.clientX <= r.right - padX &&
          ev.clientY >= r.top + padY &&
          ev.clientY <= r.bottom - padY
        ) {
          overId = bid;
          break;
        }
      }

      if (overId) {
        const ids = sectionsRef.current.map((s) => s.id);
        const fromIdx = ids.indexOf(id);
        const toIdx = ids.indexOf(overId);
        if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
          lastSwapAt = now;
          const snapshot = new Map<string, DOMRect>();
          for (const b of buttons) {
            const bid = b.dataset.viewId;
            if (bid) snapshot.set(bid, b.getBoundingClientRect());
          }
          flipRectsRef.current = snapshot;
          const next = [...ids];
          const [moved] = next.splice(fromIdx, 1);
          if (moved) next.splice(toIdx, 0, moved);
          onReorder(next);
        }
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      btn.style.transition = 'transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1)';
      btn.style.transform = '';
      setDraggingId(null);
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 60);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (
      e.key !== 'ArrowRight' &&
      e.key !== 'ArrowLeft' &&
      e.key !== 'ArrowDown' &&
      e.key !== 'ArrowUp' &&
      e.key !== 'Home' &&
      e.key !== 'End'
    ) {
      return;
    }
    const nav = navRef.current;
    if (!nav) return;
    const items = Array.from(nav.querySelectorAll<HTMLButtonElement>('button.view'));
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    let next = idx;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % items.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else next = items.length - 1;
    items[next]?.focus();
  };

  const SECTION_GROUPS: Array<{ title: string; ids: string[] }> = [
    { title: 'Overview', ids: ['birds-eye', 'announcements', 'agent-chat'] },
    { title: 'Accounts & Devices', ids: ['accounts-pool', 'devices', 'vault', 'agents-md'] },
    { title: 'Cloud & Data', ids: ['mails', 'deployments', 'databases', 'checklists', 'sheets'] },
    { title: 'Automation & Media', ids: ['youtube', 'aistudio', 'proton', 'patches', 'sessions', 'mnemora', 'github'] },
  ];

  const assigned = new Set(SECTION_GROUPS.flatMap((g) => g.ids));
  const extra = sections.filter((s) => !assigned.has(s.id));

  const renderBtn = (section: SectionDescriptor) => {
    const up = section.health?.up ?? true;
    const active = section.id === activeId;
    const isDragging = draggingId === section.id;
    return (
      <button
        key={section.id}
        type="button"
        data-view-id={section.id}
        className={cx('view sidebar-item', active && 'is-active', !up && 'is-down', isDragging && 'is-dragging')}
        aria-current={active ? 'page' : undefined}
        onPointerDown={(e) => onPointerDown(e, section.id)}
        onClick={() => {
          if (suppressClickRef.current) return;
          onSelect(section.id);
        }}
        title={[section.label, section.health?.detail, 'drag to reorder tabs'].filter(Boolean).join('\n')}
      >
        <span className="view-ico">{renderSectionIcon(section.id)}</span>
        <span className="view-label">{section.short ?? section.label}</span>
        <span className="grow" />
        <span className={cx('dot', up ? 'is-up' : 'is-down')} aria-hidden="true" />
        <span className="sr-only">{up ? 'up' : 'down'}</span>
      </button>
    );
  };

  return (
    <div className="views-wrap sidebar-nav-wrap">
      <nav
        className={cx('views sidebar-nav', draggingId && 'is-reordering')}
        aria-label="sections"
        ref={navRef}
        onKeyDown={onKeyDown}
      >
        {SECTION_GROUPS.map((group) => {
          const groupSections = sections.filter((s) => group.ids.includes(s.id));
          if (groupSections.length === 0) return null;
          return (
            <div key={group.title} className="sidebar-group">
              <div className="sidebar-group-title">{group.title}</div>
              {groupSections.map(renderBtn)}
            </div>
          );
        })}
        {extra.length > 0 && (
          <div className="sidebar-group">
            <div className="sidebar-group-title">Other</div>
            {extra.map(renderBtn)}
          </div>
        )}
      </nav>
    </div>
  );
}
