// devices: the machines behind the monitor (jarvis model -- the
// monitor is the cloud control plane, the devices are endpoints it
// reaches over ssh on the tailscale tailnet).
//
// the devices list IS the live tailnet list: whatever is connected on
// the tailnet counts as a device. there is no registry, no seed, no
// add/rename/remove -- nothing is a device until it is on the tailnet,
// and a machine that leaves the tailnet leaves the list. (2026-12-07:
// the seed registry -- laptop-main, desktop-main, lab pc -- was removed
// on the user's order, and the three rows were deleted from the devices
// table by migration 0012. the table itself stays, empty, unused.)
//
// online/offline is live in this order, first hit wins:
//   1. the service's own tailscaled (readTailnetStatus) -- the
//      daemon the launcher started; its peer list is the truth.
//   2. the tailscale api (TAILSCALE_API_KEY) -- the old path, kept
//      for when tailscaled is down.
//   3. unknown -- the pill says so, with the reason named.
//
// ssh test + capabilities probe run over ssh through the tailnet
// (device-ssh.ts): test-ssh runs `hostname` on the device, the
// probe checks the minimax live dir / pool dir / helper / app
// process and answers with the tags it found -- nothing is stored,
// the next probe re-checks live.
//
// wiring: the integrator mounts this in server.ts with
//   if (await mountDevicesRoutes(req, res, path)) return;
// (this module must not edit server.ts itself). the health probe
// export is for the integrator's status.ts collector.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { getAuthConfig } from './auth.js';
import { dbPool } from './db.js';
import { send } from './proxy.js';
import { readTailnetStatus } from './tailnet.js';
import {
  captureAndroidScreen,
  captureDeviceScreen,
  probeLiveCapabilities,
  runAndroidAdbShellOverSsh,
  streamAndroidH264OverSsh,
  testDeviceSsh,
  type DeviceCapabilities,
} from './device-ssh.js';
import { AdbError, captureTailnetAdbScreen, getTailnetAdbScreenSize, runTailnetAdbShell, streamTailnetAdbH264 } from './device-adb.js';

// ---------------------------------------------------------------- model ---

/** a device on the tailnet right now. the ssh user is Admin -- the
 *  windows user on his machines; the minimax paths are built from it
 *  (device-ssh.ts), so a live device is always addressed as
 *  Admin@<100.x>. */
export interface DeviceRow {
  id: string;
  name: string;
  hostname: string | null;
  tailscaleIp: string | null;
  sshUser: string | null;
  sshCommand: string | null;
  online: boolean | null;
  lastSeen: string | null;
  avatarUrl: string | null;
}

let avatarSchemaReady: Promise<void> | null = null;
async function ensureDeviceAvatarsSchema(): Promise<void> {
  if (!avatarSchemaReady) {
    avatarSchemaReady = dbPool()
      .query(
        `CREATE TABLE IF NOT EXISTS device_avatars (
           device_id TEXT PRIMARY KEY,
           mime_type TEXT NOT NULL,
           data_b64 TEXT NOT NULL,
           updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`,
      )
      .then(() => undefined)
      .catch((err) => {
        avatarSchemaReady = null;
        throw err;
      });
  }
  return avatarSchemaReady;
}

async function listDeviceAvatarVersions(): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    await ensureDeviceAvatarsSchema();
    const res = await dbPool().query(
      `SELECT device_id, EXTRACT(EPOCH FROM updated_at)::bigint AS v FROM device_avatars`,
    );
    for (const r of res.rows as Array<Record<string, unknown>>) {
      out.set(String(r['device_id']).toLowerCase(), Number(r['v'] ?? 1));
    }
  } catch {
    // DB unavailable in unit tests or transient error: keep null avatars
  }
  return out;
}

/** the device the live minimax files sit on (minimax-live.ts): the
 *  tailnet row, found by id, hostname or ip. */
export function listDevices() {
  return listLiveDevices();
}

export async function getDevice(id: string): Promise<DeviceRow | null> {
  const { devices } = await listLiveDevices();
  const want = id.trim().toLowerCase();
  return (
    devices.find(
      (d) =>
        d.id === want ||
        (d.hostname !== null && d.hostname.toLowerCase() === want) ||
        (d.tailscaleIp !== null && d.tailscaleIp === want),
    ) ?? null
  );
}

/** the tailnet is the allowlisted google account: the same address the
 *  operator signs into the monitor with (MONITOR_ALLOWED_EMAILS, or
 *  its default when unset). read at runtime, never hardcoded here --
 *  the address must not land in source as a literal. */
function tailnetAccount(): string {
  return getAuthConfig().allowedEmails[0] ?? 'the allowlisted google account';
}

function connectSteps(tailnet: string): readonly { title: string; body: string }[] {
  return Object.freeze([
    Object.freeze({
      title: 'the service joins the tailnet itself',
      body: 'the launcher starts tailscaled in userspace mode on the render service (TAILSCALE_AUTHKEY env) -- no agent, no program on the laptop. if the devices tab says the tailnet is down, the service log names why.',
    }),
    Object.freeze({
      title: 'install tailscale on the device',
      body: 'download it from tailscale.com/download (windows, macos, linux, android, ios) and install it.',
    }),
    Object.freeze({
      title: 'join the tailnet',
      body: `run tailscale up --authkey=<the tagged ephemeral key in the vault, item TAILSCALE_AUTHKEY> and sign in with the google account ${tailnet} -- that is the tailnet this monitor watches. the device appears here once it has joined. never paste the key into chat or a file -- it is a secret.`,
    }),
    Object.freeze({
      title: 'ssh over the tailnet',
      body: 'ssh Admin@<100.x address> with the monitor service key (MONITOR_SSH_KEY). ssh never goes over the public internet -- only the tailnet.',
    }),
  ]);
}

// ------------------------------------------------------- live status ------

interface TailscaleDevice {
  name?: string;
  addresses?: string[];
  online?: boolean;
  lastSeen?: string;
}

async function readTailnetDevices(): Promise<TailscaleDevice[] | null> {
  const key = process.env['TAILSCALE_API_KEY']?.trim();
  if (!key) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const resp = await fetch('https://api.tailscale.com/api/v2/tailnet/-/devices', {
      signal: controller.signal,
      headers: { accept: 'application/json', authorization: `Bearer ${key}` },
    });
    if (!resp.ok) {
      throw new Error(`tailscale api answered HTTP ${resp.status} -- check TAILSCALE_API_KEY (an api access token from login.tailscale.com/admin/settings/keys)`);
    }
    const data = (await resp.json().catch(() => null)) as { devices?: unknown } | null;
    if (!data || !Array.isArray(data.devices)) return [];
    return data.devices as TailscaleDevice[];
  } finally {
    clearTimeout(timer);
  }
}

function rowFromPeer(hostname: string, ip: string, online: boolean | null, lastSeen: string | null): DeviceRow {
  const name = hostname && hostname !== '?' ? hostname : ip || 'unknown device';
  return {
    id: name.toLowerCase(),
    name,
    hostname: hostname && hostname !== '?' ? hostname : null,
    tailscaleIp: ip || null,
    sshUser: 'Admin',
    sshCommand: ip ? `ssh Admin@${ip}` : null,
    online,
    lastSeen,
    avatarUrl: null,
  };
}

/** the live tailnet list, from the service's own tailscaled first,
 *  the tailscale api when the daemon is down, empty when neither can
 *  see the tailnet. ids are unique in the list: a repeated hostname
 *  (old ephemeral nodes) gets its ip appended. */
async function listLiveDevices(): Promise<{
  devices: DeviceRow[];
  tailnetUp: boolean;
  tailnetDetail: string;
  tailnetSelfIp: string | null;
  live: boolean;
  liveError: string | null;
}> {
  const tailnet = await readTailnetStatus();
  let live: TailscaleDevice[] | null = null;
  let liveError: string | null = null;
  if (!tailnet.up) {
    try {
      live = await readTailnetDevices();
    } catch (e) {
      liveError = e instanceof Error ? e.message : String(e);
    }
  }
  let devices: DeviceRow[];
  if (tailnet.up) {
    devices = tailnet.peers.map((p) =>
      rowFromPeer(
        p.hostname,
        p.tailnetIp,
        p.online,
        p.lastSeenMs !== null ? new Date(p.lastSeenMs).toISOString() : null,
      ),
    );
  } else if (live) {
    devices = live.map((d) => {
      const shortName = (typeof d.name === 'string' ? d.name.split('.')[0] : '') ?? '';
      const ip = d.addresses?.find((a) => a.startsWith('100.')) ?? null;
      return rowFromPeer(shortName, ip ?? '', d.online ?? null, typeof d.lastSeen === 'string' ? d.lastSeen : null);
    });
  } else {
    devices = [];
  }
  const avatarVersions = await listDeviceAvatarVersions();
  const seen = new Set<string>();
  for (const d of devices) {
    const v =
      avatarVersions.get(d.id.toLowerCase()) ??
      avatarVersions.get(d.name.toLowerCase()) ??
      (d.hostname ? avatarVersions.get(d.hostname.toLowerCase()) : undefined);
    if (v !== undefined) {
      d.avatarUrl = `/api/devices/${encodeURIComponent(d.id)}/avatar?v=${v}`;
    }
    if (!seen.has(d.id)) {
      seen.add(d.id);
      continue;
    }
    d.id = `${d.id}-${d.tailscaleIp ?? 'no-ip'}`;
    seen.add(d.id);
  }
  return {
    devices,
    tailnetUp: tailnet.up,
    tailnetDetail: tailnet.detail,
    tailnetSelfIp: tailnet.selfIp,
    live: live !== null || tailnet.up,
    liveError,
  };
}

// ------------------------------------------------------------------ route ---

function json(res: ServerResponse, status: number, payload: unknown): void {
  send(
    res,
    status,
    { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    JSON.stringify(payload),
  );
}

async function handleGet(res: ServerResponse): Promise<void> {
  const { devices, tailnetUp, tailnetDetail, tailnetSelfIp, live, liveError } = await listLiveDevices();
  json(res, 200, {
    ok: true,
    tailnet: tailnetAccount(),
    tailnetUp,
    tailnetDetail,
    tailnetSelfIp,
    live,
    liveNote: tailnetUp
      ? 'live status from the service\u2019s own tailscaled'
      : live
        ? 'live status from the tailscale api'
        : (liveError ??
          'TAILSCALE_API_KEY is not set on this service, so the api cannot ask tailscale who is online -- create an api access token at login.tailscale.com/admin/settings/keys, set TAILSCALE_API_KEY, restart the api.'),
    devices,
    connect: connectSteps(tailnetAccount()),
    checkedAt: new Date().toISOString(),
  });
}

async function handleTestSsh(res: ServerResponse, id: string): Promise<void> {
  const device = await getDevice(id);
  if (!device) {
    json(res, 404, { ok: false, error: `no device '${id}' on the tailnet right now`, fix: 'GET /api/devices lists the devices that are on the tailnet.' });
    return;
  }
  try {
    const { hostname } = await testDeviceSsh(device);
    json(res, 200, { ok: true, device: id, hostname, message: `ssh to ${id} works -- the device answers as ${hostname}.` });
  } catch (err) {
    json(res, 502, {
      ok: false,
      error: (err as Error).message,
      fix: 'check the tailnet is up on the service (the devices tab shows it), the device is online, and the monitor ssh key is in its authorized_keys.',
    });
  }
}

async function handleCapabilities(res: ServerResponse, id: string): Promise<void> {
  const device = await getDevice(id);
  if (!device) {
    json(res, 404, { ok: false, error: `no device '${id}' on the tailnet right now`, fix: 'GET /api/devices lists the devices that are on the tailnet.' });
    return;
  }
  try {
    const caps: DeviceCapabilities = await probeLiveCapabilities(device);
    const tags: string[] = [];
    if (caps.minimaxLiveDir) tags.push('minimax-live');
    if (caps.minimaxPoolDir) tags.push('minimax-pool');
    if (caps.minimaxHelper) tags.push('minimax-helper');
    if (caps.appRunning) tags.push('minimax-app-running');
    json(res, 200, { ok: true, device: id, capabilities: tags, raw: caps, checkedAt: new Date().toISOString() });
  } catch (err) {
    json(res, 502, {
      ok: false,
      error: (err as Error).message,
      fix: 'check the tailnet is up on the service (the devices tab shows it) and the device is online.',
    });
  }
}

/**
 * returns true when this route handled the request (including a
 * 405 for a wrong method), false when the path is not ours. the
 * integrator wires it in server.ts:
 *   if (await mountDevicesRoutes(req, res, path)) return;
 */
export async function mountDevicesRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const method = req.method ?? 'GET';
  if (path === '/api/devices') {
    if (method === 'GET') {
      await handleGet(res);
      return true;
    }
    json(res, 405, {
      ok: false,
      error: 'devices are the live tailnet list now -- there is no registry to add to',
      fix: 'join the device to the tailnet and it appears here on its own.',
    });
    return true;
  }
  if (path === '/api/devices/android-screen' && method === 'GET') {
    const host = (await getDevice('laptop-main')) ?? (await listLiveDevices()).devices.find((d) => d.tailscaleIp && d.online !== false) ?? null;
    if (!host) {
      json(res, 502, {
        ok: false,
        error: 'no online Tailnet host (like laptop-main) available to reach ADB',
        fix: 'turn on laptop-main (with Tailscale + OpenSSH) or install Tailscale on the phone.',
      });
      return true;
    }
    try {
      const png = await captureAndroidScreen(host);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(png.length),
        'cache-control': 'no-store',
      });
      res.end(png);
    } catch (e) {
      json(res, 502, {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        fix: 'connect your phone to laptop-main via USB or wireless ADB (adb connect <phone-tailnet-ip>:5555).',
      });
    }
    return true;
  }
  const match = /^\/api\/devices\/([^/]+)\/(test-ssh|capabilities|screen|adb-screen|adb-h264|adb-input)$/.exec(path);
  if (!match) return false;
  const id = decodeURIComponent(match[1] as string);
  const action = match[2] as string;
  if (action === 'adb-screen' && method === 'GET') {
    const device = await getDevice(id);
    if (!device) {
      json(res, 404, { ok: false, error: `device '${id}' is not on the tailnet` });
      return true;
    }
    if (device.online === true && device.tailscaleIp) {
      try {
        const png = await captureTailnetAdbScreen(device.tailscaleIp, Number.parseInt(process.env['ANDROID_ADB_PORT'] || '5555', 10) || 5555);
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': String(png.length),
          'cache-control': 'no-store',
          'x-adb-transport': 'tailnet-direct',
        });
        res.end(png);
      } catch (e) {
        json(res, 502, {
          ok: false,
          error: e instanceof Error ? e.message : String(e),
          fix: e instanceof AdbError ? e.fix : 'ensure Wireless ADB (`adb tcpip 5555`) and Tailscale are running on the phone.',
        });
      }
      return true;
    }
    try {
      const { devices } = await listDevices();
      const nonWorkstation = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;
      const host = devices.find(
        (d) => d.online === true && Boolean(d.tailscaleIp) && Boolean(d.sshUser) && !nonWorkstation.test(d.name),
      );
      if (!host) {
        json(res, 502, {
          ok: false,
          error: `${device.name} is offline on Tailscale and no online workstation with SSH is available for USB ADB`,
          fix: 'turn on Tailscale on the phone, or plug the phone into an online Tailnet workstation via USB.',
        });
        return true;
      }
      const png = await captureAndroidScreen(host);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(png.length),
        'cache-control': 'no-store',
        'x-adb-transport': `usb-via-${host.name}`,
      });
      res.end(png);
    } catch (e) {
      json(res, 502, {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        fix: 'ensure the phone is plugged into an online workstation via USB ADB (run `adb devices` to confirm).',
      });
    }
    return true;
  }
  if (action === 'adb-h264' && method === 'GET') {
    const device = await getDevice(id);
    if (!device) {
      json(res, 404, { ok: false, error: `device '${id}' is not on the tailnet` });
      return true;
    }
    const adbPort = Number.parseInt(process.env['ANDROID_ADB_PORT'] || '5555', 10) || 5555;
    let phys: { width: number; height: number } | null = null;
    let transport = '';
    let directHost: string | null = null;
    let usbHost: DeviceRow | null = null;

    if (device.online === true && device.tailscaleIp) {
      try {
        phys = await getTailnetAdbScreenSize(device.tailscaleIp, adbPort);
        await runTailnetAdbShell(device.tailscaleIp, 'input keyevent 224', adbPort).catch(() => undefined);
        directHost = device.tailscaleIp;
        transport = 'tailnet-direct';
      } catch {
        // Tailnet wireless ADB unavailable — try USB ADB on an online workstation below.
      }
    }

    if (!phys) {
      const { devices } = await listDevices();
      const nonWorkstation = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;
      const host = devices.find(
        (d) => d.online === true && Boolean(d.tailscaleIp) && Boolean(d.sshUser) && !nonWorkstation.test(d.name),
      );
      if (!host) {
        json(res, 502, {
          ok: false,
          error: `${device.name} is not reachable over Tailnet wireless ADB and no online workstation with SSH is available for USB ADB`,
          fix: 'enable Wireless ADB + Tailscale on the phone, or plug the phone into an online workstation via USB.',
        });
        return true;
      }
      try {
        const sizeOut = await runAndroidAdbShellOverSsh(host, 'wm size');
        const m = /Physical size:\s*(\d+)x(\d+)/i.exec(sizeOut) ?? /Override size:\s*(\d+)x(\d+)/i.exec(sizeOut);
        if (!m) {
          throw new Error(`could not parse wm size from ${host.name}: ${sizeOut.trim().slice(0, 120)}`);
        }
        phys = { width: Number(m[1]), height: Number(m[2]) };
        await runAndroidAdbShellOverSsh(host, 'input keyevent 224').catch(() => undefined);
        usbHost = host;
        transport = `usb-via-${host.name}`;
      } catch (e) {
        json(res, 502, {
          ok: false,
          error: e instanceof Error ? e.message : String(e),
          fix: `ensure the phone is plugged into ${host.name} via USB ADB (run \`adb devices\`), or turn on Tailscale + Wireless ADB on the phone.`,
        });
        return true;
      }
    }

    const sw = Math.max(320, Math.floor((phys.width * 0.4) / 16) * 16);
    const sh = Math.max(576, Math.floor((phys.height * (sw / phys.width)) / 16) * 16);
    const sizeArg = `${sw}x${sh}`;

    let closed = false;
    let headersSent = false;
    let stopCurrent: (() => void) | null = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      stopCurrent?.();
      stopCurrent = null;
    };
    req.on('close', cleanup);
    res.on('close', cleanup);

    const onChunk = (chunk: Buffer) => {
      if (closed) return;
      if (!headersSent) {
        headersSent = true;
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
          'x-screen-width': String(phys!.width),
          'x-screen-height': String(phys!.height),
          'x-adb-transport': transport,
        });
      }
      res.write(chunk);
    };

    const onDone = (err?: Error | null) => {
      if (closed) return;
      if (!headersSent) {
        cleanup();
        json(res, 502, {
          ok: false,
          error: err ? err.message : 'ADB H.264 stream ended before first frame',
          fix: usbHost
            ? `ensure the phone stays connected via USB ADB on ${usbHost.name}.`
            : err instanceof AdbError
              ? err.fix
              : 'ensure Wireless ADB (`adb tcpip 5555`) is active on the phone.',
        });
        return;
      }
      if (!err) {
        startSegment();
      } else {
        cleanup();
        res.end();
      }
    };

    const startSegment = () => {
      if (closed) return;
      stopCurrent = directHost
        ? streamTailnetAdbH264(directHost, adbPort, sizeArg, onChunk, onDone)
        : streamAndroidH264OverSsh(usbHost!, sizeArg, onChunk, onDone);
    };
    startSegment();
    return true;
  }
  if (action === 'adb-input' && method === 'POST') {
    const device = await getDevice(id);
    if (!device) {
      json(res, 404, { ok: false, error: `device '${id}' is not on the tailnet` });
      return true;
    }
    const adbPort = Number.parseInt(process.env['ANDROID_ADB_PORT'] || '5555', 10) || 5555;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    let cmd = '';
    let tapNorm: [number, number] | null = null;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        command?: unknown;
        tapNorm?: unknown;
      };
      if (
        Array.isArray(body.tapNorm) &&
        body.tapNorm.length === 2 &&
        typeof body.tapNorm[0] === 'number' &&
        typeof body.tapNorm[1] === 'number'
      ) {
        tapNorm = [body.tapNorm[0], body.tapNorm[1]];
      } else {
        cmd = typeof body.command === 'string' ? body.command.trim() : '';
      }
    } catch {
      json(res, 400, { ok: false, error: 'invalid JSON body' });
      return true;
    }
    if (!tapNorm && (!cmd || !/^input\s+/.test(cmd))) {
      json(res, 400, { ok: false, error: 'command must start with "input "' });
      return true;
    }

    if (device.online === true && device.tailscaleIp) {
      try {
        if (tapNorm) {
          const phys = await getTailnetAdbScreenSize(device.tailscaleIp, adbPort);
          const x = Math.max(0, Math.min(phys.width - 1, Math.round(tapNorm[0] * phys.width)));
          const y = Math.max(0, Math.min(phys.height - 1, Math.round(tapNorm[1] * phys.height)));
          cmd = `input tap ${x} ${y}`;
        }
        const out = await runTailnetAdbShell(device.tailscaleIp, cmd, adbPort);
        json(res, 200, { ok: true, transport: 'tailnet-direct', output: out.trim() });
        return true;
      } catch {
        // Fall through to online workstation USB ADB check below.
      }
    }
    try {
      const { devices } = await listDevices();
      const nonWorkstation = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;
      const host = devices.find(
        (d) => d.online === true && Boolean(d.tailscaleIp) && Boolean(d.sshUser) && !nonWorkstation.test(d.name),
      );
      if (!host) {
        json(res, 502, {
          ok: false,
          error: `${device.name} is offline on Tailnet ADB and no online workstation with SSH is available`,
          fix: 'turn on Tailscale + Wireless ADB on the phone, or plug it into an online workstation via USB.',
        });
        return true;
      }
      if (tapNorm) {
        const sizeOut = await runAndroidAdbShellOverSsh(host, 'wm size');
        const m = /Physical size:\s*(\d+)x(\d+)/i.exec(sizeOut) ?? /Override size:\s*(\d+)x(\d+)/i.exec(sizeOut);
        if (!m) throw new Error(`could not parse wm size from ${host.name}`);
        const x = Math.max(0, Math.min(Number(m[1]) - 1, Math.round(tapNorm[0] * Number(m[1]))));
        const y = Math.max(0, Math.min(Number(m[2]) - 1, Math.round(tapNorm[1] * Number(m[2]))));
        cmd = `input tap ${x} ${y}`;
      }
      const out = await runAndroidAdbShellOverSsh(host, cmd);
      json(res, 200, { ok: true, transport: `usb-via-${host.name}`, output: out.trim() });
    } catch (e) {
      json(res, 502, {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        fix: 'ensure USB ADB or Tailscale Wireless ADB is active on the phone.',
      });
    }
    return true;
  }
  if (action === 'screen' && method === 'GET') {
    const device = await getDevice(id);
    if (!device) {
      json(res, 404, { ok: false, error: `device '${id}' is not on the tailnet` });
      return true;
    }
    try {
      const png = await captureDeviceScreen(device);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(png.length),
        'cache-control': 'no-store',
      });
      res.end(png);
    } catch (e) {
      json(res, 502, {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        fix: 'ensure the device is online with an active desktop session and OpenSSH running.',
      });
    }
    return true;
  }
  if (action === 'avatar') {
    const key = decodeURIComponent(id).trim().toLowerCase();
    if (method === 'GET') {
      await ensureDeviceAvatarsSchema();
      const rowRes = await dbPool().query(
        `SELECT mime_type, data_b64 FROM device_avatars WHERE device_id = $1`,
        [key],
      );
      if (rowRes.rowCount === 0) {
        json(res, 404, { ok: false, error: `no avatar uploaded for device '${key}'` });
        return true;
      }
      const r = rowRes.rows[0] as Record<string, unknown>;
      const buf = Buffer.from(String(r['data_b64']), 'base64');
      res.writeHead(200, {
        'content-type': String(r['mime_type'] || 'image/png'),
        'content-length': String(buf.length),
        'cache-control': 'public, max-age=60',
        'x-content-type-options': 'nosniff',
      });
      res.end(buf);
      return true;
    }
    if (method === 'POST') {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const c of req) {
        const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += b.length;
        if (total > 2_500_000) {
          json(res, 413, { ok: false, error: 'avatar image too large (max 1.5MB)' });
          return true;
        }
        chunks.push(b);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        mimeType?: string;
        dataB64?: string;
      };
      const mime = String(body.mimeType ?? '').toLowerCase();
      const allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/x-icon', 'image/vnd.microsoft.icon']);
      if (!allowed.has(mime)) {
        json(res, 400, { ok: false, error: `unsupported image type: ${mime || 'missing'}` });
        return true;
      }
      const dataB64 = String(body.dataB64 ?? '').trim();
      if (!dataB64 || Buffer.from(dataB64, 'base64').length > 1_500_000) {
        json(res, 400, { ok: false, error: 'invalid or oversized image payload' });
        return true;
      }
      await ensureDeviceAvatarsSchema();
      await dbPool().query(
        `INSERT INTO device_avatars (device_id, mime_type, data_b64, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (device_id) DO UPDATE SET
           mime_type = EXCLUDED.mime_type,
           data_b64 = EXCLUDED.data_b64,
           updated_at = NOW()`,
        [key, mime, dataB64],
      );
      json(res, 200, { ok: true, avatarUrl: `/api/devices/${encodeURIComponent(key)}/avatar?v=${Math.floor(Date.now() / 1000)}` });
      return true;
    }
    if (method === 'DELETE') {
      await ensureDeviceAvatarsSchema();
      await dbPool().query(`DELETE FROM device_avatars WHERE device_id = $1`, [key]);
      json(res, 200, { ok: true });
      return true;
    }
  }
  if (action === 'test-ssh' && method === 'POST') {
    await handleTestSsh(res, id);
    return true;
  }
  if (action === 'capabilities' && method === 'POST') {
    await handleCapabilities(res, id);
    return true;
  }
  json(res, 405, {
    ok: false,
    error: `/api/devices/:id/${action} method not allowed`,
    fix: 'GET screen or POST test-ssh / capabilities on a device id.',
  });
  return true;
}

/**
 * Health probe for the integrator's status.ts collector: the tab is
 * up when the list loads; the detail names whether the tailnet is up
 * on this service, so a down tailscaled reads as a stated limitation,
 * never a silent unknown.
 */
export async function probeDevicesHealth(): Promise<{ up: boolean; detail: string }> {
  const { devices, tailnetUp, tailnetDetail, tailnetSelfIp } = await listLiveDevices();
  return {
    up: true,
    detail: tailnetUp
      ? `devices: ${devices.length} on the tailnet, tailnet up as ${tailnetSelfIp ?? 'no ip'} -- ssh reachable`
      : `devices: ${devices.length} on the tailnet, tailnet DOWN: ${tailnetDetail}`,
  };
}
