import { BunSocket } from "@effect/platform-bun";
import { capture, collectBytes, processReadFailure, SourceReadFailure } from "@machines/core";
import { Console, Effect, FileSystem, Layer, Path, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess } from "effect/process";
import { Socket } from "effect/socket";

const metadataLimit = 1024 * 1024;
const rpcLimit = 16 * 1024 * 1024;
const failure = (reason: NonNullable<SourceReadFailure["reason"]>) =>
  new SourceReadFailure({ reason });
const invalidResponse = () => failure("invalid-response");

const Runtime = Schema.Struct({ origin: Schema.NonEmptyString });
const Descriptor = Schema.Struct({
  environmentId: Schema.NonEmptyString,
  orchestrationProtocolVersion: Schema.Unknown,
});
const Session = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  token: Schema.optionalKey(Schema.Unknown),
});
const Ticket = Schema.Struct({ ticket: Schema.NonEmptyString });
const Envelope = Schema.Struct({
  _tag: Schema.String,
  requestId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  exit: Schema.optionalKey(Schema.Unknown),
  values: Schema.optionalKey(Schema.Unknown),
});
const ExitFrame = Schema.Struct({ _tag: Schema.String, value: Schema.optionalKey(Schema.Unknown) });
const ChunkValues = Schema.Array(
  Schema.Struct({ kind: Schema.String, snapshot: Schema.optionalKey(Schema.Unknown) }),
);
const Frames = Schema.fromJsonString(Schema.Union([Envelope, Schema.Array(Envelope)]));
const Configuration = Schema.Struct({
  settings: Schema.Struct({ providerInstances: Schema.optionalKey(Schema.Unknown) }),
  providers: Schema.Unknown,
});
const Projects = Schema.Struct({ projects: Schema.Array(Schema.Unknown) });

const nativeCommand = (cli: string, args: string[], timeout: "45 seconds" | "5 seconds") =>
  capture(
    ChildProcess.make(cli, args, {
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
    { limit: metadataLimit, timeout },
  ).pipe(
    Effect.mapError(processReadFailure),
    Effect.flatMap(({ code, stdout }) =>
      code === 0 ? Effect.succeed(stdout) : Effect.fail(failure("command-failed")),
    ),
  );

const readJson = Effect.fnUntraced(
  function* <Value, Input>(
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<Value, Input>,
  ) {
    const baseClient = yield* HttpClient.HttpClient;
    const client = HttpClient.withScope(HttpClient.filterStatusOk(baseClient));
    const response = yield* client
      .execute(request)
      .pipe(Effect.mapError(() => failure("read-failed")));
    const bytes = yield* collectBytes(response.stream, metadataLimit).pipe(
      Effect.mapError(error =>
        failure(error._tag === "ByteLimitExceeded" ? "output-too-large" : "read-failed"),
      ),
    );
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      new TextDecoder().decode(bytes),
    ).pipe(Effect.mapError(invalidResponse));
  },
  Effect.scoped,
  Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(failure("timeout")) }),
);

const methods = {
  "1": "server.getConfig",
  "2": "orchestration.subscribeShell",
  "3": "orchestration.getArchivedShellSnapshot",
} as const;
const socketFailure = (error: Socket.SocketError) =>
  failure(
    error.reason._tag === "SocketOpenError" && error.reason.kind === "Timeout"
      ? "timeout"
      : "read-failed",
  );
const readSnapshots = Effect.fnUntraced(
  function* (url: string) {
    const socket = yield* Socket.makeWebSocket(url, {
      openTimeout: "5 seconds",
      highWaterMark: rpcLimit,
    });
    const { pull } = yield* socket.reader.pipe(
      Effect.mapError(socketFailure),
      Effect.catchDefect(() => Effect.fail(failure("read-failed"))),
    );
    const writer = yield* socket.writer;
    const send = (frame: object) =>
      writer.write(JSON.stringify(frame)).pipe(Effect.mapError(socketFailure));
    const pending = new Map(Object.entries(methods));
    const results = new Map<string, unknown>();
    for (const [id, tag] of pending)
      yield* send({ _tag: "Request", id, tag, payload: {}, headers: [] });

    const decoder = new TextDecoder();
    let received = 0;
    while (pending.size > 0) {
      const messages = yield* pull.pipe(Effect.mapError(socketFailure));
      for (const message of messages) {
        received += typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
        if (received > rpcLimit) return yield* failure("output-too-large");
        const decoded = yield* Schema.decodeEffect(Frames)(
          typeof message === "string" ? message : decoder.decode(message),
        ).pipe(Effect.mapError(invalidResponse));
        for (const frame of Array.isArray(decoded) ? decoded : [decoded]) {
          if (frame._tag === "Ping") {
            yield* send({ _tag: "Pong" });
            continue;
          }
          const id = String(frame.requestId);
          const method = pending.get(id);
          if (!method) continue;
          if (frame._tag === "Exit") {
            const exit = yield* Schema.decodeUnknownEffect(ExitFrame)(frame.exit).pipe(
              Effect.mapError(invalidResponse),
            );
            if (exit._tag !== "Success") return yield* failure("rpc-rejected");
            if (method === "orchestration.subscribeShell") return yield* invalidResponse();
            results.set(method, exit.value);
          } else if (frame._tag === "Chunk" && method === "orchestration.subscribeShell") {
            const values = yield* Schema.decodeUnknownEffect(ChunkValues)(frame.values).pipe(
              Effect.mapError(invalidResponse),
            );
            const snapshot = values.find(value => value.kind === "snapshot");
            if (!snapshot) continue;
            results.set(method, snapshot.snapshot);
            yield* send({ _tag: "Interrupt", requestId: id });
          } else continue;
          pending.delete(id);
        }
      }
    }
    const config = yield* Schema.decodeUnknownEffect(Configuration)(
      results.get("server.getConfig"),
    ).pipe(Effect.mapError(invalidResponse));
    const active = yield* Schema.decodeUnknownEffect(Projects)(
      results.get("orchestration.subscribeShell"),
    ).pipe(Effect.mapError(invalidResponse));
    const archived = yield* Schema.decodeUnknownEffect(Projects)(
      results.get("orchestration.getArchivedShellSnapshot"),
    ).pipe(Effect.mapError(invalidResponse));
    return {
      instances: config.settings.providerInstances ?? {},
      providers: config.providers,
      projects: [...archived.projects, ...active.projects],
    };
  },
  Effect.scoped,
  Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.fail(failure("timeout")) }),
);

const transport = Layer.merge(FetchHttpClient.layer, BunSocket.layerWebSocketConstructor);

export const readT3 = Effect.fnUntraced(
  function* (
    home: string,
    overrides: {
      readonly MACHINES_T3_HOME?: string;
      readonly MACHINES_T3_CLI?: string;
    } = {
      MACHINES_T3_HOME: process.env.MACHINES_T3_HOME,
      MACHINES_T3_CLI: process.env.MACHINES_T3_CLI,
    },
  ) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const base = overrides.MACHINES_T3_HOME
      ? paths.resolve(overrides.MACHINES_T3_HOME)
      : paths.join(home, ".t3");
    const runtimePath = paths.join(base, "userdata/server-runtime.json");
    const info = yield* fs
      .stat(runtimePath)
      .pipe(
        Effect.mapError(error =>
          failure(error.reason._tag === "NotFound" ? "not-running" : "read-failed"),
        ),
      );
    if (info.type !== "File") return yield* invalidResponse();
    const runtimeBytes = yield* collectBytes(fs.stream(runtimePath), metadataLimit).pipe(
      Effect.mapError(error =>
        failure(error._tag === "ByteLimitExceeded" ? "output-too-large" : "read-failed"),
      ),
    );
    const runtime = yield* Schema.decodeEffect(Schema.fromJsonString(Runtime))(
      new TextDecoder().decode(runtimeBytes),
    ).pipe(Effect.mapError(invalidResponse));
    const origin = URL.parse(runtime.origin);
    if (
      !origin ||
      origin.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
      origin.username ||
      origin.password
    ) {
      return yield* failure("unsafe-origin");
    }
    const descriptor = yield* readJson(
      HttpClientRequest.get(new URL("/.well-known/t3/environment", origin)),
      Descriptor,
    );
    if (descriptor.orchestrationProtocolVersion !== 2)
      return yield* failure("unsupported-protocol");

    let cli: string | undefined;
    for (const candidate of [
      overrides.MACHINES_T3_CLI,
      paths.join(home, ".t3/bin/t3"),
      paths.join(home, ".local/bin/t3"),
    ]) {
      if (
        candidate &&
        (yield* fs.exists(candidate).pipe(Effect.mapError(() => failure("read-failed"))))
      ) {
        cli = candidate;
        break;
      }
    }
    if (!cli) return yield* failure("missing-executable");
    const executable = cli;
    const session = yield* Effect.acquireRelease(
      nativeCommand(
        executable,
        [
          "auth",
          "session",
          "issue",
          "--base-dir",
          base,
          "--ttl",
          "2m",
          "--label",
          "machines project inventory",
          "--scope",
          "orchestration:read",
          "--json",
        ],
        "45 seconds",
      ).pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Session))),
        Effect.catchTag("SchemaError", invalidResponse),
      ),
      ({ sessionId }) =>
        nativeCommand(
          executable,
          ["auth", "session", "revoke", "--base-dir", base, sessionId],
          "5 seconds",
        ).pipe(
          Effect.catchTag("SourceReadFailure", () =>
            Console.error(
              "Could not revoke the temporary T3 session; it expires after two minutes.",
            ),
          ),
        ),
    );
    const token = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(session.token).pipe(
      Effect.map(Redacted.make),
      Effect.mapError(invalidResponse),
    );
    const ticket = yield* readJson(
      HttpClientRequest.post(new URL("/api/auth/websocket-ticket", origin)).pipe(
        HttpClientRequest.bearerToken(token),
      ),
      Ticket,
    );
    const url = new URL("/ws", origin);
    url.protocol = "ws:";
    url.searchParams.set("wsTicket", ticket.ticket);
    url.searchParams.set("orchestrationProtocol", "2");
    return { environmentId: descriptor.environmentId, ...(yield* readSnapshots(url.href)) };
  },
  Effect.scoped,
  Effect.provide(transport),
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
);
