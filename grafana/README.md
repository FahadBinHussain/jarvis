# grafana: the monitor's pulse

two dashboards, kept as JSON in the repo so the observability is part of
the system, not a snowflake somebody clicked together once:

- `quota-and-sync.json` -- prometheus panels over the engine's `/metrics`:
  quota units spent per account, sync lag, watch lifetime, push events,
  sync errors, sync success ratio. this is the dashboard that proves the
  sync design is doing its job: quota should crawl, not spike.
- `mail-analytics.json` -- postgres panels straight into the neon mirror:
  messages per account per day, mirror size, top senders, raw sync state.

## grafana cloud setup

1. create a free grafana cloud stack.
2. **prometheus side:** add the engine as a scraped/remote-write target.
   the engine exposes `GET /metrics` behind its bearer gate, so configure
   the scrape (grafana cloud -> connections -> prometheus / hosted
   prometheus scrape config, or an alloy `prometheus.scrape` component)
   with:
   - url: `https://<engine-host>/metrics`
   - header: `Authorization: Bearer <ENGINE_SHARED_SECRET>`
   scrape interval 60s is plenty -- sync lag is measured in minutes.
3. **postgres side:** add a PostgreSQL data source pointing at the same
   neon database the engine writes (a read-only role is the right shape
   here: the dashboards never write). TLS required.
4. **import:** dashboards -> new -> import -> upload each JSON file, and
   map the two inputs it asks for (`DS_PROMETHEUS`, `DS_POSTGRES`) to the
   data sources from steps 2-3.
5. **embed in the shell:** open the quota dashboard -> share -> embed (or
   panel -> share -> embed) and put the url in the shell env as
   `NEXT_PUBLIC_GRAFANA_EMBED_URL`, then redeploy the shell. the pulse tab
   frames it; unset, the tab prints this paragraph's short version as an
   error instead of framing nothing.

## self-hosted later

the same two JSONs import unchanged into a self-hosted grafana -- the
data source mapping is the only step that differs. nothing in the engine
or the mirror knows grafana cloud exists.
