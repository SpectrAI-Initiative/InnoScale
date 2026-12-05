#!/usr/bin/env bash
# Keep image node_modules: only refresh mutable source/config from the bind mount at /src.
set -euo pipefail
if [[ -d /src ]]; then
  # Live host tree is mounted at /src; overlay onto /app without touching node_modules.
  for path in src scripts drizzle config public plugins \
    package.json package-lock.json \
    tsconfig.json tsconfig.admin-cli.json next.config.ts \
    eslint.config.mjs vitest.config.ts components.json \
    drizzle.config.ts postcss.config.mjs; do
    if [[ -e "/src/$path" ]]; then
      rm -rf "/app/$path"
      cp -a "/src/$path" "/app/$path"
    fi
  done
fi
exec bash -lc "$*"
