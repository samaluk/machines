import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./bootstrap.ts", import.meta.url));
const nativeMise = Bun.which("mise") ?? undefined;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(miseExecutable?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "machines-bootstrap-")));
  roots.push(root);
  const home = join(root, "home");
  const directory = join(root, "my setup");
  const bin = join(root, "bin");
  for (const path of [home, directory, bin]) mkdirSync(path);
  if (!miseExecutable) {
    miseExecutable = join(bin, "mise");
    writeFileSync(
      miseExecutable,
      '#!/bin/sh\nprintf "%s\\n" "$@"\nprintf "native diagnostic\\n" >&2\nexit "${FIXTURE_EXIT:-0}"\n',
      { mode: 0o700 },
    );
  }
  const env = {
    HOME: home,
    PATH: `${dirname(miseExecutable)}:/usr/bin:/bin`,
    LC_ALL: "C",
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"),
    MISE_SYSTEM_CONFIG_DIR: join(root, "system"),
    MISE_STATE_DIR: join(root, "state"),
    MISE_TRUSTED_CONFIG_PATHS: directory,
  };
  const run = (args: string[], extra: Record<string, string> = {}, launcher = entry) => {
    const result = Bun.spawnSync([process.execPath, launcher, ...args], {
      env: { ...env, ...extra },
      cwd: directory,
      timeout: 20_000,
    });
    return {
      code: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
  return { home, directory, run, miseExecutable };
}

test("preview and apply delegate the same selection and preserve native output and failure", () => {
  const { directory, run } = fixture();
  const flags = ["--directory", directory, "--only", "dotfiles,task"];
  const expected = ["-C", directory, "bootstrap", "--only", "dotfiles,task"];
  const preview = run(["preview", ...flags]);
  expect(preview.code).toBe(0);
  expect(preview.stdout.trimEnd().split("\n")).toEqual([...expected, "--dry-run"]);
  const apply = run(["apply", ...flags, "--yes"], { FIXTURE_EXIT: "42" });
  expect(apply.code).toBe(42);
  expect(apply.stdout.trimEnd().split("\n")).toEqual([...expected, "--yes"]);
  expect(apply.stderr).toBe("native diagnostic\n");
});

test("requires explicit confirmation and never starts mise for an invalid or missing scope", () => {
  const { directory, run } = fixture();
  const flags = ["--directory", directory];
  for (const args of [
    [],
    ["apply", ...flags, "--all"],
    ["preview", ...flags, "--yes", "--all"],
    ["preview", ...flags, "--json", "--all"],
    ["preview", ...flags],
    ["preview", ...flags, "--only="],
    ["preview", ...flags, "--only=task,"],
    ["preview", ...flags, "--only=task,task"],
    ["preview", ...flags, "--only=--yes"],
    ["preview", ...flags, "--all", "--only", "task"],
    ["apply", "--only", "task", "--yes"],
    ["apply", ...flags, "--all", "--yes", "--adopt", "owner/project"],
  ]) {
    const result = run(args, { MISE_YES: "1" });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("native diagnostic");
  }
});

test("subcommand help lists only the flags each mode accepts", () => {
  const { directory, run } = fixture();
  const rootHelp = run(["--help"]);
  expect(rootHelp.code).toBe(0);
  for (const mode of ["describe", "preview", "apply", "status", "plan"]) {
    expect(rootHelp.stdout).toContain(mode);
    const help = run([mode, "--help"]);
    expect(help).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).toContain("--directory");
    expect(help.stdout.includes("--yes")).toBe(mode === "apply");
    const diagnostic = mode === "status" || mode === "plan";
    expect(help.stdout.includes("--json")).toBe(diagnostic);
    expect(help.stdout.includes("--only")).toBe(!diagnostic);
    expect(help.stdout.includes("--scope")).toBe(!diagnostic);
    expect(help.stdout.includes("--all")).toBe(!diagnostic);
  }
  expect(run(["--directory", directory, "describe", "--all"])).toEqual(
    run(["describe", "--directory", directory, "--all"]),
  );
});

test("a separate installation supplies its own directory, executable, and default parts", () => {
  const { directory, run, miseExecutable } = fixture();
  const launcher = join(directory, "installation.ts");
  writeFileSync(
    launcher,
    `import { runBootstrap } from ${JSON.stringify(entry)};\nrunBootstrap(process.argv.slice(2), ${JSON.stringify({ directory, executable: miseExecutable, parts: "files,tools" })});\n`,
  );
  const call = (...args: string[]) => run(args, { PATH: "/usr/bin:/bin" }, launcher);
  expect(call("preview").stdout.trimEnd().split("\n")).toEqual([
    "-C",
    directory,
    "bootstrap",
    "--only",
    "files,tools",
    "--dry-run",
  ]);
  expect(call("preview", "--all").stdout.trimEnd().split("\n")).toEqual([
    "-C",
    directory,
    "bootstrap",
    "--dry-run",
  ]);
  expect(call("preview", "--directory", directory).stderr).toContain(
    "installation selects the mise directory",
  );
  expect(call("apply").code).toBe(1);
});

test("named scopes stay installation-owned and cannot widen implicitly", () => {
  const { directory, miseExecutable, run } = fixture();
  const launcher = join(directory, "installation.ts");
  const installation = {
    directory,
    executable: miseExecutable,
    scopes: { routine: "dotfiles,tools", hooks: "task" },
    defaultScope: "routine",
  };
  writeFileSync(
    launcher,
    `import { runBootstrap } from ${JSON.stringify(entry)};
runBootstrap(process.argv.slice(2), ${JSON.stringify(installation)});\n`,
  );
  const call = (...args: string[]) => run(args, {}, launcher);
  expect(call("preview").stdout).toContain("--only\ndotfiles,tools\n--dry-run");
  expect(call("apply", "--scope", "hooks", "--yes").stdout).toContain("--only\ntask\n--yes");
  expect(call("--help").stdout).toContain("routine, hooks (default: routine)");
  for (const flags of [
    ["--scope", "all"],
    ["--scope", "constructor"],
    ["--scope", "hooks", "--all"],
    ["--scope", "hooks", "--only", "task"],
  ]) {
    expect(call("preview", ...flags)).toMatchObject({ code: 1, stdout: "" });
  }
});

test("describe reports the exact preview and apply arguments without starting mise", () => {
  const { directory, run } = fixture();
  for (const selection of [["--only", "dotfiles,task"], ["--all"]]) {
    const flags = ["--directory", directory, ...selection];
    const result = run(["describe", ...flags]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    const description = JSON.parse(result.stdout);
    expect(description.directory).toBe(directory);
    expect(description.preview).toEqual(
      run(["preview", ...flags])
        .stdout.trimEnd()
        .split("\n"),
    );
    expect(description.apply).toEqual(
      run(["apply", ...flags, "--yes"])
        .stdout.trimEnd()
        .split("\n"),
    );
  }
});

test("native diagnostics inspect the whole configuration without apply options", () => {
  const { directory, run } = fixture();
  for (const mode of ["status", "plan"]) {
    const args = [mode, "--directory", directory];
    const result = run([...args, "--json"], { FIXTURE_EXIT: "2" });
    expect(result).toMatchObject({
      code: 2,
      stdout: ["-C", directory, "bootstrap", mode, "--json", ""].join("\n"),
    });
    for (const flags of [["--only", "tools"], ["--all"], ["--scope", "routine"], ["--yes"]]) {
      expect(run([...args, ...flags])).toMatchObject({ code: 1, stdout: "" });
    }
  }
});

test.skipIf(!nativeMise)(
  "real mise previews without writes and applies only the selected fixture parts",
  () => {
    const { directory, home, run } = fixture(nativeMise);
    const payload = "machines fixture\n";
    writeFileSync(join(directory, "payload.txt"), payload);
    writeFileSync(
      join(directory, "mise.toml"),
      `[dotfiles]
"~/fixture.txt" = { source = "payload.txt", mode = "copy" }
[tasks.bootstrap]
run = 'printf ran > "$HOME/bootstrap-task-ran"'
`,
    );
    const flags = ["--directory", directory];
    const dotfile = join(home, "fixture.txt"),
      marker = join(home, "bootstrap-task-ran");
    const preview = run(["preview", ...flags, "--only", "dotfiles,task"]);
    expect(preview.code).toBe(0);
    expect(preview.stderr + preview.stdout).toContain("bootstrap-task-ran");
    expect(existsSync(dotfile)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    for (const mode of ["status", "plan"]) {
      const result = run([mode, ...flags, "--json"]);
      expect(result.code).toBe(0);
      expect(() => JSON.parse(result.stdout)).not.toThrow();
      expect(existsSync(dotfile)).toBe(false);
      expect(existsSync(marker)).toBe(false);
    }

    expect(run(["apply", ...flags, "--only", "dotfiles", "--yes"]).code).toBe(0);
    expect(readFileSync(dotfile, "utf8")).toBe(payload);
    expect(existsSync(marker)).toBe(false);
    expect(run(["apply", ...flags, "--only", "task", "--yes"]).code).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("ran");
  },
);
