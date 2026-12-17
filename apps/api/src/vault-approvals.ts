/**
 * Vault unlock approvals (relay model): the shell half of the monitor-based
 * Bitwarden unlock-approval system.
 *
 * The engine owns the queue (`apps/engine`, built in parallel with this exact
 * contract); this module is only a relay. The web shell talks to the local
 * api, the local api talks to the engine with the shared secret
 * (engineFetch/enginePost, same pattern as mountMailRoutes), and the shell
 * never sees anything the engine must keep from it:
 *
 *   GET  /api/vault/unlock-requests            -> engine GET  /api/vault/unlock-requests
 *   GET  /api/vault/unlock-requests/:sid       -> engine GET  /api/vault/unlock-requests/:sid
 *   POST /api/vault/unlock-requests/:sid/ciphertext (origin-gated, POST-only)
 *                                              -> engine POST /api/vault/unlock-requests/:sid/ciphertext
 *                                                 { ciphertext, approvedBy }
 *   POST /api/vault/unlock-requests/:sid/deny  (origin-gated, POST-only)
 *                                              -> engine POST /api/vault/unlock-requests/:sid/deny
 *                                                 { approvedBy }
 *   GET  /api/vault/engine-status             -> engine GET  /api/vault/status
 *   GET  /api/vault/login-engine-status        -> engine GET  /api/vault/login-status
 *   --- device routes (no shell session, no origin gate) ---
 *   POST /api/vault/unlock-requests            -> engine POST /api/vault/unlock-requests
 *                                                 (device Authorization forwarded verbatim)
 *   GET  /api/vault/unlock-requests/:sid/ciphertext
 *                                              -> engine GET  /api/vault/unlock-requests/:sid/ciphertext
 *                                                 (device Authorization forwarded verbatim)
 *   POST /api/vault/login-requests             -> engine POST /api/vault/login-requests
 *                                                 (device Authorization forwarded verbatim)
 *   GET  /api/vault/login-requests/:sid/ciphertext
 *                                              -> engine GET  /api/vault/login-requests/:sid/ciphertext
 *                                                 (device Authorization forwarded verbatim)
 *   --- shell routes, login queue (same shapes as unlock, plus the
 *   target email on every row) ---
 *   GET  /api/vault/login-requests             -> engine GET  /api/vault/login-requests
 *   GET  /api/vault/login-requests/:sid        -> engine GET  /api/vault/login-requests/:sid
 *   POST /api/vault/login-requests/:sid/ciphertext (origin-gated, POST-only)
 *                                              -> engine POST /api/vault/login-requests/:sid/ciphertext
 *                                                 { ciphertext, approvedBy }
 *   POST /api/vault/login-requests/:sid/deny   (origin-gated, POST-only)
 *                                              -> engine POST /api/vault/login-requests/:sid/deny
 *                                                 { approvedBy }
 *   the device routes are the ONLY way a ciphertext leaves this api,
 *   and only to the device that owns the request, with its own key.
 *   the engine is the only public surface the api exposes for
 *   devices: the engine process itself listens on internal :8788
 *   (scripts/render-start.mjs) and is never reachable directly.
 *
 * HARD RULES (the relay half of the security contract):
 * - the shell NEVER receives ciphertext: every engine answer on a
 *   shell route is scrubbed of any `ciphertext` field before it
 *   leaves this api. the device fetch route is the exception, and it
 *   is device-authenticated end to end (the engine checks the device
 *   key's hash + vault:request scope before answering).
 * - the device's Authorization header is forwarded VERBATIM to the
 *   engine on the two device routes -- the api never substitutes
 *   ENGINE_SHARED_SECRET for a device call, and never logs the raw
 *   key anywhere. engineFetch/enginePost (shared-secret transport)
 *   are for shell routes only and are never used here.
 * - the browser never holds the master password after submit and never sends
 *   it in plaintext: the Approve form encrypts in-browser with the request's
 *   RSA-2048 public key (see VaultStatus.tsx) and this route forwards ONLY
 *   the ciphertext it was given. no session key, no `data.json`, no `bw`
 *   anywhere in this module -- the engine is the relay, this is the UI.
 * - `approvedBy` is the signed-in shell user's email (passed in by server.ts
 *   from the session); a machine bearer has no email, so it falls back to
 *   the truthful 'shell', the same fallback mountApikeysRoutes uses for its
 *   audit label. the api never invents a user.
 * - approval POSTs are origin-gated like POST /api/vault/unlock: a random
 *   page must not be able to approve a vault unlock from the user's browser.
 *   GET on either approval route answers 405, so a test run can assert the
 *   guard without ever sending an approval. the device GET fetch is NOT an
 *   approval route: it is a GET by design and bypasses requirePost -- it
 *   is matched before the approval block, so the guard never sees it.
 *
 * Local /api/vault/status is the bitwarden cli's own answer (vault.ts) and
 * stays untouched -- the engine's status lives at /api/vault/engine-status
 * instead, so the two never collide.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { engineBase, engineFetch, enginePost, EngineConfigError } from './engine.js';
import { listDevices } from './devices.js';
import { runPowerShell } from './device-ssh.js';
import { ProxyError, proxy, readBody, send } from './proxy.js';

export interface VaultApprovalMountOptions {
  /** the signed-in shell user's email, or undefined for a machine bearer. */
  sessionEmail?: string;
  /** server.ts's gates, passed in so this mount never duplicates them:
   *  requirePost answers 405 for a non-POST, rejectForeignOrigin 403s a
   *  foreign origin. both return true when they answered. */
  requirePost: (req: IncomingMessage, res: ServerResponse, route: string, what: string) => boolean;
  rejectForeignOrigin: (req: IncomingMessage, res: ServerResponse, verb: string) => boolean;
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, JSON.stringify(payload));
}

/** an engine failure, as the web's RequestError prints it: the engine's own
 *  sentence plus where to look. engineFetch/enginePost already carry the loud
 *  message (config mismatch, timeout, edge page collapsed); this only adds
 *  the fix line, never swallows the reason. same shape as mail.ts. */
function engineFailure(res: ServerResponse, e: unknown): void {
  json(res, 502, {
    ok: false,
    error: e instanceof Error ? e.message : String(e),
    fix: 'the engine did not answer cleanly -- check the engine service on its host, then ENGINE_BASE_URL / ENGINE_SHARED_SECRET in apps/api/.env',
  });
}

/**
 * Strip every `ciphertext` field (any casing) from an engine answer before
 * it reaches the shell. The list/get routes must never carry one -- the
 * engine's contract says they don't, but the relay enforces it instead of
 * trusting it: a ciphertext that leaked into a list response would sit in
 * the shell's memory and its polls.
 */
function stripCiphertext(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripCiphertext);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key.toLowerCase() === 'ciphertext') continue;
      out[key] = stripCiphertext(entry);
    }
    return out;
  }
  return value;
}

/** a sid is one path segment the engine minted (mf-vault-<random> shape):
 *  reject anything else before it reaches the engine URL. */
const SID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function badSid(res: ServerResponse, sid: string, kind = 'unlock request'): void {
  json(res, 400, {
    ok: false,
    error: `${kind} id ${JSON.stringify(sid)} is not a valid sid`,
    fix: 'the panel sends the sid from the queue it lists -- it is letters, digits, "-" and "_" only',
  });
}

/** same bound as every engine call in engine.ts / engine-passthrough.ts. */
const ENGINE_TIMEOUT_MS = 10_000;

/** the ONLY headers a device call carries upstream: its own
 *  Authorization (verbatim -- the engine verifies the device key
 *  itself, hash + vault:request scope) and the body's content-type.
 *  no cookie (a device holds no shell session to leak), nothing
 *  else. requestHeaders() is deliberately NOT used here: it strips
 *  authorization, which is exactly the credential this proxy exists
 *  to carry. */
function deviceForwardHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth !== '') out['authorization'] = auth;
  const contentType = req.headers['content-type'];
  if (typeof contentType === 'string' && contentType !== '') out['content-type'] = contentType;
  return out;
}

/**
 * Proxy one device call to the engine and answer with the engine's
 * own status + body, verbatim: a 401 (bad key), 403 (wrong scope),
 * 409 (already pending / not pending) or 410 (already fetched) is
 * the engine's answer to the device, and turning any of them into a
 * bare 502 would hide the reason and the fix from the device that
 * must act on it. only a transport failure (engine down / timeout)
 * becomes a 502/504 from this api. the raw device key is never
 * logged anywhere on this path.
 */
async function proxyDeviceVaultRoute(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  let base: string;
  try {
    base = engineBase().replace(/\/+$/, '');
  } catch (err) {
    if (err instanceof EngineConfigError) {
      json(res, 502, {
        ok: false,
        error: err.message,
        fix: 'set ENGINE_BASE_URL in the service env and redeploy.',
      });
      return;
    }
    throw err;
  }
  try {
    const result = await proxy({
      target: `${base}${path}`,
      method: req.method ?? 'GET',
      headers: deviceForwardHeaders(req),
      body: await readBody(req),
      timeoutMs: ENGINE_TIMEOUT_MS,
    });
    send(res, result.status, result.headers, result.body);
  } catch (err) {
    if (err instanceof ProxyError) {
      json(res, err.status, { ok: false, error: err.message, fix: err.hint });
      return;
    }
    throw err;
  }
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch (err) {
    throw new Error(`the request body is not json -- ${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function badBody(res: ServerResponse, what: string): void {
  json(res, 400, { ok: false, error: what, fix: 'the panel posts a JSON object with the fields the route names' });
}

export async function mountVaultApprovalRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  opts: VaultApprovalMountOptions,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const path = url.pathname;
  const method = req.method ?? 'GET';

  if (
    !path.startsWith('/api/vault/unlock-requests') &&
    !path.startsWith('/api/vault/login-requests') &&
    path !== '/api/vault/engine-status' &&
    path !== '/api/vault/login-engine-status' &&
    path !== '/api/vault/devices-status'
  )
    return false;

  const approvedBy = opts.sessionEmail ?? 'shell';

  // ---- per-device vault lock status (metadata only, zero secrets) ---------
  if (path === '/api/vault/devices-status') {
    if (method !== 'GET') {
      json(res, 405, { ok: false, error: 'devices-status is GET only' });
      return true;
    }
    try {
      const payload = await listDevices();
      const nonWorkstation = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;
      const allDevices = payload.devices;
      const ps = [
        `$ErrorActionPreference = 'Stop'`,
        `$ProgressPreference = 'SilentlyContinue'`,
        `$sess = Join-Path $env:APPDATA 'mainframe\\accounts\\bitwarden\\session.key'`,
        `if (-not (Test-Path -LiteralPath $sess)) { Write-Output 'LOCKED|0|0|no session key'; exit 0 }`,
        `$ttlMin = 60`,
        `$ttlFile = $sess -replace '\\.key$', '.ttl'`,
        `if (Test-Path -LiteralPath $ttlFile) { try { $n = [int](Get-Content -Raw $ttlFile).Trim(); if ($n -gt 0) { $ttlMin = $n } } catch {} }`,
        `$ageMin = ((Get-Date) - (Get-Item -LiteralPath $sess).LastWriteTime).TotalMinutes`,
        `if ($ageMin -ge $ttlMin) { $ago = [Math]::Round($ageMin - $ttlMin); Write-Output "LOCKED|0|$ttlMin|$($ago)m ago (expired)"; exit 0 }`,
        `$left = [Math]::Max(1, [Math]::Round($ttlMin - $ageMin))`,
        `Write-Output "UNLOCKED|$left|$ttlMin|$($left)m left of $($ttlMin)m"`,
      ].join('\n');

      const results = await Promise.all(
        allDevices.map(async (d) => {
          if (d.online !== true) {
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: false,
              state: 'offline' as const,
              remainingMinutes: null,
              ttlMinutes: null,
              detail: 'offline on tailnet',
            };
          }
          if (!d.tailscaleIp || !d.sshUser || nonWorkstation.test(d.name)) {
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: true,
              state: 'no-vault' as const,
              remainingMinutes: null,
              ttlMinutes: null,
              detail: 'online — no local bw vault',
            };
          }
          try {
            const out = await runPowerShell({ host: d.tailscaleIp, username: d.sshUser }, ps, 12_000);
            if (out.code !== 0) {
              return {
                id: d.id,
                name: d.name,
                ip: d.tailscaleIp,
                online: true,
                state: 'error' as const,
                remainingMinutes: null,
                ttlMinutes: null,
                detail: (out.stderr || out.stdout || `exit ${out.code}`).trim().slice(0, 140),
              };
            }
            const line = out.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => l.startsWith('UNLOCKED|') || l.startsWith('LOCKED|'));
            if (!line) {
              return {
                id: d.id,
                name: d.name,
                ip: d.tailscaleIp,
                online: true,
                state: 'error' as const,
                remainingMinutes: null,
                ttlMinutes: null,
                detail: `unexpected probe output: ${out.stdout.trim().slice(0, 100)}`,
              };
            }
            const [st, remStr, ttlStr, detail] = line.split('|');
            const remainingMinutes = Number.parseInt(remStr ?? '0', 10) || 0;
            const ttlMinutes = Number.parseInt(ttlStr ?? '0', 10) || null;
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: true,
              state: st === 'UNLOCKED' ? ('unlocked' as const) : ('locked' as const),
              remainingMinutes,
              ttlMinutes,
              detail: detail ?? st?.toLowerCase() ?? 'unknown',
            };
          } catch (err) {
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: true,
              state: 'error' as const,
              remainingMinutes: null,
              ttlMinutes: null,
              detail: err instanceof Error ? err.message.slice(0, 140) : String(err),
            };
          }
        }),
      );
      json(res, 200, { ok: true, devices: results, checkedAt: new Date().toISOString() });
    } catch (err) {
      json(res, 502, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        fix: 'check tailnet status on the devices tab',
      });
    }
    return true;
  }

  // ---- engine status -----------------------------------------------------
  // GET /api/vault/engine-status: the relay's own health + queue counts, as
  // the engine reports them. local /api/vault/status stays the cli's answer.
  if (path === '/api/vault/engine-status') {
    if (method !== 'GET') {
      json(res, 405, {
        ok: false,
        error: 'engine status is GET only',
        fix: 'send GET /api/vault/engine-status (the panel polls it)',
      });
      return true;
    }
    try {
      const data = await engineFetch<unknown>('/api/vault/status');
      json(res, 200, stripCiphertext(data));
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  // GET /api/vault/login-engine-status: the login queue's counts, as
  // the engine reports them (GET /api/vault/login-status there).
  if (path === '/api/vault/login-engine-status') {
    if (method !== 'GET') {
      json(res, 405, {
        ok: false,
        error: 'login engine status is GET only',
        fix: 'send GET /api/vault/login-engine-status (the panel polls it)',
      });
      return true;
    }
    try {
      const data = await engineFetch<unknown>('/api/vault/login-status');
      json(res, 200, stripCiphertext(data));
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  // ---- device routes (proxied to the engine, device auth) ------------
  // POST /api/vault/unlock-requests: a device opens a request.
  // GET /api/vault/unlock-requests/:sid/ciphertext: the device's
  // one-time fetch. both are matched BEFORE the shell queue reads
  // and the approval block below: the fetch is a GET by design and
  // must never hit the approval block's requirePost guard (which
  // would 405 it), and the create must never fall through to the
  // generic 404. no session, no origin gate, no shared secret --
  // the engine verifies the device key itself (see
  // proxyDeviceVaultRoute + auth.ts isDeviceVaultRoute).
  if (method === 'POST' && path === '/api/vault/unlock-requests') {
    await proxyDeviceVaultRoute(req, res, path);
    return true;
  }

  const deviceFetch = method === 'GET' ? path.match(/^\/api\/vault\/unlock-requests\/([^/]+)\/ciphertext$/) : null;
  if (deviceFetch) {
    const sid = deviceFetch[1] as string;
    if (!SID_PATTERN.test(sid)) {
      badSid(res, sid);
      return true;
    }
    await proxyDeviceVaultRoute(req, res, path);
    return true;
  }

  // ---- login device routes (proxied to the engine, device auth) ------
  // POST /api/vault/login-requests: a logged-out device opens a login
  // request (body carries the target email). GET
  // /api/vault/login-requests/:sid/ciphertext: the device's one-time
  // fetch. matched BEFORE the shell queue reads and the approval
  // block below, for the same reason as the unlock device routes:
  // the fetch is a GET by design and must never hit requirePost.
  if (method === 'POST' && path === '/api/vault/login-requests') {
    await proxyDeviceVaultRoute(req, res, path);
    return true;
  }

  const deviceLoginFetch = method === 'GET' ? path.match(/^\/api\/vault\/login-requests\/([^/]+)\/ciphertext$/) : null;
  if (deviceLoginFetch) {
    const sid = deviceLoginFetch[1] as string;
    if (!SID_PATTERN.test(sid)) {
      badSid(res, sid, 'login request');
      return true;
    }
    await proxyDeviceVaultRoute(req, res, path);
    return true;
  }

  // ---- queue reads -------------------------------------------------------
  if (method === 'GET' && path === '/api/vault/unlock-requests') {
    try {
      const data = await engineFetch<unknown>(`/api/vault/unlock-requests${url.search}`);
      json(res, 200, stripCiphertext(data));
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  const single = path.match(/^\/api\/vault\/unlock-requests\/([^/]+)$/);
  if (method === 'GET' && single) {
    const sid = single[1] as string;
    if (!SID_PATTERN.test(sid)) {
      badSid(res, sid);
      return true;
    }
    try {
      const data = await engineFetch<unknown>(`/api/vault/unlock-requests/${encodeURIComponent(sid)}`);
      json(res, 200, stripCiphertext(data));
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  // ---- approvals ---------------------------------------------------------
  // POST-only + origin-gated, like POST /api/vault/unlock. the guards run
  // before any body is read or any engine call is made, so a GET from a
  // test (or a foreign page) can never approve or deny anything.
  const approval = path.match(/^\/api\/vault\/unlock-requests\/([^/]+)\/(ciphertext|deny)$/);
  if (approval) {
    const sid = approval[1] as string;
    const action = approval[2] as 'ciphertext' | 'deny';
    if (opts.requirePost(req, res, path, `vault unlock ${action}`)) return true;
    if (opts.rejectForeignOrigin(req, res, `approve or deny a vault unlock`)) return true;
    if (!SID_PATTERN.test(sid)) {
      badSid(res, sid);
      return true;
    }

    if (action === 'ciphertext') {
      let body: Record<string, unknown> | null;
      try {
        body = await readJsonObject(req);
      } catch (err) {
        badBody(res, (err as Error).message);
        return true;
      }
      const ciphertext = body?.['ciphertext'];
      if (typeof ciphertext !== 'string' || ciphertext.length === 0) {
        badBody(res, 'ciphertext is required -- the panel encrypts the master password in the browser and posts only the ciphertext');
        return true;
      }
      // RSA-2048 OAEP ciphertext is ~344 chars base64; the cap is generous
      // on purpose (other encodings), but a megabyte body is never a
      // ciphertext and must not reach the engine.
      if (ciphertext.length > 8192) {
        badBody(res, `ciphertext is ${ciphertext.length} chars -- an RSA-2048 ciphertext is a few hundred, so this is not one`);
        return true;
      }
      try {
        const data = await enginePost<unknown>(`/api/vault/unlock-requests/${encodeURIComponent(sid)}/ciphertext`, {
          ciphertext,
          approvedBy,
        });
        json(res, 200, stripCiphertext(data));
      } catch (e) {
        engineFailure(res, e);
      }
      return true;
    }

    // deny: the engine records who denied it; the shell sends nothing else.
    try {
      const data = await enginePost<unknown>(`/api/vault/unlock-requests/${encodeURIComponent(sid)}/deny`, {
        approvedBy,
      });
      json(res, 200, stripCiphertext(data));
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  // ---- login queue reads -------------------------------------------------
  // same shapes as the unlock queue reads: the list + one row, both
  // scrubbed of any ciphertext field before they reach the shell.
  if (method === 'GET' && path === '/api/vault/login-requests') {
    try {
      const data = await engineFetch<unknown>(`/api/vault/login-requests${url.search}`);
      json(res, 200, stripCiphertext(data));
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  const singleLogin = path.match(/^\/api\/vault\/login-requests\/([^/]+)$/);
  if (method === 'GET' && singleLogin) {
    const sid = singleLogin[1] as string;
    if (!SID_PATTERN.test(sid)) {
      badSid(res, sid, 'login request');
      return true;
    }
    try {
      const data = await engineFetch<unknown>(`/api/vault/login-requests/${encodeURIComponent(sid)}`);
      json(res, 200, stripCiphertext(data));
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  // ---- login approvals ---------------------------------------------------
  // POST-only + origin-gated, like the unlock approvals. the
  // ciphertext here is the {"pw", "totp"} JSON the shell encrypted
  // in-browser to the request's public key -- the relay forwards
  // ONLY the blob, exactly as it does for unlock.
  const loginApproval = path.match(/^\/api\/vault\/login-requests\/([^/]+)\/(ciphertext|deny)$/);
  if (loginApproval) {
    const sid = loginApproval[1] as string;
    const action = loginApproval[2] as 'ciphertext' | 'deny';
    if (opts.requirePost(req, res, path, `vault login ${action}`)) return true;
    if (opts.rejectForeignOrigin(req, res, `approve or deny a vault login`)) return true;
    if (!SID_PATTERN.test(sid)) {
      badSid(res, sid, 'login request');
      return true;
    }

    if (action === 'ciphertext') {
      let body: Record<string, unknown> | null;
      try {
        body = await readJsonObject(req);
      } catch (err) {
        badBody(res, (err as Error).message);
        return true;
      }
      const ciphertext = body?.['ciphertext'];
      if (typeof ciphertext !== 'string' || ciphertext.length === 0) {
        badBody(res, 'ciphertext is required -- the panel encrypts the master password + TOTP in the browser and posts only the ciphertext');
        return true;
      }
      // RSA-2048 OAEP ciphertext is ~344 chars base64; the cap is generous
      // on purpose (other encodings), but a megabyte body is never a
      // ciphertext and must not reach the engine.
      if (ciphertext.length > 8192) {
        badBody(res, `ciphertext is ${ciphertext.length} chars -- an RSA-2048 ciphertext is a few hundred, so this is not one`);
        return true;
      }
      try {
        const data = await enginePost<unknown>(`/api/vault/login-requests/${encodeURIComponent(sid)}/ciphertext`, {
          ciphertext,
          approvedBy,
        });
        json(res, 200, stripCiphertext(data));
      } catch (e) {
        engineFailure(res, e);
      }
      return true;
    }

    // deny: the engine records who denied it; the shell sends nothing else.
    try {
      const data = await enginePost<unknown>(`/api/vault/login-requests/${encodeURIComponent(sid)}/deny`, {
        approvedBy,
      });
      json(res, 200, stripCiphertext(data));
    } catch (e) {
      engineFailure(res, e);
    }
    return true;
  }

  // A GET on an approval route is the 405 above in spirit, but it only
  // reaches here when the path has an extra segment (e.g. .../ciphertext/x):
  // answer the same refusal instead of falling through to the generic 404.
  if (path.includes('/ciphertext') || path.endsWith('/deny')) {
    json(res, 405, {
      ok: false,
      error: 'vault approvals are POST only',
      fix: `send POST ${path} (the panel button does this)`,
    });
    return true;
  }

  return false;
}
