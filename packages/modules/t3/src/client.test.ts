import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { readT3 } from "./client.js";

const resources: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of resources.splice(0).reverse()) cleanup();
});

const fakeToken = "fixture-session-secret";
const fakeTicket = "fixture-ticket-secret";
const fakeSession = "fixture-session-id";
const fixture = ({
  outcome = "success",
  protocol = 2,
  missingToken = false,
}: {
  outcome?:
    | "success"
    | "reject"
    | "invalid"
    | "stall-rpc"
    | "stall-ticket"
    | "redirect"
    | "oversized";
  protocol?: number;
  missingToken?: boolean;
} = {}) => {
  const home = mkdtempSync(join(tmpdir(), "t3-inventory-"));
  resources.push(() => rmSync(home, { recursive: true, force: true }));
  const base = join(home, "t3 data"),
    cli = join(home, "t3"),
    log = join(home, "calls.txt");
  mkdirSync(join(base, "userdata"), { recursive: true });
  writeFileSync(log, "");
  writeFileSync(
    cli,
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$3" = issue ]; then
  printf '%s\\n' '${JSON.stringify({ sessionId: fakeSession, token: missingToken ? undefined : fakeToken })}'
fi
`,
    { mode: 0o700 },
  );

  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const calls: string[] = [];
  const requests: { id: string; tag: string; payload: unknown; headers: unknown }[] = [];
  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, runtime) {
      const url = new URL(request.url);
      calls.push(url.pathname);
      if (url.pathname === "/.well-known/t3/environment") {
        return Response.json({
          environmentId: "fixture-environment",
          orchestrationProtocolVersion: protocol,
        });
      }
      if (
        url.pathname === "/api/auth/websocket-ticket" &&
        request.method === "POST" &&
        request.headers.get("authorization") === `Bearer ${fakeToken}`
      ) {
        if (outcome === "oversized") return new Response("x".repeat(1024 * 1024 + 1));
        if (outcome === "redirect") return Response.redirect(new URL("/unexpected", url).href, 307);
        if (outcome === "stall-ticket")
          return new Response(
            new ReadableStream({ start: controller => controller.enqueue(new Uint8Array([123])) }),
          );
        return Response.json({ ticket: fakeTicket });
      }
      if (
        url.pathname === "/ws" &&
        url.searchParams.get("wsTicket") === fakeTicket &&
        url.searchParams.get("orchestrationProtocol") === "2"
      ) {
        if (runtime.upgrade(request, { data: undefined })) return;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      close: () => closed.resolve(),
      message(socket, data) {
        const frame = JSON.parse(String(data));
        if (frame._tag !== "Request") {
          calls.push(frame._tag);
          return;
        }
        requests.push(frame);
        if (requests.length !== 3) return;
        ready.resolve();
        if (outcome === "stall-rpc") return;
        const id = (tag: string) => requests.find(request => request.tag === tag)!.id;
        const config = id("server.getConfig"),
          active = id("orchestration.subscribeShell"),
          archived = id("orchestration.getArchivedShellSnapshot");
        const exit = (requestId: string, value: object) => ({
          _tag: "Exit",
          requestId,
          exit: { _tag: "Success", value },
        });
        if (outcome === "reject") {
          socket.send(
            JSON.stringify({
              _tag: "Exit",
              requestId: config,
              exit: { _tag: "Failure", reason: fakeToken },
            }),
          );
          return;
        }
        if (outcome === "invalid") {
          socket.send(`bad JSON with ${fakeTicket}`);
          return;
        }
        socket.send(
          JSON.stringify([
            { _tag: "Ping" },
            {
              _tag: "Chunk",
              requestId: active,
              values: [
                { kind: "delta" },
                { kind: "snapshot", snapshot: { projects: [{ id: "active" }] } },
              ],
            },
          ]),
        );
        socket.send(JSON.stringify(exit(archived, { projects: [{ id: "archived" }] })));
        socket.send(
          JSON.stringify(
            exit(config, {
              settings: { providerInstances: { personal: { driver: "codex" } } },
              providers: [],
            }),
          ),
        );
      },
    },
  });
  resources.push(() => {
    void server.stop(true);
  });
  const runtimePath = join(base, "userdata/server-runtime.json");
  writeFileSync(runtimePath, JSON.stringify({ origin: server.url.origin }));
  const reader = readT3(home, { MACHINES_T3_HOME: base, MACHINES_T3_CLI: cli }).pipe(
    Effect.provide(BunServices.layer),
  );
  const commands = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  const expectRevoked = () =>
    expect(commands()).toEqual([
      `auth session issue --base-dir ${base} --ttl 2m --label machines project inventory --scope orchestration:read --json`,
      `auth session revoke --base-dir ${base} ${fakeSession}`,
    ]);
  return { reader, commands, calls, requests, ready, closed, runtimePath, expectRevoked };
};

test("reads T3 snapshots over protocol 2, stops the subscription, and revokes its read session", async () => {
  const { reader, requests, calls, closed, expectRevoked } = fixture();
  expect(await Effect.runPromise(reader)).toEqual({
    environmentId: "fixture-environment",
    instances: { personal: { driver: "codex" } },
    providers: [],
    projects: [{ id: "archived" }, { id: "active" }],
  });
  await closed.promise;
  expect(requests.map(({ tag, payload, headers }) => [tag, payload, headers])).toEqual([
    ["server.getConfig", {}, []],
    ["orchestration.subscribeShell", {}, []],
    ["orchestration.getArchivedShellSnapshot", {}, []],
  ]);
  expect(calls).toEqual([
    "/.well-known/t3/environment",
    "/api/auth/websocket-ticket",
    "/ws",
    "Pong",
    "Interrupt",
  ]);
  expectRevoked();
});

test.each([
  ["reject", "rpc-rejected"],
  ["invalid", "invalid-response"],
  ["redirect", "read-failed"],
  ["oversized", "output-too-large"],
] as const)("reports %s safely and revokes its session", async (outcome, reason) => {
  const { reader, calls, expectRevoked } = fixture({ outcome });
  const error = await Effect.runPromise(Effect.flip(reader));
  expect(error).toMatchObject({ _tag: "SourceReadFailure", reason });
  expect(JSON.stringify(error)).not.toContain("fixture-");
  expect(calls).not.toContain("/unexpected");
  expectRevoked();
});

test("revokes a session with an ID even when the CLI omitted its token", async () => {
  const { reader, calls, expectRevoked } = fixture({ missingToken: true });
  expect(await Effect.runPromise(Effect.flip(reader))).toMatchObject({
    reason: "invalid-response",
  });
  expect(calls).toEqual(["/.well-known/t3/environment"]);
  expectRevoked();
});

test("never issues a session for incompatible protocols or non-loopback origins", async () => {
  const { reader, runtimePath, commands, calls } = fixture({ protocol: 1 });
  expect(await Effect.runPromise(Effect.flip(reader))).toMatchObject({
    reason: "unsupported-protocol",
  });
  writeFileSync(runtimePath, JSON.stringify({ origin: "https://example.invalid" }));
  expect(await Effect.runPromise(Effect.flip(reader))).toMatchObject({ reason: "unsafe-origin" });
  expect(calls).toEqual(["/.well-known/t3/environment"]);
  expect(commands()).toEqual([]);
});

test("closes the socket and revokes the session when the read is interrupted", async () => {
  const { reader, ready, closed, expectRevoked } = fixture({ outcome: "stall-rpc" });
  const abort = new AbortController();
  const result = Effect.runPromiseExit(reader, { signal: abort.signal });
  await Promise.race([
    ready.promise,
    result.then(() => {
      throw new Error("Reader completed before opening the socket");
    }),
  ]);
  abort.abort();
  expect(await result).toMatchObject({ _tag: "Failure" });
  await closed.promise;
  expectRevoked();
});

test("times out while reading a stalled ticket body and revokes the session", async () => {
  const { reader, expectRevoked } = fixture({ outcome: "stall-ticket" });
  expect(await Effect.runPromise(Effect.flip(reader))).toMatchObject({ reason: "timeout" });
  expectRevoked();
}, 12000);
