# Distribution

Machines ships as one standalone executable per platform, built with
`bun build --compile` and installed through mise's `github:` backend.

## Install

Add Machines to a mise config (global or a project's `mise.toml`):

```toml
[tools]
"github:samaluk/machines" = "0.7.0"
```

or run `MISE_USE_VERSIONS_HOST=false mise use -g github:samaluk/machines@0.7.0`
to install directly from GitHub. No `asset_pattern`,
`bin`, `bin_path` or `rename_exe` is needed: each archive holds a single
`machines` at its root, which mise puts on `PATH`. The executable needs no Bun
or Node. Private release mirrors require a GitHub token with read access.

## Build

```sh
mise exec -- pnpm exec vp run build           # dist/ for darwin-arm64 and linux-x64
mise exec -- pnpm exec vp run build linux-x64 # only the named target
```

`scripts/build.ts` reads the version from `packages/cli/package.json` (which
`machines --version` reports) and writes to `dist/`:

| File                                    | Contents                               |
| --------------------------------------- | -------------------------------------- |
| `machines-<os>-<arch>`                  | The executable                         |
| `machines-<version>-<os>-<arch>.tar.gz` | A single `machines`; the release asset |
| `SHA256SUMS`                            | Checksums of the archives              |

Targets are `darwin-arm64` (`bun-darwin-arm64`) and `linux-x64`
(`bun-linux-x64-baseline`, glibc, no AVX2 requirement). Bun cross-compiles
both from one machine, downloading the target runtime on first use. The
executables don't autoload `.env` or `bunfig.toml` from the working directory.

## Release

Bump `version` in `packages/cli/package.json`, commit, and push a tag
`v<version>`. `.github/workflows/release.yml` checks that the tag matches the
version, runs `hk check --all`, builds each target on its own
runner (macOS arm64 and Linux x64), checks the executable without Bun on
`PATH`, and runs the checked-in quickstart with mise 2026.11.12 and an isolated
home. Once those checks pass it publishes the archives, checksums, third-party
notices, and the JavaScript application bundle for relinking with a modified
Bun runtime. See the [third-party notices](../THIRD_PARTY_NOTICES.md).
`.github/workflows/ci.yml` runs the same hk checks on pull requests and `main`.

To exercise a release candidate before tagging, run the quickstart smoke check
with the binary for your host:

```sh
mise exec -- pnpm exec vp run smoke:quickstart dist/machines-darwin-arm64
# On Linux x86-64:
mise exec -- pnpm exec vp run smoke:quickstart dist/machines-linux-x64
```

After publishing, the release workflow checks the public install on macOS
arm64 and Linux x64. It downloads the starter files from the published tag
and installs that exact release through mise with an isolated home and no
credentials. It verifies that preview leaves the greeting file absent, then
applies the setup and checks convergence. To check an existing release, run
the **Published quickstart** workflow with its tag or run the check locally:

```sh
mise exec -- pnpm exec vp run smoke:quickstart --published samaluk/machines v0.7.0
```

## Asset names and mise

mise's github backend scores each asset for the host OS, architecture and libc,
prefers archives, and penalizes checksum files. The names
`machines-<version>-darwin-arm64.tar.gz` and
`machines-<version>-linux-x64.tar.gz` are matched without options; mise
reads the digest GitHub reports for each asset.

Verified with mise 2026.11.12 against a local fake GitHub releases API
(`api_url` pointed at it, isolated `MISE_DATA_DIR`): `mise install` chose
`machines-0.1.0-darwin-arm64.tar.gz` on macOS arm64, installed
`<install>/machines`, and `mise exec -- machines --version` printed
`machines v0.1.0`; `mise lock --platform linux-x64,macos-arm64` chose the
`linux-x64` and `darwin-arm64` archives respectively.

## Compiler choice

Requirements: (a) runs without Bun or Node installed; (b) loads the user's
external TOML configuration and retains compatibility with executable
TypeScript configs, erasing `import type` lines; (c)
Effect 4.1.4 and `@effect/platform-bun` work; (d) darwin-arm64 and linux-x64
from one machine.

### `bun build --compile` (chosen)

Tested with Bun 1.4.5 on macOS arm64 (2026-11-23):

- (a) `dist/machines-darwin-arm64` ran with `PATH=/usr/bin:/bin` (no Bun or
  Node). `dist/machines-linux-x64` ran on a Debian x86_64 host the same way.
- (b) In a temp folder holding only a `machines.config.ts` whose first line is
  `import type { MachinesConfig } from "./types-that-do-not-exist.ts"`,
  `machines bootstrap describe` printed the config's directory, expanded
  executable and named scope on both platforms; `MACHINES_CONFIG` works too.
  The embedded runtime transpiles the file at `import()`.
- (c) The whole CLI (375 modules: Effect CLI, platform-bun services, child
  processes, `Bun.TOML`) bundles unchanged; `--help`, `--version` and
  `bootstrap describe` behave as from source.
- (d) Both targets build from the Mac in about 3 seconds each.

Costs: executables are about 90 MB (darwin-arm64) and 110 MB (linux-x64),
about 40 MB and 51 MB as archives. The executable doesn't expose its bundled
packages to the config, so a config should use only `import type` and relative
imports.

### vercel-labs/scriptc 0.4.16 (rejected)

scriptc is an experimental ahead-of-time compiler from TypeScript to native
code. The darwin-arm64 archive from its GitHub release (checksum matched
`SHA256SUMS`; a plain tarball with no install script) was tested in a scratch
directory:

- (b) fails by design: a compiled program embeds no JavaScript engine, so
  `eval`, `vm` and loading source at runtime are unsupported. A three-line
  probe, `await import(process.argv[2])`, fails to build with `SC1090: dynamic
  import() with a specifier that cannot be bounded at build time`. Machines'
  `import(source.value)` in `packages/cli/src/config.ts` fails the same way.
- (c) `scriptc build packages/cli/src/main.ts` reported 9 errors: unsupported
  syntax (`Option.none<string>` as an instantiation expression), `Bun.TOML`
  (`bun-types` can't be compiled), Effect classes with computed members
  (`SC8011`), and values crossing into a "Node island" (`SC8010`).
  `scriptc coverage` aborted with an internal error.
- (a) only partially holds: npm packages outside its native subset run in
  "Node islands", which need a Node executable at runtime.
- (d) is supported in principle (zig plus per-target runtime packs), but the
  failures above made it moot.

Using scriptc would mean replacing the TypeScript config with a data format,
replacing `@effect/platform-bun`, and rewriting parts of Effect usage, which
contradicts the design.
