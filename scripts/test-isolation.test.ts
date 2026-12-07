import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const isolation = join(import.meta.dir, "test-isolation.ts");
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

// What a hook's environment does to a fixture that creates and commits to its own repository.
const fixture = `
  const { execFileSync } = require("node:child_process");
  const { mkdtempSync } = require("node:fs");
  const dir = mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "isolation-fixture-"));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture");
  require("node:fs").rmSync(dir, { recursive: true, force: true });
`;

const sentinel = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "isolation-sentinel-")));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env }).trim();
  git("init", "-q");
  git(
    "-c",
    "user.name=Owner",
    "-c",
    "user.email=owner@example.invalid",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "owner",
  );
  return { gitDir: join(root, ".git"), head: () => git("rev-parse", "HEAD") };
};
const runFixture = (gitDir: string, preload: boolean) =>
  spawnSync(process.execPath, [...(preload ? ["--preload", isolation] : []), "-e", fixture], {
    env: { ...env, GIT_DIR: gitDir },
  });

test("a hook's GIT_DIR redirects unisolated fixtures into the invoking repository", () => {
  const repository = sentinel();
  const before = repository.head();
  expect(runFixture(repository.gitDir, false).status).toBe(0);
  expect(repository.head()).not.toBe(before);
});

test("the test preload keeps fixtures out of the invoking repository", () => {
  const repository = sentinel();
  const before = repository.head();
  expect(runFixture(repository.gitDir, true).status).toBe(0);
  expect(repository.head()).toBe(before);
});

test("bun test preloads the isolation for every test file", () => {
  expect(readFileSync(join(import.meta.dir, "../bunfig.toml"), "utf8")).toContain(
    'preload = ["./scripts/test-isolation.ts"]',
  );
  expect(process.env.GIT_DIR).toBeUndefined();
});
