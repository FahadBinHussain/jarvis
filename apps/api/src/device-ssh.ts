// device-ssh: the cloud service reaches a device over plain ssh, through
// the tailnet. the service joins the tailnet itself (tailscaled in
// userspace mode, see render-start.mjs), so this is a normal ssh
// connection to a 100.x address -- no agent, no job queue, no program
// runs on the laptop. the laptop's ssh shell is cmd, so powershell is
// invoked with -EncodedCommand (base64 utf-16le): no quoting, no
// escaping, and the whole script rides in one exec channel.
//
// secrets: the private key comes from MONITOR_SSH_KEY (raw pem, or
// base64 of one). the host key is verified against
// MONITOR_SSH_HOST_FINGERPRINT (sha256 base64 of the laptop's host key,
// comma-separated when the laptop has several host keys -- the server
// presents whichever key the negotiation picks, ecdsa/ed25519/rsa, and a
// pin for only one of them fails the other two) when set; when unset the
// connection still works but the log carries a loud warning naming the
// fix. never print the key or the fingerprint.
import { SocksClient } from 'socks';
import { Client, type ClientChannel } from 'ssh2';
import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { MinimaxCredential } from './minimax-cloud.js';

export interface SshTarget {
  host: string;
  port?: number;
  username: string;
}

export interface SshResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class SshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SshError';
  }
}

function socksProxy(): { host: string; port: number } {
  const raw = process.env['TAILSCALE_SOCKS5'] ?? '127.0.0.1:1055';
  const [host, port] = raw.split(':');
  return { host: host ?? '127.0.0.1', port: Number(port ?? 1055) };
}

export function sshPrivateKey(): string {
  const raw = process.env['MONITOR_SSH_KEY'];
  if (!raw) {
    throw new SshError(
      'MONITOR_SSH_KEY is not set -- the service cannot ssh to any device. ' +
        'set it to the monitor-render-wopr private key (raw pem, or base64 of one).',
    );
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('-----BEGIN')) return raw;
  // base64 of a pem (render env vars with newlines are often stored this way)
  return Buffer.from(trimmed, 'base64').toString('utf8');
}

export function hostFingerprint(): string | null {
  return process.env['MONITOR_SSH_HOST_FINGERPRINT'] ?? null;
}

/** the pinned fingerprints, comma-separated -- see the file header. */
function hostFingerprints(): string[] {
  const raw = hostFingerprint();
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** strip a leading "SHA256:" and any trailing base64 padding, so the
 *  pin and the value ssh2 hands over compare the same whether either
 *  side carries the prefix or the padding or not. (ssh-keygen prints
 *  fingerprints WITHOUT the trailing "=" padding; node's base64
 *  digest keeps it -- that one character was the whole mismatch.) */
function normalizeFingerprint(s: string): string {
  return s.trim().replace(/^SHA256:/i, '').replace(/=+$/, '');
}

/** the minimax record key: service + NUL + base64url(sha256(authHome + NUL + 'mcode-public')). */
export function minimaxRecordKey(authHome: string): string {
  const sha = createHash('sha256').update(authHome + '\0' + 'mcode-public', 'utf8').digest('base64url');
  return 'com.minimax.mcode.oauth.prod.en' + '\0' + sha;
}

export function dialSocks(target: { host: string; port?: number }): Promise<Duplex> {
  const proxy = socksProxy();
  return new Promise((resolvePromise, reject) => {
    SocksClient.createConnection(
      {
        proxy: { host: proxy.host, port: proxy.port, type: 5 },
        destination: { host: target.host, port: target.port ?? 22 },
        command: 'connect',
        timeout: 15_000,
      },
      (err, info) => {
        if (err || !info) {
          reject(
            new SshError(
              `socks5 dial to ${target.host}:${target.port ?? 22} via ${proxy.host}:${proxy.port} failed: ` +
                `${err?.message ?? 'no socket'}. is tailscaled up on this service (check /api/devices tailnet status)?`,
            ),
          );
          return;
        }
        // the socks typings carry a minimal Socket shape; at runtime
        // it is a real net.Socket, which is what ssh2 wants.
        resolvePromise(info.socket as unknown as Duplex);
      },
    );
  });
}

/**
 * run one command over ssh. the connection is opened fresh per call --
 * a persistent pool would hide a dead tailnet behind a stale socket.
 */
export async function runSsh(target: SshTarget, command: string, timeoutMs = 60_000): Promise<SshResult> {
  const sock = await dialSocks(target);
  const expected = hostFingerprint();
  if (!expected) {
    console.warn(
      '[device-ssh] MONITOR_SSH_HOST_FINGERPRINT is not set -- accepting any host key for ' +
        `${target.host}. set it to the laptop host key sha256 to pin it.`,
    );
  }
  const client = new Client();
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      client.end();
      reject(new SshError(`ssh to ${target.host} timed out after ${timeoutMs}ms (command: ${command.slice(0, 80)}).`));
    }, timeoutMs);
    const finish = (err: Error | null, result?: SshResult) => {
      clearTimeout(timer);
      client.end();
      if (err) reject(err);
      else resolvePromise(result!);
    };
    client.on('error', (err) => finish(new SshError(`ssh to ${target.host} failed: ${err.message}`)));
    client.on('ready', () => {
      client.exec(command, (err, stream: ClientChannel) => {
        if (err) {
          finish(new SshError(`ssh exec on ${target.host} failed: ${err.message}`));
          return;
        }
        let stdout = '';
        let stderr = '';
        stream.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
        });
        stream.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        stream.on('close', (code: number) => {
          finish(null, { code, stdout, stderr });
        });
      });
    });
    client.connect({
      sock,
      username: target.username,
      privateKey: sshPrivateKey(),
      readyTimeout: 20_000,
      hostVerifier: (key: string | Buffer) => {
        if (!expected) return true;
        // ssh2 hands over the RAW host public key blob here (not a
        // fingerprint string) unless hostHash is set -- so hash it
        // ourselves to the same sha256 base64 ssh-keygen -l prints, and
        // compare against the pin list. the pin may hold several
        // fingerprints (one per host key the laptop offers) -- any of
        // them is the laptop. the comparison ignores a "SHA256:" prefix
        // and base64 padding on either side.
        const presented = Buffer.isBuffer(key)
          ? normalizeFingerprint(createHash('sha256').update(key).digest('base64'))
          : normalizeFingerprint(key);
        const want = hostFingerprints().map(normalizeFingerprint);
        return want.includes(presented);
      },
    });
  });
}

/** powershell -EncodedCommand: the script rides as base64 utf-16le, no quoting anywhere. */
export function psEncoded(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export async function runPowerShell(target: SshTarget, script: string, timeoutMs = 60_000): Promise<SshResult> {
  return runSsh(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${psEncoded(script)}`, timeoutMs);
}

// ---------------------------------------------------------------------------
// live files on the laptop. the paths are per-device (user name varies);
// the api builds them from the device row. every script prints ONE json
// object on stdout and nothing else; a non-zero exit means the script
// threw, and stderr carries the reason (never a token).
// ---------------------------------------------------------------------------

export interface MinimaxLivePaths {
  /** C:\Users\<user>\.minimax\auth\prod\en\mcode-public */
  liveDir: string;
  /** C:\Users\<user>\AppData\Roaming\mainframe\accounts\minimax */
  poolDir: string;
}

function psStr(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

export function readLiveScript(paths: MinimaxLivePaths): string {
  return [
    '$ErrorActionPreference = "Stop"',
    `$live = ${psStr(paths.liveDir)}`,
    `$pool = ${psStr(paths.poolDir)}`,
    'function Read-B64($p) { if (-not (Test-Path -LiteralPath $p)) { return $null }; [Convert]::ToBase64String([IO.File]::ReadAllBytes($p)) }',
    '$out = @{',
    "  auth = Read-B64 (Join-Path $live 'auth.json')",
    "  state = Read-B64 (Join-Path $live 'auth-state.json')",
    "  current = Read-B64 (Join-Path $pool 'current.json')",
    '}',
    '$out | ConvertTo-Json -Compress',
  ].join('\n');
}

export interface LiveFilesRead {
  authB64: string | null;
  stateB64: string | null;
  currentB64: string | null;
}

export function parseLiveRead(stdout: string): LiveFilesRead {
  const parsed = JSON.parse(stdout) as { auth?: string | null; state?: string | null; current?: string | null };
  return { authB64: parsed.auth ?? null, stateB64: parsed.state ?? null, currentB64: parsed.current ?? null };
}

/**
 * install a credential into the live files, the same order the laptop
 * helper uses: credential first, then state, so the app never reads a
 * new state pointing at an old credential. writes are atomic renames
 * with a retry loop; the refresh staging file and the local-runtime
 * file are removed so the app does not resurrect a stale chain; the
 * files are re-read after a 600ms sleep and the join is verified.
 */
export function installLiveScript(
  paths: MinimaxLivePaths,
  credentialIn: MinimaxCredential,
  writtenGeneration: number,
): string {
  // the record generation must equal the state generation, or the app
  // sees the files as unjoined -- enforce it here, never trust the caller.
  const credential = { ...credentialIn, generation: writtenGeneration };
  const authJson = JSON.stringify({
    records: { [minimaxRecordKey(paths.liveDir.replace(/\\prod\\en\\mcode-public$/, ''))]: credential },
    schemaVersion: 1,
  });
  // the auth home is the live dir's ancestor: <user>\.minimax\auth.
  // liveDir is <user>\.minimax\auth\prod\en\mcode-public, so strip the suffix.
  const authB64 = Buffer.from(authJson, 'utf8').toString('base64');
  const stateJson = JSON.stringify({
    scopes: credential.scopes,
    storeKind: 'file',
    generation: writtenGeneration,
    schemaVersion: 2,
    status: 'authenticated',
    audience: credential.audience,
    clientId: credential.clientId,
    buildEnv: 'prod',
    expiresAtMs: credential.expiresAtMs,
    region: 'en',
  });
  const stateB64 = Buffer.from(stateJson, 'utf8').toString('base64');
  return [
    '$ErrorActionPreference = "Stop"',
    `$live = ${psStr(paths.liveDir)}`,
    `$authB64 = ${psStr(authB64)}`,
    `$stateB64 = ${psStr(stateB64)}`,
    `$writtenGen = ${writtenGeneration}`,
    'function Write-Atomic($bytes, $dest) {',
    '  $tmp = "$dest.tmp-" + [Guid]::NewGuid().ToString("N")',
    '  [IO.File]::WriteAllBytes($tmp, $bytes)',
    '  $ok = $false',
    '  for ($i = 0; $i -lt 20; $i++) {',
    '    try { Move-Item -LiteralPath $tmp -Destination $dest -Force -ErrorAction Stop; $ok = $true; break } catch { Start-Sleep -Milliseconds 100 }',
    '  }',
    '  if (-not $ok) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue; throw "atomic write failed for $dest" }',
    '}',
    'Write-Atomic ([Convert]::FromBase64String($authB64)) (Join-Path $live "auth.json")',
    'Write-Atomic ([Convert]::FromBase64String($stateB64)) (Join-Path $live "auth-state.json")',
    // staging files the app reads at boot -- a stale one resurrects the old chain
    "$dataDir = Split-Path (Split-Path (Split-Path $live))",
    "Remove-Item -LiteralPath (Join-Path $dataDir 'local-runtime.auth.json') -Force -ErrorAction SilentlyContinue",
    "$refreshDir = Join-Path $live 'refresh'",
    "if (Test-Path -LiteralPath $refreshDir) { Remove-Item -LiteralPath (Join-Path $refreshDir 'auth.json') -Force -ErrorAction SilentlyContinue }",
    'Start-Sleep -Milliseconds 600',
    "$auth = Get-Content (Join-Path $live 'auth.json') -Raw | ConvertFrom-Json",
    "$state = Get-Content (Join-Path $live 'auth-state.json') -Raw | ConvertFrom-Json",
    '$gen = [int]$state.generation',
    '$joined = $false; $loginEpoch = $null',
    'foreach ($k in @($auth.records.PSObject.Properties.Name)) {',
    '  $rec = $auth.records.$k',
    '  if ([int]$rec.generation -eq $gen) { $joined = $true; $loginEpoch = $rec.loginEpoch; break }',
    '}',
    '@{ signedIn = $joined; generation = $gen; loginEpoch = $loginEpoch; appRewrote = ($gen -ne $writtenGen) } | ConvertTo-Json -Compress',
  ].join('\n');
}

export interface InstallLiveResult {
  signedIn: boolean;
  generation: number;
  loginEpoch: string | null;
  appRewrote: boolean;
}

export function parseInstallResult(stdout: string): InstallLiveResult {
  const parsed = JSON.parse(stdout) as InstallLiveResult;
  return {
    signedIn: parsed.signedIn === true,
    generation: Number(parsed.generation),
    loginEpoch: parsed.loginEpoch ?? null,
    appRewrote: parsed.appRewrote === true,
  };
}

/** current.json: the pool dir's record of which profile is live. */
export function writeCurrentScript(paths: MinimaxLivePaths, email: string): string {
  const currentJson = JSON.stringify({
    updatedAt: new Date().toISOString(),
    service: 'MiniMax Code',
    profile: email,
    tool: 'minimax',
  });
  const b64 = Buffer.from(currentJson, 'utf8').toString('base64');
  return [
    '$ErrorActionPreference = "Stop"',
    `$pool = ${psStr(paths.poolDir)}`,
    `$b64 = ${psStr(b64)}`,
    'if (-not (Test-Path -LiteralPath $pool)) { New-Item -ItemType Directory -Path $pool -Force | Out-Null }',
    '$dest = Join-Path $pool "current.json"',
    '$tmp = "$dest.tmp-" + [Guid]::NewGuid().ToString("N")',
    '[IO.File]::WriteAllBytes($tmp, [Convert]::FromBase64String($b64))',
    'Move-Item -LiteralPath $tmp -Destination $dest -Force',
    '"ok"',
  ].join('\n');
}

/**
 * the auth lock, same protocol as the app and the helper: a directory
 * auth.lock.lock with an `update` marker whose mtime is the lock time.
 * a lock older than 30s is a crashed holder and is taken. the caller
 * holds the lock across ssh calls (the dir lives on the laptop disk),
 * so a crash on this side leaves a stale lock the next acquire clears.
 */
export function acquireLockScript(paths: MinimaxLivePaths): string {
  return [
    '$ErrorActionPreference = "Stop"',
    `$live = ${psStr(paths.liveDir)}`,
    "$lockDir = Join-Path $live 'auth.lock.lock'",
    '$staleMs = 30000',
    '$deadline = (Get-Date).AddSeconds(25)',
    'while ($true) {',
    '  if (-not (Test-Path -LiteralPath $lockDir)) {',
    '    try {',
    '      New-Item -ItemType Directory -Path $lockDir -Force -ErrorAction Stop | Out-Null',
    "      New-Item -ItemType File -Path (Join-Path $lockDir 'update') -Force -ErrorAction Stop | Out-Null",
    '      @{ acquired = $true } | ConvertTo-Json -Compress',
    '      exit 0',
    '    } catch { Start-Sleep -Milliseconds 250; continue }',
    '  }',
    "  $marker = Join-Path $lockDir 'update'",
    '  if (Test-Path -LiteralPath $marker) {',
    '    $age = ((Get-Date) - (Get-Item -LiteralPath $marker).LastWriteTime).TotalMilliseconds',
    '    if ($age -gt $staleMs) { Remove-Item -LiteralPath $lockDir -Recurse -Force -ErrorAction SilentlyContinue; continue }',
    '  }',
    '  if ((Get-Date) -gt $deadline) { throw "auth lock busy: another process holds it (not stale after 25s)." }',
    '  Start-Sleep -Milliseconds 250',
    '}',
  ].join('\n');
}

export function releaseLockScript(paths: MinimaxLivePaths): string {
  return [
    '$ErrorActionPreference = "Stop"',
    `$live = ${psStr(paths.liveDir)}`,
    "$lockDir = Join-Path $live 'auth.lock.lock'",
    'if (Test-Path -LiteralPath $lockDir) { Remove-Item -LiteralPath $lockDir -Recurse -Force }',
    '"ok"',
  ].join('\n');
}

/** capabilities probe: what the device can do for minimax work. */
export function probeScript(paths: MinimaxLivePaths, helperPath: string): string {
  return [
    '$ErrorActionPreference = "Stop"',
    `$live = ${psStr(paths.liveDir)}`,
    `$pool = ${psStr(paths.poolDir)}`,
    `$helper = ${psStr(helperPath)}`,
    '@{',
    "  minimaxLiveDir = Test-Path -LiteralPath $live",
    "  minimaxPoolDir = Test-Path -LiteralPath $pool",
    '  minimaxHelper = Test-Path -LiteralPath $helper',
    '  appRunning = [bool](Get-Process | Where-Object { $_.ProcessName -like "*MiniMax*" -or $_.ProcessName -like "*mcode*" })',
    '} | ConvertTo-Json -Compress',
  ].join('\n');
}

export interface DeviceCapabilities {
  minimaxLiveDir: boolean;
  minimaxPoolDir: boolean;
  minimaxHelper: boolean;
  appRunning: boolean;
}

export function parseProbe(stdout: string): DeviceCapabilities {
  const parsed = JSON.parse(stdout) as DeviceCapabilities;
  return {
    minimaxLiveDir: parsed.minimaxLiveDir === true,
    minimaxPoolDir: parsed.minimaxPoolDir === true,
    minimaxHelper: parsed.minimaxHelper === true,
    appRunning: parsed.appRunning === true,
  };
}

/** the minimax live-file paths on a windows device, from its ssh user. */
export function minimaxLivePathsForUser(username: string): MinimaxLivePaths {
  return {
    liveDir: `C:\\Users\\${username}\\.minimax\\auth\\prod\\en\\mcode-public`,
    poolDir: `C:\\Users\\${username}\\AppData\\Roaming\\mainframe\\accounts\\minimax`,
  };
}

/** probe what one device can do for minimax work, over ssh. the
 *  helper path is the laptop's -- a device without it cannot run the
 *  laptop helper verbs, but the cloud paths do not need the helper. */
export async function probeLiveCapabilities(device: {
  id: string;
  tailscaleIp: string | null;
  sshUser: string | null;
}): Promise<DeviceCapabilities> {
  if (!device.tailscaleIp || !device.sshUser) {
    throw new SshError(`device '${device.id}' has no tailnet ip or ssh user yet -- it has not joined the tailnet.`);
  }
  const target: SshTarget = { host: device.tailscaleIp, username: device.sshUser };
  const paths = minimaxLivePathsForUser(device.sshUser);
  const helperPath = `C:\\Users\\${device.sshUser}\\Downloads\\automata-private\\minimax.io\\minimax-account.ps1`;
  const res = await runPowerShell(target, probeScript(paths, helperPath), 30_000);
  if (res.code !== 0) {
    throw new SshError(
      `the capabilities probe on ${device.id} failed (${res.stderr.trim().slice(0, 200) || `exit ${res.code}`}) -- ssh reached the device but the probe failed; check the device is awake.`,
    );
  }
  return parseProbe(res.stdout);
}

/** one ssh round-trip: does the device answer, and as which host. */
export async function testDeviceSsh(device: {
  id: string;
  tailscaleIp: string | null;
  sshUser: string | null;
}): Promise<{ hostname: string }> {
  if (!device.tailscaleIp || !device.sshUser) {
    throw new SshError(`device '${device.id}' has no tailnet ip or ssh user yet -- it has not joined the tailnet.`);
  }
  const res = await runSsh({ host: device.tailscaleIp, username: device.sshUser }, 'hostname', 30_000);
  if (res.code !== 0) {
    throw new SshError(
      `ssh to ${device.id} failed (exit ${res.code}): ${res.stderr.trim().slice(0, 200)} -- check the device is on the tailnet and the monitor ssh key is in its authorized_keys.`,
    );
  }
  return { hostname: res.stdout.trim() };
}

/**
 * Create a standard `fetch` implementation that executes every HTTP call
 * over SSH from the target Tailnet device's own IP (via inline PowerShell
 * HttpClient, zero helper scripts on the device).
 */
export function createDeviceFetch(device: {
  id: string;
  tailscaleIp: string | null;
  sshUser: string | null;
}): typeof fetch {
  if (!device.tailscaleIp || !device.sshUser) {
    throw new SshError(`device '${device.id}' has no tailnet ip or ssh user yet -- it has not joined the tailnet.`);
  }
  const target: SshTarget = { host: device.tailscaleIp, username: device.sshUser };

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }
    const bodyText =
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof URLSearchParams
          ? init.body.toString()
          : '';

    const payloadB64 = Buffer.from(
      JSON.stringify({ url, method, headers, body: bodyText }),
      'utf8',
    ).toString('base64');

    const ps = [
      `$ErrorActionPreference = 'Stop'`,
      `$ProgressPreference = 'SilentlyContinue'`,
      `Add-Type -AssemblyName System.Net.Http`,
      `$req = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payloadB64}')) | ConvertFrom-Json`,
      `$handler = [System.Net.Http.HttpClientHandler]::new()`,
      `$client = [System.Net.Http.HttpClient]::new($handler)`,
      `$client.Timeout = [TimeSpan]::FromSeconds(25)`,
      `$msg = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::new($req.method), $req.url)`,
      `$ct = 'application/json'`,
      `foreach ($p in $req.headers.PSObject.Properties) {`,
      `  if ($p.Name -ieq 'content-type') { $ct = [string]$p.Value }`,
      `  else { [void]$msg.Headers.TryAddWithoutValidation($p.Name, [string]$p.Value) }`,
      `}`,
      `if ($req.method -ne 'GET' -and $req.method -ne 'HEAD') {`,
      `  $msg.Content = [System.Net.Http.StringContent]::new([string]$req.body, [System.Text.Encoding]::UTF8, $ct)`,
      `}`,
      `$resp = $client.SendAsync($msg).GetAwaiter().GetResult()`,
      `$respBytes = $resp.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()`,
      `$respCt = if ($resp.Content.Headers.ContentType) { $resp.Content.Headers.ContentType.ToString() } else { 'application/octet-stream' }`,
      `$out = @{ status = [int]$resp.StatusCode; contentType = $respCt; bodyB64 = [Convert]::ToBase64String($respBytes) } | ConvertTo-Json -Compress`,
      `$b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($out))`,
      `Write-Output "__HTTP_JSON__:$b64"`,
    ].join('\n');

    const res = await runPowerShell(target, ps, 35_000);
    if (res.code !== 0) {
      throw new SshError(
        `SSH HTTP relay on ${device.id} (${device.tailscaleIp}) failed (exit ${res.code}): ${res.stderr.trim().slice(0, 220)}`,
      );
    }
    const line = res.stdout
      .split(/\r?\n/)
      .find((l) => l.startsWith('__HTTP_JSON__:'));
    if (!line) {
      throw new SshError(
        `SSH HTTP relay on ${device.id} returned no payload: ${res.stdout.trim().slice(0, 200)}`,
      );
    }
    const parsed = JSON.parse(
      Buffer.from(line.slice('__HTTP_JSON__:'.length).trim(), 'base64').toString('utf8'),
    ) as { status: number; contentType?: string; bodyB64?: string; body?: string };

    const bodyBuf = parsed.bodyB64 !== undefined ? Buffer.from(parsed.bodyB64, 'base64') : Buffer.from(parsed.body ?? '', 'utf8');
    return new Response(bodyBuf, {
      status: parsed.status,
      headers: { 'content-type': parsed.contentType || 'application/octet-stream' },
    });
  }) as typeof fetch;
}

/**
 * Capture the primary screen of a Windows Tailnet device over SSH as PNG.
 * Uses inline PowerShell System.Drawing (zero helper files on the device).
 */
export async function captureDeviceScreen(device: {
  id: string;
  tailscaleIp: string | null;
  sshUser: string | null;
}): Promise<Buffer> {
  if (!device.tailscaleIp || !device.sshUser) {
    throw new SshError(`device '${device.id}' has no tailnet ip or ssh user yet -- it has not joined the tailnet.`);
  }
  const ps = [
    `$ErrorActionPreference = 'Stop'`,
    `Add-Type -AssemblyName System.Windows.Forms`,
    `Add-Type -AssemblyName System.Drawing`,
    `$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds`,
    `$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)`,
    `$g = [System.Drawing.Graphics]::FromImage($bmp)`,
    `$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)`,
    `$ms = New-Object System.IO.MemoryStream`,
    `$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)`,
    `$b64 = [Convert]::ToBase64String($ms.ToArray())`,
    `$g.Dispose(); $bmp.Dispose(); $ms.Dispose()`,
    `Write-Output "__PNG__:$b64"`,
  ].join('\n');

  const res = await runPowerShell({ host: device.tailscaleIp, username: device.sshUser }, ps, 20_000);
  if (res.code !== 0) {
    throw new SshError(
      `screen capture on ${device.id} failed (exit ${res.code}): ${res.stderr.trim().slice(0, 200)}`,
    );
  }
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('__PNG__:'));
  if (!line) {
    throw new SshError(`screen capture on ${device.id} returned no image`);
  }
  return Buffer.from(line.slice('__PNG__:'.length).trim(), 'base64');
}

/**
 * Capture an Android phone screen attached via ADB (USB or wireless ADB over
 * Tailnet) to a Windows Tailnet host (e.g. laptop-main) over SSH.
 */
export async function captureAndroidScreen(hostDevice: {
  id: string;
  tailscaleIp: string | null;
  sshUser: string | null;
}): Promise<Buffer> {
  if (!hostDevice.tailscaleIp || !hostDevice.sshUser) {
    throw new SshError(`host device '${hostDevice.id}' has no tailnet ip or ssh user yet.`);
  }
  const ps = [
    `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'`,
    `$adb = (Get-Command adb -ErrorAction SilentlyContinue).Source`,
    `if (-not $adb) { $adb = 'C:\\Users\\Admin\\scoop\\apps\\android-clt\\current\\platform-tools\\adb.exe' }`,
    `if (-not (Test-Path $adb)) { throw 'adb not found on host device' }`,
    `$devs = (& $adb devices | Select-String '\\tdevice$')`,
    `if (-not $devs) { throw 'no Android device attached via USB or wireless ADB (run adb connect <phone-ip>:5555)' }`,
    `$tmp = Join-Path $env:TEMP 'jarvis-phone-cap.png'`,
    `cmd /c "\`"$adb\`" exec-out screencap -p > \`"$tmp\`""`,
    `if (-not (Test-Path $tmp) -or (Get-Item $tmp).Length -lt 100) { throw 'adb screencap returned empty output' }`,
    `$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($tmp))`,
    `Write-Output "__PNG__:$b64"`,
  ].join('\n');

  const res = await runPowerShell({ host: hostDevice.tailscaleIp, username: hostDevice.sshUser }, ps, 20_000);
  if (res.code !== 0) {
    throw new SshError(res.stderr.trim().slice(0, 260) || `adb screencap failed (exit ${res.code})`);
  }
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('__PNG__:'));
  if (!line) {
    throw new SshError(`adb screencap on ${hostDevice.id} returned no image`);
  }
  return Buffer.from(line.slice('__PNG__:'.length).trim(), 'base64');
}

const remoteBaseCache = new Map<string, { at: number; value: string | null }>();

/**
 * Read a section's SECTION_<ID>_BASE value from the monitor .env on any online
 * Tailnet workstation (no hardcoded tab IDs or device names).
 */
export async function readRemoteSectionBase(
  device: { id: string; tailscaleIp: string | null; sshUser: string | null },
  baseEnvKey: string,
): Promise<string | null> {
  if (!device.tailscaleIp || !device.sshUser) {
    throw new SshError(`device '${device.id}' has no tailnet ip or ssh user`);
  }
  const cacheKey = `${device.id}:${baseEnvKey}`;
  const cached = remoteBaseCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 60_000) return cached.value;

  const ps = [
    `$ErrorActionPreference = 'Stop'`,
    `$envPath = Join-Path $env:USERPROFILE 'Downloads\\automata-private\\monitor\\apps\\api\\.env'`,
    `if (-not (Test-Path $envPath)) { Write-Output '__VAL__:'; exit 0 }`,
    `$line = Get-Content $envPath | Where-Object { $_ -match '^${baseEnvKey}=' } | Select-Object -First 1`,
    `$val = if ($line) { ($line -replace '^${baseEnvKey}=', '').Trim().Trim('"').Trim("'") } else { '' }`,
    `Write-Output "__VAL__:$val"`,
  ].join('\n');

  const res = await runPowerShell({ host: device.tailscaleIp, username: device.sshUser }, ps, 15_000);
  if (res.code !== 0) {
    throw new SshError(res.stderr.trim().slice(0, 200) || `failed reading ${baseEnvKey} on ${device.id}`);
  }
  const matchLine = res.stdout.split(/\r?\n/).find((l) => l.startsWith('__VAL__:'));
  const val = matchLine ? matchLine.slice('__VAL__:'.length).trim() : '';
  const finalVal = val ? val.replace(/\/+$/, '') : null;
  remoteBaseCache.set(cacheKey, { at: Date.now(), value: finalVal });
  return finalVal;
}

export interface RemoteLogResult {
  path: string;
  lines: string[];
  nextOffset: number;
  size: number;
  truncated: boolean;
  reset: boolean;
  proc:
    | { running: boolean; needle: string; count: number; pids: number[] }
    | { error: string; fix: string };
}

/**
 * Tail a section's log file and check its process needle on any online Tailnet
 * workstation by reading SECTION_<ID>_LOG and SECTION_<ID>_PROC from that
 * device's monitor/apps/api/.env. Zero hardcoded tab IDs or device names.
 */
export async function readRemoteSectionLog(
  device: { id: string; tailscaleIp: string | null; sshUser: string | null },
  logEnvKey: string,
  procEnvKey: string,
  since: number | null,
  maxLines = 200,
): Promise<RemoteLogResult> {
  if (!device.tailscaleIp || !device.sshUser) {
    throw new SshError(`device '${device.id}' has no tailnet ip or ssh user`);
  }
  const sinceVal = since !== null && Number.isFinite(since) && since >= 0 ? Math.floor(since) : -1;
  const ps = [
    `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'`,
    `$ep=Join-Path $env:USERPROFILE 'Downloads\\automata-private\\monitor\\apps\\api\\.env'`,
    `if(!(Test-Path $ep)){throw "missing $ep"}`,
    `$el=Get-Content $ep`,
    `function fv($k){$l=$el|?{$_-match"^$k="}|select -First 1;if($l){($l-replace"^$k=",'').Trim().Trim('"').Trim("'")}else{''}}`,
    `$lp=fv '${logEnvKey}';$nd=fv '${procEnvKey}'`,
    `function eo($o){Write-Output ('__LOG__:'+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($o|ConvertTo-Json -Compress -Depth 5))))}`,
    `if(!$lp){eo @{error="${logEnvKey} not set on ${device.id}"};exit 0}`,
    `if($nd){$wn=$nd.Replace('\\','\\\\').Replace("'","\\'").Replace('%','[%]').Replace('_','[_]');$h=@(Get-CimInstance Win32_Process -Property ProcessId,CommandLine -Filter "CommandLine LIKE '%$wn%'"|?{$_.CommandLine-and$_.CommandLine.IndexOf($nd,5)-ge 0});$po=@{running=($h.Count-gt 0);needle=$nd;count=$h.Count;pids=@($h|%{[int]$_.ProcessId})}}else{$po=@{error="${procEnvKey} not set";fix="set ${procEnvKey} in $ep"}}`,
    `if(!(Test-Path $lp)){eo @{missing=$true;path=$lp;proc=$po};exit 0}`,
    `$fs=[IO.File]::Open($lp,3,1,3);try{$sz=[int64]$fs.Length;$sn=[int64]${sinceVal};$rs=$false;$tr=$false;$ol=@();if($sn-ge 0-and$sn-le $sz){$off=$sn}else{if($sn-gt $sz){$rs=$true};$off=[Math]::Max([int64]0,$sz-65536)};[void]$fs.Seek($off,0);$t=([IO.StreamReader]::new($fs,[Text.Encoding]::UTF8)).ReadToEnd();if($t.Length-gt 0){$all=@($t-split"\r?\n"|?{$_-ne''});if($sn-ge 0-and$sn-le $sz){$ol=$all}else{$tr=($off-gt 0-or$all.Count-gt ${maxLines});$ol=@($all|select -Last ${maxLines})}}}finally{$fs.Dispose()}`,
    `eo @{path=$lp;lines=$ol;nextOffset=$sz;size=$sz;truncated=$tr;reset=$rs;proc=$po}`,
  ].join(';');

  const res = await runPowerShell({ host: device.tailscaleIp, username: device.sshUser }, ps, 20_000);
  if (res.code !== 0) {
    throw new SshError(res.stderr.trim().slice(0, 260) || `failed reading log on ${device.id}`);
  }
  const line = res.stdout.split(/\r?\n/).find((l) => l.startsWith('__LOG__:'));
  if (!line) throw new SshError(`remote log read on ${device.id} returned no payload`);
  const parsed = JSON.parse(Buffer.from(line.slice('__LOG__:'.length).trim(), 'base64').toString('utf8')) as Record<string, unknown>;
  if (typeof parsed['error'] === 'string') {
    throw new SshError(parsed['error']);
  }
  if (parsed['missing'] === true) {
    throw new SshError(`log file ${String(parsed['path'])} does not exist yet on ${device.id}`);
  }
  return {
    path: String(parsed['path']),
    lines: Array.isArray(parsed['lines']) ? parsed['lines'].map(String) : [],
    nextOffset: Number(parsed['nextOffset'] ?? 0),
    size: Number(parsed['size'] ?? 0),
    truncated: Boolean(parsed['truncated']),
    reset: Boolean(parsed['reset']),
    proc: parsed['proc'] as RemoteLogResult['proc'],
  };
}

/** Run `adb shell <cmd>` directly over SSH on a Windows/Linux workstation (no PowerShell overhead). */
export async function runAndroidAdbShellOverSsh(
  hostDevice: { id: string; tailscaleIp: string | null; sshUser: string | null },
  shellCmd: string,
  timeoutMs = 15_000,
): Promise<string> {
  if (!hostDevice.tailscaleIp || !hostDevice.sshUser) {
    throw new SshError(`host device '${hostDevice.id}' has no tailnet ip or ssh user`);
  }
  const res = await runSsh(
    { host: hostDevice.tailscaleIp, username: hostDevice.sshUser },
    `adb shell ${shellCmd}`,
    timeoutMs,
  );
  if (res.code !== 0) {
    throw new SshError(
      (res.stderr.trim() || res.stdout.trim()).slice(0, 220) ||
        `adb shell failed on ${hostDevice.id} (exit ${res.code})`,
    );
  }
  return res.stdout;
}

/**
 * Stream raw H.264 NALUs from an Android phone attached via USB ADB on a
 * Tailnet workstation straight over SSH stdout (zero PowerShell, zero base64,
 * zero PNG temp files). Returns a stop() function.
 */
export function streamAndroidH264OverSsh(
  hostDevice: { id: string; tailscaleIp: string | null; sshUser: string | null },
  sizeArg: string,
  onChunk: (chunk: Buffer) => void,
  onDone: (err: Error | null) => void,
): () => void {
  if (!hostDevice.tailscaleIp || !hostDevice.sshUser) {
    queueMicrotask(() => onDone(new SshError(`host device '${hostDevice.id}' has no tailnet ip or ssh user`)));
    return () => {};
  }
  let stopped = false;
  let finished = false;
  let client: Client | null = null;
  let stream: ClientChannel | null = null;

  const finish = (err: Error | null) => {
    if (finished) return;
    finished = true;
    try {
      stream?.close();
    } catch {
      // ignore
    }
    try {
      client?.end();
    } catch {
      // ignore
    }
    onDone(err);
  };

  void (async () => {
    try {
      const target: SshTarget = { host: hostDevice.tailscaleIp!, username: hostDevice.sshUser! };
      const sock = await dialSocks(target);
      if (stopped) {
        sock.destroy();
        return;
      }
      const expected = hostFingerprint();
      const c = new Client();
      client = c;
      c.on('error', (err) => finish(new SshError(`ssh h264 stream to ${hostDevice.id} failed: ${err.message}`)));
      c.on('ready', () => {
        if (stopped) {
          finish(null);
          return;
        }
        const cmd = `adb exec-out screenrecord --output-format=h264 --bit-rate=1500000 --size=${sizeArg} -`;
        c.exec(cmd, (err, ch: ClientChannel) => {
          if (err) {
            finish(new SshError(`ssh h264 exec on ${hostDevice.id} failed: ${err.message}`));
            return;
          }
          stream = ch;
          let stderr = '';
          ch.on('data', (chunk: Buffer) => {
            if (!stopped && chunk.length > 0) onChunk(chunk);
          });
          ch.stderr.on('data', (d: Buffer) => {
            stderr += d.toString('utf8');
          });
          ch.on('close', (code: number) => {
            if (stopped || code === 0) finish(null);
            else finish(new SshError(stderr.trim().slice(0, 220) || `adb screenrecord exited ${code} on ${hostDevice.id}`));
          });
        });
      });
      c.connect({
        sock,
        username: target.username,
        privateKey: sshPrivateKey(),
        readyTimeout: 15_000,
        hostVerifier: (key: string | Buffer) => {
          if (!expected) return true;
          const presented = Buffer.isBuffer(key)
            ? normalizeFingerprint(createHash('sha256').update(key).digest('base64'))
            : normalizeFingerprint(key);
          return hostFingerprints().map(normalizeFingerprint).includes(presented);
        },
      });
    } catch (e) {
      finish(e instanceof Error ? e : new SshError(String(e)));
    }
  })();

  return () => {
    stopped = true;
    finish(null);
  };
}
