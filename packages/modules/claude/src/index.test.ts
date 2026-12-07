import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import {
  applyPlan,
  computePlan,
  resolveHomes,
  type Installation,
  type PlanPlatform,
} from "@machines/core";
import { Effect } from "effect";
import { claude, ClaudeOptions } from "./index.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

const options = {
  homes: ["personal/claude", "work/claude"],
  scopes: {
    personal: { model: "personal/provider/opus", effort: "high", auto_compact: false },
    work: { model: "work/provider/sol", effort: "medium", auto_compact: true },
  },
} as const satisfies typeof ClaudeOptions.Type;

const fixture = (overrides: Partial<typeof ClaudeOptions.Type> = {}) => {
  const root = mkdtempSync(join(tmpdir(), "machines-claude-"));
  roots.push(root);
  const expand = (path: string) => join(root, path.slice(2));
  const homes = resolveHomes(
    {
      "personal/claude": { harness: "claude", path: "~/personal/claude", scope: "personal" },
      "work/claude": { harness: "claude", path: "~/work/claude", scope: "work" },
      "default/claude": {
        harness: "claude",
        path: "~/.claude",
        scope: "personal",
        role: "default",
      },
    },
    expand,
  );
  const installation: Installation = {
    modules: [{ module: claude as never, options: { ...options, ...overrides } }],
    context: { home: root, expand, homes },
  };
  const write = (home: string, value: string) => {
    const path = join(root, home, "settings.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, value, { mode: 0o640 });
    return path;
  };
  return { installation, write };
};

const run = <A, E>(effect: Effect.Effect<A, E, PlanPlatform>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

test("changes only the three scoped root keys and converges without changing formatting or mode", async () => {
  const { installation, write } = fixture();
  const before =
    '{\r\n\t"model" : "old",\r\n\t"effortLevel" : "low",\r\n\t"autoCompactEnabled" : true,\r\n\t"attribution" : {"model":"untouched"},\r\n\t"theme" : "dark"\r\n}\r\n';
  const personal = write("personal/claude", before);
  const work = write("work/claude", '{"env":{"model":"untouched"}}\n');
  const defaultPath = write(".claude", before);

  await run(applyPlan(installation, {}));
  expect(readFileSync(personal, "utf8")).toBe(
    before
      .replace('"old"', '"personal/provider/opus"')
      .replace('"low"', '"high"')
      .replace("true", "false"),
  );
  expect(readFileSync(work, "utf8")).toBe(
    '{"env":{"model":"untouched"},"model":"work/provider/sol","effortLevel":"medium","autoCompactEnabled":true}\n',
  );
  expect(readFileSync(defaultPath, "utf8")).toBe(before);
  expect(statSync(personal).mode & 0o777).toBe(0o640);

  const second = await run(computePlan(installation));
  expect(second.changes).toEqual([]);
  expect(second.notes.map(note => [note.target, note.state])).toEqual([
    ["personal/claude", "aligned"],
    ["work/claude", "aligned"],
  ]);
});

test("defers missing settings and refuses malformed or non-object JSON", async () => {
  const { installation, write } = fixture();
  const plan = await run(computePlan(installation));
  expect(plan.changes).toEqual([]);
  expect(plan.notes).toEqual(
    options.homes.map(target => ({
      module: "claude",
      target,
      state: "deferred",
      detail: "settings.json is not provisioned",
    })),
  );

  for (const invalid of ["", "{", "[]", "null"]) {
    write("personal/claude", invalid);
    const error = await run(Effect.flip(computePlan(installation)));
    expect(error.message).toMatch(/settings\.json: .*JSON/);
  }
});

test("refuses foreign model routes", async () => {
  const { installation } = fixture({
    scopes: {
      ...options.scopes,
      work: { ...options.scopes.work, model: "personal/provider/opus" },
    },
  });
  const error = await run(Effect.flip(computePlan(installation)));
  expect(error.message).toContain("the work model must be a route in the work/ account scope");
});

test("refuses default homes, wildcard selectors and scoped IDs declared with a default role", async () => {
  for (const id of ["default/claude", "*/claude"]) {
    const { installation } = fixture({ homes: [id] });
    const error = await run(Effect.flip(computePlan(installation)));
    expect(error.message).toContain("exact home ID");
  }

  const { installation } = fixture();
  const homes = installation.context.homes.map(home =>
    home.id === "personal/claude" ? { ...home, role: "default" as const } : home,
  );
  const error = await run(
    Effect.flip(computePlan({ ...installation, context: { ...installation.context, homes } })),
  );
  expect(error.message).toContain("personal/claude must be declared as a scoped Claude profile");
});
