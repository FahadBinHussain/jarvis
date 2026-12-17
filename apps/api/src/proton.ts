import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Proton VPN switching history, read from the desktop client's own logs
 * (`client-logs.txt` + its rotated `client-logs.N.txt`). The client rotates on
 * restart, so history only reaches back as far as the oldest file still on
 * disk -- the payload says so (`oldest`) instead of implying a full record.
 *
 * Read-only: this never touches the client, its service, or its settings.
 */

export class ProtonError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

export interface ProtonSession {
  /** server as the client names it, e.g. DZ#12 */
  readonly server: string;
  /** "Country DZ - City Algiers" from the attempt that led to it, when logged */
  readonly target: string | null;
  /** CountriesServer = picked by hand, Recent = recent list, Auto = the app */
  readonly trigger: string | null;
  readonly connectedAt: string;
  /** null = the logs never recorded this session ending (still up, or the
   *  client died without logging it) */
  readonly endedAt: string | null;
  readonly seconds: number | null;
}

export interface ProtonHistory {
  readonly dir: string;
  readonly files: readonly string[];
  /** first and last log timestamp seen (ISO, UTC) */
  readonly oldest: string | null;
  readonly newest: string | null;
  /** newest first */
  readonly sessions: readonly ProtonSession[];
}

const LOG_FILE = /^client-logs(\.\d+)?\.txt$/;
const STAMP = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) \|/;
const ATTEMPT = /\[CONNECTION_PROCESS\] (?:Re)?[Cc]onnection attempt to: (.*?)\. Triggered by (\w+)\./;
const CONNECTED = /\[CONNECTION_PROCESS\] Status updated to Connected\. Connected to server (\S+)/;
const DISCONNECT_EVENT = /vpn_disconnection event .*Session time: ([\d.]+)ms/;

/** newest-to-oldest by the number in the name: client-logs.txt is the live one. */
function order(name: string): number {
  const m = name.match(/^client-logs\.(\d+)\.txt$/);
  return m ? Number(m[1]) : 0;
}

export async function readProtonHistory(dir: string): Promise<ProtonHistory> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => LOG_FILE.test(n));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new ProtonError(
      `cannot read Proton VPN log directory ${dir}: ${(err as Error).message}`,
      code === 'ENOENT'
        ? 'Proton VPN is not installed for this user, or SECTION_PROTON_LOGS points at the wrong folder. the client writes to %LOCALAPPDATA%\\Proton\\Proton VPN\\Logs.'
        : 'check the folder permissions, then reload.',
    );
  }
  if (names.length === 0) {
    throw new ProtonError(
      `no client-logs*.txt in ${dir}`,
      'the client has never logged here, or SECTION_PROTON_LOGS points at the wrong folder.',
    );
  }

  // oldest file first so events replay in the order they happened
  names.sort((a, b) => order(b) - order(a));

  const sessions: ProtonSession[] = [];
  const cur: { open: Omit<ProtonSession, 'endedAt' | 'seconds'> | null } = { open: null };
  let pendingTarget: string | null = null;
  let pendingTrigger: string | null = null;
  let oldest: string | null = null;
  let newest: string | null = null;

  const close = (endedAt: string | null, seconds: number | null): void => {
    if (!cur.open) return;
    sessions.push({ ...cur.open, endedAt, seconds });
    cur.open = null;
  };

  for (const name of names) {
    const text = await readFile(join(dir, name), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const stamp = line.match(STAMP)?.[1];
      if (!stamp) continue; // stack-trace continuation lines carry no stamp
      oldest ??= stamp;
      newest = stamp;

      const attempt = line.match(ATTEMPT);
      if (attempt) {
        pendingTarget = attempt[1] ?? null;
        pendingTrigger = attempt[2] ?? null;
        continue;
      }
      const connected = line.match(CONNECTED);
      if (connected) {
        // a second "Connected" with no disconnect between is the same session
        // (the client re-announces after a reconnect); keep the first.
        if (cur.open?.server === connected[1]) continue;
        close(null, null);
        cur.open = { server: connected[1] as string, target: pendingTarget, trigger: pendingTrigger, connectedAt: stamp };
        pendingTarget = null;
        pendingTrigger = null;
        continue;
      }
      const ended = line.match(DISCONNECT_EVENT);
      if (ended) close(stamp, Math.round(Number(ended[1]) / 1000));
    }
  }
  close(null, null);

  if (oldest === null) {
    throw new ProtonError(
      `${names.join(', ')} in ${dir} hold no timestamped lines`,
      'the logs were just rotated or truncated. connect once in the Proton VPN app and reload.',
    );
  }

  return { dir, files: names, oldest, newest, sessions: sessions.reverse() };
}
