import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { ApiKeyAuthError, isApiKeyFormat, verifyApiKey } from './apikeys.js';
import { authenticate } from './auth.js';
import { parseZodBody, rejectForeignOriginHono } from './hono-bridge.js';
import {
  approveVaultLease,
  brokerReadVaultItem,
  brokerWriteVaultItem,
  getVaultLeasesSnapshot,
  lockVaultWindowNow,
  normalizePatterns,
  openVaultWindow,
  requestOrAutoApproveLease,
  revokeVaultLease,
  VaultLeaseError,
} from './vault-leases.js';

const openWindowSchema = z.object({
  mode: z.enum(['read', 'read_write']),
  ttlMinutes: z.number().int().min(1).max(1440),
  autoApprove: z.boolean().default(true),
  targetDeviceId: z.string().nullable().optional(),
  targetDeviceName: z.string().nullable().optional(),
  allowedPatterns: z.union([z.array(z.string()), z.string()]).optional(),
});

const requestLeaseSchema = z.object({
  deviceId: z.string().trim().min(1).optional(),
  deviceName: z.string().trim().min(1).optional(),
  agentLabel: z.string().trim().optional(),
  mode: z.enum(['read', 'read_write']).default('read'),
  ttlMinutes: z.number().int().min(1).max(1440).optional(),
  allowedPatterns: z.union([z.array(z.string()), z.string()]).optional(),
});

const approveLeaseSchema = z.object({
  mode: z.enum(['read', 'read_write']).default('read'),
  ttlMinutes: z.number().int().min(1).max(1440).default(60),
});

const brokerReadSchema = z.object({
  query: z.string().trim().optional(),
  itemId: z.string().trim().optional(),
  deviceId: z.string().trim().optional(),
  deviceName: z.string().trim().optional(),
  agentLabel: z.string().trim().optional(),
});

const brokerWriteSchema = z.object({
  action: z.enum(['create', 'edit']),
  itemId: z.string().trim().optional(),
  item: z.record(z.string(), z.unknown()),
  deviceId: z.string().trim().optional(),
  deviceName: z.string().trim().optional(),
  agentLabel: z.string().trim().optional(),
});

interface CallerIdentity {
  deviceId: string;
  deviceName: string;
  actor: string;
  isShellOrToken: boolean;
}

async function resolveCaller(rawReq: IncomingMessage, path: string, method: string): Promise<CallerIdentity> {
  const authHeader = rawReq.headers.authorization ?? '';
  const bearer = /^Bearer\s+(.+)$/.exec(authHeader.trim())?.[1]?.trim();
  if (bearer && isApiKeyFormat(bearer)) {
    const key = await verifyApiKey(bearer, path, method);
    return {
      deviceId: key.keyId,
      deviceName: key.keyId,
      actor: `apikey:${key.keyId}`,
      isShellOrToken: false,
    };
  }
  const auth = await authenticate(rawReq);
  if (auth.kind === 'session') {
    return {
      deviceId: 'shell',
      deviceName: 'jarvis-shell',
      actor: auth.session.email,
      isShellOrToken: true,
    };
  }
  if (auth.kind === 'token') {
    return {
      deviceId: 'machine-token',
      deviceName: 'machine-token',
      actor: 'machine-token',
      isShellOrToken: true,
    };
  }
  throw new VaultLeaseError('authentication required', 'sign in to Jarvis or pass a valid device API key.', 401);
}

/** Build Hono + Zod router for Central Timed Vault Window, Leases, and Read/Write Broker. */
export function createVaultLeaseApp(
  allowedOrigins: readonly string[],
  rawReqRef: () => IncomingMessage,
): Hono {
  const app = new Hono();

  app.get('/api/vault/leases', async (c) => {
    try {
      return c.json(await getVaultLeasesSnapshot(), 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg, fix: 'check DATABASE_URL and Vault Postgres tables' }, 500);
    }
  });

  app.post('/api/vault/leases/window', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'configure the central vault window');
    if (denied) return denied;
    const body = await parseZodBody(
      c,
      openWindowSchema,
      'send JSON { mode: "read"|"read_write", ttlMinutes: 1..1440, autoApprove?, targetDeviceId?, allowedPatterns? }',
    );
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCaller(rawReqRef(), c.req.path, c.req.method);
      const win = await openVaultWindow({
        mode: body.data.mode,
        ttlMinutes: body.data.ttlMinutes,
        autoApprove: body.data.autoApprove,
        targetDeviceId: body.data.targetDeviceId ?? null,
        targetDeviceName: body.data.targetDeviceName ?? null,
        allowedPatterns: normalizePatterns(body.data.allowedPatterns),
        openedBy: caller.actor,
      });
      return c.json({ ok: true, window: win }, 200);
    } catch (err) {
      if (err instanceof VaultLeaseError) {
        return c.json({ ok: false, error: err.message, fix: err.hint }, err.status as ContentfulStatusCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg, fix: 'check DATABASE_URL' }, 500);
    }
  });

  app.post('/api/vault/leases/lock', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'lock the central vault');
    if (denied) return denied;
    try {
      const caller = await resolveCaller(rawReqRef(), c.req.path, c.req.method);
      return c.json(await lockVaultWindowNow(caller.actor), 200);
    } catch (err) {
      if (err instanceof VaultLeaseError) {
        return c.json({ ok: false, error: err.message, fix: err.hint }, err.status as ContentfulStatusCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg, fix: 'check DATABASE_URL' }, 500);
    }
  });

  app.post('/api/vault/leases/request', async (c) => {
    const body = await parseZodBody(
      c,
      requestLeaseSchema,
      'send JSON { mode?: "read"|"read_write", ttlMinutes?, deviceName?, agentLabel?, allowedPatterns? }',
    );
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCaller(rawReqRef(), c.req.path, c.req.method);
      const lease = await requestOrAutoApproveLease({
        deviceId: body.data.deviceId || caller.deviceId,
        deviceName: body.data.deviceName || caller.deviceName,
        agentLabel: body.data.agentLabel || caller.actor,
        requestedMode: body.data.mode,
        ttlMinutes: body.data.ttlMinutes,
        allowedPatterns: body.data.allowedPatterns ? normalizePatterns(body.data.allowedPatterns) : undefined,
      });
      return c.json({ ok: true, lease }, lease.status === 'active' ? 200 : 202);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message, fix: 'check your device API key' }, err.status as ContentfulStatusCode);
      }
      if (err instanceof VaultLeaseError) {
        return c.json({ ok: false, error: err.message, fix: err.hint }, err.status as ContentfulStatusCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg, fix: 'check authentication and DATABASE_URL' }, 500);
    }
  });

  app.post('/api/vault/leases/:id/approve', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'approve a vault lease');
    if (denied) return denied;
    const body = await parseZodBody(c, approveLeaseSchema, 'send JSON { mode: "read"|"read_write", ttlMinutes }');
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCaller(rawReqRef(), c.req.path, c.req.method);
      const lease = await approveVaultLease({
        leaseId: c.req.param('id'),
        mode: body.data.mode,
        ttlMinutes: body.data.ttlMinutes,
        approvedBy: caller.actor,
      });
      return c.json({ ok: true, lease }, 200);
    } catch (err) {
      if (err instanceof VaultLeaseError) {
        return c.json({ ok: false, error: err.message, fix: err.hint }, err.status as ContentfulStatusCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg, fix: 'check DATABASE_URL' }, 500);
    }
  });

  app.post('/api/vault/leases/:id/revoke', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'revoke a vault lease');
    if (denied) return denied;
    try {
      const caller = await resolveCaller(rawReqRef(), c.req.path, c.req.method);
      return c.json(await revokeVaultLease(c.req.param('id'), caller.actor), 200);
    } catch (err) {
      if (err instanceof VaultLeaseError) {
        return c.json({ ok: false, error: err.message, fix: err.hint }, err.status as ContentfulStatusCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg, fix: 'check DATABASE_URL' }, 500);
    }
  });

  app.post('/api/vault/broker/read', async (c) => {
    const body = await parseZodBody(c, brokerReadSchema, 'send JSON { query } or { itemId }');
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCaller(rawReqRef(), c.req.path, c.req.method);
      const res = await brokerReadVaultItem({
        deviceId: body.data.deviceId || caller.deviceId,
        deviceName: body.data.deviceName || caller.deviceName,
        actor: body.data.agentLabel || caller.actor,
        query: body.data.query,
        itemId: body.data.itemId,
      });
      return c.json(res, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message, fix: 'check your device API key' }, err.status as ContentfulStatusCode);
      }
      if (err instanceof VaultLeaseError) {
        return c.json({ ok: false, error: err.message, fix: err.hint }, err.status as ContentfulStatusCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg, fix: 'check vault lease status and online vault host' }, 502);
    }
  });

  app.post('/api/vault/broker/write', async (c) => {
    const body = await parseZodBody(c, brokerWriteSchema, 'send JSON { action: "create"|"edit", itemId?, item }');
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCaller(rawReqRef(), c.req.path, c.req.method);
      const res = await brokerWriteVaultItem({
        deviceId: body.data.deviceId || caller.deviceId,
        deviceName: body.data.deviceName || caller.deviceName,
        actor: body.data.agentLabel || caller.actor,
        action: body.data.action,
        itemId: body.data.itemId,
        item: body.data.item,
      });
      return c.json(res, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message, fix: 'check your device API key' }, err.status as ContentfulStatusCode);
      }
      if (err instanceof VaultLeaseError) {
        return c.json({ ok: false, error: err.message, fix: err.hint }, err.status as ContentfulStatusCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg, fix: 'check read_write lease status and online vault host' }, 502);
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
