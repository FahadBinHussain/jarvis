import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  fetchAgentsMdContent,
  fetchAgentsSync,
  fetchDevices,
  fetchSkillContent,
  fetchSkillsOverview,
  installSkillFromSource,
  RequestError,
  runAgentsSync,
  saveAgentsMdAndSync,
  saveSkillAndSync,
  type AgentsSyncPayload,
  type DeviceRow,
  type SkillsOverviewPayload,
  type SyncTargetRow,
  type SyncVerdict,
} from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { LastUpdatedBadge } from './LastUpdatedBadge';
import { AgentChatSubtab, AnnouncementsSubtab } from './AgentCommsPanels';
import { DeviceAvatar } from './DeviceAvatar';
import {
  AdcodeIcon,
  CursorIcon,
  FreebuffIcon,
  KiroIcon,
  MinimaxIcon,
  QoderIcon,
  renderAppIcon,
  TraeIcon,
  ZcodeIcon,
} from './icons';

/**
 * The agents.md sync: one source file, copied into every harness on this
 * machine that reads rules, and a watcher that keeps those copies equal.
 *
 * why this tab exists: the per-target status used to be printed into a console
 * window that only existed while someone was looking at it. the truth was
 * never gone, just never reachable -- so a stale copy in a harness you had not
 * opened in a week stayed stale, silently.
 *
 * what a green row means here: the api compared the file on disk against the
 * source, byte for byte, after stripping the yaml frontmatter the harness
 * expects. it is not a version number, a date, or the watcher's own claim.
 * two targets cannot be checked that way -- Cue by Manus lives behind an api
 * and Muse is written into a browser tab -- so those two carry the watcher's
 * own report and say so, and a target nobody has checked yet is never green.
 */

const REFRESH_MS = 15_000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: AgentsSyncPayload };

const VERDICT: Record<SyncVerdict, { label: string; tone: string }> = {
  synced: { label: 'in sync', tone: 'is-live' },
  linked: { label: 'linked', tone: 'is-live' },
  reported: { label: 'reported synced', tone: 'is-live' },
  stale: { label: 'stale', tone: 'is-gone' },
  oversize: { label: 'too big', tone: 'is-gone' },
  missing: { label: 'missing', tone: 'is-blind' },
  // the app writes that file itself and it does not exist yet: nothing is
  // wrong and nothing was copied. it waits, quietly.
  pending: { label: 'waiting', tone: 'is-waiting' },
  'link-broken': { label: 'wrong link', tone: 'is-gone' },
  'reported-failed': { label: 'sync failed', tone: 'is-gone' },
  // the harness is not on this machine: nothing to watch, nothing lost. same
  // colour family as the blind states, but a dotted rail, because "i removed
  // this app" is a known fact and "i could not look" is not.
  'not-installed': { label: 'not installed', tone: 'is-absent' },
  unverified: { label: 'unverified', tone: 'is-blind' },
};

const KIND: Record<SyncTargetRow['kind'], string> = {
  copy: 'copy',
  link: 'skills link',
  sqlite: 'in-app store',
  remote: 'over the network',
};

/** the verdicts that mean "this is actually wrong". `unverified` is NOT in here:
 *  it means nobody could check, which is its own bucket and never counts as a
 *  broken copy -- the api counts them the same way. */
const BROKEN: readonly SyncVerdict[] = ['stale', 'oversize', 'missing', 'link-broken', 'reported-failed'];

function bytes(n: number | null): string {
  if (n === null) return '--';
  if (n < 1024) return `${n} b`;
  return `${(n / 1024).toFixed(1)} kb`;
}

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

interface AppGroupConfig {
  key: string;
  name: string;
  match: (id: string) => boolean;
  cleanLabel: (label: string) => string;
  renderIcon: () => ReactNode;
}

const APP_GROUPS: readonly AppGroupConfig[] = [
  {
    key: 'cursor',
    name: 'Cursor',
    match: (id) => id.startsWith('cursor-'),
    cleanLabel: (l) => l.replace(/^cursor\s+/i, ''),
    renderIcon: () => <CursorIcon />,
  },
  {
    key: 'kiro',
    name: 'Kiro',
    match: (id) => id.startsWith('kiro-'),
    cleanLabel: (l) => l.replace(/^kiro\s+/i, ''),
    renderIcon: () => <KiroIcon />,
  },
  {
    key: 'adcode',
    name: 'ADCode',
    match: (id) => id === 'adcode' || id.startsWith('adcode-'),
    cleanLabel: (l) => l.replace(/^adcode\s+/i, ''),
    renderIcon: () => <AdcodeIcon />,
  },
  {
    key: 'minimax',
    name: 'MiniMax Code',
    match: (id) => id === 'minimax' || id.startsWith('minimax-'),
    cleanLabel: (l) => l.replace(/^minimax(\s+code)?\s+/i, ''),
    renderIcon: () => <MinimaxIcon />,
  },
  {
    key: 'qoder',
    name: 'Qoder',
    match: (id) => id.startsWith('qoder-'),
    cleanLabel: (l) => l.replace(/^qoder\s+/i, ''),
    renderIcon: () => <QoderIcon />,
  },
  {
    key: 'zcode',
    name: 'ZCode',
    match: (id) => id === 'zcode' || id.startsWith('zcode-'),
    cleanLabel: (l) => l.replace(/^zcode\s+/i, ''),
    renderIcon: () => <ZcodeIcon />,
  },
  {
    key: 'trae',
    name: 'Trae',
    match: (id) => id.startsWith('trae-'),
    cleanLabel: (l) => l.replace(/^trae\s+/i, ''),
    renderIcon: () => <TraeIcon />,
  },
  {
    key: 'freebuff',
    name: 'Freebuff',
    match: (id) => id.startsWith('freebuff-'),
    cleanLabel: (l) => l.replace(/^freebuff\s+/i, ''),
    renderIcon: () => <FreebuffIcon />,
  },
];

export default function AgentsSyncSection({
  active,
  banner,
}: {
  active: boolean;
  banner?: ReactNode;
}): ReactNode {
  const [subtab, setSubtab] = useState<'agent' | 'skill' | 'announcements' | 'chat'>('agent');
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [runNote, setRunNote] = useState<string | null>(null);
  const [runBad, setRunBad] = useState(false);
  const [onlyProblems, setOnlyProblems] = useState(false);

  // Live AGENTS.md editor state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorLoading, setEditorLoading] = useState(false);
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorText, setEditorText] = useState('');
  const [editorDevice, setEditorDevice] = useState<string | null>(null);
  const [includeMuseOnSave, setIncludeMuseOnSave] = useState(false);
  const [devices, setDevices] = useState<DeviceRow[]>([]);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const [syncRes, devRes] = await Promise.all([
        fetchAgentsSync(),
        fetchDevices().catch(() => ({ devices: [] as DeviceRow[] })),
      ]);
      setState({ phase: 'ready', data: syncRes });
      setDevices(devRes.devices ?? []);
    } catch (err) {
      const e = err as RequestError;
      // keep the last good picture on screen: a sync panel that blanks out
      // because one read failed reads as "nothing is in sync".
      setState((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [active, load]);

  // the one button that changes the world: it runs the real watcher, once.
  const onSyncNow = useCallback(async (): Promise<void> => {
    setSyncing(true);
    setRunNote(null);
    setRunBad(false);
    try {
      const run = await runAgentsSync();
      setRunNote(run.ok ? run.detail : `the sync failed: ${run.detail}`);
      setRunBad(!run.ok);
    } catch (err) {
      const e = err as RequestError;
      setRunNote(`the sync could not be started: ${e.message}`);
      setRunBad(true);
    } finally {
      setSyncing(false);
      await load();
    }
  }, [load]);

  const onToggleEditor = useCallback(async () => {
    if (editorOpen) {
      setEditorOpen(false);
      return;
    }
    setEditorOpen(true);
    setEditorLoading(true);
    setRunNote(null);
    setRunBad(false);
    try {
      const doc = await fetchAgentsMdContent(state.phase === 'ready' ? state.data.device : undefined);
      setEditorText(doc.content);
      setEditorDevice(doc.device);
    } catch (err) {
      const e = err as RequestError;
      setRunNote(`could not load AGENTS.md: ${e.message}`);
      setRunBad(true);
    } finally {
      setEditorLoading(false);
    }
  }, [editorOpen, state]);

  const onSaveAndSync = useCallback(async () => {
    if (!editorText.trim()) return;
    setEditorSaving(true);
    setRunNote(null);
    setRunBad(false);
    try {
      const res = await saveAgentsMdAndSync(editorText, includeMuseOnSave);
      setRunNote(res.detail);
      setRunBad(!res.ok);
      if (res.ok) setEditorOpen(false);
    } catch (err) {
      const e = err as RequestError;
      setRunNote(`save & sync failed: ${e.message}`);
      setRunBad(true);
    } finally {
      setEditorSaving(false);
      await load();
    }
  }, [editorText, includeMuseOnSave, load]);

  const rows = useMemo(() => {
    if (state.phase !== 'ready') return [];
    const all = state.data.targets;
    if (!onlyProblems) return all;
    // "needs attention" is the broken bucket plus the ones nobody could judge.
    // `pending` is neither -- the app has not written its own file yet -- and
    // `not-installed` was never a problem.
    return all.filter(
      (t) => BROKEN.includes(t.verdict) || t.verdict === 'unverified',
    );
  }, [state, onlyProblems]);

  const items = useMemo(() => {
    type Item =
      | { kind: 'group'; config: AppGroupConfig; targets: SyncTargetRow[] }
      | { kind: 'single'; row: SyncTargetRow };

    const result: Item[] = [];
    const handledGroups = new Set<string>();

    for (const row of rows) {
      const group = APP_GROUPS.find((g) => g.match(row.id));
      if (group) {
        if (!handledGroups.has(group.key)) {
          handledGroups.add(group.key);
          const targets = rows.filter((r) => group.match(r.id));
          if (targets.length > 1) {
            result.push({ kind: 'group', config: group, targets });
          } else {
            result.push({ kind: 'single', row });
          }
        }
      } else {
        result.push({ kind: 'single', row });
      }
    }
    return result;
  }, [rows]);

  if (subtab === 'skill') {
    return (
      <div className="sync-wrap">
        <AgentsSubtabs subtab={subtab} onSelect={setSubtab} />
        {banner}
        <SkillsSubtab />
      </div>
    );
  }
  if (subtab === 'announcements') {
    return (
      <div className="sync-wrap">
        <AgentsSubtabs subtab={subtab} onSelect={setSubtab} />
        {banner}
        <AnnouncementsSubtab />
      </div>
    );
  }
  if (subtab === 'chat') {
    return (
      <div className="sync-wrap">
        <AgentsSubtabs subtab={subtab} onSelect={setSubtab} />
        {banner}
        <AgentChatSubtab />
      </div>
    );
  }

  if (state.phase === 'loading') {
    return (
      <div className="sync-wrap">
        <AgentsSubtabs subtab={subtab} onSelect={setSubtab} />
        {banner}
        <p className="dim sync-note">checking every copy of your rules and skills…</p>
      </div>
    );
  }
  if (state.phase === 'error') {
    return (
      <div className="sync-wrap">
        <AgentsSubtabs subtab={subtab} onSelect={setSubtab} />
        {banner}
        <Notice kind="bad" title={state.message} body={state.hint} />
        <button type="button" className="retry" onClick={() => void load()}>
          try again
        </button>
      </div>
    );
  }

  const { data } = state;
  const { summary, source, watcher } = data;
  const sourceOk = !('error' in source);

  return (
    <div className="sync-wrap">
      <AgentsSubtabs subtab={subtab} onSelect={setSubtab} />
      {banner}
      <div className="sync-head">
        <span
          className={cx('sync-chip', summary.attention > 0 ? 'is-gone' : 'is-live')}
          title={`${summary.total} watched target(s): ${summary.ok} match the source, ${summary.attention} need attention, ${summary.notInstalled} are not installed at all`}
        >
          {summary.ok}/{summary.total} in sync
        </span>
        {/* spelled out, because 19/21 reads like two lost copies when the two
            harnesses were simply never installed on this machine. */}
        {summary.notInstalled > 0 && (
          <span className="sync-chip is-absent" title="not a lost copy: the harness is not installed here, so there was nothing to write">
            {summary.notInstalled} not installed
          </span>
        )}
        {summary.unverified > 0 && (
          <span className="sync-chip is-blind" title="nothing has checked these yet -- they are never counted as in sync">
            {summary.unverified} unverified
          </span>
        )}
        {summary.pending > 0 && (
          <span className="sync-chip is-waiting" title="the app writes that file itself and it does not exist yet -- nothing to copy, nothing wrong">
            {summary.pending} waiting
          </span>
        )}
        {data.workstations && data.workstations.length > 0 && (
          <span
            className="sync-chip is-live"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            title={`online tailnet workstations: ${data.workstations.join(', ')}`}
          >
            {data.workstations.map((w, idx) => (
              <span key={w} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                {idx > 0 && <span>·</span>}
                <DeviceAvatar name={w} devices={devices} size={14} />
                <span>{w}</span>
              </span>
            ))}
          </span>
        )}
        <span className="sync-title">agents.md sync</span>
        <span className="grow" />
        <LastUpdatedBadge checkedAt={data.checkedAt} loading={busy || syncing || editorSaving} />
        <button
          type="button"
          className={cx('sync-run', editorOpen && 'is-active')}
          onClick={() => void onToggleEditor()}
          disabled={editorSaving}
          title="edit AGENTS.md directly in Jarvis and sync to every online device & tool"
        >
          {editorOpen ? 'close editor' : 'edit AGENTS.md'}
        </button>
        <button
          type="button"
          className="sync-run"
          onClick={() => void onSyncNow()}
          disabled={syncing || editorSaving}
          title="run the watcher once, right now. it rewrites every copy from the source. the Muse target is left out: it needs a browser tab and must never open one behind your back."
        >
          {syncing ? 'syncing…' : 'sync now'}
        </button>
      </div>

      {runNote && (
        <p className={cx('sync-note', runBad ? 'is-bad' : '')} role="status">
          {runNote}
        </p>
      )}

      {editorOpen && (
        <section className="sync-editor-box" aria-label="AGENTS.md editor">
          <div className="sync-editor-head">
            <strong>edit global AGENTS.md</strong>
            <span className="dim">
              {editorDevice ? `loaded from ${editorDevice} · ` : ''}
              {new TextEncoder().encode(editorText).length.toLocaleString()} bytes ·{' '}
              {editorText ? editorText.split(/\r?\n/).length : 0} lines
            </span>
            <span className="grow" />
            <label className="sync-editor-check">
              <input
                type="checkbox"
                checked={includeMuseOnSave}
                onChange={(e) => setIncludeMuseOnSave(e.target.checked)}
              />
              include Muse tab
            </label>
            <button
              type="button"
              className="sync-run"
              onClick={() => void onSaveAndSync()}
              disabled={editorLoading || editorSaving || !editorText.trim()}
            >
              {editorSaving ? 'saving & syncing…' : 'save & sync to all devices & tools'}
            </button>
          </div>
          {editorLoading ? (
            <p className="dim sync-note">loading AGENTS.md from workstation…</p>
          ) : (
            <textarea
              className="sync-editor-textarea"
              value={editorText}
              onChange={(e) => setEditorText(e.target.value)}
              spellCheck={false}
              rows={18}
            />
          )}
        </section>
      )}

      {/* the source, so a reader knows what "in sync" is measured against. */}
      <div className="sync-source">
        {sourceOk ? (
          <>
            <span className="sync-source-label">source</span>
            <span className="sync-source-path" title={source.path}>
              {source.path}
            </span>
            <span className="sync-source-meta">
              {bytes(source.bytes)} · {source.lines} lines · sha {source.sha256.slice(0, 12)}… · edited {ago(source.modifiedAt)}
            </span>
          </>
        ) : (
          <span className="sync-source-meta is-bad">{source.error}</span>
        )}
      </div>

      {/* the watcher: a dead watcher is the reason every copy can go stale, so
          it gets its own line rather than being buried in a row. */}
      <div className="sync-source">
        <span className="sync-source-label">watcher</span>
        <span className={cx('sync-source-path', !watcher.running && 'is-bad')}>
          {watcher.running ? `running (pid ${watcher.pid})` : 'NOT running'}
        </span>
        <span className="sync-source-meta">
          last sync {ago(watcher.lastRunAt)}
          {watcher.lastMode ? ` · mode ${watcher.lastMode}` : ''} · {watcher.script}
        </span>
      </div>

      {watcher.stateError && (
        <div className="sync-warn" role="status">
          <strong>no watcher report</strong> — {watcher.stateError}
        </div>
      )}

      {summary.attention > 0 && (
        <p className="sync-note">
          <em>{summary.attention}</em> of {summary.total} target(s) are not in sync. a harness that is running a stale copy
          is running yesterday&apos;s rules — press <em>retry</em> on the row that needs it, or <em>sync now</em> for all
          of them at once.
        </p>
      )}

      <div className="sync-toolbar">
        <button type="button" className="sync-filter" onClick={() => setOnlyProblems((v) => !v)} aria-pressed={onlyProblems}>
          {onlyProblems ? 'show every target' : 'show only the ones that need attention'}
        </button>
        <span className="grow" />
        <span className="dim">every copy is compared with the source on disk, not with a log line</span>
      </div>

      <div className="sync-list">
        {items.map((item) =>
          item.kind === 'group' ? (
            <AppGroupCard
              key={`group-${item.config.key}`}
              config={item.config}
              targets={item.targets}
              onDone={() => void load()}
            />
          ) : (
            <SyncRow key={item.row.id} row={item.row} onDone={() => void load()} />
          ),
        )}
        {items.length === 0 && <p className="dim sync-note">nothing to show — every target is in sync.</p>}
      </div>

      <p className="sync-note dim">
        a row is green because the file on disk still equals the source (or, for the two network targets, because the
        watcher said it landed). a harness that is not installed is grey, not red — there was never anything to copy
        there.
      </p>
    </div>
  );
}

function getGroupTone(rows: SyncTargetRow[]): string {
  if (rows.some((r) => BROKEN.includes(r.verdict))) return 'is-gone';
  if (rows.some((r) => r.verdict === 'unverified')) return 'is-blind';
  if (rows.every((r) => r.verdict === 'not-installed')) return 'is-absent';
  if (rows.every((r) => r.verdict === 'pending')) return 'is-waiting';
  return 'is-live';
}

function AppGroupCard({
  config,
  targets,
  onDone,
}: {
  config: AppGroupConfig;
  targets: SyncTargetRow[];
  onDone: () => void;
}): ReactNode {
  const tone = getGroupTone(targets);
  return (
    <article className={cx('sync-card', 'sync-group-card', tone)}>
      <div className="sync-group-head">
        <div className="sync-group-brand">
          {config.renderIcon()}
          <span className="sync-group-title">{config.name}</span>
          <span className="sync-group-tag">
            {targets.length} target{targets.length > 1 ? 's' : ''}
          </span>
        </div>
        <div className="sync-group-pills">
          {targets.map((t) => {
            const v = VERDICT[t.verdict];
            const cleanName = config.cleanLabel(t.label);
            return (
              <span key={t.id} className={cx('sync-group-pill', v.tone)}>
                {cleanName}: {v.label}
              </span>
            );
          })}
        </div>
      </div>

      <div className="sync-subtargets">
        {targets.map((row) => (
          <SyncSubtargetItem
            key={row.id}
            row={row}
            cleanLabel={config.cleanLabel(row.label)}
            onDone={onDone}
          />
        ))}
      </div>
    </article>
  );
}

function SyncSubtargetItem({
  row,
  cleanLabel,
  onDone,
}: {
  row: SyncTargetRow;
  cleanLabel?: string;
  onDone: () => void;
}): ReactNode {
  const verdict = VERDICT[row.verdict];
  const broken = BROKEN.includes(row.verdict);
  const showFix = (broken || row.verdict === 'unverified') && Boolean(row.fix);
  const name = cleanLabel || row.label;

  return (
    <div className={cx('sync-subtarget-item', verdict.tone)}>
      <div className="sync-subtarget-head">
        <span className={cx('sync-chip', verdict.tone)}>{verdict.label}</span>
        <span className="sync-subtarget-name">{name}</span>
        <span className="sync-kind">{KIND[row.kind]}</span>
        {row.size !== null && <span className="sync-size">{bytes(row.size)}</span>}
        {row.ceiling !== null && (
          <span className="sync-size" title="the size this harness refuses to read past">
            ceiling {bytes(row.ceiling)}
          </span>
        )}
        {row.modifiedAt && <span className="sync-when">written {ago(row.modifiedAt)}</span>}
        {(broken || row.verdict === 'unverified') && (
          <span className="sync-card-actions">
            <RetryButton row={row} onDone={onDone} />
          </span>
        )}
      </div>

      <p className="sync-detail">{row.detail}</p>

      {row.path && (
        <p className="sync-path" title={row.path}>
          {row.path}
        </p>
      )}

      {showFix && (
        <div className={cx('sync-fix', !broken && 'is-blind')}>
          <span className="sync-fix-label">{broken ? 'fix' : 'to check it'}</span>
          <code className="sync-cmd">{row.fix}</code>
          <CopyButton text={row.fix!} />
        </div>
      )}
    </div>
  );
}

function SyncRow({ row, onDone }: { row: SyncTargetRow; onDone: () => void }): ReactNode {
  const verdict = VERDICT[row.verdict];
  const broken = BROKEN.includes(row.verdict);
  // an unverified row still shows what would fix it, but in the muted voice:
  // "nobody checked this" is not the same alarm as "this copy is stale".
  const showFix = (broken || row.verdict === 'unverified') && Boolean(row.fix);
  const appIcon = renderAppIcon(row.id) ?? renderAppIcon(row.label);

  return (
    <article className={cx('sync-card', verdict.tone)}>
      <div className="sync-card-head">
        {appIcon && <span className="sync-app-ico">{appIcon}</span>}
        <span className={cx('sync-chip', verdict.tone)}>{verdict.label}</span>
        <span className="sync-app-name">{row.label}</span>
        <span className="sync-kind">{KIND[row.kind]}</span>
        {row.size !== null && <span className="sync-size">{bytes(row.size)}</span>}
        {row.ceiling !== null && (
          <span className="sync-size" title="the size this harness refuses to read past">
            ceiling {bytes(row.ceiling)}
          </span>
        )}
        {row.modifiedAt && <span className="sync-when">written {ago(row.modifiedAt)}</span>}
        {(broken || row.verdict === 'unverified') && (
          <span className="sync-card-actions">
            <RetryButton row={row} onDone={onDone} />
          </span>
        )}
      </div>

      <p className="sync-detail">{row.detail}</p>

      {row.path && (
        <p className="sync-path" title={row.path}>
          {row.path}
        </p>
      )}

      {showFix && (
        <div className={cx('sync-fix', !broken && 'is-blind')}>
          <span className="sync-fix-label">{broken ? 'fix' : 'to check it'}</span>
          <code className="sync-cmd">{row.fix}</code>
          <CopyButton text={row.fix!} />
        </div>
      )}
    </article>
  );
}

/**
 * The retry: one click re-runs the watcher and the row is judged again.
 *
 * The one target that is written through a real browser tab (Muse) asks first,
 * because a panel must never open a window on the user's desktop without them
 * saying yes. Every other target is a file or an api call, so the retry just
 * runs -- no window, no question.
 */
function RetryButton({ row, onDone }: { row: SyncTargetRow; onDone: () => void }): ReactNode {
  const [mode, setMode] = useState<'idle' | 'asking' | 'running'>('idle');
  const [note, setNote] = useState<string | null>(null);
  const [bad, setBad] = useState(false);

  const run = useCallback(
    async (includeMuse: boolean): Promise<void> => {
      setMode('running');
      setNote(null);
      setBad(false);
      try {
        const result = await runAgentsSync(includeMuse);
        setNote(result.detail);
        setBad(!result.ok);
      } catch (err) {
        const e = err as RequestError;
        setNote(`the retry could not be started: ${e.message}`);
        setBad(true);
      } finally {
        setMode('idle');
        onDone();
      }
    },
    [onDone],
  );

  if (mode === 'asking') {
    return (
      <span className="sync-retry-ask">
        <span className="sync-retry-ask-text">
          {row.label} is written through a real browser tab — this retry opens one on your desktop.
        </span>
        <button type="button" className="sync-retry-go" onClick={() => void run(true)}>
          open it and retry
        </button>
        <button type="button" className="sync-retry-cancel" onClick={() => setMode('idle')}>
          cancel
        </button>
      </span>
    );
  }

  return (
    <span className="sync-retry-wrap">
      <button
        type="button"
        className="sync-retry"
        onClick={() => (row.needsBrowser ? setMode('asking') : void run(false))}
        disabled={mode === 'running'}
        title={
          row.needsBrowser
            ? 'run the watcher once. this target is written through a browser tab, so it will ask first.'
            : 'run the watcher once, right now, and judge this copy again'
        }
      >
        {mode === 'running' ? 'retrying…' : 'retry'}
      </button>
      {note && <span className={cx('sync-retry-note', bad && 'is-bad')}>{note}</span>}
    </span>
  );
}

/** copy the fix command, so nobody has to select it by hand. */
function CopyButton({ text }: { text: string }): ReactNode {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const copy = useCallback(async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch (err) {
      setState('failed');
    }
    window.setTimeout(() => setState('idle'), 2500);
  }, [text]);

  return (
    <button
      type="button"
      className={cx('sync-copy', state === 'failed' && 'is-bad')}
      onClick={() => void copy()}
      title="copy this command to the clipboard"
    >
      {state === 'copied' ? 'copied' : state === 'failed' ? 'copy failed' : 'copy'}
    </button>
  );
}

function AgentsSubtabs({
  subtab,
  onSelect,
}: {
  subtab: 'agent' | 'skill' | 'announcements' | 'chat';
  onSelect: (t: 'agent' | 'skill' | 'announcements' | 'chat') => void;
}): ReactNode {
  return (
    <div className="sync-subtabs" role="tablist" aria-label="agents sections">
      <button
        type="button"
        role="tab"
        aria-selected={subtab === 'agent'}
        className={cx('sync-subtab', subtab === 'agent' && 'is-active')}
        onClick={() => onSelect('agent')}
      >
        agent.md
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={subtab === 'skill'}
        className={cx('sync-subtab', subtab === 'skill' && 'is-active')}
        onClick={() => onSelect('skill')}
      >
        skill.md
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={subtab === 'announcements'}
        className={cx('sync-subtab', subtab === 'announcements' && 'is-active')}
        onClick={() => onSelect('announcements')}
      >
        announcements
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={subtab === 'chat'}
        className={cx('sync-subtab', subtab === 'chat' && 'is-active')}
        onClick={() => onSelect('chat')}
      >
        agent chat
      </button>
    </div>
  );
}

function SkillsSubtab(): ReactNode {
  const [data, setData] = useState<SkillsOverviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<{ msg: string; fix: string } | null>(null);
  const [query, setQuery] = useState('');
  const [installSrc, setInstallSrc] = useState('');
  const [installing, setInstalling] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [noteBad, setNoteBad] = useState(false);

  const [editingName, setEditingName] = useState<string | null>(null);
  const [newSkillMode, setNewSkillMode] = useState(false);
  const [skillNameInput, setSkillNameInput] = useState('');
  const [skillText, setSkillText] = useState('');
  const [savingSkill, setSavingSkill] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await fetchSkillsOverview();
      setData(res);
    } catch (e) {
      const re = e as RequestError;
      setErr({ msg: re.message, fix: re.hint });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onInstall = useCallback(async () => {
    if (!installSrc.trim()) return;
    setInstalling(true);
    setNote(null);
    setNoteBad(false);
    try {
      const res = await installSkillFromSource(installSrc);
      setNote(res.detail);
      setNoteBad(!res.ok);
      if (res.ok) setInstallSrc('');
      await load();
    } catch (e) {
      const re = e as RequestError;
      setNote(`install failed: ${re.message}`);
      setNoteBad(true);
    } finally {
      setInstalling(false);
    }
  }, [installSrc, load]);

  const onOpenSkill = useCallback(async (name: string) => {
    setNewSkillMode(false);
    setEditingName(name);
    setSkillNameInput(name);
    setSkillText('loading…');
    try {
      const res = await fetchSkillContent(name, data?.device);
      setSkillText(res.content);
    } catch (e) {
      const re = e as RequestError;
      setNote(`could not read ${name}: ${re.message}`);
      setNoteBad(true);
      setEditingName(null);
    }
  }, [data?.device]);

  const onNewSkill = useCallback(() => {
    setEditingName('__new__');
    setNewSkillMode(true);
    setSkillNameInput('');
    setSkillText('---\nname: my-skill\ndescription: "describe when agents should use this skill"\n---\n\n# My Skill\n\nInstructions here.\n');
  }, []);

  const onSaveSkill = useCallback(async () => {
    const targetName = (newSkillMode ? skillNameInput : editingName ?? '').trim();
    if (!targetName || !skillText.trim()) return;
    setSavingSkill(true);
    setNote(null);
    setNoteBad(false);
    try {
      const res = await saveSkillAndSync(targetName, skillText);
      setNote(res.detail);
      setNoteBad(!res.ok);
      if (res.ok) {
        setEditingName(null);
        setNewSkillMode(false);
      }
      await load();
    } catch (e) {
      const re = e as RequestError;
      setNote(`save skill failed: ${re.message}`);
      setNoteBad(true);
    } finally {
      setSavingSkill(false);
    }
  }, [newSkillMode, skillNameInput, editingName, skillText, load]);

  const filtered = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    if (!q) return data.skills;
    return data.skills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [data, query]);

  if (loading && !data) return <p className="dim sync-note">scanning ~/.agents/skills and tool links…</p>;
  if (err) {
    return (
      <>
        <Notice kind="bad" title={err.msg} body={err.fix} />
        <button type="button" className="retry" onClick={() => void load()}>
          try again
        </button>
      </>
    );
  }
  if (!data) return null;

  return (
    <>
      <div className="sync-head">
        <span className="sync-chip is-live">{data.skills.length} skills</span>
        {data.workstations.length > 0 && (
          <span className="sync-chip is-live">{data.workstations.join(' · ')}</span>
        )}
        <span className="sync-title">unified skills hub</span>
        <span className="grow" />
        <button type="button" className="sync-run" onClick={onNewSkill}>
          + new skill
        </button>
        <button type="button" className="sync-run" onClick={() => void load()} disabled={loading}>
          {loading ? 'refreshing…' : 'refresh'}
        </button>
      </div>

      <div className="sync-source">
        <span className="sync-source-label">hub</span>
        <span className="sync-source-path">{data.skillsRoot}</span>
        <span className="sync-source-meta">
          {data.toolLinks.map((t) => `${t.label}: ${t.verdict}`).join(' · ')}
        </span>
      </div>

      <div className="sync-install-bar">
        <input
          type="text"
          className="sync-input"
          value={installSrc}
          onChange={(e) => setInstallSrc(e.target.value)}
          placeholder="install skill: owner/repo, github url, npx skills add ..., or raw SKILL.md url"
        />
        <button
          type="button"
          className="sync-run"
          onClick={() => void onInstall()}
          disabled={installing || !installSrc.trim()}
        >
          {installing ? 'installing & syncing…' : 'install & sync to all devices'}
        </button>
      </div>

      {note && (
        <p className={cx('sync-note', noteBad ? 'is-bad' : '')} role="status">
          {note}
        </p>
      )}

      {editingName && (
        <section className="sync-editor-box" aria-label="SKILL.md editor">
          <div className="sync-editor-head">
            <strong>{newSkillMode ? 'create new skill' : `edit skill: ${editingName}`}</strong>
            {newSkillMode && (
              <input
                type="text"
                className="sync-input sync-input-sm"
                value={skillNameInput}
                onChange={(e) => setSkillNameInput(e.target.value)}
                placeholder="skill-name (kebab-case)"
              />
            )}
            <span className="grow" />
            <button
              type="button"
              className="sync-run"
              onClick={() => void onSaveSkill()}
              disabled={savingSkill || !skillText.trim() || (newSkillMode && !skillNameInput.trim())}
            >
              {savingSkill ? 'saving & syncing…' : 'save & sync to all devices & tools'}
            </button>
            <button
              type="button"
              className="sync-filter"
              onClick={() => {
                setEditingName(null);
                setNewSkillMode(false);
              }}
            >
              cancel
            </button>
          </div>
          <textarea
            className="sync-editor-textarea"
            value={skillText}
            onChange={(e) => setSkillText(e.target.value)}
            spellCheck={false}
            rows={16}
          />
        </section>
      )}

      <div className="sync-toolbar">
        <input
          type="search"
          className="sync-input sync-input-sm"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="filter installed skills…"
        />
        <span className="grow" />
        <span className="dim">YAML frontmatter is normalized automatically for MiniMax Code, Qoder, Kiro, Trae &amp; Antigravity</span>
      </div>

      <div className="sync-list">
        {filtered.map((s) => (
          <article key={s.name} className={cx('sync-card', s.hasFrontmatter ? 'is-live' : 'is-blind')}>
            <div className="sync-card-head">
              <span className={cx('sync-chip', s.hasFrontmatter ? 'is-live' : 'is-blind')}>
                {s.hasFrontmatter ? 'ready' : 'no frontmatter'}
              </span>
              <span className="sync-app-name">{s.name}</span>
              <span className="sync-size">{bytes(s.bytes)}</span>
              <span className="sync-when">edited {ago(s.modifiedAt)}</span>
              <span className="sync-card-actions">
                <button type="button" className="sync-retry" onClick={() => void onOpenSkill(s.name)}>
                  edit SKILL.md
                </button>
              </span>
            </div>
            {s.description && <p className="sync-detail">{s.description}</p>}
          </article>
        ))}
        {filtered.length === 0 && <p className="dim sync-note">no matching skills found.</p>}
      </div>
    </>
  );
}
