#!/usr/bin/env bash
# Pull the plug on a running night-crew process without losing work.
#
# Sends SIGTERM (the same signal the CLI handles gracefully) so the crew stops
# at the next safe point, writes the morning report and leaves runs/state.json
# resumable for the next `npm run crew`. State and job files are crash-safe, so
# a second signal / --force (SIGKILL) is also safe.
#
# Usage: scripts/pull-the-plug.sh [--force]
#   RUNS_DIR            where runs/state.json and crew.lock live (default: runs)
#   PLUG_WAIT_SECONDS   seconds to wait for a graceful exit (default: 30)
set -euo pipefail

RUNS_DIR="${RUNS_DIR:-runs}"
LOCK_FILE="$RUNS_DIR/crew.lock"
WAIT_SECONDS="${PLUG_WAIT_SECONDS:-30}"
FORCE=0

usage() {
  echo "Usage: $0 [--force]"
  echo "  --force   send SIGKILL if the process is still alive after the wait"
  echo "Environment: RUNS_DIR (default runs), PLUG_WAIT_SECONDS (default 30)"
}

for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "$LOCK_FILE" ]]; then
  echo "night-crew does not appear to be running: no lock file at $LOCK_FILE"
  exit 0
fi

pid="$(node -e '
const fs = require("node:fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
const info = JSON.parse(raw);
if (Number.isInteger(info.pid) && info.pid > 0) process.stdout.write(String(info.pid));
' "$LOCK_FILE" 2>/dev/null || true)"

if [[ -z "$pid" ]]; then
  echo "Lock file $LOCK_FILE has no readable pid; refusing to guess. Inspect it by hand." >&2
  exit 1
fi

if ! kill -0 "$pid" 2>/dev/null; then
  echo "night-crew process $pid is not alive; removing stale lock $LOCK_FILE"
  rm -f "$LOCK_FILE"
  exit 0
fi

echo "Sending SIGTERM to night-crew (pid $pid)..."
kill -TERM "$pid"

for ((i = 0; i < WAIT_SECONDS; i += 1)); do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "night-crew (pid $pid) stopped cleanly. State is resumable; run 'npm run crew' to continue."
    exit 0
  fi
  sleep 1
done

if [[ "$FORCE" -eq 1 ]]; then
  echo "Still running after ${WAIT_SECONDS}s; sending SIGKILL (state is crash-safe and resumable)."
  kill -KILL "$pid" 2>/dev/null || true
  exit 0
fi

echo "night-crew (pid $pid) is still shutting down after ${WAIT_SECONDS}s." >&2
echo "State and job files are crash-safe; re-run with --force to SIGKILL it." >&2
exit 1
