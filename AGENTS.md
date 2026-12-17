# jarvis

public repo. the full private operations notes live outside this repo —
never copy account details, emails, tokens or deploy specifics in here.

- secrets only via env vars; `.env.example` placeholders only, ever
- package names stay `@monitor/*` internally (renaming breaks the live
  deploy for no benefit); the project name is jarvis
- live service names/urls (wopr, monitor-engine) stay until a deliberate
  rename with deploy verification
- keep-alive must keep working; auth first on every surface
