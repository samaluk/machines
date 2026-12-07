// Public API of @machines/core. Modules and the CLI import only from here.
export { runBootstrap, type BootstrapInstallation } from "./bootstrap.js";
export {
  htmlBlockMarkers,
  miseBlockMarkers,
  readBlock,
  writeBlock,
  type BlockMarkers,
} from "./edit/block.js";
export { editJson, parseJson, type JsonOperation, type JsonPath } from "./edit/json.js";
export { ConfigEditError, deepEqual } from "./edit/shared.js";
export {
  editToml,
  formatTomlValue,
  parseToml,
  type TomlOperation,
  type TomlScalar,
  type TomlValue,
} from "./edit/toml.js";
export {
  ByteLimitExceeded,
  NativeFailure,
  processReadFailure,
  Refusal,
  SourceReadFailure,
} from "./errors.js";
export { runMachines } from "./machines.js";
export {
  HarnessHomeDeclaration,
  findScopedHome,
  resolveHomes,
  selectHomes,
  unmatchedSelectors,
  type HarnessHome,
} from "./harness.js";
export { fileLock } from "./lock.js";
export {
  defineModule,
  type MachinesModule,
  type ModuleContext,
  type ModuleFailure,
  type ModuleOperation,
  type PlanContext,
  type PlanPlatform,
} from "./module.js";
export {
  applyPlan,
  computePlan,
  planReport,
  readRegularFile,
  sha256,
  Workspace,
  writeFileAtomic,
  type EnabledModule,
  type Installation,
  type Plan,
  type PlanNote,
  type PlannedChange,
} from "./plan.js";
export { capture, captureBytes, collectBytes, runNativeOperation } from "./process.js";
export {
  InventorySources,
  runProjectInventory,
  type IntentSelection,
  type InventoryPlatform,
  type InventorySourceSet,
  type Reader,
  type SourceLayer,
} from "./project-inventory.js";
export { cliOptions, cliServices, runMain } from "./runtime.js";
export { check, Check, HostSnapshot, Report } from "./status/checks.js";
export { StatusHost, StatusOptions } from "./status/probe.js";
export {
  absoluteServicePath,
  installUserUnit,
  launchAgentLoaded,
  loadUserUnit,
  planUserUnit,
  requireInstalledUserUnit,
  restartUserUnit,
  ServiceLabel,
  userSupervisor,
  userUnit,
  userUnitActive,
} from "./user-service.js";
