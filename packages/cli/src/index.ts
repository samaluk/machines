// Types and helpers for TypeScript installation configs.
export type { MachinesConfig } from "./config.js";
import type { MachinesConfig } from "./config.js";

/** Identity helper that gives a config file editor completion and type checks. */
export const defineConfig = (config: MachinesConfig): MachinesConfig => config;
