#!/usr/bin/env bash
#
# run.sh — run one scenario from a suite file, end to end.
#
#   ./run.sh <suite.json> [scenario]
#
# Resolves and validates the suite, fetches the scenario's config archive,
# guards against leftover workspaces, runs the scenario, assembles runs.csv, and
# tears its workspaces down. If no scenario is named, the first runnable one runs.
#
# Requires: k6, bash, curl, sha256sum, openssl, tar.
# Env:
#   TFE_TOKEN          required; create/queue-plan/apply/delete rights.
#   TAGS               optional; restrict runnable scenarios by tag.
#   TARBALL_PATH       optional; use this archive instead of the scenario's.
#   ARTIFACTORY_TOKEN  optional; bearer for fetching a configuration url.
#   KEEP=1             leave the scenario's workspaces in place (skip teardown).
#   ALLOW_FOREIGN=1    run even if another run's workspaces are present.
set -euo pipefail

die() { echo "run.sh: $*" >&2; exit 1; }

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
[ "${RUNNABLE_COUNT:-0}" -gt 0 ] || die "no runnable scenarios (check enabled/TAGS)"

# 2. Pick the scenario.
if [ -n "$WANT_SCENARIO" ]; then
  LINE="$(awk -F'\t' -v n="$WANT_SCENARIO" '$1==n {print; exit}' "results/_plan-${RUN_HEX}.tsv")"
  [ -n "$LINE" ] || die "scenario \"$WANT_SCENARIO\" is not runnable in this suite"
else
  LINE="$(head -n1 "results/_plan-${RUN_HEX}.tsv")"
fi
NAME="$(printf '%s' "$LINE" | cut -f1)"
TYPE="$(printf '%s' "$LINE" | cut -f2)"
SCRIPT="$(printf '%s' "$LINE" | cut -f3)"
[ "$TYPE" = "exec" ] || die "scenario \"$NAME\" is a $TYPE scenario; this runner handles executor scenarios"

# Resolve the script path: relative to the suite file, else the framework root.
if [ -f "$SUITE_DIR/$SCRIPT" ]; then SCRIPT_ABS="$SUITE_DIR/$SCRIPT"
elif [ -f "$ROOT_DIR/$SCRIPT" ]; then SCRIPT_ABS="$ROOT_DIR/$SCRIPT"
else die "script not found: $SCRIPT"; fi

RESULT_DIR="$ROOT_DIR/$RESULT_ROOT/$NAME"
mkdir -p "$RESULT_DIR"
LOG="$RESULT_DIR/test.log"
echo ">> $SUITE_ID / $NAME"

# 3. Config archive: explicit override, else the scenario's url/file, else the
#    bundled workload/hello (packaged on the fly — tar, since k6 can't).
# shellcheck disable=SC1090
source "results/_scn-${RUN_HEX}-${NAME}.env"   # CONFIG_URL/FILE/SHA256/PRESENT
TARBALL="${TARBALL_PATH:-}"
if [ -z "$TARBALL" ]; then
  if [ "${CONFIG_PRESENT:-0}" = "1" ] && [ -n "${CONFIG_URL:-}" ]; then
    TARBALL="$RESULT_DIR/config.tar.gz"
    curl -fsSL ${ARTIFACTORY_TOKEN:+-H "Authorization: Bearer $ARTIFACTORY_TOKEN"} -o "$TARBALL" "$CONFIG_URL"
  elif [ "${CONFIG_PRESENT:-0}" = "1" ] && [ -n "${CONFIG_FILE:-}" ]; then
    SRC="$SUITE_DIR/$CONFIG_FILE"
    if [ -d "$SRC" ]; then TARBALL="$RESULT_DIR/config.tar.gz"; tar -czf "$TARBALL" -C "$SRC" .
    else TARBALL="$SRC"; fi
  else
    TARBALL="$RESULT_DIR/config.tar.gz"
    tar -czf "$TARBALL" -C "$ROOT_DIR/workload/hello" .
  fi
fi
if [ -n "${CONFIG_SHA256:-}" ]; then
  echo "$CONFIG_SHA256  $TARBALL" | sha256sum -c - >/dev/null || die "archive sha256 mismatch for \"$NAME\""
fi

# 4. Guard against another run's leftover workspaces (fatal).
k6 run cleanup.js -e SUITE_FILE="$SUITE_ABS" -e SUITE_ID="$SUITE_ID" -e SCENARIO="$NAME" \
  -e RESULT_DIR="$RESULT_DIR" -e MODE=guard >"$RESULT_DIR/guard.log" 2>&1 \
  || { echo "startup guard failed:" >&2; tail -n 3 "$RESULT_DIR/guard.log" >&2; exit 1; }

# 5. Run the scenario.
set +e
k6 run "$SCRIPT_ABS" \
  -e SUITE_FILE="$SUITE_ABS" -e SCENARIO_NAME="$NAME" -e SUITE_ID="$SUITE_ID" \
  -e RESULT_DIR="$RESULT_DIR" -e TARBALL_PATH="$TARBALL" \
  >>"$LOG" 2>&1
RC=$?
set -e
[ "$RC" -eq 0 ] || echo "   scenario exited non-zero ($RC) — see $LOG" >&2

# 6. Assemble runs.csv from the per-run log lines.
{
  echo 'scenario,vu,seq,workspace,run_id,outcome,has_changes,plan_queue_sec,plan_sec,apply_queue_sec,apply_sec,run_sec,timed_out,deleted'
  grep -oE 'TFERUN,[^ ]+' "$LOG" 2>/dev/null | sed 's/^TFERUN,//' || true
} > "$RESULT_DIR/runs.csv"

# 7. Teardown (unless asked to keep).
if [ "${KEEP:-0}" = "1" ]; then
  echo "   KEEP=1 — leaving workspaces; delete them yourself when done"
else
  k6 run cleanup.js -e SUITE_FILE="$SUITE_ABS" -e SUITE_ID="$SUITE_ID" -e SCENARIO="$NAME" \
    -e RESULT_DIR="$RESULT_DIR" -e MODE=cleanup >>"$RESULT_DIR/cleanup.log" 2>&1 || true
fi

echo ">> done -> $RESULT_DIR/"
