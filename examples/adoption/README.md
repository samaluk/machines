# Try two independent setups

Use [a supported machine](../../docs/distribution.md#install), Python 3.8
or newer and mise 2026.11.12 or newer. The observer uses the same Python
interpreter as the runner. Use the current public repository for the example
files. Only the Machines binary comes from the pinned release.

```sh
git clone --depth 1 https://github.com/samaluk/machines.git
cd machines
```

Read the
[runner](../../scripts/adoption.py), [mise task](mise.toml) and
[observer](refresh.py.in) before running them.

```sh
python3 scripts/adoption.py --published v0.13.0
```

The runner installs the release through mise twice, without credentials. It
creates two temporary homes on your current OS, each with its own setup,
trust decisions, cache and task history. Neither needs a running harness or
an SSH connection. It removes both homes on exit. Rerun to start over.

| Host | Before the first refresh | Guidance in the demo home |
| --- | --- | --- |
| Notebook | A reminder | Run the focused tests before review. |
| Builder | Needs attention | Run the full suite before review. |

## Follow one host

1. **Enroll locally.** The runner fills in the host name, OS and package
   watch in the [configuration](machines.config.toml.in), trusts the example
   mise file and installs the pinned release. Inspect `packages.manager` in
   `machines status --local --json`. The selected and installed versions
   should match the pin even when a newer version is available.
   Run `machines observers discover` to inspect the grant format.
   The observer starts as unknown. The runner binds its grant to the host,
   configuration path and digest of the reviewed program. It adds a
   newline to check that Machines refuses the program, then restores it.
   [Observers run as you](../../README.md#add-a-local-status-check).
2. **Check the policy.** Both hosts have an empty task history. The
   observer sees only the refresh job and treats a missing run according
   to the table. Check the individual observer row. Other checks can
   independently make status exit 1.
3. **Apply the guide.** Check the directory and dotfiles scope with
   `machines bootstrap describe`. Run `machines bootstrap preview` and
   expect only `~/.config/demo/guide.md`. After checking the source, run
   `machines bootstrap apply --yes` and preview again. Run `mise run refresh`
   to record a real task run. The job and observer should now report OK.
4. **Review the proposed edit.** Inspect `machines operations discover`
   and the [proposal](proposal.json). The caller grants only
   `cli-guidance`. Inspect the source and the one planned target,
   `~/demo/AGENTS.md`, before approving the review digest. The runner
   compares the proposed content hash with the exact text it expects.
5. **Recover from a concurrent edit.** The runner adds a local note
   between plan and apply. The stale approval must fail and the note must
   survive. Inspect the changed plan before using its new digest. The final
   file should contain the note and one managed block. A repeat plan should
   have no changes.

To try your own policy, change one host's guidance in `POLICIES` and rerun.
For your own setup, keep [grants](../../README.md#add-a-local-status-check)
local and [review the plan](../../README.md#propose-changes-from-a-program) before each retry.
