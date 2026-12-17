/**
 * Sweep cadence (2026-12-17 bandwidth fix): render bills
 * service-initiated egress, and the 5-minute all-accounts sweep was
 * the idle floor (~6.5 MB/h). gmail catch-up is 30m (push is the
 * real path), outlook walks its inbox every tick and the other
 * folders at 30m, proton/yahoo are not swept at all. a boot/manual
 * sweep still syncs everything in full.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EngineConfig } from '../src/config.js';
import type { Db } from '../src/db/client.js';
import type { GmailClient } from '../src/gmail.js';
import type { GraphClient } from '../src/microsoft.js';
import { SyncEngine } from '../src/sync.js';

const cfg = {
  catchupIntervalMs: 5 * 60_000,
  gmailCatchupIntervalMs: 30 * 60_000,
  outlookFullIntervalMs: 30 * 60_000,
  watchRenewWindowMs: 24 * 3_600_000,
} as unknown as EngineConfig;

function buildFake() {
  const rows = [
    { email: 'g@example', provider: 'gmail', historyId: '100', deltaLink: null, watchExpiration: Date.now() + 6 * 86_400_000 },
    {
      email: 'o@example',
      provider: 'outlook',
      historyId: null,
      deltaLink: JSON.stringify({ inbox: 'dl-inbox', junkemail: 'dl-junk' }),
      watchExpiration: null,
    },
    { email: 'p@example', provider: 'proton', historyId: null, deltaLink: null, watchExpiration: null },
    { email: 'y@example', provider: 'yahoo', historyId: null, deltaLink: null, watchExpiration: null },
  ];
  let findManyArg: unknown = null;
  const chain = {
    values: () => chain,
    onConflictDoUpdate: async () => [],
    set: () => chain,
    where: async () => [],
    from: () => chain,
  };
  const db = {
    query: {
      accounts: {
        findMany: async (arg: unknown) => {
          findManyArg = arg;
          return rows;
        },
        findFirst: async () => rows[0],
      },
    },
    insert: () => chain,
    update: () => chain,
    delete: () => chain,
    select: () => ({ from: () => ({ where: async () => [{ max: null }] }) }),
  } as unknown as Db;

  let historyCalls = 0;
  const gmail = {
    listHistory: async () => {
      historyCalls++;
      return { historyId: '100' };
    },
    watch: async () => {
      throw new Error('watch must not renew inside the window');
    },
  } as unknown as GmailClient;

  const walked: string[] = [];
  const graph = {
    folderIds: async () =>
      new Map([
        ['inbox', 'f-inbox'],
        ['junkemail', 'f-junk'],
        ['deleteditems', 'f-del'],
        ['sentitems', 'f-sent'],
        ['archive', 'f-arch'],
        ['drafts', 'f-drafts'],
      ]),
    deltaWalk: async (_email: string, start: string) => {
      walked.push(start);
      return { deltaLink: `dl-next-${start}`, pages: 1 };
    },
  } as unknown as GraphClient;

  return {
    sync: new SyncEngine(cfg, db, gmail, graph),
    historyCalls: () => historyCalls,
    walked,
    findManyArg: () => findManyArg,
  };
}

test('catchup sweep: gmail once per 30m, outlook inbox every tick + full at 30m, proton/yahoo never', async () => {
  const f = buildFake();
  await f.sync.sweep('catchup');
  assert.equal(f.historyCalls(), 1, 'first catchup syncs gmail');
  assert.equal(f.walked.length, 6, 'first catchup walks all outlook folders');
  assert.ok(
    JSON.stringify(f.findManyArg()).includes('historyId'),
    'sweep loads only the columns it reads, not full account rows',
  );

  await f.sync.sweep('catchup');
  assert.equal(f.historyCalls(), 1, 'second catchup inside 30m skips gmail (push covers it)');
  assert.equal(f.walked.length, 7, 'second catchup walks only the outlook inbox');
});

test('boot sweep syncs everything in full regardless of cadence', async () => {
  const f = buildFake();
  await f.sync.sweep('catchup');
  await f.sync.sweep('boot');
  assert.equal(f.historyCalls(), 2, 'boot re-syncs gmail');
  assert.equal(f.walked.length, 12, 'boot walks all outlook folders again');
});
