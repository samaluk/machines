import { existsSync } from "node:fs";
import {
  defineModule,
  editJson,
  findScopedHome,
  HarnessHomeDeclaration,
  Refusal,
  type PlanContext,
} from "@machines/core";
import { Effect, Schema } from "effect";

const MODULE = "claude";
const Defaults = Schema.Struct({
  model: Schema.String,
  effort: Schema.Literals(["low", "medium", "high", "xhigh", "max"]),
  auto_compact: Schema.Boolean,
});

export const ClaudeOptions = Schema.Struct({
  /** Exact IDs of the scoped Claude homes to manage. */
  homes: Schema.NonEmptyArray(Schema.String),
  /** Defaults keyed by the account scope declared on each home. */
  scopes: Schema.Record(HarnessHomeDeclaration.fields.scope, Defaults),
  /** Hold the CPA refresh lock when applying to provisioned CPA profiles. */
  cpa: Schema.optionalKey(Schema.Struct({ root: Schema.String })),
});
type ClaudeOptions = typeof ClaudeOptions.Type;

const refuse = (message: string) => new Refusal({ message: `${MODULE}: ${message}` });

const plan = Effect.fn("claude.plan")(function* (
  options: ClaudeOptions,
  { files, homes }: PlanContext,
) {
  for (const [scope, defaults] of Object.entries(options.scopes)) {
    const [namespace, ...route] = defaults.model.split("/");
    if (
      namespace !== scope ||
      !route.length ||
      route.some(
        segment => !segment || segment === "." || segment === ".." || /[\s\\]/.test(segment),
      )
    ) {
      return yield* refuse(`the ${scope} model must be a route in the ${scope}/ account scope.`);
    }
  }

  for (const id of new Set(options.homes)) {
    if (id.includes("*")) return yield* refuse("select Claude profiles by exact home ID.");
    const home = yield* findScopedHome(homes, id, MODULE);
    if (!Object.hasOwn(options.scopes, home.scope)) {
      return yield* refuse(`no defaults are declared for ${id} (scope ${home.scope}).`);
    }
    const defaults = options.scopes[home.scope]!;

    const file = `${home.path}/settings.json`;
    const text = yield* files.readText(file);
    if (text === null) {
      files.note(MODULE, id, "deferred", "settings.json is not provisioned");
      continue;
    }

    const values = {
      model: defaults.model,
      effortLevel: defaults.effort,
      autoCompactEnabled: defaults.auto_compact,
    };
    const keys = Object.keys(values).join(", ");
    const after = yield* editJson(
      text,
      Object.entries(values).map(([key, value]) => ({ op: "set", path: [key], value })),
    ).pipe(Effect.mapError(error => refuse(`${file}: ${error.message}`)));
    if (after === text) files.note(MODULE, id, "aligned", keys);
    else yield* files.propose(MODULE, file, after, keys);
  }
});

export const claude = defineModule({
  name: MODULE,
  options: ClaudeOptions,
  plan,
  locks: (options, { expand }) => {
    if (!options.cpa) return [];
    const root = expand(options.cpa.root).replace(/\/+$/, "");
    return existsSync(`${root}/gateway.json`)
      ? [{ path: `${root}/sync-state/lock`, label: "CPA refresh" }]
      : [];
  },
});
