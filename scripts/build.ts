// Builds the standalone `machines` executable for each release target with
// `bun build --compile`, then packs each into a release archive.
//
//   bun run build                 # every target
//   bun run build darwin-arm64    # only the named targets
//
// Output in dist/: machines-<os>-<arch> (the executable) and
// machines-<version>-<os>-<arch>.tar.gz (holding a single `machines`), plus
// SHA256SUMS over the archives. The version comes from packages/cli/package.json.
import { createHash } from "node:crypto";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { version } from "../packages/cli/package.json" with { type: "json" };

const targets = {
  "darwin-arm64": "bun-darwin-arm64",
  // Baseline avoids AVX2, so the binary also runs on older x64 hosts.
  "linux-x64": "bun-linux-x64-baseline",
} as const;
type Target = keyof typeof targets;

class BuildFailure extends Schema.TaggedError<BuildFailure, { readonly brand: unique symbol }>()(
  "BuildFailure",
  {
    message: Schema.String,
    exitCode: Schema.Literals([1, 2]),
  },
) {}

const build = Effect.fn("release.build")(function* (requested: string[]) {
  const unknown = requested.filter(name => !Object.hasOwn(targets, name));
  if (unknown.length > 0) {
    return yield* new BuildFailure({
      message: `Unknown target(s): ${unknown.join(", ")}. Available: ${Object.keys(targets).join(", ")}.`,
      exitCode: 2,
    });
  }
  const selected = (requested.length > 0 ? requested : Object.keys(targets)) as Target[];
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = paths.join(import.meta.dir, "..");
  const dist = paths.join(root, "dist");

  const run = Effect.fn("release.command")(function* (executable: string, args: string[]) {
    // COPYFILE_DISABLE and --no-xattrs keep macOS metadata out of the archives.
    const code = yield* spawner.exitCode(
      ChildProcess.make(executable, args, {
        cwd: root,
        extendEnv: true,
        env: { COPYFILE_DISABLE: "1" },
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    );
    if (code !== 0) {
      return yield* new BuildFailure({
        message: `Failed (${code}): ${[executable, ...args].join(" ")}`,
        exitCode: 1,
      });
    }
  });

  yield* fs.remove(dist, { recursive: true, force: true });
  yield* fs.makeDirectory(dist, { recursive: true });
  const sums: string[] = [];
  for (const name of selected) {
    const executable = paths.join(dist, `machines-${name}`);
    yield* run(process.execPath, [
      "build",
      "packages/cli/src/main.ts",
      "--compile",
      `--target=${targets[name]}`,
      // The executable runs in the user's folders: don't read their .env or bunfig.toml.
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--outfile",
      executable,
    ]);
    const archive = `machines-${version}-${name}.tar.gz`;
    const destination = paths.join(dist, archive);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stage = yield* fs.makeTempDirectoryScoped({ prefix: "machines-stage-" });
        const staged = paths.join(stage, "machines");
        yield* fs.copyFile(executable, staged);
        yield* fs.chmod(staged, 0o755);
        yield* run("tar", ["--no-xattrs", "-czf", destination, "-C", stage, "machines"]);
      }),
    );
    const hash = createHash("sha256")
      .update(yield* fs.readFile(destination))
      .digest("hex");
    sums.push(`${hash}  ${archive}`);
  }
  yield* fs.writeFileString(paths.join(dist, "SHA256SUMS"), `${sums.join("\n")}\n`);
  yield* Console.log(`Built machines ${version} for ${selected.join(", ")} in dist/.`);
});

BunRuntime.runMain(
  build(process.argv.slice(2)).pipe(
    Effect.catchTag("BuildFailure", error =>
      Effect.gen(function* () {
        yield* Console.error(error.message);
        process.exitCode = error.exitCode;
      }),
    ),
    Effect.provide(BunServices.layer),
  ),
);
