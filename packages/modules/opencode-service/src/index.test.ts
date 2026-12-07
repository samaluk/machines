import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliServices, resolveHomes, userUnit, Workspace } from "@machines/core";
import { Effect } from "effect";
import { opencodeService, openCodeCatalog } from "./index.js";

test("renders native service arguments as data and preserves a foreign unit", async () => {
  const program = "/example/A & B/%h/$tool";
  const mac = userUnit("/home", "launchd", {
    label: "test.service",
    program,
    args: ["serve", "--service"],
    keepAlive: true,
  });
  expect(mac.contents).toContain("<string>/example/A &amp; B/%h/$tool</string>");
  expect(mac.contents).toContain("<key>KeepAlive</key><true/>");
  const linux = userUnit("/home", "systemd", {
    label: "test.service",
    program,
    args: ["serve", "--service"],
    keepAlive: true,
  });
  expect(linux.contents).toContain('ExecStart=:"/example/A & B/%%h/$tool" "serve" "--service"');
  expect(linux.contents).toContain("Restart=always");

  if (process.platform !== "darwin" && process.platform !== "linux") return;
  const home = mkdtempSync(join(tmpdir(), "machines-services-"));
  const expand = (path: string) => path.replace(/^~/, home);
  const homes = resolveHomes(
    { "test/opencode": { path: "~/config", harness: "opencode", scope: "test" } },
    expand,
  );
  const services = [
    {
      home: "test/opencode",
      label: "test.service",
      launcher: "~/bin/opencode",
      stateHome: "~/state",
      port: 49374,
    },
  ] as const;
  const expected = userUnit(home, process.platform === "darwin" ? "launchd" : "systemd", {
    program: expand(services[0].launcher),
    label: services[0].label,
    keepAlive: true,
    args: ["serve", "--service", "--hostname", "127.0.0.1", "--port", "49374"],
  });
  const plan = (files: Workspace) =>
    Effect.runPromise(
      opencodeService.plan!({ services }, { home, homes, expand, files }).pipe(
        Effect.provide(cliServices),
      ),
    );
  try {
    mkdirSync(join(expected.path, ".."), { recursive: true });
    const workspace = new Workspace();
    await plan(workspace);
    expect(Buffer.from(workspace.changes[0]!.after).toString()).toBe(expected.contents);
    writeFileSync(expected.path, "user-owned");
    await expect(plan(new Workspace())).rejects.toThrow("unmanaged file");
    mkdirSync(join(home, "config"));
    writeFileSync(join(home, "config/service.json"), '{"port":49375}');
    await expect(plan(new Workspace())).rejects.toThrow("conflicting native service settings");
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});

test("authenticates to loopback and matches the private native registration before reading a catalog", async () => {
  const stateHome = mkdtempSync(join(tmpdir(), "machines-service-state-"));
  const password = "fixture-placeholder";
  const model = { providerID: "demo", id: "fixture/model" };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get("authorization") !== `Basic ${btoa(`opencode:${password}`)}`)
        return new Response(null, { status: 401 });
      return Response.json(
        new URL(request.url).pathname === "/api/info"
          ? { pid: process.pid, version: "fixture" }
          : { data: [model] },
      );
    },
  });
  const lookup = () =>
    Effect.runPromise(
      openCodeCatalog({ stateHome, port: server.port! }).pipe(Effect.provide(cliServices)),
    );
  try {
    mkdirSync(join(stateHome, "opencode"));
    const path = join(stateHome, "opencode/service.json");
    const register = (pid: number) =>
      writeFileSync(
        path,
        JSON.stringify({ url: server.url.origin, password, pid, version: "fixture" }),
        { mode: 0o600 },
      );
    register(process.pid);
    expect(await lookup()).toEqual([model]);
    register(process.pid + 1);
    await expect(lookup()).rejects.toThrow("identity does not match");
  } finally {
    await server.stop();
    rmSync(stateHome, { force: true, recursive: true });
  }
});
