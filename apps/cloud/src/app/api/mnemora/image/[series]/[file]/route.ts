/**
 * the Mnemora image route: the ONLY way story images are served.
 *
 * NOT public static: the images live in src/content/mnemora (the
 * build-time copy, gitignored) and this handler streams them only
 * after `auth()` proves a signed-in session. the middleware wall
 * already 401s /api/* without a session -- this check is the second
 * wall, so the images stay behind sign-in even if the middleware
 * matcher ever changes. a well-formed /api/v1 Bearer key does NOT
 * open this route (it is not /api/v1, and the handler checks the
 * session, not a key).
 *
 * the files reach the deployment through next.config's
 * outputFileTracingIncludes -- without it the serverless function
 * would not include them and every image would 404.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { auth } from '@/auth';

const SERIES = new Set(['lep', 'riya', 'dairy-milk', 'standalone']);
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/;

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ series: string; file: string }> },
): Promise<Response> {
  const session = await auth();
  if (!session?.user) {
    return Response.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  const { series, file } = await ctx.params;
  if (!SERIES.has(series) || !FILE_RE.test(file)) {
    return new Response('not found', { status: 404 });
  }
  const filePath = path.join(process.cwd(), 'src', 'content', 'mnemora', series, 'images', file);
  try {
    const data = await fs.readFile(filePath);
    return new Response(data, {
      headers: {
        'Content-Type': 'image/png',
        // private: a signed-in response must never sit in a shared cache.
        // immutable per filename: a re-generation lands under a new name.
        'Cache-Control': 'private, max-age=86400, immutable',
      },
    });
  } catch {
    return new Response('not found', { status: 404 });
  }
}
