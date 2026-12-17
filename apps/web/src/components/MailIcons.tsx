import type { ReactNode } from 'react';

/**
 * Animated SVG icons for MailSection.
 * All icons have motion per Rule 10 (no static icons anywhere).
 */

export function MailFolderIcon({ folder }: { folder: 'inbox' | 'spam' | 'trash' }): ReactNode {
  if (folder === 'trash') {
    return (
      <svg viewBox="0 0 24 24" className="ico-mail-trash" aria-hidden="true" width="14" height="14">
        <path d="M3 6h18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <path
          d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          className="ico-mail-lid"
        />
        <path
          d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <path d="M10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
    );
  }

  if (folder === 'spam') {
    return (
      <svg viewBox="0 0 24 24" className="ico-mail-spam" aria-hidden="true" width="14" height="14">
        <path
          d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
          className="ico-mail-shield"
        />
        <path d="M12 8v4M12 16h.01" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }

  // inbox
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-inbox" aria-hidden="true" width="14" height="14">
      <rect
        x="2.5"
        y="5.5"
        width="19"
        height="13"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.8"
        fill="none"
      />
      <path
        d="M3.4 7.4 12 13.6l8.6-6.2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
        className="ico-mail-flap"
      />
    </svg>
  );
}

export function ClipIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-clip" aria-hidden="true" width="13" height="13">
      <path
        d="M21.4 11.05 12.25 20.2a5.5 5.5 0 0 1-7.78-7.78l9.19-9.19a3.67 3.67 0 0 1 5.19 5.19l-9.2 9.19a1.83 1.83 0 0 1-2.59-2.6l8.49-8.48"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

export function StarIcon({ filled = true }: { filled?: boolean } = {}): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      className={`ico-mail-star ${filled ? 'is-starred' : 'is-unstarred'}`}
      aria-hidden="true"
      width="14"
      height="14"
    >
      <path
        d="M12 2.5l2.9 6.1 6.6.9-4.8 4.6 1.2 6.6L12 17.5l-5.9 3.2 1.2-6.6L2.5 9.5l6.6-.9z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
        fill={filled ? 'currentColor' : 'none'}
      />
    </svg>
  );
}

export function ThreadChevron(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-thread" aria-hidden="true" width="11" height="11">
      <path
        d="m9 6 6 6-6 6"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

export function CheckIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-check" aria-hidden="true" width="11" height="11">
      <path
        d="M20 6 9 17l-5-5"
        stroke="currentColor"
        strokeWidth="3.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

export function CopyIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-copy" aria-hidden="true" width="14" height="14">
      <rect
        x="9"
        y="9"
        width="12"
        height="12"
        rx="2"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <path
        d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
        className="ico-mail-sheet"
      />
    </svg>
  );
}

export function TrashIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-trash-action" aria-hidden="true" width="14" height="14">
      <path d="M3 6h18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path
        d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        className="ico-mail-lid"
      />
      <path
        d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path d="M10 11v6M14 11v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function WidenIcon({ reading }: { reading: boolean }): ReactNode {
  if (reading) {
    return (
      <svg viewBox="0 0 24 24" className="ico-mail-shrink" aria-hidden="true" width="14" height="14">
        <path
          d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-expand" aria-hidden="true" width="14" height="14">
      <path
        d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

export function BackIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-back" aria-hidden="true" width="14" height="14">
      <path
        d="m12 19-7-7 7-7M19 12H5"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
    </svg>
  );
}

export function ReauthIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-reauth" aria-hidden="true" width="13" height="13">
      <path
        d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <polyline
        points="10 17 15 12 10 7"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <line
        x1="15"
        y1="12"
        x2="3"
        y2="12"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function AlertIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-alert" aria-hidden="true" width="16" height="16">
      <path
        d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <path d="M12 9v4M12 17h.01" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

export function BigMailIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-big" aria-hidden="true" width="56" height="56">
      <rect
        x="2"
        y="4"
        width="20"
        height="16"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <path
        d="m22 7-10 6L2 7"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
        className="ico-mail-flap"
      />
    </svg>
  );
}

export function SearchIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico-mail-search" aria-hidden="true" width="13" height="13">
      <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" fill="none" />
      <path d="m21 21-4.35-4.35" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export function SpinIcon({ size = 14 }: { size?: number }): ReactNode {
  return (
    <span
      className="ico-mail-spin"
      style={{ width: size, height: size }}
      role="status"
      aria-label="loading"
    />
  );
}
