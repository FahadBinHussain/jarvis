/**
 * Mnemora content: the story library, read at runtime from the
 * build-time content dir (monitor/scripts/mnemora-sync.mjs copies
 * stories/ there before the build, wiping first). the api never reads
 * from the github api at runtime (the repo is private, no token
 * needed at build time either).
 *
 * Content comes from repo files, NOT the DB: stories/ next to monitor/.
 * A missing content dir is a loud 503, not an empty tab: the sync script
 * already exits 1 when stories/ is gone, and this throws too if the dir
 * still isn't there, so a broken sync can never ship a Mnemora tab with
 * nothing in it.
 *
 * Only real stories are listed: the sync already skips README /
 * CHARACTER / FUTURE / *-outline.md, and this only ever reads *.md
 * files the sync copied.
 *
 * AUTH: these handlers assume the caller (server.ts, the integrator's
 * wiring) already passed the auth gate -- mountMnemoraRoutes only
 * serves when called. the image route is the sensitive one: story
 * images are never public static, and a signed-out request must 401
 * at the gate, exactly like Wopr's middleware + handler double wall.
 *
 * Port of Wopr monitor/apps/cloud/src/lib/mnemora.ts (same series,
 * same title/cover rules) + the image route
 * (src/app/api/mnemora/image/[series]/[file]/route.ts). the Wopr
 * pages were static (generateStaticParams baked the markdown into the
 * build); here the SPA fetches list + story JSON from this module
 * instead -- GET /api/mnemora and GET /api/mnemora/:series/:slug --
 * because the shell has no static generation step.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { send } from './proxy.js';

export const CONTENT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'content',
  'mnemora',
);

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
 *  else the slug prettified. pure, so tests can cover it without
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

export class MnemoraError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fix: string,
  ) {
    super(message);
  }
}

async function assertContentDir(): Promise<void> {
  let stat = null;
  try {
    stat = await fs.stat(CONTENT_DIR);
  } catch {
    stat = null;
  }
  if (!stat?.isDirectory()) {
    throw new MnemoraError(
      `[mnemora] content dir missing: ${CONTENT_DIR} -- the build-time sync did not run.`,
      503,
      'run `node ../../scripts/mnemora-sync.mjs` from monitor/ (the api build script does this) and restart the api.',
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

const SERIES_IDS = new Set(SERIES.map((s) => s.id));
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/;

function json(res: ServerResponse, status: number, payload: unknown): void {
  send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(payload));
}

/**
 * the tab's health signal (kind: 'status' in the manifest, registered in
 * status.ts): up when the synced content is on disk, with the counts --
 * so a broken sync goes red in the strip instead of rendering an empty
 * tab. a missing content dir is a FAILURE, not an absent condition.
 */
export async function readMnemoraStatus(): Promise<{ up: boolean; detail: string }> {
  try {
    const groups = await getSeriesWithStories();
    const stories = groups.reduce((n, g) => n + g.stories.length, 0);
    let images = 0;
    for (const g of groups) {
      for (const s of g.stories) if (s.cover) images += 1;
    }
    return {
      up: true,
      detail: `mnemora: ${stories} stories in ${groups.filter((g) => g.stories.length > 0).length} series (${images} covers) from ${CONTENT_DIR}`,
    };
  } catch (err) {
    return {
      up: false,
      detail: `mnemora: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Serve one Mnemora request. returns true when the path was a Mnemora
 * route (handled, even on error), false when it is not ours -- the
 * integrator calls this from server.ts AFTER the auth gate, before the
 * generic /api/ 404.
 *
 * Routes (all GET):
 * - /api/mnemora -> { ok, series: [{ series, stories[] }], total }
 * - /api/mnemora/:series/:slug -> { ok, story: { series, slug, title, cover, body } }
 * - /api/mnemora/image/:series/:file -> the png bytes (private cache headers)
 */
export async function mountMnemoraRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (!pathname.startsWith('/api/mnemora')) return false;
  if ((req.method ?? 'GET') !== 'GET') {
    json(res, 405, { ok: false, error: 'mnemora is GET only', fix: `send GET ${pathname}` });
    return true;
  }

  const image = pathname.match(/^\/api\/mnemora\/image\/([^/]+)\/([^/]+)$/);
  if (image) {
    const series = image[1] as string;
    const file = image[2] as string;
    if (!SERIES_IDS.has(series) || !FILE_RE.test(file)) {
      send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found');
      return true;
    }
    try {
      const data = await fs.readFile(path.join(CONTENT_DIR, series, 'images', file));
      send(res, 200, {
        'content-type': 'image/png',
        // private: a signed-in response must never sit in a shared cache.
        // immutable per filename: a re-generation lands under a new name.
        'cache-control': 'private, max-age=86400, immutable',
      }, data);
    } catch {
      send(res, 404, { 'content-type': 'text/plain; charset=utf-8' }, 'not found');
    }
    return true;
  }

  if (pathname === '/api/mnemora') {
    try {
      const groups = await getSeriesWithStories();
      const total = groups.reduce((n, g) => n + g.stories.length, 0);
      json(res, 200, { ok: true, series: groups, total });
    } catch (err) {
      if (err instanceof MnemoraError) {
        json(res, err.status, { ok: false, error: err.message, fix: err.fix });
      } else {
        throw err;
      }
    }
    return true;
  }

  const story = pathname.match(/^\/api\/mnemora\/([^/]+)\/([^/]+)$/);
  if (story) {
    try {
      const found = await getStory(story[1] as string, story[2] as string);
      if (!found) {
        json(res, 404, { ok: false, error: `no story ${story[1]}/${story[2]}`, fix: 'pick one from GET /api/mnemora' });
        return true;
      }
      json(res, 200, { ok: true, story: found });
    } catch (err) {
      if (err instanceof MnemoraError) {
        json(res, err.status, { ok: false, error: err.message, fix: err.fix });
      } else {
        throw err;
      }
    }
    return true;
  }

  json(res, 404, { ok: false, error: `no such endpoint: ${pathname}`, fix: 'see GET /api/mnemora' });
  return true;
}
