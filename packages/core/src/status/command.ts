import { hostname } from "node:os";
import { Console, Effect, FileSystem, Option, Path } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess } from "effect/process";
import { NativeFailure, Refusal } from "../errors.js";
import type { Installation } from "../plan.js";
import { ProbeFailure } from "./probe.js";
import { capture } from "../process.js";
import { needsAttention, overall, type HostSnapshot, type Report } from "./checks.js";
import {
  collectLocal,
  collectPeer,
  type StatusContext,
  type StatusHost,
  type StatusOptions,
} from "./probe.js";
import { renderHtml, renderText } from "./render.js";

const currentOs = (): "darwin" | "linux" | undefined =>
  process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : undefined;

/** Identify this host by hostname when several hosts share an OS. */
export const selectLocal = (options: StatusOptions, os = currentOs(), name = hostname()) => {
  const candidates = options.hosts.filter(host => host.os === os);
  if (candidates.length === 1 && candidates[0]?.hostname === undefined) return candidates[0];
  const matches = candidates.filter(host => host.hostname === name);
  return matches.length === 1 ? matches[0] : undefined;
};

const writeAtomic = Effect.fn("status.writeAtomic")(function* (path: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  yield* fs.makeDirectory(paths.dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  yield* fs.writeFileString(temporary, text);
  yield* fs.rename(temporary, path);
});

const run = (executable: string, args: ReadonlyArray<string>) =>
  capture(
    ChildProcess.make(executable, [...args], {
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
    { timeout: "10 seconds" },
  ).pipe(
    Effect.mapError(() => new ProbeFailure({ message: "command could not complete" })),
    Effect.flatMap(({ code, stdout }) =>
      code === 0
        ? Effect.succeed(stdout)
        : Effect.fail(new ProbeFailure({ message: `exit ${code}` })),
    ),
  );

/**
 * Notify only when the set of problems changes. On macOS the notification is
 * clickable through terminal-notifier and opens the dashboard at `#attention`;
 * without it, a plain notification is shown.
 */
export const notify = Effect.fn("status.notify")(function* (
  report: Report,
  stateFile: string,
  dashboard: string,
  context: StatusContext,
) {
  const fs = yield* FileSystem.FileSystem;
  const issues = report.hosts
    .flatMap(snapshot =>
      snapshot.checks.filter(needsAttention).map(item => `${snapshot.host}: ${item.name}`),
    )
    .sort();
  const previous = yield* fs.readFileString(stateFile).pipe(
    Effect.map(text => JSON.parse(text) as Array<string>),
    Effect.orElseSucceed(() => [] as Array<string>),
  );
  if (JSON.stringify(previous) === JSON.stringify(issues)) return "unchanged" as const;
  const message = issues.length ? issues.join(", ") : "Monitored checks recovered on all machines.";
  const url = `file://${encodeURI(dashboard)}${issues.length ? "#attention" : ""}`;
  const notifier = yield* run(context.mise, [
    "-C",
    context.home,
    "which",
    "terminal-notifier",
  ]).pipe(
    Effect.map(text => text.trim()),
    Effect.option,
  );
  const sent =
    Option.isSome(notifier) && notifier.value
      ? yield* run(notifier.value, [
          "-title",
          "Machines health",
          "-subtitle",
          issues.length ? `${issues.length} need attention` : "All clear",
          "-message",
          message,
          "-open",
          url,
          "-group",
          "machines-health",
        ]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      : false;
  if (!sent && process.platform === "darwin") {
    yield* run("osascript", [
      "-e",
      'on run argv\ndisplay notification (item 1 of argv) with title "Machines health"\nend run',
      message,
    ]).pipe(Effect.ignore);
  }
  yield* writeAtomic(stateFile, JSON.stringify(issues));
  return "sent" as const;
});

export const collectReport = Effect.fn("status.collectReport")(function* (
  options: StatusOptions,
  context: StatusContext,
  local: StatusHost,
  peers: ReadonlyArray<StatusHost>,
  installation?: Installation,
) {
  const moduleChecks =
    installation?.modules.flatMap(({ module, options }) =>
      module.status ? [module.status(options, installation.context)] : [],
    ) ?? [];
  const [snapshot, remote, checks] = yield* Effect.all(
    [
      collectLocal(options, local, context),
      Effect.forEach(peers, peer => collectPeer(options, peer, context), {
        concurrency: "unbounded",
      }),
      Effect.all(moduleChecks, { concurrency: "unbounded" }),
    ],
    { concurrency: "unbounded" },
  );
  return {
    checkedAt: context.now().toISOString(),
    hosts: [{ ...snapshot, checks: [...snapshot.checks, ...checks.flat()] }, ...remote],
  } satisfies Report;
});

const flags = {
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print the report as JSON"),
    Flag.withDefault(false),
  ),
  local: Flag.Boolean("local").pipe(
    Flag.withDescription("Inspect only this host (peers use this when probed over SSH)"),
    Flag.withDefault(false),
  ),
  dashboard: Flag.String("dashboard").pipe(
    Flag.withDescription("Write machine-health.json and machine-health.html into this directory"),
    Flag.optional,
  ),
  notify: Flag.Boolean("notify").pipe(
    Flag.withDescription("Notify when the set of problems changes; requires --dashboard"),
    Flag.withDefault(false),
  ),
};

export function statusCommand(
  options: StatusOptions | undefined,
  context: () => StatusContext,
  installation: Installation,
) {
  return Command.make(
    "status",
    flags,
    Effect.fn("status.command")(function* (input) {
      if (!options)
        return yield* new Refusal({
          message:
            "Add a `status` section to your active Machines configuration to inspect machine health.",
        });
      const local = selectLocal(options);
      if (!local)
        return yield* new Refusal({
          message: `Could not identify this status host (${process.platform}). Set a unique hostname in status.hosts matching the output of hostname on each host of this OS.`,
        });
      if (input.notify && Option.isNone(input.dashboard))
        return yield* new Refusal({ message: "--notify requires --dashboard DIR." });
      const ctx = context();
      const peers = input.local ? [] : options.hosts.filter(host => host !== local && host.ssh);
      const report = yield* collectReport(options, ctx, local, peers, installation);
      if (Option.isSome(input.dashboard)) {
        const paths = yield* Path.Path;
        const directory = paths.resolve(ctx.expand(input.dashboard.value));
        const page = paths.join(directory, "machine-health.html");
        yield* writeAtomic(
          paths.join(directory, "machine-health.json"),
          JSON.stringify(report, null, 2) + "\n",
        );
        yield* writeAtomic(page, renderHtml(report));
        if (input.notify)
          yield* notify(
            report,
            `${ctx.home}/.local/state/machines/health-notification.json`,
            page,
            ctx,
          );
      }
      yield* Console.log(
        input.json
          ? JSON.stringify(input.local ? report.hosts[0] : report, null, 2)
          : renderText(report),
      );
      // Publishing a dashboard succeeds even when checks need attention; the page and notification report them.
      if (
        Option.isNone(input.dashboard) &&
        report.hosts.some((snapshot: HostSnapshot) => overall(snapshot) !== "ok")
      ) {
        return yield* new NativeFailure({ code: 1 });
      }
    }),
  ).pipe(
    Command.withDescription(
      "Inspect machine health: apply runs, schedule, sync, dotfiles, tools, disks and listeners",
    ),
  );
}
