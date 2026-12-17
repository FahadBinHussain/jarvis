'use client';

import { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';

/**
 * The enrollment result, shown where the oauth callbacks land
 * (/?enrolled=<email> or /?enroll_error=<detail>) instead of on a bare
 * engine page. Dismissing strips the params from the url so a reload
 * does not resurrect the notice.
 */
export function EnrollNotice({ enrolled, error }: { enrolled?: string; error?: string }) {
  const [visible, setVisible] = useState(true);
  if (!enrolled && !error) return null;

  const dismiss = () => {
    setVisible(false);
    const url = new URL(window.location.href);
    url.searchParams.delete('enrolled');
    url.searchParams.delete('enroll_error');
    window.history.replaceState(null, '', url.toString());
  };

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ type: 'spring', stiffness: 320, damping: 28 }}
          className={
            error
              ? 'flex items-start justify-between gap-3 rounded-[1.1rem] border border-[var(--color-danger)] bg-[oklch(0.25_0.08_25/0.35)] p-5'
              : 'glass flex items-start justify-between gap-3 p-5'
          }
          role="status"
        >
          <div className="min-w-0">
            {error ? (
              <>
                <p className="font-semibold text-[var(--color-danger)]">enrollment failed</p>
                <p className="mt-1.5 break-words text-sm leading-relaxed text-[var(--color-ink)]">{error}</p>
                <p className="mono mt-1.5 text-xs text-[var(--color-ink-dim)]">
                  nothing was stored -- try again from the enroll buttons.
                </p>
              </>
            ) : (
              <>
                <p className="font-semibold">
                  enrolled <span className="text-[var(--color-accent)]">{enrolled}</span>
                </p>
                <p className="mono mt-1.5 text-xs leading-relaxed text-[var(--color-ink-dim)]">
                  grant stored encrypted -- first sync is running -- find it in the grid below and in the Mails tab.
                </p>
              </>
            )}
          </div>
          <motion.button
            whileTap={{ scale: 0.88 }}
            onClick={dismiss}
            aria-label="dismiss"
            className="shrink-0 rounded-lg px-2 py-1 text-sm text-[var(--color-ink-dim)] transition-colors hover:text-[var(--color-ink)]"
          >
            ✕
          </motion.button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
