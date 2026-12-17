'use client';

/** cmd/ctrl+K palette: jump between surfaces, or out to the engine's
 *  enroll + metrics endpoints. actions only -- it holds no data of its own. */

import { Command } from 'cmdk';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { CLOUD_SURFACES, MAILS_SUBTABS } from '@/lib/sections';

/** top-level surfaces plus the mails sub-tabs, de-duplicated by
 *  href (Mails is in both lists) -- the palette jumps anywhere the
 *  nav goes, including the sub-tabs. */
const PALETTE_SURFACES = [
  ...CLOUD_SURFACES,
  ...MAILS_SUBTABS.filter((s) => !CLOUD_SURFACES.some((c) => c.href === s.href)),
];

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const router = useRouter();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!open) return null;

  const go = (href: string) => {
    setOpen(false);
    router.push(href);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-[16vh] backdrop-blur-sm"
      onClick={() => setOpen(false)}
    >
      <div className="glass w-full max-w-lg overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <Command label="command palette" className="w-full">
          <Command.Input
            autoFocus
            placeholder="jump to a surface..."
            className="w-full border-b border-[var(--color-line)] bg-transparent px-4 py-3 text-sm outline-none placeholder:text-[var(--color-ink-dim)]"
          />
          <Command.List className="max-h-72 overflow-y-auto p-2">
            <Command.Empty className="px-3 py-6 text-center text-sm text-[var(--color-ink-dim)]">
              no surface matches that.
            </Command.Empty>
            <Command.Group heading="surfaces" className="text-xs text-[var(--color-ink-dim)]">
              {PALETTE_SURFACES.map((s) => (
                <Command.Item
                  key={s.id}
                  value={s.label}
                  onSelect={() => go(s.href)}
                  className="cursor-pointer rounded-lg px-3 py-2 text-sm text-[var(--color-ink)] aria-selected:bg-[var(--color-panel-hi)]"
                >
                  go to {s.label}
                </Command.Item>
              ))}
            </Command.Group>
            <Command.Group heading="engine" className="text-xs text-[var(--color-ink-dim)]">
              <Command.Item
                value="enroll a mailbox"
                onSelect={() => {
                  setOpen(false);
                  window.location.href = '/api/engine/enroll';
                }}
                className="cursor-pointer rounded-lg px-3 py-2 text-sm text-[var(--color-ink)] aria-selected:bg-[var(--color-panel-hi)]"
              >
                enroll a mailbox (engine consent flow)
              </Command.Item>
            </Command.Group>
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
