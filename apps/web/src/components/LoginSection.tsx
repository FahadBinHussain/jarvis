import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { completePasskey2fa, fetchPasskey2faOptions, loginWithPassword } from '../api';
import { apiUrl } from '../config';
import Notice from './Notice';

/**
 * the login screen (phase 2 auth). shown by App.tsx when GET /api/session
 * answers 401 -- no sections, no data, nothing else renders until this
 * succeeds. two ways in, same as wopr:
 *
 *   1. google: a plain top-level navigation to /api/login/google. oauth
 *      MUST happen top-level (google refuses framed sign-in, and the
 *      callback needs to land back on / with a fresh cookie). the api
 *      302s to accounts.google.com and the callback 302s back to /.
 *   2. password: the one password user, ako@monitor.local, checked
 *      against MONITOR_ADMIN_PASSWORD_HASH. on success the api returns a
 *      session token AND sets the HttpOnly cookie; loginWithPassword stores
 *      the token via setSessionToken (the Bearer the web sends on api
 *      calls) while the cookie is what survives a reload -- see api.ts.
 *
 * a failed google sign-in lands back here with ?auth_error=<code>; the
 * code is shown verbatim instead of a generic "sign-in failed", because
 * the code is the diagnosis (bad_state = csrf, id_token_rejected =
 * allowlist/signature, google_not_configured = env missing).
 */

const AUTH_ERROR_TEXT: Record<string, string> = {
  google_refused: 'google refused the sign-in. check the oauth client in google cloud console.',
  bad_state: 'the sign-in came back without the state it left with -- possible csrf, denied. try again.',
  token_exchange_failed: 'google would not exchange the code for tokens. the redirect uri may not match what is registered for this oauth client.',
  no_id_token: 'google answered the code exchange without an id_token.',
  id_token_rejected: 'google signed the token, but it failed verification here (signature, audience, expiry, or the email is not on MONITOR_ALLOWED_EMAILS).',
  google_not_configured: 'AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET are not both set on the api.',
  no_session_secret: 'MONITOR_SESSION_SECRET is not set on the api, so no session could be issued.',
};

function authErrorFromUrl(): string | null {
  try {
    const code = new URLSearchParams(window.location.search).get('auth_error');
    if (!code) return null;
    return AUTH_ERROR_TEXT[code] ?? `google sign-in failed (${code}).`;
  } catch {
    return null;
  }
}

interface Pending2faState {
  challengeToken: string;
  challenge: string;
  rpId: string;
  email: string;
  allowCredentials: Array<{ id: string; type: 'public-key' }>;
}

function passkeyTokenFromUrl(): string | null {
  try {
    return new URLSearchParams(window.location.search).get('passkey_2fa');
  } catch {
    return null;
  }
}

export default function LoginSection({ onAuthenticated }: { onAuthenticated: (email: string) => void }): ReactNode {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() => authErrorFromUrl());
  const [pending2fa, setPending2fa] = useState<Pending2faState | null>(null);

  const runPasskeyChallenge = useCallback(
    async (opts: Pending2faState): Promise<void> => {
      setBusy(true);
      setError(null);
      try {
        const res = await completePasskey2fa(opts);
        try {
          window.history.replaceState({}, '', '/');
        } catch {}
        onAuthenticated(res.email);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'passkey verification failed');
      } finally {
        setBusy(false);
      }
    },
    [onAuthenticated],
  );

  useEffect(() => {
    const tok = passkeyTokenFromUrl();
    if (!tok) return;
    setBusy(true);
    void fetchPasskey2faOptions(tok)
      .then((opts) => {
        const state: Pending2faState = {
          challengeToken: tok,
          challenge: opts.challenge,
          rpId: opts.rpId,
          email: opts.email,
          allowCredentials: opts.allowCredentials,
        };
        setPending2fa(state);
        setBusy(false);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'failed to load 2-step passkey challenge');
        setBusy(false);
      });
  }, []);

  async function onSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await loginWithPassword(email, password);
      if (result.requiresPasskey && result.challengeToken && result.challenge && result.rpId) {
        const state: Pending2faState = {
          challengeToken: result.challengeToken,
          challenge: result.challenge,
          rpId: result.rpId,
          email: result.email,
          allowCredentials: result.allowCredentials ?? [],
        };
        setPending2fa(state);
        setBusy(false);
        void runPasskeyChallenge(state);
        return;
      }
      onAuthenticated(result.email);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'sign-in failed');
    } finally {
      setBusy(false);
    }
  }

  if (pending2fa) {
    return (
      <div className="login-wrap">
        <section className="login-card" aria-label="2-step passkey verification">
          <h1 className="login-title">2-step verification</h1>
          <p className="login-sub">verify passkey for {pending2fa.email}</p>
          {error && <Notice kind="bad" title="verification failed" body={error} />}
          <button
            type="button"
            className="login-submit"
            disabled={busy}
            onClick={() => void runPasskeyChallenge(pending2fa)}
          >
            {busy ? 'verifying…' : 'verify with passkey'}
          </button>
          <button
            type="button"
            className="login-google"
            style={{ marginTop: '10px', cursor: 'pointer', border: '1px solid var(--line)' }}
            onClick={() => {
              setPending2fa(null);
              setError(null);
              try {
                window.history.replaceState({}, '', '/');
              } catch {}
            }}
          >
            back to sign in
          </button>
        </section>
      </div>
    );
  }

  return (
    <div className="login-wrap">
      <section className="login-card" aria-label="sign in to wopr">
        <h1 className="login-title">wopr</h1>
        <p className="login-sub">sign in to see anything. one operator, no public access.</p>

        {error && <Notice kind="bad" title="sign-in failed" body={error} />}

        <a className="login-google" href={apiUrl('/api/login/google')}>
          continue with google
        </a>
        <p className="login-divider">or password</p>

        <form onSubmit={(event) => void onSubmit(event)}>
          <label className="login-label" htmlFor="login-email">
            email
          </label>
          <input
            id="login-email"
            className="login-input"
            type="email"
            autoComplete="username"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            disabled={busy}
          />
          <label className="login-label" htmlFor="login-password">
            password
          </label>
          <input
            id="login-password"
            className="login-input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={busy}
          />
          <button className="login-submit" type="submit" disabled={busy || !password}>
            {busy ? 'signing in…' : 'sign in'}
          </button>
        </form>
        <p className="login-note">only the operator account can sign in with a password. google sign-in is allowlisted to one address.</p>
      </section>
    </div>
  );
}
