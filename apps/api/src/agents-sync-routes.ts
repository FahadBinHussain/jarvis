import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { AgentsSyncError, loadAgentsSyncConfig, readAgentsSync, runAgentsSync } from './agents-sync.js';
import {
  installRemoteSkillFromSource,
  listOnlineWorkstations,
  readRemoteAgentsMdContent,
  readRemoteAgentsSync,
  readRemoteSkillContent,
  readRemoteSkillsOverview,
  runRemoteAgentsSync,
  writeAndSyncRemoteAgentsMd,
  writeAndSyncRemoteSkill,
} from './agents-sync-remote.js';
import type { DeviceRow } from './devices.js';
import { parseZodBody, rejectForeignOriginHono } from './hono-bridge.js';

const saveAgentsSchema = z.object({
  content: z.string(),
  includeMuse: z.boolean().optional(),
});

const saveSkillSchema = z.object({
  name: z.string().trim().min(1),
  content: z.string(),
});

const installSkillSchema = z.object({
  source: z.string().trim().min(1),
});

const runSyncSchema = z.object({
  includeMuse: z.boolean().optional(),
});

async function pickWorkstation(requestedDevice: string): Promise<{ devs: DeviceRow[]; target?: DeviceRow }> {
  const devs = await listOnlineWorkstations();
  const target = requestedDevice
    ? devs.find((d) => d.id === requestedDevice || d.name.toLowerCase() === requestedDevice.toLowerCase())
    : devs[0];
  return { devs, target };
}

function handleSyncError(c: Context, err: unknown, fallbackFix: string): Response {
  if (err instanceof AgentsSyncError) {
    return c.json({ ok: false, error: err.message, fix: err.hint }, 502);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return c.json({ ok: false, error: msg, fix: fallbackFix }, 502);
}

/** Build the Hono sub-app for all /api/agents-sync* routes with Zod validation. */
export function createAgentsSyncApp(allowedOrigins: readonly string[]): Hono {
  const app = new Hono();

  app.get('/api/agents-sync', async (c) => {
    const requestedDevice = c.req.query('device')?.trim() ?? '';
    try {
      if (!requestedDevice) {
        try {
          const report = await readAgentsSync(loadAgentsSyncConfig());
          return c.json(report, 200);
        } catch (localErr) {
          if (!(localErr instanceof AgentsSyncError)) throw localErr;
        }
      }
      const { devs, target } = await pickWorkstation(requestedDevice);
      if (!target) {
        return c.json(
          {
            ok: false,
            error: requestedDevice
              ? `workstation '${requestedDevice}' is offline or not found`
              : 'no online Tailnet workstation found for agents-sync',
            fix: 'turn on a Tailnet workstation with SSH running (or set SECTION_AGENTS_MD_SOURCE locally)',
          },
          502,
        );
      }
      const remote = await readRemoteAgentsSync(target);
      return c.json({ ...remote, workstations: devs.map((d) => d.name) }, 200);
    } catch (err) {
      return handleSyncError(c, err, 'check Tailnet SSH connectivity to an online workstation');
    }
  });

  app.get('/api/agents-sync/content', async (c) => {
    const requestedDevice = c.req.query('device')?.trim() ?? '';
    try {
      const { target } = await pickWorkstation(requestedDevice);
      if (!target) {
        return c.json(
          {
            ok: false,
            error: requestedDevice
              ? `workstation '${requestedDevice}' is offline or not found`
              : 'no online Tailnet workstation found',
            fix: 'turn on a Tailnet workstation with SSH running',
          },
          502,
        );
      }
      return c.json(await readRemoteAgentsMdContent(target), 200);
    } catch (err) {
      return handleSyncError(c, err, 'check Tailnet SSH connectivity to an online workstation');
    }
  });

  app.post('/api/agents-sync/save', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'save and sync AGENTS.md');
    if (denied) return denied;
    const body = await parseZodBody(c, saveAgentsSchema, 'send JSON { content, includeMuse? }');
    if (!body.ok) return body.response;
    try {
      const devs = await listOnlineWorkstations();
      if (devs.length === 0) {
        return c.json(
          {
            ok: false,
            error: 'no online Tailnet workstation found to save AGENTS.md',
            fix: 'turn on at least one Tailnet workstation with SSH running',
          },
          502,
        );
      }
      const result = await writeAndSyncRemoteAgentsMd(devs, body.data.content, Boolean(body.data.includeMuse));
      return c.json(result, result.ok ? 200 : 502);
    } catch (err) {
      return handleSyncError(c, err, 'check Tailnet SSH connectivity and disk permissions');
    }
  });

  app.get('/api/agents-sync/skills', async (c) => {
    const requestedDevice = c.req.query('device')?.trim() ?? '';
    try {
      const { devs, target } = await pickWorkstation(requestedDevice);
      if (!target) {
        return c.json(
          {
            ok: false,
            error: requestedDevice
              ? `workstation '${requestedDevice}' is offline or not found`
              : 'no online Tailnet workstation found',
            fix: 'turn on a Tailnet workstation with SSH running',
          },
          502,
        );
      }
      return c.json(await readRemoteSkillsOverview(target, devs.map((d) => d.name)), 200);
    } catch (err) {
      return handleSyncError(c, err, 'check Tailnet SSH connectivity to an online workstation');
    }
  });

  app.post('/api/agents-sync/skills/save', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'save and sync a skill');
    if (denied) return denied;
    const body = await parseZodBody(c, saveSkillSchema, 'send JSON { name, content }');
    if (!body.ok) return body.response;
    try {
      const devs = await listOnlineWorkstations();
      if (devs.length === 0) {
        return c.json(
          {
            ok: false,
            error: 'no online Tailnet workstation found to save skill',
            fix: 'turn on at least one Tailnet workstation with SSH running',
          },
          502,
        );
      }
      const result = await writeAndSyncRemoteSkill(devs, body.data.name, body.data.content);
      return c.json(result, result.ok ? 200 : 502);
    } catch (err) {
      return handleSyncError(c, err, 'check skill name and Tailnet SSH connectivity');
    }
  });

  app.post('/api/agents-sync/skills/install', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'install a skill');
    if (denied) return denied;
    const body = await parseZodBody(c, installSkillSchema, 'send JSON { source }');
    if (!body.ok) return body.response;
    try {
      const devs = await listOnlineWorkstations();
      if (devs.length === 0) {
        return c.json(
          {
            ok: false,
            error: 'no online Tailnet workstation found to install skill',
            fix: 'turn on at least one Tailnet workstation with SSH running',
          },
          502,
        );
      }
      const result = await installRemoteSkillFromSource(devs, body.data.source);
      return c.json(result, result.ok ? 200 : 502);
    } catch (err) {
      return handleSyncError(c, err, 'check skill source URL/repo and Tailnet SSH connectivity');
    }
  });

  app.get('/api/agents-sync/skills/:name', async (c) => {
    const skillName = decodeURIComponent(c.req.param('name'));
    const requestedDevice = c.req.query('device')?.trim() ?? '';
    try {
      const { target } = await pickWorkstation(requestedDevice);
      if (!target) {
        return c.json(
          {
            ok: false,
            error: requestedDevice
              ? `workstation '${requestedDevice}' is offline or not found`
              : 'no online Tailnet workstation found',
            fix: 'turn on a Tailnet workstation with SSH running',
          },
          502,
        );
      }
      return c.json(await readRemoteSkillContent(target, skillName), 200);
    } catch (err) {
      return handleSyncError(c, err, 'check skill name and Tailnet SSH connectivity');
    }
  });

  app.post('/api/agents-sync/run', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'run the agents.md sync');
    if (denied) return denied;
    const body = await parseZodBody(c, runSyncSchema, 'send JSON { includeMuse? }');
    if (!body.ok) return body.response;
    const includeMuse = Boolean(body.data.includeMuse);
    try {
      try {
        const run = await runAgentsSync(loadAgentsSyncConfig(), { includeMuse });
        return c.json(run, run.ok ? 200 : 502);
      } catch (localErr) {
        if (!(localErr instanceof AgentsSyncError)) throw localErr;
      }
      const devs = await listOnlineWorkstations();
      if (devs.length === 0) {
        return c.json(
          {
            ok: false,
            error: 'no online Tailnet workstation found to run agents-sync',
            fix: 'turn on at least one Tailnet workstation with SSH running',
          },
          502,
        );
      }
      const run = await runRemoteAgentsSync(devs, includeMuse);
      return c.json(run, run.ok ? 200 : 502);
    } catch (err) {
      return handleSyncError(c, err, 'check Tailnet SSH connectivity to an online workstation');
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
