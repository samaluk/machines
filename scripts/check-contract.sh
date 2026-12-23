#!/bin/sh
# Builds for this host and compares the executable with the recorded command-line contract.
set -eu
cd "$(dirname "$0")/.."
case $(uname -s) in Darwin) target=darwin-arm64 ;; *) target=linux-x64 ;; esac
scripts/build.sh "$target"
exec python3 tests/contract/run.py "dist/machines-$target"
