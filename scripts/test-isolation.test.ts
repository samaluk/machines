import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const repository = join(import.meta.dir, "..");
const probe = join(import.meta.dir, "test-isolation-probe.test.ts");
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

/** A repository standing in for the one a Git hook runs the tests from. */
const invoking = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "isolation-invoking-")));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env }).trim();
  git("init", "-q");
  git(
    "-c",
    "user.name=Owner",
    "-c",
    "user.email=owner@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "owner",
  );
  return { gitDir: join(root, ".git"), head: () => git("rev-parse", "HEAD") };
};
/** `bun test` on the probe as a hook would start it, from `cwd` so Bun reads that bunfig.toml. */
const probeFrom = (cwd: string, gitDir: string) =>
  spawnSync(process.execPath, ["test", probe], {
    cwd,
    // The flag enables the probe, which ordinary test runs skip.
    env: { ...env, GIT_DIR: gitDir, MACHINES_ISOLATION_PROBE: "1" },
    encoding: "utf8",
  });

test("without the repository's bunfig.toml, an inherited GIT_DIR redirects fixtures", () => {
  const target = invoking();
  const before = target.head();
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "isolation-cwd-")));
  roots.push(elsewhere);
  probeFrom(elsewhere, target.gitDir);
  expect(target.head()).not.toBe(before);
});

test("bun test from the repository root preloads the isolation and leaves the invoking repository alone", () => {
  const target = invoking();
  const before = target.head();
  const result = probeFrom(repository, target.gitDir);
  expect(result.status).toBe(0);
  expect(target.head()).toBe(before);
});
