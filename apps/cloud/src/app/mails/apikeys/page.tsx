import { auth } from '@/auth';
import { redirect } from 'next/navigation';
import { ErrorPanel } from '@/components/ErrorPanel';
import { engineFetch } from '@/lib/engine';
import ApiKeysClient, { type ApiKeyRow } from './ApiKeysClient';

export const revalidate = 0;

/** api keys: the agent keys that use the mirror without the owner's
 *  google login. the list comes from the engine; create/revoke go
 *  through the session-only /api/admin/apikeys routes, and the raw
 *  secret is shown exactly once, at creation, by the client below. */
export default async function ApiKeysPage() {
  const session = await auth();
  if (!session?.user) redirect('/login');
  let keys: ApiKeyRow[] = [];
  let loadError: string | null = null;
  try {
    const data = await engineFetch<{ keys: ApiKeyRow[] }>('/api/apikeys');
    keys = data.keys;
  } catch (e) {
    loadError = e instanceof Error ? e.message : String(e);
  }
  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">API Keys</h1>
        <p className="mono mt-1 text-xs text-[var(--color-ink-dim)]">
          scope-based keys for agents -- the mirror without your google login. a key only does what its scopes allow.
        </p>
      </div>
      {loadError ? (
        <ErrorPanel title="the engine did not answer" detail={loadError} />
      ) : (
        <ApiKeysClient initialKeys={keys} />
      )}
    </div>
  );
}
