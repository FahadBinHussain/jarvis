import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { AgentsSyncPayload, AgentsSyncRun } from './agents-sync.js';
import { AgentsSyncError } from './agents-sync.js';
import { listDevices, type DeviceRow } from './devices.js';
import { runPowerShell, type SshTarget } from './device-ssh.js';

const NON_WORKSTATION_RE = /^(wopr|lumen-|cue-|muse|xiaomi|android|pixel|samsung)/i;

export async function listOnlineWorkstations(): Promise<DeviceRow[]> {
  const { devices } = await listDevices();
  return devices.filter(
    (d) =>
      d.online === true &&
      Boolean(d.tailscaleIp) &&
      Boolean(d.sshUser) &&
      !NON_WORKSTATION_RE.test(d.name),
  );
}

function sshTargetFor(dev: DeviceRow): SshTarget {
  if (!dev.tailscaleIp || !dev.sshUser) {
    throw new AgentsSyncError(
      `device '${dev.name}' has no tailnet ip or ssh user configured`,
      'configure tailscaleIp and sshUser in the devices table.',
    );
  }
  return { host: dev.tailscaleIp, username: dev.sshUser };
}

function cleanCliXml(raw: string): string {
  const errLines: string[] = [];
  const errRe = /<S S="Error">([\s\S]*?)<\/S>/g;
  let m: RegExpExecArray | null;
  while ((m = errRe.exec(raw)) !== null) {
    errLines.push(m[1]!.replace(/_x000D__x000A_/g, '\n').replace(/_x000A_/g, '\n'));
  }
  if (errLines.length > 0) return errLines.join('').trim();
  return raw
    .replace(/#< CLIXML[\r\n]*<Objs[\s\S]*?<\/Objs>/g, '')
    .trim();
}

function runCompressedPowerShell(dev: DeviceRow, script: string, timeoutMs: number) {
  const gzB64 = gzipSync(Buffer.from(script, 'utf8')).toString('base64');
  const loader = `$ms=[IO.MemoryStream]::new([Convert]::FromBase64String('${gzB64}'));$gz=[IO.Compression.GzipStream]::new($ms,[IO.Compression.CompressionMode]::Decompress);$sr=[IO.StreamReader]::new($gz,[Text.Encoding]::UTF8);$c=$sr.ReadToEnd();Invoke-Expression $c`;
  return runPowerShell(sshTargetFor(dev), loader, timeoutMs);
}

/** Shared PowerShell snippet to locate monitor/.env or default AGENTS.md + skills paths on a workstation. */
const PS_RESOLVE_PATHS = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$apiCandidates = @(
  (Join-Path $env:USERPROFILE 'Downloads\\jarvis\\apps\\api'),
  (Join-Path $env:USERPROFILE 'Downloads\\automata-private\\monitor\\apps\\api')
)
$apiDir = $apiCandidates | Where-Object { (Test-Path -LiteralPath (Join-Path $_ 'node_modules\\.bin\\tsx.cmd')) -and (Test-Path -LiteralPath (Join-Path $_ '.env')) } | Select-Object -First 1
if (-not $apiDir) {
  $apiDir = $apiCandidates | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'node_modules\\.bin\\tsx.cmd') } | Select-Object -First 1
}
if (-not $apiDir) {
  $apiDir = $apiCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
if (-not $apiDir) { $apiDir = $apiCandidates[0] }
$envFile = Join-Path $apiDir '.env'
$cfg = @{}
if (Test-Path -LiteralPath $envFile) {
  foreach ($line in Get-Content -LiteralPath $envFile) {
    $t = $line.Trim()
    if (-not $t -or $t.StartsWith('#') -or -not $t.Contains('=')) { continue }
    $idx = $t.IndexOf('=')
    $k = $t.Substring(0, $idx).Trim()
    $v = $t.Substring($idx + 1).Trim().Trim('"').Trim("'")
    if ($k.StartsWith('SECTION_AGENTS_MD_')) {
      $cfg[$k] = $v
      [Environment]::SetEnvironmentVariable($k, $v, 'Process')
    }
  }
}
$src = if ($cfg['SECTION_AGENTS_MD_SOURCE']) { $cfg['SECTION_AGENTS_MD_SOURCE'] } else { Join-Path $env:USERPROFILE 'AGENTS.md' }
$skillsRoot = if ($cfg['SECTION_AGENTS_MD_SKILLS_ROOT']) { $cfg['SECTION_AGENTS_MD_SKILLS_ROOT'] } else { Join-Path $env:USERPROFILE '.agents\\skills' }
$script = if ($cfg['SECTION_AGENTS_MD_SCRIPT']) { $cfg['SECTION_AGENTS_MD_SCRIPT'] } else { Join-Path $env:USERPROFILE 'Downloads\\automata-private\\openai.com\\agent-rules-sync.ps1' }
$stateFile = if ($cfg['SECTION_AGENTS_MD_STATE']) { $cfg['SECTION_AGENTS_MD_STATE'] } else { 'C:\\tmp\\monitor\\agents-sync-state.json' }
if (-not $cfg['SECTION_AGENTS_MD_SOURCE']) { [Environment]::SetEnvironmentVariable('SECTION_AGENTS_MD_SOURCE', $src, 'Process') }
if (-not $cfg['SECTION_AGENTS_MD_SKILLS_ROOT']) { [Environment]::SetEnvironmentVariable('SECTION_AGENTS_MD_SKILLS_ROOT', $skillsRoot, 'Process') }
if (-not $cfg['SECTION_AGENTS_MD_SCRIPT']) { [Environment]::SetEnvironmentVariable('SECTION_AGENTS_MD_SCRIPT', $script, 'Process') }
if (-not $cfg['SECTION_AGENTS_MD_STATE']) { [Environment]::SetEnvironmentVariable('SECTION_AGENTS_MD_STATE', $stateFile, 'Process') }
`;

export async function readRemoteAgentsSync(dev: DeviceRow): Promise<AgentsSyncPayload & { device: string }> {
  const ps = `
${PS_RESOLVE_PATHS}
if (-not (Test-Path -LiteralPath $apiDir)) {
  throw "monitor api directory not found at $apiDir"
}
$tsx = Join-Path $apiDir 'node_modules\\.bin\\tsx.cmd'
if (-not (Test-Path -LiteralPath $tsx)) {
  throw "tsx not found at $tsx -- run pnpm install in monitor/apps/api"
}
Set-Location -LiteralPath $apiDir
$tmpTs = Join-Path $apiDir ('.jarvis-agents-sync-' + $PID + '.ts')
try {
  $js = "import { loadAgentsSyncConfig, readAgentsSync } from './src/agents-sync.ts'; const r = await readAgentsSync(loadAgentsSyncConfig()); process.stdout.write(JSON.stringify(r));"
  [System.IO.File]::WriteAllText($tmpTs, $js, [System.Text.UTF8Encoding]::new($false))
  $out = & $tsx $tmpTs 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw ("remote readAgentsSync failed: " + ($out -join "\`n"))
  }
  $out -join ""
} finally {
  Remove-Item -LiteralPath $tmpTs -Force -ErrorAction SilentlyContinue
}
`;
  const res = await runCompressedPowerShell(dev, ps, 25_000);
  if (res.code !== 0) {
    const errText = cleanCliXml(res.stderr) || cleanCliXml(res.stdout) || `exit ${res.code}`;
    throw new AgentsSyncError(
      `reading AGENTS.md sync on ${dev.name} failed: ${errText}`,
      `check SSH and monitor/apps/api/.env on ${dev.name}.`,
    );
  }
  const raw = res.stdout.trim();
  const jsonStart = raw.indexOf('{');
  if (jsonStart < 0) {
    throw new AgentsSyncError(
      `${dev.name} returned non-JSON from agents-sync probe: ${raw.slice(0, 200)}`,
      `check monitor/apps/api on ${dev.name}.`,
    );
  }
  const parsed = JSON.parse(raw.slice(jsonStart)) as AgentsSyncPayload;
  return { ...parsed, device: dev.name };
}

export interface AgentsMdContentPayload {
  readonly ok: true;
  readonly device: string;
  readonly path: string;
  readonly content: string;
  readonly bytes: number;
  readonly lines: number;
  readonly sha256: string;
  readonly modifiedAt: string;
}

export async function readRemoteAgentsMdContent(dev: DeviceRow): Promise<AgentsMdContentPayload> {
  const ps = `
${PS_RESOLVE_PATHS}
if (-not (Test-Path -LiteralPath $src)) {
  throw "AGENTS.md not found at $src"
}
$raw = [System.IO.File]::ReadAllBytes($src)
$fi = Get-Item -LiteralPath $src
$obj = @{
  path = $src
  b64 = [Convert]::ToBase64String($raw)
  modifiedAt = $fi.LastWriteTimeUtc.ToString('o')
}
$obj | ConvertTo-Json -Compress
`;
  const res = await runCompressedPowerShell(dev, ps, 15_000);
  if (res.code !== 0) {
    throw new AgentsSyncError(
      `reading AGENTS.md on ${dev.name} failed: ${(res.stderr || res.stdout).trim()}`,
      `verify SECTION_AGENTS_MD_SOURCE exists on ${dev.name}.`,
    );
  }
  const parsed = JSON.parse(res.stdout.trim()) as { path: string; b64: string; modifiedAt: string };
  const buf = Buffer.from(parsed.b64, 'base64');
  const content = buf.toString('utf8');
  const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return {
    ok: true,
    device: dev.name,
    path: parsed.path,
    content,
    bytes: buf.byteLength,
    lines,
    sha256,
    modifiedAt: parsed.modifiedAt,
  };
}

export interface RemoteDeviceSyncResult {
  readonly device: string;
  readonly ok: boolean;
  readonly path?: string;
  readonly bytes?: number;
  readonly exitCode: number | null;
  readonly detail: string;
  readonly output: string;
}

export async function runRemoteAgentsSync(
  devices: readonly DeviceRow[],
  includeMuse: boolean,
): Promise<AgentsSyncRun & { results: RemoteDeviceSyncResult[] }> {
  const results = await Promise.all(
    devices.map(async (dev): Promise<RemoteDeviceSyncResult> => {
      const ps = `
${PS_RESOLVE_PATHS}
if (-not (Test-Path -LiteralPath $script)) {
  throw "sync script not found at $script"
}
$args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script, '-Once')
if (${includeMuse ? '$false' : '$true'}) { $args += '-SkipMuse' }
& pwsh @args
exit $LASTEXITCODE
`;
      try {
        const res = await runCompressedPowerShell(dev, ps, includeMuse ? 240_000 : 120_000);
        const output = `${res.stdout}\n${res.stderr}`.trim();
        return {
          device: dev.name,
          ok: res.code === 0,
          exitCode: res.code,
          detail:
            res.code === 0
              ? `${dev.name}: synced all tools${includeMuse ? ' (Muse included)' : ''}`
              : `${dev.name}: sync script exited ${res.code}`,
          output,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          device: dev.name,
          ok: false,
          exitCode: null,
          detail: `${dev.name}: ${msg}`,
          output: msg,
        };
      }
    }),
  );

  const allOk = results.length > 0 && results.every((r) => r.ok);
  return {
    ok: allOk,
    exitCode: allOk ? 0 : 1,
    output: results.map((r) => `[${r.device}] ${r.output}`).join('\n\n'),
    detail: results.map((r) => r.detail).join(' | '),
    includeMuse,
    results,
  };
}

export async function writeAndSyncRemoteAgentsMd(
  devices: readonly DeviceRow[],
  content: string,
  includeMuse: boolean,
): Promise<{ ok: boolean; results: RemoteDeviceSyncResult[]; detail: string }> {
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  const results = await Promise.all(
    devices.map(async (dev): Promise<RemoteDeviceSyncResult> => {
      const ps = `
${PS_RESOLVE_PATHS}
$bytes = [Convert]::FromBase64String('${b64}')
$dir = Split-Path -Parent $src
if ($dir -and -not (Test-Path -LiteralPath $dir)) {
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
}
$tmp = "$src.jarvis.tmp"
[System.IO.File]::WriteAllBytes($tmp, $bytes)
Move-Item -LiteralPath $tmp -Destination $src -Force
if (-not (Test-Path -LiteralPath $script)) {
  throw "wrote $src ($($bytes.Length) bytes), but sync script not found at $script"
}
$args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $script, '-Once')
if (${includeMuse ? '$false' : '$true'}) { $args += '-SkipMuse' }
& pwsh @args
$code = $LASTEXITCODE
Write-Output ("SAVED_PATH=" + $src + " SAVED_BYTES=" + $bytes.Length)
exit $code
`;
      try {
        const res = await runCompressedPowerShell(dev, ps, includeMuse ? 240_000 : 120_000);
        const output = `${res.stdout}\n${res.stderr}`.trim();
        return {
          device: dev.name,
          ok: res.code === 0,
          bytes: Buffer.byteLength(content, 'utf8'),
          exitCode: res.code,
          detail:
            res.code === 0
              ? `${dev.name}: saved AGENTS.md (${Buffer.byteLength(content, 'utf8')} bytes) & synced all tools`
              : `${dev.name}: saved AGENTS.md, but sync script exited ${res.code}`,
          output,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          device: dev.name,
          ok: false,
          exitCode: null,
          detail: `${dev.name}: ${msg}`,
          output: msg,
        };
      }
    }),
  );

  const allOk = results.length > 0 && results.every((r) => r.ok);
  return {
    ok: allOk,
    results,
    detail: results.map((r) => r.detail).join(' | '),
  };
}

// ---- Skills management across devices & tools ------------------------------

export interface SkillEntry {
  readonly name: string;
  readonly description: string;
  readonly bytes: number;
  readonly hasFrontmatter: boolean;
  readonly modifiedAt: string;
}

export interface ToolSkillSupport {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly verdict: 'linked' | 'native' | 'link-broken' | 'not-installed';
  readonly detail: string;
}

export interface SkillsOverviewPayload {
  readonly ok: true;
  readonly device: string;
  readonly workstations: readonly string[];
  readonly skillsRoot: string;
  readonly skills: readonly SkillEntry[];
  readonly toolLinks: readonly ToolSkillSupport[];
}

export function validateSkillName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
    throw new AgentsSyncError(
      `invalid skill name '${raw}'`,
      'use lowercase letters, numbers, hyphens, or underscores (1-64 chars).',
    );
  }
  return name;
}

/** Ensure YAML frontmatter exists so tools like MiniMax Code, Qoder, Kiro, Trae, Antigravity parse it cleanly. */
export function normalizeSkillMarkdown(name: string, rawContent: string): string {
  const trimmed = rawContent.replace(/^\uFEFF/, '');
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(trimmed)) {
    return trimmed;
  }
  const firstHeading = trimmed
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .find((l) => l.length > 0);
  const desc = (firstHeading || `${name} skill`).replace(/"/g, '\\"').slice(0, 180);
  return `---\nname: ${name}\ndescription: "${desc}"\n---\n\n${trimmed}`;
}

export async function readRemoteSkillsOverview(
  dev: DeviceRow,
  workstations: readonly string[],
): Promise<SkillsOverviewPayload> {
  const ps = `
${PS_RESOLVE_PATHS}
if (-not (Test-Path -LiteralPath $skillsRoot)) {
  New-Item -ItemType Directory -Path $skillsRoot -Force | Out-Null
}
$skills = @()
foreach ($dir in Get-ChildItem -LiteralPath $skillsRoot -Directory -ErrorAction SilentlyContinue) {
  $md = Join-Path $dir.FullName 'SKILL.md'
  if (-not (Test-Path -LiteralPath $md)) {
    $md = Join-Path $dir.FullName 'skill.md'
  }
  if (-not (Test-Path -LiteralPath $md)) { continue }
  $raw = [System.IO.File]::ReadAllText($md, [System.Text.UTF8Encoding]::new($false))
  $fi = Get-Item -LiteralPath $md
  $hasFm = $raw -match '(?s)^---\\r?\\n(.*?)\\r?\\n---'
  $desc = ''
  if ($hasFm) {
    $fm = $Matches[1]
    if ($fm -match '(?m)^description:\\s*(.+)$') {
      $desc = $Matches[1].Trim().Trim('"').Trim("'")
    }
  }
  if (-not $desc) {
    foreach ($ln in ($raw -split '\\r?\\n')) {
      $c = ($ln -replace '^#+\\s*', '').Trim()
      if ($c -and $c -ne '---') { $desc = $c; break }
    }
  }
  $skills += [pscustomobject]@{
    name = $dir.Name
    description = $desc
    bytes = [int]$fi.Length
    hasFrontmatter = [bool]$hasFm
    modifiedAt = $fi.LastWriteTimeUtc.ToString('o')
  }
}

# Generalized tool skill detection matrix (matches agent-rules-sync.ps1 + native hubs)
$specs = @(
  @{ id = 'agents-hub'; label = 'Unified Hub (~/.agents/skills)'; path = $skillsRoot; native = $true },
  @{ id = 'minimax-skills'; label = 'MiniMax Code'; path = (Join-Path $env:USERPROFILE '.minimax\\skills'); native = $false },
  @{ id = 'qoder-skills'; label = 'Qoder'; path = (Join-Path $env:USERPROFILE '.qoder\\skills'); native = $false },
  @{ id = 'kiro-skills'; label = 'Kiro'; path = (Join-Path $env:USERPROFILE '.kiro\\skills'); native = $false },
  @{ id = 'trae-skills'; label = 'Trae'; path = (Join-Path $env:USERPROFILE '.trae\\skills'); native = $false },
  @{ id = 'adcode-skills'; label = 'ADCode'; path = (Join-Path $env:USERPROFILE '.adcode\\skills'); native = $false },
  @{ id = 'zcode-skills'; label = 'ZCode'; path = (Join-Path $env:USERPROFILE '.zcode\\skills'); native = $false },
  @{ id = 'antigravity-skills'; label = 'Antigravity (builtin)'; path = (Join-Path $env:USERPROFILE '.gemini\\antigravity\\skills'); native = $true }
)
$links = @()
foreach ($sp in $specs) {
  $p = $sp.path
  $parent = Split-Path -Parent $p
  if (-not (Test-Path -LiteralPath $p)) {
    $verdict = if (Test-Path -LiteralPath $parent) { 'link-broken' } else { 'not-installed' }
    $detail = if ($verdict -eq 'link-broken') { 'app folder exists, skills link missing' } else { 'app not installed' }
  } elseif ($sp.native) {
    $verdict = 'native'
    $detail = 'reads directory directly'
  } else {
    $item = Get-Item -LiteralPath $p -Force
    $isReparse = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
    if ($isReparse) {
      $verdict = 'linked'
      $detail = "junction -> $skillsRoot"
    } else {
      $verdict = 'link-broken'
      $detail = 'regular directory (not linked to unified hub)'
    }
  }
  $links += [pscustomobject]@{
    id = $sp.id
    label = $sp.label
    path = $p
    verdict = $verdict
    detail = $detail
  }
}

[pscustomobject]@{
  skillsRoot = $skillsRoot
  skills = ($skills | Sort-Object name)
  toolLinks = $links
} | ConvertTo-Json -Depth 6 -Compress
`;
  const res = await runCompressedPowerShell(dev, ps, 20_000);
  if (res.code !== 0) {
    throw new AgentsSyncError(
      `reading skills on ${dev.name} failed: ${(res.stderr || res.stdout).trim()}`,
      `check SSH and ~/.agents/skills on ${dev.name}.`,
    );
  }
  const parsed = JSON.parse(res.stdout.trim()) as {
    skillsRoot: string;
    skills: SkillEntry[] | SkillEntry;
    toolLinks: ToolSkillSupport[] | ToolSkillSupport;
  };
  const skills = Array.isArray(parsed.skills) ? parsed.skills : parsed.skills ? [parsed.skills] : [];
  const toolLinks = Array.isArray(parsed.toolLinks) ? parsed.toolLinks : parsed.toolLinks ? [parsed.toolLinks] : [];
  return {
    ok: true,
    device: dev.name,
    workstations,
    skillsRoot: parsed.skillsRoot,
    skills,
    toolLinks,
  };
}

export async function readRemoteSkillContent(
  dev: DeviceRow,
  rawName: string,
): Promise<{ ok: true; device: string; name: string; path: string; content: string; bytes: number }> {
  const name = validateSkillName(rawName);
  const ps = `
${PS_RESOLVE_PATHS}
$md = Join-Path (Join-Path $skillsRoot '${name}') 'SKILL.md'
if (-not (Test-Path -LiteralPath $md)) {
  $md = Join-Path (Join-Path $skillsRoot '${name}') 'skill.md'
}
if (-not (Test-Path -LiteralPath $md)) {
  throw "skill '${name}' not found under $skillsRoot"
}
$raw = [System.IO.File]::ReadAllBytes($md)
[pscustomobject]@{
  path = $md
  b64 = [Convert]::ToBase64String($raw)
} | ConvertTo-Json -Compress
`;
  const res = await runCompressedPowerShell(dev, ps, 15_000);
  if (res.code !== 0) {
    throw new AgentsSyncError(
      `reading skill '${name}' on ${dev.name} failed: ${(res.stderr || res.stdout).trim()}`,
      `verify ~/.agents/skills/${name}/SKILL.md exists on ${dev.name}.`,
    );
  }
  const parsed = JSON.parse(res.stdout.trim()) as { path: string; b64: string };
  const buf = Buffer.from(parsed.b64, 'base64');
  return {
    ok: true,
    device: dev.name,
    name,
    path: parsed.path,
    content: buf.toString('utf8'),
    bytes: buf.byteLength,
  };
}

export async function writeAndSyncRemoteSkill(
  devices: readonly DeviceRow[],
  rawName: string,
  rawContent: string,
): Promise<{ ok: boolean; name: string; results: RemoteDeviceSyncResult[]; detail: string }> {
  const name = validateSkillName(rawName);
  const normalized = normalizeSkillMarkdown(name, rawContent);
  const b64 = Buffer.from(normalized, 'utf8').toString('base64');

  const results = await Promise.all(
    devices.map(async (dev): Promise<RemoteDeviceSyncResult> => {
      const ps = `
${PS_RESOLVE_PATHS}
$skillDir = Join-Path $skillsRoot '${name}'
if (-not (Test-Path -LiteralPath $skillDir)) {
  New-Item -ItemType Directory -Path $skillDir -Force | Out-Null
}
$md = Join-Path $skillDir 'SKILL.md'
$bytes = [Convert]::FromBase64String('${b64}')
$tmp = "$md.jarvis.tmp"
[System.IO.File]::WriteAllBytes($tmp, $bytes)
Move-Item -LiteralPath $tmp -Destination $md -Force
if (Test-Path -LiteralPath $script) {
  & pwsh -NoProfile -ExecutionPolicy Bypass -File $script -Once -SkipMuse
}
exit 0
`;
      try {
        const res = await runCompressedPowerShell(dev, ps, 120_000);
        const output = `${res.stdout}\n${res.stderr}`.trim();
        return {
          device: dev.name,
          ok: res.code === 0,
          bytes: Buffer.byteLength(normalized, 'utf8'),
          exitCode: res.code,
          detail:
            res.code === 0
              ? `${dev.name}: saved skill '${name}' & linked across all tools`
              : `${dev.name}: failed saving skill '${name}' (exit ${res.code})`,
          output,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { device: dev.name, ok: false, exitCode: null, detail: `${dev.name}: ${msg}`, output: msg };
      }
    }),
  );

  const allOk = results.length > 0 && results.every((r) => r.ok);
  return {
    ok: allOk,
    name,
    results,
    detail: results.map((r) => r.detail).join(' | '),
  };
}

/**
 * Install a skill from a GitHub repo / `npx skills add ...` / `skills.sh` spec
 * on every online workstation, then run `agent-rules-sync.ps1 -Once -SkipMuse`
 * so tool junctions (~/.minimax/skills, ~/.qoder/skills, ~/.kiro/skills, ~/.trae/skills, etc.)
 * are created/verified immediately.
 */
export async function installRemoteSkillFromSource(
  devices: readonly DeviceRow[],
  rawSource: string,
): Promise<{ ok: boolean; results: RemoteDeviceSyncResult[]; detail: string }> {
  const cleaned = rawSource
    .trim()
    .replace(/^(npx\s+(--yes\s+)?)?skills\s+add\s+/i, '')
    .trim();
  if (!cleaned || /[\r\n;&|`$<>]/.test(cleaned)) {
    throw new AgentsSyncError(
      'invalid skill source',
      'paste an owner/repo, GitHub URL, skills.sh URL, or raw SKILL.md URL.',
    );
  }
  const b64Source = Buffer.from(cleaned, 'utf8').toString('base64');

  const results = await Promise.all(
    devices.map(async (dev): Promise<RemoteDeviceSyncResult> => {
      const ps = `
${PS_RESOLVE_PATHS}
$srcArg = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Source}'))
if (-not (Test-Path -LiteralPath $skillsRoot)) {
  New-Item -ItemType Directory -Path $skillsRoot -Force | Out-Null
}
if ($srcArg -match '^https?://.*SKILL\\.md$') {
  $resp = Invoke-WebRequest -Uri $srcArg -UseBasicParsing -TimeoutSec 30
  $text = $resp.Content
  $sName = ''
  if ($text -match '(?m)^name:\\s*([a-zA-Z0-9_-]+)') { $sName = $Matches[1].ToLower() }
  if (-not $sName) {
    $parts = ($srcArg -split '/') | Where-Object { $_ -and $_ -notmatch '^https?:$' -and $_ -ne 'SKILL.md' }
    $sName = ($parts[-1] -replace '[^a-zA-Z0-9_-]', '-').ToLower()
  }
  $dir = Join-Path $skillsRoot $sName
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $dir 'SKILL.md'), $text, [System.Text.UTF8Encoding]::new($false))
  Write-Output "INSTALLED_RAW_SKILL=$sName"
} else {
  & npx --yes skills add $srcArg --global --yes
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
if (Test-Path -LiteralPath $script) {
  & pwsh -NoProfile -ExecutionPolicy Bypass -File $script -Once -SkipMuse
}
exit 0
`;
      try {
        const res = await runCompressedPowerShell(dev, ps, 180_000);
        const output = `${res.stdout}\n${res.stderr}`.trim();
        return {
          device: dev.name,
          ok: res.code === 0,
          exitCode: res.code,
          detail:
            res.code === 0
              ? `${dev.name}: installed '${cleaned}' & synced tool links`
              : `${dev.name}: install failed (exit ${res.code})`,
          output,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { device: dev.name, ok: false, exitCode: null, detail: `${dev.name}: ${msg}`, output: msg };
      }
    }),
  );

  const allOk = results.length > 0 && results.every((r) => r.ok);
  return {
    ok: allOk,
    results,
    detail: results.map((r) => r.detail).join(' | '),
  };
}
