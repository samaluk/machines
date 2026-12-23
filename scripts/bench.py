#!/usr/bin/env python3
"""Measure size and speed of Machines executables, in synthetic homes with no real tools.

    scripts/bench.py LABEL=PATH [LABEL=PATH ...]

Startup is the wall time of a whole process. "First run" is the first start of a fresh copy of
the file, which on macOS includes the system's one-time scan of a new executable. Runs of
different executables are interleaved so that background load affects them equally.
"""

import gzip
import json
import os
import pathlib
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
import time

ROUNDS = 40
HOMES = 40

GUIDANCE = "\n".join(
    [f'[homes."s{n}/codex"]\nharness = "codex"\npath = "~/h{n}"\nscope = "s{n}"\n' for n in range(HOMES)]
    + ["[modules.codex]\nfeatures = [{ flags = { demo = true } }]\n"]
    + [f'[modules.codex.scopes.s{n}.config]\nmodel = "s{n}/x"\nmodel_reasoning_effort = "high"\n' for n in range(HOMES)]
)
CODEX_CONFIG = "# note\nmodel = \"old\"\n\n" + "\n".join(
    f'[projects."/work/{n}"]\ntrust_level = "trusted" # keep\n' for n in range(200)
)


def home(root, name, configured):
    path = root / name
    path.mkdir()
    if configured:
        (path / "machines.config.toml").write_text(GUIDANCE)
        for n in range(HOMES):
            (path / f"h{n}").mkdir()
            (path / f"h{n}" / "config.toml").write_text(CODEX_CONFIG)
    return path


def run(binary, args, where):
    env = {"HOME": str(where), "PATH": "/usr/bin:/bin"}
    start = time.perf_counter()
    result = subprocess.run([binary, *args], cwd=where, env=env, capture_output=True)
    elapsed = (time.perf_counter() - start) * 1000
    assert result.returncode == 0, result.stderr.decode()
    return elapsed


def peak_memory(binary, args, where):
    """Peak resident memory in MB, measured by a parent that runs nothing else."""
    script = (
        "import resource, subprocess, sys\n"
        "subprocess.run(sys.argv[1:], capture_output=True, check=True)\n"
        "print(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)"
    )
    env = {"HOME": str(where), "PATH": "/usr/bin:/bin"}
    out = subprocess.run([sys.executable, "-c", script, binary, *args], cwd=where, env=env, capture_output=True, check=True)
    return int(out.stdout) / (1024 * 1024 if sys.platform == "darwin" else 1024)


def main():
    binaries = {}
    for argument in sys.argv[1:]:
        label, _, path = argument.partition("=")
        binaries[label] = str(pathlib.Path(path).resolve(strict=True))
    if not binaries:
        sys.exit(__doc__)
    with tempfile.TemporaryDirectory(prefix="machines-bench-") as directory:
        root = pathlib.Path(os.path.realpath(directory))
        empty, full = home(root, "empty", False), home(root, "full", True)
        cases = {"--version": (["--version"], empty), "--help": (["--help"], empty), "plan (40 homes)": (["plan", "--json"], full)}
        report = {label: {} for label in binaries}
        for label, binary in binaries.items():
            data = pathlib.Path(binary).read_bytes()
            report[label]["executable MB"] = len(data) / 1e6
            report[label]["gzip MB"] = len(gzip.compress(data, 9)) / 1e6
            first = []
            for n in range(5):
                copy = root / f"{label}-{n}"
                shutil.copy(binary, copy)
                first.append(run(str(copy), ["--version"], empty))
            report[label]["first run ms"] = statistics.median(first)
        samples = {(label, case): [] for label in binaries for case in cases}
        for _ in range(ROUNDS):
            for case, (args, where) in cases.items():
                for label, binary in binaries.items():
                    samples[label, case].append(run(binary, args, where))
        for label, binary in binaries.items():
            for case, (args, where) in cases.items():
                report[label][f"{case} ms"] = statistics.median(samples[label, case])
            report[label]["peak memory MB, plan"] = peak_memory(binary, *cases["plan (40 homes)"])
    print(f"{platform.system()} {platform.release()} {platform.machine()}, median of {ROUNDS} runs\n")
    width = max(len(name) for name in next(iter(report.values())))
    print(f"| {'':{width}} | " + " | ".join(f"{label:>10}" for label in report) + " |")
    print(f"| {'-' * width} | " + " | ".join("-" * 9 + ":" for _ in report) + " |")
    for name in next(iter(report.values())):
        print(f"| {name:{width}} | " + " | ".join(f"{values[name]:>10.1f}" for values in report.values()) + " |")
    if os.environ.get("BENCH_JSON"):
        pathlib.Path(os.environ["BENCH_JSON"]).write_text(json.dumps(report, indent=2))


main()
