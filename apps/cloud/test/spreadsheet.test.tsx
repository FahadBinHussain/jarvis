import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  // the cloud is down in tests: every call fails, so the grid falls
  // back to the seed and keeps edits in a local draft.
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
  it('renders the seed rows and the offline status', async () => {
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
