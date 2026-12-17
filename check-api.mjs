// Regression check for the monitor api. Run: node check-api.mjs
// Requires the api to be running (pwsh .\open-monitor.ps1 -NoOpen).
//
// Exits non-zero on any failure so it can gate a change. It asserts the
// contracts in AGENTS.md, including the ones that break silently: root-absolute
// urls inside framed html, the request mount that keeps a framed page's own
// fetches on its backend, and unknown paths answering with a helpful error
// instead of an empty 200.
import { readFileSync } from 'node:fs';

const BASE = process.env.MONITOR_API || 'http://127.0.0.1:8200';
const results = [];

async function check(name, path, expect, test) {
  try {
    const started = Date.now();
    const res = await fetch(`${BASE}${path}`);
    const text = await res.text();
    const ms = Date.now() - started;
    if (expect !== null && res.status !== expect) {
      results.push([name, 'FAIL', `status ${res.status}, wanted ${expect}`, ms]);
      return;
    }
    if (test) {
      const problem = test(text, res);
      if (problem) {
        results.push([name, 'FAIL', problem, ms]);
        return;
      }
    }
    results.push([name, 'ok', `${res.status}, ${text.length}b`, ms]);
  } catch (err) {
    results.push([name, 'FAIL', String(err.message ?? err), 0]);
  }
}

async function checkPost(name, path, body, expect, test) {
  try {
    const started = Date.now();
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    const ms = Date.now() - started;
    if (expect !== null && res.status !== expect) {
      results.push([name, 'FAIL', `status ${res.status}, wanted ${expect}`, ms]);
      return;
    }
    if (test) {
      const problem = test(text, res);
      if (problem) {
        results.push([name, 'FAIL', problem, ms]);
        return;
      }
    }
    results.push([name, 'ok', `${res.status}, ${text.length}b`, ms]);
  } catch (err) {
    results.push([name, 'FAIL', String(err.message ?? err), 0]);
  }
}

await check('api health', '/api/health', 200, (t) => (t.includes('"service":"monitor-api"') ? null : 'missing service field'));

await check(
  'sections list',
  '/api/sections?fresh=1',
  200,
  (t) => {
    let data;
    try {
      data = JSON.parse(t);
    } catch {
      return `not json: ${t.slice(0, 200)}`;
    }
    if (!Array.isArray(data.sections) || data.sections.length < 1) return `no sections: ${t.slice(0, 200)}`;
    // walk the tree: a composite reports only its roots, so a dead child would
    // otherwise pass unnoticed behind a tab that still looks healthy.
    const all = [];
    const walk = (list) => list.forEach((s) => { all.push(s); walk(s.children ?? []); });
    walk(data.sections);

    const unconfigured = all.filter((s) => !s.health.up && /_BASE is not set|is not set in/.test(s.health.detail));
    if (unconfigured.length) return `sections not configured: ${unconfigured.map((s) => s.id).join(', ')}`;
    // patches is the one section allowed to be red here, and only for its own
    // reason: its health is false when a watched binary lost its patch, which is
    // a finding on disk and not a section that failed to answer. the patch
    // checks below name every app that moved and assert the payload around them.
    // agents-md is the same kind of section: its health is false when a copy of
    // your rules is stale, which is a finding on disk too.
    const down = all.filter((s) => !s.health.up && s.id !== 'patches' && s.id !== 'agents-md');
    if (down.length) return `sections down: ${down.map((b) => `${b.id} -> ${b.health.detail}`).join(' | ')}`;
    if (all.some((s) => s.kind === 'embed' && !s.embedPath)) return 'an embed section has no embedPath';
    if (all.some((s) => s.kind !== 'embed' && s.embedPath)) return 'a non-embed section has an embedPath';
    // every root is a composite today (youtube, mail, ai studio), and a
    // composite owns no frame: a logs flag on one would promise a split that
    // cannot render. the flag belongs to framed/status CHILDREN only.
    const splitRoots = data.sections.filter((s) => s.logs === true);
    if (splitRoots.length) return `composite roots declare logs: ${splitRoots.map((s) => s.id).join(', ')}`;
    return null;
  },
);

await check('composite section', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const comp = data.sections.find((s) => s.id === 'aistudio');
  if (!comp) return 'aistudio composite missing from the tab list';
  if (comp.kind !== 'native') return `aistudio should be kind:native, got ${comp.kind}`;
  if (!Array.isArray(comp.children) || comp.children.length !== 5)
    return `expected 5 ai studio workflows, got ${comp.children?.length}`;
  const ids = comp.children.map((c) => c.id).sort().join(',');
  const want = 'aistudio-audio,aistudio-date,aistudio-game,aistudio-image,aistudio-title';
  if (ids !== want) return `workflow set drifted: got ${ids}`;
  // the three review gates frame; the image and audio batches have no server and must not.
  const framed = comp.children.filter((c) => c.kind === 'embed');
  if (framed.length !== 3 || framed.some((c) => !c.embedPath)) return 'a gate is missing its embedPath';
  const status = comp.children.filter((c) => c.kind === 'status');
  if (status.length !== 2) return 'the status sections (image, audio) are missing';
  if (status.some((s) => s.embedPath)) return 'a status section must not advertise an embedPath';
  if (status.some((s) => s.health.pending === undefined)) return 'a batch did not report a queue count';
  // every ai studio workflow declares its log: the split (workflow left,
  // tail right) is what this flag turns on, and all five must agree.
  const nologs = comp.children.filter((c) => c.logs !== true).map((c) => c.id);
  if (nologs.length) return `workflows missing logs: true: ${nologs.join(', ')}`;
  return null;
});

await check('youtube composite', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const comp = data.sections.find((s) => s.id === 'youtube');
  if (!comp) return 'youtube composite missing from the tab list';
  if (comp.kind !== 'native') return `youtube should be kind:native, got ${comp.kind}`;
  if (!Array.isArray(comp.children) || comp.children.length !== 3)
    return `expected 3 youtube workflows, got ${comp.children?.length}`;
  const ids = comp.children.map((c) => c.id).sort().join(',');
  const want = 'youtube-description,youtube-playlist,youtube-rename';
  if (ids !== want) return `workflow set drifted: got ${ids}`;
  // all three read the python dashboard's queues: status panels, never frames.
  if (comp.children.some((c) => c.kind !== 'status')) return 'a youtube workflow should be kind:status';
  if (comp.children.some((c) => c.embedPath)) return 'a status workflow must not advertise an embedPath';
  const missing = comp.children.filter((c) => typeof c.health.pending !== 'number').map((c) => c.id);
  if (missing.length) return `workflows not reporting a queue count: ${missing.join(', ')}`;
  const nologs = comp.children.filter((c) => c.logs !== true).map((c) => c.id);
  if (nologs.length) return `workflows missing logs: true: ${nologs.join(', ')}`;
  return null;
});

await check('mail composite', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const comp = data.sections.find((s) => s.id === 'mail');
  if (!comp) return 'mail composite missing from the tab list';
  if (comp.kind !== 'native') return `mail should be kind:native, got ${comp.kind}`;
  if (!Array.isArray(comp.children) || comp.children.length !== 1)
    return `expected 1 mail child (cloud-mail), got ${comp.children?.length}`;
  const kid = comp.children[0];
  if (kid.id !== 'cloud-mail') return `mail child drifted: got ${kid.id}`;
  // the cloud child is framed DIRECT -- its embedPath must be the cloud
  // shell's own url, not a /embed/ mount. a mount here would mean the
  // direct flag stopped working and the next.js app would never boot.
  if (kid.kind !== 'embed' || !kid.embedPath) return 'cloud-mail is not an embedded section';
  if (kid.embedPath.startsWith('/embed/')) return `cloud-mail embedPath is a proxy mount: ${kid.embedPath}`;
  if (!kid.embedPath.startsWith('https://')) return `cloud-mail embedPath is not the cloud url: ${kid.embedPath}`;
  // no log flag: the cloud shell has no log file to tail.
  if (kid.logs === true) return 'cloud-mail must not declare logs';
  return null;
});

await check('cloud mail health', '/api/sections/cloud-mail/health', 200, (t) => {
  const d = JSON.parse(t);
  const h = d.health;
  if (d.ok !== true || !h) return `cloud-mail health malformed: ${t.slice(0, 200)}`;
  if (h.up !== true) return `cloud-mail down: ${h.detail ?? t.slice(0, 200)}`;
  return null;
});

await check('phone section', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const sec = data.sections.find((s) => s.id === 'phone');
  if (!sec) return 'phone section missing from tab list';
  if (sec.kind !== 'embed') return `phone should be kind:embed, got ${sec.kind}`;
  // framed DIRECT: the proxy cannot carry a never-ending MJPEG response,
  // so the embedPath must be the streamer's own url, not a /embed/ mount.
  if (!sec.embedPath) return 'phone is not an embedded section';
  if (sec.embedPath.startsWith('/embed/')) return `phone embedPath is a proxy mount: ${sec.embedPath}`;
  if (!sec.embedPath.startsWith('http://127.0.0.1:')) return `phone embedPath is not the local streamer: ${sec.embedPath}`;
  if (sec.logs !== true) return 'phone must declare logs: true (the streamer writes phone-screen.log live)';
  return null;
});

await check('phone health', '/api/sections/phone/health', 200, (t) => {
  const d = JSON.parse(t);
  const h = d.health;
  if (d.ok !== true || !h) return `phone health malformed: ${t.slice(0, 200)}`;
  if (h.up !== true) return `phone streamer down: ${h.detail ?? t.slice(0, 200)}`;
  return null;
});

await check('proton section', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const sec = data.sections.find((s) => s.id === 'proton');
  if (!sec) return 'proton section missing from tab list';
  if (sec.kind !== 'status') return `proton should be kind:status, got ${sec.kind}`;
  if (sec.embedPath) return 'proton is a status panel and must not advertise an embedPath';
  return null;
});

await check('proton history', '/api/proton/history', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok || !Array.isArray(data.sessions)) return 'proton history missing ok or sessions array';
  if (data.sessions.length === 0) return 'proton history returned 0 sessions';
  const first = data.sessions[0];
  if (!first.server || !first.connectedAt) return 'proton session missing server or connectedAt';
  return null;
});

// the vault tab: also a status section, answered by the bitwarden cli rather
// than a url. "locked" is the normal resting state and must NOT fail the run --
// what fails it is a payload without state/account/session, or a section that
// claims an address it does not have.
await check('vault section', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const sec = data.sections.find((s) => s.id === 'vault');
  if (!sec) return 'vault section missing from tab list';
  if (sec.kind !== 'status') return `vault should be kind:status, got ${sec.kind}`;
  if (sec.embedPath) return 'vault is a status panel and must not advertise an embedPath';
  return null;
});

await check('vault status', '/api/vault/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return 'vault status missing ok';
  if (!['unlocked', 'locked', 'unauthenticated'].includes(data.state)) {
    return `unexpected vault state ${JSON.stringify(data.state)}`;
  }
  if (!data.account || !('email' in data.account)) return 'vault payload missing account';
  if (!data.session || !('present' in data.session)) return 'vault payload missing session';
  if (!Array.isArray(data.history)) return 'vault payload missing history array';
  return null;
});

// the grant and the window. every history row carries the fields (null when
// the log never knew them), a lock that follows an unlock says how long the
// vault stayed unlocked, and no row may claim "manual lock" any more - that
// label was the api's fallback for "no idea", and it hid the real cause
// (a helper purging the key while the 12-hour grant was still running).
await check('vault history windows', '/api/vault/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!('ttlMinutes' in (data.session ?? {}))) return 'session payload missing ttlMinutes';
  for (const h of data.history ?? []) {
    for (const key of ['ttlMinutes', 'unlockedForSeconds', 'expiredEarly']) {
      if (!(key in h)) return `history row ${h.at} is missing ${key}`;
    }
    if (h.from === 'unlocked' && h.to === 'locked' && h.unlockedForSeconds === null) {
      return `lock row ${h.at} does not say how long the vault stayed unlocked`;
    }
    if (h.context === 'manual lock') return `lock row ${h.at} still claims "manual lock"`;
  }
  return null;
});

// sync changes cli state (it refreshes tokens and a stale token signs the cli
// out), so a test run must never actually trigger it -- only the method guard is
// asserted. the helper's branches (fresh / stale / signed-out) are exercised by
// running bitwarden.com\sync-if-stale.ps1 by hand.
await check('vault sync is POST only', '/api/vault/sync', 405, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (data.ok !== false) return 'a refused sync should carry ok:false';
  if (!data.fix) return 'a refused sync must name the fix';
  return null;
});

// ---- vault unlock approvals (relay model) ---------------------------------
// the queue the engine owns, proxied for the shell. the engine half is built
// in parallel, so the list read accepts EITHER healthy answer: a 200 carrying
// the queue, or a 502 carrying { error, fix } when the engine is down or
// unconfigured. what fails it in both cases is a ciphertext leaking into a
// list response -- the relay strips that field before the shell ever sees it,
// and the check proves it on the raw bytes, not on a parsed shape.
await check('vault approvals list', '/api/vault/unlock-requests', null, (t, res) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (t.includes('"ciphertext"')) return 'a ciphertext field leaked into the approvals list -- the relay must strip it';
  if (res.status === 502) {
    if (data.ok !== false) return 'an engine failure should carry ok:false';
    if (!data.error || !data.fix) return 'an engine failure must name the error and the fix';
    return null;
  }
  if (res.status !== 200) return `status ${res.status}, wanted 200 or 502 (engine down)`;
  const hasRequests = Array.isArray(data.requests);
  const hasSplit = Array.isArray(data.pending) && Array.isArray(data.recent);
  const isBare = Array.isArray(data);
  if (!hasRequests && !hasSplit && !isBare) {
    return `approvals list has neither requests[] nor pending[]+recent[]: ${t.slice(0, 200)}`;
  }
  const rows = isBare ? data : (data.requests ?? [...(data.pending ?? []), ...(data.recent ?? [])]);
  for (const row of rows) {
    if (!row.sid || typeof row.status !== 'string') return `an approval row is missing sid/status: ${JSON.stringify(row).slice(0, 160)}`;
    if (!['pending', 'approved', 'denied', 'expired', 'completed'].includes(row.status)) {
      return `approval ${row.sid} has an unknown status ${JSON.stringify(row.status)}`;
    }
    if ('ciphertext' in row) return `approval ${row.sid} carries a ciphertext field`;
  }
  return null;
});

// the ciphertext fetch is a GET by design (the device's one-time
// fetch), device-authenticated end to end: with no device key the
// ENGINE answers 401 {error, fix} through the proxy -- never a 405,
// and never a ciphertext. a GET must still never APPROVE anything:
// the approve is the POST on this same path, and that stays
// POST-only + origin-gated (the deny check below pins the same
// guard for deny).
await check('vault approvals ciphertext fetch needs a device key', '/api/vault/unlock-requests/mf-vault-check/ciphertext', 401, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.error || !data.fix) return 'a refused fetch must name the error and the fix';
  if (t.includes('"ciphertext"')) return 'a refused fetch must not carry a ciphertext';
  return null;
});

// denying is state-changing too (it tells a waiting device no), so the same
// guard applies -- a GET must not deny anything.
await check('vault approvals deny is POST only', '/api/vault/unlock-requests/mf-vault-check/deny', 405, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (data.ok !== false) return 'a refused denial should carry ok:false';
  if (!data.fix) return 'a refused denial must name the fix';
  return null;
});

// the engine relay's own status. local /api/vault/status stays the cli's
// answer -- this is the queue's health. same two healthy answers as the list:
// 200 with a payload, or 502 with { error, fix } when the engine is down.
await check('vault engine status', '/api/vault/engine-status', null, (t, res) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (t.includes('"ciphertext"')) return 'a ciphertext field leaked into the engine status -- the relay must strip it';
  if (res.status === 502) {
    if (data.ok !== false) return 'an engine failure should carry ok:false';
    if (!data.error || !data.fix) return 'an engine failure must name the error and the fix';
    return null;
  }
  if (res.status !== 200) return `status ${res.status}, wanted 200 or 502 (engine down)`;
  if (typeof data !== 'object' || data === null) return 'engine status is not an object';
  return null;
});

// ---- patch monitor -------------------------------------------------------
// this is the one section whose red is a finding rather than a broken probe: a
// watched binary that stopped carrying its sentinel bytes means a vendor (or
// Windows) rewrote the file over a hand-applied patch, which is exactly what
// the tab exists to say out loud. so the "sections down" gate above exempts it,
// and the checks here assert the payload instead -- including which apps moved,
// printed in the ok line of every run so nobody can miss it.
//
// what DOES fail here is a row that could not be judged: an unset PATCH_* var
// means .env and the registry disagree, and the tab would be showing grey where
// it should show bytes.
await check('patches section', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const sec = data.sections.find((s) => s.id === 'patches');
  if (!sec) return 'patches section missing from tab list';
  if (sec.kind !== 'status') return `patches should be kind:status, got ${sec.kind}`;
  if (sec.embedPath) return 'patches is a status panel and must not advertise an embedPath';
  if (!/^patches: \d+\/\d+/.test(sec.health.detail))
    return `patches health is not the tally line: ${sec.health.detail.slice(0, 200)}`;
  // an app that is not live has to be named in the banner, with its own line --
  // a count alone would make a red tab look identical to a probe failure. an
  // install that is simply gone gets its own clause and never appears under
  // NOT live, because it did not lose a patch.
  const tally = sec.health.detail.match(/^patches: (\d+)\/(\d+)/);
  // the banner has to NAME the apps that are not live, not just count them.
  // the wording moved to "N needing attention (A, B)" when the tab was
  // cleaned up, so that shape counts as naming them too.
  if (tally && tally[1] !== tally[2] && !/are NOT live|needing attention \(|not installed \(/.test(sec.health.detail))
    return `the banner counts ${tally[1]}/${tally[2]} live but names no app: ${sec.health.detail.slice(0, 200)}`;
  return null;
});

/** every assertion the panel reads its rows off, shared by the cached and the
 *  fresh call -- a replayed row and a re-scanned row must be the same row. */
const patchRows = (label) => (t) => {
  let d;
  try {
    d = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (d.ok !== true) return `${label} not ok: ${d.error ?? t.slice(0, 240)}`;
  if (!Array.isArray(d.apps) || d.apps.length === 0) return `${label}: no apps[] -- the registry is empty`;
  if (!d.summary) return `${label}: no summary`;
  if (d.summary.total !== d.apps.length) return `${label}: summary.total ${d.summary.total} vs ${d.apps.length} rows`;
  const KNOWN_VERDICTS = ['live', 'reverted', 'partial', 'unconfigured', 'missing', 'unreadable', 'uninstalled'];
  const unknown = d.apps.filter((a) => !KNOWN_VERDICTS.includes(a.verdict));
  if (unknown.length)
    return `${label}: verdict(s) the panel has no rendering for: ${unknown.map((a) => `${a.id}=${a.verdict}`).join(', ')}`;
  if (d.summary.live + d.summary.attention + d.summary.uninstalled !== d.summary.total)
    return `${label}: live(${d.summary.live}) + attention(${d.summary.attention}) + uninstalled(${d.summary.uninstalled}) != total(${d.summary.total})`;
  // the two absent states are different findings and the counts must prove it:
  // an app whose install folder is gone is not a lost patch, and a row that is
  // neither live nor uninstalled may never hide in that bucket.
  const notLive = d.apps.filter((a) => a.verdict !== 'live');
  const ghost = notLive.filter((a) => a.verdict === 'uninstalled');
  if (d.summary.uninstalled !== ghost.length)
    return `${label}: summary.uninstalled ${d.summary.uninstalled} but ${ghost.length} row(s) say uninstalled (${ghost.map((a) => a.id).join(', ')})`;
  if (d.summary.attention !== notLive.length - ghost.length)
    return `${label}: attention is ${d.summary.attention}, expected ${notLive.length - ghost.length} -- an uninstalled app is being counted as a lost patch`;
  const slots = d.apps.flatMap((a) => a.slots ?? []);
  if (d.scanned + d.replayed !== slots.length)
    return `${label}: scanned(${d.scanned}) + replayed(${d.replayed}) != slots(${slots.length})`;
  if (Number.isNaN(Date.parse(d.checkedAt))) return `${label}: checkedAt is not a timestamp: ${d.checkedAt}`;
  if (!Array.isArray(d.history)) return `${label}: no history array -- the drift log has no surface`;
  for (const h of d.history) {
    if (!h.at || !h.app || !h.kind || !h.detail) return `${label}: drift row without at/app/kind/detail: ${JSON.stringify(h)}`;
  }
  for (const app of d.apps) {
    if (!app.id || !app.label || !app.what) return `${label}: a row is missing id/label/what: ${JSON.stringify(app).slice(0, 160)}`;
    // the re-apply command travels as its own field, so every watched binary
    // must be able to say how it gets put back -- including the green ones.
    if (!app.reapply) return `${app.id}: no reapply command`;
    if (!app.detail) return `${app.id}: verdict ${app.verdict} with an empty detail line`;
    if (!Array.isArray(app.slots) || app.slots.length === 0) return `${app.id}: no slots`;
    for (const s of app.slots) {
      if (!s.env) return `${app.id}: a slot does not name the env var holding its path`;
      if (s.checks.length === 0 && !s.error) return `${app.id}/${s.env}: judged without counting one byte`;
      if (s.fuse && s.fuse.states.length !== s.fuse.names.length)
        return `${app.id}/${s.env}: fuse wire has ${s.fuse.states.length} states for ${s.fuse.names.length} names`;
      for (const c of s.checks) {
        if (!c.patch || !c.needle || !c.expect) return `${app.id}/${s.env}: check row missing patch/needle/expect: ${JSON.stringify(c)}`;
        // "found" is the measurement; a blank one would read like a pass.
        if (typeof c.found !== 'string' || !c.found) return `${app.id}/${s.env}: check ${c.patch} reports no measurement`;
      }
    }
    // one row per patch we did, and the file breakdown hangs under that row.
    if (!Array.isArray(app.patches) || app.patches.length === 0) return `${app.id}: no patches[]`;
    for (const p of app.patches) {
      if (!p.name) return `${app.id}: a patch row has no name`;
      if (!Array.isArray(p.slots) || p.slots.length === 0) return `${app.id}/${p.name}: no files under the patch`;
      for (const s of p.slots) {
        if (s.checks.length === 0 && !s.error) return `${app.id}/${p.name}/${s.env}: a file under a patch proves nothing`;
        for (const c of s.checks) {
          if (c.patch !== p.name) return `${app.id}/${p.name}: a sentinel under it belongs to "${c.patch}"`;
        }
      }
    }
    // every sentinel of the app belongs to exactly one of its patches.
    const seen = new Set(app.patches.flatMap((p) => p.slots.flatMap((s) => s.checks.map((c) => c.patch))));
    for (const c of app.slots.flatMap((s) => s.checks)) {
      if (!seen.has(c.patch)) return `${app.id}: the sentinel of "${c.patch}" is in no patch row`;
    }
    // the app's verdict is the worst of its patch rows.
    const patchNotLive = app.patches.filter((p) => p.verdict !== 'live');
    if (app.verdict === 'live' && patchNotLive.length > 0)
      return `${app.id}: called live while ${patchNotLive.length} patch row(s) are not live`;
    if (app.verdict !== 'live' && patchNotLive.length === 0)
      return `${app.id}: called ${app.verdict} while every patch row is live -- nothing moved`;
    const checks = app.slots.flatMap((s) => s.checks);
    const failed = checks.filter((c) => !c.ok).length;
    const errored = app.slots.filter((s) => s.error).length;
    if (app.verdict === 'live' && (failed > 0 || errored > 0))
      return `${app.id}: called live with ${failed} failing and ${errored} unreadable check(s)`;
    if (app.verdict !== 'live' && failed === 0 && errored === 0)
      return `${app.id}: called ${app.verdict} while every check passed -- nothing moved`;
  }
  return null;
};

await check('patches payload', '/api/patches', 200, patchRows('patches payload'));
await check('patches fresh payload', '/api/patches?fresh=1', 200, patchRows('patches fresh payload'));

// the fingerprint cache is the whole reason this tab can poll at 10s, so prove
// it: fresh=1 must re-read every file instead of trusting stored verdicts, and
// what it measures must agree with what the replay just said.
try {
  const started = Date.now();
  const cached = await (await fetch(`${BASE}/api/patches`)).json();
  const fresh = await (await fetch(`${BASE}/api/patches?fresh=1`)).json();
  if (cached.ok !== true) throw new Error(`cached read not ok: ${cached.error}`);
  if (fresh.ok !== true) throw new Error(`fresh read not ok: ${fresh.error}`);
  const slots = cached.apps.flatMap((a) => a.slots);
  if (fresh.scanned !== slots.length || fresh.replayed !== 0) {
    throw new Error(`fresh=1 re-read ${fresh.scanned}/${slots.length} file(s) and still replayed ${fresh.replayed} -- the flag must bypass the fingerprint cache`);
  }
  const moved = cached.apps
    .map((a) => ({ id: a.id, from: a.verdict, to: fresh.apps.find((b) => b.id === a.id)?.verdict }))
    .filter((r) => r.from !== r.to);
  if (moved.length) throw new Error(`replay disagrees with a byte scan: ${moved.map((m) => `${m.id} ${m.from} -> ${m.to}`).join(' | ')}`);
  const blind = cached.apps.filter((a) => a.verdict === 'unconfigured').map((a) => `${a.id} (${a.slots.find((s) => s.error)?.env ?? '?'} unset)`);
  if (blind.length) throw new Error(`watched paths with no configured file: ${blind.join(', ')} -- set them in apps/api/.env`);
  const attention = cached.apps.filter((a) => a.verdict !== 'live' && a.verdict !== 'uninstalled');
  const ghosted = cached.apps.filter((a) => a.verdict === 'uninstalled');
  results.push([
    'patches replay == fresh scan',
    'ok',
    `${cached.summary.live}/${cached.summary.total} live, ${slots.length} file(s) byte-checked in two ways` +
      (attention.length ? ` -- PATCH GONE: ${attention.map((a) => `${a.label} (${a.verdict})`).join(', ')}` : '') +
      (ghosted.length ? ` -- NOT INSTALLED (no patch lost): ${ghosted.map((a) => a.label).join(', ')}` : ''),
    Date.now() - started,
  ]);
} catch (err) {
  results.push(['patches replay == fresh scan', 'FAIL', String(err.message ?? err), 0]);
}

// ---- the agents.md sync ----------------------------------------------------
// the tab replaced a console window, so the contract it has to keep is: every
// copy is judged by comparing the file on disk with the source, and a target
// nobody could judge is never counted as healthy.
//
// what fails here is a row that could not be judged -- an unset
// SECTION_AGENTS_MD_* var means .env and the registry disagree, and the tab
// would be showing grey where it should be showing bytes. what does NOT fail
// is a stale copy: a stale copy is a finding, and it is printed in the ok line
// so nobody can miss it.
await check('agents-md section', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const sec = data.sections.find((s) => s.id === 'agents-md');
  if (!sec) return 'agents-md section missing from tab list';
  if (sec.kind !== 'status') return `agents-md should be kind:status, got ${sec.kind}`;
  if (sec.embedPath) return 'agents-md is a status panel and must not advertise an embedPath';
  if (!/^agents-md: /.test(sec.health.detail))
    return `agents-md health is not its own line: ${sec.health.detail.slice(0, 200)}`;
  // the banner has to say whether the watcher is alive: a dead watcher is the
  // reason every copy can go stale, so it may never be missing from the line.
  if (!/watcher (running|NOT running)/.test(sec.health.detail))
    return `the banner does not say whether the watcher is running: ${sec.health.detail.slice(0, 200)}`;
  return null;
});

/** every assertion the panel reads its rows off. */
const syncRows = (label) => (t) => {
  let d;
  try {
    d = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (d.ok !== true) return `${label} not ok: ${d.error ?? t.slice(0, 240)}`;
  if (!Array.isArray(d.targets) || d.targets.length === 0) return `${label}: no targets[] -- the registry is empty`;
  if (!d.summary) return `${label}: no summary`;
  if (d.summary.total !== d.targets.length)
    return `${label}: summary.total ${d.summary.total} vs ${d.targets.length} rows`;
  const KNOWN = [
    'synced', 'linked', 'reported', 'stale', 'oversize', 'missing', 'pending',
    'link-broken', 'reported-failed', 'not-installed', 'unverified',
  ];
  const unknown = d.targets.filter((r) => !KNOWN.includes(r.verdict));
  if (unknown.length)
    return `${label}: verdict(s) the panel has no rendering for: ${unknown.map((r) => `${r.id}=${r.verdict}`).join(', ')}`;
  if (!d.source || !('error' in d.source ? true : d.source.path))
    return `${label}: no source (the tab has nothing to compare against)`;
  if (!d.watcher) return `${label}: no watcher block -- the panel cannot say whether anything is keeping the copies equal`;
  if (Number.isNaN(Date.parse(d.checkedAt))) return `${label}: checkedAt is not a timestamp: ${d.checkedAt}`;
  // the five buckets must add up: healthy, broken, and the three that are
  // neither -- "never checked", "never installed" and "waiting for the app to
  // write its own file" are different findings and none may hide in the
  // broken count.
  const HEALTHY = ['synced', 'linked', 'reported'];
  const BROKEN = ['stale', 'oversize', 'missing', 'link-broken', 'reported-failed'];
  const healthy = d.targets.filter((r) => HEALTHY.includes(r.verdict)).length;
  const broken = d.targets.filter((r) => BROKEN.includes(r.verdict)).length;
  const absent = d.targets.filter((r) => r.verdict === 'not-installed').length;
  const blind = d.targets.filter((r) => r.verdict === 'unverified').length;
  const waiting = d.targets.filter((r) => r.verdict === 'pending').length;
  if (d.summary.ok !== healthy) return `${label}: summary.ok ${d.summary.ok} vs ${healthy} healthy row(s)`;
  if (d.summary.attention !== broken) return `${label}: summary.attention ${d.summary.attention} vs ${broken} broken row(s)`;
  if (d.summary.notInstalled !== absent) return `${label}: summary.notInstalled ${d.summary.notInstalled} vs ${absent} row(s)`;
  if (d.summary.unverified !== blind) return `${label}: summary.unverified ${d.summary.unverified} vs ${blind} row(s)`;
  if (d.summary.pending !== waiting) return `${label}: summary.pending ${d.summary.pending} vs ${waiting} row(s)`;
  if (healthy + broken + absent + blind + waiting !== d.summary.total)
    return `${label}: the five buckets (${healthy}+${broken}+${absent}+${blind}+${waiting}) do not add up to ${d.summary.total}`;
  for (const r of d.targets) {
    if (!r.id || !r.label || !r.kind || !r.verdict || !r.detail)
      return `${label}: a row is missing id/label/kind/verdict/detail: ${JSON.stringify(r).slice(0, 200)}`;
    // a broken row has to say what to do about it, or the reader is left
    // staring at a red row with no way out of it.
    if (BROKEN.includes(r.verdict) && !r.fix)
      return `${label}: ${r.id} is ${r.verdict} and prints no fix`;
    // the panel asks before it retries a target that opens a browser tab, so
    // every row has to say whether it is that kind of target.
    if (typeof r.needsBrowser !== 'boolean')
      return `${label}: ${r.id} does not say whether it needs a browser (needsBrowser)`;
    // a row that claims to be in sync has to have been measured against the
    // source, and the source has to have been readable in the first place.
    if (r.verdict === 'synced' && !('error' in d.source))
      if (!r.path || !Number.isFinite(r.size))
        return `${label}: ${r.id} claims to be in sync but carries no path/size`;
  }
  return null;
};

await check('agents-sync payload', '/api/agents-sync', 200, syncRows('agents-sync payload'));

// the run route actually rewrites every copy, so a test run must not press it:
// a sync that fires while someone is reading a diff is worse than no test. what
// IS asserted is the method guard -- a GET on it must not run a sync.
await check('agents-sync run is POST only', '/api/agents-sync/run', 405, (t) =>
  t.includes('POST only') ? null : `expected a method refusal, got: ${t.slice(0, 200)}`,
);

// the run route takes an optional body: {"includeMuse":true} asks for the one
// target that drives a browser tab. a body that says anything else is refused
// BEFORE the watcher is started -- so this check is loud and safe: no sync
// runs, no browser opens.
await checkPost('agents-sync run refuses a non-boolean includeMuse', '/api/agents-sync/run', { includeMuse: 'yes' }, 502, (t) =>
  t.includes('includeMuse') ? null : `expected a refusal that names includeMuse, got: ${t.slice(0, 200)}`,
);

// the summary the api's own health line is built from has to agree with the
// payload it printed, so the banner can never contradict the rows.
try {
  const started = Date.now();
  const payload = await (await fetch(`${BASE}/api/agents-sync`)).json();
  const sections = await (await fetch(`${BASE}/api/sections?fresh=1`)).json();
  const sec = sections.sections.find((s) => s.id === 'agents-md');
  if (!sec) throw new Error('agents-md missing from the tab list');
  const banner = sec.health.detail.match(/^agents-md: (\d+)\/(\d+) copies match/);
  if (!banner) throw new Error(`the banner does not carry the tally: ${sec.health.detail.slice(0, 200)}`);
  if (Number(banner[1]) !== payload.summary.ok || Number(banner[2]) !== payload.summary.total)
    throw new Error(`the banner says ${banner[1]}/${banner[2]} but the payload says ${payload.summary.ok}/${payload.summary.total}`);
  const broken = payload.targets.filter((r) => ['stale', 'oversize', 'missing', 'link-broken', 'reported-failed'].includes(r.verdict));
  const absent = payload.targets.filter((r) => r.verdict === 'not-installed');
  const blind = payload.targets.filter((r) => r.verdict === 'unverified');
  results.push([
    'agents-sync banner == payload',
    'ok',
    `${payload.summary.ok}/${payload.summary.total} in sync` +
      (broken.length ? ` -- NEEDS ATTENTION: ${broken.map((r) => `${r.label} (${r.verdict})`).join(', ')}` : '') +
      (blind.length ? ` -- UNVERIFIED: ${blind.map((r) => r.label).join(', ')}` : '') +
      (absent.length ? ` -- NOT INSTALLED (nothing lost): ${absent.map((r) => r.label).join(', ')}` : '') +
      ` · watcher ${payload.watcher.running ? `running (pid ${payload.watcher.pid})` : 'NOT running'}`,
    Date.now() - started,
  ]);
} catch (err) {
  results.push(['agents-sync banner == payload', 'FAIL', String(err.message ?? err), 0]);
}

// ---- the github tab -------------------------------------------------------
// one tab, one subtab per project that lives in a github repo. the first is
// lumen-agent (the bridge behind lumen-sg.onrender.com). the shape is
// generic on purpose: the next ten projects are a manifest entry and their
// own SECTION_GITHUB_<REPO>_* vars -- no new collector, no new panel.
//
// the red here is a finding, not a broken probe: a project whose service is
// down, or whose watchdog is not seeing what it should, is exactly what the
// tab exists to say out loud.
await check('github composite', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const comp = data.sections.find((s) => s.id === 'github');
  if (!comp) return 'the github tab is missing from the tab list';
  if (comp.kind !== 'native') return `github should be kind:native, got ${comp.kind}`;
  if (comp.embedPath) return 'the github tab is a composite and must not advertise an embedPath';
  if (!Array.isArray(comp.children) || comp.children.length === 0) return 'the github tab has no children';
  for (const kid of comp.children) {
    if (kid.kind !== 'status') return `${kid.id} should be kind:status, got ${kid.kind}`;
    if (kid.embedPath) return `${kid.id} is a status child and must not advertise an embedPath`;
    if (!kid.health.detail) return `${kid.id} carries no health detail`;
    // the subtab is named after the repo, so the id must carry it too
    if (!kid.id.startsWith('github-')) return `${kid.id} does not carry the github-<repo> id shape`;
  }
  return null;
});

await check('github project payload', '/api/github/lumen-agent', 200, (t) => {
  let d;
  try {
    d = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (d.ok !== true) return `not ok: ${d.error ?? t.slice(0, 240)}`;
  if (!d.project || !d.project.label) return 'no project identity';
  if (!Array.isArray(d.checks) || d.checks.length === 0) return 'no checks[] -- nothing was checked';
  if (typeof d.up !== 'boolean') return 'no up/down verdict';
  for (const c of d.checks) {
    if (!c.id || !c.label || typeof c.ok !== 'boolean' || !c.detail)
      return `a check is missing id/label/ok/detail: ${JSON.stringify(c).slice(0, 160)}`;
  }
  // a live probe and the project's own report are different sources, and the
  // payload has to keep them apart -- a project can be up right now and still
  // have a watchdog that is not seeing everything.
  if (!('service' in d) || !('watch' in d)) return 'the payload does not separate the live probe from the watchdog report';
  return null;
});

// an unknown project answers with the fix, not an empty 200.
await check('github unknown project', '/api/github/no-such-project', 404, (t) =>
  t.includes('fix') ? null : `expected a fix with the 404, got: ${t.slice(0, 200)}`,
);

// the minimax code sub tab: this api only runs the minimax helper and renders
// what it
// says, so these assert the shape the panel reads -- and that a press with a
// non-email label is refused BEFORE the helper is touched. nothing here
// switches an account or starts a sign-in on purpose: either one rotates or
// replaces a refresh token, and a test run must never burn one. that also rules
// out POSTing an empty { } to /login to prove the email is optional -- that
// would launch a real device code, so the optionality lives in minimax.ts
// (startLogin only appends the profile when a real email arrived) and is read
// there, while the label refusal below is what a test can assert safely.
await check('accounts pool composite', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  if (data.sections.some((s) => s.id === 'minimax'))
    return 'a root section called minimax is still in the tab list -- minimax code is a sub tab now';
  if (data.sections.some((s) => s.id === 'adcode'))
    return 'adcode is a root section -- it belongs under accounts pool as a sub tab';
  if (data.sections.some((s) => s.id === 'trae'))
    return 'trae is a root section -- it belongs under accounts pool as a sub tab';
  if (data.sections.some((s) => s.id === 'antigravity'))
    return 'antigravity is a root section -- it belongs under accounts pool as a sub tab';
  if (data.sections.some((s) => s.id === 'freebuff'))
    return 'freebuff is a root section -- it belongs under accounts pool as a sub tab';
  if (data.sections.some((s) => s.id === 'qoder'))
    return 'qoder is a root section -- it belongs under accounts pool as a sub tab';
  if (data.sections.some((s) => s.id === 'workbuddy'))
    return 'workbuddy is a root section -- it belongs under accounts pool as a sub tab';
  const comp = data.sections.find((s) => s.id === 'accounts-pool');
  if (!comp) return 'accounts-pool composite missing from the tab list';
  if (comp.kind !== 'native') return `accounts-pool should be kind:native, got ${comp.kind}`;
  if (!Array.isArray(comp.children) || comp.children.length !== 7)
    return `expected 7 pooled account services, got ${comp.children?.length}`;
  const ids = comp.children.map((c) => c.id).sort().join(',');
  if (ids !== 'adcode,antigravity,freebuff,minimax-code,qoder,trae,workbuddy') return `pool set drifted: got ${ids}`;
  if (comp.logs === true) return 'a composite root must not declare logs: it owns no file of its own';
  for (const kid of comp.children) {
    if (kid.kind !== 'status') return `${kid.id} should be kind:status, got ${kid.kind}`;
    // no server to frame: every child shells out to a helper in the private repo
    // renders its own verbs, so neither a mount path nor a log tail belongs.
    if (kid.embedPath) return `${kid.id} is a status panel and must not advertise an embedPath`;
    if (kid.logs === true) return `${kid.id} must not declare logs: true`;
    if (!kid.health.detail.startsWith(`${kid.id}:`))
      return `${kid.id} report should carry its section id as the prefix: ${kid.health.detail.slice(0, 160)}`;
  }
  return null;
});

await check('minimax status', '/api/minimax/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return `minimax status came back not ok: ${t.slice(0, 300)}`;
  if (typeof data.live?.signedIn !== 'boolean') return 'minimax payload missing live.signedIn';
  if (!Array.isArray(data.profiles)) return 'minimax payload missing profiles array';
  if (data.counts?.profiles !== data.profiles.length) {
    return `counts.profiles (${data.counts?.profiles}) does not match the rows (${data.profiles.length})`;
  }
  if (!data.helper) return 'minimax payload does not name the helper it ran';
  for (const row of data.profiles) {
    if (!row.email || !row.email.includes('@')) return `a profile row is not keyed by email: ${JSON.stringify(row)}`;
    // the panel shows who named the key; absent means the helper stopped saying.
    if (!('emailSource' in row)) return `profile ${row.email} has no emailSource field`;
    if (!('state' in row) || !('grantDead' in row)) return `profile ${row.email} missing state or grantDead`;
    // the panel tints a row red when this lands on today's date; absent means
    // the helper stopped stamping switches.
    if (!('switchedAt' in row)) return `profile ${row.email} has no switchedAt field`;
    // the row the operator is IN right now reads its switch time from
    // current.json, which is written at every switch -- a null here means the
    // live account silently lost its red tint.
    if (row.isActive && !row.switchedAt) return `the active profile ${row.email} has no switchedAt`;
  }
  if (data.login !== null) {
    if (!data.login.phase || !data.login.updatedAt) return 'a login phase needs phase and updatedAt';
  }
  if (!('rebankedProfile' in data)) return 'minimax payload missing rebankedProfile';
  // the naming-after path: an unnamed live sign-in is the only case these may
  // carry a value, and the panel reads them to say WHICH sign-in needs a name.
  for (const key of ['displayName', 'realUserID', 'identityError']) {
    if (!(key in data.live)) return `minimax payload missing live.${key}`;
  }
  if (data.live.email && (data.live.displayName !== null || data.live.realUserID !== null)) {
    return `live.${data.live.email} is already named, so the helper must not report an unnamed-sign-in identity`;
  }
  return null;
});

await check('minimax use is POST only', '/api/minimax/use', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused switch should carry ok:false';
  if (!data.fix) return 'a refused switch must name the fix';
  return null;
});

// The daily check-in: the api runs the helper's `signin` verb, which renews a
// lapsed profile's token so its seven-day panel can be read. This asserts the
// shape the check-in column reads -- and that an unreadable row is DESCRIBED
// rather than dropped, because one dead chain must not hide the other fifteen.
await check('minimax signin', '/api/minimax/signin', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return `minimax signin came back not ok: ${t.slice(0, 300)}`;
  // the zone decides when "today" rolls over, so the column cannot render
  // without it: an IANA name (Region/City), never an offset.
  if (typeof data.timezoneId !== 'string' || !data.timezoneId.includes('/')) {
    return `minimax signin did not name an IANA timezoneId: ${JSON.stringify(data.timezoneId)}`;
  }
  if (!Array.isArray(data.rows)) return 'minimax signin missing rows array';
  if (data.counts?.profiles !== data.rows.length) {
    return `counts.profiles (${data.counts?.profiles}) does not match the rows (${data.rows.length})`;
  }
  const known = new Set(['upcoming', 'claimable', 'claimed', 'disabled']);
  for (const row of data.rows) {
    if (!row.email || !row.email.includes('@')) return `a check-in row is not keyed by email: ${JSON.stringify(row)}`;
    if (row.status === null) {
      // a null status is only honest when the row says WHY it could not be read.
      if (typeof row.detail !== 'string' || row.detail === '') {
        return `check-in row ${row.email} is unreadable but carries no detail saying why`;
      }
      continue;
    }
    if (!known.has(row.status)) {
      return `check-in row ${row.email} has an unknown status ${JSON.stringify(row.status)}`;
    }
    if (typeof row.dayNo !== 'number' || row.dayNo < 1 || row.dayNo > 7) {
      return `check-in row ${row.email} has dayNo ${JSON.stringify(row.dayNo)}, outside the seven-day cycle`;
    }
  }
  return null;
});

// claiming is state-changing (it rotates that profile's token first), so it must
// not be reachable by a GET.
await check('minimax signin-claim is POST only', '/api/minimax/signin-claim', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused claim should carry ok:false';
  if (!data.fix) return 'a refused claim must name the fix';
  return null;
});

// the adcode sub tab: same contract as minimax code -- the api only runs
// the adcode helper. "nobody signed in" and "the live sign-in is anonymous"
// are normal states, so this asserts the shape the panel reads, not a verdict.
// nothing here switches or banks an account on purpose: a switch closes and
// reopens the IDE, and banking writes the live identity into the pool, so those
// paths stay manual.
await check('adcode status', '/api/adcode/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return `adcode status came back not ok: ${t.slice(0, 300)}`;
  if (typeof data.live?.signedIn !== 'boolean') return 'adcode payload missing live.signedIn';
  if (typeof data.app?.running !== 'boolean') return 'adcode payload missing app.running';
  if (!Array.isArray(data.profiles)) return 'adcode payload missing profiles array';
  if (data.counts?.profiles !== data.profiles.length) {
    return `counts.profiles (${data.counts?.profiles}) does not match the rows (${data.profiles.length})`;
  }
  if (data.counts?.appRunning !== data.app?.running) return 'counts.appRunning disagrees with app.running';
  if (!data.helper) return 'adcode payload does not name the helper it ran';
  if (!('anonymous' in data.live)) return 'adcode live payload missing anonymous';
  if (!('identityFile' in data.live)) return 'adcode live payload missing identityFile';
  if (!('rebankedProfile' in data)) return 'adcode payload missing rebankedProfile';
  // a one-provider account is exactly where powershell likes to unroll the array
  // into a bare string; the panel and the api both read this as a list.
  if (!Array.isArray(data.live.providers)) {
    return `adcode live.providers must be an array, got ${JSON.stringify(data.live.providers)}`;
  }
  // an identity with no email is exactly the anonymous case: it has no address
  // to key a profile by, and the panel renders the link-first instruction.
  if (data.live.signedIn && data.live.email === null && data.live.anonymous !== true) {
    return 'a live sign-in with no email must be reported as anonymous';
  }
  if (data.live.anonymous && data.live.email) return 'an anonymous sign-in must not carry an email';
  if (!data.live.detail) return 'adcode live payload missing its detail line';
  for (const row of data.profiles) {
    if (!row.email || !row.email.includes('@')) return `a profile row is not keyed by email: ${JSON.stringify(row)}`;
    // the panel shows who named the key; absent means the helper stopped saying.
    if (!('emailSource' in row)) return `profile ${row.email} has no emailSource field`;
    if (!('state' in row) || !('grantDead' in row)) return `profile ${row.email} missing state or grantDead`;
    if (!('uidFingerprint' in row)) return `profile ${row.email} missing uidFingerprint`;
    // the panel tints a row red when this lands on today's date; absent means
    // the helper stopped stamping switches.
    if (!('switchedAt' in row)) return `profile ${row.email} has no switchedAt field`;
    // the row the operator is IN right now reads its switch time from
    // current.json, which is written at every switch -- a null here means the
    // live account silently lost its red tint.
    if (row.isActive && !row.switchedAt) return `the active profile ${row.email} has no switchedAt`;
    if (!Array.isArray(row.providers)) {
      return `profile ${row.email} providers must be an array, got ${JSON.stringify(row.providers)}`;
    }
  }
  return null;
});

await check('adcode use is POST only', '/api/adcode/use', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused switch should carry ok:false';
  if (!data.fix) return 'a refused switch must name the fix';
  return null;
});

await check('adcode open is POST only', '/api/adcode/open', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused open should carry ok:false';
  if (!data.fix) return 'a refused open must name the fix';
  return null;
});

// the ai usage bars: the same session + weekly windows ADCode's own usage
// dialog shows. an account with no active profile, or one whose chain is spent,
// is a normal state -- the helper refuses and the api carries error + fix, so
// both 200 and 502 are accepted here; a 200 must be internally consistent.
await check('adcode usage', '/api/adcode/usage', null, (t, res) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (res.status === 502) {
    if (data.ok !== false) return 'a refused usage read should carry ok:false';
    if (!data.error || !data.fix) return 'a refused usage read must name the error and the fix';
    return null;
  }
  if (res.status !== 200) return `status ${res.status}, wanted 200 or 502`;
  if (data.ok !== true) return `adcode usage came back not ok: ${t.slice(0, 300)}`;
  if (!data.profile || !data.profile.includes('@')) return 'adcode usage did not name the profile it read';
  if (typeof data.blocked !== 'boolean') return 'adcode usage missing blocked';
  if (typeof data.unlimited !== 'boolean') return 'adcode usage missing unlimited';
  if (!data.checkedAt || Number.isNaN(Date.parse(data.checkedAt))) return 'adcode usage has no readable checkedAt';
  for (const name of ['session', 'weekly']) {
    const w = data[name];
    if (!w || typeof w !== 'object') return `adcode usage missing the ${name} window`;
    for (const field of ['limit', 'used', 'held', 'spent', 'remaining', 'percent']) {
      if (typeof w[field] !== 'number') return `${name}.${field} is not a number`;
    }
    // the bar is a lie if these two do not hold: spent is used + held, and the
    // percent is spent over the window's own limit.
    if (Math.abs(w.spent - (w.used + w.held)) > 1e-6) return `${name}.spent is not used+held`;
    const expected = w.limit > 0 ? Math.round((w.spent / w.limit) * 10000) / 100 : 0;
    if (Math.abs(w.percent - expected) > 0.02) {
      return `${name}.percent ${w.percent} disagrees with spent/limit (${expected})`;
    }
    // the window's ends are iso strings (the helper builds them from the
    // backend's unix-ms) or null when the server reports no window at all.
    for (const field of ['startedAt', 'resetsAt']) {
      if (w[field] !== null && (typeof w[field] !== 'string' || Number.isNaN(Date.parse(w[field])))) {
        return `${name}.${field} is not a readable timestamp`;
      }
    }
  }
  // "5 hr limit": the session window really is plan.sessionHours long, measured
  // from the window's own ends -- that is the number the bar is labelled with.
  const hours = data.plan?.sessionHours;
  if (typeof hours === 'number' && data.session.startedAt && data.session.resetsAt) {
    const span = Date.parse(data.session.resetsAt) - Date.parse(data.session.startedAt);
    if (Math.abs(span - hours * 3_600_000) > 120_000) {
      return `the session window spans ${span / 3_600_000}h but the plan says ${hours}h`;
    }
  }
  return null;
});

// the trae sub tab: same contract again -- the api only runs the trae
// helper. "no token on this machine" and "the live sign-in has no address the
// auth service will give" are normal states, so this asserts the shape the
// panel reads, not a verdict. nothing here switches or opens Trae on purpose:
// a switch CLOSES and reopens the IDE (which would kill the shell this test can
// be running inside), so those paths stay manual.
await check('trae status', '/api/trae/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return `trae status came back not ok: ${t.slice(0, 300)}`;
  if (typeof data.live?.signedIn !== 'boolean') return 'trae payload missing live.signedIn';
  if (typeof data.app?.running !== 'boolean') return 'trae payload missing app.running';
  if (!Array.isArray(data.profiles)) return 'trae payload missing profiles array';
  if (data.counts?.profiles !== data.profiles.length) {
    return `counts.profiles (${data.counts?.profiles}) does not match the rows (${data.profiles.length})`;
  }
  if (data.counts?.appRunning !== data.app?.running) return 'counts.appRunning disagrees with app.running';
  if (!data.helper) return 'trae payload does not name the helper it ran';
  // the whole session is one file: the panel shows it, so it must be reported.
  if (typeof data.tokenFile !== 'string' || !data.tokenFile) return 'trae payload missing its tokenFile';
  if (!('anonymous' in data.live)) return 'trae live payload missing anonymous';
  if (!('rebankedProfile' in data)) return 'trae payload missing rebankedProfile';
  if (!('tokenDead' in data.counts)) return 'trae counts missing tokenDead';
  // the naming rule: a token the auth service could not put an address on is
  // reported as anonymous, never banked under a guess.
  if (data.live.signedIn && data.live.email === null && data.live.anonymous !== true) {
    return 'a live sign-in with no email must be reported as anonymous';
  }
  if (data.live.anonymous && data.live.email) return 'an anonymous sign-in must not carry an email';
  if (!data.live.detail) return 'trae live payload missing its detail line';
  for (const row of data.profiles) {
    if (!row.email || !row.email.includes('@')) return `a profile row is not keyed by email: ${JSON.stringify(row)}`;
    // the panel shows who named the key; absent means the helper stopped saying.
    if (!('emailSource' in row)) return `profile ${row.email} has no emailSource field`;
    if (!('state' in row) || !('tokenDead' in row)) return `profile ${row.email} missing state or tokenDead`;
    if (!('uidFingerprint' in row)) return `profile ${row.email} missing uidFingerprint`;
    // the panel tints a row red when this lands on today's date; absent means
    // the helper stopped stamping switches.
    if (!('switchedAt' in row)) return `profile ${row.email} has no switchedAt field`;
    if (row.isActive && !row.switchedAt) return `the active profile ${row.email} has no switchedAt`;
  }
  return null;
});

await check('trae use is POST only', '/api/trae/use', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused switch should carry ok:false';
  if (!data.fix) return 'a refused switch must name the fix';
  return null;
});

// open is POST-only too: GET must never be able to launch the IDE.
await check('trae open is POST only', '/api/trae/open', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused open should carry ok:false';
  if (!data.fix) return 'a refused open must name the fix';
  return null;
});

const refused = (want) => (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (data.ok !== false) return 'a refused press should carry ok:false';
  if (!data.error || !data.fix) return `a refused press needs error and fix: ${t.slice(0, 200)}`;
  if (!data.error.includes(want)) return `expected the refusal to mention ${want}: ${data.error}`;
  return null;
};

await checkPost('minimax login refuses a label', '/api/minimax/login', { email: 'work-laptop' }, 502, refused('not an account email'));
await checkPost('minimax use refuses a label', '/api/minimax/use', { email: 'nope' }, 502, refused('not an account email'));
await checkPost('minimax refresh refuses a label', '/api/minimax/refresh', { email: 'nope' }, 502, refused('not an account email'));

// cancel-login: POST-only like every other state-changing route. the happy path
// is NOT probed unconditionally -- it would kill a real waiting helper and drop
// a real device code. it only fires when nothing is waiting, where it is a no-op
// that must still answer honestly.
await check('minimax cancel-login is POST only', '/api/minimax/cancel-login', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused cancel should carry ok:false';
  if (!data.fix) return 'a refused cancel must name the fix';
  return null;
});
{
  const status = await (await fetch(`${BASE}/api/minimax/status`)).json();
  const phase = status.login?.phase ?? null;
  const fresh = status.login && Date.now() - Date.parse(status.login.updatedAt) < 8 * 60_000;
  const waiting = phase === 'waiting' && fresh;
  // authorized / needs-name are a credential that LANDED, not a pending request.
  // the api refuses on the PHASE alone (age never downgrades a landed sign-in),
  // so this mirrors it: any landed phase asserts the refusal, old or not.
  const landed = phase === 'authorized' || phase === 'needs-name';
  if (waiting) {
    results.push([
      'minimax cancel-login no-op',
      'ok',
      'not probed: a real sign-in request is waiting (cancelling it would kill it)',
      0,
    ]);
  } else if (landed) {
    // safe to fire: the api returns before it touches the helper or the file, so
    // this asserts the honest refusal without risking the live credential.
    await checkPost('minimax cancel-login after the sign-in landed', '/api/minimax/cancel-login', {}, 200, (t) => {
      const data = JSON.parse(t);
      if (data.ok !== false) return `a landed sign-in must not be cancellable: ${t.slice(0, 200)}`;
      if (data.cancelled !== false) return 'a landed sign-in must report cancelled:false';
      if (typeof data.message !== 'string' || !data.message.includes(phase)) {
        return `the refusal must name the landed phase (${phase}): ${t.slice(0, 200)}`;
      }
      return null;
    });
  } else {
    await checkPost('minimax cancel-login with nothing waiting', '/api/minimax/cancel-login', {}, 200, (t) => {
      const data = JSON.parse(t);
      if (data.ok !== true) return `a no-op cancel should still answer ok: ${t.slice(0, 200)}`;
      if (typeof data.message !== 'string') return 'cancel must always say what it did';
      return null;
    });
  }
}

// the same gate for adcode: a label never reaches the helper, because a typo
// here would bank or switch a profile under the wrong key. a non-email is
// refused by the transport before any pwsh process starts, so these are safe
// to fire against the live install.
await checkPost('adcode use refuses a label', '/api/adcode/use', { email: 'work-laptop' }, 502, refused('not an account email'));
await checkPost('adcode refresh refuses a label', '/api/adcode/refresh', { email: 'nope' }, 502, refused('not an account email'));
await checkPost('adcode harvest refuses a label', '/api/adcode/harvest', { email: 'nope' }, 502, refused('not an account email'));

// the same gate for trae. a label never reaches the helper either, and the
// transport refuses it before any pwsh process starts -- so firing these cannot
// close the IDE the test may be running inside.
await checkPost('trae use refuses a label', '/api/trae/use', { email: 'work-laptop' }, 502, refused('not an account email'));
await checkPost('trae refresh refuses a label', '/api/trae/refresh', { email: 'nope' }, 502, refused('not an account email'));
await checkPost('trae harvest refuses a label', '/api/trae/harvest', { email: 'nope' }, 502, refused('not an account email'));

// the antigravity sub tab: same contract again -- the api only runs the
// antigravity helper. "no credential in the credential manager" and "the live
// sign-in names no account" are normal states, so this asserts the shape the
// panel reads, not a verdict. nothing here switches or opens Antigravity on
// purpose: a switch CLOSES and reopens the IDE (which would kill the shell this
// test can be running inside), so those paths stay manual.
await check('antigravity status', '/api/antigravity/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return `antigravity status came back not ok: ${t.slice(0, 300)}`;
  if (typeof data.live?.signedIn !== 'boolean') return 'antigravity payload missing live.signedIn';
  if (typeof data.app?.running !== 'boolean') return 'antigravity payload missing app.running';
  if (!Array.isArray(data.profiles)) return 'antigravity payload missing profiles array';
  if (data.counts?.profiles !== data.profiles.length) {
    return `counts.profiles (${data.counts?.profiles}) does not match the rows (${data.profiles.length})`;
  }
  if (data.counts?.appRunning !== data.app?.running) return 'counts.appRunning disagrees with app.running';
  if (!data.helper) return 'antigravity payload does not name the helper it ran';
  // the whole session is ONE credential in the windows credential manager: the
  // panel shows where it lives, so it must be reported.
  if (typeof data.credentialTarget !== 'string' || !data.credentialTarget) {
    return 'antigravity payload missing its credentialTarget';
  }
  if (!('anonymous' in data.live)) return 'antigravity live payload missing anonymous';
  if (!('active' in data)) return 'antigravity payload missing active';
  if (!('rebankedProfile' in data)) return 'antigravity payload missing rebankedProfile';
  if (!('expired' in data.counts)) return 'antigravity counts missing expired';
  // the naming rule: the credential names its own account, so a live sign-in
  // either carries an address or is reported as anonymous -- never a guess.
  if (data.live.signedIn && data.live.email === null && data.live.anonymous !== true) {
    return 'a live sign-in with no email must be reported as anonymous';
  }
  if (data.live.anonymous && data.live.email) return 'an anonymous sign-in must not carry an email';
  if (!data.live.detail) return 'antigravity live payload missing its detail line';
  for (const row of data.profiles) {
    if (!row.email || !row.email.includes('@')) return `a profile row is not keyed by email: ${JSON.stringify(row)}`;
    if (!('emailSource' in row)) return `profile ${row.email} has no emailSource field`;
    if (!('state' in row)) return `profile ${row.email} missing state`;
    if (!('isActive' in row)) return `profile ${row.email} missing isActive`;
    if (!('isLive' in row)) return `profile ${row.email} missing isLive`;
    if (!('scopeValue' in row)) return `profile ${row.email} missing scopeValue`;
    if (!('uidFingerprint' in row)) return `profile ${row.email} missing uidFingerprint`;
    // the panel tints a row red when this lands on today's date; absent means
    // the helper stopped stamping switches.
    if (!('switchedAt' in row)) return `profile ${row.email} has no switchedAt field`;
    if (row.switchedAt !== null && Number.isNaN(Date.parse(row.switchedAt))) {
      return `profile ${row.email} switchedAt is not a valid ISO date: ${row.switchedAt}`;
    }
    if (row.isActive && !row.switchedAt) return `the active profile ${row.email} has no switchedAt`;
    // the quota recorded when this account was last switched away from. it is
    // null until the account has been used once, so both are legal -- but the
    // field must always be there, and a record must be complete.
    if (!('usage' in row)) return `profile ${row.email} has no usage field`;
    const usage = row.usage;
    if (usage === null) continue;
    if (!usage.recordedAt) return `profile ${row.email} has a usage record with no recordedAt`;
    if (!Array.isArray(usage.lanes)) return `profile ${row.email} usage record has no lanes array`;
    if (!Array.isArray(usage.models)) return `profile ${row.email} usage record has no models array`;
    if (!Array.isArray(usage.history)) return `profile ${row.email} usage record has no history array`;
    if (!usage.history.length) return `profile ${row.email} usage record has an empty history`;
    for (const lane of usage.lanes) {
      if (lane.percentLeft !== null && (lane.percentLeft < 0 || lane.percentLeft > 100)) {
        return `profile ${row.email} usage lane ${lane.id} percentLeft out of range: ${lane.percentLeft}`;
      }
      if (lane.resetTime !== null && Number.isNaN(Date.parse(lane.resetTime))) {
        return `profile ${row.email} usage lane ${lane.id} resetTime is not a date: ${lane.resetTime}`;
      }
    }
    // the account is usable again when the limit that ran out refills, so the
    // recorded reset time has to BE one of the recorded lanes' reset times.
    if (usage.resetTime && !usage.lanes.some((l) => l.resetTime === usage.resetTime)) {
      return `profile ${row.email} usage resetTime ${usage.resetTime} matches none of its lanes`;
    }
  }
  return null;
});

await check('antigravity use is POST only', '/api/antigravity/use', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused switch should carry ok:false';
  if (!data.fix) return 'a refused switch must name the fix';
  return null;
});

// open is POST-only too: GET must never be able to launch the IDE.
await check('antigravity open is POST only', '/api/antigravity/open', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused open should carry ok:false';
  if (!data.fix) return 'a refused open must name the fix';
  return null;
});

// the quota card. this one has TWO legal answers, and both are checked: the
// quota can only be read out of the RUNNING ide's language server, so with the
// ide closed the helper refuses and the answer is { ok:false, error, fix }.
// what must NEVER happen is a made-up reading: a 200 with a percentage that
// no server ever reported. so the refusal path is a first-class result here,
// not a tolerated failure.
await check('antigravity usage', '/api/antigravity/usage', null, (t, res) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }

  if (res.status === 502) {
    if (data.ok !== false) return 'a refused usage read should carry ok:false';
    if (!data.error) return 'a refused usage read must name the reason';
    if (!data.fix) return 'a refused usage read must name the fix';
    return null;
  }
  if (res.status !== 200) return `unexpected status ${res.status}, wanted 200 or 502`;
  if (data.ok !== true) return `antigravity usage came back not ok: ${t.slice(0, 300)}`;
  if (!Array.isArray(data.lanes)) return 'antigravity usage payload missing lanes array';
  if (!Array.isArray(data.models)) return 'antigravity usage payload missing models array';
  if (data.counts?.models !== data.models.length) {
    return `counts.models (${data.counts?.models}) does not match the rows (${data.models.length})`;
  }
  if (!data.account || !('email' in data.account)) return 'antigravity usage payload missing account.email';
  if (!data.checkedAt) return 'antigravity usage payload missing checkedAt';

  const lanes = new Map();
  for (const lane of data.lanes) {
    if (!lane.id) return 'a usage lane came back without an id';
    if (!Array.isArray(lane.buckets)) return `usage lane ${lane.id} has no buckets array`;
    lanes.set(lane.id, lane);
    for (const bucket of lane.buckets) {
      if (!('percentLeft' in bucket)) return `usage bucket ${bucket.bucketId} missing percentLeft`;
      if (!('resetTime' in bucket)) return `usage bucket ${bucket.bucketId} missing resetTime`;
      if (bucket.percentLeft !== null && (bucket.percentLeft < 0 || bucket.percentLeft > 100)) {
        return `usage bucket ${bucket.bucketId} percentLeft out of range: ${bucket.percentLeft}`;
      }
      if (bucket.resetTime !== null && Number.isNaN(Date.parse(bucket.resetTime))) {
        return `usage bucket ${bucket.bucketId} resetTime is not a date: ${bucket.resetTime}`;
      }
    }
  }

  for (const row of data.models) {
    if (!row.displayName) return `a usage model row has no displayName: ${JSON.stringify(row)}`;
    if (!('inPicker' in row)) return `usage model ${row.displayName} missing inPicker`;
    if (row.percentLeft !== null && (row.percentLeft < 0 || row.percentLeft > 100)) {
      return `usage model ${row.displayName} percentLeft out of range: ${row.percentLeft}`;
    }
    if (row.lane !== null && !lanes.has(row.lane)) {
      return `usage model ${row.displayName} points at a lane that does not exist: ${row.lane}`;
    }
    // the join is the server's own: a model is put in a lane because it
    // carries the SAME reset time as that lane's bucket. if that pairing ever
    // goes, the panel would be drawing a quota nobody reported.
    if (row.lane !== null) {
      if (!row.resetTime) return `usage model ${row.displayName} is on a lane but carries no reset time`;
      const bucket = lanes.get(row.lane).buckets.find((b) => b.resetTime === row.resetTime);
      if (!bucket) {
        return `usage model ${row.displayName} claims lane ${row.lane} but no bucket there resets at ${row.resetTime}`;
      }
    } else if (row.window !== null) {
      // the window belongs to the bucket, so a model under no lane has none.
      return `usage model ${row.displayName} has no lane but still reports a window`;
    }
  }
  return null;
});

// the same label gate as trae and adcode: a label never reaches the helper,
// because a typo here would bank or switch a profile under the wrong key. the
// transport refuses it before any pwsh process starts -- so firing these cannot
// close the IDE the test may be running inside.
await checkPost('antigravity use refuses a label', '/api/antigravity/use', { email: 'work-laptop' }, 502, refused('not an account email'));
await checkPost('antigravity refresh refuses a label', '/api/antigravity/refresh', { email: 'nope' }, 502, refused('not an account email'));
await checkPost('antigravity harvest refuses a label', '/api/antigravity/harvest', { email: 'nope' }, 502, refused('not an account email'));

// the freebuff sub tab: same contract again -- the api only runs the freebuff
// helper, and the helper owns the sign-in in freebuff's own secure store.
// nothing here switches or opens Freebuff on purpose: a switch CLOSES and
// reopens the app (which would kill the shell this test can be running
// inside), so those paths stay manual.
await check('freebuff status', '/api/freebuff/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return `freebuff status came back not ok: ${t.slice(0, 300)}`;
  if (typeof data.live?.signedIn !== 'boolean') return 'freebuff payload missing live.signedIn';
  if (typeof data.app?.running !== 'boolean') return 'freebuff payload missing app.running';
  // THE SHAPE CONTRACT: profiles is an ARRAY, always. a PowerShell function's
  // return value is its pipeline, so a pool with exactly ONE account hands
  // that one profile back as a bare object -- and the api must refuse that
  // rather than render a table of one.
  if (!Array.isArray(data.profiles)) return 'freebuff payload missing profiles array';
  if (data.counts?.profiles !== data.profiles.length) {
    return `counts.profiles (${data.counts?.profiles}) does not match the rows (${data.profiles.length})`;
  }
  if (data.counts?.appRunning !== data.app?.running) return 'counts.appRunning disagrees with app.running';
  if (!data.helper) return 'freebuff payload does not name the helper it ran';
  // where the sign-in lives: the panel shows it, so the api must report it.
  if (!data.secureStore) return 'freebuff payload missing its secureStore path';
  if (!data.cliPath) return 'freebuff payload missing its cliPath';
  if (!data.live.detail) return 'freebuff live payload missing its detail line';
  if (!('source' in data.live)) return 'freebuff live payload missing source';
  // the naming rule: the sign-in names its own account, so a live sign-in
  // either carries an address or says it has none -- never a guess.
  if (data.live.signedIn && !data.live.email) {
    return 'a live sign-in must carry the account email the sign-in names';
  }
  for (const row of data.profiles) {
    if (!row.email || !row.email.includes('@')) return `a profile row is not keyed by email: ${JSON.stringify(row)}`;
    if (!('state' in row)) return `profile ${row.email} missing state`;
    if (row.state !== 'live' && row.state !== 'stored') {
      return `profile ${row.email} has an unknown state ${JSON.stringify(row.state)}`;
    }
    if (!('usage' in row)) return `profile ${row.email} has no usage field (null is legal -- never read yet)`;
    if (row.usage) {
      if (!row.usage.recordedAt) return `profile ${row.email} usage has no recordedAt`;
      if (!('daily' in row.usage)) return `profile ${row.email} usage missing daily`;
      if (!('wallet' in row.usage)) return `profile ${row.email} usage missing wallet`;
      // the pool reads in HOURS (one hour = 5 freebucks), so the reading has
      // to carry the hours and the limit they came from.
      if (!('hoursLeft' in row.usage)) return `profile ${row.email} usage missing hoursLeft`;
      if (!('hoursLimit' in row.usage)) return `profile ${row.email} usage missing hoursLimit`;
      if (row.usage.daily?.resetAt && Number.isNaN(Date.parse(row.usage.daily.resetAt))) {
        return `profile ${row.email} usage resetAt is not an instant: ${JSON.stringify(row.usage.daily.resetAt)}`;
      }
    }
    if (!('tokenFingerprint' in row)) return `profile ${row.email} missing tokenFingerprint`;
  }
  return null;
});

// open and use are POST-only: a GET must never be able to launch the app or
// swap the sign-in under it.
await check('freebuff use is POST only', '/api/freebuff/use', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused switch should carry ok:false';
  if (!data.fix) return 'a refused switch must name the fix';
  return null;
});

await check('freebuff open is POST only', '/api/freebuff/open', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused open should carry ok:false';
  if (!data.fix) return 'a refused open must name the fix';
  return null;
});

// the allowance of the live account, read with that account's own token.
await check('freebuff usage', '/api/freebuff/usage', null, (t, res) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (data.ok !== false) {
    if (res.status !== 200) return `unexpected status ${res.status}, wanted 200 or 502`;
    if (!data.account || !('email' in data.account)) return 'freebuff usage payload missing account.email';
    if (!data.checkedAt) return 'freebuff usage payload missing checkedAt';
    if (!data.usage) return 'freebuff usage payload missing usage';
    if (!('hoursLeft' in data.usage)) return 'freebuff usage missing hoursLeft';
    if (data.usage.daily?.resetAt && Number.isNaN(Date.parse(data.usage.daily.resetAt))) {
      return `freebuff usage resetAt is not an instant: ${JSON.stringify(data.usage.daily.resetAt)}`;
    }
    return null;
  }
  // a refused reading is a first-class result, not a tolerated failure.
  if (res.status !== 502) return `unexpected status ${res.status}, wanted 200 or 502`;
  if (!data.error) return 'a refused usage read must carry the error';
  if (!data.fix) return 'a refused usage read must name the fix';
  return null;
});

// the same label gate as trae, adcode and antigravity: a label never reaches
// the helper, because a typo here would bank or switch a profile under the
// wrong key. the transport refuses it before any pwsh process starts -- so
// firing these cannot close the app the test may be running inside.
await checkPost('freebuff use refuses a label', '/api/freebuff/use', { email: 'work-laptop' }, 502, refused('not an account email'));
await checkPost('freebuff refresh refuses a label', '/api/freebuff/refresh', { email: 'nope' }, 502, refused('not an account email'));
await checkPost('freebuff harvest refuses a label', '/api/freebuff/harvest', { email: 'nope' }, 502, refused('not an account email'));

// the qoder sub tab: same contract again -- the api only runs the qoder
// helper, and the helper owns the sign-in in qoder's own vs code secret store.
// nothing here switches or opens Qoder on purpose: a switch CLOSES and
// reopens the ide (which would kill the shell this test can be running
// inside), so those paths stay manual.
await check('qoder status', '/api/qoder/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return `qoder status came back not ok: ${t.slice(0, 300)}`;
  if (typeof data.live?.signedIn !== 'boolean') return 'qoder payload missing live.signedIn';
  if (typeof data.app?.running !== 'boolean') return 'qoder payload missing app.running';
  // THE SHAPE CONTRACT: profiles is an ARRAY, always. a PowerShell function's
  // return value is its pipeline, so a pool with exactly ONE account hands
  // that one profile back as a bare object -- and the api must refuse that
  // rather than render a table of one.
  if (!Array.isArray(data.profiles)) return 'qoder payload missing profiles array';
  if (data.counts?.profiles !== data.profiles.length) {
    return `counts.profiles (${data.counts?.profiles}) does not match the rows (${data.profiles.length})`;
  }
  if (data.counts?.appRunning !== data.app?.running) return 'counts.appRunning disagrees with app.running';
  if (!data.helper) return 'qoder payload does not name the helper it ran';
  // where the sign-in lives: the panel shows it, so the api must report it.
  if (!data.secureStore) return 'qoder payload missing its secureStore path';
  if (!data.localState) return 'qoder payload missing its localState path';
  if (!data.live.detail) return 'qoder live payload missing its detail line';
  if (!('source' in data.live)) return 'qoder live payload missing source';
  // the naming rule: the sign-in names its own account, so a live sign-in
  // either carries an address or says it has none -- never a guess.
  if (data.live.signedIn && !data.live.email) {
    return 'a live sign-in must carry the account email the sign-in names';
  }
  for (const row of data.profiles) {
    if (!row.email || !row.email.includes('@')) return `a profile row is not keyed by email: ${JSON.stringify(row)}`;
    if (!('state' in row)) return `profile ${row.email} missing state`;
    if (row.state !== 'live' && row.state !== 'stored') {
      return `profile ${row.email} has an unknown state ${JSON.stringify(row.state)}`;
    }
    // the credits are the point of the pool, so the row has to carry them.
    if (!('credits' in row)) return `profile ${row.email} has no credits field`;
    if (!('tier' in row)) return `profile ${row.email} has no tier field`;
    if (!('tokenFingerprint' in row)) return `profile ${row.email} missing tokenFingerprint`;
    if (!('recordedAt' in row)) return `profile ${row.email} missing recordedAt`;
    if (row.recordedAt && Number.isNaN(Date.parse(row.recordedAt))) {
      return `profile ${row.email} recordedAt is not an instant: ${JSON.stringify(row.recordedAt)}`;
    }
    if (row.credits) {
      for (const field of ['total', 'used', 'remaining', 'percentage']) {
        if (!(field in row.credits)) return `profile ${row.email} credits missing ${field}`;
      }
      const used = row.credits.used;
      const remaining = row.credits.remaining;
      if (typeof used === 'number' && typeof remaining === 'number' && used < 0) {
        return `profile ${row.email} reports ${used} credits used`;
      }
    }
  }
  return null;
});

// open and use are POST-only: a GET must never be able to launch the ide or
// swap the sign-in under it.
await check('qoder use is POST only', '/api/qoder/use', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused switch should carry ok:false';
  if (!data.fix) return 'a refused switch must name the fix';
  return null;
});

await check('qoder open is POST only', '/api/qoder/open', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused open should carry ok:false';
  if (!data.fix) return 'a refused open must name the fix';
  return null;
});

// the live account's credits, as the ide wrote them into its own store.
await check('qoder usage', '/api/qoder/usage', null, (t, res) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (data.ok !== false) {
    if (res.status !== 200) return `unexpected status ${res.status}, wanted 200 or 502`;
    if (!data.account || !('email' in data.account)) return 'qoder usage payload missing account.email';
    if (!data.checkedAt) return 'qoder usage payload missing checkedAt';
    if (!data.usage) return 'qoder usage payload missing usage';
    if (!('credits' in data.usage)) return 'qoder usage missing credits';
    if (!('tier' in data.usage)) return 'qoder usage missing tier';
    return null;
  }
  // a refused reading is a first-class result, not a tolerated failure.
  if (res.status !== 502) return `unexpected status ${res.status}, wanted 200 or 502`;
  if (!data.error) return 'a refused usage read must carry the error';
  if (!data.fix) return 'a refused usage read must name the fix';
  return null;
});

// the same label gate as trae, adcode, antigravity and freebuff: a label
// never reaches the helper, because a typo here would bank or switch a
// profile under the wrong key. the transport refuses it before any pwsh
// process starts -- so firing these cannot close the ide the test may be
// running inside.
await checkPost('qoder use refuses a label', '/api/qoder/use', { email: 'work-laptop' }, 502, refused('not an account email'));
await checkPost('qoder refresh refuses a label', '/api/qoder/refresh', { email: 'nope' }, 502, refused('not an account email'));
await checkPost('qoder harvest refuses a label', '/api/qoder/harvest', { email: 'nope' }, 502, refused('not an account email'));

// the daily credit: the campaigns api answers the device token the pool banks,
// so this reading works for every banked account. a CLAIM is never fired by
// the test suite -- it spends a real daily grant.
await check('qoder checkin', '/api/qoder/checkin', null, (t, res) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (data.ok !== false) {
    if (res.status !== 200) return `unexpected status ${res.status}, wanted 200 or 502`;
    if (!data.checkedAt) return 'qoder checkin payload missing checkedAt';
    if (!Array.isArray(data.rows)) return 'qoder checkin payload missing rows array';
    if (!data.counts) return 'qoder checkin payload missing counts';
    for (const row of data.rows) {
      if (!row.email) return 'a checkin row has no email';
      if (!('status' in row)) return `the checkin row for ${row.email} has no status field`;
      if (!('benefit' in row)) return `the checkin row for ${row.email} has no benefit field`;
      // the live credit balance. it is either there or it says why it is not:
      // a silent gap would let the panel show a number it cannot stand behind.
      if (!('credits' in row)) return `the checkin row for ${row.email} has no credits field`;
      if (row.credits) {
        for (const key of ['total', 'used', 'remaining', 'percentage']) {
          if (typeof row.credits[key] !== 'number') {
            return `the live credits for ${row.email} have no numeric ${key}`;
          }
        }
        if (row.credits.remaining < 0) return `the live credits for ${row.email} report a negative remaining`;
        if (row.credits.percentage < 0 || row.credits.percentage > 100) {
          return `the live credits for ${row.email} report ${row.credits.percentage}% -- the api sends a fraction, the api layer scales it`;
        }
        if (!row.credits.plan || !row.credits.addOn) {
          return `the live credits for ${row.email} do not name the plan and the add-on pools`;
        }
      } else if (!row.creditError) {
        return `the checkin row for ${row.email} has no credits and no reason for it`;
      }
      if (!('dailyWindow' in row)) return `the checkin row for ${row.email} has no dailyWindow field`;
    }
    return null;
  }
  // a refused reading is a first-class result, not a tolerated failure.
  if (res.status !== 502) return `unexpected status ${res.status}, wanted 200 or 502`;
  if (!data.error) return 'a refused checkin read must carry the error';
  if (!data.fix) return 'a refused checkin read must name the fix';
  return null;
});

await check('qoder claim is POST only', '/api/qoder/claim', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused claim should carry ok:false';
  if (!data.fix) return 'a refused claim must name the fix';
  return null;
});

await checkPost('qoder claim refuses a label', '/api/qoder/claim', { email: 'work-laptop' }, 502, refused('not an account email'));

// every account action posts { email } -- the api's shared reader takes that
// key and NOTHING else, so a web action that posts a different key acts on no
// account at all: the api cannot tell "the wrong key" from "no body", it just
// says there is no account, and the button fails with no clue why. that is a
// source check because the api side cannot see the mistake -- the web is the
// only place the key is chosen.
{
  const started = Date.now();
  let problem = null;
  try {
    const source = readFileSync(new URL('./apps/web/src/api.ts', import.meta.url), 'utf8');
    const bodies = [...source.matchAll(/body:\s*JSON\.stringify\(\{([^}]*)\}\)/g)].map((m) => m[1]);
    const wrong = bodies.filter((b) => /\baccount\s*:/.test(b));
    if (wrong.length > 0) {
      problem = `${wrong.length} account action(s) post a key other than email: ${wrong.map((b) => b.trim()).join(' | ')}`;
    } else {
      const claim = source.match(/export async function claimQoderCheckin[\s\S]{0,800}?body:\s*JSON\.stringify\(\{([^}]*)\}\)/);
      if (!claim) problem = 'the qoder claim call has no readable body';
      else if (!/\bemail\b/.test(claim[1])) problem = `the qoder claim posts {${claim[1].trim()}}, not {email}`;
    }
  } catch (err) {
    problem = String(err.message ?? err);
  }
  results.push([
    'web account actions post email',
    problem ? 'FAIL' : 'ok',
    problem ?? `${'ok'}`,
    Date.now() - started,
  ]);
}

// the workbuddy sub tab: same contract again -- the api only runs the
// workbuddy helper, and the helper owns the one sealed session file. nothing
// here switches or opens WorkBuddy on purpose: a switch writes the target's
// sealed session back into place, and that is a live change to the account the
// app is signed in as, so those paths stay manual.
await check('workbuddy status', '/api/workbuddy/status', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return `workbuddy status came back not ok: ${t.slice(0, 300)}`;
  if (typeof data.live?.signedIn !== 'boolean') return 'workbuddy payload missing live.signedIn';
  if (typeof data.app?.running !== 'boolean') return 'workbuddy payload missing app.running';
  // THE SHAPE CONTRACT: profiles is an ARRAY, always. a PowerShell function's
  // return value is its pipeline, so a pool with exactly ONE account hands
  // that one profile back as a bare object -- and the api must refuse that
  // rather than render a table of one.
  if (!Array.isArray(data.profiles)) return 'workbuddy payload missing profiles array';
  if (data.counts?.profiles !== data.profiles.length) {
    return `counts.profiles (${data.counts?.profiles}) does not match the rows (${data.profiles.length})`;
  }
  if (data.counts?.appRunning !== data.app?.running) return 'counts.appRunning disagrees with app.running';
  if (!data.helper) return 'workbuddy payload does not name the helper it ran';
  // where the session lives: the panel shows it, so the api must report it.
  if (!data.secureStore) return 'workbuddy payload missing its secureStore path';
  if (!data.localState) return 'workbuddy payload missing its localState path';
  if (!data.live.detail) return 'workbuddy live payload missing its detail line';
  if (!('source' in data.live)) return 'workbuddy live payload missing source';
  // the naming rule: the session names its own account, so a live account
  // either carries a label or says it has none -- never a guess.
  if (data.live.signedIn && !data.live.label) {
    return 'a live account must carry the label the session names';
  }
  for (const row of data.profiles) {
    if (!row.label) return `a profile row is not keyed by a label: ${JSON.stringify(row)}`;
    if (!('state' in row)) return `profile ${row.label} missing state`;
    if (row.state !== 'live' && row.state !== 'stored') {
      return `profile ${row.label} has an unknown state ${JSON.stringify(row.state)}`;
    }
    // the tier is the point of the pool, so the row has to carry it.
    if (!('tier' in row)) return `profile ${row.label} has no tier field`;
    if (!('type' in row)) return `profile ${row.label} has no type field`;
    if (!('recordedAt' in row)) return `profile ${row.label} missing recordedAt`;
    if (row.recordedAt && Number.isNaN(Date.parse(row.recordedAt))) {
      return `profile ${row.label} recordedAt is not an instant: ${JSON.stringify(row.recordedAt)}`;
    }
  }
  return null;
});

// open and use are POST-only: a GET must never be able to launch the app or
// swap the account under it.
await check('workbuddy use is POST only', '/api/workbuddy/use', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused switch should carry ok:false';
  if (!data.fix) return 'a refused switch must name the fix';
  return null;
});

await check('workbuddy open is POST only', '/api/workbuddy/open', 405, (t) => {
  const data = JSON.parse(t);
  if (data.ok !== false) return 'a refused open should carry ok:false';
  if (!data.fix) return 'a refused open must name the fix';
  return null;
});

// the live allowance, read through the running app's own request pipe. the app
// is not running in CI, so a refusal is the expected result -- but it has to
// be a refusal with a reason, never a blank.
await check('workbuddy usage', '/api/workbuddy/usage', null, (t, res) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (data.ok !== false) {
    if (res.status !== 200) return `unexpected status ${res.status}, wanted 200 or 502`;
    if (!data.account || !('label' in data.account)) return 'workbuddy usage payload missing account.label';
    if (!data.checkedAt) return 'workbuddy usage payload missing checkedAt';
    if (!data.usage) return 'workbuddy usage payload missing usage';
    if (!('fields' in data.usage)) return 'workbuddy usage missing fields';
    if (!data.source) return 'workbuddy usage payload missing its source';
    return null;
  }
  // a refused reading is a first-class result, not a tolerated failure.
  if (res.status !== 502) return `unexpected status ${res.status}, wanted 200 or 502`;
  if (!data.error) return 'a refused usage read must carry the error';
  if (!data.fix) return 'a refused usage read must name the fix';
  return null;
});

// the same label gate as trae, adcode, antigravity, freebuff and qoder: a label
// never reaches the helper, because a typo here would bank or switch an
// account under the wrong key. the transport refuses it before any pwsh
// process starts.
await checkPost('workbuddy use refuses a label', '/api/workbuddy/use', { account: 'work-laptop' }, 502, refused('not an account label'));
await checkPost('workbuddy refresh refuses a label', '/api/workbuddy/refresh', { account: 'nope' }, 502, refused('not an account label'));
await checkPost('workbuddy harvest refuses a label', '/api/workbuddy/harvest', { account: 'nope' }, 502, refused('not an account label'));

// databases: cloud database fleets (supabase & neon)
await check('databases composite', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const comp = data.sections.find((s) => s.id === 'databases');
  if (!comp) return 'databases composite missing from the tab list';
  if (comp.kind !== 'native') return `databases should be kind:native, got ${comp.kind}`;
  if (!Array.isArray(comp.children) || comp.children.length !== 2)
    return `expected 2 database workflows, got ${comp.children?.length}`;
  const ids = comp.children.map((c) => c.id).sort().join(',');
  if (ids !== 'databases-neon,databases-supabase') return `database children drifted: got ${ids}`;
  return null;
});

await check('supabase usage', '/api/supabase/usage', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok || !Array.isArray(data.projects)) return 'supabase usage missing ok or projects array';
  if (typeof data.totalAccounts !== 'number') return 'supabase usage missing totalAccounts';
  return null;
});

await check('neon usage', '/api/neon/usage', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return 'neon usage missing ok';
  if (typeof data.vaultLocked !== 'boolean') return 'neon usage missing vaultLocked flag';
  return null;
});

await check('deployments composite', '/api/sections?fresh=1', 200, (t) => {
  const data = JSON.parse(t);
  const comp = data.sections.find((s) => s.id === 'deployments');
  if (!comp) return 'deployments composite missing from the tab list';
  if (comp.kind !== 'native') return `deployments should be kind:native, got ${comp.kind}`;
  if (!Array.isArray(comp.children) || comp.children.length !== 2)
    return `expected 2 deployment workflows, got ${comp.children?.length}`;
  const ids = comp.children.map((c) => c.id).sort().join(',');
  if (ids !== 'deployments-render,deployments-vercel') return `workflow set drifted: got ${ids}`;
  return null;
});

await check('vercel usage', '/api/vercel/usage', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return 'vercel usage missing ok';
  if (typeof data.vaultLocked !== 'boolean') return 'vercel usage missing vaultLocked flag';
  return null;
});

await check('render usage', '/api/render/usage', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok) return 'render usage missing ok';
  if (typeof data.vaultLocked !== 'boolean') return 'render usage missing vaultLocked flag';
  return null;
});

// the audio tab's history: every accepted transcription, newest first. an empty
// list is legal (a fresh install), a non-array or a row without text is not.
await check('audio transcripts', '/api/audio/transcripts', 200, (t) => {
  let data;
  try {
    data = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (!data.ok || !Array.isArray(data.entries)) return 'audio transcripts missing ok or entries array';
  if (typeof data.total !== 'number') return 'audio transcripts missing total';
  if (data.entries.length === 0) return null;
  const first = data.entries[0];
  if (!first.id || typeof first.text !== 'string' || !first.text) return 'audio entry missing id or text';
  if (typeof first.chars !== 'number' || first.chars !== first.text.length) {
    return `audio entry chars (${first.chars}) does not match text length (${first.text?.length})`;
  }
  // newest first: a stamped entry may never sort below an unstamped one
  const stamped = data.entries.filter((e) => e.acceptedAt);
  for (let i = 1; i < stamped.length; i += 1) {
    if (Date.parse(stamped[i - 1].acceptedAt) < Date.parse(stamped[i].acceptedAt)) {
      return `audio entries are not newest-first at index ${i}`;
    }
  }
  return null;
});

await check('shell html', '/', 200, (t) => (t.includes('id="root"') ? null : 'root div missing'));
// asset name is content-hashed, so read it out of the html instead of guessing
let assetPath = null;
try {
  const index = await (await fetch(`${BASE}/`)).text();
  assetPath = (index.match(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/) ?? [])[1] ?? null;
} catch {
  /* reported by the checks below */
}
await check('shell asset', assetPath ?? '/assets/__missing_from_index__', 200, (t) =>
  t.length > 100 ? null : 'asset body suspiciously small',
);

// the mail frame checks are gone with the local inbox backend (retired
// 2026-11-16): the mail tab frames the cloud shell direct now, so there is
// no /embed/mail-*/ mount left to assert on. the proxy itself is still
// covered by the youtube / ai studio frame checks below.
await check('youtube frame', '/embed/youtube/', 200, (t) => (t.toLowerCase().includes('<html') ? null : 'not html'));
await check('ai studio frame', '/embed/aistudio-date/', 200, (t) =>
  t.toLowerCase().includes('<html') ? null : 'not html',
);

// a framed page still asks for its own root ("/state", "/save"), and those
// literals only exist when the call runs -- so the mount is applied inside the
// page, ahead of its own script, rather than by rewriting the source.
await check('framed request mount', '/embed/aistudio-title/', 200, (t) => {
  if (!t.includes('data-monitor-mount')) return 'request shim missing from framed html';
  const mount = (t.match(/var M = ("[^"]*");/) ?? [])[1];
  if (mount !== '"/embed/aistudio-title/"') return `mount is ${mount ?? 'unset'}, expected the trailing-slash mount`;
  const shimAt = t.indexOf('data-monitor-mount');
  const pageScript = t.indexOf('<script', shimAt + 1);
  if (pageScript === -1 || shimAt > pageScript)
    return 'the shim is not ahead of the page script, so its first poll would run unmounted';
  return null;
});
await check('canonical mount url', '/embed/aistudio-date', 200, (t, res) =>
  res.url.endsWith('/') ? null : `landed on ${res.url} -- the mount must end in "/" or the page's relative refs break`,
);
await check('ai studio state via proxy', '/embed/aistudio-title/state', 200, (t) => {
  try {
    const d = JSON.parse(t);
    return Array.isArray(d.rows) ? null : 'no rows array in /state';
  } catch {
    return `not json: ${t.slice(0, 120)}`;
  }
});
await check('ai studio pending counts', '/api/sections?fresh=1', 200, (t) => {
  const comp = JSON.parse(t).sections.find((s) => s.id === 'aistudio');
  const gates = comp.children.filter((c) => c.kind === 'embed');
  const missing = gates.filter((c) => typeof c.health.pending !== 'number').map((c) => c.id);
  return missing.length ? `gates not reporting a count: ${missing.join(', ')}` : null;
});
await check('state compat', '/api/state', 200, (t) => (t.startsWith('{') ? null : `not json: ${t.slice(0, 120)}`));

// ---- log tail: the right half of every ai studio subtab ------------------
await check('log tail', '/api/sections/aistudio-title/logs?lines=5', 200, (t) => {
  let d;
  try {
    d = JSON.parse(t);
  } catch {
    return `not json: ${t.slice(0, 200)}`;
  }
  if (d.ok !== true) return `not ok: ${d.error ?? t.slice(0, 200)}`;
  if (!Array.isArray(d.lines)) return 'no lines array';
  if (d.lines.length < 1) return 'a 10 MB log produced zero lines -- the seek window is broken';
  if (d.lines.length > 5) return `lines=5 asked for 5, got ${d.lines.length}`;
  if (!d.path || !d.path.endsWith('.log')) return `path missing or wrong: ${d.path}`;
  if (typeof d.nextOffset !== 'number' || d.nextOffset < 1) return `bad nextOffset: ${d.nextOffset}`;
  if (d.bytes < 1024) return `bytes looks wrong: ${d.bytes}`;
  return null;
});
await check('log tail (status child)', '/api/sections/aistudio-image/logs?lines=3', 200, (t) => {
  const d = JSON.parse(t);
  return d.ok === true && Array.isArray(d.lines) && d.lines.length >= 1
    ? null
    : `image batch log not tailed: ${d.error ?? t.slice(0, 160)}`;
});
await check('log tail (youtube child)', '/api/sections/youtube-playlist/logs?lines=3', 200, (t) => {
  const d = JSON.parse(t);
  return d.ok === true && Array.isArray(d.lines) && d.lines.length >= 1
    ? null
    : `playlist watcher log not tailed: ${d.error ?? t.slice(0, 160)}`;
});
await check('log jump', '/api/sections/aistudio-title/logs?lines=3&since=0', 200, (t) => {
  const d = JSON.parse(t);
  // since=0 on a 10 MB file must jump loudly, not stream the whole file.
  if (d.ok !== true) return d.error ?? 'not ok';
  if (d.reset !== true) return 'reset must be true when the gap exceeds one read';
  if (!(d.skipped > 0)) return `skipped must name the gap, got ${d.skipped}`;
  if (d.lines.length > 3) return `over the lines cap: ${d.lines.length}`;
  return null;
});
await check('log rotated offset', '/api/sections/aistudio-title/logs?since=999999999999', 200, (t) => {
  const d = JSON.parse(t);
  // an offset past EOF means rotation: buffer replaced, still a 200 with lines.
  return d.ok === true && d.reset === true && Array.isArray(d.lines)
    ? null
    : `rotation not handled: ${d.error ?? t.slice(0, 160)}`;
});
await check('log bad params', '/api/sections/aistudio-title/logs?lines=abc', 400, (t) =>
  t.includes('lines must be') && t.includes('fix') ? null : `400 body not helpful: ${t.slice(0, 160)}`,
);
await check('log undeclared section', '/api/sections/youtube/logs', 404, (t) =>
  t.includes('does not declare a log') && t.includes('logs: true') ? null : `404 body not helpful: ${t.slice(0, 200)}`,
);
await check('log unknown section', '/api/sections/nope/logs', 404, (t) =>
  t.includes('unknown section') ? null : `404 body not helpful: ${t.slice(0, 160)}`,
);

// the RUNNING/STOPPED chip: the api scans the live process list for the
// section's own needle and answers inside the same 200 as the tail.
await check('log proc field', '/api/sections/aistudio-title/logs?lines=3', 200, (t) => {
  const d = JSON.parse(t);
  const p = d.proc;
  if (!p) return 'no proc field: the RUNNING/STOPPED chip has nothing to render';
  if ('error' in p) return `proc errored on a configured section: ${p.error}`;
  if (typeof p.running !== 'boolean') return `proc.running is ${typeof p.running}, wanted boolean`;
  if (p.script !== 'run-title-batch.ps1') return `proc.script is ${p.script}, wanted the SECTION_AISTUDIO_TITLE_PROC needle`;
  if (Number.isNaN(Date.parse(p.checkedAt))) return `proc.checkedAt is not a timestamp: ${p.checkedAt}`;
  if (!Array.isArray(d.lines)) return 'the tail disappeared alongside proc';
  return null;
});

// every workflow answers a needle, and it is the youtube dashboard's own name
// (youtube-log-dashboard.py `has()` plus the queue scanner's worker locks).
try {
  const started = Date.now();
  const want = [
    ['aistudio-title', 'run-title-batch.ps1'],
    ['aistudio-game', 'run-game-batch.ps1'],
    ['aistudio-date', 'run-date-batch.ps1'],
    ['aistudio-image', 'run-image-batch.ps1'],
    ['aistudio-audio', 'run-audio-batch.ps1'],
    ['youtube-rename', 'youtube.com-apply-title-renames.mjs'],
    ['youtube-playlist', 'youtube.com-watch-game-playlists-api.mjs'],
    ['youtube-description', 'run-description-cleanup.ps1'],
  ];
  const wrong = [];
  for (const [id, needle] of want) {
    const d = await (await fetch(`${BASE}/api/sections/${id}/logs?lines=2`)).json();
    if (d.ok !== true) wrong.push(`${id}: ${d.error ?? 'not ok'}`);
    else if (d.proc?.error) wrong.push(`${id}: ${d.proc.error}`);
    else if (d.proc?.script !== needle) wrong.push(`${id}: needle ${d.proc?.script}, wanted ${needle}`);
  }
  if (wrong.length) throw new Error(wrong.join(' | '));
  results.push(['log proc needles', 'ok', '8/8 workflows report a needle', Date.now() - started]);
} catch (err) {
  results.push(['log proc needles', 'FAIL', String(err.message ?? err), 0]);
}

// a missing SECTION_<ID>_PROC must be a NAMED error inside the 200 -- the tail
// keeps working, the header names the var. proved on a throwaway second api:
// the real one has every var set by definition, and an empty env var beats the
// file because loadEnvFile never overrides an existing process.env value.
try {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { dirname, join } = await import('node:path');
  const started = Date.now();
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), 'apps', 'api'),
    env: { ...process.env, MONITOR_PORT: '8299', SECTION_AISTUDIO_TITLE_PROC: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let childErr = '';
  child.stderr.on('data', (b) => {
    childErr += String(b);
  });
  try {
    const base = 'http://127.0.0.1:8299';
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        up = (await fetch(`${base}/api/health`)).ok;
      } catch {
        /* not yet */
      }
    }
    if (!up) throw new Error(`throwaway api on 8299 never came up. ${childErr.slice(0, 300)}`);
    const d = await (await fetch(`${base}/api/sections/aistudio-title/logs?lines=2`)).json();
    if (d.ok !== true || !Array.isArray(d.lines))
      throw new Error(`the tail broke when PROC was missing: ${d.error ?? 'no lines'}`);
    if (!d.proc?.error?.includes('SECTION_AISTUDIO_TITLE_PROC'))
      throw new Error(`proc.error does not name the var: ${JSON.stringify(d.proc)}`);
    if (!d.proc?.fix) throw new Error('proc.error carries no fix text');
    results.push(['log proc missing var', 'ok', 'named inside the 200, tail intact', Date.now() - started]);
  } finally {
    child.kill();
  }
} catch (err) {
  results.push(['log proc missing var', 'FAIL', String(err.message ?? err), 0]);
}

// incremental: the offset the panel hands back must yield only whole lines.
try {
  const started = Date.now();
  const first = await (await fetch(`${BASE}/api/sections/aistudio-date/logs?lines=4`)).json();
  if (first.ok !== true) throw new Error(first.error ?? 'first tail not ok');
  const second = await (await fetch(`${BASE}/api/sections/aistudio-date/logs?since=${first.nextOffset}`)).json();
  if (second.ok !== true) throw new Error(second.error ?? 'incremental tail not ok');
  if (typeof second.nextOffset !== 'number' || second.nextOffset < first.nextOffset)
    throw new Error(`nextOffset went backwards: ${first.nextOffset} -> ${second.nextOffset}`);
  results.push(['log incremental', 'ok', `${first.lines.length} then ${second.lines.length} lines`, Date.now() - started]);
} catch (err) {
  results.push(['log incremental', 'FAIL', String(err.message ?? err), 0]);
}

await check('unknown api', '/api/bogus', 404, (t) => {
  if (!t.includes('no such endpoint') || !t.includes('/api/health')) return '404 body not helpful';
  // the route list is how a reader finds an endpoint they did not know existed,
  // so a new route that is not advertised here is a route nobody will use.
  return t.includes('/api/patches') ? null : '404 known list does not advertise /api/patches';
});
await check('unknown section', '/embed/nope/', 404, (t) => (t.includes('unknown section') ? null : '404 body not helpful'));
await check('unknown path', '/definitely-not-here', 404, (t) => (t.includes('not found') ? null : '404 body not helpful'));

const width = Math.max(...results.map((r) => r[0].length));
let failed = 0;
for (const [name, status, detail, ms] of results) {
  if (status !== 'ok') failed++;
  console.log(`${status === 'ok' ? 'ok  ' : 'FAIL'}  ${name.padEnd(width)}  ${ms}ms  ${detail}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
