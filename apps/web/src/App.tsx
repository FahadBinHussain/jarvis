import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import { fetchSections, getSession, getSessionToken, logout, RequestError, runAgentsSync, type SessionStatus } from './api';
import { API_BASE, apiUrl, SAME_ORIGIN } from './config';
import { cx } from './cx';
import CompositeSection from './components/CompositeSection';
import EmbedSection from './components/EmbedSection';
import LoginSection from './components/LoginSection';
import MnemoraSection from './components/MnemoraSection';
import OutlookImportSection from './components/OutlookImportSection';
import Notice from './components/Notice';
import ProtonHistory from './components/ProtonHistory';
import VaultStatus, { GlobalVaultApprovalsBanner } from './components/VaultStatus';
import SheetsSection from './components/SheetsSection';
import ChecklistsSection from './components/ChecklistsSection';
import PatchesSection from './components/PatchesSection';
import SessionsSection from './components/SessionsSection';
import AgentsSyncSection from './components/AgentsSyncSection';
import { AgentChatSubtab, AnnouncementsSubtab } from './components/AgentCommsPanels';
import BirdsEyeSection from './components/BirdsEyeSection';
import DevicesSection from './components/DevicesSection';
import UserMenu from './components/UserMenu';
import SectionNav from './components/SectionNav';
import SectionPalette from './components/SectionPalette';
import { BrandIcon, SearchIcon, ThemeIcon } from './components/icons';
import { useLiveConnected, useLiveSync } from './hooks/useLiveSync';
import {
  onStorageIssue,
  onSystemThemeChange,
  readCachedSections,
  readPosition,
  readTabOrder,
  readTheme,
  storageIssue,
  systemTheme,
  TAB_KEY,
  type ResolvedTheme,
  type ThemeMode,
  writeCachedSections,
  writePosition,
  writeTabOrder,
  writeTheme,
} from './persist';

type Load =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; sections: SectionDescriptor[]; cachedAt?: number };

const POLL_MS = 20_000;
const EMPTY: SectionDescriptor[] = [];

/**
 * Old Wopr URLs -> the tab that replaces them (port-plan row 12 / D6).
 * Wopr redirected /mail -> /mails, /overview -> /mails/overview,
 * /pulse -> /mails/pulse, /apikeys -> /mails/apikeys (carrying the
 * query string verbatim, so the engine's ?enrolled= / ?enroll_error=
 * callbacks still land). the SPA has no server routes, so the shell
 * itself maps the path on boot: a bookmarked old URL lands on the
 * equivalent tab instead of 404ing. a path this does not know returns
 * null and the normal default/stored tab applies.
 *
 * NOTE the serving half: server.ts currently 404s unknown non-/api
 * paths, so these paths only reach this code once the integrator adds
 * the SPA fallback (serve index.html for unknown paths). the mapping
 * below is the shell half, ready for it. /?enrolled= needs no mapping:
 * pathname '/' lands on Mails and the overview child parses the query
 * (EnrollNotice, owned by the mail/overview agents).
 */
const SECTION_PATH_ALIASES: Record<string, string> = {
  '/mail': 'mails',
  '/mails': 'mails',
  '/overview': 'mails-overview',
  '/mails/overview': 'mails-overview',
  '/pulse': 'mails-pulse',
  '/mails/pulse': 'mails-pulse',
  '/apikeys': 'mails-apikeys',
  '/mails/apikeys': 'mails-apikeys',
  '/dashboard': 'birds-eye',
  '/agents': 'agents-md',
};

const SECTION_CANONICAL_PATHS: Record<string, string> = {
  'birds-eye': '/dashboard',
  'agents-md': '/agents',
};

export function roomForPath(pathname: string): string | null {
  const m = /^\/agent-chat\/([a-z0-9._-]+)\/?$/i.exec(pathname);
  return m ? decodeURIComponent(m[1]!).toLowerCase() : null;
}

export function pathForTab(id: string, room?: string): string {
  if (id === 'agent-chat') {
    const slug = (room || roomForPath(window.location.pathname) || 'general').toLowerCase();
    return `/agent-chat/${encodeURIComponent(slug)}`;
  }
  return SECTION_CANONICAL_PATHS[id] ?? `/${encodeURIComponent(id)}`;
}

export function tabIdForPath(pathname: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === '/' || path === '') return null;
  if (SECTION_PATH_ALIASES[path]) return SECTION_PATH_ALIASES[path]!;
  if (path === '/agent-chat' || path.startsWith('/agent-chat/')) return 'agent-chat';
  const seg = path.slice(1);
  if (seg && !seg.includes('/')) return decodeURIComponent(seg);
  return null;
}

/** the Outlook device-code page is UNLINKED (port-plan row 9 / D2):
 *  reachable by direct URL only, never in the nav or the palette. */
export function isOutlookImportPath(pathname: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return path === '/outlook-import' || path === '/mails/outlook-import';
}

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
  // the Outlook device-code page renders instead of the tab strip (see
  // below): it is unlinked, so it owns no tab and must not steal one.
  const [outlookImport] = useState<boolean>(() => isOutlookImportPath(window.location.pathname));
  // restored before the first paint, so a reload lands on the tab the user left
  // and never flickers through the default one. the selection effect below
  // still validates it against the live manifest. an old Wopr URL in the
  // address bar wins over the stored tab: a bookmark is an explicit
  // navigation to that tab, not a reload of wherever the user was.
  const [activeId, setActiveId] = useState<string | null>(() =>
    outlookImport ? null : (tabIdForPath(window.location.pathname) ?? readPosition(TAB_KEY)),
  );
  // seeded with the restored tab so the cached-manifest boot mounts its frame in
  // the FIRST commit -- the visited effect below would otherwise add it one
  // render later, which on a reload is one extra blank stage.
  const [visited, setVisited] = useState<string[]>(() => {
    const restored = outlookImport ? null : (tabIdForPath(window.location.pathname) ?? readPosition(TAB_KEY));
    return restored ? [restored] : [];
  });
  const [refreshing, setRefreshing] = useState(false);
  const [lastChecked, setLastChecked] = useState<string | null>(null);
  // the agents.md banner retry: what the last attempt said, and whether it worked.
  const [retryingSync, setRetryingSync] = useState(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const [syncNoteBad, setSyncNoteBad] = useState(false);
  const [storageIssueText, setStorageIssueText] = useState<string | null>(() => storageIssue());
  // phase 2 auth: nothing loads until the session check answers. 'checking'
  // is the blank first paint (cookie check), 'guest' is the login screen,
  // 'authed' is the shell. the session check runs once on mount; a google
  // callback lands back here with a fresh cookie, so it re-checks authed
  // without a second password prompt.
  const [auth, setAuth] = useState<'checking' | 'authed' | 'guest'>('checking');
  // who is signed in (email + google name/picture when the session has
  // them): the header user menu renders from this. null while guest or
  // while the check has not answered yet.
  const [session, setSession] = useState<SessionStatus | null>(null);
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

  // session check first, sections only after it says authed: an unauth
  // browser must see the login screen, never a 401-flavoured section list.
  // the same check re-runs after a password sign-in (LoginSection's
  // onAuthenticated) so the header menu gets the fresh session.
  const checkSession = useCallback(async (): Promise<void> => {
    try {
      const next = await getSession();
      setSession(next.authenticated ? next : null);
      setAuth(next.authenticated ? 'authed' : 'guest');
    } catch {
      setSession(null);
      setAuth('guest');
    }
  }, []);

  const onSignOut = useCallback(async (): Promise<void> => {
    await logout();
    setSession(null);
    setAuth('guest');
  }, []);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  // first load. the fetch has its own 15s budget, so 'loading' can never
  // become a permanent state -- it resolves into either content or a notice.
  useEffect(() => {
    if (auth !== 'authed') return;
    void loadSections(false);
  }, [auth, loadSections]);

  const liveConnected = useLiveConnected();
  useLiveSync(
    ['health'],
    () => {
      if (auth === 'authed') void onRefresh();
    },
    0,
  );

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

  // keep a selection that still exists after the section list changes.
  // the unlinked Outlook page owns no tab, so it never takes one here.
  // DEFAULT TAB = mails (port-plan row 12): when there is no valid
  // stored tab, land on Mails -- the manifest order makes `mails` first,
  // and this prefers it explicitly so the default survives manifest
  // order changes (and the mails composite landing after this edit).
  useEffect(() => {
    if (load.phase !== 'ready' || outlookImport) return;
    const ids = load.sections.map((s) => s.id);
    const next =
      activeId && ids.includes(activeId) ? activeId : ids.includes('mails') ? 'mails' : (ids[0] ?? null);
    if (next !== activeId) setActiveId(next);
    // `load` as a whole, because the dependency array sits outside the
    // `phase === 'ready'` narrowing that would allow `load.sections` here.
  }, [load, activeId, outlookImport]);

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
    if (!activeId || outlookImport) return;
    writePosition(TAB_KEY, activeId);
    const desired = pathForTab(activeId);
    const current = window.location.pathname.length > 1 ? window.location.pathname.replace(/\/+$/, '') : window.location.pathname;
    if (current === '/' || current === '') {
      window.history.replaceState(null, '', `${desired}${window.location.search}${window.location.hash}`);
    }
  }, [activeId, outlookImport]);

  const navigateTab = useCallback((nextId: string) => {
    setActiveId(nextId);
    const targetPath = pathForTab(nextId);
    const current = window.location.pathname.length > 1 ? window.location.pathname.replace(/\/+$/, '') : window.location.pathname;
    if (current !== targetPath) {
      window.history.pushState(null, '', targetPath);
    }
  }, []);

  useEffect(() => {
    if (outlookImport) return;
    const onPopState = () => {
      const next = tabIdForPath(window.location.pathname);
      if (next) setActiveId(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [outlookImport]);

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

  const [tabOrder, setTabOrder] = useState<string[]>(() => readTabOrder());

  const saveTabOrderRemote = useCallback(async (order: string[]): Promise<void> => {
    try {
      const tok = getSessionToken();
      await fetch(apiUrl('/api/prefs/tab-order'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
        },
        body: JSON.stringify({ tabOrder: order }),
      });
    } catch {
      // keep local order; next reorder or reload retries sync
    }
  }, []);

  const loadTabOrderRemote = useCallback(async (): Promise<void> => {
    try {
      const tok = getSessionToken();
      const r = await fetch(apiUrl('/api/prefs'), {
        credentials: 'same-origin',
        headers: tok ? { Authorization: `Bearer ${tok}` } : undefined,
      });
      if (!r.ok) return;
      const data = (await r.json()) as { tabOrder?: string[] | null };
      if (Array.isArray(data.tabOrder) && data.tabOrder.length > 0) {
        setTabOrder(data.tabOrder);
        writeTabOrder(data.tabOrder);
      } else {
        const local = readTabOrder();
        if (local.length > 0) {
          void saveTabOrderRemote(local);
        }
      }
    } catch {
      // ignore transient network failure; local order remains active
    }
  }, [saveTabOrderRemote]);

  useEffect(() => {
    if (auth === 'authed') void loadTabOrderRemote();
  }, [auth, loadTabOrderRemote]);

  useLiveSync(['prefs'], () => {
    if (auth === 'authed') void loadTabOrderRemote();
  }, 0);

  const handleReorderTabs = useCallback((nextOrder: string[]): void => {
    setTabOrder(nextOrder);
    writeTabOrder(nextOrder);
    void saveTabOrderRemote(nextOrder);
  }, [saveTabOrderRemote]);

  const rawSections = load.phase === 'ready' ? load.sections : EMPTY;
  const sections =
    tabOrder.length === 0
      ? rawSections
      : [
          ...tabOrder
            .map((id) => rawSections.find((s) => s.id === id))
            .filter((s): s is SectionDescriptor => s !== undefined),
          ...rawSections.filter((s) => !tabOrder.includes(s.id)),
        ];
  const down = sections.filter((s) => !s.health?.up);
  const upCount = sections.length - down.length;
  // the tally and the statusbar must never present cached marks as a fresh
  // check -- both say "cached <time>" until the first response replaces it.
  const cachedAt = load.phase === 'ready' ? load.cachedAt : undefined;
  const cachedLabel = cachedAt === undefined ? null : new Date(cachedAt).toLocaleTimeString();

  // the gate: no shell, no sections, no data until authed. the login
  // screen is the whole page while guest; checking is a skeleton so the
  // first paint is never a flash of the login form for a signed-in user.
  if (auth === 'guest') {
    return (
      <div className="shell">
        <LoginSection onAuthenticated={() => void checkSession()} />
      </div>
    );
  }
  if (auth === 'checking') {
    return (
      <div className="shell">
        <Skeleton />
      </div>
    );
  }

  const activeSectionObj = sections.find((s) => s.id === activeId);

  return (
    <div className="shell shell-sidebar-layout">
      <aside className="sidebar">
        <div className="sidebar-head">
          <span className="brand">
            <BrandIcon />
          </span>
          <div className="sidebar-brand-text">
            <span className="brand-name">wopr</span>
            <span className="origin" title="api origin this shell is talking to">
              {SAME_ORIGIN ? 'same-origin' : API_BASE}
            </span>
          </div>
          <span className="grow" />
          <span
            className={cx('live-pill', liveConnected && 'is-live', refreshing && 'is-syncing')}
            title="real-time stream active (SSE + auto-sync)"
          >
            <span className="live-dot" />
            {liveConnected ? 'live' : 'sync'}
          </span>
        </div>

        {load.phase === 'ready' && activeId && (
          <SectionNav sections={sections} activeId={activeId} onSelect={navigateTab} onReorder={handleReorderTabs} />
        )}

        <div className="sidebar-foot">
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
          <span className="dim" style={{ fontSize: '11px' }}>
            poll {POLL_MS / 1000}s
          </span>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <div className="topbar-main">
            {activeSectionObj && (
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-semibold text-sm tracking-tight capitalize truncate">
                  {activeSectionObj.label}
                </span>
                <span
                  className={cx(
                    'vault-badge',
                    activeSectionObj.health?.up ? 'is-unlocked' : 'is-locked',
                  )}
                >
                  {activeSectionObj.health?.up ? 'up' : 'down'}
                </span>
              </div>
            )}
            <span className="grow" />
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
            {session && <UserMenu session={session} onSignOut={onSignOut} />}
          </div>
        </header>

      {paletteOpen && load.phase === 'ready' && (
        <SectionPalette
          sections={sections}
          activeId={activeId ?? ''}
          onSelect={navigateTab}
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

      {load.phase === 'ready' && outlookImport && (
        <main className="stage">
          <div className="pane">
            <OutlookImportSection />
          </div>
        </main>
      )}

      {load.phase === 'ready' && !outlookImport && activeId && (
        <>
          <GlobalVaultApprovalsBanner authed={auth === 'authed'} onOpenVault={() => navigateTab('vault')} />
          <main className="stage">
            {sections
              .filter((section) => visited.includes(section.id))
              .map((section) => (
                <div className="pane" key={section.id} hidden={section.id !== activeId}>
                  {!section.health?.up &&
                    section.id !== 'patches' &&
                    section.id !== 'agents-md' &&
                    !(section.children && section.children.length > 0) && (
                    <Notice
                      kind="bad"
                      title={`${section.label} is down`}
                      body={section.health?.detail ?? 'health check failed'}
                    />
                  )}
                  {section.children && section.children.length > 0 ? (
                    <CompositeSection section={section} active={section.id === activeId} />
                  ) : section.id === 'birds-eye' ? (
                    <BirdsEyeSection active={section.id === activeId} sections={sections} onNavigate={navigateTab} />
                  ) : section.id === 'proton' ? (
                    <ProtonHistory active={section.id === activeId} />
                  ) : section.id === 'vault' ? (
                    <VaultStatus active={section.id === activeId} />
                  ) : section.id === 'sheets' ? (
                    <SheetsSection active={section.id === activeId} />
                  ) : section.id === 'checklists' ? (
                    <ChecklistsSection active={section.id === activeId} />
                  ) : section.id === 'patches' ? (
                    <PatchesSection active={section.id === activeId} />
                  ) : section.id === 'sessions' ? (
                    <SessionsSection active={section.id === activeId} />
                  ) : section.id === 'devices' ? (
                    <DevicesSection active={section.id === activeId} />
                  ) : section.id === 'agents-md' ? (
                    <AgentsSyncSection
                      active={section.id === activeId}
                      banner={
                        <>
                          {!section.health?.up && (
                            <Notice
                              kind="bad"
                              title={`${section.label} is down`}
                              body={section.health?.detail ?? 'health check failed'}
                              action={{
                                label: retryingSync ? 'retrying…' : 'retry the sync',
                                onClick: () => void onRetryAgentsSync(),
                              }}
                            />
                          )}
                          {syncNote && (
                            <p className={cx('sync-note', syncNoteBad && 'is-bad')} role="status">
                              {syncNote}
                            </p>
                          )}
                        </>
                      }
                    />
                  ) : section.id === 'announcements' ? (
                    <AnnouncementsSubtab />
                  ) : section.id === 'agent-chat' ? (
                    <AgentChatSubtab />
                  ) : section.id === 'mnemora' ? (
                    <MnemoraSection active={section.id === activeId} />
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
