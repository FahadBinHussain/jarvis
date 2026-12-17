import { execFile } from 'node:child_process';

/**
 * RUNNING / STOPPED for a workflow's own script process.
 *
 * The youtube dashboard (8129) answers this by matching each card's script
 * name against the live process list; the monitor's log panels do the same
 * thing so a stopped worker is visible beside its own tail instead of only on
 * the other dashboard.
 *
 * Two rules keep it honest:
 *
 *  - the scan is one shared snapshot, cached for a few seconds. four panels
 *    asking at once must not spawn four `Get-CimInstance` processes, and the
 *    value is only ever a few seconds stale (the health cache is 5s already).
 *  - a failure is a NAMED failure (ProcError -> { error, fix }): a missing
 *    SECTION_<ID>_PROC says which var to set, and a scan that cannot run says
 *    what broke. `running: false` must never be a guess dressed as a fact.
 */

/** how long one process-list scan serves every panel. */
const SCAN_TTL_MS = 2_000;

export class ProcError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'ProcError';
  }
}

export interface ProcStatus {
  readonly running: boolean;
  /** the needle that matched, or the configured one when nothing matched. */
  readonly script: string;
  readonly checkedAt: string;
}

/** PowerShell prints every command line; we match case-insensitively in here
 *  so the needle stays a plain substring the .env file can hold. the pid rides
 *  along because a panel that says "this is running" should be able to say
 *  WHICH process is running. */
const SCAN_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine } | ForEach-Object { [pscustomobject]@{ pid = $_.ProcessId; commandLine = $_.CommandLine } })',
  'ConvertTo-Json -InputObject $procs -Compress',
].join('; ');

interface ScannedProc {
  readonly pid: number;
  readonly commandLine: string;
}

let scanCache: { at: number; procs: ScannedProc[] } | null = null;
let scanInFlight: Promise<ScannedProc[]> | null = null;

async function scanProcesses(): Promise<ScannedProc[]> {
  const now = Date.now();
  if (scanCache && now - scanCache.at < SCAN_TTL_MS) return scanCache.procs;
  if (scanInFlight) return scanInFlight;

  scanInFlight = new Promise<ScannedProc[]>((resolve, reject) => {
    execFile(
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-Command', SCAN_SCRIPT],
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(
            new ProcError(
              `process scan failed: ${err.message}`,
              `the api runs "pwsh -NoProfile -Command Get-CimInstance Win32_Process" to answer RUNNING/STOPPED. ` +
                `check that pwsh is on PATH for this service, then reload this panel.`,
            ),
          );
          return;
        }
        try {
          const parsed: unknown = JSON.parse(stdout);
          // a single process serialises as an object, not a one-element array.
          const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
          resolve(
            list
              .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object')
              .map((x) => ({
                pid: Number(x.pid ?? 0),
                commandLine: String(x.commandLine ?? ''),
              }))
              .filter((x) => x.commandLine.length > 0),
          );
        } catch (parseErr) {
          reject(
            new ProcError(
              `process scan returned unreadable output: ${(parseErr as Error).message}`,
              `stderr: ${stderr.trim() || '(empty)'}. the panel needs the raw command lines; fix pwsh output and reload.`,
            ),
          );
        }
      },
    );
  });

  try {
    const procs = await scanInFlight;
    scanCache = { at: Date.now(), procs };
    return procs;
  } finally {
    scanInFlight = null;
  }
}

/** Answers RUNNING/STOPPED for one needle.
 *
 *  `needle` comes from SECTION_<ID>_PROC (already validated non-empty by the
 *  caller). A process that merely shares a word would be a false RUNNING, so
 *  the needle should be a script file name (`run-title-batch.ps1`). */
export async function readProcStatus(needle: string): Promise<ProcStatus> {
  const procs = await scanProcesses();
  const wanted = needle.toLowerCase();
  const hit = procs.find((p) => p.commandLine.toLowerCase().includes(wanted));
  return {
    running: Boolean(hit),
    script: needle,
    checkedAt: new Date().toISOString(),
  };
}

export interface ProcHit {
  readonly running: boolean;
  readonly pid: number | null;
  readonly commandLine: string | null;
}

/**
 * The same scan, but it hands back WHICH process matched.
 *
 * a panel that only needs "is it running" uses readProcStatus; one that also
 * wants to point at the process (so the reader can go and look at it) uses this.
 * the needle is matched case-insensitively against every command line, so it
 * should be a file name, not a phrase.
 */
export async function findProcess(needle: string): Promise<ProcHit> {
  const procs = await scanProcesses();
  const wanted = needle.toLowerCase();
  const hit = procs.find((p) => p.commandLine.toLowerCase().includes(wanted));
  return {
    running: Boolean(hit),
    pid: hit?.pid ?? null,
    commandLine: hit?.commandLine ?? null,
  };
}

/** Test seam: forget the cached scan (used by check-api.mjs between cases). */
export function resetProcCache(): void {
  scanCache = null;
}
