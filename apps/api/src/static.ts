import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { ServerResponse } from 'node:http';
import { errorPage, send } from './proxy.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

/**
 * Serves the built shell. Root is resolved relative to this file so it works
 * identically from src (tsx) and from a compiled layout.
 */
export class StaticSite {
  readonly root: string;
  readonly ready: boolean;
  readonly missingReason: string;

  constructor() {
    this.root = resolve(import.meta.dirname, '..', '..', 'web', 'dist');
    const index = join(this.root, 'index.html');
    this.ready = existsSync(index);
    this.missingReason = this.ready
      ? ''
      : `shell build not found at ${index}. run "pnpm build" inside monitor/ (or "pnpm --filter @monitor/web dev" for the dev shell).`;
  }

  /** Serve a path from dist. Returns false when nothing matched, so the
   *  caller can answer with an explicit 404 instead of a silent blank. */
  serve(pathname: string, res: ServerResponse): boolean {
    if (!this.ready) {
      send(res, 503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }, errorPage('shell not built', this.missingReason, 503));
      return true;
    }

    const relative = pathname === '/' ? 'index.html' : normalize(pathname).replace(/^([/\\])+/, '');
    const target = resolve(this.root, relative);

    // traversal guard: never resolve outside dist
    if (target !== this.root && !target.startsWith(this.root + sep)) {
      send(res, 403, { 'content-type': 'text/plain; charset=utf-8' }, `forbidden: ${pathname}`);
      return true;
    }

    if (!existsSync(target) || !statSync(target).isFile()) {
      return false;
    }

    const ext = extname(target).toLowerCase();
    const type = MIME[ext] ?? 'application/octet-stream';
    const immutable = /^[a-z0-9_-]{8,}\.[a-z0-9]+$/i.test(target.slice(target.lastIndexOf(sep) + 1));
    send(
      res,
      200,
      {
        'content-type': type,
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      },
      readFileSync(target),
    );
    return true;
  }
}
