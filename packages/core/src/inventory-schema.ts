import { isAbsolute } from "node:path";
import { Schema } from "effect";

const strings = Schema.Array(Schema.String);
const optionalString = Schema.optionalKey(Schema.NullOr(Schema.String));
const record = <Value extends Schema.Constraint>(value: Value) =>
  Schema.Record(Schema.String, value);
const absolute = Schema.String.check(Schema.makeFilter(isAbsolute));
const scopeReceipt = Schema.Struct({
  kind: optionalString,
  id: optionalString,
  match: optionalString,
  origin: optionalString,
});
const receipt = Schema.Struct({
  entry: Schema.String,
  target: Schema.String,
  profile: Schema.String,
  provider: Schema.String,
  link: Schema.optionalKey(Schema.NullOr(absolute)),
  project: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ cwd: Schema.String, scope: Schema.optionalKey(Schema.NullOr(scopeReceipt)) }),
    ),
  ),
});

export const SkillStatus = Schema.Struct({
  version: Schema.Literal(1),
  checkedAt: Schema.String,
  interrupted: strings,
  state: Schema.Struct({
    machine: Schema.NullOr(Schema.String),
    paths: Schema.Record(absolute, receipt),
  }),
  observations: record(Schema.Struct({ state: optionalString })),
  bootstrap: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        machine: optionalString,
        configuration: optionalString,
        hash: optionalString,
      }),
    ),
  ),
});
export type SkillStatus = typeof SkillStatus.Type;
export type Receipt = typeof receipt.Type;

const policyScope = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(["repository", "organization"]),
  match: Schema.String,
  origin: Schema.String,
});
const bindingScope = Schema.Union([
  policyScope,
  Schema.Struct({ kind: Schema.Literal("checkout"), id: Schema.String }),
]);
const intendedProject = Schema.Struct({
  cwd: absolute,
  relative: Schema.String,
  common: absolute,
  exclude: absolute,
  pattern: Schema.String,
  scope: Schema.optionalKey(policyScope),
});
const intendedPlacement = Schema.Struct({
  destination: absolute,
  entry: Schema.String,
  folder: Schema.String,
  profile: Schema.String,
  provider: Schema.String,
  target: Schema.String,
  project: Schema.NullOr(intendedProject),
});
export const SkillIntent = Schema.Union([
  Schema.Struct({ version: Schema.Literal(1), state: Schema.Literal("not-configured") }),
  Schema.Struct({
    version: Schema.Literal(1),
    state: Schema.Literal("configured"),
    machine: Schema.String,
    catalogRevision: Schema.String,
    enrollment: Schema.Literals(["enrolled", "changed", "not-enrolled"]),
    placements: Schema.Array(intendedPlacement),
    bindings: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        path: absolute,
        common: absolute,
        scope: bindingScope,
        worktrees: Schema.Array(absolute),
      }),
    ),
  }),
]);

const instance = Schema.Struct({
  driver: optionalString,
  displayName: optionalString,
  enabled: Schema.optionalKey(Schema.Boolean),
  config: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ homePath: optionalString, binaryPath: optionalString })),
  ),
});
const provider = Schema.Struct({
  instanceId: Schema.String,
  driver: optionalString,
  displayName: optionalString,
  enabled: Schema.optionalKey(Schema.Boolean),
  installed: Schema.optionalKey(Schema.Boolean),
  status: optionalString,
  version: optionalString,
  workspaceSnapshots: Schema.optionalKey(Schema.Unknown),
});
const project = Schema.Struct({
  id: Schema.String,
  workspaceRoot: optionalString,
  archivedAt: Schema.optionalKey(Schema.Unknown),
  deletedAt: Schema.optionalKey(Schema.Unknown),
});
export const T3Status = Schema.Struct({
  environmentId: Schema.String,
  instances: record(instance),
  providers: Schema.Array(provider),
  projects: Schema.Array(project),
});
export const WorkspaceSnapshot = Schema.Struct({
  cwd: Schema.String,
  checkedAt: Schema.String,
  skills: Schema.optionalKey(Schema.Unknown),
});
export const DiscoveredSkills = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    path: optionalString,
    scope: optionalString,
    enabled: Schema.optionalKey(Schema.Boolean),
  }),
);
