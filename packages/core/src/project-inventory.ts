import { homedir, hostname } from "node:os";
import { Console, Context, Effect, FileSystem, Layer, Option, Path } from "effect";
import { Command, Flag } from "effect/cli";
import type { ChildProcessSpawner } from "effect/process";
import { openCheckout, type Checkout } from "./checkout.js";
import { NativeFailure, Refusal, type SourceReadFailure } from "./errors.js";
import { cliServices, cliOptions, runMain } from "./runtime.js";
import {
  destinationPresence,
  inspectGitVisibility,
  inspectSkillHome,
  selectIntent,
} from "./skill-home-inventory.js";
import { inspectT3 } from "./t3-inventory.js";

export type IntentSelection = { config: string; machine: string };
export type Reader = (
  home: string,
  selection?: IntentSelection,
) => Effect.Effect<unknown, SourceReadFailure>;

/** Optional data sources for project inventory; modules contribute any subset. */
export interface InventorySourceSet {
  readonly readSkillHome?: Reader;
  readonly readSkillIntent?: Reader;
  readonly readT3?: Reader;
}

export class InventorySources extends Context.Service<InventorySources, InventorySourceSet>()(
  "machines/InventorySources",
) {
  static readonly offline = Layer.succeed(InventorySources, {});
}

export type InventoryPlatform =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path;
export type SourceLayer = Layer.Layer<InventorySources, never, InventoryPlatform>;

interface Observations {
  home?: string;
  host: string;
  status?: unknown;
  t3?: unknown;
  intent?: unknown;
  intentIssue?: string;
  skillHomeIssue?: string;
  t3Issue?: string;
}

const reportInventory = Effect.fn("inventory.report")(function* (
  checkout: Checkout,
  input: Observations,
) {
  const { report: skillHome, ownedSkillPaths } = yield* inspectSkillHome(checkout, input);
  const harnesses = yield* inspectT3(checkout, input.t3, {
    placements: skillHome.placements,
    ownedSkillPaths,
    issue: input.t3Issue,
    userHome: input.home ?? homedir(),
  });
  return { version: 1, host: input.host, project: checkout.project, t3: harnesses, skillHome };
});

export const inventory = Effect.fn("inventory.read")(function* ({
  checkout,
  ...observations
}: Omit<Observations, "host"> & { checkout: string; host?: string }) {
  return yield* reportInventory(yield* openCheckout(checkout), {
    ...observations,
    host: observations.host ?? hostname(),
  });
});

const observe = Effect.fn("inventory.observe")(function* (
  reader: Reader | undefined,
  home: string,
  selection?: IntentSelection,
) {
  if (!reader) return { value: null, issue: "not-connected" };
  return yield* reader(home, selection).pipe(
    Effect.map(value =>
      value == null ? { value: null, issue: "no-response" } : { value, issue: undefined },
    ),
    Effect.catchTag("SourceReadFailure", error =>
      Effect.succeed({ value: null, issue: error.reason ?? "read-failed" }),
    ),
  );
});

type Inspection = {
  checkout: string;
  config?: string;
  machine?: string;
  home?: string;
  host?: string;
};

const openInspection = Effect.fn("inventory.openInspection")(function* ({
  checkout,
  config,
  machine,
}: Inspection) {
  if (!checkout || ((config !== undefined || machine !== undefined) && (!config || !machine))) {
    return yield* new Refusal({
      message: "Select --checkout PATH and, optionally, both --config FILE and --machine ID.",
    });
  }
  return {
    selected: yield* openCheckout(checkout),
    selection: config && machine ? { config, machine } : undefined,
  };
});

export const collectInventory = Effect.fn("inventory.collect")(function* (input: Inspection) {
  const { home = homedir(), host = hostname() } = input;
  const { selected, selection } = yield* openInspection(input);
  const { readSkillHome, readSkillIntent, readT3 } = yield* InventorySources;
  const [skills, intent, t3] = yield* Effect.all(
    [
      observe(readSkillHome, home),
      observe(readSkillIntent, home, selection),
      observe(readT3, home),
    ],
    { concurrency: 3 },
  );
  return yield* reportInventory(selected, {
    host,
    home,
    status: skills.value,
    skillHomeIssue: skills.issue,
    intent: intent.value,
    intentIssue: intent.issue,
    t3: t3.value,
    t3Issue: t3.issue,
  });
});

export const collectProjectPlan = Effect.fn("projectPlan.collect")(function* (input: Inspection) {
  const { selected, selection } = yield* openInspection(input);
  const { readSkillIntent } = yield* InventorySources;
  const observation = yield* observe(readSkillIntent, input.home ?? homedir(), selection);
  const intent = selectIntent(selected, observation.value, observation.issue);
  const base = {
    version: 1,
    host: input.host ?? hostname(),
    project: selected.project,
    kind: "preview-only" as const,
  };
  if (intent.state !== "configured")
    return {
      ...base,
      state: intent.state,
      reason: "reason" in intent ? intent.reason : undefined,
      placements: [],
    };
  const { placements, version: _version, ...resolved } = intent;
  const scoped = placements.flatMap(row => (row.project ? [{ ...row, project: row.project }] : []));
  const projectPlacements = yield* Effect.forEach(
    scoped,
    Effect.fnUntraced(function* (row) {
      const { state, issue } = yield* inspectGitVisibility(
        selected,
        row.destination,
        row.project.cwd,
      );
      return {
        ...row,
        presence: yield* destinationPresence(row.destination),
        gitVisibility: state,
        ...(issue && { gitIssue: issue }),
      };
    }),
    { concurrency: 8 },
  );
  return {
    ...base,
    ...resolved,
    projectPolicy: resolved.bindings.length ? "configured" : "not-configured",
    placements: projectPlacements,
  };
});

const inspectionFlags = {
  checkout: Flag.String("checkout"),
  config: Flag.String("config").pipe(Flag.optional),
  machine: Flag.String("machine").pipe(Flag.optional),
};

export const projectInventoryCommand = Command.make(
  "project-inventory",
  inspectionFlags,
  Effect.fn("inventory.command")(function* (values) {
    const report = yield* collectInventory({
      checkout: values.checkout,
      config: Option.getOrUndefined(values.config),
      machine: Option.getOrUndefined(values.machine),
    });
    yield* Console.log(JSON.stringify(report, null, 2));
  }),
).pipe(Command.withDescription("Inspect a Git checkout, harnesses, and skill placements"));

export const projectPlanCommand = Command.make(
  "project-plan",
  inspectionFlags,
  Effect.fn("projectPlan.command")(function* (values) {
    const report = yield* collectProjectPlan({
      checkout: values.checkout,
      config: Option.getOrUndefined(values.config),
      machine: Option.getOrUndefined(values.machine),
    });
    yield* Console.log(JSON.stringify(report, null, 2));
    if (
      report.state === "unavailable" ||
      report.placements.some(
        row =>
          row.gitVisibility === "tracked" ||
          row.gitVisibility === "unavailable" ||
          row.presence === "unavailable",
      )
    ) {
      return yield* new NativeFailure({ code: 1 });
    }
  }),
).pipe(
  Command.withDescription(
    "Preview declared project skill destinations without preparing an apply review",
  ),
);

export function runProjectInventory(
  args: string[],
  sources: SourceLayer = InventorySources.offline,
) {
  Command.runWith(
    projectInventoryCommand,
    cliOptions,
  )(args).pipe(Effect.provide(Layer.provideMerge(sources, cliServices)), runMain);
}

if (import.meta.main) runProjectInventory(process.argv.slice(2));
