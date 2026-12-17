/**
 * Hand-rolled Prometheus metrics. The set is deliberately small and every
 * series answers a question the old polling design could not:
 *
 * - quota_units_spent: what the sync actually cost Google, per account.
 *   polling burned ~1800 units per refresh per account; the whole point of
 *   this engine is that this counter crawls instead.
 * - sync_lag_seconds: newest synced message vs now -- how stale the mirror
 *   is, which is also how the render free-tier spin-down shows up.
 * - watch_expiry_seconds: when each account's push registration lapses.
 * - push_events_total / sync_runs_total / sync_errors_total: the pipeline's
 *   pulse.
 */

interface LabelSet {
  [k: string]: string;
}

function labelString(labels: LabelSet): string {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
}

class Counter {
  private values = new Map<string, { labels: LabelSet; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  inc(labels: LabelSet, by = 1): void {
    const key = JSON.stringify(labels);
    const cur = this.values.get(key);
    if (cur) cur.value += by;
    else this.values.set(key, { labels, value: by });
  }
  render(): string {
    let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} counter\n`;
    for (const { labels, value } of this.values.values()) {
      out += `${this.name}${labelString(labels)} ${value}\n`;
    }
    return out;
  }
}

class Gauge {
  private values = new Map<string, { labels: LabelSet; value: number }>();
  constructor(
    readonly name: string,
    readonly help: string,
  ) {}
  set(labels: LabelSet, value: number): void {
    this.values.set(JSON.stringify(labels), { labels, value });
  }
  render(): string {
    let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} gauge\n`;
    for (const { labels, value } of this.values.values()) {
      out += `${this.name}${labelString(labels)} ${value}\n`;
    }
    return out;
  }
}

export const quotaUnitsSpent = new Counter(
  'quota_units_spent',
  'gmail api quota units spent, by account and method class',
);
export const pushEventsTotal = new Counter('push_events_total', 'pub/sub push notifications received, by account');
export const syncRunsTotal = new Counter('sync_runs_total', 'sync runs finished, by account and outcome');
export const syncErrorsTotal = new Counter('sync_errors_total', 'sync errors, by account and kind');
export const syncLagSeconds = new Gauge(
  'sync_lag_seconds',
  'seconds between now and the newest synced message, by account',
);
export const watchExpirySeconds = new Gauge(
  'watch_expiry_seconds',
  'unix time at which the account gmail watch lapses (0 = no watch)',
);

const ALL = [quotaUnitsSpent, pushEventsTotal, syncRunsTotal, syncErrorsTotal, syncLagSeconds, watchExpirySeconds];

export function renderMetrics(): string {
  return ALL.map((m) => m.render()).join('\n');
}
