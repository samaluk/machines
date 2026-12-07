import { Effect, FileSystem, Option, Path, Schema } from "effect";
import type { Checkout } from "./checkout.js";
import { SkillIntent, SkillStatus, type Receipt } from "./inventory-schema.js";

type Scope = {
  kind?: string | null;
  id?: string | null;
  match?: string | null;
  origin?: string | null;
};
type Placement = {
  destination: string;
  entry: string;
  folder?: string;
  provider: string;
  profile: string;
  target: string;
  scope: Scope;
};

export function selectIntent({ project }: Checkout, raw: unknown, issue?: string) {
  const intent = Option.getOrUndefined(Schema.decodeUnknownOption(SkillIntent)(raw));
  if (!intent)
    return {
      state: "unavailable" as const,
      reason: issue ?? (raw == null ? "no-response" : "invalid-response"),
    };
  if (intent.state === "not-configured") return { state: "not-configured" as const };
  const worktrees = new Set(
    project.worktrees.filter(worktree => worktree.available).map(worktree => worktree.path),
  );
  const bindings = intent.bindings.filter(
    binding =>
      binding.common === project.commonDirectory && binding.worktrees.includes(project.checkout),
  );
  const boundWorktrees = new Set(bindings.flatMap(binding => binding.worktrees));
  const placements = intent.placements.filter(
    row =>
      row.project === null ||
      (row.project.common === project.commonDirectory &&
        boundWorktrees.has(row.project.cwd) &&
        worktrees.has(row.project.cwd)),
  );
  return { ...intent, bindings, placements };
}

export const inspectGitVisibility = (checkout: Checkout, destination: string, worktree?: string) =>
  checkout.gitVisibility(destination, worktree).pipe(
    Effect.map(state => ({ state, issue: undefined })),
    Effect.catchTag("SourceReadFailure", error =>
      Effect.succeed({ state: "unavailable" as const, issue: error.reason ?? "read-failed" }),
    ),
  );

export const destinationPresence = Effect.fn("skillHome.destinationPresence")(function* (
  destination: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(destination).pipe(
    Effect.as("present" as const),
    Effect.catch(error =>
      Effect.succeed(
        error.reason._tag === "NotFound" ? ("absent" as const) : ("unavailable" as const),
      ),
    ),
  );
});

function matchesScope(row: Placement, receipt: Receipt) {
  if (row.scope.kind === "global") return !receipt.project;
  if (!receipt.project) return false;
  const scope = receipt.project.scope;
  if (row.scope.kind === "checkout") return scope == null;
  return (
    scope != null &&
    (["kind", "id", "match", "origin"] as const).every(key => scope[key] === row.scope[key])
  );
}

export const inspectSkillHome = Effect.fn("skillHome.inspect")(function* (
  checkout: Checkout,
  input: {
    status?: unknown;
    intent?: unknown;
    skillHomeIssue?: string;
    intentIssue?: string;
  },
) {
  const paths = yield* Path.Path;
  const status = Option.getOrUndefined(Schema.decodeUnknownOption(SkillStatus)(input.status));
  const policy = selectIntent(checkout, input.intent, input.intentIssue);
  const configured = policy.state === "configured" ? policy : undefined;
  const machine =
    configured?.machine ?? status?.bootstrap?.machine ?? status?.state.machine ?? null;
  const wrongMachine = status?.state.machine && machine && status.state.machine !== machine;
  const receipts = Object.entries(status && !wrongMachine ? status.state.paths : {});
  const owned = new Map(
    yield* Effect.filter(
      receipts,
      ([, receipt]) =>
        !receipt.project
          ? Effect.succeed(true)
          : checkout
              .registeredPath(receipt.project.cwd)
              .pipe(Effect.map(path => path === checkout.project.checkout)),
      { concurrency: 8 },
    ),
  );
  const declared = new Map<string, Placement>(
    configured?.placements.flatMap(({ project, ...row }) =>
      !project || project.cwd === checkout.project.checkout
        ? [
            [
              row.destination,
              {
                ...row,
                scope: project
                  ? (project.scope ?? { kind: "checkout", id: row.target })
                  : { kind: "global", id: row.profile },
              },
            ],
          ]
        : [],
    ) ?? [],
  );
  const placements = yield* Effect.forEach(
    new Set([...declared.keys(), ...owned.keys()]),
    Effect.fnUntraced(function* (destination) {
      const evidence = owned.get(destination),
        rule = declared.get(destination);
      const row: Placement = rule ?? {
        destination,
        entry: evidence!.entry,
        provider: evidence!.provider,
        profile: evidence!.profile,
        target: evidence!.target,
        scope: evidence!.project?.scope ?? {
          kind: evidence!.project ? "checkout" : "global",
          id: evidence!.target,
        },
      };
      const observation = status?.observations[destination]?.state;
      const observed =
        observation === "aligned" || observation === "drift" || observation === "unavailable"
          ? observation
          : null;
      const git =
        row.scope.kind === "global"
          ? { state: null, issue: undefined }
          : yield* inspectGitVisibility(checkout, destination);
      const matches =
        evidence &&
        (["entry", "target", "profile", "provider"] as const).every(
          key => evidence[key] === row[key],
        );
      const scopeMismatch = Boolean(rule && evidence && !matchesScope(row, evidence));
      let state;
      if (rule && git.state === "tracked") state = "blocked";
      else if (!status || wrongMachine || git.state === "unavailable") state = "unavailable";
      else if (evidence) {
        if (observed === "unavailable" || !observed) state = "unavailable";
        else if (!rule) state = configured ? "not-declared" : "observed-only";
        else
          state =
            matches &&
            !scopeMismatch &&
            observed === "aligned" &&
            (git.state === null || git.state === "ignored")
              ? "aligned"
              : "drift";
      } else {
        const presence = yield* destinationPresence(destination);
        state =
          presence === "present" ? "unmanaged" : presence === "absent" ? "drift" : "unavailable";
      }
      return {
        ...row,
        state,
        declared: Boolean(rule),
        owned: Boolean(evidence),
        observed: evidence ? observed : null,
        gitVisibility: git.state,
        ...(git.issue && { gitIssue: git.issue }),
        ...(state === "blocked"
          ? { reason: "tracked-path" }
          : state === "drift" && scopeMismatch
            ? { reason: "scope-mismatch" }
            : {}),
      };
    }),
    { concurrency: 4 },
  );
  const ownedSkillPaths = new Map(
    [...owned].map(([destination, receipt]) => [
      destination,
      receipt.link ? paths.join(receipt.link, "SKILL.md") : null,
    ]),
  );
  return {
    report: {
      state: policy.state,
      machine,
      enrollment: configured?.enrollment,
      catalogRevision: configured?.catalogRevision,
      reason: policy.state === "unavailable" ? policy.reason : undefined,
      observation:
        status && !wrongMachine
          ? { state: "available", checkedAt: status.checkedAt, interrupted: status.interrupted }
          : {
              state: "unavailable",
              reason: wrongMachine
                ? "machine-mismatch"
                : (input.skillHomeIssue ??
                  (input.status == null ? "no-response" : "invalid-response")),
            },
      projectPolicy: configured?.bindings.length
        ? "configured"
        : policy.state === "unavailable"
          ? "unavailable"
          : "not-configured",
      projectBindings:
        configured?.bindings.map(binding => ({ ...binding, state: "configured" as const })) ?? [],
      placements,
    },
    ownedSkillPaths,
  };
});

export type SkillPlacements = Effect.Success<
  ReturnType<typeof inspectSkillHome>
>["report"]["placements"];
