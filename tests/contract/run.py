#!/usr/bin/env python3
"""Compare a Machines executable with the recorded contract, or with another executable.

    run.py BINARY                      compare with golden/<platform>.json.gz
    run.py BINARY --baseline OTHER     compare with OTHER, live
    run.py BINARY --record             record BINARY as the contract (with -k, only those)
    -k TEXT                            only scenarios whose name contains TEXT
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
import copy
import difflib
import gzip
import json
import os
import pathlib
import queue
import subprocess
import sys
import tempfile

from differences import adjust
from harness import PLATFORM, ROOT, execute, take_turn
from scenarios import SCENARIOS

SLOW_FIRST = (
    "apply_waits_for_the_lock",
    "codex_descriptor_refusals",
    "interrupts",
    "codex_descriptor_catalog",
    "project_plans",
    "project_inventories",
    "status_reports",
    "project_harnesses",
)

parser = argparse.ArgumentParser()
parser.add_argument("binary", type=pathlib.Path)
parser.add_argument("--baseline", type=pathlib.Path)
parser.add_argument("--record", action="store_true")
parser.add_argument("-k", default="")
parser.add_argument("--workers", type=int, default=min((os.cpu_count() or 1) + 1, 4))
options = parser.parse_args()
golden = pathlib.Path(__file__).parent / "golden" / f"{PLATFORM}.json.gz"
selected = {name: run for name, run in SCENARIOS.items() if options.k in name}
turn = take_turn()


def show(value):
    return json.dumps(value, indent=1, ensure_ascii=False).replace("\\n", "\n").splitlines()


if options.record:
    # Rosetta reports a missing program as started, which would be recorded as the contract.
    try:
        os.waitpid(os.posix_spawn("/nonexistent", ["nonexistent"], {}), 0)
        sys.exit("This system hides failed launches, as Rosetta does. Record on a real kernel.")
    except FileNotFoundError:
        pass
    golden.parent.mkdir(exist_ok=True)
    recorded = json.loads(gzip.decompress(golden.read_bytes())) if options.k else {}
    recorded.update({name: execute(options.binary.resolve(), run) for name, run in selected.items()})
    with gzip.GzipFile(golden, "wb", mtime=0) as out:
        out.write(json.dumps(recorded, ensure_ascii=False, sort_keys=True).encode())
    print(f"recorded {len(recorded)} scenarios")
    sys.exit()


def check_stdout(binary):
    with tempfile.TemporaryDirectory() as home:
        reader, writer = os.pipe()
        os.close(reader)
        with os.fdopen(writer, "wb") as broken, open(os.devnull, "rb") as read_only:
            for output, expected in ((broken, 0), (read_only, 1)):
                for command in ("--help", "--version", "skill-layout"):
                    result = subprocess.run(
                        [binary, command], cwd=home, env={"HOME": home, "PATH": "/usr/bin:/bin"},
                        stdout=output, stderr=subprocess.PIPE, timeout=10,
                    )
                    if result.returncode != expected or result.stderr:
                        sys.exit(f"{command} expected quiet exit {expected}, got {result}")


contract = {} if options.baseline else json.loads(gzip.decompress(golden.read_bytes()))
binary = options.binary.resolve()
if "help_for_every_command" in selected:
    check_stdout(binary)
baseline = options.baseline.resolve() if options.baseline else None
workers = max(1, min(options.workers, len(selected)))

if workers == 1:
    results = {}
    for name, run in selected.items():
        expected = execute(baseline, run) if baseline else contract[name]
        actual = execute(binary, run)
        results[name] = (adjust(name, copy.deepcopy(expected)), actual)
else:
    priority = {name: index for index, name in enumerate(SLOW_FIRST)}
    ordered = sorted(selected.items(), key=lambda item: priority.get(item[0], len(SLOW_FIRST)))
    slots = queue.SimpleQueue()
    for index in range(workers):
        slots.put(ROOT.parent / f"{ROOT.name}-w{index}")

    def run_one(item):
        name, run = item
        slot = slots.get()
        try:
            expected = execute(baseline, run, root=slot) if baseline else contract[name]
            actual = execute(binary, run, root=slot)
            return name, adjust(name, copy.deepcopy(expected)), actual
        finally:
            slots.put(slot)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = {name: (expected, actual) for name, expected, actual in pool.map(run_one, ordered)}

failed = steps = 0
for name in selected:
    expected, actual = results[name]
    steps += len(actual)
    if expected == actual:
        print(f"ok   {name} ({len(actual)} steps)")
        continue
    failed += 1
    print(f"FAIL {name}")
    for index, (want, got) in enumerate(zip(expected, actual)):
        if want == got:
            continue
        print(f"  step {index}: {' '.join(want.get('args', []))}")
        for line in list(difflib.unified_diff(show(want), show(got), "expected", "actual", lineterm="", n=1))[2:40]:
            print(f"    {line}")
print(f"{len(selected) - failed} of {len(selected)} scenarios match ({steps} commands)")
sys.exit(1 if failed else 0)
