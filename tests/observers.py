"""Run real observation programs against an isolated Machines installation."""
import hashlib
import json
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import unittest

BINARY = Path(sys.argv.pop(1)).resolve()
PROTOCOL = "observe.v1"
REPLY = dict(protocol=PROTOCOL, state="ok", detail="Ready")
MISE = """#!/bin/sh
now=$(date -u +%FT%TZ)
case "$*" in
--version) echo "2026.12.1";;
*"exec"*) echo "example 1.0.0";;
*"tasks history"*) echo '[{"started_at":"'"$now"'","status":"ok","exit_code":0,"duration_ms":500}]';;
*"dot status"*) echo '{"files":[],"edits":[],"history":{"enabled":true,"watcher":"running","unsaved":[],"sync":{"origin":"example","branch":"main","last_fetch":"'"$now"'","declarations_changed":false},"health":{"watcher":{"last_reconcile":"'"$now"'"}}}}';;
*"ls --current"*) echo '{"example":[{"installed":true}]}';;
*) exit 3;;
esac
"""


def emit(**changes):
    return "printf '%s\\n' " + shlex.quote(json.dumps({**REPLY, **changes}))


class Observers(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.env = dict(HOME=str(self.home), PATH="/usr/bin:/bin", SECRET="private-value")
        self.directory = self.home / ".config/machines/observers"
        self.directory.mkdir(mode=0o700, parents=True)
        self.config = self.home / "machines.config.toml"
        self.marker = self.home / "ran"
        mise = self.home / "mise"
        mise.write_text(MISE)
        mise.chmod(0o700)
        self.select("policy")

    def select(self, *ids):
        self.config.write_text(f"""
[bootstrap]
executable = "~/mise"
[status]
applyTask = "daily"
versions = ["example"]
[[status.hosts]]
name = "Here"
os = "{sys.platform}"
observers = {json.dumps(ids)}
""")

    def grant(self, body, name="policy", **changes):
        program = self.home / f"check {name}"
        program.write_text(f'#!/bin/sh\n: > "{self.marker}"\nIFS= read -r facts || exit 2\n{body}\n')
        program.chmod(0o700)
        data = dict(protocol=PROTOCOL, config=str(self.config), host="Here", executable=str(program),
                    sha256=hashlib.sha256(program.read_bytes()).hexdigest(), versions=["example"])
        path = self.directory / f"{name}.json"
        path.write_text(json.dumps({**data, **changes}))
        path.chmod(0o600)
        return program, path

    def cli(self, *args, code=0, cwd=None):
        result = subprocess.run([BINARY, *args], env=self.env, cwd=cwd or self.home, timeout=6,
                                text=True, capture_output=True)
        self.assertEqual(result.returncode, code, result)
        self.assertNotIn("private-value", result.stdout + result.stderr)
        self.assertTrue(all(path.suffix == ".json" for path in self.directory.iterdir()))
        return result.stdout

    def checks(self, code=1, cwd=None):
        return json.loads(self.cli("status", "--local", "--json", code=code, cwd=cwd))["checks"]

    def test_discovery_and_two_policies_on_the_same_facts(self):
        expected = '{"protocol":"observe.v1","facts":{"versions":{"example":"1.0.0"}}}'
        for state in ["info", "attention"]:
            self.grant(f"""[ "$facts" = '{expected}' ] && [ "$PWD" = / ] && [ "$#" = 0 ] || exit 2
[ -z "$SECRET$HOME" ] || exit 3
{emit(state=state, detail="Example < 1.1.0")}""", name=state)
        self.select("info", "attention")
        contract = json.loads(self.cli("observers", "discover"))
        self.assertEqual(contract["stdin"], json.loads(expected))
        self.assertEqual(contract["protocol"], PROTOCOL)
        self.assertFalse(self.marker.exists())
        checks = self.checks()
        self.assertEqual([(c["name"], c["state"]) for c in checks[-2:]],
                         [("Observer / info", "info"), ("Observer / attention", "attention")])
        text = self.cli("status", "--dashboard", "page")
        self.assertIn("Observer / info: Example < 1.1.0", text)
        page = self.home / "page/machine-health"
        self.assertIn("Example &lt; 1.1.0", page.with_suffix(".html").read_text())
        self.assertEqual(json.loads(page.with_suffix(".json").read_text())["hosts"][0]["checks"][-2:], checks[-2:])
        self.select("info")
        native = int(any(c["state"] in ("unknown", "attention") for c in checks[:-2]))
        self.assertEqual(self.checks(native)[-1]["state"], "info")

    def test_local_authority_and_recovery(self):
        self.assertEqual(self.checks()[-1]["state"], "unknown")
        for changes in [dict(host="Other"), dict(protocol="v2"), dict(executable="relative"), dict(extra=True)]:
            self.grant(emit(), **changes)
            self.assertEqual(self.checks()[-1]["state"], "unknown")
        program, path = self.grant(emit())
        repo = self.home / "repo"
        repo.mkdir()
        (repo / self.config.name).write_bytes(self.config.read_bytes())
        self.assertEqual(self.checks(cwd=repo)[-1]["state"], "unknown")
        for item, mode in [(path, 0o644), (self.directory, 0o755), (program, 0o777)]:
            original = item.stat().st_mode
            item.chmod(mode)
            self.assertEqual(self.checks()[-1]["state"], "unknown")
            item.chmod(original)
        for item in [path, program]:
            moved = item.rename(self.home / "moved")
            item.symlink_to(moved)
            self.assertEqual(self.checks()[-1]["state"], "unknown")
            item.unlink()
            moved.rename(item)
        original = program.read_bytes()
        program.write_bytes(original + b"\n")
        self.assertEqual(self.checks()[-1]["state"], "unknown")
        program.write_bytes(original)
        self.select()
        baseline = self.checks(int(Path("/var/run/reboot-required").exists() and sys.platform == "linux"))
        self.assertFalse(any(c["name"].startswith("Observer /") for c in baseline))
        self.assertFalse(self.marker.exists())
        self.select("policy")
        native = int(any(c["state"] in ("unknown", "attention") for c in baseline))
        restored = self.checks(native)
        self.assertEqual(restored[:-1], baseline)
        self.assertEqual(restored[-1]["state"], "ok")
        self.assertTrue(self.marker.exists())

    def test_empty_selection_and_request_limit(self):
        self.grant(f"""[ "$facts" = '{{"protocol":"observe.v1","facts":{{"versions":{{}}}}}}' ] || exit 3
{emit(state="unknown", detail="No versions selected")}""", versions=[])
        self.assertEqual(self.checks()[-1]["detail"], "No versions selected")
        self.marker.unlink()
        large = "x" * 4096
        self.config.write_text(self.config.read_text().replace('"example"', json.dumps(large)))
        self.grant(emit(), versions=[large])
        self.assertIn("oversized facts", self.checks()[-1]["detail"])
        self.assertFalse(self.marker.exists())

    def test_reject_invalid_selection(self):
        for ids in [["../bad"], ["Policy"], ["same", "same"], ["a" * 49], list("abcdefghi")]:
            self.select(*ids)
            self.cli("status", code=2)

    def test_failures_preserve_native_checks_and_hide_diagnostics(self):
        for body in [
            "echo private-value >&2; exit 7", "echo private-value", emit() + "; exit 1",
            emit(protocol="v2"), emit(state="passed"), emit(name="Tools"), emit(action="run"),
            emit(detail="\n"), emit(detail="a\x1bb"), emit(detail="a\u009bb"), emit(detail="x" * 257),
            """printf '%s' '{"protocol":"observe.v1","state":"attention","st\\u0061te":"ok","detail":"x"}'""",
            """printf '{"protocol":"observe.v1","state":"ok","detail":"\\377"}'""",
            emit() + "; head -c 5000 /dev/zero | tr '\\000' ' '", "exec /bin/sleep 10",
        ]:
            with self.subTest(body=body):
                self.grant(body)
                checks = self.checks()
                self.assertIn("Tools", [c["name"] for c in checks])
                self.assertEqual(checks[-1]["state"], "unknown")

    def test_interrupt_after_stdout_closes(self):
        ready = self.home / "ready"
        survivor = self.home / "survivor"
        self.grant(f'''exec >&-
(/bin/sleep 1; : > "{survivor}") &
: > "{ready}"
wait''')
        with subprocess.Popen([BINARY, "status", "--local"], cwd=self.home, env=self.env,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            deadline = time.monotonic() + 4
            while not ready.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(ready.exists())
            process.send_signal(signal.SIGTERM)
            self.assertEqual(process.communicate(timeout=3), (b"", b""))
            self.assertEqual(process.returncode, 130)
        time.sleep(1.1)
        self.assertFalse(survivor.exists())
        self.assertEqual(list(self.directory.iterdir()), [self.directory / "policy.json"])


if __name__ == "__main__":
    unittest.main()
