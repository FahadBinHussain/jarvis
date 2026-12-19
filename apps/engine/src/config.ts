/**
 * Engine configuration, read once at boot.
 *
 * Every variable the engine needs is REQUIRED. A missing one is a fatal
 * boot error naming the variable -- there is no default to quietly degrade
 * to, because a sync engine running with the wrong (or no) database, key or
 * secret does not fail politely later, it fails weirdly. Names mirror the
 * cloud shell's .env.example on purpose (ENGINE_* here, the shell points at
 * the engine with ENGINE_BASE_URL + ENGINE_SHARED_SECRET).
 */

export interface EngineConfig {
  port: number;
  databaseUrl: string;
  tokenEncryptionKey: Buffer;
  googleClientId: string;
  googleClientSecret: string;
  googleRedirectUri: string;
  pubsubTopic: string;
  pubsubVerificationToken: string;
  sharedSecret: string;
  /** how often the catch-up sweep re-runs history.list per account. the
   *  sweep is the self-healing half of the design: pushes missed while the
   *  host slept are closed by it, so mail is delayed, never lost. */
  catchupIntervalMs: number;
  /** how often the catch-up sweep re-checks a GMAIL account. gmail is
   *  push-driven (pubsub), so the sweep is only the healing path and
   *  watch renewal -- running it at the sweep tick for every account
   *  was the service's bandwidth floor (2026-12-17: ~6.5 MB/h egress
   *  at idle on render, where service-initiated egress counts against
   *  the 5 GB/mo hobby cap). outlook has no push, so it keeps the
   *  sweep tick for its inbox. */
  gmailCatchupIntervalMs: number;
  /** how often the sweep walks outlook's NON-inbox folders. the inbox
   *  walks every sweep tick; junk/deleted/sent/archive/drafts are
   *  five extra graph delta calls per account per tick for folders
   *  that change rarely. */
  outlookFullIntervalMs: number;
  /** watches expiring within this window are renewed by the sweep. */
  watchRenewWindowMs: number;
  /** messages kept per account from the initial sync. */
  initialSyncLimit: number;
  /** where a successful enrollment lands the browser: the cloud shell's
   *  base url. optional on purpose -- the shell is mchk.vercel.app unless
   *  SHELL_BASE_URL says otherwise. enrollment success used to be a bare
   *  html stub served from the engine host; the redirect to the shell is
   *  the fix, pinned by test/enroll-redirect.test.ts. */
  shellBaseUrl: string;
  /** microsoft (outlook) provider -- OPTIONAL as a group, deliberately:
   *  gmail must keep booting before the azure app registration exists.
   *  when any piece is missing the provider is unconfigured and its
   *  routes fail LOUDLY naming the missing variables (msMissing() in
   *  microsoft.ts) -- never a silent gmail-only degrade. */
  msClientId: string | null;
  msClientSecret: string | null;
  msTenant: string;
  msRedirectUri: string | null;
  /** the proton-cli binary the sidecar shells out to (src/proton-
   *  sidecar.ts). PROTON_CLI_BIN overrides the PATH lookup; the
   *  docker image pins it at /usr/local/bin/proton. */
  protonBin: string;
  /** instant mail (src/instant.ts). all optional with working
   *  defaults, because the live service env cannot be assumed to
   *  carry new vars on the deploy that introduces them. */
  outlookWebhookUrl?: string;
  yahooIdleEnabled?: boolean;
  protonFastPollMs?: number;
}

function required(name: string): string {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') {
    throw new Error(
      `engine config: ${name} is not set. copy apps/engine/.env.example to apps/engine/.env (local) ` +
        `or set it in the host's env panel (render), then restart. refusing to boot without it.`,
    );
  }
  return v.trim();
}

function parseKey(name: string): Buffer {
  const raw = required(name);
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error(
      `engine config: ${name} must be the base64 of exactly 32 bytes (got ${key.length}). ` +
        `generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`,
    );
  }
  return key;
}

function intVar(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`engine config: ${name} must be a positive integer, got "${raw}"`);
  }
  return n;
}

export function loadConfig(): EngineConfig {
  const portRaw = process.env['PORT'] ?? '8788';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`engine config: PORT must be a port number, got "${portRaw}"`);
  }
  return {
    port,
    databaseUrl: required('DATABASE_URL'),
    tokenEncryptionKey: parseKey('TOKEN_ENCRYPTION_KEY'),
    googleClientId: required('GOOGLE_CLIENT_ID'),
    googleClientSecret: required('GOOGLE_CLIENT_SECRET'),
    googleRedirectUri: required('GOOGLE_REDIRECT_URI'),
    pubsubTopic: required('PUBSUB_TOPIC'),
    pubsubVerificationToken: required('PUBSUB_VERIFICATION_TOKEN'),
    sharedSecret: required('ENGINE_SHARED_SECRET'),
    catchupIntervalMs: intVar('CATCHUP_INTERVAL_MS', 5 * 60_000),
    gmailCatchupIntervalMs: intVar('GMAIL_CATCHUP_INTERVAL_MS', 30 * 60_000),
    outlookFullIntervalMs: intVar('OUTLOOK_FULL_INTERVAL_MS', 30 * 60_000),
    watchRenewWindowMs: intVar('WATCH_RENEW_WINDOW_MS', 24 * 3_600_000),
    initialSyncLimit: intVar('INITIAL_SYNC_LIMIT', 200),
    shellBaseUrl: (process.env['SHELL_BASE_URL'] ?? '').trim().replace(/\/+$/, '') || 'https://wopr.vercel.app',
    msClientId: optional('MS_CLIENT_ID'),
    msClientSecret: optional('MS_CLIENT_SECRET'),
    msTenant: (process.env['MS_TENANT'] ?? '').trim() || 'common',
    msRedirectUri: optional('MS_REDIRECT_URI'),
    protonBin: (process.env['PROTON_CLI_BIN'] ?? '').trim() || 'proton',
    outlookWebhookUrl: optional('OUTLOOK_WEBHOOK_URL') ?? undefined,
    yahooIdleEnabled: (process.env['YAHOO_IDLE'] ?? '').trim() !== '0',
    protonFastPollMs: (() => {
      const raw = (process.env['PROTON_FAST_POLL_MS'] ?? '').trim();
      if (raw === '') return undefined;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`engine config: PROTON_FAST_POLL_MS must be a non-negative integer, got "${raw}"`);
      }
      return n;
    })(),
  };
}

function optional(name: string): string | null {
  const v = (process.env[name] ?? '').trim();
  return v === '' ? null : v;
}
