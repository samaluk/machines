import {
  defineModule,
  editJson,
  editToml,
  parseJson,
  parseToml,
  Refusal,
  selectHomes,
  unmatchedSelectors,
  type HarnessHome,
  type JsonOperation,
  type TomlOperation,
  type Workspace,
} from "@machines/core";
import { Effect, FileSystem, Path, Schema } from "effect";

const MODULE = "executor";

/** Where each harness keeps its MCP servers, relative to its home. */
interface Native {
  readonly file: string;
  readonly format: "toml" | "json";
  readonly keys: ReadonlyArray<string>;
  /** Transport `type` written beside the URL; URL-only harnesses infer it. */
  readonly type?: string;
  /** The configuration file must already exist (otherwise it is created). */
  readonly existing?: boolean;
}
export const NATIVE: Readonly<Record<string, Native>> = {
  codex: { file: "config.toml", format: "toml", keys: ["mcp_servers"], existing: true },
  claude: { file: ".claude.json", format: "json", keys: ["mcpServers"], type: "http" },
  pi: { file: "mcp.json", format: "json", keys: ["mcpServers"] },
  opencode: { file: "opencode.json", format: "json", keys: ["mcp", "servers"], type: "remote" },
  fx: { file: ".fx/mcp.json", format: "json", keys: ["mcpServers"], type: "http" },
  antigravity: { file: "mcp_config.json", format: "json", keys: ["mcpServers"] },
};

const Uuid = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);
const Context = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/));
/** Approval modes Executor Connect can preselect when a client first authorizes. */
export const Elicitation = Schema.Literals(["automatic", "browser"]);
type Elicitation = typeof Elicitation.Type;
const DEFAULT_ELICITATION: Elicitation = "automatic";

export const ExecutorOptions = Schema.Struct({
  /** Credential-free HTTPS origin of the Executor service. */
  origin: Schema.String,
  /**
   * Approval mode written into every managed URL (default `automatic`). Executor saves
   * the chosen mode in each client's grant, so existing grants keep their mode until
   * that client reconnects.
   */
  elicitation: Schema.optionalKey(Elicitation),
  /** Connection id per Executor context, e.g. `{ personal: "<uuid>", work: "<uuid>" }`. */
  connections: Schema.Record(Context, Uuid),
  /**
   * Contexts each account scope may use, e.g. `{ personal: ["personal", "work"], work: ["work"] }`.
   * Reserved servers for other contexts are removed from that scope's homes.
   */
  access: Schema.Record(Context, Schema.Array(Context)),
  /** Home selectors; defaults to every home of a supported harness. */
  homes: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Selected homes that are skipped while they are not set up (no home directory, or
   * no configuration file for a harness that must already have one); others must exist.
   */
  optional: Schema.optionalKey(Schema.Array(Schema.String)),
});
type Options = typeof ExecutorOptions.Type;

const refuse = (message: string) => new Refusal({ message: `${MODULE}: ${message}` });

const validate = (options: Options) =>
  Effect.gen(function* () {
    const origin = URL.parse(options.origin);
    if (
      !origin ||
      origin.protocol !== "https:" ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      (origin.pathname !== "/" && origin.pathname !== "") ||
      options.origin.endsWith("/")
    ) {
      return yield* refuse("origin must be a credential-free HTTPS origin.");
    }
    const ids = Object.values(options.connections);
    if (!ids.length || new Set(ids).size !== ids.length)
      return yield* refuse("connections must have distinct ids.");
    for (const [scope, contexts] of Object.entries(options.access)) {
      if (
        contexts.some(context => !Object.hasOwn(options.connections, context)) ||
        new Set(contexts).size !== contexts.length
      ) {
        return yield* refuse(`access for ${scope} names an undeclared or repeated connection.`);
      }
    }
    return origin;
  });

const serverName = (context: string) => `executor-${context}`;
export const serverUrl = (options: Options, context: string) =>
  `${options.origin}/mcp?${new URLSearchParams({
    connection: options.connections[context]!,
    elicitation_mode: options.elicitation ?? DEFAULT_ELICITATION,
  })}`;

/**
 * Reserved names must point at their own grant; nothing else may reach the endpoint.
 * Returns the reserved names whose current URL selects a different approval mode.
 */
const verifyExisting = (servers: unknown, options: Options, origin: URL) =>
  Effect.gen(function* () {
    const changed: Array<{ name: string; from: string }> = [];
    if (servers === undefined) return changed;
    if (typeof servers !== "object" || servers === null || Array.isArray(servers))
      return yield* refuse("native MCP configuration is not an object.");
    const reserved = new Map(
      Object.keys(options.connections).map(context => [serverName(context), context]),
    );
    for (const [name, server] of Object.entries(servers)) {
      if (typeof server !== "object" || server === null || Array.isArray(server))
        return yield* refuse("a native MCP server is not an object.");
      const entry = server as Record<string, unknown>;
      const parsed = typeof entry.url === "string" ? URL.parse(entry.url) : null;
      const context = reserved.get(name);
      if (context !== undefined) {
        if (!parsed || parsed.origin !== origin.origin || parsed.pathname !== "/mcp") {
          return yield* refuse(
            "a reserved Executor name has an unexpected endpoint; review manually.",
          );
        }
        const keys = [...parsed.searchParams.keys()];
        if (
          parsed.username ||
          parsed.password ||
          parsed.hash ||
          parsed.searchParams.getAll("connection").join() !== options.connections[context] ||
          keys.some(key => key !== "connection" && key !== "elicitation_mode")
        ) {
          return yield* refuse(
            "a reserved Executor name has an unexpected grant; review manually.",
          );
        }
        if (
          ["command", "headers", "http_headers", "bearer_token_env_var", "env_http_headers"].some(
            key => entry[key],
          )
        ) {
          return yield* refuse(
            "a reserved Executor name has an alternate authentication override.",
          );
        }
        const mode = parsed.searchParams.get("elicitation_mode") ?? "unset";
        if (mode !== (options.elicitation ?? DEFAULT_ELICITATION))
          changed.push({ name, from: mode });
      } else if (
        parsed &&
        parsed.host === origin.host &&
        parsed.pathname.replace(/\/+$/, "") === "/mcp"
      ) {
        return yield* refuse(
          "an unmanaged Executor endpoint could bypass profile isolation; review manually.",
        );
      }
    }
    return changed;
  });

const planHome = Effect.fn("executor.planHome")(function* (
  home: HarnessHome,
  options: Options,
  origin: URL,
  optional: boolean,
  files: Workspace,
) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const native = NATIVE[home.harness]!;
  const contexts = options.access[home.scope];
  if (!contexts)
    return yield* refuse(`no access is declared for the ${home.scope} scope (${home.id}).`);
  const file = paths.join(home.path, native.file);
  const parent = yield* fs.stat(paths.dirname(file)).pipe(Effect.option);
  if (parent._tag === "None" || parent.value.type !== "Directory") {
    if (optional) return files.note(MODULE, home.id, "skipped", "home does not exist");
    return yield* refuse(`the ${home.id} home is missing; set it up first.`);
  }
  const text = yield* files.readText(file);
  if (text === null && native.existing) {
    if (optional)
      return files.note(MODULE, home.id, "skipped", "configuration file does not exist");
    return yield* refuse(`the ${home.id} configuration file is missing.`);
  }
  const mode = options.elicitation ?? DEFAULT_ELICITATION;
  const reauthorize = (changed: ReadonlyArray<{ name: string; from: string }>) => {
    for (const { name, from } of changed)
      files.note(
        MODULE,
        home.id,
        "reauthorize",
        `${name} elicitation ${from} → ${mode}; its saved grant keeps the old mode until the client reconnects through Executor Connect`,
      );
  };
  const wanted = contexts.map(
    context => [serverName(context), serverUrl(options, context)] as const,
  );
  const unwanted = Object.keys(options.connections)
    .map(serverName)
    .filter(name => !wanted.some(([wantedName]) => wantedName === name));
  let after: string;
  if (native.format === "toml") {
    const document = yield* parseToml(text ?? "");
    reauthorize(yield* verifyExisting(document[native.keys[0]!], options, origin));
    const operations: TomlOperation[] = [
      ...unwanted.map(name => ({ op: "delete", path: [...native.keys, name] }) as const),
      // Sorted like the setup this replaces, so new tables keep a stable order.
      ...[...wanted]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(
          ([name, url]) =>
            ({ op: "set", path: [...native.keys, name, "url"], value: url }) as const,
        ),
    ];
    after = yield* editToml(text ?? "", operations);
  } else {
    const source = text === null || text.trim() === "" ? "{}\n" : text;
    const document = yield* parseJson(source);
    if (typeof document !== "object" || document === null || Array.isArray(document))
      return yield* refuse(`${file} is not a JSON object.`);
    let servers: unknown = document;
    for (const key of native.keys)
      servers = servers === undefined ? undefined : (servers as Record<string, unknown>)[key];
    reauthorize(yield* verifyExisting(servers, options, origin));
    const operations: JsonOperation[] = [
      ...unwanted.map(name => ({ op: "delete", path: [...native.keys, name] }) as const),
      ...wanted.flatMap(([name, url]) => [
        { op: "set", path: [...native.keys, name, "url"], value: url } as const,
        ...(native.type
          ? [{ op: "set", path: [...native.keys, name, "type"], value: native.type } as const]
          : []),
      ]),
    ];
    after = yield* editJson(source, operations);
    // A missing or blank file whose projection adds nothing stays as it is.
    if (after === source && source !== text) return;
  }
  yield* files.propose(MODULE, file, after, `MCP servers ${contexts.map(serverName).join(", ")}`);
});

/**
 * Executor: projects one scoped Executor MCP server per allowed context into each
 * harness home's native MCP configuration, and removes reserved servers that the
 * home's account scope may not use. Other servers and settings are untouched.
 */
export const executor = defineModule({
  name: MODULE,
  options: ExecutorOptions,
  plan: (options, { files, homes }) =>
    Effect.gen(function* () {
      const origin = yield* validate(options);
      const unmatched = [
        ...unmatchedSelectors(homes, options.homes),
        ...unmatchedSelectors(homes, options.optional),
      ];
      if (unmatched.length)
        return yield* refuse(`no declared home matches ${unmatched.join(", ")}.`);
      const selected = selectHomes(homes, options.homes, Object.keys(NATIVE));
      if (!selected.length) return yield* refuse("no harness homes are selected.");
      const optional = new Set(selectHomes(homes, options.optional).map(home => home.id));
      for (const home of selected)
        yield* planHome(home, options, origin, optional.has(home.id), files);
    }),
});
