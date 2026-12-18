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
