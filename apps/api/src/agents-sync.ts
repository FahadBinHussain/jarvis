import { createHash } from 'node:crypto';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { envFilePath } from './config.js';

/**
 * The AGENTS.md sync monitor: one source file, copied into every harness that
 * reads rules, and a watcher that keeps those copies equal.
 *
 * why this exists: the sync ran in a console window at logon and printed one
 * line per target, which is exactly the output nobody reads. the status of
 * twenty-odd copies was visible only while that window was on screen, and
 * nothing said anything once it closed. this module turns the same truth into
 * a row per target that the shell can show, and it re-derives the truth from
 * the files themselves rather than from the watcher's own log -- so the tab is
 * right even when the watcher is dead, has never run, or is lying.
 *
 * how a verdict is reached -- one rule per kind of target:
 *  - `copy`   the copy is compared to the SOURCE, byte for byte, after the
 *             frontmatter the harness expects is stripped off both sides. an
 *             equal copy is `synced`; a different one is `stale`, which is a
 *             real fault: the harness is running yesterday's rules.
 *  - `link`   the skills path must be a link to the unified skills root. a
 *             path that exists but points somewhere else is `link-broken`.
 *  - `sqlite` Cursor keeps the same rules in its own state database, so the
 *             row compares the stored string with the source.
 *  - `remote` two harnesses (Cue by Manus, Muse) are reached over the network
 *             or through a browser, so the watcher is the only one that can
 *             check them. the watcher reports them in its state file; a target
 *             with no report is `unverified`, never quietly green.
 *
 * `not-installed` is a real reading, not a failure: the harness's own folder
 * is gone, so there was nothing to overwrite and nothing to watch. it is
 * excluded from the attention count for the same reason the patches tab
 * excludes an uninstalled app -- shouting at an app the user deleted sends
 * them hunting for a problem that is not there.
 */

export class AgentsSyncError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'AgentsSyncError';
  }
}

// ---- configuration ----------------------------------------------------------

/** env var naming the source file every copy must equal. */
export const SOURCE_ENV = 'SECTION_AGENTS_MD_SOURCE';
/** env var naming the unified skills root the per-harness links must point at. */
export const SKILLS_ROOT_ENV = 'SECTION_AGENTS_MD_SKILLS_ROOT';
/** env var naming the watcher script (the "sync now" button runs it once). */
export const SCRIPT_ENV = 'SECTION_AGENTS_MD_SCRIPT';
/** env var naming the state file the watcher writes. */
export const STATE_ENV = 'SECTION_AGENTS_MD_STATE';
/** env var naming the watcher's log file (optional, read for the last run). */
export const LOG_ENV = 'SECTION_AGENTS_MD_LOG';
/** env var naming Cursor's state database (optional: without it that row is blind). */
export const CURSOR_DB_ENV = 'SECTION_AGENTS_MD_CURSOR_DB';

export interface AgentsSyncConfig {
  readonly source: string;
  readonly skillsRoot: string;
  readonly script: string;
  readonly stateFile: string;
  readonly logFile: string | null;
  readonly cursorDb: string | null;
  readonly envFile: string;
}

function required(raw: string | undefined, name: string, envFile: string): string {
  const value = raw?.trim();
  if (!value) {
    throw new AgentsSyncError(
      `${name} is not set in ${envFile}, so the AGENTS.md sync tab has nothing to read`,
      `set ${name} to the path it names (${CONFIG_HINT[name] ?? 'the absolute path'}), then restart the api`,
    );
  }
  return value;
}

/** what each var wants, so the fix is one sentence instead of a guess. */
const CONFIG_HINT: Record<string, string> = {
  [SOURCE_ENV]: 'the source file, e.g. C:/Users/<you>/AGENTS.md',
  [SKILLS_ROOT_ENV]: 'the unified skills folder every harness links to, e.g. C:/Users/<you>/.agents/skills',
  [SCRIPT_ENV]: 'the watcher script, e.g. C:/Users/<you>/Downloads/automata-private/openai.com/agent-rules-sync.ps1',
  [STATE_ENV]: 'the state file the watcher writes, e.g. C:/tmp/monitor/agents-sync-state.json',
};

export function loadAgentsSyncConfig(): AgentsSyncConfig {
  const envFile = envFilePath();
  return {
    source: required(process.env[SOURCE_ENV], SOURCE_ENV, envFile),
    skillsRoot: required(process.env[SKILLS_ROOT_ENV], SKILLS_ROOT_ENV, envFile),
    script: required(process.env[SCRIPT_ENV], SCRIPT_ENV, envFile),
    stateFile: required(process.env[STATE_ENV], STATE_ENV, envFile),
    logFile: process.env[LOG_ENV]?.trim() || null,
    cursorDb: process.env[CURSOR_DB_ENV]?.trim() || null,
    envFile,
  };
}

// ---- verdicts ---------------------------------------------------------------

export type SyncVerdict =
  /** the copy on disk equals the source. */
  | 'synced'
  /** the skills path is a link to the unified skills root. */
  | 'linked'
  /** the watcher verified it over the network and says it landed. */
  | 'reported'
  /** the copy exists but does not match the source: the harness runs old rules. */
  | 'stale'
  /** in sync, but bigger than the harness's ceiling, so it will ignore it. */
  | 'oversize'
  /** the harness is installed, the copy is not. */
  | 'missing'
  /** the harness is here and the file it would hold does not exist YET -- the
   *  app writes it itself, so there is nothing wrong and nothing to copy. */
  | 'pending'
  /** the skills path exists but is not a link to the unified root. */
  | 'link-broken'
  /** the watcher tried and it did not land. */
  | 'reported-failed'
  /** the harness's own folder is gone: nothing to watch, nothing lost. */
  | 'not-installed'
  /** nothing has checked this yet -- never rendered as healthy. */
  | 'unverified';

export interface SyncTargetRow {
  readonly id: string;
  readonly label: string;
  readonly kind: 'copy' | 'link' | 'sqlite' | 'remote';
  readonly verdict: SyncVerdict;
  /** one line saying what was found, in plain words. */
  readonly detail: string;
  readonly path: string | null;
  readonly size: number | null;
  readonly modifiedAt: string | null;
  /** the harness's own size ceiling in bytes, when it has one. */
  readonly ceiling: number | null;
  /** what to do about it, when something is wrong. */
  readonly fix: string | null;
  /** this target is written through a real browser tab, so retrying it opens
   *  one. the panel asks before it does that; every other target is a file or
   *  an api call and can be retried from the panel without asking. */
  readonly needsBrowser: boolean;
}

export interface AgentsSyncPayload {
  readonly ok: true;
  readonly checkedAt: string;
  readonly source: {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly lines: number;
    readonly modifiedAt: string;
  } | { readonly error: string };
  readonly watcher: {
    readonly running: boolean;
    readonly pid: number | null;
    readonly script: string;
    readonly stateFile: string;
    /** the watcher's own last report, when it wrote one. */
    readonly lastRunAt: string | null;
    readonly lastMode: string | null;
    readonly stateError: string | null;
  };
  readonly targets: readonly SyncTargetRow[];
  readonly summary: {
    readonly total: number;
    readonly ok: number;
    readonly attention: number;
    readonly notInstalled: number;
    readonly unverified: number;
    readonly pending: number;
  };
  /** the command that re-syncs everything, spelled out for the panel. */
  readonly syncCommand: string;
}

/** what the watcher reported about a target it checked over the network. */
interface RemoteReport {
  readonly id: string;
  readonly status: string;
  readonly detail: string;
  readonly at: string | null;
  /** the newest attempt, which may have skipped a target an earlier pass
   *  verified. a skip is not a failure: the verified report stands. */
  readonly lastAttempt: string | null;
  readonly lastAttemptAt: string | null;
  readonly lastAttemptDetail: string | null;
}

/** the watcher's own state file: when it last ran and what the network targets said. */
interface WatcherState {
  updatedAt: string | null;
  mode: string | null;
  sourceSha256: string | null;
  remote: RemoteReport[];
  error: string | null;
}

// ---- the registry ------------------------------------------------------------

type TargetKind = 'copy' | 'link' | 'sqlite' | 'remote';

interface TargetSpec {
  readonly id: string;
  readonly label: string;
  readonly kind: TargetKind;
  /** absolute, or relative to the user's home folder. */
  readonly path?: string;
  /** the harness's own folder: when this is gone, the harness is not installed. */
  readonly appHome?: string;
  /** the copy may carry a yaml frontmatter header the source does not. */
  readonly frontmatter?: boolean;
  /** the copy must not carry a utf-8 BOM (Trae's rust parser puts it inside the xml). */
  readonly bomless?: boolean;
  /** the harness ignores a rules file bigger than this. */
  readonly ceiling?: number;
  /** the id the watcher reports this target under. */
  readonly remoteId?: string;
  /** this target is written through a real browser tab, so a retry opens one. */
  readonly needsBrowser?: boolean;
  readonly note?: string;
}

const HOME = homedir();
const APPDATA = process.env.APPDATA?.trim() || join(HOME, 'AppData', 'Roaming');

/** absolute path for a registry entry: absolute as given, otherwise under home. */
function abs(path: string): string {
  return isAbsolute(path) ? path : join(HOME, path);
}

/**
 * Every place ~/AGENTS.md is copied to, in the order the watcher writes them.
 *
 * this list is the watcher's own target list, transcribed -- the watcher is
 * `openai.com\agent-rules-sync.ps1` and its copy of the rules lives in a dozen
 * different shapes (frontmatter or none, a BOM or none, a file or a link).
 * a target that is not here is a target nobody is watching, so the list is
 * deliberately complete rather than a sample.
 */
function registry(cursorDb: string | null): readonly TargetSpec[] {
  return [
    {
      id: 'cursor-rules',
      label: 'Cursor rules',
      kind: 'copy',
      path: '.cursor/rules/user-preferences.mdc',
      appHome: '.cursor',
      frontmatter: true,
      note: 'the .mdc the Cursor Home workspace reads, with its own yaml header',
    },
    {
      id: 'cursor-db',
      label: 'Cursor editor globals',
      kind: 'sqlite',
      path: cursorDb ?? join(APPDATA, 'Cursor/User/globalStorage/state.vscdb'),
      appHome: join(APPDATA, 'Cursor'),
      note: "the same rules in Cursor's own state database, read only while Cursor is closed",
    },
    {
      id: 'kiro-steering',
      label: 'Kiro steering',
      kind: 'copy',
      path: '.kiro/steering/AGENTS.md',
      appHome: '.kiro',
      frontmatter: true,
    },
    {
      id: 'kilocode-rules',
      label: 'Kilo Code rules',
      kind: 'copy',
      path: '.kilocode/rules/AGENTS.md',
      appHome: '.kilocode',
    },
    {
      id: 'cline-rules',
      label: 'Cline rules',
      kind: 'copy',
      path: 'Documents/Cline/Rules/AGENTS.md',
      appHome: 'Documents/Cline',
    },
    {
      id: 'antigravity',
      label: 'Antigravity rules',
      kind: 'copy',
      path: '.gemini/AGENTS.md',
      appHome: '.gemini',
    },
    {
      id: 'grok-rules',
      label: 'Grok rules',
      kind: 'copy',
      path: '.grok/rules/AGENTS.md',
      appHome: '.grok',
    },
    {
      id: 'cue-agents',
      label: 'Cue by Manus agents',
      kind: 'remote',
      remoteId: 'cue-agents',
      note: 'five agents updated over the Manus connect-rpc api',
    },
    {
      id: 'adcode',
      label: 'ADCode rules',
      kind: 'copy',
      path: '.adcode/AGENTS.md',
      appHome: '.adcode',
    },
    {
      id: 'minimax',
      label: 'MiniMax Code rules',
      kind: 'copy',
      path: '.minimax/AGENTS.md',
      appHome: '.minimax',
      ceiling: 32 * 1024,
      note: 'MiniMax silently drops global instructions above 32KB',
    },
    {
      id: 'qoder-rules',
      label: 'Qoder rules',
      kind: 'copy',
      path: '.qoder/rules/AGENTS.md',
      appHome: '.qoder',
    },
    {
      id: 'zcode',
      label: 'ZCode rules',
      kind: 'copy',
      path: '.zcode/AGENTS.md',
      appHome: '.zcode',
      ceiling: 100 * 1024,
      note: 'ZCode truncates a rules file above 100KB',
    },
    {
      id: 'muse',
      label: 'Muse rules',
      kind: 'remote',
      remoteId: 'muse',
      needsBrowser: true,
      note: 'written into a Muse tab through the real browser, so it needs one open',
    },
    {
      id: 'freebuff-dotagents',
      label: 'Freebuff dot-agents',
      kind: 'copy',
      path: '.agents.md',
      appHome: '.config/freebuff-desktop',
    },
    {
      id: 'freebuff-nofolder',
      label: 'Freebuff no-folder rules',
      kind: 'copy',
      path: '.config/freebuff-desktop/no-folder/AGENTS.md',
      appHome: '.config/freebuff-desktop',
    },
    {
      id: 'trae-rules',
      label: 'Trae rules',
      kind: 'copy',
      path: '.trae/user_rules/AGENTS.md',
      appHome: '.trae',
      bomless: true,
      note: 'written without a BOM: a BOM lands inside the xml Trae builds',
    },
    {
      id: 'kiro-skills',
      label: 'Kiro skills link',
      kind: 'link',
      path: '.kiro/skills',
      appHome: '.kiro',
    },
    {
      id: 'minimax-skills',
      label: 'MiniMax skills link',
      kind: 'link',
      path: '.minimax/skills',
      appHome: '.minimax',
    },
    {
      id: 'adcode-skills',
      label: 'ADCode skills link',
      kind: 'link',
      path: '.adcode/skills',
      appHome: '.adcode',
    },
    {
      id: 'qoder-skills',
      label: 'Qoder skills link',
      kind: 'link',
      path: '.qoder/skills',
      appHome: '.qoder',
    },
    {
      id: 'zcode-skills',
      label: 'ZCode skills link',
      kind: 'link',
      path: '.zcode/skills',
      appHome: '.zcode',
    },
    {
      id: 'trae-skills',
      label: 'Trae skills link',
      kind: 'link',
      path: '.trae/skills',
      appHome: '.trae',
    },
  ];
}

// ---- comparing ---------------------------------------------------------------

/**
 * Two files are "the same" when their text is equal once the noise is gone:
 * a BOM, the line endings, and the trailing blank lines. the frontmatter a
 * harness expects in front of the rules is stripped off the COPY only -- the
 * source never has it, so stripping both sides would hide a real difference.
 */
function normalize(text: string): string {
  let out = text;
  if (out.charCodeAt(0) === 0xfeff) out = out.slice(1);
  out = out.replace(/\r\n/g, '\n');
  return out.replace(/\s+$/, '');
}

/** strip one leading yaml frontmatter block, if there is one. */
function stripFrontmatter(text: string): string {
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** windows paths compare case-insensitively; everything else exactly. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

// ---- reading the watcher's own report ---------------------------------------

async function readWatcherState(file: string): Promise<WatcherState> {
  const empty: WatcherState = { updatedAt: null, mode: null, sourceSha256: null, remote: [], error: null };
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        ...empty,
        error: `no state file at ${file} -- the watcher has not run yet, or it runs with a different -StateFile`,
      };
    }
    return { ...empty, error: `state file ${file} could not be read: ${(err as Error).message}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ...empty, error: `state file ${file} is not valid json: ${(err as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ...empty, error: `state file ${file} does not hold an object` };
  }

  const obj = parsed as Record<string, unknown>;
  const remote: RemoteReport[] = Array.isArray(obj.remote)
    ? obj.remote
        .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object')
        .map((r) => ({
          id: String(r.id ?? ''),
          status: String(r.status ?? 'unknown'),
          detail: String(r.detail ?? ''),
          at: typeof r.at === 'string' ? r.at : null,
          lastAttempt: typeof r.lastAttempt === 'string' ? r.lastAttempt : null,
          lastAttemptAt: typeof r.lastAttemptAt === 'string' ? r.lastAttemptAt : null,
          lastAttemptDetail: typeof r.lastAttemptDetail === 'string' ? r.lastAttemptDetail : null,
        }))
    : [];

  return {
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : null,
    mode: typeof obj.mode === 'string' ? obj.mode : null,
    sourceSha256: typeof obj.sourceSha256 === 'string' ? obj.sourceSha256 : null,
    remote,
    error: null,
  };
}

// ---- checking one target -----------------------------------------------------

async function fileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function folderExists(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() || info.isSymbolicLink();
  } catch {
    return false;
  }
}

interface CheckContext {
  readonly sourceNorm: string;
  readonly sourceBytes: number;
  readonly skillsRoot: string;
  readonly remote: Map<string, RemoteReport>;
  readonly syncCommand: string;
}

/** a copy that matches the source, checked against the harness's own ceiling. */
async function checkCopy(spec: TargetSpec, ctx: CheckContext): Promise<SyncTargetRow> {
  const path = abs(spec.path!);
  const appHome = spec.appHome ? abs(spec.appHome) : null;

  if (appHome && !(await folderExists(appHome))) {
    return row(spec, path, 'not-installed', `${spec.label} is not installed here (${appHome} is gone)`, null, null, null, null);
  }

  let raw: string;
  let size: number;
  let modifiedAt: string;
  try {
    const info = await lstat(path);
    if (!info.isFile()) {
      return row(spec, path, 'missing', `${path} is not a file`, null, null, null, 'run the sync so the copy is written again');
    }
    size = info.size;
    modifiedAt = info.mtime.toISOString();
    raw = await readFile(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return row(spec, path, 'missing', `${path} does not exist`, null, null, null, ctx.syncCommand);
    }
    return row(spec, path, 'unverified', `${path} could not be read: ${(err as Error).message}`, null, null, null, ctx.syncCommand);
  }

  const hasBom = raw.charCodeAt(0) === 0xfeff;
  if (spec.bomless && hasBom) {
    return row(
      spec,
      path,
      'stale',
      `${path} carries a utf-8 BOM, which Trae puts inside the xml it builds`,
      size,
      modifiedAt,
      null,
      'rewrite the copy without a BOM -- the watcher does this on every sync',
    );
  }

  const body = spec.frontmatter ? stripFrontmatter(raw) : raw;
  if (normalize(body) !== ctx.sourceNorm) {
    return row(
      spec,
      path,
      'stale',
      `${path} does not match the source (${size} bytes on disk, source is ${ctx.sourceBytes})`,
      size,
      modifiedAt,
      null,
      ctx.syncCommand,
    );
  }

  if (spec.ceiling && size > spec.ceiling) {
    return row(
      spec,
      path,
      'oversize',
      `in sync, but ${size} bytes is above ${spec.label}'s ${spec.ceiling} byte ceiling -- it will ignore the file`,
      size,
      modifiedAt,
      spec.ceiling,
      `shrink the source below ${spec.ceiling} bytes, then sync`,
    );
  }

  return row(spec, path, 'synced', `matches the source (${size} bytes)`, size, modifiedAt, spec.ceiling ?? null, null);
}

/** a skills path must be a link to the unified skills root. */
async function checkLink(spec: TargetSpec, ctx: CheckContext): Promise<SyncTargetRow> {
  const path = abs(spec.path!);
  const appHome = spec.appHome ? abs(spec.appHome) : null;

  if (appHome && !(await folderExists(appHome))) {
    return row(spec, path, 'not-installed', `${spec.label} is not installed here (${appHome} is gone)`, null, null, null, null);
  }

  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(path);
  } catch {
    return row(spec, path, 'missing', `${path} does not exist`, null, null, null, ctx.syncCommand);
  }

  if (!info.isSymbolicLink()) {
    return row(
      spec,
      path,
      'link-broken',
      `${path} exists but is not a link to the skills folder`,
      null,
      null,
      null,
      `the watcher links ${path} -> ${ctx.skillsRoot}; a real folder here shadows the shared skills`,
    );
  }

  let target: string;
  try {
    target = await readlink(path);
  } catch (err) {
    return row(spec, path, 'unverified', `${path} is a link but its target could not be read: ${(err as Error).message}`, null, null, null, ctx.syncCommand);
  }

  const resolved = isAbsolute(target) ? target : resolve(path, '..', target);
  if (!samePath(resolved, ctx.skillsRoot)) {
    return row(
      spec,
      path,
      'link-broken',
      `${path} points at ${resolved}, not at ${ctx.skillsRoot}`,
      null,
      null,
      null,
      `the watcher links ${path} -> ${ctx.skillsRoot}`,
    );
  }

  return row(spec, path, 'linked', `links to ${ctx.skillsRoot}`, null, null, null, null);
}

/** Cursor keeps the rules in its own state database as well. */
async function checkSqlite(spec: TargetSpec, ctx: CheckContext): Promise<SyncTargetRow> {
  const path = abs(spec.path!);
  const appHome = spec.appHome ? abs(spec.appHome) : null;

  if (appHome && !(await folderExists(appHome))) {
    return row(spec, path, 'not-installed', `${spec.label} is not installed here (${appHome} is gone)`, null, null, null, null);
  }

  if (!(await fileExists(path))) {
    // Cursor is installed but has never written its state db -- the app writes
    // that file itself, so there is nothing to copy into it and nothing wrong.
    // it is "pending", not "missing": a missing copy is a lost copy.
    return row(
      spec,
      path,
      'pending',
      `${path} does not exist yet -- Cursor writes that file itself, and the watcher fills it once it does`,
      null,
      null,
      null,
      null,
    );
  }

  let DatabaseSync: typeof import('node:sqlite').DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (err) {
    return row(spec, path, 'unverified', `node:sqlite is not available in this node build: ${(err as Error).message}`, null, null, null, 'run the api on node 22.5 or newer');
  }

  let stored: string | null = null;
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const statement = db.prepare('SELECT value FROM ItemTable WHERE key = ?');
      const found = statement.get('aicontext.personalContext');
      stored = found && typeof found === 'object' && 'value' in found ? String((found as { value: unknown }).value) : null;
    } finally {
      db.close();
    }
  } catch (err) {
    // Cursor holds this database open while it runs, and a locked file is not a
    // fault in the rules -- it is Cursor being open. say so instead of red.
    const message = (err as Error).message;
    if (/locked|busy/i.test(message)) {
      return row(spec, path, 'unverified', `${path} is locked -- Cursor is running, so the watcher skips it until Cursor closes`, null, null, null, null);
    }
    return row(spec, path, 'unverified', `${path} could not be read: ${message}`, null, null, null, ctx.syncCommand);
  }

  if (stored === null) {
    return row(spec, path, 'missing', `${path} holds no aicontext.personalContext row`, null, null, null, ctx.syncCommand);
  }

  if (normalize(stored) !== ctx.sourceNorm) {
    return row(spec, path, 'stale', `the stored personal context does not match the source`, null, null, null, ctx.syncCommand);
  }

  return row(spec, path, 'synced', 'the stored personal context matches the source', null, null, null, null);
}

/** a target only the watcher can reach -- over the network or through a browser. */
function checkRemote(spec: TargetSpec, ctx: CheckContext): SyncTargetRow {
  const report = ctx.remote.get(spec.remoteId!);
  if (!report) {
    return row(
      spec,
      null,
      'unverified',
      'the watcher has not reported this target yet',
      null,
      null,
      null,
      ctx.syncCommand,
    );
  }

  const ok = report.status === 'synced' || report.status === 'ok';
  const skipped = report.status === 'skipped';
  const verdict: SyncVerdict = ok ? 'reported' : skipped ? 'unverified' : 'reported-failed';

  // a later pass may have skipped a target an earlier pass verified: the
  // verified report stands (a skip is not a failure), and the skip is named
  // so the reader knows the copy has not been re-checked since. the same goes
  // for a target that failed: the failure stands and the skip is named, so a
  // press of the panel's retry never hides the reason the row is red.
  const laterSkip =
    report.lastAttempt === 'skipped' && report.lastAttemptAt && report.lastAttemptAt !== report.at
      ? `. the ${report.lastAttemptAt} pass skipped it (${report.lastAttemptDetail ?? 'skipped'}), so it has not been re-checked since`
      : '';

  const detail = skipped
    ? `the watcher skipped it: ${report.detail}`
    : `${report.detail}${report.at ? ` (${report.at})` : ''}${laterSkip}`;

  return row(spec, null, verdict, detail, null, null, null, ok ? null : ctx.syncCommand);
}

function row(
  spec: TargetSpec,
  path: string | null,
  verdict: SyncVerdict,
  detail: string,
  size: number | null,
  modifiedAt: string | null,
  ceiling: number | null,
  fix: string | null,
): SyncTargetRow {
  return {
    id: spec.id,
    label: spec.label,
    kind: spec.kind,
    verdict,
    detail,
    path,
    size,
    modifiedAt,
    ceiling,
    fix,
    needsBrowser: spec.needsBrowser === true,
  };
}

// ---- the payload -------------------------------------------------------------

const HEALTHY: readonly SyncVerdict[] = ['synced', 'linked', 'reported'];
/** the verdicts that mean "this is actually wrong", as opposed to "we could not
 *  look" (unverified) or "there was never anything here" (not-installed).
 *  unverified is counted on its own so a target nobody checked never inflates
 *  the number of broken ones. */
const BROKEN: readonly SyncVerdict[] = ['stale', 'oversize', 'missing', 'link-broken', 'reported-failed'];

export async function readAgentsSync(cfg: AgentsSyncConfig): Promise<AgentsSyncPayload> {
  const checkedAt = new Date().toISOString();
  const syncCommand = `pwsh -NoProfile -ExecutionPolicy Bypass -File "${cfg.script}" -Once -SkipMuse`;

  const state = await readWatcherState(cfg.stateFile);

  let sourceText = '';
  let source: AgentsSyncPayload['source'];
  try {
    sourceText = await readFile(cfg.source, 'utf8');
    const info = await lstat(cfg.source);
    source = {
      path: cfg.source,
      bytes: info.size,
      sha256: sha256(sourceText),
      lines: sourceText.split('\n').length,
      modifiedAt: info.mtime.toISOString(),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    source = {
      error:
        code === 'ENOENT'
          ? `no source file at ${cfg.source}`
          : `${cfg.source} could not be read: ${(err as Error).message}`,
    };
  }

  const ctx: CheckContext = {
    sourceNorm: sourceText ? normalize(sourceText) : '',
    sourceBytes: Buffer.byteLength(sourceText, 'utf8'),
    skillsRoot: cfg.skillsRoot,
    remote: new Map(state.remote.map((r) => [r.id, r])),
    syncCommand,
  };

  const specs = registry(cfg.cursorDb);
  const targets: SyncTargetRow[] = [];
  for (const spec of specs) {
    try {
      if (spec.kind === 'copy') targets.push(await checkCopy(spec, ctx));
      else if (spec.kind === 'link') targets.push(await checkLink(spec, ctx));
      else if (spec.kind === 'sqlite') targets.push(await checkSqlite(spec, ctx));
      else targets.push(checkRemote(spec, ctx));
    } catch (err) {
      // one target that throws must not take the tab down with it -- the other
      // twenty rows are still true, and this one says what went wrong.
      targets.push(
        row(spec, spec.path ? abs(spec.path) : null, 'unverified', `the check itself failed: ${(err as Error).message}`, null, null, null, syncCommand),
      );
    }
  }

  // the watcher is a process, not a file: it is alive when its command line is
  // in the live process list. a dead watcher is the reason every copy can go
  // stale, so it is worth its own line at the top of the tab.
  const watcherRunning = await watcherIsAlive(cfg.script);
  const watcher = {
    running: watcherRunning.running,
    pid: watcherRunning.pid,
    script: cfg.script,
    stateFile: cfg.stateFile,
    lastRunAt: state.updatedAt,
    lastMode: state.mode,
    stateError: state.error,
  };

  const summary = {
    total: targets.length,
    ok: targets.filter((t) => HEALTHY.includes(t.verdict)).length,
    attention: targets.filter((t) => BROKEN.includes(t.verdict)).length,
    notInstalled: targets.filter((t) => t.verdict === 'not-installed').length,
    unverified: targets.filter((t) => t.verdict === 'unverified').length,
    pending: targets.filter((t) => t.verdict === 'pending').length,
  };

  return { ok: true, checkedAt, source, watcher, targets, summary, syncCommand };
}

/** is the watcher process alive? the needle is the script's own file name. */
async function watcherIsAlive(script: string): Promise<{ running: boolean; pid: number | null }> {
  const { findProcess } = await import('./proc.js');
  const needle = script.split(/[\\/]/).pop() ?? script;
  const hit = await findProcess(needle);
  return { running: hit.running, pid: hit.pid };
}

// ---- running a sync ----------------------------------------------------------

export interface AgentsSyncRun {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly output: string;
  readonly detail: string;
  /** whether this run drove a real browser tab (the Muse target). */
  readonly includeMuse: boolean;
}

export interface AgentsSyncRunOptions {
  /**
   * Include the Muse target, which is written through a real browser tab.
   *
   * The panel asks the user before it asks for this -- a panel button must
   * never open a window on the user's desktop without them saying yes.
   */
  readonly includeMuse?: boolean;
}

/** one run at a time: two watchers racing over the same copies is a mess. */
let running: Promise<AgentsSyncRun> | null = null;

/**
 * Run the watcher once, right now.
 *
 * `-Once` makes it a single pass instead of a watcher. `-SkipMuse` leaves out
 * the one target that drives a real browser -- unless the caller explicitly
 * asked for it, which only the panel does after the user confirmed.
 */
export async function runAgentsSync(
  cfg: AgentsSyncConfig,
  options: AgentsSyncRunOptions = {},
): Promise<AgentsSyncRun> {
  if (running) return running;
  const includeMuse = options.includeMuse === true;
  running = runOnce(cfg, includeMuse).finally(() => {
    running = null;
  });
  return running;
}

async function runOnce(cfg: AgentsSyncConfig, includeMuse: boolean): Promise<AgentsSyncRun> {
  const { execFile } = await import('node:child_process');
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cfg.script, '-Once'];
  if (!includeMuse) args.push('-SkipMuse');
  // the browser pass drives a real page and takes minutes; the file-only pass
  // is seconds.
  const timeout = includeMuse ? 300_000 : 120_000;
  return new Promise<AgentsSyncRun>((resolvePromise) => {
    execFile(
      'pwsh',
      args,
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        const output = `${stdout}\n${stderr}`.trim();
        if (err) {
          const code = typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : null;
          resolvePromise({
            ok: false,
            exitCode: code,
            output,
            detail: `the sync script failed: ${(err as Error).message}`,
            includeMuse,
          });
          return;
        }
        resolvePromise({
          ok: true,
          exitCode: 0,
          output,
          detail: includeMuse
            ? 'the sync ran, Muse included (it drove a browser tab)'
            : 'the sync ran; the Muse target was left out because it drives a browser tab',
          includeMuse,
        });
      },
    );
  });
}
