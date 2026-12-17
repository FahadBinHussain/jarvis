import { execFile } from 'node:child_process';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getDevice } from './devices.js';
import { runPowerShell } from './device-ssh.js';

const execFileAsync = promisify(execFile);

const SHELL = 'pwsh';
const VERCEL_SCRIPT = 'C:\\Users\\Admin\\Downloads\\automata-private\\vercel.com\\vercel-usage-table.ps1';
const RENDER_SCRIPT = 'C:\\Users\\Admin\\Downloads\\automata-private\\render.com\\render-services-table.ps1';
const BITWARDEN_SESSION = join(process.env.APPDATA ?? '', 'mainframe\\accounts\\bitwarden\\session.key');

// 120s, not 25s: every refresh is an ssh session to laptop-main
// running a fleet script, and on render that egress is billed
// against the 5 GB/mo hobby bandwidth cap (2026-12-17). fleet
// state two minutes old is fine; the tab badge says the age.
const VERCEL_CACHE_TTL_MS = 120_000;
const RENDER_CACHE_TTL_MS = 120_000;
const SESSION_TTL_MS = 60 * 60 * 1000;

export class DeploymentsError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface VercelAccountRow {
  readonly account: string;
  readonly team: string;
  readonly teamId: string;
  readonly plan: string;
  readonly status: string;
  readonly projects: number;
  readonly prodDeploy30d: number;
  readonly blockedProjects: number;
  readonly softBlock: string;
  readonly teams: number;
}

export interface VercelProjectRow {
  readonly account: string;
  readonly team: string;
  readonly project: string;
  readonly projectId: string;
  readonly plan: string;
  readonly readyState: string;
  readonly type: string;
  readonly lastProdDeploy: string;
  readonly runtime: string;
  readonly repo: string;
  readonly domains: string;
}

export interface VercelBlockedRow {
  readonly account: string;
  readonly team: string;
  readonly project: string;
  readonly blockCode: string;
  readonly reason: string;
  readonly commitAuthor: string;
  readonly commitMsg: string;
  readonly blockedAt: string;
  readonly deployUid: string;
}

export interface VercelReport {
  readonly vaultLocked: boolean;
  readonly ok: boolean;
  readonly accounts: VercelAccountRow[];
  readonly projects: VercelProjectRow[];
  readonly blocked: VercelBlockedRow[];
  readonly totalAccounts: number;
  readonly totalProjects: number;
  readonly blockedProjects: number;
  readonly totalDeploys30d: number;
  readonly checkedAt: string;
  readonly notice?: string;
}

export interface RenderServiceRow {
  readonly account: string;
  readonly ownerName: string;
  readonly service: string;
  readonly serviceId: string;
  readonly type: string;
  readonly status: string;
  readonly repo: string;
  readonly branch: string;
  readonly region: string;
  readonly plan: string;
  readonly lastDeploy: string;
}

export interface RenderReport {
  readonly vaultLocked: boolean;
  readonly ok: boolean;
  readonly services: RenderServiceRow[];
  readonly totalAccounts: number;
  readonly totalServices: number;
  readonly liveServices: number;
  readonly suspendedServices: number;
  readonly checkedAt: string;
  readonly notice?: string;
}

let cachedVercel: { data: VercelReport; timestamp: number } | null = null;
let vercelFetchPromise: Promise<VercelReport> | null = null;

let cachedRender: { data: RenderReport; timestamp: number } | null = null;
let renderFetchPromise: Promise<RenderReport> | null = null;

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

async function runDeploymentsScript(
  scriptPath: string,
  label: string,
): Promise<{ vaultLocked: true } | { vaultLocked: false; stdout: string }> {
  if (existsSync(scriptPath)) {
    if (!isVaultUnlocked()) return { vaultLocked: true };
    const { stdout } = await execFileAsync(
      SHELL,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Json'],
      { timeout: 90_000, maxBuffer: 10 * 1024 * 1024 },
    );
    return { vaultLocked: false, stdout };
  }

  const dev = await getDevice('laptop-main').catch(() => null);
  if (!dev || !dev.tailscaleIp || !dev.sshUser || dev.online === false) {
    throw new DeploymentsError(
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

  const res = await runPowerShell({ host: dev.tailscaleIp, username: dev.sshUser }, ps, 90_000);
  if (res.stdout.includes('__VAULT_LOCKED__')) {
    return { vaultLocked: true };
  }
  if (res.code !== 0) {
    throw new DeploymentsError(
      `remote ${label} on laptop-main failed (exit ${res.code}): ${(res.stderr || res.stdout).trim().slice(0, 220)}`,
      'verify Bitwarden vault is unlocked and tokens exist on laptop-main',
    );
  }
  return { vaultLocked: false, stdout: res.stdout };
}

async function fetchVercel(): Promise<VercelReport> {
  try {
    const run = await runDeploymentsScript(VERCEL_SCRIPT, 'vercel-usage-table.ps1');
    if (run.vaultLocked) {
      return {
        vaultLocked: true,
        ok: false,
        accounts: [],
        projects: [],
        blocked: [],
        totalAccounts: 0,
        totalProjects: 0,
        blockedProjects: 0,
        totalDeploys30d: 0,
        checkedAt: new Date().toISOString(),
        notice: 'Vault is locked. Vercel API tokens require Bitwarden to be unlocked.',
      };
    }
    const { stdout } = run;
    const startIdx = stdout.indexOf('{');
    const endIdx = stdout.lastIndexOf('}');
    if (startIdx === -1 || endIdx === -1) {
      throw new Error(`no JSON object in vercel output: ${stdout.slice(0, 300)}`);
    }
    const raw = JSON.parse(stdout.slice(startIdx, endIdx + 1)) as Record<string, any>;

    const accounts: VercelAccountRow[] = (raw.accounts ?? []).map((r: any) => ({
      account: String(r.Account ?? ''),
      team: String(r.Team ?? ''),
      teamId: String(r.TeamId ?? ''),
      plan: String(r.Plan ?? ''),
      status: String(r.Status ?? ''),
      projects: Number(r.Projects ?? 0),
      prodDeploy30d: Number(r.Prod_DEPLOY_30d ?? 0),
      blockedProjects: Number(r.Blocked_Projects ?? 0),
      softBlock: String(r.SoftBlock ?? 'false'),
      teams: Number(r.Teams ?? 1),
    }));

    const projects: VercelProjectRow[] = (raw.projects ?? []).map((r: any) => ({
      account: String(r.Account ?? ''),
      team: String(r.Team ?? ''),
      project: String(r.Project ?? ''),
      projectId: String(r.ProjectId ?? ''),
      plan: String(r.Plan ?? ''),
      readyState: String(r.ReadyState ?? ''),
      type: String(r.Type ?? ''),
      lastProdDeploy: String(r.LastProdDeploy ?? '-'),
      runtime: String(r.Runtime ?? '-'),
      repo: String(r.Repo ?? '-'),
      domains: String(r.Domains ?? '-'),
    }));

    const blocked: VercelBlockedRow[] = (raw.blocked ?? []).map((r: any) => ({
      account: String(r.Account ?? ''),
      team: String(r.Team ?? ''),
      project: String(r.Project ?? ''),
      blockCode: String(r.BlockCode ?? '-'),
      reason: String(r.Reason ?? '-'),
      commitAuthor: String(r.CommitAuthor ?? '-'),
      commitMsg: String(r.CommitMsg ?? '-'),
      blockedAt: String(r.BlockedAt ?? '-'),
      deployUid: String(r.DeployUid ?? '-'),
    }));

    return {
      vaultLocked: false,
      ok: true,
      accounts,
      projects,
      blocked,
      totalAccounts: accounts.length,
      totalProjects: projects.length,
      blockedProjects: blocked.length,
      totalDeploys30d: accounts.reduce((sum, a) => sum + a.prodDeploy30d, 0),
      checkedAt: String(raw.checkedAt ?? new Date().toISOString()),
    };
  } catch (err) {
    if (cachedVercel) {
      return {
        ...cachedVercel.data,
        notice: `Vercel refresh warning: ${(err as Error).message}`,
      };
    }
    throw new DeploymentsError(
      `failed to run vercel-usage-table.ps1: ${(err as Error).message}`,
      'verify Bitwarden vault is unlocked and tokens exist in mainframe/accounts/vercel',
    );
  }
}

export async function readVercel(fresh = false): Promise<VercelReport> {
  const now = Date.now();
  const unlocked = isVaultUnlocked();
  const cacheInvalid = cachedVercel?.data?.vaultLocked && unlocked;
  if (cachedVercel && !fresh && !cacheInvalid && now - cachedVercel.timestamp < VERCEL_CACHE_TTL_MS) {
    return cachedVercel.data;
  }

  if (vercelFetchPromise) {
    return vercelFetchPromise;
  }

  vercelFetchPromise = fetchVercel()
    .then((data) => {
      const timestamp = data.vaultLocked ? now - VERCEL_CACHE_TTL_MS + 5_000 : Date.now();
      cachedVercel = { data, timestamp };
      return data;
    })
    .catch((err) => {
      console.error('[deployments:vercel] fetch failed:', err);
      if (cachedVercel) {
        return {
          ...cachedVercel.data,
          notice: `Vercel refresh warning: ${(err as Error).message}`,
        };
      }
      throw err;
    })
    .finally(() => {
      vercelFetchPromise = null;
    });

  return vercelFetchPromise;
}

async function fetchRender(): Promise<RenderReport> {
  try {
    const run = await runDeploymentsScript(RENDER_SCRIPT, 'render-services-table.ps1');
    if (run.vaultLocked) {
      return {
        vaultLocked: true,
        ok: false,
        services: [],
        totalAccounts: 0,
        totalServices: 0,
        liveServices: 0,
        suspendedServices: 0,
        checkedAt: new Date().toISOString(),
        notice: 'Vault is locked. Render API keys require Bitwarden to be unlocked.',
      };
    }
    const { stdout } = run;
    const startIdx = stdout.indexOf('{');
    const endIdx = stdout.lastIndexOf('}');
    if (startIdx === -1 || endIdx === -1) {
      throw new Error(`no JSON object in render output: ${stdout.slice(0, 300)}`);
    }
    const raw = JSON.parse(stdout.slice(startIdx, endIdx + 1)) as Record<string, any>;

    const services: RenderServiceRow[] = (raw.services ?? []).map((r: any) => ({
      account: String(r.Account ?? ''),
      ownerName: String(r.OwnerName ?? '-'),
      service: String(r.Service ?? '-'),
      serviceId: String(r.ServiceId ?? '-'),
      type: String(r.Type ?? '-'),
      status: String(r.Status ?? '-'),
      repo: String(r.Repo ?? '-'),
      branch: String(r.Branch ?? '-'),
      region: String(r.Region ?? '-'),
      plan: String(r.Plan ?? '-'),
      lastDeploy: String(r.LastDeploy ?? '-'),
    }));

    const realServices = services.filter((s) => s.service !== '(none)');
    const live = realServices.filter((s) => s.status === 'live');
    const suspended = realServices.filter((s) => s.status === 'suspended');
    const uniqueAccounts = new Set(services.map((s) => s.account).filter(Boolean));

    return {
      vaultLocked: false,
      ok: true,
      services,
      totalAccounts: uniqueAccounts.size,
      totalServices: realServices.length,
      liveServices: live.length,
      suspendedServices: suspended.length,
      checkedAt: String(raw.checkedAt ?? new Date().toISOString()),
    };
  } catch (err) {
    if (cachedRender) {
      return {
        ...cachedRender.data,
        notice: `Render refresh warning: ${(err as Error).message}`,
      };
    }
    throw new DeploymentsError(
      `failed to run render-services-table.ps1: ${(err as Error).message}`,
      'verify Bitwarden vault is unlocked and api keys exist in mainframe/accounts/render',
    );
  }
}

export async function readRender(fresh = false): Promise<RenderReport> {
  const now = Date.now();
  const unlocked = isVaultUnlocked();
  const cacheInvalid = cachedRender?.data?.vaultLocked && unlocked;
  if (cachedRender && !fresh && !cacheInvalid && now - cachedRender.timestamp < RENDER_CACHE_TTL_MS) {
    return cachedRender.data;
  }

  if (renderFetchPromise) {
    return renderFetchPromise;
  }

  renderFetchPromise = fetchRender()
    .then((data) => {
      const timestamp = data.vaultLocked ? now - RENDER_CACHE_TTL_MS + 5_000 : Date.now();
      cachedRender = { data, timestamp };
      return data;
    })
    .catch((err) => {
      console.error('[deployments:render] fetch failed:', err);
      if (cachedRender) {
        return {
          ...cachedRender.data,
          notice: `Render refresh warning: ${(err as Error).message}`,
        };
      }
      throw err;
    })
    .finally(() => {
      renderFetchPromise = null;
    });

  return renderFetchPromise;
}

let keeperTimer: NodeJS.Timeout | null = null;
const KEEPER_INTERVAL_MS = 120_000;

export function startDeploymentsKeeper(): void {
  if (keeperTimer) return;
  void keepDeploymentsFresh();
  keeperTimer = setInterval(() => {
    void keepDeploymentsFresh();
  }, KEEPER_INTERVAL_MS);
  keeperTimer.unref?.();
}

async function keepDeploymentsFresh(): Promise<void> {
  if (existsSync(VERCEL_SCRIPT) && !isVaultUnlocked()) return;
  try {
    await Promise.allSettled([
      readVercel(true).catch((err) => console.warn('[deployments:keeper] vercel update failed:', err)),
      readRender(true).catch((err) => console.warn('[deployments:keeper] render update failed:', err)),
    ]);
  } catch (err) {
    console.warn('[deployments:keeper] unexpected loop error:', err);
  }
}

export function vercelDetail(report: VercelReport): string {
  if (report.vaultLocked) {
    return 'vercel: vault locked · unlock via the vault tab to read deployments';
  }
  const blockedStr = report.blockedProjects > 0 ? ` · ${report.blockedProjects} BLOCKED` : '';
  return `vercel: ${report.totalAccounts} accounts · ${report.totalProjects} projects${blockedStr} · ${report.totalDeploys30d} deploys (30d)`;
}

export function renderDetail(report: RenderReport): string {
  if (report.vaultLocked) {
    return 'render: vault locked · unlock via the vault tab to read services';
  }
  const suspStr = report.suspendedServices > 0 ? ` · ${report.suspendedServices} suspended` : '';
  return `render: ${report.totalAccounts} accounts · ${report.totalServices} services (${report.liveServices} live${suspStr})`;
}

