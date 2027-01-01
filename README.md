# Machines

Machines is a multi-machine manager for packages and AI harnesses, built as a
layer on top of [mise](https://mise.jdx.dev). mise installs tools, syncs your
config between hosts and runs the schedule; Machines adds what mise doesn't
model: harness homes, their configs and integrations, and inventory for agents.

## Quickstart

Use macOS 15 or newer on Apple silicon, or Linux on an x86-64 CPU with AVX2
and glibc 2.34 or newer (Debian 12, Ubuntu 22.04). Install
[mise](https://mise.jdx.dev/getting-started.html) and put it on your PATH.
The example uses mise 2026.11.12 or newer for `mise bootstrap`. Machines
itself is a single native executable.

Download the [starter files](examples/quickstart) from the public release
into a temporary setup directory. The example uses a temporary home and
mise state. It needs no GitHub credentials or local build.

```sh
version=0.13.0
mise_bin=$(env -i PATH="$PATH" /bin/sh -c '
  bin=$(command -v mise) || exit 1
  cd -P "$(dirname "$bin")" && printf "%s/%s\n" "$PWD" "$(basename "$bin")"
')
demo=$(mktemp -d "${TMPDIR:-/tmp}/machines-demo.XXXXXXXX")
demo=$(env -i PATH=/usr/bin:/bin /bin/sh -c 'cd -P "$1" && pwd' sh "$demo")
mkdir "$demo/home" "$demo/setup"
example="https://raw.githubusercontent.com/samaluk/machines/v$version/examples/quickstart"
(
  set -e
  for file in mise.toml machines.config.toml hello.txt; do
    curl -q -fsSL --output "$demo/setup/$file" "$example/$file"
  done
)

demo_mise() {
  env -i HOME="$demo/home" PATH="$(dirname "$mise_bin"):/usr/bin:/bin" \
    MISE_CEILING_PATHS="$demo" MISE_SYSTEM_CONFIG_DIR="$demo/system" MISE_USE_VERSIONS_HOST=false \
    MACHINES_CONFIG="$demo/setup/machines.config.toml" "$mise_bin" -C "$demo/setup" "$@"
}
```

Read both TOML files, trust the mise file, then preview and apply the declared
scope. The preview should show a single greeting file under the temporary home.

```sh
demo_mise trust ./mise.toml
demo_mise exec "github:samaluk/machines@$version" -- machines --version
demo_mise exec "github:samaluk/machines@$version" -- machines bootstrap describe
demo_mise exec "github:samaluk/machines@$version" -- machines bootstrap preview
```

If the greeting is the sole change in the preview, apply it and check the result:

```sh
demo_mise exec "github:samaluk/machines@$version" -- machines bootstrap apply --yes
demo_mise exec "github:samaluk/machines@$version" -- machines bootstrap preview
cat "$demo/home/.config/machines-example/hello.txt"
```

The second preview should report that the example file is applied. To manage
your own machines, copy the starter files into your own config repository.
Put tools and native resources in `mise.toml`, and use
`machines.config.toml` to select bootstrap scopes and opt-in modules.

### Try two hosts

The [two-host walkthrough](examples/adoption) installs the same release
in two disposable homes. Compare two policies for a job that has never
run, then recover from a file edit made after review. Run it from the
repository root with Python 3.8 or newer.

```sh
python3 scripts/adoption.py --published v0.13.0
```

### For agents

Start in the user's config directory and check the selected version and
configuration. Use `bootstrap describe` to confirm the directory and scope,
then `bootstrap preview` before applying the requested changes. Run the
same preview again after apply to check convergence. An invalid Machines
configuration exits with code 2. `--all` can select privileged native resources.

## Layout

Machines is written in [Blood](https://github.com/anomalyco/blood), pinned to
one compiler version in `mise.toml`. Each part is a namespace, and the compiler
refuses code that reaches another namespace's private items.

| Path                             | Purpose                                                                 |
| -------------------------------- | ----------------------------------------------------------------------- |
| `src/doc`                        | Format-preserving TOML, JSON and text-block edits. Touches no files.    |
| `src/host.blood`                 | Atomic writes, locks and bounded child processes.                       |
| `src/plan.blood`, `apply.blood`  | Proposed changes, review and apply.                                     |
| `src/modules/*`                  | Opt-in projections and native operations, listed in `registry.blood`.   |
| `src/status`, `src/inventory`    | Machine health and project inspection.                                  |
| `src/config.blood`, `main.blood` | Configuration and the command line.                                     |
| `tests/contract`                 | The command-line contract, compared from outside the executable.        |

## Develop

Install mise and Git, and on Linux Clang 19 with LLD, then run:

```sh
mise install
mise exec -- blood pkg fetch
mise exec -- hk install --mise
mise exec -- hk check --all
```

The full check runs the compiler, its linter, the Blood tests, the contract
scenarios and a fuzzer (both need Python 3). While editing, `mise exec -- blood test` runs
only the tests a change can reach. See
[docs/distribution.md](docs/distribution.md#verify) for what each layer covers.

## Install

To keep Machines available in your setup, add the release pin to your mise
configuration:

```toml
[tools]
"github:samaluk/machines" = "0.13.0"
```

For the first download, run
`MISE_USE_VERSIONS_HOST=false mise install github:samaluk/machines@0.13.0`
to fetch the release directly from GitHub.

`mise exec -- scripts/build.sh` builds the executables into `dist/`.
Pushing a `v<version>` tag publishes them. See [docs/distribution.md](docs/distribution.md).

## Configure

Keep desired state in config files and use native mise resources where they
already cover it. Modules validate their own options and declare the settings
they own.

Set `MACHINES_CONFIG` to an absolute path or a path relative to the working
directory. Otherwise, Machines searches upward from the working directory for
`machines.config.toml` or `machines.config.ts`. TOML takes precedence when
both are present in the same directory. Keep the file in your config project.
Supported path values inside the configuration, such as `bootstrap.directory`,
can start with `~/`.

Run this example from the directory containing your mise setup.

```toml
[bootstrap]
directory = "."
defaultScope = "setup"

[bootstrap.scopes]
setup = "dotfiles,tools"
```

When migrating a config that sets `bootstrap.parts`, preserve its current default.

- If `bootstrap.defaultScope` is set, remove `bootstrap.parts` and keep the
  existing default and scopes.
- Otherwise, add the value of `bootstrap.parts` to `bootstrap.scopes` under an
  unused name, set `bootstrap.defaultScope` to that name, and remove
  `bootstrap.parts`.

Compare the `preview` and `apply` arguments from `machines bootstrap describe`
before and after migration.

TOML is the format to use. A `machines.config.ts` that only holds data also
loads. Machines reads its values and never runs it:

```ts
import type { MachinesConfig } from "./types.ts";
import shared from "./shared.toml";

export default {
  bootstrap: { directory: ".", scopes: { setup: "dotfiles,tools" }, defaultScope: "setup" },
  modules: { "skill-home": shared },
} satisfies MachinesConfig;
```

It may contain `import type` lines, default imports of relative `.toml` and
`.json` files, constants holding plain values, and one default export made of
literals, arrays, objects and those names. Anything computed, such as a function
call or `process.env`, stops the CLI with exit code 2 and names the line. Move
those settings to TOML.

Unknown keys, unknown modules and invalid module options also exit with code 2
before any command runs. The message names the setting and the expected shape,
not the value it found. Enable modules under `modules` in
your installation config. If you enable Skill Home, set `modules.skill-home.command`
to the executable and arguments for your Skill Home installation.

## Review and apply harness changes

Declare `homes` by id (`harness`, `path`, `scope`, and optional `role`) and
enable the applicable modules. File projections only edit the native keys or
managed text blocks they own. Use `--module NAME` (repeatable) to isolate a
projection. `plan --check` exits nonzero if edits would be needed.

For Claude, list exact profile IDs in `modules.claude.homes` and set defaults
under `modules.claude.scopes` using the scopes declared on those homes. If
CLIProxyAPI manages the default Codex home, its `default_proxy_scope` takes
precedence when set. Otherwise the home uses its declared scope.

```sh
machines plan --json > plan.json
machines apply --plan plan.json --yes
```

A plan contains paths, reason labels and content hashes, not file contents.
Pass a regular JSON file of at most 16 MiB to `--plan`. Duplicate keys and
repeated change paths are refused. Row order does not matter.
Apply locks and recomputes the plan, refuses stale reviews, replaces each file
atomically, and checks convergence. It is not a cross-file transaction. Native
operations are separate: `machines run t3 settings-plan` calls the configured
settings helper, and `machines run cpa refresh --yes` calls the configured
native CPA client. Neither is part of a file plan. Skill Home bootstrap is
disabled by default and always requires `--yes` when enabled.

## Propose changes from a program

Run `machines operations discover` in a trusted installation. Its
`operations.v1` JSON lists the local file projections available under
`proposal.operations`. An empty list means none are available. The separate
`native` list describes enabled `machines run` operations. These and Codex
configurations with descriptor probes require the existing CLI commands.

A program in any language can select a nonempty subset of those projections
and write a `propose.v1` file. For example, if discovery lists `cli-guidance`, try this command.

```sh
printf '%s\n' '{"protocol":"propose.v1","operations":[{"operation":"project","module":"cli-guidance"}]}' > request.json
machines operations plan --proposal request.json --allow cli-guidance
```

The caller grants each module separately with `--allow`. Each grant covers
that module's configured targets on this host. Machines accepts one
JSON proposal of up to 4096 bytes, rejects repeated operations and extra fields, and
uses configuration order. It takes no paths, commands, arguments, or file
contents from the proposal. Run the producer yourself with the permissions
you intend to give it. These checks constrain Machines only.

Inspect `plan.effects` for changes and skipped or deferred targets. Check the
host, configuration, grants, locks and input hashes. Keep the report private.
If you approve, copy its `review` digest into the following command in the
same directory, keeping the proposal and grants unchanged.

```sh
machines operations apply --proposal request.json --allow cli-guidance --review DIGEST --yes
```

The digest detects drift. Anyone who can invoke Machines can also request a
new digest. Apply recomputes the plan under the usual locks, refuses changes
since review and checks convergence. A successful `result.v1` reports
`verified` and the paths written. Each file is atomic. A write or verification
failure exits nonzero with `unverified` and the writes confirmed so far.
A refusal before writing or an interruption can leave no result. After any
failure, inspect the files and review a fresh plan for the remaining work.

## Bootstrap a host

With a version of mise that supports `mise bootstrap` on PATH, point
Machines at a directory with your trusted native mise configuration:

```sh
machines bootstrap describe --directory /path/to/setup --only dotfiles,tools
machines bootstrap preview --directory /path/to/setup --only dotfiles,tools
machines bootstrap apply --directory /path/to/setup --only dotfiles,tools --yes
```

Preview is mise's `bootstrap --dry-run`, not `bootstrap plan`: it covers the
selected parts and prints hooks and the `bootstrap` task instead of running
them. Trusted templates can still be evaluated. Apply reads the current
declarations again; rerun preview if they change. Use `--all` in place of
`--only` to explicitly select every part, which can include privileged setup.
Machines doesn't change mise's trust, global config lookup or inheritance rules.
It doesn't install mise, add retries, or manage history or remote hosts.

`describe` prints the selected directory, executable and exact native preview
and apply arguments as JSON without running mise. It does not inspect resources
or pin the config. For native resource diagnostics use `bootstrap status` or
`bootstrap plan`, optionally with `--json`. These inspect the whole configuration
and reject scope flags; neither substitutes for a scoped preview of hooks and
the follow-up task. Use `bootstrap <command> --help` to see which flags that
command accepts. Keep native diagnostic output local.

Bootstrap installation options bind `directory`, `executable`, and optionally
named `scopes` (a map of names to comma-separated mise parts) and
`defaultScope`. Select a named scope with `--scope NAME`; `--only` and `--all`
are explicit alternatives. Every apply requires `--yes` and returns the native
exit code.

## Keep development clones current

Declare each trusted primary clone you want Machines to update. Use Git 2.43
or later. List both the configured URL and the URL after any Git
`insteadOf` rewrite. Keep credentials in Git's credential helper or SSH agent.

```toml
[modules.checkouts]
maxAgeMinutes = 45

[[modules.checkouts.repositories]]
name = "docs"
path = "~/src/docs"
origins = ["https://github.com/example/docs.git"]
branch = "main"
```

Paths must be absolute or start with `~/`. The branch defaults to `main`.
An optional `os` of `darwin` or `linux` limits an entry to that platform.
Names and home-expanded paths must be unique on each platform.

```sh
machines run checkouts plan
machines run checkouts sync --yes --target docs
```

Plan and status compare against the local tracking ref without fetching.
Schedule `machines run checkouts sync --yes` with your existing apply job
to update all declared clones. Sync fetches only the configured branch from
`origin`, checks the worktree again, and asks Git to fast-forward to that
exact commit. It disables Git hooks and autostash and refuses to overwrite
ignored files. Ordinary `machines apply` leaves clones alone.

Sync skips partial clones, absent or linked checkouts, other branches, detached HEADs,
dirty or busy trees, special index flags, custom merge options, submodule
changes and local commits ahead of or diverged from the remote. Use a
primary branch tracking the matching branch on `origin`. After a fast-forward,
Machines checks the branch, commit and worktree again. If Git left changes
behind, Machines reports a failure and leaves the files for review. Unexpected origins,
Git errors and refused updates return a nonzero exit code. Inspect local work
before retrying. Git operations by other programs do not share the Machines
lock, so avoid switching branches during a sync.

Sync records its last result for each name under
`~/.local/state/machines/checkouts/`. Set `maxAgeMinutes` to have status
flag a missing, failed or stale sync even when local refs agree. Skipped
work is informational. Omit the setting for manual syncs.

## Inspect machine health

`machines status` reads `[status]` from your Machines config. Set
`applyTask` to the mise task that applies your setup and declare each
machine under `[[status.hosts]]`. With a single entry for an OS, a hostname
is optional. For multiple machines on the same OS, set each entry's
`hostname` to the exact output of `hostname` on that machine. The optional
`ssh` field tells peers how to reach it. Status inspects task history,
dotfiles and tools in `bootstrap.directory`, which defaults to the user's
home for status. Status uses `mise` on the local `PATH` and `machines` on
each peer's SSH `PATH`. Set `bootstrap.executable`
for a different local mise executable or `status.peerCommand` for a different
command that runs Machines on the peer. Status appends `status --local --json`
to the peer command.

Set `applyMaxAgeMinutes` and `syncMaxAgeMinutes` to match your schedules.
Both default to 45 minutes. Sync freshness covers running watcher heartbeats
and automatic origin fetches. Manual origins have no fetch freshness check.

```toml
[status]
applyTask = "apply-setup"

[[status.hosts]]
name = "Laptop"
os = "darwin"
hostname = "laptop.local"
ssh = "laptop"

[[status.hosts]]
name = "Desktop"
os = "darwin"
hostname = "desktop.local"
ssh = "desktop"
```

Use `machines status --local` to check only the current host.

### Watch packages and jobs

Add watches to a status host. Each ID starts with a lowercase letter and
uses up to 48 lowercase letters, digits, underscores or hyphens. Use
`machines status --local --json` to see `packages` and `jobs` keyed by
ID. The host's `checkedAt` dates the observations. With no watches, status
omits these fields and runs no extra probes.

```toml
[[status.hosts]]
name = "Build"
os = "linux"
packages = [{ id = "runtime", tool = "node" }]

[[status.hosts.jobs]]
id = "daily"
task = "refresh"
maxAgeMinutes = 1560
systemd = "refresh.timer"
```

**Packages** are informational, including newer releases and unavailable
version data. The existing Tools check still flags missing installations.
Use up to 16 watches per host. The tool name must match the key in
`mise ls --current --json` for the configured setup directory. Status
uses native version strings and never sorts them. Release queries can
use the network or mise's cache.

| Fact | Source and meaning |
| --- | --- |
| `selected` | `mise ls --current --json` gives the request, resolved version and installation flag for each selection. |
| `installed` | `mise ls --installed --json` includes inactive versions. An empty list means none found. A null means unavailable. |
| `published` | `mise latest TOOL --minimum-release-age 0s` gives the backend's latest release. |
| `selected[].eligible` | `mise outdated --json` gives an update within the request and release policy. Only matching rows receive a candidate. |

A missing selection differs from an unavailable inventory. An omitted update
is `unreported`, which can also happen when a backend fails. A null candidate
doesn't establish that the tool is current. For a self-updating macOS app,
use an entry such as
`{ id = "editor", tool = "github:example/editor", bundle = "Editor.app", seed = "5.0" }`.
Machines reads the installed version from the bundle's
`CFBundleShortVersionString` under `/Applications`. The optional seed records
the initial version. The app manages its own updates.

**Jobs** require an existing mise task and a positive `maxAgeMinutes`.
Use up to eight per host. The configured mise executable reads task names
and history in the setup directory or the job's optional `directory`
(absolute or starting with `~/`). Use a trusted directory. Status never runs
the job. Specify the canonical task name and exact execution `args`, which
default to `[]`. A preview with different arguments, a skipped task or a
cache hit cannot refresh a result. Use a separate task for scheduled work
if manual runs would have identical arguments.

The most recent matching execution must succeed with exit code zero.
Freshness counts from completion. A future `graceUntil` timestamp such as
`"2027-01-02T12:00:00Z"` allows an empty matching history until that fixed
deadline. A missing task, a failed or stale run, and unreadable evidence
still need attention. Each job reports its state, reason and last observed
start time when available.

To give a new schedule time to run a related task, set two fixed RFC 3339
timestamps on the scheduled job and reference its ID from the other job.
This example requires Machines 0.13.1 or newer.

```toml
[[status.hosts.jobs]]
id = "nightly"
task = "nightly-refresh"
maxAgeMinutes = 1560
enrolledAt = "2027-01-01T12:00:00Z"
graceUntil = "2027-01-02T05:00:00Z"

[[status.hosts.jobs]]
id = "index"
task = "rebuild-index"
maxAgeMinutes = 1560
graceFrom = "nightly"
```

Starting at enrollment, `nightly` needs a matching run that started at or
after `enrolledAt`. Until that run or the deadline, whichever comes first,
`index` reports `info/grace` if it has only older history or no matching
run. A failure starting exactly at enrollment or later needs attention
immediately. Previews with different arguments never end the wait.
Missing tasks, scheduler problems and unreadable history cannot grant grace.
At the deadline a missing `nightly` result needs attention, and `index`
is evaluated against its usual history and age limit.

Use a same-host job with both timestamps as the source. A job that uses
`graceFrom` inherits the window and cannot set its own timestamps. Set new
instants when re-enrolling. Keep enough mise history to cover the window.

Optionally require a loaded, enabled and active Linux user timer with
`systemd`, or a loaded macOS agent with `launchd = "com.example.refresh"`.
Machines checks launchd's disabled list and loaded agent type. Add both
`hour = 4` and `minute = 15` to require a matching local calendar entry.
The scheduler and task history are independent evidence.

Set `notify = false` on a job in the publisher's configuration if another
consumer sends its alerts. The check remains visible and affects status.
Set `unreachable = "info"` on an optional SSH peer to tolerate an offline
host. When reachable, the peer still reports its own checks and policy.

### Run independent jobs

Machines 0.14 adds opt-in groups to the same job watches. For example, a
service outage can block refreshing an index while local backups still run.
Declare these watches under the local host and define their tasks in mise.

```toml
[[status.hosts.jobs]]
id = "service"
group = "maintenance"
task = "check-service"
maxAgeMinutes = 45
failures = { "7" = "Service unreachable" }

[[status.hosts.jobs]]
id = "index"
group = "maintenance"
task = "refresh-index"
requires = ["service"]
maxAgeMinutes = 45

[[status.hosts.jobs]]
id = "backup"
group = "maintenance"
task = "local-backup"
maxAgeMinutes = 45
```

Preview with `machines jobs run maintenance`. Schedule
`machines jobs run maintenance --yes` through mise. Each invocation takes a
per-user group lock, runs the matching tasks in declaration order with a
five-minute limit each, and exits 1 if any failed. Prerequisites must be
earlier jobs in the same group. With each run Machines retries every dependency,
skipping only tasks whose prerequisites failed or were blocked. Tasks own
their writes and should validate replacements before changing local state.
Keep the group runner outside the tasks it runs. Ungrouped watches only
observe history.

Status reads the latest matching mise results. A failed or stale prerequisite
produces one actionable check. Downstream checks show `info` with reason
`blocked` and a `blockedBy` array of root IDs. A missing task, unreadable
history, recorded downstream failure or broken scheduler remains actionable. Map exit codes to public
messages with `failures`. Status never needs task logs or response bodies.

For a task that probes an SSH peer, set `peer` to the configured host name
and `peerExitCode` to the exit code reserved for connectivity failures.
When that code coincides with an SSH outage alert, fleet status
attributes the blocked chain to `peer/NAME`. Local status retains the probe
failure. The probe task decides whether the service can be used and should
test the actual endpoint. A peer can be reachable while its service is down.

### Add a local status check

Run `machines observers discover` for the JSON contract, limits and sample
messages. Discovery never runs an observer. The compiled module registry is for
built-ins. An observer can be any executable that reads one JSON request on
stdin and writes one check on stdout.

**Only grant programs you trust.** Observers run as you, without a sandbox.
They can read files, use the network and change your machine. The grant pins
the program itself. Review its interpreter, imports and any other dependencies
separately. Keep the grant directory and its parents under your control,
outside shared repositories.

For example, add `observers` to the existing entry for the local host.

```toml
[[status.hosts]]
name = "Laptop"
os = "darwin"
observers = ["minimum"]
```

Each host can request up to eight distinct IDs matching
`^[a-z][a-z0-9_-]{0,47}$`. Only `status` runs them, in order, on the selected
host. A repository can request an ID but cannot supply the local grant.
An SSH peer uses its own config and grants.

Save this example as a standalone executable. It uses Python 3 for JSON
parsing. Adjust the absolute interpreter path before reviewing the file.

```python
#!/usr/bin/python3
import json
import sys

request = json.load(sys.stdin)
if request["protocol"] != "observe.v1":
    sys.exit(1)
version = request["facts"]["versions"].get("mise")
state, detail = "unknown", "mise version unavailable"
if version:
    state = "ok" if tuple(map(int, version.split("."))) >= (2026, 11, 12) else "attention"
    detail = f"Found mise {version}, minimum 2026.11.12"
print(json.dumps(dict(protocol="observe.v1", state=state, detail=detail)))
```

Use `chmod 700` on the program. Calculate its SHA-256 with `shasum -a 256`
on macOS or `sha256sum` on Linux. Create `~/.config/machines/observers`
with mode `0700`. Save the following as `minimum.json` there with mode
`0600`, substituting your paths, exact host name and digest. Use absolute
paths without symlinks for the active config, program and grant directory.
You must own the program, directory and grant.

```json
{
  "protocol": "observe.v1",
  "config": "/absolute/path/machines.config.toml",
  "host": "Laptop",
  "executable": "/absolute/path/minimum",
  "sha256": "<64 lowercase hexadecimal digits>",
  "versions": ["mise"]
}
```

Run `machines status --local --json` and look for `Observer / minimum`.
Machines runs a temporary copy of the verified bytes in the grant directory
with no arguments, an empty environment and working directory `/`. Avoid
relying on the original program location. The program must be owner-executable
and cannot be group- or world-writable. The size limits are 16 MiB for the
program and 16 KiB for the grant.

- Input is one UTF-8 JSON line, such as
  `{"protocol":"observe.v1","facts":{"versions":{"mise":"2026.12.1"}}}`.
  Only available local versions named in the grant are included. Set
  `status.versions` to probe tools beyond mise. An empty grant list shares none.
  Optional grant fields `"packages": ["runtime"]` and `"jobs": ["daily"]`
  select local IDs from the status snapshot. Their records appear under
  `facts.packages` and `facts.jobs` only for selected IDs. Existing grants
  continue to receive versions alone.
- Exit zero and print one UTF-8 JSON object with exactly `protocol`, `state`
  and `detail`. Both messages are limited to 4,096 bytes each. Use a single
  nonblank line of up to 256 bytes for `detail`. Keep it safe to publish
  in reports and dashboards. Duplicate keys and control characters are invalid.
- `ok` and `info` leave health unchanged. `attention` and `unknown` count as
  problems. A missing grant, digest mismatch, failure, two-second timeout or
  invalid reply produces an `unknown` check. Stderr is discarded.

Review changes before updating a digest. Rerun status to recover. Delete the
grant to revoke trust and remove the ID from the host to retire the check.

## Preview Codex features

In your installation, create a TOML policy with only the boolean flags you
want to own. For example, a `features.toml` file could contain:

```toml
[features]
default_mode_request_user_input = true
```

Run Machines on each host against its actual homes and native executable:

```sh
machines codex-features preview --policy /path/to/features.toml \
  --executable "$(mise -C ~ which codex)" --home "$HOME/.codex"
```

Repeat `--home` for each existing profile. Use the native binary, not a
shell function or profile launcher that overrides `CODEX_HOME`. The command
shows only each requested flag, its declared value, what is in `config.toml`,
and what the local `codex features list` reports. `pending` means the file
needs a change. Missing homes, removed or unknown flags, and an effective
value that overrides an already-matching file return a nonzero status.
Preview does not simulate the proposed config, edit files, or contact peers.

Use your installation's native configuration manager for writes. For mise,
the same policy can be a `[dotfiles]` source with `merge = true` and a target
of `path/to/config.toml/your-edit-id`. Select only the homes you previewed.
Verify with the CLI after applying. Do not use a full Codex config as a source.

## Inspect a checkout

`machines skill-layout` reports shared roots, checkout-relative layouts, and
configured homes with no known layout. It uses the same harness types as the
installation's `homes` declarations. The command reads configuration and
prints JSON without creating directories or claiming placements.

Run from this directory:

```sh
machines project-inventory --checkout /path/to/checkout
machines project-plan --checkout /path/to/checkout --config /path/to/skill-home.json --machine workstation
```

`project-inventory` works with Git alone. With adapters it compares declared
placements, installed receipts, and cached discovery for the selected checkout.
Both commands can select a draft via `--config` and `--machine`; Machines passes
those flags to Skill Home without opening the declaration or enrolling it.

`project-plan` needs an intent adapter, not T3 or deployment receipts. It lists
project destinations across the bound Git worktree group, including current
Git visibility, path presence, and the exact `info/exclude` path and pattern.
`present` does not establish who owns a path. `unignored` shows that the path
is not currently excluded; it does not edit the repository. The preview exits
nonzero for unavailable intent, tracked destinations, or failed placement
probes. It is not permission to apply and does not verify the catalog pin's
contents, availability, or provider discovery.

Unavailable observations distinguish an absent adapter, no response, a failed
read, and an invalid response without including adapter error text. Failed Git
probes can report `project.originIssue` or a placement's `gitIssue`. A receipt
whose recorded repository or organization scope no longer matches the
declaration is drift, even if the deployed tree is intact.

The commands validate the checkout before calling adapters. The checkout
module owns worktree identity and Git visibility; the Skill Home
inventory reconciles resolved intent with local receipts; the T3 inventory joins
cached discovery with those reconciled paths. If multiple placements share a
backing path, the report attributes it only when the harness has one matching
placement. An exact placement path takes precedence.

## Write a module

A module is a namespace in `src/modules` with an `Options` type and a `decode`
function that validates the user's settings. Add it to `src/registry.blood`,
which asks each module for what it offers:

- `propose(options, context, mut files)` proposes file changes. Read through
  `files.read` and propose complete new contents. `files` never writes to disk.
- `locks(options, context)` names lock files other tools hold while they
  rewrite the same files.
- `status(options, context)` returns read-only checks for `machines status`.
- Operations listed in `offers()` run with `machines run MODULE OPERATION`.

Skill Home and T3 Code also supply the inventory commands. `intent` and
`status` return Skill Home's version-1 JSON. T3 returns `environmentId`,
`instances`, `providers` and `projects`. Source failures become short
diagnostic codes, never the source's own text.
Mutating operations require `machines run MODULE OPERATION --yes`. For example,
the service modules install user unit files and load them through the host's
supervisor. Machine-specific declarations stay in the user's config.
