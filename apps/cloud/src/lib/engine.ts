/**
 * Server-side access to the sync engine.
 *
 * The engine's address and shared secret are configuration (env), never
 * code -- the same rule the local monitor lives by. a missing variable
 * throws an error naming it, and the pages render that error in a loud
 * panel: a cloud shell that cannot reach its engine must say so in words,
 * never render an empty inbox and call it "no mail".
 *
 * mail-domain types and helpers used to live here; they moved to
 * ./mail.ts (2026-11-28) so this file stays generic transport only.
 * a new tab adds its own lib/<tab>.ts the same way.
 */

export class EngineConfigError extends Error {}
export class EngineUnreachableError extends Error {}

/**
 * every engine call is bounded: the engine lives on render's free
 * tier and when it crash-loops its endpoint HANGS -- the tcp
 * connection is held open with no response at all (measured
 * 2026-11-28: /api/health answered nothing in 35s). an unbounded
 * fetch would hang the server component awaiting it forever, so a
 * soft navigation never commits and the tab click looks dead --
 * exactly what happened to /overview and /apikeys that day, while
 * /mails (client component, renders first) and /pulse (no engine
 * fetch) kept working. 10s stays under vercel's hobby function
 * limit (15s) so the page still renders its loud error panel
 * instead of the function dying mid-render; a waking engine is
 * covered by the retry wording in the error text.
 */
const ENGINE_FETCH_TIMEOUT_MS = 10_000;

/** a fetch that died on the timeout says so in words -- "unreachable"
 *  would send the reader hunting for a dns/config fault that is not
 *  there. the timeout means the engine held the connection open and
 *  never answered, which on this host means it is crash-looping. */
function timeoutError(path: string): EngineUnreachableError {
  return new EngineUnreachableError(
    `engine did not answer ${path} within ${ENGINE_FETCH_TIMEOUT_MS / 1000}s (timed out) at ${engineBase()}. ` +
      `the engine is likely crash-looping on its host -- retry in a minute; if this persists, check the engine service (its boot log says whether the database answers).`,
  );
}

function isTimeout(e: unknown): boolean {
  return e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
}

/** a sync error as shown in a banner: the full text can run to kilobytes
 *  (a graph delta url with its tokens), so the banner shows the first 200
 *  chars and says so. the stored error is untouched -- this is display only. */
export function shortError(error: string): string {
  return error.length > 200 ? `${error.slice(0, 200)}…` : error;
}

export function engineBase(): string {
  const base = process.env['ENGINE_BASE_URL'];
  if (!base || base.trim() === '') {
    throw new EngineConfigError(
      'ENGINE_BASE_URL is not set in the shell env -- the shell has no engine to read. set it (and ENGINE_SHARED_SECRET) and redeploy.',
    );
  }
  return base.replace(/\/+$/, '');
}

export function engineSecret(): string {
  const secret = process.env['ENGINE_SHARED_SECRET'];
  if (!secret || secret.trim() === '') {
    throw new EngineConfigError(
      'ENGINE_SHARED_SECRET is not set in the shell env -- the engine will refuse every call without it. set it to the same value the engine holds.',
    );
  }
  return secret;
}

/**
 * turn an engine error response into a human sentence. the app's own
 * errors are JSON ({error}) and surface verbatim -- they are the loud
 * truth. but when the host's EDGE answers (render's html 502 page
 * during a deploy swap or a wake), the request never reached the
 * engine; dumping that html into a toast is noise, so it collapses to
 * one clean line. `edgePage` tells the caller the request provably
 * never reached the app.
 */
function cleanEngineError(status: number, path: string, body: string): { message: string; edgePage: boolean } {
  const trimmed = body.trimStart();
  if (trimmed.startsWith('<')) {
    return {
      edgePage: true,
      message:
        `engine answered ${status} for ${path} -- that was the host's edge page, not the engine ` +
        `(a restart was likely mid-flight). nothing was changed -- try again.`,
    };
  }
  let detail = body.replace(/\s+/g, ' ').slice(0, 300);
  try {
    const parsed = JSON.parse(body) as { error?: string };
    if (parsed.error) detail = parsed.error;
  } catch {
    // not JSON: the raw snippet above is the loudest truth available
  }
  return { edgePage: false, message: `engine answered ${status} for ${path}: ${detail}` };
}

export async function engineFetch<T>(path: string): Promise<T> {
  const base = engineBase();
  const secret = engineSecret();
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      headers: { authorization: `Bearer ${secret}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(ENGINE_FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    if (isTimeout(e)) throw timeoutError(path);
    throw new EngineUnreachableError(
      `engine unreachable at ${base} (${e instanceof Error ? e.message : String(e)}). if the host is the render free tier it may be waking from sleep -- retry in a minute; if this persists, check the engine service and ENGINE_BASE_URL.`,
    );
  }
  if (res.status === 401) {
    throw new EngineConfigError(
      'the engine refused the shell (401) -- ENGINE_SHARED_SECRET does not match the value the engine holds.',
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new EngineUnreachableError(cleanEngineError(res.status, path, body).message);
  }
  return (await res.json()) as T;
}

export async function enginePost<T>(
  path: string,
  payload: unknown,
  opts?: {
    /**
     * retry ONCE when the host's edge answered its html error page --
     * proof the request never reached the engine, so re-issuing cannot
     * double-apply. only for idempotent writes (trash / modify: label
     * and folder moves re-apply as no-ops). NEVER for send: a send that
     * somehow did land must not be duplicated. (user hit the edge page
     * mid-deploy on 2026-11-10 while mass-trashing; the raw html went
     * straight into his toast.)
     */
    retryEdgeOnce?: boolean;
  },
): Promise<T> {
  const base = engineBase();
  const secret = engineSecret();
  const attempt = async (): Promise<{ res: Response } | { error: EngineUnreachableError }> => {
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
        signal: AbortSignal.timeout(ENGINE_FETCH_TIMEOUT_MS),
      });
      return { res };
    } catch (e) {
      if (isTimeout(e)) return { error: timeoutError(path) };
      return {
        error: new EngineUnreachableError(
          `engine unreachable at ${base} (${e instanceof Error ? e.message : String(e)}). if the host is the render free tier it may be waking from sleep -- retry in a minute; if this persists, check the engine service and ENGINE_BASE_URL.`,
        ),
      };
    }
  };

  let out = await attempt();
  if ('error' in out) throw out.error;
  let res = out.res;
  if (res.status === 401) {
    throw new EngineConfigError(
      'the engine refused the shell (401) -- ENGINE_SHARED_SECRET does not match the value the engine holds.',
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const cleaned = cleanEngineError(res.status, path, body);
    if (opts?.retryEdgeOnce && cleaned.edgePage && [502, 503, 504].includes(res.status)) {
      await new Promise((r) => setTimeout(r, 700));
      out = await attempt();
      if ('error' in out) throw out.error;
      res = out.res;
      if (res.ok) return (await res.json()) as T;
      const body2 = await res.text().catch(() => '');
      throw new EngineUnreachableError(cleanEngineError(res.status, path, body2).message);
    }
    throw new EngineUnreachableError(cleaned.message);
  }
  return (await res.json()) as T;
}
