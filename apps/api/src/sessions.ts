import { execFile } from 'node:child_process';
import type { Stats } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

/**
 * free-pi / pi coding agent sessions.
 *
 * There is no session index anywhere: a session IS a `.jsonl` event log under
 * `~/.free-pi/agent/sessions/<encoded-cwd>/<iso>_<id>.jsonl`. Everything this
 * module reports is derived from those files, so it cannot disagree with what
 * the agent itself will resume.
 *
 * The event log is append-only and the LAST event of a type wins:
 *  - line 1 `{"type":"session","id":...,"cwd":...}` carries identity and cwd
 *  - `session_info` events carry the name the user set (`/rename`); the last
 *    one wins. a session with no such event has no name, it is not "unnamed"
 *  - `model_change` events carry the model; the last one wins
 *  - the first `message` with role=user is the best title when there is no name
 *
 * Two rules, same as the rest of the monitor:
 *  - an unreadable session file is reported as a row-level error, never skipped
 *    (a session silently vanishing is the worst outcome for this tab).
 *  - resume is a real spawn, so it validates the cwd first and fails with the
 *    exact path instead of opening a terminal in a folder that is gone.
 */

const execFileAsync = promisify(execFile);

export class SessionsError extends Error {
  constructor(
    message: string,
    readonly hint: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface SessionRow {
  readonly id: string;
  /** the name from the last session_info event; null when never set */
  readonly name: string | null;
  /** cwd recorded in the session header, verbatim */
  readonly cwd: string;
  readonly harness: 'free-pi' | 'pi';
  readonly model: string | null;
  /** first user message, one line, trimmed; null when the session has none */
  readonly title: string | null;
  /** file mtime, ISO. this is "last used", not "created" */
  readonly lastUsed: string;
  readonly createdAt: string | null;
  readonly sizeBytes: number;
  /** event count, so a huge log is visibly huge before you resume it */
  readonly events: number;
  /** present only when the file could not be parsed */
  readonly error?: string;
}

export interface SessionsPayload {
  /** what the api actually scanned; named so a wrong profile is obvious */
  readonly scanRoot: string;
  readonly harnesses: readonly string[];
  readonly total: number;
  /** newest first: last used desc */
  readonly sessions: readonly SessionRow[];
  /** the cli the resume button runs */
  readonly cli: string;
  readonly checkedAt: string;
}

/** `<home>/.free-pi/agent/sessions` and friends. the two harnesses keep separate
 *  state dirs, and free-pi is a distribution of pi, so both are real. */
function harnessRoots(): { harness: 'free-pi' | 'pi'; dir: string }[] {
  const home = homedir();
  return [
    { harness: 'free-pi' as const, dir: join(home, '.free-pi', 'agent', 'sessions') },
    { harness: 'pi' as const, dir: join(home, '.pi', 'agent', 'sessions') },
  ];
}

/** only the tail of the log is needed for names/models, but the FIRST user
 *  message is near the top, so read the whole thing for small files and cap the
 *  big ones. awk-free: split on newlines and walk. */
const MAX_BYTES = 24 * 1024 * 1024;
const TITLE_CHARS = 200;

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** pull the text out of a user message regardless of content shape. the log
 *  stores either a plain string or an array of typed parts. */
function userText(message: unknown): string | null {
  const content = (message as { content?: unknown } | null)?.content;
  if (typeof content === 'string') return oneLine(content) || null;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content) {
    const typed = part as { type?: unknown; text?: unknown } | null;
    if (typed?.type === 'text' && typeof typed.text === 'string') parts.push(typed.text);
  }
  const joined = oneLine(parts.join(' '));
  return joined || null;
}

interface Parsed {
  readonly id: string | null;
  readonly cwd: string | null;
  readonly createdAt: string | null;
  readonly name: string | null;
  readonly model: string | null;
  readonly title: string | null;
  readonly events: number;
  readonly badLines: number;
}

function parseLog(raw: string): Parsed {
  let id: string | null = null;
  let cwd: string | null = null;
  let createdAt: string | null = null;
  let name: string | null = null;
  let model: string | null = null;
  let title: string | null = null;
  let events = 0;
  let badLines = 0;

  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    events += 1;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // a torn final line is normal if the agent is mid-write; count it and
      // keep going rather than failing the whole session.
      badLines += 1;
      continue;
    }
    const type = typeof obj.type === 'string' ? obj.type : '';
    if (type === 'session') {
      if (typeof obj.id === 'string') id = obj.id;
      if (typeof obj.cwd === 'string') cwd = obj.cwd;
      if (typeof obj.timestamp === 'string') createdAt = obj.timestamp;
      continue;
    }
    if (type === 'session_info') {
      if (typeof obj.name === 'string') name = obj.name;
      continue;
    }
    if (type === 'model_change') {
      if (typeof obj.modelId === 'string') model = obj.modelId;
      continue;
    }
    if (type === 'message' && title === null) {
      const message = obj.message as { role?: unknown } | null;
      if (message?.role === 'user') title = userText(message);
    }
  }

  if (title !== null && title.length > TITLE_CHARS) title = title.slice(0, TITLE_CHARS);
  return { id, cwd, createdAt, name, model, title, events, badLines };
}

/** the session id is also in the filename as `<iso>_<id>.jsonl`, which is the
 *  fallback for a log whose header line was lost. */
function idFromFilename(file: string): string | null {
  const match = /_([0-9a-fA-F-]{16,})\.jsonl$/.exec(file);
  return match ? (match[1] ?? null) : null;
}

export async function readSessions(): Promise<SessionsPayload> {
  const roots = harnessRoots();
  const present: string[] = [];
  const rows: SessionRow[] = [];
  const scanRoots: string[] = [];

  for (const { harness, dir } of roots) {
    let folders: string[];
    try {
      folders = await readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // harness not installed
      throw new SessionsError(
        `cannot list ${dir}: ${(err as Error).message}`,
        `check that ${dir} is readable`,
        502,
      );
    }
    present.push(harness);
    scanRoots.push(dir);

    for (const folder of folders) {
      const folderPath = join(dir, folder);
      let files: string[];
      try {
        files = await readdir(folderPath);
      } catch {
        continue; // a folder that vanished between the two reads is not an error
      }
      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue;
        const full = join(folderPath, file);
        let info;
        try {
          info = await stat(full);
        } catch {
          continue;
        }
        if (!info.isFile()) continue;

        let raw = '';
        let error: string | undefined;
        if (info.size > MAX_BYTES) {
          error = `log is ${(info.size / 1024 / 1024).toFixed(0)} mb, over the ${MAX_BYTES / 1024 / 1024} mb scan cap`;
        } else {
          try {
            raw = await readFile(full, 'utf8');
          } catch (err) {
            error = `cannot read the log: ${(err as Error).message}`;
          }
        }

        const parsed = error ? null : parseLog(raw);
        const id = parsed?.id ?? idFromFilename(file);
        if (!id) {
          // no id anywhere: the agent could not resume it either, so say so
          // rather than listing a row whose resume button cannot work.
          rows.push({
            id: basename(file, '.jsonl'),
            name: null,
            cwd: '',
            harness,
            model: null,
            title: null,
            lastUsed: new Date(info.mtimeMs).toISOString(),
            createdAt: null,
            sizeBytes: info.size,
            events: 0,
            error: 'no session id in the header line or the filename, so this log cannot be resumed',
          });
          continue;
        }

        rows.push({
          id,
          name: parsed?.name?.trim() || null,
          cwd: parsed?.cwd ?? '',
          harness,
          model: parsed?.model ?? null,
          title: parsed?.title ?? null,
          lastUsed: new Date(info.mtimeMs).toISOString(),
          createdAt: parsed?.createdAt ?? null,
          sizeBytes: info.size,
          events: parsed?.events ?? 0,
          ...(error ? { error } : {}),
          ...(parsed && parsed.badLines > 0 && !error
            ? { error: `${parsed.badLines} line(s) in this log are not valid json (a write was cut off)` }
            : {}),
        });
      }
    }
  }

  if (present.length === 0) {
    throw new SessionsError(
      'neither ~/.free-pi/agent/sessions nor ~/.pi/agent/sessions exists, so there is nothing to list',
      'run free-pi at least once (npx free-pi-cli@latest) to create the session folder, then reload this tab',
      404,
    );
  }

  rows.sort((a, b) => Date.parse(b.lastUsed) - Date.parse(a.lastUsed));

  return {
    scanRoot: scanRoots.join(' + '),
    harnesses: present,
    total: rows.length,
    sessions: rows,
    cli: 'free-pi-cli',
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Delete a session log.
 *
 * Goes to the Recycle Bin, never a hard unlink: a session is the only copy of a
 * conversation, and a misclick in a list of look-alike uuids has to be undoable
 * from Explorer. The id is validated against the current scan first, so this can
 * only ever remove a file this module just listed.
 */
export async function deleteSession(id: string): Promise<{ id: string; file: string; name: string | null }> {
  if (!/^[0-9a-zA-Z-]+$/.test(id)) {
    throw new SessionsError(
      `"${id}" is not a valid session id`,
      'session ids are hex/uuid shaped; reload the tab to get the current list',
      400,
    );
  }

  const payload = await readSessions();
  const row = payload.sessions.find((s) => s.id === id);
  if (!row) {
    throw new SessionsError(
      `no session with id ${id} is on disk any more`,
      `it may already be deleted; press refresh to re-scan ${payload.scanRoot}`,
      404,
    );
  }

  const file = await findSessionFile(id);
  if (!file) {
    throw new SessionsError(
      `session ${id} was listed but its file could not be located again`,
      'the folder may have moved between the scan and the delete; press refresh and retry',
      409,
    );
  }

  try {
    await recycleFile(file);
  } catch (err) {
    throw new SessionsError(
      `could not move ${file} to the recycle bin: ${(err as Error).message}`,
      'close any agent still running this session, then retry',
      502,
    );
  }

  return { id, file, name: row.name };
}

/** rescan for the file, because the tab hands us an id and not a path. */
async function findSessionFile(id: string): Promise<string | null> {
  for (const { dir } of harnessRoots()) {
    let folders: string[];
    try {
      folders = await readdir(dir);
    } catch {
      continue;
    }
    for (const folder of folders) {
      const folderPath = join(dir, folder);
      let files: string[];
      try {
        files = await readdir(folderPath);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue;
        if (file.includes(id)) return join(folderPath, file);
      }
    }
  }
  return null;
}

/** recycle bin via the shell, so an accidental delete is undoable. */
async function recycleFile(file: string): Promise<void> {
  const escaped = file.replace(/'/g, "''");
  await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Add-Type -AssemblyName Microsoft.VisualBasic; ` +
      `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('${escaped}',` +
      `[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,` +
      `[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)`,
  ]);
}

export interface ResumeResult {
  readonly launched: boolean;
  readonly command: string;
  readonly cwd: string;
  readonly detail: string;
}

/**
 * Resume a session by spawning Windows Terminal in the session's own folder.
 *
 * The cwd is validated first: a session whose folder is gone cannot be resumed,
 * and opening a terminal in a missing path would look like the button did
 * nothing. The id is checked against the scanned rows so this route can only
 * ever launch a session that actually exists on disk -- it is not a general
 * command runner.
 */
export async function resumeSession(id: string): Promise<ResumeResult> {
  if (!/^[0-9a-zA-Z-]+$/.test(id)) {
    throw new SessionsError(
      `"${id}" is not a valid session id`,
      'session ids are hex/uuid shaped; reload the tab to get the current list',
      400,
    );
  }

  const payload = await readSessions();
  const row = payload.sessions.find((s) => s.id === id);
  if (!row) {
    throw new SessionsError(
      `no session with id ${id} is on disk any more`,
      `it may have been deleted since this page loaded; press refresh to re-scan ${payload.scanRoot}`,
      404,
    );
  }
  if (row.error) {
    throw new SessionsError(
      `session ${id} cannot be resumed: ${row.error}`,
      'open the log directly if you only need to read it; resuming needs a parseable header',
      409,
    );
  }
  if (!row.cwd) {
    throw new SessionsError(
      `session ${id} has no cwd recorded in its header`,
      'the agent needs the original folder to resume; start a new session there instead',
      409,
    );
  }
  try {
    const info = await stat(row.cwd);
    if (!info.isDirectory()) throw new Error('not a directory');
  } catch {
    throw new SessionsError(
      `session ${id} was started in ${row.cwd}, which no longer exists`,
      'recreate that folder, or start a new session in the folder you actually want',
      409,
    );
  }

  // The resume command runs inside a freshly spawned `pwsh -NoExit -Command`.
  //
  // TWO separate traps were measured here, and both produce the same misleading
  // line in the new tab:
  //   [error 2147942402 (0x80070002) when launching `" ... --session '<id>'`]
  //   The system cannot find the file specified.
  //
  // 1. A bare `free-pi-cli` has to be resolved by the child shell at runtime and
  //    nothing verifies that it can. So resolve the launcher to an absolute path
  //    here and quote it; if it cannot be found, fail loudly with 502.
  //
  // 2. **A `;`-compound `-Command` string does not run under `wt`.** Passing
  //    `Set-Location ...; & '<cli>' --session '<id>'` as one argument made the tab
  //    print the launcher error and run nothing, while the identical string worked
  //    under a plain `pwsh -Command`. Measured both ways, repeatedly. So the
  //    command is now a SINGLE statement and the working directory is left to
  //    `wt -d <cwd>` below, which also handles spaces without quoting tricks.
  const launched = await launchInTerminal({
    cwd: row.cwd,
    cli: payload.cli,
    commandFor: (launcher) => `& '${launcher.replace(/'/g, "''")}' --session '${id}'`,
    what: `--session ${id}`,
  });

  return {
    launched: true,
    command: launched.command,
    cwd: row.cwd,
    detail:
      `opened ${launched.terminal} and handed it ${launched.launcher} --session ${id} in ${row.cwd}; ` +
      `the launch path is resolved and exists, but wt returns before the agent boots so a ` +
      `free-pi crash shows in that window and not here`,
  };
}

/**
 * Open a brand-new free-pi session in `cwd` (or the default home folder).
 *
 * This is the same launch path as resume minus `--session`, so the two share
 * `launchInTerminal` -- a new session and a resumed one differ only in the
 * argument, and duplicating the terminal resolution is how one of them ends up
 * silently broken when the other is fixed.
 *
 * `cwd` is validated as an EXISTING DIRECTORY before anything is spawned: `wt
 * -d` on a missing folder opens a terminal that immediately closes, which looks
 * exactly like the agent crashing.
 */
export async function startSession(cwd: unknown): Promise<ResumeResult> {
  const payload = await readSessions();

  let dir = '';
  if (cwd === undefined || cwd === null || cwd === '') {
    dir = homedir();
  } else if (typeof cwd !== 'string') {
    throw new SessionsError('the folder for the new session must be a string', 'send {"cwd":"C:\\\\path\\\\to\\\\folder"}', 400);
  } else {
    dir = cwd.trim();
  }

  if (!dir) {
    throw new SessionsError('the folder for the new session is empty', 'send a folder path, or omit cwd to use your home folder', 400);
  }

  let info: Stats;
  try {
    info = await stat(dir);
  } catch {
    throw new SessionsError(
      `there is no folder at ${dir}`,
      'pick a folder that already exists -- the agent is started with that folder as its working directory',
      409,
    );
  }
  if (!info.isDirectory()) {
    throw new SessionsError(
      `${dir} is a file, not a folder`,
      'pick a folder; the new session needs a working directory',
      409,
    );
  }

  const launched = await launchInTerminal({
    cwd: dir,
    cli: payload.cli,
    commandFor: (launcher) => `& '${launcher.replace(/'/g, "''")}'`,
    what: 'a new session',
  });

  return {
    launched: true,
    command: launched.command,
    cwd: dir,
    detail: `opened ${launched.terminal} in ${dir} running ${launched.launcher} with no --session, so the agent starts a fresh one there`,
  };
}

/**
 * Resolve the CLI + terminal and spawn a pwsh that runs `commandFor(launcher)`.
 *
 * Shared by resume and start so both inherit the three traps documented below
 * instead of one of them regressing on its own.
 */
async function launchInTerminal(opts: {
  cwd: string;
  cli: string;
  commandFor: (launcher: string) => string;
  what: string;
}): Promise<{ terminal: string; launcher: string; command: string }> {
  const { cwd, cli, commandFor, what } = opts;

  const launcher = await resolveCli(cli);
  if (!launcher) {
    throw new SessionsError(
      `could not find ${cli} on this machine, so ${what} would open a terminal that cannot start it`,
      `install it (npm i -g free-pi-cli, or npx free-pi-cli@latest once) then retry; to run it by hand now: ` +
        `cd "${cwd}" then ${cli}`,
      502,
    );
  }

  const command = commandFor(launcher);

  // Windows Terminal on this machine is a scoop install, and the scoop shim
  // (`scoop\shims\wt.exe`) is stale: it exits 0 having opened nothing, which is
  // exactly the silent failure this route must not have. So resolve the real
  // executable first and only fall back to bare `wt.exe` when it is genuinely
  // absent -- and say which one ran either way.
  //
  // `-w -1` is deliberately NOT passed. Attaching to "the last window" makes wt
  // hand the tab to the running instance, which on this build drops it without
  // an error (measured: node count unchanged, no tab, exit code 0). A plain
  // spawn opens its own window every time.
  const terminal = await resolveWindowsTerminal();
  if (!terminal) {
    throw new SessionsError(
      `no Windows Terminal found, so ${what} cannot open one`,
      'install it (scoop install windows-terminal) or run this by hand: ' + command,
      502,
    );
  }

  // `wt` returns as soon as it has handed the tab off, so its exit code only
  // proves a terminal window opened -- not that free-pi started. The launcher
  // path is resolved and checked above, which is what makes the difference
  // between a working launch and the 0x80070002 launcher error this replaced.
  try {
    await execFileAsync(terminal, ['-d', cwd, 'pwsh', '-NoExit', '-Command', command]);
  } catch (err) {
    throw new SessionsError(
      `could not open Windows Terminal (${terminal}): ${(err as Error).message}`,
      'run this by hand instead: ' + command,
      502,
    );
  }

  return { terminal, launcher, command };
}

/**
 * Absolute path of the free-pi CLI launcher, or null.
 *
 * Order is deliberate and each candidate is a real file check, because the
 * failure being fixed here was a launch-time PATH lookup that nothing verified:
 *  1. a shim next to node itself (scoop/nvm/volta layouts put the .ps1 shim in
 *     `<nodejs>\bin`), which is where this machine's free-pi-cli.ps1 lives
 *  2. `%APPDATA%\npm\<cli>.cmd`, the default `npm i -g` global prefix
 *  3. PATH, but only to turn it into an absolute path
 */
async function resolveCli(cli: string): Promise<string | null> {
  const dirs = [
    join(process.execPath, '..'),
    join(process.env.APPDATA ?? '', 'npm'),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    // .cmd goes first: pwsh runs it through cmd.exe and it cannot be shadowed by
    // an execution-policy block the way a .ps1 shim can.
    for (const ext of ['.cmd', '.ps1']) {
      const candidate = join(dir, cli + ext);
      try {
        await access(candidate);
        return candidate;
      } catch {
        // try the next one
      }
    }
  }

  const PATH = process.env.PATH ?? '';
  for (const dir of PATH.split(';')) {
    if (!dir.trim()) continue;
    for (const ext of ['.cmd', '.ps1']) {
      const candidate = join(dir.trim(), cli + ext);
      try {
        await access(candidate);
        return candidate;
      } catch {
        // try the next one
      }
    }
  }

  return null;
}

/** the real WindowsTerminal.exe, not the scoop shim that lies about succeeding. */
async function resolveWindowsTerminal(): Promise<string | null> {
  const candidates = [
    join(homedir(), 'scoop', 'apps', 'windows-terminal', 'current', 'WindowsTerminal.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'wt.exe'),
  ];
  for (const path of candidates) {
    if (!path) continue;
    try {
      const info = await stat(path);
      if (info.isFile()) return path;
    } catch {
      // try the next one
    }
  }
  return null;
}
