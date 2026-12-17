import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

/**
 * the unsubscribe button lives on each expanded message card, gmail
 * only: click it, the page posts {account, id} to
 * /api/engine/unsubscribe, and the answer lands as a green notice
 * (sender + the method that worked) or the engine's loud error in
 * the red toast -- never a quiet ok, and the mail itself stays put.
 * an outlook message gets no button at all: the engine has no
 * List-Unsubscribe flow for it, so the UI never offers a click that
 * can only fail.
 */

import MailsPage from '@/app/mails/page';

function stack(account: string, thread: string, subject: string) {
  return {
    thread,
    account,
    count: 1,
    ids: [`m-${thread}`],
    subject,
    participants: [{ name: 'News', email: 'news@example.com' }],
    unread: false,
    starred: false,
    hasAttachment: false,
    date: '2026-11-15T00:00:00.000Z',
    snippet: `snippet for ${subject}`,
    latest: null,
  };
}

function mailBody(over: Record<string, unknown> = {}) {
  return {
    merged: [],
    stacks: [stack('g@example.com', 't1', 'first subject')],
    stackTotal: 1,
    offset: 0,
    hasMore: false,
    failures: [],
    total: 1,
    folder: 'inbox',
    query: null,
    accounts: 2,
    engines: { gmail: 'gmail-sync', outlook: 'graph-delta' },
    scope: 'all',
    ...over,
  };
}

function threadBody(account: string) {
  return {
    ok: true,
    account,
    thread: 't1',
    subject: 'first subject',
    count: 1,
    messages: [
      {
        ok: true,
        account,
        id: 'm-t1',
        thread: 't1',
        subject: 'first subject',
        from: [{ name: 'News', email: 'news@example.com' }],
        to: account,
        date: '2026-11-15T00:00:00.000Z',
        labels: [],
        snippet: 'snippet for first subject',
        hasAttachment: false,
        text: 'hello, this is the newsletter body',
        html: null,
      },
    ],
  };
}

const ACCOUNTS = {
  accounts: [
    { key: 'g@example.com', email: 'g@example.com', provider: 'gmail' },
    { key: 'o@example.com', email: 'o@example.com', provider: 'outlook' },
  ],
  scope: 'all',
};

/** fetch stub: the unsubscribe post answers `unsubscribeAnswer`,
 *  the mail list answers `mailOverride` when given. */
function stubFetch(
  unsubscribeAnswer: { ok: boolean; json: () => Promise<unknown> },
  mailOverride?: Record<string, unknown>,
) {
  const posts: Array<{ url: string; body: unknown }> = [];
  const fetchMock = vi.fn(async (input: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') {
      const body = init.body ? (JSON.parse(init.body) as unknown) : null;
      posts.push({ url: input, body });
      if (input.includes('/api/engine/unsubscribe')) return unsubscribeAnswer;
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (input.includes('/api/engine/accounts')) {
      return { ok: true, json: async () => ACCOUNTS };
    }
    if (input.includes('/api/engine/thread')) {
      const account = new URL(input, 'http://localhost').searchParams.get('account') ?? 'g@example.com';
      return { ok: true, json: async () => threadBody(account) };
    }
    return { ok: true, json: async () => (mailOverride ?? mailBody()) };
  });
  vi.stubGlobal('fetch', fetchMock);
  return { posts };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** open the one stack: the newest (only) message starts expanded. */
async function openStack() {
  render(<MailsPage />);
  await screen.findByText('first subject');
  fireEvent.click(screen.getByText('first subject'));
}

test('unsubscribe posts account + id and shows the sender and the method that landed', async () => {
  const { posts } = stubFetch({
    ok: true,
    json: async () => ({
      ok: true,
      account: 'g@example.com',
      id: 'm-t1',
      sender: 'News <news@example.com>',
      method: 'one-click',
      detail: 'List-Unsubscribe one-click POST to https://example.com/one-click answered 200',
    }),
  });
  await openStack();
  await screen.findByRole('button', { name: 'unsubscribe from News <news@example.com>' });
  fireEvent.click(screen.getByRole('button', { name: 'unsubscribe from News <news@example.com>' }));
  await screen.findByText(/unsubscribed from News <news@example.com> via one-click/);
  const post = posts.find((p) => p.url.includes('/api/engine/unsubscribe'));
  expect(post?.body).toEqual({ account: 'g@example.com', id: 'm-t1' });
  // the mail stays in the reading pane: unsubscribe is not a delete.
  expect(screen.getByText('hello, this is the newsletter body')).toBeTruthy();
  // and the button stays disabled afterwards -- the list was left.
  await waitFor(() => {
    expect(
      (screen.getByRole('button', { name: 'unsubscribe from News <news@example.com>' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

test('a loud engine failure lands in the red toast, naming the sender and the steps', async () => {
  const loud =
    'could not unsubscribe News <news@example.com>: no List-Unsubscribe header, no unsubscribe mail, no unsubscribe link in the message body, no known provider unsubscribe flow matched';
  const { posts } = stubFetch({ ok: true, json: async () => ({ ok: false, error: loud }) });
  await openStack();
  await screen.findByRole('button', { name: 'unsubscribe from News <news@example.com>' });
  fireEvent.click(screen.getByRole('button', { name: 'unsubscribe from News <news@example.com>' }));
  await screen.findByText('a mail action failed');
  expect(screen.getByText(/could not unsubscribe News/)).toBeTruthy();
  expect(posts.some((p) => p.url.includes('/api/engine/unsubscribe'))).toBe(true);
});

test('an outlook message gets no unsubscribe button', async () => {
  stubFetch(
    { ok: true, json: async () => ({ ok: true }) },
    mailBody({ stacks: [stack('o@example.com', 't1', 'first subject')] }),
  );
  await openStack();
  // the thread opens and the message renders expanded, but with no
  // unsubscribe button anywhere in the card.
  await screen.findByText('hello, this is the newsletter body');
  expect(screen.queryByRole('button', { name: /unsubscribe from/ })).toBeNull();
});
