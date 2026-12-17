'use client';

import { useState } from 'react';

export interface ApiKeyRow {
  keyId: string;
  name: string;
  scopes: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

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

export default function ApiKeysClient({ initialKeys }: { initialKeys: ApiKeyRow[] }) {
  const [keys, setKeys] = useState<ApiKeyRow[]>(initialKeys);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['mail:read', 'accounts:read']);
  const [expires, setExpires] = useState('');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<{ keyId: string; key: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);

  function toggleScope(scope: string) {
    setScopes((prev) => (prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]));
  }

  async function createKey(e: React.FormEvent) {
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
      const res = await fetch('/api/admin/apikeys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          scopes,
          expiresAt: expires ? new Date(expires).toISOString() : null,
        }),
      });
      const data = (await res.json()) as { ok: boolean; error?: string; keyId?: string; key?: string; scopes?: string[]; expiresAt?: string | null };
      if (!res.ok || !data.ok || !data.key || !data.keyId) {
        setFormError(data.error ?? `create failed: ${res.status}`);
        return;
      }
      const createdKeyId = data.keyId;
      const createdKey = data.key;
      setNewKey({ keyId: createdKeyId, key: createdKey });
      setCopied(false);
      setKeys((prev) => [
        {
          keyId: createdKeyId,
          name: name.trim(),
          scopes: data.scopes ?? scopes,
          createdBy: '',
          createdAt: new Date().toISOString(),
          expiresAt: data.expiresAt ?? null,
          lastUsedAt: null,
          revokedAt: null,
        },
        ...prev,
      ]);
      setName('');
      setExpires('');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }

  async function revokeKey(keyId: string) {
    if (!window.confirm(`revoke key ${keyId}? this takes effect at once and cannot be undone -- rotate instead if the key is still in use.`)) return;
    setRevoking(keyId);
    try {
      const res = await fetch(`/api/admin/apikeys/${encodeURIComponent(keyId)}/revoke`, { method: 'POST' });
      const data = (await res.json()) as { ok: boolean; error?: string; revokedAt?: string };
      if (!res.ok || !data.ok) {
        setFormError(data.error ?? `revoke failed: ${res.status}`);
        return;
      }
      setKeys((prev) => prev.map((k) => (k.keyId === keyId ? { ...k, revokedAt: data.revokedAt ?? new Date().toISOString() } : k)));
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setRevoking(null);
    }
  }

  async function copyKey() {
    if (!newKey) return;
    try {
      await navigator.clipboard.writeText(newKey.key);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="space-y-6">
      {formError ? (
        <div role="alert" className="rounded-[1.1rem] border border-[var(--color-danger)] bg-[oklch(0.25_0.08_25/0.35)] p-5">
          <p className="font-semibold text-[var(--color-danger)]">key action failed</p>
          <p className="mt-1.5 text-sm leading-relaxed">{formError}</p>
        </div>
      ) : null}

      {newKey ? (
        <div role="alert" className="rounded-[1.1rem] border border-[var(--color-warn)] bg-[oklch(0.25_0.08_80/0.25)] p-5">
          <p className="font-semibold text-[var(--color-warn)]">save this key now -- it will never be shown again</p>
          <p className="mono mt-2 break-all rounded bg-black/30 p-3 text-sm">{newKey.key}</p>
          <div className="mt-3 flex gap-2">
            <button type="button" onClick={copyKey} className="rounded-full bg-[var(--color-accent)] px-4 py-1.5 text-sm font-semibold text-black">
              {copied ? 'copied' : 'copy key'}
            </button>
            <button
              type="button"
              onClick={() => setNewKey(null)}
              className="rounded-full border border-[var(--color-ink-dim)] px-4 py-1.5 text-sm"
            >
              I saved it -- hide
            </button>
          </div>
        </div>
      ) : null}

      <form onSubmit={createKey} className="space-y-4 rounded-[1.1rem] border border-[var(--color-ink-dim)] p-5">
        <h2 className="text-lg font-semibold">create a key</h2>
        <label className="block">
          <span className="text-sm">name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="ako-agent"
            className="mt-1 w-full rounded-lg border border-[var(--color-ink-dim)] bg-transparent px-3 py-2 text-sm"
          />
        </label>
        <fieldset>
          <legend className="text-sm">scopes</legend>
          <div className="mt-2 space-y-1.5">
            {SCOPE_DEFS.map(({ scope, label }) => (
              <label key={scope} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={scopes.includes(scope)} onChange={() => toggleScope(scope)} />
                <span className="mono">{scope}</span>
                <span className="text-[var(--color-ink-dim)]">{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="block">
          <span className="text-sm">expires (optional)</span>
          <input
            type="date"
            value={expires}
            onChange={(e) => setExpires(e.target.value)}
            className="mt-1 rounded-lg border border-[var(--color-ink-dim)] bg-transparent px-3 py-2 text-sm"
          />
        </label>
        <button
          type="submit"
          disabled={creating}
          className="rounded-full bg-[var(--color-accent)] px-5 py-2 text-sm font-semibold text-black disabled:opacity-50"
        >
          {creating ? 'creating...' : 'create key'}
        </button>
      </form>

      <div className="space-y-3">
        <h2 className="text-lg font-semibold">keys ({keys.length})</h2>
        {keys.length === 0 ? (
          <p className="text-sm text-[var(--color-ink-dim)]">no keys yet.</p>
        ) : (
          keys.map((k) => (
            <div key={k.keyId} className="rounded-[1.1rem] border border-[var(--color-ink-dim)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-semibold">{k.name}</span>{' '}
                  <span className="mono text-xs text-[var(--color-ink-dim)]">{k.keyId}</span>
                  {k.revokedAt ? (
                    <span className="ml-2 rounded-full bg-[var(--color-danger)] px-2 py-0.5 text-xs font-semibold text-white">revoked</span>
                  ) : null}
                </div>
                {!k.revokedAt ? (
                  <button
                    type="button"
                    disabled={revoking === k.keyId}
                    onClick={() => revokeKey(k.keyId)}
                    className="rounded-full border border-[var(--color-danger)] px-3 py-1 text-xs font-semibold text-[var(--color-danger)] disabled:opacity-50"
                  >
                    {revoking === k.keyId ? 'revoking...' : 'revoke'}
                  </button>
                ) : null}
              </div>
              <p className="mono mt-2 text-xs">scopes: {k.scopes.join(', ') || '--'}</p>
              <p className="mono mt-1 text-xs text-[var(--color-ink-dim)]">
                created {shortDate(k.createdAt)} -- last used {shortDate(k.lastUsedAt)} -- expires {shortDate(k.expiresAt)}
              </p>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
