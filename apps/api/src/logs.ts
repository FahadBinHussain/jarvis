import { open, stat } from 'node:fs/promises';

/**
 * Tail a workflow's log by seeking -- never reading the whole file.
 *
 * The AI Studio logs run 10-27 MB, so every read is a bounded window at the
 * end (first load) or from the caller's byte offset onward (polls). Three
 * rules keep the tail honest:
 *
 *  - a partial line at the read edge is HELD BACK, not rendered: a half-written
 *    row would otherwise appear once as a fragment and again when it completes.
 *    the returned offset points at the held-back line, so the next poll returns
 *    it whole. the one exception is a first load whose file has no complete line
 *    at all -- an empty panel over a non-empty file would be a silent blank.
 *  - an offset beyond the file size means rotation/truncation, and the whole
 *    buffer is replaced (`reset`), with `skipped` naming bytes a slow or hidden
 *    panel missed. the ui prints that as a visible divider, never as silence.
 *  - a missing file or a missing SECTION_<ID>_LOG is a named failure (LogError
 *    carries a status + fix), because a blank log pane is exactly the silent
 *    degradation this shell forbids.
 */

const TAIL_BYTES = 512 * 1024; // first paint: a few thousand lines, one seek
const MAX_INCREMENT = 2 * 1024 * 1024; // one catch-up read after a long gap
const DEFAULT_LINES = 300;
const MAX_LINES = 2_000;

export class LogError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'LogError';
  }
}

export interface LogTail {
  readonly path: string;
  readonly bytes: number;
  readonly modifiedAt: string;
  readonly lines: string[];
  readonly nextOffset: number;
  /** the buffer must be REPLACED (rotation, truncation, oversized gap). */
  readonly reset: boolean;
  /** bytes dropped between the caller's offset and this window. */
  readonly skipped: number;
}

export interface TailOptions {
  /** caller's byte offset from a previous response; null = full tail. */
  readonly since: number | null;
  readonly lines: number;
}

export async function readLogTail(path: string, options: TailOptions): Promise<LogTail> {
  let info;
  try {
    info = await stat(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new LogError(
        `no log file at ${path}`,
        404,
        `the workflow has not written this file yet (or SECTION_*_LOG points at the wrong place). ` +
          `check the path, run the workflow once, then reload this panel.`,
      );
    }
    if (code === 'EACCES') {
      throw new LogError(`cannot read ${path} (access denied)`, 403, `fix the file's permissions for this user.`);
    }
    throw new LogError(`cannot stat ${path}: ${code ?? String(err)}`, 500, `check the path in apps/api/.env.`);
  }

  const size = info.size;
  const modifiedAt = new Date(info.mtimeMs).toISOString();

  // ---- decide the window -------------------------------------------------
  let start: number;
  let reset = false;
  let skipped = 0;

  if (options.since === null) {
    start = Math.max(0, size - TAIL_BYTES);
  } else if (options.since > size) {
    // rotated or truncated: nothing the caller holds is still in the file.
    start = Math.max(0, size - TAIL_BYTES);
    reset = true;
  } else if (size - options.since > MAX_INCREMENT) {
    // a gap too large to catch up in one read: jump loudly to the tail.
    skipped = size - MAX_INCREMENT - options.since;
    start = size - MAX_INCREMENT;
    reset = true;
  } else {
    start = options.since;
  }

  // ---- read the window (one extra byte to detect a mid-line start) -------
  const from = start > 0 ? start - 1 : 0;
  const length = size - from;
  let buf = Buffer.alloc(0);
  if (length > 0) {
    const handle = await open(path, 'r');
    try {
      buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, from);
    } finally {
      await handle.close();
    }
  }

  const prevIsNewline = start === 0 || buf[start - from - 1] === 0x0a;
  const win = buf.subarray(start - from); // window bytes [start, size)
  const fullTail = options.since === null || reset;

  // ---- drop a half line at the window's head ----------------------------
  let cursor = 0;
  if (!prevIsNewline) {
    const nl = win.indexOf(0x0a);
    if (nl === -1) {
      // nothing complete in the whole window: hold everything back at `start`.
      return { path, bytes: size, modifiedAt, lines: [], nextOffset: start, reset, skipped };
    }
    cursor = nl + 1;
  }

  const body = win.subarray(cursor);
  const lastNl = body.lastIndexOf(0x0a);

  if (lastNl === -1) {
    // no complete line yet. a first load must not render an empty panel over a
    // non-empty file, so there the partial IS shown and the offset jumps past
    // it; polls hold it back until its newline arrives.
    if (fullTail && body.length > 0 && body.toString('utf8').trim() !== '') {
      return {
        path,
        bytes: size,
        modifiedAt,
        lines: [body.toString('utf8').replace(/\r?\n$/, '')],
        nextOffset: size,
        reset,
        skipped,
      };
    }
    return { path, bytes: size, modifiedAt, lines: [], nextOffset: start + cursor, reset, skipped };
  }

  const complete = body.subarray(0, lastNl + 1);
  const nextOffset = start + cursor + lastNl + 1;

  let lines = complete
    .toString('utf8')
    .split('\n')
    .map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (lines.at(-1) === '') lines = lines.slice(0, -1);
  if (lines.length > options.lines) lines = lines.slice(lines.length - options.lines);

  return { path, bytes: size, modifiedAt, lines, nextOffset, reset, skipped };
}

/** Parses + validates the two query params. Throws LogError(400) so a bad
 *  request answers with the same { error, fix } shape as every other failure. */
export function parseTailParams(search: URLSearchParams): TailOptions {
  const linesRaw = search.get('lines') ?? String(DEFAULT_LINES);
  if (!/^\d+$/.test(linesRaw)) {
    throw new LogError(`lines must be a positive integer, got "${linesRaw}"`, 400, `use ?lines=300 (max ${MAX_LINES}).`);
  }
  const lines = Number(linesRaw);
  if (lines < 1 || lines > MAX_LINES) {
    throw new LogError(`lines=${lines} is out of range`, 400, `use ?lines between 1 and ${MAX_LINES}.`);
  }

  const sinceRaw = search.get('since');
  if (sinceRaw === null) return { since: null, lines };
  if (!/^\d+$/.test(sinceRaw)) {
    throw new LogError(`since must be a byte offset, got "${sinceRaw}"`, 400, `pass the nextOffset from the previous response, or omit since for a full tail.`);
  }
  return { since: Number(sinceRaw), lines };
}
