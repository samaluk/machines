"""Compare Git trees without importing or running anything from either tree."""

import hashlib
import json
import re
import subprocess
import sys
import tomllib

TOOL = "github:anomalyco/blood"
UPSTREAM = "https://github.com/anomalyco/blood"
REVIEWS = "docs/blood-reviews/"


def git(*args):
    return subprocess.check_output(["git", *args], text=True)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def pins(tree):
    def read(path):
        return git("show", f"{tree}:{path}")

    version = tomllib.loads(read("mise.toml"))["tools"][TOOL]
    (lock,) = tomllib.loads(read("mise.lock"))["tools"][TOOL]
    require(lock["version"] == version, "Regenerate mise.lock")
    docker = read("scripts/linux.Dockerfile")
    (image,) = re.findall(r"\bversion=([\d.]+);", docker)
    require(image == version, "Align the Linux image with mise")
    result = {}

    def pin(name, tag, details, **fields):
        require(name not in result, f"Duplicate dependency {name}")
        encoded = json.dumps(details, sort_keys=True).encode()
        result[name] = dict(tag=tag, digest=hashlib.sha256(encoded).hexdigest(), **fields)

    pin("compiler", version, [lock, docker.split("RUN set -eu;", 1)[-1].split("\nRUN ", 1)[0]])
    manifest = read("package.blood")
    packages = read("package.lock")
    blocks = re.findall(r"\bLockedDep\s*\{([^{}]*)\}", packages)
    require(len(blocks) == packages.count("LockedDep"), "Unsupported package lock")
    declarations = re.findall(r"\bDep\s*\{[^{}]*\}", manifest)
    require(
        len(declarations) == len(re.findall(r"\bDep\s*\{", manifest)),
        "Unsupported dependency declaration",
    )
    declared = {}
    for declaration in declarations:
        (name,) = re.findall(r'\bname:\s*"([^"]+)"', declaration)
        declared.setdefault(name, []).append(declaration)
    for block in blocks:
        dep = dict(re.findall(r'(\w+):\s*"([^"]*)"', block))
        name = dep["name"]
        tag = dep["ref"].removeprefix("refs/tags/v")
        pin(name, tag, [block, declared.get(name)], commit=dep["commit"], version=dep["version"])
    require(declared.keys() <= result.keys(), "Regenerate package.lock")
    return result


def transitions(base, head):
    old, new = pins(base), pins(head)
    return {
        name: [old.get(name), new.get(name)]
        for name in sorted(old.keys() | new.keys())
        if old.get(name) != new.get(name)
    }


def sources(changes):
    for old, new in changes.values():
        if old and new:
            changed_commit = old.get("commit") != new.get("commit")
            if changed_commit:
                yield f"{UPSTREAM}/compare/{old['commit']}...{new['commit']}"
            start, end = old["tag"], new["tag"]
            if start != end and old.get("commit") is None:
                require(
                    all(re.fullmatch(r"0\.0\.\d+", v) for v in (start, end)),
                    "Extend release coverage before changing version series",
                )
            if start != end and all(re.fullmatch(r"0\.0\.\d+", v) for v in (start, end)):
                lo, hi = sorted([int(start[4:]), int(end[4:])])
                require(hi - lo <= 100, "Split large release ranges")
                for patch in range(lo + 1, hi + 1):
                    yield f"{UPSTREAM}/releases/tag/v0.0.{patch}"
                continue
            if changed_commit:
                continue
        dep = new or old
        yield f"{UPSTREAM}/tree/{dep.get('commit', 'v' + dep['tag'])}"


def substantive(value):
    return (
        isinstance(value, str)
        and len(set(re.findall(r"[a-z]+", value.lower()))) >= 4
        and not re.search(r"(?i)\b(todo|tbd|fixme|placeholder|unknown|pending|lorem|n/a)\b", value)
    )


def check(base, head):
    changes = transitions(base, head)
    if not changes:
        return
    evidence = sorted(set(sources(changes)))
    print(json.dumps(dict(changes=changes, releases=dict.fromkeys(evidence, "")), indent=2))
    paths = git(
        "diff", "--no-renames", "--diff-filter=A", "--name-only", base, head, "--", REVIEWS
    ).splitlines()
    for path in paths:
        require(path.endswith(".json"), f"Expected a JSON review in {REVIEWS}")
        report = json.loads(git("show", f"{head}:{path}"))
        require(report["changes"], f"Empty review in {path}")
        for name, transition in report["changes"].items():
            require(name in changes, f"Duplicate or unexpected review for {name}")
            require(changes.pop(name) == transition, f"Stale transition for {name}")
        validate(report)
    require(not changes, f"Add fresh {REVIEWS}*.json evidence for {', '.join(changes)}")


def validate(report):
    changes = report["changes"]
    evidence = set(sources(changes))
    for url in evidence:
        require(substantive(report["releases"].get(url)), f"Review {url}")
    require(
        len({report["releases"][url].strip() for url in evidence}) == len(evidence),
        "Describe each release separately",
    )
    require(report["reviews"].keys() == changes.keys(), "Review every changed dependency")
    for name, review in report["reviews"].items():
        for field in ("features", "workarounds", "reason", "proof"):
            require(substantive(review.get(field)), f"Explain {name}.{field}")
        require(review["decision"] in ("adopt", "defer", "skip"), f"Invalid decision for {name}")
        if review["decision"] == "defer":
            require(
                re.fullmatch(
                    r"https://github\.com/samaluk/machines/issues/[1-9]\d*", review.get("follow_up", "")
                ),
                f"Link a local issue for {name}",
            )


if __name__ == "__main__":
    try:
        check(*sys.argv[1:])
    except (KeyError, ValueError) as error:
        sys.exit(f"Blood review failed: {error}")
