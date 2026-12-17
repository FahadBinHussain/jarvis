import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Spreadsheet } from '@/components/Spreadsheet';
import type { Workbook } from '@/lib/sheets';

const workbook: Workbook = {
  sheets: [
    {
      id: 's1',
      name: 'Test',
      columns: [
        { id: 'email', name: 'email' },
        { id: 'status', name: 'status' },
      ],
      rows: [
        { id: 'r1', cells: { email: 'a@example.com', status: 'yes' } },
        { id: 'r2', cells: { email: 'b@example.com', status: 'no' } },
      ],
    },
  ],
};

function offlineFetch(): void {
  // the cloud is down in tests: every call fails, so the grid starts
  // empty and keeps edits in a local draft.
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('network down'))),
  );
}

beforeEach(() => {
  window.localStorage.clear();
  offlineFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Spreadsheet', () => {
  it('renders the initial rows and the offline status', async () => {
    render(<Spreadsheet initial={workbook} />);
    expect(await screen.findByText('a@example.com')).toBeTruthy();
    expect(screen.getByText('b@example.com')).toBeTruthy();
    expect(await screen.findByText('saved in this browser only')).toBeTruthy();
  });

  it('edits a cell on click + enter', async () => {
    render(<Spreadsheet initial={workbook} />);
    fireEvent.click(await screen.findByText('a@example.com'));
    const input = screen.getByLabelText('edit email row 1') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'new@example.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('new@example.com')).toBeTruthy());
    expect(screen.queryByText('a@example.com')).toBeNull();
  });

  it('adds a row', async () => {
    render(<Spreadsheet initial={workbook} />);
    expect(await screen.findByText('2 of 2 rows')).toBeTruthy();
    fireEvent.click(screen.getByText('+ row'));
    expect(await screen.findByText('3 of 3 rows')).toBeTruthy();
  });

  it('searches across the sheet', async () => {
    render(<Spreadsheet initial={workbook} />);
    fireEvent.change(screen.getByLabelText('search this sheet'), { target: { value: 'b@example' } });
    expect(await screen.findByText('1 of 2 rows')).toBeTruthy();
    expect(screen.queryByText('a@example.com')).toBeNull();
    expect(screen.getByText('b@example.com')).toBeTruthy();
  });

  it('sorts by a column', async () => {
    render(<Spreadsheet initial={workbook} />);
    fireEvent.click(screen.getByLabelText('sort by email'));
    const cells = await screen.findAllByText(/@example\.com/);
    expect(cells[0]!.textContent).toBe('a@example.com');
    fireEvent.click(screen.getByLabelText('sort by email'));
    const flipped = await screen.findAllByText(/@example\.com/);
    expect(flipped[0]!.textContent).toBe('b@example.com');
  });
});

const accountsWorkbook: Workbook = {
  sheets: [
    {
      id: 's1',
      name: 'Mail Accounts',
      columns: [
        { id: 'email', name: 'email' },
        { id: 'provider', name: 'provider' },
        { id: 'status', name: 'status' },
        { id: 'enrolled', name: 'enrolled' },
        { id: 'recovery', name: 'recovery' },
      ],
      rows: [
        {
          id: 'r1',
          cells: { email: 'a@gmail.com', provider: 'gmail', status: 'active', enrolled: 'yes', recovery: 'r@x.com' },
        },
        {
          id: 'r2',
          cells: { email: 'b@outlook.com', provider: 'outlook', status: 'active', enrolled: 'no', recovery: '' },
        },
        {
          id: 'r3',
          cells: { email: 'c@gmail.com', provider: 'gmail', status: 'banned', enrolled: 'no', recovery: 'r@x.com' },
        },
      ],
    },
  ],
};

describe('Spreadsheet accounts sheet', () => {
  it('shows the counts line and the filters', async () => {
    render(<Spreadsheet initial={accountsWorkbook} />);
    expect(await screen.findByText(/total 3 · enrolled 1 · recovery 2\/3 · deleted 0 · banned 1/)).toBeTruthy();
    expect(screen.getByLabelText('filter by provider')).toBeTruthy();
    expect(screen.getByLabelText('filter by status')).toBeTruthy();
    expect(screen.getByLabelText('filter by enrollment')).toBeTruthy();
  });

  it('filters by provider and by enrollment', async () => {
    render(<Spreadsheet initial={accountsWorkbook} />);
    fireEvent.change(screen.getByLabelText('filter by provider'), { target: { value: 'gmail' } });
    expect(await screen.findByText('2 of 3 rows')).toBeTruthy();
    expect(screen.queryByText('b@outlook.com')).toBeNull();
    fireEvent.change(screen.getByLabelText('filter by enrollment'), { target: { value: 'yes' } });
    expect(await screen.findByText('1 of 3 rows')).toBeTruthy();
    expect(screen.getByText('a@gmail.com')).toBeTruthy();
  });

  it('shows no counts line or filters on a plain sheet', async () => {
    render(<Spreadsheet initial={workbook} />);
    expect(await screen.findByText('a@example.com')).toBeTruthy();
    expect(screen.queryByLabelText('filter by provider')).toBeNull();
    expect(screen.queryByText(/total 2 ·/)).toBeNull();
  });
});

// the cloud copy with a fresh enrollment: b@outlook.com flipped to
// enrolled 'yes', and a@gmail.com's status flipped to 'deleted' --
// a poll must take the first and ignore the second.
const polledWorkbook: Workbook = {
  sheets: [
    {
      ...accountsWorkbook.sheets[0]!,
      rows: accountsWorkbook.sheets[0]!.rows.map((r) =>
        r.id === 'r2'
          ? { ...r, cells: { ...r.cells, enrolled: 'yes' } }
          : r.id === 'r1'
            ? { ...r, cells: { ...r.cells, status: 'deleted' } }
            : r,
      ),
    },
  ],
};

describe('Spreadsheet enrolled auto-refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    // a hidden-tab test stubs document.hidden -- drop the own
    // property so the prototype getter is back for the next test.
    Reflect.deleteProperty(document, 'hidden');
    vi.useRealTimers();
  });

  function mockCloudFetch(put: 'ok' | 'hang') {
    let gets = 0;
    let resolvePut: ((v: { ok: boolean; json: () => Promise<unknown> }) => void) | null = null;
    const putPromise = new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
      resolvePut = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: unknown, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          return put === 'ok'
            ? Promise.resolve({ ok: true, json: async () => ({ ok: true }) })
            : putPromise;
        }
        gets += 1;
        const wb = gets === 1 ? accountsWorkbook : polledWorkbook;
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, workbook: wb }) });
      }),
    );
    return {
      getGets: () => gets,
      resolvePut: () => resolvePut?.({ ok: true, json: async () => ({ ok: true }) }),
    };
  }

  async function loadGrid() {
    render(<Spreadsheet initial={accountsWorkbook} />);
    const loaded = screen.findByText('saved to cloud');
    await vi.advanceTimersByTimeAsync(100);
    await loaded;
  }

  it('refreshes enrolled cells on a poll and leaves other cells alone', async () => {
    mockCloudFetch('ok');
    await loadGrid();
    expect(screen.getByText(/total 3 · enrolled 1 · recovery 2\/3 · deleted 0 · banned 1/)).toBeTruthy();
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(screen.getByText(/total 3 · enrolled 2 · recovery 2\/3 · deleted 0 · banned 1/)).toBeTruthy();
  });

  it('skips the poll while edits are unsaved, then refreshes after the save lands', async () => {
    const { getGets, resolvePut } = mockCloudFetch('hang');
    await loadGrid();
    // edit a status cell: the save hangs behind a PUT that never
    // resolves, so the workbook stays dirty.
    fireEvent.click(within(screen.getByRole('table')).getAllByText('active')[0]!);
    const input = screen.getByLabelText('edit status row 1') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'paused' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getGets()).toBe(1); // the 30s tick was skipped, no second GET
    expect(screen.getByText('paused')).toBeTruthy();
    expect(screen.getByText(/total 3 · enrolled 1 ·/)).toBeTruthy();
    // the save lands, the workbook is clean, and the next tick
    // refreshes the enrollment without touching the edit. the
    // resolve happens outside the timer machinery, so the advance
    // that flushes it runs inside act -- otherwise the save's
    // setState can still be pending when the tick reads the refs.
    resolvePut();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(getGets()).toBe(2);
    expect(screen.getByText(/total 3 · enrolled 2 ·/)).toBeTruthy();
    expect(screen.getByText('paused')).toBeTruthy();
  });

  it('does not poll while the tab is hidden, and refreshes on becoming visible', async () => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    const { getGets } = mockCloudFetch('ok');
    await loadGrid();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getGets()).toBe(1);
    expect(screen.getByText(/total 3 · enrolled 1 ·/)).toBeTruthy();
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    // the dispatch fires the poll outside the timer machinery, so
    // the advance that flushes it runs inside act (see above).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(getGets()).toBe(2);
    expect(screen.getByText(/total 3 · enrolled 2 ·/)).toBeTruthy();
  });
});
