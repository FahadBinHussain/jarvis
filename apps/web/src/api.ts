import type { SectionDescriptor } from '@monitor/contracts';
import { API_BASE, apiUrl } from './config';
import type { Workbook } from './sheets';
import type { ChecklistCollection } from './checklists';

const REQUEST_TIMEOUT_MS = 30_000;

/** the session credential for the api gate (phase 2 auth): the login flow
 *  stores it via setSessionToken, every call below sends it. no credential
 *  is ever baked into a build var -- it arrives at runtime from the login. */
let sessionToken: string | null = null;
export function setSessionToken(token: string | null): void {
  sessionToken = token;
}
export function getSessionToken(): string | null {
  return sessionToken;
}
function authHeaders(): Record<string, string> {
  return sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {};
}

/** WHICH credential the web uses, and why -- both, for different jobs:
 *  - the BEARER token (in-memory only, setSessionToken) is the primary call
 *    credential: every getJson/postJson sends it. it lives in a js variable,
 *    never in localStorage, so a reload forgets it -- that is on purpose.
 *  - the HTTPONLY SESSION COOKIE is what survives a reload: the api sets it
 *    on login (SameSite=Lax), the browser sends it on every same-origin
 *    call (credentials: 'same-origin' below), and GET /api/session re-arms
 *    the in-memory bearer from it without a second password prompt.
 *  machines (curl, crons, the laptop agent) use neither: they send
 *  Authorization: Bearer <MONITOR_API_TOKEN> straight at the api. */
export interface SessionStatus {
  authenticated: boolean;
  email?: string | null;
  method?: string;
  token?: string;
  /** google profile from the id_token at sign-in (name + picture). null
   *  for password sessions and for sessions minted before the api
   *  started returning them -- the header falls back to initials. */
  name?: string | null;
  picture?: string | null;
}

/** ask the api who this browser is. 401 is not an error here -- it is the
 *  "show the login screen" answer, so it comes back as
 *  { authenticated: false } instead of throwing. */
export async function getSession(): Promise<SessionStatus> {
  const url = apiUrl('/api/session');
  let response: Response;
  try {
    response = await fetch(url, {
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...authHeaders() },
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  if (response.status === 401) return { authenticated: false };
  const payload = (await response.json().catch(() => null)) as SessionStatus | null;
  if (!response.ok || !payload || typeof payload.authenticated !== 'boolean') {
    throw new RequestError(
      `monitor api answered HTTP ${response.status}`,
      `GET ${url} returned an unusable session payload.`,
    );
  }
  if (payload.authenticated && payload.token) setSessionToken(payload.token);
  return payload;
}

export interface LoginResult {
  ok: boolean;
  email: string;
  method?: string;
  token?: string;
  requiresPasskey?: boolean;
  challengeToken?: string;
  challenge?: string;
  rpId?: string;
  allowCredentials?: Array<{ id: string; type: 'public-key' }>;
}

function b64urlToUint8(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bufToB64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** password sign-in. returns { requiresPasskey } when 2FA passkey is enrolled,
 *  otherwise stores the session token directly. */
export async function loginWithPassword(email: string, password: string): Promise<LoginResult> {
  const result = await postJson<LoginResult>('/api/login', { email, password });
  if (result.requiresPasskey) {
    return result;
  }
  if (!result.token) {
    throw new RequestError('sign-in answered without a session token', 'POST /api/login returned ok but no token -- the api is misbehaving, check its terminal output.');
  }
  setSessionToken(result.token);
  return result;
}

export async function fetchPasskey2faOptions(challengeToken: string): Promise<{
  ok: true;
  email: string;
  challenge: string;
  rpId: string;
  allowCredentials: Array<{ id: string; type: 'public-key' }>;
}> {
  return (await getJson(`/api/auth/passkey/2fa/options?token=${encodeURIComponent(challengeToken)}`)) as {
    ok: true;
    email: string;
    challenge: string;
    rpId: string;
    allowCredentials: Array<{ id: string; type: 'public-key' }>;
  };
}

export async function completePasskey2fa(opts: {
  challengeToken: string;
  challenge: string;
  rpId: string;
  allowCredentials: Array<{ id: string; type: 'public-key' }>;
}): Promise<{ ok: true; email: string; method: string; token: string }> {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials?.get) {
    throw new RequestError('Passkeys are not supported in this browser', 'Use Edge/Chrome/Safari with WebAuthn.');
  }
  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: b64urlToUint8(opts.challenge) as BufferSource,
      rpId: opts.rpId,
      allowCredentials: opts.allowCredentials.map((c) => ({ id: b64urlToUint8(c.id) as BufferSource, type: 'public-key' })),
      userVerification: 'required',
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!assertion) throw new RequestError('Passkey verification cancelled', 'Approve Windows Hello / biometric to finish sign-in.');
  const resp = assertion.response as AuthenticatorAssertionResponse;
  const verified = await postJson<{ ok: true; email: string; method: string; token: string }>('/api/auth/passkey/2fa/verify', {
    challengeToken: opts.challengeToken,
    credentialId: assertion.id,
    clientDataJSON: bufToB64url(resp.clientDataJSON),
    authenticatorData: bufToB64url(resp.authenticatorData),
    signature: bufToB64url(resp.signature),
  });
  setSessionToken(verified.token);
  return verified;
}

export interface PasskeyRow {
  credentialId: string;
  label: string;
  alg: number;
  createdAt: string;
}

export async function fetchPasskeys(): Promise<PasskeyRow[]> {
  const res = (await getJson('/api/auth/passkey/list')) as { ok: true; passkeys: PasskeyRow[] };
  return res.passkeys ?? [];
}

export async function enrollPasskey(label?: string): Promise<PasskeyRow> {
  if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials?.create) {
    throw new RequestError('Passkeys are not supported in this browser', 'Use Edge/Chrome/Safari with WebAuthn.');
  }
  const opts = await postJson<{
    ok: true;
    challenge: string;
    rp: { name: string; id: string };
    user: { id: string; name: string; displayName: string };
    pubKeyCredParams: Array<{ type: 'public-key'; alg: number }>;
    authenticatorSelection: AuthenticatorSelectionCriteria;
    timeout: number;
  }>('/api/auth/passkey/register/options', {});

  const cred = (await navigator.credentials.create({
    publicKey: {
      challenge: b64urlToUint8(opts.challenge) as BufferSource,
      rp: opts.rp,
      user: {
        id: b64urlToUint8(opts.user.id) as BufferSource,
        name: opts.user.name,
        displayName: opts.user.displayName,
      },
      pubKeyCredParams: opts.pubKeyCredParams.map((p) => ({ type: 'public-key' as const, alg: p.alg })),
      authenticatorSelection: opts.authenticatorSelection,
      timeout: opts.timeout,
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new RequestError('Passkey enrollment cancelled', 'Approve Windows Hello / fingerprint to enroll.');

  const resp = cred.response as AuthenticatorAttestationResponse;
  const spki = resp.getPublicKey?.();
  if (!spki) {
    throw new RequestError('Browser did not return SPKI public key', 'Update browser or try another WebAuthn authenticator.');
  }
  const saved = await postJson<{ ok: true; passkey: PasskeyRow }>('/api/auth/passkey/register/verify', {
    label: label || navigator.platform || 'Device Passkey',
    credentialId: cred.id,
    clientDataJSON: bufToB64url(resp.clientDataJSON),
    authenticatorData: bufToB64url(resp.getAuthenticatorData()),
    publicKeySpki: bufToB64url(spki),
    alg: resp.getPublicKeyAlgorithm?.() ?? -7,
  });
  return saved.passkey;
}

export async function revokePasskey(credentialId: string): Promise<void> {
  const url = apiUrl(`/api/auth/passkey/${encodeURIComponent(credentialId)}`);
  const r = await fetch(url, { method: 'DELETE' });
  if (!r.ok) {
    const b = (await r.json().catch(() => null)) as { error?: string } | null;
    throw new RequestError(b?.error ?? `DELETE failed (${r.status})`, 'Retry revoking passkey.');
  }
}

/** sign out: the api invalidates the session and clears the cookie; the
 *  in-memory bearer is dropped here too. a failed logout still drops the
 *  local token -- a stale bearer must never outlive the click. */
export async function logout(): Promise<void> {
  try {
    await postJson('/api/logout', {});
  } finally {
    setSessionToken(null);
  }
}

/** Every failure carries the url and a concrete next step. The UI shows these
 *  messages verbatim, so they have to be actionable rather than "failed". */
export class RequestError extends Error {
  constructor(message: string, readonly hint: string) {
    super(message);
    this.name = 'RequestError';
  }
}

async function getJson(path: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
  const url = apiUrl(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...authHeaders() },
    });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new RequestError(
        `monitor api did not answer within ${timeoutMs}ms`,
        `GET ${url} hung. check the api's terminal output -- it may be wedged on a slow backend probe.`,
      );
    }
    const where = API_BASE
      ? `VITE_API_BASE is "${API_BASE}" -- is the api reachable from the page's origin?`
      : 'this page is same-origin with the api, so the api process itself must be down.';
    throw new RequestError(`cannot reach the monitor api`, `GET ${url} failed: ${error.message}. ${where}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const text = (await response.text().catch(() => '')).slice(0, 500);
    throw new RequestError(
      `monitor api answered HTTP ${response.status}`,
      `GET ${url}\n${text || '(empty body)'}`,
    );
  }

  return (await response.json().catch(() => null)) as unknown;
}

/** POST a JSON body to the api and return the parsed JSON. the session
 *  credential rides along (see setSessionToken). a non-2xx body is
 *  { error, fix } JSON and surfaces as a RequestError so the panel prints
 *  the real reason instead of a generic failure. */
export async function postJson<T>(path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const url = apiUrl(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...authHeaders() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new RequestError(
        `monitor api did not answer within ${timeoutMs}ms`,
        `POST ${url} hung. check the api's terminal output -- it may be wedged on a slow backend probe.`,
      );
    }
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<T>)
    | null;
  if (!response.ok) {
    throw new RequestError(
      payload?.error ?? `monitor api answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as T;
}

/** PUT a JSON body to the api and return the parsed JSON. the same
 *  shape as postJson, only the verb differs: the sheets and
 *  checklists routes are full-replace PUTs (Wopr's shape), so the
 *  web needs a PUT that carries the session credential too. */
export async function putJson<T>(path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const url = apiUrl(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'PUT',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', accept: 'application/json', ...authHeaders() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new RequestError(
        `monitor api did not answer within ${timeoutMs}ms`,
        `PUT ${url} hung. check the api's terminal output -- it may be wedged on a slow backend probe.`,
      );
    }
    throw new RequestError('cannot reach the monitor api', `PUT ${url} failed: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<T>)
    | null;
  if (!response.ok) {
    throw new RequestError(
      payload?.error ?? `monitor api answered HTTP ${response.status}`,
      payload?.fix ?? `PUT ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as T;
}

// ---- sheets + checklists (hosted monitor phase 2) --------------------------

export interface SheetsPayload {
  ok: boolean;
  workbook: Workbook;
}

export async function fetchSheets(): Promise<SheetsPayload> {
  const payload = (await getJson('/api/sheets')) as SheetsPayload | null;
  if (!payload || payload.ok !== true || !payload.workbook || !Array.isArray(payload.workbook.sheets)) {
    throw new RequestError(
      'monitor api returned an unusable sheets payload',
      `expected { ok: true, workbook: { sheets: [...] } }, got: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload;
}

/** full-replace save of the whole workbook (debounced by the caller). */
export async function saveSheets(workbook: Workbook): Promise<void> {
  await putJson('/api/sheets', workbook);
}

export interface ChecklistsPayload {
  ok: boolean;
  collection: ChecklistCollection;
}

export async function fetchChecklists(): Promise<ChecklistsPayload> {
  const payload = (await getJson('/api/checklists')) as ChecklistsPayload | null;
  if (!payload || payload.ok !== true || !payload.collection || !Array.isArray(payload.collection.checklists)) {
    throw new RequestError(
      'monitor api returned an unusable checklists payload',
      `expected { ok: true, collection: { checklists: [...] } }, got: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload;
}

/** full-replace save of the whole collection (debounced by the caller). */
export async function saveChecklists(collection: ChecklistCollection): Promise<void> {
  await putJson('/api/checklists', collection);
}

export async function fetchSections(fresh = false): Promise<SectionDescriptor[]> {
  const payload = (await getJson(`/api/sections${fresh ? '?fresh=1' : ''}`)) as {
    ok?: boolean;
    sections?: SectionDescriptor[];
    error?: string;
  } | null;

  if (!payload || payload.ok !== true || !Array.isArray(payload.sections)) {
    throw new RequestError(
      'monitor api returned an unusable payload',
      payload?.error ?? `expected { ok: true, sections: [...] }, got: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }

  return payload.sections;
}

// ---- mnemora ----------------------------------------------------------------

/** one series as the api lists it: label + blurb + its stories. cover is
 *  the first image in the story, as `images/<file>.png`. */
export interface MnemoraSeries {
  series: { id: string; label: string; blurb: string };
  stories: { series: string; slug: string; title: string; cover: string | null }[];
}

export interface MnemoraListPayload {
  ok: boolean;
  series: MnemoraSeries[];
  total: number;
}

export interface MnemoraStory {
  series: string;
  slug: string;
  title: string;
  cover: string | null;
  /** body markdown, title line stripped, ready for the reader. */
  body: string;
}

/** the whole story library: every series with its stories. */
export async function fetchMnemora(): Promise<MnemoraListPayload> {
  const payload = (await getJson('/api/mnemora')) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<MnemoraListPayload>)
    | null;
  if (!payload || payload.ok !== true || !Array.isArray(payload.series)) {
    throw new RequestError(
      payload?.error ?? 'mnemora returned an unusable payload',
      payload?.fix ?? 'GET /api/mnemora answered ok but without series[]',
    );
  }
  return payload as MnemoraListPayload;
}

/** one story, full body. */
export async function fetchMnemoraStory(series: string, slug: string): Promise<MnemoraStory> {
  const payload = (await getJson(`/api/mnemora/${encodeURIComponent(series)}/${encodeURIComponent(slug)}`)) as
    | ({ ok?: boolean; story?: MnemoraStory; error?: string; fix?: string })
    | null;
  if (!payload || payload.ok !== true || !payload.story) {
    throw new RequestError(
      payload?.error ?? `no story ${series}/${slug}`,
      payload?.fix ?? `GET /api/mnemora/${series}/${slug} answered without a story`,
    );
  }
  return payload.story;
}

/**
 * Fetch an authed binary (a story image) and hand back a blob URL for an
 * <img>. an <img src> cannot carry the session Bearer token, so the image
 * goes through fetch like every other api call -- the token rides the
 * header, the bytes never sit on a public path. the caller revokes the
 * URL when it unmounts. a 401 here means the gate refused the image, and
 * the caller renders its placeholder instead of a broken-image icon.
 */
export async function fetchAuthedBlobUrl(path: string): Promise<string> {
  const url = apiUrl(path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: { ...authHeaders() },
    });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new RequestError(`image did not answer within ${REQUEST_TIMEOUT_MS}ms`, `GET ${url} hung.`);
    }
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const text = (await response.text().catch(() => '')).slice(0, 300);
    throw new RequestError(
      `image answered HTTP ${response.status}`,
      `GET ${url}\n${text || '(empty body)'}`,
    );
  }
  return URL.createObjectURL(await response.blob());
}

// ---- outlook device-code import --------------------------------------------

/** what POST /api/outlook/device-start answers: the user code + where to
 *  type it. the device_code itself never appears here -- it rides a sealed
 *  httpOnly cookie the browser never sees. */
export interface OutlookDeviceStart {
  ok: boolean;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string | null;
  expires_in: number;
  interval: number;
}

/** one poll of GET /api/outlook/device-status. */
export type OutlookDeviceStatus =
  | { ok: true; status: 'pending'; retryIn?: number }
  | { ok: true; status: 'done'; email: string }
  | { ok: true; status: 'expired' | 'denied'; error?: string };

/** start one device-code flow. a non-2xx body is { error, fix } JSON and
 *  surfaces as a RequestError -- the panel prints microsoft's own reason
 *  (AADSTS70002 while the upstream client stays broken) instead of a
 *  generic failure. */
export function startOutlookDevice(): Promise<OutlookDeviceStart> {
  return postJson<OutlookDeviceStart>('/api/outlook/device-start');
}

/** one poll. throws RequestError on a hard failure (no cookie, sealed
 *  session unreadable); pending/done/expired/denied arrive as 200 JSON. */
export async function pollOutlookDeviceStatus(): Promise<OutlookDeviceStatus> {
  const payload = (await getJson('/api/outlook/device-status')) as OutlookDeviceStatus | null;
  if (!payload || payload.ok !== true || typeof payload.status !== 'string') {
    throw new RequestError(
      'device-status returned an unusable payload',
      'GET /api/outlook/device-status answered ok but without a status',
    );
  }
  return payload;
}

/** One bounded read of a workflow's log: `since` = the nextOffset from the
 *  previous call (null = full tail). Non-2xx bodies are { error, fix } JSON and
 *  surface as a RequestError so the panel prints the real reason instead of a
 *  generic failure. */
/** RUNNING/STOPPED for this panel's own script process (api-side scan). a
 *  missing SECTION_<ID>_PROC or a failed scan arrives as { error, fix } inside
 *  the same 200 -- the tail keeps working, the header states the fix. */
export type LogProcPayload =
  | { running: boolean; script: string; checkedAt: string }
  | { error: string; fix: string };

export function isProcError(
  proc: LogProcPayload | null | undefined,
): proc is { error: string; fix: string } {
  return Boolean(proc && 'error' in proc);
}

export interface LogTailPayload {
  id: string;
  path: string;
  bytes: number;
  modifiedAt: string;
  lines: string[];
  nextOffset: number;
  reset: boolean;
  skipped: number;
  proc: LogProcPayload;
}

export async function fetchLogTail(id: string, since: number | null): Promise<LogTailPayload> {
  const url = apiUrl(`/api/sections/${encodeURIComponent(id)}/logs${since === null ? '' : `?since=${since}`}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  let response: Response;
  try {
    response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } });
  } catch (err) {
    const error = err as Error;
    if (error.name === 'AbortError') {
      throw new RequestError(
        `log tail for ${id} did not answer within 10000ms`,
        `GET ${url} hung. the api may be wedged -- check C:\\tmp\\monitor-api.log.`,
      );
    }
    throw new RequestError(`cannot reach the monitor api`, `GET ${url} failed: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }

  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<LogTailPayload>)
    | null;

  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `log tail for ${id} answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.lines) || typeof payload.nextOffset !== 'number' || !payload.path) {
    throw new RequestError(
      `log tail for ${id} returned an unusable payload`,
      `GET ${url} answered ok but without lines/nextOffset/path: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }

  return payload as LogTailPayload;
}

export interface TranscriptEntry {
  id: string;
  acceptedAt: string | null;
  file: string | null;
  source: string | null;
  instruction: string | null;
  chars: number;
  preview: string;
  text: string;
}

export interface AudioTranscriptsPayload {
  resultsFile: string;
  modifiedAt: string;
  total: number;
  skipped: number;
  entries: TranscriptEntry[];
}

/** Every accepted transcription the audio workflow recorded, newest first.
 *  failures carry the api's own { error, fix } so the panel prints the real
 *  reason (missing var, missing file, truncated json) instead of "no history". */
export async function fetchAudioTranscripts(): Promise<AudioTranscriptsPayload> {
  const url = apiUrl('/api/audio/transcripts');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<AudioTranscriptsPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `audio transcripts answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.entries)) {
    throw new RequestError(
      'audio transcripts returned an unusable payload',
      `GET ${url} answered ok but without entries[]`,
    );
  }
  return payload as AudioTranscriptsPayload;
}

export interface ProtonSession {
  server: string;
  target: string | null;
  trigger: string | null;
  connectedAt: string;
  endedAt: string | null;
  seconds: number | null;
}

export interface ProtonHistoryPayload {
  dir: string;
  files: string[];
  oldest: string | null;
  newest: string | null;
  sessions: ProtonSession[];
}

/** Proton switching history. failures carry the api's own { error, fix }. */
export async function fetchProtonHistory(): Promise<ProtonHistoryPayload> {
  const url = apiUrl('/api/proton/history');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<ProtonHistoryPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `proton history answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.sessions)) {
    throw new RequestError('proton history returned an unusable payload', `GET ${url} answered ok but without sessions[]`);
  }
  return payload as ProtonHistoryPayload;
}

export type VaultState = 'unlocked' | 'locked' | 'unauthenticated';

export interface VaultTransition {
  at: string;
  from: VaultState | 'unknown';
  to: VaultState;
  agent?: string | null;
  model?: string | null;
  context?: string | null;
  host?: string | null;
  /** the grant the unlock was given, in minutes (null = unknown/old rows). */
  ttlMinutes?: number | null;
  /** how long the vault actually stayed unlocked (lock rows). */
  unlockedForSeconds?: number | null;
  /** the lock happened before the granted ttl ran out. null = not judged. */
  expiredEarly?: boolean | null;
}

export interface VaultPayload {
  state: VaultState;
  detail: string;
  account: {
    email: string | null;
    server: string | null;
    userId: string | null;
    lastSync: string | null;
    lastSyncAgeSeconds: number | null;
  };
  session: {
    file: string | null;
    present: boolean;
    ageSeconds: number | null;
    expiresInSeconds: number | null;
    expired: boolean;
    /** the granted ttl in minutes (720 = a 12-hour approval). null = no ttl file. */
    ttlMinutes: number | null;
    error: string | null;
  };
  cli: { version: string | null };
  history: VaultTransition[];
  historyFile: string | null;
  historyError: string | null;
  request: {
    phase: string;
    message: string;
    code: string | null;
    url: string | null;
    updatedAt: string;
  } | null;
}

/** Live vault state + the transition log. failures carry the api's { error, fix }. */
export async function fetchVaultStatus(fresh = false): Promise<VaultPayload> {
  const url = apiUrl(fresh ? '/api/vault/status?fresh=1' : '/api/vault/status');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<VaultPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `vault status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (typeof payload.state !== 'string' || !payload.account || !payload.session) {
    throw new RequestError(
      'vault status returned an unusable payload',
      `GET ${url} answered ok but without state/account/session`,
    );
  }
  return payload as VaultPayload;
}

export interface UnlockRequestPayload {
  launched: boolean;
  script: string;
  detail: string;
}

/** Ask the api to open the unlock helper's console window on this machine.
 *  This never unlocks anything by itself: the master password is typed in that
 *  window. a refusal (no helper configured, wrong origin) carries { error, fix }. */
export async function requestVaultUnlock(): Promise<UnlockRequestPayload> {
  const url = apiUrl('/api/vault/unlock');
  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<UnlockRequestPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `vault unlock answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as UnlockRequestPayload;
}

export interface VaultSyncPayload {  ok: boolean;
  action: 'fresh' | 'synced' | 'no-session' | 'not-unlocked' | 'failed' | 'logged-out';
  state: string | null;
  lastSync: string | null;
  lastSyncAgeSeconds: number | null;
  message: string;
}

/** Refresh the cli's local cache through the shared helper. "could not sync"
 *  (locked, stale token, network) is a normal 200 carrying ok:false and the
 *  helper's own message -- the panel prints it verbatim. this throws only when
 *  the api could not run the helper at all. */
export async function syncVault(): Promise<VaultSyncPayload> {
  const url = apiUrl('/api/vault/sync');
  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<VaultSyncPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string' || typeof payload.action !== 'string') {
    throw new RequestError(
      payload?.error ?? `vault sync answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as VaultSyncPayload;
}

// ---- vault unlock approvals (relay model) ----------------------------------
// The monitor-based approval queue the engine owns: a device asks for an
// unlock, the shell approves it here, the device polls the engine for the
// ciphertext. The shell NEVER sees a master password in plaintext and NEVER
// receives ciphertext back -- approve() sends only the ciphertext the
// browser encrypted with the request's RSA-2048 public key (see
// VaultStatus.tsx), and the list/get routes are scrubbed of any ciphertext
// field by the api relay before they reach this page.

export type VaultUnlockRequestStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'completed';

export interface VaultUnlockRequest {
  sid: string;
  status: VaultUnlockRequestStatus;
  code: string | null;
  /** base64 SPKI RSA-2048 public key, for the in-browser encryption. null
   *  on rows the engine sent without one -- such a request cannot be
   *  approved from here, and the panel says so loudly instead of offering
   *  a form that can never work. */
  publicKey: string | null;
  host: string | null;
  agent: string | null;
  model: string | null;
  ctx: string | null;
  deviceId: string | null;
  ttlMinutes: number | null;
  requestedAt: string | null;
  expiresAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  deniedAt: string | null;
  completedAt: string | null;
}

export interface VaultUnlockRequestsPayload {
  ok?: boolean;
  pending: VaultUnlockRequest[];
  recent: VaultUnlockRequest[];
}

/** the engine's list shape is its own (the engine half is built in parallel
 *  with this contract): accept { requests: [] } (split by status here),
 *  { pending: [], recent: [] }, or a bare array -- and refuse anything else
 *  loudly instead of rendering "no requests" for a payload this code did
 *  not understand. */
function asUnlockRequest(row: unknown): VaultUnlockRequest | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  if (typeof r['sid'] !== 'string' || r['sid'].length === 0) return null;
  if (typeof r['status'] !== 'string') return null;
  const status = r['status'] as string;
  if (!['pending', 'approved', 'denied', 'expired', 'completed'].includes(status)) return null;
  const str = (key: string): string | null => (typeof r[key] === 'string' ? (r[key] as string) : null);
  const num = (key: string): number | null => (typeof r[key] === 'number' ? (r[key] as number) : null);
  return {
    sid: r['sid'] as string,
    status: status as VaultUnlockRequestStatus,
    code: str('code'),
    publicKey: str('publicKey') ?? str('public_key'),
    host: str('host'),
    agent: str('agent'),
    model: str('model'),
    ctx: str('ctx'),
    deviceId: str('deviceId') ?? str('device_id'),
    ttlMinutes: num('ttlMinutes') ?? num('ttl_minutes'),
    requestedAt: str('requestedAt') ?? str('requested_at'),
    expiresAt: str('expiresAt') ?? str('expires_at'),
    approvedBy: str('approvedBy') ?? str('approved_by'),
    approvedAt: str('approvedAt') ?? str('approved_at'),
    deniedAt: str('deniedAt') ?? str('denied_at'),
    completedAt: str('completedAt') ?? str('completed_at'),
  };
}

function normalizeUnlockRequests(payload: unknown): VaultUnlockRequestsPayload | null {
  const rows = (value: unknown): VaultUnlockRequest[] | null => {
    if (!Array.isArray(value)) return null;
    const out: VaultUnlockRequest[] = [];
    for (const row of value) {
      const parsed = asUnlockRequest(row);
      if (!parsed) return null;
      out.push(parsed);
    }
    return out;
  };
  if (Array.isArray(payload)) {
    const all = rows(payload);
    if (all === null) return null;
    return { pending: all.filter((r) => r.status === 'pending'), recent: all.filter((r) => r.status !== 'pending') };
  }
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (Array.isArray(p['requests'])) {
    const all = rows(p['requests']);
    if (all === null) return null;
    return {
      pending: all.filter((r) => r.status === 'pending'),
      recent: all.filter((r) => r.status !== 'pending'),
    };
  }
  if (Array.isArray(p['pending']) || Array.isArray(p['recent'])) {
    const pending = rows(p['pending'] ?? []);
    const recent = rows(p['recent'] ?? []);
    if (pending === null || recent === null) return null;
    return { pending, recent };
  }
  return null;
}

/** Pending + recent unlock requests, live from the engine via the api relay.
 *  A request that expired or was approved elsewhere vanishes from `pending`
 *  on the next poll -- the panel renders exactly this list, never a cached
 *  row of its own. */
export async function fetchVaultUnlockRequests(): Promise<VaultUnlockRequestsPayload> {
  const url = apiUrl('/api/vault/unlock-requests');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Record<string, unknown>)
    | null;
  if (!response.ok || !payload) {
    throw new RequestError(
      payload?.error ?? `unlock requests answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  const normalized = normalizeUnlockRequests(payload);
  if (!normalized) {
    throw new RequestError(
      'unlock requests returned an unusable payload',
      `GET ${url} answered ok but without requests[] / pending[]+recent[]: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return normalized;
}

export interface VaultUnlockApprovalResult {
  ok?: boolean;
  status?: string;
  message?: string;
}

/** Approve one request: send ONLY the ciphertext (already RSA-OAEP encrypted
 *  in the browser). The master password never travels in this call -- not in
 *  plaintext, not in any other field. */
export async function approveVaultUnlockRequest(sid: string, ciphertext: string): Promise<VaultUnlockApprovalResult> {
  const result = await postJson<VaultUnlockApprovalResult>(
    `/api/vault/unlock-requests/${encodeURIComponent(sid)}/ciphertext`,
    { ciphertext },
  );
  if (!result || typeof result !== 'object') {
    throw new RequestError(
      'unlock approval returned an unusable payload',
      `POST /api/vault/unlock-requests/${sid}/ciphertext answered ok but without a result object`,
    );
  }
  return result;
}

/** Deny one request. The api stamps the signed-in user as the denier. */
export async function denyVaultUnlockRequest(sid: string): Promise<VaultUnlockApprovalResult> {
  const result = await postJson<VaultUnlockApprovalResult>(
    `/api/vault/unlock-requests/${encodeURIComponent(sid)}/deny`,
    {},
  );
  if (!result || typeof result !== 'object') {
    throw new RequestError(
      'unlock denial returned an unusable payload',
      `POST /api/vault/unlock-requests/${sid}/deny answered ok but without a result object`,
    );
  }
  return result;
}

export interface VaultApprovalStatus {
  ok: boolean;
  /** queue counts when the engine reports them; absent means the engine's
   *  status shape did not carry them, and the panel says so instead of
   *  inventing a number. */
  pending?: number | null;
  [key: string]: unknown;
}

/** The engine relay's own status (GET /api/vault/status on the engine).
 *  Local /api/vault/status is the bitwarden cli's answer and is untouched --
 *  this is the queue's health, not the cli's. */
export async function fetchVaultApprovalStatus(): Promise<VaultApprovalStatus> {
  const url = apiUrl('/api/vault/engine-status');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<VaultApprovalStatus>)
    | null;
  if (!response.ok || !payload || typeof payload !== 'object') {
    throw new RequestError(
      payload?.error ?? `engine vault status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  return { ok: true, ...payload } as VaultApprovalStatus;
}

export interface VaultDeviceStatusRow {
  id: string;
  name: string;
  ip: string | null;
  online: boolean;
  state: 'unlocked' | 'locked' | 'offline' | 'error';
  remainingMinutes: number | null;
  ttlMinutes: number | null;
  detail: string;
}

// ---- vault login approvals -------------------------------------------------
// Same shapes as the unlock queue, plus the target email on every row.
// The approve payload is ONE ciphertext: the {"pw", "totp"} JSON the
// shell encrypted in-browser to the request's public key (see
// VaultStatus.tsx LoginApprovals). The master password and the TOTP
// code never travel in this call -- not in plaintext, not in any
// other field.

export type VaultLoginRequestStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'completed';

export interface VaultLoginRequest {
  sid: string;
  status: VaultLoginRequestStatus;
  code: string | null;
  /** base64 SPKI RSA-2048 public key, for the in-browser encryption. null
   *  on rows the engine sent without one -- such a request cannot be
   *  approved from here, and the panel says so loudly instead of offering
   *  a form that can never work. */
  publicKey: string | null;
  /** the Bitwarden account this device wants to log in as. the panel
   *  shows it with a LOGIN badge, and the operator must check it
   *  before approving -- a login for the wrong mailbox is a login
   *  into the wrong vault. */
  email: string | null;
  host: string | null;
  agent: string | null;
  model: string | null;
  ctx: string | null;
  deviceId: string | null;
  ttlMinutes: number | null;
  requestedAt: string | null;
  expiresAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  deniedAt: string | null;
  completedAt: string | null;
}

export interface VaultLoginRequestsPayload {
  ok?: boolean;
  pending: VaultLoginRequest[];
  recent: VaultLoginRequest[];
}

/** Same tolerant shape handling as the unlock normalizer: accept
 *  { requests: [] }, { pending: [], recent: [] }, or a bare array --
 *  and refuse anything else loudly instead of rendering "no requests"
 *  for a payload this code did not understand. */
function asLoginRequest(row: unknown): VaultLoginRequest | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  if (typeof r['sid'] !== 'string' || r['sid'].length === 0) return null;
  if (typeof r['status'] !== 'string') return null;
  const status = r['status'] as string;
  if (!['pending', 'approved', 'denied', 'expired', 'completed'].includes(status)) return null;
  const str = (key: string): string | null => (typeof r[key] === 'string' ? (r[key] as string) : null);
  const num = (key: string): number | null => (typeof r[key] === 'number' ? (r[key] as number) : null);
  return {
    sid: r['sid'] as string,
    status: status as VaultLoginRequestStatus,
    code: str('code'),
    publicKey: str('publicKey') ?? str('public_key'),
    email: str('email'),
    host: str('host'),
    agent: str('agent'),
    model: str('model'),
    ctx: str('ctx'),
    deviceId: str('deviceId') ?? str('device_id'),
    ttlMinutes: num('ttlMinutes') ?? num('ttl_minutes'),
    requestedAt: str('requestedAt') ?? str('requested_at'),
    expiresAt: str('expiresAt') ?? str('expires_at'),
    approvedBy: str('approvedBy') ?? str('approved_by'),
    approvedAt: str('approvedAt') ?? str('approved_at'),
    deniedAt: str('deniedAt') ?? str('denied_at'),
    completedAt: str('completedAt') ?? str('completed_at'),
  };
}

function normalizeLoginRequests(payload: unknown): VaultLoginRequestsPayload | null {
  const rows = (value: unknown): VaultLoginRequest[] | null => {
    if (!Array.isArray(value)) return null;
    const out: VaultLoginRequest[] = [];
    for (const row of value) {
      const parsed = asLoginRequest(row);
      if (!parsed) return null;
      out.push(parsed);
    }
    return out;
  };
  if (Array.isArray(payload)) {
    const all = rows(payload);
    if (all === null) return null;
    return { pending: all.filter((r) => r.status === 'pending'), recent: all.filter((r) => r.status !== 'pending') };
  }
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (Array.isArray(p['requests'])) {
    const all = rows(p['requests']);
    if (all === null) return null;
    return {
      pending: all.filter((r) => r.status === 'pending'),
      recent: all.filter((r) => r.status !== 'pending'),
    };
  }
  if (Array.isArray(p['pending']) || Array.isArray(p['recent'])) {
    const pending = rows(p['pending'] ?? []);
    const recent = rows(p['recent'] ?? []);
    if (pending === null || recent === null) return null;
    return { pending, recent };
  }
  return null;
}

/** Pending + recent login requests, live from the engine via the api relay.
 *  A request that expired or was approved elsewhere vanishes from `pending`
 *  on the next poll -- the panel renders exactly this list, never a cached
 *  row of its own. */
export async function fetchVaultLoginRequests(): Promise<VaultLoginRequestsPayload> {
  const url = apiUrl('/api/vault/login-requests');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Record<string, unknown>)
    | null;
  if (!response.ok || !payload) {
    throw new RequestError(
      payload?.error ?? `login requests answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  const normalized = normalizeLoginRequests(payload);
  if (!normalized) {
    throw new RequestError(
      'login requests returned an unusable payload',
      `GET ${url} answered ok but without requests[] / pending[]+recent[]: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return normalized;
}

export interface VaultLoginApprovalResult {
  ok?: boolean;
  status?: string;
  message?: string;
}

/** Approve one login request: send ONLY the ciphertext (already RSA-OAEP
 *  encrypted in the browser -- the {"pw", "totp"} JSON). The master
 *  password and the TOTP code never travel in this call. */
export async function approveVaultLoginRequest(sid: string, ciphertext: string): Promise<VaultLoginApprovalResult> {
  const result = await postJson<VaultLoginApprovalResult>(
    `/api/vault/login-requests/${encodeURIComponent(sid)}/ciphertext`,
    { ciphertext },
  );
  if (!result || typeof result !== 'object') {
    throw new RequestError(
      'login approval returned an unusable payload',
      `POST /api/vault/login-requests/${sid}/ciphertext answered ok but without a result object`,
    );
  }
  return result;
}

/** Deny one login request. The api stamps the signed-in user as the denier. */
export async function denyVaultLoginRequest(sid: string): Promise<VaultLoginApprovalResult> {
  const result = await postJson<VaultLoginApprovalResult>(
    `/api/vault/login-requests/${encodeURIComponent(sid)}/deny`,
    {},
  );
  if (!result || typeof result !== 'object') {
    throw new RequestError(
      'login denial returned an unusable payload',
      `POST /api/vault/login-requests/${sid}/deny answered ok but without a result object`,
    );
  }
  return result;
}

/** The login queue's counts (GET /api/vault/login-status on the engine,
 *  via /api/vault/login-engine-status on the relay). Same shape as the
 *  unlock queue's status: { pending, ... } when the engine reports
 *  them, absent otherwise. */
export async function fetchVaultLoginApprovalStatus(): Promise<VaultApprovalStatus> {
  const url = apiUrl('/api/vault/login-engine-status');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<VaultApprovalStatus>)
    | null;
  if (!response.ok || !payload || typeof payload !== 'object') {
    throw new RequestError(
      payload?.error ?? `engine login vault status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  return { ok: true, ...payload } as VaultApprovalStatus;
}

export interface VaultDevicesStatusPayload {
  ok: true;
  devices: VaultDeviceStatusRow[];
  checkedAt: string;
}

export async function fetchVaultDevicesStatus(): Promise<VaultDevicesStatusPayload> {
  const url = apiUrl('/api/vault/devices-status');
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | (VaultDevicesStatusPayload & { error?: string; fix?: string })
    | null;
  if (!response.ok || !payload || !Array.isArray(payload.devices)) {
    throw new RequestError(
      payload?.error ?? `vault devices status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload;
}

// ---- minimax code accounts -------------------------------------------------

export interface MinimaxInstallDeviceRow {
  id: string;
  name: string;
  ip: string | null;
  online: boolean;
  installed: boolean | null;
  appRunning: boolean;
  liveEmail: string | null;
  detail: string;
}

export async function fetchMinimaxDevices(): Promise<{ ok: true; devices: MinimaxInstallDeviceRow[]; checkedAt: string }> {
  const url = apiUrl('/api/minimax/devices');
  const response = await fetch(url, { headers: { accept: 'application/json' } });
  const payload = (await response.json().catch(() => null)) as
    | { ok?: boolean; devices?: MinimaxInstallDeviceRow[]; checkedAt?: string; error?: string; fix?: string }
    | null;
  if (!response.ok || !payload || !Array.isArray(payload.devices)) {
    throw new RequestError(
      payload?.error ?? `minimax devices answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} failed`,
    );
  }
  return { ok: true, devices: payload.devices, checkedAt: payload.checkedAt ?? new Date().toISOString() };
}

export interface MinimaxProfileRow {
  email: string;
  state: string;
  isActive: boolean;
  isLive: boolean;
  expired: boolean;
  grantDead: boolean;
  grantDeadReason: string | null;
  expiresAt: string | null;
  expiresInSeconds: number | null;
  tokenFingerprint: string | null;
  generation: number | null;
  displayName: string | null;
  realUserID: string | null;
  /** who named the key: minimax reported it, the operator stated it, or the live
   *  credential matched a profile the pool already held. */
  emailSource: string | null;
  savedAt: string | null;
  /** when this profile last became the active one. a row switched to today is
   *  tinted red. */
  switchedAt: string | null;
  folder: string | null;
}

export interface MinimaxPayload {
  checkedAt: string;
  app: { running: boolean; windows: number | null };
  active: string | null;
  live: {
    signedIn: boolean;
    status: string | null;
    email: string | null;
    generation: number | null;
    expiresAt: string | null;
    expiresInSeconds: number | null;
    expired: boolean;
    tokenFingerprint: string | null;
    stateFile: string | null;
    credentialFile: string | null;
    /** only set when the live sign-in belongs to no profile yet: the nickname
     *  MiniMax will report (never an email) and the stable id behind it, so the
     *  panel can show which unnamed sign-in needs naming. */
    displayName: string | null;
    realUserID: string | null;
    identityError: string | null;
    detail: string;
  };
  profiles: MinimaxProfileRow[];
  counts: { profiles: number; signedIn: boolean };
  helper: string;
  accountRoot: string | null;
  namespaceHome: string | null;
  rebankedProfile: string | null;
  login: {
    phase: string;
    message: string;
    code: string | null;
    url: string | null;
    email: string | null;
    updatedAt: string;
  } | null;
  loginHelperRunning: boolean;
}

export interface MinimaxActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  message: string;
  generation: number | null;
  appPickedUp?: boolean;
  /** false means MiniMax Code was closed while the switch landed, which is not a
   *  failure -- its next launch starts on the new account. */
  appRunning?: boolean;
  /** whether the live auth files hold the installed account after the swap; a
   *  running app that has not refreshed its token yet reports no pickup while
   *  the switch HAS landed, so this is the proof that it did. */
  liveMatchesInstall?: boolean;
  bankedPreviousAccount?: boolean;
  /** set by the cloud switch-live route: how the outgoing head was
   *  banked into the db before the swap (or why the stored head was
   *  kept instead). */
  bankDetail?: string;
  /** set by `login` when the sign-in it is about to replace could not be banked;
   *  that account's refresh chain dies with the approval, so the panel says so. */
  bankError?: string | null;
  emailSource?: string | null;
}

/** One POST to a state-changing minimax route. the api's refusals arrive as
 *  { error, fix } with a 4xx/5xx, which is exactly what RequestError carries --
 *  the panel prints the helper's own sentence, never a generic "failed". */
async function postMinimax(path: string, email?: string | null): Promise<MinimaxActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: email ? JSON.stringify({ email }) : '{}',
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<MinimaxActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as MinimaxActionPayload;
}

/** The whole account system, as the helper answered it. This shells out
 *  to pwsh, so it gets a longer budget than the other panels. */
export async function fetchMinimaxStatus(fresh = false): Promise<MinimaxPayload> {
  const url = apiUrl(`/api/minimax/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<MinimaxPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `minimax status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'minimax status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as MinimaxPayload;
}

/** swap the live sign-in to a stored profile. the helper banks the outgoing
 *  account first, so this loses nothing -- and it says out loud when the running
 *  app did not take the switch. */
export function switchMinimaxAccount(email: string): Promise<MinimaxActionPayload> {
  return postMinimax('/api/minimax/use', email);
}

/** renew one profile's access token through MiniMax's token endpoint. refuses
 *  loudly (and flags the profile) when that chain is spent. */
export function refreshMinimaxAccount(email: string): Promise<MinimaxActionPayload> {
  return postMinimax('/api/minimax/refresh', email);
}

/** bank the sign-in MiniMax Code is holding right now. pass the address when the
 *  pool does not already know it -- MiniMax reports no email for google-bound
 *  accounts, so an unmatched live sign-in has nothing else to be keyed by. */
export function harvestMinimaxAccount(email?: string): Promise<MinimaxActionPayload> {
  return postMinimax('/api/minimax/harvest', email ?? null);
}

/** start a device-code sign-in, optionally for the address you are about to
 *  approve as. MiniMax will not name a google-bound account itself, so if you do
 *  not state it here the sign-in goes live unnamed and you name it afterwards
 *  with the panel's "name this sign-in" (harvest <email>) -- either way the
 *  address is a human's, never guessed from the nickname MiniMax reports.
 *  This route does not return an action verdict -- the api launches the helper
 *  and answers 202 with { started, detail } because nothing is approved yet. The
 *  user code arrives later, through `login` in the status payload, the same way
 *  the vault tab reads its match code. */
export interface MinimaxLoginPayload {
  ok: boolean;
  started: boolean;
  detail: string;
  url?: string;
  code?: string;
}

export async function startMinimaxLogin(email?: string): Promise<MinimaxLoginPayload> {
  const url = apiUrl('/api/minimax/login');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: email && email.trim() ? JSON.stringify({ email }) : '{}',
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<MinimaxLoginPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true || typeof payload.detail !== 'string') {
    throw new RequestError(
      payload?.error ?? `minimax login answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as MinimaxLoginPayload;
}

/** abort a waiting add-account request: the api kills the login helper it
 *  spawned and drops its device code + phase file, which is what unblocks
 *  "add account" for a fresh request. refuses when the sign-in already landed
 *  (authorized / needs-name) -- that is a live credential, not a pending
 *  request, and cancelling it would be a lie. */
export interface MinimaxCancelPayload {
  ok: boolean;
  cancelled: boolean;
  message: string;
}

export async function cancelMinimaxLogin(): Promise<MinimaxCancelPayload> {
  const url = apiUrl('/api/minimax/cancel-login');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: '{}',
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<MinimaxCancelPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `cancel-login answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as MinimaxCancelPayload;
}

// ---- minimax daily check-in -------------------------------------------------

/** One account's daily sign-in panel. `status` is null when the row could not be
 *  read at all -- a lapsed chain, a refused grant -- and `detail` then carries
 *  the helper's sentence saying why, so one dead row never hides the others. */
export interface MinimaxSigninRow {
  email: string;
  status: 'upcoming' | 'claimable' | 'claimed' | 'disabled' | null;
  dayNo: number | null;
  points: number | null;
  bonusPoints: number | null;
  claimedDays: number | null;
  scene: number | null;
  detail: string | null;
  /** real point pool (free + purchased credits remaining) -- not the day's reward.
   *  null when unreadable; `creditsDetail` then carries the reason. */
  creditsTotal: number | null;
  creditsFree: number | null;
  creditsPurchased: number | null;
  creditsDetail: string | null;
}

export interface MinimaxSigninPayload {
  checkedAt: string;
  /** the operator's own zone -- this is what decides when "today" rolls over. */
  timezoneId: string;
  rows: MinimaxSigninRow[];
  counts: { profiles: number; claimedToday: number; claimable: number; unreadable: number };
}

/** Read every account's daily check-in. The api caches it for minutes because a
 *  lapsed profile's token is rotated to read it, so the tab opens on the cache
 *  and only a manual refresh pays for a full re-read (?fresh=1). */
export async function fetchMinimaxSignin(fresh = false): Promise<MinimaxSigninPayload> {
  const url = apiUrl(`/api/minimax/signin${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<MinimaxSigninPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `minimax signin answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.rows) || typeof payload.timezoneId !== 'string') {
    throw new RequestError(
      'minimax signin returned an unusable payload',
      `GET ${url} answered ok but without rows[]/timezoneId: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as MinimaxSigninPayload;
}

export interface MinimaxSigninClaimPayload extends MinimaxActionPayload {
  /** true when MiniMax answered claim_result 2: the reward was already granted
   *  today, so nothing was added. */
  alreadyClaimed: boolean;
  dayNo: number | null;
  points: number | null;
  row: MinimaxSigninRow | null;
}

/** Claim one account's reward for today. A repeat claim is a safe no-op. */
export function claimMinimaxSignin(email: string, deviceId?: string): Promise<MinimaxSigninClaimPayload> {
  return postJson(
    '/api/minimax/signin-claim',
    deviceId ? { email, deviceId } : { email },
    180_000,
  ) as Promise<MinimaxSigninClaimPayload>;
}

// ---- adcode accounts -------------------------------------------------------

export interface AdcodeProfileRow {
  email: string;
  uid: string | null;
  uidFingerprint: string | null;
  displayName: string | null;
  providers: string[];
  /** who named the key: 'firebase' came from the provider's own lookup, 'profile'
   *  means the live credential matched this stored row. never a guess. */
  emailSource: string | null;
  state: string;
  isActive: boolean;
  isLive: boolean;
  grantDead: boolean;
  grantDeadReason: string | null;
  tokenFingerprint: string | null;
  savedAt: string | null;
  updatedAt: string | null;
  /** when this profile last became the active one. a row switched to today is
   *  tinted red. */
  switchedAt: string | null;
  chainCheckedAt: string | null;
  identityError: string | null;
  folder: string | null;
}

export interface AdcodePayload {
  checkedAt: string;
  app: { running: boolean; windows: number | null; processes: number | null };
  active: string | null;
  live: {
    signedIn: boolean;
    uid: string | null;
    uidFingerprint: string | null;
    email: string | null;
    displayName: string | null;
    providers: string[];
    emailSource: string | null;
    profile: string | null;
    /** a Firebase account with no Google/GitHub/email linked: it has no address
     *  to key a profile by, so the helper refuses to bank it. */
    anonymous: boolean;
    tokenFingerprint: string | null;
    identityFile: string | null;
    identityError: string | null;
    detail: string;
  };
  profiles: AdcodeProfileRow[];
  counts: { profiles: number; signedIn: boolean; appRunning: boolean; grantDead: number };
  helper: string;
  accountRoot: string | null;
  userData: string | null;
  identityFile: string | null;
  accountFiles: string[];
  rebankedProfile: string | null;
  rebankError: string | null;
}

export interface AdcodeActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  message: string;
  uid: string | null;
  tokenFingerprint: string | null;
  emailSource?: string | null;
  firebaseError?: string | null;
  appRunning?: boolean;
  appLaunched?: boolean;
  launchError?: string | null;
  liveUpdated?: boolean;
}

/** One POST to a state-changing adcode route. the api's refusals arrive as
 *  { error, fix }, which is exactly what RequestError carries -- the panel prints
 *  the helper's own sentence, never a generic "failed". */
async function postAdcode(path: string, email?: string | null): Promise<AdcodeActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: email ? JSON.stringify({ email }) : '{}',
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<AdcodeActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as AdcodeActionPayload;
}

/** The whole ADCode account picture, as the helper answered it. status-all
 *  may refresh an unnamed live sign-in through Firebase, so it gets a long budget. */
export async function fetchAdcodeStatus(fresh = false): Promise<AdcodePayload> {
  const url = apiUrl(`/api/adcode/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<AdcodePayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `adcode status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'adcode status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as AdcodePayload;
}

/** switch accounts: the helper closes ADCode, banks the outgoing account,
 *  installs the target's files and reopens the app. */
export function switchAdcodeAccount(email: string): Promise<AdcodeActionPayload> {
  return postAdcode('/api/adcode/use', email);
}

/** renew one stored profile's refresh chain through Firebase without switching. */
export function refreshAdcodeAccount(email: string): Promise<AdcodeActionPayload> {
  return postAdcode('/api/adcode/refresh', email);
}

/** bank the sign-in ADCode is holding right now. the helper takes the address
 *  from Firebase's lookup; ADCode stores no email of its own, and an anonymous
 *  account is refused with the link-first fix. */
export function harvestAdcodeAccount(): Promise<AdcodeActionPayload> {
  return postAdcode('/api/adcode/harvest');
}

/** start ADCode so the human can sign in inside it (there is no device-code flow). */
export function openAdcodeApp(): Promise<AdcodeActionPayload> {
  return postAdcode('/api/adcode/open');
}

// ---- adcode ai usage -------------------------------------------------------

/** one allowance window: the five-hour session or the week. `spent` is
 *  `used + held`, exactly what ADCode's own usage dialog shows. */
export interface AdcodeUsageWindow {
  limit: number;
  used: number;
  held: number;
  spent: number;
  remaining: number;
  percent: number;
  startedAt: string | null;
  resetsAt: string | null;
}

export interface AdcodeUsagePayload {
  profile: string;
  uid: string | null;
  available: boolean;
  /** the server is refusing this account right now. */
  blocked: boolean;
  /** no windows apply: the plan is uncapped. */
  unlimited: boolean;
  checkedAt: string;
  plan: { sessionHours: number | null; sessionCredits: number | null; weeklyCredits: number | null };
  session: AdcodeUsageWindow;
  weekly: AdcodeUsageWindow;
}

/** the AI allowance bars for one profile (default: the active one). the api
 *  caches this for a minute, and ?fresh=1 forces a re-read. */
export async function fetchAdcodeUsage(profile?: string, fresh = false): Promise<AdcodeUsagePayload> {
  const params = new URLSearchParams();
  if (profile) params.set('profile', profile);
  if (fresh) params.set('fresh', '1');
  const query = params.toString();
  const url = apiUrl(`/api/adcode/usage${query ? `?${query}` : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<AdcodeUsagePayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `adcode usage answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!payload.session || !payload.weekly || !payload.profile) {
    throw new RequestError(
      'adcode usage returned an unusable payload',
      `GET ${url} answered ok but without session/weekly/profile: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as AdcodeUsagePayload;
}

// ---- trae accounts ---------------------------------------------------------

export interface TraeProfileRow {
  email: string;
  uid: string | null;
  uidFingerprint: string | null;
  displayName: string | null;
  provider: string | null;
  avatarUrl: string | null;
  /** who named the key: 'auth' came from the auth service's own lookup, 'profile'
   *  means the live token matched this stored row. never a guess. */
  emailSource: string | null;
  state: string;
  isActive: boolean;
  isLive: boolean;
  /** a token the auth service refused outright: it cannot mint from itself and
   *  Trae rewrites the live file, so this profile only comes back by signing in
   *  again inside the IDE. */
  tokenDead: boolean;
  tokenDeadReason: string | null;
  tokenFingerprint: string | null;
  expiresAt: string | null;
  expired: boolean;
  savedAt: string | null;
  updatedAt: string | null;
  /** when this profile last became the active one. a row switched to today is
   *  tinted red. */
  switchedAt: string | null;
  refreshedAt: string | null;
  tokenCheckedAt: string | null;
  identityError: string | null;
  folder: string | null;
  tokenFile: string | null;
}

export interface TraePayload {
  checkedAt: string;
  app: { running: boolean; windows: number | null; processes: number | null };
  active: string | null;
  live: {
    signedIn: boolean;
    uid: string | null;
    uidFingerprint: string | null;
    email: string | null;
    displayName: string | null;
    provider: string | null;
    emailSource: string | null;
    profile: string | null;
    /** a live token the auth service cannot name: it has no address to key a
     *  profile by, so the helper refuses to bank it. */
    anonymous: boolean;
    tokenFingerprint: string | null;
    expiresAt: string | null;
    expired: boolean;
    tokenFile: string | null;
    identityError: string | null;
    detail: string;
  };
  profiles: TraeProfileRow[];
  counts: { profiles: number; signedIn: boolean; appRunning: boolean; expired: number; tokenDead: number };
  helper: string;
  accountRoot: string | null;
  authBase: string | null;
  tokenFile: string | null;
  accountFiles: string[];
  ideVersion: string | null;
  ideVersionError: string | null;
  rebankedProfile: string | null;
  rebankError: string | null;
}

export interface TraeActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  message: string;
  uid: string | null;
  tokenFingerprint: string | null;
  expiresAt?: string | null;
  emailSource?: string | null;
  authError?: string | null;
  appWasRunning?: boolean;
  appRunning?: boolean;
  appLaunched?: boolean;
  appPid?: number | null;
  launchError?: string | null;
  liveUpdated?: boolean;
}

/** One POST to a state-changing trae route. the api's refusals arrive as
 *  { error, fix }, which is exactly what RequestError carries -- the panel prints
 *  the helper's own sentence, never a generic "failed". */
async function postTrae(path: string, email?: string | null): Promise<TraeActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: email ? JSON.stringify({ email }) : '{}',
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<TraeActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as TraeActionPayload;
}

/** The whole Trae account picture, as the helper answered it. status-all
 *  may name an unbanked live token through the auth service, so it gets a long
 *  budget. */
export async function fetchTraeStatus(fresh = false): Promise<TraePayload> {
  const url = apiUrl(`/api/trae/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<TraePayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `trae status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'trae status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as TraePayload;
}

/** switch accounts: the helper closes Trae, renews the target token, installs it
 *  and reopens the IDE -- Trae reads that one file once per launch, so the
 *  restart is the switch. */
export function switchTraeAccount(email: string): Promise<TraeActionPayload> {
  return postTrae('/api/trae/use', email);
}

/** renew one stored profile's access token from itself, without switching. */
export function refreshTraeAccount(email: string): Promise<TraeActionPayload> {
  return postTrae('/api/trae/refresh', email);
}

/** bank the sign-in Trae is holding right now. the helper takes the address from
 *  the auth service; Trae stores no email of its own, and a token the service
 *  cannot name is refused with its own instruction. */
export function harvestTraeAccount(): Promise<TraeActionPayload> {
  return postTrae('/api/trae/harvest');
}

/** start Trae so the human can sign in inside it (there is no device-code flow). */
export function openTraeApp(): Promise<TraeActionPayload> {
  return postTrae('/api/trae/open');
}

// ---- antigravity accounts --------------------------------------------------

/** one shared limit, as it was recorded when the account was switched away. */
export interface AntigravityUsageLaneRow {
  id: string;
  displayName: string;
  window: string;
  percentLeft: number | null;
  resetTime: string | null;
}

/** one model, as it was recorded. */
export interface AntigravityUsageModelRow {
  id: string;
  displayName: string;
  lane: string;
  percentLeft: number | null;
  resetTime: string | null;
}

/** one entry of the trail: a reading taken at a switch. */
export interface AntigravityUsageHistoryRow {
  recordedAt: string;
  /** what that reading said: 'spent', 'untouched' or 'not-started'. */
  state: string;
  percentLeft: number | null;
  resetTime: string | null;
}

/** The quota reading the pool keeps for an account that is not live any more.
 *
 * The quota can only be read out of a RUNNING ide, so it is taken at the
 * moment the account is switched away from -- the last moment it can be read
 * without signing back in. what matters is the reset time: when the account
 * is usable again. */
export interface AntigravityRecordedUsage {
  recordedAt: string;
  account: string | null;
  plan: string | null;
  /** what the reading actually says:
   *  'spent'       the limit was drawn from -- the numbers below are real.
   *  'untouched'   the window is open, but nothing has been spent from it yet.
   *  'not-started' the ide reports no window at all for this account.
   *
   *  a reading taken BEFORE the account's first request is not a quota: the
   *  ide answers 100% and a refill date that moves with every read, so it is
   *  stored as the fact that it has not started, never as a number. */
  state: string;
  /** the helper's own sentence about that state. */
  note: string | null;
  /** where the reading came from: 'switch' (the account was being left) or
   *  'live' (the account is the one signed in right now). */
  kind: string;
  /** the lowest lane: the limit that runs out first is the binding one. */
  percentLeft: number | null;
  /** the soonest reset among the depleted lanes: when the account frees up. */
  resetTime: string | null;
  lanes: AntigravityUsageLaneRow[];
  models: AntigravityUsageModelRow[];
  history: AntigravityUsageHistoryRow[];
}

export interface AntigravityProfileRow {
  email: string;
  /** google's own account id (`sub`), read from the tokeninfo endpoint when the
   *  credential was banked. null until then. */
  sub: string | null;
  uidFingerprint: string | null;
  authMethod: string | null;
  /** 'credential' always here: the credential itself names its account, so the
   *  pool never has to guess an address. */
  emailSource: string | null;
  state: string;
  isActive: boolean;
  isLive: boolean;
  tokenFingerprint: string | null;
  expiresAt: string | null;
  expired: boolean;
  savedAt: string | null;
  updatedAt: string | null;
  /** when this profile last became the active one (switch/harvest). */
  switchedAt: string | null;
  refreshedAt: string | null;
  /** the scope id that travels with the credential. it is `u` + the first 16
   *  hex of sha256(google account uid), so it is per account. */
  scopeValue: string | null;
  scopes: string[];
  folder: string | null;
  /** the quota reading taken when this account was last switched away from.
   *  null until it has been used once. */
  usage: AntigravityRecordedUsage | null;
}

export interface AntigravityPayload {
  checkedAt: string;
  active: string | null;
  app: {
    running: boolean;
    processes: number | null;
    ideProcesses: number | null;
    installed: boolean;
    version: string | null;
    installPath: string | null;
  };
  live: {
    signedIn: boolean;
    email: string | null;
    sub: string | null;
    uidFingerprint: string | null;
    authMethod: string | null;
    emailSource: string | null;
    /** a sign-in whose credential names no account: it has no key to file a
     *  profile under, so the helper refuses to bank it. */
    anonymous: boolean;
    tokenFingerprint: string | null;
    expiresAt: string | null;
    expired: boolean;
    scopeValue: string | null;
    scopes: string[];
    /** the account name the IDE itself shows. */
    ideUsername: string | null;
    detail: string;
  };
  profiles: AntigravityProfileRow[];
  counts: { profiles: number; signedIn: boolean; appRunning: boolean; expired: number; anonymous: number };
  helper: string;
  accountRoot: string | null;
  /** the windows credential manager target the IDE's credential lives under. */
  credentialTarget: string | null;
  credentialScopeFile: string | null;
  appStorageFile: string | null;
  /** the profile whose stored credential was behind the app's own rotation and
   *  has just been re-banked by this read. null when nothing moved. */
  rebankedProfile: string | null;
  rebankError: string | null;
}

export interface AntigravityActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  message: string;
  email: string | null;
  sub: string | null;
  tokenFingerprint: string | null;
  expiresAt: string | null;
  renewed: boolean;
  refreshError: string | null;
  appWasRunning: boolean;
  appRunning: boolean;
  launchError: string | null;
  liveUpdated: boolean;
}

/** One POST to a state-changing antigravity route. the api's refusals arrive as
 * { error, fix }, which is exactly what RequestError carries -- the panel
 * prints the helper's own sentence, never a generic "failed". */
async function postAntigravity(path: string, email?: string | null): Promise<AntigravityActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: email ? JSON.stringify({ email }) : '{}',
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<AntigravityActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as AntigravityActionPayload;
}

/** The whole Antigravity account picture, as the helper answered it. */
export async function fetchAntigravityStatus(fresh = false): Promise<AntigravityPayload> {
  const url = apiUrl(`/api/antigravity/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<AntigravityPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `antigravity status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'antigravity status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as AntigravityPayload;
}

/** switch accounts: the helper closes Antigravity, renews the target token,
 *  installs it in the credential manager and reopens the IDE -- the language
 *  server reads that credential once per launch, so the restart is the switch. */
export function switchAntigravityAccount(email: string): Promise<AntigravityActionPayload> {
  return postAntigravity('/api/antigravity/use', email);
}

/** renew one stored profile's access token from itself, without switching. */
export function refreshAntigravityAccount(email: string): Promise<AntigravityActionPayload> {
  return postAntigravity('/api/antigravity/refresh', email);
}

/** bank the sign-in Antigravity is holding right now. the credential carries
 * its own account address, so the helper never has to guess one. */
export function harvestAntigravityAccount(): Promise<AntigravityActionPayload> {
  return postAntigravity('/api/antigravity/harvest');
}

/** start Antigravity so the human can sign in inside it (there is no
 *  device-code flow). */
export function openAntigravityApp(): Promise<AntigravityActionPayload> {
  return postAntigravity('/api/antigravity/open');
}

// ---- antigravity usage ----------------------------------------------------

/** the account the quota belongs to. */
export interface AntigravityUsageAccount {
  email: string | null;
  name: string | null;
  plan: string | null;
  tier: string | null;
  promptCredits: number | null;
  flowCredits: number | null;
}

/** one shared limit: the weekly window a whole group of models draws from. */
export interface AntigravityUsageBucket {
  bucketId: string;
  displayName: string;
  description: string;
  window: string;
  remainingFraction: number | null;
  percentLeft: number | null;
  resetTime: string | null;
}

/** a lane: the group of models that share one limit. */
export interface AntigravityUsageLane {
  id: string;
  displayName: string;
  description: string;
  buckets: AntigravityUsageBucket[];
}

/** one model, with the lane it draws from and what is left of that lane. */
export interface AntigravityUsageModel {
  id: string;
  model: string;
  displayName: string;
  provider: string;
  /** null when the server puts this model under no shared limit -- then the
   *  row has no percentage and no reset time either, and says so. */
  lane: string | null;
  window: string | null;
  remainingFraction: number | null;
  percentLeft: number | null;
  resetTime: string | null;
  note: string | null;
  /** true for the models the IDE offers in its own picker. */
  inPicker: boolean;
}

export interface AntigravityUsagePayload {
  checkedAt: string;
  account: AntigravityUsageAccount;
  /** what the reading says: 'spent' (the limit was drawn from), 'untouched'
   *  (the window is open, but nothing has been spent from it yet) or
   *  'not-started' (the ide reports no window at all).
   *
   *  before the account's first request the ide answers 100% and a refill
   *  date that moves with every read, so the card says THAT instead of
   *  showing a number to trust. */
  state: string;
  note: string | null;
  /** true when the reading was written into the account's own profile. */
  recorded: boolean;
  recordedFor: string | null;
  recordError: string | null;
  lanes: AntigravityUsageLane[];
  models: AntigravityUsageModel[];
  counts: { lanes: number; models: number; metered: number; unmetered: number; picker: number };
  source: string;
}

/** The quota the running Antigravity shows in its own Usage card: the shared
 * limits, and per model what is left of them and when they refill.
 *
 * It is read out of the RUNNING ide's language server, so with Antigravity
 * closed the api answers 502 with the reason -- which is a normal reading of
 * "the ide is not open", not a fault in the panel. */
export async function fetchAntigravityUsage(fresh = false): Promise<AntigravityUsagePayload> {
  const url = apiUrl(`/api/antigravity/usage${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<AntigravityUsagePayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `antigravity usage answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!payload.lanes || !payload.models) {
    throw new RequestError(
      'antigravity usage returned an unusable payload',
      `GET ${url} answered ok but without lanes[]/models[]: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as AntigravityUsagePayload;
}

// ---- freebuff accounts -----------------------------------------------------

/** the day's pool, as the server reports it. the pool reads in HOURS: one
 *  hour of a session costs 5 freebucks. */
export interface FreebuffAllowance {
  recordedAt: string;
  daily: {
    limit: number | null;
    spent: number | null;
    remaining: number | null;
    resetAt: string | null;
    resetTimeZone: string | null;
    streakBonus: number | null;
  };
  hoursLeft: number | null;
  hoursLimit: number | null;
  wallet: { balance: number | null; monthlyBonus: number | null };
  balance: number | null;
  accessTier: string | null;
  countryCode: string | null;
  countryVerified: boolean;
  subscriptionTier: string | null;
  referralStatus: string | null;
  message: string | null;
}

export interface FreebuffProfileRow {
  email: string;
  name: string | null;
  id: string | null;
  savedAt: string | null;
  updatedAt: string | null;
  switchedAt: string | null;
  /** where the sign-in was banked from: 'vault', 'state' or 'cli'. */
  source: string | null;
  tokenFingerprint: string | null;
  hasCredential: boolean;
  /** 'live' when the app is signed in as this account, 'stored' otherwise. */
  state: string;
  /** the last reading of this account's own allowance. null until it was
   *  read once. */
  usage: FreebuffAllowance | null;
}

export interface FreebuffPayload {
  checkedAt: string;
  app: {
    running: boolean;
    processes: number | null;
    installed: boolean;
    version: string | null;
    installPath: string | null;
    profilePath: string | null;
    cliPath: string | null;
    secureStore: string | null;
  };
  live: {
    signedIn: boolean;
    email: string | null;
    name: string | null;
    id: string | null;
    source: string | null;
    tokenFingerprint: string | null;
    detail: string;
  };
  profiles: FreebuffProfileRow[];
  counts: { profiles: number; signedIn: boolean; appRunning: boolean };
  helper: string;
  accountRoot: string | null;
  statePath: string | null;
  secureStore: string | null;
  cliPath: string | null;
}

export interface FreebuffActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  message: string;
  email: string | null;
  usage: FreebuffAllowance | null;
  usageError: string | null;
  liveUpdated: boolean;
  restarted: boolean;
}

/** One POST to a state-changing freebuff route. the api's refusals arrive as
 * { error, fix }, which is exactly what RequestError carries -- the panel
 * prints the helper's own sentence, never a generic "failed". */
async function postFreebuff(path: string, email?: string | null): Promise<FreebuffActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: email ? JSON.stringify({ email }) : '{}',
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<FreebuffActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as FreebuffActionPayload;
}

/** The whole Freebuff account picture, as the helper answered it. */
export async function fetchFreebuffStatus(fresh = false): Promise<FreebuffPayload> {
  const url = apiUrl(`/api/freebuff/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<FreebuffPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `freebuff status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'freebuff status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as FreebuffPayload;
}

/** switch accounts: the helper closes Freebuff, installs the target's sign-in
 *  in the secure store and in the cli's credentials, and reopens the app --
 *  the app reads that sign-in once per launch, so the restart is the switch. */
export function switchFreebuffAccount(email: string): Promise<FreebuffActionPayload> {
  return postFreebuff('/api/freebuff/use', email);
}

/** re-read one stored account's own allowance. the token travels with the
 *  account, so this works with the app closed. */
export function refreshFreebuffAccount(email: string): Promise<FreebuffActionPayload> {
  return postFreebuff('/api/freebuff/refresh', email);
}

/** bank the sign-in Freebuff is holding right now. the sign-in carries its
 *  own account address, so the helper never has to guess one. */
export function harvestFreebuffAccount(email?: string): Promise<FreebuffActionPayload> {
  return postFreebuff('/api/freebuff/harvest', email);
}

/** start Freebuff so the human can sign in inside it. */
export function openFreebuffApp(): Promise<FreebuffActionPayload> {
  return postFreebuff('/api/freebuff/open');
}

// ---- freebuff usage --------------------------------------------------------

export interface FreebuffUsagePayload {
  checkedAt: string;
  account: { email: string | null; name: string | null };
  usage: FreebuffAllowance | null;
  source: string;
}

/** the live allowance of the signed-in account: the day's pool in hours, the
 *  wallet, the tier. it is read with that account's own token, so it works
 *  with the app closed. */
export async function fetchFreebuffUsage(fresh = false): Promise<FreebuffUsagePayload> {
  const url = apiUrl(`/api/freebuff/usage${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<FreebuffUsagePayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `freebuff usage answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as FreebuffUsagePayload;
}

// ---- qoder accounts --------------------------------------------------------

/** the credit pool, as the ide wrote it. `unit` is 'credits' today; it is
 *  carried through rather than assumed. */
export interface QoderCredits {
  total: number | null;
  used: number | null;
  remaining: number | null;
  percentage: number | null;
  unit: string | null;
}

export interface QoderAccountRow {
  email: string;
  name: string | null;
  id: string | null;
  /** the plan tier: 'Free', 'Pro', ... */
  tier: string | null;
  userType: string | null;
  userTag: string | null;
  isPaidPlan: boolean;
  credits: QoderCredits;
  /** where the credits came from: the live quota api, or the ide's stored
   *  row (a snapshot that can be stale). */
  creditSource: string | null;
  creditError: string | null;
  totalUsagePercentage: number | null;
  isQuotaExceeded: boolean;
  quota: number | null;
  tokenFingerprint: string | null;
  expiresAt: string | null;
  recordedAt: string | null;
  savedAt: string | null;
  source: string | null;
}

export interface QoderProfileRow extends QoderAccountRow {
  /** 'live' when the ide is signed in as this account, 'stored' otherwise. */
  state: string;
}

export interface QoderPayload {
  checkedAt: string;
  app: {
    running: boolean;
    processes: number | null;
    exe: string | null;
  };
  live: {
    signedIn: boolean;
    email: string | null;
    name: string | null;
    id: string | null;
    userType: string | null;
    userTag: string | null;
    source: string | null;
    detail: string;
  };
  profiles: QoderProfileRow[];
  counts: { profiles: number; appRunning: boolean };
  helper: string;
  secureStore: string | null;
  localState: string | null;
  poolRoot: string | null;
  paths: {
    stateDb: string | null;
    localState: string | null;
    poolRoot: string | null;
    install: string | null;
    exe: string | null;
  };
}

export interface QoderActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  message: string;
  tier: string | null;
  remaining: number | null;
  /** true when the ide published a reading for the account it became. */
  refreshed: boolean;
}

/** One POST to a state-changing qoder route. the api's refusals arrive as
 * { error, fix }, which is exactly what RequestError carries -- the panel
 * prints the helper's own sentence, never a generic "failed". */
async function postQoder(path: string, email?: string | null): Promise<QoderActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(email ? { email } : {}),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<QoderActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as QoderActionPayload;
}

/** The whole Qoder account picture, as the helper answered it. */
export async function fetchQoderStatus(fresh = false): Promise<QoderPayload> {
  const url = apiUrl(`/api/qoder/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<QoderPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `qoder status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'qoder status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as QoderPayload;
}

/** switch accounts: the helper closes Qoder, writes the target's three secret
 *  rows into the state database and reopens the ide -- the ide reads its
 *  secrets at start-up, so the restart is the switch. */
export function switchQoderAccount(email: string): Promise<QoderActionPayload> {
  return postQoder('/api/qoder/use', email);
}

/** re-read the live account out of the secure store. a banked account that is
 *  not the live one cannot be read -- qoder's account api refuses the stored
 *  device token -- and the helper says so out loud. */
export function refreshQoderAccount(email: string): Promise<QoderActionPayload> {
  return postQoder('/api/qoder/refresh', email);
}

/** bank the sign-in Qoder is holding right now. the sign-in carries its own
 *  account address, so the helper never has to guess one. */
export function harvestQoderAccount(email?: string): Promise<QoderActionPayload> {
  return postQoder('/api/qoder/harvest', email);
}

/** start Qoder so the human can sign in inside it. */
export function openQoderApp(): Promise<QoderActionPayload> {
  return postQoder('/api/qoder/open');
}

// ---- qoder usage ------------------------------------------------------------

export interface QoderUsagePayload {
  checkedAt: string;
  account: { email: string | null; name: string | null; id: string | null };
  usage: QoderAccountRow | null;
  source: string;
}

/** the live credits of the signed-in account: the tier, what is left of the
 *  pool, and whether the quota is exhausted. it is the reading the ide itself
 *  wrote into its own store. */
export async function fetchQoderUsage(fresh = false): Promise<QoderUsagePayload> {
  const url = apiUrl(`/api/qoder/usage${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<QoderUsagePayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `qoder usage answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as QoderUsagePayload;
}

// ---- qoder daily credit ------------------------------------------------------

export interface QoderCreditPool {
  total: number | null;
  used: number | null;
  remaining: number | null;
  /** 0-100. */
  percentage: number | null;
  unit: string | null;
}

/** the account's LIVE credit balance, read from the quota api -- not the ide's
 *  stored row, which is a snapshot and goes stale. */
export interface QoderLiveCredits {
  plan: QoderCreditPool;
  addOn: QoderCreditPool;
  total: number | null;
  used: number | null;
  remaining: number | null;
  percentage: number | null;
  unit: string | null;
  totalUsagePercentage: number | null;
  isQuotaExceeded: boolean;
  source: string | null;
  readAt: string | null;
}

/** the daily gift's claim window: 10:00 to 10:00 the next day, UTC+8. */
export interface QoderDailyWindow {
  open: boolean;
  opensAt: string | null;
  closesAt: string | null;
  zone: string | null;
}

export interface QoderCheckinRow {
  email: string;
  /** 'claimable' | 'claimed' | 'none', or null when the row could not be read. */
  status: string | null;
  /** the credits the daily grant is worth, when the api says so. */
  benefit: number | null;
  claimStatus: string | null;
  campaignId: string | null;
  windowStart: string | null;
  windowEnd: string | null;
  campaigns: number | null;
  detail: string | null;
  error: string | null;
  /** the live credit balance. null when the quota api could not answer --
   *  `creditError` then says why. */
  credits: QoderLiveCredits | null;
  creditError: string | null;
  dailyWindow: QoderDailyWindow | null;
}

export interface QoderCheckinPayload {
  checkedAt: string;
  rows: QoderCheckinRow[];
  counts: {
    profiles: number;
    claimable: number;
    claimed: number;
    none: number;
    unreadable: number;
  };
}

export interface QoderCheckinClaimPayload {
  ok: boolean;
  action: string;
  profile: string | null;
  message: string;
  benefit: number | null;
  status: string | null;
  row: QoderCheckinRow | null;
}

/** the daily credit of every banked account: the campaigns api, asked with the
 *  device token the pool banks. it is the one Qoder number that CAN be read
 *  for an account that is not the live one. */
export async function fetchQoderCheckin(fresh = false): Promise<QoderCheckinPayload> {
  const url = apiUrl(`/api/qoder/checkin${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<QoderCheckinPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `the qoder check-in answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as QoderCheckinPayload;
}

/** claim one account's daily credits. */
export async function claimQoderCheckin(email: string): Promise<QoderCheckinClaimPayload> {
  const url = apiUrl('/api/qoder/claim');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<QoderCheckinClaimPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `the qoder claim answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as QoderCheckinClaimPayload;
}

// ---- workbuddy accounts -----------------------------------------------------

export interface WorkBuddyAccountRow {
  /** the pool key: the account address, or the uid when it has no address. */
  label: string;
  nickname: string | null;
  uid: string | null;
  uin: string | null;
  type: string | null;
  /** the edition: 'free', 'pro', ... */
  tier: string | null;
  isPro: boolean;
  isAdmin: boolean;
  tokenType: string | null;
  scope: string | null;
  domain: string | null;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
  lastRefreshTime: string | null;
  recordedAt: string | null;
  savedAt: string | null;
  source: string | null;
}

export interface WorkBuddyProfileRow extends WorkBuddyAccountRow {
  /** 'live' when the app is signed in as this account, 'stored' otherwise. */
  state: string;
}

export interface WorkBuddyPayload {
  checkedAt: string;
  app: {
    running: boolean;
    processes: number | null;
    exe: string | null;
  };
  live: {
    signedIn: boolean;
    label: string | null;
    nickname: string | null;
    uid: string | null;
    uin: string | null;
    type: string | null;
    tier: string | null;
    isPro: boolean;
    expiresAt: string | null;
    refreshExpiresAt: string | null;
    source: string | null;
    detail: string;
  };
  profiles: WorkBuddyProfileRow[];
  counts: { profiles: number; appRunning: boolean };
  helper: string;
  secureStore: string | null;
  localState: string | null;
  poolRoot: string | null;
  paths: {
    authFile: string | null;
    snapshot: string | null;
    endpoint: string | null;
    poolRoot: string | null;
    install: string | null;
    exe: string | null;
  };
}

export interface WorkBuddyActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  message: string;
  tier: string | null;
  /** true when the session file now holds the account that was asked for. */
  refreshed: boolean;
}

/** One POST to a state-changing workbuddy route. the api's refusals arrive as
 * { error, fix }, which is exactly what RequestError carries -- the panel
 *  prints the helper's own sentence, never a generic "failed". */
async function postWorkBuddy(path: string, label?: string | null): Promise<WorkBuddyActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(label ? { account: label } : {}),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<WorkBuddyActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as WorkBuddyActionPayload;
}

/** The whole WorkBuddy account picture, as the helper answered it. */
export async function fetchWorkBuddyStatus(fresh = false): Promise<WorkBuddyPayload> {
  const url = apiUrl(`/api/workbuddy/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<WorkBuddyPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `workbuddy status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'workbuddy status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as WorkBuddyPayload;
}

/** switch accounts: the helper writes the target's sealed session back into
 *  place, and the running app reconciles itself into that account. */
export function switchWorkBuddyAccount(label: string): Promise<WorkBuddyActionPayload> {
  return postWorkBuddy('/api/workbuddy/use', label);
}

/** re-read the live account out of the session file. a banked account that is
 *  not the live one cannot be read -- the allowance is read with the running
 *  app's own session -- and the helper says so out loud. */
export function refreshWorkBuddyAccount(label: string): Promise<WorkBuddyActionPayload> {
  return postWorkBuddy('/api/workbuddy/refresh', label);
}

/** bank the account WorkBuddy is signed in as right now. the session names its
 *  own account, so the helper never has to guess one. */
export function harvestWorkBuddyAccount(label?: string): Promise<WorkBuddyActionPayload> {
  return postWorkBuddy('/api/workbuddy/harvest', label);
}

/** start WorkBuddy so the human can sign in inside it. */
export function openWorkBuddyApp(): Promise<WorkBuddyActionPayload> {
  return postWorkBuddy('/api/workbuddy/open');
}

// ---- workbuddy usage --------------------------------------------------------

export interface WorkBuddyUsagePayload {
  checkedAt: string;
  account: {
    label: string | null;
    nickname: string | null;
    uid: string | null;
    uin: string | null;
    type: string | null;
    tier: string | null;
    isPro: boolean;
  };
  usage: {
    status: number | null;
    /** every field the api answered with, flattened. the exact shape belongs to
     *  the server, so nothing is guessed here. */
    fields: Record<string, unknown>;
    /** the allowance the api answered with, named: the plan, the limit, what
     *  is used and what is left. */
    allowance: {
      plan: string | null;
      limit: number | null;
      used: number | null;
      remaining: number | null;
      unit: string | null;
    } | null;
    data: unknown;
  } | null;
  source: string;
}

/** the live allowance of the signed-in account, read through the running app's
 *  own request pipe. the session token only exists inside the app, so the
 *  reading needs the app up. */
export async function fetchWorkBuddyUsage(fresh = false): Promise<WorkBuddyUsagePayload> {
  const url = apiUrl(`/api/workbuddy/usage${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<WorkBuddyUsagePayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `workbuddy usage answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as WorkBuddyUsagePayload;
}

// ---- patched vendor binaries ------------------------------------------------

/** `missing` and `uninstalled` are the pair that must never be confused: the
 *  first means the app is installed and its patched file is not, the second
 *  means the install itself is gone and no patch was lost. */
export type PatchVerdict = 'live' | 'reverted' | 'partial' | 'unconfigured' | 'missing' | 'unreadable' | 'uninstalled';

/** one sentinel: what the registry asked, what the live file answered. */
export interface PatchCheckRow {
  /** what kind of proof this is. */
  kind: 'marker' | 'absent' | 'fuse' | 'identity';
  /** the patch this sentinel proves. the row the reader sees is that patch. */
  patch: string;
  /** optional hint that tells two sentinels of the same patch apart. */
  note: string;
  /** the literal that was counted, the fuse name, or `identity:<OTHER_ENV>`. */
  needle: string;
  ok: boolean;
  expect: string;
  found: string;
}

/** the electron fuse wire as read out of the exe, so the row shows all eight
 *  states instead of asking the reader to trust one byte. */
export interface PatchFuseRow {
  states: string;
  names: readonly string[];
  offset: number;
  wireVersion: number;
  count: number;
}

export interface PatchSlotRow {
  key: string;
  label: string;
  env: string;
  file: string | null;
  size: number | null;
  modifiedAt: string | null;
  checks: readonly PatchCheckRow[];
  fuse: PatchFuseRow | null;
  error: string | null;
  /** true when the file's fingerprint had not moved, so no byte was re-read. */
  reused: boolean;
  verifiedAt: string | null;
}

/** ONE of our patches, with the files it lives in under it. */
export interface PatchGroupRow {
  name: string;
  verdict: PatchVerdict;
  slots: readonly PatchSlotRow[];
}

export interface PatchAppRow {
  id: string;
  label: string;
  what: string;
  /** the command that puts the patch back, or the reason it cannot be named. */
  reapply: string | null;
  verdict: PatchVerdict;
  detail: string;
  /** every patch we did to this app, one entry each. */
  patches: readonly PatchGroupRow[];
  /** the flat file list -- the scan counters speak in files, not in patches. */
  slots: readonly PatchSlotRow[];
}

export interface PatchDriftRow {
  at: string;
  app: string;
  kind: 'file-changed' | 'verdict-changed';
  detail: string;
}

export interface PatchPayload {
  checkedAt: string;
  apps: readonly PatchAppRow[];
  summary: { total: number; live: number; attention: number; uninstalled: number };
  history: readonly PatchDriftRow[];
  historyFile: string | null;
  historyError: string | null;
  /** the api's own degradation, named: no state dir means no persisted
   *  fingerprints, so an update landing while the api was stopped is invisible. */
  stateError: string | null;
  scanned: number;
  replayed: number;
}

/** the whole patch registry. the normal read is stat-only and answers in ms;
 *  `fresh` forces the byte re-scan, which really does read close to a gigabyte,
 *  so it gets its own timeout instead of the shared 15s. */
export async function fetchPatches(fresh = false): Promise<PatchPayload> {
  const path = `/api/patches${fresh ? '?fresh=1' : ''}`;
  const payload = (await getJson(path, fresh ? 180_000 : 15_000)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<PatchPayload>)
    | null;

  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'patch monitor returned an unusable payload',
      payload?.fix ?? `GET ${apiUrl(path)} answered: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  if (!Array.isArray(payload.apps) || !payload.summary) {
    throw new RequestError(
      'patch monitor returned an unusable payload',
      `GET ${apiUrl(path)} answered ok but without apps[]/summary: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as PatchPayload;
}

// ---- the agents.md sync ----------------------------------------------------

/**
 * `not-installed` and `missing` are the pair that must never be confused: the
 * first means the harness is not on this machine (nothing to watch, nothing
 * lost), the second means it IS here and its copy is gone or stale.
 */
export type SyncVerdict =
  | 'synced'
  | 'linked'
  | 'reported'
  | 'stale'
  | 'oversize'
  | 'missing'
  | 'pending'
  | 'link-broken'
  | 'reported-failed'
  | 'not-installed'
  | 'unverified';

export interface SyncTargetRow {
  id: string;
  label: string;
  kind: 'copy' | 'link' | 'sqlite' | 'remote';
  verdict: SyncVerdict;
  detail: string;
  path: string | null;
  size: number | null;
  modifiedAt: string | null;
  ceiling: number | null;
  fix: string | null;
  /** this target is written through a real browser tab, so retrying it opens one. */
  needsBrowser?: boolean;
}

export interface AgentsSyncPayload {
  checkedAt: string;
  device?: string;
  workstations?: string[];
  source:
    | { path: string; bytes: number; sha256: string; lines: number; modifiedAt: string }
    | { error: string };
  watcher: {
    running: boolean;
    pid: number | null;
    script: string;
    stateFile: string;
    lastRunAt: string | null;
    lastMode: string | null;
    stateError: string | null;
  };
  targets: readonly SyncTargetRow[];
  summary: { total: number; ok: number; attention: number; notInstalled: number; unverified: number; pending: number };
  syncCommand: string;
}

/** The sync state. every verdict here was re-derived from the files themselves,
 *  so the panel is right even when the watcher is dead. */
export async function fetchAgentsSync(): Promise<AgentsSyncPayload> {
  const path = '/api/agents-sync';
  const payload = (await getJson(path)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<AgentsSyncPayload>)
    | null;

  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'the agents.md sync returned an unusable payload',
      payload?.fix ?? `GET ${apiUrl(path)} answered: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  if (!Array.isArray(payload.targets) || !payload.summary || !payload.source) {
    throw new RequestError(
      'the agents.md sync returned an unusable payload',
      `GET ${apiUrl(path)} answered ok but without targets[]/summary/source: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as AgentsSyncPayload;
}

export interface AgentsMdContentPayload {
  ok: true;
  device: string;
  path: string;
  content: string;
  bytes: number;
  lines: number;
  sha256: string;
  modifiedAt: string;
}

export async function fetchAgentsMdContent(device?: string): Promise<AgentsMdContentPayload> {
  const path = device ? `/api/agents-sync/content?device=${encodeURIComponent(device)}` : '/api/agents-sync/content';
  const payload = (await getJson(path)) as ({ ok?: boolean; error?: string; fix?: string } & Partial<AgentsMdContentPayload>) | null;
  if (!payload || payload.ok !== true || typeof payload.content !== 'string') {
    throw new RequestError(
      payload?.error ?? 'could not read AGENTS.md content',
      payload?.fix ?? `GET ${apiUrl(path)} did not return content`,
    );
  }
  return payload as AgentsMdContentPayload;
}

export interface AgentsSyncSavePayload {
  ok: boolean;
  detail: string;
  output?: string;
  results?: Array<{ device: string; ok: boolean; detail: string; exitCode: number | null }>;
}

export async function saveAgentsMdAndSync(content: string, includeMuse = false): Promise<AgentsSyncSavePayload> {
  const url = apiUrl('/api/agents-sync/save');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ content, includeMuse }),
    });
  } catch (err) {
    throw new RequestError('could not reach the monitor api to save AGENTS.md', (err as Error).message);
  }
  const body = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<AgentsSyncSavePayload>)
    | null;
  if (!response.ok || !body) {
    throw new RequestError(
      body?.error ?? `monitor api answered HTTP ${response.status}`,
      body?.fix ?? `POST ${url} failed`,
    );
  }
  return {
    ok: body.ok === true,
    detail: body.detail ?? (body.ok ? 'saved & synced' : 'sync failed'),
    output: body.output,
    results: body.results,
  };
}

export interface SkillEntry {
  name: string;
  description: string;
  bytes: number;
  hasFrontmatter: boolean;
  modifiedAt: string;
}

export interface ToolSkillSupport {
  id: string;
  label: string;
  path: string;
  verdict: 'linked' | 'native' | 'link-broken' | 'not-installed';
  detail: string;
}

export interface SkillsOverviewPayload {
  ok: true;
  device: string;
  workstations: string[];
  skillsRoot: string;
  skills: SkillEntry[];
  toolLinks: ToolSkillSupport[];
}

export async function fetchSkillsOverview(device?: string): Promise<SkillsOverviewPayload> {
  const path = device ? `/api/agents-sync/skills?device=${encodeURIComponent(device)}` : '/api/agents-sync/skills';
  const payload = (await getJson(path)) as ({ ok?: boolean; error?: string; fix?: string } & Partial<SkillsOverviewPayload>) | null;
  if (!payload || payload.ok !== true || !Array.isArray(payload.skills)) {
    throw new RequestError(
      payload?.error ?? 'could not read skills overview',
      payload?.fix ?? `GET ${apiUrl(path)} did not return skills[]`,
    );
  }
  return payload as SkillsOverviewPayload;
}

export async function fetchSkillContent(name: string, device?: string): Promise<{ ok: true; name: string; path: string; content: string; bytes: number }> {
  const q = device ? `?device=${encodeURIComponent(device)}` : '';
  const path = `/api/agents-sync/skills/${encodeURIComponent(name)}${q}`;
  const payload = (await getJson(path)) as ({ ok?: boolean; error?: string; fix?: string; name?: string; path?: string; content?: string; bytes?: number }) | null;
  if (!payload || payload.ok !== true || typeof payload.content !== 'string') {
    throw new RequestError(payload?.error ?? `could not read skill '${name}'`, payload?.fix ?? `GET ${apiUrl(path)} failed`);
  }
  return payload as { ok: true; name: string; path: string; content: string; bytes: number };
}

export async function saveSkillAndSync(name: string, content: string): Promise<AgentsSyncSavePayload> {
  const url = apiUrl('/api/agents-sync/skills/save');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ name, content }),
    });
  } catch (err) {
    throw new RequestError('could not reach the monitor api to save skill', (err as Error).message);
  }
  const body = (await response.json().catch(() => null)) as ({ error?: string; fix?: string } & Partial<AgentsSyncSavePayload>) | null;
  if (!response.ok || !body) {
    throw new RequestError(body?.error ?? `monitor api answered HTTP ${response.status}`, body?.fix ?? `POST ${url} failed`);
  }
  return { ok: body.ok === true, detail: body.detail ?? 'saved & synced', output: body.output, results: body.results };
}

export async function installSkillFromSource(source: string): Promise<AgentsSyncSavePayload> {
  const url = apiUrl('/api/agents-sync/skills/install');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ source }),
    });
  } catch (err) {
    throw new RequestError('could not reach the monitor api to install skill', (err as Error).message);
  }
  const body = (await response.json().catch(() => null)) as ({ error?: string; fix?: string } & Partial<AgentsSyncSavePayload>) | null;
  if (!response.ok || !body) {
    throw new RequestError(body?.error ?? `monitor api answered HTTP ${response.status}`, body?.fix ?? `POST ${url} failed`);
  }
  return { ok: body.ok === true, detail: body.detail ?? 'installed & synced', output: body.output, results: body.results };
}

export interface AgentsSyncRunPayload {
  ok: boolean;
  exitCode: number | null;
  output: string;
  detail: string;
  /** whether this run drove a real browser tab (the Muse target). */
  includeMuse?: boolean;
}

/** Run the watcher once, right now. it drives the real script, so the button
 *  says what it runs and what it leaves out (the Muse target needs a browser
 *  tab and must never open one behind the user's back -- so `includeMuse` is
 *  only ever true after the user confirmed it in the panel). */
export async function runAgentsSync(includeMuse = false): Promise<AgentsSyncRunPayload> {
  const url = apiUrl('/api/agents-sync/run');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ includeMuse }),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<AgentsSyncRunPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.detail !== 'string') {
    throw new RequestError(
      payload?.error ?? `the sync run answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as AgentsSyncRunPayload;
}

// ---- github projects --------------------------------------------------------

export interface GithubCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  /** a failure the project healed from -- worth seeing, not a fault. */
  warning?: boolean;
}

export interface GithubProjectPayload {
  checkedAt: string;
  project: { id: string; label: string; repo: string | null };
  service: {
    url: string;
    reachable: boolean;
    status: string | null;
    platforms: Record<string, boolean>;
    detail: string;
    ms: number;
  } | null;
  watch: {
    updatedAt: string | null;
    exitCode: number | null;
    outboxFailures: number | null;
    detail: string | null;
    stateError: string | null;
  } | null;
  checks: GithubCheck[];
  up: boolean;
}

/**
 * One github project's status: the live probe of its own health endpoint plus
 * its watchdog's report. the project is named by the url, so the next one
 * joins without a code change.
 */
export async function fetchGithubProject(project: string): Promise<GithubProjectPayload> {
  const path = `/api/github/${encodeURIComponent(project)}`;
  const payload = (await getJson(path)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<GithubProjectPayload>)
    | null;

  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'the github project returned an unusable payload',
      payload?.fix ?? `GET ${apiUrl(path)} answered: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  if (!Array.isArray(payload.checks) || !payload.project) {
    throw new RequestError(
      'the github project returned an unusable payload',
      `GET ${apiUrl(path)} answered ok but without checks[]/project`,
    );
  }
  return payload as GithubProjectPayload;
}

export interface SupabaseProjectRow {
  account: string;
  project: string;
  ref: string;
  org: string;
  status: string;
  projectState?: string;
  diskMb: number;
  diskGb: number;
  apiReqs: number;
  quotaMb: number;
  pct: number;
}

export interface SupabaseUsagePayload {
  ok: boolean;
  vaultLocked?: boolean;
  notice?: string;
  projects: SupabaseProjectRow[];
  totalAccounts: number;
  totalProjects: number;
  activeProjects: number;
  pausedProjects: number;
  totalDiskMb: number;
  totalQuotaMb: number;
  checkedAt: string;
}

export interface NeonOrgRow {
  account: string;
  project: string;
  projectId: string;
  orgId: string;
  plan: string;
  cuHoursUsed: number;
  cuHoursLeft: number;
  pct: number;
  activeHours: number;
  storageMb: number;
  projectsCount: number;
  quotaReset: string;
  periodStart: string;
  status: string;
}

export interface NeonUsagePayload {
  ok: boolean;
  vaultLocked: boolean;
  orgs: NeonOrgRow[];
  totalAccounts: number;
  totalOrgs: number;
  totalProjects: number;
  totalCuHoursUsed: number;
  totalCuHoursLeft: number;
  checkedAt: string;
  notice?: string;
}

export async function fetchSupabaseUsage(fresh = false): Promise<SupabaseUsagePayload> {
  const path = `/api/supabase/usage${fresh ? '?fresh=1' : ''}`;
  const payload = (await getJson(path, 90_000)) as (Partial<SupabaseUsagePayload> & { error?: string; fix?: string }) | null;
  if (!payload || payload.ok !== true || !Array.isArray(payload.projects)) {
    throw new RequestError(
      payload?.error ?? 'failed to load Supabase usage',
      payload?.fix ?? `GET ${apiUrl(path)} returned unexpected shape`,
    );
  }
  return payload as SupabaseUsagePayload;
}

export async function fetchNeonUsage(fresh = false): Promise<NeonUsagePayload> {
  const path = `/api/neon/usage${fresh ? '?fresh=1' : ''}`;
  const payload = (await getJson(path, 90_000)) as (Partial<NeonUsagePayload> & { error?: string; fix?: string }) | null;
  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'failed to load Neon usage',
      payload?.fix ?? `GET ${apiUrl(path)} returned unexpected shape`,
    );
  }
  return payload as NeonUsagePayload;
}

export interface VercelAccountRow {
  account: string;
  team: string;
  teamId: string;
  plan: string;
  status: string;
  projects: number;
  prodDeploy30d: number;
  blockedProjects: number;
  softBlock: string;
  teams: number;
}

export interface VercelProjectRow {
  account: string;
  team: string;
  project: string;
  projectId: string;
  plan: string;
  readyState: string;
  type: string;
  lastProdDeploy: string;
  runtime: string;
  repo: string;
  domains: string;
}

export interface VercelBlockedRow {
  account: string;
  team: string;
  project: string;
  blockCode: string;
  reason: string;
  commitAuthor: string;
  commitMsg: string;
  blockedAt: string;
  deployUid: string;
}

export interface VercelUsagePayload {
  ok: boolean;
  vaultLocked: boolean;
  accounts: VercelAccountRow[];
  projects: VercelProjectRow[];
  blocked: VercelBlockedRow[];
  totalAccounts: number;
  totalProjects: number;
  blockedProjects: number;
  totalDeploys30d: number;
  checkedAt: string;
  notice?: string;
}

export interface RenderServiceRow {
  account: string;
  ownerName: string;
  service: string;
  serviceId: string;
  type: string;
  status: string;
  repo: string;
  branch: string;
  region: string;
  plan: string;
  lastDeploy: string;
}

export interface RenderUsagePayload {
  ok: boolean;
  vaultLocked: boolean;
  services: RenderServiceRow[];
  totalAccounts: number;
  totalServices: number;
  liveServices: number;
  suspendedServices: number;
  checkedAt: string;
  notice?: string;
}

export async function fetchVercelUsage(fresh = false): Promise<VercelUsagePayload> {
  const path = `/api/vercel/usage${fresh ? '?fresh=1' : ''}`;
  const payload = (await getJson(path, 90_000)) as (Partial<VercelUsagePayload> & { error?: string; fix?: string }) | null;
  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'failed to load Vercel usage',
      payload?.fix ?? `GET ${apiUrl(path)} returned unexpected shape`,
    );
  }
  return payload as VercelUsagePayload;
}

export async function fetchRenderUsage(fresh = false): Promise<RenderUsagePayload> {
  const path = `/api/render/usage${fresh ? '?fresh=1' : ''}`;
  const payload = (await getJson(path, 90_000)) as (Partial<RenderUsagePayload> & { error?: string; fix?: string }) | null;
  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'failed to load Render usage',
      payload?.fix ?? `GET ${apiUrl(path)} returned unexpected shape`,
    );
  }
  return payload as RenderUsagePayload;
}


// ---- chatgpt accounts ------------------------------------------------------

/** one rate-limit window, as the server reports it. */
export interface ChatgptWindow {
  name: string;
  usedPercent: number | null;
  resetsAt: string | null;
  resetAfterSeconds: number | null;
  windowSeconds: number | null;
  windowMinutes: number | null;
  windowDays: number | null;
}

/** an account's allowance, as the server reports it. */
export interface ChatgptAllowance {
  readAt: string;
  planType: string | null;
  /** true when the server says the limit is reached right now. */
  limited: boolean | null;
  windows: ChatgptWindow[];
  windowCount: number;
  credits: { hasCredits: boolean; unlimited: boolean; balance: number | null } | null;
  /** a sentence when the payload carried no window we could read. */
  raw: string | null;
}

export interface ChatgptProfileRow {
  email: string;
  name: string | null;
  accountId: string | null;
  userId: string | null;
  planType: string | null;
  authProvider: string | null;
  emailSource: string | null;
  source: string | null;
  savedAt: string | null;
  updatedAt: string | null;
  switchedAt: string | null;
  tokenExpiresAt: string | null;
  tokenFingerprint: string | null;
  hasCredential: boolean;
  /** the server refused this account's grant; it needs a new sign-in. */
  grantDead: boolean;
  grantDeadReason: string | null;
  metadataError: string | null;
  /** 'live' when the app holds this account, 'stored' otherwise. */
  state: string;
  /** the last reading of this account's own allowance. */
  usage: ChatgptAllowance | null;
}

export interface ChatgptPayload {
  checkedAt: string;
  app: {
    running: boolean;
    processIds: number[];
    installed: boolean;
    version: string | null;
    installPath: string | null;
    aumid: string | null;
  };
  live: {
    signedIn: boolean;
    kind: string | null;
    email: string | null;
    name: string | null;
    accountId: string | null;
    planType: string | null;
    authProvider: string | null;
    tokenExpiresAt: string | null;
    tokenFingerprint: string | null;
    identityError: string | null;
    detail: string;
  };
  profiles: ChatgptProfileRow[];
  counts: { profiles: number; signedIn: boolean; appRunning: boolean };
  helper: string;
  accountRoot: string | null;
  authPath: string | null;
  /** the account the live sign-in was re-banked into on this read. */
  rebankedProfile: string | null;
  rebankError: string | null;
}

export interface ChatgptActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  message: string;
  email: string | null;
  usage: ChatgptAllowance | null;
  usageError: string | null;
  liveUpdated: boolean;
  restarted: boolean;
  appPickedUp: boolean;
  liveMatchesInstall: boolean | null;
  outgoingEmail: string | null;
  outgoingBankError: string | null;
}

/** One POST to a state-changing chatgpt route. the api's refusals arrive as
 * { error, fix }, which is exactly what RequestError carries -- the panel
 * prints the helper's own sentence, never a generic "failed". */
async function postChatgpt(path: string, email?: string | null): Promise<ChatgptActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: email ? JSON.stringify({ email }) : '{}',
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<ChatgptActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as ChatgptActionPayload;
}

/** The whole ChatGPT account picture, as the helper answered it. */
export async function fetchChatgptStatus(fresh = false): Promise<ChatgptPayload> {
  const url = apiUrl(`/api/chatgpt/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<ChatgptPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `chatgpt status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'chatgpt status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as ChatgptPayload;
}

/** switch accounts: the helper closes the ChatGPT app, installs the target's
 *  auth.json and reopens it -- the app reads that file at launch, so the
 *  restart is the switch. */
export function switchChatgptAccount(email: string): Promise<ChatgptActionPayload> {
  return postChatgpt('/api/chatgpt/use', email);
}

/** re-read one stored account's own allowance. the token travels with the
 *  account, so this works with the app closed. */
export function refreshChatgptAccount(email: string): Promise<ChatgptActionPayload> {
  return postChatgpt('/api/chatgpt/refresh', email);
}

/** bank the sign-in the ChatGPT app is holding right now. the id_token carries
 *  its own account address, so the helper never has to guess one. */
export function harvestChatgptAccount(email?: string): Promise<ChatgptActionPayload> {
  return postChatgpt('/api/chatgpt/harvest', email);
}

/** move a stored account aside. the helper keeps it under forgotten\, so a
 *  wrong press is recoverable. */
export function forgetChatgptAccount(email: string): Promise<ChatgptActionPayload> {
  return postChatgpt('/api/chatgpt/forget', email);
}

// ---- muse accounts -----------------------------------------------------------

/** one captured Muse session, as the metadata index describes it. */
export interface MuseProfileRow {
  /** the name the snapshot was captured under (an account address in practice). */
  name: string;
  email: string;
  /** the account identity the platform answered with. */
  viewerId: string | null;
  capturedAt: string | null;
  /** 'capture' (taken from a live session) or 'import:<file>'. */
  source: string | null;
  /** the cookie NAMES the snapshot carries -- never the values. */
  cookies: string[];
  /** 'live' when this profile is the one in the browser right now. */
  state: string;
}

export interface MusePayload {
  checkedAt: string;
  live: {
    signedIn: boolean;
    viewerId: string | null;
    profile: string | null;
    at: string | null;
  };
  profiles: MuseProfileRow[];
  counts: { profiles: number; signedIn: boolean; parallel: number; tabs: number };
  /** windows running a second account in its own browser context. */
  parallel: { profile: string; viewerId: string | null; targetId: string }[];
  /** accounts running as their own tab, held by the tab warden. */
  tabs: {
    profile: string;
    viewerId: string | null;
    expected: string | null;
    alive: boolean;
    targetId: string;
    error: string | null;
  }[];
  helper: string;
  store: string;
  /** a blank login tab waiting for the operator to sign an account in. */
  blankLogin: {
    pending: boolean;
    targetId: string | null;
    openedAt: string | null;
  } | null;
  /** where the api read this from: the store's own files, or the helper process. */
  via: string;
}

export interface MuseActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  viewerId: string | null;
  message: string;
  expectedViewerId: string | null;
  live: {
    signedIn: boolean;
    viewerId: string | null;
    profile: string | null;
    at: string | null;
  } | null;
  /** was the operator's Instagram/Facebook session seeded into that tab? */
  providerSeeded: boolean | null;
}

/** One POST to a state-changing muse route. the api's refusals arrive as
 * { error, fix }, which is exactly what RequestError carries -- the panel
 * prints the helper's own sentence, never a generic "failed". */
async function postMuse(
  path: string,
  email?: string | null,
  extra?: Record<string, unknown>,
): Promise<MuseActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ ...(email ? { email } : {}), ...(extra ?? {}) }),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<MuseActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as MuseActionPayload;
}

/** The whole Muse pool, as the helper answered it. */
export async function fetchMuseStatus(fresh = false): Promise<MusePayload> {
  const url = apiUrl(`/api/muse/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<MusePayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `muse status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'muse status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as MusePayload;
}

/** become that account: the helper replays the stored cookies into the real
 *  browser tab over CDP, reloads and verifies the identity changed. */
export function switchMuseAccount(email: string): Promise<MuseActionPayload> {
  return postMuse('/api/muse/use', email);
}

/** snapshot the account that is logged in right now, so it can be switched back
 *  to later. it needs the real browser, so it is a button, never part of the
 *  poll. */
export function captureMuseAccount(email: string): Promise<MuseActionPayload> {
  return postMuse('/api/muse/capture', email);
}

/** drop a stored snapshot. this one deletes the file. */
export function forgetMuseAccount(email: string): Promise<MuseActionPayload> {
  return postMuse('/api/muse/forget', email);
}

/** open that account as its own TAB in the operator's window. the tab warden holds
 *  a per-tab cookie rewrite for it, so the tab's requests belong to that account
 *  while the profile's shared jar stays untouched. */
export function openMuseTab(email: string): Promise<MuseActionPayload> {
  return postMuse('/api/muse/tab', email);
}

/** close that account's tab and release the rewrite. */
export function closeMuseTab(email: string): Promise<MuseActionPayload> {
  return postMuse('/api/muse/untab', email);
}

/** open a BLANK Muse login tab to sign an account in by hand. it gets its own
 * browser context, so the login screen always shows; the next capture lifts that
 * session out of it. */
export function openMuseBlankLogin(): Promise<MuseActionPayload> {
  return postMuse('/api/muse/blank');
}

/** rename a stored Muse account.
 *
 * a label is operator-chosen, so it can be wrong - the address the app renders is
 * the truth. the rename touches the label only: the session, its cookies and its
 * viewer id stay exactly the same. */
export function relabelMuseAccount(email: string, newName: string): Promise<MuseActionPayload> {
  return postMuse('/api/muse/relabel', email, { newName });
}

// ---- facebook accounts -----------------------------------------------------

/** one captured facebook session, as the metadata index describes it. */
export interface FacebookProfileRow {
  /** the name the snapshot was captured under (a display name in practice). */
  name: string;
  /** the account identity: the c_user cookie the session carries. */
  cUser: string | null;
  capturedAt: string | null;
  /** 'capture' (taken from a live session). */
  source: string | null;
  /** the cookie NAMES the snapshot carries -- never the values. */
  cookies: string[];
  /** 'live' when this profile is the one in the browser right now. */
  state: string;
}

/** one account running as its own TAB inside the operator's window. the tab
 * warden rewrites that tab's cookies per request, so the tab stays that
 * account even after a reload. */
export interface FacebookTabRow {
  profile: string;
  cUser: string | null;
  expected: string | null;
  alive: boolean;
  targetId: string;
  error: string | null;
}

export interface FacebookPayload {
  checkedAt: string;
  live: {
    signedIn: boolean;
    cUser: string | null;
    profile: string | null;
    at: string | null;
  };
  profiles: FacebookProfileRow[];
  counts: { profiles: number; signedIn: boolean; parallel: number; tabs: number };
  /** accounts running in their own WINDOW, each in its own browser context. */
  parallel: { profile: string; cUser: string | null; targetId: string }[];
  /** accounts running as their own TAB in the main window (the warden's tabs). */
  tabs: FacebookTabRow[];
  helper: string;
  store: string;
  /** a blank login tab waiting for the operator to sign an account in. */
  blankLogin: {
    pending: boolean;
    targetId: string | null;
    openedAt: string | null;
  } | null;
  /** where the api read this from: the store's own files, or the helper process. */
  via: string;
}

export interface FacebookActionPayload {
  ok: boolean;
  action: string | null;
  profile: string | null;
  cUser: string | null;
  message: string;
  expectedCUser: string | null;
  live: {
    signedIn: boolean;
    cUser: string | null;
    profile: string | null;
    at: string | null;
  } | null;
}

/** One POST to a state-changing facebook route. the api's refusals arrive as
 * { error, fix }, which is exactly what RequestError carries -- the panel
 * prints the helper's own sentence, never a generic "failed". */
async function postFacebook(
  path: string,
  email?: string | null,
  extra?: Record<string, unknown>,
): Promise<FacebookActionPayload> {
  const url = apiUrl(path);
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ ...(email ? { email } : {}), ...(extra ?? {}) }),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<FacebookActionPayload>)
    | null;
  if (!response.ok || !payload || typeof payload.message !== 'string') {
    throw new RequestError(
      payload?.error ?? `${path} answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as FacebookActionPayload;
}

/** The whole facebook pool, as the helper answered it. */
export async function fetchFacebookStatus(fresh = false): Promise<FacebookPayload> {
  const url = apiUrl(`/api/facebook/status${fresh ? '?fresh=1' : ''}`);
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `GET ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<FacebookPayload>)
    | null;
  if (!response.ok || !payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? `facebook status answered HTTP ${response.status}`,
      payload?.fix ?? `GET ${url} returned ${response.status} with no reason body.`,
    );
  }
  if (!Array.isArray(payload.profiles) || !payload.live || !payload.counts) {
    throw new RequestError(
      'facebook status returned an unusable payload',
      `GET ${url} answered ok but without profiles[]/live/counts: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as FacebookPayload;
}

/** become that account: the helper replays the stored cookies into the real
 *  browser tab over CDP, reloads and verifies the loaded page proves it is
 *  that account. */
export function switchFacebookAccount(email: string): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/use', email);
}

/** snapshot the account that is logged in right now, so it can be switched back
 *  to later. it needs the real browser, so it is a button, never part of the
 *  poll. */
export function captureFacebookAccount(email: string): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/capture', email);
}

/** drop a stored snapshot. this one moves the file aside. */
export function forgetFacebookAccount(email: string): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/forget', email);
}

/** run that account in its OWN TAB in the main window, at the same time as the
 *  main one. the tab warden rewrites that tab's cookies per request, so the
 *  tab IS that account while the main tab keeps the shared jar. */
export function openFacebookTab(email: string): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/tab', email);
}

/** close that account's own tab and release its cookie rewrite. the snapshot
 *  stays stored, so the account can be opened again with one click. */
export function closeFacebookTab(email: string): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/untab', email);
}

/** run that account in its OWN WINDOW, at the same time as the main one. the
 *  window lives in a fresh browser context with its own cookie jar, so the
 *  main facebook tab is never touched and the accounts keep running side by
 *  side. */
export function openFacebookWindow(email: string): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/open', email);
}

/** close that account's own window and dispose its browser context. the snapshot
 *  stays stored, so the account can be opened again with one click. */
export function closeFacebookWindow(email: string): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/close', email);
}

/** open a BLANK facebook login tab to sign an account in by hand. it gets its own
 * browser context, so the login screen always shows; the next capture lifts that
 * session out of it. */
export function openFacebookBlankLogin(): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/blank');
}

/** rename a stored facebook account.
 *
 * a label is operator-chosen, so it can be wrong - the name facebook renders is
 * the truth. the rename touches the label only: the session, its cookies and its
 * c_user stay exactly the same. */
export function relabelFacebookAccount(email: string, newName: string): Promise<FacebookActionPayload> {
  return postFacebook('/api/facebook/relabel', email, { newName });
}

// ---- free-pi sessions -------------------------------------------------------

/** one session, exactly as it sits on this machine. everything here is derived
 *  from the jsonl log itself, so it cannot disagree with what resume will open. */
export interface SessionRow {
  id: string;
  /** the name from the last session_info event; null when never set */
  name: string | null;
  cwd: string;
  harness: 'free-pi' | 'pi';
  model: string | null;
  title: string | null;
  lastUsed: string;
  createdAt: string | null;
  sizeBytes: number;
  events: number;
  /** only present when the log could not be fully read/parsed */
  error?: string;
}

export interface SessionsPayload {
  scanRoot: string;
  harnesses: string[];
  total: number;
  sessions: SessionRow[];
  cli: string;
  checkedAt: string;
}

export async function fetchSessions(): Promise<SessionsPayload> {
  const path = '/api/sessions';
  const payload = (await getJson(path, 20_000)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<SessionsPayload>)
    | null;

  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'the session scan returned an unusable payload',
      payload?.fix ?? `GET ${apiUrl(path)} answered: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  if (!Array.isArray(payload.sessions)) {
    throw new RequestError(
      'the session scan returned no sessions[] array',
      `GET ${apiUrl(path)} answered ok but without sessions[]: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as SessionsPayload;
}

export interface DeviceRow {
  id: string;
  name: string;
  hostname: string | null;
  tailscaleIp: string | null;
  sshUser: string | null;
  /** ssh command to run from any tailnet device, null until the device
   *  has joined the tailnet (no ip yet). */
  sshCommand: string | null;
  /** live status from the service's own tailscaled (or the tailscale
   *  api when the daemon is down). null = neither can see the tailnet,
   *  so the state is honestly unknown, never guessed. */
  online: boolean | null;
  lastSeen: string | null;
  avatarUrl?: string | null;
}

export async function uploadDeviceAvatarApi(
  id: string,
  mimeType: string,
  dataB64: string,
): Promise<{ ok: true; avatarUrl: string }> {
  return postJson(`/api/devices/${encodeURIComponent(id)}/avatar`, { mimeType, dataB64 });
}

export async function deleteDeviceAvatarApi(id: string): Promise<{ ok: true }> {
  const tok = getSessionToken();
  const r = await fetch(apiUrl(`/api/devices/${encodeURIComponent(id)}/avatar`), {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: tok ? { Authorization: `Bearer ${tok}` } : undefined,
  });
  if (!r.ok) {
    const b = (await r.json().catch(() => null)) as { error?: string } | null;
    throw new RequestError(b?.error ?? `HTTP ${r.status}`, 'Retry removing device image.');
  }
  return (await r.json()) as { ok: true };
}

export interface DevicesPayload {
  tailnet: string;
  /** the service's own tailscaled: is the service on the tailnet. */
  tailnetUp: boolean;
  tailnetDetail: string;
  tailnetSelfIp: string | null;
  /** true when the api could ask tailscale for live status. */
  live: boolean;
  liveNote: string;
  devices: DeviceRow[];
  /** the connect flow: what to run / what to join on a new device. */
  connect: { title: string; body: string }[];
  checkedAt: string;
}

export async function fetchDevices(): Promise<DevicesPayload> {
  const path = '/api/devices';
  const payload = (await getJson(path, 20_000)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<DevicesPayload>)
    | null;

  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'the devices list returned an unusable payload',
      payload?.fix ?? `GET ${apiUrl(path)} answered: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  if (!Array.isArray(payload.devices)) {
    throw new RequestError(
      'the devices list returned no devices[] array',
      `GET ${apiUrl(path)} answered ok but without devices[]: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as DevicesPayload;
}

export interface DeviceActionPayload {
  ok: boolean;
  hostname?: string;
  message?: string;
  capabilities?: string[];
  checkedAt?: string;
}

/** one ssh round-trip to the device: does it answer, and as which
 *  host. the service sshes over the tailnet itself (tailscaled in
 *  userspace mode), so this proves the whole path end to end. */
export function testDeviceSsh(id: string): Promise<DeviceActionPayload> {
  return postJson<DeviceActionPayload>(`/api/devices/${encodeURIComponent(id)}/test-ssh`, {}, 30_000);
}

/** probe what the device can do for minimax work (live dir, pool dir,
 *  helper, app running). the tags come back in the response and are
 *  never stored -- the next probe re-checks live. */
export function probeDeviceCapabilities(id: string): Promise<DeviceActionPayload> {
  return postJson<DeviceActionPayload>(`/api/devices/${encodeURIComponent(id)}/capabilities`, {}, 30_000);
}

/** which account is live right now, from the db and the laptop's own
 *  current.json -- the two must agree, and when they do not the
 *  detail says so instead of picking one. */
export interface MinimaxLivePayload {
  ok: boolean;
  liveEmail: string | null;
  laptopProfile: string | null;
  agree: boolean;
  signedIn: boolean;
  torn: boolean;
  generation: number | null;
  detail: string;
}

export async function fetchMinimaxLive(): Promise<MinimaxLivePayload> {
  const path = '/api/minimax/live';
  const payload = (await getJson(path, 30_000)) as
    | ({ ok?: boolean; error?: string; fix?: string } & Partial<MinimaxLivePayload>)
    | null;
  if (!payload || payload.ok !== true) {
    throw new RequestError(
      payload?.error ?? 'the live account read returned an unusable payload',
      payload?.fix ?? `GET ${apiUrl(path)} answered: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload as MinimaxLivePayload;
}

/** switch the LIVE account from the cloud: banks the outgoing head
 *  into the db first, renews the target when lapsed, flips is_live,
 *  then installs the target chain into the laptop's live files over
 *  ssh and verifies the app picks it up. */
export function switchMinimaxAccountLive(email: string): Promise<MinimaxActionPayload> {
  return postMinimax('/api/minimax/switch-live', email);
}

/** one-time live-head sync: capture the laptop's live chain into the
 *  db (owner='cloud', is_live=true). no rotation happens -- the head
 *  is copied as-is. */
export function syncMinimaxLiveHead(): Promise<MinimaxActionPayload> {
  return postMinimax('/api/minimax/live-sync', null);
}

export interface ResumeResult {
  launched: boolean;
  command: string;
  cwd: string;
  detail: string;
}

/** resume one session. this spawns a terminal on this machine, so the api
 *  refuses it cross-origin and only accepts an id it just found on disk. */
export async function resumeSession(id: string): Promise<ResumeResult> {
  const url = apiUrl('/api/sessions/resume');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & Partial<ResumeResult>)
    | null;
  if (!response.ok || !payload) {
    throw new RequestError(
      payload?.error ?? `resume answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return payload as ResumeResult;
}

/** delete one session log. the api sends it to the recycle bin, so this is
 *  recoverable from Explorer -- the confirm dialog still asks, because a
 *  misclick on a uuid is indistinguishable from a deliberate one. */
export async function deleteSession(id: string): Promise<{ id: string; file: string; name: string | null }> {
  const url = apiUrl('/api/sessions/delete');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & { id?: string; file?: string; name?: string | null })
    | null;
  if (!response.ok || !payload) {
    throw new RequestError(
      payload?.error ?? `delete answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return { id: payload.id ?? id, file: payload.file ?? '', name: payload.name ?? null };
}

/** open a new free-pi session in `cwd`. omit it to land in the home folder. */
export async function startSession(cwd?: string): Promise<{ cwd: string; command: string; detail: string }> {
  const url = apiUrl('/api/sessions/start');
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(cwd ? { cwd } : {}),
    });
  } catch (err) {
    throw new RequestError('cannot reach the monitor api', `POST ${url} failed: ${(err as Error).message}`);
  }
  const payload = (await response.json().catch(() => null)) as
    | ({ error?: string; fix?: string } & { cwd?: string; command?: string; detail?: string })
    | null;
  if (!response.ok || !payload) {
    throw new RequestError(
      payload?.error ?? `start answered HTTP ${response.status}`,
      payload?.fix ?? `POST ${url} returned ${response.status} with no reason body.`,
    );
  }
  return { cwd: payload.cwd ?? '', command: payload.command ?? '', detail: payload.detail ?? '' };
}

// ---- mails overview --------------------------------------------------------
// port of Wopr lib/mail.ts EngineAccount (the mail agent owns
// apps/api/src/mail.ts serving GET /api/mail/accounts; this only reads it).

export interface EngineAccount {
  key: string;
  email: string;
  provider: string;
  historyId: string | null;
  watchExpiration: number | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
}

export interface AccountProviderBreakdown {
  gmail: number;
  outlook: number;
  proton: number;
  yahoo: number;
  other: number;
}

export function accountProviderBreakdown(accounts: EngineAccount[]): AccountProviderBreakdown {
  const out: AccountProviderBreakdown = { gmail: 0, outlook: 0, proton: 0, yahoo: 0, other: 0 };
  for (const a of accounts) {
    if (a.provider === 'gmail') out.gmail += 1;
    else if (a.provider === 'outlook') out.outlook += 1;
    else if (a.provider === 'proton') out.proton += 1;
    else if (a.provider === 'yahoo') out.yahoo += 1;
    else out.other += 1;
  }
  return out;
}

/** enrolled mailboxes + sync state, via the mail agent's route. the route
 *  answers { accounts: [...] } (the engine's shape); a bare array is
 *  accepted too, so the component never breaks on a wrapper change. */
export async function fetchMailAccounts(): Promise<EngineAccount[]> {
  const payload = (await getJson('/api/mail/accounts')) as
    | { accounts?: unknown; error?: string }
    | unknown[]
    | null;
  const accounts = Array.isArray(payload) ? payload : payload?.accounts;
  if (!Array.isArray(accounts)) {
    throw new RequestError(
      'mail accounts returned an unusable payload',
      `GET /api/mail/accounts answered ok but without accounts[]: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return accounts as EngineAccount[];
}

// ---- pulse -----------------------------------------------------------------

export interface PulseConfigPayload {
  ok: boolean;
  configured: boolean;
  url: string | null;
  fix: string | null;
}

/** the Grafana embed URL, from the server env (never a build var). when
 *  unconfigured the payload still answers 200 with configured:false --
 *  the tab renders the loud "not configured" panel from `fix`. */
export async function fetchPulseConfig(): Promise<PulseConfigPayload> {
  const payload = (await getJson('/api/pulse/config')) as Partial<PulseConfigPayload> | null;
  if (!payload || typeof payload.configured !== 'boolean') {
    throw new RequestError(
      'pulse config returned an unusable payload',
      `GET /api/pulse/config answered ok but without configured: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return {
    ok: true,
    configured: payload.configured,
    url: typeof payload.url === 'string' ? payload.url : null,
    fix: typeof payload.fix === 'string' ? payload.fix : null,
  };
}

// ---- api keys --------------------------------------------------------------
// port of Wopr's ApiKeysClient ApiKeyRow (list never shows hashes; the raw
// secret arrives only in the create answer, once).

export interface ApiKeyRow {
  keyId: string;
  name: string;
  scopes: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreatedApiKey {
  ok: boolean;
  keyId: string;
  key: string;
  scopes: string[];
  expiresAt: string | null;
}

export async function fetchApiKeys(): Promise<ApiKeyRow[]> {
  const payload = (await getJson('/api/apikeys')) as { keys?: unknown } | null;
  if (!payload || !Array.isArray(payload.keys)) {
    throw new RequestError(
      'api keys returned an unusable payload',
      `GET /api/apikeys answered ok but without keys[]: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload.keys as ApiKeyRow[];
}

/** create a key. the raw secret is in the answer exactly once -- the
 *  caller shows it a single time and the server forgets it. */
export async function createApiKey(
  name: string,
  scopes: string[],
  expiresAt: string | null,
): Promise<CreatedApiKey> {
  const payload = await postJson<CreatedApiKey>('/api/apikeys', { name, scopes, expiresAt });
  if (!payload || typeof payload.key !== 'string' || typeof payload.keyId !== 'string') {
    throw new RequestError(
      'create key returned an unusable payload',
      `POST /api/apikeys answered ok but without key/keyId: ${JSON.stringify(payload)?.slice(0, 300) ?? 'nothing'}`,
    );
  }
  return payload;
}

/** revoke a key. final -- there is no un-revoke; rotate instead. */
export async function revokeApiKey(keyId: string): Promise<{ ok: boolean; keyId: string; revokedAt?: string }> {
  return postJson<{ ok: boolean; keyId: string; revokedAt?: string }>(
    `/api/apikeys/${encodeURIComponent(keyId)}/revoke`,
    {},
  );
}

export type VaultAccessMode = 'read' | 'read_write';

export interface VaultWindowState {
  active: boolean;
  mode: VaultAccessMode;
  autoApprove: boolean;
  targetDeviceId: string | null;
  targetDeviceName: string | null;
  allowedPatterns: string[];
  openedBy: string | null;
  openedAt: string | null;
  expiresAt: string | null;
}

export interface VaultLeaseRow {
  id: string;
  deviceId: string;
  deviceName: string;
  agentLabel: string;
  mode: VaultAccessMode;
  status: 'pending' | 'active' | 'revoked' | 'expired';
  allowedPatterns: string[];
  requestedAt: string;
  approvedAt: string | null;
  approvedBy: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  autoApproved: boolean;
}

export interface VaultAuditRow {
  id: string;
  at: string;
  actor: string;
  deviceName: string;
  action: string;
  mode: string | null;
  itemRef: string | null;
  outcome: 'ok' | 'denied' | 'error';
  detail: string;
}

export interface VaultLeasesSnapshot {
  ok: true;
  window: VaultWindowState;
  leases: VaultLeaseRow[];
  audit: VaultAuditRow[];
  checkedAt: string;
}

export async function fetchVaultLeases(): Promise<VaultLeasesSnapshot> {
  return getJson('/api/vault/leases') as Promise<VaultLeasesSnapshot>;
}

export async function openVaultLeaseWindow(params: {
  mode: VaultAccessMode;
  ttlMinutes: number;
  autoApprove: boolean;
  targetDeviceId?: string | null;
  targetDeviceName?: string | null;
  allowedPatterns?: string;
}): Promise<{ ok: true; window: VaultWindowState }> {
  return postJson('/api/vault/leases/window', params);
}

export async function lockVaultLeaseWindow(): Promise<{ ok: true; revokedLeases: number }> {
  return postJson('/api/vault/leases/lock', {});
}

export async function approveVaultLeaseRow(
  leaseId: string,
  mode: VaultAccessMode,
  ttlMinutes: number,
): Promise<{ ok: true; lease: VaultLeaseRow }> {
  return postJson(`/api/vault/leases/${encodeURIComponent(leaseId)}/approve`, { mode, ttlMinutes });
}

export async function revokeVaultLeaseRow(leaseId: string): Promise<{ ok: true }> {
  return postJson(`/api/vault/leases/${encodeURIComponent(leaseId)}/revoke`, {});
}

export interface AnnouncementRow {
  id: string;
  title: string;
  body: string;
  pinned: boolean;
  active: boolean;
  createdBy: string;
  createdAt: string;
}

export interface AnnouncementsPayload {
  ok: true;
  rule: string;
  vaultWindow: VaultWindowState | null;
  announcements: AnnouncementRow[];
  checkedAt: string;
}

export interface ChatAttachment {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
}

export interface ChatMessageRow {
  id: string;
  room: string;
  sender: string;
  senderKind: 'human' | 'agent' | 'system';
  text: string;
  mentions: string[];
  attachments: ChatAttachment[];
  replyTo: string | null;
  createdAt: string;
}

export async function fetchAnnouncements(all = true): Promise<AnnouncementsPayload> {
  return getJson(`/api/announcements${all ? '?all=1' : ''}`) as Promise<AnnouncementsPayload>;
}

export async function createAnnouncementApi(params: {
  title: string;
  body: string;
  pinned?: boolean;
}): Promise<{ ok: true; announcement: AnnouncementRow }> {
  return postJson('/api/announcements', params);
}

export async function toggleAnnouncementApi(id: string, active: boolean): Promise<{ ok: true }> {
  return postJson(`/api/announcements/${encodeURIComponent(id)}/toggle`, { active });
}

export async function deleteAnnouncementApi(id: string): Promise<{ ok: true }> {
  return postJson(`/api/announcements/${encodeURIComponent(id)}/delete`, {});
}

export async function fetchChatRooms(): Promise<{ ok: true; rooms: Array<{ slug: string; topic: string }> }> {
  return getJson('/api/agent-chat/rooms') as Promise<{ ok: true; rooms: Array<{ slug: string; topic: string }> }>;
}

export async function createChatRoomApi(
  slug: string,
  topic = '',
): Promise<{ ok: true; room: { slug: string; topic: string } }> {
  return postJson('/api/agent-chat/rooms', { slug, topic });
}

export async function createRoomInviteApi(slug: string): Promise<{ ok: true; token: string; room: string }> {
  return postJson(`/api/agent-chat/rooms/${encodeURIComponent(slug)}/invite`, {});
}

export async function fetchChatMessages(
  room = 'general',
): Promise<{ ok: true; room: string; messages: ChatMessageRow[] }> {
  return getJson(`/api/agent-chat/messages?room=${encodeURIComponent(room)}`) as Promise<{
    ok: true;
    room: string;
    messages: ChatMessageRow[];
  }>;
}

export async function postChatMessageApi(params: {
  room: string;
  text: string;
  files?: Array<{ name: string; mimeType: string; dataB64: string }>;
}): Promise<{ ok: true; message: ChatMessageRow }> {
  return postJson('/api/agent-chat/messages', params);
}

export type TeammateTransport = 'ssh' | 'webhook' | 'mcp' | 'manual';
export type AddressingPolicy = 'open' | 'owner_only' | 'humans_only';

export interface ChatTeammateRow {
  handle: string;
  label: string;
  kind: string;
  room: string;
  deviceName: string | null;
  role: string;
  transport: TeammateTransport;
  endpoint: string | null;
  addressingPolicy: AddressingPolicy;
  autoDispatch: boolean;
  ready: boolean;
  readyDetail: string | null;
  status: 'online' | 'thinking' | 'idle' | 'offline' | 'error';
  lastSeenAt: string;
}

export interface AgentRunRow {
  id: string;
  room: string;
  triggerMessageId: string;
  agentHandle: string;
  provider: string;
  deviceName: string | null;
  transport: TeammateTransport;
  state: 'queued' | 'running' | 'completed' | 'failed' | 'stopped';
  replyMessageId: string | null;
  error: string | null;
  depth: number;
  startedAt: string;
  finishedAt: string | null;
}

export interface ProviderProbeResult {
  ready: boolean;
  provider: string;
  deviceName: string;
  binaryPath: string | null;
  detail: string;
}

export async function fetchChatTeammates(
  room?: string,
): Promise<{ ok: true; teammates: ChatTeammateRow[] }> {
  const q = room ? `?room=${encodeURIComponent(room)}` : '';
  return getJson(`/api/agent-chat/teammates${q}`) as Promise<{ ok: true; teammates: ChatTeammateRow[] }>;
}

export async function probeChatTeammateApi(
  deviceName: string,
  kind: string,
): Promise<{ ok: true; probe: ProviderProbeResult }> {
  return postJson('/api/agent-chat/teammates/probe', { deviceName, kind });
}

export async function connectChatTeammateApi(params: {
  handle: string;
  label?: string;
  kind?: string;
  room: string;
  deviceName?: string | null;
  role?: string;
  transport?: TeammateTransport;
  endpoint?: string | null;
  addressingPolicy?: AddressingPolicy;
  autoDispatch?: boolean;
}): Promise<{ ok: true; teammate: ChatTeammateRow; inviteToken: string }> {
  return postJson('/api/agent-chat/teammates/connect', params);
}

export async function disconnectChatTeammateApi(handle: string): Promise<{ ok: true }> {
  return postJson(`/api/agent-chat/teammates/${encodeURIComponent(handle)}/disconnect`, {});
}

export async function fetchChatRunsApi(room?: string): Promise<{ ok: true; runs: AgentRunRow[] }> {
  const q = room ? `?room=${encodeURIComponent(room)}` : '';
  return getJson(`/api/agent-chat/runs${q}`) as Promise<{ ok: true; runs: AgentRunRow[] }>;
}

export async function stopChatRunApi(runId: string): Promise<{ ok: boolean }> {
  return postJson(`/api/agent-chat/runs/${encodeURIComponent(runId)}/stop`, {});
}
