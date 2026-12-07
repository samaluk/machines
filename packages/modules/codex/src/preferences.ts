import {
  editJson,
  parseJson,
  type JsonOperation,
  type TomlOperation,
  type TomlScalar,
  type Workspace,
} from "@machines/core";
import { Effect, Schema } from "effect";
import { refuse, type ScopeDeclaration } from "./options.js";

/** Root keys plus an `agents` table, in declaration order. */
export type Preferences = {
  readonly [key: string]: TomlScalar | { readonly [key: string]: TomlScalar };
};

const DEFAULT_KEYS = new Set([
  "model",
  "model_reasoning_effort",
  "model_auto_compact_token_limit",
  "model_auto_compact_token_limit_scope",
]);

/** A profile home's preferences: the declaration plus the default model's native context window. */
export const configPreferences = (
  policy: ScopeDeclaration,
  gatewayCatalog: boolean,
): Record<string, Preferences[string]> => {
  const wanted: Record<string, Preferences[string]> = { ...structuredClone(policy.config) };
  const context =
    policy.config.model === undefined
      ? undefined
      : policy.models?.[policy.config.model]?.context_window;
  if (!gatewayCatalog && context !== undefined) wanted.model_context_window = context;
  return wanted;
};

/**
 * The vendor-default home mirrors the selected scope's model, effort, compaction
 * and subagent defaults, but keeps its own search setting.
 */
export const defaultPreferences = (policy: ScopeDeclaration): Preferences => {
  const wanted: Record<string, Preferences[string]> = {};
  for (const [key, value] of Object.entries(policy.config))
    if (DEFAULT_KEYS.has(key)) wanted[key] = value as TomlScalar;
  if (policy.config.agents && Object.keys(policy.config.agents).length)
    wanted.agents = { ...policy.config.agents };
  const context =
    policy.config.model === undefined
      ? undefined
      : policy.models?.[policy.config.model]?.context_window;
  if (context !== undefined) wanted.model_context_window = context;
  return wanted;
};

/** Dotted names of wanted values that differ from the parsed config. */
export const differences = (current: unknown, wanted: Preferences, prefix = ""): string[] =>
  Object.entries(wanted).flatMap(([key, value]) => {
    const existing =
      typeof current === "object" && current !== null
        ? (current as Record<string, unknown>)[key]
        : undefined;
    if (typeof value === "object")
      return differences(existing ?? {}, value as Preferences, `${prefix}${key}.`);
    return existing === value ? [] : [`${prefix}${key}`];
  });

/** Root assignments first, then the `agents` table, like the projection this replaces. */
export const operations = (wanted: Preferences): TomlOperation[] => [
  ...Object.entries(wanted).flatMap(([key, value]) =>
    typeof value === "object" ? [] : [{ op: "set", path: [key], value } as const],
  ),
  ...Object.entries(wanted).flatMap(([key, value]) =>
    typeof value !== "object"
      ? []
      : Object.entries(value).map(
          ([inner, item]) => ({ op: "set", path: [key, inner], value: item }) as const,
        ),
  ),
];

const CatalogModel = Schema.Struct({
  slug: Schema.String,
  context_window: Schema.optionalKey(Schema.Unknown),
  max_context_window: Schema.optionalKey(Schema.Unknown),
});
export const Catalog = Schema.Struct({ models: Schema.Array(CatalogModel) });

/** Patch per-route context/compaction metadata in a capability catalog, refusing windows above capacity. */
export const patchCatalog = Effect.fn("codex.patchCatalog")(function* (
  text: string,
  policy: ScopeDeclaration["models"],
) {
  const catalog = yield* parseJson(text).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Catalog)),
    Effect.mapError(() => refuse("a capability catalog is not a { models: [...] } document.")),
  );
  const edits: JsonOperation[] = [];
  for (const [route, fields] of Object.entries(policy ?? {})) {
    const indices = catalog.models.flatMap((model, index) => (model.slug === route ? [index] : []));
    if (indices.length === 0) continue; // A temporarily unavailable or retired route is not recreated.
    if (indices.length > 1)
      return yield* refuse(`the capability catalog lists ${route} more than once.`);
    const model = catalog.models[indices[0]!]!;
    const maximum = model.max_context_window || model.context_window;
    if (
      fields.context_window !== undefined &&
      (!Number.isInteger(maximum) || fields.context_window > (maximum as number))
    ) {
      return yield* refuse(
        `the declared context for ${route} exceeds the advertised model capacity.`,
      );
    }
    for (const [field, value] of Object.entries(fields))
      edits.push({ op: "set", path: ["models", indices[0]!, field], value });
  }
  return {
    text: yield* editJson(text, edits),
    slugs: new Set(catalog.models.map(model => model.slug)),
  };
});

const Gateway = Schema.Struct({
  proxy_only: Schema.optionalKey(Schema.Unknown),
  manage_default_homes: Schema.optionalKey(Schema.Unknown),
  default_proxy_scope: Schema.optionalKey(Schema.Unknown),
  binaries: Schema.optionalKey(Schema.Struct({ codex: Schema.optionalKey(Schema.Unknown) })),
});
export interface Gateway {
  readonly manageDefaultHomes: boolean;
  readonly defaultScope: string;
  readonly codex: string | undefined;
}

/** CLIProxyAPI's client settings; null when this host has no CPA profiles. Values are never printed. */
export const readGateway = Effect.fn("codex.readGateway")(function* (
  root: string,
  files: Workspace,
) {
  const text = yield* files.readText(`${root}/gateway.json`);
  if (text === null) return null;
  const value = yield* parseJson(text).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Gateway)),
    Effect.mapError(() => refuse("CPA gateway.json is not a settings object.")),
  );
  const gateway: Gateway = {
    manageDefaultHomes: Boolean(value.proxy_only) && Boolean(value.manage_default_homes),
    defaultScope:
      typeof value.default_proxy_scope === "string" ? value.default_proxy_scope : "personal",
    codex: typeof value.binaries?.codex === "string" ? value.binaries.codex : undefined,
  };
  return gateway;
});

export const cpaPaths = (root: string, scope: string) => ({
  config: `${root}/${scope}/codex/config.toml`,
  catalog: `${root}/${scope}/catalogs/codex-catalog.json`,
  lock: `${root}/sync-state/lock`,
});
