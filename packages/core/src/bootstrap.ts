import { Console, Effect, FileSystem, Option } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { NativeFailure, Refusal } from "./errors.js";
import { cliServices, cliOptions, runMain } from "./runtime.js";

export interface BootstrapInstallation {
  readonly directory?: string;
  readonly executable?: string;
  readonly scopes?: Readonly<Record<string, string>>;
  readonly parts?: string;
  readonly defaultScope?: string;
}

const scopeFlags = {
  only: Flag.String("only").pipe(
    Flag.withDescription("Select comma-separated mise bootstrap parts"),
    Flag.optional,
  ),
  scope: Flag.String("scope").pipe(
    Flag.withDescription("Select a named installation scope"),
    Flag.optional,
  ),
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Select every bootstrap part, including privileged setup"),
    Flag.withDefault(false),
  ),
};

const selectParts = (parts: string) => {
  const selection = parts.split(",");
  return selection.some(part => !/^[a-z][a-z-]*$/.test(part)) ||
    new Set(selection).size !== selection.length
    ? Effect.fail(
        new Refusal({
          message: "--only needs a comma-separated list of distinct mise bootstrap parts.",
        }),
      )
    : Effect.succeed(parts);
};

const selectScope = Effect.fn("bootstrap.selectScope")(function* (
  all: boolean,
  only: string | undefined,
  scope: string | undefined,
  installation: BootstrapInstallation,
) {
  if (Number(all) + Number(only !== undefined) + Number(scope !== undefined) > 1) {
    return yield* new Refusal({ message: "Select only one of --only, --scope, or --all." });
  }
  if (all) return { kind: "all" } as const;
  if (only !== undefined) return { kind: "parts", parts: yield* selectParts(only) } as const;
  const name = scope ?? installation.defaultScope;
  if (name !== undefined) {
    if (!installation.scopes || !Object.hasOwn(installation.scopes, name)) {
      return yield* new Refusal({
        message: "Unknown bootstrap scope. Use --help to list installation scopes.",
      });
    }
    return { kind: "named", name, parts: yield* selectParts(installation.scopes[name]) } as const;
  }
  if (installation.parts !== undefined)
    return { kind: "parts", parts: yield* selectParts(installation.parts) } as const;
  return yield* new Refusal({ message: "Select --only PARTS or explicitly opt in with --all." });
});

const runMise = Effect.fn("bootstrap.runMise")(function* (executable: string, args: string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(executable, args, {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      }),
    )
    .pipe(
      Effect.mapError(
        error =>
          new Refusal({
            message:
              error.reason._tag === "NotFound"
                ? "mise is not installed or its configured executable is missing."
                : "Could not run mise or it was interrupted.",
          }),
      ),
    );
  if (code !== 0) return yield* new NativeFailure({ code });
});

export function bootstrapCommand(installation: BootstrapInstallation = {}) {
  const names = Object.keys(installation.scopes ?? {});
  const named = names.length
    ? ` Installation scopes: ${names.join(", ")}${installation.defaultScope ? ` (default: ${installation.defaultScope})` : ""}`
    : "";
  const bootstrap = Command.make(
    "bootstrap",
    {},
    () => new Refusal({ message: "Select a bootstrap command. Use --help to list commands." }),
  ).pipe(
    Command.withDescription(`Preview, apply, or inspect native mise configuration.${named}`),
    Command.withSharedFlags({
      directory: Flag.String("directory").pipe(
        Flag.withDescription("Select the mise working directory"),
        Flag.optional,
      ),
    }),
  );

  const invocation = Effect.fn("bootstrap.invocation")(function* () {
    const flags = yield* bootstrap;
    const directory = Option.getOrUndefined(flags.directory);
    if (installation.directory !== undefined && directory !== undefined)
      return yield* new Refusal({ message: "The installation selects the mise directory." });
    const root = installation.directory ?? directory;
    if (!root)
      return yield* new Refusal({
        message: "Select the mise working directory with --directory DIR.",
      });
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs
      .realPath(root)
      .pipe(
        Effect.mapError(
          () => new Refusal({ message: "Could not resolve the mise working directory." }),
        ),
      );
    const stat = yield* fs
      .stat(cwd)
      .pipe(
        Effect.mapError(
          () => new Refusal({ message: "Could not inspect the mise working directory." }),
        ),
      );
    if (stat.type !== "Directory")
      return yield* new Refusal({ message: "The mise working directory must be a directory." });
    return {
      directory: cwd,
      executable: installation.executable ?? "mise",
      base: ["-C", cwd, "bootstrap"],
    };
  });

  const scopedInvocation = Effect.fn("bootstrap.scopedInvocation")(function* ({
    all,
    only,
    scope,
  }: Command.Command.Config.Infer<typeof scopeFlags>) {
    const { directory, executable, base } = yield* invocation();
    const selection = yield* selectScope(
      all,
      Option.getOrUndefined(only),
      Option.getOrUndefined(scope),
      installation,
    );
    const scoped = selection.kind === "all" ? base : [...base, "--only", selection.parts];
    return {
      directory,
      executable,
      selection,
      preview: [...scoped, "--dry-run"],
      apply: [...scoped, "--yes"],
    };
  });

  const describe = Command.make("describe", scopeFlags, flags =>
    scopedInvocation(flags).pipe(
      Effect.flatMap(commands => Console.log(JSON.stringify(commands, null, 2))),
    ),
  ).pipe(Command.withDescription("Print the exact preview and apply commands as JSON"));

  const preview = Command.make("preview", scopeFlags, flags =>
    scopedInvocation(flags).pipe(
      Effect.flatMap(commands => runMise(commands.executable, commands.preview)),
    ),
  ).pipe(Command.withDescription("Preview the selected mise bootstrap parts"));

  const apply = Command.make(
    "apply",
    {
      ...scopeFlags,
      yes: Flag.Boolean("yes").pipe(
        Flag.withDescription("Confirm applying the selected bootstrap parts"),
        Flag.withDefault(false),
      ),
    },
    Effect.fn("bootstrap.apply")(function* (flags) {
      if (!flags.yes)
        return yield* new Refusal({
          message: "Apply requires --yes. Preview the same directory and scope first.",
        });
      const commands = yield* scopedInvocation(flags);
      return yield* runMise(commands.executable, commands.apply);
    }),
  ).pipe(Command.withDescription("Apply the selected mise bootstrap parts"));

  const diagnostic = (mode: "status" | "plan", description: string) =>
    Command.make(
      mode,
      {
        json: Flag.Boolean("json").pipe(
          Flag.withDescription("Request native mise JSON output"),
          Flag.withDefault(false),
        ),
      },
      Effect.fn(`bootstrap.${mode}`)(function* ({ json }) {
        const { executable, base } = yield* invocation();
        return yield* runMise(executable, [...base, mode, ...(json ? ["--json"] : [])]);
      }),
    ).pipe(Command.withDescription(description));

  return bootstrap.pipe(
    Command.withSubcommands([
      describe,
      preview,
      apply,
      diagnostic("status", "Show native mise resource status for the whole configuration"),
      diagnostic("plan", "Show the native mise resource plan for the whole configuration"),
    ]),
  );
}

export function runBootstrap(args: string[], installation?: BootstrapInstallation) {
  Command.runWith(
    bootstrapCommand(installation),
    cliOptions,
  )(args).pipe(Effect.provide(cliServices), runMain);
}

if (import.meta.main) runBootstrap(process.argv.slice(2));
