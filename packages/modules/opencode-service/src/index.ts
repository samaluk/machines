import { connect } from "node:net";
import {
  absoluteServicePath,
  check,
  defineModule,
  fileLock,
  findScopedHome,
  installUserUnit,
  loadUserUnit,
  parseJson,
  planUserUnit,
  Refusal,
  requireInstalledUserUnit,
  restartUserUnit,
  ServiceLabel,
  userSupervisor,
  userUnit,
  userUnitActive,
  Workspace,
  type ModuleContext,
  type ModuleOperation,
} from "@machines/core";
import { Console, Effect, Schedule, Schema } from "effect";
import { Endpoint, openCodeInfo, openCodeSessionState, origin } from "./probe.js";

export { Endpoint, openCodeCatalog } from "./probe.js";

const name = "opencode-service";
const Target = Schema.Struct({
  ...Endpoint.fields,
  home: Schema.String,
  label: ServiceLabel,
  launcher: Schema.String,
  searchPath: Schema.optionalKey(Schema.Array(Schema.String)),
});
const Options = Schema.Struct({ services: Schema.NonEmptyArray(Target) });
type Options = typeof Options.Type;
type Target = typeof Target.Type;

const refuse = (message: string) => new Refusal({ message: `${name}: ${message}` });
const NativeSettings = Schema.Struct({
  hostname: Schema.optionalKey(Schema.String),
  port: Schema.optionalKey(Schema.Int),
  remote: Schema.optionalKey(Schema.Unknown),
  disabled: Schema.optionalKey(Schema.Boolean),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

const validateTargets = (options: Options) =>
  Effect.gen(function* () {
    for (const key of ["home", "port", "label", "stateHome", "launcher"] as const) {
      if (new Set(options.services.map(target => target[key])).size !== options.services.length) {
        return yield* refuse(`services must have distinct ${key} values.`);
      }
    }
  });

const resolve = Effect.fn("opencodeService.resolve")(function* (
  target: Target,
  context: ModuleContext,
) {
  const home = yield* findScopedHome(context.homes, target.home, "opencode");
  const supervisor = userSupervisor();
  if (!supervisor) return yield* refuse("only launchd and systemd user services are supported.");
  const launcher = context.expand(target.launcher);
  const stateHome = context.expand(target.stateHome);
  if (![launcher, stateHome, ...(target.searchPath ?? [])].every(absoluteServicePath)) {
    return yield* refuse(`${target.home} needs absolute launcher, state and search paths.`);
  }
  const unit = userUnit(context.home, supervisor, {
    label: target.label,
    program: launcher,
    keepAlive: true,
    ...(target.searchPath ? { searchPath: target.searchPath } : {}),
    args: ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(target.port)],
  });
  return {
    unit,
    endpoint: { stateHome, port: target.port },
    settings: `${home.path}/service.json`,
  };
});

const validateNative = Effect.fn("opencodeService.validateNative")(function* (
  path: string,
  target: Target,
  files: Workspace,
) {
  const raw = yield* files.readText(path);
  if (raw === null) return;
  const settings = yield* parseJson(raw).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(NativeSettings)),
    Effect.mapError(() => refuse(`${target.home} has invalid native service settings.`)),
  );
  if (
    (settings.hostname !== undefined && settings.hostname !== "127.0.0.1") ||
    (settings.port !== undefined && settings.port !== target.port) ||
    settings.disabled ||
    (settings.remote !== undefined && settings.remote !== false) ||
    Object.keys(settings.env ?? {}).some(key => /^(XDG_|OPENCODE_|CPA_|CLIPROXYAPI_)/.test(key))
  ) {
    return yield* refuse(
      `${target.home} has conflicting native service settings. Review the host, port, remote access and environment settings locally.`,
    );
  }
});

const freePort = (port: number) =>
  Effect.promise(
    () =>
      new Promise<boolean>(resolve => {
        const socket = connect({ host: "127.0.0.1", port });
        const done = (free: boolean) => {
          socket.destroy();
          resolve(free);
        };
        socket.setTimeout(1000, () => done(false));
        socket.once("connect", () => done(false));
        socket.once("error", (error: NodeJS.ErrnoException) => done(error.code === "ECONNREFUSED"));
      }),
  );

const operation = (mode: "install" | "load" | "restart-idle"): ModuleOperation<Options> => ({
  description:
    mode === "install"
      ? "Install the reviewed user unit file"
      : mode === "load"
        ? "Enable and start the installed scoped OpenCode user service"
        : "Restart an installed service after checking that it has no active sessions",
  mutates: true,
  targeted: true,
  run: (options, context, id) =>
    Effect.gen(function* () {
      yield* validateTargets(options);
      const target = options.services.find(entry => entry.home === id);
      if (!target) return yield* refuse("select a declared scoped OpenCode home with --target.");
      const { unit, endpoint, settings } = yield* resolve(target, context);
      if (mode === "install") {
        yield* validateNative(settings, target, new Workspace());
        return yield* installUserUnit(context.home, unit);
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* fileLock(`${context.home}/.local/state/machines/apply.lock`, {
            label: "Machines apply",
          });
          yield* validateNative(settings, target, new Workspace());
          yield* requireInstalledUserUnit(unit);
          const active = yield* userUnitActive(unit);
          let previousPid: number | undefined;
          if (mode === "restart-idle") {
            if (!active)
              return yield* refuse("load the installed user service before restarting it.");
            const previous = yield* openCodeSessionState(endpoint);
            if (!previous.idle) return yield* refuse("the registered service has active sessions.");
            previousPid = previous.pid;
            yield* restartUserUnit(unit);
          } else {
            if (!active && !(yield* freePort(endpoint.port)))
              return yield* refuse(
                "the port already has a listener. Stop the previous owner before loading the unit.",
              );
            yield* loadUserUnit(unit);
          }
          const info = yield* openCodeInfo(endpoint).pipe(
            Effect.filterOrFail(
              info => info.pid !== previousPid,
              () => refuse("the previous service process still owns the registration."),
            ),
            Effect.retry({ times: 12, schedule: Schedule.spaced("750 millis") }),
          );
          yield* Console.log(
            `${target.home}: registered OpenCode ${info.version} at ${origin(endpoint.port)}.`,
          );
        }),
      );
    }),
});

export const opencodeService = defineModule({
  name,
  options: Options,
  plan: (options, context) =>
    Effect.gen(function* () {
      yield* validateTargets(options);
      for (const target of options.services) {
        const { unit, settings } = yield* resolve(target, context);
        yield* validateNative(settings, target, context.files);
        yield* planUserUnit(name, unit, context.files);
      }
    }),
  status: (options, context) =>
    Effect.forEach(options.services, target =>
      Effect.gen(function* () {
        const { endpoint } = yield* resolve(target, context);
        const info = yield* openCodeInfo(endpoint);
        return check(
          `OpenCode · ${target.home}`,
          "ok",
          `Registered OpenCode ${info.version} at ${origin(endpoint.port)}`,
        );
      }).pipe(
        Effect.catch(error =>
          Effect.succeed(
            check(
              `OpenCode · ${target.home}`,
              "attention",
              error.message,
              `machines run ${name} load --target ${target.home} --yes`,
              "Inspect the user unit and the native service registry on this host.",
            ),
          ),
        ),
      ),
    ),
  operations: {
    install: operation("install"),
    load: operation("load"),
    "restart-idle": operation("restart-idle"),
  },
});
