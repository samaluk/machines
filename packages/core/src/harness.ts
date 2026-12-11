import { Effect, Schema } from "effect";
import { Refusal } from "./errors.js";

/**
 * A harness home: one configuration directory of one agent harness (Codex,
 * Claude Code, Pi, OpenCode, ...), bound to one account scope. Homes are declared
 * once in the user's config and selected by modules; Machines never creates them.
 */
export const HarnessHomeDeclaration = Schema.Struct({
  /** Harness name, e.g. `codex`, `claude`, `pi`, `opencode`, `fx`, `antigravity`. */
  harness: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  /** The home directory; may start with `~/`. */
  path: Schema.String,
  /** Account scope whose declarations apply here. */
  scope: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
  /**
   * `profile` (default): a dedicated per-account home. `default`: the harness's
   * vendor-default home (e.g. `~/.codex`) that mirrors a selected account.
   */
  role: Schema.optionalKey(Schema.Literals(["profile", "default"])),
});
export type HarnessHomeDeclaration = typeof HarnessHomeDeclaration.Type;

export interface HarnessHome {
  readonly id: string;
  readonly harness: string;
  readonly path: string;
  readonly scope: string;
  readonly role: "profile" | "default";
}

type ProjectSkillLayout = { readonly provider: "agents" | "claude"; readonly relativeRoot: string };
type SkillDiscovery = {
  readonly project?: ProjectSkillLayout;
  readonly linkAuthoritySettings?: string;
} & (
  | { readonly shared: "user"; readonly user: string; readonly home?: string }
  | { readonly shared: "home"; readonly home: string }
);

const agentSkills = { provider: "agents", relativeRoot: ".agents/skills" } as const;
const sharedAgentSkills = { shared: "user", user: ".agents/skills", project: agentSkills } as const;
const discovery = new Map<string, SkillDiscovery>([
  ["codex", { ...sharedAgentSkills, home: "skills" }],
  [
    "claude",
    {
      home: "skills",
      shared: "home",
      project: { provider: "claude", relativeRoot: ".claude/skills" },
    },
  ],
  ["opencode", sharedAgentSkills],
  ["pi", sharedAgentSkills],
  [
    "fx",
    {
      home: ".fx/skills",
      shared: "home",
      project: agentSkills,
      linkAuthoritySettings: ".fx/settings.json",
    },
  ],
  ["cursor", sharedAgentSkills],
  ["grok", { shared: "home", home: "skills" }],
  ["antigravity", { ...sharedAgentSkills, user: ".gemini/config/skills" }],
]);

export const skillDiscovery = (harness: string) => discovery.get(harness);

/** Resolve deployable skill roots and identify configured homes without a layout. */
export const skillLayout = (home: string, homes: readonly HarnessHome[]) => {
  const shared = new Set<string>();
  const project = new Map<string, ProjectSkillLayout>();
  const linkAuthoritySettings = new Set<string>();
  const unsupported: string[] = [];
  for (const target of homes) {
    const layout = skillDiscovery(target.harness);
    if (!layout) {
      unsupported.push(target.id);
      continue;
    }
    shared.add(
      layout.shared === "user" ? `${home}/${layout.user}` : `${target.path}/${layout.home}`,
    );
    if (layout.project) project.set(layout.project.relativeRoot, layout.project);
    if (layout.linkAuthoritySettings)
      linkAuthoritySettings.add(`${target.path}/${layout.linkAuthoritySettings}`);
  }
  return {
    shared: [...shared].sort(),
    project: [...project.values()],
    linkAuthoritySettings: [...linkAuthoritySettings].sort(),
    unsupported: unsupported.sort(),
  };
};

export const resolveHomes = (
  declarations: Readonly<Record<string, HarnessHomeDeclaration>> | undefined,
  expand: (path: string) => string,
): ReadonlyArray<HarnessHome> =>
  Object.entries(declarations ?? {}).map(([id, home]) => ({
    id,
    harness: home.harness,
    path: expand(home.path).replace(/\/+$/, ""),
    scope: home.scope,
    role: home.role ?? "profile",
  }));

/** `*` matches any run of characters in a home id, e.g. `*\/codex` or `studio/*`. */
const pattern = (selector: string) =>
  new RegExp(
    `^${selector
      .split("*")
      .map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );

/**
 * Homes matching any selector (all homes without selectors), optionally limited to
 * some harnesses, in declaration order.
 */
export const selectHomes = (
  homes: ReadonlyArray<HarnessHome>,
  selectors: ReadonlyArray<string> | undefined,
  harnesses?: ReadonlyArray<string>,
): ReadonlyArray<HarnessHome> => {
  const patterns = selectors?.map(pattern);
  return homes.filter(
    home =>
      (!harnesses || harnesses.includes(home.harness)) &&
      (!patterns || patterns.some(regex => regex.test(home.id))),
  );
};

/** Selectors that match no declared home, so a typo is reported instead of ignored. */
export const unmatchedSelectors = (
  homes: ReadonlyArray<HarnessHome>,
  selectors: ReadonlyArray<string> | undefined,
) => (selectors ?? []).filter(selector => !homes.some(home => pattern(selector).test(home.id)));

/** Resolve an exact profile home without letting a tool fall back to its default home. */
export const findScopedHome = (homes: ReadonlyArray<HarnessHome>, id: string, harness: string) => {
  const home = homes.find(entry => entry.id === id);
  return home?.harness === harness && home.role === "profile"
    ? Effect.succeed(home)
    : Effect.fail(
        new Refusal({ message: `${id} must be declared as a scoped ${harness} profile.` }),
      );
};
