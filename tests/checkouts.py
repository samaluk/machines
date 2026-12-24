"""Exercise the installed CLI with real Git repositories in a disposable home."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

BINARY = Path(sys.argv.pop(1)).resolve()


class Checkouts(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.env = dict(HOME=str(self.home), PATH=os.environ["PATH"], GIT_CONFIG_NOSYSTEM="1",
                        MACHINES_CONFIG=str(self.home / "config.json"), GIT_TERMINAL_PROMPT="0")
        self.source = self.home / "source"
        self.dev = self.home / "my project"
        self.origin = self.home / "upstream.git"
        self.git(self.home, "init", "-q", "--bare", "-b", "main", self.origin)
        self.git(self.home, "clone", "-q", self.origin, self.source)
        self.commit(self.source, "tracked", "base")
        self.git(self.source, "push", "-q", "origin", "main")
        self.git(self.home, "clone", "-q", self.origin, self.dev)
        self.base = self.git(self.dev, "rev-parse", "HEAD")
        self.commit(self.source, "tracked", "new")
        self.git(self.source, "push", "-q", "origin", "main")
        self.tip = self.git(self.source, "rev-parse", "HEAD")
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

    def test_recheck_after_fetch(self):
        wrapper = self.home / "git"
        real = shutil.which("git")
        wrapper.write_text(f"""#!/bin/sh
case " $* " in
  *" fetch "*) "{real}" "$@" || exit 1
    echo edit > "$HOME/my project/tracked" ;;
  *) exec "{real}" "$@" ;;
esac
""")
        wrapper.chmod(0o755)
        self.env["PATH"] = str(self.home) + os.pathsep + self.env["PATH"]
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


if __name__ == "__main__":
    unittest.main()
