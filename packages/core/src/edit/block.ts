/**
 * Managed text blocks: a body between one begin and one end marker line. Only the
 * lines between the markers are owned; text outside them stays byte-identical.
 */
import { Effect } from "effect";
import { ConfigEditError, fail, lineEnding } from "./shared.js";

export interface BlockMarkers {
  /** Full begin line written for a new block. */
  readonly begin: string;
  /** Full end line. */
  readonly end: string;
  /** Prefix that identifies an existing begin line; defaults to `begin`. */
  readonly beginPrefix?: string;
}

/** mise's native `dot` block markers, so an existing mise-managed block is taken over in place. */
export const miseBlockMarkers = (id: string): BlockMarkers => ({
  begin: `# >>> mise:${id} >>> managed by mise — do not edit between markers`,
  beginPrefix: `# >>> mise:${id} >>>`,
  end: `# <<< mise:${id} <<<`,
});

/** HTML comment markers for Markdown files that render comments invisibly. */
export const htmlBlockMarkers = (id: string): BlockMarkers => ({
  begin: `<!-- BEGIN ${id} -->`,
  end: `<!-- END ${id} -->`,
});

const lines = (text: string) => {
  const result: Array<{ start: number; end: number; content: string }> = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline + 1;
    result.push({ start, end, content: text.slice(start, end).replace(/\r?\n$/, "") });
    start = end;
  }
  return result;
};

/** The current body between markers, or null without a block. */
export const readBlock = (
  text: string,
  markers: BlockMarkers,
): Effect.Effect<string | null, ConfigEditError> =>
  Effect.try({
    try: () => {
      const found = locate(text, markers);
      return found ? text.slice(found.bodyStart, found.bodyEnd) : null;
    },
    catch: error => error as ConfigEditError,
  });

function locate(text: string, markers: BlockMarkers) {
  const all = lines(text);
  const prefix = markers.beginPrefix ?? markers.begin;
  const begins = all.filter(line => line.content.startsWith(prefix));
  const ends = all.filter(line => line.content === markers.end);
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1 || ends[0]!.start < begins[0]!.end) {
    return fail("The managed block markers are incomplete or repeated; edit this file manually.");
  }
  return { begin: begins[0]!, end: ends[0]!, bodyStart: begins[0]!.end, bodyEnd: ends[0]!.start };
}

/**
 * Replace the block body (and normalize its begin line), or append a new block at
 * the end of the file. `text` null means the file does not exist yet.
 */
export const writeBlock = (
  text: string | null,
  markers: BlockMarkers,
  body: string,
): Effect.Effect<string, ConfigEditError> =>
  Effect.try({
    try: () => {
      const source = text ?? "";
      const eol = lineEnding(source);
      const normalized =
        body.length === 0
          ? ""
          : body.replace(/\r?\n/g, eol).replace(new RegExp(`${eol}?$`), "") + eol;
      const found = locate(source, markers);
      if (found) {
        const beginLine =
          found.begin.content === markers.begin
            ? source.slice(found.begin.start, found.begin.end)
            : markers.begin + eol;
        return (
          source.slice(0, found.begin.start) +
          beginLine +
          normalized +
          source.slice(found.end.start)
        );
      }
      const block = `${markers.begin}${eol}${normalized}${markers.end}${eol}`;
      if (!source.length) return block;
      return source + (/\n$/.test(source) ? "" : eol) + block;
    },
    catch: error => error as ConfigEditError,
  });
