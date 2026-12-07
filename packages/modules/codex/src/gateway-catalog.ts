import {
  check,
  editToml,
  parseToml,
  type HarnessHome,
  type ModuleContext,
  type TomlOperation,
  type Workspace,
} from "@machines/core";
import { Effect } from "effect";
import { MODULE, refuse, validateCatalogAssignments, type CodexOptions } from "./options.js";
import { FALLBACK_USABLE, latestSessionContextWindow } from "./probe.js";

export const gatewayCatalogHomes = (options: CodexOptions, context: ModuleContext) =>
  Effect.gen(function* () {
    yield* validateCatalogAssignments(options);
    const homes: HarnessHome[] = [];
    for (const id of new Set(options.gatewayCatalogs?.homes)) {
      const home = context.homes.find(
        candidate => candidate.id === id && candidate.harness === "codex",
      );
      if (!home) return yield* refuse(`gateway catalog home ${id} is not a declared Codex home.`);
      if (home.role === "default" || id.startsWith("default/"))
        return yield* refuse(`${id}: gateway catalogs cannot manage default homes.`);
      homes.push(home);
    }
    return homes;
  });

const table = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const projectGatewayCatalog = Effect.fn("codex.gatewayCatalog.plan")(function* (
  home: HarnessHome,
  files: Workspace,
) {
  const file = `${home.path}/config.toml`;
  const text = yield* files.readText(file);
  if (text === null)
    return files.note(
      MODULE,
      home.id,
      "deferred",
      "gateway catalog: config.toml is not provisioned",
    );
  const config = yield* parseToml(text);
  const provider = config.model_provider;
  const providers = table(config.model_providers);
  const active =
    typeof provider === "string" && provider && providers && Object.hasOwn(providers, provider)
      ? table(providers[provider])
      : undefined;
  if (typeof provider !== "string" || !active) {
    return yield* refuse(
      `${home.id}: gateway catalog requires model_provider to name a table in model_providers.`,
    );
  }
  const base = active.base_url;
  const url = typeof base === "string" ? URL.parse(base) : null;
  if (
    typeof base !== "string" ||
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    /[?#]/.test(base)
  ) {
    return yield* refuse(
      `${home.id}: gateway catalog requires the active model provider's base_url to be an absolute HTTP(S) URL without credentials, query or fragment.`,
    );
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
  const edits: TomlOperation[] = [];
  if (active.model_catalog_url !== url.href)
    edits.push({
      op: "set",
      path: ["model_providers", provider, "model_catalog_url"],
      value: url.href,
    });
  for (const key of ["model_catalog_json", "model_context_window"]) {
    if (Object.hasOwn(config, key)) edits.push({ op: "delete", path: [key] });
  }
  if (!edits.length) return files.note(MODULE, home.id, "aligned", "gateway catalog");
  yield* files.propose(
    MODULE,
    file,
    yield* editToml(text, edits),
    `gateway catalog: ${edits.map(edit => edit.path.join(".")).join(", ")}`,
  );
});

export const gatewayCatalogStatus = Effect.fn("codex.gatewayCatalog.status")(function* (
  options: CodexOptions,
  context: ModuleContext,
) {
  const homes = yield* gatewayCatalogHomes(options, context).pipe(Effect.result);
  const action = "machines plan --module codex";
  if (homes._tag === "Failure")
    return [
      check(
        "Codex gateway catalogs",
        "unknown",
        homes.failure.message,
        action,
        "Correct the gateway catalog declarations.",
      ),
    ];
  return yield* Effect.forEach(
    homes.success,
    home =>
      latestSessionContextWindow(home.path).pipe(
        Effect.map(window => {
          const name = `Codex ${home.id} gateway catalog`;
          // A profile without a readable recent session is not a fault; only the observed fallback is.
          if (window === undefined)
            return check(name, "info", "No context window observed in the latest session");
          if (window === FALLBACK_USABLE)
            return check(
              name,
              "attention",
              "Latest session started at the 258,400-token catalog fallback",
              action,
              "Check the provider's catalog endpoint and authentication, then start a new Codex session in this profile.",
            );
          return check(
            name,
            "ok",
            `Latest session started with ${window.toLocaleString("en-US")} usable tokens`,
          );
        }),
      ),
    { concurrency: "unbounded" },
  );
});
