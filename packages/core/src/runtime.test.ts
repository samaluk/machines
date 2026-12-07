import { expect, test } from "bun:test";

const runtime = new URL("./runtime.ts", import.meta.url).href;
const errors = new URL("./errors.ts", import.meta.url).href;

const run = (handler: string) =>
  Bun.spawnSync([
    process.execPath,
    "-e",
    `
  import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
  import { Command } from ${JSON.stringify(import.meta.resolve("effect/cli"))};
  import { cliOptions, cliServices, runMain } from ${JSON.stringify(runtime)};
  import { Refusal } from ${JSON.stringify(errors)};
  const command = Command.make("fixture", {}, () => ${handler});
  Command.runWith(command, cliOptions)([]).pipe(Effect.provide(cliServices), runMain);
`,
  ]);

test("unhandled failures and defects are reported on stderr", () => {
  for (const operation of ["fail", "die"]) {
    const result = run(`Effect.${operation}(new Error("fixture failure"))`);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain("fixture failure");
  }
});

test("CLI refusals are rendered once and leave stdout empty", () => {
  const result = run('Effect.fail(new Refusal({ message: "fixture refusal" }))');
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString().match(/fixture refusal/g)).toEqual(["fixture refusal"]);
});
