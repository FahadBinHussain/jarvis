/** Postgres connection + drizzle handle. One pool per process. */

import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';

export type Db = ReturnType<typeof createDb>['db'];

export function createDb(databaseUrl: string) {
  // idleTimeoutMillis: node-pg's 10s default dropped every pooled
  // connection between 5-minute sweeps, so each sweep paid fresh
  // TLS handshakes to the external pooler -- billed egress on
  // render. hold connections across sweeps instead.
  const pool = new Pool({ connectionString: databaseUrl, max: 4, idleTimeoutMillis: 600_000 });
  const db = drizzle(pool, { schema });
  return { db, pool };
}
