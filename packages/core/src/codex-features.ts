import { Console, Effect, FileSystem, Path, Result, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";
import { Refusal } from "./errors.js";
import { capture } from "./process.js";

const featureName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/));
const policySchema = Schema.Struct({ features: Schema.Record(featureName, Schema.Boolean) });
const configSchema = Schema.Struct({
  features: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const refuse = (message: string) => new Refusal({ message });

const readToml = Effect.fn("codexFeatures.readToml")(function* (file: string, label: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs
    .lstat(file)
    .pipe(Effect.mapError(() => refuse(`Could not inspect ${label}.`)));
  if (stat.type !== "File" || stat.size > 1024n * 1024n) {
    return yield* refuse(`${label} must be a regular file no larger than 1 MiB.`);
  }
  const text = yield* fs
    .readFileString(file)
    .pipe(Effect.mapError(() => refuse(`Could not read ${label}.`)));
  return yield* Effect.try({
    try: (): unknown => Bun.TOML.parse(text),
    catch: () => refuse(`Invalid TOML in ${label}.`),
  });
});

const readPolicy = Effect.fn("codexFeatures.readPolicy")(function* (file: string) {
  const raw = yield* readToml(file, "the feature policy");
  const { features } = yield* Schema.decodeUnknownEffect(policySchema, {
    onExcessProperty: "error",
  })(raw).pipe(
    Effect.mapError(() =>
      refuse("The policy must contain only a [features] table of named boolean flags."),
    ),
  );
  const entries = Object.entries(features).sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0) return yield* refuse("Declare at least one feature in [features].");
  return entries;
});

const inspectHome = Effect.fn("codexFeatures.inspectHome")(function* (
  home: string,
  executable: string,
  policy: ReadonlyArray<readonly [string, boolean]>,
) {
  const path = yield* Path.Path;
  const raw = yield* readToml(path.join(home, "config.toml"), "the Codex config");
  const { features } = yield* Schema.decodeUnknownEffect(configSchema)(raw).pipe(
    Effect.mapError(() => refuse("The Codex config has an invalid [features] table.")),
  );
  const listed = yield* capture(
    ChildProcess.make(executable, ["features", "list"], {
      cwd: home,
      env: { CODEX_HOME: home },
      extendEnv: true,
    }),
    { limit: 256 * 1024, timeout: "10 seconds" },
  ).pipe(Effect.mapError(() => refuse("Could not run the selected Codex executable.")));
  if (listed.code !== 0) return yield* refuse("Codex could not list features for this home.");

  const native = new Map<string, { stage: string; effective: boolean }>();
  for (const line of listed.stdout.trimEnd().split("\n")) {
    const match = /^([a-z][a-z0-9_.]*)\s{2,}([a-z][a-z ]*?)\s+(true|false)$/.exec(line.trim());
    if (!match) return yield* refuse("Unrecognized output from codex features list.");
    const [, name, stage, enabled] = match;
    if (native.has(name)) return yield* refuse("Duplicate features in the Codex listing.");
    native.set(name, { stage, effective: enabled === "true" });
  }

  const rows = [];
  for (const [name, desired] of policy) {
    const current = features && Object.hasOwn(features, name) ? features[name] : undefined;
    if (current !== undefined && typeof current !== "boolean")
      return yield* refuse(`The configured value of ${name} is not boolean.`);
    const observation = native.get(name);
    const state =
      !observation || observation.stage === "removed"
        ? "unsupported"
        : current !== desired
          ? "pending"
          : observation.effective !== desired
            ? "effective-mismatch"
            : "aligned";
    rows.push({
      name,
      desired,
      configured: current ?? null,
      stage: observation?.stage ?? null,
      effective: observation?.effective ?? null,
      state,
    });
  }
  return rows;
});

const preview = Command.make(
  "preview",
  {
    policy: Flag.String("policy").pipe(Flag.withDescription("Feature-only TOML policy")),
    executable: Flag.String("executable").pipe(
      Flag.withDescription("Absolute path to the native Codex binary, not a profile launcher"),
    ),
    home: Flag.String("home").pipe(
      Flag.withDescription("Existing Codex home (repeat for each profile)"),
      Flag.atLeast(1),
    ),
  },
  Effect.fn("codexFeatures.preview")(function* ({ policy, executable, home }) {
    const path = yield* Path.Path;
    if (!path.isAbsolute(executable) || home.some(directory => !path.isAbsolute(directory))) {
      return yield* refuse("Use absolute paths for the native Codex executable and Codex homes.");
    }
    const desired = yield* readPolicy(policy);
    const targets = yield* Effect.forEach(
      [...new Set(home.map(directory => path.normalize(directory)))],
      directory =>
        Effect.result(inspectHome(directory, executable, desired)).pipe(
          Effect.map(result =>
            Result.isSuccess(result)
              ? { home: directory, features: result.success }
              : { home: directory, issue: result.failure.message },
          ),
        ),
    );
    yield* Console.log(JSON.stringify({ targets }, null, 2));
    if (
      targets.some(
        target =>
          "issue" in target ||
          target.features.some(
            feature => feature.state === "unsupported" || feature.state === "effective-mismatch",
          ),
      )
    ) {
      return yield* refuse(
        "Some Codex targets could not be verified. Review the preview before applying.",
      );
    }
  }),
).pipe(Command.withDescription("Compare declared flags with on-disk and effective Codex settings"));

export const codexFeaturesCommand = Command.make("codex-features", {}, () =>
  refuse("Select codex-features preview."),
).pipe(
  Command.withDescription("Inspect feature-only Codex configuration without changing it"),
  Command.withSubcommands([preview]),
);
