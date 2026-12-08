import { HarnessHomeDeclaration, Refusal } from "@machines/core";
import { Effect, Schema } from "effect";

export const MODULE = "codex";
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
const Effort = Schema.Literals(EFFORTS);
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const FeatureName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/));

const Descriptor = Schema.Struct({
  home: Schema.String,
  route: Schema.String,
  codexVersion: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
  state: Schema.String,
  executable: Schema.optionalKey(Schema.String),
  capabilities: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Effort),
});

/** Portable Codex settings for one account scope. Routing, credentials and agent capacity stay with their owners. */
const ScopeDeclaration = Schema.Struct({
  config: Schema.Struct({
    /** Default model route; must start with `<scope>/`. */
    model: Schema.optionalKey(Schema.String),
    model_reasoning_effort: Schema.optionalKey(Effort),
    web_search: Schema.optionalKey(Schema.Literals(["disabled", "cached", "live"])),
    model_auto_compact_token_limit: Schema.optionalKey(PositiveInt),
    model_auto_compact_token_limit_scope: Schema.optionalKey(
      Schema.Literals(["total", "body_after_prefix"]),
    ),
    agents: Schema.optionalKey(
      Schema.Struct({
        default_subagent_model: Schema.optionalKey(Schema.String),
        default_subagent_reasoning_effort: Schema.optionalKey(Effort),
      }),
    ),
  }),
  /**
   * Per-route metadata. The default model's `context_window` becomes the native
   * `model_context_window` unless using a gateway catalog; with CPA, the scope's
   * capability catalog is patched too.
   */
  models: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        context_window: Schema.optionalKey(PositiveInt),
        auto_compact_token_limit: Schema.optionalKey(PositiveInt),
      }),
    ),
  ),
});
export type ScopeDeclaration = typeof ScopeDeclaration.Type;

export const CodexOptions = Schema.Struct({
  /** Declarations keyed by the account scope on each home. */
  scopes: Schema.Record(HarnessHomeDeclaration.fields.scope, ScopeDeclaration),
  /** Codex home selectors for preferences; defaults to every declared Codex home. */
  homes: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Boolean `[features]` flags, each set applied to its selected homes (default: all Codex homes). */
  features: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        flags: Schema.Record(FeatureName, Schema.Boolean),
        homes: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
  /**
   * CLIProxyAPI client profiles root (`<root>/gateway.json`, `<root>/<scope>/...`).
   * Enables its lock, capability-catalog patches, and default-home ownership checks.
   * An explicit gateway scope takes precedence over the default home's declared scope.
   */
  cpa: Schema.optionalKey(Schema.Struct({ root: Schema.String })),
  /** Opt-in descriptor catalogs, each scoped to one route and profile home. */
  descriptorCatalogs: Schema.optionalKey(Schema.NonEmptyArray(Descriptor)),
  /** Exact Codex profile home IDs that use their active provider's `/models` catalog. */
  gatewayCatalogs: Schema.optionalKey(
    Schema.Struct({ homes: Schema.NonEmptyArray(Schema.String) }),
  ),
});
export type CodexOptions = typeof CodexOptions.Type;
export type Descriptor = typeof Descriptor.Type;

export const refuse = (message: string) => new Refusal({ message: `${MODULE}: ${message}` });

export const validateCatalogAssignments = (options: CodexOptions) => {
  const conflict = options.descriptorCatalogs?.find(({ home }) =>
    options.gatewayCatalogs?.homes.includes(home),
  );
  return conflict
    ? Effect.fail(
        refuse(
          `${conflict.home}: gatewayCatalogs and descriptorCatalogs cannot manage the same home.`,
        ),
      )
    : Effect.void;
};

/** Cross-field rules: every route a scope declares belongs to that scope. */
export const validate = (options: CodexOptions) =>
  Effect.gen(function* () {
    for (const [scope, declaration] of Object.entries(options.scopes)) {
      const own = (route: string | undefined) =>
        route === undefined || route.startsWith(`${scope}/`);
      if (!own(declaration.config.model))
        return yield* refuse(`the ${scope} default model belongs to a different account scope.`);
      if (!own(declaration.config.agents?.default_subagent_model))
        return yield* refuse(`the ${scope} subagent model belongs to a different account scope.`);
      if (Object.keys(declaration.models ?? {}).some(route => !own(route)))
        return yield* refuse(`a ${scope} model policy belongs to a different account scope.`);
    }
  });
