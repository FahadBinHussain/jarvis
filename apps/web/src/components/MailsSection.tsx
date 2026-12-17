import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  accountProviderBreakdown,
  formatAccountBreakdown,
  fetchMail,
  fetchMailAccounts,
  fetchMailThread,
  modifyMail,
  sendMail,
  trashMail,
  unsubscribeMail,
  untrashMail,
  shortError,
  type EngineAccount,
  type EngineMailResponse,
  type EngineMessage,
  type EngineStack,
  type EngineThread,
} from '../mail';
import { RequestError } from '../api';
import { cx } from '../cx';
import Notice from './Notice';
import { LastUpdatedBadge } from './LastUpdatedBadge';
import { CopyIcon, ClipIcon, SearchIcon, SpinIcon, StarIcon, TrashIcon } from './MailIcons';

/**
 * The unified inbox: every enrolled account, one date-interleaved list,
 * read from the shell's own /api/mail routes (apps/api/src/mail.ts ->
 * the engine's postgres mirror). This page spends zero gmail quota no
 * matter how often it reloads.
 *
 * Fresh build against the engine API. Do NOT "reuse" MailSection.tsx:
 * it is dead code speaking the retired 8787 local inbox backend
 * (/api/mail, /api/message, /api/star, /api/delete on port 8787, code
 * removed 2026-11-28) -- wiring this tab to it would point at
 * endpoints that do not exist. Behavior is a port of Wopr's
 * monitor/apps/cloud/src/app/mails/page.tsx, minus the motion
 * animations (decision D5: dropped for the port).
 *
 * Management rides the same proxy: compose/reply go to /api/mail/send,
 * archive/star/read to /api/mail/modify, trash to /api/mail/trash --
 * all gmail.modify writes on the engine. The UI applies them
 * optimistically and REVERTS + prints the engine's error in a red
 * toast when a write fails: an action that did not happen never looks
 * done. Trash offers a gmail-style undo toast for 5 seconds: undo
 * calls /api/mail/untrash and restores the exact pre-trash list.
 */

const FOLDERS = ['inbox', 'spam', 'trash', 'all'] as const;

/** provider tabs: 'all' is no filter, the rest narrow the list to one
 *  provider's accounts (engine ?provider=). */
const PROVIDERS = ['all', 'gmail', 'outlook', 'proton', 'yahoo'] as const;

/** a message as plain text for the copy button -- header lines, then the
 *  body. html-only bodies get their tags stripped (DOMParser, so entities
 *  decode too); a message with neither text nor html says so instead of
 *  copying blank. */
function htmlToPlainText(html: string): string {
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    return (doc.body?.textContent ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  } catch {
    return html.replace(/<[^>]+>/g, ' ');
  }
}

/** one address as "Name <email>" (or just the email when there is no
 *  name): a name alone never identifies a sender -- a name with no
 *  address is how the reader ends up not knowing who sent the mail.
 *  the list, the message cards and the copy text all format through
 *  this, so the address is visible everywhere a sender is. */
function formatAddress(p: { name: string | null; email: string } | undefined | null): string {
  if (!p) return '(no sender)';
  if (!p.email) return p.name || '(no sender)';
  return p.name ? `${p.name} <${p.email}>` : p.email;
}

function messageText(m: EngineMessage): string {
  const body = m.text ?? (m.html ? htmlToPlainText(m.html) : '(this message has no readable body)');
  const from = m.from.map(formatAddress).join(', ') || '(no sender)';
  const lines = [
    `Subject: ${m.subject || '(no subject)'}`,
    `From: ${from}`,
    `To: ${m.to}`,
    `Date: ${m.date ? new Date(m.date).toLocaleString() : ''}`,
  ];
  if (m.hasAttachment) lines.push('Attachments: (files are not copied)');
  return `${lines.join('\n')}\n\n${body}\n`;
}

/** how long the trash undo toast stays up -- gmail's default. one
 *  constant, so the window is a one-line change, not a hunt. */
const UNDO_WINDOW_MS = 5000;

/** every link in a rendered mail body opens in a NEW TAB: following a
 *  link in-place would throw the mailbox away, and a mail body's links
 *  are never app navigation. existing target/rel are forced, not merged
 *  -- a sender's target="_self" does not get a vote. */
function externalizeLinks(html: string): string {
  return html.replace(/<a(\s[^>]*)?>/gi, (tag) => {
    let out = /target\s*=/i.test(tag)
      ? tag.replace(/target\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, 'target="_blank"')
      : tag.replace(/<a/i, '<a target="_blank"');
    out = /rel\s*=/i.test(out)
      ? out.replace(/rel\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, 'rel="noopener noreferrer"')
      : out.replace(/<a/i, '<a rel="noopener noreferrer"');
    return out;
  });
}

/* -- small action icons (MailIcons.tsx has no archive/read/reply/
 *    unsubscribe glyphs, so these four live here, same 16px stroke
 *    style as the shared ones) ---------------------------------------- */

const iconProps = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  'aria-hidden': true,
} as const;

function ArchiveIcon(): ReactNode {
  return (
    <svg {...iconProps}>
      <path d="M3.5 4.5h17v4h-17z" strokeLinejoin="round" />
      <path d="M5.5 8.5v10h13v-10M9.5 12.5h5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ReadIcon({ unread }: { unread: boolean }): ReactNode {
  return (
    <svg {...iconProps}>
      <rect x="3" y="5.5" width="18" height="13" rx="2" />
      <path
        d={unread ? 'M3.5 7l8.5 6 8.5-6' : 'M3.5 15.5l8.5-5 8.5 5'}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ReplyIcon(): ReactNode {
  return (
    <svg {...iconProps}>
      <path d="M9 17.5l-6-6 6-6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 11.5h10a8 8 0 0 1 8 8v1" strokeLinecap="round" />
    </svg>
  );
}

function UnsubscribeIcon(): ReactNode {
  return (
    <svg {...iconProps}>
      <path d="M18 9.5a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10 19.5a2 2 0 0 0 4 0" strokeLinecap="round" />
      <path d="M4 4l16 16" strokeLinecap="round" />
    </svg>
  );
}

function ComposeIcon(): ReactNode {
  return (
    <svg {...iconProps}>
      <path d="M12 20h9" strokeLinecap="round" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" strokeLinejoin="round" />
    </svg>
  );
}

/* -- compose state ---------------------------------------------------- */

interface ComposeDraft {
  account: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  threadId?: string;
  inReplyToMessageId?: string;
  title: string;
}

function errText(e: unknown): string {
  if (e instanceof RequestError) return `${e.message} -- ${e.hint}`;
  return e instanceof Error ? e.message : String(e);
}

export default function MailsSection(): ReactNode {
  const [folder, setFolder] = useState<(typeof FOLDERS)[number]>('inbox');
  const [provider, setProvider] = useState<(typeof PROVIDERS)[number]>('all');
  const [accountFilter, setAccountFilter] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [data, setData] = useState<EngineMailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [open, setOpen] = useState<EngineThread | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [openError, setOpenError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<EngineAccount[]>([]);
  const [compose, setCompose] = useState<ComposeDraft | null>(null);
  const [sending, setSending] = useState(false);
  const [composeError, setComposeError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** unsubscribe in flight / done, by message id -- a done button
   *  stays disabled (the list was already left), an in-flight one
   *  cannot be double-clicked into a second unsubscribe mail. */
  const [unsubscribing, setUnsubscribing] = useState<Set<string>>(new Set());
  const [unsubscribed, setUnsubscribed] = useState<Set<string>>(new Set());
  /** gmail-style undo for trash: the toast holds the exact pre-trash
   *  list + open conversation, so undo restores them instantly while
   *  the engine untrashes behind it. */
  const [undoTrash, setUndoTrash] = useState<{
    account: string;
    ids: string[];
    before: EngineMailResponse | null;
    openBefore: EngineThread | null;
  } | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const load = useCallback(async (f: string, q: string, p: string, a: string) => {
    setLoading(true);
    setError(null);
    try {
      const body = await fetchMail({
        folder: f,
        limit: 100,
        q: q || undefined,
        provider: p,
        account: a || undefined,
      });
      setData(body);
      setCheckedAt(new Date().toISOString());
    } catch (e) {
      setData(null);
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  /** background refresh: the list used to freeze at load time, so a tab
   *  left open went EXPIRED even while the engine kept syncing every
   *  5 minutes. re-fetch silently (no spinner, no error toast -- a
   *  failed tick just leaves the badge to go stale honestly and the
   *  next tick retries). skipped while the tab is hidden, and skipped
   *  once the user has loaded more pages (a refresh would drop the
   *  extra pages back to page one). */
  const refresh = useCallback(async () => {
    if (document.hidden) return;
    if ((data?.stacks ?? []).length > 100) return;
    try {
      const body = await fetchMail({
        folder,
        limit: 100,
        q: query || undefined,
        provider,
        account: accountFilter || undefined,
      });
      setData(body);
      setCheckedAt(new Date().toISOString());
    } catch {
      // silent: the badge ages honestly, the next tick retries
    }
  }, [data, folder, query, provider, accountFilter]);

  const clearUndo = useCallback(() => {
    if (undoTimer.current) {
      clearTimeout(undoTimer.current);
      undoTimer.current = null;
    }
    setUndoTrash(null);
  }, []);

  /** the next page of stacks, appended (deduped -- a new arrival can
   *  shift the window between pages). failures ride the action toast,
   *  and nothing is appended on a failure. */
  const loadMore = useCallback(async () => {
    if (!data || loadingMore) return;
    setLoadingMore(true);
    try {
      const offset = (data.stacks ?? []).length;
      const body = await fetchMail({
        folder,
        limit: 100,
        offset,
        q: query || undefined,
        provider,
        account: accountFilter || undefined,
      });
      setData((prev) => {
        if (!prev) return body;
        const seen = new Set((prev.stacks ?? []).map((s) => `${s.account}:${s.thread}`));
        const extra = (body.stacks ?? []).filter((s) => !seen.has(`${s.account}:${s.thread}`));
        return { ...body, stacks: [...(prev.stacks ?? []), ...extra] };
      });
      setCheckedAt(new Date().toISOString());
    } catch (e) {
      setActionError(`load more failed -- nothing was changed. ${errText(e)}`);
    } finally {
      setLoadingMore(false);
    }
  }, [data, folder, query, provider, accountFilter, loadingMore]);

  useEffect(() => {
    // a folder switch invalidates the undo snapshot (it restores the
    // old folder's list), so the toast goes with the old folder.
    clearUndo();
    void load(folder, query, provider, accountFilter);
  }, [folder, query, provider, accountFilter, load, clearUndo]);

  useEffect(() => {
    const t = setInterval(() => void refresh(), 60_000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(
    () => () => {
      if (undoTimer.current) clearTimeout(undoTimer.current);
    },
    [],
  );

  // typing in the search box searches on a short pause; Enter (the
  // form submit) searches immediately.
  useEffect(() => {
    const t = setTimeout(() => setQuery(searchInput.trim()), 450);
    return () => clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    void (async () => {
      try {
        setAccounts(await fetchMailAccounts());
      } catch (e) {
        setActionError(`compose is unavailable: the account list did not load (${errText(e)})`);
      }
    })();
  }, []);

  /** the account dropdown narrows to the picked provider (all = every
   *  account), sorted alphabetically -- the same list compose uses. */
  const visibleAccounts = useMemo(
    () =>
      accounts
        .filter((a) => provider === 'all' || a.provider === provider)
        .map((a) => a.email)
        .sort((x, y) => x.localeCompare(y)),
    [accounts, provider],
  );

  /** a provider switch that would orphan the picked account clears it
   *  in the same render -- one load, never a stale account + new
   *  provider pair. */
  const pickProvider = (p: (typeof PROVIDERS)[number]) => {
    setProvider(p);
    if (accountFilter && p !== 'all') {
      const picked = accounts.find((a) => a.email === accountFilter);
      if (picked && picked.provider !== p) setAccountFilter('');
    }
  };

  /** copy one open message as plain text. the clipboard needs a secure
   *  context; when it is missing or the write fails, the red toast says
   *  so -- a copy that did not happen never looks done. */
  const copyMessage = async (m: EngineMessage) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('the clipboard is unavailable in this browser -- select the text by hand');
      }
      const text = messageText(m);
      await navigator.clipboard.writeText(text);
      setNotice(`copied "${m.subject || '(no subject)'}" as plain text (${text.length.toLocaleString()} chars).`);
    } catch (e) {
      setActionError(`copy failed -- nothing was copied. ${errText(e)}`);
    }
  };

  /** the unsubscribe button shows only where the engine can act:
   *  gmail accounts, or an account whose provider is unknown (the
   *  account list failed to load -- the engine then decides loudly).
   *  outlook, proton and yahoo have no List-Unsubscribe flow in this
   *  build, so the button never offers them a click that can only fail. */
  const canUnsubscribe = (m: EngineMessage) => {
    const prov = accounts.find((a) => a.email === m.account)?.provider;
    return prov === undefined || prov === 'gmail';
  };

  /** unsubscribe one message from its sender's list. the engine
   *  dispatcher tries the List-Unsubscribe one-click POST, a mailto,
   *  a body link, then a provider flow -- and answers 422 naming the
   *  sender and every step when nothing works. success names the
   *  sender and the method that landed; the loud error goes in the red
   *  toast. the mail stays put either way: unsubscribe is not a delete. */
  const unsubscribeMessage = async (m: EngineMessage) => {
    if (unsubscribing.has(m.id) || unsubscribed.has(m.id)) return;
    setUnsubscribing((prev) => new Set(prev).add(m.id));
    try {
      const body = await unsubscribeMail({ account: m.account, id: m.id });
      setUnsubscribed((prev) => new Set(prev).add(m.id));
      setNotice(
        `unsubscribed from ${body.sender ?? formatAddress(m.from[0])} via ${body.method ?? 'the sender'}${body.detail ? ` -- ${body.detail}` : ''}.`,
      );
    } catch (e) {
      setActionError(`unsubscribe failed -- the list was NOT left. ${errText(e)}`);
    } finally {
      setUnsubscribing((prev) => {
        const next = new Set(prev);
        next.delete(m.id);
        return next;
      });
    }
  };

  /** open a whole conversation (the gmail stack): every message of the
   *  thread, oldest first; the newest card starts expanded, the rest
   *  collapsed to one line each -- exactly gmail's reading shape. */
  const openStack = async (stack: EngineStack) => {
    setOpenError(null);
    setOpen(null);
    try {
      const body = await fetchMailThread(stack.account, stack.thread);
      if (body.ok === false) throw new Error('thread route answered ok:false');
      setOpen({
        ...body,
        messages: body.messages.map((m) => (m.html ? { ...m, html: externalizeLinks(m.html) } : m)),
      });
      const last = body.messages[body.messages.length - 1];
      setExpanded(new Set(last ? [last.id] : []));
    } catch (e) {
      setOpenError(errText(e));
    }
  };

  const toggleCard = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  /** apply `optimistic` to the local mirror instantly; on failure put
   *  the exact old state back and say so in the red toast. answers
   *  whether the write landed -- trash uses it to offer the undo. */
  const runAction = async (label: string, optimistic: () => void, write: () => Promise<unknown>): Promise<boolean> => {
    const snapshot = data;
    const openSnapshot = open;
    optimistic();
    try {
      await write();
      return true;
    } catch (e) {
      setData(snapshot);
      setOpen(openSnapshot);
      setActionError(`${label} failed -- nothing was changed. ${errText(e)}`);
      return false;
    }
  };

  /** show the undo toast for one trashed conversation. a second trash
   *  replaces the first toast (gmail does the same) -- the older undo
   *  is gone with it, the messages stay in trash, still recoverable
   *  from the trash folder. */
  const showUndo = (
    account: string,
    ids: string[],
    before: EngineMailResponse | null,
    openBefore: EngineThread | null,
  ) => {
    if (undoTimer.current) clearTimeout(undoTimer.current);
    setUndoTrash({ account, ids, before, openBefore });
    undoTimer.current = setTimeout(() => setUndoTrash(null), UNDO_WINDOW_MS);
  };

  /** undo a trash: restore the exact pre-trash list instantly, untrash
   *  on the engine, then reload once the engine's post-untrash sync
   *  has converged the mirror. on failure the reload shows the truth
   *  (still in trash) and the error toast says so. */
  const undoTrashNow = async () => {
    if (!undoTrash) return;
    const { account, ids, before, openBefore } = undoTrash;
    clearUndo();
    setData(before);
    setOpen(openBefore);
    try {
      await untrashMail({ account, ids });
      setTimeout(() => void load(folder, query, provider, accountFilter), 1500);
    } catch (e) {
      setActionError(`undo failed -- the messages are still in trash. ${errText(e)}`);
      void load(folder, query, provider, accountFilter);
    }
  };

  const patchStack = (account: string, thread: string, fn: (s: EngineStack) => EngineStack) => {
    setData((d) =>
      d ? { ...d, stacks: (d.stacks ?? []).map((s) => (s.account === account && s.thread === thread ? fn(s) : s)) } : d,
    );
  };

  const dropStack = (account: string, thread: string) => {
    setData((d) =>
      d
        ? {
            ...d,
            stacks: (d.stacks ?? []).filter((s) => !(s.account === account && s.thread === thread)),
            stackTotal: Math.max(0, (d.stackTotal ?? 0) - 1),
          }
        : d,
    );
    setOpen((o) => (o && o.account === account && o.thread === thread ? null : o));
  };

  /** list actions hit the WHOLE stack, like gmail: starring a
   *  conversation stars every message in it. */
  const actOnStack = (stack: EngineStack, kind: 'star' | 'read' | 'archive' | 'trash') => {
    const { account, thread, ids } = stack;
    if (kind === 'star') {
      void runAction(
        stack.starred ? 'unstar' : 'star',
        () => patchStack(account, thread, (s) => ({ ...s, starred: !stack.starred })),
        () =>
          modifyMail({
            account,
            ids,
            ...(stack.starred ? { removeLabelIds: ['STARRED'] } : { addLabelIds: ['STARRED'] }),
          }),
      );
    } else if (kind === 'read') {
      void runAction(
        stack.unread ? 'mark read' : 'mark unread',
        () => patchStack(account, thread, (s) => ({ ...s, unread: !stack.unread })),
        () =>
          modifyMail({
            account,
            ids,
            ...(stack.unread ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] }),
          }),
      );
    } else if (kind === 'archive') {
      void runAction(
        'archive',
        () => {
          if (folder === 'inbox') dropStack(account, thread);
        },
        () => modifyMail({ account, ids, removeLabelIds: ['INBOX'] }),
      );
    } else {
      const before = data;
      const openBefore = open;
      // the trash answer carries the id map for ids graph re-issued on
      // the move -- the undo must untrash by the CURRENT ids, or it
      // 404s on the stale ones.
      let idMap: Record<string, string> = {};
      void runAction('trash', () => dropStack(account, thread), async () => {
        const body = await trashMail({ account, ids });
        if (body.idMap) idMap = body.idMap;
      }).then((ok) => {
        if (ok) showUndo(account, ids.map((id) => idMap[id] ?? id), before, openBefore);
      });
    }
  };

  /** the reading pane acts on the whole open conversation -- every
   *  message's labels move together, and the list stack follows. */
  const actOnOpen = (kind: 'star' | 'read' | 'archive' | 'trash') => {
    if (!open) return;
    const conv = open;
    const ids = conv.messages.map((m) => m.id);
    const starred = conv.messages.some((m) => m.labels.includes('STARRED'));
    const unread = conv.messages.some((m) => m.labels.includes('UNREAD'));
    const applyLabels = (add: string[], remove: string[]) =>
      setOpen((o) =>
        o
          ? {
              ...o,
              messages: o.messages.map((m) => ({
                ...m,
                labels: [...m.labels.filter((l) => !remove.includes(l)), ...add.filter((l) => !m.labels.includes(l))],
              })),
            }
          : o,
      );
    if (kind === 'star') {
      void runAction(
        starred ? 'unstar' : 'star',
        () => {
          applyLabels(starred ? [] : ['STARRED'], starred ? ['STARRED'] : []);
          patchStack(conv.account, conv.thread, (s) => ({ ...s, starred: !starred }));
        },
        () =>
          modifyMail({
            account: conv.account,
            ids,
            ...(starred ? { removeLabelIds: ['STARRED'] } : { addLabelIds: ['STARRED'] }),
          }),
      );
    } else if (kind === 'read') {
      void runAction(
        unread ? 'mark read' : 'mark unread',
        () => {
          applyLabels(unread ? [] : ['UNREAD'], unread ? ['UNREAD'] : []);
          patchStack(conv.account, conv.thread, (s) => ({ ...s, unread: !unread }));
        },
        () =>
          modifyMail({
            account: conv.account,
            ids,
            ...(unread ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] }),
          }),
      );
    } else if (kind === 'archive') {
      void runAction(
        'archive',
        () => {
          applyLabels([], ['INBOX']);
          if (folder === 'inbox') dropStack(conv.account, conv.thread);
        },
        () => modifyMail({ account: conv.account, ids, removeLabelIds: ['INBOX'] }),
      );
    } else {
      const before = data;
      const openBefore = open;
      // the trash answer carries the id map for ids graph re-issued on
      // the move -- the undo must untrash by the CURRENT ids, or it
      // 404s on the stale ones.
      let idMap: Record<string, string> = {};
      void runAction('trash', () => dropStack(conv.account, conv.thread), async () => {
        const body = await trashMail({ account: conv.account, ids });
        if (body.idMap) idMap = body.idMap;
      }).then((ok) => {
        if (ok) showUndo(conv.account, ids.map((id) => idMap[id] ?? id), before, openBefore);
      });
    }
  };

  const openCompose = () => {
    setComposeError(null);
    setCompose({
      account: open?.account ?? accounts[0]?.email ?? '',
      to: '',
      cc: '',
      subject: '',
      body: '',
      title: 'new message',
    });
  };

  const openReply = () => {
    if (!open) return;
    const latest = open.messages[open.messages.length - 1];
    if (!latest) return;
    const subject = open.subject ?? latest.subject ?? '';
    setComposeError(null);
    setCompose({
      account: open.account,
      to: latest.from[0]?.email ?? '',
      cc: '',
      subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
      body: '',
      threadId: open.thread,
      inReplyToMessageId: latest.id,
      title: 'reply',
    });
  };

  const sendCompose = async () => {
    if (!compose) return;
    setSending(true);
    setComposeError(null);
    try {
      const body = await sendMail({
        account: compose.account,
        to: compose.to,
        ...(compose.cc ? { cc: compose.cc } : {}),
        subject: compose.subject,
        body: compose.body,
        ...(compose.threadId ? { threadId: compose.threadId } : {}),
        ...(compose.inReplyToMessageId ? { inReplyToMessageId: compose.inReplyToMessageId } : {}),
      });
      setNotice(`sent from ${compose.account}${body.id ? ` -- id ${body.id}` : ''}. the mirror picks it up on the account's next sync.`);
      setCompose(null);
      void load(folder, query, provider, accountFilter);
    } catch (e) {
      setComposeError(errText(e));
    } finally {
      setSending(false);
    }
  };

  /** the header's provider split, from the same account list the
   *  compose picker uses -- same table the engine counts, so the
   *  parts always sum to the total beside them. */
  const breakdown = formatAccountBreakdown(accountProviderBreakdown(accounts));

  /** what the active provider/account filters narrow the list to, for
   *  the header and the empty state -- empty when nothing is filtered. */
  const filterNote = [provider !== 'all' ? `${provider} only` : '', accountFilter].filter(Boolean).join(' -- ');
  const searchScope = accountFilter || (provider !== 'all' ? `${provider} accounts` : 'all accounts');

  return (
    <div className="mails">
      <div className="mails-head">
        <div>
          <h1 className="mails-title">Mails</h1>
          <p className="mails-sub">
            {query
              ? data
                ? `${(data.stacks ?? []).length}${data.stackTotal && data.stackTotal > (data.stacks ?? []).length ? ` of ${data.stackTotal}` : ''} conversations matching "${query}" -- ${searchScope} -- spam + trash not searched`
                : `searching the mirror for "${query}"...`
              : data
                ? `${(data.stacks ?? []).length}${data.stackTotal && data.stackTotal > (data.stacks ?? []).length ? ` of ${data.stackTotal}` : ''} conversations -- ${data.accounts} accounts${breakdown} -- served from the mirror${filterNote ? ` -- ${filterNote}` : ''}`
                : 'unified inbox'}
          </p>
          <LastUpdatedBadge checkedAt={checkedAt} loading={loading} />
        </div>
        <form
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            setQuery(searchInput.trim());
          }}
          className="mails-search"
        >
          <SearchIcon />
          <input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="search mail -- subject, sender, text"
            aria-label="search mail"
            className="mails-search-input"
          />
          {searchInput && (
            <button
              type="button"
              aria-label="clear search"
              onClick={() => {
                setSearchInput('');
                setQuery('');
              }}
              className="mails-search-clear"
            >
              ✕
            </button>
          )}
        </form>
        <div className="mails-head-actions">
          <button type="button" onClick={openCompose} className="mails-compose">
            <ComposeIcon />
            compose
          </button>
          <div
            className={cx('mails-tabs', query && 'is-disabled')}
            role="tablist"
            aria-label="folder"
            aria-disabled={query ? true : undefined}
            title={query ? 'folder tabs pause while searching -- search covers every folder' : undefined}
          >
            {FOLDERS.map((f) => (
              <button
                key={f}
                type="button"
                role="tab"
                aria-selected={folder === f}
                onClick={() => setFolder(f)}
                className={cx('mails-tab', folder === f && 'is-active')}
              >
                {f}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* provider tabs + account filter, above the list. unlike the
          folder tabs, these stay live while searching -- the engine
          keeps provider/account filters in search mode (it only drops
          the folder label). */}
      <div className="mails-filters">
        <div className="mails-tabs" role="tablist" aria-label="provider" title="provider tabs stay live while searching -- search respects the provider and account filters">
          {PROVIDERS.map((p) => (
            <button
              key={p}
              type="button"
              role="tab"
              aria-selected={provider === p}
              onClick={() => pickProvider(p)}
              className={cx('mails-tab', provider === p && 'is-active')}
            >
              {p}
            </button>
          ))}
        </div>
        <label className="mails-account">
          <span className="mails-account-label">account</span>
          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            aria-label="filter by account"
            className="mails-account-select"
          >
            <option value="">all accounts</option>
            {visibleAccounts.map((email) => (
              <option key={email} value={email}>
                {email}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error && <Notice title="the inbox did not load" body={error} />}
      {notice && (
        <div className="mails-notice">
          <p>{notice}</p>
          <button type="button" onClick={() => setNotice(null)} aria-label="dismiss">
            ×
          </button>
        </div>
      )}
      {data && data.failures.length > 0 && (
        <Notice
          kind="warn"
          title={`${data.failures.length} account(s) failing to sync`}
          body={data.failures.map((f) => `${f.account}: ${shortError(f.error)}`).join(' | ')}
        />
      )}

      <div className="mails-grid">
        <section className={cx('mails-list', (open || openError) && 'is-hidden-mobile')} aria-label="messages">
          {loading ? (
            <p className="mails-empty">
              <SpinIcon /> loading the mirror...
            </p>
          ) : data && (data.stacks ?? []).length === 0 ? (
            <p className="mails-empty">
              {query
                ? `no conversations match "${query}" in the mirror. search covers subject, sender, recipients, snippet, and the bodies of messages already opened.`
                : `nothing in ${folder}${filterNote ? ` (${filterNote})` : ''}. that is a real empty folder, not a load failure -- failures print above, in red.`}
            </p>
          ) : (
            <ul className="mails-stacks">
              {(data?.stacks ?? []).map((stack) => {
                const unread = stack.unread;
                const starred = stack.starred;
                const names = stack.participants.map(formatAddress).join(', ') || '(no sender)';
                return (
                  <li key={`${stack.account}:${stack.thread}`} className="mails-stack">
                    <div className="mails-stack-row">
                      <button type="button" onClick={() => void openStack(stack)} className="mails-stack-main">
                        <span className="mails-stack-top">
                          <span className={cx('mails-stack-names', unread && 'is-unread')}>
                            {names}
                            {stack.count > 1 && <span className="mails-stack-count">{stack.count}</span>}
                          </span>
                          <span className="mails-stack-date">{stack.date ? new Date(stack.date).toLocaleString() : ''}</span>
                        </span>
                        <span className={cx('mails-stack-subject', !unread && 'is-dim')}>
                          {stack.subject || '(no subject)'} {stack.hasAttachment ? <ClipIcon /> : null}
                        </span>
                        <span className="mails-stack-snippet">
                          {stack.account} -- {stack.snippet}
                        </span>
                      </button>
                      <div className="mails-stack-actions" aria-label="conversation actions">
                        <button
                          type="button"
                          onClick={() => actOnStack(stack, 'star')}
                          className={cx('mails-icon-btn', starred && 'is-starred')}
                          title={starred ? 'unstar' : 'star'}
                          aria-label={starred ? 'unstar' : 'star'}
                        >
                          <StarIcon filled={starred} />
                        </button>
                        <button
                          type="button"
                          onClick={() => actOnStack(stack, 'read')}
                          className="mails-icon-btn"
                          title={unread ? 'mark read' : 'mark unread'}
                          aria-label={unread ? 'mark read' : 'mark unread'}
                        >
                          <ReadIcon unread={unread} />
                        </button>
                        <button
                          type="button"
                          onClick={() => actOnStack(stack, 'archive')}
                          className="mails-icon-btn"
                          title="archive (remove from inbox)"
                          aria-label="archive"
                        >
                          <ArchiveIcon />
                        </button>
                        <button
                          type="button"
                          onClick={() => actOnStack(stack, 'trash')}
                          className="mails-icon-btn"
                          title="move to trash"
                          aria-label="move to trash"
                        >
                          <TrashIcon />
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {data?.hasMore && (
            <div className="mails-more">
              <button type="button" onClick={() => void loadMore()} disabled={loadingMore} className="mails-more-btn">
                {loadingMore ? 'loading...' : 'load more conversations'}
              </button>
            </div>
          )}
        </section>

        <section className={cx('mails-reader', !(open || openError) && 'is-hidden-mobile')} aria-label="reading pane">
          {openError && <Notice title="that conversation did not open" body={openError} />}
          {!open && !openError && (
            <p className="mails-empty">pick a conversation. bodies come from the mirror cache; a first open fetches it once, every later open is free.</p>
          )}
          {open && (
            <article className="mails-article">
              <button type="button" onClick={() => setOpen(null)} className="mails-back" aria-label="back to conversations">
                &larr; all conversations
              </button>
              <div className="mails-article-head">
                <h2 className="mails-article-subject">{open.subject || '(no subject)'}</h2>
                <div className="mails-article-actions" aria-label="conversation actions">
                  <button type="button" onClick={openReply} className="mails-icon-btn is-visible" title="reply" aria-label="reply">
                    <ReplyIcon />
                  </button>
                  <button
                    type="button"
                    onClick={() => actOnOpen('star')}
                    className={cx('mails-icon-btn is-visible', open.messages.some((m) => m.labels.includes('STARRED')) && 'is-starred')}
                    title={open.messages.some((m) => m.labels.includes('STARRED')) ? 'unstar' : 'star'}
                    aria-label={open.messages.some((m) => m.labels.includes('STARRED')) ? 'unstar' : 'star'}
                  >
                    <StarIcon filled={open.messages.some((m) => m.labels.includes('STARRED'))} />
                  </button>
                  <button
                    type="button"
                    onClick={() => actOnOpen('read')}
                    className="mails-icon-btn is-visible"
                    title={open.messages.some((m) => m.labels.includes('UNREAD')) ? 'mark read' : 'mark unread'}
                    aria-label={open.messages.some((m) => m.labels.includes('UNREAD')) ? 'mark read' : 'mark unread'}
                  >
                    <ReadIcon unread={open.messages.some((m) => m.labels.includes('UNREAD'))} />
                  </button>
                  <button type="button" onClick={() => actOnOpen('archive')} className="mails-icon-btn is-visible" title="archive (remove from inbox)" aria-label="archive">
                    <ArchiveIcon />
                  </button>
                  <button type="button" onClick={() => actOnOpen('trash')} className="mails-icon-btn is-visible" title="move to trash" aria-label="move to trash">
                    <TrashIcon />
                  </button>
                </div>
              </div>
              <p className="mails-article-meta">
                {open.count} message{open.count === 1 ? '' : 's'} -- {open.account}
              </p>

              {/* the stack: one card per message, oldest at the top. a
                  collapsed card is one line (avatar, name, date, snippet);
                  the newest starts open. click a card to fold/unfold it. */}
              <div className="mails-cards">
                {open.messages.map((m) => {
                  const isOpen = expanded.has(m.id);
                  const sender = formatAddress(m.from[0]);
                  const initial = (sender.trim()[0] ?? '?').toUpperCase();
                  if (!isOpen) {
                    return (
                      <button key={m.id} type="button" onClick={() => toggleCard(m.id)} className="mails-card-collapsed" aria-expanded={false}>
                        <span className="mails-avatar">{initial}</span>
                        <span className={cx('mails-card-sender', m.labels.includes('UNREAD') && 'is-unread')}>{sender}</span>
                        <span className="mails-card-snippet">{m.snippet}</span>
                        <span className="mails-card-date">{m.date ? new Date(m.date).toLocaleString() : ''}</span>
                      </button>
                    );
                  }
                  return (
                    <div key={m.id} className="mails-card">
                      <button type="button" onClick={() => toggleCard(m.id)} className="mails-card-head" aria-expanded={true}>
                        <span className="mails-avatar">{initial}</span>
                        <span className={cx('mails-card-sender', m.labels.includes('UNREAD') && 'is-unread')}>{sender}</span>
                        <span className="mails-card-date">{m.date ? new Date(m.date).toLocaleString() : ''}</span>
                      </button>
                      <div className="mails-card-sub">
                        <p className="mails-card-to">
                          to {m.to} -- {m.account}
                        </p>
                        <div className="mails-card-tools">
                          {canUnsubscribe(m) && (
                            <button
                              type="button"
                              onClick={() => void unsubscribeMessage(m)}
                              disabled={unsubscribing.has(m.id) || unsubscribed.has(m.id)}
                              className="mails-icon-btn is-visible"
                              title={
                                unsubscribing.has(m.id)
                                  ? 'unsubscribing...'
                                  : unsubscribed.has(m.id)
                                    ? 'already unsubscribed from this sender'
                                    : 'unsubscribe from this sender'
                              }
                              aria-label={`unsubscribe from ${sender}`}
                            >
                              <UnsubscribeIcon />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void copyMessage(m)}
                            className="mails-icon-btn is-visible"
                            title="copy this message as plain text"
                            aria-label={`copy message from ${sender}`}
                          >
                            <CopyIcon />
                          </button>
                        </div>
                      </div>
                      <div className="mails-card-body">
                        {m.html ? (
                          <div className="mails-html" dangerouslySetInnerHTML={{ __html: m.html }} />
                        ) : (
                          <pre className="mails-text">{m.text ?? '(this message has no readable body)'}</pre>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </article>
          )}
        </section>
      </div>

      {compose && (
        <div className="mails-modal-backdrop" role="dialog" aria-modal="true" aria-label={compose.title}>
          <div className="mails-modal">
            <div className="mails-modal-head">
              <h2>{compose.title}</h2>
              <button type="button" onClick={() => setCompose(null)} className="mails-modal-close" aria-label="close compose">
                ×
              </button>
            </div>
            <div className="mails-modal-fields">
              <label className="mails-field">
                <span>from account</span>
                <select
                  value={compose.account}
                  onChange={(e) => setCompose({ ...compose, account: e.target.value })}
                  className="mails-input"
                >
                  {accounts.length === 0 && <option value="">no enrolled accounts</option>}
                  {accounts.map((a) => (
                    <option key={a.email} value={a.email}>
                      {a.email}
                    </option>
                  ))}
                </select>
              </label>
              <label className="mails-field">
                <span>to</span>
                <input
                  value={compose.to}
                  onChange={(e) => setCompose({ ...compose, to: e.target.value })}
                  className="mails-input"
                  placeholder="someone@example.com"
                />
              </label>
              <label className="mails-field">
                <span>cc (optional)</span>
                <input
                  value={compose.cc}
                  onChange={(e) => setCompose({ ...compose, cc: e.target.value })}
                  className="mails-input"
                />
              </label>
              <label className="mails-field">
                <span>subject</span>
                <input
                  value={compose.subject}
                  onChange={(e) => setCompose({ ...compose, subject: e.target.value })}
                  className="mails-input"
                />
              </label>
              <label className="mails-field">
                <span>body</span>
                <textarea
                  value={compose.body}
                  onChange={(e) => setCompose({ ...compose, body: e.target.value })}
                  rows={8}
                  className="mails-input"
                />
              </label>
            </div>
            {composeError && <Notice title="the send failed -- the draft is untouched" body={composeError} />}
            <div className="mails-modal-foot">
              <button type="button" onClick={() => setCompose(null)} className="mails-btn-ghost">
                discard
              </button>
              <button
                type="button"
                onClick={() => void sendCompose()}
                disabled={sending || !compose.account || !compose.to.trim()}
                className="mails-btn-primary"
              >
                {sending ? 'sending...' : 'send'}
              </button>
            </div>
          </div>
        </div>
      )}

      {actionError && (
        <div className="mails-toast-error" role="alert">
          <Notice title="a mail action failed" body={actionError} />
          <button type="button" onClick={() => setActionError(null)} className="mails-toast-dismiss" aria-label="dismiss error">
            ×
          </button>
        </div>
      )}

      {undoTrash && (
        <div className="mails-toast-undo" role="status">
          <p>moved to trash</p>
          <button type="button" onClick={() => void undoTrashNow()} className="mails-btn-primary">
            undo
          </button>
          <button type="button" onClick={clearUndo} className="mails-toast-dismiss" aria-label="dismiss">
            ×
          </button>
        </div>
      )}
    </div>
  );
}
