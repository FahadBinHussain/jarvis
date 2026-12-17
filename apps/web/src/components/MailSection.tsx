import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import {
  AlertIcon,
  BackIcon,
  BigMailIcon,
  CheckIcon,
  ClipIcon,
  CopyIcon,
  MailFolderIcon,
  ReauthIcon,
  SearchIcon,
  SpinIcon,
  StarIcon,
  ThreadChevron,
  TrashIcon,
  WidenIcon,
} from './MailIcons';
import { LastUpdatedBadge } from './LastUpdatedBadge';

export interface MailMessage {
  id: string;
  subject: string;
  from: string;
  date: string;
  flags?: string[];
  hasAttachment?: boolean;
  /** conversation id (gmail threadId / graph conversationId); same id = same stack */
  thread?: string;
  account: string;
  email?: string;
}

export interface MailFailure {
  account: string;
  error: string;
}

export interface MailEngine {
  account: string;
  engine: string;
}

export interface MailListResponse {
  merged?: MailMessage[];
  rows?: MailMessage[];
  failures?: MailFailure[];
  total?: number;
  accounts?: number | Array<{ key: string; email: string; provider: string }>;
  engines?: MailEngine[];
  folder?: string;
  scope?: string;
}

export interface MailDetailResponse {
  ok: boolean;
  error?: string;
  html?: string;
  text?: string;
  hasHtml: boolean;
  attachments: number;
}

type Folder = 'inbox' | 'spam' | 'trash';
const FOLDERS: Folder[] = ['inbox', 'spam', 'trash'];

interface ToastItem {
  id: number;
  message: string;
  kind: 'ok' | 'bad';
}

/** Quota / rate-limit errors clear by themselves; logging in again cannot fix them. */
const TRANSIENT_FAILURE = /quota|rate.?limit|too many requests|\b429\b|userRateLimitExceeded/i;
function isTransientFailure(error: string): boolean {
  return TRANSIENT_FAILURE.test(error || '');
}

function when(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '—';
  const now = new Date();
  const same = d.toDateString() === now.toDateString();
  const pad = (n: number) => String(n).padStart(2, '0');
  return same
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`;
}

function fullDate(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? String(iso || '') : d.toLocaleString();
}

function htmlToText(html: string): string {
  try {
    const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
    for (const n of doc.querySelectorAll('script,style,noscript,title,head,link,meta')) {
      n.remove();
    }
    for (const a of doc.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (href && !href.startsWith('#') && !(a.textContent || '').includes(href)) {
        a.insertAdjacentText('afterend', ` <${href}>`);
      }
    }
    for (const img of doc.querySelectorAll('img[alt]')) {
      const alt = (img.getAttribute('alt') || '').trim();
      if (alt) img.insertAdjacentText('afterend', ` [${alt}]`);
    }
    for (const br of doc.querySelectorAll('br')) {
      br.insertAdjacentText('afterend', '\n');
    }
    for (const n of doc.querySelectorAll(
      'p,div,li,tr,h1,h2,h3,h4,h5,h6,blockquote,table,section,article,header,footer,hr',
    )) {
      n.insertAdjacentText('afterend', '\n');
    }
    const t = doc.body ? doc.body.textContent ?? '' : '';
    return t
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  } catch {
    return String(html ?? '');
  }
}

function mailText(row: MailMessage, detail: MailDetailResponse): string {
  const body = detail.hasHtml ? htmlToText(detail.html ?? '') : String(detail.text ?? '').trim();
  const lines = [
    `Subject: ${row.subject ?? ''}`,
    `From: ${row.from ?? ''}`,
    `To: ${row.email ?? row.account ?? ''}`,
    `Date: ${fullDate(row.date)}`,
  ];
  if (detail.attachments) {
    lines.push(`Attachments: ${detail.attachments} (files are not copied)`);
  }
  return `${lines.join('\n')}\n\n${body}\n`;
}

function htmlForFrame(html: string): string {
  try {
    const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
    for (const a of doc.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      if (/^https?:/i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      }
    }
    return doc.documentElement.outerHTML;
  } catch {
    return html;
  }
}

export default function MailSection({
  section,
  reloadKey,
  active = true,
}: {
  section: SectionDescriptor;
  reloadKey?: number;
  active?: boolean;
}): ReactNode {
  const apiBase = useMemo(() => {
    return section.embedPath ? section.embedPath.replace(/\/$/, '') : `/embed/${section.id}`;
  }, [section.embedPath, section.id]);

  const folderKey = useMemo(() => `inbox:folder:${section.id}`, [section.id]);
  const splitKey = useMemo(() => `inbox:split:${section.id}`, [section.id]);
  const cacheKey = useCallback((f: Folder) => `inbox:cache:${section.id}:${f}`, [section.id]);

  const [folder, setFolder] = useState<Folder>(() => {
    try {
      const saved = localStorage.getItem(folderKey);
      return saved && FOLDERS.includes(saved as Folder) ? (saved as Folder) : 'inbox';
    } catch {
      return 'inbox';
    }
  });

  const [rows, setRows] = useState<MailMessage[]>([]);
  const [failures, setFailures] = useState<MailFailure[]>([]);
  const [failuresExpanded, setFailuresExpanded] = useState(false);
  const [accountsCount, setAccountsCount] = useState<number>(0);
  const [engines, setEngines] = useState<MailEngine[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [cacheInfo, setCacheInfo] = useState<{ at: number; isFailed?: boolean } | null>(null);
  const [lastLiveAt, setLastLiveAt] = useState<string | null>(null);
  const lastLiveMsRef = useRef<number>(0);
  const prevHealthUpRef = useRef<boolean>(Boolean(section.health?.up));

  const [accountFilter, setAccountFilter] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  const [openRow, setOpenRow] = useState<MailMessage | null>(null);
  const [activeMessage, setActiveMessage] = useState<MailDetailResponse | null>(null);
  const [msgLoading, setMsgLoading] = useState<boolean>(false);
  const [msgError, setMsgError] = useState<string | null>(null);

  const [readingMode, setReadingMode] = useState<boolean>(false);
  const [splitPct, setSplitPct] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem(splitKey));
      return Number.isFinite(v) && v >= 25 && v <= 80 ? v : 46;
    } catch {
      return 46;
    }
  });

  const [deletingKeys, setDeletingKeys] = useState<Set<string>>(new Set());
  const deletingKeysRef = useRef<Set<string>>(new Set());
  // Graveyard of recently deleted keys (`${folder}\0${account}\0${id}` -> timestamp)
  // so an in-flight loadMail or cached snapshot can NEVER resurrect deleted messages.
  const deletedKeysRef = useRef<Map<string, number>>(new Map());
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadFolderRef = useRef<Folder>(folder);
  const loadForcedRef = useRef<boolean>(false);
  const currentFolderRef = useRef<Folder>(folder);
  currentFolderRef.current = folder;
  const cacheInfoRef = useRef(cacheInfo);
  cacheInfoRef.current = cacheInfo;

  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number; started: number } | null>(null);
  const [confirmPurge, setConfirmPurge] = useState<MailMessage[] | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);
  const loadingRef = useRef(false);

  const filterOutDeleted = useCallback((targetFolder: Folder, list: MailMessage[]): MailMessage[] => {
    const map = deletedKeysRef.current;
    if (map.size === 0 || list.length === 0) return list;
    const now = Date.now();
    const TTL = 120_000;
    for (const [k, ts] of map) {
      if (now - ts > TTL) map.delete(k);
    }
    if (map.size === 0) return list;
    return list.filter((m) => !map.has(`${targetFolder}\0${m.account}\0${m.id}`));
  }, []);

  const pruneCachedRows = useCallback(
    (targetFolder: Folder, goneKeys: Set<string>) => {
      try {
        const raw = localStorage.getItem(cacheKey(targetFolder));
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.rows)) {
          parsed.rows = parsed.rows.filter(
            (r: MailMessage) => !goneKeys.has(`${r.account}\0${r.id}`),
          );
          localStorage.setItem(cacheKey(targetFolder), JSON.stringify(parsed));
        }
      } catch {
        // ignore storage errors
      }
    },
    [cacheKey],
  );

  const showToast = useCallback((msg: string, kind: 'ok' | 'bad' = 'ok', ms = 4200) => {
    setToasts((prev) => {
      if (prev.some((t) => t.message === msg)) return prev;
      const id = ++toastSeq.current;
      setTimeout(() => {
        setToasts((curr) => curr.filter((t) => t.id !== id));
      }, ms);
      return [...prev.slice(-6), { id, message: msg, kind }];
    });
  }, []);

  // Save folder choice
  useEffect(() => {
    try {
      localStorage.setItem(folderKey, folder);
    } catch {
      // ignore
    }
  }, [folder, folderKey]);

  // Save split percentage
  useEffect(() => {
    try {
      localStorage.setItem(splitKey, String(splitPct));
    } catch {
      // ignore
    }
  }, [splitPct, splitKey]);

  // Load message list with instant cache paint
  const loadMail = useCallback(
    async (targetFolder: Folder, force = false) => {
      if (loadingRef.current) {
        // Allow folder switches or explicit force-refreshes to preempt an older background poll
        if (loadFolderRef.current !== targetFolder || (force && !loadForcedRef.current)) {
          loadAbortRef.current?.abort();
        } else {
          return;
        }
      }
      loadingRef.current = true;
      loadFolderRef.current = targetFolder;
      loadForcedRef.current = force;
      setLoading(true);

      // 1. Snapshot from cache first if not explicitly forcing a clean refresh
      if (!force) {
        try {
          const cachedRaw = localStorage.getItem(cacheKey(targetFolder));
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw);
            if (parsed && Array.isArray(parsed.rows) && parsed.folder === targetFolder) {
              const cleanCached = filterOutDeleted(targetFolder, parsed.rows);
              setRows(cleanCached);
              // Do not restore stale failures from localStorage cache; live response will set fresh failures
              setFailures([]);
              setAccountsCount(typeof parsed.accounts === 'number' ? parsed.accounts : 0);
              setEngines(Array.isArray(parsed.engines) ? parsed.engines : []);
              setCacheInfo({ at: parsed.at || Date.now(), isFailed: false });
            }
          }
        } catch {
          // ignore cache read error
        }
      }

      // 2. Fetch fresh live list from backend
      const ctrl = new AbortController();
      loadAbortRef.current = ctrl;
      const timer = setTimeout(() => ctrl.abort(), 90_000);
      try {
        const url = `${apiBase}/api/mail?folder=${encodeURIComponent(targetFolder)}&limit=100&refresh=${force ? '1' : '0'}`;
        const res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(timer);

        if (ctrl.signal.aborted || currentFolderRef.current !== targetFolder) {
          return;
        }

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
        }

        const data: MailListResponse = await res.json();
        if (ctrl.signal.aborted || currentFolderRef.current !== targetFolder) {
          return;
        }

        const rawRows = data.merged || data.rows || [];
        // Never allow an in-flight loadMail to resurrect messages deleted while the fetch was running
        const freshRows = filterOutDeleted(
          targetFolder,
          rawRows.filter((r) => !deletingKeysRef.current.has(`${r.account}\0${r.id}`)),
        );
        const freshFailures = data.failures || [];
        const freshAccounts =
          typeof data.accounts === 'number'
            ? data.accounts
            : Array.isArray(data.accounts)
              ? data.accounts.length
              : 0;
        const freshEngines = Array.isArray(data.engines) ? data.engines : [];

        const nowMs = Date.now();
        lastLiveMsRef.current = nowMs;
        setLastLiveAt(new Date(nowMs).toISOString());
        setRows(freshRows);
        setFailures(freshFailures);
        setAccountsCount(freshAccounts);
        setEngines(freshEngines);
        setCacheInfo(null); // Fresh data arrived, clear cache indicator

        // Prune stale selection keys
        const liveKeys = new Set(freshRows.map((r) => `${r.account}\0${r.id}`));
        setSelectedKeys((prev) => {
          const next = new Set<string>();
          for (const k of prev) if (liveKeys.has(k)) next.add(k);
          return next;
        });

        // Write snapshot to cache
        try {
          localStorage.setItem(
            cacheKey(targetFolder),
            JSON.stringify({
              at: nowMs,
              folder: targetFolder,
              rows: freshRows,
              failures: freshFailures,
              accounts: freshAccounts,
              engines: freshEngines,
            }),
          );
        } catch {
          // ignore quota error
        }
      } catch (err: unknown) {
        clearTimeout(timer);
        if (ctrl.signal.aborted) return;
        const errMessage = err instanceof Error ? err.message : String(err);
        setCacheInfo((prev) => (prev ? { ...prev, isFailed: true } : { at: Date.now(), isFailed: true }));
        showToast(
          `Failed to refresh ${targetFolder}: ${errMessage}`,
          'bad',
          8000,
        );
      } finally {
        if (loadAbortRef.current === ctrl) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    },
    [apiBase, cacheKey, filterOutDeleted, showToast],
  );

  // Trigger load on folder change or external reloadKey bump
  useEffect(() => {
    void loadMail(folder, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder, reloadKey]);

  // Auto-recover when the section's health transitions from down -> up
  useEffect(() => {
    const isUp = Boolean(section.health?.up);
    if (!prevHealthUpRef.current && isUp) {
      void loadMail(folder, false);
    }
    prevHealthUpRef.current = isUp;
  }, [section.health?.up, folder, loadMail]);

  // Keep the active mail view fresh: revalidate when switching to the tab,
  // when the window regains focus/visibility (e.g. after sleep), and on a
  // periodic interval (faster 10s retry while displaying a failed/cached snapshot,
  // 60s background refresh when live).
  useEffect(() => {
    if (!active) return;

    if (cacheInfoRef.current !== null || Date.now() - lastLiveMsRef.current > 45_000) {
      void loadMail(folder, false);
    }

    const intervalMs = cacheInfo?.isFailed ? 10_000 : 60_000;
    const timer = window.setInterval(() => {
      if (document.hidden || deletingKeysRef.current.size > 0) return;
      void loadMail(folder, false);
    }, intervalMs);

    const onVisibility = () => {
      if (
        !document.hidden &&
        deletingKeysRef.current.size === 0 &&
        (cacheInfoRef.current !== null || Date.now() - lastLiveMsRef.current > 30_000)
      ) {
        void loadMail(folder, false);
      }
    };
    window.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onVisibility);
    };
  }, [active, folder, cacheInfo?.isFailed, loadMail]);

  // Load message detail when row is selected
  const fetchMessageDetail = useCallback(
    async (row: MailMessage): Promise<MailDetailResponse> => {
      const url = `${apiBase}/api/message?account=${encodeURIComponent(row.account)}&id=${encodeURIComponent(row.id)}`;
      const res = await fetch(url);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      return (await res.json()) as MailDetailResponse;
    },
    [apiBase],
  );

  const openMessage = useCallback(
    async (row: MailMessage) => {
      setOpenRow(row);
      setMsgLoading(true);
      setMsgError(null);
      setActiveMessage(null);

      try {
        const detail = await fetchMessageDetail(row);
        if (!detail.ok) {
          throw new Error(detail.error || 'Unknown error reading message');
        }
        setActiveMessage(detail);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        setMsgError(message);
        showToast(`Could not read mail from ${row.account}: ${message}`, 'bad', 7000);
      } finally {
        setMsgLoading(false);
      }
    },
    [fetchMessageDetail, showToast],
  );

  // Close message and return to list
  const closeMessage = useCallback(() => {
    setOpenRow(null);
    setActiveMessage(null);
    setMsgError(null);
    setReadingMode(false);
  }, []);

  // Filter visible rows (thread-aware: if any message in a thread matches the
  // search query, keep the whole thread so stacked counts & replies stay intact)
  const visibleRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const acctRows = accountFilter ? rows.filter((r) => r.account === accountFilter) : rows;
    if (!q) return acctRows;

    const matchingThreads = new Set<string>();
    for (const r of acctRows) {
      const text = `${r.from} ${r.subject}`.toLowerCase();
      if (text.includes(q) && r.thread) {
        matchingThreads.add(`${r.account}\0${r.thread}`);
      }
    }
    return acctRows.filter((r) => {
      if (r.thread && matchingThreads.has(`${r.account}\0${r.thread}`)) return true;
      const text = `${r.from} ${r.subject}`.toLowerCase();
      return text.includes(q);
    });
  }, [rows, accountFilter, searchQuery]);

  // Gmail-style stacking: rows sharing a thread collapse under the newest one
  // (rows arrive date-desc, so the first seen is the head). Expanding shows
  // the rest indented. Starred / attachment state is aggregated across the
  // whole thread so a star placed on an earlier message in the conversation
  // still lights up on the collapsed thread row.
  const [expandedThreads, setExpandedThreads] = useState<Set<string>>(new Set());
  const displayRows = useMemo(() => {
    const size = new Map<string, number>();
    const starredThreads = new Set<string>();
    const clipThreads = new Set<string>();
    const extSender = new Map<string, string>();
    const hasSelfReply = new Set<string>();

    for (const r of visibleRows) {
      if (!r.thread) continue;
      const tk = `${r.account}\0${r.thread}`;
      size.set(tk, (size.get(tk) ?? 0) + 1);
      if (r.flags?.includes('flagged')) starredThreads.add(tk);
      if (r.hasAttachment) clipThreads.add(tk);
      if (r.flags?.includes('sent')) {
        hasSelfReply.add(tk);
      } else if (!extSender.has(tk)) {
        extSender.set(tk, r.from);
      }
    }

    const seen = new Set<string>();
    const out: Array<{
      row: MailMessage;
      count: number;
      head: boolean;
      child: boolean;
      tk: string;
      threadStarred: boolean;
      threadClip: boolean;
      threadFrom: string;
    }> = [];

    for (const r of visibleRows) {
      const tk = r.thread ? `${r.account}\0${r.thread}` : '';
      const count = tk ? size.get(tk) ?? 1 : 1;
      const threadStarred = tk ? starredThreads.has(tk) : Boolean(r.flags?.includes('flagged'));
      const threadClip = tk ? clipThreads.has(tk) : Boolean(r.hasAttachment);
      const baseFrom = (tk && extSender.get(tk)) || r.from;
      const threadFrom = tk && count > 1 && hasSelfReply.has(tk) && extSender.has(tk)
        ? `${baseFrom}, me`
        : baseFrom;

      if (!tk || count === 1) {
        out.push({ row: r, count: 1, head: false, child: false, tk, threadStarred, threadClip, threadFrom: r.from });
      } else if (!seen.has(tk)) {
        seen.add(tk);
        out.push({ row: r, count, head: true, child: false, tk, threadStarred, threadClip, threadFrom });
      } else if (expandedThreads.has(tk)) {
        out.push({ row: r, count, head: false, child: true, tk, threadStarred, threadClip, threadFrom });
      }
    }
    return out;
  }, [visibleRows, expandedThreads]);
  const navRows = useMemo(() => displayRows.map((d) => d.row), [displayRows]);
  const toggleThread = useCallback((tk: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setExpandedThreads((prev) => {
      const next = new Set(prev);
      if (next.has(tk)) next.delete(tk);
      else next.add(tk);
      return next;
    });
  }, []);

  // Account options with count
  const accountOptions = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const r of rows) {
      counts[r.account] = (counts[r.account] || 0) + 1;
    }
    return Object.keys(counts)
      .sort()
      .map((key) => ({
        key,
        count: counts[key],
      }));
  }, [rows]);

  // Expand collapsed conversation rows into all constituent messages in that thread
  // so selecting or deleting a collapsed thread row acts on the entire conversation
  // rather than leaving older messages in the thread behind to resurrect the row.
  const expandCollapsedThreadItems = useCallback(
    (items: MailMessage[]): MailMessage[] => {
      const seen = new Set<string>();
      const out: MailMessage[] = [];
      for (const it of items) {
        const tk = it.thread ? `${it.account}\0${it.thread}` : '';
        if (tk && !expandedThreads.has(tk)) {
          for (const m of rows) {
            if (m.account === it.account && m.thread === it.thread) {
              const mk = `${m.account}\0${m.id}`;
              if (!seen.has(mk)) {
                seen.add(mk);
                out.push(m);
              }
            }
          }
        } else {
          const mk = `${it.account}\0${it.id}`;
          if (!seen.has(mk)) {
            seen.add(mk);
            out.push(it);
          }
        }
      }
      return out;
    },
    [rows, expandedThreads],
  );

  // Toggle selection (selects all messages in the thread when a thread row is collapsed)
  const toggleSelect = useCallback(
    (r: MailMessage, isCollapsedThread: boolean, e: React.MouseEvent) => {
      e.stopPropagation();
      const targetKeys =
        isCollapsedThread && r.thread
          ? rows
              .filter((m) => m.account === r.account && m.thread === r.thread)
              .map((m) => `${m.account}\0${m.id}`)
          : [`${r.account}\0${r.id}`];
      const keysToToggle = targetKeys.length > 0 ? targetKeys : [`${r.account}\0${r.id}`];

      setSelectedKeys((prev) => {
        const next = new Set(prev);
        const primaryKey = `${r.account}\0${r.id}`;
        const shouldRemove = next.has(primaryKey);
        for (const k of keysToToggle) {
          if (shouldRemove) next.delete(k);
          else next.add(k);
        }
        return next;
      });
    },
    [rows],
  );

  const toggleSelectAll = useCallback(() => {
    const visibleKeys = visibleRows.map((r) => `${r.account}\0${r.id}`);
    const allSelected = visibleKeys.length > 0 && visibleKeys.every((k) => selectedKeys.has(k));

    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const k of visibleKeys) next.delete(k);
      } else {
        for (const k of visibleKeys) next.add(k);
      }
      return next;
    });
  }, [visibleRows, selectedKeys]);

  // Copy to clipboard
  const handleCopyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text);
        showToast(`Copied ${label} (${text.length.toLocaleString()} chars)`, 'ok');
        return true;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        showToast(`Copy failed: ${message}`, 'bad', 8000);
        return false;
      }
    },
    [showToast],
  );

  const handleCopyRow = useCallback(
    async (row: MailMessage, e: React.MouseEvent) => {
      e.stopPropagation();
      try {
        const detail =
          openRow && openRow.account === row.account && openRow.id === row.id && activeMessage
            ? activeMessage
            : await fetchMessageDetail(row);
        await handleCopyText(mailText(row, detail), `mail from ${row.from}`);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        showToast(`Copy failed on ${row.account}: ${message}`, 'bad', 7000);
      }
    },
    [openRow, activeMessage, fetchMessageDetail, handleCopyText, showToast],
  );

  const handleCopySelected = useCallback(async () => {
    const selectedRows = visibleRows.filter((r) => selectedKeys.has(`${r.account}\0${r.id}`));
    if (selectedRows.length === 0) return;

    showToast(`Fetching ${selectedRows.length} messages for clipboard…`, 'ok', 2500);
    try {
      const details = await Promise.all(
        selectedRows.map(async (r) => {
          if (openRow && openRow.account === r.account && openRow.id === r.id && activeMessage) {
            return { row: r, detail: activeMessage };
          }
          const d = await fetchMessageDetail(r);
          return { row: r, detail: d };
        }),
      );

      const combined = details.map(({ row, detail }) => mailText(row, detail)).join('\n---\n\n');
      await handleCopyText(combined, `${selectedRows.length} messages`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(`Bulk copy failed: ${message}`, 'bad', 8000);
    }
  }, [visibleRows, selectedKeys, openRow, activeMessage, fetchMessageDetail, handleCopyText, showToast]);

  // Toggle star on a single message or a collapsed thread
  const handleToggleStar = useCallback(
    async (
      r: MailMessage,
      opts: { head: boolean; isExpanded: boolean; isStarred: boolean },
      e: React.MouseEvent,
    ) => {
      e.stopPropagation();
      const targetStarred = !opts.isStarred;
      // When unstarring a collapsed thread, clear the star from all starred
      // messages in that thread so the conversation actually becomes unstarred.
      // When starring a collapsed thread (or toggling any individual row),
      // target the row's own message ID.
      const targetIds =
        !targetStarred && opts.head && !opts.isExpanded && r.thread
          ? rows
              .filter(
                (m) =>
                  m.account === r.account &&
                  m.thread === r.thread &&
                  m.flags?.includes('flagged'),
              )
              .map((m) => m.id)
          : [r.id];
      const ids = targetIds.length > 0 ? targetIds : [r.id];
      const idSet = new Set(ids);

      const applyFlag = (list: MailMessage[], starred: boolean): MailMessage[] =>
        list.map((m) => {
          if (m.account !== r.account || !idSet.has(m.id)) return m;
          const cur = (m.flags || []).filter((f) => f !== 'flagged');
          return { ...m, flags: starred ? [...cur, 'flagged'] : cur };
        });

      setRows((prev) => {
        const next = applyFlag(prev, targetStarred);
        try {
          const cachedRaw = localStorage.getItem(cacheKey(folder));
          if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw);
            if (parsed && Array.isArray(parsed.rows)) {
              parsed.rows = applyFlag(parsed.rows, targetStarred);
              localStorage.setItem(cacheKey(folder), JSON.stringify(parsed));
            }
          }
        } catch {
          // ignore cache write error
        }
        return next;
      });

      try {
        const res = await fetch(`${apiBase}/api/star`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ account: r.account, ids, starred: targetStarred }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.ok === false) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
      } catch (err: unknown) {
        setRows((prev) => applyFlag(prev, !targetStarred));
        const message = err instanceof Error ? err.message : String(err);
        showToast(`Star update failed: ${message}`, 'bad', 8000);
      }
    },
    [apiBase, cacheKey, folder, rows, showToast],
  );

  // Execute delete request
  const executeDelete = useCallback(
    async (rawItems: MailMessage[]) => {
      const expanded = expandCollapsedThreadItems(rawItems);
      const items = expanded.filter((it) => !deletingKeysRef.current.has(`${it.account}\0${it.id}`));
      if (items.length === 0) return;

      const targetFolder = folder;
      const keys = new Set(items.map((it) => `${it.account}\0${it.id}`));
      const now = Date.now();

      for (const k of keys) {
        deletingKeysRef.current.add(k);
        deletedKeysRef.current.set(`${targetFolder}\0${k}`, now);
      }
      setDeletingKeys(new Set(deletingKeysRef.current));
      setBulkProgress({ done: 0, total: items.length, started: now });

      // Determine next email to open BEFORE mutating rows, so if the currently open
      // email is deleted, we smoothly switch to the next mail instead of dropping to blank.
      const isOpenDeleted = Boolean(openRow && keys.has(`${openRow.account}\0${openRow.id}`));
      let nextToOpen: MailMessage | null = null;
      if (isOpenDeleted && openRow) {
        const curIdx = navRows.findIndex(
          (r) => r.account === openRow.account && r.id === openRow.id,
        );
        const remaining = navRows.filter(
          (r) => !keys.has(`${r.account}\0${r.id}`),
        );
        if (remaining.length > 0) {
          const targetIdx = curIdx >= 0 ? Math.min(curIdx, remaining.length - 1) : 0;
          nextToOpen = remaining[targetIdx] ?? null;
        }
      }

      // Remove deleted items immediately & prune localStorage cache so no background
      // poll or tab switch can ever flash the deleted rows back onto the screen.
      setRows((prev) => prev.filter((r) => !keys.has(`${r.account}\0${r.id}`)));
      pruneCachedRows(targetFolder, keys);
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        for (const k of keys) next.delete(k);
        return next;
      });

      if (isOpenDeleted) {
        if (nextToOpen) {
          openMessage(nextToOpen);
        } else {
          closeMessage();
        }
      }

      // Group by account so multi-account deletes stream in parallel
      const byAcct = new Map<string, MailMessage[]>();
      for (const it of items) {
        const list = byAcct.get(it.account) ?? [];
        list.push(it);
        byAcct.set(it.account, list);
      }

      let totalDeleted = 0;
      const errorLines: string[] = [];
      const failedItems: MailMessage[] = [];

      await Promise.all(
        [...byAcct.entries()].map(async ([acct, acctItems]) => {
          try {
            const res = await fetch(`${apiBase}/api/delete`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                messages: acctItems.map((it) => ({ account: it.account, id: it.id })),
                folder: targetFolder,
              }),
            });

            const report = await res.json().catch(() => ({}));
            if (!res.ok && res.status !== 207) {
              throw new Error(report.error || `HTTP ${res.status}`);
            }

            const count = typeof report.deleted === 'number' ? report.deleted : (report.ok ? acctItems.length : 0);
            totalDeleted += count;

            if (!report.ok) {
              const failText = Array.isArray(report.failures) && report.failures.length > 0
                ? report.failures.map((f: { account: string; error: string }) => `${f.account}: ${f.error}`).join('; ')
                : `${acct}: only ${count}/${acctItems.length} moved`;
              errorLines.push(failText);
              if (count === 0) {
                failedItems.push(...acctItems);
              }
            }
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            errorLines.push(`${acct}: ${message}`);
            failedItems.push(...acctItems);
          } finally {
            for (const it of acctItems) {
              deletingKeysRef.current.delete(`${it.account}\0${it.id}`);
            }
            setDeletingKeys(new Set(deletingKeysRef.current));
            setBulkProgress((prev) =>
              prev ? { ...prev, done: Math.min(prev.total, prev.done + acctItems.length) } : null,
            );
          }
        }),
      );

      if (deletingKeysRef.current.size === 0) {
        setBulkProgress(null);
      }

      const verb = targetFolder === 'trash' ? 'permanently purged' : 'moved to trash';
      if (errorLines.length > 0) {
        // Restore keys that failed to delete from the graveyard and re-sync from backend
        for (const it of failedItems) {
          deletedKeysRef.current.delete(`${targetFolder}\0${it.account}\0${it.id}`);
        }
        showToast(
          `Delete issue (${totalDeleted}/${items.length} ${verb}) — ${errorLines.join(' | ')}`,
          'bad',
          9000,
        );
        void loadMail(targetFolder, true);
      } else {
        showToast(`${totalDeleted} message${totalDeleted === 1 ? '' : 's'} ${verb}`, 'ok');
      }
    },
    [
      apiBase,
      folder,
      openRow,
      navRows,
      expandCollapsedThreadItems,
      pruneCachedRows,
      openMessage,
      closeMessage,
      loadMail,
      showToast,
    ],
  );

  const requestDelete = useCallback(
    (items: MailMessage[]) => {
      const expanded = expandCollapsedThreadItems(items);
      if (expanded.length === 0) return;
      if (folder === 'trash') {
        setConfirmPurge(expanded);
      } else {
        void executeDelete(expanded);
      }
    },
    [folder, expandCollapsedThreadItems, executeDelete],
  );

  // Trigger reauth for failing account
  const handleReauth = useCallback(
    async (accountKey: string) => {
      showToast(`Initiating login for ${accountKey}…`, 'ok', 3000);
      try {
        const res = await fetch(`${apiBase}/api/reauth`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ account: accountKey }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        if (data.url) {
          window.open(data.url, '_blank');
        }
        showToast(`Login prompt opened for ${accountKey}. Refresh once authenticated.`, 'ok', 6000);
        setTimeout(() => loadMail(folder, true), 4000);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        showToast(`Reauth error: ${message}`, 'bad', 8000);
      }
    },
    [apiBase, folder, loadMail, showToast],
  );

  // Keyboard navigation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't intercept when user is typing in search or input
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')) {
        return;
      }

      if (e.key === 'Escape') {
        if (confirmPurge) {
          setConfirmPurge(null);
          e.preventDefault();
        } else if (readingMode) {
          setReadingMode(false);
          e.preventDefault();
        } else if (openRow) {
          closeMessage();
          e.preventDefault();
        }
      } else if (e.key === 'r' && !e.ctrlKey && !e.metaKey) {
        loadMail(folder, true);
        e.preventDefault();
      } else if ((e.key === 'j' || e.key === 'ArrowDown') && navRows.length > 0) {
        e.preventDefault();
        if (!openRow) {
          const first = navRows[0];
          if (first) openMessage(first);
        } else {
          const idx = navRows.findIndex((r) => r.account === openRow.account && r.id === openRow.id);
          if (idx >= 0 && idx < navRows.length - 1) {
            const next = navRows[idx + 1];
            if (next) openMessage(next);
          }
        }
      } else if ((e.key === 'k' || e.key === 'ArrowUp') && navRows.length > 0) {
        e.preventDefault();
        if (!openRow) {
          const last = navRows[navRows.length - 1];
          if (last) openMessage(last);
        } else {
          const idx = navRows.findIndex((r) => r.account === openRow.account && r.id === openRow.id);
          if (idx > 0) {
            const prev = navRows[idx - 1];
            if (prev) openMessage(prev);
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [confirmPurge, readingMode, openRow, closeMessage, folder, loadMail, navRows, openMessage]);

  // Splitter drag interactions
  const isDragging = useRef(false);
  const handleSplitterPointerDown = useCallback((e: React.PointerEvent) => {
    isDragging.current = true;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    e.preventDefault();
  }, []);

  const handleSplitterPointerMove = useCallback((e: React.PointerEvent) => {
    if (!isDragging.current) return;
    const container = document.getElementById(`mail-main-${section.id}`);
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const pct = ((rect.right - e.clientX) / rect.width) * 100;
    setSplitPct(Math.min(80, Math.max(25, Math.round(pct))));
  }, [section.id]);

  const handleSplitterPointerUp = useCallback(() => {
    isDragging.current = false;
  }, []);

  const delWord = folder === 'trash' ? 'permanently delete' : 'delete';
  const restEngines = engines.filter((e) => e.engine === 'gmail-rest').length;
  const selectedCount = selectedKeys.size;
  const isAllSelected = visibleRows.length > 0 && visibleRows.every((r) => selectedKeys.has(`${r.account}\0${r.id}`));

  return (
    <div className={`mail-app ${readingMode ? 'is-reading' : ''}`}>
      {/* ---------------- Top Toolbar ---------------- */}
      <header className="mail-header">
        <div className="mail-brand">
          <span className="mail-brand-logo" aria-hidden="true">
            <MailFolderIcon folder={folder} />
          </span>
          <span className="mail-brand-name">{section.label} inbox</span>
        </div>

        <div className="mail-count" title={`${rows.length} total messages`}>
          {rows.length} messages · {accountsCount} accounts
          {restEngines > 0 && (
            <span className="mail-rest-pill" title="16-way concurrency Gmail REST pool">
              gmail via REST ({restEngines})
            </span>
          )}
        </div>

        {/* Reload cache pill with pulse dot */}
        {cacheInfo ? (
          <div
            className={`mail-cache-pill ${cacheInfo.isFailed ? 'is-failed' : ''}`}
            title={
              cacheInfo.isFailed
                ? `Live sync failed — displaying snapshot from ${new Date(cacheInfo.at).toLocaleString()} (auto-retrying every 10s)`
                : `Displaying cached snapshot from ${new Date(cacheInfo.at).toLocaleString()} — syncing live inbox in background…`
            }
          >
            <span className="mail-cache-dot" aria-hidden="true" />
            cached{' '}
            {new Date(cacheInfo.at).toDateString() !== new Date().toDateString()
              ? new Date(cacheInfo.at).toLocaleDateString([], { month: 'short', day: 'numeric' }) +
                ' ' +
                new Date(cacheInfo.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
              : new Date(cacheInfo.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
            {cacheInfo.isFailed ? ' · retrying…' : loading ? ' · syncing…' : ''}
          </div>
        ) : lastLiveAt ? (
          <LastUpdatedBadge checkedAt={lastLiveAt} loading={loading} ttlMs={120_000} />
        ) : null}

        {/* Folder navigation */}
        <div className="mail-folders" role="tablist" aria-label="Mail folders">
          {FOLDERS.map((f) => (
            <button
              key={f}
              type="button"
              role="tab"
              aria-selected={folder === f}
              className={`mail-folder-btn ${folder === f ? 'is-active' : ''}`}
              onClick={() => {
                if (folder !== f) {
                  setFolder(f);
                  closeMessage();
                }
              }}
            >
              <MailFolderIcon folder={f} />
              <span>{f}</span>
            </button>
          ))}
        </div>

        {/* Account filter */}
        <div className="mail-filter-acct">
          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            aria-label="Filter by account"
          >
            <option value="">all accounts ({rows.length})</option>
            {accountOptions.map((opt) => (
              <option key={opt.key} value={opt.key}>
                {opt.key} ({opt.count})
              </option>
            ))}
          </select>
        </div>

        {/* Search query input */}
        <div className="mail-search-wrap">
          <span className="mail-search-ico" aria-hidden="true">
            <SearchIcon />
          </span>
          <input
            type="search"
            placeholder="filter by sender or subject…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search mail"
          />
        </div>

        <div className="mail-shown-pill">{visibleRows.length} shown</div>

        <div className="mail-spacer" />

        {/* Action buttons */}
        <div className="mail-actions">
          <button
            type="button"
            className="mail-btn mail-copy-btn"
            disabled={selectedCount === 0}
            onClick={handleCopySelected}
            title={selectedCount === 0 ? 'Select messages to copy' : `Copy ${selectedCount} selected messages`}
          >
            <CopyIcon />
            <span>{selectedCount > 0 ? `copy ${selectedCount}` : 'copy'}</span>
          </button>

          <button
            type="button"
            className={`mail-btn mail-del-btn ${bulkProgress ? 'is-busy' : ''}`}
            disabled={selectedCount === 0 || deletingKeys.size > 0}
            onClick={() => {
              const selected = visibleRows.filter((r) => selectedKeys.has(`${r.account}\0${r.id}`));
              requestDelete(selected);
            }}
            title={selectedCount === 0 ? 'Select messages to delete' : `${delWord} ${selectedCount} selected messages`}
          >
            {bulkProgress ? <SpinIcon /> : <TrashIcon />}
            <span>
              {bulkProgress
                ? `deleting ${bulkProgress.done}/${bulkProgress.total}…`
                : selectedCount > 0
                  ? `${delWord} ${selectedCount}`
                  : delWord}
            </span>
          </button>

        </div>
      </header>

      {/* ---------------- Loud Failure Banner (compact by default) ---------------- */}
      {failures.length > 0 && (
        <div className={`mail-failure-banner ${failuresExpanded ? '' : 'is-compact'}`} role="alert">
          <span className="mail-banner-icon" aria-hidden="true">
            <AlertIcon />
          </span>
          <div className="mail-banner-content">
            <div className="mail-banner-title">
              <strong>
                {failures.length} account{failures.length > 1 ? 's' : ''} failed to load
              </strong>
              {' — '}
              <button
                type="button"
                className="notice-toggle"
                onClick={() => setFailuresExpanded((v) => !v)}
              >
                {failuresExpanded ? 'hide details' : `details (${failures.length})`}
              </button>
            </div>
            {failuresExpanded && (
              <ul className="mail-banner-list">
                {failures.map((f) => (
                  <li key={f.account} className="mail-banner-row">
                    <div className="mail-banner-desc">
                      <span className="mail-banner-acct">{f.account}</span> —{' '}
                      <span className="mail-banner-err">{f.error}</span>
                    </div>
                    {isTransientFailure(f.error) ? (
                      <span className="mail-banner-hint">
                        rate limited, not a login problem - hit retry in a minute
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="mail-reauth-btn"
                        onClick={() => handleReauth(f.account)}
                        title={`Open browser re-authentication for ${f.account}`}
                      >
                        <ReauthIcon />
                        <span>log in again</span>
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <button
            type="button"
            className="mail-banner-retry"
            onClick={() => loadMail(folder, true)}
          >
            retry
          </button>
        </div>
      )}

      {/* ---------------- Split Layout ---------------- */}
      <div
        id={`mail-main-${section.id}`}
        className="mail-main"
        style={{ '--mail-pane-pct': `${splitPct}%` } as React.CSSProperties}
      >
        {/* Left: Message List */}
        <div className="mail-list-pane">
          <table className="mail-table">
            <thead>
              <tr>
                <th className="th-chk">
                  <span
                    className={`mail-custom-chk ${isAllSelected ? 'is-checked' : ''}`}
                    onClick={toggleSelectAll}
                    title="Select all shown"
                    role="checkbox"
                    aria-checked={isAllSelected}
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === ' ' || e.key === 'Enter') {
                        e.preventDefault();
                        toggleSelectAll();
                      }
                    }}
                  >
                    <CheckIcon />
                  </span>
                </th>
                <th className="th-num">#</th>
                <th className="th-from">from</th>
                <th className="th-subj">subject</th>
                <th className="th-when">when</th>
                <th className="th-act"></th>
              </tr>
            </thead>
            <tbody>
              {displayRows.map(({ row: r, count, head, child, tk, threadStarred, threadClip, threadFrom }, i) => {
                const k = `${r.account}\0${r.id}`;
                const isSelected = selectedKeys.has(k);
                const isOpen = openRow?.account === r.account && openRow?.id === r.id;
                const isDeleting = deletingKeys.has(k);
                const isExpanded = head && expandedThreads.has(tk);
                const isStarred = head ? threadStarred : Boolean(r.flags?.includes('flagged'));
                const hasClip = head && !isExpanded ? threadClip : Boolean(r.hasAttachment);
                const fromLabel = head && !isExpanded
                  ? threadFrom
                  : (head || child) && r.flags?.includes('sent')
                    ? `me (${r.from})`
                    : r.from;

                return (
                  <tr
                    key={k}
                    className={`mail-row ${isSelected ? 'is-selected' : ''} ${isOpen ? 'is-open' : ''} ${
                      isDeleting ? 'is-deleting' : ''
                    } ${child ? 'is-thread-child' : ''}`}
                    onClick={() => openMessage(r)}
                  >
                    <td className="td-chk" onClick={(e) => e.stopPropagation()}>
                      <span
                        className={`mail-custom-chk ${isSelected ? 'is-checked' : ''}`}
                        onClick={(e) => toggleSelect(r, head && !isExpanded, e)}
                        role="checkbox"
                        aria-checked={isSelected}
                        tabIndex={0}
                        onKeyDown={(e) => {
                          if (e.key === ' ' || e.key === 'Enter') {
                            e.preventDefault();
                            toggleSelect(r, head && !isExpanded, e as unknown as React.MouseEvent);
                          }
                        }}
                      >
                        <CheckIcon />
                      </span>
                    </td>
                    <td className="td-num">{i + 1}</td>
                    <td className="td-from">
                      <span className="from-name" title={fromLabel}>
                        {fromLabel}
                      </span>
                      <span className="from-acct" title={r.email || r.account}>
                        {r.account}
                      </span>
                    </td>
                    <td className="td-subj">
                      <span className="subj-title">
                        {head && (
                          <button
                            type="button"
                            className={`thread-badge ${isExpanded ? 'is-open' : ''}`}
                            title={isExpanded ? 'Collapse conversation' : `Show all ${count} messages in this conversation`}
                            aria-expanded={isExpanded}
                            onClick={(e) => toggleThread(tk, e)}
                          >
                            <ThreadChevron />
                            {count}
                          </button>
                        )}
                        <button
                          type="button"
                          className={`subj-star-btn ${isStarred ? 'is-starred' : 'is-unstarred'}`}
                          title={isStarred ? 'Unstar message' : 'Star message'}
                          aria-label={isStarred ? 'Unstar message' : 'Star message'}
                          aria-pressed={isStarred}
                          onClick={(e) =>
                            handleToggleStar(r, { head, isExpanded, isStarred }, e)
                          }
                        >
                          <StarIcon filled={isStarred} />
                        </button>
                        {r.subject}
                        {hasClip && (
                          <span className="subj-clip" title="Has attachment">
                            <ClipIcon />
                          </span>
                        )}
                      </span>
                    </td>
                    <td className="td-when" title={fullDate(r.date)}>
                      {when(r.date)}
                    </td>
                    <td className="td-act" onClick={(e) => e.stopPropagation()}>
                      {isDeleting ? (
                        <SpinIcon />
                      ) : (
                        <div className="row-hover-acts">
                          <button
                            type="button"
                            className="row-act-btn"
                            title="Copy message"
                            onClick={(e) => handleCopyRow(r, e)}
                          >
                            <CopyIcon />
                          </button>
                          <button
                            type="button"
                            className="row-act-btn is-danger"
                            title={`${delWord} message`}
                            onClick={(e) => {
                              e.stopPropagation();
                              requestDelete([r]);
                            }}
                          >
                            <TrashIcon />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {visibleRows.length === 0 && !loading && (
            <div className="mail-empty-state">
              <BigMailIcon />
              <div className="mail-empty-title">
                {rows.length > 0
                  ? 'nothing matches this filter'
                  : folder === 'inbox'
                    ? 'no mail loaded'
                    : folder === 'spam'
                      ? 'spam is empty'
                      : 'trash is empty'}
              </div>
              <div className="mail-empty-hint">
                {rows.length > 0
                  ? 'clear the account filter or search box'
                  : 'hit the refresh button in the header'}
              </div>
            </div>
          )}

          {loading && rows.length === 0 && (
            <div className="mail-skeleton-wrap">
              {Array.from({ length: 9 }).map((_, idx) => (
                <div
                  key={idx}
                  className="mail-skel-line"
                  style={{ width: `${96 - idx * 6}%` }}
                />
              ))}
            </div>
          )}
        </div>

        {/* Center: Draggable Splitter */}
        <div
          className="mail-splitter"
          role="separator"
          aria-orientation="vertical"
          tabIndex={0}
          title="Drag to resize · ←/→ to nudge · double click to reset"
          onPointerDown={handleSplitterPointerDown}
          onPointerMove={handleSplitterPointerMove}
          onPointerUp={handleSplitterPointerUp}
          onDoubleClick={() => setSplitPct(46)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') {
              setSplitPct((p) => Math.min(80, p + 4));
              e.preventDefault();
            } else if (e.key === 'ArrowRight') {
              setSplitPct((p) => Math.max(25, p - 4));
              e.preventDefault();
            } else if (e.key === 'Home') {
              setSplitPct(46);
              e.preventDefault();
            }
          }}
        />

        {/* Right: Reading Pane */}
        <div className="mail-reading-pane">
          {openRow ? (
            <div className="mail-view">
              <div className="mail-view-head">
                <div className="mail-view-topbar">
                  <button
                    type="button"
                    className="mail-soft-btn mail-back-btn"
                    onClick={closeMessage}
                    title="Back to list (esc)"
                  >
                    <BackIcon />
                    <span>back</span>
                  </button>

                  <div className="mail-spacer" />

                  <button
                    type="button"
                    className="mail-soft-btn"
                    onClick={() => setReadingMode(!readingMode)}
                    title={readingMode ? 'Show list beside mail (esc)' : 'Widen to full width'}
                  >
                    <WidenIcon reading={readingMode} />
                    <span>{readingMode ? 'show list' : 'widen'}</span>
                  </button>

                  <button
                    type="button"
                    className="mail-soft-btn"
                    onClick={() => {
                      if (activeMessage) {
                        handleCopyText(mailText(openRow, activeMessage), 'this mail');
                      }
                    }}
                    disabled={!activeMessage}
                    title="Copy this mail to clipboard"
                  >
                    <CopyIcon />
                    <span>copy</span>
                  </button>

                  <button
                    type="button"
                    className="mail-soft-btn is-danger"
                    onClick={() => requestDelete([openRow])}
                    title={`${delWord} this mail`}
                  >
                    <TrashIcon />
                    <span>{delWord}</span>
                  </button>
                </div>

                <h2 className="mail-view-subject">{openRow.subject}</h2>

                <div className="mail-view-meta">
                  <span>
                    <span className="meta-lbl">from</span> {openRow.from}
                  </span>
                  <span>
                    <span className="meta-lbl">to</span> {openRow.email || openRow.account}
                  </span>
                  <span>
                    <span className="meta-lbl">date</span> {fullDate(openRow.date)}
                  </span>
                  <span className="mail-tag">{openRow.account}</span>
                  {activeMessage && activeMessage.attachments > 0 && (
                    <span className="mail-tag">
                      {activeMessage.attachments} attachment{activeMessage.attachments > 1 ? 's' : ''}
                    </span>
                  )}
                </div>
              </div>

              <div className="mail-view-body">
                {msgLoading && (
                  <div className="mail-skeleton-wrap mail-body-skel">
                    <div className="mail-skel-line" style={{ width: '90%' }} />
                    <div className="mail-skel-line" style={{ width: '75%' }} />
                    <div className="mail-skel-line" style={{ width: '82%' }} />
                  </div>
                )}

                {msgError && (
                  <div className="mail-msg-error">
                    <div className="err-head">
                      <AlertIcon />
                      <span>Could not read this message</span>
                    </div>
                    <div>
                      Account <strong>{openRow.account}</strong> · ID <code>{openRow.id}</code>
                    </div>
                    <pre className="err-code">{msgError}</pre>
                  </div>
                )}

                {activeMessage && (
                  <>
                    {activeMessage.hasHtml ? (
                      <iframe
                        title="Email content"
                        className="mail-body-iframe"
                        sandbox="allow-popups allow-popups-to-escape-sandbox"
                        referrerPolicy="no-referrer"
                        srcDoc={`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src https: http: data:; font-src https: http:">${htmlForFrame(
                          activeMessage.html || '',
                        )}`}
                      />
                    ) : (
                      <pre className="mail-body-plain">{activeMessage.text}</pre>
                    )}
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="mail-placeholder">
              <BigMailIcon />
              <div className="placeholder-title">select a message</div>
              <div className="placeholder-hint">
                Click a row to read it. <kbd>j</kbd>/<kbd>k</kbd> to move, <kbd>enter</kbd> to open,{' '}
                <kbd>r</kbd> to refresh. Drag edge to resize, <kbd>widen</kbd> to read full-width.
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ---------------- Purge Confirmation Modal (Trash) ---------------- */}
      {confirmPurge && (
        <div className="mail-modal-veil" onClick={() => setConfirmPurge(null)}>
          <div className="mail-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="mail-modal-title">
              <AlertIcon />
              <span>Permanently delete {confirmPurge.length} message{confirmPurge.length > 1 ? 's' : ''}?</span>
            </div>
            <p className="mail-modal-text">
              These are already in the trash, so deleting them here removes them permanently. This action cannot be undone.
            </p>
            <div className="mail-modal-acts">
              <button
                type="button"
                className="mail-soft-btn"
                onClick={() => setConfirmPurge(null)}
              >
                cancel
              </button>
              <button
                type="button"
                className="mail-soft-btn is-danger"
                onClick={() => {
                  const toDelete = confirmPurge;
                  setConfirmPurge(null);
                  executeDelete(toDelete);
                }}
              >
                <TrashIcon />
                <span>permanently delete</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---------------- Toast Stack ---------------- */}
      <div className="mail-toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`mail-toast is-${t.kind}`}>
            <span className="toast-ico" aria-hidden="true">
              {t.kind === 'ok' ? <CheckIcon /> : <AlertIcon />}
            </span>
            <span className="toast-text">{t.message}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
