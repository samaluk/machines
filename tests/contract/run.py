#!/usr/bin/env python3
"""Compare a Machines executable with the recorded contract, or with another executable.

    run.py BINARY                      compare with golden/<platform>.json.gz
    run.py BINARY --baseline OTHER     compare with OTHER, live
    run.py BINARY --record             record BINARY as the contract (with -k, only those)
    -k TEXT                            only scenarios whose name contains TEXT
"""

import argparse
import copy
import difflib
import gzip
import json
import os
import pathlib
import sys

from differences import adjust
from harness import PLATFORM, execute, take_turn
from scenarios import SCENARIOS

parser = argparse.ArgumentParser()
parser.add_argument("binary", type=pathlib.Path)
parser.add_argument("--baseline", type=pathlib.Path)
parser.add_argument("--record", action="store_true")
parser.add_argument("-k", default="")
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

contract = {} if options.baseline else json.loads(gzip.decompress(golden.read_bytes()))
failed = steps = 0
for name, run in selected.items():
    expected = execute(options.baseline.resolve(), run) if options.baseline else contract[name]
    actual = execute(options.binary.resolve(), run)
    expected = adjust(name, copy.deepcopy(expected))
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
