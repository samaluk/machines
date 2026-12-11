import { Effect, Option, Path, Schema } from "effect";
import type { Checkout } from "./checkout.js";
import { skillDiscovery } from "./harness.js";
import { DiscoveredSkills, T3Status, WorkspaceSnapshot } from "./inventory-schema.js";
import type { SkillPlacements } from "./skill-home-inventory.js";

const snapshotsSchema = Schema.Array(Schema.Unknown);

function matchesHarness(
  paths: Path.Path,
  project: Checkout["project"],
  row: SkillPlacements[number],
  driver: string | null | undefined,
  home: string | null,
  userHome: string,
) {
  const harness = driver === "claudeAgent" ? "claude" : (driver ?? "");
  const layout = skillDiscovery(harness);
  if (!layout) return false;
  const root = paths.dirname(row.destination);
  if (row.scope.kind === "global") {
    if (row.provider === "agents")
      return layout.shared === "user" && root === paths.join(userHome, layout.user);
    return (
      row.provider === harness &&
      home !== null &&
      layout.home !== undefined &&
      root === paths.join(home, layout.home)
    );
  }
  if (row.provider !== "agents") return row.provider === harness;
  return (
    layout.project?.provider === "agents" &&
    root === paths.join(project.checkout, layout.project.relativeRoot)
  );
}

const discoveryFor = Effect.fn("t3.discovery")(function* (
  { project, registeredPath }: Checkout,
  rawSnapshots: unknown,
  candidates: string[],
  exactPaths: Map<string, string>,
  ownedSkillPaths: ReadonlyMap<string, string | null>,
) {
  const snapshots = Option.getOrElse(
    Schema.decodeUnknownOption(snapshotsSchema)(rawSnapshots),
    () => [],
  );
  const valid = snapshots.flatMap(raw =>
    Option.toArray(Schema.decodeUnknownOption(WorkspaceSnapshot)(raw)),
  );
  const local = yield* Effect.filter(
    valid,
    snapshot => registeredPath(snapshot.cwd).pipe(Effect.map(path => path === project.checkout)),
    { concurrency: 8 },
  );
  const snapshot = local.sort((first, second) =>
    second.checkedAt.localeCompare(first.checkedAt),
  )[0];
  const skills = Option.getOrUndefined(
    Schema.decodeUnknownOption(DiscoveredSkills)(snapshot?.skills),
  );
  if (!snapshot || !skills) return { state: "unavailable" as const };
  const aliases = new Map<string, string | null>();
  for (const destination of candidates) {
    const backing = ownedSkillPaths.get(destination);
    if (backing) aliases.set(backing, aliases.has(backing) ? null : destination);
  }
  return {
    state: "cached" as const,
    checkedAt: snapshot.checkedAt,
    skills: skills.map(({ name, path, scope, enabled }) => ({
      name,
      path,
      scope,
      enabled,
      managedDestination: path == null ? null : (exactPaths.get(path) ?? aliases.get(path) ?? null),
    })),
  };
});

export const inspectT3 = Effect.fn("t3.inspect")(function* (
  checkout: Checkout,
  rawStatus: unknown,
  {
    placements,
    ownedSkillPaths,
    issue,
    userHome,
  }: {
    placements: SkillPlacements;
    ownedSkillPaths: ReadonlyMap<string, string | null>;
    issue?: string;
    userHome: string;
  },
) {
  const t3 = Option.getOrUndefined(Schema.decodeUnknownOption(T3Status)(rawStatus));
  if (!t3)
    return {
      state: "unavailable" as const,
      reason: issue ?? (rawStatus == null ? "no-response" : "invalid-response"),
      projects: [],
      harnesses: [],
    };
  const { project, registeredPath } = checkout;
  const paths = yield* Path.Path;
  const registrations = new Map(t3.projects.map(project => [project.id, project]));
  const projects = (yield* Effect.forEach(
    registrations.values(),
    Effect.fn(function* (registration) {
      const path = yield* registeredPath(registration.workspaceRoot);
      return !registration.deletedAt && path
        ? { id: registration.id, path, state: registration.archivedAt ? "archived" : "registered" }
        : null;
    }),
    { concurrency: 8 },
  )).filter(project => project !== null);
  const exactPaths = new Map(
    [...ownedSkillPaths.keys()].map(destination => [
      paths.join(destination, "SKILL.md"),
      destination,
    ]),
  );
  const runtime = new Map(t3.providers.map(provider => [provider.instanceId, provider]));
  const harnessIds = new Set([
    ...Object.keys(t3.instances),
    ...t3.providers.filter(provider => provider.enabled).map(provider => provider.instanceId),
  ]);
  const harnesses = yield* Effect.forEach(
    harnessIds,
    Effect.fn(function* (id) {
      const instance = Object.hasOwn(t3.instances, id) ? t3.instances[id] : undefined;
      const provider = runtime.get(id);
      const driver = provider?.driver ?? instance?.driver;
      const config = instance?.config;
      const home = config?.homePath && paths.isAbsolute(config.homePath) ? config.homePath : null;
      const candidatePlacements = placements
        .filter(row => matchesHarness(paths, project, row, driver, home, userHome))
        .map(row => row.destination);
      return {
        id,
        driver,
        name: provider?.displayName ?? instance?.displayName ?? id,
        home,
        binary: config?.binaryPath || null,
        state:
          (provider?.enabled ?? instance?.enabled) === false
            ? "disabled"
            : !provider?.installed
              ? "unavailable"
              : provider.status === "ready"
                ? "ready"
                : "attention",
        version: provider?.version ?? null,
        candidatePlacements,
        discovery: yield* discoveryFor(
          checkout,
          provider?.workspaceSnapshots,
          candidatePlacements,
          exactPaths,
          ownedSkillPaths,
        ),
      };
    }),
    { concurrency: 4 },
  );
  return { state: "available" as const, environmentId: t3.environmentId, projects, harnesses };
});
