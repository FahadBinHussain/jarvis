import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { fetchGithubProject, RequestError, type GithubProjectPayload } from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { RefreshIcon } from './icons';

/**
 * One github project, as the api reports it.
 *
 * two independent sources, and the panel says which is which:
 *  - the LIVE probe: the api asked the project's own health endpoint just now.
 *    that is the "is it up right now" answer.
 *  - the WATCH report: the project's own watchdog wrote a json state file
 *    after its last run. that carries what a live probe cannot see -- the
 *    failed sends queued in the outbox, and the exit code of that run.
 *
 * the component is generic on purpose: it renders whatever checks the api
 * sends, so the next ten projects need no new panel, only a new section.
 */

const REFRESH_MS = 15_000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: GithubProjectPayload };

function ago(iso: string | null): string {
  if (!iso) return 'never';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const min = Math.round(ms / 60_000);
  if (min < 2) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function stamp(iso: string | null): string {
  if (!iso) return 'never';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export default function GithubProject({
  project,
  active,
}: {
  project: string;
  active: boolean;
}): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchGithubProject(project) });
    } catch (err) {
      const e = err as RequestError;
      // keep the last good picture: a project panel that blanks out because
      // one read failed reads as "the project is gone".
      setState((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    } finally {
      setBusy(false);
    }
  }, [project]);

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, load]);

  if (state.phase === 'loading') return <p className="dim gh-note">asking this project how it is doing…</p>;
  if (state.phase === 'error') {
    return (
      <div className="gh-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load()}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  const bad = data.checks.filter((c) => !c.ok).length;
  const warn = data.checks.filter((c) => c.warning).length;

  return (
    <div className="gh-wrap">
      <div className="gh-head">
        <span className={cx('gh-chip', data.up ? 'is-live' : 'is-gone')} title={`${data.checks.length} check(s): ${data.checks.filter((c) => c.ok).length} pass, ${bad} fail`}>
          {data.up ? 'healthy' : `${bad} failing`}
        </span>
        {warn > 0 && (
          <span className="gh-chip is-warn" title="a failure the project healed from -- worth seeing, not a fault">
            {warn} healed
          </span>
        )}
        <span className="gh-title">{data.project.label}</span>
        {data.project.repo && (
          <span className="gh-repo" title="the repo this project lives in">
            {data.project.repo}
          </span>
        )}
        <span className="grow" />
        <span className="gh-when">checked {ago(data.checkedAt)}</span>
        <button type="button" className="icon-btn" onClick={() => void load()} disabled={busy} title="probe it again right now">
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh project status</span>
        </button>
      </div>

      {data.service && (
        <div className="gh-source">
          <span className="gh-source-label">service</span>
          <span className={cx('gh-source-path', !data.service.reachable && 'is-bad')}>{data.service.url}</span>
          <span className="gh-source-meta">{data.service.detail}</span>
        </div>
      )}

      {data.watch && (
        <div className="gh-source">
          <span className="gh-source-label">watchdog</span>
          <span className="gh-source-path">last ran {ago(data.watch.updatedAt)}</span>
          <span className="gh-source-meta">
            {data.watch.stateError ??
              `${stamp(data.watch.updatedAt)}${data.watch.exitCode !== null ? ` · exit ${data.watch.exitCode}` : ''}${
                data.watch.detail ? ` · ${data.watch.detail}` : ''
              }`}
          </span>
        </div>
      )}

      <div className="gh-list">
        {data.checks.map((c) => (
          <div key={c.id} className={cx('gh-check', c.ok ? 'is-ok' : c.warning ? 'is-warn' : 'is-bad')}>
            <span className="gh-mark">{c.ok ? 'ok' : c.warning ? 'healed' : 'BAD'}</span>
            <span className="gh-check-label">{c.label}</span>
            <span className="gh-check-detail">{c.detail}</span>
          </div>
        ))}
      </div>

      <p className="gh-note dim">
        the service row is a live probe of the project&apos;s own health endpoint, asked just now. the watchdog row is
        what the project&apos;s own watcher reported after its last run -- the two are independent, so a project can be
        up right now and still have a watcher that is not seeing everything.
      </p>
    </div>
  );
}
