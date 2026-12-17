# the sync engine image. build context is the monitor root (the workspace):
# on render that is dockerContext "monitor" + dockerfilePath
# "monitor/apps/engine/Dockerfile" (paths live in envSpecificDetails --
# the top-level serviceDetails.dockerContext key is silently ignored).
FROM node:24-alpine AS build
RUN corepack enable && corepack prepare pnpm@12.13.0 --activate
WORKDIR /repo
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY apps/engine/package.json apps/engine/package.json
RUN pnpm install --frozen-lockfile --filter @monitor/engine...
COPY packages/contracts packages/contracts
COPY apps/engine apps/engine
RUN pnpm --filter @monitor/engine build
# a pnpm workspace's per-package node_modules is symlinks into the root
# .pnpm store, so copying it into the runtime image ships dangling links
# (ERR_MODULE_NOT_FOUND at boot -- hit on the first render deploy).
# pnpm deploy produces a self-contained package with real files instead.
RUN pnpm --filter @monitor/engine deploy --prod /out

FROM node:24-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
# proton-cli, the sidecar binary (src/proton-sidecar.ts shells out to
# it for proton sync): pinned release, sha256-verified against the
# release's checksums.txt. the raw binary asset needs no extraction,
# and a static go binary runs on alpine's musl with no extra libs.
# bump PROTON_CLI_VERSION + PROTON_CLI_SHA256 together, never one
# without the other (the sha is the checksums.txt line for
# proton-cli_linux_amd64 at that tag).
ARG PROTON_CLI_VERSION=5.5.0
ARG PROTON_CLI_SHA256=3daf0a60c6a9f00073e9a42021d79df47eb3ab19864e6c06618f45e8b38d1dab
RUN wget -q -O /usr/local/bin/proton "https://github.com/roman-16/proton-cli/releases/download/v${PROTON_CLI_VERSION}/proton-cli_linux_amd64" \
  && echo "${PROTON_CLI_SHA256}  /usr/local/bin/proton" | sha256sum -c - \
  && chmod +x /usr/local/bin/proton \
  && proton --version
# migrations travel with the image: applying them is a deploy step
# (psql "$DATABASE_URL" -f drizzle/0000_init.sql), never an app boot step.
COPY --from=build /out/drizzle ./drizzle
EXPOSE 8788
CMD ["node", "dist/server.js"]
