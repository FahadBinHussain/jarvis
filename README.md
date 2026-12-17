# jarvis

just a really vigilant inbox sentinel.

a personal ecosystem monitor: a shell that composes local services behind
one contract, with a cloud edition that watches mailboxes and delivers
approval requests. formerly the `monitor` folder in a private automation
repo; moved out into its own home in december 2026.

not affiliated with marvel. no iron man imagery, just the name everyone
gives the thing that watches everything for them.

## layout

- `apps/engine` — the cloud engine (mail watching, approvals), docker on render
- `apps/cloud` — the web shell / approval hub
- `apps/api`, `apps/web` — local shell pieces
- `packages/contracts` — the shared contract between services

secrets are never committed: every credential is an environment variable,
see the `.env.example` files. `render.yaml` declares the engine service
with `sync: false` secrets only.
