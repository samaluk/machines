import { Effect, FileSystem, Path, Result } from "effect";
import { ChildProcess } from "effect/process";
import { processReadFailure, Refusal, SourceReadFailure } from "./errors.js";
import { capture } from "./process.js";

const git = (cwd: string, ...args: string[]) =>
  capture(
    ChildProcess.make("git", ["-C", cwd, ...args], {
      stdin: "ignore",
      stderr: "ignore",
      extendEnv: true,
      forceKillAfter: "2 seconds",
      env: {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_COMMON_DIR: undefined,
        GIT_INDEX_FILE: undefined,
      },
    }),
  ).pipe(Effect.mapError(processReadFailure));

const requireGit = (action: string) =>
  Effect.mapError(
    (error: SourceReadFailure) =>
      new Refusal({
        message: `Could not ${action} (${error.reason ?? "read-failed"}).`,
      }),
  );

function githubOrigin(remote: string) {
  const match =
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z\d-]+)\/([a-z\d_.-]+)$/i.exec(
      remote,
    );
  const repository = match?.[0] === remote ? match[2].replace(/\.git$/i, "") : null;
  return repository && ![".", ".."].includes(repository)
    ? `github.com/${match![1]}/${repository}`.toLowerCase()
    : null;
}

export const openCheckout = Effect.fn("checkout.open")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const canonical = (path: string) => fs.realPath(path).pipe(Effect.orElseSucceed(() => null));
  const checkout = yield* canonical(path);
  const root =
    checkout &&
    (yield* git(checkout, "rev-parse", "--show-toplevel").pipe(
      requireGit("inspect the Git checkout"),
    ));
  if (!checkout || !root || root.code !== 0 || root.stdout !== `${checkout}\n`) {
    return yield* new Refusal({
      message: "Select a Git checkout root (the main checkout or a linked worktree).",
    });
  }
  const common = yield* git(
    checkout,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ).pipe(requireGit("read the common Git directory"));
  const commonDirectory = common.stdout.replace(/\n$/, "");
  if (common.code !== 0 || !paths.isAbsolute(commonDirectory))
    return yield* new Refusal({ message: "Could not read the common Git directory." });
  const listing = yield* git(checkout, "worktree", "list", "--porcelain", "-z").pipe(
    requireGit("read the Git worktree list"),
  );
  if (listing.code !== 0)
    return yield* new Refusal({
      message: "Could not read the Git worktree list (command-failed).",
    });

  const entries = listing.stdout.split("\0\0").flatMap(record => {
    const fields = record.split("\0");
    if (!fields[0].startsWith("worktree ") || fields.includes("bare")) return [];
    return [
      {
        path: fields[0].slice(9),
        prunable: fields.some(field => field === "prunable" || field.startsWith("prunable ")),
      },
    ];
  });
  const resolved = yield* Effect.forEach(
    entries,
    ({ path, prunable }) => (prunable ? Effect.succeed(null) : canonical(path)),
    { concurrency: 8 },
  );
  const registered = new Set(resolved.filter(path => path !== null));
  if (!registered.has(checkout))
    return yield* new Refusal({ message: "Checkout is not a registered Git worktree." });
  const [configured, effective] = yield* Effect.all(
    [
      Effect.result(git(checkout, "config", "--local", "--null", "--get-all", "remote.origin.url")),
      Effect.result(git(checkout, "remote", "get-url", "--all", "origin")),
    ],
    { concurrency: 2 },
  );
  const identity =
    Result.isSuccess(configured) && configured.success.code === 0
      ? githubOrigin(configured.success.stdout.slice(0, -1))
      : null;
  const origin =
    identity &&
    Result.isSuccess(effective) &&
    effective.success.code === 0 &&
    githubOrigin(effective.success.stdout.replace(/\n$/, "")) === identity
      ? identity
      : null;
  let originIssue: SourceReadFailure["reason"];
  if (Result.isFailure(configured)) originIssue = configured.failure.reason ?? "read-failed";
  else if (Result.isFailure(effective)) originIssue = effective.failure.reason ?? "read-failed";
  else {
    const configuredCode = configured.success.code,
      effectiveCode = effective.success.code;
    const noOrigin = configuredCode === 1 && effectiveCode === 2;
    if (!noOrigin && ((configuredCode !== 0 && configuredCode !== 1) || effectiveCode !== 0))
      originIssue = "command-failed";
  }

  return {
    project: {
      checkout,
      commonDirectory,
      origin,
      ...(originIssue && { originIssue }),
      worktrees: entries.map(({ path }, index) => ({ path, available: resolved[index] !== null })),
    },
    registeredPath: (path: unknown) =>
      typeof path !== "string" || !paths.isAbsolute(path)
        ? Effect.succeed(null)
        : canonical(path).pipe(
            Effect.map(actual => (actual !== null && registered.has(actual) ? actual : null)),
          ),
    gitVisibility: Effect.fn("checkout.gitVisibility")(function* (
      destination: string,
      worktree = checkout,
    ) {
      if (!registered.has(worktree)) return "unavailable" as const;
      const path = paths.relative(worktree, destination);
      if (!path || path === ".." || path.startsWith(`..${paths.sep}`) || paths.isAbsolute(path))
        return "unavailable" as const;
      const index = yield* git(
        worktree,
        "--literal-pathspecs",
        "ls-files",
        "--cached",
        "-z",
        "--",
        path,
      );
      if (index.code !== 0) return yield* new SourceReadFailure({ reason: "command-failed" });
      if (index.stdout) return "tracked" as const;
      const ignored = yield* git(worktree, "check-ignore", "--no-index", "-q", "--", path);
      if (ignored.code === 0) return "ignored" as const;
      if (ignored.code === 1) return "unignored" as const;
      return yield* new SourceReadFailure({ reason: "command-failed" });
    }),
  };
});

export type Checkout = Effect.Success<ReturnType<typeof openCheckout>>;
