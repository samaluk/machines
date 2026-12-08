import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import {
  applyPlan,
  computePlan,
  resolveHomes,
  type HarnessHomeDeclaration,
  type Installation,
} from "@machines/core";
import { Effect, Schema } from "effect";
import { executor, serverUrl } from "./index.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

const declaration = {
  origin: "https://executor.example.test:8444",
  connections: {
    studio: "11111111-1111-4111-8111-111111111111",
    lab: "22222222-2222-4222-8222-222222222222",
    archive: "33333333-3333-4333-8333-333333333333",
  },
  profiles: { studio: ["studio", "lab", "archive"], lab: ["lab"] },
};
const options = Schema.decodeSync(executor.options)({
  origin: declaration.origin,
  connections: declaration.connections,
  access: declaration.profiles,
  optional: ["antigravity/*"],
});
const url = (context: string) => serverUrl(options, context);
/** URLs that earlier releases wrote before the mode was declarable. */
const browserUrl = (context: string) => serverUrl({ ...options, elicitation: "browser" }, context);
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const profiles = ".config/cpa/profiles";
const instance = (name: string) =>
  `.t3/userdata/providers/antigravity/${createHash("sha256").update(name).digest("hex")}/config`;

const homes = (): Record<string, HarnessHomeDeclaration> => ({
  ...Object.fromEntries(
    ["studio", "lab"].flatMap(scope => [
      [`${scope}/codex`, { harness: "codex", path: `~/${profiles}/${scope}/codex`, scope }],
      [`${scope}/claude`, { harness: "claude", path: `~/${profiles}/${scope}/claude`, scope }],
      [`${scope}/pi`, { harness: "pi", path: `~/${profiles}/${scope}/pi`, scope }],
      [
        `${scope}/opencode`,
        { harness: "opencode", path: `~/${profiles}/${scope}/config/opencode`, scope },
      ],
      [`${scope}/fx`, { harness: "fx", path: `~/${profiles}/${scope}/fx-home`, scope }],
    ]),
  ),
  "antigravity/studio": {
    harness: "antigravity",
    path: `~/${instance("antigravity")}`,
    scope: "studio",
  },
  "antigravity/lab": {
    harness: "antigravity",
    path: `~/${instance("antigravity_work")}`,
    scope: "lab",
  },
});

const fixture: Record<string, string> = {
  [`${profiles}/gateway.json`]: "{}\n",
  [`${profiles}/studio/codex/config.toml`]: `# Codex profile\nmodel = "studio/x"\n\n[model_providers.fixture-gateway]\nbase_url = "http://127.0.0.1:1/v1"\nexperimental_bearer_token = "fixture-only"\n\n[mcp_servers.node_repl]\ncommand = "node"\n\n[mcp_servers.executor-lab]\nurl = "${declaration.origin}/mcp?connection=${declaration.connections.lab}"\nstartup_timeout_sec = 30\n\n[projects."/local/project"]\ntrust_level = "trusted"\n`,
  [`${profiles}/studio/claude/.claude.json`]: json({
    firstStartTime: "2026-01-01",
    mcpServers: { unrelated: { command: "existing" } },
    other: [1, { a: "é" }],
  }),
  [`${profiles}/studio/config/opencode/opencode.json`]: json({
    $schema: "https://opencode.ai/config.json",
    mcp: { servers: {} },
    model: "x",
  }),
  [`${profiles}/studio/fx-home/.fx/mcp.json`]: json({
    mcpServers: { "executor-studio": { url: browserUrl("studio"), type: "http" } },
  }),
  [`${profiles}/lab/codex/config.toml`]: `model = "lab/x"\n\n[mcp_servers.executor-studio]\nurl = "${browserUrl("studio")}"\n\n[features]\napps = false\n`,
  [`${profiles}/lab/claude/.claude.json`]: json({
    mcpServers: {
      "executor-studio": { type: "http", url: browserUrl("studio") },
      "executor-lab": { type: "http", url: browserUrl("lab") },
      local: { command: "x" },
    },
  }),
  [`${profiles}/lab/pi/mcp.json`]: "",
  [`${profiles}/lab/config/opencode/opencode.json`]: json({
    mcp: {
      servers: {
        "executor-archive": { url: browserUrl("archive"), type: "remote", enabled: false },
      },
    },
  }),
  [`${instance("antigravity")}/.keep`]: "",
};
const directories = [`${profiles}/studio/pi`, `${profiles}/lab/fx-home/.fx`];

const make = () => {
  const root = mkdtempSync(join(tmpdir(), "machines-executor-"));
  roots.push(root);
  for (const [path, contents] of Object.entries(fixture)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  for (const path of directories) mkdirSync(join(root, path), { recursive: true });
  return root;
};
const installation = (root: string, overrides: Partial<typeof options> = {}): Installation => {
  const expand = (path: string) => (path.startsWith("~/") ? join(root, path.slice(2)) : path);
  return {
    modules: [{ module: executor as never, options: { ...options, ...overrides } }],
    context: { home: root, expand, homes: resolveHomes(homes(), expand) },
  };
};
const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)) as Effect.Effect<A, E>);

test("preserves unrelated configuration and confines grants to each scope", async () => {
  const root = make();
  const plan = await run(computePlan(installation(root)));
  const studioPath = join(root, `${profiles}/studio/codex/config.toml`);
  const studio = Buffer.from(
    plan.changes.find(change => change.path === studioPath)!.after,
  ).toString();
  expect(studio).toContain('experimental_bearer_token = "fixture-only"');
  expect(studio).toContain("startup_timeout_sec = 30");
  expect(studio).toContain('trust_level = "trusted"');
  expect(studio).toContain(url("archive"));
  expect(plan.notes.filter(note => note.state === "skipped")).toEqual([
    {
      module: "executor",
      target: "antigravity/lab",
      state: "skipped",
      detail: "home does not exist",
    },
  ]);
  await run(applyPlan(installation(root), {}));
  expect((await run(computePlan(installation(root)))).changes).toEqual([]);
  const lab = Bun.TOML.parse(
    readFileSync(join(root, `${profiles}/lab/codex/config.toml`), "utf8"),
  ) as { mcp_servers: object };
  expect(Object.keys(lab.mcp_servers)).toEqual(["executor-lab"]);
});

test("new registrations default to automatic, a declared mode is kept, unknown modes refuse", () => {
  // Executor preselects Automatic for a bare URL and cannot authorize an explicit automatic.
  expect(url("lab")).toBe(`${declaration.origin}/mcp?connection=${declaration.connections.lab}`);
  expect(new URL(browserUrl("lab")).searchParams.get("elicitation_mode")).toBe("browser");
  expect(() =>
    Schema.decodeUnknownSync(executor.options)({ ...options, elicitation: "silent" }),
  ).toThrow();
});

const labClaude = (root: string) => join(root, `${profiles}/lab/claude/.claude.json`);
const servers = (path: string) =>
  (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, { url: string }> })
    .mcpServers;
const modeOf = (address: string) => new URL(address).searchParams.get("elicitation_mode");

test("an omitted mode keeps existing browser and bare URLs, so URL-keyed sign-ins survive an upgrade", async () => {
  const root = make();
  const plan = await run(computePlan(installation(root)));
  expect(plan.notes.filter(note => note.state === "reauthorize")).toEqual([]);
  await run(applyPlan(installation(root), {}));
  // Existing browser and parameterless URLs are untouched; new registrations are automatic.
  expect(servers(labClaude(root))["executor-lab"]!.url).toBe(browserUrl("lab"));
  const studio = Bun.TOML.parse(
    readFileSync(join(root, `${profiles}/studio/codex/config.toml`), "utf8"),
  ) as { mcp_servers: Record<string, { url: string }> };
  expect(modeOf(studio.mcp_servers["executor-lab"]!.url)).toBeNull();
  expect(studio.mcp_servers["executor-archive"]!.url).toBe(url("archive"));
  expect((await run(computePlan(installation(root)))).changes).toEqual([]);
});

test("a validated URL whose mode already matches is kept byte for byte", async () => {
  const reordered = `${declaration.origin}/mcp?elicitation_mode=browser&connection=${declaration.connections.lab}`;
  for (const overrides of [{}, { elicitation: "browser" as const }]) {
    const root = make();
    writeFileSync(
      labClaude(root),
      json({ mcpServers: { "executor-lab": { type: "http", url: reordered } } }),
    );
    const plan = await run(computePlan(installation(root, overrides)));
    expect(plan.changes.map(change => change.path)).not.toContain(labClaude(root));
    expect(plan.notes.filter(note => note.target === "lab/claude")).toEqual([]);
  }
});

test("an explicit automatic parameter, which Executor cannot authorize, becomes the bare URL", async () => {
  const explicit = `${declaration.origin}/mcp?connection=${declaration.connections.lab}&elicitation_mode=automatic`;
  for (const overrides of [{}, { elicitation: "automatic" as const }]) {
    const root = make();
    writeFileSync(
      labClaude(root),
      json({ mcpServers: { "executor-lab": { type: "http", url: explicit } } }),
    );
    const plan = await run(computePlan(installation(root, overrides)));
    const after = JSON.parse(
      Buffer.from(plan.changes.find(change => change.path === labClaude(root))!.after).toString(),
    );
    expect(after.mcpServers["executor-lab"].url).toBe(url("lab"));
    // The mode is unchanged, so there is no grant to migrate.
    expect(plan.notes.filter(note => note.target === "lab/claude")).toEqual([]);
  }
});

test("a declared mode converges in one apply, notes only rewritten servers, and exposes reverted drift", async () => {
  const root = make();
  const automatic = installation(root, { elicitation: "automatic" });
  const plan = await run(computePlan(automatic));
  const lab = labClaude(root);
  const after = JSON.parse(
    Buffer.from(plan.changes.find(change => change.path === lab)!.after).toString(),
  );
  expect(after.mcpServers["executor-lab"].url).toBe(url("lab"));
  const notes = plan.notes.filter(note => note.state === "reauthorize");
  expect(notes).toContainEqual({
    module: "executor",
    target: "lab/claude",
    state: "reauthorize",
    detail: expect.stringMatching(
      /^executor-lab now preselects automatic \(was browser\);.*Connections → Connected agents/,
    ),
  });
  // A parameterless legacy URL already preselects Automatic: no rewrite, no note.
  expect(
    notes.filter(note => note.target === "studio/codex" && note.detail?.startsWith("executor-lab")),
  ).toEqual([]);
  // executor-studio is removed from lab homes in the same plan: no instruction for it.
  expect(
    notes.filter(
      note => note.detail?.startsWith("executor-studio") && note.target.startsWith("lab/"),
    ),
  ).toEqual([]);

  await run(applyPlan(automatic, {}));
  const second = await run(computePlan(automatic));
  expect(second.changes).toEqual([]);
  expect(second.notes.filter(note => note.state === "reauthorize")).toEqual([]);

  // A writer that restores the old mode is drift the next plan rewrites.
  writeFileSync(lab, readFileSync(lab, "utf8").replace(url("lab"), browserUrl("lab")));
  const drift = await run(computePlan(automatic));
  expect(drift.changes.map(change => change.path)).toEqual([lab]);
});

test("only explicitly optional homes may skip a missing configuration file", async () => {
  const root = make();
  rmSync(join(root, `${profiles}/lab/codex/config.toml`));
  const { optional: _omitted, ...required } = options;
  const refusal = (overrides: Record<string, unknown>) =>
    run(
      Effect.flip(
        computePlan({
          ...installation(root),
          modules: [{ module: executor as never, options: { ...required, ...overrides } }],
        }),
      ),
    ).then(error => error.message);
  // Omitted and empty lists both make every selected home required.
  expect(await refusal({ homes: ["lab/codex"] })).toMatch(
    /lab\/codex configuration file is missing/,
  );
  expect(await refusal({ homes: ["lab/codex"], optional: [] })).toMatch(
    /lab\/codex configuration file is missing/,
  );
  const plan = await run(
    computePlan(installation(root, { optional: ["antigravity/*", "lab/codex"] })),
  );
  expect(plan.notes).toContainEqual({
    module: "executor",
    target: "lab/codex",
    state: "skipped",
    detail: "configuration file does not exist",
  });
});

test("fails closed on reserved names with foreign endpoints, grants or credentials, and on missing homes", async () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ "executor-studio": { url: "https://example.invalid/mcp" } }, /unexpected endpoint/],
    [{ "executor-lab": { url: url("studio") } }, /unexpected grant/],
    [{ unscoped: { url: `${declaration.origin}/mcp` } }, /bypass profile isolation/],
    [
      { "executor-lab": { url: url("lab"), headers: { Authorization: "not-a-real-token" } } },
      /authentication override/,
    ],
  ];
  for (const [servers, message] of cases) {
    const root = make();
    writeFileSync(
      join(root, `${profiles}/lab/pi/mcp.json`),
      JSON.stringify({ mcpServers: servers }),
    );
    const error = await run(Effect.flip(computePlan(installation(root))));
    expect(error.message).toMatch(message);
    expect(error.message).not.toContain("not-a-real-token");
  }
  const root = make();
  rmSync(join(root, `${profiles}/lab/claude`), { recursive: true });
  expect((await run(Effect.flip(computePlan(installation(root))))).message).toMatch(
    /lab\/claude home is missing/,
  );
  expect(
    (await run(Effect.flip(computePlan(installation(root, { access: { studio: ["studio"] } })))))
      .message,
  ).toMatch(/no access is declared for the lab scope/);
  expect(
    (
      await run(
        Effect.flip(computePlan(installation(root, { origin: "https://user:pw@example.test" }))),
      )
    ).message,
  ).toMatch(/credential-free/);
  expect(
    (await run(Effect.flip(computePlan(installation(root, { homes: ["nope/*"] }))))).message,
  ).toMatch(/no declared home matches nope/);
});
