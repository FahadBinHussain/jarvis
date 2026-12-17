/**
 * The engine's gate. Two credential shapes, both rooted in the one shared
 * secret (ENGINE_SHARED_SECRET):
 *
 * - `Authorization: Bearer <secret>` -- server-to-server (the shell's route
 *   handlers, grafana's scrape config, curl while debugging).
 * - a short-lived HS256 JWT signed with the same secret -- for callers
 *   that should not hold the raw secret longer than a request.
 *
 * anything else is a 401 with a JSON body saying exactly what was expected.
 * there is no anonymous mode and no "empty secret means open" behavior:
 * the secret itself is a required env var (see config.ts).
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Context, Next } from 'hono';

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function b64urlDecode(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

export function verifyJwt(token: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [head, payload, sig] = parts as [string, string, string];
  let header: { alg?: string };
  let claims: { exp?: number };
  try {
    header = JSON.parse(b64urlDecode(head).toString('utf8')) as { alg?: string };
    claims = JSON.parse(b64urlDecode(payload).toString('utf8')) as { exp?: number };
  } catch {
    return false;
  }
  if (header.alg !== 'HS256') return false;
  const expected = createHmac('sha256', secret).update(`${head}.${payload}`).digest();
  const given = b64urlDecode(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) return false;
  return true;
}

export function signJwt(secret: string, ttlSec = 300): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const head = enc({ alg: 'HS256', typ: 'JWT' });
  const payload = enc({ sub: 'monitor-cloud-shell', iat: now, exp: now + ttlSec });
  const sig = createHmac('sha256', secret).update(`${head}.${payload}`).digest('base64url');
  return `${head}.${payload}.${sig}`;
}

export function requireAuth(secret: string) {
  return async (c: Context, next: Next) => {
    const headerValue = c.req.header('authorization') ?? '';
    const token = headerValue.startsWith('Bearer ') ? headerValue.slice('Bearer '.length).trim() : '';
    if (token && (safeEqual(token, secret) || verifyJwt(token, secret))) {
      await next();
      return;
    }
    return c.json(
      {
        error: 'unauthorized',
        fix: 'send Authorization: Bearer <ENGINE_SHARED_SECRET>, or a short-lived HS256 JWT signed with it. the engine has no anonymous mode.',
      },
      401,
    );
  };
}
