import { resolve } from "node:path";
import { Console, Effect, Layer } from "effect";
import { Command } from "effect/cli";
import { bootstrapCommand, type BootstrapInstallation } from "./bootstrap.js";
import { codexFeaturesCommand } from "./codex-features.js";
import { skillLayout } from "./harness.js";
import { applyCommand, planCommand, runCommand, type Installation } from "./plan.js";
import {
  InventorySources,
  projectInventoryCommand,
  projectPlanCommand,
  type SourceLayer,
} from "./project-inventory.js";
import { cliServices, cliOptions, runMain } from "./runtime.js";
import { statusCommand } from "./status/command.js";
import type { StatusOptions } from "./status/probe.js";

export function runMachines(
  args: string[],
  installation: {
    bootstrap?: BootstrapInstallation;
    inventory?: SourceLayer;
    modules?: Installation;
    status?: StatusOptions;
    version?: string;
  } = {},
) {
  const home = process.env.HOME ?? "";
  const expand = (path: string) =>
    path === "~" ? home : path.startsWith("~/") ? `${home}/${path.slice(2)}` : path;
  const mise = installation.bootstrap?.executable ?? "mise";
  const context = () => ({
    home,
    expand,
    directory: resolve(installation.bootstrap?.directory ?? home),
    mise: mise.includes("/") ? resolve(mise) : mise,
    now: () => new Date(),
  });
  const modules = installation.modules ?? { modules: [], context: { home, expand, homes: [] } };
  const configuredSkills = Command.make("skill-layout", {}, () =>
    Console.log(JSON.stringify(skillLayout(modules.context.home, modules.context.homes), null, 2)),
  ).pipe(
    Command.withDescription(
      "Resolve shared and project skill discovery from configured harness homes",
    ),
  );
  const command = Command.make("machines").pipe(
    Command.withSubcommands([
      bootstrapCommand(installation.bootstrap),
      codexFeaturesCommand,
      projectInventoryCommand,
      projectPlanCommand,
      configuredSkills,
      statusCommand(installation.status, context, modules),
      planCommand(modules),
      applyCommand(modules),
      runCommand(modules),
    ]),
  );
  Command.runWith(command, {
    ...cliOptions,
    ...(installation.version ? { version: installation.version } : {}),
  })(args).pipe(
    Effect.provide(
      Layer.provideMerge(installation.inventory ?? InventorySources.offline, cliServices),
    ),
    runMain,
  );
}
