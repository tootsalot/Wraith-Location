#!/bin/bash
# Checks a change must pass before it is committed: unit tests and a renderer build.
# Runs from a fresh clone on Ubuntu, macOS or Git Bash. CI (build.yml) adds the
# native runtimes and installers on every OS; those take too long to run here.
set -u
cd "$(dirname "$0")/.."

failed=()

if [ ! -d node_modules ]; then
  echo "== npm ci"
  ELECTRON_SKIP_BINARY_DOWNLOAD="${ELECTRON_SKIP_BINARY_DOWNLOAD:-1}" npm ci --no-audit --no-fund || failed+=("npm ci")
fi

echo "== npm test"
npm test || failed+=("npm test")

echo "== npm run build"
npm run build || failed+=("npm run build")

if [ ${#failed[@]} -gt 0 ]; then
  echo "FAILED: ${failed[*]}"
  exit 1
fi
echo "All checks passed."
