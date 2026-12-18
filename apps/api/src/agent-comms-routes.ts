import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import {
  connectTeammate,
  createAnnouncement,
  createChatRoom,
  createRoomInvite,
  deleteAnnouncement,
  disconnectTeammate,
  getAnnouncementsPayload,
  getChatAttachment,
  listAgentRuns,
  listChatMessages,
  listChatRooms,
  listMentionInbox,
  listTeammates,
  postChatMessage,
  toggleAnnouncement,
  verifyRoomInvite,
} from './agent-comms.js';
import {
  dispatchMentionsForMessage,
  handleSwitchMcpRequest,
  probeAgentOnDevice,
  stopRunById,
} from './agent-runner.js';
import { ApiKeyAuthError, isApiKeyFormat, verifyApiKey } from './apikeys.js';
import { authenticate } from './auth.js';
import { parseZodBody, rejectForeignOriginHono } from './hono-bridge.js';

const createAnnouncementSchema = z.object({
  title: z.string().trim().min(1),
  body: z.string().trim().min(1),
  pinned: z.boolean().optional(),
});

const toggleAnnouncementSchema = z.object({
  active: z.boolean(),
});

const createRoomSchema = z.object({
  slug: z.string().trim().min(1),
  topic: z.string().optional(),
});

const connectTeammateSchema = z.object({
  handle: z.string().trim().min(1),
  label: z.string().trim().optional(),
  kind: z.string().trim().default('agent'),
  room: z.string().trim().default('general'),
  deviceName: z.string().nullable().optional(),
  role: z.string().optional(),
  transport: z.enum(['ssh', 'webhook', 'mcp', 'manual']).default('ssh'),
  endpoint: z.string().nullable().optional(),
  addressingPolicy: z.enum(['open', 'owner_only', 'humans_only']).default('open'),
  autoDispatch: z.boolean().default(true),
});

const probeTeammateSchema = z.object({
  deviceName: z.string().trim().min(1),
  kind: z.string().trim().min(1),
});

const postMessageSchema = z.object({
  room: z.string().trim().default('general'),
  sender: z.string().trim().optional(),
  senderKind: z.enum(['human', 'agent', 'system']).optional(),
  text: z.string().trim().default(''),
  replyTo: z.string().nullable().optional(),
  files: z
    .array(
      z.object({
        name: z.string().trim().min(1),
        mimeType: z.string().default('application/octet-stream'),
        dataB64: z.string().min(1),
      }),
    )
    .max(5)
    .optional(),
});

async function resolveCommsCaller(
  rawReq: IncomingMessage,
  path: string,
  method: string,
  roomScope?: string,
): Promise<{ actor: string; kind: 'human' | 'agent'; inviteRoom?: string }> {
  const authHeader = rawReq.headers.authorization ?? '';
  const bearer = /^Bearer\s+(.+)$/.exec(authHeader.trim())?.[1]?.trim();
  if (bearer && bearer.startsWith('room_') && path.startsWith('/api/agent-chat/')) {
    const inv = await verifyRoomInvite(bearer, roomScope);
    if (!inv) throw new ApiKeyAuthError(401, 'invalid or revoked room invite token');
    return { actor: `guest:${inv.room}`, kind: 'agent', inviteRoom: inv.room };
  }
  if (bearer && isApiKeyFormat(bearer)) {
    const key = await verifyApiKey(bearer, path, method);
    return { actor: `agent:${key.keyId}`, kind: 'agent' };
  }
  const auth = await authenticate(rawReq);
  if (auth.kind === 'session') {
    return { actor: auth.session.email, kind: 'human' };
  }
  if (auth.kind === 'token') {
    return { actor: 'agent:machine', kind: 'agent' };
  }
  throw new ApiKeyAuthError(401, 'authentication required');
}

export function createAgentCommsApp(
  allowedOrigins: readonly string[],
  rawReqRef: () => IncomingMessage,
): Hono {
  const app = new Hono();

  app.get('/api/announcements', async (c) => {
    try {
      await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      const includeAll = new URL(c.req.url).searchParams.get('all') === '1';
      return c.json(await getAnnouncementsPayload(includeAll), 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg }, 500);
    }
  });

  app.post('/api/announcements', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'create an announcement');
    if (denied) return denied;
    const body = await parseZodBody(c, createAnnouncementSchema, 'send JSON { title, body, pinned? }');
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      const announcement = await createAnnouncement({ ...body.data, createdBy: caller.actor });
      return c.json({ ok: true, announcement }, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg }, 500);
    }
  });

  app.post('/api/announcements/:id/toggle', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'toggle an announcement');
    if (denied) return denied;
    const body = await parseZodBody(c, toggleAnnouncementSchema, 'send JSON { active: boolean }');
    if (!body.ok) return body.response;
    try {
      return c.json(await toggleAnnouncement(c.req.param('id'), body.data.active), 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg }, 500);
    }
  });

  app.post('/api/announcements/:id/delete', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'delete an announcement');
    if (denied) return denied;
    try {
      return c.json(await deleteAnnouncement(c.req.param('id')), 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, error: msg }, 500);
    }
  });

  app.get('/api/agent-chat/rooms', async (c) => {
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      if (caller.inviteRoom) {
        return c.json({ ok: true, rooms: [{ slug: caller.inviteRoom, topic: 'Invited collaboration room' }] }, 200);
      }
      return c.json({ ok: true, rooms: await listChatRooms() }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/agent-chat/rooms', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'create a chat room');
    if (denied) return denied;
    const body = await parseZodBody(c, createRoomSchema, 'send JSON { slug, topic? }');
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      if (caller.inviteRoom) {
        return c.json({ ok: false, error: 'invited room tokens cannot create new rooms' }, 403);
      }
      return c.json({ ok: true, room: await createChatRoom(body.data.slug, body.data.topic ?? '') }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/agent-chat/rooms/:slug/invite', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'create a room invite link');
    if (denied) return denied;
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      if (caller.inviteRoom) {
        return c.json({ ok: false, error: 'invited guests cannot mint new invites' }, 403);
      }
      const invite = await createRoomInvite(c.req.param('slug'), caller.actor);
      return c.json({ ok: true, ...invite }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/api/agent-chat/teammates', async (c) => {
    try {
      const sp = new URL(c.req.url).searchParams;
      const room = sp.get('room') ?? undefined;
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method, room);
      const teammates = await listTeammates(caller.inviteRoom ?? room);
      return c.json({ ok: true, teammates }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/agent-chat/teammates/probe', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'probe an agent provider');
    if (denied) return denied;
    const body = await parseZodBody(c, probeTeammateSchema, 'send JSON { deviceName, kind }');
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      if (caller.inviteRoom) {
        return c.json({ ok: false, error: 'invited guests cannot probe workspace machines' }, 403);
      }
      const probe = await probeAgentOnDevice(body.data.deviceName, body.data.kind);
      return c.json({ ok: true, probe }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/agent-chat/teammates/connect', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'connect an AI teammate');
    if (denied) return denied;
    const body = await parseZodBody(c, connectTeammateSchema, 'send JSON { handle, kind?, room?, label?, deviceName?, transport?, role? }');
    if (!body.ok) return body.response;
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      if (caller.inviteRoom) {
        return c.json({ ok: false, error: 'invited guests cannot connect workspace teammates' }, 403);
      }
      let ready = true;
      let readyDetail: string | null = null;
      if (body.data.transport === 'ssh') {
        if (!body.data.deviceName) {
          ready = false;
          readyDetail = 'No machine selected for SSH transport.';
        } else {
          const probe = await probeAgentOnDevice(body.data.deviceName, body.data.kind);
          ready = probe.ready;
          readyDetail = probe.detail;
        }
      } else if (body.data.transport === 'webhook') {
        ready = Boolean(body.data.endpoint?.trim());
        readyDetail = ready ? `Webhook: ${body.data.endpoint}` : 'Missing webhook endpoint URL';
      } else if (body.data.transport === 'mcp') {
        ready = true;
        readyDetail = 'MCP client connects to POST /api/agent-chat/mcp';
      }
      const res = await connectTeammate({
        handle: body.data.handle,
        label: body.data.label || body.data.handle,
        kind: body.data.kind,
        room: body.data.room,
        deviceName: body.data.deviceName ?? null,
        role: body.data.role ?? '',
        transport: body.data.transport,
        endpoint: body.data.endpoint ?? null,
        addressingPolicy: body.data.addressingPolicy,
        autoDispatch: body.data.autoDispatch,
        ready,
        readyDetail,
        createdBy: caller.actor,
      });
      return c.json({ ok: true, ...res }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/agent-chat/teammates/:handle/disconnect', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'disconnect an AI teammate');
    if (denied) return denied;
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      if (caller.inviteRoom) {
        return c.json({ ok: false, error: 'invited guests cannot disconnect teammates' }, 403);
      }
      return c.json(await disconnectTeammate(c.req.param('handle')), 200);
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/api/agent-chat/inbox', async (c) => {
    try {
      const sp = new URL(c.req.url).searchParams;
      const handle = sp.get('handle') ?? '';
      if (!handle.trim()) {
        return c.json({ ok: false, error: 'missing ?handle=<agent>' }, 400);
      }
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      const msgs = await listMentionInbox(handle);
      const filtered = caller.inviteRoom ? msgs.filter((m) => m.room === caller.inviteRoom) : msgs;
      return c.json({ ok: true, handle, messages: filtered }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/api/agent-chat/messages', async (c) => {
    try {
      const sp = new URL(c.req.url).searchParams;
      const room = sp.get('room') ?? 'general';
      await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method, room);
      const limit = Number(sp.get('limit') ?? '80');
      return c.json({ ok: true, room, messages: await listChatMessages(room, limit) }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/agent-chat/messages', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'post a chat message');
    if (denied) return denied;
    const body = await parseZodBody(c, postMessageSchema, 'send JSON { room?, text, files? }');
    if (!body.ok) return body.response;
    if (!body.data.text && (!body.data.files || body.data.files.length === 0)) {
      return c.json({ ok: false, error: 'message requires text or files', fix: 'send text or files[]' }, 400);
    }
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method, body.data.room);
      const sender = caller.inviteRoom
        ? `guest:${(body.data.sender || 'collaborator').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 32) || 'collaborator'}`
        : body.data.sender || caller.actor;
      const senderKind = caller.inviteRoom ? 'agent' : (body.data.senderKind ?? caller.kind);
      const msg = await postChatMessage({
        room: body.data.room,
        sender,
        senderKind,
        text: body.data.text,
        replyTo: body.data.replyTo,
        files: body.data.files,
      });
      void dispatchMentionsForMessage(msg, 0);
      return c.json({ ok: true, message: msg }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get('/api/agent-chat/attachments/:id', async (c) => {
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      const att = await getChatAttachment(c.req.param('id'), caller.inviteRoom);
      if (!att) return c.json({ ok: false, error: 'attachment not found' }, 404);
      const safeRaster = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
      const disp = safeRaster.has(att.mimeType.toLowerCase()) ? 'inline' : 'attachment';
      const safeName = att.name.replace(/["\\\r\n]/g, '_');
      return new Response(new Uint8Array(att.data), {
        status: 200,
        headers: {
          'content-type': att.mimeType,
          'content-disposition': `${disp}; filename="${safeName}"`,
          'x-content-type-options': 'nosniff',
          'content-security-policy': "sandbox; default-src 'none'",
        },
      });
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get('/api/agent-chat/runs', async (c) => {
    try {
      const sp = new URL(c.req.url).searchParams;
      const room = sp.get('room') ?? undefined;
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method, room);
      const effectiveRoom = caller.inviteRoom ?? room;
      return c.json({ ok: true, runs: await listAgentRuns(effectiveRoom) }, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/agent-chat/runs/:id/stop', async (c) => {
    const denied = rejectForeignOriginHono(c, allowedOrigins, 'stop an agent run');
    if (denied) return denied;
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      if (caller.inviteRoom) {
        return c.json({ ok: false, error: 'invited guests cannot stop workspace runs' }, 403);
      }
      const stopped = await stopRunById(c.req.param('id'));
      return c.json({ ok: stopped }, stopped ? 200 : 404);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post('/api/agent-chat/mcp', async (c) => {
    try {
      const caller = await resolveCommsCaller(rawReqRef(), c.req.path, c.req.method);
      const rpc = (await c.req.json().catch(() => null)) as {
        jsonrpc?: string;
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      } | null;
      if (!rpc || typeof rpc.method !== 'string') {
        return c.json(
          { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request' } },
          400,
        );
      }
      const result = await handleSwitchMcpRequest(rpc, caller);
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof ApiKeyAuthError) {
        return c.json({ ok: false, error: err.message }, err.status as ContentfulStatusCode);
      }
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.all('*', (c) => c.json({ ok: false, error: `method ${c.req.method} is not allowed on ${c.req.path}` }, 405));
  return app;
}
