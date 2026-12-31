#!/bin/sh
# Builds for this host, compares the executable with the recorded command-line contract, and
# checks that malformed input never crashes it.
set -eu
cd "$(dirname "$0")/.."
case $(uname -s) in Darwin) target=darwin-arm64 ;; *) target=linux-x64 ;; esac
scripts/build.sh "$target"
binary="dist/machines-$target"
logs=$(mktemp -d "${TMPDIR:-/tmp}/machines-check.XXXXXX")
pids=""
cleanup() {
  for pid in $pids; do kill "$pid" 2>/dev/null || true; done
  for pid in $pids; do wait "$pid" 2>/dev/null || true; done
  rm -rf "$logs"
}
on_signal() {
  cleanup
  trap - INT TERM EXIT
  exit 130
}
trap cleanup EXIT
trap on_signal INT TERM

python3 tests/checkouts.py "$binary" >"$logs/checkouts.log" 2>&1 & p_checkouts=$!; pids="$pids $p_checkouts"
python3 tests/fuzz.py "$binary" >"$logs/fuzz.log" 2>&1 & p_fuzz=$!; pids="$pids $p_fuzz"

status=0
python3 tests/observers.py "$binary" || status=1
python3 tests/packages.py "$binary" || status=1
python3 tests/operations.py "$binary" || status=1
python3 scripts/adoption.py --binary "$binary" || status=1
python3 tests/contract/run.py "$binary" || status=1
wait "$p_checkouts" || status=1
wait "$p_fuzz" || status=1
pids=""

cat "$logs/checkouts.log"
cat "$logs/fuzz.log"
exit "$status"
