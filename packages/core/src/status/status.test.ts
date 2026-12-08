import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import {
  applyCheck,
  check,
  declarationsCheck,
  diskCheck,
  dotfilesCheck,
  launchdScheduleCheck,
  needsAttention,
  overall,
  parseDf,
  syncCheck,
  systemdScheduleCheck,
  toolsCheck,
  type HostSnapshot,
  type Report,
} from "./checks.js";
import { notify, selectLocal } from "./command.js";
import { collectLocal, collectPeer } from "./probe.js";
import { renderHtml, renderText } from "./render.js";

const NOW = new Date("2026-11-24T03:00:00Z");
const nativeMise = Bun.which("mise");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const origin = { url: "https://example.invalid/history.git", branch: "main" };
const healthyHistory = {
  enabled: true,
  watcher: "running",
  unsaved: [],
  sync: {
    origin: origin.url,
    branch: "main",
    last_fetch: minutesAgo(5),
    declarations_changed: false,
  },
  health: { watcher: { last_reconcile: minutesAgo(2) } },
};
const roots: Array<string> = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const temp = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "machines-status-")));
  roots.push(root);
  return root;
};
const snapshot = (checks: HostSnapshot["checks"], host = "mac"): HostSnapshot => ({
  host,
  checkedAt: NOW.toISOString(),
  checks,
  versions: { mise: "2026.11.12" },
  disks: [],
  recent: [],
});

test("apply needs a fresh successful run and explains how to fix failures", () => {
  expect(
    applyCheck(
      [{ started_at: minutesAgo(5), status: "ok", exit_code: 0, duration_ms: 1200 }],
      NOW,
      "apply-setup",
    ).state,
  ).toBe("ok");
  const failed = applyCheck(
    [{ started_at: minutesAgo(5), status: "failed", exit_code: 1 }],
    NOW,
    "apply-setup",
  );
  expect(failed.state).toBe("attention");
  expect(failed.fix).toContain("mise -C ~ tasks log apply-setup");
  expect(
    applyCheck([{ started_at: minutesAgo(90), status: "ok", exit_code: 0 }], NOW, "x").state,
  ).toBe("attention");
  expect(
    applyCheck([{ started_at: minutesAgo(90), status: "ok", exit_code: 0 }], NOW, "x", 120).state,
  ).toBe("ok");
  expect(
    applyCheck(
      [
        { started_at: "2026-11-24T02:50:00Z", status: "ok", exit_code: 0 },
        { started_at: "2026-11-23T21:55:00-05:00", status: "failed", exit_code: 1 },
      ],
      NOW,
      "x",
    ).state,
  ).toBe("attention");
  expect(applyCheck([], NOW, "x").state).toBe("unknown");
  expect(() =>
    applyCheck([{ started_at: minutesAgo(-60), status: "ok", exit_code: 0 }], NOW, "x"),
  ).toThrow();
});

test("sync reports each native problem with a specific fix", () => {
  expect(syncCheck(healthyHistory, NOW, origin).state).toBe("ok");
  const moved = syncCheck(
    { ...healthyHistory, sync: { ...healthyHistory.sync, origin: "https://old.invalid/x.git" } },
    NOW,
    origin,
  );
  expect(moved.detail).toContain("unexpected sync origin/branch");
  expect(moved.fix).toContain("dot origin set --branch BRANCH URL");
  expect(moved.fix).not.toContain(origin.url);
  const blocked = syncCheck(
    {
      ...healthyHistory,
      sync: { ...healthyHistory.sync, last_error: "line 4 looks like a secret" },
    },
    NOW,
    origin,
  );
  expect(blocked.detail).toContain("secret-safety scan");
  expect(blocked.fix).toContain("allow_secret_values");
  const empty = {
    ...healthyHistory,
    unsaved: [],
    sync: { ...healthyHistory.sync, conflicts: [], pending_applications: [] },
    health: {
      watcher: { ...healthyHistory.health.watcher, consecutive_failures: 0, degraded: [] },
    },
  };
  expect(syncCheck(empty, NOW, origin).state).toBe("ok");
  expect(
    syncCheck(
      { ...empty, sync: { ...empty.sync, conflicts: [["a", "both modified"]] } },
      NOW,
      origin,
    ).detail,
  ).toContain("sync conflicts");
  const unverified = syncCheck(
    {
      ...healthyHistory,
      unsaved: null,
      sync: { ...healthyHistory.sync, conflicts: [["a", "both modified"]] },
    },
    NOW,
    origin,
  );
  expect(unverified.state).toBe("attention");
  expect(unverified.detail).toContain("sync conflicts");
  expect(unverified.detail).toContain("tracked changes unverified");
  const stale = syncCheck({ enabled: true, watcher: "stopped", sync: {} }, NOW);
  expect(stale.detail).toContain("history watcher not running");
  expect(stale.fix.split("\n").length).toBeGreaterThan(1);
});

test("sync freshness follows native history mode and the configured age limit", () => {
  const empty = { enabled: true, watcher: "not-declared", tracked_entries: 0, unsaved: null };
  expect(syncCheck(empty, NOW).state).toBe("ok");
  expect(syncCheck({ ...empty, enabled: false }, NOW).state).toBe("info");
  expect(syncCheck({ ...empty, unavailable: "store not readable" }, NOW).detail).toContain(
    "history unavailable",
  );
  const history = {
    ...healthyHistory,
    sync: { ...healthyHistory.sync, mode: "fetch-only", last_fetch: minutesAgo(90) },
  };
  expect(syncCheck(history, NOW, origin).detail).toContain("origin fetch stale/missing");
  expect(syncCheck(history, NOW, origin, 120).state).toBe("ok");
  expect(
    syncCheck(
      { ...history, watcher: "not-declared", sync: { ...history.sync, mode: "manual" } },
      NOW,
      origin,
    ).state,
  ).toBe("ok");
  expect(
    syncCheck(
      { ...history, sync: { ...history.sync, mode: "manual" }, health: { watcher: {} } },
      NOW,
      origin,
    ).detail,
  ).toContain("watcher heartbeat stale/missing");
});

test("declaration reminders are informational and never mask problems", () => {
  const reminder = declarationsCheck({ sync: { declarations_changed: true } });
  expect(reminder.state).toBe("info");
  expect(needsAttention(reminder)).toBe(false);
  expect(declarationsCheck({}).state).toBe("unknown");
  expect(overall(snapshot([check("Apply", "ok", "fine"), reminder]))).toBe("ok");
  expect(overall(snapshot([reminder, check("Tools", "unknown", "?")]))).toBe("attention");
  expect(overall(snapshot([]))).toBe("attention");
});

test("dotfile drift, missing tools, full disks and scheduler state", () => {
  expect(
    dotfilesCheck({
      files: [{ state: "applied" }, { state: "modified" }],
      edits: [],
      orphaned: [1],
    }).detail,
  ).toBe("2 entries need inspection");
  expect(toolsCheck({ a: [{ installed: true }], b: [{ installed: false }] }).state).toBe(
    "attention",
  );
  expect(toolsCheck({}).state).toBe("unknown");
  expect(diskCheck("Disk", 90, 80, 85).fix).toContain("mise -C ~ prune --dry-run");
  expect(diskCheck("Disk", 50, 400, 85).state).toBe("ok");
  expect(
    parseDf(
      "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 1000000 900000 100000 90% /\n",
    ),
  ).toEqual({ percent: 90, freeGib: 0 });
  // APFS: a volume using little space still reports its full shared container.
  expect(parseDf("h\n/dev/disk3s7 1000000 20000 100000 17% /dev\n").percent).toBe(90);
  expect(launchdScheduleCheck("\ttype = LaunchAgent\n\tlast exit code = 0", "dev.x")).toMatchObject(
    { name: "LaunchAgent", state: "ok", detail: "Apply LaunchAgent loaded" },
  );
  const failedAgent = launchdScheduleCheck(
    "\ttype = LaunchAgent\n\tlast exit code = 1",
    "dev.x",
    "mise -C /setup",
  );
  expect(failedAgent.state).toBe("attention");
  expect(failedAgent.fix).toContain("launchctl kickstart -k");
  expect(failedAgent.fix).toContain("mise -C /setup bootstrap --dry-run");
  expect(
    systemdScheduleCheck("LoadState=loaded\nActiveState=active\nUnitFileState=enabled", "t.timer")
      .state,
  ).toBe("ok");
  expect(
    systemdScheduleCheck("LoadState=loaded\nActiveState=inactive\nUnitFileState=enabled", "t.timer")
      .fix,
  ).toContain("enable --now t.timer");
});

test("the local host is the one declared for this operating system", () => {
  const options = {
    applyTask: "x",
    hosts: [
      { name: "mac", os: "darwin" as const },
      { name: "deb", os: "linux" as const, ssh: "deb" },
    ],
  };
  expect(selectLocal(options, "darwin")?.name).toBe("mac");
  expect(selectLocal(options, "linux")?.name).toBe("deb");
});

test("a shared config distinguishes hosts on the same OS by their hostname", () => {
  const first = { name: "First Mac", os: "darwin" as const, hostname: "first.local" };
  const second = {
    name: "Second Mac",
    os: "darwin" as const,
    hostname: "second.local",
    ssh: "second",
  };
  const options = { applyTask: "demo", hosts: [first, second] };
  expect(selectLocal(options, "darwin", "first.local")).toBe(first);
  expect(selectLocal(options, "darwin", "second.local")).toBe(second);
  expect(selectLocal(options, "darwin", "other.local")).toBeUndefined();
  expect(
    selectLocal(
      { ...options, hosts: [first, { ...second, hostname: first.hostname }] },
      "darwin",
      first.hostname,
    ),
  ).toBeUndefined();
});

test("local status decodes native replies before declaring checks healthy", async () => {
  const home = temp();
  const mise = join(home, "mise");
  // The fixture serves the same native command arguments as the real mise runner.
  writeFileSync(
    mise,
    '#!/bin/sh\ncase "$3" in\n  ls|dot|tasks) cat "$0.$3.json" ;;\n  *) echo "mise 2026.11.12" ;;\nesac\n',
    { mode: 0o755 },
  );
  const host = { name: "fixture", os: "darwin" as const };
  const context = { home, directory: home, mise, expand: (path: string) => path, now: () => NOW };
  const run = () =>
    Effect.runPromise(
      collectLocal({ applyTask: "demo", hosts: [host], origin }, host, context).pipe(
        Effect.provide(BunServices.layer),
      ),
    );
  writeFileSync(`${mise}.ls.json`, JSON.stringify({ jq: null }));
  writeFileSync(
    `${mise}.dot.json`,
    JSON.stringify({
      files: [],
      edits: [],
      history: { ...healthyHistory, sync: { ...healthyHistory.sync, conflicts: false } },
    }),
  );
  writeFileSync(
    `${mise}.tasks.json`,
    JSON.stringify([
      { started_at: minutesAgo(5), status: "ok", exit_code: 0, duration_ms: 100 },
      { started_at: "!", status: "failed", exit_code: 1, duration_ms: 100 },
    ]),
  );
  const malformed = await run();
  expect(
    malformed.checks.filter(check => check.state === "unknown").map(check => check.name),
  ).toEqual(["Apply", "Sync/dotfiles", "Tools"]);
  writeFileSync(`${mise}.ls.json`, JSON.stringify({ jq: [{ installed: true, version: "1.7.1" }] }));
  writeFileSync(
    `${mise}.tasks.json`,
    JSON.stringify([{ started_at: minutesAgo(5), status: "ok", exit_code: 0, duration_ms: 100 }]),
  );
  writeFileSync(
    `${mise}.dot.json`,
    JSON.stringify({ history: { ...healthyHistory, unsaved: null }, files: [], edits: [] }),
  );
  expect((await run()).checks.find(check => check.name === "Sync")).toMatchObject({
    state: "attention",
    detail: "tracked changes unverified",
  });
  writeFileSync(
    `${mise}.dot.json`,
    JSON.stringify({ history: healthyHistory, files: [], edits: [] }),
  );
  expect((await run()).checks.every(check => check.state === "ok")).toBe(true);
});

test("dashboard escapes data, leads with what to fix and focuses #attention", () => {
  const report: Report = {
    checkedAt: NOW.toISOString(),
    hosts: [
      snapshot([
        check("Disk", "attention", "<b>90%</b>", "df -h", "Run `mise prune`\nEmpty <Trash>"),
        check("Apply", "ok", "fine"),
      ]),
    ],
  };
  const html = renderHtml(report);
  expect(html).toContain('id="attention"');
  expect(html).toContain("Needs attention · 1");
  expect(html).toContain("<code>mise prune</code>");
  expect(html).toContain("Empty &lt;Trash&gt;");
  expect(html).not.toContain("<b>90%</b>");
  expect(html).toContain("location.hash==='#attention'");
  expect(renderText(report)).toContain("1. Run `mise prune`");
  expect(
    renderHtml({ checkedAt: NOW.toISOString(), hosts: [snapshot([check("Apply", "ok", "fine")])] }),
  ).toContain("Nothing needs attention");
});

test("notifications are clickable, deduplicated and announce recovery", async () => {
  const root = temp();
  const log = join(root, "notifier.log");
  const notifier = join(root, "terminal-notifier");
  writeFileSync(
    notifier,
    `#!/bin/sh\nprintf '%s\\n' "$@" >> ${JSON.stringify(log)}\nprintf '%s\\n' --- >> ${JSON.stringify(log)}\n`,
  );
  const mise = join(root, "mise");
  writeFileSync(mise, `#!/bin/sh\necho ${JSON.stringify(notifier)}\n`);
  chmodSync(notifier, 0o755);
  chmodSync(mise, 0o755);
  const context = {
    home: root,
    directory: root,
    mise,
    expand: (path: string) => path,
    now: () => NOW,
  };
  const state = join(root, "state.json");
  const page = join(root, "out dir", "machine-health.html");
  const broken: Report = {
    checkedAt: NOW.toISOString(),
    hosts: [snapshot([check("Disk", "attention", "full")])],
  };
  const fixed: Report = {
    checkedAt: NOW.toISOString(),
    hosts: [snapshot([check("Disk", "ok", "fine")])],
  };
  const send = (report: Report) =>
    Effect.runPromise(notify(report, state, page, context).pipe(Effect.provide(BunServices.layer)));
  expect(await send(broken)).toBe("sent");
  expect(await send(broken)).toBe("unchanged");
  expect(await send(fixed)).toBe("sent");
  const calls = readFileSync(log, "utf8")
    .split("---\n")
    .filter(Boolean)
    .map(call => call.trim().split("\n"));
  expect(calls).toHaveLength(2);
  expect(calls[0]![calls[0]!.indexOf("-open") + 1]).toBe(`file://${encodeURI(page)}#attention`);
  expect(calls[1]![calls[1]!.indexOf("-open") + 1]).toBe(`file://${encodeURI(page)}`);
  expect(calls[1]![calls[1]!.indexOf("-message") + 1]).toContain("recovered");
});

test("machines status runs from a config, writes the dashboard and succeeds while reporting problems", () => {
  const root = temp();
  const config = join(root, "machines.config.ts");
  const declarations = `
    status: { applyTask: "nonexistent-task", hosts: [
      { name: "this host", os: "darwin", disks: [{ path: "~", label: "Home disk", threshold: 101 }] },
      { name: "this host", os: "linux", disks: [{ path: "~", label: "Home disk", threshold: 101 }] },
    ] },
    homes: { "studio/codex": { harness: "codex", path: "~/profile", scope: "studio" } },
    modules: { codex: { scopes: {}, gatewayCatalogs: { homes: ["studio/codex"] } } },
  `;
  writeFileSync(config, `export default {${declarations}};`);
  const state = join(root, "custom-state");
  writeFileSync(
    join(root, "mise"),
    `#!/bin/sh
[ "$1" = "--version" ] && [ "$MISE_STATE_DIR" = ${JSON.stringify(state)} ] || exit 1
echo "mise 9.8.7"
`,
    { mode: 0o755 },
  );
  const main = join(import.meta.dir, "../../../cli/src/main.ts");
  const run = (...args: Array<string>) =>
    Bun.spawnSync([process.execPath, main, "status", "--local", ...args], {
      cwd: root,
      env: { PATH: `${root}:/usr/bin:/bin`, HOME: root, MISE_STATE_DIR: state },
      timeout: 60_000,
    });
  const plain = run("--json");
  const report = JSON.parse(plain.stdout.toString()) as HostSnapshot;
  expect(report.host).toBe("this host");
  expect(report.versions.mise).toBe("9.8.7");
  expect(report.checks.find(item => item.name === "Home disk")?.state).toBe("ok");
  expect(report.checks.find(item => item.name === "Apply")?.state).not.toBe("ok");
  expect(
    report.checks.find(item => item.name === "Codex studio/codex gateway catalog")?.state,
  ).toBe("info");
  expect(plain.exitCode).toBe(1);
  const published = run("--dashboard", "out");
  expect(published.exitCode).toBe(0);
  expect(readFileSync(join(root, "out/machine-health.html"), "utf8")).toContain("Needs attention");

  writeFileSync(join(root, "custom-mise"), '#!/bin/sh\necho "mise 8.7.6"\n', { mode: 0o755 });
  writeFileSync(
    config,
    `export default {bootstrap: {executable: "~/custom-mise"},${declarations}};`,
  );
  const overridden = JSON.parse(run("--json").stdout.toString()) as HostSnapshot;
  expect(overridden.versions.mise).toBe("8.7.6");
});

test.skipIf(!nativeMise)(
  "status reads the configured mise project outside the home directory",
  () => {
    const root = temp();
    const home = join(root, "home");
    const directory = join(root, "separate setup");
    mkdirSync(home);
    mkdirSync(directory);
    writeFileSync(join(directory, "greeting.txt"), "Hello\n");
    writeFileSync(
      join(directory, "mise.toml"),
      `[tasks.apply-setup]
run = "true"

[dotfiles."~/greeting.txt"]
source = "greeting.txt"
mode = "copy"

[tools]
jq = "1.7.1"
`,
    );
    writeFileSync(
      join(root, "machines.config.toml"),
      `[bootstrap]
directory = "separate setup"

[status]
applyTask = "apply-setup"

[[status.hosts]]
name = "Fixture"
os = ${JSON.stringify(process.platform)}
disks = [{ path = "~", label = "Home disk", threshold = 101 }]
`,
    );
    const env = {
      HOME: home,
      PATH: `${dirname(nativeMise!)}:/usr/bin:/bin`,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "data"),
      MISE_STATE_DIR: join(root, "state"),
      MISE_SYSTEM_CONFIG_DIR: join(root, "system"),
      MISE_CEILING_PATHS: root,
      MISE_TRUSTED_CONFIG_PATHS: directory,
      MISE_TASK_LOGS: "1",
      MISE_AUTO_INSTALL: "0",
    };
    const run = (args: string[]) => Bun.spawnSync(args, { cwd: root, env, timeout: 20_000 });
    const task = run([nativeMise!, "-C", directory, "run", "--skip-tools", "apply-setup"]);
    expect(task.exitCode).toBe(0);
    const main = join(import.meta.dir, "../../../cli/src/main.ts");
    const status = run([process.execPath, main, "status", "--local", "--json"]);
    expect(status.exitCode).toBe(1);
    const report = JSON.parse(status.stdout.toString()) as HostSnapshot;
    const check = (name: string) => report.checks.find(item => item.name === name);
    expect(check("Apply")?.state).toBe("ok");
    expect(report.recent.map(item => item.status)).toEqual(["ok"]);
    expect(check("Dotfiles")).toMatchObject({
      state: "attention",
      action: `mise -C '${directory}' dot status`,
    });
    expect(check("Dotfiles")?.fix).toContain(`mise -C '${directory}' dot apply PATH`);
    expect(check("Tools")).toMatchObject({
      state: "attention",
      action: `mise -C '${directory}' install`,
    });
    expect(check("Home disk")?.state).toBe("ok");
    expect(report.disks.map(item => item.path)).toEqual(["~"]);
    expect(existsSync(join(home, "greeting.txt"))).toBe(false);
  },
);

test("a peer that needs attention is reported, not shown as unreachable", async () => {
  const root = temp();
  const peerReport = JSON.stringify(
    snapshot([check("Reboot", "attention", "OS reports reboot required")], "peer"),
  );
  const ssh = join(root, "ssh");
  writeFileSync(
    ssh,
    `#!/bin/sh\nfor arg; do :; done\nprintf '%s' "$arg" > "$0.command"\nprintf '%s' ${JSON.stringify(peerReport)}\nexit 1\n`,
  );
  chmodSync(ssh, 0o755);
  const context = {
    home: root,
    directory: root,
    mise: "/usr/bin/false",
    expand: (path: string) => path,
    now: () => NOW,
  };
  const options = { applyTask: "x", hosts: [{ name: "peer", os: "linux" as const, ssh: "peer" }] };
  const previous = process.env.PATH;
  process.env.PATH = `${root}:${previous}`;
  try {
    const run = (peerOptions: typeof options & { peerCommand?: string } = options) =>
      Effect.runPromise(
        collectPeer(peerOptions, options.hosts[0]!, context).pipe(
          Effect.provide(BunServices.layer),
        ),
      );
    const result = await run();
    expect(result.checks.map(item => item.name)).toEqual(["Reboot"]);
    expect(readFileSync(`${ssh}.command`, "utf8")).toBe("machines status --local --json");
    await run({ ...options, peerCommand: "mise exec -- machines" });
    expect(readFileSync(`${ssh}.command`, "utf8")).toBe(
      "mise exec -- machines status --local --json",
    );
  } finally {
    process.env.PATH = previous;
  }
});
