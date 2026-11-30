#!/usr/bin/env bash
# One command that checks everything, and prints a short table instead of pages of output.
#
#   scripts/verify.sh          full run (about 6 minutes): typecheck, every unit suite, the C# stage client (when dotnet is installed),
#                              the web build, the mockup smoke test,
#                              the three end-to-end scripts (real daemon processes, real Chromium), orphaned terminal hosts
#   scripts/verify.sh quick    typecheck and the unit suites (and the C# client when dotnet is installed, the migration
#                              script test when pwsh is installed) only (about 1 to 2 minutes)
#
# Details go to .verify.log (git-ignored). Linux, macOS or Git Bash. The end-to-end scripts need Playwright's Chromium
# (npx playwright install chromium) and are run one at a time on purpose: they start daemons on random ports.
set -u
cd "$(dirname "$0")/.." || exit 2
LOG="$PWD/.verify.log"
MODE="${1:-full}"
: > "$LOG"
FAIL=0

row() { printf '%-14s %s\n' "$1" "$2"; }
step() { echo "=== $1 ($(date +%T))" >> "$LOG"; }

run() { # run <name> <command...>
  local name="$1"
  shift
  step "$name"
  if "$@" >> "$LOG" 2>&1; then row "$name" PASS; else row "$name" FAIL; FAIL=1; fi
}

e2e() { # e2e <name> <script> : counts the PASS and FAIL lines the script prints
  local name="$1" script="$2" out rc=0
  out="$(mktemp)"
  step "$name"
  node "$script" > "$out" 2>&1 || rc=1
  cat "$out" >> "$LOG"
  local p f
  p=$(grep -c '^PASS' "$out")
  f=$(grep -c '^FAIL' "$out")
  rm -f "$out"
  if [ "$rc" -eq 0 ]; then row "$name" "PASS ($p checks)"; else row "$name" "FAIL ($p passed, $f failed; see .verify.log)"; FAIL=1; fi
}

run typecheck pnpm -r typecheck
# ESLint: errors fail the run; warnings are only counted (the rules start as warnings, see eslint.config.js).
LINT_START=$(wc -l < "$LOG")
run lint pnpm exec eslint .
row "  lint warnings" "$(tail -n +$((LINT_START + 1)) "$LOG" | grep -cE ' warning ')"
run unit pnpm test
# the web package is not in `pnpm -r test` (no test script): run its vitest suite on its own
run unit-web pnpm --filter @ai-assistant/web exec vitest run
# per-package test counts, from the log (shared, agent-core, stage-core, daemon, then web)
UNIT=$(grep -E 'Tests +[0-9]+ passed' "$LOG" | sed -E 's/.*Tests +([0-9]+) passed.*/\1/' | awk '{s+=$1; n=n" "$1} END{print s" (" n " )"}')
row "  unit tests" "$UNIT"

# the C# stage client for Unity (unity/Packages/com.mira.stage): needs the .NET 8 SDK, and node for its live tests, which
# start the real daemon; skipped, not failed, on a machine without dotnet
if command -v dotnet > /dev/null 2>&1; then
  run unity-stage dotnet test unity/Packages/com.mira.stage/Tests~/Tests/Mira.Stage.Tests.csproj -nologo -v q
  CS=$(grep -E '(Passed|Failed)! ' "$LOG" | tail -1 | sed -E 's/.*Total: *([0-9]+).*/\1/')
  row "  c# tests" "${CS:-?}"
else
  row "unity-stage" "SKIP (no dotnet SDK: the C# client tests did not run)"
fi

# the migration script (scripts/migrate.ps1) against throwaway clones: needs PowerShell 7 (pwsh); skipped without it
if command -v pwsh > /dev/null 2>&1; then
  MIG="$(mktemp)"
  step migrate
  if POWERSHELL_TELEMETRY_OPTOUT=1 pwsh -NoProfile -File scripts/test-migrate.ps1 > "$MIG" 2>&1; then row migrate "PASS ($(grep -c '^PASS' "$MIG") checks)"; else row migrate "FAIL (see .verify.log)"; FAIL=1; fi
  cat "$MIG" >> "$LOG"
  rm -f "$MIG"
else
  row "migrate" "SKIP (no pwsh: the migration script test did not run)"
fi

# the autostart script (scripts/autostart.ps1): reads its dry-run output only, registers nothing; needs powershell.exe or pwsh
AUTO_PS=""
for c in pwsh powershell.exe; do if command -v "$c" > /dev/null 2>&1; then AUTO_PS="$c"; break; fi; done
if [ -n "$AUTO_PS" ]; then
  AUT="$(mktemp)"
  step autostart
  if POWERSHELL_TELEMETRY_OPTOUT=1 "$AUTO_PS" -NoProfile -ExecutionPolicy Bypass -File scripts/test-autostart.ps1 > "$AUT" 2>&1; then if grep -q '^SKIP' "$AUT"; then row autostart "SKIP (not Windows)"; else row autostart "PASS ($(grep -c '^PASS' "$AUT") checks)"; fi; else row autostart "FAIL (see .verify.log)"; FAIL=1; fi
  cat "$AUT" >> "$LOG"
  rm -f "$AUT"
else
  row "autostart" "SKIP (no PowerShell: the autostart script test did not run)"
fi

if [ "$MODE" != "quick" ]; then
  run build pnpm --filter @ai-assistant/web build
  run bundle pnpm --filter @ai-assistant/web check:bundle

  # the mockup smoke test needs a preview server
  step "smoke"
  ( cd apps/web && exec node node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4173 --strictPort >> "$LOG" 2>&1 ) &
  PREVIEW=$!
  for _ in $(seq 1 60); do (echo > /dev/tcp/127.0.0.1/4173) 2>/dev/null && break; sleep 0.5; done
  BASE_URL=http://127.0.0.1:4173 SHOTS_DIR=./screenshots e2e smoke apps/web/scripts/smoke.mjs
  kill "$PREVIEW" 2>/dev/null

  e2e e2e-daemon apps/web/scripts/e2e-daemon.mjs
  e2e e2e-terminal apps/web/scripts/e2e-terminal.mjs
  e2e e2e-stage apps/web/scripts/e2e-stage.mjs
  e2e e2e-voice apps/web/scripts/e2e-voice.mjs
  e2e e2e-brain apps/web/scripts/e2e-brain.mjs

  if [ "$(uname -s)" = "Linux" ]; then
    N=$(ps -eo pid,args | grep -c '[p]tyHost')
    if [ "$N" -eq 0 ]; then row "orphan hosts" "PASS (none left behind)"; else row "orphan hosts" "FAIL ($N PTY host processes still running)"; FAIL=1; fi
  fi

  # Plan phase 3: no Atlas sidecar (a python process running atlas_sidecar.py) may outlive the runs above. It would hold
  # Atlas's single-instance lock and its database, so Atlas.exe would refuse to open. Python processes only: never this shell.
  case "$(uname -s)" in
    Linux|Darwin) A=$(ps -eo args | grep -i 'python' | grep -c '[a]tlas_sidecar\.py') ;;
    MINGW*|MSYS*|CYGWIN*)
      A=$(powershell.exe -NoProfile -NonInteractive -Command "@(Get-CimInstance Win32_Process -Filter \"Name LIKE 'python%'\" | Where-Object { \$_.CommandLine -like '*atlas_sidecar.py*' }).Count" 2>/dev/null | tr -d '\r[:space:]')
      ;;
    *) A="" ;;
  esac
  if [ -z "$A" ]; then row "orphan atlas" "SKIP (cannot list processes here)"
  elif [ "$A" -eq 0 ]; then row "orphan atlas" "PASS (no Atlas sidecar left behind)"
  else row "orphan atlas" "FAIL ($A atlas_sidecar.py python processes still running)"; FAIL=1; fi
fi

echo
if [ "$FAIL" -eq 0 ]; then echo "ALL GREEN (log: .verify.log)"; else echo "SOMETHING FAILED (log: .verify.log)"; fi
exit "$FAIL"
