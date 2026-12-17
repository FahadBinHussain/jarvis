import { ErrorPanel } from '@/components/ErrorPanel';

/**
 * Pulse: the grafana embed. the dashboard url is configuration
 * (NEXT_PUBLIC_GRAFANA_EMBED_URL) -- a grafana cloud panel share link.
 * unset means unconfigured, and unconfigured is rendered as an error with
 * the fix, never as a blank frame.
 */
export default function PulsePage() {
  const url = process.env['NEXT_PUBLIC_GRAFANA_EMBED_URL'];
  return (
    <div className="mx-auto w-full max-w-6xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Pulse</h1>
        <p className="mono mt-1 text-xs text-[var(--color-ink-dim)]">
          quota spend, sync lag, watch health -- the engine, watched
        </p>
      </div>
      {!url ? (
        <ErrorPanel
          title="grafana is not configured"
          detail="NEXT_PUBLIC_GRAFANA_EMBED_URL is not set in the shell env. import the dashboards from monitor/grafana into grafana cloud (see that folder's README), copy a dashboard embed url, set the variable, and redeploy. until then this tab says so instead of framing nothing."
        />
      ) : (
        <div className="glass overflow-hidden">
          <iframe title="grafana: quota and sync" src={url} className="h-[78vh] w-full" loading="lazy" />
        </div>
      )}
    </div>
  );
}
