import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SourceReadFailure } from "./errors.js";
import { resolveHomes, skillLayout } from "./harness.js";
import {
  collectInventory,
  collectProjectPlan,
  inventory as inspectInventory,
  InventorySources,
} from "./project-inventory.js";
import { BunServices } from "@effect/platform-bun";

const inventory = (input: Parameters<typeof inspectInventory>[0]) =>
  Effect.runPromise(inspectInventory(input).pipe(Effect.provide(BunServices.layer)));

type Readers = {
  home: string;
  host?: string;
  readSkillHome?: () => unknown;
  readSkillIntent?: () => unknown;
  readT3?: () => unknown;
  skillHomeFailure?: SourceReadFailure;
};
function collect(
  selection: Pick<Parameters<typeof collectInventory>[0], "checkout" | "config" | "machine">,
  { home, host, readSkillHome, readSkillIntent, readT3, skillHomeFailure }: Readers,
) {
  const wrap = (reader?: () => unknown) =>
    reader &&
    (() =>
      Effect.tryPromise({
        try: async () => reader(),
        catch: () => new SourceReadFailure(),
      }));
  const sources = Layer.succeed(InventorySources, {
    readSkillHome: skillHomeFailure ? () => Effect.fail(skillHomeFailure) : wrap(readSkillHome),
    readSkillIntent: wrap(readSkillIntent),
    readT3: wrap(readT3),
  });
  return Effect.runPromise(
    collectInventory({ ...selection, home, host }).pipe(
      Effect.provide(Layer.merge(BunServices.layer, sources)),
    ),
  );
}

type Harness = Awaited<ReturnType<typeof inventory>>["t3"]["harnesses"][number];
function cachedSkills(harness: Harness) {
  if (harness.discovery.state !== "cached") throw new Error("Expected cached discovery");
  return harness.discovery.skills;
}

const roots: string[] = [];
const gitSettings = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const originalSettings = Object.fromEntries(
  Object.keys(gitSettings).map(key => [key, process.env[key]]),
);
beforeEach(() => Object.assign(process.env, gitSettings));
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const [key, value] of Object.entries(originalSettings)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

// Fixtures must never reach the repository that runs the tests, even from a package-local
// `bun test` that skips the root preload. These are Git's repository-local variables
// (`git rev-parse --local-env-vars`); hooks export GIT_DIR.
const repositoryLocal =
  /^GIT_(?:ALTERNATE_OBJECT_DIRECTORIES|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|OBJECT_DIRECTORY|DIR|WORK_TREE|IMPLICIT_WORK_TREE|GRAFT_FILE|INDEX_FILE|NO_REPLACE_OBJECTS|REPLACE_REF_BASE|PREFIX|SHALLOW_FILE|COMMON_DIR)$/;
const fixtureEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !repositoryLocal.test(name)));

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: fixtureEnv(),
  });
}

function write(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "project-inventory-")));
  roots.push(home);
  const checkout = join(home, "source checkout"),
    worktree = join(home, "task checkout");
  mkdirSync(checkout);
  git(checkout, "init", "-q");
  git(
    checkout,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
  git(checkout, "remote", "add", "origin", "git@github.com:Garden-Tools/sprout.git");
  git(checkout, "worktree", "add", "--detach", worktree);
  const independent = join(home, "second clone");
  mkdirSync(independent);
  git(independent, "init", "-q");
  git(independent, "remote", "add", "origin", "https://github.com/garden-tools/sprout.git");
  const config = join(home, "workstation.json");
  write(config, "opaque declaration read by the adapter only");
  const global = join(home, "studios/one/skills/checklist");
  const style = join(worktree, ".agents/skills/style");
  const newTask = join(worktree, ".agents/skills/new-task");
  const existing = join(worktree, ".agents/skills/existing");
  const backing = join(home, "managed/style");
  const common = join(checkout, ".git"),
    exclude = join(common, "info/exclude");
  const scope = {
    id: "garden",
    kind: "organization",
    match: "github.com/garden-tools",
    origin: "github.com/garden-tools/sprout",
  };
  type Location = {
    cwd: string;
    relative: string;
    common: string;
    exclude: string;
    pattern: string;
    scope: typeof scope;
  };
  const globalPlacement = {
    destination: global,
    entry: "checklist",
    folder: "checklist",
    profile: "studio",
    provider: "codex",
    target: "studio-codex",
    project: null as Location | null,
  };
  const intent = {
    version: 1,
    state: "configured",
    machine: "workstation",
    enrollment: "enrolled",
    catalogRevision: "a".repeat(40),
    bindings: [{ id: "sprout", path: checkout, common, scope, worktrees: [checkout, worktree] }],
    placements: [
      globalPlacement,
      ...[checkout, worktree].flatMap(cwd =>
        ["style", "new-task", "existing"].map(folder => {
          const relative = `.agents/skills/${folder}`;
          return {
            destination: join(cwd, relative),
            entry: folder,
            folder,
            profile: "shared",
            provider: "agents",
            target: "sprout-agents",
            project: { cwd, relative, common, exclude, pattern: `/${relative}`, scope },
          };
        }),
      ),
    ],
  };
  write(join(backing, "SKILL.md"), "## Local policy\n");
  write(join(existing, "SKILL.md"), "## Unmanaged\n");
  symlinkSync(backing, style);
  write(exclude, "/.agents/skills/style\n");
  const status = {
    version: 1,
    checkedAt: "2026-01-01",
    interrupted: [],
    state: {
      machine: "workstation",
      paths: {
        [global]: {
          entry: "checklist",
          target: "studio-codex",
          profile: "studio",
          provider: "codex",
          link: join(home, "managed/checklist"),
        },
        [style]: {
          entry: "style",
          target: "sprout-agents",
          profile: "shared",
          provider: "agents",
          project: { cwd: worktree, scope: { ...scope } },
          link: backing,
        },
      } as Record<
        string,
        {
          entry: string;
          target: string;
          profile: string;
          provider: string;
          link: string;
          project?: {
            cwd: string;
            scope?: { id: string; kind: string; match: string; origin: string };
          };
        } | null
      >,
    },
    observations: { [global]: { state: "aligned" }, [style]: { state: "aligned" } } as Record<
      string,
      { state: string }
    >,
    bootstrap: { machine: "workstation", configuration: config, hash: "" },
  };
  const t3 = {
    environmentId: "neutral-environment",
    projects: [
      { id: "sprout", workspaceRoot: checkout },
      { id: "same-origin-but-not-this-checkout", workspaceRoot: independent },
    ],
    instances: {
      "studio-one": { config: { homePath: join(home, "studios/one") } },
      "client-team": { config: { homePath: join(home, "client/team") } },
    },
    providers: [
      {
        instanceId: "studio-one",
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        workspaceSnapshots: [
          { cwd: checkout, checkedAt: "2026-01-02", skills: [{ name: "not-this-checkout" }] },
          {
            cwd: worktree,
            checkedAt: "2026-01-01",
            skills: [
              { name: "style", path: join(backing, "SKILL.md"), scope: "project", enabled: true },
              {
                name: "existing",
                path: join(existing, "SKILL.md"),
                scope: "project",
                enabled: true,
                description: "not reported",
              },
            ],
          },
        ],
      },
      { instanceId: "client-team", driver: "codex", enabled: true, installed: false },
    ],
  };
  return {
    home,
    worktree,
    checkout,
    independent,
    config,
    global,
    style,
    newTask,
    existing,
    exclude,
    status,
    t3,
    intent,
    globalPlacement,
  };
}

test("joins worktrees, registered projects, named harnesses, and placement evidence without writes", async () => {
  const data = fixture();
  const { home, worktree, checkout, config, status, t3, exclude, intent } = data;
  const before = [config, exclude].map(path => readFileSync(path, "utf8"));
  const gitBefore = git(worktree, "status", "--porcelain");
  const report = await inventory({
    home,
    checkout: worktree,
    host: "fixture-laptop",
    status,
    intent,
    t3,
  });
  expect(report.project.origin).toBe("github.com/garden-tools/sprout");
  expect(report.project.worktrees.map(tree => tree.path).sort()).toEqual(
    [checkout, worktree].sort(),
  );
  expect(report.t3.projects).toEqual([{ id: "sprout", state: "registered", path: checkout }]);
  expect(report.skillHome.enrollment).toBe("enrolled");
  expect(report.skillHome.projectPolicy).toBe("configured");
  const placements = Object.fromEntries(
    report.skillHome.placements.map(row => [row.destination, row]),
  );
  expect(placements[data.global]).toMatchObject({ state: "aligned", profile: "studio" });
  expect(placements[data.style]).toMatchObject({
    state: "aligned",
    gitVisibility: "ignored",
    profile: "shared",
    scope: { kind: "organization", id: "garden" },
  });
  expect(placements[data.newTask].state).toBe("drift");
  expect(placements[data.existing].state).toBe("unmanaged");
  const [studio, client] = report.t3.harnesses;
  expect(studio.candidatePlacements).toContain(data.global);
  expect(client.candidatePlacements).not.toContain(data.global);
  expect(studio.candidatePlacements).toContain(data.style);
  expect(client.candidatePlacements).toContain(data.style);
  expect(client).toMatchObject({ state: "unavailable", discovery: { state: "unavailable" } });
  expect(cachedSkills(studio).map(skill => [skill.name, skill.managedDestination])).toEqual([
    ["style", data.style],
    ["existing", null],
  ]);
  expect(cachedSkills(studio)[1]).not.toHaveProperty("description");
  expect([config, exclude].map(path => readFileSync(path, "utf8"))).toEqual(before);
  expect(git(worktree, "status", "--porcelain")).toBe(gitBefore);
});

test("distinguishes no enrollment, unavailable inventory, and a refused scope", async () => {
  const { home, worktree, independent, status, t3, intent } = fixture();
  const unconfigured = await inventory({ home, checkout: independent, status, intent, t3 });
  expect(unconfigured.skillHome.projectPolicy).toBe("not-configured");
  expect(unconfigured.t3.projects[0].id).toBe("same-origin-but-not-this-checkout");
  expect(
    (await inventory({ home, checkout: worktree, intent: { version: 1, state: "not-configured" } }))
      .skillHome.state,
  ).toBe("not-configured");
  const unavailable = await inventory({ home, checkout: worktree, intent });
  expect(unavailable.skillHome.projectPolicy).toBe("configured");
  expect(unavailable.skillHome.placements.every(row => row.state === "unavailable")).toBe(true);
  expect(unavailable.t3.state).toBe("unavailable");
  const refused = await inventory({
    home,
    checkout: worktree,
    status,
    intentIssue: "command-failed",
  });
  expect(refused.skillHome).toMatchObject({
    projectPolicy: "unavailable",
    reason: "command-failed",
    projectBindings: [],
  });
  expect(refused.skillHome.placements.find(row => row.entry === "style")?.state).toBe(
    "observed-only",
  );
  expect(refused.skillHome.placements.some(row => row.entry === "new-task")).toBe(false);
});

test("reports changed enrollment and ineffective excludes without repairing them", async () => {
  const { home, worktree, status, exclude, intent, style } = fixture();
  write(exclude, "");
  intent.enrollment = "changed";
  const report = await inventory({ home, checkout: worktree, status, intent });
  expect(report.skillHome.enrollment).toBe("changed");
  expect(report.skillHome.placements.find(row => row.destination === style)).toMatchObject({
    state: "drift",
    gitVisibility: "unignored",
  });
  expect(readFileSync(exclude, "utf8")).toBe("");
  await expect(inventory({ home, checkout: join(worktree, ".agents"), status })).rejects.toThrow(
    "Git checkout root",
  );
});

test("the same command works without adapters or with an independent installation", async () => {
  const { home, checkout, config, status, intent, t3 } = fixture();
  const standalone = await collect(
    { checkout, config, machine: "workstation" },
    { home, host: "neutral" },
  );
  expect(standalone.t3.state).toBe("unavailable");
  expect(standalone.skillHome.projectPolicy).toBe("unavailable");
  expect(standalone.skillHome.observation.state).toBe("unavailable");

  const report = await collect(
    { checkout },
    {
      home,
      host: "neutral",
      readSkillHome: () => status,
      readSkillIntent: () => intent,
      readT3: async () => t3,
    },
  );
  expect(report.t3.environmentId).toBe("neutral-environment");
  expect(report.skillHome.enrollment).toBe("enrolled");

  const unavailable = await collect(
    { checkout },
    {
      home,
      host: "neutral",
      readSkillHome: () => status,
      readSkillIntent: () => intent,
      readT3: () => {
        throw new Error("stopped");
      },
    },
  );
  expect(unavailable.t3.state).toBe("unavailable");
  expect(unavailable.skillHome.enrollment).toBe("enrolled");
});

test("validates the exact checkout before reading integrations", async () => {
  const { home, checkout } = fixture();
  const worktree = join(home, "trailing space ");
  const alias = join(home, "checkout alias");
  git(checkout, "worktree", "add", "--detach", worktree);
  symlinkSync(worktree, alias);
  const calls: string[] = [];
  const options = {
    home,
    readSkillHome: () => calls.push("skills"),
    readT3: () => calls.push("t3"),
  };
  await expect(collect({ checkout: home }, options)).rejects.toThrow("Git checkout root");
  expect(calls).toEqual([]);
  const report = await collect({ checkout: alias }, options);
  expect(report.project.checkout).toBe(worktree);
  expect(report.project.worktrees).toContainEqual({ path: worktree, available: true });
  expect(calls).toEqual(["skills", "t3"]);
});

test("project plan reads only intent and reports Git visibility across one worktree group", async () => {
  const { home, checkout, worktree, independent, config, intent, exclude } = fixture();
  const before = readFileSync(exclude, "utf8");
  const tracked = join(checkout, ".agents/skills/new-task/SKILL.md");
  write(tracked, "tracked");
  git(checkout, "add", "--", tracked);
  const sources = Layer.succeed(InventorySources, {
    readSkillHome: () => Effect.die("plan must not read receipts"),
    readT3: () => Effect.die("plan must not read T3"),
    readSkillIntent: (selectedHome, draft) =>
      Effect.sync(() => {
        expect(selectedHome).toBe(home);
        expect(draft).toEqual({ config, machine: "workstation" });
        return intent;
      }),
  });
  const run = (checkout: string) =>
    Effect.runPromise(
      collectProjectPlan({ home, checkout, config, machine: "workstation" }).pipe(
        Effect.provide(Layer.merge(BunServices.layer, sources)),
      ),
    );
  const preview = await run(worktree);
  expect(preview).toMatchObject({
    kind: "preview-only",
    projectPolicy: "configured",
    project: { checkout: worktree },
  });
  expect(preview.placements).toHaveLength(6);
  expect(
    preview.placements
      .filter(row => row.entry === "new-task")
      .map(row => [row.project?.cwd, row.gitVisibility]),
  ).toEqual([
    [checkout, "tracked"],
    [worktree, "unignored"],
  ]);
  expect(preview.placements.find(row => row.entry === "style")).toMatchObject({
    gitVisibility: "ignored",
    project: { exclude, pattern: "/.agents/skills/style" },
  });
  expect((await run(independent)).placements).toEqual([]);
  expect(readFileSync(exclude, "utf8")).toBe(before);
});

test("reconciles only receipts from the selected machine and checkout", async () => {
  const { home, worktree, checkout, status, style, t3, intent } = fixture();
  const inspect = () => inventory({ home, checkout: worktree, status, t3, intent });
  status.state.paths[style]!.project!.cwd = checkout;
  let report = await inspect();
  expect(report.skillHome.placements.find(row => row.destination === style)).toMatchObject({
    state: "unmanaged",
    owned: false,
  });
  expect(cachedSkills(report.t3.harnesses[0])[0].managedDestination).toBeNull();

  status.state.machine = "different-host";
  report = await inspect();
  expect(report.skillHome.placements.every(row => row.state === "unavailable" && !row.owned)).toBe(
    true,
  );

  status.state.paths[style] = null;
  report = await inspect();
  expect(report.skillHome.observation.state).toBe("unavailable");
  expect(report.skillHome.projectPolicy).toBe("configured");
  expect(report.t3.state).toBe("available");
});

test("attributes backing paths by harness and never guesses between matching receipts", async () => {
  const { home, worktree, global, status, t3, intent, globalPlacement } = fixture();
  const teamPlacement = join(home, "client/team/skills/checklist");
  const studioSecond = join(home, "studios/one/skills/alternate");
  const receipt = status.state.paths[global]!;
  const backing = join(receipt.link, "SKILL.md");
  intent.placements.push({
    ...globalPlacement,
    destination: teamPlacement,
    target: "team-codex",
    profile: "team",
  });
  status.state.paths[teamPlacement] = { ...receipt, target: "team-codex", profile: "team" };
  status.observations[teamPlacement] = { state: "aligned" };

  const snapshot = {
    cwd: worktree,
    checkedAt: "2026-01-03",
    skills: [{ name: "checklist", path: backing }],
  };
  t3.providers.forEach(provider => {
    provider.workspaceSnapshots = [snapshot];
  });
  const inspect = async () =>
    (await inventory({ home, checkout: worktree, status, intent, t3 })).t3.harnesses;
  expect((await inspect()).map(harness => cachedSkills(harness)[0].managedDestination)).toEqual([
    global,
    teamPlacement,
  ]);

  intent.placements.push({ ...globalPlacement, destination: studioSecond, folder: "alternate" });
  status.state.paths[studioSecond] = { ...receipt };
  status.observations[studioSecond] = { state: "aligned" };
  snapshot.skills.push({ name: "alternate", path: join(studioSecond, "SKILL.md") });
  expect(cachedSkills((await inspect())[0]).map(skill => skill.managedDestination)).toEqual([
    null,
    studioSecond,
  ]);

  t3.providers[1].workspaceSnapshots = [{ ...snapshot, skills: [] }];
  expect((await inspect())[1].discovery).toMatchObject({ state: "cached", skills: [] });
  t3.providers[1].workspaceSnapshots = [
    { ...snapshot, skills: {} as unknown as typeof snapshot.skills },
  ];
  expect((await inspect())[1].discovery).toEqual({ state: "unavailable" });
});

test("a changed project scope is drift even when the deployed tree and destination still match", async () => {
  const { home, worktree, status, style, intent } = fixture();
  const report = async () =>
    (await inventory({ home, checkout: worktree, status, intent })).skillHome;
  const placement = async () => (await report()).placements.find(row => row.destination === style);
  const declaration = intent.bindings[0].scope;
  declaration.kind = "repository";
  declaration.match = "github.com/garden-tools/sprout";
  expect((await report()).projectPolicy).toBe("configured");
  expect(await placement()).toMatchObject({
    state: "drift",
    reason: "scope-mismatch",
    owned: true,
    observed: "aligned",
  });
  const receipt = status.state.paths[style]!.project!;
  receipt.scope!.kind = declaration.kind;
  receipt.scope!.match = declaration.match;
  expect((await placement())?.state).toBe("aligned");
  receipt.scope!.origin = "github.com/garden-tools/elsewhere";
  expect(await placement()).toMatchObject({ state: "drift", reason: "scope-mismatch" });
  delete receipt.scope;
  expect(await placement()).toMatchObject({ state: "drift", reason: "scope-mismatch" });
});

test("explains unavailable observations without exposing adapter errors", async () => {
  const { home, worktree, config, status, intent } = fixture();
  const selection = { checkout: worktree, config, machine: "workstation" };
  const missing = await collect(selection, { home });
  expect(missing.skillHome.observation.reason).toBe("not-connected");
  expect(missing.t3.reason).toBe("not-connected");
  const failed = await collect(selection, {
    home,
    readSkillHome: () => {
      throw new Error("private native error");
    },
    readSkillIntent: () => intent,
    readT3: () => ({ version: "unknown" }),
  });
  expect(JSON.stringify(failed)).not.toContain("private native error");
  expect(failed.skillHome.observation.reason).toBe("read-failed");
  expect(failed.skillHome.projectPolicy).toBe("configured");
  expect(failed.t3.reason).toBe("invalid-response");
  const bounded = await collect(selection, {
    home,
    skillHomeFailure: new SourceReadFailure({ reason: "output-too-large" }),
    readT3: () => null,
  });
  expect(bounded.skillHome.observation.reason).toBe("output-too-large");
  expect(bounded.t3.reason).toBe("no-response");
  const empty = await collect(selection, { home, readSkillHome: () => status, readT3: () => null });
  expect(empty.skillHome.observation.state).toBe("available");
  expect(empty.t3.reason).toBe("no-response");
});

test("preserves safe Git failure reasons without reporting failed probes as absent or unignored", async () => {
  const { home, worktree, intent, status, t3 } = fixture();
  const selection = { home, checkout: worktree, intent, status, t3 };
  const inspect = (replacements: Record<string, ChildProcess.Command>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const native = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawner = ChildProcessSpawner.make(command =>
          native.spawn(
            ChildProcess.isStandardCommand(command) &&
              command.command === "git" &&
              typeof command.args[2] === "string"
              ? (replacements[command.args[2]] ?? command)
              : command,
          ),
        );
        return yield* inspectInventory(selection).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
      }).pipe(Effect.provide(BunServices.layer)),
    );
  const nonzero = ChildProcess.make(process.execPath, ["-e", "process.exit(7)"]);
  const missing = ChildProcess.make(join(home, "missing-git"));
  const failed = await inspect({ remote: nonzero, "check-ignore": nonzero });
  expect(failed.project).toMatchObject({ origin: null, originIssue: "command-failed" });
  expect(failed.skillHome.placements.find(placement => placement.entry === "style")).toMatchObject({
    gitVisibility: "unavailable",
    gitIssue: "command-failed",
    state: "unavailable",
  });
  expect((await inspect({ remote: missing })).project.originIssue).toBe("missing-executable");
  await expect(inspect({ worktree: missing })).rejects.toThrow(
    "Could not read the Git worktree list (missing-executable).",
  );
});

test("a standalone Machines launcher routes commands with installation options", () => {
  const { home, worktree, status, intent } = fixture();
  const launcher = join(home, "machines.ts");
  write(
    launcher,
    `import { runMachines } from ${JSON.stringify(new URL("./machines.ts", import.meta.url).href)};
import { InventorySources } from ${JSON.stringify(new URL("./project-inventory.ts", import.meta.url).href)};
import { Effect, Layer } from ${JSON.stringify(import.meta.resolve("effect"))};
runMachines(process.argv.slice(2), { bootstrap: { directory: ${JSON.stringify(home)}, scopes: { routine: 'task' }, defaultScope: 'routine' }, inventory: Layer.succeed(InventorySources, { readSkillHome: () => Effect.succeed(${JSON.stringify(status)}), readSkillIntent: () => Effect.succeed(${JSON.stringify(intent)}) }) });`,
  );
  const run = (...args: string[]) => Bun.spawnSync([process.execPath, launcher, ...args]);
  expect(run("--help").stdout.toString()).toContain("project-inventory");
  expect(JSON.parse(run("skill-layout").stdout.toString())).toEqual({
    shared: [],
    project: [],
    linkAuthoritySettings: [],
    unsupported: [],
  });
  expect(JSON.parse(run("bootstrap", "describe").stdout.toString()).selection).toEqual({
    kind: "named",
    name: "routine",
    parts: "task",
  });
  const report = JSON.parse(run("project-inventory", "--checkout", worktree).stdout.toString());
  expect(report.skillHome.enrollment).toBe("enrolled");
  expect(JSON.parse(run("project-plan", "--checkout", worktree).stdout.toString()).kind).toBe(
    "preview-only",
  );
  expect(run("project-inventory", "--checkout", worktree, "--config", "draft.json").exitCode).toBe(
    1,
  );
  expect(run("unknown").exitCode).toBe(1);
});

test("skill discovery deduplicates shared project roots across configured harnesses", async () => {
  const { home, worktree, status, t3, intent, style } = fixture();
  const homes = resolveHomes(
    {
      "studio/codex": { harness: "codex", scope: "studio", path: join(home, "codex") },
      "work/fx": { harness: "fx", scope: "work", path: join(home, "fx") },
      "work/claude": { harness: "claude", scope: "work", path: join(home, "claude") },
      "work/cursor": { harness: "cursor", scope: "work", path: join(home, "cursor") },
      "studio/grok": { harness: "grok", scope: "studio", path: join(home, ".grok") },
      "work/antigravity": {
        harness: "antigravity",
        scope: "work",
        path: join(home, "antigravity"),
      },
      "work/unknown": { harness: "other", scope: "work", path: join(home, "other") },
    },
    path => path,
  );
  expect(skillLayout(home, homes)).toEqual({
    project: [
      { provider: "agents", relativeRoot: ".agents/skills" },
      { provider: "claude", relativeRoot: ".claude/skills" },
    ],
    shared: [
      ".agents/skills",
      ".gemini/config/skills",
      ".grok/skills",
      "claude/skills",
      "fx/.fx/skills",
    ].map(root => join(home, root)),
    linkAuthoritySettings: [join(home, "fx/.fx/settings.json")],
    unsupported: ["work/unknown"],
  });
  t3.providers.push({ instanceId: "work-fx", driver: "fx", installed: true, enabled: true });
  const { t3: report } = await inventory({ home, checkout: worktree, status, t3, intent });
  expect(report.harnesses.find(row => row.id === "work-fx")?.candidatePlacements).toContain(style);
});
