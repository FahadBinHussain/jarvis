'use client';

import { useEffect, useState } from 'react';
import { DEFAULT_THEME, SYSTEM_THEME, THEMES, THEME_STORAGE_KEY, resolveTheme } from '@/lib/themes';

/**
 * The theme switch: 'system' follows the OS (prefers-color-scheme, live)
 * plus every shipped theme. The select holds the PREFERENCE, not the
 * resolved theme -- under 'system' the applied theme comes from the OS,
 * and the inline script in the layout resolves it before paint on the
 * next load. A stored preference always wins over the default.
 */
export function ThemePicker() {
  const [preference, setPreference] = useState<string>(DEFAULT_THEME);
  // the listener must not run before the stored preference is known:
  // the initial state is 'system', so an ungated first run would
  // resolve the OS theme and clobber a stored manual pick (caught
  // live 2026-11-12: stored dracula came back as monitor on reload).
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    const stored = localStorage.getItem(THEME_STORAGE_KEY) ?? DEFAULT_THEME;
    setPreference(stored);
    // re-assert what the pre-paint script applied, so the mounted
    // state and the attribute can never disagree.
    document.documentElement.dataset['theme'] = resolveTheme(
      stored,
      window.matchMedia('(prefers-color-scheme: dark)').matches,
    );
    setHydrated(true);
  }, []);

  // while 'system' is active, follow the OS live -- flipping the OS
  // theme re-skins the shell without a reload. the change event alone
  // is NOT enough: edge does not deliver it to a hidden tab (measured
  // 2026-11-09 on the local shell -- 0 events while hidden, though the
  // query value itself updated). so re-read when the tab comes back
  // and on window focus too, or the theme goes stale.
  useEffect(() => {
    if (!hydrated || preference !== SYSTEM_THEME) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      document.documentElement.dataset['theme'] = resolveTheme(SYSTEM_THEME, mq.matches);
    };
    const onVisible = () => {
      if (!document.hidden) apply();
    };
    apply();
    mq.addEventListener('change', apply);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', apply);
    return () => {
      mq.removeEventListener('change', apply);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', apply);
    };
  }, [preference, hydrated]);

  return (
    <label className="mono flex items-center gap-2 text-xs text-[var(--color-ink-dim)]">
      <span className="hidden md:inline">theme</span>
      <select
        aria-label="theme"
        value={preference}
        onChange={(e) => {
          const next = e.target.value;
          setPreference(next);
          localStorage.setItem(THEME_STORAGE_KEY, next);
          document.documentElement.dataset['theme'] =
            next === SYSTEM_THEME
              ? resolveTheme(next, window.matchMedia('(prefers-color-scheme: dark)').matches)
              : next;
        }}
        className="max-w-[6.75rem] cursor-pointer truncate rounded-full border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-1.5 text-xs text-[var(--color-ink)] transition-colors hover:border-[var(--color-accent)] sm:max-w-none"
      >
        <option value={SYSTEM_THEME}>system</option>
        {THEMES.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
    </label>
  );
}
