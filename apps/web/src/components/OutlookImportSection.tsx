import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { pollOutlookDeviceStatus, RequestError, startOutlookDevice } from '../api';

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
 *
 * Port of Wopr's OutlookImport.tsx, verbatim in behavior. UNLINKED:
 * reachable by direct URL only (/outlook-import), NOT in the nav --
 * and it fails the SAME way Wopr does (AADSTS70002 on start) until
 * the upstream client is fixed. do NOT "fix" it here.
 *
 * One adaptation: Wopr read res.json() itself, but this shell's
 * api helpers throw RequestError on a non-2xx body -- the catches
 * below print that error's message, which IS the api's { error }
 * sentence (microsoft's own reason), so the failure text is the same.
 */

type Phase =
  | { name: 'idle' }
  | { name: 'starting' }
  | { name: 'waiting'; userCode: string; verifyUrl: string; expiresIn: number; intervalSec: number }
  | { name: 'done'; email: string }
  | { name: 'failed'; message: string };

export default function OutlookImportSection(): ReactNode {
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

  const pollOnce = useCallback(
    async (intervalMs: number) => {
      try {
        const data = await pollOutlookDeviceStatus();
        if (data.status === 'done') {
          stopPolling();
          setPhase({ name: 'done', email: data.email });
          return;
        }
        if (data.status === 'pending') {
          const waitMs = typeof data.retryIn === 'number' ? data.retryIn * 1000 : intervalMs;
          timer.current = setTimeout(() => void pollOnce(waitMs), waitMs);
          return;
        }
        stopPolling();
        setPhase({ name: 'failed', message: data.error ?? 'the sign-in ended -- start again.' });
      } catch (e) {
        stopPolling();
        const message = e instanceof RequestError ? e.message : e instanceof Error ? e.message : String(e);
        setPhase({ name: 'failed', message: `the sign-in check failed: ${message} -- start again.` });
      }
    },
    [stopPolling],
  );

  const start = useCallback(async () => {
    setPhase({ name: 'starting' });
    setCopied(null);
    try {
      const data = await startOutlookDevice();
      if (!data.user_code || !data.verification_uri) {
        setPhase({ name: 'failed', message: 'could not start the sign-in -- try again.' });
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
      const message = e instanceof RequestError ? e.message : e instanceof Error ? e.message : String(e);
      setPhase({ name: 'failed', message: `could not start the sign-in: ${message} -- try again.` });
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
      <div className="outlook-wrap">
        <div className="outlook-card">
          <p className="outlook-done">
            enrolled <span className="outlook-email">{phase.email}</span>
          </p>
          <p className="dim outlook-note">
            grant stored encrypted -- first sync is running -- find it in the grid on the overview and in the Mails tab.
          </p>
          <div className="outlook-row">
            <a className="outlook-btn" href="/overview">
              back to overview
            </a>
            <button type="button" className="outlook-btn" onClick={reset}>
              add another
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (phase.name === 'failed') {
    return (
      <div className="outlook-wrap">
        <div className="outlook-card outlook-failed" role="status">
          <p className="outlook-failed-title">outlook import failed</p>
          <p className="outlook-msg">{phase.message}</p>
          <button type="button" className="outlook-btn" onClick={reset}>
            start again
          </button>
        </div>
      </div>
    );
  }

  if (phase.name === 'waiting') {
    return (
      <div className="outlook-wrap">
        <div className="outlook-card">
          <p className="outlook-text">
            1. open the microsoft sign-in page and type this code -- it expires in about{' '}
            {Math.max(1, Math.round(phase.expiresIn / 60))} minutes.
          </p>
          <div className="outlook-row">
            <code className="outlook-code">{phase.userCode}</code>
            <button type="button" className="outlook-btn" onClick={() => void copyCode(phase.userCode)}>
              copy code
            </button>
            {copied && <span className="dim outlook-copied">{copied}</span>}
          </div>
          <div className="outlook-row">
            <a className="outlook-btn outlook-btn-big" href={phase.verifyUrl} target="_blank" rel="noreferrer">
              open microsoft.com/devicelogin
            </a>
            <button type="button" className="outlook-btn" onClick={reset}>
              cancel
            </button>
          </div>
          <p className="dim outlook-note">
            2. sign in to the outlook mailbox on that page. 3. wait here -- this page checks every {phase.intervalSec}s and
            the mailbox appears on its own. nothing else to do on this tab.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="outlook-wrap">
      <div className="outlook-head">
        <h1 className="outlook-title">Add Outlook from your browser</h1>
        <p className="dim outlook-note">
          microsoft shows a code, you type it at microsoft.com/devicelogin, the mailbox lands in the mirror.
        </p>
      </div>
      <div className="outlook-card">
        <div className="outlook-steps">
          <p>1. this page asks microsoft for a sign-in code.</p>
          <p>2. you type the code at microsoft.com/devicelogin and sign in to the outlook mailbox.</p>
          <p>3. the mailbox lands in the mirror and starts syncing -- same as the laptop-helper imports.</p>
        </div>
        <button
          type="button"
          onClick={() => void start()}
          disabled={phase.name === 'starting'}
          className="outlook-btn outlook-btn-big"
        >
          {phase.name === 'starting' ? 'asking microsoft for a code…' : 'get a sign-in code'}
        </button>
        <p className="dim outlook-note">
          the code is the only thing the browser ever sees -- the sign-in itself happens on microsoft&apos;s page, and the
          tokens stay on the server.
        </p>
      </div>
    </div>
  );
}
