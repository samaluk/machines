#!/bin/sh
# Builds for this host, compares the executable with the recorded command-line contract, and
# checks that malformed input never crashes it.
set -eu
cd "$(dirname "$0")/.."
case $(uname -s) in Darwin) target=darwin-arm64 ;; *) target=linux-x64 ;; esac
scripts/build.sh "$target"
python3 tests/contract/run.py "dist/machines-$target"
python3 tests/checkouts.py "dist/machines-$target"
python3 tests/fuzz.py "dist/machines-$target"
