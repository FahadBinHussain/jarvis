# jarvis

public repo. the full private operations notes live outside this repo —
never copy account details, emails, tokens or deploy specifics in here.

- secrets only via env vars; `.env.example` placeholders only, ever
- package names stay `@monitor/*` internally (renaming breaks the live
  deploy for no benefit); the project name is jarvis
- live service names/urls (wopr, monitor-engine) stay until a deliberate
  rename with deploy verification
- keep-alive must keep working; auth first on every surface

## ci

`.github/workflows/tests.yml` runs every app's tests + typechecks on
ubuntu, one job per suite. gotchas, learned the hard way:

- apps/api tests shell out to `pwsh` (the helper is a .ps1). ubuntu
  runners ship pwsh, so they pass there; on a dev box without pwsh on
  PATH the muse suite fails with "pwsh is not on PATH" -- that is the
  box, not the code.
- never hardcode a calendar date as "now" in a test that also creates
  rows through HTTP on the real clock. the vault-login email-pin test
  expired a request at hardcoded t0+6min; once real time passed t0 the
  request was still pending and the next create 409'd. measure lapses
  from `Date.now()` when the rows were made on the real clock.

## instant mail

- gmail is pubsub push. outlook is graph change-notification
  subscriptions (me/messages -> POST /outlook-webhook, clientState
  derived from the shared secret, renew loop in src/instant.ts);
  the 5-minute sweep is the labeled fallback, not the primary path.
- yahoo is a persistent IMAP IDLE connection per seeded account
  ('exists' triggers the normal sync); the 10-minute cron is the
  labeled fallback. accounts with no stored app password stay dark.
- proton has no push: an in-engine fast poll loop (20s default,
  PROTON_FAST_POLL_MS) is the near-instant path; the 10-minute cron
  is the labeled backup.
- cron triggers reach the engine only through the api passthrough
  (POST /api/proton/sync, /api/yahoo/sync behind the monitor token,
  swapped for the engine secret). pointing a cron at the engine
  host directly, or at a retired host, silently darkens sync --
  that is exactly how proton/yahoo died on 2026-12-05.
- GET /api/instant/status (authed) shows subscription/idle/poll
  state; check it before guessing why a provider is not instant.
