import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryMock = vi.fn();
vi.mock('pg', () => ({
  // Pool is constructed with `new` -- the mock must be a class, not
  // an arrow function (vi.fn with an arrow impl throws "not a
  // constructor" at `new Pool(...)`).
  Pool: class {
    query = queryMock;
  },
}));

process.env.DATABASE_URL = 'postgres://localhost:5432/postgres';

import { getEnrolledEmails, loadWorkbook } from '@/lib/sheets-db';

describe('loadWorkbook with object-form jsonb (pg driver)', () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it('reads columns + cells the driver already parsed', async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'telegram',
            name: 'Telegram',
            position: 0,
            columns: [
              { id: 'c1', name: 'account' },
              { id: 'c2', name: 'recovery' },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'tg-1',
            sheet_id: 'telegram',
            row_index: 0,
            data: { c1: 'test-account-1', c2: 'recovery@example.com' },
          },
        ],
      });
    const wb = await loadWorkbook();
    expect(wb.sheets[0]!.columns.map((c) => c.name)).toEqual(['account', 'recovery']);
    expect(wb.sheets[0]!.rows[0]!.cells).toEqual({
      c1: 'test-account-1',
      c2: 'recovery@example.com',
    });
  });

  it('still reads string-form jsonb', async () => {
    queryMock
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'telegram',
            name: 'Telegram',
            position: 0,
            columns: JSON.stringify([{ id: 'c1', name: 'account' }]),
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'tg-1',
            sheet_id: 'telegram',
            row_index: 0,
            data: JSON.stringify({ c1: 'test-account-1' }),
          },
        ],
      });
    const wb = await loadWorkbook();
    expect(wb.sheets[0]!.columns.map((c) => c.name)).toEqual(['account']);
    expect(wb.sheets[0]!.rows[0]!.cells).toEqual({ c1: 'test-account-1' });
  });
});

describe('getEnrolledEmails', () => {
  beforeEach(() => {
    queryMock.mockReset();
  });

  it('returns the accounts table as a lowercase set', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ email: 'A@Example.com' }, { email: 'b@example.com' }, { email: '   ' }],
    });
    const set = await getEnrolledEmails();
    expect(set).toEqual(new Set(['a@example.com', 'b@example.com']));
    expect(queryMock).toHaveBeenCalledWith('SELECT email FROM accounts');
  });
});
