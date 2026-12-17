// runner: unit
/**
 * device-ssh.ts: the ssh transport layer, without any ssh. what is
 * pinned here:
 *  - the minimax record key matches the laptop's live auth.json
 *    (the sha is the real one from the laptop's own file -- a hash
 *    of a path, not a credential -- so a drift fails here instead
 *    of writing a record the app never reads).
 *  - the powershell -EncodedCommand round-trips (base64 utf-16le).
 *  - the install script embeds the credential with generation =
 *    the written generation, and the state with the same one.
 *  - the parsers for the read / install / probe answers.
 *
 * no token value in this file is real: every credential is built
 * here from test-only strings.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  installLiveScript,
  minimaxRecordKey,
  parseInstallResult,
  parseLiveRead,
  parseProbe,
  psEncoded,
  readLiveScript,
  type MinimaxLivePaths,
} from '../src/device-ssh.js';
import { encryptCredential, type MinimaxCredential } from '../src/minimax-cloud.js';
import { randomBytes } from 'node:crypto';

process.env['TOKEN_ENCRYPTION_KEY'] = randomBytes(32).toString('base64');

const PATHS: MinimaxLivePaths = {
  liveDir: 'C:\\Users\\Admin\\.minimax\\auth\\prod\\en\\mcode-public',
  poolDir: 'C:\\Users\\Admin\\AppData\\Roaming\\mainframe\\accounts\\minimax',
};

function makeCred(overrides: Partial<MinimaxCredential> = {}): MinimaxCredential {
  return {
    schemaVersion: 1,
    accessToken: 'access-test',
    refreshToken: 'refresh-test',
    tokenType: 'Bearer',
    clientId: 'mcode-public',
    scopes: ['agent.default'],
    audience: 'agent-backend',
    expiresAtMs: Date.now() + 3600_000,
    generation: 3,
    loginEpoch: 'epoch-test',
    ...overrides,
  };
}

test('the record key matches the laptop live auth.json', () => {
  const key = minimaxRecordKey('C:\\Users\\Admin\\.minimax\\auth');
  const [service, sha] = key.split('\0');
  assert.equal(service, 'com.minimax.mcode.oauth.prod.en');
  // the sha half is the base64url sha256 the laptop's own auth.json
  // carries for this auth home (read off the live file, 2026-12-07).
  assert.equal(sha, 'WlyrjZzlAnwFoGVir9qxwsmxrpo2uHZfQOiXSb1L4GY');
});

test('psEncoded round-trips through base64 utf-16le', () => {
  const script = "$live = 'C:\\Users\\Admin\\.minimax'; Write-Output $live";
  const decoded = Buffer.from(psEncoded(script), 'base64').toString('utf16le');
  assert.equal(decoded, script);
});

test('the install script embeds the credential and the generation', () => {
  const cred = makeCred({ generation: 7, loginEpoch: 'epoch-9' });
  const script = installLiveScript(PATHS, cred, 8);
  // the auth.json payload is embedded as base64: decode it back out
  // of the script and check the record the app will read.
  const authB64 = script.match(/\$authB64 = '([A-Za-z0-9+/=]+)'/)?.[1];
  assert.ok(authB64, 'the script embeds the auth.json base64');
  const auth = JSON.parse(Buffer.from(authB64, 'base64').toString('utf8')) as Record<string, unknown>;
  assert.equal(auth['schemaVersion'], 1);
  const records = auth['records'] as Record<string, Record<string, unknown>>;
  const keys = Object.keys(records);
  assert.equal(keys.length, 1);
  assert.equal(keys[0]?.split('\0')[0], 'com.minimax.mcode.oauth.prod.en');
  // the record generation is the WRITTEN generation, not the
  // credential's own -- the app joins only when record == state.
  assert.equal(records[keys[0] as string]?.['generation'], 8);
  assert.equal(records[keys[0] as string]?.['loginEpoch'], 'epoch-9');
  const stateB64 = script.match(/\$stateB64 = '([A-Za-z0-9+/=]+)'/)?.[1];
  assert.ok(stateB64, 'the script embeds the auth-state.json base64');
  const state = JSON.parse(Buffer.from(stateB64, 'base64').toString('utf8')) as Record<string, unknown>;
  assert.equal(state['generation'], 8);
  assert.equal(state['status'], 'authenticated');
  assert.equal(state['expiresAtMs'], cred.expiresAtMs);
  // the script writes the credential BEFORE the state, and removes
  // the staging files the app reads at boot.
  assert.ok(script.indexOf('auth.json') < script.indexOf('auth-state.json'));
  assert.match(script, /local-runtime\.auth\.json/);
  assert.match(script, /refresh/);
});

test('the read script names the live dir and the pool dir', () => {
  const script = readLiveScript(PATHS);
  assert.match(script, /mcode-public/);
  assert.match(script, /current\.json/);
});

test('the parsers read the probe / install / live answers', () => {
  const probe = parseProbe(
    JSON.stringify({ minimaxLiveDir: true, minimaxPoolDir: true, minimaxHelper: false, appRunning: true }),
  );
  assert.equal(probe.minimaxLiveDir, true);
  assert.equal(probe.minimaxHelper, false);
  assert.equal(probe.appRunning, true);
  const installed = parseInstallResult(
    JSON.stringify({ signedIn: true, generation: 8, loginEpoch: 'epoch-9', appRewrote: false }),
  );
  assert.equal(installed.signedIn, true);
  assert.equal(installed.generation, 8);
  const read = parseLiveRead(
    JSON.stringify({ auth: Buffer.from('{"a":1}').toString('base64'), state: null, current: null }),
  );
  assert.equal(read.authB64, Buffer.from('{"a":1}').toString('base64'));
  assert.equal(read.stateB64, null);
});

test('encryptCredential round-trips (the engine crypto format)', async () => {
  const { decryptToken } = await import('../src/crypto.js');
  const { tokenEncryptionKey } = await import('../src/crypto.js');
  const cred = makeCred();
  const enc = encryptCredential(cred);
  const back = JSON.parse(decryptToken(enc, tokenEncryptionKey())) as MinimaxCredential;
  assert.equal(back.refreshToken, 'refresh-test');
  assert.equal(back.loginEpoch, 'epoch-test');
});
