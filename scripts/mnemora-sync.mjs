#!/usr/bin/env node
/**
 * mnemora content sync: copies the story markdown + images out of the
 * repo's stories/ dir into the api's build-time content dir
 * (apps/api/src/content/mnemora/). the stories live OUTSIDE monitor/,
 * so a plain build could never see them -- this runs as the api's
 * `build` script (and `pnpm -r build` runs it), so the content is
 * always fresh at build time, and the api never reads from the github
 * api at runtime (the repo is private, no token needed at build time
 * either).
 *
 * only real stories are copied: README.md / CHARACTER.md / FUTURE.md
 * and *-outline.md are authoring notes, not stories, and stay out.
 * the output dir is wiped first, so a deleted story or image never
 * lingers as a stale page. a missing stories/ dir fails the build
 * LOUDLY (exit 1) instead of shipping an empty tab.
 *
 * port of monitor/apps/cloud/scripts/mnemora-sync.mjs -- same series,
 * same skip rules, same loud failure. only the paths moved: the cloud
 * app's content dir was src/content/mnemora; the hosted api's is
 * apps/api/src/content/mnemora.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const monitorRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const storiesDir = path.resolve(monitorRoot, '..', 'stories');
const outDir = path.join(monitorRoot, 'apps', 'api', 'src', 'content', 'mnemora');

const SERIES = ['lep', 'riya', 'dairy-milk', 'standalone'];
const SKIP_FILES = new Set(['README.md', 'CHARACTER.md', 'FUTURE.md']);
const SKIP_SUFFIX = '-outline.md';

async function main() {
  let stat = null;
  try {
    stat = await fs.stat(storiesDir);
  } catch {
    stat = null;
  }
  if (!stat?.isDirectory()) {
    console.error(
      `[mnemora-sync] stories dir missing: ${storiesDir} -- the checkout must have stories/ next to monitor/.`,
    );
    process.exit(1);
  }

  await fs.rm(outDir, { recursive: true, force: true });
  let stories = 0;
  let images = 0;
  for (const series of SERIES) {
    const srcDir = path.join(storiesDir, series);
    const dstDir = path.join(outDir, series);
    await fs.mkdir(path.join(dstDir, 'images'), { recursive: true });
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.md')) continue;
      if (SKIP_FILES.has(e.name) || e.name.endsWith(SKIP_SUFFIX)) continue;
      await fs.copyFile(path.join(srcDir, e.name), path.join(dstDir, e.name));
      stories++;
    }
    try {
      const imgs = await fs.readdir(path.join(srcDir, 'images'));
      for (const f of imgs) {
        if (!f.endsWith('.png')) continue;
        await fs.copyFile(path.join(srcDir, 'images', f), path.join(dstDir, 'images', f));
        images++;
      }
    } catch {
      // a series with no images yet -- fine, the reader just has none.
    }
  }
  console.log(`[mnemora-sync] ${stories} stories, ${images} images -> ${outDir}`);
}

main().catch((e) => {
  console.error('[mnemora-sync] failed:', e);
  process.exit(1);
});
