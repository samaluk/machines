/**
 * The opt-in descriptor catalog: a probe-verified `model_catalog_json` for one route
 * in one profile home. The enable intent and the Codex version it was verified for
 * live in a private marker. CPA refreshes strip `model_catalog_json`, so plans
 * re-project it, but only while that exact Codex version runs.
 */
import {
  capture,
  editToml,
  fileLock,
  parseJson,
  parseToml,
  readRegularFile,
  Workspace,
  writeFileAtomic,
  type HarnessHome,
  type ModuleContext,
} from "@machines/core";
import { accessSync, constants } from "node:fs";
import { normalize } from "node:path";
import { Console, Effect, FileSystem, Option } from "effect";
import { ChildProcess } from "effect/process";
import {
  refuse,
  validateCatalogAssignments,
  type CodexOptions,
  type Descriptor,
} from "./options.js";
import { cpaPaths, readGateway } from "./preferences.js";
import { verifiedCatalog, type ProbeInputs } from "./probe.js";

const CONFLICTS = [
  "profile",
  "model_catalog_json",
  "model_instructions_file",
  "model_instructions",
  "developer_instructions",
  "model_auto_compact_token_limit",
  "model_auto_compact_token_limit_scope",
];

export interface CatalogSetup {
  readonly descriptor: Descriptor;
  readonly home: HarnessHome;
  readonly config: string;
  readonly catalog: string;
  readonly marker: string;
  readonly state: string;
  readonly cpaRoot: string | undefined;
}

export const catalogSetups = (options: CodexOptions, context: ModuleContext) =>
  Effect.gen(function* () {
    const results: CatalogSetup[] = [];
    const outputs = new Set<string>();
    for (const descriptor of options.descriptorCatalogs ?? []) {
      const home = context.homes.find(candidate => candidate.id === descriptor.home);
      if (
        !home ||
        home.harness !== "codex" ||
        home.role !== "profile" ||
        options.scopes[home.scope]?.config.model !== descriptor.route
      ) {
        return yield* refuse(
          "a descriptor must name a Codex profile home and that scope's declared default route.",
        );
      }
      const state = normalize(context.expand(descriptor.state)).replace(/\/+$/, "");
      const catalog = `${state}/${home.scope}-codex-catalog.json`;
      if (
        !state.startsWith("/") ||
        results.some(prior => prior.home.id === home.id) ||
        outputs.has(catalog)
      ) {
        return yield* refuse(
          "descriptor homes and catalog paths must be unique, with absolute state directories.",
        );
      }
      outputs.add(catalog);
      results.push({
        descriptor,
        home,
        state,
        config: `${home.path}/config.toml`,
        catalog,
        marker: `${state}/${home.scope}-codex-catalog.enabled`,
        cpaRoot: options.cpa ? context.expand(options.cpa.root) : undefined,
      });
    }
    return results;
  });

const catalogSetup = Effect.fn("codex.catalog.select")(function* (
  options: CodexOptions,
  context: ModuleContext,
  target?: string,
) {
  yield* validateCatalogAssignments(options);
  const catalogs = yield* catalogSetups(options, context);
  const match = target
    ? catalogs.find(setup => setup.home.id === target)
    : catalogs.length === 1
      ? catalogs[0]
      : undefined;
  if (!match)
    return yield* refuse(
      catalogs.length
        ? `select a descriptor home with --target (${catalogs.map(setup => setup.home.id).join(", ")}).`
        : "no descriptor catalogs are configured.",
    );
  return match;
});

/** `codex --version` output, or empty when it cannot run. */
export const codexVersion = (binary: string | undefined) =>
  binary === undefined
    ? Effect.succeed("")
    : capture(
        ChildProcess.make(binary, ["--version"], {
          stdin: "ignore",
          stderr: "ignore",
          forceKillAfter: "2 seconds",
        }),
        { limit: 64 * 1024, timeout: "10 seconds" },
      ).pipe(
        Effect.map(result => (result.code === 0 ? result.stdout.trim() : "")),
        Effect.orElseSucceed(() => ""),
      );

const executable = Effect.fn("codex.catalog.executable")(function* (
  setup: CatalogSetup,
  files: Workspace,
  context: ModuleContext,
) {
  if (setup.descriptor.executable) return context.expand(setup.descriptor.executable);
  if (!setup.cpaRoot) return undefined;
  return (yield* readGateway(setup.cpaRoot, files))?.codex;
});

const isFile = (path: string) =>
  readRegularFile(path).pipe(
    Effect.map(state => state.bytes !== null),
    Effect.orElseSucceed(() => false),
  );
const readTextFile = (path: string) =>
  readRegularFile(path).pipe(
    Effect.map(state => (state.bytes === null ? null : Buffer.from(state.bytes).toString("utf8"))),
  );

/** The `model_catalog_json` assignment, only while the verified Codex version is running. */
export const catalogPreference = Effect.fn("codex.catalog.preference")(function* (
  setup: CatalogSetup,
  files: Workspace,
  context: ModuleContext,
) {
  const none: Partial<Record<"model_catalog_json", string>> = {};
  if (!(yield* isFile(setup.marker)) || !(yield* isFile(setup.catalog))) return none;
  const marker = (yield* readTextFile(setup.marker)) ?? "";
  const expected = `codex-cli ${setup.descriptor.codexVersion}`;
  if (
    marker.trim() !== expected ||
    (yield* codexVersion(yield* executable(setup, files, context))) !== expected
  )
    return none;
  return { model_catalog_json: setup.catalog };
});

/** Validate the live inputs the probe depends on; any change between probe and publish aborts. */
const catalogInputs = Effect.fn("codex.catalog.inputs")(function* (
  setup: CatalogSetup,
  options: CodexOptions,
  context: ModuleContext,
) {
  const files = new Workspace();
  const { descriptor, home } = setup;
  const policy = options.scopes[home.scope];
  const text = yield* files.readText(setup.config);
  if (text === null || !policy)
    return yield* refuse("the descriptor home is not provisioned or has no declarations.");
  const config = yield* parseToml(text);
  const provider = setup.cpaRoot ? `cpa-${home.scope}` : undefined;
  if (
    policy.config.model !== descriptor.route ||
    config.model !== descriptor.route ||
    (provider && config.model_provider !== provider)
  ) {
    return yield* refuse(
      "catalog generation requires the declared and active route in the descriptor home.",
    );
  }
  const modelPolicy = policy.models?.[descriptor.route] ?? {};
  const conflicts = CONFLICTS.filter(
    key => key in config && !(key === "model_catalog_json" && config[key] === setup.catalog),
  );
  if (
    conflicts.length ||
    CONFLICTS.some(key => key in policy.config) ||
    modelPolicy.auto_compact_token_limit !== undefined
  ) {
    return yield* refuse(
      "catalog generation does not support active profile, prompt, catalog or compaction overrides.",
    );
  }
  const context_ = modelPolicy.context_window;
  if (context_ === undefined || config.model_context_window !== context_)
    return yield* refuse("the active Codex window must match its declared window.");
  const capabilitiesPath = descriptor.capabilities
    ? context.expand(descriptor.capabilities)
    : setup.cpaRoot
      ? cpaPaths(setup.cpaRoot, home.scope).catalog
      : undefined;
  if (!capabilitiesPath)
    return yield* refuse("descriptorCatalog.capabilities is required without CPA.");
  const capabilities = yield* files.readText(capabilitiesPath);
  const parsed =
    capabilities === null
      ? null
      : ((yield* parseJson(capabilities)) as {
          models?: Array<{ slug?: unknown; max_context_window?: unknown }>;
        });
  const entries = (parsed?.models ?? []).filter(model => model.slug === descriptor.route);
  if (entries.length !== 1) return yield* refuse("expected exactly one matching capability entry.");
  const maximum = entries[0]!.max_context_window;
  if (typeof maximum !== "number" || !Number.isInteger(maximum) || maximum < context_) {
    return yield* refuse(
      "the declared context exceeds the advertised model capacity or capacity is unknown.",
    );
  }
  const binary = yield* executable(setup, files, context);
  const runnable =
    binary !== undefined &&
    binary.startsWith("/") &&
    (yield* Effect.try(() => accessSync(binary, constants.X_OK)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ));
  if (!runnable) return yield* refuse("the configured Codex executable is unavailable.");
  const inputs: ProbeInputs = {
    binary: binary!,
    route: descriptor.route,
    context: context_,
    maximum,
    version: descriptor.codexVersion,
    effort: descriptor.effort ?? "low",
  };
  return inputs;
});

/** Machines' own apply lock plus CPA's refresh lock, in the same order as `machines apply`. */
const locked = <A, E, R>(
  setup: CatalogSetup,
  context: ModuleContext,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* fileLock(`${context.home}/.local/state/machines/apply.lock`, {
        label: "Machines apply",
      });
      if (setup.cpaRoot)
        yield* fileLock(cpaPaths(setup.cpaRoot, setup.home.scope).lock, { label: "CPA refresh" });
      return yield* effect;
    }),
  );

const privateState = Effect.fn("codex.catalog.privateState")(function* (state: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .makeDirectory(state, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(() => refuse("could not create the private state directory.")));
  const info = yield* fs
    .lstat(state)
    .pipe(Effect.mapError(() => refuse("could not inspect the private state directory.")));
  const uid = Option.getOrUndefined(info.uid);
  if (
    info.type !== "Directory" ||
    (uid !== undefined && uid !== process.getuid?.()) ||
    (info.mode & 0o077) !== 0
  ) {
    return yield* refuse(
      "the private state directory must be private and owned by the current user.",
    );
  }
});

const replace = (path: string, contents: string | Uint8Array) =>
  readRegularFile(path).pipe(
    Effect.flatMap(current =>
      writeFileAtomic(
        path,
        typeof contents === "string" ? new TextEncoder().encode(contents) : contents,
        { expected: current.bytes, mode: current.mode },
      ),
    ),
  );

export const generateCatalog = Effect.fn("codex.catalog.generate")(function* (
  options: CodexOptions,
  context: ModuleContext,
  enable: boolean,
  target?: string,
) {
  const setup = yield* catalogSetup(options, context, target);
  const inputs = yield* locked(setup, context, catalogInputs(setup, options, context));
  const result = yield* verifiedCatalog(inputs);
  yield* locked(
    setup,
    context,
    Effect.gen(function* () {
      const again = yield* catalogInputs(setup, options, context);
      if (JSON.stringify(again) !== JSON.stringify(inputs))
        return yield* refuse("catalog inputs changed during validation; retry.");
      const version = `codex-cli ${inputs.version}`;
      if ((yield* codexVersion(inputs.binary)) !== version)
        return yield* refuse("Codex changed during validation; retry.");
      yield* privateState(setup.state);
      yield* replace(setup.catalog, result.raw);
      if (enable) {
        yield* replace(setup.marker, `${version}\n`);
        const before = yield* readTextFile(setup.config);
        const after = yield* editToml(before ?? "", [
          { op: "set", path: ["model_catalog_json"], value: setup.catalog },
        ]);
        if (after !== before) yield* replace(setup.config, after);
      }
    }),
  );
  const format = (value: number) => value.toLocaleString("en-US");
  yield* Console.log(
    `Isolated Codex usable context: ${format(result.fallbackUsable)} -> ${format(result.usable)}; request fields match.`,
  );
  if (enable)
    return yield* Console.log(
      `Catalog enabled for ${setup.home.id}; start a new session to use it.`,
    );
  yield* Console.log(
    `Catalog generated but not enabled. For one invocation:\ncodex -c ${shellQuote(`model_catalog_json=${JSON.stringify(setup.catalog)}`)}`,
  );
});

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Remove the enable marker and only this generator's assignment. */
export const disableCatalog = Effect.fn("codex.catalog.disable")(function* (
  options: CodexOptions,
  context: ModuleContext,
  target?: string,
) {
  const setup = yield* catalogSetup(options, context, target);
  const fs = yield* FileSystem.FileSystem;
  const changed = yield* locked(
    setup,
    context,
    Effect.gen(function* () {
      const text = yield* readTextFile(setup.config);
      const config = text === null ? {} : yield* parseToml(text);
      const owned = config.model_catalog_json === setup.catalog;
      if (!owned && "model_catalog_json" in config)
        return yield* refuse(
          "the profile uses a catalog this module does not own; leaving it unchanged.",
        );
      const enabled = yield* isFile(setup.marker);
      yield* fs.remove(setup.marker).pipe(Effect.ignore);
      if (owned)
        yield* replace(
          setup.config,
          yield* editToml(text!, [{ op: "delete", path: ["model_catalog_json"] }]),
        );
      return owned || enabled;
    }),
  );
  yield* Console.log(
    changed ? `Catalog disabled for ${setup.home.id}.` : "Catalog was not enabled.",
  );
});

/** Report the enable intent, its version guard and whether the profile carries it; true when attention is needed. */
export const catalogStatus = Effect.fn("codex.catalog.status")(function* (
  options: CodexOptions,
  context: ModuleContext,
  target?: string,
) {
  const setup = yield* catalogSetup(options, context, target);
  const text = yield* readTextFile(setup.config);
  if (text === null) return false;
  const files = new Workspace();
  const current = (yield* parseToml(text)).model_catalog_json;
  const wanted = (yield* catalogPreference(setup, files, context)).model_catalog_json;
  const label = `Codex ${setup.home.id} descriptor catalog`;
  if (!(yield* isFile(setup.marker))) {
    if (current === setup.catalog) {
      yield* Console.log(
        `${label}: assigned without an enable record; run catalog-enable or catalog-disable`,
      );
      return true;
    }
    yield* Console.log(`${label}: not enabled`);
    return false;
  }
  const verified = ((yield* readTextFile(setup.marker)) ?? "").trim();
  if (wanted === undefined) {
    const running = yield* codexVersion(yield* executable(setup, files, context));
    yield* Console.log(
      `${label}: verified for ${verified || "unknown"}, running ${running || "unknown"}; withheld. ` +
        `Review the probe (VERSION ${setup.descriptor.codexVersion}), then run catalog-enable or catalog-disable`,
    );
    return true;
  }
  if (current !== wanted) {
    yield* Console.log(`${label}: enabled but not projected; run machines apply`);
    return true;
  }
  yield* Console.log(`${label}: enabled and verified for ${verified}`);
  return false;
});
