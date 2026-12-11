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
  readonly mcpRemote?: true;
}
export const NATIVE: Readonly<Record<string, Native>> = {
  codex: { file: "config.toml", format: "toml", keys: ["mcp_servers"], existing: true },
  claude: { file: ".claude.json", format: "json", keys: ["mcpServers"], type: "http" },
  pi: { file: "mcp.json", format: "json", keys: ["mcpServers"] },
  opencode: { file: "opencode.json", format: "json", keys: ["mcp", "servers"], type: "remote" },
  fx: { file: ".fx/mcp.json", format: "json", keys: ["mcpServers"], type: "http" },
  cursor: { file: "mcp.json", format: "json", keys: ["mcpServers"], mcpRemote: true },
  grok: { file: "config.toml", format: "toml", keys: ["mcp_servers"] },
  antigravity: { file: "mcp_config.json", format: "json", keys: ["mcpServers"], mcpRemote: true },
};

const Uuid = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);
const Context = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/));
/**
 * Approval modes Executor Connect can preselect when a client first authorizes. Executor
 * preselects Automatic when the URL has no `elicitation_mode`, and its authorization
 * server rejects `elicitation_mode=automatic` as an unconfigured resource, so Automatic
 * is written as the bare connection URL.
 */
export const Elicitation = Schema.Literals(["automatic", "browser"]);
type Elicitation = typeof Elicitation.Type;
const DEFAULT_ELICITATION: Elicitation = "automatic";

export const ExecutorOptions = Schema.Struct({
  /** Credential-free HTTPS origin of the Executor service. */
  origin: Schema.String,
  /**
   * Approval mode the managed URLs preselect on Executor's consent screen. When omitted,
   * new registrations use `automatic`, and existing `browser`, `native` or parameterless
   * URLs keep their exact string, so an upgrade does not invalidate a client sign-in keyed
   * by URL. A URL with an explicit `elicitation_mode=automatic`, which Executor cannot
   * authorize, is always rewritten to the bare URL. Declaring a mode rewrites existing URLs
   * that select another mode; each grant still keeps the mode it was approved with until
   * it is revoked in Executor and the client signs in again.
   */
  elicitation: Schema.optionalKey(Elicitation),
  /** Connection ID per Executor context. */
  connections: Schema.Record(Context, Uuid),
  /**
   * Contexts each account scope may use, e.g. `{ studio: ["studio", "shared"] }`.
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
  mcpRemote: Schema.optionalKey(
    Schema.Struct({
      executable: Schema.NonEmptyString,
      homes: Schema.Array(Schema.String),
      connections: Schema.optionalKey(Schema.Array(Context)),
    }),
  ),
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
    const bridged = options.mcpRemote?.connections ?? [];
    if (
      bridged.some(context => !Object.hasOwn(options.connections, context)) ||
      new Set(bridged).size !== bridged.length
    ) {
      return yield* refuse("mcp-remote names an undeclared or repeated connection.");
    }
    return origin;
  });

const serverName = (context: string) => `executor-${context}`;
export const serverUrl = (
  options: Options,
  context: string,
  mode: string = options.elicitation ?? DEFAULT_ELICITATION,
) =>
  `${options.origin}/mcp?${new URLSearchParams({
    connection: options.connections[context]!,
    ...(mode === "automatic" ? {} : { elicitation_mode: mode }),
  })}`;

const deviceMetadata = JSON.stringify({
  grant_types: [
    "authorization_code",
    "urn:ietf:params:oauth:grant-type:device_code",
    "refresh_token",
  ],
});

const bridgeArgs = (url: string) => [
  url,
  "--resource",
  url,
  "--device-code",
  "--transport",
  "http-only",
  "--static-oauth-client-metadata",
  deviceMetadata,
];

/**
 * Reserved names must point at their own grant; nothing else may reach the endpoint.
 * Returns each existing reserved name's validated URL and approval-mode parameter
 * (null when absent).
 */
const verifyExisting = (
  servers: unknown,
  options: Options,
  origin: URL,
  bridgeState?: string,
  bridgeNames?: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const modes = new Map<
      string,
      { readonly url: string; readonly mode: string | null; readonly stdio: boolean }
    >();
    if (servers === undefined) return modes;
    if (typeof servers !== "object" || servers === null || Array.isArray(servers))
      return yield* refuse("native MCP configuration is not an object.");
    const reserved = new Map(
      Object.keys(options.connections).map(context => [serverName(context), context]),
    );
    for (const [name, server] of Object.entries(servers)) {
      if (typeof server !== "object" || server === null || Array.isArray(server))
        return yield* refuse("a native MCP server is not an object.");
      const entry = server as Record<string, unknown>;
      const stdio =
        bridgeState !== undefined &&
        entry.url === undefined &&
        typeof entry.command === "string" &&
        entry.command.trim() !== "";
      const args = Array.isArray(entry.args) ? entry.args : [];
      const url = stdio ? args[0] : entry.url;
      const parsed = typeof url === "string" ? URL.parse(url) : null;
      const context = reserved.get(name);
      if (context !== undefined) {
        if (
          typeof url !== "string" ||
          !parsed ||
          parsed.origin !== origin.origin ||
          parsed.pathname !== "/mcp"
        ) {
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
        const authKeys = ["headers", "http_headers", "bearer_token_env_var", "env_http_headers"];
        const bridgeRequested = bridgeNames?.has(name);
        if (
          authKeys.some(key => entry[key]) ||
          ((stdio || bridgeRequested) &&
            (entry.serverUrl !== undefined || entry.oauth !== undefined)) ||
          (!stdio &&
            (entry.command ||
              (bridgeRequested && (entry.args !== undefined || entry.env !== undefined))))
        ) {
          return yield* refuse(
            "a reserved Executor name has an alternate authentication override.",
          );
        }
        if (stdio) {
          const expected = bridgeArgs(url);
          const stateKey = "MCP_REMOTE_CONFIG_DIR";
          if (
            entry.type !== undefined ||
            args.length !== expected.length ||
            !args.every((arg, index) => arg === expected[index]) ||
            typeof entry.env !== "object" ||
            entry.env === null ||
            Object.keys(entry.env).length !== 1 ||
            !(stateKey in entry.env) ||
            entry.env[stateKey] !== paths.join(bridgeState, name)
          ) {
            return yield* refuse(
              "a reserved Executor name has an unexpected mcp-remote configuration.",
            );
          }
        }
        modes.set(name, {
          url,
          mode: parsed.searchParams.get("elicitation_mode"),
          stdio,
        });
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
    return modes;
  });

const planHome = Effect.fn("executor.planHome")(function* (
  home: HarnessHome,
  options: Options,
  origin: URL,
  optional: boolean,
  files: Workspace,
  bridgeExecutable?: string,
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
  const wantedNames = contexts.map(serverName);
  const unwanted = Object.keys(options.connections)
    .map(serverName)
    .filter(name => !wantedNames.includes(name));
  /**
   * Retained servers keep their exact URL string (a client may key its sign-in by it)
   * unless a declared mode differs or the URL spells Automatic as an explicit parameter,
   * which Executor cannot authorize; notes cover declared mode changes.
   */
  const project = (
    existing: ReadonlyMap<string, { readonly url: string; readonly mode: string | null }>,
  ) =>
    contexts.map(context => {
      const name = serverName(context);
      const previous = existing.get(name);
      const current = previous ? (previous.mode ?? "automatic") : undefined;
      const canonical = previous?.mode !== "automatic";
      const declared = options.elicitation;
      if (previous && canonical && (declared === undefined || current === declared))
        return [name, previous.url] as const;
      if (declared && current !== undefined && current !== declared)
        files.note(
          MODULE,
          home.id,
          "reauthorize",
          `${name} now preselects ${declared} (was ${current}); its grant keeps the mode it was approved with until you revoke it in Executor under Connections → Connected agents and sign in again`,
        );
      return [
        name,
        serverUrl(options, context, declared ?? current ?? DEFAULT_ELICITATION),
      ] as const;
    });
  let after: string;
  if (native.format === "toml") {
    const document = yield* parseToml(text ?? "");
    const wanted = project(yield* verifyExisting(document[native.keys[0]!], options, origin));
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
    const bridgeState = native.mcpRemote ? paths.join(home.path, "executor-oauth") : undefined;
    const bridgeNames = new Set(
      bridgeExecutable === undefined
        ? []
        : (options.mcpRemote?.connections ?? Object.keys(options.connections)).map(serverName),
    );
    const source = text === null || text.trim() === "" ? "{}\n" : text;
    const document = yield* parseJson(source);
    if (typeof document !== "object" || document === null || Array.isArray(document))
      return yield* refuse(`${file} is not a JSON object.`);
    let servers: unknown = document;
    for (const key of native.keys)
      servers = servers === undefined ? undefined : (servers as Record<string, unknown>)[key];
    const existing = yield* verifyExisting(servers, options, origin, bridgeState, bridgeNames);
    const wanted = project(existing);
    const operations: JsonOperation[] = [
      ...unwanted.map(name => ({ op: "delete", path: [...native.keys, name] }) as const),
      ...wanted.flatMap(([name, url]): JsonOperation[] => {
        const entry = [...native.keys, name];
        if (bridgeExecutable !== undefined && bridgeState !== undefined && bridgeNames.has(name)) {
          if (!existing.get(name)?.stdio) {
            files.note(
              MODULE,
              home.id,
              "reauthorize",
              `${name} uses a separate OAuth grant through mcp-remote`,
            );
          }
          return [
            { op: "delete", path: [...entry, "url"] },
            { op: "delete", path: [...entry, "type"] },
            { op: "set", path: [...entry, "command"], value: bridgeExecutable },
            { op: "set", path: [...entry, "args"], value: bridgeArgs(url) },
            {
              op: "set",
              path: [...entry, "env", "MCP_REMOTE_CONFIG_DIR"],
              value: paths.join(bridgeState, name),
            },
          ];
        }
        return [
          ...(existing.get(name)?.stdio
            ? ["command", "args", "env"].map(
                key => ({ op: "delete", path: [...entry, key] }) as const,
              )
            : []),
          { op: "set", path: [...entry, "url"], value: url },
          ...(native.type
            ? [{ op: "set", path: [...entry, "type"], value: native.type } as const]
            : []),
        ];
      }),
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
  plan: (options, { files, homes, expand }) =>
    Effect.gen(function* () {
      const origin = yield* validate(options);
      const unmatched = [
        ...unmatchedSelectors(homes, options.homes),
        ...unmatchedSelectors(homes, options.optional),
        ...unmatchedSelectors(homes, options.mcpRemote?.homes),
      ];
      if (unmatched.length)
        return yield* refuse(`no declared home matches ${unmatched.join(", ")}.`);
      const selected = selectHomes(homes, options.homes, Object.keys(NATIVE));
      if (!selected.length) return yield* refuse("no harness homes are selected.");
      // An omitted list makes no home optional (an undefined selector list selects all).
      const optional = new Set(selectHomes(homes, options.optional ?? []).map(home => home.id));
      const bridges = selectHomes(homes, options.mcpRemote?.homes ?? []);
      if (bridges.some(home => !NATIVE[home.harness]?.mcpRemote || !selected.includes(home))) {
        return yield* refuse("mcp-remote homes must be selected homes that support the bridge.");
      }
      const bridgeHomes = new Set(bridges.map(home => home.id));
      const executable = options.mcpRemote && expand(options.mcpRemote.executable);
      for (const home of selected) {
        yield* planHome(
          home,
          options,
          origin,
          optional.has(home.id),
          files,
          bridgeHomes.has(home.id) ? executable : undefined,
        );
      }
    }),
});
