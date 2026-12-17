import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * The embed proxy.
 *
 * Every section is reached through this api rather than directly, on purpose:
 * the shell then only ever needs ONE origin to reach -- one tunnel, one CORS
 * allowlist, one thing to secure. That is what keeps a cloud-hosted shell
 * possible without exposing four separate ports.
 *
 * Framed at /embed/<id>/ a page still thinks it is at its own root, so two
 * corrections are applied to it, each covering what the other cannot:
 *
 *  1. ROOT_ABSOLUTE rewrites root-absolute literals written into the HTML at
 *     source time, which is what keeps full-page navigations (<a href>,
 *     <form action>) on the mount -- a runtime patch cannot.
 *  2. an injected shim rewrites the requests the page issues while running.
 *     the quiz servers call fetch('/state') and POST '/save' from JS, and no
 *     amount of source rewriting can see those: the string exists only when
 *     the call runs.
 *
 * Widening (1) to "every quoted /path" is the wrong fix and was measured
 * before rejecting: aistudio-title builds a thumbnail as <id> + '/hqdefault.jpg'
 * and scores as '46/100', so a blanket literal rewrite would point images at
 * /embed/<id>/hqdefault.jpg and corrupt the score text. So requests are
 * corrected at the request surface instead -- the shim only ever touches a URL
 * that is actually being requested, never a string used for matching, and it is
 * idempotent, so anything (1) already prefixed passes straight through.
 */

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'accept-encoding', // we always want identity: html gets rewritten, rest is buffered
]);

const FRAMING = new Set(['x-frame-options', 'content-security-policy', 'content-security-policy-report-only']);

/** NEVER forwarded upstream (phase 2 auth): the monitor's own credential
 *  must not leak into a framed section's backend. the sections are local
 *  python services that never need it, and a leaked bearer/cookie there
 *  would let any of them call this api as the operator. */
const NEVER_FORWARD = new Set(['authorization', 'cookie']);

export function requestHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(key.toLowerCase()) || NEVER_FORWARD.has(key.toLowerCase())) continue;
    out[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

function responseHeaders(upstream: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  upstream.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || FRAMING.has(lower)) return;
    out[lower] = value;
  });
  return out;
}

const ROOT_ABSOLUTE = /(['"])(\/(?:api|public)\/)/g;

export function rewriteHtml(html: string, embedPrefix: string): string {
  const prefixed = html.replace(ROOT_ABSOLUTE, (_match, quote: string, path: string) => `${quote}${embedPrefix}${path}`);
  return injectMountShim(prefixed, embedPrefix);
}

/**
 * Splice the request shim in ahead of anything the page itself runs, so the
 * patch is in place before its first poll. <head> is the right home; a page
 * that omits <head> gets it straight after <html>, which still precedes the
 * body scripts. Pages with neither get it prepended.
 */
function injectMountShim(html: string, embedPrefix: string): string {
  const themeStyle = `<style data-monitor-theme>
html[data-theme="light"], html.light, :root[data-theme="light"], :root.light {
  color-scheme: light !important;
  --bg: #f6f8fa !important;
  --bg2: #ffffff !important;
  --bg3: #f0f3f6 !important;
  --line: #d0d7de !important;
  --fg: #1f2328 !important;
  --dim: #59636e !important;
  --dim2: #8c959f !important;
  --acc: #0969da !important;
  --acc2: #218bff !important;
  --bad: #cf222e !important;
  --bad-bg: #ffebe9 !important;
  --ok: #1a7f37 !important;
  --warn: #9a6700 !important;
  --shadow: 0 8px 24px rgba(140, 149, 159, 0.2) !important;
  --card: #ffffff !important;
  --txt: #172033 !important;
  --mut: #5f6b7d !important;
  --hover: #eef3ff !important;
  --header: #ffffff !important;
  --ink: #1f2328 !important;
  --muted: #59636e !important;
  --panel: #ffffff !important;
  --cyan: #0969da !important;
  --green: #1a7f37 !important;
  --red: #cf222e !important;
  --amber: #9a6700 !important;
}
html[data-theme="light"] body, html.light body {
  background: var(--bg) !important;
  color: var(--fg, var(--txt, var(--ink, #1f2328))) !important;
}
html[data-theme="light"] header, html.light header {
  background: var(--bg2, var(--header, #ffffff)) !important;
  border-bottom-color: var(--line) !important;
}
html[data-theme="light"] .card, html.light .card {
  background: var(--card, #ffffff) !important;
  border-color: var(--line, #d0d7de) !important;
}
html[data-theme="light"] .mailpane, html.light .mailpane,
html[data-theme="light"] .pane, html.light .pane {
  background: var(--bg2, #ffffff) !important;
}
html[data-theme="light"] .row:hover, html.light .row:hover {
  background: var(--bg3, #f0f3f6) !important;
}
html[data-theme="light"] .row.active, html.light .row.active {
  background: #e8f2ff !important;
}
html[data-theme="light"] .iconbtn, html.light .iconbtn,
html[data-theme="light"] select, html.light select,
html[data-theme="light"] input[type=search], html.light input[type=search] {
  background: var(--bg2, #ffffff) !important;
  color: var(--fg, #1f2328) !important;
  border-color: var(--line, #d0d7de) !important;
}
html[data-theme="light"] .view, html.light .view {
  background: var(--bg3, #f0f3f6) !important;
  color: var(--dim, #59636e) !important;
  border-color: var(--line, #d0d7de) !important;
}
html[data-theme="light"] .pill, html.light .pill {
  background: var(--bg2, #ffffff) !important;
  border-color: var(--line, #d0d7de) !important;
  color: var(--dim, #59636e) !important;
}
html[data-theme="light"] .meta, html.light .meta {
  color: var(--dim, #59636e) !important;
}
html[data-theme="light"] .opt:hover, html.light .opt:hover {
  background: var(--hover, #eef3ff) !important;
}
html[data-theme="light"] .vthumb, html.light .vthumb {
  background: var(--bg, #f6f8fa) !important;
}
html[data-theme="light"] .vtitle, html.light .vtitle {
  color: var(--txt, #172033) !important;
}
html[data-theme="light"] .top, html.light .top {
  background: var(--bg, #f6f8fa) !important;
}
html[data-theme="light"] .title, html.light .title {
  color: var(--fg, #1f2328) !important;
  -webkit-text-fill-color: initial !important;
}
html[data-theme="light"] .log, html.light .log {
  background: var(--bg, #f6f8fa) !important;
  color: #24292f !important;
}
html[data-theme="light"] .line, html.light .line {
  color: #323842 !important;
  border-bottom-color: var(--line, #e1e4e8) !important;
}
</style>`;
  const tag = `<script data-monitor-mount>${mountShim(embedPrefix)}</script>${themeStyle}`;
  const open = /<head[^>]*>/i.exec(html) ?? /<html[^>]*>/i.exec(html);
  if (!open) return tag + html;
  const at = open.index + open[0].length;
  return html.slice(0, at) + tag + html.slice(at);
}

/**
 * Runs inside the framed document. M is the mount, handed over by the route
 * without a trailing slash (the route pattern owns it) -- normalized here,
 * because M + "state" would otherwise spell /embed/<id>state.
 *
 * Every entry point shares mount(): a root-absolute path gets the prefix, an
 * absolute url is only touched when it points back at this same origin, and
 * anything already under the mount is left alone.
 *
 * There is deliberately no WebSocket branch: this proxy has no upgrade route,
 * so a socket would fail at the handshake rather than half-work here.
 */
function mountShim(embedPrefix: string): string {
  const mount = embedPrefix.endsWith('/') ? embedPrefix : `${embedPrefix}/`;
  return `
(function () {
  var M = ${JSON.stringify(mount)};
  var T = M.slice(0, -1);
  function mounted(p) { return p === T || p.indexOf(M) === 0; }
  function onto(p) { return mounted(p) ? p : M + p.slice(1); }
  function mount(u) {
    if (typeof u !== "string") return u;
    if (u.charAt(0) === "/" && u.charAt(1) !== "/") return onto(u);
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(u)) {
      try {
        var x = new URL(u);
        if (x.origin === location.origin && x.pathname.charAt(0) === "/" && !mounted(x.pathname)) {
          x.pathname = M + x.pathname.slice(1);
          return x.href;
        }
      } catch (e) { /* not a url we can reason about: leave it untouched */ }
    }
    return u;
  }
  var _fetch = window.fetch;
  if (_fetch) {
    window.fetch = function (input, init) {
      if (typeof input === "string") {
        input = mount(input);
      } else if (input && typeof input === "object" && typeof input.url === "string") {
        var u = mount(input.url);
        if (u !== input.url) {
          // rebuild from the request's own fields: passing it as the init
          // dictionary would re-read body as a stream, which a browser
          // rejects without its duplex option.
          var o = {
            method: input.method, headers: input.headers, credentials: input.credentials,
            cache: input.cache, redirect: input.redirect, referrer: input.referrer,
            integrity: input.integrity, keepalive: input.keepalive, signal: input.signal
          };
          if (input.body !== null) { o.body = input.body; o.duplex = "half"; }
          input = new Request(u, o);
        }
      }
      return _fetch.call(this, input, init);
    };
  }
  var _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    return _open.apply(this, [method, mount(url)].concat(Array.prototype.slice.call(arguments, 2)));
  };
  if (navigator.sendBeacon) {
    var _beacon = navigator.sendBeacon;
    navigator.sendBeacon = function (url, data) { return _beacon.call(navigator, mount(url), data); };
  }
  var _ES = window.EventSource;
  if (_ES) {
    window.EventSource = function (url, init) { return new _ES(mount(url), init); };
    window.EventSource.CONNECTING = _ES.CONNECTING;
    window.EventSource.OPEN = _ES.OPEN;
    window.EventSource.CLOSED = _ES.CLOSED;
  }
  function syncTheme(t) {
    try {
      var mode = t || (window.parent && window.parent.document && window.parent.document.documentElement.getAttribute('data-theme'))
        || localStorage.getItem('monitor:theme') || 'auto';
      // 'auto' is a MODE, not a colour: the frame resolves it the way the
      // shell does -- ask the operating system. setting data-theme="auto"
      // would leave the frame with no variables at all.
      if (mode === 'auto' || (mode !== 'light' && mode !== 'dark')) {
        mode = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
      }
      document.documentElement.setAttribute('data-theme', mode);
      if (mode === 'light') {
        document.documentElement.classList.add('light');
        document.documentElement.classList.remove('dark');
      } else {
        document.documentElement.classList.add('dark');
        document.documentElement.classList.remove('light');
      }
    } catch (e) {}
  }
  syncTheme();
  window.addEventListener('message', function (ev) {
    if (ev && ev.data && ev.data.type === 'monitor:theme') {
      syncTheme(ev.data.theme);
    }
  });
  try {
    var mq = window.matchMedia('(prefers-color-scheme: light)');
    if (mq.addEventListener) {
      mq.addEventListener('change', function () { syncTheme(); });
    }
  } catch (e) {}
})();`;
}

/** Framed content needs a visible failure, never a blank rectangle. */
export function errorPage(title: string, detail: string, status: number): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#120f0f;color:#ffd7d7;font:14px/1.6 ui-monospace,Consolas,monospace;display:grid;place-items:center;min-height:100vh;padding:24px}
.card{max-width:70ch;border:1px solid #ff5f56;background:#2a1414;padding:20px 22px;border-radius:6px;box-shadow:0 0 0 1px #000 inset}
h1{margin:0 0 10px;font-size:15px;letter-spacing:.14em;text-transform:uppercase;color:#ff8b84}
p{margin:0;white-space:pre-wrap;word-break:break-word}
.status{opacity:.55;margin-top:14px;font-size:12px}
</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>
<div class="status">http ${status}</div></div></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
}

export async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const total = Buffer.concat(chunks);
  return total.length ? total : undefined;
}

export interface ProxyResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export class ProxyError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly hint: string,
  ) {
    super(message);
  }
}

/** Forward one request upstream. Throws ProxyError with a readable reason on
 *  any transport failure -- the caller decides how loud to render it. */
export async function proxy(options: {
  target: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  /** set to rewrite root-absolute urls for framed html */
  embedPrefix?: string;
  /** optional fetch implementation (e.g. SSH tunnel fetch to a tailnet workstation) */
  fetchImpl?: typeof fetch;
}): Promise<ProxyResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);

  try {
    const doFetch = options.fetchImpl ?? fetch;
    const upstream = await doFetch(options.target, {
      method: options.method,
      headers: { ...options.headers, connection: 'close' },
      body: options.body,
      redirect: 'manual',
      signal: controller.signal,
    });

    const headers = responseHeaders(upstream.headers);
    const contentType = upstream.headers.get('content-type') ?? '';
    const raw = Buffer.from(await upstream.arrayBuffer());

    if (options.embedPrefix && contentType.includes('text/html')) {
      const body = Buffer.from(rewriteHtml(raw.toString('utf8'), options.embedPrefix), 'utf8');
      headers['content-length'] = String(body.byteLength);
      return { status: upstream.status, headers, body };
    }

    headers['content-length'] = String(raw.byteLength);
    return { status: upstream.status, headers, body: raw };
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new ProxyError(
        `upstream timed out after ${options.timeoutMs}ms`,
        504,
        `${options.target} accepted the connection but never finished answering.`,
      );
    }
    const cause = (error.cause as Error | undefined)?.message ?? error.message;
    throw new ProxyError(
      `upstream unreachable: ${cause}`,
      502,
      `${options.target} did not answer. the section's process is down, or SECTION_*_BASE points at the wrong port.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

export function send(
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: Buffer | string,
): void {
  const buffer = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, { ...headers, 'content-length': String(buffer.byteLength) });
  res.end(buffer);
}
