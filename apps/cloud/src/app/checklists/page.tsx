/**
 * Checklists -- the user's own generalized checklists, one per
 * project, starting with the Android app checklist. duplicate a
 * checklist to reuse it for another project, then rename it and
 * edit its entries -- nothing here is hardcoded beyond the seed.
 *
 * the seed is bundled at build time
 * (src/data/checklists-seed.json: Android app checklist, OTA
 * updates + User data collection, from the server-enforced update
 * floor recipe and the data-collection rules used across his apps).
 * the component loads the cloud copy from /api/checklists when it
 * can; until the 0008 tables exist the seed + a local draft is the
 * fallback, same as Sheets.
 */

import seedData from '@/data/checklists-seed.json';
import { Checklists } from '@/components/Checklists';
import { collectionProgress, validateCollection } from '@/lib/checklists';

export const metadata = {
  title: 'Checklists -- Monitor',
  description: 'Generalized checklists, one per project: entries with sub-entries, checkable, duplicable.',
};

export default function ChecklistsPage() {
  const checked = validateCollection(seedData as unknown);
  if (!checked.ok) {
    throw new Error(`checklists seed data is invalid: ${checked.error}`);
  }
  const collection = checked.collection;
  const progress = collectionProgress(collection);

  return (
    <div className="mx-auto w-full max-w-6xl">
      <header className="mb-6 sm:mb-8">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Checklists</h1>
        <p className="mt-1 text-sm text-[var(--color-ink-dim)] sm:text-base">
          one generalized checklist per project — {collection.checklists.length} checklist
          {collection.checklists.length === 1 ? '' : 's'}, {progress.done} of {progress.total} items
          done. duplicate one to reuse it, rename it, edit its entries.
        </p>
        <p className="mt-3 rounded-xl border border-[var(--color-line)] bg-[var(--color-panel)] px-4 py-3 text-sm leading-relaxed text-[var(--color-ink-dim)]">
          the Android app checklist is the standard — OTA updates and user data collection, with
          the sub-items each of them needs. it is the template the other apps get designed
          from, so keep its wording standard and duplicate it per project instead of editing
          the original into something else.
        </p>
      </header>

      <Checklists initial={collection} />
    </div>
  );
}
