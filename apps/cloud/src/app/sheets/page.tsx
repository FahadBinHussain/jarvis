/**
 * Sheets -- the user's own editable spreadsheet, like his accounts
 * Google Sheet with just the basic features: edit any cell, add or
 * delete rows and columns, rename and reorder them, sort, search, and
 * keep several sheets in tabs. he arranges it himself -- this page
 * never imposes a layout.
 *
 * there is no bundled copy of the data anymore: the workbook lives
 * only in the Supabase sheets tables, and the grid loads it from
 * /api/sheets when it can. the Mail Accounts sheet IS the mail table
 * -- enrolled there is live from the mail engine, and its counts +
 * filters live on the sheet itself, so there is no separate Accounts
 * tab anymore. when the cloud is down the grid starts empty and says
 * so loudly, never showing stale data.
 */

import { Spreadsheet } from '@/components/Spreadsheet';
import type { Workbook } from '@/lib/sheets';

export const metadata = {
  title: 'Sheets -- Monitor',
  description: 'An editable spreadsheet: mail accounts, Telegram accounts, and any sheet you add.',
};

export default function SheetsPage() {
  // empty until the grid loads the cloud copy client-side -- the
  // database is the only copy, so nothing is bundled here.
  const workbook: Workbook = { sheets: [] };

  return (
    <div className="mx-auto w-full max-w-6xl">
      <header className="mb-6 sm:mb-8">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Sheets</h1>
        <p className="mt-1 text-sm text-[var(--color-ink-dim)] sm:text-base">
          your spreadsheet — edit any cell, add rows and columns, rearrange it however you need.
        </p>
        <p className="mt-3 rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-3 text-sm leading-relaxed text-[var(--color-ink-dim)]">
          the Mail Accounts sheet is the mail table — enrolled is live from the
          mail engine, so it always shows the current state — and the Telegram sheet comes from
          the live vault (4 accounts, bots excluded).
        </p>
      </header>

      <Spreadsheet initial={workbook} />
    </div>
  );
}
