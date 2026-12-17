'use client';

/**
 * The tab strip. Every icon is animated (house rule: no static icons
 * anywhere) -- each glyph is an SVG whose strokes draw/rotate via motion
 * on hover and settle into a "live" state on the active tab.
 */

import { motion } from 'motion/react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { CLOUD_SURFACES } from '@/lib/sections';

function OverviewIcon({ active }: { active: boolean }) {
  return (
    <motion.svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      whileHover={{ rotate: 90 }}
      animate={{ rotate: active ? 45 : 0 }}
      transition={{ type: 'spring', stiffness: 260, damping: 20 }}
      aria-hidden
    >
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3" strokeLinecap="round" />
    </motion.svg>
  );
}

function MailsIcon({ active }: { active: boolean }) {
  return (
    <motion.svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      whileHover={{ y: -2 }}
      animate={{ scale: active ? 1.12 : 1 }}
      transition={{ type: 'spring', stiffness: 300, damping: 18 }}
      aria-hidden
    >
      <rect x="3" y="5.5" width="18" height="13" rx="2" />
      <motion.path
        d="M3.5 7l8.5 6 8.5-6"
        strokeLinecap="round"
        strokeLinejoin="round"
        animate={{ pathLength: active ? [0.4, 1] : 1 }}
        transition={{ duration: 0.6 }}
      />
    </motion.svg>
  );
}

function PulseIcon({ active }: { active: boolean }) {
  return (
    <motion.svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      aria-hidden
    >
      <motion.path
        d="M3 12h4l2.5-6 4 12L16 12h5"
        strokeLinecap="round"
        strokeLinejoin="round"
        animate={active ? { pathLength: [0, 1], opacity: [0.4, 1] } : { pathLength: 1 }}
        transition={active ? { duration: 1.1, repeat: Infinity, repeatDelay: 0.8 } : { duration: 0.2 }}
      />
    </motion.svg>
  );
}

function ApiKeysIcon({ active }: { active: boolean }) {
  return (
    <motion.svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      whileHover={{ rotate: -25 }}
      animate={{ rotate: active ? -15 : 0 }}
      transition={{ type: 'spring', stiffness: 300, damping: 18 }}
      aria-hidden
    >
      <circle cx="8" cy="14" r="4" />
      <path d="M11 11l8-8M15 6l2.5 2.5M18 3l2.5 2.5" strokeLinecap="round" strokeLinejoin="round" />
    </motion.svg>
  );
}

function SheetsIcon({ active }: { active: boolean }) {
  return (
    <motion.svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      whileHover={{ rotate: -8 }}
      animate={{ scale: active ? 1.12 : 1 }}
      transition={{ type: 'spring', stiffness: 300, damping: 18 }}
      aria-hidden
    >
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M4 9.5h16M4 15h16M9.5 9.5v10M15 9.5v10" strokeLinecap="round" />
    </motion.svg>
  );
}

/** the Mnemora mark: a crescent moon + a small star -- the
 *  memory that returns every night. animated like every other
 *  tab icon (house rule: no static icons anywhere). */
function MnemoraIcon({ active }: { active: boolean }) {
  return (
    <motion.svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      whileHover={{ rotate: -20 }}
      animate={{ scale: active ? 1.12 : 1 }}
      transition={{ type: 'spring', stiffness: 300, damping: 18 }}
      aria-hidden
    >
      <path d="M20 13.5A8.5 8.5 0 0 1 10.5 4 8.5 8.5 0 1 0 20 13.5Z" strokeLinejoin="round" />
      <path d="M17.5 2.5v3M16 4h3" strokeLinecap="round" />
    </motion.svg>
  );
}

/** the Checklists mark: a clipboard with three checkable lines --
 *  the top tick draws itself when the tab is active, like a box
 *  being ticked off. animated like every other tab icon (house
 *  rule: no static icons anywhere). */
function ChecklistsIcon({ active }: { active: boolean }) {
  return (
    <motion.svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      whileHover={{ y: -2 }}
      animate={{ scale: active ? 1.12 : 1 }}
      transition={{ type: 'spring', stiffness: 300, damping: 18 }}
      aria-hidden
    >
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 4.5V3h6v1.5" strokeLinecap="round" />
      <motion.path
        d="M8.5 10.5l2 2 3.5-4"
        strokeLinecap="round"
        strokeLinejoin="round"
        animate={{ pathLength: active ? [0, 1] : 1 }}
        transition={{ duration: 0.5 }}
      />
      <path d="M13.5 15.5h3M8.5 15.5h2" strokeLinecap="round" />
    </motion.svg>
  );
}

/** the fallback for a tab id with no icon yet: a neutral animated
 *  mark, never another tab's icon -- a new tab must look unfinished,
 *  not mislabeled. (same rule the local shell lives by.) */
function GenericIcon({ active }: { active: boolean }) {
  return (
    <motion.svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      whileHover={{ rotate: 90 }}
      animate={{ rotate: active ? 45 : 0 }}
      transition={{ type: 'spring', stiffness: 260, damping: 20 }}
      aria-hidden
    >
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <circle cx="12" cy="12" r="2.5" />
    </motion.svg>
  );
}

const ICONS: Record<string, (props: { active: boolean }) => React.ReactNode> = {
  overview: OverviewIcon,
  mails: MailsIcon,
  pulse: PulseIcon,
  apikeys: ApiKeysIcon,
  sheets: SheetsIcon,
  checklists: ChecklistsIcon,
  mnemora: MnemoraIcon,
};

export function Nav() {
  const pathname = usePathname();
  return (
    <nav className="flex max-w-full items-center gap-1.5 overflow-x-auto" aria-label="sections">
      {CLOUD_SURFACES.map((s) => {
        // no '/' href exists anymore (overview moved to /overview, 2026-11-18),
        // so a plain prefix match is exact enough for every tab.
        const active = pathname.startsWith(s.href);
        const Icon = ICONS[s.icon] ?? GenericIcon;
        return (
          <Link
            key={s.id}
            href={s.href}
            className={`relative flex shrink-0 items-center gap-2 rounded-full px-3.5 py-2 text-sm transition-colors ${
              active ? 'text-[var(--color-accent)]' : 'text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]'
            }`}
          >
            {active && (
              <motion.span
                layoutId="nav-pill"
                className="absolute inset-0 rounded-full border border-[var(--color-line)] bg-[var(--color-panel-hi)]"
                transition={{ type: 'spring', stiffness: 380, damping: 30 }}
              />
            )}
            <span className="relative z-10 flex items-center gap-2">
              <Icon active={active} />
              <span className="font-medium tracking-wide">{s.label}</span>
            </span>
          </Link>
        );
      })}
    </nav>
  );
}
