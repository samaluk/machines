#!/usr/bin/env python3
"""Exercise two independent installations with no credentials or existing config."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shlex
import shutil
from string import Template
import sys
import tempfile

from quickstart import REPOSITORY, isolated_run, version

EXAMPLE = REPOSITORY / "examples/adoption"
POLICIES = {
    "Notebook": ("info", "Run the focused tests before review."),
    "Builder": ("attention", "Run the full suite before review."),
}


def enroll(home, config, name, first_run):
    program = home / "refresh"
    source = Template((EXAMPLE / "refresh.py.in").read_text()).substitute(first_run=first_run)
    command = shlex.join([sys.executable, "-I", "-S", "-c", source])
    program.write_text(f"#!/bin/sh\nexec {command}\n")
    program.chmod(0o700)
    directory = home / ".config/machines/observers"
    directory.mkdir(mode=0o700, parents=True)
    grant = directory / "refresh.json"
    grant.write_text(json.dumps({
        "protocol": "observe.v1",
        "host": name,
        "config": str(config),
        "executable": str(program),
        "sha256": hashlib.sha256(program.read_bytes()).hexdigest(),
        "versions": [],
        "jobs": ["refresh"],
    }))
    grant.chmod(0o600)
    return program


def exercise(root, mise, binary, tag, name, first_run, policy):
    root.mkdir()
    published = binary is None
    run = isolated_run(root, mise, published)
    home, setup = root / "home", root / "setup"
    template = Template((EXAMPLE / "machines.config.toml.in").read_text())
    config = setup / "machines.config.toml"
    packages = '[{ id = "manager", tool = "github:samaluk/machines" }]' if published else "[]"
    config.write_text(template.substitute(name=name, os=sys.platform, packages=packages))
    mise_config = (EXAMPLE / "mise.toml").read_text()
    if published:
        mise_config += f"""
[tools]
"github:samaluk/machines" = {{ version = "{tag[1:]}", version_regex = '^{re.escape(tag)}$' }}
"""
    (setup / "mise.toml").write_text(mise_config)
    (setup / "guide.md").write_text(policy + "\n")
    guide = home / ".config/demo/guide.md"

    run("mise", "trust", "mise.toml")
    if published:
        run("mise", "install")
        binary = Path(run("mise", "which", "machines").stdout.strip()).resolve(strict=True)
        assert root in binary.parents

    def machines(*args, expected=0):
        return run(binary, *args, expected=expected)

    def inspect(reason, state):
        snapshot = json.loads(machines("status", "--local", "--json", expected=(0, 1)).stdout)
        assert snapshot["host"] == name
        if published:
            package = snapshot["packages"]["manager"]
            selection, = package["selected"]
            assert selection["installed"] and selection["version"] == tag[1:], package
            assert package["installed"] == [tag[1:]], package
        assert snapshot["jobs"]["refresh"]["reason"] == reason, snapshot
        checks = {item["name"]: item["state"] for item in snapshot["checks"]}
        assert checks["Observer / refresh"] == state, snapshot
        return checks

    assert machines("--version").stdout.strip() == f"machines {tag}"
    print(f"{name} · {tag} · {policy}")
    contract = json.loads(machines("observers", "discover").stdout)
    assert contract["protocol"] == "observe.v1" and "jobs" in contract["optionalSelectors"]
    inspect("no-run", "unknown")
    if published:
        print(f"  mise selected and installed Machines {tag}.")
    program = enroll(home, config, name, first_run)
    inspect("no-run", first_run)
    original = program.read_bytes()
    program.write_bytes(original + b"\n")
    inspect("no-run", "unknown")
    program.write_bytes(original)
    print(f"  No refresh yet. Local policy reported {first_run}. Changed program refused.")
    bootstrap(machines, setup, guide, policy)
    assert inspect("no-run", first_run)["Apply"] == "unknown"
    run("mise", "run", "refresh")
    after = inspect("fresh", "ok")
    assert after["Apply"] == after["Dotfiles"] == "ok", after
    print("  Native preview and apply converged. Refresh and observer now report OK.")
    return project(machines, setup, home, policy)


def bootstrap(machines, setup, guide, policy):
    info = json.loads(machines("bootstrap", "describe").stdout)
    assert info["directory"] == str(setup)
    assert info["selection"] == {"kind": "named", "name": "guide", "parts": "dotfiles"}
    preview = machines("bootstrap", "preview")
    assert "demo/guide.md" in preview.stdout + preview.stderr
    assert not guide.exists()
    machines("bootstrap", "apply", expected=1)
    assert not guide.exists()
    machines("bootstrap", "apply", "--yes")
    assert guide.read_text() == policy + "\n"
    preview = machines("bootstrap", "preview")
    assert "all files are applied" in preview.stdout + preview.stderr


def project(machines, setup, home, policy):
    target = home / "demo/AGENTS.md"
    target.parent.mkdir()
    block = f"<!-- BEGIN review -->\n{policy}\n<!-- END review -->\n"
    proposal = setup / "proposal.json"
    shutil.copy(EXAMPLE / proposal.name, proposal)
    discovery = json.loads(machines("operations", "discover").stdout)
    assert discovery["proposal"] == json.loads(proposal.read_text())
    flags = ("--proposal", proposal.name, "--allow", "cli-guidance")

    def preview():
        report = json.loads(machines("operations", "plan", *flags).stdout)
        plan = report["plan"]
        assert plan["home"] == str(home) and plan["directory"] == str(setup)
        assert plan["allow"] == ["cli-guidance"]
        return report["review"], plan["effects"]["changes"]

    def review(prefix):
        digest, changes = preview()
        change, = changes
        assert change["module"] == "cli-guidance" and change["path"] == str(target)
        assert change["after"] == hashlib.sha256((prefix + block).encode()).hexdigest()
        return digest

    machines("operations", "plan", "--proposal", proposal.name, expected=1)
    apply = ("operations", "apply", *flags, "--review")
    stale = review("")
    machines(*apply, stale, expected=1)
    assert not target.exists()
    local = "Keep this local note.\n"
    target.write_text(local)
    refusal = machines(*apply, stale, "--yes", expected=1)
    assert "differs from the reviewed plan" in refusal.stderr and target.read_text() == local
    fresh = review(local)
    assert fresh != stale
    result = json.loads(machines(*apply, fresh, "--yes").stdout)
    assert result["review"] == fresh and result["state"] == "verified"
    assert result["written"] == [str(target)]
    assert target.read_text() == local + block
    assert preview()[1] == []
    print("  Refused stale review. Fresh review kept the local note and left no changes.")
    return target, target.read_bytes()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--published", metavar="TAG")
    source.add_argument("--binary", type=Path)
    args = parser.parse_args()
    if not __debug__:
        parser.error("run without Python optimization to enable acceptance checks")
    mise = shutil.which("mise")
    if not mise:
        parser.error("put mise on PATH")
    if args.published is not None:
        tag = args.published
        if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
            parser.error("expected a vX.Y.Z release tag")
        if tuple(map(int, tag[1:].split("."))) < (0, 13, 0):
            parser.error("the two-host example requires Machines v0.13.0 or later")
        binary = None
    else:
        tag = "v" + version()
        if not args.binary.is_file():
            parser.error("expected a path to the Machines executable")
        binary = args.binary.resolve(strict=True)

    with tempfile.TemporaryDirectory(prefix="machines-adoption-") as directory:
        root = Path(directory).resolve()
        results = [
            exercise(root / name, mise, binary, tag, name, first_run, policy)
            for name, (first_run, policy) in POLICIES.items()
        ]
        for target, contents in results:
            assert target.read_bytes() == contents, f"Another host changed {target}"


if __name__ == "__main__":
    main()
