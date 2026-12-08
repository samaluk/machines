import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import {
  applyPlan,
  computePlan,
  planReport,
  resolveHomes,
  type Installation,
  type ModuleContext,
} from "@machines/core";
import { Effect, Schema } from "effect";
import { catalogStatus, disableCatalog, generateCatalog } from "./catalog.js";
import { codex } from "./index.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)) as Effect.Effect<A, E>);
const quiet = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const log = console.log;
  console.log = () => {};
  return effect.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        console.log = log;
      }),
    ),
  );
};
const ROUTE = "studio/vendor/nova";
const ACTIVE = `model = "${ROUTE}"\nmodel_provider = "cpa-studio"\nmodel_context_window = 500000\n`;

const setup = (overrides: Record<string, unknown> = {}, withDescriptor = true) => {
  const home = mkdtempSync(join(tmpdir(), "machines-codex-unit-"));
  roots.push(home);
  const root = join(home, "profiles");
  const write = (path: string, contents: string, mode = 0o600) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents, { mode });
  };
  const fake = join(home, "bin/codex");
  const settings = join(home, "bin/codex.json");
  const fakeSettings = (value: object) =>
    writeFileSync(
      settings,
      JSON.stringify({ version: "0.171.0", calls: join(home, "calls"), ...value }),
    );
  write(
    fake,
    `#!/bin/sh\nFAKE_CODEX_SETTINGS=${JSON.stringify(settings)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, "fake-codex.fixture.ts"))} "$@"\n`,
    0o755,
  );
  fakeSettings({});
  write(join(root, "gateway.json"), JSON.stringify({ binaries: { codex: fake } }));
  const config = join(root, "studio/codex/config.toml");
  const capabilities = join(root, "studio/catalogs/codex-catalog.json");
  write(config, ACTIVE);
  write(join(root, "team/codex/config.toml"), "# unchanged\n");
  write(
    capabilities,
    `${JSON.stringify({ models: [{ slug: ROUTE, context_window: 500000, max_context_window: 872000 }] }, null, 2)}\n`,
  );
  const expand = (path: string) => (path.startsWith("~/") ? join(home, path.slice(2)) : path);
  const context: ModuleContext = {
    home,
    expand,
    homes: resolveHomes(
      {
        "studio/codex": {
          harness: "codex",
          path: join(root, "studio/codex"),
          scope: "studio",
        },
        "team/codex": { harness: "codex", path: join(root, "team/codex"), scope: "team" },
      },
      expand,
    ),
  };
  const options = Schema.decodeSync(codex.options)({
    scopes: {
      studio: { config: { model: ROUTE }, models: { [ROUTE]: { context_window: 500000 } } },
    },
    cpa: { root },
    ...(withDescriptor
      ? {
          descriptorCatalogs: [
            { home: "studio/codex", route: ROUTE, codexVersion: "0.171.0", state: "~/private" },
          ],
        }
      : {}),
    ...overrides,
  });
  const state = join(home, "private");
  return {
    home,
    root,
    config,
    capabilities,
    context,
    options,
    state,
    fakeSettings,
    catalog: join(state, "studio-codex-catalog.json"),
    marker: join(state, "studio-codex-catalog.enabled"),
  };
};
const installation = (fixture: ReturnType<typeof setup>): Installation => ({
  modules: [{ module: codex as never, options: fixture.options }],
  context: fixture.context,
});

test("refuses contradictory flags when Codex home selectors overlap", async () => {
  const fixture = setup(
    {
      features: [
        { homes: ["studio/*"], flags: { demo_flag: true } },
        { homes: ["studio/codex"], flags: { demo_flag: false } },
      ],
    },
    false,
  );
  await expect(run(computePlan(installation(fixture)))).rejects.toThrow(
    "studio/codex: conflicting declarations for features.demo_flag",
  );
});

test("combines matching declarations and allows different values on separate homes", async () => {
  const fixture = setup(
    {
      features: [
        { homes: ["studio/*"], flags: { demo_flag: true } },
        { homes: ["studio/codex"], flags: { demo_flag: true, another_flag: false } },
        { homes: ["team/codex"], flags: { demo_flag: false } },
      ],
    },
    false,
  );
  await run(applyPlan(installation(fixture), {}));
  const studio = Bun.TOML.parse(readFileSync(fixture.config, "utf8")) as { features: unknown };
  const team = Bun.TOML.parse(
    readFileSync(join(fixture.root, "team/codex/config.toml"), "utf8"),
  ) as { features: unknown };
  expect(studio.features).toEqual({ demo_flag: true, another_flag: false });
  expect(team.features).toEqual({ demo_flag: false });
});

test("generates a probe-verified catalog privately without touching profiles", async () => {
  const fixture = setup();
  const before = readFileSync(fixture.config, "utf8");
  await run(quiet(generateCatalog(fixture.options, fixture.context, false)));
  const catalog = JSON.parse(readFileSync(fixture.catalog, "utf8"));
  expect(catalog.models.map((model: { slug: string }) => model.slug)).toEqual([
    "bundled-model",
    ROUTE,
  ]);
  expect(catalog.models[1]).toMatchObject({
    base_instructions: "Fallback base instructions",
    supports_search_tool: true,
    context_window: 500000,
    max_context_window: 872000,
  });
  expect(readFileSync(fixture.catalog, "utf8")).toStartWith(
    '{"models": [{"slug": "bundled-model", ',
  );
  expect(statSync(fixture.catalog).mode & 0o777).toBe(0o600);
  expect(statSync(fixture.state).mode & 0o777).toBe(0o700);
  expect(readFileSync(fixture.config, "utf8")).toBe(before);
  expect(existsSync(fixture.marker)).toBe(false);
});

test("enable assigns only the profile catalog, plans re-project it for the verified version, and disable removes only it", async () => {
  const fixture = setup();
  for (let index = 0; index < 2; index++)
    await run(quiet(generateCatalog(fixture.options, fixture.context, true)));
  const enabled = readFileSync(fixture.config, "utf8");
  expect(enabled).toBe(`${ACTIVE}model_catalog_json = ${JSON.stringify(fixture.catalog)}\n`);
  expect(readFileSync(fixture.marker, "utf8")).toBe("codex-cli 0.171.0\n");
  expect(readFileSync(join(fixture.root, "team/codex/config.toml"), "utf8")).toBe("# unchanged\n");
  expect(await run(quiet(catalogStatus(fixture.options, fixture.context)))).toBe(false);

  // A CPA refresh strips the key; the plan restores it while the verified Codex runs.
  writeFileSync(fixture.config, ACTIVE);
  expect(await run(quiet(catalogStatus(fixture.options, fixture.context)))).toBe(true);
  const plan = await run(computePlan(installation(fixture)));
  expect(plan.changes.map(change => [change.path, Buffer.from(change.after).toString()])).toEqual([
    [fixture.config, enabled],
  ]);
  // After an upgrade the assignment is withheld.
  fixture.fakeSettings({ version: "0.172.0" });
  expect((await run(computePlan(installation(fixture)))).changes).toEqual([]);
  expect(await run(quiet(catalogStatus(fixture.options, fixture.context)))).toBe(true);
  writeFileSync(fixture.config, enabled);
  const stale = await run(computePlan(installation(fixture)));
  expect(stale.changes.map(change => [change.path, Buffer.from(change.after).toString()])).toEqual([
    [fixture.config, ACTIVE],
  ]);
  fixture.fakeSettings({});

  writeFileSync(fixture.config, enabled);
  await run(quiet(disableCatalog(fixture.options, fixture.context)));
  expect(readFileSync(fixture.config, "utf8")).toBe(ACTIVE);
  expect(existsSync(fixture.marker)).toBe(false);
});

test("refuses inactive routes, mismatched windows, foreign catalogs and overrides", async () => {
  const cases: Array<[string, RegExp]> = [
    [ACTIVE.replace("cpa-studio", "cpa-team"), /declared and active route/],
    [ACTIVE.replace("500000", "272000"), /must match its declared window/],
    [`${ACTIVE}model_catalog_json = "/example"\n`, /overrides/],
    [`${ACTIVE}model_auto_compact_token_limit = 200000\n`, /overrides/],
  ];
  for (const [config, message] of cases) {
    const fixture = setup();
    writeFileSync(fixture.config, config);
    expect(
      (await run(Effect.flip(quiet(generateCatalog(fixture.options, fixture.context, true)))))
        .message,
    ).toMatch(message);
    expect(existsSync(fixture.state)).toBe(false);
  }
  const foreign = setup();
  writeFileSync(foreign.config, `${ACTIVE}model_catalog_json = "/example"\n`);
  expect(
    (await run(Effect.flip(quiet(disableCatalog(foreign.options, foreign.context))))).message,
  ).toMatch(/does not own/);
  expect(readFileSync(foreign.config, "utf8")).toContain("/example");
  const small = setup();
  writeFileSync(
    small.capabilities,
    JSON.stringify({ models: [{ slug: ROUTE, max_context_window: 272000 }] }),
  );
  expect(
    (await run(Effect.flip(quiet(generateCatalog(small.options, small.context, false))))).message,
  ).toMatch(/exceeds the advertised model capacity/);
});

test("does not publish when the probe disagrees, the version is unverified, or inputs change", async () => {
  for (const [settings, message] of [
    [{ mode: "edit-base" }, /beyond deferring tool namespaces/],
    [{ mode: "no-search" }, /beyond deferring tool namespaces/],
    [{ version: "0.170.0" }, /requires verified Codex CLI 0.171.0/],
  ] as const) {
    const fixture = setup();
    fixture.fakeSettings(settings);
    expect(
      (await run(Effect.flip(quiet(generateCatalog(fixture.options, fixture.context, true)))))
        .message,
    ).toMatch(message);
    expect(existsSync(fixture.state)).toBe(false);
  }
  const fixture = setup();
  fixture.fakeSettings({ mutate: fixture.capabilities });
  expect(
    (await run(Effect.flip(quiet(generateCatalog(fixture.options, fixture.context, true)))))
      .message,
  ).toMatch(/inputs changed/);
  expect(existsSync(fixture.state)).toBe(false);
});

test("validates scope ownership, catalog capacity and declared models", async () => {
  const cross = setup({ scopes: { studio: { config: { model: "team/x" } } } });
  expect((await run(Effect.flip(computePlan(installation(cross))))).message).toMatch(
    /belongs to a different account scope/,
  );
  const over = setup({
    scopes: {
      studio: { config: { model: ROUTE }, models: { [ROUTE]: { context_window: 900000 } } },
    },
  });
  expect((await run(Effect.flip(computePlan(installation(over))))).message).toMatch(
    /exceeds the advertised model capacity/,
  );
  const absent = setup({
    scopes: { studio: { config: { model: "studio/absent" } } },
    descriptorCatalogs: [
      {
        home: "studio/codex",
        route: "studio/absent",
        codexVersion: "0.171.0",
        state: "~/private",
      },
    ],
  });
  expect((await run(Effect.flip(computePlan(installation(absent))))).message).toMatch(
    /absent from its CPA catalog/,
  );
  const typo = setup({ homes: ["persnal/codex"] });
  expect((await run(Effect.flip(computePlan(installation(typo))))).message).toMatch(
    /no declared home matches persnal\/codex/,
  );
  // A route missing from the catalog is not recreated.
  const retired = setup({
    scopes: {
      studio: {
        config: { model: ROUTE },
        models: { [ROUTE]: { context_window: 500000 }, "studio/retired": { context_window: 1 } },
      },
    },
  });
  expect((await run(computePlan(installation(retired)))).changes).toEqual([]);
});

test("defers without CPA profiles on the host", async () => {
  const fixture = setup();
  rmSync(join(fixture.root, "gateway.json"));
  const plan = await run(computePlan(installation(fixture)));
  expect(plan.changes).toEqual([]);
  expect(plan.notes).toContainEqual({
    module: "codex",
    target: "cpa",
    state: "deferred",
    detail: "no CPA profiles on this host",
  });
  expect(codex.locks!(fixture.options, fixture.context)).toEqual([]);
});

test("a CPA-managed default home uses its declared scope until the gateway explicitly selects one", async () => {
  const studioModel = "studio/vendor/nova";
  const teamModel = "team/vendor/atlas";
  const fixture = setup(
    {
      homes: ["vendor-home"],
      scopes: {
        studio: { config: { model: studioModel } },
        team: { config: { model: teamModel } },
      },
    },
    false,
  );
  const path = join(fixture.home, ".codex");
  mkdirSync(path);
  const config = join(path, "config.toml");
  writeFileSync(config, 'model = "old"\n');
  const install = installation(fixture);
  const target: Installation = {
    ...install,
    context: {
      ...install.context,
      homes: [
        ...install.context.homes,
        {
          id: "vendor-home",
          role: "default",
          harness: "codex",
          path,
          scope: "team",
        },
      ],
    },
  };

  const setGateway = (settings: object) =>
    writeFileSync(join(fixture.root, "gateway.json"), JSON.stringify(settings));
  setGateway({ proxy_only: true, manage_default_homes: false });
  expect((await run(computePlan(target))).changes).toEqual([]);

  setGateway({ proxy_only: true, manage_default_homes: true });
  await run(applyPlan(target, {}));
  expect(Bun.TOML.parse(readFileSync(config, "utf8"))).toMatchObject({ model: teamModel });

  setGateway({ proxy_only: true, manage_default_homes: true, default_proxy_scope: "studio" });
  await run(applyPlan(target, {}));
  expect(Bun.TOML.parse(readFileSync(config, "utf8"))).toMatchObject({ model: studioModel });

  setGateway({ proxy_only: true, manage_default_homes: true, default_proxy_scope: "unknown" });
  const error = await run(Effect.flip(computePlan(target)));
  expect(error.message).toMatch(/default account scope has no declarations/);

  setGateway({ proxy_only: true, manage_default_homes: true, default_proxy_scope: 123 });
  const invalid = await run(Effect.flip(computePlan(target)));
  expect(invalid.message).toMatch(/gateway\.json has invalid settings/);
});

const gatewayCatalogs = { homes: ["studio/codex"] };
const providers = `[model_providers.cpa-team]
base_url = "https://team.example.invalid/v1"

[model_providers.cpa-studio]
name = "Studio gateway"
base_url = "https://studio.example.invalid/v1/"
env_key = "CPA_API_KEY" # owned by the gateway client

[unrelated]
enabled = true
`;

test("gateway catalog plans only its three keys, preserves other settings, and applies idempotently", async () => {
  const fixture = setup({ gatewayCatalogs }, false);
  const defaultHome = join(fixture.home, ".codex");
  const defaultConfig = join(defaultHome, "config.toml");
  const original = `${ACTIVE}model_catalog_json = "/existing/catalog.json"\n\n${providers}`;
  mkdirSync(defaultHome);
  writeFileSync(defaultConfig, original);
  writeFileSync(fixture.config, original);
  writeFileSync(
    join(fixture.root, "gateway.json"),
    JSON.stringify({ proxy_only: true, manage_default_homes: true }),
  );
  const install = installation(fixture);
  const target = {
    ...install,
    context: {
      ...install.context,
      homes: [
        ...install.context.homes,
        {
          id: "default/codex",
          role: "default" as const,
          harness: "codex",
          path: defaultHome,
          scope: "studio",
        },
      ],
    },
  };

  const plan = planReport(await run(computePlan(target)));
  expect(plan.changes).toHaveLength(1);
  expect(plan.changes[0]).toMatchObject({
    path: fixture.config,
    reasons: [
      "gateway catalog: model_providers.cpa-studio.model_catalog_url, model_catalog_json, model_context_window",
    ],
  });
  expect(readFileSync(fixture.config, "utf8")).toBe(original);
  await run(
    applyPlan(target, {
      expected: {
        version: plan.version,
        changes: plan.changes.map(change => ({ ...change, after: change.after! })),
      },
    }),
  );
  const applied = readFileSync(fixture.config, "utf8");
  const catalogLine = 'model_catalog_url = "https://studio.example.invalid/v1/models"';
  expect(applied).not.toMatch(/^model_(?:catalog_json|context_window) = /m);
  expect(applied.replace(`${catalogLine}\n`, "")).toBe(
    original.replace(/^model_(?:catalog_json|context_window) = .*\n/gm, ""),
  );
  expect(readFileSync(defaultConfig, "utf8")).toBe(original);
  expect((await run(computePlan(target))).changes).toEqual([]);

  const refreshed = applied
    .replace(
      /^(\[model_providers\.cpa-studio\]\s*\n)(.*?)(?=^\[|(?![\s\S]))/ms,
      (_match, header: string, body: string) =>
        header +
        body.replace(/^base_url\s*=.*$/m, 'base_url = "https://updated.example.invalid/v1"'),
    )
    .replace(/^model_catalog_json\s*=.*\n?/gm, "");
  expect(refreshed).toContain(catalogLine);
  expect(refreshed).toContain('base_url = "https://updated.example.invalid/v1"');
  writeFileSync(fixture.config, refreshed);
  const afterRefresh = await run(computePlan(target));
  expect(afterRefresh.changes[0]?.reasons).toEqual([
    "gateway catalog: model_providers.cpa-studio.model_catalog_url",
  ]);
});

test("gateway catalog refuses missing providers, missing or unsafe URLs, default homes, and descriptor conflicts", async () => {
  const fixture = setup({ gatewayCatalogs }, false);
  const install = installation(fixture);
  for (const [config, pattern] of [
    [`model = "${ROUTE}"\n${providers}`, /requires model_provider/],
    [
      `${ACTIVE}[model_providers.other]\nbase_url = "https://example.invalid"\n`,
      /requires model_provider/,
    ],
    [`${ACTIVE}[model_providers.cpa-studio]\nname = "Gateway"\n`, /requires .*base_url/],
    [
      `${ACTIVE}[model_providers.cpa-studio]\nbase_url = "file:///catalog"\n`,
      /requires .*base_url/,
    ],
  ] as const) {
    writeFileSync(fixture.config, config);
    expect((await run(Effect.flip(computePlan(install)))).message).toMatch(pattern);
  }

  for (const home of [
    { id: "default/codex", role: "profile" },
    { id: "other/codex", role: "default" },
  ] as const) {
    const context = { ...fixture.context, homes: [{ ...fixture.context.homes[0]!, ...home }] };
    const options = { ...fixture.options, gatewayCatalogs: { homes: [home.id] } };
    const plan = computePlan({ modules: [{ module: codex as never, options }], context });
    expect((await run(Effect.flip(plan))).message).toMatch(/cannot manage default homes/);
  }

  const conflict = setup({ gatewayCatalogs });
  expect((await run(Effect.flip(computePlan(installation(conflict))))).message).toMatch(
    /gatewayCatalogs and descriptorCatalogs/,
  );
  expect(
    (await run(Effect.flip(generateCatalog(conflict.options, conflict.context, true)))).message,
  ).toMatch(/gatewayCatalogs and descriptorCatalogs/);
});

// Codex 0.171 writes an "ordinal" between timestamp and type; the parser must not depend on key order.
const rolloutEvent = (type: string, payload: unknown) =>
  JSON.stringify({ timestamp: "2026-11-24T14:10:00Z", ordinal: 1, type, payload });
const tokenCount = (window: number) =>
  rolloutEvent("event_msg", { type: "token_count", info: { model_context_window: window } });

test("gateway catalog status uses the first context count in the newest rollout only", async () => {
  const fixture = setup({ gatewayCatalogs }, false);
  const sessions = join(dirname(fixture.config), "sessions", "2026/11/24");
  mkdirSync(sessions, { recursive: true });
  const rollout = (time: string) => join(sessions, `rollout-2026-11-24T${time}-00-00-thread.jsonl`);
  writeFileSync(rollout("10"), `${tokenCount(475000)}\n`);
  const latest = rollout("11");
  writeFileSync(
    latest,
    [
      rolloutEvent("response_item", {
        type: "token_count",
        info: { model_context_window: 475000 },
      }),
      tokenCount(258400),
      tokenCount(475000),
      "",
    ].join("\n"),
  );

  const status = () => run(codex.status!(fixture.options, fixture.context));
  expect(await status()).toEqual([
    expect.objectContaining({
      name: "Codex studio/codex gateway catalog",
      state: "attention",
      detail: expect.stringContaining("258,400"),
    }),
  ]);
  writeFileSync(rollout("12"), `${tokenCount(475000)}\n`);
  expect((await status())[0]).toMatchObject({
    state: "ok",
    detail: expect.stringContaining("475,000"),
  });
  writeFileSync(rollout("13"), `${rolloutEvent("session_meta", {})}\n`);
  expect((await status())[0]?.state).toBe("info");
});
