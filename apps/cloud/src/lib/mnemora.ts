/**
 * Mnemora content: the story library, read at BUILD time from the
 * synced content dir (scripts/mnemora-sync.mjs copies stories/ there
 * before `next build`). the pages are static -- generateStaticParams
 * enumerates every story, so the markdown is baked into the build and
 * no request ever touches the filesystem or the github api at runtime.
 *
 * a missing content dir is a build failure, not an empty tab: the
 * sync script already exits 1 when stories/ is gone, and this throws
 * too if the dir still isn't there, so a broken sync can never ship
 * a Mnemora tab with nothing in it.
 *
 * only real stories are listed: the sync already skips README /
 * CHARACTER / FUTURE / *-outline.md, and this only ever reads *.md
 * files the sync copied.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

export const CONTENT_DIR = path.join(process.cwd(), 'src', 'content', 'mnemora');

export interface Series {
  id: string;
  /** bengali label shown in the tab. */
  label: string;
  /** one line about the series, shown under the label. */
  blurb: string;
}

export const SERIES: readonly Series[] = [
  { id: 'lep', label: 'লেপ', blurb: 'শীতের লেপ, আম্মুর গন্ধ, আর একটা শীত যেটা অন্য শীতগুলোর মতো না।' },
  { id: 'riya', label: 'রিয়া', blurb: 'বৃষ্টির রাতে রিয়া ভাবি — আর যারা আসে যায়।' },
  {
    id: 'dairy-milk',
    label: 'ডেইরি মিল্ক',
    blurb: 'ডেইরি মিল্ক, রাতের অন্ধকার, আর না-বলা কথা।',
  },
  { id: 'standalone', label: 'একক গল্প', blurb: 'একা একা গল্প — ট্রেন, বৃষ্টি, অচেনা মুখ।' },
];

export interface StoryMeta {
  series: string;
  slug: string;
  title: string;
  /** first image in the story, as its `images/<file>.png` path. */
  cover: string | null;
}

/** the two stories whose files carry no bold title line -- the rest
 *  open with `**title**` and that line is the title. */
const TITLE_OVERRIDES: Record<string, string> = {
  'ammur-dudh': 'আম্মুর দুধ',
  'dairy-milk-raat': 'ডেইরি মিল্কের রাত',
};

/** title = the file's opening `**bold**` line, else the override,
 *  else the slug prettified. pure, so the tests can cover it without
 *  touching the filesystem. */
export function extractTitle(md: string, slug: string): string {
  const first = md.split('\n').find((l) => l.trim().length > 0) ?? '';
  const m = /^\*\*(.+)\*\*$/.exec(first.trim());
  const title = m?.[1]?.trim();
  if (title) return title;
  return TITLE_OVERRIDES[slug] ?? slug.replace(/-/g, ' ');
}

/** first `images/<file>.png` reference in the file, or null. */
export function extractCover(md: string): string | null {
  const m = /images\/([A-Za-z0-9][A-Za-z0-9._-]*\.png)/.exec(md);
  const file = m?.[1];
  return file ? `images/${file}` : null;
}

/** the body without the opening `**title**` line -- the reader page
 *  renders its own h1, so the title line never shows twice. */
export function stripTitle(md: string): string {
  const lines = md.split('\n');
  const idx = lines.findIndex((l) => l.trim().length > 0);
  const first = idx >= 0 ? lines[idx] : undefined;
  if (first && /^\*\*.+\*\*$/.test(first.trim())) {
    lines.splice(idx, 1);
  }
  return lines.join('\n');
}

async function assertContentDir(): Promise<void> {
  let stat = null;
  try {
    stat = await fs.stat(CONTENT_DIR);
  } catch {
    stat = null;
  }
  if (!stat?.isDirectory()) {
    throw new Error(
      `[mnemora] content dir missing: ${CONTENT_DIR} -- run \`pnpm mnemora:sync\` (prebuild does this).`,
    );
  }
}

async function storyFiles(series: string): Promise<string[]> {
  const dir = path.join(CONTENT_DIR, series);
  let entries: string[] = [];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  return entries.filter((f) => f.endsWith('.md')).sort();
}

export async function getSeriesWithStories(): Promise<{ series: Series; stories: StoryMeta[] }[]> {
  await assertContentDir();
  const out: { series: Series; stories: StoryMeta[] }[] = [];
  for (const series of SERIES) {
    const stories: StoryMeta[] = [];
    for (const file of await storyFiles(series.id)) {
      const slug = file.replace(/\.md$/, '');
      const md = await fs.readFile(path.join(CONTENT_DIR, series.id, file), 'utf8');
      stories.push({ series: series.id, slug, title: extractTitle(md, slug), cover: extractCover(md) });
    }
    out.push({ series, stories });
  }
  return out;
}

export interface Story extends StoryMeta {
  /** body markdown, title line stripped, ready for the renderer. */
  body: string;
}

export async function getStory(series: string, slug: string): Promise<Story | null> {
  await assertContentDir();
  if (!SERIES.some((s) => s.id === series) || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) return null;
  let md: string;
  try {
    md = await fs.readFile(path.join(CONTENT_DIR, series, `${slug}.md`), 'utf8');
  } catch {
    return null;
  }
  return {
    series,
    slug,
    title: extractTitle(md, slug),
    cover: extractCover(md),
    body: stripTitle(md),
  };
}
