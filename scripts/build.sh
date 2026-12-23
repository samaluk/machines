#!/bin/sh
# Builds the standalone `machines` executable and packs each into a release archive.
#
#   scripts/build.sh                 # every target this host can build
#   scripts/build.sh darwin-arm64    # only the named targets
#
# Output in dist/: machines-<os>-<arch>, machines-<version>-<os>-<arch>.tar.gz (holding a single
# `machines`) and SHA256SUMS over the archives. linux-x64 builds directly on Linux with Clang 19,
# and elsewhere inside the container that scripts/linux.Dockerfile describes.
set -eu
cd "$(dirname "$0")/.."
version=$(sed -n 's/^pub const VERSION: str = "\(.*\)"$/\1/p' src/version.blood)
[ -n "$version" ] || { echo "No version in src/version.blood." >&2; exit 1; }
if [ $# -eq 0 ]; then
  if [ "$(uname -s)" = Darwin ]; then set -- darwin-arm64 linux-x64; else set -- linux-x64; fi
fi

compile() { blood build machines.main "$@"; }

# The oldest glibc the Linux executable promises to start on.
glibc=2.34

# Fails when a Linux executable names a glibc version, or a loader feature, newer than that.
check_glibc() {
  needs=$(LC_ALL=C grep -aoE 'GLIBC_(ABI_[A-Z_]+|[0-9][0-9.]*)' "$1" | sort -u)
  [ -n "$needs" ] || { echo "$1 names no glibc version." >&2; exit 1; }
  newest=$(printf 'GLIBC_%s\n%s\n' "$glibc" "$needs" | sort -V | tail -1)
  [ "$newest" = "GLIBC_$glibc" ] || { echo "$1 needs $newest, but must start on glibc $glibc." >&2; exit 1; }
}

mkdir -p dist
rm -f dist/machines-* dist/SHA256SUMS
for target; do
  executable=dist/machines-$target
  case $target in
    darwin-arm64) compile -o "$executable" ;;
    linux-x64)
      # Packed relative relocations need the loader of glibc 2.36. Blood uses them where the build host can.
      export BLOOD_NO_RELR=1
      if [ "$(uname -s)" = Linux ]; then
        compile --target x86_64-unknown-linux-gnu -o "$executable"
      else
        docker build --quiet --tag machines-linux --file scripts/linux.Dockerfile scripts >/dev/null
        # The container gets its own Blood store and copies of the sources, never this checkout's.
        COPYFILE_DISABLE=1 tar --no-xattrs -cf - package.blood package.lock src | docker run --rm --interactive --env BLOOD_NO_RELR machines-linux sh -ec '
          mkdir /tmp/build && cd /tmp/build && tar -xf - && blood pkg fetch >&2
          blood build machines.main --target x86_64-unknown-linux-gnu -o machines >&2
          cat machines' > "$executable"
        chmod 755 "$executable"
      fi
      check_glibc "$executable"
      ;;
    *) echo "Unknown target $target. Available: darwin-arm64, linux-x64." >&2; exit 2 ;;
  esac
  stage=$(mktemp -d "${TMPDIR:-/tmp}/machines-stage.XXXXXX")
  cp "$executable" "$stage/machines"
  # COPYFILE_DISABLE and --no-xattrs keep macOS metadata out of the archives.
  COPYFILE_DISABLE=1 tar --no-xattrs -czf "dist/machines-$version-$target.tar.gz" -C "$stage" machines
  rm "$stage/machines"
  rmdir "$stage"
done
cd dist
if command -v sha256sum >/dev/null; then sha256sum -- *.tar.gz; else shasum -a 256 -- *.tar.gz; fi > SHA256SUMS
echo "Built machines $version for $* in dist/."
