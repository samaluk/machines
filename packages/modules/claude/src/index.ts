import { existsSync } from "node:fs";
import { defineModule, editJson, Refusal, type PlanContext } from "@machines/core";
import { Effect, Schema } from "effect";

const MODULE = "claude";
const scopes = ["personal", "work"] as const;
const Defaults = Schema.Struct({
  model: Schema.String,
  effort: Schema.Literals(["low", "medium", "high", "xhigh", "max"]),
  auto_compact: Schema.Boolean,
});

export const ClaudeOptions = Schema.Struct({
  /** Exact IDs of the scoped Claude homes to manage. */
  homes: Schema.NonEmptyArray(Schema.String),
  scopes: Schema.Struct({
    personal: Schema.optionalKey(Defaults),
    work: Schema.optionalKey(Defaults),
  }),
  /** Hold the CPA refresh lock when applying to provisioned CPA profiles. */
  cpa: Schema.optionalKey(Schema.Struct({ root: Schema.String })),
});
type ClaudeOptions = typeof ClaudeOptions.Type;

const refuse = (message: string) => new Refusal({ message: `${MODULE}: ${message}` });

const plan = Effect.fn("claude.plan")(function* (
  options: ClaudeOptions,
  { files, homes }: PlanContext,
) {
  for (const scope of scopes) {
    const defaults = options.scopes[scope];
    if (!defaults) continue;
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
    const scope = scopes.find(scope => id === `${scope}/claude`);
    if (!scope) return yield* refuse("select personal/claude or work/claude by exact home ID.");
    const home = homes.find(home => home.id === id);
    if (!home || home.harness !== MODULE || home.scope !== scope || home.role !== "profile") {
      return yield* refuse(`${id} must be declared as a scoped Claude profile.`);
    }
    const defaults = options.scopes[scope];
    if (!defaults) return yield* refuse(`no defaults are declared for ${id}.`);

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
