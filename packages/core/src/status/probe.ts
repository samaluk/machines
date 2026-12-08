import { createConnection } from "node:net";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess } from "effect/process";
import { capture } from "../process.js";
import {
  ApplyRecord,
  applyCheck,
  check,
  declarationsCheck,
  diskCheck,
  DotStatus,
  dotfilesCheck,
  HostSnapshot,
  launchdScheduleCheck,
  parseDf,
  SelectedTools,
  syncCheck,
  systemdScheduleCheck,
  toolsCheck,
  type Check,
} from "./checks.js";

const Os = Schema.Literals(["darwin", "linux"]);

export const StatusHost = Schema.Struct({
  /** Display name, e.g. "Build server". */
  name: Schema.String,
  os: Os,
  /** Exact hostname as printed by `hostname`, required to distinguish same-OS hosts. */
  hostname: Schema.optionalKey(Schema.NonEmptyString),
  /** SSH destination used to probe this host from another one. */
  ssh: Schema.optionalKey(Schema.String),
  /** Scheduler that runs the apply task: a launchd label (macOS) or a systemd user unit (Linux). */
  schedule: Schema.optionalKey(
    Schema.Struct({
      launchd: Schema.optionalKey(Schema.String),
      systemd: Schema.optionalKey(Schema.String),
    }),
  ),
  disks: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.String,
        label: Schema.optionalKey(Schema.String),
        threshold: Schema.optionalKey(Schema.Finite),
      }),
    ),
  ),
  /** TCP listeners that must accept connections. */
  tcp: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        port: Schema.Finite,
        address: Schema.optionalKey(Schema.String),
        /** Command whose first output word is the listener address. */
        addressCommand: Schema.optionalKey(Schema.Array(Schema.String)),
        fix: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
  /** Paths that must be separate mounts. */
  mounts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        path: Schema.String,
        fix: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
export type StatusHost = typeof StatusHost.Type;

const FreshnessMinutes = Schema.Finite.check(Schema.isGreaterThan(0));

export const StatusOptions = Schema.Struct({
  /** mise task that applies the setup on schedule. */
  applyTask: Schema.String,
  /** Maximum age of a successful apply, in minutes. */
  applyMaxAgeMinutes: Schema.optionalKey(FreshnessMinutes),
  /** Expected mise history origin. */
  origin: Schema.optionalKey(Schema.Struct({ url: Schema.String, branch: Schema.String })),
  /** Maximum age of a watcher heartbeat or automatic origin fetch, in minutes. */
  syncMaxAgeMinutes: Schema.optionalKey(FreshnessMinutes),
  /** Extra tools to report versions for, run through `mise exec`. */
  versions: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Command a peer runs to report itself; `status --local --json` is appended. */
  peerCommand: Schema.optionalKey(Schema.String),
  hosts: Schema.Array(StatusHost),
});
export type StatusOptions = typeof StatusOptions.Type;

export interface StatusContext {
  readonly home: string;
  readonly directory: string;
  readonly mise: string;
  readonly expand: (path: string) => string;
  readonly now: () => Date;
}

export class ProbeFailure extends Schema.TaggedError<
  ProbeFailure,
  { readonly brand: unique symbol }
>()("ProbeFailure", { message: Schema.String }) {}

const run = (
  context: StatusContext,
  executable: string,
  args: ReadonlyArray<string>,
  timeout: `${number} seconds` = "20 seconds",
  accept: ReadonlyArray<number> = [0],
) =>
  capture(
    ChildProcess.make(executable, [...args], {
      cwd: context.home,
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "2 seconds",
      extendEnv: true,
      env: {
        MISE_AUTO_INSTALL: "0",
        MISE_TASK_LOGS: "0",
        NO_COLOR: "1",
      },
    }),
    { timeout },
  ).pipe(
    Effect.mapError(
      () => new ProbeFailure({ message: "check could not complete; health is unverified" }),
    ),
    Effect.flatMap(({ code, stdout }) =>
      accept.includes(code)
        ? Effect.succeed(stdout)
        : Effect.fail(
            new ProbeFailure({ message: `check exited ${code}; inspect native diagnostics` }),
          ),
    ),
  );

const native = (context: StatusContext, ...args: ReadonlyArray<string>) =>
  run(context, context.mise, ["-C", context.directory, ...args]);
const shellWord = (word: string) =>
  /^[\w./:@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
const evaluate = <A>(f: () => A) =>
  Effect.try({ try: f, catch: () => new ProbeFailure({ message: "unexpected native output" }) });
const ApplyHistory = Schema.fromJsonString(Schema.Array(ApplyRecord));
const DotStatusReply = Schema.fromJsonString(DotStatus);
const SelectedToolsReply = Schema.fromJsonString(SelectedTools);

const tcpAccepts = (address: string, port: number) =>
  Effect.callback<"ok" | "refused" | "unreachable">(resume => {
    const socket = createConnection({ host: address, port, timeout: 5000 });
    socket.once("connect", () => {
      socket.destroy();
      resume(Effect.succeed("ok"));
    });
    socket.once("timeout", () => {
      socket.destroy();
      resume(Effect.succeed("unreachable"));
    });
    socket.once("error", (error: NodeJS.ErrnoException) =>
      resume(Effect.succeed(error.code === "ECONNREFUSED" ? "refused" : "unreachable")),
    );
    return Effect.sync(() => socket.destroy());
  });

/** Inspect this host. Every probe failure becomes an `unknown` check, never a green one. */
export const collectLocal = Effect.fn("status.collectLocal")(function* (
  options: StatusOptions,
  host: StatusHost,
  context: StatusContext,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const now = context.now();
  const mise = `${shellWord(context.mise)} -C ${shellWord(context.directory)}`;
  const task = shellWord(options.applyTask);
  const checks: Array<Check> = [];
  const versions: Record<string, string> = {};
  const unknown = (name: string, detail: string, action: string, fix: string) =>
    checks.push(check(name, "unknown", detail, action, fix));
  const version = /\b\d+\.\d+\.\d+\b/;

  const miseVersion = yield* run(context, context.mise, ["--version"]).pipe(Effect.option);
  const found = miseVersion._tag === "Some" ? version.exec(miseVersion.value) : null;
  if (found) versions.mise = found[0];
  else
    unknown(
      "mise",
      "Version unavailable",
      `${shellWord(context.mise)} --version`,
      "Check the configured mise executable on this host.",
    );
  for (const tool of options.versions ?? []) {
    const output = yield* native(context, "exec", "--", tool, "--version").pipe(Effect.option);
    const match = output._tag === "Some" ? version.exec(output.value) : null;
    if (match) versions[tool] = match[0];
    else
      unknown(
        tool,
        "Version unavailable",
        `${mise} exec -- ${shellWord(tool)} --version`,
        `Check the selected tool and install it with \`${mise} install\` if it is missing.`,
      );
  }

  let recent: Array<{ startedAt: string; status: string }> = [];
  const history = yield* native(context, "tasks", "history", options.applyTask, "--json").pipe(
    Effect.flatMap(Schema.decodeEffect(ApplyHistory)),
    Effect.flatMap(records =>
      evaluate(() => ({
        applied: applyCheck(records, now, task, options.applyMaxAgeMinutes, mise),
        recent: records
          .filter(record => (now.getTime() - Date.parse(record.started_at)) / 1000 <= 86400)
          .map(record => ({ startedAt: record.started_at, status: record.status })),
      })),
    ),
    Effect.option,
  );
  if (history._tag === "Some") {
    checks.push(history.value.applied);
    recent = history.value.recent;
  } else {
    unknown(
      "Apply",
      "Native apply history unavailable or malformed",
      `${mise} tasks history ${task}`,
      `Run \`${mise} tasks history ${task}\` to see why it cannot be read.`,
    );
  }

  const launchd = host.os === "darwin" ? host.schedule?.launchd : undefined;
  const systemd = host.schedule?.systemd;
  if (launchd || systemd) {
    const probe = launchd
      ? run(context, "launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${launchd}`]).pipe(
          Effect.map(output => launchdScheduleCheck(output, launchd, mise)),
        )
      : run(context, "systemctl", [
          "--user",
          "show",
          systemd!,
          "-p",
          "ActiveState",
          "-p",
          "LoadState",
          "-p",
          "UnitFileState",
        ]).pipe(Effect.map(output => systemdScheduleCheck(output, systemd!)));
    const result = yield* probe.pipe(Effect.option);
    if (result._tag === "Some") checks.push(result.value);
    else
      unknown(
        launchd ? "LaunchAgent" : "Schedule",
        "Native scheduler status unavailable",
        `${mise} doctor`,
        `Run \`${mise} doctor\` and check the scheduler service it reports.`,
      );
  }

  const dot = yield* native(context, "dot", "status", "--json").pipe(
    Effect.flatMap(Schema.decodeEffect(DotStatusReply)),
    Effect.flatMap(status =>
      evaluate(() => [
        syncCheck(status.history, now, options.origin, options.syncMaxAgeMinutes, mise),
        ...(status.history.sync || options.origin ? [declarationsCheck(status.history, mise)] : []),
        dotfilesCheck(status, mise),
      ]),
    ),
    Effect.option,
  );
  if (dot._tag === "Some") checks.push(...dot.value);
  else {
    unknown(
      "Sync/dotfiles",
      "Native source state unavailable",
      `${mise} dot status`,
      `Run \`${mise} dot status\` on this host to see the error.`,
    );
  }

  const tools = yield* native(context, "ls", "--current", "--json").pipe(
    Effect.flatMap(Schema.decodeEffect(SelectedToolsReply)),
    Effect.map(selected => toolsCheck(selected, mise)),
    Effect.option,
  );
  if (tools._tag === "Some") checks.push(tools.value);
  else {
    unknown(
      "Tools",
      "Installation state unavailable",
      `${mise} ls --current`,
      `Run \`${mise} ls --current\` to see the error.`,
    );
  }

  const disks: Array<{ path: string; percent: number; freeGib: number }> = [];
  for (const disk of host.disks ?? []) {
    const path = context.expand(disk.path);
    const label = disk.label ?? `Disk ${disk.path}`;
    if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
      checks.push(
        check(label, "attention", `${disk.path} missing`, "df -h", `Mount ${disk.path} again.`),
      );
      continue;
    }
    const usage = yield* run(context, "df", ["-kP", path]).pipe(
      Effect.flatMap(output => evaluate(() => parseDf(output))),
      Effect.option,
    );
    if (usage._tag === "None") {
      unknown(
        label,
        `${disk.path} inaccessible`,
        "df -h",
        `Check \`df -h ${disk.path}\` on this host.`,
      );
      continue;
    }
    disks.push({ path: disk.path, ...usage.value });
    checks.push(
      diskCheck(label, usage.value.percent, usage.value.freeGib, disk.threshold ?? 85, mise),
    );
  }

  for (const mount of host.mounts ?? []) {
    const path = context.expand(mount.path);
    const here = yield* fs.stat(path).pipe(Effect.option);
    const parent = yield* fs.stat(paths.dirname(path)).pipe(Effect.option);
    const mounted =
      here._tag === "Some" && parent._tag === "Some" && here.value.dev !== parent.value.dev;
    if (!mounted)
      checks.push(
        check(
          mount.name,
          "attention",
          `${mount.path} is not a separate mount`,
          `df -h ${mount.path}`,
          mount.fix ?? `Mount ${mount.path} again.`,
        ),
      );
  }

  for (const listener of host.tcp ?? []) {
    let address = listener.address;
    if (!address && listener.addressCommand?.length) {
      const [executable, ...args] = listener.addressCommand;
      const output = yield* run(context, executable!, args, "10 seconds").pipe(Effect.option);
      address = output._tag === "Some" ? output.value.trim().split(/\s+/)[0] : undefined;
    }
    if (!address) {
      unknown(
        listener.name,
        "Address unavailable",
        listener.addressCommand?.join(" ") ?? "",
        "Check the service that provides this address is running.",
      );
      continue;
    }
    const result = yield* tcpAccepts(address, listener.port);
    const fix = listener.fix ?? `Restart the service listening on port ${listener.port}.`;
    if (result === "ok")
      checks.push(check(listener.name, "ok", `Port ${listener.port} accepting connections`));
    else
      checks.push(
        check(
          listener.name,
          "attention",
          result === "refused"
            ? `Port ${listener.port} refuses connections`
            : `Port ${listener.port} unreachable`,
          `nc -vz ${address} ${listener.port}`,
          fix,
        ),
      );
  }

  if (
    host.os === "linux" &&
    (yield* fs.exists("/var/run/reboot-required").pipe(Effect.orElseSucceed(() => false)))
  ) {
    checks.push(
      check(
        "Reboot",
        "attention",
        "OS reports reboot required",
        "cat /var/run/reboot-required",
        `Restart ${host.name} using its usual reboot procedure.`,
      ),
    );
  }

  return {
    host: host.name,
    checkedAt: now.toISOString(),
    checks,
    versions,
    disks,
    recent,
  } satisfies HostSnapshot;
});

/** Ask a peer to report itself over SSH; failures are `unknown`, never proof of a machine failure. */
export const collectPeer = Effect.fn("status.collectPeer")(function* (
  options: StatusOptions,
  host: StatusHost,
  context: StatusContext,
) {
  const command = `${options.peerCommand ?? "machines"} status --local --json`;
  const unreachable = {
    host: host.name,
    checkedAt: context.now().toISOString(),
    versions: {},
    disks: [],
    recent: [],
    checks: [
      check(
        "Reachability",
        "unknown",
        "SSH/probe unavailable; not proof of a machine failure",
        `ssh ${host.ssh}`,
        `Check that ${host.name} is awake, \`ssh ${host.ssh} true\` works, and Machines is installed there.`,
      ),
    ],
  } satisfies HostSnapshot;
  const output = yield* run(
    context,
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=10",
      // A peer exits 1 when one of its checks needs attention; its report is still valid.
      "-o",
      "ServerAliveCountMax=2",
      host.ssh!,
      command,
    ],
    "100 seconds",
    [0, 1],
  ).pipe(Effect.option);
  if (output._tag === "None") return unreachable;
  const decoded = yield* Schema.decodeEffect(Schema.fromJsonString(HostSnapshot))(
    output.value,
  ).pipe(Effect.option);
  return decoded._tag === "Some" && decoded.value.host === host.name ? decoded.value : unreachable;
});
