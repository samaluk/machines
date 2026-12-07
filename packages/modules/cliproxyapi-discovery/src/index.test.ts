import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliServices, resolveHomes, Workspace } from "@machines/core";
import { Effect } from "effect";
import { cliproxyapiDiscovery } from "./index.js";

test("plans discovery with the existing provider IDs and preserves harness defaults and Pi overrides", async () => {
  const home = mkdtempSync(join(tmpdir(), "machines-discovery-"));
  const expand = (path: string) => path.replace(/^~/, home);
  const homes = resolveHomes(
    {
      "personal/opencode": { path: "~/opencode", harness: "opencode", scope: "personal" },
      "personal/pi": { path: "~/pi", harness: "pi", scope: "personal" },
    },
    expand,
  );
  const opencode = {
    plugins: ["other@2.0.0"],
    provider: { "cpa-personal": { models: { "personal/old": {} } }, unrelated: {} },
    model: "cpa-personal/personal/luna",
    small_model: "cpa-personal/personal/small",
    agent: { build: { model: "cpa-personal/personal/luna", variant: "high" } },
  };
  const models = {
    providers: {
      cliproxyapi: {
        api: "openai-responses",
        models: [],
        modelOverrides: {
          "personal/luna": { name: "Luna" },
        },
      },
      unrelated: {},
    },
  };
  const settings = {
    packages: ["npm:@samaluk/pi-cliproxyapi@0.1.0"],
    defaultModel: "personal/luna",
  };
  const options = {
    opencode: [
      {
        home: "personal/opencode",
        package: "@samaluk/opencode-cliproxyapi@0.1.0",
        providerId: "cpa-personal",
        retireStaticModels: true,
      },
    ],
    pi: [
      {
        home: "personal/pi",
        package: "@samaluk/pi-cliproxyapi@0.1.0",
        providerId: "cliproxyapi",
        command: ["/bin/false"] as const,
        retireStaticModels: true,
      },
    ],
  };
  const files = new Workspace();
  const plan = (workspace: Workspace) =>
    Effect.runPromise(
      cliproxyapiDiscovery.plan!(options, { home, homes, expand, files: workspace }).pipe(
        Effect.provide(cliServices),
      ),
    );
  try {
    mkdirSync(join(home, "opencode"));
    mkdirSync(join(home, "pi"));
    writeFileSync(join(home, "opencode/opencode.json"), JSON.stringify(opencode));
    writeFileSync(join(home, "pi/models.json"), JSON.stringify(models));
    writeFileSync(join(home, "pi/settings.json"), JSON.stringify(settings));
    await plan(files);
    const changed = Object.fromEntries(
      files.changes.map(change => [
        change.path.slice(home.length + 1),
        JSON.parse(Buffer.from(change.after).toString()),
      ]),
    );
    expect(changed).toEqual({
      "opencode/opencode.json": {
        ...opencode,
        provider: { unrelated: {} },
        plugins: [
          "other@2.0.0",
          {
            package: "@samaluk/opencode-cliproxyapi@0.1.0",
            options: { providerId: "cpa-personal" },
          },
        ],
      },
      "pi/cliproxyapi-discovery.json": { providerId: "cliproxyapi", api: "openai-responses" },
      "pi/models.json": {
        providers: {
          cliproxyapi: { modelOverrides: models.providers.cliproxyapi.modelOverrides },
          unrelated: {},
        },
      },
    });
    expect(JSON.parse(readFileSync(join(home, "pi/settings.json"), "utf8"))).toEqual(settings);
    for (const change of files.changes) writeFileSync(change.path, change.after);
    const after = new Workspace();
    await plan(after);
    expect(after.changes).toEqual([]);
    writeFileSync(join(home, "pi/settings.json"), JSON.stringify({ packages: [] }));
    const deferred = new Workspace();
    await plan(deferred);
    expect(deferred.notes[0]?.state).toBe("deferred");
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});
