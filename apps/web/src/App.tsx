import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import { fetchSections, RequestError, runAgentsSync } from './api';
import { API_BASE, SAME_ORIGIN } from './config';
import { cx } from './cx';
import CompositeSection from './components/CompositeSection';
import EmbedSection from './components/EmbedSection';
import Notice from './components/Notice';
import ProtonHistory from './components/ProtonHistory';
import VaultStatus from './components/VaultStatus';
import PatchesSection from './components/PatchesSection';
import SessionsSection from './components/SessionsSection';
import AgentsSyncSection from './components/AgentsSyncSection';
import BirdsEyeSection from './components/BirdsEyeSection';
import SectionNav from './components/SectionNav';
import SectionPalette from './components/SectionPalette';
import { BrandIcon, RefreshIcon, SearchIcon, ThemeIcon } from './components/icons';
import {
  onStorageIssue,
  onSystemThemeChange,
  readCachedSections,
  readPosition,
  readTheme,
  storageIssue,
  systemTheme,
  TAB_KEY,
  type ResolvedTheme,
  type ThemeMode,
  writeCachedSections,
  writePosition,
  writeTheme,
} from './persist';

type Load =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; sections: SectionDescriptor[]; cachedAt?: number };

const POLL_MS = 20_000;
const EMPTY: SectionDescriptor[] = [];

export default function App(): ReactNode {
  // a reload paints the shell from the last manifest before the network
  // answers: /api/sections takes ~650ms here, and rendering nothing until it
  // lands made every F5 look like a full cold start. `cachedAt` is what keeps
  // the tally and the statusbar honest until the first fresh response.
  const [load, setLoad] = useState<Load>(() => {
    const cached = readCachedSections();
    return cached
      ? { phase: 'ready', sections: cached.sections, cachedAt: cached.at }
      : { phase: 'loading' };
  });
  const [recheckError, setRecheckError] = useState<{ message: string; hint: string } | null>(null);
  // restored before the first paint, so a reload lands on the tab the user left
  // and never flickers through the default one. the selection effect below
  // still validates it against the live manifest.
  const [activeId, setActiveId] = useState<string | null>(() => readPosition(TAB_KEY));
  // seeded with the restored tab so the cached-manifest boot mounts its frame in
  // the FIRST commit -- the visited effect below would otherwise add it one
  // render later, which on a reload is one extra blank stage.
  const [visited, setVisited] = useState<string[]>(() => {
    const restored = readPosition(TAB_KEY);
    return restored ? [restored] : [];
  });
  const [refreshing, setRefreshing] = useState(false);
  const [lastChecked, setLastChecked] = useState<string | null>(null);
  // the agents.md banner retry: what the last attempt said, and whether it worked.
  const [retryingSync, setRetryingSync] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [syncNoteBad, setSyncNoteBad] = useState(false);
  const [storageIssueText, setStorageIssueText] = useState<string | null>(() => storageIssue());
  // ctrl+k / cmd+k: the searchable section palette. thirteen tabs are a lot to
  // scroll, a lot more to read -- one key and a few letters is the way.
  const [paletteOpen, setPaletteOpen] = useState(false);
  // 'auto' = follow the operating system (the default). 'light'/'dark' = the
  // user picked it by hand. the OS theme is a live value, not a boot value:
  // flipping the system theme flips the panel without a reload.
  const [theme, setTheme] = useState<ThemeMode>(() => readTheme());
  const [osTheme, setOsTheme] = useState<ResolvedTheme>(() => systemTheme());

  useEffect(() => onSystemThemeChange(setOsTheme), []);

  // EDGE DOES NOT DELIVER THE MEDIA-QUERY CHANGE EVENT TO A HIDDEN TAB
  // (measured 2026-11-09: two real OS theme flips, zero events, while the
  // query VALUE updated correctly). so a tab left in the background would
  // keep wearing the old theme. re-read the system whenever the tab comes
  // back to the front, and on focus. cheap, and it cannot drift.
  useEffect(() => {
    const sync = () => setOsTheme(systemTheme());
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', sync);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', sync);
    };
  }, []);

  // what the DOM actually wears: the hand-picked theme, or the system's.
  const resolvedTheme: ResolvedTheme = theme === 'auto' ? osTheme : theme;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    writeTheme(theme);
  }, [resolvedTheme, theme]);

  // one button, three stops: follow the system, then light, then dark, then
  // back to the system. the icon shows what is ON SCREEN (the sun for a light
  // panel, the moon for a dark one), so 'auto' still shows the system's face.
  const nextTheme = useCallback((current: ThemeMode): ThemeMode => {
    if (current === 'auto') return 'light';
    if (current === 'light') return 'dark';
    return 'auto';
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((t) => nextTheme(t));
  }, [nextTheme]);

  const themeLabel =
    theme === 'auto' ? `auto (system ${osTheme})` : theme;
  const themeNext = nextTheme(theme);

  const loadSections = useCallback(async (fresh: boolean): Promise<void> => {
    try {
      const sections = await fetchSections(fresh);
      writeCachedSections(sections);
      setLoad({ phase: 'ready', sections });
      setLastChecked(new Date().toLocaleTimeString());
      setRecheckError(null);
    } catch (err) {
      const error = err as RequestError;
      // a cached manifest is still a working shell -- the frames are real, only
      // the health marks are old. dropping back to the error page would throw
      // the whole thing away over a re-check that updates dots, so keep the
      // cached view and put the real reason in a red bar above it.
      setLoad((prev) =>
        prev.phase === 'ready' ? prev : { phase: 'error', message: error.message, hint: error.hint },
      );
      setRecheckError({ message: error.message, hint: error.hint });
    }
  }, []);

  // first load. the fetch has its own 15s budget, so 'loading' can never
  // become a permanent state -- it resolves into either content or a notice.
  useEffect(() => {
    void loadSections(false);
  }, [loadSections]);

  // health poll. frames are untouched by this: only the status marks update.
  // When the currently active section is down, poll faster (6s) so transient
  // wake/socket timeouts self-heal quickly without waiting a full 20s cycle.
  const activeDown =
    load.phase === 'ready' &&
    activeId !== null &&
    activeId !== 'patches' &&
    load.sections.some((s) => s.id === activeId && !s.health?.up);

  useEffect(() => {
    if (load.phase !== 'ready') return;
    const intervalMs = activeDown ? 6_000 : POLL_MS;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadSections(false);
      // the poll is the backstop for the theme: same reason as the focus
      // listener -- a missed media-query event must not leave a stale theme.
      setOsTheme(systemTheme());
    }, intervalMs);

    // Re-check health when window gains focus or tab becomes visible (e.g. after sleep / reboot)
    const onVisibility = () => {
      if (!document.hidden) {
        void loadSections(false);
      }
    };
    window.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [load.phase, activeDown, loadSections]);

  // keep a selection that still exists after the section list changes
  useEffect(() => {
    if (load.phase !== 'ready') return;
    const ids = load.sections.map((s) => s.id);
    const next = activeId && ids.includes(activeId) ? activeId : (ids[0] ?? null);
    if (next !== activeId) setActiveId(next);
    // `load` as a whole, because the dependency array sits outside the
    // `phase === 'ready'` narrowing that would allow `load.sections` here.
  }, [load, activeId]);

  // frames are mounted once and then kept alive, so switching tabs does not
  // reload a section that already loaded (mail fan-out is expensive).
  useEffect(() => {
    if (!activeId) return;
    setVisited((prev) => (prev.includes(activeId) ? prev : [...prev, activeId]));
    // immediately re-verify sections health when switching tabs if shell is ready
    if (load.phase === 'ready') {
      void loadSections(false);
    }
  }, [activeId, load.phase, loadSections]);

  // every settled selection is written -- including the boot default and a
  // stored id that no longer exists, so the next reload never re-reads a
  // stale value. a denied localStorage surfaces in the statusbar.
  useEffect(() => {
    if (activeId) writePosition(TAB_KEY, activeId);
  }, [activeId]);

  useEffect(() => onStorageIssue(setStorageIssueText), []);

  // ctrl+k / cmd+k opens the palette, esc closes it. the mail pane listens for
  // esc too, so the palette only claims the key when it is actually open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (e.key === 'Escape') setPaletteOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const onRefresh = useCallback(async (): Promise<void> => {
    setRefreshing(true);
    try {
      await loadSections(true);
    } finally {
      setRefreshing(false);
    }
  }, [loadSections]);

  // the agents.md banner is the loudest thing on the screen when a copy goes
  // stale, so it gets the retry right there. it runs the watcher once -- the
  // file-only pass, never the browser one -- and re-checks the section after.
  const onRetryAgentsSync = useCallback(async (): Promise<void> => {
    setRetryingSync(true);
    setSyncNote(null);
    setSyncNoteBad(false);
    try {
      const run = await runAgentsSync();
      setSyncNote(run.ok ? run.detail : `the sync failed: ${run.detail}`);
      setSyncNoteBad(!run.ok);
    } catch (err) {
      const e = err as RequestError;
      setSyncNote(`the sync could not be started: ${e.message}`);
      setSyncNoteBad(true);
    } finally {
      setRetryingSync(false);
      await loadSections(true);
    }
  }, [loadSections]);

  const sections = load.phase === 'ready' ? load.sections : EMPTY;
  const down = sections.filter((s) => !s.health?.up);
  const upCount = sections.length - down.length;
  // the tally and the statusbar must never present cached marks as a fresh
  // check -- both say "cached <time>" until the first response replaces it.
  const cachedAt = load.phase === 'ready' ? load.cachedAt : undefined;
  const cachedLabel = cachedAt === undefined ? null : new Date(cachedAt).toLocaleTimeString();

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">
          <BrandIcon />
        </span>
        <span className="brand-name">monitor</span>
        <span className="origin" title="api origin this shell is talking to">
          {SAME_ORIGIN ? 'same-origin' : API_BASE}
        </span>
        {/* the section tabs live in the header row itself. they used to be a
            second 45px strip under it, which is 45px taken from every frame --
            the mail pane is the one that feels it. */}
        {load.phase === 'ready' && activeId && (
          <SectionNav sections={sections} activeId={activeId} onSelect={setActiveId} />
        )}
        <span className="grow" />
        <span
          className={cx('tally', down.length > 0 && 'is-down', cachedAt !== undefined && 'is-stale')}
          title={
            cachedAt !== undefined
              ? `health marks are from the cached section list (${cachedLabel}) until the first check since this reload lands.`
              : 'tab-level health. a composite tab (like ai studio) is down when any of its workflows is.'
          }
        >
          {sections.length > 0 ? `${upCount}/${sections.length} up` : '--/-- up'}
        </span>
        <button
          type="button"
          className="icon-btn"
          onClick={() => void onRefresh()}
          disabled={refreshing}
          title="re-check every section right now"
        >
          <RefreshIcon spinning={refreshing} />
          <span className="sr-only">refresh health</span>
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={() => setPaletteOpen(true)}
          title="jump to a section (ctrl+k)"
        >
          <SearchIcon />
          <span className="sr-only">jump to a section</span>
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={toggleTheme}
          title={`theme: ${themeLabel} — click for ${themeNext} mode`}
        >
          <ThemeIcon theme={resolvedTheme} />
          <span className="sr-only">toggle theme</span>
        </button>
      </header>

      {paletteOpen && load.phase === 'ready' && (
        <SectionPalette
          sections={sections}
          activeId={activeId ?? ''}
          onSelect={setActiveId}
          onClose={() => setPaletteOpen(false)}
        />
      )}

      {load.phase === 'ready' && recheckError && (
        <div className="recheck" role="alert" title={recheckError.hint}>
          <span className="recheck-text">section list cached — re-check failed: {recheckError.message}</span>
          <span className="grow" />
          <button type="button" className="recheck-retry" onClick={() => void loadSections(true)}>
            retry
          </button>
        </div>
      )}

      {load.phase === 'loading' && <Skeleton />}

      {load.phase === 'error' && (
        <div className="page-error">
          <Notice kind="bad" title={load.message} body={load.hint} />
          <button type="button" className="retry" onClick={() => void loadSections(true)}>
            try again
          </button>
        </div>
      )}

      {load.phase === 'ready' && activeId && (
        <>
          <main className="stage">
            {sections
              .filter((section) => visited.includes(section.id))
              .map((section) => (
                <div className="pane" key={section.id} hidden={section.id !== activeId}>
                  {!section.health?.up && section.id !== 'patches' && (
                    <Notice
                      kind="bad"
                      title={`${section.label} is down`}
                      body={section.health?.detail ?? 'health check failed'}
                      action={
                        section.id === 'agents-md'
                          ? { label: retryingSync ? 'retrying…' : 'retry the sync', onClick: () => void onRetryAgentsSync() }
                          : undefined
                      }
                    />
                  )}
                  {syncNote && section.id === 'agents-md' && (
                    <p className={cx('sync-note', syncNoteBad && 'is-bad')} role="status">
                      {syncNote}
                    </p>
                  )}
                  {section.children && section.children.length > 0 ? (
                    <CompositeSection section={section} active={section.id === activeId} />
                  ) : section.id === 'birds-eye' ? (
                    <BirdsEyeSection active={section.id === activeId} sections={sections} onNavigate={setActiveId} />
                  ) : section.id === 'proton' ? (
                    <ProtonHistory active={section.id === activeId} />
                  ) : section.id === 'vault' ? (
                    <VaultStatus active={section.id === activeId} />
                  ) : section.id === 'patches' ? (
                    <PatchesSection active={section.id === activeId} />
                  ) : section.id === 'sessions' ? (
                    <SessionsSection active={section.id === activeId} />
                  ) : section.id === 'agents-md' ? (
                    <AgentsSyncSection active={section.id === activeId} />
                  ) : (
                    <EmbedSection section={section} />
                  )}
                </div>
              ))}
          </main>
          <footer className="statusbar">
            <span className={cx('dim', cachedAt !== undefined && 'is-stale')}>
              {cachedAt !== undefined
                ? `section list cached ${cachedLabel} — checking`
                : lastChecked
                  ? `health checked ${lastChecked}`
                  : 'checking health…'}
            </span>
            <span className="dim">polling every {POLL_MS / 1000}s</span>
            <span className="dim">{SAME_ORIGIN ? 'shell served by this api' : `api: ${API_BASE}`}</span>
            {storageIssueText && (
              <span className="is-bad" role="alert" title="browser storage (tab position + cached section list) failed">
                {storageIssueText}
              </span>
            )}
          </footer>
        </>
      )}
    </div>
  );
}

function Skeleton(): ReactNode {
  return (
    <div className="skeleton" aria-busy="true">
      <div className="sk-row">
        <span className="sk-chip" />
        <span className="sk-chip" />
      </div>
      <div className="sk-frame" />
      <p className="dim">asking the monitor api for sections…</p>
    </div>
  );
}
