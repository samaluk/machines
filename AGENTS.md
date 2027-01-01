## Pullfrog review of Blood upgrades

For every Blood dependency upgrade, including bot PRs and Git pins, the agent
must research upstream changes since the old pin, including skipped releases.
Look for useful improvements and obsolete workarounds, make the necessary
changes and verify the result.

Pullfrog should normally accept a brief acknowledgment of this work in the PR
description, including a justified conclusion that no adaptations were needed.
If the acknowledgment is missing or the diff contradicts it, withhold approval
and request the specific missing research, changes or verification.

## Blood

Before editing Blood, read the official skill at
`$(mise where github:anomalyco/blood)/share/skill/SKILL.md`. Its examples,
references and signatures ship with the compiler pinned by this checkout.
