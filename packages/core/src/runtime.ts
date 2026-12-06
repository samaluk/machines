import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Cause, Console, Effect, Layer, Logger, Runtime } from "effect";
import { CliConfig, CliOutput, GlobalFlag } from "effect/cli";

export { BunSocket } from "@effect/platform-bun";
export { BunServices };
export { Config, Console, Effect, FileSystem, Layer, Option, Path, Redacted, Schema, Stream } from "effect";
export { Argument, Command, Flag } from "effect/cli";
export { ChildProcess, ChildProcessSpawner } from "effect/process";
export { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
export { Socket } from "effect/socket";

export const cliOptions = { version: "0.1.0" };
const cliConfig = CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] });
const cliOutput = CliOutput.layerPresenter({ present: event => event._tag === "InvalidInvocation"
  ? Console.error(CliOutput.defaultFormatter().formatErrors(event.errors))
  : CliOutput.defaultPresenter.present(event) });
export const cliServices = Layer.mergeAll(BunServices.layer, cliConfig, cliOutput);

export const runMain = <Value, Error>(program: Effect.Effect<Value, Error>) => program.pipe(
  Effect.tapCause(cause => !Cause.hasInterruptsOnly(cause) && Runtime.getErrorReported(Cause.squash(cause))
    ? Effect.logError(cause)
    : Effect.void),
  Effect.provideService(Logger.LogToStderr, true),
  BunRuntime.runMain({ disableErrorReporting: true }),
);
