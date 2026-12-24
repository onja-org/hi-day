#!/usr/bin/env bash
# usage: run.sh <script> [VAR=value ...], e.g. run.sh surface ONLY="G H"
# Runs an e2e script with a scratch HOME (HIDAY_E2E_HOME, default
# $TMPDIR/hiday-e2e-home), its Hi Day data folder fresh each time. The app
# is launched once first and quit: a fresh HOME's first launch shows the
# browser launcher step ("One quick step"), whose Continue restarts the
# browsers on the real desktop, so no script may meet it. Everything else
# (the backend, HIDAY_E2E_USER_ID, …) comes from the caller, as README.md says.
set -u
D=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$D/../.." && pwd)
B=${HIDAY_BIN:-$ROOT/target/focal/release/hiday}
script=${1:?usage: run.sh <script> [VAR=value ...]}; shift
script=$D/${script%.sh}.sh; [ -x "$script" ] || { echo "no script $script" >&2; exit 2; }
export HOME=${HIDAY_E2E_HOME:-${TMPDIR:-/tmp}/hiday-e2e-home}
export XDG_CONFIG_HOME=$HOME/.config
. "$D/guard.sh"
mkdir -p "$XDG_CONFIG_HOME"; rm -rf "$XDG_CONFIG_HOME/hiday"
# Past the first-run step: nothing listens on :9, so it stays signed out.
env WAYLAND_DISPLAY= DESKTOP_API_URL=http://127.0.0.1:9 "$B" >/dev/null 2>&1 & warm=$!
sleep 3; kill -TERM "$warm" 2>/dev/null; while kill -0 "$warm" 2>/dev/null; do sleep 0.1; done
exec env "$@" "$script"
