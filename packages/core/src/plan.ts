import { createHash, randomBytes } from "node:crypto";
import { Console, Effect, FileSystem, Option, Path, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { NativeFailure, Refusal } from "./errors.js";
import { fileLock } from "./lock.js";
import type { MachinesModule, ModuleContext, PlanPlatform } from "./module.js";

const MAX_FILE = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
const sameBytes = (left: Uint8Array | null, right: Uint8Array | null) =>
  left === right ||
  (left !== null && right !== null && Buffer.from(left).equals(Buffer.from(right)));
export const sha256 = (bytes: Uint8Array | null) =>
  bytes === null ? null : createHash("sha256").update(bytes).digest("hex");

export interface PlannedChange {
  readonly module: string;
  readonly path: string;
  readonly reasons: ReadonlyArray<string>;
  /** Contents the plan was computed against; null when the file does not exist yet. */
  readonly before: Uint8Array | null;
  readonly after: Uint8Array;
  /** Existing permission bits, kept on write; new files are created 0600. */
  readonly mode: number | null;
}

export interface PlanNote {
  readonly module: string;
  readonly target: string;
  readonly state: string;
  readonly detail?: string;
}

interface DiskState {
  readonly bytes: Uint8Array | null;
  readonly mode: number | null;
}

/** Read a regular file without following a final symlink. Missing files are null. */
export const readRegularFile = Effect.fn("plan.readRegularFile")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.lstat(path).pipe(
    Effect.asSome,
    Effect.catch(error =>
      error.reason._tag === "NotFound"
        ? Effect.succeedNone
        : Effect.fail(new Refusal({ message: `Could not inspect ${path}.` })),
    ),
  );
  if (Option.isNone(stat)) return { bytes: null, mode: null } satisfies DiskState;
  if (stat.value.type === "SymbolicLink")
    return yield* new Refusal({
      message: `${path} is a symbolic link; Machines does not edit through links.`,
    });
  if (stat.value.type !== "File" || stat.value.size > BigInt(MAX_FILE))
    return yield* new Refusal({ message: `${path} must be a regular file no larger than 16 MiB.` });
  const bytes = yield* fs
    .readFile(path)
    .pipe(Effect.mapError(() => new Refusal({ message: `Could not read ${path}.` })));
  return { bytes, mode: stat.value.mode & 0o7777 } satisfies DiskState;
});

/**
 * Reads see earlier proposals so modules compose in order without touching disk.
 */
export class Workspace {
  readonly #disk = new Map<string, DiskState>();
  readonly #changes = new Map<string, PlannedChange>();
  readonly notes: PlanNote[] = [];

  get changes(): ReadonlyArray<PlannedChange> {
    return [...this.#changes.values()];
  }

  #original = (path: string) =>
    Effect.gen({ self: this }, function* () {
      const cached = this.#disk.get(path);
      if (cached) return cached;
      const state = yield* readRegularFile(path);
      this.#disk.set(path, state);
      return state;
    });

  /** Current bytes: proposed, else disk. */
  read = (path: string): Effect.Effect<Uint8Array | null, Refusal, FileSystem.FileSystem> =>
    Effect.gen({ self: this }, function* () {
      const change = this.#changes.get(path);
      if (change) return change.after;
      return (yield* this.#original(path)).bytes;
    });

  readText = (path: string): Effect.Effect<string | null, Refusal, FileSystem.FileSystem> =>
    this.read(path).pipe(
      Effect.flatMap(bytes =>
        bytes === null
          ? Effect.succeed(null)
          : Effect.try({
              try: () => strictUtf8.decode(bytes),
              catch: () => new Refusal({ message: `${path} is not valid UTF-8.` }),
            }),
      ),
    );

  /** Propose complete new contents for `path`; equal contents propose nothing. */
  propose = (
    module: string,
    path: string,
    contents: Uint8Array | string,
    reason: string,
  ): Effect.Effect<void, Refusal, FileSystem.FileSystem> =>
    Effect.gen({ self: this }, function* () {
      const after = typeof contents === "string" ? encoder.encode(contents) : contents;
      const current = yield* this.read(path);
      if (sameBytes(current, after)) return;
      const disk = yield* this.#original(path);
      const before = disk.bytes;
      const existing = this.#changes.get(path);
      const reasons = existing ? [...existing.reasons, reason] : [reason];
      const module_ =
        existing && existing.module !== module ? `${existing.module},${module}` : module;
      if (sameBytes(before, after)) this.#changes.delete(path);
      else
        this.#changes.set(path, { module: module_, path, reasons, before, after, mode: disk.mode });
    });

  note = (module: string, target: string, state: string, detail?: string) => {
    this.notes.push({ module, target, state, ...(detail === undefined ? {} : { detail }) });
  };
}

export interface EnabledModule {
  readonly module: MachinesModule;
  readonly options: unknown;
}
export interface Installation {
  readonly modules: ReadonlyArray<EnabledModule>;
  readonly context: ModuleContext;
}

export interface PlanRequest {
  /** Limit to these module names. */
  readonly only?: ReadonlyArray<string>;
}

export const computePlan = Effect.fn("plan.compute")(function* (
  installation: Installation,
  request: PlanRequest = {},
) {
  const files = new Workspace();
  const unknown = (request.only ?? []).filter(
    name => !installation.modules.some(entry => entry.module.name === name),
  );
  if (unknown.length)
    return yield* new Refusal({ message: `Module not enabled: ${unknown.join(", ")}.` });
  for (const { module, options } of installation.modules) {
    if (!module.plan || (request.only && !request.only.includes(module.name))) continue;
    yield* module.plan(options, { ...installation.context, files });
  }
  return { changes: files.changes, notes: files.notes };
});
export type Plan = Effect.Success<ReturnType<typeof computePlan>>;

export const planReport = (plan: Plan) => ({
  version: 1 as const,
  changes: plan.changes.map(change => ({
    module: change.module,
    path: change.path,
    reasons: change.reasons,
    state: change.before === null ? "create" : "update",
    before: sha256(change.before),
    after: sha256(change.after),
  })),
  notes: plan.notes,
});

/**
 * Atomically replace `path` with `bytes`: write a private temporary file in the same
 * directory, fsync, keep the existing mode (0600 for new files), and rename over the
 * target. Refuses when the file no longer holds `expected`, then verifies the result.
 */
export const writeFileAtomic = Effect.fn("plan.writeFileAtomic")(function* (
  path: string,
  bytes: Uint8Array,
  options: {
    readonly expected: Uint8Array | null;
    readonly mode?: number | null;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const current = yield* readRegularFile(path);
  if (!sameBytes(current.bytes, options.expected))
    return yield* new Refusal({ message: `${path} changed since planning; rerun the plan.` });
  const mode = current.mode ?? options.mode ?? 0o600;
  const temporary = paths.join(
    paths.dirname(path),
    `.${paths.basename(path)}.machines-${randomBytes(6).toString("hex")}.tmp`,
  );
  const failure = () => new Refusal({ message: `Could not write ${path}.` });
  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(temporary, { flag: "wx", mode: 0o600 });
      yield* file.writeAll(bytes);
      yield* file.sync;
    }),
  ).pipe(
    Effect.andThen(fs.chmod(temporary, mode)),
    Effect.andThen(fs.rename(temporary, path)),
    Effect.mapError(failure),
    Effect.onError(() => fs.remove(temporary).pipe(Effect.ignore)),
  );
  const written = yield* readRegularFile(path);
  if (!sameBytes(written.bytes, bytes))
    return yield* new Refusal({ message: `${path} did not retain the written contents.` });
});

const moduleLocks = (installation: Installation, only: ReadonlyArray<string> | undefined) =>
  installation.modules
    .filter(({ module }) => !only || only.includes(module.name))
    .flatMap(({ module, options }) => module.locks?.(options, installation.context) ?? []);

const Expected = Schema.Struct({
  version: Schema.Literal(1),
  changes: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      before: Schema.NullOr(Schema.String),
      after: Schema.String,
    }),
  ),
});
const fingerprint = (rows: ReadonlyArray<{ path: string; before: string | null; after: string }>) =>
  JSON.stringify([...rows].map(row => [row.path, row.before, row.after]).sort());

/**
 * Hold the apply locks, plan again, refuse if the plan differs from a reviewed one,
 * write each change atomically, and verify that a fresh plan is empty.
 */
export const applyPlan = Effect.fn("plan.apply")(function* (
  installation: Installation,
  request: PlanRequest & {
    readonly expected?: typeof Expected.Type;
  },
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const primary = `${installation.context.home}/.local/state/machines/apply.lock`;
      yield* fileLock(primary, { label: "Machines apply" });
      const locks = new Map(moduleLocks(installation, request.only).map(lock => [lock.path, lock]));
      locks.delete(primary);
      for (const lock of [...locks.values()].sort((left, right) =>
        left.path.localeCompare(right.path),
      )) {
        yield* fileLock(lock.path, { label: lock.label });
      }
      const plan = yield* computePlan(installation, request);
      const report = planReport(plan);
      if (
        request.expected &&
        fingerprint(request.expected.changes) !==
          fingerprint(report.changes.map(row => ({ ...row, after: row.after! })))
      ) {
        return yield* new Refusal({
          message: "The planned changes differ from the reviewed plan; review a new plan.",
        });
      }
      for (const change of plan.changes)
        yield* writeFileAtomic(change.path, change.after, {
          expected: change.before,
          mode: change.mode,
        });
      const verification = yield* computePlan(installation, request);
      if (verification.changes.length) {
        return yield* new Refusal({
          message: `Applied changes did not converge: ${verification.changes.map(change => change.path).join(", ")}.`,
        });
      }
      return report;
    }),
  );
});

const describe = (plan: Plan) => {
  const lines = plan.changes.map(
    change =>
      `${change.before === null ? "+" : "~"} ${change.path}\n    ${change.module}: ${change.reasons.join("; ")}`,
  );
  const notes = plan.notes.map(
    note =>
      `  ${note.module} ${note.target}: ${note.state}${note.detail ? ` (${note.detail})` : ""}`,
  );
  return [
    ...lines,
    ...(notes.length ? ["", "Notes:", ...notes] : []),
    plan.changes.length ? `\n${plan.changes.length} file(s) would change.` : "No changes.",
  ].join("\n");
};

const moduleFlag = Flag.String("module").pipe(
  Flag.withDescription("Limit to an enabled module (repeatable)"),
  Flag.atLeast(0),
);
const only = (names: ReadonlyArray<string>) => (names.length ? names : undefined);

export const planCommand = (installation: Installation) =>
  Command.make(
    "plan",
    {
      json: Flag.Boolean("json").pipe(
        Flag.withDescription("Print the plan as JSON with content hashes"),
        Flag.withDefault(false),
      ),
      check: Flag.Boolean("check").pipe(
        Flag.withDescription("Exit 1 when changes are pending"),
        Flag.withDefault(false),
      ),
      module: moduleFlag,
    },
    Effect.fn("plan.command")(function* (flags) {
      const plan = yield* computePlan(installation, { only: only(flags.module) });
      yield* Console.log(flags.json ? JSON.stringify(planReport(plan), null, 2) : describe(plan));
      if (flags.check && plan.changes.length) return yield* new NativeFailure({ code: 1 });
    }),
  ).pipe(
    Command.withDescription(
      "Show the file changes enabled modules would make (no contents are printed)",
    ),
  );

export const applyCommand = (installation: Installation) =>
  Command.make(
    "apply",
    {
      yes: Flag.Boolean("yes").pipe(
        Flag.withDescription("Confirm writing the planned changes"),
        Flag.withDefault(false),
      ),
      plan: Flag.String("plan").pipe(
        Flag.withDescription("Refuse unless the changes match this `plan --json` output"),
        Flag.optional,
      ),
      module: moduleFlag,
    },
    Effect.fn("apply.command")(function* (flags) {
      if (!flags.yes)
        return yield* new Refusal({
          message: "Apply requires --yes. Review `machines plan` first.",
        });
      const expected = Option.isNone(flags.plan)
        ? undefined
        : yield* Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const text = yield* fs
              .readFileString(flags.plan.pipe(Option.getOrThrow))
              .pipe(
                Effect.mapError(
                  () => new Refusal({ message: "Could not read the reviewed plan." }),
                ),
              );
            return yield* Schema.decodeEffect(Schema.fromJsonString(Expected))(text).pipe(
              Effect.mapError(
                () =>
                  new Refusal({
                    message: "The reviewed plan is not `machines plan --json` output.",
                  }),
              ),
            );
          });
      const report = yield* applyPlan(installation, {
        only: only(flags.module),
        ...(expected ? { expected } : {}),
      });
      yield* Console.log(
        [
          ...(report.changes.length
            ? report.changes.map(change => `applied ${change.path}`)
            : ["No changes."]),
          // Notes carry migration state a scheduled apply must not hide.
          ...report.notes.map(
            note =>
              `note ${note.module} ${note.target}: ${note.state}${note.detail ? ` (${note.detail})` : ""}`,
          ),
        ].join("\n"),
      );
    }),
  ).pipe(Command.withDescription("Write planned changes atomically under a lock and verify them"));

export const runCommand = (installation: Installation) =>
  Command.make(
    "run",
    {
      module: Argument.String("module").pipe(Argument.withDescription("Enabled module")),
      operation: Argument.String("operation").pipe(Argument.withDescription("Module operation")),
      target: Flag.String("target").pipe(
        Flag.withDescription("Select the home for an operation that takes a target"),
        Flag.optional,
      ),
      yes: Flag.Boolean("yes").pipe(
        Flag.withDescription("Confirm a mutating operation"),
        Flag.withDefault(false),
      ),
    },
    Effect.fn("run.command")(function* ({ module: name, operation, target, yes }) {
      const entry = installation.modules.find(candidate => candidate.module.name === name);
      const available = entry?.module.operations ?? {};
      if (!entry || !Object.hasOwn(available, operation)) {
        const listing = installation.modules.flatMap(candidate =>
          Object.entries(candidate.module.operations ?? {}).map(
            ([key, value]) => `${candidate.module.name} ${key}: ${value.description}`,
          ),
        );
        return yield* new Refusal({
          message: `Unknown operation. Available:\n${listing.join("\n") || "(none)"}`,
        });
      }
      const selected = available[operation]!;
      if (Option.isSome(target) && !selected.targeted)
        return yield* new Refusal({ message: `${name} ${operation} does not accept --target.` });
      if (selected.mutates && !yes)
        return yield* new Refusal({
          message: `${name} ${operation} changes files; rerun with --yes.`,
        });
      yield* selected.run(entry.options, installation.context, Option.getOrUndefined(target));
    }),
  ).pipe(Command.withDescription("Run a module operation (see `machines run - -` for the list)"));

export type { PlanPlatform };
