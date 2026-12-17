import { execFile } from 'node:child_process';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getDevice } from './devices.js';
import { runPowerShell } from './device-ssh.js';

const execFileAsync = promisify(execFile);

const SHELL = 'pwsh';
const SUPABASE_SCRIPT = 'C:\\Users\\Admin\\Downloads\\automata-private\\supabase.com\\supabase-usage-table.ps1';
const NEON_SCRIPT = 'C:\\Users\\Admin\\Downloads\\automata-private\\neon.com\\neon-hours-table.ps1';
const BITWARDEN_SESSION = join(process.env.APPDATA ?? '', 'mainframe\\accounts\\bitwarden\\session.key');

const CACHE_TTL_MS = 180_000;
const NEON_CACHE_TTL_MS = 300_000;
const SESSION_TTL_MS = 60 * 60 * 1000;

export class DatabasesError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface SupabaseProjectRow {
  readonly account: string;
  readonly project: string;
  readonly ref: string;
  readonly org: string;
  readonly status: string;
  readonly projectState?: string;
  readonly diskMb: number;
  readonly diskGb: number;
  readonly apiReqs: number;
  readonly quotaMb: number;
  readonly pct: number;
}

export interface SupabaseReport {
  readonly vaultLocked?: boolean;
  readonly notice?: string;
  readonly projects: SupabaseProjectRow[];
  readonly totalAccounts: number;
  readonly totalProjects: number;
  readonly activeProjects: number;
  readonly pausedProjects: number;
  readonly totalDiskMb: number;
  readonly totalQuotaMb: number;
  readonly checkedAt: string;
}

export interface NeonOrgRow {
  readonly account: string;
  readonly project: string;
  readonly projectId: string;
  readonly orgId: string;
  readonly plan: string;
  readonly cuHoursUsed: number;
  readonly cuHoursLeft: number;
  readonly pct: number;
  readonly activeHours: number;
  readonly storageMb: number;
  readonly projectsCount: number;
  readonly quotaReset: string;
  readonly periodStart: string;
  readonly status: string;
}

export interface NeonReport {
  readonly vaultLocked: boolean;
  readonly orgs: NeonOrgRow[];
  readonly totalAccounts: number;
  readonly totalOrgs: number;
  readonly totalProjects: number;
  readonly totalCuHoursUsed: number;
  readonly totalCuHoursLeft: number;
  readonly checkedAt: string;
  readonly notice?: string;
}

let cachedSupabase: { data: SupabaseReport; timestamp: number } | null = null;
let supabaseFetchPromise: Promise<SupabaseReport> | null = null;

let cachedNeon: { data: NeonReport; timestamp: number } | null = null;
let neonFetchPromise: Promise<NeonReport> | null = null;

function isVaultUnlocked(): boolean {
  const sessionPath = process.env.SECTION_VAULT_SESSION?.trim() || BITWARDEN_SESSION;
  if (!existsSync(sessionPath)) return false;
  try {
    const stats = statSync(sessionPath);
    const ageMs = Date.now() - stats.mtimeMs;
    let ttlMs = SESSION_TTL_MS;
    const ttlFile = sessionPath.replace(/\.key$/, '.ttl');
    if (existsSync(ttlFile)) {
      try {
        const ttlRaw = readFileSync(ttlFile, 'utf8').trim();
        const customMin = parseInt(ttlRaw, 10);
        if (!Number.isNaN(customMin) && customMin > 0) {
          ttlMs = customMin * 60 * 1000;
        }
      } catch {}
    }
    return ageMs < ttlMs;
  } catch {
    return false;
  }
}

async function runDatabasesScript(
  scriptPath: string,
  label: string,
): Promise<{ vaultLocked: true } | { vaultLocked: false; stdout: string }> {
  if (existsSync(scriptPath)) {
    if (!isVaultUnlocked()) return { vaultLocked: true };
    const { stdout } = await execFileAsync(
      SHELL,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Json'],
      { timeout: 120_000, maxBuffer: 10 * 1024 * 1024 },
    );
    return { vaultLocked: false, stdout };
  }

  const dev = await getDevice('laptop-main').catch(() => null);
  if (!dev || !dev.tailscaleIp || !dev.sshUser || dev.online === false) {
    throw new DatabasesError(
      `missing local script (${scriptPath}) and laptop-main is offline on the tailnet`,
      `turn on laptop-main with Tailscale + OpenSSH running so Render can read ${label}.`,
    );
  }

  const ps = [
    `$ErrorActionPreference = 'Stop'`,
    `$ProgressPreference = 'SilentlyContinue'`,
    `$sess = Join-Path $env:APPDATA 'mainframe\\accounts\\bitwarden\\session.key'`,
    `if (-not (Test-Path -LiteralPath $sess)) { Write-Output '__VAULT_LOCKED__'; exit 0 }`,
    `$ttlMin = 60`,
    `$ttlFile = $sess -replace '\\.key$', '.ttl'`,
    `if (Test-Path -LiteralPath $ttlFile) { try { $n = [int](Get-Content -Raw $ttlFile).Trim(); if ($n -gt 0) { $ttlMin = $n } } catch {} }`,
    `$ageMin = ((Get-Date) - (Get-Item -LiteralPath $sess).LastWriteTime).TotalMinutes`,
    `if ($ageMin -ge $ttlMin) { Write-Output '__VAULT_LOCKED__'; exit 0 }`,
    `$out = & pwsh -NoProfile -ExecutionPolicy Bypass -File '${scriptPath}' -Json 2>&1 | Out-String`,
    `Write-Output $out`,
  ].join('\n');

  const res = await runPowerShell({ host: dev.tailscaleIp, username: dev.sshUser }, ps, 120_000);
  if (res.stdout.includes('__VAULT_LOCKED__')) {
    return { vaultLocked: true };
  }
  if (res.code !== 0) {
    throw new DatabasesError(
      `remote ${label} on laptop-main failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 220)}`,
      'verify Bitwarden vault is unlocked and tokens exist on laptop-main',
    );
  }
  return { vaultLocked: false, stdout: res.stdout };
}

async function fetchSupabase(): Promise<SupabaseReport> {
  try {
    const run = await runDatabasesScript(SUPABASE_SCRIPT, 'supabase-usage-table.ps1');
    if (run.vaultLocked) {
      return {
        vaultLocked: true,
        projects: [],
        totalAccounts: 0,
        totalProjects: 0,
        activeProjects: 0,
        pausedProjects: 0,
        totalDiskMb: 0,
        totalQuotaMb: 0,
        checkedAt: new Date().toISOString(),
        notice: 'Bitwarden vault is locked. Unlock in the vault tab to read Supabase fleet usage.',
      };
    }
    const { stdout } = run;
    const startIdx = stdout.indexOf('[');
    const endIdx = stdout.lastIndexOf(']');
    if (startIdx === -1 || endIdx === -1) {
      throw new Error(`no JSON array in supabase output: ${stdout.slice(0, 300)}`);
    }
    const raw = JSON.parse(stdout.slice(startIdx, endIdx + 1)) as Array<Record<string, unknown>>;
    const projects: SupabaseProjectRow[] = raw.map((r) => ({
      account: String(r.Account ?? ''),
      project: String(r.Project ?? ''),
      ref: String(r.Ref ?? ''),
      org: String(r.Org ?? ''),
      status: String(r.Status ?? ''),
      projectState: r.Project_State ? String(r.Project_State) : undefined,
      diskMb: Number(r.Disk_MB ?? 0),
      diskGb: Number(r.Disk_GB ?? 0),
      apiReqs: Number(r.Api_Reqs ?? 0),
      quotaMb: Number(r.Quota_MB ?? 500),
      pct: Number(r.Pct ?? 0),
    }));

    const uniqueAccounts = new Set(projects.map((p) => p.account).filter(Boolean));
    const realProjects = projects.filter((p) => p.project !== '(no projects)');
    const active = realProjects.filter((p) => p.projectState === 'ACTIVE_HEALTHY');
    const paused = realProjects.filter((p) => p.projectState === 'INACTIVE' || p.status.includes('paused'));
    const totalDisk = Math.round(realProjects.reduce((sum, p) => sum + p.diskMb, 0) * 10) / 10;
    const totalQuota = realProjects.length * 500;

    return {
      vaultLocked: false,
      projects,
      totalAccounts: uniqueAccounts.size,
      totalProjects: realProjects.length,
      activeProjects: active.length,
      pausedProjects: paused.length,
      totalDiskMb: totalDisk,
      totalQuotaMb: totalQuota,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (cachedSupabase) {
      return {
        ...cachedSupabase.data,
        notice: `Supabase refresh warning: ${(err as Error).message}`,
      };
    }
    throw new DatabasesError(
      `failed to query Supabase usage: ${(err as Error).message}`,
      'run pwsh supabase.com/supabase-usage-table.ps1 by hand to inspect CLI/token status',
    );
  }
}

export async function readSupabase(fresh = false): Promise<SupabaseReport> {
  const now = Date.now();
  const unlocked = isVaultUnlocked();
  const cacheInvalid = cachedSupabase?.data?.vaultLocked && unlocked;
  if (cachedSupabase && !fresh && !cacheInvalid && now - cachedSupabase.timestamp < CACHE_TTL_MS) {
    return cachedSupabase.data;
  }

  if (cachedSupabase && !fresh && !cacheInvalid) {
    if (!supabaseFetchPromise) {
      supabaseFetchPromise = fetchSupabase()
        .then((data) => {
          const timestamp = data.vaultLocked ? now - CACHE_TTL_MS + 5_000 : Date.now();
          cachedSupabase = { data, timestamp };
          return data;
        })
        .catch((err) => {
          console.warn('[databases] supabase background refresh failed:', (err as Error).message);
          return cachedSupabase!.data;
        })
        .finally(() => {
          supabaseFetchPromise = null;
        });
    }
    return cachedSupabase.data;
  }

  if (!supabaseFetchPromise) {
    supabaseFetchPromise = fetchSupabase()
      .then((data) => {
        const timestamp = data.vaultLocked ? now - CACHE_TTL_MS + 5_000 : Date.now();
        cachedSupabase = { data, timestamp };
        return data;
      })
      .finally(() => {
        supabaseFetchPromise = null;
      });
  }
  return supabaseFetchPromise;
}

export function supabaseDetail(report: SupabaseReport): string {
  if (report.vaultLocked) {
    return 'supabase: vault locked -- unlock in vault tab to read fleet usage';
  }
  const activeStr = `${report.activeProjects}/${report.totalProjects} active`;
  const diskStr = `${report.totalDiskMb} MB used across ${report.totalProjects} project(s)`;
  return `supabase: ${report.totalAccounts} accounts · ${activeStr} · ${diskStr} (500 MB quota/project)`;
}

async function fetchNeon(): Promise<NeonReport> {
  try {
    const run = await runDatabasesScript(NEON_SCRIPT, 'neon-hours-table.ps1');
    if (run.vaultLocked) {
      return {
        vaultLocked: true,
        orgs: [],
        totalAccounts: 0,
        totalOrgs: 0,
        totalProjects: 0,
        totalCuHoursUsed: 0,
        totalCuHoursLeft: 0,
        checkedAt: new Date().toISOString(),
        notice: 'Bitwarden vault is locked. Unlock in the vault tab to read Neon compute-hours.',
      };
    }
    const { stdout } = run;
    const startIdx = stdout.indexOf('[');
    const endIdx = stdout.lastIndexOf(']');
    if (startIdx === -1 || endIdx === -1) {
      throw new Error(`no JSON array in neon output: ${stdout.slice(0, 300)}`);
    }
    const raw = JSON.parse(stdout.slice(startIdx, endIdx + 1)) as Array<Record<string, unknown>>;
    const orgs: NeonOrgRow[] = raw.map((r) => ({
      account: String(r.Account ?? ''),
      project: String(r.Project ?? ''),
      projectId: String(r.ProjectId ?? ''),
      orgId: String(r.OrgId ?? ''),
      plan: String(r.Plan ?? ''),
      cuHoursUsed: Number(r.CU_Hours_Used ?? 0),
      cuHoursLeft: Number(r.CU_Hours_Left ?? 0),
      pct: Number(r.Pct ?? 0),
      activeHours: Number(r.Active_Hours ?? 0),
      storageMb: Number(r.Storage_MB ?? 0),
      projectsCount: Number(r.Projects_Count ?? 0),
      quotaReset: String(r.Quota_Reset ?? '-'),
      periodStart: String(r.Period_Start ?? '-'),
      status: String(r.Status ?? ''),
    }));

    const uniqueAccounts = new Set(orgs.map((o) => o.account).filter(Boolean));
    const totalProjects = orgs.reduce((sum, o) => sum + o.projectsCount, 0);
    const totalUsed = Math.round(orgs.reduce((sum, o) => sum + o.cuHoursUsed, 0) * 100) / 100;
    const totalLeft = Math.round(orgs.reduce((sum, o) => sum + o.cuHoursLeft, 0) * 100) / 100;

    return {
      vaultLocked: false,
      orgs,
      totalAccounts: uniqueAccounts.size,
      totalOrgs: orgs.length,
      totalProjects,
      totalCuHoursUsed: totalUsed,
      totalCuHoursLeft: totalLeft,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (cachedNeon?.data) {
      return {
        ...cachedNeon.data,
        notice: `Neon refresh warning: ${(err as Error).message}`,
      };
    }
    throw new DatabasesError(
      `failed to query Neon usage: ${(err as Error).message}`,
      'run pwsh neon.com/neon-hours-table.ps1 by hand to check API key status',
    );
  }
}

export async function readNeon(fresh = false): Promise<NeonReport> {
  const now = Date.now();
  const unlocked = isVaultUnlocked();
  const cacheInvalid = cachedNeon?.data?.vaultLocked && unlocked;
  if (cachedNeon && !fresh && !cacheInvalid && now - cachedNeon.timestamp < NEON_CACHE_TTL_MS) {
    return cachedNeon.data;
  }

  if (cachedNeon && !fresh && !cacheInvalid) {
    if (!neonFetchPromise) {
      neonFetchPromise = fetchNeon()
        .then((data) => {
          const timestamp = data.vaultLocked ? now - NEON_CACHE_TTL_MS + 5_000 : Date.now();
          cachedNeon = { data, timestamp };
          return data;
        })
        .catch((err) => {
          console.warn('[databases] neon background refresh failed:', (err as Error).message);
          return cachedNeon!.data;
        })
        .finally(() => {
          neonFetchPromise = null;
        });
    }
    return cachedNeon.data;
  }

  if (!neonFetchPromise) {
    neonFetchPromise = fetchNeon()
      .then((data) => {
        const timestamp = data.vaultLocked ? now - NEON_CACHE_TTL_MS + 5_000 : Date.now();
        cachedNeon = { data, timestamp };
        return data;
      })
      .finally(() => {
        neonFetchPromise = null;
      });
  }
  return neonFetchPromise;
}

export function neonDetail(report: NeonReport): string {
  if (report.vaultLocked) {
    return 'neon: vault locked · unlock via the vault tab to read compute hours';
  }
  const cuStr = `${report.totalCuHoursUsed} CU-h used across ${report.totalOrgs} org(s)`;
  return `neon: ${report.totalAccounts} accounts · ${report.totalProjects} projects · ${cuStr} (100 CU-h/project)`;
}
