'use client';

/** client-side lazy wrapper: three.js must never reach the server bundle,
 *  and next/dynamic with ssr:false is only legal inside a client component. */

import dynamic from 'next/dynamic';
import type { EngineAccount } from '@/lib/mail';

const ConstellationInner = dynamic(
  () => import('./Constellation').then((m) => m.Constellation),
  {
    ssr: false,
    loading: () => (
      <div className="glass flex h-[420px] items-center justify-center text-sm text-[var(--color-ink-dim)]">
        warming up the sky...
      </div>
    ),
  },
);

export function ConstellationLazy({ accounts }: { accounts: EngineAccount[] }) {
  return <ConstellationInner accounts={accounts} />;
}
