## Blood upgrades

Run `python3 -I scripts/blood-review.py origin/main HEAD` after committing pin changes.
Add its JSON to a new file in `docs/blood-reviews/`. Summarize each linked release
in order. Add a `reviews` object keyed by each changed dependency with `features`,
`workarounds` worth removing, `decision` (adopt, defer or skip), `reason` and
`proof` from local behavior. For defer, add a `follow_up` issue URL in this repo.

Pullfrog should check the sources against the actual diff and test results. Flag
generic or recycled claims, missed migrations and workarounds left without a reason.
For bot updates, repair the pins and supply the missing review with verified evidence
on the PR branch when writable. Otherwise leave a concrete patch and the failing command.
