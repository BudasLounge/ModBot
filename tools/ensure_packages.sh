#!/usr/bin/env bash
# Run by modbot.service before each start. Installs packages only when
# package-lock.json or the Node version has changed since the last install.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

marker=node_modules/.modbot-installed
wanted="$(node -v) $(sha256sum package-lock.json | cut -d' ' -f1)"

if [[ -f $marker && "$(cat "$marker")" == "$wanted" ]]; then
    exit 0
fi

echo "[ensure_packages] Installing packages with Node $(node -v)..."
npm ci --prefer-offline --no-audit --no-fund
echo "$wanted" > "$marker"
echo "[ensure_packages] Packages are up to date."
