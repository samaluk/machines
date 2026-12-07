import { lstat } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { readRegularFile, Refusal } from "@machines/core";
import { Effect, Schema } from "effect";

export const Endpoint = Schema.Struct({
  stateHome: Schema.String,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 })),
});
export type Endpoint = typeof Endpoint.Type;
const Registry = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    password: Schema.NonEmptyString,
    pid: Schema.Int.check(Schema.isGreaterThan(0)),
    version: Schema.NonEmptyString,
  }),
);
const Info = Schema.Struct({ pid: Schema.Int, version: Schema.String });
const Catalog = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      providerID: Schema.String,
      id: Schema.String,
    }),
  ),
});

export const origin = (port: number) => `http://127.0.0.1:${port}`;
const refuse = (detail: string) => new Refusal({ message: detail });

const registry = Effect.fn("opencodeService.registry")(function* ({ stateHome, port }: Endpoint) {
  const path = join(stateHome, "opencode/service.json");
  const owner = yield* Effect.tryPromise({
    try: () => lstat(path),
    catch: () => refuse("Native service registration is missing or unreadable."),
  });
  if (owner.uid !== process.getuid?.() || (owner.mode & 0o077) !== 0 || !owner.isFile()) {
    return yield* refuse("Native service registration must be a private file owned by this user.");
  }
  const { bytes } = yield* readRegularFile(path);
  if (bytes === null) return yield* refuse("Native service registration is missing.");
  const entry = yield* Schema.decodeEffect(Registry)(Buffer.from(bytes).toString("utf8")).pipe(
    Effect.mapError(() => refuse("Native service registration has an unexpected format.")),
  );
  if (entry.url !== origin(port))
    return yield* refuse(
      "Native service registration does not match the declared loopback address.",
    );
  return entry;
});

const request = (port: number, password: string, path: string) =>
  Effect.tryPromise({
    try: signal =>
      new Promise<unknown>((resolve, reject) => {
        const request = get(
          {
            host: "127.0.0.1",
            port,
            path,
            agent: false,
            signal,
            auth: `opencode:${password}`,
          },
          response => {
            if (response.statusCode !== 200) {
              response.destroy();
              reject(new Error("Unexpected local HTTP status"));
              return;
            }
            let length = 0;
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => {
              length += chunk.length;
              if (length > 8 * 1024 * 1024)
                response.destroy(new Error("Local response exceeded the size limit"));
              else chunks.push(chunk);
            });
            response.on("error", reject);
            response.on("end", () => {
              try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
              } catch (error) {
                reject(error);
              }
            });
          },
        );
        request.on("error", reject);
      }),
    catch: () => refuse("The registered service did not return a valid authenticated response."),
  }).pipe(
    Effect.timeout("4 seconds"),
    Effect.mapError(() =>
      refuse("The registered service did not return a valid authenticated response."),
    ),
  );

const authenticated = Effect.fn("opencodeService.authenticated")(function* (endpoint: Endpoint) {
  const entry = yield* registry(endpoint);
  const payload = yield* request(endpoint.port, entry.password, "/api/info");
  const info = yield* Schema.decodeUnknownEffect(Info)(payload).pipe(
    Effect.mapError(() => refuse("The service identity response has an unexpected format.")),
  );
  if (info.pid !== entry.pid || info.version !== entry.version) {
    return yield* refuse("The service identity does not match the native registration.");
  }
  return { info, get: (path: string) => request(endpoint.port, entry.password, path) };
});

export const openCodeInfo = (endpoint: Endpoint) =>
  authenticated(endpoint).pipe(Effect.map(({ info }) => info));

export const openCodeCatalog = Effect.fn("opencodeService.catalog")(function* (endpoint: Endpoint) {
  const service = yield* authenticated(endpoint);
  const payload = yield* service.get("/api/model");
  return yield* Schema.decodeUnknownEffect(Catalog)(payload).pipe(
    Effect.map(({ data }) => data),
    Effect.mapError(() => refuse("The registered service returned an unexpected catalog.")),
  );
});

export const openCodeSessionState = Effect.fn("opencodeService.sessions")(function* (
  endpoint: Endpoint,
) {
  const service = yield* authenticated(endpoint);
  const payload = yield* service.get("/api/session/active");
  const decode = Schema.decodeUnknownEffect(
    Schema.Struct({
      data: Schema.Union([
        Schema.Array(Schema.Unknown),
        Schema.Record(Schema.String, Schema.Unknown),
      ]),
    }),
  );
  return yield* decode(payload).pipe(
    Effect.map(({ data }) => ({ idle: Object.keys(data).length === 0, pid: service.info.pid })),
    Effect.mapError(() =>
      refuse("Active sessions could not be verified; the service was left running."),
    ),
  );
});
