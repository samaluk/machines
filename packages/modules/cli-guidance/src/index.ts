import {
  defineModule,
  htmlBlockMarkers,
  miseBlockMarkers,
  Refusal,
  selectHomes,
  unmatchedSelectors,
  writeBlock,
  type HarnessHome,
} from "@machines/core";
import { Effect, FileSystem, Path, Schema } from "effect";

const MODULE = "cli-guidance";

/**
 * The global instruction file a harness loads. Codex and Pi prefer a nonempty
 * `AGENTS.override.md` over `AGENTS.md`.
 */
const INSTRUCTIONS: Readonly<
  Record<string, { readonly file: string; readonly override?: string }>
> = {
  codex: { file: "AGENTS.md", override: "AGENTS.override.md" },
  pi: { file: "AGENTS.md", override: "AGENTS.override.md" },
  claude: { file: "CLAUDE.md" },
  opencode: { file: "AGENTS.md" },
};

const Block = Schema.Struct({
  /** Block id inside the markers, e.g. `machines-cli-auth`. */
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)),
  /** File whose contents become the block body; may start with `~/`. */
  source: Schema.String,
  /** Home selectors (ids, `*` wildcards); defaults to every supported home. */
  homes: Schema.optionalKey(Schema.Array(Schema.String)),
  /** `mise` (default) takes over blocks written by mise's `dot` edits; `html` uses `<!-- BEGIN id -->`. */
  markers: Schema.optionalKey(Schema.Literals(["mise", "html"])),
});

const instructionFile = Effect.fn("cliGuidance.instructionFile")(function* (home: HarnessHome) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* Path.Path;
  const target = INSTRUCTIONS[home.harness]!;
  if (target.override) {
    const override = paths.join(home.path, target.override);
    const stat = yield* fs.stat(override).pipe(Effect.option);
    if (stat._tag === "Some" && stat.value.type === "File" && stat.value.size > 0n) return override;
  }
  return paths.join(home.path, target.file);
});

/**
 * CLI guidance: keeps a managed instruction block in the global AGENTS.md/CLAUDE.md
 * of each existing harness home. Text outside the block is never changed; missing
 * homes are skipped.
 */
export const cliGuidance = defineModule({
  name: MODULE,
  options: Schema.Struct({ blocks: Schema.NonEmptyArray(Block) }),
  plan: (options, { files, homes, expand }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const block of options.blocks) {
        const unmatched = unmatchedSelectors(homes, block.homes);
        if (unmatched.length)
          return yield* new Refusal({
            message: `${MODULE}: no declared home matches ${unmatched.join(", ")}.`,
          });
        const body = yield* files.readText(expand(block.source));
        if (body === null)
          return yield* new Refusal({
            message: `${MODULE}: the source for ${block.id} does not exist.`,
          });
        const markers =
          block.markers === "html" ? htmlBlockMarkers(block.id) : miseBlockMarkers(block.id);
        for (const home of selectHomes(homes, block.homes, Object.keys(INSTRUCTIONS))) {
          const directory = yield* fs.stat(home.path).pipe(Effect.option);
          if (directory._tag === "None" || directory.value.type !== "Directory") {
            files.note(MODULE, home.id, "skipped", "home does not exist");
            continue;
          }
          const target = yield* instructionFile(home);
          const after = yield* writeBlock(yield* files.readText(target), markers, body);
          yield* files.propose(MODULE, target, after, `${block.id} block`);
        }
      }
    }),
});
