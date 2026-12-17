import { afterEach, describe, expect, test, vi } from 'vitest';

/**
 * the session cookie pin: Lax always now (2026-11-28). it used to be
 * SameSite=None on https because the laptop monitor framed the shell
 * cross-site -- lax made the frame look signed-out and signing in
 * inside it died on a google 403. the laptop mail tab is gone, the
 * shell is only ever visited top-level, so Lax is back. auth.ts
 * derives the cookie from env at import time, so each case stubs env,
 * resets modules, and re-imports.
 *
 * next-auth itself is mocked: the real package imports next/server,
 * which vitest cannot resolve. the mock only stands in for the
 * NextAuth() call -- the authOptions object under test is the real one.
 */

vi.mock('next-auth', () => ({
  default: () => ({ handlers: {}, auth: () => null, signIn: () => null, signOut: () => null }),
}));

vi.mock('next-auth/providers/google', () => ({
  default: () => ({ id: 'google', name: 'Google' }),
}));

async function loadOptions() {
  vi.resetModules();
  const mod = await import('@/auth');
  return mod.authOptions;
}

describe('session cookie is Lax', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  test('https: session cookie is SameSite=Lax, Secure, __Secure- prefixed', async () => {
    vi.stubEnv('AUTH_URL', 'https://mchk.vercel.app');
    const options = await loadOptions();
    const token = options.cookies?.sessionToken;
    expect(token?.name).toBe('__Secure-authjs.session-token');
    expect(token?.options?.sameSite).toBe('lax');
    expect(token?.options?.secure).toBe(true);
    expect(token?.options?.httpOnly).toBe(true);
  });

  test('session re-issues on every access so a cookie change lands on next load', async () => {
    vi.stubEnv('AUTH_URL', 'https://mchk.vercel.app');
    const options = await loadOptions();
    expect(options.session?.updateAge).toBe(0);
  });

  test('vercel runtime without AUTH_URL still uses secure cookies', async () => {
    vi.stubEnv('VERCEL', '1');
    const options = await loadOptions();
    const token = options.cookies?.sessionToken;
    expect(token?.name).toBe('__Secure-authjs.session-token');
    expect(token?.options?.sameSite).toBe('lax');
    expect(token?.options?.secure).toBe(true);
  });

  test('plain http (local dev): cookie falls back to lax, no __Secure- prefix', async () => {
    vi.stubEnv('AUTH_URL', 'http://localhost:3000');
    const options = await loadOptions();
    const token = options.cookies?.sessionToken;
    expect(token?.name).toBe('authjs.session-token');
    expect(token?.options?.sameSite).toBe('lax');
    expect(token?.options?.secure).toBe(false);
  });
});
