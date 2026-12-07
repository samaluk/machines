import { dlopen, FFIType } from "bun:ffi";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { Duration, Effect } from "effect";
import { Refusal } from "./errors.js";

const LOCK_EX = 2,
  LOCK_NB = 4,
  LOCK_UN = 8;
let flock: ((fd: number, operation: number) => number) | undefined;
const native = () =>
  (flock ??= dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  }).symbols.flock as (fd: number, operation: number) => number);

/**
 * Hold an exclusive BSD `flock` on `path` for the scope. It interoperates with
 * other processes that use `flock` on the same file (for example Python's
 * `fcntl.flock`), is released if the process dies, and gives up after `timeout`.
 */
export const fileLock = (
  path: string,
  { label, timeout = "20 seconds" }: { label: string; timeout?: Duration.Input },
) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const fd = yield* Effect.try({
        try: () => {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          return openSync(path, "a", 0o600);
        },
        catch: () => new Refusal({ message: `Could not open the ${label} lock.` }),
      });
      const deadline = Date.now() + Duration.toMillis(timeout);
      while (true) {
        const locked = yield* Effect.try({
          try: () => native()(fd, LOCK_EX | LOCK_NB) === 0,
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
        if (locked) return fd;
        if (Date.now() >= deadline) {
          closeSync(fd);
          return yield* new Refusal({ message: `The ${label} is busy; retry after it completes.` });
        }
        yield* Effect.sleep("200 millis");
      }
    }),
    fd =>
      Effect.sync(() => {
        native()(fd, LOCK_UN);
        closeSync(fd);
      }),
  );
