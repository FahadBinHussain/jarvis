import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { dbPool } from './db.js';
import { runPowerShell, type SshTarget } from './device-ssh.js';
import { listDevices, type DeviceRow } from './devices.js';

export type VaultAccessMode = 'read' | 'read_write';
export type VaultLeaseStatus = 'pending' | 'active' | 'revoked' | 'expired';

export interface VaultWindowState {
  active: boolean;
  mode: VaultAccessMode;
  autoApprove: boolean;
  targetDeviceId: string | null;
  targetDeviceName: string | null;
  allowedPatterns: string[];
  openedBy: string | null;
  openedAt: string | null;
  expiresAt: string | null;
}

export interface VaultLeaseRow {
  id: string;
  deviceId: string;
  deviceName: string;
  agentLabel: string;
  mode: VaultAccessMode;
  status: VaultLeaseStatus;
  allowedPatterns: string[];
  requestedAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  autoApproved: boolean;
}

export interface VaultAuditRow {
  id: string;
  at: string;
  actor: string;
  deviceName: string;
  action: string;
  mode: string | null;
  itemRef: string | null;
  outcome: 'ok' | 'denied' | 'error';
  detail: string;
}

export interface VaultLeasesSnapshot {
  ok: true;
  window: VaultWindowState;
  leases: VaultLeaseRow[];
  audit: VaultAuditRow[];
  checkedAt: string;
}

export class VaultLeaseError extends Error {
  constructor(
    message: string,
    readonly hint: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'VaultLeaseError';
  }
}

let schemaReady: Promise<void> | null = null;

async function ensureSchema(): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      const pool = dbPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS vault_central_window (
          id INT PRIMARY KEY DEFAULT 1,
          active BOOLEAN NOT NULL DEFAULT FALSE,
          mode TEXT NOT NULL DEFAULT 'read',
          auto_approve BOOLEAN NOT NULL DEFAULT FALSE,
          target_device_id TEXT,
          target_device_name TEXT,
          allowed_patterns JSONB NOT NULL DEFAULT '["*"]'::jsonb,
          opened_by TEXT,
          opened_at TIMESTAMPTZ,
          expires_at TIMESTAMPTZ
        );
        INSERT INTO vault_central_window (id, active, mode, auto_approve)
        VALUES (1, FALSE, 'read', FALSE)
        ON CONFLICT (id) DO NOTHING;

        CREATE TABLE IF NOT EXISTS vault_leases (
          id TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          device_name TEXT NOT NULL,
          agent_label TEXT NOT NULL DEFAULT '',
          mode TEXT NOT NULL DEFAULT 'read',
          status TEXT NOT NULL DEFAULT 'pending',
          allowed_patterns JSONB NOT NULL DEFAULT '["*"]'::jsonb,
          requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          approved_at TIMESTAMPTZ,
          approved_by TEXT,
          expires_at TIMESTAMPTZ,
          revoked_at TIMESTAMPTZ,
          auto_approved BOOLEAN NOT NULL DEFAULT FALSE
        );

        CREATE TABLE IF NOT EXISTS vault_lease_audit (
          id TEXT PRIMARY KEY,
          at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          actor TEXT NOT NULL,
          device_name TEXT NOT NULL,
          action TEXT NOT NULL,
          mode TEXT,
          item_ref TEXT,
          outcome TEXT NOT NULL,
          detail TEXT NOT NULL
        );
      `);
    })().catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

export function normalizePatterns(raw?: readonly string[] | string | null): string[] {
  if (!raw) return ['*'];
  const list = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(',')
        .map((s) => s.trim());
  const cleaned = list.map((s) => s.trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : ['*'];
}

export function patternMatchesItem(patterns: readonly string[], itemNameOrId: string): boolean {
  if (patterns.includes('*')) return true;
  const target = itemNameOrId.toLowerCase();
  return patterns.some((p) => {
    const escaped = p.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(target) || target.includes(p.toLowerCase().replace(/\*/g, ''));
  });
}

async function expireStaleWindowAndLeases(): Promise<void> {
  const pool = dbPool();
  await pool.query(`
    UPDATE vault_central_window
    SET active = FALSE, auto_approve = FALSE
    WHERE id = 1 AND active = TRUE AND expires_at IS NOT NULL AND expires_at <= NOW();

    UPDATE vault_leases
    SET status = 'expired'
    WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= NOW();
  `);
}

async function recordAudit(entry: Omit<VaultAuditRow, 'id' | 'at'>): Promise<void> {
  const pool = dbPool();
  await pool.query(
    `INSERT INTO vault_lease_audit (id, actor, device_name, action, mode, item_ref, outcome, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      randomUUID(),
      entry.actor,
      entry.deviceName,
      entry.action,
      entry.mode,
      entry.itemRef,
      entry.outcome,
      entry.detail.slice(0, 400),
    ],
  );
}

export async function getVaultLeasesSnapshot(): Promise<VaultLeasesSnapshot> {
  await ensureSchema();
  await expireStaleWindowAndLeases();
  const pool = dbPool();

  const winRes = await pool.query(`SELECT * FROM vault_central_window WHERE id = 1`);
  const w = winRes.rows[0] as Record<string, unknown> | undefined;
  const windowState: VaultWindowState = {
    active: Boolean(w?.['active']),
    mode: w?.['mode'] === 'read_write' ? 'read_write' : 'read',
    autoApprove: Boolean(w?.['auto_approve']),
    targetDeviceId: (w?.['target_device_id'] as string | null) ?? null,
    targetDeviceName: (w?.['target_device_name'] as string | null) ?? null,
    allowedPatterns: Array.isArray(w?.['allowed_patterns']) ? (w['allowed_patterns'] as string[]) : ['*'],
    openedBy: (w?.['opened_by'] as string | null) ?? null,
    openedAt: w?.['opened_at'] ? new Date(String(w['opened_at'])).toISOString() : null,
    expiresAt: w?.['expires_at'] ? new Date(String(w['expires_at'])).toISOString() : null,
  };

  const leasesRes = await pool.query(
    `SELECT * FROM vault_leases ORDER BY requested_at DESC LIMIT 40`,
  );
  const leases: VaultLeaseRow[] = leasesRes.rows.map((r: Record<string, unknown>) => ({
    id: String(r['id']),
    deviceId: String(r['device_id']),
    deviceName: String(r['device_name']),
    agentLabel: String(r['agent_label'] ?? ''),
    mode: r['mode'] === 'read_write' ? 'read_write' : 'read',
    status: (r['status'] as VaultLeaseStatus) ?? 'pending',
    allowedPatterns: Array.isArray(r['allowed_patterns']) ? (r['allowed_patterns'] as string[]) : ['*'],
    requestedAt: new Date(String(r['requested_at'])).toISOString(),
    approvedAt: r['approved_at'] ? new Date(String(r['approved_at'])).toISOString() : null,
    approvedBy: (r['approved_by'] as string | null) ?? null,
    expiresAt: r['expires_at'] ? new Date(String(r['expires_at'])).toISOString() : null,
    revokedAt: r['revoked_at'] ? new Date(String(r['revoked_at'])).toISOString() : null,
    autoApproved: Boolean(r['auto_approved']),
  }));

  const auditRes = await pool.query(
    `SELECT * FROM vault_lease_audit ORDER BY at DESC LIMIT 30`,
  );
  const audit: VaultAuditRow[] = auditRes.rows.map((r: Record<string, unknown>) => ({
    id: String(r['id']),
    at: new Date(String(r['at'])).toISOString(),
    actor: String(r['actor']),
    deviceName: String(r['device_name']),
    action: String(r['action']),
    mode: (r['mode'] as string | null) ?? null,
    itemRef: (r['item_ref'] as string | null) ?? null,
    outcome: (r['outcome'] as 'ok' | 'denied' | 'error') ?? 'ok',
    detail: String(r['detail'] ?? ''),
  }));

  return {
    ok: true,
    window: windowState,
    leases,
    audit,
    checkedAt: new Date().toISOString(),
  };
}

export async function openVaultWindow(params: {
  mode: VaultAccessMode;
  ttlMinutes: number;
  autoApprove: boolean;
  targetDeviceId?: string | null;
  targetDeviceName?: string | null;
  allowedPatterns?: string[];
  openedBy: string;
}): Promise<VaultWindowState> {
  await ensureSchema();
  const ttl = Math.max(1, Math.min(1440, Math.round(params.ttlMinutes)));
  const expiresAt = new Date(Date.now() + ttl * 60_000);
  const patterns = normalizePatterns(params.allowedPatterns);
  const pool = dbPool();

  await pool.query(
    `UPDATE vault_central_window
     SET active = TRUE,
         mode = $1,
         auto_approve = $2,
         target_device_id = $3,
         target_device_name = $4,
         allowed_patterns = $5::jsonb,
         opened_by = $6,
         opened_at = NOW(),
         expires_at = $7
     WHERE id = 1`,
    [
      params.mode,
      params.autoApprove,
      params.targetDeviceId || null,
      params.targetDeviceName || null,
      JSON.stringify(patterns),
      params.openedBy,
      expiresAt.toISOString(),
    ],
  );

  await recordAudit({
    actor: params.openedBy,
    deviceName: params.targetDeviceName || 'all-devices',
    action: 'window_open',
    mode: params.mode,
    itemRef: patterns.join(','),
    outcome: 'ok',
    detail: `opened ${params.mode} window for ${ttl}m (autoApprove=${params.autoApprove})`,
  });

  const snap = await getVaultLeasesSnapshot();
  return snap.window;
}

export async function lockVaultWindowNow(actor: string): Promise<{ ok: true; revokedLeases: number }> {
  await ensureSchema();
  const pool = dbPool();
  await pool.query(
    `UPDATE vault_central_window
     SET active = FALSE, auto_approve = FALSE, expires_at = NOW()
     WHERE id = 1`,
  );
  const rev = await pool.query(
    `UPDATE vault_leases
     SET status = 'revoked', revoked_at = NOW()
     WHERE status IN ('active', 'pending')
     RETURNING id`,
  );

  await recordAudit({
    actor,
    deviceName: 'all-devices',
    action: 'window_lock',
    mode: null,
    itemRef: null,
    outcome: 'ok',
    detail: `locked central vault immediately and revoked ${rev.rowCount ?? 0} lease(s)`,
  });

  return { ok: true, revokedLeases: rev.rowCount ?? 0 };
}

export async function requestOrAutoApproveLease(params: {
  deviceId: string;
  deviceName: string;
  agentLabel?: string;
  requestedMode: VaultAccessMode;
  ttlMinutes?: number;
  allowedPatterns?: string[];
}): Promise<VaultLeaseRow> {
  await ensureSchema();
  await expireStaleWindowAndLeases();
  const pool = dbPool();

  const winRes = await pool.query(`SELECT * FROM vault_central_window WHERE id = 1`);
  const w = winRes.rows[0] as Record<string, unknown>;
  const windowActive = Boolean(w['active']);
  const windowAuto = Boolean(w['auto_approve']);
  const windowMode: VaultAccessMode = w['mode'] === 'read_write' ? 'read_write' : 'read';
  const windowTargetId = (w['target_device_id'] as string | null) ?? null;
  const windowExpiresAt = w['expires_at'] ? new Date(String(w['expires_at'])) : null;
  const windowPatterns = Array.isArray(w['allowed_patterns']) ? (w['allowed_patterns'] as string[]) : ['*'];

  const scopeOk = !windowTargetId || windowTargetId === params.deviceId || windowTargetId === params.deviceName;
  const modeOk = windowMode === 'read_write' || params.requestedMode === 'read';
  const canAutoApprove = windowActive && windowAuto && scopeOk && modeOk && Boolean(windowExpiresAt);

  const id = randomUUID();
  const effectivePatterns = normalizePatterns(params.allowedPatterns ?? windowPatterns);
  const reqTtl = Math.max(1, Math.min(1440, Math.round(params.ttlMinutes ?? 60)));
  const leaseExpires = canAutoApprove && windowExpiresAt
    ? new Date(Math.min(windowExpiresAt.getTime(), Date.now() + reqTtl * 60_000)).toISOString()
    : null;

  await pool.query(
    `INSERT INTO vault_leases (id, device_id, device_name, agent_label, mode, status, allowed_patterns, approved_at, approved_by, expires_at, auto_approved)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)`,
    [
      id,
      params.deviceId,
      params.deviceName,
      params.agentLabel ?? '',
      params.requestedMode,
      canAutoApprove ? 'active' : 'pending',
      JSON.stringify(effectivePatterns),
      canAutoApprove ? new Date().toISOString() : null,
      canAutoApprove ? 'auto-window' : null,
      leaseExpires,
      canAutoApprove,
    ],
  );

  await recordAudit({
    actor: params.agentLabel || params.deviceName,
    deviceName: params.deviceName,
    action: canAutoApprove ? 'lease_auto_approved' : 'lease_requested',
    mode: params.requestedMode,
    itemRef: effectivePatterns.join(','),
    outcome: 'ok',
    detail: canAutoApprove
      ? `auto-approved ${params.requestedMode} lease until ${leaseExpires}`
      : `queued ${params.requestedMode} lease for manual approval in Jarvis`,
  });

  const snap = await getVaultLeasesSnapshot();
  return snap.leases.find((l) => l.id === id)!;
}

export async function approveVaultLease(params: {
  leaseId: string;
  mode: VaultAccessMode;
  ttlMinutes: number;
  approvedBy: string;
}): Promise<VaultLeaseRow> {
  await ensureSchema();
  const ttl = Math.max(1, Math.min(1440, Math.round(params.ttlMinutes)));
  const expiresAt = new Date(Date.now() + ttl * 60_000).toISOString();
  const pool = dbPool();
  const upd = await pool.query(
    `UPDATE vault_leases
     SET status = 'active', mode = $2, approved_at = NOW(), approved_by = $3, expires_at = $4, revoked_at = NULL, auto_approved = FALSE
     WHERE id = $1
     RETURNING *`,
    [params.leaseId, params.mode, params.approvedBy, expiresAt],
  );
  if (upd.rowCount === 0) {
    throw new VaultLeaseError(`lease '${params.leaseId}' not found`, 'refresh the vault leases list.', 404);
  }
  const row = upd.rows[0] as Record<string, unknown>;
  await recordAudit({
    actor: params.approvedBy,
    deviceName: String(row['device_name']),
    action: 'lease_approved',
    mode: params.mode,
    itemRef: null,
    outcome: 'ok',
    detail: `approved ${params.mode} lease for ${ttl}m`,
  });
  const snap = await getVaultLeasesSnapshot();
  return snap.leases.find((l) => l.id === params.leaseId)!;
}

export async function revokeVaultLease(leaseId: string, actor: string): Promise<{ ok: true }> {
  await ensureSchema();
  const pool = dbPool();
  const upd = await pool.query(
    `UPDATE vault_leases SET status = 'revoked', revoked_at = NOW() WHERE id = $1 RETURNING device_name`,
    [leaseId],
  );
  if (upd.rowCount === 0) {
    throw new VaultLeaseError(`lease '${leaseId}' not found`, 'refresh the vault leases list.', 404);
  }
  const devName = String((upd.rows[0] as Record<string, unknown>)['device_name']);
  await recordAudit({
    actor,
    deviceName: devName,
    action: 'lease_revoked',
    mode: null,
    itemRef: null,
    outcome: 'ok',
    detail: `revoked lease ${leaseId}`,
  });
  return { ok: true };
}

async function authorizeBrokerAccess(params: {
  deviceId: string;
  deviceName: string;
  requiredMode: VaultAccessMode;
  itemRef: string;
  actor: string;
}): Promise<VaultLeaseRow> {
  await ensureSchema();
  await expireStaleWindowAndLeases();
  const pool = dbPool();

  // Check active lease for this device (or 'shell' if called by signed-in admin)
  const res = await pool.query(
    `SELECT * FROM vault_leases
     WHERE status = 'active' AND (device_id = $1 OR device_name = $1 OR $1 = 'shell')
     ORDER BY expires_at DESC LIMIT 5`,
    [params.deviceId],
  );

  let matching = res.rows.find((r: Record<string, unknown>) => {
    const mode = r['mode'] === 'read_write' ? 'read_write' : 'read';
    const modeOk = params.requiredMode === 'read' || mode === 'read_write';
    const patterns = Array.isArray(r['allowed_patterns']) ? (r['allowed_patterns'] as string[]) : ['*'];
    return modeOk && patternMatchesItem(patterns, params.itemRef);
  }) as Record<string, unknown> | undefined;

  if (!matching) {
    // Try auto-approving against an open Central Window
    const winRes = await pool.query(`SELECT * FROM vault_central_window WHERE id = 1`);
    const w = winRes.rows[0] as Record<string, unknown>;
    const windowActive = Boolean(w['active']);
    const windowAuto = Boolean(w['auto_approve']);
    const windowMode: VaultAccessMode = w['mode'] === 'read_write' ? 'read_write' : 'read';
    const windowTargetId = (w['target_device_id'] as string | null) ?? null;
    const windowPatterns = Array.isArray(w['allowed_patterns']) ? (w['allowed_patterns'] as string[]) : ['*'];
    const scopeOk = !windowTargetId || windowTargetId === params.deviceId || windowTargetId === params.deviceName || params.deviceId === 'shell';

    if (windowActive && windowAuto && scopeOk && (params.requiredMode === 'read' || windowMode === 'read_write') && patternMatchesItem(windowPatterns, params.itemRef)) {
      const created = await requestOrAutoApproveLease({
        deviceId: params.deviceId,
        deviceName: params.deviceName,
        agentLabel: params.actor,
        requestedMode: params.requiredMode,
        ttlMinutes: 60,
        allowedPatterns: windowPatterns,
      });
      return created;
    }

    await recordAudit({
      actor: params.actor,
      deviceName: params.deviceName,
      action: params.requiredMode === 'read_write' ? 'broker_write' : 'broker_read',
      mode: params.requiredMode,
      itemRef: params.itemRef,
      outcome: 'denied',
      detail: windowActive && windowMode === 'read' && params.requiredMode === 'read_write'
        ? 'denied: central vault window is read-only'
        : 'denied: no active vault lease or open auto-approve window',
    });

    throw new VaultLeaseError(
      windowActive && windowMode === 'read' && params.requiredMode === 'read_write'
        ? 'vault window is read-only; write access denied'
        : 'no active vault lease for this device/mode',
      'open a timed vault window (or approve the device lease) in the Jarvis Vault tab.',
      403,
    );
  }

  return {
    id: String(matching['id']),
    deviceId: String(matching['device_id']),
    deviceName: String(matching['device_name']),
    agentLabel: String(matching['agent_label'] ?? ''),
    mode: matching['mode'] === 'read_write' ? 'read_write' : 'read',
    status: 'active',
    allowedPatterns: Array.isArray(matching['allowed_patterns']) ? (matching['allowed_patterns'] as string[]) : ['*'],
    requestedAt: new Date(String(matching['requested_at'])).toISOString(),
    approvedAt: matching['approved_at'] ? new Date(String(matching['approved_at'])).toISOString() : null,
    approvedBy: (matching['approved_by'] as string | null) ?? null,
    expiresAt: matching['expires_at'] ? new Date(String(matching['expires_at'])).toISOString() : null,
    revokedAt: null,
    autoApproved: Boolean(matching['auto_approved']),
  };
}

const NON_WORKSTATION_RE = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;

async function pickVaultHost(): Promise<DeviceRow> {
  const { devices } = await listDevices();
  const host = devices.find(
    (d) => d.online === true && Boolean(d.tailscaleIp) && Boolean(d.sshUser) && !NON_WORKSTATION_RE.test(d.name),
  );
  if (!host || !host.tailscaleIp || !host.sshUser) {
    throw new VaultLeaseError(
      'no online Tailnet workstation holding the Bitwarden CLI was found',
      'turn on a Tailnet workstation with Bitwarden unlocked and SSH running.',
      502,
    );
  }
  return host;
}

async function runVaultHostBw(host: DeviceRow, script: string): Promise<string> {
  const target: SshTarget = { host: host.tailscaleIp!, username: host.sshUser! };
  const gzB64 = gzipSync(Buffer.from(script, 'utf8')).toString('base64');
  const loader = `$ms=[IO.MemoryStream]::new([Convert]::FromBase64String('${gzB64}'));$gz=[IO.Compression.GzipStream]::new($ms,[IO.Compression.CompressionMode]::Decompress);$sr=[IO.StreamReader]::new($gz,[Text.Encoding]::UTF8);$c=$sr.ReadToEnd();Invoke-Expression $c`;
  const res = await runPowerShell(target, loader, 30_000);
  if (res.code !== 0) {
    throw new VaultLeaseError(
      `vault host '${host.name}' bw command failed: ${(res.stderr || res.stdout || `exit ${res.code}`).trim().slice(0, 300)}`,
      `ensure Bitwarden CLI is unlocked on '${host.name}'.`,
      502,
    );
  }
  return res.stdout.trim();
}

export async function brokerReadVaultItem(params: {
  deviceId: string;
  deviceName: string;
  actor: string;
  query?: string;
  itemId?: string;
}): Promise<{ ok: true; leaseId: string; items: unknown[] }> {
  const ref = (params.itemId || params.query || '').trim();
  if (!ref) {
    throw new VaultLeaseError('missing itemId or query', 'send { itemId } or { query }.', 400);
  }
  const lease = await authorizeBrokerAccess({
    deviceId: params.deviceId,
    deviceName: params.deviceName,
    requiredMode: 'read',
    itemRef: ref,
    actor: params.actor,
  });

  const host = await pickVaultHost();
  const b64Ref = Buffer.from(ref, 'utf8').toString('base64');
  const ps = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$sess = (Get-Content 'C:\\Users\\Admin\\AppData\\Roaming\\mainframe\\accounts\\bitwarden\\session.key' -Raw).Trim()
if (-not $sess) { throw 'Bitwarden session.key is empty on vault host' }
$env:BW_SESSION = $sess
$ref = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Ref}'))
${
  params.itemId
    ? `$out = & bw get item $ref | ConvertFrom-Json; @($out) | ConvertTo-Json -Depth 12 -Compress`
    : `$out = & bw list items --search $ref | ConvertFrom-Json; @($out) | ConvertTo-Json -Depth 12 -Compress`
}
`;
  const raw = await runVaultHostBw(host, ps);
  const jsonStart = raw.indexOf('[') >= 0 && (raw.indexOf('{') < 0 || raw.indexOf('[') < raw.indexOf('{')) ? raw.indexOf('[') : raw.indexOf('{');
  const parsed = jsonStart >= 0 ? JSON.parse(raw.slice(jsonStart)) : [];
  const items = Array.isArray(parsed) ? parsed : [parsed];

  await recordAudit({
    actor: params.actor,
    deviceName: params.deviceName,
    action: 'broker_read',
    mode: lease.mode,
    itemRef: ref,
    outcome: 'ok',
    detail: `returned ${items.length} item(s) via lease ${lease.id.slice(0, 8)}`,
  });

  return { ok: true, leaseId: lease.id, items };
}

export async function brokerWriteVaultItem(params: {
  deviceId: string;
  deviceName: string;
  actor: string;
  action: 'create' | 'edit';
  itemId?: string;
  item: Record<string, unknown>;
}): Promise<{ ok: true; leaseId: string; item: unknown }> {
  const ref = String(params.itemId || params.item['name'] || 'unnamed-item');
  if (params.action === 'edit' && !params.itemId?.trim()) {
    throw new VaultLeaseError('edit requires itemId', 'pass { action: "edit", itemId, item }.', 400);
  }
  const lease = await authorizeBrokerAccess({
    deviceId: params.deviceId,
    deviceName: params.deviceName,
    requiredMode: 'read_write',
    itemRef: ref,
    actor: params.actor,
  });

  const host = await pickVaultHost();
  const b64Item = Buffer.from(JSON.stringify(params.item), 'utf8').toString('base64');
  const b64Id = params.itemId ? Buffer.from(params.itemId, 'utf8').toString('base64') : '';
  const ps = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$sess = (Get-Content 'C:\\Users\\Admin\\AppData\\Roaming\\mainframe\\accounts\\bitwarden\\session.key' -Raw).Trim()
if (-not $sess) { throw 'Bitwarden session.key is empty on vault host' }
$env:BW_SESSION = $sess
$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Item}'))
$encoded = $json | & bw encode
${
  params.action === 'edit'
    ? `$id = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Id}')); & bw edit item $id $encoded`
    : `& bw create item $encoded`
}
`;
  const raw = await runVaultHostBw(host, ps);
  const idx = raw.indexOf('{');
  const saved = idx >= 0 ? JSON.parse(raw.slice(idx)) : { raw };

  await recordAudit({
    actor: params.actor,
    deviceName: params.deviceName,
    action: `broker_${params.action}`,
    mode: 'read_write',
    itemRef: ref,
    outcome: 'ok',
    detail: `${params.action}d item via lease ${lease.id.slice(0, 8)}`,
  });

  return { ok: true, leaseId: lease.id, item: saved };
}
