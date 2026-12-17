import { describe, expect, it } from 'vitest';
import {
  accountSheetCounts,
  addColumn,
  addRow,
  addSheetToWorkbook,
  applyLiveEnrollment,
  createSheet,
  deleteColumn,
  deleteRow,
  deleteSheet,
  filterRows,
  moveColumn,
  moveRow,
  moveSheet,
  refreshEnrolledCells,
  renameColumn,
  renameSheet,
  sortRows,
  updateCell,
  validateWorkbook,
  type Workbook,
} from '@/lib/sheets';

// small inline workbook with the same shape as the old bundled seed
// (Mail Accounts + Telegram) -- the seed file is gone, so tests build
// their own fixture instead of importing one.
function seedShapedWorkbook() {
  const cols = ['email', 'provider', 'status', 'enrolled', 'recovery', 'note', 'recovery_unverified'];
  let mail = createSheet('Mail Accounts', cols);
  const id = (name: string) => mail.columns.find((c) => c.name === name)!.id;
  mail = addRow(mail, {
    [id('email')]: 'flagged@example.com',
    [id('provider')]: 'gmail',
    [id('status')]: 'active',
    [id('enrolled')]: 'yes',
    [id('recovery')]: 'recovery@example.com',
    [id('recovery_unverified')]: 'yes',
  });
  mail = addRow(mail, {
    [id('email')]: 'a@example.com',
    [id('provider')]: 'gmail',
    [id('status')]: 'banned',
    [id('enrolled')]: 'no',
    [id('recovery')]: '',
  });
  const telegram = createSheet('Telegram', ['account', 'email']);
  return { sheets: [mail, telegram] } as Workbook;
}

function twoRowSheet() {
  const s = createSheet('Test', ['email', 'status']);
  const emailCol = s.columns[0]!.id;
  const statusCol = s.columns[1]!.id;
  const withRows = addRow(addRow(s), { [emailCol]: 'b@example.com', [statusCol]: 'no' });
  const first = withRows.rows[0]!;
  const second = withRows.rows[1]!;
  return {
    sheet: updateCell(updateCell(withRows, first.id, emailCol, 'a@example.com'), first.id, statusCol, 'yes'),
    first,
    second,
    emailCol,
    statusCol,
  };
}

describe('sheet row ops', () => {
  it('adds a row with empty cells for every column', () => {
    const s = addRow(createSheet('T', ['a', 'b']));
    expect(s.rows).toHaveLength(1);
    expect(Object.keys(s.rows[0]!.cells)).toEqual(s.columns.map((c) => c.id));
    expect(Object.values(s.rows[0]!.cells)).toEqual(['', '']);
  });

  it('updates one cell and leaves the rest alone', () => {
    const { sheet, first, second, emailCol } = twoRowSheet();
    expect(sheet.rows[0]!.cells[emailCol]).toBe('a@example.com');
    expect(sheet.rows[1]!.cells[emailCol]).toBe('b@example.com');
    expect(second.cells[emailCol]).toBe('b@example.com');
    expect(first.id).not.toBe(second.id);
  });

  it('deletes a row by id', () => {
    const { sheet, first } = twoRowSheet();
    expect(deleteRow(sheet, first.id).rows).toHaveLength(1);
  });

  it('moves a row up and down, and refuses to move past the ends', () => {
    const { sheet, first, second } = twoRowSheet();
    const moved = moveRow(sheet, second.id, -1);
    expect(moved.rows[0]!.id).toBe(second.id);
    expect(moveRow(sheet, first.id, -1)).toBe(sheet);
    expect(moveRow(sheet, second.id, 1)).toBe(sheet);
  });

  it('sorts rows by a column both ways', () => {
    const { sheet, emailCol } = twoRowSheet();
    expect(sortRows(sheet.rows, emailCol, 'asc')[0]!.cells[emailCol]).toBe('a@example.com');
    expect(sortRows(sheet.rows, emailCol, 'desc')[0]!.cells[emailCol]).toBe('b@example.com');
  });

  it('filters rows across all columns', () => {
    const { sheet } = twoRowSheet();
    expect(filterRows(sheet.rows, sheet.columns, 'b@example')).toHaveLength(1);
    expect(filterRows(sheet.rows, sheet.columns, 'zzz')).toHaveLength(0);
    expect(filterRows(sheet.rows, sheet.columns, '')).toHaveLength(2);
  });
});

describe('sheet column ops', () => {
  it('adds a column and fills every row with an empty cell', () => {
    const { sheet } = twoRowSheet();
    const next = addColumn(sheet, 'recovery');
    expect(next.columns).toHaveLength(3);
    expect(next.rows.every((r) => r.cells[next.columns[2]!.id] === '')).toBe(true);
  });

  it('renames a column and refuses an empty name', () => {
    const { sheet } = twoRowSheet();
    const colId = sheet.columns[0]!.id;
    expect(renameColumn(sheet, colId, 'mail').columns[0]!.name).toBe('mail');
    expect(renameColumn(sheet, colId, '  ')).toBe(sheet);
  });

  it('deletes a column and its cells, but never the last one', () => {
    const { sheet } = twoRowSheet();
    const colId = sheet.columns[0]!.id;
    const next = deleteColumn(sheet, colId);
    expect(next.columns).toHaveLength(1);
    expect(next.rows[0]!.cells[colId]).toBeUndefined();
    expect(deleteColumn(next, next.columns[0]!.id)).toBe(next);
  });

  it('moves a column left and right', () => {
    const { sheet } = twoRowSheet();
    const first = sheet.columns[0]!.id;
    expect(moveColumn(sheet, first, 1).columns[0]!.id).not.toBe(first);
    expect(moveColumn(sheet, first, -1)).toBe(sheet);
  });
});

describe('workbook ops', () => {
  const wb: Workbook = {
    sheets: [createSheet('One', ['a']), createSheet('Two', ['a'])],
  };

  it('adds, renames, moves and deletes sheets', () => {
    const added = addSheetToWorkbook(wb, 'Three');
    expect(added.sheets).toHaveLength(3);
    const renamed = renameSheet(added, added.sheets[2]!.id, 'Tre');
    expect(renamed.sheets[2]!.name).toBe('Tre');
    const moved = moveSheet(renamed, renamed.sheets[2]!.id, -1);
    expect(moved.sheets[1]!.name).toBe('Tre');
    const deleted = deleteSheet(moved, moved.sheets[1]!.id);
    expect(deleted.sheets).toHaveLength(2);
  });

  it('refuses to delete the last sheet', () => {
    const one: Workbook = { sheets: [createSheet('Only', ['a'])] };
    expect(deleteSheet(one, one.sheets[0]!.id)).toBe(one);
  });
});

describe('validateWorkbook', () => {
  it('accepts a well-formed two-sheet workbook', () => {
    const checked = validateWorkbook(seedShapedWorkbook() as unknown);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.workbook.sheets).toHaveLength(2);
      expect(checked.workbook.sheets[0]!.name).toBe('Mail Accounts');
      expect(checked.workbook.sheets[1]!.name).toBe('Telegram');
    }
  });

  it('carries the recovery_unverified column on Mail Accounts', () => {
    const checked = validateWorkbook(seedShapedWorkbook() as unknown);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      const mail = checked.workbook.sheets[0]!;
      expect(mail.columns.map((c) => c.name)).toContain('recovery_unverified');
      // cells are keyed by column id, not name -- look the ids up.
      const unverifiedCol = mail.columns.find((c) => c.name === 'recovery_unverified')!.id;
      const emailCol = mail.columns.find((c) => c.name === 'email')!.id;
      const flagged = mail.rows.filter((r) => r.cells[unverifiedCol] === 'yes');
      expect(flagged).toHaveLength(1);
      expect(flagged[0]!.cells[emailCol]).toBe('flagged@example.com');
    }
  });

  it('rejects bad shapes', () => {
    expect(validateWorkbook(null).ok).toBe(false);
    expect(validateWorkbook({ sheets: [] }).ok).toBe(false);
    expect(validateWorkbook({ sheets: [{ id: 'x', name: 'X', columns: [], rows: [] }] }).ok).toBe(false);
    expect(
      validateWorkbook({
        sheets: [
          { id: 'x', name: 'X', columns: [{ id: 'c', name: 'c' }], rows: [{ id: 'r', cells: {} }] },
          { id: 'x', name: 'Y', columns: [{ id: 'c', name: 'c' }], rows: [] },
        ],
      }).ok,
    ).toBe(false);
  });

  it('fills missing cells with empty strings', () => {
    const checked = validateWorkbook({
      sheets: [
        {
          id: 'x',
          name: 'X',
          columns: [
            { id: 'a', name: 'a' },
            { id: 'b', name: 'b' },
          ],
          rows: [{ id: 'r', cells: { a: '1' } }],
        },
      ],
    });
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.workbook.sheets[0]!.rows[0]!.cells).toEqual({ a: '1', b: '' });
    }
  });
});

function accountsWorkbook() {
  const cols = ['email', 'provider', 'status', 'enrolled', 'recovery', 'recovery_unverified'];
  let s = createSheet('Mail Accounts', cols);
  const id = (name: string) => s.columns.find((c) => c.name === name)!.id;
  s = addRow(s, {
    [id('email')]: 'a@example.com',
    [id('enrolled')]: 'no',
    [id('status')]: 'active',
    [id('recovery')]: 'r@example.com',
  });
  s = addRow(s, {
    [id('email')]: 'b@example.com',
    [id('enrolled')]: 'yes',
    [id('status')]: 'deleted',
    [id('recovery')]: '',
  });
  s = addRow(s, {
    [id('email')]: 'c@example.com',
    [id('enrolled')]: 'unknown',
    [id('status')]: 'banned',
    [id('recovery')]: 'r@example.com',
    [id('recovery_unverified')]: 'yes',
  });
  s = addRow(s, { [id('enrolled')]: 'yes' });
  const other = createSheet('Telegram', ['account', 'email']);
  return { wb: { sheets: [s, other] } as Workbook, id };
}

describe('applyLiveEnrollment', () => {
  it('flips enrolled to the live set, case-insensitive, and leaves the rest alone', () => {
    const { wb, id } = accountsWorkbook();
    const out = applyLiveEnrollment(wb, new Set(['a@example.com', 'C@EXAMPLE.COM']));
    const rows = out.sheets[0]!.rows;
    expect(rows[0]!.cells[id('enrolled')]).toBe('yes'); // was no
    expect(rows[1]!.cells[id('enrolled')]).toBe('no'); // was yes
    expect(rows[2]!.cells[id('enrolled')]).toBe('yes'); // was unknown
    expect(rows[3]!.cells[id('enrolled')]).toBe('yes'); // no email: untouched
    expect(out.sheets[1]).toBe(wb.sheets[1]); // other sheets untouched
    expect(out.sheets[0]).not.toBe(wb.sheets[0]);
  });

  it('leaves a workbook without an accounts sheet alone', () => {
    const wb: Workbook = { sheets: [createSheet('Plain', ['a'])] };
    expect(applyLiveEnrollment(wb, new Set(['a@example.com']))).toEqual(wb);
  });
});

describe('refreshEnrolledCells', () => {
  it('copies enrolled cells from the cloud workbook and leaves everything else alone', () => {
    const { wb, id } = accountsWorkbook();
    const cloud: Workbook = {
      sheets: wb.sheets.map((s, i) =>
        i === 0
          ? {
              ...s,
              rows: [
                { ...s.rows[0]!, cells: { ...s.rows[0]!.cells, [id('enrolled')]: 'yes' } },
                {
                  ...s.rows[1]!,
                  cells: { ...s.rows[1]!.cells, [id('enrolled')]: 'no', [id('status')]: 'active' },
                },
                ...s.rows.slice(2),
                { id: 'r-new', cells: { [id('email')]: 'new@example.com', [id('enrolled')]: 'yes' } },
              ],
            }
          : s,
      ),
    };
    const out = refreshEnrolledCells(wb, cloud);
    const rows = out.sheets[0]!.rows;
    expect(rows[0]!.cells[id('enrolled')]).toBe('yes'); // was no
    expect(rows[1]!.cells[id('enrolled')]).toBe('no'); // was yes
    expect(rows[1]!.cells[id('status')]).toBe('deleted'); // the cloud's status change is ignored
    expect(rows[2]!.cells[id('enrolled')]).toBe('unknown'); // untouched
    expect(rows).toHaveLength(4); // the cloud's extra row is not added
    expect(out.sheets).toHaveLength(2); // no new sheets
    expect(out.sheets[1]).toBe(wb.sheets[1]); // the Telegram sheet is untouched
  });

  it('returns the same workbook when nothing changed', () => {
    const { wb } = accountsWorkbook();
    expect(refreshEnrolledCells(wb, wb)).toBe(wb);
  });

  it('leaves a workbook without an accounts sheet alone', () => {
    const wb: Workbook = { sheets: [createSheet('Plain', ['a'])] };
    expect(refreshEnrolledCells(wb, wb)).toBe(wb);
  });
});

describe('accountSheetCounts', () => {
  it('counts total / enrolled / recovery / deleted / banned / unverified', () => {
    const { wb } = accountsWorkbook();
    expect(accountSheetCounts(wb.sheets[0]!)).toEqual({
      total: 4,
      enrolled: 2,
      withRecovery: 2,
      deleted: 1,
      banned: 1,
      unverified: 1,
    });
  });

  it('returns null for a sheet without the account columns', () => {
    expect(accountSheetCounts(createSheet('Plain', ['a']))).toBeNull();
  });
});
