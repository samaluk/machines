import {
  absoluteServicePath,
  capture,
  check,
  deepEqual,
  defineModule,
  fileLock,
  installUserUnit,
  launchAgentLoaded,
  loadUserUnit,
  planUserUnit,
  Refusal,
  requireInstalledUserUnit,
  ServiceLabel,
  userUnit,
  type ModuleContext,
  type ModuleOperation,
} from "@machines/core";
import { Endpoint, openCodeCatalog } from "@machines/module-opencode-service";
import { Console, Effect, Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";

const name = "hex";
const key = "dictation_processing.default_mode";
const Options = Schema.Struct({
  executable: Schema.String,
  label: ServiceLabel,
  legacyLabel: Schema.optionalKey(ServiceLabel),
  service: Endpoint,
  model: Schema.String.check(Schema.isPattern(/^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/)),
});
type Options = typeof Options.Type;

const object = Schema.Record(Schema.String, Schema.Unknown);
const Reply = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.Literal("settings"),
    settings: Schema.Array(
      Schema.Struct({ key: Schema.String, writable: Schema.Boolean, value: object }),
    ),
  }),
);
const PostProcessing = Schema.Struct({ model: Schema.NullOr(Schema.String) });
const refuse = (message: string) => new Refusal({ message: `Hex: ${message}` });

const resolve = (options: Options, context: ModuleContext) =>
  Effect.gen(function* () {
    if (process.platform !== "darwin") return yield* refuse("the Hex launch agent requires macOS.");
    const executable = context.expand(options.executable);
    const stateHome = context.expand(options.service.stateHome);
    if (
      ![executable, stateHome].every(absoluteServicePath) ||
      options.label === options.legacyLabel
    ) {
      return yield* refuse("declare absolute paths and distinct launch agent labels.");
    }
    const unit = userUnit(context.home, "launchd", {
      label: options.label,
      program: executable,
      stateHome,
    });
    return { executable, unit, service: { ...options.service, stateHome } };
  });

const hexCommand = Effect.fn("hex.settings")(function* (
  executable: string,
  args: readonly string[],
  input?: string,
) {
  const stdin = input === undefined ? "ignore" : Stream.make(new TextEncoder().encode(input));
  const result = yield* capture(
    ChildProcess.make(executable, [...args, "--json"], {
      stdin,
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
    { limit: 1024 * 1024 },
  ).pipe(Effect.mapError(() => refuse("the settings CLI did not complete.")));
  if (result.code !== 0) return yield* refuse("the settings CLI rejected the command.");
  return result.stdout;
});

const readMode = Effect.fn("hex.readMode")(function* (executable: string) {
  const raw = yield* hexCommand(executable, ["settings", "get", key]);
  const reply = yield* Schema.decodeEffect(Reply)(raw).pipe(
    Effect.mapError(() => refuse("the settings CLI returned an unexpected reply.")),
  );
  const row = reply.settings.find(entry => entry.key === key && entry.writable);
  if (!row) return yield* refuse("the Global-mode settings are unavailable or read-only.");
  const processing = yield* Schema.decodeUnknownEffect(object)(row.value.post_processing).pipe(
    Effect.mapError(() => refuse("the Global-mode post-processing settings are unavailable.")),
  );
  const { model } = yield* Schema.decodeUnknownEffect(PostProcessing)(processing).pipe(
    Effect.mapError(() => refuse("the Global-mode model has an unexpected value type.")),
  );
  return { mode: row.value, processing, model };
});

const requireCatalogModel = Effect.fn("hex.catalog")(function* (service: Endpoint, model: string) {
  const catalog = yield* openCodeCatalog(service);
  if (!catalog.some(entry => `${entry.providerID}/${entry.id}` === model)) {
    return yield* refuse("the declared model is absent from the configured OpenCode catalog.");
  }
});

const model = (apply: boolean): ModuleOperation<Options> => ({
  description: apply
    ? "Set the Global-mode model through Hex's settings CLI"
    : "Inspect the Global-mode model and report drift",
  mutates: apply,
  run: (options, context) =>
    Effect.gen(function* () {
      const { executable, service } = yield* resolve(options, context);
      if (!apply) {
        const current = yield* readMode(executable);
        yield* Console.log(
          current.model === options.model
            ? "Hex Global-mode model is aligned."
            : `Hex Global-mode model would change to ${options.model}.`,
        );
        return;
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fileLock(`${context.home}/.local/state/machines/apply.lock`, {
            label: "Machines apply",
          });
          const current = yield* readMode(executable);
          if (current.model !== options.model) {
            yield* requireCatalogModel(service, options.model);
            const reviewed = yield* readMode(executable);
            if (!deepEqual(current.mode, reviewed.mode))
              return yield* refuse(
                "the Global-mode settings changed during review. Retry when Settings is idle.",
              );
            const expected = {
              ...reviewed.mode,
              post_processing: { ...reviewed.processing, model: options.model },
            };
            yield* hexCommand(
              executable,
              ["settings", "apply", "-"],
              JSON.stringify({ [key]: expected }),
            );
            const written = yield* readMode(executable);
            if (!deepEqual(written.mode, expected))
              return yield* refuse(
                "the settings CLI did not retain the requested model and existing Global-mode fields.",
              );
          }
        }),
      );
      yield* Console.log("Hex Global-mode model is aligned.");
    }),
});

const launchAgent = (mode: "install" | "load"): ModuleOperation<Options> => ({
  description:
    mode === "install"
      ? "Install the reviewed Hex launch agent file"
      : "Load the installed Hex launch agent",
  mutates: true,
  run: (options, context) =>
    Effect.gen(function* () {
      const { unit } = yield* resolve(options, context);
      if (mode === "install") return yield* installUserUnit(context.home, unit);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fileLock(`${context.home}/.local/state/machines/apply.lock`, {
            label: "Machines apply",
          });
          yield* requireInstalledUserUnit(unit);
          if (options.legacyLabel && (yield* launchAgentLoaded(options.legacyLabel))) {
            return yield* refuse(
              "the legacy launch agent is still loaded. Retire it before loading the new unit.",
            );
          }
          yield* loadUserUnit(unit);
        }),
      );
      yield* Console.log("Hex launch agent loaded.");
    }),
});

export const hex = defineModule({
  name,
  options: Options,
  plan: (options, context) =>
    Effect.gen(function* () {
      const { unit } = yield* resolve(options, context);
      yield* planUserUnit(name, unit, context.files);
    }),
  status: (options, context) =>
    Effect.gen(function* () {
      const { executable, service } = yield* resolve(options, context);
      yield* requireCatalogModel(service, options.model);
      const current = yield* readMode(executable);
      if (current.model !== options.model)
        return [
          check(
            "Hex · Global model",
            "attention",
            "Declared model is in the catalog. Global-mode settings have drifted.",
            "machines run hex model-plan",
            "Review the change, then apply it with the Hex settings operation.",
          ),
        ];
      return [
        check(
          "Hex · Global model",
          "ok",
          "Global-mode model is present in the configured OpenCode catalog.",
        ),
      ];
    }).pipe(
      Effect.catch(error =>
        Effect.succeed([
          check(
            "Hex · Global model",
            "attention",
            error.message,
            "machines run hex model-plan",
            "Verify the scoped OpenCode service and inspect Hex's Global-mode settings.",
          ),
        ]),
      ),
    ),
  operations: {
    install: launchAgent("install"),
    load: launchAgent("load"),
    "model-plan": model(false),
    "model-apply": model(true),
  },
});
