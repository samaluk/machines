import { BunServices } from "@effect/platform-bun";
import { runMachines } from "@machines/core";
import { Effect } from "effect";
import pkg from "../package.json" with { type: "json" };
import { installation, inventoryLayer, loadConfig } from "./config.js";

const loaded = await Effect.runPromise(
  loadConfig().pipe(
    Effect.provide(BunServices.layer),
    Effect.catchTag("ConfigError", error =>
      Effect.sync(() => {
        console.error(error.message);
        process.exit(2);
      }),
    ),
  ),
);
runMachines(process.argv.slice(2), {
  ...(loaded.bootstrap ? { bootstrap: loaded.bootstrap } : {}),
  ...(loaded.status ? { status: loaded.status } : {}),
  inventory: inventoryLayer(loaded),
  modules: installation(loaded),
  version: pkg.version,
});
