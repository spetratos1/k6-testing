#!/usr/bin/env bash
#
# run.sh — run a suite's scenarios, in order, end to end.
#
#   ./run.sh <suite.json> [scenario]
#
# Resolves and validates the suite, then runs each runnable scenario in array
# order: fetch its config archive, guard against leftover workspaces, run it into
# results/<run-id>/<scenario>/, assemble runs.csv, tear its workspaces down.
# Finally writes results/<run-id>/suite.json. Naming a scenario runs just that
# one. Exits non-zero if any scenario failed.
#
# Requires: k6, bash (3.2+), curl, openssl, tar, and sha256sum or shasum.
# Env:
#   TFE_TOKEN          required; create/queue-plan/apply/delete rights.
#   TAGS               optional; restrict runnable scenarios by tag.
#   TARBALL_PATH       optional; use this archive for every scenario instead of theirs.
#   ARTIFACTORY_TOKEN  optional; bearer for fetching a configuration url.
#   KEEP=1             leave workspaces in place (skip teardown).
#   ALLOW_FOREIGN=1    run even if another run's workspaces are present.
set -euo pipefail

die() { echo "run.sh: $*" >&2; exit 1; }

# Verify a file's sha256 (hex) portably: sha256sum (Linux) or shasum -a 256 (macOS).
sha256_check() {
  local expected="$1" file="$2" actual
  if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$file" | cut -d' ' -f1)"
  elif command -v shasum >/dev/null 2>&1; then actual="$(shasum -a 256 "$file" | cut -d' ' -f1)"
  else echo "run.sh: no sha256sum or shasum to verify the archive" >&2; return 1; fi
  [ "$actual" = "$expected" ]
}

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

SUITE_FILE="${1:-}"
WANT_SCENARIO="${2:-}"
[ -n "$SUITE_FILE" ] || die "usage: ./run.sh <suite.json> [scenario]"
[ -f "$SUITE_FILE" ] || die "no such suite file: $SUITE_FILE"
: "${TFE_TOKEN:?set TFE_TOKEN (create/queue-plan/apply/delete rights)}"
command -v k6 >/dev/null || die "k6 not found on PATH"

SUITE_ABS="$(cd "$(dirname "$SUITE_FILE")" && pwd)/$(basename "$SUITE_FILE")"
SUITE_DIR="$(dirname "$SUITE_ABS")"
RUN_HEX="$(openssl rand -hex 2)"
mkdir -p results
trap 'rm -f results/_run-${RUN_HEX}.env results/_plan-${RUN_HEX}.tsv results/_scn-${RUN_HEX}-*.env results/_validation-${RUN_HEX}.json results/_resolve-${RUN_HEX}.log' EXIT

# 1. Resolve + validate.
if ! k6 run resolve.js -e SUITE_FILE="$SUITE_ABS" -e RUN_HEX="$RUN_HEX" -e TAGS="${TAGS:-}" \
      >"results/_resolve-${RUN_HEX}.log" 2>&1; then
  echo "suite is invalid:" >&2
  cat "results/_validation-${RUN_HEX}.json" 2>/dev/null || cat "results/_resolve-${RUN_HEX}.log" >&2
  exit 1
fi
# shellcheck disable=SC1090
source "results/_run-${RUN_HEX}.env"   # SUITE_ID, RESULT_ROOT, RUNNABLE_COUNT
[ "${RUNNABLE_COUNT:-0}" -gt 0 ] || die "no runnable scenarios (check enabled / TAGS)"

RESULT_ROOT_ABS="$ROOT_DIR/$RESULT_ROOT"
mkdir -p "$RESULT_ROOT_ABS"
echo ">> $SUITE_ID — $RUNNABLE_COUNT runnable scenario(s)"

# Which scenarios to run: a named one, or all runnable in array order.
# (Read loop rather than mapfile, so this works on bash 3.2 / macOS.)
PLAN=()
while IFS= read -r line || [ -n "$line" ]; do
  [ -n "$line" ] && PLAN+=("$line")
done < "results/_plan-${RUN_HEX}.tsv"
if [ -n "$WANT_SCENARIO" ]; then
  SELECTED=()
  for line in "${PLAN[@]}"; do [ "$(printf '%s' "$line" | cut -f1)" = "$WANT_SCENARIO" ] && SELECTED=("$line"); done
  [ "${#SELECTED[@]}" -gt 0 ] || die "scenario \"$WANT_SCENARIO\" is not runnable in this suite"
  PLAN=("${SELECTED[@]}")
fi

RAN=()
SKIPPED=()
SUITE_FAILED=0

# Run one executor scenario: archive -> guard -> run -> runs.csv -> teardown.
run_scenario() {
  local name="$1" script="$2"
  local dir="$RESULT_ROOT_ABS/$name" log
  mkdir -p "$dir"
  log="$dir/test.log"
  echo "== $name =="

  local script_abs
  if [ -f "$SUITE_DIR/$script" ]; then script_abs="$SUITE_DIR/$script"
  elif [ -f "$ROOT_DIR/$script" ]; then script_abs="$ROOT_DIR/$script"
  else echo "   script not found: $script" >&2; SUITE_FAILED=1; return; fi

  # Config archive: override, else the scenario's url/file, else bundled workload/hello.
  # shellcheck disable=SC1090
  source "results/_scn-${RUN_HEX}-${name}.env"   # CONFIG_URL/FILE/SHA256/PRESENT
  local tarball="${TARBALL_PATH:-}"
  if [ -z "$tarball" ]; then
    if [ "${CONFIG_PRESENT:-0}" = "1" ] && [ -n "${CONFIG_URL:-}" ]; then
      tarball="$dir/config.tar.gz"
      curl -fsSL ${ARTIFACTORY_TOKEN:+-H "Authorization: Bearer $ARTIFACTORY_TOKEN"} -o "$tarball" "$CONFIG_URL"
    elif [ "${CONFIG_PRESENT:-0}" = "1" ] && [ -n "${CONFIG_FILE:-}" ]; then
      local src="$SUITE_DIR/$CONFIG_FILE"
      if [ -d "$src" ]; then tarball="$dir/config.tar.gz"; tar -czf "$tarball" -C "$src" .; else tarball="$src"; fi
    else
      tarball="$dir/config.tar.gz"; tar -czf "$tarball" -C "$ROOT_DIR/workload/hello" .
    fi
  fi
  if [ -n "${CONFIG_SHA256:-}" ]; then
    sha256_check "$CONFIG_SHA256" "$tarball" || { echo "   archive sha256 mismatch" >&2; SUITE_FAILED=1; return; }
  fi

  # Guard against another run's leftover workspaces (per scenario, as orgs can differ).
  if ! k6 run cleanup.js -e SUITE_FILE="$SUITE_ABS" -e SUITE_ID="$SUITE_ID" -e SCENARIO="$name" \
        -e RESULT_DIR="$dir" -e MODE=guard >"$dir/guard.log" 2>&1; then
    echo "   startup guard failed:" >&2; tail -n 3 "$dir/guard.log" >&2; SUITE_FAILED=1; return
  fi

  set +e
  k6 run "$script_abs" \
    -e SUITE_FILE="$SUITE_ABS" -e SCENARIO_NAME="$name" -e SUITE_ID="$SUITE_ID" \
    -e RESULT_DIR="$dir" -e TARBALL_PATH="$tarball" \
    >>"$log" 2>&1
  local rc=$?
  set -e
  [ "$rc" -eq 0 ] || { echo "   scenario exited non-zero ($rc) — see $log" >&2; SUITE_FAILED=1; }

  {
    echo 'scenario,vu,seq,workspace,run_id,outcome,has_changes,plan_queue_sec,plan_sec,apply_queue_sec,apply_sec,run_sec,timed_out,deleted'
    grep -oE 'TFERUN,[^ ]+' "$log" 2>/dev/null | sed 's/^TFERUN,//' || true
  } > "$dir/runs.csv"

  if [ "${KEEP:-0}" = "1" ]; then
    echo "   KEEP=1 — leaving workspaces"
  else
    k6 run cleanup.js -e SUITE_FILE="$SUITE_ABS" -e SUITE_ID="$SUITE_ID" -e SCENARIO="$name" \
      -e RESULT_DIR="$dir" -e MODE=cleanup >>"$dir/cleanup.log" 2>&1 || true
  fi
  RAN+=("$name")
}

# 2. Loop the scenarios in order.
for line in "${PLAN[@]}"; do
  [ -n "$line" ] || continue
  NAME="$(printf '%s' "$line" | cut -f1)"
  TYPE="$(printf '%s' "$line" | cut -f2)"
  SCRIPT="$(printf '%s' "$line" | cut -f3)"
  if [ "$TYPE" != "exec" ]; then
    echo "== $NAME ($TYPE) == skipped — only executor scenarios are supported here"
    SKIPPED+=("$NAME")
    continue
  fi
  run_scenario "$NAME" "$SCRIPT"
done

# 3. Roll the per-scenario results up into suite.json.
k6 run suite-index.js -e RESULT_ROOT="$RESULT_ROOT_ABS" -e SUITE_ID="$SUITE_ID" \
  -e SCENARIOS="${RAN[*]:-}" -e SKIPPED="${SKIPPED[*]:-}" >>"$RESULT_ROOT_ABS/index.log" 2>&1 || true

echo ">> done -> $RESULT_ROOT_ABS/suite.json"
exit "$SUITE_FAILED"
