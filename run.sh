#!/usr/bin/env bash
#
# run.sh — run a suite's scenarios, in order, end to end.
#
#   ./run.sh <suite.json> [scenario]
#
# Resolves and validates the suite, then runs each runnable scenario in array
# order. An executor scenario runs once; a ladder scenario runs once per
# concurrency step (plus its return-to-baseline). Each scenario fetches its
# config archive, guards against leftover workspaces, runs into
# results/<run-id>/<scenario>/, assembles runs.csv, and tears its workspaces
# down. Finally writes results/<run-id>/suite.json. Naming a scenario runs just
# that one. Exits non-zero if any scenario failed.
#
# Requires: k6, bash (3.2+), curl, openssl, tar, and sha256sum or shasum.
# Env:
#   TFE_TOKEN          required; create/queue-plan/apply/delete rights.
#   TAGS               optional; restrict runnable scenarios by tag.
#   TARBALL_PATH       optional; use this archive for every scenario instead of theirs.
#   ARTIFACTORY_TOKEN  optional; bearer for fetching a configuration url.
#   KEEP=1             leave workspaces in place (skip teardown).
#   ALLOW_FOREIGN=1    run even if another run's workspaces are present.
#   EARLY_STOP=0       run every ladder step instead of stopping once the knee is
#                      confirmed (default: stop early).
#   OBSERVE=0          don't sample achieved concurrency during ladder steps
#                      (default: sample).
#   OBSERVE_MODE       admin | org | auto (default auto: admin if available, else org).
#   OBSERVE_INTERVAL   sampling interval, e.g. 2s (default 2s).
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

# ---- per-scenario helpers (set/use SCRIPT_ABS, ARCHIVE; read CONFIG_*/LADDER_*) ----

resolve_script() {   # $1=script path from the plan -> SCRIPT_ABS
  if [ -f "$SUITE_DIR/$1" ]; then SCRIPT_ABS="$SUITE_DIR/$1"
  elif [ -f "$ROOT_DIR/$1" ]; then SCRIPT_ABS="$ROOT_DIR/$1"
  else return 1; fi
}

# Resolve the config archive -> ARCHIVE. Uses CONFIG_* already sourced from the
# scenario's _scn env. Override, else url/file, else the bundled workload/hello.
fetch_archive() {    # $1=dir
  local dir="$1"
  ARCHIVE="${TARBALL_PATH:-}"
  if [ -z "$ARCHIVE" ]; then
    if [ "${CONFIG_PRESENT:-0}" = "1" ] && [ -n "${CONFIG_URL:-}" ]; then
      ARCHIVE="$dir/config.tar.gz"
      curl -fsSL ${ARTIFACTORY_TOKEN:+-H "Authorization: Bearer $ARTIFACTORY_TOKEN"} -o "$ARCHIVE" "$CONFIG_URL"
    elif [ "${CONFIG_PRESENT:-0}" = "1" ] && [ -n "${CONFIG_FILE:-}" ]; then
      local src="$SUITE_DIR/$CONFIG_FILE"
      if [ -d "$src" ]; then ARCHIVE="$dir/config.tar.gz"; tar -czf "$ARCHIVE" -C "$src" .; else ARCHIVE="$src"; fi
    else
      ARCHIVE="$dir/config.tar.gz"; tar -czf "$ARCHIVE" -C "$ROOT_DIR/workload/hello" .
    fi
  fi
  [ -z "${CONFIG_SHA256:-}" ] || sha256_check "$CONFIG_SHA256" "$ARCHIVE"
}

guard() {            # $1=name $2=dir
  k6 run cleanup.js -e SUITE_FILE="$SUITE_ABS" -e SUITE_ID="$SUITE_ID" -e SCENARIO="$1" \
    -e RESULT_DIR="$2" -e MODE=guard >"$2/guard.log" 2>&1
}

teardown() {         # $1=name $2=dir
  if [ "${KEEP:-0}" = "1" ]; then echo "   KEEP=1 — leaving workspaces"; return; fi
  k6 run cleanup.js -e SUITE_FILE="$SUITE_ABS" -e SUITE_ID="$SUITE_ID" -e SCENARIO="$1" \
    -e RESULT_DIR="$2" -e MODE=cleanup >>"$2/cleanup.log" 2>&1 || true
}

runs_csv() {         # $1=log $2=out
  {
    echo 'scenario,vu,seq,workspace,run_id,outcome,has_changes,plan_queue_sec,plan_sec,apply_queue_sec,apply_sec,run_sec,timed_out,deleted'
    grep -oE 'TFERUN,[^ ]+' "$1" 2>/dev/null | sed 's/^TFERUN,//' || true
  } > "$2"
}

# Common setup for a scenario: result dir, script, archive, guard. Returns 1 if
# the scenario can't start. On success sets DIR, LOG, SCRIPT_ABS, ARCHIVE.
begin_scenario() {   # $1=name $2=script
  DIR="$RESULT_ROOT_ABS/$1"; LOG="$DIR/test.log"
  mkdir -p "$DIR"
  resolve_script "$2" || { echo "   script not found: $2" >&2; return 1; }
  # shellcheck disable=SC1090
  source "results/_scn-${RUN_HEX}-$1.env"   # CONFIG_* and LADDER_*
  fetch_archive "$DIR" || { echo "   archive sha256 mismatch" >&2; return 1; }
  guard "$1" "$DIR" || { echo "   startup guard failed:" >&2; tail -n 3 "$DIR/guard.log" >&2; return 1; }
}

run_exec() {         # $1=name $2=script
  echo "== $1 =="
  begin_scenario "$1" "$2" || { SUITE_FAILED=1; return; }
  set +e
  k6 run "$SCRIPT_ABS" -e SUITE_FILE="$SUITE_ABS" -e SCENARIO_NAME="$1" -e SUITE_ID="$SUITE_ID" \
    -e RESULT_DIR="$DIR" -e TARBALL_PATH="$ARCHIVE" >>"$LOG" 2>&1
  local rc=$?
  set -e
  [ "$rc" -eq 0 ] || { echo "   scenario exited non-zero ($rc) — see $LOG" >&2; SUITE_FAILED=1; }
  runs_csv "$LOG" "$DIR/runs.csv"
  teardown "$1" "$DIR"
  RAN+=("$1")
}

run_ladder_step() {  # $1=name $2=step $3=label
  echo "   step c=$2 ($3)"
  # Sample achieved concurrency alongside the load (a separate 1-VU k6 process).
  # It derives its own window from dwell+gracefulStop, so it drains with the step.
  local obs_pid=""
  if [ "${OBSERVE:-1}" = "1" ] && [ -f "$ROOT_DIR/scripts/observer.js" ]; then
    k6 run "$ROOT_DIR/scripts/observer.js" -e SUITE_FILE="$SUITE_ABS" -e SCENARIO_NAME="$1" \
      -e SUITE_ID="$SUITE_ID" -e RESULT_DIR="$DIR" -e STEP_LABEL="$3" -e STEP="$2" \
      ${OBSERVE_MODE:+-e OBSERVE_MODE="$OBSERVE_MODE"} ${OBSERVE_INTERVAL:+-e OBSERVE_INTERVAL="$OBSERVE_INTERVAL"} \
      >>"$DIR/observe-$3.log" 2>&1 &
    obs_pid=$!
  fi
  set +e
  k6 run "$SCRIPT_ABS" -e SUITE_FILE="$SUITE_ABS" -e SCENARIO_NAME="$1" -e SUITE_ID="$SUITE_ID" \
    -e RESULT_DIR="$DIR" -e TARBALL_PATH="$ARCHIVE" -e LADDER_STEP="$2" -e STEP_LABEL="$3" >>"$LOG" 2>&1
  local rc=$?
  [ -n "$obs_pid" ] && wait "$obs_pid" 2>/dev/null
  set -e
  [ "$rc" -eq 0 ] || { echo "   step $3 exited non-zero ($rc) — see $LOG" >&2; SUITE_FAILED=1; }
}

run_ladder() {       # $1=name $2=script
  echo "== $1 (ladder) =="
  begin_scenario "$1" "$2" || { SUITE_FAILED=1; return; }
  [ -n "${LADDER_CONCURRENCY:-}" ] || { echo "   no concurrency steps" >&2; SUITE_FAILED=1; return; }
  local done_steps="" step
  for step in $LADDER_CONCURRENCY; do
    run_ladder_step "$1" "$step" "$step"
    done_steps="${done_steps:+$done_steps }$step"
    if [ "${EARLY_STOP:-1}" = "1" ]; then
      KNEE_CONFIRMED=0
      k6 run ladder-merge.js -e SUITE_FILE="$SUITE_ABS" -e SCENARIO_NAME="$1" -e SUITE_ID="$SUITE_ID" \
        -e RESULT_DIR="$DIR" -e STEP_LABELS="$done_steps" -e MODE=eval >>"$LOG" 2>&1 || true
      # shellcheck disable=SC1090
      source "$DIR/decision.env" 2>/dev/null || true
      if [ "${KNEE_CONFIRMED:-0}" = "1" ]; then
        echo "   knee confirmed at ${KNEE_CONCURRENCY:-?} (${KNEE_SIGNAL:-}); stopping ladder early"
        break
      fi
    fi
  done
  [ -z "${LADDER_RETURN:-}" ] || run_ladder_step "$1" "$LADDER_RETURN" "baseline-return"
  # Fold the steps that ran into one ladder summary.json (knee analysis).
  k6 run ladder-merge.js -e SUITE_FILE="$SUITE_ABS" -e SCENARIO_NAME="$1" -e SUITE_ID="$SUITE_ID" \
    -e RESULT_DIR="$DIR" -e STEP_LABELS="$done_steps" -e MODE=merge >>"$LOG" 2>&1 \
    || echo "   ladder merge failed — per-step files remain in $DIR" >&2
  runs_csv "$LOG" "$DIR/runs.csv"
  teardown "$1" "$DIR"
  RAN+=("$1")
}

# 2. Loop the scenarios in order.
for line in "${PLAN[@]}"; do
  [ -n "$line" ] || continue
  NAME="$(printf '%s' "$line" | cut -f1)"
  TYPE="$(printf '%s' "$line" | cut -f2)"
  SCRIPT="$(printf '%s' "$line" | cut -f3)"
  case "$TYPE" in
    exec)   run_exec "$NAME" "$SCRIPT" ;;
    ladder) run_ladder "$NAME" "$SCRIPT" ;;
    *)      echo "== $NAME ($TYPE) == skipped — unknown scenario type"; SKIPPED+=("$NAME") ;;
  esac
done

# 3. Roll the per-scenario results up into suite.json.
k6 run suite-index.js -e RESULT_ROOT="$RESULT_ROOT_ABS" -e SUITE_ID="$SUITE_ID" \
  -e SCENARIOS="${RAN[*]:-}" -e SKIPPED="${SKIPPED[*]:-}" >>"$RESULT_ROOT_ABS/index.log" 2>&1 || true

echo ">> done -> $RESULT_ROOT_ABS/suite.json"
exit "$SUITE_FAILED"
