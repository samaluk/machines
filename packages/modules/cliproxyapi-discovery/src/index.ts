import {
  capture,
  defineModule,
  editJson,
  fileLock,
  findScopedHome,
  parseJson,
  Refusal,
  Workspace,
  type HarnessHome,
  type ModuleContext,
  type PlanContext,
} from "@machines/core";
import { Console, Effect, Schema } from "effect";
import { ChildProcess } from "effect/process";

const name = "cliproxyapi-discovery";
const pinPattern = /^(@[a-z0-9-]+\/[a-z0-9-]+|[a-z0-9-]+)@\d+\.\d+\.\d+$/;
const pin = Schema.String.check(Schema.isPattern(pinPattern));
const Target = {
  home: Schema.String,
  package: pin,
  providerId: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
};
const DiscoveryTarget = Schema.Struct({
  ...Target,
  /** The legacy catalog writer must already be disabled for this provider. */
  retireStaticModels: Schema.optionalKey(Schema.Boolean),
});
const Pi = Schema.Struct({
  ...DiscoveryTarget.fields,
  command: Schema.NonEmptyArray(Schema.String),
});
const Options = Schema.Struct({
  opencode: Schema.optionalKey(Schema.Array(DiscoveryTarget)),
  pi: Schema.optionalKey(Schema.Array(Pi)),
  refreshLock: Schema.optionalKey(Schema.String),
});
type Options = typeof Options.Type;
type Pi = typeof Pi.Type;

const refuse = (message: string) => new Refusal({ message: `${name}: ${message}` });
const packageName = (entry: string) => entry.replace(/@[^@/]+$/, "");
const record = (input: unknown): input is Record<string, unknown> =>
  typeof input === "object" && input !== null && !Array.isArray(input);
const entryName = (input: unknown, field: string) =>
  typeof input === "string" ? input : record(input) ? input[field] : undefined;

const matchedEntries = (entries: readonly unknown[], wanted: string, field: string, prefix = "") =>
  entries.flatMap((entry, index) => {
    const spec = entryName(entry, field);
    return typeof spec === "string" &&
      spec.startsWith(prefix) &&
      packageName(spec) === packageName(wanted)
      ? [index]
      : [];
  });

const projectOpenCode = Effect.fn("discovery.opencode")(function* (
  target: NonNullable<Options["opencode"]>[number],
  { files, homes }: PlanContext,
) {
  const home = yield* findScopedHome(homes, target.home, "opencode");
  const path = `${home.path}/opencode.json`;
  const raw = yield* files.readText(path);
  if (raw === null) {
    files.note(name, target.home, "deferred", "opencode.json is not provisioned");
    return;
  }
  const document = yield* parseJson(raw);
  if (!record(document) || (document.plugins !== undefined && !Array.isArray(document.plugins))) {
    return yield* refuse(`${target.home} has an invalid plugins array.`);
  }
  const plugins: unknown[] = document.plugins ?? [];
  const matches = matchedEntries(plugins, target.package, "package");
  if (
    matches.length > 1 ||
    (Array.isArray(document.plugin) &&
      matchedEntries(document.plugin, target.package, "package").length)
  ) {
    return yield* refuse(`${target.home} has duplicate or legacy entries for the managed package.`);
  }
  const desired = { package: target.package, options: { providerId: target.providerId } };
  const index = matches[0];
  const changes =
    index === undefined
      ? ([{ op: "set", path: ["plugins"], value: [...plugins, desired] }] as const)
      : ([{ op: "set", path: ["plugins", index], value: desired }] as const);
  const after = yield* editJson(raw, [
    ...changes,
    ...(target.retireStaticModels
      ? [{ op: "delete", path: ["provider", target.providerId] } as const]
      : []),
  ]);
  yield* files.propose(
    name,
    path,
    after,
    target.retireStaticModels
      ? "pinned plugins entry and legacy provider block"
      : "plugins entry for the pinned discovery package",
  );
});

const piPackage = Effect.fn("discovery.piPackage")(function* (
  target: Pi,
  home: HarnessHome,
  files: Workspace,
) {
  const raw = yield* files.readText(`${home.path}/settings.json`);
  if (raw === null) return { provisioned: false, installed: false };
  const document = yield* parseJson(raw);
  if (!record(document) || (document.packages !== undefined && !Array.isArray(document.packages))) {
    return yield* refuse(`${target.home} has an invalid packages array.`);
  }
  const wanted = `npm:${target.package}`;
  const entries: unknown[] = document.packages ?? [];
  const matches = matchedEntries(entries, wanted, "source", "npm:");
  if (matches.length > 1 || (matches[0] !== undefined && entries[matches[0]] !== wanted)) {
    return yield* refuse(
      `${target.home} has a conflicting Pi package pin. Inspect it with the scoped Pi package manager.`,
    );
  }
  return { provisioned: true, installed: matches.length === 1 };
});

const projectPi = Effect.fn("discovery.pi")(function* (target: Pi, { files, homes }: PlanContext) {
  const home = yield* findScopedHome(homes, target.home, "pi");
  const { installed } = yield* piPackage(target, home, files);
  if (!installed) {
    files.note(name, target.home, "deferred", "run pi-install first");
    return;
  }
  const path = `${home.path}/cliproxyapi-discovery.json`;
  const raw = (yield* files.readText(path)) ?? "{}\n";
  const document = yield* parseJson(raw);
  if (
    !record(document) ||
    Object.hasOwn(document, "apiKey") ||
    Object.hasOwn(document, "baseUrl")
  ) {
    return yield* refuse(
      `${target.home} must get the gateway URL and key from its launcher environment.`,
    );
  }
  yield* files.propose(
    name,
    path,
    yield* editJson(raw, [
      { op: "set", path: ["providerId"], value: target.providerId },
      { op: "set", path: ["api"], value: "openai-responses" },
    ]),
    "Pi discovery providerId and api",
  );

  if (!target.retireStaticModels) return;
  const modelPath = `${home.path}/models.json`;
  const models = yield* files.readText(modelPath);
  if (models === null) return;
  const modelDocument = yield* parseJson(models);
  if (
    !record(modelDocument) ||
    (modelDocument.providers !== undefined && !record(modelDocument.providers))
  ) {
    return yield* refuse(`${target.home} has an invalid models.json providers object.`);
  }
  const provider = modelDocument.providers?.[target.providerId];
  if (provider === undefined) return;
  if (
    !record(provider) ||
    (provider.modelOverrides !== undefined && !record(provider.modelOverrides))
  ) {
    return yield* refuse(`${target.home} has an invalid static Pi provider or overrides.`);
  }

  const providerPath = ["providers", target.providerId] as const;
  const legacyKeys = ["models", "name", "api", "apiKey", "baseUrl"];
  const remaining = Object.keys(provider).filter(key => !legacyKeys.includes(key));
  const hasOnlyEmptyOverrides =
    remaining.length === 1 &&
    remaining[0] === "modelOverrides" &&
    Object.keys(provider.modelOverrides ?? {}).length === 0;
  const deletePaths =
    remaining.length === 0 || hasOnlyEmptyOverrides
      ? [providerPath]
      : legacyKeys.map(key => [...providerPath, key]);
  yield* files.propose(
    name,
    modelPath,
    yield* editJson(
      models,
      deletePaths.map(path => ({ op: "delete", path })),
    ),
    "legacy Pi static models and transport keys",
  );
});

const piInstall = Effect.fn("discovery.piInstall")(function* (
  options: Options,
  context: ModuleContext,
  id?: string,
) {
  const target = options.pi?.find(entry => entry.home === id);
  if (!target) return yield* refuse("select a declared scoped Pi home with --target.");
  const home = yield* findScopedHome(context.homes, target.home, "pi");
  const [binary, ...prefix] = target.command.map(context.expand);
  if (!binary?.startsWith("/"))
    return yield* refuse("the Pi launcher must be an absolute executable path.");
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* fileLock(`${context.home}/.local/state/machines/apply.lock`, {
        label: "Machines apply",
      });
      if (options.refreshLock)
        yield* fileLock(context.expand(options.refreshLock), { label: "Catalog refresh" });
      if (!(yield* piPackage(target, home, new Workspace())).provisioned)
        return yield* refuse(`${id} is not provisioned.`);
      const result = yield* capture(
        ChildProcess.make(binary, [...prefix, "install", `npm:${target.package}`], {
          cwd: context.home,
          stdin: "ignore",
          stderr: "ignore",
          forceKillAfter: "2 seconds",
          env: { PI_CODING_AGENT_DIR: home.path, CI: "1" },
          extendEnv: true,
        }),
        { timeout: "90 seconds" },
      ).pipe(Effect.mapError(() => refuse("the scoped Pi package manager could not complete.")));
      if (result.code !== 0 || !(yield* piPackage(target, home, new Workspace())).installed) {
        return yield* refuse(
          `${id} did not report the requested Pi package pin after installation.`,
        );
      }
    }),
  );
  yield* Console.log(`${id}: Pi discovery package installed.`);
});

export const cliproxyapiDiscovery = defineModule({
  name,
  options: Options,
  locks: ({ refreshLock }, { expand }) =>
    refreshLock ? [{ path: expand(refreshLock), label: "Catalog refresh" }] : [],
  plan: (options, context) =>
    Effect.gen(function* () {
      for (const target of options.opencode ?? []) yield* projectOpenCode(target, context);
      for (const target of options.pi ?? []) yield* projectPi(target, context);
    }),
  operations: {
    "pi-install": {
      description: "Install the pinned package using the scoped Pi launcher",
      mutates: true,
      targeted: true,
      run: piInstall,
    },
  },
});
