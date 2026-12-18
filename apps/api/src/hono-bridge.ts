import { getRequestListener } from '@hono/node-server';
import type { Context, Hono } from 'hono';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';

/** Same origin gate as server.ts rejectForeignOrigin(), adapted for Hono Context. */
export function rejectForeignOriginHono(
  c: Context,
  allowedOrigins: readonly string[],
  verb: string,
): Response | null {
  const origin = c.req.header('origin');
  const host = c.req.header('host') ?? '';
  let sameHost = true;
  if (origin) {
    try {
      sameHost = new URL(origin).host === host;
    } catch {
      sameHost = false;
    }
  }
  if (origin && !sameHost && !allowedOrigins.includes(origin)) {
    return c.json(
      {
        ok: false,
        error: `origin ${origin} may not ${verb} on this machine`,
        fix: 'add it to ALLOWED_ORIGINS in apps/api/.env only if this shell is legitimately hosted elsewhere',
      },
      403,
    );
  }
  return null;
}

/** Parse and validate JSON request body with Zod, returning a 400 Response on failure. */
export async function parseZodBody<T>(
  c: Context,
  schema: z.ZodType<T>,
  fix: string,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  let raw: unknown = {};
  try {
    const text = (await c.req.text()).trim();
    raw = text ? (JSON.parse(text) as unknown) : {};
  } catch (err) {
    return {
      ok: false,
      response: c.json(
        {
          ok: false,
          error: `invalid JSON body -- ${err instanceof Error ? err.message : String(err)}`,
          fix,
        },
        400,
      ),
    };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.length ? first.path.join('.') : 'body';
    return {
      ok: false,
      response: c.json(
        {
          ok: false,
          error: `${path}: ${first?.message ?? 'invalid payload'}`,
          fix,
        },
        400,
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

/** Wrap a Hono app into a Node IncomingMessage/ServerResponse request listener. */
export function createNodeListener(
  app: Hono,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const listener = getRequestListener(app.fetch);
  return async (req, res) => {
    await listener(req, res);
  };
}
