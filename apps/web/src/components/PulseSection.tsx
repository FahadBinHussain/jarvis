import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { fetchPulseConfig, RequestError, type PulseConfigPayload } from '../api';
import Notice from './Notice';

/**
 * Pulse: the Grafana Cloud dashboard iframe.
 *
 * Port of Wopr's mails/pulse/page.tsx. The embed URL is configuration
 * read at REQUEST time from the server env (GET /api/pulse/config ->
 * GRAFANA_EMBED_URL, apps/api/src/pulse.ts) -- never a VITE_* build var,
 * so rotating it is an env change, not a rebuild.
 *
 * Unset means unconfigured, and unconfigured renders a loud error with
 * the fix, never a blank frame.
 */
type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; hint: string }
  | { phase: 'ready'; config: PulseConfigPayload };

export default function PulseSection({ active }: { active: boolean }): ReactNode {
  const [state, setState] = useState<State>({ phase: 'loading' });

  const load = useCallback(async (): Promise<void> => {
    try {
      setState({ phase: 'ready', config: await fetchPulseConfig() });
    } catch (err) {
      const e = err as RequestError;
      setState({ phase: 'error', message: e.message, hint: e.hint });
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20, maxWidth: 1152, margin: '0 auto' }}>
      <div>
        <h1 style={{ margin: 0, fontSize: 24, fontWeight: 600 }}>Pulse</h1>
        <p className="dim" style={{ margin: '4px 0 0', fontFamily: 'var(--mono)', fontSize: 12 }}>
          quota spend, sync lag, watch health -- the engine, watched
        </p>
      </div>
      {state.phase === 'loading' && <p className="dim">reading pulse config…</p>}
      {state.phase === 'error' && (
        <Notice kind="bad" title={state.message} body={state.hint} action={{ label: 'try again', onClick: () => void load() }} />
      )}
      {state.phase === 'ready' &&
        (state.config.configured && state.config.url ? (
          <div style={{ overflow: 'hidden', border: '1px solid var(--line)', borderRadius: '1.1rem' }}>
            <iframe
              title="grafana: quota and sync"
              src={state.config.url}
              style={{ height: '78vh', width: '100%', border: 0, display: 'block' }}
              loading="lazy"
            />
          </div>
        ) : (
          <Notice
            kind="bad"
            title="grafana is not configured"
            body={
              state.config.fix ??
              'GRAFANA_EMBED_URL is not set in the api env. import the dashboards from monitor/grafana into grafana cloud (see that folder\'s README), copy a dashboard embed url, set the variable, and restart the api. until then this tab says so instead of framing nothing.'
            }
          />
        ))}
    </div>
  );
}
