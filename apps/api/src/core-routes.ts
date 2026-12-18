import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { SECTIONS, sectionById, type SectionDescriptor, type SectionHealth } from '@monitor/contracts';
import { AudioHistoryError, readAudioHistory } from './audio.js';
import { logEnvName, procEnvName, type MonitorConfig } from './config.js';
import { DatabasesError, readNeon, readSupabase } from './databases.js';
import { DeploymentsError, readRender, readVercel } from './deployments.js';
import { readRemoteSectionLog } from './device-ssh.js';
import type { DeviceRow } from './devices.js';
import { loadGithubProjectConfig, readGithubProject } from './github.js';
import { parseZodBody, rejectForeignOriginHono } from './hono-bridge.js';
import { LogError, parseTailParams, readLogTail } from './logs.js';
import { PatchError, readPatches } from './patches.js';
import { readProcStatus, ProcError, type ProcStatus } from './proc.js';
import { ProtonError, readProtonHistory } from './proton.js';
import { AUDIO_ROOT_ENV, PROTON_LOGS_ENV } from './status.js';
import { deleteSession, readSessions, resumeSession, SessionsError, startSession } from './sessions.js';
import { readVault, requestUnlock, syncVault, VaultError } from './vault.js';

export interface CoreRoutesDeps {
  startedAt: string;
  config: MonitorConfig;
  descriptors: (fresh: boolean) => Promise<SectionDescriptor[]>;
  healthFor: (id: string, fresh: boolean) => Promise<SectionHealth | null>;
  pickOnlineWorkstation: (requestedId?: string) => Promise<DeviceRow>;
}

const vaultUnlockSchema = z.object({
  agent: z.string().optional(),
  model: z.string().optional(),
  context: z.string().optional(),
});

const sessionIdSchema = z.object({
  id: z.string().trim().min(1, 'no session id in the request body'),
});

const sessionStartSchema = z.object({
  cwd: z.unknown().optional(),
});

function toStatus(code: number): ContentfulStatusCode {
  return code as ContentfulStatusCode;
}

/** Build Hono + Zod router for core, sections, vault, proton, patches, sessions, github, usage, and audio routes. */
export function createCoreApp(deps: CoreRoutesDeps): Hono {
  const { startedAt, config, descriptors, healthFor, pickOnlineWorkstation } = deps;
  const app = new Hono();

  app.get('/api/health', (c) =>
    c.json({ ok: true, service: 'monitor-api', startedAt, sections: SECTIONS.length, envFile: config.envFile }, 200),
  );

  app.get('/api/sections', async (c) => {
    const fresh = new URL(c.req.url).searchParams.has('fresh');
    return c.json({ ok: true, sections: await descriptors(fresh) }, 200);
  });

  app.get('/api/sections/:id/health', async (c) => {
    const id = c.req.param('id');
    if (!sectionById(id)) {
      return c.json({ ok: false, error: `unknown section "${id}"`, known: SECTIONS.map((s) => s.id) }, 404);
    }
    const fresh = new URL(c.req.url).searchParams.has('fresh');
    const health = await healthFor(id, fresh);
    return c.json({ ok: Boolean(health?.up), health }, health?.up ? 200 : 503);
  });

  app.get('/api/sections/:id/logs', async (c) => {
    const id = c.req.param('id');
    const def = sectionById(id);
    if (!def) {
      return c.json({ ok: false, error: `unknown section "${id}"`, known: SECTIONS.map((s) => s.id) }, 404);
    }
    if (!def.logs) {
      return c.json(
        {
          ok: false,
          error: `${id} does not declare a log: its manifest entry has no logs: true`,
          fix: `add logs: true to "${id}" in packages/contracts/src/manifest.ts and set ${logEnvName(id)} in ${config.envFile}`,
        },
        404,
      );
    }
    const searchParams = new URL(c.req.url).searchParams;
    const file = config.logs.get(id) ?? null;
    if (!file) {
      try {
        const dev = await pickOnlineWorkstation(searchParams.get('device') ?? undefined);
        const options = parseTailParams(searchParams);
        const remote = await readRemoteSectionLog(dev, logEnvName(id), procEnvName(id), options.since);
        return c.json({ ok: true, id, device: dev.name, ...remote }, 200);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return c.json(
          {
            ok: false,
            error: `${logEnvName(id)} is not set locally in ${config.envFile}, and remote workstation lookup failed: ${msg}`,
            fix: `ensure an online tailnet workstation has ${logEnvName(id)} set in its monitor/apps/api/.env, or pass ?device=<name>`,
          },
          502,
        );
      }
    }
    try {
      const options = parseTailParams(searchParams);
      const tail = await readLogTail(file, options);
      const needle = config.procs.get(id) ?? null;
      let proc: ProcStatus | { error: string; fix: string };
      if (!needle) {
        proc = {
          error: `${procEnvName(id)} is not set in ${config.envFile}, so ${id}'s RUNNING/STOPPED chip has no needle to scan for`,
          fix: `set ${procEnvName(id)} to the workflow's script name (e.g. run-title-batch.ps1), then restart the api`,
        };
      } else {
        try {
          proc = await readProcStatus(needle);
        } catch (err) {
          if (!(err instanceof ProcError)) throw err;
          proc = { error: err.message, fix: err.hint };
        }
      }
      return c.json({ ok: true, id, ...tail, proc }, 200);
    } catch (err) {
      if (!(err instanceof LogError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, toStatus(err.status));
    }
  });

  app.get('/api/proton/history', async (c) => {
    const dir = process.env[PROTON_LOGS_ENV]?.trim();
    if (!dir) {
      return c.json(
        {
          ok: false,
          error: `${PROTON_LOGS_ENV} is not set in ${config.envFile}, so there is no Proton VPN log folder to read`,
          fix: `set ${PROTON_LOGS_ENV} to %LOCALAPPDATA%\\Proton\\Proton VPN\\Logs (expanded), then restart the api`,
        },
        501,
      );
    }
    try {
      return c.json({ ok: true, ...(await readProtonHistory(dir)) }, 200);
    } catch (err) {
      if (!(err instanceof ProtonError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
    }
  });

  app.get('/api/vault/status', async (c) => {
    try {
      return c.json({ ok: true, ...(await readVault(c.req.query('fresh') === '1')) }, 200);
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
    }
  });

  app.post('/api/vault/unlock', async (c) => {
    const denied = rejectForeignOriginHono(c, config.allowedOrigins, 'trigger an unlock');
    if (denied) return denied;
    try {
      const parsed = await parseZodBody(c, vaultUnlockSchema, 'send optional JSON { agent?, model?, context? }');
      const identity = parsed.ok ? parsed.data : undefined;
      return c.json({ ok: true, ...(await requestUnlock(identity)) }, 202);
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, 501);
    }
  });

  app.post('/api/vault/sync', async (c) => {
    const denied = rejectForeignOriginHono(c, config.allowedOrigins, 'sync the vault');
    if (denied) return denied;
    try {
      return c.json(await syncVault(), 200);
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
    }
  });

  app.get('/api/patches', async (c) => {
    try {
      return c.json({ ok: true, ...(await readPatches(c.req.query('fresh') === '1')) }, 200);
    } catch (err) {
      if (!(err instanceof PatchError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
    }
  });

  app.get('/api/sessions', async (c) => {
    try {
      return c.json({ ok: true, ...(await readSessions()) }, 200);
    } catch (err) {
      if (!(err instanceof SessionsError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, toStatus(err.status));
    }
  });

  app.post('/api/sessions/resume', async (c) => {
    const denied = rejectForeignOriginHono(c, config.allowedOrigins, 'resume a free-pi session');
    if (denied) return denied;
    const body = await parseZodBody(
      c,
      sessionIdSchema,
      'send {"id":"<session id>"} -- the tab sends the id from the row it lists',
    );
    if (!body.ok) return body.response;
    try {
      return c.json({ ok: true, ...(await resumeSession(body.data.id)) }, 200);
    } catch (err) {
      if (!(err instanceof SessionsError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, toStatus(err.status));
    }
  });

  app.post('/api/sessions/start', async (c) => {
    const denied = rejectForeignOriginHono(c, config.allowedOrigins, 'start a free-pi session');
    if (denied) return denied;
    const body = await parseZodBody(c, sessionStartSchema, 'send optional JSON { cwd? }');
    try {
      return c.json({ ok: true, ...(await startSession(body.ok ? body.data.cwd : undefined)) }, 200);
    } catch (err) {
      if (!(err instanceof SessionsError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, toStatus(err.status));
    }
  });

  app.post('/api/sessions/delete', async (c) => {
    const denied = rejectForeignOriginHono(c, config.allowedOrigins, 'delete a free-pi session');
    if (denied) return denied;
    const body = await parseZodBody(
      c,
      sessionIdSchema,
      'send {"id":"<session id>"} -- the tab sends the id from the row it lists',
    );
    if (!body.ok) return body.response;
    try {
      return c.json({ ok: true, ...(await deleteSession(body.data.id)) }, 200);
    } catch (err) {
      if (!(err instanceof SessionsError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, toStatus(err.status));
    }
  });

  app.get('/api/github/:project', async (c) => {
    const wanted = decodeURIComponent(c.req.param('project')).replace(/\/+$/, '');
    const id = wanted.startsWith('github-') ? wanted : `github-${wanted}`;
    const def = sectionById(id);
    if (!def) {
      return c.json(
        {
          ok: false,
          error: `no github project called "${wanted}"`,
          fix: `add it to packages/contracts/src/manifest.ts as a child of the github tab (id "${id}")`,
        },
        404,
      );
    }
    try {
      return c.json({ ok: true, ...(await readGithubProject(loadGithubProjectConfig(id, def.label))) }, 200);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: message, fix: `check ${id}'s SECTION_* vars in apps/api/.env` }, 502);
    }
  });

  const dbUsage = (reader: (fresh: boolean) => Promise<object>) => async (c: Context) => {
    const fresh = new URL(c.req.url).searchParams.has('fresh');
    try {
      return c.json({ ok: true, ...(await reader(fresh)) }, 200);
    } catch (err) {
      if (!(err instanceof DatabasesError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
    }
  };

  app.get('/api/supabase/usage', dbUsage(readSupabase));
  app.get('/api/neon/usage', dbUsage(readNeon));

  const deployUsage = (reader: (fresh: boolean) => Promise<object>) => async (c: Context) => {
    const fresh = new URL(c.req.url).searchParams.has('fresh');
    try {
      return c.json({ ...(await reader(fresh)), ok: true }, 200);
    } catch (err) {
      if (!(err instanceof DeploymentsError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
    }
  };

  app.get('/api/vercel/usage', deployUsage(readVercel));
  app.get('/api/render/usage', deployUsage(readRender));

  app.get('/api/audio/transcripts', async (c) => {
    const root = process.env[AUDIO_ROOT_ENV]?.trim();
    if (!root) {
      return c.json(
        {
          ok: false,
          error: `${AUDIO_ROOT_ENV} is not set in ${config.envFile}, so there is no audio-results.json to read transcripts from`,
          fix: `set ${AUDIO_ROOT_ENV} to youtube.com/aistudio-title-batch (the folder holding audio-queue.json + audio-results.json), then restart the api`,
        },
        501,
      );
    }
    try {
      return c.json({ ok: true, ...(await readAudioHistory(root)) }, 200);
    } catch (err) {
      if (!(err instanceof AudioHistoryError)) throw err;
      return c.json({ ok: false, error: err.message, fix: err.hint }, toStatus(err.status));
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
