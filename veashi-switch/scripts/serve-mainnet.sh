#!/usr/bin/env bash
# For the mainnet e2e project: builds the mainnet-mode app (`vite build --mode mainnet`) into dist-mainnet (never dist/,
# which serve-critique.sh serves) and serves it with `vite preview` on 127.0.0.1:$MAINNET_WEB_PORT until SIGTERM/SIGINT.
# No devnet, no RPC and no public/mainnet.json is needed: the e2e specs serve /mainnet.json themselves, and nothing
# here touches a network.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP="$(cd "$HERE/.." && pwd)"
REPO="$(cd "$APP/.." && pwd)"
bin() {
  if [[ -x "$APP/node_modules/.bin/$1" ]]; then echo "$APP/node_modules/.bin/$1"; else echo "$REPO/node_modules/.bin/$1"; fi
}

: "${MAINNET_WEB_PORT:?set MAINNET_WEB_PORT to the port the mainnet app should be served on}"
cd "$APP"
echo "[serve-mainnet] building the mainnet app into dist-mainnet" >&2
"$(bin vite)" build --mode mainnet --outDir dist-mainnet --emptyOutDir
echo "[serve-mainnet] serving http://127.0.0.1:$MAINNET_WEB_PORT" >&2
exec "$(bin vite)" preview --outDir dist-mainnet --host 127.0.0.1 --port "$MAINNET_WEB_PORT" --strictPort
