import { auth } from '@/auth';
import { NextResponse, type NextRequest } from 'next/server';
import { engineFetch, enginePost } from '@/lib/engine';

/**
 * The generic engine proxy: one route for every engine endpoint, so
 * a new tab costs no new shell file. GET /api/engine/<root>?... ->
 * engine GET /api/<root>?..., POST /api/engine/<root> -> engine POST
 * /api/<root> with a JSON body.
 *
 * The allowlist is the whole security model: only the roots below
 * ever reach the engine, and GET/POST are split the way the old
 * per-endpoint proxies were (reads are GET, writes are POST). a path
 * outside the list answers 404 naming it -- an unknown engine route
 * must be added here deliberately, never by accident.
 *
 * The existing per-endpoint proxies (accounts, mail, message,
 * thread, modify, send, trash, untrash, enroll) keep working: static
 * routes win over this catch-all, so they still serve their paths
 * with their own validation. this route only fires for roots that
 * have no static proxy yet -- which is exactly how the next tab
 * (databases, deployments, ...) plugs in: add its engine route and
 * its root here, nothing else.
 *
 * Payload validation lives in the caller / the engine: this proxy
 * only requires a JSON object body on POST. retry-once on the host's
 * edge page applies to the idempotent writes (modify, trash) -- the
 * same rule as the old proxies. send never retries: a send that
 * somehow did land must not be duplicated.
 */

const READ_ROOTS = new Set(['accounts', 'mail', 'message', 'thread']);
const WRITE_ROOTS = new Set(['modify', 'send', 'trash', 'untrash']);
const RETRY_ONCE_ROOTS = new Set(['modify', 'trash']);

function engineRoot(segments: string[]): string | null {
  if (segments.length !== 1) return null;
  const root = segments[0];
  if (!root || (!READ_ROOTS.has(root) && !WRITE_ROOTS.has(root))) return null;
  return root;
}

async function requireSession() {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
  }
  return null;
}

function notAllowed(root: string | null) {
  return NextResponse.json(
    {
      ok: false,
      error: `no engine route for '${root ?? ''}' -- allowed roots: ${[...READ_ROOTS, ...WRITE_ROOTS].sort().join(', ')}`,
    },
    { status: 404 },
  );
}

function engineError(e: unknown) {
  return NextResponse.json(
    { ok: false, error: e instanceof Error ? e.message : String(e) },
    { status: 502 },
  );
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const denied = await requireSession();
  if (denied) return denied;
  const root = engineRoot((await params).path);
  if (!root || !READ_ROOTS.has(root)) return notAllowed(root);
  try {
    const data = await engineFetch<unknown>(`/api/${root}${req.nextUrl.search}`);
    return NextResponse.json(data);
  } catch (e) {
    return engineError(e);
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const denied = await requireSession();
  if (denied) return denied;
  const root = engineRoot((await params).path);
  if (!root || !WRITE_ROOTS.has(root)) return notAllowed(root);
  const payload = (await req.json().catch(() => null)) as unknown;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return NextResponse.json({ ok: false, error: 'a JSON object body is required' }, { status: 400 });
  }
  try {
    const data = await enginePost<unknown>(`/api/${root}`, payload, {
      retryEdgeOnce: RETRY_ONCE_ROOTS.has(root),
    });
    return NextResponse.json(data);
  } catch (e) {
    return engineError(e);
  }
}
