/**
 * Mnemora reader: one story, full, images mid-story exactly where
 * the markdown embeds them. static -- generateStaticParams covers
 * every story at build time, so the page is plain html and the only
 * runtime request is the auth-checked image route.
 *
 * mobile-first: a narrow measure (max-w-2xl), 17px bengali body with
 * generous line height, images at full width, and a back link with a
 * 44px tap target.
 */

import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getSeriesWithStories, getStory, SERIES } from '@/lib/mnemora';
import { parseStoryMarkdown, renderBlocks } from '@/lib/mnemora-render';

export async function generateStaticParams(): Promise<{ series: string; story: string }[]> {
  const groups = await getSeriesWithStories();
  return groups.flatMap(({ series, stories }) => stories.map((s) => ({ series: series.id, story: s.slug })));
}

export default async function MnemoraStoryPage({
  params,
}: {
  params: Promise<{ series: string; story: string }>;
}) {
  const { series, story: slug } = await params;
  const story = await getStory(series, slug);
  if (!story) notFound();
  const label = SERIES.find((s) => s.id === series)?.label ?? series;
  const blocks = parseStoryMarkdown(story.body);
  const imageUrl = (src: string) =>
    `/api/mnemora/image/${series}/${encodeURIComponent(src.replace(/^images\//, ''))}`;

  return (
    <div className="mx-auto w-full max-w-2xl">
      <Link
        href="/mnemora"
        className="mb-5 inline-flex min-h-11 items-center rounded-full border border-[var(--color-line)] px-4 py-2 text-sm text-[var(--color-ink-dim)] transition-colors hover:text-[var(--color-ink)]"
      >
        ← Mnemora
      </Link>
      <header className="mb-6 sm:mb-8">
        <p className="mb-1 text-xs tracking-wide text-[var(--color-ink-dim)] uppercase">{label}</p>
        <h1 className="text-xl leading-snug font-semibold tracking-tight text-balance sm:text-2xl">
          {story.title}
        </h1>
      </header>
      <article lang="bn" className="w-full min-w-0 space-y-5">
        {renderBlocks(blocks, imageUrl)}
      </article>
      <footer className="mt-10 border-t border-[var(--color-line)] pt-5">
        <Link
          href="/mnemora"
          className="inline-flex min-h-11 items-center rounded-full border border-[var(--color-line)] px-4 py-2 text-sm text-[var(--color-ink-dim)] transition-colors hover:text-[var(--color-ink)]"
        >
          ← সব গল্প
        </Link>
      </footer>
    </div>
  );
}
