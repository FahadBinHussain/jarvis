#!/usr/bin/env node
/**
 * Render start for the hosted monitor (native node service, render.yaml).
 * one deployment runs TWO processes in one container:
 *
 *   engine -- node apps/engine/dist/server.js, on :8788 (internal only).
 *             serves /pubsub + /health; the api proxies those two paths
 *             to it (see apps/api/src/engine-passthrough.ts).
 *   api    -- tsx apps/api/src/server.ts, on $PORT (the public port).
 *             serves the shell (apps/web/dist) + every /api/* route.
 *
 * Render injects PORT; the launcher passes it to the api as MONITOR_PORT
 * (the api requires that var) and binds the api to 0.0.0.0 (binding
 * 127.0.0.1 fails Render's port detection). the engine gets PORT=8788
 * explicitly, so it never grabs the public port Render injected.
 *
 * a THIRD process joins them, as a SOFT child: tailscaled in
 * userspace-networking mode (no tun device, no privileged mode --
 * Render free has neither). it puts the service itself on the
 * tailnet, so the api can ssh to the laptop over its 100.x address
 * (device-ssh.ts) with no agent on the laptop. the tailnet is
 * OPTIONAL for the monitor: if tailscaled dies, the engine and api
 * keep running (mail, sheets, everything else) and the devices tab
 * says the tailnet is down with the reason -- it never kills the
 * other two. it restarts itself with backoff instead. the auth key
 * comes from TAILSCALE_AUTHKEY (env, never argv -- a key on a
 * command line shows up in ps) and reaches `tailscale up` as
 * --auth-key=file: (a 0600 file in /tmp, written from env at boot):
 * tailscale 1.106.4 never reads TS_AUTHKEY, so the env-var join fell
 * back to interactive login and hung. when the var is unset,
 * tailscaled is not started at all and the devices tab says so.
 *
 * the api requires an apps/api/.env file to exist (config.ts locateEnv
 * throws without one) and Render ships none, so the launcher writes a
 * minimal one at boot when it is absent -- values mirror the process
 * env the launcher passes to the api and never override it. it never
 * overwrites a real .env (local dev keeps its own).
 *
 * if either child dies, the other is killed and the launcher exits with
 * the dead child's code, so Render restarts the service instead of
 * running half a monitor. SIGTERM/SIGINT are forwarded to both.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MONITOR_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_PORT = '8788';

const port = process.env.PORT;
if (!port || !/^\d+$/.test(port)) {
  console.error('[render-start] PORT is not set -- Render injects it. refusing to start.');
  process.exit(1);
}

// the api requires an .env file to exist; Render ships none. write a
// minimal one (values mirror the child env below) when it is absent.
const envPath = path.join(MONITOR_DIR, 'apps', 'api', '.env');
if (!existsSync(envPath)) {
  writeFileSync(
    envPath,
    [
      '# written by scripts/render-start.mjs at boot: Render injects config',
      '# as env vars and ships no .env file, but the api requires one to',
      '# exist (config.ts locateEnv). values here mirror the process env the',
      '# launcher passes to the api and never override it.',
      `MONITOR_PORT=${port}`,
      'MONITOR_HOST=0.0.0.0',
      `ENGINE_BASE_URL=http://127.0.0.1:${ENGINE_PORT}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  console.log(`[render-start] wrote ${envPath}`);
}

// tsx ships as an api devDependency (the api runs from TS source). resolve
// its cli directly -- no pnpm/corepack on PATH is assumed at runtime.
const tsxCandidates = [
  path.join(MONITOR_DIR, 'apps', 'api', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
  path.join(MONITOR_DIR, 'node_modules', '.bin', 'tsx'),
];
const tsxCli = tsxCandidates.find((p) => existsSync(p));
if (!tsxCli) {
  console.error('[render-start] tsx not found -- the build did not install api devDeps. refusing to start.');
  process.exit(1);
}

const children = new Map();
let shuttingDown = false;
let exitCode = 0;

function shutdown(code) {
  if (shuttingDown) {
    exitCode = code;
    return;
  }
  shuttingDown = true;
  exitCode = code;
  for (const child of children.values()) {
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  }
  const killTimer = setTimeout(() => {
    for (const child of children.values()) {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
    process.exit(exitCode);
  }, 20_000);
  killTimer.unref();
  if (children.size === 0) process.exit(exitCode);
}

function start(name, command, args, options) {
  console.log(`[render-start] starting ${name}: ${command} ${args.join(' ')}`);
  const child = spawn(command, args, { stdio: 'inherit', ...options });
  children.set(name, child);
  child.on('error', (err) => {
    console.error(`[render-start] ${name} failed to spawn: ${err.message}`);
    children.delete(name);
    shutdown(1);
  });
  child.on('exit', (code, signal) => {
    children.delete(name);
    if (shuttingDown) {
      if (children.size === 0) process.exit(exitCode);
      return;
    }
    console.error(`[render-start] ${name} exited (code=${code} signal=${signal}) -- stopping the other half`);
    shutdown(typeof code === 'number' ? code : 1);
  });
  return child;
}

// tailscaled: a SOFT child. it never kills engine/api when it dies,
// and engine/api dying kills it via shutdown(). it restarts itself
// with backoff (10s, then 30s, then 60s, capped) -- a tailnet flap
// must not spin the service. `tailscale up` runs once per start:
// the auth key is single-use for the join, and a re-join with the
// same key after the node already exists is a no-op the daemon
// tolerates, so a restart re-issues it.
const TAILSCALE_DIR = path.join(MONITOR_DIR, 'bin', 'tailscale');
const TAILSCALE_BIN = path.join(TAILSCALE_DIR, 'tailscale');
const TAILSCALED_BIN = path.join(TAILSCALE_DIR, 'tailscaled');
const TAILSCALE_SOCKET = '/tmp/tailscale/tailscaled.sock';
const TAILSCALE_STATE = '/tmp/tailscale/tailscaled.state';
let tailscaleBackoffMs = 10_000;
let tailscaleTimer = null;

function startTailscaled() {
  if (shuttingDown) return;
  if (!existsSync(TAILSCALED_BIN) || !existsSync(TAILSCALE_BIN)) {
    console.error('[render-start] tailscaled binary missing -- the build did not download tailscale. tailnet stays down (devices tab says so); engine + api still run.');
    return;
  }
  if (!process.env.TAILSCALE_AUTHKEY) {
    console.error('[render-start] TAILSCALE_AUTHKEY is not set -- tailscaled is not started. tailnet stays down (devices tab says so); engine + api still run.');
    return;
  }
  console.log('[render-start] starting tailscaled (userspace networking, socket ' + TAILSCALE_SOCKET + ')');
  const daemon = spawn(
    TAILSCALED_BIN,
    ['--socket=' + TAILSCALE_SOCKET, '--state=' + TAILSCALE_STATE, '--tun=userspace-networking', '--socks5-server=127.0.0.1:1055', '--outbound-http-proxy-listen=127.0.0.1:1056'],
    { stdio: 'inherit', env: { ...process.env, TS_AUTHKEY: process.env.TAILSCALE_AUTHKEY } },
  );
  children.set('tailscaled', daemon);
  daemon.on('error', (err) => {
    console.error(`[render-start] tailscaled failed to spawn: ${err.message} -- tailnet stays down, engine + api still run.`);
    children.delete('tailscaled');
    scheduleTailscaledRestart();
  });
  daemon.on('exit', (code, signal) => {
    children.delete('tailscaled');
    if (shuttingDown) {
      if (children.size === 0) process.exit(exitCode);
      return;
    }
    console.error(`[render-start] tailscaled exited (code=${code} signal=${signal}) -- tailnet is down, engine + api keep running. restarting with backoff.`);
    scheduleTailscaledRestart();
  });
  // join once the daemon is up: `tailscale up` against the socket.
  // the key rides in TS_AUTHKEY (env), never argv. the join is a
  // LOOP, not a one-shot: the daemon takes a few seconds to be ready,
  // and a first attempt that races it must not be the last word. it
  // retries with backoff until the node is logged in, then stops. a
  // hung `up` is killed after 30s and logged loudly -- a silent hang
  // is how this went down once already (2026-12-07: the first
  // deploy's single `up` at 3s produced no output at all, and the
  // node sat NeedsLogin while the devices tab said nothing).
  // no --advertise-tags: the tagged key already tags the node, and
  // advertising a tag the key is not approved for fails the join.
  // the key reaches `up` as --auth-key=file:, NOT as TS_AUTHKEY:
  // tailscale 1.106.4 never reads TS_AUTHKEY -- zero references in
  // up.go, tailscaled.go and local.go, proven from source 2026-12-07
  // -- so the env-var join silently fell back to interactive login
  // and hung on the AuthURL forever. the file form is also why the
  // key never appears in argv/ps: the file is 0600 in /tmp, written
  // from env at boot, wiped with the container.
  const AUTHKEY_FILE = '/tmp/tailscale/authkey.txt';
  mkdirSync('/tmp/tailscale', { recursive: true });
  writeFileSync(AUTHKEY_FILE, process.env.TAILSCALE_AUTHKEY, { mode: 0o600 });
  console.log('[render-start] auth key file written (0600) -- the join uses --auth-key=file:, never argv.');
  let joinAttempts = 0;
  let joinBackoffMs = 10_000;
  let joinTimer = null;
  const scheduleJoin = (delayMs) => {
    if (shuttingDown || joinTimer) return;
    joinTimer = setTimeout(() => {
      joinTimer = null;
      tryJoin();
    }, delayMs);
    joinTimer.unref();
  };
  const tryJoin = () => {
    if (shuttingDown) return;
    joinAttempts += 1;
    console.log(`[render-start] tailscale up attempt ${joinAttempts} (socket ${TAILSCALE_SOCKET})...`);
    const up = spawn(
      TAILSCALE_BIN,
      ['--socket=' + TAILSCALE_SOCKET, 'up', '--hostname=wopr', '--auth-key=file:' + AUTHKEY_FILE],
      { stdio: 'inherit', env: { ...process.env, TS_AUTHKEY: process.env.TAILSCALE_AUTHKEY } },
    );
    const killTimer = setTimeout(() => {
      try {
        up.kill('SIGKILL');
      } catch {
        // already gone
      }
      console.error('[render-start] tailscale up hung for 30s -- killed it. retrying with backoff.');
      joinBackoffMs = Math.min(joinBackoffMs * 2, 120_000);
      scheduleJoin(joinBackoffMs);
    }, 30_000);
    killTimer.unref();
    up.on('error', (err) => {
      clearTimeout(killTimer);
      console.error(`[render-start] tailscale up failed to spawn: ${err.message}`);
      joinBackoffMs = Math.min(joinBackoffMs * 2, 120_000);
      scheduleJoin(joinBackoffMs);
    });
    up.on('exit', (code) => {
      clearTimeout(killTimer);
      if (code === 0) {
        console.log('[render-start] tailscale up ok -- the service is on the tailnet.');
        tailscaleBackoffMs = 10_000;
      } else {
        console.error(`[render-start] tailscale up exited code=${code} -- the node did not join; the devices tab shows the tailnet down.`);
        joinBackoffMs = Math.min(joinBackoffMs * 2, 120_000);
        scheduleJoin(joinBackoffMs);
      }
    });
  };
  scheduleJoin(5_000);
}

function scheduleTailscaledRestart() {
  if (shuttingDown || tailscaleTimer) return;
  const delay = tailscaleBackoffMs;
  tailscaleBackoffMs = Math.min(tailscaleBackoffMs * 3, 60_000);
  console.log(`[render-start] tailscaled restarts in ${delay / 1000}s.`);
  tailscaleTimer = setTimeout(() => {
    tailscaleTimer = null;
    startTailscaled();
  }, delay);
  tailscaleTimer.unref();
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

// engine first (internal :8788), then the api on the public $PORT.
// tailscaled starts alongside them as a soft child -- its death
// never takes the monitor down.
startTailscaled();
start('engine', process.execPath, [path.join(MONITOR_DIR, 'apps', 'engine', 'dist', 'server.js')], {
  cwd: MONITOR_DIR,
  env: {
    ...process.env,
    PORT: ENGINE_PORT,
    PROTON_CLI_BIN: path.join(MONITOR_DIR, 'bin', 'proton'),
  },
});
start('api', process.execPath, [tsxCli, path.join(MONITOR_DIR, 'apps', 'api', 'src', 'server.ts')], {
  cwd: path.join(MONITOR_DIR, 'apps', 'api'),
  env: {
    ...process.env,
    MONITOR_PORT: port,
    MONITOR_HOST: '0.0.0.0',
    ENGINE_BASE_URL: `http://127.0.0.1:${ENGINE_PORT}`,
    TAILSCALE_BIN,
    TAILSCALE_SOCKET,
    TAILSCALE_SOCKS5: '127.0.0.1:1055',
  },
});
