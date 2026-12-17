'use client';

import { useEffect, useState } from 'react';

/**
 * google refuses oauth inside a frame (403), so when this login page
 * loads framed -- the laptop monitor embeds the shell -- the sign-in
 * button below cannot work. say so loudly and point at a new tab
 * instead of letting the click die on a cryptic google error page.
 * top-level this renders nothing.
 */
export function FramedSignInNote() {
  const [href, setHref] = useState<string | null>(null);

  useEffect(() => {
    if (window.self !== window.top) setHref(window.location.href);
  }, []);

  if (!href) return null;

  return (
    <div
      role="note"
      className="rounded-xl border border-[var(--color-line)] px-4 py-3 text-sm"
    >
      sign-in does not work inside the monitor frame — google refuses it.{' '}
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="underline hover:text-[var(--color-accent)]"
      >
        open this page in its own tab
      </a>
      , sign in there, then come back.
    </div>
  );
}
