import { Duration, Effect, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ByteLimitExceeded, NativeFailure, Refusal } from "./errors.js";

export const collectBytes = <Error, Services>(
  stream: Stream.Stream<Uint8Array, Error, Services>,
  limit: number,
) =>
  Stream.limitBytes<Error | ByteLimitExceeded, Services>(stream, limit, () =>
    Stream.fail(new ByteLimitExceeded()),
  ).pipe(
    Stream.mkArrayBuffer,
    Effect.map(bytes => Buffer.from(bytes)),
  );

export const captureBytes = Effect.fn("process.captureBytes")(function* (
  command: ChildProcess.Command,
  { limit = 4 * 1024 * 1024, timeout = "20 seconds" as Duration.Input } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(command);
      const [stdout, stderr] = yield* Effect.all(
        [collectBytes(child.stdout, limit), collectBytes(child.stderr, limit)],
        { concurrency: 2 },
      );
      const code = yield* child.exitCode;
      return { code, stdout, stderr };
    }),
  ).pipe(Effect.timeout(timeout));
});

export const capture = (
  command: ChildProcess.Command,
  options?: Parameters<typeof captureBytes>[1],
) =>
  captureBytes(command, options).pipe(
    Effect.map(({ code, stdout }) => ({ code, stdout: stdout.toString("utf8") })),
  );

export const runNativeOperation = Effect.fn("process.runNativeOperation")(function* (
  label: string,
  command: ReadonlyArray<string>,
  args: ReadonlyArray<string>,
  expand: (path: string) => string,
) {
  const [executable, ...prefix] = command.map(expand);
  if (!executable)
    return yield* new Refusal({ message: `${label}: no executable was configured.` });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(executable, [...prefix, ...args], {
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
        forceKillAfter: "2 seconds",
      }),
    )
    .pipe(
      Effect.timeout("3 minutes"),
      Effect.mapError(
        () => new Refusal({ message: `${label}: the native command could not complete.` }),
      ),
    );
  if (code !== 0) return yield* new NativeFailure({ code });
});
