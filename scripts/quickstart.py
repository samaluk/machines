#!/usr/bin/env python3
"""Walk through the README quickstart with an isolated home and mise state.

    scripts/quickstart.py PATH_TO_MACHINES             a local executable
    scripts/quickstart.py --published OWNER/REPO TAG   a release installed through mise
"""

import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
from urllib.parse import quote

REPOSITORY = pathlib.Path(__file__).resolve().parent.parent
FILES = ["mise.toml", "machines.config.toml", "hello.txt"]


def version():
    return re.search(r'VERSION: str = "(.*)"', (REPOSITORY / "src/version.blood").read_text())[1]


def main(arguments):
    mise = shutil.which("mise")
    published = arguments[:1] == ["--published"]
    if published:
        usable = len(arguments) == 3 and re.fullmatch(r"[\w.-]+/[\w.-]+", arguments[1]) and re.fullmatch(r"v\d+\.\d+\.\d+([-+][\w.+-]+)?", arguments[2])
    else:
        usable = len(arguments) == 1
    if not mise or not usable:
        sys.exit("Put mise on PATH.\n" + __doc__)
    with tempfile.TemporaryDirectory(prefix="machines-quickstart-") as directory:
        walk(pathlib.Path(os.path.realpath(directory)), mise, arguments, published)


def isolated_run(root, mise, published):
    home, setup, tools = root / "home", root / "setup", root / "bin"
    for path in (home, setup, tools):
        path.mkdir()
    (tools / "mise").symlink_to(mise)
    # mise applies system resources through sudo whenever it works without a password.
    (tools / "sudo").write_text("#!/bin/sh\nexit 1\n")
    (tools / "sudo").chmod(0o755)
    env = {
        "HOME": str(home),
        "TMPDIR": str(root),
        "PATH": f"{tools}:/usr/bin:/bin",
        "LC_ALL": "C",
        "NO_COLOR": "1",
        "XDG_CONFIG_HOME": str(root / "config"),
        "XDG_CACHE_HOME": str(root / "cache"),
        "XDG_DATA_HOME": str(root / "data"),
        "MISE_STATE_DIR": str(root / "state"),
        "MISE_SYSTEM_CONFIG_DIR": str(root / "system"),
        "MISE_CEILING_PATHS": str(root),
        "MISE_USE_VERSIONS_HOST": "false",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_TERMINAL_PROMPT": "0",
    }

    def run(*command, expected=0):
        result = subprocess.run(command, cwd=setup, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=180 if published else 20)
        codes = (expected,) if isinstance(expected, int) else expected
        assert result.returncode in codes, f"{command}: {result.returncode}\n{result.stdout}{result.stderr}"
        return result

    return run


def walk(root, mise, arguments, published):
    home, setup = root / "home", root / "setup"
    run = isolated_run(root, mise, published)
    if published:
        _, repository, tag = arguments
        base = f"https://raw.githubusercontent.com/{repository}/{quote(tag, safe='')}/examples/quickstart"
        for name in FILES:
            run("curl", "-q", "-fsSL", "--max-time", "20", "--retry", "4", "--retry-all-errors", "--retry-max-time", "90", "--output", name, f"{base}/{name}")
        # mise also accepts releases tagged without "v" for a plain version request.
        tool = f"github:{repository}[version_regex=^{re.escape(tag)}$]@{tag[1:]}"
        prefix = ["mise", "exec", tool, "--", "machines"]
    else:
        tag = f"v{version()}"
        prefix = [str(pathlib.Path(arguments[0]).resolve(strict=True))]
        for name in FILES:
            shutil.copy(REPOSITORY / "examples/quickstart" / name, setup / name)

    machines = lambda *args, expected=0: run(*prefix, *args, expected=expected)
    run("mise", "trust", "mise.toml")
    assert machines("--version").stdout.strip() == f"machines {tag}"
    described = json.loads(machines("bootstrap", "describe").stdout)
    assert described["selection"] == {"kind": "named", "name": "demo", "parts": "dotfiles"}
    assert described["directory"] == str(setup)

    target = home / ".config/machines-example/hello.txt"
    first = machines("bootstrap", "preview")
    assert "machines-example/hello.txt" in first.stdout + first.stderr
    assert not target.exists()
    machines("bootstrap", "apply", expected=1)
    assert not target.exists()
    machines("bootstrap", "apply", "--yes")
    assert target.read_text() == (setup / "hello.txt").read_text()
    second = machines("bootstrap", "preview")
    assert "all files are applied" in second.stdout + second.stderr

    if published:
        print(f"Quickstart passed using {repository} {tag} through mise without credentials.")
        return
    (setup / "machines.config.toml").write_text("[bootstrap\n")
    assert "Could not parse TOML configuration" in machines("--help", expected=2).stderr
    print("Quickstart passed with the standalone executable and isolated mise state.")


if __name__ == "__main__":
    main(sys.argv[1:])
