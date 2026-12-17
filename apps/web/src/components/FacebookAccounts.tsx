import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  captureFacebookAccount,
  closeFacebookTab,
  closeFacebookWindow,
  fetchFacebookStatus,
  forgetFacebookAccount,
  openFacebookBlankLogin,
  openFacebookTab,
  openFacebookWindow,
  relabelFacebookAccount,
  RequestError,
  switchFacebookAccount,
  type FacebookPayload,
  type FacebookProfileRow,
} from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { RefreshIcon } from './icons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

/**
 * Facebook account pool.
 *
 * the helper owns every rule -- facebook.com\facebook-account.ps1 knows that
 * a facebook web session IS its cookie set (c_user / xs / datr plus the rest
 * of the .facebook.com jar), that the loaded facebook.com page itself proves
 * which account those cookies belong to, and that only a logout ends a
 * session. this panel only asks it what is true and presses the verbs it
 * exposes.
 *
 * the rule the UI has to state out loud: a switch is a COOKIE REPLAY. the
 * helper injects the stored cookies into the real Edge tab over CDP, reloads
 * it and verifies the loaded page proves it is that account. there is no
 * logout and no login -- but the facebook tab on the operator's screen IS the
 * thing being switched, so it reloads while they watch. the "See all profiles"
 * panel does not respond to automation at all, which is why the replay exists.
 *
 * the second rule: a snapshot is only worth what the session is worth. if the
 * stored session died server-side the replay is rejected and the panel says so
 * -- sign that account in once, capture it again, and the pool is whole.
 *
 * and the third: a capture is taken from the account that is logged in RIGHT
 * NOW, so the name asked for is the name that account should be known by.
 */

const REFRESH_MS = 4_000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: FacebookPayload };

type Banner = { tone: 'sent' | 'bad'; title: string; body: string };

const STATE_TONE: Record<string, string> = {
  live: 'is-live',
  stored: 'is-stored',
};

function ago(iso: string | null): string {
  if (!iso) return 'never';
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'never';
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

export default function FacebookAccounts({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  // the row being renamed: which account, and what it is being renamed TO.
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      setState({ phase: 'ready', data: await fetchFacebookStatus() });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = setInterval(() => {
      if (active && pending === null) void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, load, pending]);

  const run = useCallback(
    async (label: string, action: () => Promise<{ ok: boolean; message: string }>): Promise<void> => {
      setPending(label);
      setBanner(null);
      try {
        const result = await action();
        setBanner({ tone: result.ok ? 'sent' : 'bad', title: label, body: result.message });
        await load();
      } catch (err) {
        const e = err as RequestError;
        setBanner({ tone: 'bad', title: label, body: `${e.message} — ${e.hint}` });
      } finally {
        setPending(null);
      }
    },
    [load],
  );

  const onSwitch = useCallback(
    (row: FacebookProfileRow): Promise<void> =>
      run(`switch to ${row.name}`, () => switchFacebookAccount(row.name)),
    [run],
  );

  const onOpenTab = useCallback(
    (row: FacebookProfileRow): Promise<void> =>
      run(`open tab for ${row.name}`, () => openFacebookTab(row.name)),
    [run],
  );

  const onCloseTab = useCallback(
    (row: FacebookProfileRow): Promise<void> =>
      run(`close tab for ${row.name}`, () => closeFacebookTab(row.name)),
    [run],
  );

  const onOpenWindow = useCallback(
    (row: FacebookProfileRow): Promise<void> =>
      run(`open window for ${row.name}`, () => openFacebookWindow(row.name)),
    [run],
  );

  const onCloseWindow = useCallback(
    (row: FacebookProfileRow): Promise<void> =>
      run(`close window for ${row.name}`, () => closeFacebookWindow(row.name)),
    [run],
  );

  const onForget = useCallback(
    (row: FacebookProfileRow): Promise<void> => {
      // this one moves the snapshot file aside. ask first, and the prompt names
      // the account, so a mis-click cannot hit the wrong one.
      if (!window.confirm(`forget the stored session for ${row.name}? it can be captured again.`)) {
        return Promise.resolve();
      }
      return run(`forget ${row.name}`, () => forgetFacebookAccount(row.name));
    },
    [run],
  );

  const onCapture = useCallback((): Promise<void> => {
    const suggested = state.phase === 'ready' && state.data.live.profile ? state.data.live.profile : '';
    const name = window.prompt(
      'name the account that is logged in right now (the capture takes its cookies):',
      suggested,
    );
    if (!name || !name.trim()) return Promise.resolve();
    return run(`capture ${name.trim()}`, () => captureFacebookAccount(name.trim()));
  }, [run, state]);

  const onOpenBlank = useCallback(
    (): Promise<void> =>
      run('open a blank login tab', async () => {
        const result = await openFacebookBlankLogin();
        return {
          ...result,
          message: result.ok
            ? `${result.message} — sign that account in there, then press "capture this session".`
            : result.message,
        };
      }),
    [run],
  );

  // ---- renaming a row ------------------------------------------------------
  // A LABEL IS OPERATOR-CHOSEN. the account was captured under whatever name was
  // typed at the time, and that name can be plain wrong - the name facebook
  // renders is the truth. so every row can be renamed in place.
  const onEdit = useCallback((row: FacebookProfileRow): void => {
    setEditing(row.name);
    setDraft(row.name);
  }, []);

  const onCancelEdit = useCallback((): void => {
    setEditing(null);
    setDraft('');
  }, []);

  const onRename = useCallback(
    async (row: FacebookProfileRow, next: string): Promise<void> => {
      const name = next.trim();
      if (!name || name === row.name) {
        onCancelEdit();
        return;
      }
      await run(`rename ${row.name}`, () => relabelFacebookAccount(row.name, name));
      onCancelEdit();
    },
    [onCancelEdit, run],
  );

  if (state.phase === 'loading') return <p className="dim accounts-note">asking the facebook helper…</p>;
  if (state.phase === 'error') {
    return (
      <div className="accounts-wrap">
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load()}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  const live = data.live;
  const chip = live.signedIn
    ? { label: 'live', tone: 'is-live' }
    : { label: 'no live session', tone: 'is-dead' };
  const rows = [...data.profiles].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="accounts-wrap">
      <div className="accounts-head">
        <span className={cx('accounts-chip', chip.tone)}>{chip.label}</span>
        <span className="accounts-title">facebook accounts</span>
        <span className="accounts-sub">
          {data.counts.profiles} captured account(s)
          {live.signedIn ? ` · live: ${live.profile ?? 'unnamed session'}` : ''}
        </span>
        <span className="grow" />
        <button
          type="button"
          className="accounts-action"
          onClick={() => void onOpenBlank()}
          disabled={pending !== null}
          title="open a blank facebook login tab (its own browser context, so the login screen always shows). sign the account in there by hand, then press capture this session."
        >
          {pending === 'open a blank login tab' ? 'opening…' : 'open a blank login tab'}
        </button>
        <button
          type="button"
          className="accounts-action"
          onClick={() => void onCapture()}
          disabled={pending !== null}
          title="snapshot the account that is logged in right now, so it can be switched back to later"
        >
          {pending?.startsWith('capture ') ? 'capturing…' : 'capture this session'}
        </button>
        <LastUpdatedBadge checkedAt={data.checkedAt} loading={busy} />
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load()}
          disabled={busy}
          title="re-run status-all now"
        >
          <RefreshIcon spinning={busy} />
          <span className="sr-only">refresh facebook accounts</span>
        </button>
      </div>

      {banner && (
        <div className={cx('accounts-banner', banner.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{banner.title}</strong> — {banner.body}
        </div>
      )}

      {data.counts.profiles === 0 && (
        <div className="accounts-banner is-warn" role="status">
          <strong>no account captured yet</strong> — log one in inside facebook, then press{' '}
          <em>capture this session</em>. after that every switch is a cookie replay: no logout, no login.
        </div>
      )}

      {data.blankLogin?.pending && (
        <div className="accounts-banner is-warn" role="status">
          <strong>a blank login tab is open</strong> — sign the account in there, then press{' '}
          <em>capture this session</em>. that capture reads the blank tab&apos;s own cookie jar, so the identity and
          the cookies can never disagree.
        </div>
      )}

      <dl className="accounts-facts">
        <div>
          <dt>live account</dt>
          <dd>{live.profile ?? '--'}</dd>
        </div>
        <div>
          <dt>live c_user</dt>
          <dd className="accounts-mono">{live.cUser ?? '--'}</dd>
        </div>
        <div>
          <dt>snapshots live in</dt>
          <dd title={data.store ?? undefined}>{data.store || '--'}</dd>
        </div>
        <div>
          <dt>helper</dt>
          <dd title={data.helper ?? undefined}>{data.helper || '--'}</dd>
        </div>
        <div>
          <dt>status read</dt>
          <dd title="the store's own files are read directly; the helper process is the second way">
            {data.via === 'store' ? 'store files (instant)' : 'helper process'}
          </dd>
        </div>
      </dl>

      <div className="accounts-history-head">
        <span className="accounts-history-title">captured sessions</span>
        <span className="accounts-history-sub">
          {data.profiles.length === 0
            ? 'nothing captured yet'
            : `${data.profiles.length} account(s) · switch replays the stored cookies into your facebook tab, so one click changes the account without a logout · each one can also run as its own tab in your window (the warden rewrites that tab's cookies, so it stays that account even after a reload) or in its own window`}
        </span>
      </div>

      {data.profiles.length > 0 && (
        <table className="accounts-table">
          <thead>
            <tr>
              <th>account</th>
              <th>state</th>
              <th>captured</th>
              <th>cookies</th>
              <th>c_user</th>
              <th>tab</th>
              <th>window</th>
              <th aria-label="actions" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              // one account, one row: the tab and the window it runs in (if
              // any) are part of the same row, not a second table with the
              // same names in it.
              const tab = data.tabs.find((t) => t.profile === row.name);
              const parallel = data.parallel.find((p) => p.profile === row.name);
              const isLive = row.state === 'live';
              const isEditing = editing === row.name;
              return (
                <tr key={row.name} className={cx('accounts-row', STATE_TONE[row.state] ?? 'is-stored')}>
                  <td className="accounts-account">
                    {isEditing ? (
                      <span className="accounts-edit">
                        <input
                          className="accounts-edit-input"
                          value={draft}
                          autoFocus
                          spellCheck={false}
                          aria-label={`new label for ${row.name}`}
                          onChange={(e) => setDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void onRename(row, draft);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              onCancelEdit();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="accounts-verb"
                          disabled={pending !== null}
                          title="save the new label for this account"
                          onClick={() => void onRename(row, draft)}
                        >
                          {pending === `rename ${row.name}` ? 'saving…' : 'save'}
                        </button>
                        <button
                          type="button"
                          className="accounts-verb is-quiet"
                          disabled={pending !== null}
                          title="leave the label as it is"
                          onClick={onCancelEdit}
                        >
                          cancel
                        </button>
                      </span>
                    ) : (
                      <>
                        <span className="accounts-email">{row.name}</span>
                        {row.source && <span className="accounts-flag">{row.source}</span>}
                        {tab?.error && <span className="accounts-flag">{tab.error}</span>}
                      </>
                    )}
                  </td>
                  <td>
                    <span className={cx('accounts-state', STATE_TONE[row.state] ?? 'is-stored')}>{row.state}</span>
                  </td>
                  <td className="dim" title={row.capturedAt ?? undefined}>
                    {ago(row.capturedAt)}
                  </td>
                  <td className="dim">{row.cookies.length} cookie(s)</td>
                  <td className="accounts-mono">{row.cUser ?? '--'}</td>
                  <td>
                    {tab ? (
                      <span
                        className={cx('accounts-state', tab.alive ? 'is-live' : 'is-warn')}
                        title={
                          tab.alive
                            ? 'that account has its own tab in your window'
                            : 'that tab is open but has no identity right now'
                        }
                      >
                        {tab.alive ? 'in its own tab' : 'tab: no identity'}
                      </span>
                    ) : (
                      <span className="dim">—</span>
                    )}
                  </td>
                  <td>
                    {parallel ? (
                      <span
                        className={cx('accounts-state', 'is-live')}
                        title="that account has its own window in its own browser context, running at the same time as the main one"
                      >
                        in its own window
                      </span>
                    ) : (
                      <span className="dim">—</span>
                    )}
                  </td>
                  <td className="accounts-verbs">
                    <button
                      type="button"
                      className="accounts-verb is-quiet"
                      onClick={() => onEdit(row)}
                      disabled={pending !== null || isEditing}
                      title="fix the label of this account. the session does not change - only the name it is known by (and the snapshot file that name points at)."
                    >
                      edit
                    </button>
                    <button
                      type="button"
                      className="accounts-verb"
                      onClick={() => void onSwitch(row)}
                      disabled={pending !== null || isLive}
                      title={
                        isLive
                          ? 'this account is already the live one'
                          : 'become this account: replay its stored cookies into your facebook tab, reload, and verify the page proves it is this account'
                      }
                    >
                      {pending === `switch to ${row.name}` ? 'switching…' : isLive ? 'live' : 'switch'}
                    </button>
                    {tab ? (
                      <button
                        type="button"
                        className="accounts-verb is-quiet"
                        onClick={() => void onCloseTab(row)}
                        disabled={pending !== null}
                        title="close that tab and release its rewrite"
                      >
                        {pending === `close tab for ${row.name}` ? 'closing…' : 'close tab'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="accounts-verb"
                        onClick={() => void onOpenTab(row)}
                        disabled={pending !== null}
                        title="open that account as its own tab in your window. the warden rewrites that tab's cookies, so it stays that account — and the tabs keep running at the same time."
                      >
                        {pending === `open tab for ${row.name}` ? 'opening…' : 'open in new tab'}
                      </button>
                    )}
                    {parallel ? (
                      <button
                        type="button"
                        className="accounts-verb is-quiet"
                        onClick={() => void onCloseWindow(row)}
                        disabled={pending !== null}
                        title="close that window and dispose its browser context. the snapshot stays stored, so the account can be opened again with one click."
                      >
                        {pending === `close window for ${row.name}` ? 'closing…' : 'close window'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="accounts-verb is-quiet"
                        onClick={() => void onOpenWindow(row)}
                        disabled={pending !== null}
                        title="open that account in its own window, in its own browser context with its own cookie jar. the main facebook tab is never touched, and the accounts keep running at the same time."
                      >
                        {pending === `open window for ${row.name}` ? 'opening…' : 'open in new window'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="accounts-verb is-quiet"
                      onClick={() => void onForget(row)}
                      disabled={pending !== null}
                      title="move the stored session for this account aside. it can be captured again."
                    >
                      {pending === `forget ${row.name}` ? 'forgetting…' : 'forget'}
                    </button>
                  </td>
                </tr>
              );
            })}
            {data.tabs
              .filter((t) => !rows.some((r) => r.name === t.profile))
              .map((t) => (
                <tr key={t.targetId} className={cx('accounts-row', t.alive ? 'is-live' : 'is-warn')}>
                  <td className="accounts-account">
                    <span className="accounts-email">{t.profile}</span>
                    <span className="accounts-flag">tab only — not in the pool</span>
                    {t.error && <span className="accounts-flag">{t.error}</span>}
                  </td>
                  <td>
                    <span className="accounts-state is-warn">no snapshot</span>
                  </td>
                  <td className="dim">—</td>
                  <td className="dim">—</td>
                  <td className="accounts-mono">{t.expected ?? '--'}</td>
                  <td>
                    <span className={cx('accounts-state', t.alive ? 'is-live' : 'is-warn')}>
                      {t.alive ? 'in its own tab' : 'tab: no identity'}
                    </span>
                  </td>
                  <td className="dim">—</td>
                  <td className="accounts-verbs">
                    <button
                      type="button"
                      className="accounts-verb is-quiet"
                      onClick={() => void onCloseTab({ name: t.profile } as FacebookProfileRow)}
                      disabled={pending !== null}
                      title="close that tab and release its rewrite"
                    >
                      {pending === `close tab for ${t.profile}` ? 'closing…' : 'close tab'}
                    </button>
                  </td>
                </tr>
              ))}
            {data.parallel
              .filter((p) => !rows.some((r) => r.name === p.profile))
              .map((p) => (
                <tr key={p.targetId} className={cx('accounts-row', 'is-live')}>
                  <td className="accounts-account">
                    <span className="accounts-email">{p.profile}</span>
                    <span className="accounts-flag">window only — not in the pool</span>
                  </td>
                  <td>
                    <span className="accounts-state is-warn">no snapshot</span>
                  </td>
                  <td className="dim">—</td>
                  <td className="dim">—</td>
                  <td className="accounts-mono">{p.cUser ?? '--'}</td>
                  <td className="dim">—</td>
                  <td>
                    <span className="accounts-state is-live">in its own window</span>
                  </td>
                  <td className="accounts-verbs">
                    <button
                      type="button"
                      className="accounts-verb is-quiet"
                      onClick={() => void onCloseWindow({ name: p.profile } as FacebookProfileRow)}
                      disabled={pending !== null}
                      title="close that window and dispose its browser context"
                    >
                      {pending === `close window for ${p.profile}` ? 'closing…' : 'close window'}
                    </button>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      )}

      <p className="accounts-note">
        <strong>a facebook session IS its cookie set</strong> — c_user / xs / datr plus the rest of the{' '}
        <code>.facebook.com</code> jar. the loaded facebook.com page itself proves which account those cookies belong
        to, and only a logout ends a session, so a stored cookie set can be replayed to become another account.
        <br />
        <strong>the switch is verified server-side.</strong> the helper does not trust the jar it just wrote — after
        the replay it reads the loaded page&apos;s own proof (its rendered user id / profile link). a page showing the
        login form is a rejection, and a failed switch rolls the previous session back instead of leaving the browser
        logged out.
        <br />
        <strong>each account runs in its own tab.</strong> <em>open in new tab</em> runs that account in a tab of its
        own, in the main window — the facebook tab warden rewrites that tab&apos;s cookies per request, so the tab IS
        that account while the main facebook tab keeps the shared jar, and the accounts keep running at the same
        time. the tab proves its identity server-side through the rewritten session, and a tab that would not prove
        it is closed again instead of left showing the wrong account.
        <br />
        <strong>or in its own window.</strong> <em>open in new window</em> runs that account in a fresh browser
        context with its own cookie jar — a context always gets its own window, which is why this is the window
        option and the warden tab is the tab.
        <br />
        <strong>a snapshot dies with its session.</strong> if facebook refuses the stored cookies, the panel says so
        instead of pretending: log that account in once, capture it again, and the pool is whole.
        <br />
        <strong>forget moves the snapshot aside</strong>, it does not delete it — it sits in the store&apos;s{' '}
        <code>forgotten\</code> folder until you throw it away. a tab already running that account keeps running
        until you close it.
        <br />
        <strong>edit fixes a wrong label.</strong> the name an account was captured under is the name
        somebody typed at the time — it can be wrong. the name facebook renders is the truth, so every
        row can be renamed in place. the rename touches the label only: same cookies, same c_user, and
        the tab it runs in keeps running.
      </p>
    </div>
  );
}
