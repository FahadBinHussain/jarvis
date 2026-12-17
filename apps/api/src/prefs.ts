import type { IncomingMessage, ServerResponse } from 'node:http';
import { dbPool, DbUnavailableError } from './db.js';
import { readBody } from './proxy.js';
import { publishLiveEvent } from './live-events.js';

/**
 * DB-backed operator UI preferences (synced across every device/browser).
 * Stored in `monitor_prefs` (key text primary key, value jsonb, updated_at).
 */

const TAB_ORDER_KEY = 'tab_order';
let ensuredTable = false;

async function ensurePrefsTable(): Promise<void> {
  if (ensuredTable) return;
  const pool = dbPool();
  await pool.query(`
    create table if not exists monitor_prefs (
      key text primary key,
      value jsonb not null,
      updated_at timestamptz not null default now()
    )
  `);
  ensuredTable = true;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.length),
    'cache-control': 'no-store',
  });
  res.end(buf);
}

export async function mountPrefsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  if (path !== '/api/prefs' && path !== '/api/prefs/tab-order') return false;
  const method = req.method ?? 'GET';

  if (path === '/api/prefs' && method === 'GET') {
    try {
      await ensurePrefsTable();
      const { rows } = await dbPool().query<{ key: string; value: unknown }>(
        `select key, value from monitor_prefs where key = $1`,
        [TAB_ORDER_KEY],
      );
      const raw = rows[0]?.value;
      const tabOrder =
        Array.isArray(raw) && raw.every((x) => typeof x === 'string') ? (raw as string[]) : null;
      sendJson(res, 200, { ok: true, tabOrder });
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        sendJson(res, 503, { ok: false, error: err.message });
        return true;
      }
      sendJson(res, 502, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  if (path === '/api/prefs/tab-order' && method === 'POST') {
    try {
      const rawBody = await readBody(req);
      const parsed = JSON.parse(rawBody ? rawBody.toString('utf8') : '{}') as { tabOrder?: unknown };
      if (!Array.isArray(parsed.tabOrder) || !parsed.tabOrder.every((x) => typeof x === 'string' && x.trim().length > 0)) {
        sendJson(res, 400, {
          ok: false,
          error: 'tabOrder must be a non-empty array of section id strings',
        });
        return true;
      }
      const clean = [...new Set(parsed.tabOrder.map((x) => x.trim()))];
      await ensurePrefsTable();
      await dbPool().query(
        `insert into monitor_prefs (key, value, updated_at)
         values ($1, $2::jsonb, now())
         on conflict (key) do update set value = excluded.value, updated_at = now()`,
        [TAB_ORDER_KEY, JSON.stringify(clean)],
      );
      publishLiveEvent('prefs');
      sendJson(res, 200, { ok: true, tabOrder: clean });
    } catch (err) {
      if (err instanceof DbUnavailableError) {
        sendJson(res, 503, { ok: false, error: err.message });
        return true;
      }
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  sendJson(res, 405, { ok: false, error: `${method} not allowed on ${path}` });
  return true;
}
