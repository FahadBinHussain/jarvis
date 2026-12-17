import type { Metadata } from 'next';
import { IBM_Plex_Mono, Space_Grotesk } from 'next/font/google';
import { auth, signOut } from '@/auth';
import { CommandPalette } from '@/components/CommandPalette';
import { Nav } from '@/components/Nav';
import { ThemePicker } from '@/components/ThemePicker';
import './globals.css';

/** applies the saved theme before first paint (key matches lib/themes). */
const THEME_SCRIPT = `try{var t=localStorage.getItem('monitor-theme');if(t)document.documentElement.dataset.theme=t;}catch(e){}`;

const spaceGrotesk = Space_Grotesk({ subsets: ['latin'], variable: '--font-space-grotesk' });
const plexMono = IBM_Plex_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-plex-mono' });

export const metadata: Metadata = {
  title: 'Monitor',
  description: 'Monitor -- your whole ecosystem, in one place.',
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  // the public face says nothing: signed out, the layout is a bare frame
  // (no nav, no tab names) so the login page reveals nothing about what
  // sits behind it -- not the app shape, not an account name.
  if (!session?.user) {
    return (
      <html lang="en" data-theme="monitor" className={`${spaceGrotesk.variable} ${plexMono.variable}`}>
        <head>
          <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        </head>
        <body>
          <main className="mx-auto w-full max-w-6xl px-4 pb-16 pt-8 sm:px-5">{children}</main>
        </body>
      </html>
    );
  }
  return (
    <html lang="en" data-theme="monitor" className={`${spaceGrotesk.variable} ${plexMono.variable}`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="flex h-dvh flex-col overflow-hidden">
        <header className="flex w-full shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 pb-1 pt-3 sm:gap-x-4 sm:px-5 sm:pt-4">
          <div className="flex min-w-0 items-baseline gap-3">
            <span className="text-lg font-semibold tracking-tight">Monitor</span>
          </div>
          <div className="order-3 flex w-full min-w-0 sm:order-none sm:w-auto">
            <Nav />
          </div>
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <span className="mono hidden text-xs text-[var(--color-ink-dim)] md:inline">ctrl K</span>
            <ThemePicker />
            {session?.user?.email && (
              <form
                action={async () => {
                  'use server';
                  await signOut({ redirectTo: '/api/auth/signin' });
                }}
              >
                <button
                  type="submit"
                  aria-label={`sign out ${session.user.email}`}
                  className="mono max-w-[52vw] truncate rounded-full border border-[var(--color-line)] px-3 py-1.5 text-xs text-[var(--color-ink-dim)] transition-colors hover:text-[var(--color-ink)] sm:max-w-none"
                >
                  <span className="hidden sm:inline">{session.user.email} -- </span>sign out
                </button>
              </form>
            )}
          </div>
        </header>
        <main className="min-h-0 w-full flex-1 overflow-y-auto px-3 pb-6 pt-4 sm:px-5">{children}</main>
        <CommandPalette />
      </body>
    </html>
  );
}
