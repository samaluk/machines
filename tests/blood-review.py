"""Exercise the CI entry point against isolated Git trees."""

import json
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class BloodReview(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.repo = Path(directory.name)
        self.git("init", "-q")
        for name in (
            "mise.toml",
            "mise.lock",
            "scripts/linux.Dockerfile",
            "package.lock",
            "package.blood",
        ):
            path = self.repo / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes((ROOT / name).read_bytes())
        self.report = self.repo / "docs/blood-reviews/update.json"
        self.report.parent.mkdir(parents=True)
        self.snapshot()
        self.git("tag", "base")

    def git(self, *args):
        subprocess.run(["git", *args], cwd=self.repo, check=True)

    def snapshot(self):
        self.git("add", ".")
        self.git(
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.org",
            "commit",
            "--allow-empty",
            "-qm",
            "snapshot",
        )

    def check(self, success, report=None):
        if report is not None:
            self.report.write_text(json.dumps(report))
        self.snapshot()
        run = subprocess.run(
            [sys.executable, "-I", ROOT / "scripts/blood-review.py", "base", "HEAD"],
            cwd=self.repo,
            capture_output=True,
            text=True,
        )
        self.assertEqual(run.returncode == 0, success, run.stderr)
        return run.stdout

    def test_unrelated(self):
        (self.repo / "README.md").write_text("Documentation")
        self.check(True)

    def test_review(self):
        lock = self.repo / "package.lock"
        lock.write_text(
            re.sub(
                r"refs/tags/v0\.0\.(\d+)", lambda m: f"refs/tags/v0.0.{int(m[1]) + 2}", lock.read_text()
            )
        )
        report = json.loads(self.check(False))
        self.assertEqual(len(report["releases"]), 2)
        self.assertEqual(set(report["changes"]), {"verify", "toml"})
        review = dict(
            features="New parser accepts inline tables",
            workarounds="Remove the local parsing fallback",
            decision="adopt",
            reason="Preserve comments on inline edits",
            proof="Ran byte comparison on edited files",
        )
        report["reviews"] = {"toml": review}
        self.check(False, report)
        report["releases"] = dict.fromkeys(
            report["releases"], "Inline table parsing now preserves whitespace"
        )
        report["releases"][next(iter(report["releases"]))] = "Parser now accepts inline table syntax"
        self.check(False, report)
        report["reviews"]["verify"] = dict(review, decision="defer")
        self.check(False, report)
        report["reviews"]["verify"]["follow_up"] = "https://github.com/samaluk/machines/issues/1"
        self.check(True, report)
        review["proof"] = "TODO fill this in later"
        self.check(False, report)
        review["proof"] = "Ran byte comparison on edited files"
        original = report["changes"]["verify"][1]["commit"]
        report["changes"]["verify"][1]["commit"] = "a" * 40
        self.check(False, report)

        report["changes"]["verify"][1]["commit"] = original
        other = self.report.with_name("verify.json")
        other.write_text(
            json.dumps(
                {
                    "changes": {"verify": report["changes"].pop("verify")},
                    "reviews": {"verify": report["reviews"].pop("verify")},
                    "releases": report["releases"],
                }
            )
        )
        self.check(True, report)
        self.report.with_name("duplicate.json").write_text(json.dumps(report))
        self.check(False, report)

    def test_commit_only(self):
        lock = self.repo / "package.lock"
        lock.write_text(
            re.sub(r'commit: "[a-f0-9]+"', 'commit: "' + "b" * 40 + '"', lock.read_text(), count=1)
        )
        report = json.loads(self.check(False))
        self.assertEqual(list(report["changes"]), ["toml"])
        self.assertIn("/compare/", next(iter(report["releases"])))

        lock.write_text(
            re.sub(
                r"refs/tags/v0\.0\.(\d+)",
                lambda m: f"refs/tags/v0.0.{int(m[1]) + 1}",
                lock.read_text(),
                count=1,
            )
        )
        evidence = json.loads(self.check(False))["releases"]
        self.assertEqual(len(evidence), 2)
        self.assertTrue(report["releases"].keys() <= evidence.keys())

    def test_image_checksum(self):
        path = self.repo / "scripts/linux.Dockerfile"
        path.write_text(path.read_text().replace("sum=", "sum=0", 1))
        self.assertEqual(list(json.loads(self.check(False))["changes"]), ["compiler"])


if __name__ == "__main__":
    unittest.main()
