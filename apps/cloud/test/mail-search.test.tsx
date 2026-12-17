import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

/**
 * the 6080ae7 guard for the mail page: that commit deleted the search
 * box, the debounced query, the search-mode header/empty state AND the
 * load-more paging -- and the shell kept deploying with a search-less
 * inbox because nothing asserted those features exist. these tests
 * render the real page (fetch stubbed) and pin all of it, plus the
 * gmail/outlook header split, so the next revert fails here first.
 */

import MailsPage from '@/app/mails/page';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/** fetch stub: mail answers from `mailFor(url)`, accounts are fixed. */
function stubFetch(mailFor: (url: string) => Record<string, unknown>) {
  const calls: string[] = [];
  const fetchMock = vi.fn(async (input: string) => {
    calls.push(input);
    if (input.includes('/api/engine/accounts')) {
      return { ok: true, json: async () => ACCOUNTS };
    }
    return { ok: true, json: async () => mailFor(input) };
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, mailUrls: () => calls.filter((u) => u.includes('/api/engine/mail')) };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function renderLoaded(mailFor: (url: string) => Record<string, unknown> = () => mailBody()) {
  const stub = stubFetch(mailFor);
  render(<MailsPage />);
  await screen.findByText('first subject');
  return stub;
}

describe('mail search', () => {
  test('search box renders', async () => {
    await renderLoaded();
    expect(screen.getByRole('search')).toBeTruthy();
    const input = screen.getByLabelText('search mail') as HTMLInputElement;
    expect(input.placeholder).toContain('search mail');
  });

  test('typing searches on a short pause (debounced, not per keystroke)', async () => {
    const { mailUrls } = await renderLoaded();
    const input = screen.getByLabelText('search mail') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'invoice' } });
    await sleep(200);
    expect(mailUrls().some((u) => u.includes('q=invoice'))).toBe(false);
    await sleep(400);
    expect(mailUrls().some((u) => u.includes('q=invoice'))).toBe(true);
  });

  test('enter searches immediately, without waiting for the pause', async () => {
    const { mailUrls } = await renderLoaded();
    const input = screen.getByLabelText('search mail') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'invoice' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(mailUrls().some((u) => u.includes('q=invoice'))).toBe(true), { timeout: 200 });
  });

  test('search-mode header names the query and the scope', async () => {
    await renderLoaded((url) =>
      url.includes('q=invoice')
        ? mailBody({ stacks: [stack('t9', 'invoice 42')], stackTotal: 1, query: 'invoice' })
        : mailBody(),
    );
    const input = screen.getByLabelText('search mail') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'invoice' } });
    fireEvent.submit(screen.getByRole('search'));
    await screen.findByText('invoice 42');
    expect(screen.getByText(/conversations matching "invoice" -- all accounts -- spam \+ trash not searched/)).toBeTruthy();
  });

  test('empty search results say so, with what search covers', async () => {
    await renderLoaded((url) =>
      url.includes('q=zzz')
        ? mailBody({ stacks: [], stackTotal: 0, total: 0, query: 'zzz' })
        : mailBody(),
    );
    const input = screen.getByLabelText('search mail') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'zzz' } });
    fireEvent.submit(screen.getByRole('search'));
    await screen.findByText(/no conversations match "zzz" in the mirror/);
    expect(screen.getByText(/search covers subject, sender, recipients, snippet/)).toBeTruthy();
  });

  test('clear button empties the box and drops the query', async () => {
    const { mailUrls } = await renderLoaded();
    const input = screen.getByLabelText('search mail') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'invoice' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(mailUrls().some((u) => u.includes('q=invoice'))).toBe(true));
    fireEvent.click(screen.getByLabelText('clear search'));
    expect((screen.getByLabelText('search mail') as HTMLInputElement).value).toBe('');
    await waitFor(() => {
      const urls = mailUrls();
      expect(urls.length).toBeGreaterThan(0);
      expect(urls[urls.length - 1]).not.toContain('q=');
    });
  });

  test('folder tabs pause while searching', async () => {
    await renderLoaded();
    const input = screen.getByLabelText('search mail') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'invoice' } });
    fireEvent.submit(screen.getByRole('search'));
    await waitFor(() => expect(screen.getByRole('tablist', { name: 'folder' }).getAttribute('aria-disabled')).toBe('true'));
  });
});

describe('mail load-more + header', () => {
  test('load more appends the next page and dedupes a shifted window', async () => {
    await renderLoaded((url) => {
      if (url.includes('offset=1')) {
        return mailBody({
          stacks: [stack('t1', 'first subject'), stack('t2', 'second subject')],
          stackTotal: 2,
          offset: 1,
          hasMore: false,
        });
      }
      return mailBody({ stackTotal: 2, hasMore: true });
    });
    fireEvent.click(screen.getByText('load more conversations'));
    await screen.findByText('second subject');
    expect(screen.getAllByText('first subject')).toHaveLength(1);
    expect(screen.queryByText('load more conversations')).toBeNull();
  });

  test('no load-more button when there is nothing more', async () => {
    await renderLoaded();
    expect(screen.queryByText('load more conversations')).toBeNull();
  });

  test('header keeps the gmail/outlook split', async () => {
    await renderLoaded();
    expect(screen.getByText(/1 conversations -- 2 accounts \(1 gmail, 1 outlook\) -- served from the mirror/)).toBeTruthy();
  });
});
