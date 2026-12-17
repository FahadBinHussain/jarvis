/**
 * the spreadsheet model, client side: the same pure helpers the api
 * uses (ported from Wopr `monitor/apps/cloud/src/lib/sheets.ts`).
 * a workbook is a list of sheets; a sheet is columns plus rows whose
 * cells are plain strings keyed by column id. no formulas, no sharing.
 * everything here is pure (input in, new value out, no mutation), so
 * the grid component stays a thin shell over these helpers. the api
 * reuses validateWorkbook to reject malformed payloads.
 */



// ---------------------------------------------------------------- model ---

export interface SheetColumn {
  id: string;
  name: string;
}

export interface SheetRow {
  id: string;
  cells: Record<string, string>;
}

export interface Sheet {
  id: string;
  name: string;
  columns: SheetColumn[];
  rows: SheetRow[];
}

export interface Workbook {
  sheets: Sheet[];
}

function uid(prefix: string): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

export function newRowId(): string {
  return uid('row');
}

export function newColumnId(): string {
  return uid('col');
}

export function newSheetId(): string {
  return uid('sheet');
}

export function createSheet(name: string, columnNames: string[]): Sheet {
  return {
    id: newSheetId(),
    name: name.trim() === '' ? 'Sheet' : name.trim(),
    columns: columnNames.map((n) => ({ id: newColumnId(), name: n })),
    rows: [],
  };
}

export function addRow(sheet: Sheet, values: Record<string, string> = {}): Sheet {
  const cells: Record<string, string> = {};
  for (const c of sheet.columns) cells[c.id] = values[c.id] ?? '';
  return { ...sheet, rows: [...sheet.rows, { id: newRowId(), cells }] };
}

export function deleteRow(sheet: Sheet, rowId: string): Sheet {
  return { ...sheet, rows: sheet.rows.filter((r) => r.id !== rowId) };
}

export function moveRow(sheet: Sheet, rowId: string, dir: -1 | 1): Sheet {
  const i = sheet.rows.findIndex((r) => r.id === rowId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= sheet.rows.length) return sheet;
  const rows = [...sheet.rows];
  [rows[i], rows[j]] = [rows[j]!, rows[i]!];
  return { ...sheet, rows };
}

export function updateCell(sheet: Sheet, rowId: string, colId: string, value: string): Sheet {
  return {
    ...sheet,
    rows: sheet.rows.map((r) =>
      r.id === rowId ? { ...r, cells: { ...r.cells, [colId]: value } } : r,
    ),
  };
}

export function addColumn(sheet: Sheet, name: string): Sheet {
  const col: SheetColumn = {
    id: newColumnId(),
    name: name.trim() === '' ? `column ${sheet.columns.length + 1}` : name.trim(),
  };
  return {
    ...sheet,
    columns: [...sheet.columns, col],
    rows: sheet.rows.map((r) => ({ ...r, cells: { ...r.cells, [col.id]: '' } })),
  };
}

export function renameColumn(sheet: Sheet, colId: string, name: string): Sheet {
  if (name.trim() === '') return sheet;
  return {
    ...sheet,
    columns: sheet.columns.map((c) => (c.id === colId ? { ...c, name: name.trim() } : c)),
  };
}

export function deleteColumn(sheet: Sheet, colId: string): Sheet {
  if (sheet.columns.length <= 1) return sheet;
  return {
    ...sheet,
    columns: sheet.columns.filter((c) => c.id !== colId),
    rows: sheet.rows.map((r) => {
      const cells = { ...r.cells };
      delete cells[colId];
      return { ...r, cells };
    }),
  };
}

export function moveColumn(sheet: Sheet, colId: string, dir: -1 | 1): Sheet {
  const i = sheet.columns.findIndex((c) => c.id === colId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= sheet.columns.length) return sheet;
  const columns = [...sheet.columns];
  [columns[i], columns[j]] = [columns[j]!, columns[i]!];
  return { ...sheet, columns };
}

export function addSheetToWorkbook(wb: Workbook, name: string): Workbook {
  return { sheets: [...wb.sheets, createSheet(name, ['column 1'])] };
}

export function renameSheet(wb: Workbook, sheetId: string, name: string): Workbook {
  if (name.trim() === '') return wb;
  return {
    sheets: wb.sheets.map((s) => (s.id === sheetId ? { ...s, name: name.trim() } : s)),
  };
}

/** the last sheet cannot be deleted -- a workbook always has one. */
export function deleteSheet(wb: Workbook, sheetId: string): Workbook {
  if (wb.sheets.length <= 1) return wb;
  return { sheets: wb.sheets.filter((s) => s.id !== sheetId) };
}

export function moveSheet(wb: Workbook, sheetId: string, dir: -1 | 1): Workbook {
  const i = wb.sheets.findIndex((s) => s.id === sheetId);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= wb.sheets.length) return wb;
  const sheets = [...wb.sheets];
  [sheets[i], sheets[j]] = [sheets[j]!, sheets[i]!];
  return { sheets };
}

export function sortRows(rows: SheetRow[], colId: string, dir: 'asc' | 'desc'): SheetRow[] {
  const sorted = [...rows].sort((a, b) => {
    const av = (a.cells[colId] ?? '').toLowerCase();
    const bv = (b.cells[colId] ?? '').toLowerCase();
    if (av < bv) return -1;
    if (av > bv) return 1;
    return 0;
  });
  return dir === 'asc' ? sorted : sorted.reverse();
}

export function filterRows(rows: SheetRow[], columns: SheetColumn[], query: string): SheetRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter((r) =>
    columns.some((c) => (r.cells[c.id] ?? '').toLowerCase().includes(needle)),
  );
}

/**
 * a column by its display name, case-insensitive -- the grid lets the
 * user rename columns, so the accounts features below key off the
 * names, not the ids.
 */
function columnByName(sheet: Sheet, name: string): SheetColumn | undefined {
  return sheet.columns.find((c) => c.name.toLowerCase() === name);
}

/** a sheet is the accounts sheet when it carries the mail-account columns. */
export function isAccountSheet(sheet: Sheet): boolean {
  return columnByName(sheet, 'email') !== undefined && columnByName(sheet, 'enrolled') !== undefined;
}

/**
 * live enrollment, derived -- never stored as a fact of its own.
 * `enrolled` is the engine's `accounts` table (one row per enrolled
 * mailbox): a row whose email is in that set is 'yes', any other
 * addressed row is 'no'. rows without an email keep whatever they
 * had. rows already correct keep their identity, so an overlay that
 * changes nothing does not mark the workbook dirty.
 */
export function applyLiveEnrollment(workbook: Workbook, enrolled: ReadonlySet<string>): Workbook {
  // normalize the set here too, so a caller passing raw engine emails
  // (any case) gets the same answer as a lowercase set.
  const live = new Set([...enrolled].map((e) => e.trim().toLowerCase()));
  return {
    sheets: workbook.sheets.map((sheet) => {
      const emailCol = columnByName(sheet, 'email');
      const enrolledCol = columnByName(sheet, 'enrolled');
      if (!emailCol || !enrolledCol) return sheet;
      return {
        ...sheet,
        rows: sheet.rows.map((r) => {
          const email = (r.cells[emailCol.id] ?? '').trim().toLowerCase();
          if (email === '') return r;
          const value = live.has(email) ? 'yes' : 'no';
          if ((r.cells[enrolledCol.id] ?? '') === value) return r;
          return { ...r, cells: { ...r.cells, [enrolledCol.id]: value } };
        }),
      };
    }),
  };
}

/**
 * enrolled refresh for the open grid: lay the `enrolled` cells of a
 * freshly fetched cloud workbook over the workbook on screen, matched
 * by sheet id + row id. only enrolled cells move -- every other cell,
 * every row and every sheet stays exactly as the user has it, so a
 * poll can never clobber an edit, resurrect a deleted row, or show a
 * row that only exists in another tab. only the accounts sheet is
 * touched: on any other sheet `enrolled` is the user's own data, not
 * the engine's fact. returns the same workbook when nothing changed,
 * so a no-op poll does not re-render or mark anything dirty.
 */
export function refreshEnrolledCells(local: Workbook, cloud: Workbook): Workbook {
  let changed = false;
  const sheets = local.sheets.map((sheet) => {
    if (!isAccountSheet(sheet)) return sheet;
    const enrolledCol = columnByName(sheet, 'enrolled');
    const cloudSheet = cloud.sheets.find((s) => s.id === sheet.id);
    if (!enrolledCol || !cloudSheet || !isAccountSheet(cloudSheet)) return sheet;
    const cloudEnrolledCol = columnByName(cloudSheet, 'enrolled');
    if (!cloudEnrolledCol) return sheet;
    const rows = sheet.rows.map((r) => {
      const cloudRow = cloudSheet.rows.find((cr) => cr.id === r.id);
      if (!cloudRow) return r;
      const value = cloudRow.cells[cloudEnrolledCol.id] ?? '';
      if ((r.cells[enrolledCol.id] ?? '') === value) return r;
      changed = true;
      return { ...r, cells: { ...r.cells, [enrolledCol.id]: value } };
    });
    if (!rows.some((r, i) => r !== sheet.rows[i])) return sheet;
    return { ...sheet, rows };
  });
  if (!changed) return local;
  return { sheets };
}

export interface AccountSheetCounts {
  total: number;
  enrolled: number;
  withRecovery: number;
  deleted: number;
  banned: number;
  unverified: number;
}

/**
 * the old Accounts tab's header line, computed from the sheet itself:
 * total / enrolled / with-recovery / deleted / banned / unverified
 * recovery. null for any sheet that is not the accounts sheet.
 */
export function accountSheetCounts(sheet: Sheet): AccountSheetCounts | null {
  const enrolledCol = columnByName(sheet, 'enrolled');
  if (!columnByName(sheet, 'email') || !enrolledCol) return null;
  const statusCol = columnByName(sheet, 'status');
  const recoveryCol = columnByName(sheet, 'recovery');
  const unverifiedCol = columnByName(sheet, 'recovery_unverified');
  let enrolled = 0;
  let withRecovery = 0;
  let deleted = 0;
  let banned = 0;
  let unverified = 0;
  for (const r of sheet.rows) {
    if ((r.cells[enrolledCol.id] ?? '').trim().toLowerCase() === 'yes') enrolled++;
    if (recoveryCol && (r.cells[recoveryCol.id] ?? '').trim() !== '') withRecovery++;
    const status = statusCol ? (r.cells[statusCol.id] ?? '').trim().toLowerCase() : '';
    if (status === 'deleted') deleted++;
    if (status === 'banned') banned++;
    if (unverifiedCol && (r.cells[unverifiedCol.id] ?? '').trim().toLowerCase() === 'yes') unverified++;
  }
  return { total: sheet.rows.length, enrolled, withRecovery, deleted, banned, unverified };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/**
 * strict shape check for anything claiming to be a workbook (api
 * payload, local draft). caps size so a bad payload cannot flood
 * the db: 50 sheets, 100 columns, 5000 rows per sheet, 2000 chars per
 * cell. returns the normalized workbook (cells coerced to strings,
 * missing cells filled with '').
 */
export function validateWorkbook(v: unknown): { ok: true; workbook: Workbook } | { ok: false; error: string } {
  if (!isRecord(v) || !Array.isArray(v.sheets)) return { ok: false, error: 'workbook must have a sheets array' };
  if (v.sheets.length === 0) return { ok: false, error: 'workbook must have at least one sheet' };
  if (v.sheets.length > 50) return { ok: false, error: 'workbook has more than 50 sheets' };
  const sheets: Sheet[] = [];
  const sheetIds = new Set<string>();
  for (const raw of v.sheets) {
    if (!isRecord(raw)) return { ok: false, error: 'each sheet must be an object' };
    if (!isNonEmptyString(raw.id) || !isNonEmptyString(raw.name)) {
      return { ok: false, error: 'each sheet needs an id and a name' };
    }
    if (sheetIds.has(raw.id)) return { ok: false, error: `duplicate sheet id ${raw.id}` };
    sheetIds.add(raw.id);
    if (!Array.isArray(raw.columns) || raw.columns.length === 0 || raw.columns.length > 100) {
      return { ok: false, error: `sheet ${raw.name} must have 1-100 columns` };
    }
    const columns: SheetColumn[] = [];
    const colIds = new Set<string>();
    for (const rc of raw.columns) {
      if (!isRecord(rc) || !isNonEmptyString(rc.id) || !isNonEmptyString(rc.name)) {
        return { ok: false, error: `sheet ${raw.name} has a column without id/name` };
      }
      if (colIds.has(rc.id)) return { ok: false, error: `duplicate column id ${rc.id}` };
      colIds.add(rc.id);
      columns.push({ id: rc.id, name: rc.name });
    }
    if (!Array.isArray(raw.rows) || raw.rows.length > 5000) {
      return { ok: false, error: `sheet ${raw.name} must have 0-5000 rows` };
    }
    const rows: SheetRow[] = [];
    const rowIds = new Set<string>();
    for (const rr of raw.rows) {
      if (!isRecord(rr) || !isNonEmptyString(rr.id) || !isRecord(rr.cells)) {
        return { ok: false, error: `sheet ${raw.name} has a row without id/cells` };
      }
      if (rowIds.has(rr.id)) return { ok: false, error: `duplicate row id ${rr.id}` };
      rowIds.add(rr.id);
      const cells: Record<string, string> = {};
      for (const c of columns) {
        const val = rr.cells[c.id];
        if (val === undefined || val === null) {
          cells[c.id] = '';
        } else if (typeof val === 'string') {
          if (val.length > 2000) return { ok: false, error: `cell too long in sheet ${raw.name}` };
          cells[c.id] = val;
        } else {
          cells[c.id] = String(val);
        }
      }
      rows.push({ id: rr.id, cells });
    }
    sheets.push({ id: raw.id, name: raw.name, columns, rows });
  }
  return { ok: true, workbook: { sheets } };
}
