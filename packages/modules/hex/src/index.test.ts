import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cliServices } from "@machines/core";
import { Effect } from "effect";
import { hex } from "./index.js";

test.skipIf(process.platform !== "darwin")(
  "applies only the model in Hex's Global-mode object through settings stdin",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "machines-hex-"));
    const stateHome = join(home, "state");
    const config = join(home, "hex-mode.json");
    const model = "cpa-home/home/luna";
    const key = "dictation_processing.default_mode";
    const initial = {
      name: "Global",
      replacements: [{ before: "x", after: "y" }],
      post_processing: {
        model: "old/provider",
        enabled: false,
        prompt: "Leave this alone",
        variant: "high",
      },
    };
    const executable = join(home, "hex");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        return Response.json(
          new URL(request.url).pathname === "/api/info"
            ? { pid: process.pid, version: "fixture" }
            : { data: [{ providerID: "cpa-home", id: "home/luna" }] },
        );
      },
    });
    const options = {
      executable,
      label: "demo.hex",
      service: { port: server.port!, stateHome },
      model,
    };
    const context = { home, homes: [], expand: (path: string) => path };
    try {
      mkdirSync(join(stateHome, "opencode"), { recursive: true });
      writeFileSync(
        join(stateHome, "opencode/service.json"),
        JSON.stringify({
          url: server.url.origin,
          password: "fixture-placeholder",
          pid: process.pid,
          version: "fixture",
        }),
        { mode: 0o600 },
      );
      writeFileSync(config, JSON.stringify(initial));
      writeFileSync(
        executable,
        `#!${process.execPath}
const file = Bun.file(${JSON.stringify(config)});
if (process.argv[3] === "get") console.log(JSON.stringify({
  status: "settings", settings: [{ key: ${JSON.stringify(key)}, writable: true, value: await file.json() }],
}));
else if (process.argv[3] === "apply" && process.argv[4] === "-") {
  const data = JSON.parse(await Bun.stdin.text());
  await Bun.write(file, JSON.stringify(data[${JSON.stringify(key)}]));
} else process.exit(1);
`,
        { mode: 0o700 },
      );
      await Effect.runPromise(
        hex.operations!["model-apply"]!.run(options, context).pipe(Effect.provide(cliServices)),
      );
      expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
        ...initial,
        post_processing: { ...initial.post_processing, model },
      });
    } finally {
      await server.stop();
      rmSync(home, { force: true, recursive: true });
    }
  },
);
