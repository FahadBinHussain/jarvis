import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

/**
 * the undo toast must untrash by the CURRENT ids: graph re-ids a
 * message on move (measured live 2026-11-16 -- the old id 404s after
 * the trash), and the trash answer carries the map. an undo that
 * posts the stale ids fails with "undo failed -- the messages are
 * still in trash", so this pins the mapping end to end through the
 * real page: trash a stack, undo, and the untrash post carries the
 * mapped id. when the trash answer carries no map (gmail/proton --
 * their ids never change), the undo falls back to the original ids.
 */

import MailsPage from '@/app/mails/page';

function stack(thread: string, subject: string) {
  return {
    thread,
    account: 'a@example.com',
    count: 1,
    ids: [`m-${thread}`],
    subject,
    participants: [{ name: 'Ann', email: 'a@example.com' }],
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
    stacks: [stack('t1', 'first subject')],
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

const ACCOUNTS = {
  accounts: [
    { key: 'g@example.com', email: 'g@example.com', provider: 'gmail' },
    { key: 'o@example.com', email: 'o@example.com', provider: 'outlook' },
  ],
  scope: 'all',
};

/** fetch stub: trash answers `trashAnswer`, untrash records its body. */
function stubFetch(trashAnswer: Record<string, unknown>) {
  const posts: Array<{ url: string; body: unknown }> = [];
  const fetchMock = vi.fn(async (input: string, init?: { method?: string; body?: string }) => {
    if (init?.method === 'POST') {
      const body = init.body ? (JSON.parse(init.body) as unknown) : null;
      posts.push({ url: input, body });
      if (input.includes('/api/engine/trash')) {
        return { ok: true, json: async () => trashAnswer };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (input.includes('/api/engine/accounts')) {
      return { ok: true, json: async () => ACCOUNTS };
    }
    return { ok: true, json: async () => mailBody() };
  });
  vi.stubGlobal('fetch', fetchMock);
  return { posts };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function trashThenUndo(posts: Array<{ url: string; body: unknown }>) {
  render(<MailsPage />);
  await screen.findByText('first subject');
  fireEvent.click(screen.getByRole('button', { name: 'move to trash' }));
  await screen.findByText('moved to trash');
  fireEvent.click(screen.getByRole('button', { name: 'undo' }));
  await waitFor(() => {
    expect(posts.some((p) => p.url.includes('/api/engine/untrash'))).toBe(true);
  });
  return posts.find((p) => p.url.includes('/api/engine/untrash'))?.body;
}

test('undo untrashes by the ids the trash answer mapped', async () => {
  const { posts } = stubFetch({
    ok: true,
    account: 'a@example.com',
    trashed: 1,
    idMap: { 'm-t1': 'm-t1-new' },
  });
  const untrashBody = await trashThenUndo(posts);
  const trash = posts.find((p) => p.url.includes('/api/engine/trash'));
  expect(trash?.body).toEqual({ account: 'a@example.com', ids: ['m-t1'] });
  expect(untrashBody).toEqual({ account: 'a@example.com', ids: ['m-t1-new'] });
});

test('undo without a map falls back to the original ids', async () => {
  const { posts } = stubFetch({ ok: true, account: 'a@example.com', trashed: 1, idMap: {} });
  const untrashBody = await trashThenUndo(posts);
  expect(untrashBody).toEqual({ account: 'a@example.com', ids: ['m-t1'] });
});
