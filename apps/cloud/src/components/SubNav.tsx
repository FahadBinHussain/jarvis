'use client';

/**
 * The sub-tab bar inside the Mails section: Mails / Overview /
 * API Keys / Pulse. Reads MAILS_SUBTABS from the registry and
 * nothing else -- a new mails sub-tab is one line there, never a
 * component edit. Deliberately plainer than the top Nav (smaller
 * pills, no animated pill) so the two levels read as parent/child,
 * not as two navs fighting.
 */

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { MAILS_SUBTABS } from '@/lib/sections';

export function SubNav() {
  const pathname = usePathname();
  return (
    <nav
      className="flex max-w-full items-center gap-1 overflow-x-auto border-b border-[var(--color-line)] pb-3"
      aria-label="mail sections"
    >
      {MAILS_SUBTABS.map((s) => {
        // /mails itself is the exact match -- every sub-tab href
        // starts with /mails, so a prefix match would light up
        // Mails on every sub-tab.
        const active = s.href === '/mails' ? pathname === '/mails' : pathname.startsWith(s.href);
        return (
          <Link
            key={s.id}
            href={s.href}
            aria-current={active ? 'page' : undefined}
            className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-medium tracking-wide transition-colors ${
              active
                ? 'border border-[var(--color-line)] bg-[var(--color-panel-hi)] text-[var(--color-accent)]'
                : 'text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]'
            }`}
          >
            {s.label}
          </Link>
        );
      })}
    </nav>
  );
}
