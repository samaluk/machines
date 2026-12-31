# Distribution

Machines ships as one native executable per platform, compiled from
[Blood](https://github.com/anomalyco/blood) and installed through mise's
`github:` backend. It contains no JavaScript engine and no WebAssembly.

## Install

Add Machines to a mise config (global or a project's `mise.toml`):

```toml
[tools]
"github:samaluk/machines" = "0.13.0"
```

or run `MISE_USE_VERSIONS_HOST=false mise use -g github:samaluk/machines@0.13.0`
to install directly from GitHub. No `asset_pattern`, `bin`, `bin_path` or
`rename_exe` is needed: each archive holds a single `machines` at its root,
which mise puts on `PATH`. Private release mirrors require a GitHub token with
read access.

| Platform       | Needs                                                            |
| -------------- | ---------------------------------------------------------------- |
| `darwin-arm64` | macOS 15 or newer                                                |
| `linux-x64`    | An x86-64-v3 CPU (AVX2) and glibc 2.34, such as Debian 12 or later |

To roll back, pin the previous version and run `mise install`. Remove declarations for new modules from the config before downgrading to a release that cannot read them.

## Build

```sh
mise install
mise exec -- blood pkg fetch
mise exec -- scripts/build.sh            # every target this host can build
mise exec -- scripts/build.sh linux-x64  # only the named target
```

`scripts/build.sh` reads the version from `src/version.blood` and writes to
`dist/`:

| File                                    | Contents                               |
| --------------------------------------- | -------------------------------------- |
| `machines-<os>-<arch>`                  | The executable                         |
| `machines-<version>-<os>-<arch>.tar.gz` | A single `machines`; the release asset |
| `SHA256SUMS`                            | Checksums of the archives              |

The compiler is pinned to Blood 0.0.28 in `mise.toml`, with checksums in
`mise.lock`. Library sources are pinned by content hash in `package.lock`.
The compiler archive includes the matching Blood skill in `share/skill/`.
Upgrade the compiler and packages together. Blood does not guarantee backward
compatibility before 1.0.

- **macOS** needs the Xcode Command Line Tools.
- **Linux** builds use Clang 19 and LLD in CI and the cross-build image.
- **Older Linux systems.** The build fails if the executable needs a glibc newer
  than 2.34, and CI also starts it on that version. Otherwise a build on a newer
  system could pass every test there and still not start on an older one.
- **Linux from macOS** needs Docker. The script builds inside the container that
  `scripts/linux.Dockerfile` describes.

## Verify

`mise exec -- hk check --all` runs the Blood checks in order, builds the
executable, and runs the Python suites against it. CI runs
them on macOS arm64 and Linux x64.

| Layer             | What it covers                                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `blood check`     | Types, ownership, declared effects and failures, and access between namespaces.                                                   |
| `blood lint src`  | Compiler lints. Any warning fails.                                                                                                |
| `blood test`      | Unit and property tests, real files, locks and processes, and the two crash checks below.                                         |
| `tests/contract`  | 49 scenarios (443 commands) in synthetic homes, compared with results recorded from the v0.10.4 release: output, exit codes, files and permissions. |
| `tests/operations.py` | Projection discovery, grants, stale review refusal under locks, partial writes and safe retry in a temporary home. |
| `tests/checkouts.py` | Real Git clones in disposable homes, safe fast-forwards, worktree guards, origin checks and sync health. |
| `tests/observers.py` | Independent executable checks, host grants, invalid replies, cancellation and recovery in disposable homes. |
| `scripts/adoption.py` | Two isolated homes with real mise tasks, independent observer grants, scoped bootstrap and recovery after a stale operation review. |
| `tests/fuzz.py`   | 1,500 runs with malformed arguments, settings and files. Machines may refuse them, never crash. `--seed` and `--runs` vary them.  |

- **Standard output.** The contract suite also checks help, version and command
  output with a closed pipe and a read-only descriptor. A closed pipe leaves the
  command status unchanged. Other write failures exit 1 without a diagnostic.
- **Crash safety.** `src/host_tests.blood` runs the real replacement code on a
  simulated disk and cuts the power before and after every write, flush and
  rename. The target must hold the old or the new contents each time.
- **Apply protocol.** `src/apply_model_tests.blood` explores every interleaving
  of two applies, an editor that ignores the lock, and a crash at any step. No
  file is torn, the lock is never shared, and an edit made before the final
  check is never lost. Removing the lock, the check or the atomic write makes it
  fail.

The scenarios are written in Python so that they judge the executable without
sharing its compiler or standard library. To compare two executables directly,
or to check mise installs, upgrades and rollbacks, run:

```sh
python3 tests/contract/run.py dist/machines-darwin-arm64 --baseline path/to/other/machines
python3 tests/mise_upgrade.py machines-0.10.4-darwin-arm64.tar.gz dist/machines-0.11.0-darwin-arm64.tar.gz
python3 scripts/quickstart.py dist/machines-darwin-arm64
python3 scripts/adoption.py --binary dist/machines-darwin-arm64
```

The scenarios use the fixed directory `/tmp/machines-contract`, because recorded
hashes include paths. Runs from any checkout take turns, and a run refuses to
start if a killed one left that directory behind.

`tests/mise_upgrade.py` serves both archives from a local stand-in for the
GitHub API, with an isolated mise home. The quickstart and two-host example
also isolate mise. The two-host example runs the observer with the same Python
interpreter as the runner.
With `--binary`, it runs the local executable on each host. With `--published`,
it also verifies the selected and installed package versions on both hosts.

## Release

Bump `VERSION` in `src/version.blood`, commit, and push a tag `v<version>`.
`.github/workflows/release.yml` checks that the tag matches, runs the full check
and the quickstart on each platform, then publishes the archives, checksums and
[third-party notices](../THIRD_PARTY_NOTICES.md). Afterwards it installs the
public release through mise and repeats the quickstart. To check an existing
release, run the **Published quickstart** workflow with its tag, or:

```sh
python3 scripts/quickstart.py --published samaluk/machines v0.13.0
python3 scripts/adoption.py --published v0.13.0
```

## Asset names and mise

mise's github backend scores each asset for the host OS, architecture and libc,
prefers archives, and penalizes checksum files. The names
`machines-<version>-darwin-arm64.tar.gz` and `machines-<version>-linux-x64.tar.gz`
are matched without options. mise reads the digest GitHub reports for each
asset.

## Benchmarks

```sh
python3 scripts/bench.py v0.10.4=path/to/old/machines native=dist/machines-darwin-arm64
```

The script interleaves 40 runs of each executable in synthetic homes and prints
medians. "First run" starts a fresh copy of the file, which on macOS includes
the system's scan of a new executable. "plan" edits 40 Codex configurations of
about 600 lines.

Measured on 2026-12-23 against the v0.10.4 release, which embedded Bun:

| macOS 27.2, Apple M1 Pro | v0.10.4 | native |
| ------------------------ | ------: | -----: |
| Executable, MB           |    90.1 |    2.0 |
| Archive, MB              |    41.0 |    1.0 |
| First run, ms            |     905 |    198 |
| `--version`, ms          |    57.5 |    4.9 |
| `plan`, ms               |     172 |     41 |
| Peak memory, `plan`, MB  |      75 |      7 |

| Linux x64, emulated      | v0.10.4 | native |
| ------------------------ | ------: | -----: |
| Executable, MB           |   110.0 |    2.3 |
| Archive, MB              |    51.9 |    1.1 |
| `--version`, ms          |     823 |     24 |
| `plan`, ms               |    1651 |    101 |
| Peak memory, `plan`, MB  |     120 |     12 |

The Linux sizes are exact. The Linux times come from Rosetta on the same Mac,
which slows Bun's just-in-time compiler far more than native code, so don't read
them as the speedup on real hardware. The release workflow records times on a
hosted x64 runner.

## Changes from the Bun release

Commands, flags, output, JSON, exit codes, file contents and permissions match
v0.10.4, except:

- **Platforms.** v0.10.4 ran on macOS 13, on glibc 2.17 and without AVX2.
- **TypeScript configs** are read as data and never executed. See the
  [README](../README.md#configure).
- **Invalid settings** are reported in Machines' own words. The first line and
  exit code are unchanged, and values are no longer echoed.
- **TOML files containing dates** can now be edited. v0.10.4 refused them.
- **Help** is never colored.
- **Unreachable peers** list their JSON members in the same order as other hosts.
- **Ctrl-C while waiting for a busy lock** exits at once. v0.10.4 first waited
  for the lock's 20-second limit.
- `MACHINES_SKILL_HOME_INTENT_SOURCE`, a test setting, names an executable
  rather than a JavaScript file.

## Compiler risks

Blood is early pre-alpha, and its ownership checker has
[known gaps](https://github.com/anomalyco/blood/blob/v0.0.28/.github/SECURITY.md).
During this rewrite, `blood check` accepted one invalid move that `blood build`
rejected. So the full check always builds, and the contract scenarios also
passed in an AddressSanitizer build:

```sh
blood build machines.main --asan -o machines-asan
python3 tests/contract/run.py machines-asan
```

Machines uses none of Blood's TLS. It uses Blood's unaudited SHA-256 to detect
changed files, where v0.10.4's recorded hashes confirm the results, and its
SHA-1 for the WebSocket handshake. All its network clients are limited to plain
loopback connections, apart from the TCP checks `machines status` is configured
to make.
