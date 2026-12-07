import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect, Schema } from "effect";
import { editToml } from "./edit/toml.js";
import { fileLock } from "./lock.js";
import { defineModule } from "./module.js";
import {
  applyPlan,
  computePlan,
  planReport,
  sha256,
  Workspace,
  writeFileAtomic,
  type Installation,
} from "./plan.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "machines-plan-"));
  roots.push(root);
  return root;
};
const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)) as Effect.Effect<A, E>);

const settings = defineModule({
  name: "fixture",
  options: Schema.Struct({ file: Schema.String, model: Schema.String }),
  plan: (options, { files }) =>
    Effect.gen(function* () {
      const text = yield* files.readText(options.file);
      if (text === null) return files.note("fixture", options.file, "deferred");
      yield* files.propose(
        "fixture",
        options.file,
        yield* editToml(text, [{ op: "set", path: ["model"], value: options.model }]),
        "model",
      );
    }),
});
const installation = (home: string, options: { file: string; model: string }): Installation => ({
  modules: [{ module: settings as never, options }],
  context: { home, expand: path => path, homes: [] },
});

test("plans owned edits, applies them atomically with the existing mode, and verifies convergence", async () => {
  const home = temp();
  const file = join(home, "config.toml");
  writeFileSync(file, '# keep\nmodel = "old"\n[x]\ny = 1\n');
  chmodSync(file, 0o640);
  const setup = installation(home, { file, model: "new" });
  const plan = await run(computePlan(setup));
  expect(planReport(plan).changes).toEqual([
    {
      module: "fixture",
      path: file,
      reasons: ["model"],
      state: "update",
      before: sha256(readFileSync(file)),
      after: sha256(Buffer.from('# keep\nmodel = "new"\n[x]\ny = 1\n')),
    },
  ]);
  expect(readFileSync(file, "utf8")).toContain('"old"');
  const report = await run(applyPlan(setup, { expected: planReport(plan) as never }));
  expect(report.changes).toHaveLength(1);
  expect(readFileSync(file, "utf8")).toBe('# keep\nmodel = "new"\n[x]\ny = 1\n');
  expect(statSync(file).mode & 0o777).toBe(0o640);
  expect((await run(computePlan(setup))).changes).toEqual([]);
});

test("refuses a reviewed plan that no longer matches and files that changed", async () => {
  const home = temp();
  const file = join(home, "config.toml");
  writeFileSync(file, 'model = "old"\n');
  const setup = installation(home, { file, model: "new" });
  const reviewed = planReport(await run(computePlan(setup)));
  writeFileSync(file, 'model = "other"\n');
  const error = await run(Effect.flip(applyPlan(setup, { expected: reviewed as never })));
  expect(error.message).toMatch(/differ from the reviewed plan/);
  expect(readFileSync(file, "utf8")).toBe('model = "other"\n');
  const stale = await run(
    Effect.flip(
      writeFileAtomic(file, Buffer.from("x"), { expected: Buffer.from('model = "old"\n') }),
    ),
  );
  expect(stale.message).toMatch(/changed since planning/);
});

test("creates new files 0600, defers missing inputs and never edits through symlinks", async () => {
  const home = temp();
  const created = join(home, "new.json");
  await run(writeFileAtomic(created, Buffer.from("{}\n"), { expected: null }));
  expect(statSync(created).mode & 0o777).toBe(0o600);
  const missing = await run(
    computePlan(installation(home, { file: join(home, "absent.toml"), model: "m" })),
  );
  expect(missing.notes).toEqual([
    { module: "fixture", target: join(home, "absent.toml"), state: "deferred" },
  ]);
  const link = join(home, "link.toml");
  writeFileSync(join(home, "real.toml"), 'model = "old"\n');
  symlinkSync(join(home, "real.toml"), link);
  const error = await run(Effect.flip(computePlan(installation(home, { file: link, model: "m" }))));
  expect(error.message).toMatch(/symbolic link/);
});

test("modules compose edits without writing and retain the original comparison", async () => {
  const home = temp();
  const file = join(home, "config.toml");
  writeFileSync(file, 'model = "disk"\n');
  const workspace = new Workspace();
  await run(workspace.propose("model", file, 'model = "declared"\n', "model"));
  const pending = await run(workspace.readText(file));
  await run(workspace.propose("features", file, pending + "extra = 1\n", "extra"));
  expect(workspace.changes).toHaveLength(1);
  expect(Buffer.from(workspace.changes[0]!.before!).toString()).toBe('model = "disk"\n');
  expect(Buffer.from(workspace.changes[0]!.after).toString()).toBe(
    'model = "declared"\nextra = 1\n',
  );
  expect(readFileSync(file, "utf8")).toBe('model = "disk"\n');
});

test("file locks exclude other flock holders, including Python's fcntl.flock", async () => {
  const lock = join(temp(), "state", "lock");
  await run(
    Effect.scoped(
      Effect.gen(function* () {
        yield* fileLock(lock, { label: "fixture" });
        const second = yield* Effect.flip(
          Effect.scoped(fileLock(lock, { label: "fixture", timeout: "300 millis" })),
        );
        expect(second.message).toMatch(/fixture is busy/);
      }),
    ),
  );
  const python = Bun.which("python3");
  if (!python) return;
  const holder = Bun.spawn(
    [
      python,
      "-I",
      "-c",
      "import fcntl,sys,time\nf=open(sys.argv[1],'a')\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(5)",
      lock,
    ],
    { stdout: "pipe" },
  );
  const reader = holder.stdout.getReader();
  await reader.read();
  const blocked = await run(
    Effect.flip(Effect.scoped(fileLock(lock, { label: "CPA refresh", timeout: "300 millis" }))),
  );
  expect(blocked.message).toMatch(/CPA refresh is busy/);
  holder.kill();
  await holder.exited;
  await run(Effect.scoped(fileLock(lock, { label: "CPA refresh", timeout: "2 seconds" })));
});
