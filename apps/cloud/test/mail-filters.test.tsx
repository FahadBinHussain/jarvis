import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

/**
 * the mail page's provider tabs, account filter and copy button
 * (2026-11-16): the cloud shell had folder tabs but no way to narrow
 * by provider or account, and no copy button -- the local inbox had
 * all three. these tests render the real page (fetch stubbed) and pin
 * the wiring: tabs + dropdown compose into the fetch URL, the
 * dropdown narrows to the picked provider, and the copy button writes
 * the message text -- or fails LOUDLY, never silently.
 */

import MailsPage from '@/app/mails/page';

function stack(thread: string, subject: string, account = 'a@example.com') {
  return {
    thread,
    account,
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
    accounts: 4,
    engines: { gmail: 'gmail-sync', outlook: 'graph-delta', proton: 'proton-ingest', yahoo: 'yahoo-imap' },
    scope: 'all',
    ...over,
  };
}

const ACCOUNTS = {
  accounts: [
    { key: 'g@example.com', email: 'g@example.com', provider: 'gmail' },
    { key: 'o@example.com', email: 'o@example.com', provider: 'outlook' },
    { key: 'p@proton.me', email: 'p@proton.me', provider: 'proton' },
    { key: 'y@example.com', email: 'y@example.com', provider: 'yahoo' },
  ],
  scope: 'all',
};

const THREAD = {
  ok: true,
  account: 'a@example.com',
  thread: 't1',
  subject: 'first subject',
  count: 1,
  messages: [
    {
      ok: true,
      account: 'a@example.com',
      id: 'm-t1',
      thread: 't1',
      subject: 'first subject',
      from: [{ name: 'Ann Sender', email: 'ann@example.com' }],
      to: 'a@example.com',
      date: '2026-11-15T00:00:00.000Z',
      labels: ['INBOX'],
      snippet: 'snippet for first subject',
      hasAttachment: false,
      text: 'hello from the body',
      html: null,
    },
  ],
};

/** fetch stub: mail + accounts + thread, every call recorded. */
function stubFetch() {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: string) => {
    calls.push(input);
    if (input.includes('/api/engine/accounts')) {
      return { ok: true, json: async () => ACCOUNTS };
    }
    if (input.includes('/api/engine/thread')) {
      return { ok: true, json: async () => THREAD };
    }
    return { ok: true, json: async () => mailBody() };
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, mailUrls: () => calls.filter((u) => u.includes('/api/engine/mail')) };
}

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const mock = vi.fn(writeText);
  Object.assign(navigator, { clipboard: { writeText: mock } });
  return mock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderLoaded() {
  const stub = stubFetch();
  render(<MailsPage />);
  await screen.findByText('first subject');
  return stub;
}

function providerTabs() {
  return within(screen.getByRole('tablist', { name: 'provider' })).getAllByRole('tab');
}

function accountSelect() {
  return screen.getByLabelText('filter by account') as HTMLSelectElement;
}

function accountOptions() {
  return [...accountSelect().querySelectorAll('option')].map((o) => o.value);
}

async function openThread() {
  fireEvent.click(screen.getByText('first subject'));
  await screen.findByLabelText('copy message from Ann Sender <ann@example.com>');
}

describe('provider tabs', () => {
  test('all five provider tabs render, all selected by default', async () => {
    await renderLoaded();
    const tabs = providerTabs();
    expect(tabs.map((t) => t.textContent)).toEqual(['all', 'gmail', 'outlook', 'proton', 'yahoo']);
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
  });

  test('clicking gmail narrows the fetch to provider=gmail', async () => {
    const { mailUrls } = await renderLoaded();
    fireEvent.click(screen.getByRole('tab', { name: 'gmail' }));
    await waitFor(() => expect(mailUrls().some((u) => u.includes('provider=gmail'))).toBe(true));
  });

  test('clicking proton narrows the fetch to provider=proton', async () => {
    const { mailUrls } = await renderLoaded();
    fireEvent.click(screen.getByRole('tab', { name: 'proton' }));
    await waitFor(() => expect(mailUrls().some((u) => u.includes('provider=proton'))).toBe(true));
  });

  test('clicking yahoo narrows the fetch to provider=yahoo', async () => {
    const { mailUrls } = await renderLoaded();
    fireEvent.click(screen.getByRole('tab', { name: 'yahoo' }));
    await waitFor(() => expect(mailUrls().some((u) => u.includes('provider=yahoo'))).toBe(true));
  });

  test('provider tabs stay live while searching -- the fetch carries both', async () => {
    const { mailUrls } = await renderLoaded();
    fireEvent.click(screen.getByRole('tab', { name: 'gmail' }));
    await waitFor(() => expect(mailUrls().some((u) => u.includes('provider=gmail'))).toBe(true));
    const input = screen.getByLabelText('search mail') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'invoice' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() =>
      expect(mailUrls().some((u) => u.includes('q=invoice') && u.includes('provider=gmail'))).toBe(true),
    );
  });
});

describe('account filter', () => {
  test('dropdown lists all accounts alphabetically, all selected by default', async () => {
    await renderLoaded();
    await waitFor(() => expect(accountOptions()).toEqual(['', 'g@example.com', 'o@example.com', 'p@proton.me', 'y@example.com']));
    expect(accountSelect().value).toBe('');
  });

  test('picking an account narrows the fetch to account=', async () => {
    const { mailUrls } = await renderLoaded();
    await waitFor(() => expect(accountOptions()).toContain('o@example.com'));
    fireEvent.change(accountSelect(), { target: { value: 'o@example.com' } });
    await waitFor(() => expect(mailUrls().some((u) => u.includes('account=o%40example.com'))).toBe(true));
  });

  test('provider tab narrows the dropdown to that provider only', async () => {
    await renderLoaded();
    await waitFor(() => expect(accountOptions()).toContain('p@proton.me'));
    fireEvent.click(screen.getByRole('tab', { name: 'outlook' }));
    await waitFor(() => expect(accountOptions()).toEqual(['', 'o@example.com']));
  });

  test('provider + account compose in the fetch URL', async () => {
    const { mailUrls } = await renderLoaded();
    await waitFor(() => expect(accountOptions()).toContain('o@example.com'));
    fireEvent.click(screen.getByRole('tab', { name: 'outlook' }));
    fireEvent.change(accountSelect(), { target: { value: 'o@example.com' } });
    await waitFor(() =>
      expect(
        mailUrls().some((u) => u.includes('provider=outlook') && u.includes('account=o%40example.com')),
      ).toBe(true),
    );
  });

  test('switching provider clears an account it would orphan', async () => {
    const { mailUrls } = await renderLoaded();
    await waitFor(() => expect(accountOptions()).toContain('g@example.com'));
    fireEvent.change(accountSelect(), { target: { value: 'g@example.com' } });
    await waitFor(() => expect(mailUrls().some((u) => u.includes('account=g%40example.com'))).toBe(true));
    fireEvent.click(screen.getByRole('tab', { name: 'outlook' }));
    await waitFor(() => expect(accountSelect().value).toBe(''));
    await waitFor(() => {
      const urls = mailUrls();
      const last = urls[urls.length - 1] ?? '';
      expect(last.includes('provider=outlook')).toBe(true);
      expect(last.includes('account=')).toBe(false);
    });
  });
});

describe('copy button', () => {
  test('copy writes the message as plain text (headers + body)', async () => {
    const writeText = stubClipboard(async () => {});
    await renderLoaded();
    await openThread();
    fireEvent.click(screen.getByLabelText('copy message from Ann Sender <ann@example.com>'));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = String(writeText.mock.calls[0]![0]);
    expect(text).toContain('Subject: first subject');
    expect(text).toContain('From: Ann Sender <ann@example.com>');
    expect(text).toContain('To: a@example.com');
    expect(text).toContain('Date: ');
    expect(text).toContain('hello from the body');
    await screen.findByText(/copied "first subject" as plain text/);
  });

  test('copy failure shows a loud error, never a silent no-op', async () => {
    stubClipboard(async () => {
      throw new Error('denied');
    });
    await renderLoaded();
    await openThread();
    fireEvent.click(screen.getByLabelText('copy message from Ann Sender <ann@example.com>'));
    await screen.findByText(/copy failed -- nothing was copied/);
  });

  test('no clipboard api shows the loud error too', async () => {
    const orig = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    try {
      await renderLoaded();
      await openThread();
      fireEvent.click(screen.getByLabelText('copy message from Ann Sender <ann@example.com>'));
      await screen.findByText(/copy failed -- nothing was copied/);
    } finally {
      if (orig) Object.defineProperty(navigator, 'clipboard', orig);
      else delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });
});
