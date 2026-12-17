import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { fetchPatches, RequestError, type PatchAppRow, type PatchPayload, type PatchSlotRow, type PatchVerdict } from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { RefreshIcon, renderSectionIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * The patch monitor: every vendor binary on this machine that carries a
 * hand-applied patch, and whether the patch is still in the file.
 *
 * the whole point is that an app update says nothing when it rewrites a patched
 * file -- no error, no prompt, the feature just stops existing. so a row here is
 * only green when the api counted the patcher's own bytes inside the live file,
 * and a row goes red by itself the poll after a vendor overwrites them.
 *
 * the poll is stat-only (the api persists each file's size+mtime fingerprint),
 * which is why this can sit at 10s for free. "re-scan now" is the one button that
 * makes it read the bytes again, close to a gigabyte of them, and it says so.
 */

const REFRESH_MS = 10_000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: PatchPayload };

const VERDICT: Record<PatchVerdict, { label: string; tone: string }> = {
  live: { label: 'patched', tone: 'is-live' },
  reverted: { label: 'patch gone', tone: 'is-gone' },
  partial: { label: 'partly applied', tone: 'is-partial' },
  unconfigured: { label: 'no path set', tone: 'is-blind' },
  missing: { label: 'file missing', tone: 'is-blind' },
  unreadable: { label: 'cannot read', tone: 'is-blind' },
  // the install is gone, not the patch: ghosted, never red. same colour family
  // as the blind states but a dotted rail instead of a dashed one, because "i
  // removed this app" is known and "i could not look" is not.
  uninstalled: { label: 'not installed', tone: 'is-absent' },
};

function ago(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 2) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function stamp(iso: string): string {
  return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** bytes, only where a reader actually compares files by size. */
function size(mb: number | null): string {
  if (mb === null) return '--';
  return `${(mb / 1024 / 1024).toFixed(1)} mb`;
}

export default function PatchesSection({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [rescanning, setRescanning] = useState(false);

  const load = useCallback(async (fresh: boolean): Promise<void> => {
    if (fresh) setRescanning(true);
    else setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchPatches(fresh) });
    } catch (err) {
      const e = err as RequestError;
      // keep whatever was last on screen: a patch panel that blanks out on a
      // failed re-check reads as "nothing is patched".
      setState((prev) => (prev.phase === 'ready' && !fresh ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    } finally {
      setBusy(false);
      setRescanning(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load(false);
    const timer = window.setInterval(() => void load(false), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, load]);

  if (state.phase === 'loading') return <p className="dim patch-note">reading every patched binary on this machine…</p>;
  if (state.phase === 'error') {
    return (
      <div className="patch-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load(false)}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  const bad = data.summary.attention;

  return (
    <div className="patch-wrap">
      <div className="patch-head">
        <span
          className={cx('patch-chip', bad > 0 ? 'is-gone' : 'is-live')}
          title={`${data.summary.total} watched app(s): ${data.summary.live} carry their patch, ${bad} do not, ${data.summary.uninstalled} are not installed at all`}
        >
          {data.summary.live}/{data.summary.total} patched
        </span>
        {/* spelled out next to the tally, because 8/9 reads exactly like a lost
            patch when the ninth app was simply uninstalled. */}
        {data.summary.uninstalled > 0 && (
          <span className="patch-chip is-absent" title="not a lost patch: the install folder itself is gone, so there is nothing to watch">
            {data.summary.uninstalled} not installed
          </span>
        )}
        <span className="patch-title">watched binaries</span>
        <span className="patch-sub">
          {data.replayed} file(s) unchanged since the last scan · {data.scanned} re-read · checked {stamp(data.checkedAt)}
        </span>
        <span className="grow" />
        <LastUpdatedBadge checkedAt={data.checkedAt} loading={busy || rescanning} />
        <button
          type="button"
          className="patch-rescan"
          onClick={() => void load(true)}
          disabled={rescanning}
          title="re-read every patched file byte by byte (close to a gigabyte, tens of seconds on a cold disk)"
        >
          {rescanning ? 're-reading bytes…' : 're-scan bytes now'}
        </button>
        <button type="button" className="icon-btn" onClick={() => void load(false)} disabled={busy} title="re-check the fingerprints now">
          <RefreshIcon spinning={busy || rescanning} />
          <span className="sr-only">refresh patch state</span>
        </button>
      </div>

      {/* the api's own blind spot, stated rather than hidden: no state dir means
          no persisted fingerprints, so an update while the api was stopped is
          not drift, it is just the new baseline. */}
      {data.stateError && (
        <div className="patch-warn" role="status">
          <strong>persisted baseline off</strong> — {data.stateError}
        </div>
      )}

      {bad > 0 && (
        <p className="patch-note">
          <em>{bad}</em> of {data.summary.total} patched app(s) no longer carry their patch. a vendor (or Windows)
          rewrote the file underneath it — put it back with the command each red row prints, then press re-scan.
        </p>
      )}

      <div className="patch-list">
        {data.apps.map((app) => (
          <PatchRow key={app.id} app={app} />
        ))}
      </div>

      <div className="patch-history-head">
        <span className="patch-history-title">overwrite history</span>
        <span className="patch-history-sub">
          {data.historyError
            ? data.historyError
            : data.history.length === 0
              ? `nothing recorded yet — the api writes one line per detected change to ${data.historyFile ?? '(no path)'}`
              : `${data.history.length} event(s) · newest first · ${data.historyFile ?? ''}`}
        </span>
      </div>

      {data.history.length > 0 && (
        <table className="patch-table">
          <thead>
            <tr>
              <th>when</th>
              <th>app</th>
              <th>what moved</th>
            </tr>
          </thead>
          <tbody>
            {data.history.map((h, idx) => (
              <tr key={`${h.at}-${h.app}-${idx}`} className={cx('patch-row', h.kind === 'verdict-changed' ? 'is-verdict' : 'is-file')}>
                <td className="patch-when">{stamp(h.at)}</td>
                <td className="patch-app">{h.app}</td>
                <td>
                  <span className="patch-event-kind">{h.kind}</span> {h.detail}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <p className="patch-note dim">
        nothing here is inferred from a version number, a file date or an app&apos;s own claims — a row is green only
        because the literal bytes the patcher injected are still counted in the live file (or, for a whole-file copy
        like sethc.exe, because it still hashes the same as what it was copied from).
      </p>
    </div>
  );
}

function PatchRow({ app }: { app: PatchAppRow }): ReactNode {
  const verdict = VERDICT[app.verdict];
  // an app that is not installed has no patch to put back, so it is neither an
  // alarm nor a row that deserves to shout itself open on load.
  const ghost = app.verdict === 'uninstalled';

  return (
    <article className={cx('patch-card', verdict.tone)}>
      <div className="patch-card-head">
        <span className="patch-ico">{renderSectionIcon(app.id)}</span>
        <span className={cx('patch-chip', verdict.tone)}>{verdict.label}</span>
        <span className="patch-app-name">{app.label}</span>
        <span className="patch-what">{app.what}</span>
      </div>

      <p className="patch-detail">{app.detail}</p>

      {app.verdict !== 'live' && app.reapply && (
        <div className={cx('patch-fix', ghost && 'is-absent')}>
          <span className="patch-fix-label">{ghost ? 'if it comes back' : 'put it back'}</span>
          <code className="patch-cmd" title="run this in a terminal; the app usually has to be fully closed first">
            {app.reapply}
          </code>
        </div>
      )}

      {/* OUR patches: one row each. the files behind a patch hang under it --
          the reader sees "auto update is off" once, not once per sentinel. */}
      <div className="patch-group-list">
        {app.patches.map((patch) => {
          const tone = VERDICT[patch.verdict];
          const sentinels = patch.slots.reduce((n, s) => n + s.checks.length, 0);
          const bad = patch.slots.reduce((n, s) => n + s.checks.filter((c) => !c.ok).length, 0);
          return (
            <div className="patch-group" key={patch.name}>
              <div className="patch-group-head">
                <span className={cx('patch-chip', tone.tone)}>{tone.label}</span>
                <span className="patch-group-name">{patch.name}</span>
                <span className="patch-group-sub">
                  {patch.slots.length} file(s) · {sentinels} sentinel(s){bad > 0 ? ` · ${bad} failing` : ''}
                </span>
              </div>
              <details className="patch-slots">
                <summary className="patch-summary">the files behind it — click to inspect</summary>
                {patch.slots.map((slot) => (
                  <SlotBlock key={slot.key} slot={slot} />
                ))}
              </details>
            </div>
          );
        })}
      </div>
    </article>
  );
}

/** one file: where it is, and the sentinels that counted its bytes. */
function SlotBlock({ slot }: { slot: PatchSlotRow }): ReactNode {
  // narrowing slot.fuse does not survive into the bit map's closure, so
  // the wire gets one local that every fuse line below can read.
  const fuse = slot.fuse;
  return (
    <div className="patch-slot" key={slot.key}>
      <div className="patch-slot-file">
        <span className="patch-env" title="the apps/api/.env var holding this path">
          {slot.env}
        </span>
        <span className="patch-path">{slot.file ?? '(unset)'}</span>
        <span className="patch-size">{size(slot.size)}</span>
        <span className="patch-verify" title={slot.reused ? 'the file fingerprint had not moved, so no byte was re-read' : 'bytes re-read at this time'}>
          {slot.reused ? `last read ${slot.verifiedAt ? ago(Date.now() - Date.parse(slot.verifiedAt)) : '--'}` : 're-read this scan'}
        </span>
      </div>
      {slot.error && <p className="patch-slot-error">{slot.error}</p>}

      {slot.checks.length > 0 && (
        <table className="patch-checks">
          <tbody>
            {slot.checks.map((c, idx) => (
              <tr key={`${slot.key}-${idx}`} className={cx('patch-check', c.ok ? 'is-ok' : 'is-bad')}>
                <td className="patch-mark">{c.ok ? 'ok' : 'BAD'}</td>
                <td className="patch-check-label">{c.note}</td>
                <td className="patch-check-needle" title={c.needle}>
                  {c.needle}
                </td>
                <td className="patch-check-expect">{c.expect}</td>
                <td className="patch-check-found">{c.found}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {fuse && (
        <div className="patch-fuse" title={`electron fuse wire v${fuse.wireVersion}, ${fuse.count} fuses, at byte ${fuse.offset} of the exe`}>
          <span className="patch-fuse-label">fuse wire</span>
          {fuse.states.split('').map((state, i) => (
            <span key={`${slot.key}-fuse-${i}`} className={cx('patch-fuse-bit', fuse.names[i] === 'EnableEmbeddedAsarIntegrityValidation' && 'is-marked')}>
              {state}
              <span className="patch-fuse-name">{fuse.names[i]}</span>
            </span>
          ))}
        </div>
      )}

      {slot.modifiedAt && (
        <p className="patch-note dim">
          file on disk modified {stamp(slot.modifiedAt)} · {slot.label}
        </p>
      )}
    </div>
  );
}
