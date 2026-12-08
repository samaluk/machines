import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const main = join(import.meta.dir, "main.ts");
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

const withConfig = (body: string) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "machines-config-")));
  roots.push(root);
  writeFileSync(join(root, "machines.config.ts"), body);
  return root;
};
const runWithEnv = (cwd: string, env: Record<string, string>, ...args: string[]) => {
  const result = Bun.spawnSync([process.execPath, main, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: cwd, ...env },
    timeout: 20_000,
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
};
const run = (cwd: string, ...args: string[]) => runWithEnv(cwd, {}, ...args);

test("applies bootstrap settings from the nearest config and expands ~/", () => {
  const root = withConfig(`export default {
    bootstrap: { directory: "~", executable: "~/bin/mise", scopes: { routine: "dotfiles,tools" }, defaultScope: "routine" },
    modules: { t3: {}, "skill-home": { command: ["~/bin/mise", "-C", "{home}", "sync-agent-skills"] } },
  };`);
  const result = run(root, "bootstrap", "describe");
  expect(result.code).toBe(0);
  const described = JSON.parse(result.out);
  expect(described.directory).toBe(root);
  expect(described.executable).toBe(join(root, "bin/mise"));
  expect(JSON.stringify(described)).toContain("dotfiles,tools");
});

test("prefers declarative config in the same directory without importing TypeScript", () => {
  const root = withConfig('throw new Error("should not run");');
  writeFileSync(
    join(root, "machines.config.toml"),
    `
[bootstrap]
directory = "~"
executable = "~/bin/mise"
defaultScope = "routine"
[bootstrap.scopes]
routine = "dotfiles,tools"
[modules.t3]
`,
  );
  const child = join(root, "child");
  mkdirSync(child);
  const result = run(child, "bootstrap", "describe");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({
    directory: child,
    executable: join(child, "bin/mise"),
    selection: { name: "routine", parts: "dotfiles,tools" },
  });
});

test("uses the nearest directory before checking format, with MACHINES_CONFIG taking precedence", () => {
  const root = withConfig('throw new Error("should not run");');
  writeFileSync(
    join(root, "machines.config.toml"),
    '[bootstrap]\ndirectory = "~"\ndefaultScope = "routine"\n[bootstrap.scopes]\nroutine = "parent"\n',
  );
  const child = join(root, "child");
  mkdirSync(child);
  writeFileSync(
    join(child, "machines.config.ts"),
    'export default { bootstrap: { directory: "~", scopes: { routine: "child" }, defaultScope: "routine" } };',
  );
  const discovered = run(child, "bootstrap", "describe");
  expect(discovered.code).toBe(0);
  expect(JSON.parse(discovered.out).selection.parts).toBe("child");
  const explicit = runWithEnv(
    child,
    { MACHINES_CONFIG: "../machines.config.toml" },
    "bootstrap",
    "describe",
  );
  expect(explicit.code).toBe(0);
  expect(JSON.parse(explicit.out).selection.parts).toBe("parent");
});

test("rejects unreadable, malformed and invalid TOML without falling back to TypeScript", () => {
  const root = withConfig("export default {};");
  const missing = runWithEnv(root, { MACHINES_CONFIG: "missing.toml" }, "--help");
  expect(missing.code).toBe(2);
  expect(missing.err).toContain("Could not read configuration");
  const config = join(root, "machines.config.toml");
  for (const [body, message] of [
    ["[bootstrap]\ndirectory = synthetic-value-to-redact\n", "Could not parse TOML configuration"],
    ["[bootstrap]\ndirectory = 12\n", "is invalid"],
    ["[modules.skill-home]\n", 'Module "skill-home" options are invalid'],
  ] as const) {
    writeFileSync(config, body);
    const result = run(root, "--help");
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(result.err).not.toContain("synthetic-value-to-redact");
  }
});

test("reports a dangling TOML symlink without loading its TypeScript sibling", () => {
  const root = withConfig('throw new Error("should not run");');
  const config = join(root, "machines.config.toml");
  symlinkSync("missing.toml", config);
  const result = run(root, "--help");
  expect(result.code).toBe(2);
  expect(result.err).toContain(`Could not read configuration ${config}`);
  expect(result.err).not.toContain("should not run");
});

test("directs users to their active config when status settings are missing", () => {
  const root = withConfig('export default { bootstrap: { directory: "~" } };');
  const result = run(root, "status");
  expect(result.code).toBe(1);
  expect(result.err).toContain("Add a `status` section to your active Machines configuration");
});

test("refuses unknown modules, invalid module options and unknown keys", () => {
  for (const [body, message] of [
    [`export default { modules: { nope: {} } };`, 'Unknown module "nope"'],
    [
      `export default { modules: { "skill-home": {} } };`,
      'Module "skill-home" options are invalid',
    ],
    [`export default { modules: { t3: { port: 1 } } };`, 'Module "t3" options are invalid'],
    [`export default { bootstrap: { parts: "dotfiles" } };`, "is invalid"],
    [`export default { extra: true };`, "is invalid"],
  ] as const) {
    const result = run(withConfig(body), "--help");
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
  }
});

test("runs without a config file", () => {
  const root = mkdtempSync(join(tmpdir(), "machines-noconfig-"));
  roots.push(root);
  expect(run(root, "--help").code).toBe(0);
});

test("reports the CLI package version", async () => {
  const root = mkdtempSync(join(tmpdir(), "machines-version-"));
  roots.push(root);
  const { version } = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as {
    version: string;
  };
  const result = run(root, "--version");
  expect(result.code).toBe(0);
  expect(result.out).toContain(version);
});

test("guidance plan and reviewed apply touch only the active override, without printing content", () => {
  const root = withConfig(`export default {
    homes: { 'studio/codex': { harness: 'codex', path: '~/codex', scope: 'studio' } },
    modules: { 'cli-guidance': { blocks: [{ id: 'fixture', source: '~/body' }] } },
  };`);
  mkdirSync(join(root, "codex"));
  const normal = join(root, "codex", "AGENTS.md");
  const override = join(root, "codex", "AGENTS.override.md");
  writeFileSync(normal, "keep normal\n");
  writeFileSync(override, "keep override\n");
  writeFileSync(join(root, "body"), "synthetic private body\n");
  const plan = run(root, "plan", "--json");
  expect(plan.code).toBe(0);
  expect(plan.out).not.toContain("synthetic private body");
  expect(JSON.parse(plan.out).changes.map((change: { path: string }) => change.path)).toEqual([
    override,
  ]);
  expect(readFileSync(override, "utf8")).toBe("keep override\n");
  const denied = run(root, "apply");
  expect(denied.code).not.toBe(0);
  expect(denied.err).toContain("Apply requires --yes");
  writeFileSync(join(root, "plan.json"), plan.out);
  expect(run(root, "apply", "--yes", "--plan", "plan.json").code).toBe(0);
  expect(readFileSync(normal, "utf8")).toBe("keep normal\n");
  expect(readFileSync(override, "utf8")).toContain("synthetic private body");
  expect(JSON.parse(run(root, "plan", "--json", "--check").out).changes).toEqual([]);
});

test("native module operations preserve arguments and require consent before applying", () => {
  const root = withConfig(`export default {
    modules: {
      t3: {settings: {command: [${JSON.stringify(process.execPath)}, '~/native.js'], applyArgs: ['--refresh-models']}},
      'skill-home': {command: [${JSON.stringify(process.execPath)}, '{home}/native.js'], bootstrap: true},
      cpa: {command: [${JSON.stringify(process.execPath)}, '~/cpa.js']},
    },
  };`);
  writeFileSync(join(root, "native.js"), "console.log(JSON.stringify(process.argv.slice(2)))\n");
  expect(JSON.parse(run(root, "run", "t3", "settings-plan").out)).toEqual(["plan"]);
  const denied = run(root, "run", "t3", "settings-apply");
  expect(denied.code).not.toBe(0);
  expect(denied.err).toContain("rerun with --yes");
  expect(JSON.parse(run(root, "run", "t3", "settings-apply", "--yes").out)).toEqual([
    "apply",
    "--refresh-models",
  ]);
  expect(JSON.parse(run(root, "run", "skill-home", "bootstrap", "--yes").out)).toEqual([
    "bootstrap",
  ]);
  writeFileSync(
    join(root, "cpa.js"),
    `console.log(JSON.stringify({mode: process.argv.includes('--apply') ? 'apply' : 'preview',
    changedFiles: 1, profiles: ['fixture-only'], sharedSettings: 'not printed'}))\n`,
  );
  expect(run(root, "run", "cpa", "plan").code).not.toBe(0);
  expect(JSON.parse(run(root, "run", "cpa", "plan", "--yes").out)).toEqual({
    mode: "preview",
    changedFiles: 1,
    profiles: 1,
  });
  expect(run(root, "run", "cpa", "refresh").code).not.toBe(0);
  expect(JSON.parse(run(root, "run", "cpa", "refresh", "--yes").out)).toEqual({
    mode: "apply",
    changedFiles: 1,
    profiles: 1,
  });
});
