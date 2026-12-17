/**
 * Mnemora -- the stories blog. a memory that returns every night.
 *
 * the list: every series with its stories, cover = the first image
 * in the story file. mobile-first: one column of full-width cards
 * on a phone, two on a tablet, three on a desktop -- the whole card
 * is the tap target, so a thumb never has to hunt for a small link.
 */

import Link from 'next/link';
import { getSeriesWithStories } from '@/lib/mnemora';

export const metadata = {
  title: 'Mnemora -- Monitor',
  description: 'Mnemora -- a memory that returns every night.',
};

function imageUrl(series: string, src: string): string {
  const file = src.replace(/^images\//, '');
  return `/api/mnemora/image/${series}/${encodeURIComponent(file)}`;
}

export default async function MnemoraPage() {
  const groups = await getSeriesWithStories();
  const total = groups.reduce((n, g) => n + g.stories.length, 0);
  return (
    <div className="mx-auto w-full max-w-6xl">
      <header className="mb-6 sm:mb-8">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Mnemora</h1>
        <p className="mt-1 text-sm text-[var(--color-ink-dim)] sm:text-base">
          একটা স্মৃতি, যেটা প্রতি রাতে ফিরে আসে — {total}টি গল্প।
        </p>
      </header>

      {groups.map(({ series, stories }) =>
        stories.length === 0 ? null : (
          <section key={series.id} aria-label={series.label} className="mb-8 sm:mb-10">
            <h2 className="mb-1 text-lg font-semibold tracking-tight sm:text-xl">{series.label}</h2>
            <p className="mb-4 text-sm text-[var(--color-ink-dim)]">{series.blurb}</p>
            <div className="grid w-full grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {stories.map((story) => (
                <Link
                  key={story.slug}
                  href={`/mnemora/${series.id}/${story.slug}`}
                  className="glass group flex min-h-[44px] w-full min-w-0 flex-col overflow-hidden transition-colors hover:border-[var(--color-accent)]"
                >
                  {story.cover ? (
                    <img
                      src={imageUrl(series.id, story.cover)}
                      alt=""
                      loading="lazy"
                      className="aspect-square h-auto w-full object-cover"
                    />
                  ) : (
                    <div className="flex aspect-square w-full items-center justify-center bg-[var(--color-panel)]">
                      <span className="text-4xl text-[var(--color-ink-dim)]">✦</span>
                    </div>
                  )}
                  <span className="flex min-h-11 items-center px-4 py-3 text-[15px] leading-snug font-medium text-[var(--color-ink)] sm:text-base">
                    {story.title}
                  </span>
                </Link>
              ))}
            </div>
          </section>
        ),
      )}
    </div>
  );
}
