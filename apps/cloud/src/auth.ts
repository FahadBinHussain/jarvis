/**
 * Auth.js (v5) configuration: Google sign-in against an explicit allowlist,
 * plus ONE password sign-in for the assistant's dedicated user.
 *
 * ALLOWED_EMAILS is the whole Google access policy -- a comma-separated
 * list in env. an unset/empty allowlist denies EVERYONE (and logs it): the
 * shell fronts a mirror of every enrolled mailbox, so "no list configured"
 * must read as a locked door, never as an open one.
 *
 * PASSWORD SIGN-IN (added 2026-11-29): exactly one password user may ever
 * exist -- ako@monitor.local, the assistant's dedicated sign-in. the
 * password is verified against a bcrypt hash in AKO_PASSWORD_HASH (env);
 * no password lives in code, and signup is closed -- there is no public
 * way to create an account. the google path is untouched: only
 * ALLOWED_EMAILS may sign in with google.
 *
 * SAME-SITE (was FRAMED SESSION, 2026-11-16 -> 2026-11-28): the laptop
 * monitor used to frame this shell cross-site (127.0.0.1 ->
 * mchk.vercel.app), so the session cookie was SameSite=None on https
 * or the frame always looked signed-out (and signing in inside it got
 * a google 403 -- google refuses framed oauth). the laptop mail tab is
 * gone now (2026-11-28) and the shell is only ever visited top-level,
 * so the cookie is Lax again. the csrf + state cookies were always
 * lax: sign-in itself always happens top-level. on plain http (local
 * dev) the cookie was already lax -- localhost is first-party there
 * anyway.
 *
 * updateAge 0: the session token is re-issued on every access, so a
 * cookie-attribute change like the one above lands on the next page
 * load instead of waiting up to 24h (or a manual re-sign-in). the cost
 * is one jwt re-sign per session read -- negligible on a one-user shell.
 */

import NextAuth, { type NextAuthConfig } from 'next-auth';
import Google from 'next-auth/providers/google';
import Credentials from 'next-auth/providers/credentials';
import { compare } from 'bcryptjs';

/** the only password user that may ever exist. a service identifier --
 * no inbox exists or is needed; signup is closed and no verification
 * email is ever sent. */
export const AKO_EMAIL = 'ako@monitor.local';

function allowlist(): string[] {
  return (process.env['ALLOWED_EMAILS'] ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * verifies a password sign-in attempt against the bcrypt hash in
 * AKO_PASSWORD_HASH. exported for tests. an unset hash denies everyone,
 * same fail-closed rule as the google allowlist.
 */
export async function verifyAkoPassword(email: string, password: string): Promise<boolean> {
  if (email.trim().toLowerCase() !== AKO_EMAIL) return false;
  const hash = process.env['AKO_PASSWORD_HASH'] ?? '';
  if (!hash) {
    console.error('[auth] AKO_PASSWORD_HASH is empty or unset -- denying password sign-in.');
    return false;
  }
  if (!password) return false;
  try {
    return await compare(password, hash);
  } catch {
    return false;
  }
}

// any of these proves the shell is served over https in production.
// AUTH_URL alone is not enough: it may be unset while Vercel still
// serves https (VERCEL_URL / NODE_ENV cover that). getting this wrong
// breaks sign-in outright -- SameSite=None without Secure is rejected
// by the browser, and a wrong cookie name orphans the live session.
const useSecureCookies =
  (process.env['AUTH_URL'] ?? process.env['NEXTAUTH_URL'] ?? '').startsWith('https://') ||
  process.env['NODE_ENV'] === 'production' ||
  Boolean(process.env['VERCEL']);

export const authOptions: NextAuthConfig = {
  providers: [
    Google,
    Credentials({
      credentials: {
        email: { label: 'email', type: 'email' },
        password: { label: 'password', type: 'password' },
      },
      async authorize(credentials) {
        const email = String(credentials?.email ?? '');
        const password = String(credentials?.password ?? '');
        if (!(await verifyAkoPassword(email, password))) return null;
        return { id: 'ako', email: AKO_EMAIL, name: 'ako' };
      },
    }),
  ],
  pages: { signIn: '/login' },
  session: { updateAge: 0 },
  cookies: {
    sessionToken: {
      name: `${useSecureCookies ? '__Secure-' : ''}authjs.session-token`,
      options: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: useSecureCookies,
      },
    },
  },
  callbacks: {
    /**
     * the wall. middleware runs this on every matched request: only the
     * login page and the auth endpoints themselves are public. pages
     * bounce to /login; api routes answer 401 json. (added 2026-11-09
     * after the shell was found serving the whole mirror anonymously --
     * a signIn allowlist alone never blocks a request that never tries
     * to sign in.)
     */
    authorized({ auth: session, request }) {
      const { pathname } = request.nextUrl;
      if (pathname === '/login' || pathname.startsWith('/api/auth')) return true;
      if (pathname.startsWith('/api/v1/')) {
        // api keys: the route handler verifies the key against the
        // engine and enforces scopes -- the middleware only lets a
        // well-formed Bearer key through, never a bare request. a
        // missing or malformed key falls through to the 401 below.
        const header = request.headers.get('authorization') ?? '';
        if (/^Bearer (mchk|monitor)_(live|test)_[A-Za-z0-9_-]{43}$/.test(header.trim())) return true;
      }
      if (session?.user) return true;
      if (pathname.startsWith('/api/')) {
        return Response.json({ ok: false, error: 'unauthorized -- sign in first' }, { status: 401 });
      }
      return false;
    },
    async signIn({ account, profile, user }) {
      if (account?.provider === 'credentials') {
        // authorize() already checked the password against the hash;
        // the only password user that may ever exist is ako. (note:
        // profile is undefined for credentials sign-ins, so the google
        // allowlist check below would deny them all -- hence this branch.)
        return user?.email?.toLowerCase() === AKO_EMAIL;
      }
      const allowed = allowlist();
      if (allowed.length === 0) {
        console.error('[auth] ALLOWED_EMAILS is empty or unset -- denying sign-in. set it in the shell env and redeploy.');
        return false;
      }
      const email = profile?.email?.toLowerCase();
      const verified = (profile as { email_verified?: boolean } | undefined)?.email_verified === true;
      if (!email || !verified) return false;
      return allowed.includes(email);
    },
  },
};

export const { handlers, auth, signIn, signOut } = NextAuth(authOptions);
