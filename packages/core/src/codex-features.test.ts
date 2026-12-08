import { afterEach, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const flag = "default_mode_request_user_input";
const policy = `[features]\n${flag} = true\n`;
const sensitive = 'model = "fixture"\n[mcp_servers.example]\nbearer_token = "not-a-real-token"\n';

function fixture(contents = policy) {
  const root = mkdtempSync(join(tmpdir(), "machines-codex-"));
  roots.push(root);
  const executable = join(root, "codex");
  writeFileSync(
    executable,
    `#!/bin/sh
test "$*" = "features list" || exit 2
test -f "$CODEX_HOME/config.toml" || exit 3
printf '%s\\n' 'sensitive native diagnostic' >&2
cat "$CODEX_HOME/listing"
`,
    { mode: 0o700 },
  );
  const declaration = join(root, "features.toml");
  writeFileSync(declaration, contents);
  const makeHome = (label: string, config: string, listing: string) => {
    const home = join(root, label);
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), config, { mode: 0o600 });
    writeFileSync(join(home, "listing"), `${listing}\n`);
    return home;
  };
  const run = (...homes: string[]) => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "../../cli/src/main.ts"),
        "codex-features",
        "preview",
        "--policy",
        declaration,
        "--executable",
        executable,
        ...homes.flatMap(home => ["--home", home]),
      ],
      {
        cwd: root,
        env: { HOME: root, PATH: "/usr/bin:/bin", CODEX_HOME: join(root, "wrong") },
        timeout: 15_000,
      },
    );
    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
  return { root, run, makeHome };
}

test("isolates homes and previews only the managed flags without changing either config", () => {
  const { makeHome, run } = fixture();
  const configured = `[features]\n${flag} = true\n${sensitive.replace('model = "fixture"\n', "")}`;
  const personal = makeHome(
    "Personal Profile",
    sensitive,
    `${flag}    under development    false\nguardianv2.thread_context    removed    false\nunmanaged_flag    stable    true`,
  );
  const work = makeHome("Work Profile", configured, `${flag}    under development    true`);
  const preview = run(personal, work);
  expect(preview.code).toBe(0);
  expect(JSON.parse(preview.stdout).targets).toEqual([
    {
      home: personal,
      features: [
        {
          name: flag,
          desired: true,
          configured: null,
          stage: "under development",
          effective: false,
          state: "pending",
        },
      ],
    },
    {
      home: work,
      features: [
        {
          name: flag,
          desired: true,
          configured: true,
          stage: "under development",
          effective: true,
          state: "aligned",
        },
      ],
    },
  ]);
  expect(preview.stdout + preview.stderr).not.toMatch(
    /not-a-real-token|sensitive native diagnostic|unmanaged_flag/,
  );
  for (const [home, original] of [
    [personal, sensitive],
    [work, configured],
  ]) {
    const config = join(home, "config.toml");
    expect(readFileSync(config, "utf8")).toBe(original);
    expect(lstatSync(config).mode & 0o777).toBe(0o600);
  }
});

test("reports unknown or removed flags, effective overrides, and unprovisioned homes", () => {
  const { root, makeHome, run } = fixture(`${policy}old_flag = false\nunknown_flag = true\n`);
  const home = makeHome(
    "home",
    policy,
    `${flag}    under development    false\nold_flag    removed    false`,
  );
  const preview = run(home, join(root, "missing"));
  expect(preview.code).toBe(1);
  const [observed, missing] = JSON.parse(preview.stdout).targets;
  expect(observed.features.map(({ state }: { state: string }) => state)).toEqual([
    "effective-mismatch",
    "unsupported",
    "unsupported",
  ]);
  expect(missing.issue).toMatch(/Could not inspect/);
});

test("refuses whole config files, non-boolean and empty feature policies without echoing input", () => {
  for (const contents of [
    sensitive,
    `${policy}${sensitive}`,
    `[features]\n${flag} = "not-a-real-token"\n`,
    "[features]\n",
    'bogus = "not-a-real-token',
  ]) {
    const { root, run } = fixture(contents);
    const preview = run(root);
    expect(preview.code).toBe(1);
    expect(preview.stdout).toBe("");
    expect(preview.stderr).not.toContain("not-a-real-token");
  }
});

test("does not follow a symlinked config or echo unrecognized native output", () => {
  const { makeHome, run } = fixture();
  const home = makeHome("home", policy, "sensitive unexpected output");
  const symlinkHome = makeHome("symlink", policy, "");
  const link = join(symlinkHome, "config.toml");
  rmSync(link);
  symlinkSync(join(home, "config.toml"), link);
  const preview = run(home, symlinkHome);
  expect(preview.code).toBe(1);
  expect(preview.stdout).toContain("Unrecognized output");
  expect(preview.stdout).toContain("must be a regular file");
  expect(preview.stdout + preview.stderr).not.toContain("sensitive unexpected output");
});
