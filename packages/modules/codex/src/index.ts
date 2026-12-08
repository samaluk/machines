import { existsSync } from "node:fs";
import {
  defineModule,
  editToml,
  NativeFailure,
  parseToml,
  selectHomes,
  unmatchedSelectors,
  type HarnessHome,
  type PlanContext,
} from "@machines/core";
import { Effect } from "effect";
import {
  catalogPreference,
  catalogSetups,
  catalogStatus,
  disableCatalog,
  generateCatalog,
} from "./catalog.js";
import {
  gatewayCatalogHomes,
  gatewayCatalogStatus,
  projectGatewayCatalog,
} from "./gateway-catalog.js";
import { CodexOptions, MODULE, refuse, validate } from "./options.js";
import {
  configPreferences,
  cpaPaths,
  defaultPreferences,
  differences,
  operations,
  patchCatalog,
  readGateway,
  type Gateway,
  type Preferences,
} from "./preferences.js";

export { searchEquivalent, pythonJson } from "./probe.js";
export { CodexOptions } from "./options.js";

const projectConfig = Effect.fn("codex.projectConfig")(function* (
  context: PlanContext,
  home: HarnessHome,
  wanted: Preferences,
  label: string,
  catalog?: string,
) {
  const file = `${home.path}/config.toml`;
  const text = yield* context.files.readText(file);
  if (text === null)
    return context.files.note(MODULE, home.id, "deferred", "config.toml is not provisioned");
  const current = yield* parseToml(text);
  const changed = differences(current, wanted);
  const edits = operations(wanted);
  if (catalog && !wanted.model_catalog_json && current.model_catalog_json === catalog) {
    edits.push({ op: "delete", path: ["model_catalog_json"] });
    changed.push("model_catalog_json (not verified for the active version)");
  }
  if (
    wanted.model_catalog_json &&
    current.model_catalog_json !== undefined &&
    current.model_catalog_json !== catalog
  ) {
    return yield* refuse(`${home.id} uses a descriptor catalog this module does not own.`);
  }
  if (!changed.length) return context.files.note(MODULE, home.id, "aligned", label);
  yield* context.files.propose(
    MODULE,
    file,
    yield* editToml(text, edits),
    `${label}: ${changed.join(", ")}`,
  );
});

const resolveFeatures = Effect.fn("codex.resolveFeatures")(function* (
  options: CodexOptions,
  homes: ReadonlyArray<HarnessHome>,
) {
  const byHome = new Map<HarnessHome, Map<string, boolean>>();
  for (const { homes: selectors, flags } of options.features ?? []) {
    for (const home of selectHomes(homes, selectors, ["codex"])) {
      const desired = byHome.get(home) ?? new Map<string, boolean>();
      for (const [flag, value] of Object.entries(flags)) {
        if (desired.has(flag) && desired.get(flag) !== value) {
          return yield* refuse(`${home.id}: conflicting declarations for features.${flag}.`);
        }
        desired.set(flag, value);
      }
      byHome.set(home, desired);
    }
  }
  return byHome;
});

const plan = Effect.fn("codex.plan")(function* (options: CodexOptions, context: PlanContext) {
  yield* validate(options);
  const { files, homes, expand } = context;
  for (const selectors of [options.homes, ...(options.features ?? []).map(set => set.homes)]) {
    const unmatched = unmatchedSelectors(homes, selectors);
    if (unmatched.length) return yield* refuse(`no declared home matches ${unmatched.join(", ")}.`);
  }
  const features = yield* resolveFeatures(options, homes);
  const gatewayHomes = yield* gatewayCatalogHomes(options, context);
  const gatewayIds = new Set(gatewayHomes.map(home => home.id));
  const root = options.cpa ? expand(options.cpa.root).replace(/\/+$/, "") : undefined;
  const gateway: Gateway | null = root ? yield* readGateway(root, files) : null;
  const managed = !root || gateway !== null;
  if (!managed) files.note(MODULE, "cpa", "deferred", "no CPA profiles on this host");

  // Capability catalogs: per-route context metadata for each provisioned CPA scope.
  const scopes = new Map(Object.entries(options.scopes));
  const advertised = new Map<string, ReadonlySet<string>>();
  if (root && gateway) {
    for (const [scope, policy] of scopes) {
      const paths = cpaPaths(root, scope);
      const catalog = yield* files.readText(paths.catalog);
      if (catalog === null || (yield* files.read(paths.config)) === null) continue;
      const patched = yield* patchCatalog(catalog, policy.models);
      advertised.set(scope, patched.slugs);
      if (patched.text !== catalog)
        yield* files.propose(MODULE, paths.catalog, patched.text, `${scope} model policy`);
    }
  }

  // Preferences for profile homes and the vendor-default home.
  const descriptors = new Map(
    (yield* catalogSetups(options, context)).map(setup => [setup.home.id, setup]),
  );
  if (managed) {
    for (const home of selectHomes(homes, options.homes, ["codex"])) {
      if (home.role === "profile") {
        const policy = scopes.get(home.scope);
        if (!policy) {
          files.note(MODULE, home.id, "skipped", `no declarations for scope ${home.scope}`);
          continue;
        }
        const descriptor = descriptors.get(home.id);
        const assignment = descriptor ? yield* catalogPreference(descriptor, files, context) : {};
        const wanted: Preferences = {
          ...configPreferences(policy, gatewayIds.has(home.id)),
          ...(assignment.model_catalog_json
            ? { model_catalog_json: assignment.model_catalog_json }
            : {}),
        };
        const slugs = advertised.get(home.scope);
        const selected = [policy.config.model, policy.config.agents?.default_subagent_model];
        if (slugs && selected.some(model => model !== undefined && !slugs.has(model))) {
          return yield* refuse(`${home.scope}: a declared model is absent from its CPA catalog.`);
        }
        yield* projectConfig(context, home, wanted, "preferences", descriptor?.catalog);
      } else {
        // Honor CPA ownership and its declared scope before using the home's configured scope.
        if (gateway && !gateway.manageDefaultHomes) {
          files.note(MODULE, home.id, "skipped", "CPA does not manage default homes");
          continue;
        }
        const scope = gateway?.defaultScope ?? home.scope;
        const policy = scopes.get(scope);
        if (!policy) {
          if (gateway) return yield* refuse("the CPA default account scope has no declarations.");
          files.note(MODULE, home.id, "skipped", `no declarations for scope ${scope}`);
          continue;
        }
        yield* projectConfig(
          context,
          home,
          defaultPreferences(policy),
          `default preferences (${scope})`,
        );
      }
    }
  }

  for (const home of gatewayHomes) yield* projectGatewayCatalog(home, files);

  for (const [home, flags] of features) {
    const file = `${home.path}/config.toml`;
    const text = yield* files.readText(file);
    if (text === null) {
      files.note(MODULE, home.id, "deferred", "config.toml is not provisioned");
      continue;
    }
    const edits = Array.from(flags, ([flag, value]) => ({
      op: "set" as const,
      path: ["features", flag],
      value,
    }));
    const after = yield* editToml(text, edits);
    yield* files.propose(MODULE, file, after, `features: ${[...flags.keys()].join(", ")}`);
  }
});

/**
 * Codex: per-scope preferences (model, efforts, search, subagent defaults and the
 * declared native context window), vendor-default home mirroring, boolean feature
 * flags per home, CPA capability-catalog patches, and the opt-in probe-verified
 * descriptor catalog.
 */
export const codex = defineModule({
  name: MODULE,
  options: CodexOptions,
  plan,
  status: gatewayCatalogStatus,
  locks: (options, { expand }) => {
    if (!options.cpa) return [];
    const root = expand(options.cpa.root).replace(/\/+$/, "");
    // Never create lock directories for CPA profiles this host does not have.
    return existsSync(`${root}/gateway.json`)
      ? [{ path: cpaPaths(root, "").lock, label: "CPA refresh" }]
      : [];
  },
  operations: {
    "catalog-status": {
      description: "Report the descriptor catalog's enable record, version guard and projection",
      mutates: false,
      targeted: true,
      run: (options, context, target) =>
        catalogStatus(options, context, target).pipe(
          Effect.flatMap(attention =>
            attention ? Effect.fail(new NativeFailure({ code: 1 })) : Effect.void,
          ),
        ),
    },
    "catalog-generate": {
      description:
        "Generate and verify the descriptor catalog in private state without enabling it",
      mutates: true,
      targeted: true,
      run: (options, context, target) => generateCatalog(options, context, false, target),
    },
    "catalog-enable": {
      description:
        "Generate, verify and enable the descriptor catalog for the verified Codex version",
      mutates: true,
      targeted: true,
      run: (options, context, target) => generateCatalog(options, context, true, target),
    },
    "catalog-disable": {
      description: "Remove the enable record and only this module's model_catalog_json assignment",
      mutates: true,
      targeted: true,
      run: disableCatalog,
    },
  },
});
