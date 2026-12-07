import { access, constants } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { Console, Effect, FileSystem, Schema } from "effect";
import { ChildProcess } from "effect/process";
import { Refusal } from "./errors.js";
import { fileLock } from "./lock.js";
import { Workspace, writeFileAtomic } from "./plan.js";
import { capture } from "./process.js";

export const ServiceLabel = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/));

type Supervisor = "launchd" | "systemd";
export const userSupervisor = (platform = process.platform): Supervisor | undefined =>
  platform === "darwin" ? "launchd" : platform === "linux" ? "systemd" : undefined;

export interface UserUnit {
  readonly path: string;
  readonly label: string;
  readonly program: string;
  readonly supervisor: Supervisor;
  readonly contents: string;
  readonly marker: string;
}

const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unitArg = (value: string) => JSON.stringify(value.replaceAll("%", "%%"));

export function userUnit(
  home: string,
  supervisor: Supervisor,
  spec: {
    readonly label: string;
    readonly program: string;
    readonly args?: readonly string[];
    readonly stateHome?: string;
    readonly searchPath?: readonly string[];
    readonly keepAlive?: boolean;
  },
): UserUnit {
  const { label, program, stateHome, keepAlive } = spec;
  const environment: [string, string][] = [];
  if (stateHome) environment.push(["XDG_STATE_HOME", stateHome]);
  if (spec.searchPath?.length) environment.push(["PATH", spec.searchPath.join(":")]);
  const argv = [program, ...(spec.args ?? [])];
  if (supervisor === "launchd") {
    const marker = `<!-- Managed by Machines: ${label} -->`;
    const contents = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      marker,
      '<plist version="1.0"><dict>',
      `  <key>Label</key><string>${xml(label)}</string>`,
      "  <key>ProgramArguments</key><array>",
      ...argv.map(arg => `    <string>${xml(arg)}</string>`),
      "  </array>",
      ...(environment.length
        ? [
            "  <key>EnvironmentVariables</key><dict>",
            ...environment.map(
              ([key, value]) => `    <key>${key}</key><string>${xml(value)}</string>`,
            ),
            "  </dict>",
          ]
        : []),
      "  <key>RunAtLoad</key><true/>",
      "  <key>LimitLoadToSessionType</key><string>Aqua</string>",
      ...(keepAlive
        ? ["  <key>KeepAlive</key><true/>", "  <key>ThrottleInterval</key><integer>10</integer>"]
        : []),
      "</dict></plist>",
      "",
    ].join("\n");
    return {
      path: join(home, "Library/LaunchAgents", `${label}.plist`),
      label,
      program,
      supervisor,
      contents,
      marker,
    };
  }
  const marker = `# Managed by Machines: ${label}`;
  const contents = [
    marker,
    "[Unit]",
    `Description=${label}`,
    "",
    "[Service]",
    // The ":" prefix disables systemd's environment-variable expansion in argv.
    `ExecStart=:${argv.map(unitArg).join(" ")}`,
    ...environment.map(([key, value]) => `Environment=${unitArg(`${key}=${value}`)}`),
    ...(keepAlive ? ["Restart=always", "RestartSec=10s"] : []),
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  return {
    path: join(home, ".config/systemd/user", `${label}.service`),
    label,
    program,
    supervisor,
    contents,
    marker,
  };
}

export const absoluteServicePath = (path: string) =>
  isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path);
const refuse = (unit: UserUnit, message: string) =>
  new Refusal({ message: `${unit.label}: ${message}` });

const existing = Effect.fn("userService.existing")(function* (unit: UserUnit, files: Workspace) {
  const before = yield* files.readText(unit.path);
  if (before !== null && !before.split("\n", 4).includes(unit.marker)) {
    return yield* refuse(unit, "the unit path already contains an unmanaged file.");
  }
  return before;
});

export const planUserUnit = Effect.fn("userService.plan")(function* (
  module: string,
  unit: UserUnit,
  files: Workspace,
) {
  yield* existing(unit, files);
  const fs = yield* FileSystem.FileSystem;
  if (
    !(yield* fs
      .exists(dirname(unit.path))
      .pipe(Effect.mapError(() => refuse(unit, "could not inspect the unit directory."))))
  ) {
    files.note(
      module,
      unit.label,
      "deferred",
      "run the install operation to create the user service directory",
    );
    return;
  }
  yield* files.propose(
    module,
    unit.path,
    unit.contents,
    `${unit.supervisor} user service definition`,
  );
});

export const installUserUnit = Effect.fn("userService.install")(function* (
  home: string,
  unit: UserUnit,
) {
  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* fileLock(`${home}/.local/state/machines/apply.lock`, { label: "Machines apply" });
      const fs = yield* FileSystem.FileSystem;
      const files = new Workspace();
      const before = yield* existing(unit, files);
      if (before === unit.contents) return;
      yield* fs
        .makeDirectory(dirname(unit.path), { recursive: true })
        .pipe(Effect.mapError(() => refuse(unit, "could not create the unit directory.")));
      const encoder = new TextEncoder();
      yield* writeFileAtomic(unit.path, encoder.encode(unit.contents), {
        expected: before === null ? null : encoder.encode(before),
      });
    }),
  );
  yield* Console.log(`${unit.label}: unit file installed.`);
});

export const supervisorCommand = Effect.fn("userService.command")(function* (
  supervisor: Supervisor,
  args: readonly string[],
) {
  const tool = supervisor === "launchd" ? "launchctl" : "systemctl";
  const result = yield* capture(
    ChildProcess.make(tool, [...(supervisor === "systemd" ? ["--user"] : []), ...args], {
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
    { timeout: "35 seconds" },
  ).pipe(
    Effect.mapError(
      () => new Refusal({ message: `${tool} could not complete the user service operation.` }),
    ),
  );
  return result.code === 0;
});

const gui = (label?: string) => `gui/${process.getuid?.()}${label ? `/${label}` : ""}`;
const systemdName = (unit: UserUnit) => `${unit.label}.service`;

export const launchAgentLoaded = (label: string) =>
  supervisorCommand("launchd", ["print", gui(label)]);
export const userUnitActive = (unit: UserUnit) =>
  unit.supervisor === "launchd"
    ? launchAgentLoaded(unit.label)
    : supervisorCommand("systemd", ["is-active", "--quiet", systemdName(unit)]);

export const requireInstalledUserUnit = Effect.fn("userService.requireInstalled")(function* (
  unit: UserUnit,
) {
  if ((yield* existing(unit, new Workspace())) !== unit.contents) {
    return yield* refuse(unit, "install or apply the reviewed unit before loading it.");
  }
  yield* Effect.tryPromise({
    try: () => access(unit.program, constants.X_OK),
    catch: () => refuse(unit, "the configured executable is missing or cannot be executed."),
  });
});

export const loadUserUnit = Effect.fn("userService.load")(function* (unit: UserUnit) {
  if (unit.supervisor === "launchd") {
    if (
      !(yield* launchAgentLoaded(unit.label)) &&
      !(yield* supervisorCommand("launchd", ["bootstrap", gui(), unit.path]))
    ) {
      return yield* refuse(unit, "launchd bootstrap failed. Inspect the user agent locally.");
    }
  } else {
    const reloaded = yield* supervisorCommand("systemd", ["daemon-reload"]);
    if (
      !reloaded ||
      !(yield* supervisorCommand("systemd", ["enable", "--now", systemdName(unit)]))
    ) {
      return yield* refuse(unit, "systemd could not enable or start the user unit.");
    }
  }
});

export const restartUserUnit = Effect.fn("userService.restart")(function* (unit: UserUnit) {
  const restarted =
    unit.supervisor === "launchd"
      ? yield* supervisorCommand("launchd", ["kickstart", "-k", gui(unit.label)])
      : yield* supervisorCommand("systemd", ["restart", systemdName(unit)]);
  if (!restarted) return yield* refuse(unit, "the user service restart failed.");
});
