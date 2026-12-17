import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { createApiKey, fetchApiKeys, RequestError, revokeApiKey, type ApiKeyRow } from '../api';
import Notice from './Notice';

/**
 * API Keys: scope-based keys for agents -- the mirror without the owner's
 * google login. A key only does what its scopes allow.
 *
 * Port of Wopr's ApiKeysClient.tsx (the mails/apikeys page lists from the
 * engine; create/revoke go through the session-only /api/apikeys routes).
 * The list never shows hashes; the raw secret is shown exactly once, at
 * creation, with a copy button; revoke asks confirm() first ("cannot be
 * undone -- rotate instead").
 *
 * Defaults: mail:read + accounts:read. Expiry is optional.
 */
const SCOPE_DEFS: { scope: string; label: string }[] = [
  { scope: 'mail:read', label: 'search, list, read messages + threads' },
  { scope: 'mail:write', label: 'mark read/unread, archive, trash' },
  { scope: 'mail:unsubscribe', label: 'unsubscribe actions' },
  { scope: 'mail:send', label: 'send / reply' },
  { scope: 'accounts:read', label: 'list accounts, counts, health' },
  { scope: 'admin', label: 'all scopes (full access)' },
];

function shortDate(iso: string | null): string {
  if (!iso) return '--';
  return new Date(iso).toLocaleString();
}

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; keys: ApiKeyRow[] };

export default function ApiKeysSection({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['mail:read', 'accounts:read']);
  const [expires, setExpires] = useState('');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<{ keyId: string; key: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      setState({ phase: 'ready', keys: await fetchApiKeys() });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  function toggleScope(scope: string): void {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  }

  async function createKey(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setFormError(null);
    setNewKey(null);
    if (name.trim() === '') {
      setFormError('name is required');
      return;
    }
    if (scopes.length === 0) {
      setFormError('at least one scope is required');
      return;
    }
    setCreating(true);
    try {
      const data = await createApiKey(name.trim(), scopes, expires ? new Date(expires).toISOString() : null);
      setNewKey({ keyId: data.keyId, key: data.key });
      setCopied(false);
      setState((prev) =>
        prev.phase === 'ready'
          ? {
              phase: 'ready',
              keys: [
                {
                  keyId: data.keyId,
                  name: name.trim(),
                  scopes: data.scopes ?? scopes,
                  createdBy: '',
                  createdAt: new Date().toISOString(),
                  expiresAt: data.expiresAt ?? null,
                  lastUsedAt: null,
                  revokedAt: null,
                },
                ...prev.keys,
              ],
            }
          : prev,
      );
      setName('');
      setExpires('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }

  async function revokeKey(keyId: string): Promise<void> {
    if (!window.confirm(`revoke key ${keyId}? this takes effect at once and cannot be undone -- rotate instead if the key is still in use.`)) return;
    setRevoking(keyId);
    try {
      const data = await revokeApiKey(keyId);
      if (!data.ok) {
        setFormError(`revoke failed for ${keyId}`);
        return;
      }
      setState((prev) =>
        prev.phase === 'ready'
          ? { phase: 'ready', keys: prev.keys.map((k) => (k.keyId === keyId ? { ...k, revokedAt: data.revokedAt ?? new Date().toISOString() } : k)) }
          : prev,
      );
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setRevoking(null);
    }
  }

  async function copyKey(): Promise<void> {
    if (!newKey) return;
    try {
      await navigator.clipboard.writeText(newKey.key);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  if (state.phase === 'loading') return <p className="dim">reading api keys…</p>;
  if (state.phase === 'error') {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 20, maxWidth: 1152, margin: '0 auto' }}>
        <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600 }}>API Keys</h1>
        <Notice kind="bad" title={state.message} body={state.hint} action={{ label: 'try again', onClick: () => void load() }} />
      </div>
    );
  }

  const keys = state.keys;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 1152, margin: '0 auto' }}>
      <div>
        <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600 }}>API Keys</h1>
        <p className="dim" style={{ margin: '4px 0 0', fontFamily: 'var(--mono)', fontSize: 12 }}>
          scope-based keys for agents -- the mirror without your google login. a key only does what its scopes allow.
        </p>
      </div>

      {formError ? <Notice kind="bad" title="key action failed" body={formError} /> : null}

      {newKey ? (
        <div
          role="alert"
          style={{ border: '1px solid var(--amber)', borderRadius: '1.1rem', background: 'var(--panel)', padding: 20 }}
        >
          <p style={{ margin: 0, fontWeight: 600, color: 'var(--amber)' }}>save this key now -- it will never be shown again</p>
          <p style={{ margin: '8px 0 0', overflowWrap: 'break-word', borderRadius: 8, background: 'rgba(0,0,0,0.3)', padding: 12, fontFamily: 'var(--mono)', fontSize: 14 }}>
            {newKey.key}
          </p>
          <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
            <button
              type="button"
              onClick={() => void copyKey()}
              style={{ borderRadius: 999, background: 'var(--accent)', color: '#000', border: 'none', padding: '6px 16px', fontSize: 14, fontWeight: 600, cursor: 'pointer' }}
            >
              {copied ? 'copied' : 'copy key'}
            </button>
            <button
              type="button"
              onClick={() => setNewKey(null)}
              style={{ borderRadius: 999, border: '1px solid var(--dim)', background: 'none', padding: '6px 16px', fontSize: 14, cursor: 'pointer' }}
            >
              I saved it -- hide
            </button>
          </div>
        </div>
      ) : null}

      <form
        onSubmit={(e) => void createKey(e)}
        style={{ display: 'flex', flexDirection: 'column', gap: 16, border: '1px solid var(--line-2)', borderRadius: '1.1rem', padding: 20 }}
      >
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>create a key</h2>
        <label style={{ display: 'block' }}>
          <span style={{ fontSize: 14 }}>name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="ako-agent"
            style={{ marginTop: 4, width: '100%', borderRadius: 8, border: '1px solid var(--line-2)', background: 'transparent', padding: '8px 12px', fontSize: 14, color: 'var(--fg)' }}
          />
        </label>
        <fieldset style={{ border: 'none', margin: 0, padding: 0 }}>
          <legend style={{ fontSize: 14 }}>scopes</legend>
          <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {SCOPE_DEFS.map(({ scope, label }) => (
              <label key={scope} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
                <input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggleScope(scope)} />
                <span style={{ fontFamily: 'var(--mono)' }}>{scope}</span>
                <span className="dim">{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label style={{ display: 'block' }}>
          <span style={{ fontSize: 14 }}>expires (optional)</span>
          <input
            type="date"
            value={expires}
            onChange={(e) => setExpires(e.target.value)}
            style={{ marginTop: 4, display: 'block', borderRadius: 8, border: '1px solid var(--line-2)', background: 'transparent', padding: '8px 12px', fontSize: 14, color: 'var(--fg)', colorScheme: 'dark light' }}
          />
        </label>
        <div>
          <button
            type="submit"
            disabled={creating}
            style={{ borderRadius: 999, background: 'var(--accent)', color: '#000', border: 'none', padding: '8px 20px', fontSize: 14, fontWeight: 600, cursor: creating ? 'default' : 'pointer', opacity: creating ? 0.5 : 1 }}
          >
            {creating ? 'creating...' : 'create key'}
          </button>
        </div>
      </form>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>keys ({keys.length})</h2>
        {keys.length === 0 ? (
          <p className="dim" style={{ fontSize: 14 }}>no keys yet.</p>
        ) : (
          keys.map((k) => (
            <div key={k.keyId} style={{ border: '1px solid var(--line-2)', borderRadius: '1.1rem', padding: 16 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div>
                  <span style={{ fontWeight: 600 }}>{k.name}</span>{' '}
                  <span className="dim" style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{k.keyId}</span>
                  {k.revokedAt ? (
                    <span style={{ marginLeft: 8, borderRadius: 999, background: 'var(--red)', color: '#fff', padding: '2px 8px', fontSize: 12, fontWeight: 600 }}>
                      revoked
                    </span>
                  ) : null}
                </div>
                {!k.revokedAt ? (
                  <button
                    type="button"
                    disabled={revoking === k.keyId}
                    onClick={() => void revokeKey(k.keyId)}
                    style={{ borderRadius: 999, border: '1px solid var(--red)', background: 'none', color: 'var(--red)', padding: '4px 12px', fontSize: 12, fontWeight: 600, cursor: 'pointer', opacity: revoking === k.keyId ? 0.5 : 1 }}
                  >
                    {revoking === k.keyId ? 'revoking...' : 'revoke'}
                  </button>
                ) : null}
              </div>
              <p style={{ margin: '8px 0 0', fontFamily: 'var(--mono)', fontSize: 12 }}>scopes: {k.scopes.join(', ') || '--'}</p>
              <p className="dim" style={{ margin: '4px 0 0', fontFamily: 'var(--mono)', fontSize: 12 }}>
                created {shortDate(k.createdAt)} -- last used {shortDate(k.lastUsedAt)} -- expires {shortDate(k.expiresAt)}
              </p>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
