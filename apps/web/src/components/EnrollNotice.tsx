import { useState, type ReactNode } from 'react';

/**
 * The enrollment result, shown where the oauth callbacks land
 * (/?enrolled=<email> or /?enroll_error=<detail>) instead of on a bare
 * engine page. Dismissing strips the params from the url so a reload
 * does not resurrect the notice.
 *
 * Port of Wopr's EnrollNotice.tsx. The SPA has no server component to
 * read searchParams, so the Overview tab parses window.location.search
 * itself and passes the values in as props. Animations dropped (D5) --
 * the notice appears and dismisses without motion.
 */
export function EnrollNotice({ enrolled, error }: { enrolled?: string; error?: string }): ReactNode {
  const [visible, setVisible] = useState(true);
  if (!enrolled && !error) return null;
  if (!visible) return null;

  const dismiss = () => {
    setVisible(false);
    const url = new URL(window.location.href);
    url.searchParams.delete('enrolled');
    url.searchParams.delete('enroll_error');
    window.history.replaceState(null, '', url.toString());
  };

  return (
    <div
      role="status"
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 12,
        borderRadius: '1.1rem',
        border: `1px solid ${error ? 'var(--red)' : 'var(--line-2)'}`,
        background: error ? 'var(--notice-bg)' : 'var(--panel)',
        padding: 20,
      }}
    >
      <div style={{ minWidth: 0 }}>
        {error ? (
          <>
            <p style={{ margin: 0, fontWeight: 600, color: 'var(--red)' }}>enrollment failed</p>
            <p style={{ margin: '6px 0 0', fontSize: 14, lineHeight: 1.6, overflowWrap: 'break-word' }}>{error}</p>
            <p className="dim" style={{ margin: '6px 0 0', fontFamily: 'var(--mono)', fontSize: 12 }}>
              nothing was stored -- try again from the enroll buttons.
            </p>
          </>
        ) : (
          <>
            <p style={{ margin: 0, fontWeight: 600 }}>
              enrolled <span style={{ color: 'var(--accent)' }}>{enrolled}</span>
            </p>
            <p className="dim" style={{ margin: '6px 0 0', fontFamily: 'var(--mono)', fontSize: 12, lineHeight: 1.6 }}>
              grant stored encrypted -- first sync is running -- find it in the grid below and in the Mails tab.
            </p>
          </>
        )}
      </div>
      <button
        type="button"
        onClick={dismiss}
        aria-label="dismiss"
        style={{
          flexShrink: 0,
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          borderRadius: 8,
          padding: '4px 8px',
          fontSize: 14,
          color: 'var(--dim)',
        }}
      >
        ✕
      </button>
    </div>
  );
}
