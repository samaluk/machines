import assert from "node:assert/strict";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Path } from "effect";
import { ChildProcess } from "effect/process";
import { captureBytes, Refusal } from "../packages/core/src/index.js";
import { version } from "../packages/cli/package.json" with { type: "json" };

const smoke = Effect.gen(function*() {
  const [binary, ...extra] = process.argv.slice(2);
  const mise = Bun.which("mise");
  if (!binary || extra.length || !mise) {
    return yield* new Refusal({ message: "Put mise on PATH and run bun scripts/smoke-quickstart.ts PATH_TO_MACHINES." });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const executable = yield* fs.realPath(binary);
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "machines-quickstart-" }).pipe(Effect.flatMap(fs.realPath));
  const home = path.join(root, "home");
  const setup = path.join(root, "setup");
  const bin = path.join(root, "bin");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(bin);
  yield* fs.symlink(mise, path.join(bin, "mise"));
  yield* fs.copy(path.join(import.meta.dir, "../examples/quickstart"), setup);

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
  };
  const run = Effect.fn("quickstart.command")(function*(command: string, args: string[], expected = 0) {
    const { code, stdout, stderr } = yield* captureBytes(
      ChildProcess.make(command, args, { cwd: setup, env, extendEnv: false, stdin: "ignore" }),
      { limit: 65536 },
    );
    assert.equal(code, expected, `${path.basename(command)} ${args.join(" ")}: ${stderr}`);
    return { stdout: stdout.toString(), stderr: stderr.toString() };
  });

  yield* run("mise", ["trust", "mise.toml"]);
  assert.equal((yield* run(executable, ["--version"])).stdout.trim(), `machines v${version}`);
  const described = JSON.parse((yield* run(executable, ["bootstrap", "describe"])).stdout);
  assert.deepEqual(described.selection, { kind: "named", name: "demo", parts: "dotfiles" });
  assert.equal(described.directory, setup);

  const target = path.join(home, ".config/machines-example/hello.txt");
  const first = yield* run(executable, ["bootstrap", "preview"]);
  assert.match(first.stdout + first.stderr, /machines-example\/hello\.txt/);
  assert.equal(yield* fs.exists(target), false);
  yield* run(executable, ["bootstrap", "apply"], 1);
  assert.equal(yield* fs.exists(target), false);
  yield* run(executable, ["bootstrap", "apply", "--yes"]);
  assert.equal(yield* fs.readFileString(target), yield* fs.readFileString(path.join(setup, "hello.txt")));
  const second = yield* run(executable, ["bootstrap", "preview"]);
  assert.match(second.stdout + second.stderr, /all files are applied/);

  yield* fs.writeFileString(path.join(setup, "machines.config.toml"), "[bootstrap\n");
  const malformed = yield* run(executable, ["--help"], 2);
  assert.match(malformed.stderr, /Could not parse TOML configuration/);
  yield* Console.log("Quickstart passed with the standalone binary and isolated mise state.");
}).pipe(Effect.scoped, Effect.provide(BunServices.layer));

BunRuntime.runMain(smoke);
