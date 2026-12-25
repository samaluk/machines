#!/usr/bin/env python3
"""Feed malformed arguments, settings and files to Machines. It may refuse them, never crash.

    tests/fuzz.py BINARY [--runs N] [--seed N]

A trap in the native executable exits with 101, and a fault with a signal. Every run uses a
private temporary home and a PATH whose tools are harmless stubs. Malformed settings can name paths
outside that home, so only commands that write nothing see them.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import os
import pathlib
import queue
import random
import re
import shutil
import subprocess
import tempfile

ODD = ["ä", "é", "😀", "\u2028", "\ufeff", "\x00", "\x7f", "\\", '"', "'", "`", "$", "{", "}", "[", "]", "#", "=", "--", "-", ".", "/", "//", ":", ",", "\n", "\r\n", " ", "%", "@", "*"]
NUMBERS = ["0", "-1", "9223372036854775807", "-9223372036854775808", "99999999999999999999", "1e400", "1e-400", "nan", "-inf", "0.1", "1_0", "0x7fffffffffffffff"]
TIMES = ["1700-01-01T00:00:00Z", "1700-01-01", "2262-01-01", "9999-12-31T23:59:59Z", "0001-01-01T00:00:00Z", "2300-01-01", "1600-01-01", "2026-13-01", "2026-02-30T00:00:00+99:99", "x"]
WORDS = ["plan", "apply", "status", "run", "bootstrap", "describe", "preview", "skill-layout", "codex-features", "project-plan", "--json", "--yes", "--check", "--module", "--local", "--help", "--", "-", "--only", "a,b", "--all", "--directory", ".", "codex", "claude", "catalog-status", "--target", "--no-json", "-h"]

READS = [["plan", "--json"], ["plan"], ["plan", "--check"], ["status", "--local"], ["status", "--json"], ["status", "--local", "--json"], ["skill-layout"], ["bootstrap", "describe"], ["run", "codex", "catalog-status"]]
WRITES = [["apply", "--yes"], ["apply", "--yes", "--plan", "plan.json"]]

SETTINGS = """[bootstrap]
directory = "."
defaultScope = "demo"
[bootstrap.scopes]
demo = "dotfiles,tools"

[homes."a/codex"]
harness = "codex"
path = "~/codex"
scope = "a"
[homes."a/claude"]
harness = "claude"
path = "~/claude"
scope = "a"
[homes."a/pi"]
harness = "pi"
path = "~/pi"
scope = "a"
[homes."a/opencode"]
harness = "opencode"
path = "~/opencode"
scope = "a"

[modules.codex]
cpa = { root = "~/cpa" }
gatewayCatalogs = { homes = ["a/codex"] }
features = [{ flags = { demo = true } }]
[modules.codex.scopes.a.config]
model = "a/x"
model_auto_compact_token_limit = 1000
[modules.codex.scopes.a.models]
"a/x" = { context_window = 500000 }
[modules.claude]
homes = ["a/claude"]
[modules.claude.scopes.a]
model = "a/x"
effort = "low"
auto_compact = true
[modules.executor]
origin = "https://e.test"
connections = { a = "11111111-1111-4111-8111-111111111111" }
access = { a = ["a"] }
[modules.cli-guidance]
blocks = [{ id = "demo", source = "~/body.md" }]
[modules.cliproxyapi-discovery]
opencode = [{ home = "a/opencode", package = "@e/oc@0.1.0", providerId = "gw" }]
pi = [{ home = "a/pi", package = "@e/pi@0.1.0", providerId = "gw", command = ["/bin/false"] }]

[status]
applyTask = "apply it"
applyMaxAgeMinutes = 45
versions = ["demo"]
[[status.hosts]]
name = "Here"
os = "@OS@"
schedule = { launchd = "l", systemd = "s" }
disks = [{ path = "~", threshold = 85 }]
mounts = [{ name = "M", path = "~/m" }]
"""

SCRIPT = """import type { MachinesConfig } from "./types.ts";
import base from "./base.toml";
const n: number = -1.5e3;
export default { bootstrap: { directory: ".", scopes: { a: "tools" }, defaultScope: 'a' }, "homes": {}, modules: {} } satisfies MachinesConfig;
// \\u00e9 \\ud83d\\ude00 \\ud800 \\udc00 \\x41
"""

FILES = {
    "body.md": "body\n",
    "base.toml": '[bootstrap]\ndirectory = "."\n',
    "codex/config.toml": '# note\nmodel = "old"\nmodel_provider = "gw"\nmodel_context_window = 1\n\n[model_providers.gw]\nbase_url = "https://e.test/v1/"\n\n[mcp_servers.other]\ncommand = \'x\'\nargs = ["a", { b = 1 }]\n',
    "codex/AGENTS.md": "Before\n# >>> mise:demo >>> x\nold\n# <<< mise:demo <<<\nAfter\n",
    "codex/sessions/rollout-2026-11-24T10-00-00-a.jsonl": '{"type":"event_msg","payload":{"type":"token_count","info":{"model_context_window":258400}}}\n',
    "claude/settings.json": '{\n  "model": "old",\n  "env": {"A": "\\u00e9"}\n}\n',
    "claude/.claude.json": '{"mcpServers": {"executor-a": {"url": "https://e.test/mcp?connection=11111111-1111-4111-8111-111111111111"}, "x": {"url": "http://[::1]:80/a%20b?c=%zz"}}}',
    "opencode/opencode.json": '{"plugins": ["@e/oc@0.0.9", {"package": "a@1"}], "mcp": {"servers": {}}}',
    "pi/settings.json": '{"packages": ["npm:@e/pi@0.1.0"]}',
    "pi/mcp.json": "{}",
    "cpa/gateway.json": '{"proxy_only": true, "manage_default_homes": true, "default_proxy_scope": "a"}',
    "cpa/a/codex/config.toml": "",
    "cpa/a/catalogs/codex-catalog.json": '{"models": [{"slug": "a/x", "max_context_window": 872000}]}',
    "history.json": '[{"started_at": "2026-12-01T00:00:00Z", "status": "ok", "exit_code": 0, "duration_ms": 12.5}]',
    "dot.json": '{"files": [{"state": "applied"}], "edits": [], "history": {"enabled": true, "watcher": "running", "sync": {"origin": "x", "last_fetch": "2026-12-01T00:00:00Z"}, "health": {"watcher": {"last_reconcile": "2026-12-01T00:00:00Z"}}}}',
    "tools.json": '{"a": [{"installed": true}]}',
    "df": "Filesystem 1 2 3 4 5\n/dev/x 1000000 1 250000 1% /\n",
    "launchctl": "type = LaunchAgent\nlast exit code = 0\n",
    "plan.json": '{"version": 1, "changes": [{"path": "/x", "before": null, "after": "a"}], "notes": []}',
}

STUBS = {
    "mise": 'case "$*" in *history*) cat "$F/history.json";; *"dot status"*) cat "$F/dot.json";; *"ls --current"*) cat "$F/tools.json";; *) cat "$F/df";; esac',
    "df": 'cat "$F/df"',
    "launchctl": 'cat "$F/launchctl"',
    "systemctl": 'cat "$F/launchctl"',
    "git": "exit 1",
    "ssh": "exit 1",
}


def mutate(r, text):
    for _ in range(r.choice([1, 1, 2, 4])):
        kind = r.randrange(7)
        at = r.randrange(len(text) + 1)
        numbers = list(re.finditer(r"-?\d[\d.e]*", text))
        quoted = list(re.finditer(r'"[^"\n]*"', text))
        if kind == 0:
            text = text[:at] + r.choice(ODD) + text[at:]
        elif kind == 1:
            text = text[:at] + text[at + r.randrange(1, 12) :]
        elif kind == 2 and numbers:
            found = r.choice(numbers)
            text = text[: found.start()] + r.choice(NUMBERS) + text[found.end() :]
        elif kind == 3 and quoted:
            found = r.choice(quoted)
            text = text[: found.start()] + '"' + r.choice(ODD + TIMES + ["", "a/" + r.choice(ODD), "~/" + r.choice(ODD)]) + '"' + text[found.end() :]
        elif kind == 4:
            text = text[:at]
        elif kind == 5 and quoted:
            # Keep the syntax and change one character inside a value.
            found = r.choice(quoted)
            inside = r.randrange(found.start() + 1, found.end())
            text = text[:inside] + r.choice("äé😀 %/.:-_@") + text[inside:]
        else:
            line = r.choice(text.split("\n"))
            text = text[:at] + "\n" + line + "\n" + text[at:]
    return text


def seed_home(home):
    if home.exists():
        shutil.rmtree(home)
    for name, text in FILES.items():
        path = home / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=pathlib.Path)
    parser.add_argument("--runs", type=int, default=1500)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--workers", type=int, default=min(os.cpu_count() or 1, 8))
    options = parser.parse_args()
    binary = str(options.binary.resolve(strict=True))
    system = "darwin" if os.uname().sysname == "Darwin" else "linux"
    settings = SETTINGS.replace("@OS@", system)
    file_names = list(FILES)
    workers = max(1, options.workers)
    crashes = []
    with tempfile.TemporaryDirectory(prefix="machines-fuzz-") as directory:
        root = pathlib.Path(os.path.realpath(directory))
        tools = root / "bin"
        tools.mkdir()
        for name, body in STUBS.items():
            (tools / name).write_text(f"#!/bin/sh\n{body}\n")
            (tools / name).chmod(0o755)

        slots = queue.SimpleQueue()
        for idx in range(workers):
            slot_dir = root / f"w{idx}"
            tmp_dir = slot_dir / "tmp"
            tmp_dir.mkdir(parents=True)
            homes = {}
            for name in ("home", "hömé 😀"):
                h = slot_dir / name
                seed_home(h)
                homes[name] = h
            slots.put((slot_dir, tmp_dir, homes))

        def run_one(number):
            slot_dir, tmp_dir, homes = slots.get()
            try:
                r = random.Random(options.seed * 1000003 + number)
                home = homes[r.choice(["home", "hömé 😀"])]
                script = r.random() < 0.15
                for name in ("machines.config.toml", "machines.config.ts"):
                    (home / name).unlink(missing_ok=True)
                config = home / ("machines.config.ts" if script else "machines.config.toml")
                config.write_text(SCRIPT if script else settings)
                choice = r.randrange(3)
                mutated = None
                if choice == 0:
                    arguments = [r.choice(WORDS + ODD[:3] + ["--" + r.choice(ODD[:3]), "-" + r.choice(ODD[:3])]) for _ in range(r.randrange(6))]
                else:
                    arguments = r.choice(READS if choice == 1 else READS + WRITES * 2)
                    if choice == 1:
                        config.write_text(mutate(r, config.read_text()), errors="replace")
                    else:
                        mutated = r.choice(file_names)
                        target = home / mutated
                        target.write_text(mutate(r, FILES[mutated]), errors="replace")
                env = {"HOME": str(home), "PATH": f"{tools}:/usr/bin:/bin", "F": str(home), "TMPDIR": str(tmp_dir)}
                result = subprocess.run([binary, *arguments], cwd=home, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
                if "apply" in arguments or "run" in arguments:
                    seed_home(home)
                elif mutated is not None:
                    (home / mutated).write_text(FILES[mutated])
                if result.returncode < 0 or result.returncode == 101:
                    error = result.stderr.decode(errors="replace").strip().split("\n")[0]
                    key = re.sub(r"#[0-9a-f]{20,}", "", error)[:150]
                    return (number, key, arguments)
                return None
            finally:
                slots.put((slot_dir, tmp_dir, homes))

        with ThreadPoolExecutor(max_workers=workers) as pool:
            for hit in pool.map(run_one, range(options.runs)):
                if hit is not None:
                    crashes.append(hit)

    seen = {}
    for number, key, arguments in sorted(crashes):
        seen.setdefault(key, []).append((number, arguments))
    for key, cases in seen.items():
        number, arguments = cases[0]
        print(f"CRASH x{len(cases)}: {key}\n  first: run {number}: machines {' '.join(arguments)}")
    print(f"{options.runs} runs, {sum(map(len, seen.values()))} crashes")
    raise SystemExit(1 if seen else 0)


main()
