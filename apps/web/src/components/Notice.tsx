import { useState, type ReactNode } from 'react';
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
 * The only failure surface in the shell. Multi-line or long notices stay
 * compact (single summary line + expandable details toggle) so errors stay
 * loud without eating half the viewport.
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
  const isLong = body.includes('\n') || body.length > 130;
  const [expanded, setExpanded] = useState(false);
  const firstLine = body.split(/\r?\n/, 1)[0]?.trim() ?? body;
  const lineCount = body.split(/\r?\n/).filter((l) => l.trim()).length;

  return (
    <section className={cx('notice', `notice-${kind}`, isLong && !expanded && 'is-compact')} role="alert">
      <div className="notice-mark" aria-hidden="true">
        <AlertTriangleIcon />
      </div>
      <div className="notice-text">
        <div className="notice-head-row">
          <h2 className="notice-title">{title}</h2>
          {isLong && !expanded && (
            <span className="notice-summary" title={body}>
              {firstLine}
            </span>
          )}
          {isLong && (
            <button
              type="button"
              className="notice-toggle"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
            >
              {expanded ? 'hide details' : `details (${lineCount})`}
            </button>
          )}
        </div>
        {(!isLong || expanded) && <p className="notice-body">{body}</p>}
      </div>
      {action ? (
        <button type="button" className="notice-action" onClick={action.onClick}>
          {action.label}
        </button>
      ) : null}
    </section>
  );
}
