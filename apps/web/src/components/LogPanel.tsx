import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { SectionDescriptor } from '@monitor/contracts';
import { fetchLogTail, isProcError, RequestError, type LogProcPayload } from '../api';
import { cx } from '../cx';
import { LogIcon } from './icons';

/**
 * Right half of a split subtab: the live tail of the workflow on the left.
 *
 * First paint seeks the file's end (the api never reads a 27 MB log whole),
 * then polls for bytes after the last offset every 3s -- only while this panel
 * is the active chip AND the tab is visible, so four panels never race a
 * hidden window.
 *
 * The header answers "what is this and is it alive" without reading a single
 * line: the workflow's own label, the script the api's process scan matched
 * (`proc`), and the failure state of the newest lines. Colour, the `[video-id]`
 * and `why failing:` chip are the same rules the youtube dashboard uses
 * (youtube.com\youtube-log-dashboard.py, cls/fmt/lastFailure) so both surfaces
 * read the same log the same way.
 *
 * Failure is a printed reason, not an empty box: { error, fix } from the api
 * renders verbatim in red, and polling continues so a file that appears later
 * fills the panel without a reload. A missing SECTION_<ID>_PROC or a failed
 * process scan arrives inside the same 200 as the tail and renders as a named
 * red strip -- never as a silent "STOPPED". Nothing here ever falls back to
 * another source or shows a blank tail.
 */

const POLL_MS = 3_000;
const NEAR_BOTTOM_PX = 24;
const CLIENT_CAP = 4_000;
/** the chip only ever judges this many newest lines -- "no failures in the
 *  last 120 log lines" is a claim about the buffer, not about the file. */
const FAILURE_WINDOW = 120;

interface PanelState {
  lines: string[];
  offset: number | null;
  path: string | null;
  bytes: number | null;
  modifiedAt: string | null;
  proc: LogProcPayload | null;
}

interface PanelError {
  message: string;
  hint: string;
}

const EMPTY: PanelState = {
  lines: [],
  offset: null,
  path: null,
  bytes: null,
  modifiedAt: null,
  proc: null,
};

export default function LogPanel({
  section,
  active,
}: {
  section: SectionDescriptor;
  /** polling pauses while another chip is shown -- one tail at a time. */
  active: boolean;
}): ReactNode {
  const [state, setState] = useState<PanelState>(EMPTY);
  const [error, setError] = useState<PanelError | null>(null);
  const [follow, setFollow] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const offsetRef = useRef<number | null>(null);
  const followRef = useRef(true);

  const apply = useCallback((payload: Awaited<ReturnType<typeof fetchLogTail>>) => {
    const markers: string[] = [];
    if (payload.skipped > 0) {
      markers.push(`-- ${Math.round(payload.skipped / 1024).toLocaleString()} kb skipped: this panel was behind --`);
    }
    if (payload.reset && payload.skipped === 0) {
      markers.push('-- log was rotated or truncated below this panel\'s offset: buffer replaced --');
    }

    setState((prev) => {
      const lines = payload.reset || prev.offset === null ? [] : prev.lines.slice();
      const next = [...lines, ...markers, ...payload.lines];
      return {
        lines: next.length > CLIENT_CAP ? next.slice(next.length - CLIENT_CAP) : next,
        offset: payload.nextOffset,
        path: payload.path,
        bytes: payload.bytes,
        modifiedAt: payload.modifiedAt,
        proc: payload.proc,
      };
    });
    offsetRef.current = payload.nextOffset;
    setError(null);
  }, []);

  const pull = useCallback(
    async (since: number | null): Promise<void> => {
      try {
        apply(await fetchLogTail(section.id, since));
      } catch (err) {
        const req = err as RequestError;
        setError({ message: req.message, hint: req.hint });
      }
    },
    [section.id, apply],
  );

  // first load: a full tail from the api's own seek. every later poll is
  // incremental from the offset this returned.
  useEffect(() => {
    offsetRef.current = null;
    setState(EMPTY);
    setError(null);
    setFollow(true);
    followRef.current = true;
    void pull(null);
    // reload the tail only when this panel's workflow changes.
  }, [section.id, pull]);

  // poll. skips while inactive or hidden, so switching chips costs nothing.
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void pull(offsetRef.current);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [active, pull]);

  // follow the tail only while the user is actually at the bottom.
  useEffect(() => {
    if (!followRef.current) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.lines]);

  const onScroll = useCallback((): void => {
    const el = bodyRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    if (atBottom !== followRef.current) {
      followRef.current = atBottom;
      setFollow(atBottom);
    }
  }, []);

  const resumeFollow = useCallback((): void => {
    followRef.current = true;
    setFollow(true);
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  // the failure chip judges this panel's own buffer, markers excluded.
  const failureWindow = useMemo(
    () => state.lines.filter((line) => !line.startsWith('-- ')).slice(-FAILURE_WINDOW),
    [state.lines],
  );
  const failure = useMemo(() => lastFailure(failureWindow), [failureWindow]);

  const procError = isProcError(state.proc) ? state.proc : null;
  const refreshed = state.modifiedAt ? new Date(state.modifiedAt).toLocaleTimeString() : null;

  return (
    <div className="logpanel">
      <div className="log-head">
        <div className="log-head-row">
          <span className="wf-ico">
            <LogIcon />
          </span>
          <span className="log-title">{section.label}</span>
          <ProcBadge proc={state.proc} />
          <span className="grow" />
          {!follow && (
            <button type="button" className="log-follow" onClick={resumeFollow} title="jump back to the newest line">
              <span className="log-follow-dot" aria-hidden="true" />
              paused -- follow
            </button>
          )}
        </div>
        <div className="log-head-row is-sub">
          {!error &&
            (failure ? (
              <span className="log-chip log-chip--bad" title={failure}>
                why failing: {failure}
              </span>
            ) : (
              <span className="log-chip log-chip--ok">
                {failureWindow.length === 0
                  ? 'no log lines buffered yet'
                  : `no failures in the last ${failureWindow.length} log lines`}
              </span>
            ))}
          <span className="grow" />
          <span className="log-path" title={state.path ?? section.id}>
            {state.path ?? 'waiting for the api…'}
          </span>
          {state.bytes !== null && (
            <span className="log-meta" title="file size and last write time">
              {formatBytes(state.bytes)}
              {refreshed ? ` · ${refreshed}` : ''}
            </span>
          )}
        </div>
      </div>

      {procError && (
        <div className="log-proc-err" role="alert">
          <b>{procError.error}</b>
          <span>{procError.fix}</span>
        </div>
      )}

      {error ? (
        <div className="log-err" role="alert">
          <p className="log-err-title">{error.message}</p>
          <p className="log-err-hint">{error.hint}</p>
        </div>
      ) : (
        <div className={cx('log-body', active && 'is-active')} ref={bodyRef} onScroll={onScroll} tabIndex={0}>
          {state.lines.length === 0 ? (
            <p className="log-empty">
              {state.bytes === null
                ? 'reading the log…'
                : state.bytes === 0
                  ? `log file is empty (0 bytes): ${state.path}`
                  : 'no complete lines in the log yet -- the last line is still being written.'}
            </p>
          ) : (
            <div className="log-lines">
              {state.lines.map((line, i) => (
                <div
                  key={i}
                  className={line.startsWith('-- ') ? 'log-line is-mark' : cx('log-line', lineClass(line))}
                >
                  {line === '' ? ' ' : line.startsWith('-- ') ? line : highlight(line)}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="log-foot">
        <span className="dim">
          {error ? 'not tailing while the config error stands' : `tailing every ${POLL_MS / 1000}s`}
        </span>
        <span className="dim">
          {state.lines.length > 0 && `${state.lines.length} line${state.lines.length === 1 ? '' : 's'}`}
          {state.lines.length >= CLIENT_CAP ? ` · cap ${CLIENT_CAP}, oldest trimmed` : ''}
        </span>
      </div>
    </div>
  );
}

/** The api's process scan, stated plainly. RUNNING pulses green, STOPPED sits
 *  red, a failed/missing SECTION_<ID>_PROC reads "probe failed" (the full
 *  error + fix renders in the strip below the header, never here as a guess). */
function ProcBadge({ proc }: { proc: LogProcPayload | null }): ReactNode {
  if (!proc) {
    return (
      <span className="log-proc log-proc--wait">
        <span className="log-proc-dot" aria-hidden="true" />
        checking the process…
      </span>
    );
  }
  if (isProcError(proc)) {
    return (
      <span className="log-proc log-proc--bad" title={proc.fix}>
        <span className="log-proc-dot" aria-hidden="true" />
        probe failed
      </span>
    );
  }
  return (
    <span
      className={cx('log-proc', proc.running ? 'log-proc--run' : 'log-proc--stop')}
      title={`${proc.running ? 'running' : 'not running'}: ${proc.script} · checked ${new Date(proc.checkedAt).toLocaleTimeString()}`}
    >
      <span className="log-proc-dot" aria-hidden="true" />
      {proc.running ? 'RUNNING' : 'STOPPED'} {proc.script}
    </span>
  );
}

/* -------------------------------------------------- line reading (ported) */
/* cls()/fmt()/lastFailure() from youtube-log-dashboard.py, kept verbatim in
   their regexes so a line reads identically on both surfaces. */

const MUTED_RE =
  /TAB HIDDEN|poll \d+ \{|focus fake active|background mode active|BROWSER USE TAB SNAPSHOT|video card ready|duration \d+s;|response text changed|response settled|Run control clicked|RUNNING|STOPPED|checking /;
const GOOD_RE =
  /GAME INVENTORY DONE|\] DONE$|BATCH DONE|ACCEPTED|parsed JSON|applied|already has the line|verified|success|complete|recovered/i;
const BAD_RE = /cleaning failed attempt|REJECTED|page shell|no model turn|FAILED|exception|read error|offline|QUOTA-EXHAUSTED|quota block/i;
const WARN_RE =
  /quota|auto switch|attempt \d|failed; retrying|retry|deferred|unavailable|frozen|warning|skipped|processing|gate |HOLD|GONE/i;

function lineClass(line: string): string {
  if (MUTED_RE.test(line)) return 'log-line--muted';
  if (GOOD_RE.test(line)) return 'log-line--good';
  if (BAD_RE.test(line)) return 'log-line--bad';
  if (WARN_RE.test(line)) return 'log-line--warn';
  return '';
}

const FAILURE_NOISE_RE = /TAB SNAPSHOT|PAGE TEXT|PAGE DUMP|BROWSER USE TARGET|poll \d+ \{/i;
const FAILURE_OWN_ID_RE = /\[[A-Za-z0-9_-]{6,}\]/;
const FAILURE_BAD_RE =
  /cleaning failed attempt|failed; retrying|deferred after|REJECTED|no AI Studio account available|CDP LOST|unavailable video removed|quota exhausted, auto switch|_IPCResponseTimeout|batch invocation exit (?!0\b)|batch invocation exit=[^0]|QUOTA-EXHAUSTED|quota block/i;
const FAILURE_GOOD_RE =
  /BATCH DONE|batch invocation exit=0\b|GAME INVENTORY DONE|applied=\d+ kept=0/i;
const FAILURE_SOLO_RE =
  /auto switch|account available|CDP LOST|unavailable video|IPCResponseTimeout|batch invocation|QUOTA-EXHAUSTED|quota block/i;

/** the newest line that reads as a real failure (noise lines and an exit
 *  message with no cause are passed over); null = the window is clean. */
function lastFailure(lines: readonly string[]): string | null {
  let lastBad = -1;
  let lastGood = -1;
  let badLine = '';
  lines.forEach((line, i) => {
    if (FAILURE_NOISE_RE.test(line)) return;
    if (
      FAILURE_BAD_RE.test(line) &&
      (FAILURE_OWN_ID_RE.test(line) || FAILURE_SOLO_RE.test(line))
    ) {
      lastBad = i;
      badLine = line;
    }
    if (FAILURE_GOOD_RE.test(line)) {
      lastGood = i;
    }
  });
  if (lastBad < 0 || lastGood > lastBad) return null;
  return badLine
    .replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} (?:AM|PM) \[[^\]]+\]\s*/, '')
    .replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\s*(?:AM|PM)?\s*(?:\[[^\]]+\]\s*)?/, '')
    .replace(/\s+/g, ' ');
}

/** one line as nodes: `[<11-char video id>]` gets a .vid chip and a rejection
 *  reason gets a .reason underline, same two rewrites fmt() performs. */
function highlight(line: string): ReactNode {
  const nodes: ReactNode[] = [];
  let key = 0;
  const reason = /(cleaning failed attempt: |REJECTED \| )([^|<]+)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = reason.exec(line)) !== null) {
    if (match.index > last) pushIdSpans(nodes, line.slice(last, match.index), () => key++);
    nodes.push(
      <span key={`r${key++}`} className="reason">
        {match[1]}
        {match[2]}
      </span>,
    );
    last = match.index + match[0].length;
  }
  if (last < line.length) pushIdSpans(nodes, line.slice(last), () => key++);
  return nodes;
}

function pushIdSpans(out: ReactNode[], segment: string, nextKey: () => number): void {
  const ids = /\[([A-Za-z0-9_-]{11})\]/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = ids.exec(segment)) !== null) {
    if (match.index > last) out.push(segment.slice(last, match.index));
    out.push(
      <span key={`v${nextKey()}`} className="vid">
        [{match[1]}]
      </span>,
    );
    last = match.index + match[0].length;
  }
  if (last < segment.length) out.push(segment.slice(last));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} b`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kb`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} mb`;
}
