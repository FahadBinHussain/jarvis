// tailnet: is this service ON the tailnet, and who is on it.
//
// render is not on the tailnet by default -- the launcher starts tailscaled
// in userspace-networking mode (monitor/scripts/render-start.mjs) and this
// module asks that daemon. on a machine with no tailscaled running (local
// dev, a laptop run) the status is honestly "down", never a crash: the
// devices section then shows the tailnet as unreachable with the fix
// (start tailscaled / set TAILSCALE_AUTHKEY), not a blank pill.
//
// the binary and socket are env-overridable so tests and local runs can
// point elsewhere: TAILSCALE_BIN (default monitor/bin/tailscale, resolved
// from this file), TAILSCALE_SOCKET (default /tmp/tailscale/tailscaled.sock).
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

export interface TailnetPeer {
  hostname: string;
  tailnetIp: string;
  online: boolean;
  lastSeenMs: number | null;
}

export interface TailnetStatus {
  /** the daemon answered and the node is logged in (BackendState Running). */
  up: boolean;
  selfIp: string | null;
  /** human-readable reason when down: what is missing and the fix. */
  detail: string;
  peers: TailnetPeer[];
}

const CACHE_MS = 30_000;
let cached: { at: number; status: TailnetStatus } | null = null;

export function tailscaleBinPath(): string {
  if (process.env['TAILSCALE_BIN']) return process.env['TAILSCALE_BIN'];
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..', 'bin', 'tailscale');
}

export function tailscaleSocketPath(): string {
  return process.env['TAILSCALE_SOCKET'] ?? '/tmp/tailscale/tailscaled.sock';
}

function run(args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(tailscaleBinPath(), args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolvePromise({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

export function parseTailnetStatusJson(raw: string): TailnetStatus {
  let parsed: {
    BackendState?: string;
    TailscaleIPs?: string[];
    Self?: { HostName?: string; TailscaleIPs?: string[]; Online?: boolean; LastSeen?: string };
    Peer?: Record<string, { HostName?: string; TailscaleIPs?: string[]; Online?: boolean; LastSeen?: string }>;
  };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return { up: false, selfIp: null, detail: 'tailscale status returned unparseable json.', peers: [] };
  }
  const peers: TailnetPeer[] = Object.values(parsed.Peer ?? {}).map((p) => ({
    hostname: p.HostName ?? '?',
    tailnetIp: p.TailscaleIPs?.[0] ?? '',
    online: p.Online === true,
    lastSeenMs: p.LastSeen ? Date.parse(p.LastSeen) : null,
  }));
  const running = parsed.BackendState === 'Running';
  const selfIp = parsed.TailscaleIPs?.[0] ?? parsed.Self?.TailscaleIPs?.[0] ?? null;
  return {
    up: running && selfIp !== null,
    selfIp,
    detail: running
      ? `tailnet up as ${selfIp ?? 'no ip'}.`
      : `tailscale is ${parsed.BackendState ?? 'not running'} -- the node is not logged in. set TAILSCALE_AUTHKEY and restart the service.`,
    peers,
  };
}

export async function readTailnetStatus(): Promise<TailnetStatus> {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.status;
  const bin = tailscaleBinPath();
  if (!existsSync(bin)) {
    const status: TailnetStatus = {
      up: false,
      selfIp: null,
      detail: 'tailscale binary missing -- the launcher did not download it. check the build log for the tailscale download step.',
      peers: [],
    };
    cached = { at: now, status };
    return status;
  }
  const res = await run(['--socket=' + tailscaleSocketPath(), 'status', '--json'], 10_000);
  if (res.code !== 0) {
    const status: TailnetStatus = {
      up: false,
      selfIp: null,
      detail: `tailscale status failed (${res.stderr.trim() || 'no output'}) -- tailscaled is probably not running. check the service log for the tailscaled child.`,
      peers: [],
    };
    cached = { at: now, status };
    return status;
  }
  const status = parseTailnetStatusJson(res.stdout);
  cached = { at: now, status };
  return status;
}

export function clearTailnetCache(): void {
  cached = null;
}
