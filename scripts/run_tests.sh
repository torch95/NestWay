#!/usr/bin/env bash
# Runs every TypeScript test (esbuild bundle -> node), tsc type-check, and Python server tests.
# Usage: npm test   (or)   bash scripts/run_tests.sh
set -u
cd "$(dirname "$0")/.."
NODE="${NODE:-$(command -v node || ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | tail -n 1)}"
export PATH="$(dirname "$NODE"):$PATH"
export PYTHONDONTWRITEBYTECODE=1
if [ -x ./node_modules/.bin/esbuild ]; then
  ESBUILD=./node_modules/.bin/esbuild
else
  ESBUILD=./node_modules/@esbuild/linux-x64/bin/esbuild
fi
OUT="${TMPDIR:-/tmp}/nra_tests"
mkdir -p "$OUT"
fail=0
if [ ! -f packages/skill/dist/cli.mjs ] || [ ! -f packages/skill/dist/mcp.mjs ]; then
  if "$NODE" packages/skill/scripts/build.mjs; then
    echo "[PASS] build @nestway/skill"
  else
    echo "[FAIL] build @nestway/skill"; fail=1
  fi
fi
if "$NODE" apps/web/api/scripts/build.mjs; then
  echo "[PASS] build apps/web/api"
else
  echo "[FAIL] build apps/web/api"; fail=1
fi
for f in test/*.test.ts; do
  name=$(basename "$f" .test.ts)
  if "$ESBUILD" "$f" --bundle --platform=node --target=node20 --log-level=warning --outfile="$OUT/$name.cjs" \
     && "$NODE" "$OUT/$name.cjs"; then
    echo "[PASS] $name"
  else
    echo "[FAIL] $name"; fail=1
  fi
done
if "$NODE" node_modules/typescript/bin/tsc --noEmit; then echo "[PASS] tsc --noEmit"; else echo "[FAIL] tsc"; fail=1; fi
if "$NODE" node_modules/typescript/bin/tsc -p packages/engine/tsconfig.json --noEmit; then echo "[PASS] tsc engine --noEmit"; else echo "[FAIL] tsc engine"; fail=1; fi
if "$NODE" node_modules/typescript/bin/tsc -p packages/agent/tsconfig.json --noEmit; then echo "[PASS] tsc agent --noEmit"; else echo "[FAIL] tsc agent"; fail=1; fi
if "$NODE" node_modules/typescript/bin/tsc -p packages/skill/tsconfig.json --noEmit; then echo "[PASS] tsc skill --noEmit"; else echo "[FAIL] tsc skill"; fail=1; fi
if "$NODE" node_modules/typescript/bin/tsc -p apps/web/api/tsconfig.json --noEmit; then echo "[PASS] tsc api --noEmit"; else echo "[FAIL] tsc api"; fail=1; fi
if "$NODE" node_modules/typescript/bin/tsc -p apps/web/api/tsconfig.test.json --noEmit; then echo "[PASS] tsc api test --noEmit"; else echo "[FAIL] tsc api test"; fail=1; fi
if py_out=$(PYTHONPATH=apps/web python3 -m unittest discover tests 2>&1); then
  echo "$py_out" | tail -n 3; echo "[PASS] python unittest"
else
  echo "$py_out" | tail -n 40; echo "[FAIL] python unittest"; fail=1
fi
exit $fail
