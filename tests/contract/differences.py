"""Where the native executable deliberately differs from the recorded v0.10.4 contract.

Each entry rewrites the recorded expectation, so an undeclared difference still fails.
"""

import json

SNAPSHOT = ["host", "checkedAt", "checks", "versions", "disks", "recent"]


def _ordered(text):
    """An unreachable peer lists its members in the same order as every other host."""
    try:
        report = json.loads(text)
    except ValueError:
        return text
    if not isinstance(report, dict) or "hosts" not in report:
        return text
    report["hosts"] = [{key: host[key] for key in SNAPSHOT} for host in report["hosts"]]
    end = "\n" if text.endswith("\n") else ""
    return json.dumps(report, indent=2, ensure_ascii=False) + end


def _status_reports(steps):
    for step in steps:
        step["stdout"] = _ordered(step["stdout"])
        for name, entry in step["files"].items():
            if name.endswith("machine-health.json"):
                entry[2] = _ordered(entry[2])


def _available_modules(steps):
    for step in steps:
        if "Unknown module" in step["stderr"]:
            step["stderr"] = step["stderr"].replace("opencode-service, hex.", "opencode-service, hex, checkouts.")


def _command_help(steps):
    features = "  codex-features      Inspect feature-only"
    status = "  status              Inspect machine health:"
    for step in steps:
        step["stdout"] = step["stdout"].replace(
            features, "  operations          Discover, review and apply local file projections from JSON\n" + features,
        ).replace(
            status, "  observers           Inspect the contract for local status observers\n  jobs                Run independent mise jobs with declared prerequisites\n" + status,
        )


DIFFERENCES = {
    "help_for_every_command": _command_help,
    "usage_errors": _command_help,
    "status_reports": _status_reports,
    "config_refusals": _available_modules,
    "config_shape_errors": _available_modules,
}


def adjust(name, steps):
    if name in DIFFERENCES:
        DIFFERENCES[name](steps)
    return steps
