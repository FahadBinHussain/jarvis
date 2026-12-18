import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { DATABASE_URL_FIX, DbUnavailableError } from './db.js';
import { createDeviceFetch, runPowerShell, SshError } from './device-ssh.js';
import { getDevice, listDevices } from './devices.js';
import { parseZodBody, rejectForeignOriginHono } from './hono-bridge.js';
import {
  cancelLogin,
  claimMinimaxSignin,
  harvestAccount,
  loginInProgress,
  MinimaxError,
  minimaxHelperConfigured,
  readMinimax,
  readMinimaxSignin,
  refreshAccount,
  startLogin,
  switchAccount,
} from './minimax.js';
import {
  cancelCloudLogin,
  claimMinimaxSigninCloud,
  cloudLoginInProgress,
  findCloudAccountOwner,
  getCloudAccount,
  getLiveAccount,
  readMinimaxCloud,
  readMinimaxSigninCloud,
  renewCloudCredential,
  startCloudLogin,
} from './minimax-cloud.js';
import {
  claimLiveAccount,
  liveFilesFor,
  renewLiveAccount,
  switchLiveAccount,
  syncLiveHeadToDb,
  waitForSwitch,
} from './minimax-live.js';

const emailSchema = z.object({
  email: z.string().optional(),
});

const claimSchema = z.object({
  email: z.string().optional(),
  deviceId: z.string().optional(),
});

const claimAllSchema = z.object({
  deviceId: z.string().optional(),
  fresh: z.boolean().optional(),
});

function handleMinimaxError(c: Context, err: unknown, sshHint = 'check Tailscale + OpenSSH on laptop-main'): Response {
  if (err instanceof DbUnavailableError) {
    return c.json({ ok: false, error: err.message, fix: DATABASE_URL_FIX }, 503);
  }
  if (err instanceof SshError) {
    return c.json({ ok: false, error: err.message, fix: sshHint }, 502);
  }
  if (err instanceof MinimaxError) {
    return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
  }
  throw err;
}

/** Build Hono + Zod router for all /api/minimax/* routes. */
export function createMinimaxApp(allowedOrigins: readonly string[]): Hono {
  const app = new Hono();

  app.get('/api/minimax/devices', async (c) => {
    try {
      const payload = await listDevices();
      const nonWorkstation = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;
      const targets = payload.devices.filter((d) => Boolean(d.sshUser) && !nonWorkstation.test(d.name));
      const ps = [
        `$ErrorActionPreference = 'Stop'`,
        `$ProgressPreference = 'SilentlyContinue'`,
        `$exe1 = Join-Path $env:LOCALAPPDATA 'Programs\\MiniMax Code\\MiniMax Code.exe'`,
        `$exe2 = Join-Path $env:LOCALAPPDATA 'minimax-code\\MiniMax Code.exe'`,
        `$mmDir = Join-Path $env:USERPROFILE '.minimax'`,
        `$installed = (Test-Path -LiteralPath $exe1) -or (Test-Path -LiteralPath $exe2) -or (Test-Path -LiteralPath $mmDir)`,
        `$running = [bool](Get-Process -Name '*MiniMax*' -ErrorAction SilentlyContinue)`,
        `$email = ''`,
        `$gen = ''`,
        `$authRoot = Join-Path $mmDir 'auth'`,
        `if (Test-Path -LiteralPath $authRoot) {`,
        `  $sf = Get-ChildItem -LiteralPath $authRoot -Filter 'auth-state.json' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1`,
        `  if ($sf) {`,
        `    try {`,
        `      $sj = Get-Content -Raw $sf.FullName | ConvertFrom-Json`,
        `      if ($null -ne $sj.generation) { $gen = [string]$sj.generation }`,
        `    } catch {}`,
        `  }`,
        `}`,
        `Write-Output ("MM|" + [int]$installed + "|" + [int]$running + "|" + $email + "|" + $gen)`,
      ].join('\n');

      const cloudReport = minimaxHelperConfigured() ? null : await readMinimaxCloud(false).catch(() => null);
      const devices = await Promise.all(
        targets.map(async (d) => {
          if (!d.tailscaleIp || !d.sshUser || d.online !== true) {
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: false,
              installed: null as boolean | null,
              appRunning: false,
              liveEmail: null as string | null,
              detail: 'offline on tailnet',
            };
          }
          try {
            const out = await runPowerShell({ host: d.tailscaleIp, username: d.sshUser }, ps, 12_000);
            const line = out.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => l.startsWith('MM|'));
            if (!line) {
              return {
                id: d.id,
                name: d.name,
                ip: d.tailscaleIp,
                online: true,
                installed: null as boolean | null,
                appRunning: false,
                liveEmail: null as string | null,
                detail: (out.stderr || out.stdout || `exit ${out.code}`).trim().slice(0, 120),
              };
            }
            const [, instStr, runStr, emailStr, genStr] = line.split('|');
            const installed = instStr === '1';
            const appRunning = runStr === '1';
            const genNum = genStr && /^\d+$/.test(genStr.trim()) ? Number(genStr.trim()) : null;
            let liveEmail = emailStr?.trim() || null;
            if (!liveEmail && installed && cloudReport) {
              const matchedByGen = genNum !== null
                ? cloudReport.profiles.find((p) => p.generation === genNum)
                : null;
              liveEmail = matchedByGen?.email ?? (d.name === 'laptop-main' ? cloudReport.live.email : null);
            }
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: true,
              installed,
              appRunning,
              liveEmail,
              detail: installed
                ? `${appRunning ? 'app running' : 'app stopped'}${liveEmail ? ` · ${liveEmail}` : ''}`
                : 'not installed',
            };
          } catch (err) {
            return {
              id: d.id,
              name: d.name,
              ip: d.tailscaleIp,
              online: true,
              installed: null as boolean | null,
              appRunning: false,
              liveEmail: null as string | null,
              detail: err instanceof Error ? err.message.slice(0, 120) : String(err),
            };
          }
        }),
      );
      return c.json({ ok: true, devices, checkedAt: new Date().toISOString() }, 200);
    } catch (err) {
      return c.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          fix: 'check tailnet status on the devices tab',
        },
        502,
      );
    }
  });

  app.get('/api/minimax/status', async (c) => {
    try {
      const fresh = new URL(c.req.url).searchParams.has('fresh');
      const report = minimaxHelperConfigured() ? await readMinimax(fresh) : await readMinimaxCloud(fresh);
      return c.json(
        {
          ok: true,
          ...report,
          loginHelperRunning: minimaxHelperConfigured() ? loginInProgress() : cloudLoginInProgress(),
        },
        200,
      );
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.get('/api/minimax/signin', async (c) => {
    try {
      const fresh = new URL(c.req.url).searchParams.has('fresh');
      const report = minimaxHelperConfigured()
        ? await readMinimaxSignin(fresh)
        : await readMinimaxSigninCloud(fresh, {
            onLiveLapsed: async (email) => {
              await renewLiveAccount(email);
            },
          });
      return c.json({ ok: true, ...report }, 200);
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.post('/api/minimax/signin-claim', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'claim a MiniMax daily check-in');
    if (denied) return denied;
    const body = await parseZodBody(
      c,
      claimSchema,
      'the panel posts {"email":"<account email>","deviceId":"<tailnet device id>"}',
    );
    if (!body.ok) return body.response;
    const email = body.data.email;
    const deviceId = body.data.deviceId?.trim();

    try {
      if (deviceId === 'cloud') {
        return c.json(
          {
            ok: false,
            error: 'claiming from the cloud server is disabled to avoid shared datacenter IP correlation',
            fix: 'select an online Tailnet device (e.g. laptop-main) from the device dropdown.',
          },
          400,
        );
      }

      let deviceFetch: typeof fetch | undefined;
      if (deviceId) {
        const dev = await getDevice(deviceId);
        if (!dev) {
          return c.json(
            {
              ok: false,
              error: `device "${deviceId}" is not on the tailnet`,
              fix: 'select an online Tailnet device from the dropdown.',
            },
            400,
          );
        }
        if (dev.online === false) {
          return c.json(
            {
              ok: false,
              error: `${dev.name} is offline on the tailnet`,
              fix: 'turn on the device (with Tailscale + SSH running) or pick another online device.',
            },
            502,
          );
        }
        deviceFetch = createDeviceFetch(dev);
      }

      let owner: 'cloud' | 'laptop' | null = null;
      let isLive = false;
      try {
        owner = email ? await findCloudAccountOwner(email) : null;
        if (owner === 'cloud' && email) {
          const row = await getCloudAccount(email);
          isLive = row?.isLive === true;
        }
      } catch (err) {
        if (!(err instanceof DbUnavailableError)) throw err;
        if (!minimaxHelperConfigured()) {
          return c.json({ ok: false, error: err.message, fix: DATABASE_URL_FIX }, 503);
        }
      }
      if (owner === 'laptop') {
        return c.json(
          {
            ok: false,
            error: `${email} is the sign-in MiniMax Code is holding on the laptop -- the cloud stores no token for it`,
            fix: 'sync the live head into the db once (POST /api/minimax/live-sync), then claim it from the cloud.',
          },
          502,
        );
      }
      if (isLive) {
        await waitForSwitch();
        return c.json(await claimLiveAccount(email, deviceFetch ? { fetchFn: deviceFetch } : {}), 200);
      }
      return c.json(
        owner === 'cloud'
          ? await claimMinimaxSigninCloud(email, deviceFetch ? { fetchFn: deviceFetch } : {})
          : await claimMinimaxSignin(email),
        200,
      );
    } catch (err) {
      return handleMinimaxError(c, err, 'check Tailscale + OpenSSH on the selected device');
    }
  });

  app.post('/api/minimax/signin-claim-all', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'claim all MiniMax daily check-ins');
    if (denied) return denied;
    const body = await parseZodBody(c, claimAllSchema, 'send optional JSON { deviceId?, fresh? }');
    if (!body.ok) return body.response;
    const deviceId = body.data.deviceId?.trim();
    const fresh = body.data.fresh ?? true;

    try {
      if (deviceId === 'cloud') {
        return c.json(
          {
            ok: false,
            error: 'claiming from the cloud server is disabled to avoid shared datacenter IP correlation',
            fix: 'omit deviceId to auto-select an online Tailnet workstation, or pass e.g. "laptop-main".',
          },
          400,
        );
      }

      const helperMode = minimaxHelperConfigured();
      let resolvedDeviceId = deviceId || null;
      let deviceFetch: typeof fetch | undefined;
      if (!helperMode) {
        const allDevices = await listDevices();
        const nonWorkstation = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;
        const dev = deviceId
          ? allDevices.devices.find((d) => d.id === deviceId || d.name === deviceId)
          : allDevices.devices.find((d) => Boolean(d.sshUser) && d.online === true && !nonWorkstation.test(d.name));
        if (!dev) {
          return c.json(
            {
              ok: false,
              error: deviceId ? `device "${deviceId}" is not on the tailnet` : 'no online Tailnet workstation found',
              fix: 'turn on a Tailnet workstation (with Tailscale + SSH running) and retry.',
            },
            deviceId ? 400 : 502,
          );
        }
        if (dev.online === false) {
          return c.json(
            {
              ok: false,
              error: `${dev.name} is offline on the tailnet`,
              fix: 'turn on the device (with Tailscale + SSH running) or pick another online device.',
            },
            502,
          );
        }
        resolvedDeviceId = dev.id;
        deviceFetch = createDeviceFetch(dev);
      }

      const report = helperMode ? await readMinimaxSignin(fresh) : await readMinimaxSigninCloud(fresh);
      const targets = report.rows.filter((r) => r.status !== 'claimed');

      let claimedCount = 0;
      let alreadyCount = 0;
      let failedCount = 0;
      let pointsAdded = 0;
      const results: Array<{
        email: string;
        status: 'claimed' | 'already-claimed' | 'failed';
        points?: number | null;
        dayNo?: number | null;
        message?: string;
        error?: string;
      }> = [];

      for (const row of targets) {
        try {
          let outcome: Awaited<ReturnType<typeof claimMinimaxSigninCloud>>;
          if (helperMode) {
            outcome = await claimMinimaxSignin(row.email);
          } else {
            const acc = await getCloudAccount(row.email);
            if (acc?.owner === 'laptop') {
              throw new MinimaxError(
                `${row.email} is laptop-owned -- sync live head first`,
                'run POST /api/minimax/live-sync first',
              );
            }
            if (acc?.isLive) {
              await waitForSwitch();
              outcome = await claimLiveAccount(row.email, deviceFetch ? { fetchFn: deviceFetch } : {});
            } else {
              outcome = await claimMinimaxSigninCloud(row.email, deviceFetch ? { fetchFn: deviceFetch } : {});
            }
          }
          if (outcome.alreadyClaimed) {
            alreadyCount += 1;
            results.push({
              email: row.email,
              status: 'already-claimed',
              points: outcome.points ?? null,
              dayNo: outcome.dayNo ?? null,
              message: outcome.message,
            });
          } else {
            claimedCount += 1;
            pointsAdded += outcome.points ?? 0;
            results.push({
              email: row.email,
              status: 'claimed',
              points: outcome.points ?? null,
              dayNo: outcome.dayNo ?? null,
              message: outcome.message,
            });
          }
        } catch (err) {
          failedCount += 1;
          results.push({
            email: row.email,
            status: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }

      if (claimedCount > 0) {
        if (helperMode) {
          await readMinimaxSignin(true).catch(() => null);
        } else {
          await readMinimaxSigninCloud(true).catch(() => null);
        }
      }

      return c.json(
        {
          ok: true,
          deviceId: resolvedDeviceId,
          total: report.rows.length,
          attempted: targets.length,
          claimedCount,
          alreadyCount,
          failedCount,
          pointsAdded,
          results,
        },
        200,
      );
    } catch (err) {
      return handleMinimaxError(c, err, 'check Tailscale + OpenSSH on the selected device');
    }
  });

  app.post('/api/minimax/switch-live', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'switch the live MiniMax account');
    if (denied) return denied;
    const body = await parseZodBody(c, emailSchema, 'the panel posts {"email":"<account email>"}');
    if (!body.ok) return body.response;
    try {
      return c.json(await switchLiveAccount(body.data.email), 200);
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.post('/api/minimax/live-sync', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'sync the live MiniMax head');
    if (denied) return denied;
    try {
      const synced = await syncLiveHeadToDb();
      return c.json(
        {
          ok: true,
          ...synced,
          message: `synced the live head for ${synced.email} (generation ${synced.generation}) into the db -- the live account is cloud-owned now.`,
        },
        200,
      );
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.get('/api/minimax/live', async (c) => {
    try {
      const row = await getLiveAccount();
      const files = await liveFilesFor();
      const snap = await files.readLive();
      const agree = row?.email === snap.currentProfile;
      return c.json(
        {
          ok: true,
          liveEmail: row?.email ?? null,
          laptopProfile: snap.currentProfile,
          agree,
          signedIn: snap.signedIn,
          torn: snap.torn,
          generation: snap.generation,
          detail: !row
            ? 'no live row in the db yet -- sync the live head once (POST /api/minimax/live-sync).'
            : !agree
              ? `the db says the live account is ${row.email}, but the laptop says ${snap.currentProfile ?? 'none'} -- sync the live head once (POST /api/minimax/live-sync) before switching.`
              : `${row.email} is live on the laptop and in the db.`,
        },
        200,
      );
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.post('/api/minimax/use', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'switch MiniMax accounts');
    if (denied) return denied;
    const body = await parseZodBody(c, emailSchema, 'the panel posts {"email":"<account email>"}');
    if (!body.ok) return body.response;
    try {
      return c.json(await switchAccount(body.data.email), 200);
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.post('/api/minimax/refresh', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'renew a MiniMax token');
    if (denied) return denied;
    const body = await parseZodBody(c, emailSchema, 'the panel posts {"email":"<account email>"}');
    if (!body.ok) return body.response;
    const email = body.data.email;
    try {
      if (minimaxHelperConfigured()) {
        return c.json(await refreshAccount(email), 200);
      }
      if (!email || !email.trim()) {
        throw new MinimaxError('renewing a MiniMax token needs an account email', 'pass {"email":"<account email>"}');
      }
      const acc = await getCloudAccount(email);
      if (!acc) {
        throw new MinimaxError(`${email} is not in minimax_accounts`, 'import the profile first.');
      }
      if (acc.owner === 'laptop') {
        throw new MinimaxError(
          `${email} is laptop-owned -- sync live head first`,
          'run POST /api/minimax/live-sync first',
        );
      }
      if (acc.isLive) {
        return c.json(await renewLiveAccount(email), 200);
      }
      const renewed = await renewCloudCredential(email);
      return c.json(
        {
          ok: true,
          action: 'refreshed',
          profile: email,
          generation: renewed.generation,
          message: `renewed ${email} (generation ${renewed.generation}).`,
        },
        200,
      );
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.post('/api/minimax/harvest', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'bank a MiniMax account');
    if (denied) return denied;
    const body = await parseZodBody(c, emailSchema, 'the panel posts {"email":"<account email>"}');
    if (!body.ok) return body.response;
    try {
      return c.json(await harvestAccount(body.data.email), 200);
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.post('/api/minimax/login', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'start a MiniMax sign-in');
    if (denied) return denied;
    const body = await parseZodBody(c, emailSchema, 'the panel posts {"email":"<account email>"}');
    if (!body.ok) return body.response;
    const email = body.data.email;
    try {
      if (minimaxHelperConfigured()) {
        return c.json({ ok: true, ...(await startLogin(email)) }, 202);
      }
      const result = await startCloudLogin(email, async (_em, cred, gen) => {
        const files = await liveFilesFor();
        await files.acquireLock();
        try {
          await files.installLive(cred, gen);
        } finally {
          await files.releaseLock().catch(() => undefined);
        }
      });
      return c.json({ ok: true, ...result }, 202);
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.post('/api/minimax/cancel-login', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'cancel a MiniMax sign-in request');
    if (denied) return denied;
    try {
      return c.json(minimaxHelperConfigured() ? await cancelLogin() : await cancelCloudLogin(), 200);
    } catch (err) {
      return handleMinimaxError(c, err);
    }
  });

  app.all('*', (c) =>
    c.json(
      {
        ok: false,
        error: `method ${c.req.method} is not allowed on ${c.req.path}`,
        fix: 'check the HTTP method expected by this endpoint',
      },
      405,
    ),
  );

  return app;
}
