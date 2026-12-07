import type { Effect, FileSystem, Path, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import type { ConfigEditError } from "./edit/shared.js";
import type { NativeFailure, Refusal } from "./errors.js";
import type { HarnessHome } from "./harness.js";
import type { Workspace } from "./plan.js";
import type { InventoryPlatform, InventorySourceSet } from "./project-inventory.js";
import type { Check } from "./status/checks.js";

/** What a module receives besides its own validated options. */
export interface ModuleContext {
  /** The user's home directory, already resolved. */
  readonly home: string;
  /** Expand a leading `~/` against `home`. */
  readonly expand: (path: string) => string;
  /** Harness homes declared in the user's config. */
  readonly homes: ReadonlyArray<HarnessHome>;
}

export interface PlanContext extends ModuleContext {
  /** Read current contents (including earlier pending changes) and propose new ones. */
  readonly files: Workspace;
}

export type PlanPlatform =
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;
export type ModuleFailure = Refusal | NativeFailure | ConfigEditError;

/** A named, module-specific action run with `machines run MODULE OPERATION`. */
export interface ModuleOperation<Options> {
  readonly description: string;
  /** Mutating operations require `--yes`. */
  readonly mutates: boolean;
  readonly targeted?: boolean;
  readonly run: (
    options: Options,
    context: ModuleContext,
    target?: string,
  ) => Effect.Effect<void, ModuleFailure, PlanPlatform>;
}

/**
 * A first-party or third-party extension. Modules depend only on this package's
 * public API and declare their own options schema; the CLI validates each enabled
 * module's options from the user's config before calling it.
 */
export interface MachinesModule<Name extends string = string, Options = unknown> {
  readonly name: Name;
  readonly options: Schema.Codec<Options, unknown>;
  /** Inventory data sources this module provides. */
  readonly inventory?: (
    options: Options,
    context: ModuleContext,
  ) => Effect.Effect<InventorySourceSet, never, InventoryPlatform>;
  /** Read-only checks reported by `machines status` on this host. */
  readonly status?: (
    options: Options,
    context: ModuleContext,
  ) => Effect.Effect<ReadonlyArray<Check>, never, PlanPlatform>;
  /**
   * Propose file changes for owned settings. Read through `context.files` and
   * propose complete new contents; never write directly.
   */
  readonly plan?: (
    options: Options,
    context: PlanContext,
  ) => Effect.Effect<void, ModuleFailure, PlanPlatform>;
  /** Extra lock files (BSD flock) held while a manual apply runs, e.g. a tool's own refresh lock. */
  readonly locks?: (
    options: Options,
    context: ModuleContext,
  ) => ReadonlyArray<{ readonly path: string; readonly label: string }>;
  readonly operations?: Readonly<Record<string, ModuleOperation<Options>>>;
}

export const defineModule = <const Name extends string, Options>(
  module: MachinesModule<Name, Options>,
) => module;
