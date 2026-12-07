import {
  defineModule,
  Refusal,
  runNativeOperation,
  type InventoryPlatform,
  type ModuleOperation,
} from "@machines/core";
import { Effect, Schema } from "effect";
import { readT3 } from "./client.js";

export { readT3 } from "./client.js";

const T3Options = Schema.Struct({
  home: Schema.optionalKey(Schema.String),
  cli: Schema.optionalKey(Schema.String),
  settings: Schema.optionalKey(
    Schema.Struct({
      command: Schema.NonEmptyArray(Schema.String),
      applyArgs: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});

const settingsOperation = (
  mode: "plan" | "status" | "apply",
): ModuleOperation<typeof T3Options.Type> => ({
  description: `${mode} declared settings through the configured T3 settings helper`,
  mutates: mode === "apply",
  run: (options, { expand }) =>
    options.settings
      ? runNativeOperation(
          "T3 settings",
          options.settings.command,
          [mode, ...(mode === "apply" ? (options.settings.applyArgs ?? []) : [])],
          expand,
        )
      : Effect.fail(
          new Refusal({ message: "Declare `t3.settings.command` before managing T3 settings." }),
        ),
});

/**
 * T3 Code: reads the local T3 server's harness configuration and project
 * snapshots for project inventory, through a short-lived read-only session.
 */
export const t3 = defineModule({
  name: "t3",
  options: T3Options,
  operations: {
    "settings-plan": settingsOperation("plan"),
    "settings-status": settingsOperation("status"),
    "settings-apply": settingsOperation("apply"),
  },
  inventory: (options, { expand }) =>
    Effect.gen(function* () {
      const platform = yield* Effect.context<InventoryPlatform>();
      const overrides = {
        MACHINES_T3_HOME:
          options.home === undefined ? process.env.MACHINES_T3_HOME : expand(options.home),
        MACHINES_T3_CLI:
          options.cli === undefined ? process.env.MACHINES_T3_CLI : expand(options.cli),
      };
      return {
        readT3: (home: string) => readT3(home, overrides).pipe(Effect.provideContext(platform)),
      };
    }),
});
