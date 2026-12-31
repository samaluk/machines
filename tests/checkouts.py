"""Exercise the installed CLI with real Git repositories in a disposable home."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

BINARY = Path(sys.argv.pop(1)).resolve()


class Checkouts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._template_tmp = tempfile.TemporaryDirectory()
        cls._template = Path(cls._template_tmp.name).resolve()
        env = dict(HOME=str(cls._template), PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0")
        git = lambda path, *args: subprocess.check_output(
            ["git", "-c", "user.name=Tester", "-c", "user.email=test@example.org", *args],
            cwd=path, env=env, text=True, stderr=subprocess.DEVNULL,
        ).strip()
        origin = cls._template / "upstream.git"
        source = cls._template / "source"
        dev = cls._template / "my project"
        git(cls._template, "init", "-q", "--bare", "-b", "main", origin)
        git(cls._template, "clone", "-q", origin, source)
        (source / "tracked").write_text("base")
        git(source, "add", "tracked")
        git(source, "commit", "-qm", "fixture")
        git(source, "push", "-q", "origin", "main")
        git(cls._template, "clone", "-q", origin, dev)
        cls._base = git(dev, "rev-parse", "HEAD")
        (source / "tracked").write_text("new")
        git(source, "add", "tracked")
        git(source, "commit", "-qm", "fixture")
        git(source, "push", "-q", "origin", "main")
        cls._tip = git(source, "rev-parse", "HEAD")

    @classmethod
    def tearDownClass(cls):
        cls._template_tmp.cleanup()

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        shutil.copytree(self._template, self.home, dirs_exist_ok=True)
        self.env = dict(HOME=str(self.home), PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1",
                        MACHINES_CONFIG=str(self.home / "config.json"), GIT_TERMINAL_PROMPT="0")
        self.source = self.home / "source"
        self.dev = self.home / "my project"
        self.origin = self.home / "upstream.git"
        old_origin = str(self._template / "upstream.git")
        new_origin = str(self.origin)
        for repo in (self.source, self.dev):
            cfg = repo / ".git" / "config"
            cfg.write_text(cfg.read_text().replace(old_origin, new_origin))
        self.base = self._base
        self.tip = self._tip
        self.configure()

    def git(self, path, *args):
        return subprocess.check_output(["git", "-c", "user.name=Tester", "-c", "user.email=test@example.org",
                                        *args], cwd=path, env=self.env, text=True).strip()

    def commit(self, path, name, contents):
        (path / name).write_text(contents)
        self.git(path, "add", name)
        self.git(path, "commit", "-qm", "fixture")

    def configure(self, extra=(), **changes):
        repo = dict(name="demo", path="~/my project", branch="main", origins=[str(self.origin)])
        repo.update(changes)
        config = {
            "bootstrap": {"executable": "/usr/bin/false"},
            "status": {"applyTask": "test", "hosts": [{"name": "test", "os": sys.platform}]},
            "modules": {"checkouts": {"maxAgeMinutes": 45, "repositories": [repo, *extra]}},
        }
        Path(self.env["MACHINES_CONFIG"]).write_text(json.dumps(config))

    def cli(self, *args, code=0):
        result = subprocess.run([BINARY, *args], cwd=self.home, env=self.env, text=True, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def sync(self, **kwargs):
        return self.cli("run", "checkouts", "sync", "--yes", **kwargs)

    def snapshot(self):
        return (self.git(self.dev, "rev-parse", "HEAD"), self.git(self.dev, "branch", "--show-current"),
                self.git(self.dev, "ls-files", "--stage"), self.git(self.dev, "stash", "list"),
                {p.name: p.read_bytes() for p in self.dev.iterdir() if p.is_file()})

    def skip(self, reason):
        before = self.snapshot()
        self.assertIn(reason, self.sync())
        self.assertEqual(self.snapshot(), before)

    def test_preview_confirmation_and_repeat(self):
        self.cli("run", "checkouts", "sync", code=1)
        self.assertIn("current", self.cli("run", "checkouts", "plan"))
        self.assertEqual(self.git(self.dev, "rev-parse", "origin/main"), self.base)
        hook = self.dev / ".git/hooks/post-merge"
        hook.write_text("#!/bin/sh\ntouch hook-ran\n")
        hook.chmod(0o755)
        self.git(self.dev, "config", "hook.test.event", "post-merge")
        self.git(self.dev, "config", "hook.test.command", "touch configured-hook-ran")
        self.git(self.dev, "worktree", "add", "-qb", "topic", self.home / "linked")
        self.assertIn("updated", self.sync())
        self.assertEqual(self.git(self.dev, "rev-parse", "HEAD"), self.tip)
        self.assertEqual((self.dev / "tracked").read_text(), "new")
        self.assertFalse((self.dev / "hook-ran").exists())
        self.assertFalse((self.dev / "configured-hook-ran").exists())
        self.assertEqual(self.git(self.home / "linked", "rev-parse", "HEAD"), self.base)
        self.skip("current")
        self.configure(path="~/linked", branch="topic")
        self.skip("linked")

    def test_failed_stdout_does_not_interrupt_sync(self):
        second = self.home / "second"
        shutil.copytree(self.dev, second)
        self.configure(extra=[dict(name="second", path="~/second", branch="main", origins=[str(self.origin)])])
        with open(os.devnull, "rb") as read_only:
            result = subprocess.run(
                [BINARY, "run", "checkouts", "sync", "--yes"], cwd=self.home, env=self.env,
                stdout=read_only, stderr=subprocess.PIPE, timeout=15,
            )
        self.assertEqual((result.returncode, result.stderr), (1, b""))
        for name, path in (("demo", self.dev), ("second", second)):
            self.assertEqual(self.git(path, "rev-parse", "HEAD"), self.tip)
            receipt = self.home / f".local/state/machines/checkouts/{name}.json"
            self.assertTrue(json.loads(receipt.read_text())["success"])

    def test_local_work_is_untouched(self):
        self.git(self.dev, "config", "merge.autoStash", "true")
        (self.dev / "tracked").write_text("edit")
        self.skip("dirty")
        self.git(self.dev, "add", "tracked")
        self.skip("dirty")
        self.git(self.dev, "restore", "--staged", "--worktree", "tracked")
        (self.dev / "new").write_text("untracked")
        self.skip("dirty")
        (self.dev / "new").unlink()
        self.git(self.dev, "switch", "-qc", "feature")
        self.skip("branch")
        self.git(self.dev, "switch", "-q", "--detach")
        self.skip("detached")
        self.git(self.dev, "switch", "-q", "main")
        for name in ("MERGE_HEAD", "index.lock", "rebase-merge", "CHERRY_PICK_HEAD", "BISECT_LOG"):
            marker = self.dev / ".git" / name
            marker.write_text(self.base)
            self.skip("busy")
            marker.unlink()
        self.assertEqual(self.git(self.dev, "rev-parse", "origin/main"), self.base)

    def test_refuse_hidden_edits_and_custom_merge(self):
        self.git(self.dev, "config", "branch.main.mergeOptions", "--squash")
        self.skip("custom merge options")
        self.git(self.dev, "config", "--unset", "branch.main.mergeOptions")
        self.git(self.dev, "update-index", "--assume-unchanged", "tracked")
        (self.dev / "tracked").write_text("hidden edit")
        self.skip("special index flags")
        self.assertEqual(self.git(self.dev, "rev-parse", "origin/main"), self.base)

    def test_promisor_boolean(self):
        self.git(self.dev, "config", "remote.origin.promisor", "false")
        self.git(self.dev, "config", "remote.backup.promisor", "yes")
        self.skip("partial clone")
        self.git(self.dev, "config", "remote.backup.promisor", "off")
        self.git(self.dev, "config", "remote.origin.partialclonefilter", "blob:none")
        self.skip("partial clone")
        self.git(self.dev, "config", "--unset", "remote.origin.partialclonefilter")
        self.assertEqual(self.git(self.dev, "rev-parse", "origin/main"), self.base)
        self.assertIn("updated", self.sync())
        self.assertEqual(self.git(self.dev, "rev-parse", "HEAD"), self.tip)

    def test_partial_clone(self):
        self.git(self.origin, "config", "uploadpack.allowFilter", "true")
        self.dev.rename(self.home / "full")
        self.git(self.home, "clone", "-q", "--filter=blob:none", self.origin.as_uri(), self.dev)
        self.configure(origins=[self.origin.as_uri()])
        self.git(self.source, "rm", "-q", "tracked")
        self.commit(self.source, "replacement", "new blob")
        self.git(self.source, "push", "-q", "origin", "main")
        self.skip("partial clone")
        self.assertEqual(self.git(self.dev, "rev-parse", "origin/main"), self.tip)

    def test_remapped_upstream(self):
        self.git(self.dev, "config", "remote.origin.fetch", "+refs/heads/stable:refs/remotes/origin/main")
        self.git(self.dev, "config", "branch.main.merge", "refs/heads/stable")
        self.assertEqual(self.git(self.dev, "rev-parse", "--symbolic-full-name", "@{upstream}"),
                         "refs/remotes/origin/main")
        self.skip("different upstream branch")
        self.assertEqual(self.git(self.dev, "rev-parse", "origin/main"), self.base)

    def test_duplicate_expanded_path(self):
        self.configure(extra=[dict(name="alias", path=str(self.dev), origins=[str(self.origin)])])
        self.sync(code=2)
        self.assertEqual(self.git(self.dev, "rev-parse", "origin/main"), self.base)
        self.assertFalse((self.home / ".local/state/machines/checkouts").exists())

    def edit_after(self, command, filename):
        wrapper = self.home / "git"
        real = shutil.which("git")
        wrapper.write_text(f"""#!/bin/sh
case " $* " in
  *" {command} "*) "{real}" "$@" || exit 1
    echo edit > "$HOME/my project/{filename}" ;;
  *) exec "{real}" "$@" ;;
esac
""")
        wrapper.chmod(0o755)
        self.env["PATH"] = str(self.home) + os.pathsep + self.env["PATH"]

    def test_leftover_after_merge(self):
        self.edit_after("merge", "leftover")
        self.assertIn("worktree dirty after fast-forward", self.sync(code=1))
        self.assertEqual(self.git(self.dev, "rev-parse", "HEAD"), self.tip)
        self.assertEqual((self.dev / "leftover").read_text(), "edit\n")
        receipt = self.home / ".local/state/machines/checkouts/demo.json"
        self.assertFalse(json.loads(receipt.read_text())["success"])

    def test_recheck_after_fetch(self):
        self.edit_after("fetch", "tracked")
        self.assertIn("dirty checkout", self.sync())
        self.assertEqual(self.git(self.dev, "rev-parse", "HEAD"), self.base)
        self.assertEqual(self.git(self.dev, "rev-parse", "origin/main"), self.tip)
        self.assertEqual((self.dev / "tracked").read_text(), "edit\n")

    def test_health(self):
        receipt = self.home / ".local/state/machines/checkouts/demo.json"

        def check(state, detail):
            # The stub mise checks always need attention.
            report = json.loads(self.cli("status", "--local", "--json", code=1))
            item, = [c for c in report["checks"] if c["name"] == "Checkout · demo"]
            self.assertEqual(item["state"], state)
            self.assertIn(detail, item["detail"])

        check("attention", "no sync receipt")
        self.assertFalse(receipt.exists())
        self.sync()
        check("ok", "current")
        data = json.loads(receipt.read_text())
        self.assertEqual(receipt.stat().st_mode & 0o077, 0)
        data["checkedAt"] = "2000-01-01T00:00:00Z"
        receipt.write_text(json.dumps(data))
        check("attention", "stale")
        self.origin.rename(self.home / "offline")
        self.assertIn("fetch failed", self.sync(code=1))
        check("attention", "last sync failed")
        (self.dev / "tracked").write_text("edit")
        check("info", "dirty checkout")

    def test_targets_and_os(self):
        other = dict(name="second", path="~/absent", origins=[str(self.origin)])
        self.configure(extra=[other])
        self.cli("run", "checkouts", "sync", "--yes", "--target", "unknown", code=1)
        self.assertIn("absent", self.cli("run", "checkouts", "sync", "--yes", "--target", "second"))
        self.assertEqual(self.git(self.dev, "rev-parse", "HEAD"), self.base)
        other["name"] = "demo"
        self.configure(extra=[other])
        self.sync(code=2)
        other["os"] = "linux" if sys.platform == "darwin" else "darwin"
        self.configure(extra=[other])
        self.assertIn("updated", self.sync())

    def test_diverged_and_ahead(self):
        self.commit(self.dev, "local", "mine")
        self.skip("diverged")
        self.git(self.dev, "merge", "-qm", "join", "origin/main")
        self.skip("ahead")

    def test_ignored_collision(self):
        (self.dev / ".git/info/exclude").write_text("private\n")
        (self.dev / "private").write_text("mine")
        self.commit(self.source, "private", "theirs")
        self.git(self.source, "push", "-q", "origin", "main")
        before = self.snapshot()
        self.sync(code=1)
        self.assertEqual(self.snapshot(), before)

    def test_mismatched_origin_and_validation(self):
        self.git(self.dev, "config", "url.https://hidden@example.invalid/.insteadOf", str(self.origin))
        output = self.sync(code=1)
        self.assertNotIn("hidden", output)
        self.assertIn("unexpected origin", output)
        self.git(self.dev, "remote", "set-url", "origin", "https://hidden@example.invalid/wrong")
        output = self.sync(code=1)
        self.assertNotIn("hidden", output)
        self.assertIn("origin", output)
        for invalid in (dict(path="relative"), dict(branch="-bad"), dict(branch="a..b"), dict(origins=[])):
            self.configure(**invalid)
            self.sync(code=2)


def run_parallel():
    started = time.perf_counter()
    tests = list(unittest.defaultTestLoader.loadTestsFromTestCase(Checkouts))
    Checkouts.setUpClass()
    try:
        def execute(test):
            result = unittest.TestResult()
            test.run(result)
            return result

        workers = min(os.cpu_count() or 1, len(tests), 8)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(execute, tests))
    finally:
        Checkouts.tearDownClass()
    failures = [item for r in results for item in r.failures]
    errors = [item for r in results for item in r.errors]
    for test, trace in failures + errors:
        print(f"FAIL: {test}\n{trace}", file=sys.stderr)
    elapsed = time.perf_counter() - started
    print(f"Ran {len(tests)} tests in {elapsed:.3f}s\n", file=sys.stderr)
    if failures or errors:
        print(f"FAILED (failures={len(failures)}, errors={len(errors)})", file=sys.stderr)
        sys.exit(1)
    print("OK", file=sys.stderr)


if __name__ == "__main__":
    if len(sys.argv) > 1:
        unittest.main()
    else:
        run_parallel()
