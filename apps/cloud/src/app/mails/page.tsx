'use client';

/**
 * The unified inbox: every enrolled account, one date-interleaved list,
 * read from the shell's own /api/engine proxy routes. the engine serves
 * these rows from its postgres mirror, so this page spends zero gmail
 * quota no matter how often it reloads.
 *
 * management rides the same proxy: compose/reply go to /api/engine/send,
 * archive/star/read to /api/engine/modify, trash to /api/engine/trash --
 * all gmail.modify writes on the engine. the UI applies them
 * optimistically and REVERTS + prints the engine's error in a red toast
 * when a write fails: an action that did not happen never looks done.
 * trash offers a gmail-style undo toast for a few seconds: undo calls
 * /api/engine/untrash and restores the exact pre-trash list.
 */

import { AnimatePresence, motion } from 'motion/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorPanel } from '@/components/ErrorPanel';
import { accountProviderBreakdown, formatAccountBreakdown, type EngineAccount, type EngineMailResponse, type EngineMessage, type EngineStack, type EngineThread } from '@/lib/mail';
import { shortError } from '@/lib/engine';

const FOLDERS = ['inbox', 'spam', 'trash', 'all'] as const;

/** provider tabs: 'all' is no filter, the rest narrow the list to one
 *  provider's accounts (engine ?provider=). */
const PROVIDERS = ['all', 'gmail', 'outlook', 'proton', 'yahoo'] as const;

/** a message as plain text for the copy button -- the local inbox's
 *  mailText shape: header lines, then the body. html-only bodies get
 *  their tags stripped (DOMParser, so entities decode too); a message
 *  with neither text nor html says so instead of copying blank. */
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

/* -- animated action icons (house rule: every icon gets motion) ------- */

const iconProps = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  'aria-hidden': true,
} as const;

function ComposeIcon() {
  return (
    <motion.svg {...iconProps} whileHover={{ rotate: -8, scale: 1.15 }} transition={{ type: 'spring', stiffness: 320, damping: 16 }}>
      <path d="M12 20h9" strokeLinecap="round" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" strokeLinejoin="round" />
    </motion.svg>
  );
}

function StarIcon({ filled }: { filled: boolean }) {
  return (
    <motion.svg
      {...iconProps}
      fill={filled ? 'currentColor' : 'none'}
      whileHover={{ rotate: 18, scale: 1.2 }}
      whileTap={{ scale: 1.45 }}
      transition={{ type: 'spring', stiffness: 340, damping: 15 }}
    >
      <path d="M12 3.6l2.5 5.2 5.7.7-4.2 3.9 1.1 5.6L12 16.3l-5.1 2.7L8 13.4 3.8 9.5l5.7-.7Z" strokeLinejoin="round" />
    </motion.svg>
  );
}

function ArchiveIcon() {
  return (
    <motion.svg {...iconProps} whileHover={{ y: 2 }} transition={{ type: 'spring', stiffness: 300, damping: 16 }}>
      <path d="M3.5 4.5h17v4h-17z" strokeLinejoin="round" />
      <path d="M5.5 8.5v10h13v-10M9.5 12.5h5" strokeLinecap="round" strokeLinejoin="round" />
    </motion.svg>
  );
}

function TrashIcon() {
  return (
    <motion.svg {...iconProps} whileHover={{ rotate: -7, scale: 1.12 }} transition={{ type: 'spring', stiffness: 300, damping: 15 }}>
      <path d="M4 6.5h16M9.5 6V4h5v2M6.5 6.5l1 13h9l1-13" strokeLinecap="round" strokeLinejoin="round" />
    </motion.svg>
  );
}

function ReadIcon({ unread }: { unread: boolean }) {
  return (
    <motion.svg {...iconProps} whileHover={{ y: -2 }} transition={{ type: 'spring', stiffness: 300, damping: 16 }}>
      <rect x="3" y="5.5" width="18" height="13" rx="2" />
      <motion.path
        d={unread ? 'M3.5 7l8.5 6 8.5-6' : 'M3.5 15.5l8.5-5 8.5 5'}
        strokeLinecap="round"
        strokeLinejoin="round"
        animate={{ pathLength: [0.3, 1] }}
        transition={{ duration: 0.45 }}
      />
    </motion.svg>
  );
}

function ReplyIcon() {
  return (
    <motion.svg {...iconProps} whileHover={{ x: -2, scale: 1.12 }} transition={{ type: 'spring', stiffness: 300, damping: 16 }}>
      <path d="M9 17.5l-6-6 6-6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 11.5h10a8 8 0 0 1 8 8v1" strokeLinecap="round" />
    </motion.svg>
  );
}

function CopyIcon() {
  return (
    <motion.svg {...iconProps} whileHover={{ scale: 1.15 }} transition={{ type: 'spring', stiffness: 320, damping: 16 }}>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" strokeLinecap="round" />
    </motion.svg>
  );
}

function UnsubscribeIcon() {
  return (
    <motion.svg {...iconProps} whileHover={{ rotate: -7, scale: 1.12 }} transition={{ type: 'spring', stiffness: 300, damping: 15 }}>
      <path d="M18 9.5a6 6 0 1 0-12 0c0 5-2 6-2 6h16s-2-1-2-6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10 19.5a2 2 0 0 0 4 0" strokeLinecap="round" />
      <path d="M4 4l16 16" strokeLinecap="round" />
    </motion.svg>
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

export default function MailsPage() {
  const [folder, setFolder] = useState<(typeof FOLDERS)[number]>('inbox');
  const [provider, setProvider] = useState<(typeof PROVIDERS)[number]>('all');
  const [accountFilter, setAccountFilter] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [data, setData] = useState<EngineMailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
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

  const load = useCallback(async (f: string, q: string, p: string, a: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/engine/mail?folder=${encodeURIComponent(f)}&limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}${p !== 'all' ? `&provider=${encodeURIComponent(p)}` : ''}${a ? `&account=${encodeURIComponent(a)}` : ''}`,
      );
      const body = (await res.json()) as EngineMailResponse & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `mail route answered ${res.status}`);
      setData(body);
    } catch (e) {
      setData(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const clearUndo = useCallback(() => {
    if (undoTimer.current) {
      clearTimeout(undoTimer.current);
      undoTimer.current = null;
    }
    setUndoTrash(null);
  }, []);

  const [loadingMore, setLoadingMore] = useState(false);

  /** the next page of stacks, appended (deduped -- a new arrival can
   *  shift the window between pages). failures ride the action toast,
   *  and nothing is appended on a failure. */
  const loadMore = useCallback(async () => {
    if (!data || loadingMore) return;
    setLoadingMore(true);
    try {
      const offset = (data.stacks ?? []).length;
      const res = await fetch(
        `/api/engine/mail?folder=${encodeURIComponent(folder)}&limit=100&offset=${offset}${query ? `&q=${encodeURIComponent(query)}` : ''}${provider !== 'all' ? `&provider=${encodeURIComponent(provider)}` : ''}${accountFilter ? `&account=${encodeURIComponent(accountFilter)}` : ''}`,
      );
      const body = (await res.json()) as EngineMailResponse & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `mail route answered ${res.status}`);
      setData((prev) => {
        if (!prev) return body;
        const seen = new Set((prev.stacks ?? []).map((s) => `${s.account}:${s.thread}`));
        const extra = (body.stacks ?? []).filter((s) => !seen.has(`${s.account}:${s.thread}`));
        return { ...body, stacks: [...(prev.stacks ?? []), ...extra] };
      });
    } catch (e) {
      setActionError(`load more failed -- nothing was changed. ${e instanceof Error ? e.message : String(e)}`);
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
        const res = await fetch('/api/engine/accounts');
        const body = (await res.json()) as { accounts?: EngineAccount[]; error?: string };
        if (!res.ok) throw new Error(body.error ?? `accounts route answered ${res.status}`);
        setAccounts(body.accounts ?? []);
      } catch (e) {
        setActionError(`compose is unavailable: the account list did not load (${e instanceof Error ? e.message : String(e)})`);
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
      setActionError(`copy failed -- nothing was copied. ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** the unsubscribe button shows only where the engine can act:
   *  gmail accounts, or an account whose provider is unknown (the
   *  account list failed to load -- the engine then decides loudly).
   *  outlook, proton and yahoo have no List-Unsubscribe flow in this
   *  build, so the button never offers them a click that can only fail. */
  const canUnsubscribe = (m: EngineMessage) => {
    const provider = accounts.find((a) => a.email === m.account)?.provider;
    return provider === undefined || provider === 'gmail';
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
      const body = await postWrite('/api/engine/unsubscribe', { account: m.account, id: m.id });
      setUnsubscribed((prev) => new Set(prev).add(m.id));
      setNotice(
        `unsubscribed from ${body.sender ?? formatAddress(m.from[0])} via ${body.method ?? 'the sender'}${body.detail ? ` -- ${body.detail}` : ''}.`,
      );
    } catch (e) {
      setActionError(`unsubscribe failed -- the list was NOT left. ${e instanceof Error ? e.message : String(e)}`);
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
      const res = await fetch(
        `/api/engine/thread?account=${encodeURIComponent(stack.account)}&thread=${encodeURIComponent(stack.thread)}`,
      );
      const body = (await res.json()) as EngineThread & { error?: string };
      if (!res.ok || body.ok === false) throw new Error(body.error ?? `thread route answered ${res.status}`);
      setOpen({
        ...body,
        messages: body.messages.map((m) => (m.html ? { ...m, html: externalizeLinks(m.html) } : m)),
      });
      const last = body.messages[body.messages.length - 1];
      setExpanded(new Set(last ? [last.id] : []));
    } catch (e) {
      setOpenError(e instanceof Error ? e.message : String(e));
    }
  };

  const toggleCard = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  /** one write through the shell proxy, answering the engine's parsed
   *  body: callers that need nothing from it ignore the return, trash
   *  reads `idMap` off it (graph re-ids a message on move -- the undo
   *  must untrash by the new ids), unsubscribe reads `sender`,
   *  `method` and `detail` off it for the success notice. throws with
   *  the engine's (and behind it gmail's) error text when the write
   *  did not happen. */
  const postWrite = async (
    path: string,
    payload: unknown,
  ): Promise<{ ok?: boolean; error?: string; idMap?: Record<string, string>; sender?: string; method?: string; detail?: string }> => {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      idMap?: Record<string, string>;
      sender?: string;
      method?: string;
      detail?: string;
    };
    if (!res.ok || body.ok === false) throw new Error(body.error ?? `${path} answered ${res.status}`);
    return body;
  };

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
      setActionError(`${label} failed -- nothing was changed. ${e instanceof Error ? e.message : String(e)}`);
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
      await postWrite('/api/engine/untrash', { account, ids });
      setTimeout(() => void load(folder, query, provider, accountFilter), 1500);
    } catch (e) {
      setActionError(`undo failed -- the messages are still in trash. ${e instanceof Error ? e.message : String(e)}`);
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
          postWrite('/api/engine/modify', {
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
          postWrite('/api/engine/modify', {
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
        () => postWrite('/api/engine/modify', { account, ids, removeLabelIds: ['INBOX'] }),
      );
    } else {
      const before = data;
      const openBefore = open;
      // the trash answer carries the id map for ids graph re-issued on
      // the move -- the undo must untrash by the CURRENT ids, or it
      // 404s on the stale ones.
      let idMap: Record<string, string> = {};
      void runAction('trash', () => dropStack(account, thread), async () => {
        const body = await postWrite('/api/engine/trash', { account, ids });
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
          postWrite('/api/engine/modify', {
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
          postWrite('/api/engine/modify', {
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
        () => postWrite('/api/engine/modify', { account: conv.account, ids, removeLabelIds: ['INBOX'] }),
      );
    } else {
      const before = data;
      const openBefore = open;
      // the trash answer carries the id map for ids graph re-issued on
      // the move -- the undo must untrash by the CURRENT ids, or it
      // 404s on the stale ones.
      let idMap: Record<string, string> = {};
      void runAction('trash', () => dropStack(conv.account, conv.thread), async () => {
        const body = await postWrite('/api/engine/trash', { account: conv.account, ids });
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
      const res = await fetch('/api/engine/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          account: compose.account,
          to: compose.to,
          ...(compose.cc ? { cc: compose.cc } : {}),
          subject: compose.subject,
          body: compose.body,
          ...(compose.threadId ? { threadId: compose.threadId } : {}),
          ...(compose.inReplyToMessageId ? { inReplyToMessageId: compose.inReplyToMessageId } : {}),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; id?: string; error?: string };
      if (!res.ok || body.ok === false) throw new Error(body.error ?? `send route answered ${res.status}`);
      setNotice(`sent from ${compose.account}${body.id ? ` -- id ${body.id}` : ''}. the mirror picks it up on the account's next sync.`);
      setCompose(null);
      void load(folder, query, provider, accountFilter);
    } catch (e) {
      setComposeError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const actionButton =
    'rounded-lg p-1.5 text-[var(--color-ink-dim)] opacity-0 transition-opacity hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)] focus:opacity-100 group-hover:opacity-100';

  /** the header's provider split, from the same account list the
   *  compose picker uses -- same table the engine counts, so the
   *  parts always sum to the total beside them. */
  const breakdown = formatAccountBreakdown(accountProviderBreakdown(accounts));

  /** what the active provider/account filters narrow the list to, for
   *  the header and the empty state -- empty when nothing is filtered. */
  const filterNote = [provider !== 'all' ? `${provider} only` : '', accountFilter].filter(Boolean).join(' -- ');
  const searchScope = accountFilter || (provider !== 'all' ? `${provider} accounts` : 'all accounts');

  return (
    <div className="flex h-full flex-col gap-5">
      <div className="flex shrink-0 flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Mails</h1>
          <p className="mono mt-1 text-xs text-[var(--color-ink-dim)]">
            {query
              ? data
                ? `${(data.stacks ?? []).length}${data.stackTotal && data.stackTotal > (data.stacks ?? []).length ? ` of ${data.stackTotal}` : ''} conversations matching "${query}" -- ${searchScope} -- spam + trash not searched`
                : `searching the mirror for "${query}"...`
              : data
                ? `${(data.stacks ?? []).length}${data.stackTotal && data.stackTotal > (data.stacks ?? []).length ? ` of ${data.stackTotal}` : ''} conversations -- ${data.accounts} accounts${breakdown} -- served from the mirror${filterNote ? ` -- ${filterNote}` : ''}`
                : 'unified inbox'}
          </p>
        </div>
        <form
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            setQuery(searchInput.trim());
          }}
          className="order-3 w-full min-w-0 sm:order-none sm:w-auto sm:min-w-56 sm:flex-1 sm:max-w-md"
        >
          <div className="relative min-w-0">
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="search mail -- subject, sender, text"
              aria-label="search mail"
              className="w-full rounded-full border border-[var(--color-line)] bg-[var(--color-panel)] py-2 pl-4 pr-9 text-sm text-[var(--color-ink)] outline-none transition-colors placeholder:text-[var(--color-ink-dim)] focus:border-[var(--color-accent)]"
            />
            {searchInput && (
              <button
                type="button"
                aria-label="clear search"
                onClick={() => {
                  setSearchInput('');
                  setQuery('');
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full px-1.5 text-sm text-[var(--color-ink-dim)] transition-colors hover:text-[var(--color-ink)]"
              >
                ✕
              </button>
            )}
          </div>
        </form>
        <div className="flex min-w-0 items-center gap-2">
          <motion.button
            onClick={openCompose}
            whileTap={{ scale: 0.96 }}
            className="flex items-center gap-2 rounded-full border border-[var(--color-line)] bg-[var(--color-panel-hi)] px-3.5 py-1.5 text-sm text-[var(--color-accent)]"
          >
            <ComposeIcon />
            compose
          </motion.button>
          <div
            className={`flex min-w-0 gap-1.5 overflow-x-auto ${query ? 'pointer-events-none opacity-40' : ''}`}
            role="tablist"
            aria-label="folder"
            aria-disabled={query ? true : undefined}
            title={query ? 'folder tabs pause while searching -- search covers every folder' : undefined}
          >
            {FOLDERS.map((f) => (
              <button
                key={f}
                role="tab"
                aria-selected={folder === f}
                onClick={() => setFolder(f)}
                className={`relative rounded-full px-3.5 py-1.5 text-sm ${
                  folder === f ? 'text-[var(--color-accent)]' : 'text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]'
                }`}
              >
                {folder === f && (
                  <motion.span
                    layoutId="folder-pill"
                    className="absolute inset-0 rounded-full border border-[var(--color-line)] bg-[var(--color-panel-hi)]"
                    transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                  />
                )}
                <span className="relative z-10">{f}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* provider tabs + account filter, above the list. unlike the
          folder tabs, these stay live while searching -- the engine
          keeps provider/account filters in search mode (it only drops
          the folder label). */}
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <div
          className="flex min-w-0 gap-1.5 overflow-x-auto"
          role="tablist"
          aria-label="provider"
          title="provider tabs stay live while searching -- search respects the provider and account filters"
        >
          {PROVIDERS.map((p) => (
            <button
              key={p}
              role="tab"
              aria-selected={provider === p}
              onClick={() => pickProvider(p)}
              className={`relative rounded-full px-3.5 py-1.5 text-sm ${
                provider === p ? 'text-[var(--color-accent)]' : 'text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]'
              }`}
            >
              {provider === p && (
                <motion.span
                  layoutId="provider-pill"
                  className="absolute inset-0 rounded-full border border-[var(--color-line)] bg-[var(--color-panel-hi)]"
                  transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                />
              )}
              <span className="relative z-10">{p}</span>
            </button>
          ))}
        </div>
        <label className="flex min-w-0 items-center gap-2">
          <span className="mono shrink-0 text-[11px] text-[var(--color-ink-dim)]">account</span>
          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            aria-label="filter by account"
            className="min-w-0 rounded-full border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-1.5 text-sm text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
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

      {error && (
        <div className="shrink-0">
          <ErrorPanel title="the inbox did not load" detail={error} />
        </div>
      )}
      {notice && (
        <div className="flex shrink-0 items-start justify-between gap-3 rounded-[1.1rem] border border-[var(--color-accent-dim)] bg-[var(--color-panel)] p-4">
          <p className="text-sm text-[var(--color-ink)]">{notice}</p>
          <button onClick={() => setNotice(null)} className="text-sm text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]" aria-label="dismiss">
            ×
          </button>
        </div>
      )}
      {data && data.failures.length > 0 && (
        <div className="shrink-0">
          <ErrorPanel
            title={`${data.failures.length} account(s) failing to sync`}
            detail={data.failures.map((f) => `${f.account}: ${shortError(f.error)}`).join(' | ')}
          />
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 max-lg:grid-rows-[minmax(0,1fr)] lg:grid-cols-[2fr_3fr]">
        <section
          className={`glass min-h-0 min-w-0 overflow-y-auto ${open || openError ? 'hidden lg:block' : ''}`}
          aria-label="messages"
        >
          {loading ? (
            <p className="p-5 text-sm text-[var(--color-ink-dim)]">loading the mirror...</p>
          ) : data && (data.stacks ?? []).length === 0 ? (
            <p className="p-5 text-sm text-[var(--color-ink-dim)]">
              {query
                ? `no conversations match "${query}" in the mirror. search covers subject, sender, recipients, snippet, and the bodies of messages already opened.`
                : `nothing in ${folder}${filterNote ? ` (${filterNote})` : ''}. that is a real empty folder, not a load failure -- failures print above, in red.`}
            </p>
          ) : (
            <ul className="divide-y divide-[var(--color-line)]/50">
              <AnimatePresence initial={false}>
                {(data?.stacks ?? []).map((stack) => {
                  const unread = stack.unread;
                  const starred = stack.starred;
                  const names = stack.participants.map(formatAddress).join(', ') || '(no sender)';
                  return (
                    <motion.li
                      key={`${stack.account}:${stack.thread}`}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.18 }}
                    >
                      <div className="group flex items-stretch">
                        <button onClick={() => void openStack(stack)} className="block min-w-0 flex-1 px-4 py-3 text-left transition-colors hover:bg-[var(--color-panel-hi)]">
                          <span className="flex items-baseline justify-between gap-3">
                            <span className={`truncate text-sm ${unread ? 'font-semibold' : ''}`}>
                              {names}
                              {stack.count > 1 && (
                                <span className="mono ml-1.5 text-[11px] font-normal text-[var(--color-ink-dim)]">{stack.count}</span>
                              )}
                            </span>
                            <span className="mono shrink-0 text-[11px] text-[var(--color-ink-dim)]">
                              {stack.date ? new Date(stack.date).toLocaleString() : ''}
                            </span>
                          </span>
                          <span className={`mt-0.5 block truncate text-sm ${unread ? '' : 'text-[var(--color-ink-dim)]'}`}>
                            {stack.subject || '(no subject)'} {stack.hasAttachment ? ' [attachment]' : ''}
                          </span>
                          <span className="mono mt-0.5 block truncate text-[11px] text-[var(--color-ink-dim)]">
                            {stack.account} -- {stack.snippet}
                          </span>
                        </button>
                        <div className="flex items-center gap-0.5 pr-2" aria-label="conversation actions">
                          <motion.button
                            whileTap={{ scale: 0.9 }}
                            onClick={() => actOnStack(stack, 'star')}
                            className={`${actionButton} ${starred ? 'text-[var(--color-warn)] opacity-100' : ''}`}
                            title={starred ? 'unstar' : 'star'}
                            aria-label={starred ? 'unstar' : 'star'}
                          >
                            <StarIcon filled={starred} />
                          </motion.button>
                          <motion.button
                            whileTap={{ scale: 0.9 }}
                            onClick={() => actOnStack(stack, 'read')}
                            className={actionButton}
                            title={unread ? 'mark read' : 'mark unread'}
                            aria-label={unread ? 'mark read' : 'mark unread'}
                          >
                            <ReadIcon unread={unread} />
                          </motion.button>
                          <motion.button
                            whileTap={{ scale: 0.9 }}
                            onClick={() => actOnStack(stack, 'archive')}
                            className={actionButton}
                            title="archive (remove from inbox)"
                            aria-label="archive"
                          >
                            <ArchiveIcon />
                          </motion.button>
                          <motion.button
                            whileTap={{ scale: 0.9 }}
                            onClick={() => actOnStack(stack, 'trash')}
                            className={actionButton}
                            title="move to trash"
                            aria-label="move to trash"
                          >
                            <TrashIcon />
                          </motion.button>
                        </div>
                      </div>
                    </motion.li>
                  );
                })}
              </AnimatePresence>
            </ul>
          )}
          {data?.hasMore && (
            <div className="p-3">
              <button
                onClick={() => void loadMore()}
                disabled={loadingMore}
                className="mono w-full rounded-full border border-[var(--color-line)] px-4 py-2 text-xs text-[var(--color-ink-dim)] transition-colors hover:text-[var(--color-ink)] disabled:opacity-50"
              >
                {loadingMore ? 'loading...' : 'load more conversations'}
              </button>
            </div>
          )}
        </section>

        <section
          className={`glass min-h-0 min-w-0 overflow-y-auto p-4 sm:p-5 ${open || openError ? '' : 'hidden lg:block'}`}
          aria-label="reading pane"
        >
          {openError && <ErrorPanel title="that conversation did not open" detail={openError} />}
          {!open && !openError && (
            <p className="text-sm text-[var(--color-ink-dim)]">pick a conversation. bodies come from the mirror cache; a first open fetches it once, every later open is free.</p>
          )}
          {open && (
            <article className="min-w-0">
              <button
                onClick={() => setOpen(null)}
                className="mono mb-3 text-xs text-[var(--color-ink-dim)] transition-colors hover:text-[var(--color-ink)] lg:hidden"
                aria-label="back to conversations"
              >
                &larr; all conversations
              </button>
              <div className="flex items-start justify-between gap-3">
                <h2 className="min-w-0 text-lg font-semibold leading-snug [overflow-wrap:anywhere]">{open.subject || '(no subject)'}</h2>
                <div className="flex shrink-0 items-center gap-0.5" aria-label="conversation actions">
                  <motion.button
                    whileTap={{ scale: 0.9 }}
                    onClick={openReply}
                    className="rounded-lg p-1.5 text-[var(--color-ink-dim)] hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)]"
                    title="reply"
                    aria-label="reply"
                  >
                    <ReplyIcon />
                  </motion.button>
                  <motion.button
                    whileTap={{ scale: 0.9 }}
                    onClick={() => actOnOpen('star')}
                    className={`rounded-lg p-1.5 hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)] ${open.messages.some((m) => m.labels.includes('STARRED')) ? 'text-[var(--color-warn)]' : 'text-[var(--color-ink-dim)]'}`}
                    title={open.messages.some((m) => m.labels.includes('STARRED')) ? 'unstar' : 'star'}
                    aria-label={open.messages.some((m) => m.labels.includes('STARRED')) ? 'unstar' : 'star'}
                  >
                    <StarIcon filled={open.messages.some((m) => m.labels.includes('STARRED'))} />
                  </motion.button>
                  <motion.button
                    whileTap={{ scale: 0.9 }}
                    onClick={() => actOnOpen('read')}
                    className="rounded-lg p-1.5 text-[var(--color-ink-dim)] hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)]"
                    title={open.messages.some((m) => m.labels.includes('UNREAD')) ? 'mark read' : 'mark unread'}
                    aria-label={open.messages.some((m) => m.labels.includes('UNREAD')) ? 'mark read' : 'mark unread'}
                  >
                    <ReadIcon unread={open.messages.some((m) => m.labels.includes('UNREAD'))} />
                  </motion.button>
                  <motion.button
                    whileTap={{ scale: 0.9 }}
                    onClick={() => actOnOpen('archive')}
                    className="rounded-lg p-1.5 text-[var(--color-ink-dim)] hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)]"
                    title="archive (remove from inbox)"
                    aria-label="archive"
                  >
                    <ArchiveIcon />
                  </motion.button>
                  <motion.button
                    whileTap={{ scale: 0.9 }}
                    onClick={() => actOnOpen('trash')}
                    className="rounded-lg p-1.5 text-[var(--color-ink-dim)] hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)]"
                    title="move to trash"
                    aria-label="move to trash"
                  >
                    <TrashIcon />
                  </motion.button>
                </div>
              </div>
              <p className="mono mt-2 text-xs text-[var(--color-ink-dim)]">
                {open.count} message{open.count === 1 ? '' : 's'} -- {open.account}
              </p>

              {/* the stack: one card per message, oldest at the top. a
                  collapsed card is one line (avatar, name, date, snippet);
                  the newest starts open. click a card to fold/unfold it. */}
              <div className="mt-4 space-y-2.5">
                {open.messages.map((m) => {
                  const isOpen = expanded.has(m.id);
                  const sender = formatAddress(m.from[0]);
                  const initial = (sender.trim()[0] ?? '?').toUpperCase();
                  if (!isOpen) {
                    return (
                      <button
                        key={m.id}
                        onClick={() => toggleCard(m.id)}
                        className="flex w-full items-center gap-3 rounded-xl border border-[var(--color-line)]/60 px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--color-panel-hi)]"
                        aria-expanded={false}
                      >
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--color-panel-hi)] text-xs font-semibold text-[var(--color-accent)]">
                          {initial}
                        </span>
                        <span className={`min-w-0 flex-1 truncate text-sm ${m.labels.includes('UNREAD') ? 'font-semibold' : ''}`}>{sender}</span>
                        <span className="hidden min-w-0 flex-[2] truncate text-xs text-[var(--color-ink-dim)] sm:block">{m.snippet}</span>
                        <span className="mono shrink-0 text-[11px] text-[var(--color-ink-dim)]">
                          {m.date ? new Date(m.date).toLocaleString() : ''}
                        </span>
                      </button>
                    );
                  }
                  return (
                    <div key={m.id} className="min-w-0 rounded-xl border border-[var(--color-line)] px-3.5 py-3">
                      <button
                        onClick={() => toggleCard(m.id)}
                        className="flex w-full items-center gap-3 text-left"
                        aria-expanded={true}
                      >
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--color-panel-hi)] text-xs font-semibold text-[var(--color-accent)]">
                          {initial}
                        </span>
                        <span className={`min-w-0 flex-1 truncate text-sm ${m.labels.includes('UNREAD') ? 'font-semibold' : ''}`}>{sender}</span>
                        <span className="mono shrink-0 text-[11px] text-[var(--color-ink-dim)]">
                          {m.date ? new Date(m.date).toLocaleString() : ''}
                        </span>
                      </button>
                      <div className="mt-1.5 flex items-center justify-between gap-2 pl-10">
                        <p className="mono min-w-0 truncate text-[11px] text-[var(--color-ink-dim)]">
                          to {m.to} -- {m.account}
                        </p>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {canUnsubscribe(m) && (
                            <motion.button
                              whileTap={{ scale: 0.9 }}
                              onClick={() => void unsubscribeMessage(m)}
                              disabled={unsubscribing.has(m.id) || unsubscribed.has(m.id)}
                              className="shrink-0 rounded-lg p-1.5 text-[var(--color-ink-dim)] hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)] disabled:opacity-40"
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
                            </motion.button>
                          )}
                          <motion.button
                            whileTap={{ scale: 0.9 }}
                            onClick={() => void copyMessage(m)}
                            className="shrink-0 rounded-lg p-1.5 text-[var(--color-ink-dim)] hover:bg-[var(--color-panel-hi)] hover:text-[var(--color-ink)]"
                            title="copy this message as plain text"
                            aria-label={`copy message from ${sender}`}
                          >
                            <CopyIcon />
                          </motion.button>
                        </div>
                      </div>
                      <div className="min-w-0 overflow-x-auto pl-10">
                        {m.html ? (
                          <div
                            className="prose-sm mt-2 max-w-none text-sm leading-relaxed text-[var(--color-ink)] [overflow-wrap:anywhere] [&_a]:text-[var(--color-accent)] [&_img]:max-w-full [&_table]:max-w-full"
                            dangerouslySetInnerHTML={{ __html: m.html }}
                          />
                        ) : (
                          <pre className="mt-2 whitespace-pre-wrap font-sans text-sm leading-relaxed [overflow-wrap:anywhere]">{m.text ?? '(this message has no readable body)'}</pre>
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

      <AnimatePresence>
        {compose && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 p-4 sm:items-center"
            role="dialog"
            aria-modal="true"
            aria-label={compose.title}
          >
            <motion.div
              initial={{ opacity: 0, y: 24, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 12 }}
              transition={{ type: 'spring', stiffness: 300, damping: 28 }}
              className="glass w-full max-w-xl p-5"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold">{compose.title}</h2>
                <button
                  onClick={() => setCompose(null)}
                  className="text-lg text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
                  aria-label="close compose"
                >
                  ×
                </button>
              </div>
              <div className="mt-4 space-y-2.5">
                <label className="block">
                  <span className="mono text-[11px] text-[var(--color-ink-dim)]">from account</span>
                  <select
                    value={compose.account}
                    onChange={(e) => setCompose({ ...compose, account: e.target.value })}
                    className="mt-1 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-2 text-sm outline-none focus:border-[var(--color-accent)]"
                  >
                    {accounts.length === 0 && <option value="">no enrolled accounts</option>}
                    {accounts.map((a) => (
                      <option key={a.email} value={a.email}>
                        {a.email}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mono text-[11px] text-[var(--color-ink-dim)]">to</span>
                  <input
                    value={compose.to}
                    onChange={(e) => setCompose({ ...compose, to: e.target.value })}
                    className="mt-1 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-2 text-sm outline-none focus:border-[var(--color-accent)]"
                    placeholder="someone@example.com"
                  />
                </label>
                <label className="block">
                  <span className="mono text-[11px] text-[var(--color-ink-dim)]">cc (optional)</span>
                  <input
                    value={compose.cc}
                    onChange={(e) => setCompose({ ...compose, cc: e.target.value })}
                    className="mt-1 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-2 text-sm outline-none focus:border-[var(--color-accent)]"
                  />
                </label>
                <label className="block">
                  <span className="mono text-[11px] text-[var(--color-ink-dim)]">subject</span>
                  <input
                    value={compose.subject}
                    onChange={(e) => setCompose({ ...compose, subject: e.target.value })}
                    className="mt-1 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-2 text-sm outline-none focus:border-[var(--color-accent)]"
                  />
                </label>
                <label className="block">
                  <span className="mono text-[11px] text-[var(--color-ink-dim)]">body</span>
                  <textarea
                    value={compose.body}
                    onChange={(e) => setCompose({ ...compose, body: e.target.value })}
                    rows={8}
                    className="mt-1 w-full rounded-lg border border-[var(--color-line)] bg-[var(--color-panel)] px-3 py-2 text-sm outline-none focus:border-[var(--color-accent)]"
                  />
                </label>
              </div>
              {composeError && (
                <div className="mt-3">
                  <ErrorPanel title="the send failed -- the draft is untouched" detail={composeError} />
                </div>
              )}
              <div className="mt-4 flex justify-end gap-2">
                <button
                  onClick={() => setCompose(null)}
                  className="rounded-full px-3.5 py-1.5 text-sm text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
                >
                  discard
                </button>
                <motion.button
                  whileTap={{ scale: 0.96 }}
                  onClick={() => void sendCompose()}
                  disabled={sending || !compose.account || !compose.to.trim()}
                  className="rounded-full border border-[var(--color-accent-dim)] bg-[var(--color-panel-hi)] px-4 py-1.5 text-sm text-[var(--color-accent)] disabled:opacity-40"
                >
                  {sending ? 'sending...' : 'send'}
                </motion.button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {actionError && (
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ type: 'spring', stiffness: 320, damping: 26 }}
            className="fixed bottom-5 right-5 z-50 w-[min(26rem,calc(100vw-2.5rem))]"
          >
            <div className="relative">
              <ErrorPanel title="a mail action failed" detail={actionError} />
              <button
                onClick={() => setActionError(null)}
                className="absolute right-3 top-2.5 text-lg text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
                aria-label="dismiss error"
              >
                ×
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {undoTrash && (
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ type: 'spring', stiffness: 320, damping: 26 }}
            className="fixed bottom-5 left-5 z-50 w-[min(26rem,calc(100vw-2.5rem))]"
            role="status"
          >
            <div className="flex items-center gap-3 rounded-[1.1rem] border border-[var(--color-accent-dim)] bg-[var(--color-panel)] px-4 py-3 shadow-lg">
              <p className="flex-1 text-sm text-[var(--color-ink)]">moved to trash</p>
              <motion.button
                whileTap={{ scale: 0.95 }}
                onClick={() => void undoTrashNow()}
                className="rounded-full border border-[var(--color-accent-dim)] bg-[var(--color-panel-hi)] px-3.5 py-1 text-sm font-semibold text-[var(--color-accent)]"
              >
                undo
              </motion.button>
              <button
                onClick={clearUndo}
                className="text-lg leading-none text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
                aria-label="dismiss"
              >
                ×
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
