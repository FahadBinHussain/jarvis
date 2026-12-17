// runner: unit
/**
 * the Muse transport, against a FAKE helper.
 *
 * The api does not implement the switch: it runs the helper and carries what
 * the helper says. So the contract worth pinning is exactly that - the api
 * must SURFACE the helper's verdict, including a refusal, and must not turn a
 * refusal into "printed no json".
 *
 * The contract that matters most (2026-12-04): the helper refuses to open a
 * tab for a stored session that belongs to ANOTHER account. The panel has to
 * show that refusal with the two viewer ids in it, or the operator sees a tab
 * that is quietly somebody else.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MuseError, openTab, switchAccount, forgetAccount } from '../src/muse.js';

function useHelper(body: string): void {
  const dir = mkdtempSync(join(tmpdir(), 'muse-api-test-'));
  const file = join(dir, 'fake-helper.ps1');
  writeFileSync(file, body, 'utf8');
  process.env['SECTION_MUSE_HELPER'] = file;
  // an empty store: the api's fast path reads the store's own files, and this
  // test is about the HELPER path.
  process.env['SECTION_MUSE_STORE'] = mkdtempSync(join(tmpdir(), 'muse-api-store-'));
}

test('the helper json is parsed out of the line the helper prints', async () => {
  useHelper(`
Write-Output 'some noise the helper prints'
Write-Output '@@MUSE@@{"ok":true,"action":"tab","profile":"acct-one","viewerId":"222","expectedViewerId":"222"}'
`);
  const result = await openTab('acct-one');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'tab');
  assert.equal(result.viewerId, '222');
  assert.equal(result.expectedViewerId, '222');
});

test('a REFUSAL reaches the panel with both viewer ids in it', async () => {
  useHelper(`
Write-Output '@@MUSE@@{"ok":false,"action":"tab","profile":"acct-one","message":"these cookies belong to viewer 111, not to 222","viewerId":"111","expectedViewerId":"222"}'
`);
  const result = await openTab('acct-one');
  assert.equal(result.ok, false, 'the refusal must not be reported as success');
  assert.match(result.message, /belong to viewer 111/);
  assert.equal(result.viewerId, '111');
  assert.equal(result.expectedViewerId, '222');
});

test('a helper that refuses without json becomes a readable error, not "printed no json"', async () => {
  useHelper(`
[Console]::Error.WriteLine('the stored session of acct-one cannot be used')
exit 4
`);
  await assert.rejects(
    () => switchAccount('acct-one'),
    (err: unknown) => {
      assert.ok(err instanceof MuseError, 'the api must fail with its own error type');
      assert.match((err as Error).message, /cannot be used/);
      return true;
    },
  );
});

test('a missing account name is refused before anything is run', async () => {
  useHelper(`Write-Output '@@MUSE@@{"ok":true}'`);
  await assert.rejects(
    () => switchAccount(undefined),
    (err: unknown) => {
      assert.ok(err instanceof MuseError);
      assert.match((err as Error).message, /needs an account name/);
      return true;
    },
  );
});

test('a helper that cannot be found says WHERE it looked', async () => {
  process.env['SECTION_MUSE_HELPER'] = join(tmpdir(), 'no-such-helper-here.ps1');
  await assert.rejects(
    () => forgetAccount('acct-one'),
    (err: unknown) => {
      assert.ok(err instanceof MuseError);
      assert.match((err as Error).message, /does not exist/);
      return true;
    },
  );
});
