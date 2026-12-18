#!/usr/bin/env bash
# Render build for the hosted monitor (native node service, render.yaml).
# runs from the repo root on Render (no rootDir set), so stories/ is in
# reach -- a Docker build could not see it (docker context is monitor/
# only) and Docker services cannot have a buildCommand at all.
#
# the chain that matters here: `pnpm --filter @monitor/api build` runs
# the api's build script, which is scripts/mnemora-sync.mjs -- it copies
# stories/ (repo root) into apps/api/src/content/mnemora, wipe-first,
# and fails LOUDLY (exit 1) when stories/ is missing, so a broken sync
# can never ship a Mnemora tab with nothing in it. the api reads that
# dir at runtime and 503s when it is absent.
#
# dev deps are installed on purpose (NODE_ENV=development for the
# install step only): the api runs from TS source via tsx at runtime,
# and vite/tsc are needed at build time. NODE_ENV stays production for
# everything after the install.
set -euo pipefail

MONITOR_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$MONITOR_DIR"

mkdir -p "$MONITOR_DIR/bin"
export PATH="$MONITOR_DIR/bin:$PATH"
corepack enable --install-directory "$MONITOR_DIR/bin" pnpm
corepack prepare pnpm@12.13.0 --activate

echo '[render-build] installing workspace deps'
NODE_ENV=development pnpm install --frozen-lockfile

echo '[render-build] building engine'
pnpm --filter @monitor/engine build

echo '[render-build] building api (runs mnemora-sync.mjs when ../stories exists)'
if [ -d "$MONITOR_DIR/../stories" ]; then
  pnpm --filter @monitor/api build
else
  echo '[render-build] skipping mnemora-sync (no ../stories directory in standalone jarvis repo)'
fi
pnpm --filter @monitor/api typecheck

echo '[render-build] building web'
pnpm --filter @monitor/web build
pnpm --filter @monitor/web typecheck

# proton-cli, the engine sidecar binary (apps/engine/src/proton-sidecar.ts
# shells out to it for proton sync): pinned release, sha256-verified
# against the release's checksums.txt. the raw binary asset needs no
# extraction, and a static go binary runs with no extra libs.
# bump PROTON_CLI_VERSION + PROTON_CLI_SHA256 together, never one
# without the other (the sha is the checksums.txt line for
# proton-cli_linux_amd64 at that tag). workspace-local bin, because the
# native image has no writable /usr/local/bin; the launcher points
# PROTON_CLI_BIN at it.
PROTON_CLI_VERSION=5.5.0
PROTON_CLI_SHA256=3daf0a60c6a9f00073e9a42021d79df47eb3ab19864e6c06618f45e8b38d1dab
PROTON_BIN="$MONITOR_DIR/bin/proton"
mkdir -p "$MONITOR_DIR/bin"
echo '[render-build] fetching proton-cli'
PROTON_URL="https://github.com/roman-16/proton-cli/releases/download/v${PROTON_CLI_VERSION}/proton-cli_linux_amd64"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL -o "$PROTON_BIN" "$PROTON_URL"
else
  wget -q -O "$PROTON_BIN" "$PROTON_URL"
fi
echo "${PROTON_CLI_SHA256}  ${PROTON_BIN}" | sha256sum -c -
chmod +x "$PROTON_BIN"

# tailscale, the tailnet join (apps/api/src/tailnet.ts + device-ssh.ts):
# pinned static release, sha256-verified against the tarball hash
# measured on the vm (2026-12-07). the launcher starts tailscaled in
# userspace-networking mode (no tun, no privileged mode) and the api
# talks to it over the socket at /tmp/tailscale/tailscaled.sock.
# bump TAILSCALE_VERSION + TAILSCALE_SHA256 together, never one
# without the other.
TAILSCALE_VERSION=1.106.4
TAILSCALE_SHA256=b2ed0c7b6109669d690ceef57e9112a0fc24f45c5cafacdc2ae999a91d1050f1
TAILSCALE_DIR="$MONITOR_DIR/bin/tailscale"
mkdir -p "$TAILSCALE_DIR"
echo '[render-build] fetching tailscale'
TAILSCALE_URL="https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_amd64.tgz"
TAILSCALE_TGZ="$TAILSCALE_DIR/tailscale.tgz"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL -o "$TAILSCALE_TGZ" "$TAILSCALE_URL"
else
  wget -q -O "$TAILSCALE_TGZ" "$TAILSCALE_URL"
fi
echo "${TAILSCALE_SHA256}  ${TAILSCALE_TGZ}" | sha256sum -c -
tar -xzf "$TAILSCALE_TGZ" -C "$TAILSCALE_DIR" --strip-components=1 "tailscale_${TAILSCALE_VERSION}_amd64/tailscale" "tailscale_${TAILSCALE_VERSION}_amd64/tailscaled"
rm -f "$TAILSCALE_TGZ"
chmod +x "$TAILSCALE_DIR/tailscale" "$TAILSCALE_DIR/tailscaled"

echo '[render-build] done'
