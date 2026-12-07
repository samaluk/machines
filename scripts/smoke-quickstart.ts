import assert from "node:assert/strict";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Path } from "effect";
import { ChildProcess } from "effect/process";
import { captureBytes, Refusal } from "../packages/core/src/index.js";
import { version } from "../packages/cli/package.json" with { type: "json" };

const smoke = Effect.gen(function* () {
  const [source, repository, tag, ...extra] = process.argv.slice(2);
  const mise = Bun.which("mise");
  const published = source === "--published";
  if (
    !source ||
    !mise ||
    extra.length ||
    (published
      ? !repository ||
        !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
        !tag ||
        !/^v\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.test(tag)
      : repository !== undefined)
  ) {
    return yield* new Refusal({
      message:
        "Put mise on PATH and run bun scripts/smoke-quickstart.ts PATH_TO_MACHINES or --published OWNER/REPO vVERSION.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs
    .makeTempDirectoryScoped({ prefix: "machines-quickstart-" })
    .pipe(Effect.flatMap(fs.realPath));
  const home = path.join(root, "home");
  const setup = path.join(root, "setup");
  const bin = path.join(root, "bin");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(bin);
  yield* fs.symlink(mise, path.join(bin, "mise"));

  const env = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    LC_ALL: "C",
    NO_COLOR: "1",
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_DATA_HOME: path.join(root, "data"),
    MISE_STATE_DIR: path.join(root, "state"),
    MISE_SYSTEM_CONFIG_DIR: path.join(root, "system"),
    MISE_CEILING_PATHS: root,
    MISE_USE_VERSIONS_HOST: "false",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const run = Effect.fn("quickstart.command")(function* (
    command: string,
    args: string[],
    expected = 0,
  ) {
    const { code, stdout, stderr } = yield* captureBytes(
      ChildProcess.make(command, args, { cwd: setup, env, extendEnv: false, stdin: "ignore" }),
      { limit: 65536, timeout: published ? "3 minutes" : "20 seconds" },
    );
    assert.equal(code, expected, `${path.basename(command)} ${args.join(" ")}: ${stderr}`);
    return { stdout: stdout.toString(), stderr: stderr.toString() };
  });

  const expectedTag = published ? tag : `v${version}`;
  const executable = published ? "mise" : yield* fs.realPath(source);
  // mise also accepts releases tagged without "v" for a plain version request.
  const prefix = published
    ? [
        "exec",
        `github:${repository}[version_regex=^${tag.replace(/[.+]/g, "\\$&")}$]@${tag.slice(1)}`,
        "--",
        "machines",
      ]
    : [];
  const machines = (args: string[], expected = 0) =>
    run(executable, [...prefix, ...args], expected);
  if (published) {
    yield* fs.makeDirectory(setup);
    const example = `https://raw.githubusercontent.com/${repository}/${encodeURIComponent(tag)}/examples/quickstart`;
    for (const file of ["mise.toml", "machines.config.toml", "hello.txt"]) {
      yield* run("curl", [
        "-q",
        "-fsSL",
        "--max-time",
        "20",
        "--retry",
        "4",
        "--retry-all-errors",
        "--retry-max-time",
        "90",
        "--output",
        file,
        `${example}/${file}`,
      ]);
    }
  } else {
    yield* fs.copy(path.join(import.meta.dir, "../examples/quickstart"), setup);
  }

  yield* run("mise", ["trust", "mise.toml"]);
  assert.equal((yield* machines(["--version"])).stdout.trim(), `machines ${expectedTag}`);
  const described = JSON.parse((yield* machines(["bootstrap", "describe"])).stdout);
  assert.deepEqual(described.selection, { kind: "named", name: "demo", parts: "dotfiles" });
  assert.equal(described.directory, setup);

  const target = path.join(home, ".config/machines-example/hello.txt");
  const first = yield* machines(["bootstrap", "preview"]);
  assert.match(first.stdout + first.stderr, /machines-example\/hello\.txt/);
  assert.equal(yield* fs.exists(target), false);
  yield* machines(["bootstrap", "apply"], 1);
  assert.equal(yield* fs.exists(target), false);
  yield* machines(["bootstrap", "apply", "--yes"]);
  assert.equal(
    yield* fs.readFileString(target),
    yield* fs.readFileString(path.join(setup, "hello.txt")),
  );
  const second = yield* machines(["bootstrap", "preview"]);
  assert.match(second.stdout + second.stderr, /all files are applied/);

  if (!published) {
    yield* fs.writeFileString(path.join(setup, "machines.config.toml"), "[bootstrap\n");
    const malformed = yield* machines(["--help"], 2);
    assert.match(malformed.stderr, /Could not parse TOML configuration/);
  }
  yield* Console.log(
    published
      ? `Quickstart passed using ${repository} ${tag} through mise without credentials.`
      : "Quickstart passed with the standalone binary and isolated mise state.",
  );
}).pipe(Effect.scoped, Effect.provide(BunServices.layer));

BunRuntime.runMain(smoke);
