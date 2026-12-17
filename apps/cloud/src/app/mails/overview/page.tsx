import Link from 'next/link';
import { ConstellationLazy } from '@/components/ConstellationLazy';
import { EnrollNotice } from '@/components/EnrollNotice';
import { ErrorPanel } from '@/components/ErrorPanel';
import { fetchAccounts, type EngineAccount } from '@/lib/mail';
import { shortError } from '@/lib/engine';

/** NOTE (2026-11-28): this page is mail-shaped -- enrolled mailboxes,
 *  watch expiry, sync errors -- and only wears the generic name
 *  "Overview". it is NOT the ecosystem home yet: the real home gets
 *  built once databases/deployments land, aggregating every tab. do
 *  not add non-mail content here to force it; build the home then. */

export const revalidate = 0;

function watchState(a: EngineAccount): { label: string; tone: string } {
  if (a.lastSyncError) return { label: 'sync failing', tone: 'var(--color-danger)' };
  // outlook syncs by delta query on the sweep -- no watch exists by
  // design, so "no watch" would be a false alarm there.
  if (a.provider === 'outlook') return { label: 'delta sync', tone: 'var(--color-accent)' };
  // proton mail arrives over /api/proton/ingest -- no watch exists by
  // design either, so the same false alarm would fire here.
  if (a.provider === 'proton') return { label: 'proton ingest', tone: 'var(--color-accent)' };
  // yahoo mail arrives over the engine's IMAP reader -- no watch
  // exists by design either, so the same false alarm would fire here.
  if (a.provider === 'yahoo') return { label: 'yahoo imap', tone: 'var(--color-accent)' };
  if (!a.watchExpiration) return { label: 'no watch', tone: 'var(--color-warn)' };
  const left = a.watchExpiration - Date.now();
  if (left <= 0) return { label: 'watch lapsed', tone: 'var(--color-danger)' };
  const days = Math.floor(left / 86_400_000);
  return { label: `watch: ${days}d left`, tone: 'var(--color-accent)' };
}

export default async function OverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ enrolled?: string; enroll_error?: string }>;
}) {
  const notice = await searchParams;
  let accounts: EngineAccount[];
  try {
    accounts = await fetchAccounts();
  } catch (e) {
    return (
      <div className="mx-auto w-full max-w-6xl space-y-4">
        <EnrollNotice enrolled={notice.enrolled} error={notice.enroll_error} />
        <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
        <ErrorPanel
          title="the engine did not answer"
          detail={e instanceof Error ? e.message : String(e)}
        />
      </div>
    );
  }

  const failing = accounts.filter((a) => a.lastSyncError);

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <EnrollNotice enrolled={notice.enrolled} error={notice.enroll_error} />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
          <p className="mono mt-1 text-xs text-[var(--color-ink-dim)]">
            {accounts.length} enrolled -- {failing.length} failing -- mirror reads cost zero quota
          </p>
        </div>
        <div className="flex w-[21rem] max-w-full flex-col gap-3">
          <p className="mono text-[11px] uppercase tracking-wide text-[var(--color-ink-dim)]">
            enroll a mailbox
          </p>
          <a
            href="/api/engine/enroll/google"
            className="flex h-12 items-center justify-center gap-3 rounded-full border border-[var(--color-line)] bg-[var(--color-void)] text-[15px] font-medium text-[var(--color-ink)] shadow-sm transition hover:scale-[1.01] hover:bg-[var(--color-panel)]"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden="true">
              <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z" />
              <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z" />
              <path fill="#FBBC05" d="M5.27 14.29A7.18 7.18 0 0 1 4.89 12c0-.8.14-1.57.38-2.29V6.62H1.29a12 12 0 0 0 0 10.76l3.98-3.07z" />
              <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42A11.98 11.98 0 0 0 12 0 12 12 0 0 0 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z" />
            </svg>
            Continue with Google
          </a>
          <a
            href="/api/engine/enroll/microsoft"
            className="flex h-12 items-center justify-center gap-3 rounded-full border border-[var(--color-line)] bg-[var(--color-void)] text-[15px] font-medium text-[var(--color-ink)] shadow-sm transition hover:scale-[1.01] hover:bg-[var(--color-panel)]"
          >
            <svg viewBox="0 0 23 23" className="h-5 w-5" aria-hidden="true">
              <path fill="#f35325" d="M1 1h10v10H1z" />
              <path fill="#81bc06" d="M12 1h10v10H12z" />
              <path fill="#05a6f0" d="M1 12h10v10H1z" />
              <path fill="#ffba08" d="M12 12h10v10H12z" />
            </svg>
            Continue with Microsoft
          </a>
        </div>
      </div>

      {accounts.length === 0 ? (
        <ErrorPanel
          title="no accounts enrolled yet"
          detail="the engine is up and its mirror is empty. enroll the first mailbox with the buttons above -- google consent runs once, the refresh token is stored encrypted on the engine, and sync starts immediately. outlook signs in from the browser too -- the microsoft button starts a microsoft sign-in, no laptop helper needed."
        />
      ) : (
        <>
          <ConstellationLazy accounts={accounts} />
          {failing.length > 0 && (
            <ErrorPanel
              title={`${failing.length} account(s) failing to sync`}
              detail={failing.map((a) => `${a.email}: ${shortError(a.lastSyncError ?? '')}`).join(' | ')}
            />
          )}
          <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="accounts">
            {accounts.map((a) => {
              const w = watchState(a);
              return (
                <Link key={a.email} href="/mails" className="glass group p-4 transition-transform hover:-translate-y-0.5">
                  <p className="truncate text-sm font-medium">{a.email}</p>
                  <p className="mono mt-1 text-[11px] uppercase tracking-wide text-[var(--color-ink-dim)]">{a.provider}</p>
                  <p className="mono mt-2 text-xs" style={{ color: w.tone }}>
                    {w.label}
                  </p>
                  <p className="mono mt-1 text-xs text-[var(--color-ink-dim)]">
                    last sync: {a.lastSyncAt ? new Date(a.lastSyncAt).toLocaleString() : 'never'}
                  </p>
                  {a.lastSyncError && (
                    <p className="mt-2 line-clamp-2 text-xs text-[var(--color-danger)]">{a.lastSyncError}</p>
                  )}
                </Link>
              );
            })}
          </section>
        </>
      )}
    </div>
  );
}
