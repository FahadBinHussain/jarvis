import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  fetchVaultStatus,
  fetchVaultUnlockRequests,
  approveVaultUnlockRequest,
  denyVaultUnlockRequest,
  fetchVaultApprovalStatus,
  fetchVaultLoginRequests,
  approveVaultLoginRequest,
  denyVaultLoginRequest,
  fetchVaultLoginApprovalStatus,
  fetchVaultDevicesStatus,
  fetchPasskeys,
  enrollPasskey,
  revokePasskey,
  requestVaultUnlock,
  syncVault,
  RequestError,
  type PasskeyRow,
  type VaultPayload,
  type VaultState,
  type VaultTransition,
  type VaultUnlockRequest,
  type VaultUnlockRequestsPayload,
  type VaultLoginRequest,
  type VaultLoginRequestsPayload,
  type VaultApprovalStatus,
  type VaultDeviceStatusRow,
} from '../api';
import { cx } from '../cx';
import { useLiveSync } from '../hooks/useLiveSync';
import Notice from './Notice';
import VaultLeasesPanel from './VaultLeasesPanel';
import { LastUpdatedBadge } from './LastUpdatedBadge';
import {
  clearSavedMasterPassword,
  hasSavedMasterPassword,
  loadSavedMasterPassword,
  saveMasterPasswordForOneTap,
} from '../vault-local-key';

/**
 * Bitwarden vault state. The api asks the cli directly and replays the session
 * key's GRANTED ttl (the `session.ttl` file - 720 for a 12-hour approval), so
 * "unlocked" here means an agent could actually read a secret right now --
 * not merely that the cli process is alive.
 *
 * the transition log is the api's own: the cli keeps none, and one line per
 * observed change is what makes "when did it last lock" answerable. every row
 * also carries the grant and the window: an unlock row says how long it was
 * unlocked FOR, a lock row says how long it actually STAYED unlocked (and
 * flags it when that is shorter than the grant).
 *
 * "last sync" is the age of the cli's local cache, and it only moves when
 * something runs `bw sync`. there is no timer for that (sync needs a session,
 * and this vault is locked nearly all the time), so the cache is refreshed by
 * whatever is about to read it -- and by the button here.
 */

const REFRESH_MS = 10_000;
/** the helper's default: older than this and readers sync before reading. */
const STALE_SYNC_MS = 12 * 60 * 60 * 1000;

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: VaultPayload };

const VERDICT: Record<VaultState, { label: string; tone: string }> = {
  unlocked: { label: 'unlocked', tone: 'is-unlocked' },
  locked: { label: 'locked', tone: 'is-locked' },
  unauthenticated: { label: 'signed out', tone: 'is-signed-out' },
};

function ago(seconds: number | null): string {
  if (seconds === null) return '--';
  const min = Math.round(seconds / 60);
  if (min < 2) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function span(seconds: number | null): string {
  if (seconds === null) return '--';
  const abs = Math.abs(seconds);
  const min = Math.round(abs / 60);
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  const rest = min % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** the grant, in words: "12 hours", "90 minutes". */
function grant(ttlMinutes: number | null | undefined): string {
  if (!ttlMinutes || ttlMinutes <= 0) return '--';
  if (ttlMinutes % 60 === 0) return `${ttlMinutes / 60} hour${ttlMinutes === 60 ? '' : 's'}`;
  return `${ttlMinutes} minutes`;
}

/** the grant, short: "12h", "90m". */
function grantShort(ttlMinutes: number | null | undefined): string {
  if (!ttlMinutes || ttlMinutes <= 0) return '--';
  if (ttlMinutes % 60 === 0) return `${ttlMinutes / 60}h`;
  return `${ttlMinutes}m`;
}

/**
 * The grant and the window for one history row.
 *
 * - unlock row: how long it was unlocked FOR ("unlocked for 12 hours").
 * - lock row: how long it actually STAYED unlocked ("after 5h 01m"), marked
 *   when that is shorter than the grant - that is the row that says "this was
 *   cut short" instead of pretending the grant simply ran out.
 */
function windowOf(h: VaultTransition): { text: string; title: string; early: boolean } {
  if (h.to === 'unlocked') {
    if (h.ttlMinutes) {
      return {
        text: `unlocked for ${grant(h.ttlMinutes)}`,
        title: `granted ${h.ttlMinutes} minutes`,
        early: false,
      };
    }
    return {
      text: 'grant unknown',
      title: 'this row was written before the grant was recorded',
      early: false,
    };
  }
  if (h.to === 'locked') {
    if (h.unlockedForSeconds === null || h.unlockedForSeconds === undefined) {
      return {
        text: '--',
        title: 'the unlock row that opened this window is not in the log',
        early: false,
      };
    }
    const early = h.expiredEarly === true;
    const title = h.ttlMinutes
      ? `stayed unlocked ${span(h.unlockedForSeconds)} of a ${grant(h.ttlMinutes)} grant${
          early ? ' - cut short' : ''
        }`
      : `stayed unlocked ${span(h.unlockedForSeconds)} (grant not recorded)`;
    return {
      text: `after ${span(h.unlockedForSeconds)}${early ? ' · early' : ''}`,
      title,
      early,
    };
  }
  return { text: '--', title: '', early: false };
}

function stamp(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

// ---- monitor unlock approvals: client-side RSA-OAEP ------------------------
//
// Ported from vault-tab.html (`encryptForRunner` + the base64 helpers): the
// Approve form encrypts the typed master password IN THIS BROWSER with the
// request's RSA-2048 public key (SPKI, base64) and POSTs ONLY the ciphertext.
// The password never leaves the page in plaintext, and the field is cleared
// the moment the form is submitted -- the api relay never sees the password
// either, only the ciphertext it forwards to the engine.
//
// RSA-2048 + OAEP-SHA256 caps the plaintext at 190 bytes (256 - 2*32 - 2):
// a longer password fails LOUDLY here instead of a generic WebCrypto error.

const PLAINTEXT_LIMIT_BYTES = 190;

function bytesToB64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bin += String.fromCharCode(bytes[i] as number);
  }
  return btoa(bin);
}

function b64ToBytes(s: string): Uint8Array<ArrayBuffer> {
  if (!s) return new Uint8Array(0);
  let clean = s.trim().replace(/-/g, '+').replace(/_/g, '/');
  clean = clean.replace(/[^A-Za-z0-9+/]/g, '');
  const pad = clean.length % 4;
  if (pad === 2) clean += '==';
  else if (pad === 3) clean += '=';
  else if (pad === 1) clean = clean.slice(0, -1);
  const bin = atob(clean);
  // a plain `new Uint8Array(n)` is Uint8Array<ArrayBufferLike>, which
  // WebCrypto's BufferSource rejects -- allocate the ArrayBuffer explicitly.
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function encryptForRunner(plaintext: string, spkiPubBase64: string): Promise<string> {
  const plainBytes = new TextEncoder().encode(plaintext);
  if (plainBytes.length > PLAINTEXT_LIMIT_BYTES) {
    throw new Error('password too long for approval encryption -- maximum 190 bytes');
  }
  const key = await window.crypto.subtle.importKey(
    'spki',
    b64ToBytes(spkiPubBase64),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  );
  const ct = await window.crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, plainBytes);
  return bytesToB64(new Uint8Array(ct));
}

/** "4m 32s" / "58s" / "1h 5m" -- the same shape as the phone approval page. */
function countdownLeft(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m < 60) return r ? `${m}m ${r}s` : `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const APPROVALS_REFRESH_MS = 5_000;

type ApprovalsState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: VaultUnlockRequestsPayload };

type EngineStatusState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: VaultApprovalStatus };

/**
 * Unlock approvals (relay model): the queue of devices asking the monitor to
 * unlock their vault, approved HERE in the shell -- the phone's ntfy push
 * stays as a parallel channel, and the first approval wins.
 *
 * - polls every 5 s while the tab is active. the list rendered is exactly
 *   what the last poll returned: a request that expired or was approved
 *   elsewhere disappears on the next poll and its form unmounts with it --
 *   it can never linger as approvable.
 * - the countdown ticks every second from `expiresAt`; an expired row's
 *   form is disabled outright, not merely labelled.
 * - approve encrypts in-browser (see encryptForRunner above) and clears the
 *   password field the moment the form is submitted; deny needs no secret.
 *   every outcome -- sent, denied, failed -- prints loudly in the banner,
 *   never silently.
 */
function UnlockApprovals({ active }: { active: boolean }): ReactNode {
  const [queue, setQueue] = useState<ApprovalsState>({ phase: 'loading' });
  const [engine, setEngine] = useState<EngineStatusState>({ phase: 'loading' });
  const [now, setNow] = useState(() => Date.now());
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [busySid, setBusySid] = useState<string | null>(null);
  const [result, setResult] = useState<{ tone: 'sent' | 'bad'; title: string; body: string } | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await fetchVaultUnlockRequests();
      setQueue({ phase: 'ready', data });
    } catch (err) {
      const e = err as RequestError;
      setQueue((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    }
    try {
      const data = await fetchVaultApprovalStatus();
      setEngine({ phase: 'ready', data });
    } catch (err) {
      const e = err as RequestError;
      setEngine((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    }
  }, []);

  useLiveSync(
    ['vault'],
    () => {
      if (active) void load();
    },
    0,
  );

  useEffect(() => {
    if (!active) return;
    void load();
    const poll = window.setInterval(() => {
      if (!document.hidden) void load();
    }, APPROVALS_REFRESH_MS);
    // the countdown is local arithmetic on expiresAt; it ticks every second
    // so a 5-minute window reads live instead of jumping every poll.
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, load]);

  const approve = useCallback(
    async (req: VaultUnlockRequest): Promise<void> => {
      const pw = passwords[req.sid] ?? '';
      if (!pw) {
        setResult({
          tone: 'bad',
          title: 'no password typed',
          body: `type the master password for ${req.code ?? req.sid} first -- nothing was sent.`,
        });
        return;
      }
      if (!req.publicKey) {
        setResult({
          tone: 'bad',
          title: 'no public key on this request',
          body: `request ${req.sid} arrived without a public key, so the browser has nothing to encrypt with -- nothing was sent.`,
        });
        return;
      }
      // the field is cleared the MOMENT the password leaves the form: from
      // here on only this handler's local `pw` holds it, and it is dropped
      // when the handler returns. the browser never holds it after submit.
      setPasswords((prev) => ({ ...prev, [req.sid]: '' }));
      setBusySid(req.sid);
      setResult(null);
      try {
        const ciphertext = await encryptForRunner(pw, req.publicKey);
        await approveVaultUnlockRequest(req.sid, ciphertext);
        setResult({
          tone: 'sent',
          title: `approved ${req.code ?? req.sid}`,
          body: `ciphertext sent -- ${req.host ?? 'the device'} unlocks within a few seconds. the password field was cleared as soon as you submitted.`,
        });
        void load();
      } catch (err) {
        const e = err as RequestError;
        setResult({
          tone: 'bad',
          title: `approval failed for ${req.code ?? req.sid}`,
          body: `${e.message} -- ${e.hint}`,
        });
        void load();
      } finally {
        setBusySid(null);
      }
    },
    [passwords, load],
  );

  const deny = useCallback(
    async (req: VaultUnlockRequest): Promise<void> => {
      setBusySid(req.sid);
      setResult(null);
      try {
        await denyVaultUnlockRequest(req.sid);
        setResult({ tone: 'sent', title: `denied ${req.code ?? req.sid}`, body: 'the device was told no -- it stays locked.' });
        void load();
      } catch (err) {
        const e = err as RequestError;
        setResult({
          tone: 'bad',
          title: `denial failed for ${req.code ?? req.sid}`,
          body: `${e.message} -- ${e.hint}`,
        });
        void load();
      } finally {
        setBusySid(null);
      }
    },
    [load],
  );

  if (queue.phase === 'loading') {
    return (
      <div className="vault-approvals">
        <div className="vault-history-head">
          <span className="vault-history-title">unlock approvals</span>
        </div>
        <p className="dim vault-note">asking the engine for pending unlock requests…</p>
      </div>
    );
  }

  const pending = queue.phase === 'ready' ? queue.data.pending : [];
  const recent = queue.phase === 'ready' ? queue.data.recent : [];

  return (
    <div className="vault-approvals">
      <div className="vault-history-head">
        <span className="vault-history-title">unlock approvals</span>
        <span className="vault-history-sub">
          monitor relay -- approve here, or on your phone; first approval wins
        </span>
      </div>

      {engine.phase === 'ready' && (
        <p className="vault-note dim">
          engine relay: up
          {typeof engine.data.pending === 'number' ? ` · ${engine.data.pending} pending` : ''}
        </p>
      )}
      {engine.phase === 'error' && (
        <p className="vault-note dim">
          engine relay status: {engine.message} -- {engine.hint}
        </p>
      )}

      {queue.phase === 'error' && (
        <>
          <Notice kind="bad" title={queue.message} body={queue.hint} />
          <button type="button" className="retry" onClick={() => void load()}>
            try again
          </button>
        </>
      )}

      {queue.phase === 'ready' && pending.length === 0 && (
        <p className="vault-note dim">no unlock requests waiting -- a device that needs unlocking shows up here within 5s.</p>
      )}

      {pending.map((req) => {
        const expiresMs = req.expiresAt ? Date.parse(req.expiresAt) : null;
        const expired = expiresMs !== null && expiresMs <= now;
        const busy = busySid === req.sid;
        return (
          <div key={req.sid} className={cx('vault-approval', expired && 'is-stale')}>
            <div className="vault-approval-head">
              {req.code && (
                <span className="vault-request-code" title="must match the number on the requesting device">
                  {req.code}
                </span>
              )}
              <span className="vault-approval-meta">
                <strong>{req.host ?? 'unknown host'}</strong>
                {req.agent ? ` · ${req.agent}` : ''}
                {req.model ? ` (${req.model})` : ''}
                {req.ctx ? ` · ${req.ctx}` : ''}
              </span>
              <span className={cx('vault-approval-countdown', expired && 'is-bad')}>
                {expiresMs === null
                  ? 'no expiry on this request'
                  : expired
                    ? 'expired -- clears on next poll'
                    : `valid for ${countdownLeft(expiresMs - now)} more`}
              </span>
            </div>
            {expired ? (
              <p className="vault-note dim">
                this request already expired -- the device stopped waiting, so nothing here can approve it any more.
              </p>
            ) : !req.publicKey ? (
              <p className="vault-note dim">
                this request has no public key, so the browser cannot encrypt an approval for it -- ask the device for a
                fresh request.
              </p>
            ) : (
              <form
                className="vault-approval-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void approve(req);
                }}
              >
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Bitwarden master password"
                  aria-label={`master password to approve ${req.code ?? req.sid}`}
                  value={passwords[req.sid] ?? ''}
                  disabled={busy}
                  onChange={(e) => setPasswords((prev) => ({ ...prev, [req.sid]: e.target.value }))}
                />
                <button type="submit" className="vault-unlock" disabled={busy}>
                  {busy ? 'approving…' : 'approve'}
                </button>
                <button type="button" className="vault-deny" disabled={busy} onClick={() => void deny(req)}>
                  deny
                </button>
              </form>
            )}
          </div>
        );
      })}

      {queue.phase === 'ready' && pending.length > 0 && (
        <p className="vault-note dim">
          the password is encrypted in this browser with the request's public key -- only the ciphertext leaves this
          page, and the field clears the moment you submit. biometric 1-tap stays phone-only for now: approval from
          here is manual entry.
        </p>
      )}

      {result && (
        <div className={cx('vault-request', result.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{result.title}</strong> — {result.body}
        </div>
      )}

      {recent.length > 0 && (
        <>
          <div className="vault-history-head">
            <span className="vault-history-title">recent decisions</span>
            <span className="vault-history-sub">{recent.length} decided request(s) · newest first</span>
          </div>
          <table className="vault-table">
            <thead>
              <tr>
                <th>when</th>
                <th>decision</th>
                <th>request</th>
                <th>approved by</th>
                <th>ago</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((req) => {
                const decidedAt = req.approvedAt ?? req.deniedAt ?? req.completedAt ?? req.requestedAt;
                return (
                  <tr key={req.sid} className={cx('vault-row', req.status === 'approved' || req.status === 'completed' ? 'is-unlocked' : 'is-locked')}>
                    <td className="vault-when">{decidedAt ? stamp(decidedAt) : '--'}</td>
                    <td>
                      <span className={cx('vault-to', req.status === 'approved' || req.status === 'completed' ? 'is-unlocked' : 'is-locked')}>
                        {req.status}
                      </span>
                    </td>
                    <td className="vault-identity">
                      {req.code ? `${req.code} · ` : ''}
                      {req.host ?? req.sid}
                      {req.agent ? ` · ${req.agent}` : ''}
                    </td>
                    <td>{req.approvedBy ?? '--'}</td>
                    <td className="dim">{decidedAt ? ago(Math.round((Date.now() - Date.parse(decidedAt)) / 1000)) : '--'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

type LoginApprovalsState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; data: VaultLoginRequestsPayload };

/**
 * Login approvals (relay model): the queue of devices that are LOGGED
 * OUT and asking the monitor to log them in -- approved HERE in the
 * shell, exactly like unlock approvals, but with a LOGIN badge + the
 * target email on every row, and a second field for the TOTP code.
 *
 * - polls every 5 s while the tab is active. the list rendered is
 *   exactly what the last poll returned: a request that expired or
 *   was approved elsewhere disappears on the next poll and its form
 *   unmounts with it -- it can never linger as approvable.
 * - the countdown ticks every second from `expiresAt`; an expired
 *   row's form is disabled outright, not merely labelled.
 * - approve encrypts in-browser (see encryptForRunner above): the
 *   payload is one JSON blob {"pw", "totp"} -- the TOTP is omitted
 *   when the field is empty, for accounts with no 2FA -- and clears
 *   BOTH fields the moment the form is submitted; deny needs no
 *   secret. the TOTP is always typed fresh, never saved. the master
 *   password can come from the saved 1-tap key instead (passkey
 *   gate, same as the banner) or be remembered for 1-tap after this
 *   approval. every outcome -- sent, denied, failed -- prints loudly
 *   in the banner, never silently.
 * - the email on the row is the account the device will log in as:
 *   check it before approving -- a login for the wrong mailbox logs
 *   the device into the wrong vault.
 */
function LoginApprovals({ active }: { active: boolean }): ReactNode {
  const [queue, setQueue] = useState<LoginApprovalsState>({ phase: 'loading' });
  const [engine, setEngine] = useState<EngineStatusState>({ phase: 'loading' });
  const [now, setNow] = useState(() => Date.now());
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [totps, setTotps] = useState<Record<string, string>>({});
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [rememberKey, setRememberKey] = useState(true);
  const [busySid, setBusySid] = useState<string | null>(null);
  const [result, setResult] = useState<{ tone: 'sent' | 'bad'; title: string; body: string } | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const data = await fetchVaultLoginRequests();
      setQueue({ phase: 'ready', data });
    } catch (err) {
      const e = err as RequestError;
      setQueue((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    }
    try {
      const data = await fetchVaultLoginApprovalStatus();
      setEngine({ phase: 'ready', data });
    } catch (err) {
      const e = err as RequestError;
      setEngine((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    }
  }, []);

  useEffect(() => {
    void hasSavedMasterPassword().then(setHasSavedKey);
  }, []);

  useLiveSync(
    ['vault'],
    () => {
      if (active) void load();
    },
    0,
  );

  useEffect(() => {
    if (!active) return;
    void load();
    const poll = window.setInterval(() => {
      if (!document.hidden) void load();
    }, APPROVALS_REFRESH_MS);
    // the countdown is local arithmetic on expiresAt; it ticks every second
    // so a 5-minute window reads live instead of jumping every poll.
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [active, load]);

  const fillSavedPassword = useCallback(async (req: VaultLoginRequest): Promise<void> => {
    try {
      const pw = await loadSavedMasterPassword();
      if (!pw) {
        setResult({
          tone: 'bad',
          title: 'no saved password',
          body: 'the 1-tap key holds no master password -- type it in the field instead.',
        });
        return;
      }
      setPasswords((prev) => ({ ...prev, [req.sid]: pw }));
    } catch (err) {
      const e = err as Error;
      setResult({
        tone: 'bad',
        title: 'passkey check failed',
        body: `${e.message} -- the saved password was not filled; type it in the field instead.`,
      });
    }
  }, []);

  const approve = useCallback(
    async (req: VaultLoginRequest): Promise<void> => {
      const pw = passwords[req.sid] ?? '';
      if (!pw) {
        setResult({
          tone: 'bad',
          title: 'no password typed',
          body: `type the master password for ${req.code ?? req.sid} first -- nothing was sent.`,
        });
        return;
      }
      const totp = (totps[req.sid] ?? '').trim();
      if (totp !== '' && !/^[0-9]{6}$/.test(totp)) {
        setResult({
          tone: 'bad',
          title: 'bad TOTP code',
          body: 'the TOTP is exactly 6 digits from your authenticator -- fix it and approve again. nothing was sent.',
        });
        return;
      }
      if (!req.publicKey) {
        setResult({
          tone: 'bad',
          title: 'no public key on this request',
          body: `request ${req.sid} arrived without a public key, so the browser has nothing to encrypt with -- nothing was sent.`,
        });
        return;
      }
      // both fields are cleared the MOMENT they leave the form: from
      // here on only this handler's locals hold them, and they are
      // dropped when the handler returns. the browser never holds
      // them after submit.
      setPasswords((prev) => ({ ...prev, [req.sid]: '' }));
      setTotps((prev) => ({ ...prev, [req.sid]: '' }));
      setBusySid(req.sid);
      setResult(null);
      try {
        if (rememberKey && !hasSavedKey) {
          await saveMasterPasswordForOneTap(pw, false);
          setHasSavedKey(true);
        }
        // one blob: the password + the TOTP (omitted when empty, for
        // accounts with no 2FA). the device decrypts it locally and
        // runs `bw login <email>` -- the TOTP goes as --method 0
        // --code only when it is present.
        const payload = totp === '' ? { pw } : { pw, totp };
        const ciphertext = await encryptForRunner(JSON.stringify(payload), req.publicKey);
        await approveVaultLoginRequest(req.sid, ciphertext);
        setResult({
          tone: 'sent',
          title: `approved login ${req.code ?? req.sid}`,
          body: `ciphertext sent -- ${req.host ?? 'the device'} logs in as ${req.email ?? 'the requested account'} within a few seconds. both fields were cleared as soon as you submitted.`,
        });
        void load();
      } catch (err) {
        const e = err as RequestError;
        setResult({
          tone: 'bad',
          title: `login approval failed for ${req.code ?? req.sid}`,
          body: `${e.message} -- ${e.hint}`,
        });
        void load();
      } finally {
        setBusySid(null);
      }
    },
    [passwords, totps, rememberKey, hasSavedKey, load],
  );

  const deny = useCallback(
    async (req: VaultLoginRequest): Promise<void> => {
      setBusySid(req.sid);
      setResult(null);
      try {
        await denyVaultLoginRequest(req.sid);
        setResult({ tone: 'sent', title: `denied login ${req.code ?? req.sid}`, body: 'the device was told no -- it stays logged out.' });
        void load();
      } catch (err) {
        const e = err as RequestError;
        setResult({
          tone: 'bad',
          title: `login denial failed for ${req.code ?? req.sid}`,
          body: `${e.message} -- ${e.hint}`,
        });
        void load();
      } finally {
        setBusySid(null);
      }
    },
    [load],
  );

  if (queue.phase === 'loading') {
    return (
      <div className="vault-approvals">
        <div className="vault-history-head">
          <span className="vault-history-title">login approvals</span>
        </div>
        <p className="dim vault-note">asking the engine for pending login requests…</p>
      </div>
    );
  }

  const pending = queue.phase === 'ready' ? queue.data.pending : [];
  const recent = queue.phase === 'ready' ? queue.data.recent : [];

  return (
    <div className="vault-approvals">
      <div className="vault-history-head">
        <span className="vault-history-title">login approvals</span>
        <span className="vault-history-sub">
          monitor relay -- a logged-out device asks to log in; check the email, then approve with password + TOTP
        </span>
      </div>

      {engine.phase === 'ready' && (
        <p className="vault-note dim">
          engine relay: up
          {typeof engine.data.pending === 'number' ? ` · ${engine.data.pending} pending` : ''}
        </p>
      )}
      {engine.phase === 'error' && (
        <p className="vault-note dim">
          engine relay status: {engine.message} -- {engine.hint}
        </p>
      )}

      {queue.phase === 'error' && (
        <>
          <Notice kind="bad" title={queue.message} body={queue.hint} />
          <button type="button" className="retry" onClick={() => void load()}>
            try again
          </button>
        </>
      )}

      {queue.phase === 'ready' && pending.length === 0 && (
        <p className="vault-note dim">no login requests waiting -- a logged-out device that needs logging in shows up here within 5s.</p>
      )}

      {pending.map((req) => {
        const expiresMs = req.expiresAt ? Date.parse(req.expiresAt) : null;
        const expired = expiresMs !== null && expiresMs <= now;
        const busy = busySid === req.sid;
        return (
          <div key={req.sid} className={cx('vault-approval', expired && 'is-stale')}>
            <div className="vault-approval-head">
              <span className="vault-login-badge" title="a LOGIN request -- this device is logged out, not merely locked">
                LOGIN
              </span>
              {req.code && (
                <span className="vault-request-code" title="must match the number on the requesting device">
                  {req.code}
                </span>
              )}
              <span className="vault-approval-meta">
                <strong>{req.email ?? 'unknown account'}</strong>
                {' · '}
                {req.host ?? 'unknown host'}
                {req.agent ? ` · ${req.agent}` : ''}
                {req.model ? ` (${req.model})` : ''}
                {req.ctx ? ` · ${req.ctx}` : ''}
              </span>
              <span className={cx('vault-approval-countdown', expired && 'is-bad')}>
                {expiresMs === null
                  ? 'no expiry on this request'
                  : expired
                    ? 'expired -- clears on next poll'
                    : `valid for ${countdownLeft(expiresMs - now)} more`}
              </span>
            </div>
            {expired ? (
              <p className="vault-note dim">
                this request already expired -- the device stopped waiting, so nothing here can approve it any more.
              </p>
            ) : !req.publicKey ? (
              <p className="vault-note dim">
                this request has no public key, so the browser cannot encrypt an approval for it -- ask the device for a
                fresh request.
              </p>
            ) : (
              <form
                className="vault-approval-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void approve(req);
                }}
              >
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Bitwarden master password"
                  aria-label={`master password to approve login ${req.code ?? req.sid}`}
                  value={passwords[req.sid] ?? ''}
                  disabled={busy}
                  onChange={(e) => setPasswords((prev) => ({ ...prev, [req.sid]: e.target.value }))}
                />
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  spellCheck={false}
                  placeholder="TOTP · 6 digits"
                  aria-label={`TOTP code to approve login ${req.code ?? req.sid}`}
                  value={totps[req.sid] ?? ''}
                  disabled={busy}
                  onChange={(e) => setTotps((prev) => ({ ...prev, [req.sid]: e.target.value.replace(/[^0-9]/g, '').slice(0, 6) }))}
                />
                <button type="submit" className="vault-unlock" disabled={busy}>
                  {busy ? 'approving…' : 'approve login'}
                </button>
                <button type="button" className="vault-deny" disabled={busy} onClick={() => void deny(req)}>
                  deny
                </button>
                {hasSavedKey && (
                  <button type="button" className="vault-deny" disabled={busy} onClick={() => void fillSavedPassword(req)}>
                    use saved password
                  </button>
                )}
              </form>
            )}
            {!expired && req.publicKey && !hasSavedKey && (
              <label className="vault-note dim" style={{ display: 'block', marginTop: '8px' }}>
                <input
                  type="checkbox"
                  checked={rememberKey}
                  disabled={busy}
                  onChange={(e) => setRememberKey(e.target.checked)}
                />{' '}
                remember this password for 1-tap approvals (passkey-protected, this browser only)
              </label>
            )}
          </div>
        );
      })}

      {queue.phase === 'ready' && pending.length > 0 && (
        <p className="vault-note dim">
          the password + TOTP are encrypted in this browser with the request's public key -- only the ciphertext leaves
          this page, and both fields clear the moment you submit. the TOTP is always typed fresh and is never saved; leave
          it empty only if this account has no two-factor auth. a device that logs in as one email is pinned to it -- a
          later login request for a different email is refused by the engine.
        </p>
      )}

      {result && (
        <div className={cx('vault-request', result.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{result.title}</strong> — {result.body}
        </div>
      )}

      {recent.length > 0 && (
        <>
          <div className="vault-history-head">
            <span className="vault-history-title">recent login decisions</span>
            <span className="vault-history-sub">{recent.length} decided request(s) · newest first</span>
          </div>
          <table className="vault-table">
            <thead>
              <tr>
                <th>when</th>
                <th>decision</th>
                <th>request</th>
                <th>approved by</th>
                <th>ago</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((req) => {
                const decidedAt = req.approvedAt ?? req.deniedAt ?? req.completedAt ?? req.requestedAt;
                return (
                  <tr key={req.sid} className={cx('vault-row', req.status === 'approved' || req.status === 'completed' ? 'is-unlocked' : 'is-locked')}>
                    <td className="vault-when">{decidedAt ? stamp(decidedAt) : '--'}</td>
                    <td>
                      <span className={cx('vault-to', req.status === 'approved' || req.status === 'completed' ? 'is-unlocked' : 'is-locked')}>
                        {req.status}
                      </span>
                    </td>
                    <td className="vault-identity">
                      {req.code ? `${req.code} · ` : ''}
                      {req.email ?? req.host ?? req.sid}
                      {req.host ? ` · ${req.host}` : ''}
                      {req.agent ? ` · ${req.agent}` : ''}
                    </td>
                    <td>{req.approvedBy ?? '--'}</td>
                    <td className="dim">{decidedAt ? ago(Math.round((Date.now() - Date.parse(decidedAt)) / 1000)) : '--'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

export default function VaultStatus({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [asking, setAsking] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [request, setRequest] = useState<{ tone: 'sent' | 'bad'; title: string; body: string } | null>(null);

  const load = useCallback(async (fresh = false): Promise<void> => {
    try {
      const data = await fetchVaultStatus(fresh);
      setState({ phase: 'ready', data });
      if (data.state === 'unlocked') {
        setRequest(null);
      }
    } catch (err) {
      const e = err as RequestError;
      setState((prev) => (prev.phase === 'ready' ? prev : { phase: 'error', message: e.message, hint: e.hint }));
    } finally {
    }
  }, []);

  const ask = useCallback(async (): Promise<void> => {
    setAsking(true);
    setRequest(null);
    try {
      const payload = await requestVaultUnlock();
      setRequest({ tone: 'sent', title: 'sent to your phone', body: payload.detail });
      void load(true);
    } catch (err) {
      const e = err as RequestError;
      setRequest({ tone: 'bad', title: e.message, body: e.hint });
    } finally {
      setAsking(false);
    }
  }, [load]);

  const runSync = useCallback(async (): Promise<void> => {
    setSyncing(true);
    setRequest(null);
    try {
      const payload = await syncVault();
      setRequest({
        tone: payload.ok ? 'sent' : 'bad',
        title: payload.ok ? 'vault cache' : `sync ${payload.action}`,
        body: payload.message,
      });
    } catch (err) {
      const e = err as RequestError;
      setRequest({ tone: 'bad', title: e.message, body: e.hint });
    } finally {
      setSyncing(false);
      // re-read lastSync even on refusal: the message is the helper's, the number
      // is still the cli's
      void load(true);
    }
  }, [load]);

  useLiveSync(
    ['vault'],
    () => {
      if (active) void load();
    },
    0,
  );

  useEffect(() => {
    if (!active) return;
    void load(true);

    const inFlight =
      state.phase === 'ready' &&
      state.data.request &&
      (state.data.request.phase === 'requesting' ||
        state.data.request.phase === 'sent' ||
        state.data.request.phase === 'waiting' ||
        state.data.request.phase === 'unlocking');

    const intervalMs = inFlight || asking ? 2_000 : REFRESH_MS;

    const timer = window.setInterval(() => {
      if (!document.hidden) void load(Boolean(inFlight || asking));
    }, intervalMs);

    const onVisibility = () => {
      if (!document.hidden) void load(true);
    };

    window.addEventListener('focus', onVisibility);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onVisibility);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active, load, asking, state]);

  if (state.phase === 'loading') return <p className="dim vault-note">asking the bitwarden cli…</p>;
  if (state.phase === 'error') {
    const isMissingLocalCli = /bitwarden cli \(bw\) is not on PATH/i.test(state.message);
    return (
      <div className="vault-wrap">
        {isMissingLocalCli ? (
          <div className="vault-card" style={{ marginBottom: '12px' }}>
            <div className="vault-card-head" style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span className="vault-badge is-unlocked">CLOUD RELAY</span>
              <span className="dim" style={{ fontSize: '12.5px' }}>
                Jarvis approval controller — devices send unlock requests here in real time
              </span>
            </div>
          </div>
        ) : (
          <>
            <Notice kind="bad" title={state.message} body={state.hint} />
            <button type="button" className="retry" onClick={() => void load()}>
              try again
            </button>
          </>
        )}
        <VaultLeasesPanel active={active} />
        <DeviceVaultStatuses active={active} />
        <UnlockApprovals active={active} />
        <LoginApprovals active={active} />
      </div>
    );
  }

  const { data } = state;
  const verdict = VERDICT[data.state] ?? { label: data.state, tone: 'is-signed-out' };
  const sessionValue = !data.session.present
    ? 'no key on disk'
    : data.session.error
      ? data.session.error
      : data.session.expiresInSeconds !== null && data.session.expiresInSeconds > 0
        ? `valid · ${span(data.session.ageSeconds)} old · granted ${grantShort(data.session.ttlMinutes ?? 60)} · expires in ${span(data.session.expiresInSeconds)}`
        : 'expired';

  return (
    <div className="vault-wrap">
      <div className="vault-head">
        <span className={cx('vault-chip', verdict.tone)}>{verdict.label}</span>
        <span className="vault-title">bitwarden vault</span>
        <span className="vault-sub">{data.detail}</span>
        <span className="grow" />
        {data.state === 'unlocked' && (
          <button
            type="button"
            className="vault-unlock"
            onClick={() => void runSync()}
            disabled={syncing}
            title="run bw sync now (the helper refuses unless the vault is unlocked)"
          >
            {syncing ? 'syncing…' : 'sync now'}
          </button>
        )}
        {data.state !== 'unlocked' && (
          <button type="button" className="vault-unlock" onClick={() => void ask()} disabled={asking}>
            {asking ? 'sending…' : 'send to phone'}
          </button>
        )}
        <LastUpdatedBadge checkedAt={data.account.lastSync} label="VAULT SYNC" ttlMs={STALE_SYNC_MS} />
      </div>

      {data.request && (data.state !== 'unlocked' || data.request.phase === 'unlocked') && (
        <div
          className={cx(
            'vault-request',
            data.request.phase === 'timeout' || data.request.phase === 'failed' ? 'is-bad' : 'is-sent',
          )}
          role="status"
        >
          {data.request.code && (
            <span className="vault-request-code" title="must match the number on your phone">
              {data.request.code}
            </span>
          )}
          <span>
            <strong>{data.request.phase}</strong> — {data.request.message}
            {data.request.code ? ' · match this code with the one on your phone' : ''}
          </span>
        </div>
      )}

      {request && !data.request && data.state !== 'unlocked' && (
        <div className={cx('vault-request', request.tone === 'sent' ? 'is-sent' : 'is-bad')} role="status">
          <strong>{request.title}</strong> — {request.body}
        </div>
      )}

      <VaultLeasesPanel active={active} />

      <dl className="vault-facts">
        <div>
          <dt>account</dt>
          <dd>{data.account.email ?? '--'}</dd>
        </div>
        <div>
          <dt>server</dt>
          <dd title={data.account.server ?? undefined}>{data.account.server ?? '--'}</dd>
        </div>
        <div>
          <dt>session key</dt>
          <dd className={cx(data.session.error && 'is-warn', 'is-wrap')}>{sessionValue}</dd>
        </div>
        <div>
          <dt>last sync</dt>
          <dd
            className={cx(
              data.account.lastSyncAgeSeconds !== null &&
                data.account.lastSyncAgeSeconds * 1000 > STALE_SYNC_MS &&
                'is-warn',
            )}
            title="age of the cli's local cache: anything added or edited in the web vault after this is not on disk yet"
          >
            {data.account.lastSync
              ? `${ago(data.account.lastSyncAgeSeconds)} · ${stamp(data.account.lastSync)}`
              : 'never synced'}
          </dd>
        </div>
        <div>
          <dt>cli</dt>
          <dd>{data.cli.version ?? 'unknown version'}</dd>
        </div>
        <div>
          <dt>user id</dt>
          <dd className="vault-mono">{data.account.userId ?? '--'}</dd>
        </div>
      </dl>

      {data.state !== 'unlocked' && (
        <p className="vault-note dim">
          <em>send to phone</em> fires mainframe's 1-tap approval: an ntfy push with a match code, and the password comes
          back encrypted to a key that only exists here. approve on your phone and this panel flips on its own within{' '}
          {REFRESH_MS / 1000}s — nothing is unlocked until you tap.
        </p>
      )}

      {data.state === 'unlocked' && (
        <p className="vault-note dim">
          <em>sync now</em> pulls what the server has into the cli's local cache. env-sync, find-note and env-audit do the
          same before they read, but only once the cache is over 12h old — press it after adding or editing secrets in the
          web vault.
        </p>
      )}

      <UnlockApprovals active={active} />
      <LoginApprovals active={active} />

      <div className="vault-history-head">
        <span className="vault-history-title">lock / unlock history</span>
        <span className="vault-history-sub">
          {data.historyError
            ? data.historyError
            : data.history.length === 0
              ? `nothing recorded yet — the api writes one line per state change to ${data.historyFile ?? '(no path)'}`
              : `${data.history.length} transition(s) · newest first`}
        </span>
      </div>

      {data.history.length > 0 && (
        <table className="vault-table">
          <thead>
            <tr>
              <th>when</th>
              <th>change</th>
              <th>caller / identity</th>
              <th>session</th>
              <th>ago</th>
            </tr>
          </thead>
          <tbody>
            {data.history.map((h, idx) => {
              const win = windowOf(h);
              return (
                <tr key={`${h.at}-${idx}`} className={cx('vault-row', h.to === 'unlocked' ? 'is-unlocked' : 'is-locked')}>
                  <td className="vault-when">{stamp(h.at)}</td>
                  <td>
                    <span className="vault-from">{h.from}</span>
                    <span className="vault-arrow"> → </span>
                    <span className={cx('vault-to', h.to === 'unlocked' ? 'is-unlocked' : 'is-locked')}>{h.to}</span>
                  </td>
                  <td className="vault-identity">
                    {h.agent || h.context ? (
                      <div className="vault-caller-wrap">
                        <span className={cx('vault-caller-icon', `is-${h.agent ?? 'cli'}`)}>
                          {h.agent === 'browser' ? '🌐' : h.agent === 'system' ? '⏱️' : h.agent === 'cli' ? '💻' : '🤖'}
                        </span>
                        <div className="vault-caller-meta">
                          <span className="vault-caller-agent">
                            {h.agent ?? 'cli'}
                            {h.model ? <span className="vault-caller-model">({h.model})</span> : null}
                          </span>
                          {h.context ? (
                            <span className="vault-caller-context" title={h.host ? `${h.context} @ ${h.host}` : h.context}>
                              {h.context}
                              {h.host ? <span className="vault-caller-host"> @ {h.host}</span> : null}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ) : (
                      <span className="vault-caller-empty">—</span>
                    )}
                  </td>
                  <td className={cx('vault-window', win.early && 'is-early')} title={win.title}>
                    {win.text}
                  </td>
                  <td className="dim">{ago(Math.round((Date.now() - Date.parse(h.at)) / 1000))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

function DeviceVaultStatuses({ active }: { active: boolean }): ReactNode {
  const [devices, setDevices] = useState<VaultDeviceStatusRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const res = await fetchVaultDevicesStatus();
      setDevices(res.devices);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useLiveSync(
    ['vault'],
    () => {
      if (active) void load();
    },
    0,
  );

  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [active, load]);

  return (
    <div className="vault-card" style={{ marginBottom: '12px' }}>
      <div className="vault-card-head" style={{ gap: '10px', justifyContent: 'space-between' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
          <strong>device vault statuses</strong>
          <span className="dim" style={{ fontSize: '12px' }}>live tailnet lock state (no secrets transferred)</span>
        </div>
        <button type="button" className="vault-sync-btn" onClick={() => void load()} disabled={loading}>
          {loading ? 'checking…' : 'refresh'}
        </button>
      </div>
      {err ? (
        <p className="dim" style={{ color: 'var(--red)', margin: '8px 0 0' }}>{err}</p>
      ) : !devices ? (
        <p className="dim" style={{ margin: '8px 0 0' }}>checking devices…</p>
      ) : devices.length === 0 ? (
        <p className="dim" style={{ margin: '8px 0 0' }}>no SSH-capable devices on tailnet.</p>
      ) : (
        <table className="vault-table" style={{ marginTop: '8px' }}>
          <thead>
            <tr>
              <th>device</th>
              <th>tailnet ip</th>
              <th>vault state</th>
              <th>detail</th>
            </tr>
          </thead>
          <tbody>
            {devices.map((d) => (
              <tr key={d.id}>
                <td><strong>{d.name}</strong></td>
                <td className="vault-mono">{d.ip ?? '--'}</td>
                <td>
                  <span
                    className={cx(
                      'vault-badge',
                      d.state === 'unlocked'
                        ? 'is-unlocked'
                        : d.state === 'locked'
                          ? 'is-locked'
                          : 'is-signed-out',
                    )}
                  >
                    {d.state}
                  </span>
                </td>
                <td className="dim">{d.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Passkey2faCard />
    </div>
  );
}

function Passkey2faCard(): ReactNode {
  const [keys, setKeys] = useState<PasskeyRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setKeys(await fetchPasskeys());
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const onEnroll = async () => {
    setBusy(true);
    setErr(null);
    try {
      await enrollPasskey();
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onRevoke = async (id: string) => {
    setBusy(true);
    setErr(null);
    try {
      await revokePasskey(id);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: '1px solid var(--line)' }}>
      <div className="vault-card-head" style={{ gap: '10px', justifyContent: 'space-between' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
          <strong>passkey 2-step login</strong>
          <span className="dim" style={{ fontSize: '12px' }}>
            {keys && keys.length > 0 ? `${keys.length} enrolled (2FA active)` : 'enroll a passkey to require 2FA on site login'}
          </span>
        </div>
        <button type="button" className="vault-sync-btn" onClick={() => void onEnroll()} disabled={busy}>
          {busy ? 'enrolling…' : '+ add passkey'}
        </button>
      </div>
      {err && <p className="dim" style={{ color: 'var(--red)', margin: '6px 0 0' }}>{err}</p>}
      {keys && keys.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '8px' }}>
          {keys.map((k) => (
            <span
              key={k.credentialId}
              className="vault-badge is-unlocked"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}
            >
              <span>{k.label}</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onRevoke(k.credentialId)}
                style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', textDecoration: 'underline', padding: 0, fontSize: '11px' }}
              >
                revoke
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Global real-time vault approval banner: mounts above all tabs in
 * App.tsx so any device's unlock OR login request pops up immediately
 * via SSE (`vault`) regardless of which tab is open, and can be
 * approved (RSA-2048 in-browser) or denied right away without storing
 * the password anywhere. Login rows carry the LOGIN badge + target
 * email and a TOTP field (typed fresh, never saved), exactly like the
 * vault tab's login approvals section -- a logged-out device must
 * never be invisible just because the vault tab is not open.
 */
export function GlobalVaultApprovalsBanner({
  authed,
  onOpenVault,
}: {
  authed: boolean;
  onOpenVault: () => void;
}): ReactNode {
  const [requests, setRequests] = useState<VaultUnlockRequest[]>([]);
  const [loginRequests, setLoginRequests] = useState<VaultLoginRequest[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [passwords, setPasswords] = useState<Record<string, string>>({});
  const [totps, setTotps] = useState<Record<string, string>>({});
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [rememberKey, setRememberKey] = useState(true);
  const [busySid, setBusySid] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: 'sent' | 'bad'; text: string } | null>(null);
  const seenSidsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    void hasSavedMasterPassword().then(setHasSavedKey);
  }, []);

  useEffect(() => {
    if (!note) return;
    const t = window.setTimeout(() => setNote(null), 4000);
    return () => window.clearTimeout(t);
  }, [note]);

  const load = useCallback(async (): Promise<void> => {
    if (!authed) return;
    try {
      const data = await fetchVaultUnlockRequests();
      setRequests(data.pending ?? []);
    } catch {
      // global banner stays silent on transient network errors; #vault tab surfaces details loudly
    }
    try {
      const data = await fetchVaultLoginRequests();
      setLoginRequests(data.pending ?? []);
    } catch {
      // same silence as unlock: the vault tab's login section is the loud surface
    }
  }, [authed]);

  useLiveSync(
    ['vault'],
    () => {
      if (authed) void load();
    },
    0,
  );

  useEffect(() => {
    if (!authed) {
      setRequests([]);
      setLoginRequests([]);
      return;
    }
    void load();
    const poll = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 10_000);
    const onFocus = () => {
      if (!document.hidden) void load();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.clearInterval(poll);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [authed, load]);

  const pending = requests.filter((r) => r.status === 'pending' && (!r.expiresAt || Date.parse(r.expiresAt) > now));
  const pendingLogin = loginRequests.filter((r) => r.status === 'pending' && (!r.expiresAt || Date.parse(r.expiresAt) > now));

  useEffect(() => {
    if (pending.length + pendingLogin.length === 0) return;
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [pending.length, pendingLogin.length]);

  useEffect(() => {
    for (const r of pending) {
      if (!seenSidsRef.current.has(r.sid)) {
        seenSidsRef.current.add(r.sid);
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          try {
            new Notification(`Vault Unlock Request [${r.code ?? r.sid}]`, {
              body: `${r.host || r.agent || r.deviceId || 'Device'}: ${r.ctx || 'Bitwarden unlock'}`,
              tag: `vault-${r.sid}`,
            });
          } catch {
            // ignore notification errors
          }
        }
      }
    }
    for (const r of pendingLogin) {
      if (!seenSidsRef.current.has(r.sid)) {
        seenSidsRef.current.add(r.sid);
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          try {
            new Notification(`Vault LOGIN Request [${r.code ?? r.sid}]`, {
              body: `${r.host || r.agent || r.deviceId || 'Device'} wants to log in as ${r.email ?? 'unknown account'}`,
              tag: `vault-login-${r.sid}`,
            });
          } catch {
            // ignore notification errors
          }
        }
      }
    }
  }, [pending, pendingLogin]);

  if (!authed || (pending.length === 0 && pendingLogin.length === 0 && !note)) return null;

  const approve = async (req: VaultUnlockRequest): Promise<void> => {
    let pw = passwords[req.sid] ?? '';
    if (!pw && hasSavedKey) {
      try {
        pw = (await loadSavedMasterPassword()) ?? '';
      } catch (err) {
        setNote({ tone: 'bad', text: err instanceof Error ? err.message : 'Passkey verification failed.' });
        return;
      }
    }
    if (!pw) {
      setNote({ tone: 'bad', text: `Type master password once for [${req.code ?? req.sid}] to enable 1-tap.` });
      return;
    }
    if (!req.publicKey) {
      setNote({ tone: 'bad', text: `Request ${req.sid} has no RSA public key.` });
      return;
    }
    setPasswords((prev) => ({ ...prev, [req.sid]: '' }));
    setBusySid(req.sid);
    setNote(null);
    try {
      if (rememberKey && !hasSavedKey) {
        await saveMasterPasswordForOneTap(pw, false);
        setHasSavedKey(true);
      }
      const ciphertext = await encryptForRunner(pw, req.publicKey);
      await approveVaultUnlockRequest(req.sid, ciphertext);
      setNote({
        tone: 'sent',
        text: `Approved [${req.code ?? req.sid}] for ${req.host || req.agent || req.deviceId || 'device'}.`,
      });
      void load();
    } catch (err) {
      setNote({ tone: 'bad', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusySid(null);
    }
  };

  const deny = async (req: VaultUnlockRequest): Promise<void> => {
    setPasswords((prev) => ({ ...prev, [req.sid]: '' }));
    setBusySid(req.sid);
    setNote(null);
    try {
      await denyVaultUnlockRequest(req.sid);
      setNote({ tone: 'sent', text: `Denied [${req.code ?? req.sid}].` });
      void load();
    } catch (err) {
      setNote({ tone: 'bad', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusySid(null);
    }
  };

  // login approve mirrors the vault tab's login section exactly: one
  // {"pw","totp"} blob (totp omitted when empty, for accounts with no
  // 2FA), RSA-OAEP in-browser, both fields cleared on submit. the
  // TOTP is always typed fresh and never saved; the password may come
  // from the saved 1-tap key, same as an unlock row.
  const approveLogin = async (req: VaultLoginRequest): Promise<void> => {
    let pw = passwords[req.sid] ?? '';
    if (!pw && hasSavedKey) {
      try {
        pw = (await loadSavedMasterPassword()) ?? '';
      } catch (err) {
        setNote({ tone: 'bad', text: err instanceof Error ? err.message : 'Passkey verification failed.' });
        return;
      }
    }
    if (!pw) {
      setNote({ tone: 'bad', text: `Type master password once for login [${req.code ?? req.sid}] to enable 1-tap.` });
      return;
    }
    const totp = (totps[req.sid] ?? '').trim();
    if (totp !== '' && !/^[0-9]{6}$/.test(totp)) {
      setNote({
        tone: 'bad',
        text: 'The TOTP is exactly 6 digits from your authenticator -- fix it and approve again. Nothing was sent.',
      });
      return;
    }
    if (!req.publicKey) {
      setNote({ tone: 'bad', text: `Login request ${req.sid} has no RSA public key.` });
      return;
    }
    setPasswords((prev) => ({ ...prev, [req.sid]: '' }));
    setTotps((prev) => ({ ...prev, [req.sid]: '' }));
    setBusySid(req.sid);
    setNote(null);
    try {
      if (rememberKey && !hasSavedKey) {
        await saveMasterPasswordForOneTap(pw, false);
        setHasSavedKey(true);
      }
      const payload = totp === '' ? { pw } : { pw, totp };
      const ciphertext = await encryptForRunner(JSON.stringify(payload), req.publicKey);
      await approveVaultLoginRequest(req.sid, ciphertext);
      setNote({
        tone: 'sent',
        text: `Approved login [${req.code ?? req.sid}] -- ${req.host || req.agent || req.deviceId || 'device'} logs in as ${req.email ?? 'the requested account'}.`,
      });
      void load();
    } catch (err) {
      setNote({ tone: 'bad', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusySid(null);
    }
  };

  const denyLogin = async (req: VaultLoginRequest): Promise<void> => {
    setPasswords((prev) => ({ ...prev, [req.sid]: '' }));
    setTotps((prev) => ({ ...prev, [req.sid]: '' }));
    setBusySid(req.sid);
    setNote(null);
    try {
      await denyVaultLoginRequest(req.sid);
      setNote({ tone: 'sent', text: `Denied login [${req.code ?? req.sid}] -- the device stays logged out.` });
      void load();
    } catch (err) {
      setNote({ tone: 'bad', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusySid(null);
    }
  };

  return (
    <div
      role="region"
      aria-label="Pending vault unlock and login requests"
      style={{
        position: 'fixed',
        top: '56px',
        right: '16px',
        zIndex: 9999,
        width: '420px',
        maxWidth: 'calc(100vw - 32px)',
        perspective: '1000px',
        pointerEvents: 'none',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      }}
    >
      <style>{`
        @keyframes vaultPerspectiveIn {
          0% { transform: rotateX(90deg) translateY(-40px) scale(0.82); opacity: 0; }
          60% { transform: rotateX(-5deg) translateY(0) scale(1.01); opacity: 1; }
          80% { transform: rotateX(3deg) translateY(0) scale(1); opacity: 1; }
          100% { transform: rotateX(0deg) translateY(0) scale(1); opacity: 1; }
        }
      `}</style>
      {pending.map((req) => {
        const leftMs = req.expiresAt ? Math.max(0, Date.parse(req.expiresAt) - now) : 0;
        const busy = busySid === req.sid;
        return (
          <div
            key={req.sid}
            style={{
              position: 'relative',
              transformStyle: 'preserve-3d',
              pointerEvents: 'auto',
              animation: 'vaultPerspectiveIn 0.65s cubic-bezier(0.34, 1.56, 0.64, 1) forwards',
            }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void approve(req);
              }}
              style={{
                position: 'relative',
                overflow: 'hidden',
                borderRadius: '12px',
                border: '1px solid rgba(255, 255, 255, 0.24)',
                background: 'linear-gradient(135deg, rgba(37, 99, 235, 0.94), rgba(8, 145, 178, 0.90))',
                backdropFilter: 'blur(12px)',
                boxShadow: '0 20px 40px rgba(0, 0, 0, 0.32), 0 0 22px rgba(59, 130, 246, 0.35)',
                padding: '14px 16px',
                color: '#fff',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  pointerEvents: 'none',
                  background: 'radial-gradient(circle at 20% 20%, rgba(255, 255, 255, 0.32) 0%, transparent 60%)',
                  mixBlendMode: 'overlay',
                }}
              />
              <div style={{ position: 'relative', zIndex: 1, display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <span
                    style={{
                      background: 'rgba(255, 255, 255, 0.2)',
                      padding: '2px 8px',
                      borderRadius: '6px',
                      fontSize: '11px',
                      fontWeight: 700,
                      letterSpacing: '0.04em',
                    }}
                  >
                    VAULT UNLOCK [{req.code ?? req.sid}]
                  </span>
                  <button
                    type="button"
                    onClick={onOpenVault}
                    style={{
                      background: 'rgba(255, 255, 255, 0.16)',
                      color: '#fff',
                      border: '1px solid rgba(255, 255, 255, 0.25)',
                      borderRadius: '6px',
                      padding: '2px 8px',
                      fontSize: '11px',
                      cursor: 'pointer',
                    }}
                  >
                    vault tab →
                  </button>
                </div>
                <div style={{ fontSize: '12.5px', lineHeight: 1.4, color: 'rgba(255, 255, 255, 0.92)' }}>
                  <strong>{req.host || req.agent || req.deviceId || 'device'}</strong>
                  {req.ctx ? ` — ${req.ctx}` : ''}
                  {req.expiresAt ? (
                    <span style={{ opacity: 0.78 }}> ({countdownLeft(leftMs)})</span>
                  ) : null}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  {hasSavedKey ? (
                    <span
                      style={{
                        flex: 1,
                        fontSize: '12px',
                        color: 'rgba(255,255,255,0.9)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                    >
                      <span>1-tap ready</span>
                      <button
                        type="button"
                        onClick={() => void clearSavedMasterPassword().then(() => setHasSavedKey(false))}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: 'rgba(255,255,255,0.72)',
                          textDecoration: 'underline',
                          fontSize: '11px',
                          cursor: 'pointer',
                          padding: 0,
                        }}
                      >
                        forget
                      </button>
                    </span>
                  ) : (
                    <>
                      <input
                        type="password"
                        placeholder="Master password (saved 1-tap)…"
                        value={passwords[req.sid] ?? ''}
                        onChange={(e) => setPasswords((prev) => ({ ...prev, [req.sid]: e.target.value }))}
                        disabled={busy}
                        autoComplete="current-password"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          padding: '6px 10px',
                          borderRadius: '8px',
                          border: '1px solid rgba(255, 255, 255, 0.3)',
                          background: 'rgba(15, 23, 42, 0.45)',
                          color: '#fff',
                          fontSize: '12px',
                          outline: 'none',
                        }}
                      />
                    </>
                  )}
                  <button
                    type="submit"
                    disabled={busy}
                    style={{
                      background: '#fff',
                      color: '#0f172a',
                      border: 'none',
                      borderRadius: '8px',
                      padding: '6px 12px',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: busy ? 'wait' : 'pointer',
                    }}
                  >
                    {busy ? 'sending…' : hasSavedKey ? '1-Tap Approve' : 'Approve'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void deny(req)}
                    style={{
                      background: 'rgba(239, 68, 68, 0.85)',
                      color: '#fff',
                      border: '1px solid rgba(255, 255, 255, 0.25)',
                      borderRadius: '8px',
                      padding: '6px 10px',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: busy ? 'wait' : 'pointer',
                    }}
                  >
                    Deny
                  </button>
                </div>
                {!hasSavedKey && (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: 'rgba(255,255,255,0.85)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={rememberKey}
                      onChange={(e) => setRememberKey(e.target.checked)}
                    />
                    Remember encrypted in this browser for 1-tap approvals
                  </label>
                )}
              </div>
            </form>
            <div
              style={{
                position: 'absolute',
                inset: 0,
                zIndex: -1,
                borderRadius: '12px',
                background: 'black',
                opacity: 0.28,
                transform: 'translateZ(-20px)',
                filter: 'blur(10px)',
              }}
            />
          </div>
        );
      })}
      {pendingLogin.map((req) => {
        const leftMs = req.expiresAt ? Math.max(0, Date.parse(req.expiresAt) - now) : 0;
        const busy = busySid === req.sid;
        return (
          <div
            key={req.sid}
            style={{
              position: 'relative',
              transformStyle: 'preserve-3d',
              pointerEvents: 'auto',
              animation: 'vaultPerspectiveIn 0.65s cubic-bezier(0.34, 1.56, 0.64, 1) forwards',
            }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void approveLogin(req);
              }}
              style={{
                position: 'relative',
                overflow: 'hidden',
                borderRadius: '12px',
                border: '1px solid rgba(255, 255, 255, 0.24)',
                background: 'linear-gradient(135deg, rgba(109, 40, 217, 0.94), rgba(67, 56, 202, 0.90))',
                backdropFilter: 'blur(12px)',
                boxShadow: '0 20px 40px rgba(0, 0, 0, 0.32), 0 0 22px rgba(139, 92, 246, 0.35)',
                padding: '14px 16px',
                color: '#fff',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  pointerEvents: 'none',
                  background: 'radial-gradient(circle at 20% 20%, rgba(255, 255, 255, 0.32) 0%, transparent 60%)',
                  mixBlendMode: 'overlay',
                }}
              />
              <div style={{ position: 'relative', zIndex: 1, display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <span
                      className="vault-login-badge"
                      title="a LOGIN request -- this device is logged out, not merely locked"
                      style={{ background: 'rgba(255, 255, 255, 0.16)' }}
                    >
                      LOGIN
                    </span>
                    <span
                      style={{
                        background: 'rgba(255, 255, 255, 0.2)',
                        padding: '2px 8px',
                        borderRadius: '6px',
                        fontSize: '11px',
                        fontWeight: 700,
                        letterSpacing: '0.04em',
                      }}
                    >
                      VAULT LOGIN [{req.code ?? req.sid}]
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={onOpenVault}
                    style={{
                      background: 'rgba(255, 255, 255, 0.16)',
                      color: '#fff',
                      border: '1px solid rgba(255, 255, 255, 0.25)',
                      borderRadius: '6px',
                      padding: '2px 8px',
                      fontSize: '11px',
                      cursor: 'pointer',
                    }}
                  >
                    vault tab →
                  </button>
                </div>
                <div style={{ fontSize: '12.5px', lineHeight: 1.4, color: 'rgba(255, 255, 255, 0.92)' }}>
                  <strong>{req.email ?? 'unknown account'}</strong>
                  {' · '}
                  {req.host || req.agent || req.deviceId || 'device'}
                  {req.ctx ? ` — ${req.ctx}` : ''}
                  {req.expiresAt ? (
                    <span style={{ opacity: 0.78 }}> ({countdownLeft(leftMs)})</span>
                  ) : null}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  {hasSavedKey ? (
                    <span
                      style={{
                        flex: 1,
                        fontSize: '12px',
                        color: 'rgba(255,255,255,0.9)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                    >
                      <span>1-tap ready</span>
                      <button
                        type="button"
                        onClick={() => void clearSavedMasterPassword().then(() => setHasSavedKey(false))}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: 'rgba(255,255,255,0.72)',
                          textDecoration: 'underline',
                          fontSize: '11px',
                          cursor: 'pointer',
                          padding: 0,
                        }}
                      >
                        forget
                      </button>
                    </span>
                  ) : (
                    <input
                      type="password"
                      placeholder="Master password (saved 1-tap)…"
                      aria-label={`master password to approve login ${req.code ?? req.sid}`}
                      value={passwords[req.sid] ?? ''}
                      onChange={(e) => setPasswords((prev) => ({ ...prev, [req.sid]: e.target.value }))}
                      disabled={busy}
                      autoComplete="current-password"
                      style={{
                        flex: 1,
                        minWidth: 0,
                        padding: '6px 10px',
                        borderRadius: '8px',
                        border: '1px solid rgba(255, 255, 255, 0.3)',
                        background: 'rgba(15, 23, 42, 0.45)',
                        color: '#fff',
                        fontSize: '12px',
                        outline: 'none',
                      }}
                    />
                  )}
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    spellCheck={false}
                    placeholder="TOTP · 6 digits"
                    aria-label={`TOTP code to approve login ${req.code ?? req.sid}`}
                    value={totps[req.sid] ?? ''}
                    onChange={(e) =>
                      setTotps((prev) => ({ ...prev, [req.sid]: e.target.value.replace(/[^0-9]/g, '').slice(0, 6) }))
                    }
                    disabled={busy}
                    style={{
                      width: '118px',
                      padding: '6px 10px',
                      borderRadius: '8px',
                      border: '1px solid rgba(255, 255, 255, 0.3)',
                      background: 'rgba(15, 23, 42, 0.45)',
                      color: '#fff',
                      fontSize: '12px',
                      outline: 'none',
                    }}
                  />
                  <button
                    type="submit"
                    disabled={busy}
                    style={{
                      background: '#fff',
                      color: '#0f172a',
                      border: 'none',
                      borderRadius: '8px',
                      padding: '6px 12px',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: busy ? 'wait' : 'pointer',
                    }}
                  >
                    {busy ? 'sending…' : 'Approve login'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void denyLogin(req)}
                    style={{
                      background: 'rgba(239, 68, 68, 0.85)',
                      color: '#fff',
                      border: '1px solid rgba(255, 255, 255, 0.25)',
                      borderRadius: '8px',
                      padding: '6px 10px',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: busy ? 'wait' : 'pointer',
                    }}
                  >
                    Deny
                  </button>
                </div>
                {!hasSavedKey && (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11px', color: 'rgba(255,255,255,0.85)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={rememberKey}
                      onChange={(e) => setRememberKey(e.target.checked)}
                    />
                    Remember encrypted in this browser for 1-tap approvals
                  </label>
                )}
              </div>
            </form>
            <div
              style={{
                position: 'absolute',
                inset: 0,
                zIndex: -1,
                borderRadius: '12px',
                background: 'black',
                opacity: 0.28,
                transform: 'translateZ(-20px)',
                filter: 'blur(10px)',
              }}
            />
          </div>
        );
      })}
      {note && (
        <div
          style={{
            pointerEvents: 'auto',
            borderRadius: '10px',
            padding: '8px 12px',
            fontSize: '12px',
            color: '#fff',
            background: note.tone === 'bad' ? 'rgba(220, 38, 38, 0.92)' : 'rgba(16, 185, 129, 0.92)',
            boxShadow: '0 10px 25px rgba(0, 0, 0, 0.25)',
          }}
        >
          {note.text}
        </div>
      )}
    </div>
  );
}
