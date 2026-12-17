import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  accountProviderBreakdown,
  fetchMailAccounts,
  RequestError,
  type EngineAccount,
} from '../api';
import { apiUrl } from '../config';
import Notice from './Notice';
import { EnrollNotice } from './EnrollNotice';

/**
 * Overview: enrolled mailboxes, watch expiry, sync errors, enroll buttons.
 *
 * Port of Wopr's mails/overview/page.tsx. The SPA parses ?enrolled= /
 * ?enroll_error= from window.location.search itself (no server component
 * to read searchParams) and hands them to EnrollNotice; the starfield is
 * lazy-loaded so three.js never reaches the first paint.
 *
 * Watch-state rules, ported exactly -- Outlook syncs by delta query, Proton
 * arrives over /api/proton/ingest, Yahoo over the engine's IMAP reader, so
 * none of them HAS a watch by design: a naive "no watch = alarm" would
 * false-alarm on 21 of 83 accounts.
 *
 * NOTE (Wopr, 2026-11-28): this page is mail-shaped -- enrolled mailboxes,
 * watch expiry, sync errors -- and only wears the generic name "Overview".
 * it is NOT the ecosystem home yet. do not add non-mail content here.
 *
 * Data comes from GET /api/mail/accounts (the mail agent's route, shared
 * with the inbox tab). The enroll buttons are plain links to the api's
 * 302 redirects (apps/api/src/enroll.ts) -- the engine owns the OAuth
 * clients and 302s back to ?enrolled= on this tab.
 */

const Constellation = lazy(() => import('./Constellation').then((m) => ({ default: m.Constellation })));

function shortError(error: string): string {
  return error.length > 200 ? `${error.slice(0, 200)}…` : error;
}

/** same rule as the engine's isNeverSeededError (apps/engine/src/server.ts):
 *  an account whose sync died only because no credential/session was ever
 *  stored for it is dark by decision, not failing -- the operator dropped
 *  the two yahoo accounts on purpose (2026-12-05, no seeding), so they
 *  must not feed the "failing to sync" banner or the failing count. the
 *  account card itself still shows its real state below. */
function isNeverSeededError(error: string): boolean {
  return error.includes(' -- seed one first ');
}

function watchState(a: EngineAccount): { label: string; color: string } {
  if (a.lastSyncError) return { label: 'sync failing', color: 'var(--red)' };
  if (a.provider === 'outlook') return { label: 'delta sync', color: 'var(--accent)' };
  if (a.provider === 'proton') return { label: 'proton ingest', color: 'var(--accent)' };
  if (a.provider === 'yahoo') return { label: 'yahoo imap', color: 'var(--accent)' };
  if (!a.watchExpiration) return { label: 'no watch', color: 'var(--amber)' };
  const left = a.watchExpiration - Date.now();
  if (left <= 0) return { label: 'watch lapsed', color: 'var(--red)' };
  const days = Math.floor(left / 86_400_000);
  return { label: `watch: ${days}d left`, color: 'var(--accent)' };
}

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; accounts: EngineAccount[] };

function readEnrollParams(): { enrolled?: string; error?: string } {
  const params = new URLSearchParams(window.location.search);
  return {
    enrolled: params.get('enrolled') ?? undefined,
    error: params.get('enroll_error') ?? undefined,
  };
}

export default function MailsOverviewSection({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [notice] = useState(readEnrollParams);

  const load = useCallback(async (): Promise<void> => {
    try {
      setState({ phase: 'ready', accounts: await fetchMailAccounts() });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  if (state.phase === 'loading') return <p className="dim">reading enrolled mailboxes…</p>;
  if (state.phase === 'error') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <EnrollNotice enrolled={notice.enrolled} error={notice.error} />
        <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600 }}>Overview</h1>
        <Notice kind="bad" title={state.message} body={state.hint} action={{ label: 'try again', onClick: () => void load() }} />
      </div>
    );
  }

  const { accounts } = state;
  const failing = accounts.filter((a) => a.lastSyncError && !isNeverSeededError(a.lastSyncError));
  const breakdown = accountProviderBreakdown(accounts);
  const breakdownText = ` (${breakdown.gmail} gmail, ${breakdown.outlook} outlook${breakdown.proton > 0 ? `, ${breakdown.proton} proton` : ''}${breakdown.yahoo > 0 ? `, ${breakdown.yahoo} yahoo` : ''}${breakdown.other > 0 ? `, ${breakdown.other} other` : ''})`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 1152, margin: '0 auto' }}>
      <EnrollNotice enrolled={notice.enrolled} error={notice.error} />
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600 }}>Overview</h1>
          <p className="dim" style={{ margin: '4px 0 0', fontFamily: 'var(--mono)', fontSize: 12 }}>
            {accounts.length} enrolled{accounts.length > 0 ? breakdownText : ''} -- {failing.length} failing -- mirror reads cost zero quota
          </p>
        </div>
        <div style={{ display: 'flex', width: 336, maxWidth: '100%', flexDirection: 'column', gap: 12 }}>
          <p className="dim" style={{ margin: 0, fontFamily: 'var(--mono)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
            enroll a mailbox
          </p>
          <a
            href={apiUrl('/api/enroll/google')}
            style={{
              display: 'flex',
              height: 48,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              borderRadius: 999,
              border: '1px solid var(--line)',
              background: 'var(--panel)',
              fontSize: 15,
              fontWeight: 500,
              color: 'var(--fg)',
              textDecoration: 'none',
            }}
          >
            Continue with Google
          </a>
          <a
            href={apiUrl('/api/enroll/microsoft')}
            style={{
              display: 'flex',
              height: 48,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              borderRadius: 999,
              border: '1px solid var(--line)',
              background: 'var(--panel)',
              fontSize: 15,
              fontWeight: 500,
              color: 'var(--fg)',
              textDecoration: 'none',
            }}
          >
            Continue with Microsoft
          </a>
        </div>
      </div>

      {accounts.length === 0 ? (
        <Notice
          kind="warn"
          title="no accounts enrolled yet"
          body="the engine is up and its mirror is empty. enroll the first mailbox with the buttons above -- google consent runs once, the refresh token is stored encrypted on the engine, and sync starts immediately. outlook signs in from the browser too -- the microsoft button starts a microsoft sign-in, no laptop helper needed."
        />
      ) : (
        <>
          <Suspense
            fallback={
              <div
                style={{
                  display: 'flex',
                  height: 420,
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 14,
                  color: 'var(--dim)',
                  border: '1px solid var(--line)',
                  borderRadius: '1.1rem',
                }}
              >
                warming up the sky...
              </div>
            }
          >
            <Constellation accounts={accounts} />
          </Suspense>
          {failing.length > 0 && (
            <Notice
              kind="bad"
              title={`${failing.length} account(s) failing to sync`}
              body={failing.map((a) => `${a.email}: ${shortError(a.lastSyncError ?? '')}`).join(' | ')}
            />
          )}
          <section
            aria-label="accounts"
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 16 }}
          >
            {accounts.map((a) => {
              const w = watchState(a);
              return (
                <div
                  key={a.email}
                  style={{
                    border: '1px solid var(--line)',
                    borderRadius: '1.1rem',
                    background: 'var(--panel)',
                    padding: 16,
                  }}
                >
                  <p style={{ margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 14, fontWeight: 500 }}>
                    {a.email}
                  </p>
                  <p className="dim" style={{ margin: '4px 0 0', fontFamily: 'var(--mono)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    {a.provider}
                  </p>
                  <p style={{ margin: '8px 0 0', fontFamily: 'var(--mono)', fontSize: 12, color: w.color }}>{w.label}</p>
                  <p className="dim" style={{ margin: '4px 0 0', fontFamily: 'var(--mono)', fontSize: 12 }}>
                    last sync: {a.lastSyncAt ? new Date(a.lastSyncAt).toLocaleString() : 'never'}
                  </p>
                  {a.lastSyncError && (
                    <p style={{ margin: '8px 0 0', fontSize: 12, color: 'var(--red)', overflowWrap: 'break-word' }}>
                      {a.lastSyncError}
                    </p>
                  )}
                </div>
              );
            })}
          </section>
        </>
      )}
    </div>
  );
}
