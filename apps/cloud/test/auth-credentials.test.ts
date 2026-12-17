import { afterEach, describe, expect, test, vi } from 'vitest';
import { hash } from 'bcryptjs';

/**
 * password sign-in (added 2026-11-29): exactly one password user may
 * ever exist -- ako@monitor.local, verified against the bcrypt hash in
 * AKO_PASSWORD_HASH. the google path is untouched: only ALLOWED_EMAILS.
 *
 * same mocking shape as auth-cookies.test.ts: next-auth itself is
 * mocked (the real package imports next/server, which vitest cannot
 * resolve) and the provider factories are stubbed -- except the
 * credentials factory passes its config through, so the real authorize
 * is what the tests call. bcryptjs is real (pure js) and the test
 * hashes are real hashes at cost 4, so the verifier runs for real.
 */

vi.mock('next-auth', () => ({
  default: () => ({ handlers: {}, auth: () => null, signIn: () => null, signOut: () => null }),
}));

vi.mock('next-auth/providers/google', () => ({
  default: () => ({ id: 'google', name: 'Google' }),
}));

vi.mock('next-auth/providers/credentials', () => ({
  default: (config: unknown) => ({ id: 'credentials', ...(config as Record<string, unknown>) }),
}));

async function loadAuth() {
  vi.resetModules();
  return await import('@/auth');
}

describe('password sign-in (ako only)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  test('right email + password verifies', async () => {
    const { verifyAkoPassword } = await loadAuth();
    vi.stubEnv('AKO_PASSWORD_HASH', await hash('correct-horse-battery', 4));
    await expect(verifyAkoPassword('ako@monitor.local', 'correct-horse-battery')).resolves.toBe(true);
  });

  test('wrong password fails', async () => {
    const { verifyAkoPassword } = await loadAuth();
    vi.stubEnv('AKO_PASSWORD_HASH', await hash('correct-horse-battery', 4));
    await expect(verifyAkoPassword('ako@monitor.local', 'wrong-password')).resolves.toBe(false);
  });

  test('any other email fails, even with the right password', async () => {
    const { verifyAkoPassword } = await loadAuth();
    vi.stubEnv('AKO_PASSWORD_HASH', await hash('correct-horse-battery', 4));
    await expect(verifyAkoPassword('intruder@example.com', 'correct-horse-battery')).resolves.toBe(false);
  });

  test('unset hash denies everyone (fail closed, like the google allowlist)', async () => {
    const { verifyAkoPassword } = await loadAuth();
    await expect(verifyAkoPassword('ako@monitor.local', 'correct-horse-battery')).resolves.toBe(false);
  });

  test('empty password fails', async () => {
    const { verifyAkoPassword } = await loadAuth();
    vi.stubEnv('AKO_PASSWORD_HASH', await hash('correct-horse-battery', 4));
    await expect(verifyAkoPassword('ako@monitor.local', '')).resolves.toBe(false);
  });

  test('the credentials provider authorize delegates to the verifier', async () => {
    const mod = await loadAuth();
    vi.stubEnv('AKO_PASSWORD_HASH', await hash('pw-123', 4));
    // next-auth v5 types providers as factory functions, but at runtime
    // the credentials entry is the object the factory returned.
    const providers = mod.authOptions.providers as unknown as Array<{
      id?: string;
      authorize?: (c: Record<string, string>) => Promise<{ email: string } | null>;
    }>;
    const provider = providers.find((p) => p.id === 'credentials');
    expect(provider?.authorize).toBeDefined();
    const authorize = provider?.authorize as (
      c: Record<string, string>,
    ) => Promise<{ email: string } | null>;
    await expect(authorize({ email: 'ako@monitor.local', password: 'pw-123' })).resolves.toMatchObject({
      email: 'ako@monitor.local',
    });
    await expect(authorize({ email: 'ako@monitor.local', password: 'nope' })).resolves.toBeNull();
    await expect(authorize({ email: 'someone@else.com', password: 'pw-123' })).resolves.toBeNull();
  });

  test('signIn callback lets the ako credentials user through, no one else', async () => {
    const mod = await loadAuth();
    const signInCb = mod.authOptions.callbacks?.signIn;
    expect(signInCb).toBeDefined();
    type Params = Parameters<NonNullable<typeof signInCb>>[0];
    // the v5 signIn callback may return boolean | string (a string is a
    // redirect url); the test only asserts the boolean cases.
    const call = async (params: unknown): Promise<boolean | string | undefined> => {
      if (!signInCb) throw new Error('no signIn callback');
      return signInCb(params as Params);
    };
    await expect(
      call({ account: { provider: 'credentials' }, user: { email: 'ako@monitor.local' } }),
    ).resolves.toBe(true);
    await expect(
      call({ account: { provider: 'credentials' }, user: { email: 'someone@else.com' } }),
    ).resolves.toBe(false);
  });

  test('google path still enforces the allowlist', async () => {
    const mod = await loadAuth();
    const signInCb = mod.authOptions.callbacks?.signIn;
    expect(signInCb).toBeDefined();
    type Params = Parameters<NonNullable<typeof signInCb>>[0];
    // the v5 signIn callback may return boolean | string (a string is a
    // redirect url); the test only asserts the boolean cases.
    const call = async (params: unknown): Promise<boolean | string | undefined> => {
      if (!signInCb) throw new Error('no signIn callback');
      return signInCb(params as Params);
    };
    vi.stubEnv('ALLOWED_EMAILS', 'owner@example.com');
    await expect(
      call({
        account: { provider: 'google' },
        profile: { email: 'owner@example.com', email_verified: true },
      }),
    ).resolves.toBe(true);
    await expect(
      call({
        account: { provider: 'google' },
        profile: { email: 'intruder@example.com', email_verified: true },
      }),
    ).resolves.toBe(false);
    await expect(
      call({
        account: { provider: 'google' },
        profile: { email: 'owner@example.com', email_verified: false },
      }),
    ).resolves.toBe(false);
  });
});
