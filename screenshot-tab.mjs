// Screenshot one tab of the monitor shell in headless Edge.
//
// Run: node screenshot-tab.mjs [tab-label] [out.png]
//   node screenshot-tab.mjs agents-md C:\tmp\shot.png
//
// Why it exists: the shell's layout is the part a typecheck cannot see, and
// AGENTS.md's own rule says a hidden panel reads as a 0x0 viewport rather than
// a broken layout. this boots the REAL shell in a REAL (headless) Edge, clicks
// the tab by its visible label, and captures the pixels.
//
// It never touches the user's Edge: it uses its own scratch profile under
// C:\tmp and kills every msedge.exe whose command line names that profile.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const EDGE = process.env.MONITOR_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const APP = process.env.MONITOR_APP || 'http://127.0.0.1:8200/';
const WORK = process.env.MONITOR_SHOT_WORK || 'C:\\tmp\\monitor-shot';
const CDP_PORT = Number(process.env.MONITOR_SHOT_PORT || 9333);
const PROFILE = path.join(WORK, 'edge-profile');
const TAB = process.argv[2] || 'agents-md';
const OUT = process.argv[3] || path.join(WORK, `${TAB}.png`);
const SUBTAB = process.argv[4] || null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- a very small CDP client ------------------------------------------------

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
  }

  static async attach(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`could not attach to ${url}`));
    });
    const cdp = new CDP(ws);
    ws.onmessage = (m) => cdp.onMessage(JSON.parse(m.data));
    return cdp;
  }

  onMessage(msg) {
    if (!msg.id || !this.pending.has(msg.id)) return;
    const { resolve, reject } = this.pending.get(msg.id);
    this.pending.delete(msg.id);
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }

  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed');
    }
    return r.result.value;
  }

  async screenshot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  }
}

async function waitFor(cdp, expression, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await cdp.evaluate(expression);
    if (last) return last;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what} (last value: ${JSON.stringify(last)})`);
}

/** kill every msedge.exe whose command line names OUR scratch profile. the
 *  user's real Edge never matches, because it does not use this profile. */
function killEdge() {
  const ps =
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | " +
    `Where-Object { $_.CommandLine -like '*${PROFILE.replace(/\\/g, '\\\\')}*' } | ` +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
  spawn('pwsh', ['-NoProfile', '-Command', ps], { windowsHide: true });
}

// ---- run --------------------------------------------------------------------

fs.mkdirSync(PROFILE, { recursive: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });
killEdge();
await sleep(600);

const edge = spawn(
  EDGE,
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    'about:blank',
  ],
  { windowsHide: true, stdio: 'ignore' },
);

let cdp = null;
try {
  let page = null;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) break;
    } catch {
      /* the debugging port is not up yet */
    }
    await sleep(400);
  }
  if (!page) throw new Error('headless edge never exposed a page target');

  cdp = await CDP.attach(page.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1150,
    deviceScaleFactor: 1,
    mobile: false,
  });

  await cdp.send('Page.navigate', { url: APP });
  await waitFor(cdp, "document.readyState === 'complete'", 'the shell to load');
  // start from a clean slate. the scratch profile keeps localStorage between
  // runs, and the shell paints a CACHED section list from it before the
  // network answers -- so a stale list (and a restored tab) would put frames
  // on screen that this run is not photographing.
  await cdp.evaluate('localStorage.clear()');
  await cdp.send('Page.reload');
  await waitFor(cdp, "document.readyState === 'complete'", 'the shell to reload');
  await waitFor(cdp, "!!document.querySelector('.views .view')", 'the tab strip');

  // click the tab by the label the reader sees, not by an internal id.
  //
  // this has to POLL, not look once: the live section list lands ~650ms after
  // the shell paints, so a one-shot lookup right after the strip appears can
  // miss a label the live manifest does have.
  const tabDeadline = Date.now() + 20_000;
  let clicked = false;
  while (!clicked && Date.now() < tabDeadline) {
    clicked = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.views .view')]
        .find((b) => (b.querySelector('.view-label')?.textContent || '').trim() === ${JSON.stringify(TAB)});
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!clicked) await sleep(250);
  }
  if (!clicked) {
    const labels = await cdp.evaluate(
      "[...document.querySelectorAll('.views .view .view-label')].map((n) => n.textContent.trim())",
    );
    throw new Error(
      `no tab labelled "${TAB}" in the strip after ${tabDeadline}ms (labels on screen: ${labels.join(', ') || 'none'})`,
    );
  }

  if (SUBTAB) {
    await sleep(400);
    const subClicked = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.subtab, button, a')]
        .find((b) => (b.textContent || '').trim().toLowerCase().includes(${JSON.stringify(SUBTAB.toLowerCase())}));
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (subClicked) {
      await sleep(600);
    }
  }

  // the tab has to have painted its own rows, not just be selected. the
  // selector covers every panel the shell can show, so this rig works for a
  // root tab (agents.md) and for a composite (github -> a project panel).
  //
  // scoped to the VISIBLE pane on purpose: hidden panes stay mounted (that is
  // how the shell keeps a section warm), so a leftover frame's rows would
  // otherwise satisfy the wait before this tab has painted anything.
  const ROWS = '.pane:not([hidden]) .sync-card, .pane:not([hidden]) .gh-check, .pane:not([hidden]) .status-panel, .pane:not([hidden]) .patch-card, .pane:not([hidden]) .vault-head, .pane:not([hidden]) .accounts-table, .pane:not([hidden]) .birdseye-card';
  await waitFor(cdp, `document.querySelectorAll(${JSON.stringify(ROWS)}).length > 0`, `the ${TAB} rows`);
  await sleep(900);

  // some panels read something on their own once they are on screen -- the
  // workbuddy allowance goes through the running app's own pipe -- and that
  // round trip lands after the rows do. give those a moment, so the photo
  // shows the reading and not a button mid-read.
  const selfReading = await cdp.evaluate(
    "[...document.querySelectorAll('.pane:not([hidden]) .accounts-action')].some((b) => (b.textContent || '').includes('reading'))",
  );
  if (selfReading) await sleep(3000);

  const rows = await cdp.evaluate(`document.querySelectorAll(${JSON.stringify(ROWS)}).length`);
  const chip = await cdp.evaluate("document.querySelector('.sync-chip, .gh-chip, .patch-chip')?.textContent?.trim() ?? ''");
  await cdp.screenshot(OUT);

  console.log(`ok    ${TAB} tab: ${rows} row(s), chip "${chip}"`);
  console.log(`ok    screenshot -> ${OUT}`);
} catch (err) {
  console.error(`FAIL  ${err.message}`);
  process.exitCode = 1;
} finally {
  killEdge();
  try {
    process.kill(edge.pid);
  } catch {
    /* already gone */
  }
  await sleep(400);
}
