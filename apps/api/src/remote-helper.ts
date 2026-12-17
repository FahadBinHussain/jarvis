import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { getDevice } from './devices.js';
import { runPowerShell } from './device-ssh.js';

const SHELL = 'pwsh';
const REMOTE_AUTOMATA_ROOT = 'C:\\Users\\Admin\\Downloads\\automata-private';

export class HelperExecError extends Error {
  constructor(
    message: string,
    readonly hint: string,
    readonly kind: 'missing-path' | 'no-pwsh' | 'timeout' | 'offline' | 'remote-fail',
  ) {
    super(message);
  }
}

export interface HelperExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly label: string;
}

/**
 * Execute an accounts-pool PowerShell helper locally when SECTION_*_HELPER is
 * set (Windows desktop/laptop), or transparently over Tailnet SSH on
 * `laptop-main` when running on the cloud Render controller.
 */
export async function execHelperScript(
  localEnvPath: string | undefined,
  remoteRelPath: string,
  args: readonly string[],
  timeoutMs: number,
  what: string,
): Promise<HelperExecResult> {
  const trimmed = localEnvPath?.trim();
  if (trimmed) {
    if (!existsSync(trimmed)) {
      throw new HelperExecError(
        `the helper at ${trimmed} does not exist`,
        `fix the helper env var in apps/api/.env; the api will not inline the switch logic`,
        'missing-path',
      );
    }
    return new Promise<HelperExecResult>((resolve, reject) => {
      execFile(
        SHELL,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', trimmed, ...args],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const failure = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
          if (failure?.code === 'ENOENT') {
            reject(
              new HelperExecError(
                `${SHELL} is not on PATH for the api, so ${what} cannot run`,
                `install PowerShell 7 (scoop install pwsh7) or set PATH for the api process`,
                'no-pwsh',
              ),
            );
            return;
          }
          if (failure?.killed) {
            reject(
              new HelperExecError(
                `${what} did not answer within ${Math.round(timeoutMs / 1000)}s`,
                `run "pwsh -File ${trimmed} ${args.join(' ')}" by hand and see where it stalls`,
                'timeout',
              ),
            );
            return;
          }
          resolve({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            exitCode: typeof failure?.code === 'number' ? failure.code : err ? 1 : 0,
            label: trimmed,
          });
        },
      );
    });
  }

  // Cloud controller mode: run on laptop-main over Tailnet SSH
  const dev = await getDevice('laptop-main').catch(() => null);
  if (!dev || !dev.tailscaleIp || !dev.sshUser || dev.online === false) {
    throw new HelperExecError(
      `laptop-main is offline on the tailnet, so ${what} cannot run`,
      `turn on laptop-main with Tailscale + OpenSSH running (or set the local SECTION_*_HELPER env var).`,
      'offline',
    );
  }

  const remoteScript = `${REMOTE_AUTOMATA_ROOT}\\${remoteRelPath}`;
  const argsB64 = Buffer.from(JSON.stringify(args), 'utf8').toString('base64');
  const ps = [
    `$ErrorActionPreference = 'Stop'`,
    `$ProgressPreference = 'SilentlyContinue'`,
    `$scriptPath = '${remoteScript}'`,
    `if (-not (Test-Path -LiteralPath $scriptPath)) { [Console]::Error.WriteLine("missing helper: $scriptPath"); exit 2 }`,
    `$argJson = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${argsB64}'))`,
    `$argList = @($argJson | ConvertFrom-Json)`,
    `& pwsh -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $scriptPath @argList`,
    `exit $LASTEXITCODE`,
  ].join('\n');

  const res = await runPowerShell({ host: dev.tailscaleIp, username: dev.sshUser }, ps, timeoutMs);
  return {
    stdout: res.stdout,
    stderr: res.stderr,
    exitCode: res.code,
    label: `laptop-main:${remoteRelPath}`,
  };
}

/**
 * Shared JSON helper runner used by all accounts-pool modules:
 * runs locally when SECTION_*_HELPER is set, or over laptop-main SSH in cloud
 * mode, parses the single JSON object printed to stdout, and maps errors
 * cleanly through `makeError`.
 */
export async function runJsonHelper<E extends Error>(opts: {
  localEnvPath: string | undefined;
  remoteRelPath: string;
  args: readonly string[];
  timeoutMs: number;
  what: string;
  helperLabel: string;
  makeError: (message: string, hint: string) => E;
}): Promise<Record<string, unknown>> {
  let res: HelperExecResult;
  try {
    res = await execHelperScript(
      opts.localEnvPath,
      opts.remoteRelPath,
      opts.args,
      opts.timeoutMs,
      opts.what,
    );
  } catch (e) {
    if (e instanceof HelperExecError) {
      throw opts.makeError(e.message, e.hint);
    }
    throw opts.makeError(
      e instanceof Error ? e.message : String(e),
      `check ${opts.helperLabel} on laptop-main`,
    );
  }

  const start = res.stdout.indexOf('{');
  if (start < 0) {
    const reason = res.stderr.trim();
    throw opts.makeError(
      reason || `${opts.what} printed no json${res.exitCode ? ` (exit ${res.exitCode})` : ''}`,
      reason
        ? `the ${opts.helperLabel} helper refused. run "pwsh -File ${res.label} ${opts.args.join(' ')}" by hand to see it yourself`
        : `run "pwsh -File ${res.label} ${opts.args.join(' ')}" by hand; stderr: (empty)`,
    );
  }
  try {
    return JSON.parse(res.stdout.slice(start)) as Record<string, unknown>;
  } catch (parseErr) {
    throw opts.makeError(
      `${opts.what} printed unparseable json -- ${(parseErr as Error).message}`,
      `the helper's -Json shape drifted; check ConvertTo-Json in ${res.label}`,
    );
  }
}
