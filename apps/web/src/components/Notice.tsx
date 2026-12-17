import type { ReactNode } from 'react';
import { cx } from '../cx';

function AlertTriangleIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" className="ico ico-alert-tri" aria-hidden="true">
      <path
        d="M12 2.8 21.6 19.8c.4.7-.1 1.6-.9 1.6H3.3c-.8 0-1.3-.9-.9-1.6L12 2.8z"
        className="ico-alert-border"
      />
      <line x1="12" y1="8.5" x2="12" y2="13.5" className="ico-alert-bar" />
      <circle cx="12" cy="17" r="1.1" className="ico-alert-dot" />
    </svg>
  );
}

/**
 * The only failure surface in the shell. It exists so nothing can fail
 * quietly: a dead backend, a bad config value or an unreachable api all end
 * up here with the exact url and the exact fix.
 */
export default function Notice({
  kind = 'bad',
  title,
  body,
  action,
}: {
  kind?: 'bad' | 'warn';
  title: string;
  body: string;
  action?: { label: string; onClick: () => void };
}): ReactNode {
  return (
    <section className={cx('notice', `notice-${kind}`)} role="alert">
      <div className="notice-mark" aria-hidden="true">
        <AlertTriangleIcon />
      </div>
      <div className="notice-text">
        <h2 className="notice-title">{title}</h2>
        <p className="notice-body">{body}</p>
      </div>
      {action ? (
        <button type="button" className="notice-action" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </section>
  );
}
