// Preloaded by `bun test` (bunfig.toml). Tests build their own Git repositories,
// but a Git hook, `git rebase --exec` or an editor can export GIT_DIR and related
// variables that redirect every fixture command to the invoking repository. Start
// each test process without the variables Git itself treats as repository-local.
import { execFileSync } from "node:child_process";

// Git's own list (`git rev-parse --local-env-vars`) as of 2.5x, used if Git cannot report it.
const KNOWN = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
];

const reported = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--local-env-vars"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
})();

for (const name of new Set([...KNOWN, ...reported])) delete process.env[name];
// GIT_CONFIG_COUNT pairs with numbered GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n entries.
for (const name of Object.keys(process.env))
  if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(name)) delete process.env[name];
