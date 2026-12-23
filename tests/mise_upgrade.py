#!/usr/bin/env python3
"""Install, upgrade and roll back Machines through mise's github backend.

    tests/mise_upgrade.py OLD_ARCHIVE NEW_ARCHIVE

Archives are named machines-<version>-<os>-<arch>.tar.gz. A local server stands in for the GitHub
API, and mise gets an isolated home, so nothing is published or installed for the user. Files a
previous version applied must stay converged under the other version, in both directions.
"""

import functools
import hashlib
import http.server
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading

CONFIG = """[homes."studio/codex"]
harness = "codex"
path = "~/codex"
scope = "studio"

[modules.codex.scopes.studio.config]
model = "studio/nova"
model_reasoning_effort = "high"

[modules.cli-guidance]
blocks = [{ id = "demo", source = "~/body.md" }]
"""


class Releases(http.server.BaseHTTPRequestHandler):
    def __init__(self, archives, *arguments):
        self.archives = archives
        super().__init__(*arguments)

    def log_message(self, *_):
        pass

    def do_GET(self):
        base = f"http://127.0.0.1:{self.server.server_port}"
        releases = [
            {
                "tag_name": f"v{version}", "name": f"v{version}", "draft": False, "prerelease": False,
                "created_at": "2026-01-01T00:00:00Z", "published_at": "2026-01-01T00:00:00Z",
                "assets": [
                    {"name": path.name, "size": path.stat().st_size, "url": f"{base}/files/{path.name}",
                     "browser_download_url": f"{base}/files/{path.name}", "digest": "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()}
                ],
            }
            for version, path in self.archives.items()
        ][::-1]
        name = self.path.split("?")[0].rsplit("/", 1)[-1]
        if "/files/" in self.path:
            body = next(path for path in self.archives.values() if path.name == name).read_bytes()
        elif "/releases/tags/" in self.path:
            found = [release for release in releases if release["tag_name"] == name]
            if not found:
                return self.send_error(404)
            body = json.dumps(found[0]).encode()
        elif name == "latest":
            body = json.dumps(releases[0]).encode()
        elif name == "releases":
            body = json.dumps(releases).encode()
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main(old, new):
    mise = shutil.which("mise")
    assert mise, "Put mise on PATH."
    archives = {re.match(r"machines-(\d+\.\d+\.\d+)-", path.name)[1]: path for path in (old, new)}
    before, after = archives
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Releases, archives))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(prefix="machines-mise-") as directory:
        root = pathlib.Path(os.path.realpath(directory))
        home, project = root / "home", root / "project"
        for path in (home / "codex", project):
            path.mkdir(parents=True)
        (home / "body.md").write_text("Guidance\n")
        (home / "codex/config.toml").write_text("# mine\nmodel = 'old' # note\n")
        (project / "machines.config.toml").write_text(CONFIG)
        env = {
            "HOME": str(home), "PATH": "/usr/bin:/bin", "NO_COLOR": "1", "MISE_CEILING_PATHS": str(root),
            "MISE_USE_VERSIONS_HOST": "false", "MISE_SYSTEM_CONFIG_DIR": str(root / "system"), "MISE_YES": "1",
        }

        def run(*command, expected=0):
            result = subprocess.run(command, cwd=project, env=env, capture_output=True, text=True, timeout=120)
            assert result.returncode == expected, f"{command}: {result.returncode}\n{result.stdout}{result.stderr}"
            return result.stdout

        def select(version):
            tool = f'"github:samaluk/machines" = {{ version = "{version}", api_url = "http://127.0.0.1:{server.server_port}" }}\n'
            (project / "mise.toml").write_text(f"[tools]\n{tool}")
            run(mise, "trust", "-q", "mise.toml")
            run(mise, "install")
            assert run(mise, "exec", "--", "machines", "--version").strip() == f"machines v{version}"
            where = pathlib.Path(run(mise, "where", "github:samaluk/machines").strip())
            assert [path.name for path in where.iterdir() if not path.name.startswith(".")] == ["machines"]

        def machines(*args, expected=0):
            return run(mise, "exec", "--", "machines", *args, expected=expected)

        select(before)
        machines("plan", "--check", expected=1)
        review = machines("plan", "--json")
        machines("apply", "--yes")
        applied = {path: path.read_bytes() for path in (home / "codex").iterdir()}
        print(f"ok installed {before} and applied")

        select(after)
        machines("plan", "--check")
        (home / "body.md").write_text("Changed\n")
        machines("apply", "--yes")
        print(f"ok upgraded to {after}: nothing to change, then applied an edit")

        select(before)
        machines("plan", "--check")
        for path, contents in applied.items():
            path.write_bytes(contents)
        (home / "body.md").write_text("Guidance\n")
        machines("plan", "--check")
        print(f"ok rolled back to {before}: nothing to change")

        # A plan reviewed under one version is honored by the other, because hashes agree.
        for path in applied:
            path.unlink()
        (home / "codex/config.toml").write_text("# mine\nmodel = 'old' # note\n")
        (project / "review.json").write_text(review)
        select(after)
        machines("apply", "--yes", "--plan", "review.json")
        assert {path: path.read_bytes() for path in (home / "codex").iterdir()} == applied
        print(f"ok {after} applied a plan reviewed with {before}, byte for byte")
    server.shutdown()


main(*(pathlib.Path(argument).resolve(strict=True) for argument in sys.argv[1:3]))
