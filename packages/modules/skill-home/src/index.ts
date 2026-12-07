import {
  capture,
  defineModule,
  processReadFailure,
  Refusal,
  runNativeOperation,
  SourceReadFailure,
  type IntentSelection,
  type InventoryPlatform,
} from "@machines/core";
import { Config, Effect, Option, Path, Schema } from "effect";
import { ChildProcess } from "effect/process";

const Json = Schema.fromJsonString(Schema.Unknown);

const readJson = Effect.fn("skillHome.readJson")(function* (
  executable: string,
  args: ReadonlyArray<string>,
) {
  const { code, stdout } = yield* capture(
    ChildProcess.make(executable, [...args], {
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
  ).pipe(Effect.mapError(processReadFailure));
  if (code !== 0) return yield* new SourceReadFailure({ reason: "command-failed" });
  return yield* Schema.decodeEffect(Json)(stdout).pipe(
    Effect.mapError(() => new SourceReadFailure({ reason: "invalid-response" })),
  );
});

/**
 * Skill Home: reads installed skill status and declared intent for project
 * inventory by running a Skill Home command that prints JSON.
 */
export const skillHome = defineModule({
  name: "skill-home",
  options: Schema.Struct({
    /**
     * Command prefix that runs Skill Home; `status` and `intent` are appended.
     * `{home}` is replaced with the inspected home directory.
     */
    command: Schema.NonEmptyArray(Schema.String),
    bootstrap: Schema.optionalKey(Schema.Boolean),
  }),
  operations: {
    bootstrap: {
      description: "Restore enrolled skills using Skill Home's native bootstrap",
      mutates: true,
      run: (options, { home, expand }) =>
        options.bootstrap
          ? runNativeOperation(
              "Skill Home",
              options.command.map(part => part.replaceAll("{home}", home)),
              ["bootstrap"],
              expand,
            )
          : Effect.fail(
              new Refusal({ message: "Skill Home bootstrap is not enabled in this installation." }),
            ),
    },
  },
  inventory: (options, { expand }) =>
    Effect.gen(function* () {
      const platform = yield* Effect.context<InventoryPlatform>();
      const prefix = (home: string) =>
        options.command.map(part => expand(part.replaceAll("{home}", home)));
      const run = (home: string, args: ReadonlyArray<string>) => {
        const [executable, ...rest] = prefix(home);
        return readJson(executable!, [...rest, ...args]);
      };
      const readIntent = Effect.fn("skillHome.readIntent")(function* (
        home: string,
        selection?: IntentSelection,
      ) {
        const args = [
          "intent",
          ...(selection ? ["--config", selection.config, "--machine", selection.machine] : []),
        ];
        // Test seam: an absolute script path that replaces the intent source.
        const source = yield* Config.String("MACHINES_SKILL_HOME_INTENT_SOURCE").pipe(
          Config.option,
          Effect.mapError(() => new SourceReadFailure()),
        );
        if (Option.isSome(source)) {
          const paths = yield* Path.Path;
          if (!paths.isAbsolute(source.value))
            return yield* new SourceReadFailure({ reason: "missing-executable" });
          return yield* readJson(process.execPath, [source.value, ...args]);
        }
        return yield* run(home, args);
      });
      return {
        readSkillHome: (home: string) =>
          run(home, ["status"]).pipe(Effect.provideContext(platform)),
        readSkillIntent: (home: string, selection?: IntentSelection) =>
          readIntent(home, selection).pipe(Effect.provideContext(platform)),
      };
    }),
});
