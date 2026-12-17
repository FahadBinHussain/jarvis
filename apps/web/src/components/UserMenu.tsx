import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { SessionStatus } from '../api';
import { cx } from '../cx';

/**
 * the signed-in user in the top bar: avatar + name, opening the standard
 * account menu (account info, sign out) -- the Gmail / dashboard pattern.
 *
 * the picture + name come from the google id_token at sign-in (see
 * apps/api/src/auth.ts: the session carries them). a password session has
 * neither, and a session minted before that landed has neither either --
 * both fall back to an initials avatar + the email, never a broken image.
 */

function initials(session: SessionStatus): string {
  const name = (session.name ?? '').trim();
  if (name) {
    const parts = name.split(/\s+/).filter(Boolean);
    const first = parts[0] ?? '';
    const second = parts[1] ?? '';
    if (parts.length >= 2) return (first.charAt(0) + second.charAt(0)).toUpperCase();
    return first.slice(0, 2).toUpperCase();
  }
  const email = (session.email ?? '').trim();
  return email ? email.charAt(0).toUpperCase() : '?';
}

function displayName(session: SessionStatus): string {
  const name = (session.name ?? '').trim();
  if (name) return name;
  return session.email ?? 'signed in';
}

export function UserAvatar({ session, size }: { session: SessionStatus; size: 'sm' | 'lg' }): ReactNode {
  const label = displayName(session);
  if (session.picture) {
    return (
      <img
        className={cx('user-avatar', size === 'lg' && 'is-lg')}
        src={session.picture}
        alt=""
        title={label}
        referrerPolicy="no-referrer"
        onError={(event) => {
          // a dead google photo url must not leave a broken-image icon in
          // the header: hide the img and let the initials behind it show.
          (event.currentTarget as HTMLImageElement).style.display = 'none';
        }}
      />
    );
  }
  return (
    <span className={cx('user-avatar', 'is-initials', size === 'lg' && 'is-lg')} title={label} aria-hidden="true">
      {initials(session)}
    </span>
  );
}

export default function UserMenu({
  session,
  onSignOut,
}: {
  session: SessionStatus;
  onSignOut: () => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // close on a click anywhere else, or Escape -- the menu must never need
  // a second click on its own button to go away.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open ]);

  const method = session.method === 'google' ? 'google' : session.method === 'password' ? 'password' : 'session';

  async function signOut(): Promise<void> {
    setSigningOut(true);
    try {
      await onSignOut();
    } finally {
      setSigningOut(false);
      setOpen(false);
    }
  }

  return (
    <div className="user-menu" ref={rootRef}>
      <button
        type="button"
        className="user-menu-btn"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={displayName(session)}
      >
        <UserAvatar session={session} size="sm" />
        <span className="user-menu-name">{displayName(session)}</span>
        <span className="user-menu-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="user-menu-pop" role="menu" aria-label="account">
          <div className="user-menu-head">
            <UserAvatar session={session} size="lg" />
            <div className="user-menu-id">
              <span className="user-menu-id-name">{displayName(session)}</span>
              <span className="user-menu-id-email">{session.email ?? ''}</span>
            </div>
          </div>
          <div className="user-menu-row">
            <span className="user-menu-row-label">signed in with</span>
            <span className="user-menu-row-value">{method}</span>
          </div>
          <div className="user-menu-divider" />
          <button type="button" className="user-menu-signout" role="menuitem" onClick={() => void signOut()} disabled={signingOut}>
            {signingOut ? 'signing out…' : 'sign out'}
          </button>
        </div>
      )}
    </div>
  );
}
