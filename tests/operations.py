"""Exercise programmable projections against the public executable in a disposable home."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

binary = Path(sys.argv[1]).resolve()
project = {"operation": "project", "module": "cli-guidance"}
proposal = {"protocol": "propose.v1", "operations": [project]}


def run(*args, code=0):
    result = subprocess.run([binary, "operations", *args], env=env, cwd=home,
                            text=True, capture_output=True, timeout=10)
    assert result.returncode == code, result
    assert "PRIVATE" not in result.stdout + result.stderr, result
    assert not marker.exists(), result
    return json.loads(result.stdout) if result.stdout else None


def plan():
    return run("plan", *flags)


def apply(review, code=0):
    return run("apply", *flags, "--review", review, "--yes", code=code)


with tempfile.TemporaryDirectory() as root:
    home = Path(root).resolve()
    config = home / "machines.json"
    env = {"HOME": str(home), "MACHINES_CONFIG": str(config), "PATH": "/usr/bin:/bin"}
    source = home / "message"
    source.write_text("PRIVATE policy\n")
    marker = home / "executed"
    executable = home / "helper"
    executable.write_text('#!/bin/sh\ntouch "$HOME/executed"\n')
    executable.chmod(0o700)
    homes = ["one", "two", "three"]
    targets = [home / name / "AGENTS.md" for name in homes]
    for target in targets:
        target.parent.mkdir()
    data = {
        "homes": {name: {"path": f"~/{name}", "harness": "codex", "scope": "demo"} for name in homes},
        "modules": {
            "cli-guidance": {"blocks": [{"id": "sample", "source": "~/message", "homes": homes}]},
            "cpa": {"command": [str(executable)]},
            "codex": {"scopes": {"demo": {"config": {"model": "demo/route"}}},
                      "descriptorCatalogs": [{"home": "one", "state": "~/catalog", "route": "demo/route",
                                              "executable": str(executable), "codexVersion": "1.2.3"}]},
        },
    }
    catalog = home / "catalog"
    catalog.mkdir()
    (catalog / "demo-codex-catalog.enabled").write_text("codex-cli 1.2.3")
    (catalog / "demo-codex-catalog.json").write_text("{}")
    config.write_text("{}")
    assert run("discover")["proposal"]["operations"] == []
    config.write_text(json.dumps(data))
    subprocess.run([binary, "plan", "--module", "codex"], cwd=home, env=env,
                   check=True, capture_output=True, timeout=10)
    assert marker.exists(), "The native catalog fixture must exercise the version probe"
    marker.unlink()
    request = home / "proposal.json"
    flags = ["--proposal", str(request), "--allow", "cli-guidance"]
    discovery = run("discover")
    assert discovery["protocol"] == "operations.v1"
    assert discovery["proposal"] == proposal, discovery
    refresh = next(item for item in discovery["native"] if item["operation"] == "refresh")
    assert refresh["mutates"] and not refresh["proposable"]
    assert discovery["scope"] == "local" and discovery["mutates"] is True
    for bad in (
        {}, {**proposal, "protocol": "observe.v1"}, {**proposal, "operations": []},
        {**proposal, "allow": ["cpa"]}, {**proposal, "operations": [project, project]},
        *({**proposal, "operations": [item]} for item in (
            None, {**project, "module": 1}, {**project, "argv": [str(executable)]},
            {**project, "operation": "refresh", "module": "cpa"},
            {**project, "target": "/tmp/PRIVATE"}, {**project, "module": "PRIVATE; touch executed"},
        )),
    ):
        request.write_text(json.dumps(bad))
        run("plan", *flags, code=1)
    request.write_text(json.dumps(proposal).replace('"module":', '"mod\\u0075le":"cpa","module":'))
    run("plan", *flags, code=1)
    for text in ("{", " " * 4096 + json.dumps(proposal)):
        request.write_text(text)
        run("plan", *flags, code=1)
    for module in ("unknown", "cpa", "codex"):
        request.write_text(json.dumps({**proposal, "operations": [{**project, "module": module}]}))
        run("plan", "--proposal", str(request), "--allow", module, code=1)
    request.write_text(json.dumps(proposal))
    run("plan", "--proposal", str(request), code=1)
    run("plan", "--proposal", str(request), "--allow", "codex", code=1)
    request.write_text(json.dumps(proposal).ljust(4096))
    preview = plan()
    request.write_text(json.dumps(proposal).ljust(4097))
    run("plan", *flags, code=1)
    request.write_text(json.dumps(proposal))
    review = preview["review"]
    assert len(review) == 64 and plan() == preview
    effects = preview["plan"]["effects"]
    assert [item["path"] for item in effects["changes"]] == list(map(str, targets))
    run("apply", *flags, "--yes", code=1)
    run("apply", *flags, "--review", review, code=1)
    apply("0" * 64, code=1)
    original = config.read_text()
    config.write_text(json.dumps({**data, "bootstrap": {"directory": "~/elsewhere"}}))
    assert plan()["plan"]["effects"] == effects
    apply(review, code=1)
    config.write_text(original)
    source.write_text("edited")
    apply(review, code=1)
    source.write_text("PRIVATE policy\n")
    targets[-1].write_text("other editor")
    apply(review, code=1)
    assert targets[-1].read_text() == "other editor"
    targets[-1].unlink()
    assert not any(p.exists() for p in targets)
    assert plan() == preview
    mode = source.stat().st_mode
    source.chmod(0o400)
    assert plan()["plan"]["effects"] == effects
    apply(review, code=1)
    source.chmod(mode)

    if os.geteuid() != 0:
        targets[1].parent.chmod(0o500)
        try:
            result = apply(review, code=1)
            assert result["state"] == "unverified" and result["written"] == [str(targets[0])], result
            assert not any(p.exists() for p in targets[1:])
        finally:
            targets[1].parent.chmod(0o700)
        apply(review, code=1)
        first_inode = targets[0].stat().st_ino
        retry = plan()
        assert retry["plan"]["effects"]["changes"] == effects["changes"][1:]
        review = retry["review"]

    result = apply(review)
    assert result["state"] == "verified" and result["review"] == review
    if os.geteuid() != 0:
        assert targets[0].stat().st_ino == first_inode
    for target, effect in zip(targets, effects["changes"]):
        assert hashlib.sha256(target.read_bytes()).hexdigest() == effect["after"]
    apply(review, code=1)
    done = plan()
    assert done["plan"]["effects"]["changes"] == []
    assert apply(done["review"])["written"] == []
    assert not marker.exists()

    review_file = home / "review.json"
    command = [binary, "apply", "--module", "cli-guidance", "--plan", review_file, "--yes"]
    for target in targets:
        target.unlink()
    reordered = dict(effects, changes=effects["changes"][::-1])
    valid = json.dumps(reordered)
    for invalid in (
        '{"ch\\u0061nges":[],' + valid[1:],
        valid.replace('"before":', '"before":"PRIVATE","before":', 1),
        valid.replace('"before": null,', '', 1),
        json.dumps(dict(reordered, changes=reordered["changes"] * 2)),
        valid.ljust(16 * 1024 * 1024 + 1),
    ):
        review_file.write_text(invalid)
        refused = subprocess.run(command, env=env, cwd=home, capture_output=True, timeout=10)
        assert refused.returncode == 1 and b"PRIVATE" not in refused.stderr, refused
        assert not any(p.exists() for p in targets)
    review_file.write_text(valid)
    subprocess.run(command, env=env, cwd=home, capture_output=True, check=True, timeout=10)
    assert plan()["plan"]["effects"]["changes"] == []

    # A second projection can add a lock without changing any of the pending files.
    del data["modules"]["codex"]
    data["homes"]["writer"] = {"harness": "claude", "scope": "demo", "path": "~/writer"}
    data["modules"]["claude"] = {
        "homes": ["writer"], "cpa": {"root": "~/client"},
        "scopes": {"demo": {"model": "demo/default", "effort": "low", "auto_compact": True}},
    }
    writer = home / "writer"
    writer.mkdir()
    settings = writer / "settings.json"
    settings.write_text("{}")
    config.write_text(json.dumps(data))
    primary = home / ".local/state/machines/apply.lock"
    extra = home / "client/sync-state/lock"
    extra.parent.mkdir(parents=True)
    gateway = home / "client/gateway.json"
    combined = run("discover")["proposal"]
    assert [op["module"] for op in combined["operations"]] == ["cli-guidance", "claude"]
    request.write_text(json.dumps(combined))
    run("plan", *flags, code=1)
    flags.extend(["--allow", "claude"])
    unlocked = plan()
    gateway.write_text("{}")
    locked = plan()
    assert locked["plan"]["locks"] == [str(primary), str(extra)]
    assert unlocked["plan"]["effects"] == locked["plan"]["effects"]
    apply(unlocked["review"], code=1)
    request.write_text(json.dumps({**combined, "operations": combined["operations"][::-1]}))
    assert plan()["plan"]["effects"] == locked["plan"]["effects"]
    apply(locked["review"], code=1)
    request.write_text(json.dumps(combined))

    def refuse_while_waiting(change):
        with extra.open("a") as held, primary.open("r") as probe:
            fcntl.flock(held, fcntl.LOCK_EX)
            with subprocess.Popen([binary, "operations", "apply", *flags, "--yes", "--review", locked["review"]],
                                  cwd=home, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as waiting:
                try:
                    deadline = time.monotonic() + 5
                    while True:
                        try:
                            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            break
                        fcntl.flock(probe, fcntl.LOCK_UN)
                        assert time.monotonic() < deadline and waiting.poll() is None
                        time.sleep(0.01)
                    change()
                finally:
                    fcntl.flock(held, fcntl.LOCK_UN)
                out, err = waiting.communicate(timeout=5)
                assert waiting.returncode == 1 and b"review" in err.lower(), (out, err)
        assert settings.read_text() == "{}"

    def replace_lock():
        primary.rename(primary.with_suffix(".old"))
        alternate = home / "alternate.lock"
        alternate.touch()
        primary.symlink_to(alternate)

    refuse_while_waiting(replace_lock)
    refuse_while_waiting(lambda: config.write_text(json.dumps({**data, "bootstrap": {"directory": "~/elsewhere"}})))
    config.write_text(json.dumps(data))
    assert apply(locked["review"])["written"] == [str(settings)]
    assert json.loads(settings.read_text())["model"] == "demo/default"

print("operations: discovery, authority, review, lock drift, recovery and convergence passed")
