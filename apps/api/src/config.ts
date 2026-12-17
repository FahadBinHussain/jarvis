import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECTIONS } from '@monitor/contracts';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Config failures are fatal and say exactly what to do. No silent defaults. */
export class ConfigError extends Error {}

function locateEnv(): string {
  let dir = HERE;
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, '.env');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new ConfigError(
    'apps/api/.env not found. copy .env.example to apps/api/.env and set MONITOR_PORT + the SECTION_*_BASE urls. ' +
      `searched upward from ${HERE}`,
  );
}

/** where the env file is, for a message that has to name it. the file is NOT
 *  loaded again -- the api loaded it once at startup. */
export function envFilePath(): string {
  return locateEnv();
}

function requirePort(): number {
  const raw = process.env.MONITOR_PORT;
  if (raw === undefined || raw.trim() === '') {
    throw new ConfigError('MONITOR_PORT is empty in apps/api/.env. set it (8200 locally).');
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`MONITOR_PORT="${raw}" is not a valid tcp port. fix apps/api/.env.`);
  }
  return port;
}

function splitOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export interface MonitorConfig {
  readonly port: number;
  readonly host: string;
  readonly allowedOrigins: readonly string[];
  /** section id -> base url, or null when the env var is absent.
   *  null is a first-class value: the UI renders it as a loud
   *  "SECTION_X_BASE is not set" instead of an empty section. */
  readonly bases: ReadonlyMap<string, string | null>;
  /** section id -> log file path, or null when SECTION_<ID>_LOG is absent.
   *  same rule as bases: null is reported by the logs endpoint as a named
   *  missing var, never rendered as an empty tail panel. */
  readonly logs: ReadonlyMap<string, string | null>;
  /** section id -> process needle for the RUNNING/STOPPED chip
   *  (SECTION_<ID>_PROC), or null when absent. null makes the logs response
   *  carry proc.error naming the var; the log tail itself keeps working. */
  readonly procs: ReadonlyMap<string, string | null>;
  readonly envFile: string;
}

export function loadConfig(): MonitorConfig {
  const envFile = locateEnv();
  process.loadEnvFile(envFile);
  return {
    port: requirePort(),
    host: (process.env.MONITOR_HOST || '127.0.0.1').trim(),
    allowedOrigins: splitOrigins(process.env.ALLOWED_ORIGINS),
    bases: new Map(
      SECTIONS.map((s) => {
        const value = process.env[baseEnvName(s.id)];
        const trimmed = value?.trim();
        return [s.id, trimmed ? trimmed.replace(/\/+$/, '') : null] as const;
      }),
    ),
    logs: new Map(
      SECTIONS.map((s) => {
        const value = process.env[logEnvName(s.id)];
        const trimmed = value?.trim();
        return [s.id, trimmed || null] as const;
      }),
    ),
    procs: new Map(
      SECTIONS.map((s) => {
        const value = process.env[procEnvName(s.id)];
        const trimmed = value?.trim();
        return [s.id, trimmed || null] as const;
      }),
    ),
    envFile,
  };
}

/** Env var name for any section-scoped setting: SECTION_<ID>_<KEY>.
 *
 *  Ids may contain hyphens (aistudio-title), which a .env var cannot, so the
 *  id is uppercased with runs of anything non-alphanumeric folded to a single
 *  underscore. `aistudio-title` -> SECTION_AISTUDIO_TITLE_BASE. */
export function sectionEnvName(sectionId: string, key: string): string {
  return `SECTION_${sectionId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${key}`;
}

/** Env var name a section's address lives in -- used in config lookup and in
 *  every error message, so the fix is always one line long. */
export function baseEnvName(sectionId: string): string {
  return sectionEnvName(sectionId, 'BASE');
}

/** Env var naming the log file a section tails (manifest `logs: true`). */
export function logEnvName(sectionId: string): string {
  return sectionEnvName(sectionId, 'LOG');
}

/** Env var naming the process needle a section's RUNNING/STOPPED chip scans
 *  for (a `logs: true` section). one substring, matched case-insensitively
 *  against every process command line. */
export function procEnvName(sectionId: string): string {
  return sectionEnvName(sectionId, 'PROC');
}
