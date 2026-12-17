'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * The outlook device-code flow, as the user sees it: get a code,
 * type it at microsoft.com/devicelogin in a new tab, wait for the
 * mirror to pick the mailbox up. The tokens never touch this
 * component -- the browser only ever sees the user_code and the
 * verification url; the device_code rides a sealed httpOnly cookie
 * and the refresh token goes straight from the server to the engine.
 *
 * Polling honors microsoft's interval (slow_down stretches it); the
 * code expires after expires_in, and the user just starts again.
 * The copy button has no fallback on purpose: clipboard in a
 * background tab fails, and that failure prints "select the code by
 * hand" instead of silently copying nothing.
 */

type Phase =
  | { name: 'idle' }
  | { name: 'starting' }
  | { name: 'waiting'; userCode: string; verifyUrl: string; expiresIn: number; intervalSec: number }
  | { name: 'done'; email: string }
  | { name: 'failed'; message: string };

export function OutlookImport() {
  const [phase, setPhase] = useState<Phase>({ name: 'idle' });
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopPolling = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => stopPolling, [stopPolling]);

  const pollOnce = useCallback(async (intervalMs: number) => {
    try {
      const res = await fetch('/api/outlook/device-status');
      const data = (await res.json()) as {
        ok?: boolean;
        status?: string;
        error?: string;
        email?: string;
        retryIn?: number;
      };
      if (!data.ok) {
        stopPolling();
        setPhase({ name: 'failed', message: data.error ?? 'the sign-in check failed -- start again.' });
        return;
      }
      if (data.status === 'done') {
        stopPolling();
        setPhase({ name: 'done', email: data.email ?? '' });
        return;
      }
      if (data.status === 'expired' || data.status === 'denied') {
        stopPolling();
        setPhase({ name: 'failed', message: data.error ?? 'the sign-in ended -- start again.' });
        return;
      }
      const waitMs = typeof data.retryIn === 'number' ? data.retryIn * 1000 : intervalMs;
      timer.current = setTimeout(() => void pollOnce(waitMs), waitMs);
    } catch (e) {
      stopPolling();
      setPhase({ name: 'failed', message: `the sign-in check failed: ${e instanceof Error ? e.message : String(e)} -- start again.` });
    }
  }, [stopPolling]);

  const start = useCallback(async () => {
    setPhase({ name: 'starting' });
    setCopied(null);
    try {
      const res = await fetch('/api/outlook/device-start', { method: 'POST' });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        user_code?: string;
        verification_uri?: string;
        verification_uri_complete?: string | null;
        expires_in?: number;
        interval?: number;
      };
      if (!data.ok || !data.user_code || !data.verification_uri) {
        setPhase({ name: 'failed', message: data.error ?? 'could not start the sign-in -- try again.' });
        return;
      }
      const intervalSec = typeof data.interval === 'number' && data.interval > 0 ? data.interval : 5;
      setPhase({
        name: 'waiting',
        userCode: data.user_code,
        verifyUrl: data.verification_uri_complete ?? data.verification_uri,
        expiresIn: typeof data.expires_in === 'number' ? data.expires_in : 900,
        intervalSec,
      });
      timer.current = setTimeout(() => void pollOnce(intervalSec * 1000), intervalSec * 1000);
    } catch (e) {
      setPhase({ name: 'failed', message: `could not start the sign-in: ${e instanceof Error ? e.message : String(e)} -- try again.` });
    }
  }, [pollOnce]);

  const copyCode = useCallback(async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied('copied');
    } catch {
      setCopied('copy failed: select the code by hand');
    }
  }, []);

  const reset = useCallback(() => {
    stopPolling();
    setPhase({ name: 'idle' });
    setCopied(null);
  }, [stopPolling]);

  if (phase.name === 'done') {
    return (
      <div className="glass space-y-3 p-5">
        <p className="font-semibold">
          enrolled <span className="text-[var(--color-accent)]">{phase.email}</span>
        </p>
        <p className="mono text-xs leading-relaxed text-[var(--color-ink-dim)]">
          grant stored encrypted -- first sync is running -- find it in the grid on the overview and in the Mails tab.
        </p>
        <div className="flex gap-3">
          <Link
            href="/mails/overview"
            className="rounded-full border border-[var(--color-line)] bg-[var(--color-void)] px-5 py-2 text-sm font-medium transition hover:bg-[var(--color-panel)]"
          >
            back to overview
          </Link>
          <button
            type="button"
            onClick={reset}
            className="rounded-full border border-[var(--color-line)] px-5 py-2 text-sm transition hover:bg-[var(--color-panel)]"
          >
            add another
          </button>
        </div>
      </div>
    );
  }

  if (phase.name === 'failed') {
    return (
      <div className="space-y-3 rounded-[1.1rem] border border-[var(--color-danger)] bg-[oklch(0.25_0.08_25/0.35)] p-5" role="status">
        <p className="font-semibold text-[var(--color-danger)]">outlook import failed</p>
        <p className="break-words text-sm leading-relaxed">{phase.message}</p>
        <button
          type="button"
          onClick={reset}
          className="rounded-full border border-[var(--color-line)] bg-[var(--color-void)] px-5 py-2 text-sm font-medium transition hover:bg-[var(--color-panel)]"
        >
          start again
        </button>
      </div>
    );
  }

  if (phase.name === 'waiting') {
    return (
      <div className="glass space-y-4 p-5">
        <p className="text-sm leading-relaxed">
          1. open the microsoft sign-in page and type this code -- it expires in about{' '}
          {Math.max(1, Math.round(phase.expiresIn / 60))} minutes.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <code className="mono rounded-lg border border-[var(--color-line)] bg-[var(--color-void)] px-4 py-3 text-2xl font-semibold tracking-[0.2em]">
            {phase.userCode}
          </code>
          <button
            type="button"
            onClick={() => void copyCode(phase.userCode)}
            className="rounded-full border border-[var(--color-line)] px-4 py-2 text-sm transition hover:bg-[var(--color-panel)]"
          >
            copy code
          </button>
          {copied && <span className="mono text-xs text-[var(--color-ink-dim)]">{copied}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <a
            href={phase.verifyUrl}
            target="_blank"
            rel="noreferrer"
            className="flex h-12 items-center justify-center gap-3 rounded-full border border-[var(--color-line)] bg-[var(--color-void)] px-6 text-[15px] font-medium shadow-sm transition hover:scale-[1.01] hover:bg-[var(--color-panel)]"
          >
            open microsoft.com/devicelogin
          </a>
          <button
            type="button"
            onClick={reset}
            className="rounded-full border border-[var(--color-line)] px-4 py-2 text-sm transition hover:bg-[var(--color-panel)]"
          >
            cancel
          </button>
        </div>
        <p className="mono text-xs leading-relaxed text-[var(--color-ink-dim)]">
          2. sign in to the outlook mailbox on that page. 3. wait here -- this page checks every {phase.intervalSec}s and
          the mailbox appears on its own. nothing else to do on this tab.
        </p>
      </div>
    );
  }

  return (
    <div className="glass space-y-4 p-5">
      <div className="space-y-1.5 text-sm leading-relaxed">
        <p>1. this page asks microsoft for a sign-in code.</p>
        <p>2. you type the code at microsoft.com/devicelogin and sign in to the outlook mailbox.</p>
        <p>3. the mailbox lands in the mirror and starts syncing -- same as the laptop-helper imports.</p>
      </div>
      <button
        type="button"
        onClick={() => void start()}
        disabled={phase.name === 'starting'}
        className="flex h-12 items-center justify-center gap-3 rounded-full border border-[var(--color-line)] bg-[var(--color-void)] px-6 text-[15px] font-medium shadow-sm transition hover:scale-[1.01] hover:bg-[var(--color-panel)] disabled:opacity-60"
      >
        {phase.name === 'starting' ? 'asking microsoft for a code…' : 'get a sign-in code'}
      </button>
      <p className="mono text-xs leading-relaxed text-[var(--color-ink-dim)]">
        the code is the only thing the browser ever sees -- the sign-in itself happens on microsoft&apos;s page, and the
        tokens stay on the server.
      </p>
    </div>
  );
}
