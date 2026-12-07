import { capture, defineModule, NativeFailure, Refusal, type ModuleContext } from "@machines/core";
import { Console, Effect, Schema } from "effect";
import { ChildProcess } from "effect/process";

const Receipt = Schema.fromJsonString(
  Schema.Struct({
    mode: Schema.Literals(["preview", "apply"]),
    changedFiles: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    profiles: Schema.Array(Schema.Unknown),
  }),
);

const refresh = Effect.fn("cpa.refresh")(function* (
  command: ReadonlyArray<string>,
  context: ModuleContext,
  apply: boolean,
) {
  const [executable, ...prefix] = command.map(context.expand);
  const refusal = (message: string) => new Refusal({ message: `CPA: ${message}` });
  if (!executable) return yield* refusal("no native client was configured.");
  const result = yield* capture(
    ChildProcess.make(executable, [...prefix, ...(apply ? ["--apply"] : [])], {
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
    { limit: 1024 * 1024, timeout: "3 minutes" },
  ).pipe(Effect.mapError(() => refusal("the native client could not complete.")));
  if (result.code !== 0) return yield* new NativeFailure({ code: result.code });
  const receipt = yield* Schema.decodeEffect(Receipt)(result.stdout).pipe(
    Effect.mapError(() =>
      refusal(
        "the native client returned no valid refresh receipt; check for a concurrent refresh.",
      ),
    ),
  );
  if (receipt.mode !== (apply ? "apply" : "preview"))
    return yield* refusal("the receipt did not match the requested mode.");
  yield* Console.log(
    JSON.stringify({
      mode: receipt.mode,
      changedFiles: receipt.changedFiles,
      profiles: receipt.profiles.length,
    }),
  );
});

export const cpa = defineModule({
  name: "cpa",
  options: Schema.Struct({ command: Schema.NonEmptyArray(Schema.String) }),
  operations: {
    plan: {
      description: "Preview the CPA client refresh; the native client may write its status record",
      mutates: true,
      run: (options, context) => refresh(options.command, context, false),
    },
    refresh: {
      description: "Run the configured CPA client catalog refresh without editing its runtime code",
      mutates: true,
      run: (options, context) => refresh(options.command, context, true),
    },
  },
});
