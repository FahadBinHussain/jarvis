import { readFile } from 'node:fs/promises';
import { sectionEnvName } from './config.js';

/**
 * The github tab: one subtab per project that lives in a github repo, each
 * showing what that project is doing RIGHT NOW.
 *
 * why a tab and not another log file: a project that lives in a repo is a
 * thing you work on, and "is it healthy" is the question you ask about a
 * thing you work on. the first one is lumen-agent (the bridge behind
 * lumen-sg.onrender.com), whose health used to be visible only in a watchdog
 * window on the desktop. more projects join as siblings -- each one is a
 * manifest entry plus its own env vars, and NOT a line of code here: the
 * section id carries the project, so `github-lumen-agent` reads
 * SECTION_GITHUB_LUMEN_AGENT_* and the next one reads its own.
 *
 * what a row is built from -- two independent sources, and it says which:
 *  - the LIVE probe: the api asks the project's own health endpoint right
 *    now. node's fetch does not use the system proxy, which matters here:
 *    the same probe behind a proxy that is off answers nothing.
 *  - the WATCH report: the project's own watchdog writes a small json state
 *    file after every run. that file carries what a live probe cannot see --
 *    the count of failed sends in the outbox, and the exit code of the last
 *    run. the api never re-runs the watchdog: it reads what it wrote.
 *
 * a project with neither source configured says so by name. it is never
 * quietly green.
 */

export interface GithubCheck {
  readonly id: string;
  readonly label: string;
  readonly ok: boolean;
  readonly detail: string;
  /** a failure the project healed from -- worth seeing, not a fault. */
  readonly warning?: boolean;
}

export interface GithubProjectPayload {
  readonly checkedAt: string;
  readonly project: {
    readonly id: string;
    readonly label: string;
    /** owner/repo, for display. config, not an address the api calls. */
    readonly repo: string | null;
  };
  readonly service: {
    readonly url: string;
    readonly reachable: boolean;
    readonly status: string | null;
    /** whatever the service itself reports, key by key. a new platform
     *  appears here without a code change. */
    readonly platforms: Readonly<Record<string, boolean>>;
    readonly detail: string;
    readonly ms: number;
  } | null;
  readonly watch: {
    readonly updatedAt: string | null;
    readonly exitCode: number | null;
    readonly outboxFailures: number | null;
    readonly detail: string | null;
    readonly stateError: string | null;
  } | null;
  readonly checks: readonly GithubCheck[];
  readonly up: boolean;
}

/** what the watch's json state file carries. every field is optional on
 *  purpose: the file is written by a script that may be older than the api. */
interface WatchState {
  updatedAt?: string;
  exitCode?: number;
  outboxFailures?: number;
  detail?: string;
}

/** the live health payload of a service: `status` plus an optional map of
 *  platform states. both are optional -- an older build answers with neither. */
interface ServiceHealth {
  status?: unknown;
  platforms?: unknown;
}

export interface GithubProjectConfig {
  readonly id: string;
  readonly label: string;
  readonly healthUrl: string | null;
  readonly stateFile: string | null;
  readonly repo: string | null;
  /** the env var names, so a missing one is reported by name. */
  readonly healthVar: string;
  readonly stateVar: string;
  readonly repoVar: string;
}

/**
 * Read a project's configuration out of the env.
 *
 * the vars are derived from the SECTION id, so a new project needs no code:
 * `github-lumen-agent` -> SECTION_GITHUB_LUMEN_AGENT_HEALTH / _STATE / _REPO.
 */
export function loadGithubProjectConfig(id: string, label: string): GithubProjectConfig {
  const healthVar = sectionEnvName(id, 'HEALTH');
  const stateVar = sectionEnvName(id, 'STATE');
  const repoVar = sectionEnvName(id, 'REPO');
  return {
    id,
    label,
    healthUrl: process.env[healthVar]?.trim() || null,
    stateFile: process.env[stateVar]?.trim() || null,
    repo: process.env[repoVar]?.trim() || null,
    healthVar,
    stateVar,
    repoVar,
  };
}

/** ask the project's own health endpoint, right now. */
async function probeService(url: string): Promise<NonNullable<GithubProjectPayload['service']>> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'manual' });
    const ms = Date.now() - started;
    const body = await res.text().catch(() => '');
    if (!res.ok) {
      return {
        url,
        reachable: false,
        status: `HTTP ${res.status}`,
        platforms: {},
        detail: `${url} answered HTTP ${res.status} after ${ms}ms -- the service is up but unhealthy`,
        ms,
      };
    }
    let parsed: ServiceHealth = {};
    try {
      parsed = body.trimStart().startsWith('{') ? (JSON.parse(body) as ServiceHealth) : {};
    } catch {
      parsed = {};
    }
    const platforms: Record<string, boolean> = {};
    if (parsed.platforms && typeof parsed.platforms === 'object') {
      for (const [key, value] of Object.entries(parsed.platforms as Record<string, unknown>)) {
        platforms[key] = value === true;
      }
    }
    const status = typeof parsed.status === 'string' ? parsed.status : null;
    const down = Object.entries(platforms).filter(([, ok]) => !ok).map(([name]) => name);
    return {
      url,
      reachable: true,
      status,
      platforms,
      detail: down.length
        ? `${url} answered 200 in ${ms}ms, but ${down.join(', ')} ${down.length === 1 ? 'is' : 'are'} down`
        : `${url} answered 200 in ${ms}ms${status ? ` (status ${status})` : ''}`,
      ms,
    };
  } catch (err) {
    const ms = Date.now() - started;
    const error = err as Error;
    const reason = error.name === 'AbortError' ? 'no answer within 12s' : ((error.cause as Error | undefined)?.message ?? error.message);
    return {
      url,
      reachable: false,
      status: null,
      platforms: {},
      detail: `${url} unreachable after ${ms}ms -- ${reason}`,
      ms,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** read the watchdog's own report, if it wrote one. */
async function readWatchState(file: string): Promise<{ state: WatchState | null; error: string | null }> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      state: null,
      error: code === 'ENOENT' ? `no watch state at ${file} -- the watchdog has not run yet, or it writes elsewhere` : `${file} could not be read: ${(err as Error).message}`,
    };
  }
  try {
    return { state: JSON.parse(raw) as WatchState, error: null };
  } catch (err) {
    return { state: null, error: `${file} is not valid json: ${(err as Error).message}` };
  }
}

/**
 * The exit codes the watchdog uses (facebook.com\cookie-health.ps1):
 * 0 healthy, 2 a cookie refresh was triggered, 3 the bridge is down,
 * 4 the outbox query failed. 2 is a heal, not a fault -- the copy is down but
 * the watchdog did what it was built to do, so the panel says so in amber
 * instead of turning the tab red.
 */
function exitCodeVerdict(code: number | null): { up: boolean; warning: boolean; text: string } {
  switch (code) {
    case 0:
      return { up: true, warning: false, text: 'healthy (exit 0)' };
    case 2:
      return { up: true, warning: true, text: 'a cookie refresh was triggered (exit 2)' };
    case 3:
      return { up: false, warning: false, text: 'the bridge was down (exit 3)' };
    case 4:
      return { up: false, warning: false, text: 'the outbox query failed (exit 4)' };
    case null:
      return { up: true, warning: false, text: 'the watchdog has not reported yet' };
    default:
      return { up: false, warning: false, text: `the watchdog exited ${code}` };
  }
}

export async function readGithubProject(cfg: GithubProjectConfig): Promise<GithubProjectPayload> {
  const checkedAt = new Date().toISOString();
  const checks: GithubCheck[] = [];

  const service = cfg.healthUrl ? await probeService(cfg.healthUrl) : null;
  if (!service) {
    checks.push({
      id: 'service',
      label: 'service',
      ok: false,
      detail: `${cfg.healthVar} is not set in apps/api/.env -- there is no health endpoint to probe for this project`,
    });
  } else {
    checks.push({
      id: 'service',
      label: 'service',
      ok: service.reachable,
      detail: service.detail,
    });
    for (const [name, ok] of Object.entries(service.platforms)) {
      checks.push({
        id: `platform-${name}`,
        label: name,
        ok,
        detail: ok ? `${name} is connected` : `${name} is DISCONNECTED`,
      });
    }
  }

  let watch: GithubProjectPayload['watch'] = null;
  if (cfg.stateFile) {
    const { state, error } = await readWatchState(cfg.stateFile);
    watch = {
      updatedAt: state?.updatedAt ?? null,
      exitCode: typeof state?.exitCode === 'number' ? state.exitCode : null,
      outboxFailures: typeof state?.outboxFailures === 'number' ? state.outboxFailures : null,
      detail: typeof state?.detail === 'string' ? state.detail : null,
      stateError: error,
    };
    const verdict = exitCodeVerdict(watch.exitCode);
    checks.push({
      id: 'watch',
      label: 'watchdog',
      ok: verdict.up,
      warning: verdict.warning,
      detail: watch.stateError
        ? watch.stateError
        : `last run ${watch.updatedAt ?? 'unknown'}: ${verdict.text}`,
    });
    if (watch.outboxFailures !== null) {
      checks.push({
        id: 'outbox',
        label: 'outbox',
        // the threshold lives in the watchdog, not here: it is the one that
        // decides when a failure count is a fault. a count of zero is
        // healthy, anything else is shown with the number.
        ok: watch.outboxFailures === 0,
        detail:
          watch.outboxFailures === 0
            ? 'no failed sends in the outbox'
            : `${watch.outboxFailures} failed send(s) in the outbox`,
      });
    }
  } else {
    checks.push({
      id: 'watch',
      label: 'watchdog',
      ok: false,
      detail: `${cfg.stateVar} is not set in apps/api/.env -- this project has no watchdog report to read`,
    });
  }

  const up = checks.every((c) => c.ok);

  return {
    checkedAt,
    project: { id: cfg.id, label: cfg.label, repo: cfg.repo },
    service,
    watch,
    checks,
    up,
  };
}

/** the one-line summary the tab's chip and banner print. */
export function githubProjectDetail(payload: GithubProjectPayload): string {
  const { project, service, watch } = payload;
  const parts: (string | null)[] = [];

  if (service) {
    parts.push(service.reachable ? `service ok (${service.ms}ms)` : 'service UNREACHABLE');
  } else {
    parts.push('no health endpoint configured');
  }

  const down = service ? Object.entries(service.platforms).filter(([, ok]) => !ok).map(([n]) => n) : [];
  if (down.length) parts.push(`${down.join(', ')} down`);

  if (watch) {
    parts.push(watch.updatedAt ? `watch ran ${watch.updatedAt}` : 'watch has not reported yet');
    if (watch.outboxFailures !== null && watch.outboxFailures > 0) {
      parts.push(`${watch.outboxFailures} failed send(s)`);
    }
  }

  const verdict = exitCodeVerdict(watch?.exitCode ?? null);
  if (verdict.warning) parts.push(verdict.text);

  return `${project.label}${project.repo ? ` (${project.repo})` : ''}: ${parts.filter(Boolean).join('; ')}`;
}
