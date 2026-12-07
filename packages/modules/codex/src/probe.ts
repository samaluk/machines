/**
 * Verify a Codex model descriptor against a credential-free local endpoint.
 *
 * Two fresh, isolated Codex sessions (no user config, credentials or history) send
 * one request each to a local Responses endpoint: first on fallback metadata, then
 * with the candidate catalog. The candidate must keep instructions and input
 * identical except for deferring tool namespaces behind `tool_search`, and must
 * report the declared usable window.
 */
import { capture } from "@machines/core";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { Effect, FileSystem, Path } from "effect";
import { ChildProcess } from "effect/process";
import { refuse } from "./options.js";

export const FALLBACK_WINDOW = 272000;
export const USABLE_PERCENT = 95;
export const FALLBACK_USABLE = Math.floor((FALLBACK_WINDOW * USABLE_PERCENT) / 100);
const REQUEST_FIELDS = ["instructions", "input", "tools"] as const;
export const DEFERRED_NOTE = "<tools>\nDeferred tool namespaces:\n";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Item = { [key: string]: Json };
export interface Snapshot {
  instructions?: Json;
  input: Item[];
  tools?: Item[];
}

/** Python `json.dumps` default separators, so generated catalogs match the replaced generator. */
export const pythonJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(pythonJson).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}: ${pythonJson(item)}`)
      .join(", ")}}`;
  }
  return JSON.stringify(value);
};

const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const without = (item: Item, key: string) =>
  Object.fromEntries(Object.entries(item).filter(([name]) => name !== key));

/**
 * Allow only what `supports_search_tool` is meant to change: namespaced tools are
 * listed by name in one developer note and loaded through `tool_search`.
 */
export const searchEquivalent = (fallback: Snapshot, candidate: Snapshot): boolean => {
  if (!equal(fallback.instructions, candidate.instructions)) return false;
  const before = fallback.input,
    after = candidate.input;
  if (before.length !== after.length) return false;
  const notes: string[] = [];
  for (const [index, old] of before.entries()) {
    const next = after[index]!;
    if (equal(old, next)) continue;
    const oldParts = (old.content ?? []) as Item[],
      newParts = (next.content ?? []) as Item[];
    const extra = newParts.slice(oldParts.length);
    const text = extra[0]?.text;
    if (
      !equal(without(old, "content"), without(next, "content")) ||
      !equal(newParts.slice(0, oldParts.length), oldParts) ||
      extra.length !== 1 ||
      typeof text !== "string" ||
      !text.startsWith(DEFERRED_NOTE)
    )
      return false;
    notes.push(text);
  }
  if (notes.length !== 1) return false;
  const deferred = new Set(
    notes[0]!
      .split("\n")
      .filter(line => line.startsWith("- "))
      .map(line => line.slice(2).split(":", 1)[0]!),
  );
  const kept = (fallback.tools ?? []).filter(tool => !deferred.has(tool.name as string));
  const isSearch = (tool: Item) => tool.type === "tool_search" || tool.name === "tool_search";
  const searched = (candidate.tools ?? []).filter(isSearch);
  const others = (candidate.tools ?? []).filter(tool => !isSearch(tool));
  return deferred.size > 0 && searched.length === 1 && equal(others, kept);
};

interface Probe {
  readonly model: string;
  readonly requests: Snapshot[];
  readonly port: number;
  readonly stop: () => void;
}

const startServer = (model: string): Probe => {
  const requests: Snapshot[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async request => {
      const length = Number(request.headers.get("content-length") ?? "0");
      if (
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/v1/responses" ||
        !(length > 0 && length <= 1024 * 1024)
      ) {
        return new Response(null, { status: 400 });
      }
      const body = (await request.json().catch(() => null)) as Record<string, Json> | null;
      if (!body || body.model !== model || "previous_response_id" in body)
        return new Response(null, { status: 400 });
      const snapshot = Object.fromEntries(
        REQUEST_FIELDS.filter(field => field in body).map(field => [field, body[field]]),
      ) as unknown as Snapshot;
      for (const item of snapshot.input ?? []) delete item.id;
      requests.push(snapshot);
      const usage = {
        input_tokens: 123,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 2,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 125,
      };
      const response = { id: "resp_synthetic", status: "completed", output: [], usage };
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  return { model, requests, port: server.port!, stop: () => server.stop(true) };
};

const runCodex = Effect.fn("codex.probe.run")(function* (
  binary: string,
  args: ReadonlyArray<string>,
  home: string,
  cwd: string,
) {
  const env: Record<string, string> = {
    HOME: home,
    CODEX_HOME: `${home}/codex`,
    XDG_CONFIG_HOME: `${home}/config`,
    XDG_DATA_HOME: `${home}/data`,
    XDG_CACHE_HOME: `${home}/cache`,
    XDG_STATE_HOME: `${home}/state`,
  };
  for (const key of ["PATH", "USER"])
    if (process.env[key] !== undefined) env[key] = process.env[key]!;
  const result = yield* capture(
    ChildProcess.make(binary, [...args], {
      cwd,
      env,
      extendEnv: false,
      stdin: "ignore",
      stderr: "ignore",
      forceKillAfter: "2 seconds",
    }),
    { limit: 32 * 1024 * 1024, timeout: "30 seconds" },
  ).pipe(
    Effect.mapError(() => refuse("the isolated Codex command failed; no catalog was published.")),
  );
  if (result.code !== 0)
    return yield* refuse("the isolated Codex command failed; no catalog was published.");
  return result.stdout;
});

const tokenCountInfo = (line: string) => {
  const event = JSON.parse(line) as {
    type?: string;
    payload?: { type?: string; info?: { model_context_window?: unknown } };
  } | null;
  return event?.type === "event_msg" && event.payload?.type === "token_count"
    ? event.payload.info
    : undefined;
};

const ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-.+\.jsonl$/;
// Cheap prefilter only; key order varies across Codex versions (0.171 adds "ordinal").
const TOKEN_COUNT_MARKER = '"token_count"';

/** Observe the startup context of the newest active rollout, not a later turn or resume. */
export const latestSessionContextWindow = Effect.fn("codex.probe.latestSessionContextWindow")(
  function* (home: string) {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const sessions = paths.join(home, "sessions");
    const entries = yield* fs.readDirectory(sessions, { recursive: true });
    const latest = entries
      .filter(entry => ROLLOUT_NAME.test(paths.basename(entry)))
      .sort((left, right) => paths.basename(left).localeCompare(paths.basename(right)))
      .at(-1);
    if (!latest) return undefined;
    const file = paths.join(sessions, latest);
    if ((yield* fs.lstat(file)).type !== "File") return undefined;
    return yield* Effect.tryPromise(async signal => {
      const input = createReadStream(file, { signal });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.includes(TOKEN_COUNT_MARKER)) continue;
          let window: unknown;
          try {
            window = tokenCountInfo(line)?.model_context_window;
          } catch {
            continue;
          }
          if (typeof window === "number" && Number.isSafeInteger(window) && window > 0)
            return window;
        }
      } finally {
        lines.close();
        input.destroy();
      }
    });
  },
  Effect.timeout("5 seconds"),
  Effect.orElseSucceed(() => undefined),
);

const verifySession = Effect.fn("codex.probe.session")(function* (
  binary: string,
  root: string,
  probe: Probe,
  route: string,
  context: number,
  effort: string,
  expected: number,
  extra: ReadonlyArray<string> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  yield* fs
    .makeDirectory(paths.join(root, "codex"), { recursive: true })
    .pipe(Effect.mapError(() => refuse("could not prepare the probe home.")));
  const before = probe.requests.length;
  yield* runCodex(
    binary,
    [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-m",
      route,
      "-c",
      `model_context_window=${context}`,
      "-c",
      `model_reasoning_effort=${JSON.stringify(effort)}`,
      "-c",
      'web_search="disabled"',
      "-c",
      'model_provider="probe"',
      "-c",
      'model_providers.probe.name="probe"',
      "-c",
      `model_providers.probe.base_url="http://127.0.0.1:${probe.port}/v1"`,
      ...extra,
      "Reply exactly OK. Do not use tools.",
    ],
    root,
    paths.join(paths.dirname(root), "workspace"),
  );
  if (probe.requests.length !== before + 1)
    return yield* refuse("expected one request from the isolated Codex session.");
  const sessions = paths.join(root, "codex", "sessions");
  const entries = yield* fs
    .readDirectory(sessions, { recursive: true })
    .pipe(Effect.orElseSucceed(() => [] as string[]));
  const observed = new Set<unknown>();
  for (const entry of entries.filter(name => name.endsWith(".jsonl"))) {
    const text = yield* fs
      .readFileString(paths.join(sessions, entry))
      .pipe(Effect.mapError(() => refuse("could not read the probe session.")));
    for (const line of text.split("\n").filter(Boolean)) {
      const info = tokenCountInfo(line);
      if (info) observed.add(info.model_context_window);
    }
  }
  if (observed.size !== 1 || !observed.has(expected))
    return yield* refuse("unexpected usable context window in the isolated Codex session.");
  return probe.requests.at(-1)!;
});

export interface ProbeInputs {
  readonly binary: string;
  readonly route: string;
  readonly context: number;
  readonly maximum: number;
  readonly version: string;
  readonly effort: string;
}

/** Generate the catalog (bundled descriptors plus the verified route) or fail without publishing. */
export const verifiedCatalog = Effect.fn("codex.probe.verify")(function* (inputs: ProbeInputs) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "machines-codex-probe-" })
        .pipe(Effect.mapError(() => refuse("could not create the probe directory.")));
      const workspace = paths.join(root, "workspace");
      yield* fs
        .makeDirectory(workspace)
        .pipe(Effect.mapError(() => refuse("could not create the probe directory.")));
      const version = (yield* runCodex(inputs.binary, ["--version"], root, workspace)).trim();
      if (version !== `codex-cli ${inputs.version}`) {
        return yield* refuse(
          `descriptor generation requires verified Codex CLI ${inputs.version}; review the probe after upgrades.`,
        );
      }
      const bundled = JSON.parse(
        yield* runCodex(inputs.binary, ["debug", "models", "--bundled"], root, workspace),
      ) as { models: Array<{ slug: string }> };
      if (bundled.models.some(model => model.slug === inputs.route))
        return yield* refuse("the route already has a bundled descriptor; do not override it.");
      const probe = yield* Effect.acquireRelease(
        Effect.sync(() => startServer(inputs.route)),
        server => Effect.sync(server.stop),
      );
      const fallbackUsable = Math.floor(
        (Math.min(FALLBACK_WINDOW, inputs.context) * USABLE_PERCENT) / 100,
      );
      const home = paths.join(root, "home");
      const fallback = yield* verifySession(
        inputs.binary,
        home,
        probe,
        inputs.route,
        inputs.context,
        inputs.effort,
        fallbackUsable,
      );
      yield* fs
        .remove(home, { recursive: true })
        .pipe(Effect.mapError(() => refuse("could not reset the probe home.")));
      const first = fallback.input[0] ?? {};
      const parts = (first.content ?? []) as Item[];
      if (
        first.role !== "developer" ||
        parts.length !== 1 ||
        typeof parts[0]!.text !== "string" ||
        !parts[0]!.text
      ) {
        return yield* refuse("Codex fallback base instructions were not in the expected location.");
      }
      const descriptor = {
        slug: inputs.route,
        display_name: inputs.route,
        base_instructions: parts[0]!.text,
        shell_type: "unified_exec",
        supported_reasoning_levels: [],
        visibility: "none",
        supports_search_tool: true,
        supported_in_api: true,
        priority: 99,
        default_reasoning_summary: "auto",
        supports_reasoning_summary_parameter: true,
        support_verbosity: false,
        web_search_tool_type: "text",
        experimental_supported_tools: [],
        truncation_policy: { mode: "bytes", limit: 10000 },
        context_window: inputs.context,
        max_context_window: inputs.maximum,
        effective_context_window_percent: USABLE_PERCENT,
      };
      const raw = `${pythonJson({ models: [...bundled.models, descriptor] })}\n`;
      const catalog = paths.join(root, "catalog.json");
      yield* fs
        .writeFileString(catalog, raw)
        .pipe(Effect.mapError(() => refuse("could not write the candidate catalog.")));
      const usable = Math.floor((inputs.context * USABLE_PERCENT) / 100);
      const candidate = yield* verifySession(
        inputs.binary,
        home,
        probe,
        inputs.route,
        inputs.context,
        inputs.effort,
        usable,
        ["-c", `model_catalog_json=${JSON.stringify(catalog)}`],
      );
      if (!searchEquivalent(fallback, candidate)) {
        return yield* refuse(
          "the candidate changed synthetic request instructions, input or tools beyond deferring tool namespaces behind tool_search.",
        );
      }
      return { raw, fallbackUsable, usable };
    }),
  );
});
