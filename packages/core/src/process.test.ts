import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { capture, captureBytes, collectBytes } from "./process.js";

test("bounded output succeeds at the limit and fails rather than truncating", async () => {
  const stream = Stream.make(Uint8Array.of(1, 2), Uint8Array.of(3, 4));
  const bytes = await Effect.runPromise(collectBytes(stream, 4));
  expect([...bytes]).toEqual([1, 2, 3, 4]);
  const error = await Effect.runPromise(Effect.flip(collectBytes(stream, 3)));
  expect(error).toMatchObject({ _tag: "ByteLimitExceeded" });
});

test("process capture bounds each stream and keeps the native exit status", async () => {
  const command = ChildProcess.make(process.execPath, [
    "-e",
    'process.stdout.write("\\uFEFFx"); process.stderr.write("oops"); process.exitCode = 7;',
  ]);
  const code = ChildProcessSpawner.ExitCode(7);
  const output = await Effect.runPromise(
    captureBytes(command, { limit: 4 }).pipe(Effect.provide(BunServices.layer)),
  );
  expect(output.code).toBe(code);
  expect(output.stderr.toString("utf8")).toBe("oops");
  expect(await Effect.runPromise(capture(command).pipe(Effect.provide(BunServices.layer)))).toEqual(
    { code, stdout: "\uFEFFx" },
  );
  const error = await Effect.runPromise(
    captureBytes(command, { limit: 3 }).pipe(Effect.flip, Effect.provide(BunServices.layer)),
  );
  expect(error).toMatchObject({ _tag: "ByteLimitExceeded" });
});

test("process capture still times out a child that does not finish", async () => {
  const command = ChildProcess.make(process.execPath, ["-e", "await Bun.sleep(10000)"], {
    forceKillAfter: "100 millis",
  });
  const error = await Effect.runPromise(
    captureBytes(command, { timeout: "200 millis" }).pipe(
      Effect.flip,
      Effect.provide(BunServices.layer),
    ),
  );
  expect(error).toMatchObject({ _tag: "TimeoutError" });
});
