/** Postgres connection + drizzle handle. One pool per process. */

import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';

export type Db = ReturnType<typeof createDb>['db'];

export function createDb(databaseUrl: string) {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const db = drizzle(pool, { schema });
  return { db, pool };
}
