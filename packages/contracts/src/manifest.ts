/**
 * The section manifest.
 *
 * Deliberately contains NO URLs. Where a section lives is configuration
 * (SECTION_<ID>_BASE), not identity. That single rule is what lets this same
 * manifest run against 127.0.0.1 today and a cloud-hosted shell later with
 * zero code edits.
 *
 * Adding a service = add one entry here + one env var. Nothing else changes.
 */
export type SectionKind = 'embed' | 'native' | 'status';

export interface SectionDef {
  /** stable key. also forms the env var holding its address:
   *  SECTION_<ID>_BASE, uppercased with runs of anything non-alphanumeric
   *  folded to `_` (a hyphen cannot appear in a .env var name), so
   *  `aistudio-title` -> SECTION_AISTUDIO_TITLE_BASE. see baseEnvName(). */
  readonly id: string;
  readonly label: string;
  /** the shell shows a live tail panel beside this section, fed from the log
   *  file the workflow actually writes. intent only: WHERE the file lives is
   *  configuration (SECTION_<ID>_LOG), never manifest content -- same rule as
   *  addresses. declaring this without the env var yields a panel that names
   *  the missing var, never a silent blank one. */
  readonly logs?: boolean;
  /** embed = framed existing service, rendered by that service itself.
   *  native = rendered by this shell from api data (a composite owns a tab
   *           and holds children rather than an address of its own).
   *  status = has no address at all: the api reports it from the state files
   *           the workflow writes, naming which file it could not read. */
  readonly kind: SectionKind;
  /** path polled on the section base to prove it is alive. null = no probe
   *  because the section is a composite (health IS its children) or a status
   *  section (health comes from files, not a url). */
  readonly healthPath: string | null;
  /** probe budget in ms. slow services get a honest budget instead of a false "down". */
  readonly healthTimeoutMs: number;
  /** parent section id. a child is rendered inside its parent's tab instead of
   *  getting a tab of its own -- that is how several related services (the AI
   *  Studio workflows) stay one entry in the strip without losing their own
   *  address, proxy path or health signal. */
  readonly parent?: string;
  /** the compact label for a crowded tab strip. absent means "use the label".
   *  the strip shows every section in ONE header row: a label that does not
   *  fit gets truncated ("accounts p…"), and a truncated name is worse than a
   *  short one. the full label stays in the tooltip, in the overflow menu and
   *  in the ctrl+k palette. */
  readonly short?: string;
  /** direct = the shell frames the section's own base url as-is instead of
   *  proxying it through /embed/<id>/. for services the proxy cannot carry:
   *  a next.js app's /_next/ chunks are root-absolute script tags, and the
   *  proxy rewrites only /api/ + /public/ literals, so the app would load
   *  its html and never boot. the api hands the web the base url as
   *  embedPath; the url still lives in .env, never in the manifest. */
  readonly direct?: boolean;
  /** deferred = deliberately not set up yet, by the operator's own
   *  decision. the child keeps its own honest health (its chip still
   *  goes red, its panel still names the missing setup), but it never
   *  drags its parent down: a parent that is otherwise healthy must
   *  not scream "is down" over a workflow the operator chose to leave
   *  dark. un-defer the child when the setup actually lands. */
  readonly deferred?: boolean;
}

export const SECTIONS: readonly SectionDef[] = Object.freeze([
  // ---- dashboard: unified command center & ecosystem overview --------------
  // a single leaf status tab: renders high-priority actions (Qoder claim-all,
  // ecosystem vitals, vault state, mail counts) at one place.
  Object.freeze({
    id: 'birds-eye',
    label: 'dashboard',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 5_000,
  }),
  // ---- youtube: one tab holding the three api write workflows -------------
  // the python dashboard (SECTION_YOUTUBE_BASE) stays the data backend: the
  // api reads its /api/state for all three queues. the composite keeps them
  // behind ONE strip entry, same shape as the ai studio tab below.
  Object.freeze({
    id: 'youtube',
    label: 'youtube',
    kind: 'native' as const,
    healthPath: null, // a composite never probes itself: it is its children
    healthTimeoutMs: 5_000,
  }),
  Object.freeze({
    id: 'youtube-rename',
    label: 'rename',
    kind: 'status' as const,
    logs: true, // the file's path comes from SECTION_YOUTUBE_RENAME_LOG
    healthPath: null, // no server: read from the dashboard's own queues
    healthTimeoutMs: 2_000,
    parent: 'youtube',
  }),
  Object.freeze({
    id: 'youtube-playlist',
    label: 'playlist',
    kind: 'status' as const,
    logs: true,
    healthPath: null,
    healthTimeoutMs: 2_000,
    parent: 'youtube',
  }),
  Object.freeze({
    id: 'youtube-description',
    label: 'description',
    kind: 'status' as const,
    logs: true,
    healthPath: null,
    healthTimeoutMs: 2_000,
    parent: 'youtube',
  }),
  // ---- proton: server switching history ------------------------------------
  // a single leaf tab, no server of its own: the api parses the desktop
  // client's own logs (SECTION_PROTON_LOGS) and the shell renders the table.
  Object.freeze({
    id: 'proton',
    label: 'proton',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 2_000,
  }),
  // ---- vault: bitwarden cli lock state -------------------------------------
  // no address either: the api asks the cli (`bw status`), replaying the
  // session-key ttl so "unlocked" means "usable right now", and keeps the
  // transition log the cli does not have.
  Object.freeze({
    id: 'vault',
    label: 'vault',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 10_000, // two bw invocations: status + --version
  }),
  // ---- sheets + checklists: the hosted monitor's own data tabs -----------
  // top-level native sections (phase 2 port of Wopr's Sheets and
  // Checklists tabs -- decision D4). no address: the api reads the
  // Supabase tables directly (apps/api/src/sheets.ts, checklists.ts)
  // and the web renders them from that data, so there is no
  // SECTION_SHEETS_BASE / SECTION_CHECKLISTS_BASE to set. health
  // comes from the api's own probe helpers (probeSheetsHealth /
  // probeChecklistsHealth) via a status.ts collector -- a `native`
  // section with no base cannot be http-probed, so without that
  // collector the tab reports down with "no healthPath".
  Object.freeze({
    id: 'sheets',
    label: 'sheets',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 5_000,
  }),
  Object.freeze({
    id: 'checklists',
    label: 'checklists',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 5_000,
  }),
  // ---- patches: vendor binaries we byte-patched -----------------------------
  // no address: the api proves each patch by counting the literal bytes the
  // patcher injected inside the LIVE vendor file. it goes red when a vendor
  // update overwrote one, which is the whole reason the tab exists. the health
  // poll is stat-only (fingerprints persist); the budget below is for the very
  // first scan, when the big dlls and asars are read once for real.
  Object.freeze({
    id: 'patches',
    label: 'patches',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 120_000, // first cold scan only; later polls cost a few stat() calls
  }),
  // ---- free-pi sessions: the coding agent's own session logs ------------------
  // no address: the api reads ~/.free-pi/agent/sessions/*/*.jsonl directly. a
  // session is a jsonl event log, so the name, the first user message and the
  // model all come out of the file itself -- there is no index to drift. the tab
  // exists because free-pi ships no session list at all (`--session <id>` is the
  // only door back into one), and the picker used to be a winforms script. resume
  // spawns a terminal on this machine, so that route is POST-only and same-origin.
  Object.freeze({
    id: 'sessions',
    label: 'sessions',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 10_000,
  }),
  // ---- devices: the machines behind the monitor (JARVIS model) ------------
  // no address: the api serves the operator's own machines from a
  // registry (apps/api/src/devices.ts) -- laptop-main, desktop-main,
  // the university lab pc -- with live online/offline from the
  // tailscale api when TAILSCALE_API_KEY is set, and an honest
  // "unknown" when it is not. the web renders the list + the connect
  // flow (install tailscale, `tailscale up` on the tailnet, ssh) from
  // GET /api/devices. health comes from the api's own probe
  // (probeDevicesHealth) via the status.ts collector -- a `native`
  // section with no base cannot be http-probed, so without that
  // collector the tab reports down with "no healthPath".
  Object.freeze({
    id: 'devices',
    label: 'devices',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 5_000,
  }),
  // ---- mnemora: the stories blog (Wopr tab, ported 2026-12-05) -----------
  // no address: the api reads the story files the build-time sync copied
  // out of stories/ (monitor/scripts/mnemora-sync.mjs) and serves them
  // from GET /api/mnemora + the auth-checked image route. kind 'status'
  // because liveness is the content dir on disk (the collector in
  // apps/api/src/status.ts), not an http probe -- a native leaf with no
  // base would report permanently down. the reader lives in
  // apps/web/src/components/MnemoraSection.tsx + MnemoraReader.tsx.
  Object.freeze({
    id: 'mnemora',
    label: 'mnemora',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 2_000,
  }),
  // ---- agents.md sync: one source file, copied into every harness that reads rules
  // no address: the api compares each copy against the source file itself and
  // re-derives the verdict on every read, so the tab is right even when the
  // watcher is dead. a harness that is not installed is not a fault; a stale
  // copy is, because that harness is running yesterday's rules.
  Object.freeze({
    id: 'agents-md',
    label: 'agents',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 20_000,
  }),
  Object.freeze({
    id: 'announcements',
    label: 'announcements',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 10_000,
  }),
  Object.freeze({
    id: 'agent-chat',
    label: 'agent chat',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 10_000,
  }),
  // ---- github: one tab holding the projects that live in github repos -------
  // the parent owns the strip entry and stays composite (health = its children);
  // each child is ONE project, named after its repo. a child is generic: the
  // section id carries the project, so the next ten are a manifest entry and
  // their own SECTION_GITHUB_<REPO>_* vars -- no code, no new collector.
  Object.freeze({
    id: 'github',
    label: 'github',
    kind: 'native' as const,
    healthPath: null, // a composite never probes itself: it is its children
    healthTimeoutMs: 5_000,
  }),
  // lumen-agent: the bridge behind lumen-sg.onrender.com (messenger,
  // whatsapp and discord mouths). no address of its own: the api probes the
  // deployed health endpoint and reads the cookie watchdog's own report.
  Object.freeze({
    id: 'github-lumen-agent',
    label: 'lumen-agent',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 20_000,
    parent: 'github',
    logs: true, // the cookie watchdog's log, live, beside the report
  }),
  // ---- accounts pool: one tab holding a service's multi-account profile store
  // the parent owns the strip entry and stays composite (health = its children);
  // each child is the account system of one service: minimax code, adcode,
  // trae and antigravity so far. the next pool (another `*-account.ps1` helper
  // in the private repo) joins as a
  // sibling child without touching the shell.
  Object.freeze({
    id: 'accounts-pool',
    label: 'accounts pool',
    short: 'accounts',
    kind: 'native' as const,
    healthPath: null, // a composite never probes itself: it is its children
    healthTimeoutMs: 5_000,
  }),
  // ---- minimax code: the MiniMax Code account profiles ---------------------
  // no address, no port: the api shells out to
  // minimax.io\minimax-account.ps1 (SECTION_MINIMAX_HELPER), which reads the
  // desktop app's own auth files and the profile store beside them. switching
  // accounts is state-changing, so it lives behind POST-only routes. the tab id
  // is `minimax-code`; the service keeps `minimax` in its routes and env vars.
  Object.freeze({
    id: 'minimax-code',
    label: 'minimax code',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 20_000, // one pwsh process: status-all -Json
    parent: 'accounts-pool',
  }),
  // ---- adcode: the ADCode account profiles ---------------------------------
  // no address either: the api shells out to
  // adcode.bluethenics.com\adcode-account.ps1 (SECTION_ADCODE_HELPER), which owns
  // the account file set and the Firebase identity. ADCode reads its identity
  // once per launch, so a switch closes the
  // IDE, swaps the files and reopens it -- the restart IS the switch.
  Object.freeze({
    id: 'adcode',
    label: 'adcode',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 40_000, // one pwsh process: status-all -Json (may refresh + look up)
    parent: 'accounts-pool',
  }),
  // ---- trae: the Trae account profiles -------------------------------------
  // no address either: the api shells out to the trae helper, which lives in
  // the private repo beside the Trae notes (trae.ai\trae-account.ps1, named by
  // SECTION_TRAE_HELPER) rather than in mainframe. Trae is a VS Code fork whose
  // token file it rewrites itself and reads once per launch, so a switch closes
  // the IDE, installs the profile's token and reopens it -- the restart IS the
  // switch. note what this is NOT: moving the token makes the IDE be the other
  // account, it does not make one account's existing chat sessions drivable
  // from the other (the hub authenticates by the signed-in credential).
  Object.freeze({
    id: 'trae',
    label: 'trae',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 40_000, // one pwsh process: status-all -Json (may look up a live sign-in)
    parent: 'accounts-pool',
  }),
  // ---- antigravity: the Antigravity account profiles ---------------------------
  // no address either: the api shells out to the antigravity helper, which lives
  // in the private repo beside the Antigravity notes
  // (antigravity.google\antigravity-account.ps1, named by SECTION_ANTIGRAVITY_HELPER)
  // rather than in mainframe. Antigravity keeps ONE google credential in the
  // windows credential manager (target `gemini:antigravity`); the language
  // server reads it once per launch and rewrites it whenever it refreshes, so a
  // switch closes the IDE, installs the profile's credential and reopens it --
  // the restart IS the switch. note what this is NOT: moving the credential
  // makes the IDE be the other account, it does not make one account's existing
  // conversations drivable from the other.
  Object.freeze({
    id: 'antigravity',
    label: 'antigravity',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 40_000, // one pwsh process: status-all -Json (reads the credential manager)
    parent: 'accounts-pool',
  }),
  // ---- freebuff: the Freebuff account profiles --------------------------------
  // no address either: the api shells out to the freebuff helper, which lives
  // in the private repo beside the Freebuff notes (freebuff.com\freebuff-account.ps1,
  // named by SECTION_FREEBUFF_HELPER) rather than in mainframe. Freebuff keeps ONE
  // sign-in in its own secure store (the chromium os_crypt blob under
  // auth/sha256("https://www.codebuff.com") in state.json.auth-secrets.json), and the
  // app caches it and rewrites it whenever it refreshes, so a switch closes the app,
  // installs the target's sign-in (secure store and the cli's credentials) and reopens
  // it -- the restart IS the switch. note what this is NOT: moving the sign-in makes
  // the app be the other account, it does not move one account's chats to the other.
  Object.freeze({
    id: 'freebuff',
    label: 'freebuff',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 40_000, // one pwsh process: status-all -Json (reads the secure store)
    parent: 'accounts-pool',
  }),
  // ---- qoder: the Qoder account profiles ---------------------------------------
  // no address either: the api shells out to the qoder helper, which lives in the
  // private repo beside the Qoder notes (qoder.com\qoder-account.ps1, named by
  // SECTION_QODER_HELPER) rather than in mainframe. Qoder is a vs code fork, so
  // the sign-in is a vs code secret: the chromium os_crypt blob under
  // secret://aicoding.auth.userInfo in state.vscdb, with the key wrapped by DPAPI
  // in Local State. the ide holds that database open while it runs, so a switch
  // closes it, writes the target's three rows and reopens it -- the restart IS
  // the switch. note what this is NOT: moving the sign-in makes the ide be the
  // other account, it does not move one account's chats to the other.
  Object.freeze({
    id: 'qoder',
    label: 'qoder',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 40_000, // one pwsh process: status-all -Json (reads the secret store)
    parent: 'accounts-pool',
    logs: true, // the airdrop watch's log, live, beside the accounts
  }),
  // ---- workbuddy: the WorkBuddy AI account pool -------------------------------
  // no address either: the api shells out to the workbuddy helper, which lives in
  // the private repo beside the WorkBuddy notes
  // (workbuddy.ai\workbuddy-account.ps1, named by SECTION_WORKBUDDY_HELPER) rather
  // than in mainframe. WorkBuddy keeps ONE signed-in account in ONE file
  // (%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop-ai.info)
  // and seals the tokens in it with a key only its own electron build can
  // produce, so the pool banks that sealed file verbatim and writes it back to
  // switch. the app watches the folder and reconciles itself, so a switch needs
  // no restart. the live allowance is read through the running app's own request
  // pipe, because the session token only exists there. note what this is NOT:
  // moving the sign-in makes the app be the other account, it does not move one
  // account's chats to the other.
  Object.freeze({
    id: 'workbuddy',
    label: 'workbuddy',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 40_000, // one pwsh process: status-all -Json (reads the session file)
    parent: 'accounts-pool',
  }),
  // ---- chatgpt: the ChatGPT desktop app account profiles ---------------------
  // no address either: the api shells out to the chatgpt helper, which lives in
  // the private repo beside the OpenAI notes (openai.com\chatgpt-account.ps1,
  // named by SECTION_CHATGPT_HELPER) rather than in mainframe. the ChatGPT
  // windows desktop app ships as the MSIX package OpenAI.Codex (executable
  // app/ChatGPT.exe -- never infer the app name from the package family) and
  // keeps ONE sign-in, in plaintext, at ~/.codex/auth.json
  // (tokens.{id_token,access_token,refresh_token,account_id}). the app reads
  // that file at launch and rewrites it whenever it rotates the refresh token,
  // so a switch closes the app, installs the target's credential and reopens
  // it -- the restart IS the switch. the account's address is a claim inside
  // the id_token, never the user-typed name claim. note what this is NOT:
  // moving the sign-in makes the app be the other account, it does not move
  // one account's chats to the other.
  Object.freeze({
    id: 'chatgpt',
    label: 'chatgpt',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 40_000, // one pwsh process: status-all -Json (reads auth.json + the pool)
    parent: 'accounts-pool',
  }),
  // ---- muse: the Muse account pool (cookie snapshots, replayed over CDP) -----
  // no address either: the api shells out to the muse helper, which lives in the
  // private repo beside the Muse notes (muse.ai\muse-account.ps1, named by
  // SECTION_MUSE_HELPER) rather than in mainframe. a Muse web session IS its
  // cookie set (five httpOnly cookies on .muse.ai), and only /api/logout ends
  // one -- so an account is captured once and switched to later by replaying its
  // cookies into the real browser tab over CDP. no logout, no password, no
  // email code after the first capture. the helper's status verb reads a
  // plaintext metadata index beside the DPAPI-encrypted snapshots (no cookie
  // value leaves the store), so the panel's poll stays cheap. note what this is
  // NOT: a replay makes the browser session BE the other account, it does not
  // move one account's chats to the other.
  Object.freeze({
    id: 'muse',
    label: 'muse',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 30_000, // one pwsh process: status-all -Json
    parent: 'accounts-pool',
  }),
  // ---- facebook: the facebook account pool (cookie snapshots, replayed over CDP) --
  // no address either: the api shells out to the facebook helper, which lives in
  // the private repo beside the facebook notes (facebook.com\facebook-account.ps1,
  // named by SECTION_FACEBOOK_HELPER) rather than in mainframe. a facebook web
  // session IS its cookie set (c_user / xs / datr plus the rest of the
  // .facebook.com jar), and only a logout ends one -- so an account is captured
  // once and switched to later by replaying its cookies into the real browser
  // tab over CDP. no logout, no password, no vault round-trip after the first
  // capture. the helper's status verb reads a plaintext metadata index beside
  // the DPAPI-encrypted snapshots (no cookie value leaves the store), so the
  // panel's poll stays cheap. the "See all profiles" panel does not respond to
  // automation at all, which is why the replay exists. note what this is NOT: a
  // replay makes the browser session BE the other account, it does not move one
  // account's anything to the other.
  Object.freeze({
    id: 'facebook',
    label: 'facebook',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 30_000, // one pwsh process: status-all -Json
    parent: 'accounts-pool',
  }),
  // ---- databases: cloud database fleets (Supabase & Neon) ------------------
  // composite parent: aggregates health from Supabase disk quotas & Neon compute hours
  Object.freeze({
    id: 'databases',
    label: 'databases',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 5_000,
  }),
  Object.freeze({
    id: 'databases-supabase',
    label: 'supabase',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 15_000,
    parent: 'databases',
  }),
  Object.freeze({
    id: 'databases-neon',
    label: 'neon',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 15_000,
    parent: 'databases',
  }),
  // ---- deployments: cloud deployment fleets (Vercel & Render) --------------
  // composite parent: aggregates health and status from Vercel & Render
  Object.freeze({
    id: 'deployments',
    label: 'deployments',
    short: 'deploys',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 5_000,
  }),
  Object.freeze({
    id: 'deployments-vercel',
    label: 'vercel',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 15_000,
    parent: 'deployments',
  }),
  Object.freeze({
    id: 'deployments-render',
    label: 'render',
    kind: 'status' as const,
    healthPath: null,
    healthTimeoutMs: 15_000,
    parent: 'deployments',
  }),
  // ---- mail: REMOVED 2026-11-28 -------------------------------------------
  // the mail tab lived here as a native composite framing the cloud shell
  // (mchk) direct. that was monitor-inside-monitor once the cloud shell
  // became the Monitor itself (Mails is a tab inside it now), so the tab
  // is gone: open the cloud Monitor directly for mail. this shell loses
  // one tab per migration until nothing is left.
  // ---- mails: the cloud shell's own mail tabs, ported native (phase 2) ----
  // Wopr's Mails tab, rebuilt against the engine through apps/api/src/mail.ts
  // (no iframe, no 8787 backend). the composite owns the strip entry; the
  // inbox child is the landing tab and the default child. overview /
  // apikeys / pulse are reserved here so their ids are stable, but their
  // components land with their own agents -- until then CompositeSection
  // renders each a loud "not ported yet" panel instead of a blank tab.
  Object.freeze({
    id: 'mails',
    label: 'mails',
    kind: 'native' as const,
    healthPath: null, // a composite never probes itself: it is its children
    healthTimeoutMs: 5_000,
  }),
  Object.freeze({
    id: 'mails-inbox',
    label: 'inbox',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 10_000, // one engine read: GET /api/mail?folder=inbox&limit=100
    parent: 'mails',
  }),
  Object.freeze({
    id: 'mails-overview',
    label: 'overview',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 10_000, // one engine read: GET /api/mail/accounts
    parent: 'mails',
  }),
  Object.freeze({
    id: 'mails-apikeys',
    label: 'api keys',
    short: 'keys',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 10_000, // one engine read: GET /api/apikeys
    parent: 'mails',
  }),
  Object.freeze({
    id: 'mails-pulse',
    label: 'pulse',
    kind: 'native' as const,
    healthPath: null,
    healthTimeoutMs: 5_000, // no engine read: a grafana embed + its env var
    parent: 'mails',
    // deferred 2026-12-06: grafana was deferred by the operator on
    // 2026-12-05 (deploy without it, pulse stays down). the pulse chip
    // stays honestly red until grafana lands, but it must not drag the
    // mails parent down with it -- inbox, overview and api keys are up.
    deferred: true,
  }),
  // ---- ai studio: one tab holding four batch workflows -------------------
  // three of them are human-review gates with their own web UI (title, game,
  // date); the fourth (image) is a producer with no UI whose results are
  // reviewed inside the date quiz. the composite below keeps all four behind
  // ONE strip entry while each keeps its own address and health signal.
  Object.freeze({
    id: 'aistudio',
    label: 'google ai studio',
    kind: 'native' as const,
    healthPath: null, // a composite never probes itself: it is its children
    healthTimeoutMs: 5_000,
  }),
  Object.freeze({
    id: 'aistudio-title',
    label: 'title',
    kind: 'embed' as const,
    logs: true, // the file's path comes from SECTION_AISTUDIO_TITLE_LOG
    healthPath: '/state',
    healthTimeoutMs: 8_000,
    parent: 'aistudio',
  }),
  Object.freeze({
    id: 'aistudio-game',
    label: 'game',
    kind: 'embed' as const,
    logs: true,
    healthPath: '/state',
    healthTimeoutMs: 8_000,
    parent: 'aistudio',
  }),
  Object.freeze({
    id: 'aistudio-date',
    label: 'date',
    kind: 'embed' as const,
    logs: true,
    healthPath: '/state',
    healthTimeoutMs: 8_000,
    parent: 'aistudio',
  }),
  Object.freeze({
    id: 'aistudio-image',
    label: 'image',
    kind: 'status' as const,
    logs: true,
    healthPath: null, // no server: reported from the batch's own state files
    healthTimeoutMs: 2_000,
    parent: 'aistudio',
  }),
  Object.freeze({
    id: 'aistudio-audio',
    label: 'audio',
    kind: 'status' as const,
    logs: true,
    healthPath: null, // no server: reported from the batch's own state files
    healthTimeoutMs: 2_000,
    parent: 'aistudio',
  }),
  // ---- phone: the usb-connected android's live screen ----------------------
  // no screen of its own in the shell: the streamer
  // (android-device-control\phone-screen\phone-screen.py, python stdlib only)
  // serves an MJPEG stream of `adb exec-out screencap -p` on its own port,
  // and this tab frames it DIRECT -- the proxy cannot carry a never-ending
  // multipart response, and the page polls /state itself. when no phone is
  // on usb the framed page says so; the tab only goes red when the streamer
  // itself is down. ws-scrcpy was tried first and is dead two ways: the npm
  // package is unpublished (ENOVERSIONS) and the git install cannot spawn
  // cmd.exe -- so the streamer is ours, not a wrapped upstream.
]);

const INDEX: ReadonlyMap<string, SectionDef> = new Map(SECTIONS.map((s) => [s.id, s]));

export function sectionById(id: string): SectionDef | undefined {
  return INDEX.get(id);
}

/** sections that own a tab: everything with no parent, in manifest order.
 *  children are served and probed exactly like any other section -- they just
 *  render inside their parent instead of the strip. */
export const ROOT_SECTIONS: readonly SectionDef[] = Object.freeze(SECTIONS.filter((s) => !s.parent));

export function childrenOf(id: string): readonly SectionDef[] {
  return SECTIONS.filter((s) => s.parent === id);
}
