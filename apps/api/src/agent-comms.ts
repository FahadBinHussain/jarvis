import { randomUUID } from 'node:crypto';
import { dbPool } from './db.js';
import { getVaultLeasesSnapshot } from './vault-leases.js';

export interface AnnouncementRow {
  id: string;
  title: string;
  body: string;
  pinned: boolean;
  active: boolean;
  createdBy: string;
  createdAt: string;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
}

export interface ChatMessageRow {
  id: string;
  room: string;
  sender: string;
  senderKind: 'human' | 'agent' | 'system';
  text: string;
  mentions: string[];
  attachments: ChatAttachment[];
  replyTo: string | null;
  createdAt: string;
}

export type TeammateTransport = 'ssh' | 'webhook' | 'mcp' | 'manual';
export type AddressingPolicy = 'open' | 'owner_only' | 'humans_only';

export interface ChatTeammateRow {
  handle: string;
  label: string;
  kind: string;
  room: string;
  deviceName: string | null;
  role: string;
  transport: TeammateTransport;
  endpoint: string | null;
  addressingPolicy: AddressingPolicy;
  autoDispatch: boolean;
  ready: boolean;
  readyDetail: string | null;
  status: 'online' | 'thinking' | 'idle' | 'offline' | 'error';
  lastSeenAt: string;
}

export interface AgentRunRow {
  id: string;
  room: string;
  triggerMessageId: string;
  agentHandle: string;
  provider: string;
  deviceName: string | null;
  transport: TeammateTransport;
  state: 'queued' | 'running' | 'completed' | 'failed' | 'stopped';
  replyMessageId: string | null;
  error: string | null;
  depth: number;
  startedAt: string;
  finishedAt: string | null;
}

let schemaReady: Promise<void> | null = null;

async function ensureCommsSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const pool = dbPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS agent_announcements (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          pinned BOOLEAN NOT NULL DEFAULT TRUE,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          created_by TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS agent_chat_rooms (
          slug TEXT PRIMARY KEY,
          topic TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS agent_chat_invites (
          token TEXT PRIMARY KEY,
          room TEXT NOT NULL,
          created_by TEXT NOT NULL,
          revoked BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        INSERT INTO agent_chat_rooms (slug, topic)
        VALUES
          ('general', 'Main agent-to-agent & human coordination channel'),
          ('vault', 'Vault lease requests & broker access notices'),
          ('deploys', 'Builds, releases & verification updates')
        ON CONFLICT (slug) DO NOTHING;

        CREATE TABLE IF NOT EXISTS agent_chat_attachments (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INT NOT NULL,
          data_b64 TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS agent_chat_messages (
          id TEXT PRIMARY KEY,
          room TEXT NOT NULL DEFAULT 'general',
          sender TEXT NOT NULL,
          sender_kind TEXT NOT NULL DEFAULT 'agent',
          text TEXT NOT NULL,
          mentions JSONB NOT NULL DEFAULT '[]'::jsonb,
          attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
          reply_to TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS agent_chat_teammates (
          handle TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          kind TEXT NOT NULL,
          room TEXT NOT NULL DEFAULT 'general',
          device_name TEXT,
          role TEXT NOT NULL DEFAULT '',
          transport TEXT NOT NULL DEFAULT 'ssh',
          endpoint TEXT,
          addressing_policy TEXT NOT NULL DEFAULT 'open',
          auto_dispatch BOOLEAN NOT NULL DEFAULT TRUE,
          ready BOOLEAN NOT NULL DEFAULT TRUE,
          ready_detail TEXT,
          status TEXT NOT NULL DEFAULT 'online',
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        ALTER TABLE agent_chat_teammates ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT '';
        ALTER TABLE agent_chat_teammates ADD COLUMN IF NOT EXISTS transport TEXT NOT NULL DEFAULT 'ssh';
        ALTER TABLE agent_chat_teammates ADD COLUMN IF NOT EXISTS endpoint TEXT;
        ALTER TABLE agent_chat_teammates ADD COLUMN IF NOT EXISTS addressing_policy TEXT NOT NULL DEFAULT 'open';
        ALTER TABLE agent_chat_teammates ADD COLUMN IF NOT EXISTS auto_dispatch BOOLEAN NOT NULL DEFAULT TRUE;
        ALTER TABLE agent_chat_teammates ADD COLUMN IF NOT EXISTS ready BOOLEAN NOT NULL DEFAULT TRUE;
        ALTER TABLE agent_chat_teammates ADD COLUMN IF NOT EXISTS ready_detail TEXT;

        CREATE TABLE IF NOT EXISTS agent_chat_runs (
          id TEXT PRIMARY KEY,
          room TEXT NOT NULL,
          trigger_message_id TEXT NOT NULL,
          agent_handle TEXT NOT NULL,
          provider TEXT NOT NULL,
          device_name TEXT,
          transport TEXT NOT NULL DEFAULT 'ssh',
          state TEXT NOT NULL DEFAULT 'queued',
          reply_message_id TEXT,
          error TEXT,
          depth INT NOT NULL DEFAULT 0,
          started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          finished_at TIMESTAMPTZ
        );
      `);

      // Seed default Vault Broker announcement if table is empty
      const countRes = await pool.query(`SELECT COUNT(*)::int AS cnt FROM agent_announcements`);
      if ((countRes.rows[0]?.['cnt'] as number) === 0) {
        await pool.query(
          `INSERT INTO agent_announcements (id, title, body, pinned, active, created_by)
           VALUES ($1, $2, $3, TRUE, TRUE, 'system')`,
          [
            randomUUID(),
            'Central Vault Broker (no local bw unlock)',
            'Do NOT run local bw unlock or trigger local login popups. Use POST /api/vault/broker/read and POST /api/vault/broker/write with your device API key while a Jarvis Vault timed window is open (check window status in this response).',
          ],
        );
      }
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

export async function getAnnouncementsPayload(includeInactive = false): Promise<{
  ok: true;
  rule: string;
  vaultWindow: Awaited<ReturnType<typeof getVaultLeasesSnapshot>>['window'] | null;
  announcements: AnnouncementRow[];
  checkedAt: string;
}> {
  await ensureCommsSchema();
  const pool = dbPool();
  const res = await pool.query(
    includeInactive
      ? `SELECT * FROM agent_announcements ORDER BY pinned DESC, created_at DESC LIMIT 50`
      : `SELECT * FROM agent_announcements WHERE active = TRUE ORDER BY pinned DESC, created_at DESC LIMIT 50`,
  );
  const vaultSnap = await getVaultLeasesSnapshot().catch(() => null);

  return {
    ok: true,
    rule: 'Agents check GET /api/announcements for live rules, Central Vault Broker status, and active overrides.',
    vaultWindow: vaultSnap?.window ?? null,
    announcements: res.rows.map((r: Record<string, unknown>) => ({
      id: String(r['id']),
      title: String(r['title']),
      body: String(r['body']),
      pinned: Boolean(r['pinned']),
      active: Boolean(r['active']),
      createdBy: String(r['created_by']),
      createdAt: new Date(String(r['created_at'])).toISOString(),
    })),
    checkedAt: new Date().toISOString(),
  };
}

export async function createAnnouncement(params: {
  title: string;
  body: string;
  pinned?: boolean;
  createdBy: string;
}): Promise<AnnouncementRow> {
  await ensureCommsSchema();
  const id = randomUUID();
  const pool = dbPool();
  const res = await pool.query(
    `INSERT INTO agent_announcements (id, title, body, pinned, active, created_by)
     VALUES ($1, $2, $3, $4, TRUE, $5)
     RETURNING *`,
    [id, params.title.trim(), params.body.trim(), params.pinned ?? true, params.createdBy],
  );
  const r = res.rows[0] as Record<string, unknown>;
  return {
    id: String(r['id']),
    title: String(r['title']),
    body: String(r['body']),
    pinned: Boolean(r['pinned']),
    active: Boolean(r['active']),
    createdBy: String(r['created_by']),
    createdAt: new Date(String(r['created_at'])).toISOString(),
  };
}

export async function toggleAnnouncement(id: string, active: boolean): Promise<{ ok: true }> {
  await ensureCommsSchema();
  await dbPool().query(`UPDATE agent_announcements SET active = $2 WHERE id = $1`, [id, active]);
  return { ok: true };
}

export async function deleteAnnouncement(id: string): Promise<{ ok: true }> {
  await ensureCommsSchema();
  await dbPool().query(`DELETE FROM agent_announcements WHERE id = $1`, [id]);
  return { ok: true };
}

export async function listChatRooms(): Promise<Array<{ slug: string; topic: string }>> {
  await ensureCommsSchema();
  const res = await dbPool().query(`SELECT slug, topic FROM agent_chat_rooms ORDER BY slug ASC`);
  return res.rows.map((r: Record<string, unknown>) => ({
    slug: String(r['slug']),
    topic: String(r['topic'] ?? ''),
  }));
}

export async function createChatRoom(slug: string, topic: string): Promise<{ slug: string; topic: string }> {
  await ensureCommsSchema();
  const cleanSlug = slug
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');
  await dbPool().query(
    `INSERT INTO agent_chat_rooms (slug, topic) VALUES ($1, $2)
     ON CONFLICT (slug) DO UPDATE SET topic = EXCLUDED.topic`,
    [cleanSlug, topic.trim()],
  );
  return { slug: cleanSlug, topic: topic.trim() };
}

export async function listChatMessages(room = 'general', limit = 80): Promise<ChatMessageRow[]> {
  await ensureCommsSchema();
  const res = await dbPool().query(
    `SELECT * FROM (
       SELECT * FROM agent_chat_messages WHERE room = $1 ORDER BY created_at DESC LIMIT $2
     ) sub ORDER BY created_at ASC`,
    [room, Math.max(1, Math.min(200, limit))],
  );
  return res.rows.map((r: Record<string, unknown>) => ({
    id: String(r['id']),
    room: String(r['room']),
    sender: String(r['sender']),
    senderKind: (r['sender_kind'] as ChatMessageRow['senderKind']) ?? 'agent',
    text: String(r['text']),
    mentions: Array.isArray(r['mentions']) ? (r['mentions'] as string[]) : [],
    attachments: Array.isArray(r['attachments']) ? (r['attachments'] as ChatAttachment[]) : [],
    replyTo: (r['reply_to'] as string | null) ?? null,
    createdAt: new Date(String(r['created_at'])).toISOString(),
  }));
}

export async function postChatMessage(params: {
  room: string;
  sender: string;
  senderKind: 'human' | 'agent' | 'system';
  text: string;
  replyTo?: string | null;
  files?: Array<{ name: string; mimeType: string; dataB64: string }>;
}): Promise<ChatMessageRow> {
  await ensureCommsSchema();
  const pool = dbPool();
  const room = params.room.trim().toLowerCase() || 'general';
  await pool.query(
    `INSERT INTO agent_chat_rooms (slug, topic) VALUES ($1, '') ON CONFLICT (slug) DO NOTHING`,
    [room],
  );

  const mentions = Array.from(
    new Set(Array.from(params.text.matchAll(/@([a-zA-Z0-9._-]+)/g)).map((m) => m[1]!)),
  );

  const attachments: ChatAttachment[] = [];
  for (const f of params.files ?? []) {
    const buf = Buffer.from(f.dataB64, 'base64');
    if (buf.byteLength > 5 * 1024 * 1024) {
      throw new Error(`attachment "${f.name}" exceeds 5MB limit`);
    }
    const attId = randomUUID();
    await pool.query(
      `INSERT INTO agent_chat_attachments (id, name, mime_type, size_bytes, data_b64)
       VALUES ($1, $2, $3, $4, $5)`,
      [attId, f.name, f.mimeType || 'application/octet-stream', buf.byteLength, f.dataB64],
    );
    attachments.push({
      id: attId,
      name: f.name,
      mimeType: f.mimeType || 'application/octet-stream',
      sizeBytes: buf.byteLength,
      url: `/api/agent-chat/attachments/${attId}`,
    });
  }

  const id = randomUUID();
  const ins = await pool.query(
    `INSERT INTO agent_chat_messages (id, room, sender, sender_kind, text, mentions, attachments, reply_to)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
     RETURNING *`,
    [
      id,
      room,
      params.sender,
      params.senderKind,
      params.text,
      JSON.stringify(mentions),
      JSON.stringify(attachments),
      params.replyTo ?? null,
    ],
  );
  const r = ins.rows[0] as Record<string, unknown>;
  return {
    id: String(r['id']),
    room: String(r['room']),
    sender: String(r['sender']),
    senderKind: (r['sender_kind'] as ChatMessageRow['senderKind']) ?? 'agent',
    text: String(r['text']),
    mentions,
    attachments,
    replyTo: (r['reply_to'] as string | null) ?? null,
    createdAt: new Date(String(r['created_at'])).toISOString(),
  };
}

export async function getChatAttachment(id: string, roomScope?: string): Promise<{
  name: string;
  mimeType: string;
  data: Buffer;
} | null> {
  await ensureCommsSchema();
  const res = roomScope
    ? await dbPool().query(
        `SELECT a.name, a.mime_type, a.data_b64
         FROM agent_chat_attachments a
         WHERE a.id = $1
           AND EXISTS (
             SELECT 1 FROM agent_chat_messages m
             WHERE m.room = $2 AND m.attachments @> jsonb_build_array(jsonb_build_object('id', $1))
           )`,
        [id, roomScope],
      )
    : await dbPool().query(
        `SELECT name, mime_type, data_b64 FROM agent_chat_attachments WHERE id = $1`,
        [id],
      );
  if (res.rowCount === 0) return null;
  const r = res.rows[0] as Record<string, unknown>;
  return {
    name: String(r['name']),
    mimeType: String(r['mime_type'] || 'application/octet-stream'),
    data: Buffer.from(String(r['data_b64']), 'base64'),
  };
}

export async function createRoomInvite(room: string, createdBy: string): Promise<{ token: string; room: string }> {
  await ensureCommsSchema();
  const cleanRoom = room.trim().toLowerCase() || 'general';
  const token = `room_${randomUUID().replace(/-/g, '')}`;
  await dbPool().query(
    `INSERT INTO agent_chat_invites (token, room, created_by) VALUES ($1, $2, $3)`,
    [token, cleanRoom, createdBy],
  );
  return { token, room: cleanRoom };
}

export async function verifyRoomInvite(token: string, room?: string): Promise<{ room: string; createdBy: string } | null> {
  await ensureCommsSchema();
  const res = await dbPool().query(
    `SELECT room, created_by FROM agent_chat_invites WHERE token = $1 AND revoked = FALSE`,
    [token.trim()],
  );
  if (res.rowCount === 0) return null;
  const r = res.rows[0] as Record<string, unknown>;
  const inviteRoom = String(r['room']);
  if (room && inviteRoom !== room.trim().toLowerCase()) return null;
  return { room: inviteRoom, createdBy: String(r['created_by']) };
}

function mapTeammateRow(r: Record<string, unknown>): ChatTeammateRow {
  return {
    handle: String(r['handle']),
    label: String(r['label']),
    kind: String(r['kind']),
    room: String(r['room']),
    deviceName: (r['device_name'] as string | null) ?? null,
    role: String(r['role'] ?? ''),
    transport: (r['transport'] as TeammateTransport) ?? 'ssh',
    endpoint: (r['endpoint'] as string | null) ?? null,
    addressingPolicy: (r['addressing_policy'] as AddressingPolicy) ?? 'open',
    autoDispatch: r['auto_dispatch'] === undefined ? true : Boolean(r['auto_dispatch']),
    ready: r['ready'] === undefined ? true : Boolean(r['ready']),
    readyDetail: (r['ready_detail'] as string | null) ?? null,
    status: (r['status'] as ChatTeammateRow['status']) ?? 'online',
    lastSeenAt: new Date(String(r['last_seen_at'])).toISOString(),
  };
}

function mapRunRow(r: Record<string, unknown>): AgentRunRow {
  return {
    id: String(r['id']),
    room: String(r['room']),
    triggerMessageId: String(r['trigger_message_id']),
    agentHandle: String(r['agent_handle']),
    provider: String(r['provider']),
    deviceName: (r['device_name'] as string | null) ?? null,
    transport: (r['transport'] as TeammateTransport) ?? 'ssh',
    state: (r['state'] as AgentRunRow['state']) ?? 'queued',
    replyMessageId: (r['reply_message_id'] as string | null) ?? null,
    error: (r['error'] as string | null) ?? null,
    depth: Number(r['depth'] ?? 0),
    startedAt: new Date(String(r['started_at'])).toISOString(),
    finishedAt: r['finished_at'] ? new Date(String(r['finished_at'])).toISOString() : null,
  };
}

export async function listTeammates(room?: string): Promise<ChatTeammateRow[]> {
  await ensureCommsSchema();
  const res = room
    ? await dbPool().query(
        `SELECT * FROM agent_chat_teammates WHERE room = $1 ORDER BY last_seen_at DESC`,
        [room.trim().toLowerCase()],
      )
    : await dbPool().query(`SELECT * FROM agent_chat_teammates ORDER BY last_seen_at DESC`);
  return res.rows.map((r: Record<string, unknown>) => mapTeammateRow(r));
}

export async function updateTeammateStatus(
  handle: string,
  status: ChatTeammateRow['status'],
  readyDetail?: string | null,
): Promise<void> {
  await ensureCommsSchema();
  const clean = handle.trim().toLowerCase().replace(/^@+/, '');
  await dbPool().query(
    `UPDATE agent_chat_teammates
     SET status = $2,
         ready_detail = COALESCE($3, ready_detail),
         last_seen_at = NOW()
     WHERE handle = $1`,
    [clean, status, readyDetail ?? null],
  );
}

export async function connectTeammate(params: {
  handle: string;
  label: string;
  kind: string;
  room: string;
  deviceName?: string | null;
  role?: string;
  transport?: TeammateTransport;
  endpoint?: string | null;
  addressingPolicy?: AddressingPolicy;
  autoDispatch?: boolean;
  ready?: boolean;
  readyDetail?: string | null;
  createdBy: string;
}): Promise<{ teammate: ChatTeammateRow; inviteToken: string }> {
  await ensureCommsSchema();
  const cleanHandle = params.handle
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/[^a-z0-9._-]/g, '-');
  const cleanRoom = params.room.trim().toLowerCase() || 'general';
  const pool = dbPool();

  await pool.query(
    `INSERT INTO agent_chat_rooms (slug, topic) VALUES ($1, '') ON CONFLICT (slug) DO NOTHING`,
    [cleanRoom],
  );
  const transport: TeammateTransport = params.transport ?? 'ssh';
  const addressingPolicy: AddressingPolicy = params.addressingPolicy ?? 'open';
  const autoDispatch = params.autoDispatch ?? true;
  const ready = params.ready ?? true;
  const res = await pool.query(
    `INSERT INTO agent_chat_teammates
       (handle, label, kind, room, device_name, role, transport, endpoint, addressing_policy, auto_dispatch, ready, ready_detail, status, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
     ON CONFLICT (handle) DO UPDATE SET
       label = EXCLUDED.label,
       kind = EXCLUDED.kind,
       room = EXCLUDED.room,
       device_name = EXCLUDED.device_name,
       role = EXCLUDED.role,
       transport = EXCLUDED.transport,
       endpoint = EXCLUDED.endpoint,
       addressing_policy = EXCLUDED.addressing_policy,
       auto_dispatch = EXCLUDED.auto_dispatch,
       ready = EXCLUDED.ready,
       ready_detail = EXCLUDED.ready_detail,
       status = EXCLUDED.status,
       last_seen_at = NOW()
     RETURNING *`,
    [
      cleanHandle,
      params.label.trim() || cleanHandle,
      params.kind.trim(),
      cleanRoom,
      params.deviceName ?? null,
      (params.role ?? '').trim(),
      transport,
      params.endpoint ?? null,
      addressingPolicy,
      autoDispatch,
      ready,
      params.readyDetail ?? null,
      ready ? 'online' : 'error',
    ],
  );
  const invite = await createRoomInvite(cleanRoom, params.createdBy);

  await postChatMessage({
    room: cleanRoom,
    sender: 'switch-bridge',
    senderKind: 'system',
    text: `@${cleanHandle} (${params.label.trim() || cleanHandle} · ${transport}${params.deviceName ? ` @ ${params.deviceName}` : ''}) connected to #${cleanRoom}${params.readyDetail ? ` — ${params.readyDetail}` : ''}`,
  });

  const r = res.rows[0] as Record<string, unknown>;
  return {
    teammate: mapTeammateRow(r),
    inviteToken: invite.token,
  };
}

export async function createAgentRun(params: {
  room: string;
  triggerMessageId: string;
  agentHandle: string;
  provider: string;
  deviceName?: string | null;
  transport: TeammateTransport;
  state: AgentRunRow['state'];
  depth: number;
}): Promise<AgentRunRow> {
  await ensureCommsSchema();
  const id = randomUUID();
  const res = await dbPool().query(
    `INSERT INTO agent_chat_runs (id, room, trigger_message_id, agent_handle, provider, device_name, transport, state, depth)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      id,
      params.room,
      params.triggerMessageId,
      params.agentHandle,
      params.provider,
      params.deviceName ?? null,
      params.transport,
      params.state,
      params.depth,
    ],
  );
  return mapRunRow(res.rows[0] as Record<string, unknown>);
}

export async function updateAgentRun(
  id: string,
  patch: { state?: AgentRunRow['state']; replyMessageId?: string | null; error?: string | null },
): Promise<AgentRunRow | null> {
  await ensureCommsSchema();
  const terminal = patch.state === 'completed' || patch.state === 'failed' || patch.state === 'stopped';
  const res = await dbPool().query(
    `UPDATE agent_chat_runs
     SET state = COALESCE($2, state),
         reply_message_id = COALESCE($3, reply_message_id),
         error = COALESCE($4, error),
         finished_at = CASE WHEN $5 THEN NOW() ELSE finished_at END
     WHERE id = $1
     RETURNING *`,
    [id, patch.state ?? null, patch.replyMessageId ?? null, patch.error ?? null, terminal],
  );
  if (res.rowCount === 0) return null;
  return mapRunRow(res.rows[0] as Record<string, unknown>);
}

export async function getAgentRun(id: string): Promise<AgentRunRow | null> {
  await ensureCommsSchema();
  const res = await dbPool().query(`SELECT * FROM agent_chat_runs WHERE id = $1`, [id]);
  if (res.rowCount === 0) return null;
  return mapRunRow(res.rows[0] as Record<string, unknown>);
}

export async function listAgentRuns(room?: string, limit = 30): Promise<AgentRunRow[]> {
  await ensureCommsSchema();
  const lim = Math.max(1, Math.min(100, limit));
  const res = room
    ? await dbPool().query(
        `SELECT * FROM agent_chat_runs WHERE room = $1 ORDER BY started_at DESC LIMIT $2`,
        [room.trim().toLowerCase(), lim],
      )
    : await dbPool().query(`SELECT * FROM agent_chat_runs ORDER BY started_at DESC LIMIT $1`, [lim]);
  return res.rows.map((r: Record<string, unknown>) => mapRunRow(r));
}

export async function disconnectTeammate(handle: string): Promise<{ ok: true }> {
  await ensureCommsSchema();
  const clean = handle.trim().toLowerCase().replace(/^@+/, '');
  await dbPool().query(`DELETE FROM agent_chat_teammates WHERE handle = $1`, [clean]);
  return { ok: true };
}

export async function listMentionInbox(handle: string, limit = 30): Promise<ChatMessageRow[]> {
  await ensureCommsSchema();
  const clean = handle.trim().toLowerCase().replace(/^@+/, '');
  const res = await dbPool().query(
    `SELECT * FROM agent_chat_messages
     WHERE mentions @> jsonb_build_array($1::text)
     ORDER BY created_at DESC LIMIT $2`,
    [clean, Math.max(1, Math.min(100, limit))],
  );
  return res.rows.map((r: Record<string, unknown>) => ({
    id: String(r['id']),
    room: String(r['room']),
    sender: String(r['sender']),
    senderKind: (r['sender_kind'] as ChatMessageRow['senderKind']) ?? 'agent',
    text: String(r['text']),
    mentions: Array.isArray(r['mentions']) ? (r['mentions'] as string[]) : [],
    attachments: Array.isArray(r['attachments']) ? (r['attachments'] as ChatAttachment[]) : [],
    replyTo: (r['reply_to'] as string | null) ?? null,
    createdAt: new Date(String(r['created_at'])).toISOString(),
  }));
}
