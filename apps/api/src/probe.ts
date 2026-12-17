import type { SectionDef, SectionHealth } from '@monitor/contracts';
import { baseEnvName } from './config.js';

/**
 * One uniform liveness probe for every section, whatever it actually is.
 *
 * `detail` always names the url and the concrete reason. "down" alone is not
 * an acceptable message: the UI shows it verbatim, so it has to be actionable.
 */
export async function probeSection(def: SectionDef, base: string | null): Promise<SectionHealth> {
  const checkedAt = new Date().toISOString();
  const { id } = def;

  if (!base) {
    return {
      id,
      up: false,
      detail: `${id}: ${baseEnvName(id)} is not set in apps/api/.env -- this section has no address to reach`,
      checkedAt,
    };
  }

  if (!def.healthPath) {
    return {
      id,
      up: false,
      detail: `${id}: the manifest has no healthPath, so liveness cannot be proven. add one to packages/contracts/src/manifest.ts`,
      checkedAt,
    };
  }

  const url = `${base}${def.healthPath}`;
  const started = Date.now();
  const maxAttempts = def.healthTimeoutMs >= 4_000 ? 2 : 1;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const elapsed = Date.now() - started;
    const remainingBudget = Math.max(1_000, def.healthTimeoutMs - elapsed);
    const attemptTimeout =
      maxAttempts === 2 && attempt === 1 ? Math.floor(def.healthTimeoutMs * 0.6) : remainingBudget;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeout);

    try {
      const res = await fetch(url, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { connection: 'close' },
      });
      const ms = Date.now() - started;

      if (res.status >= 300 && res.status < 400) {
        await res.arrayBuffer().catch(() => undefined);
        return {
          id,
          up: false,
          detail: `${id}: ${url} redirected to ${res.headers.get('location') ?? '(no location)'} -- expected it to answer as itself`,
          checkedAt,
        };
      }

      // read the body once: `/state` on a gate carries the rows, so the same
      // bytes that prove liveness also say how many items await a human.
      const body = await res.text().catch(() => '');

      if (!res.ok) {
        return {
          id,
          up: false,
          detail: `${id}: ${url} answered HTTP ${res.status} after ${ms}ms -- the service is up but unhealthy`,
          checkedAt,
        };
      }

      const health: SectionHealth = { id, up: true, detail: `${id}: ${url} answered 200 in ${ms}ms`, checkedAt };
      const pending = readPending(body);
      return pending === undefined ? health : { ...health, pending };
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 150));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const ms = Date.now() - started;
  const error = lastErr as Error;
  const cause = (error?.cause as Error | undefined)?.message ?? error?.message ?? String(lastErr);
  const reason =
    error?.name === 'AbortError'
      ? `no answer within ${def.healthTimeoutMs}ms (budget for this section)`
      : cause;
  return {
    id,
    up: false,
    detail: `${id}: ${url} unreachable after ${ms}ms -- ${reason}. is the service running, or is the base url wrong?`,
    checkedAt,
  };
}

/** Pull `rows.length` out of a `{ rows: [...] }` health payload. Anything else
 *  -- an html page, a differently shaped json, a parse error -- yields
 *  `undefined`, which the descriptor omits entirely rather than reporting 0. */
function readPending(body: string): number | undefined {
  if (!body.trimStart().startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(body) as { rows?: unknown };
    return Array.isArray(parsed.rows) ? parsed.rows.length : undefined;
  } catch {
    return undefined;
  }
}
