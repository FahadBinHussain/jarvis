import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

/**
 * a sender's name alone never identifies them -- the reader ends up
 * not knowing who sent the mail (reported 2026-11-16: the open card
 * showed "Ratul Ahmed" and no address anywhere). the list, the
 * collapsed card and the expanded card all show "Name <email>", and
 * the expanded card keeps its "to ..." line for the recipients.
 */

import MailsPage from '@/app/mails/page';

function stack(thread: string, subject: string) {
  return {
    thread,
    account: 'a@example.com',
    count: 2,
    ids: ['m-old', 'm-new'],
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
    total: 2,
    folder: 'inbox',
    query: null,
    accounts: 2,
    engines: { gmail: 'gmail-sync', outlook: 'graph-delta' },
    scope: 'all',
    ...over,
  };
}

const ACCOUNTS = {
  accounts: [{ key: 'a@example.com', email: 'a@example.com', provider: 'gmail' }],
  scope: 'all',
};

/** the thread: an older no-name message (collapsed card) + the newest
 *  named message (expanded card). */
const THREAD = {
  ok: true,
  account: 'a@example.com',
  thread: 't1',
  subject: 'first subject',
  count: 2,
  messages: [
    {
      ok: true,
      account: 'a@example.com',
      id: 'm-old',
      thread: 't1',
      subject: 'first subject',
      from: [{ name: '', email: 'bob@example.com' }],
      to: 'a@example.com',
      date: '2026-11-15T00:00:00.000Z',
      labels: [],
      snippet: 'old hello',
      hasAttachment: false,
      text: 'old hello',
      html: null,
    },
    {
      ok: true,
      account: 'a@example.com',
      id: 'm-new',
      thread: 't1',
      subject: 'first subject',
      from: [{ name: 'Ratul Ahmed', email: 'ratul@example.com' }],
      to: 'b@example.com, h@example.com',
      date: '2026-11-16T00:00:00.000Z',
      labels: [],
      snippet: 'Hi',
      hasAttachment: false,
      text: 'Hi',
      html: null,
    },
  ],
};

function stubFetch() {
  const fetchMock = vi.fn(async (input: string) => {
    if (input.includes('/api/engine/accounts')) {
      return { ok: true, json: async () => ACCOUNTS };
    }
    if (input.includes('/api/engine/thread')) {
      return { ok: true, json: async () => THREAD };
    }
    return { ok: true, json: async () => mailBody() };
  });
  vi.stubGlobal('fetch', fetchMock);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test('list, collapsed card and expanded card all show the sender address', async () => {
  stubFetch();
  render(<MailsPage />);
  await screen.findByText('first subject');

  // the conversation list shows the participant as "Name <email>".
  expect(screen.getByText('Ann <a@example.com>')).toBeTruthy();

  fireEvent.click(screen.getByText('first subject'));

  // the expanded (newest) card shows the sender as "Name <email>".
  await screen.findByText('Ratul Ahmed <ratul@example.com>');
  // the collapsed (older) card shows a no-name sender as just the email.
  expect(screen.getByText('bob@example.com')).toBeTruthy();
  // the expanded card keeps its recipients line.
  expect(screen.getByText('to b@example.com, h@example.com -- a@example.com')).toBeTruthy();
});
