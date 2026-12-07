import {
  HarnessHomeDeclaration,
  InventorySources,
  resolveHomes,
  StatusOptions,
  type BootstrapInstallation,
  type Installation,
  type InventorySourceSet,
  type MachinesModule,
  type ModuleContext,
} from "@machines/core";
import { Config, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { modules } from "./modules.js";

type BuiltIn = (typeof modules)[number];
type OptionsOf<M> = M extends MachinesModule<string, infer Options> ? Options : never;

/** Installation options shared by TOML and legacy module configs. */
export interface MachinesConfig {
  /** How `machines bootstrap` runs mise on this host. Paths may start with `~/`. */
  readonly bootstrap?: BootstrapInstallation;
  /** Machine health checks for `machines status`. */
  readonly status?: StatusOptions;
  readonly homes?: Readonly<Record<string, typeof HarnessHomeDeclaration.Encoded>>;
  /** Enabled modules and their options. Omit a module to leave it off. */
  readonly modules?: { readonly [M in BuiltIn as M["name"]]?: OptionsOf<M> };
}

export class ConfigError extends Schema.TaggedError<
  ConfigError,
  { readonly brand: unique symbol }
>()("ConfigError", { message: Schema.String }) {}

const Shape = Schema.Struct({
  bootstrap: Schema.optionalKey(
    Schema.Struct({
      directory: Schema.optionalKey(Schema.String),
      executable: Schema.optionalKey(Schema.String),
      scopes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      parts: Schema.optionalKey(Schema.String),
      defaultScope: Schema.optionalKey(Schema.String),
    }),
  ),
  status: Schema.optionalKey(StatusOptions),
  homes: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)),
      HarnessHomeDeclaration,
    ),
  ),
  modules: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const CONFIG_FILES = ["machines.config.toml", "machines.config.ts"] as const;

/** `MACHINES_CONFIG`, else the nearest config, preferring TOML within the same directory. */
export const findConfig = Effect.fn("config.find")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const explicit = yield* Config.String("MACHINES_CONFIG").pipe(
    Config.option,
    Effect.orElseSucceed(Option.none<string>),
  );
  if (Option.isSome(explicit)) return Option.some(paths.resolve(explicit.value));
  let directory = paths.resolve(".");
  while (true) {
    for (const name of CONFIG_FILES) {
      const candidate = paths.join(directory, name);
      if (
        yield* fs.lstat(candidate).pipe(
          Effect.as(true),
          Effect.catch(error =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(false)
              : Effect.fail(
                  new ConfigError({ message: `Could not inspect configuration ${candidate}.` }),
                ),
          ),
        )
      )
        return Option.some(candidate);
    }
    const parent = paths.dirname(directory);
    if (parent === directory) return Option.none<string>();
    directory = parent;
  }
});

export interface LoadedConfig {
  readonly source: Option.Option<string>;
  readonly bootstrap?: BootstrapInstallation;
  readonly status?: StatusOptions;
  readonly enabled: ReadonlyArray<{ readonly module: MachinesModule; readonly options: unknown }>;
  readonly context: ModuleContext;
}

const readConfig = Effect.fn("config.read")(function* (source: string) {
  if (!source.endsWith(".toml")) {
    const imported = yield* Effect.tryPromise({
      try: () => import(source) as Promise<{ default?: unknown }>,
      catch: error => new ConfigError({ message: `Could not load ${source}: ${String(error)}` }),
    });
    return imported.default;
  }
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs
    .readFileString(source)
    .pipe(
      Effect.mapError(
        () => new ConfigError({ message: `Could not read configuration ${source}.` }),
      ),
    );
  return yield* Effect.try({
    try: () => Bun.TOML.parse(text) as unknown,
    // Bun's message can quote raw configuration values.
    catch: () => new ConfigError({ message: `Could not parse TOML configuration ${source}.` }),
  });
});

export const loadConfig = Effect.fn("config.load")(function* () {
  const home = yield* Config.String("HOME").pipe(
    Effect.mapError(() => new ConfigError({ message: "HOME is not set." })),
  );
  const expand = (path: string) =>
    path === "~" ? home : path.startsWith("~/") ? `${home}/${path.slice(2)}` : path;
  const source = yield* findConfig();
  if (Option.isNone(source)) {
    const empty: LoadedConfig = { source, enabled: [], context: { home, expand, homes: [] } };
    return empty;
  }
  const input = yield* readConfig(source.value);
  const decoded = yield* Schema.decodeUnknownEffect(Shape)(input, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(
      error => new ConfigError({ message: `${source.value} is invalid:\n${error.message}` }),
    ),
  );
  const context: ModuleContext = { home, expand, homes: resolveHomes(decoded.homes, expand) };
  const paths = yield* Path.Path;
  const locations = new Set<string>();
  for (const target of context.homes) {
    if (
      !paths.isAbsolute(target.path) ||
      target.path === paths.parse(target.path).root ||
      locations.has(paths.normalize(target.path))
    ) {
      return yield* new ConfigError({
        message: `Harness home "${target.id}" must have a unique absolute directory other than the filesystem root.`,
      });
    }
    locations.add(paths.normalize(target.path));
  }
  const known = new Map<string, MachinesModule>(
    modules.map(module => [module.name, module as MachinesModule]),
  );
  const enabled: Array<LoadedConfig["enabled"][number]> = [];
  for (const [name, raw] of Object.entries(decoded.modules ?? {})) {
    const module = known.get(name);
    if (!module)
      return yield* new ConfigError({
        message: `Unknown module "${name}". Available: ${[...known.keys()].join(", ")}.`,
      });
    const options = yield* Schema.decodeEffect(module.options)(raw ?? {}, {
      onExcessProperty: "error",
    }).pipe(
      Effect.mapError(
        error =>
          new ConfigError({ message: `Module "${name}" options are invalid:\n${error.message}` }),
      ),
    );
    enabled.push({ module, options });
  }
  const bootstrap = decoded.bootstrap && {
    ...decoded.bootstrap,
    ...(decoded.bootstrap.directory === undefined
      ? {}
      : { directory: expand(decoded.bootstrap.directory) }),
    ...(decoded.bootstrap.executable === undefined
      ? {}
      : { executable: expand(decoded.bootstrap.executable) }),
  };
  const loaded: LoadedConfig = {
    source,
    ...(bootstrap ? { bootstrap } : {}),
    ...(decoded.status ? { status: decoded.status } : {}),
    enabled,
    context,
  };
  return loaded;
});

export const installation = (loaded: LoadedConfig): Installation => ({
  modules: loaded.enabled,
  context: loaded.context,
});

/** Inventory sources contributed by the enabled modules, later modules overriding earlier ones. */
export const inventoryLayer = (loaded: LoadedConfig) =>
  Layer.effect(
    InventorySources,
    Effect.gen(function* () {
      let sources: InventorySourceSet = {};
      for (const { module, options } of loaded.enabled) {
        if (module.inventory)
          sources = { ...sources, ...(yield* module.inventory(options, loaded.context)) };
      }
      return sources;
    }),
  );
