import { redirect } from 'next/navigation';
import { auth, signIn } from '@/auth';
import { FramedSignInNote } from '@/components/framed-signin-note';

/**
 * The only public page in the shell. Everything else sits behind the
 * middleware wall (see auth.ts `authorized`); this page is where the
 * wall sends people. Two ways in, both allowlisted: google (only
 * ALLOWED_EMAILS) and email+password (only the dedicated ako user).
 */
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const session = await auth();
  // mail is the default landing after sign-in (2026-11-18); overview stays
  // reachable from the nav, it is just not where a login drops you anymore.
  if (session?.user) redirect('/mails');
  const { error } = await searchParams;

  return (
    <div className="mx-auto max-w-md space-y-6 pt-10">
      <h1 className="text-2xl font-semibold tracking-tight">sign in</h1>

      {error && (
        <div
          role="alert"
          className="rounded-xl border border-[var(--color-danger)] bg-[color-mix(in_srgb,var(--color-danger)_12%,transparent)] px-4 py-3 text-sm"
        >
          that sign-in was refused.
        </div>
      )}

      <FramedSignInNote />

      <form
        action={async () => {
          'use server';
          await signIn('google', { redirectTo: '/mails' });
        }}
      >
        <button
          type="submit"
          className="mono w-full rounded-full border border-[var(--color-line)] px-4 py-3 text-sm transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
        >
          sign in with google
        </button>
      </form>

      <div className="flex items-center gap-3 text-xs opacity-60">
        <span className="h-px flex-1 bg-[var(--color-line)]" />
        or
        <span className="h-px flex-1 bg-[var(--color-line)]" />
      </div>

      <form
        action={async (formData) => {
          'use server';
          await signIn('credentials', {
            email: formData.get('email'),
            password: formData.get('password'),
            redirectTo: '/mails',
          });
        }}
        className="space-y-3"
      >
        <input
          name="email"
          type="email"
          required
          autoComplete="username"
          placeholder="email"
          className="mono w-full rounded-full border border-[var(--color-line)] bg-transparent px-4 py-3 text-sm outline-none focus:border-[var(--color-accent)]"
        />
        <input
          name="password"
          type="password"
          required
          autoComplete="current-password"
          placeholder="password"
          className="mono w-full rounded-full border border-[var(--color-line)] bg-transparent px-4 py-3 text-sm outline-none focus:border-[var(--color-accent)]"
        />
        <button
          type="submit"
          className="mono w-full rounded-full border border-[var(--color-line)] px-4 py-3 text-sm transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
        >
          sign in with email
        </button>
      </form>
    </div>
  );
}
