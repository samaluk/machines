"""Exercise status with native-shaped mise replies in an isolated home."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

from contract.harness import Case, PLATFORM

BINARY = Path(sys.argv.pop(1)).resolve()


def ago(minutes):
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat(timespec="milliseconds")


def run(minutes, *, task="refresh", args=(), status="ok", code=0, duration=500):
    return dict(task=task, args=list(args), started_at=ago(minutes), duration_ms=duration, status=status, exit_code=code)


class PackageStatus(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        c = self.case = Case(BINARY, Path(temp.name).resolve() / "case")
        self.addCleanup(c.close)
        self.local = dict(name="Here", os=PLATFORM)
        self.peer = dict(name="Away", os="darwin" if PLATFORM == "linux" else "linux", ssh="away")
        self.job = dict(id="daily", task="refresh", directory="~/jobs", maxAgeMinutes=60)
        self.package = dict(id="runtime", tool="sample")
        self.tools = {"sample": [dict(version="1.0.0", requested_version="1", installed=True,
                                     active=True, source={"type": "mise.toml", "path": "/private/config"})]}
        self.update = dict(name="sample", requested="1", current="1.0.0", latest="1.1.1", bump=None,
                           source={"type": "mise.toml", "path": "/private/config"})
        c.mkdir("jobs")
        c.write("apply.json", [run(5, task="apply")])
        c.write("runs.json", [run(5)])
        c.write("tasks", [dict(name="refresh", file=None)])
        c.write("tools.json", self.tools)
        c.write("installed.json", {"sample": [*self.tools["sample"], dict(version="2.0.0", installed=True, active=False)]})
        c.write("updates.json", {"sample": self.update})
        c.write("latest", "2.0.0-beta.4\n")
        c.write("dot.json", {"files": [], "edits": [], "history": {"enabled": False}})
        c.stub("native", """
[ "$MISE_AUTO_INSTALL" = 0 ] || exit 3
case "$*" in
  "-C $HOME/jobs run refresh") test -f "$HOME/online" || exit 7 ;;
  "-C $HOME/jobs run write") echo written >> "$HOME/ran" ;;
  "-C $HOME/jobs run other") echo unrelated >> "$HOME/ran" ;;
  --version) echo '2026.12.23 linux' ;;
  "-C $HOME tasks history apply --json") cat "$HOME/apply.json" ;;
  "-C $HOME dot status --json") cat "$HOME/dot.json" ;;
  "-C $HOME ls --current --json") cat "$HOME/tools.json" ;;
  "-C $HOME ls --installed --json") cat "$HOME/installed.json" ;;
  "-C $HOME outdated --json") cat "$HOME/updates.json" ;;
  "-C $HOME latest "*" --minimum-release-age 0s") cat "$HOME/latest" ;;
  "-C $HOME/jobs tasks ls --hidden --json")
    [ "$MISE_TASK_LS_GLOBAL" = 1 ] || exit 2
    cat "$HOME/tasks" ;;
  "-C $HOME/jobs tasks history write --json") cat "$HOME/writer.json" ;;
  "-C $HOME/jobs tasks history refresh.sh --json") cat "$HOME/script.json" ;;
  "-C $HOME/jobs tasks history refresh --json")
    [ "$MISE_TASK_LS_GLOBAL" = 0 ] || exit 2
    cat "$HOME/runs.json" ;;
  *) exit 3 ;;
esac""")
        c.stub("ssh", 'cat "$HOME/peer.json" || exit 255')
        c.stub("systemctl", 'cat "$HOME/schedule"')
        c.stub("launchctl", 'case "$1" in print) cat "$HOME/schedule";; print-disabled) cat "$HOME/disabled";; *) exit 3;; esac')
        c.stub("plutil", 'echo 7.2')
        self.configure()

    def configure(self, *peers, **options):
        data = {"bootstrap": {"executable": str(self.case.bin / "native")},
                "status": {"applyTask": "apply", "hosts": [dict(self.local, **options), *peers]}}
        self.case.write("machines.config.json", data)

    def cli(self, *args, code=0):
        env = {"MACHINES_CONFIG": str(self.case.path("machines.config.json")), "MISE_TASK_LS_GLOBAL": "0"}
        step = self.case.run("status", *args, env=env)
        self.assertEqual(step["code"], code, step["stderr"] + step["stdout"])
        self.assertNotIn("/private/config", step["stdout"])
        self.assertNotIn("/private/token", step["stdout"])
        return step["stdout"]

    def local_status(self, code=0):
        return json.loads(self.cli("--local", "--json", code=code))

    def test_opt_in(self):
        snapshot = self.local_status()
        self.assertNotIn("packages", snapshot)
        self.assertNotIn("jobs", snapshot)
        self.assertNotIn("outdated", (self.case.root / "log").read_text())

    def test_watched_versions(self):
        self.configure(packages=[self.package, dict(id="absent", tool="absent")])
        self.tools["sample"].append(dict(version="nightly-12", requested_version="nightly", installed=True))
        self.case.write("tools.json", self.tools)
        self.case.write("installed.json", {"sample": [*self.tools["sample"], dict(version="2.0.0", installed=True, active=False)]})
        snapshot = self.local_status()
        facts = snapshot["packages"]["runtime"]
        self.assertEqual(facts["installed"], ["1.0.0", "nightly-12", "2.0.0"])
        self.assertEqual(facts["published"], "2.0.0-beta.4")
        self.assertEqual(facts["selected"], [
            dict(requested="1", version="1.0.0", installed=True, eligible="1.1.1"),
            dict(requested="nightly", version="nightly-12", installed=True, eligible=None),
        ])
        self.assertEqual(snapshot["packages"]["absent"]["selection"], "missing")
        checks = {c["name"]: c for c in snapshot["checks"]}
        self.assertEqual(checks["Package / runtime"]["state"], "info")
        self.assertEqual((self.case.root / "log").read_text().count("ls --current"), 1)
        self.assertIn("1.1.1", self.cli("--local"))
        self.case.write("updates.json", {})
        self.assertEqual(self.local_status()["packages"]["runtime"]["eligibility"], "unreported")
        self.case.write("updates.json", {"sample": dict(self.update, current="stale")})
        self.assertIsNone(self.local_status()["packages"]["runtime"]["selected"][0]["eligible"])
        self.case.write("updates.json", {"sample": dict(self.update, source={"type": "mise.toml", "path": "/other"})})
        self.assertIsNone(self.local_status()["packages"]["runtime"]["selected"][0]["eligible"])
        self.case.write("updates.json", "invalid")
        self.case.write("latest", "error\n/private/token\n")
        unavailable = self.local_status()["packages"]["runtime"]
        self.assertIsNone(unavailable["published"])
        self.assertEqual(unavailable["eligibility"], "unavailable")
        self.case.write("installed.json", "invalid")
        self.assertIsNone(self.local_status()["packages"]["runtime"]["installed"])
        self.tools["sample"][0]["installed"] = False
        self.case.write("tools.json", self.tools)
        missing = self.local_status(1)
        self.assertFalse(missing["packages"]["runtime"]["selected"][0]["installed"])
        self.assertIn("Tools", [c["name"] for c in missing["checks"] if c["state"] == "attention"])

    def test_runs(self):
        self.configure(jobs=[dict(self.job, graceUntil=ago(-60))])
        preview = run(1, args=["--dry-run"])
        failed = run(8, status="failed", code=1)
        for history, state, reason in (
            ([preview], "info", "grace"),
            ([run(3, status="ok", code=1)], "attention", "failed"),
            ([preview, failed, run(10)], "attention", "failed"),
            ([run(62), preview], "attention", "stale"),
            ([run(61, duration=120000)], "ok", "fresh"),
            ([run(1), failed], "ok", "fresh"),
            ([run(2, status="skipped"), failed], "attention", "failed"),
            ([run(1, task="other")], "unknown", "unavailable"),
            ([run(1, duration=-1)], "unknown", "unavailable"),
            ([run(-60)], "unknown", "unavailable"),
            ([{"status": "ok"}], "unknown", "unavailable"),
            ("invalid", "unknown", "unavailable"),
        ):
            with self.subTest(reason=reason, history=history):
                self.case.write("runs.json", history)
                job = self.local_status(int(state in ("attention", "unknown")))["jobs"]["daily"]
                self.assertEqual((job["state"], job["reason"]), (state, reason))
        self.case.write("runs.json", [run(1)])
        self.case.write("tasks", [dict(name="refresh-other", file=None)])
        self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "missing")
        self.configure(jobs=[dict(self.job, graceUntil=ago(1))])
        self.case.write("tasks", [dict(name="refresh", file=None)])
        self.case.write("runs.json", [preview])
        self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "no-run")

    def test_shared_enrollment(self):
        c = self.case
        c.write("tasks", [{"name": "refresh"}, {"name": "write"}])
        start = ago(30)
        daily = dict(self.job, enrolledAt=start, graceUntil=ago(-60))
        writer = dict(self.job, id="writer", task="write", graceFrom="daily")
        self.configure(jobs=[writer, daily])
        old = run(90, task="write", status="failed", code=7)
        failed = dict(old, started_at=start)
        preview = run(2, task="write", args=["--dry-run"])

        def check(schedule, history, expected, code=1):
            c.write("runs.json", schedule)
            c.write("writer.json", history)
            jobs = self.local_status(code)["jobs"]
            self.assertEqual((jobs["daily"]["reason"], jobs["writer"]["reason"]), expected)
            for job in jobs.values():
                state = {"grace": "info", "fresh": "ok", "unavailable": "unknown"}.get(job["reason"], "attention")
                self.assertEqual(job["state"], state)

        check([], [old, preview], ("grace", "grace"), 0)
        check([run(1, args=["--dry-run"]), run(1, status="cached")], [preview], ("grace", "grace"), 0)
        check([], [failed, preview], ("grace", "failed"))
        check([], [run(3, task="write")], ("grace", "fresh"), 0)
        check([], "invalid", ("grace", "unavailable"))
        check([], [dict(old, started_at="2026-01-01")], ("grace", "unavailable"))
        check([], [run(90, task="write", code=None)], ("grace", "unavailable"))
        check("invalid", [old], ("unavailable", "failed"))
        check([dict(run(1), started_at=start)], [old], ("fresh", "failed"))
        check([run(5, status="failed", code=1)], [], ("failed", "no-run"))
        check([run(1)], [run(90, task="write")], ("fresh", "stale"))
        self.configure(jobs=[dict(daily, enrolledAt=ago(10)), writer])
        check([run(20)], [failed], ("grace", "grace"), 0)
        check([run(20)], [failed, run(1, task="write", status="failed", code=1)], ("grace", "failed"))
        self.configure(jobs=[dict(daily, graceUntil=ago(1)), writer])
        check([run(35)], [run(90, task="write")], ("no-run", "stale"))
        self.configure(jobs=[dict(daily, enrolledAt=ago(-1)), writer])
        check([], [old], ("no-run", "failed"))

    def test_invalid_enrollment(self):
        start, end = ago(30), ago(-60)
        source = dict(self.job, enrolledAt=start, graceUntil=end)
        writer = dict(self.job, id="writer", task="write", graceFrom="daily")
        for jobs in (
            [dict(source, enrolledAt="invalid")],
            [dict(source, enrolledAt=end)],
            [dict(source, graceUntil=ago(40))],
            [dict(self.job, enrolledAt=start)],
            [writer],
            [dict(writer, graceFrom="writer")],
            [dict(self.job, graceUntil=end), writer],
            [source, dict(writer, graceUntil=end)],
            [source, writer, dict(writer, id="other", graceFrom="writer")],
        ):
            with self.subTest(jobs=jobs):
                self.configure(jobs=jobs)
                self.cli("--local", code=2)
        self.assertFalse((self.case.root / "log").exists())

    def test_failed_listing_never_uses_history_or_grace(self):
        self.configure(jobs=[dict(self.job, graceUntil=ago(-60))])
        self.case.path("tasks").unlink()
        self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "unavailable")
        self.assertNotIn("tasks history refresh", (self.case.root / "log").read_text())

    def test_script_identity(self):
        script = dict(name="refresh", file="/tasks/refresh.sh", history={"task": "refresh.sh"})
        self.case.write("tasks", [script])
        for name in ("refresh", "refresh.sh"):
            self.configure(jobs=[dict(self.job, task=name)])
            self.case.write("script.json", [run(1, task="refresh.sh")])
            self.assertEqual(self.local_status()["jobs"]["daily"]["reason"], "fresh")
            self.case.write("script.json", [run(1, task="refresh.sh", status="failed", code=7)])
            self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "failed")
        self.case.write("tasks", [dict(script, history=None)])
        self.case.write("script.json", [])
        self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "no-run")
        self.case.write("tasks", [dict(name="refresh", file=None, history={"task": "refresh"})])
        self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "missing")
        self.configure(jobs=[self.job])
        self.assertEqual(self.local_status()["jobs"]["daily"]["reason"], "fresh")
        self.case.write("runs.json", [run(1, task="refresh.sh")])
        self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "unavailable")

    def test_exact_arguments(self):
        self.configure(jobs=[dict(self.job, args=["--apply", "all"])])
        self.case.write("runs.json", [run(2), run(1, args=["--apply", "one"])])
        self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "no-run")
        self.case.write("runs.json", [run(2, args=["--apply", "all"]), run(1, status="failed", code=5)])
        self.assertEqual(self.local_status()["jobs"]["daily"]["reason"], "fresh")

    def test_job_group_outage_and_recovery(self):
        c = self.case
        env = {"MACHINES_CONFIG": str(c.path("machines.config.json")), "MISE_AUTO_INSTALL": "0"}
        probe = dict(self.job, group="sync", failures={"7": "Service unreachable"}, peer="Away", peerExitCode=7)
        dependent = dict(self.job, id="writer", task="write", group="sync", requires=["daily"])
        independent = dict(self.job, id="other", task="other", group="sync")
        self.configure(self.peer, jobs=[probe, dependent, independent])
        preview = c.run("jobs", "run", "sync", env=env)
        self.assertEqual(preview["code"], 0)
        self.assertFalse((c.root / "log").exists())
        attempt = c.run("jobs", "run", "sync", "--yes", env=env)
        self.assertEqual(attempt["code"], 1)
        self.assertIn("writer: blocked by daily", attempt["stdout"])
        self.assertEqual(c.path("ran").read_text(), "unrelated\n")
        c.write("online", "")
        self.assertEqual(c.run("jobs", "run", "sync", "--yes", env=env)["code"], 0)
        self.assertEqual(c.path("ran").read_text(), "unrelated\nwritten\nunrelated\n")

        self.configure(self.peer, jobs=[probe, dependent])
        c.write("tasks", [{"name": "refresh"}, {"name": "write"}])
        c.write("runs.json", [run(2, status="failed", code=7)])
        c.write("writer.json", [run(80, task="write")])
        local = self.local_status(1)
        self.assertEqual(local["jobs"]["writer"]["blockedBy"], ["daily"])
        self.assertEqual(local["jobs"]["writer"]["state"], "info")
        self.assertIn("Service unreachable", self.cli("--local", code=1))
        fleet = json.loads(self.cli("--json", code=1))["hosts"]
        self.assertEqual(fleet[0]["jobs"]["daily"]["blockedBy"], ["peer/Away"])
        self.assertEqual(fleet[0]["jobs"]["writer"]["blockedBy"], ["peer/Away"])
        self.assertEqual(fleet[1]["checks"][0]["name"], "Reachability")
        c.write("runs.json", [run(2, status="failed", code=8)])
        self.assertEqual(json.loads(self.cli("--json", code=1))["hosts"][0]["jobs"]["daily"]["reason"], "failed")
        peer = dict(local, host="Away")
        peer["checks"].append(dict(next(x for x in local["checks"] if x["name"] == "Job / daily"), name="Reachability"))
        c.write("peer.json", peer)
        c.write("runs.json", [run(2, status="failed", code=7)])
        fleet = json.loads(self.cli("--json", code=1))["hosts"]
        self.assertEqual(fleet[0]["jobs"]["daily"]["reason"], "failed")
        self.assertEqual(fleet[1]["checks"][-1]["name"], "Reachability")
        c.write("runs.json", [run(90)])
        c.write("writer.json", [run(2, task="write", status="failed", code=8)])
        self.assertEqual(self.local_status(1)["jobs"]["writer"]["reason"], "failed")
        c.write("writer.json", [run(80, task="write")])
        c.write("runs.json", [run(1)])
        self.assertEqual(self.local_status(1)["jobs"]["writer"]["reason"], "stale")
        c.write("writer.json", [run(1, task="write")])
        self.assertEqual(self.local_status()["jobs"]["writer"]["reason"], "fresh")

    def test_group_refusals(self):
        root = dict(self.job, group="sync")
        child = dict(root, id="writer", task="write", requires=["daily"])
        for jobs in ([child, root], [root, dict(child, group="another")],
                     [dict(root, requires=["daily"])], [dict(root, peer="missing")],
                     [dict(root, failures={"0": "success"})], [dict(root, task="--help")]):
            self.configure(jobs=jobs)
            self.cli("--local", code=2)
        self.assertFalse((self.case.root / "log").exists())

    @unittest.skipUnless(PLATFORM == "darwin", "macOS launchd")
    def test_failed_command_does_not_disable_agent(self):
        self.configure(schedule={"launchd": "com.example.apply"})
        self.case.write("disabled", "disabled services = {}\n")
        self.case.write("schedule", "type = LaunchAgent\nlast exit code = 1\n")
        self.case.write("apply.json", [run(1, task="apply", status="failed", code=1)])
        checks = {c["name"]: c["state"] for c in self.local_status(1)["checks"]}
        self.assertEqual(checks["Apply"], "attention")
        self.assertEqual(checks["LaunchAgent"], "ok")
        self.case.write("disabled", 'disabled services = {\n"com.example.apply" => disabled\n}\n')
        checks = {c["name"]: c["state"] for c in self.local_status(1)["checks"]}
        self.assertEqual(checks["LaunchAgent"], "attention")

    def test_disabled_schedule_overrides_grace(self):
        self.case.write("runs.json", [])
        job = dict(self.job, enrolledAt=ago(30), graceUntil=ago(-60))
        writer = dict(self.job, id="writer", task="write", graceFrom="daily")
        self.case.write("tasks", [{"name": "refresh"}, {"name": "write"}])
        self.case.write("writer.json", [run(90, task="write")])
        if PLATFORM == "linux":
            job.update(systemd="refresh.timer")
            self.case.write("schedule", "LoadState=loaded\nActiveState=active\nUnitFileState=disabled\n")
        else:
            job.update(launchd="com.example.refresh", hour=4, minute=15)
            self.case.write("schedule", 'type = LaunchAgent\n"Hour" => 4\n"Minute" => 15\n')
            self.case.write("disabled", 'disabled services = {\n"com.example.refresh" => disabled\n}\n')
        self.configure(jobs=[job, writer])
        blocked = self.local_status(1)["jobs"]
        self.assertEqual(blocked["daily"]["reason"], "schedule")
        self.assertEqual(blocked["writer"]["reason"], "stale")
        if PLATFORM == "linux":
            self.case.write("schedule", "LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n")
        else:
            self.case.write("disabled", 'disabled services = {\n"com.example.refresh" => true\n}\n')
            self.assertEqual(self.local_status(1)["jobs"]["daily"]["reason"], "schedule")
            self.case.write("disabled", 'disabled services = {\n"com.example.refresh" => false\n}\n')
        self.assertEqual(self.local_status()["jobs"]["daily"]["reason"], "grace")

    @unittest.skipUnless(PLATFORM == "darwin", "macOS app bundles")
    def test_self_managed(self):
        self.configure(packages=[dict(id="editor", tool="github:example/editor", bundle="Editor.app", seed="5.0")])
        app = self.local_status()["packages"]["editor"]
        self.assertTrue(app["selfManaged"])
        self.assertEqual(app["installed"], ["7.2"])
        self.assertEqual(app["seed"], "5.0")
        self.assertEqual(app["selected"], [])
        self.assertEqual(app["eligibility"], "self-managed")

    def test_notification_owner(self):
        self.case.stub("osascript", "exit 0")
        self.case.write("runs.json", [run(5, status="failed", code=1)])
        self.configure(jobs=[dict(self.job, notify=False)])
        self.assertIn("Job / daily", self.cli("--dashboard", "~/dashboard", "--notify"))
        self.assertIn("Job / daily", self.case.path("dashboard/machine-health.html").read_text())
        state = self.case.path(".local/state/machines/health-notification.json")
        self.assertFalse(state.exists())
        self.configure(jobs=[self.job])
        self.cli("--dashboard", "~/dashboard", "--notify")
        self.assertEqual(json.loads(state.read_text()), ["Here: Job / daily"])

    def test_invalid_policy_stops_before_probes(self):
        for options in (
            dict(jobs=[self.job, self.job]),
            dict(jobs=[dict(self.job, id="Daily")]),
            dict(jobs=[dict(self.job, id="x" * 49)]),
            dict(jobs=[dict(self.job, task="--help")]),
            dict(jobs=[dict(self.job, maxAgeMinutes=0)]),
            dict(jobs=[dict(self.job, graceUntil="forever")]),
            dict(jobs=[dict(self.job, hour=27, minute=1)]),
            dict(packages=[dict(self.package, tool="--version")]),
            dict(packages=[self.package, self.package]),
            dict(packages=[dict(self.package, id="Runtime")]),
            dict(packages=[dict(self.package, id="1runtime")]),
            dict(unreachable="ok"),
        ):
            with self.subTest(options=options):
                self.configure(**options)
                self.cli("--local", code=2)
        self.assertFalse((self.case.root / "log").exists())

    def test_observer_selects_only_local_granted_ids(self):
        self.configure(observers=["policy"], packages=[self.package, dict(id="other", tool="other")],
                       jobs=[self.job, dict(self.job, id="second")])
        c = self.case
        directory = c.path(".config/machines/observers")
        directory.mkdir(parents=True, mode=0o700)
        executable = c.write("policy", f"""#!/bin/sh
IFS= read -r request || exit 1
printf '%s' "$request" > '{c.home}/request'
echo '{{"protocol":"observe.v1","state":"info","detail":"Observed"}}'
""", 0o700)
        grant = dict(protocol="observe.v1", host="Here", config=str(c.path("machines.config.json")),
                     executable=str(executable), sha256=hashlib.sha256(executable.read_bytes()).hexdigest(),
                     versions=[])
        c.write(directory / "policy.json", grant)
        self.local_status()
        self.assertEqual(json.loads(c.path("request").read_text())["facts"], {"versions": {}})
        c.write(directory / "policy.json", dict(grant, packages=["runtime"], jobs=["daily"]))
        snapshot = self.local_status()
        facts = json.loads(c.path("request").read_text())["facts"]
        self.assertEqual(facts, {"versions": {}, "packages": {"runtime": snapshot["packages"]["runtime"]},
                                 "jobs": {"daily": snapshot["jobs"]["daily"]}})

    def test_mixed_probes_and_dashboard_replacement(self):
        peers = [dict(self.peer, name=f"Host{i}", ssh=f"host{i}", unreachable="info") for i in range(10)]
        self.configure(*peers, packages=[self.package], jobs=[self.job])
        dashboard = self.case.path("dashboard")
        report = dashboard / "machine-health.json"
        report.mkdir(parents=True)
        self.cli("--dashboard", str(dashboard), "--json", code=1)
        self.assertEqual(list(dashboard.iterdir()), [report])
        report.rmdir()
        previous = self.case.write("previous", "keep")
        report.symlink_to(previous)
        self.case.stub("ssh", """
echo start >> "$HOME/probes"
sleep 0.4
echo stop >> "$HOME/probes"
exit 255
""")
        result = json.loads(self.cli("--dashboard", str(dashboard), "--json"))
        events = self.case.path("probes").read_text().splitlines()
        self.assertEqual(events.count("start"), len(peers))
        self.assertEqual(events.count("stop"), len(peers))
        active = 0
        for event in events:
            active += 1 if event == "start" else -1
            self.assertLessEqual(active, 8)
        self.assertEqual(previous.read_text(), "keep")
        self.assertFalse(report.is_symlink())
        self.assertEqual(json.loads(report.read_text()), result)
        self.assertEqual([h["host"] for h in result["hosts"]], ["Here", *(p["name"] for p in peers)])
        local = result["hosts"][0]
        self.assertEqual(local["jobs"]["daily"]["reason"], "fresh")
        self.assertIn("runtime", local["packages"])
        for peer in result["hosts"][1:]:
            self.assertEqual(peer["checks"][0]["state"], "info")

    def test_peer_policy(self):
        self.configure(self.peer)
        self.assertEqual(json.loads(self.cli("--json", code=1))["hosts"][1]["checks"][0]["state"], "unknown")
        self.configure(dict(self.peer, unreachable="info"))
        self.assertEqual(json.loads(self.cli("--json"))["hosts"][1]["checks"][0]["state"], "info")
        self.case.write("peer.json", "invalid")
        self.assertEqual(json.loads(self.cli("--json", code=1))["hosts"][1]["checks"][0]["state"], "unknown")
        self.configure(packages=[self.package], jobs=[self.job])
        self.case.write("runs.json", [run(130)])
        peer = dict(self.local_status(1), host="Away")
        self.case.write("peer.json", peer)
        self.configure(dict(self.peer, unreachable="info"))
        observed = json.loads(self.cli("--json", code=1))["hosts"][1]
        self.assertEqual(observed["jobs"], peer["jobs"])
        self.assertEqual(observed["packages"], peer["packages"])
        peer["jobs"]["daily"]["state"] = "ok"
        self.case.write("peer.json", peer)
        self.assertEqual(json.loads(self.cli("--json", code=1))["hosts"][1]["checks"][0]["state"], "unknown")
        self.configure(dict(self.peer, jobs=[self.job]))
        peer.pop("jobs")
        peer["checks"] = [c for c in peer["checks"] if c["name"] != "Job / daily"]
        self.case.write("peer.json", peer)
        old = json.loads(self.cli("--json", code=1))["hosts"][1]
        self.assertIn(("Job / daily", "unknown"), [(c["name"], c["state"]) for c in old["checks"]])


if __name__ == "__main__":
    unittest.main()
