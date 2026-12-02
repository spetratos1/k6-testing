#!/usr/bin/env bash
# run.sh — run a TFE test suite end to end.
#
#   resolve+validate  ->  for each enabled (and tag-matched) scenario, in order:
#     fetch config archive -> startup guard -> run (executor or ladder) ->
#     build runs.csv -> teardown  ->  finally: roll up suite.json
#
# Usage:   TFE_TOKEN=xxx ./run.sh [suite.json]
#          TAGS="nightly" TFE_TOKEN=xxx ./run.sh config/examples/nightly-checks.json
#
# Secrets (env-var NAMES are in the suite; the secrets themselves are the env):
#   TFE_TOKEN         required; must be able to force-delete workspaces
#   <run_token_env>   optional; enables the ladder observer (cluster-wide depth)
#   ARTIFACTORY_TOKEN optional; bearer for fetching a configuration archive by URL
# TLS: prefer a real CA — export SSL_CERT_FILE=/path/to/private-ca.pem. Set
#      tfe.tls_no_verify in the suite only as a last resort.
# Requires: bash, k6, curl, openssl, sha256sum
#
# EARLY_STOP=1 (default) stops a ladder once the knee is confirmed one step past.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

SUITE_FILE="${1:-config/examples/nightly-checks.json}"
TAGS="${TAGS:-}"
EARLY_STOP="${EARLY_STOP:-1}"
# Keep in sync with lib/k6/summary.js RUN_CSV_HEADER.
RUN_CSV_HEADER='label,vu,seq,workspace,run_id,outcome,created_at,plan_queue_sec,plan_sec,apply_queue_sec,apply_sec,run_sec,timed_out,deleted,has_changes'

: "${TFE_TOKEN:?set TFE_TOKEN (a token that can force-delete workspaces)}"
[ -f "$SUITE_FILE" ] || { echo "no such suite file: $SUITE_FILE" >&2; exit 1; }
command -v k6 >/dev/null || { echo "k6 not found on PATH" >&2; exit 1; }

SUITE_DIR="$(cd "$(dirname "$SUITE_FILE")" && pwd)"
RUN_HEX="$(openssl rand -hex 2)"
mkdir -p results

# Resolve the framework script named by a scenario: relative to the suite file
# (format rule), falling back to the framework root for the built-in scripts.
resolve_script() {
  local s="$1"
  if [ -f "$SUITE_DIR/$s" ]; then echo "$SUITE_DIR/$s"
  elif [ -f "$ROOT_DIR/$s" ]; then echo "$ROOT_DIR/$s"
  else echo ""; fi
}

# Extract the per-run rows the VUs logged (marker "TFERUN,") into a CSV.
make_runs_csv() {
  local log="$1" out="$2"
  { echo "$RUN_CSV_HEADER"; sed -nE 's/.*msg="TFERUN,([^"]*)".*/\1/p' "$log" 2>/dev/null; } > "$out"
}

# ---- 1. resolve + validate --------------------------------------------------
echo ">> resolving $SUITE_FILE"
if ! k6 run resolve.js -e SUITE_FILE="$SUITE_FILE" -e RUN_HEX="$RUN_HEX" -e TAGS="$TAGS" \
      > "results/.resolve-${RUN_HEX}.log" 2>&1; then
  echo "validation failed:" >&2
  cat "results/.plan-${RUN_HEX}.validation.json" 2>/dev/null || cat "results/.resolve-${RUN_HEX}.log" >&2
  exit 1
fi
# shellcheck disable=SC1090
source "results/.plan-${RUN_HEX}.env"   # SUITE_ID, RESULT_ROOT, RUNNABLE_COUNT
echo ">> suite $SUITE_ID — $RUNNABLE_COUNT scenario(s) to run"

SCN_NAMES=()

# ---- run one ladder (reused per concurrency step) ---------------------------
run_ladder() {
  local name="$1" dir="$2" conc_csv="$3" rtb="$4" script="$5" log="$6"; shift 6
  local common=("$@")
  local steps_done=()
  IFS=',' read -r -a steps <<< "$conc_csv"

  for step in "${steps[@]}"; do
    echo "   step c=$step"
    set +e
    k6 run "${common[@]}" -e LADDER_STEP="$step" -e STEP_LABEL="$step" "$script" >> "$log" 2>&1
    set -e
    steps_done+=("$step")

    # Evaluate the knee over the steps so far; optionally stop once confirmed.
    k6 run "${common[@]}" -e MODE=eval -e STEP_LABELS="${steps_done[*]}" scripts/ladder-eval.js \
      > "$dir/eval.log" 2>&1 || true
    # shellcheck disable=SC1090
    [ -f "$dir/decision.env" ] && source "$dir/decision.env"
    if [ "$EARLY_STOP" = "1" ] && [ "${KNEE_CONFIRMED:-0}" = "1" ]; then
      echo "   knee confirmed at ${KNEE_CONCURRENCY:-?} (${KNEE_SIGNAL:-}); stopping ladder"
      break
    fi
  done

  # Optional return-to-baseline step (drift check).
  if [ "$rtb" != "-" ]; then
    echo "   return-to-baseline c=$rtb"
    set +e
    k6 run "${common[@]}" -e LADDER_STEP="$rtb" -e STEP_LABEL="baseline-return" "$script" >> "$log" 2>&1
    set -e
  fi

  # Merge the steps into the scenario summary.
  k6 run "${common[@]}" -e MODE=merge -e EARLY_STOP="$([ "${KNEE_CONFIRMED:-0}" = 1 ] && echo 1 || echo 0)" \
    -e STEP_LABELS="${steps_done[*]}" scripts/ladder-eval.js >> "$log" 2>&1 || true
}

# ---- 2. iterate scenarios in order -----------------------------------------
while IFS=$'\t' read -r IDX NAME TYPE SCRIPT CONC RTB; do
  [ -n "${NAME:-}" ] || continue
  DIR="$RESULT_ROOT/$NAME"
  LOG="$DIR/test.log"
  mkdir -p "$DIR"
  SCN_NAMES+=("$NAME")
  echo "== $NAME ($TYPE) =="

  SCRIPT_PATH="$(resolve_script "$SCRIPT")"
  [ -n "$SCRIPT_PATH" ] || { echo "   script not found: $SCRIPT (relative to suite file or framework root)"; continue; }

  # Config archive (if the scenario has one).
  # shellcheck disable=SC1090
  source "$DIR/fetch.env"   # CONFIG_URL / CONFIG_FILE / CONFIG_SHA256 / CONFIG_PRESENT
  TARBALL=""
  if [ "${CONFIG_PRESENT:-0}" = "1" ]; then
    TARBALL="$DIR/config.tar.gz"
    if [ -n "${CONFIG_URL:-}" ]; then
      curl -fsSL ${ARTIFACTORY_TOKEN:+-H "Authorization: Bearer $ARTIFACTORY_TOKEN"} -o "$TARBALL" "$CONFIG_URL"
    else
      cp "$SUITE_DIR/$CONFIG_FILE" "$TARBALL"
    fi
    if [ -n "${CONFIG_SHA256:-}" ]; then
      echo "$CONFIG_SHA256  $TARBALL" | sha256sum -c - >/dev/null \
        || { echo "   sha256 mismatch for $NAME archive" >&2; exit 1; }
    fi
  fi

  COMMON=(-e EFFECTIVE="$DIR/effective.json" -e SCENARIO_NAME="$NAME" -e RESULT_DIR="$DIR" -e SUITE_ID="$SUITE_ID")
  [ -n "$TARBALL" ] && COMMON+=(-e TARBALL_PATH="$TARBALL")

  # Startup guard — fatal if another run's workspaces are lingering.
  k6 run "${COMMON[@]}" -e MODE=guard cleanup.js > "$DIR/guard.log" 2>&1 \
    || { echo "   guard failed (see $DIR/guard.log)"; exit 1; }

  if [ "$TYPE" = "ladder" ]; then
    run_ladder "$NAME" "$DIR" "$CONC" "$RTB" "$SCRIPT_PATH" "$LOG" "${COMMON[@]}"
  else
    set +e
    k6 run "${COMMON[@]}" "$SCRIPT_PATH" >> "$LOG" 2>&1
    rc=$?
    set -e
    [ "$rc" -eq 0 ] || echo "   $NAME exited non-zero ($rc) — see $LOG"
  fi

  make_runs_csv "$LOG" "$DIR/runs.csv"

  # Teardown (best effort; the next run's guard also catches leftovers).
  k6 run "${COMMON[@]}" -e MODE=cleanup cleanup.js >> "$DIR/cleanup.log" 2>&1 || true
done < "$RESULT_ROOT/plan.tsv"

# ---- 3. suite index ---------------------------------------------------------
k6 run -e RESULT_ROOT="$RESULT_ROOT" -e SUITE_ID="$SUITE_ID" -e SCENARIOS="${SCN_NAMES[*]}" \
  scripts/suite-index.js > "$RESULT_ROOT/index.log" 2>&1 || true

rm -f "results/.plan-${RUN_HEX}.env" "results/.plan-${RUN_HEX}.validation.json" "results/.resolve-${RUN_HEX}.log"
echo ">> done -> $RESULT_ROOT/suite.json"
