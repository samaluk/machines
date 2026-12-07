// A stand-in Codex CLI for probe tests. Its wrapper script names a settings file
// in FAKE_CODEX_SETTINGS, since the probe runs Codex with an isolated environment.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const settings = JSON.parse(readFileSync(process.env.FAKE_CODEX_SETTINGS!, "utf8")) as {
  version: string;
  mode?: "edit-base" | "no-search";
  mutate?: string;
  calls?: string;
};
const args = process.argv.slice(2);
if (settings.calls) appendFileSync(settings.calls, `${args[0]}\n`);
if (args[0] === "--version") {
  console.log(`codex-cli ${settings.version}`);
} else if (args[0] === "debug") {
  console.log(JSON.stringify({ models: [{ slug: "bundled-model", context_window: 272000 }] }));
} else if (args[0] === "exec") {
  const config: Record<string, string> = {};
  let model = "";
  for (let index = 1; index < args.length; index++) {
    if (args[index] === "-c") {
      const [key, ...rest] = args[++index]!.split("=");
      config[key!] = rest.join("=");
    } else if (args[index] === "-m") model = args[++index]!;
  }
  const base = JSON.parse(config["model_providers.probe.base_url"]!) as string;
  const catalog = config.model_catalog_json
    ? (JSON.parse(readFileSync(JSON.parse(config.model_catalog_json), "utf8")) as {
        models: Array<Record<string, any>>;
      })
    : null;
  const descriptor = catalog?.models.find(entry => entry.slug === model);
  const input = [
    {
      type: "message",
      role: "developer",
      content: [
        { type: "input_text", text: descriptor?.base_instructions ?? "Fallback base instructions" },
      ],
    },
    { type: "message", role: "developer", content: [{ type: "input_text", text: "permissions" }] },
    {
      id: "item-1",
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: args.at(-1) }],
    },
  ];
  let tools: object[] = [
    { type: "function", name: "exec_command" },
    { type: "namespace", name: "multi_agent_v1" },
  ];
  if (descriptor?.supports_search_tool && settings.mode !== "no-search") {
    input[1]!.content.push({
      type: "input_text",
      text: "<tools>\nDeferred tool namespaces:\n- multi_agent_v1: agents\n</tools>",
    });
    tools = [{ type: "function", name: "exec_command" }, { type: "tool_search" }];
  }
  if (descriptor && settings.mode === "edit-base") input[0]!.content[0]!.text = "edited";
  const response = await fetch(`${base}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, instructions: "", input, tools }),
  });
  if (!response.ok) process.exit(3);
  const window = descriptor
    ? Math.floor((descriptor.context_window * descriptor.effective_context_window_percent) / 100)
    : Math.floor((Math.min(272000, Number(config.model_context_window)) * 95) / 100);
  const sessions = join(process.env.CODEX_HOME!, "sessions", "2026", "11");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(sessions, "rollout.jsonl"),
    `${JSON.stringify({ payload: { type: "session_meta" } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: window } } })}\n`,
  );
  if (descriptor && settings.mutate && existsSync(settings.mutate)) {
    const capabilities = JSON.parse(readFileSync(settings.mutate, "utf8"));
    capabilities.models[0].max_context_window += 1;
    writeFileSync(settings.mutate, JSON.stringify(capabilities));
  }
} else {
  process.exit(2);
}
